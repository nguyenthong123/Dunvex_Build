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

// WEB-604: khach vang lai customerId rong + ten snapshot trim map
// guest_<ten> nhu snapshot/core-snapshot; tao customer guest truoc
// don/thu/no de Core khong thieu ref va Sổ nợ v2 co entity that.
function guestOf(src) {
  if (!src || typeof src !== 'object') return null;
  const cid = str(src.customer_id, src.customerId, src.partner_id, src.partnerId);
  if (cid.startsWith('guest_')) return { id: cid, name: cid.slice(6) };
  if (cid) return null;
  const name = str(src.customer_name, src.customerName, src.partner_name, src.partnerName);
  if (!name) return null;
  return { id: `guest_${name}`, name };
}
function guestCustomerEvent(event, guest, src) {
  // WEB-605: Core gioi han event_id 128 ky tu; ten guest dai + id don dai
  // lam event guest vuot gioi han va chan FIFO. Rut gon xac dinh bang hash
  // khi can, giu nguyen id cu khi da vua de khong pha idempotent da gui.
  let guestEventId = `${event.event_id}:guest-customer:${guest.id}`;
  if (guestEventId.length > 128) {
    let hash = 5381;
    for (const ch of guestEventId) hash = ((hash << 5) + hash + ch.codePointAt(0)) >>> 0;
    guestEventId = `${String(event.event_id).slice(0, 100)}:guest:${hash.toString(16)}`;
  }
  return coreEvent(event, 'customers', guest.id, 'UPSERT', {
    id: guest.id, code: '', name: guest.name,
    phone: str(src?.customer_phone, src?.customerPhone, src?.phone),
    address: str(src?.customer_address, src?.customerAddress, src?.address),
    extra_data: legacyExtra(event, { is_guest: true, guest_name: guest.name }),
    updated_at: str(src?.updated_at, src?.updatedAt, event.created_at),
    is_deleted: false,
  }, guestEventId);
}
function guestLedgerEvent(event, id, type, amount, guest, orderId, branchId, note, eventId) {
  return coreEvent(event, 'debts_ledger', id, 'UPSERT', {
    id, transaction_code: id, transaction_type: type, amount,
    customer_id: guest.id, supplier_id: '', order_id: orderId || '',
    branch_id: branchId || '', balance_after: 0, note,
    extra_data: legacyExtra(event, {
      legacy_type: type === 'RECEIVABLE' ? 'debt_increase' : 'payment',
      guest_ledger: true, order_id: orderId || '',
    }),
    updated_at: event.created_at,
  }, eventId);
}
function isSnapshotEvent(event) {
  return String(event?.event_id || '').startsWith('snap|');
}
function isConfirmedStatus(status) {
  return ['Đơn chốt', 'CONFIRMED', 'Hoàn thành', 'COMPLETED'].includes(str(status));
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
    // WEB-605: giu buyPrice tung dong + id dong goc; thieu buyPrice
    // thi khong bia 0 de bao cao phan biet thieu gia von that.
    const buyPrice = num(item.buyPrice, item.buy_price, item.cost_price);
    const hasBuy = [item.buyPrice, item.buy_price, item.cost_price]
      .some((v) => v !== null && v !== undefined && v !== '');
    return {
      ...(str(item.id) ? { id: str(item.id) } : {}),
      product_id: str(item.product_id, item.productId),
      sku: str(item.sku, item.code),
      name: str(item.name, item.productName),
      unit: str(item.unit),
      quantity,
      unit_price: unitPrice,
      total_line: num(item.total_line, item.subtotal, quantity * unitPrice),
      ...(hasBuy ? { buyPrice, buy_price: buyPrice, cost_price: buyPrice } : {}),
      ...(item.excludeProfit !== undefined
        ? { excludeProfit: Boolean(item.excludeProfit) } : {}),
    };
  });
}

function mapCatalog(event, options, warnings) {
  const p = event.payload || {};
  const deleted = event.op === 'delete';
  const base = baseVersionOf(event, options, warnings);
  // WEB-622: create lai danh muc da ton tai Core = RESTORE tombstone.
  const action = deleted ? 'DELETE'
    : (event.op === 'create' && base !== undefined ? 'RESTORE' : 'UPSERT');
  if (event.entity === 'customer' || event.entity === 'supplier') {
    const entityType = event.entity === 'customer' ? 'customers' : 'suppliers';
    return [coreEvent(event, entityType, event.entity_id, action, withBase({
      id: String(event.entity_id),
      code: str(p.code, p.customerCode, p.supplierCode),
      name: str(p.name),
      phone: str(p.phone),
      address: str(p.address),
      ...(event.entity === 'customer'
        ? { current_debt: num(p.current_debt, p.currentDebt, p.debt, p.totalDebt) }
        : { debt_amount: num(p.debt_amount, p.debtAmount, p.debt, p.totalDebt) }),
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
    cost_price: num(p.cost_price, p.costPrice, p.importPrice, p.priceImport),
    selling_price: num(p.selling_price, p.sellingPrice, p.price, p.priceSell),
    retail_price: num(p.retail_price, p.retailPrice, p.price, p.priceSell), 
    barcode: str(p.barcode),
    // WEB-650: giu category ten thang + dau stub legacyMissingProduct
    // (core-snapshot) vao extra_data, truoc day legacyExtra lam roi ca
    // hai nen Core/v2 khong phan biet catalog that voi stub lich su.
    extra_data: legacyExtra(event, {
      ...(str(p.category) ? { category: str(p.category) } : {}),
      ...(p.legacyMissingProduct === true
        || p.extra_data?.legacyMissingProduct === true
        ? { legacyMissingProduct: true } : {}),
    }),
    updated_at: str(p.updated_at, p.updatedAt, event.created_at),
    is_deleted: deleted,
  }, base))];
}

function mapOrder(event, options, warnings, purchase, errors = []) {
  const p = event.payload || {};
  const before = beforeOf(p);
  const deleted = event.op === 'delete';
  const total = num(p.total_amount, p.totalAmount, p.total);
  const paid = num(p.paid_amount, p.paidAmount, p.paid);
  // WEB-605: payment_status suy tu paid/total khi payload co paid;
  // payload khong co paid thi giu status cu, khong reset ve rong.
  const hasPaid = [p.paid_amount, p.paidAmount, p.paid]
    .some((v) => v !== null && v !== undefined && v !== '');
  const paymentStatus = str(p.payment_status, p.paymentStatus) || (hasPaid
    ? (total > 0 && paid >= total ? 'PAID' : (paid > 0 ? 'PARTIAL' : 'UNPAID'))
    : '');
  const hasNumField = (...keys) => keys.some((k) =>
    p[k] !== null && p[k] !== undefined && p[k] !== '');
  const costExtra = {};
  if (hasNumField('totalCost', 'total_cost')) {
    costExtra.totalCost = num(p.totalCost, p.total_cost);
    costExtra.total_cost = costExtra.totalCost;
  }
  if (hasNumField('totalProfit', 'total_profit')) {
    costExtra.totalProfit = num(p.totalProfit, p.total_profit);
    costExtra.total_profit = costExtra.totalProfit;
  }
  // WEB-622 audit: totalProfit luu o app cu co the lech cong thuc
  // (Nhat Dang 1 don lech 310.000: margin dong hang 1.034.000 nhung
  // tong don da giam con 9.990.000, gia von 9.266.000). Don ban co
  // totalCost thi tinh lai nhu WEB-611: total - totalCost - shipping
  // (shipping = adjustmentValue/shipping_fee da map o duoi), khong
  // copy stored lech sang Core. Khong totalCost thi giu stored lam
  // thong tin duy nhat, khong bia gia von.
  if (!purchase && hasNumField('totalCost', 'total_cost')) {
    const shipping = num(p.adjustmentValue, p.adjustment_value,
      p.shipping_fee, p.ship, p.shippingFee);
    costExtra.totalProfit = total - costExtra.totalCost - shipping;
    costExtra.total_profit = costExtra.totalProfit;
  }
  if (hasNumField('discountValue', 'discount_amount', 'discount')) {
    costExtra.discountValue = num(p.discountValue, p.discount_amount, p.discount);
    costExtra.discount_amount = costExtra.discountValue;
  }
  if (hasNumField('rebateAmount', 'rebate_amount', 'rebate')) {
    costExtra.rebateAmount = num(p.rebateAmount, p.rebate_amount, p.rebate);
    costExtra.rebate_amount = costExtra.rebateAmount;
  }
  if (hasNumField('adjustmentValue', 'adjustment_value', 'shipping_fee', 'ship', 'shippingFee')) {
    costExtra.adjustmentValue = num(
      p.adjustmentValue, p.adjustment_value, p.shipping_fee, p.ship, p.shippingFee);
    costExtra.shipping_fee = costExtra.adjustmentValue;
  }
  if (hasNumField('subTotal', 'sub_total')) {
    costExtra.subTotal = num(p.subTotal, p.sub_total);
  } 
  if (hasPaid) costExtra.paid_amount = paid;
  const base = baseVersionOf(event, options, warnings);
  const guest = purchase ? null : guestOf(p);
  const beforeGuest = purchase ? null : guestOf(before);
  const branchId = str(p.branch_id, p.branchId, options.branchId);
  const events = [];
  if (guest && !deleted && !isSnapshotEvent(event)) events.push(guestCustomerEvent(event, guest, p));
  // WEB-622: create lai don da tung ton tai tren Core (base_version lay
  // tu rejected server_version/bootstrap) la khoi phuc tombstone, phai
  // gui RESTORE + base_version; UPSERT thuong bi VERSION_REQUIRED/
  // OCC chan FIFO (Nhat Dang seq4633 failed chan 183 pending).
  const orderAction = deleted ? 'DELETE'
    : (event.op === 'create' && base !== undefined ? 'RESTORE' : 'UPSERT');
  events.push(coreEvent(event, 'orders', event.entity_id, orderAction, withBase({
    id: String(event.entity_id),
    code: str(p.code, p.orderCode, p.order_code),
    order_code: str(p.order_code, p.orderCode, p.code),
    customer_id: purchase ? '' : (guest ? guest.id : str(p.customer_id, p.customerId)),
    supplier_id: purchase ? str(p.supplier_id, p.supplierId) : '',
    total_amount: total,
    paid_amount: paid,
    debt_amount: num(p.debt_amount, p.debtAmount, Math.max(0, total - paid)),
    status: str(p.status),
    payment_status: paymentStatus,
    branch_id: str(p.branch_id, p.branchId, options.branchId),
    items: mapItems(p.items),
    extra_data: legacyExtra(event, {
      ...costExtra,
      // WEB-622: ngay don nghiep vu app cu nam o orderDate, ban cu bo
      // han nen Core khong co order_date, v2 suy tu updated_at UTC
      // lech 924 don Nhat Dang. Giu order_date + created_at goc.
      ...(str(p.orderDate, p.order_date, p.date)
        ? { order_date: str(p.orderDate, p.order_date, p.date).slice(0, 10) } : {}),
      ...(str(p.createdAt, p.created_at)
        ? { created_at: str(p.createdAt, p.created_at) } : {}),
      order_type: purchase ? 'PURCHASE' : 'SALE',
      ...(purchase ? { supplier_id: str(p.supplier_id, p.supplierId) } : {}),
      ...(guest ? { customer_name: guest.name, is_guest: true } : {}),
    }),
    updated_at: str(p.updated_at, p.updatedAt, event.created_at),
    is_deleted: deleted,
  }, base)));
  // WEB-604: don chot guest khong co debt doc app cu -> sinh RECEIVABLE
  // id xac dinh guest_debt_<orderId>; sua/xoa/doi khach sinh bu tru
  // adj/rev cung idempotency, khong nhan doi khi gui lai.
  if (!purchase && !isSnapshotEvent(event)) {
    const beforeTotal = num(before?.total_amount, before?.totalAmount, before?.total);
    const beforeConfirmed = beforeGuest && isConfirmedStatus(before?.status);
    const afterConfirmed = guest && !deleted && isConfirmedStatus(p.status);
    if (event.op === 'create' && afterConfirmed && total > 0 && base === undefined) {
      // WEB-625: dedupe theo guest_debt_<order_id>. Tao lai don guest
      // sau xoa la RESTORE (co base): guest_debt_<id> da ghi so bat bien
      // va xoa don app cu (payload toi thieu {id,deleted}) khong sinh
      // rev_, nen net no da dung (adj delta da chinh so). Sinh them
      // guest_debt_<id>_r<seq> nhu WEB-622 la nhan doi no (Nhat Dang
      // _r4633 +4.811.000, ANH THINH 9.622.000 gap doi); gui lai cung
      // id voi so tien da sua thi Core IMMUTABLE chan FIFO. Recreate/
      // replay co base khong sinh guest-debt nua, chi RESTORE don.
      events.push(guestLedgerEvent(event, `guest_debt_${event.entity_id}`,
        'RECEIVABLE', total, guest, String(event.entity_id), branchId,
        `Ghi no don guest ${guest.name}`, `${event.event_id}:guest-debt`));
    } else if (deleted && guest && isConfirmedStatus(p.status) && total > 0) {
      events.push(guestLedgerEvent(event, `rev_guest_debt_${event.entity_id}`,
        'RECEIPT', total, guest, String(event.entity_id), branchId,
        `Dao ghi no don guest ${guest.name} (xoa don)`, `${event.event_id}:guest-debt-rev`));
    } else if (event.op === 'update') {
      // ADJ-FIX-0803: sua don guest ma khong co _before thi khong biet
      // truoc da chot/ghi no chua; sinh guest_new toan bo total la nhan
      // doi (adj_4297/4315/4359). Giu pending bao loi, khong day lech.
      if (!before && afterConfirmed) {
        errors.push(`order:${event.entity_id} sua don guest thieu ban ghi cu (_before) de tinh delta ghi no, giu pending khong day lech no`);
        return [];
      }
      if (beforeConfirmed && (!afterConfirmed || beforeGuest.id !== guest.id) && beforeTotal > 0) {
        events.push(guestLedgerEvent(event, `${adjId(event)}_guest_rev`,
          'RECEIPT', beforeTotal, beforeGuest, String(event.entity_id), branchId,
          `Dao ghi no don guest ${beforeGuest.name} (sua don)`, `${event.event_id}:guest-debt-rev`));
      }
      if (afterConfirmed && (!beforeConfirmed || beforeGuest.id !== guest.id) && total > 0) {
        events.push(guestLedgerEvent(event, `${adjId(event)}_guest_new`,
          'RECEIVABLE', total, guest, String(event.entity_id), branchId,
          `Ghi no don guest ${guest.name} (sua don)`, `${event.event_id}:guest-debt-new`));
      } else if (afterConfirmed && beforeConfirmed && beforeGuest.id === guest.id) {
        const diff = total - beforeTotal;
        if (diff !== 0) {
          events.push(guestLedgerEvent(event, `${adjId(event)}_guest_debt`,
            diff > 0 ? 'RECEIVABLE' : 'RECEIPT', Math.abs(diff), guest,
            String(event.entity_id), branchId,
            `Dieu chinh ghi no don guest ${guest.name}: ${beforeTotal} -> ${total}`,
            `${event.event_id}:guest-debt-adj`));
        }
      }
    }
  }
  return events;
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
    partner_id: guestOf(src)?.id || str(src.partner_id, src.partnerId, src.customer_id, src.customerId),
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
    const guest = guestOf(p);
    const events = [];
    if (guest && !isSnapshotEvent(event)) events.push(guestCustomerEvent(event, guest, p));
    events.push(cash(String(event.entity_id), 'RECEIPT', amount, p, str(p.notes, p.note)));
    if (guest && !isSnapshotEvent(event)) {
      events.push(guestLedgerEvent(event, `guest_receipt_${event.entity_id}`,
        'RECEIPT', amount, guest, str(p.order_id, p.orderId), branchId,
        `Thu tien guest ${guest.name}`, `${event.event_id}:guest-receipt`));
    }
    return events;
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
    const events = [cash(refundId, 'REFUND', amount, before || p,
      `Hoan phieu thu ${event.entity_id} (xoa o app cu)`)];
    const guest = guestOf(before || p);
    if (guest) {
      events.push(guestLedgerEvent(event, `rev_guest_receipt_${event.entity_id}`,
        'RECEIVABLE', amount, guest, str((before || p).order_id, (before || p).orderId),
        branchId, `Dao thu tien guest ${guest.name} (xoa phieu thu)`,
        `${event.event_id}:guest-receipt-rev`));
    }
    return events;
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
    const oldPartner = guestOf(before)?.id || str(before.partner_id, before.partnerId, before.customer_id, before.customerId);
    const newPartner = guestOf(p)?.id || str(p.partner_id, p.partnerId, p.customer_id, p.customerId);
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
      const oldGuest = guestOf(before); const newGuest = guestOf(p);
      if (newGuest) events.unshift(guestCustomerEvent(event, newGuest, p));
      if (oldGuest && oldAmount > 0) events.push(guestLedgerEvent(event, `${id}_guest_rev`,
        'RECEIVABLE', oldAmount, oldGuest, oldOrder, branchId,
        `Dao thu tien guest ${oldGuest.name} (doi khach)`, `${event.event_id}:guest-receipt-rev`));
      if (newGuest && newAmount > 0) events.push(guestLedgerEvent(event, `${id}_guest_new`,
        'RECEIPT', newAmount, newGuest, newOrder, branchId,
        `Thu tien guest ${newGuest.name} (doi khach)`, `${event.event_id}:guest-receipt-new`));
      return events;
    }
    const diff = newAmount - oldAmount;
    if (diff === 0) return []; // chi doi ghi chu/phuong thuc: cash bat bien, noop
    const events = [cash(id, diff > 0 ? 'RECEIPT' : 'REFUND', Math.abs(diff), p,
      `Dieu chinh phieu thu ${event.entity_id}: ${oldAmount} -> ${newAmount} o app cu`)];
    const guest = guestOf(p) || guestOf(before);
    if (guest) {
      events.push(guestLedgerEvent(event, `${id}_guest_receipt`,
        diff > 0 ? 'RECEIPT' : 'RECEIVABLE', Math.abs(diff), guest, newOrder,
        branchId, `Dieu chinh thu tien guest ${guest.name}: ${oldAmount} -> ${newAmount}`,
        `${event.event_id}:guest-receipt-adj`));
    }
    return events;
  }
  errors.push(`payment:${event.entity_id} op chua ho tro: ${event.op}`);
  return [];
}

/**
 * WEB-581: dau so du cua 1 but toan no app cu. Type that o Thach Cao:
 * debt_increase/payment/payment_reversal/adjustment(signedAmount) va
 * supplier cancellation (dieu chinh giam PO); ban ghi test cu khong type
 * chi co status chua tra/da tra. Core chi cong RECEIVABLE/PAYABLE va tru
 * RECEIPT/PAYMENT, type khac delta 0 im lang -> phai chuan hoa o day,
 * type la tra null de ben goi dung pending, khong day lech no.
 */
export function legacyDebtDelta(doc) {
  const type = str(doc?.transaction_type, doc?.type).toLowerCase();
  const amount = num(doc?.amount);
  if (type === 'adjustment') {
    return hasNum(doc?.signedAmount, doc?.signed_amount)
      ? num(doc.signedAmount, doc.signed_amount) : null;
  }
  const increase = ['debt_increase', 'receivable', 'charge', 'opening_balance',
    'payable', 'payment_reversal'];
  const decrease = ['payment', 'receipt', 'thu_tien', 'return', 'cancellation'];
  if (increase.includes(type)) return amount;
  if (decrease.includes(type)) return -amount;
  if (!type) {
    const status = str(doc?.status).toLowerCase();
    if (status.includes('chưa trả') || status.includes('chua tra')) return amount;
    if (status.includes('đã trả') || status.includes('da tra')) return -amount;
    return amount; // mac dinh cu: ghi no khong type = tang no
  }
  return null;
}

function mapDebt(event, options, errors, supplier) {
  const p = event.payload || {};
  const before = beforeOf(p);
  const reduceType = supplier ? 'PAYMENT' : 'RECEIPT';
  const increaseType = supplier ? 'PAYABLE' : 'RECEIVABLE';
  // WEB-603: dao theo dau delta goc (_before), khong mac dinh reduceType.
  // Xoá phieu thu (payment, delta am) phai dao RECEIVABLE/PAYABLE, xoa
  // no don (debt_increase, delta duong) dao RECEIPT/PAYMENT. Type la
  // hoac delta 0 khi con remaining: tra null de giu pending.
  const reversalTypeOf = (src) => {
    const delta = legacyDebtDelta(src);
    if (delta === null || delta === 0) return null;
    return delta > 0 ? reduceType : increaseType;
  };
  const originalTypeOf = (src) => {
    const delta = legacyDebtDelta(src);
    if (delta === null || delta === 0) return null;
    return delta > 0 ? increaseType : reduceType;
  };
  const commonOf = (src) => ({
    customer_id: supplier ? '' : (guestOf(src)?.id || str(src.customer_id, src.customerId)),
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
    const delta = legacyDebtDelta(p);
    if (delta === null) {
      errors.push(`${event.entity}:${event.entity_id} type cong no chua ro (${str(p.type, p.transaction_type, p.status) || 'trong'}), giu pending khong day lech no`);
      return [];
    }
    if (delta === 0) return []; // ghi no 0d app cu: noop, khong loi
    // WEB-581: chuan hoa ve type Core cong/tru so du; payment am thanh
    // tang no (dao thu), adjustment theo signedAmount, cancellation
    // NCC thanh giam no phai tra. Type goc giu trong extra_data.
    const txType = delta > 0 ? (supplier ? 'PAYABLE' : 'RECEIVABLE') : reduceType;
    return [coreEvent(event, 'debts_ledger', event.entity_id, 'UPSERT', {
      id: String(event.entity_id),
      transaction_code: str(p.transaction_code, p.code, event.entity_id),
      transaction_type: txType,
      amount: Math.abs(delta),
      ...commonOf(p),
      balance_after: num(p.balance_after, p.balanceAfter, p.remaining),
      extra_data: legacyExtra(event, {
        legacy_type: str(p.type, p.transaction_type),
        legacy_signed_amount: hasNum(p.signedAmount) ? num(p.signedAmount) : undefined,
        legacy_status: str(p.status),
      }),
    })];
  }
  if (event.op === 'delete') {
    if (!before) {
      errors.push(`${event.entity}:${event.entity_id} xoa cong no thieu ban ghi cu (_before) de dao theo loai goc, giu pending khong day lech no`);
      return [];
    }
    const remaining = remainingOf(before);
    if (remaining === null || remaining < 0) {
      errors.push(`${event.entity}:${event.entity_id} xoa cong no thieu remaining/amount cu (_before), giu pending khong day lech no`);
      return [];
    }
    if (remaining === 0) return []; // da thu/tra du: ledger rong da 0, noop
    const reversalType = reversalTypeOf(before);
    if (!reversalType) {
      errors.push(`${event.entity}:${event.entity_id} xoa cong no type goc chua ro (${str(before.type, before.transaction_type, before.status) || 'trong'}), giu pending khong day lech no`);
      return [];
    }
    const reversalId = `rev_${event.entity_id}`;
    return [ledger(reversalId, reversalType, remaining, before, 0,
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
      : (guestOf(src)?.id || str(src.customer_id, src.customerId)));
    const oldPartner = partnerOf(before);
    const newPartner = partnerOf(p);
    const id = adjId(event);
    if (oldPartner && newPartner && oldPartner !== newPartner) {
      const reversalType = reversalTypeOf(before);
      const originalType = originalTypeOf(p);
      if ((oldRemaining > 0 && !reversalType) || (newRemaining > 0 && !originalType)) {
        errors.push(`${event.entity}:${event.entity_id} doi doi tac type cong no goc chua ro (${str(before.type, before.transaction_type, before.status) || 'trong'} -> ${str(p.type, p.transaction_type, p.status) || 'trong'}), giu pending khong day lech no`);
        return [];
      }
      const events = [];
      if (oldRemaining > 0) events.push(ledger(`${id}_rev`, reversalType, oldRemaining, before, 0,
        `Dao cong no ${event.entity_id} do doi doi tac o app cu`, `${event.event_id}:rev`));
      if (newRemaining > 0) events.push(ledger(`${id}_new`, originalType, newRemaining, p, newRemaining,
        `Cong no ${event.entity_id} sau doi doi tac o app cu`, `${event.event_id}:new`));
      return events;
    }
    const diff = newRemaining - oldRemaining;
    if (diff === 0) return []; // amount/ghi chu doi, so du khong doi: noop
    return [ledger(id, diff > 0 ? increaseType : reduceType, Math.abs(diff), p, newRemaining,
      `Dieu chinh cong no ${event.entity_id}: remaining ${oldRemaining} -> ${newRemaining} o app cu`)];
  }
  errors.push(`${event.entity}:${event.entity_id} op chua ho tro: ${event.op}`);
  return [];
}

/** WEB-581: dau ton cua 1 dong log app cu (type that Thach Cao). */
export function legacyInventoryDelta(log, item) {
  const src = item || log || {};
  const rawQty = num(src.quantity, src.qty, log?.quantity, log?.qty);
  const type = str(log?.type).toLowerCase();
  const direction = str(log?.direction).toLowerCase();
  if (direction === 'out' || type === 'out' || type === 'export') return -Math.abs(rawQty);
  if (type === 'audit' && str(log?.diffType).toLowerCase() === 'decrease') return -Math.abs(rawQty);
  if (rawQty < 0) return rawQty;
  return Math.abs(rawQty);
}

function mapInventory(event, options) {
  const p = event.payload || {};
  const deleted = event.op === 'delete';
  // Log xuat kho cu gom nhieu SP trong items[]: mo thanh tung but toan
  // id xac dinh <log>_<i> de Core cong ton tung SP, nap lai dedupe.
  const lines = Array.isArray(p.items) && p.items.length && !str(p.product_id, p.productId)
    ? p.items.map((item, i) => ({ item, id: `${event.entity_id}_${i}` }))
    : [{ item: null, id: String(event.entity_id) }];
  return lines.map(({ item, id }) => {
    const signed = legacyInventoryDelta(p, item);
    return coreEvent(event, 'inventory_transactions', id, deleted ? 'DELETE' : 'UPSERT', {
      id,
      transaction_code: str(p.transaction_code, p.code, id),
      product_id: str(item?.product_id, item?.productId, p.product_id, p.productId),
      transaction_type: signed < 0 ? 'OUT' : 'IN',
      quantity: signed,
      stock_after: num(item?.newStock, p.stock_after, p.stockAfter, p.afterStock),
      warehouse_id: str(p.warehouse_id, p.warehouseId, options.warehouseId),
      branch_id: str(p.branch_id, p.branchId, options.branchId),
      extra_data: legacyExtra(event, {
        reference_type: str(p.referenceType, p.reference_type),
        reference_id: str(p.referenceId, p.reference_id),
        stock_before: num(item?.previousStock, p.previousStock, p.stockBefore, p.stock_before, p.beforeStock),
        legacy_type: str(p.type),
        // WEB-605: giu chung cu dieu chinh ton (gia von/ghi chu/loai)
        unit_cost: num(item?.unitCost, item?.unit_cost, p.unitCost, p.unit_cost),
        notes: str(p.notes, p.note),
        kind: str(p.kind, p.referenceType, p.reference_type), 
      }),
      created_at: str(p.created_at, p.createdAt, event.created_at),
      updated_at: str(p.updated_at, p.updatedAt, event.created_at),
      is_deleted: deleted,
    }, lines.length > 1 ? `${event.event_id}:${id}` : event.event_id);
  });
}


// WEB-580: cham cong/nghi/giao. Nhan vien app cu (userId/userEmail) phai
// map chac sang employee_id app moi qua options.employeeMap; khong map
// duoc thi errors giu pending, tuyet doi khong doan nguoi.
function mappedEmployeeId(event, options, errors) {
  const p = event.payload || {};
  const map = options.employeeMap || {};
  const keys = [p.userId, p.user_id, p.employeeId, p.employee_id,
    String(p.userEmail || p.user_email || p.email || '').toLowerCase()];
  for (const key of keys) {
    if (key && map[String(key)]) return String(map[String(key)]);
    if (key && map[String(key).toLowerCase()]) return String(map[String(key).toLowerCase()]);
  }
  errors.push(`${event.entity}:${event.entity_id} chua map nhan vien app cu (${keys.filter(Boolean).join('/') || 'thieu userId/email'}) sang employees app moi, giu pending`);
  return '';
}
function isoTime(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    if (typeof value === 'number') return new Date(value).toISOString();
    if (typeof value === 'object') {
      // WEB-588: checkInAt={} khong duoc thanh "[object Object]" chan
      // fallback clientCheckInAt/createdAt phia sau.
      if (value.seconds) return new Date(value.seconds * 1000).toISOString();
      continue;
    }
    const text = String(value).trim();
    if (/^\d{12,}$/.test(text)) return new Date(Number(text)).toISOString();
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    continue;
  }
  return '';
}
function mapLeave(event, options, errors, p, employeeId) {
  const dates = (Array.isArray(p.dates) ? p.dates : [p.start_date || p.startDate || p.date]).filter(Boolean).map(String).sort();
  const statusRaw = String(p.status || 'pending').toUpperCase();
  const status = ['APPROVED', 'REJECTED', 'PENDING'].includes(statusRaw) ? statusRaw : 'PENDING';
  return [coreEvent(event, 'leave_requests', event.entity_id, event.op === 'delete' ? 'DELETE' : 'UPSERT', {
    id: String(event.entity_id), employee_id: employeeId,
    employee_name: str(p.employee_name, p.employeeName, p.userName, p.user_name),
    branch_id: str(p.branch_id, p.branchId, options.branchId),
    leave_type: str(p.leave_type, p.leaveType, p.requestType === 'late' ? 'LATE' : 'ANNUAL').toUpperCase(),
    start_date: dates[0] || '', end_date: dates[dates.length - 1] || dates[0] || '',
    is_full_day: p.is_full_day === 0 || p.isFullDay === false ? 0 : 1,
    hours: num(p.hours, 8), reason: str(p.reason, p.note), status,
    approver_id: (() => {
      const raw = str(p.approver_id, p.approvedBy, p.approved_by);
      const mapped = raw && options.employeeMap?.[raw] ? String(options.employeeMap[raw]) : raw;
      // Lich su chu tu duyet nghi cua minh: Core cam self-approval khi
      // nap snapshot, ghi nguoi duyet legacy rieng, giu approvedBy goc.
      return mapped && mapped !== employeeId ? mapped : (raw ? `legacy_approver_${raw}` : '');
    })(),
    approved_at: isoTime(p.approved_at, p.approvedAt),
    extra_data: legacyExtra(event, { legacy_dates: dates, legacy_request_type: str(p.requestType), employee_name: str(p.employee_name, p.employeeName, p.userName), employee_email: str(p.userEmail, p.user_email, p.email) }),
    created_at: isoTime(p.created_at, p.createdAt, event.created_at),
    updated_at: isoTime(p.updated_at, p.updatedAt, p.created_at, p.createdAt, event.created_at),
    is_deleted: event.op === 'delete' ? 1 : 0,
  })];
}
function mapAttendance(event, options, errors) {
  const p = event.payload || {};
  if (event.op === 'delete') {
    return ['_in', '_out'].map((suffix) => coreEvent(event, 'attendances', `${event.entity_id}${suffix}`, 'DELETE',
      { id: `${event.entity_id}${suffix}`, is_deleted: 1 }, `${event.event_id}${suffix}`))
      .concat([coreEvent(event, 'leave_requests', event.entity_id, 'DELETE',
        { id: String(event.entity_id), is_deleted: 1 }, `${event.event_id}:leave`)]);
  }
  const employeeId = mappedEmployeeId(event, options, errors);
  if (!employeeId) return [];
  if (p.type === 'request' || event.entity === 'leave_request') return mapLeave(event, options, errors, p, employeeId);
  const base = {
    employee_id: employeeId,
    employee_name: str(p.employee_name, p.employeeName, p.userName, p.user_name),
    branch_id: str(p.branch_id, p.branchId, options.branchId),
    method: p.type === 'customer' || event.entity === 'checkin' ? 'MARKET_CHECKIN' : 'OFFICE_WEB',
    status: String(p.status || '').toLowerCase() === 'late' ? 'LATE' : 'ON_TIME',
    extra_data: legacyExtra(event, { employee_name: str(p.employee_name, p.employeeName, p.userName), employee_email: str(p.userEmail, p.user_email, p.email), legacy_date: str(p.date), customer_id: str(p.customerId, p.customer_id), customer_name: str(p.customerName, p.customer_name), legacy_status: str(p.status) }),
    is_deleted: 0,
  };
  const locIn = p.location || {};
  const events = [coreEvent(event, 'attendances', `${event.entity_id}_in`, 'UPSERT', {
    ...base, id: `${event.entity_id}_in`, type: 'CHECK_IN',
    check_time: isoTime(p.checkInAt, p.clientCheckInAt, p.check_time, p.createdAt, p.created_at, p.date, event.created_at),
    latitude: num(p.latitude, locIn.lat, locIn.latitude) || null,
    longitude: num(p.longitude, locIn.lng, locIn.longitude) || null,
    address: str(p.address, locIn.address),
    created_at: isoTime(p.createdAt, p.created_at, event.created_at),
    updated_at: isoTime(p.updatedAt, p.updated_at, p.createdAt, p.created_at, event.created_at),
  }, `${event.event_id}:in`)];
  const outAt = isoTime(p.checkOutAt, p.clientCheckOutAt);
  if (outAt) {
    const locOut = p.checkOutLocation || {};
    events.push(coreEvent(event, 'attendances', `${event.entity_id}_out`, 'UPSERT', {
      ...base, id: `${event.entity_id}_out`, type: 'CHECK_OUT', check_time: outAt,
      latitude: num(locOut.lat, locOut.latitude) || null,
      longitude: num(locOut.lng, locOut.longitude) || null,
      address: str(locOut.address, p.address),
      created_at: outAt, updated_at: isoTime(p.updatedAt, p.updated_at, outAt),
    }, `${event.event_id}:out`));
  }
  return events;
}
function mapDelivery(event, options) {
  const p = event.payload || {};
  const deleted = event.op === 'delete';
  return [coreEvent(event, 'deliveries', event.entity_id, deleted ? 'DELETE' : 'UPSERT', {
    id: String(event.entity_id), code: str(p.code, event.entity_id),
    order_id: str(p.order_id, p.orderId), order_code: str(p.order_code, p.orderCode),
    customer_name: str(p.customer_name, p.customerName),
    materials_summary: str(p.materials_summary, p.materialsSummary),
    weight_tons: num(p.weight_tons, p.weightTons),
    destination_address: str(p.destination_address, p.destinationAddress),
    vehicle_plate: str(p.vehicle_plate, p.vehiclePlate), vehicle_type: str(p.vehicle_type, p.vehicleType),
    driver_name: str(p.driver_name, p.driverName), driver_phone: str(p.driver_phone, p.driverPhone),
    status: str(p.status, 'PENDING_LOADING'), branch_id: str(p.branch_id, p.branchId, options.branchId),
    warehouse_id: str(p.warehouse_id, p.warehouseId, options.warehouseId),
    notes: str(p.notes, p.note), extra_data: legacyExtra(event),
    created_at: isoTime(p.created_at, p.createdAt, event.created_at),
    updated_at: isoTime(p.updated_at, p.updatedAt, p.createdAt, p.created_at, event.created_at),
    is_deleted: deleted ? 1 : 0,
  })];
}

// WEB-649: backfill chi truong ngay. Payload Core da chup nguyen trang
// tu Core (total/paid/items/extra giu nguyen) chi thay order_date;
// mapOrder full doc app cu se ghi de paid/customer/total da sua o Core.
// Bat buoc event_id 'backfill|' de cong notify Core bo qua lich su ke
// ca don da sua (server_version>1), thieu dau thi loi giu pending.
function mapDateOnlyBackfill(event, options, warnings, errors) {
  const p = event.payload || {};
  const core = p._core_payload;
  if (!String(event.event_id).startsWith('backfill|')) {
    errors.push(`order:${event.entity_id} backfill ngay thieu event_id backfill| chan notify, giu pending`);
    return [];
  }
  if (event.op !== 'update' || !core || core.id !== String(event.entity_id)
    || !/^\d{4}-\d{2}-\d{2}$/.test(String(core.extra_data?.order_date || ''))
    || core.extra_data?.is_backfill !== true) {
    errors.push(`order:${event.entity_id} backfill ngay core_payload khong hop le, giu pending`);
    return [];
  }
  const base = baseVersionOf(event, options, warnings);
  return [coreEvent(event, 'orders', event.entity_id, 'UPSERT', withBase({
    ...core,
    extra_data: { ...core.extra_data, is_backfill: true, source: 'backfill' },
  }, base))];
}

// WEB-650: backfill category/stub chi extra_data. Payload Core chup
// nguyen trang san pham (ton/gia giu nguyen), bat buoc 'backfill|'
// chan notify lich su nhu WEB-649, thieu dau thi loi giu pending.
function mapProductBackfill(event, options, warnings, errors) {
  const p = event.payload || {};
  const core = p._core_payload;
  if (!String(event.event_id).startsWith('backfill|')) {
    errors.push(`product:${event.entity_id} backfill catalog thieu event_id backfill| chan notify, giu pending`);
    return [];
  }
  const kind = core?.extra_data?._web650_backfill;
  const patchOk = (kind === 'category' && str(core.extra_data.category))
    || (kind === 'stub'
      && core.extra_data.legacyMissingProduct === true);
  if (event.op !== 'update' || !core || core.id !== String(event.entity_id)
    || core.extra_data?.is_backfill !== true || !patchOk) {
    errors.push(`product:${event.entity_id} backfill catalog core_payload khong hop le, giu pending`);
    return [];
  }
  const base = baseVersionOf(event, options, warnings);
  return [coreEvent(event, 'products', event.entity_id, 'UPSERT', withBase({
    ...core,
    extra_data: { ...core.extra_data, is_backfill: true, source: 'backfill' },
  }, base))];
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
      events = mapCatalog(event, options, warnings);
      break;
    case 'product':
      events = event.payload?._web650_product_only
        ? mapProductBackfill(event, options, warnings, errors)
        : mapCatalog(event, options, warnings);
      break;
    case 'order':
      events = event.payload?._web649_date_only
        ? mapDateOnlyBackfill(event, options, warnings, errors)
        : mapOrder(event, options, warnings, false, errors);
      break;
    case 'purchase_order':
      events = event.payload?._web649_date_only
        ? mapDateOnlyBackfill(event, options, warnings, errors)
        : mapOrder(event, options, warnings, true);
      break;
    case 'payment':
      events = mapPayment(event, options, errors);
      break;
    case 'debt': {
      events = mapDebt(event, options, errors, false);
      const guest = guestOf(event.payload) || guestOf(beforeOf(event.payload || {}));
      if (guest && events.length && event.op !== 'delete' && !isSnapshotEvent(event)) {
        events = [guestCustomerEvent(event, guest, event.payload), ...events];
      }
      break;
    }
    case 'supplier_debt':
      events = mapDebt(event, options, errors, true);
      break;
    case 'inventory_log':
      events = mapInventory(event, options);
      break;
    case 'attendance_log':
    case 'checkin':
    case 'leave_request':
      events = mapAttendance(event, options, errors);
      break;
    case 'delivery':
      events = mapDelivery(event, options);
      break;
    case 'bank_transaction':
      errors.push('bank_transaction khong co entity sync Core: giu bang export truoc reset + worker cao lai Gmail, khong nap qua snapshot');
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
      // WEB-581: sau reset epoch tang; thieu restore_epoch Core hieu
      // epoch 1 va reject RESTORE_EPOCH_STALE toan bo phat sinh moi.
      ...(Number(options.restoreEpoch) > 0 ? { restore_epoch: Number(options.restoreEpoch) } : {}),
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
      debtNet += ['RECEIVABLE', 'PAYABLE'].includes(type) ? num(p.amount) : -num(p.amount);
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
