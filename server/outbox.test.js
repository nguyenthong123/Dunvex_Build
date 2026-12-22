import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// WEB-572 nghiem thu 1-7 tren DB test rieng + owner test + mock receiver.
// Khong tai khoan that, khong thong bao nhom that, khong DB production.
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunvex-outbox-test-'));
const OWNER = 'owner-test-572';
const OTHER_OWNER = 'owner-outside-572';

process.env.NODE_ENV = 'test';
process.env.DUNVEX_DB_PATH = path.join(testDir, 'test.sqlite');
delete process.env.DUNVEX_OUTBOX_ENABLED;
process.env.DUNVEX_OUTBOX_OWNER_ALLOWLIST = OWNER;
process.env.DUNVEX_OUTBOX_TOKEN = 'test-token-572';
process.env.DUNVEX_OUTBOX_BACKOFF_BASE_MS = '1000';

const database = await import('./db.js');
database.load(path.join(testDir, 'no-migration-source.json'));

// Mock phia nhan: ghi event_id da thay, trung event_id tra ack duplicate
// va KHONG tao ban ghi moi. Che do fail tra HTTP 500.
const receiver = {
  mode: 'ok',
  records: new Map(),
  receivedSeq: [],
  duplicateAcks: 0,
  authOk: 0,
};
const receiverServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    if (receiver.mode === 'fail') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'mock receiver down' }));
      return;
    }
    const body = JSON.parse(raw || '{}');
    if (req.headers.authorization === 'Bearer test-token-572') receiver.authOk++;
    if (receiver.records.has(body.event_id)) {
      receiver.duplicateAcks++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ack: true, duplicate: true, event_id: body.event_id }));
      return;
    }
    receiver.records.set(body.event_id, body);
    receiver.receivedSeq.push(body.seq);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ack: true, event_id: body.event_id }));
  });
});
await new Promise((resolve) => receiverServer.listen(0, '127.0.0.1', resolve));
const receiverUrl = `http://127.0.0.1:${receiverServer.address().port}/outbox`;
process.env.DUNVEX_OUTBOX_ENDPOINT = receiverUrl;

after(async () => {
  await new Promise((resolve) => receiverServer.close(resolve));
  database.close();
  fs.rmSync(testDir, { recursive: true, force: true });
});

function evidence(step, data) {
  console.log(`WEB572_EVIDENCE ${JSON.stringify({ step, ...data })}`);
}

test('1 flag TAT: tao khach+SP+don luu OK, outbox 0', async () => {
  database.create('customers', { ownerId: OWNER, name: 'Khach TEST off' }, 'cust-off-572');
  database.create('products', { ownerId: OWNER, name: 'SP TEST off', price: 1000 }, 'prod-off-572');
  database.create('orders', {
    ownerId: OWNER, orderCode: 'TEST-WEB572-OFF', customerId: 'cust-off-572',
    totalAmount: 2000, items: [{ productId: 'prod-off-572', qty: 2, price: 1000 }],
  }, 'ord-off-572');
  assert.equal(database.getById('orders', 'ord-off-572')?.orderCode, 'TEST-WEB572-OFF');
  assert.equal(database.countOutboxEvents(), 0);
  const summary = await database.runOutboxOnce();
  assert.equal(summary.skipped, 'flag_off');
  assert.equal(summary.sent, 0);
  evidence(1, { savedOrder: 'ord-off-572', outbox: database.countOutboxEvents(), workerSkipped: summary.skipped });
});

test('2 flag BAT owner test: 3 pending seq tang, sua don +1 update, xoa SP +1 delete', () => {
  process.env.DUNVEX_OUTBOX_ENABLED = '1';
  database.create('customers', { ownerId: OWNER, name: 'Khach TEST 572', phone: '0900000572' }, 'cust-572');
  database.create('products', { ownerId: OWNER, name: 'SP TEST 572', price: 50000 }, 'prod-572');
  // Don + dong don (order_items) ghi cung transaction: dung 1 su kien orders,
  // payload kem dong don.
  database.withTransaction(() => {
    database.create('orders', {
      ownerId: OWNER, orderCode: 'TEST-WEB572-001', customerId: 'cust-572', totalAmount: 100000,
    }, 'ord-572');
    database.create('order_items', {
      ownerId: OWNER, orderId: 'ord-572', productId: 'prod-572', qty: 2, price: 50000,
    }, 'item-572');
  });
  let events = database.listOutboxEvents(OWNER);
  assert.equal(events.length, 3);
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(events.map((e) => e.entity), ['customer', 'product', 'order']);
  assert.deepEqual(events.map((e) => e.op), ['create', 'create', 'create']);
  assert.equal(events[0].payload.name, 'Khach TEST 572');
  assert.equal(events[2].payload.orderCode, 'TEST-WEB572-001');
  assert.equal(events[2].payload.items.length, 1);
  assert.equal(events[2].payload.items[0].productId, 'prod-572');
  assert.equal(events[2].payload.items[0].qty, 2);
  assert.equal(new Set(events.map((e) => e.event_id)).size, 3);

  database.update('orders', 'ord-572', { totalAmount: 120000 });
  assert.equal(database.remove('products', 'prod-572'), true);
  // users/auth khong bao gio duoc bat, ke ca owner trong allowlist.
  database.create('users', { ownerId: OWNER, email: 'test572@example.com', password: 'hash-test' }, 'user-572');

  events = database.listOutboxEvents(OWNER);
  assert.equal(events.length, 5);
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.equal(events[3].entity, 'order');
  assert.equal(events[3].op, 'update');
  assert.equal(events[3].payload.totalAmount, 120000);
  assert.equal(events[4].entity, 'product');
  assert.equal(events[4].op, 'delete');
  assert.equal(events[4].payload.deleted, true);
  assert.equal(events[4].payload.id, 'prod-572');
  assert.equal(database.countOutboxEvents({ ownerId: OWNER, status: 'pending' }), 5);
  assert.equal(JSON.stringify(events).includes('hash-test'), false);
  evidence(2, {
    pending: 5, seq: events.map((e) => e.seq),
    entities: events.map((e) => `${e.entity}:${e.op}`),
    orderItemsInPayload: events[2].payload.items.length,
  });
});

test('3 rollback: du lieu va su kien deu khong ton tai', () => {
  const before = database.countOutboxEvents({ ownerId: OWNER });
  assert.throws(() => {
    database.withTransaction(() => {
      database.create('customers', { ownerId: OWNER, name: 'Khach rollback' }, 'cust-rollback-572');
      throw new Error('simulated failure after write');
    });
  }, /simulated failure/);
  assert.equal(database.getById('customers', 'cust-rollback-572'), null);
  assert.equal(database.countOutboxEvents({ ownerId: OWNER }), before);
  assert.equal(database.listOutboxEvents(OWNER).some((e) => e.entity_id === 'cust-rollback-572'), false);
  evidence(3, { customerAfterRollback: null, outboxBefore: before, outboxAfter: database.countOutboxEvents({ ownerId: OWNER }) });
});

test('4 owner ngoai allowlist (flag bat): 0 su kien', () => {
  database.create('customers', { ownerId: OTHER_OWNER, name: 'Khach ngoai allowlist' }, 'cust-other-572');
  assert.equal(database.getById('customers', 'cust-other-572')?.name, 'Khach ngoai allowlist');
  assert.equal(database.countOutboxEvents({ ownerId: OTHER_OWNER }), 0);
  evidence(4, { otherOwnerOutbox: database.countOutboxEvents({ ownerId: OTHER_OWNER }) });
});

test('5 day mock ack het pending 0, day lai cung event_id khong tang ban ghi', async () => {
  const eventsBefore = database.listOutboxEvents(OWNER);
  const summary = await database.runOutboxOnce();
  assert.equal(summary.sent, 5);
  assert.equal(database.countOutboxEvents({ ownerId: OWNER, status: 'pending' }), 0);
  assert.equal(receiver.records.size, 5);
  assert.deepEqual(receiver.receivedSeq, [1, 2, 3, 4, 5]);
  assert.equal(receiver.authOk, 5);

  // Day lai toan bo cung event_id: duplicate ack, phia nhan khong tang.
  for (const event of eventsBefore) {
    const res = await fetch(receiverUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token-572' },
      body: JSON.stringify({
        event_id: event.event_id, owner_id: event.owner_id, seq: event.seq,
        entity: event.entity, entity_id: event.entity_id, op: event.op,
        payload: event.payload, created_at: event.created_at,
      }),
    });
    const body = await res.json();
    assert.equal(body.ack, true);
    assert.equal(body.duplicate, true);
  }
  assert.equal(receiver.records.size, 5);
  assert.equal(receiver.duplicateAcks, 5);
  const again = await database.runOutboxOnce();
  assert.equal(again.sent, 0);
  evidence(5, {
    sent: summary.sent, pending: 0, receiverRecords: receiver.records.size,
    receivedSeq: [...receiver.receivedSeq], duplicateAcks: receiver.duplicateAcks,
  });
});

test('6 phia nhan loi: tao don van OK, attempts tang, seq sau khong vuot, bat lai day het', async () => {
  receiver.mode = 'fail';
  database.create('orders', {
    ownerId: OWNER, orderCode: 'TEST-WEB572-002', customerId: 'cust-572',
    totalAmount: 50000, items: [{ productId: 'prod-off-572', qty: 1, price: 50000 }],
  }, 'ord-572-2');
  database.create('orders', {
    ownerId: OWNER, orderCode: 'TEST-WEB572-003', customerId: 'cust-572',
    totalAmount: 60000, items: [{ productId: 'prod-off-572', qty: 1, price: 60000 }],
  }, 'ord-572-3');
  assert.equal(database.getById('orders', 'ord-572-2')?.orderCode, 'TEST-WEB572-002');
  assert.equal(database.countOutboxEvents({ ownerId: OWNER, status: 'pending' }), 2);

  const fail1 = await database.runOutboxOnce();
  assert.equal(fail1.sent, 0);
  assert.equal(fail1.failed, 1);
  let events = database.listOutboxEvents(OWNER).filter((e) => e.status === 'pending');
  assert.deepEqual(events.map((e) => e.seq), [6, 7]);
  assert.equal(events[0].attempts, 1);
  assert.ok(events[0].next_retry_at);
  assert.ok(events[0].last_error.includes('500'));
  assert.equal(events[0].last_error.includes('test-token-572'), false);
  assert.equal(events[1].attempts, 0); // seq 7 khong vuot seq 6 dang loi
  assert.equal(receiver.records.size, 5);

  const fail2 = await database.runOutboxOnce({ now: () => Date.now() + 60000 });
  assert.equal(fail2.failed, 1);
  events = database.listOutboxEvents(OWNER).filter((e) => e.status === 'pending');
  assert.equal(events[0].attempts, 2);
  assert.equal(events[1].attempts, 0);

  receiver.mode = 'ok';
  const recovered = await database.runOutboxOnce({ now: () => Date.now() + 120000 });
  assert.equal(recovered.sent, 2);
  assert.equal(database.countOutboxEvents({ ownerId: OWNER, status: 'pending' }), 0);
  assert.deepEqual(receiver.receivedSeq, [1, 2, 3, 4, 5, 6, 7]);
  evidence(6, {
    ordersCreatedWhileReceiverDown: ['ord-572-2', 'ord-572-3'],
    attemptsSeq6: 2, attemptsSeq7BeforeRecovery: 0,
    sentAfterRecovery: recovered.sent, pending: 0,
    receivedSeq: [...receiver.receivedSeq],
  });
});

test('7 API that app cu local DB test: len/xem don, doi chieu outbox', async (context) => {
  const express = (await import('express')).default;
  const { createSession } = await import('./auth-session.js');
  const dataApi = (await import('./routes/data-api.js')).default;
  const user = database.getById('users', 'user-572');
  const session = createSession({ ...user, uid: 'user-572', role: 'admin' });
  const app = express();
  app.use(express.json());
  app.use('/api/data', dataApi);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/data`;
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` };

  const createRes = await fetch(`${base}/orders`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'ord-api-572', orderCode: 'TEST-WEB572-API', customerId: 'cust-572',
      totalAmount: 123000, status: 'Moi',
      items: [{ productId: 'prod-off-572', qty: 1, price: 123000 }],
    }),
  });
  const created = await createRes.json();
  assert.equal(createRes.status, 200);
  assert.equal(created.data.orderCode, 'TEST-WEB572-API');

  const getRes = await fetch(`${base}/orders/ord-api-572`, { headers });
  const fetched = await getRes.json();
  assert.equal(getRes.status, 200);
  const orderDoc = fetched.data || fetched;
  assert.equal(orderDoc.orderCode, 'TEST-WEB572-API');
  assert.equal(orderDoc.totalAmount, 123000);

  const events = database.listOutboxEvents(OWNER).filter((e) => e.entity_id === 'ord-api-572');
  assert.equal(events.length, 1);
  assert.equal(events[0].entity, 'order');
  assert.equal(events[0].op, 'create');
  assert.equal(events[0].status, 'pending');
  assert.equal(events[0].payload.orderCode, 'TEST-WEB572-API');
  assert.equal(events[0].payload.items.length, 1);
  evidence(7, {
    apiOrder: orderDoc.orderCode, apiTotal: orderDoc.totalAmount,
    outboxSeq: events[0].seq, outboxStatus: events[0].status,
    totalOutboxOwner: database.countOutboxEvents({ ownerId: OWNER }),
    pendingOwner: database.countOutboxEvents({ ownerId: OWNER, status: 'pending' }),
  });
});

// --- Lat phieu thu/ton: payments/debts/inventory_logs/purchase_orders/
// supplier_debts vao outbox, flag van chi bat cho owner test. ---
test('8 phieu thu/cong no/ton/PO: 5 create + sua phieu thu + xoa cong no', () => {
  assert.equal(process.env.DUNVEX_OUTBOX_ENABLED, '1');
  database.create('payments', {
    ownerId: OWNER, customerId: 'cust-572', orderId: 'ord-572', amount: 40000, method: 'cash',
  }, 'pay-572');
  database.create('debts', {
    ownerId: OWNER, customerId: 'cust-572', orderId: 'ord-572', amount: 80000, remaining: 80000,
  }, 'debt-572');
  database.create('inventory_logs', {
    ownerId: OWNER, productId: 'prod-off-572', type: 'out', direction: 'out',
    referenceType: 'order', referenceId: 'ord-572', qty: 2, stockBefore: 10, stockAfter: 8,
  }, 'inv-572');
  database.create('purchase_orders', {
    ownerId: OWNER, supplierId: 'sup-572', code: 'TEST-WEB572-PO', totalAmount: 300000,
    items: [{ productId: 'prod-off-572', qty: 10, price: 30000 }],
  }, 'po-572');
  database.create('supplier_debts', {
    ownerId: OWNER, supplierId: 'sup-572', purchaseOrderId: 'po-572', amount: 300000, remaining: 300000,
  }, 'supdebt-572');

  let events = database.listOutboxEvents(OWNER).filter((e) => e.seq >= 9);
  assert.deepEqual(events.map((e) => e.seq), [9, 10, 11, 12, 13]);
  assert.deepEqual(events.map((e) => e.entity),
    ['payment', 'debt', 'inventory_log', 'purchase_order', 'supplier_debt']);
  assert.deepEqual(events.map((e) => e.op),
    ['create', 'create', 'create', 'create', 'create']);
  assert.equal(events[0].payload.amount, 40000);
  assert.equal(events[2].payload.stockAfter, 8);
  assert.equal(events[3].payload.items.length, 1);
  assert.equal(events[4].payload.remaining, 300000);

  database.update('payments', 'pay-572', { amount: 45000 });
  assert.equal(database.remove('debts', 'debt-572'), true);
  events = database.listOutboxEvents(OWNER).filter((e) => e.seq >= 14);
  assert.deepEqual(events.map((e) => e.seq), [14, 15]);
  assert.equal(events[0].entity, 'payment');
  assert.equal(events[0].op, 'update');
  assert.equal(events[0].payload.amount, 45000);
  assert.equal(events[1].entity, 'debt');
  assert.equal(events[1].op, 'delete');
  assert.equal(events[1].payload.deleted, true);

  // Rollback phieu chi NCC: du lieu + su kien deu khong ton tai.
  const before = database.countOutboxEvents({ ownerId: OWNER });
  assert.throws(() => {
    database.withTransaction(() => {
      database.create('supplier_debts', {
        ownerId: OWNER, supplierId: 'sup-572', amount: 1000, remaining: 1000,
      }, 'supdebt-rollback-572');
      throw new Error('simulated failure after write');
    });
  }, /simulated failure/);
  assert.equal(database.getById('supplier_debts', 'supdebt-rollback-572'), null);
  assert.equal(database.countOutboxEvents({ ownerId: OWNER }), before);

  // Owner ngoai allowlist: phieu thu luu OK, 0 su kien.
  database.create('payments', { ownerId: OTHER_OWNER, amount: 999 }, 'pay-other-572');
  assert.equal(database.getById('payments', 'pay-other-572')?.amount, 999);
  assert.equal(database.countOutboxEvents({ ownerId: OTHER_OWNER }), 0);
  assert.equal(database.countOutboxEvents({ ownerId: OWNER, status: 'pending' }), 8);
  evidence(8, {
    entities: database.listOutboxEvents(OWNER).filter((e) => e.seq >= 9)
      .map((e) => `${e.seq}:${e.entity}:${e.op}`),
    pending: database.countOutboxEvents({ ownerId: OWNER, status: 'pending' }),
    otherOwnerOutbox: database.countOutboxEvents({ ownerId: OTHER_OWNER }),
  });
});

test('9 day het phieu thu/ton sang mock: pending 0, gui lai khong trung', async () => {
  const newEvents = database.listOutboxEvents(OWNER).filter((e) => e.seq >= 9);
  const summary = await database.runOutboxOnce();
  assert.equal(summary.sent, 8); // seq 8 (don API) + 9..15
  assert.equal(database.countOutboxEvents({ ownerId: OWNER, status: 'pending' }), 0);
  assert.equal(receiver.records.size, 15);
  assert.deepEqual(receiver.receivedSeq,
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  const dupBefore = receiver.duplicateAcks;
  for (const event of newEvents) {
    const res = await fetch(receiverUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token-572' },
      body: JSON.stringify({
        event_id: event.event_id, owner_id: event.owner_id, seq: event.seq,
        entity: event.entity, entity_id: event.entity_id, op: event.op,
        payload: event.payload, created_at: event.created_at,
      }),
    });
    const body = await res.json();
    assert.equal(body.duplicate, true);
  }
  assert.equal(receiver.records.size, 15);
  assert.equal(receiver.duplicateAcks, dupBefore + 7);
  evidence(9, {
    sent: summary.sent, pending: 0, receiverRecords: receiver.records.size,
    receivedSeq: [...receiver.receivedSeq],
  });
});

test('10 flag TAT phieu thu/ton: luu OK 0 su kien, don TEST ve nen pending 0', async () => {
  delete process.env.DUNVEX_OUTBOX_ENABLED;
  const before = database.countOutboxEvents({ ownerId: OWNER });
  database.create('payments', { ownerId: OWNER, amount: 12345 }, 'pay-off-572');
  database.create('inventory_logs', {
    ownerId: OWNER, productId: 'prod-off-572', type: 'in', qty: 5, stockBefore: 8, stockAfter: 13,
  }, 'inv-off-572');
  assert.equal(database.getById('payments', 'pay-off-572')?.amount, 12345);
  assert.equal(database.countOutboxEvents({ ownerId: OWNER }), before);
  const summary = await database.runOutboxOnce();
  assert.equal(summary.skipped, 'flag_off');
  // Don data TEST cua lat nay (flag tat nen xoa khong sinh su kien).
  assert.equal(database.remove('payments', 'pay-off-572'), true);
  assert.equal(database.remove('inventory_logs', 'inv-off-572'), true);
  assert.equal(database.getById('payments', 'pay-off-572'), null);
  assert.equal(database.getById('inventory_logs', 'inv-off-572'), null);
  assert.equal(database.countOutboxEvents({ ownerId: OWNER, status: 'pending' }), 0);
  evidence(10, {
    outboxBefore: before,
    outboxAfter: database.countOutboxEvents({ ownerId: OWNER }),
    pending: 0, workerSkipped: summary.skipped, cleanedTestRecords: 2,
  });
});
