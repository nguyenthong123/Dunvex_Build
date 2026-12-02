import { describe, expect, it } from 'vitest';
import { reconcileInventory } from '../inventoryReconcile';
import { reconcileDebts } from '../debtReconcile';
import { buildDatasetManifest, compareMigrationDatasets } from '../migrationCompare';
import {
  formatDebtReportCsv,
  formatInventoryReportCsv,
  formatMigrationReportCsv,
  formatReconciliationMarkdown,
} from '../reportFormatters';
import type { ExportDataset } from '../types';

describe('Read-only Inventory Reconciliation', () => {
  it('reconciles matched products, detects missing evidence, and isolates SKU unit conflicts', () => {
    const dataset: ExportDataset = {
      products: [
        { id: 'p1', ownerId: 'o1', sku: 'SKU-A', name: 'Thép A', unit: 'cây', stock: 8.5 },
        { id: 'p2', ownerId: 'o1', sku: 'SKU-A', name: 'Thép A (cuộn)', unit: 'kg', stock: 100 },
        { id: 'p3', ownerId: 'o1', sku: 'SKU-B', name: 'Xi măng', unit: 'bao', stock: 50 },
      ],
      orders: [
        {
          id: 'ord1',
          status: 'Đơn chốt',
          items: [{ productId: 'p1', qty: 1.5 }],
        },
      ],
      inventory_logs: [
        { id: 'l1', ownerId: 'o1', productId: 'p1', type: 'init', qty: 10 },
        { id: 'l2', ownerId: 'o1', productId: 'p1', type: 'out', orderId: 'ord1', qty: 1.5 },
        { id: 'l3', ownerId: 'o1', productId: 'p2', type: 'init', qty: 100 },
        // p3 has stock 50 but NO init/movement logs -> insufficient_evidence
      ],
    };

    const report = reconcileInventory(dataset);
    expect(report.readOnly).toBe(true);
    expect(report.summary.totalProducts).toBe(3);
    expect(report.summary.matchedCount).toBe(2);
    expect(report.summary.insufficientEvidenceCount).toBe(1);

    const p3 = report.products.find((p) => p.productId === 'p3');
    expect(p3?.status).toBe('insufficient_evidence');

    // SKU-A has 'cây' and 'kg' -> must NOT sum them together
    const skuGroup = report.skuGroups.find((g) => g.normalizedSku === 'SKUA');
    expect(skuGroup?.unitConflict).toBe(true);
    expect(skuGroup?.totalComputedStock).toBeNull();

    const csv = formatInventoryReportCsv(report);
    expect(csv).toContain('insufficient_evidence');
  });

  it('detects duplicate movements via stable key, suspected duplicates for legacy logs, trashed orders, and multi-line same product', () => {
    const dataset: ExportDataset = {
      products: [{ id: 'p1', ownerId: 'o1', sku: 'S1', name: 'SP1', unit: 'cái', stock: 10 }],
      orders: [
        { id: 'ord_missing', status: 'Đơn chốt', items: [{ productId: 'p1', qty: 2 }] },
        { id: 'ord_dup', status: 'Đơn chốt', items: [{ productId: 'p1', qty: 2 }] },
        { id: 'ord_two_lines', status: 'Đơn chốt', items: [{ productId: 'p1', qty: 1 }, { productId: 'p1', qty: 2 }] },
      ],
      trash: [
        { id: 'trash_1', collection: 'orders', originalId: 'ord_trashed' },
      ],
      inventory_logs: [
        { id: 'l1', ownerId: 'o1', productId: 'p1', type: 'init', qty: 15 },
        // Legacy logs without referenceLineId/idempotencyKey -> suspected_duplicate_movement (not hard duplicate)
        { id: 'l2', ownerId: 'o1', productId: 'p1', type: 'out', orderId: 'ord_dup', qty: 1 },
        { id: 'l3', ownerId: 'o1', productId: 'p1', type: 'out', orderId: 'ord_dup', qty: 1 },
        // Two lines same productId with distinct referenceLineId -> NOT duplicate
        { id: 'l_line1', ownerId: 'o1', productId: 'p1', type: 'out', orderId: 'ord_two_lines', referenceLineId: 'row-1', qty: 1 },
        { id: 'l_line2', ownerId: 'o1', productId: 'p1', type: 'out', orderId: 'ord_two_lines', referenceLineId: 'row-2', qty: 2 },
        // Trashed order movement -> NOT orphan_movement
        { id: 'l_trash', ownerId: 'o1', productId: 'p1', type: 'out', orderId: 'ord_trashed', referenceLineId: 'row-t', qty: 1 },
        { id: 'l4', ownerId: 'o1', productId: 'p_missing', type: 'out', orderId: 'ord_ghost', qty: -5 },
      ],
    };

    const report = reconcileInventory(dataset);
    expect(report.summary.duplicateMovementCount).toBe(0);
    const issueTypes = report.orderIssues.map((i) => i.issueType);
    expect(issueTypes).toContain('suspected_duplicate_movement');
    expect(issueTypes).toContain('missing_movement');
    expect(issueTypes).toContain('missing_product');
    expect(issueTypes).toContain('negative_qty');
    expect(issueTypes).toContain('orphan_movement');
    // ord_trashed must NOT appear as orphan_movement
    expect(report.orderIssues.some((i) => i.orderId === 'ord_trashed' && i.issueType === 'orphan_movement')).toBe(false);
  });

  it('allows multiple manual import vouchers and multi-line same product in one voucher without false duplicates', () => {
    const dataset: ExportDataset = {
      products: [{ id: 'p1', ownerId: 'o1', sku: 'S1', name: 'SP1', unit: 'cái', stock: 15 }],
      orders: [],
      inventory_logs: [
        { id: 'l0', ownerId: 'o1', productId: 'p1', type: 'init', qty: 5 },
        // Voucher 1: 2 lines for p1
        { id: 'l1', ownerId: 'o1', productId: 'p1', type: 'import', referenceType: 'manual', referenceId: 'manual_1', referenceLineId: 'manual_1:line:0:p1', qty: 3 },
        { id: 'l2', ownerId: 'o1', productId: 'p1', type: 'import', referenceType: 'manual', referenceId: 'manual_1', referenceLineId: 'manual_1:line:1:p1', qty: 2 },
        // Voucher 2: another manual import for p1
        { id: 'l3', ownerId: 'o1', productId: 'p1', type: 'import', referenceType: 'manual', referenceId: 'manual_2', referenceLineId: 'manual_2:line:0:p1', qty: 5 },
      ],
    };
    const report = reconcileInventory(dataset);
    expect(report.summary.duplicateMovementCount).toBe(0);
    expect(report.orderIssues).toHaveLength(0);
    expect(report.products[0].status).toBe('matched');
    expect(report.products[0].computedStock).toBe(15);
  });
});

describe('Read-only 3-Layer Debt Reconciliation', () => {
  it('compares orders-payments (A), debts ledger (B), and customer summary (C), and separates guests safely', () => {
    const dataset: ExportDataset = {
      customers: [
        { id: 'c1', ownerId: 'o1', name: 'Khách A', debt: 500, totalDebt: 500, totalPaymentsAmount: 500 },
        { id: 'c2', ownerId: 'o1', name: 'Khách B', debt: 0, totalDebt: 0, totalPaymentsAmount: 1000 },
        { id: 'c3', ownerId: 'o1', name: 'Khách C (lệch)', debt: 999, totalDebt: 999, totalPaymentsAmount: 0 },
      ],
      orders: [
        { id: 'o1', customerId: 'c1', status: 'Đơn chốt', totalAmount: 1000 },
        { id: 'o2', customerId: 'c2', status: 'Đơn chốt', totalAmount: 600 },
        { id: 'o3', customerId: 'c3', status: 'Đơn chốt', totalAmount: 500 },
        // Two walk-in guests with the same name but different phones
        { id: 'og1', customerName: 'Khách vãng lai', customerPhone: '0901111111', status: 'Đơn chốt', totalAmount: 200 },
        { id: 'og2', customerName: 'Khách vãng lai', customerPhone: '0902222222', status: 'Đơn chốt', totalAmount: 300 },
      ],
      payments: [
        { id: 'pay1', customerId: 'c1', amount: 500 },
        { id: 'pay2', customerId: 'c2', amount: 1000 }, // c2 has advance credit (-400)
      ],
      debts: [
        { id: 'd1', customerId: 'c1', orderId: 'o1', type: 'debt_increase', amount: 1000 },
        { id: 'd2', customerId: 'c1', paymentId: 'pay1', type: 'payment', amount: 500 },
        { id: 'd3', customerId: 'c2', orderId: 'o2', type: 'debt_increase', amount: 600 },
        { id: 'd4', customerId: 'c2', paymentId: 'pay2', type: 'payment', amount: 1000 },
        { id: 'd5', customerId: 'c3', orderId: 'o3', type: 'debt_increase', amount: 500 },
      ],
    };

    const report = reconcileDebts(dataset);
    expect(report.readOnly).toBe(true);
    expect(report.customers.find((c) => c.customerId === 'c1')?.status).toBe('matched');

    const c2 = report.customers.find((c) => c.customerId === 'c2');
    expect(c2?.layerADebt).toBe(-400);
    expect(c2?.hasAdvanceCredit).toBe(true);

    const c3 = report.customers.find((c) => c.customerId === 'c3');
    expect(c3?.status).toBe('discrepancy');
    expect(c3?.diffAvsC).toBe(-499);

    // Walk-in guests with same name must NOT be merged
    const guests = report.customers.filter((c) => c.isGuest);
    expect(guests).toHaveLength(2);
    expect(guests.map((g) => g.layerADebt).sort((a, b) => a - b)).toEqual([200, 300]);

    expect(formatDebtReportCsv(report)).toContain('c3');
  });

  it('handles multi-edit payment (increase, decrease, customer transfer) and flags unstable walk-in guest key', () => {
    const dataset: ExportDataset = {
      customers: [
        { id: 'c_old', ownerId: 'o1', name: 'Khách Cũ', debt: 1000, totalDebt: 1000, totalPaymentsAmount: 0 },
        { id: 'c_new', ownerId: 'o1', name: 'Khách Mới', debt: 400, totalDebt: 400, totalPaymentsAmount: 600 },
      ],
      orders: [
        { id: 'ord_old', customerId: 'c_old', status: 'Đơn chốt', totalAmount: 1000 },
        { id: 'ord_new', customerId: 'c_new', status: 'Đơn chốt', totalAmount: 1000 },
      ],
      payments: [
        // Originally created for c_old (500), edited to 800 (+300), reduced to 600 (-200), then transferred to c_new (600)
        { id: 'pay_multi', customerId: 'c_new', amount: 600 },
        // Walk-in guest payment without customerId, phone, or orderId -> INSUFFICIENT_GUEST_KEY
        { id: 'pay_guest_unstable', customerName: 'Anh Minh', amount: 250 },
      ],
      debts: [
        { id: 'd_o1', customerId: 'c_old', orderId: 'ord_old', type: 'debt_increase', amount: 1000 },
        { id: 'd_o2', customerId: 'c_new', orderId: 'ord_new', type: 'debt_increase', amount: 1000 },
        { id: 'd_p1', customerId: 'c_old', paymentId: 'pay_multi', type: 'payment', amount: 500 },
        { id: 'd_p2', customerId: 'c_old', paymentId: 'pay_multi', type: 'payment', amount: 300 },
        { id: 'd_p3', customerId: 'c_old', paymentId: 'pay_multi', type: 'payment_reversal', amount: 200 },
        { id: 'd_p4', customerId: 'c_old', paymentId: 'pay_multi', type: 'payment_reversal', amount: 600 },
        { id: 'd_p5', customerId: 'c_new', paymentId: 'pay_multi', type: 'payment', amount: 600 },
      ],
    };

    const report = reconcileDebts(dataset);
    expect(report.customers.find((c) => c.customerId === 'c_old')?.status).toBe('matched');
    expect(report.customers.find((c) => c.customerId === 'c_new')?.status).toBe('matched');
    expect(report.flags.some((f) => f.code === 'EXTRA_PAYMENT_LEDGER')).toBe(false);
    expect(report.flags.some((f) => f.code === 'INSUFFICIENT_GUEST_KEY' && f.recordId === 'pay_guest_unstable')).toBe(true);
  });
});

describe('Migration Before/After Comparison (5 mandatory cases)', () => {
  const baseDataset: ExportDataset = {
    schemaVersion: '1.0',
    orders: [
      {
        id: 'ord1',
        orderCode: 'DH001',
        customerId: 'c1',
        status: 'Đơn chốt',
        totalAmount: 150000,
        createdAt: { seconds: 1700000000, nanoseconds: 0 },
      },
    ],
    products: [{ id: 'p1', sku: 'SKU-1', name: 'Sản phẩm 1', unit: 'cái', stock: 10 }],
    customers: [{ id: 'c1', name: 'Nguyễn Văn A', phone: '0909123456', debt: 150000 }],
    payments: [],
    debts: [],
    inventory_logs: [],
  };

  it('Case 1 & 4: identical data with normalized timestamps, numeric strings, and key order matches SHA-256', () => {
    const reorderedTarget: ExportDataset = {
      schemaVersion: '1.0',
      orders: [
        {
          totalAmount: '150000',
          status: 'Đơn chốt',
          createdAt: new Date(1700000000 * 1000).toISOString(),
          customerId: 'c1',
          orderCode: 'DH001',
          id: 'ord1',
        },
      ],
      products: [{ stock: '10', unit: 'cái', name: 'Sản phẩm 1', sku: 'SKU-1', id: 'p1' }],
      customers: [{ debt: '150000', phone: '0909123456', name: 'Nguyễn Văn A', id: 'c1' }],
      payments: [],
      debts: [],
      inventory_logs: [],
    };

    const m1 = buildDatasetManifest(baseDataset);
    const m2 = buildDatasetManifest(reorderedTarget);
    expect(m1.collections.orders.sha256).toBe(m2.collections.orders.sha256);

    const cmp = compareMigrationDatasets(baseDataset, reorderedTarget);
    expect(cmp.summary.identical).toBe(true);
    expect(cmp.diffs).toHaveLength(0);
  });

  it('Case 4b: detects changes in money, qty, status, or reference', () => {
    const modifiedTarget: ExportDataset = {
      ...baseDataset,
      orders: [{ ...baseDataset.orders![0], totalAmount: 150500 }],
    };
    const cmp = compareMigrationDatasets(baseDataset, modifiedTarget);
    expect(cmp.summary.identical).toBe(false);
    expect(cmp.summary.payloadMismatches).toBe(1);
    expect(cmp.diffs[0].changedFields).toContain('totalAmount');
  });

  it('Case 2: detects missing at target, new at target, and duplicate IDs', () => {
    const targetWithErrors: ExportDataset = {
      ...baseDataset,
      orders: [
        { id: 'ord_extra', orderCode: 'DH999', status: 'Đơn chốt', totalAmount: 1000 },
      ],
      products: [
        { id: 'p1', sku: 'SKU-1', name: 'Sản phẩm 1', unit: 'cái', stock: 10 },
        { id: 'p1', sku: 'SKU-1', name: 'Sản phẩm 1', unit: 'cái', stock: 10 },
      ],
    };

    const cmp = compareMigrationDatasets(baseDataset, targetWithErrors);
    expect(cmp.summary.missingAtTarget).toBe(1);
    expect(cmp.summary.newAtTarget).toBe(1);
    expect(cmp.summary.duplicateIds).toBe(1);
    expect(formatMigrationReportCsv(cmp)).toContain('missing_at_target');
  });

  it('Case 3: flags suspected business duplicates with different IDs without auto-deleting', () => {
    const targetWithBizDup: ExportDataset = {
      ...baseDataset,
      orders: [
        ...baseDataset.orders!,
        { ...baseDataset.orders![0], id: 'ord1_copy' },
      ],
    };
    const cmp = compareMigrationDatasets(baseDataset, targetWithBizDup);
    expect(cmp.summary.suspectedBusinessDuplicates).toBe(1);
    expect(cmp.diffs.some((d) => d.diffType === 'suspected_business_duplicate')).toBe(true);
  });

  it('Case 5: supports crosswalk sourceId -> targetId and produces Markdown report', () => {
    const targetWithCrosswalk: ExportDataset = {
      ...baseDataset,
      orders: [{ ...baseDataset.orders![0], id: 'new_ord_1' }],
    };
    const cmp = compareMigrationDatasets(baseDataset, targetWithCrosswalk, {
      crosswalk: { ord1: 'new_ord_1' },
    });
    expect(cmp.summary.identical).toBe(true);
    expect(cmp.crosswalkCount).toBe(1);

    const md = formatReconciliationMarkdown({ migration: cmp });
    expect(md).toContain('KHỚP HOÀN TOÀN');
  });
});
