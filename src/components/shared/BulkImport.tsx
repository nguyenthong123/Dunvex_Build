import React, { useState, useRef, useMemo, useEffect, useCallback } from 'react';
import { db, auth } from '../../services/firebase';
import { collection, writeBatch, doc, serverTimestamp, addDoc, getDocs, query, where } from '../../services/firebase';
import { X, Upload, FileSpreadsheet, CheckCircle2, AlertCircle, Download, Link as LinkIcon, Globe } from 'lucide-react';
import { useToast } from './Toast';
import { getOptimizedImageUrl } from '../../utils/validation';
import { isNativeApp } from '../../utils/platform';
import {
	classifyBatchError,
	getStableActionDocId,
	PENDING_ACTION_EVENT,
} from '../../services/actionIdempotency';
import { batchWrite } from '../../services/apiClient';
import { PendingActionRecoveryBanner } from './PendingActionRecoveryBanner';
import {
	BULK_IMPORT_RUN_EVENT,
	buildBulkImportFileSignature,
	clearBulkImportRunAtomic,
	finalizeBulkImportChunk,
	getBulkImportRunSummary,
	prepareBulkImportChunkAction,
	resolveBulkImportRowTarget,
	startOrResumeImportRunAtomic,
	updateBulkImportRunChunkStatusAtomic,
	verifyPendingBulkRunOnServer,
	withBulkChunkExecutionLock,
} from '../../services/bulkImportHelper';

interface BulkImportProps {
	type: 'customers' | 'products';
	ownerId: string;
	ownerEmail: string;
	onClose: () => void;
	onSuccess?: () => void;
}

interface FieldConfig {
	key: string;
	label: string;
	required?: boolean;
	type?: 'string' | 'number' | 'boolean';
	default?: any;
}

const BulkImport: React.FC<BulkImportProps> = ({ type, ownerId, ownerEmail, onClose, onSuccess }) => {
	const { showToast } = useToast();
	const [data, setData] = useState<any[]>([]);
	const [columns, setColumns] = useState<string[]>([]);
	const [loading, setLoading] = useState(false);
	const [importing, setImporting] = useState(false);
	const [step, setStep] = useState<1 | 2>(1); // 1: Upload, 2: Preview & Confirm
	const [error, setError] = useState<string | null>(null);
	const [importMethod, setImportMethod] = useState<'file' | 'link'>('file');
	const [sheetUrl, setSheetUrl] = useState('');
	const [hasExpiredDates, setHasExpiredDates] = useState(false);
	const [missingSkuCount, setMissingSkuCount] = useState(0);
	const [generatingSkus, setGeneratingSkus] = useState(false);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const pendingScopePrefixes = useMemo(() => [`bulk_import_${type}_${ownerId}_`], [type, ownerId]);
	const [runSummary, setRunSummary] = useState(() => getBulkImportRunSummary(type, ownerId));

	const refreshRunSummary = useCallback(() => {
		setRunSummary(getBulkImportRunSummary(type, ownerId));
	}, [type, ownerId]);

	useEffect(() => {
		refreshRunSummary();
		window.addEventListener(BULK_IMPORT_RUN_EVENT, refreshRunSummary);
		window.addEventListener(PENDING_ACTION_EVENT, refreshRunSummary);
		window.addEventListener('storage', refreshRunSummary);
		return () => {
			window.removeEventListener(BULK_IMPORT_RUN_EVENT, refreshRunSummary);
			window.removeEventListener(PENDING_ACTION_EVENT, refreshRunSummary);
			window.removeEventListener('storage', refreshRunSummary);
		};
	}, [refreshRunSummary]);

	const fieldConfig: Record<string, { title: string, fields: FieldConfig[] }> = {
		customers: {
			title: 'Khách hàng',
			fields: [
				{ key: 'name', label: 'Tên khách hàng', required: true, type: 'string' },
				{ key: 'phone', label: 'Số điện thoại', required: true, type: 'string' },
				{ key: 'businessName', label: 'Tên cơ sở', type: 'string' },
				{ key: 'type', label: 'Phân loại', default: 'Chủ nhà', type: 'string' },
				{ key: 'address', label: 'Địa chỉ', type: 'string' },
				{ key: 'lat', label: 'Vĩ độ (Lat)', type: 'number' },
				{ key: 'lng', label: 'Kinh độ (Lng)', type: 'number' },
				{ key: 'note', label: 'Ghi chú', type: 'string' }
			]
		},
		products: {
			title: 'Sản phẩm',
			fields: [
				{ key: 'name', label: 'Tên sản phẩm', required: true, type: 'string' },
				{ key: 'category', label: 'Danh mục', default: 'Khác', type: 'string' },
				{ key: 'priceImport', label: 'Giá nhập', type: 'number', default: 0 },
				{ key: 'priceSell', label: 'Giá bán', type: 'number', required: true },
				{ key: 'stock', label: 'Tồn kho', type: 'number', default: 0 },
				{ key: 'unit', label: 'Đơn vị', default: 'Cái', type: 'string' },
				{ key: 'sku', label: 'Mã SKU', type: 'string' },
				{ key: 'serialNumber', label: 'Số Seri (SN)', type: 'string' },
				{ key: 'specification', label: 'Quy cách', type: 'string' },
				{ key: 'packaging', label: 'Đóng gói', type: 'number', default: 0 },
				{ key: 'density', label: 'Trọng lượng', type: 'number', default: 0 },
				{ key: 'note', label: 'Ghi chú', type: 'string' },
				{ key: 'expiryDate', label: 'Ngày hết hạn', type: 'string' },
				{ key: 'imageUrl', label: 'Hình ảnh', type: 'string' },
				{ key: 'applyOverheadCost', label: 'Áp hệ số chi phí', type: 'boolean', default: false }
			]
		}
	};

	const config = fieldConfig[type];

	const processRawData = (jsonData: any[][]) => {
		if (jsonData.length < 1) {
			throw new Error("Dữ liệu không hợp lệ hoặc trang tính trống.");
		}

		setHasExpiredDates(false);
		setMissingSkuCount(0);
		const today = new Date();
		today.setHours(0, 0, 0, 0); // Reset time for comparison
		let foundExpired = false;
		let missingSkus = 0;

		// Dynamically find the header row (first row with a "name" or equivalent column)
		let headerRowIndex = -1;
		const nameLabels = ['tên', 'name', 'sản phẩm', 'khách hàng'];

		for (let i = 0; i < Math.min(jsonData.length, 10); i++) {
			const row = jsonData[i];
			if (!row) continue;
			const hasNameColumn = row.some(cell => {
				const val = String(cell || '').toLowerCase().trim();
				return nameLabels.some(label => val.includes(label));
			});
			if (hasNameColumn) {
				headerRowIndex = i;
				break;
			}
		}

		if (headerRowIndex === -1) {
			headerRowIndex = 0; // Fallback to first row
		}

		const headers = (jsonData[headerRowIndex] as any[]).map(h =>
			String(h || '').replace(/[\uFEFF\u200B-\u200D\uFEFF]/g, '').trim().toLowerCase()
		);

		const rows = jsonData.slice(headerRowIndex + 1) as any[][];

		const mappedData = rows.map(row => {
			const obj: any = {};

			// Detect combined coordinates first (e.g., "12.357047, 107.924228")
			const coordColIndex = headers.findIndex(h =>
				h.includes('vị trí') || h.includes('coordinate') || h.includes('location')
			);

			if (coordColIndex !== -1) {
				const coordVal = String(row[coordColIndex] || '');
				if (coordVal.includes(',')) {
					const [lat, lng] = coordVal.split(',').map(s => Number(s.trim()));
					if (!isNaN(lat)) obj.lat = lat;
					if (!isNaN(lng)) obj.lng = lng;
				}
			}

			config.fields.forEach(field => {
				// Avoid overwriting lat/lng if already successfully parsed from combined column
				if ((field.key === 'lat' || field.key === 'lng') && obj[field.key] !== undefined) return;

				const colIndex = headers.findIndex(h => {
					const cleanH = h.replace(/\s/g, '');
					const cleanLabel = field.label.toLowerCase().replace(/\s/g, '');
					const cleanKey = field.key.toLowerCase();

					if (cleanH === cleanKey || cleanH === cleanLabel || cleanH.includes(cleanLabel) || cleanLabel.includes(cleanH)) return true;

					// Common Synonyms for 'name'
					if (field.key === 'name') {
						// Exclude columns that are clearly IDs or Codes
						if (cleanH.includes('id') || cleanH.includes('mã') || cleanH.includes('ma')) return false;
						
						const nameSynonyms = ['họvàtên', 'fullname', 'têncơsở', 'tênkháchhàng', 'kháchhàng'];
						if (nameSynonyms.some(s => cleanH.includes(s) || s.includes(cleanH))) return true;
					}

					// Common Synonyms for 'phone'
					if (field.key === 'phone') {
						const phoneSynonyms = ['sđt', 'đt', 'điệnthoại', 'mobile', 'tel'];
						if (phoneSynonyms.some(s => cleanH.includes(s) || s.includes(cleanH))) return true;
					}

					// Common Synonyms for 'businessName'
					if (field.key === 'businessName') {
						const bizSynonyms = ['têncơsở', 'côngty', 'đơnvị', 'têncửahàng'];
						if (bizSynonyms.some(s => cleanH.includes(s) || s.includes(cleanH))) return true;
					}

					// Synonyms for 'category'
					if (field.key === 'category') {
						const catSynonyms = ['danhmục', 'ngànhhàng', 'loại', 'phânloại', 'nhóm', 'group', 'category'];
						if (catSynonyms.some(s => cleanH.includes(s) || s.includes(cleanH))) return true;
					}

					// Synonyms for 'serialNumber'
					if (field.key === 'serialNumber') {
						const snSynonyms = ['sốseri', 'seri', 'sn', 'serial', 'mãvạch'];
						if (snSynonyms.some(s => cleanH.includes(s) || s.includes(cleanH))) return true;
					}

					// Synonyms for 'unit'
					if (field.key === 'unit') {
						const unitSynonyms = ['đvt', 'đơnvịtính', 'dvt', 'unit'];
						if (unitSynonyms.some(s => cleanH.includes(s) || s.includes(cleanH))) return true;
					}

					// Synonyms for 'priceImport' (Giá nhập / giá vốn / giá gốc)
					if (field.key === 'priceImport') {
						const piSynonyms = ['giánhập', 'giávốn', 'giágốc', 'giámuavào', 'giánhậpvào'];
						if (piSynonyms.some(s => cleanH.includes(s) || s.includes(cleanH))) return true;
					}

					// Synonyms for 'priceSell' (Giá bán / giá sản phẩm / đơn giá)
					if (field.key === 'priceSell') {
						const psSynonyms = ['giábán', 'giásảnphẩm', 'đơngiá', 'giátiền', 'giábánlẻ', 'giábánbuôn'];
						if (psSynonyms.some(s => cleanH.includes(s) || s.includes(cleanH))) return true;
					}

					// Synonyms for 'density' (Trọng lượng / khối lượng)
					if (field.key === 'density') {
						const dSynonyms = ['khốilượng', 'trọnglượng', 'cânnặng'];
						if (dSynonyms.some(s => cleanH.includes(s) || s.includes(cleanH))) return true;
					}

					// Synonyms for 'imageUrl'
					if (field.key === 'imageUrl') {
						const imgSynonyms = ['hìnhảnh', 'ảnh', 'hình', 'image', 'picture', 'url', 'link', 'linkảnh', 'linkhình', 'ảnhsảnphẩm', 'hìnhsảnphẩm'];
						if (imgSynonyms.some(s => cleanH.includes(s) || s.includes(cleanH))) return true;
					}

					// Synonyms for 'applyOverheadCost'
					if (field.key === 'applyOverheadCost') {
						const ohSynonyms = ['hệsốchiphí', 'hệsốtínhchiphí', 'áphệsố', 'áphệsốchiphí', 'overhead', 'costfactor'];
						if (ohSynonyms.some(s => cleanH.includes(s) || s.includes(cleanH))) return true;
					}

					return false;
				});

				if (colIndex !== -1) {
					let val = row[colIndex];
					if (field.type === 'number') {
						if (typeof val === 'string' || typeof val === 'number') {
							let cleaned = String(val).replace(/[^0-9,.-]/g, '').trim();

							if (cleaned) {
								// Handle Vietnamese locale: 
								// 1. If it has BOTH comma and dot (1.234.567,89) -> Remove dots, use comma as dot
								if (cleaned.includes(',') && cleaned.includes('.')) {
									// Determine which one is the decimal separator (the one that appears last and only once at the end)
									const lastComma = cleaned.lastIndexOf(',');
									const lastDot = cleaned.lastIndexOf('.');
									
									if (lastComma > lastDot) {
										// Dot is thousands, comma is decimal
										cleaned = cleaned.replace(/\./g, '').replace(',', '.');
									} else {
										// Comma is thousands, dot is decimal (US style)
										cleaned = cleaned.replace(/,/g, '');
									}
								}
								// 2. If it has ONLY comma -> determine thousands (US) vs decimal (VN)
								else if (cleaned.includes(',')) {
									const cparts = cleaned.split(',');
									const clastPart = cparts[cparts.length - 1];
									if (cparts.length > 2 || (cparts.length === 2 && clastPart.length === 3)) {
										// Comma is thousands separator (US style) -> strip commas
										cleaned = cleaned.replace(/,/g, '');
									} else {
										// Comma is decimal separator (VN style)
										cleaned = cleaned.replace(',', '.');
									}
								}
								// 3. If it has ONLY dot (133.215 or 1.234.567) -> In VN, this is often thousands
								else if (cleaned.includes('.')) {
									// If it looks like 123.456 (dot as thousands separator)
									// We assume it's thousands if it has exactly 3 digits after the last dot 
									// AND the field is usually an integer (like stock/price)
									const parts = cleaned.split('.');
									const lastPart = parts[parts.length - 1];
									
									if (parts.length > 2 || (parts.length === 2 && lastPart.length === 3)) {
										// High probability of being thousands separator in VN
										// Only strip if it doesn't look like a clear decimal (e.g. 0.9)
										if (cleaned.startsWith('0.')) {
											// Keep as is, it's 0.9
										} else {
											cleaned = cleaned.replace(/\./g, '');
										}
									}
								}
								val = Number(cleaned);
							}
						}
						val = (val !== undefined && val !== null && !isNaN(Number(val))) ? Number(val) : (field.default || 0);
					} else if (field.type === 'boolean') {
						const bv = String(val !== undefined && val !== null ? val : '').trim().toLowerCase();
						val = ['có', 'co', 'yes', 'true', '1', 'x', '✓', 'ok', 'check', 'checked'].includes(bv);
					} else {
						if (typeof val === 'number') {
							// For general numbers, convert to vi-VN locale string
							val = val.toLocaleString('vi-VN');
						} else {
							val = val !== undefined && val !== null ? String(val).trim() : (field.default || '');
						}
						
						// --- Normalize image URL (Google Drive share link -> direct thumbnail) ---
						if (field.key === 'imageUrl' && val) {
							val = getOptimizedImageUrl(val);
						}
						
						// --- Normalize expiryDate for HTML5 Date input (YYYY-MM-DD) ---
						if (field.key === 'expiryDate' && val) {
							// If format is DD/MM/YYYY or DD-MM-YYYY
							const vnDateMatch = val.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
							if (vnDateMatch) {
								const d = vnDateMatch[1].padStart(2, '0');
								const m = vnDateMatch[2].padStart(2, '0');
								const y = vnDateMatch[3];
								val = `${y}-${m}-${d}`;
							} else if (val.match(/^\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}$/)) {
								// Already YYYY-MM-DD or YYYY/MM/DD, just ensure dashes and padding
								const dateParts = val.split(/[\/\-]/);
								val = `${dateParts[0]}-${dateParts[1].padStart(2, '0')}-${dateParts[2].padStart(2, '0')}`;
							} else {
								// Try parsing generic valid JS dates (e.g., imported as string like 'Mar 17 2026')
								const parsed = new Date(val);
								if (!isNaN(parsed.getTime())) {
									const y = parsed.getFullYear();
									const m = String(parsed.getMonth() + 1).padStart(2, '0');
									const d = String(parsed.getDate()).padStart(2, '0');
									val = `${y}-${m}-${d}`;
								} else {
									val = ''; // Invalid date format fallback to empty
								}
							}

							// Check if date is in the past
							if (val && type === 'products') {
								const expDate = new Date(val);
								if (expDate < today) {
									foundExpired = true;
								}
							}
						}
					}
					obj[field.key] = val;
				} else {
					// Mark as missing so we don't overwrite during update
					obj[`_${field.key}_isMissing`] = true;
					if (obj[field.key] === undefined) {
						obj[field.key] = field.default !== undefined ? field.default : (field.type === 'number' ? 0 : (field.type === 'boolean' ? false : ''));
					}
				}
			});
			if (type === 'products' && (!obj.sku || String(obj.sku).trim() === '')) {
				missingSkus++;
			}

			return obj;
		}).filter(row => row.name && String(row.name).length > 2);

		setColumns(config.fields.map(f => f.label));
		setData(mappedData);
		setHasExpiredDates(foundExpired);
		setMissingSkuCount(missingSkus);
		setStep(2);
	};

	const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		if (!file) return;

		setLoading(true);
		setError(null);

		const reader = new FileReader();
		reader.onload = async (event) => {
			try {
				const bstr = event.target?.result;
				const XLSX = await import('xlsx');
				const wb = XLSX.read(bstr, { type: 'binary' });
				const wsname = wb.SheetNames[0];
				const ws = wb.Sheets[wsname];
				const jsonData = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false }) as any[][];
				processRawData(jsonData);
			} catch (err: any) {
				setError(err.message || "Lỗi khi đọc file Excel.");
			} finally {
				setLoading(false);
			}
		};
		reader.onerror = () => {
			setError("Không thể đọc file.");
			setLoading(false);
		};
		reader.readAsBinaryString(file);
	};

	const handleLinkImport = async () => {
		if (!sheetUrl) return;

		setLoading(true);
		setError(null);

		try {
			let csvText = '';

			// Case 1: User pastes a "Publish to web" URL (most reliable, no CORS issues)
			// Format: https://docs.google.com/spreadsheets/d/e/.../pub?gid=...&output=csv
			if (sheetUrl.includes('/pub?') || sheetUrl.includes('&output=csv') || sheetUrl.includes('pub?output=csv')) {
				// Ensure it fetches as CSV
				const pubUrl = sheetUrl.includes('output=csv')
					? sheetUrl
					: sheetUrl + (sheetUrl.includes('?') ? '&output=csv' : '?output=csv');
				const res = await fetch(pubUrl, { method: 'GET', credentials: 'omit' });
				if (!res.ok) throw new Error('Không thể tải dữ liệu từ link đã xuất bản.');
				csvText = await res.text();
			} else {
				// Case 2: Standard Google Sheets edit URL
				const ssMatch = sheetUrl.match(/\/d\/([a-zA-Z0-9-_]+)/);
				const gidMatch = sheetUrl.match(/gid=([0-9]+)/);

				if (!ssMatch) throw new Error('Link Google Sheets không đúng định dạng.');

				const ssId = ssMatch[1];
				const gid = gidMatch ? gidMatch[1] : '0';

				// Try endpoint 1: gviz/tq (Google Visualization API)
				const gvizUrl = `https://docs.google.com/spreadsheets/d/${ssId}/gviz/tq?tqx=out:csv&gid=${gid}`;
				// Try endpoint 2: export CSV (fallback)
				const exportUrl = `https://docs.google.com/spreadsheets/d/${ssId}/export?format=csv&gid=${gid}`;

				let fetchOk = false;
				for (const url of [gvizUrl, exportUrl]) {
					try {
						const res = await fetch(url, { method: 'GET', credentials: 'omit' });
						if (res.ok) {
							const text = await res.text();
							if (!text.trim().startsWith('<!DOCTYPE') && !text.trim().startsWith('<html')) {
								csvText = text;
								fetchOk = true;
								break;
							}
						}
					} catch (_) {
						// Try next URL
					}
				}

				if (!fetchOk) {
					throw new Error(
						'CORS_ERROR'
					);
				}
			}

			if (!csvText) throw new Error('Dữ liệu trống hoặc không hợp lệ.');

			const XLSX = await import('xlsx');
			const wb = XLSX.read(csvText, { type: 'string' });
			const wsname = wb.SheetNames[0];
			const ws = wb.Sheets[wsname];
			const jsonData = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false }) as any[][];
			processRawData(jsonData);

		} catch (err: any) {
			if (err.message === 'CORS_ERROR' || err.message === 'Failed to fetch' || err.name === 'TypeError') {
				setError('Không fetch được dữ liệu do CORS. Vui lòng dùng tính năng "Xuất bản lên web" trong Google Sheets (Tệp → Chia sẻ → Xuất bản lên web → chọn CSV) rồi dán link đó vào đây.');
			} else {
				setError(err.message || 'Lỗi khi lấy dữ liệu từ Google Sheets.');
			}
		} finally {
			setLoading(false);
		}
	};

	const handleAutoGenerateSkus = async () => {
		if (missingSkuCount === 0 || type !== 'products') return;
		setGeneratingSkus(true);
		
		try {
			const prefix = 'DV';
			const newData = [...data];
			const assignedInThisBatch = new Set<string>();
			
			// Get all SKUs already present in the current import data to avoid internal collisions
			newData.forEach(item => {
				if (item.sku) assignedInThisBatch.add(String(item.sku).trim());
			});
			
			// OPTIMIZATION: Fetch existing SKUs for this owner ONCE to avoid making hundreds of sequential Firestore queries
			// This prevents the UI from hanging/spinning endlessly when generating SKUs for many products
			const q = query(collection(db, 'products'), where('ownerId', '==', ownerId));
			const snapshot = await getDocs(q);
			snapshot.docs.forEach(doc => {
				const existingSku = doc.data().sku;
				if (existingSku) assignedInThisBatch.add(String(existingSku).trim());
			});
			
			const generateUniqueSku = () => {
				// Try 6 digits first (standard), then expand to 10 if collisions found
				const lengths = [6, 8, 10];
				
				for (const len of lengths) {
					const min = Math.pow(10, len - 1);
					const max = Math.pow(10, len) - 1;
					
					// Multiple random attempts per length
					for (let attempt = 0; attempt < 50; attempt++) {
						const randomNum = Math.floor(min + Math.random() * (max - min + 1)).toString();
						const candidate = `${prefix}-${randomNum}`;
						
						// Local uniqueness check (O(1) lookup in Set)
						if (!assignedInThisBatch.has(candidate)) {
							assignedInThisBatch.add(candidate);
							return candidate;
						}
					}
				}
				// Fallback to high-entropy timestamp based SKU if somehow everything else fails
				return `${prefix}-SYS-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
			};

			let poolIdx = 0;
			for (const item of newData) {
				if (!item.sku || String(item.sku).trim() === '') {
					item.sku = generateUniqueSku();
					poolIdx++;
				}
			}

			setData(newData);
			setMissingSkuCount(0);
			showToast(`Đã tự động tạo ${poolIdx} mã SKU mới`, "success");
		} catch (err) {
			console.error("SKU Gen Error:", err);
			showToast("Lỗi khi tạo mã SKU", "error");
		} finally {
			setGeneratingSkus(false);
		}
	};

	const handleImport = async (options?: { forceNewRun?: boolean }) => {
		if (data.length === 0) return;
		setImporting(true);

		try {
			const batchSize = 500;
			const totalBatches = Math.ceil(data.length / batchSize);
			const fileSignature = buildBulkImportFileSignature(type, ownerId, data);

			// Atomically persist or resume the import run under Web Lock BEFORE querying/writing anything
			const activeRun = await startOrResumeImportRunAtomic({
				type,
				ownerId,
				totalChunks: totalBatches,
				fileSignature,
				forceNewRun: options?.forceNewRun === true,
			});

			// 1. Fetch existing items to check for duplicates
			const q = query(collection(db, type), where('ownerId', '==', ownerId));
			const snapshot = await getDocs(q);
			const existingItems = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })) as any[];

			let totalUpdated = 0;
			let totalCreated = 0;
			const matchedDocIds = new Set<string>();

			const normalize = (s: string) => String(s || '').toLowerCase().replace(/[\s\u00A0]+/g, ' ').trim();

			for (let i = 0; i < totalBatches; i++) {
				const currentChunk = data.slice(i * batchSize, (i + 1) * batchSize);

				// Resolve matched existing docs before building content-based idempotency signature
				const resolvedChunk = currentChunk.map(item => {
					let existingDocId = '';
					let existingItem: any = null;

					if (type === 'products') {
						const cleanSku = item.sku ? normalize(item.sku) : '';
						const cleanName = item.name ? normalize(item.name) : '';
						const cleanCat = item.category ? normalize(item.category) : '';

						// NEXUS AI SMART MATCHING: Priority 1 - Match by SKU AND Category
						if (cleanSku && cleanCat) {
							existingItem = existingItems.find((e: any) =>
								!matchedDocIds.has(e.id) && normalize(e.sku) === cleanSku && normalize(e.category) === cleanCat
							);
						}

						// Priority 2: Match by Name AND Category
						if (!existingItem && cleanName && cleanCat) {
							existingItem = existingItems.find((e: any) =>
								!matchedDocIds.has(e.id) && normalize(e.name) === cleanName && normalize(e.category) === cleanCat
							);
						}

						// Priority 3: Fuzzy Fallback for updating basic product information 
						// ONLY if the category is the same or not significant.
						if (!existingItem && cleanSku) {
							const skuMatch = existingItems.find((e: any) => !matchedDocIds.has(e.id) && normalize(e.sku) === cleanSku);
							if (skuMatch) {
								const existingCat = normalize(skuMatch.category || '');
								const isDifferentTier = (cleanCat.includes('giá') || cleanCat.includes('kiện') || 
														existingCat.includes('giá') || existingCat.includes('kiện')) && 
														cleanCat !== existingCat;
								
								if (!isDifferentTier) {
									existingItem = skuMatch;
								}
							}
						}

						if (existingItem) existingDocId = existingItem.id;
					} else if (type === 'customers' && item.phone) {
						existingItem = existingItems.find((e: any) => !matchedDocIds.has(e.id) && e.phone === item.phone);
						if (existingItem) existingDocId = existingItem.id;
					}
					
					if (existingDocId) {
						matchedDocIds.add(existingDocId);
					}

					return { item, existingDocId, existingItem };
				});

				await withBulkChunkExecutionLock(
					{
						type,
						ownerId,
						runId: activeRun.runId,
						chunkIndex: i,
					},
					async () => {
						const {
							scope: importScope,
							alreadyCommitted,
							action: importAction,
						} = await prepareBulkImportChunkAction({
							type,
							ownerId,
							chunkIndex: i,
							runId: activeRun.runId,
							rows: resolvedChunk.map(r => ({
								rowData: r.item,
								matchedExistingId: r.existingDocId,
							})),
						});

						if (alreadyCommitted || !importAction) {
							return;
						}

						try {
							if (Array.isArray(importAction.operations) && importAction.operations.length > 0) {
								await batchWrite(importAction.operations, { idempotencyKey: importAction.actionId });
								await finalizeBulkImportChunk(importScope, type, ownerId, i);
								return;
							}

							const batch = writeBatch(db, { idempotencyKey: importAction.actionId, pendingScope: importScope });

							resolvedChunk.forEach(({ item, existingDocId, existingItem }, rowIdx) => {
								const { targetDocId, isUpdate } = resolveBulkImportRowTarget(importScope, importAction, rowIdx, existingDocId);
								const docRef = doc(db, type, targetDocId);

								// Important: If updating and the new data has no SKU (e.g. column deleted), 
								// preserve the OLD SKU instead of setting it to empty.
								const finalItem = { ...item };
								if (isUpdate && !item.sku && existingItem?.sku) {
									finalItem.sku = existingItem.sku;
								}

								const dataToSet: any = {
									ownerId,
									ownerEmail,
									[isUpdate ? 'updatedAt' : 'createdAt']: importAction.fixedTimestamp,
									[isUpdate ? 'updatedBy' : 'createdBy']: auth.currentUser?.uid,
									[isUpdate ? 'updatedByEmail' : 'createdByEmail']: auth.currentUser?.email,
									status: item.status || (type === 'customers' ? 'Hoạt động' : 'Kinh doanh')
								};

								// Only include fields that were actually in the spreadsheet if updating
								config.fields.forEach(f => {
									if (!isUpdate || !item[`_${f.key}_isMissing`]) {
										dataToSet[f.key] = item[f.key];
									}
								});

								// Remove internal tracking keys before saving
								Object.keys(dataToSet).forEach(k => {
									if (k.startsWith('_') && k.endsWith('_isMissing')) delete dataToSet[k];
								});

								if (isUpdate) {
									batch.update(docRef, dataToSet);
									if (type === 'products' && dataToSet.stock !== undefined) {
										const oldStock = Number(existingItem?.stock) || 0;
										const newStock = Number(dataToSet.stock) || 0;
										const diff = Math.round(((newStock - oldStock) + Number.EPSILON) * 1000) / 1000;
										if (diff !== 0) {
											const invLogId = getStableActionDocId(importScope, importAction, `inv_${rowIdx}`);
											const invLogRef = doc(db, 'inventory_logs', invLogId);
											batch.set(invLogRef, {
												productId: targetDocId,
												type: 'audit',
												diffType: diff > 0 ? 'increase' : 'decrease',
												direction: diff > 0 ? 'in' : 'out',
												referenceType: 'excel_import',
												referenceId: importAction.actionId,
												referenceLineId: `${importAction.actionId}:line:${rowIdx}:${targetDocId}`,
												productName: finalItem.name || existingItem?.name || '',
												sku: finalItem.sku || existingItem?.sku || '',
												unit: finalItem.unit || existingItem?.unit || '',
												qty: Math.abs(diff),
												note: `Import Excel cập nhật tồn: ${oldStock} -> ${newStock}`,
												ownerId,
												user: auth.currentUser?.displayName || auth.currentUser?.email || 'Hệ thống',
												createdAt: importAction.fixedTimestamp,
											});
										}
									}
									totalUpdated++;
								} else {
									batch.set(docRef, dataToSet);
									if (type === 'products') {
										const initStock = Number(dataToSet.stock) || 0;
										if (initStock > 0) {
											const invLogId = getStableActionDocId(importScope, importAction, `inv_${rowIdx}`);
											const invLogRef = doc(db, 'inventory_logs', invLogId);
											batch.set(invLogRef, {
												productId: docRef.id,
												type: 'init',
												direction: 'in',
												referenceType: 'excel_import',
												referenceId: importAction.actionId,
												referenceLineId: `${importAction.actionId}:line:${rowIdx}:${docRef.id}`,
												productName: finalItem.name || '',
												sku: finalItem.sku || '',
												unit: finalItem.unit || '',
												qty: initStock,
												note: 'Khởi tạo tồn kho từ Import Excel',
												ownerId,
												user: auth.currentUser?.displayName || auth.currentUser?.email || 'Hệ thống',
												createdAt: importAction.fixedTimestamp,
											});
										}
									}
									totalCreated++;
								}
							});

							await batch.commit();
							await finalizeBulkImportChunk(importScope, type, ownerId, i);
						} catch (chunkErr: any) {
							const classifiedChunk = classifyBatchError(chunkErr);
							await updateBulkImportRunChunkStatusAtomic(
								type,
								ownerId,
								i,
								classifiedChunk.category === 'IDEMPOTENCY_CONFLICT' ? 'conflict' : 'error',
							);
							throw chunkErr;
						}
					},
				);
			}

			await addDoc(collection(db, 'audit_logs'), {
				action: `Nhập liệu hàng loạt ${config.title}`,
				user: auth.currentUser?.displayName || auth.currentUser?.email || 'Hệ thống',
				userId: auth.currentUser?.uid || "",
				ownerId,
				details: `Đã xử lý ${data.length} ${config.title}: Cập nhật ${totalUpdated}, Thêm mới ${totalCreated}`,
				createdAt: serverTimestamp()
			});

			onSuccess?.();
			onClose();
			showToast(`Thành công! Đã cập nhật ${totalUpdated} và thêm mới ${totalCreated} ${config.title}.`, "success");
		} catch (err: any) {
			console.error("[BulkImport] Import error:", err);
			const classified = classifyBatchError(err);
			showToast(classified.message, "error");
		} finally {
			refreshRunSummary();
			setImporting(false);
		}
	};

	const handleContinuePendingRun = async () => {
		if (data.length > 0 && step === 2) {
			await handleImport({ forceNewRun: false });
			return;
		}
		setImporting(true);
		try {
			const res = await verifyPendingBulkRunOnServer(type, ownerId);
			showToast(
				res.message,
				res.conflictCount > 0 ? 'error' : res.missingOperationsLocked || res.errorCount > 0 ? 'warning' : 'info',
			);
			if (res.committedCount > 0) {
				onSuccess?.();
			}
		} finally {
			refreshRunSummary();
			setImporting(false);
		}
	};

	const handleStartNewRun = async () => {
		if (!runSummary.canStartNew) {
			showToast(runSummary.blockReason || 'Không thể bắt đầu lần import mới khi còn chunk chưa xác định.', 'warning');
			return;
		}
		try {
			await clearBulkImportRunAtomic(type, ownerId);
		} catch (err: any) {
			showToast(classifyBatchError(err).message, 'warning');
			refreshRunSummary();
			return;
		}
		refreshRunSummary();
		if (data.length > 0 && step === 2) {
			await handleImport({ forceNewRun: true });
		} else {
			showToast('Đã sẵn sàng cho lần import mới. Vui lòng chọn file dữ liệu.', 'info');
		}
	};

	const downloadTemplate = () => {
		window.open('https://docs.google.com/spreadsheets/d/1H3HIbPwMx0igc1zlj55SvHTi5zLtedh1Nho5UQZk6hY/copy', '_blank');
	};

	return (
		<div className="fixed inset-0 z-[150] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-md">
			<div className="bg-white dark:bg-slate-900 w-full max-w-4xl rounded-[2.5rem] shadow-2xl overflow-hidden flex flex-col max-h-[90vh] border border-white/20 dark:border-slate-800 animate-in zoom-in-95 duration-200">
				{/* Header */}
				<div className="px-8 py-6 bg-[#1A237E] dark:bg-slate-900 border-b border-white/10 flex items-center justify-between text-white transition-colors">
					<div className="flex items-center gap-3">
						<div className="p-2 bg-white/10 rounded-xl">
							<FileSpreadsheet size={24} />
						</div>
						<div>
							<h3 className="text-xl font-black uppercase tracking-tight">Nhập liệu hàng loạt {config.title}</h3>
							<p className="text-[10px] font-bold opacity-60 uppercase tracking-widest">Excel / Google Sheets Import</p>
						</div>
					</div>
					<button onClick={onClose} className="size-10 rounded-full bg-white/10 hover:bg-rose-500 flex items-center justify-center transition-all group">
						<X size={20} className="group-hover:rotate-90 transition-transform" />
					</button>
				</div>

				<div className="flex-1 overflow-y-auto p-8 custom-scrollbar">
					{!isNativeApp() && (runSummary.run || runSummary.pendingActionsCount > 0) && (
						<div className="mb-4 rounded-2xl border border-indigo-200 bg-indigo-50/70 p-4 text-xs text-slate-800 dark:border-indigo-800/50 dark:bg-indigo-950/30 dark:text-slate-100">
							<div className="flex flex-wrap items-center justify-between gap-2 mb-2">
								<div>
									<p className="font-black text-indigo-900 dark:text-indigo-200">
										Trạng thái phiên import {runSummary.run ? `(${runSummary.run.runId})` : ''}
									</p>
									<p className="text-[11px] opacity-80">
										Retry cùng phiên dùng lại đúng mã thao tác và mapping đích. Để tải lại cùng file như lần nhập mới, hãy bấm “Bắt đầu lần import mới” sau khi phiên cũ hoàn tất/xử lý xong.
									</p>
								</div>
								<div className="flex flex-wrap gap-2">
									<button
										type="button"
										disabled={importing}
										onClick={handleContinuePendingRun}
										className="rounded-xl bg-indigo-600 px-3 py-1.5 font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
									>
										Tiếp tục/khôi phục lần import đang chờ
									</button>
									<button
										type="button"
										disabled={importing || !runSummary.canStartNew}
										onClick={handleStartNewRun}
										title={runSummary.blockReason || ''}
										className="rounded-xl border border-indigo-300 bg-white px-3 py-1.5 font-bold text-indigo-700 hover:bg-indigo-100 disabled:opacity-40 disabled:cursor-not-allowed dark:bg-slate-900 dark:border-indigo-700 dark:text-indigo-300"
									>
										Bắt đầu lần import mới
									</button>
								</div>
							</div>
							<div className="flex flex-wrap gap-3 text-[11px] font-semibold">
								<span className="text-emerald-700 dark:text-emerald-400">Đã hoàn tất: {runSummary.committed}</span>
								<span className="text-amber-700 dark:text-amber-400">Đang chờ: {runSummary.pending}</span>
								<span className="text-rose-700 dark:text-rose-400">Lỗi: {runSummary.error}</span>
								<span className="text-purple-700 dark:text-purple-400">
									Cần đối chiếu: {runSummary.conflict + runSummary.unresolvedSubmittedCount}
								</span>
							</div>
							{!runSummary.canStartNew && runSummary.blockReason && (
								<p className="mt-2 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
									{runSummary.blockReason}
								</p>
							)}
						</div>
					)}
					<PendingActionRecoveryBanner
						scopePrefixes={pendingScopePrefixes}
						title={`Phát hiện phiên nhập ${config.title} đang chờ xác nhận`}
						onRecovered={() => {
							refreshRunSummary();
							onSuccess?.();
						}}
						showToast={showToast}
					/>
					{step === 1 ? (
						<div className="space-y-8">
							{/* Method Selector */}
							<div className="flex p-1 bg-slate-100 dark:bg-slate-800 rounded-2xl w-fit">
								<button
									onClick={() => setImportMethod('file')}
									className={`px-6 py-2.5 rounded-xl font-black text-[10px] uppercase tracking-widest transition-all flex items-center gap-2 ${importMethod === 'file' ? 'bg-white dark:bg-slate-900 text-[#1A237E] shadow-sm' : 'text-slate-400 opacity-60'}`}
								>
									<FileSpreadsheet size={16} /> File Excel
								</button>
								<button
									onClick={() => setImportMethod('link')}
									className={`px-6 py-2.5 rounded-xl font-black text-[10px] uppercase tracking-widest transition-all flex items-center gap-2 ${importMethod === 'link' ? 'bg-white dark:bg-slate-900 text-[#1A237E] shadow-sm' : 'text-slate-400 opacity-60'}`}
								>
									<LinkIcon size={16} /> Link Trang tính
								</button>
							</div>

							<div className="grid grid-cols-1 md:grid-cols-2 gap-6">
								<div className="bg-slate-50 dark:bg-slate-800/50 p-6 rounded-3xl border border-slate-100 dark:border-slate-800">
									<h4 className="font-black text-slate-800 dark:text-white mb-4 uppercase text-xs tracking-widest flex items-center gap-2">
										<CheckCircle2 size={16} className="text-emerald-500" /> Hướng dẫn
									</h4>
									<ul className="space-y-3 text-sm text-slate-600 dark:text-slate-400 font-medium">
										{importMethod === 'file' ? (
											<>
												<li>• Sử dụng file Excel (.xlsx hoặc .csv).</li>
												<li>• Hàng đầu tiên phải là tiêu đề cột.</li>
												<li>• Các cột bắt buộc: {config.fields.filter(f => f.required).map(f => f.label).join(', ')}.</li>
											</>
										) : (
											<>
												<li>• <b>Cách 1 (Đề xuất):</b> Vào <b>Tệp → Chia sẻ → Xuất bản lên web</b>, chọn <b>CSV</b>, dán link vào đây.</li>
												<li>• <b>Cách 2:</b> Đổi quyền <b>"Bất kỳ ai có liên kết"</b> rồi dán link thông thường.</li>
												<li>• Link có dạng: <i>docs.google.com/spreadsheets/d/...</i></li>
											</>
										)}
										<li>• Hệ thống tự động khớp tên cột gần đúng.</li>
									</ul>
									<button
										onClick={downloadTemplate}
										className="mt-6 w-full py-3 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl text-slate-700 dark:text-slate-300 font-bold text-xs flex items-center justify-center gap-2 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
									>
										<Download size={16} /> Sử dụng Spreadsheet Mẫu
									</button>
								</div>

								{importMethod === 'file' ? (
									<div className="flex flex-col items-center justify-center border-4 border-dashed border-slate-100 dark:border-slate-800 rounded-[3rem] p-10 hover:border-indigo-500/30 transition-colors group relative cursor-pointer" onClick={() => fileInputRef.current?.click()}>
										<div className="size-20 bg-indigo-50 dark:bg-indigo-900/20 text-indigo-500 rounded-3xl flex items-center justify-center mb-4 group-hover:scale-110 transition-transform">
											<Upload size={40} />
										</div>
										<p className="font-black text-slate-800 dark:text-white uppercase tracking-tight">Kéo thả hoặc Click</p>
										<p className="text-xs text-slate-400 font-bold mt-1">Để chọn file Excel từ máy tính</p>
										<input
											ref={fileInputRef}
											type="file"
											accept=".xlsx, .xls, .csv"
											className="hidden"
											onChange={handleFileUpload}
											disabled={loading}
										/>
									</div>
								) : (
									<div className="flex flex-col gap-4">
										<div className="flex-1 bg-slate-50 dark:bg-slate-800/50 rounded-[3rem] p-8 border border-slate-100 dark:border-slate-800 flex flex-col items-center justify-center">
											<div className="size-16 bg-emerald-50 dark:bg-emerald-900/20 text-emerald-500 rounded-2xl flex items-center justify-center mb-6">
												<Globe size={32} />
											</div>
											<div className="w-full space-y-4">
												<div>
													<label className="block text-[10px] font-black text-slate-400 dark:text-slate-500 uppercase mb-2 tracking-widest pl-4">Dán Link Google Sheets tại đây</label>
													<input
														type="text"
														placeholder="https://docs.google.com/spreadsheets/d/..."
														className="w-full bg-white dark:bg-slate-900 border-2 border-slate-100 dark:border-slate-700 rounded-2xl py-4 px-6 text-sm font-bold text-slate-700 dark:text-white focus:border-indigo-500 transition-all outline-none"
														value={sheetUrl}
														onChange={(e) => setSheetUrl(e.target.value)}
													/>
												</div>
												<button
													onClick={handleLinkImport}
													disabled={loading || !sheetUrl}
													className="w-full bg-[#1A237E] dark:bg-indigo-600 text-white py-4 rounded-2xl font-black text-xs uppercase tracking-widest shadow-xl shadow-blue-500/20 hover:scale-[1.02] active:scale-95 transition-all disabled:opacity-50"
												>
													Lấy dữ liệu ngay
												</button>
											</div>
										</div>
									</div>
								)}

								{loading && (
									<div className="fixed inset-0 bg-white/50 dark:bg-black/50 backdrop-blur-[2px] z-[80] flex items-center justify-center">
										<div className="bg-white dark:bg-slate-900 p-8 rounded-[2rem] shadow-2xl flex flex-col items-center gap-4 border border-white/20">
											<div className="size-12 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin"></div>
											<p className="font-black text-xs text-slate-800 dark:text-white uppercase tracking-widest">Đang kết nối dữ liệu...</p>
										</div>
									</div>
								)}
							</div>

							{error && (
								<div className="p-4 bg-rose-50 dark:bg-rose-900/10 border border-rose-100 dark:border-rose-900/30 rounded-2xl flex items-center gap-3 text-rose-600 dark:text-rose-400 text-sm font-bold">
									<AlertCircle size={20} />
									{error}
								</div>
							)}
						</div>
					) : (
						<div className="space-y-6">
							<div className="flex items-center justify-between">
								<div>
									<h4 className="font-black text-slate-800 dark:text-white uppercase text-xs tracking-widest flex items-center gap-2">
										Xem trước dữ liệu ({data.length} hàng)
									</h4>
									<p className="text-[10px] text-slate-400 font-bold">Nguồn: {importMethod === 'file' ? 'Excel' : 'Google Sheets'}</p>
								</div>
								<button
									onClick={() => setStep(1)}
									className="text-indigo-500 font-bold text-xs hover:underline uppercase tracking-widest"
								>
									Quay lại bước chọn nguồn
								</button>
							</div>

							{missingSkuCount > 0 && type === 'products' && (
								<div className="p-5 bg-indigo-50 dark:bg-indigo-900/10 border border-indigo-100 dark:border-indigo-900/30 rounded-3xl flex flex-col md:flex-row items-center gap-4 text-indigo-700 dark:text-indigo-400">
									<div className="size-12 bg-indigo-500 text-white rounded-2xl flex items-center justify-center shrink-0 shadow-lg shadow-indigo-500/20">
										<Globe size={28} />
									</div>
									<div className="flex-1 text-center md:text-left">
										<p className="text-sm font-black uppercase tracking-tight">Thiếu mã SKU ({missingSkuCount} sản phẩm)</p>
										<p className="text-xs font-bold opacity-80 mt-0.5">Một số sản phẩm chưa có mã SKU. Bạn có muốn hệ thống tự động tạo mã SKU mới không?</p>
									</div>
									<div className="flex gap-2 shrink-0">
										<button 
											onClick={handleAutoGenerateSkus}
											disabled={generatingSkus}
											className="px-5 py-2.5 bg-[#1A237E] text-white rounded-xl font-black text-[10px] uppercase tracking-widest hover:bg-slate-900 transition-all flex items-center gap-2"
										>
											{generatingSkus ? <div className="size-3 border-2 border-white/30 border-t-white rounded-full animate-spin"></div> : <CheckCircle2 size={14} />}
											Có, Tạo Mới SKU
										</button>
										<button 
											onClick={() => setMissingSkuCount(0)}
											className="px-5 py-2.5 bg-white dark:bg-slate-800 text-slate-400 border border-slate-200 dark:border-slate-700 rounded-xl font-black text-[10px] uppercase tracking-widest hover:bg-slate-50 transition-all"
										>
											Để sau
										</button>
									</div>
								</div>
							)}

							{hasExpiredDates && (
								<div className="p-4 bg-orange-50 dark:bg-orange-900/10 border border-orange-200 dark:border-orange-900/30 rounded-2xl flex items-center gap-4 text-orange-700 dark:text-orange-400">
									<div className="size-10 bg-orange-500 text-white rounded-full flex items-center justify-center shrink-0 shadow-lg shadow-orange-500/20">
										<AlertCircle size={24} />
									</div>
									<div className="flex-1">
										<p className="text-sm font-black uppercase tracking-tight">Cảnh báo: Có sản phẩm hết hạn!</p>
										<p className="text-xs font-bold opacity-80 mt-0.5">Một số sản phẩm trong bảng dữ liệu có ngày hết hạn đã qua hoặc trùng với hôm nay. Vui lòng kiểm tra lại file của bạn và cập nhật ngày mới trước khi nhập nếu cần thiết.</p>
									</div>
								</div>
							)}

							<div className="bg-slate-50 dark:bg-slate-800/50 rounded-3xl border border-slate-100 dark:border-slate-800 overflow-hidden">
								<div className="overflow-x-auto max-h-[400px] custom-scrollbar">
									<table className="w-full text-left border-collapse">
										<thead className="sticky top-0 bg-white dark:bg-slate-900 shadow-sm z-10">
											<tr>
												{columns.map((col, idx) => (
													<th key={idx} className="py-4 px-6 text-[10px] font-black text-slate-400 dark:text-slate-500 uppercase tracking-widest whitespace-nowrap">
														{col}
													</th>
												))}
											</tr>
										</thead>
										<tbody className="divide-y divide-slate-100 dark:divide-slate-800">
											{data.slice(0, 50).map((row, rowIdx) => (
												<tr key={rowIdx} className="hover:bg-indigo-50/30 dark:hover:bg-indigo-500/5 transition-colors">
													{config.fields.map((field, colIdx) => (
														<td key={colIdx} className="py-3 px-6 text-xs font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">
															{field.key === 'imageUrl' && row[field.key] ? (
																<img src={getOptimizedImageUrl(row[field.key])} alt="Preview" className="w-10 h-10 object-cover rounded-md border border-slate-200" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
															) : field.type === 'boolean' ? (
																row[field.key] ? '✓ Có' : '—'
															) : typeof row[field.key] === 'number' 
																? Number(row[field.key]).toLocaleString('vi-VN', { 
																	minimumFractionDigits: 0,
																	maximumFractionDigits: 3 
																}) 
																: (row[field.key] || '---')}
														</td>
													))}
												</tr>
											))}
										</tbody>
									</table>
								</div>
								{data.length > 50 && (
									<div className="p-4 bg-indigo-50/30 dark:bg-indigo-900/20 text-center text-[10px] font-black text-indigo-500 uppercase tracking-widest">
										Và {data.length - 50} hàng khác...
									</div>
								)}
							</div>

							<button
								onClick={() => handleImport()}
								disabled={importing}
								className="w-full bg-[#FF6D00] text-white py-5 rounded-[2rem] font-black text-sm uppercase tracking-[0.2em] shadow-2xl shadow-orange-500/30 hover:bg-orange-600 active:scale-[0.98] transition-all flex items-center justify-center gap-3 disabled:opacity-50"
							>
								{importing ? (
									<>
										<div className="size-5 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
										Đang lưu vào cơ sở dữ liệu...
									</>
								) : (
									<>
										<CheckCircle2 size={20} /> Xác nhận đồng bộ {data.length} {config.title}
									</>
								)}
							</button>
						</div>
					)}
				</div>
			</div>
		</div>
	);
};

export default BulkImport;
