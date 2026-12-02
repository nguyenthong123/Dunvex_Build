// @ts-nocheck
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, Map<string, any>>();

function getCol(name: string): Map<string, any> {
  let col = store.get(name);
  if (!col) {
    col = new Map<string, any>();
    store.set(name, col);
  }
  return col;
}

function snapshotStore() {
  const snap = new Map<string, Map<string, any>>();
  for (const [k, m] of store.entries()) {
    snap.set(k, new Map(Array.from(m.entries()).map(([id, doc]) => [id, structuredClone(doc)])));
  }
  return snap;
}

function restoreStore(snap: Map<string, Map<string, any>>) {
  store.clear();
  for (const [k, m] of snap.entries()) {
    store.set(k, m);
  }
}

const mockDb = {
  dbEvents: new EventEmitter(),
  getAll: (colName: string, options?: any) => {
    let rows = Array.from(getCol(colName).values()).map((d) => structuredClone(d));
    if (options?.where) {
      for (const w of options.where) {
        if (w.op === '==') rows = rows.filter((r) => r[w.field] === w.value);
      }
    }
    return rows;
  },
  getById: (colName: string, id: string) => {
    const d = getCol(colName).get(id);
    return d ? structuredClone(d) : null;
  },
  get: (colName: string, id: string) => {
    const d = getCol(colName).get(id);
    return d ? structuredClone(d) : null;
  },
  create: (colName: string, data: any, customId?: string) => {
    const id = customId || `id_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const doc = { ...structuredClone(data), id };
    getCol(colName).set(id, doc);
    return structuredClone(doc);
  },
  update: (colName: string, id: string, data: any) => {
    const col = getCol(colName);
    const existing = col.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...structuredClone(data), id };
    col.set(id, updated);
    return structuredClone(updated);
  },
  remove: (colName: string, id: string) => {
    return getCol(colName).delete(id);
  },
  withTransaction: (fn: () => void) => {
    const snap = snapshotStore();
    try {
      return fn();
    } catch (err) {
      restoreStore(snap);
      throw err;
    }
  },
};

vi.mock('../../../server/db.js', () => mockDb);
let activeTestOwnerId = 'owner-reg-1';
vi.mock('../../../server/auth-session.js', () => ({
  resolveSession: (token: string) => {
    const uid = token === 'tenant-b-token' ? 'owner-tenant-b' : activeTestOwnerId;
    return {
      user: { uid, ownerId: uid, role: 'admin', email: `${uid}@test.local` },
    };
  },
}));

const prevCronSecret = process.env.CRON_SECRET;
process.env.CRON_SECRET = 'test-cron-secret';

const dataApiRouter = (await import('../../../server/routes/data-api.js')).default;
const cronDebtSyncHandler = (await import('../../../server/routes/cron-debt-sync.js')).default;
const apiClient = await import('../apiClient');
const {
  beginOrReuseAction,
  classifyBatchError,
  clearPendingAction,
  getPendingAction,
  getStableActionDocId,
  PendingActionConflictError,
} = await import('../actionIdempotency');

describe('Server /_batch, client idempotency, preconditions & cron-debt-sync regression suite', () => {
  let server: any;
  let origin: string;
  const ownerId = 'owner-reg-1';
  const originalFetch = globalThis.fetch;
  const originalLocalStorage = (globalThis as any).localStorage;
  const memStorage = new Map<string, string>();

  beforeAll(async () => {
    (globalThis as any).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => memStorage.set(k, String(v)),
      removeItem: (k: string) => memStorage.delete(k),
      clear: () => memStorage.clear(),
    };
    const app = express();
    app.use(express.json());
    app.use('/api/data', dataApiRouter);
    app.all('/api/cron/debt-sync', cronDebtSyncHandler);

    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as any).port}`;
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    if (originalLocalStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = originalLocalStorage;
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server.close((err: any) => (err ? reject(err) : resolve())),
      );
    }
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
  });

  beforeEach(() => {
    store.clear();
    memStorage.clear();
    globalThis.fetch = originalFetch;
    memStorage.set('dunvex_auth_token', 'test-session-token');
  });

  async function postBatch(operations: any[], idempotencyKey?: string) {
    const res = await originalFetch(`${origin}/api/data/_batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-session-token',
        ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
      },
      body: JSON.stringify({ operations, idempotencyKey }),
    });
    return { status: res.status, body: await res.json() };
  }

  it('1. apiClient.batchWrite sends idempotencyKey; retry is deduplicated and same key with different payload returns 409', async () => {
    mockDb.create('products', { ownerId, name: 'Thép hộp', sku: 'TH-01', stock: 10 }, 'prod-1');

    // Route apiClient relative /api/data/_batch calls to our real Express test server
    const capturedHeaders: any[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `${origin}${input}` : input;
      const headers = { Authorization: 'Bearer test-session-token', ...(init?.headers || {}) };
      capturedHeaders.push(headers);
      return originalFetch(url, { ...init, headers });
    }) as any;

    const ops = [
      { type: 'update' as const, collection: 'products', id: 'prod-1', data: { stock: '__inc__-2' } },
      { type: 'create' as const, collection: 'inventory_logs', id: 'log-1', data: { productId: 'prod-1', type: 'export', qty: 2 } },
    ];

    const first = await apiClient.batchWrite(ops, { idempotencyKey: 'client-key-1' });
    expect(first.success).toBe(true);
    expect(mockDb.getById('products', 'prod-1').stock).toBe(8);
    expect(capturedHeaders[0]['x-idempotency-key']).toBe('client-key-1');

    // Retry with exact same key & payload -> deduplicated, stock stays 8
    const retry = await apiClient.batchWrite(ops, { idempotencyKey: 'client-key-1' });
    expect(retry.deduplicated).toBe(true);
    expect(mockDb.getById('products', 'prod-1').stock).toBe(8);

    // Same key with DIFFERENT payload -> rejected 409
    const differentPayload = [
      { type: 'update' as const, collection: 'products', id: 'prod-1', data: { stock: '__inc__-5' } },
    ];
    await expect(
      apiClient.batchWrite(differentPayload, { idempotencyKey: 'client-key-1' }),
    ).rejects.toThrow(/Idempotency key/);
    expect(mockDb.getById('products', 'prod-1').stock).toBe(8);
  });

  it('2. Cancelling the same order twice / retrying after timeout with order_delete key rolls back stock only once', async () => {
    mockDb.create('products', { ownerId, name: 'SP A', stock: 5 }, 'p-a');
    mockDb.create('orders', { ownerId, customerId: 'c-1', status: 'Đơn chốt', totalAmount: 300 }, 'ord-cancel-1');

    const cancelOps = [
      { type: 'update', collection: 'products', id: 'p-a', data: { stock: '__inc__3' } },
      { type: 'create', collection: 'inventory_logs', id: 'log-cancel-1', data: { productId: 'p-a', orderId: 'ord-cancel-1', type: 'order_cancel', qty: 3 } },
      { type: 'delete', collection: 'orders', id: 'ord-cancel-1' },
    ];

    const r1 = await postBatch(cancelOps, 'order_delete:ord-cancel-1');
    const r2 = await postBatch(cancelOps, 'order_delete:ord-cancel-1');
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r2.body.deduplicated).toBe(true);
    expect(mockDb.getById('products', 'p-a').stock).toBe(8);
  });

  it('3. Two concurrent sale orders on the same stock: second fails atomically with 409 INSUFFICIENT_STOCK and rolls back', async () => {
    mockDb.create('products', { ownerId, name: 'Xi măng', stock: 10 }, 'prod-xm');

    const order1 = [
      { type: 'create', collection: 'orders', id: 'ord-c1', data: { status: 'Đơn chốt', totalAmount: 700 } },
      {
        type: 'update',
        collection: 'products',
        id: 'prod-xm',
        data: { stock: '__inc__-7' },
        precondition: { minStock: 7 },
      },
    ];
    const order2 = [
      { type: 'create', collection: 'orders', id: 'ord-c2', data: { status: 'Đơn chốt', totalAmount: 500 } },
      {
        type: 'update',
        collection: 'products',
        id: 'prod-xm',
        data: { stock: '__inc__-5' },
        precondition: { minStock: 5 },
      },
    ];

    const [res1, res2] = await Promise.all([
      postBatch(order1, 'concurrent-ord-1'),
      postBatch(order2, 'concurrent-ord-2'),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 409]);
    // Only order 1 succeeded -> stock is 3, and ord-c2 was rolled back completely
    expect(mockDb.getById('products', 'prod-xm').stock).toBe(3);
    expect(mockDb.getById('orders', 'ord-c1')).not.toBeNull();
    expect(mockDb.getById('orders', 'ord-c2')).toBeNull();
  });

  it('4. Product inventory audit edit fails with 409 STOCK_CONFLICT if stock changed from another tab since form opened', async () => {
    mockDb.create('products', { ownerId, name: 'Gạch', stock: 20, updatedAt: '2026-11-18T01:00:00.000Z' }, 'prod-gach');

    // Tab 2 sells 4 units -> stock becomes 16
    const tab2 = await postBatch([
      { type: 'update', collection: 'products', id: 'prod-gach', data: { stock: '__inc__-4', updatedAt: '2026-11-18T02:00:00.000Z' } },
    ]);
    expect(tab2.status).toBe(200);

    // Tab 1 opened form when stock was 20 and tries to adjust to 25 (+5) with expectedStock: 20
    const tab1 = await postBatch([
      {
        type: 'update',
        collection: 'products',
        id: 'prod-gach',
        data: { stock: '__inc__5' },
        precondition: { expectedStock: 20, expectedUpdatedAt: '2026-11-18T01:00:00.000Z' },
      },
    ]);
    expect(tab1.status).toBe(409);
    expect(tab1.body.code).toBe('STOCK_CONFLICT');
    expect(mockDb.getById('products', 'prod-gach').stock).toBe(16);
  });

  it('5. cron-debt-sync defaults to read-only preview with previewHash and rejects apply=true even when approvedBy string is sent', async () => {
    mockDb.create(
      'customers',
      { ownerId, name: 'Khách Ứng Trước', debt: 500, totalDebt: 500, totalOrdersAmount: 0, totalPaymentsAmount: 0 },
      'cust-adv',
    );
    mockDb.create('orders', { ownerId, customerId: 'cust-adv', status: 'Đơn chốt', totalAmount: 300 }, 'ord-adv');
    mockDb.create('payments', { ownerId, customerId: 'cust-adv', amount: 1000 }, 'pay-adv');

    const dryRes = await originalFetch(`${origin}/api/cron/debt-sync`, {
      headers: { Authorization: 'Bearer test-cron-secret' },
    });
    const dryJson = await dryRes.json();
    expect(dryRes.status).toBe(200);
    expect(dryJson.mode).toBe('report_only');
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.previewHash).toMatch(/^[a-f0-9]{64}$/);
    expect(dryJson.discrepancies[0].canonicalDebt).toBe(-700);
    expect(mockDb.getById('customers', 'cust-adv').debt).toBe(500);

    // Sending apply=true with approvedBy string MUST be rejected with 403 and MUST NOT mutate data
    const applyRes = await originalFetch(`${origin}/api/cron/debt-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-cron-secret' },
      body: JSON.stringify({
        apply: true,
        ownerId,
        approvedBy: 'admin@test.local',
        idempotencyKey: 'reconcile-1',
      }),
    });
    const applyJson = await applyRes.json();
    expect(applyRes.status).toBe(403);
    expect(applyJson.error).toBe('APPLY_DISABLED');
    expect(mockDb.getById('customers', 'cust-adv').debt).toBe(500);
  });

  it('6. Action-scoped idempotency: allows two identical-amount payments on same day, deduplicates retry after timeout and after reload, rejects real payload change', async () => {
    const payPayload = { customerId: 'c-1', amount: 500000, date: '2026-11-18' };

    // First payment
    const a1 = beginOrReuseAction('payment_create', payPayload);
    const p1Id = getStableActionDocId('payment_create', a1, 'payment');
    const res1 = await postBatch(
      [{ type: 'create', collection: 'payments', id: p1Id, data: { ...payPayload, createdAt: a1.fixedTimestamp } }],
      a1.actionId,
    );
    expect(res1.status).toBe(200);
    clearPendingAction('payment_create');

    // Second valid payment with SAME customer, amount, and date -> must create a 2nd distinct payment
    const a2 = beginOrReuseAction('payment_create', payPayload);
    const p2Id = getStableActionDocId('payment_create', a2, 'payment');
    expect(a2.actionId).not.toBe(a1.actionId);
    expect(p2Id).not.toBe(p1Id);
    const res2 = await postBatch(
      [{ type: 'create', collection: 'payments', id: p2Id, data: { ...payPayload, createdAt: a2.fixedTimestamp } }],
      a2.actionId,
    );
    expect(res2.status).toBe(200);
    expect(mockDb.getAll('payments')).toHaveLength(2);
    clearPendingAction('payment_create');

    // Third payment: simulate server committed, client lost response, then retries (and even reloads)
    const a3 = beginOrReuseAction('payment_create', payPayload);
    const p3Id = getStableActionDocId('payment_create', a3, 'payment');
    const ops3 = [{ type: 'create', collection: 'payments', id: p3Id, data: { ...payPayload, createdAt: a3.fixedTimestamp } }];
    const commit3 = await postBatch(ops3, a3.actionId);
    expect(commit3.status).toBe(200);

    // Retry BEFORE clearing pending action (rebuilds action from beginOrReuseAction -> exact same ID, timestamp, key)
    const a3Retry = beginOrReuseAction('payment_create', payPayload);
    const p3IdRetry = getStableActionDocId('payment_create', a3Retry, 'payment');
    expect(a3Retry.actionId).toBe(a3.actionId);
    expect(a3Retry.fixedTimestamp).toBe(a3.fixedTimestamp);
    expect(p3IdRetry).toBe(p3Id);

    const retryRes = await postBatch(
      [{ type: 'create', collection: 'payments', id: p3IdRetry, data: { ...payPayload, createdAt: a3Retry.fixedTimestamp } }],
      a3Retry.actionId,
    );
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.deduplicated).toBe(true);
    expect(mockDb.getAll('payments')).toHaveLength(3);

    // Same actionId with genuinely DIFFERENT payload -> 409 IDEMPOTENCY_CONFLICT
    const badRetry = await postBatch(
      [{ type: 'create', collection: 'payments', id: p3IdRetry, data: { ...payPayload, amount: 999999, createdAt: a3Retry.fixedTimestamp } }],
      a3Retry.actionId,
    );
    expect(badRetry.status).toBe(409);
    expect(badRetry.body.code).toBe('IDEMPOTENCY_CONFLICT');
    clearPendingAction('payment_create');
  });

  it('7. Recovers pending actionId, fixedTimestamp, and doc IDs from sessionStorage after simulated page reload', async () => {
    const sessMap = new Map<string, string>();
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = {
      location: { port: '', origin: 'http://localhost' },
      sessionStorage: {
        getItem: (k: string) => sessMap.get(k) ?? null,
        setItem: (k: string, v: string) => sessMap.set(k, String(v)),
        removeItem: (k: string) => sessMap.delete(k),
      },
    };

    try {
      const payload = { customerId: 'c-reload', amount: 120000, date: '2026-11-18' };
      const mod1 = await import('../actionIdempotency');
      const aBefore = mod1.beginOrReuseAction('payment_create', payload);
      const idBefore = mod1.getStableActionDocId('payment_create', aBefore, 'payment');

      // Simulate page reload (reset module cache so in-memory Map is wiped)
      vi.resetModules();
      const mod2 = await import('../actionIdempotency');
      const aAfter = mod2.beginOrReuseAction('payment_create', payload);
      const idAfter = mod2.getStableActionDocId('payment_create', aAfter, 'payment');

      expect(aAfter.actionId).toBe(aBefore.actionId);
      expect(aAfter.fixedTimestamp).toBe(aBefore.fixedTimestamp);
      expect(idAfter).toBe(idBefore);
      mod2.clearPendingAction('payment_create');
    } finally {
      vi.unstubAllGlobals();
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
    }
  });

  it('8. Pending action with different payload throws PENDING_ACTION_CONFLICT without overwriting key, and IDEMPOTENCY_CONFLICT does not clear pending', () => {
    clearPendingAction('payment_create_conflict');
    const p1 = { customerId: 'c1', amount: 100000, date: '2026-11-18' };
    const p2 = { customerId: 'c1', amount: 250000, date: '2026-11-18' };

    const a1 = beginOrReuseAction('payment_create_conflict', p1);
    expect(() => beginOrReuseAction('payment_create_conflict', p2)).toThrowError(PendingActionConflictError);
    // Original pending action must remain intact
    expect(getPendingAction('payment_create_conflict')?.actionId).toBe(a1.actionId);

    // IDEMPOTENCY_CONFLICT must NOT clear pending
    const idempClass = classifyBatchError({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency key conflict' });
    expect(idempClass.category).toBe('IDEMPOTENCY_CONFLICT');
    expect(idempClass.shouldClearPending).toBe(false);

    // STOCK_CONFLICT / INSUFFICIENT_STOCK guaranteed rollback -> safe to clear pending
    expect(classifyBatchError({ code: 'STOCK_CONFLICT' }).shouldClearPending).toBe(true);
    expect(classifyBatchError({ code: 'INSUFFICIENT_STOCK' }).shouldClearPending).toBe(true);

    clearPendingAction('payment_create_conflict');
  });

  it('9. Full reload recovery: already committed on server -> checks /_batch/idempotency/:actionId and does NOT create duplicate; not committed -> replays once', async () => {
    const sessMap = new Map<string, string>();
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = {
      location: { port: '', origin: 'http://localhost' },
      sessionStorage: {
        getItem: (k: string) => sessMap.get(k) ?? null,
        setItem: (k: string, v: string) => sessMap.set(k, String(v)),
        removeItem: (k: string) => sessMap.delete(k),
      },
    };
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `${origin}${input}` : input;
      const headers = { Authorization: 'Bearer test-session-token', ...(init?.headers || {}) };
      return originalFetch(url, { ...init, headers });
    }) as any;

    try {
      mockDb.create('products', { ownerId, name: 'SP Replay', stock: 10 }, 'p-replay');

      // Case A: Server ALREADY committed, client lost response and reloaded
      vi.resetModules();
      const modA1 = await import('../actionIdempotency');
      const actA = modA1.beginOrReuseAction('manual_inventory', { items: [{ id: 'p-replay', qty: 3 }] });
      const opsA = [
        { type: 'update' as const, collection: 'products', id: 'p-replay', data: { stock: '__inc__-3' } },
        { type: 'create' as const, collection: 'inventory_logs', id: 'log-replay-a', data: { productId: 'p-replay', type: 'export', qty: 3 } },
      ];
      modA1.savePendingBatchOperations('manual_inventory', opsA);
      // Server commits, but client never calls clearPendingAction
      const commitRes = await postBatch(opsA, actA.actionId);
      expect(commitRes.status).toBe(200);
      expect(mockDb.getById('products', 'p-replay').stock).toBe(7);

      // Simulate reload -> call recoverPendingAction
      vi.resetModules();
      const modA2 = await import('../actionIdempotency');
      const recA = await modA2.recoverPendingAction('manual_inventory');
      expect(recA).toMatchObject({ outcome: 'already_committed', actionId: actA.actionId });
      expect(mockDb.getById('products', 'p-replay').stock).toBe(7);
      expect(modA2.getPendingAction('manual_inventory')).toBeNull();

      // Case B: Server NEVER committed before reload -> recoverPendingAction replays exact ops once
      vi.resetModules();
      const modB1 = await import('../actionIdempotency');
      const actB = modB1.beginOrReuseAction('manual_inventory', { items: [{ id: 'p-replay', qty: 2 }] });
      const opsB = [
        { type: 'update' as const, collection: 'products', id: 'p-replay', data: { stock: '__inc__-2' } },
        { type: 'create' as const, collection: 'inventory_logs', id: 'log-replay-b', data: { productId: 'p-replay', type: 'export', qty: 2 } },
      ];
      modB1.savePendingBatchOperations('manual_inventory', opsB);

      vi.resetModules();
      const modB2 = await import('../actionIdempotency');
      const recB = await modB2.recoverPendingAction('manual_inventory');
      expect(recB).toMatchObject({ outcome: 'replayed_and_committed', actionId: actB.actionId });
      expect(mockDb.getById('products', 'p-replay').stock).toBe(5);
      expect(modB2.getPendingAction('manual_inventory')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
    }
  });

  it('11. Server idempotency check isolates tenants by verifiedOwnerId and never marks rolled-back batches as committed', async () => {
    mockDb.create('products', { ownerId, name: 'SP Tenant A', stock: 1 }, 'p-tenant-a');

    // A) Failed transaction (INSUFFICIENT_STOCK) must NOT write idempotency_keys
    const failBatch = await postBatch(
      [
        { type: 'create', collection: 'orders', id: 'ord-fail-tx', data: { status: 'Đơn chốt' } },
        {
          type: 'update',
          collection: 'products',
          id: 'p-tenant-a',
          data: { stock: '__inc__-5' },
          precondition: { minStock: 5 },
        },
      ],
      'action-rolled-back-1',
    );
    expect(failBatch.status).toBe(409);

    const checkRolledBack = await originalFetch(
      `${origin}/api/data/_batch/idempotency/action-rolled-back-1`,
      { headers: { Authorization: 'Bearer test-session-token' } },
    );
    expect(await checkRolledBack.json()).toMatchObject({ exists: false, status: 'not_found' });

    // B) Committed batch for owner-reg-1 must NOT be visible to owner-tenant-b
    const okBatch = await postBatch(
      [{ type: 'update', collection: 'products', id: 'p-tenant-a', data: { stock: '__inc__2' } }],
      'action-tenant-a-only',
    );
    expect(okBatch.status).toBe(200);

    const checkTenantA = await originalFetch(
      `${origin}/api/data/_batch/idempotency/action-tenant-a-only`,
      { headers: { Authorization: 'Bearer test-session-token' } },
    );
    expect(await checkTenantA.json()).toMatchObject({ exists: true, status: 'committed' });

    const checkTenantB = await originalFetch(
      `${origin}/api/data/_batch/idempotency/action-tenant-a-only`,
      { headers: { Authorization: 'Bearer tenant-b-token' } },
    );
    expect(await checkTenantB.json()).toMatchObject({ exists: false, status: 'not_found' });
  });

  it('10. Native action retries reuse localStorage IDs without depending on sessionStorage recovery', async () => {
    const localMap = new Map<string, string>();
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = {
      location: { port: '', origin: 'http://localhost' },
      AndroidAppUpdater: {},
      get sessionStorage() {
        throw new Error('Native actions must not use sessionStorage');
      },
      localStorage: {
        get length() { return localMap.size; },
        key: (i: number) => Array.from(localMap.keys())[i] ?? null,
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => localMap.set(k, String(v)),
        removeItem: (k: string) => localMap.delete(k),
      },
    };

    try {
      vi.resetModules();
      const nativeMod = await import('../actionIdempotency');
      const a1 = nativeMod.beginOrReuseAction('payment_create', { amount: 100 });
      const a2 = nativeMod.beginOrReuseAction('payment_create', { amount: 100 });
      expect(a1.actionId).toBe(a2.actionId);
      expect(localMap.size).toBeGreaterThan(0);
      expect(nativeMod.getPendingAction('payment_create')?.actionId).toBe(a1.actionId);
      expect(() => nativeMod.beginOrReuseAction('payment_create', { amount: 200 })).toThrowError(
        nativeMod.PendingActionConflictError,
      );
      expect(await nativeMod.recoverPendingAction('payment_create')).toEqual({ outcome: 'none' });

      vi.resetModules();
      const afterReload = await import('../actionIdempotency');
      expect(afterReload.beginOrReuseAction('payment_create', { amount: 100 }).actionId).toBe(a1.actionId);
    } finally {
      vi.unstubAllGlobals();
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
    }
  });

  it('12. In-flight POST race: GET returns not_found before POST commits, but submitted_or_unknown blocks discard/new action and replay deduplicates cleanly', async () => {
    const sessMap = new Map<string, string>();
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = {
      location: { port: '', origin: 'http://localhost' },
      sessionStorage: {
        getItem: (k: string) => sessMap.get(k) ?? null,
        setItem: (k: string, v: string) => sessMap.set(k, String(v)),
        removeItem: (k: string) => sessMap.delete(k),
      },
    };
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `${origin}${input}` : input;
      const headers = { Authorization: 'Bearer test-session-token', ...(init?.headers || {}) };
      return originalFetch(url, { ...init, headers });
    }) as any;

    try {
      vi.resetModules();
      const mod = await import('../actionIdempotency');
      const payPayload = { customerId: 'c-race', amount: 450000, date: '2026-11-18' };
      const act = mod.beginOrReuseAction('payment_create', payPayload);
      const payId = mod.getStableActionDocId('payment_create', act, 'payment');
      const ops = [
        { type: 'create' as const, collection: 'payments', id: payId, data: { ...payPayload, createdAt: act.fixedTimestamp } },
      ];
      mod.savePendingBatchOperations('payment_create', ops);
      mod.markPendingActionSubmitted('payment_create');

      // 1. Before old POST reaches server, GET returns not_found
      const preCheck = await mod.recoverPendingAction('payment_create', { allowReplay: false });
      expect(preCheck.outcome).toBe('awaiting_user_confirmation');
      // Even after not_found, submitted_or_unknown MUST NOT be discardable or allow a new different action
      const pending = mod.getPendingAction('payment_create');
      expect(mod.canDiscardPendingAction(pending)).toBe(false);
      expect(() => mod.beginOrReuseAction('payment_create', { ...payPayload, amount: 999 })).toThrowError(
        mod.PendingActionConflictError,
      );

      // 2. Old in-flight POST commits on server, and user ALSO triggers recovery replay -> only 1 payment created!
      const [inFlightRes, replayOutcome] = await Promise.all([
        postBatch(ops, act.actionId),
        mod.recoverPendingAction('payment_create', { allowReplay: true }),
      ]);

      expect(inFlightRes.status).toBe(200);
      expect(['already_committed', 'replayed_and_committed']).toContain(replayOutcome.outcome);
      expect(mockDb.getAll('payments').filter((p) => p.customerId === 'c-race')).toHaveLength(1);
      expect(mod.getPendingAction('payment_create')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
    }
  });

  it('13. Fail-closed persistence: blocked or quota-failing sessionStorage aborts writeBatch, rolls back ramStore, and NEVER calls api.batchWrite (while Native is unaffected)', async () => {
    const prevWindow = (globalThis as any).window;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as any;

    try {
      // A) Blocked sessionStorage -> beginOrReuseAction fails closed
      (globalThis as any).window = {
        location: { port: '', origin: 'http://localhost' },
        get sessionStorage() {
          throw new Error('SecurityError: access denied');
        },
      };
      vi.resetModules();
      const modBlocked = await import('../actionIdempotency');
      expect(() => modBlocked.beginOrReuseAction('payment_create', { amount: 100 })).toThrowError(
        modBlocked.PendingPersistenceError,
      );
      expect(fetchCalls).toBe(0);

      // B) QuotaExceededError when saving operations/submitted_or_unknown inside fakeFirestore.writeBatch
      vi.stubGlobal('navigator', { onLine: true });
      const sessMap = new Map<string, string>();
      let failNextSetItem = false;
      (globalThis as any).window = {
        location: { port: '', origin: 'http://localhost' },
        navigator: { onLine: true },
        addEventListener: () => {},
        sessionStorage: {
          getItem: (k: string) => sessMap.get(k) ?? null,
          setItem: (k: string, v: string) => {
            if (failNextSetItem) throw new Error('QuotaExceededError');
            sessMap.set(k, String(v));
          },
          removeItem: (k: string) => sessMap.delete(k),
        },
      };
      vi.resetModules();
      const modQuota = await import('../actionIdempotency');
      const ff = await import('../fakeFirestore');
      const { ramStore } = await import('../ramStore');

      const act = modQuota.beginOrReuseAction('payment_create', { amount: 200 });
      failNextSetItem = true; // Next write (savePendingBatchOperations / markPendingActionSubmitted) will fail

      const batch = ff.writeBatch(ff.db, {
        idempotencyKey: act.actionId,
        pendingScope: 'payment_create',
      });
      batch.set(ff.doc(ff.db, 'payments', 'pay-quota-1'), { amount: 200 });

      await expect(batch.commit()).rejects.toThrowError(modQuota.PendingPersistenceError);
      // MUST NOT have called server API
      expect(fetchCalls).toBe(0);
      // MUST have rolled back optimistic ramStore write
      expect(ramStore.getDocument('payments', 'pay-quota-1')).toBeNull();
      // Error classifier must keep pending & show storage guidance
      const classified = modQuota.classifyBatchError(new modQuota.PendingPersistenceError());
      expect(classified.category).toBe('PENDING_PERSISTENCE_FAILED');
      expect(classified.shouldClearPending).toBe(false);

      // C) Native platform is NOT blocked by sessionStorage errors
      (globalThis as any).window = {
        location: { port: '', origin: 'http://localhost' },
        AndroidAppUpdater: {},
        get sessionStorage() {
          throw new Error('SecurityError');
        },
      };
      vi.resetModules();
      const modNative = await import('../actionIdempotency');
      expect(() => modNative.beginOrReuseAction('payment_create', { amount: 300 })).not.toThrow();
      expect(() => modNative.savePendingBatchOperations('payment_create', [])).not.toThrow();
      expect(() => modNative.markPendingActionSubmitted('payment_create')).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
    }
  });
});
