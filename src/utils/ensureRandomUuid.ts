// crypto.randomUUID() chi co trong secure context (HTTPS/localhost).
// Ban web cu con chay qua http://*.nip.io de chong chay: o do ham nay
// khong ton tai va Attendance/useOrderForm/PurchaseOrders crash ngay
// khi render. Cai ban du phong ngay khi module nay duoc import dau tien
// (src/main.tsx) de moi cho goi crypto.randomUUID() deu chay duoc.

export function fallbackRandomUuid(): string {
	const bytes = new Uint8Array(16);
	if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
		crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
	}
	bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
	bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant RFC 4122
	const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function ensureRandomUuid(): void {
	if (typeof crypto === 'undefined') return;
	if (typeof crypto.randomUUID === 'function') return;
	try {
		Object.defineProperty(crypto, 'randomUUID', {
			value: fallbackRandomUuid,
			configurable: true,
			writable: true,
		});
	} catch {
		// Mot so trinh duyet khoa object crypto: gan truc tiep lam duong cuoi.
		(crypto as { randomUUID?: () => string }).randomUUID = fallbackRandomUuid;
	}
}

ensureRandomUuid();
