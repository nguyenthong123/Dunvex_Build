// WEB-622: backfill order_date cho don Nhat Dang lech ngay tren Core.
// Enqueue su kien order update (payload = doc hien tai + _before
// cung doc, delta ghi no guest = 0, khong adjustment/tien) cho MOI don
// co orderDate: Core thieu order_date o gan het don (3252/3254 luc
// 00:41 ICT 27/12), v2 suy ngay tu updated_at Core (ngay dong bo) nen
// chi backfill don lech doc cu (442) la chua du. lech = so don orderDate
// khac ngay updatedAt doc cu, chi de bao cao. Idempotent:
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

// WEB-622: don cu tham chieu khach/san pham da xoa khoi app cu (65 don
// thieu khach, 308 don thieu san pham luc 00:56 ICT 27/12) bi Core
// reject MISSING_DEPENDENCY chan FIFO. Payload backfill dat id thieu
// thanh null (giu ten snapshot tren don/item, khach thanh guest theo
// ten don, delta no = 0 vi _before cung ban da sanitize).
const customerIds = new Set(db.prepare('SELECT id FROM customers').all().map((r) => r.id));
const productIds = new Set(db.prepare('SELECT id FROM products').all().map((r) => r.id));
function sanitize(doc) {
  const out = { ...doc };
  if (out.customerId && !customerIds.has(out.customerId)) out.customerId = null;
  if (Array.isArray(out.items)) {
    out.items = out.items.map((it) => (it?.productId && !productIds.has(it.productId)
      ? { ...it, productId: null } : it));
  }
  return out;
}
// WEB-622 audit profit 310k: replay dung 1 don de Core nhan
// totalProfit tinh lai (core-map total-cost-shipping). Payload doc +
// _before cung doc nen delta no = 0, khong adjustment. Idempotent:
// da co su kien _web622_profit_repair cho don thi bo qua.
//   node server/web622-backfill-order-date.mjs [ownerId] --profit-order <orderId> [--dry-run]
const profitIdx = process.argv.indexOf('--profit-order');
if (profitIdx >= 0) {
  const orderId = process.argv[profitIdx + 1];
  const row = db.prepare('SELECT id, doc FROM orders WHERE id = ?').get(orderId);
  if (!row) { console.log(JSON.stringify({ profitOrder: orderId, found: false })); db.close(); process.exit(1); }
  const doc = JSON.parse(row.doc);
  const already = db.prepare(`SELECT COUNT(*) AS n FROM _outbox_events
    WHERE owner_id = ? AND entity_id = ?
    AND payload LIKE '%_web622_profit_repair%'`).get(ownerId, orderId).n;
  let enqueued = 0;
  if (!already && !dryRun) {
    recordOutboxEvent(db, { ownerId, entity: 'order', entityId: orderId,
      op: 'update', payload: { ...sanitize(doc), _before: sanitize(doc),
        _web622_profit_repair: 'total_profit_recalc' } });
    enqueued = 1;
  }
  console.log(JSON.stringify({ profitOrder: orderId, dryRun,
    ownerMatch: doc.ownerId === ownerId, already, enqueued,
    totalAmount: doc.totalAmount, totalCost: doc.totalCost,
    totalProfitStored: doc.totalProfit }));
  db.close();
  process.exit(0);
}
const done = new Set(db.prepare(
  `SELECT entity_id FROM _outbox_events WHERE owner_id = ?
   AND payload LIKE '%_web622_backfill%'`).all(ownerId).map((r) => r.entity_id));
let scanned = 0; let lech = 0; let enqueued = 0; let skipped = 0; let repaired = 0;
const tx = db.transaction(() => {
  for (const row of db.prepare('SELECT id, doc FROM orders').all()) {
    let doc; try { doc = JSON.parse(row.doc); } catch { continue; }
    if (doc.ownerId !== ownerId) continue;
    scanned++;
    const orderDate = String(doc.orderDate || '').slice(0, 10);
    const updatedUtc = String(doc.updatedAt || doc.createdAt || '').slice(0, 10);
    if (!orderDate) continue;
    if (orderDate !== updatedUtc) lech++;
    if (done.has(row.id)) { skipped++; continue; }
    if (!dryRun) {
      recordOutboxEvent(db, { ownerId, entity: 'order', entityId: row.id,
        op: 'update', payload: { ...sanitize(doc), _before: sanitize(doc), _web622_backfill: 'order_date' } });
    }
    enqueued++;
  }
});
tx();
// Repair pending backfill da enqueue truoc ban sanitize: chi sua
// payload chua sent, reset attempts/backoff de FIFO chay lai ngay.
if (!dryRun) {
  const repair = db.transaction(() => {
    for (const row of db.prepare(`SELECT event_id, payload FROM _outbox_events
      WHERE owner_id = ? AND status = 'pending'
      AND payload LIKE '%_web622_backfill%'`).all(ownerId)) {
      let payload; try { payload = JSON.parse(row.payload); } catch { continue; }
      const fixed = sanitize(payload);
      if (payload._before) fixed._before = sanitize(payload._before);
      if (JSON.stringify(fixed) === JSON.stringify(payload)) continue;
      db.prepare(`UPDATE _outbox_events SET payload = ?, attempts = 0,
        next_retry_at = NULL, last_error = NULL WHERE event_id = ?`)
        .run(JSON.stringify(fixed), row.event_id);
      repaired++;
    }
  });
  repair();
}
console.log(JSON.stringify({ ownerId, dryRun, scanned, lech, enqueued, skipped, repaired }));
db.close();
