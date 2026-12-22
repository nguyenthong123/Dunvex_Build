import assert from 'node:assert/strict';
import { test } from 'node:test';

// WEB-573 map Core test: du lieu TEST tu tao, khong tai khoan that,
// khong day mang, khong bat lien thong production.
const { mapOutboxEvent, buildCorePush, reconcileCoreEvents, validateCoreEvent } =
  await import('./core-map.js');

const OWNER = 'owner-test-573';
const OPTS = { branchId: 'branch-test-573', warehouseId: 'wh-test-573' };

function ev(seq, entity, entityId, op, payload) {
  return {
    event_id: `ev-573-${seq}`, owner_id: OWNER, seq, entity,
    entity_id: entityId, op, payload, created_at: '2026-12-22T09:00:00.000Z',
  };
}

function evidence(step, data) {
  console.log(`WEB573_EVIDENCE ${JSON.stringify({ step, ...data })}`);
}

test('1 map danh muc + don: entity_type/action/payload snake_case dung contract Core', () => {
  const { push, errors } = buildCorePush([
    ev(1, 'customer', 'cust-573', 'create', { name: 'Khach TEST 573', phone: '0900000573' }),
    ev(2, 'supplier', 'sup-573', 'create', { name: 'NCC TEST 573' }),
    ev(3, 'product', 'prod-573', 'create', { name: 'SP TEST 573', price: 50000, stock: 10 }),
    ev(4, 'order', 'ord-573', 'create', {
      orderCode: 'TEST-WEB573-001', customerId: 'cust-573', totalAmount: 100000,
      paidAmount: 40000, items: [{ productId: 'prod-573', qty: 2, price: 50000 }],
    }),
  ], OPTS);
  assert.deepEqual(errors, []);
  assert.equal(push.sync_mode, 'events-v2');
  assert.deepEqual(push.events.map((e) => e.entity_type),
    ['customers', 'suppliers', 'products', 'orders']);
  assert.deepEqual(push.events.map((e) => e.action),
    ['UPSERT', 'UPSERT', 'UPSERT', 'UPSERT']);
  const order = push.events[3].payload;
  assert.equal(order.order_code, 'TEST-WEB573-001');
  assert.equal(order.customer_id, 'cust-573');
  assert.equal(order.total_amount, 100000);
  assert.equal(order.paid_amount, 40000);
  assert.equal(order.debt_amount, 60000);
  assert.equal(order.items[0].product_id, 'prod-573');
  assert.equal(order.items[0].quantity, 2);
  assert.equal(order.items[0].unit_price, 50000);
  assert.equal(order.items[0].total_line, 100000);
  assert.equal(push.events[2].payload.selling_price, 50000);
  assert.equal(push.events[2].payload.current_stock, 10);
  for (const event of push.events) assert.equal(validateCoreEvent(event), null);
  evidence(1, { entities: push.events.map((e) => e.entity_type), orderDebt: order.debt_amount });
});

test('2 phieu thu/cong no/ton/PO/no NCC map dung entity Core', () => {
  const { push, errors } = buildCorePush([
    ev(5, 'payment', 'pay-573', 'create', {
      customerId: 'cust-573', orderId: 'ord-573', amount: 40000, method: 'cash',
    }),
    ev(6, 'debt', 'debt-573', 'create', {
      customerId: 'cust-573', orderId: 'ord-573', amount: 60000, remaining: 60000,
    }),
    ev(7, 'inventory_log', 'inv-573', 'create', {
      productId: 'prod-573', type: 'out', direction: 'out', qty: 2,
      stockBefore: 10, stockAfter: 8, referenceType: 'order', referenceId: 'ord-573',
    }),
    ev(8, 'purchase_order', 'po-573', 'create', {
      supplierId: 'sup-573', code: 'TEST-WEB573-PO', totalAmount: 300000,
      items: [{ productId: 'prod-573', qty: 10, price: 30000 }],
    }),
    ev(9, 'supplier_debt', 'supdebt-573', 'create', {
      supplierId: 'sup-573', purchaseOrderId: 'po-573', amount: 300000, remaining: 300000,
    }),
  ], OPTS);
  assert.deepEqual(errors, []);
  assert.deepEqual(push.events.map((e) => e.entity_type),
    ['cash_entries', 'debts_ledger', 'inventory_transactions', 'orders', 'debts_ledger']);
  const cash = push.events[0].payload;
  assert.equal(cash.receipt_type, 'RECEIPT');
  assert.equal(cash.branch_id, 'branch-test-573');
  assert.equal(cash.partner_id, 'cust-573');
  assert.equal(cash.amount, 40000);
  assert.equal(push.events[1].payload.transaction_type, 'RECEIVABLE');
  assert.equal(push.events[1].payload.balance_after, 60000);
  assert.equal(push.events[2].payload.transaction_type, 'OUT');
  assert.equal(push.events[2].payload.quantity, -2);
  assert.equal(push.events[2].payload.stock_after, 8);
  assert.equal(push.events[3].payload.extra_data.order_type, 'PURCHASE');
  assert.equal(push.events[3].payload.supplier_id, 'sup-573');
  assert.equal(push.events[4].payload.supplier_id, 'sup-573');
  evidence(2, { entities: push.events.map((e) => e.entity_type) });
});

test('3 doi chieu don/tien/no/ton khop so app cu', () => {
  const { push, errors } = buildCorePush([
    ev(4, 'order', 'ord-573', 'create', {
      orderCode: 'TEST-WEB573-001', customerId: 'cust-573', totalAmount: 100000,
      paidAmount: 40000, items: [{ productId: 'prod-573', qty: 2, price: 50000 }],
    }),
    ev(5, 'payment', 'pay-573', 'create', { customerId: 'cust-573', orderId: 'ord-573', amount: 40000 }),
    ev(6, 'debt', 'debt-573', 'create', { customerId: 'cust-573', orderId: 'ord-573', amount: 60000, remaining: 60000 }),
    ev(7, 'inventory_log', 'inv-573', 'create', {
      productId: 'prod-573', type: 'in', qty: 10, stockBefore: 0, stockAfter: 10,
    }),
    ev(8, 'inventory_log', 'inv-573-2', 'create', {
      productId: 'prod-573', type: 'out', qty: 2, stockBefore: 10, stockAfter: 8,
    }),
  ], OPTS);
  assert.deepEqual(errors, []);
  const totals = reconcileCoreEvents(push.events);
  assert.equal(totals.orderCount, 1);
  assert.equal(totals.orderTotal, 100000);
  assert.equal(totals.orderPaid, 40000);
  assert.equal(totals.orderDebt, 60000);
  assert.equal(totals.cashNet, 40000);
  assert.equal(totals.debtNet, 60000);
  assert.equal(totals.stockByProduct['prod-573'], 8);
  assert.equal(totals.stockAfterByProduct['prod-573'], 8);
  evidence(3, totals);
});

test('4 xoa ban ghi bat bien sinh bu tru id xac dinh, gui lai khong trung', () => {
  const delPayment = mapOutboxEvent(
    ev(10, 'payment', 'pay-573', 'delete', { customerId: 'cust-573', amount: 40000 }), OPTS);
  assert.deepEqual(delPayment.errors, []);
  assert.equal(delPayment.events[0].entity_type, 'cash_entries');
  assert.equal(delPayment.events[0].action, 'UPSERT');
  assert.equal(delPayment.events[0].entity_id, 'rev_pay-573');
  assert.equal(delPayment.events[0].payload.receipt_type, 'REFUND');

  const delDebt = mapOutboxEvent(
    ev(11, 'debt', 'debt-573', 'delete', { customerId: 'cust-573', amount: 60000 }), OPTS);
  assert.deepEqual(delDebt.errors, []);
  assert.equal(delDebt.events[0].entity_id, 'rev_debt-573');
  assert.equal(delDebt.events[0].payload.transaction_type, 'RECEIPT');

  // Map lai cung su kien: event_id + id bu tru giu nguyen de Core dedupe.
  const again = mapOutboxEvent(
    ev(10, 'payment', 'pay-573', 'delete', { customerId: 'cust-573', amount: 40000 }), OPTS);
  assert.deepEqual(again.events, delPayment.events);

  const totals = reconcileCoreEvents([
    ...mapOutboxEvent(ev(5, 'payment', 'pay-573', 'create',
      { customerId: 'cust-573', amount: 40000 }), OPTS).events,
    ...delPayment.events,
    ...mapOutboxEvent(ev(6, 'debt', 'debt-573', 'create',
      { customerId: 'cust-573', amount: 60000, remaining: 60000 }), OPTS).events,
    ...delDebt.events,
  ]);
  assert.equal(totals.cashNet, 0);
  assert.equal(totals.debtNet, 0);
  evidence(4, { refundId: 'rev_pay-573', reversalId: 'rev_debt-573', cashNet: 0, debtNet: 0 });
});

test('5 thieu branch/sua bat bien/entity la: loi ro, khong sinh su kien', () => {
  const noBranch = mapOutboxEvent(
    ev(12, 'payment', 'pay-x', 'create', { amount: 1000 }), {});
  assert.equal(noBranch.events.length, 0);
  assert.match(noBranch.errors[0], /branch_id/);

  const editPayment = mapOutboxEvent(
    ev(13, 'payment', 'pay-573', 'update', { amount: 45000 }), OPTS);
  assert.equal(editPayment.events.length, 0);
  assert.match(editPayment.errors[0], /bat bien/);

  const unknown = mapOutboxEvent(ev(14, 'users', 'user-573', 'create', {}), OPTS);
  assert.equal(unknown.events.length, 0);
  assert.match(unknown.errors[0], /chua co map/);

  const { push, errors } = buildCorePush([
    ev(15, 'customer', 'cust-ok', 'create', { name: 'Khach OK' }),
    ev(16, 'payment', 'pay-x', 'create', { amount: 1000 }),
  ], {});
  assert.equal(push.events.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].seq, 16);
  evidence(5, { errors: errors.map((e) => e.seq), pushed: push.events.length });
});

test('6 xoa danh muc/don la DELETE, update thieu base_version co canh bao OCC', () => {
  const del = mapOutboxEvent(ev(17, 'product', 'prod-573', 'delete', { deleted: true }), OPTS);
  assert.equal(del.events[0].action, 'DELETE');
  assert.equal(del.events[0].payload.is_deleted, true);

  const upd = mapOutboxEvent(
    ev(18, 'order', 'ord-573', 'update', { totalAmount: 120000 }), OPTS);
  assert.equal(upd.events[0].action, 'UPSERT');
  assert.equal('base_version' in upd.events[0].payload, false);
  assert.match(upd.warnings[0], /base_version/);

  const updWithBase = mapOutboxEvent(
    ev(18, 'order', 'ord-573', 'update', { totalAmount: 120000 }),
    { ...OPTS, baseVersions: { 'ord-573': 3 } });
  assert.equal(updWithBase.events[0].payload.base_version, 3);
  assert.deepEqual(updWithBase.warnings, []);
  evidence(6, { deleteAction: 'DELETE', baseVersion: 3 });
});

test('7 tich hop DB test app cu -> outbox that -> map Core -> mock Core dedupe', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunvex-core-map-'));
  process.env.NODE_ENV = 'test';
  process.env.DUNVEX_DB_PATH = path.join(dir, 'test.sqlite');
  process.env.DUNVEX_OUTBOX_ENABLED = '1';
  process.env.DUNVEX_OUTBOX_OWNER_ALLOWLIST = OWNER;
  const database = await import('./db.js');
  database.load(path.join(dir, 'no-migration.json'));
  try {
    database.create('customers', { ownerId: OWNER, name: 'Khach TEST 573' }, 'cust-573');
    database.create('products', { ownerId: OWNER, name: 'SP TEST 573', price: 50000, stock: 10 }, 'prod-573');
    database.withTransaction(() => {
      database.create('orders', {
        ownerId: OWNER, orderCode: 'TEST-WEB573-001', customerId: 'cust-573',
        totalAmount: 100000, paidAmount: 40000,
      }, 'ord-573');
      database.create('order_items', {
        ownerId: OWNER, orderId: 'ord-573', productId: 'prod-573', qty: 2, price: 50000,
      }, 'item-573');
    });
    database.create('payments', {
      ownerId: OWNER, customerId: 'cust-573', orderId: 'ord-573', amount: 40000, method: 'cash',
    }, 'pay-573');
    database.create('debts', {
      ownerId: OWNER, customerId: 'cust-573', orderId: 'ord-573', amount: 60000, remaining: 60000,
    }, 'debt-573');
    database.create('inventory_logs', {
      ownerId: OWNER, productId: 'prod-573', type: 'out', direction: 'out',
      qty: 2, stockBefore: 10, stockAfter: 8,
    }, 'inv-573');

    const outbox = database.listOutboxEvents(OWNER);
    assert.equal(outbox.length, 6);
    const { push, errors } = buildCorePush(outbox, OPTS);
    assert.deepEqual(errors, []);
    assert.equal(push.events.length, 6);

    // Mock Core: dedupe theo event_id, kiem contract tung su kien.
    const core = new Map();
    let duplicateAcks = 0;
    const applyPush = (body) => {
      assert.equal(body.sync_mode, 'events-v2');
      for (const event of body.events) {
        assert.equal(validateCoreEvent(event), null);
        if (core.has(event.event_id)) { duplicateAcks++; continue; }
        core.set(event.event_id, event);
      }
    };
    applyPush(push);
    applyPush(push); // gui lai toan bo: khong tang ban ghi
    assert.equal(core.size, 6);
    assert.equal(duplicateAcks, 6);

    const totals = reconcileCoreEvents([...core.values()]);
    assert.equal(totals.orderTotal, 100000);
    assert.equal(totals.orderPaid, 40000);
    assert.equal(totals.orderDebt, 60000);
    assert.equal(totals.cashNet, 40000);
    assert.equal(totals.debtNet, 60000);
    assert.equal(totals.stockAfterByProduct['prod-573'], 8);
    evidence(7, { outbox: outbox.length, coreRecords: core.size, duplicateAcks, ...totals });
  } finally {
    database.close();
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.DUNVEX_OUTBOX_ENABLED;
  }
});

test('8 worker core mode tenant test: day events-v2, rejected giu pending, owner ngoai allowlist bo qua', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunvex-core-worker-'));
  process.env.NODE_ENV = 'test';
  process.env.DUNVEX_DB_PATH = path.join(dir, 'test.sqlite');
  process.env.DUNVEX_OUTBOX_ENABLED = '1';
  process.env.DUNVEX_OUTBOX_OWNER_ALLOWLIST = `${OWNER},owner-khac-573`;
  const database = await import('./db.js');
  database.load(path.join(dir, 'no-migration.json'));
  try {
    database.create('customers', { ownerId: OWNER, name: 'Khach TEST worker 573' }, 'cust-w573');
    database.create('customers', { ownerId: 'owner-khac-573', name: 'Khong duoc day' }, 'cust-real-573');
    // thu hep allowlist ve tenant test truoc khi worker chay
    process.env.DUNVEX_OUTBOX_OWNER_ALLOWLIST = OWNER;
    const bodies = [];
    const okFetch = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => JSON.stringify({ accepted: 1, rejected_events: [] }) };
    };
    const summary = await database.runOutboxOnce({
      endpoint: 'https://core-test.invalid/api/v1/app/sync/push',
      coreMode: true, branchId: OPTS.branchId, warehouseId: OPTS.warehouseId,
      fetchImpl: okFetch,
    });
    assert.equal(summary.sent, 1);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].sync_mode, 'events-v2');
    assert.equal(bodies[0].events[0].entity_type, 'customers');
    assert.equal(summary.owners['owner-khac-573'].reason, 'owner_not_allowlisted');
    assert.equal(database.countOutboxEvents({ ownerId: 'owner-khac-573', status: 'pending' }), 1);

    database.create('products', { ownerId: OWNER, name: 'SP TEST worker', price: 1000, stock: 1 }, 'prod-w573');
    const pending = database.listOutboxEvents(OWNER).filter((e) => e.status === 'pending');
    assert.equal(pending.length, 1);
    const rejectFetch = async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ accepted: 0, rejected_events: [{ event_id: pending[0].event_id, reason: 'TEST_REJECT' }] }),
    });
    const summary2 = await database.runOutboxOnce({
      endpoint: 'https://core-test.invalid/api/v1/app/sync/push',
      coreMode: true, branchId: OPTS.branchId, warehouseId: OPTS.warehouseId,
      fetchImpl: rejectFetch,
    });
    assert.equal(summary2.sent, 0);
    assert.equal(summary2.failed, 1);
    assert.equal(database.countOutboxEvents({ ownerId: OWNER, status: 'pending' }), 1);
    // WEB-575: Core that tra rejected_events kem HTTP 403, worker phai
    // giu pending va last_error chua error_code + message cua Core.
    const reject403Fetch = async () => ({
      ok: false, status: 403,
      text: async () => JSON.stringify({
        success: false, code: 'MISSING_DEPENDENCY',
        rejected_events: [{
          event_id: pending[0].event_id, status: 'REJECTED',
          error_code: 'MISSING_DEPENDENCY', message: 'Thieu chi nhanh phieu tien.',
        }],
      }),
    });
    const summary3 = await database.runOutboxOnce({
      endpoint: 'https://core-test.invalid/api/v1/app/sync/push',
      coreMode: true, branchId: OPTS.branchId, warehouseId: OPTS.warehouseId,
      fetchImpl: reject403Fetch, now: () => Date.now() + 60000,
    });
    assert.equal(summary3.sent, 0);
    assert.equal(summary3.failed, 1);
    const stillPending = database.listOutboxEvents(OWNER).filter((e) => e.status === 'pending');
    assert.equal(stillPending.length, 1);
    assert.equal(stillPending[0].attempts, 2);
    assert.match(stillPending[0].last_error, /core rejected: MISSING_DEPENDENCY/);
    assert.match(stillPending[0].last_error, /Thieu chi nhanh/);
    evidence(8, { sent: summary.sent, syncMode: bodies[0].sync_mode, rejectedKeptPending: 1, rejected403LastError: stillPending[0].last_error, otherOwnerSkipped: true });
  } finally {
    database.close();
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.DUNVEX_OUTBOX_ENABLED;
    delete process.env.DUNVEX_OUTBOX_OWNER_ALLOWLIST;
  }
});
