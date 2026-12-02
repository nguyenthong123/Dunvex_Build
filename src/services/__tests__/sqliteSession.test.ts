import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  getSQLiteSessionGeneration,
  isCurrentSQLiteSession,
  onSQLiteAuthStateChanged,
  setSQLiteSession,
} from '../sqliteSession';

describe('SQLite session publication', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('publishes the verified owner to subscribers once and invalidates responses from the prior session', () => {
    const storage = new Map<string, string>();
    const dispatched: string[] = [];
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) || null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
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
      dispatchEvent: (event: any) => {
        dispatched.push(event.type);
        return true;
      },
    });

    const receivedOwners: Array<string | null> = [];
    const unsubscribe = onSQLiteAuthStateChanged((user) => {
      receivedOwners.push(user?.ownerId || null);
    });
    setSQLiteSession({ uid: 'user-a', ownerId: 'owner-a', email: 'a@example.test' }, 'token-a');
    const oldGeneration = getSQLiteSessionGeneration();

    setSQLiteSession({ uid: 'user-a', ownerId: 'owner-b', email: 'a@example.test' }, 'token-a');

    expect(receivedOwners).toEqual([null, 'owner-a', 'owner-b']);
    expect(dispatched.filter((event) => event === 'dunvex_login')).toHaveLength(2);
    expect(isCurrentSQLiteSession(oldGeneration, 'token-a', 'user-a')).toBe(false);
    expect(getSQLiteSessionGeneration()).toBeGreaterThan(oldGeneration);
    unsubscribe();
  });
});
