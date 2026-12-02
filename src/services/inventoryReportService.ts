import { getInventoryPeriodReport } from './apiClient';
import { localDb } from './localDb/localDatabase';
import { isNativeApp } from '../utils/platform';
import { calculateInventoryPeriodReport, type InventoryPeriodReport } from './inventoryReport';

export async function loadInventoryPeriodReport(
  ownerId: string,
  from: string,
  to: string,
): Promise<InventoryPeriodReport> {
  if (!ownerId) throw new Error('Không xác định được chủ cửa hàng để lập báo cáo tồn kho.');

  if (!isNativeApp()) {
    return getInventoryPeriodReport(from, to);
  }

  const [products, logs] = await Promise.all([
    localDb.getAllDocs('products', ownerId),
    localDb.getAllDocs('inventory_logs', ownerId),
  ]);
  return calculateInventoryPeriodReport(
    products.filter((product) => !product?.deletedAt && !product?.deleted && !product?.is_deleted),
    logs,
    from,
    to,
  );
}
