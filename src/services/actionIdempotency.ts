import { isNativeApp } from '../utils/platform';
import * as api from './apiClient';
import type { BatchWriteOperation } from './apiClient';

export type PendingSubmissionState = 'prepared' | 'submitted_or_unknown';

export interface PendingActionRecord {
  actionId: string;
  payloadSignature: string;
  fixedTimestamp: string;
  generatedIds: Record<string, string>;
  operations?: BatchWriteOperation[];
  submissionState: PendingSubmissionState;
  createdAt: number;
}

export type BatchErrorCategory =
  | 'PENDING_ACTION_CONFLICT'
  | 'PENDING_PERSISTENCE_FAILED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'STOCK_CONFLICT'
  | 'INSUFFICIENT_STOCK'
  | 'NETWORK_OR_UNKNOWN';

export class PendingPersistenceError extends Error {
  code = 'PENDING_PERSISTENCE_FAILED' as const;
  status = 0;

  constructor(
    message = 'Không thể lưu trạng thái an toàn vào bộ nhớ trình duyệt (sessionStorage bị chặn hoặc hết dung lượng). Yêu cầu chưa được gửi lên máy chủ; vui lòng bật quyền lưu trữ của trình duyệt hoặc giải phóng bộ nhớ rồi thử lại.',
  ) {
    super(message);
    this.name = 'PendingPersistenceError';
  }
}

export class PendingActionConflictError extends Error {
  code = 'PENDING_ACTION_CONFLICT' as const;
  status = 409;
  scope: string;
  existingActionId: string;

  constructor(scope: string, existingActionId: string) {
    super(
      `Thao tác trước đó (${existingActionId}) vẫn đang chờ xác nhận trạng thái từ máy chủ. Vui lòng kiểm tra/khôi phục trước khi tạo thao tác mới.`,
    );
    this.name = 'PendingActionConflictError';
    this.scope = scope;
    this.existingActionId = existingActionId;
  }
}

const memoryActions = new Map<string, PendingActionRecord>();
const inFlightRecoveries = new Map<string, Promise<RecoverPendingOutcome>>();
const STORAGE_PREFIX = 'dunvex_pending_action:';
export const PENDING_ACTION_EVENT = 'dunvex:pending-action-changed';

function notifyPendingChanged(): void {
  if (isNativeApp() || typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return;
  }
  try {
    window.dispatchEvent(new CustomEvent(PENDING_ACTION_EVENT));
  } catch {
    // Ignore in restricted environments
  }
}

function isSharedCrossTabScope(scope: string): boolean {
  return scope.startsWith('bulk_import_');
}

function getStorageForScope(scope: string): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return isNativeApp() || isSharedCrossTabScope(scope) ? window.localStorage : window.sessionStorage;
  } catch {
    return undefined;
  }
}

function canUseStorage(kind: 'session' | 'local'): boolean {
  try {
    if (typeof window === 'undefined') return false;
    if (isNativeApp()) return kind === 'local' && Boolean(window.localStorage);
    return Boolean(kind === 'local' ? window.localStorage : window.sessionStorage);
  } catch {
    return false;
  }
}

function canonicalizeForHash(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (Array.isArray(val)) return val.map(canonicalizeForHash);
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      out[k] = canonicalizeForHash((val as Record<string, unknown>)[k]);
    }
    return out;
  }
  return val;
}

export async function computeOperationsHash(operations: BatchWriteOperation[]): Promise<string> {
  const json = JSON.stringify(canonicalizeForHash(operations));
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const bytes = new TextEncoder().encode(json);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return '';
}

function sanitizeOperations(ops: BatchWriteOperation[]): BatchWriteOperation[] {
  const forbiddenKeys = new Set(['token', 'authorization', 'apikey', 'x-api-key', 'password']);
  const scrub = (val: unknown): unknown => {
    if (val === null || val === undefined) return val;
    if (Array.isArray(val)) return val.map(scrub);
    if (typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (forbiddenKeys.has(k.toLowerCase())) continue;
        out[k] = scrub(v);
      }
      return out;
    }
    return val;
  };
  return ops.map((op) => scrub(op) as BatchWriteOperation);
}

export function getPendingAction(scope: string): PendingActionRecord | null {
  const storage = getStorageForScope(scope);
  if (storage) {
    try {
      const raw = storage.getItem(`${STORAGE_PREFIX}${scope}`);
      if (!raw) {
        if (isSharedCrossTabScope(scope)) {
          memoryActions.delete(scope);
          return null;
        }
      } else {
        const parsed = JSON.parse(raw) as PendingActionRecord;
        if (parsed && parsed.actionId && parsed.payloadSignature) {
          if (parsed.submissionState !== 'prepared') {
            parsed.submissionState = 'submitted_or_unknown';
          }
          memoryActions.set(scope, parsed);
          return parsed;
        }
      }
    } catch {
      // Ignore malformed storage
    }
  }
  return memoryActions.get(scope) || null;
}

export function listPendingActions(scopePrefixes?: string[]): Array<{ scope: string; record: PendingActionRecord }> {
  if (isNativeApp()) return [];
  const found = new Map<string, PendingActionRecord>();

  const scanStorage = (storage: Storage) => {
    try {
      const len = storage.length || 0;
      for (let i = 0; i < len; i++) {
        const key = storage.key(i);
        if (!key || !key.startsWith(STORAGE_PREFIX)) continue;
        const scope = key.slice(STORAGE_PREFIX.length);
        const raw = storage.getItem(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw) as PendingActionRecord;
        if (parsed?.actionId) {
          if (parsed.submissionState !== 'prepared') {
            parsed.submissionState = 'submitted_or_unknown';
          }
          found.set(scope, parsed);
        }
      }
    } catch {
      // Ignore storage iteration issues
    }
  };

  if (canUseStorage('session')) scanStorage(window.sessionStorage);
  if (canUseStorage('local')) scanStorage(window.localStorage);

  for (const [scope, rec] of memoryActions.entries()) {
    if (!found.has(scope)) found.set(scope, rec);
  }

  const entries = Array.from(found.entries()).map(([scope, record]) => ({ scope, record }));
  if (!scopePrefixes || scopePrefixes.length === 0) return entries;
  return entries.filter((e) => scopePrefixes.some((p) => e.scope === p || e.scope.startsWith(p)));
}

function writeStoredAction(scope: string, record: PendingActionRecord): void {
  const serialized = JSON.stringify(record);

  if (typeof window !== 'undefined') {
    let storage: Storage | undefined;
    try {
      storage = isNativeApp() || isSharedCrossTabScope(scope) ? window.localStorage : window.sessionStorage;
    } catch {
      if (isNativeApp()) {
        memoryActions.set(scope, record);
        return;
      }
      throw new PendingPersistenceError();
    }
    if (!storage) {
      if (isNativeApp()) {
        memoryActions.set(scope, record);
        return;
      }
      throw new PendingPersistenceError();
    }
    try {
      const storageKey = `${STORAGE_PREFIX}${scope}`;
      storage.setItem(storageKey, serialized);
      const verify = storage.getItem(storageKey);
      if (verify !== serialized) {
        throw new PendingPersistenceError();
      }
    } catch (err) {
      if (err instanceof PendingPersistenceError) throw err;
      throw new PendingPersistenceError();
    }
  }

  memoryActions.set(scope, record);
  notifyPendingChanged();
}

export function clearPendingAction(scope: string): void {
  memoryActions.delete(scope);
  const storage = getStorageForScope(scope);
  if (storage) {
    try {
      storage.removeItem(`${STORAGE_PREFIX}${scope}`);
    } catch {
      // Ignore storage errors
    }
  }
  notifyPendingChanged();
}

export function savePendingBatchOperations(scope: string, operations: BatchWriteOperation[]): void {
  const existing = getPendingAction(scope);
  if (!existing) {
    throw new PendingPersistenceError('Không tìm thấy bản ghi pending để lưu snapshot lệnh trước khi gửi.');
  }
  const next: PendingActionRecord = {
    ...existing,
    operations: sanitizeOperations(operations),
  };
  writeStoredAction(scope, next);
}

export function markPendingActionSubmitted(scope: string): void {
  const existing = getPendingAction(scope);
  if (!existing) {
    throw new PendingPersistenceError('Không tìm thấy bản ghi pending để đánh dấu trạng thái đã gửi.');
  }
  const next: PendingActionRecord = {
    ...existing,
    submissionState: 'submitted_or_unknown',
  };
  writeStoredAction(scope, next);
}

export function canDiscardPendingAction(record: PendingActionRecord | null | undefined): boolean {
  return Boolean(record && record.submissionState === 'prepared');
}

export function buildPayloadSignature(payload: unknown): string {
  return JSON.stringify(canonicalizeForHash(payload));
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Begin a user action or reuse the exact same actionId, fixedTimestamp, and generatedIds
 * when retrying the same payload.
 * If a DIFFERENT payload is submitted while an unverified pending action exists in `scope`,
 * throws PendingActionConflictError instead of silently replacing the pending actionId.
 */
export function beginOrReuseAction(
  scope: string,
  payload: unknown,
  options?: { deterministicActionId?: string },
): PendingActionRecord {
  const payloadSignature = buildPayloadSignature(payload);
  const nextActionId = options?.deterministicActionId || `${scope}:${makeUuid()}`;

  const existing = getPendingAction(scope);
  if (existing) {
    if (existing.payloadSignature === payloadSignature) {
      return existing;
    }
    throw new PendingActionConflictError(scope, existing.actionId);
  }

  const record: PendingActionRecord = {
    actionId: nextActionId,
    payloadSignature,
    fixedTimestamp: new Date().toISOString(),
    generatedIds: {},
    submissionState: 'prepared',
    createdAt: Date.now(),
  };
  writeStoredAction(scope, record);
  return record;
}

/**
 * Persist a deterministic or initial target ID under `action.generatedIds[slotKey]`
 * so retries never recompute or overwrite the initial target mapping.
 */
export function saveActionGeneratedId(
  scope: string,
  action: PendingActionRecord,
  slotKey: string,
  value: string,
): string {
  if (!action.generatedIds[slotKey]) {
    action.generatedIds[slotKey] = value;
    writeStoredAction(scope, action);
  }
  return action.generatedIds[slotKey];
}

/**
 * Retrieve a stable document ID for a named slot within a pending action,
 * persisting it so retries never generate a new UUID for the same doc.
 */
export function getStableActionDocId(
  scope: string,
  action: PendingActionRecord,
  slotKey: string,
): string {
  if (!action.generatedIds[slotKey]) {
    action.generatedIds[slotKey] = `${action.actionId.replace(/[^a-zA-Z0-9_-]/g, '_')}_${slotKey}_${makeUuid().slice(0, 8)}`;
    writeStoredAction(scope, action);
  }
  return action.generatedIds[slotKey];
}

export function classifyBatchError(err: any): {
  category: BatchErrorCategory;
  shouldClearPending: boolean;
  message: string;
} {
  const code = String(err?.code || '').trim();
  const msg = String(err?.message || '');

  if (code === 'PENDING_PERSISTENCE_FAILED') {
    return {
      category: 'PENDING_PERSISTENCE_FAILED',
      shouldClearPending: false,
      message: msg || 'Không thể lưu trạng thái an toàn vào trình duyệt. Vui lòng bật quyền lưu trữ hoặc giải phóng bộ nhớ.',
    };
  }
  if (code === 'PENDING_ACTION_CONFLICT') {
    return {
      category: 'PENDING_ACTION_CONFLICT',
      shouldClearPending: false,
      message: msg || 'Đang có thao tác trước đó chưa xác nhận trạng thái. Vui lòng kiểm tra/khôi phục trước.',
    };
  }
  if (code === 'IDEMPOTENCY_CONFLICT' || msg.includes('Idempotency key')) {
    return {
      category: 'IDEMPOTENCY_CONFLICT',
      shouldClearPending: false,
      message: 'Mã thao tác đã tồn tại với nội dung khác trên máy chủ. Không tự xóa; vui lòng kiểm tra lại dữ liệu.',
    };
  }
  if (code === 'STOCK_CONFLICT' || msg.includes('STOCK_CONFLICT') || msg.includes('đã thay đổi')) {
    return {
      category: 'STOCK_CONFLICT',
      shouldClearPending: true,
      message: msg || 'Tồn kho đã thay đổi từ phiên khác. Vui lòng tải lại sản phẩm trước khi lưu.',
    };
  }
  if (code === 'INSUFFICIENT_STOCK' || msg.includes('INSUFFICIENT_STOCK') || msg.includes('không đủ')) {
    return {
      category: 'INSUFFICIENT_STOCK',
      shouldClearPending: true,
      message: msg || 'Tồn kho hiện tại không đủ để hoàn tất đơn hàng.',
    };
  }
  return {
    category: 'NETWORK_OR_UNKNOWN',
    shouldClearPending: false,
    message: msg || 'Lỗi kết nối hoặc máy chủ. Thao tác được giữ nguyên mã để thử lại an toàn.',
  };
}

export type RecoverPendingOutcome =
  | { outcome: 'none' }
  | { outcome: 'already_committed'; actionId: string; message: string }
  | { outcome: 'replayed_and_committed'; actionId: string; message: string }
  | { outcome: 'awaiting_user_confirmation'; actionId: string; message: string }
  | { outcome: 'missing_operations'; actionId: string; serverStatus: 'committed' | 'not_found'; message: string }
  | { outcome: 'idempotency_conflict'; actionId: string; message: string }
  | { outcome: 'check_failed'; actionId: string; message: string };

export interface RecoverOptions {
  /** If true (default), replays uncommitted operations immediately when user triggers recovery. If false, stops at awaiting_user_confirmation. */
  allowReplay?: boolean;
}

/**
 * Recover a pending Web action after page reload or network timeout by checking
 * the server's idempotency status endpoint before deciding to clear or replay.
 * Deduplicates concurrent clicks on the same scope via `inFlightRecoveries`.
 */
export async function recoverPendingAction(
  scope: string,
  options: RecoverOptions = { allowReplay: true },
): Promise<RecoverPendingOutcome> {
  if (isNativeApp()) return { outcome: 'none' };

  const existingInFlight = inFlightRecoveries.get(scope);
  if (existingInFlight) {
    return existingInFlight;
  }

  const run = (async (): Promise<RecoverPendingOutcome> => {
    const pending = getPendingAction(scope);
    if (!pending) return { outcome: 'none' };

    let status: api.IdempotencyStatusResponse;
    try {
      status = await api.checkBatchIdempotency(pending.actionId);
    } catch (err: any) {
      // Keep pending intact on network / auth errors
      return {
        outcome: 'check_failed',
        actionId: pending.actionId,
        message: err?.message
          ? `Không thể kiểm tra trạng thái trên máy chủ (${err.message}). Thao tác vẫn được giữ nguyên để thử lại.`
          : 'Không thể kết nối máy chủ để kiểm tra. Vui lòng kiểm tra mạng và thử lại.',
      };
    }

    if (status.status === 'committed') {
      if (Array.isArray(pending.operations) && pending.operations.length > 0 && status.payloadHash) {
        const localHash = await computeOperationsHash(pending.operations);
        if (localHash && localHash !== status.payloadHash) {
          return {
            outcome: 'idempotency_conflict',
            actionId: pending.actionId,
            message: 'Mã thao tác đã được dùng cho dữ liệu khác trên máy chủ (IDEMPOTENCY_CONFLICT). Không tự xóa; vui lòng đối chiếu lại danh sách.',
          };
        }
      }

      if (!Array.isArray(pending.operations) || pending.operations.length === 0) {
        clearPendingAction(scope);
        return {
          outcome: 'missing_operations',
          actionId: pending.actionId,
          serverStatus: 'committed',
          message: 'Máy chủ xác nhận thao tác đã được lưu trước đó (không có snapshot chi tiết). Vui lòng tải lại dữ liệu để đối chiếu.',
        };
      }

      clearPendingAction(scope);
      const cols = Array.from(new Set(pending.operations.map((o) => o.collection)));
      cols.forEach((c) => api.localInvalidate(c));
      return {
        outcome: 'already_committed',
        actionId: pending.actionId,
        message: 'Thao tác trước đó đã được lưu thành công trên máy chủ. Dữ liệu đã được làm mới.',
      };
    }

    // Server status === 'not_found'
    if (!Array.isArray(pending.operations) || pending.operations.length === 0) {
      // Do NOT silently clear when operations are missing; keep pending so user is informed
      return {
        outcome: 'missing_operations',
        actionId: pending.actionId,
        serverStatus: 'not_found',
        message: 'Thao tác chưa được ghi nhận trên máy chủ và thiếu dữ liệu lệnh để gửi lại tự động. Vui lòng kiểm tra dữ liệu trước khi thao tác lại.',
      };
    }

    if (options.allowReplay === false) {
      return {
        outcome: 'awaiting_user_confirmation',
        actionId: pending.actionId,
        message: 'Thao tác chưa được lưu trên máy chủ và sẵn sàng gửi lại với cùng mã thao tác.',
      };
    }

    try {
      await api.batchWrite(pending.operations, { idempotencyKey: pending.actionId });
      clearPendingAction(scope);
      return {
        outcome: 'replayed_and_committed',
        actionId: pending.actionId,
        message: 'Đã gửi lại và lưu thành công thao tác đang chờ với cùng mã thao tác.',
      };
    } catch (err: any) {
      const classified = classifyBatchError(err);
      if (classified.category === 'IDEMPOTENCY_CONFLICT') {
        return {
          outcome: 'idempotency_conflict',
          actionId: pending.actionId,
          message: classified.message,
        };
      }
      if (classified.shouldClearPending) {
        clearPendingAction(scope);
      }
      return {
        outcome: 'check_failed',
        actionId: pending.actionId,
        message: classified.message,
      };
    }
  })();

  inFlightRecoveries.set(scope, run);
  try {
    return await run;
  } finally {
    inFlightRecoveries.delete(scope);
  }
}
