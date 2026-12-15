# TASK — Sửa lỗi không cho xoá / ngắt kết nối Telegram trong Cài đặt (2026-12-15)

## 0. Prompt giao thợ

> Xem phần **Prompt giao AI thợ** ở cuối câu trả lời hoặc copy trực tiếp đoạn dưới đây:

```text
Làm phiếu `docs/TASK_NGAT_KET_NOI_XOA_TELEGRAM_2026-12-15.md`.
Đọc kỹ toàn bộ phiếu từ §1 đến §4 trước khi sửa bất kỳ file nào.
Bước 0 bắt buộc: kiểm tra `git status --short` và `git diff --stat` trên các file đích (`server/routes/setup-telegram.js`, `server/telegram-helper.js`, `server/routes/telegram-notify.js`, `server/routes/cron-eod.js`, `server/routes/order-webhook.js`, `src/views/AppSettings.tsx`, `src/components/admin/NexusConfigTab.tsx`). Nếu cây chính đang có diff chưa commit ở `cron-eod.js` / `order-webhook.js` / `NexusConfigTab.tsx`, phải giữ nguyên các thay đổi đó, chỉ bổ sung đúng phạm vi của phiếu (không revert/xoá diff cũ) — hoặc hỏi lại nếu thấy xung đột.
Thực hiện đủ các hạng mục trong §2, chạy đủ Acceptance Checks trong §3 (`npx tsc --noEmit`, `npm test`, và `node --test server/telegram-helper.test.js` + test mới cho `setup-telegram`), ghi báo cáo kết quả vào §5 của chính file phiếu này.
Tuân thủ tuyệt đối `AGENTS.md`: không tự ý commit, không push, không deploy, không backup, không đụng file SQLite production trên VPS, không rò rỉ tính năng App sang Web, không thêm interval/listener gây lag Web. Dừng ở trạng thái CHỜ REVIEW.
```

---

## 1. Bối cảnh & Nguyên nhân gốc (Đã kiểm code 2026-12-15)

Người dùng phản ánh: trong phần **Cài đặt**, các mục kết nối Telegram **cứ bắt phải bật hoặc nhập/thay token mới**, trong khi người dùng muốn **xoá hẳn cấu hình Telegram để ngừng nhận thông báo vào Telegram** thì hệ thống **không cho xoá** hoặc xoá xong vẫn bị giữ lại / vẫn báo.

Qua kiểm tra toàn bộ frontend + backend, có **4 nguyên nhân gốc** liên kết với nhau:

### 1.1. Backend `server/routes/setup-telegram.js` (Dòng 19–64)
1. **Ép phải bật API Key (`enabled === true`) mới cho lưu/xoá Telegram**:
   - Dòng 20:
     ```js
     const keyDoc = apiKeys.find(k => (k.ownerId === ownerId || k.id === ownerId) && k.enabled === true);
     if (!keyDoc) return res.status(403).json({ error: "API key not found for this owner" });
     ```
   - Khi người dùng tắt công tắc API Key (`apiEnabled = false`) hoặc chưa tạo/bật API Key, bấm Lưu để xoá Telegram lập tức bị lỗi `403: "API key not found for this owner"`.
2. **Ép phải nhập token mới nếu token cũ đã hỏng / hết hạn**:
   - Nếu ô `botToken` vẫn còn token cũ (ví dụ người dùng chỉ muốn tắt các công tắc thông báo hoặc chỉ xoá Chat ID), server chạy nhánh `if (botToken)` → gọi `https://api.telegram.org/bot${botToken}/setWebhook` → Telegram trả lỗi `Unauthorized` → server trả `400: Lỗi từ Telegram: ...` và **không lưu**.
3. **Nhánh xoá (`else`) có thể chết giữa chừng nếu `deleteWebhook` lỗi mạng hoặc token đã thu hồi**:
   - Dòng 53–61:
     ```js
     if (keyDoc.telegramBotToken) {
       await fetch(`https://api.telegram.org/bot${keyDoc.telegramBotToken}/deleteWebhook`);
       db.update('api_keys', keyDoc.id, { ... });
     }
     ```
   - `fetch(.../deleteWebhook)` **không bọc `try/catch` và không có timeout** → nếu Telegram API timeout / lỗi mạng, request throw lỗi `500` và **không chạy `db.update`** để xoá token trong DB.
   - Ngoài ra, nếu `keyDoc.telegramBotToken` đã rỗng nhưng `telegramChatId` / `telegramGroupChatId` vẫn còn giá trị, nhánh `if (keyDoc.telegramBotToken)` bị bỏ qua nên Chat ID cũng không được xoá.
4. **Chỉ xoá trên 1 bản ghi `api_keys` duy nhất, bỏ sót bản ghi trùng & `settings/{ownerId}`**:
   - Dự án từng tồn tại bản ghi `api_keys` trùng cho cùng 1 `ownerId` (1 doc có `id === ownerId`, 1 doc có auto-ID với `ownerId === owner.ownerId` — xem comment `TG-03`) và nguồn fallback `settings/{ownerId}` trong `resolveTelegramCredentials`.
   - `setup-telegram.js` dùng `apiKeys.find(...)` nên chỉ xoá trên **bản ghi đầu tiên**; bản ghi trùng hoặc `settings/{ownerId}` vẫn còn `telegramBotToken` / `telegramGroupChatId` → **hệ thống vẫn tiếp tục bắn thông báo Telegram**, và khi tải lại Cài đặt, `AppSettings.tsx` (đọc `doc(db, 'api_keys', owner.ownerId)`) lại hiện ra token cũ.

### 1.2. Frontend `src/views/AppSettings.tsx` (Dòng 28–31, 77–96, 167–237, 664–885)
1. **Chặn thao tác Telegram nếu chưa có API Key**:
   - Dòng 168: `if (!apiKey) { showToast('Vui lòng tạo API Key trước', 'error'); return; }`
   - Dòng 868: nút Lưu bị `disabled={savingTelegram || !apiKey}`.
2. **Không có nút "Xoá / Ngắt kết nối Telegram"** và **không có công tắc tổng Bật/Tắt thông báo Telegram** độc lập với API Key:
   - Hiện chỉ có 2 nút `Lưu cấu hình` và `Test kết nối`, người dùng không có cách rõ ràng để xoá kết nối và dừng toàn bộ thông báo Telegram mà không ảnh hưởng đến API Key / Order Webhook.
3. **Tải dữ liệu lệch bản ghi & không cập nhật lại state sạch sau khi xoá**:
   - Dòng 79 chỉ đọc `getDoc(doc(db, 'api_keys', owner.ownerId))`, không đồng bộ nếu credentials nằm ở bản ghi `api_keys` khác cùng `ownerId`.

### 1.3. Luồng gửi thông báo backend vẫn lén gửi khi đã xoá / tắt
1. **`server/telegram-helper.js`**:
   - `resolveTelegramCredentials(ownerId)` (dòng 85–86) tự động fallback sang `settings/{ownerId}` nếu `api_keys` không có token → nếu không xoá sạch ở `settings/{ownerId}` (hoặc không tôn trọng cờ `telegramEnabled === false`), thông báo vẫn tiếp tục bắn!
   - `dispatchNotification` (dòng 108–109) chỉ kiểm tra `keyDoc.enabled === false` và `notifyNewOrder === false`, **chưa kiểm tra cờ tổng `telegramEnabled === false`** → các thông báo như thùng rác (`trash_moved`, `trash_purge`, `trash_restore`, `trash_auto_purge`), duyệt đơn (`approval_decision`), `generic` vẫn gửi dù người dùng đã tắt hết 6 công tắc.
2. **`server/routes/telegram-notify.js`**:
   - Chưa kiểm tra `keyDoc.telegramEnabled === false`.
   - Khi Telegram đã được ngắt kết nối (không có token/chatId), các sự kiện tự động từ UI (đơn hàng, chấm công, check-in, thu nợ, nghỉ phép) gọi `/api/telegram-notify` đang nhận `403` liên tục và spam console warning. Cần phân biệt giữa gọi test (`isTest === true` hoặc `eventType === 'test'`) và gọi thông báo tự động (trả `200 { success: true, skipped: true }` khi đã tắt/chưa cấu hình).
3. **`server/routes/cron-eod.js`** (dòng 90, 115–118) & **`server/routes/order-webhook.js`** (dòng 478–495):
   - Chưa kiểm tra `keyDoc.telegramEnabled !== false`.
   - `cron-eod.js` duyệt toàn bộ `allKeys` không gom theo `ownerId`, dễ gửi sót/gửi trùng nếu có bản ghi trùng.

### 1.4. Super Admin Telegram tại `src/components/admin/NexusConfigTab.tsx` (Dòng 76–114, 324–411)
1. **Không xoá được `nexus_agent_webhook_url` về rỗng**:
   - Dòng 77 dùng toán tử `||` fallback về URL hardcode `'https://34-169-201-51.sslip.io/webhook/nexus-agent'`. Khi người dùng xoá trống và lưu `""`, lần mở sau lại tự điền lại URL cũ.
2. **Lưu cấu hình bị lỗi `401` âm thầm (không lưu được vào DB)**:
   - Dòng 99: `fetch(apiUrl('/api/data/system_config/main'), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, ... })` **thiếu header `Authorization: Bearer ${token}`** và **không kiểm tra `res.ok`**! Server trả `401 Unauthorized` nhưng UI vẫn báo `"Đã lưu cấu hình Super Admin AI Agent & Telegram thành công!"`, khiến `nexus_agent_chat_id` cũ vẫn còn nguyên trong DB.
3. **Thiếu nút "Xoá / Ngắt kết nối"** để xoá nhanh cả URL và Chat ID Super Admin.

---

## 2. Phạm vi & Yêu cầu kỹ thuật chi tiết

> **Phạm vi nền tảng (`AGENTS.md`)**: Nghiệp vụ cài đặt chung + backend server → áp dụng cho **cả Web và App**. Giữ Web luôn là Thin Client nhẹ nhàng: không thêm `setInterval`, không thêm `focus`/`visibilitychange` listener, không đụng IndexedDB hay code native-only.

### 2.1. Backend — `server/routes/setup-telegram.js`
1. **Cho phép xác thực linh hoạt (không bắt buộc bật API Key)**:
   - Hỗ trợ xác thực qua `Authorization: Bearer <sessionToken>` (dùng `resolveSession` từ `../auth-session.js`, kiểm tra quyền chủ xưởng / admin hoặc super admin; suy ra `effectiveOwnerId` an toàn) **HOẶC** qua `x-api-key` (giữ tương thích ngược nếu có caller cũ).
   - **Bỏ điều kiện `&& k.enabled === true`** khi tìm bản ghi `api_keys` của `ownerId`. Tìm **TẤT CẢ** bản ghi `api_keys` thuộc `ownerId` (`k.ownerId === ownerId || k.id === ownerId`).
2. **Hỗ trợ hành động `disconnect: true` (hoặc `action: 'disconnect'`) tường minh + trường hợp `botToken` rỗng**:
   - Khi `disconnect === true` **HOẶC** `!cleanBotToken`:
     - Thu thập mọi `telegramBotToken` khác rỗng từ tất cả bản ghi `api_keys` của `ownerId` và từ `settings/{ownerId}` (nếu có).
     - Gọi `deleteWebhook` cho từng token (nếu có) **bọc trong `try/catch` với `AbortSignal.timeout(5000)`** — nếu Telegram API lỗi/timeout/401 chỉ `console.warn` và **VẪN TIẾP TỤC XOÁ DB**, tuyệt đối không chặn người dùng xoá!
     - Cập nhật **TẤT CẢ** bản ghi `api_keys` thuộc `ownerId`:
       ```js
       {
         telegramBotToken: '',
         telegramChatId: '',
         telegramGroupChatId: '',
         telegramEnabled: false,
         updatedAt: new Date().toISOString(),
       }
       ```
     - Nếu `db.get('settings', ownerId)` tồn tại và có `telegramBotToken` / `telegramChatId` / `telegramGroupChatId`: xoá sạch các trường đó trên `settings/{ownerId}` luôn (`telegramBotToken: ''`, `telegramChatId: ''`, `telegramGroupChatId: ''`, `telegramEnabled: false`) để không bao giờ bị fallback lại token cũ.
     - Không yêu cầu phải có bản ghi `api_keys` sẵn mới trả thành công: nếu không có bản ghi nào thì vẫn trả `200 { success: true, disconnected: true, message: "Đã ngắt kết nối và xoá cấu hình Telegram." }`.
3. **Hỗ trợ lưu công tắc tổng `telegramEnabled` (boolean) mà không ép gọi `setWebhook` khi đang TẮT**:
   - Khi `telegramEnabled === false` (người dùng chỉ muốn tạm tắt thông báo Telegram mà vẫn giữ lại hoặc xoá token):
     - **KHÔNG gọi `setWebhook`** lên Telegram (tránh lỗi token cũ hỏng chặn lưu).
     - Lưu `telegramEnabled: false` và các cờ `notify*` lên bản ghi `api_keys` (và đồng bộ `telegramEnabled: false` cho các bản ghi `api_keys` trùng nếu có).
   - Khi `telegramEnabled !== false` và có `cleanBotToken`:
     - Nếu không có `cleanChatId`: trả `400` rõ ràng (`"Vui lòng nhập Chat ID nhóm hoặc cá nhân để nhận thông báo Telegram"`).
     - Chỉ gọi `setWebhook` khi `cleanBotToken` thực sự thay đổi so với token đang lưu hoặc khi chuyển từ tắt sang bật (có `AbortSignal.timeout(10000)`).
     - Nếu `ownerId` chưa có bản ghi `api_keys` nào: tạo bản ghi `api_keys` với `id: ownerId`, `ownerId`, `enabled: false` (không tự bật API Webhook ngoài ý muốn), `telegramEnabled: true`, `telegramBotToken`, `telegramChatId`/`telegramGroupChatId`, và các cờ `notify*`.
     - Nếu `ownerId` có nhiều bản ghi `api_keys` trùng: cập nhật thống nhất trên bản ghi chính và dọn `telegramBotToken`/`telegramChatId`/`telegramGroupChatId` trên các bản ghi trùng còn lại (hoặc đồng bộ nhất quán) để `AppSettings.tsx` và `resolveTelegramCredentials` luôn thấy cùng 1 dữ liệu.
4. **Thêm endpoint `GET /api/setup-telegram` (hoặc trả cấu hình trong response)** (khuyến nghị):
   - Cho phép `AppSettings.tsx` tải đúng trạng thái Telegram thực tế từ server (dùng chung logic `resolveTelegramCredentials`), tránh lệ thuộc vào 1 doc ID duy nhất `api_keys/{ownerId}` trên client.
   - Đảm bảo không bao giờ lộ token trong error log (`safeErrorMessage`).

### 2.2. Backend — Chặn triệt để mọi luồng gửi Telegram khi đã xoá / tắt
1. **`server/telegram-helper.js`**:
   - Trong `resolveTelegramCredentials(ownerId)`:
     - Nếu tồn tại bản ghi `api_keys` của `ownerId` có `telegramEnabled === false` (hoặc tất cả bản ghi `api_keys` đều không có token sau khi đã xoá, và `telegramEnabled === false`), **KHÔNG fallback sang `settings/{ownerId}`**.
     - Ưu tiên bản ghi có `telegramBotToken` & `telegramEnabled !== false` & `enabled !== false`.
   - Trong `dispatchNotification(ownerId, eventType, message, data)`:
     - Kiểm tra ngay đầu hàm: `if (keyDoc.telegramEnabled === false) return;`
     - Kiểm tra thêm các cờ sự kiện nếu có:
       - `order` → `notifyNewOrder === false`
       - `attendance` → `notifyAttendance === false`
       - `site_checkin` → `notifySiteCheckin === false`
       - `debt_payment` → `notifyDebtPayment === false`
       - `leave_request` → `notifyLeaveRequest === false`
       - `eod_report` → `notifyEodReport === false`
     - Lưu ý: KHÔNG làm hỏng các test hiện có trong `server/telegram-helper.test.js` (các bản ghi cũ chưa có trường `telegramEnabled` tức `undefined` vẫn được coi là bật trừ khi `telegramEnabled === false`).
2. **`server/routes/telegram-notify.js`**:
   - Thêm kiểm tra: `if (keyDoc.telegramEnabled === false)` → nếu `isTest` / `eventType === 'test'` trả `400 { success: false, error: 'Thông báo Telegram đang tắt' }`, ngược lại trả `200 { success: true, skipped: true, reason: 'Thông báo Telegram đang tắt' }`.
   - Khi `!keyDoc` hoặc `!botToken` hoặc `!chatId`:
     - Nếu `req.body.isTest === true` hoặc `eventType === 'test'`: giữ nguyên mã lỗi `400`/`403` để nút "Test kết nối" báo lỗi rõ ràng.
     - Nếu là thông báo sự kiện tự động (`order`, `attendance`, `site_checkin`, `debt_payment`, `leave_request`, `eod_report`, `generic`): trả `200 { success: true, skipped: true, reason: 'Chưa kết nối Telegram' }` để không spam lỗi 403 trên trình duyệt sau khi người dùng đã chủ động xoá Telegram.
3. **`server/routes/cron-eod.js`**:
   - Dòng 90 & 115–118: thêm điều kiện `k.telegramEnabled !== false` (và `keyDoc.telegramEnabled !== false`).
   - Dedup theo `ownerId` (dùng `resolveTelegramCredentials(ownerId)` hoặc Set `processedOwners`) để không bị gửi nhầm từ bản ghi trùng.
4. **`server/routes/order-webhook.js`**:
   - Dòng 478: đổi thành `if (keyDoc.telegramEnabled !== false && keyDoc.notifyNewOrder !== false)`.

### 2.3. Frontend — `src/views/AppSettings.tsx`
1. **Tách hoàn toàn phần Telegram khỏi điều kiện bắt buộc `apiKey`**:
   - Gửi kèm `Authorization: Bearer ${getSessionToken()}` (import `getSessionToken` từ `../services/sqliteSession`) khi gọi `/api/setup-telegram` (và gửi kèm `x-api-key` nếu có).
   - **Không chặn** người dùng lưu/tắt/xoá Telegram khi `!apiKey` hoặc `!apiEnabled`.
2. **Bổ sung công tắc tổng "Bật thông báo Telegram"** (`telegramEnabled`) ngay đầu thẻ "Kết nối Trợ Lý AI (Telegram)":
   - Hiển thị rõ badge trạng thái: **"Đang kết nối"**, **"Đang tạm tắt"**, hoặc **"Chưa kết nối / Đã ngắt"**.
   - Cho phép bật/tắt công tắc tổng mà không cần tắt API Key.
3. **Bổ sung nút "Xoá & Ngắt kết nối Telegram"** (màu đỏ/rose, có bước xác nhận 2 bước inline giống nút Đăng xuất hoặc `confirm` rõ ràng):
   - Khi bấm xác nhận: gọi `POST /api/setup-telegram` với `{ ownerId: owner.ownerId, disconnect: true }`.
   - Khi thành công:
     - Reset ngay state: `setTelegramBotToken('')`, `setTelegramChatId('')`, `setTelegramEnabled(false)`.
     - Gọi `refreshCollection('api_keys').catch(() => {})`.
     - Hiển thị toast thành công rõ ràng: `"Đã ngắt kết nối và xoá cấu hình Telegram. Hệ thống sẽ không gửi thông báo vào Telegram nữa."`
   - Nút này luôn bấm được khi đang có `telegramBotToken` hoặc `telegramChatId` hoặc `telegramEnabled` — **không phụ thuộc `apiKey` hay `apiEnabled`**.
4. **Cập nhật nút "Test kết nối"**:
   - Truyền thêm `isTest: true` trong body gọi `/api/telegram-notify` để nhận đúng thông báo lỗi nếu thiếu token/chatId hoặc đang tắt.
5. **Tải cấu hình Telegram chính xác khi mở trang**:
   - Gọi `GET /api/setup-telegram?ownerId=...` (kèm Bearer token) hoặc fallback về `getDoc(doc(db, 'api_keys', owner.ownerId))` để hiển thị đúng trạng thái thực tế trong DB (kể cả khi bản ghi `api_keys` không có `id === ownerId`).

### 2.4. Frontend — `src/components/admin/NexusConfigTab.tsx` (Super Admin Telegram)
1. **Sửa lỗi lưu thiếu Authorization header**:
   - Import `getSessionToken` (đã có ở dòng 5!) và gắn `Authorization: Bearer ${token}` vào header của `PUT /api/data/system_config/main` tại dòng 99.
   - Kiểm tra `if (!res.ok)` → đọc lỗi và ném exception để hiển thị toast lỗi thật thay vì báo thành công giả.
2. **Sửa lỗi tự điền lại URL hardcode khi đã xoá rỗng**:
   - Đổi dòng 77 từ `||` sang kiểm tra rõ ràng (`!== undefined && !== null`), không fallback về `'https://34-169-201-51.sslip.io/webhook/nexus-agent'` khi người dùng đã chủ động lưu rỗng `""`.
   - Khi xoá rỗng và lưu, xoá key khỏi `localStorage` (`removeItem`) nếu chuỗi rỗng.
3. **Thêm nút "Xoá cấu hình Telegram / n8n"** (có xác nhận):
   - Xoá rỗng `nexus_agent_webhook_url: ''` và `nexus_agent_chat_id: ''` cả trên DB (`PUT /api/data/system_config/main`) lẫn `localStorage` và state UI.

---

## 3. Acceptance Checks (Bắt buộc chạy và ghi đủ vào §5)

- **A1 (Typecheck & Test frontend)**:
  - `npx tsc --noEmit` → exit `0`.
  - `npm test` → exit `0`, ghi rõ tổng số file/test pass vào §5.
- **A2 (Test backend Telegram)**:
  - Chạy `node --test server/telegram-helper.test.js` → 100% pass (không làm vỡ test cũ).
  - Bổ sung unit test mới (trong `server/telegram-helper.test.js` hoặc file `server/routes/setup-telegram.test.js`) phủ tối thiểu 6 kịch bản:
    1. Ngắt kết nối (`disconnect: true`) khi `api_keys.enabled === false` vẫn thành công và xoá sạch `telegramBotToken`, `telegramChatId`, `telegramGroupChatId`, set `telegramEnabled: false`.
    2. Ngắt kết nối khi có **2 bản ghi `api_keys` trùng** + **`settings/{ownerId}`** có token cũ → xoá sạch trên tất cả, sau đó `dispatchNotification` / `dispatchNewOrderNotification` **không gọi** `api.telegram.org`.
    3. Ngắt kết nối khi Telegram `deleteWebhook` bị lỗi mạng/401 → vẫn xoá sạch DB và trả `200 success: true`.
    4. Tắt `telegramEnabled: false` (vẫn giữ token cũ bị hỏng) → lưu thành công không gọi `setWebhook`, và mọi event (`order`, `trash_moved`, `approval_decision`, `eod_report`) đều không gửi Telegram.
    5. `POST /api/telegram-notify` sau khi đã ngắt kết nối: event tự động trả `200 { success: true, skipped: true }`, còn `isTest: true` trả lỗi rõ ràng.
    6. Lưu cấu hình mới khi bật `telegramEnabled: true` với token + chatId hợp lệ hoạt động bình thường.
- **A3 (Kiểm tra diff & Platform Isolation)**:
  - `git status --short` và `git diff --stat`: chỉ gồm các file trong phạm vi §2 + file test + file phiếu này.
  - Không có `setInterval`, `window.onfocus`, `visibilitychange`, IndexedDB precache mới nào trong code Web.
- **A4 (An toàn vận hành)**:
  - Không commit, không push, không chạy bất kỳ lệnh `deploy:*` hay backup nào, không đụng file SQLite production trên VPS.
  - Dừng ở trạng thái **CHỜ REVIEW**.

---

## 4. Quy tắc bắt buộc

- Tuân thủ tuyệt đối `AGENTS.md`.
- Không được xoá/revert diff chưa commit có sẵn trong cây làm việc nếu không thuộc phạm vi phiếu này.
- Không lộ `botToken` trong log lỗi hay response trả về client.
- Mọi kết quả kiểm thử ghi trong §5 phải là kết quả tự chạy thực tế kèm lệnh và exit code.

---

## 5. Báo cáo thợ

**Trạng thái: BÀN GIAO — CHỜ REVIEW.** Không commit, không push, không deploy, không backup, không đụng SQLite production trên VPS. Mọi lệnh terminal chạy trong `/Volumes/DATA_SSD/Projects/Dunvex_Build-main` (nhánh `codex/web-stability-fixes`).

### Bước 0 (kiểm trước khi sửa)

- `git status --short` → exit `0`. Cây làm việc có sẵn nhiều file sửa dở ngoài phạm vi phiếu (giữ nguyên, không đụng vào).
- `git diff --stat -- server/routes/setup-telegram.js server/telegram-helper.js server/routes/telegram-notify.js server/routes/cron-eod.js server/routes/order-webhook.js src/views/AppSettings.tsx src/components/admin/NexusConfigTab.tsx` → exit `0`, đúng 3 file đích có diff sẵn: `cron-eod.js` (56 dòng thay đổi), `order-webhook.js` (140), `NexusConfigTab.tsx` (7). Các diff sẵn đó được giữ nguyên (đã kiểm lại sau khi sửa: phần SKU/idempotency của `order-webhook.js`, phần bỏ DeepSeek của `cron-eod.js`, header Bearer backup của `NexusConfigTab.tsx` vẫn còn), chỉ bổ sung đúng phạm vi §2.

### File đã sửa/tạo (đúng phạm vi §2 + test + phiếu này)

1. `server/routes/setup-telegram.js` — viết lại: xác thực Bearer session (`resolveSession`, chủ xưởng/admin/super admin, `effectiveOwnerId` suy ra từ session) hoặc `x-api-key` tương thích ngược, không còn điều kiện `enabled === true`; `disconnect: true`/`action: 'disconnect'`/`botToken` rỗng → `deleteWebhook` từng token trong `try/catch` + `AbortSignal.timeout(5000)`, lỗi vẫn xoá DB; xoá sạch `telegramBotToken`/`telegramChatId`/`telegramGroupChatId` + `telegramEnabled: false` trên **tất cả** `api_keys` của owner và `settings/{ownerId}` (nếu có), không có bản ghi vẫn `200 { success: true, disconnected: true }`; `telegramEnabled: false` lưu không gọi `setWebhook`; bật/lưu bắt buộc Chat ID (`400` rõ ràng), chỉ `setWebhook` khi token đổi/chuyển tắt→bật/chưa có bản ghi (timeout 10s), chưa có `api_keys` thì tạo `id: ownerId, enabled: false, telegramEnabled: true`; dọn bản ghi trùng + `settings` khi lưu; thêm `GET /api/setup-telegram`; lỗi log/response qua `safeErrorMessage` không lộ token.
2. `server/telegram-helper.js` — `resolveTelegramCredentials`: `telegramEnabled === true` gửi được dù API Key `enabled === false`; `telegramEnabled === false` chặn và không fallback `settings/{ownerId}`; bản ghi cũ `telegramEnabled === undefined` giữ hành vi cũ. `dispatchNotification`: chặn ngay khi `telegramEnabled === false` (mọi event) + kiểm đủ 6 cờ `notify*` theo event.
3. `server/routes/telegram-notify.js` — `telegramEnabled === false`/chưa kết nối: event tự động trả `200 { success: true, skipped: true }`, `isTest: true`/`eventType: 'test'` trả lỗi rõ (`400` khi đang tắt).
4. `server/routes/cron-eod.js` — thêm `telegramEnabled !== false` ở `list_owners` và vòng gửi chính, dedup theo `ownerId` qua `resolveTelegramCredentials` (mỗi owner 1 bản ghi đại diện).
5. `server/routes/order-webhook.js` — điều kiện gửi đổi thành `keyDoc.telegramEnabled !== false && keyDoc.notifyNewOrder !== false` (chặn cả fallback gửi trực tiếp).
6. `src/views/AppSettings.tsx` — tách Telegram khỏi `apiKey`/`apiEnabled` (gửi `Authorization: Bearer` + `x-api-key` nếu có, nút Lưu/Test không còn `disabled` vì thiếu API Key); công tắc tổng "Bật thông báo Telegram" + badge Đang kết nối/Đang tạm tắt/Chưa kết nối / Đã ngắt; nút "Xoá & Ngắt kết nối Telegram" xác nhận 2 bước inline, thành công reset state + `refreshCollection('api_keys')` + toast đúng câu trong phiếu; Test gửi `isTest: true`; tải cấu hình qua `GET /api/setup-telegram` kèm Bearer, fallback doc `api_keys/{ownerId}`.
7. `src/components/admin/NexusConfigTab.tsx` — lưu Super Admin gắn `Authorization: Bearer`, kiểm `res.ok` (lỗi thật hiện toast lỗi); không tự điền lại URL hardcode khi đã lưu rỗng (kiểm `!== undefined && !== null`, xoá rỗng thì `localStorage.removeItem`); thêm nút "Xoá cấu hình Telegram / n8n" có xác nhận, xoá cả DB + `localStorage` + state.
8. `server/routes/setup-telegram.test.js` — **mới**, 6 test A2-1..A2-6 (xem A2).
9. `docs/TASK_NGAT_KET_NOI_XOA_TELEGRAM_2026-12-15.md` — mục §5 này.

### A1 — Typecheck & test frontend (chạy thật trên Mac)

- `npx tsc --noEmit` → exit `0`, 0 lỗi.
- `npm test` → exit `0`: **39 test files passed (39), 294 tests passed (294)**.

### A2 — Test backend Telegram (chạy thật trên Mac)

- `node --test server/telegram-helper.test.js server/routes/setup-telegram.test.js` → exit `0`: **11 tests, pass 11, fail 0** (5 test cũ của `telegram-helper.test.js` + 6 test mới).
- 6 kịch bản mới trong `server/routes/setup-telegram.test.js`, tất cả PASS:
  1. `disconnect: true` khi `api_keys.enabled === false` vẫn thành công, xoá sạch token/chat/group, `telegramEnabled: false`.
  2. 2 bản ghi `api_keys` trùng + `settings/{ownerId}` có token cũ → xoá sạch tất cả; sau đó `dispatchNotification`/`dispatchNewOrderNotification` không gọi `api.telegram.org`.
  3. `deleteWebhook` lỗi mạng → vẫn xoá sạch DB, trả `200 success: true`.
  4. Tắt `telegramEnabled: false` giữ token cũ hỏng → lưu thành công, không gọi `setWebhook`; event `order`/`trash_moved`/`approval_decision`/`eod_report` đều không gửi.
  5. `POST /api/telegram-notify` sau ngắt kết nối: event tự động `200 { success: true, skipped: true }`, `isTest: true` trả `400` "Thông báo Telegram đang tắt".
  6. Lưu cấu hình mới `telegramEnabled: true` token + chatId hợp lệ khi chưa có API Key → tạo bản ghi `enabled: false, telegramEnabled: true`, `GET` trả `connected: true`, dispatch đơn mới gửi được.
- `node --check` 5 file backend đã sửa → OK cả 5.

### A3 — Diff & Platform Isolation

- `git status --short -- <7 file đích + test + phiếu>` → 7 file đích `M`, `server/routes/setup-telegram.test.js` và phiếu này `??` (chưa commit theo yêu cầu). Ngoài phạm vi phiếu, cây vẫn còn các diff sẵn từ trước khi nhận phiếu — không thuộc phiếu này, không bị đụng vào.
- `git diff --stat -- <7 file đích>` → 7 files changed, 686 insertions(+), 192 deletions(-) (con số này **gồm** diff sẵn ở `cron-eod.js`/`order-webhook.js`/`NexusConfigTab.tsx` từ Bước 0).
- `git diff --check -- <7 file đích>` → exit `0`.
- Rà soát diff frontend: không có `setInterval`, `window.onfocus`, `visibilitychange`, IndexedDB mới nào trong code Web thêm vào (grep diff cho kết quả `none`). Nghiệp vụ cài đặt chung + backend, áp dụng cả Web và App, Web vẫn Thin Client.

### A4 — An toàn vận hành

- Không commit, không push, không chạy lệnh `deploy:*`/backup nào, không đụng file SQLite production trên VPS (test backend dùng DB tạm trong thư mục temp của hệ điều hành, tự xoá sau khi chạy).
- Chưa kiểm live trên trình duyệt/thiết bị thật và chưa deploy — phần đó chờ review + lệnh của An.
- Dừng ở trạng thái **CHỜ REVIEW**.
