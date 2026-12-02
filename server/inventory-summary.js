function movementDelta(log) {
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

function toTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value?.seconds === 'number') return value.seconds * 1000;
  return null;
}

function round(value) {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

function isOpeningMarkerForProduct(log, productId) {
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

export function calculateInventorySummary(products, logs, from, to) {
  const logsByProduct = new Map();
  for (const log of logs || []) {
    if (!log?.productId) continue;
    const id = String(log.productId);
    const group = logsByProduct.get(id) || [];
    group.push(log);
    logsByProduct.set(id, group);
  }

  return (products || []).map((product) => {
    const movements = logsByProduct.get(String(product.id)) || [];
    let opening = 0;
    let imported = 0;
    let exported = 0;
    let adjustments = 0;
    let hasOpeningHistory = false;
    let hasInitInPeriod = false;
    let hasUnplacedMovement = false;

    for (const log of movements) {
      const timestamp = toTimestamp(log.createdAt);
      const movement = movementDelta(log);
      if (!movement) continue;
      if (timestamp === null) {
        hasUnplacedMovement = true;
        continue;
      }
      if (timestamp < from) {
        opening += movement.delta;
        if (isOpeningMarkerForProduct(log, String(product.id))) hasOpeningHistory = true;
      } else if (timestamp < to) {
        if (isOpeningMarkerForProduct(log, String(product.id))) hasInitInPeriod = true;
        if (movement.bucket === 'imported') imported += movement.delta;
        else if (movement.bucket === 'exported') exported += Math.abs(movement.delta);
        else adjustments += movement.delta;
      }
    }

    const createdAt = toTimestamp(product.createdAt);
    if (!hasOpeningHistory && createdAt !== null) {
      if (createdAt >= to) hasOpeningHistory = true;
      else if (createdAt >= from && hasInitInPeriod) hasOpeningHistory = true;
    }
    const openingKnown = hasOpeningHistory && !hasUnplacedMovement;
    opening = round(opening);
    imported = round(imported);
    exported = round(exported);
    adjustments = round(adjustments);
    return {
      productId: String(product.id),
      opening: openingKnown ? opening : null,
      imported: openingKnown ? imported : null,
      exported: openingKnown ? exported : null,
      adjustments: openingKnown ? adjustments : null,
      closing: openingKnown ? round(opening + imported - exported + adjustments) : null,
      currentStock: round(Number(product.stock) || 0),
      hasOpeningHistory: openingKnown,
    };
  });
}
