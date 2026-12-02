# Kiểm tra ID sản phẩm và báo cáo nhập–xuất–tồn

- Ngày: 02/12/2026 (Asia/Saigon).
- Phạm vi: mã nguồn hiện có trong Dunvex_Build-main, luồng tạo sản phẩm, bán hàng, đơn nhập hàng, nhập/xuất thủ công và màn hình tồn kho trong ảnh người dùng.
- HEAD tham chiếu: `d6d7eb7`. Cây làm việc có nhiều thay đổi chưa commit từ trước; kết luận áp dụng cho nội dung hiện có, không khẳng định đây là phiên bản đang chạy trên thiết bị/VPS.
- Trạng thái: hoàn tất kiểm tra mã nguồn và tái hiện bằng dữ liệu giả; chưa đối soát dữ liệu thật.
- Không sửa code nghiệp vụ, không deploy, không backup, không truy cập hoặc chỉnh SQLite production.

## 1. Trả lời trực tiếp

| Câu hỏi | Kết quả kiểm tra |
| --- | --- |
| Tạo sản phẩm có tự sinh ID? | Có. `addDoc()` sinh ID ngẫu nhiên 20 ký tự, gắn vào bản ghi và dùng cùng ID cho lưu local/API. ID độc lập với SKU. |
| Tồn kho có dựa theo ID? | Số dư lưu trong `products/{id}.stock`. Tuy nhiên bảng tồn kho gộp nhiều ID theo SKU đã chuẩn hóa. |
| Lên đơn có trừ kho theo ID? | Có tại bước ghi. Nhưng bước chọn nguồn kho ưu tiên `linkedProductId`, hoặc phân bổ FIFO sang các sản phẩm cùng SKU, rồi mới trừ từng ID thực tế. ID bị trừ có thể khác ID dòng đơn. |
| Nhập/xuất có dựa theo ID? | Phiếu thủ công và PO cập nhật `products/{productId}` và ghi `inventory_logs.productId`. Thống kê cũng khớp log bằng `productId`. |
| Báo cáo trong hình có đáng tin để đối soát? | Không đủ tin cậy: đã xác nhận lỗi cắt dữ liệu và lọc phiếu xuất. Chưa thể xác nhận đúng/sai từng số dư âm trong ảnh nếu chưa đối soát dữ liệu thật cùng phiên bản đang chạy. |

Các giá trị `DV-523`, `DV-868` là SKU; `N/A` ở vị trí này là SKU trống, không chứng minh sản phẩm thiếu ID.

## 2. Bằng chứng theo mã nguồn

### A. P1 — Hai cột nhập/xuất chỉ cộng 200 log mới nhất của toàn chủ cửa hàng

- `src/services/dataAccess.ts:420`: `inventoryService.listenByOwner`, mặc định `maxResults = 200`, sắp `createdAt desc`, áp `limit(maxResults)`.
- `src/views/InventoryPage.tsx:39`: dùng hook lấy log, không gọi tải lịch sử tiếp.
- `src/hooks/useInventoryLogs.ts:37`: đặt `hasMore` khi `data.length >= 500`, trong khi nguồn chỉ trả tối đa 200; nhánh tải tiếp bị vô hiệu trong cấu hình hiện tại.
- `src/services/fakeFirestore.ts:320`: `getDocs` chuyển limit vào truy vấn RAM; `src/services/ramStore.ts:295` cắt kết quả theo limit thật sự.
- `src/views/InventoryPage.tsx:368`: thống kê mỗi sản phẩm từ tập log bị cắt này.

Hậu quả: sản phẩm có nhập/xuất ở log thứ 201 trở đi sẽ hiện 0 nếu không có log mới hơn. “Gần đây” không phải một kỳ ngày xác định và cũng không phải 200 log riêng của từng sản phẩm.

Ghi chú trong hook có nhắc 90 ngày nhưng truy vấn hiện tại không có điều kiện ngày; không được dựa vào comment để kết luận dữ liệu là đủ 90 ngày.

### B. P1 — Phiếu xuất hợp lệ bị bỏ khi đơn không nằm trong 50 đơn được tải

- `src/views/InventoryPage.tsx:43`: gọi `useOrders` với `maxResults: 50`.
- `src/services/dataAccess.ts:205`: áp limit trước khi callback sắp đơn; không thể bảo đảm đây là đúng 50 đơn mới nhất.
- `src/services/inventoryMovementService.ts:57`: đối với `type = out` có `orderId`, chỉ tính xuất nếu tra được trạng thái `Đơn chốt` trong danh sách đơn đã tải.

Hậu quả: chỉ cần đơn vắng khỏi danh sách 50 phần tử, phiếu xuất của đơn đó bị tính thành 0 dù log vẫn có đủ `productId` và số lượng.

### C. P1 — Xóa đơn: cộng hoàn kho nhưng loại xuất gốc khỏi báo cáo

- `src/views/OrderList.tsx:295`: khi xóa đơn chốt, hoàn kho theo log thực tế và ghi log `order_cancel`, sau đó xóa đơn.
- `src/services/inventoryMovementService.ts:29`: `order_cancel` được tính là nhập.
- Cùng bộ tính trên loại `out` nếu không tìm thấy đơn chốt tương ứng.

Ví dụ: tồn đầu 10, bán 3, hủy và hoàn 3. Số dư phải quay về 10. Hàm hiện tại trả nhập 13, xuất 0 sau khi đơn không còn trong danh sách. Nếu giữ lịch sử phát sinh, phải giữ cả xuất 3 và hoàn 3; nếu báo cáo thuần thì phải có quy tắc triệt tiêu cặp nhất quán.

### D. P1 — Quy tắc nhóm SKU và chọn nguồn kho không thống nhất

- `src/views/InventoryPage.tsx:372`: gộp SKU bằng uppercase và loại toàn bộ ký tự không thuộc A–Z/0–9. `AB-12` và `AB12` sẽ bị gộp.
- `src/hooks/useOrderForm.ts:24,921`: chuẩn hóa SKU theo chữ thường/khoảng trắng, vẫn giữ dấu gạch nối; hai SKU trên không được coi là cùng nguồn kho khi bán.
- `src/hooks/useOrderForm.ts:925`: có `linkedProductId` thì xuất từ ID nguồn; nếu không có thì chọn các sản phẩm cùng SKU, không kiểm tra cùng đơn vị trong điều kiện chọn.
- `src/services/inventoryMovementService.ts:134`: phiếu nhập/xuất thủ công ghi thẳng vào ID chọn, không giải quyết `linkedProductId`.
- `src/views/PurchaseOrders.tsx:710,734`: PO cũng cộng vào ID dòng PO.

Hậu quả có thể tái tạo từ cấu trúc code: nhập 10 vào sản phẩm liên kết A, nhưng khi bán A lại trừ sản phẩm nguồn B. A và B sẽ lệch nếu mục đích cấu hình là dùng chung một kho. Gộp SKU khác đơn vị có thể cộng cây/tấm/m² vào cùng con số. Cần kiểm tra dữ liệu thật có các cấu hình này hay không trước khi kết luận đây là nguyên nhân của từng sản phẩm trong ảnh.

### E. P2 — Tạo sản phẩm và ghi tồn đầu không cùng một giao dịch

- `src/views/ProductList.tsx:379`: tạo sản phẩm trước.
- Sau đó ghi audit, cộng kho nguồn nếu liên kết, rồi mới tạo log tồn đầu (`:410`).
- `src/views/InventoryPage.tsx:441` có luồng tương tự.

Nếu bước sau thất bại, sản phẩm/số dư có thể đã lưu nhưng log tồn đầu chưa được ghi. Đây là rủi ro đã thấy trong cấu trúc code, chưa giả lập lỗi mạng của luồng UI trong lượt này.

## 3. Tồn âm trong ảnh nói lên điều gì?

`src/views/InventoryPage.tsx:379,386` lấy và cộng `products.stock`; không tính lại tồn từ hai cột nhập/xuất. `src/components/inventory/InventoryDesktopTable.tsx` hiển thị độc lập ba trường `skuImport`, `skuExport`, `stock`.

`src/hooks/useOrderForm.ts:959` cho phép phần thiếu đi vào nguồn đầu tiên với `isMissing: true`; bước trừ kho bỏ điều kiện `minStock` cho phần này. Vì vậy tồn âm là hành vi được cho phép trong code, không tự nó chứng minh sai dữ liệu.

Ví dụ “V PANEL MK 02: nhập 0, xuất 0, tồn -63.2” có thể xuất hiện khi số dư đã bị trừ nhưng lịch sử nằm ngoài phần được tải, hoặc đơn bị loại khỏi tập tính xuất. Đã tái hiện cơ chế này bằng dữ liệu giả; không khẳng định 63.2 trong dữ liệu thật có cùng nguyên nhân.

## 4. Kiểm chứng đã thực hiện

Chạy trực tiếp ba hàm thuần `isImportMovement`, `isExportMovement`, `calculateProductInventoryStats` lấy bằng TypeScript AST từ file thật, chuyển sang JavaScript và chạy trong VM với dữ liệu giả. Không sửa hàm, không kết nối dữ liệu thật.

| Ca thử | Kết quả thực tế |
| --- | --- |
| Một phiếu xuất 63.2; đơn chốt có trong tập đơn | Xuất 63.2 |
| Giữ nguyên phiếu xuất trên; đơn không có trong tập đơn | Xuất 0 — xác nhận B |
| Một phiếu nhập 100 ở vị trí 201; tính đầy đủ / chỉ 200 log | Nhập 100 / nhập 0 — xác nhận A |
| Tồn đầu 10, xuất 3, hoàn 3; đơn đã xóa | Nhập 13, xuất 0 — xác nhận C |

- `npx tsc --noEmit`: PASS, exit 0.
- `npm test`: 29 file test PASS; 228 test PASS; 20 test bị bỏ qua trong 2 suite lỗi khởi tạo.
- Hai suite lỗi: `server/routes/releases.test.js` và `src/services/__tests__/batchAndCron.test.ts`. Môi trường không cho mở cổng localhost (`listen EPERM 127.0.0.1`), gây timeout hook. Không được ghi toàn bộ test PASS.
- Suite hiện có `inventoryDebtRegression.test.ts`: 5 test PASS. Các test này chưa bao phủ dữ liệu vượt giới hạn 200 log/50 đơn và trường hợp đơn đã biến mất khỏi tập đơn.

## 5. Thứ tự khắc phục đề xuất

1. Sửa báo cáo để tổng hợp theo kỳ xác định, theo ID sản phẩm từ dữ liệu đầy đủ. Không dùng trang lịch sử để tính tổng. Không chỉ tăng limit hoặc tải toàn bộ dữ liệu vào Web.
2. Thống nhất xử lý xuất gốc và hoàn/hủy; không suy ra phiếu xuất không tồn tại chỉ vì đơn chưa được tải.
3. Dùng ID làm khóa nghiệp vụ; thống nhất nguồn kho liên kết cho bán/PO/phiếu thủ công. SKU là thuộc tính và tiêu chí nhóm hiển thị; cần quy tắc rõ nếu SKU thật sự đại diện nhiều lô dùng chung kho. Không tự gộp khác đơn vị.
4. Ghi số dư và log trong giao dịch phù hợp từng nền tảng: Web qua API VPS; Native qua giao dịch SQLite local và hàng đợi đồng bộ. Rà riêng tính nguyên tử/retry Native, không suy ra từ tên hàm `runTransaction` rằng local đã được đảm bảo.
5. Bổ sung ca kiểm thử theo A–E, rồi đối chiếu dữ liệu thật theo từng ID: tồn đầu + nhập - xuất +/- điều chỉnh = tồn cuối. Với dữ liệu lịch sử thiếu log, đánh dấu chưa đủ bằng chứng thay vì tự sửa số dư.

Không thực hiện các bước sửa/deploy/điều chỉnh dữ liệu trong lượt kiểm tra này. Chưa đủ dữ liệu để xác nhận tồn vật lý hay số lượng đúng của từng mặt hàng trong ảnh.

## 6. Checklist bàn giao

- [x] Đã xác định đây là kiểm tra mã nguồn dùng chung có phân nhánh Web/Native; không thêm tính năng sang nền tảng khác.
- [x] Không sửa component, bộ nhớ offline/P2P hoặc điều kiện nền tảng.
- [x] Không thêm timer, focus listener, precache hay công việc nền cho Web.
- [x] Không backup/deploy hoặc can thiệp SQLite production.
- [x] Đã chạy TypeScript và bộ test, ghi đúng phần đạt và phần bị chặn.
- [x] Không chạy lệnh deploy nền tảng nào.

## 7. NHẬN — bắt đầu xử lý lỗi A–E (02/12/2026)

Đã nhận yêu cầu sửa các lỗi A–E và bổ sung kiểm thử như mô tả trong báo cáo. Trước khi sửa, ghi nhận cây làm việc có nhiều thay đổi chưa commit, bao gồm các file luồng tồn kho, đơn hàng, nhập hàng, dịch vụ API/SQLite và test; các thay đổi có sẵn sẽ được giữ nguyên và tích hợp, không reset hoặc stash. Chưa sửa số dư/dữ liệu lịch sử; không truy cập SQLite production, backup, commit, push hoặc deploy. Trạng thái công việc: đang xử lý, chưa review.

## 8. BÀN GIAO — trạng thái CHỜ REVIEW

### File đã sửa / thêm cho lỗi A–E

- Báo cáo/API: `server/inventory-summary.js`, `server/routes/data-api.js`, `src/services/apiClient.ts`, `src/services/inventoryReport.ts`, `src/services/inventoryReportService.ts`, `src/hooks/useInventoryPeriodReport.ts`, `src/components/inventory/InventoryPeriodReportPanel.tsx`, `src/views/InventoryPage.tsx`, `src/views/ProductList.tsx`, `src/components/inventory/InventoryDesktopTable.tsx`, `src/components/inventory/InventoryMobileGrid.tsx`, `vitest.config.ts`.
- Nguồn kho, đơn hàng và giao dịch: `src/services/inventoryMovementService.ts`, `src/components/inventory/InventoryActionModal.tsx`, `src/views/PurchaseOrders.tsx`, `src/hooks/useOrderForm.ts`, `src/views/OrderList.tsx`, `src/services/fakeFirestore.ts`, `src/services/localDb/localDatabase.ts`, `src/services/actionIdempotency.ts`.
- Kiểm thử: `server/inventory-summary.test.js`, `src/services/__tests__/batchAndCron.test.ts`, `src/services/__tests__/inventoryDebtRegression.test.ts`, `src/services/__tests__/localInventoryAtomicBatch.test.ts`.

### Cách sửa

- Web gọi API VPS để tính đủ dữ liệu theo productId; API chỉ trả tổng theo kỳ, không tải lịch sử log đầy đủ về trình duyệt. Native đọc log SQLite cục bộ và tổng hợp trên thiết bị.
- Bỏ phụ thuộc báo cáo vào danh sách đơn/log bị giới hạn. Báo cáo hiển thị kỳ, tồn đầu, nhập, xuất, điều chỉnh và tồn cuối riêng theo từng sản phẩm/đơn vị; lịch sử tồn đầu không đủ thì hiện “Thiếu dữ liệu”.
- Bán hàng, PO và nhập–xuất thủ công sử dụng productId/liên kết kho tường minh, kiểm tra đơn vị và không tự gộp theo SKU. Sửa/xóa đơn giữ movement xuất gốc, chỉ hoàn phần xuất chưa được bù, và ghi movement hoàn kho trong cùng batch/giao dịch.
- Tạo sản phẩm, tồn đầu và log; cùng các movement thủ công và Native batch, được ghi trong một giao dịch nguyên tử. Native action ID có thể được tái sử dụng khi retry; SQLite giữ khóa batch chống áp dụng trùng.
- Không sửa số dư hay tự tái tạo lịch sử cũ.

### Kiểm thử / kết quả

- `npx tsc --noEmit`: hoàn tất, mã thoát 0.
- `npm test`: **33 test files passed; 257 tests passed; 0 failed**. Bao gồm kiểm thử hơn 200 log/51 đơn không tải, thiếu lịch sử, bù xuất khi sửa/xóa đơn, retry giao dịch Native, số lẻ, tồn âm, productId/liên kết và khác biệt SKU/đơn vị.
- `node --check server/routes/data-api.js` và `node --check server/inventory-summary.js`: hoàn tất.
- `git diff --check` trên các file liên quan: không có lỗi whitespace. Kiểm tra toàn bộ diff trước đó phát hiện whitespace có sẵn tại `src/components/shared/BulkImport.tsx:684`; file này ngoài phạm vi và được giữ nguyên.

### Việc còn thiếu / lưu ý

- Các sản phẩm cũ không có log tồn đầu trước kỳ sẽ tiếp tục hiển thị “Thiếu dữ liệu”; cần đối soát với người quản lý kho trước khi có thể lập lại lịch sử. Không tự điền hoặc điều chỉnh số dư.
- Chưa xác nhận số dư thực tế tại kho hoặc đối chiếu dữ liệu production; chưa chạy kiểm thử trên VPS/thiết bị Native thực tế.
- Các thay đổi sẵn có khác trong worktree được giữ nguyên, không reset/stash. Không truy cập SQLite production, backup, commit, push hoặc deploy.

**Trạng thái bàn giao: CHỜ REVIEW.**

## 9. REVIEW — 02/12/2026 — LÀM LẠI

Đã đọc bản bàn giao mục 8 và kiểm tra mã nguồn hiện có. Phần báo cáo Web đã chuyển sang API tổng hợp; phép cộng movement không còn phụ thuộc 50 đơn. Tuy nhiên chưa nghiệm thu A–E vì còn các lỗi R1–R5 dưới đây. Review chỉ bổ sung tài liệu, không sửa code nghiệp vụ hoặc dữ liệu thật.

### R1 — P1: Native có thể mất một lượt cập nhật tồn khi hai batch chạy đồng thời

- Vị trí: `src/services/localDb/localDatabase.ts:349` (đọc trạng thái), `:381` (tính increment trong JavaScript), `:400`–`:422` (sau đó mới ghi batch SQLite). `getDoc` còn ưu tiên RAM.
- `createNativeUpsert` ghi đè cả bản ghi bằng `INSERT OR REPLACE`. Việc đọc số dư/kiểm tra precondition không nằm trong cùng transaction SQLite với ghi dữ liệu. Hai actionId khác nhau không khóa lẫn nhau.
- Đã tái hiện: trích chính hai method `applyAtomicBatch` và `createNativeUpsert` bằng TypeScript AST; chạy SQL tạo ra trên SQLite thật `:memory:` qua `node:sqlite`. Tồn đầu 10, chạy đồng thời hai batch xuất 3 và 2 với hai log/actionId khác nhau. Cả hai commit, có đủ hai log nhưng tồn còn **8**, đúng ra phải **5**.
- Thêm phát hiện: gọi lại actionId đã commit với payload khác được trả thành công im lặng; metadata chưa giữ/so sánh hash payload.
- Yêu cầu sửa: đưa đọc–kiểm tra–increment–log–ghi nhận idempotency vào cùng transaction thực sự, hoặc dùng cập nhật có điều kiện/version trong SQLite và xử lý xung đột. Không dùng số dư RAM để ghi đè vô điều kiện. Chống trùng phải so hash payload; chỉ cùng key/cùng payload mới được coi là retry thành công. Bao phủ tương tác với luồng sync ghi vào cùng bảng.
- Test bắt buộc: SQLite thật trong bộ nhớ, hai batch khác actionId cùng product; có đủ log và đúng số dư. Test hai lượt cùng key/cùng payload, cùng key/khác payload, precondition thất bại và rollback toàn bộ. Test hiện có mock `nativeSqlite.batch` nên không kiểm chứng được việc tranh chấp dữ liệu thực.

### R2 — P1: Retry tạo sản phẩm vẫn tạo ID mới và có thể cộng tồn hai lần

- Vị trí: `src/views/ProductList.tsx:352`, `src/views/InventoryPage.tsx:418` sinh `doc(collection(...))` mới trên mỗi lần submit; `src/services/inventoryMovementService.ts:335` lại lấy ID mới đó làm scope `product_create:{id}`.
- Khi server đã commit nhưng phản hồi bị mất, form báo lỗi. Bấm lưu lại tạo ID và scope mới nên cơ chế chống trùng không nhận ra cùng thao tác.
- Đã tái hiện bằng chính helper và module actionIdempotency, giả lập batch commit thành công nhưng lần đầu mất phản hồi: một lần tạo rồi retry tạo ra **2 sản phẩm**; nguồn liên kết tồn 100, nhập đầu 10 thành **120** thay vì **110**.
- Yêu cầu sửa: tạo/persist action trước khi cấp productId; productId lấy từ generatedIds ổn định của action. Giữ cùng ID/key/payload trong retry, cả sau reload. Chỉ bắt đầu action mới khi thao tác trước đã được xác định kết quả. Luồng recovery cần bao gồm tạo sản phẩm.
- Test bắt buộc đi qua cách submit cấp ID (không chỉ gọi helper hai lần với ID cố định): commit rồi mất phản hồi, bấm lưu lại và reload/retry; chỉ một product, một movement, một lần tăng stock.

### R3 — P1: Log khởi tạo sản phẩm liên kết bị hiểu nhầm là đủ lịch sử kho nguồn

- Vị trí: `src/services/inventoryMovementService.ts:364` ghi `type: init` vào stockProductId của nguồn, cả khi qty = 0; `server/inventory-summary.js:59` và `src/services/inventoryReport.ts:96` coi bất kỳ init trước kỳ là bằng chứng đủ tồn đầu.
- Đã tái hiện với hàm tổng hợp VPS thật: nguồn cũ stock = 100, thiếu lịch sử tồn đầu; tạo sản phẩm liên kết mới với qty = 0 trước kỳ. Log init này làm báo cáo trả `hasOpeningHistory: true`, tồn đầu/cuối **0**, trong khi `currentStock: 100`. Đúng ra phải tiếp tục báo thiếu lịch sử nguồn.
- Yêu cầu sửa: phân biệt mốc tồn đầu của chính kho nguồn với phát sinh do thêm sản phẩm liên kết; không dùng log của alias để xác nhận nguồn có lịch sử đầy đủ. Web và Native phải áp dụng cùng quy tắc.
- Rà thêm đường tạo nhanh trong `src/views/PurchaseOrders.tsx:531`: vẫn gọi `create` với stock 0 mà không tạo mốc tồn đầu. Sản phẩm mới hợp lệ theo đường này sẽ bị báo thiếu lịch sử dù tất cả phát sinh sau đó đầy đủ. Đưa các đường tạo mới vào cùng quy tắc mốc tồn đầu nguyên tử.
- Test: nguồn cũ thiếu lịch sử + alias có qty 0/qty dương; nguồn có mốc đầy đủ + alias; tạo nhanh stock 0 rồi nhập/bán; parity VPS/Native. Không dùng stock hiện tại để tự lấp lịch sử cũ.

### R4 — P2: Giao diện và sửa sản phẩm vẫn dùng quy tắc nguồn kho khác nhau

- `src/hooks/useOrderForm.ts:78`–`:101`: `skuStockMap/getEffectiveStock` vẫn cộng các ID cùng SKU để hiển thị số có thể bán, nhưng submit đã chuyển sang chỉ trừ productId/nguồn liên kết. Ví dụ A tồn 2, B tồn 10, cùng SKU và không liên kết: chọn A thấy 12 nhưng xuất A vẫn chỉ lấy A và có thể làm A âm.
- `src/components/inventory/InventoryDetailModal.tsx:149`: vẫn hiển thị tổng tồn cùng SKU trong chi tiết, trong khi bảng chính đã tách ID. Có thể cộng cả khác đơn vị.
- `src/views/ProductList.tsx:411` và luồng tương tự ở InventoryPage vẫn truyền selectedProduct.id cho `commitProductUpdateWithAudit`; helper cập nhật stock ID này, không phân giải nguồn liên kết. Sửa tồn của A liên kết B vẫn có thể cộng A nhưng bán lại trừ B. Một số thông báo sửa sản phẩm vẫn nói “Tồn kho sẽ được gộp chung”.
- Yêu cầu sửa: thống nhất số dư hiển thị và thao tác điều chỉnh theo cùng resolver ID/nguồn, đồng thời giữ riêng thông tin sản phẩm và số dư của nguồn. Không tự gộp SKU. Nếu không hỗ trợ chỉnh tồn qua alias, chặn rõ và hướng tới nguồn; không ghi nhầm ID.
- Test: hai ID trùng SKU, khác dấu SKU, khác đơn vị, liên kết nhiều cấp; kiểm tra số hiển thị trước/sau bán và điều chỉnh khớp nguồn bị ghi.

### R5 — P2: Báo cáo Native không được báo làm mới sau ghi offline

- `src/hooks/useInventoryPeriodReport.ts:73` chỉ làm mới theo sự kiện window `collection_changed` (hoặc đổi kỳ/refreshVersion).
- `applyAtomicBatch` chỉ cập nhật RAMStore; RAMStore.notifyCollection gọi subscriber nội bộ, không phát sự kiện window này.
- `src/services/fakeFirestore.ts:786` và nhánh runTransaction tương ứng return ngay sau ghi local khi offline, không gọi API `batchWrite` là nơi phát sự kiện invalidate. Đóng InventoryActionModal tại `InventoryPage.tsx:1400` cũng không gọi report.refresh.
- Kết luận từ luồng code: đang mở báo cáo rồi nhập/xuất offline có thể thấy stock đã đổi nhưng các cột báo cáo vẫn giữ lần tính trước. Chưa chạy UI trên thiết bị Native thật trong lượt review.
- Yêu cầu sửa: phát đúng thông báo sau local commit thành công, hoặc subscribe đúng nguồn thay đổi; gom thông báo theo batch, không tạo timer/polling hay vòng lặp đọc–phát–đọc. Không báo thành công khi rollback.
- Test tích hợp: tải báo cáo Native, tắt mạng, tạo phiếu nhập/xuất, báo cáo tự cập nhật một cách hữu hạn; lỗi transaction giữ nguyên dữ liệu và không phát refresh thành công.

### Kiểm thử độc lập của reviewer

- `npx tsc --noEmit`: PASS, exit 0.
- `npm test`: **31 file PASS, 237 test PASS, 20 skipped; 2 suite lỗi khởi tạo** vì `listen EPERM 127.0.0.1` trong môi trường review. Hai suite: releases và batchAndCron. Không tái xác nhận được kết quả 257/257 ở môi trường này; điều này không tự chứng minh báo cáo của thợ ở môi trường khác là sai.
- R1: chạy chính method được trích từ source với SQL thật trong SQLite bộ nhớ; tái hiện mất cập nhật và chấp nhận key trùng/payload khác.
- R2: chạy helper/actionIdempotency thật với transport giả lập mất phản hồi sau commit; tái hiện ghi trùng do submit đổi ID.
- R3: chạy `calculateInventorySummary` thật với dữ liệu giả; tái hiện mốc tồn đầu sai.
- R4–R5: đối chiếu đường gọi và dữ liệu trong code; cần bổ sung test tích hợp như mô tả.
- Không chạy production, không backup/deploy, không sửa code nghiệp vụ, không reset/stash thay đổi có sẵn.

**Kết luận review: LÀM LẠI R1–R5. Chưa ĐẠT; chưa cho phép deploy.** Sau khi sửa, nối NHẬN/BÀN GIAO mới và để CHỜ REVIEW; giữ nguyên lịch sử báo cáo phía trên.

## 10. NHẬN — làm lại R1–R5 (02/12/2026)

Đã đọc `AGENTS.md` và toàn bộ mục 9. Ghi nhận yêu cầu ưu tiên sửa R1 mất cập nhật Native, R2 retry tạo trùng, R3 nhận nhầm mốc tồn đầu; đồng thời hoàn tất R4–R5 và bổ sung đúng kiểm thử: SQLite thực `:memory:`, luồng submit cấp ID kèm reload/retry, cùng test tích hợp R4–R5.

Trước khi sửa, cây làm việc đã có nhiều thay đổi tracked và untracked, bao gồm cả `src/utils/__tests__/excelExport.test.ts` cùng các file API, kho, đơn hàng, SQLite, release và tài liệu. Giữ nguyên WIP có sẵn; chỉ tích hợp thay đổi cần cho R1–R5, không reset/stash và không chỉnh sửa dữ liệu lịch sử/production. Không backup, commit, push hoặc deploy. Trạng thái: đang xử lý, chưa review.

## 11. BÀN GIAO — sửa R1–R5, CHỜ REVIEW (02/12/2026)

### Thay đổi theo từng mục

- **R1 — SQLite Native nguyên tử và an toàn khi sync:** `applyAtomicBatch` dùng `json_set` tăng/giảm tồn ngay trong transaction SQLite, điều kiện stock và log cùng commit; idempotency metadata khóa theo hash payload, không ghi đè dấu vết khi cùng key chạy cạnh tranh với payload khác. Upsert từ VPS không ghi đè hàng local còn `sync_status=0`; sync chỉ đánh dấu đã đồng bộ nếu `updatedAt` còn đúng phiên bản đã gửi. Sau commit mới đọc lại row vào RAM và phát `collection_changed`.
- **R2 — tạo sản phẩm và retry:** action được lưu trước khi cấp ID; product ID và ID log được lưu trong `generatedIds` và tái sử dụng qua reload/retry. ProductList, InventoryPage và quick-add của PurchaseOrders gọi chung luồng tạo sản phẩm/tồn đầu/log trong một batch; SKU quick-add được suy ra ổn định từ ID sản phẩm.
- **R3 — mốc tồn đầu:** tạo sản phẩm độc lập ghi `init`, kể cả tồn 0; sản phẩm liên kết không còn ghi `init` cho kho nguồn. Chỉ khi tồn đầu liên kết lớn hơn 0 mới ghi movement `import` vào nguồn. Báo cáo VPS và Native tiếp tục trả thiếu lịch sử nếu không có mốc của chính nguồn.
- **R4 — nguồn tồn nhất quán:** số tồn bán hàng, chi tiết tồn và chỉnh sửa sản phẩm lấy từ resolver `linkedProductId`/ID, có kiểm tra liên kết và đơn vị; không cộng sản phẩm chỉ vì trùng SKU. Chỉnh sửa alias ghi phần tồn vào nguồn liên kết và log cũng ghi ID nguồn. Dòng đơn không còn tìm nguồn theo SKU mơ hồ; thiếu sản phẩm được báo lỗi thay vì bỏ qua biến động kho.
- **R5 — làm mới báo cáo Native:** sau commit SQLite thành công, các collection bị ảnh hưởng được nạp lại vào RAM và phát sự kiện để báo cáo đang mở tải lại; lỗi giao dịch không phát sự kiện thành công. Không thêm polling/timer.

### Bằng chứng kiểm thử

- `src/services/__tests__/nativeInventorySqlite.integration.test.ts`: dùng `node:sqlite` `DatabaseSync(':memory:')` và chạy SQL trong transaction SQLite thật. Cạnh tranh hai lần xuất 3 và 2 làm tồn 10 thành 5 với đủ log; cùng key/cùng payload chỉ áp dụng một lần; cùng key/khác payload cạnh tranh chỉ một payload commit và không phá idempotency đã commit; test rollback, điều kiện tồn, dữ liệu sync cũ và phiên bản push cũ không đánh dấu nhầm edit mới đã sync.
- `src/services/__tests__/productCreationRetry.integration.test.ts`: đi qua helper submit cấp ID, giả lập server commit rồi mất phản hồi, reset module để mô phỏng reload và retry. ID sản phẩm/action giữ nguyên; chỉ một product và một log, tồn nguồn từ 7 thành 10 đúng một lần.
- `src/services/__tests__/inventoryDebtRegression.test.ts` và `server/inventory-summary.test.js`: bao phủ alias liên kết, import không giả làm init, quick-add tồn 0 có mốc init, SKU trùng/khác dấu không gộp, khác đơn vị bị từ chối, số lẻ, tồn âm và dữ liệu lịch sử thiếu.
- `src/hooks/__tests__/orderDiscountWEB06.test.ts`: tồn hiển thị cho từng SKU trùng/khác dấu vẫn tách theo ID; alias cùng đơn vị hiển thị tồn nguồn; liên kết hỏng báo lỗi và không hiển thị số 0 giả.
- Tích hợp R5 trong `src/services/__tests__/nativeInventorySqlite.integration.test.ts`: tải báo cáo từ SQLite Native, nhận sự kiện sau xuất offline và xác nhận báo cáo đổi từ tồn cuối 10 sang 8; transaction lỗi giữ tồn 8 và không phát thêm sự kiện.
- `npx tsc --noEmit`: exit 0, không có lỗi TypeScript.
- `npm test`: exit 0 — **35 test files passed, 267 tests passed**.
- `git diff --check` trên các file trực tiếp sửa: không báo lỗi. Lệnh toàn worktree có một lỗi whitespace trong WIP có sẵn `src/components/shared/BulkImport.tsx:684`; file này không được sửa trong lượt này.

### Còn thiếu / giới hạn

- Chưa chạy trên thiết bị Native thật hoặc VPS; các kiểm thử SQLite Native chạy SQLite thật trong bộ nhớ qua adapter bridge, không chứng minh hành vi từng bridge/macOS/Windows/Android trên thiết bị.
- Không đối soát hay sửa số dư/lịch sử kho cũ; sản phẩm thiếu log tồn đầu tiếp tục hiện thiếu dữ liệu và cần người quản lý kho đối chiếu.
- Chưa review nghiệm thu sau sửa. Không truy cập SQLite production, không backup, commit, push hoặc deploy.

**Trạng thái cuối: CHỜ REVIEW — không kết luận ĐẠT.**

## 12. REVIEW R1–R5 — LÀM LẠI R6–R8 (02/12/2026)

Đã đối chiếu bản bàn giao mục 11 với source và chạy kiểm thử độc lập. Ghi nhận đã sửa phép increment trong transaction SQLite, kiểm tra hash idempotency, giữ productId qua retry/reload, tạo mới alias bằng import và sửa nguồn tồn theo liên kết. Tuy nhiên chưa nghiệm thu vì đường ghi Native và đọc lại dữ liệu còn các lỗi sau. Review chỉ bổ sung tài liệu; không sửa code nghiệp vụ, không đụng dữ liệu production.

### R6 — P1: Xác nhận sync vẫn có thể đánh dấu nhầm bản sửa mới

- `src/services/fakeFirestore.ts`, `writeBatch.commit`: sau khi `api.batchWrite` trả về vẫn gọi `localDb.markAsSynced(o.collection, [o.id])`, không truyền owner/version của bản đã gửi. Chỉ sửa caller trong `syncEngine.ts` chưa bảo vệ được nhánh ghi online này. Rà cả `runTransaction` và mọi caller dùng chung cơ chế.
- Tái hiện bằng chính `writeBatch` + `localDb`, bridge chạy SQL thật trong SQLite `:memory:`, API mock có phản hồi trì hoãn: tồn 10; batch A xuất 2, updatedAt=200, đang chờ server; batch B local xuất thêm 1, updatedAt=300, chưa được server xác nhận. Trước khi A trả về, SQLite là stock=7, sync_status=0. Sau phản hồi A, stock vẫn 7 nhưng **sync_status=1**. B có thể bị bỏ khỏi lượt push tiếp theo.
- Ngay cả nhánh có truyền expectedUpdatedAt cũng chưa đủ: `createNativeUpdate` chỉ tăng cột `updated_at` khi patch stock không chứa updatedAt; JSON `updatedAt` cũ còn nguyên. `markAsSynced` lại so `COALESCE(json_extract(data_json, '$.updatedAt'), updated_at)`, ưu tiên JSON cũ. `useOrderForm.ts` có hai đường trừ kho chốt đơn chỉ truyền `{ stock: increment(-del.qty) }`.
- Tái hiện SQLite thật: bản gốc JSON updatedAt=100, tồn10; applyAtomicBatch xuất2 không truyền timestamp -> stock8, cột updated_at mới, JSON updatedAt vẫn100. ACK phiên bản100 vẫn đổi sync_status từ0 thành1.
- Yêu cầu: ACK phải ràng buộc owner và đúng phiên bản local đã gửi, kể cả nhánh online trực tiếp. Mỗi mutation phải có phiên bản thay đổi đáng tin cậy; không dựa vào timestamp nghiệp vụ có thể thiếu/trùng hoặc bị giữ lại trong JSON. Tránh đánh dấu vô điều kiện khi không thu được version. Giữ idempotency payload ổn định qua retry.
- Test bắt buộc: đi xuyên `fakeFirestore.writeBatch` với phản hồi API A trễ và mutation B xen giữa; B vẫn dirty sau ACK A. Thêm ca stock-only như luồng chốt đơn thật và hai mutation có cùng timestamp nghiệp vụ. Không chỉ test `markAsSynced` với timestamp mới được gán thủ công.

### R7 — P1: Sự kiện local commit kích hoạt refresh VPS ghi đè dữ liệu Native chưa sync

- `localDatabase.applyAtomicBatch` mới phát window `collection_changed` sau commit.
- Listener trong `fakeFirestore.ts` cũng nhận đúng sự kiện này; nếu collection đã initialized, sau debounce150ms gọi `refreshCollection`. Hàm này `ramStore.loadDocuments(..., true)` từ VPS rồi trên Native gọi `localDb.saveDoc(..., 1)`.
- `saveDoc` dùng `createNativeUpsert`/`INSERT OR REPLACE` vô điều kiện. Điều kiện bảo vệ dirty row vừa thêm ở `createRemoteNativeUpsert` không được dùng trên đường refresh này.
- Tái hiện với SQLite thật, RAMStore/fakeFirestore/listener thật, fake timer và API trả snapshot cũ: local stock6, sync_status0; sự kiện local chạy debounce, VPS trả stock10; kết quả **SQLite stock10, sync_status1**, RAM cũng bị thay bằng snapshot cũ. Không cần SSE thật; sự kiện local mới thêm đã đủ kích hoạt lỗi khi mạng hoạt động nhưng VPS chưa nhận mutation.
- Yêu cầu: phân biệt sự kiện local invalidation với thông báo remote, để local commit chỉ làm mới giao diện/báo cáo từ SQLite. Mọi đường nhận snapshot VPS trên Native phải hợp nhất có bảo vệ dirty/version/owner và cập nhật RAM từ trạng thái local đã hợp nhất; không dùng saveDoc(syncStatus=1) để đè bản chưa push. Giữ cơ chế Web thin client và không thêm polling hoặc listener focus/visibilitychange.
- Test bắt buộc: nạp module fakeFirestore/listener thật, collection initialized, local commit và snapshot VPS cũ xen vào khi push chậm/thất bại. SQLite/RAM/báo cáo phải giữ đúng mutation pending và sync_status0; sync thành công sau đó mới được xác nhận phiên bản tương ứng. Test offline hiện có chỉ tự đăng ký listener đọc báo cáo nên không bao phủ tương tác này.

### R8 — P1: R3 mới sửa log tạo mới; báo cáo vẫn tin nhầm init của alias cũ

- `server/inventory-summary.js` và `src/services/inventoryReport.ts` vẫn coi mọi log type=init khớp productId là mốc lịch sử nguồn, không kiểm tra originProductId/targetProductId/referenceId.
- Tái hiện trực tiếp cả hai calculator đang có trong source: nguồn tạo01/2025, stock100, thiếu mốc tồn đầu; alias liên kết nguồn tạo10/01/2026; log cũ `{ productId: 'source', originProductId: 'alias', targetProductId: 'alias', referenceId: 'alias', referenceType: 'init', type: 'init', qty: 0 }` ngày10/01. Báo cáo tháng02/2026 của cả VPS và Native trả **opening=0, closing=0, hasOpeningHistory=true, currentStock=100**. Phải tiếp tục báo thiếu lịch sử nguồn.
- Yêu cầu: phân biệt mốc của chính nguồn với log tạo alias có dấu vết liên kết rõ ràng ngay trong phép tính báo cáo, không sửa/xóa dữ liệu lịch sử. Với dữ liệu không xác định được nguồn gốc, không suy đoán lịch sử đầy đủ. Giữ delta hợp lệ của movement riêng với tiêu chí xác nhận mốc tồn đầu.
- Test parity VPS/Native cho legacy alias init qty0/qty dương và nguồn có/không có mốc thật. Test mới hiện chỉ dùng alias type=import nên chưa chặn lỗi với log đã tạo theo định dạng trước đó. Không kết luận production có log này nếu chưa đối soát.

### Kiểm thử và giới hạn review

- `npx tsc --noEmit`: exit0.
- `npm test`: **33 file PASS, 247 test PASS, 20 skipped; 2 suite lỗi khởi tạo** vì môi trường không cho listen127.0.0.1 (`EPERM`). Hai suite bị chặn: `server/routes/releases.test.js`, `src/services/__tests__/batchAndCron.test.ts`. Không xác nhận độc lập được 267/267 tại môi trường review; không suy ra báo cáo của thợ ở môi trường khác là sai.
- R6/R7: harness tạm chạy module thật và SQLite thật trong bộ nhớ; chỉ mock bridge, nền tảng và transport để điều khiển thứ tự. Assertions xác nhận hành vi lỗi đã mô tả, không phải test nghiệm thu hành vi đúng. Harness đã được đưa ra khỏi cây source sau review; bản tạm `/tmp/dunvex-inventory-review-repro.test.ts` để tham khảo (imports tương đối theo vị trí cũ `src/services/__tests__/`).
- R8: chạy trực tiếp calculator VPS; transpile module calculator Native hiện tại bằng TypeScript rồi chạy cùng fixture; cả hai trả kết quả sai như trên.
- Chưa thử thiết bị Native/VPS thật, chưa xác minh số dư lịch sử của người dùng. Không backup, commit, push hoặc deploy; WIP khác giữ nguyên.
- Lỗi đăng nhập trống dữ liệu thuộc phiếu riêng `docs/TASK_LOGIN_EMPTY_DATA_2026-12-02.md`, chưa có NHẬN/BÀN GIAO. Source vẫn có pendingCollectionLoads theo collection và cập nhật session trực tiếp; chưa kết luận lỗi đăng nhập đã được sửa bởi R1–R5.

### Giao việc tiếp

Đọc AGENTS.md và mục12 này; ghi NHẬN trước khi sửa. Sửa R6–R8 đúng phạm vi: R6/R7 bảo vệ luồng Native, R8 giữ parity phép tính Web/VPS và Native. Bổ sung regression tests đi qua các luồng thật nêu trên; chạy TypeScript và bộ test, ghi đúng lỗi môi trường nếu có. Không sửa dữ liệu lịch sử, không backup/commit/push/deploy. Nối BÀN GIAO với files/tests/kết quả/giới hạn, trạng thái CHỜ REVIEW, không tự ghi ĐẠT. Sau đó xử lý L1–L2 của phiếu đăng nhập riêng và ghi bàn giao riêng, không xem sửa tồn kho là đã sửa lỗi đăng nhập.

**Kết luận review: LÀM LẠI R6–R8; chưa nghiệm thu, chưa đủ căn cứ phát hành.**

## 13. NHẬN — làm lại R6–R8 (02/12/2026)

Đã đọc `AGENTS.md` và toàn bộ mục 12. Ghi nhận phải tái hiện và sửa R6 phiên bản đồng bộ trong nhánh ghi online, R7 chống snapshot VPS ghi đè mutation Native chưa sync, và R8 phân biệt legacy `init` của alias khỏi mốc tồn đầu nguồn; cần regression tests với SQLite `:memory:` và các luồng module thật đã nêu.

Worktree hiện có nhiều thay đổi tracked/untracked từ trước, gồm `src/utils/__tests__/excelExport.test.ts` (file được gắn thẻ), API, login/session, SQLite, báo cáo, release và tài liệu. Giữ nguyên WIP ngoài phạm vi, không reset/stash và không chỉnh sửa dữ liệu lịch sử/production. Phiếu login `docs/TASK_LOGIN_EMPTY_DATA_2026-12-02.md` là việc riêng; sẽ ghi NHẬN và bàn giao độc lập. Không backup, commit, push hoặc deploy. Trạng thái: đang xử lý, chưa review.

## 14. BÀN GIAO — R6–R8

**Trạng thái: CHỜ REVIEW — chưa tự ghi ĐẠT.**

### Thay đổi

- `src/services/localDb/localDatabase.ts`: mọi mutation Native chưa sync có `__localMutationVersion` riêng trong JSON SQLite; batch trả đúng version đã commit và lưu mapping version theo idempotency key để retry dùng lại version gốc. `markAsSynced` chỉ ACK nếu owner, trạng thái dirty và version hiện tại khớp version đã gửi. Hàng dirty cũ thiếu marker được gắn version có điều kiện trước khi xuất payload.
- `src/services/fakeFirestore.ts` và `src/services/syncEngine.ts`: các nhánh direct write, `writeBatch`, `runTransaction` và sync nền chỉ ACK version đã chụp; metadata nội bộ bị loại khỏi payload VPS. Sự kiện local không kích hoạt refresh VPS trên Native. Refresh Native hợp nhất snapshot qua `upsertRemoteChanges`, giữ dirty row và nạp lại RAM từ SQLite.
- `server/inventory-summary.js`, `src/services/inventoryReport.ts`: log `init` có origin/target alias hoặc product-create reference chỉ tới alias không còn chứng minh lịch sử tồn đầu của product nguồn; phép tính movement delta vẫn giữ nguyên.
- Regression tests: `src/services/__tests__/nativeInventorySqlite.integration.test.ts`, `src/services/__tests__/inventoryDebtRegression.test.ts`, `server/inventory-summary.test.js`; cập nhật kỳ vọng ACK trong `src/services/__tests__/localDatabase.test.ts`.

### Bằng chứng kiểm thử

- SQLite `:memory:` + module `fakeFirestore.writeBatch` thật: A bị giữ ở API, B ghi tiếp; snapshot VPS cũ được áp dụng trong lúc cả hai pending. Sau ACK A, B vẫn `sync_status=0`; chỉ ACK B mới chuyển sang synced. Cũng kiểm tra hai mutation cùng `updatedAt` nhưng version khác nhau.
- Calculator VPS/Native: alias-init qty 0 và dương không xác nhận opening; init có reference khớp nguồn vẫn được công nhận.
- `npx tsc --noEmit`: exit 0.
- `npm test`: exit 0; **37 test files, 276 tests passed**.
- `git diff --check`: báo trailing whitespace ở `src/components/shared/BulkImport.tsx:684`, file WIP ngoài phần sửa này nên được giữ nguyên.

### Còn thiếu / giới hạn

- Chưa xác minh trên Android/macOS/Windows thật hoặc VPS thật; không kiểm tra hay sửa dữ liệu lịch sử/production. Review cần xác nhận policy alias cho các biến thể legacy chưa có đủ origin/target/reference.
- Không backup, deploy, commit hoặc push.

## 15. REVIEW bản bàn giao R6–R8 — còn R7 và R9 (02/12/2026)

Đã kiểm tra source mục14, chạy độc lập `npx tsc --noEmit` (exit0) và `npm test` (**37 file, 276 test PASS**, exit0). Lượt này môi trường chạy được cả các suite cần localhost. Không còn hạn chế EPERM như lượt review trước.

Ghi nhận: R6 đã chặn được ACK A làm sạch mutation B trong ca tuần tự, stock-only và timestamp trùng; R7 đã tách local event và bảo vệ snapshot khi row còn dirty; R8 đã xử lý fixture alias-init có dấu vết origin/target. Chưa nghiệm thu toàn phiếu vì hai trường hợp dưới đây vẫn tái hiện được.

### R7 còn thiếu — P1: Snapshot cũ về sau ACK vẫn ghi đè số dư mới

- Vị trí hiện tại: `src/services/fakeFirestore.ts:301` (`refreshCollection`), `src/services/localDb/localDatabase.ts:305` (`createRemoteNativeUpsert`). Upsert chỉ kiểm tra owner và `sync_status != 0`, không kiểm tra snapshot có cũ hơn trạng thái vừa được ACK hay không.
- Tái hiện bằng module `refreshCollection`/localDatabase thật và SQLite `:memory:`: nguồn stock10, updatedAt100; batch mới xuất4 -> stock6/dirty. Bắt đầu refresh VPS và giữ response snapshot stock10. ACK đúng local mutation version làm row synced. Sau đó thả response snapshot cũ -> **SQLite stock10**, RAM cũng lấy lại số10. Các bước không cần thay đổi tài khoản hoặc retry.
- Test đã bổ sung của thợ chỉ thả snapshot trong lúc row còn dirty rồi mới ACK; vì vậy bỏ sót thứ tự ACK trước, snapshot trả sau.
- Yêu cầu: chống ghi đè từ snapshot lỗi thời cả khi ACK đã chuyển dirty thành synced. Dùng revision/server ordering hoặc guard theo phiên bản local ở thời điểm request với cơ chế merge phù hợp; xử lý cả snapshot bắt đầu sau local commit nhưng trước ACK. Không chỉ thêm điều kiện dirty hoặc dùng timestamp nghiệp vụ có thể trùng. Dữ liệu remote thật sự mới vẫn phải được nhận. Áp dụng nhất quán cho refresh và pull.
- Test: snapshot trước ACK/trả sau ACK, snapshot trước mutation/trả sau mutation+ACK, stock-only, cùng timestamp, remote revision mới hợp lệ. Assert SQLite, RAM và báo cáo không quay về snapshot cũ.

### R9 — P2: Retry đồng thời ghi đè mapping version của batch thắng

- Vị trí: `localDatabase.ts:599` ghi `INSERT OR REPLACE` vào metadata `:versions` vô điều kiện. Khác với các statement mutation đã có pending token guard, statement này vẫn chạy khi lượt hiện tại không sở hữu action. Cuối hàm còn trả mapping tự sinh thay vì mapping thực sự commit.
- Tái hiện SQL thật: hai lời gọi cùng key/cùng payload xuất2 từ10; giữ cả hai lượt kiểm tra metadata để cùng thấy chưa có action rồi cho chạy. Tồn8 đúng một lần, nhưng lời gọi A trả versionA, B trả versionB; row thực tế giữ versionA. Gọi retry lần nữa nhận **versionB**, khác version thực tế. ACK bằng kết quả retry không thể đánh dấu đúng row đã được server xác nhận, để lại pending không cần thiết.
- Với cùng key/khác payload, lượt thua cũng có thể chép đè mapping trước khi phép kiểm tra commitState ở JavaScript ném lỗi; phần kiểm tra sau transaction không rollback được metadata đã ghi.
- Yêu cầu: mapping version và action ownership phải nằm trong cùng transaction/guard; chỉ lượt thực sự commit được ghi mapping. Mọi caller cùng action đã commit phải đọc/trả mapping gốc. Lượt thua không được sửa bất kỳ metadata nào của lượt thắng.
- Test SQLite thật: ép hai pre-read cùng thấy rỗng, cả cùng payload và khác payload; mapping lưu/giá trị trả về/retry phải khớp version trên row thắng. ACK của retry đúng phải hoạt động; mutation khác phát sinh sau đó vẫn dirty.

### Bằng chứng và giới hạn

- Hai harness bổ sung dùng SQL thật, module thật; mock transport và barrier để điều khiển lịch chạy. Assertions xác nhận hành vi lỗi, không phải test nghiệm thu hành vi đúng. Test tạm đã chuyển ra khỏi source, bản tham khảo `/tmp/dunvex-r6-r7-review-native.test.ts` (imports theo vị trí cũ `src/services/__tests__/`); output `/tmp/dunvex-review-extra-native.log`.
- Không thử thiết bị/backend thật, không đối soát lịch sử hay dữ liệu production. Reviewer chỉ sửa tài liệu; không sửa code nghiệp vụ, backup, commit, push hoặc deploy.
- Phiếu login có review riêng mục9: đã mount useOwner và tái hiện L3, không xem test session service đơn lẻ là đủ nghiệm thu UI.

**Kết luận: LÀM LẠI phần còn thiếu R7 và R9; R6/R8 ghi nhận các ca đã đạt ở phạm vi kiểm thử, chưa nghiệm thu toàn phiếu.** Ghi NHẬN trước khi sửa, bổ sung test đúng thứ tự bất đồng bộ trên, chạy tsc/full tests và nối BÀN GIAO CHỜ REVIEW.

## 16. NHẬN — xử lý phần còn thiếu R7 và R9 sau L3 (02/12/2026)

Đã đọc `AGENTS.md` và mục 15. Ghi nhận R7 cần ngăn snapshot đã bắt đầu trước ACK ghi đè mutation đã synced, đồng thời vẫn nhận revision remote mới; R9 cần commit mapping version nguyên tử dưới quyền action owner và trả đúng mapping của giao dịch thắng cho mọi retry. Test phải điều khiển hai pre-read đồng thời bằng SQLite thật, gồm cùng payload và khác payload.

Ưu tiên hiện tại là sửa L3 ở phiếu login trước, sau đó quay lại R7/R9. Worktree có nhiều WIP tracked/untracked; giữ nguyên ngoài phạm vi, không reset/stash và không sửa file test Excel được gắn thẻ. Không can thiệp dữ liệu production/lịch sử, không backup, commit, push hoặc deploy. Trạng thái: đang xử lý, chưa review.

## 17. BÀN GIAO — R7 và R9, CHỜ REVIEW (02/12/2026)

### Đã sửa

- `src/services/localDb/localDatabase.ts` (Native): chụp `sync_status` và `__localMutationVersion` trước request; upsert SQLite chỉ cập nhật row đang đúng owner, synced từ đầu request và chưa đổi version/status kể từ lúc chụp. Thêm guard tương ứng cho full-sync reconcile và remote deletions. IndexedDB fallback cũng so guard trước khi thay row.
- `src/services/fakeFirestore.ts`: áp dụng guard cho Native initial collection fetch, `refreshCollection` và document fetch; Web vẫn dùng REST/RAM, không bật Native SQLite/P2P.
- `src/services/syncEngine.ts`: capture guard trước pull/pagination và fallback collection pull; dùng cùng guard khi áp dụng page, reconcile và xóa remote. Bỏ lần apply/reconcile trùng lặp sau `pullPages`.
- R9: action marker lưu hash cùng token sở hữu; version map chỉ được insert trong transaction khi action row còn giữ pending token của lượt đó, không còn `INSERT OR REPLACE` vô điều kiện. Sau commit/retry đọc và trả mapping thật trong SQLite; payload khác bị từ chối, marker legacy cùng hash vẫn đọc được.
- `src/services/__tests__/nativeInventorySqlite.integration.test.ts`: real `node:sqlite` `:memory:` adapter, barrier ép hai pre-read đồng thời. R7 chạy `refreshCollection` thật qua mutation-before-request/ACK-before-response, request khi dirty rồi ACK, và refresh mới sau ACK; assert SQLite + RAM và remote data cùng timestamp vẫn được nhận. R9 kiểm tra same/different payload, persisted/returned/retry mapping, ACK và mutation tiếp theo còn dirty.
- `src/services/__tests__/fakeFirestoreSessionRace.integration.test.ts`: cập nhật test double Native để cung cấp guard capture mới; giữ lại kiểm tra session-generation hiện có.

### Kiểm thử / kết quả

- `npx tsc --noEmit`: exit 0.
- `npm test`: **38 file, 279 test PASS**, exit 0.
- Bộ kiểm thử mục tiêu L3/R7/R9: **9 test PASS**; SQLite phát ra cảnh báo Node rằng API `node:sqlite` experimental, nhưng test hoàn tất thành công.
- `git diff --check`: exit 2 chỉ vì trailing whitespace có sẵn tại `src/components/shared/BulkImport.tsx:684`; không sửa WIP đó ngoài phạm vi.

### Còn lại / trạng thái

- Chưa xác minh trên Native device thật hoặc với pull/ACK của VPS production; không đọc/ghi production SQLite và không đối soát số dư lịch sử.
- Không backup, commit, push hoặc deploy; các WIP không liên quan và file Excel đã gắn thẻ được giữ nguyên.
- **Trạng thái: CHỜ REVIEW; R7/R9 chưa tự kết luận ĐẠT.**

## 18. REVIEW R7/R9 — ghi nhận bản sửa, LÀM LẠI R10 (02/12/2026)

Đã đọc mục17 và kiểm tra code. `npx tsc --noEmit`: exit0; `npm test`: **38 file/279 test PASS**, exit0, reviewer chạy độc lập. Ghi nhận R9 đã guard ownership cho mapping, đọc mapping commit thật và bao phủ cùng/khác payload; R7 refresh đã chặn các ca snapshot trả sau ACK và vẫn nhận remote mới ở request tiếp theo. Chưa nghiệm thu toàn phiếu vì đường full-sync reconcile còn trường hợp xóa dữ liệu mới dưới đây.

### R10 — P1: Full-sync dùng snapshot cũ xóa sản phẩm vừa tạo và ACK

- Vị trí: `src/services/localDb/localDatabase.ts`, `reconcileFullSync` (khoảng dòng1609). Nếu `mergeGuards[table][id]` không có, `unchangedSincePullStarted` fallback thành `Number(r.sync_status) === 1`. Như vậy bản ghi không tồn tại khi bắt đầu pull vẫn bị coi là không đổi nếu nó vừa được ACK.
- Trình tự tái hiện với SQLite `:memory:` và các method localDatabase thật:
  1. DB có stock-p1; captureRemoteMergeGuards(products) trước request full pull.
  2. Trong khi pull đang chờ, tạo product mới new-after-pull, stock5 qua applyAtomicBatch.
  3. ACK đúng mutation version của product mới, sync_status=1.
  4. Full pull trả snapshot cũ chỉ có stock-p1; gọi reconcileFullSync với remoteIds và guard đã chụp.
  5. Kết quả **removed=1, product new-after-pull biến mất khỏi SQLite**. Đây là fixture local; không chạy hay sửa dữ liệu production.
- `syncEngine.pullPages` thực sự capture guard trước request và gọi reconcile khi since=0, nên đây là đầu vào phù hợp đường full sync mới sửa. Guard cho upsert không bảo vệ được bước xóa này.
- Yêu cầu: phân biệt rõ không cung cấp guard với snapshot được chụp nhưng không có ID. Khi đã có guard snapshot, không được xóa bản ghi xuất hiện sau thời điểm capture. Việc xóa chỉ được áp dụng cho đúng owner và đúng row/version/status đã kiểm tra; nên dùng DELETE có điều kiện/transaction thay vì check rồi gọi removeDoc DELETE theo ID vô điều kiện, để mutation xen vào giữa kiểm tra và xóa cũng không mất dữ liệu.
- Test bắt buộc SQL thật: sản phẩm mới phát sinh trong pull rồi ACK; mutation mới sau capture; mutation xen giữa kiểm tra/xóa; bản ghi cũ không đổi thật sự đã xóa trên VPS vẫn được reconcile đúng. Assert SQLite/RAM và bản pending mới được giữ. Bao phủ remote deletions cùng quy tắc nếu dùng chung đường xóa.

### Bằng chứng và bàn giao review

- Harness tạm dùng real node:sqlite/SQL, applyAtomicBatch, markAsSynced, captureRemoteMergeGuards, reconcileFullSync; mock bridge execute/query/batch. Output `REVIEW_NEW_ROW_DELETED { removed: 1, row: null }`.
- Harness đã đưa ra khỏi source: `/tmp/dunvex-r10-review-reconcile.test.ts` (imports theo vị trí cũ `src/services/__tests__/`); output `/tmp/dunvex-r7-reconcile-review.log`. Assertions xác nhận lỗi, không phải test hành vi đúng.
- Không có thêm lỗi đã xác nhận trong ca retry R9 của lượt này. Ghi nhận các ca R7/R9 đã đạt không đồng nghĩa toàn bộ sync/backend/device đã được kiểm chứng.
- Reviewer không sửa code nghiệp vụ, không đọc/ghi production DB, không backup/commit/push/deploy. Chưa chạy thiết bị/VPS thật hoặc đối soát lịch sử.
- Phiếu login có L4 ở mục12 riêng: cập nhật session cùng owner khiến subscription danh sách ngừng nhận dữ liệu. Ưu tiên L4 rồi R10; bàn giao riêng từng phiếu.

**Kết luận: R9 và các ca refresh R7 đã review đạt; LÀM LẠI R10, chưa nghiệm thu toàn phiếu.** Ghi NHẬN trước khi sửa; thêm regression tests theo trình tự trên, chạy tsc/full tests, nối BÀN GIAO CHỜ REVIEW.

## 19. NHẬN — xử lý R10 sau L4 (02/12/2026)

Đã đọc `AGENTS.md` và mục 18. Ghi nhận R10: snapshot full-sync chụp trước khi một ID tồn tại không được xóa row vừa tạo rồi ACK; cần phân biệt guard thiếu với guard snapshot không có ID, đồng thời xóa có điều kiện theo owner/version/status để mutation xen giữa kiểm tra và xóa không mất dữ liệu. Kiểm thử bắt buộc dùng SQLite `:memory:` thật, gồm row mới sau capture, local mutation sau capture, mutation race trong bước xóa và row cũ thực sự đã bị xóa từ VPS.

Ưu tiên xử lý L4 trước; sau đó xử lý R10. Giữ nguyên các bảo vệ L3/R7/R9 đã review và toàn bộ WIP ngoài phạm vi; không reset/stash, không sửa production/lịch sử, không backup, commit, push hoặc deploy. Trạng thái: đang xử lý, chưa review.

## 20. BÀN GIAO — R10, CHỜ REVIEW (02/12/2026)

### Đã sửa

- `src/services/localDb/localDatabase.ts`: nếu pull có snapshot guard cho collection nhưng không có ID trong snapshot thì không xóa ID mới xuất hiện sau capture. Các row đủ điều kiện bị xóa bằng SQLite `DELETE` có điều kiện theo ID/composite key, owner, `sync_status` và `__localMutationVersion`; IndexedDB fallback cũng so guard trong read/write transaction.
- Cùng đường xóa được dùng cho `applyRemoteDeletions`. `src/services/ramStore.ts` cung cấp token identity để chỉ xóa RAM nếu row vẫn là cùng document đã quan sát trước thao tác lưu trữ, tránh xóa bản cập nhật mới đến trong lúc chờ.
- `src/services/__tests__/nativeInventorySqlite.integration.test.ts`: regression chạy `DatabaseSync(':memory:')` thật và các method localDatabase thật; adapter chỉ nối bridge query/execute/batch vào SQLite trong bộ nhớ.

### Kiểm thử / bằng chứng

- Test xác nhận product mới tạo và ACK sau capture còn nguyên; mutation đã ACK sau capture không bị stale snapshot xóa; mutation xen giữa query candidate và DELETE được giữ theo version/status; mutation mới còn `sync_status=0` và version pending được giữ; row cũ không đổi nhưng đã mất khỏi remote được xóa khỏi SQLite/RAM; remote deletion dùng chung guard cũng xóa đúng row.
- `npx tsc --noEmit`: exit 0.
- `npm test`: **39 file passed, 283 tests passed, 0 failed**.
- Test mounted hook/session và Native SQLite reconcile: **4 file, 13 tests passed**.
- `git diff --check` trên các file thuộc hai phiếu: exit 0.

### Còn thiếu / giới hạn

- Chưa xác minh trên thiết bị Native thật hoặc VPS/backend; kiểm thử SQLite là cục bộ `:memory:`. Không sửa dữ liệu lịch sử/production.
- Giữ nguyên WIP ngoài phạm vi. Không backup, commit, push hoặc deploy.
- **Trạng thái: CHỜ REVIEW; không tự ghi ĐẠT.**

## 21. REVIEW R10 — ĐẠT phạm vi mã nguồn và regression, chờ kiểm thử Native (02/12/2026)

Reviewer đã kiểm tra bản sửa mục20: phân biệt snapshot guard không có ID với không cung cấp guard; DELETE ràng buộc owner/status/mutation version; IndexedDB xóa có điều kiện trong readwrite transaction; RAM chỉ xóa document còn cùng identity token. Remote deletions dùng chung đường bảo vệ. Không phát hiện thêm lỗi chặn trong phạm vi R10 đã review.

- `npx tsc --noEmit`: exit0, reviewer chạy độc lập.
- `npm test`: **39 file/283 test PASS**, exit0, reviewer chạy độc lập.
- `git diff --check` các file tracked trực tiếp liên quan L4/R10: exit0.
- Chạy lại chính fixture reviewer trước đây tái hiện mất product: capture guards, tạo product new-after-pull stock5, ACK mutation đó, reconcile snapshot cũ chỉ có stock-p1. Kết quả mới **removed=0, row new-after-pull vẫn tồn tại**. Assertions hành vi đúng PASS trên SQLite `:memory:` thật.
- Regression bổ sung của thợ cũng PASS: mutation sau capture/giữa candidate-read và DELETE, pending mutation, xóa row cũ thực sự mất trên remote, remote deletion hợp lệ, SQLite/RAM nhất quán.
- Fixture reviewer chuyển ra khỏi source sau kiểm tra: `/tmp/dunvex-r10-verified.test.ts`; output chung `/tmp/dunvex-l4-r10-independent-verification.log`. Tên/log nhãn fixture giữ tên ca lỗi gốc; assertions lượt này kiểm tra không còn xóa nhầm.

**Kết luận reviewer: R10 ĐẠT ở phạm vi mã nguồn và regression đã chạy; phiếu chuyển sang CHỜ KIỂM THỬ NATIVE THỰC TẾ.** Các ca R7/R9 đã đạt ở lượt trước được giữ. Không có yêu cầu sửa code mới trong lượt review này. Kết luận này không chứng minh số dư/lịch sử kho production đúng và không thay thế xác minh bridge/backend thực tế.

### Bước nghiệm thu tiếp theo

Trên bản chạy thử cô lập/tài khoản test: tạo sản phẩm và retry; nhập/bán/hoàn/sửa/xóa đơn theo productId và nguồn liên kết; ghi offline rồi online; full sync xen với tạo/ACK; báo cáo theo kỳ và cờ thiếu lịch sử. Đối chiếu sản phẩm/log/tồn trước–sau, không mất ID, không nhân đôi movement, không hoàn/trừ hai lần. Ghi nền tảng, bản build, kết quả và phần chưa chạy; không suy ra kiểm thử thiết bị từ SQLite memory test.

Không đụng dữ liệu production/lịch sử, không cài đè app đang dùng, backup, commit, push hoặc deploy nếu chưa có yêu cầu. Reviewer chỉ sửa tài liệu, giữ nguyên WIP khác.

## 22. BÀN GIAO — kiểm thử Native R10 và luồng kho chưa chạy (02/12/2026)

### Nền tảng và build

- Host hiện tại: macOS. Target Native của lần kiểm thử và build/version cô lập: **chưa có**; không có app mới nào được build, cài hoặc mở.
- `adb devices -l`: không liệt kê thiết bị Android/emulator.
- `xcrun simctl list devices available`: không chạy được vì `simctl` không khả dụng trong môi trường này.
- Computer Use không khởi tạo được vì sandbox từ chối tạo service lock tại `/Users/zomby/Library/Caches/com.github.computeruse.service/platform-v1`.

### Kết quả từng ca

| Ca | Nền tảng / build | Kết quả |
| --- | --- | --- |
| Tạo sản phẩm rồi retry/reload, xác nhận một product và một movement | Chưa chọn / chưa có build | **CHƯA CHẠY** — chưa thao tác trên app Native. |
| Nhập kho → bán → hoàn kho, kiểm tra productId/liên kết và không nhân đôi movement | Chưa chọn / chưa có build | **CHƯA CHẠY** — chưa có database test trên thiết bị. |
| Full-sync xen với tạo và ACK; xác nhận row mới/pending không bị xóa | Chưa chọn / chưa có build | **CHƯA CHẠY** — chưa kiểm tra bridge SQLite/syncEngine trên thiết bị. |
| Offline rồi online và kiểm tra đồng bộ sau các movement | Chưa chọn / chưa có build | **CHƯA CHẠY** — chưa kiểm tra mạng thực hoặc đồng bộ VPS test. |

Regression SQLite `:memory:` trong mục20 là kiểm thử tự động cục bộ, không thay thế các ca Native thực tế ở trên. Không cài đè app đang dùng; không đọc/ghi production hoặc lịch sử; không backup, commit, push hay deploy.

**Trạng thái: CHỜ KIỂM THỬ NATIVE.** Cần môi trường UI được sandbox cho phép và target/build Native cô lập được xác định trước khi chạy các ca trên.

## 23. NHẬN — đổi phạm vi sang Web và kiểm thử cô lập (02/12/2026)

Người dùng đính chính mục tiêu là **Web App**, không phải Native/macOS, và yêu cầu dừng chuẩn bị Native. Mục22 là lịch sử ghi nhận môi trường Native thiếu; SQLite `:memory:`, `applyAtomicBatch` và kết quả Native không chứng minh Web đạt.

Phạm vi cần xác minh:

- **Web REST/API + RAM:** `server/inventory-summary.js` / `/_inventory-summary`, `apiClient`, `fakeFirestore`, luồng batch qua REST, retry tạo product và movement/report theo productId/linkedProductId.
- **Native-only, không lấy làm bằng chứng Web:** `localDatabase.ts` reconciliation R10, `nativeSqlite`, `applyAtomicBatch` và các kiểm thử SQLite Native.

Kế hoạch: browser trên Vite local trỏ duy nhất tới backend test cô lập với DB riêng dưới `$TMPDIR`, dùng tài khoản/sản phẩm/log giả. Xác minh đăng nhập không reload; tạo/retry product; nhập, xuất/bán, hoàn kho; report; đối chiếu ID và payload REST/API. Không dùng domain/VPS production; không build/cài Native, sửa/revert WIP, sửa lịch sử, backup hoặc deploy. Trạng thái: đang xác minh Web.
