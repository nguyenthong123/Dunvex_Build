// WEB-622: backfill order_date cho don Nhat Dang lech ngay tren Core.
// Chi enqueue su kien order update (payload = doc hien tai + _before
// cung doc, delta ghi no guest = 0, khong adjustment/tien) cho don co
// orderDate khac ngay updatedAt UTC (ngay v2 dang suy). Idempotent:
// don da co su kien mang _web622_backfill trong outbox (bat ky trang
// thai) thi bo qua, chay lai khong sinh them. Dung tren VPS app cu:
//   node server/web622-backfill-order-date.mjs [ownerId] [--dry-run]
import Database from 'better-sqlite3';
import { recordOutboxEvent } from './outbox.js';

const ownerId = process.argv[2] && !process.argv[2].startsWith('--')
  ? process.argv[2] : 'sxDSncnYcjclxNBYlvQnEN7ke8s1';
const dryRun = process.argv.includes('--dry-run');
const dbPath = process.env.DUNVEX_DB_PATH || '/home/zomby/dunvex_app/data/dunvex.db';
const db = new Database(dbPath);

const done = new Set(db.prepare(
  `SELECT entity_id FROM _outbox_events WHERE owner_id = ?
   AND payload LIKE '%_web622_backfill%'`).all(ownerId).map((r) => r.entity_id));
let scanned = 0; let lech = 0; let enqueued = 0; let skipped = 0;
const tx = db.transaction(() => {
  for (const row of db.prepare('SELECT id, doc FROM orders').all()) {
    let doc; try { doc = JSON.parse(row.doc); } catch { continue; }
    if (doc.ownerId !== ownerId) continue;
    scanned++;
    const orderDate = String(doc.orderDate || '').slice(0, 10);
    const updatedUtc = String(doc.updatedAt || doc.createdAt || '').slice(0, 10);
    if (!orderDate || orderDate === updatedUtc) continue;
    lech++;
    if (done.has(row.id)) { skipped++; continue; }
    if (!dryRun) {
      recordOutboxEvent(db, { ownerId, entity: 'order', entityId: row.id,
        op: 'update', payload: { ...doc, _before: doc, _web622_backfill: 'order_date' } });
    }
    enqueued++;
  }
});
tx();
console.log(JSON.stringify({ ownerId, dryRun, scanned, lech, enqueued, skipped }));
db.close();
