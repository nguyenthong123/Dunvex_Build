/**
 * Fake Firestore — Tận dụng RAM Store & Local DB của máy Mac (0ms)
 * 
 * Giữ nguyên Firebase API interface (db, collection, query, where, getDocs, addDoc, onSnapshot, ...)
 * Tự động đọc/ghi vào RAM & Local Database trên máy Mac trước, đồng bộ ngầm với VPS.
 */

import * as api from './apiClient';
import { ramStore, type QueryFilter } from './ramStore';
import { localDb } from './localDb/localDatabase';
import { syncEngine } from './syncEngine';
import { isAndroidNativeApp, isNativeApp } from '../utils/platform';
import {
  getCurrentSessionUser,
  getSessionToken,
  getSQLiteSessionGeneration,
  onSQLiteAuthStateChanged,
} from './sqliteSession';
import { markPendingActionSubmitted, savePendingBatchOperations } from './actionIdempotency';

// ─── Fake Firestore Instance ────────────────────────────────

export class FakeFirestore {
  type = 'fake-firestore';
  app = { name: 'dunvex' };
  toJSON() { return {}; }
}

export const db = new FakeFirestore();

// ─── Fake Collection Reference ──────────────────────────────

export class FakeCollectionRef {
  id: string;
  path: string;
  type = 'collection';
  converter = null;
  firestore: FakeFirestore;

  constructor(collectionName: string) {
    this.id = collectionName;
    this.path = collectionName;
    this.firestore = db;
  }

  withConverter() { return this; }
  toJSON() { return {}; }

  doc(id?: string) {
    return new FakeDocRef(this.id, id || generateRandomId());
  }
}

// ─── Fake Document Reference ────────────────────────────────

export class FakeDocRef {
  id: string;
  path: string;
  type = 'document';
  firestore: any;
  converter = null;
  parent: FakeCollectionRef;

  constructor(collectionName: string, docId: string) {
    this.id = docId;
    this.path = `${collectionName}/${docId}`;
    this.firestore = db;
    this.parent = new FakeCollectionRef(collectionName);
  }

  withConverter() { return this; }
  toJSON() { return {}; }

  collection(name: string) {
    return new FakeCollectionRef(`${this.path}/${name}`);
  }
}

// ─── Fake Query ─────────────────────────────────────────────

export class FakeQuery {
  _collectionName: string;
  _filters: QueryFilter[] = [];
  _orderByField: string | null = null;
  _orderDir: 'asc' | 'desc' = 'asc';
  _limitCount: number | null = null;
  _startAfterDoc: any = null;
  _offsetVal: number | null = null;
  _searchKeyword: string | null = null;
  type = 'query';
  converter = null;
  firestore: FakeFirestore;

  constructor(collectionName: string) {
    this._collectionName = collectionName;
    this.firestore = db;
  }

  withConverter() { return this; }
  toJSON() { return {}; }
}

// ─── Re-exported Firebase-compatible functions ──────────────

export function collection(dbRef: FakeFirestore, name: string): FakeCollectionRef {
  return new FakeCollectionRef(name);
}

export function doc(dbRef: any, collectionName: string, docId: string): FakeDocRef;
export function doc(collectionRef: FakeCollectionRef, docId?: string): FakeDocRef;
export function doc(dbRef: any, arg1?: any, arg2?: string): FakeDocRef {
  if (dbRef instanceof FakeCollectionRef) {
    return new FakeDocRef(dbRef.id, arg1 || generateRandomId());
  }
  if (typeof arg1 === 'string') {
    return new FakeDocRef(arg1, arg2 || generateRandomId());
  }
  return new FakeDocRef(arg1?.id || String(arg1), arg2 || generateRandomId());
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function query(collectionRef: FakeCollectionRef, ...constraints: any[]): FakeQuery {
  const q = new FakeQuery(collectionRef.id);
  for (const c of constraints) {
    if (typeof c === 'object' && c !== null) {
      if (c.type === 'where') {
        q._filters.push({ field: c.field, op: c.op, value: c.value });
      } else if (c.type === 'orderBy') {
        q._orderByField = c.field;
        q._orderDir = c.direction || 'asc';
      } else if (c.type === 'limit') {
        q._limitCount = c.limit;
      } else if (c.type === 'startAfter') {
        q._startAfterDoc = c.doc;
      } else if (c.type === 'offset') {
        q._offsetVal = c.offset;
      } else if (c.type === 'search') {
        q._searchKeyword = c.keyword;
      }
    }
  }
  return q;
}

export function where(field: string, op: string, value: unknown) {
  return { type: 'where', field, op, value };
}

export function orderBy(field: string, direction?: 'asc' | 'desc') {
  return { type: 'orderBy', field, direction: direction || 'asc' };
}

export function limit(n: number) {
  return { type: 'limit', limit: n };
}

export function startAfter(doc: FakeDocSnapshot) {
  return { type: 'startAfter', doc };
}

export function offset(n: number) {
  return { type: 'offset', offset: n };
}

export function search(keyword: string) {
  return { type: 'search', keyword };
}

// ─── Helpers ─────────────────────────────────────────────────

function serializeValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const rec = v as Record<string, unknown>;
  if (rec.seconds !== undefined && typeof rec.seconds === 'number') {
    return new Date((rec.seconds as number) * 1000).toISOString();
  }
  if (typeof rec.toDate === 'function') {
    return (rec.toDate as () => Date)().toISOString();
  }
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

/**
 * Ensure collection is populated in RAM from Local DB or Remote
 */
const pendingCollectionLoads = new Map<string, Promise<void>>();

interface CollectionLoadContext {
  ownerId: string;
  uid: string;
  generation: number;
}

function getCollectionLoadContext(): CollectionLoadContext {
  const user = getCurrentSessionUser();
  const ownerId = user?.ownerId || user?.uid ||
    (typeof localStorage !== 'undefined' ? localStorage.getItem('dunvex_owner_id') || '' : '');
  return { ownerId, uid: user?.uid || '', generation: getSQLiteSessionGeneration() };
}

function isCurrentCollectionLoad(context: CollectionLoadContext): boolean {
  const current = getCollectionLoadContext();
  return current.ownerId === context.ownerId &&
    current.uid === context.uid &&
    current.generation === context.generation;
}

class StaleSessionReadError extends Error {
  constructor() {
    super('Kết quả đọc thuộc phiên đăng nhập đã thay đổi.');
    this.name = 'StaleSessionReadError';
  }
}

function isWindowsNativeApp(): boolean {
  return typeof window !== 'undefined' && (window as any).chrome?.webview !== undefined;
}

async function loadCollectionIntoRAM(
  collectionName: string,
  context: CollectionLoadContext,
): Promise<void> {
  if (ramStore.isCollectionInitialized(collectionName)) {
    return;
  }

  // 1. Trên Native Apps: Thử tải từ Local DB (Mac SSD / SQLite cục bộ) để hiển thị tức thì 0ms offline
  if (isNativeApp()) {
    const localDocs = await localDb.getAllDocs(collectionName);
    if (!isCurrentCollectionLoad(context)) return;
    if (localDocs && localDocs.length > 0) {
      ramStore.loadDocuments(collectionName, localDocs, true);
      if (isOnline() && !isAndroidNativeApp() && !isWindowsNativeApp()) {
        syncEngine.syncNow(true).catch(() => {});
      }
      return;
    }
  }

  // 2. Trên Web (hoặc Native App chưa có dữ liệu offline): Tải trực tiếp từ VPS SQLite (kèm retry 1 lần nếu lỗi mạng tạm thời)
  const isNetworkError = (err: any) => {
    const msg = String(err?.message || '').toLowerCase();
    return err?.name === 'AbortError' ||
      msg.includes('fetch') ||
      msg.includes('network') ||
      err?.code === 'ECONNRESET' ||
      err?.code === 'ETIMEDOUT' ||
      err?.code === 'ENOTFOUND';
  };

  const fetchWithRetry = async (): Promise<any[]> => {
    try {
      return await api.getCollection(collectionName, { limit: 10000 });
    } catch (err) {
      if (!isNativeApp() && isNetworkError(err)) {
        await new Promise((r) => setTimeout(r, 1000));
        return await api.getCollection(collectionName, { limit: 10000 });
      }
      throw err;
    }
  };

  try {
    const mergeGuards = isNativeApp()
      ? await localDb.captureRemoteMergeGuards([collectionName], context.ownerId)
      : undefined;
    const remoteDocs = await fetchWithRetry();
    if (!isCurrentCollectionLoad(context)) return;
    if (remoteDocs && remoteDocs.length > 0) {
      if (isNativeApp()) {
        await localDb.upsertRemoteChanges(
          { [collectionName]: remoteDocs },
          context.ownerId,
          mergeGuards,
        );
        if (!isCurrentCollectionLoad(context)) return;
        const persistedDocs = await localDb.getAllDocs(collectionName);
        if (!isCurrentCollectionLoad(context)) return;
        ramStore.loadDocuments(collectionName, persistedDocs, true);
      } else {
        ramStore.loadDocuments(collectionName, remoteDocs, true);
      }
    } else {
      // Khi tải trên Web, nếu api.getCollection trả về mảng rỗng trong lúc chưa có ownerId/token hợp lệ thì KHÔNG được khóa chết markCollectionInitialized(collectionName)
      const ownerId = typeof localStorage !== 'undefined' ? localStorage.getItem('dunvex_owner_id') : '';
      const token = getSessionToken();
      if (isNativeApp() || (ownerId && token)) {
        ramStore.markCollectionInitialized(collectionName);
      }
    }
  } catch (err) {
    console.error(`Failed to load collection ${collectionName} from VPS:`, err);
    throw err;
  }
}

async function ensureCollectionInRAM(
  collectionName: string,
  context: CollectionLoadContext = getCollectionLoadContext(),
): Promise<void> {
  if (ramStore.isCollectionInitialized(collectionName)) {
    const hasForeignOwner = Array.from(ramStore.getCollectionMap(collectionName).values())
      .some((document) => document.ownerId && document.ownerId !== context.ownerId);
    if (!hasForeignOwner) return;
    ramStore.clear();
  }

  const loadKey = `${context.ownerId}:${context.generation}:${collectionName}`;
  const pendingLoad = pendingCollectionLoads.get(loadKey);
  if (pendingLoad) {
    await pendingLoad;
    return;
  }

  const load = loadCollectionIntoRAM(collectionName, context).finally(() => {
    if (pendingCollectionLoads.get(loadKey) === load) {
      pendingCollectionLoads.delete(loadKey);
    }
  });
  pendingCollectionLoads.set(loadKey, load);
  await load;
}

/**
 * Force refresh a collection directly from VPS SQLite (cực kỳ hữu ích cho Web khi cần làm mới ngay)
 */
export async function refreshCollection(collectionName: string): Promise<void> {
  const context = getCollectionLoadContext();
  try {
    const mergeGuards = isNativeApp()
      ? await localDb.captureRemoteMergeGuards([collectionName], context.ownerId)
      : undefined;
    const remoteDocs = await api.getCollection(collectionName, { limit: 10000 });
    if (remoteDocs) {
      if (isNativeApp()) {
        if (!isCurrentCollectionLoad(context)) return;
        await localDb.upsertRemoteChanges(
          { [collectionName]: remoteDocs },
          context.ownerId,
          mergeGuards,
        );
        if (!isCurrentCollectionLoad(context)) return;
        const localDocs = await localDb.getAllDocs(collectionName);
        if (!isCurrentCollectionLoad(context)) return;
        ramStore.loadDocuments(collectionName, localDocs, true);
      } else {
        ramStore.loadDocuments(collectionName, remoteDocs, true);
      }
    }
  } catch (err) {
    console.error(`Failed to refresh collection ${collectionName}:`, err);
    throw err;
  }
}

// ─── Tự động đồng bộ RAM khi nhận sự kiện thay đổi từ VPS SSE ─────────
const refreshTimeouts = new Map<string, any>();

if (typeof window !== 'undefined') {
  window.addEventListener('collection_changed', (e: any) => {
    const col = e.detail?.collection;
    if (!col || !ramStore.isCollectionInitialized(col)) return;
    // Ghi cục bộ: ramStore đã được cập nhật + notify listener UI ngay tại thời điểm ghi
    // (setDocument/updateDocument/deleteDocument/loadDocuments), nên không kéo lại
    // limit=10000 từ VPS. Sự kiện window vẫn được dispatch cho các listener khác.
    if (e.detail?.source === 'local') return;
    if (isNativeApp() && e.detail?.source === 'sync') return;

    if (refreshTimeouts.has(col)) {
      clearTimeout(refreshTimeouts.get(col));
    }

    // Debounce 900ms để gom thay đổi liên tiếp từ thiết bị khác (SSE), tránh bão GET limit=10000.
    refreshTimeouts.set(col, setTimeout(() => {
      refreshTimeouts.delete(col);
      refreshCollection(col).catch(() => {});
    }, 900));
  });
}

// ─── Data Operations ────────────────────────────────────────

export async function getDocs(
  queryOrCollection: FakeQuery | FakeCollectionRef,
  context: CollectionLoadContext = getCollectionLoadContext(),
): Promise<FakeQuerySnapshot> {
  const collectionName = queryOrCollection instanceof FakeQuery
    ? queryOrCollection._collectionName
    : queryOrCollection.id;

  await ensureCollectionInRAM(collectionName, context);
  if (!isCurrentCollectionLoad(context)) {
    context = getCollectionLoadContext();
    await ensureCollectionInRAM(collectionName, context);
    if (!isCurrentCollectionLoad(context)) throw new StaleSessionReadError();
  }

  let filters: QueryFilter[] = [];
  let orderByField: string | null = null;
  let orderDir: 'asc' | 'desc' = 'asc';
  let limitCount: number | null = null;
  let offsetVal: number | null = null;
  let searchKeyword: string | null = null;

  if (queryOrCollection instanceof FakeQuery) {
    filters = queryOrCollection._filters;
    orderByField = queryOrCollection._orderByField;
    orderDir = queryOrCollection._orderDir;
    limitCount = queryOrCollection._limitCount;
    offsetVal = queryOrCollection._offsetVal;
    searchKeyword = queryOrCollection._searchKeyword;
  }

  // Query in RAM (0ms latency, CPU-accelerated)
  const docs = ramStore.query(collectionName, {
    filters,
    orderByField,
    orderDir,
    limitCount,
    offsetVal,
    searchKeyword,
  });

  const fakeDocs = docs.map(d => new FakeQueryDocSnapshot(collectionName, d));
  return new FakeQuerySnapshot(fakeDocs);
}

export async function getCountFromServer(queryOrCollection: FakeQuery | FakeCollectionRef): Promise<{ data: () => { count: number } }> {
  const collectionName = queryOrCollection instanceof FakeQuery
    ? queryOrCollection._collectionName
    : queryOrCollection.id;

  await ensureCollectionInRAM(collectionName);

  const filters = queryOrCollection instanceof FakeQuery ? queryOrCollection._filters : [];
  const searchKeyword = queryOrCollection instanceof FakeQuery ? queryOrCollection._searchKeyword : null;

  const stats = ramStore.getStats(collectionName, { filters, searchKeyword });
  return { data: () => ({ count: stats.count }) };
}

export async function getCollectionStats(queryOrCollection: FakeQuery | FakeCollectionRef): Promise<{ count: number; totalAmount: number; totalProfit: number }> {
  const collectionName = queryOrCollection instanceof FakeQuery
    ? queryOrCollection._collectionName
    : queryOrCollection.id;

  await ensureCollectionInRAM(collectionName);

  const filters = queryOrCollection instanceof FakeQuery ? queryOrCollection._filters : [];
  const searchKeyword = queryOrCollection instanceof FakeQuery ? queryOrCollection._searchKeyword : null;

  return ramStore.getStats(collectionName, { filters, searchKeyword });
}

export async function getDoc(
  docRef: FakeDocRef,
  context: CollectionLoadContext = getCollectionLoadContext(),
): Promise<FakeDocSnapshot> {
  const parts = docRef.path.split('/');
  const collectionName = parts[0];
  const docId = parts[1];

  let data = ramStore.getDocument(collectionName, docId);
  if (data?.ownerId && data.ownerId !== context.ownerId) data = null;
  if (!isCurrentCollectionLoad(context)) throw new StaleSessionReadError();
  if (!data && isNativeApp()) {
    data = await localDb.getDoc(collectionName, docId);
    if (!isCurrentCollectionLoad(context)) throw new StaleSessionReadError();
    if (data?.ownerId && data.ownerId !== context.ownerId) data = null;
  }
  if (!data) {
    const mergeGuards = isNativeApp()
      ? await localDb.captureRemoteMergeGuards([collectionName], context.ownerId)
      : undefined;
    if (!isCurrentCollectionLoad(context)) throw new StaleSessionReadError();
    let remoteData: any | null;
    try {
      remoteData = await api.getDocument(collectionName, docId);
    } catch (error) {
      if (!isCurrentCollectionLoad(context)) throw new StaleSessionReadError();
      throw error;
    }
    if (!isCurrentCollectionLoad(context)) throw new StaleSessionReadError();
    data = remoteData;
    if (data) {
      if (data.ownerId && data.ownerId !== context.ownerId) {
        data = null;
      } else if (isNativeApp()) {
        await localDb.upsertRemoteChanges(
          { [collectionName]: [data] },
          context.ownerId,
          mergeGuards,
        );
        if (!isCurrentCollectionLoad(context)) throw new StaleSessionReadError();
        data = await localDb.getDoc(collectionName, docId);
        if (!isCurrentCollectionLoad(context)) throw new StaleSessionReadError();
      } else {
        ramStore.setDocument(collectionName, docId, data);
      }
    }
  }

  if (!isCurrentCollectionLoad(context)) throw new StaleSessionReadError();
  return new FakeDocSnapshot(collectionName, docId, data);
}

function isOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine;
}

const SYNC_ENGINE_COLLECTIONS = new Set([
  'customers',
  'products',
  'orders',
  'order_items',
  'payments',
  'debts',
  'suppliers',
  'supplier_debts',
  'purchase_orders',
  'inventory_logs',
  'checkins',
  'attendance_logs',
  'price_lists',
  'coupons',
  'settings',
  'system_config',
  'users',
  'rebate_tiers',
  'customer_rebates',
  'notifications',
  'categories',
  'units',
  'specifications',
  'packagings',
  'densities',
]);

function requireOnlineWebWrite(): void {
  if (!isNativeApp() && !isOnline()) {
    throw new Error('Không có kết nối mạng. Thao tác chưa được lưu lên máy chủ; vui lòng kết nối lại rồi thử lại.');
  }
}

function restoreRamDocument(collectionName: string, id: string, previous: any | null): void {
  if (previous) {
    ramStore.setDocument(collectionName, id, previous);
  } else {
    ramStore.deleteDocument(collectionName, id, false);
  }
}

export async function addDoc(collectionRef: FakeCollectionRef, data: Record<string, unknown>): Promise<FakeDocRef> {
  requireOnlineWebWrite();

  const collectionName = collectionRef.id;
  const id = generateRandomId();
  const fullDoc = { ...data, id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  let localMutationVersion: string | undefined;

  // 1. Update RAM immediately (0ms UI latency)
  ramStore.setDocument(collectionName, id, fullDoc);

  // 2. Persist to Local DB / Native SQLite (chỉ trên Native App để hỗ trợ offline)
  if (isNativeApp()) {
    try {
      localMutationVersion = await localDb.saveDoc(collectionName, id, fullDoc, 0);
    } catch (error) {
      restoreRamDocument(collectionName, id, null);
      throw error;
    }
    syncEngine.triggerSyncOnMutation();
  }

  // Native app writes for sync-managed collections are durable locally first;
  // the sync engine pushes them to VPS in the background.
  if (isNativeApp() && SYNC_ENGINE_COLLECTIONS.has(collectionName)) {
    return new FakeDocRef(collectionName, id);
  }

  // 3. Gửi thẳng lên VPS SQLite nếu đang có mạng
  if (isOnline()) {
    try {
      await api.createDocument(collectionName, { ...fullDoc, id });
      if (isNativeApp()) {
        if (localMutationVersion) {
          await localDb.markAsSynced(collectionName, [id], undefined, { [id]: localMutationVersion });
        }
        void syncEngine.updatePendingCount();
      }
    } catch (err) {
      if (!isNativeApp()) {
        restoreRamDocument(collectionName, id, null);
      }
      throw err;
    }
  }

  return new FakeDocRef(collectionName, id);
}

export async function setDoc(docRef: FakeDocRef, data: Record<string, unknown>, options?: { merge?: boolean }): Promise<void> {
  requireOnlineWebWrite();

  const parts = docRef.path.split('/');
  const collectionName = parts[0];
  const docId = parts[1];
  const existing = ramStore.getDocument(collectionName, docId) || {};
  const previous = ramStore.getDocument(collectionName, docId);
  const merged = options?.merge ? { ...existing, ...data, id: docId, updatedAt: new Date().toISOString() } : { ...data, id: docId, updatedAt: new Date().toISOString() };

  ramStore.setDocument(collectionName, docId, merged);
  let localMutationVersion: string | undefined;
  if (isNativeApp()) {
    localMutationVersion = await localDb.saveDoc(collectionName, docId, merged, 0);
    syncEngine.triggerSyncOnMutation();
  }
  if (isOnline()) {
    try {
      await api.setDocument(collectionName, docId, merged);
      if (isNativeApp()) {
        if (localMutationVersion) {
          await localDb.markAsSynced(collectionName, [docId], undefined, { [docId]: localMutationVersion });
        }
        void syncEngine.updatePendingCount();
      }
    } catch (err) {
      if (!isNativeApp()) {
        restoreRamDocument(collectionName, docId, previous);
      }
      throw err;
    }
  }
}

export async function updateDoc(docRef: FakeDocRef, data: Record<string, unknown>): Promise<void> {
  requireOnlineWebWrite();

  const parts = docRef.path.split('/');
  const collectionName = parts[0];
  const docId = parts[1];
  const previous = ramStore.getDocument(collectionName, docId);

  ramStore.updateDocument(collectionName, docId, { ...data, updatedAt: new Date().toISOString() });
  const updated = ramStore.getDocument(collectionName, docId) || { ...data, id: docId };
  let localMutationVersion: string | undefined;
  if (isNativeApp()) {
    localMutationVersion = await localDb.saveDoc(collectionName, docId, updated, 0);
    syncEngine.triggerSyncOnMutation();
  }
  if (isOnline()) {
    try {
      await api.updateDocument(collectionName, docId, data);
      if (isNativeApp()) {
        if (localMutationVersion) {
          await localDb.markAsSynced(collectionName, [docId], undefined, { [docId]: localMutationVersion });
        }
        void syncEngine.updatePendingCount();
      }
    } catch (err) {
      if (!isNativeApp()) {
        restoreRamDocument(collectionName, docId, previous);
      }
      throw err;
    }
  }
}

export async function deleteDoc(docRef: FakeDocRef): Promise<void> {
  requireOnlineWebWrite();

  const parts = docRef.path.split('/');
  const collectionName = parts[0];
  const docId = parts[1];
  const previous = ramStore.getDocument(collectionName, docId);

  ramStore.deleteDocument(collectionName, docId, true);
  if (isNativeApp()) {
    await localDb.removeDoc(collectionName, docId, true);
    syncEngine.triggerSyncOnMutation();
  }
  if (isOnline()) {
    try {
      await api.deleteDocument(collectionName, docId);
      if (isNativeApp()) {
        void syncEngine.updatePendingCount();
      }
    } catch (err) {
      if (!isNativeApp()) {
        restoreRamDocument(collectionName, docId, previous);
      }
      throw err;
    }
  }
}

export async function runTransaction<T = void>(
  dbRef: FakeFirestore,
  fn: (transaction: any) => Promise<T>,
  txOptions?: { idempotencyKey?: string; pendingScope?: string },
): Promise<T> {
  const ops: Array<{
    collection: string;
    id: string;
    data: any;
    type: 'create' | 'update' | 'delete';
    precondition?: api.BatchWritePrecondition;
  }> = [];
  const native = isNativeApp();
  const previousDocuments = new Map<string, { collection: string; id: string; data: any | null }>();
  const rememberDocument = (collectionName: string, id: string) => {
    const key = `${collectionName}:${id}`;
    if (!previousDocuments.has(key)) {
      previousDocuments.set(key, {
        collection: collectionName,
        id,
        data: ramStore.getDocument(collectionName, id),
      });
    }
  };
  const rollbackWebWrites = () => {
    if (isNativeApp()) return;
    for (const previous of previousDocuments.values()) {
      restoreRamDocument(previous.collection, previous.id, previous.data);
    }
  };
  const tx = {
    get: async (docRef: FakeDocRef) => {
      return getDoc(docRef);
    },
    set: (docRef: FakeDocRef, data: any, options?: any) => {
      const parts = docRef.path.split('/');
      rememberDocument(parts[0], parts[1]);
      ops.push({ type: 'create', collection: parts[0], id: parts[1], data });
      if (!native) ramStore.setDocument(parts[0], parts[1], data);
      return tx;
    },
    update: (docRef: FakeDocRef, data: any, updateOptions?: { precondition?: api.BatchWritePrecondition }) => {
      const parts = docRef.path.split('/');
      rememberDocument(parts[0], parts[1]);
      ops.push({
        type: 'update',
        collection: parts[0],
        id: parts[1],
        data,
        ...(updateOptions?.precondition ? { precondition: updateOptions.precondition } : {}),
      });
      if (!native) ramStore.updateDocument(parts[0], parts[1], data);
      return tx;
    },
    delete: (docRef: FakeDocRef) => {
      const parts = docRef.path.split('/');
      rememberDocument(parts[0], parts[1]);
      ops.push({ type: 'delete', collection: parts[0], id: parts[1], data: {} });
      if (!native) ramStore.deleteDocument(parts[0], parts[1], true);
      return tx;
    },
  };

  let result: T;
  try {
    result = await fn(tx);
  } catch (err) {
    rollbackWebWrites();
    throw err;
  }
  if (ops.length > 0) {
    try {
      requireOnlineWebWrite();
    } catch (err) {
      rollbackWebWrites();
      throw err;
    }
    try {
      const payloadOps = ops.map(o => ({
        type: o.type,
        collection: o.collection,
        id: o.id,
        data: o.data,
        ...(o.precondition ? { precondition: o.precondition } : {}),
      }));
      if (native) {
        const localVersions = await localDb.applyAtomicBatch(
          payloadOps,
          txOptions?.idempotencyKey || generateRandomId(),
        );
        if (!isOnline()) {
          syncEngine.triggerSyncOnMutation();
          return result;
        }
        await api.batchWrite(
          payloadOps,
          txOptions?.idempotencyKey ? { idempotencyKey: txOptions.idempotencyKey } : undefined,
        );
        for (const o of ops) {
          const version = localVersions[`${o.collection}:${o.id}`];
          if (o.type !== 'delete' && version) {
            await localDb.markAsSynced(o.collection, [o.id], undefined, { [o.id]: version });
          }
        }
        void syncEngine.updatePendingCount();
        syncEngine.triggerSyncOnMutation();
        return result;
      }
      if (!isNativeApp() && txOptions?.pendingScope) {
        savePendingBatchOperations(txOptions.pendingScope, payloadOps);
        markPendingActionSubmitted(txOptions.pendingScope);
      }
      await api.batchWrite(
        payloadOps,
        txOptions?.idempotencyKey ? { idempotencyKey: txOptions.idempotencyKey } : undefined,
      );
    } catch (err) {
      rollbackWebWrites();
      throw err;
    }
  }
  return result;
}

export function writeBatch(dbRef: any, batchOptions?: { idempotencyKey?: string; pendingScope?: string }) {
  const ops: Array<{
    collection: string;
    id: string;
    data: any;
    type: 'create' | 'update' | 'delete';
    precondition?: api.BatchWritePrecondition;
  }> = [];
  const native = isNativeApp();
  const previousDocuments = new Map<string, { collection: string; id: string; data: any | null }>();
  const rememberDocument = (collectionName: string, id: string) => {
    const key = `${collectionName}:${id}`;
    if (!previousDocuments.has(key)) {
      previousDocuments.set(key, {
        collection: collectionName,
        id,
        data: ramStore.getDocument(collectionName, id),
      });
    }
  };
  const rollbackWebWrites = () => {
    if (isNativeApp()) return;
    for (const previous of previousDocuments.values()) {
      restoreRamDocument(previous.collection, previous.id, previous.data);
    }
  };
  const batch = {
    set: (docRef: FakeDocRef, data: any, _options?: any) => {
      const parts = docRef.path.split('/');
      rememberDocument(parts[0], parts[1]);
      ops.push({ collection: parts[0], id: parts[1], data, type: 'create' });
      if (!native) ramStore.setDocument(parts[0], parts[1], data);
      return batch;
    },
    update: (docRef: FakeDocRef, data: any, updateOptions?: { precondition?: api.BatchWritePrecondition }) => {
      const parts = docRef.path.split('/');
      rememberDocument(parts[0], parts[1]);
      ops.push({
        collection: parts[0],
        id: parts[1],
        data,
        type: 'update',
        ...(updateOptions?.precondition ? { precondition: updateOptions.precondition } : {}),
      });
      if (!native) ramStore.updateDocument(parts[0], parts[1], data);
      return batch;
    },
    delete: (docRef: FakeDocRef) => {
      const parts = docRef.path.split('/');
      rememberDocument(parts[0], parts[1]);
      ops.push({ collection: parts[0], id: parts[1], data: {}, type: 'delete' });
      if (!native) ramStore.deleteDocument(parts[0], parts[1], true);
      return batch;
    },
    commit: async () => {
      if (ops.length > 0) {
        try {
          requireOnlineWebWrite();
        } catch (err) {
          rollbackWebWrites();
          throw err;
        }
        try {
          const payloadOps = ops.map(o => ({
            type: o.type,
            collection: o.collection,
            id: o.id,
            data: o.data,
            ...(o.precondition ? { precondition: o.precondition } : {}),
          }));
          if (native) {
            const localVersions = await localDb.applyAtomicBatch(
              payloadOps,
              batchOptions?.idempotencyKey || generateRandomId(),
            );
            if (!isOnline()) {
              syncEngine.triggerSyncOnMutation();
              return;
            }
            await api.batchWrite(
              payloadOps,
              batchOptions?.idempotencyKey ? { idempotencyKey: batchOptions.idempotencyKey } : undefined,
            );
            for (const o of ops) {
              const version = localVersions[`${o.collection}:${o.id}`];
              if (o.type !== 'delete' && version) {
                await localDb.markAsSynced(o.collection, [o.id], undefined, { [o.id]: version });
              }
            }
            void syncEngine.updatePendingCount();
            syncEngine.triggerSyncOnMutation();
            return;
          }
          if (!isNativeApp() && batchOptions?.pendingScope) {
            savePendingBatchOperations(batchOptions.pendingScope, payloadOps);
            markPendingActionSubmitted(batchOptions.pendingScope);
          }
          await api.batchWrite(
            payloadOps,
            batchOptions?.idempotencyKey ? { idempotencyKey: batchOptions.idempotencyKey } : undefined,
          );
        } catch (err) {
          rollbackWebWrites();
          throw err;
        }
      }
    },
  };
  return batch;
}

export const increment = (n: number) => `__inc__${n}`;

// ─── Realtime / Event Subscriptions ─────────────────────────

export function onSnapshot(
  docRef: FakeDocRef,
  callback: (snapshot: FakeDocSnapshot) => void,
  onError?: (err: Error) => void
): () => void;
export function onSnapshot(
  queryOrCollection: FakeQuery | FakeCollectionRef,
  callback: (snapshot: FakeQuerySnapshot) => void,
  onError?: (err: Error) => void
): () => void;
export function onSnapshot(
  queryOrCollection: FakeQuery | FakeCollectionRef | FakeDocRef,
  callback: (snapshot: any) => void,
  onError?: (err: Error) => void,
): () => void {
  if (queryOrCollection instanceof FakeDocRef) {
    const parts = queryOrCollection.path.split('/');
    const collName = parts[0];
    let context = getCollectionLoadContext();
    let active = true;
    let identityIsCurrent = true;
    let unsubscribeCollection = () => {};
    const isActiveFor = (readContext: CollectionLoadContext) =>
      active &&
      identityIsCurrent &&
      readContext.ownerId === context.ownerId &&
      readContext.uid === context.uid &&
      readContext.generation === context.generation &&
      isCurrentCollectionLoad(readContext);
    const emit = () => {
      if (!isActiveFor(context)) return;
      const readContext = context;
      getDoc(queryOrCollection, readContext)
        .then((snapshot) => {
          if (isActiveFor(readContext)) callback(snapshot);
        })
        .catch((error) => {
          if (isActiveFor(readContext)) onError?.(error);
        });
    };

    const unsubscribeSession = onSQLiteAuthStateChanged(() => {
      if (!active) return;
      const nextContext = getCollectionLoadContext();
      if (nextContext.ownerId !== context.ownerId || nextContext.uid !== context.uid) {
        identityIsCurrent = false;
        unsubscribeCollection();
        return;
      }
      if (nextContext.generation !== context.generation) {
        context = nextContext;
        emit();
      }
    });
    unsubscribeCollection = ramStore.subscribe(collName, emit);
    emit();
    return () => {
      active = false;
      unsubscribeCollection();
      unsubscribeSession();
    };
  }

  const collectionName = queryOrCollection instanceof FakeQuery
    ? queryOrCollection._collectionName
    : queryOrCollection.id;
  let context = getCollectionLoadContext();
  let active = true;
  let identityIsCurrent = true;
  let unsubscribeCollection = () => {};
  const isActiveFor = (readContext: CollectionLoadContext) =>
    active &&
    identityIsCurrent &&
    readContext.ownerId === context.ownerId &&
    readContext.uid === context.uid &&
    readContext.generation === context.generation &&
    isCurrentCollectionLoad(readContext);
  const emit = () => {
    if (!isActiveFor(context)) return;
    const readContext = context;
    getDocs(queryOrCollection, readContext)
      .then((snapshot) => {
        if (isActiveFor(readContext)) callback(snapshot);
      })
      .catch((error) => {
        if (isActiveFor(readContext)) onError?.(error);
      });
  };

  const unsubscribeSession = onSQLiteAuthStateChanged(() => {
    if (!active) return;
    const nextContext = getCollectionLoadContext();
    if (nextContext.ownerId !== context.ownerId || nextContext.uid !== context.uid) {
      identityIsCurrent = false;
      unsubscribeCollection();
      return;
    }
    if (nextContext.generation !== context.generation) {
      context = nextContext;
      emit();
    }
  });
  unsubscribeCollection = ramStore.subscribe(collectionName, emit);
  emit();
  return () => {
    active = false;
    unsubscribeCollection();
    unsubscribeSession();
  };
}

// ─── Snapshot Helpers ───────────────────────────────────────

export class FakeQuerySnapshot<T = any> {
  docs: FakeQueryDocSnapshot<T>[];
  size: number;
  empty: boolean;

  constructor(docs: FakeQueryDocSnapshot<T>[]) {
    this.docs = docs;
    this.size = docs.length;
    this.empty = docs.length === 0;
  }

  forEach(fn: (doc: FakeQueryDocSnapshot<T>) => void) {
    this.docs.forEach(fn);
  }
}

// Helper: Chuyển đổi chuỗi ngày ISO về dạng mock Firebase Timestamp để tương thích với UI cũ.
// Cache theo reference object bằng WeakMap. ramStore luôn thay document bằng object mới
// (setDocument/updateDocument/loadDocuments dùng spread), không mutate tại chỗ; tuy vậy
// cache vẫn validate shallow từng node + node con trước khi tái sử dụng, nên nếu object
// bị mutate tại chỗ ở bất kỳ độ sâu nào thì node đó được convert lại thay vì trả dữ liệu cũ.
// Khi cache hit thật: không Date.parse lại và giữ nguyên identity của object đã convert.
const convertedDatesCache = new WeakMap<object, { converted: any; keys: string[] | null; values: any[] }>();

function isDateStringField(k: string): boolean {
  return k === 'createdAt' || k === 'updatedAt' || k === 'timestamp' || k === 'lastActive' || k === 'checkInAt' || k === 'checkOutAt' || k.endsWith('At');
}

function isDateObjectField(k: string): boolean {
  return k === 'createdAt' || k === 'updatedAt' || k === 'timestamp' || k === 'lastActive';
}

function convertDates(obj: any): any {
  if (!obj || typeof obj !== 'object') return obj;

  const cached = convertedDatesCache.get(obj);

  if (Array.isArray(obj)) {
    if (
      cached &&
      cached.values.length === obj.length &&
      obj.every((v, i) => Object.is(v, cached.values[i])) &&
      obj.every((v, i) => !v || typeof v !== 'object' || convertDates(v) === cached.converted[i])
    ) {
      return cached.converted;
    }
    const converted = obj.map(convertDates);
    convertedDatesCache.set(obj, { converted, keys: null, values: [...obj] });
    return converted;
  }

  const entries = Object.entries(obj);
  if (
    cached &&
    cached.keys !== null &&
    cached.keys.length === entries.length &&
    entries.every(([k, v], i) => k === cached.keys![i] && Object.is(v, cached.values[i])) &&
    entries.every(([k, v]) => {
      if (!v || typeof v !== 'object') return true;
      if (isDateObjectField(k) && !Array.isArray(v)) {
        const rec = v as Record<string, number>;
        const sec = rec._seconds ?? rec.seconds;
        const ns = rec._nanoseconds ?? rec.nanoseconds ?? 0;
        if (sec === undefined || sec === null) return cached.converted[k] === v;
        return cached.converted[k]?.seconds === sec && cached.converted[k]?.nanoseconds === ns;
      }
      return convertDates(v) === cached.converted[k];
    })
  ) {
    return cached.converted;
  }

  const result: any = {};
  for (const [k, v] of entries) {
    if (typeof v === 'string' && isDateStringField(k)) {
      const ms = Date.parse(v);
      if (!isNaN(ms)) {
        result[k] = {
          seconds: Math.floor(ms / 1000),
          nanoseconds: (ms % 1000) * 1000000,
          toDate: () => new Date(ms),
          toMillis: () => ms
        };
      } else {
        result[k] = v;
      }
    } else if (v && typeof v === 'object' && !Array.isArray(v) && isDateObjectField(k)) {
      const rec = v as Record<string, number>;
      const sec = rec._seconds ?? rec.seconds;
      const ns = rec._nanoseconds ?? rec.nanoseconds ?? 0;
      if (sec !== undefined && sec !== null) {
        const ms = sec * 1000 + ns / 1e6;
        result[k] = {
          seconds: sec,
          nanoseconds: ns,
          toDate: () => new Date(ms),
          toMillis: () => ms
        };
      } else {
        result[k] = v;
      }
    } else {
      result[k] = convertDates(v);
    }
  }
  convertedDatesCache.set(obj, {
    converted: result,
    keys: entries.map(([k]) => k),
    values: entries.map(([, v]) => v),
  });
  return result;
}

export class FakeQueryDocSnapshot<T = any> {
  id: string;
  data: () => T | undefined;
  exists: () => boolean;
  ref: FakeDocRef;
  _collectionName: string;

  constructor(collectionName: string, data: any) {
    this._collectionName = collectionName;
    this.id = data?.id || '';
    let cachedConverted: any = undefined;
    this.data = () => {
      if (!data) return undefined;
      if (cachedConverted === undefined) {
        cachedConverted = convertDates(data);
      }
      return cachedConverted ? { ...cachedConverted } : undefined;
    };
    this.exists = () => data !== null && data !== undefined;
    this.ref = new FakeDocRef(collectionName, data?.id || '');
  }
}

export class FakeDocSnapshot<T = any> {
  id: string;
  data: () => T | undefined;
  exists: () => boolean;
  ref: FakeDocRef;
  _collectionName: string;

  constructor(collectionName: string, docId: string, data: any) {
    this._collectionName = collectionName;
    this.id = docId;
    let cachedConverted: any = undefined;
    this.data = () => {
      if (!data) return undefined;
      if (cachedConverted === undefined) {
        cachedConverted = convertDates(data);
      }
      return cachedConverted ? { ...cachedConverted } : undefined;
    };
    this.exists = () => data !== null && data !== undefined;
    this.ref = new FakeDocRef(collectionName, docId);
  }
}

// ─── ID Generator ──────────────────────────────────────────

function generateRandomId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < 20; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

// ─── Server Timestamp ───────────────────────────────────────

export const serverTimestamp = () => new Date().toISOString();
export const Timestamp = {
  now: () => ({ toDate: () => new Date(), toMillis: () => Date.now(), seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 }),
  fromDate: (d: Date) => ({ toDate: () => d, toMillis: () => d.getTime(), seconds: Math.floor(d.getTime() / 1000), nanoseconds: 0 }),
  fromMillis: (ms: number) => ({ toDate: () => new Date(ms), toMillis: () => ms, seconds: Math.floor(ms / 1000), nanoseconds: 0 }),
};
