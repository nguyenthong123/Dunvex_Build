import { afterEach, describe, expect, it, vi } from 'vitest';

describe('Native collection loading across session generations', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.doUnmock('../apiClient');
    vi.doUnmock('../localDb/localDatabase');
    vi.doUnmock('../syncEngine');
    vi.doUnmock('../../utils/platform');
    vi.doUnmock('../sqliteSession');
  });

  it.each([
    { scenario: 'owner switch', nextUser: { uid: 'user-b', ownerId: 'owner-b' } },
    { scenario: 'same-account re-login', nextUser: { uid: 'user-a', ownerId: 'owner-a' } },
  ])('ignores a delayed empty response after $scenario', async ({ nextUser }) => {
    let activeUser: { uid: string; ownerId: string } = { uid: 'user-a', ownerId: 'owner-a' };
    let generation = 1;
    let localReads = 0;
    let resolveOldRemote!: (docs: any[]) => void;
    const oldRemote = new Promise<any[]>((resolve) => { resolveOldRemote = resolve; });
    const newOwnerProduct = { id: 'product-b', ownerId: nextUser.ownerId, name: 'Sản phẩm B' };
    const localDbMock = {
      getAllDocs: vi.fn(async () => ++localReads === 1 ? [] : [newOwnerProduct]),
      captureRemoteMergeGuards: vi.fn(async () => ({})),
      saveDoc: vi.fn(),
      upsertRemoteChanges: vi.fn(),
    };
    const apiMock = {
      getCollection: vi.fn(() => oldRemote),
    };
    vi.doMock('../apiClient', () => apiMock);
    vi.doMock('../localDb/localDatabase', () => ({ localDb: localDbMock }));
    vi.doMock('../syncEngine', () => ({
      syncEngine: { syncNow: vi.fn(), triggerSyncOnMutation: vi.fn(), updatePendingCount: vi.fn() },
    }));
    vi.doMock('../../utils/platform', () => ({
      isNativeApp: () => true,
      isAndroidNativeApp: () => true,
    }));
    vi.doMock('../sqliteSession', () => ({
      getCurrentSessionUser: () => activeUser,
      getSessionToken: () => 'session-token',
      getSQLiteSessionGeneration: () => generation,
    }));

    const listeners = new Map<string, Set<(event: any) => void>>();
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === 'dunvex_owner_id' ? activeUser.ownerId : null,
    });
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
      addEventListener: (type: string, listener: (event: any) => void) => {
        const group = listeners.get(type) || new Set();
        group.add(listener);
        listeners.set(type, group);
      },
      removeEventListener: (type: string, listener: (event: any) => void) => listeners.get(type)?.delete(listener),
    });

    const { ramStore } = await import('../ramStore');
    const { FakeCollectionRef, getDocs } = await import('../fakeFirestore');
    ramStore.clear();

    const oldOwnerRead = getDocs(new FakeCollectionRef('products'));
    await vi.waitFor(() => expect(apiMock.getCollection).toHaveBeenCalledOnce());

    if (nextUser.ownerId !== activeUser.ownerId) {
      ramStore.loadDocuments('products', [{ id: 'cached-a', ownerId: activeUser.ownerId }], true);
    } else {
      ramStore.clear();
    }
    activeUser = nextUser;
    generation++;
    vi.stubGlobal('navigator', { onLine: false });
    const newOwnerRead = await getDocs(new FakeCollectionRef('products'));
    expect(newOwnerRead.docs.map((snapshot) => snapshot.id)).toEqual(['product-b']);
    expect(ramStore.getDocument('products', 'cached-a')).toBeNull();
    expect(ramStore.getDocument('products', 'product-b')?.ownerId).toBe(nextUser.ownerId);

    resolveOldRemote([]);
    await oldOwnerRead;
    expect(ramStore.getDocument('products', 'product-b')?.ownerId).toBe(nextUser.ownerId);
    expect(ramStore.isCollectionInitialized('products')).toBe(true);
    expect(apiMock.getCollection).toHaveBeenCalledOnce();
    expect(localDbMock.saveDoc).not.toHaveBeenCalled();
  });
});
