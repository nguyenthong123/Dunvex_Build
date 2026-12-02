import type {
  CustomerDebtReconcileRow,
  DebtDiscrepancyFlag,
  DebtReconcileReport,
  ExportDataset,
} from './types';

function roundMoney(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function getOrderTotal(o: any): number {
  return Number(o?.totalAmount ?? o?.finalTotal ?? o?.total ?? 0) || 0;
}

function normalizePhone(phone: string | undefined): string {
  return String(phone || '').replace(/\D/g, '').trim();
}

function resolvePhoneKey(phone: string | undefined): string {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  if (raw.startsWith('ph_hmac_')) return raw;
  return normalizePhone(raw);
}

export function getSignedLedgerAmount(entry: any): number {
  const rawAmt = Number(entry?.amount || 0);
  const type = String(entry?.type || '').toLowerCase().trim();
  if (type === 'debt_increase') return rawAmt;
  if (type === 'payment' || type === 'order_cancel') return -rawAmt;
  if (type === 'payment_reversal') return rawAmt;
  if (type === 'adjustment') {
    return entry?.signedAmount !== undefined ? Number(entry.signedAmount) || 0 : rawAmt;
  }
  return 0;
}

export function resolveSafeCustomerKey(
  record: { customerId?: string; customerPhone?: string; customerName?: string; id?: string; orderId?: string },
  registeredIds: Set<string>,
  prefix: 'order' | 'payment' | 'debt',
): { key: string; isGuest: boolean; guestKey?: string; hasStableKey: boolean } {
  const cid = String(record.customerId || '').trim();
  if (cid && registeredIds.has(cid)) {
    return { key: cid, isGuest: false, hasStableKey: true };
  }
  const phone = resolvePhoneKey(record.customerPhone);
  if (phone) {
    const gk = `guest_phone:${phone}`;
    return { key: gk, isGuest: true, guestKey: gk, hasStableKey: true };
  }
  if (cid && cid.startsWith('guest_') && (record.orderId || prefix === 'order')) {
    const refId = record.orderId || record.id || prefix;
    const gk = `${cid}:${refId}`;
    return { key: gk, isGuest: true, guestKey: gk, hasStableKey: true };
  }
  if (prefix === 'order' && record.id) {
    const gk = `guest_order:${record.id}`;
    return { key: gk, isGuest: true, guestKey: gk, hasStableKey: true };
  }
  if (record.orderId) {
    const gk = `guest_order:${record.orderId}`;
    return { key: gk, isGuest: true, guestKey: gk, hasStableKey: true };
  }
  const gk = `guest_unstable_${prefix}:${record.id || 'unknown'}`;
  return { key: gk, isGuest: true, guestKey: gk, hasStableKey: false };
}

export function reconcileDebts(dataset: ExportDataset): DebtReconcileReport {
  const customers = (dataset.customers || []).filter((c) => !c?.deletedAt);
  const orders = (dataset.orders || []).filter((o) => !o?.deletedAt);
  const payments = (dataset.payments || []).filter((p) => !p?.deletedAt);
  const debts = dataset.debts || [];

  const registeredById = new Map<string, any>();
  const registeredIds = new Set<string>();
  customers.forEach((c) => {
    if (c?.id) {
      const id = String(c.id);
      registeredById.set(id, c);
      registeredIds.add(id);
    }
  });

  const ordersById = new Map<string, any>();
  orders.forEach((o) => {
    if (o?.id) ordersById.set(String(o.id), o);
  });

  const paymentsById = new Map<string, any>();
  payments.forEach((p) => {
    if (p?.id) paymentsById.set(String(p.id), p);
  });

  const allFlags: DebtDiscrepancyFlag[] = [];

  // Index entities
  interface Bucket {
    customerId: string;
    customerName: string;
    isGuest: boolean;
    guestKey?: string;
    ownerId: string;
    orders: any[];
    payments: any[];
    debts: any[];
  }
  const buckets = new Map<string, Bucket>();
  const ensureBucket = (
    key: string,
    name: string,
    isGuest: boolean,
    ownerId: string,
    guestKey?: string,
  ): Bucket => {
    let b = buckets.get(key);
    if (!b) {
      b = {
        customerId: key,
        customerName: name || 'Khách hàng',
        isGuest,
        guestKey,
        ownerId: ownerId || '',
        orders: [],
        payments: [],
        debts: [],
      };
      buckets.set(key, b);
    }
    return b;
  };

  customers.forEach((c) => {
    ensureBucket(String(c.id), c.name || '', false, c.ownerId || '');
  });

  orders.forEach((o) => {
    const resolved = resolveSafeCustomerKey(o, registeredIds, 'order');
    const b = ensureBucket(
      resolved.key,
      o.customerName || 'Khách vãng lai',
      resolved.isGuest,
      o.ownerId || '',
      resolved.guestKey,
    );
    b.orders.push(o);
  });

  payments.forEach((p) => {
    const resolved = resolveSafeCustomerKey(p, registeredIds, 'payment');
    const b = ensureBucket(
      resolved.key,
      p.customerName || 'Khách vãng lai',
      resolved.isGuest,
      p.ownerId || '',
      resolved.guestKey,
    );
    if (!resolved.hasStableKey) {
      allFlags.push({
        code: 'INSUFFICIENT_GUEST_KEY',
        customerId: resolved.key,
        recordId: String(p.id || ''),
        details: `Phiếu thu khách vãng lai "${p.id}" (${p.customerName || '?'}) thiếu khóa ổn định (customerId/SĐT/orderId), không thể đối chiếu gộp.`,
      });
    }
    b.payments.push(p);
  });

  debts.forEach((d) => {
    const resolved = resolveSafeCustomerKey(d, registeredIds, 'debt');
    const b = ensureBucket(
      resolved.key,
      d.customerName || 'Khách vãng lai',
      resolved.isGuest,
      d.ownerId || '',
      resolved.guestKey,
    );
    b.debts.push(d);
  });

  // Global ledger structural checks
  const debtsByPaymentId = new Map<string, any[]>();
  const debtsByOrderId = new Map<string, any[]>();
  for (const d of debts) {
    const cid = String(d?.customerId || 'unknown');
    if (Number(d?.amount) < 0) {
      allFlags.push({
        code: 'NEGATIVE_LEDGER_DELTA',
        customerId: cid,
        recordId: String(d.id || ''),
        details: `Bút toán debts "${d.id}" (${d.type}) có amount âm (${d.amount})`,
      });
    }
    if (!d?.orderId && !d?.paymentId) {
      allFlags.push({
        code: 'ORPHAN_LEDGER_ENTRY',
        customerId: cid,
        recordId: String(d.id || ''),
        details: `Bút toán debts "${d.id}" không tham chiếu orderId hoặc paymentId`,
      });
    }
    if (d?.paymentId) {
      const pid = String(d.paymentId);
      const arr = debtsByPaymentId.get(pid) || [];
      arr.push(d);
      debtsByPaymentId.set(pid, arr);
      if (!paymentsById.has(pid) && String(d.type) === 'payment') {
        allFlags.push({
          code: 'DELETED_PAYMENT_IN_LEDGER',
          customerId: cid,
          recordId: pid,
          details: `Phiếu thu "${pid}" không còn trong payments nhưng vẫn còn bút toán debts "${d.id}"`,
        });
      }
    }
    if (d?.orderId) {
      const oid = String(d.orderId);
      const arr = debtsByOrderId.get(oid) || [];
      arr.push(d);
      debtsByOrderId.set(oid, arr);
      const ord = ordersById.get(oid);
      if (ord && ord.status !== 'Đơn chốt' && String(d.type) === 'debt_increase') {
        allFlags.push({
          code: 'NON_CLOSED_ORDER_IN_LEDGER',
          customerId: cid,
          recordId: oid,
          details: `Đơn "${oid}" có trạng thái "${ord.status}" (không phải Đơn chốt) nhưng có bút toán tăng nợ`,
        });
      }
    }
  }

  for (const p of payments) {
    if (!p?.id) continue;
    const cid = String(p.customerId || '');
    if (cid.startsWith('guest_')) continue;
    const entries = debtsByPaymentId.get(String(p.id)) || [];
    if (entries.length === 0 && registeredIds.has(cid)) {
      allFlags.push({
        code: 'MISSING_PAYMENT_LEDGER',
        customerId: cid,
        recordId: String(p.id),
        details: `Phiếu thu "${p.id}" (${p.amount}) chưa có bút toán tương ứng trong debts`,
      });
    } else if (entries.length >= 1) {
      // Group by customerId so multi-edit (payment + payment_reversal) and customer transfers
      // (payment_reversal on old customer + payment on new customer) are verified by net signed effect.
      const netReductionByCustomer = new Map<string, number>();
      for (const e of entries) {
        const ecid = String(e?.customerId || '');
        const signed = getSignedLedgerAmount(e); // negative means debt reduced
        netReductionByCustomer.set(ecid, roundMoney((netReductionByCustomer.get(ecid) || 0) - signed));
      }

      const expectedAmt = roundMoney(Number(p.amount || 0));
      const targetNet = netReductionByCustomer.get(cid) || 0;
      if (registeredIds.has(cid) && Math.abs(targetNet - expectedAmt) > 0.01) {
        allFlags.push({
          code: 'EXTRA_PAYMENT_LEDGER',
          customerId: cid,
          recordId: String(p.id),
          details: `Phiếu thu "${p.id}" trên khách "${cid}": tổng ròng sổ debts (${targetNet}) != số tiền phiếu (${expectedAmt})`,
        });
      }

      for (const [otherCid, otherNet] of netReductionByCustomer.entries()) {
        if (otherCid !== cid && Math.abs(otherNet) > 0.01) {
          allFlags.push({
            code: 'EXTRA_PAYMENT_LEDGER',
            customerId: otherCid,
            recordId: String(p.id),
            details: `Phiếu thu "${p.id}" đã đổi sang "${cid}" nhưng khách cũ "${otherCid}" còn dư ròng trên sổ debts (${otherNet})`,
          });
        }
      }
    }
  }

  for (const [oid, entries] of debtsByOrderId.entries()) {
    if (entries.length > 1) {
      const uniqueCustomers = new Set(entries.map((e) => String(e.customerId || '')));
      if (uniqueCustomers.size > 1) {
        allFlags.push({
          code: 'ORDER_CUSTOMER_CHANGED',
          customerId: Array.from(uniqueCustomers).join(','),
          recordId: oid,
          details: `Đơn "${oid}" có bút toán debts trên nhiều khách hàng (${Array.from(uniqueCustomers).join(', ')})`,
        });
      } else {
        allFlags.push({
          code: 'ORDER_MULTIPLE_LEDGER_ENTRIES',
          customerId: String(entries[0]?.customerId || ''),
          recordId: oid,
          details: `Đơn "${oid}" có ${entries.length} bút toán debts`,
        });
      }
    }
  }

  const customerRows: CustomerDebtReconcileRow[] = [];
  for (const b of buckets.values()) {
    const closedOrders = b.orders.filter((o) => o.status === 'Đơn chốt');
    const closedOrdersTotal = roundMoney(closedOrders.reduce((s, o) => s + getOrderTotal(o), 0));
    const validPaymentsTotal = roundMoney(
      b.payments.reduce((s, p) => s + (Number(p.amount) || 0), 0),
    );
    const layerADebt = roundMoney(closedOrdersTotal - validPaymentsTotal);
    const layerBLedgerDebt = roundMoney(
      b.debts.reduce((s, d) => s + getSignedLedgerAmount(d), 0),
    );

    const cust = registeredById.get(b.customerId);
    const layerCCustomerDebt = roundMoney(Number(cust?.debt ?? 0) || 0);
    const layerCCustomerTotalDebt = roundMoney(Number(cust?.totalDebt ?? cust?.debt ?? 0) || 0);
    const recordedTotalOrdersAmount = roundMoney(Number(cust?.totalOrdersAmount ?? 0) || 0);
    const recordedTotalPaymentsAmount = roundMoney(Number(cust?.totalPaymentsAmount ?? 0) || 0);

    const diffAvsB = roundMoney(layerADebt - layerBLedgerDebt);
    const diffAvsC = roundMoney(layerADebt - layerCCustomerDebt);
    const diffBvsC = roundMoney(layerBLedgerDebt - layerCCustomerDebt);

    const rowFlags = allFlags.filter((f) => f.customerId === b.customerId);
    if (!b.isGuest) {
      if (Math.abs(diffAvsB) > 0.01) {
        rowFlags.push({
          code: 'A_VS_B_MISMATCH',
          customerId: b.customerId,
          details: `Lớp A (Đơn-Thu = ${layerADebt}) != Lớp B (Sổ debts = ${layerBLedgerDebt})`,
        });
      }
      if (Math.abs(diffAvsC) > 0.01) {
        rowFlags.push({
          code: 'A_VS_C_MISMATCH',
          customerId: b.customerId,
          details: `Lớp A (Đơn-Thu = ${layerADebt}) != Lớp C (customers.debt = ${layerCCustomerDebt})`,
        });
      }
      if (Math.abs(diffBvsC) > 0.01) {
        rowFlags.push({
          code: 'B_VS_C_MISMATCH',
          customerId: b.customerId,
          details: `Lớp B (Sổ debts = ${layerBLedgerDebt}) != Lớp C (customers.debt = ${layerCCustomerDebt})`,
        });
      }
      if (cust && cust.totalDebt !== undefined && Math.abs(layerCCustomerDebt - layerCCustomerTotalDebt) > 0.01) {
        rowFlags.push({
          code: 'CUSTOMER_DEBT_VS_TOTALDEBT_MISMATCH',
          customerId: b.customerId,
          details: `customers.debt (${layerCCustomerDebt}) != customers.totalDebt (${layerCCustomerTotalDebt})`,
        });
      }
      if (cust && cust.totalPaymentsAmount !== undefined && Math.abs(validPaymentsTotal - recordedTotalPaymentsAmount) > 0.01) {
        rowFlags.push({
          code: 'TOTAL_PAYMENTS_MISMATCH',
          customerId: b.customerId,
          details: `Tổng phiếu thu hiệu lực (${validPaymentsTotal}) != customers.totalPaymentsAmount (${recordedTotalPaymentsAmount})`,
        });
      }
    }

    const hasAdvanceCredit = layerADebt < -0.01;
    if (hasAdvanceCredit) {
      rowFlags.push({
        code: 'ADVANCE_CREDIT_BALANCE',
        customerId: b.customerId,
        details: `Khách có số dư âm / ứng trước (${layerADebt})`,
      });
    }

    // Add newly created per-customer flags into allFlags
    for (const f of rowFlags) {
      if (!allFlags.includes(f)) allFlags.push(f);
    }

    const hasDiscrepancy = rowFlags.some((f) => f.code !== 'ADVANCE_CREDIT_BALANCE');
    const status: CustomerDebtReconcileRow['status'] = hasDiscrepancy
      ? 'discrepancy'
      : hasAdvanceCredit
        ? 'advance_credit'
        : 'matched';

    customerRows.push({
      customerId: b.customerId,
      customerName: b.customerName,
      isGuest: b.isGuest,
      guestKey: b.guestKey,
      ownerId: b.ownerId,
      closedOrdersTotal,
      validPaymentsTotal,
      layerADebt,
      layerBLedgerDebt,
      layerCCustomerDebt,
      layerCCustomerTotalDebt,
      recordedTotalOrdersAmount,
      recordedTotalPaymentsAmount,
      diffAvsB,
      diffAvsC,
      diffBvsC,
      hasAdvanceCredit,
      status,
      flags: rowFlags,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    readOnly: true,
    canonicalRule: 'Dư nợ chuẩn = Tổng đơn hàng trạng thái "Đơn chốt" - Tổng phiếu thu "payments" còn hiệu lực.',
    totalPaymentsDefinition:
      'totalPaymentsAmount là tổng tiền thu ròng từ các phiếu thu hợp lệ trong collection "payments" (không bao gồm bút toán điều chỉnh/hủy đơn).',
    summary: {
      totalEntities: customerRows.length,
      matchedCount: customerRows.filter((r) => r.status === 'matched').length,
      discrepancyCount: customerRows.filter((r) => r.status === 'discrepancy').length,
      advanceCreditCount: customerRows.filter((r) => r.status === 'advance_credit').length,
      totalFlags: allFlags.length,
    },
    customers: customerRows,
    flags: allFlags,
  };
}
