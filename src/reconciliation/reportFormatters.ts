import type {
  DebtReconcileReport,
  InventoryReconcileReport,
  MigrationComparisonReport,
} from './types';

function csvEscape(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function toCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(csvEscape).join(',')];
  for (const row of rows) {
    lines.push(row.map(csvEscape).join(','));
  }
  return lines.join('\n') + '\n';
}

export function formatInventoryReportCsv(report: InventoryReconcileReport): string {
  return toCsv(
    [
      'productId',
      'ownerId',
      'sku',
      'name',
      'unit',
      'recordedStock',
      'openingQty',
      'importQty',
      'returnOrCancelQty',
      'auditIncreaseQty',
      'salesOutQty',
      'manualOutQty',
      'auditDecreaseQty',
      'computedStock',
      'variance',
      'status',
      'reasons',
    ],
    report.products.map((p) => [
      p.productId,
      p.ownerId,
      p.sku,
      p.name,
      p.unit,
      p.recordedStock,
      p.openingQty,
      p.importQty,
      p.returnOrCancelQty,
      p.auditIncreaseQty,
      p.salesOutQty,
      p.manualOutQty,
      p.auditDecreaseQty,
      p.computedStock,
      p.variance,
      p.status,
      p.reasons.join(' | '),
    ]),
  );
}

export function formatDebtReportCsv(report: DebtReconcileReport): string {
  return toCsv(
    [
      'customerId',
      'customerName',
      'isGuest',
      'ownerId',
      'closedOrdersTotal',
      'validPaymentsTotal',
      'layerADebt',
      'layerBLedgerDebt',
      'layerCCustomerDebt',
      'layerCCustomerTotalDebt',
      'diffAvsB',
      'diffAvsC',
      'diffBvsC',
      'status',
      'flags',
    ],
    report.customers.map((c) => [
      c.customerId,
      c.customerName,
      c.isGuest,
      c.ownerId,
      c.closedOrdersTotal,
      c.validPaymentsTotal,
      c.layerADebt,
      c.layerBLedgerDebt,
      c.layerCCustomerDebt,
      c.layerCCustomerTotalDebt,
      c.diffAvsB,
      c.diffAvsC,
      c.diffBvsC,
      c.status,
      c.flags.map((f) => `${f.code}:${f.recordId || ''}`).join(' | '),
    ]),
  );
}

export function formatMigrationReportCsv(report: MigrationComparisonReport): string {
  return toCsv(
    ['collection', 'diffType', 'sourceId', 'targetId', 'businessKey', 'changedFields', 'details'],
    report.diffs.map((d) => [
      d.collection,
      d.diffType,
      d.sourceId || '',
      d.targetId || '',
      d.businessKey || '',
      (d.changedFields || []).join(';'),
      d.details,
    ]),
  );
}

export function formatReconciliationMarkdown(params: {
  inventory?: InventoryReconcileReport;
  debt?: DebtReconcileReport;
  migration?: MigrationComparisonReport;
}): string {
  const lines: string[] = [
    '# Báo cáo đối chiếu chỉ đọc (Read-Only Reconciliation Report)',
    '',
    `> Chế độ: **CHỈ ĐỌC** — Không tự động ghi/sửa dữ liệu.`,
    '',
  ];

  if (params.inventory) {
    const inv = params.inventory;
    lines.push('## 1. Đối chiếu Tồn kho', '');
    lines.push(
      `- Tổng sản phẩm: **${inv.summary.totalProducts}** | Khớp: **${inv.summary.matchedCount}** | Lệch: **${inv.summary.discrepancyCount}** | Không đủ bằng chứng: **${inv.summary.insufficientEvidenceCount}**`,
    );
    lines.push(
      `- Vấn đề đơn/movement: **${inv.summary.orderIssueCount}** | Movement trùng: **${inv.summary.duplicateMovementCount}**`,
      '',
    );
    const badProducts = inv.products.filter((p) => p.status !== 'matched');
    if (badProducts.length > 0) {
      lines.push('| Product ID | SKU | Tên | Recorded | Computed | Chênh lệch | Trạng thái | Lý do |');
      lines.push('|---|---|---|---|---|---|---|---|');
      for (const p of badProducts) {
        lines.push(
          `| ${p.productId} | ${p.sku} | ${p.name} | ${p.recordedStock} | ${p.computedStock} | ${p.variance} | ${p.status} | ${p.reasons.join('; ')} |`,
        );
      }
      lines.push('');
    }
    if (inv.orderIssues.length > 0) {
      lines.push('### Chi tiết lỗi Đơn / Movement', '');
      for (const iss of inv.orderIssues) {
        lines.push(`- [${iss.issueType}] ${iss.details}`);
      }
      lines.push('');
    }
  }

  if (params.debt) {
    const d = params.debt;
    lines.push('## 2. Đối chiếu Công nợ 3 lớp', '');
    lines.push(`- Quy tắc chuẩn: ${d.canonicalRule}`);
    lines.push(`- \`totalPaymentsAmount\`: ${d.totalPaymentsDefinition}`);
    lines.push(
      `- Tổng đối tượng: **${d.summary.totalEntities}** | Khớp: **${d.summary.matchedCount}** | Lệch: **${d.summary.discrepancyCount}** | Ứng trước (<0): **${d.summary.advanceCreditCount}** | Tổng cờ: **${d.summary.totalFlags}**`,
      '',
    );
    const badCusts = d.customers.filter((c) => c.status !== 'matched');
    if (badCusts.length > 0) {
      lines.push('| Customer ID | Tên | Lớp A (Đơn-Thu) | Lớp B (Sổ debts) | Lớp C (customers.debt) | Trạng thái | Cờ |');
      lines.push('|---|---|---|---|---|---|---|');
      for (const c of badCusts) {
        lines.push(
          `| ${c.customerId} | ${c.customerName} | ${c.layerADebt} | ${c.layerBLedgerDebt} | ${c.layerCCustomerDebt} | ${c.status} | ${c.flags.map((f) => f.code).join(', ')} |`,
        );
      }
      lines.push('');
    }
  }

  if (params.migration) {
    const m = params.migration;
    lines.push('## 3. Đối chiếu Migration Nguồn / Đích', '');
    lines.push(
      `- Trạng thái: **${m.summary.identical ? 'KHỚP HOÀN TOÀN' : 'CÓ CHÊNH LỆCH'}** | Crosswalk: **${m.crosswalkCount}**`,
    );
    lines.push(
      `- Thiếu ở đích: **${m.summary.missingAtTarget}** | Mới ở đích: **${m.summary.newAtTarget}** | Trùng ID: **${m.summary.duplicateIds}** | Khác payload: **${m.summary.payloadMismatches}** | Nghi vấn trùng nghiệp vụ: **${m.summary.suspectedBusinessDuplicates}**`,
      '',
    );
    if (m.diffs.length > 0) {
      for (const diff of m.diffs) {
        lines.push(`- [${diff.collection}][${diff.diffType}] ${diff.details}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}
