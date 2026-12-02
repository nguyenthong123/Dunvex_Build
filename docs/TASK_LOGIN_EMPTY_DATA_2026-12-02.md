# LOGIN-EMPTY — Đăng nhập xong trống dữ liệu, reload mới hiển thị

- Ngày: 02/12/2026, Asia/Saigon.
- Người dùng báo: đăng nhập app thấy trống dữ liệu, phải tải lại trang mới thấy.
- Trạng thái: ĐÃ KIỂM TRA MÃ NGUỒN / CHỜ AI THỢ NHẬN.
- Phạm vi mặc định: App Native theo yêu cầu người dùng; chưa xác nhận là macOS, Android hay Windows. Nếu người dùng xác nhận là Web, điều chỉnh phạm vi và kiểm tra riêng đường REST/RAM; không đưa đồng bộ Native lên Web.
- Đây là phiếu riêng, không thay thế công việc tồn kho R1–R5 trong `AUDIT_PRODUCT_ID_INVENTORY_2026-12-02.md`. Có AI thợ đang sửa các file liên quan; không ghi đè WIP.

## 1. Kết luận hiện tại

Đã tái hiện một lỗi trong luồng nạp collection qua thay đổi phiên: dữ liệu local của phiên mới tồn tại nhưng truy vấn trả rỗng, truy vấn tiếp vẫn rỗng; tạo runtime/RAM mới thì đọc được dữ liệu. Chưa kiểm tra trực tiếp bản app đang chạy của người dùng, nên chưa khẳng định đây là nguyên nhân duy nhất của sự cố thực tế. Việc reload hiện dữ liệu không tự chứng minh dữ liệu bị xóa.

## 2. L1 — P1: Lượt tải cũ được dùng lại qua phiên mới và khóa RAM ở trạng thái rỗng

Bằng chứng tại `src/services/fakeFirestore.ts`:

- `:184`: `pendingCollectionLoads` chỉ khóa theo collection, không theo owner/phiên.
- `:261`: truy vấn mới chờ promise cũ rồi return, không kiểm tra phiên đã thay đổi.
- `:231`–`:247`: phản hồi tải xong ghi RAM hoặc đánh dấu initialized mà không kiểm tra owner/session generation đã khởi tạo request.
- `:246`: Native được đánh dấu initialized ngay cả khi kết quả rỗng; không xác nhận đây là kết quả của đúng phiên còn hoạt động.
- `syncEngine.handleLogin` có `ramStore.clear()` khi đổi tài khoản nhưng không làm vô hiệu pending load trong fakeFirestore. Guard generation của syncEngine không bảo vệ các lượt đọc riêng của fakeFirestore.

Tái hiện đã chạy bằng module fakeFirestore và RAMStore thật, transpile từ TypeScript, thay transport/localDb bằng dữ liệu giả:

1. Phiên A bắt đầu tải products; local A rỗng, phản hồi API bị giữ chờ.
2. Chuyển sang B và clear RAM. Local B có sẵn 1 sản phẩm.
3. B gọi getDocs(products), nhưng bị dùng chung promise của A; không đọc local B.
4. API A trả mảng rỗng. Collection bị đánh dấu initialized trong phiên B.
5. B thấy 0 bản ghi; getDocs lần nữa vẫn 0.
6. Clear RAM và khởi tạo lại module như reload: B thấy 1 bản ghi từ local.

Kết quả: `B_localDatabaseHas=1`, `firstLoginRead=0`, `nextReadWithoutReload=0`, `afterFreshRuntime=1`.

## 3. L2 — P1: Phiên trong App và owner store có thể không cùng trạng thái

- `src/App.tsx:176`–`:197`: khi `/api/auth/session` trả user/owner được xác nhận, App ghi trực tiếp localStorage và setCurrentUser; không thông báo qua `onSQLiteAuthStateChanged` cho `useOwner`.
- `src/hooks/useOwner.ts:292`: owner store cập nhật qua auth listener; dữ liệu hooks lọc theo ownerId của store này.
- Khi owner trong session được sửa từ giá trị cũ sang giá trị đúng, App/API có thể dùng owner mới trong khi hooks vẫn lọc owner cũ. Reload đọc lại phiên lưu sẽ làm hết lệch. Đây là đường lỗi xác định từ code, chưa tái hiện trên thiết bị hoặc xác nhận người dùng có owner thay đổi.
- `src/services/sqliteSession.ts:62` và `src/views/Login.tsx:134` đều phát `dunvex_login` cho cùng lần đăng nhập. Cần chuẩn hóa một đường thông báo; không kết luận sự kiện lặp luôn gây trống, nhưng phải có test tránh khởi tạo lặp hoặc reset chéo.

## 4. Yêu cầu sửa

1. Ghi NHẬN trước khi sửa. Đối chiếu nền tảng và luồng đăng nhập thật: mở app mới, đăng xuất/đăng nhập lại, đổi tài khoản, mật khẩu/sinh trắc học nếu có. Ghi log chẩn đoán trạng thái/session generation và số bản ghi, tuyệt đối không log token/mật khẩu/dữ liệu khách hàng.
2. Dùng ownerId + session generation + collection cho trạng thái tải và promise đang chờ. Khi chuyển phiên, vô hiệu kết quả cũ; response cũ không được ghi RAM, đánh dấu initialized, hoặc lưu chéo dữ liệu vào local. Clear RAM đơn thuần không đủ.
3. Native: sau xác định phiên, đọc SQLite đúng owner và thông báo UI. Đã có local data thì hiển thị được khi offline, không phụ thuộc đợi VPS/license. Chưa có local data thì hiển thị tiến trình tải hoặc lỗi có nút thử lại, phân biệt với trạng thái tài khoản thật sự không có dữ liệu.
4. Hợp nhất việc cập nhật session đã xác nhận để App, useOwner, credentials và sync cùng thấy một phiên. Có guard cho response `/api/auth/session` trả chậm của phiên cũ; không tạo vòng lặp session refresh/login notification.
5. Lượt đọc thành công rỗng chỉ được xác nhận cho đúng phiên hiện tại. Khi lỗi mạng/DB hoặc request cũ bị hủy, không chốt thành “không có dữ liệu”. Retry phải có giới hạn và chỉ chạy đúng sự kiện, không thêm polling/focus refresh cho Web.
6. Không dùng `window.location.reload()` hay timeout reload để che lỗi. Không clear SQLite, IndexedDB hoặc dữ liệu chưa sync. Không tải lại toàn bộ lịch sử vô điều kiện cho mỗi sự kiện.
7. Giữ nguyên mô hình Web REST/RAM và Native local SQLite; sửa shared code phải có test cách ly nền tảng. Phối hợp với thay đổi tồn kho đang làm, không reset/stash/ghi đè WIP.

## 5. Tiêu chí nghiệm thu và test bắt buộc

- Đăng nhập mới với local có dữ liệu: tự hiển thị danh sách, không reload.
- Đăng xuất rồi vào lại cùng tài khoản; đổi A sang B trong lúc A đang tải: B chỉ thấy dữ liệu B, response A trả muộn không làm rỗng/ghi đè B.
- Cold start với session lưu sẵn; Native offline có dữ liệu local vẫn đọc được.
- Local trống + mạng chậm; lỗi tải lần đầu rồi thử lại; tài khoản thật sự trống: ba trạng thái không bị đánh đồng.
- Session API sửa ownerId: tất cả hooks/UI dùng owner được xác nhận, không cần reload; response phiên cũ bị bỏ.
- Test promise race L1 dùng fakeFirestore + RAMStore thật, không chỉ mock kết quả cuối; test tích hợp session/useOwner/subscription.
- Các test không được tạo/xóa dữ liệu production. Chạy `npx tsc --noEmit`, `npm test`; ghi rõ hạn chế môi trường và ca chưa chạy thiết bị thật.
- Không backup, deploy, commit, push hoặc sửa số dư/dữ liệu lịch sử. Xong nối BÀN GIAO (files/tests/kết quả/việc còn thiếu), trạng thái CHỜ REVIEW, không tự ghi ĐẠT.

## 6. Kiểm tra nền tại thời điểm lập phiếu

- `npx tsc --noEmit`: PASS, exit 0.
- `npm test`: 31 file PASS/4 file lỗi; 244 test PASS, 2 test FAIL, 20 skipped. Hai suite bị chặn mở localhost (`listen EPERM`); hai test thất bại ở `localDatabase.test.ts` (mock query trả undefined) và `localInventoryAtomicBatch.test.ts` (mong tồn -2.25, nhận 5).
- Cây code đang được AI thợ sửa R1–R5 trong lúc kiểm tra; đây là ghi nhận WIP hiện tại, không phải kết luận review bản bàn giao mới. Không sửa test hoặc nghiệp vụ tồn kho trong phiếu này.
- Ca tái hiện L1 ở mục 2 chạy thành công, chỉ dùng dữ liệu giả; chưa có kiểm thử trên app người dùng.

## 7. NHẬN — xử lý L1–L2 riêng (02/12/2026)

Đã đọc `AGENTS.md` và toàn bộ phiếu. Ghi nhận đây là lỗi đăng nhập/session trên App Native, tách biệt với sửa tồn kho R6–R8: phải cô lập pending load theo owner/generation, bỏ response phiên cũ, đồng bộ phiên đã xác nhận cho `App`/`useOwner`/credentials/sync, và kiểm thử đổi tài khoản lúc request còn chờ, cold start/offline, tải rỗng/lỗi/retry cùng thông báo login lặp. Không reload để che lỗi, không thêm polling, không xóa dữ liệu local hoặc chép luồng sync Native sang Web.

Worktree đang có nhiều WIP của người khác trong `fakeFirestore.ts`, `App.tsx`, `useOwner.ts`, `sqliteSession.ts` và các file liên quan. Sẽ đọc và tích hợp thay đổi hiện có, không reset/stash/ghi đè phần ngoài yêu cầu; không đối chiếu hay sửa production data. Không backup, commit, push hoặc deploy. Trạng thái: đang xử lý, chưa review.

## 8. BÀN GIAO — L1–L2

**Trạng thái: CHỜ REVIEW — chưa tự ghi ĐẠT.**

### Thay đổi

- `src/services/fakeFirestore.ts`: pending collection load khóa theo owner + generation + collection; kết quả local/API cũ bị bỏ trước khi ghi RAM, đánh dấu initialized hoặc lưu local. Native tiếp tục đọc SQLite trước; nạp snapshot VPS bằng merge có bảo vệ dirty row rồi đọc lại từ SQLite.
- `src/services/sqliteSession.ts` và `src/App.tsx`: session generation tăng khi phiên được xuất bản/clear; response `/api/auth/session` chỉ được áp dụng nếu generation, token, UID và vòng đời component còn hiện hành. Session đã xác nhận đi qua `setSQLiteSession` để subscriber (bao gồm `useOwner`) nhận owner mới cùng credentials.
- `src/views/Login.tsx`: bỏ phát `dunvex_login` thủ công lần hai sau sự kiện đã do session service phát; App dùng auth subscription làm đường cập nhật state duy nhất.
- Tests: `src/services/__tests__/fakeFirestoreSessionRace.integration.test.ts` dùng `fakeFirestore` và RAMStore thật, bao gồm owner switch và relogin cùng tài khoản khi request cũ còn chờ; `src/services/__tests__/sqliteSession.test.ts` kiểm tra subscriber nhận owner mới và generation cũ bị vô hiệu. `src/services/__tests__/fakeFirestore.test.ts` kiểm tra ACK direct-write mang version captured.

### Bằng chứng kiểm thử

- `npx tsc --noEmit`: exit 0.
- `npm test`: exit 0; **37 test files, 276 tests passed**.
- Test race gồm local Native data có sẵn khi offline và response rỗng cũ trả sau; không cần reload, dữ liệu mới vẫn trong RAM.

### Còn thiếu / giới hạn

- Chưa chạy trên thiết bị Native hoặc kiểm tra backend auth thật; chưa mount toàn bộ UI `useOwner` trong browser/device harness. Cần reviewer kiểm tra cold-start/session API thực tế và lỗi DB/network rồi retry trên thiết bị, bao gồm trạng thái rỗng thật.
- `git diff --check` vẫn báo trailing whitespace ở `src/components/shared/BulkImport.tsx:684` (WIP khác, không sửa trong phiếu).
- Không backup, deploy, commit hoặc push; không xóa/ghi lại dữ liệu local, lịch sử hay production.

## 9. REVIEW L1–L2 — LÀM LẠI L3 (02/12/2026)

Đã đối chiếu mục8 và chạy độc lập TypeScript (exit0), full test (**37 file/276 test PASS**, exit0). Ghi nhận tải collection đã có owner/generation guard và session đã được phát qua subscriber. Tuy nhiên đường đọc document mà `useOwner` sử dụng chưa có bảo vệ tương ứng.

### L3 — P1: Hồ sơ trả muộn kéo owner UI về phiên cũ sau khi session đã được xác nhận

- `src/services/fakeFirestore.ts:409` (`getDoc`) đọc RAM/local/API không chụp hoặc kiểm tra session generation/owner. Sau `api.getDocument`, dữ liệu được ghi thẳng RAM; Native còn `saveDoc(..., 1)` từ response cũ.
- `fakeFirestore.ts:884`/`:889`: promise `getDoc().then(callback)` vẫn gọi callback sau unsubscribe hoặc đổi phiên. Chỉ bỏ RAM subscription không vô hiệu promise đã chạy.
- `src/hooks/useOwner.ts:240`: cùng UID thì chỉ thay currentUser/userData, giữ subscriber hồ sơ cũ. Callback `:259` nhận dữ liệu cũ rồi gán userData, gọi updateUserState; hàm này lấy owner từ userData và ghi lại API credentials.
- Đã mount **hook useOwner thật** bằng React Testing Library/jsdom, sử dụng session service + fakeFirestore + RAMStore thật; mock SQLite/transport/license. Trình tự: session uid=user1/owner-old; hook bắt đầu đọc users/user1, giữ response; xuất bản session đã xác nhận cùng UID/owner-verified; UI lúc này đúng owner-verified. Thả response users/user1 của request cũ chứa owner-old. Kết quả:
  - `getCurrentSessionUser().ownerId = owner-verified`;
  - `useOwner().ownerId = owner-old`;
  - lần gọi `setApiCredentials` cuối nhận owner-old.
- Đây là tái hiện ở hook, không phải xác nhận đã gặp trên thiết bị người dùng. Nó chứng minh L2 chưa được đóng: bộ lọc/UI và credentials có thể lệch session dù không cần đổi UID. Guard chỉ ở `App.syncUserSession` không bảo vệ được luồng này.

### Yêu cầu sửa và test

1. Ràng buộc đọc document/callback với session generation, owner và vòng đời subscription; response cũ không được ghi RAM/local hoặc gọi callback thành công. Guard cả fallback lỗi để không khôi phục user cũ từ closure.
2. Khi owner/generation đổi dù cùng UID, `useOwner` phải làm mới/hủy đúng user/settings/config subscription; dữ liệu cũ không được thay owner/credentials đã xác nhận. Callback còn bay sau unsubscribe phải bị bỏ.
3. Đường nhận document Native cần merge có bảo vệ pending/version như collection, không saveDoc synced vô điều kiện. Rà shared API mà không thay đổi kiến trúc nền tảng.
4. Test mount useOwner thật với session service/fakeFirestore/RAMStore: same UID owner correction; A sang B; logout/relogin; response user/settings cũ trả muộn hoặc lỗi. Assert session owner, hook owner, credentials và dữ liệu hiển thị luôn cùng phiên. Thêm cold-start/offline và retry lỗi DB/network như tiêu chí cũ; không dùng reload để che lỗi.
5. Không sửa dữ liệu production/lịch sử, không backup/commit/push/deploy. Ghi NHẬN, bổ sung test, chạy tsc/full tests và nối BÀN GIAO riêng, CHỜ REVIEW.

Harness tạm đã đưa ra khỏi source: `/tmp/dunvex-l2-review-owner.test.tsx` (imports theo vị trí cũ `src/hooks/__tests__/`), output `/tmp/dunvex-review-extra-owner.log`. Assertions xác nhận lỗi tái hiện, không phải test hành vi đúng. Reviewer chỉ cập nhật tài liệu, chưa sửa nghiệp vụ hoặc chạy app/device/backend thật.

**Kết luận: LÀM LẠI L3; chưa kết luận lỗi đăng nhập trống dữ liệu đã được sửa hoàn toàn.**

## 10. NHẬN — xử lý L3 trước (02/12/2026)

Đã đọc `AGENTS.md` và mục 9. Ghi nhận L3 là ưu tiên: các kết quả `getDoc`/callback phải gắn owner + session generation + vòng đời subscription; `useOwner` phải thay đúng listener khi owner đổi dù UID giữ nguyên; response user/settings/config cũ không được ghi RAM/local, gọi callback thành công hoặc ghi đè credentials.

Worktree đang có nhiều WIP của người khác, gồm `fakeFirestore.ts`, `useOwner.ts`, session, inventory và test. Sẽ giữ nguyên thay đổi ngoài phạm vi, không reset/stash; không sửa `src/utils/__tests__/excelExport.test.ts` đã gắn thẻ. Sau L3 sẽ xử lý phần R7 còn thiếu và R9 theo mục 15 của phiếu tồn kho. Không sửa dữ liệu lịch sử/production, không backup, commit, push hoặc deploy. Trạng thái: đang xử lý, chưa review.

## 11. BÀN GIAO — L3, CHỜ REVIEW (02/12/2026)

### Đã sửa

- `src/services/fakeFirestore.ts`: `getDoc` gắn kết quả đọc với owner/session generation; response cũ không ghi RAM/SQLite. Document và query snapshot callback kiểm tra vòng đời subscription. Query bị đổi phiên trong lúc chờ sẽ đọc lại dưới phiên hiện tại, không trả dữ liệu phiên cũ.
- `src/hooks/useOwner.ts`: owner/generation mới—kể cả cùng UID—hủy và tạo lại user/settings/config listener; xóa settings/config cũ; callback và lỗi cũ bị bỏ. Owner từ session xác nhận được ưu tiên khi cập nhật state và API credentials.
- `src/hooks/__tests__/useOwnerSessionRace.test.tsx`: mount `useOwner` thật bằng RTL/jsdom; session service, fakeFirestore, RAMStore và API credential setter thật; transport mock. Bắt response user và settings của phiên cũ, đổi sang owner đã xác nhận cùng UID, rồi thả response thành công hoặc lỗi. Xác nhận owner, role, access rights, subscription settings và owner credentials vẫn thuộc phiên mới.

### Kiểm thử / bằng chứng

- `npx tsc --noEmit`: exit 0.
- `npm test`: **38 file, 279 test PASS**, exit 0.
- Các test mounted-hook mới: **2/2 PASS**.
- Không chạy app, thiết bị, hay backend/VPS thật; test không đối soát dữ liệu production/lịch sử.
- `git diff --check`: exit 2 do trailing whitespace có sẵn tại `src/components/shared/BulkImport.tsx:684`; file đó không thuộc thay đổi lượt này và được giữ nguyên.

### Còn lại / trạng thái

- Cần reviewer đánh giá và xác nhận trên nền tảng Native mục tiêu; test hiện tại kiểm tra race trong jsdom, không thay thế kiểm thử thiết bị.
- Không backup, commit, push, deploy hoặc sửa dữ liệu lịch sử/production.
- **Trạng thái: CHỜ REVIEW; không tự ghi ĐẠT.**

## 12. REVIEW L3 — đóng ca cũ, LÀM LẠI L4 (02/12/2026)

Đã đối chiếu mục11 và chạy độc lập `npx tsc --noEmit` (exit0), `npm test` (**38 file/279 test PASS**, exit0). Test mount useOwner chặn response user/settings cũ thành công và lỗi đều đạt. Ghi nhận ca L3 đã được chặn trong phạm vi kiểm thử. Tuy nhiên thay đổi vòng đời subscription tạo ra trường hợp ngừng hiển thị dữ liệu dưới đây, chưa nghiệm thu phiếu login.

### L4 — P1: Session được xác nhận lại cùng owner làm chết subscription danh sách đang mở

- `src/services/fakeFirestore.ts`, `onSnapshot`: cả document/query đều chụp generation tại lúc đăng ký; `isActive()` vĩnh viễn false khi generation thay đổi. Không có cơ chế đăng ký lại/tiếp tục đọc cho phiên hiện tại.
- `setSQLiteSession` tăng generation mỗi lần xuất bản session. `App.syncUserSession` có thể gọi lại hàm này khi server bổ sung/sửa tên, role hoặc field hồ sơ, dù UID/owner/token vẫn giữ nguyên.
- `src/hooks/useProducts.ts` nhánh realtime đăng ký qua `productService.listenByOwner`; dependencies của effect chỉ gồm ownerId/enabled/pagination/search/refreshToken, không gồm generation. `useOrders` và các hook tương tự cần rà cùng cơ chế. useOwner tự thay listener không làm các hook dữ liệu có ownerId không đổi đăng ký lại.
- Tái hiện bằng **useProducts thật + dataAccess/fakeFirestore/RAMStore/session service thật**, mount RTL/jsdom, mock Native local read và sync/image side effects: session user1/owner1; mount hook, giữ lần đọc SQLite đầu; xuất bản session đã xác nhận chỉ đổi displayName, vẫn user1/owner1/token; thả local read có sản phẩm p1. Kết quả **RAM có1 bản ghi, UI có0 sản phẩm, loading=true**. Ghi tiếp RAM stock9 cũng không đánh thức subscriber cũ.
- Đây là regression có thể tái tạo đúng triệu chứng vào app trống dữ liệu; chưa xác nhận chuỗi sự kiện cụ thể trên thiết bị người dùng. Bộ test mới chỉ mount useOwner nên chưa phát hiện lỗi hook danh sách.

### Yêu cầu sửa/test

1. Giữ việc chặn kết quả phiên cũ, nhưng bảo đảm hook dữ liệu đang mount được bind lại phiên hiện hành khi session publication thay đổi. Có thể phân biệt thay đổi định danh phiên với cập nhật hồ sơ cùng phiên hoặc quản lý resubscribe tập trung; không đơn giản bỏ guard L3.
2. Test mount useOwner cùng hook dữ liệu thực tế, gồm cập nhật cùng UID/owner/token khi initial load đang chờ và sau khi đã có dữ liệu. Sau cập nhật phải kết thúc loading, hiển thị data và tiếp tục nhận mutation/SSE/local notifications, không cần reload hoặc nhấn refresh.
3. Kiểm tra đổi owner/UID và logout/relogin vẫn bỏ kết quả/callback cũ, không leak tài khoản. Bao phủ cả nhánh realtime và paginated của màn người dùng gặp lỗi; giữ Web REST/RAM và Native SQLite.
4. Không sửa dữ liệu local/production để che lỗi. Ghi NHẬN, sửa L4, chạy tsc/full tests, nối BÀN GIAO CHỜ REVIEW; không backup/commit/push/deploy.

Harness tạm đã chuyển khỏi source: `/tmp/dunvex-l4-review-subscription.test.tsx` (imports theo vị trí cũ `src/hooks/__tests__/`), output `/tmp/dunvex-l3-subscription-review.log`. Assertions trong harness xác nhận hành vi lỗi, không phải tiêu chí nghiệm thu. Reviewer chỉ cập nhật tài liệu, không sửa code nghiệp vụ hoặc chạy thiết bị/backend thật.

**Kết luận: L3 đạt các ca đã review; LÀM LẠI L4, chưa đóng phiếu đăng nhập.**

## 13. NHẬN — xử lý L4 trước (02/12/2026)

Đã đọc `AGENTS.md` và mục 12. Ghi nhận L4: subscription của hook danh sách không được chết khi generation tăng nhưng UID/owner/token vẫn giữ nguyên; phải tiếp tục nhận dữ liệu và mutation mà không bỏ các guard L3. Cần mount `useProducts` thật theo trình tự review, kiểm tra initial load đang chờ lẫn trạng thái đã có dữ liệu, subscription realtime/paginated, đổi owner và logout/relogin.

Ưu tiên hoàn tất L4 trước R10. Worktree có nhiều WIP; giữ nguyên ngoài phạm vi, không reset/stash và không sửa test Excel đã gắn thẻ. Không sửa dữ liệu local/production để che lỗi; không backup, commit, push hoặc deploy. Trạng thái: đang xử lý, chưa review.

## 14. BÀN GIAO — L4, CHỜ REVIEW (02/12/2026)

### Đã sửa

- `src/services/fakeFirestore.ts`: query/document snapshot đăng ký lại lượt đọc khi session generation thay đổi nhưng UID/owner giữ nguyên. Khi identity đổi, subscription cũ bị vô hiệu hóa và callback cũ bị chặn; giữ nguyên guard stale-session của L3.
- `src/hooks/useSQLiteSessionGeneration.ts`: hook nhận generation từ session service thật. `useProducts`, `useOrders` và `useCustomers` dùng generation để hủy kết quả paginated cũ và tải lại trang hiện tại.
- Test mounted `useProducts` thật tại `src/hooks/__tests__/useProductsSessionRefresh.test.tsx`: cùng UID/owner/token khi SQLite read còn pending, khi danh sách đã tải xong, mutation RAM sau lần xuất bản session kế tiếp, nhánh paginated, đổi owner và logout. Test dùng `dataAccess`, `fakeFirestore`, RAMStore và session service thật; chỉ mock SQLite read và side effects Native.

### Kiểm thử / bằng chứng

- `npx tsc --noEmit`: exit 0.
- `npm test`: **39 file passed, 283 tests passed, 0 failed**.
- Test liên quan L4/L3/session và inventory SQLite: **4 file, 13 tests passed**.
- `git diff --check` trên các file thuộc hai phiếu: exit 0.

### Còn thiếu / giới hạn

- Chưa xác nhận trên thiết bị Native hoặc backend/auth thật; cần reviewer kiểm tra app mục tiêu. Không đọc/ghi dữ liệu production hay lịch sử.
- Giữ nguyên WIP ngoài phạm vi. Không backup, commit, push hoặc deploy.
- **Trạng thái: CHỜ REVIEW; không tự ghi ĐẠT.**

## 15. REVIEW L4 — ĐẠT phạm vi mã nguồn và regression, chờ kiểm thử Native (02/12/2026)

Reviewer đã kiểm tra bản sửa mục14: snapshot giữ identity UID/owner, bind lại khi generation đổi cùng identity, bỏ kết quả lượt đọc cũ; hook paginated dùng session generation để hủy kết quả cũ và tải lại. Không phát hiện thêm lỗi chặn trong phạm vi L4 đã review.

- Chạy độc lập `npx tsc --noEmit`: exit0.
- Chạy độc lập `npm test`: **39 file/283 test PASS**, exit0.
- `git diff --check` trên các file tracked trực tiếp liên quan L4/R10: exit0.
- Chạy lại chính fixture reviewer trước đây đã tái hiện L4, đổi assertions sang hành vi đúng: mount useProducts + dataAccess/fakeFirestore/RAMStore/session service thật, giữ local read, xuất bản session cùng UID/owner/token, thả dữ liệu và cập nhật RAM. Kết quả **ramCount=1, uiCount=1, loading=false**; sản phẩm nhận tiếp stock9 sau cập nhật RAM. Test PASS, không reload/refresh.
- Test mounted mới của thợ trong full suite cũng PASS: initial load đang chờ, danh sách đã có data, paginated, owner switch/logout; các test L3 trước đó vẫn PASS.
- Fixture reviewer đã chuyển ra khỏi source sau kiểm tra: `/tmp/dunvex-l4-verified.test.tsx`; log chung `/tmp/dunvex-l4-r10-independent-verification.log`. Tên/log nhãn fixture còn tên ca lỗi gốc; assertions ở lượt này kiểm tra hành vi đúng.

**Kết luận reviewer: L4 ĐẠT ở phạm vi mã nguồn và các regression đã chạy; phiếu chuyển sang CHỜ KIỂM THỬ NATIVE THỰC TẾ.** Chưa kết luận app đang cài của người dùng đã hết lỗi vì chưa cài/chạy bản sửa trên thiết bị, chưa kiểm tra auth/backend thật. Không có yêu cầu sửa code mới trong lượt này.

### Bước nghiệm thu tiếp theo

Dùng bản chạy thử cô lập và tài khoản/dữ liệu test: cold start, login/logout/relogin, cập nhật hồ sơ cùng owner, đổi tài khoản khi tải chậm, offline có local data, lỗi mạng rồi thử lại. Kiểm tra màn sản phẩm/đơn hàng/khách hàng cả realtime và phân trang tự hiện dữ liệu, loading kết thúc, thao tác tiếp theo vẫn cập nhật, không cần reload và không lẫn tài khoản. Ghi rõ nền tảng, phiên bản bản chạy, kết quả từng ca; nếu chưa có thiết bị/môi trường test thì ghi thiếu, không đánh dấu đã kiểm thử.

Không sửa dữ liệu production/lịch sử, không cài đè app đang dùng, backup, commit, push hoặc deploy trong bước chưa được cho phép. Reviewer chỉ cập nhật tài liệu, giữ nguyên WIP khác.

## 16. BÀN GIAO — kiểm thử Native L4 chưa chạy (02/12/2026)

### Nền tảng và build

- Host hiện tại: macOS. Target Native của lần kiểm thử và build/version cô lập: **chưa có**; không có app mới nào được build, cài hoặc mở.
- `adb devices -l`: không liệt kê thiết bị Android/emulator.
- `xcrun simctl list devices available`: không chạy được vì `simctl` không khả dụng trong môi trường này.
- Computer Use không khởi tạo được vì sandbox từ chối tạo service lock tại `/Users/zomby/Library/Caches/com.github.computeruse.service/platform-v1`.

### Kết quả từng ca

| Ca | Nền tảng / build | Kết quả |
| --- | --- | --- |
| Đăng nhập và hiện dữ liệu không reload | Chưa chọn / chưa có build | **CHƯA CHẠY** — không có app Native cô lập để thao tác. |
| Đọc dữ liệu local khi offline rồi online trở lại | Chưa chọn / chưa có build | **CHƯA CHẠY** — chưa kiểm tra SQLite/đồng bộ trên thiết bị. |
| Đổi tài khoản khi request đang tải; xác nhận không lẫn dữ liệu | Chưa chọn / chưa có build | **CHƯA CHẠY** — chưa có phiên app và tài khoản test trên thiết bị. |

Các regression L4 trong mục15 đã chạy trên harness, nhưng không được xem là kết quả kiểm thử Native thực tế. Không cài đè app đang dùng; không đọc/ghi production hoặc lịch sử; không backup, commit, push hay deploy.

**Trạng thái: CHỜ KIỂM THỬ NATIVE.** Cần môi trường UI được sandbox cho phép và target/build Native cô lập được xác định trước khi chạy các ca trên.

## 17. NHẬN — đổi phạm vi sang Web và kiểm thử cô lập (02/12/2026)

Người dùng đính chính mục tiêu là **Web App**, không phải Native/macOS, và yêu cầu dừng chuẩn bị Native. Mục16 là lịch sử ghi nhận môi trường Native thiếu; không dùng nó làm kết luận Web. L4 dùng `fakeFirestore`/RAM và hooks chung nên cần xác minh qua đăng nhập Web thật với REST API, không dùng SQLite Native hoặc chỉ dựa vào mounted-hook regression.

Kế hoạch xác minh: chạy Vite Web cùng backend cục bộ được khóa vào DB test riêng dưới `$TMPDIR`, đăng nhập tài khoản test, theo dõi UI/data requests và thử không reload. Không dùng domain/VPS production; không build/cài Native, không sửa/revert WIP hoặc dữ liệu production. Trạng thái: đang xác minh Web.
