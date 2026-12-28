// WEB-649: backfill ngay don goc Thach Cao (518 sale thieu ngay +
// 1 sale lech ngay 22/12 + 36 PO common, loai TEST PO).
//
// Chi ghi truong ngay: payload Core la ban sao nguyen trang don tren
// Core (total/paid/status/customer/items/extra giu nguyen, ke ca don
// lech total do Core da sua qty 50->40) chi thay extra_data.order_date
// bang orderDate doc cu. Replay full doc app cu se ghi de paid_amount
// (450 don doc cu khong co paid), customer guest (21 don) va total
// don lech, nen tuyet doi khong dung duong do.
//
// Cong notify: event_id deterministic bat dau 'backfill|web649|' de
// Core notify gate (skipImportNotice + isEditedOrderEvent) bo qua
// tuyet doi, khong sinh Telegram/notify lich su du toggle dang bat.
// extra_data.is_backfill/source chi la lop phong thu thu hai.
// Idempotent: event_id xac dinh theo owner/kind/id, chay lai skip.
// OCC: _core_base_version = server_version luc chup allowlist, don bi
// sua song song se conflict giu pending chu khong ghi de ban moi.
//
// Dung tren VPS app cu:
//   node server/web649-backfill-order-date.mjs <ownerId> <allowlist.json> [--dry-run]
// Allowlist: [{kind:'order'|'purchase_order', id, order_date,
//   core_server_version, core_payload}] sinh tu join doc cu vs Core.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ensureOutboxTable, recordOutboxEvent } from './outbox.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function backfillEventId(ownerId, kind, id) {
  return `backfill|web649|${ownerId}|${kind}|${id}`;
}

// Ban sao don Core + order_date goc. Bo debt_amount/supplier_id o root:
// materializer Core se bao loi reserved extra key (_legacy_*) neu root
// mang 2 truong do ma extra da co ban legacy.
export function buildDateOnlyPayload(coreRow, orderDate) {
  if (!coreRow?.id) throw new Error('coreRow thieu id');
  if (!DATE_RE.test(String(orderDate || ''))) {
    throw new Error(`order_date sai dinh dang: ${orderDate}`);
  }
  const extra = { ...(coreRow.extra_data || {}) };
  delete extra.server_version;
  delete extra.base_version;
  extra.order_date = orderDate;
  extra.is_backfill = true;
  extra.source = 'backfill';
  extra._web649_backfill = 'order_date';
  const payload = {
    id: String(coreRow.id),
    order_code: coreRow.order_code || '',
    customer_id: coreRow.customer_id || '',
    total_amount: Number(coreRow.total_amount || 0),
    paid_amount: Number(coreRow.paid_amount || 0),
    status: coreRow.status || '',
    payment_status: coreRow.payment_status || '',
    branch_id: coreRow.branch_id || '',
    items: Array.isArray(extra.items) ? extra.items : [],
    extra_data: extra,
    updated_at: coreRow.updated_at,
    is_deleted: false,
  };
  if (coreRow.confirmed_at) payload.confirmed_at = coreRow.confirmed_at;
  return payload;
}

function validateEntry(db, ownerId, entry) {
  const { kind, id, order_date: orderDate } = entry || {};
  if (!['order', 'purchase_order'].includes(kind)) {
    throw new Error(`kind khong hop le: ${kind}`);
  }
  if (!id || /^TEST_/i.test(String(id))) {
    throw new Error(`loai TEST/ngoai pham vi: ${id}`);
  }
  if (!DATE_RE.test(String(orderDate || ''))) {
    throw new Error(`order_date sai dinh dang cho ${id}: ${orderDate}`);
  }
  const table = kind === 'order' ? 'orders' : 'purchase_orders';
  const row = db.prepare(`SELECT doc FROM ${table} WHERE id = ?`).get(id);
  if (!row) throw new Error(`khong thay doc cu ${kind}:${id}`);
  let doc;
  try { doc = JSON.parse(row.doc); } catch {
    throw new Error(`doc cu hong JSON ${kind}:${id}`);
  }
  if (doc.ownerId !== ownerId) {
    throw new Error(`owner khong khop ${kind}:${id}`);
  }
  const docDate = String(doc.orderDate || doc.date || '').slice(0, 10);
  if (docDate !== orderDate) {
    throw new Error(`order_date doc cu ${docDate} khong khop allowlist ${orderDate} cho ${id}`);
  }
  const payload = entry.core_payload;
  if (!payload || payload.id !== id
    || payload.extra_data?.order_date !== orderDate
    || payload.extra_data?.is_backfill !== true) {
    throw new Error(`core_payload khong khop order_date/is_backfill cho ${id}`);
  }
  if (!Number.isFinite(Number(entry.core_server_version))
    || Number(entry.core_server_version) < 1) {
    throw new Error(`core_server_version khong hop le cho ${id}`);
  }
  const eventId = backfillEventId(ownerId, kind, id);
  if (eventId.length > 128) throw new Error(`event_id vuot 128 ky tu cho ${id}`);
  return eventId;
}

export function enqueueBackfill(db, { ownerId, entries, dryRun = false }) {
  if (!ownerId) throw new Error('thieu ownerId');
  if (!Array.isArray(entries) || !entries.length) {
    throw new Error('allowlist rong');
  }
  const seen = new Set();
  const plan = entries.map((entry) => {
    const key = `${entry.kind}:${entry.id}`;
    if (seen.has(key)) throw new Error(`allowlist trung ${key}`);
    seen.add(key);
    return { entry, eventId: validateEntry(db, ownerId, entry) };
  });
  ensureOutboxTable(db);
  let enqueued = 0;
  let skipped = 0;
  const write = db.transaction(() => {
    for (const { entry, eventId } of plan) {
      const exists = db.prepare(
        'SELECT 1 FROM _outbox_events WHERE event_id = ?').get(eventId);
      if (exists) { skipped++; continue; }
      enqueued++;
      if (dryRun) continue;
      recordOutboxEvent(db, {
        ownerId, entity: entry.kind, entityId: entry.id, op: 'update',
        eventId,
        payload: {
          _web649_date_only: true,
          _web649_backfill: 'order_date',
          _core_payload: entry.core_payload,
          _core_base_version: Number(entry.core_server_version),
          orderDate: entry.order_date,
        },
      });
    }
  });
  write();
  return {
    scanned: plan.length, enqueued, skipped,
    sale: plan.filter(({ entry }) => entry.kind === 'order').length,
    purchase: plan.filter(({ entry }) => entry.kind === 'purchase_order').length,
  };
}

const isMain = process.argv[1]
  && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]);
if (isMain) {
  const [ownerId, allowlistPath] = process.argv.slice(2);
  const dryRun = process.argv.includes('--dry-run');
  if (!ownerId || !allowlistPath) {
    console.error('usage: web649-backfill-order-date.mjs <ownerId> <allowlist.json> [--dry-run]');
    process.exit(2);
  }
  const { default: Database } = await import('better-sqlite3');
  const dbPath = process.env.DUNVEX_DB_PATH
    || '/home/zomby/dunvex_app/data/dunvex.db';
  const db = new Database(dbPath, dryRun ? { readonly: true } : {});
  try {
    const entries = JSON.parse(fs.readFileSync(allowlistPath, 'utf8'));
    const out = enqueueBackfill(db, { ownerId, entries, dryRun });
    console.log(JSON.stringify({ ownerId, dryRun, ...out }));
  } finally {
    db.close();
  }
}
