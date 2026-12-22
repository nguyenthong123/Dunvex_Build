import { describe, it, expect } from 'vitest';
import { buildProfitReport } from '../profitReport';

const products = [
  { id: 'p1', name: 'Tấm thạch cao', priceImport: 80000 },
  { id: 'p2', name: 'Thợ ứng tiền', priceImport: 0, excludeProfit: true },
];

const orders = [
  {
    id: 'o1', status: 'Đơn chốt', orderDate: '2026-12-10', totalAmount: 1150000, discountValue: 50000,
    items: [
      { id: 'p1', name: 'Tấm thạch cao', qty: 10, price: 100000, buyPrice: 80000 },
      { id: 'p2', name: 'Thợ ứng tiền', qty: 1, price: 200000 },
    ],
  },
  {
    id: 'o2', status: 'Đơn chốt', orderDate: '2026-12-11', totalAmount: 120000, discountValue: 0,
    items: [{ id: 'p1', name: 'Tấm thạch cao', qty: 1, price: 120000 }],
  },
  {
    id: 'o3', status: 'Đơn nháp', orderDate: '2026-12-11', totalAmount: 999000,
    items: [{ id: 'p1', name: 'Tấm thạch cao', qty: 9, price: 111000, buyPrice: 80000 }],
  },
  {
    id: 'o4', status: 'Đơn chốt', orderDate: '2026-11-30', totalAmount: 500000,
    items: [{ id: 'p1', name: 'Tấm thạch cao', qty: 5, price: 100000, buyPrice: 80000 }],
  },
];

describe('buildProfitReport', () => {
  it('chỉ đơn chốt trong kỳ, loại excludeProfit, trừ giảm giá, giá vốn fallback priceImport', () => {
    const r = buildProfitReport(orders, products, '2026-12-01', '2026-12-31');
    expect(r.orderCount).toBe(2);
    expect(r.revenue).toBe(1270000);
    expect(r.cost).toBe(880000);
    expect(r.profit).toBe(190000);
    expect(r.excludedAmount).toBe(200000);
    expect(r.excludedLines).toBe(1);
    expect(r.missingCostLines).toBe(0);
    expect(r.days.map(d => d.date)).toEqual(['2026-12-11', '2026-12-10']);
    expect(r.days[1].profit).toBe(150000);
  });

  it('đếm dòng thiếu giá vốn thay vì lặng lẽ coi lợi nhuận đủ', () => {
    const r = buildProfitReport(
      [{ id: 'x', status: 'Đơn chốt', orderDate: '2026-12-01', totalAmount: 100000, items: [{ id: 'zz', name: 'Hàng lạ', qty: 2, price: 50000 }] }],
      products, '', ''
    );
    expect(r.missingCostLines).toBe(1);
    expect(r.cost).toBe(0);
  });
});
