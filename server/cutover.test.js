import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCutoverMiddleware, parseCutoverOwnerIds } from './cutover.js';

const ND = 'owner-nd-test';
const TC = 'owner-tc-test';

function run(mw, req) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; resolve({ next: false, res: this }); return this; },
    };
    mw({ headers: {}, query: {}, body: {}, ...req }, res, () => resolve({ next: true, res }));
  });
}

const sessions = {
  'tok-nd': { user: { uid: 'staff-nd', ownerId: ND, email: 'nd@test' } },
  'tok-tc': { user: { uid: TC, ownerId: TC, email: 'tc@test' } },
  'tok-admin': { user: { uid: 'admin', ownerId: 'admin', email: 'dunvex.green@gmail.com' } },
};
const mw = createCutoverMiddleware({
  ownerIds: parseCutoverOwnerIds(ND),
  resolveSessionFn: (t) => sessions[t] || null,
  lookupFn: (k) => (k === 'key-nd' ? ND : ''),
});

test('WEB-612 chan ghi owner cutover qua session, doc van qua', async () => {
  const write = await run(mw, { method: 'POST', path: '/data/orders', headers: { authorization: 'Bearer tok-nd' } });
  assert.equal(write.next, false);
  assert.equal(write.res.statusCode, 423);
  assert.equal(write.res.body.code, 'CUTOVER_READ_ONLY');
  const read = await run(mw, { method: 'GET', path: '/data/orders', headers: { authorization: 'Bearer tok-nd' } });
  assert.equal(read.next, true);
});

test('WEB-612 owner khac ghi binh thuong, dang nhap van qua', async () => {
  const tc = await run(mw, { method: 'POST', path: '/sync/push', headers: { authorization: 'Bearer tok-tc' } });
  assert.equal(tc.next, true);
  const login = await run(mw, { method: 'POST', path: '/auth/login', headers: { 'x-owner-id': ND } });
  assert.equal(login.next, true);
});

test('WEB-612 chan duong api-key, body owner, super admin chon owner cutover', async () => {
  const byKey = await run(mw, { method: 'POST', path: '/order-webhook', headers: { 'x-api-key': 'key-nd' } });
  assert.equal(byKey.res.statusCode, 423);
  const byBody = await run(mw, { method: 'POST', path: '/import-data', body: { ownerId: ND } });
  assert.equal(byBody.res.statusCode, 423);
  const byAdmin = await run(mw, { method: 'PUT', path: '/data/orders/1', headers: { authorization: 'Bearer tok-admin', 'x-owner-id': ND } });
  assert.equal(byAdmin.res.statusCode, 423);
  const adminTc = await run(mw, { method: 'PUT', path: '/data/orders/1', headers: { authorization: 'Bearer tok-admin', 'x-owner-id': TC } });
  assert.equal(adminTc.next, true);
});

test('WEB-612 env rong thi khong chan ai', async () => {
  const off = createCutoverMiddleware({ ownerIds: parseCutoverOwnerIds(''), resolveSessionFn: (t) => sessions[t] || null, lookupFn: () => '' });
  const r = await run(off, { method: 'DELETE', path: '/data/orders/1', headers: { authorization: 'Bearer tok-nd' } });
  assert.equal(r.next, true);
});
