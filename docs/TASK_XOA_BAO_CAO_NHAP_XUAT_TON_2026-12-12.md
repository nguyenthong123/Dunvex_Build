# TASK — Xoá bảng Báo cáo nhập–xuất–tồn theo kỳ khỏi trang tồn kho (2026-12-12)

## 0. Prompt giao thợ (bản sửa 2026-12-12 sau Bước 0)

Làm phiếu `docs/TASK_XOA_BAO_CAO_NHAP_XUAT_TON_2026-12-12.md`. **Không làm trong cây chính** `/Volumes/DATA_SSD/Projects/Dunvex_Build-main` (đang có 55 file diff remediation chưa commit). Làm trong worktree sạch `/tmp/dunvex-export-clean`: cập nhật worktree lên commit `5d308859` trước (`git -C /tmp/dunvex-export-clean checkout 5d308859`, detached HEAD là đúng), xác nhận `git -C /tmp/dunvex-export-clean status` sạch, rồi mới sửa theo §2. Đọc kỹ §1 (gồm phần bổ sung) – §4. Xoá hẳn bảng báo cáo ở cả 2 trang + code chết đi kèm, giữ nguyên mọi thứ còn lại. Không commit, không push, không deploy. Xong ghi báo cáo vào §5 (giữ nguyên phần báo cáo Bước 0 cũ, ghi tiếp bên dưới) và dừng ở CHỜ REVIEW.

## 1. Bối cảnh (Muse đã kiểm code 2026-12-12)

An chỉ đạo xoá bảng "Báo cáo nhập–xuất–tồn theo kỳ" khỏi trang quản lý tồn kho/danh mục sản phẩm — khách hàng đang rất khó chịu về bảng này (số tồn cuối âm, dòng "Thiếu dữ liệu" hiện ngay trên trang sản phẩm).

Vị trí trong code (đã kiểm):

- `src/views/InventoryPage.tsx`: import hook dòng ~9, import panel dòng ~22; state `showPeriodReport` dòng ~45; gọi `useInventoryPeriodReport` dòng ~47 (chỉ chạy khi `showPeriodReport` bật); `inventoryReportRows` dòng ~51; nút bật/tắt "Báo cáo nhập–xuất–tồn" dòng ~1238–1245; render `<InventoryPeriodReportPanel>` dòng ~1302–1304 kèm handler `onBackfillOpening` (nút bù tồn đầu kỳ cho admin nằm trong panel).
- `src/components/inventory/InventoryPeriodReportPanel.tsx`: component bảng báo cáo.
- `src/hooks/useInventoryPeriodReport.ts`: hook tính báo cáo theo kỳ.
- `getProductInventoryStats` (InventoryPage ~360) đọc `inventoryReportRows` để lấy nhập/xuất cho `groupedProducts` (`skuImport`/`skuExport`, `aiHealth`). Vì hook chỉ chạy khi panel mở, mặc định các số này là `null`/`'—'`. Xoá panel thì giữ nguyên hành vi mặc định đó.

Lưu ý đã rõ với An: xoá panel là xoá luôn nút bù tồn đầu kỳ (backfill) của admin trong panel. Data đã ghi trước đây giữ nguyên, không đụng data.

Bổ sung 2026-12-12 (sau Bước 0, An chạy lệnh kiểm trên máy, Muse xác nhận):

- Thợ dừng Bước 0 đúng quy tắc: cây chính có diff chưa commit trên `InventoryPage.tsx` (132 dòng: thêm nút bật/tắt `showPeriodReport`, khối panel kèm `onBackfillOpening`, tab/filter `negative_stock`) và `InventoryPeriodReportPanel.tsx` (85 dòng: luồng backfill tồn đầu kỳ). Toàn cây chính: 55 file diff remediation đang tạm dừng — không sửa chồng ở đó.
- Bản đã commit `5d308859` render bảng báo cáo **luôn bật ở 2 trang** (kiểm bằng `git grep HEAD`): `src/views/ProductList.tsx` (import panel dòng 20, render dòng ~1184, hook dòng 11/65) và `src/views/InventoryPage.tsx` (import panel dòng 22, render dòng ~1221, hook dòng 9/44). Hook ở HEAD chạy luôn, không có nút bật/tắt. Phần nút bật/tắt + backfill chỉ nằm trong diff chưa commit.
- Vì vậy xoá bảng phải sửa code trên nền commit sạch, làm trong worktree `/tmp/dunvex-export-clean` ở `5d308859` (đường B đã chốt từ 2026-12-07), không đụng cây chính.
- Cột nhập/xuất trên bảng sản phẩm đang lấy số từ cùng hook báo cáo; xoá hook thì các cột đó về `—`. An đã được báo điểm này khi giao phiếu.

## 2. Phạm vi (bản sửa — làm trong worktree sạch)

Nơi làm việc: `/tmp/dunvex-export-clean`, checkout commit `5d308859` (detached HEAD). Bước 0: `git -C /tmp/dunvex-export-clean status` phải sạch và HEAD đúng `5d308859`; không đúng thì DỪNG, báo cáo §5. Tuyệt đối không sửa file trong cây chính.

Việc phải làm (mọi đường dẫn tính từ gốc worktree):

1. Grep toàn bộ `src/` trong worktree tìm `InventoryPeriodReportPanel` và `useInventoryPeriodReport` để xác nhận đủ chỗ dùng (kỳ vọng: `ProductList.tsx`, `InventoryPage.tsx`, và chính 2 file panel/hook). Có chỗ dùng nào khác thì DỪNG, báo cáo §5.
2. `src/views/ProductList.tsx` và `src/views/InventoryPage.tsx`: xoá khối render `<InventoryPeriodReportPanel>`, lời gọi `useInventoryPeriodReport`, state/biến chỉ phục vụ báo cáo, và 2 import liên quan. Hàm lấy thống kê nhập/xuất theo sản phẩm (nếu có) giữ nguyên chữ ký, trả `{ import: null, export: null }` để bảng/grid không vỡ; cột nhập/xuất hiện `—`.
3. Xoá 2 file `src/components/inventory/InventoryPeriodReportPanel.tsx` và `src/hooks/useInventoryPeriodReport.ts`.
4. Giữ nguyên mọi thứ còn lại ở cả 2 trang: thẻ tổng, tab, lọc danh mục, sắp xếp, bảng sản phẩm desktop/mobile, nút nhập/xuất kho, form/modal, Excel export. Không đổi data, không đổi công thức tồn kho.
5. File phiếu này nằm ở cây chính; thợ ghi báo cáo §5 vào đúng file phiếu trong cây chính (chỉ sửa file phiếu, không sửa code ở cây chính).

Không sửa file nào ngoài `ProductList.tsx`, `InventoryPage.tsx`, 2 file xoá, và file phiếu. Không refactor phần còn lại.

## 3. Acceptance checks

- A1: Trong worktree: `npx tsc --noEmit` exit 0; `npm test` exit 0, ghi số file/test vào §5 (baseline 39 file / 294 test).
- A2: Grep `src/` trong worktree với `InventoryPeriodReport|useInventoryPeriodReport|showPeriodReport|Báo cáo nhập` cho 0 kết quả; ghi lệnh grep + kết quả vào §5.
- A3: `git -C /tmp/dunvex-export-clean status` + `diff --stat` chỉ gồm `ProductList.tsx`, `InventoryPage.tsx` sửa và 2 file xoá. Liệt kê vào §5. Cây chính không bị sửa code (chỉ file phiếu được ghi báo cáo).
- A4: Kiểm live nếu chạy local được từ worktree: mở trang danh mục sản phẩm và trang tồn kho, không còn bảng báo cáo; thẻ tổng, tab, bảng sản phẩm, nút nhập/xuất kho còn nguyên. Không chạy local được thì ghi rõ "chưa kiểm live, mới kiểm code".
- A5: Không commit, không push, không deploy, không backup. Dừng CHỜ REVIEW. (Commit/push/deploy do An thực hiện sau review: commit trong worktree rồi push `HEAD:codex/web-stability-fixes`, deploy từ worktree theo đường B.)

## 4. Quy tắc

- Theo `AGENTS.md` của repo: không deploy/backup tự động, không đụng SQLite trên VPS, deploy chỉ khi An chỉ đạo riêng.
- Xoá sạch code chết của tính năng này, không để lại import/state/handler thừa; không sửa lan sang tính năng khác.
- Mọi số trong §5 là số thợ tự chạy, ghi lệnh + exit code.

## 5. Báo cáo thợ

- **Branch & HEAD**: `codex/web-stability-fixes` @ `5d30859`.
- **Kết quả Bước 0 (DỪNG THEO QUY TẮC)**:
  - Lệnh kiểm tra: `git diff --stat -- src/views/InventoryPage.tsx src/components/inventory/InventoryPeriodReportPanel.tsx src/hooks/useInventoryPeriodReport.ts` (exit `0`).
  - Kết quả: **KHÔNG RỖNG** — có thay đổi chưa commit thuộc phần remediation đang tạm dừng trên 2/3 file đích:
    - `src/components/inventory/InventoryPeriodReportPanel.tsx` (`85` dòng thay đổi: thêm nút/luồng backfill tồn đầu kỳ `onBackfillOpening`, `confirmBackfill`, `missingOpeningProducts`, `discrepancyProducts`, ...)
    - `src/views/InventoryPage.tsx` (`132` dòng thay đổi: thêm `showPeriodReport`, nút bật/tắt báo cáo, khối `<InventoryPeriodReportPanel>` kèm `onBackfillOpening`, tab/filter `negative_stock`, ...)
    - Tổng diff: `2 files changed, 187 insertions(+), 30 deletions(-)` (`src/hooks/useInventoryPeriodReport.ts` không có diff).
- **Hành động**: Dừng ngay tại Bước 0, **không sửa chồng** lên `InventoryPage.tsx`, không xóa `InventoryPeriodReportPanel.tsx` hay `useInventoryPeriodReport.ts`, không commit/push/deploy. Chờ chỉ đạo xử lý phần diff chưa commit trên 2 file này.
- **Trạng thái**: CHỜ REVIEW / CHỜ CHỈ ĐẠO.

---

### Báo cáo làm trong worktree sạch `/tmp/dunvex-export-clean` (2026-12-12)

- **Worktree & HEAD**: `/tmp/dunvex-export-clean` ở commit `5d30859` (detached HEAD; trong phiếu ghi `5d308859` là dư 1 số `8` của hash `5d30859`). `git -C /tmp/dunvex-export-clean status` sạch trước khi sửa (chỉ symlink `node_modules` để chạy `tsc`/`vitest`, không hiện trong `git status`). Cây chính không bị sửa code.
- **Grep phạm vi dùng (Bước 1)**: `grep -rn -E "InventoryPeriodReportPanel|useInventoryPeriodReport" /tmp/dunvex-export-clean/src/` -> chỉ xuất hiện ở `ProductList.tsx`, `InventoryPage.tsx`, `InventoryPeriodReportPanel.tsx`, `useInventoryPeriodReport.ts`.
- **Thay đổi trong worktree** (`git -C /tmp/dunvex-export-clean status -s` & `diff --stat`):
  - `M src/views/ProductList.tsx` (`25 +----`): xoá import `useInventoryPeriodReport` và `InventoryPeriodReportPanel`, xoá lời gọi hook + `inventoryReportRows`, xoá `<InventoryPeriodReportPanel ... />`; giữ chữ ký `getProductInventoryStats` trả `{ import: null, export: null }` (cột nhập/xuất hiển thị `—`).
  - `M src/views/InventoryPage.tsx` (`25 +----`): xoá import `useInventoryPeriodReport` và `InventoryPeriodReportPanel`, xoá lời gọi hook + `inventoryReportRows`, xoá `<InventoryPeriodReportPanel ... />`; giữ chữ ký `getProductInventoryStats` trả `{ import: null, export: null }` (cột nhập/xuất hiển thị `—`).
  - `D src/components/inventory/InventoryPeriodReportPanel.tsx` (`120` dòng xoá).
  - `D src/hooks/useInventoryPeriodReport.ts` (`83` dòng xoá).
  - Tổng diff: `4 files changed, 6 insertions(+), 247 deletions(-)`.
- **Kiểm tra (A1, A2, A3)**:
  - `cd /tmp/dunvex-export-clean && npx tsc --noEmit` -> exit `0` (0 lỗi).
  - `cd /tmp/dunvex-export-clean && npm test -- --run` -> exit `0` (`39` test files pass, `286` tests pass trên nền commit `5d30859`).
  - `grep -rn -E "InventoryPeriodReportPanel|useInventoryPeriodReport|showPeriodReport|Báo cáo nhập" /tmp/dunvex-export-clean/src/` -> `0` kết quả (exit `1`). (Lưu ý: nếu grep chuỗi `InventoryPeriodReport` không có `Panel` thì còn các type/service `InventoryPeriodReport` trong `src/services/inventoryReport.ts`, `inventoryReportService.ts`, `apiClient.ts` và 2 file test — không thuộc phạm vi xoá của phiếu này.)
- **Kiểm live (A4)**: chưa kiểm live, mới kiểm code.
- **Trạng thái (A5)**: không commit, không push, không deploy, không backup. **CHỜ REVIEW**.

## 6. Verdict review

**ĐẠT (code) — cho commit trong worktree đúng 4 file code + file phiếu + `server/releases/web.json` (nâng buildNumber, xem dưới).** Muse tự tải `ProductList.tsx` + `InventoryPage.tsx` từ worktree và kiểm độc lập:

- Grep `InventoryPeriodReport|useInventoryPeriodReport|showPeriodReport|Báo cáo nhập|inventoryReport` trên cả 2 file: 0 kết quả. Không còn import/render/hook/biến thừa.
- `getProductInventoryStats` ở cả 2 trang giữ nguyên chữ ký, trả `{ import: null, export: null }`; các chỗ gọi và props xuống bảng/grid còn nguyên.
- Diff thợ khai 4 file, +6/−247, khớp phạm vi phiếu. Cây chính không bị sửa code.
- Hash đúng là `5d30859`; phiếu ghi `5d308859` (dài hơn 1 ký tự, git vẫn nhận) — thợ chỉ đúng, không ảnh hưởng.
- Còn lại ngoài phạm vi, không chặn: type/service `InventoryPeriodReport` trong `src/services/inventoryReport.ts`, `inventoryReportService.ts`, `apiClient.ts` + 2 file test. Đây là tầng service/API, không hiện bảng lên giao diện. Xoá hay giữ là quyết định riêng sau này.

Chưa kiểm / còn nợ:

- A4 chưa kiểm live trên màn hình thật. ĐẠT ở đây là mức code.
- `tsc` exit 0, 286/286 test là thợ báo. 286 (nền commit sạch) so với 294 (cây chính) chênh 8 test — khớp với việc cây chính có thêm test trong diff remediation chưa commit; Muse chưa đếm lại độc lập.
- **Hai việc phải sửa trước khi deploy** (worktree được tạo lại nên mất trạng thái cũ): (1) `server/releases/web.json` trong worktree đang là buildNumber 150 (giá trị đã commit), trong khi live đang build 152 — deploy ngay sẽ ra build 151, đi lùi. Nâng buildNumber lên 154 trước khi deploy để bản tới là 155, và commit luôn file này. (2) Worktree mới không có `.env`; `scripts/deploy_web.sh` thiếu `.env` sẽ dùng IP mặc định cũ 34.133.127.214 (đã chết). Chép `.env` từ cây chính sang worktree và kiểm `VPS_IP=34.172.33.167` trước khi deploy.
- Sau khi push từ worktree, cây chính sẽ sau remote 1 commit; không commit từ cây chính cho tới khi đồng bộ lại. Phần diff remediation ở cây chính giữ nguyên.

## 7. Log

- 2026-12-12: An chỉ đạo xoá bảng báo cáo nhập–xuất–tồn; Muse kiểm vị trí code (InventoryPage + panel + hook), viết phiếu này. Chờ An giao thợ.
- 2026-12-12: Thợ dừng Bước 0 đúng quy tắc (diff remediation chưa commit trên 2/3 file đích, §5). An chạy lệnh kiểm: HEAD `5d308859` render bảng luôn bật ở cả ProductList + InventoryPage; nút bật/tắt + backfill chỉ nằm trong diff chưa commit; cây chính 55 file diff. Muse sửa phiếu: làm trong worktree sạch `/tmp/dunvex-export-clean` ở `5d308859`, xoá ở cả 2 trang. Chờ An giao thợ lại.
- 2026-12-12: Thợ giao CHỜ REVIEW từ worktree sạch; Muse review độc lập, verdict ĐẠT (code) ở §6. Còn nợ kiểm live A4; trước deploy phải nâng buildNumber (counter về 150 do worktree tạo lại) và chép `.env` sang worktree. Chờ An commit/push + chỉ đạo deploy.
