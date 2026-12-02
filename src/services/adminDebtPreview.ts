import { reconcileDebts } from '../reconciliation/debtReconcile';
import type { CustomerDebtReconcileRow, DebtReconcileReport } from '../reconciliation/types';

export interface AdminDebtPreviewResult {
  readOnly: true;
  applyLocked: true;
  lockReason: string;
  report: DebtReconcileReport;
  discrepancies: CustomerDebtReconcileRow[];
}

/**
 * Read-only 3-layer debt preview for AdminSettings.
 * Does NOT write to customers, debts, orders, or payments.
 * Handles: payment, payment_reversal, deleted/trashed orders, advance credit (<0), and walk-in guests.
 */
export function buildAdminDebtPreview(params: {
  ownerId: string;
  customers: any[];
  orders: any[];
  payments: any[];
  debts: any[];
  trash?: any[];
}): AdminDebtPreviewResult {
  const trashedOrderIds = new Set<string>();
  (params.trash || []).forEach((t) => {
    const col = String(t?.collection || t?.originalCollection || '').toLowerCase();
    if (col === 'orders') {
      const tid = String(t?.originalId || t?.docId || t?.data?.id || t?.id || '').trim();
      if (tid) trashedOrderIds.add(tid);
    }
  });

  const activeOrders = (params.orders || []).filter(
    (o) => !o?.deletedAt && !trashedOrderIds.has(String(o?.id || '')),
  );

  const report = reconcileDebts({
    ownerId: params.ownerId,
    customers: params.customers || [],
    orders: activeOrders,
    payments: params.payments || [],
    debts: params.debts || [],
  });

  return {
    readOnly: true,
    applyLocked: true,
    lockReason:
      'Chức năng ghi đè công nợ toàn hệ thống đang tạm khóa vì quy tắc ứng trước, khách vãng lai và số liệu lịch sử chưa được xác minh trên dữ liệu thật.',
    report,
    discrepancies: report.customers.filter((c) => c.status !== 'matched'),
  };
}
