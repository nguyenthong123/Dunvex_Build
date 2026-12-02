export interface InventoryPeriodRow {
  productId: string;
  opening: number | null;
  imported: number | null;
  exported: number | null;
  adjustments: number | null;
  closing: number | null;
  currentStock: number;
  hasOpeningHistory: boolean;
}

export interface InventoryPeriodReport {
  from: string;
  to: string;
  rows: InventoryPeriodRow[];
}

function toTimestamp(value: any): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value?.seconds === 'number') return value.seconds * 1000;
  if (typeof value?.toDate === 'function') {
    const date = value.toDate();
    return date instanceof Date && Number.isFinite(date.getTime()) ? date.getTime() : null;
  }
  return null;
}

function roundQuantity(value: number): number {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

function movementDelta(log: any): { delta: number; bucket: 'imported' | 'exported' | 'adjustments' } | null {
  const type = String(log?.type || '').trim().toLowerCase();
  const rawQty = Number(log?.qty ?? log?.change);
  if (!Number.isFinite(rawQty)) return null;
  const qty = Math.abs(rawQty);

  if (['import', 'in', 'po_import'].includes(type)) return { delta: qty, bucket: 'imported' };
  if (['out', 'export', 'po_cancel', 'po_export'].includes(type)) return { delta: -qty, bucket: 'exported' };
  if (['init', 'return', 'order_cancel'].includes(type)) return { delta: qty, bucket: 'adjustments' };
  if (type === 'audit') {
    const diffType = String(log?.diffType || '').trim().toLowerCase();
    if (diffType === 'increase') return { delta: qty, bucket: 'adjustments' };
    if (diffType === 'decrease') return { delta: -qty, bucket: 'adjustments' };
  }
  return null;
}

function isOpeningMarkerForProduct(log: any, productId: string): boolean {
  if (String(log?.type || '').trim().toLowerCase() !== 'init') return false;
  const originProductId = log?.originProductId == null ? '' : String(log.originProductId);
  const targetProductId = log?.targetProductId == null ? '' : String(log.targetProductId);
  const referenceType = String(log?.referenceType || '').trim().toLowerCase();
  const referenceId = log?.referenceId == null ? '' : String(log.referenceId);
  return !(
    (originProductId && originProductId !== productId) ||
    (targetProductId && targetProductId !== productId) ||
    (referenceType === 'product_create' && referenceId && referenceId !== productId)
  );
}

export function calculateInventoryPeriodReport(
  products: any[],
  inventoryLogs: any[],
  from: string,
  to: string,
): InventoryPeriodReport {
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
    throw new Error('Khoảng thời gian báo cáo không hợp lệ.');
  }

  const logsByProduct = new Map<string, any[]>();
  for (const log of inventoryLogs || []) {
    if (!log?.productId) continue;
    const productId = String(log.productId);
    const list = logsByProduct.get(productId) || [];
    list.push(log);
    logsByProduct.set(productId, list);
  }

  const rows = (products || []).filter((product) => product?.id).map((product) => {
    const productId = String(product.id);
    const logs = logsByProduct.get(productId) || [];
    let opening = 0;
    let imported = 0;
    let exported = 0;
    let adjustments = 0;
    let hasOpeningHistory = false;
    let hasInitInPeriod = false;
    let hasUnplacedMovement = false;

    for (const log of logs) {
      const timestamp = toTimestamp(log.createdAt);
      const movement = movementDelta(log);
      if (!movement) continue;
      if (timestamp === null) {
        hasUnplacedMovement = true;
        continue;
      }

      if (timestamp < start) {
        opening += movement.delta;
        if (isOpeningMarkerForProduct(log, productId)) hasOpeningHistory = true;
      } else if (timestamp < end) {
        if (isOpeningMarkerForProduct(log, productId)) hasInitInPeriod = true;
        if (movement.bucket === 'imported') imported += movement.delta;
        else if (movement.bucket === 'exported') exported += Math.abs(movement.delta);
        else adjustments += movement.delta;
      }
    }

    const createdAt = toTimestamp(product.createdAt);
    if (!hasOpeningHistory && createdAt !== null) {
      if (createdAt >= end) hasOpeningHistory = true;
      else if (createdAt >= start && hasInitInPeriod) hasOpeningHistory = true;
    }
    const openingKnown = hasOpeningHistory && !hasUnplacedMovement;
    opening = roundQuantity(opening);
    imported = roundQuantity(imported);
    exported = roundQuantity(exported);
    adjustments = roundQuantity(adjustments);

    return {
      productId,
      opening: openingKnown ? opening : null,
      imported: openingKnown ? imported : null,
      exported: openingKnown ? exported : null,
      adjustments: openingKnown ? adjustments : null,
      closing: openingKnown
        ? roundQuantity(opening + imported - exported + adjustments)
        : null,
      currentStock: roundQuantity(Number(product.stock) || 0),
      hasOpeningHistory: openingKnown,
    };
  });

  return { from: new Date(start).toISOString(), to: new Date(end).toISOString(), rows };
}

function normalizeUnit(unit: unknown): string {
  return String(unit || '').normalize('NFC').trim().toLocaleLowerCase();
}

export function resolveInventoryStockProduct(product: any, products: any[]): any {
  if (!product?.id) throw new Error('Sản phẩm không hợp lệ: thiếu ID.');

  const productsById = new Map((products || []).map((item) => [String(item.id), item]));
  let stockProduct = product;
  const visited = new Set<string>();

  while (stockProduct?.linkedProductId) {
    const id = String(stockProduct.linkedProductId);
    if (visited.has(id)) throw new Error('Liên kết kho sản phẩm bị vòng lặp.');
    visited.add(id);

    const linked = productsById.get(id);
    if (!linked) throw new Error(`Không tìm thấy sản phẩm kho liên kết (${id}).`);
    if (normalizeUnit(stockProduct.unit) !== normalizeUnit(linked.unit)) {
      throw new Error(
        `Không thể dùng chung kho: đơn vị "${stockProduct.unit || '(trống)'}" khác "${linked.unit || '(trống)'}".`,
      );
    }
    stockProduct = linked;
  }

  return stockProduct;
}
