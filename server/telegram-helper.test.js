import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dbPath = path.join(os.tmpdir(), `dunvex-telegram-${process.pid}.db`);
process.env.NODE_ENV = 'test';
process.env.DUNVEX_DB_PATH = dbPath;
process.env.N8N_ALERT_HUB_URL = 'https://n8n.test.invalid/webhook';

const db = await import('./db.js');
const { dispatchNewOrderNotification } = await import('./telegram-helper.js');
db.load();

test('new synced orders go direct to Telegram, with n8n only in the background', async (t) => {
  const ownerId = `telegram_owner_${Date.now()}`;
  db.create('api_keys', {
    ownerId,
    telegramBotToken: 'test-bot-token',
    telegramGroupChatId: '-100123456',
    enabled: true,
    notifyNewOrder: true,
  });

  const originalFetch = globalThis.fetch;
  const calls = [];
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return { ok: true, status: 200 };
  };

  await dispatchNewOrderNotification(ownerId, {
    id: 'order-test-1',
    orderCode: 'DH-<1>',
    customerName: 'Công ty A & B',
    totalAmount: 125000,
    status: 'Đơn chốt',
    createdByDisplayName: 'Nhân viên',
  }, 'sync');

  // n8n được bắn nền (env đã cấu hình) nhưng luồng chính là Telegram trực tiếp.
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://n8n.test.invalid/webhook');
  const n8nPayload = JSON.parse(calls[0].options.body);
  assert.equal(n8nPayload.ownerId, ownerId);
  assert.equal(n8nPayload.eventType, 'order');
  assert.equal(n8nPayload.botToken, 'test-bot-token');
  assert.equal(n8nPayload.chatId, '-100123456');
  assert.match(n8nPayload.message, /DH-&lt;1&gt;/);
  assert.match(n8nPayload.message, /Công ty A &amp; B/);
  assert.match(n8nPayload.message, /125\.000 đ/);

  assert.match(calls[1].url, /^https:\/\/api\.telegram\.org\/bot/);
  const telegramPayload = JSON.parse(calls[1].options.body);
  assert.equal(telegramPayload.chat_id, '-100123456');
  assert.match(telegramPayload.text, /DH-&lt;1&gt;/);
  assert.match(telegramPayload.text, /Công ty A &amp; B/);
  assert.match(telegramPayload.text, /125\.000 đ/);
});

test('failed n8n delivery does not block direct Telegram for orders', async (t) => {
  const ownerId = `telegram_n8n_failure_${Date.now()}`;
  db.create('api_keys', {
    ownerId,
    telegramBotToken: 'test-bot-token',
    telegramGroupChatId: '-100123456',
    enabled: true,
    notifyNewOrder: true,
  });

  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const originalWarn = console.warn;
  const calls = [];
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.error = originalError;
    console.warn = originalWarn;
  });
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).startsWith('https://api.telegram.org/')) {
      return { ok: true, status: 200, text: async () => '' };
    }
    return { ok: false, status: 503, text: async () => '' };
  };
  console.error = () => {};
  console.warn = () => {};

  await dispatchNewOrderNotification(ownerId, { id: 'order-test-failure' }, 'sync');

  assert.equal(calls[0], 'https://n8n.test.invalid/webhook');
  assert.match(calls[1], /^https:\/\/api\.telegram\.org\/bot/);
  assert.equal(calls.length, 2);
});

test('new order notifications respect the disabled setting', async (t) => {
  const ownerId = `telegram_disabled_${Date.now()}`;
  db.create('api_keys', {
    ownerId,
    telegramBotToken: 'test-bot-token',
    telegramGroupChatId: '-100123456',
    enabled: true,
    notifyNewOrder: false,
  });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => {
    assert.fail('Telegram should not be called when order notifications are disabled');
  };

  await dispatchNewOrderNotification(ownerId, { id: 'order-test-2' }, 'batch');
});

test('credentials prefer enabled token record and allow enabled undefined', async (t) => {
  const ownerId = `telegram_credentials_${Date.now()}`;
  // Bản ghi trùng id === ownerId, thiếu token và thiếu enabled (lỗi cũ TG-03).
  db.create('api_keys', { id: ownerId, ownerId });
  // Bản ghi thật: có token nhưng enabled undefined — vẫn phải gửi.
  db.create('api_keys', {
    ownerId,
    telegramBotToken: 'test-bot-token',
    telegramGroupChatId: '-100123456',
    notifyNewOrder: true,
  });

  const originalFetch = globalThis.fetch;
  const calls = [];
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return { ok: true, status: 200, text: async () => '' };
  };

  await dispatchNewOrderNotification(ownerId, { id: 'order-test-credentials' }, 'batch');

  const telegramCall = calls.find(c => c.url.startsWith('https://api.telegram.org/'));
  assert.ok(telegramCall);
  assert.equal(JSON.parse(telegramCall.options.body).chat_id, '-100123456');
});

test('credentials fall back to settings when api_keys token is disabled', async (t) => {
  const ownerId = `telegram_settings_${Date.now()}`;
  db.create('api_keys', {
    ownerId,
    telegramBotToken: 'disabled-bot-token',
    telegramGroupChatId: '-100999999',
    enabled: false,
    notifyNewOrder: true,
  });
  db.create('settings', {
    id: ownerId,
    telegramBotToken: 'test-bot-token',
    telegramGroupChatId: '-100123456',
  });

  const originalFetch = globalThis.fetch;
  const calls = [];
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return { ok: true, status: 200, text: async () => '' };
  };

  await dispatchNewOrderNotification(ownerId, { id: 'order-test-settings' }, 'batch');

  const telegramCall = calls.find(c => c.url.startsWith('https://api.telegram.org/'));
  assert.ok(telegramCall);
  assert.equal(JSON.parse(telegramCall.options.body).chat_id, '-100123456');
});

test.after(() => {
  db.close();
  for (const suffix of ['', '-shm', '-wal']) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
});
