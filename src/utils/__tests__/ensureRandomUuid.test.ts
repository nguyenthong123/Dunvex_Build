import { describe, expect, it } from 'vitest';
import { ensureRandomUuid, fallbackRandomUuid } from '../ensureRandomUuid';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('ensureRandomUuid (http khong phai secure context)', () => {
	it('fallback tao UUID v4 hop le va khong trung', () => {
		const ids = new Set(Array.from({ length: 200 }, () => fallbackRandomUuid()));
		expect(ids.size).toBe(200);
		for (const id of ids) expect(id).toMatch(UUID_V4);
	});

	it('cai crypto.randomUUID khi trinh duyet khong co (http nip.io)', () => {
		const original = crypto.randomUUID;
		// Gia lap insecure context: randomUUID khong ton tai.
		Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true, writable: true });
		try {
			expect(typeof crypto.randomUUID).not.toBe('function');
			ensureRandomUuid();
			expect(typeof crypto.randomUUID).toBe('function');
			expect(crypto.randomUUID()).toMatch(UUID_V4);
		} finally {
			Object.defineProperty(crypto, 'randomUUID', { value: original, configurable: true, writable: true });
		}
	});
});
