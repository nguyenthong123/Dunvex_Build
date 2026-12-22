/**
 * WEB-575 — Snapshot mốc cắt app cũ -> Core (app mới), CHỈ TEST cách ly.
 *
 * Nạp lịch sử trước mốc cắt T vào tenant Core TRỐNG bằng chính contract
 * sync events-v2 (core-map.js), không đường tắt ghi DB Core:
 * - Mỗi bản ghi cũ thành 1 sự kiện UPSERT với event_id XÁC ĐỊNH
 *   snap|<owner>|<entity>|<id> (quá 128 ký tự thì băm sha256). Nạp lại
 *   đúng snapshot đó lần 2: Core dedupe theo event_id + nội dung trùng,
 *   không nhân đôi tiền/nợ/tồn và không ghi đè phát sinh sau mốc.
 * - Số dư danh mục (customers.current_debt, suppliers.debt_amount,
 *   products.current_stock) phía Core là hình chiếu từ bút toán: Core
 *   reset các trường này khi nhận catalog events-v2 rồi cộng dồn từ
 *   debts_ledger / inventory_transactions. Vì vậy snapshot phải mang
 *   đủ bút toán để tổng khớp số dư tại T, và module này tự sinh bút
 *   toán MỞ ĐẦU khi lịch sử thiếu/lệch:
 *   + tồn: tổng inventory_logs của SP != stock tại T -> 1 inventory
 *     opening-<sp> bằng phần chênh (đặt trước các log thật).
 *   + nợ khách/NCC: debt amount != remaining tại T (đã thu/trả một
 *     phần sau khi ghi nợ) -> bút toán đảo RECEIPT/PAYMENT phần chênh
 *     để ledger ròng = remaining; khách/NCC có số dư mà không có bản
 *     ghi nợ nào -> bút toán mở đầu opening-debt-<id>.
 * - Mốc seq: người gọi chốt cutoffSeq = seq outbox lớn nhất tại T.
 *   Chỉ SAU KHI Core ack toàn bộ snapshot (sendSnapshot ok, không
 *   rejected) mới gọi markOutboxCutoff để đánh dấu seq <= cutoffSeq là
 *   đã nạp (sent + ack snapshot_cutoff); worker sau đó chỉ đẩy seq >
 *   cutoffSeq. Snapshot lỗi/rejected thì KHÔNG đánh dấu gì.
 * - Push chia lô <= 100 sự kiện (giới hạn maxPushEvents của Core),
 *   tuần tự theo thứ tự phụ thuộc danh mục -> đơn -> tiền -> nợ -> tồn.
 *
 * An toàn: module không đọc env token/endpoint, không tự bật flag;
 * bản ghi khác owner hoặc thiếu id -> errors và sendSnapshot từ chối
 * gửi. Giả định tenant đích trống (mốc cắt đầu tiên); bản ghi đã xoá
 * trước T không nạp (skip + đếm skippedDeleted).
 */
import { createHash } from 'node:crypto';
import { mapOutboxEvent } from './core-map.js';

export const SNAPSHOT_COLLECTIONS = Object.freeze([
  'customers', 'suppliers', 'products', 'orders', 'purchase_orders',
  'payments', 'debts', 'supplier_debts', 'inventory_logs', 'order_items',
  'attendance_logs', 'checkins', 'leave_requests', 'deliveries',
]);

const ENTITY_OF = Object.freeze({
  customers: 'customer',
  suppliers: 'supplier',
  products: 'product',
  orders: 'order',
  purchase_orders: 'purchase_order',
  payments: 'payment',
  debts: 'debt',
  supplier_debts: 'supplier_debt',
  inventory_logs: 'inventory_log',
  attendance_logs: 'attendance_log',
  checkins: 'checkin',
  leave_requests: 'leave_request',
  deliveries: 'delivery',
});

function num(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function isDeleted(doc) {
  return Boolean(doc?.is_deleted || doc?.isDeleted || doc?.deleted);
}

function byCreatedThenId(a, b) {
  const ta = String(a.createdAt || a.created_at || '');
  const tb = String(b.createdAt || b.created_at || '');
  return ta === tb ? String(a.id).localeCompare(String(b.id)) : ta.localeCompare(tb);
}

/** event_id xác định cho 1 bản ghi snapshot; nạp lại cho cùng id. */
export function snapshotEventId(ownerId, entity, entityId) {
  const readable = `snap|${ownerId}|${entity}|${entityId}`;
  if (readable.length <= 128) return readable;
  const hash = createHash('sha256').update(readable).digest('hex');
  return `snap|${hash}`;
}

/**
 * Đọc bản ghi của đúng 1 owner từ DB app cũ qua hàm getAll(collection)
 * (db.js). Lọc owner tại đây, bỏ bản ghi đã xoá, gộp order_items vào
 * đơn/PO khi doc đơn chưa có items.
 */
export function collectSnapshotRecords(getAll, ownerId) {
  const records = {};
  let skippedDeleted = 0;
  for (const collection of SNAPSHOT_COLLECTIONS) {
    const docs = getAll(collection) || [];
    records[collection] = docs.filter((doc) => {
      if (String(doc.ownerId || doc.owner_id || '') !== String(ownerId)) return false;
      if (isDeleted(doc)) { skippedDeleted++; return false; }
      return true;
    });
  }
  records.skippedDeleted = skippedDeleted;
  return records;
}

/**
 * Dựng snapshot từ records (shape collectSnapshotRecords) tại mốc cắt.
 * options: { ownerId, branchId, warehouseId, cutoffSeq }
 * Trả { events, errors, warnings, counts, opening, cutoffSeq, snapshotId }
 * events đã đúng thứ tự phụ thuộc, sẵn sàng chia lô gửi Core.
 */
export function buildSnapshot(records, options = {}) {
  const ownerId = String(options.ownerId || '');
  const errors = [];
  const warnings = [];
  const events = [];
  const counts = {};
  const opening = { stockAdjustments: [], debtAdjustments: [] };
  let seq = 0;
  const seen = new Set();

  function pushRecord(entity, doc, payloadOverride) {
    const entityId = String(doc?.id || '');
    if (!entityId) {
      errors.push(`${entity}: ban ghi thieu id, khong nap snapshot`);
      return;
    }
    const docOwner = doc.ownerId || doc.owner_id;
    if (ownerId && docOwner && String(docOwner) !== ownerId) {
      errors.push(`${entity}:${entityId} khac owner (${docOwner} != ${ownerId}), tu choi nap`);
      return;
    }
    const key = `${entity}:${entityId}`;
    if (seen.has(key)) {
      errors.push(`${key} trung trong snapshot`);
      return;
    }
    seen.add(key);
    seq++;
    const mapped = mapOutboxEvent({
      event_id: snapshotEventId(ownerId, entity, entityId),
      owner_id: ownerId,
      seq,
      entity,
      entity_id: entityId,
      op: 'create',
      payload: payloadOverride || doc,
      created_at: doc.createdAt || doc.created_at || options.cutoffAt || '',
    }, options);
    warnings.push(...mapped.warnings);
    if (mapped.errors.length) {
      errors.push(...mapped.errors.map((e) => `${key}: ${e}`));
      return;
    }
    events.push(...mapped.events);
    counts[entity] = (counts[entity] || 0) + 1;
  }

  const sorted = (collection) => [...(records[collection] || [])].sort(byCreatedThenId);
  const itemsOf = (order) => {
    if (Array.isArray(order.items) && order.items.length) return order;
    const items = (records.order_items || [])
      .filter((item) => String(item.orderId || item.order_id || '') === String(order.id));
    return items.length ? { ...order, items } : order;
  };

  for (const doc of sorted('customers')) pushRecord('customer', doc);
  for (const doc of sorted('suppliers')) pushRecord('supplier', doc);
  for (const doc of sorted('products')) pushRecord('product', doc);
  for (const doc of sorted('orders')) pushRecord('order', itemsOf(doc));
  for (const doc of sorted('purchase_orders')) pushRecord('purchase_order', itemsOf(doc));
  for (const doc of sorted('payments')) pushRecord('payment', doc);

  // No khach/NCC: ledger rong phai bang remaining tai T.
  const debtSections = [
    { collection: 'debts', entity: 'debt', partnerKey: 'customerId', reduceType: 'RECEIPT' },
    { collection: 'supplier_debts', entity: 'supplier_debt', partnerKey: 'supplierId', reduceType: 'PAYMENT' },
  ];
  const remainingByPartner = { customer: new Map(), supplier: new Map() };
  for (const section of debtSections) {
    const partnerKind = section.entity === 'debt' ? 'customer' : 'supplier';
    for (const doc of sorted(section.collection)) {
      pushRecord(section.entity, doc);
      const amount = num(doc.amount);
      const remaining = num(doc.remaining, doc.balanceAfter, doc.balance_after, amount);
      const partnerId = String(doc[section.partnerKey] || doc[`${partnerKind}_id`] || '');
      remainingByPartner[partnerKind].set(
        partnerId, (remainingByPartner[partnerKind].get(partnerId) || 0) + remaining);
      const diff = amount - remaining;
      if (diff !== 0) {
        const adjId = `opening-adj-${doc.id}`;
        opening.debtAdjustments.push({ id: adjId, forId: String(doc.id), amount: diff });
        pushRecord(section.entity, {
          id: adjId,
          ownerId,
          [section.partnerKey]: partnerId,
          orderId: doc.orderId || doc.order_id || doc.purchaseOrderId || '',
          purchaseOrderId: doc.purchaseOrderId || '',
          amount: Math.abs(diff),
          remaining,
          type: diff > 0 ? section.reduceType : 'RECEIVABLE',
          note: `Snapshot moc cat: dieu chinh no ${doc.id} ve remaining tai T`,
          createdAt: doc.createdAt || doc.created_at || options.cutoffAt || '',
        });
      }
    }
  }
  // So du danh muc khong co ban ghi no tuong ung -> but toan mo dau.
  const balanceSections = [
    { collection: 'customers', entity: 'debt', partnerKey: 'customerId', kind: 'customer',
      balance: (d) => num(d.currentDebt, d.current_debt, d.debt), reduceType: 'RECEIPT' },
    { collection: 'suppliers', entity: 'supplier_debt', partnerKey: 'supplierId', kind: 'supplier',
      balance: (d) => num(d.debtAmount, d.debt_amount, d.currentDebt, d.debt), reduceType: 'PAYMENT' },
  ];
  for (const section of balanceSections) {
    for (const doc of sorted(section.collection)) {
      const balance = section.balance(doc);
      const covered = remainingByPartner[section.kind].get(String(doc.id)) || 0;
      const diff = balance - covered;
      if (diff === 0) continue;
      const adjId = `opening-debt-${doc.id}`;
      opening.debtAdjustments.push({ id: adjId, forId: String(doc.id), amount: diff });
      pushRecord(section.entity, {
        id: adjId,
        ownerId,
        [section.partnerKey]: String(doc.id),
        amount: Math.abs(diff),
        remaining: balance,
        type: diff > 0 ? 'RECEIVABLE' : section.reduceType,
        note: 'Snapshot moc cat: no mo dau khong co ban ghi no cu',
        createdAt: doc.createdAt || doc.created_at || options.cutoffAt || '',
      });
    }
  }

  // Ton: opening truoc log that de stock_after chay dung tu dau.
  const signedQty = (log) => {
    const raw = num(log.quantity, log.qty);
    const direction = String(log.direction || log.type || '').toLowerCase();
    return direction === 'out' || raw < 0 ? -Math.abs(raw) : Math.abs(raw);
  };
  const loggedByProduct = new Map();
  for (const log of records.inventory_logs || []) {
    const pid = String(log.productId || log.product_id || '');
    loggedByProduct.set(pid, (loggedByProduct.get(pid) || 0) + signedQty(log));
  }
  for (const product of sorted('products')) {
    const stock = num(product.stock, product.currentStock, product.current_stock, product.quantity);
    const logged = loggedByProduct.get(String(product.id)) || 0;
    const diff = stock - logged;
    if (diff === 0) continue;
    const adjId = `opening-stock-${product.id}`;
    opening.stockAdjustments.push({ id: adjId, productId: String(product.id), quantity: diff, stock });
    pushRecord('inventory_log', {
      id: adjId,
      ownerId,
      productId: String(product.id),
      type: diff > 0 ? 'in' : 'out',
      direction: diff > 0 ? 'in' : 'out',
      qty: Math.abs(diff),
      stockBefore: 0,
      stockAfter: diff,
      referenceType: 'opening_balance',
      createdAt: product.createdAt || product.created_at || options.cutoffAt || '',
    });
  }
  for (const doc of sorted('inventory_logs')) pushRecord('inventory_log', doc);
  // WEB-580: cham cong/nghi/giao sau cung (can employeeMap chac).
  for (const doc of sorted('attendance_logs')) pushRecord('attendance_log', doc);
  for (const doc of sorted('checkins')) pushRecord('checkin', doc);
  for (const doc of sorted('leave_requests')) pushRecord('leave_request', doc);
  for (const doc of sorted('deliveries')) pushRecord('delivery', doc);

  const snapshotId = `snap-${createHash('sha256')
    .update(events.map((e) => e.event_id).join('\n')).digest('hex').slice(0, 16)}`;
  return {
    events,
    errors,
    warnings,
    counts,
    opening,
    cutoffSeq: Number(options.cutoffSeq) || 0,
    snapshotId,
    skippedDeleted: records.skippedDeleted || 0,
  };
}

/** Chia snapshot thanh cac lo push events-v2 <= batchSize (Core toi da 100). */
export function chunkSnapshotPush(events, options = {}) {
  const batchSize = Math.min(100, Math.max(1, Number(options.batchSize) || 100));
  const pushes = [];
  for (let i = 0; i < events.length; i += batchSize) {
    pushes.push({
      sync_mode: 'events-v2',
      device_id: options.deviceId || 'legacy-snapshot',
      events: events.slice(i, i + batchSize),
    });
  }
  return pushes;
}

function rejectedOf(body) {
  if (Array.isArray(body?.rejected_events)) return body.rejected_events;
  if (Array.isArray(body?.data?.rejected_events)) return body.data.rejected_events;
  return [];
}

function ackedOf(body) {
  if (Array.isArray(body?.acked_event_ids)) return body.acked_event_ids;
  if (Array.isArray(body?.data?.acked_event_ids)) return body.data.acked_event_ids;
  return [];
}

/**
 * Gui snapshot theo lo, dung ngay lo dau tien bi rejected/loi HTTP.
 * Chi tra ok=true khi moi su kien duoc ack va khong co rejected;
 * nguoi goi chi danh dau moc seq khi ok=true.
 */
export async function sendSnapshot(snapshot, options = {}) {
  if (snapshot.errors?.length) {
    return { ok: false, refused: 'snapshot_errors', errors: snapshot.errors, acked: [], rejected: [], batches: 0 };
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const pushes = chunkSnapshotPush(snapshot.events, options);
  const acked = [];
  for (let i = 0; i < pushes.length; i++) {
    const response = await fetchImpl(options.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      body: JSON.stringify(pushes[i]),
    });
    const text = await response.text().catch(() => '');
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    const rejected = rejectedOf(body);
    acked.push(...ackedOf(body));
    if (!response.ok || rejected.length) {
      return {
        ok: false, status: response.status, batches: i + 1,
        acked, rejected,
        error: body?.error || `receiver HTTP ${response.status}`,
      };
    }
  }
  return { ok: acked.length >= snapshot.events.length, batches: pushes.length, acked, rejected: [] };
}

/**
 * Danh dau outbox seq <= cutoffSeq da nam trong snapshot (chi goi sau
 * khi sendSnapshot ok). Tra so dong da danh dau. db la handle SQLite
 * co prepare() nhu outbox.js dung.
 */
export function markOutboxCutoff(db, ownerId, cutoffSeq, snapshotId = '') {
  const table = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='_outbox_events'`
  ).get();
  if (!table) return 0;
  const ack = JSON.stringify({ snapshot_cutoff_seq: Number(cutoffSeq) || 0, snapshot_id: snapshotId });
  const result = db.prepare(`
    UPDATE "_outbox_events"
    SET status = 'sent', sent_at = ?, ack = ?, last_error = NULL, next_retry_at = NULL
    WHERE owner_id = ? AND seq <= ? AND status IN ('pending', 'failed')
  `).run(new Date().toISOString(), ack, String(ownerId), Number(cutoffSeq) || 0);
  return result.changes;
}
