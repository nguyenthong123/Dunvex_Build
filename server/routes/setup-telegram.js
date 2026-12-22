import * as db from '../db.js';
import { resolveSession } from '../auth-session.js';
import { verifyTelegramChat, describeTelegramError } from '../telegram-helper.js';

const SUPER_ADMIN_EMAIL = 'dunvex.green@gmail.com';
const NOTIFY_FIELDS = [
  'notifyNewOrder',
  'notifyEodReport',
  'notifyAttendance',
  'notifySiteCheckin',
  'notifyDebtPayment',
  'notifyLeaveRequest',
];

// Lỗi trả về client/log không được lộ bot token.
function safeErrorMessage(error, botToken) {
  let message = String(error?.message || error || 'Internal server error');
  if (botToken) message = message.split(botToken).join('[redacted]');
  return message.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[redacted]');
}

function getOwnerKeys(ownerId) {
  const ownerKeys = db.getAll('api_keys', {
    where: [{ field: 'ownerId', op: '==', value: ownerId }],
  }) || [];
  const byIdKey = db.get('api_keys', ownerId);
  const seen = new Set();
  const keys = [];
  for (const candidate of byIdKey ? [...ownerKeys, byIdKey] : ownerKeys) {
    if (!candidate) continue;
    const dedupeKey = candidate.id || candidate;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    keys.push(candidate);
  }
  return keys;
}

/**
 * Xác thực không phụ thuộc việc API Key có đang bật hay không:
 * - Bearer session: chủ xưởng/admin (hoặc super admin) mới được sửa;
 *   effectiveOwnerId suy ra từ session, super admin được chỉ định ownerId.
 * - x-api-key (tương thích ngược): key thuộc owner nào thì chỉ sửa owner đó,
 *   kể cả khi enabled === false (để còn xoá được Telegram khi API đang tắt).
 * Trả { ownerId } hoặc { status, error }.
 */
function authorize(req, requestedOwnerId) {
  const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const session = resolveSession(authHeader.slice('Bearer '.length).trim());
    if (!session) {
      return { status: 401, error: 'Phiên đăng nhập hết hạn. Vui lòng đăng nhập lại.' };
    }
    const user = session.user;
    const isSuperAdmin = user.email === SUPER_ADMIN_EMAIL;
    const ownOwnerId = user.ownerId || user.uid || user.id;
    const isOwner = Boolean(ownOwnerId) && (user.uid === ownOwnerId || user.id === ownOwnerId);
    const isAdmin = String(user.role || '').toLowerCase() === 'admin';
    if (!isSuperAdmin && !isOwner && !isAdmin) {
      return { status: 403, error: 'Chỉ chủ xưởng/admin mới được thay đổi cấu hình Telegram.' };
    }
    const ownerId = isSuperAdmin && requestedOwnerId ? requestedOwnerId : ownOwnerId;
    if (!ownerId) return { status: 400, error: 'Missing ownerId' };
    return { ownerId };
  }

  const apiKey = req.headers?.['x-api-key'] || req.headers?.['X-Api-Key'];
  if (apiKey) {
    const keyDoc = (db.getAll('api_keys') || []).find(k => k.key && k.key === apiKey);
    if (!keyDoc) return { status: 403, error: 'Invalid API key' };
    const ownerId = keyDoc.ownerId || keyDoc.id;
    if (requestedOwnerId && requestedOwnerId !== ownerId) {
      return { status: 403, error: 'API key không thuộc owner này.' };
    }
    return { ownerId };
  }

  return { status: 401, error: 'Unauthorized: Missing Bearer token or API key' };
}

function notifyPayload(body, base) {
  const payload = {};
  for (const field of NOTIFY_FIELDS) {
    payload[field] = body[field] !== undefined ? body[field] === true : (base?.[field] ?? true);
  }
  return payload;
}

function chatFields(cleanChatId) {
  const isGroup = cleanChatId.startsWith('-');
  return {
    telegramChatId: isGroup ? '' : cleanChatId,
    telegramGroupChatId: isGroup ? cleanChatId : '',
  };
}

async function disconnectTelegram(ownerId) {
  const keys = getOwnerKeys(ownerId);
  const settings = db.get('settings', ownerId);
  const tokens = [...new Set(
    [...keys, settings]
      .map(doc => String(doc?.telegramBotToken || '').trim())
      .filter(Boolean),
  )];

  // deleteWebhook lỗi/timeout/token đã thu hồi cũng không được chặn xoá DB.
  for (const token of tokens) {
    try {
      await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, {
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      console.warn('[Telegram] deleteWebhook failed, vẫn xoá cấu hình:', safeErrorMessage(err, token));
    }
  }

  const cleared = {
    telegramBotToken: '',
    telegramChatId: '',
    telegramGroupChatId: '',
    telegramEnabled: false,
    updatedAt: new Date().toISOString(),
  };
  for (const keyDoc of keys) {
    db.update('api_keys', keyDoc.id, cleared);
  }
  if (settings) {
    db.update('settings', ownerId, cleared);
  }
  return { success: true, disconnected: true, telegramEnabled: false, message: 'Đã ngắt kết nối và xoá cấu hình Telegram.' };
}

function currentConfig(ownerId) {
  const keys = getOwnerKeys(ownerId);
  const settings = db.get('settings', ownerId);
  const withToken = keys.find(k => k.telegramBotToken && k.telegramEnabled === true)
    || keys.find(k => k.telegramBotToken)
    || (settings?.telegramBotToken ? settings : null);
  const base = withToken || keys[0] || settings || {};
  const telegramEnabled = keys.some(k => k.telegramEnabled === false)
    && !keys.some(k => k.telegramEnabled === true && k.telegramBotToken)
    ? false
    : (base.telegramEnabled !== false && Boolean(withToken?.telegramBotToken));
  return {
    success: true,
    ownerId,
    telegramEnabled,
    // Chỉ là "đã lưu token + Chat ID", chưa kiểm tra bot còn trong nhóm.
    // Client không được ghi "Đang kết nối" chỉ từ trường này; kết nối thật
    // chỉ xác nhận khi lưu bật (getChat) hoặc Test kết nối thành công.
    configured: Boolean(withToken?.telegramBotToken && (withToken.telegramGroupChatId || withToken.telegramChatId)),
    connected: Boolean(withToken?.telegramBotToken && (withToken.telegramGroupChatId || withToken.telegramChatId)),
    verified: false,
    botToken: withToken?.telegramBotToken || '',
    telegramChatId: withToken?.telegramGroupChatId || withToken?.telegramChatId || '',
    telegramGroupChatId: withToken?.telegramGroupChatId || '',
    ...notifyPayload({}, base),
  };
}

async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use GET or POST.' });
  }

  try {
    const body = req.body || {};
    const requestedOwnerId = body.ownerId || req.query?.ownerId || '';
    const auth = authorize(req, requestedOwnerId);
    if (auth.error) return res.status(auth.status).json({ success: false, error: auth.error });
    const ownerId = auth.ownerId;

    if (req.method === 'GET') {
      return res.status(200).json(currentConfig(ownerId));
    }

    const cleanBotToken = String(body.botToken || '').trim();
    const cleanChatId = String(body.telegramChatId || '').trim();
    const disconnect = body.disconnect === true || body.action === 'disconnect';

    // Ngắt kết nối tường minh, hoặc lưu với botToken rỗng: xoá sạch mọi nơi.
    if (disconnect || !cleanBotToken) {
      return res.status(200).json(await disconnectTelegram(ownerId));
    }

    const keys = getOwnerKeys(ownerId);
    const primary = keys.find(k => k.id === ownerId) || keys.find(k => k.key) || keys[0] || null;
    const settings = db.get('settings', ownerId);
    const now = new Date().toISOString();

    // Tạm tắt: không gọi setWebhook (token cũ hỏng cũng lưu được), giữ token/chat.
    if (body.telegramEnabled === false) {
      const payload = {
        telegramBotToken: cleanBotToken,
        ...chatFields(cleanChatId || primary?.telegramGroupChatId || primary?.telegramChatId || ''),
        telegramEnabled: false,
        ...notifyPayload(body, primary),
        updatedAt: now,
      };
      if (primary) {
        db.update('api_keys', primary.id, payload);
      } else {
        db.create('api_keys', { id: ownerId, ownerId, enabled: false, ...payload }, ownerId);
      }
      for (const keyDoc of keys) {
        if (primary && keyDoc.id === primary.id) continue;
        db.update('api_keys', keyDoc.id, {
          telegramBotToken: '', telegramChatId: '', telegramGroupChatId: '',
          telegramEnabled: false, updatedAt: now,
        });
      }
      if (settings) db.update('settings', ownerId, { telegramEnabled: false, updatedAt: now });
      return res.status(200).json({
        success: true, telegramEnabled: false,
        message: 'Đã tắt thông báo Telegram. Hệ thống sẽ không gửi thông báo vào Telegram nữa.',
      });
    }

    // Bật/lưu kết nối: bắt buộc có Chat ID.
    if (!cleanChatId) {
      return res.status(400).json({ success: false, error: 'Vui lòng nhập Chat ID nhóm hoặc cá nhân để nhận thông báo Telegram' });
    }
    if (!/^-?\d+$/.test(cleanChatId)) {
      return res.status(400).json({
        success: false,
        code: 'TELEGRAM_CHAT_ID_INVALID',
        error: 'Chat ID không đúng định dạng. Chat ID nhóm là số âm (thường bắt đầu bằng -100), Chat ID cá nhân là số dương. Hãy kiểm tra và dán lại Chat ID.',
      });
    }

    // Kiểm tra bot còn thấy được nhóm/chat trước khi lưu bật kết nối.
    // setWebhook chỉ kiểm token: thiếu bước này thì ngắt rồi kết nối lại
    // vẫn báo thành công dù bot đã bị loại khỏi nhóm/nhóm đã đổi Chat ID,
    // tới lúc Test/gửi tin mới lộ lỗi "chat not found". Kiểm thất bại thì
    // không ghi đè cấu hình đang lưu.
    try {
      await verifyTelegramChat(cleanBotToken, cleanChatId);
    } catch (err) {
      return res.status(400).json({
        success: false,
        code: err?.code || 'TELEGRAM_VERIFY_FAILED',
        error: safeErrorMessage(err, cleanBotToken),
      });
    }

    const storedTokens = [...keys, settings].map(doc => String(doc?.telegramBotToken || '').trim());
    const wasOff = keys.some(k => k.telegramEnabled === false) || settings?.telegramEnabled === false;
    const tokenChanged = !storedTokens.includes(cleanBotToken);
    if (tokenChanged || wasOff || !primary) {
      const protocol = req.headers['x-forwarded-proto'] || 'http';
      const host = req.headers.host;
      const webhookUrl = `${protocol}://${host}/api/telegram-webhook?ownerId=${ownerId}`;
      let tgData;
      try {
        const tgRes = await fetch(
          `https://api.telegram.org/bot${cleanBotToken}/setWebhook?url=${encodeURIComponent(webhookUrl)}`,
          { signal: AbortSignal.timeout(10000) },
        );
        tgData = await tgRes.json();
      } catch (err) {
        return res.status(400).json({ success: false, error: safeErrorMessage(err, cleanBotToken) });
      }
      if (!tgData?.ok) {
        const described = describeTelegramError(tgData?.error_code || 400, tgData?.description || '', tgData?.parameters || {});
        return res.status(400).json({ success: false, code: described.code, error: safeErrorMessage(described.message, cleanBotToken) });
      }
    }

    const payload = {
      telegramBotToken: cleanBotToken,
      ...chatFields(cleanChatId),
      telegramEnabled: true,
      ...notifyPayload(body, primary),
      updatedAt: now,
    };
    if (primary) {
      db.update('api_keys', primary.id, payload);
    } else {
      // Chưa có API Key vẫn kết nối Telegram được; không tự bật API Webhook.
      db.create('api_keys', { id: ownerId, ownerId, enabled: false, ...payload }, ownerId);
    }
    // Dọn bản ghi trùng + settings để chỉ còn một nguồn credentials duy nhất.
    for (const keyDoc of keys) {
      if (primary && keyDoc.id === primary.id) continue;
      db.update('api_keys', keyDoc.id, {
        telegramBotToken: '', telegramChatId: '', telegramGroupChatId: '',
        telegramEnabled: true, updatedAt: now,
      });
    }
    if (settings && (settings.telegramBotToken || settings.telegramChatId || settings.telegramGroupChatId)) {
      db.update('settings', ownerId, {
        telegramBotToken: '', telegramChatId: '', telegramGroupChatId: '',
        telegramEnabled: true, updatedAt: now,
      });
    }

    return res.status(200).json({
      success: true, telegramEnabled: true, connected: true, verified: true,
      message: 'Đã kiểm tra nhóm Telegram và lưu cấu hình kết nối thành công!',
    });
  } catch (error) {
    console.error('Setup telegram error:', safeErrorMessage(error));
    return res.status(500).json({ success: false, error: safeErrorMessage(error) });
  }
}

export { handler as default };
