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
import { mapOutboxEvent, legacyDebtDelta, legacyInventoryDelta } from './core-map.js'; 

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

  const sorted = (collection) => [...(records[collection] || [])]
    .filter((doc) => !isDeleted(doc)).sort(byCreatedThenId); 
  const itemsOf = (order) => {
    if (Array.isArray(order.items) && order.items.length) return order;
    const items = (records.order_items || [])
      .filter((item) => String(item.orderId || item.order_id || '') === String(order.id));
    return items.length ? { ...order, items } : order;
  };

  // WEB-581: khach vang lai theo dung man cong no app cu
  // (useDebtCalculations): don/thu co customerId trong hoac chua dang ky
  // gom theo ten thanh guest_<ten>. Snapshot tao ban ghi khach tuong ung
  // va remap ref, khong thi Core tu choi thieu khach / no lech entity.
  const registered = new Map(sorted('customers').map((c) => [String(c.id), c]));
  const guestByName = new Map();
  const customerIdOf = (doc) => {
    const cid = String(doc.customerId || doc.customer_id || '');
    if (cid && registered.has(cid)) return cid;
    const name = String(doc.customerName || doc.customer_name || 'Khách vãng lai').trim() || 'Khách vãng lai'; 
    if (!guestByName.has(name)) {
      guestByName.set(name, {
        id: `guest_${name}`, name, ownerId,
        phone: doc.customerPhone || '', address: doc.deliveryAddress || '',
        isGuest: true, createdAt: doc.createdAt || doc.created_at || options.cutoffAt || '',
      });
    }
    return guestByName.get(name).id;
  };
  const withCustomer = (doc) => ({ ...doc, customerId: customerIdOf(doc) });
  // Quet truoc de guest catalog nam truoc don/thu/no.
  for (const doc of sorted('orders')) customerIdOf(doc);
  for (const doc of sorted('payments')) customerIdOf(doc);
  for (const doc of sorted('debts')) {
    if (!registered.has(String(doc.customerId || ''))) customerIdOf(doc);
  }
  const legacySuppliers = new Map();
  const supplierIdOf = (doc) => {
    const sid = String(doc.supplierId || doc.supplier_id || '');
    if (sid) return sid;
    const name = String(doc.supplierName || doc.supplier_name || 'Nhà cung cấp cũ').trim();
    const id = `legacy_supplier_${name}`;
    if (!legacySuppliers.has(id)) legacySuppliers.set(id, { id, ownerId, name, createdAt: options.cutoffAt || '' });
    return id;
  };
  for (const doc of sorted('supplier_debts')) supplierIdOf(doc);
  for (const doc of sorted('customers')) pushRecord('customer', doc);
  for (const guest of guestByName.values()) pushRecord('customer', guest);
  counts.guestCustomers = guestByName.size;
  for (const doc of sorted('suppliers')) pushRecord('supplier', doc);
  for (const doc of legacySuppliers.values()) pushRecord('supplier', doc);
  counts.legacySuppliers = legacySuppliers.size;
  for (const doc of sorted('products')) pushRecord('product', doc);
  // WEB-581: don/log cu tham chieu SP da xoa khoi danh muc (48 SP trong
  // don Thach Cao). Tao ban ghi SP legacy tu ten tren dong don/log de
  // Core khong tu choi thieu ref; ton dich 0, gia lay tu dong don neu co.
  const knownProducts = new Set(sorted('products').map((d) => String(d.id)));
  const legacyProducts = new Map();
  const noteProduct = (pid, name, sku, unit, price) => {
    const id = String(pid || '');
    if (!id || knownProducts.has(id) || legacyProducts.has(id)) return;
    legacyProducts.set(id, {
      id, ownerId, name: String(name || 'Sản phẩm cũ đã xoá'),
      sku: String(sku || ''), unit: String(unit || ''),
      stock: 0, priceSell: num(price), legacyMissingProduct: true,
      createdAt: options.cutoffAt || '',
    });
  };
  for (const coll of ['orders', 'purchase_orders']) {
    for (const doc of sorted(coll)) {
      for (const item of itemsOf(doc).items || []) {
        noteProduct(item.productId || item.product_id, item.name || item.productName,
          item.sku || item.code, item.unit, item.price || item.unitPrice);
      }
    }
  }
  for (const log of sorted('inventory_logs')) {
    const lines = Array.isArray(log.items) && log.items.length ? log.items : [log];
    for (const item of lines) {
      noteProduct(item.productId || item.product_id, item.name || item.productName || log.productName,
        item.sku || log.sku, item.unit || log.unit, item.price || log.priceImport);
    }
  }
  for (const doc of legacyProducts.values()) pushRecord('product', doc);
  counts.legacyProducts = legacyProducts.size;
  for (const doc of sorted('orders')) pushRecord('order', withCustomer(itemsOf(doc)));
  for (const doc of sorted('purchase_orders')) pushRecord('purchase_order', itemsOf(doc));
  for (const doc of sorted('payments')) pushRecord('payment', withCustomer(doc));

  // WEB-581: dich so du theo dung man app cu, khong theo remaining
  // (ban ghi that khong co remaining) hay totalDebt danh muc:
  // - khach: don Don chot - phieu thu, theo tung entity dang ky/vang lai
  //   (useDebtCalculations); khong co don/thu thi totalDebt/debt.
  // - NCC: PO Hoan thanh - supplier_debts type payment (SupplierDebts).
  // Ledger lich su nap nguyen (type da chuan hoa o core-map), sau do 1
  // but toan dieu chinh moc cat/doi tac = dich - ledger rong de so du
  // Core khop man cu ke ca khach tra thua am va NCC lech ledger.
  const round2 = (v) => Math.round(v * 100) / 100;
  const customerTarget = new Map();
  const customerHasTx = new Set();
  for (const doc of sorted('orders')) {
    if (doc.status !== 'Đơn chốt') continue;
    const cid = customerIdOf(doc);
    customerTarget.set(cid, (customerTarget.get(cid) || 0) + num(doc.totalAmount, doc.total_amount));
    customerHasTx.add(cid);
  }
  for (const doc of sorted('payments')) {
    const cid = customerIdOf(doc);
    customerTarget.set(cid, (customerTarget.get(cid) || 0) - num(doc.amount));
    customerHasTx.add(cid);
  }
  for (const doc of sorted('customers')) {
    const cid = String(doc.id);
    if (!customerHasTx.has(cid)) customerTarget.set(cid, num(doc.totalDebt, doc.debt, doc.currentDebt, doc.current_debt));
    else if (!customerTarget.has(cid)) customerTarget.set(cid, 0);
  }
  for (const guest of guestByName.values()) {
    if (!customerTarget.has(guest.id)) customerTarget.set(guest.id, 0);
  }
  const supplierIds = new Set(sorted('suppliers').map((d) => String(d.id)));
  const supplierTarget = new Map([...supplierIds, ...legacySuppliers.keys()].map((id) => [id, 0]));
  // WEB-582: NCC dang ky lay dich catalog totalDebt (man danh sach NCC
  // authoritative). PO - payment bo debt_increase ghi no bo sung da tra du
  // (Nhat Dang ANH HOANG ANH) lam dich am sai. NCC legacy khong catalog
  // van PO Hoan thanh - payment.
  const catalogSupplierIds = new Set();
  for (const doc of sorted('suppliers')) {
    if (doc.totalDebt === undefined && doc.total_debt === undefined) continue;
    const sid = String(doc.id);
    catalogSupplierIds.add(sid);
    supplierTarget.set(sid, num(doc.totalDebt, doc.total_debt));
  }
  for (const doc of sorted('purchase_orders')) {
    const sid = String(doc.supplierId || doc.supplier_id || '');
    if (doc.status === 'Hoàn thành' && supplierTarget.has(sid) && !catalogSupplierIds.has(sid)) {
      supplierTarget.set(sid, supplierTarget.get(sid) + num(doc.totalAmount, doc.total_amount));
    }
  }
  for (const doc of sorted('supplier_debts')) {
    const sid = String(doc.supplierId || doc.supplier_id || '');
    if (doc.type === 'payment' && supplierTarget.has(sid) && !catalogSupplierIds.has(sid)) {
      supplierTarget.set(sid, supplierTarget.get(sid) - num(doc.amount));
    }
  }
  const knownOrders = new Set([...sorted('orders'), ...sorted('purchase_orders')].map((d) => String(d.id)));
  const clearUnknownOrder = (doc) => {
    const oid = String(doc.orderId || doc.order_id || '');
    return oid && !knownOrders.has(oid) ? { ...doc, orderId: '', legacyOrderId: oid } : doc;
  };
  const debtSections = [
    { collection: 'debts', entity: 'debt', kind: 'customer', target: customerTarget,
      partnerOf: (doc) => customerIdOf(doc),
      remap: (doc) => clearUnknownOrder(withCustomer(doc)) },
    { collection: 'supplier_debts', entity: 'supplier_debt', kind: 'supplier', target: supplierTarget,
      partnerOf: (doc) => supplierIdOf(doc),
      remap: (doc) => clearUnknownOrder({ ...doc, supplierId: supplierIdOf(doc) }) },
  ];
  const targets = { customerNet: 0, customerPositive: 0, supplierNet: 0 };
  for (const [cid, v] of customerTarget) {
    targets.customerNet = round2(targets.customerNet + v);
    if (v > 0) targets.customerPositive = round2(targets.customerPositive + v);
  }
  for (const v of supplierTarget.values()) targets.supplierNet = round2(targets.supplierNet + v);
  for (const section of debtSections) {
    const ledgerNet = new Map();
    const customerDebtIds = new Set(sorted('debts').map((d) => String(d.id)));
    for (const doc of sorted(section.collection)) {
      const mappedDoc = section.remap(doc);
      // WEB-581: id trung giua debts va supplier_debts (TEST_TEST...) cung
      // vao debts_ledger Core: tien to sup_ cho phia NCC, giu id goc extra.
      pushRecord(section.entity, section.kind === 'supplier' && customerDebtIds.has(String(doc.id))
        ? { ...mappedDoc, id: `sup_${doc.id}`, legacyOriginalId: String(doc.id) } : mappedDoc);
      const partnerId = section.partnerOf(doc);
      const delta = legacyDebtDelta(doc);
      if (partnerId && section.target.has(partnerId) && delta !== null) {
        ledgerNet.set(partnerId, (ledgerNet.get(partnerId) || 0) + delta);
      }
    }
    for (const [partnerId, target] of section.target) {
      const net = ledgerNet.get(partnerId) || 0;
      const diff = round2(target - net);
      if (diff === 0) continue;
      const adjId = `opening-debt-${partnerId}`;
      opening.debtAdjustments.push({
        id: adjId, partnerId, kind: section.kind,
        target: round2(target), ledgerNet: round2(net), amount: diff,
      });
      pushRecord(section.entity, {
        id: adjId,
        ownerId,
        ...(section.kind === 'customer'
          ? { customerId: partnerId } : { supplierId: partnerId }),
        amount: Math.abs(diff),
        type: diff > 0 ? 'debt_increase' : 'payment',
        note: 'Snapshot moc cat WEB-581: dieu chinh so du ve man cong no app cu tai T',
        createdAt: options.cutoffAt || '',
      });
    }
  }

  // Ton: opening truoc log that de stock_after chay dung tu dau.
  const loggedByProduct = new Map();
  for (const log of sorted('inventory_logs')) {
    const lines = Array.isArray(log.items) && log.items.length && !(log.productId || log.product_id)
      ? log.items : [null];
    for (const item of lines) {
      const pid = String(item?.productId || item?.product_id || log.productId || log.product_id || '');
      if (!pid) continue;
      loggedByProduct.set(pid, (loggedByProduct.get(pid) || 0) + legacyInventoryDelta(log, item));
    }
  }
  for (const product of [...sorted('products'), ...legacyProducts.values()]) {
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
    targets,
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
      ...(Number(options.restoreEpoch) > 0 ? { restore_epoch: Number(options.restoreEpoch) } : {}),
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
