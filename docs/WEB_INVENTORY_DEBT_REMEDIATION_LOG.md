# Nhật ký kiểm toán và khắc phục Web App: Tồn kho, Công nợ & Đối chiếu chuyển nền tảng

**Tài liệu gốc:** [WEB_INVENTORY_DEBT_EMERGENCY_AUDIT.md](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/docs/WEB_INVENTORY_DEBT_EMERGENCY_AUDIT.md)  
**Phạm vi:** Web App Dunvex Build và API/server handlers phục vụ Web App. Không chạm dữ liệu SQLite production VPS, không deploy, không backup/snapshot, không đưa logic native/offline/P2P vào Web.  
**Nhánh làm việc:** `codex/web-stability-fixes` (giữ nguyên toàn bộ thay đổi chưa commit trước đó).

---

## Baseline đầu phiên (18/11/2026)

- `git status`: Có 24 file đã chỉnh sửa chưa commit (gồm `useDebtPayments.ts`, `fakeFirestore.ts`, `Debts.tsx`, `ProductList.tsx`, `CustomerList.tsx`, `Trash.tsx`, `server.js`, v.v.) và 3 file untracked. Toàn bộ thay đổi này được giữ nguyên.
- `npx tsc --noEmit`: 0 lỗi.
- `npm test` (`vitest run`): 26/26 test files pass, 195/195 tests pass.

---

## Giai đoạn 1 — Truy vết luồng ghi & Chốt hợp đồng dữ liệu

### 1.1. Bảng truy vết toàn bộ luồng Tồn kho (Web UI & Server API)

| # | Luồng nghiệp vụ | Tệp / Hàm | Collection & Field ghi | Dấu (+/-) & Quy ước | Khóa liên kết | Trạng thái tính tồn | Cơ chế Rollback / Rủi ro | Trạng thái xác minh |
|---|---|---|---|---|---|---|---|---|
| 1 | Tạo đơn bán (FIFO / SKU / Linked) | `src/hooks/useOrderForm.ts` | `orders` (create), `products.stock` (`increment(-del.qty)`), `inventory_logs` (`type: 'out'`, `qty > 0`) | Xuất kho: `products.stock` giảm `-del.qty`; `inventory_logs` ghi `type: 'out'`, `qty: del.qty` (dương) | `orderId`, `productId`, `ownerId` (lưu ý `originProductId` chỉ có trong bộ nhớ `stockDeletions`, chưa lưu vào log) | Chỉ trừ kho & ghi log khi `orderStatus === 'Đơn chốt'` | Chạy trong `runTransaction` -> `POST /_batch`. Tuy nhiên `tx.get` đọc snapshot RAM/REST không khóa dòng ở server; kiểm tra tồn bằng `currentStock < del.qty` có thể race giữa 2 tab. | **Đã xác minh bằng mã** |
| 2 | Sửa đơn bán | `src/hooks/useOrderForm.ts` (`editId`) | `orders` (update), `products.stock`, `inventory_logs` (xóa log cũ, tạo log `type: 'out'` mới) | Hoàn log cũ `+logData.qty`, xuất log mới `-del.qty` | `orderId`, `productId`, `ownerId` | Chỉ xuất mới nếu `orderStatus === 'Đơn chốt'`; chuyển từ `Đơn chốt` sang nháp/hủy thì hoàn log cũ và không tạo log mới | Query `inventory_logs` theo `orderId` rồi cộng lại `logData.qty` KHÔNG kiểm tra `logData.type` (nếu có log `'in'` sót lại sẽ bị cộng nhầm). Kiểm tra `products.some(...)` dựa vào state UI thay vì DB. | **Đã xác minh bằng mã** |
| 3 | Xóa/Hủy đơn bán | `src/views/OrderList.tsx` (`deleteOrder`) | `orders` (soft-delete qua `/_batch`), `products.stock` (`increment(+qty)`), `inventory_logs` (`type: 'in'`, `qty`) | Hoàn kho `+qty`, log `type: 'in'` | `orderId`, `productId`, `ownerId` | Chỉ hoàn kho nếu `order.status === 'Đơn chốt'` | **LỖI P0:** Hoàn kho theo `order.items/products` (`item.productId`), KHÔNG hoàn theo `inventory_logs` thực tế (sai khi đơn xuất FIFO từ SKU liên kết/sản phẩm khác). Ghi `type: 'in'` không được bộ đếm `totalImport` (`init`/`import`/`audit increase`) nhận diện. | **Đã xác minh bằng mã** |
| 4 | Tạo đơn nhập (PO) | `src/views/PurchaseOrders.tsx` (`handleSubmit`) | `purchase_orders` (create), `products.stock` (`oldStock + qty`), `inventory_logs` (`type: 'import'`, `qty`, `change`) | Nhập kho `+qty` | `productId`, `ownerId` (thiếu `orderId`/`poId` trên `inventory_logs`) | PO tạo mới mặc định nhập kho ngay | **LỖI P1:** `products.stock` tính từ snapshot `oldStock + qty` trong transaction, còn `inventory_logs` ghi **sau transaction** dạng fire-and-forget (`.catch(console.warn)`), không atomic. | **Đã xác minh bằng mã** |
| 5 | Sửa PO | `src/views/PurchaseOrders.tsx` (`handleSubmit` khi `editingPO`) | `purchase_orders` (update), `products.stock` (`currentStock + diff`), `inventory_logs` (`type: 'import' | 'export'`) | `diff > 0`: nhập; `diff < 0`: xuất | `productId`, `ownerId` (thiếu `poId`/`orderId`) | Áp dụng ngay khi lưu | **LỖI P1:** `products.stock` đặt từ snapshot `currentStock + diff`; `inventory_logs` ghi ngoài transaction và nuốt lỗi. | **Đã xác minh bằng mã** |
| 6 | Hủy PO | `src/views/PurchaseOrders.tsx` (`handleCancelPO`) | `purchase_orders` (delete), `products.stock` (`increment(-qty)`), `supplier_debts` (delete), `suppliers.totalDebt` | Hoàn xuất `-qty` | `orderId` (PO id), `productId`, `supplierId`, `ownerId` | Ngay khi xác nhận hủy | **LỖI P0:** Xóa PO trước (`await deletePurchaseOrder`), sau đó mới rollback `products.stock` chạy ngầm không `await` và nuốt lỗi; **không ghi `inventory_logs`** cho lần hoàn xuất; xóa `supplier_debts` và giảm `suppliers.totalDebt` tách rời không atomic. | **Đã xác minh bằng mã** |
| 7 | Phiếu nhập/xuất thủ công | `src/components/inventory/InventoryActionModal.tsx` | `inventory_logs` (`type: 'import' | 'export'`), `products.stock` (`newStock`) | `import`: `+qty`; `export`: `-qty` | `productId`, `ownerId` | Áp dụng ngay | **LỖI P1:** Ghi `inventory_logs` trước bằng `addDoc`, sau đó mới `updateDoc(products)` đặt `stock: newStock` tính từ `item.product.stock` trên UI (stale snapshot, dễ ghi đè concurrent edit, không atomic). | **Đã xác minh bằng mã** |
| 8 | Tạo/Sửa sản phẩm & chỉnh tồn | `src/views/InventoryPage.tsx`, `src/views/ProductList.tsx` (`handleAddProduct`, `handleUpdateProduct`) | `products` (create/update), `inventory_logs` (`init` hoặc `audit` + `diffType: 'increase' | 'decrease'`), `audit_logs` | `init`: `+stock`; `audit`: `diffType` `increase`/`decrease`, `qty: Math.abs(stockDiff)` | `productId`, `ownerId` | Áp dụng ngay | `handleUpdateProduct` ghi log trong `writeBatch` nhưng cập nhật `products` bằng `...formData` (snapshot UI cũ của `stock`), có thể ghi đè biến động mới. Logic trùng lặp ở 2 màn hình. | **Đã xác minh bằng mã** |
| 9 | Import Excel sản phẩm | `src/components/shared/BulkImport.tsx` | `products` (create/update qua `writeBatch`) | Ghi trực tiếp `stock` từ file Excel | `ownerId` | Áp dụng ngay | **LỖI PHÁT HIỆN MỚI:** Cập nhật/tạo `products.stock` nhưng **không ghi `inventory_logs` (`init` / `audit`)**, làm lệch tổng nhập-xuất so với `products.stock`. | **Đã xác minh bằng mã** |
| 10 | Thống kê nhập/xuất tồn | `src/views/InventoryPage.tsx`, `src/views/ProductList.tsx` | Đọc `inventory_logs`, `orders`, `products` | Nhập: `init`, `import`, `audit(increase)`. Xuất: `out` (chỉ đơn `Đơn chốt`), `export`, `audit(decrease)` | `productId`, `orderId` | Chỉ đọc | Không tính `type: 'in'` (từ `deleteOrder`); đơn bị xóa khỏi `orders` làm log `out` không khớp `orderStatusMap`. | **Đã xác minh bằng mã** |
| 11 | Server Batch & Delete | `server/routes/data-api.js` (`POST /_batch`) | SQLite transactions (`db.withTransaction`) | Hỗ trợ `__inc__<n>` cộng/trừ nguyên tử trên server | `id`, `ownerId` | Áp dụng cho mọi `writeBatch`/`runTransaction` | Khi `type === 'delete'` trên `orders`/`payments`/`customers`, server tự chạy `cascadeDebtCleanup` + `recalcCustomerDebt`, nhưng `inventory_logs` không có cascade tự động (chủ động theo client). | **Đã xác minh bằng mã** |

---

### 1.2. Bảng truy vết toàn bộ luồng Công nợ khách hàng (Web UI & Server API)

| # | Luồng nghiệp vụ | Tệp / Hàm | Collection & Field ghi | Dấu (+/-) & Quy ước | Khóa liên kết | Trạng thái tính nợ | Cơ chế Rollback / Rủi ro | Trạng thái xác minh |
|---|---|---|---|---|---|---|---|---|
| 1 | Tính số dư công nợ hiển thị UI | `src/hooks/useDebtCalculations.ts`, `src/utils/debtUtils.ts`, `src/views/Debts.tsx` | Chỉ đọc `orders`, `payments`, `customers` | `currentDebt = sum(orders[status === 'Đơn chốt'].totalAmount) - sum(payments.amount)` (fallback `customers.totalDebt ?? customers.debt` khi không có giao dịch) | `customerId`, `ownerId` | Chỉ `orders.status === 'Đơn chốt'` | Khách vãng lai gom theo `customerName` (`guest_${gName}`), có nguy cơ gộp nhầm khách trùng tên. Không đọc ledger `debts`. | **Đã xác minh bằng mã** |
| 2 | Tạo đơn bán chốt | `src/hooks/useOrderForm.ts` | `orders`, `debts` (`type: 'debt_increase'`, `amount: +finalTotal`), `customers` (`debt`, `totalDebt`, `totalOrdersAmount` + `finalTotal`) | Tăng nợ `+finalTotal` | `orderId`, `customerId`, `ownerId` | `orderStatus === 'Đơn chốt'` | Chạy trong `runTransaction` -> `POST /_batch`. Khách vãng lai (`!custExists`) không ghi `debts`/`customers`. | **Đã xác minh bằng mã** |
| 3 | Sửa đơn bán (đổi tiền / đổi khách / đổi trạng thái) | `src/hooks/useOrderForm.ts` (`editId`) | `orders`, `debts`, `customers` (`debt`, `totalDebt`, `totalOrdersAmount`) | Tăng nợ: `type: 'debt_increase'`; Giảm nợ / đổi khách cũ: ghi `type: 'payment'` (!) | `orderId`, `customerId`, `ownerId` | So sánh `oldTotal` (khi đơn cũ là `Đơn chốt`) vs `newTotal` (khi đơn mới là `Đơn chốt`) | **LỖI P1:** Giảm nợ hoặc chuyển nợ khỏi khách cũ lại gắn `type: 'payment'` trên ledger `debts`, gây nhầm lẫn với tiền khách thực trả. | **Đã xác minh bằng mã** |
| 4 | Xóa đơn bán | `src/views/OrderList.tsx` (`deleteOrder`) + `server/routes/data-api.js` (`/_batch`) | Client: `batch.delete(orders)`, `customers` (`increment(-totalAmount)`), `debts` (`type: 'payment'`). Server: `cascadeDebtCleanup` + `recalcCustomerDebt` | Giảm nợ `-totalAmount` | `orderId`, `customerId`, `ownerId` | `order.status === 'Đơn chốt'` | **LỖI P0 (Double-subtract):** Server `/_batch` khi `delete` order đã chạy `recalcCustomerDebt` đặt `debt = totalOrder - totalPaid`, sau đó `batch.update(customers)` của client chạy tiếp `increment(-totalAmount)` -> **trừ nợ 2 lần**! Đồng thời tạo thêm bản ghi `debts` `type: 'payment'` cho đơn đã xóa. | **Đã xác minh bằng mã** |
| 5 | Tạo phiếu thu | `src/hooks/useDebtPayments.ts` (`handleSavePayment`) | `payments` (create), `customers.debt` (`increment(-amount)`), `debts` (`type: 'payment'`, `amount: +amount`) | Giảm nợ `-amount` | `paymentId`, `customerId`, `ownerId` | Bỏ qua `guest_` | Chỉ cập nhật `customers.debt`, **không** cập nhật `totalDebt` / `totalPaymentsAmount` như `useOrderForm` hay `recalcCustomerDebt`. | **Đã xác minh bằng mã** |
| 6 | Sửa phiếu thu | `src/hooks/useDebtPayments.ts` (`handleSavePayment` khi `editingPaymentId`) | `payments` (update), `customers.debt` (`increment(-diffAmount)`), `debts` (`type: 'payment'`, `amount: diffAmount`) | `diffAmount = newAmount - oldAmount` (có thể âm!) | `paymentId`, `customerId`, `ownerId` | Bỏ qua `guest_` | **LỖI P0:** (a) Nếu đổi khách, chỉ áp `diffAmount` cho khách mới, **không hoàn nợ khách cũ và không trừ đủ tiền mới cho khách mới**; (b) `diffAmount < 0` vẫn ghi `type: 'payment'` với số âm. | **Đã xác minh bằng mã** |
| 7 | Xóa phiếu thu | `src/hooks/useDebtPayments.ts` (`handleDeletePayment`) + `server/routes/data-api.js` | Client: `batch.delete(payments)`, `customers.debt` (`increment(+amount)`). Server: `cascadeDebtCleanup` + `recalcCustomerDebt` | Tăng nợ trở lại `+amount` | `paymentId`, `customerId`, `ownerId` | Bỏ qua `guest_` | **LỖI P0:** (a) Client không xóa/đảo `debts` nếu chạy offline/không qua `/_batch` cascade; (b) Trên `/_batch`, server `recalcCustomerDebt` đã tính lại `debt`, sau đó `batch.update(customers, { debt: increment(+amount) })` **cộng nợ thêm 1 lần nữa (double-count)**! | **Đã xác minh bằng mã** |
| 8 | Cron đồng bộ công nợ | `server/routes/cron-debt-sync.js` | Đọc `customers`, `orders` (`Đơn chốt`), `payments`; ghi đè `customers` (`debt`, `totalDebt`, `totalOrdersAmount`, `totalPaymentsAmount`) | `debt = totalOrder - totalPaid` | `customerId` | `orders.status === 'Đơn chốt'` | **LỖI P1:** Ghi đè trực tiếp không qua ledger `debts`, không lọc `ownerId`, không có dry-run/audit/idempotency, không tách credit âm (ứng trước). | **Đã xác minh bằng mã** |

---

### 1.3. Quy ước dữ liệu & Các điểm cần xác nhận nghiệp vụ

1. **Quy ước Movement Tồn kho đề xuất chuẩn hóa:**
   - Mọi biến động tồn kho lưu `qty > 0` (số dương).
   - Phân nhóm chiều biến động:
     - **Chiều TĂNG (+):** `init` (tồn đầu/import mới), `import` (nhập hàng PO / nhập tay), `return` / `order_cancel` (hoàn kho từ đơn hủy/sửa), `audit` với `diffType === 'increase'`. (Tương thích ngược đọc cả `type === 'in'`).
     - **Chiều GIẢM (-):** `out` (xuất đơn bán `Đơn chốt`), `export` (xuất tay / điều chỉnh giảm PO), `audit` với `diffType === 'decrease'`.
   - Khóa tham chiếu bắt buộc: `ownerId`, `productId`, `type`, `qty > 0`, `direction: 'in' | 'out'`, `referenceType` (`order` | `purchase_order` | `manual` | `product_edit` | `excel_import`), `referenceId` (`orderId` / `poId` / ...), `originProductId` (nếu xuất FIFO/linked), `idempotencyKey`.
2. **Quy ước Nguồn chuẩn Công nợ & Bút toán Ledger (`debts`):**
   - **Nguồn chuẩn số dư khách hàng:** `Tổng giá trị đơn trạng thái 'Đơn chốt' - Tổng phiếu thu 'payments' còn hiệu lực` (khớp giữa `useDebtCalculations.ts`, `debtUtils.ts`, và `recalcCustomerDebt` trên server).
   - **Phân biệt chứng từ thu và bút toán điều chỉnh trên `debts`:**
     - `payment`: Chỉ dùng cho phiếu thu tiền thật từ `payments` (`amount > 0`).
     - `payment_reversal` / `adjustment`: Dùng khi sửa/hủy phiếu thu hoặc điều chỉnh đơn hàng (giảm giá trị đơn, đổi khách, xóa đơn) — **không** gắn nhãn `payment`.
     - `debt_increase`: Tăng nợ từ đơn chốt hoặc tăng giá trị đơn.
     - `order_cancel`: Hủy/xóa đơn chốt (giảm nợ khách hàng).
   - `totalPaymentsAmount`: Là **tổng tiền đã thu ròng từ các phiếu thu `payments` còn hiệu lực** (không cộng gộp bút toán hủy đơn/điều chỉnh đơn).
3. **Các điểm đánh dấu "Cần chủ dự án xác nhận quy tắc nghiệp vụ":**
   - **Chính sách ứng trước / dư có khách hàng (`debt < 0`):** Hiện giữ nguyên giá trị âm (`totalOrders - totalPayments < 0`) thể hiện khách ứng trước; chưa tự động ép về 0 hay tự sinh phiếu chi/cấn trừ đặc biệt nếu chưa có xác nhận kế toán của chủ dự án.
   - **Khách vãng lai:** Xác nhận có gộp theo `SĐT + Tên` hay tách theo từng `orderId` khi không có `customerId` đăng ký. Hiện tại công cụ đối chiếu sẽ tách theo khóa an toàn (ưu tiên `customerId` -> `guest_<phone>` -> `guest_order_<orderId>`), không gộp chỉ theo tên trùng.
   - **Trạng thái đơn hàng:** Xác nhận chỉ duy nhất `'Đơn chốt'` mới tính vào công nợ và tiêu thụ tồn kho (không tính `'Đơn nháp'`, `'Chờ duyệt'`, `'Đã hủy'`).

---

---

## Giai đoạn 2 — Công cụ đối chiếu chỉ đọc (Fixture / Export)

### Tệp đã tạo
- [types.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/reconciliation/types.ts)
- [inventoryReconcile.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/reconciliation/inventoryReconcile.ts)
- [debtReconcile.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/reconciliation/debtReconcile.ts)
- [migrationCompare.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/reconciliation/migrationCompare.ts)
- [reportFormatters.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/reconciliation/reportFormatters.ts)
- [reconcile-report.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/scripts/reconcile-report.ts)
- [reconciliation.test.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/reconciliation/__tests__/reconciliation.test.ts)

### Khả năng đối chiếu
1. **Tồn kho:** So sánh `products.stock` với tổng hợp movement (`init + import + return/order_cancel + audit(increase) - out(Đơn chốt) - export/po_cancel - audit(decrease)`), phát hiện trùng movement theo `(referenceType, referenceId, productId, type)`, thiếu/thừa movement của đơn chốt, `productId` không tồn tại/đã xóa, số lượng âm, movement mồ côi. Tách riêng từng `productId` và nhóm SKU có kiểm tra xung đột đơn vị tính; đánh dấu `insufficient_evidence` khi thiếu lịch sử đầu kỳ.
2. **Công nợ 3 lớp:** Đối chiếu `(A) Đơn chốt - Phiếu thu hiệu lực`, `(B) Tổng có dấu ledger debts`, `(C) customers.debt / totalDebt`. Tách khách vãng lai theo khóa an toàn (`guest_phone:<phone>` hoặc `guest_order:<id>`), không gộp theo tên trùng. Chốt định nghĩa `totalPaymentsAmount` là tổng thu ròng từ phiếu thu hợp lệ.
3. **Migration Nguồn/Đích:** Tạo manifest có `rowCount`, `uniqueIdCount`, `duplicateIds`, `totalQty`, `totalAmount`, `sha256` chuẩn hóa; hỗ trợ `crosswalk`; phát hiện thiếu/dư/trùng ID/khác payload/nghi vấn trùng nghiệp vụ.

---

## Giai đoạn 3 — Sửa đường ghi & Kiểm soát Reconcile

### Tệp đã tạo / sửa
- [inventoryMovementService.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/inventoryMovementService.ts) (Mới): Chuẩn hóa phân loại movement, hàm tính thống kê nhập/xuất dùng chung, hàm atomic `writeBatch` cho phiếu kho thủ công và chỉnh sửa sản phẩm (`increment` thay vì ghi đè snapshot UI), và `resolveOrderRollbackTargets` theo movement gốc thực tế.
- [data-api.js](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/server/routes/data-api.js): Thêm hỗ trợ `idempotencyKey` trong transaction của `POST /_batch`; gom `affectedCustomerIds` và chạy `recalcCustomerDebt` ở **cuối** transaction (chống double-count khi xóa đơn/phiếu thu), đồng thời invalidate cache `debts`/`customers`.
- [cron-debt-sync.js](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/server/routes/cron-debt-sync.js): Chuyển mặc định sang chế độ **báo cáo preview chỉ đọc (`report_only`, `dryRun: true`)** kèm `previewHash`. Chế độ `apply: true` **đang bị khóa hoàn toàn (`403 APPLY_DISABLED`)** cho đến khi có xác thực session admin thực sự và xác minh `previewHash`.
- [OrderList.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/OrderList.tsx): `deleteOrder` hoàn kho theo `inventory_logs` thực tế (FIFO / SKU liên kết) với `type: 'order_cancel'`, không tự trừ đè `customers.debt` và không ghi fake `type: 'payment'` vào `debts`.
- [useOrderForm.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/hooks/useOrderForm.ts): Phân biệt bút toán giảm nợ / đổi khách khi sửa đơn là `type: 'adjustment'` (không gắn nhãn `payment`), chỉ hoàn kho log `type === 'out'` khi sửa đơn, lưu `originProductId` vào `inventory_logs`.
- [useDebtPayments.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/hooks/useDebtPayments.ts): Xử lý đúng khi sửa phiếu thu đổi khách (hoàn nợ khách cũ `payment_reversal` + áp đủ cho khách mới `payment`), giảm tiền ghi `payment_reversal` (không ghi `payment` số âm), cập nhật đồng bộ `debt`/`totalDebt`/`totalPaymentsAmount`, bỏ double-increment khi xóa phiếu thu.
- [PurchaseOrders.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/PurchaseOrders.tsx): Tạo/sửa PO dùng `increment` và ghi `inventory_logs` **bên trong** `runTransaction`; `handleCancelPO` gom xóa PO + hoàn kho + ghi `inventory_logs` (`po_cancel`) + xóa `supplier_debts` + giảm `suppliers.totalDebt` vào **1 `writeBatch` atomic** (không xóa PO trước rồi rollback nền).
- [InventoryActionModal.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/components/inventory/InventoryActionModal.tsx), [InventoryPage.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/InventoryPage.tsx), [ProductList.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/ProductList.tsx): Dùng chung `inventoryMovementService` (atomic + không ghi đè tồn từ snapshot UI).
- [BulkImport.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/components/shared/BulkImport.tsx): Ghi `inventory_logs` (`init` / `audit`) cùng `writeBatch` khi import Excel sản phẩm.
- Tests hồi quy mới: [batchAndCron.test.js](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/server/routes/batchAndCron.test.js), [inventoryDebtRegression.test.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/__tests__/inventoryDebtRegression.test.ts).

---

## Giai đoạn 4 — Kiểm tra & Việc còn lại

### Phân biệt thay đổi sẵn có vs thay đổi trong lượt này
- **Thay đổi chưa commit sẵn có từ trước phiên (giữ nguyên, không reset/checkout):**
  - `scripts/DunvexApp.swift`, `scripts/deploy_web.sh`, `scripts/release_apps.sh`, `server.js`, `server/releases/mac.json`, `server/releases/web.json`, `server/routes/bank-transactions.js`, `server/routes/order-webhook.js`, `server/routes/telegram-notify.js`, `server/telegram-helper.js`, `src/App.tsx`, `src/components/admin/NexusConfigTab.tsx`, `src/hooks/useOwner.ts`, `src/services/licenseService.ts`, `src/services/sqliteSession.ts`, `src/utils/excelExport.ts`, `src/utils/__tests__/excelExport.test.ts`, `src/views/CustomerList.tsx`, `src/views/Debts.tsx`, `src/views/Trash.tsx`, `workflows/dunvex_master_all_in_one.json`, `HUONG_DAN_SUA_XUAT_EXCEL.md`, `WEB_PERFORMANCE_BOTTLENECKS.md`, `docs/WEB_INVENTORY_DEBT_EMERGENCY_AUDIT.md`.
- **Tệp có sẵn thay đổi từ trước và được chỉnh bổ sung trong lượt này (giữ nguyên phần cũ):**
  - `src/hooks/useDebtPayments.ts`, `src/services/fakeFirestore.ts`, `src/views/ProductList.tsx` (giới hạn: do cùng nằm trên working tree chưa commit nên `git diff` so với HEAD bao gồm cả phần sẵn có trước phiên).
- **Thay đổi chỉ thuộc lượt kiểm toán/khắc phục này:**
  - `src/services/apiClient.ts`, `src/services/actionIdempotency.ts`, `src/services/inventoryMovementService.ts`, `src/components/shared/PendingActionRecoveryBanner.tsx`, `src/reconciliation/*`, `scripts/reconcile-report.ts`, `server/routes/data-api.js`, `server/routes/cron-debt-sync.js`, `src/views/QuickOrder.tsx`, `src/views/OrderList.tsx`, `src/views/PurchaseOrders.tsx`, `src/views/InventoryPage.tsx`, `src/hooks/useOrderForm.ts`, `src/components/inventory/InventoryActionModal.tsx`, `src/components/shared/BulkImport.tsx`, `src/services/__tests__/batchAndCron.test.ts`, `src/services/__tests__/inventoryDebtRegression.test.ts`, `src/components/shared/__tests__/PendingActionRecoveryBanner.test.tsx`, `docs/WEB_INVENTORY_DEBT_REMEDIATION_LOG.md`.

### Khắc phục 6 Blocker bổ sung (Lượt 2)
1. **Idempotency end-to-end (Web -> Server):** `apiClient.batchWrite`, `fakeFirestore.writeBatch`/`runTransaction` truyền `idempotencyKey` ổn định cho cùng thao tác (giữ nguyên khi retry); server `POST /_batch` lưu `payloadHash` theo `ownerId`, deduplicate khi trùng key + payload và trả `409 IDEMPOTENCY_CONFLICT` nếu tái sử dụng key với payload khác.
2. **Kiểm tra tồn bán hàng phía server:** `useOrderForm.ts` gửi `precondition: { minStock }` trong transaction khi `!del.isMissing` (giữ nguyên chính sách cho phép đặt hàng thiếu `isMissing: true` hiện có trên Web); server `POST /_batch` kiểm tra và rollback toàn bộ transaction với `409 INSUFFICIENT_STOCK` nếu không đủ tồn.
3. **Phát hiện movement trùng & Thùng rác:** `inventoryReconcile.ts` dùng khóa ổn định (`referenceLineId` / `idempotencyKey` / `id`), dữ liệu lịch sử thiếu khóa chỉ gắn `suspected_duplicate_movement` (không kết luận trùng khi 1 đơn có nhiều dòng cùng `productId`), kiểm tra `unit`, và loại trừ đơn trong `trash`/`deletedAt` khỏi `orphan_movement`.
4. **Kiểm tra ledger phiếu thu:** `debtReconcile.ts` tổng hợp hiệu ứng ròng theo `(paymentId, customerId)` nên hỗ trợ sửa tiền nhiều lần và đổi khách (`payment_reversal` khách cũ + `payment` khách mới) không bị báo `EXTRA_PAYMENT_LEDGER`; khách vãng lai thiếu khóa ổn định gắn `INSUFFICIENT_GUEST_KEY`.
5. **Cron công nợ:** `server/routes/cron-debt-sync.js` giữ mặc định chỉ đọc kèm `previewHash`, khóa `apply: true` (`403 APPLY_DISABLED`), không chấp nhận chuỗi `approvedBy` trong request body làm xác thực.
6. **Chỉnh tồn kiểm kê:** `commitProductUpdateWithAudit` gửi `precondition: { expectedStock, expectedUpdatedAt }`; server `POST /_batch` trả `409 STOCK_CONFLICT` nếu tồn đã thay đổi từ lúc mở form.

### Rà soát phạm vi nền tảng (Web vs Android / macOS / Windows)
- [fakeFirestore.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/fakeFirestore.ts): Các tham số mới (`writeBatch(db, { idempotencyKey })`, `runTransaction(db, fn, { idempotencyKey })`, `update(ref, data, { precondition })`) đều là tùy chọn (optional). Khi `isNativeApp() === true`, luồng SQLite cục bộ (`localDb.saveDoc` / `localDb.removeDoc`) và `syncEngine` vẫn giữ nguyên hành vi cũ, không bị phá vỡ; các tham số này chỉ được gửi qua `api.batchWrite` khi online.
- [useOrderForm.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/hooks/useOrderForm.ts) và [actionIdempotency.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/actionIdempotency.ts): `actionIdempotency` chỉ dùng `sessionStorage` khi `!isNativeApp() && typeof window !== 'undefined'`, còn trên Native App fallback về `Map` trong RAM và không đưa logic offline/P2P vào Web.

### Tích hợp Recovery UI & Đối chiếu số liệu thật (Lượt 3–4)
- **Giao diện khôi phục Web-only (`!isNativeApp()`):** [PendingActionRecoveryBanner.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/components/shared/PendingActionRecoveryBanner.tsx) được gắn vào toàn bộ 6 màn hình nghiệp vụ:
  - Tạo/sửa đơn bán: [QuickOrder.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/QuickOrder.tsx) (`order_create`, `order_edit:`)
  - Xóa/hủy đơn bán: [OrderList.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/OrderList.tsx) (`order_delete:`, `order_create`, `order_edit:`)
  - Tạo/sửa/xóa phiếu thu: [Debts.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/Debts.tsx) (`payment_create`, `payment_edit:`, `payment_delete:`)
  - Tạo/sửa/hủy PO: [PurchaseOrders.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/PurchaseOrders.tsx) (`po_create`, `po_edit:`, `po_cancel:`)
  - Phiếu kho & chỉnh tồn: [InventoryPage.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/InventoryPage.tsx) và [ProductList.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/ProductList.tsx) (`manual_inventory`, `product_edit:`)
- **Cơ chế khôi phục an toàn (vòng đời `prepared` vs `submitted_or_unknown`, không replay âm thầm, không xóa mù):**
  1. [actionIdempotency.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/actionIdempotency.ts) phân biệt `submissionState`: `'prepared'` (mới tạo cục bộ, chắc chắn chưa gửi request) và `'submitted_or_unknown'` (được ghi bền vững vào `sessionStorage` kèm read-back verify ngay trước khi [fakeFirestore.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/fakeFirestore.ts) gọi `api.batchWrite`). Nếu `sessionStorage` bị chặn hoặc lỗi quota, hệ thống **fail closed** (ném `PendingPersistenceError`, rollback `ramStore` và tuyệt đối không gửi `POST /_batch`). Mọi batch ghi kho/công nợ/đơn hàng (bao gồm cả [BulkImport.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/components/shared/BulkImport.tsx)) đều truyền `idempotencyKey` và `pendingScope`.
  2. Với `'submitted_or_unknown'`: **tuyệt đối không cho phép xóa/hủy pending chỉ vì `GET /_batch/idempotency/:actionId` trả `not_found`** (vì `POST` cũ có thể vẫn đang in-flight và commit sau đó). Nếu có snapshot `operations`, chỉ cho phép gửi lại cùng `actionId` để server `idempotency_keys` bảo vệ; nếu thiếu `operations`, giữ nguyên pending và yêu cầu đối chiếu thủ công. Chỉ `'prepared'` (chưa từng gửi) mới cho phép **"Hủy bản nháp chưa gửi"** sau xác nhận.
  3. Nếu server trả `committed` + `payloadHash` khớp: tự xóa pending, gọi `onRecovered` để làm mới dữ liệu màn hình, thông báo đã lưu. Nếu `committed` nhưng thiếu `operations`: xóa pending, **vẫn gọi `onRecovered` để làm mới dữ liệu** và cảnh báo người dùng đối chiếu. Nếu `payloadHash` lệch: giữ pending và báo `IDEMPOTENCY_CONFLICT`.
- **CLI đối chiếu chỉ đọc:** [reconcile-report.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/scripts/reconcile-report.ts) hỗ trợ lọc `--owner`, `--branch`, `--warehouse` và xuất CSV/JSON/Markdown kèm công thức & ID bản ghi nguồn.
- **Khóa ghi đè công nợ toàn hệ thống tại [AdminSettings.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/AdminSettings.tsx):** Chuyển `handleMigrateDebt` sang dùng [adminDebtPreview.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/adminDebtPreview.ts) (`buildAdminDebtPreview`, `readOnly: true`, `applyLocked: true`), đối chiếu 3 lớp (`orders - payments`, sổ `debts`, `customers.debt`), loại bỏ đơn đã xóa (`deletedAt`) và đơn trong `trash`, giữ nguyên số dư ứng trước (`< 0`), tách khách vãng lai, và hiển thị bảng preview chỉ đọc thay vì ghi đè `customers.debt`.
- **Idempotency, Import Run (`importRunId`) & Khóa nguyên tử đa tab cho [BulkImport.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/components/shared/BulkImport.tsx):**
  - **Cơ chế đảm bảo tính nguyên tử ([bulkImportHelper.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/bulkImportHelper.ts)):** Sử dụng **Web Locks API (`navigator.locks.request`, mode `'exclusive'`)** làm khóa loại trừ nguyên tử cấp trình duyệt (không dựa vào `localStorage` read-set-readback):
    1. **Khóa cấp run (`dunvex_bulk_run_lock:${type}:${ownerId}`):** Bọc toàn bộ đọc/kiểm tra `canStartNewImportRun`/ghi `BulkImportRunRecord` trong `startOrResumeImportRunAtomic`, `clearBulkImportRunAtomic`, và `updateBulkImportRunChunkStatusAtomic` (tránh race tạo 2 `runId` khác nhau và tránh ghi đè trạng thái chunk khác khi cập nhật song song).
    2. **Khóa thực thi chunk (`dunvex_bulk_chunk_exec:${type}:${ownerId}:${chunkIndex}` — không gắn `runId`):** `withBulkChunkExecutionLock` giữ exclusive lock xuyên suốt quá trình dựng `operations` + `POST /_batch` + `finalizeBulkImportChunk`, kèm heartbeat gia hạn lease `localStorage` mỗi 15 giây (TTL 60s) để request lâu >60s không bị tab khác giành quyền, và hai run khác nhau cùng owner không thể né khóa.
    3. **Giới hạn trình duyệt & Fail-closed:** Yêu cầu trình duyệt hỗ trợ `navigator.locks.request` (Chrome/Edge/Firefox/Safari 15.4+) và `localStorage` khả dụng; nếu thiếu hoặc bị chặn, hệ thống **fail-closed** ném `PendingPersistenceError` trước khi gửi bất kỳ `batchWrite` nào. Khi một tab crash/đóng giữa chừng, trình duyệt tự giải phóng Web Lock nhưng `localStorage` vẫn giữ nguyên `runId`, `chunkActionIds` và `PendingActionRecord` (`submitted_or_unknown`, `operations`, `generatedIds`) nên tab khác chỉ có thể kiểm tra/khôi phục bằng đúng `runId`/`actionId` cũ.
  - [actionIdempotency.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/actionIdempotency.ts) lưu pending action `bulk_import_*` trong `localStorage` dùng chung giữa các tab, đồng bộ sự kiện `storage`, và [BulkImport.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/components/shared/BulkImport.tsx) gắn [PendingActionRecoveryBanner.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/components/shared/PendingActionRecoveryBanner.tsx) cô lập theo `ownerId`.
- **Bảng kiểm tra toàn bộ callsite `writeBatch` / `runTransaction` trong `src/`:**
  - **Nhóm tài chính / tồn kho (đã có `idempotencyKey` + `pendingScope`):**
    - [useOrderForm.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/hooks/useOrderForm.ts) (2 `runTransaction`: tạo/sửa đơn bán, kèm `minStock`)
    - [OrderList.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/OrderList.tsx) (`deleteOrder` `writeBatch`)
    - [useDebtPayments.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/hooks/useDebtPayments.ts) (2 `writeBatch`: lưu/sửa phiếu thu, xóa phiếu thu)
    - [PurchaseOrders.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/PurchaseOrders.tsx) (2 `runTransaction` + 1 `writeBatch`: tạo/sửa/hủy PO)
    - [inventoryMovementService.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/inventoryMovementService.ts) (2 `writeBatch`: phiếu kho thủ công & chỉnh tồn trên sản phẩm, kèm `expectedStock`)
    - [BulkImport.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/components/shared/BulkImport.tsx) (`writeBatch` theo chunk với content signature & skip chunk đã commit)
    - [AdminSettings.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/AdminSettings.tsx) (`handleMigrateDebt` đã khóa apply, không còn `writeBatch`)
  - **Nhóm quản trị / phục hồi / trạng thái phụ (chủ đích không gắn `PendingActionRecoveryBanner`):**
    - [ProductList.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/ProductList.tsx), [InventoryPage.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/InventoryPage.tsx), [CustomerList.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/CustomerList.tsx) (`handleBulkDelete` soft-delete hàng loạt — `batch.delete` có tính idempotent tự nhiên, chưa gắn `idempotencyKey` riêng cho `audit_logs`)
    - [Backup.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/views/Backup.tsx) (khôi phục backup toàn bộ dữ liệu — thao tác quản trị ngoài luồng bán/kho thường ngày)
    - [useDebtFilters.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/hooks/useDebtFilters.ts) (`markAllAsRead` trên `notifications` — cờ UI phụ, idempotent tự nhiên)
    - [transactionService.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/transactionService.ts) (`deletePurchaseOrderSafe` — helper cũ không có caller nào trong `src/`)

### Phạm vi kiểm thử & Bằng chứng thực tế
- **Kiểm tra endpoint trực tiếp + Client/API thật:** [batchAndCron.test.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/__tests__/batchAndCron.test.ts) (13 tests: gồm cô lập tenant `verifiedOwnerId`, rollback `idempotency_keys`, race in-flight POST + GET `not_found`, và **fail-closed khi `sessionStorage` bị chặn / lỗi quota: `api.batchWrite` không được gọi, `ramStore` rollback sạch, Native không bị chặn**). **Giới hạn:** dùng in-memory transactional store mô phỏng `server/db.js` (do `better-sqlite3` cục bộ biên dịch cho `NODE_MODULE_VERSION 131` còn Node hiện tại là `127`); **chưa kiểm tra trên SQLite production vì chưa có bản export dữ liệu thật**.
- **Kiểm tra UI Recovery (jsdom + Testing Library):** [PendingActionRecoveryBanner.test.tsx](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/components/shared/__tests__/PendingActionRecoveryBanner.test.tsx) (7 tests: chặn bỏ qua trước khi kiểm tra + chặn tạo action mới khác payload + đã commit sau timeout; chưa commit cần xác nhận + chống double-click; mất mạng giữ pending và không cho hủy; `not_found` + thiếu operations yêu cầu xác nhận hủy; `IDEMPOTENCY_CONFLICT` giữ pending và không cho hủy; thiếu operations nhưng `committed` vẫn gọi `onRecovered` làm mới dữ liệu).
- **Kiểm tra Admin Debt Preview & BulkImport (jsdom):** [adminDebtAndBulkImport.test.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/__tests__/adminDebtAndBulkImport.test.ts) (15 tests: `readOnly`/`applyLocked`, loại đơn đã xóa & trong `trash`, `payment` + `payment_reversal`, ứng trước `< 0`, khách vãng lai, phát hiện lệch số dư; retry cùng `runId`, chạy lại bằng `runId` mới, khóa tạo run mới khi còn `submitted_or_unknown`, multi-chunk commit một phần, giữ mapping đích; **6 test interleaving có barrier với mô phỏng Web Locks API**: Tab A & B cùng qua barrier -> nhận cùng 1 `runId`; 2 tab đồng thời import cùng file -> chỉ tạo 1 sản phẩm; 2 `runId` khác nhau cùng owner không thể né khóa chunk; request >60s gia hạn heartbeat giữ nguyên khóa; tab A crash -> tab B chỉ khôi phục được bằng đúng `runId`/`actionId`/`operations` cũ; `updateBulkImportRunChunkStatusAtomic` song song không ghi đè nhau và thiếu Web Locks thì fail-closed; và **test guard `canStartNewImportRun()`** chặn tạo run mới/`forceNewRun` khi còn chunk `pending` chưa có `actionId` hoặc chunk 0 `committed` + chunk 1 `pending` chưa có `actionId`).
- **Kiểm tra đối chiếu chỉ đọc (fixture):** [reconciliation.test.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/reconciliation/__tests__/reconciliation.test.ts) (10 tests).
- **Kiểm tra service tồn kho & công nợ:** [inventoryDebtRegression.test.ts](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/src/services/__tests__/inventoryDebtRegression.test.ts) (5 tests).

### Kết quả kiểm tra sau chỉnh sửa cuối
- `npx tsc --noEmit`: **0 lỗi**.
- `npm test` (`vitest run`): **31/31 test files pass, 245/245 tests pass**.
- `npm run build` (`vite build`): **thành công** (8.99s; không deploy, không backup, không chạm SQLite production VPS).

### Việc còn lại (cần chủ dự án thực hiện / xác nhận)
1. Xuất snapshot JSON dữ liệu production và chạy `npx tsx scripts/reconcile-report.ts --input <export.json> [--owner <ownerId>]` để có số liệu lệch thực tế (hiện chưa có export thật nên chưa thể xác minh số dư tồn/công nợ live trên production).
2. Xác nhận chính thức quy tắc kế toán cho: (a) khoản ứng trước / số dư âm (`debt < 0`), (b) quy tắc tách/gộp khách vãng lai không có `customerId`, (c) phạm vi trạng thái `'Đơn chốt'`.
3. Triển khai staging độc lập khi có hạ tầng staging riêng (hiện `scripts/deploy_web.sh` trỏ trực tiếp tới production `34.133.127.214` / `/home/zomby/dunvex_app`, nên chưa chạy deploy để giữ nguyên tắc không chạm production).

---

## Pha 5 — Kiểm chứng thực tế bằng Trình duyệt thật, HTTP thật & SQLite thật (CHỜ REVIEW)
- **Trạng thái:** **CHỜ REVIEW**
- **Môi trường kiểm thử cách ly:**
  - Node runtime `v22.16.0` (ABI `127`), đã `npm rebuild better-sqlite3` khắc phục lỗi `NODE_MODULE_VERSION 131 vs 127`.
  - Express server thật (`server.js` + `dist/`) chạy tại `http://localhost:5199` với SQLite thật tách biệt (`NODE_ENV=test`, `DUNVEX_DB_PATH=/tmp/dunvex_multitab_test_*.db`) và trình duyệt Google Chrome thật qua Playwright. Lưu ý: test trên `localhost` (không dùng `127.0.0.1` vì `src/utils/platform.ts` coi `127.0.0.1` là `isNativeApp()`).
- **Kết quả kiểm thử thật (5/5 kịch bản PASS):**
  1. **Scenario 1 (`POST /_batch` + idempotency + SQLite thật):** Gửi batch tạo sản phẩm + đơn chốt + phiếu thu (`idempotencyKey`), replay lại cùng key trả `{ success: true, deduplicated: true }`, `GET /_batch/idempotency/:actionId` trả `committed`; SQLite giữ nguyên `stock = 98`, `totalDebt = 200000`, có bản ghi `idempotency_keys`.
  2. **Scenario 2 (2 tab cùng BrowserContext, cùng owner, nhập đồng thời file `.xlsx` 510 dòng / 2 chunk):** Cùng `runId` (`run_f11d3a2f-480`), chỉ 1 tab thực thi `POST /_batch` cho 2 chunk (`tab1Calls: 2, tab2Calls: 0`), `chunkStatuses = { "0": "committed", "1": "committed" }` không ghi đè nhau; SQLite lưu đúng `510` sản phẩm, tổng tồn `5100`, `510` `inventory_logs`.
  3. **Scenario 3a & 3b (Request > 60 giây & đóng tab giữa chừng):**
     - **3a (Server đã commit sau 63.255s nhưng response bị hủy & đóng Tab 1):** Lease `dunvex_bulk_import_lease` vẫn duy trì trong lúc request >60s; Tab 2 mở lại thấy banner khôi phục (`s3a_recovery_banner.png`), bấm kiểm tra/tiếp tục xác nhận chunk 0 đã `committed` trên server và chạy tiếp chunk 1; SQLite có đúng `510` sản phẩm, tổng tồn `5100`, không trùng.
     - **3b (Server chưa commit & đóng Tab 1):** Tab 2 khôi phục từ `runId`, `actionId`, `operations` (`1000` ops) và `generatedIds` đã lưu, gửi lại đúng `actionId` cũ và hoàn tất cả 2 chunk; SQLite có đúng `510` sản phẩm, không trùng.
  4. **Scenario 4 (2 hồ sơ trình duyệt độc lập):**
     - Cùng `actionId` + cùng payload đồng thời: cả 2 nhận HTTP 200, 1 lần thực thi + 1 lần `deduplicated: true`.
     - Cùng `actionId` + khác payload: bị server từ chối `409 IDEMPOTENCY_CONFLICT`.
     - 2 lần nhập độc lập khác `actionId` trên cùng file 5 SKU: theo quy tắc nhập lại hiện hành của `BulkImport.tsx`, hệ thống khớp SKU/Danh mục để cập nhật tại chỗ (không tạo trùng bản ghi, giữ `5` sản phẩm, tổng tồn `50`).
  5. **Scenario 5 (Thiếu Web Locks / Storage bị chặn / QuotaExceededError):**
     - Thiếu `navigator.locks`, `SecurityError`, và `QuotaExceededError` đều fail-closed với thông báo rõ ràng trên UI (`s5a_no_weblocks.png`, `s5c_quota_blocked.png`), `0` request `POST /_batch` được gửi; sau khi khôi phục `localStorage`, bấm tiếp tục gửi thành công 1 batch.
- **Kiểm tra sau chỉnh sửa cuối:**
  - `npx tsc --noEmit`: **0 lỗi**.
  - `npm test` (`vitest run`): **31/31 test files pass, 245/245 tests pass**.
  - `npm run build` (`vite build`): **thành công** (12.74s).
- **CHƯA KIỂM:**
  - Chưa đối chiếu với snapshot dữ liệu SQLite production thật và chưa deploy lên server staging riêng (vì `scripts/deploy_web.sh` hiện trỏ tới VPS production).

---

## Release Gate Report (Chưa deploy — 18/11/2026)

### 1. Phân loại toàn bộ `git status` & diff hiện tại (`codex/web-stability-fixes` @ `82533cf`)
Tổng trạng thái làm việc: **35 file modified + 14 mục untracked** (không reset, không checkout, không commit, không deploy).

1. **Thay đổi có sẵn trước đợt sửa tồn kho/công nợ (giữ nguyên):**
   - *Hoàn toàn có sẵn, không sửa trong đợt remediation:* `scripts/DunvexApp.swift`, `scripts/deploy_web.sh`, `scripts/release_apps.sh`, `server.js`, `server/releases/mac.json`, `server/releases/web.json`, `server/routes/bank-transactions.js`, `server/routes/order-webhook.js`, `server/routes/telegram-notify.js`, `server/telegram-helper.js`, `src/App.tsx`, `src/components/admin/NexusConfigTab.tsx`, `src/hooks/useOwner.ts`, `src/services/licenseService.ts`, `src/services/sqliteSession.ts`, `src/utils/excelExport.ts`, `src/utils/__tests__/excelExport.test.ts`, `src/views/CustomerList.tsx`, `src/views/Trash.tsx`, `workflows/dunvex_master_all_in_one.json`, `HUONG_DAN_SUA_XUAT_EXCEL.md`, `WEB_PERFORMANCE_BOTTLENECKS.md`.
   - *Có sẵn từ trước VÀ có sửa bổ sung trong đợt remediation:* `src/hooks/useDebtPayments.ts`, `src/services/fakeFirestore.ts`, `src/views/Debts.tsx`, `src/views/ProductList.tsx`.

2. **Thay đổi thuộc phạm vi Remediation (Web App, API/Cron, Đối chiếu, Tests, Docs):**
   - *Server API / Cron:* `server/routes/data-api.js`, `server/routes/cron-debt-sync.js`.
   - *Client Services & Helpers:* `src/services/apiClient.ts`, `src/services/fakeFirestore.ts`, `src/services/inventoryMovementService.ts`, `src/services/actionIdempotency.ts`, `src/services/adminDebtPreview.ts`, `src/services/bulkImportHelper.ts`.
   - *Hooks, Components & Views:* `src/hooks/useOrderForm.ts`, `src/hooks/useDebtPayments.ts`, `src/components/inventory/InventoryActionModal.tsx`, `src/components/shared/BulkImport.tsx`, `src/components/shared/PendingActionRecoveryBanner.tsx`, `src/views/OrderList.tsx`, `src/views/PurchaseOrders.tsx`, `src/views/InventoryPage.tsx`, `src/views/ProductList.tsx`, `src/views/Debts.tsx`, `src/views/QuickOrder.tsx`, `src/views/AdminSettings.tsx`.
   - *Đối chiếu chỉ đọc & Tài liệu:* `src/reconciliation/*`, `scripts/reconcile-report.ts`, `docs/WEB_INVENTORY_DEBT_EMERGENCY_AUDIT.md`, `docs/WEB_INVENTORY_DEBT_REMEDIATION_LOG.md`.
   - *Bộ test remediation:* `src/services/__tests__/batchAndCron.test.ts`, `src/services/__tests__/inventoryDebtRegression.test.ts`, `src/services/__tests__/adminDebtAndBulkImport.test.ts`, `src/components/shared/__tests__/PendingActionRecoveryBanner.test.tsx`, `src/reconciliation/__tests__/reconciliation.test.ts`.

3. **Thay đổi ngoài phạm vi Web App hoặc file release/deploy:**
   - *Native / macOS App & Release metadata:* `scripts/DunvexApp.swift`, `scripts/release_apps.sh`, `server/releases/mac.json`.
   - *Script & metadata deploy Web:* `scripts/deploy_web.sh`, `server/releases/web.json`.
   - *Tích hợp ngoài luồng tồn kho/công nợ:* `server.js`, `server/routes/bank-transactions.js`, `server/routes/order-webhook.js`, `server/routes/telegram-notify.js`, `server/telegram-helper.js`, `workflows/dunvex_master_all_in_one.json`.

### 2. Xác minh guard `BulkImport` & kết quả kiểm tra
- Guard `canStartNewImportRun()` kiểm tra toàn bộ `chunkCount` (`0 .. totalChunks - 1`): chặn tạo run mới (kể cả `forceNewRun: true`) khi còn bất kỳ chunk nào chưa `committed` (bao gồm `pending` chưa có `actionId`, `error`, `conflict` hoặc pending action chưa giải quyết); cùng `fileSignature` tiếp tục đúng `runId`; chỉ cho phép tạo run mới khi tất cả chunk đã `committed`.
- Khóa Web Locks (`dunvex_bulk_run_lock`, `dunvex_bulk_chunk_exec` kèm heartbeat 15s) và `localStorage`/`sessionStorage` đều fail-closed (`PendingPersistenceError`) trước mọi `batchWrite`.
- **Kết quả chạy lại trực tiếp cho Release Gate:** `npx tsc --noEmit` (**0 lỗi**), `npm test` (**31/31 test files pass, 245/245 tests pass**), `npm run build` (**8.99s**).

### 3. Đối chiếu phạm vi bản phát hành
- **Nên đưa vào khi đóng gói bản sửa lỗi Web App:** toàn bộ nhóm *Remediation* ở mục 1.2 (sau khi tách hoặc xác nhận phần diff nền cũ trong `useDebtPayments.ts`, `fakeFirestore.ts`, `Debts.tsx`, `ProductList.tsx`).
- **Chưa nên đi kèm (hoặc cần tách PR/review riêng):** `scripts/DunvexApp.swift`, `scripts/release_apps.sh`, `server/releases/mac.json` (macOS native); `scripts/deploy_web.sh`, `server/releases/web.json` (chỉ cập nhật lúc release chính thức); `server.js`, `bank-transactions.js`, `order-webhook.js`, `telegram-notify.js`, `telegram-helper.js`, `workflows/dunvex_master_all_in_one.json`, `licenseService.ts`, `sqliteSession.ts`, `App.tsx`, `useOwner.ts`, `excelExport.ts`, `NexusConfigTab.tsx`, `CustomerList.tsx`, `Trash.tsx`.
- **Xác nhận an toàn:** Chưa chạy bất kỳ lệnh deploy nào, chưa bật cron apply (`apply: true` vẫn trả `403 APPLY_DISABLED`), và không thao tác/sửa file SQLite production trên VPS.

### 4. Production Readiness & Hướng dẫn đối chiếu chỉ đọc
- **Code-level checks:** Đạt ở mức unit/integration test và build tĩnh (`tsc` 0 lỗi, 245/245 tests pass, `vite build` pass). **Giới hạn đã biết:** `batchAndCron.test.ts` chạy trên in-memory transactional store mô phỏng `server/db.js` (do `better-sqlite3` cục bộ biên dịch cho `NODE_MODULE_VERSION 131` vs Node `127`); test Web Locks đa tab dùng `createMockWebLocks` trong jsdom.
- **Dữ liệu lịch sử:** Số dư tồn kho và công nợ lịch sử trên production **chưa thể xác nhận** vì chưa có bản export dữ liệu thật từ VPS.
- **Hướng dẫn chạy đối chiếu chỉ đọc (không tự apply):**
  1. Xuất snapshot JSON read-only từ hệ thống (`customers`, `orders`, `payments`, `debts`, `products`, `inventory_logs`, `purchase_orders`, `trash`).
  2. Chạy CLI đối chiếu chỉ đọc trên bản export:
     `npx tsx scripts/reconcile-report.ts --input <duong_dan_export.json> [--owner <ownerId>] [--format md]`
  3. Hoặc gọi endpoint báo cáo chỉ đọc `GET /api/cron/debt-sync` (mặc định `report_only`, không ghi đè dữ liệu; `apply: true` đang bị khóa).

---

## Isolated Web Release Candidate (`/tmp/dunvex-web-rc` từ `HEAD 82533cf`)

### 1. Manifest Release Candidate (Cô lập 100% khỏi thay đổi ngoài phạm vi)
- **Thư mục worktree cô lập:** `/tmp/dunvex-web-rc` (detached `HEAD` tại `82533cf46271829bf5497ba8d2eefc69e4fdad14`, không làm thay đổi working tree gốc).
- **15 file modified được đưa vào candidate:**
  - Server API/Cron: `server/routes/data-api.js`, `server/routes/cron-debt-sync.js`.
  - Client Services: `src/services/apiClient.ts`, `src/services/fakeFirestore.ts` *(chỉ lấy hunk remediation)*.
  - Hooks & Components: `src/hooks/useOrderForm.ts`, `src/hooks/useDebtPayments.ts`, `src/components/inventory/InventoryActionModal.tsx`, `src/components/shared/BulkImport.tsx`.
  - Views: `src/views/OrderList.tsx`, `src/views/PurchaseOrders.tsx`, `src/views/InventoryPage.tsx`, `src/views/QuickOrder.tsx`, `src/views/AdminSettings.tsx`, `src/views/Debts.tsx` *(chỉ lấy hunk remediation)*, `src/views/ProductList.tsx` *(chỉ lấy hunk remediation)*.
- **File mới (untracked) được đưa vào candidate:**
  - `src/services/inventoryMovementService.ts`, `src/services/actionIdempotency.ts`, `src/services/adminDebtPreview.ts`, `src/services/bulkImportHelper.ts`, `src/components/shared/PendingActionRecoveryBanner.tsx`.
  - `src/reconciliation/` (`types.ts`, `inventoryReconcile.ts`, `debtReconcile.ts`, `migrationCompare.ts`, `reportFormatters.ts`, `__tests__/reconciliation.test.ts`).
  - `scripts/reconcile-report.ts` (đã có trong workspace).
  - Tests: `src/services/__tests__/batchAndCron.test.ts`, `src/services/__tests__/inventoryDebtRegression.test.ts`, `src/services/__tests__/adminDebtAndBulkImport.test.ts`, `src/components/shared/__tests__/PendingActionRecoveryBanner.test.tsx`.
  - Docs: `docs/WEB_INVENTORY_DEBT_EMERGENCY_AUDIT.md`, `docs/WEB_INVENTORY_DEBT_REMEDIATION_LOG.md`.
- **File bị loại trừ khỏi candidate (giữ nguyên ở working tree gốc):**
  - `scripts/DunvexApp.swift`, `scripts/release_apps.sh`, `server/releases/mac.json` (macOS/Native app).
  - `scripts/deploy_web.sh`, `server/releases/web.json` (script & metadata deploy).
  - `server.js`, `server/routes/bank-transactions.js`, `server/routes/order-webhook.js`, `server/routes/telegram-notify.js`, `server/telegram-helper.js`, `workflows/dunvex_master_all_in_one.json`.
  - `src/App.tsx`, `src/components/admin/NexusConfigTab.tsx`, `src/hooks/useOwner.ts`, `src/services/licenseService.ts`, `src/services/sqliteSession.ts`, `src/utils/excelExport.ts`, `src/utils/__tests__/excelExport.test.ts`, `src/views/CustomerList.tsx`, `src/views/Trash.tsx`, `HUONG_DAN_SUA_XUAT_EXCEL.md`, `WEB_PERFORMANCE_BOTTLENECKS.md`.

### 2. Bảng tách hunk cho 4 file trộn
| Tệp | Hunk / Dòng đưa vào Candidate | Lý do đưa vào | Phần loại trừ (giữ ở working tree gốc) |
|---|---|---|---|
| `src/views/Debts.tsx` | Hunk 1 (import `PendingActionRecoveryBanner`), Hunk 3 (`<PendingActionRecoveryBanner scopePrefixes={['payment_create', 'payment_edit:', 'payment_delete:']} />`) | Khôi phục phiếu thu pending sau reload | Hunk 2 & 4 (refactor `excelExport` `formatCustomerDebtSummaryRowsForExcel`) |
| `src/views/ProductList.tsx` | Hunk 1 (3 import remediation), Hunk 2 (`calculateProductInventoryStats`), Hunk 3 (`commitProductUpdateWithAudit` + `classifyBatchError`), Hunk 5 (`PendingActionRecoveryBanner`) | Chuẩn hóa thống kê & audit tồn kho + recovery | Hunk 1 (`excelExport` imports) & Hunk 4 (nút xuất Excel mới) |
| `src/services/fakeFirestore.ts` | Hunk 1 (`actionIdempotency` import), Hunk 8–10 (`runTransaction` `txOptions` + `precondition` + `savePendingBatchOperations`), Hunk 11–13 (`writeBatch` `batchOptions` + `precondition` + `savePendingBatchOperations`) | Gắn `idempotencyKey`, `pendingScope` và `precondition` vào `/_batch` | Hunk 1 (`getSessionToken`), Hunk 2–7 (`pendingCollectionLoads`, `fetchWithRetry`, `ensureCollectionInRAM`, `getDoc`), Hunk 14–15 (`cachedConverted`) |
| `src/hooks/useDebtPayments.ts` | Toàn bộ 5 hunk hiện có so với `HEAD 82533cf` | Đều là remediation (`beginOrReuseAction`, `payment_reversal`, đổi khách, bỏ double-count khi xóa) | Không có hunk nền ngoài phạm vi so với `82533cf` |

### 3. Kết quả kiểm tra trực tiếp trên Release Candidate (`/tmp/dunvex-web-rc`)
- `npx tsc --noEmit`: **0 lỗi**.
- `npm test` (`vitest run`): **31/31 test files pass, 244/244 tests pass** (chênh 1 test ở `excelExport.test.ts` so với working tree gốc vì RC chủ đích giữ nguyên `excelExport.test.ts` của `HEAD 82533cf` và loại trừ phần refactor Excel có sẵn; lưu ý `batchAndCron.test.ts` chạy trên in-memory transactional store mô phỏng `server/db.js`, chưa kiểm tra trên SQLite production thật).
- `npm run build` (`vite build`): **thành công** (10.21s).

### 4. Kiểm tra triển khai/rollback & Đánh giá sẵn sàng Staging
- **Rà soát [deploy_web.sh](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/scripts/deploy_web.sh):** Script hiện chạy `rm -rf dist` và ghi đè trực tiếp `server.js`/`server/` mà **chưa tạo bản sao lưu rollback** bản cũ trên VPS và **chưa kiểm tra tương thích phiên bản Node** (`better-sqlite3` cần đúng `NODE_MODULE_VERSION` của VPS). Khi đưa lên staging/production phải sao lưu `dist` + `server` bản đang chạy trước khi thay thế, và chạy kiểm thử staging trên đúng phiên bản Node của VPS.
- **Kết luận Candidate:**
  - **Có thể đưa lên Staging** để kiểm thử tích hợp với SQLite thật trên đúng phiên bản Node của VPS (không bật cron apply).
  - **Chưa sẵn sàng kết luận cho dữ liệu Production** (Blocker dữ liệu): chưa có bản export SQLite production thật nên chưa thể chạy đối chiếu chỉ đọc để xác nhận số dư tồn kho/công nợ lịch sử.

---

## Kiểm thử Staging & Bảo toàn Release Candidate (18/11/2026)

### 1. Bảo toàn Release Candidate & Khôi phục lâu dài
- **Worktree cô lập:** `/tmp/dunvex-web-rc` tại base commit `82533cf46271829bf5497ba8d2eefc69e4fdad14` (15 file modified, `1201+ / 622-`, và các file remediation mới; hoàn toàn không chứa thay đổi ngoài phạm vi).
- **Bản khôi phục lâu dài trong workspace:** [dunvex-web-remediation-82533cf.patch](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/docs/rc/dunvex-web-remediation-82533cf.patch) (410 KB, gồm cả file sửa và file mới). Có thể khôi phục nguyên vẹn candidate trên bất kỳ worktree sạch nào của `82533cf` bằng:
  `git worktree add --detach /tmp/dunvex-web-rc 82533cf && git -C /tmp/dunvex-web-rc apply /Volumes/DATA_SSD/Projects/Dunvex_Build-main/docs/rc/dunvex-web-remediation-82533cf.patch`
- **Working tree gốc:** Giữ nguyên vẹn 100% (49 mục ban đầu không bị reset/checkout/ghi đè, chỉ bổ sung `docs/rc/dunvex-web-remediation-82533cf.patch` và cập nhật nhật ký này).

### 2. Kiểm tra hạ tầng Staging, Runtime & Quy trình Rollback an toàn
- **Cấu hình Staging:** Dự án hiện **chưa có remote VPS staging tách biệt** (`scripts/deploy_web.sh` trỏ trực tiếp `VPS_IP=34.133.127.214`). Do đó **không chạy deploy lên VPS**; toàn bộ kiểm thử staging được thực hiện trên **staging cục bộ tách biệt** khởi chạy từ `/tmp/dunvex-web-rc`, tự tạo DB tạm bằng `fs.mkdtempSync` (`dunvex-staging-*` trong `os.tmpdir()`, lưu `DUNVEX_DB_PATH` nội bộ cho process test).
- **Phiên bản Runtime:**
  - `/usr/local/bin/node`: **v22.16.0** (`NODE_MODULE_VERSION 127`), `npm 10.9.2` — **tương thích và nạp thành công `better-sqlite3`**.
  - `/opt/homebrew/bin/node`: **v23.11.0** (`NODE_MODULE_VERSION 131`) — không tương thích binary `better-sqlite3` hiện có (`ERR_DLOPEN_FAILED`). Khi deploy VPS phải chạy đúng Node `NODE_MODULE_VERSION` khớp binary `better-sqlite3` trên VPS.
- **Quy trình Deploy & Rollback an toàn bắt buộc trước khi chạm VPS:**
  1. Không dùng [deploy_web.sh](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/scripts/deploy_web.sh) nguyên trạng vì script chạy `rm -rf dist` và ghi đè `server.js`/`server/` không sao lưu.
  2. Trên staging/VPS tách biệt: (a) sao lưu `tar -czf /tmp/dunvex-rollback-$(date +%Y%m%d%H%M).tar.gz dist server.js server server/releases/web.json` trước khi giải nén bản mới; (b) kiểm tra `node -e "require('better-sqlite3')"` và `/api/health`; (c) nếu lỗi, giải nén lại gói rollback và `pm2 reload dunvex-server`.

### 3. Kết quả kiểm thử tích hợp Staging trên SQLite thật (`scripts/staging-sqlite-integration.mjs`)
- **Script tái chạy trong RC (đã khóa an toàn `mkdtemp` + `Set` sở hữu):** `scripts/staging-sqlite-integration.mjs` tạo thư mục riêng bằng `fs.mkdtempSync` (`dunvex-staging-*`) bên trong `fs.realpathSync(os.tmpdir())` và đăng ký đường dẫn `realpath` vào `Set` `ownedStagingDirs` nội bộ của process; **cấm mọi `DUNVEX_DB_PATH` tùy ý**, từ chối mọi symlink và đường dẫn ngoài ranh giới `path.relative` (kể cả `/tmp/test.db` hoặc `/home/zomby/dunvex_app/data/dunvex.db`), và `cleanupOwnedStagingDir()` chỉ xóa khi đường dẫn nằm trong `ownedStagingDirs` của chính lần chạy đó (từ chối cả thư mục giả mang tên `dunvex-staging-*` chưa đăng ký).
- **Lệnh chạy & kết quả trên Node `v22.16.0` (ABI `127`):**
  - `cd /tmp/dunvex-web-rc && /usr/local/bin/node scripts/staging-sqlite-integration.mjs` → **`STAGING_SQLITE_INTEGRATION_PASS`** (`prod_stg_1_stock: 11`, `prod_bulk_stg_1_stock: 12`, `cust_stg_1_debt: 400000`, `cron_mode: 'report_only'`, `cron_apply_status: 403`, `[CLEANED]`).
  - Kiểm tra hồi quy đơn vị (`src/services/__tests__/stagingScriptSafety.test.ts`, 4 tests trên fixture tạm riêng): xác nhận từ chối `/tmp/test.db`, symlink trỏ ra ngoài, đường dẫn production, thư mục giả `dunvex-staging-unregistered-123` không nằm trong `ownedStagingDirs`, và `cleanupOwnedStagingDir()` chỉ xóa đúng `dunvex-staging-*` được tạo bởi `createOwnedStagingDbEnv()` mà giữ nguyên các file/thư mục anh em.
  - Tổng kiểm tra trên RC `/tmp/dunvex-web-rc`: `npx tsc --noEmit` (**0 lỗi**), `npm test` (**32/32 test files pass, 248/248 tests pass**), `npm run build` (**7.43s**).
- **Đối chiếu chỉ đọc trên export staging:** `npx tsx scripts/reconcile-report.ts --input <export.json> --owner owner_staging_1 --format md` → **Debt** `1/1 matched, discrepancyCount: 0, totalFlags: 0`; **Inventory** `totalProducts: 2, matchedCount: 1, discrepancyCount: 0, insufficientEvidenceCount: 1`.
- **Browser E2E & Checklist thủ công:** `package.json` **chưa cài Playwright/Cypress/Puppeteer** nên chưa chạy E2E trình duyệt tự động. Checklist kiểm thử thủ công bắt buộc khi nối trình duyệt vào staging cục bộ:
  1. Đăng nhập tài khoản Owner trên Web; mở DevTools kiểm tra không có `StoragePartitionManager` hay `P2PSyncBanner`.
  2. Tạo đơn bán `Đơn chốt` -> kiểm tra tồn giảm & `debts` tăng; bấm giữ/ngắt mạng giữa chừng -> reload kiểm tra `PendingActionRecoveryBanner` nhận diện `committed` hoặc replay cùng `actionId`.
  3. Tạo -> sửa -> hủy PO; tạo phiếu kho thủ công (`InventoryActionModal`); thu -> sửa (đổi tiền/đổi khách) -> xóa phiếu thu (`Debts.tsx`).
  4. Mở `BulkImport`, tải file 2 chunk, ngắt mạng ở chunk 1 -> bấm "Tiếp tục/khôi phục lần import đang chờ"; sau đó mở **tab thứ 2** cùng `ownerId`, xác nhận tab 2 thấy đúng `runId` đang chờ và bị chặn tạo run mới; chỉ sau khi hoàn tất mới bấm "Bắt đầu lần import mới" với cùng file.

### 4. Công cụ & Hướng dẫn xuất Snapshot SQLite VPS chỉ đọc (`scripts/export-reconciliation-snapshot.mjs`)
- **Mục đích & Cơ chế an toàn:** Đọc 10 bảng bắt buộc (`products`, `orders`, `payments`, `debts`, `customers`, `inventory_logs`, `purchase_orders`, `supplier_debts`, `suppliers`, `trash`) trong **một read transaction** với `readonly: true`, `fileMustExist: true` và `PRAGMA query_only = ON`. Tạo file đầu ra bằng cờ độc quyền **`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`** (`0600`) và ghi qua file descriptor vừa mở (tự `closeSync` + `unlinkSync` nếu ghi lỗi); từ chối mọi file đã tồn tại, symlink (kể cả symlink trỏ tới DB hoặc `-wal`), hardlink, và đường dẫn trùng DB/`-wal`/`-shm`. Tự động từ chối nếu thiếu bảng hoặc sai `ownerId` (0 bản ghi).
- **Ẩn/Loại bỏ thông tin nhạy cảm:** Loại bỏ hoàn toàn `password`, `token`, `apiKey`, `secret`, thông tin ngân hàng (`bankAccount`, `bankHolder`, `bankName`, ...), `email`, `address`, `cccd`, `proofImage`; riêng `phone`/`customerPhone` được pseudonymize trong phạm vi **một snapshot** bằng **HMAC-SHA256 với khóa ngẫu nhiên riêng cho từng lần export** (không ghi khóa HMAC vào export hay log) để `debtReconcile` vẫn ghép được khách vãng lai cùng SĐT trong một lần xuất.
- **Kiểm tra trên fixture SQLite cục bộ (`src/services/__tests__/exportReconciliationSnapshot.test.ts`, 3 tests):** Xác nhận SHA-256 của DB nguồn không đổi, đầy đủ ID/quan hệ cho `reconcileInventory` + `reconcileDebts`, quyền file mới là `0600`, hai lần export độc lập cho ra SĐT pseudonymized khác nhau, từ chối alias DB/`-wal`/`-shm`, symlink trỏ tới DB/`-wal`, hardlink, file đã tồn tại (giữ nguyên nội dung và permission cũ), và báo lỗi an toàn khi thiếu bảng hoặc sai `ownerId`.
- **Tổng kiểm tra trên RC `/tmp/dunvex-web-rc`:** `npx tsc --noEmit` (**0 lỗi**), `npm test` (**33/33 test files pass, 251/251 tests pass**), `npm run build` (**5.87s**).
- **Hướng dẫn chủ dự án tự xuất & đối chiếu (không tự chạy trên VPS):**
  1. Trên VPS (với Node khớp ABI `better-sqlite3`), chạy chỉ đọc:
     `node scripts/export-reconciliation-snapshot.mjs --db <duong_dan_dunvex_db> --out /tmp/dunvex-reconcile-export.json [--owner <ownerId>]`
  2. Tải về máy cá nhân bằng `scp -i <ssh_key> <user>@<vps_ip>:/tmp/dunvex-reconcile-export.json ~/dunvex-reconcile-export.json`, đặt quyền `chmod 600 ~/dunvex-reconcile-export.json` và xóa file tạm trên VPS (`rm -f /tmp/dunvex-reconcile-export.json`).
  3. Chạy đối chiếu chỉ đọc trên máy cá nhân:
     `npx tsx scripts/reconcile-report.ts --input ~/dunvex-reconcile-export.json [--owner <ownerId>] --format md`
  4. **Cảnh báo & Giới hạn:** File export vẫn chứa dữ liệu kinh doanh nhạy cảm (tên hàng, tồn kho, giá trị đơn, công nợ) — cần bảo vệ `0600` và xóa sau khi xem báo cáo. Chưa thể kết luận số dư tồn kho/công nợ lịch sử trên production là chính xác cho tới khi chủ dự án tự chạy xuất và đối chiếu bản export SQLite thật.

### 5. Bảng trạng thái Staging & Khôi phục RC
- **Kiểm thử cục bộ API + SQLite (`v22.16.0`):** **Đạt** (`STAGING_SQLITE_INTEGRATION_PASS`).
- **Browser E2E:** **Chưa chạy tự động (chưa có Playwright/Cypress); có checklist thủ công ở mục 3**.
- **VPS staging riêng:** **Chưa có** (`deploy_web.sh` trỏ trực tiếp `34.133.127.214`).
- **Production export reconciliation:** **Chưa có bản export SQLite VPS thật** (chưa thể kết luận số dư tồn kho/công nợ lịch sử production).
- **Đường dẫn patch cuối & cách khôi phục RC:** [dunvex-web-remediation-82533cf.patch](file:///Volumes/DATA_SSD/Projects/Dunvex_Build-main/docs/rc/dunvex-web-remediation-82533cf.patch) (tạo từ RC cuối cùng tại `/tmp/dunvex-web-rc`). Khôi phục bằng:
  `git worktree add --detach /tmp/dunvex-web-rc-restore 82533cf46271829bf5497ba8d2eefc69e4fdad14 && git -C /tmp/dunvex-web-rc-restore apply /Volumes/DATA_SSD/Projects/Dunvex_Build-main/docs/rc/dunvex-web-remediation-82533cf.patch`
