import { sendTelegramMessage, dispatchN8nAlertHub, resolveTelegramCredentials } from '../telegram-helper.js';

// Lỗi trả về client/log không được lộ bot token (kể cả khi message lỗi
// của fetch/Telegram vô tình chứa URL dạng bot<token>).
function safeErrorMessage(error, botToken) {
  let message = String(error?.message || error || 'Failed to send Telegram message');
  if (botToken) message = message.split(botToken).join('[redacted]');
  return message.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[redacted]');
}

async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  
  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  try {
    const { ownerId, message, eventType = 'generic', data = {} } = req.body || {};
    if (!ownerId) {
      return res.status(400).json({ error: "Missing ownerId" });
    }
    // Test thủ công phải báo lỗi rõ; event tự động sau khi đã tắt/xoá
    // Telegram thì bỏ qua lặng lẽ (200 skipped), không spam 403.
    const isTest = req.body?.isTest === true || eventType === 'test';
    const skipped = (reason) => res.status(200).json({ success: true, skipped: true, reason });

    // Cùng logic tìm credentials với telegram-helper: telegramEnabled
    // độc lập với API Key, tắt là không fallback settings. Không quét toàn bảng.
    const keyDoc = resolveTelegramCredentials(ownerId);
    if (!keyDoc) {
      if (!isTest) return skipped('Chưa kết nối Telegram');
      return res.status(403).json({ success: false, code: 'TELEGRAM_NOT_CONFIGURED', error: 'Chưa cấu hình Telegram. Hãy nhập Bot Token và Chat ID rồi bấm Lưu cấu hình.' });
    }

    if (keyDoc.telegramEnabled === false) {
      if (!isTest) return skipped('Thông báo Telegram đang tắt');
      return res.status(400).json({ success: false, error: 'Thông báo Telegram đang tắt' });
    }

    const botToken = keyDoc.telegramBotToken;
    const chatId = keyDoc.telegramGroupChatId || keyDoc.telegramChatId;

    // API Key tắt chỉ chặn bản ghi cũ chưa bật Telegram tường minh.
    if (keyDoc.enabled === false && keyDoc.telegramEnabled !== true) {
      if (!isTest) return skipped('Chưa kết nối Telegram');
      return res.status(403).json({ success: false, code: 'TELEGRAM_NOT_CONFIGURED', error: 'Chưa bật kết nối Telegram. Hãy bật công tắc Telegram rồi bấm Lưu cấu hình.' });
    }
    if (!botToken) {
      if (!isTest) return skipped('Chưa kết nối Telegram');
      return res.status(403).json({ success: false, code: 'TELEGRAM_NOT_CONFIGURED', error: 'Chưa cấu hình Telegram Bot Token' });
    }
    if (!chatId) {
      if (!isTest) return skipped('Chưa kết nối Telegram');
      return res.status(400).json({ success: false, code: 'TELEGRAM_NOT_CONFIGURED', error: 'Chưa cấu hình Telegram Chat ID' });
    }

    // ── KIỂM TRA CÔNG TẮC BẬT/TẮT TỪNG LOẠI THÔNG BÁO ──
    if (eventType === 'order' && keyDoc.notifyNewOrder === false) {
      return res.status(200).json({ success: true, skipped: true, reason: "Đã tắt thông báo đơn hàng" });
    }
    if (eventType === 'attendance' && keyDoc.notifyAttendance === false) {
      return res.status(200).json({ success: true, skipped: true, reason: "Đã tắt thông báo chấm công" });
    }
    if (eventType === 'site_checkin' && keyDoc.notifySiteCheckin === false) {
      return res.status(200).json({ success: true, skipped: true, reason: "Đã tắt thông báo checkin công trình" });
    }
    if (eventType === 'debt_payment' && keyDoc.notifyDebtPayment === false) {
      return res.status(200).json({ success: true, skipped: true, reason: "Đã tắt thông báo thu nợ" });
    }
    if (eventType === 'leave_request' && keyDoc.notifyLeaveRequest === false) {
      return res.status(200).json({ success: true, skipped: true, reason: "Đã tắt thông báo nghỉ phép" });
    }
    if (eventType === 'eod_report' && keyDoc.notifyEodReport === false) {
      return res.status(200).json({ success: true, skipped: true, reason: "Đã tắt thông báo báo cáo cuối ngày" });
    }

    if (!message) {
      return res.status(400).json({ success: false, error: "Missing message" });
    }

    // n8n chỉ là kênh phụ chạy nền khi được cấu hình chủ động bằng env:
    // không await, thành công/thất bại của n8n không chặn hay nuốt Telegram.
    const n8nDispatched = Boolean(process.env.N8N_ALERT_HUB_URL);
    if (n8nDispatched) {
      void dispatchN8nAlertHub({
        ownerId,
        eventType,
        botToken,
        chatId,
        message,
        data
      }).catch(err => console.warn('[n8n Alert Hub] Background dispatch error:', safeErrorMessage(err, botToken)));
    }

    // Luồng chính: gửi thẳng Telegram API. Chỉ thành công thật mới 200.
    try {
      await sendTelegramMessage(botToken, chatId, message);
    } catch (teleErr) {
      const error = safeErrorMessage(teleErr, botToken);
      console.error("Failed to send Telegram message:", error);
      return res.status(502).json({ success: false, code: teleErr?.code || 'TELEGRAM_SEND_FAILED', error });
    }

    return res.status(200).json({ success: true, n8nDispatched });

  } catch (error) {
    console.error("Telegram Notify error:", safeErrorMessage(error));
    return res.status(500).json({ success: false, error: safeErrorMessage(error) || "Internal server error" });
  }
}

export { handler as default };

