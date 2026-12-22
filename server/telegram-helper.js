import * as db from './db.js';

/**
 * Lỗi Telegram đã phân loại: message là tiếng Việt kèm cách sửa để hiện
 * thẳng cho người dùng; code để client/log phân biệt; permanent = lỗi
 * cấu hình (chat không tồn tại, bot bị loại, token sai) thì không retry.
 * Không bao giờ chứa bot token.
 */
export class TelegramApiError extends Error {
  constructor(message, { code = 'TELEGRAM_API_ERROR', status = 0, description = '', migrateToChatId = '' } = {}) {
    super(message);
    this.name = 'TelegramApiError';
    this.code = code;
    this.status = status;
    this.description = description;
    this.migrateToChatId = migrateToChatId;
    this.permanent = [400, 401, 403, 404].includes(status);
  }
}

export function describeTelegramError(status, description = '', parameters = {}) {
  const desc = String(description || '');
  const lower = desc.toLowerCase();
  const migrateToChatId = parameters?.migrate_to_chat_id
    ? String(parameters.migrate_to_chat_id)
    : '';
  if (migrateToChatId || lower.includes('migrated') || lower.includes('upgraded to a supergroup')) {
    return {
      code: 'TELEGRAM_CHAT_MIGRATED',
      migrateToChatId,
      message: migrateToChatId
        ? `Nhóm Telegram đã đổi Chat ID (nhóm được nâng cấp). Chat ID mới là ${migrateToChatId}. Hãy dán Chat ID mới vào ô Chat ID rồi bấm Lưu cấu hình.`
        : 'Nhóm Telegram đã đổi Chat ID (nhóm được nâng cấp). Hãy lấy Chat ID mới của nhóm, dán lại vào ô Chat ID rồi bấm Lưu cấu hình.',
    };
  }
  if (lower.includes('chat not found')) {
    return {
      code: 'TELEGRAM_CHAT_NOT_FOUND',
      migrateToChatId,
      message: 'Không tìm thấy nhóm/chat Telegram với Chat ID đã lưu. Bot có thể đã bị loại khỏi nhóm, nhóm đã đổi Chat ID, hoặc Chat ID bị sai. Hãy thêm bot lại vào nhóm, gửi một tin nhắn trong nhóm, lấy Chat ID mới rồi dán lại và bấm Lưu cấu hình.',
    };
  }
  if (
    lower.includes('bot was kicked')
    || lower.includes('bot is not a member')
    || lower.includes('not enough rights')
    || lower.includes('bot was blocked')
    || lower.includes("bot can't initiate conversation")
    || lower.includes('bot cannot initiate conversation')
  ) {
    return {
      code: 'TELEGRAM_BOT_NOT_IN_CHAT',
      migrateToChatId,
      message: 'Bot Telegram không còn trong nhóm/chat này hoặc chưa được phép gửi tin. Hãy thêm bot lại vào nhóm (với chat cá nhân: mở chat với bot và bấm Start), rồi bấm Test kết nối lại.',
    };
  }
  if (status === 401 || lower.includes('unauthorized') || lower.includes('invalid token')) {
    return {
      code: 'TELEGRAM_TOKEN_INVALID',
      migrateToChatId,
      message: 'Bot Token không đúng hoặc đã bị thu hồi. Hãy lấy token mới từ @BotFather, dán lại rồi bấm Lưu cấu hình.',
    };
  }
  if (status === 429 || lower.includes('too many requests')) {
    return {
      code: 'TELEGRAM_RATE_LIMITED',
      migrateToChatId,
      message: 'Telegram đang giới hạn tốc độ gửi. Hãy chờ một lúc rồi thử lại.',
    };
  }
  return {
    code: 'TELEGRAM_API_ERROR',
    migrateToChatId,
    message: desc
      ? `Telegram trả lỗi ${status || ''}: ${desc}`.replace('  ', ' ')
      : 'Telegram trả lỗi không rõ nguyên nhân. Hãy bấm Test kết nối lại; nếu vẫn lỗi, kiểm tra Bot Token và Chat ID.',
  };
}

async function telegramApi(botToken, method, payload, timeoutMs = 10000) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new TelegramApiError(
        'Telegram không phản hồi (quá thời gian chờ). Kiểm tra mạng máy chủ rồi thử lại.',
        { code: 'TELEGRAM_TIMEOUT' },
      );
    }
    const detail = String(err?.message || err || '').replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[redacted]');
    throw new TelegramApiError(
      `Không gọi được Telegram API${detail ? `: ${detail}` : ''}. Kiểm tra mạng máy chủ rồi thử lại.`,
      { code: 'TELEGRAM_NETWORK_ERROR' },
    );
  }
  if (response.ok) {
    if (typeof response.json === 'function') {
      return response.json().catch(() => ({ ok: true }));
    }
    return { ok: true };
  }
  let description = '';
  let parameters = {};
  try {
    const raw = typeof response.text === 'function' ? await response.text() : '';
    const parsed = raw ? JSON.parse(raw) : null;
    description = parsed?.description || raw || '';
    parameters = parsed?.parameters || {};
  } catch {
    description = '';
  }
  const described = describeTelegramError(response.status, description, parameters);
  throw new TelegramApiError(described.message, {
    code: described.code,
    status: response.status,
    description,
    migrateToChatId: described.migrateToChatId,
  });
}

/**
 * Kiểm tra bot còn thấy được chat hay không (getChat) trước khi lưu bật
 * kết nối. setWebhook chỉ kiểm token, không kiểm Chat ID/bot còn trong
 * nhóm — thiếu bước này thì lưu "thành công" dù chat đã không tồn tại.
 */
export async function verifyTelegramChat(botToken, chatId, options = {}) {
  const data = await telegramApi(
    botToken,
    'getChat',
    { chat_id: chatId },
    options.timeoutMs ?? 10000,
  );
  return data?.result || null;
}

export async function sendTelegramMessage(botToken, chatId, text, options = {}) {
  const parseMode = 'parseMode' in options ? options.parseMode : 'HTML';
  const retries = options.retries ?? 3;
  const timeoutMs = options.timeoutMs ?? 10000;

  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await telegramApi(botToken, 'sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: parseMode,
      }, timeoutMs);
      return true;
    } catch (err) {
      // HTML hỏng thì gửi lại dạng text thường, không tính là lỗi kết nối.
      if (parseMode === 'HTML' && String(err?.description || '').includes("can't parse entities")) {
        console.warn('[Telegram Bot] HTML parsing failed. Retrying in plain text mode...');
        const cleanText = text.replace(/<[^>]*>/g, '');
        return sendTelegramMessage(botToken, chatId, cleanText, { ...options, parseMode: undefined });
      }
      lastError = err;
      console.warn(`[Telegram Bot] Send message attempt ${attempt}/${retries} failed: ${err.message}`);
      // Lỗi cấu hình vĩnh viễn (chat not found, bot bị loại, token sai):
      // gửi lại bao nhiêu lần cũng vậy, dừng ngay để báo đúng nguyên nhân.
      if (err?.permanent || attempt >= retries) break;
      await new Promise(resolve => setTimeout(resolve, attempt * 500));
    }
  }

  throw lastError || new Error('Không gửi được tin nhắn Telegram sau khi thử lại.');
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
