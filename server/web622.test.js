import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';

const { buildCorePush } = await import('./core-map.js');
const { ensureOutboxTable, recordOutboxEvent, runOutboxOnce, listOutboxEvents, resetBootstrapCache } =
  await import('./outbox.js');

const OPTS = { branchId: 'branch-622', warehouseId: 'wh-622' };
function ev(seq, entity, entityId, op, payload) {
  return { event_id: `ev-622-${seq}`, owner_id: 'owner-622', seq, entity,
    entity_id: entityId, op, payload, created_at: '2026-12-26T07:22:22.607Z' };
}
const orderPayload = {
  customerId: 'cust-622', customerName: 'Khach 622', status: 'Đơn chốt',
  orderDate: '2026-07-14', createdAt: '2026-07-14T03:00:00.000Z',
  updatedAt: '2026-07-23T03:00:00.000Z', totalAmount: 17034000,
  paidAmount: 0, items: [{ productId: 'prod-622', qty: 1, price: 17034000 }],
};

test('WEB-622 mapOrder giu order_date + created_at trong extra_data', () => {
  const { push, errors } = buildCorePush([
    ev(1, 'order', 'ord-622', 'create', orderPayload)], OPTS);
  assert.deepEqual(errors, []);
  const extra = push.events[0].payload.extra_data;
  assert.equal(extra.order_date, '2026-07-14');
  assert.equal(extra.created_at, '2026-07-14T03:00:00.000Z');
});

test('WEB-622 create lai don da ton tai Core (co base) -> RESTORE + base_version', () => {
  const { push, errors } = buildCorePush([
    ev(2, 'order', 'ord-622', 'create', orderPayload)],
    { ...OPTS, baseVersions: { 'ord-622': 3 } });
  assert.deepEqual(errors, []);
  assert.equal(push.events[0].action, 'RESTORE');
  assert.equal(push.events[0].payload.base_version, 3);
});

test('WEB-622 create that (khong base) van UPSERT khong base_version', () => {
  const { push } = buildCorePush([
    ev(3, 'order', 'ord-new-622', 'create', orderPayload)], OPTS);
  assert.equal(push.events[0].action, 'UPSERT');
  assert.equal(push.events[0].payload.base_version, undefined);
});

function makeDb() {
  const db = new Database(':memory:');
  ensureOutboxTable(db);
  return db;
}
const ENV = {
  DUNVEX_OUTBOX_ENABLED: '1', DUNVEX_OUTBOX_CORE_MODE: '1',
  DUNVEX_OUTBOX_ENDPOINT: 'https://core.test/api/v1/app/sync/legacy-push',
  DUNVEX_OUTBOX_TOKEN: 'token-622', DUNVEX_OUTBOX_OWNER_ALLOWLIST: 'owner-622',
  DUNVEX_OUTBOX_BRANCH_ID: 'branch-622',
};

test('WEB-622 VERSION_REQUIRED rebase server_version roi gui lai dung 1 lan, FIFO sau chay tiep', async () => {
  const db = makeDb();
  recordOutboxEvent(db, { ownerId: 'owner-622', entity: 'order',
    entityId: 'ord-622', op: 'create', payload: orderPayload });
  recordOutboxEvent(db, { ownerId: 'owner-622', entity: 'customer',
    entityId: 'cust-622', op: 'update', payload: { name: 'Khach 622' } });
  const bodies = [];
  let orderPushes = 0;
  const fetchImpl = async (url, init) => {
    if (String(url).includes('bootstrap')) {
      return { ok: true, status: 200, text: async () => JSON.stringify(
        { data: { orders: [], customers: [{ id: 'cust-622', extra_data: { server_version: 2 } }] } }) };
    }
    const body = JSON.parse(init.body); bodies.push(body);
    const first = body.events[0];
    if (first.entity_type === 'orders' && ++orderPushes === 1) {
      return { ok: false, status: 409, text: async () => JSON.stringify({
        rejected_events: [{ event_id: first.event_id,
          error_code: 'VERSION_REQUIRED', server_version: 3,
          message: 'base_version is required' }] }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(
      { acked_event_ids: body.events.map((e) => e.event_id) }) };
  };
  // Luot 1: bi VERSION_REQUIRED, phai luu base + giu pending (khong failed)
  await runOutboxOnce(db, { env: ENV, fetchImpl, force: true });
  let rows = listOutboxEvents(db, 'owner-622');
  assert.equal(rows[0].status, 'pending');
  assert.equal(rows[0].payload._core_base_version, 3);
  // Luot 2 (sau backoff): RESTORE + base 3, ACK; event sau chay tiep
  const summary = await runOutboxOnce(db, { env: ENV, fetchImpl, force: true,
    now: () => Date.now() + 3600000 });
  rows = listOutboxEvents(db, 'owner-622');
  assert.deepEqual(rows.map((r) => r.status), ['sent', 'sent']);
  const restorePush = bodies.find((b) => b.events[0].action === 'RESTORE');
  assert.ok(restorePush, 'phai gui RESTORE');
  assert.equal(restorePush.events[0].payload.base_version, 3);
  assert.equal(restorePush.events[0].payload.extra_data.order_date, '2026-07-14');
  assert.equal(summary.sent, 2);
});

test('WEB-622 failed head VERSION_REQUIRED duoc replay sau deploy, khong chan FIFO vinh vien', async () => {
  const db = makeDb();
  const e1 = recordOutboxEvent(db, { ownerId: 'owner-622', entity: 'order',
    entityId: 'ord-622', op: 'create', payload: orderPayload });
  recordOutboxEvent(db, { ownerId: 'owner-622', entity: 'customer',
    entityId: 'cust-622', op: 'create', payload: { name: 'Khach 622' } });
  db.prepare("UPDATE _outbox_events SET status='failed', attempts=20, last_error=? WHERE event_id=?")
    .run('core rejected: VERSION_REQUIRED base_version is required', e1.event_id);
  let orderPushes = 0;
  const fetchImpl = async (url, init) => {
    if (String(url).includes('bootstrap')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: { orders: [], customers: [] } }) };
    }
    const body = JSON.parse(init.body);
    const first = body.events[0];
    if (first.entity_type === 'orders' && ++orderPushes === 1) {
      return { ok: false, status: 409, text: async () => JSON.stringify({
        rejected_events: [{ event_id: first.event_id,
          error_code: 'VERSION_REQUIRED', server_version: 3, message: 'x' }] }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(
      { acked_event_ids: body.events.map((e) => e.event_id) }) };
  };
  await runOutboxOnce(db, { env: ENV, fetchImpl, force: true });
  await runOutboxOnce(db, { env: ENV, fetchImpl, force: true,
    now: () => Date.now() + 3600000 });
  const rows = listOutboxEvents(db, 'owner-622');
  assert.deepEqual(rows.map((r) => r.status), ['sent', 'sent']);
});

test('WEB-622 recreate don guest: guest-debt id moi theo seq, khong trung immutable cu', () => {
  const guestPayload = { ...orderPayload, customerId: null, customerName: 'ANH THINH 622' };
  const first = buildCorePush([ev(10, 'order', 'ord-guest-622', 'create', guestPayload)], OPTS);
  const again = buildCorePush([ev(11, 'order', 'ord-guest-622', 'create', guestPayload)],
    { ...OPTS, baseVersions: { 'ord-guest-622': 3 } });
  const ids = (p) => p.events.filter((e) => e.entity_type === 'debts_ledger').map((e) => e.entity_id);
  assert.deepEqual(ids(first.push), ['guest_debt_ord-guest-622']);
  assert.deepEqual(ids(again.push), ['guest_debt_ord-guest-622_r11']);
  assert.equal(again.push.events.find((e) => e.entity_type === 'orders').action, 'RESTORE');
});

test('WEB-622 bootstrap cache qua tick, ack revision lam base tiep khong fetch lai', async () => {
  resetBootstrapCache();
  const db = makeDb();
  for (let i = 0; i < 3; i++) {
    recordOutboxEvent(db, { ownerId: 'owner-622', entity: 'product',
      entityId: 'prod-cache-622', op: 'update',
      payload: { name: 'SP cache 622', price: 1000 + i } });
  }
  let bootstrapFetches = 0; let revision = 5; const bases = [];
  const fetchImpl = async (url, init) => {
    if (String(url).includes('bootstrap')) {
      bootstrapFetches++;
      return { ok: true, status: 200, text: async () => JSON.stringify(
        { data: { products: [{ id: 'prod-cache-622', extra_data: { server_version: 5 } }] } }) };
    }
    const body = JSON.parse(init.body);
    bases.push(body.events[0].payload.base_version);
    revision++;
    return { ok: true, status: 200, text: async () => JSON.stringify({
      acked_event_ids: body.events.map((e) => e.event_id),
      data: { ack_details: body.events.map((e) => ({ event_id: e.event_id,
        entity_type: e.entity_type, entity_id: e.entity_id,
        server_applied_revision: revision })) } }) };
  };
  await runOutboxOnce(db, { env: ENV, fetchImpl, force: true, limitPerOwner: 1 });
  await runOutboxOnce(db, { env: ENV, fetchImpl, force: true, limitPerOwner: 1 });
  await runOutboxOnce(db, { env: ENV, fetchImpl, force: true, limitPerOwner: 1 });
  assert.deepEqual(listOutboxEvents(db, 'owner-622').map((r) => r.status),
    ['sent', 'sent', 'sent']);
  assert.deepEqual(bases, [5, 6, 7]);
  assert.equal(bootstrapFetches, 1);
});

test('WEB-622 bootstrap treo thi timeout, khong treo ca tick FIFO', async () => {
  resetBootstrapCache();
  const db = makeDb();
  recordOutboxEvent(db, { ownerId: 'owner-622', entity: 'product',
    entityId: 'prod-hang-622', op: 'update', payload: { name: 'SP treo 622' } });
  const fetchImpl = async (url, init) => {
    if (String(url).includes('bootstrap')) {
      return new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    const body = JSON.parse(init.body);
    return { ok: true, status: 200, text: async () => JSON.stringify(
      { acked_event_ids: body.events.map((e) => e.event_id) }) };
  };
  const started = Date.now();
  const summary = await runOutboxOnce(db, { env: ENV, fetchImpl, force: true,
    bootstrapTimeoutMs: 50 });
  assert.ok(Date.now() - started < 5000, 'tick khong duoc treo theo bootstrap');
  assert.equal(summary.sent, 1);
});

test('WEB-622 batch push nhieu event mot request, FIFO giu nguyen', async () => {
  resetBootstrapCache();
  const db = makeDb();
  for (let i = 0; i < 3; i++) {
    recordOutboxEvent(db, { ownerId: 'owner-622', entity: 'product',
      entityId: `prod-batch-622-${i}`, op: 'update',
      payload: { name: `SP batch ${i}`, price: 1000 + i } });
  }
  let posts = 0;
  const fetchImpl = async (url, init) => {
    if (String(url).includes('bootstrap')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: {
        products: [0, 1, 2].map((i) => ({ id: `prod-batch-622-${i}`,
          extra_data: { server_version: 5 } })) } }) };
    }
    posts++;
    const body = JSON.parse(init.body);
    assert.equal(body.events.length, 3);
    return { ok: true, status: 200, text: async () => JSON.stringify({
      acked_event_ids: body.events.map((e) => e.event_id),
      data: { ack_details: body.events.map((e) => ({ event_id: e.event_id,
        entity_type: e.entity_type, entity_id: e.entity_id,
        server_applied_revision: 6 })) } }) };
  };
  const summary = await runOutboxOnce(db, { env: ENV, fetchImpl, force: true });
  assert.equal(posts, 1);
  assert.equal(summary.sent, 3);
  assert.deepEqual(listOutboxEvents(db, 'owner-622').map((r) => r.status),
    ['sent', 'sent', 'sent']);
});

test('WEB-622 audit profit: totalProfit tinh lai total-cost-shipping, khong copy stored lech 310k', () => {
  const payload = { ...orderPayload, totalAmount: 9990000, subTotal: 9990000,
    totalCost: 9266000, totalProfit: 1034000, adjustmentValue: 0,
    discountValue: 0 };
  const { push, errors } = buildCorePush([
    ev(6221, 'order', 'ord-profit-622', 'update', payload)], OPTS);
  assert.deepEqual(errors, []);
  const extra = push.events[0].payload.extra_data;
  assert.equal(extra.totalProfit, 724000);
  assert.equal(extra.total_profit, 724000);
  const ship = { ...payload, totalAmount: 10000000, adjustmentValue: 50000 };
  const r2 = buildCorePush([ev(6222, 'order', 'ord-profit-623', 'update', ship)], OPTS);
  assert.equal(r2.push.events[0].payload.extra_data.totalProfit, 10000000 - 9266000 - 50000);
});
