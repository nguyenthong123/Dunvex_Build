import type { InventoryPeriodRow } from '../../services/inventoryReport';

interface InventoryPeriodReportPanelProps {
  products: any[];
  rows: Map<string, InventoryPeriodRow>;
  fromDate: string;
  toDate: string;
  setFromDate: (value: string) => void;
  setToDate: (value: string) => void;
  loading: boolean;
  error: Error | null;
}

function formatQuantity(value: number | null): string {
  return value === null
    ? 'Thiếu dữ liệu'
    : value.toLocaleString('vi-VN', { maximumFractionDigits: 3 });
}

export default function InventoryPeriodReportPanel({
  products,
  rows,
  fromDate,
  toDate,
  setFromDate,
  setToDate,
  loading,
  error,
}: InventoryPeriodReportPanelProps) {
  return (
    <section className="mb-5 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-slate-100 p-4 dark:border-slate-800">
        <div>
          <h2 className="text-sm font-black uppercase tracking-wide text-slate-900 dark:text-white">
            Báo cáo nhập–xuất–tồn theo kỳ
          </h2>
          <p className="mt-1 text-xs text-slate-500">
            Tồn cuối = tồn đầu + nhập − xuất + điều chỉnh; mỗi dòng theo productId và đơn vị riêng.
          </p>
          <p className="mt-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-300">
            Kỳ báo cáo: {fromDate || '—'} đến {toDate || '—'} (bao gồm cả hai ngày)
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <label className="flex items-center gap-2 font-semibold text-slate-500">
            Từ
            <input
              aria-label="Ngày bắt đầu kỳ báo cáo"
              type="date"
              value={fromDate}
              onChange={(event) => setFromDate(event.target.value)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            />
          </label>
          <label className="flex items-center gap-2 font-semibold text-slate-500">
            Đến
            <input
              aria-label="Ngày kết thúc kỳ báo cáo"
              type="date"
              value={toDate}
              onChange={(event) => setToDate(event.target.value)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            />
          </label>
        </div>
      </div>

      {error && (
        <div role="alert" className="p-4 text-sm font-semibold text-rose-700 dark:text-rose-300">
          Không tải được báo cáo tồn kho: {error.message}
        </div>
      )}
      {!error && loading && <p className="p-4 text-sm text-slate-500">Đang tổng hợp dữ liệu đầy đủ trong kỳ…</p>}
      {!error && !loading && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-left text-xs">
            <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500 dark:bg-slate-800/60">
              <tr>
                <th className="px-4 py-3">Sản phẩm / SKU</th>
                <th className="px-3 py-3 text-right">Tồn đầu</th>
                <th className="px-3 py-3 text-right">Nhập</th>
                <th className="px-3 py-3 text-right">Xuất</th>
                <th className="px-3 py-3 text-right">Điều chỉnh</th>
                <th className="px-4 py-3 text-right">Tồn cuối</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {products.map((product) => {
                const row = rows.get(String(product.id));
                return (
                  <tr key={product.id}>
                    <td className="px-4 py-3">
                      <div className="font-bold text-slate-800 dark:text-slate-100">{product.name || product.id}</div>
                      <div className="mt-0.5 font-mono text-[10px] text-slate-500">
                        {product.sku || product.id} · {product.unit || 'đơn vị chưa khai báo'}
                      </div>
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">{formatQuantity(row?.opening ?? null)}</td>
                    <td className="px-3 py-3 text-right tabular-nums">{formatQuantity(row?.imported ?? null)}</td>
                    <td className="px-3 py-3 text-right tabular-nums">{formatQuantity(row?.exported ?? null)}</td>
                    <td className="px-3 py-3 text-right tabular-nums">{formatQuantity(row?.adjustments ?? null)}</td>
                    <td className="px-4 py-3 text-right font-black tabular-nums">{formatQuantity(row?.closing ?? null)}</td>
                  </tr>
                );
              })}
              {products.length === 0 && (
                <tr><td colSpan={6} className="p-5 text-center text-slate-500">Không có sản phẩm trong danh sách hiện tại.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {!error && !loading && Array.from(rows.values()).some((row) => !row.hasOpeningHistory) && (
        <p className="border-t border-amber-200 bg-amber-50 px-4 py-3 text-xs font-semibold text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
          Một số sản phẩm thiếu log tồn đầu trước kỳ; tồn đầu và tồn cuối được đánh dấu “Thiếu dữ liệu”, không thay bằng 0.
        </p>
      )}
    </section>
  );
}
