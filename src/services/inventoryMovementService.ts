import {
  collection,
  doc,
  increment,
  serverTimestamp,
  writeBatch,
} from './firebase';
import {
  beginOrReuseAction,
  classifyBatchError,
  clearPendingAction,
  getStableActionDocId,
  saveActionGeneratedId,
} from './actionIdempotency';

export type InventoryMovementType =
  | 'init'
  | 'import'
  | 'in'
  | 'return'
  | 'order_cancel'
  | 'po_import'
  | 'out'
  | 'export'
  | 'po_cancel'
  | 'po_export'
  | 'audit';

export function isImportMovement(log: any): boolean {
  const t = String(log?.type || '').toLowerCase().trim();
  if (
    t === 'init' ||
    t === 'import' ||
    t === 'in' ||
    t === 'return' ||
    t === 'order_cancel' ||
    t === 'po_import'
  ) {
    return true;
  }
  return t === 'audit' && String(log?.diffType || '').toLowerCase() === 'increase';
}

export function isExportMovement(
  log: any,
  _orderStatusMap?: Record<string, string>,
): boolean {
  const t = String(log?.type || '').toLowerCase().trim();
  const isOut =
    t === 'out' ||
    t === 'export' ||
    t === 'po_cancel' ||
    t === 'po_export' ||
    (t === 'audit' && String(log?.diffType || '').toLowerCase() === 'decrease');
  if (!isOut) return false;

  return true;
}

export function calculateProductInventoryStats(
  productIds: string[],
  inventoryLogs: any[],
  orders: any[],
): { import: number; export: number } {
  const orderStatusMap: Record<string, string> = {};
  for (const o of orders) {
    if (o?.id) orderStatusMap[o.id] = o.status;
  }

  const idSet = new Set(productIds);
  const logs = inventoryLogs.filter((l) => idSet.has(l?.productId));

  let totalImport = 0;
  let totalExport = 0;
  for (const l of logs) {
    const qty = Math.abs(Number(l?.qty ?? l?.change ?? 0) || 0);
    if (isImportMovement(l)) {
      totalImport += qty;
    } else if (isExportMovement(l, orderStatusMap)) {
      totalExport += qty;
    }
  }

  return {
    import: Math.round((totalImport + Number.EPSILON) * 1000) / 1000,
    export: Math.round((totalExport + Number.EPSILON) * 1000) / 1000,
  };
}

export { resolveInventoryStockProduct } from './inventoryReport';

export interface ManualMovementItem {
  product: {
    id: string;
    name: string;
    sku?: string;
    unit?: string;
    stock?: number;
    stockProductId?: string;
    originProductId?: string;
  };
  quantity: number;
}

export async function commitManualInventoryMovements(
  db: any,
  params: {
    type: 'import' | 'export';
    items: ManualMovementItem[];
    note: string;
    ownerId: string;
    userName: string;
    idempotencyKey?: string;
  },
): Promise<{ actionId: string }> {
  const scope = 'manual_inventory';
  const payloadSummary = {
    type: params.type,
    note: params.note || '',
    ownerId: params.ownerId,
    items: params.items.map((i) => ({
      productId: i.product?.stockProductId || i.product?.id,
      originProductId: i.product?.originProductId || i.product?.id,
      quantity: Number(i.quantity) || 0,
    })),
  };
  const action = beginOrReuseAction(scope, payloadSummary);
  const idempotencyKey = params.idempotencyKey || action.actionId;
  const referenceId = idempotencyKey;

  const batch = writeBatch(db, { idempotencyKey, pendingScope: scope });
  const actionLabel = params.type === 'import' ? 'Nhập kho' : 'Xuất kho';

  params.items.forEach((item, idx) => {
    const qty = Math.abs(Number(item.quantity) || 0);
    const stockProductId = item.product?.stockProductId || item.product?.id;
    if (!stockProductId || qty <= 0) return;

    const signedDelta = params.type === 'import' ? qty : -qty;
    const prodRef = doc(db, 'products', stockProductId);
    batch.update(prodRef, {
      stock: increment(signedDelta),
      updatedAt: action.fixedTimestamp,
    });

    const logId = getStableActionDocId(scope, action, `inv_log_${idx}`);
    const logRef = doc(db, 'inventory_logs', logId);
    batch.set(logRef, {
      productId: stockProductId,
      originProductId: item.product.originProductId || item.product.id,
      productName: item.product.name || '',
      sku: item.product.sku || '',
      unit: item.product.unit || '',
      qty,
      type: params.type,
      direction: params.type === 'import' ? 'in' : 'out',
      referenceType: 'manual',
      referenceId,
      referenceLineId: `${referenceId}:line:${idx}:${stockProductId}`,
      idempotencyKey,
      action: actionLabel,
      note: params.note || '',
      ownerId: params.ownerId,
      user: params.userName,
      createdAt: action.fixedTimestamp,
    });
  });

  try {
    await batch.commit();
    clearPendingAction(scope);
    return { actionId: idempotencyKey };
  } catch (err: any) {
    const classified = classifyBatchError(err);
    if (classified.shouldClearPending) {
      clearPendingAction(scope);
    }
    throw err;
  }
}

export async function commitProductUpdateWithAudit(
  db: any,
  params: {
    productId: string;
    stockProductId?: string;
    formData: Record<string, any>;
    oldStock: number;
    newStock: number;
    expectedUpdatedAt?: string;
    ownerId: string;
    userId: string;
    userName: string;
    idempotencyKey?: string;
  },
): Promise<void> {
  const scope = `product_edit:${params.productId}`;
  const stockDiff = Math.round(((params.newStock - params.oldStock) + Number.EPSILON) * 1000) / 1000;
  const action = beginOrReuseAction(scope, {
    productId: params.productId,
    stockProductId: params.stockProductId || params.productId,
    oldStock: params.oldStock,
    newStock: params.newStock,
    expectedUpdatedAt: params.expectedUpdatedAt || '',
    formData: params.formData,
  });
  const idempotencyKey = params.idempotencyKey || action.actionId;

  const batch = writeBatch(db, { idempotencyKey, pendingScope: scope });
  const prodRef = doc(db, 'products', params.productId);
  const stockProductId = params.stockProductId || params.productId;
  const isLinkedStock = stockProductId !== params.productId;

  // Never overwrite stock with stale UI snapshot; apply relative atomic increment with server precondition
  const { stock: _ignoredStock, ...restFormData } = params.formData;
  const updatePayload: Record<string, any> = {
    ...restFormData,
    updatedAt: action.fixedTimestamp,
    updatedBy: params.userId,
  };
  const stockPrecondition = stockDiff !== 0
    ? {
        precondition: {
          expectedStock: params.oldStock,
          ...(params.expectedUpdatedAt ? { expectedUpdatedAt: params.expectedUpdatedAt } : {}),
        },
      }
    : undefined;

  if (isLinkedStock) {
    batch.update(prodRef, updatePayload);
  } else {
    if (stockDiff !== 0) updatePayload.stock = increment(stockDiff);
    batch.update(prodRef, updatePayload, stockPrecondition);
  }

  if (stockDiff !== 0 && isLinkedStock) {
    batch.update(
      doc(db, 'products', stockProductId),
      { stock: increment(stockDiff), updatedAt: action.fixedTimestamp },
      stockPrecondition,
    );
  }

  if (stockDiff !== 0) {
    const logId = getStableActionDocId(scope, action, 'audit_inv_log');
    const logRef = doc(db, 'inventory_logs', logId);
    batch.set(logRef, {
      productId: stockProductId,
      ...(isLinkedStock ? { originProductId: params.productId, targetProductId: params.productId } : {}),
      type: 'audit',
      diffType: stockDiff > 0 ? 'increase' : 'decrease',
      direction: stockDiff > 0 ? 'in' : 'out',
      referenceType: 'product_edit',
      referenceId: idempotencyKey,
      referenceLineId: `${idempotencyKey}:line:0:${params.productId}`,
      idempotencyKey,
      productName: params.formData.name || '',
      sku: params.formData.sku || '',
      unit: params.formData.unit || '',
      qty: Math.abs(stockDiff),
      note: `Chỉnh sửa thủ công: ${params.oldStock} -> ${params.newStock}`,
      ownerId: params.ownerId,
      user: params.userName,
      createdAt: action.fixedTimestamp,
    });
  }

  const auditId = getStableActionDocId(scope, action, 'audit_log');
  const auditTrailRef = doc(db, 'audit_logs', auditId);
  batch.set(auditTrailRef, {
    action: 'Cập nhật sản phẩm',
    user: params.userName,
    userId: params.userId,
    ownerId: params.ownerId,
    details: `Đã cập nhật sản phẩm: ${params.formData.name || ''}${stockDiff !== 0 ? ` (Điều chỉnh kho: ${stockDiff})` : ''}`,
    createdAt: action.fixedTimestamp,
  });

  try {
    await batch.commit();
    clearPendingAction(scope);
  } catch (err: any) {
    const classified = classifyBatchError(err);
    if (classified.shouldClearPending) {
      clearPendingAction(scope);
    }
    throw err;
  }
}

export interface RollbackTarget {
  productId: string;
  productName: string;
  qty: number;
  originProductId?: string;
  fromActualLog: boolean;
}

export function buildOrderReturnMovement(params: {
  productId: string;
  originProductId?: string;
  qty: number;
  orderId: string;
  ownerId: string;
  actionId: string;
  referenceLineId: string;
  customerName: string;
  productName: string;
  userName: string;
  createdAt: string;
  note: string;
}): Record<string, any> {
  return {
    ownerId: params.ownerId,
    productId: params.productId,
    originProductId: params.originProductId || params.productId,
    orderId: params.orderId,
    referenceType: 'order',
    referenceId: params.orderId,
    referenceLineId: params.referenceLineId,
    idempotencyKey: params.actionId,
    customerName: params.customerName,
    productName: params.productName,
    type: 'order_cancel',
    direction: 'in',
    qty: Math.abs(Number(params.qty) || 0),
    note: params.note,
    user: params.userName,
    createdAt: params.createdAt,
  };
}

export async function commitProductCreationWithOpening(
  db: any,
  params: {
    productId?: string;
    productData: Record<string, any>;
    stockProductId?: string;
    openingQty: number;
    ownerId: string;
    userId: string;
    userName: string;
    generateSku?: boolean;
  },
): Promise<string> {
  const qty = Number(params.openingQty);
  if (!Number.isFinite(qty) || qty < 0) throw new Error('Tồn đầu phải là số không âm hợp lệ.');
  const scope = `product_create:${params.ownerId}`;
  const action = beginOrReuseAction(scope, {
    ownerId: params.ownerId,
    productData: params.productData,
    generateSku: params.generateSku === true,
    stockProductId: params.stockProductId || '',
    openingQty: qty,
  });
  const productId = saveActionGeneratedId(
    scope,
    action,
    'product_id',
    action.generatedIds.product_id || params.productId || doc(collection(db, 'products')).id,
  );
  const idempotencyKey = action.actionId;
  const batch = writeBatch(db, { idempotencyKey, pendingScope: scope });
  const stockProductId = params.stockProductId || productId;
  const linked = stockProductId !== productId;
  const { stock: _ignoredStock, ...restProductData } = params.productData;
  if (params.generateSku) {
    restProductData.sku = `SP${productId.replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase()}`;
  }

  batch.set(doc(db, 'products', productId), {
    ...restProductData,
    stock: linked ? 0 : qty,
    linkedProductId: params.productData.linkedProductId || '',
    ownerId: params.ownerId,
    createdAt: action.fixedTimestamp,
    updatedAt: action.fixedTimestamp,
  });

  if (linked && qty > 0) {
    batch.update(doc(db, 'products', stockProductId), {
      stock: increment(qty),
      updatedAt: action.fixedTimestamp,
    });
  }

  if (!linked || qty > 0) {
    const logId = getStableActionDocId(scope, action, 'opening_inventory_log');
    batch.set(doc(db, 'inventory_logs', logId), {
      productId: stockProductId,
      ...(linked ? { originProductId: productId, targetProductId: productId } : {}),
      type: linked ? 'import' : 'init',
      direction: 'in',
      referenceType: linked ? 'product_create' : 'init',
      referenceId: productId,
      referenceLineId: `${idempotencyKey}:line:0:${stockProductId}`,
      idempotencyKey,
      productName: params.productData.name || '',
      sku: params.productData.sku || '',
      unit: params.productData.unit || '',
      qty,
      note: linked ? 'Nhập tồn đầu vào kho liên kết' : 'Khởi tạo số dư đầu kỳ',
      ownerId: params.ownerId,
      user: params.userName,
      createdAt: action.fixedTimestamp,
    });
  }

  const auditId = getStableActionDocId(scope, action, 'audit_log');
  batch.set(doc(db, 'audit_logs', auditId), {
    action: 'Thêm sản phẩm mới',
    user: params.userName,
    userId: params.userId,
    ownerId: params.ownerId,
    details: `Đã thêm sản phẩm: ${params.productData.name || ''}${linked ? ' (Liên kết kho)' : ''}`,
    createdAt: action.fixedTimestamp,
  });

  try {
    await batch.commit();
    clearPendingAction(scope);
    return productId;
  } catch (error: any) {
    const classified = classifyBatchError(error);
    if (classified.shouldClearPending) clearPendingAction(scope);
    throw error;
  }
}

export function resolveOrderRollbackTargets(
  order: any,
  actualOutLogs: any[],
): RollbackTarget[] {
  const netByProduct = new Map<string, RollbackTarget>();
  let hasOutHistory = false;
  for (const log of actualOutLogs || []) {
    const type = String(log?.type || '').trim().toLowerCase();
    const productId = String(log?.productId || '');
    const qty = Math.abs(Number(log?.qty || log?.change || 0));
    if (!productId || qty <= 0) continue;

    if (type === 'out') {
      hasOutHistory = true;
    }
    if (type === 'out' || type === 'order_cancel' || type === 'return') {
      const current = netByProduct.get(productId) || {
        productId,
        productName: String(log.productName || 'Sản phẩm'),
        qty: 0,
        originProductId: log.originProductId ? String(log.originProductId) : undefined,
        fromActualLog: true,
      };
      current.qty += type === 'out' ? qty : -qty;
      netByProduct.set(productId, current);
    }
  }

  if (hasOutHistory) {
    return Array.from(netByProduct.values())
      .filter((target) => target.qty > 0)
      .map((target) => ({ ...target, qty: Math.max(0, target.qty) }));
  }

  // Fallback only if no historical 'out' logs exist for this order
  const items = (order?.products || order?.items || []) as any[];
  return items
    .filter((item) => item?.productId && Number(item?.qty || 0) > 0)
    .map((item) => ({
      productId: String(item.productId),
      productName: String(item.name || 'Sản phẩm'),
      qty: Math.abs(Number(item.qty) || 0),
      fromActualLog: false,
    }));
}
