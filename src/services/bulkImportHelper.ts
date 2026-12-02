import { isNativeApp } from '../utils/platform';
import * as api from './apiClient';
import {
  beginOrReuseAction,
  buildPayloadSignature,
  clearPendingAction,
  computeOperationsHash,
  getPendingAction,
  getStableActionDocId,
  listPendingActions,
  PendingActionConflictError,
  PendingPersistenceError,
  saveActionGeneratedId,
  type PendingActionRecord,
} from './actionIdempotency';

export type BulkImportChunkStatus = 'pending' | 'committed' | 'error' | 'conflict';

export interface BulkImportRunRecord {
  runId: string;
  type: 'customers' | 'products';
  ownerId: string;
  fileSignature: string;
  totalChunks: number;
  chunkStatuses: Record<number, BulkImportChunkStatus>;
  chunkActionIds?: Record<number, string>;
  createdAt: number;
  updatedAt: number;
}

export interface BulkImportChunkInput {
  type: 'customers' | 'products';
  ownerId: string;
  branchId?: string;
  warehouseId?: string;
  chunkIndex: number;
  runId: string;
  tabId?: string;
  rows: Array<{
    rowData: Record<string, any>;
    matchedExistingId?: string;
  }>;
}

export interface BulkChunkLease {
  tabId: string;
  runId: string;
  actionId: string;
  payloadSignature: string;
  expiresAt: number;
}

export const BULK_IMPORT_RUN_EVENT = 'dunvex:bulk-import-run-changed';
const RUN_STORAGE_PREFIX = 'dunvex_bulk_import_run:';
const LEASE_STORAGE_PREFIX = 'dunvex_bulk_import_lease:';
const LEASE_TTL_MS = 60_000;
const LEASE_HEARTBEAT_MS = 15_000;
const memoryRuns = new Map<string, BulkImportRunRecord>();

const CURRENT_TAB_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `tab_${crypto.randomUUID().slice(0, 8)}`
    : `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

export function getCurrentBulkTabId(): string {
  return CURRENT_TAB_ID;
}

function runStorageKey(type: 'customers' | 'products', ownerId: string): string {
  return `${RUN_STORAGE_PREFIX}${type}:${ownerId}`;
}

function runLockName(type: 'customers' | 'products', ownerId: string): string {
  return `dunvex_bulk_run_lock:${type}:${ownerId}`;
}

/**
 * Chunk execution lock is keyed by `type + ownerId + chunkIndex` (NOT `runId`)
 * so two different runs for the same owner cannot bypass mutual exclusion.
 */
function chunkExecLockName(
  type: 'customers' | 'products',
  ownerId: string,
  chunkIndex: number,
): string {
  return `dunvex_bulk_chunk_exec:${type}:${ownerId}:${chunkIndex}`;
}

function leaseStorageKey(
  type: 'customers' | 'products',
  ownerId: string,
  chunkIndex: number,
): string {
  return `${LEASE_STORAGE_PREFIX}${type}:${ownerId}:${chunkIndex}`;
}

function notifyRunChanged(): void {
  if (isNativeApp() || typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  try {
    window.dispatchEvent(new CustomEvent(BULK_IMPORT_RUN_EVENT));
  } catch {
    // Ignore in restricted environments
  }
}

function makeRunId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `run_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function getSharedLocalStorage(): Storage {
  if (typeof window === 'undefined') {
    throw new PendingPersistenceError();
  }
  let storage: Storage | undefined;
  try {
    storage = window.localStorage;
  } catch {
    throw new PendingPersistenceError();
  }
  if (!storage) {
    throw new PendingPersistenceError();
  }
  return storage;
}

function requireWebLocks(): LockManager {
  if (
    typeof navigator === 'undefined' ||
    !navigator.locks ||
    typeof navigator.locks.request !== 'function'
  ) {
    throw new PendingPersistenceError(
      'Trình duyệt không hỗ trợ Web Locks API để khóa đồng thời đa tab. Yêu cầu nhập liệu bị chặn để tránh ghi trùng.',
    );
  }
  return navigator.locks;
}

async function withRunExclusiveLock<T>(
  type: 'customers' | 'products',
  ownerId: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  if (isNativeApp()) return await fn();
  const locks = requireWebLocks();
  return locks.request(runLockName(type, ownerId), { mode: 'exclusive' }, async () => fn());
}

/**
 * Normalize ONLY the source import chunk (file/chunk contents, type, ownerId, branch/warehouse, chunkIndex).
 * Intentionally excludes dynamic `matchedExistingId` so server state changes between retries
 * never alter the source signature or trigger false PendingActionConflictError.
 */
export function normalizeBulkImportChunkPayload(input: Omit<BulkImportChunkInput, 'runId' | 'tabId'>) {
  return {
    type: input.type,
    ownerId: input.ownerId,
    branchId: input.branchId || '',
    warehouseId: input.warehouseId || '',
    chunkIndex: input.chunkIndex,
    rows: input.rows.map((r) => {
      const cleaned: Record<string, any> = {};
      for (const [k, v] of Object.entries(r.rowData || {})) {
        if (k.startsWith('_') && k.endsWith('_isMissing')) continue;
        cleaned[k] = typeof v === 'string' ? v.trim() : v;
      }
      return cleaned;
    }),
  };
}

export function buildBulkImportFileSignature(
  type: 'customers' | 'products',
  ownerId: string,
  rows: Array<Record<string, any>>,
): string {
  return buildPayloadSignature(
    normalizeBulkImportChunkPayload({
      type,
      ownerId,
      chunkIndex: -1,
      rows: rows.map((rowData) => ({ rowData })),
    }),
  );
}

async function computeSourceContentHash(signature: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const bytes = new TextEncoder().encode(signature);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < signature.length; i++) {
    const c = signature.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function getBulkImportRun(
  type: 'customers' | 'products',
  ownerId: string,
): BulkImportRunRecord | null {
  if (isNativeApp()) return null;
  const key = runStorageKey(type, ownerId);
  if (typeof window !== 'undefined') {
    try {
      const storage = window.localStorage;
      if (storage) {
        const raw = storage.getItem(key);
        if (!raw) {
          memoryRuns.delete(key);
          return null;
        }
        const parsed = JSON.parse(raw) as BulkImportRunRecord;
        if (parsed && parsed.runId && parsed.ownerId === ownerId && parsed.type === type) {
          memoryRuns.set(key, parsed);
          return parsed;
        }
      }
    } catch {
      // Fall through to memory fallback only if localStorage read throws
    }
  }
  return memoryRuns.get(key) || null;
}

/**
 * Persist import run state durably in shared cross-tab localStorage with read-back verification.
 * Fail-closed: throws PendingPersistenceError if localStorage is unavailable/blocked/full.
 */
export function saveBulkImportRun(record: BulkImportRunRecord): void {
  if (isNativeApp()) return;
  const key = runStorageKey(record.type, record.ownerId);
  const serialized = JSON.stringify(record);

  if (typeof window !== 'undefined') {
    const storage = getSharedLocalStorage();
    try {
      storage.setItem(key, serialized);
      const verify = storage.getItem(key);
      if (verify !== serialized) {
        throw new PendingPersistenceError();
      }
    } catch (err) {
      if (err instanceof PendingPersistenceError) throw err;
      throw new PendingPersistenceError();
    }
  }

  memoryRuns.set(key, record);
  notifyRunChanged();
}

function writeLeaseHeartbeat(params: {
  type: 'customers' | 'products';
  ownerId: string;
  runId: string;
  chunkIndex: number;
  actionId: string;
  payloadSignature: string;
  tabId: string;
}): void {
  if (isNativeApp() || typeof window === 'undefined') return;
  const storage = getSharedLocalStorage();
  const key = leaseStorageKey(params.type, params.ownerId, params.chunkIndex);
  const lease: BulkChunkLease = {
    tabId: params.tabId,
    runId: params.runId,
    actionId: params.actionId,
    payloadSignature: params.payloadSignature,
    expiresAt: Date.now() + LEASE_TTL_MS,
  };
  const serialized = JSON.stringify(lease);
  try {
    storage.setItem(key, serialized);
    if (storage.getItem(key) !== serialized) {
      throw new PendingPersistenceError();
    }
  } catch (err) {
    if (err instanceof PendingPersistenceError) throw err;
    throw new PendingPersistenceError();
  }
}

export function releaseBulkChunkLease(params: {
  type: 'customers' | 'products';
  ownerId: string;
  chunkIndex: number;
  tabId?: string;
}): void {
  if (isNativeApp() || typeof window === 'undefined') return;
  const tabId = params.tabId || CURRENT_TAB_ID;
  const key = leaseStorageKey(params.type, params.ownerId, params.chunkIndex);
  try {
    const storage = window.localStorage;
    if (!storage) return;
    const raw = storage.getItem(key);
    if (!raw) return;
    const existing = JSON.parse(raw) as BulkChunkLease;
    if (existing.tabId === tabId) {
      storage.removeItem(key);
    }
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Execute a chunk critical section (preparing operations + POST/batch.commit + finalizing)
 * under an atomic cross-tab Web Lock (`dunvex_bulk_chunk_exec:${type}:${ownerId}:${chunkIndex}`).
 * Also maintains a heartbeat on the localStorage lease every 15s so long (>60s) requests
 * never lose ownership. Fail-closed if Web Locks API or localStorage is unavailable.
 */
export async function withBulkChunkExecutionLock<T>(
  params: {
    type: 'customers' | 'products';
    ownerId: string;
    runId: string;
    chunkIndex: number;
    actionId?: string;
    payloadSignature?: string;
    tabId?: string;
  },
  fn: () => Promise<T>,
): Promise<T> {
  if (isNativeApp()) return fn();
  const locks = requireWebLocks();
  const tabId = params.tabId || CURRENT_TAB_ID;
  const scope = `bulk_import_${params.type}_${params.ownerId}_chunk_${params.chunkIndex}`;

  return locks.request(
    chunkExecLockName(params.type, params.ownerId, params.chunkIndex),
    { mode: 'exclusive', ifAvailable: true },
    async (lock) => {
      if (!lock) {
        throw new PendingActionConflictError(
          scope,
          params.actionId || params.runId,
        );
      }

      writeLeaseHeartbeat({
        type: params.type,
        ownerId: params.ownerId,
        runId: params.runId,
        chunkIndex: params.chunkIndex,
        actionId: params.actionId || params.runId,
        payloadSignature: params.payloadSignature || '',
        tabId,
      });

      const heartbeatTimer = setInterval(() => {
        try {
          writeLeaseHeartbeat({
            type: params.type,
            ownerId: params.ownerId,
            runId: params.runId,
            chunkIndex: params.chunkIndex,
            actionId: params.actionId || params.runId,
            payloadSignature: params.payloadSignature || '',
            tabId,
          });
        } catch {
          // Heartbeat best-effort while Web Lock itself remains held by the browser
        }
      }, LEASE_HEARTBEAT_MS);

      try {
        return await fn();
      } finally {
        clearInterval(heartbeatTimer);
        releaseBulkChunkLease({
          type: params.type,
          ownerId: params.ownerId,
          chunkIndex: params.chunkIndex,
          tabId,
        });
      }
    },
  );
}

export function canStartNewImportRun(
  type: 'customers' | 'products',
  ownerId: string,
): { allowed: boolean; reason?: string; unresolvedCount: number } {
  if (isNativeApp()) return { allowed: true, unresolvedCount: 0 };
  const prefix = `bulk_import_${type}_${ownerId}_`;
  const pending = listPendingActions([prefix]);
  const submittedOrUnknown = pending.filter((p) => p.record.submissionState === 'submitted_or_unknown');
  if (submittedOrUnknown.length > 0) {
    return {
      allowed: false,
      unresolvedCount: submittedOrUnknown.length,
      reason: `Còn ${submittedOrUnknown.length} chunk ở trạng thái đã/có thể đã gửi (submitted_or_unknown). Vui lòng kiểm tra trạng thái trên máy chủ trước khi bắt đầu lần import mới.`,
    };
  }
  if (pending.length > 0) {
    return {
      allowed: false,
      unresolvedCount: pending.length,
      reason: `Còn ${pending.length} chunk đang chờ xử lý. Vui lòng tiếp tục hoặc hủy bản nháp chưa gửi trước khi bắt đầu lần import mới.`,
    };
  }
  const run = getBulkImportRun(type, ownerId);
  if (run) {
    const chunkCount = Math.max(run.totalChunks || 0, Object.keys(run.chunkStatuses || {}).length);
    const nonCommittedStatuses: BulkImportChunkStatus[] = [];
    for (let i = 0; i < chunkCount; i++) {
      const st = run.chunkStatuses?.[i] || 'pending';
      if (st !== 'committed') {
        nonCommittedStatuses.push(st);
      }
    }
    if (nonCommittedStatuses.some((s) => s === 'conflict')) {
      return {
        allowed: false,
        unresolvedCount: nonCommittedStatuses.filter((s) => s === 'conflict').length,
        reason: 'Lần import trước có chunk bị xung đột (IDEMPOTENCY_CONFLICT). Vui lòng đối chiếu trước khi tạo lần import mới.',
      };
    }
    if (nonCommittedStatuses.length > 0 || chunkCount === 0) {
      return {
        allowed: false,
        unresolvedCount: nonCommittedStatuses.length || 1,
        reason: `Phiên ${run.runId} chưa hoàn tất (còn ${nonCommittedStatuses.length || 1} chunk ở trạng thái chờ/lỗi). Vui lòng tiếp tục phiên hiện tại cho đến khi mọi chunk hoàn tất trước khi bắt đầu lần import mới.`,
      };
    }
  }
  return { allowed: true, unresolvedCount: 0 };
}

export async function clearBulkImportRunAtomic(
  type: 'customers' | 'products',
  ownerId: string,
): Promise<void> {
  if (isNativeApp()) return;
  await withRunExclusiveLock(type, ownerId, () => {
    const check = canStartNewImportRun(type, ownerId);
    if (!check.allowed) {
      const prefix = `bulk_import_${type}_${ownerId}_`;
      const first = listPendingActions([prefix])[0];
      throw new PendingActionConflictError(first?.scope || prefix, first?.record.actionId || 'pending_run');
    }
    const key = runStorageKey(type, ownerId);
    memoryRuns.delete(key);
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // Ignore storage removal errors
      }
    }
    notifyRunChanged();
  });
}

/**
 * Atomically start or resume an import run under `dunvex_bulk_run_lock:${type}:${ownerId}`.
 * Re-reads BulkImportRunRecord and runs `canStartNewImportRun` inside the exclusive Web Lock
 * so two tabs starting concurrently receive the same runId or one is blocked cleanly.
 */
export async function startOrResumeImportRunAtomic(params: {
  type: 'customers' | 'products';
  ownerId: string;
  totalChunks: number;
  fileSignature: string;
  forceNewRun?: boolean;
}): Promise<BulkImportRunRecord> {
  const { type, ownerId, totalChunks, fileSignature, forceNewRun = false } = params;
  return withRunExclusiveLock(type, ownerId, () => {
    const existing = getBulkImportRun(type, ownerId);

    if (existing && !forceNewRun && existing.fileSignature === fileSignature) {
      const allCommitted =
        existing.totalChunks > 0 &&
        Array.from({ length: existing.totalChunks }, (_, idx) => existing.chunkStatuses[idx]).every(
          (s) => s === 'committed',
        );
      if (!allCommitted) {
        return existing;
      }
    }

    const guard = canStartNewImportRun(type, ownerId);
    if (!guard.allowed) {
      const prefix = `bulk_import_${type}_${ownerId}_`;
      const first = listPendingActions([prefix])[0];
      throw new PendingActionConflictError(
        first?.scope || prefix,
        first?.record.actionId || existing?.runId || 'unresolved_run',
      );
    }

    if (existing && !forceNewRun && existing.fileSignature !== fileSignature) {
      const hasUnfinished = Object.values(existing.chunkStatuses || {}).some(
        (st) => st === 'error' || st === 'conflict',
      );
      if (hasUnfinished) {
        throw new PendingActionConflictError(`bulk_import_${type}_${ownerId}`, existing.runId);
      }
    }

    const chunkStatuses: Record<number, BulkImportChunkStatus> = {};
    for (let i = 0; i < totalChunks; i++) {
      chunkStatuses[i] = 'pending';
    }
    const now = Date.now();
    const next: BulkImportRunRecord = {
      runId: makeRunId(),
      type,
      ownerId,
      fileSignature,
      totalChunks,
      chunkStatuses,
      chunkActionIds: {},
      createdAt: now,
      updatedAt: now,
    };
    saveBulkImportRun(next);
    return next;
  });
}

function mergeChunkStatusSync(
  type: 'customers' | 'products',
  ownerId: string,
  chunkIndex: number,
  status: BulkImportChunkStatus,
  actionId?: string,
): BulkImportRunRecord | null {
  if (isNativeApp()) return null;
  const run = getBulkImportRun(type, ownerId);
  if (!run) return null;
  const nextActionIds = { ...(run.chunkActionIds || {}) };
  if (actionId) nextActionIds[chunkIndex] = actionId;
  const next: BulkImportRunRecord = {
    ...run,
    chunkStatuses: {
      ...run.chunkStatuses,
      [chunkIndex]: status,
    },
    chunkActionIds: nextActionIds,
    updatedAt: Date.now(),
  };
  saveBulkImportRun(next);
  return next;
}

/**
 * Atomically update a single chunk's status under the run-level Web Lock
 * so parallel updates to different chunks never overwrite each other.
 */
export async function updateBulkImportRunChunkStatusAtomic(
  type: 'customers' | 'products',
  ownerId: string,
  chunkIndex: number,
  status: BulkImportChunkStatus,
  actionId?: string,
): Promise<BulkImportRunRecord | null> {
  if (isNativeApp()) return null;
  return withRunExclusiveLock(type, ownerId, () =>
    mergeChunkStatusSync(type, ownerId, chunkIndex, status, actionId),
  );
}

export function getBulkImportRunSummary(
  type: 'customers' | 'products',
  ownerId: string,
) {
  const run = getBulkImportRun(type, ownerId);
  const prefix = `bulk_import_${type}_${ownerId}_`;
  const pendingActions = listPendingActions([prefix]);
  const unresolvedSubmittedCount = pendingActions.filter(
    (p) => p.record.submissionState === 'submitted_or_unknown',
  ).length;

  let committed = 0;
  let pending = 0;
  let error = 0;
  let conflict = 0;

  if (run) {
    for (let i = 0; i < run.totalChunks; i++) {
      const st = run.chunkStatuses[i] || 'pending';
      if (st === 'committed') committed++;
      else if (st === 'error') error++;
      else if (st === 'conflict') conflict++;
      else pending++;
    }
  } else if (pendingActions.length > 0) {
    pending = pendingActions.length;
  }

  const guard = canStartNewImportRun(type, ownerId);

  return {
    run,
    committed,
    pending,
    error,
    conflict,
    pendingActionsCount: pendingActions.length,
    unresolvedSubmittedCount,
    canStartNew: guard.allowed,
    blockReason: guard.reason,
  };
}

export async function verifyPendingBulkRunOnServer(
  type: 'customers' | 'products',
  ownerId: string,
): Promise<{
  committedCount: number;
  missingOperationsLocked: boolean;
  readyToReplayCount: number;
  conflictCount: number;
  errorCount: number;
  message: string;
}> {
  const run = getBulkImportRun(type, ownerId);
  const prefix = `bulk_import_${type}_${ownerId}_`;
  const pendingList = listPendingActions([prefix]);
  const pendingByScope = new Map(pendingList.map((p) => [p.scope, p.record]));

  const targets: Array<{ chunkIndex: number; scope: string; actionId: string; record?: PendingActionRecord }> = [];
  if (run) {
    for (let i = 0; i < run.totalChunks; i++) {
      if (run.chunkStatuses[i] === 'committed') continue;
      const scope = `${prefix}chunk_${i}`;
      const rec = pendingByScope.get(scope);
      const actionId = rec?.actionId || run.chunkActionIds?.[i];
      if (actionId) {
        targets.push({ chunkIndex: i, scope, actionId, record: rec });
      }
    }
  } else {
    for (const { scope, record } of pendingList) {
      const match = scope.match(/_chunk_(\d+)$/);
      const idx = match ? Number(match[1]) : 0;
      targets.push({ chunkIndex: idx, scope, actionId: record.actionId, record });
    }
  }

  let committedCount = 0;
  let missingOperationsLocked = false;
  let readyToReplayCount = 0;
  let conflictCount = 0;
  let errorCount = 0;

  for (const t of targets) {
    try {
      const st = await api.checkBatchIdempotency(t.actionId);
      if (st.status === 'committed') {
        if (t.record?.operations?.length && st.payloadHash) {
          const localHash = await computeOperationsHash(t.record.operations);
          if (localHash && localHash !== st.payloadHash) {
            conflictCount++;
            await updateBulkImportRunChunkStatusAtomic(type, ownerId, t.chunkIndex, 'conflict', t.actionId);
            continue;
          }
        }
        clearPendingAction(t.scope);
        await updateBulkImportRunChunkStatusAtomic(type, ownerId, t.chunkIndex, 'committed', t.actionId);
        committedCount++;
      } else if (t.record?.operations && t.record.operations.length > 0) {
        readyToReplayCount++;
      } else {
        missingOperationsLocked = true;
      }
    } catch {
      errorCount++;
    }
  }

  let message = 'Đã kiểm tra trạng thái phiên import trên máy chủ.';
  if (conflictCount > 0) {
    message = 'Phát hiện xung đột nội dung thao tác (IDEMPOTENCY_CONFLICT). Giữ nguyên khóa để đối chiếu.';
  } else if (missingOperationsLocked) {
    message =
      'Thao tác chưa được ghi nhận trên máy chủ nhưng thiếu snapshot lệnh ở tab này. Vui lòng tiếp tục ở tab cũ hoặc đối chiếu thủ công; không thể bỏ qua để tạo phiên mới.';
  } else if (committedCount > 0 && readyToReplayCount === 0 && errorCount === 0) {
    message = `Máy chủ xác nhận ${committedCount} chunk đã được lưu thành công. Dữ liệu đã được cập nhật.`;
  } else if (errorCount > 0) {
    message = 'Không thể kết nối máy chủ để kiểm tra một số chunk. Giữ nguyên trạng thái chờ.';
  }

  return {
    committedCount,
    missingOperationsLocked,
    readyToReplayCount,
    conflictCount,
    errorCount,
    message,
  };
}

export interface PreparedBulkChunkResult {
  scope: string;
  signature: string;
  alreadyCommitted: boolean;
  verifiedByServer: boolean;
  action: PendingActionRecord | null;
}

/**
 * Prepare or resume a bulk import chunk within a specific `runId`.
 * Should be called inside `withBulkChunkExecutionLock` during live import execution.
 */
export async function prepareBulkImportChunkAction(
  input: BulkImportChunkInput,
): Promise<PreparedBulkChunkResult> {
  const normalized = normalizeBulkImportChunkPayload(input);
  const signature = buildPayloadSignature(normalized);
  const scope = `bulk_import_${input.type}_${input.ownerId}_chunk_${input.chunkIndex}`;
  const contentHash = await computeSourceContentHash(signature);
  const deterministicActionId = `${scope}:${input.runId}:${contentHash.slice(0, 16)}`;

  await updateBulkImportRunChunkStatusAtomic(
    input.type,
    input.ownerId,
    input.chunkIndex,
    'pending',
    deterministicActionId,
  );

  if (!isNativeApp()) {
    try {
      const serverStatus = await api.checkBatchIdempotency(deterministicActionId);
      if (serverStatus.status === 'committed') {
        const existingPending = getPendingAction(scope);
        if (
          existingPending &&
          existingPending.actionId === deterministicActionId &&
          Array.isArray(existingPending.operations) &&
          existingPending.operations.length > 0 &&
          serverStatus.payloadHash
        ) {
          const localHash = await computeOperationsHash(existingPending.operations);
          if (localHash && localHash !== serverStatus.payloadHash) {
            await updateBulkImportRunChunkStatusAtomic(
              input.type,
              input.ownerId,
              input.chunkIndex,
              'conflict',
              deterministicActionId,
            );
            const err: any = new Error(
              'Mã thao tác import đã tồn tại với nội dung khác trên máy chủ (IDEMPOTENCY_CONFLICT).',
            );
            err.code = 'IDEMPOTENCY_CONFLICT';
            throw err;
          }
        }
        if (existingPending?.actionId === deterministicActionId) {
          clearPendingAction(scope);
        }
        await updateBulkImportRunChunkStatusAtomic(
          input.type,
          input.ownerId,
          input.chunkIndex,
          'committed',
          deterministicActionId,
        );
        return {
          scope,
          signature,
          alreadyCommitted: true,
          verifiedByServer: true,
          action: null,
        };
      }
    } catch (err: any) {
      if (err?.code === 'IDEMPOTENCY_CONFLICT') throw err;
    }
  }

  const action = beginOrReuseAction(scope, { runId: input.runId, normalized }, { deterministicActionId });
  return {
    scope,
    signature,
    alreadyCommitted: false,
    verifiedByServer: false,
    action,
  };
}

export function resolveBulkImportRowTarget(
  scope: string,
  action: PendingActionRecord,
  rowIndex: number,
  matchedExistingId?: string,
): { targetDocId: string; isUpdate: boolean } {
  const targetKey = `target_${rowIndex}`;
  const modeKey = `mode_${rowIndex}`;

  const savedTarget = action.generatedIds[targetKey];
  if (savedTarget) {
    return {
      targetDocId: savedTarget,
      isUpdate: action.generatedIds[modeKey] === 'update',
    };
  }

  const isUpdate = Boolean(matchedExistingId);
  const targetDocId = matchedExistingId || getStableActionDocId(scope, action, `doc_${rowIndex}`);
  saveActionGeneratedId(scope, action, targetKey, targetDocId);
  saveActionGeneratedId(scope, action, modeKey, isUpdate ? 'update' : 'create');

  return { targetDocId, isUpdate };
}

export function getBulkImportTargetDocId(
  scope: string,
  action: PendingActionRecord,
  rowIndex: number,
  matchedExistingId?: string,
): string {
  return resolveBulkImportRowTarget(scope, action, rowIndex, matchedExistingId).targetDocId;
}

export async function finalizeBulkImportChunk(
  scope: string,
  type: 'customers' | 'products',
  ownerId: string,
  chunkIndex: number,
): Promise<void> {
  clearPendingAction(scope);
  await updateBulkImportRunChunkStatusAtomic(type, ownerId, chunkIndex, 'committed');
}
