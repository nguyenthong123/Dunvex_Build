import { afterEach, describe, expect, it, vi } from 'vitest';

type Operation = { type: 'set' | 'update'; path: string; data: Record<string, any> };

const documents = new Map<string, Record<string, any>>();
const committedActions = new Map<string, string>();
const submittedKeys: string[] = [];
let generatedId = 0;
let loseNextResponse = true;

vi.mock('../firebase', () => {
  const collection = (_db: any, path: string) => ({ path });
  const doc = (dbOrCollection: any, path?: string, id?: string) => {
    const collectionPath = id === undefined ? dbOrCollection.path : path;
    const docId = id || `retry-product-${++generatedId}`;
    return { id: docId, path: `${collectionPath}/${docId}` };
  };
  const increment = (value: number) => ({ __inc: value });
  const writeBatch = (_db: any, options: { idempotencyKey: string }) => {
    const operations: Operation[] = [];
    return {
      set: (ref: any, data: Record<string, any>) => operations.push({ type: 'set', path: ref.path, data }),
      update: (ref: any, data: Record<string, any>) => operations.push({ type: 'update', path: ref.path, data }),
      commit: async () => {
        const key = options.idempotencyKey;
        const payload = JSON.stringify(operations);
        submittedKeys.push(key);
        const existingPayload = committedActions.get(key);
        if (existingPayload) {
          if (existingPayload !== payload) throw new Error('Idempotency key payload conflict');
          return;
        }

        for (const operation of operations) {
          if (operation.type === 'set') {
            documents.set(operation.path, { ...operation.data });
            continue;
          }
          const current = documents.get(operation.path);
          if (!current) throw new Error(`Missing document: ${operation.path}`);
          for (const [field, value] of Object.entries(operation.data)) {
            current[field] = value && typeof value === 'object' && '__inc' in value
              ? (Number(current[field]) || 0) + Number((value as any).__inc)
              : value;
          }
        }
        committedActions.set(key, payload);
        if (loseNextResponse) {
          loseNextResponse = false;
          throw new Error('Simulated response lost after server commit');
        }
      },
    };
  };
  return { db: {}, collection, doc, increment, serverTimestamp: () => 'server-time', writeBatch };
});

function createSessionStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    clear: () => values.clear(),
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    get length() { return values.size; },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  documents.clear();
  committedActions.clear();
  submittedKeys.length = 0;
  generatedId = 0;
  loseNextResponse = true;
});

describe('product create submit retry', () => {
  it('reuses the persisted generated ID and idempotency key after a lost response and reload', async () => {
    const sessionStorage = createSessionStorage();
    vi.stubGlobal('window', {
      location: { port: '' },
      sessionStorage,
      localStorage: createSessionStorage(),
      dispatchEvent: () => true,
    });

    documents.set('products/source-1', { id: 'source-1', stock: 7 });
    const submission = {
      productData: {
        name: 'Linked item',
        sku: 'DUP-1',
        unit: 'piece',
        stock: 3,
        linkedProductId: 'source-1',
      },
      stockProductId: 'source-1',
      openingQty: 3,
      ownerId: 'owner-1',
      userId: 'user-1',
      userName: 'Admin',
    };

    const firstModule = await import('../inventoryMovementService');
    await expect(firstModule.commitProductCreationWithOpening({}, submission))
      .rejects.toThrow('Simulated response lost');
    const persistedAction = JSON.parse(
      sessionStorage.getItem('dunvex_pending_action:product_create:owner-1') || '{}',
    );
    const firstProductId = persistedAction.generatedIds.product_id;
    const firstActionId = persistedAction.actionId;
    expect(firstProductId).toBeTruthy();

    vi.resetModules();
    const reloadedModule = await import('../inventoryMovementService');
    const retriedProductId = await reloadedModule.commitProductCreationWithOpening({}, submission);

    expect(retriedProductId).toBe(firstProductId);
    expect(submittedKeys).toEqual([firstActionId, firstActionId]);
    expect(documents.get(`products/${firstProductId}`)).toMatchObject({ name: 'Linked item', stock: 0 });
    expect(documents.get('products/source-1')?.stock).toBe(10);
    expect(Array.from(documents.keys()).filter((path) => path.startsWith('products/retry-product-'))).toHaveLength(1);
    expect(Array.from(documents.keys()).filter((path) => path.startsWith('inventory_logs/'))).toHaveLength(1);
    expect(sessionStorage.getItem('dunvex_pending_action:product_create:owner-1')).toBeNull();
  });
});
