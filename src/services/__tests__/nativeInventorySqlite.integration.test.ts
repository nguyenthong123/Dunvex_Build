import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { localDb } from '../localDb/localDatabase';
import { nativeSqlite } from '../nativeSqlite';
import { ramStore } from '../ramStore';
import { loadInventoryPeriodReport } from '../inventoryReportService';
import { FakeDocRef, refreshCollection, writeBatch } from '../fakeFirestore';
import * as apiClient from '../apiClient';
import * as platform from '../../utils/platform';
import { syncEngine } from '../syncEngine';

let sqlite: DatabaseSync;

function installRealSqliteAdapter() {
  vi.spyOn(nativeSqlite, 'isAvailable').mockReturnValue(true);
  vi.spyOn(nativeSqlite, 'isAndroidAvailable').mockReturnValue(false);
  vi.spyOn(nativeSqlite, 'query').mockImplementation(async (sql: string, params: any[] = []) =>
    sqlite.prepare(sql).all(...params) as any,
  );
  vi.spyOn(nativeSqlite, 'execute').mockImplementation(async (sql: string, params: any[] = []) => {
    const result = sqlite.prepare(sql).run(...params);
    return { rowsAffected: Number(result.changes), lastInsertId: Number(result.lastInsertRowid) };
  });
  vi.spyOn(nativeSqlite, 'batch').mockImplementation(async (statements: any[]) => {
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      for (const statement of statements) {
        sqlite.prepare(statement.sql).run(...(statement.params || []));
      }
      sqlite.exec('COMMIT');
      return { success: true };
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  });
}

function exportBatch(
  actionKey: string,
  qty: number,
  logId: string,
  createdAt = '2026-12-02T00:00:00.000Z',
) {
  return [
    {
      type: 'update' as const,
      collection: 'products',
      id: 'stock-p1',
      data: { stock: `__inc__-${qty}`, updatedAt: createdAt },
    },
    {
      type: 'create' as const,
      collection: 'inventory_logs',
      id: logId,
      data: {
        ownerId: 'owner-sqlite',
        productId: 'stock-p1',
        type: 'out',
        qty,
        createdAt,
        actionId: actionKey,
      },
    },
  ];
}

function readStock(): number {
  const row = sqlite.prepare(
    "SELECT json_extract(data_json, '$.stock') AS stock FROM products WHERE id = 'stock-p1'",
  ).get() as { stock: number };
  return Number(row.stock);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function raceAfterAtomicBatchPreflight<T>(
  actionKey: string,
  run: (index: number) => Promise<T>,
): Promise<PromiseSettledResult<T>[]> {
  const query = vi.mocked(nativeSqlite.query);
  const originalQuery = query.getMockImplementation();
  if (!originalQuery) throw new Error('Expected the real SQLite query adapter to be installed.');

  let arrivals = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  query.mockImplementation(async (sql: string, params: any[] = []) => {
    const rows = await originalQuery(sql, params);
    if (
      sql.includes('SELECT key_value FROM app_metadata WHERE key_name IN') &&
      params[0] === `owner-sqlite:batch:${actionKey}`
    ) {
      arrivals++;
      if (arrivals === 2) release();
      await barrier;
    }
    return rows;
  });

  try {
    return await Promise.allSettled([run(0), run(1)]);
  } finally {
    query.mockImplementation(originalQuery);
  }
}

describe('Native inventory SQLite transaction integration', () => {
  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE products (
        id TEXT PRIMARY KEY, product_code TEXT, name TEXT, unit TEXT, base_price REAL,
        local_image_path TEXT, sync_status INTEGER DEFAULT 0, updated_at INTEGER,
        is_deleted INTEGER DEFAULT 0, ownerId TEXT, data_json TEXT
      );
      CREATE TABLE generic_documents (
        composite_key TEXT PRIMARY KEY, collection TEXT, id TEXT,
        sync_status INTEGER DEFAULT 0, updated_at INTEGER, ownerId TEXT, data_json TEXT
      );
      CREATE TABLE app_metadata (key_name TEXT PRIMARY KEY, key_value TEXT);
    `);
    sqlite.prepare(`
      INSERT INTO products
        (id, product_code, name, unit, base_price, sync_status, updated_at, is_deleted, ownerId, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'stock-p1', 'SKU-1', 'Sản phẩm', 'cái', 0, 1, 100, 0, 'owner-sqlite',
      JSON.stringify({ id: 'stock-p1', ownerId: 'owner-sqlite', name: 'Sản phẩm', unit: 'cái', stock: 10, updatedAt: 100 }),
    );

    const storage = new Map<string, string>([['dunvex_owner_id', 'owner-sqlite']]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) || null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    installRealSqliteAdapter();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    ramStore.deleteDocument('products', 'stock-p1');
    ramStore.deleteDocument('products', 'created-after-pull');
    ramStore.deleteDocument('inventory_logs', 'log-a');
    ramStore.deleteDocument('inventory_logs', 'log-b');
    sqlite.close();
  });

  it('serializes competing stock updates with their logs and validates idempotency payloads', async () => {
    const batchA = exportBatch('action-a', 3, 'log-a');
    const batchB = exportBatch('action-b', 2, 'log-b');
    await Promise.all([
      localDb.applyAtomicBatch(batchA, 'action-a'),
      localDb.applyAtomicBatch(batchB, 'action-b'),
    ]);

    expect(readStock()).toBe(5);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM generic_documents WHERE collection = 'inventory_logs'").get())
      .toMatchObject({ count: 2 });

    await localDb.applyAtomicBatch(batchA, 'action-a');
    expect(readStock()).toBe(5);

    await expect(localDb.applyAtomicBatch(exportBatch('action-a', 1, 'log-conflict'), 'action-a'))
      .rejects.toThrow(/IDEMPOTENCY_CONFLICT/);
    expect(readStock()).toBe(5);

    const sameKeyBatch = exportBatch('same-key-action', 4, 'same-key-log');
    const sameKeyResults = await raceAfterAtomicBatchPreflight(
      'same-key-action',
      () => localDb.applyAtomicBatch(sameKeyBatch, 'same-key-action'),
    );
    expect(sameKeyResults.every((result) => result.status === 'fulfilled')).toBe(true);
    const sameKeyVersions = sameKeyResults.map((result) => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    expect(sameKeyVersions[0]).toEqual(sameKeyVersions[1]);
    expect(readStock()).toBe(1);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM generic_documents WHERE collection = 'inventory_logs'").get())
      .toMatchObject({ count: 3 });
    const sameKeyVersionMap = JSON.parse(
      (sqlite.prepare("SELECT key_value FROM app_metadata WHERE key_name = 'owner-sqlite:batch:same-key-action:versions'").get() as { key_value: string }).key_value,
    );
    expect(sameKeyVersions[0]).toEqual(sameKeyVersionMap);
    await localDb.markAsSynced('products', ['stock-p1'], 'owner-sqlite', {
      'stock-p1': sameKeyVersionMap['products:stock-p1'],
    });
    expect(sqlite.prepare("SELECT sync_status FROM products WHERE id = 'stock-p1'").get())
      .toMatchObject({ sync_status: 1 });

    const competingA = exportBatch('competing-key', 1, 'competing-log-a');
    const competingB = exportBatch('competing-key', 2, 'competing-log-b');
    const competingResults = await raceAfterAtomicBatchPreflight(
      'competing-key',
      (index) => localDb.applyAtomicBatch(
        index === 0 ? competingA : competingB,
        'competing-key',
      ),
    );
    expect(competingResults.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(competingResults.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const committedLogId = sqlite.prepare(
      "SELECT id FROM generic_documents WHERE collection = 'inventory_logs' AND id IN ('competing-log-a', 'competing-log-b')",
    ).get() as { id: string };
    const winner = committedLogId.id === 'competing-log-a' ? competingA : competingB;
    const loser = committedLogId.id === 'competing-log-a' ? competingB : competingA;
    const competingVersionMap = JSON.parse(
      (sqlite.prepare("SELECT key_value FROM app_metadata WHERE key_name = 'owner-sqlite:batch:competing-key:versions'").get() as { key_value: string }).key_value,
    );
    const successfulAttempt = competingResults.find(
      (result): result is PromiseFulfilledResult<Record<string, string>> => result.status === 'fulfilled',
    );
    expect(successfulAttempt?.value).toEqual(competingVersionMap);
    const storedProductVersion = sqlite.prepare(
      "SELECT json_extract(data_json, '$.__localMutationVersion') AS version FROM products WHERE id = 'stock-p1'",
    ).get() as { version: string };
    expect(competingVersionMap['products:stock-p1']).toBe(storedProductVersion.version);
    const stockAfterWinner = readStock();
    await expect(localDb.applyAtomicBatch(winner, 'competing-key')).resolves.toEqual(competingVersionMap);
    await expect(localDb.applyAtomicBatch(loser, 'competing-key')).rejects.toThrow(/IDEMPOTENCY_CONFLICT/);
    expect(readStock()).toBe(stockAfterWinner);
    await localDb.markAsSynced('products', ['stock-p1'], 'owner-sqlite', {
      'stock-p1': competingVersionMap['products:stock-p1'],
    });
    expect(sqlite.prepare("SELECT sync_status FROM products WHERE id = 'stock-p1'").get())
      .toMatchObject({ sync_status: 1 });
    const laterMutationVersions = await localDb.applyAtomicBatch(
      exportBatch('after-ack-action', 1, 'after-ack-log'),
      'after-ack-action',
    );
    expect(laterMutationVersions['products:stock-p1']).not.toBe(competingVersionMap['products:stock-p1']);
    expect(sqlite.prepare("SELECT sync_status FROM products WHERE id = 'stock-p1'").get())
      .toMatchObject({ sync_status: 0 });
  });

  it('rolls back failed preconditions and later statements, and protects dirty rows from stale sync data', async () => {
    await expect(localDb.applyAtomicBatch([
      {
        type: 'update',
        collection: 'products',
        id: 'stock-p1',
        data: { stock: '__inc__-2', updatedAt: '2026-12-02T00:00:00.000Z' },
        precondition: { expectedStock: 99 },
      },
      {
        type: 'create',
        collection: 'inventory_logs',
        id: 'bad-precondition-log',
        data: { ownerId: 'owner-sqlite', productId: 'stock-p1', type: 'out', qty: 2 },
      },
    ], 'precondition-failure')).rejects.toThrow();
    expect(readStock()).toBe(10);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM generic_documents').get()).toMatchObject({ count: 0 });

    await expect(localDb.applyAtomicBatch([
      {
        type: 'update',
        collection: 'products',
        id: 'stock-p1',
        data: { stock: '__inc__-1', updatedAt: '2026-12-02T00:00:00.000Z' },
      },
      {
        type: 'update',
        collection: 'products',
        id: 'missing-product',
        data: { stock: '__inc__-1' },
      },
    ], 'later-statement-failure')).rejects.toThrow();
    expect(readStock()).toBe(10);

    const localVersions = await localDb.applyAtomicBatch(
      exportBatch('local-export', 2, 'log-a'),
      'local-export',
    );
    const previousWindow = (globalThis as any).window;
    const previousCustomEvent = (globalThis as any).CustomEvent;
    vi.stubGlobal('CustomEvent', class {
      type: string;
      detail: any;
      constructor(type: string, init?: any) {
        this.type = type;
        this.detail = init?.detail;
      }
    });
    vi.stubGlobal('window', {
      chrome: { webview: {} },
      dispatchEvent: () => true,
    });
    try {
      await localDb.upsertRemoteChanges({
        products: [{
          id: 'stock-p1',
          ownerId: 'owner-sqlite',
          name: 'Stale VPS stock',
          unit: 'cái',
          stock: 100,
          updatedAt: 50,
        }],
      }, 'owner-sqlite');
      expect(readStock()).toBe(8);
      expect(ramStore.getDocument('products', 'stock-p1')?.stock).toBe(8);

      await localDb.markAsSynced('products', ['stock-p1'], 'owner-sqlite', {
        'stock-p1': 'stale-local-version',
      });
      expect(sqlite.prepare("SELECT sync_status FROM products WHERE id = 'stock-p1'").get())
        .toMatchObject({ sync_status: 0 });
      await localDb.markAsSynced('products', ['stock-p1'], 'owner-sqlite', {
        'stock-p1': localVersions['products:stock-p1'],
      });
      expect(sqlite.prepare("SELECT sync_status FROM products WHERE id = 'stock-p1'").get())
        .toMatchObject({ sync_status: 1 });
    } finally {
      if (previousWindow === undefined) delete (globalThis as any).window;
      else vi.stubGlobal('window', previousWindow);
      if (previousCustomEvent === undefined) delete (globalThis as any).CustomEvent;
      else vi.stubGlobal('CustomEvent', previousCustomEvent);
    }
  });

  it('rejects Native snapshots started before a local mutation or before its ACK, then accepts a fresh remote snapshot', async () => {
    vi.spyOn(platform, 'isNativeApp').mockReturnValue(true);
    vi.stubGlobal('CustomEvent', class {
      type: string;
      detail: any;
      constructor(type: string, init?: any) {
        this.type = type;
        this.detail = init?.detail;
      }
    });
    vi.stubGlobal('window', {
      chrome: { webview: {} },
      dispatchEvent: () => true,
    });
    const getCollection = vi.spyOn(apiClient, 'getCollection');
    const staleBeforeMutation = deferred<any[]>();
    getCollection.mockReturnValueOnce(staleBeforeMutation.promise as any);
    const firstRefresh = refreshCollection('products');
    await vi.waitFor(() => expect(getCollection).toHaveBeenCalledTimes(1));
    const firstVersions = await localDb.applyAtomicBatch(
      exportBatch('snapshot-before-mutation', 2, 'log-a'),
      'snapshot-before-mutation',
    );
    await localDb.markAsSynced('products', ['stock-p1'], 'owner-sqlite', {
      'stock-p1': firstVersions['products:stock-p1'],
    });

    staleBeforeMutation.resolve([{
        id: 'stock-p1',
        ownerId: 'owner-sqlite',
        name: 'Stale VPS stock',
        unit: 'cái',
        stock: 100,
        updatedAt: '2026-12-02T00:00:00.000Z',
      }]);
    await firstRefresh;
    expect(readStock()).toBe(8);
    expect(ramStore.getDocument('products', 'stock-p1')?.stock).toBe(8);

    const secondVersions = await localDb.applyAtomicBatch(
      exportBatch('snapshot-while-dirty', 1, 'log-b'),
      'snapshot-while-dirty',
    );
    const staleWhileDirty = deferred<any[]>();
    getCollection.mockReturnValueOnce(staleWhileDirty.promise as any);
    const secondRefresh = refreshCollection('products');
    await vi.waitFor(() => expect(getCollection).toHaveBeenCalledTimes(2));
    await localDb.markAsSynced('products', ['stock-p1'], 'owner-sqlite', {
      'stock-p1': secondVersions['products:stock-p1'],
    });
    staleWhileDirty.resolve([{
        id: 'stock-p1',
        ownerId: 'owner-sqlite',
        name: 'Stale VPS stock after ACK',
        unit: 'cái',
        stock: 90,
        updatedAt: '2026-12-02T00:00:00.000Z',
      }]);
    await secondRefresh;
    expect(readStock()).toBe(7);
    expect(ramStore.getDocument('products', 'stock-p1')?.stock).toBe(7);

    const freshRemote = deferred<any[]>();
    getCollection.mockReturnValueOnce(freshRemote.promise as any);
    const freshRefresh = refreshCollection('products');
    await vi.waitFor(() => expect(getCollection).toHaveBeenCalledTimes(3));
    freshRemote.resolve([{
        id: 'stock-p1',
        ownerId: 'owner-sqlite',
        name: 'Fresh VPS stock',
        unit: 'cái',
        stock: 11,
        updatedAt: '2026-12-02T00:00:00.000Z',
      }]);
    await freshRefresh;
    expect(readStock()).toBe(11);
    expect(ramStore.getDocument('products', 'stock-p1')?.stock).toBe(11);
  });

  it('reconciles only unchanged rows captured before the pull and preserves products created or mutated during it', async () => {
    vi.stubGlobal('CustomEvent', class {
      type: string;
      detail: any;
      constructor(type: string, init?: any) {
        this.type = type;
        this.detail = init?.detail;
      }
    });
    vi.stubGlobal('window', {
      chrome: { webview: {} },
      dispatchEvent: () => true,
    });

    const guardsBeforeCreate = await localDb.captureRemoteMergeGuards(['products'], 'owner-sqlite');
    const createdVersions = await localDb.applyAtomicBatch([{
      type: 'create',
      collection: 'products',
      id: 'created-after-pull',
      data: { name: 'Created during pull', unit: 'piece', stock: 4 },
    }], 'create-during-pull');
    await localDb.markAsSynced('products', ['created-after-pull'], 'owner-sqlite', {
      'created-after-pull': createdVersions['products:created-after-pull'],
    });

    expect(await localDb.reconcileFullSync(
      'products',
      new Set(['stock-p1']),
      'owner-sqlite',
      guardsBeforeCreate,
    )).toBe(0);
    expect(sqlite.prepare("SELECT id FROM products WHERE id = 'created-after-pull'").get())
      .toMatchObject({ id: 'created-after-pull' });
    expect(ramStore.getDocument('products', 'created-after-pull')?.stock).toBe(4);

    const guardsBeforeMutation = await localDb.captureRemoteMergeGuards(['products'], 'owner-sqlite');
    const mutationVersions = await localDb.applyAtomicBatch([{
      type: 'update',
      collection: 'products',
      id: 'stock-p1',
      data: { stock: '__inc__-1' },
    }], 'mutate-after-pull-start');
    await localDb.markAsSynced('products', ['stock-p1'], 'owner-sqlite', {
      'stock-p1': mutationVersions['products:stock-p1'],
    });

    expect(await localDb.reconcileFullSync(
      'products',
      new Set(['created-after-pull']),
      'owner-sqlite',
      guardsBeforeMutation,
    )).toBe(0);
    expect(readStock()).toBe(9);

    const guardsBeforeRace = await localDb.captureRemoteMergeGuards(['products'], 'owner-sqlite');
    const query = vi.mocked(nativeSqlite.query);
    const originalQuery = query.getMockImplementation();
    if (!originalQuery) throw new Error('Expected the real SQLite query adapter to be installed.');
    const candidateRead = deferred<void>();
    const continueReconcile = deferred<void>();
    let paused = false;
    query.mockImplementation(async (sql: string, params: any[] = []) => {
      const rows = await originalQuery(sql, params);
      if (!paused && sql === 'SELECT id, ownerId, sync_status, data_json FROM products') {
        paused = true;
        candidateRead.resolve();
        await continueReconcile.promise;
      }
      return rows;
    });

    try {
      const reconcile = localDb.reconcileFullSync(
        'products',
        new Set(['created-after-pull']),
        'owner-sqlite',
        guardsBeforeRace,
      );
      await candidateRead.promise;
      const racedVersions = await localDb.applyAtomicBatch([{
        type: 'update',
        collection: 'products',
        id: 'stock-p1',
        data: { stock: '__inc__-1' },
      }], 'mutate-during-reconcile');
      await localDb.markAsSynced('products', ['stock-p1'], 'owner-sqlite', {
        'stock-p1': racedVersions['products:stock-p1'],
      });
      continueReconcile.resolve();

      expect(await reconcile).toBe(0);
      expect(readStock()).toBe(8);
      expect(ramStore.getDocument('products', 'stock-p1')?.stock).toBe(8);
    } finally {
      continueReconcile.resolve();
      query.mockImplementation(originalQuery);
    }

    const guardsBeforePendingMutation = await localDb.captureRemoteMergeGuards(
      ['products'],
      'owner-sqlite',
    );
    const pendingVersions = await localDb.applyAtomicBatch([{
      type: 'update',
      collection: 'products',
      id: 'stock-p1',
      data: { stock: '__inc__-1' },
    }], 'leave-mutation-pending');
    expect(await localDb.reconcileFullSync(
      'products',
      new Set(['created-after-pull']),
      'owner-sqlite',
      guardsBeforePendingMutation,
    )).toBe(0);
    expect(sqlite.prepare("SELECT sync_status FROM products WHERE id = 'stock-p1'").get())
      .toMatchObject({ sync_status: 0 });
    expect(sqlite.prepare(
      "SELECT json_extract(data_json, '$.__localMutationVersion') AS version FROM products WHERE id = 'stock-p1'",
    ).get()).toMatchObject({ version: pendingVersions['products:stock-p1'] });
    expect(readStock()).toBe(7);
    await localDb.markAsSynced('products', ['stock-p1'], 'owner-sqlite', {
      'stock-p1': pendingVersions['products:stock-p1'],
    });

    const guardsBeforeServerDeletion = await localDb.captureRemoteMergeGuards(
      ['products'],
      'owner-sqlite',
    );
    expect(await localDb.reconcileFullSync(
      'products',
      new Set(['created-after-pull']),
      'owner-sqlite',
      guardsBeforeServerDeletion,
    )).toBe(1);
    expect(sqlite.prepare("SELECT id FROM products WHERE id = 'stock-p1'").get()).toBeUndefined();
    expect(ramStore.getDocument('products', 'stock-p1')).toBeNull();
    expect(sqlite.prepare("SELECT id FROM products WHERE id = 'created-after-pull'").get())
      .toMatchObject({ id: 'created-after-pull' });

    const guardsBeforeRemoteDeletion = await localDb.captureRemoteMergeGuards(
      ['products'],
      'owner-sqlite',
    );
    expect(await localDb.applyRemoteDeletions(
      { products: ['created-after-pull'] },
      'owner-sqlite',
      guardsBeforeRemoteDeletion,
    )).toBe(1);
    expect(sqlite.prepare("SELECT id FROM products WHERE id = 'created-after-pull'").get())
      .toBeUndefined();
    expect(ramStore.getDocument('products', 'created-after-pull')).toBeNull();
  });

  it('refreshes a loaded Native period report only after a committed offline movement', async () => {
    sqlite.prepare(`
      INSERT INTO generic_documents (composite_key, collection, id, ownerId, sync_status, updated_at, data_json)
      VALUES (?, 'inventory_logs', ?, ?, 1, 100, ?)
    `).run(
      'inventory_logs:opening-log',
      'opening-log',
      'owner-sqlite',
      JSON.stringify({
        id: 'opening-log',
        ownerId: 'owner-sqlite',
        productId: 'stock-p1',
        type: 'init',
        qty: 10,
        createdAt: '2025-12-01T00:00:00.000Z',
      }),
    );

    const listeners = new Set<(event: any) => void>();
    const changedCollections: string[] = [];
    const stockAtDispatch: number[] = [];
    const refreshes: Array<Promise<any>> = [];
    vi.stubGlobal('CustomEvent', class {
      type: string;
      detail: any;
      constructor(type: string, init?: any) {
        this.type = type;
        this.detail = init?.detail;
      }
    });
    vi.stubGlobal('window', {
      chrome: { webview: {} },
      addEventListener: (_type: string, listener: (event: any) => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: any) => void) => listeners.delete(listener),
      dispatchEvent: (event: any) => {
        changedCollections.push(event.detail?.collection);
        stockAtDispatch.push(readStock());
        for (const listener of listeners) listener(event);
        return true;
      },
    });

    const handleChange = (event: any) => {
      if (event.detail?.collection === 'products' || event.detail?.collection === 'inventory_logs') {
        refreshes.push(loadInventoryPeriodReport(
          'owner-sqlite',
          '2026-01-01T00:00:00.000Z',
          '2026-02-01T00:00:00.000Z',
        ));
      }
    };
    (globalThis as any).window.addEventListener('collection_changed', handleChange);

    const initialReport = await loadInventoryPeriodReport(
      'owner-sqlite',
      '2026-01-01T00:00:00.000Z',
      '2026-02-01T00:00:00.000Z',
    );
    expect(initialReport.rows[0]).toMatchObject({ opening: 10, exported: 0, closing: 10 });

    await localDb.applyAtomicBatch(
      exportBatch('report-export', 2, 'report-export-log', '2026-01-15T00:00:00.000Z'),
      'report-export',
    );
    const refreshedReports = await Promise.all(refreshes);
    expect(changedCollections).toEqual(['products', 'inventory_logs']);
    expect(stockAtDispatch).toEqual([8, 8]);
    expect(refreshedReports.at(-1)?.rows[0]).toMatchObject({
      opening: 10,
      exported: 2,
      closing: 8,
      currentStock: 8,
    });

    const dispatchCountBeforeFailure = changedCollections.length;
    await expect(localDb.applyAtomicBatch([
      {
        type: 'update',
        collection: 'products',
        id: 'stock-p1',
        data: { stock: '__inc__-1' },
        precondition: { expectedStock: 99 },
      },
      {
        type: 'create',
        collection: 'inventory_logs',
        id: 'failed-report-log',
        data: { ownerId: 'owner-sqlite', productId: 'stock-p1', type: 'out', qty: 1 },
      },
    ], 'failed-report-export')).rejects.toThrow();
    expect(readStock()).toBe(8);
    expect(changedCollections).toHaveLength(dispatchCountBeforeFailure);
  });

  it('keeps the second Native mutation dirty after a delayed first batch ACK and stale VPS refresh', async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => { resolve = done; });
      return { promise, resolve };
    };
    const apiA = deferred<void>();
    const apiB = deferred<void>();
    const batchWrites = [apiA, apiB];
    const batchWrite = vi.spyOn(apiClient, 'batchWrite')
      .mockImplementation(() => batchWrites.shift()!.promise as any);
    const getCollection = vi.spyOn(apiClient, 'getCollection').mockResolvedValue([{
        id: 'stock-p1',
        ownerId: 'owner-sqlite',
        name: 'Stale VPS stock',
        unit: 'cái',
        stock: 10,
        updatedAt: 50,
      }]);
    vi.spyOn(syncEngine, 'triggerSyncOnMutation').mockImplementation(() => {});
    vi.spyOn(syncEngine, 'updatePendingCount').mockResolvedValue(0);
    vi.spyOn(syncEngine, 'syncNow').mockResolvedValue({ success: true, pushed: 0, pulled: 0 });

    const listeners = new Map<string, Set<(event: any) => void>>();
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('CustomEvent', class {
      type: string;
      detail: any;
      constructor(type: string, init?: any) {
        this.type = type;
        this.detail = init?.detail;
      }
    });
    vi.stubGlobal('window', {
      AndroidAppUpdater: {},
      chrome: { webview: {} },
      addEventListener: (type: string, listener: (event: any) => void) => {
        const group = listeners.get(type) || new Set();
        group.add(listener);
        listeners.set(type, group);
      },
      removeEventListener: (type: string, listener: (event: any) => void) => listeners.get(type)?.delete(listener),
      dispatchEvent: (event: any) => {
        listeners.get(event.type)?.forEach((listener) => listener(event));
        return true;
      },
    });

    ramStore.markCollectionInitialized('products');
    const doc = new FakeDocRef('products', 'stock-p1');
    const batchA = writeBatch({});
    batchA.update(doc, { stock: '__inc__-1' });
    const firstCommit = batchA.commit();
    await vi.waitFor(() => expect(batchWrite).toHaveBeenCalledTimes(1));

    const batchB = writeBatch({});
    batchB.update(doc, { stock: '__inc__-1' });
    const secondCommit = batchB.commit();
    await vi.waitFor(() => expect(batchWrite).toHaveBeenCalledTimes(2));
    expect(readStock()).toBe(8);
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(getCollection).not.toHaveBeenCalled();

    const staleRefresh = refreshCollection('products');
    await vi.waitFor(() => expect(getCollection).toHaveBeenCalledOnce(), { timeout: 1000 });
    await staleRefresh;
    expect(readStock()).toBe(8);
    expect(sqlite.prepare("SELECT sync_status FROM products WHERE id = 'stock-p1'").get())
      .toMatchObject({ sync_status: 0 });

    apiA.resolve();
    await firstCommit;
    expect(readStock()).toBe(8);
    expect(sqlite.prepare("SELECT sync_status FROM products WHERE id = 'stock-p1'").get())
      .toMatchObject({ sync_status: 0 });

    apiB.resolve();
    await secondCommit;
    expect(sqlite.prepare("SELECT sync_status FROM products WHERE id = 'stock-p1'").get())
      .toMatchObject({ sync_status: 1 });

    const sameTimestamp = '2026-12-02T00:00:00.000Z';
    const operationA = [{
      type: 'update' as const,
      collection: 'products',
      id: 'stock-p1',
      data: { stock: 7, updatedAt: sameTimestamp },
    }];
    const versionA = await localDb.applyAtomicBatch(operationA, 'same-time-a');
    const operationB = [{
      type: 'update' as const,
      collection: 'products',
      id: 'stock-p1',
      data: { stock: 6, updatedAt: sameTimestamp },
    }];
    const versionB = await localDb.applyAtomicBatch(operationB, 'same-time-b');
    const capturedA = versionA['products:stock-p1'];
    const capturedB = versionB['products:stock-p1'];
    expect(capturedA).not.toBe(capturedB);
    await localDb.markAsSynced('products', ['stock-p1'], 'owner-sqlite', {
      'stock-p1': capturedA,
    });
    expect(sqlite.prepare("SELECT sync_status FROM products WHERE id = 'stock-p1'").get())
      .toMatchObject({ sync_status: 0 });
    await localDb.markAsSynced('products', ['stock-p1'], 'owner-sqlite', {
      'stock-p1': capturedB,
    });
    expect(sqlite.prepare("SELECT sync_status FROM products WHERE id = 'stock-p1'").get())
      .toMatchObject({ sync_status: 1 });
  });
});
