import { db, collection, getDocs, query, where, doc, getDoc, setDoc, addDoc, serverTimestamp } from '../services/firebase';
import { formatDateVN } from './dateUtils';
import { normalizePhoneDisplay } from './validation';
import { isNativeApp } from './platform';
import { getCollection } from '../services/apiClient';
import { ramStore } from '../services/ramStore';

/**
 * Chuẩn hóa số điện thoại xuất Excel:
 * - Đi qua normalizePhoneDisplay
 * - Nếu là number và chuỗi kết quả có đúng 9 chữ số, thêm '0' ở đầu
 */
export function formatPhoneForExcel(phone: unknown): string {
	const s = normalizePhoneDisplay(phone);
	if (typeof phone === 'number' && Number.isFinite(phone) && /^\d{9}$/.test(s)) {
		return '0' + s;
	}
	return s;
}

function normalizePhoneKey(phone: unknown): string {
	return formatPhoneForExcel(phone).replace(/\D/g, '');
}

function normalizeName(name: unknown): string {
	return String(name ?? '')
		.trim()
		.replace(/\s+/g, ' ')
		.toLowerCase();
}

/**
 * Chuyển các kiểu ngày (Date, ISO string, dd/MM/yyyy, Firestore Timestamp {seconds}, number ms) sang YYYY-MM-DD.
 * Trả về '' nếu không hợp lệ hoặc object không phải ngày.
 */
export function formatDateISO(raw: unknown): string {
	if (raw === null || raw === undefined || raw === '') return '';

	let d: Date | null = null;
	if (raw instanceof Date) {
		d = raw;
	} else if (typeof raw === 'object') {
		const obj = raw as Record<string, any>;
		if (typeof obj.toDate === 'function') {
			d = obj.toDate();
		} else if (typeof obj.seconds === 'number' && Number.isFinite(obj.seconds)) {
			d = new Date(obj.seconds * 1000);
		} else {
			return '';
		}
	} else if (typeof raw === 'number' && Number.isFinite(raw)) {
		d = new Date(raw);
	} else if (typeof raw === 'string') {
		const s = raw.trim();
		if (!s) return '';
		if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
			return s.slice(0, 10);
		}
		const vnMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
		if (vnMatch) {
			const day = vnMatch[1].padStart(2, '0');
			const month = vnMatch[2].padStart(2, '0');
			const year = vnMatch[3];
			return `${year}-${month}-${day}`;
		}
		d = new Date(s);
	}

	if (!d || isNaN(d.getTime())) return '';
	const year = d.getFullYear();
	const month = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${year}-${month}-${day}`;
}

function formatTimeDisplay(strVal: unknown, msVal: unknown): string {
	if (typeof strVal === 'string' && strVal.trim()) {
		return strVal.trim();
	}
	if (typeof msVal === 'number' && Number.isFinite(msVal)) {
		const d = new Date(msVal);
		if (!isNaN(d.getTime())) {
			return d.toLocaleTimeString('vi-VN', { hour12: false });
		}
	}
	return '';
}

function sanitizeShortImageUrl(url: unknown): string {
	if (typeof url !== 'string') return '';
	const trimmed = url.trim();
	if (!trimmed) return '';
	if (/^data:/i.test(trimmed)) return '';
	if (/^https?:\/\//i.test(trimmed) && trimmed.length <= 500) {
		return trimmed;
	}
	return '';
}

function parseExportDate(rawDate: unknown): Date | null {
	if (rawDate === null || rawDate === undefined || rawDate === '') return null;
	let d: Date | null = null;
	if (rawDate instanceof Date) {
		d = rawDate;
	} else if (typeof rawDate === 'string' || typeof rawDate === 'number') {
		d = new Date(rawDate);
	} else if (rawDate && typeof rawDate === 'object') {
		const obj = rawDate as Record<string, any>;
		if (typeof obj.toDate === 'function') {
			d = obj.toDate();
		} else if (typeof obj.seconds === 'number' && Number.isFinite(obj.seconds)) {
			d = new Date(obj.seconds * 1000);
		}
	}
	if (!d || isNaN(d.getTime())) return null;
	return d;
}

function filterByDate(data: any[], startTS: Date | null, endTS: Date | null) {
	if (!Array.isArray(data)) return [];
	if (!startTS && !endTS) return data;
	return data.filter((item) => {
		if (!item.createdAt && !item.orderDate && !item.date) return true;
		const rawDate = item.orderDate || item.date || item.createdAt;
		const d = parseExportDate(rawDate);
		if (!d) return true;
		if (startTS && d < startTS) return false;
		if (endTS && d > endTS) return false;
		return true;
	});
}

function filterCatalogByDateOrRefs(
	data: any[],
	startTS: Date | null,
	endTS: Date | null,
	referencedIds: Set<string>
): any[] {
	if (!Array.isArray(data)) return [];
	if (!startTS && !endTS) return data;
	return data.filter((item) => {
		if (!item) return false;
		const idStr = item.id ? String(item.id).trim() : '';
		if (idStr && referencedIds.has(idStr)) return true;

		const d = parseExportDate(item.createdAt);
		if (!d) return true;
		if (startTS && d < startTS) return false;
		if (endTS && d > endTS) return false;
		return true;
	});
}

export function buildWorksheetWithHeaders(XLSX: any, rows: Record<string, any>[], headers: string[]) {
	if (!rows || rows.length === 0) {
		return XLSX.utils.aoa_to_sheet([headers]);
	}
	return XLSX.utils.json_to_sheet(rows, { header: headers });
}

// ── Shared column headers & formatters (used by both full export and view buttons) ──

export const CUSTOMER_EXCEL_HEADERS = [
	'STT',
	'ID khách hàng',
	'Mã hiển thị',
	'Tên khách hàng',
	'Tên cơ sở / Cửa hàng',
	'Số điện thoại',
	'Email',
	'Địa chỉ',
	'Vĩ độ',
	'Kinh độ',
	'Tuyến đường / Khu vực',
	'Phân loại',
	'Số dư công nợ hiện tại (đ)',
	'Hạn mức công nợ (đ)',
	'Mã số thuế',
	'Tên xuất HĐ',
	'Địa chỉ xuất HĐ',
	'SĐT xuất HĐ',
	'Trạng thái',
	'Ghi chú',
	'Ngày tạo',
	'Ngày tạo ISO'
];

export function formatCustomerRowsForExcel(customers: any[]): Record<string, any>[] {
	return (customers || []).map((c, idx) => ({
		'STT': idx + 1,
		'ID khách hàng': c.id ? String(c.id) : '',
		'Mã hiển thị': c.id ? String(c.id).slice(0, 8).toUpperCase() : '',
		'Tên khách hàng': c.name || '',
		'Tên cơ sở / Cửa hàng': c.businessName || '',
		'Số điện thoại': formatPhoneForExcel(c.phone),
		'Email': c.email || '',
		'Địa chỉ': c.address || '',
		'Vĩ độ': c.lat !== undefined && c.lat !== null && c.lat !== '' ? Number(c.lat) : '',
		'Kinh độ': c.lng !== undefined && c.lng !== null && c.lng !== '' ? Number(c.lng) : '',
		'Tuyến đường / Khu vực': c.route || '',
		'Phân loại': c.type || 'Chưa phân loại',
		'Số dư công nợ hiện tại (đ)': Number(c.debt ?? 0),
		'Hạn mức công nợ (đ)': Number(c.creditLimit ?? 0),
		'Mã số thuế': c.taxCode || '',
		'Tên xuất HĐ': c.taxName || '',
		'Địa chỉ xuất HĐ': c.taxAddress || '',
		'SĐT xuất HĐ': formatPhoneForExcel(c.taxPhone),
		'Trạng thái': c.status || 'Hoạt động',
		'Ghi chú': c.note || '',
		'Ngày tạo': c.createdAt ? formatDateVN(c.createdAt) : '',
		'Ngày tạo ISO': formatDateISO(c.createdAt)
	}));
}

export const PRODUCT_EXCEL_HEADERS = [
	'STT',
	'ID sản phẩm',
	'Mã SKU',
	'Số Seri',
	'Tên sản phẩm',
	'Danh mục',
	'Đơn vị tính',
	'Quy cách',
	'Đóng gói',
	'Tỷ trọng',
	'Giá bán (đ)',
	'Giá vốn (đ)',
	'Tồn kho',
	'ID sản phẩm kho nguồn',
	'Không tính lợi nhuận',
	'Áp hệ số chi phí',
	'Trạng thái',
	'Ghi chú',
	'Ngày tạo',
	'Ngày tạo ISO'
];

export function formatProductRowsForExcel(products: any[]): Record<string, any>[] {
	return (products || []).map((p, idx) => ({
		'STT': idx + 1,
		'ID sản phẩm': p.id ? String(p.id) : '',
		'Mã SKU': p.sku || p.product_code || '',
		'Số Seri': p.serialNumber || '',
		'Tên sản phẩm': p.name || '',
		'Danh mục': p.category || '',
		'Đơn vị tính': p.unit || '',
		'Quy cách': p.specification || '',
		'Đóng gói': p.packaging || '',
		'Tỷ trọng': p.density !== undefined && p.density !== null ? p.density : '',
		'Giá bán (đ)': Number(p.priceSell ?? p.base_price ?? 0),
		'Giá vốn (đ)': Number(p.priceImport ?? p.buyPrice ?? p.costPrice ?? 0),
		'Tồn kho': Number(p.stock ?? p.inventory ?? 0),
		'ID sản phẩm kho nguồn': p.linkedProductId ? String(p.linkedProductId) : '',
		'Không tính lợi nhuận': Boolean(p.excludeProfit),
		'Áp hệ số chi phí': Boolean(p.applyOverheadCost),
		'Trạng thái': p.status || 'Đang kinh doanh',
		'Ghi chú': p.note || '',
		'Ngày tạo': p.createdAt ? formatDateVN(p.createdAt) : '',
		'Ngày tạo ISO': formatDateISO(p.createdAt)
	}));
}

export const CUSTOMER_DEBT_SUMMARY_EXCEL_HEADERS = [
	'STT',
	'ID khách hàng',
	'Tên đối tác',
	'Tên cơ sở',
	'Số điện thoại',
	'Tổng mua (đ)',
	'Đã thanh toán (đ)',
	'Dư nợ hiện tại (đ)',
	'Hạn mức nợ (đ)',
	'Giao dịch gần nhất',
	'Giao dịch gần nhất ISO'
];

export function formatCustomerDebtSummaryRowsForExcel(rows: any[]): Record<string, any>[] {
	return (rows || []).map((r, idx) => ({
		'STT': idx + 1,
		'ID khách hàng': r.id ? String(r.id) : '',
		'Tên đối tác': r.name || '',
		'Tên cơ sở': r.businessName || '',
		'Số điện thoại': formatPhoneForExcel(r.phone),
		'Tổng mua (đ)': Number(r.totalOrdersAmount || 0),
		'Đã thanh toán (đ)': Number(r.totalPaymentsAmount || 0),
		'Dư nợ hiện tại (đ)': Number(r.currentDebt || 0),
		'Hạn mức nợ (đ)': Number(r.creditLimit || 0),
		'Giao dịch gần nhất': r.lastTxDate || '',
		'Giao dịch gần nhất ISO': formatDateISO(r.lastTxDate)
	}));
}

// ── Entity Matchers ──

interface CustomerMatchResult {
	customerId: string;
	status: 'Đã khớp' | 'Trùng tên' | 'Khách vãng lai' | 'Không tìm thấy' | 'Không tìm thấy (bản ghi gốc đã xoá)';
	customer: any | null;
}

function createCustomerMatcher(customers: any[]) {
	const byId = new Map<string, any>();
	const byPhone = new Map<string, any[]>();
	const byName = new Map<string, any[]>();
	const byBusinessName = new Map<string, any[]>();

	for (const c of customers || []) {
		if (!c || !c.id) continue;
		const idStr = String(c.id);
		byId.set(idStr, c);

		const phoneKey = normalizePhoneKey(c.phone);
		if (phoneKey) {
			const arr = byPhone.get(phoneKey) || [];
			arr.push(c);
			byPhone.set(phoneKey, arr);
		}

		const nameKey = normalizeName(c.name);
		if (nameKey) {
			const arr = byName.get(nameKey) || [];
			arr.push(c);
			byName.set(nameKey, arr);
		}

		const bizKey = normalizeName(c.businessName);
		if (bizKey) {
			const arr = byBusinessName.get(bizKey) || [];
			arr.push(c);
			byBusinessName.set(bizKey, arr);
		}
	}

	return function resolveCustomer(input: {
		customerId?: unknown;
		customerName?: unknown;
		customerPhone?: unknown;
	}): CustomerMatchResult {
		const rawId = input.customerId ? String(input.customerId).trim() : '';
		const isGuestId = rawId.startsWith('guest_');

		if (rawId && !isGuestId) {
			const exact = byId.get(rawId);
			if (exact) {
				return { customerId: String(exact.id), status: 'Đã khớp', customer: exact };
			}
			// §2.5(c): Khi dòng CÓ ID mà ID không còn trong danh mục (đã xoá), KHÔNG fallback sang SĐT/tên
			// để tránh nối nhầm sang khách khác; giữ nguyên ID gốc ở cột 'ID khách hàng gốc'.
			return { customerId: '', status: 'Không tìm thấy (bản ghi gốc đã xoá)', customer: null };
		}

		const rawName = input.customerName ? String(input.customerName) : '';
		const guestFallbackName = isGuestId ? rawId.slice(6) : '';
		const nameKey = normalizeName(rawName) || normalizeName(guestFallbackName);
		const phoneKey = normalizePhoneKey(input.customerPhone);

		if (nameKey === 'khách vãng lai') {
			return { customerId: '', status: 'Khách vãng lai', customer: null };
		}

		if (phoneKey) {
			const phoneMatches = byPhone.get(phoneKey) || [];
			if (phoneMatches.length === 1) {
				return { customerId: String(phoneMatches[0].id), status: 'Đã khớp', customer: phoneMatches[0] };
			}
			if (phoneMatches.length > 1 && nameKey) {
				const narrowed = phoneMatches.filter((c) => normalizeName(c.name) === nameKey);
				if (narrowed.length === 1) {
					return { customerId: String(narrowed[0].id), status: 'Đã khớp', customer: narrowed[0] };
				}
			}
		}

		if (nameKey) {
			const nameMatches = byName.get(nameKey) || [];
			if (nameMatches.length === 1) {
				return { customerId: String(nameMatches[0].id), status: 'Đã khớp', customer: nameMatches[0] };
			}
			if (nameMatches.length > 1) {
				return { customerId: '', status: 'Trùng tên', customer: null };
			}

			const bizMatches = byBusinessName.get(nameKey) || [];
			if (bizMatches.length === 1) {
				return { customerId: String(bizMatches[0].id), status: 'Đã khớp', customer: bizMatches[0] };
			}
			if (bizMatches.length > 1) {
				return { customerId: '', status: 'Trùng tên', customer: null };
			}
		}

		if (isGuestId) {
			return { customerId: '', status: 'Khách vãng lai', customer: null };
		}
		return { customerId: '', status: 'Không tìm thấy', customer: null };
	};
}

interface ProductMatchResult {
	productId: string;
	suggestedProductId?: string;
	status: 'Đã khớp' | 'Cần xác nhận SKU' | 'Trùng sản phẩm' | 'Không tìm thấy' | 'Không tìm thấy (bản ghi gốc đã xoá)';
	product: any | null;
}

function createProductMatcher(products: any[]) {
	const byId = new Map<string, any>();
	const bySku = new Map<string, any[]>();
	const byName = new Map<string, any[]>();

	for (const p of products || []) {
		if (!p || !p.id) continue;
		const idStr = String(p.id);
		byId.set(idStr, p);

		const skuKey = String(p.sku || p.product_code || '').trim().toLowerCase();
		if (skuKey) {
			const arr = bySku.get(skuKey) || [];
			arr.push(p);
			bySku.set(skuKey, arr);
		}

		const nameKey = normalizeName(p.name);
		if (nameKey) {
			const arr = byName.get(nameKey) || [];
			arr.push(p);
			byName.set(nameKey, arr);
		}
	}

	return function resolveProduct(input: {
		productId?: unknown;
		id?: unknown;
		sku?: unknown;
		name?: unknown;
	}): ProductMatchResult {
		const candidateIds = [input.productId, input.id]
			.map((v) => (v !== undefined && v !== null ? String(v).trim() : ''))
			.filter(Boolean);

		if (candidateIds.length > 0) {
			for (const cid of candidateIds) {
				const exact = byId.get(cid);
				if (exact) {
					return { productId: String(exact.id), status: 'Đã khớp', product: exact };
				}
			}
			// §2.5(c): Khi dòng CÓ productId/id mà không còn trong danh mục (đã xoá), KHÔNG fallback sang SKU/tên.
			return { productId: '', status: 'Không tìm thấy (bản ghi gốc đã xoá)', product: null };
		}

		const skuKey = String(input.sku || '').trim().toLowerCase();
		if (skuKey) {
			const skuMatches = bySku.get(skuKey) || [];
			if (skuMatches.length === 1) {
				// B3: SKU chỉ là đề xuất, không tự gán productId khi chưa xác nhận
				return { productId: '', suggestedProductId: String(skuMatches[0].id), status: 'Cần xác nhận SKU', product: skuMatches[0] };
			}
			if (skuMatches.length > 1) {
				return { productId: '', status: 'Trùng sản phẩm', product: null };
			}
		}

		const nameKey = normalizeName(input.name);
		if (nameKey) {
			const nameMatches = byName.get(nameKey) || [];
			if (nameMatches.length >= 1) {
				return { productId: '', status: 'Trùng sản phẩm', product: null };
			}
		}

		return { productId: '', status: 'Không tìm thấy', product: null };
	};
}

function pickMostFrequent<T>(entries: Array<{ value: T; ts: number }>): T | undefined {
	const counts = new Map<string, { value: T; count: number; maxTs: number }>();
	for (const entry of entries) {
		if (entry.value === null || entry.value === undefined || entry.value === '') continue;
		const key = String(entry.value).trim();
		if (!key) continue;
		const prev = counts.get(key);
		if (prev) {
			prev.count += 1;
			if (entry.ts > prev.maxTs) {
				prev.maxTs = entry.ts;
				prev.value = entry.value;
			}
		} else {
			counts.set(key, { value: entry.value, count: 1, maxTs: entry.ts });
		}
	}
	let best: { value: T; count: number; maxTs: number } | undefined;
	for (const item of counts.values()) {
		if (!best || item.count > best.count || (item.count === best.count && item.maxTs > best.maxTs)) {
			best = item;
		}
	}
	return best?.value;
}

function recoverDeletedCustomers(
	rawCustomers: any[],
	orders: any[],
	debts: any[],
	payments: any[]
): any[] {
	// §2.5(d) Giới hạn đã biết: dòng nợ (debts) của khách đã xoá đã bị xoá theo lúc xoá khách
	// nên KHÔNG khôi phục được lịch sử nợ của họ từ sổ nợ — khách khôi phục có nợ sổ = 0;
	// số dư đầu kỳ (nếu cần) phải lấy từ 'Còn nợ' trên các đơn còn lại hoặc rà tay.
	const existingIds = new Set((rawCustomers || []).filter((c) => c?.id).map((c) => String(c.id).trim()));
	const grouped = new Map<string, { names: Array<{ value: string; ts: number }>; phones: Array<{ value: unknown; ts: number }>; minTs: number }>();

	const collect = (rawId: unknown, name: unknown, phone: unknown, rawDate: unknown) => {
		const id = rawId ? String(rawId).trim() : '';
		if (!id || id.startsWith('guest_') || existingIds.has(id)) return;
		const d = parseExportDate(rawDate);
		const ts = d ? d.getTime() : 0;
		let bucket = grouped.get(id);
		if (!bucket) {
			bucket = { names: [], phones: [], minTs: Infinity };
			grouped.set(id, bucket);
		}
		if (name && String(name).trim()) bucket.names.push({ value: String(name).trim(), ts });
		if (phone !== undefined && phone !== null && String(phone).trim() !== '') bucket.phones.push({ value: phone, ts });
		if (d && ts < bucket.minTs) bucket.minTs = ts;
	};

	for (const o of orders || []) collect(o?.customerId, o?.customerName, o?.customerPhone, o?.orderDate || o?.createdAt);
	for (const d of debts || []) collect(d?.customerId, d?.customerName, d?.customerPhone, d?.createdAt);
	for (const p of payments || []) collect(p?.customerId, p?.customerName, p?.customerPhone, p?.date || p?.createdAt);

	const recovered: any[] = [];
	for (const [id, bucket] of grouped.entries()) {
		recovered.push({
			id,
			name: pickMostFrequent(bucket.names) || '',
			phone: pickMostFrequent(bucket.phones) ?? '',
			debt: 0,
			status: 'Khôi phục từ giao dịch (bản ghi gốc đã xoá)',
			createdAt: bucket.minTs < Infinity ? new Date(bucket.minTs).toISOString() : ''
		});
	}
	return recovered;
}

function recoverDeletedProducts(
	rawProducts: any[],
	orders: any[],
	purchaseOrders: any[],
	inventoryLogs: any[]
): any[] {
	const existingIds = new Set((rawProducts || []).filter((p) => p?.id).map((p) => String(p.id).trim()));
	type ProdBucket = {
		names: Array<{ value: string; ts: number }>;
		skus: Array<{ value: string; ts: number }>;
		units: Array<{ value: string; ts: number }>;
		specs: Array<{ value: string; ts: number }>;
		priceSells: Array<{ value: number; ts: number }>;
		priceImports: Array<{ value: number; ts: number }>;
		minTs: number;
	};
	const grouped = new Map<string, ProdBucket>();

	const ensureBucket = (id: string): ProdBucket => {
		let b = grouped.get(id);
		if (!b) {
			b = { names: [], skus: [], units: [], specs: [], priceSells: [], priceImports: [], minTs: Infinity };
			grouped.set(id, b);
		}
		return b;
	};

	for (const o of orders || []) {
		const d = parseExportDate(o?.orderDate || o?.createdAt);
		const ts = d ? d.getTime() : 0;
		for (const item of Array.isArray(o?.items) ? o.items : []) {
			if (!item || typeof item !== 'object') continue;
			const id = item.productId ? String(item.productId).trim() : '';
			if (!id || existingIds.has(id)) continue;
			const b = ensureBucket(id);
			if (d && ts < b.minTs) b.minTs = ts;
			const name = String(item.name || item.productName || '').trim();
			const sku = String(item.sku || item.product_code || '').trim();
			const unit = String(item.unit || '').trim();
			const spec = String(item.specification || '').trim();
			const sell = item.price !== undefined ? Number(item.price) : (item.priceSell !== undefined ? Number(item.priceSell) : NaN);
			const buy = item.buyPrice !== undefined && item.buyPrice !== null ? Number(item.buyPrice) : NaN;
			if (name) b.names.push({ value: name, ts });
			if (sku) b.skus.push({ value: sku, ts });
			if (unit) b.units.push({ value: unit, ts });
			if (spec) b.specs.push({ value: spec, ts });
			if (Number.isFinite(sell)) b.priceSells.push({ value: sell, ts });
			if (Number.isFinite(buy)) b.priceImports.push({ value: buy, ts });
		}
	}

	for (const po of purchaseOrders || []) {
		const d = parseExportDate(po?.orderDate || po?.createdAt);
		const ts = d ? d.getTime() : 0;
		for (const item of Array.isArray(po?.items) ? po.items : []) {
			if (!item || typeof item !== 'object') continue;
			const id = item.productId ? String(item.productId).trim() : '';
			if (!id || existingIds.has(id)) continue;
			const b = ensureBucket(id);
			if (d && ts < b.minTs) b.minTs = ts;
			const name = String(item.name || item.productName || '').trim();
			const sku = String(item.sku || item.product_code || '').trim();
			const buy = item.priceImport !== undefined ? Number(item.priceImport) : (item.price !== undefined ? Number(item.price) : NaN);
			if (name) b.names.push({ value: name, ts });
			if (sku) b.skus.push({ value: sku, ts });
			if (Number.isFinite(buy)) b.priceImports.push({ value: buy, ts });
		}
	}

	for (const log of inventoryLogs || []) {
		const id = log?.productId ? String(log.productId).trim() : '';
		if (!id || existingIds.has(id)) continue;
		const d = parseExportDate(log?.createdAt);
		const ts = d ? d.getTime() : 0;
		const b = ensureBucket(id);
		if (d && ts < b.minTs) b.minTs = ts;
		const name = String(log.productName || '').trim();
		const sku = String(log.sku || log.product_code || '').trim();
		if (name) b.names.push({ value: name, ts });
		if (sku) b.skus.push({ value: sku, ts });
	}

	const recovered: any[] = [];
	for (const [id, b] of grouped.entries()) {
		recovered.push({
			id,
			name: pickMostFrequent(b.names) || '',
			sku: pickMostFrequent(b.skus) || '',
			unit: pickMostFrequent(b.units) || '',
			specification: pickMostFrequent(b.specs) || '',
			priceSell: pickMostFrequent(b.priceSells) ?? 0,
			priceImport: pickMostFrequent(b.priceImports) ?? 0,
			status: 'Khôi phục từ giao dịch (bản ghi gốc đã xoá)',
			createdAt: b.minTs < Infinity ? new Date(b.minTs).toISOString() : ''
		});
	}
	return recovered;
}

/**
 * Universal Native & Web Excel Saver
 */
export async function saveWorkbookToFile(workbook: any, fileName: string): Promise<string> {
	let savedLocation = 'Thư mục Tải về (Downloads)';
	const XLSX = await import('xlsx');

	try {
		const { Capacitor } = await import('@capacitor/core');
		if (Capacitor.isNativePlatform()) {
			const { Filesystem, Directory } = await import('@capacitor/filesystem');
			const base64Data = XLSX.write(workbook, { bookType: 'xlsx', type: 'base64' });

			// Save in Documents directory
			await Filesystem.writeFile({
				path: fileName,
				data: base64Data,
				directory: Directory.Documents,
				recursive: true
			});
			savedLocation = 'Thư mục Documents & Tải về';

			// Also trigger virtual download so Android WebView download listener captures it
			const wbout = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
			const blob = new Blob([wbout], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = fileName;
			document.body.appendChild(a);
			a.click();
			setTimeout(() => {
				try {
					document.body.removeChild(a);
					URL.revokeObjectURL(url);
				} catch {}
			}, 2000);
		} else if (typeof document !== 'undefined') {
			// Web / Desktop Browser
			const wbout = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
			const blob = new Blob([wbout], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = fileName;
			document.body.appendChild(a);
			a.click();
			setTimeout(() => {
				try {
					document.body.removeChild(a);
					URL.revokeObjectURL(url);
				} catch {}
			}, 2000);
		}
	} catch (writeErr) {
		console.warn('[ExcelExport] Native write fallback to XLSX.writeFile:', writeErr);
		XLSX.writeFile(workbook, fileName);
	}

	return savedLocation;
}

export interface ExportDataOptions {
	ownerId: string;
	startDate?: string;
	endDate?: string;
	isEmployee?: boolean;
	role?: string;
	exportCount?: number;
	userEmail?: string;
	displayName?: string;
	uid?: string;
}

export async function exportLocalDataToExcel(
	options: ExportDataOptions
): Promise<{ totalRows: number; fileName: string; savedLocation: string; workbook: any }> {
	const { ownerId, startDate, endDate, exportCount = 0, userEmail = '', displayName = '', uid = '' } = options;
	if (!ownerId) throw new Error('Không tìm thấy mã cửa hàng (ownerId).');

	const startTS = startDate ? new Date(startDate + 'T00:00:00') : null;
	const endTS = endDate ? new Date(endDate + 'T23:59:59') : null;

	const targetCollections = [
		'customers',
		'products',
		'orders',
		'debts',
		'payments',
		'suppliers',
		'supplier_debts',
		'purchase_orders',
		'inventory_logs',
		'checkins',
		'attendance_logs'
	];

	const MASTER_CATALOG_COLLECTIONS = new Set(['customers', 'products', 'suppliers']);
	const localData: Record<string, any[]> = {};
	const rawData: Record<string, any[]> = {};
	const rawDocCounts: Record<string, number> = {};
	const failedCollections: string[] = [];

	// 1. Đọc dữ liệu từ SQLite / REST API với phân trang đầy đủ
	for (const colName of targetCollections) {
		try {
			let items: any[] = [];
			if (isNativeApp()) {
				const snap = await getDocs(query(collection(db, colName), where('ownerId', '==', ownerId)));
				snap.forEach((d: any) => {
					items.push({ id: d.id, ...d.data() });
				});
			} else {
				const BATCH_SIZE = 5000;
				let offset = 0;
				while (true) {
					const batch = await getCollection(colName, {
						where: [`ownerId:==:${ownerId}`],
						limit: BATCH_SIZE,
						offset
					});
					if (!batch || batch.length === 0) break;
					items.push(...batch);
					if (batch.length < BATCH_SIZE) break;
					offset += BATCH_SIZE;
				}
				if (items.length > 0) {
					ramStore.loadDocuments(colName, items, true);
				}
			}

			rawData[colName] = items;
			rawDocCounts[colName] = items.length;
			// Danh mục gốc (Khách hàng, Sản phẩm, Nhà cung cấp) nạp đủ ở đây làm dữ liệu gốc,
			// rồi lọc lại theo ngày/phát sinh ở bước sau trước khi format; matcher khớp ID vẫn dùng rawData đầy đủ nên không mất ID.
			localData[colName] = MASTER_CATALOG_COLLECTIONS.has(colName)
				? items
				: filterByDate(items, startTS, endTS);
		} catch (err: any) {
			console.warn(`[ExcelExport] Failed querying ${colName}:`, err);
			failedCollections.push(colName);
			rawData[colName] = [];
			rawDocCounts[colName] = 0;
			localData[colName] = [];
		}
	}

	if (failedCollections.length === targetCollections.length) {
		throw new Error('Không thể tải dữ liệu từ máy chủ để xuất Excel. Vui lòng kiểm tra mạng hoặc đăng nhập lại.');
	}

	// Dùng toàn bộ danh mục khách hàng & sản phẩm cùng tenant (không bị cắt bởi bộ lọc ngày)
	// để đơn hàng/công nợ/thu tiền trong khoảng ngày vẫn khớp đúng ID gốc.
	const resolveCustomer = createCustomerMatcher(rawData.customers || []);
	const resolveProduct = createProductMatcher(rawData.products || []);

	const referencedSupplierIds = new Set<string>();

	// 2. Định dạng các bảng giao dịch trước để thu thập tập ID danh mục có phát sinh trong khoảng ngày

	// ĐƠN HÀNG & CHI TIẾT ĐƠN HÀNG
	let ordersUnmatchedCount = 0;
	let orderItemsUnmatchedCount = 0;
	const unmatchedManualRows: Record<string, any>[] = [];

	const debtIncreaseByOrderId = new Map<string, number>();
	let totalDebtIncrease = 0;
	let totalDebtPayment = 0;
	let totalDebtAdjustment = 0;
	for (const d of localData.debts || []) {
		const amt = Number(d?.amount ?? d?.totalDebt ?? d?.debt ?? 0);
		if (d?.type === 'debt_increase') {
			totalDebtIncrease += amt;
			if (d.orderId) {
				const oid = String(d.orderId).replace(/^#/, '').trim();
				if (oid) {
					debtIncreaseByOrderId.set(oid, (debtIncreaseByOrderId.get(oid) || 0) + amt);
				}
			}
		} else if (d?.type === 'payment') {
			totalDebtPayment += amt;
		} else {
			totalDebtAdjustment += amt;
		}
	}

	let overheadRate = 8.5;
	if (localData.orders && localData.orders.length > 0) {
		try {
			const settingsSnap = await getDoc(doc(db, 'settings', ownerId));
			if (settingsSnap.exists() && settingsSnap.data()?.overheadRate !== undefined) {
				overheadRate = Number(settingsSnap.data().overheadRate);
			}
		} catch {}
	}

	const EXCLUDE_PROFIT_KEYWORDS = ['ứng tiền', 'ung tien', 'ưng tiền', 'ứng trước', 'ung truoc', 'tạm ứng', 'tam ung'];
	const isExcludedFromProfit = (name: string, flag: any) => {
		if (flag) return true;
		if (!name) return false;
		const lower = String(name).toLowerCase();
		return EXCLUDE_PROFIT_KEYWORDS.some((kw) => lower.includes(kw));
	};

	const ordersFormatted: Record<string, any>[] = [];
	const orderDetails: Record<string, any>[] = [];
	let detailIdx = 1;

	for (let idx = 0; idx < (localData.orders || []).length; idx++) {
		const o = localData.orders[idx];
		const totalAmt = Number(o.totalAmount ?? o.finalTotal ?? 0);
		const subTotalAmt = Number(o.subTotal ?? o.totalAmount ?? 0);
		const paidAmt = Number(o.paidAmount ?? 0);
		const remainingDebt = o.debtAmount !== undefined ? Number(o.debtAmount) : Math.max(0, totalAmt - paidAmt);

		const custMatch = resolveCustomer({
			customerId: o.customerId,
			customerName: o.customerName,
			customerPhone: o.customerPhone
		});
		const orderIdStr = o.id ? String(o.id) : '';
		const orderCodeStr = o.order_code || o.orderCode || '';
		const orderDateVN = o.orderDate ? formatDateVN(o.orderDate) : (o.createdAt ? formatDateVN(o.createdAt) : '');
		const orderDateISO = formatDateISO(o.orderDate || o.createdAt);

		if (!custMatch.customerId) {
			ordersUnmatchedCount++;
			unmatchedManualRows.push({
				'Sheet gốc': 'Đơn hàng',
				'ID dòng': orderIdStr,
				'ID đơn hàng': orderIdStr,
				'Tên': o.customerName || '',
				'SĐT / SKU': formatPhoneForExcel(o.customerPhone),
				'Ngày': orderDateISO,
				'Số tiền': totalAmt,
				'Lý do': custMatch.status
			});
		}

		const rawBizName = (o.customerBusinessName || '').trim();
		const custName = (o.customerName || '').trim();
		const resolvedBizName =
			rawBizName && normalizeName(rawBizName) === normalizeName(custName)
				? (custMatch.customer?.businessName || '')
				: (rawBizName || custMatch.customer?.businessName || '');

		const paymentStatusLabel =
			(totalAmt > 0 && paidAmt >= totalAmt) || o.isPaid
				? 'Đã thanh toán'
				: paidAmt > 0
					? 'Thanh toán 1 phần'
					: 'Chưa thanh toán';
		const orderIdKey = orderIdStr.replace(/^#/, '').trim();
		const orderDebtIncrease = orderIdKey ? (debtIncreaseByOrderId.get(orderIdKey) ?? 0) : 0;

		ordersFormatted.push({
			'STT': idx + 1,
			'ID đơn hàng': orderIdStr,
			'Mã đơn': orderCodeStr,
			'ID khách hàng': custMatch.customerId,
			'ID khách hàng gốc': o.customerId ? String(o.customerId).trim() : '',
			'Trạng thái khớp khách': custMatch.status,
			'Ngày đặt hàng': orderDateVN,
			'Ngày đặt ISO': orderDateISO,
			'Tên khách hàng': custMatch.customer?.name || o.customerName || '',
			'Tên gốc trong dòng': o.customerName || '',
			'Tên cơ sở': resolvedBizName,
			'Số điện thoại': formatPhoneForExcel(o.customerPhone || custMatch.customer?.phone),
			'Địa chỉ giao': o.shippingAddress || o.customerAddress || '',
			'Tổng tiền hàng': subTotalAmt,
			'Giảm giá': Number(o.discountAmt ?? o.discountValue ?? 0),
			'Phí vận chuyển': Number(o.shippingFee ?? o.adjustmentValue ?? 0),
			'Tổng thanh toán': totalAmt,
			'Đã thanh toán': paidAmt,
			'Còn nợ': remainingDebt,
			'Tăng nợ theo sổ (đ)': orderDebtIncrease,
			'Mã giảm giá': o.couponCode || '',
			'ID chiết khấu': o.rebateId ? String(o.rebateId) : '',
			'Tiền chiết khấu': Number(o.rebateAmount ?? 0),
			'Trạng thái thanh toán': paymentStatusLabel,
			'Trạng thái đơn': o.status || '',
			'Trạng thái giao hàng': o.deliveryStatus || '',
			'Ghi chú': o.note || '',
			'ID người lập': o.createdBy ? String(o.createdBy) : '',
			'Tên người lập': o.createdByDisplayName || o.createdByEmail || o.createdBy || 'Admin'
		});

		if (o.items && Array.isArray(o.items)) {
			for (const item of o.items) {
				const rawItem = typeof item === 'object' && item !== null ? item : { name: String(item ?? '') };
				const prodName = rawItem.name || rawItem.productName || '';
				const rawSku = rawItem.sku || rawItem.product_code || '';
				const prodMatch = resolveProduct({
					productId: rawItem.productId,
					id: rawItem.id,
					sku: rawSku,
					name: prodName
				});
				const qty = Number(rawItem.qty ?? 0);
				const priceSell = Number(rawItem.price !== undefined ? rawItem.price : (rawItem.priceSell ?? 0));
				if (!prodMatch.productId) {
					orderItemsUnmatchedCount++;
					unmatchedManualRows.push({
						'Sheet gốc': 'Chi tiết đơn hàng',
						'ID dòng': rawItem.id ? String(rawItem.id) : '',
						'ID đơn hàng': orderIdStr,
						'Tên': prodName,
						'SĐT / SKU': rawSku,
						'Ngày': orderDateISO,
						'Số tiền': priceSell * qty,
						'Lý do': prodMatch.status
					});
				}

				const matchedProd = prodMatch.product || {};
				const excluded = isExcludedFromProfit(prodName, rawItem.excludeProfit || matchedProd.excludeProfit);
				const applyOverhead =
					rawItem.applyOverheadCost !== undefined
						? Boolean(rawItem.applyOverheadCost)
						: Boolean(matchedProd.applyOverheadCost);

				const buyPrice = Number(
					rawItem.buyPrice !== undefined && rawItem.buyPrice !== null
						? rawItem.buyPrice
						: (matchedProd.priceImport ?? matchedProd.costPrice ?? matchedProd.buyPrice ?? 0)
				);

				let unitProfit = 0;
				let profit = 0;
				if (!excluded) {
					let effectiveCost = buyPrice;
					if (applyOverhead && overheadRate > 0) {
						effectiveCost = buyPrice * (1 + overheadRate / 100);
					}
					unitProfit = priceSell - effectiveCost;
					profit = unitProfit * qty;
				}

				orderDetails.push({
					'STT': detailIdx++,
					'ID đơn hàng': orderIdStr,
					'Mã đơn': orderCodeStr,
					'ID khách hàng': custMatch.customerId,
					'ID sản phẩm': prodMatch.productId,
					'ID sản phẩm gốc': rawItem.productId ? String(rawItem.productId).trim() : (rawItem.id ? String(rawItem.id).trim() : ''),
					'Trạng thái khớp sản phẩm': prodMatch.status,
					'Mã SKU': rawSku || matchedProd.sku || matchedProd.product_code || '',
					'Ngày đặt hàng': orderDateVN,
					'Ngày đặt ISO': orderDateISO,
					'Khách hàng': custMatch.customer?.name || o.customerName || '',
					'Tên cơ sở': resolvedBizName,
					'Tên sản phẩm': prodMatch.product?.name || prodName,
					'Tên gốc trong dòng': prodName,
					'Quy cách': rawItem.specification || matchedProd.specification || '',
					'Số lượng': qty,
					'Đơn vị': rawItem.unit || matchedProd.unit || '',
					'Đơn giá bán': priceSell,
					'Thành tiền': priceSell * qty,
					'Giá vốn': Math.round(buyPrice),
					'Lợi nhuận': Math.round(profit),
					'Lợi nhuận/ĐV': Math.round(unitProfit),
					'Người tạo': o.createdByDisplayName || o.createdByEmail || o.createdBy || 'Admin',
					'Ghi chú dòng': rawItem.note || rawItem.notes || ''
				});
			}
		}
	}

	// CÔNG NỢ KHÁCH (Sổ phát sinh debts)
	let debtsUnmatchedCount = 0;
	const debtsFormatted = (localData.debts || []).map((d, idx) => {
		const custMatch = resolveCustomer({
			customerId: d.customerId,
			customerName: d.customerName,
			customerPhone: d.customerPhone
		});
		if (!custMatch.customerId) {
			debtsUnmatchedCount++;
			unmatchedManualRows.push({
				'Sheet gốc': 'Công nợ',
				'ID dòng': d.id ? String(d.id) : '',
				'ID đơn hàng': d.orderId ? String(d.orderId).replace(/^#/, '') : '',
				'Tên': d.customerName || '',
				'SĐT / SKU': formatPhoneForExcel(d.customerPhone),
				'Ngày': formatDateISO(d.createdAt),
				'Số tiền': Number(d.amount ?? d.totalDebt ?? d.debt ?? 0),
				'Lý do': custMatch.status
			});
		}

		const debtTypeLabel =
			d.type === 'debt_increase'
				? 'debt_increase - Tăng nợ (Đơn hàng)'
				: d.type === 'payment'
					? 'payment - Thanh toán'
					: d.type === 'cancellation'
						? 'cancellation - Hủy / Giảm nợ'
						: (d.type || 'Biến động nợ');

		return {
			'STT': idx + 1,
			'ID dòng': d.id ? String(d.id) : '',
			'ID khách hàng': custMatch.customerId,
			'ID khách hàng gốc': d.customerId ? String(d.customerId).trim() : '',
			'Trạng thái khớp khách': custMatch.status,
			'Tên khách hàng': custMatch.customer?.name || d.customerName || '',
			'Tên gốc trong dòng': d.customerName || '',
			'Tên cơ sở': d.customerBusinessName || custMatch.customer?.businessName || '',
			'Số điện thoại': formatPhoneForExcel(d.customerPhone || custMatch.customer?.phone),
			'ID đơn hàng': d.orderId ? String(d.orderId).replace(/^#/, '') : '',
			'ID phiếu thu': d.paymentId ? String(d.paymentId) : '',
			'Loại': debtTypeLabel,
			'Số tiền': Number(d.amount ?? d.totalDebt ?? d.debt ?? 0),
			'Ghi chú': d.note || '',
			'Ngày': d.createdAt ? formatDateVN(d.createdAt) : '',
			'Ngày ISO': formatDateISO(d.createdAt)
		};
	});

	// LỊCH SỬ THU TIỀN (payments)
	let paymentsUnmatchedCount = 0;
	const paymentsFormatted = (localData.payments || []).map((pay, idx) => {
		const custMatch = resolveCustomer({
			customerId: pay.customerId,
			customerName: pay.customerName,
			customerPhone: pay.customerPhone
		});
		if (!custMatch.customerId) {
			paymentsUnmatchedCount++;
			unmatchedManualRows.push({
				'Sheet gốc': 'Lịch sử thu tiền',
				'ID dòng': pay.id ? String(pay.id) : '',
				'ID đơn hàng': pay.orderId ? String(pay.orderId).replace(/^#/, '') : '',
				'Tên': pay.customerName || '',
				'SĐT / SKU': formatPhoneForExcel(pay.customerPhone),
				'Ngày': formatDateISO(pay.date || pay.createdAt),
				'Số tiền': Number(pay.amount ?? 0),
				'Lý do': custMatch.status
			});
		}

		const rawMethod = String(pay.paymentMethod || pay.method || '').trim();
		const methodDisplay =
			rawMethod === 'transfer'
				? 'Chuyển khoản'
				: rawMethod === 'cash'
					? 'Tiền mặt'
					: (rawMethod || 'Tiền mặt');

		return {
			'STT': idx + 1,
			'ID phiếu thu': pay.id ? String(pay.id) : '',
			'ID khách hàng': custMatch.customerId,
			'ID khách hàng gốc': pay.customerId ? String(pay.customerId).trim() : '',
			'Trạng thái khớp khách': custMatch.status,
			'Tên khách hàng': custMatch.customer?.name || pay.customerName || '',
			'Tên gốc trong dòng': pay.customerName || '',
			'Số điện thoại': formatPhoneForExcel(pay.customerPhone || custMatch.customer?.phone),
			'Số tiền thu': Number(pay.amount ?? 0),
			'Hình thức': methodDisplay,
			'ID đơn hàng': pay.orderId ? String(pay.orderId).replace(/^#/, '') : '',
			'Ngày thu': pay.date ? formatDateVN(pay.date) : (pay.createdAt ? formatDateVN(pay.createdAt) : ''),
			'Ngày thu ISO': formatDateISO(pay.date || pay.createdAt),
			'Ghi chú': pay.note || '',
			'Tên người thu': pay.createdByDisplayName || pay.createdByEmail || pay.createdByName || '',
			'Ảnh chứng từ': sanitizeShortImageUrl(pay.proofImage)
		};
	});

	// CÔNG NỢ NCC (sổ phát sinh supplier_debts)
	let supplierDebtsUnmatchedCount = 0;
	const supplierDebtsFormatted = (localData.supplier_debts || []).map((sd, idx) => {
		const supId = sd.supplierId ? String(sd.supplierId).trim() : '';
		if (!supId) supplierDebtsUnmatchedCount++;
		else referencedSupplierIds.add(supId);
		const sdType =
			sd.type === 'debt_increase'
				? 'debt_increase - Tăng nợ (Nhập hàng)'
				: sd.type === 'payment'
					? 'payment - Thanh toán NCC'
					: (sd.type || '');
		return {
			'STT': idx + 1,
			'ID dòng': sd.id ? String(sd.id) : '',
			'ID nhà cung cấp': supId,
			'Tên nhà cung cấp': sd.supplierName || '',
			'ID đơn nhập': sd.orderId ? String(sd.orderId) : '',
			'Loại': sdType,
			'Số tiền': Number(sd.amount ?? 0),
			'Ghi chú': sd.note || '',
			'Ngày ISO': formatDateISO(sd.createdAt)
		};
	});

	// ĐƠN NHẬP & CHI TIẾT ĐƠN NHẬP
	let purchaseOrdersUnmatchedCount = 0;
	let purchaseOrderItemsUnmatchedCount = 0;
	const purchaseOrdersFormatted: Record<string, any>[] = [];
	const purchaseOrderDetails: Record<string, any>[] = [];
	let poDetailIdx = 1;

	for (let idx = 0; idx < (localData.purchase_orders || []).length; idx++) {
		const po = localData.purchase_orders[idx];
		const poIdStr = po.id ? String(po.id) : '';
		const supIdStr = po.supplierId ? String(po.supplierId).trim() : '';
		if (!supIdStr) purchaseOrdersUnmatchedCount++;
		else referencedSupplierIds.add(supIdStr);

		const totalAmt = Number(po.totalAmount ?? 0);
		const paidAmt = Number(po.paidAmount ?? 0);
		const debtAmt = po.debtAmount !== undefined ? Number(po.debtAmount) : Math.max(0, totalAmt - paidAmt);

		purchaseOrdersFormatted.push({
			'STT': idx + 1,
			'ID đơn nhập': poIdStr,
			'ID nhà cung cấp': supIdStr,
			'Tên nhà cung cấp': po.supplierName || '',
			'Ngày lập': po.orderDate ? formatDateVN(po.orderDate) : (po.createdAt ? formatDateVN(po.createdAt) : ''),
			'Ngày ISO': formatDateISO(po.orderDate || po.createdAt),
			'Tổng tiền hàng': Number(po.subTotal ?? po.totalAmount ?? 0),
			'Phí': Number(po.shippingFee ?? 0),
			'Tổng thanh toán': totalAmt,
			'Đã trả': paidAmt,
			'Còn nợ': debtAmt,
			'Trạng thái': po.status || 'Hoàn tất',
			'Ghi chú': po.note || ''
		});

		if (po.items && Array.isArray(po.items)) {
			for (const item of po.items) {
				const rawItem = typeof item === 'object' && item !== null ? item : { name: String(item ?? '') };
				const itemName = rawItem.name || rawItem.productName || '';
				const rawSku = rawItem.sku || rawItem.product_code || '';
				const prodMatch = resolveProduct({
					productId: rawItem.productId,
					id: rawItem.id,
					sku: rawSku,
					name: itemName
				});
				const qty = Number(rawItem.qty ?? 0);
				const priceImport = Number(rawItem.priceImport ?? rawItem.price ?? 0);
				const itemTotal = Number(rawItem.total ?? rawItem.amount ?? qty * priceImport);
				if (!prodMatch.productId) {
					purchaseOrderItemsUnmatchedCount++;
					unmatchedManualRows.push({
						'Sheet gốc': 'Chi tiết đơn nhập',
						'ID dòng': rawItem.id ? String(rawItem.id) : poIdStr,
						'ID đơn hàng': '',
						'Tên': itemName,
						'SĐT / SKU': rawSku,
						'Ngày': formatDateISO(po.orderDate || po.createdAt),
						'Số tiền': itemTotal,
						'Lý do': prodMatch.status
					});
				}

				purchaseOrderDetails.push({
					'STT': poDetailIdx++,
					'ID đơn nhập': poIdStr,
					'ID nhà cung cấp': supIdStr,
					'ID sản phẩm': prodMatch.productId,
					'ID sản phẩm gốc': rawItem.productId ? String(rawItem.productId).trim() : (rawItem.id ? String(rawItem.id).trim() : ''),
					'Trạng thái khớp sản phẩm': prodMatch.status,
					'Tên sản phẩm': itemName,
					'Mã SKU': rawSku || prodMatch.product?.sku || prodMatch.product?.product_code || '',
					'Số lượng': qty,
					'Đơn giá nhập': priceImport,
					'Thành tiền': itemTotal
				});
			}
		}
	}

	// TỒN KHO / NHẬT KÝ KHO (inventory_logs)
	let inventoryLogsUnmatchedCount = 0;
	const inventoryLogsFormatted = (localData.inventory_logs || []).map((log, idx) => {
		const rawSku = log.sku || log.product_code || '';
		const prodMatch = resolveProduct({
			productId: log.productId,
			sku: rawSku,
			name: log.productName
		});
		if (!prodMatch.productId) {
			inventoryLogsUnmatchedCount++;
			unmatchedManualRows.push({
				'Sheet gốc': 'Tồn kho',
				'ID dòng': log.id ? String(log.id) : '',
				'ID đơn hàng': log.orderId ? String(log.orderId).replace(/^#/, '') : '',
				'Tên': log.productName || '',
				'SĐT / SKU': rawSku,
				'Ngày': formatDateISO(log.createdAt),
				'Số tiền': '',
				'Lý do': prodMatch.status
			});
		}

		const typeLabel =
			log.type === 'import' || log.type === 'in'
				? 'import - Nhập kho'
				: log.type === 'export' || log.type === 'out'
					? 'export - Xuất kho'
					: log.type === 'init'
						? 'init - Khởi tạo tồn'
						: log.type === 'audit'
							? 'audit - Kiểm kho'
							: (log.type || '');

		return {
			'STT': idx + 1,
			'ID dòng': log.id ? String(log.id) : '',
			'ID sản phẩm': prodMatch.productId,
			'ID sản phẩm gốc': log.productId ? String(log.productId).trim() : '',
			'Trạng thái khớp sản phẩm': prodMatch.status,
			'ID sản phẩm kho nguồn': log.targetProductId ? String(log.targetProductId) : '',
			'Mã SKU': rawSku || prodMatch.product?.sku || prodMatch.product?.product_code || '',
			'Tên sản phẩm': prodMatch.product?.name || log.productName || '',
			'Tên gốc trong dòng': log.productName || '',
			'Loại': typeLabel,
			'Số lượng': Number(log.qty ?? log.change ?? 0),
			'Tồn trước': log.previousStock !== undefined && log.previousStock !== null ? Number(log.previousStock) : '',
			'Tồn sau': Number(log.newStock !== undefined ? log.newStock : (log.stockAfter ?? 0)),
			'Ghi chú': log.reason || log.note || '',
			'Người thực hiện': log.user || log.createdByName || log.createdByEmail || log.createdBy || '',
			'Ngày ISO': formatDateISO(log.createdAt),
			'ID đơn hàng': log.orderId ? String(log.orderId).replace(/^#/, '') : '',
			'ID đơn nhập': log.purchaseOrderId ? String(log.purchaseOrderId) : ''
		};
	});

	// CHECK-IN (checkins)
	let checkinsUnmatchedCount = 0;
	const checkinsFormatted = (localData.checkins || []).map((chk, idx) => {
		const custMatch = resolveCustomer({
			customerId: chk.customerId,
			customerName: chk.customerName,
			customerPhone: chk.customerPhone
		});
		if (!custMatch.customerId) checkinsUnmatchedCount++;

		return {
			'STT': idx + 1,
			'ID dòng': chk.id ? String(chk.id) : '',
			'ID khách hàng': custMatch.customerId,
			'Trạng thái khớp khách': custMatch.status,
			'ID nhân viên': chk.userId || chk.staffId || chk.createdBy || '',
			'Thời gian': chk.createdAt ? formatDateVN(chk.createdAt) : (chk.checkinTime || ''),
			'Ngày ISO': formatDateISO(chk.createdAt || chk.checkinTime),
			'Nhân viên': chk.staffName || chk.createdByDisplayName || chk.createdByEmail || '',
			'Khách hàng ghé thăm': chk.customerName || '',
			'Địa chỉ': chk.address || '',
			'Ghi chú / Hiện trường': chk.note || ''
		};
	});

	// CHẤM CÔNG (attendance_logs)
	let attendanceUnmatchedCount = 0;
	const attendanceFormatted = (localData.attendance_logs || []).map((att, idx) => {
		const isCustomerType = att.type === 'customer';
		const custMatch = isCustomerType
			? resolveCustomer({
					customerId: att.customerId,
					customerName: att.customerName,
					customerPhone: att.customerPhone
				})
			: { customerId: '', status: '', customer: null };
		if (isCustomerType && !custMatch.customerId) attendanceUnmatchedCount++;

		const attTypeLabel =
			att.type === 'customer'
				? 'customer - Tại khách'
				: att.type === 'request'
					? 'request - Đơn xin nghỉ/muộn'
					: (att.type ? `${att.type} - Vào ca` : 'Vào ca');

		const attStatusLabel =
			att.status === 'on-time'
				? 'on-time - Đúng giờ'
				: att.status === 'late'
					? 'late - Đi muộn'
					: att.status === 'pending'
						? 'pending - Chờ duyệt'
						: att.status === 'approved'
							? 'approved - Đã duyệt'
							: att.status === 'rejected'
								? 'rejected - Từ chối'
								: (att.status || 'Hợp lệ');

		return {
			'STT': idx + 1,
			'ID dòng': att.id ? String(att.id) : '',
			'ID nhân viên': att.userId ? String(att.userId) : '',
			'Tên nhân viên': att.userName || att.userDisplayName || '',
			'Email': att.userEmail || '',
			'Ngày ISO': formatDateISO(att.date || att.createdAt),
			'Giờ vào': formatTimeDisplay(att.checkInTimeStr || att.checkInTime, att.clientCheckInAt),
			'Giờ ra': formatTimeDisplay(att.checkOutTimeStr || att.checkOutTime, att.clientCheckOutAt),
			'Loại': attTypeLabel,
			'ID khách hàng': isCustomerType ? custMatch.customerId : '',
			'Trạng thái khớp khách': isCustomerType ? custMatch.status : '',
			'Trạng thái': attStatusLabel,
			'Các ngày nghỉ': Array.isArray(att.dates) ? att.dates.join(', ') : '',
			'Ghi chú': att.note || ''
		};
	});

	// Khách hàng & Sản phẩm: lọc theo ngày tạo, sau đó khôi phục bản ghi đã xoá từ giao dịch (luôn xuất, không lọc ngày).
	// Nhà cung cấp: giữ theo ngày tạo hoặc có phát sinh trong khoảng.
	const recoveredCustomers = recoverDeletedCustomers(
		rawData.customers || [],
		rawData.orders || [],
		rawData.debts || [],
		rawData.payments || []
	);
	const recoveredProducts = recoverDeletedProducts(
		rawData.products || [],
		rawData.orders || [],
		rawData.purchase_orders || [],
		rawData.inventory_logs || []
	);
	localData.customers = [
		...filterByDate(rawData.customers || [], startTS, endTS),
		...recoveredCustomers
	];
	localData.products = [
		...filterByDate(rawData.products || [], startTS, endTS),
		...recoveredProducts
	];
	localData.suppliers = filterCatalogByDateOrRefs(rawData.suppliers || [], startTS, endTS, referencedSupplierIds);

	// KHÁCH HÀNG
	const customersFormatted = formatCustomerRowsForExcel(localData.customers);

	// SẢN PHẨM
	const productsFormatted = formatProductRowsForExcel(localData.products);

	// NHÀ CUNG CẤP (suppliers)
	const suppliersFormatted = (localData.suppliers || []).map((s, idx) => ({
		'STT': idx + 1,
		'ID nhà cung cấp': s.id ? String(s.id) : '',
		'Tên': s.name || '',
		'Số điện thoại': formatPhoneForExcel(s.phone),
		'Địa chỉ': s.address || '',
		'Nhóm': s.category || '',
		'Mã số thuế': s.taxCode || '',
		'Ngân hàng': s.bankName || '',
		'Số tài khoản': s.bankAccount || '',
		'Chủ tài khoản': s.bankHolder || s.accountHolder || '',
		'Ghi chú': s.note || '',
		'Dư nợ hiện tại': Number(s.totalDebt ?? 0)
	}));

	// DƯ NỢ NCC (tổng hợp từ suppliers đã lọc)
	const supplierDebtSummaryFormatted = (localData.suppliers || []).map((s, idx) => ({
		'STT': idx + 1,
		'ID nhà cung cấp': s.id ? String(s.id) : '',
		'Tên nhà cung cấp': s.name || '',
		'Số điện thoại': formatPhoneForExcel(s.phone),
		'Dư nợ hiện tại': Number(s.totalDebt ?? 0)
	}));

	unmatchedManualRows.sort((a, b) => {
		const sheetCmp = String(a['Sheet gốc']).localeCompare(String(b['Sheet gốc']), 'vi');
		if (sheetCmp !== 0) return sheetCmp;
		return String(a['Ngày']).localeCompare(String(b['Ngày']));
	});

	const totalOrderRemainingDebt = ordersFormatted.reduce((sum, r) => sum + Number(r['Còn nợ'] ?? 0), 0);
	const netLedgerDebt = totalDebtIncrease - totalDebtPayment + totalDebtAdjustment;
	const totalPaymentsSheet = (localData.payments || []).reduce((sum, pay) => sum + Number(pay?.amount ?? 0), 0);
	const totalCustomerCurrentDebt = (localData.customers || []).reduce((sum, c) => sum + Number(c?.debt ?? 0), 0);

	// ĐỐI SOÁT
	const failedSet = new Set(failedCollections);
	const reconciliationFormatted = [
		{
			'Collection': 'customers',
			'Số document': rawDocCounts.customers ?? 0,
			'Số dòng xuất': customersFormatted.length,
			'Số dòng chưa khớp khóa': 0,
			'Lỗi đọc': failedSet.has('customers') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'products',
			'Số document': rawDocCounts.products ?? 0,
			'Số dòng xuất': productsFormatted.length,
			'Số dòng chưa khớp khóa': 0,
			'Lỗi đọc': failedSet.has('products') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'orders',
			'Số document': rawDocCounts.orders ?? 0,
			'Số dòng xuất': ordersFormatted.length,
			'Số dòng chưa khớp khóa': ordersUnmatchedCount,
			'Lỗi đọc': failedSet.has('orders') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'order items',
			'Số document': orderDetails.length,
			'Số dòng xuất': orderDetails.length,
			'Số dòng chưa khớp khóa': orderItemsUnmatchedCount,
			'Lỗi đọc': failedSet.has('orders') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'debts',
			'Số document': rawDocCounts.debts ?? 0,
			'Số dòng xuất': debtsFormatted.length,
			'Số dòng chưa khớp khóa': debtsUnmatchedCount,
			'Lỗi đọc': failedSet.has('debts') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'payments',
			'Số document': rawDocCounts.payments ?? 0,
			'Số dòng xuất': paymentsFormatted.length,
			'Số dòng chưa khớp khóa': paymentsUnmatchedCount,
			'Lỗi đọc': failedSet.has('payments') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'suppliers',
			'Số document': rawDocCounts.suppliers ?? 0,
			'Số dòng xuất': suppliersFormatted.length,
			'Số dòng chưa khớp khóa': 0,
			'Lỗi đọc': failedSet.has('suppliers') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'supplier_debts',
			'Số document': rawDocCounts.supplier_debts ?? 0,
			'Số dòng xuất': supplierDebtsFormatted.length,
			'Số dòng chưa khớp khóa': supplierDebtsUnmatchedCount,
			'Lỗi đọc': failedSet.has('supplier_debts') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'purchase_orders',
			'Số document': rawDocCounts.purchase_orders ?? 0,
			'Số dòng xuất': purchaseOrdersFormatted.length,
			'Số dòng chưa khớp khóa': purchaseOrdersUnmatchedCount,
			'Lỗi đọc': failedSet.has('purchase_orders') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'purchase order items',
			'Số document': purchaseOrderDetails.length,
			'Số dòng xuất': purchaseOrderDetails.length,
			'Số dòng chưa khớp khóa': purchaseOrderItemsUnmatchedCount,
			'Lỗi đọc': failedSet.has('purchase_orders') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'inventory_logs',
			'Số document': rawDocCounts.inventory_logs ?? 0,
			'Số dòng xuất': inventoryLogsFormatted.length,
			'Số dòng chưa khớp khóa': inventoryLogsUnmatchedCount,
			'Lỗi đọc': failedSet.has('inventory_logs') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'checkins',
			'Số document': rawDocCounts.checkins ?? 0,
			'Số dòng xuất': checkinsFormatted.length,
			'Số dòng chưa khớp khóa': checkinsUnmatchedCount,
			'Lỗi đọc': failedSet.has('checkins') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'attendance_logs',
			'Số document': rawDocCounts.attendance_logs ?? 0,
			'Số dòng xuất': attendanceFormatted.length,
			'Số dòng chưa khớp khóa': attendanceUnmatchedCount,
			'Lỗi đọc': failedSet.has('attendance_logs') ? 'Có lỗi' : ''
		},
		{
			'Collection': 'Khôi phục đã xoá — customers',
			'Số document': '',
			'Số dòng xuất': recoveredCustomers.length,
			'Số dòng chưa khớp khóa': '',
			'Lỗi đọc': ''
		},
		{
			'Collection': 'Khôi phục đã xoá — products',
			'Số document': '',
			'Số dòng xuất': recoveredProducts.length,
			'Số dòng chưa khớp khóa': '',
			'Lỗi đọc': ''
		},
		{
			'Collection': 'Đối soát tiền — Tổng Còn nợ đơn hàng',
			'Số document': '',
			'Số dòng xuất': '',
			'Số dòng chưa khớp khóa': '',
			'Lỗi đọc': '',
			'Số tiền (đ)': totalOrderRemainingDebt
		},
		{
			'Collection': 'Đối soát tiền — Tổng debt_increase (sổ nợ)',
			'Số document': '',
			'Số dòng xuất': '',
			'Số dòng chưa khớp khóa': '',
			'Lỗi đọc': '',
			'Số tiền (đ)': totalDebtIncrease
		},
		{
			'Collection': 'Đối soát tiền — Tổng payment (sổ nợ)',
			'Số document': '',
			'Số dòng xuất': '',
			'Số dòng chưa khớp khóa': '',
			'Lỗi đọc': '',
			'Số tiền (đ)': totalDebtPayment
		},
		{
			'Collection': 'Đối soát tiền — Tổng adjustment (sổ nợ)',
			'Số document': '',
			'Số dòng xuất': '',
			'Số dòng chưa khớp khóa': '',
			'Lỗi đọc': '',
			'Số tiền (đ)': totalDebtAdjustment
		},
		{
			'Collection': 'Đối soát tiền — Nợ ròng sổ nợ (tăng - trả + điều chỉnh)',
			'Số document': '',
			'Số dòng xuất': '',
			'Số dòng chưa khớp khóa': '',
			'Lỗi đọc': '',
			'Số tiền (đ)': netLedgerDebt
		},
		{
			'Collection': 'Đối soát tiền — Tổng phiếu thu (Lịch sử thu tiền)',
			'Số document': '',
			'Số dòng xuất': '',
			'Số dòng chưa khớp khóa': '',
			'Lỗi đọc': '',
			'Số tiền (đ)': totalPaymentsSheet
		},
		{
			'Collection': 'Đối soát tiền — Tổng Số dư công nợ hiện tại (Khách hàng)',
			'Số document': '',
			'Số dòng xuất': '',
			'Số dòng chưa khớp khóa': '',
			'Lỗi đọc': '',
			'Số tiền (đ)': totalCustomerCurrentDebt
		}
	];

	// 4. Khởi tạo Workbook XLSX (luôn đủ tất cả sheet kể cả khi rỗng)
	const XLSX = await import('xlsx');
	const workbook = XLSX.utils.book_new();

	const sheetsToExport: Array<{ name: string; data: Record<string, any>[]; headers: string[]; countInTotal?: boolean }> = [
		{ name: 'Khách hàng', data: customersFormatted, headers: CUSTOMER_EXCEL_HEADERS, countInTotal: true },
		{ name: 'Sản phẩm', data: productsFormatted, headers: PRODUCT_EXCEL_HEADERS, countInTotal: true },
		{
			name: 'Đơn hàng',
			data: ordersFormatted,
			headers: [
				'STT', 'ID đơn hàng', 'Mã đơn', 'ID khách hàng', 'ID khách hàng gốc', 'Trạng thái khớp khách',
				'Ngày đặt hàng', 'Ngày đặt ISO', 'Tên khách hàng', 'Tên gốc trong dòng', 'Tên cơ sở', 'Số điện thoại',
				'Địa chỉ giao', 'Tổng tiền hàng', 'Giảm giá', 'Phí vận chuyển', 'Tổng thanh toán',
				'Đã thanh toán', 'Còn nợ', 'Tăng nợ theo sổ (đ)', 'Mã giảm giá', 'ID chiết khấu', 'Tiền chiết khấu',
				'Trạng thái thanh toán', 'Trạng thái đơn', 'Trạng thái giao hàng', 'Ghi chú',
				'ID người lập', 'Tên người lập'
			],
			countInTotal: true
		},
		{
			name: 'Chi tiết đơn hàng',
			data: orderDetails,
			headers: [
				'STT', 'ID đơn hàng', 'Mã đơn', 'ID khách hàng', 'ID sản phẩm', 'ID sản phẩm gốc',
				'Trạng thái khớp sản phẩm', 'Mã SKU', 'Ngày đặt hàng', 'Ngày đặt ISO',
				'Khách hàng', 'Tên cơ sở', 'Tên sản phẩm', 'Tên gốc trong dòng', 'Quy cách', 'Số lượng', 'Đơn vị',
				'Đơn giá bán', 'Thành tiền', 'Giá vốn', 'Lợi nhuận', 'Lợi nhuận/ĐV',
				'Người tạo', 'Ghi chú dòng'
			],
			countInTotal: true
		},
		{
			name: 'Công nợ',
			data: debtsFormatted,
			headers: [
				'STT', 'ID dòng', 'ID khách hàng', 'ID khách hàng gốc', 'Trạng thái khớp khách', 'Tên khách hàng', 'Tên gốc trong dòng',
				'Tên cơ sở', 'Số điện thoại', 'ID đơn hàng', 'ID phiếu thu', 'Loại',
				'Số tiền', 'Ghi chú', 'Ngày', 'Ngày ISO'
			],
			countInTotal: true
		},
		{
			name: 'Lịch sử thu tiền',
			data: paymentsFormatted,
			headers: [
				'STT', 'ID phiếu thu', 'ID khách hàng', 'ID khách hàng gốc', 'Trạng thái khớp khách', 'Tên khách hàng', 'Tên gốc trong dòng',
				'Số điện thoại', 'Số tiền thu', 'Hình thức', 'ID đơn hàng', 'Ngày thu',
				'Ngày thu ISO', 'Ghi chú', 'Tên người thu', 'Ảnh chứng từ'
			],
			countInTotal: true
		},
		{
			name: 'Nhà cung cấp',
			data: suppliersFormatted,
			headers: [
				'STT', 'ID nhà cung cấp', 'Tên', 'Số điện thoại', 'Địa chỉ', 'Nhóm',
				'Mã số thuế', 'Ngân hàng', 'Số tài khoản', 'Chủ tài khoản', 'Ghi chú', 'Dư nợ hiện tại'
			],
			countInTotal: true
		},
		{
			name: 'Công nợ NCC',
			data: supplierDebtsFormatted,
			headers: [
				'STT', 'ID dòng', 'ID nhà cung cấp', 'Tên nhà cung cấp', 'ID đơn nhập',
				'Loại', 'Số tiền', 'Ghi chú', 'Ngày ISO'
			],
			countInTotal: true
		},
		{
			name: 'Dư nợ NCC',
			data: supplierDebtSummaryFormatted,
			headers: ['STT', 'ID nhà cung cấp', 'Tên nhà cung cấp', 'Số điện thoại', 'Dư nợ hiện tại'],
			countInTotal: false
		},
		{
			name: 'Đơn nhập',
			data: purchaseOrdersFormatted,
			headers: [
				'STT', 'ID đơn nhập', 'ID nhà cung cấp', 'Tên nhà cung cấp', 'Ngày lập',
				'Ngày ISO', 'Tổng tiền hàng', 'Phí', 'Tổng thanh toán', 'Đã trả', 'Còn nợ',
				'Trạng thái', 'Ghi chú'
			],
			countInTotal: true
		},
		{
			name: 'Chi tiết đơn nhập',
			data: purchaseOrderDetails,
			headers: [
				'STT', 'ID đơn nhập', 'ID nhà cung cấp', 'ID sản phẩm', 'ID sản phẩm gốc', 'Trạng thái khớp sản phẩm',
				'Tên sản phẩm', 'Mã SKU', 'Số lượng', 'Đơn giá nhập', 'Thành tiền'
			],
			countInTotal: true
		},
		{
			name: 'Tồn kho',
			data: inventoryLogsFormatted,
			headers: [
				'STT', 'ID dòng', 'ID sản phẩm', 'ID sản phẩm gốc', 'Trạng thái khớp sản phẩm', 'ID sản phẩm kho nguồn',
				'Mã SKU', 'Tên sản phẩm', 'Tên gốc trong dòng', 'Loại', 'Số lượng', 'Tồn trước', 'Tồn sau',
				'Ghi chú', 'Người thực hiện', 'Ngày ISO', 'ID đơn hàng', 'ID đơn nhập'
			],
			countInTotal: true
		},
		{
			name: 'Check-in',
			data: checkinsFormatted,
			headers: [
				'STT', 'ID dòng', 'ID khách hàng', 'Trạng thái khớp khách', 'ID nhân viên',
				'Thời gian', 'Ngày ISO', 'Nhân viên', 'Khách hàng ghé thăm', 'Địa chỉ',
				'Ghi chú / Hiện trường'
			],
			countInTotal: true
		},
		{
			name: 'Chấm công',
			data: attendanceFormatted,
			headers: [
				'STT', 'ID dòng', 'ID nhân viên', 'Tên nhân viên', 'Email', 'Ngày ISO',
				'Giờ vào', 'Giờ ra', 'Loại', 'ID khách hàng', 'Trạng thái khớp khách',
				'Trạng thái', 'Các ngày nghỉ', 'Ghi chú'
			],
			countInTotal: true
		},
		{
			name: 'Chưa khớp — xử lý tay',
			data: unmatchedManualRows,
			headers: ['Sheet gốc', 'ID dòng', 'ID đơn hàng', 'Tên', 'SĐT / SKU', 'Ngày', 'Số tiền', 'Lý do'],
			countInTotal: false
		},
		{
			name: 'Đối soát',
			data: reconciliationFormatted,
			headers: ['Collection', 'Số document', 'Số dòng xuất', 'Số dòng chưa khớp khóa', 'Lỗi đọc', 'Số tiền (đ)'],
			countInTotal: false
		}
	];

	let totalRows = 0;
	for (const sheet of sheetsToExport) {
		if (sheet.countInTotal) {
			totalRows += sheet.data.length;
		}
		const worksheet = buildWorksheetWithHeaders(XLSX, sheet.data, sheet.headers);
		XLSX.utils.book_append_sheet(workbook, worksheet, sheet.name);
	}

	// 5. Xuất và lưu file trực tiếp trên thiết bị (Offline 100%)
	const fileName = `Dunvex_DuLieu_${new Date().toISOString().slice(0, 10)}.xlsx`;
	const savedLocation = await saveWorkbookToFile(workbook, fileName);

	// 6. Ghi nhận nhật ký & giới hạn sử dụng ngầm (nếu có mạng)
	try {
		const currentMonth = new Date().toISOString().slice(0, 7);
		const usageRef = doc(db, 'usage_limits', `${ownerId}_${currentMonth}`);
		setDoc(usageRef, {
			ownerId,
			count: exportCount + 1,
			lastExportAt: serverTimestamp(),
			lastExportBy: displayName || userEmail || 'Người dùng'
		}, { merge: true }).catch(() => {});

		addDoc(collection(db, 'audit_logs'), {
			action: 'Bộ lưu dữ liệu (Export - Cục bộ SQLite)',
			user: displayName || userEmail || 'Người dùng',
			userId: uid,
			ownerId,
			details: `Đã trích xuất ${totalRows} dòng dữ liệu ra Excel trực tiếp từ bộ nhớ máy (Lần thứ ${exportCount + 1} trong tháng)`,
			createdAt: serverTimestamp()
		}).catch(() => {});
	} catch {}

	return { totalRows, fileName, savedLocation, workbook };
}
