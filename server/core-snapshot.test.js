import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// WEB-575 snapshot moc cat: du lieu TEST tu tao, khong tai khoan that,
// khong day mang that (fetch mock), flag production van TAT.
const { buildSnapshot, collectSnapshotRecords, sendSnapshot, markOutboxCutoff, snapshotEventId } =
  await import('./core-snapshot.js');
const { reconcileCoreEvents } = await import('./core-map.js');
const { ensureOutboxTable, recordOutboxEvent, listOutboxEvents } = await import('./outbox.js');
const { DatabaseSync } = await import('node:sqlite');

const OWNER = 'owner-test-575';
const OPTS = { ownerId: OWNER, branchId: 'branch-test-575', warehouseId: 'wh-test-575', cutoffSeq: 2, cutoffAt: '2026-12-22T10:15:00.000Z' };

function records() {
  return {
    customers: [
      { id: 'cust-a', ownerId: OWNER, name: 'Khach A 575', currentDebt: 50000 },
      { id: 'cust-b', ownerId: OWNER, name: 'Khach B 575', currentDebt: 0 },
    ],
    suppliers: [{ id: 'sup-575', ownerId: OWNER, name: 'NCC 575', debtAmount: 150000 }],
    products: [
      { id: 'prod-a', ownerId: OWNER, name: 'SP A 575', price: 50000, stock: 8 },
      { id: 'prod-b', ownerId: OWNER, name: 'SP B 575', price: 30000, stock: 5 },
    ],
    orders: [
      { id: 'ord-1', ownerId: OWNER, orderCode: 'TEST-575-001', customerId: 'cust-a', customerName: 'Khach A 575', status: 'Đơn chốt', totalAmount: 100000, paidAmount: 50000 },
      { id: 'ord-2', ownerId: OWNER, orderCode: 'TEST-575-002', customerId: 'cust-b', customerName: 'Khach B 575', status: 'Đơn chốt', totalAmount: 60000, paidAmount: 60000, items: [{ productId: 'prod-b', qty: 2, price: 30000 }] },
    ],
    order_items: [{ id: 'item-1', ownerId: OWNER, orderId: 'ord-1', productId: 'prod-a', qty: 2, price: 50000 }],
    purchase_orders: [
      { id: 'po-1', ownerId: OWNER, code: 'TEST-575-PO', supplierId: 'sup-575', status: 'Hoàn thành', totalAmount: 200000, paidAmount: 50000, items: [{ productId: 'prod-a', qty: 10, price: 20000 }] },
    ],
    payments: [
      { id: 'pay-1', ownerId: OWNER, customerId: 'cust-a', orderId: 'ord-1', amount: 40000, method: 'cash' },
      { id: 'pay-2', ownerId: OWNER, customerId: 'cust-a', orderId: 'ord-1', amount: 10000, method: 'cash' },
      { id: 'pay-3', ownerId: OWNER, customerId: 'cust-b', orderId: 'ord-2', amount: 60000, method: 'cash' },
    ],
    debts: [{ id: 'debt-1', ownerId: OWNER, customerId: 'cust-a', orderId: 'ord-1', amount: 60000, remaining: 50000 }],
    supplier_debts: [{ id: 'supdebt-1', ownerId: OWNER, supplierId: 'sup-575', purchaseOrderId: 'po-1', type: 'debt_increase', amount: 200000 }, { id: 'supdebt-2', ownerId: OWNER, supplierId: 'sup-575', purchaseOrderId: 'po-1', type: 'payment', amount: 50000 }],
    inventory_logs: [
      { id: 'inv-a-in', ownerId: OWNER, productId: 'prod-a', type: 'in', direction: 'in', qty: 10, stockBefore: 0, stockAfter: 10 },
      { id: 'inv-a-out', ownerId: OWNER, productId: 'prod-a', type: 'out', direction: 'out', qty: 2, stockBefore: 10, stockAfter: 8 },
      { id: 'inv-b-out', ownerId: OWNER, productId: 'prod-b', type: 'out', direction: 'out', qty: 2, stockBefore: 7, stockAfter: 5 },
    ],
  };
}

function evidence(step, data) {
  console.log(`WEB575_EVIDENCE ${JSON.stringify({ step, ...data })}`);
}

test('1 snapshot: thu tu phu thuoc, event_id xac dinh, opening ton/no dung so', () => {
  const snap = buildSnapshot(records(), OPTS);
  assert.deepEqual(snap.errors, []);
  assert.equal(snap.cutoffSeq, 2);
  assert.equal(snap.events.length, 19);
  assert.deepEqual(snap.events.slice(0, 5).map((e) => e.entity_type),
    ['customers', 'customers', 'suppliers', 'products', 'products']);
  assert.equal(snap.events[0].event_id, 'snap|owner-test-575|customer|cust-a');
  assert.equal(snapshotEventId(OWNER, 'customer', 'cust-a'), snap.events[0].event_id);
  // Ton B: log chi co OUT 2, stock tai T la 5 -> opening +7 truoc log that.
  assert.deepEqual(snap.opening.stockAdjustments,
    [{ id: 'opening-stock-prod-b', productId: 'prod-b', quantity: 7, stock: 5 }]);
  const openingIdx = snap.events.findIndex((e) => e.entity_id === 'opening-stock-prod-b');
  const logIdx = snap.events.findIndex((e) => e.entity_id === 'inv-b-out');
  assert.ok(openingIdx > -1 && openingIdx < logIdx);
  assert.equal(snap.events[openingIdx].payload.quantity, 7);
  // No: amount 60k remaining 50k -> dao RECEIPT 10k; NCC 200k/150k -> PAYMENT 50k.
  const adj = snap.events.find((e) => e.entity_id === 'opening-debt-cust-a');
  assert.equal(adj.payload.transaction_type, 'RECEIPT');
  assert.equal(adj.payload.amount, 10000);
  assert.equal(adj.payload.customer_id, 'cust-a');
  assert.equal(snap.events.some((e) => e.entity_id === 'opening-debt-sup-575'), false);
  assert.deepEqual(snap.targets, { customerNet: 50000, customerPositive: 50000, supplierNet: 150000 });
  // Don 1 lay items tu order_items.
  const ord1 = snap.events.find((e) => e.entity_id === 'ord-1');
  assert.equal(ord1.payload.items[0].product_id, 'prod-a');
  assert.equal(ord1.payload.debt_amount, 50000);
  evidence(1, { events: snap.events.length, counts: snap.counts, opening: snap.opening });
});

test('2 doi chieu tong snapshot khop so tai moc cat, dung lai 2 lan giong het', () => {
  const snap1 = buildSnapshot(records(), OPTS);
  const snap2 = buildSnapshot(records(), OPTS);
  assert.deepEqual(snap2.events, snap1.events);
  assert.equal(snap2.snapshotId, snap1.snapshotId);
  const rec = reconcileCoreEvents(snap1.events);
  assert.equal(rec.orderCount, 3); // 2 don ban + 1 PO
  assert.equal(rec.orderTotal, 360000);
  assert.equal(rec.orderPaid, 160000);
  assert.equal(rec.orderDebt, 200000); // khach 50k + NCC 150k
  assert.equal(rec.cashNet, 110000);
  assert.equal(rec.debtNet, 200000); // ledger rong = remaining khach + NCC
  assert.deepEqual(rec.stockByProduct, { 'prod-b': 5, 'prod-a': 8 });
  evidence(2, rec);
});

test('3 so du khong co ban ghi no/log ton -> but toan mo dau; khac owner bi tu choi', () => {
  const snap = buildSnapshot({
    customers: [{ id: 'cust-x', ownerId: OWNER, name: 'X', currentDebt: 70000 }],
    suppliers: [],
    products: [{ id: 'prod-x', ownerId: OWNER, name: 'PX', price: 1000, stock: 3 }],
    orders: [], purchase_orders: [], payments: [], debts: [], supplier_debts: [],
    inventory_logs: [], order_items: [],
  }, OPTS);
  assert.deepEqual(snap.errors, []);
  const openingDebt = snap.events.find((e) => e.entity_id === 'opening-debt-cust-x');
  assert.equal(openingDebt.payload.transaction_type, 'RECEIVABLE');
  assert.equal(openingDebt.payload.amount, 70000);
  const openingStock = snap.events.find((e) => e.entity_id === 'opening-stock-prod-x');
  assert.equal(openingStock.payload.quantity, 3);

  const bad = buildSnapshot({
    customers: [{ id: 'cust-real', ownerId: 'owner-that', name: 'Khong duoc nap' }],
  }, OPTS);
  assert.equal(bad.events.length, 0);
  assert.match(bad.errors[0], /khac owner/);
  evidence(3, { openingDebt: 70000, openingStock: 3, wrongOwnerErrors: bad.errors.length });
});

test('4 collect loc dung owner, bo da xoa; send chia lo va dung khi rejected', async () => {
  const data = records();
  data.customers.push({ id: 'cust-real', ownerId: 'owner-that', name: 'That' });
  data.customers.push({ id: 'cust-del', ownerId: OWNER, name: 'Da xoa', deleted: true });
  const collected = collectSnapshotRecords((c) => data[c] || [], OWNER);
  assert.equal(collected.customers.length, 2);
  assert.equal(collected.skippedDeleted, 1);

  const snap = buildSnapshot(collected, OPTS);
  const bodies = [];
  const okFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({ acked_event_ids: body.events.map((e) => e.event_id), rejected_events: [] }),
    };
  };
  const sent = await sendSnapshot(snap, { endpoint: 'https://core-test.invalid/push', token: 'test', batchSize: 5, fetchImpl: okFetch });
  assert.equal(sent.ok, true);
  assert.equal(sent.batches, 4); // 19 su kien, lo 5
  assert.equal(sent.acked.length, 19);
  assert.ok(bodies.every((b) => b.sync_mode === 'events-v2' && b.events.length <= 5));

  let calls = 0;
  const rejectFetch = async (url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    if (calls === 2) {
      return {
        ok: false, status: 403,
        text: async () => JSON.stringify({
          rejected_events: [{ event_id: body.events[0].event_id, error_code: 'MISSING_DEPENDENCY', message: 'Thieu chi nhanh' }],
        }),
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ acked_event_ids: body.events.map((e) => e.event_id) }) };
  };
  const rejected = await sendSnapshot(snap, { endpoint: 'https://core-test.invalid/push', batchSize: 5, fetchImpl: rejectFetch });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.batches, 2);
  assert.equal(rejected.rejected[0].error_code, 'MISSING_DEPENDENCY');
  assert.equal(calls, 2); // dung ngay, khong gui lo sau

  const refused = await sendSnapshot({ events: [], errors: ['loi'] }, { endpoint: 'x', fetchImpl: okFetch });
  assert.equal(refused.ok, false);
  assert.equal(refused.refused, 'snapshot_errors');
  evidence(4, { batches: sent.batches, acked: sent.acked.length, rejectedAtBatch: rejected.batches });
});

test('5 markOutboxCutoff tren SQLite that: seq<=moc sent, seq sau moc giu pending', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunvex-snap575-'));
  const db = new DatabaseSync(path.join(dir, 'test.sqlite'));
  try {
    ensureOutboxTable(db);
    recordOutboxEvent(db, { ownerId: OWNER, entity: 'customer', entityId: 'cust-a', op: 'update', payload: { id: 'cust-a' } });
    recordOutboxEvent(db, { ownerId: OWNER, entity: 'product', entityId: 'prod-b', op: 'update', payload: { id: 'prod-b' } });
    recordOutboxEvent(db, { ownerId: OWNER, entity: 'order', entityId: 'ord-3', op: 'create', payload: { id: 'ord-3' } });
    const marked = markOutboxCutoff(db, OWNER, 2, 'snap-test575');
    assert.equal(marked, 2);
    const rows = listOutboxEvents(db, OWNER);
    assert.deepEqual(rows.map((r) => [r.seq, r.status]), [[1, 'sent'], [2, 'sent'], [3, 'pending']]);
    assert.equal(rows[0].ack.snapshot_cutoff_seq, 2);
    assert.equal(rows[0].ack.snapshot_id, 'snap-test575');
    // Danh dau lai khong doi them dong nao.
    assert.equal(markOutboxCutoff(db, OWNER, 2, 'snap-test575'), 0);
    evidence(5, { marked, statuses: rows.map((r) => r.status) });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('6 WEB-580 cham cong/nghi/giao: map nhan vien chac, dedupe event_id, thieu map giu loi', () => {
  const rec = {
    attendance_logs: [
      { id: 'att-580-1', ownerId: OWNER, userId: 'old-user-1', userName: 'NV Mot', userEmail: 'nv1@test.local', date: '2026-12-20', type: 'office', status: 'late', clientCheckInAt: Date.parse('2026-12-20T00:30:00Z'), clientCheckOutAt: Date.parse('2026-12-20T10:00:00Z'), location: { lat: 10.1, lng: 106.2 }, createdAt: '2026-12-20T00:30:00Z' },
      { id: 'leave-580-1', ownerId: OWNER, userId: 'old-user-1', userName: 'NV Mot', date: '2026-12-18', type: 'request', requestType: 'leave', dates: ['2026-12-25', '2026-12-24'], note: 'Nghi phep', status: 'approved', createdAt: '2026-12-18T01:00:00Z' },
    ],
    checkins: [{ id: 'chk-580-1', ownerId: OWNER, userId: 'old-user-2', userName: 'NV Hai', customerId: 'cust-a', customerName: 'Khach A', clientCheckInAt: Date.parse('2026-12-21T02:00:00Z'), createdAt: '2026-12-21T02:00:00Z' }],
    deliveries: [{ id: 'del-580-1', ownerId: OWNER, code: 'GH-580', orderId: 'ord-1', customerName: 'Khach A', status: 'DELIVERED', createdAt: '2026-12-21T03:00:00Z' }],
  };
  const opts = { ...OPTS, employeeMap: { 'old-user-1': 'emp-new-1', 'old-user-2': 'emp-new-2' } };
  const snap = buildSnapshot(rec, opts);
  assert.deepEqual(snap.errors, []);
  const byId = Object.fromEntries(snap.events.map((e) => [e.entity_id, e]));
  assert.equal(byId['att-580-1_in'].entity_type, 'attendances');
  assert.equal(byId['att-580-1_in'].payload.type, 'CHECK_IN');
  assert.equal(byId['att-580-1_in'].payload.employee_id, 'emp-new-1');
  assert.equal(byId['att-580-1_in'].payload.status, 'LATE');
  assert.equal(byId['att-580-1_out'].payload.type, 'CHECK_OUT');
  assert.equal(byId['leave-580-1'].entity_type, 'leave_requests');
  assert.equal(byId['leave-580-1'].payload.start_date, '2026-12-24');
  assert.equal(byId['leave-580-1'].payload.end_date, '2026-12-25');
  assert.equal(byId['leave-580-1'].payload.status, 'APPROVED');
  assert.equal(byId['chk-580-1_in'].payload.method, 'MARKET_CHECKIN');
  assert.equal(byId['del-580-1'].entity_type, 'deliveries');
  const again = buildSnapshot(rec, opts);
  assert.deepEqual(again.events.map((e) => e.event_id), snap.events.map((e) => e.event_id));
  const unmapped = buildSnapshot(rec, OPTS);
  assert.ok(unmapped.errors.some((e) => e.includes('chua map nhan vien')));
  evidence(6, { events: snap.events.length, ids: snap.events.map((e) => e.entity_id) });
});

test('7 WEB-580 debt payment am dao thu + ghi no 0 noop', () => {
  const rec = { debts: [
    { id: 'debt-neg-580', ownerId: OWNER, customerId: 'cust-a', type: 'payment', amount: -500000, createdAt: '2026-12-20T00:00:00Z' },
    { id: 'debt-zero-580', ownerId: OWNER, customerId: 'cust-a', type: 'debt_increase', amount: 0, createdAt: '2026-12-20T00:00:00Z' },
  ] };
  const snap = buildSnapshot(rec, OPTS);
  assert.deepEqual(snap.errors, []);
  const neg = snap.events.find((e) => e.entity_id === 'debt-neg-580');
  assert.equal(neg.payload.transaction_type, 'RECEIVABLE');
  assert.equal(neg.payload.amount, 500000);
  assert.equal(snap.events.some((e) => e.entity_id === 'debt-zero-580'), false);
});


test('8 WEB-581 shape that: dich man cu, vang lai, tra thua, NCC lech ledger, export items', () => {
  const rec = {
    customers: [{ id: 'c1', ownerId: OWNER, name: 'Khach 1', totalDebt: 555 }],
    suppliers: [{ id: 's1', ownerId: OWNER, name: 'NCC 1', totalDebt: 999 }],
    products: [{ id: 'p1', ownerId: OWNER, name: 'SP 1', stock: 7, priceImport: 10, priceSell: 20 }],
    orders: [
      { id: 'o1', ownerId: OWNER, customerId: 'c1', customerName: 'Khach 1', status: 'Đơn chốt', totalAmount: 1000, items: [] },
      { id: 'o2', ownerId: OWNER, customerId: 'unknown-1', customerName: 'Anh X', status: 'Đơn chốt', totalAmount: 500, items: [] },
      { id: 'o3', ownerId: OWNER, customerId: 'c1', customerName: 'Khach 1', status: 'Đơn nháp', totalAmount: 999, items: [] },
    ],
    purchase_orders: [
      { id: 'po1', ownerId: OWNER, supplierId: 's1', status: 'Hoàn thành', totalAmount: 2000, items: [] },
      { id: 'po2', ownerId: OWNER, supplierId: '', supplierName: 'Test NCC', status: 'Đã nhập', totalAmount: 777, items: [] },
    ],
    payments: [
      { id: 'pay1', ownerId: OWNER, customerId: 'c1', customerName: 'Khach 1', amount: 1300, date: '2026-12-20' },
      { id: 'pay2', ownerId: OWNER, customerId: 'unknown-1', customerName: 'Anh X', amount: 200, date: '2026-12-20' },
    ],
    debts: [
      { id: 'd1', ownerId: OWNER, customerId: 'c1', type: 'debt_increase', amount: 1000 },
      { id: 'd2', ownerId: OWNER, customerId: 'c1', type: 'payment', amount: 1000 },
      { id: 'd3', ownerId: OWNER, customerId: 'c1', type: 'adjustment', amount: 100, signedAmount: -100 },
      { id: 'd4', ownerId: OWNER, customerId: 'unknown-1', customerName: 'Anh X', type: 'payment', amount: 200 },
    ],
    supplier_debts: [
      { id: 'sd1', ownerId: OWNER, supplierId: 's1', type: 'debt_increase', amount: 2500 },
      { id: 'sd2', ownerId: OWNER, supplierId: 's1', type: 'payment', amount: 500 },
      { id: 'sd3', ownerId: OWNER, supplierId: 's1', type: 'cancellation', amount: 300 },
    ],
    inventory_logs: [
      { id: 'log1', ownerId: OWNER, type: 'export', items: [{ productId: 'p1', quantity: 2, previousStock: 9, newStock: 7 }] },
      { id: 'log-del', ownerId: OWNER, type: 'out', productId: 'p1', qty: 5, is_deleted: 1 },
    ],
  };
  const snap = buildSnapshot(rec, OPTS);
  assert.deepEqual(snap.errors, []);
  assert.deepEqual(snap.targets, { customerNet: 0, customerPositive: 300, supplierNet: 999 });
  assert.equal(snap.counts.guestCustomers, 1);
  const guest = snap.events.find((e) => e.entity_type === 'customers' && e.entity_id === 'guest_Anh X');
  assert.ok(guest);
  const o2 = snap.events.find((e) => e.entity_id === 'o2');
  assert.equal(o2.payload.customer_id, 'guest_Anh X');
  const p1 = snap.events.find((e) => e.entity_id === 'p1');
  assert.equal(p1.payload.cost_price, 10);
  assert.equal(p1.payload.selling_price, 20);
  const net = {};
  for (const e of snap.events.filter((x) => x.entity_type === 'debts_ledger')) {
    const partner = e.payload.customer_id || e.payload.supplier_id;
    const sign = ['RECEIVABLE', 'PAYABLE'].includes(e.payload.transaction_type) ? 1 : -1;
    net[partner] = (net[partner] || 0) + sign * e.payload.amount;
  }
  assert.deepEqual(net, { c1: -300, 'guest_Anh X': 300, s1: 999 });
  const stock = snap.events.filter((e) => e.entity_type === 'inventory_transactions')
    .reduce((sum, e) => sum + e.payload.quantity, 0);
  assert.equal(stock, 7);
  assert.equal(snap.events.some((e) => e.entity_id === 'log-del'), false);
});


test('9 WEB-582 NCC catalog totalDebt: ghi no bo sung tra du = 0, THONG 793500', () => {
  const snap = buildSnapshot({
    customers: [], products: [], orders: [], payments: [], debts: [],
    inventory_logs: [], order_items: [],
    suppliers: [
      { id: 'anh', ownerId: OWNER, name: 'ANH HOANG ANH', totalDebt: 0 },
      { id: 'thong', ownerId: OWNER, name: 'THONG', totalDebt: 793500 },
    ],
    purchase_orders: [
      { id: 'po-thong', ownerId: OWNER, supplierId: 'thong', status: 'Hoàn thành', totalAmount: 793500, items: [] },
    ],
    supplier_debts: [
      { id: 'sd-anh-1', ownerId: OWNER, supplierId: 'anh', type: 'debt_increase', amount: 374958358 },
      { id: 'sd-anh-2', ownerId: OWNER, supplierId: 'anh', type: 'payment', amount: 74958358 },
      { id: 'sd-anh-3', ownerId: OWNER, supplierId: 'anh', type: 'payment', amount: 300000000 },
      { id: 'sd-thong', ownerId: OWNER, supplierId: 'thong', type: 'debt_increase', amount: 793500 },
    ],
  }, OPTS);
  assert.deepEqual(snap.errors, []);
  assert.equal(snap.targets.supplierNet, 793500);
  const net = {};
  for (const e of snap.events.filter((x) => x.entity_type === 'debts_ledger')) {
    const partner = e.payload.supplier_id;
    const sign = e.payload.transaction_type === 'PAYABLE' ? 1 : -1;
    net[partner] = (net[partner] || 0) + sign * e.payload.amount;
  }
  assert.deepEqual(net, { anh: 0, thong: 793500 });
  assert.equal(snap.opening.debtAdjustments.filter((a) => a.kind === 'supplier').length, 0);
  evidence(9, { supplierNet: snap.targets.supplierNet, net });
});
