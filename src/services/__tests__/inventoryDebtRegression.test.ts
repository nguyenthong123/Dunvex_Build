import { describe, expect, it, vi, beforeEach } from 'vitest';

const batchOps: Array<{ type: string; path: string; data?: any; options?: any; batchOptions?: any }> = [];
let shouldFailCommit = false;

vi.mock('../firebase', () => {
  const doc = (_db: any, col: string, id?: string) => ({
    id: id || `auto_${col}_${batchOps.length + 1}`,
    path: `${col}/${id || `auto_${col}_${batchOps.length + 1}`}`,
  });
  const collection = (_db: any, col: string) => ({ path: col });
  const increment = (val: number) => ({ __inc: val });
  const serverTimestamp = () => 'SERVER_TS';
  const writeBatch = (_db?: any, batchOptions?: any) => {
    const ops: Array<{ type: string; path: string; data?: any; options?: any; batchOptions?: any }> = [];
    return {
      set: (ref: any, data: any) => ops.push({ type: 'set', path: ref.path, data, batchOptions }),
      update: (ref: any, data: any, options?: any) => ops.push({ type: 'update', path: ref.path, data, options, batchOptions }),
      delete: (ref: any) => ops.push({ type: 'delete', path: ref.path, batchOptions }),
      commit: async () => {
        if (shouldFailCommit) {
          throw new Error('Simulated API timeout/failure');
        }
        batchOps.push(...ops);
      },
    };
  };
  return {
    db: {},
    doc,
    collection,
    increment,
    serverTimestamp,
    writeBatch,
  };
});

import {
  calculateProductInventoryStats,
  buildOrderReturnMovement,
  commitProductCreationWithOpening,
  commitManualInventoryMovements,
  commitProductUpdateWithAudit,
  resolveOrderRollbackTargets,
} from '../inventoryMovementService';
import { calculateInventoryPeriodReport, resolveInventoryStockProduct } from '../inventoryReport';
import { reconcileDebts } from '../../reconciliation/debtReconcile';
import { reconcileInventory } from '../../reconciliation/inventoryReconcile';

describe('Inventory Regression Suite (Cases 1-8)', () => {
  beforeEach(() => {
    batchOps.length = 0;
    shouldFailCommit = false;
  });

  it('Case 2 & 3: resolves FIFO / linked-SKU order rollback from actual inventory_logs instead of order.items', () => {
    const order = {
      id: 'ord-fifo-1',
      status: 'Đơn chốt',
      items: [{ productId: 'prod-virtual-sku', name: 'Thép hộp A', qty: 10 }],
    };
    const actualOutLogs = [
      { id: 'log1', type: 'out', orderId: 'ord-fifo-1', productId: 'prod-lot-1', originProductId: 'prod-virtual-sku', productName: 'Thép hộp A (Lô 1)', qty: 6 },
      { id: 'log2', type: 'out', orderId: 'ord-fifo-1', productId: 'prod-lot-2', originProductId: 'prod-virtual-sku', productName: 'Thép hộp A (Lô 2)', qty: 4 },
      // An existing unrelated 'order_cancel' or 'in' log must NOT be rolled back as 'out'
      { id: 'log3', type: 'in', orderId: 'ord-fifo-1', productId: 'prod-lot-1', qty: 99 },
    ];

    const targets = resolveOrderRollbackTargets(order, actualOutLogs);
    expect(targets).toHaveLength(2);
    expect(targets[0]).toMatchObject({ productId: 'prod-lot-1', qty: 6, fromActualLog: true });
    expect(targets[1]).toMatchObject({ productId: 'prod-lot-2', qty: 4, fromActualLog: true });
  });

  it('deleting an edited or non-closed order reverses only exports not already compensated', () => {
    const order = { id: 'ord-edited', status: 'Mới', items: [{ productId: 'stale-product', qty: 99 }] };
    const logs = [
      { type: 'out', productId: 'stock-product', qty: 3 },
      { type: 'order_cancel', productId: 'stock-product', qty: 3 },
      { type: 'out', productId: 'stock-product', qty: 1.25 },
    ];

    expect(resolveOrderRollbackTargets(order, logs)).toMatchObject([
      { productId: 'stock-product', qty: 1.25, fromActualLog: true },
    ]);
  });

  it('Case 6 & 7: manual movements and product edit use atomic increment (no stale snapshot overwrite) and handle decimal units', async () => {
    await commitManualInventoryMovements({} as any, {
      type: 'import',
      items: [{ product: { id: 'p-dec', name: 'Tôn cuộn', unit: 'mét', stock: 10 }, quantity: 2.35 }],
      note: 'Nhập lẻ',
      ownerId: 'o1',
      userName: 'Admin',
    });

    const prodUpdate = batchOps.find((op) => op.type === 'update' && op.path === 'products/p-dec');
    expect(prodUpdate?.data.stock).toEqual({ __inc: 2.35 });

    batchOps.length = 0;
    await commitProductUpdateWithAudit({} as any, {
      productId: 'p-dec',
      formData: { name: 'Tôn cuộn', stock: 15, unit: 'mét' },
      oldStock: 10,
      newStock: 15,
      expectedUpdatedAt: '2026-11-18T00:00:00.000Z',
      ownerId: 'o1',
      userId: 'u1',
      userName: 'Admin',
      idempotencyKey: 'edit-p-dec-1',
    });

    const editUpdate = batchOps.find((op) => op.type === 'update' && op.path === 'products/p-dec');
    // Must use __inc: 5 with expectedStock/expectedUpdatedAt precondition and idempotencyKey
    expect(editUpdate?.data.stock).toEqual({ __inc: 5 });
    expect(editUpdate?.options?.precondition).toEqual({
      expectedStock: 10,
      expectedUpdatedAt: '2026-11-18T00:00:00.000Z',
    });
    expect(editUpdate?.batchOptions).toMatchObject({
      idempotencyKey: 'edit-p-dec-1',
      pendingScope: 'product_edit:p-dec',
    });

    // Stats calculator recognizes init, import, order_cancel, po_cancel, out, export, audit
    const stats = calculateProductInventoryStats(
      ['p-dec'],
      [
        { productId: 'p-dec', type: 'init', qty: 10 },
        { productId: 'p-dec', type: 'import', qty: 2.35 },
        { productId: 'p-dec', type: 'out', orderId: 'o1', qty: 1.5 },
        { productId: 'p-dec', type: 'order_cancel', orderId: 'o1', qty: 1.5 },
        { productId: 'p-dec', type: 'po_cancel', qty: 0.35 },
      ],
      [{ id: 'o1', status: 'Đơn chốt' }],
    );
    expect(stats.import).toBe(13.85);
    expect(stats.export).toBe(1.85);
  });

  it('Case 8: API timeout/error during batch commit rejects cleanly without recording partial ops', async () => {
    shouldFailCommit = true;
    await expect(
      commitManualInventoryMovements({} as any, {
        type: 'export',
        items: [{ product: { id: 'p1', name: 'SP1', stock: 5 }, quantity: 2 }],
        note: 'Test timeout',
        ownerId: 'o1',
        userName: 'Admin',
      }),
    ).rejects.toThrow('Simulated API timeout/failure');
    expect(batchOps).toHaveLength(0);
  });

  it('aggregates a full selected period beyond 200 logs without needing the 50-order list', () => {
    const from = '2026-01-01T00:00:00.000Z';
    const to = '2026-02-01T00:00:00.000Z';
    const logs = [
      { productId: 'p-full', type: 'init', qty: 20, createdAt: '2025-12-01T00:00:00.000Z' },
      ...Array.from({ length: 205 }, (_, index) => ({
        productId: 'p-full',
        type: 'import',
        qty: 0.1,
        createdAt: `2026-01-${String((index % 28) + 1).padStart(2, '0')}T01:00:00.000Z`,
      })),
      ...Array.from({ length: 51 }, (_, index) => ({
        productId: 'p-full',
        type: 'out',
        orderId: `not-loaded-order-${index}`,
        qty: 0.2,
        createdAt: `2026-01-${String((index % 28) + 1).padStart(2, '0')}T02:00:00.000Z`,
      })),
      { productId: 'p-full', type: 'audit', diffType: 'increase', qty: 0.5, createdAt: '2026-01-15T00:00:00.000Z' },
    ];

    const report = calculateInventoryPeriodReport(
      [{ id: 'p-full', sku: 'A-B', unit: 'm²', stock: 31 }],
      logs,
      from,
      to,
    );

    expect(logs.length).toBeGreaterThan(200);
    expect(report.rows[0]).toMatchObject({
      opening: 20,
      imported: 20.5,
      exported: 10.2,
      adjustments: 0.5,
      closing: 30.8,
      hasOpeningHistory: true,
    });
  });

  it('counts original exports and matching returns when an order is absent from the loaded order list', () => {
    const originalExport = { productId: 'p1', type: 'out', orderId: 'deleted-order', qty: 2.25 };
    const returnMovement = buildOrderReturnMovement({
      productId: 'p1',
      qty: 2.25,
      orderId: 'deleted-order',
      ownerId: 'owner-1',
      actionId: 'delete-action',
      referenceLineId: 'delete-action:return:original',
      customerName: 'Khách',
      productName: 'SP',
      userName: 'Admin',
      createdAt: '2026-01-01T00:00:00.000Z',
      note: 'Hoàn kho khi xóa',
    });
    const stats = calculateProductInventoryStats(
      ['p1'],
      [originalExport, returnMovement],
      [],
    );
    expect(originalExport.type).toBe('out');
    expect(returnMovement).toMatchObject({ type: 'order_cancel', direction: 'in', qty: 2.25 });
    expect(stats).toEqual({ import: 2.25, export: 2.25 });
  });

  it('keeps duplicate/accented SKUs separate by ID and resolves only explicit same-unit links', () => {
    const products = [
      { id: 'p-a', sku: 'AB-12', unit: 'm²', stock: 1.25 },
      { id: 'p-b', sku: 'AB12', unit: 'tấm', stock: 5 },
      { id: 'p-c', sku: 'Cà phê', unit: 'kg', stock: 2.5 },
      { id: 'p-d', sku: 'CA PHE', unit: 'kg', stock: 7 },
    ];
    const report = calculateInventoryPeriodReport(products, [], '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    expect(report.rows.map((row) => row.productId)).toEqual(['p-a', 'p-b', 'p-c', 'p-d']);
    expect(report.rows.map((row) => row.currentStock)).toEqual([1.25, 5, 2.5, 7]);
    expect(resolveInventoryStockProduct(products[0], products).id).toBe('p-a');
    expect(resolveInventoryStockProduct(products[1], products).id).toBe('p-b');
    expect(resolveInventoryStockProduct(
      { id: 'alias', linkedProductId: 'p-c', unit: 'kg' },
      [...products, { id: 'alias', linkedProductId: 'p-c', unit: 'kg' }],
    ).id).toBe('p-c');
    expect(() => resolveInventoryStockProduct(
      { id: 'alias', linkedProductId: 'p-b', unit: 'm²' },
      [...products, { id: 'alias', linkedProductId: 'p-b', unit: 'm²' }],
    )).toThrow(/đơn vị/);
  });

  it('updates a linked product stock source, not its alias, and ignores duplicate SKU stock', async () => {
    await commitProductUpdateWithAudit({} as any, {
      productId: 'alias',
      stockProductId: 'stock-source',
      formData: { name: 'Alias', sku: 'CAFÉ', unit: 'kg', stock: 12 },
      oldStock: 10,
      newStock: 12,
      ownerId: 'o1',
      userId: 'u1',
      userName: 'Admin',
    });

    expect(batchOps.filter((op) => op.type === 'update').map((op) => op.path)).toEqual([
      'products/alias',
      'products/stock-source',
    ]);
    expect(batchOps.find((op) => op.path === 'products/alias')?.data.stock).toBeUndefined();
    expect(batchOps.find((op) => op.path === 'products/stock-source')?.data.stock).toEqual({ __inc: 2 });
    expect(batchOps.find((op) => op.path.startsWith('inventory_logs/'))?.data)
      .toMatchObject({ productId: 'stock-source', originProductId: 'alias', qty: 2 });
  });

  it('does not use a linked alias import as the stock source opening marker', async () => {
    await commitProductCreationWithOpening({} as any, {
      productId: 'alias-opening',
      productData: { name: 'Alias', sku: 'CAFÉ', unit: 'kg', stock: 2, linkedProductId: 'stock-source' },
      stockProductId: 'stock-source',
      openingQty: 2,
      ownerId: 'owner-opening',
      userId: 'u1',
      userName: 'Admin',
    });

    const movement = batchOps.find((op) => op.path.startsWith('inventory_logs/'))?.data;
    expect(movement).toMatchObject({ productId: 'stock-source', originProductId: 'alias-opening', type: 'import' });
    expect(movement?.type).not.toBe('init');
    expect(calculateInventoryPeriodReport(
      [{ id: 'stock-source', createdAt: '2025-01-01T00:00:00Z', stock: 2 }],
      [{ ...movement, createdAt: '2026-01-10T00:00:00Z' }],
      '2026-01-01T00:00:00Z',
      '2026-02-01T00:00:00Z',
    ).rows[0]).toMatchObject({ opening: null, hasOpeningHistory: false });
  });

  it.each([0, 2])('does not use legacy alias init quantity %s as source opening history', (qty) => {
    const report = calculateInventoryPeriodReport(
      [{ id: 'stock-source', createdAt: '2025-01-01T00:00:00Z', stock: 100 }],
      [{
        productId: 'stock-source',
        originProductId: 'alias',
        targetProductId: 'alias',
        referenceId: 'alias',
        referenceType: 'init',
        type: 'init',
        qty,
        createdAt: '2026-02-10T00:00:00Z',
      }],
      '2026-02-01T00:00:00Z',
      '2026-03-01T00:00:00Z',
    );
    expect(report.rows[0]).toMatchObject({
      opening: null,
      imported: null,
      exported: null,
      adjustments: null,
      closing: null,
      hasOpeningHistory: false,
      currentStock: 100,
    });
  });

  it('accepts a source-owned init marker with explicit matching references', () => {
    const report = calculateInventoryPeriodReport(
      [{ id: 'source', createdAt: '2026-02-10T00:00:00Z', stock: 3 }],
      [{
        productId: 'source',
        originProductId: 'source',
        targetProductId: 'source',
        referenceId: 'source',
        referenceType: 'init',
        type: 'init',
        qty: 0,
        createdAt: '2026-02-10T00:00:00Z',
      }],
      '2026-02-01T00:00:00Z',
      '2026-03-01T00:00:00Z',
    );
    expect(report.rows[0]).toMatchObject({
      opening: 0,
      hasOpeningHistory: true,
    });
  });

  it('records a zero opening marker for a new standalone product', async () => {
    await commitProductCreationWithOpening({} as any, {
      productId: 'quick-added-zero-stock',
      productData: { name: 'Quick added', stock: 0 },
      openingQty: 0,
      generateSku: true,
      ownerId: 'owner-zero',
      userId: 'u1',
      userName: 'Admin',
    });
    expect(batchOps.find((op) => op.path.startsWith('inventory_logs/'))?.data)
      .toMatchObject({ productId: 'quick-added-zero-stock', type: 'init', qty: 0 });
    expect(batchOps.find((op) => op.path === 'products/quick-added-zero-stock')?.data.sku).toMatch(/^SP/);
  });

  it('preserves decimal quantities and negative closing stock without replacing missing opening history by zero', () => {
    const report = calculateInventoryPeriodReport(
      [
        { id: 'p-negative', createdAt: '2025-01-01T00:00:00.000Z', stock: -1.25 },
        { id: 'p-new', createdAt: '2026-01-02T00:00:00.000Z', stock: 1.5 },
      ],
      [
        { productId: 'p-negative', type: 'init', qty: 1, createdAt: '2025-01-02T00:00:00.000Z' },
        { productId: 'p-negative', type: 'out', qty: 2.25, createdAt: '2026-01-10T00:00:00.000Z' },
        { productId: 'p-new', type: 'init', qty: 0, createdAt: '2026-01-02T00:00:00.000Z' },
        { productId: 'p-new', type: 'import', qty: 1.5, createdAt: '2026-01-03T00:00:00.000Z' },
      ],
      '2026-01-01T00:00:00.000Z',
      '2026-02-01T00:00:00.000Z',
    );
    expect(report.rows[0]).toMatchObject({ opening: 1, exported: 2.25, closing: -1.25 });
    expect(report.rows[1]).toMatchObject({ opening: 0, imported: 1.5, closing: 1.5 });
  });

  it('creates product, opening stock and log atomically and reuses stable IDs after a failed attempt', async () => {
    const params = {
      productId: 'product-create-retry',
      productData: { name: 'Sản phẩm thử', sku: 'S-1', unit: 'kg', stock: 3 },
      openingQty: 3,
      ownerId: 'owner-create-retry',
      userId: 'user-1',
      userName: 'Admin',
    };

    shouldFailCommit = true;
    await expect(commitProductCreationWithOpening({} as any, params)).rejects.toThrow('Simulated API timeout/failure');
    expect(batchOps).toHaveLength(0);

    shouldFailCommit = false;
    await commitProductCreationWithOpening({} as any, params);
    const productOps = batchOps.filter((op) => op.path === 'products/product-create-retry');
    const movementOps = batchOps.filter((op) => op.path.startsWith('inventory_logs/'));
    expect(productOps).toHaveLength(1);
    expect(movementOps).toHaveLength(1);
    expect(productOps[0].data.stock).toBe(3);
    expect(movementOps[0].data).toMatchObject({ productId: 'product-create-retry', qty: 3, type: 'init' });
  });

  it('Case 1 & 7b: inventory reconciliation matches decimal movements with products.stock', () => {
    const report = reconcileInventory({
      products: [{ id: 'p1', ownerId: 'o1', sku: 'S1', name: 'SP1', unit: 'kg', stock: 12 }],
      orders: [{ id: 'o1', status: 'Đơn chốt', items: [{ productId: 'p1', qty: 1.5 }] }],
      inventory_logs: [
        { id: 'l1', ownerId: 'o1', productId: 'p1', type: 'init', qty: 10 },
        { id: 'l2', ownerId: 'o1', productId: 'p1', type: 'import', qty: 2.35 },
        { id: 'l3', ownerId: 'o1', productId: 'p1', type: 'out', orderId: 'o1', qty: 1.5 },
        { id: 'l4', ownerId: 'o1', productId: 'p1', type: 'order_cancel', orderId: 'o1', qty: 1.5 },
        { id: 'l5', ownerId: 'o1', productId: 'p1', type: 'po_cancel', qty: 0.35 },
      ],
    });
    expect(report.products[0].computedStock).toBe(12);
    expect(report.products[0].status).toBe('matched');
  });
});

describe('Debt Regression Suite (Cases 1-6)', () => {
  it('reconciles closed orders, partial/multiple payments, payment_reversal, order_cancel, advance credit, and idempotent re-runs', () => {
    const dataset = {
      customers: [
        { id: 'c1', ownerId: 'o1', name: 'Khách 1', debt: 200, totalDebt: 200, totalPaymentsAmount: 800 },
        { id: 'c2', ownerId: 'o1', name: 'Khách Ứng Trước', debt: -300, totalDebt: -300, totalPaymentsAmount: 1000 },
      ],
      orders: [
        { id: 'ord1', customerId: 'c1', status: 'Đơn chốt', totalAmount: 1000 },
        { id: 'ord_draft', customerId: 'c1', status: 'Đơn nháp', totalAmount: 500 },
        { id: 'ord2', customerId: 'c2', status: 'Đơn chốt', totalAmount: 700 },
      ],
      payments: [
        { id: 'p1', customerId: 'c1', amount: 500 },
        { id: 'p2', customerId: 'c1', amount: 300 },
        { id: 'p3', customerId: 'c2', amount: 1000 },
      ],
      debts: [
        { id: 'd1', customerId: 'c1', orderId: 'ord1', type: 'debt_increase', amount: 1000 },
        { id: 'd2', customerId: 'c1', paymentId: 'p1', type: 'payment', amount: 500 },
        { id: 'd3', customerId: 'c1', paymentId: 'p2', type: 'payment', amount: 400 },
        // Reduced p2 from 400 -> 300 via payment_reversal (+100)
        { id: 'd4', customerId: 'c1', paymentId: 'p2', type: 'payment_reversal', amount: 100 },
        { id: 'd5', customerId: 'c2', orderId: 'ord2', type: 'debt_increase', amount: 700 },
        { id: 'd6', customerId: 'c2', paymentId: 'p3', type: 'payment', amount: 1000 },
      ],
    };

    const run1 = reconcileDebts(dataset);
    const run2 = reconcileDebts(dataset);
    expect(run1.customers).toEqual(run2.customers);

    const c1 = run1.customers.find((c) => c.customerId === 'c1');
    expect(c1?.layerADebt).toBe(200);
    expect(c1?.layerBLedgerDebt).toBe(200);
    expect(c1?.layerCCustomerDebt).toBe(200);
    expect(c1?.status).toBe('matched');

    const c2 = run1.customers.find((c) => c.customerId === 'c2');
    expect(c2?.layerADebt).toBe(-300);
    expect(c2?.hasAdvanceCredit).toBe(true);
    expect(c2?.status).toBe('advance_credit');
  });
});
