// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useProducts } from '../useProducts';
import { productService } from '../../services/dataAccess';
import { localDb } from '../../services/localDb/localDatabase';
import { offlineImageCache } from '../../services/offlineImageCache';
import { ramStore } from '../../services/ramStore';
import { clearSQLiteSession, setSQLiteSession } from '../../services/sqliteSession';
import { syncEngine } from '../../services/syncEngine';
import * as platform from '../../utils/platform';

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

const ownerSession = (displayName: string) => ({
	uid: 'user1',
	ownerId: 'owner1',
	email: 'user@example.test',
	displayName,
});

describe('useProducts after a same-owner session publication', () => {
	beforeEach(() => {
		clearSQLiteSession();
		ramStore.clear();
		vi.spyOn(platform, 'isNativeApp').mockReturnValue(true);
		vi.spyOn(platform, 'isAndroidNativeApp').mockReturnValue(true);
		vi.spyOn(syncEngine, 'syncNow').mockResolvedValue({ success: true, pushed: 0, pulled: 0 });
		vi.spyOn(offlineImageCache, 'precacheProducts').mockResolvedValue(0);
	});

	afterEach(() => {
		cleanup();
		clearSQLiteSession();
		ramStore.clear();
		vi.restoreAllMocks();
	});

	it('rebinds the real list hook while its first SQLite read is pending and keeps receiving RAM updates', async () => {
		const firstRead = deferred<any[]>();
		const secondRead = deferred<any[]>();
		let localReads = 0;
		vi.spyOn(localDb, 'getAllDocs').mockImplementation(async (collectionName) => {
			if (collectionName !== 'products') return [];
			localReads++;
			return localReads === 1 ? firstRead.promise : secondRead.promise;
		});
		act(() => setSQLiteSession(ownerSession('Before verification'), 'same-token'));

		const { result } = renderHook(() => useProducts({ ownerId: 'owner1' }));
		await waitFor(() => expect(localReads).toBe(1));

		act(() => setSQLiteSession(ownerSession('Verified profile'), 'same-token'));
		await waitFor(() => expect(localReads).toBe(2));
		secondRead.resolve([{
			id: 'p1',
			ownerId: 'owner1',
			name: 'Product 1',
			stock: 4,
		}]);
		await waitFor(() => {
			expect(result.current.loading).toBe(false);
			expect(result.current.products.map((product) => product.id)).toEqual(['p1']);
		});

		firstRead.resolve([{
			id: 'stale-p',
			ownerId: 'owner1',
			name: 'Stale product from previous generation',
			stock: 100,
		}]);
		await act(async () => {
			await firstRead.promise;
		});
		expect(result.current.products.map((product) => product.id)).toEqual(['p1']);

		act(() => setSQLiteSession(ownerSession('Verified profile refreshed'), 'same-token'));
		await waitFor(() => expect(result.current.loading).toBe(false));
		act(() => ramStore.updateDocument('products', 'p1', { stock: 9 }));
		await waitFor(() => expect(result.current.products[0]?.stock).toBe(9));
		expect(result.current.loading).toBe(false);
	});

	it('re-fetches the paginated products view when the same session is published again', async () => {
		const product = {
			id: 'p1',
			ownerId: 'owner1',
			name: 'Product 1',
			createdAt: '2026-12-01T00:00:00.000Z',
		};
		vi.spyOn(localDb, 'getAllDocs').mockResolvedValue([product]);
		const loadPage = productService.getProductsPaginated.bind(productService);
		const getProductsPaginated = vi.spyOn(productService, 'getProductsPaginated')
			.mockImplementation((...args) => loadPage(...args));
		act(() => setSQLiteSession(ownerSession('Before verification'), 'same-token'));

		const { result } = renderHook(() => useProducts({
			ownerId: 'owner1',
			isPaginated: true,
			page: 1,
			pageSize: 10,
		}));
		await waitFor(() => {
			expect(result.current.loading).toBe(false);
			expect(result.current.products.map((item) => item.id)).toEqual(['p1']);
		});
		expect(getProductsPaginated).toHaveBeenCalledTimes(1);

		act(() => setSQLiteSession(ownerSession('Verified profile'), 'same-token'));
		await waitFor(() => expect(getProductsPaginated).toHaveBeenCalledTimes(2));
		await waitFor(() => {
			expect(result.current.loading).toBe(false);
			expect(result.current.products.map((item) => item.id)).toEqual(['p1']);
		});
	});

	it('keeps owner switches and logout isolated from the mounted product list', async () => {
		const ownerOneProduct = { id: 'p-owner1', ownerId: 'owner1', name: 'Owner 1 product' };
		const ownerTwoProduct = { id: 'p-owner2', ownerId: 'owner2', name: 'Owner 2 product' };
		const localReads = [ownerOneProduct, ownerTwoProduct];
		vi.spyOn(localDb, 'getAllDocs').mockImplementation(async () => {
			const product = localReads.shift();
			return product ? [product] : [];
		});
		act(() => setSQLiteSession(ownerSession('Owner 1'), 'token-1'));

		const { result, rerender } = renderHook(
			({ ownerId }) => useProducts({ ownerId }),
			{ initialProps: { ownerId: 'owner1' } },
		);
		await waitFor(() => {
			expect(result.current.loading).toBe(false);
			expect(result.current.products.map((product) => product.id)).toEqual(['p-owner1']);
		});

		act(() => {
			setSQLiteSession({ uid: 'user2', ownerId: 'owner2', email: 'user2@example.test' }, 'token-2');
			ramStore.clear();
		});
		rerender({ ownerId: 'owner2' });
		await waitFor(() => {
			expect(result.current.loading).toBe(false);
			expect(result.current.products.map((product) => product.id)).toEqual(['p-owner2']);
		});

		act(() => {
			clearSQLiteSession();
			ramStore.clear();
		});
		rerender({ ownerId: '' });
		await waitFor(() => {
			expect(result.current.loading).toBe(false);
			expect(result.current.products).toEqual([]);
		});
		act(() => ramStore.setDocument('products', 'late-owner2-product', ownerTwoProduct));
		expect(result.current.products).toEqual([]);
	});
});
