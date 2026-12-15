import * as db from './db.js';

export async function sendTelegramMessage(botToken, chatId, text, options = {}) {
  const parseMode = options.parseMode || "HTML";
  const retries = options.retries ?? 3;
  const timeoutMs = options.timeoutMs ?? 10000; // 10s timeout
  
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      
      const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: text,
          parse_mode: parseMode
        }),
        signal: controller.signal
      });
      
      clearTimeout(timeoutId);
      
      if (response.ok) {
        return true;
      }
      
      const errMsg = await response.text();
      // If sending HTML failed due to parsing errors, try sending it as plain text (without HTML tags)
      if (parseMode === "HTML" && errMsg.includes("can't parse entities")) {
        console.warn(`[Telegram Bot] HTML parsing failed: ${errMsg}. Retrying in plain text mode...`);
        const cleanText = text.replace(/<[^>]*>/g, ''); // strip all HTML tags
        return sendTelegramMessage(botToken, chatId, cleanText, { ...options, parseMode: undefined });
      }
      throw new Error(`Telegram API status ${response.status}: ${errMsg}`);
      
    } catch (err) {
      lastError = err;
      const isAbort = err.name === 'AbortError';
      console.warn(`[Telegram Bot] Send message attempt ${attempt}/${retries} failed: ${err.message}. ${isAbort ? 'Timeout expired.' : ''}`);
      if (attempt < retries) {
        // Wait before next attempt
        await new Promise(resolve => setTimeout(resolve, attempt * 500));
      }
    }
  }
  
  throw lastError || new Error("Failed to send Telegram message after retries");
}

/**
 * Tìm Telegram credentials của đúng owner, không quét toàn bảng:
 * api_keys theo index ownerId + bản ghi id === ownerId (bản ghi trùng do
 * frontend cũ tạo). Công tắc tổng telegramEnabled độc lập với API Key:
 * telegramEnabled === true vẫn gửi dù enabled (API Key) === false;
 * telegramEnabled === false chặn triệt để và KHÔNG fallback sang
 * settings/{ownerId} (token cũ ở settings không được hồi sinh).
 * Bản ghi cũ chưa có telegramEnabled (undefined) giữ hành vi cũ: ưu tiên
 * token & enabled === true, rồi token & enabled !== false, cuối cùng
 * fallback settings/{ownerId} (trừ khi settings.telegramEnabled === false).
 * Khi không có credentials dùng được, trả bản ghi gần nhất (nếu có) để
 * caller phân biệt được "bị tắt" với "thiếu token" thay vì trả null.
 */
export function resolveTelegramCredentials(ownerId) {
  if (!ownerId) return null;

  const ownerKeys = db.getAll('api_keys', {
    where: [{ field: 'ownerId', op: '==', value: ownerId }],
  }) || [];
  const byIdKey = db.get('api_keys', ownerId);
  const seen = new Set();
  const candidates = [];
  for (const candidate of byIdKey ? [...ownerKeys, byIdKey] : ownerKeys) {
    if (!candidate) continue;
    const dedupeKey = candidate.id || candidate;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    candidates.push(candidate);
  }

  // Telegram bật tường minh thắng cả khi API Key đang tắt.
  const explicitlyOn = candidates.find(
    k => k.telegramBotToken && k.telegramEnabled === true,
  );
  if (explicitlyOn) return explicitlyOn;

  // Đã tắt/ngắt tường minh: trả bản ghi bị tắt, không fallback settings.
  const explicitlyOff = candidates.find(k => k.telegramEnabled === false);
  if (explicitlyOff) return explicitlyOff;

  const keyDoc =
    candidates.find(k => k.telegramBotToken && k.enabled === true) ||
    candidates.find(k => k.telegramBotToken && k.enabled !== false);
  if (keyDoc) return keyDoc;

  const settings = db.get('settings', ownerId);
  if (settings?.telegramBotToken && settings.telegramEnabled !== false) return settings;

  return (
    candidates.find(k => k.telegramBotToken && k.enabled === false) ||
    candidates[0] ||
    settings ||
    null
  );
}

export async function dispatchNotification(ownerId, eventType, message, data = {}) {
  try {
    if (!ownerId) return;

    const keyDoc = resolveTelegramCredentials(ownerId);
    if (!keyDoc) {
      if (eventType === 'order') {
        console.warn(`[Notification] No Telegram configuration found for order owner ${ownerId}`);
      }
      return;
    }

    // Công tắc tổng Telegram: tắt là chặn mọi event, kể cả trash/approval/generic.
    if (keyDoc.telegramEnabled === false) return;
    // API Key tắt chỉ chặn bản ghi cũ chưa bật Telegram tường minh.
    if (keyDoc.enabled === false && keyDoc.telegramEnabled !== true) return;
    const eventFlags = {
      order: 'notifyNewOrder',
      attendance: 'notifyAttendance',
      site_checkin: 'notifySiteCheckin',
      debt_payment: 'notifyDebtPayment',
      leave_request: 'notifyLeaveRequest',
      eod_report: 'notifyEodReport',
    };
    const eventFlag = eventFlags[eventType];
    if (eventFlag && keyDoc[eventFlag] === false) return;

    const botToken = keyDoc.telegramBotToken;
    const chatId = keyDoc.telegramGroupChatId || keyDoc.telegramChatId;
    if (!botToken || !chatId) {
      if (eventType === 'order') {
        console.warn(`[Notification] Telegram bot or chat ID is missing for order owner ${ownerId}`);
      }
      return;
    }

    // n8n chỉ là kênh phụ chạy nền khi được cấu hình chủ động bằng env:
    // không await, thành công/thất bại của n8n không chặn hay nuốt Telegram.
    if (process.env.N8N_ALERT_HUB_URL) {
      void dispatchN8nAlertHub({
        ownerId,
        eventType,
        botToken,
        chatId,
        message,
        data
      }).catch(err => console.warn('[n8n Alert Hub] Background dispatch error:', err.message));
    }

    // Luồng chính: gửi thẳng Telegram API.
    if (message) {
      await sendTelegramMessage(botToken, chatId, message)
        .catch(e => console.error('[Telegram] Send error:', e.message));
    }
  } catch (err) {
    console.error('[Notification] Dispatch error:', err.message);
  }
}

let n8nCooldownUntil = 0;
let n8nLastLogAt = 0;
let n8nSuppressedCount = 0;

function logN8nFailure(label, detail) {
  const now = Date.now();
  if (now - n8nLastLogAt >= 60_000) {
    const suffix = n8nSuppressedCount > 0 ? ` (đã gom ${n8nSuppressedCount} lỗi tương tự)` : '';
    console.warn(`${label}: ${detail}${suffix}`);
    n8nLastLogAt = now;
    n8nSuppressedCount = 0;
  } else {
    n8nSuppressedCount++;
  }
}

export async function dispatchN8nAlertHub(payload) {
  // Không hardcode host n8n: chỉ chạy khi env được cấu hình chủ động.
  const n8nWebhookUrl = process.env.N8N_ALERT_HUB_URL;
  if (!n8nWebhookUrl) {
    return false;
  }
  if (Date.now() < n8nCooldownUntil) {
    return false;
  }
  try {
    const n8nRes = await fetch(n8nWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000)
    });
    if (n8nRes.ok) {
      n8nCooldownUntil = 0;
      return true;
    }
    logN8nFailure('[n8n Alert Hub]', `Notification rejected with status ${n8nRes.status}`);
    if (n8nRes.status >= 500) {
      n8nCooldownUntil = Date.now() + 60_000;
    }
    return false;
  } catch (err) {
    n8nCooldownUntil = Date.now() + 60_000;
    logN8nFailure('[n8n Alert Hub]', `Fetch error: ${err.message}`);
    return false;
  }
}

function escapeTelegramHtml(value) {
  return String(value ?? '').replace(/[&<>]/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
  })[char]);
}

export async function dispatchNewOrderNotification(ownerId, order, source) {
  if (!ownerId || !order || order.is_deleted || order.deleted) return;

  const orderId = order.id || '';
  const orderCode = order.orderCode || order.order_code || order.code || orderId || 'Chưa có mã';
  const customerName = order.customerName || order.customer_name || order.customer || 'Khách lẻ';
  const totalAmount = Number(order.totalAmount ?? order.total_amount ?? order.total ?? 0);
  const formattedAmount = new Intl.NumberFormat('vi-VN').format(
    Number.isFinite(totalAmount) ? totalAmount : 0,
  );
  const actorName = order.createdByDisplayName || order.createdByEmail || order.createdBy || 'Nhân viên';
  const message = `📦 <b>ĐƠN HÀNG MỚI</b>\n- Mã đơn: <b>${escapeTelegramHtml(orderCode)}</b>\n- Khách hàng: <b>${escapeTelegramHtml(customerName)}</b>\n- Tổng tiền: <b>${formattedAmount} đ</b>\n- Trạng thái: ${escapeTelegramHtml(order.status || 'Mới')}\n- Người lên đơn: ${escapeTelegramHtml(actorName)}`;

  await dispatchNotification(ownerId, 'order', message, {
    orderId,
    orderCode,
    customerName,
    totalAmount: Number.isFinite(totalAmount) ? totalAmount : 0,
    status: order.status || 'Mới',
    actorName,
    createdAt: order.createdAt || order.created_at || null,
    source,
  });
}
