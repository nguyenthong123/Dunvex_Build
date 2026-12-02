import { useCallback, useEffect, useState } from 'react';
import { loadInventoryPeriodReport } from '../services/inventoryReportService';
import type { InventoryPeriodReport } from '../services/inventoryReport';

function localDateValue(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function dateRangeToIso(fromDate: string, toDate: string): { from: string; to: string } {
  const [fromYear, fromMonth, fromDay] = fromDate.split('-').map(Number);
  const [toYear, toMonth, toDay] = toDate.split('-').map(Number);
  const from = new Date(fromYear, fromMonth - 1, fromDay);
  const to = new Date(toYear, toMonth - 1, toDay + 1);
  if (
    !Number.isFinite(from.getTime()) ||
    !Number.isFinite(to.getTime()) ||
    fromDate.length !== 10 ||
    toDate.length !== 10 ||
    from >= to
  ) {
    throw new Error('Vui lòng chọn kỳ báo cáo hợp lệ.');
  }
  return { from: from.toISOString(), to: to.toISOString() };
}

export function useInventoryPeriodReport(ownerId: string, enabled: boolean) {
  const now = new Date();
  const [fromDate, setFromDate] = useState(() => localDateValue(new Date(now.getFullYear(), now.getMonth(), 1)));
  const [toDate, setToDate] = useState(() => localDateValue(now));
  const [report, setReport] = useState<InventoryPeriodReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);

  const refresh = useCallback(() => setRefreshVersion((value) => value + 1), []);

  useEffect(() => {
    if (!enabled || !ownerId) {
      setReport(null);
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);
    setError(null);
    try {
      const { from, to } = dateRangeToIso(fromDate, toDate);
      loadInventoryPeriodReport(ownerId, from, to).then((value) => {
        if (!active) return;
        setReport(value);
        setLoading(false);
      }).catch((cause) => {
        if (!active) return;
        setError(cause instanceof Error ? cause : new Error(String(cause)));
        setReport(null);
        setLoading(false);
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
      setReport(null);
      setLoading(false);
    }

    return () => {
      active = false;
    };
  }, [ownerId, enabled, fromDate, toDate, refreshVersion]);

  useEffect(() => {
    const handleChange = (event: Event) => {
      const collection = (event as CustomEvent).detail?.collection;
      if (collection === 'products' || collection === 'inventory_logs') refresh();
    };
    window.addEventListener('collection_changed', handleChange);
    return () => window.removeEventListener('collection_changed', handleChange);
  }, [refresh]);

  return { fromDate, toDate, setFromDate, setToDate, report, loading, error, refresh };
}
