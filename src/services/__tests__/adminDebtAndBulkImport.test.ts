// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildAdminDebtPreview } from '../adminDebtPreview';
import * as api from '../apiClient';
import {
  clearPendingAction,
  computeOperationsHash,
  listPendingActions,
  markPendingActionSubmitted,
  PendingActionConflictError,
  PendingPersistenceError,
  recoverPendingAction,
  savePendingBatchOperations,
} from '../actionIdempotency';
import {
  buildBulkImportFileSignature,
  canStartNewImportRun,
  clearBulkImportRunAtomic,
  finalizeBulkImportChunk,
  getBulkImportRun,
  getBulkImportRunSummary,
  getBulkImportTargetDocId,
  prepareBulkImportChunkAction,
  resolveBulkImportRowTarget,
  startOrResumeImportRunAtomic,
  updateBulkImportRunChunkStatusAtomic,
  verifyPendingBulkRunOnServer,
  withBulkChunkExecutionLock,
} from '../bulkImportHelper';

/**
 * In-process Web Locks API simulator supporting exclusive FIFO queuing,
 * `ifAvailable`, and `simulateCrash` (releasing held lock without running finally).
 */
function createMockWebLocks() {
  const held = new Set<string>();
  const waiters = new Map<string, Array<() => void>>();

  const release = (name: string) => {
    held.delete(name);
    const q = waiters.get(name);
    if (q && q.length > 0) {
      const next = q.shift()!;
      next();
    }
  };

  const request = async <T>(
    name: string,
    optionsOrCb: LockOptions | ((lock: Lock | null) => Promise<T> | T),
    maybeCb?: (lock: Lock | null) => Promise<T> | T,
  ): Promise<T> => {
    const options: LockOptions = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
    const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;
    const ifAvailable = Boolean(options.ifAvailable);

    if (held.has(name)) {
      if (ifAvailable) {
        return await cb(null);
      }
      await new Promise<void>((resolve) => {
        const q = waiters.get(name) || [];
        q.push(resolve);
        waiters.set(name, q);
      });
    }

    held.add(name);
    const lockObj: Lock = { name, mode: options.mode || 'exclusive' };
    try {
      return await cb(lockObj);
    } finally {
      if (held.has(name)) {
        release(name);
      }
    }
  };

  return {
    request,
    simulateCrash(name: string) {
      release(name);
    },
    isHeld(name: string) {
      return held.has(name);
    },
  };
}

describe('buildAdminDebtPreview (AdminSettings read-only preview)', () => {
  it('returns readOnly=true and applyLocked=true, and excludes deleted/trashed orders', () => {
    const preview = buildAdminDebtPreview({
      ownerId: 'owner_1',
      customers: [
        { id: 'c1', name: 'Khách A', ownerId: 'owner_1', debt: 700_000 },
      ],
      orders: [
        { id: 'o1', customerId: 'c1', status: 'Đơn chốt', totalAmount: 1_000_000, ownerId: 'owner_1' },
        { id: 'o_deleted', customerId: 'c1', status: 'Đơn chốt', totalAmount: 500_000, deletedAt: '2026-01-01', ownerId: 'owner_1' },
        { id: 'o_trashed', customerId: 'c1', status: 'Đơn chốt', totalAmount: 300_000, ownerId: 'owner_1' },
      ],
      trash: [
        { id: 'tr1', collection: 'orders', originalId: 'o_trashed' },
      ],
      payments: [
        { id: 'p1', customerId: 'c1', amount: 300_000, ownerId: 'owner_1' },
      ],
      debts: [
        { id: 'd1', customerId: 'c1', type: 'debt_increase', amount: 1_000_000, orderId: 'o1', ownerId: 'owner_1' },
        { id: 'd2', customerId: 'c1', type: 'payment', amount: 300_000, paymentId: 'p1', ownerId: 'owner_1' },
      ],
    });

    expect(preview.readOnly).toBe(true);
    expect(preview.applyLocked).toBe(true);
    expect(preview.lockReason).toBeTruthy();

    const row = preview.report.customers.find((c) => c.customerId === 'c1');
    expect(row).toBeDefined();
    expect(row?.closedOrdersTotal).toBe(1_000_000);
    expect(row?.validPaymentsTotal).toBe(300_000);
    expect(row?.layerADebt).toBe(700_000);
    expect(row?.layerBLedgerDebt).toBe(700_000);
    expect(row?.status).toBe('matched');
    expect(preview.discrepancies).toHaveLength(0);
  });

  it('handles payment_reversal, advance credit (<0), and walk-in guests accurately', () => {
    const preview = buildAdminDebtPreview({
      ownerId: 'owner_1',
      customers: [
        { id: 'c_adv', name: 'Khách Ứng Trước', ownerId: 'owner_1', debt: -200_000 },
        { id: 'c_rev', name: 'Khách Điều Chỉnh Phiếu', ownerId: 'owner_1', debt: 250_000 },
      ],
      orders: [
        { id: 'o_adv', customerId: 'c_adv', status: 'Đơn chốt', totalAmount: 300_000, ownerId: 'owner_1' },
        { id: 'o_rev', customerId: 'c_rev', status: 'Đơn chốt', totalAmount: 400_000, ownerId: 'owner_1' },
        { id: 'o_guest', customerId: 'guest_0901', customerPhone: '0901234567', customerName: 'Khách vãng lai', status: 'Đơn chốt', totalAmount: 150_000, ownerId: 'owner_1' },
      ],
      payments: [
        { id: 'p_adv', customerId: 'c_adv', amount: 500_000, ownerId: 'owner_1' },
        { id: 'p_rev', customerId: 'c_rev', amount: 150_000, ownerId: 'owner_1' },
      ],
      debts: [
        { id: 'd_adv1', customerId: 'c_adv', type: 'debt_increase', amount: 300_000, orderId: 'o_adv', ownerId: 'owner_1' },
        { id: 'd_adv2', customerId: 'c_adv', type: 'payment', amount: 500_000, paymentId: 'p_adv', ownerId: 'owner_1' },
        { id: 'd_rev1', customerId: 'c_rev', type: 'debt_increase', amount: 400_000, orderId: 'o_rev', ownerId: 'owner_1' },
        { id: 'd_rev2', customerId: 'c_rev', type: 'payment', amount: 400_000, paymentId: 'p_rev', ownerId: 'owner_1' },
        { id: 'd_rev3', customerId: 'c_rev', type: 'payment_reversal', amount: 250_000, paymentId: 'p_rev', ownerId: 'owner_1' },
        { id: 'd_guest', customerId: 'guest_0901', customerPhone: '0901234567', type: 'debt_increase', amount: 150_000, orderId: 'o_guest', ownerId: 'owner_1' },
      ],
    });

    const advRow = preview.report.customers.find((c) => c.customerId === 'c_adv');
    expect(advRow?.layerADebt).toBe(-200_000);
    expect(advRow?.layerBLedgerDebt).toBe(-200_000);
    expect(advRow?.hasAdvanceCredit).toBe(true);
    expect(advRow?.status).toBe('advance_credit');

    const revRow = preview.report.customers.find((c) => c.customerId === 'c_rev');
    expect(revRow?.layerADebt).toBe(250_000);
    expect(revRow?.layerBLedgerDebt).toBe(250_000);
    expect(revRow?.status).toBe('matched');

    const guestRows = preview.report.customers.filter((c) => c.isGuest);
    expect(guestRows).toHaveLength(1);
    expect(guestRows[0].closedOrdersTotal).toBe(150_000);
  });

  it('reports discrepancy when stored customer.debt does not match ledger/orders', () => {
    const preview = buildAdminDebtPreview({
      ownerId: 'owner_1',
      customers: [
        { id: 'c_bad', name: 'Khách Lệch', ownerId: 'owner_1', debt: 999_000 },
      ],
      orders: [
        { id: 'o1', customerId: 'c_bad', status: 'Đơn chốt', totalAmount: 500_000, ownerId: 'owner_1' },
      ],
      payments: [],
      debts: [
        { id: 'd1', customerId: 'c_bad', type: 'debt_increase', amount: 500_000, orderId: 'o1', ownerId: 'owner_1' },
      ],
    });

    expect(preview.discrepancies).toHaveLength(1);
    expect(preview.discrepancies[0].customerId).toBe('c_bad');
    expect(preview.discrepancies[0].status).toBe('discrepancy');
  });
});

describe('bulkImportHelper & importRunId lifecycle integration', () => {
  const serverIdempotency = new Map<string, { payloadHash: string; ownerId: string }>();
  const serverProducts = new Map<string, any>();
  let mockLocks: ReturnType<typeof createMockWebLocks>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    mockLocks = createMockWebLocks();
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: mockLocks.request },
    });
    window.sessionStorage.clear();
    window.localStorage.clear();
    serverIdempotency.clear();
    serverProducts.clear();
    clearPendingAction('bulk_import_products_owner_1_chunk_0');
    clearPendingAction('bulk_import_products_owner_1_chunk_1');
    clearPendingAction('bulk_import_products_owner_2_chunk_0');
    clearPendingAction('bulk_import_customers_owner_1_chunk_0');

    vi.spyOn(api, 'checkBatchIdempotency').mockImplementation(async (actionId: string) => {
      const hit = serverIdempotency.get(actionId);
      if (!hit) return { exists: false, status: 'not_found', actionId };
      return { exists: true, status: 'committed', actionId, payloadHash: hit.payloadHash };
    });

    vi.spyOn(api, 'localInvalidate').mockImplementation(() => {});
  });

  it('1) retry same run after timeout reuses runId & actionId and does not create duplicates', async () => {
    const batchSpy = vi.spyOn(api, 'batchWrite').mockImplementation(async (ops, opts) => {
      const hash = await computeOperationsHash(ops);
      serverIdempotency.set(opts!.idempotencyKey!, { payloadHash: hash, ownerId: 'owner_1' });
      for (const op of ops) serverProducts.set(op.id!, op.data);
      throw new Error('Gateway Timeout 504');
    });

    const rows = [{ name: 'Xi măng PC40', sku: 'XM40', price: 95000 }];
    const fileSig = buildBulkImportFileSignature('products', 'owner_1', rows);
    const run1 = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 1,
      fileSignature: fileSig,
    });

    const prep1 = await prepareBulkImportChunkAction({
      type: 'products',
      ownerId: 'owner_1',
      chunkIndex: 0,
      runId: run1.runId,
      rows: rows.map((rowData) => ({ rowData })),
    });
    const target1 = resolveBulkImportRowTarget(prep1.scope, prep1.action!, 0, '');
    const ops: api.BatchWriteOperation[] = [
      { type: 'create', collection: 'products', id: target1.targetDocId, data: { name: 'Xi măng PC40', sku: 'XM40' } },
    ];
    savePendingBatchOperations(prep1.scope, ops);
    markPendingActionSubmitted(prep1.scope);

    await expect(api.batchWrite(ops, { idempotencyKey: prep1.action!.actionId })).rejects.toThrow('504');
    expect(serverProducts.size).toBe(1);

    const runRetry = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 1,
      fileSignature: fileSig,
    });
    expect(runRetry.runId).toBe(run1.runId);

    const prepRetry = await prepareBulkImportChunkAction({
      type: 'products',
      ownerId: 'owner_1',
      chunkIndex: 0,
      runId: runRetry.runId,
      rows: rows.map((rowData) => ({ rowData, matchedExistingId: target1.targetDocId })),
    });

    expect(prepRetry.alreadyCommitted).toBe(true);
    expect(prepRetry.verifiedByServer).toBe(true);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(serverProducts.size).toBe(1);
  });

  it('2) intentionally starting a new run with the same file creates a fresh runId & actionId and executes again', async () => {
    const batchSpy = vi.spyOn(api, 'batchWrite').mockImplementation(async (ops, opts) => {
      const hash = await computeOperationsHash(ops);
      serverIdempotency.set(opts!.idempotencyKey!, { payloadHash: hash, ownerId: 'owner_1' });
      for (const op of ops) serverProducts.set(op.id!, op.data);
      return { ok: true } as any;
    });

    const rows = [{ name: 'Gạch 80x80', sku: 'G80', price: 180000 }];
    const fileSig = buildBulkImportFileSignature('products', 'owner_1', rows);

    const run1 = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 1,
      fileSignature: fileSig,
    });
    const prep1 = await prepareBulkImportChunkAction({
      type: 'products',
      ownerId: 'owner_1',
      chunkIndex: 0,
      runId: run1.runId,
      rows: rows.map((rowData) => ({ rowData })),
    });
    const id1 = getBulkImportTargetDocId(prep1.scope, prep1.action!, 0, '');
    await api.batchWrite(
      [{ type: 'create', collection: 'products', id: id1, data: { name: 'Gạch 80x80', price: 180000 } }],
      { idempotencyKey: prep1.action!.actionId },
    );
    await finalizeBulkImportChunk(prep1.scope, 'products', 'owner_1', 0);

    expect(canStartNewImportRun('products', 'owner_1').allowed).toBe(true);
    const run2 = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 1,
      fileSignature: fileSig,
      forceNewRun: true,
    });
    expect(run2.runId).not.toBe(run1.runId);

    const prep2 = await prepareBulkImportChunkAction({
      type: 'products',
      ownerId: 'owner_1',
      chunkIndex: 0,
      runId: run2.runId,
      rows: rows.map((rowData) => ({ rowData, matchedExistingId: id1 })),
    });
    expect(prep2.alreadyCommitted).toBe(false);
    expect(prep2.action!.actionId).not.toBe(prep1.action!.actionId);

    await api.batchWrite(
      [{ type: 'update', collection: 'products', id: id1, data: { name: 'Gạch 80x80', price: 180000 } }],
      { idempotencyKey: prep2.action!.actionId },
    );
    expect(batchSpy).toHaveBeenCalledTimes(2);
  });

  it('3) blocks starting a new run while an old run has submitted_or_unknown pending chunks', async () => {
    const rows = [{ name: 'Thép phi 12', sku: 'T12' }];
    const fileSig = buildBulkImportFileSignature('products', 'owner_1', rows);
    const run1 = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 1,
      fileSignature: fileSig,
    });
    const prep1 = await prepareBulkImportChunkAction({
      type: 'products',
      ownerId: 'owner_1',
      chunkIndex: 0,
      runId: run1.runId,
      rows: rows.map((rowData) => ({ rowData })),
    });
    const docId = getBulkImportTargetDocId(prep1.scope, prep1.action!, 0, '');
    savePendingBatchOperations(prep1.scope, [
      { type: 'create', collection: 'products', id: docId, data: { name: 'Thép phi 12' } },
    ]);
    markPendingActionSubmitted(prep1.scope);

    expect(canStartNewImportRun('products', 'owner_1').allowed).toBe(false);
    expect(getBulkImportRunSummary('products', 'owner_1').unresolvedSubmittedCount).toBe(1);

    await expect(
      startOrResumeImportRunAtomic({
        type: 'products',
        ownerId: 'owner_1',
        totalChunks: 1,
        fileSignature: 'different_file_sig',
        forceNewRun: true,
      }),
    ).rejects.toThrow(PendingActionConflictError);
  });

  it('4) handles partial multi-chunk commit and resumes from chunk 1', async () => {
    const rows = [
      { name: 'SP Chunk 0', sku: 'C0' },
      { name: 'SP Chunk 1', sku: 'C1' },
    ];
    const fileSig = buildBulkImportFileSignature('products', 'owner_1', rows);
    const run1 = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 2,
      fileSignature: fileSig,
    });

    const p0 = await prepareBulkImportChunkAction({
      type: 'products',
      ownerId: 'owner_1',
      chunkIndex: 0,
      runId: run1.runId,
      rows: [{ rowData: rows[0] }],
    });
    const id0 = getBulkImportTargetDocId(p0.scope, p0.action!, 0, '');
    const ops0: api.BatchWriteOperation[] = [{ type: 'create', collection: 'products', id: id0, data: { name: 'SP Chunk 0' } }];
    serverIdempotency.set(p0.action!.actionId, { payloadHash: await computeOperationsHash(ops0), ownerId: 'owner_1' });
    serverProducts.set(id0, { name: 'SP Chunk 0' });
    await finalizeBulkImportChunk(p0.scope, 'products', 'owner_1', 0);

    const p1 = await prepareBulkImportChunkAction({
      type: 'products',
      ownerId: 'owner_1',
      chunkIndex: 1,
      runId: run1.runId,
      rows: [{ rowData: rows[1] }],
    });
    const id1 = getBulkImportTargetDocId(p1.scope, p1.action!, 0, '');
    const ops1: api.BatchWriteOperation[] = [{ type: 'create', collection: 'products', id: id1, data: { name: 'SP Chunk 1' } }];
    savePendingBatchOperations(p1.scope, ops1);
    markPendingActionSubmitted(p1.scope);

    const resumeRun = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 2,
      fileSignature: fileSig,
    });
    expect(resumeRun.runId).toBe(run1.runId);

    const retry0 = await prepareBulkImportChunkAction({
      type: 'products',
      ownerId: 'owner_1',
      chunkIndex: 0,
      runId: resumeRun.runId,
      rows: [{ rowData: rows[0] }],
    });
    expect(retry0.alreadyCommitted).toBe(true);

    const retry1 = await prepareBulkImportChunkAction({
      type: 'products',
      ownerId: 'owner_1',
      chunkIndex: 1,
      runId: resumeRun.runId,
      rows: [{ rowData: rows[1] }],
    });
    expect(retry1.alreadyCommitted).toBe(false);
    expect(retry1.action?.actionId).toBe(p1.action?.actionId);

    vi.spyOn(api, 'batchWrite').mockImplementation(async (ops, opts) => {
      serverIdempotency.set(opts!.idempotencyKey!, { payloadHash: await computeOperationsHash(ops), ownerId: 'owner_1' });
      for (const op of ops) serverProducts.set(op.id!, op.data);
      return { ok: true } as any;
    });
    const replayRes = await recoverPendingAction(retry1.scope, { allowReplay: true });
    expect(replayRes.outcome).toBe('replayed_and_committed');
    expect(serverProducts.get(id1)).toEqual({ name: 'SP Chunk 1' });
  });

  it('5) preserves targetDocId mapping within same run even if server snapshot changes dynamic match', async () => {
    const rows = [{ name: 'Gạch 60x60', sku: 'G60' }];
    const fileSig = buildBulkImportFileSignature('products', 'owner_1', rows);
    const run = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 1,
      fileSignature: fileSig,
    });

    const first = await prepareBulkImportChunkAction({
      type: 'products',
      ownerId: 'owner_1',
      chunkIndex: 0,
      runId: run.runId,
      rows: [{ rowData: rows[0], matchedExistingId: '' }],
    });
    const initialTarget = resolveBulkImportRowTarget(first.scope, first.action!, 0, '');

    const retry = await prepareBulkImportChunkAction({
      type: 'products',
      ownerId: 'owner_1',
      chunkIndex: 0,
      runId: run.runId,
      rows: [{ rowData: rows[0], matchedExistingId: 'other_prod_999' }],
    });
    expect(retry.action?.actionId).toBe(first.action?.actionId);

    const retryTarget = resolveBulkImportRowTarget(retry.scope, retry.action!, 0, 'other_prod_999');
    expect(retryTarget.targetDocId).toBe(initialTarget.targetDocId);
    expect(retryTarget.isUpdate).toBe(false);
  });
});

describe('BulkImport atomic cross-tab interleaving (Web Locks + barriers + >60s heartbeat)', () => {
  const serverIdempotency = new Map<string, { payloadHash: string; ownerId: string }>();
  const serverProducts = new Map<string, any>();
  let mockLocks: ReturnType<typeof createMockWebLocks>;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockLocks = createMockWebLocks();
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: mockLocks.request },
    });
    window.sessionStorage.clear();
    window.localStorage.clear();
    serverIdempotency.clear();
    serverProducts.clear();
    clearPendingAction('bulk_import_products_owner_1_chunk_0');
    clearPendingAction('bulk_import_products_owner_2_chunk_0');

    vi.spyOn(api, 'checkBatchIdempotency').mockImplementation(async (actionId: string) => {
      const hit = serverIdempotency.get(actionId);
      if (!hit) return { exists: false, status: 'not_found', actionId };
      return { exists: true, status: 'committed', actionId, payloadHash: hit.payloadHash };
    });
    vi.spyOn(api, 'localInvalidate').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('A) barrier: Tab A and Tab B both enter before either writes; only one runId is created and both receive the same runId', async () => {
    const rows = [{ name: 'Xi măng Barrier', sku: 'XMB' }];
    const fileSig = buildBulkImportFileSignature('products', 'owner_1', rows);

    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const tabAPromise = (async () => {
      await barrier;
      return startOrResumeImportRunAtomic({
        type: 'products',
        ownerId: 'owner_1',
        totalChunks: 1,
        fileSignature: fileSig,
      });
    })();

    const tabBPromise = (async () => {
      await barrier;
      return startOrResumeImportRunAtomic({
        type: 'products',
        ownerId: 'owner_1',
        totalChunks: 1,
        fileSignature: fileSig,
      });
    })();

    releaseBarrier();
    const [runA, runB] = await Promise.all([tabAPromise, tabBPromise]);
    expect(runA.runId).toBe(runB.runId);
  });

  it('B) concurrent same-file import from two tabs: only one action/product is created, second tab is blocked', async () => {
    let createdCount = 0;
    vi.spyOn(api, 'batchWrite').mockImplementation(async (ops, opts) => {
      serverIdempotency.set(opts!.idempotencyKey!, { payloadHash: await computeOperationsHash(ops), ownerId: 'owner_1' });
      for (const op of ops) {
        serverProducts.set(op.id!, op.data);
        createdCount++;
      }
      return { ok: true } as any;
    });

    const rows = [{ name: 'Thép Concurrent', sku: 'TC1' }];
    const fileSig = buildBulkImportFileSignature('products', 'owner_1', rows);
    const [runA, runB] = await Promise.all([
      startOrResumeImportRunAtomic({ type: 'products', ownerId: 'owner_1', totalChunks: 1, fileSignature: fileSig }),
      startOrResumeImportRunAtomic({ type: 'products', ownerId: 'owner_1', totalChunks: 1, fileSignature: fileSig }),
    ]);
    expect(runA.runId).toBe(runB.runId);

    let holdChunkA!: () => void;
    const chunkAStarted = new Promise<void>((resolve) => {
      // resolved inside Tab A's critical section
      (globalThis as any).__resolveChunkA = resolve;
    });
    const chunkARelease = new Promise<void>((resolve) => {
      holdChunkA = resolve;
    });

    const tabAExec = withBulkChunkExecutionLock(
      { type: 'products', ownerId: 'owner_1', runId: runA.runId, chunkIndex: 0, tabId: 'tab_A' },
      async () => {
        const prep = await prepareBulkImportChunkAction({
          type: 'products',
          ownerId: 'owner_1',
          chunkIndex: 0,
          runId: runA.runId,
          tabId: 'tab_A',
          rows: rows.map((rowData) => ({ rowData })),
        });
        (globalThis as any).__resolveChunkA();
        await chunkARelease;
        const docId = getBulkImportTargetDocId(prep.scope, prep.action!, 0, '');
        const ops: api.BatchWriteOperation[] = [
          { type: 'create', collection: 'products', id: docId, data: { name: 'Thép Concurrent' } },
        ];
        savePendingBatchOperations(prep.scope, ops);
        markPendingActionSubmitted(prep.scope);
        await api.batchWrite(ops, { idempotencyKey: prep.action!.actionId });
        await finalizeBulkImportChunk(prep.scope, 'products', 'owner_1', 0);
      },
    );

    await chunkAStarted;

    // Tab B tries concurrently on the same file/chunk -> immediately blocked by exclusive chunk Web Lock
    await expect(
      withBulkChunkExecutionLock(
        { type: 'products', ownerId: 'owner_1', runId: runB.runId, chunkIndex: 0, tabId: 'tab_B' },
        async () => {
          throw new Error('Should never enter Tab B critical section');
        },
      ),
    ).rejects.toThrow(PendingActionConflictError);

    holdChunkA();
    await tabAExec;

    expect(createdCount).toBe(1);
    expect(serverProducts.size).toBe(1);
  });

  it('C) two different runs for the same owner cannot bypass chunk execution lock', async () => {
    let releaseLock!: () => void;
    const lockEntered = new Promise<void>((resolve) => {
      (globalThis as any).__resolveLockC = resolve;
    });
    const lockHold = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    const runAHold = withBulkChunkExecutionLock(
      { type: 'products', ownerId: 'owner_1', runId: 'run_A', chunkIndex: 0, tabId: 'tab_A' },
      async () => {
        (globalThis as any).__resolveLockC();
        await lockHold;
      },
    );

    await lockEntered;

    // Different runId ('run_B') for same owner + type + chunkIndex 0 MUST be blocked
    await expect(
      withBulkChunkExecutionLock(
        { type: 'products', ownerId: 'owner_1', runId: 'run_B', chunkIndex: 0, tabId: 'tab_B' },
        async () => 'bypassed',
      ),
    ).rejects.toThrow(PendingActionConflictError);

    releaseLock();
    await runAHold;
  });

  it('D) request taking > 60 seconds keeps Web Lock & renews lease heartbeat so Tab B cannot take over', async () => {
    vi.useFakeTimers();

    let finishRequest!: () => void;
    const requestPromise = new Promise<void>((resolve) => {
      finishRequest = resolve;
    });

    const tabAWork = withBulkChunkExecutionLock(
      { type: 'products', ownerId: 'owner_1', runId: 'run_long', chunkIndex: 0, tabId: 'tab_A' },
      async () => {
        await requestPromise;
        return 'done';
      },
    );

    // Advance 75 seconds (> 60s LEASE_TTL_MS): heartbeat runs every 15s and Web Lock remains held
    await vi.advanceTimersByTimeAsync(75_000);

    const rawLease = window.localStorage.getItem('dunvex_bulk_import_lease:products:owner_1:0');
    expect(rawLease).toBeTruthy();
    const parsedLease = JSON.parse(rawLease!);
    expect(parsedLease.expiresAt).toBeGreaterThan(Date.now());

    // Tab B at t=75s STILL cannot take over!
    await expect(
      withBulkChunkExecutionLock(
        { type: 'products', ownerId: 'owner_1', runId: 'run_long', chunkIndex: 0, tabId: 'tab_B' },
        async () => 'stolen',
      ),
    ).rejects.toThrow(PendingActionConflictError);

    finishRequest();
    await expect(tabAWork).resolves.toBe('done');
  });

  it('E) when Tab A crashes mid-request, Tab B can only continue/recover using the exact old runId/actionId/operations', async () => {
    const rows = [{ name: 'SP Crash', sku: 'CR1' }];
    const fileSig = buildBulkImportFileSignature('products', 'owner_1', rows);
    const runA = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 1,
      fileSignature: fileSig,
    });

    let oldActionId = '';
    let oldDocId = '';
    await withBulkChunkExecutionLock(
      { type: 'products', ownerId: 'owner_1', runId: runA.runId, chunkIndex: 0, tabId: 'tab_A' },
      async () => {
        const prep = await prepareBulkImportChunkAction({
          type: 'products',
          ownerId: 'owner_1',
          chunkIndex: 0,
          runId: runA.runId,
          tabId: 'tab_A',
          rows: rows.map((rowData) => ({ rowData })),
        });
        oldActionId = prep.action!.actionId;
        oldDocId = getBulkImportTargetDocId(prep.scope, prep.action!, 0, '');
        savePendingBatchOperations(prep.scope, [
          { type: 'create', collection: 'products', id: oldDocId, data: { name: 'SP Crash' } },
        ]);
        markPendingActionSubmitted(prep.scope);
        // Simulate Tab A crash: release Web Lock abruptly while leaving localStorage intact
        mockLocks.simulateCrash('dunvex_bulk_chunk_exec:products:owner_1:0');
      },
    );

    // Tab B opens with empty sessionStorage
    window.sessionStorage.clear();

    // Tab B CANNOT start a new run
    expect(canStartNewImportRun('products', 'owner_1').allowed).toBe(false);
    await expect(
      startOrResumeImportRunAtomic({
        type: 'products',
        ownerId: 'owner_1',
        totalChunks: 1,
        fileSignature: fileSig,
        forceNewRun: true,
      }),
    ).rejects.toThrow(PendingActionConflictError);

    // Tab B resuming gets the EXACT old runId & actionId and replays the exact old operations
    const runB = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 1,
      fileSignature: fileSig,
    });
    expect(runB.runId).toBe(runA.runId);

    const batchSpy = vi.spyOn(api, 'batchWrite').mockImplementation(async (ops, opts) => {
      serverIdempotency.set(opts!.idempotencyKey!, { payloadHash: await computeOperationsHash(ops), ownerId: 'owner_1' });
      for (const op of ops) serverProducts.set(op.id!, op.data);
      return { ok: true } as any;
    });

    const res = await recoverPendingAction('bulk_import_products_owner_1_chunk_0', { allowReplay: true });
    expect(res.outcome).toBe('replayed_and_committed');
    expect(batchSpy).toHaveBeenCalledWith(
      [{ type: 'create', collection: 'products', id: oldDocId, data: { name: 'SP Crash' } }],
      { idempotencyKey: oldActionId },
    );
  });

  it('F) parallel updateBulkImportRunChunkStatusAtomic preserves both chunk 0 and chunk 1 statuses, and missing Web Locks fails closed', async () => {
    const rows = [
      { name: 'SP 0', sku: 'S0' },
      { name: 'SP 1', sku: 'S1' },
    ];
    const fileSig = buildBulkImportFileSignature('products', 'owner_1', rows);
    await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 2,
      fileSignature: fileSig,
    });

    await Promise.all([
      updateBulkImportRunChunkStatusAtomic('products', 'owner_1', 0, 'committed', 'act_0'),
      updateBulkImportRunChunkStatusAtomic('products', 'owner_1', 1, 'error', 'act_1'),
    ]);

    const run = getBulkImportRun('products', 'owner_1');
    expect(run?.chunkStatuses[0]).toBe('committed');
    expect(run?.chunkStatuses[1]).toBe('error');
    expect(run?.chunkActionIds?.[0]).toBe('act_0');
    expect(run?.chunkActionIds?.[1]).toBe('act_1');

    // Missing Web Locks API -> fail-closed before any batchWrite
    const batchSpy = vi.spyOn(api, 'batchWrite');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });

    await expect(
      startOrResumeImportRunAtomic({
        type: 'products',
        ownerId: 'owner_1',
        totalChunks: 1,
        fileSignature: 'sig_no_locks',
      }),
    ).rejects.toThrow(PendingPersistenceError);
    expect(batchSpy).not.toHaveBeenCalled();

    // Verify verifyPendingBulkRunOnServer + clearBulkImportRunAtomic remain safe once locks restored
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: mockLocks.request } });
    const verify = await verifyPendingBulkRunOnServer('products', 'owner_1');
    expect(verify.missingOperationsLocked).toBe(true);
    await expect(clearBulkImportRunAtomic('products', 'owner_1')).rejects.toThrow(PendingActionConflictError);
  });

  it('G) blocks new run and forceNewRun when run has pending chunks without actionIds (all pending or partial committed)', async () => {
    const fileA = [{ name: 'SP A1', sku: 'A1' }, { name: 'SP A2', sku: 'A2' }];
    const sigA = buildBulkImportFileSignature('products', 'owner_1', fileA);
    const sigB = buildBulkImportFileSignature('products', 'owner_1', [{ name: 'SP Khác', sku: 'B1' }]);

    // 1) New run with all chunks pending and NO actionIds yet
    const run1 = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 2,
      fileSignature: sigA,
    });
    expect(run1.chunkActionIds).toEqual({});
    expect(canStartNewImportRun('products', 'owner_1').allowed).toBe(false);

    // Same file resumes the exact same run
    const resumedSame = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 2,
      fileSignature: sigA,
    });
    expect(resumedSame.runId).toBe(run1.runId);

    // Different file is blocked
    await expect(
      startOrResumeImportRunAtomic({
        type: 'products',
        ownerId: 'owner_1',
        totalChunks: 1,
        fileSignature: sigB,
      }),
    ).rejects.toThrow(PendingActionConflictError);

    // forceNewRun is ALSO blocked while chunks are pending without actionIds
    await expect(
      startOrResumeImportRunAtomic({
        type: 'products',
        ownerId: 'owner_1',
        totalChunks: 2,
        fileSignature: sigA,
        forceNewRun: true,
      }),
    ).rejects.toThrow(PendingActionConflictError);

    // 2) Chunk 0 committed, chunk 1 still pending WITHOUT actionId
    await updateBulkImportRunChunkStatusAtomic('products', 'owner_1', 0, 'committed', 'act_0');
    expect(canStartNewImportRun('products', 'owner_1').allowed).toBe(false);

    const resumedPartial = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 2,
      fileSignature: sigA,
    });
    expect(resumedPartial.runId).toBe(run1.runId);

    await expect(
      startOrResumeImportRunAtomic({
        type: 'products',
        ownerId: 'owner_1',
        totalChunks: 1,
        fileSignature: sigB,
        forceNewRun: true,
      }),
    ).rejects.toThrow(PendingActionConflictError);

    // Original run is still intact
    expect(getBulkImportRun('products', 'owner_1')?.runId).toBe(run1.runId);

    // 3) Only after ALL chunks are committed can a new run be started
    await updateBulkImportRunChunkStatusAtomic('products', 'owner_1', 1, 'committed', 'act_1');
    expect(canStartNewImportRun('products', 'owner_1').allowed).toBe(true);

    const run2 = await startOrResumeImportRunAtomic({
      type: 'products',
      ownerId: 'owner_1',
      totalChunks: 2,
      fileSignature: sigA,
      forceNewRun: true,
    });
    expect(run2.runId).not.toBe(run1.runId);
  });
});
