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
    ev(11, 'debt', 'debt-573', 'delete', {
      customerId: 'cust-573', type: 'debt_increase', amount: 60000, deleted: true,
      _before: { customerId: 'cust-573', type: 'debt_increase', amount: 60000, remaining: 60000 },
    }), OPTS);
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
  assert.match(editPayment.errors[0], /amount cu/);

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

// --- WEB-576: sua/xoa phieu thu + cong no sau moc qua _before ---
test('9 WEB-576 sua phieu thu tang/giam/xoa: bu tru dung chenh lech, idempotent theo seq', () => {
  const base = { customerId: 'cust-573', orderId: 'ord-573', method: 'cash' };
  const create = mapOutboxEvent(ev(30, 'payment', 'pay-576', 'create', { ...base, amount: 40000 }), OPTS);
  assert.deepEqual(create.errors, []);
  // Sua tang 40.000 -> 55.000: RECEIPT them 15.000, id adj_<seq>_<id>.
  const up = mapOutboxEvent(ev(31, 'payment', 'pay-576', 'update',
    { ...base, amount: 55000, _before: { ...base, amount: 40000 } }), OPTS);
  assert.deepEqual(up.errors, []);
  assert.equal(up.events.length, 1);
  assert.equal(up.events[0].entity_id, 'adj_31_pay-576');
  assert.equal(up.events[0].payload.receipt_type, 'RECEIPT');
  assert.equal(up.events[0].payload.amount, 15000);
  // Gui lai cung su kien: cung event_id + id dieu chinh.
  const upAgain = mapOutboxEvent(ev(31, 'payment', 'pay-576', 'update',
    { ...base, amount: 55000, _before: { ...base, amount: 40000 } }), OPTS);
  assert.deepEqual(upAgain.events, up.events);
  // Sua giam 55.000 -> 50.000: REFUND 5.000.
  const down = mapOutboxEvent(ev(32, 'payment', 'pay-576', 'update',
    { ...base, amount: 50000, _before: { ...base, amount: 55000 } }), OPTS);
  assert.equal(down.events[0].payload.receipt_type, 'REFUND');
  assert.equal(down.events[0].payload.amount, 5000);
  // Chenh 0 chi doi ghi chu: noop 0 su kien, khong loi.
  const noop = mapOutboxEvent(ev(33, 'payment', 'pay-576', 'update',
    { ...base, amount: 50000, note: 'doi ghi chu', _before: { ...base, amount: 50000 } }), OPTS);
  assert.deepEqual(noop.errors, []);
  assert.equal(noop.events.length, 0);
  // Xoa sau khi sua: REFUND toan bo amount tai thoi diem xoa (50.000).
  const del = mapOutboxEvent(ev(34, 'payment', 'pay-576', 'delete',
    { ...base, amount: 50000, deleted: true, _before: { ...base, amount: 50000 } }), OPTS);
  assert.equal(del.events[0].entity_id, 'rev_pay-576');
  assert.equal(del.events[0].payload.amount, 50000);
  const totals = reconcileCoreEvents([
    ...create.events, ...up.events, ...down.events, ...del.events]);
  assert.equal(totals.cashNet, 0);
  // Thieu amount cu: loi ro, khong sinh su kien (worker giu pending).
  const missing = mapOutboxEvent(ev(35, 'payment', 'pay-576', 'update', { ...base, amount: 99000 }), OPTS);
  assert.equal(missing.events.length, 0);
  assert.match(missing.errors[0], /_before\.amount/);
  const missingDel = mapOutboxEvent(ev(36, 'payment', 'pay-576', 'delete', { deleted: true }), OPTS);
  assert.equal(missingDel.events.length, 0);
  assert.match(missingDel.errors[0], /amount cu/);
  evidence(9, { up: 15000, down: 5000, cashNetAfterDelete: totals.cashNet });
});

test('10 WEB-576 sua cong no truc tiep + no NCC theo chenh remaining, xoa dao remaining', () => {
  // No khach amount 60.000 remaining 50.000 (da thu 10.000): thu them
  // lam remaining 35.000 -> RECEIPT 15.000 (khong theo amount goc).
  const debtDown = mapOutboxEvent(ev(40, 'debt', 'debt-576', 'update', {
    customerId: 'cust-573', orderId: 'ord-573', amount: 60000, remaining: 35000,
    _before: { customerId: 'cust-573', orderId: 'ord-573', amount: 60000, remaining: 50000 },
  }), OPTS);
  assert.deepEqual(debtDown.errors, []);
  assert.equal(debtDown.events[0].entity_id, 'adj_40_debt-576');
  assert.equal(debtDown.events[0].payload.transaction_type, 'RECEIPT');
  assert.equal(debtDown.events[0].payload.amount, 15000);
  assert.equal(debtDown.events[0].payload.balance_after, 35000);
  // Sua tang no remaining 35.000 -> 45.000: RECEIVABLE 10.000.
  const debtUp = mapOutboxEvent(ev(41, 'debt', 'debt-576', 'update', {
    customerId: 'cust-573', amount: 70000, remaining: 45000,
    _before: { customerId: 'cust-573', amount: 60000, remaining: 35000 },
  }), OPTS);
  assert.equal(debtUp.events[0].payload.transaction_type, 'RECEIVABLE');
  assert.equal(debtUp.events[0].payload.amount, 10000);
  // Xoa no con remaining 45.000: dao RECEIPT 45.000 (khong phai amount 70.000).
  const debtDel = mapOutboxEvent(ev(42, 'debt', 'debt-576', 'delete', {
    customerId: 'cust-573', amount: 70000, remaining: 45000, deleted: true,
    _before: { customerId: 'cust-573', amount: 70000, remaining: 45000 },
  }), OPTS);
  assert.equal(debtDel.events[0].entity_id, 'rev_debt-576');
  assert.equal(debtDel.events[0].payload.amount, 45000);
  // No NCC: remaining 150.000 -> 100.000 la PAYMENT 50.000; xoa dao 100.000.
  const supDown = mapOutboxEvent(ev(43, 'supplier_debt', 'supdebt-576', 'update', {
    supplierId: 'sup-573', purchaseOrderId: 'po-573', amount: 200000, remaining: 100000,
    _before: { supplierId: 'sup-573', purchaseOrderId: 'po-573', amount: 200000, remaining: 150000 },
  }), OPTS);
  assert.equal(supDown.events[0].payload.transaction_type, 'PAYMENT');
  assert.equal(supDown.events[0].payload.amount, 50000);
  assert.equal(supDown.events[0].payload.supplier_id, 'sup-573');
  const supDel = mapOutboxEvent(ev(44, 'supplier_debt', 'supdebt-576', 'delete', {
    supplierId: 'sup-573', amount: 200000, remaining: 100000, deleted: true,
    _before: { supplierId: 'sup-573', amount: 200000, remaining: 100000 },
  }), OPTS);
  assert.equal(supDel.events[0].payload.transaction_type, 'PAYMENT');
  assert.equal(supDel.events[0].payload.amount, 100000);
  // Thieu _before: loi ro giu pending. Remaining 0 xoa: noop.
  const missing = mapOutboxEvent(ev(45, 'debt', 'debt-576', 'update',
    { customerId: 'cust-573', amount: 60000, remaining: 1000 }), OPTS);
  assert.equal(missing.events.length, 0);
  assert.match(missing.errors[0], /_before/);
  const zeroDel = mapOutboxEvent(ev(46, 'debt', 'debt-576', 'delete', {
    customerId: 'cust-573', amount: 60000, remaining: 0, deleted: true,
    _before: { customerId: 'cust-573', amount: 60000, remaining: 0 },
  }), OPTS);
  assert.deepEqual(zeroDel.errors, []);
  assert.equal(zeroDel.events.length, 0);
  evidence(10, { debtDown: 15000, debtUp: 10000, supDown: 50000 });
});

test('11 WEB-576 DB that: capture _before cung transaction, worker day dieu chinh + noop + thieu amount cu giu pending', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunvex-web576-'));
  process.env.NODE_ENV = 'test';
  process.env.DUNVEX_DB_PATH = path.join(dir, 'test.sqlite');
  process.env.DUNVEX_OUTBOX_ENABLED = '1';
  const OWNER576 = 'owner-test-576';
  process.env.DUNVEX_OUTBOX_OWNER_ALLOWLIST = OWNER576;
  const database = await import('./db.js');
  database.load(path.join(dir, 'no-migration.json'));
  try {
    database.create('customers', { ownerId: OWNER576, name: 'Khach TEST 576' }, 'cust-576');
    database.create('payments', {
      ownerId: OWNER576, customerId: 'cust-576', amount: 40000, method: 'cash',
    }, 'pay-576');
    database.create('debts', {
      ownerId: OWNER576, customerId: 'cust-576', amount: 60000, remaining: 60000,
    }, 'debt-576');
    // Sua phieu thu 40.000 -> 55.000 + no remaining 60.000 -> 45.000.
    database.update('payments', 'pay-576', { ownerId: OWNER576, amount: 55000 });
    database.update('debts', 'debt-576', { ownerId: OWNER576, remaining: 45000 });
    const events = database.listOutboxEvents(OWNER576);
    const payUpd = events.find((e) => e.entity === 'payment' && e.op === 'update');
    assert.equal(payUpd.payload.amount, 55000);
    assert.equal(payUpd.payload._before.amount, 40000);
    const debtUpd = events.find((e) => e.entity === 'debt' && e.op === 'update');
    assert.equal(debtUpd.payload._before.remaining, 60000);
    // Worker core mode mock: dieu chinh cash +15.000, ledger RECEIPT 15.000.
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
    assert.equal(summary.failed, 0);
    assert.equal(summary.sent, events.length);
    const pushed = bodies.flatMap((b) => b.events);
    const cashAdj = pushed.find((e) => e.entity_id === `adj_${payUpd.seq}_pay-576`);
    assert.equal(cashAdj.payload.receipt_type, 'RECEIPT');
    assert.equal(cashAdj.payload.amount, 15000);
    const debtAdj = pushed.find((e) => e.entity_id === `adj_${debtUpd.seq}_debt-576`);
    assert.equal(debtAdj.payload.transaction_type, 'RECEIPT');
    assert.equal(debtAdj.payload.amount, 15000);
    // Sua chi ghi chu (chenh 0): worker ack noop, khong gui push rong.
    database.update('payments', 'pay-576', { ownerId: OWNER576, note: 'chi doi ghi chu' });
    const bodiesBefore = bodies.length;
    const noopSummary = await database.runOutboxOnce({
      endpoint: 'https://core-test.invalid/api/v1/app/sync/push',
      coreMode: true, branchId: OPTS.branchId, warehouseId: OPTS.warehouseId,
      fetchImpl: okFetch,
    });
    assert.equal(noopSummary.sent, 1);
    assert.equal(bodies.length, bodiesBefore);
    assert.equal(database.countOutboxEvents({ ownerId: OWNER576, status: 'pending' }), 0);
    // Xoa phieu thu: payload delete mang amount cu, REFUND 55.000.
    assert.equal(database.remove('payments', 'pay-576'), true);
    const delEvent = database.listOutboxEvents(OWNER576)
      .find((e) => e.entity === 'payment' && e.op === 'delete');
    assert.equal(delEvent.payload._before.amount, 55000);
    const delSummary = await database.runOutboxOnce({
      endpoint: 'https://core-test.invalid/api/v1/app/sync/push',
      coreMode: true, branchId: OPTS.branchId, warehouseId: OPTS.warehouseId,
      fetchImpl: okFetch,
    });
    assert.equal(delSummary.sent, 1);
    const refund = bodies.flatMap((b) => b.events).find((e) => e.entity_id === 'rev_pay-576');
    assert.equal(refund.payload.receipt_type, 'REFUND');
    assert.equal(refund.payload.amount, 55000);
    evidence(11, { cashAdj: 15000, debtAdj: 15000, refund: 55000, noopAck: true });
  } finally {
    database.close();
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.DUNVEX_OUTBOX_ENABLED;
    delete process.env.DUNVEX_OUTBOX_OWNER_ALLOWLIST;
  }
});

test('12 WEB-576 worker lay base_version tu bootstrap Core cho update don (OCC)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunvex-web576-occ-'));
  const OWNER_OCC = 'owner-test-576-occ';
  process.env.NODE_ENV = 'test';
  process.env.DUNVEX_DB_PATH = path.join(dir, 'test.sqlite');
  process.env.DUNVEX_OUTBOX_ENABLED = '1';
  process.env.DUNVEX_OUTBOX_OWNER_ALLOWLIST = OWNER_OCC;
  const database = await import('./db.js');
  database.load(path.join(dir, 'no-migration.json'));
  try {
    database.create('orders', {
      ownerId: OWNER_OCC, orderCode: 'TEST-WEB576-OCC', customerId: 'cust-occ',
      totalAmount: 100000, paidAmount: 40000,
    }, 'ord-occ-576');
    database.update('orders', 'ord-occ-576', { ownerId: OWNER_OCC, paidAmount: 55000 });
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
      if (String(url).endsWith('/sync/bootstrap')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: { orders: [{ id: 'ord-occ-576', version: 3 }] } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ accepted: 1, rejected_events: [] }) };
    };
    const summary = await database.runOutboxOnce({
      endpoint: 'https://core-test.invalid/api/v1/app/sync/push',
      coreMode: true, branchId: OPTS.branchId, warehouseId: OPTS.warehouseId,
      fetchImpl,
    });
    assert.equal(summary.failed, 0);
    assert.equal(summary.sent, 2);
    const pushes = calls.filter((c) => c.method === 'POST');
    assert.equal(pushes.length, 2);
    assert.equal('base_version' in pushes[0].body.events[0].payload, false);
    assert.equal(pushes[1].body.events[0].payload.base_version, 3);
    assert.equal(pushes[1].body.events[0].payload.paid_amount, 55000);
    evidence(12, { baseVersion: 3, bootstrapCalls: calls.filter((c) => c.method === 'GET').length });
  } finally {
    database.close();
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.DUNVEX_OUTBOX_ENABLED;
    delete process.env.DUNVEX_OUTBOX_OWNER_ALLOWLIST;
  }
});

test('13 WEB-603 dao xoa/doi doi tac theo loai goc, idempotent, type la giu pending', () => {
  // Xoa phieu thu (debt type payment): dao RECEIVABLE, net ve 0.
  const payDoc = { customerId: 'cust-603', type: 'payment', amount: 4420000 };
  const delPay = mapOutboxEvent(ev(60, 'debt', 'debt-pay-603', 'delete',
    { ...payDoc, deleted: true, _before: { ...payDoc } }), OPTS);
  assert.deepEqual(delPay.errors, []);
  assert.equal(delPay.events[0].entity_id, 'rev_debt-pay-603');
  assert.equal(delPay.events[0].payload.transaction_type, 'RECEIVABLE');
  assert.equal(delPay.events[0].payload.amount, 4420000);
  const delPayAgain = mapOutboxEvent(ev(60, 'debt', 'debt-pay-603', 'delete',
    { ...payDoc, deleted: true, _before: { ...payDoc } }), OPTS);
  assert.deepEqual(delPayAgain.events, delPay.events);
  const payTotals = reconcileCoreEvents([
    ...mapOutboxEvent(ev(59, 'debt', 'debt-pay-603', 'create', payDoc), OPTS).events,
    ...delPay.events,
  ]);
  assert.equal(payTotals.debtNet, 0);
  // Xoa no don (debt_increase, remaining con 45.000): dao RECEIPT 45.000.
  const incDoc = { customerId: 'cust-603', type: 'debt_increase', amount: 70000, remaining: 45000 };
  const delInc = mapOutboxEvent(ev(61, 'debt', 'debt-inc-603', 'delete',
    { ...incDoc, deleted: true, _before: { ...incDoc } }), OPTS);
  assert.equal(delInc.events[0].payload.transaction_type, 'RECEIPT');
  assert.equal(delInc.events[0].payload.amount, 45000);
  // Supplier: xoa payment -> PAYABLE; xoa payable -> PAYMENT.
  const supPay = { supplierId: 'sup-603', type: 'payment', amount: 100000 };
  const delSupPay = mapOutboxEvent(ev(62, 'supplier_debt', 'sup-pay-603', 'delete',
    { ...supPay, deleted: true, _before: { ...supPay } }), OPTS);
  assert.equal(delSupPay.events[0].payload.transaction_type, 'PAYABLE');
  assert.equal(delSupPay.events[0].payload.supplier_id, 'sup-603');
  const supInc = { supplierId: 'sup-603', type: 'payable', amount: 200000, remaining: 100000 };
  const delSupInc = mapOutboxEvent(ev(63, 'supplier_debt', 'sup-inc-603', 'delete',
    { ...supInc, deleted: true, _before: { ...supInc } }), OPTS);
  assert.equal(delSupInc.events[0].payload.transaction_type, 'PAYMENT');
  assert.equal(delSupInc.events[0].payload.amount, 100000);
  // Doi khach no don: dao RECEIPT khach cu, ghi RECEIVABLE khach moi.
  const chgInc = mapOutboxEvent(ev(64, 'debt', 'debt-chg-603', 'update', {
    customerId: 'cust-new-603', type: 'debt_increase', amount: 60000, remaining: 60000,
    _before: { customerId: 'cust-603', type: 'debt_increase', amount: 60000, remaining: 60000 },
  }), OPTS);
  assert.deepEqual(chgInc.errors, []);
  assert.equal(chgInc.events[0].payload.transaction_type, 'RECEIPT');
  assert.equal(chgInc.events[0].payload.customer_id, 'cust-603');
  assert.equal(chgInc.events[1].payload.transaction_type, 'RECEIVABLE');
  assert.equal(chgInc.events[1].payload.customer_id, 'cust-new-603');
  // Doi khach phieu thu: dao RECEIVABLE khach cu, ghi RECEIPT khach moi.
  const chgPay = mapOutboxEvent(ev(65, 'debt', 'debt-chgpay-603', 'update', {
    customerId: 'cust-new-603', type: 'payment', amount: 4420000, remaining: 4420000,
    _before: { customerId: 'cust-603', type: 'payment', amount: 4420000, remaining: 4420000 },
  }), OPTS);
  assert.equal(chgPay.events[0].payload.transaction_type, 'RECEIVABLE');
  assert.equal(chgPay.events[1].payload.transaction_type, 'RECEIPT');
  assert.equal(chgPay.events[1].payload.customer_id, 'cust-new-603');
  // Doi NCC: dao PAYMENT NCC cu, ghi PAYABLE NCC moi (khong RECEIVABLE).
  const chgSup = mapOutboxEvent(ev(66, 'supplier_debt', 'sup-chg-603', 'update', {
    supplierId: 'sup-new-603', type: 'payable', amount: 200000, remaining: 100000,
    _before: { supplierId: 'sup-603', type: 'payable', amount: 200000, remaining: 100000 },
  }), OPTS);
  assert.equal(chgSup.events[0].payload.transaction_type, 'PAYMENT');
  assert.equal(chgSup.events[1].payload.transaction_type, 'PAYABLE');
  assert.equal(chgSup.events[1].payload.supplier_id, 'sup-new-603');
  // Type la / thieu _before: loi ro, 0 su kien (worker giu pending).
  const unknown = mapOutboxEvent(ev(67, 'debt', 'debt-x-603', 'delete', {
    customerId: 'cust-603', type: 'loai_la_603', amount: 1000, deleted: true,
    _before: { customerId: 'cust-603', type: 'loai_la_603', amount: 1000 },
  }), OPTS);
  assert.equal(unknown.events.length, 0);
  assert.match(unknown.errors[0], /type goc chua ro/);
  const noBefore = mapOutboxEvent(ev(68, 'debt', 'debt-y-603', 'delete',
    { customerId: 'cust-603', type: 'payment', amount: 1000, deleted: true }), OPTS);
  assert.equal(noBefore.events.length, 0);
  assert.match(noBefore.errors[0], /_before/);
  evidence(13, { delPay: 'RECEIVABLE', delInc: 'RECEIPT', debtNet: payTotals.debtNet });
});


test('WEB-604 don chot guest customerId rong: tao guest + RECEIVABLE idempotent', () => {
  const event = ev(900, 'order', 'ord-guest-604', 'create', {
    customerId: '', customerName: '  THANH SY TEST  ', status: 'Đơn chốt',
    totalAmount: 3010000, paidAmount: 0, items: [],
  });
  const a = mapOutboxEvent(event, OPTS);
  const b = mapOutboxEvent(event, OPTS);
  assert.deepEqual(a.errors, []);
  assert.deepEqual(a.events, b.events);
  assert.deepEqual(a.events.map((e) => e.entity_type), ['customers', 'orders', 'debts_ledger']);
  assert.equal(a.events[0].entity_id, 'guest_THANH SY TEST');
  assert.equal(a.events[1].payload.customer_id, 'guest_THANH SY TEST');
  assert.equal(a.events[2].entity_id, 'guest_debt_ord-guest-604');
  assert.equal(a.events[2].payload.transaction_type, 'RECEIVABLE');
  assert.equal(a.events[2].payload.amount, 3010000);
  assert.equal(a.events[2].payload.customer_id, 'guest_THANH SY TEST');
});

test('WEB-604 phieu thu guest + sua/xoa don guest bu tru dung mot lan', () => {
  const pay = mapOutboxEvent(ev(901, 'payment', 'pay-guest-604', 'create', {
    customerId: null, customerName: 'ANH HUNG TEST', amount: 500000, method: 'cash',
  }), OPTS);
  assert.deepEqual(pay.errors, []);
  assert.deepEqual(pay.events.map((e) => e.entity_type), ['customers', 'cash_entries', 'debts_ledger']);
  assert.equal(pay.events[1].payload.partner_id, 'guest_ANH HUNG TEST');
  assert.equal(pay.events[2].entity_id, 'guest_receipt_pay-guest-604');
  assert.equal(pay.events[2].payload.transaction_type, 'RECEIPT');
  const upd = mapOutboxEvent(ev(902, 'order', 'ord-guest-604', 'update', {
    customerId: '', customerName: 'THANH SY TEST', status: 'Đơn chốt', totalAmount: 2500000,
    _before: { customerId: '', customerName: 'THANH SY TEST', status: 'Đơn chốt', totalAmount: 3010000 },
  }), OPTS);
  const adj = upd.events.find((e) => e.entity_type === 'debts_ledger');
  assert.equal(adj.payload.transaction_type, 'RECEIPT');
  assert.equal(adj.payload.amount, 510000);
  const del = mapOutboxEvent(ev(903, 'order', 'ord-guest-604', 'delete', {
    customerId: '', customerName: 'THANH SY TEST', status: 'Đơn chốt', totalAmount: 2500000,
  }), OPTS);
  const rev = del.events.find((e) => e.entity_type === 'debts_ledger');
  assert.equal(rev.entity_id, 'rev_guest_debt_ord-guest-604');
  assert.equal(rev.payload.amount, 2500000);
  const draft = mapOutboxEvent(ev(904, 'order', 'ord-guest-draft', 'create', {
    customerId: '', customerName: 'KHACH NHAP', status: 'Đơn nháp', totalAmount: 100000,
  }), OPTS);
  assert.equal(draft.events.some((e) => e.entity_type === 'debts_ledger'), false);
  assert.equal(draft.events[1].payload.customer_id, 'guest_KHACH NHAP');
});

test('ADJ-FIX-0803: sua don guest khong nhan doi ghi no', () => {
  const base = { customerId: '', customerName: 'THANH SY TEST', status: 'Đơn chốt', totalAmount: 3130000 };
  // Sua note, total khong doi, co _before: khong sinh ledger.
  const note = mapOutboxEvent(ev(910, 'order', 'ord-guest-adj', 'update', {
    ...base, note: 'doi ghi chu', _before: { ...base },
  }), OPTS);
  assert.deepEqual(note.errors, []);
  assert.equal(note.events.some((e) => e.entity_type === 'debts_ledger'), false);
  // Tang total 3.010.000 -> 3.130.000: chi delta 120.000.
  const grow = mapOutboxEvent(ev(911, 'order', 'ord-guest-adj', 'update', {
    ...base, _before: { ...base, totalAmount: 3010000 },
  }), OPTS);
  const growLed = grow.events.filter((e) => e.entity_type === 'debts_ledger');
  assert.equal(growLed.length, 1);
  assert.equal(growLed[0].payload.amount, 120000);
  // Thieu _before (loi cu adj_4297/4315/4359): bao loi giu pending,
  // tuyet doi khong sinh guest_new toan bo total.
  const noBefore = mapOutboxEvent(ev(912, 'order', 'ord-guest-adj', 'update', { ...base }), OPTS);
  assert.equal(noBefore.events.length, 0);
  assert.equal(noBefore.errors.length, 1);
  assert.match(noBefore.errors[0], /_before/);
  // Nhap -> chot co _before: guest_new dung 1 lan toan bo total.
  const confirm = mapOutboxEvent(ev(913, 'order', 'ord-guest-adj', 'update', {
    ...base, _before: { ...base, status: 'Đơn nháp' },
  }), OPTS);
  const confirmLed = confirm.events.filter((e) => e.entity_type === 'debts_ledger');
  assert.equal(confirmLed.length, 1);
  assert.equal(confirmLed[0].entity_id, 'adj_913_ord-guest-adj_guest_new');
  assert.equal(confirmLed[0].payload.amount, 3130000);
});
