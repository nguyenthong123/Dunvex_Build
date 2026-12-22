/**
 * WEB-573 — Map outbox app cũ sang contract sync Core (app mới), CHỈ TEST.
 *
 * Hàm thuần: nhận 1 sự kiện outbox WEB-572
 * {event_id, owner_id, seq, entity, entity_id, op, payload, created_at}
 * và trả về {events, errors, warnings} với events đúng shape Core
 * ChangeEvent {event_id, entity_type, entity_id, action, payload}
 * (sever_vps/internal/syncapi/models.go: supportedEntities +
 * action UPSERT/DELETE/RESTORE, push sync_mode "events-v2").
 *
 * Nguyên tắc an toàn:
 * - Không tự bịa dữ liệu thiếu: thiếu branch_id cho phiếu tiền, sửa/xoá
 *   bản ghi bất biến mà không đủ thông tin bù trừ -> errors, KHÔNG sinh
 *   sự kiện (seq đó phải dừng, không đẩy lệch tiền/nợ/tồn).
 * - cash_entries + debts_ledger bất biến trên Core: xoá phiếu thu sinh
 *   phiếu REFUND bù trừ id xác định rev_<id>; xoá công nợ sinh bút toán
 *   đảo RECEIPT/PAYMENT id rev_<id> theo remaining cũ. Gửi lại cùng
 *   event_id/id bù trừ thì Core dedupe (idempotent), không nhân đôi tiền.
 * - WEB-576 sửa phiếu thu/công nợ sau mốc: outbox mang _before (amount/
 *   remaining cũ, ghi cùng transaction ở db.js); map sinh bút toán bù
 *   trừ đúng phần chênh lệch id adj_<seq>_<id> (tăng thu -> RECEIPT thêm
 *   phần tăng, giảm thu -> REFUND phần giảm; nợ theo chênh remaining).
 *   Thiếu _before/amount cũ -> errors, giữ pending, không đẩy lệch.
 *   Chênh 0 + không đổi đối tác/đơn -> không sinh sự kiện (worker ack
 *   noop). Đổi đối tác/đơn -> đảo toàn bộ cũ + ghi mới toàn bộ.
 * - purchase_order -> orders order_type PURCHASE (v2 không có entity PO
 *   riêng); supplier_debt -> debts_ledger kèm supplier_id.
 * - payment chỉ map sang cash_entries, debt chỉ map sang debts_ledger:
 *   app cũ đã ghi 2 collection riêng, map cả hai vào debts_ledger sẽ
 *   nhân đôi nợ.
 * - Flag production vẫn TẮT: module này không tự đẩy mạng, không đọc
 *   env token/endpoint, chỉ biến đổi dữ liệu để test đối chiếu.
 */

export const CORE_SUPPORTED_ENTITIES = Object.freeze(new Set([
  'cash_entries', 'customers', 'suppliers', 'products', 'orders',
  'order_items', 'debts_ledger', 'receipt_allocations',
  'inventory_transactions', 'branches', 'warehouses', 'warehouse_stocks',
  'warehouse_transfers', 'deliveries', 'attendances', 'attendance',
  'leave_requests', 'leave_request',
]));

const CORE_ACTIONS = new Set(['UPSERT', 'DELETE', 'RESTORE']);

function num(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function str(...values) {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return '';
}

function legacyExtra(event, extra = {}) {
  return {
    legacy_entity: event.entity,
    legacy_owner_id: event.owner_id,
    legacy_seq: event.seq,
    legacy_op: event.op,
    ...extra,
  };
}

function coreEvent(event, entityType, entityId, action, payload, eventId = event.event_id) {
  return {
    event_id: eventId,
    entity_type: entityType,
    entity_id: String(entityId),
    action,
    payload,
  };
}

function baseVersionOf(event, options, warnings) {
  const versions = options.baseVersions || {};
  const value = versions[event.entity_id] ?? versions[`${event.entity}:${event.entity_id}`];
  if (value === undefined || value === null) {
    if (event.op !== 'create') {
      warnings.push(`thieu base_version cho ${event.entity}:${event.entity_id} (OCC Core co the tu choi)`);
    }
    return undefined;
  }
  return Number(value);
}

function withBase(payload, baseVersion) {
  return baseVersion === undefined ? payload : { ...payload, base_version: baseVersion };
}

function mapItems(items) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const quantity = num(item.quantity, item.qty);
    const unitPrice = num(item.unit_price, item.unitPrice, item.price);
    return {
      product_id: str(item.product_id, item.productId),
      sku: str(item.sku, item.code),
      name: str(item.name, item.productName),
      unit: str(item.unit),
      quantity,
      unit_price: unitPrice,
      total_line: num(item.total_line, item.subtotal, quantity * unitPrice),
    };
  });
}

function mapCatalog(event, options, warnings) {
  const p = event.payload || {};
  const deleted = event.op === 'delete';
  const action = deleted ? 'DELETE' : 'UPSERT';
  const base = baseVersionOf(event, options, warnings);
  if (event.entity === 'customer' || event.entity === 'supplier') {
    const entityType = event.entity === 'customer' ? 'customers' : 'suppliers';
    return [coreEvent(event, entityType, event.entity_id, action, withBase({
      id: String(event.entity_id),
      code: str(p.code, p.customerCode, p.supplierCode),
      name: str(p.name),
      phone: str(p.phone),
      address: str(p.address),
      ...(event.entity === 'customer'
        ? { current_debt: num(p.current_debt, p.currentDebt, p.debt) }
        : { debt_amount: num(p.debt_amount, p.debtAmount, p.debt) }),
      extra_data: legacyExtra(event),
      updated_at: str(p.updated_at, p.updatedAt, event.created_at),
      is_deleted: deleted,
    }, base))];
  }
  // product
  return [coreEvent(event, 'products', event.entity_id, action, withBase({
    id: String(event.entity_id),
    sku: str(p.sku, p.code, p.productCode),
    name: str(p.name),
    unit: str(p.unit),
    current_stock: num(p.current_stock, p.currentStock, p.stock, p.quantity),
    cost_price: num(p.cost_price, p.costPrice, p.importPrice),
    selling_price: num(p.selling_price, p.sellingPrice, p.price),
    retail_price: num(p.retail_price, p.retailPrice, p.price),
    barcode: str(p.barcode),
    extra_data: legacyExtra(event),
    updated_at: str(p.updated_at, p.updatedAt, event.created_at),
    is_deleted: deleted,
  }, base))];
}

function mapOrder(event, options, warnings, purchase) {
  const p = event.payload || {};
  const deleted = event.op === 'delete';
  const total = num(p.total_amount, p.totalAmount, p.total);
  const paid = num(p.paid_amount, p.paidAmount, p.paid);
  const base = baseVersionOf(event, options, warnings);
  return [coreEvent(event, 'orders', event.entity_id, deleted ? 'DELETE' : 'UPSERT', withBase({
    id: String(event.entity_id),
    code: str(p.code, p.orderCode, p.order_code),
    order_code: str(p.order_code, p.orderCode, p.code),
    customer_id: purchase ? '' : str(p.customer_id, p.customerId),
    supplier_id: purchase ? str(p.supplier_id, p.supplierId) : '',
    total_amount: total,
    paid_amount: paid,
    debt_amount: num(p.debt_amount, p.debtAmount, Math.max(0, total - paid)),
    status: str(p.status),
    payment_status: str(p.payment_status, p.paymentStatus),
    branch_id: str(p.branch_id, p.branchId, options.branchId),
    items: mapItems(p.items),
    extra_data: legacyExtra(event, {
      order_type: purchase ? 'PURCHASE' : 'SALE',
      ...(purchase ? { supplier_id: str(p.supplier_id, p.supplierId) } : {}),
    }),
    updated_at: str(p.updated_at, p.updatedAt, event.created_at),
    is_deleted: deleted,
  }, base))];
}

function beforeOf(p) {
  const before = p?._before || p?.before;
  return before && typeof before === 'object' ? before : null;
}

function hasNum(...values) {
  return values.some((v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)));
}

// Id but toan dieu chinh xac dinh theo seq outbox: gui lai cung su kien
// cho cung id + cung event_id de Core dedupe, sua nhieu lan moi lan 1 seq.
function adjId(event) {
  return `adj_${event.seq ?? event.event_id}_${event.entity_id}`;
}

function mapPayment(event, options, errors) {
  const p = event.payload || {};
  const before = beforeOf(p);
  const branchId = str(p.branch_id, p.branchId, before?.branch_id, before?.branchId, options.branchId);
  const createdAt = str(p.created_at, p.createdAt, p.date, event.created_at);
  if (!branchId) {
    errors.push(`payment:${event.entity_id} thieu branch_id, cash_entries Core bat buoc chi nhanh`);
    return [];
  }
  const cash = (id, receiptType, amount, src, note, eventId) => coreEvent(event, 'cash_entries', id, 'UPSERT', {
    id,
    branch_id: branchId,
    order_id: str(src.order_id, src.orderId),
    partner_id: str(src.partner_id, src.partnerId, src.customer_id, src.customerId),
    receipt_type: receiptType,
    amount,
    payment_method: str(src.payment_method, src.method, 'CASH').toUpperCase(),
    notes: note,
    created_at: createdAt,
    extra_data: legacyExtra(event, { original_voucher_id: String(event.entity_id) }),
  }, eventId);
  if (event.op === 'create') {
    const amount = num(p.amount);
    if (!(amount > 0)) {
      errors.push(`payment:${event.entity_id} amount phai > 0`);
      return [];
    }
    return [cash(String(event.entity_id), 'RECEIPT', amount, p, str(p.notes, p.note))];
  }
  if (event.op === 'delete') {
    // Cash bat bien: khong DELETE, sinh REFUND bu tru id xac dinh theo
    // amount tai thoi diem xoa (_before.amount, payload cu fallback).
    const amount = num(before?.amount, p.amount);
    if (!hasNum(before?.amount, p.amount) || !(amount > 0)) {
      errors.push(`payment:${event.entity_id} xoa phieu thu thieu amount cu (_before.amount), giu pending khong day lech tien`);
      return [];
    }
    const refundId = `rev_${event.entity_id}`;
    return [cash(refundId, 'REFUND', amount, before || p,
      `Hoan phieu thu ${event.entity_id} (xoa o app cu)`)];
  }
  if (event.op === 'update') {
    if (!before || !hasNum(before.amount)) {
      errors.push(`payment:${event.entity_id} sua phieu thu thieu amount cu (_before.amount) de sinh bu tru chenh lech, giu pending khong day lech tien`);
      return [];
    }
    const oldAmount = num(before.amount);
    const newAmount = num(p.amount);
    if (!hasNum(p.amount) || newAmount < 0 || oldAmount < 0) {
      errors.push(`payment:${event.entity_id} amount moi/cu khong hop le (${oldAmount} -> ${p.amount})`);
      return [];
    }
    const oldPartner = str(before.partner_id, before.partnerId, before.customer_id, before.customerId);
    const newPartner = str(p.partner_id, p.partnerId, p.customer_id, p.customerId);
    const oldOrder = str(before.order_id, before.orderId);
    const newOrder = str(p.order_id, p.orderId);
    const refChanged = (oldPartner && newPartner && oldPartner !== newPartner)
      || (oldOrder && newOrder && oldOrder !== newOrder);
    const id = adjId(event);
    if (refChanged) {
      // Doi khach/don: dao toan bo phieu cu, ghi phieu moi toan bo.
      const events = [];
      if (oldAmount > 0) events.push(cash(`${id}_rev`, 'REFUND', oldAmount, before,
        `Dao phieu thu ${event.entity_id} do doi khach/don o app cu`, `${event.event_id}:rev`));
      if (newAmount > 0) events.push(cash(`${id}_new`, 'RECEIPT', newAmount, p,
        `Phieu thu ${event.entity_id} sau doi khach/don o app cu`, `${event.event_id}:new`));
      return events;
    }
    const diff = newAmount - oldAmount;
    if (diff === 0) return []; // chi doi ghi chu/phuong thuc: cash bat bien, noop
    return [cash(id, diff > 0 ? 'RECEIPT' : 'REFUND', Math.abs(diff), p,
      `Dieu chinh phieu thu ${event.entity_id}: ${oldAmount} -> ${newAmount} o app cu`)];
  }
  errors.push(`payment:${event.entity_id} op chua ho tro: ${event.op}`);
  return [];
}

function mapDebt(event, options, errors, supplier) {
  const p = event.payload || {};
  const before = beforeOf(p);
  const reduceType = supplier ? 'PAYMENT' : 'RECEIPT';
  const commonOf = (src) => ({
    customer_id: supplier ? '' : str(src.customer_id, src.customerId),
    supplier_id: supplier ? str(src.supplier_id, src.supplierId) : '',
    order_id: str(src.order_id, src.orderId, src.purchaseOrderId, src.purchase_order_id),
    branch_id: str(src.branch_id, src.branchId, options.branchId),
    note: str(src.note, src.notes),
    updated_at: str(src.updated_at, src.updatedAt, event.created_at),
  });
  const ledger = (id, type, amount, src, balanceAfter, note, eventId) => coreEvent(
    event, 'debts_ledger', id, 'UPSERT', {
      id,
      transaction_code: id,
      transaction_type: type,
      amount,
      ...commonOf(src),
      balance_after: balanceAfter,
      note,
      extra_data: legacyExtra(event, { original_voucher_id: String(event.entity_id) }),
    }, eventId);
  // Ledger rong phai bang remaining (snapshot WEB-575): sua/xoa dao theo
  // chenh remaining, khong theo amount goc khi da thu/tra mot phan.
  const remainingOf = (src) => (hasNum(src?.remaining, src?.balanceAfter, src?.balance_after)
    ? num(src.remaining, src.balanceAfter, src.balance_after)
    : (hasNum(src?.amount) ? num(src.amount) : null));
  if (event.op === 'create') {
    const amount = num(p.amount);
    if (!(amount > 0)) {
      errors.push(`${event.entity}:${event.entity_id} amount phai > 0`);
      return [];
    }
    return [coreEvent(event, 'debts_ledger', event.entity_id, 'UPSERT', {
      id: String(event.entity_id),
      transaction_code: str(p.transaction_code, p.code, event.entity_id),
      transaction_type: str(p.transaction_type, p.type, 'RECEIVABLE').toUpperCase(),
      amount,
      ...commonOf(p),
      balance_after: num(p.balance_after, p.balanceAfter, p.remaining),
      extra_data: legacyExtra(event),
    })];
  }
  if (event.op === 'delete') {
    const remaining = remainingOf(before || p);
    if (remaining === null || remaining < 0) {
      errors.push(`${event.entity}:${event.entity_id} xoa cong no thieu remaining/amount cu (_before), giu pending khong day lech no`);
      return [];
    }
    if (remaining === 0) return []; // da thu/tra du: ledger rong da 0, noop
    const reversalId = `rev_${event.entity_id}`;
    return [ledger(reversalId, reduceType, remaining, before || p, 0,
      `Dao cong no ${event.entity_id} (xoa o app cu)`)];
  }
  if (event.op === 'update') {
    if (!before) {
      errors.push(`${event.entity}:${event.entity_id} sua cong no thieu ban ghi cu (_before.remaining/amount) de sinh bu tru chenh lech, giu pending khong day lech no`);
      return [];
    }
    const oldRemaining = remainingOf(before);
    const newRemaining = remainingOf(p);
    if (oldRemaining === null || newRemaining === null || oldRemaining < 0 || newRemaining < 0) {
      errors.push(`${event.entity}:${event.entity_id} remaining moi/cu khong hop le (${oldRemaining} -> ${newRemaining})`);
      return [];
    }
    const partnerOf = (src) => (supplier
      ? str(src.supplier_id, src.supplierId)
      : str(src.customer_id, src.customerId));
    const oldPartner = partnerOf(before);
    const newPartner = partnerOf(p);
    const id = adjId(event);
    if (oldPartner && newPartner && oldPartner !== newPartner) {
      const events = [];
      if (oldRemaining > 0) events.push(ledger(`${id}_rev`, reduceType, oldRemaining, before, 0,
        `Dao cong no ${event.entity_id} do doi doi tac o app cu`, `${event.event_id}:rev`));
      if (newRemaining > 0) events.push(ledger(`${id}_new`, 'RECEIVABLE', newRemaining, p, newRemaining,
        `Cong no ${event.entity_id} sau doi doi tac o app cu`, `${event.event_id}:new`));
      return events;
    }
    const diff = newRemaining - oldRemaining;
    if (diff === 0) return []; // amount/ghi chu doi, so du khong doi: noop
    return [ledger(id, diff > 0 ? 'RECEIVABLE' : reduceType, Math.abs(diff), p, newRemaining,
      `Dieu chinh cong no ${event.entity_id}: remaining ${oldRemaining} -> ${newRemaining} o app cu`)];
  }
  errors.push(`${event.entity}:${event.entity_id} op chua ho tro: ${event.op}`);
  return [];
}

function mapInventory(event, options) {
  const p = event.payload || {};
  const deleted = event.op === 'delete';
  const direction = str(p.direction, p.type).toLowerCase();
  const rawQty = num(p.quantity, p.qty);
  const signed = direction === 'out' || rawQty < 0 ? -Math.abs(rawQty) : Math.abs(rawQty);
  return [coreEvent(event, 'inventory_transactions', event.entity_id, deleted ? 'DELETE' : 'UPSERT', {
    id: String(event.entity_id),
    transaction_code: str(p.transaction_code, p.code, event.entity_id),
    product_id: str(p.product_id, p.productId),
    transaction_type: signed < 0 ? 'OUT' : 'IN',
    quantity: signed,
    stock_after: num(p.stock_after, p.stockAfter),
    warehouse_id: str(p.warehouse_id, p.warehouseId, options.warehouseId),
    branch_id: str(p.branch_id, p.branchId, options.branchId),
    extra_data: legacyExtra(event, {
      reference_type: str(p.referenceType, p.reference_type),
      reference_id: str(p.referenceId, p.reference_id),
      stock_before: num(p.stockBefore, p.stock_before),
    }),
    created_at: str(p.created_at, p.createdAt, event.created_at),
    updated_at: str(p.updated_at, p.updatedAt, event.created_at),
    is_deleted: deleted,
  })];
}

/** Map 1 su kien outbox app cu -> su kien Core. Khong day mang. */
export function mapOutboxEvent(event, options = {}) {
  const errors = [];
  const warnings = [];
  if (!event || !event.event_id || !event.entity || !event.entity_id || !event.op) {
    return { events: [], errors: ['su kien outbox thieu event_id/entity/entity_id/op'], warnings };
  }
  let events = [];
  switch (event.entity) {
    case 'customer':
    case 'supplier':
    case 'product':
      events = mapCatalog(event, options, warnings);
      break;
    case 'order':
      events = mapOrder(event, options, warnings, false);
      break;
    case 'purchase_order':
      events = mapOrder(event, options, warnings, true);
      break;
    case 'payment':
      events = mapPayment(event, options, errors);
      break;
    case 'debt':
      events = mapDebt(event, options, errors, false);
      break;
    case 'supplier_debt':
      events = mapDebt(event, options, errors, true);
      break;
    case 'inventory_log':
      events = mapInventory(event, options);
      break;
    default:
      errors.push(`entity app cu chua co map Core: ${event.entity}`);
  }
  for (const mapped of events) {
    const problem = validateCoreEvent(mapped);
    if (problem) errors.push(problem);
  }
  return { events: errors.length ? [] : events, errors, warnings };
}

/** Kiem tra 1 su kien da map dung contract Core toi thieu. */
export function validateCoreEvent(mapped) {
  if (!CORE_SUPPORTED_ENTITIES.has(mapped.entity_type)) {
    return `entity_type Core khong ho tro: ${mapped.entity_type}`;
  }
  if (!CORE_ACTIONS.has(mapped.action)) return `action Core khong ho tro: ${mapped.action}`;
  if (!mapped.event_id || !mapped.entity_id) return 'thieu event_id/entity_id';
  const p = mapped.payload || {};
  if (mapped.entity_type === 'cash_entries') {
    if (mapped.action !== 'UPSERT') return 'cash_entries bat bien: chi UPSERT';
    if (p.id !== mapped.entity_id || !p.branch_id || !p.created_at || !(p.amount > 0)) {
      return 'cash_entries thieu id/branch_id/created_at/amount>0';
    }
    if (!['RECEIPT', 'PAYMENT', 'REFUND'].includes(p.receipt_type)) {
      return `cash_entries receipt_type sai: ${p.receipt_type}`;
    }
  }
  if (mapped.entity_type === 'debts_ledger' && mapped.action === 'DELETE') {
    return 'debts_ledger bat bien: khong DELETE';
  }
  return null;
}

/**
 * Gom nhieu su kien outbox (theo seq) thanh 1 push Core.
 * Su kien loi map bi giu lai trong errors theo seq, khong day len Core.
 */
export function buildCorePush(outboxEvents, options = {}) {
  const sorted = [...outboxEvents].sort((a, b) => Number(a.seq) - Number(b.seq));
  const events = [];
  const errors = [];
  const warnings = [];
  for (const event of sorted) {
    const mapped = mapOutboxEvent(event, options);
    warnings.push(...mapped.warnings);
    if (mapped.errors.length) {
      errors.push({ seq: event.seq, entity: event.entity, entity_id: event.entity_id, errors: mapped.errors });
      continue;
    }
    events.push(...mapped.events);
  }
  return {
    push: {
      sync_mode: 'events-v2',
      device_id: options.deviceId || 'legacy-outbox-test',
      events,
    },
    errors,
    warnings,
  };
}

/**
 * Doi chieu tong tu su kien Core da map: don, tien thu, no, ton.
 * Chi tinh ban ghi cuoi cung theo entity_id (don/danh muc), cong don
 * but toan bat bien (cash/debts/inventory) theo dau.
 */
export function reconcileCoreEvents(coreEvents) {
  const orders = new Map();
  let cashNet = 0;
  let debtNet = 0;
  const stockByProduct = {};
  const stockAfterByProduct = {};
  for (const event of coreEvents) {
    const p = event.payload || {};
    if (event.entity_type === 'orders') {
      if (event.action === 'DELETE') orders.delete(event.entity_id);
      else orders.set(event.entity_id, p);
    } else if (event.entity_type === 'cash_entries') {
      cashNet += p.receipt_type === 'RECEIPT' ? num(p.amount) : -num(p.amount);
    } else if (event.entity_type === 'debts_ledger') {
      const type = str(p.transaction_type, p.type).toUpperCase();
      debtNet += type === 'RECEIVABLE' ? num(p.amount) : -num(p.amount);
    } else if (event.entity_type === 'inventory_transactions' && event.action !== 'DELETE') {
      stockByProduct[p.product_id] = (stockByProduct[p.product_id] || 0) + num(p.quantity);
      stockAfterByProduct[p.product_id] = num(p.stock_after);
    }
  }
  let orderTotal = 0;
  let orderPaid = 0;
  let orderDebt = 0;
  for (const order of orders.values()) {
    orderTotal += num(order.total_amount);
    orderPaid += num(order.paid_amount);
    orderDebt += num(order.debt_amount);
  }
  return {
    orderCount: orders.size,
    orderTotal,
    orderPaid,
    orderDebt,
    cashNet,
    debtNet,
    stockByProduct,
    stockAfterByProduct,
  };
}
