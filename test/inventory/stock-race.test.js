const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { v4: uuidv4 } = require("uuid");
const h = require("../support/harness");
const { execute_transaction, fail, TransactionError } = require("../../src/db/database");
const { deductSellableStock, holdStock } = require("../../src/routes/sales/utils/stock-movement");

const USER = "owner@arithmalabs.test";
const ROUNDS = 50;

before(h.start);
after(h.stop);

const seed = async () => {
    await h.query("TRUNCATE stock_movement, stock_hold, order_items, orders, inventory, product, sub_categories, categories CASCADE");
    const ids = { category: uuidv4(), sub_category: uuidv4(), product: uuidv4() };
    await h.query("INSERT INTO categories (oid, name, category_code, status) VALUES ($1, 'Clothing', 'CLOT', 'Active')", [ids.category]);
    await h.query("INSERT INTO sub_categories (oid, name, category_code, category_oid, status) VALUES ($1, 'Tops', 'TOPS', $2, 'Active')", [ids.sub_category, ids.category]);
    await h.query("INSERT INTO product (oid, name, sku, category_oid, sub_category_oid, restock_threshold, status) VALUES ($1, 'Cotton kurti', 'KURTI', $2, $3, 5, 'Active')", [ids.product, ids.category, ids.sub_category]);
    return ids;
};

// A batch holding its last unit, with the received movement that put it there.
const last_unit = async (product_oid, round) => {
    const batch = uuidv4();
    await h.query("INSERT INTO inventory (oid, batch_code, product_oid, initial_quantity, quantity_available, cost_price, intended_use, status, selling_price) VALUES ($1, $2, $3, 1, 1, 450, 'for_sale', 'ready_for_sale', 890)", [batch, `RACE-${round}`, product_oid]);
    await h.query("INSERT INTO stock_movement (oid, inventory_oid, product_oid, quantity, balance_after, reason) VALUES ($1, $2, $3, 1, 1, 'received')", [uuidv4(), batch, product_oid]);
    return batch;
};

const an_order = async () => {
    const oid = uuidv4();
    await h.query("INSERT INTO orders (oid, invoice_no, total_amount) VALUES ($1, $2, 0)", [oid, `INV-${oid.slice(0, 8)}`]);
    return oid;
};

// What the two controllers do with a refusal: a 409, and the transaction rolled back.
const sell_at_counter = (batch) =>
    execute_transaction(async (tx) => {
        if (!(await deductSellableStock(tx, { inventory_oid: batch, quantity: 1, order_oid: uuidv4(), user_id: USER }))) fail(409, "Not enough stock");
        return "sold";
    });

const hold_for_online_order = (batch, product_oid, order_oid) =>
    execute_transaction(async (tx) => {
        if (!(await holdStock(tx, { order_oid, product_oid, inventory_oid: batch, quantity: 1, user_id: USER })).ok) fail(409, "Not enough stock");
        return "held";
    });

const lock_batch = (tx, batch) => tx.get_data({ text: "SELECT 1 FROM inventory WHERE oid = $1 FOR UPDATE", values: [batch] });

const stock_of = async (batch) =>
    (
        await h.query(
            "SELECT i.quantity_available::int AS on_hand, (SELECT COALESCE(SUM(quantity), 0)::int FROM stock_hold WHERE inventory_oid = i.oid AND status = 'Active') AS active_holds FROM inventory i WHERE i.oid = $1",
            [batch],
        )
    )[0];

// Resolves once some transaction in the test database is waiting for a row lock.
const someone_waits_on_a_lock = async () => {
    for (let tries = 0; tries < 200; tries++) {
        const [{ waiting }] = await h.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        if (waiting) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("no transaction ever waited on the lock");
};

const signal = () => {
    let fire;
    const fired = new Promise((resolve) => (fire = resolve));
    return { fire, fired };
};

const assert_balanced = async (batch) => {
    const [{ held }] = await h.query("SELECT quantity_available::int AS held FROM inventory WHERE oid = $1", [batch]);
    const rows = await h.query("SELECT quantity, balance_after FROM stock_movement WHERE inventory_oid = $1 ORDER BY created_on, oid", [batch]);
    assert.equal(rows.reduce((sum, row) => sum + row.quantity, 0), held);
    assert.equal(rows.at(-1).balance_after, held);
};

describe("the last unit of a batch", () => {
    let ids;

    beforeEach(async () => {
        await h.reset();
        ids = await seed();
    });

    it("goes to either a counter sale or an online order placed at the same moment, never to both", async (t) => {
        const wins = { sold: 0, held: 0 };
        for (let round = 1; round <= ROUNDS; round++) {
            const batch = await last_unit(ids.product, round);
            const order = await an_order();

            // Whichever is sent first usually gets its connection first, so the two take turns going first.
            const racers = [() => sell_at_counter(batch), () => hold_for_online_order(batch, ids.product, order)];
            if (round % 2 === 0) racers.reverse();
            const results = await Promise.allSettled(racers.map((race) => race()));
            const won = results.filter((r) => r.status === "fulfilled");
            const lost = results.filter((r) => r.status === "rejected");

            assert.equal(won.length, 1, `round ${round}: exactly one may have the unit, got ${results.map((r) => r.value ?? r.reason?.message).join(", ")}`);
            assert.ok(lost[0].reason instanceof TransactionError && lost[0].reason.code === 409, `round ${round}: the other is refused for want of stock, not ${lost[0].reason?.code ?? ""} ${lost[0].reason?.message}`);
            wins[won[0].value] += 1;

            const { on_hand, active_holds } = await stock_of(batch);
            assert.equal(on_hand - active_holds, 0, `round ${round}: nothing is left to sell`);
            assert.deepEqual({ on_hand, active_holds }, won[0].value === "sold" ? { on_hand: 0, active_holds: 0 } : { on_hand: 1, active_holds: 1 }, `round ${round}`);
            await assert_balanced(batch);
        }
        t.diagnostic(`over ${ROUNDS} rounds: ${wins.sold} sold at the counter, ${wins.held} held for an online order`);
    });

    // The order that oversold before 51f5e6e: the online order has the batch locked and has not yet written
    // its hold when the counter sale starts. The sale must wait, then see the hold and be refused.
    it("is refused to a counter sale that waited while an online order was taking it", async () => {
        const batch = await last_unit(ids.product, "forced");
        const order = await an_order();
        const locked = signal();
        const may_finish = signal();

        const hold = execute_transaction(async (tx) => {
            await lock_batch(tx, batch);
            locked.fire();
            await may_finish.fired;
            if (!(await holdStock(tx, { order_oid: order, product_oid: ids.product, inventory_oid: batch, quantity: 1, user_id: USER })).ok) fail(409, "Not enough stock");
            return "held";
        });
        await Promise.race([locked.fired, hold]);
        const sale = sell_at_counter(batch);
        await someone_waits_on_a_lock();
        may_finish.fire();

        const [held, sold] = await Promise.allSettled([hold, sale]);
        assert.equal(held.value, "held");
        assert.ok(sold.reason instanceof TransactionError && sold.reason.code === 409, `the sale is refused for want of stock, not ${sold.value ?? sold.reason?.message}`);
        assert.deepEqual(await stock_of(batch), { on_hand: 1, active_holds: 1 });
        await assert_balanced(batch);
    });
});

describe("two requests that lock the same batches in opposite order", () => {
    before(async () => {
        await h.reset();
    });

    it("tell one of them to try again and keep nothing of it, while the other goes through", async () => {
        const { product } = await seed();
        const a = await last_unit(product, "A");
        const b = await last_unit(product, "B");
        const first_has_one = signal();
        const second_has_one = signal();
        const sell = async (tx, batch) => {
            if (!(await deductSellableStock(tx, { inventory_oid: batch, quantity: 1, order_oid: uuidv4(), user_id: USER }))) fail(409, "Not enough stock");
        };
        // Each takes its first batch, waits until the other has its own, then reaches for the other's.
        const sell_both = (first, then, mine, theirs) =>
            execute_transaction(async (tx) => {
                await sell(tx, first);
                mine.fire();
                await theirs.fired;
                await sell(tx, then);
                return "sold";
            });

        const results = await Promise.allSettled([sell_both(a, b, first_has_one, second_has_one), sell_both(b, a, second_has_one, first_has_one)]);
        const refused = results.filter((r) => r.status === "rejected");
        assert.equal(refused.length, 1, `exactly one is aborted, got ${results.map((r) => r.value ?? r.reason?.message).join(", ")}`);
        assert.ok(refused[0].reason instanceof TransactionError && refused[0].reason.code === 409 && refused[0].reason.data?.reason === "deadlock", `a deadlock is a 409 to try again, not ${refused[0].reason?.message}`);
        assert.match(refused[0].reason.message, /try again/);
        for (const batch of [a, b]) {
            assert.deepEqual(await stock_of(batch), { on_hand: 0, active_holds: 0 }, "each unit went once, to the one that went through");
            await assert_balanced(batch);
        }
    });
});
