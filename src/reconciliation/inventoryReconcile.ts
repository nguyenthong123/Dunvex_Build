import type {
  ExportDataset,
  InventoryReconcileReport,
  NormalizedMovement,
  OrderMovementIssue,
  ProductInventoryReconcileRow,
  SkuGroupSummaryRow,
} from './types';

function roundQty(value: number): number {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

function toIsoString(ts: any): string {
  if (!ts) return '';
  if (typeof ts === 'string') return ts;
  if (typeof ts === 'number') return new Date(ts).toISOString();
  if (typeof ts?.seconds === 'number') return new Date(ts.seconds * 1000).toISOString();
  if (typeof ts?.toDate === 'function') return ts.toDate().toISOString();
  return '';
}

function normalizeSku(sku: string | undefined): string {
  return String(sku || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .trim();
}

function normalizeUnit(unit: string | undefined): string {
  return String(unit || '').trim().toLowerCase();
}

export function classifyMovementDirection(log: any): 'in' | 'out' | 'unknown' {
  const t = String(log?.type || '').toLowerCase().trim();
  if (t === 'init' || t === 'import' || t === 'in' || t === 'return' || t === 'order_cancel' || t === 'po_import') {
    return 'in';
  }
  if (t === 'out' || t === 'export' || t === 'po_cancel' || t === 'po_export') {
    return 'out';
  }
  if (t === 'audit') {
    const diffType = String(log?.diffType || '').toLowerCase().trim();
    if (diffType === 'increase') return 'in';
    if (diffType === 'decrease') return 'out';
  }
  return 'unknown';
}

export function normalizeMovements(logs: any[]): NormalizedMovement[] {
  const seenIds = new Set<string>();
  const seenStableKeys = new Set<string>();
  const seenLegacyKeys = new Set<string>();

  return (logs || []).map((log, index) => {
    const id = String(log?.id || `log_${index}`);
    const type = String(log?.type || '').trim() || 'unknown';
    const direction = classifyMovementDirection(log);
    const rawQty = Number(log?.qty ?? log?.change ?? 0);
    const qty = Number.isFinite(rawQty) ? rawQty : 0;

    let referenceType: NormalizedMovement['referenceType'] = 'unknown';
    let referenceId = String(log?.referenceId || '').trim();

    if (log?.orderId) {
      referenceType = log?.referenceType === 'purchase_order' ? 'purchase_order' : 'order';
      referenceId = String(log.orderId);
    } else if (log?.poId) {
      referenceType = 'purchase_order';
      referenceId = String(log.poId);
    } else if (log?.referenceType) {
      referenceType = log.referenceType;
    } else if (type === 'init') {
      referenceType = 'init';
    } else if (type === 'audit') {
      referenceType = 'product_edit';
    } else if (type === 'import' || type === 'export') {
      referenceType = 'manual';
    }

    const productId = String(log?.productId || '');
    const referenceLineId = log?.referenceLineId ? String(log.referenceLineId).trim() : '';
    const idempotencyKey = log?.idempotencyKey ? String(log.idempotencyKey).trim() : '';

    let isDuplicate = false;
    let isSuspectedDuplicate = false;

    if (log?.id && seenIds.has(id)) {
      isDuplicate = true;
    }
    if (log?.id) {
      seenIds.add(id);
    }

    if (idempotencyKey || referenceLineId) {
      const stableKey = `${referenceType}:${referenceId}:${referenceLineId || idempotencyKey}:${productId}:${type}`;
      if (seenStableKeys.has(stableKey)) {
        isDuplicate = true;
      }
      seenStableKeys.add(stableKey);
    } else if (referenceId) {
      // Historical data without referenceLineId / idempotencyKey:
      // Do NOT assert hard duplicate because one order can have two lines with the same productId.
      const legacyKey = `${referenceType}:${referenceId}:${productId}:${type}`;
      if (seenLegacyKeys.has(legacyKey)) {
        isSuspectedDuplicate = true;
      }
      seenLegacyKeys.add(legacyKey);
    }

    return {
      id,
      ownerId: String(log?.ownerId || ''),
      productId,
      originProductId: log?.originProductId ? String(log.originProductId) : undefined,
      unit: log?.unit ? String(log.unit).trim() : undefined,
      referenceLineId: referenceLineId || undefined,
      idempotencyKey: idempotencyKey || undefined,
      type,
      direction,
      qty,
      referenceType,
      referenceId,
      createdAt: toIsoString(log?.createdAt),
      createdBy: String(log?.user || log?.createdBy || ''),
      isDuplicate,
      isSuspectedDuplicate,
      raw: log,
    };
  });
}

export function reconcileInventory(dataset: ExportDataset): InventoryReconcileReport {
  const products = (dataset.products || []).filter((p) => !p?.deletedAt);
  const allProductsById = new Map<string, any>();
  (dataset.products || []).forEach((p) => {
    if (p?.id) allProductsById.set(String(p.id), p);
  });

  const orders = dataset.orders || [];
  const ordersById = new Map<string, any>();
  const trashedOrderIds = new Set<string>();
  orders.forEach((o) => {
    if (o?.id) {
      ordersById.set(String(o.id), o);
      if (o?.deletedAt) trashedOrderIds.add(String(o.id));
    }
  });
  (dataset.trash || []).forEach((t) => {
    const col = String(t?.collection || t?.originalCollection || '').toLowerCase();
    if (col === 'orders') {
      const tid = String(t?.originalId || t?.docId || t?.data?.id || t?.id || '').trim();
      if (tid) trashedOrderIds.add(tid);
    }
  });

  const movements = normalizeMovements(dataset.inventory_logs || []);
  const duplicateMovements = movements.filter((m) => m.isDuplicate);
  const suspectedDuplicateMovements = movements.filter((m) => m.isSuspectedDuplicate);
  const orderIssues: OrderMovementIssue[] = [];

  for (const dup of duplicateMovements) {
    orderIssues.push({
      issueType: 'duplicate_movement',
      orderId: dup.referenceType === 'order' ? dup.referenceId : undefined,
      movementId: dup.id,
      productId: dup.productId,
      actualQty: dup.qty,
      details: `Trùng movement theo khóa ổn định (${dup.referenceType}, ${dup.referenceId}, ${dup.referenceLineId || dup.idempotencyKey || dup.id}, ${dup.productId}, ${dup.type})`,
    });
  }

  for (const sus of suspectedDuplicateMovements) {
    orderIssues.push({
      issueType: 'suspected_duplicate_movement',
      orderId: sus.referenceType === 'order' ? sus.referenceId : undefined,
      movementId: sus.id,
      productId: sus.productId,
      actualQty: sus.qty,
      details: `Nghi vấn trùng movement (thiếu referenceLineId/idempotencyKey) tại (${sus.referenceType}, ${sus.referenceId}, ${sus.productId}, ${sus.type})`,
    });
  }

  for (const m of movements) {
    if (m.qty < 0) {
      orderIssues.push({
        issueType: 'negative_qty',
        orderId: m.referenceType === 'order' ? m.referenceId : undefined,
        movementId: m.id,
        productId: m.productId,
        actualQty: m.qty,
        details: `Movement ${m.id} có số lượng âm (${m.qty})`,
      });
    }
    if (!m.productId || !allProductsById.has(m.productId)) {
      orderIssues.push({
        issueType: 'missing_product',
        orderId: m.referenceType === 'order' ? m.referenceId : undefined,
        movementId: m.id,
        productId: m.productId || '(empty)',
        actualQty: m.qty,
        details: `Movement ${m.id} tham chiếu productId "${m.productId}" không tồn tại`,
      });
    } else {
      const prod = allProductsById.get(m.productId);
      if (prod?.deletedAt) {
        orderIssues.push({
          issueType: 'missing_product',
          orderId: m.referenceType === 'order' ? m.referenceId : undefined,
          movementId: m.id,
          productId: m.productId,
          actualQty: m.qty,
          details: `Movement ${m.id} tham chiếu sản phẩm đã bị xóa "${m.productId}"`,
        });
      }
      if (m.unit && prod?.unit && normalizeUnit(m.unit) !== normalizeUnit(prod.unit)) {
        orderIssues.push({
          issueType: 'unit_mismatch',
          orderId: m.referenceType === 'order' ? m.referenceId : undefined,
          movementId: m.id,
          productId: m.productId,
          actualQty: m.qty,
          details: `Movement ${m.id} có đơn vị "${m.unit}" khác với sản phẩm "${prod.unit}"`,
        });
      }
    }

    if (m.referenceType === 'order' && m.referenceId) {
      const ord = ordersById.get(m.referenceId);
      const isTrashed = trashedOrderIds.has(m.referenceId);
      if (!ord && !isTrashed) {
        orderIssues.push({
          issueType: 'orphan_movement',
          orderId: m.referenceId,
          movementId: m.id,
          productId: m.productId,
          actualQty: m.qty,
          details: `Movement ${m.id} tham chiếu đơn "${m.referenceId}" không tồn tại (orphan)`,
        });
      } else if (ord && !isTrashed && m.type === 'out' && ord.status !== 'Đơn chốt') {
        orderIssues.push({
          issueType: 'extra_movement',
          orderId: m.referenceId,
          orderStatus: ord.status,
          movementId: m.id,
          productId: m.productId,
          actualQty: m.qty,
          details: `Đơn "${m.referenceId}" có trạng thái "${ord.status}" (không phải Đơn chốt) nhưng vẫn có movement xuất`,
        });
      }
    }
  }

  // Reconcile closed orders vs 'out' movements
  const outMovementsByOrder = new Map<string, NormalizedMovement[]>();
  for (const m of movements) {
    if (m.referenceType === 'order' && m.referenceId && m.type === 'out') {
      const arr = outMovementsByOrder.get(m.referenceId) || [];
      arr.push(m);
      outMovementsByOrder.set(m.referenceId, arr);
    }
  }

  for (const order of orders) {
    if (order?.deletedAt || trashedOrderIds.has(String(order?.id || ''))) continue;
    if (order?.status !== 'Đơn chốt') continue;
    const orderId = String(order.id);
    const items = (order.items || order.products || []) as any[];
    const expectedTotalQty = roundQty(
      items.reduce((sum, item) => sum + (Number(item?.qty) || 0), 0),
    );
    const actualMoves = outMovementsByOrder.get(orderId) || [];
    const actualTotalQty = roundQty(actualMoves.reduce((sum, m) => sum + Math.abs(m.qty), 0));

    if (expectedTotalQty > 0 && actualMoves.length === 0) {
      orderIssues.push({
        issueType: 'missing_movement',
        orderId,
        orderStatus: order.status,
        expectedQty: expectedTotalQty,
        actualQty: 0,
        details: `Đơn chốt "${orderId}" cần xuất ${expectedTotalQty} nhưng thiếu hoàn toàn inventory_logs (type: out)`,
      });
    } else if (Math.abs(expectedTotalQty - actualTotalQty) > 0.001) {
      orderIssues.push({
        issueType: 'qty_mismatch',
        orderId,
        orderStatus: order.status,
        expectedQty: expectedTotalQty,
        actualQty: actualTotalQty,
        details: `Đơn chốt "${orderId}" tổng dòng đơn (${expectedTotalQty}) != tổng movement xuất (${actualTotalQty})`,
      });
    }
  }

  // Per-product reconciliation
  const movementsByProduct = new Map<string, NormalizedMovement[]>();
  for (const m of movements) {
    if (!m.productId) continue;
    const arr = movementsByProduct.get(m.productId) || [];
    arr.push(m);
    movementsByProduct.set(m.productId, arr);
  }

  const productRows: ProductInventoryReconcileRow[] = products.map((p) => {
    const productId = String(p.id);
    const prodMoves = movementsByProduct.get(productId) || [];
    const recordedStock = roundQty(Number(p.stock) || 0);

    let openingQty = 0;
    let importQty = 0;
    let returnOrCancelQty = 0;
    let auditIncreaseQty = 0;
    let salesOutQty = 0;
    let manualOutQty = 0;
    let auditDecreaseQty = 0;
    let hasOpeningHistory = false;
    const reasons: string[] = [];

    for (const m of prodMoves) {
      const q = Math.abs(m.qty);
      const t = m.type.toLowerCase();
      if (t === 'init') {
        hasOpeningHistory = true;
        openingQty += q;
      } else if (t === 'import' || t === 'po_import') {
        importQty += q;
      } else if (t === 'in' || t === 'return' || t === 'order_cancel') {
        returnOrCancelQty += q;
      } else if (t === 'audit' && m.direction === 'in') {
        auditIncreaseQty += q;
      } else if (t === 'out') {
        // Only count sales out if order is absent (historical) or status is 'Đơn chốt'
        if (m.referenceId && ordersById.has(m.referenceId)) {
          if (ordersById.get(m.referenceId)?.status === 'Đơn chốt') {
            salesOutQty += q;
          } else {
            reasons.push(`Movement xuất ${m.id} thuộc đơn không phải 'Đơn chốt'`);
          }
        } else {
          salesOutQty += q;
        }
      } else if (t === 'export' || t === 'po_cancel' || t === 'po_export') {
        manualOutQty += q;
      } else if (t === 'audit' && m.direction === 'out') {
        auditDecreaseQty += q;
      } else {
        reasons.push(`Loại movement chưa chuẩn hóa: "${m.type}" (${m.id})`);
      }
    }

    const computedStock = roundQty(
      openingQty +
        importQty +
        returnOrCancelQty +
        auditIncreaseQty -
        salesOutQty -
        manualOutQty -
        auditDecreaseQty,
    );
    const variance = roundQty(recordedStock - computedStock);

    let status: ProductInventoryReconcileRow['status'] = 'matched';
    if (Math.abs(variance) > 0.001) {
      if (!hasOpeningHistory && (prodMoves.length === 0 || recordedStock !== 0)) {
        status = 'insufficient_evidence';
        reasons.push(
          'Không đủ bằng chứng: thiếu bản ghi tồn đầu kỳ (init) hoặc lịch sử movement không đầy đủ; đề xuất kiểm kê thực tế để chốt số dư.',
        );
      } else {
        status = 'discrepancy';
        reasons.push(`Lệch tồn: products.stock (${recordedStock}) != tính từ movement (${computedStock})`);
      }
    }

    return {
      productId,
      ownerId: String(p.ownerId || ''),
      sku: String(p.sku || ''),
      name: String(p.name || ''),
      unit: String(p.unit || ''),
      recordedStock,
      openingQty: roundQty(openingQty),
      importQty: roundQty(importQty),
      returnOrCancelQty: roundQty(returnOrCancelQty),
      auditIncreaseQty: roundQty(auditIncreaseQty),
      salesOutQty: roundQty(salesOutQty),
      manualOutQty: roundQty(manualOutQty),
      auditDecreaseQty: roundQty(auditDecreaseQty),
      computedStock,
      variance,
      movementCount: prodMoves.length,
      hasOpeningHistory,
      status,
      reasons,
    };
  });

  // SKU group summary (strictly checking unit compatibility!)
  const skuMap = new Map<string, ProductInventoryReconcileRow[]>();
  for (const row of productRows) {
    const nSku = normalizeSku(row.sku);
    if (!nSku) continue;
    const arr = skuMap.get(nSku) || [];
    arr.push(row);
    skuMap.set(nSku, arr);
  }

  const skuGroups: SkuGroupSummaryRow[] = [];
  for (const [nSku, rows] of skuMap.entries()) {
    if (rows.length <= 1) continue;
    const unitsFound = Array.from(new Set(rows.map((r) => normalizeUnit(r.unit)).filter(Boolean)));
    const unitConflict = unitsFound.length > 1;
    const totalRecordedStock = roundQty(rows.reduce((s, r) => s + r.recordedStock, 0));
    const allHaveEvidence = rows.every((r) => r.status !== 'insufficient_evidence');

    if (unitConflict) {
      skuGroups.push({
        normalizedSku: nSku,
        unit: unitsFound.join(' / '),
        unitConflict: true,
        unitsFound,
        productIds: rows.map((r) => r.productId),
        totalRecordedStock: 0,
        totalComputedStock: null,
        totalVariance: null,
        note: `Không cộng gộp nhóm SKU "${nSku}" vì khác đơn vị tính (${unitsFound.join(', ')}).`,
      });
    } else {
      const totalComputedStock = allHaveEvidence
        ? roundQty(rows.reduce((s, r) => s + r.computedStock, 0))
        : null;
      const totalVariance =
        totalComputedStock !== null ? roundQty(totalRecordedStock - totalComputedStock) : null;
      skuGroups.push({
        normalizedSku: nSku,
        unit: rows[0]?.unit || '',
        unitConflict: false,
        unitsFound,
        productIds: rows.map((r) => r.productId),
        totalRecordedStock,
        totalComputedStock,
        totalVariance,
        note: allHaveEvidence
          ? 'Cùng đơn vị tính, đủ bằng chứng đối chiếu nhóm SKU.'
          : 'Có sản phẩm trong nhóm thiếu bằng chứng lịch sử.',
      });
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    readOnly: true,
    summary: {
      totalProducts: productRows.length,
      matchedCount: productRows.filter((r) => r.status === 'matched').length,
      discrepancyCount: productRows.filter((r) => r.status === 'discrepancy').length,
      insufficientEvidenceCount: productRows.filter((r) => r.status === 'insufficient_evidence').length,
      orderIssueCount: orderIssues.length,
      duplicateMovementCount: duplicateMovements.length,
    },
    products: productRows,
    skuGroups,
    orderIssues,
    duplicateMovements,
  };
}
