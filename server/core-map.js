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
 *   đảo RECEIPT id rev_<id>. Gửi lại cùng event_id/id bù trừ thì Core
 *   dedupe (idempotent), không nhân đôi tiền.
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

function mapPayment(event, options, errors) {
  const p = event.payload || {};
  const branchId = str(p.branch_id, p.branchId, options.branchId);
  const amount = num(p.amount);
  const createdAt = str(p.created_at, p.createdAt, p.date, event.created_at);
  if (!branchId) {
    errors.push(`payment:${event.entity_id} thieu branch_id, cash_entries Core bat buoc chi nhanh`);
    return [];
  }
  if (!(amount > 0)) {
    errors.push(`payment:${event.entity_id} amount phai > 0`);
    return [];
  }
  if (event.op === 'create') {
    return [coreEvent(event, 'cash_entries', event.entity_id, 'UPSERT', {
      id: String(event.entity_id),
      branch_id: branchId,
      order_id: str(p.order_id, p.orderId),
      partner_id: str(p.partner_id, p.partnerId, p.customer_id, p.customerId),
      receipt_type: 'RECEIPT',
      amount,
      payment_method: str(p.payment_method, p.method, 'CASH').toUpperCase(),
      notes: str(p.notes, p.note),
      created_at: createdAt,
      extra_data: legacyExtra(event),
    })];
  }
  if (event.op === 'delete') {
    // Cash bat bien: khong DELETE, sinh REFUND bu tru id xac dinh.
    const refundId = `rev_${event.entity_id}`;
    return [coreEvent(event, 'cash_entries', refundId, 'UPSERT', {
      id: refundId,
      branch_id: branchId,
      order_id: str(p.order_id, p.orderId),
      partner_id: str(p.partner_id, p.partnerId, p.customer_id, p.customerId),
      receipt_type: 'REFUND',
      amount,
      payment_method: str(p.payment_method, p.method, 'CASH').toUpperCase(),
      notes: `Hoan phieu thu ${event.entity_id} (xoa o app cu)`,
      created_at: createdAt,
      extra_data: legacyExtra(event, { original_voucher_id: String(event.entity_id) }),
    })];
  }
  errors.push(`payment:${event.entity_id} sua phieu thu bat bien can amount cu de sinh bu tru, outbox snapshot khong co`);
  return [];
}

function mapDebt(event, options, errors, supplier) {
  const p = event.payload || {};
  const amount = num(p.amount);
  if (!(amount > 0)) {
    errors.push(`${event.entity}:${event.entity_id} amount phai > 0`);
    return [];
  }
  const common = {
    customer_id: supplier ? '' : str(p.customer_id, p.customerId),
    supplier_id: supplier ? str(p.supplier_id, p.supplierId) : '',
    order_id: str(p.order_id, p.orderId, p.purchaseOrderId, p.purchase_order_id),
    branch_id: str(p.branch_id, p.branchId, options.branchId),
    balance_after: num(p.balance_after, p.balanceAfter, p.remaining),
    note: str(p.note, p.notes),
    updated_at: str(p.updated_at, p.updatedAt, event.created_at),
  };
  if (event.op === 'create') {
    return [coreEvent(event, 'debts_ledger', event.entity_id, 'UPSERT', {
      id: String(event.entity_id),
      transaction_code: str(p.transaction_code, p.code, event.entity_id),
      transaction_type: str(p.transaction_type, p.type, 'RECEIVABLE').toUpperCase(),
      amount,
      ...common,
      extra_data: legacyExtra(event),
    })];
  }
  if (event.op === 'delete') {
    const reversalId = `rev_${event.entity_id}`;
    return [coreEvent(event, 'debts_ledger', reversalId, 'UPSERT', {
      id: reversalId,
      transaction_code: reversalId,
      transaction_type: 'RECEIPT',
      amount,
      ...common,
      balance_after: 0,
      note: `Dao cong no ${event.entity_id} (xoa o app cu)`,
      extra_data: legacyExtra(event, { original_voucher_id: String(event.entity_id) }),
    })];
  }
  errors.push(`${event.entity}:${event.entity_id} sua cong no bat bien can DEBT_ADJUSTMENT + amount cu, outbox snapshot khong co`);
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
