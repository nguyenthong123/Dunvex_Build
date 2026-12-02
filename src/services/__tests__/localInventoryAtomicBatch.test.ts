import { afterEach, describe, expect, it, vi } from 'vitest';
import { localDb } from '../localDb/localDatabase';
import { nativeSqlite } from '../nativeSqlite';
import { ramStore } from '../ramStore';

describe('native inventory batch persistence', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    ramStore.deleteDocument('products', 'atomic-stock-product');
    ramStore.deleteDocument('inventory_logs', 'atomic-stock-log');
  });

  it('does not expose a failed SQLite batch in RAM', async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) || null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
    localStorage.setItem('dunvex_owner_id', 'atomic-owner');
    ramStore.setDocument('products', 'atomic-stock-product', {
      id: 'atomic-stock-product',
      ownerId: 'atomic-owner',
      name: 'Sản phẩm kiểm thử',
      stock: 5,
    });

    const querySpy = vi.spyOn(nativeSqlite, 'query').mockResolvedValue([] as any);
    const batchSpy = vi.spyOn(nativeSqlite, 'batch').mockRejectedValue(new Error('simulated SQLite transaction failure'));
    vi.spyOn(nativeSqlite, 'isAvailable').mockReturnValue(true);

    const operations = [
      {
        type: 'update' as const,
        collection: 'products',
        id: 'atomic-stock-product',
        data: { stock: '__inc__-7.25' },
      },
      {
        type: 'create' as const,
        collection: 'inventory_logs',
        id: 'atomic-stock-log',
        data: { ownerId: 'atomic-owner', productId: 'atomic-stock-product', type: 'out', qty: 7.25 },
      },
    ];

    await expect(localDb.applyAtomicBatch(operations, 'atomic-retry')).rejects.toThrow('simulated SQLite transaction failure');
    expect(ramStore.getDocument('products', 'atomic-stock-product')?.stock).toBe(5);
    expect(ramStore.getDocument('inventory_logs', 'atomic-stock-log')).toBeNull();
    expect(batchSpy).toHaveBeenCalledOnce();
    expect(querySpy).toHaveBeenCalled();
  });
});
