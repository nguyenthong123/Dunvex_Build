/**
 * WEB-572 — Outbox / change-log liên thông lớp 2 (lát đầu, app cũ).
 *
 * Ghi sự kiện thay đổi cùng transaction SQLite với dữ liệu nghiệp vụ tại
 * điểm bắt chung server/db.js (create/update/remove). Worker đẩy nền theo
 * thứ tự seq từng owner, chỉ sent khi phía nhận ack, gửi lại cùng event_id
 * (idempotent phía nhận), lỗi thì giữ pending + backoff, seq sau không vượt
 * seq trước đang lỗi (worker luôn lấy seq pending nhỏ nhất của owner và
 * dừng owner đó khi seq đầu lỗi hoặc chưa tới giờ thử lại).
 *
 * An toàn mặc định:
 * - Flag DUNVEX_OUTBOX_ENABLED mặc định TẮT (chỉ '1'/'true' mới bật).
 * - Chỉ owner trong DUNVEX_OUTBOX_OWNER_ALLOWLIST (phẩy ngăn cách) mới sinh
 *   sự kiện; allowlist rỗng = không owner nào (fail closed).
 * - Allowlist collection cố định dưới đây. Tuyệt đối không bắt
 *   users/auth/session/secret/license/settings/system_config hay bất kỳ
 *   collection nào ngoài allowlist; payload còn bị lọc bỏ field nhạy cảm.
 * - Endpoint/token phía nhận chỉ lấy từ env
 *   (DUNVEX_OUTBOX_ENDPOINT / DUNVEX_OUTBOX_TOKEN), không hardcode,
 *   không in token vào log/last_error.
 * - WEB-582 multi-owner: DUNVEX_OUTBOX_OWNER_CONFIG_JSON =
 *   {ownerId:{token,branchId,warehouseId,restoreEpoch,employeeMap,
 *   deviceId,endpoint?,bootstrapEndpoint?}}. Có config này thì mỗi owner
 *   CHỈ dùng token/branch/warehouse/epoch/employeeMap của chính mình;
 *   owner thiếu entry hoặc JSON hỏng = giữ pending (fail closed), tuyệt
 *   đối không fallback sang token/branch/epoch chung hay của owner khác.
 *   Không có config thì giữ nguyên đường legacy một tenant như cũ.
 */
import { randomUUID } from 'node:crypto';
import { buildCorePush } from './core-map.js';

export const OUTBOX_TABLE = '_outbox_events';

// Collection được bắt -> entity gửi sang phía nhận. order_items không phải
// entity riêng: dòng đơn nằm trong payload của orders (xem db.js gộp
// order_items ghi cùng transaction vào sự kiện orders).
export const OUTBOX_COLLECTIONS = Object.freeze({
  customers: 'customer',
  suppliers: 'supplier',
  products: 'product',
  orders: 'order',
  // Lat phieu thu/ton (WEB-572 tiep): phieu thu, cong no khach, ton kho,
  // don nhap NCC (dong PO nhung trong doc), cong no NCC.
  payments: 'payment',
  debts: 'debt',
  inventory_logs: 'inventory_log',
  purchase_orders: 'purchase_order',
  supplier_debts: 'supplier_debt',
  // WEB-580: phat sinh sau moc cham cong/nghi/giao (can employeeMap).
  attendance_logs: 'attendance_log',
  checkins: 'checkin',
  leave_requests: 'leave_request',
  deliveries: 'delivery',
});

const SENSITIVE_KEY = /(pass(word)?|token|secret|api[_-]?key|auth|session|license|credential|private[_-]?key)/i;

export function isOutboxEnabled(env = process.env) {
  const raw = String(env.DUNVEX_OUTBOX_ENABLED || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function outboxOwnerAllowlist(env = process.env) {
  return String(env.DUNVEX_OUTBOX_OWNER_ALLOWLIST || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Có bắt sự kiện cho collection+owner này không (flag + allowlist). */
export function shouldCapture(collection, ownerId, env = process.env) {
  if (!isOutboxEnabled(env)) return false;
  if (!Object.prototype.hasOwnProperty.call(OUTBOX_COLLECTIONS, collection)) return false;
  if (!ownerId) return false;
  return outboxOwnerAllowlist(env).includes(String(ownerId));
}


function parseEmployeeMap(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' ? parsed : {}; }
  catch { return {}; }
}

/**
 * WEB-582: config đẩy theo owner. Trả {present, invalid, byOwner}.
 * present=false khi env trống (đường legacy một tenant). JSON hỏng hoặc
 * không phải object -> invalid=true để worker fail closed, không đẩy
 * bằng token chung sang tenant khác.
 */
export function parseOutboxOwnerConfigs(env = process.env, options = {}) {
  if (options.ownerConfigs && typeof options.ownerConfigs === 'object') {
    return { present: true, invalid: false, byOwner: options.ownerConfigs };
  }
  const raw = String(env.DUNVEX_OUTBOX_OWNER_CONFIG_JSON || '').trim();
  if (!raw) return { present: false, invalid: false, byOwner: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { present: true, invalid: true, byOwner: {} };
    }
    return { present: true, invalid: false, byOwner: parsed };
  } catch {
    return { present: true, invalid: true, byOwner: {} };
  }
}

/**
 * Cấu hình đẩy của đúng 1 owner. Có config multi-owner mà owner thiếu
 * entry -> {error:'owner_config_missing'}; JSON hỏng ->
 * {error:'owner_config_invalid'}. Khi có entry, token/branch/warehouse/
 * epoch/employeeMap chỉ lấy từ entry đó (endpoint dùng chung Core nên
 * được fallback endpoint chung; bootstrap suy từ endpoint của owner).
 * Không có config multi-owner -> bộ env legacy chung như trước.
 */
export function resolveOutboxOwnerConfig(ownerId, env = process.env, options = {}) {
  const configs = parseOutboxOwnerConfigs(env, options);
  if (configs.invalid) return { error: 'owner_config_invalid' };
  if (configs.present) {
    const entry = configs.byOwner[String(ownerId)];
    if (!entry || typeof entry !== 'object') return { error: 'owner_config_missing' };
    return {
      endpoint: String(entry.endpoint || options.endpoint || env.DUNVEX_OUTBOX_ENDPOINT || ''),
      bootstrapEndpoint: String(entry.bootstrapEndpoint || entry.bootstrap_endpoint || ''),
      token: String(entry.token || ''),
      branchId: String(entry.branchId || entry.branch_id || ''),
      warehouseId: String(entry.warehouseId || entry.warehouse_id || ''),
      deviceId: String(entry.deviceId || entry.device_id || 'legacy-outbox'),
      employeeMap: parseEmployeeMap(entry.employeeMap || entry.employee_map),
      restoreEpoch: Number(entry.restoreEpoch ?? entry.restore_epoch) || 0,
    };
  }
  return {
    endpoint: String(options.endpoint || env.DUNVEX_OUTBOX_ENDPOINT || ''),
    bootstrapEndpoint: String(options.bootstrapEndpoint || env.DUNVEX_OUTBOX_BOOTSTRAP_ENDPOINT || ''),
    token: String(options.token || env.DUNVEX_OUTBOX_TOKEN || ''),
    branchId: String(options.branchId || env.DUNVEX_OUTBOX_BRANCH_ID || ''),
    warehouseId: String(options.warehouseId || env.DUNVEX_OUTBOX_WAREHOUSE_ID || ''),
    deviceId: String(options.deviceId || env.DUNVEX_OUTBOX_DEVICE_ID || 'legacy-outbox'),
    employeeMap: options.employeeMap || parseEmployeeMap(env.DUNVEX_OUTBOX_EMPLOYEE_MAP_JSON),
    restoreEpoch: Number(options.restoreEpoch || env.DUNVEX_OUTBOX_RESTORE_EPOCH) || 0,
  };
}

export function ensureOutboxTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS "${OUTBOX_TABLE}" (
      event_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      entity TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      op TEXT NOT NULL CHECK (op IN ('create', 'update', 'delete')),
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      last_error TEXT,
      sent_at TEXT,
      ack TEXT,
      UNIQUE (owner_id, seq)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS "idx_outbox_owner_seq" ON "${OUTBOX_TABLE}"(owner_id, seq)`);
  db.exec(`CREATE INDEX IF NOT EXISTS "idx_outbox_status" ON "${OUTBOX_TABLE}"(status, owner_id, seq)`);
}

function outboxTableExists(db) {
  const row = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name=?`
  ).get(OUTBOX_TABLE);
  return Boolean(row);
}

/** Lọc bỏ field nhạy cảm khỏi payload (đệ quy), không sửa bản gốc. */
export function sanitizePayload(value) {
  if (Array.isArray(value)) return value.map((item) => sanitizePayload(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) continue;
      out[key] = sanitizePayload(item);
    }
    return out;
  }
  return value;
}

/**
 * Ghi 1 sự kiện vào outbox. PHẢI gọi trong cùng transaction với lần ghi dữ
 * liệu (db.js bọc create/update/remove trong runInTransaction khi bắt sự
 * kiện) để rollback không để lại sự kiện mồ côi và commit không mất sự kiện.
 * seq = max(seq của owner)+1 trong transaction; UNIQUE(owner_id, seq) chốt.
 */
export function recordOutboxEvent(db, { ownerId, entity, entityId, op, payload, eventId }) {
  ensureOutboxTable(db);
  const row = db.prepare(
    `SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM "${OUTBOX_TABLE}" WHERE owner_id = ?`
  ).get(String(ownerId));
  const seq = Number(row?.maxSeq || 0) + 1;
  const event = {
    // WEB-649: eventId xac dinh (backfill|...) cho backfill idempotent
    // + cong notify Core nhan dien lich su; mac dinh van UUID ngau nhien.
    event_id: eventId ? String(eventId) : randomUUID(),
    owner_id: String(ownerId),
    seq,
    entity,
    entity_id: String(entityId),
    op,
    payload: sanitizePayload(payload ?? {}),
    created_at: new Date().toISOString(),
    status: 'pending',
    attempts: 0,
    next_retry_at: null,
    last_error: null,
    sent_at: null,
    ack: null,
  };
  db.prepare(`
    INSERT INTO "${OUTBOX_TABLE}"
      (event_id, owner_id, seq, entity, entity_id, op, payload, created_at, status, attempts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0)
  `).run(
    event.event_id, event.owner_id, event.seq, event.entity, event.entity_id,
    event.op, JSON.stringify(event.payload), event.created_at
  );
  return event;
}

/** Cập nhật payload của 1 sự kiện pending (gộp dòng đơn ghi sau trong tx). */
export function updateOutboxPayload(db, eventId, payload) {
  if (!outboxTableExists(db)) return false;
  // ADJ-FIX-0803: gop dong don khong duoc lam mat _before cua su kien
  // orders update (core-map can delta ghi no guest).
  if (payload && !payload._before) {
    const row = db.prepare(
      `SELECT payload FROM "${OUTBOX_TABLE}" WHERE event_id = ? AND status = 'pending'`
    ).get(eventId);
    try {
      const old = row ? JSON.parse(row.payload) : null;
      if (old?._before) payload = { ...payload, _before: old._before };
    } catch { /* payload cu hong: giu nguyen payload moi */ }
  }
  const result = db.prepare(
    `UPDATE "${OUTBOX_TABLE}" SET payload = ? WHERE event_id = ? AND status = 'pending'`
  ).run(JSON.stringify(sanitizePayload(payload ?? {})), eventId);
  return result.changes > 0;
}

function parseEventRow(row) {
  if (!row) return null;
  let payload = {};
  try { payload = JSON.parse(row.payload); } catch { payload = {}; }
  let ack = null;
  if (row.ack) {
    try { ack = JSON.parse(row.ack); } catch { ack = row.ack; }
  }
  return { ...row, payload, ack };
}

/** Liệt kê sự kiện (theo owner nếu truyền), thứ tự seq tăng dần. */
export function listOutboxEvents(db, ownerId) {
  if (!outboxTableExists(db)) return [];
  const rows = ownerId
    ? db.prepare(`SELECT * FROM "${OUTBOX_TABLE}" WHERE owner_id = ? ORDER BY seq ASC`).all(String(ownerId))
    : db.prepare(`SELECT * FROM "${OUTBOX_TABLE}" ORDER BY owner_id ASC, seq ASC`).all();
  return rows.map(parseEventRow);
}

export function countOutboxEvents(db, { ownerId, status } = {}) {
  if (!outboxTableExists(db)) return 0;
  const conditions = [];
  const params = [];
  if (ownerId) { conditions.push('owner_id = ?'); params.push(String(ownerId)); }
  if (status) { conditions.push('status = ?'); params.push(status); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const row = db.prepare(`SELECT COUNT(*) AS count FROM "${OUTBOX_TABLE}" ${where}`).get(...params);
  return row?.count || 0;
}

function backoffMs(attempts, env = process.env) {
  const base = Math.max(0, Number(env.DUNVEX_OUTBOX_BACKOFF_BASE_MS) || 1000);
  const cap = Math.max(base, Number(env.DUNVEX_OUTBOX_BACKOFF_MAX_MS) || 300000);
  return Math.min(cap, base * (2 ** Math.max(0, attempts - 1)));
}

function maxAttempts(env = process.env) {
  const value = Number(env.DUNVEX_OUTBOX_MAX_ATTEMPTS);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 20;
}

function safeErrorMessage(err, token) {
  let message = String(err?.message || err || 'unknown error');
  for (const secret of Array.isArray(token) ? token : [token]) {
    if (secret) message = message.split(String(secret)).join('[redacted]');
  }
  return message.slice(0, 500);
}

function allOutboxTokens(env, options = {}) {
  const tokens = [options.token || env.DUNVEX_OUTBOX_TOKEN || ''];
  const configs = parseOutboxOwnerConfigs(env, options);
  for (const entry of Object.values(configs.byOwner || {})) {
    if (entry && typeof entry === 'object' && entry.token) tokens.push(String(entry.token));
  }
  return tokens.filter(Boolean);
}

// WEB-576: update/delete danh muc/don tren Core can base_version (OCC),
// thieu thi Core reject VERSION_REQUIRED va chan ca hang FIFO sau no
// (sua phieu thu kem update don). Worker core-mode lay version hien tai
// tu bootstrap Core ngay truoc khi push tung su kien nhu vay; khong lay
// duoc thi day nhu cu de Core reject ro rang + giu pending.
const CORE_BOOTSTRAP_COLLECTION = {
  customer: 'customers', supplier: 'suppliers', product: 'products',
  order: 'orders', purchase_order: 'orders',
};

// WEB-592: endpoint production la .../sync/legacy-push, bootstrap tuong
// ung la .../sync/legacy-bootstrap. Ban cu chi thay /sync/push nen suy
// ra chinh endpoint push, fetchCoreBaseVersion bo qua, order update
// thieu base_version bi Core reject VERSION_REQUIRED, head FIFO failed
// chan ca hang doi (Nhat Dang 112 pending + 1 failed).
export function deriveBootstrapEndpoint(endpoint) {
  const text = String(endpoint || '');
  if (/\/legacy-push$/.test(text)) return text.replace(/\/legacy-push$/, '/legacy-bootstrap');
  if (/\/sync\/push$/.test(text)) return text.replace(/\/sync\/push$/, '/sync/bootstrap');
  return '';
}

function bootstrapRowVersion(row) {
  let extra = row?.extra_data;
  if (typeof extra === 'string') {
    try { extra = JSON.parse(extra); } catch { extra = null; }
  }
  // Orders: server_version o cap row. Customers/suppliers/products:
  // bootstrap de server_version trong extra_data.
  const version = row?.version ?? row?.server_version ?? row?.base_version
    ?? row?._version ?? extra?.server_version ?? extra?.version;
  return version !== null && version !== undefined && Number.isFinite(Number(version))
    ? Number(version) : undefined;
}

// WEB-622: bootstrap Nhat Dang rat nang (>20k dong), fetch lai moi tick
// + moi entity trung lam FIFO xa ~7 event/phut (3.380 pending backfill
// order_date se keo dai nhieu gio). Cache song qua tick theo
// endpoint+token; ack server_applied_revision cap nhat version trong
// cache; VERSION reject huy cache de lay ban tuoi.
const sharedBootstrapCache = new Map();
export function resetBootstrapCache() { sharedBootstrapCache.clear(); }

async function fetchCoreBaseVersion(event, { endpoint, token, fetchImpl, env, options, cache }) {
  const collection = CORE_BOOTSTRAP_COLLECTION[event.entity];
  if (!collection) return undefined; // WEB-622: create lai cung can base
  const bootstrapEndpoint = options.bootstrapEndpoint
    || env.DUNVEX_OUTBOX_BOOTSTRAP_ENDPOINT
    || deriveBootstrapEndpoint(endpoint);
  if (!bootstrapEndpoint || bootstrapEndpoint === endpoint) return undefined;
  // Bootstrap tenant lon rat nang (Nhat Dang >20k dong ton): cache 1 ban
  // trong 1 tick worker theo endpoint+token (token quyet tenant), entity
  // vua push xong thi bo khoi cache de lan sau lay version tuoi, VERSION
  // reject thi huy ca cache (xem runOutboxOnce).
  const cacheKey = `${bootstrapEndpoint}|${token || ''}`;
  const dirtyKey = `${collection}:${event.entity_id}`;
  try {
    let entry = cache?.get(cacheKey);
    if (!entry || entry.dirty.has(dirtyKey)) {
      // WEB-622: bootstrap khong timeout tung treo ca tick FIFO (worker
      // running khong bao gio xong). Timeout thi bo base, day nhu cu:
      // Core reject VERSION_REQUIRED kem server_version de rebase.
      const controller = new AbortController();
      const timeoutMs = Number(options.bootstrapTimeoutMs)
        || Number(env.DUNVEX_OUTBOX_BOOTSTRAP_TIMEOUT_MS) || 15000;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response;
      try {
        response = await fetchImpl(bootstrapEndpoint, {
          method: 'GET',
          headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          signal: controller.signal,
        });
      } finally { clearTimeout(timer); }
      if (!response.ok) return undefined;
      const body = JSON.parse(await response.text());
      entry = { snapshot: body?.data || body || {}, dirty: new Set() };
      cache?.set(cacheKey, entry);
    }
    const snapshot = entry.snapshot;
    const rows = snapshot?.[collection] || [];
    const row = Array.isArray(rows) ? rows.find((r) => String(r.id) === String(event.entity_id)) : null;
    return bootstrapRowVersion(row);
  } catch {
    return undefined;
  }
}

/**
 * Đẩy pending 1 lượt. Cơ chế giữ thứ tự: với từng owner, luôn lấy sự kiện
 * chưa sent có seq nhỏ nhất; nếu nó failed (hết lượt thử), chưa tới
 * next_retry_at, hoặc gửi lỗi thì DỪNG owner đó ngay — seq sau không bao
 * giờ vượt qua. Chỉ đánh dấu sent khi phía nhận ack (2xx; 409 duplicate
 * cũng là ack). Gửi lại dùng nguyên event_id + header Idempotency-Key để
 * phía nhận dedupe.
 *
 * options: { endpoint, token, fetchImpl, timeoutMs, now, env, limitPerOwner }
 * endpoint/token mặc định đọc từ env. Flag tắt hoặc thiếu endpoint thì
 * không đẩy gì (trả skipped) — không chặn bán hàng.
 */
export async function runOutboxOnce(db, options = {}) {
  const env = options.env || process.env;
  const summary = { sent: 0, failed: 0, deferred: 0, skipped: null, owners: {} };
  if (!isOutboxEnabled(env) && !options.force) {
    summary.skipped = 'flag_off';
    return summary;
  }
  const ownerConfigs = parseOutboxOwnerConfigs(env, options);
  const anyEndpoint = options.endpoint || env.DUNVEX_OUTBOX_ENDPOINT
    || Object.values(ownerConfigs.byOwner || {}).some((entry) => entry?.endpoint);
  if (!anyEndpoint && !ownerConfigs.invalid) {
    summary.skipped = 'no_endpoint';
    return summary;
  }
  if (!outboxTableExists(db)) return summary;

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Number(options.timeoutMs) || Number(env.DUNVEX_OUTBOX_TIMEOUT_MS) || 10000;
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const limitPerOwner = Number(options.limitPerOwner) > 0 ? Number(options.limitPerOwner) : 100;
  const bootstrapCache = sharedBootstrapCache; // WEB-622: cache qua tick
  const versionReplayed = new Set(); // WEB-622

  const owners = db.prepare(
    `SELECT DISTINCT owner_id FROM "${OUTBOX_TABLE}" WHERE status IN ('pending', 'failed') ORDER BY owner_id ASC`
  ).all().map((row) => row.owner_id);

  const coreModeGate = options.coreMode === true
    || String(env.DUNVEX_OUTBOX_CORE_MODE || '').trim() === '1';
  for (const ownerId of owners) {
    summary.owners[ownerId] = { sent: 0, stoppedAtSeq: null, reason: null };
    if (coreModeGate && !outboxOwnerAllowlist(env).includes(String(ownerId))) {
      summary.owners[ownerId].reason = 'owner_not_allowlisted';
      summary.deferred++;
      continue;
    }
    // WEB-582: config riêng của owner này; thiếu/hỏng thì giữ pending,
    // không đẩy bằng token/branch/epoch của tenant khác.
    const ownerCfg = resolveOutboxOwnerConfig(ownerId, env, options);
    if (ownerCfg.error || !ownerCfg.endpoint) {
      summary.owners[ownerId].reason = ownerCfg.error || 'owner_no_endpoint';
      summary.deferred++;
      continue;
    }
    const endpoint = ownerCfg.endpoint;
    const token = ownerCfg.token;
    for (let sentForOwner = 0; sentForOwner < limitPerOwner; sentForOwner++) {
      const row = db.prepare(`
        SELECT * FROM "${OUTBOX_TABLE}"
        WHERE owner_id = ? AND status IN ('pending', 'failed')
        ORDER BY seq ASC LIMIT 1
      `).get(ownerId);
      if (!row) break;
      if (row.status === 'failed') {
        // WEB-622: head failed vi VERSION_REQUIRED/OCC truoc ban sua
        // rebase duoc replay 1 lan moi tick (reset attempts); van loi
        // thi exhaust lai thanh failed, khong lap vo han trong tick.
        // WEB-654: loi receiver 5xx transient (Core SQLITE_BUSY 500 keo
        // dai het attempts) cung replay nhu vay, khong chan FIFO vinh
        // vien sau khi Core hoi phuc.
        const replayKey = `${ownerId}:${row.seq}`;
        if (/(VERSION|receiver HTTP 5\d\d)/.test(String(row.last_error || ''))
          && !versionReplayed.has(replayKey)) {
          versionReplayed.add(replayKey);
          db.prepare(`UPDATE "${OUTBOX_TABLE}" SET status = 'pending',
            attempts = 0, next_retry_at = NULL WHERE event_id = ?`)
            .run(row.event_id);
          continue;
        }
        summary.deferred++;
        summary.owners[ownerId].stoppedAtSeq = row.seq;
        summary.owners[ownerId].reason = 'head_failed';
        break;
      }
      if (row.next_retry_at && Date.parse(row.next_retry_at) > nowMs) {
        summary.deferred++;
        summary.owners[ownerId].stoppedAtSeq = row.seq;
        summary.owners[ownerId].reason = 'backoff_wait';
        break;
      }

      const event = parseEventRow(row);
      let batch = [{ row, event }]; // WEB-622 batch push
      // WEB-573: core mode (tenant test) map sang contract Core events-v2
      // truoc khi day; mac dinh tat, chi bat bang env/options rieng.
      const coreMode = options.coreMode === true
        || String(env.DUNVEX_OUTBOX_CORE_MODE || '').trim() === '1';
      let body = {
        event_id: event.event_id,
        owner_id: event.owner_id,
        seq: event.seq,
        entity: event.entity,
        entity_id: event.entity_id,
        op: event.op,
        payload: event.payload,
        created_at: event.created_at,
      };
      if (coreMode) {
        // Luu base_version da dung vao payload: gui lai phai identical
        // (cung event_id + cung payload) de Core dedupe, lay version moi
        // moi lan gui lai se thanh noi dung khac va bi conflict.
        let baseVersion = Number.isFinite(Number(event.payload?._core_base_version))
          && event.payload?._core_base_version !== undefined
          ? Number(event.payload._core_base_version) : undefined;
        // WEB-622: create that (chua tung gui entity nay) khong lay
        // base; create lai sau khi da gui create/update/delete cung
        // entity moi can base de RESTORE tombstone tren Core.
        const recreate = event.op !== 'create' || !!db.prepare(
          `SELECT 1 FROM "${OUTBOX_TABLE}" WHERE owner_id = ?
           AND entity_id = ? AND status = 'sent' AND seq < ? LIMIT 1`)
          .get(ownerId, event.entity_id, row.seq);
        if (baseVersion === undefined && recreate) {
          baseVersion = await fetchCoreBaseVersion(event, {
            endpoint, token, fetchImpl, env, cache: bootstrapCache,
            options: {
              ...options,
              // WEB-592: multi-owner truoc day bo qua env bootstrap va
              // suy sai tu legacy-push. Bootstrap dung chung 1 Core,
              // token cua owner quyet tenant nen fallback env an toan
              // nhu endpoint chung; khong co env thi suy tu endpoint.
              bootstrapEndpoint: ownerCfg.bootstrapEndpoint
                || env.DUNVEX_OUTBOX_BOOTSTRAP_ENDPOINT
                || (ownerConfigs.present ? deriveBootstrapEndpoint(endpoint) : undefined),
            },
          });
          if (baseVersion !== undefined) {
            event.payload = { ...event.payload, _core_base_version: baseVersion };
            updateOutboxPayload(db, event.event_id, event.payload);
          }
        }
        const mapped = buildCorePush([event], {
          branchId: ownerCfg.branchId,
          warehouseId: ownerCfg.warehouseId,
          deviceId: ownerCfg.deviceId,
          employeeMap: ownerCfg.employeeMap,
          restoreEpoch: ownerCfg.restoreEpoch,
          ...(baseVersion === undefined ? {} : { baseVersions: { [event.entity_id]: baseVersion } }),
        });
        if (!mapped.errors.length && !mapped.push.events.length) {
          // WEB-576: sua but toan bat bien chenh 0 (chi doi ghi chu) map
          // ra 0 su kien Core hop le: ack noop tai cho, khong gui push rong
          // len Core, khong ket pending.
          db.prepare(`
            UPDATE "${OUTBOX_TABLE}"
            SET status = 'sent', sent_at = ?, ack = ?, last_error = NULL, next_retry_at = NULL
            WHERE event_id = ?
          `).run(new Date(nowMs).toISOString(), JSON.stringify({ noop: true, reason: 'no_core_event' }), event.event_id);
          summary.sent++;
          summary.owners[ownerId].sent++;
          continue;
        }
        if (mapped.errors.length) {
          const attempts = Number(row.attempts || 0) + 1;
          const exhausted = attempts >= maxAttempts(env);
          db.prepare(`
            UPDATE "${OUTBOX_TABLE}"
            SET attempts = ?, status = ?, next_retry_at = ?, last_error = ?
            WHERE event_id = ?
          `).run(
            attempts,
            exhausted ? 'failed' : 'pending',
            exhausted ? null : new Date(nowMs + backoffMs(attempts, env)).toISOString(),
            safeErrorMessage(new Error(`core map: ${(mapped.errors[0]?.errors || []).join('; ') || 'no core event'}`), token),
            event.event_id
          );
          summary.failed++;
          summary.owners[ownerId].stoppedAtSeq = row.seq;
          summary.owners[ownerId].reason = 'core_map_error';
          break;
        }
        body = mapped.push;
        // WEB-622: gom toi 50 event lien tiep mot request (Core xu ly
        // tung event trong mang theo thu tu). Dung truoc entity trung
        // (base version event sau phu thuoc ack event truoc), failed/
        // backoff/map loi. Xa 3.2k backfill tu ~6/phut len theo lo.
        const batchSize = Math.max(1, Number(options.batchSize)
          || Number(env.DUNVEX_OUTBOX_BATCH_SIZE) || 50);
        if (batchSize > 1) {
          const seenEntities = new Set([event.entity_id]);
          const nextRows = db.prepare(`
            SELECT * FROM "${OUTBOX_TABLE}"
            WHERE owner_id = ? AND status = 'pending' AND seq > ?
            ORDER BY seq ASC LIMIT ?`).all(ownerId, row.seq, batchSize - 1);
          for (const nextRow of nextRows) {
            if (nextRow.next_retry_at && Date.parse(nextRow.next_retry_at) > nowMs) break;
            const nextEvent = parseEventRow(nextRow);
            if (seenEntities.has(nextEvent.entity_id)) break;
            let nextBase = Number.isFinite(Number(nextEvent.payload?._core_base_version))
              && nextEvent.payload?._core_base_version !== undefined
              ? Number(nextEvent.payload._core_base_version) : undefined;
            const nextRecreate = nextEvent.op !== 'create' || !!db.prepare(
              `SELECT 1 FROM "${OUTBOX_TABLE}" WHERE owner_id = ?
               AND entity_id = ? AND status = 'sent' AND seq < ? LIMIT 1`)
              .get(ownerId, nextEvent.entity_id, nextRow.seq);
            if (nextBase === undefined && nextRecreate) {
              nextBase = await fetchCoreBaseVersion(nextEvent, {
                endpoint, token, fetchImpl, env, cache: bootstrapCache,
                options: { ...options,
                  bootstrapEndpoint: ownerCfg.bootstrapEndpoint
                    || env.DUNVEX_OUTBOX_BOOTSTRAP_ENDPOINT
                    || (ownerConfigs.present ? deriveBootstrapEndpoint(endpoint) : undefined) },
              });
              if (nextBase !== undefined) {
                nextEvent.payload = { ...nextEvent.payload, _core_base_version: nextBase };
                updateOutboxPayload(db, nextEvent.event_id, nextEvent.payload);
              }
            }
            const nextMapped = buildCorePush([nextEvent], {
              branchId: ownerCfg.branchId, warehouseId: ownerCfg.warehouseId,
              deviceId: ownerCfg.deviceId, employeeMap: ownerCfg.employeeMap,
              restoreEpoch: ownerCfg.restoreEpoch,
              ...(nextBase === undefined ? {} : { baseVersions: { [nextEvent.entity_id]: nextBase } }),
            });
            if (nextMapped.errors.length || !nextMapped.push.events.length) break;
            body.events.push(...nextMapped.push.events);
            batch.push({ row: nextRow, event: nextEvent });
            seenEntities.add(nextEvent.entity_id);
          }
        }
      }
      let ackBody = null;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let response;
        try {
          response = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Idempotency-Key': event.event_id,
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        const text = await response.text().catch(() => '');
        if (text) {
          try { ackBody = JSON.parse(text); } catch { ackBody = null; }
        }
        // WEB-575: Core tra rejected_events kem HTTP 403/409 (khong phai
        // 200), nen phai doc rejected truoc khi nem loi HTTP chung de
        // last_error giu dung error_code + message cua Core.
        const rejected = Array.isArray(ackBody?.rejected_events)
          ? ackBody.rejected_events
          : (Array.isArray(ackBody?.data?.rejected_events) ? ackBody.data.rejected_events : []);
        // WEB-576: doi khach/don sinh 2 su kien con event_id:<rev|new>.
        const mine = rejected.find((item) => batch.some(({ event: be }) =>
          item?.event_id === be.event_id
          || String(item?.event_id || '').startsWith(`${be.event_id}:`)));
        if (mine) {
          const code = String(mine.error_code || mine.reason || mine.code || 'REJECTED');
          const message = String(mine.message || mine.guidance || '');
          const err = new Error(`core rejected: ${code}${message ? ` ${message}` : ''}`.slice(0, 500));
          // WEB-622: giu server_version Core bao de rebase chinh event
          // nay (create lai tombstone khong co trong bootstrap).
          const sv = Number(mine.server_version);
          if (Number.isFinite(sv) && sv > 0) err.coreServerVersion = sv;
          err.coreErrorCode = code;
          err.batchRejected = batch.find(({ event: be }) =>
            mine.event_id === be.event_id
            || String(mine.event_id || '').startsWith(`${be.event_id}:`));
          err.batchAckedIds = ackBody?.data?.acked_event_ids
            || ackBody?.acked_event_ids || [];
          throw err;
        }
        const duplicateAck = response.status === 409 && ackBody?.duplicate === true;
        if (!response.ok && !duplicateAck) {
          throw new Error(`receiver HTTP ${response.status}`);
        }
        if (ackBody && ackBody.ack === false) {
          throw new Error('receiver did not ack');
        }
        if (ackBody?.event_id && ackBody.event_id !== event.event_id) {
          throw new Error('receiver ack event_id mismatch');
        }
      } catch (err) {
        // WEB-622: Core bao server_version trong rejected -> luu lam
        // _core_base_version de lan gui lai RESTORE/UPSERT dung moc,
        // reset attempts (rebase la tien trien that, khong phai loi
        // lap). Khong co server_version thi bo base cu lay bootstrap
        // tuoi nhu truoc.
        const errEvent = err?.batchRejected?.event || event;
        const errRow = err?.batchRejected?.row || row;
        // WEB-622: event trong lo da ack thi danh dau sent, chi event
        // bi reject moi backoff/rebase, khong gui lai phan da ack.
        for (const item of batch) {
          if (item.event.event_id === errEvent.event_id) continue;
          if ((err?.batchAckedIds || []).includes(item.event.event_id)) {
            db.prepare(`UPDATE "${OUTBOX_TABLE}" SET status = 'sent',
              sent_at = ?, last_error = NULL, next_retry_at = NULL
              WHERE event_id = ?`).run(new Date(nowMs).toISOString(), item.event.event_id);
            summary.sent++; summary.owners[ownerId].sent++;
          }
        }
        const rebased = /VERSION/.test(String(err?.message || ''))
          && Number(err?.coreServerVersion) > 0;
        if (rebased) {
          updateOutboxPayload(db, errEvent.event_id,
            { ...errEvent.payload, _core_base_version: Number(err.coreServerVersion) });
        } else if (/VERSION/.test(String(err?.message || '')) && errEvent.payload?._core_base_version !== undefined) {
          const { _core_base_version, ...rest } = errEvent.payload;
          updateOutboxPayload(db, errEvent.event_id, rest);
        }
        if (/VERSION/.test(String(err?.message || ''))) bootstrapCache.clear(); // WEB-592
        const attempts = rebased ? 0 : Number(errRow.attempts || 0) + 1;
        const exhausted = !rebased && attempts >= maxAttempts(env);
        const nextRetryAt = new Date(nowMs + backoffMs(Math.max(1, attempts), env)).toISOString();
        db.prepare(`
          UPDATE "${OUTBOX_TABLE}"
          SET attempts = ?, status = ?, next_retry_at = ?, last_error = ?
          WHERE event_id = ?
        `).run(
          attempts,
          exhausted ? 'failed' : 'pending',
          exhausted ? null : nextRetryAt,
          safeErrorMessage(err, token),
          errEvent.event_id
        );
        summary.failed++;
        summary.owners[ownerId].stoppedAtSeq = errRow.seq;
        summary.owners[ownerId].reason = exhausted ? 'head_failed' : 'send_error';
        break; // giữ thứ tự: seq sau không vượt seq đang lỗi
      }

      for (const item of batch) {
        db.prepare(`
          UPDATE "${OUTBOX_TABLE}"
          SET status = 'sent', sent_at = ?, ack = ?, last_error = NULL, next_retry_at = NULL
          WHERE event_id = ?
        `).run(new Date(nowMs).toISOString(), ackBody ? JSON.stringify(ackBody).slice(0, 1000) : null, item.event.event_id);
      }
      // WEB-622: ack mang server_applied_revision = version moi tren
      // Core, cap nhat thang vao cache de su kien sau cung entity dung
      // lam base, khong fetch lai bootstrap nang. Khong co revision
      // thi danh dau dirty nhu WEB-592.
      const ackDetails = ackBody?.data?.ack_details || ackBody?.ack_details || [];
      for (const { event } of batch) for (const entry of bootstrapCache.values()) {
        const collection = CORE_BOOTSTRAP_COLLECTION[event.entity];
        if (!collection) continue;
        const detail = Array.isArray(ackDetails) ? ackDetails.find((d) =>
          String(d?.entity_id) === String(event.entity_id)
          && Number.isFinite(Number(d?.server_applied_revision))) : null;
        const rows = entry.snapshot?.[collection];
        const row = Array.isArray(rows)
          ? rows.find((r) => String(r.id) === String(event.entity_id)) : null;
        if (detail && row) {
          row.server_version = Number(detail.server_applied_revision);
          entry.dirty.delete(`${collection}:${event.entity_id}`);
        } else if (detail && Array.isArray(rows)) {
          rows.push({ id: event.entity_id,
            server_version: Number(detail.server_applied_revision) });
          entry.dirty.delete(`${collection}:${event.entity_id}`);
        } else {
          entry.dirty.add(`${collection}:${event.entity_id}`);
        }
      }
      summary.sent += batch.length;
      summary.owners[ownerId].sent += batch.length;
      sentForOwner += batch.length - 1;
    }
  }
  return summary;
}

let workerTimer = null;
let workerRunning = false;

/**
 * Worker nền: chỉ chạy khi flag bật + có endpoint env. Lỗi đẩy chỉ ghi vào
 * outbox (attempts/backoff), không ném ra ngoài, không chặn request bán hàng.
 * Trả hàm dừng, hoặc null nếu không đủ điều kiện chạy.
 */
export function startOutboxWorker(db, options = {}) {
  const env = options.env || process.env;
  if (!isOutboxEnabled(env)) return null;
  const configs = parseOutboxOwnerConfigs(env, options);
  const hasEndpoint = options.endpoint || env.DUNVEX_OUTBOX_ENDPOINT
    || Object.values(configs.byOwner || {}).some((entry) => entry?.endpoint);
  if (!hasEndpoint && !configs.invalid) return null;
  if (workerTimer) return () => stopOutboxWorker();
  const intervalMs = Math.max(1000, Number(options.intervalMs) || Number(env.DUNVEX_OUTBOX_INTERVAL_MS) || 15000);
  const tick = async () => {
    if (workerRunning) return;
    workerRunning = true;
    try {
      await runOutboxOnce(db, options);
    } catch (err) {
      console.warn('[Outbox] worker tick failed:', safeErrorMessage(err, allOutboxTokens(env, options)));
    } finally {
      workerRunning = false;
    }
  };
  workerTimer = setInterval(tick, intervalMs);
  if (typeof workerTimer.unref === 'function') workerTimer.unref();
  tick();
  return () => stopOutboxWorker();
}

export function stopOutboxWorker() {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}
