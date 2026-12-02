import { createHash } from 'node:crypto';
import type {
  CollectionManifest,
  DatasetManifest,
  ExportDataset,
  MigrationComparisonReport,
  MigrationDiffItem,
} from './types';

const DEFAULT_COLLECTIONS = [
  'products',
  'customers',
  'orders',
  'payments',
  'debts',
  'inventory_logs',
  'purchase_orders',
  'suppliers',
  'supplier_debts',
];

const TIMESTAMP_FIELDS = new Set(['createdAt', 'updatedAt', 'deletedAt', 'date']);
const NUMERIC_FIELDS = new Set([
  'qty',
  'change',
  'stock',
  'amount',
  'signedAmount',
  'totalAmount',
  'finalTotal',
  'total',
  'price',
  'buyPrice',
  'priceSell',
  'priceImport',
  'debt',
  'totalDebt',
  'totalOrdersAmount',
  'totalPaymentsAmount',
  'paidAmount',
  'debtAmount',
  'shippingFee',
  'discount',
]);

function normalizeTimestamp(val: any): string | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'object' && typeof val.seconds === 'number') {
    return new Date(val.seconds * 1000).toISOString();
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return new Date(val).toISOString();
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed) && /[-T:]/.test(trimmed)) {
      return new Date(parsed).toISOString();
    }
    return trimmed;
  }
  return String(val);
}

export function canonicalizeValue(val: any, fieldName?: string): any {
  if (val === undefined) return null;
  if (val === null) return null;

  if (fieldName && TIMESTAMP_FIELDS.has(fieldName)) {
    return normalizeTimestamp(val);
  }
  if (fieldName && NUMERIC_FIELDS.has(fieldName)) {
    const num = Number(val);
    return Number.isFinite(num) ? Math.round((num + Number.EPSILON) * 10000) / 10000 : val;
  }
  if (typeof val === 'object' && typeof val.seconds === 'number' && Object.keys(val).length <= 2) {
    return new Date(val.seconds * 1000).toISOString();
  }
  if (typeof val === 'string') {
    return val.trim();
  }
  if (typeof val === 'number') {
    return Number.isFinite(val) ? Math.round((val + Number.EPSILON) * 10000) / 10000 : null;
  }
  if (Array.isArray(val)) {
    return val.map((item) => canonicalizeValue(item));
  }
  if (typeof val === 'object') {
    const sorted: Record<string, any> = {};
    for (const key of Object.keys(val).sort()) {
      sorted[key] = canonicalizeValue(val[key], key);
    }
    return sorted;
  }
  return val;
}

export function canonicalJson(val: any): string {
  return JSON.stringify(canonicalizeValue(val));
}

export function sha256Canonical(val: any): string {
  return createHash('sha256').update(canonicalJson(val)).digest('hex');
}

function getCollectionQtyAndAmount(rows: any[]): { totalQty: number; totalAmount: number } {
  let totalQty = 0;
  let totalAmount = 0;
  for (const r of rows) {
    totalQty += Number(r?.qty ?? r?.stock ?? 0) || 0;
    totalAmount += Number(r?.totalAmount ?? r?.finalTotal ?? r?.amount ?? 0) || 0;
  }
  return {
    totalQty: Math.round((totalQty + Number.EPSILON) * 1000) / 1000,
    totalAmount: Math.round((totalAmount + Number.EPSILON) * 100) / 100,
  };
}

function findDuplicateIds(rows: any[]): string[] {
  const seen = new Set<string>();
  const dups = new Set<string>();
  for (const r of rows) {
    const id = String(r?.id || '').trim();
    if (!id) continue;
    if (seen.has(id)) dups.add(id);
    seen.add(id);
  }
  return Array.from(dups);
}

export function buildDatasetManifest(
  dataset: ExportDataset,
  collections: string[] = DEFAULT_COLLECTIONS,
): DatasetManifest {
  const result: Record<string, CollectionManifest> = {};

  for (const col of collections) {
    const rows = Array.isArray(dataset[col]) ? dataset[col] : [];
    const duplicateIds = findDuplicateIds(rows);
    const uniqueIds = new Set(rows.map((r: any) => String(r?.id || '')).filter(Boolean));
    const { totalQty, totalAmount } = getCollectionQtyAndAmount(rows);
    const sortedCanonical = rows
      .map((r: any) => canonicalizeValue(r))
      .sort((a: any, b: any) => String(a?.id || '').localeCompare(String(b?.id || '')));

    result[col] = {
      collection: col,
      rowCount: rows.length,
      uniqueIdCount: uniqueIds.size,
      duplicateIdCount: duplicateIds.length,
      duplicateIds,
      totalQty,
      totalAmount,
      sha256: sha256Canonical(sortedCanonical),
    };
  }

  return {
    generatedAt: new Date().toISOString(),
    schemaVersion: String(dataset.schemaVersion || '1.0'),
    collections: result,
  };
}

function getBusinessKey(collection: string, row: any): string | null {
  if (collection === 'orders' && row?.orderCode) {
    return `orderCode:${String(row.orderCode).trim().toUpperCase()}`;
  }
  if (collection === 'products' && row?.sku) {
    return `sku:${String(row.sku).trim().toUpperCase()}|unit:${String(row.unit || '').trim().toLowerCase()}`;
  }
  if (collection === 'customers' && row?.phone) {
    return `phone:${String(row.phone).replace(/\D/g, '')}|name:${String(row.name || '').trim().toLowerCase()}`;
  }
  if (collection === 'payments' && row?.customerId && row?.amount) {
    return `pay:${String(row.customerId)}|amt:${Number(row.amount)}|date:${String(row.date || '').trim()}`;
  }
  return null;
}

export function compareMigrationDatasets(
  source: ExportDataset,
  target: ExportDataset,
  options?: {
    crosswalk?: Record<string, string>;
    collections?: string[];
  },
): MigrationComparisonReport {
  const collections = options?.collections || DEFAULT_COLLECTIONS;
  const crosswalk = options?.crosswalk || {};
  const sourceManifest = buildDatasetManifest(source, collections);
  const targetManifest = buildDatasetManifest(target, collections);
  const diffs: MigrationDiffItem[] = [];

  for (const col of collections) {
    const srcRows: any[] = Array.isArray(source[col]) ? source[col] : [];
    const tgtRows: any[] = Array.isArray(target[col]) ? target[col] : [];

    for (const dupId of sourceManifest.collections[col]?.duplicateIds || []) {
      diffs.push({
        collection: col,
        diffType: 'duplicate_id_source',
        sourceId: dupId,
        details: `ID trùng ở nguồn: ${col}/${dupId}`,
      });
    }
    for (const dupId of targetManifest.collections[col]?.duplicateIds || []) {
      diffs.push({
        collection: col,
        diffType: 'duplicate_id_target',
        targetId: dupId,
        details: `ID trùng ở đích: ${col}/${dupId}`,
      });
    }

    const srcById = new Map<string, any>();
    for (const r of srcRows) {
      if (r?.id && !srcById.has(String(r.id))) srcById.set(String(r.id), r);
    }

    const tgtById = new Map<string, any>();
    for (const r of tgtRows) {
      if (r?.id && !tgtById.has(String(r.id))) tgtById.set(String(r.id), r);
    }

    const matchedTargetIds = new Set<string>();

    for (const [srcId, srcDoc] of srcById.entries()) {
      const mappedTargetId = crosswalk[srcId] || srcId;
      const tgtDoc = tgtById.get(mappedTargetId);
      if (!tgtDoc) {
        diffs.push({
          collection: col,
          diffType: 'missing_at_target',
          sourceId: srcId,
          targetId: mappedTargetId !== srcId ? mappedTargetId : undefined,
          details: `Thiếu ở đích: ${col}/${srcId}`,
        });
        continue;
      }

      matchedTargetIds.add(mappedTargetId);

      // Compare canonical payloads (excluding id only when crosswalk remapped ID)
      const normSrc = canonicalizeValue(srcDoc);
      const normTgt = canonicalizeValue(tgtDoc);
      if (mappedTargetId !== srcId) {
        normSrc.id = mappedTargetId;
      }

      if (sha256Canonical(normSrc) !== sha256Canonical(normTgt)) {
        const allKeys = new Set([...Object.keys(normSrc), ...Object.keys(normTgt)]);
        const changedFields = Array.from(allKeys).filter(
          (k) => JSON.stringify(normSrc[k]) !== JSON.stringify(normTgt[k]),
        );
        diffs.push({
          collection: col,
          diffType: 'payload_mismatch',
          sourceId: srcId,
          targetId: mappedTargetId,
          changedFields,
          details: `Khác payload tại ${col}/${srcId} -> ${mappedTargetId}: [${changedFields.join(', ')}]`,
        });
      }
    }

    for (const [tgtId] of tgtById.entries()) {
      if (!matchedTargetIds.has(tgtId)) {
        diffs.push({
          collection: col,
          diffType: 'new_at_target',
          targetId: tgtId,
          details: `Bản ghi mới/dư ở đích: ${col}/${tgtId}`,
        });
      }
    }

    // Suspected business duplicates within target (different IDs, same business key)
    const bizBuckets = new Map<string, string[]>();
    for (const r of tgtRows) {
      const bk = getBusinessKey(col, r);
      if (!bk || !r?.id) continue;
      const arr = bizBuckets.get(bk) || [];
      arr.push(String(r.id));
      bizBuckets.set(bk, arr);
    }
    for (const [bk, ids] of bizBuckets.entries()) {
      if (ids.length > 1) {
        diffs.push({
          collection: col,
          diffType: 'suspected_business_duplicate',
          businessKey: bk,
          details: `Nghi vấn trùng nghiệp vụ ở đích (${bk}): IDs [${ids.join(', ')}]`,
        });
      }
    }
  }

  const missingAtTarget = diffs.filter((d) => d.diffType === 'missing_at_target').length;
  const newAtTarget = diffs.filter((d) => d.diffType === 'new_at_target').length;
  const duplicateIds = diffs.filter(
    (d) => d.diffType === 'duplicate_id_source' || d.diffType === 'duplicate_id_target',
  ).length;
  const payloadMismatches = diffs.filter((d) => d.diffType === 'payload_mismatch').length;
  const suspectedBusinessDuplicates = diffs.filter(
    (d) => d.diffType === 'suspected_business_duplicate',
  ).length;

  return {
    generatedAt: new Date().toISOString(),
    readOnly: true,
    sourceManifest,
    targetManifest,
    crosswalkCount: Object.keys(crosswalk).length,
    summary: {
      identical:
        missingAtTarget === 0 &&
        newAtTarget === 0 &&
        duplicateIds === 0 &&
        payloadMismatches === 0 &&
        suspectedBusinessDuplicates === 0,
      missingAtTarget,
      newAtTarget,
      duplicateIds,
      payloadMismatches,
      suspectedBusinessDuplicates,
    },
    diffs,
  };
}
