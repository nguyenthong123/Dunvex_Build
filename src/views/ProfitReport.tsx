import { useMemo, useState } from 'react';
import { useOwner } from '../hooks/useOwner';
import { useOrders } from '../hooks/useOrders';
import { useProducts } from '../hooks/useProducts';
import { buildProfitReport } from '../utils/profitReport';
import { formatPrice } from '../utils/orderFilter';

const pad = (n: number) => String(n).padStart(2, '0');
const toYmd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const formatDay = (ymd: string) => {
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}/${y}`;
};

type Preset = 'today' | 'thisMonth' | 'lastMonth' | 'all' | 'custom';

const ProfitReport = () => {
  const owner = useOwner();
  const isAdmin = !owner.isEmployee || owner.role?.toLowerCase() === 'admin';

  const now = new Date();
  const [preset, setPreset] = useState<Preset>('thisMonth');
  const [fromDate, setFromDate] = useState(toYmd(new Date(now.getFullYear(), now.getMonth(), 1)));
  const [toDate, setToDate] = useState(toYmd(now));

  const { orders, loading: ordersLoading } = useOrders({
    ownerId: owner.ownerId,
    enabled: isAdmin && !owner.loading && !!owner.ownerId,
    maxResults: 9999,
  });
  const { products, loading: productsLoading } = useProducts({
    ownerId: owner.ownerId,
    enabled: isAdmin && !owner.loading && !!owner.ownerId,
  });

  const report = useMemo(
    () => buildProfitReport(orders as any[], products as any[], fromDate, toDate),
    [orders, products, fromDate, toDate]
  );

  const applyPreset = (p: Preset) => {
    setPreset(p);
    const d = new Date();
    if (p === 'today') {
      setFromDate(toYmd(d));
      setToDate(toYmd(d));
    } else if (p === 'thisMonth') {
      setFromDate(toYmd(new Date(d.getFullYear(), d.getMonth(), 1)));
      setToDate(toYmd(d));
    } else if (p === 'lastMonth') {
      setFromDate(toYmd(new Date(d.getFullYear(), d.getMonth() - 1, 1)));
      setToDate(toYmd(new Date(d.getFullYear(), d.getMonth(), 0)));
    } else if (p === 'all') {
      setFromDate('');
      setToDate('');
    }
  };

  if (owner.loading) {
    return <div className="p-10 text-center text-sm font-bold text-slate-500 dark:text-slate-400">Đang tải...</div>;
  }
  if (!isAdmin) {
    return (
      <div className="p-10 text-center">
        <p className="text-base font-black uppercase text-slate-700 dark:text-slate-200">Truy cập bị từ chối</p>
        <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">Báo cáo lợi nhuận chỉ dành cho quản trị viên.</p>
      </div>
    );
  }

  const loading = ordersLoading || productsLoading;
  const cards = [
    { label: 'Doanh thu đơn chốt', value: formatPrice(report.revenue) },
    { label: 'Giá vốn', value: formatPrice(report.cost) },
    { label: 'Lợi nhuận', value: formatPrice(report.profit) },
    { label: 'Số đơn chốt', value: String(report.orderCount) },
  ];
  const presets: { key: Preset; label: string }[] = [
    { key: 'today', label: 'Hôm nay' },
    { key: 'thisMonth', label: 'Tháng này' },
    { key: 'lastMonth', label: 'Tháng trước' },
    { key: 'all', label: 'Tất cả' },
  ];

  return (
    <div className="mx-auto w-full max-w-5xl p-4 sm:p-6">
      <h1 className="text-xl font-black text-slate-900 dark:text-white">Báo cáo lợi nhuận</h1>
      <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">Chỉ tính đơn chốt trong kỳ. Dòng ứng tiền/không tính lợi nhuận được loại khỏi giá vốn và lợi nhuận.</p>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {presets.map(p => (
          <button
            key={p.key}
            type="button"
            onClick={() => applyPreset(p.key)}
            className={preset === p.key
              ? 'rounded-full bg-[#1A237E] px-4 py-2 text-sm font-bold text-white'
              : 'rounded-full bg-white px-4 py-2 text-sm font-bold text-slate-600 ring-1 ring-slate-200 dark:bg-slate-900 dark:text-slate-300 dark:ring-slate-700'}
          >
            {p.label}
          </button>
        ))}
        <label className="ml-1 flex items-center gap-2 text-sm font-bold text-slate-600 dark:text-slate-300">
          Từ
          <input type="date" value={fromDate} onChange={e => { setPreset('custom'); setFromDate(e.target.value); }} className="rounded-lg bg-white px-2 py-2 ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700" />
        </label>
        <label className="flex items-center gap-2 text-sm font-bold text-slate-600 dark:text-slate-300">
          Đến
          <input type="date" value={toDate} onChange={e => { setPreset('custom'); setToDate(e.target.value); }} className="rounded-lg bg-white px-2 py-2 ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700" />
        </label>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cards.map(c => (
          <div key={c.label} className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-100 dark:bg-slate-900 dark:ring-slate-800">
            <p className="text-xs font-black uppercase tracking-wide text-slate-400">{c.label}</p>
            <p className="mt-1 break-words text-lg font-black text-slate-900 dark:text-white">{loading ? '...' : c.value}</p>
          </div>
        ))}
      </div>

      {(report.excludedLines > 0 || report.missingCostLines > 0) && (
        <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">
          {report.excludedLines > 0 && <>Đã loại {report.excludedLines} dòng không tính lợi nhuận ({formatPrice(report.excludedAmount)}). </>}
          {report.missingCostLines > 0 && <>Có {report.missingCostLines} dòng chưa có giá vốn, lợi nhuận các dòng này đang tính theo giá vốn 0.</>}
        </p>
      )}

      <div className="mt-4 overflow-x-auto rounded-2xl bg-white shadow-sm ring-1 ring-slate-100 dark:bg-slate-900 dark:ring-slate-800">
        <table className="w-full min-w-[560px] text-sm">
          <thead>
            <tr className="border-b border-slate-100 text-left text-xs uppercase tracking-wide text-slate-400 dark:border-slate-800">
              <th className="px-4 py-3 font-black">Ngày</th>
              <th className="px-4 py-3 text-right font-black">Số đơn</th>
              <th className="px-4 py-3 text-right font-black">Doanh thu</th>
              <th className="px-4 py-3 text-right font-black">Giá vốn</th>
              <th className="px-4 py-3 text-right font-black">Lợi nhuận</th>
            </tr>
          </thead>
          <tbody>
            {report.days.map(day => (
              <tr key={day.date} className="border-b border-slate-50 last:border-0 dark:border-slate-800/60">
                <td className="px-4 py-3 font-bold text-slate-700 dark:text-slate-200">{formatDay(day.date)}</td>
                <td className="px-4 py-3 text-right text-slate-600 dark:text-slate-300">{day.orderCount}</td>
                <td className="px-4 py-3 text-right text-slate-600 dark:text-slate-300">{formatPrice(day.revenue)}</td>
                <td className="px-4 py-3 text-right text-slate-600 dark:text-slate-300">{formatPrice(day.cost)}</td>
                <td className="px-4 py-3 text-right font-black text-slate-900 dark:text-white">{formatPrice(day.profit)}</td>
              </tr>
            ))}
            {report.days.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-8 text-center text-slate-400">{loading ? 'Đang tải dữ liệu...' : 'Không có đơn chốt trong kỳ này.'}</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export default ProfitReport;
