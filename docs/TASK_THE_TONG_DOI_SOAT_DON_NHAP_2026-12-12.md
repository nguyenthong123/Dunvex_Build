# TASK — Thẻ tổng đối soát được: hiện đơn nháp + khách trả thừa (2026-12-12)

## 0. Prompt giao thợ

Làm phiếu `docs/TASK_THE_TONG_DOI_SOAT_DON_NHAP_2026-12-12.md` trong repo Dunvex_Build-main. Đọc kỹ §1–§4 trước khi sửa. Bước 0 bắt buộc: kiểm `git status` và `git diff` trên 4 file đích (§2); nếu file nào đang có thay đổi chưa commit (phần remediation nợ/tồn kho đang tạm dừng trong cây chính) thì DỪNG, ghi báo cáo vào §5, không sửa chồng lên. Chỉ sửa đúng các file trong phạm vi §2, diff tối thiểu, không refactor, không tách file. Không đổi công thức kế toán, không sửa data, không sửa Excel export. Không commit, không push, không deploy. Xong ghi báo cáo vào §5 và dừng ở CHỜ REVIEW.

## 1. Bối cảnh + số liệu thật (Muse đã kiểm chứng 2026-12-12)

Tài khoản nhatdangthep trên app cũ (dunvex.com) ngày 2026-12-12:

- Trang Đơn hàng: Tất cả **3.102** đơn, Đơn chốt **3.071**, doanh thu thẻ **14,346 tỷ**. Excel xuất ra **3.095** đơn / **14,829 tỷ**. Chênh 24 đơn / ~483 triệu.
- Trang Công nợ: Tổng tiền nợ **14.346.108.836đ**, Đã trả **12.017.081.721đ**, Dư nợ **2.337.335.004đ** — lấy tổng trừ đã trả ra 2.329.027.115đ, lệch **8.307.889đ** so với thẻ dư nợ. Danh sách hiện **600** dòng khách trong khi khách đăng ký thật chỉ ~334.

Nguyên nhân đã kiểm trong code (không phải thiếu data):

1. **Mọi thẻ tổng chỉ tính đơn `status = 'Đơn chốt'`**, đơn nháp bị loại khỏi thẻ nhưng vẫn nằm trong tab "Tất cả" và trong Excel:
   - `src/views/OrderList.tsx` dòng ~398–402: `confirmedOrders = filteredOrders.filter(o => o.status === 'Đơn chốt')`, doanh thu/lợi nhuận cộng từ tập này. `countsByStatus` (dòng ~384) chỉ có `all / Mới / Đơn chốt` — đơn nháp không thuộc tab nào ngoài "Tất cả" (3.102 − 3.071 = 31 đơn nháp, tab Mới = 0).
   - `src/hooks/useDebtCalculations.ts`: `debtOrders` chỉ lấy `'Đơn chốt'` (có comment "đơn nháp/chưa chốt không phải nợ thật").
   - `src/views/Home.tsx`: mọi thống kê cũng chỉ tính `'Đơn chốt'` (ngoài phạm vi phiếu này).
2. **Thẻ dư nợ chỉ cộng nợ dương**: `totalUnpaidAll` trong `useDebtCalculations.ts` bỏ qua thực thể nợ âm (khách trả thừa). Phần trả thừa 8.307.889đ bị giấu nên 3 thẻ không đối soát được với nhau.
3. **600 dòng khách**: thực thể = khách đăng ký + "guest" gom theo tên từ đơn/thu tiền có `customerId` thiếu hoặc không còn trong danh sách khách. Cùng một khách có thể tách thành nhiều dòng, nợ bị chia.
4. **Data không thiếu**: `orderService.listenByOwner` (`src/services/dataAccess.ts` ~211) nạp đủ đơn theo `ownerId`, limit 9.999 (OrderList) / 99.999 (Debts). Excel ghi cột `Trạng thái đơn` (`src/utils/excelExport.ts` ~926) nên chốt/nháp phân biệt được trong file.

Kiểm chứng độc lập trên snapshot DB 2026-12-08 (tài khoản nhatdangthep), mô phỏng đúng công thức thẻ:

- Đơn: tổng 3.049 = chốt 3.020 + nháp 29 (nháp trị giá 434.424.365đ, ngày 2026-06 → 2026-12, 25/29 có customerId).
- Thẻ công nợ mô phỏng: tổng nợ 14.086.769.556đ, đã trả 11.781.753.326đ, dư nợ (chỉ dương) 2.313.318.119đ, trả thừa −8.301.889đ. Đối soát: tổng − đã trả + trả thừa = dư nợ.
- Khách: 334 đăng ký + 292 guest = 626 thực thể; trang công nợ hiện 600 dòng có lịch sử giao dịch.

Mục tiêu phiếu này: **số trên thẻ đối soát được với nhau và với Excel** (chốt + nháp = tất cả; tổng − đã trả + trả thừa = dư nợ). Không đổi cách tính kế toán (vẫn chỉ tính đơn chốt vào doanh thu/nợ), không sửa data, không chốt đơn nháp thay cửa hàng.

## 2. Phạm vi

Bước 0 (bắt buộc): `git status` + `git diff` trên 4 file đích. File nào có thay đổi chưa commit thuộc phần remediation đang tạm dừng → DỪNG, báo cáo §5, chờ chỉ đạo. Ghi lại branch + HEAD hiện tại vào §5 (mốc kiểm chứng gần nhất: branch `codex/web-stability-fixes`, HEAD `11de680` ngày 2026-12-08 — thợ xác nhận lại, không tự giả định).

Chỉ được sửa:

- `src/views/OrderList.tsx`
- `src/hooks/useDebtCalculations.ts`
- `src/components/debts/DebtKPIs.tsx`
- `src/views/Debts.tsx` (chỉ khi cần truyền thêm props)

Không sửa: `src/utils/excelExport.ts`, `src/services/dataAccess.ts`, `src/views/Home.tsx`, bất kỳ file remediation nào, `.env`, cấu hình deploy.

Việc 1 — Trang Đơn hàng (`OrderList.tsx`):

- `countsByStatus` thêm khóa `'Đơn nháp'`.
- Thẻ "Đơn chốt" thêm dòng phụ nhỏ: `Đơn nháp: N đơn (chưa tính)`.
- Thẻ "Doanh thu" thêm dòng phụ nhỏ: `Đơn nháp: X đ chưa tính vào doanh thu`.
- Số nháp tính theo cùng `filteredOrders` như thẻ chính (lọc thời gian/tìm kiếm thì số nháp đổi theo). N = 0 thì ẩn dòng phụ.
- Không thêm tab mới, không đổi layout thẻ, chữ dòng phụ nhỏ/mờ hơn số chính.

Việc 2 — Hook công nợ (`useDebtCalculations.ts`):

- Thêm `totalOverpaidAll`: tổng giá trị tuyệt đối của `currentDebt` âm trên mọi thực thể (số dương).
- Thêm `registeredCount` / `guestCount`: đếm thực thể có `hasStatusOrders` tách theo `isGuest`, để khớp tổng số dòng đang hiện.
- Không đổi `totalWaitedAll`, `totalPaidAll`, `totalUnpaidAll`, `currentDebt` từng dòng.

Việc 3 — Thẻ công nợ (`DebtKPIs.tsx`, `Debts.tsx` nếu cần):

- Thẻ "Tổng dư nợ chưa trả" thêm dòng phụ `Khách trả thừa: X đ` khi `totalOverpaidAll > 0`, ẩn khi bằng 0.
- Nhãn số khách hiện tách dạng `A khách + B vãng lai/chưa gắn mã` (giữ nguyên tổng số cũ ở vị trí cũ nếu đang hiện).
- Không đổi layout thẻ, không thêm thẻ mới.

## 3. Acceptance checks

- A1: `npx tsc --noEmit` exit 0; `npm test` exit 0, ghi số file/test pass vào §5.
- A2: `git diff --stat` chỉ chạm file trong phạm vi §2; liệt kê từng file + số dòng thêm/bớt vào §5. Không file nào ngoài phạm vi bị sửa.
- A3: Kiểm số đối soát. Nếu chạy local được với DB snapshot 2026-12-08 (bản repaired trên Desktop/`/tmp`): trang Đơn hàng chốt 3.020 + nháp 29 = 3.049, doanh thu 14.086.769.556đ + nháp 434.424.365đ; trang Công nợ tổng 14.086.769.556đ / đã trả 11.781.753.326đ / dư nợ 2.313.318.119đ / trả thừa 8.301.889đ, và tổng − đã trả + trả thừa = dư nợ. Không chạy local được thì ghi rõ "chưa kiểm live, mới kiểm code" trong §5 — không ghi ĐẠT live.
- A4: Lọc thời gian (tháng này) hoặc tìm kiếm ở trang Đơn hàng: dòng phụ đơn nháp đổi theo bộ lọc, không giữ số toàn thời gian.
- A5: Tài khoản không có đơn nháp / không có khách trả thừa: dòng phụ ẩn, giao diện như cũ.
- A6: Không commit, không push, không deploy, không backup. Dừng CHỜ REVIEW.

## 4. Quy tắc

- Theo `AGENTS.md` của repo: không deploy/backup tự động, không đụng SQLite trên VPS, deploy chỉ khi An chỉ đạo riêng.
- Diff tối thiểu đúng việc; không refactor, không tách file, không đổi tên biến/hàm ngoài phần cần thêm.
- Không đổi công thức doanh thu/nợ, không đổi trạng thái đơn, không ghi data.
- Mọi số trong báo cáo §5 phải là số thợ tự chạy/kiểm, ghi rõ lệnh đã chạy và exit code.

## 5. Báo cáo thợ

- **Branch & HEAD**: `codex/web-stability-fixes` @ `11de680`.
- **Bước 0**: `git diff -- src/views/OrderList.tsx src/hooks/useDebtCalculations.ts src/components/debts/DebtKPIs.tsx src/views/Debts.tsx` rỗng (cả 4 file đích không có thay đổi chưa commit từ phần remediation khác).
- **File đã sửa** (`git diff --stat -- src/views/OrderList.tsx src/hooks/useDebtCalculations.ts src/components/debts/DebtKPIs.tsx src/views/Debts.tsx`):
  - `src/views/OrderList.tsx` (`+10/-2` trong diff stat tổng `+12/-2`): thêm khóa `'Đơn nháp': 0` vào `countsByStatus`; tính `draftOrders`, `totalDraftCount`, `draftRevenue` từ `filteredOrders`; thêm prop `subtext` cho `StatCard` hiển thị dòng phụ nhỏ/mờ trên thẻ "Đơn chốt" (`Đơn nháp: N đơn (chưa tính)`) và thẻ "Doanh thu" (`Đơn nháp: X đ chưa tính vào doanh thu`) khi `totalDraftCount > 0`, ẩn khi bằng 0.
  - `src/hooks/useDebtCalculations.ts` (`+25/-0`): thêm `totalOverpaidAll` (tổng `Math.abs(currentDebt)` cho các thực thể có `currentDebt < 0`) và `registeredCount` / `guestCount` (đếm thực thể có `hasStatusOrders` tách theo `isGuest`); giữ nguyên `totalWaitedAll`, `totalPaidAll`, `totalUnpaidAll`, `currentDebt`.
  - `src/components/debts/DebtKPIs.tsx` (`+16/-0`): nhận props tùy chọn `totalOverpaidAll`, `registeredCount`, `guestCount`; thẻ "Tổng dư nợ chưa trả" hiện dòng phụ `Khách trả thừa: X đ` khi `totalOverpaidAll > 0`; thẻ "Tổng tiền nợ" hiện dòng phụ `{registeredCount} khách + {guestCount} vãng lai/chưa gắn mã` khi có khách; giữ nguyên layout 3 thẻ và `{customersWithDebtCount} KH ĐANG NỢ`.
  - `src/views/Debts.tsx` (`+6/-0`): lấy `totalOverpaidAll`, `registeredCount`, `guestCount` từ `useDebtCalculations` và truyền vào `<DebtKPIs />`.
- **Kiểm tra (A1, A2)**:
  - `npx tsc --noEmit` -> exit `0` (0 lỗi).
  - `npm test -- --run` -> exit `0` (`39` test files pass, `294` tests pass).
  - Không sửa file nào ngoài phạm vi §2 (ngoài file báo cáo này). Không commit, không push, không deploy, không backup.
- **Số đối soát & kiểm tra giao diện (A3, A4, A5)**:
  - A3, A4, A5: chưa kiểm live, mới kiểm code (chưa chạy app local với DB snapshot 2026-12-08).
- **Trạng thái**: CHỜ REVIEW.

## 6. Verdict review

**ĐẠT (code) — cho commit đúng 4 file nguồn + file phiếu này.** Muse tự tải 4 file sau khi thợ sửa và diff với bản trước khi sửa (không dựa vào báo cáo §5):

- `OrderList.tsx`: `countsByStatus` thêm `'Đơn nháp'`; `draftOrders/totalDraftCount/draftRevenue` tính từ `filteredOrders` (đổi theo bộ lọc — A4 đúng theo cấu trúc code); `StatCard` thêm prop `subtext`, 2 thẻ chỉ hiện dòng phụ khi `totalDraftCount > 0` (A5 đúng theo điều kiện render). `formatPrice` (orderFilter.ts:244) trả dạng tiền tệ VND nên dòng phụ không trùng chữ đ.
- `useDebtCalculations.ts`: `totalOverpaidAll` cộng `|currentDebt|` của thực thể nợ âm trên cùng tập `allEntitiesWithDebt` như `totalUnpaidAll`; `registeredCount + guestCount` đếm theo `hasStatusOrders` nên khớp tổng dòng đang hiện; công thức cũ không đổi một dòng nào.
- `DebtKPIs.tsx` + `Debts.tsx`: chỉ thêm props tùy chọn (mặc định 0) và 2 dòng phụ, layout 3 thẻ giữ nguyên.
- Diff khớp khai báo §5 (4 file, +57/−2), không thay đổi lạ ngoài phạm vi.

Chưa kiểm / còn nợ:

- A3/A4/A5 chưa kiểm live trên màn hình thật (thợ ghi rõ trong §5). Số đối soát kỳ vọng khi chạy local với snapshot 2026-12-08 vẫn như §3 A3. ĐẠT ở đây là mức code, chưa phải bằng chứng live.
- `tsc` exit 0 và 294/294 test là thợ báo (khớp baseline 2026-12-08: 39 file, 294 test); Muse không chạy lại được trên máy An.
- Bước 0 (4 file sạch, HEAD `11de680`) là thợ báo; phần Muse kiểm được là diff chỉ gồm đúng thay đổi của phiếu này.
- Quan sát nhỏ, không chặn: dòng tách số khách ẩn trên mobile (`hidden sm:block`), dòng khách trả thừa hiện cả mobile. Không sửa trong phiếu này.
- Deploy: chỉ khi An chỉ đạo riêng, theo đường B (worktree sạch `/tmp/dunvex-export-clean` cập nhật lên commit mới rồi `npm run deploy:web`).

## 7. Log

- 2026-12-12: Muse kiểm code (OrderList, useDebtCalculations, dataAccess, excelExport, Home) + mô phỏng thẻ trên snapshot 2026-12-08, viết phiếu này. Chờ An giao thợ.
- 2026-12-12: Thợ giao CHỜ REVIEW; Muse review diff độc lập, verdict ĐẠT (code) ở §6. Kiểm live A3/A4/A5 còn nợ; chờ An commit + chỉ đạo deploy.
