import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dbPath = path.join(os.tmpdir(), `dunvex-setup-telegram-${process.pid}.db`);
process.env.NODE_ENV = 'test';
process.env.DUNVEX_DB_PATH = dbPath;
delete process.env.N8N_ALERT_HUB_URL;

const db = await import('../db.js');
const { createSession } = await import('../auth-session.js');
const { default: setupTelegram } = await import('./setup-telegram.js');
const { default: telegramNotify } = await import('./telegram-notify.js');
const { dispatchNotification, dispatchNewOrderNotification } = await import('../telegram-helper.js');
db.load();

let seq = 0;
function makeOwner() {
  const ownerId = `tg_owner_${Date.now()}_${seq++}`;
  db.create('users', {
    id: ownerId, uid: ownerId, ownerId,
    email: `${ownerId}@example.test`, role: 'admin',
  });
  const { token } = createSession(db.get('users', ownerId));
  return { ownerId, token };
}

function mockRes() {
  return {
    statusCode: 0,
    body: null,
    setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    end() { return this; },
  };
}

async function call(handler, { token, body = {}, method = 'POST', query = {} }) {
  const res = mockRes();
  await handler({
    method,
    query,
    body,
    headers: {
      host: 'example.test',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  }, res);
  return res;
}

function mockFetch(t, impl) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return impl(String(url), options);
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  return calls;
}

const okJson = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '' });

function assertCleared(doc) {
  assert.equal(doc.telegramBotToken, '');
  assert.equal(doc.telegramChatId, '');
  assert.equal(doc.telegramGroupChatId, '');
  assert.equal(doc.telegramEnabled, false);
}

test('A2-1 disconnect succeeds when api_keys.enabled === false and clears Telegram', async (t) => {
  const { ownerId, token } = makeOwner();
  db.create('api_keys', {
    id: ownerId, ownerId, key: 'dvx_test_1', enabled: false,
    telegramBotToken: '111:token-one', telegramChatId: '123',
    telegramGroupChatId: '-100123', telegramEnabled: true,
  });
  const calls = mockFetch(t, okJson);

  const res = await call(setupTelegram, { token, body: { ownerId, disconnect: true } });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.disconnected, true);
  assertCleared(db.get('api_keys', ownerId));
  assert.equal(calls.filter(c => c.url.includes('/deleteWebhook')).length, 1);
});

test('A2-2 disconnect clears duplicate api_keys and settings, then dispatch sends nothing', async (t) => {
  const { ownerId, token } = makeOwner();
  db.create('api_keys', {
    id: ownerId, ownerId, enabled: true,
    telegramBotToken: '222:token-two', telegramGroupChatId: '-100222', telegramEnabled: true,
  });
  const duplicate = db.create('api_keys', {
    ownerId, enabled: true,
    telegramBotToken: '333:token-three', telegramChatId: '333', telegramEnabled: true,
  });
  db.create('settings', {
    id: ownerId,
    telegramBotToken: '444:token-four', telegramGroupChatId: '-100444',
  });
  const calls = mockFetch(t, okJson);

  const res = await call(setupTelegram, { token, body: { ownerId, disconnect: true } });
  assert.equal(res.statusCode, 200);
  assertCleared(db.get('api_keys', ownerId));
  assertCleared(db.get('api_keys', duplicate.id));
  assertCleared(db.get('settings', ownerId));

  calls.length = 0;
  await dispatchNotification(ownerId, 'order', 'hello');
  await dispatchNewOrderNotification(ownerId, { id: 'order-after-disconnect' }, 'test');
  assert.equal(calls.filter(c => c.url.startsWith('https://api.telegram.org/')).length, 0);
});

test('A2-3 disconnect still clears DB when deleteWebhook fails', async (t) => {
  const { ownerId, token } = makeOwner();
  db.create('api_keys', {
    id: ownerId, ownerId, enabled: false,
    telegramBotToken: '555:revoked-token', telegramGroupChatId: '-100555', telegramEnabled: true,
  });
  mockFetch(t, async () => { throw new Error('network down'); });
  const originalWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = originalWarn; });

  const res = await call(setupTelegram, { token, body: { ownerId, disconnect: true } });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assertCleared(db.get('api_keys', ownerId));
});

test('A2-4 telegramEnabled false saves without setWebhook and blocks every event', async (t) => {
  const { ownerId, token } = makeOwner();
  db.create('api_keys', {
    id: ownerId, ownerId, enabled: true,
    telegramBotToken: '666:broken-token', telegramGroupChatId: '-100666', telegramEnabled: true,
  });
  const calls = mockFetch(t, async () => { throw new Error('fetch must not be called'); });

  const res = await call(setupTelegram, {
    token,
    body: {
      ownerId, botToken: '666:broken-token', telegramChatId: '-100666',
      telegramEnabled: false, notifyNewOrder: true,
    },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.telegramEnabled, false);
  assert.equal(calls.filter(c => c.url.includes('/setWebhook')).length, 0);
  const saved = db.get('api_keys', ownerId);
  assert.equal(saved.telegramEnabled, false);
  assert.equal(saved.telegramBotToken, '666:broken-token');

  for (const eventType of ['order', 'trash_moved', 'approval_decision', 'eod_report']) {
    await dispatchNotification(ownerId, eventType, 'must not send');
  }
  assert.equal(calls.length, 0);
});

test('A2-5 telegram-notify after disconnect skips auto events but errors on test', async (t) => {
  const { ownerId, token } = makeOwner();
  db.create('api_keys', {
    id: ownerId, ownerId, enabled: true,
    telegramBotToken: '', telegramChatId: '', telegramGroupChatId: '', telegramEnabled: false,
  });
  mockFetch(t, async () => { throw new Error('fetch must not be called'); });

  const auto = await call(telegramNotify, {
    body: { ownerId, eventType: 'order', message: 'auto' },
  });
  assert.equal(auto.statusCode, 200);
  assert.deepEqual(
    { success: auto.body.success, skipped: auto.body.skipped },
    { success: true, skipped: true },
  );

  const manual = await call(telegramNotify, {
    token,
    body: { ownerId, eventType: 'test', isTest: true, message: 'test' },
  });
  assert.equal(manual.statusCode, 400);
  assert.equal(manual.body.success, false);
  assert.match(manual.body.error, /đang tắt/);
});

test('A2-6 saving a new valid Telegram config works without an enabled API key', async (t) => {
  const { ownerId, token } = makeOwner();
  const calls = mockFetch(t, okJson);

  const res = await call(setupTelegram, {
    token,
    body: {
      ownerId, botToken: '777:valid-token', telegramChatId: '-100777',
      telegramEnabled: true, notifyNewOrder: true,
    },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(calls.filter(c => c.url.includes('/setWebhook')).length, 1);
  const saved = db.get('api_keys', ownerId);
  assert.equal(saved.enabled, false);
  assert.equal(saved.telegramEnabled, true);
  assert.equal(saved.telegramBotToken, '777:valid-token');
  assert.equal(saved.telegramGroupChatId, '-100777');

  const config = await call(setupTelegram, {
    token, method: 'GET', query: { ownerId },
  });
  assert.equal(config.statusCode, 200);
  assert.equal(config.body.telegramEnabled, true);
  assert.equal(config.body.connected, true);

  calls.length = 0;
  await dispatchNewOrderNotification(ownerId, { id: 'order-valid' }, 'test');
  assert.equal(calls.filter(c => c.url.includes('/sendMessage')).length, 1);
});

const telegramErrorJson = (status, description, parameters) => async () => ({
  ok: false,
  status,
  json: async () => ({ ok: false, error_code: status, description, parameters }),
  text: async () => JSON.stringify({ ok: false, error_code: status, description, parameters }),
});

test('TG-CHAT-1 saving enabled config with chat not found is rejected and not stored', async (t) => {
  const { ownerId, token } = makeOwner();
  const calls = mockFetch(t, telegramErrorJson(400, 'Bad Request: chat not found'));

  const res = await call(setupTelegram, {
    token,
    body: {
      ownerId, botToken: '888:valid-token', telegramChatId: '-100888',
      telegramEnabled: true, notifyNewOrder: true,
    },
  });

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, 'TELEGRAM_CHAT_NOT_FOUND');
  assert.match(res.body.error, /Không tìm thấy nhóm\/chat Telegram/);
  assert.match(res.body.error, /thêm bot lại vào nhóm/);
  assert.doesNotMatch(res.body.error, /888:valid-token/);
  // Kiểm tra chat trước, không setWebhook, không lưu cấu hình bật dở.
  assert.equal(calls.filter(c => c.url.includes('/getChat')).length, 1);
  assert.equal(calls.filter(c => c.url.includes('/setWebhook')).length, 0);
  assert.equal(db.get('api_keys', ownerId), null);
});

test('TG-CHAT-2 migrated group reports the new chat id', async (t) => {
  const { ownerId, token } = makeOwner();
  mockFetch(t, telegramErrorJson(
    400,
    'Bad Request: group chat was upgraded to a supergroup chat',
    { migrate_to_chat_id: -100999888777 },
  ));

  const res = await call(setupTelegram, {
    token,
    body: {
      ownerId, botToken: '888:valid-token', telegramChatId: '-999888',
      telegramEnabled: true,
    },
  });

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'TELEGRAM_CHAT_MIGRATED');
  assert.match(res.body.error, /-100999888777/);
  assert.equal(db.get('api_keys', ownerId), null);
});

test('TG-CHAT-3 test message with chat not found errors in Vietnamese without retrying', async (t) => {
  const { ownerId, token } = makeOwner();
  db.create('api_keys', {
    id: ownerId, ownerId, enabled: false,
    telegramBotToken: '888:valid-token', telegramGroupChatId: '-100888',
    telegramEnabled: true,
  });
  const calls = mockFetch(t, telegramErrorJson(400, 'Bad Request: chat not found'));
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  t.after(() => { console.error = originalError; console.warn = originalWarn; });

  const res = await call(telegramNotify, {
    token,
    body: { ownerId, eventType: 'test', isTest: true, message: 'test' },
  });

  assert.equal(res.statusCode, 502);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, 'TELEGRAM_CHAT_NOT_FOUND');
  assert.match(res.body.error, /Không tìm thấy nhóm\/chat Telegram/);
  assert.doesNotMatch(res.body.error, /888:valid-token/);
  assert.equal(calls.filter(c => c.url.includes('/sendMessage')).length, 1);
});

test('TG-CHAT-4 disconnect then reconnect with a reachable chat works again', async (t) => {
  const { ownerId, token } = makeOwner();
  db.create('api_keys', {
    id: ownerId, ownerId, enabled: false,
    telegramBotToken: '888:valid-token', telegramGroupChatId: '-100888',
    telegramEnabled: true,
  });
  const calls = mockFetch(t, okJson);

  const disconnected = await call(setupTelegram, {
    token, body: { ownerId, disconnect: true },
  });
  assert.equal(disconnected.statusCode, 200);
  assertCleared(db.get('api_keys', ownerId));

  calls.length = 0;
  const reconnected = await call(setupTelegram, {
    token,
    body: {
      ownerId, botToken: '888:valid-token', telegramChatId: '-100888',
      telegramEnabled: true, notifyNewOrder: true,
    },
  });
  assert.equal(reconnected.statusCode, 200);
  assert.equal(reconnected.body.verified, true);
  assert.equal(calls.filter(c => c.url.includes('/getChat')).length, 1);
  assert.equal(calls.filter(c => c.url.includes('/setWebhook')).length, 1);
  const saved = db.get('api_keys', ownerId);
  assert.equal(saved.telegramEnabled, true);
  assert.equal(saved.telegramGroupChatId, '-100888');
});

test.after(() => {
  db.close();
  for (const suffix of ['', '-shm', '-wal']) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
});
