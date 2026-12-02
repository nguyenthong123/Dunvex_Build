// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiClient from '../../services/apiClient';
import { ramStore } from '../../services/ramStore';
import { clearSQLiteSession, setSQLiteSession } from '../../services/sqliteSession';
import { useOwner } from '../useOwner';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

describe('useOwner session changes during Firestore reads', () => {
	beforeEach(() => {
		clearSQLiteSession();
		ramStore.clear();
	});

	afterEach(() => {
		cleanup();
		clearSQLiteSession();
		ramStore.clear();
		vi.restoreAllMocks();
	});

	it.each(['resolve', 'reject'] as const)(
		'ignores a prior same-UID user read that completes by %s after the verified session changes',
		async (completion) => {
			const oldRead = deferred<any>();
			const oldSettingsRead = deferred<any>();
			let userReads = 0;
			const settingsReads: string[] = [];
			const getDocument = vi.spyOn(apiClient, 'getDocument').mockImplementation(async (collection, id) => {
				if (collection === 'users' && id === 'user1') {
					userReads++;
					if (userReads === 1) return oldRead.promise;
					return {
						id: 'user1',
						ownerId: 'owner-verified',
						role: 'admin',
						accessRights: { inventory: true },
					} as any;
				}
				if (collection === 'settings') {
					settingsReads.push(id);
					if (id === 'owner-old') return oldSettingsRead.promise;
					return { subscriptionStatus: 'active', planId: 'verified-plan' } as any;
				}
				return null;
			});
			const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

			act(() => {
				setSQLiteSession(
					{ uid: 'user1', email: 'user@example.test', ownerId: 'owner-old', role: 'employee' },
					'token-old',
				);
			});
			const { result } = renderHook(() => useOwner());
			await waitFor(() => expect(userReads).toBeGreaterThan(0));
			await waitFor(() => expect(settingsReads).toContain('owner-old'));

			act(() => {
				setSQLiteSession(
					{ uid: 'user1', email: 'user@example.test', ownerId: 'owner-verified', role: 'admin' },
					'token-verified',
				);
			});
			await waitFor(() => expect(result.current.ownerId).toBe('owner-verified'));
			await waitFor(() => expect(userReads).toBeGreaterThan(1));
			await waitFor(() => expect(settingsReads).toContain('owner-verified'));

			if (completion === 'resolve') {
				oldRead.resolve({
					id: 'user1',
					ownerId: 'owner-old',
					role: 'employee',
					accessRights: { inventory: false },
				});
				oldSettingsRead.resolve({ subscriptionStatus: 'expired', planId: 'old-plan' });
			} else {
				oldRead.reject(new Error('delayed previous-session failure'));
				oldSettingsRead.reject(new Error('delayed previous-session settings failure'));
			}

			await act(async () => {
				await Promise.all([
					oldRead.promise.catch(() => undefined),
					oldSettingsRead.promise.catch(() => undefined),
				]);
			});
			await waitFor(() => {
				expect(result.current.ownerId).toBe('owner-verified');
				expect(result.current.role).toBe('admin');
				expect(result.current.accessRights).toEqual({ inventory: true });
				expect(result.current.isPro).toBe(true);
				expect(result.current.settingsData?.planId).toBe('verified-plan');
				expect(localStorage.getItem('dunvex_owner_id')).toBe('owner-verified');
			});
			expect(getDocument).toHaveBeenCalled();
			expect(consoleError).not.toHaveBeenCalledWith(
				'useOwner: User snapshot error',
				expect.any(Error),
			);
		},
	);
});
