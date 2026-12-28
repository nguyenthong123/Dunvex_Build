import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { countOutboxEvents, recordOutboxEvent, runOutboxOnce, resetBootstrapCache } from './outbox.js';

beforeEach(() => resetBootstrapCache());

// WEB-654: Core tra HTTP 500 (SQLITE_BUSY) keo dai lam head FIFO het
// attempts thanh failed; sau khi Core hoi phuc, head failed vi loi
// receiver 5xx transient phai duoc replay de hang doi drain, khong
// chan vinh vien cac seq sau. DB bo nho, mock Core, khong token that.
const OWNER = 'owner-654';

function env654() {
  return {
    DUNVEX_OUTBOX_ENABLED: '1',
    DUNVEX_OUTBOX_CORE_MODE: '1',
    DUNVEX_OUTBOX_OWNER_ALLOWLIST: OWNER,
    DUNVEX_OUTBOX_ENDPOINT: 'https://core.example.test/api/v1/app/sync/legacy-push',
    DUNVEX_OUTBOX_BACKOFF_BASE_MS: '1000',
    DUNVEX_OUTBOX_OWNER_CONFIG_JSON: JSON.stringify({
      [OWNER]: {
        token: 'token-654', branchId: 'branch-654', warehouseId: 'warehouse-654',
        restoreEpoch: 3, deviceId: 'legacy-654',
      },
    }),
  };
}

test('WEB-654 head failed receiver HTTP 500 duoc replay, hang doi drain het', async () => {
  const db = new DatabaseSync(':memory:');
  const head = recordOutboxEvent(db, {
    ownerId: OWNER, entity: 'product', entityId: 'prod-654', op: 'update',
    payload: { id: 'prod-654', name: 'SP test 654', priceSell: 100000, _core_base_version: 2 },
  });
  recordOutboxEvent(db, {
    ownerId: OWNER, entity: 'product', entityId: 'prod-654-b', op: 'update',
    payload: { id: 'prod-654-b', name: 'SP test 654 B', priceSell: 200000, _core_base_version: 1 },
  });
  db.prepare(`UPDATE _outbox_events SET status='failed', attempts=20,
    last_error='receiver HTTP 500', next_retry_at=NULL WHERE event_id=?`).run(head.event_id);
  const posted = [];
  const fetchImpl = async (url, init) => {
    if ((init.method || 'GET') === 'GET') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: {} }) };
    }
    const body = JSON.parse(init.body);
    for (const ev of body.events) posted.push(ev.event_id);
    return { ok: true, status: 200, text: async () => JSON.stringify({ ack: true }) };
  };
  const summary = await runOutboxOnce(db, { env: env654(), fetchImpl });
  assert.equal(summary.sent, 2);
  assert.equal(countOutboxEvents(db, { status: 'failed' }), 0);
  assert.equal(countOutboxEvents(db, { status: 'pending' }), 0);
  assert.equal(posted[0], head.event_id);
  db.close();
});
