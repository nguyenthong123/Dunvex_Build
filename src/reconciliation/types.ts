export interface ExportDataset {
  schemaVersion?: string;
  exportedAt?: string;
  ownerId?: string;
  products?: any[];
  orders?: any[];
  payments?: any[];
  debts?: any[];
  customers?: any[];
  inventory_logs?: any[];
  purchase_orders?: any[];
  suppliers?: any[];
  supplier_debts?: any[];
  trash?: any[];
  [collection: string]: any;
}

export type EvidenceStatus = 'matched' | 'discrepancy' | 'insufficient_evidence';

export interface NormalizedMovement {
  id: string;
  ownerId: string;
  productId: string;
  originProductId?: string;
  unit?: string;
  referenceLineId?: string;
  idempotencyKey?: string;
  type: string;
  direction: 'in' | 'out' | 'unknown';
  qty: number;
  referenceType: 'order' | 'purchase_order' | 'manual' | 'product_edit' | 'init' | 'unknown';
  referenceId: string;
  createdAt: string;
  createdBy: string;
  isDuplicate: boolean;
  isSuspectedDuplicate: boolean;
  raw: any;
}

export interface ProductInventoryReconcileRow {
  productId: string;
  ownerId: string;
  sku: string;
  name: string;
  unit: string;
  recordedStock: number;
  openingQty: number;
  importQty: number;
  returnOrCancelQty: number;
  auditIncreaseQty: number;
  salesOutQty: number;
  manualOutQty: number;
  auditDecreaseQty: number;
  computedStock: number;
  variance: number;
  movementCount: number;
  hasOpeningHistory: boolean;
  status: EvidenceStatus;
  reasons: string[];
}

export interface SkuGroupSummaryRow {
  normalizedSku: string;
  unit: string;
  unitConflict: boolean;
  unitsFound: string[];
  productIds: string[];
  totalRecordedStock: number;
  totalComputedStock: number | null;
  totalVariance: number | null;
  note: string;
}

export interface OrderMovementIssue {
  issueType:
    | 'missing_movement'
    | 'extra_movement'
    | 'missing_product'
    | 'negative_qty'
    | 'orphan_movement'
    | 'qty_mismatch'
    | 'duplicate_movement'
    | 'suspected_duplicate_movement'
    | 'unit_mismatch';
  orderId?: string;
  orderStatus?: string;
  movementId?: string;
  productId?: string;
  expectedQty?: number;
  actualQty?: number;
  details: string;
}

export interface InventoryReconcileReport {
  generatedAt: string;
  readOnly: true;
  summary: {
    totalProducts: number;
    matchedCount: number;
    discrepancyCount: number;
    insufficientEvidenceCount: number;
    orderIssueCount: number;
    duplicateMovementCount: number;
  };
  products: ProductInventoryReconcileRow[];
  skuGroups: SkuGroupSummaryRow[];
  orderIssues: OrderMovementIssue[];
  duplicateMovements: NormalizedMovement[];
}

export interface DebtDiscrepancyFlag {
  code:
    | 'A_VS_B_MISMATCH'
    | 'A_VS_C_MISMATCH'
    | 'B_VS_C_MISMATCH'
    | 'CUSTOMER_DEBT_VS_TOTALDEBT_MISMATCH'
    | 'TOTAL_PAYMENTS_MISMATCH'
    | 'MISSING_PAYMENT_LEDGER'
    | 'EXTRA_PAYMENT_LEDGER'
    | 'DELETED_PAYMENT_IN_LEDGER'
    | 'ORPHAN_LEDGER_ENTRY'
    | 'ORDER_MULTIPLE_LEDGER_ENTRIES'
    | 'NEGATIVE_LEDGER_DELTA'
    | 'ORDER_CUSTOMER_CHANGED'
    | 'ADVANCE_CREDIT_BALANCE'
    | 'NON_CLOSED_ORDER_IN_LEDGER'
    | 'INSUFFICIENT_GUEST_KEY';
  customerId: string;
  recordId?: string;
  details: string;
}

export interface CustomerDebtReconcileRow {
  customerId: string;
  customerName: string;
  isGuest: boolean;
  guestKey?: string;
  ownerId: string;
  closedOrdersTotal: number; // Layer A part 1
  validPaymentsTotal: number; // Layer A part 2 (net valid payments)
  layerADebt: number; // A = closedOrdersTotal - validPaymentsTotal
  layerBLedgerDebt: number; // B = signed sum of debts ledger
  layerCCustomerDebt: number; // C1 = customers.debt
  layerCCustomerTotalDebt: number; // C2 = customers.totalDebt
  recordedTotalOrdersAmount: number;
  recordedTotalPaymentsAmount: number;
  diffAvsB: number;
  diffAvsC: number;
  diffBvsC: number;
  hasAdvanceCredit: boolean;
  status: 'matched' | 'discrepancy' | 'advance_credit';
  flags: DebtDiscrepancyFlag[];
}

export interface DebtReconcileReport {
  generatedAt: string;
  readOnly: true;
  canonicalRule: string;
  totalPaymentsDefinition: string;
  summary: {
    totalEntities: number;
    matchedCount: number;
    discrepancyCount: number;
    advanceCreditCount: number;
    totalFlags: number;
  };
  customers: CustomerDebtReconcileRow[];
  flags: DebtDiscrepancyFlag[];
}

export interface CollectionManifest {
  collection: string;
  rowCount: number;
  uniqueIdCount: number;
  duplicateIdCount: number;
  duplicateIds: string[];
  totalQty: number;
  totalAmount: number;
  sha256: string;
}

export interface DatasetManifest {
  generatedAt: string;
  schemaVersion: string;
  collections: Record<string, CollectionManifest>;
}

export interface MigrationDiffItem {
  collection: string;
  diffType:
    | 'missing_at_target'
    | 'new_at_target'
    | 'duplicate_id_source'
    | 'duplicate_id_target'
    | 'payload_mismatch'
    | 'suspected_business_duplicate';
  sourceId?: string;
  targetId?: string;
  businessKey?: string;
  changedFields?: string[];
  details: string;
}

export interface MigrationComparisonReport {
  generatedAt: string;
  readOnly: true;
  sourceManifest: DatasetManifest;
  targetManifest: DatasetManifest;
  crosswalkCount: number;
  summary: {
    identical: boolean;
    missingAtTarget: number;
    newAtTarget: number;
    duplicateIds: number;
    payloadMismatches: number;
    suspectedBusinessDuplicates: number;
  };
  diffs: MigrationDiffItem[];
}
