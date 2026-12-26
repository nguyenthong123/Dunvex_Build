/**
 * Local SQLite Database Module — Thay thế JSON file store
 * 
 * Interface giữ nguyên như phiên bản JSON cũ để không phải sửa consumer code.
 * Data lưu dạng 1 table/collection, mỗi doc là 1 row với cột `doc` (JSON text).
 * Các field thường query (ownerId, createdAt, status, customerId...) được extract
 * thành virtual column + index để query nhanh.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { EventEmitter } from 'events';
import {
  OUTBOX_COLLECTIONS,
  ensureOutboxTable,
  recordOutboxEvent,
  updateOutboxPayload,
  shouldCapture,
  isOutboxEnabled,
  listOutboxEvents as listOutboxEventsImpl,
  countOutboxEvents as countOutboxEventsImpl,
  runOutboxOnce as runOutboxOnceImpl,
  startOutboxWorker as startOutboxWorkerImpl,
  stopOutboxWorker,
} from './outbox.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const dbEvents = new EventEmitter();
// Nhiều kết nối SSE cùng lắng nghe 'change' — không giới hạn listener (PERF-02).
dbEvents.setMaxListeners(0);

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const DB_PATH = process.env.NODE_ENV === 'test' && process.env.DUNVEX_DB_PATH
  ? path.resolve(process.env.DUNVEX_DB_PATH)
  : path.join(DATA_DIR, 'dunvex.db');

/** @type {import('better-sqlite3').Database} */
let db;

// PERF-01: bảng đã ensure (tạo table/virtual column/index) trong phiên chạy này.
// Reset ở close() để lần load() sau (vd unit test mở DB khác) ensure lại từ đầu.
const ensuredTables = new Set();
let deletionsTableEnsured = false;

// PERF-02: gom sự kiện 'change' trong transaction, chỉ emit sau khi commit.
// pendingChanges khóa theo collection+ownerId nên 1 batch 50 ops chỉ còn
// tối đa 1 sự kiện cho mỗi (collection, ownerId).
let txDepth = 0;
const pendingChanges = new Map();
// WEB-572: su kien orders da ghi trong transaction hien tai (owner+orderId
// -> event_id) de order_items ghi sau trong cung transaction duoc gop vao
// payload don thay vi sinh su kien thua. Snapshot/restore theo transaction
// giong pendingChanges.
const txOrderEvents = new Map();

function emitChange(collection, ownerId) {
  const item = { collection, ownerId: ownerId ?? null };
  if (txDepth > 0) {
    pendingChanges.set(`${collection}\u0000${item.ownerId ?? ''}`, item);
  } else {
    dbEvents.emit('change', item);
  }
}

function flushPendingChanges() {
  if (pendingChanges.size === 0) return;
  const items = [...pendingChanges.values()];
  pendingChanges.clear();
  for (const item of items) {
    dbEvents.emit('change', item);
  }
}

/**
 * Chạy callback trong 1 SQLite transaction (lồng nhau = savepoint của
 * better-sqlite3). Sự kiện 'change' phát sinh bên trong chỉ được emit khi
 * transaction ngoài cùng commit thành công; rollback thì bỏ các sự kiện
 * của phần bị rollback (kể cả rollback savepoint lồng nhau mà tầng ngoài
 * bắt lỗi rồi commit tiếp — khôi phục snapshot pendingChanges).
 */
function runInTransaction(callback) {
  const snapshot = new Map(pendingChanges);
  const orderEventSnapshot = new Map(txOrderEvents);
  txDepth++;
  try {
    const result = db.transaction(callback)();
    txDepth--;
    if (txDepth === 0) {
      txOrderEvents.clear();
      flushPendingChanges();
    }
    return result;
  } catch (err) {
    txDepth--;
    pendingChanges.clear();
    for (const [key, item] of snapshot) pendingChanges.set(key, item);
    txOrderEvents.clear();
    for (const [key, item] of orderEventSnapshot) txOrderEvents.set(key, item);
    throw err;
  }
}

// --- WEB-572 outbox capture (diem bat chung) ---
// Chi bat khi flag bat + owner trong allowlist + collection trong allowlist
// (customers/suppliers/products/orders + payments/debts/inventory_logs/
// purchase_orders/supplier_debts). Flag tat / owner ngoai allowlist:
// duong ghi giu nguyen nhu cu, khong sinh su kien, khong day.

function orderItemsFor(orderId, ownerId) {
  const exists = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='order_items'`
  ).get();
  if (!exists) return [];
  const rows = db.prepare(`
    SELECT doc FROM "order_items"
    WHERE json_extract(doc, '$.orderId') = ? OR json_extract(doc, '$.order_id') = ?
  `).all(String(orderId), String(orderId));
  return rows
    .map((row) => JSON.parse(row.doc))
    .filter((item) => !item.ownerId || !ownerId || String(item.ownerId) === String(ownerId));
}

function orderPayload(doc) {
  const payload = { ...doc };
  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    const items = orderItemsFor(doc.id, doc.ownerId);
    if (items.length > 0) payload.items = items;
  }
  return payload;
}

function captureOutboxEvent(collection, op, doc, previousDoc) {
  const ownerId = doc?.ownerId || previousDoc?.ownerId || null;
  if (!shouldCapture(collection, ownerId)) return null;
  const entityId = doc?.id || previousDoc?.id;
  if (!entityId) return null;
  let effectiveOp = op;
  let payload;
  // WEB-576: phieu thu/cong no/no NCC la but toan bat bien o Core, sua/xoa
  // phai mang ban ghi cu (_before, amount/remaining cu + doi tac/don) ngay
  // trong cung transaction de core-map sinh bu tru chenh lech. Chi khi
  // flag bat + owner allowlist (shouldCapture o tren); flag tat khong doi.
  const immutableLedger = ['payments', 'debts', 'supplier_debts'].includes(collection);
  if (op === 'delete' || doc?.is_deleted || doc?.deleted) {
    effectiveOp = 'delete';
    payload = immutableLedger && (previousDoc || doc)
      ? { ...(previousDoc || doc), id: entityId, ownerId, deleted: true, deletedAt: new Date().toISOString(), _before: previousDoc || doc }
      : { id: entityId, ownerId, deleted: true, deletedAt: new Date().toISOString() };
  } else if (immutableLedger && op === 'update' && previousDoc) {
    payload = { ...doc, _before: previousDoc };
  } else if (collection === 'orders' && op === 'update' && previousDoc) {
    // ADJ-FIX-0803: don guest sua phai mang _before de core-map tinh
    // delta ghi no; thieu _before moi lan sua sinh lai toan bo total.
    payload = { ...orderPayload(doc), _before: previousDoc };
  } else {
    payload = collection === 'orders' ? orderPayload(doc) : doc;
  }
  const event = recordOutboxEvent(db, {
    ownerId,
    entity: OUTBOX_COLLECTIONS[collection],
    entityId,
    op: effectiveOp,
    payload,
  });
  if (collection === 'orders') {
    txOrderEvents.set(`${ownerId}\u0000${entityId}`, event.event_id);
  }
  return event;
}

// order_items khong phai entity rieng: dong don nam trong payload orders.
// Ghi order_items cung transaction sau orders -> cap nhat payload su kien
// orders do. Ghi order_items le (khong kem orders trong transaction) ->
// sinh 1 su kien orders update voi snapshot day du keo theo dong don, de
// thay doi dong don khong mat im lang. Don da xoa thi tombstone orders da
// du, khong sinh them.
function coalesceOrderItem(doc, previousDoc) {
  const item = doc || previousDoc;
  const orderId = item?.orderId || item?.order_id;
  if (!orderId) return;
  const order = get('orders', orderId);
  const ownerId = item?.ownerId || previousDoc?.ownerId || order?.ownerId || null;
  if (!shouldCapture('orders', ownerId)) return;
  const eventId = txOrderEvents.get(`${ownerId}\u0000${orderId}`);
  if (eventId) {
    if (order) updateOutboxPayload(db, eventId, orderPayload(order));
    return;
  }
  // ADJ-FIX-0803: chi doi dong don, ban ghi don khong doi -> _before =
  // order hien tai de delta ghi no guest = 0, khong sinh guest_new.
  if (order) captureOutboxEvent('orders', 'update', order, order);
}

function captureEligible(collection, ownerId) {
  if (shouldCapture(collection, ownerId)) return true;
  return collection === 'order_items' && shouldCapture('orders', ownerId);
}

// ─── Init ─────────────────────────────────────────────────

function ensureDataDir() {
  const dbDir = path.dirname(DB_PATH);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
}

function removeAccents(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

export function load(filePath) {
  // Already initialized — skip (prevents double-connection from cron-eod.js)
  if (db) {
    console.log('[DB] Already loaded, skipping re-init');
    return;
  }
  ensureDataDir();
  db = new Database(DB_PATH);

  // Register accent-insensitive function for search
  db.function('remove_accents', (str) => removeAccents(str));

  // Performance settings
  db.pragma('journal_mode = WAL');       // Write-Ahead Log — faster concurrent reads
  db.pragma('synchronous = NORMAL');      // Safe enough with WAL, much faster
  db.pragma('cache_size = -32000');       // 32MB cache (PERF-09)
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');       // Wait 5s before failing on lock

  console.log(`[DB] SQLite opened: ${DB_PATH}`);

  // ── Migration: JSON → SQLite (one-time) ──
  const migrated = db.pragma('user_version', { simple: true });
  if (migrated === 0) {
    migrateFromJson(filePath);
  }

  // Ensure core tables exist including coupons & deletions
  ensureTable('coupons');
  ensureDeletionsTable();

  console.log(`[DB] Ready — ${getStatsRaw().totalDocs} documents across ${getStatsRaw().collections} tables`);
}

function migrateFromJson(filePath) {
  const jsonPath = filePath
    ? path.resolve(filePath)
    : path.join(DATA_DIR, 'dunvex-latest-backup.json');

  if (!fs.existsSync(jsonPath)) {
    console.log('[DB] No JSON backup found, starting fresh');
    db.pragma('user_version = 1');
    return;
  }

  console.log(`[DB] Migrating from JSON: ${jsonPath}...`);
  try {
    const raw = fs.readFileSync(jsonPath, 'utf-8');
    const jsonData = JSON.parse(raw);
    const collections = jsonData.collections || {};

    let totalDocs = 0;
    const migration = db.transaction(() => {
      for (const [collName, col] of Object.entries(collections)) {
        if (!col.documents || col.documents.length === 0) continue;

        ensureTable(collName);
        const insert = db.prepare(`INSERT OR IGNORE INTO "${collName}" (id, doc) VALUES (?, ?)`);

        for (const doc of col.documents) {
          const normalized = normalizeDoc(doc);
          const docStr = JSON.stringify(normalized);
          insert.run(normalized.id, docStr);
          totalDocs++;
        }
      }
    });

    migration();
    db.pragma('user_version = 1');
    console.log(`[DB] ✅ Migrated ${totalDocs} documents from JSON → SQLite`);
  } catch (err) {
    console.error('[DB] Migration failed:', err.message);
    // Still mark as migrated so we don't retry with corrupt data
    db.pragma('user_version = 1');
  }
}

// ─── Table Management ─────────────────────────────────────

// Các field thường query → tạo virtual column + index
const INDEXABLE_FIELDS = ['ownerId', 'createdAt', 'updatedAt', 'status', 'customerId', 'productId', 'orderId', 'supplierId', 'userId', 'code', 'scope'];

function ensureTable(collection) {
  const safeName = collection.replace(/[^a-zA-Z0-9_]/g, '_');

  // PERF-01: đã ensure trong phiên này thì bỏ qua toàn bộ DDL/PRAGMA.
  if (ensuredTables.has(safeName)) return safeName;

  // Check if table exists
  const exists = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name=?`
  ).get(safeName);

  if (!exists) {
    // Virtual columns cho field thường query
    const virtualCols = INDEXABLE_FIELDS
      .map(f => `"${f}" TEXT GENERATED ALWAYS AS (json_extract(doc, '$.${f}')) VIRTUAL`)
      .join(', ');

    db.exec(`
      CREATE TABLE IF NOT EXISTS "${safeName}" (
        id TEXT PRIMARY KEY,
        doc TEXT NOT NULL
        ${virtualCols ? ', ' + virtualCols : ''}
      )
    `);
    console.log(`[DB] Created table: ${safeName}`);
  } else {
    // Table exists — check missing virtual columns and add them dynamically
    try {
      const existingCols = db.prepare(`PRAGMA table_info("${safeName}")`).all().map(c => c.name);
      INDEXABLE_FIELDS.forEach(f => {
        if (!existingCols.includes(f)) {
          try {
            db.exec(`ALTER TABLE "${safeName}" ADD COLUMN "${f}" TEXT GENERATED ALWAYS AS (json_extract(doc, '$.${f}')) VIRTUAL`);
            console.log(`[DB] Added virtual column "${f}" to table ${safeName}`);
          } catch (colErr) {
            // Ignore if column already exists or ALTER fails
          }
        }
      });
    } catch (pragmaErr) {
      console.warn(`[DB] Error inspecting table info for ${safeName}:`, pragmaErr.message);
    }
  }

  // Create indexes for all commonly queried fields (idempotent & safe)
  INDEXABLE_FIELDS.forEach(f => {
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS "idx_${safeName}_${f}" ON "${safeName}"("${f}")`);
    } catch (idxErr) {
      // Ignore index error if column is not supported or already indexed
    }
  });

  ensuredTables.add(safeName);
  return safeName;
}

function tableName(collection) {
  return collection.replace(/[^a-zA-Z0-9_]/g, '_');
}

// ─── Helpers ──────────────────────────────────────────────

function randomId(length = 20) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

function normalizeTimestamp(val) {
  if (val && typeof val === 'object') {
    if (val.seconds !== undefined) {
      return new Date(val.seconds * 1000 + (val.nanoseconds || 0) / 1e6).toISOString();
    }
    if (val._seconds !== undefined) {
      return new Date(val._seconds * 1000 + (val._nanoseconds || 0) / 1e6).toISOString();
    }
  }
  return val;
}

function normalizeDoc(data) {
  if (!data || typeof data !== 'object') return data;
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === 'createdAt' || k === 'updatedAt' || k.endsWith('At') || k.endsWith('Date')) {
      out[k] = normalizeTimestamp(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

// ─── CRUD ─────────────────────────────────────────────────

// ─── Query building (getAll / countAll) ───────────────────

const VALID_FIELD = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;

/** Biểu thức SQL cho 1 field: cột id, virtual column có index, hoặc json_extract. */
function fieldExpr(field) {
  if (field === 'id') return '"id"';
  if (INDEXABLE_FIELDS.includes(field)) return `"${field}"`;
  return `json_extract(doc, '$.${field}')`;
}

function normalizeWhereValue(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/**
 * Timestamp đồng bộ (ms) của 1 doc, tính ngay trong SQLite cho sync pull:
 * max(updated_at, updatedAt, createdAt) sau khi parse số ms hoặc chuỗi ISO.
 * Lấy max thay vì chỉ updated_at để bản ghi sửa trên Web (chỉ updatedAt mới,
 * updated_at cũ) không bị delta pull bỏ sót; client upsert LWW nên nhận
 * thừa bản ghi cũ là vô hại. Giá trị không parse được tính là 0.
 */
function syncTimestampExpr() {
  const parsed = (field) => `CASE json_type(doc, '$.${field}')`
    + ` WHEN 'integer' THEN CAST(json_extract(doc, '$.${field}') AS REAL)`
    + ` WHEN 'real' THEN CAST(json_extract(doc, '$.${field}') AS REAL)`
    + ` WHEN 'text' THEN COALESCE(CAST(ROUND((julianday(json_extract(doc, '$.${field}')) - 2440587.5) * 86400000) AS REAL), 0)`
    + ' ELSE 0 END';
  return `max(${parsed('updated_at')}, ${parsed('updatedAt')}, ${parsed('createdAt')})`;
}

/**
 * Dựng WHERE + params từ options.where / search / updatedAfter / updatedUntil.
 * - where: mảng clause chuỗi 'field:op:value' hoặc object {field, op, value}.
 *   Op: ==, =, !=, <>, >, <, >=, <=, in, not-in (value là mảng), array-contains.
 *   Value object giữ nguyên type (số/boolean/null) để so sánh đúng trong SQLite;
 *   value từ clause chuỗi luôn là chuỗi như trước.
 * - updatedAfter (ms): timestamp đồng bộ > giá trị này (delta sync `since`).
 * - updatedUntil (ms): timestamp đồng bộ <= giá trị này (snapshot `until`).
 * Field không có virtual column vẫn lọc trong SQLite bằng json_extract
 * (không tải toàn bảng về JS), chỉ là không dùng được index.
 */
function buildWhereConditions(options) {
  const conditions = [];
  const params = [];

  const addClause = (field, op, value) => {
    // Field được nội suy vào SQL nên phải validate chặt; clause sai bị bỏ qua.
    if (typeof field !== 'string' || !VALID_FIELD.test(field)) return;
    const expr = fieldExpr(field);
    if (value === null || value === undefined) {
      if (op === '!=' || op === '<>') conditions.push(`${expr} IS NOT NULL`);
      else if (op === '==' || op === '=') conditions.push(`${expr} IS NULL`);
      return;
    }
    if ((op === 'in' || op === 'not-in') && Array.isArray(value)) {
      if (value.length === 0) {
        conditions.push(op === 'in' ? '1 = 0' : '1 = 1');
        return;
      }
      conditions.push(`${expr} ${op === 'in' ? 'IN' : 'NOT IN'} (${value.map(() => '?').join(', ')})`);
      for (const item of value) params.push(normalizeWhereValue(item));
      return;
    }
    if (op === 'array-contains') {
      conditions.push(
        `((json_type(doc, '$.${field}') = 'array' AND EXISTS (SELECT 1 FROM json_each(doc, '$.${field}') WHERE value = ?)) OR ${expr} = ?)`
      );
      params.push(normalizeWhereValue(value), normalizeWhereValue(value));
      return;
    }
    conditions.push(`${expr} ${sqlOp(op)} ?`);
    params.push(normalizeWhereValue(value));
  };

  if (options.where && Array.isArray(options.where)) {
    for (const clause of options.where) {
      if (typeof clause === 'string') {
        const parts = clause.split(':');
        if (parts.length >= 3) {
          addClause(parts[0], parts[1], parts.slice(2).join(':'));
        }
      } else if (clause && typeof clause === 'object') {
        addClause(clause.field, clause.op, clause.value);
      }
    }
  }

  // SEARCH (LIKE trên chuỗi JSON, không dấu, nhiều token)
  if (options.search && typeof options.search === 'string' && options.search.trim().length > 0) {
    const tokens = removeAccents(options.search).trim().split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      conditions.push('remove_accents(doc) LIKE ?');
      params.push(`%${token}%`);
    }
  }

  // excludeDeleted: bỏ bản ghi soft-deleted (is_deleted=1 / deleted=true) mà
  // App Native đồng bộ lên; bản ghi thiếu field vẫn được giữ (COALESCE 0).
  // Chỉ bật khi caller yêu cầu (GET collection cho Web) — sync pull vẫn cần
  // thấy bản ghi đã xoá để lan truyền việc xoá sang thiết bị khác.
  if (options.excludeDeleted) {
    conditions.push("COALESCE(json_extract(doc, '$.is_deleted'), 0) != 1");
    conditions.push("COALESCE(json_extract(doc, '$.deleted'), 0) != 1");
  }

  if (Number.isFinite(options.updatedAfter)) {
    conditions.push(`${syncTimestampExpr()} > ?`);
    params.push(options.updatedAfter);
  }
  if (Number.isFinite(options.updatedUntil)) {
    conditions.push(`${syncTimestampExpr()} <= ?`);
    params.push(options.updatedUntil);
  }

  return { conditions, params };
}

/**
 * Get all documents in a collection, with optional filters.
 * Supports: where (mảng 'field:op:value' hoặc {field,op,value}), search,
 * orderBy ('field:asc|desc', {field,direction} hoặc mảng các mục đó),
 * limit, offset, updatedAfter, updatedUntil — lọc/sort/cắt trong SQLite.
 */
export function getAll(collection, options = {}) {
  const tbl = tableName(collection);
  ensureTable(collection);

  const { conditions, params } = buildWhereConditions(options);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // ORDER BY: 'field:asc|desc', {field, direction} hoặc mảng các mục đó.
  // Thêm tiebreak id ASC để phân trang ổn định khi khóa sort trùng nhau.
  let orderClause = '';
  if (options.orderBy) {
    const specs = (Array.isArray(options.orderBy) ? options.orderBy : [options.orderBy])
      .map((spec) => {
        const parts = typeof spec === 'string'
          ? spec.split(':')
          : [spec?.field, spec?.direction || 'asc'];
        return { field: parts[0], dir: String(parts[1] || 'asc').toUpperCase() === 'DESC' ? 'DESC' : 'ASC' };
      })
      .filter((spec) => typeof spec.field === 'string' && VALID_FIELD.test(spec.field));
    if (specs.length > 0) {
      const terms = specs.map((spec) => `${fieldExpr(spec.field)} ${spec.dir}`);
      if (!specs.some((spec) => spec.field === 'id')) terms.push('"id" ASC');
      orderClause = `ORDER BY ${terms.join(', ')}`;
    }
  }

  // LIMIT & OFFSET cắt trong SQLite, không trần cứng (caller tự quyết limit;
  // limit <= 0 / không truyền = lấy hết như trước). Offset dùng được cả khi
  // không có limit nhờ LIMIT -1.
  let limitClause = '';
  const limit = Math.floor(Number(options.limit));
  const offset = Math.floor(Number(options.offset));
  if (Number.isFinite(limit) && limit > 0) {
    limitClause = 'LIMIT ?';
    params.push(limit);
    if (Number.isFinite(offset) && offset > 0) {
      limitClause += ' OFFSET ?';
      params.push(offset);
    }
  } else if (Number.isFinite(offset) && offset > 0) {
    limitClause = 'LIMIT -1 OFFSET ?';
    params.push(offset);
  }

  const sql = `SELECT doc FROM "${tbl}" ${whereClause} ${orderClause} ${limitClause}`;
  const rows = db.prepare(sql).all(...params);

  return rows.map(row => JSON.parse(row.doc));
}

/**
 * Count documents matching the filters (where, search)
 */
export function countAll(collection, options = {}) {
  const tbl = tableName(collection);
  ensureTable(collection);

  const { conditions, params } = buildWhereConditions(options);

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  
  const sql = `SELECT COUNT(*) as count FROM "${tbl}" ${whereClause}`;
  const row = db.prepare(sql).get(...params);
  return row.count || 0;
}

/** Get single document by ID */
export function get(collection, id) {
  const tbl = tableName(collection);
  ensureTable(collection);

  // Chỉ tra theo Primary Key: mọi đường ghi (migrate/create/update) đều dùng
  // doc.id làm PK. Bỏ fallback json_extract(doc,'$.id') vì đó là full-table
  // scan mỗi lần không thấy bản ghi (PERF-08).
  const row = db.prepare(`SELECT doc FROM "${tbl}" WHERE id = ?`).get(id);
  return row ? JSON.parse(row.doc) : null;
}

/** Create a new document */
export function create(collection, data, customId) {
  // WEB-572: ghi du lieu + su kien outbox trong cung transaction.
  const knownId = customId || data?.id;
  const ownerId = data?.ownerId || (knownId ? get(collection, knownId)?.ownerId : null);
  if (captureEligible(collection, ownerId)) {
    return runInTransaction(() => createInner(collection, data, customId));
  }
  return createInner(collection, data, customId);
}

function createInner(collection, data, customId) {
  ensureTable(collection);
  const tbl = tableName(collection);

  const id = customId || (data && typeof data === 'object' ? data.id : null) || randomId();
  const now = new Date().toISOString();
  const normalized = normalizeDoc(data);
  const doc = {
    id,
    ...normalized,
    createdAt: normalized.createdAt || now,
    updatedAt: now,
  };

  const existedBefore = isOutboxEnabled()
    && (OUTBOX_COLLECTIONS[collection] || collection === 'order_items')
    ? get(collection, id)
    : null;
  db.prepare(`INSERT OR REPLACE INTO "${tbl}" (id, doc) VALUES (?, ?)`).run(id, JSON.stringify(doc));
  if (collection === 'order_items') coalesceOrderItem(doc, existedBefore);
  else captureOutboxEvent(collection, existedBefore ? 'update' : 'create', doc, existedBefore);
  // settings dùng id = ownerId theo quy ước, doc có thể không có field ownerId.
  emitChange(collection, doc.ownerId || (collection === 'settings' ? id : null));
  return doc;
}

/** Update an existing document */
export function update(collection, id, data) {
  const ownerId = data?.ownerId || get(collection, id)?.ownerId;
  if (captureEligible(collection, ownerId)) {
    return runInTransaction(() => updateInner(collection, id, data));
  }
  return updateInner(collection, id, data);
}

function updateInner(collection, id, data) {
  const tbl = tableName(collection);
  ensureTable(collection);

  const existingDoc = get(collection, id);
  const existing = existingDoc || {};
  const normalized = normalizeDoc(data);

  // Handle __inc__ increment markers (Firebase compatibility)
  for (const [key, val] of Object.entries(normalized)) {
    if (typeof val === 'string' && val.startsWith('__inc__')) {
      const incAmount = Number(val.slice(7)) || 0;
      normalized[key] = (Number(existing[key]) || 0) + incAmount;
    }
  }

  const doc = {
    ...existing,
    ...normalized,
    id, // ensure id doesn't get overwritten
    createdAt: existing.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  db.prepare(`INSERT OR REPLACE INTO "${tbl}" (id, doc) VALUES (?, ?)`).run(id, JSON.stringify(doc));
  if (collection === 'order_items') coalesceOrderItem(doc, existingDoc);
  else captureOutboxEvent(collection, existingDoc ? 'update' : 'create', doc, existingDoc);
  emitChange(collection, doc.ownerId || existing.ownerId || (collection === 'settings' ? id : null));
  return doc;
}

/** Ensure _deletions table exists for tombstone tracking across devices */
export function ensureDeletionsTable() {
  if (!db || deletionsTableEnsured) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS "_deletions" (
      collection TEXT NOT NULL,
      id TEXT NOT NULL,
      ownerId TEXT,
      deletedAt INTEGER NOT NULL,
      PRIMARY KEY (collection, id)
    )
  `);
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS "idx_deletions_owner_time" ON "_deletions"(ownerId, deletedAt)`);
  } catch {}
  deletionsTableEnsured = true;
}

/** Record a deletion for syncing to offline devices */
export function recordDeletion(collection, id, ownerId) {
  if (!db || !collection || !id || collection === '_deletions') return;
  try {
    ensureDeletionsTable();
    db.prepare(`
      INSERT OR REPLACE INTO "_deletions" (collection, id, ownerId, deletedAt)
      VALUES (?, ?, ?, ?)
    `).run(collection, id, ownerId || '', Date.now());
  } catch (err) {
    console.warn('[DB] Failed to record deletion:', err.message);
  }
}

/** Get all deleted document IDs for an owner since timestamp */
export function getDeletions(ownerId, sinceTimestamp = 0) {
  if (!db) return {};
  try {
    ensureDeletionsTable();
    const rows = db.prepare(`
      SELECT collection, id, deletedAt
      FROM "_deletions"
      WHERE (ownerId = ? OR ownerId = '' OR ownerId IS NULL)
        AND deletedAt > ?
    `).all(ownerId || '', sinceTimestamp);

    const result = {};
    for (const row of rows) {
      if (!result[row.collection]) result[row.collection] = [];
      result[row.collection].push(row.id);
    }
    return result;
  } catch (err) {
    console.warn('[DB] Failed to get deletions:', err.message);
    return {};
  }
}

/** Remove a document by ID */
export function remove(collection, id) {
  const ownerId = get(collection, id)?.ownerId;
  if (captureEligible(collection, ownerId)) {
    return runInTransaction(() => removeInner(collection, id));
  }
  return removeInner(collection, id);
}

function removeInner(collection, id) {
  const tbl = tableName(collection);
  ensureTable(collection);

  const existing = get(collection, id);
  const ownerId = existing?.ownerId || (collection === 'settings' ? id : null);

  // Try primary key match first
  let result = db.prepare(`DELETE FROM "${tbl}" WHERE id = ?`).run(id);
  if (result.changes > 0) {
    recordDeletion(collection, id, ownerId);
    if (collection === 'order_items') coalesceOrderItem(null, existing);
    else captureOutboxEvent(collection, 'delete', existing, existing);
    emitChange(collection, ownerId);
    return true;
  }

  // Fallback: try matching doc.id in JSON (handles migrated docs with mismatched ids)
  result = db.prepare(`DELETE FROM "${tbl}" WHERE json_extract(doc, '$.id') = ?`).run(id);
  if (result.changes > 0) {
    recordDeletion(collection, id, ownerId);
    if (collection === 'order_items') coalesceOrderItem(null, existing);
    else captureOutboxEvent(collection, 'delete', existing || { id, ownerId }, existing);
    emitChange(collection, ownerId);
    return true;
  }
  return false;
}

/** Get or create */
export function getOrCreate(collection, id, defaultData = {}) {
  const existing = get(collection, id);
  if (existing) return existing;
  return create(collection, { id, ...defaultData }, id);
}

/** Batch write trong 1 transaction; sự kiện 'change' gom lại, emit sau commit. */
export function batchWrite(operations) {
  runInTransaction(() => {
    for (const op of operations) {
      switch (op.type) {
        case 'create':
          create(op.collection, op.data, op.id);
          break;
        case 'update':
          update(op.collection, op.id, op.data);
          break;
        case 'delete':
          remove(op.collection, op.id);
          break;
      }
    }
  });
}

/**
 * Run a synchronous callback and commit all SQLite writes together.
 * Sự kiện 'change' bên trong chỉ emit sau khi commit thành công.
 */
export function withTransaction(callback) {
  return runInTransaction(callback);
}

/** Đang ở trong withTransaction/batchWrite hay không (chưa commit). */
export function inTransaction() {
  return txDepth > 0;
}

// Aliases for backward compatibility
export const getById = get;
export const add = create;

// --- WEB-572 outbox API (worker + kiem chung) ---
export function listOutboxEvents(ownerId) {
  return db ? listOutboxEventsImpl(db, ownerId) : [];
}

export function countOutboxEvents(options = {}) {
  return db ? countOutboxEventsImpl(db, options) : 0;
}

export function runOutboxOnce(options = {}) {
  if (!db) return Promise.resolve({ sent: 0, failed: 0, deferred: 0, skipped: 'no_db', owners: {} });
  return runOutboxOnceImpl(db, options);
}

export function startOutboxWorker(options = {}) {
  if (!db) return null;
  return startOutboxWorkerImpl(db, options);
}

export { ensureOutboxTable };

/** Get collection stats */
export function getStats() {
  const stats = {};
  const tables = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '_dummy'`
  ).all();

  for (const t of tables) {
    const row = db.prepare(`SELECT COUNT(*) as count FROM "${t.name}"`).get();
    stats[t.name] = row.count;
  }
  return stats;
}

function getStatsRaw() {
  const tables = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '_dummy'`
  ).all();
  let totalDocs = 0;
  for (const t of tables) {
    const row = db.prepare(`SELECT COUNT(*) as count FROM "${t.name}"`).get();
    totalDocs += row.count;
  }
  return { collections: tables.length, totalDocs };
}

/** Không cần flush với SQLite (WAL mode handles persistence) */
export function forceFlush() {
  // SQLite WAL mode tự động flush. Giữ để tương thích API cũ.
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (e) {
    // ignore
  }
}

// ─── SQL Operator Mapping ─────────────────────────────────

function sqlOp(op) {
  switch (op) {
    case '==': return '=';
    case '=': return '=';
    case '!=': return '!=';
    case '<>': return '!=';
    case '>': return '>';
    case '<': return '<';
    case '>=': return '>=';
    case '<=': return '<=';
    case 'array-contains': return '='; // fallback — check exact match
    default: return '=';
  }
}

// ─── Auto-init ────────────────────────────────────────────
export function close() {
  if (db) {
    try {
      db.close();
    } catch (e) {
      console.error('[DB] Error closing database:', e.message);
    }
    db = null;
    // PERF-01: lần load() sau phải ensure lại table/index trên DB mới.
    stopOutboxWorker();
    ensuredTables.clear();
    deletionsTableEnsured = false;
    txDepth = 0;
    pendingChanges.clear();
    txOrderEvents.clear();
    console.log('[DB] Connection closed successfully');
  }
}

// Tests initialize an isolated database explicitly.
if (process.env.NODE_ENV !== 'test') load();
