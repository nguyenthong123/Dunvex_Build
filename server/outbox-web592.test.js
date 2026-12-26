import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { countOutboxEvents, recordOutboxEvent, runOutboxOnce, resetBootstrapCache } from './outbox.js';

// WEB-622: cache bootstrap song qua tick, test phai reset de cach ly.
beforeEach(() => resetBootstrapCache());

// WEB-592: endpoint legacy-push phai suy ra legacy-bootstrap de lay
// base_version cho order update/delete; thieu la Core reject
// VERSION_REQUIRED, head FIFO failed chan ca hang doi sau (Nhat Dang
// 78 pending + 1 failed). DB test trong bo nho, mock Core, khong token that.
const OWNER = 'owner-592';

function env592(extra = {}) {
  return {
    DUNVEX_OUTBOX_ENABLED: '1',
    DUNVEX_OUTBOX_CORE_MODE: '1',
    DUNVEX_OUTBOX_OWNER_ALLOWLIST: OWNER,
    DUNVEX_OUTBOX_ENDPOINT: 'https://core.example.test/api/v1/app/sync/legacy-push',
    DUNVEX_OUTBOX_BACKOFF_BASE_MS: '1000',
    DUNVEX_OUTBOX_OWNER_CONFIG_JSON: JSON.stringify({
      [OWNER]: {
        token: 'token-592', branchId: 'branch-592', warehouseId: 'warehouse-592',
        restoreEpoch: 3, deviceId: 'legacy-592',
      },
    }),
    ...extra,
  };
}

function orderUpdateEvent(db, id) {
  return recordOutboxEvent(db, {
    ownerId: OWNER, entity: 'order', entityId: id, op: 'update',
    payload: {
      id, orderCode: `TEST-${id}`, customerId: 'cust-592',
      totalAmount: 200000, status: 'CONFIRMED',
      items: [{ productId: 'prod-592', qty: 2, price: 100000 }],
    },
  });
}

test('WEB-592 legacy-push: lay base_version tu legacy-bootstrap roi moi push', async () => {
  const db = new DatabaseSync(':memory:');
  orderUpdateEvent(db, 'ord-592');
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method || 'GET' });
    if ((init.method || 'GET') === 'GET') {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          success: true,
          data: { orders: [{ id: 'ord-592', server_version: 7 }] },
        }),
      };
    }
    const body = JSON.parse(init.body);
    calls[calls.length - 1].baseVersion = body.events[0].payload.base_version;
    if (body.events[0].payload.base_version !== 7) {
      return {
        ok: false, status: 409,
        text: async () => JSON.stringify({
          rejected_events: [{
            event_id: body.events[0].event_id,
            error_code: 'VERSION_REQUIRED',
            message: 'base_version is required for updating or deleting existing orders',
          }],
        }),
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ack: true }) };
  };
  const summary = await runOutboxOnce(db, { env: env592(), fetchImpl });
  assert.equal(summary.sent, 1);
  assert.equal(countOutboxEvents(db, { status: 'pending' }), 0);
  assert.equal(calls[0].method, 'GET');
  assert.match(calls[0].url, /\/legacy-bootstrap$/);
  assert.equal(calls[1].baseVersion, 7);
  db.close();
});

test('WEB-592 product delete: version trong extra_data.server_version', async () => {
  const db = new DatabaseSync(':memory:');
  recordOutboxEvent(db, {
    ownerId: OWNER, entity: 'product', entityId: 'prod-592-del', op: 'delete',
    payload: { id: 'prod-592-del', name: 'SP test 592' },
  });
  const calls = [];
  const fetchImpl = async (url, init) => {
    if ((init.method || 'GET') === 'GET') {
      calls.push({ url, method: 'GET' });
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          success: true,
          data: { products: [{ id: 'prod-592-del', extra_data: { server_version: 4 } }] },
        }),
      };
    }
    const body = JSON.parse(init.body);
    calls.push({ url, method: 'POST', baseVersion: body.events[0].payload.base_version });
    if (body.events[0].payload.base_version !== 4) {
      return {
        ok: false, status: 409,
        text: async () => JSON.stringify({
          rejected_events: [{
            event_id: body.events[0].event_id,
            error_code: 'VERSION_REQUIRED',
            message: 'base_version is required for updating or deleting existing products',
          }],
        }),
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ack: true }) };
  };
  const summary = await runOutboxOnce(db, { env: env592(), fetchImpl });
  assert.equal(summary.sent, 1);
  assert.equal(calls[1].baseVersion, 4);
  db.close();
});

test('WEB-592 cache bootstrap 1 tick: don khac dung cache, cung don lay tuoi', async () => {
  const db = new DatabaseSync(':memory:');
  orderUpdateEvent(db, 'ord-592-a');
  orderUpdateEvent(db, 'ord-592-b');
  orderUpdateEvent(db, 'ord-592-a');
  let gets = 0;
  const versions = { 'ord-592-a': 3, 'ord-592-b': 5 };
  const pushed = [];
  const fetchImpl = async (url, init) => {
    if ((init.method || 'GET') === 'GET') {
      gets++;
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          success: true,
          data: {
            orders: Object.entries(versions).map(([id, server_version]) => ({ id, server_version })),
          },
        }),
      };
    }
    const body = JSON.parse(init.body);
    // WEB-622: batch push, mock xu ly tung event trong lo theo thu tu.
    for (const ev of body.events) {
      pushed.push([ev.entity_id, ev.payload.base_version]);
      if (ev.payload.base_version !== versions[ev.entity_id]) {
        return {
          ok: false, status: 409,
          text: async () => JSON.stringify({
            rejected_events: [{
              event_id: ev.event_id, error_code: 'OCC_VERSION_CONFLICT',
              message: 'base_version khong khop server_version',
            }],
          }),
        };
      }
      versions[ev.entity_id]++; // Core tang server_version sau moi update
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({
      ack: true, acked_event_ids: body.events.map((e) => e.event_id),
      data: { ack_details: body.events.map((e) => ({ event_id: e.event_id,
        entity_type: e.entity_type, entity_id: e.entity_id,
        server_applied_revision: versions[e.entity_id] })) } }) };
  };
  const summary = await runOutboxOnce(db, { env: env592(), fetchImpl });
  assert.equal(summary.sent, 3);
  assert.deepEqual(pushed, [['ord-592-a', 3], ['ord-592-b', 5], ['ord-592-a', 4]]);
  assert.equal(gets, 1); // WEB-622 cache qua tick + ack revision, khong fetch lai
  db.close();
});
