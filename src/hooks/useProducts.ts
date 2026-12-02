/**
 * Hook quản lý products — tất cả views dùng chung hook này
 * 🔧 REFACTOR: Thay thế code Firestore trực tiếp trong ProductList, InventoryPage, Home, NexusControl, QuickOrder, PriceList
 */

import { useState, useEffect } from 'react';
import { productService, type WithId } from '../services/dataAccess';

import { offlineImageCache } from '../services/offlineImageCache';
import { isNativeApp } from '../utils/platform';
import { getSQLiteSessionGeneration } from '../services/sqliteSession';
import { useSQLiteSessionGeneration } from './useSQLiteSessionGeneration';

interface UseProductsOptions {
  ownerId: string;
  enabled?: boolean;
  isPaginated?: boolean;
  page?: number;
  pageSize?: number;
  searchKeyword?: string;
}

export function useProducts({ 
  ownerId, 
  enabled = true,
  isPaginated = false,
  page = 1,
  pageSize = 50,
  searchKeyword = ''
}: UseProductsOptions) {
  const [products, setProducts] = useState<WithId<any>[]>([]);
  const [totalItems, setTotalItems] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const sessionGeneration = useSQLiteSessionGeneration();
  const paginatedSessionGeneration = isPaginated ? sessionGeneration : 0;

  useEffect(() => {
    let active = true;
    if (!ownerId || !enabled) {
      setProducts([]);
      setLoading(false);
      return;
    }

    setLoading(true);

    if (isPaginated) {
      const requestGeneration = paginatedSessionGeneration;
      const isCurrent = () =>
        active && getSQLiteSessionGeneration() === requestGeneration;
      const fetchData = async () => {
        try {
          const res = await productService.getProductsPaginated(ownerId, page, pageSize, searchKeyword);
          if (!isCurrent()) return;
          setProducts(res.items);
          setTotalItems(res.totalItems);
          setTotalPages(res.totalPages);
          setLoading(false);
          setError(null);
          // Pre-cache all product images in background for offline use (chỉ trên Native App)
          if (isNativeApp() && res.items && res.items.length > 0) {
            offlineImageCache.precacheProducts(res.items);
          }
        } catch (err) {
          if (!isCurrent()) return;
          console.error('useProducts error:', err);
          setError(err as Error);
          setLoading(false);
        }
      };

      fetchData();

      // 2. Setup a global listener for collection changes
      const handleGlobalChange = (e: any) => {
        if (e.detail?.collection === 'products') {
          fetchData();
        }
      };
      window.addEventListener('collection_changed', handleGlobalChange);

      return () => {
        active = false;
        window.removeEventListener('collection_changed', handleGlobalChange);
      };
    } else {
      const unsubscribe = productService.listenByOwner(
        ownerId,
        (data) => {
          setProducts(data);
          setLoading(false);
          setError(null);
          // Pre-cache all product images in background for offline use (chỉ trên Native App)
          if (isNativeApp() && data && data.length > 0) {
            offlineImageCache.precacheProducts(data);
          }
        },
        (err) => {
          console.error('useProducts error:', err);
          setError(err as Error);
          setLoading(false);
        }
      );
      return () => {
        active = false;
        unsubscribe();
      };
    }
  }, [
    ownerId,
    enabled,
    isPaginated,
    page,
    pageSize,
    searchKeyword,
    refreshToken,
    paginatedSessionGeneration,
  ]);

  return {
    products,
    totalItems,
    totalPages,
    loading,
    error,
    /** Refresh: buộc re-fetch dữ liệu mới (paginated) / re-subscribe (realtime) */
    refresh: () => setRefreshToken((t) => t + 1),
    /** Optimistic: xoá ngay 1 product khỏi UI (không cần chờ server/SSE) */
    removeLocal: (id: string) => {
      setProducts((prev) => prev.filter((p) => p.id !== id));
      setTotalItems((prev) => Math.max(0, prev - 1));
    },
    /** CRUD helpers */
    create: productService.create,
    update: productService.update,
    remove: productService.remove,
    findBySku: productService.findBySku,
    getById: productService.getById,
    getAllCategories: productService.getAllCategories,
  };
}
