import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  countOutboxEvents,
  listOutboxEvents,
  recordOutboxEvent,
  resolveOutboxOwnerConfig,
  runOutboxOnce,
} from './outbox.js';

// WEB-582 multi-owner: hai owner dung token/branch/warehouse/epoch rieng,
// gui lai idempotent, rejected giu pending, thieu config fail closed.
// DB test rieng trong bo nho, mock receiver, khong tai khoan/token that.
const OWNER_A = 'owner-a-582';
const OWNER_B = 'owner-b-582';
const OWNER_C = 'owner-c-582';

function freshDb() {
  return new DatabaseSync(':memory:');
}

function baseEnv(extra = {}) {
  return {
    DUNVEX_OUTBOX_ENABLED: '1',
    DUNVEX_OUTBOX_CORE_MODE: '1',
    DUNVEX_OUTBOX_OWNER_ALLOWLIST: `${OWNER_A},${OWNER_B},${OWNER_C}`,
    DUNVEX_OUTBOX_ENDPOINT: 'https://core.example.test/sync/push',
    // Token/branch/epoch chung cua tenant cu: khi co config theo owner
    // tuyet doi khong duoc dung cho owner nao.
    DUNVEX_OUTBOX_TOKEN: 'token-chung-khong-duoc-dung',
    DUNVEX_OUTBOX_BRANCH_ID: 'branch-chung',
    DUNVEX_OUTBOX_WAREHOUSE_ID: 'warehouse-chung',
    DUNVEX_OUTBOX_RESTORE_EPOCH: '99',
    DUNVEX_OUTBOX_BACKOFF_BASE_MS: '1000',
    DUNVEX_OUTBOX_OWNER_CONFIG_JSON: JSON.stringify({
      [OWNER_A]: {
        token: 'token-a-582', branchId: 'branch-a', warehouseId: 'warehouse-a',
        restoreEpoch: 5, deviceId: 'legacy-a',
      },
      [OWNER_B]: {
        token: 'token-b-582', branchId: 'branch-b', warehouseId: 'warehouse-b',
        restoreEpoch: 3, deviceId: 'legacy-b',
      },
    }),
    ...extra,
  };
}

function orderEvent(db, ownerId, id) {
  return recordOutboxEvent(db, {
    ownerId, entity: 'order', entityId: id, op: 'create',
    payload: {
      id, orderCode: `TEST-${id}`, customerId: 'cust-582',
      totalAmount: 100000, status: 'CONFIRMED',
      items: [{ productId: 'prod-582', qty: 1, price: 100000 }],
    },
  });
}

function inventoryEvent(db, ownerId, id) {
  return recordOutboxEvent(db, {
    ownerId, entity: 'inventory_log', entityId: id, op: 'create',
    payload: {
      id, productId: 'prod-582', type: 'in', direction: 'in',
      qty: 2, stockBefore: 0, stockAfter: 2,
    },
  });
}

// Mock Core: dedupe theo event_id, ghi lai token/branch/warehouse/epoch.
function mockCore({ rejectOwnerB = false } = {}) {
  const calls = [];
  const records = new Map();
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    // WEB-622: batch push, ghi call cho tung event trong lo.
    for (const event of body.events) {
      calls.push({
        url,
        authorization: init.headers.Authorization,
        idempotencyKey: event.event_id,
        restoreEpoch: body.restore_epoch,
        deviceId: body.device_id,
        eventId: event.event_id,
        branchId: event.payload.branch_id,
        warehouseId: event.payload.warehouse_id,
        legacyOwner: event.payload.extra_data?.legacy_owner_id,
      });
    }
    const event = body.events[0];
    if (rejectOwnerB && init.headers.Authorization === 'Bearer token-b-582') {
      return {
        ok: false, status: 403,
        text: async () => JSON.stringify({
          rejected_events: [{
            event_id: event.event_id,
            error_code: 'RESTORE_EPOCH_STALE',
            message: 'epoch test reject',
          }],
        }),
      };
    }
    let duplicate = false;
    for (const ev of body.events) {
      if (records.has(ev.event_id)) duplicate = true;
      else records.set(ev.event_id, ev);
    }
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({ ack: true, duplicate,
        acked_event_ids: body.events.map((e) => e.event_id) }),
    };
  };
  return { calls, records, fetchImpl };
}

test('1 hai owner: token/branch/warehouse/epoch/device khong lan nhau', async () => {
  const db = freshDb();
  orderEvent(db, OWNER_A, 'ord-a-582');
  inventoryEvent(db, OWNER_A, 'inv-a-582');
  orderEvent(db, OWNER_B, 'ord-b-582');
  inventoryEvent(db, OWNER_B, 'inv-b-582');
  const core = mockCore();
  const summary = await runOutboxOnce(db, { env: baseEnv(), fetchImpl: core.fetchImpl });
  assert.equal(summary.sent, 4);
  assert.equal(summary.failed, 0);
  assert.equal(countOutboxEvents(db, { status: 'pending' }), 0);
  assert.equal(core.records.size, 4);

  const a = core.calls.filter((c) => c.legacyOwner === OWNER_A);
  const b = core.calls.filter((c) => c.legacyOwner === OWNER_B);
  assert.equal(a.length, 2);
  assert.equal(b.length, 2);
  for (const call of a) {
    assert.equal(call.authorization, 'Bearer token-a-582');
    assert.equal(call.branchId, 'branch-a');
    assert.equal(call.restoreEpoch, 5);
    assert.equal(call.deviceId, 'legacy-a');
  }
  for (const call of b) {
    assert.equal(call.authorization, 'Bearer token-b-582');
    assert.equal(call.branchId, 'branch-b');
    assert.equal(call.restoreEpoch, 3);
    assert.equal(call.deviceId, 'legacy-b');
  }
  assert.equal(a.find((c) => c.warehouseId)?.warehouseId, 'warehouse-a');
  assert.equal(b.find((c) => c.warehouseId)?.warehouseId, 'warehouse-b');
  assert.equal(core.calls.some((c) => c.authorization.includes('token-chung')), false);
  assert.equal(core.calls.some((c) => c.branchId === 'branch-chung'), false);
  assert.equal(core.calls.some((c) => c.restoreEpoch === 99), false);
  db.close();
});

test('2 gui lai cung event_id: duplicate ack, phia nhan khong tang ban ghi', async () => {
  const db = freshDb();
  const evA = orderEvent(db, OWNER_A, 'ord-a-dup-582');
  const evB = orderEvent(db, OWNER_B, 'ord-b-dup-582');
  const core = mockCore();
  const env = baseEnv();
  const first = await runOutboxOnce(db, { env, fetchImpl: core.fetchImpl });
  assert.equal(first.sent, 2);
  assert.equal(core.records.size, 2);

  // Mo phong ack that lac: dua ve pending roi day lai nguyen event_id.
  db.prepare(`UPDATE "_outbox_events" SET status = 'pending', sent_at = NULL`).run();
  const second = await runOutboxOnce(db, { env, fetchImpl: core.fetchImpl });
  assert.equal(second.sent, 2);
  assert.equal(core.records.size, 2);
  assert.deepEqual(
    core.calls.slice(2).map((c) => c.idempotencyKey).sort(),
    [evA.event_id, evB.event_id].sort(),
  );
  assert.equal(countOutboxEvents(db, { status: 'pending' }), 0);
  db.close();
});

test('3 rejected owner B giu pending co vet, owner A van day xong', async () => {
  const db = freshDb();
  orderEvent(db, OWNER_A, 'ord-a-rej-582');
  orderEvent(db, OWNER_B, 'ord-b-rej-582');
  inventoryEvent(db, OWNER_B, 'inv-b-rej-582');
  const core = mockCore({ rejectOwnerB: true });
  const summary = await runOutboxOnce(db, {
    env: baseEnv(), fetchImpl: core.fetchImpl,
  });
  assert.equal(summary.sent, 1);
  assert.equal(summary.failed, 1);
  assert.equal(countOutboxEvents(db, { ownerId: OWNER_A, status: 'pending' }), 0);
  const bEvents = listOutboxEvents(db, OWNER_B);
  assert.equal(bEvents[0].status, 'pending');
  assert.equal(bEvents[0].attempts, 1);
  assert.match(bEvents[0].last_error, /RESTORE_EPOCH_STALE/);
  assert.equal(bEvents[0].last_error.includes('token-b-582'), false);
  // Seq sau cua B khong vuot seq dang bi reject.
  assert.equal(bEvents[1].status, 'pending');
  assert.equal(bEvents[1].attempts, 0);
  db.close();
});

test('4 owner thieu config: giu pending, khong dung token owner khac', async () => {
  const db = freshDb();
  orderEvent(db, OWNER_A, 'ord-a-cfg-582');
  orderEvent(db, OWNER_C, 'ord-c-cfg-582');
  const core = mockCore();
  const summary = await runOutboxOnce(db, {
    env: baseEnv(), fetchImpl: core.fetchImpl,
  });
  assert.equal(summary.sent, 1);
  assert.equal(summary.owners[OWNER_C].reason, 'owner_config_missing');
  assert.equal(countOutboxEvents(db, { ownerId: OWNER_C, status: 'pending' }), 1);
  assert.equal(core.calls.length, 1);
  assert.equal(core.calls[0].legacyOwner, OWNER_A);
  db.close();
});

test('5 config JSON hong: fail closed, khong day gi bang token chung', async () => {
  const db = freshDb();
  orderEvent(db, OWNER_A, 'ord-a-bad-582');
  orderEvent(db, OWNER_B, 'ord-b-bad-582');
  const core = mockCore();
  const summary = await runOutboxOnce(db, {
    env: baseEnv({ DUNVEX_OUTBOX_OWNER_CONFIG_JSON: '{hong-json' }),
    fetchImpl: core.fetchImpl,
  });
  assert.equal(summary.sent, 0);
  assert.equal(core.calls.length, 0);
  assert.equal(summary.owners[OWNER_A].reason, 'owner_config_invalid');
  assert.equal(summary.owners[OWNER_B].reason, 'owner_config_invalid');
  assert.equal(countOutboxEvents(db, { status: 'pending' }), 2);
  db.close();
});

test('6 khong config multi-owner: duong legacy mot tenant giu nguyen', async () => {
  const env = baseEnv({ DUNVEX_OUTBOX_OWNER_CONFIG_JSON: '' });
  const cfg = resolveOutboxOwnerConfig(OWNER_A, env);
  assert.equal(cfg.token, 'token-chung-khong-duoc-dung');
  assert.equal(cfg.branchId, 'branch-chung');
  assert.equal(cfg.restoreEpoch, 99);
  const db = freshDb();
  orderEvent(db, OWNER_A, 'ord-a-legacy-582');
  const core = mockCore();
  const summary = await runOutboxOnce(db, { env, fetchImpl: core.fetchImpl });
  assert.equal(summary.sent, 1);
  assert.equal(core.calls[0].authorization, 'Bearer token-chung-khong-duoc-dung');
  assert.equal(core.calls[0].restoreEpoch, 99);
  db.close();
});
