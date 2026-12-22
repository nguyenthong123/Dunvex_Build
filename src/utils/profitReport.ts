import { shouldExcludeFromProfit } from './profitUtils';
import { getTxDateString } from './orderFilter';

export interface ProfitReportDay {
  date: string;
  orderCount: number;
  revenue: number;
  cost: number;
  profit: number;
}

export interface ProfitReportSummary {
  orderCount: number;
  revenue: number;
  cost: number;
  profit: number;
  excludedAmount: number;
  excludedLines: number;
  missingCostLines: number;
  days: ProfitReportDay[];
}

/**
 * Báo cáo lợi nhuận theo kỳ từ đơn chốt.
 * - Doanh thu: tổng totalAmount đơn chốt trong kỳ (khớp thẻ Doanh thu danh sách đơn).
 * - Giá vốn/lợi nhuận: chỉ dòng không bị loại bởi excludeProfit/keyword ứng tiền;
 *   giá vốn dòng = buyPrice trên đơn, thiếu thì priceImport sản phẩm hiện tại.
 * - Lợi nhuận trừ giảm giá đơn (discountValue) như Home đang tính.
 */
export function buildProfitReport(
  orders: any[],
  products: any[],
  fromDate: string,
  toDate: string
): ProfitReportSummary {
  const productById = new Map<string, any>();
  for (const p of products || []) {
    if (p?.id) productById.set(String(p.id), p);
  }

  const summary: ProfitReportSummary = {
    orderCount: 0,
    revenue: 0,
    cost: 0,
    profit: 0,
    excludedAmount: 0,
    excludedLines: 0,
    missingCostLines: 0,
    days: [],
  };
  const byDay = new Map<string, ProfitReportDay>();

  for (const order of orders || []) {
    if ((order?.status || '').trim() !== 'Đơn chốt') continue;
    const date = getTxDateString(order);
    if (!date) continue;
    if (fromDate && date < fromDate) continue;
    if (toDate && date > toDate) continue;

    const revenue = Number(order.totalAmount ?? order.finalTotal) || 0;
    let cost = 0;
    let profit = 0;

    for (const item of order.items || []) {
      const prod = productById.get(String(item?.productId || item?.id || ''));
      const qty = Number(item?.qty ?? item?.quantity) || 0;
      const price = Number(item?.price) || 0;
      if (shouldExcludeFromProfit(item?.name || prod?.name || '', item?.excludeProfit || prod?.excludeProfit)) {
        summary.excludedAmount += price * qty;
        summary.excludedLines += 1;
        continue;
      }
      const buyPrice = (Number(item?.buyPrice) || 0) > 0
        ? Number(item.buyPrice)
        : (Number(prod?.priceImport) || 0);
      if (buyPrice <= 0) summary.missingCostLines += 1;
      cost += buyPrice * qty;
      profit += (price - buyPrice) * qty;
    }
    profit -= Number(order.discountValue) || 0;

    summary.orderCount += 1;
    summary.revenue += revenue;
    summary.cost += cost;
    summary.profit += profit;

    const day = byDay.get(date) || { date, orderCount: 0, revenue: 0, cost: 0, profit: 0 };
    day.orderCount += 1;
    day.revenue += revenue;
    day.cost += cost;
    day.profit += profit;
    byDay.set(date, day);
  }

  summary.days = [...byDay.values()].sort((a, b) => b.date.localeCompare(a.date));
  return summary;
}
