// WEB-668 chot Thong 18:10 28/12/2026: am kho gia tri ton nhan 0.
import { describe, expect, it } from 'vitest';
import { inventoryStockValue, inventoryValueSummary } from '../inventoryValue';

describe('WEB-668 am kho nhan 0', () => {
	it('gia tri tung mat hang max(stock,0)*cost', () => {
		expect(inventoryStockValue(-2, 60000)).toBe(0);
		expect(inventoryStockValue(0, 50000)).toBe(0);
		expect(inventoryStockValue(3, 10000)).toBe(30000);
		expect(inventoryStockValue(10, 0)).toBe(0);
	});
	it('tong chi cong ton duong, van dem am/thieu gia von', () => {
		const s = inventoryValueSummary([
			{ stock: -2, priceImport: 60000 },
			{ stock: 0, priceImport: 50000 },
			{ stock: 3, priceImport: 10000 },
			{ stock: 10, priceImport: 0 },
			{ stock: -5, priceImport: 0 },
		]);
		expect(s).toEqual({ total: 30000, count: 5, negative: 2, missingCost: 2 }); // giu cach dem cu app cu: stock!==0 thieu gia von
	});
});
