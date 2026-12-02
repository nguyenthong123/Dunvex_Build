import { describe, expect, it } from 'vitest';
import { calculateInventorySummary } from './inventory-summary.js';

describe('VPS inventory summary', () => {
  it('aggregates all period logs by product ID without requiring loaded order documents', () => {
    const logs = [
      { productId: 'p1', type: 'init', qty: 10, createdAt: '2025-12-01T00:00:00.000Z' },
      ...Array.from({ length: 205 }, (_, index) => ({
        productId: 'p1',
        type: 'import',
        qty: 0.1,
        createdAt: `2026-01-${String((index % 28) + 1).padStart(2, '0')}T01:00:00.000Z`,
      })),
      ...Array.from({ length: 51 }, (_, index) => ({
        productId: 'p1',
        type: 'out',
        orderId: `not-loaded-${index}`,
        qty: 0.2,
        createdAt: `2026-01-${String((index % 28) + 1).padStart(2, '0')}T02:00:00.000Z`,
      })),
    ];

    expect(logs.length).toBeGreaterThan(200);
    expect(calculateInventorySummary(
      [{ id: 'p1', stock: 20.3 }],
      logs,
      Date.parse('2026-01-01T00:00:00.000Z'),
      Date.parse('2026-02-01T00:00:00.000Z'),
    )[0]).toMatchObject({
      opening: 10,
      imported: 20.5,
      exported: 10.2,
      adjustments: 0,
      closing: 20.3,
      hasOpeningHistory: true,
    });
  });

  it('returns null totals rather than zeros when opening history is missing', () => {
    expect(calculateInventorySummary(
      [{ id: 'old-product', stock: 4 }],
      [],
      Date.parse('2026-01-01T00:00:00.000Z'),
      Date.parse('2026-02-01T00:00:00.000Z'),
    )[0]).toMatchObject({
      opening: null,
      imported: null,
      exported: null,
      adjustments: null,
      closing: null,
      hasOpeningHistory: false,
    });
  });

  it('does not treat a linked alias import as proof of the stock source opening balance', () => {
    expect(calculateInventorySummary(
      [{ id: 'stock-source', createdAt: '2025-01-01T00:00:00.000Z', stock: 12 }],
      [{
        productId: 'stock-source',
        originProductId: 'linked-alias',
        type: 'import',
        referenceType: 'product_create',
        qty: 2,
        createdAt: '2026-01-10T00:00:00.000Z',
      }],
      Date.parse('2026-01-01T00:00:00.000Z'),
      Date.parse('2026-02-01T00:00:00.000Z'),
    )[0]).toMatchObject({
      opening: null,
      imported: null,
      closing: null,
      hasOpeningHistory: false,
    });
  });

  it.each([0, 2])('does not treat a legacy linked-alias init marker (qty %s) as source history', (qty) => {
    expect(calculateInventorySummary(
      [{ id: 'stock-source', createdAt: '2025-01-01T00:00:00.000Z', stock: 100 }],
      [{
        productId: 'stock-source',
        originProductId: 'linked-alias',
        targetProductId: 'linked-alias',
        referenceId: 'linked-alias',
        referenceType: 'init',
        type: 'init',
        qty,
        createdAt: '2026-01-10T00:00:00.000Z',
      }],
      Date.parse('2026-02-01T00:00:00.000Z'),
      Date.parse('2026-03-01T00:00:00.000Z'),
    )[0]).toMatchObject({
      opening: null,
      imported: null,
      exported: null,
      adjustments: null,
      closing: null,
      hasOpeningHistory: false,
      currentStock: 100,
    });
  });

  it('recognizes a zero opening marker for a newly quick-added standalone product', () => {
    expect(calculateInventorySummary(
      [{ id: 'quick-added', createdAt: '2026-01-10T00:00:00.000Z', stock: 0 }],
      [{
        productId: 'quick-added',
        type: 'init',
        qty: 0,
        createdAt: '2026-01-10T00:00:00.000Z',
      }],
      Date.parse('2026-01-01T00:00:00.000Z'),
      Date.parse('2026-02-01T00:00:00.000Z'),
    )[0]).toMatchObject({
      opening: 0,
      imported: 0,
      closing: 0,
      hasOpeningHistory: true,
    });
  });
});
