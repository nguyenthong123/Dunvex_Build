import { createHash } from 'node:crypto';
import * as db from '../db.js';
import dotenv from 'dotenv';
dotenv.config();

/**
 * Compute read-only customer debt discrepancies against the canonical formula:
 * canonicalDebt = sum(orders[status === 'Đơn chốt']) - sum(valid payments)
 * Preserves negative balances (advance credit) without clamping to 0.
 */
export function computeDebtDiscrepancies({ ownerId = null } = {}) {
  const customersSnap = (db.getAll('customers') || []).filter(
    (c) => !c?.deletedAt && (!ownerId || c.ownerId === ownerId),
  );
  const ordersSnap = (db.getAll('orders') || []).filter(
    (o) => !o?.deletedAt && o.status === 'Đơn chốt' && (!ownerId || o.ownerId === ownerId),
  );
  const paymentsSnap = (db.getAll('payments') || []).filter(
    (p) => !p?.deletedAt && (!ownerId || p.ownerId === ownerId),
  );

  const discrepancies = [];
  for (const c of customersSnap) {
    const customerOrders = ordersSnap.filter((o) => o.customerId === c.id);
    const customerPayments = paymentsSnap.filter((p) => p.customerId === c.id);

    const totalOrder = customerOrders.reduce(
      (sum, o) => sum + (Number(o.totalAmount ?? o.finalTotal ?? o.total ?? 0) || 0),
      0,
    );
    const totalPaid = customerPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const canonicalDebt = totalOrder - totalPaid;

    const currentDebt = Number(c.debt ?? 0);
    const currentTotalDebt = Number(c.totalDebt ?? 0);
    const currentOrdersAmt = Number(c.totalOrdersAmount ?? 0);
    const currentPaymentsAmt = Number(c.totalPaymentsAmount ?? 0);

    if (
      Math.abs(canonicalDebt - currentDebt) > 0.01 ||
      Math.abs(canonicalDebt - currentTotalDebt) > 0.01 ||
      Math.abs(totalOrder - currentOrdersAmt) > 0.01 ||
      Math.abs(totalPaid - currentPaymentsAmt) > 0.01
    ) {
      discrepancies.push({
        customerId: c.id,
        ownerId: c.ownerId || '',
        customerName: c.name || '',
        canonicalDebt,
        totalOrdersAmount: totalOrder,
        totalPaymentsAmount: totalPaid,
        hasAdvanceCredit: canonicalDebt < 0,
        recorded: {
          debt: currentDebt,
          totalDebt: currentTotalDebt,
          totalOrdersAmount: currentOrdersAmt,
          totalPaymentsAmount: currentPaymentsAmt,
        },
      });
    }
  }

  return discrepancies;
}

export function buildPreviewHash(discrepancies) {
  return createHash('sha256').update(JSON.stringify(discrepancies)).digest('hex');
}

export default async function handler(req, res) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const body = req.body || {};
    const ownerId = body.ownerId || req.query?.ownerId ? String(body.ownerId || req.query.ownerId).trim() : null;

    // Blocker 5: Cron apply is locked until real admin session auth + previewHash verification are wired.
    // A plain `approvedBy` string in request body is NEVER accepted as authorization.
    if (body.apply === true) {
      return res.status(403).json({
        error: 'APPLY_DISABLED',
        message: 'Chế độ apply của cron công nợ đang bị khóa; chỉ cho phép báo cáo preview chỉ đọc.',
      });
    }

    const discrepancies = computeDebtDiscrepancies({ ownerId });
    const previewHash = buildPreviewHash(discrepancies);
    return res.status(200).json({
      success: true,
      mode: 'report_only',
      dryRun: true,
      previewHash,
      discrepanciesCount: discrepancies.length,
      discrepancies,
    });
  } catch (e) {
    console.error('[Cron Debt Check] Error:', e);
    return res.status(500).json({ error: e.message });
  }
}
