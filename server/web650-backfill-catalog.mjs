// WEB-650: backfill category + dau stub legacyMissingProduct Thach Cao.
//
// Payload Core la ban sao nguyen trang san pham tren Core (sku/name/
// ton/gia/extra giu nguyen) chi them extra_data.category (doc cu,
// exact ID) hoac legacyMissingProduct=true (stub tham chieu lich su
// ngoai catalog cu). Khong replay full doc app cu, khong doi tien/
// ton/don/cong no, khong che co ngung ban.
//
// Cong notify: event_id deterministic 'backfill|web650|' de Core
// notify gate bo qua lich su. Idempotent theo event_id, chay lai skip.
// OCC: _core_base_version = server_version luc chup Core.
//
// Dung tren VPS app cu:
//   node server/web650-backfill-catalog.mjs <ownerId> <allowlist.json> [--dry-run]
// Allowlist: [{kind:'category'|'stub', id, category?, core_server_version,
//   core_payload}] sinh tu join doc cu vs Core exact ID.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ensureOutboxTable, recordOutboxEvent } from './outbox.js';

export function backfillEventId(ownerId, kind, id) {
  return `backfill|web650|${ownerId}|${kind}|${id}`;
}

// Ban sao san pham Core + patch extra. coreRow.extra_data co the la
// object (fixture) hoac JSON string (hang Core tho).
export function buildProductPayload(coreRow, patch, kind) {
  if (!coreRow?.id) throw new Error('coreRow thieu id');
  if (!['category', 'stub'].includes(kind)) {
    throw new Error(`kind khong hop le: ${kind}`);
  }
  let extra = coreRow.extra_data || {};
  if (typeof extra === 'string') {
    try { extra = JSON.parse(extra || '{}'); } catch { extra = {}; }
  }
  extra = { ...extra };
  delete extra.server_version;
  delete extra.base_version;
  Object.assign(extra, patch);
  extra.is_backfill = true;
  extra.source = 'backfill';
  extra._web650_backfill = kind;
  return {
    id: String(coreRow.id),
    sku: coreRow.sku || '',
    barcode: coreRow.barcode || '',
    name: coreRow.name || '',
    unit: coreRow.unit || '',
    current_stock: Number(coreRow.current_stock || 0),
    cost_price: Number(coreRow.cost_price || 0),
    selling_price: Number(coreRow.retail_price || 0),
    retail_price: Number(coreRow.retail_price || 0),
    extra_data: extra,
    updated_at: coreRow.updated_at,
    is_deleted: Boolean(coreRow.is_deleted),
  };
}

function validateEntry(db, ownerId, entry) {
  const { kind, id } = entry || {};
  if (!['category', 'stub'].includes(kind)) {
    throw new Error(`kind khong hop le: ${kind}`);
  }
  if (!id || /^TEST_/i.test(String(id)) || String(id).startsWith('prod_')) {
    throw new Error(`loai TEST/prod_ ngoai pham vi: ${id}`);
  }
  const row = db.prepare('SELECT doc FROM products WHERE id = ?').get(id);
  let doc = null;
  if (row) {
    try { doc = JSON.parse(row.doc); } catch {
      throw new Error(`doc cu hong JSON product:${id}`);
    }
  }
  const payload = entry.core_payload;
  if (!payload || payload.id !== id
    || payload.extra_data?.is_backfill !== true
    || payload.extra_data?._web650_backfill !== kind) {
    throw new Error(`core_payload khong hop le cho ${id}`);
  }
  if (kind === 'category') {
    if (!doc || doc.ownerId !== ownerId) {
      throw new Error(`khong thay doc cu category:${id}`);
    }
    const docCategory = String(doc.category || '').trim();
    if (!docCategory || docCategory !== entry.category
      || payload.extra_data.category !== entry.category) {
      throw new Error(`category doc cu ${docCategory} khong khop allowlist ${entry.category} cho ${id}`);
    }
  } else {
    if (doc && doc.ownerId === ownerId) {
      throw new Error(`stub con trong catalog cu, khong gan dau: ${id}`);
    }
    if (payload.extra_data.legacyMissingProduct !== true
      || payload.extra_data.legacy_owner_id !== ownerId
      || payload.extra_data.legacy_entity !== 'product') {
      throw new Error(`stub core_payload thieu dau legacy cho ${id}`);
    }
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
        ownerId, entity: 'product', entityId: entry.id, op: 'update',
        eventId,
        payload: {
          _web650_product_only: true,
          _web650_backfill: entry.kind,
          _core_payload: entry.core_payload,
          _core_base_version: Number(entry.core_server_version),
          ...(entry.kind === 'category'
            ? { category: entry.category }
            : { legacyMissingProduct: true }),
        },
      });
    }
  });
  write();
  return {
    scanned: plan.length, enqueued, skipped,
    category: plan.filter(({ entry }) => entry.kind === 'category').length,
    stub: plan.filter(({ entry }) => entry.kind === 'stub').length,
  };
}

const isMain = process.argv[1]
  && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]);
if (isMain) {
  const [ownerId, allowlistPath] = process.argv.slice(2);
  const dryRun = process.argv.includes('--dry-run');
  if (!ownerId || !allowlistPath) {
    console.error('usage: web650-backfill-catalog.mjs <ownerId> <allowlist.json> [--dry-run]');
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
