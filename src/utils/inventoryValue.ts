// WEB-668 (Thong chot 18:10 28/12/2026): am kho gia tri ton nhan 0 —
// gia tri tung mat hang max(stock,0)*cost, tong chi cong ton duong.
// So luong am/canh bao am kho giu nguyen, thieu gia von tinh 0.
export function inventoryStockValue(stock: number, cost?: number): number {
	return Math.max(Number(stock) || 0, 0) * (Number(cost) || 0);
}

export function inventoryValueSummary(
	products: Array<{ stock?: number; priceImport?: number }>,
): { total: number; missingCost: number; negative: number; count: number } {
	let total = 0; let missingCost = 0; let negative = 0;
	(products || []).forEach((product) => {
		const stock = Number(product.stock) || 0;
		const cost = Number(product.priceImport) || 0;
		total += inventoryStockValue(stock, cost);
		if (stock !== 0 && cost <= 0) missingCost++;
		if (stock < 0) negative++;
	});
	return { total, missingCost, negative, count: (products || []).length };
}
