import assert from 'node:assert/strict';
import { test } from 'node:test';

const { buildCorePush } = await import('./core-map.js');
const OPTS = { branchId: 'branch-625', warehouseId: 'wh-625' };
function ev(seq, op, payload) {
  return { event_id: `ev-625-${seq}`, owner_id: 'owner-625', seq, entity: 'order',
    entity_id: 'ord-guest-625', op, payload, created_at: '2026-12-26T07:22:22.607Z' };
}
const guest = (total) => ({ customerId: null, customerName: 'ANH THINH 625',
  status: 'Đơn chốt', orderDate: '2026-12-26', totalAmount: total, paidAmount: 0,
  items: [{ productId: 'prod-625', qty: 1, price: total }] });
const ledger = (p) => p.events.filter((e) => e.entity_type === 'debts_ledger');

test('WEB-625 replay/recreate don guest dedupe guest_debt_<order_id>, khong _r<seq> trung', () => {
  const first = buildCorePush([ev(4432, 'create', guest(4861000))], OPTS);
  assert.deepEqual(ledger(first.push).map((e) => e.entity_id), ['guest_debt_ord-guest-625']);
  assert.equal(ledger(first.push)[0].payload.amount, 4861000);
  // Xoa don app cu: payload toi thieu {id,deleted} khong sinh rev (seq4631 that).
  const del = buildCorePush([ev(4631, 'delete',
    { id: 'ord-guest-625', deleted: true, _core_base_version: 2 })],
    { ...OPTS, baseVersions: { 'ord-guest-625': 2 } });
  assert.deepEqual(ledger(del.push), []);
  // Tao lai cung id sau xoa (RESTORE, co base, total da sua 4811000 nhu seq4633):
  // guest_debt_ord-guest-625 da ghi so + adj delta da dua net ve 4811000,
  // khong duoc sinh dong _r4633 trung 4811000 nua.
  const again = buildCorePush([ev(4633, 'create', guest(4811000))],
    { ...OPTS, baseVersions: { 'ord-guest-625': 3 } });
  assert.equal(again.push.events.find((e) => e.entity_type === 'orders').action, 'RESTORE');
  assert.deepEqual(ledger(again.push), [],
    'recreate khong sinh guest-debt trung (_r<seq> hay cung id khac so tien)');
  // Gui lai chinh seq4633 (replay) van khong sinh trung.
  const replay = buildCorePush([ev(4633, 'create', guest(4811000))],
    { ...OPTS, baseVersions: { 'ord-guest-625': 3 } });
  assert.deepEqual(ledger(replay.push), []);
});

test('WEB-625 create guest that lan dau van ghi no dung 1 lan id xac dinh', () => {
  const a = buildCorePush([ev(10, 'create', guest(4811000))], OPTS);
  const b = buildCorePush([ev(10, 'create', guest(4811000))], OPTS);
  assert.deepEqual(ledger(a.push).map((e) => [e.entity_id, e.event_id, e.payload.amount]),
    ledger(b.push).map((e) => [e.entity_id, e.event_id, e.payload.amount]));
  assert.equal(ledger(a.push)[0].entity_id, 'guest_debt_ord-guest-625');
});

test('WEB-625 SQL go _r4633 idempotent: 9622000->4811000, chay lai khong doi', async () => {
  const Database = (await import('better-sqlite3')).default;
  const { readFileSync } = await import('node:fs');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE customers(id TEXT PRIMARY KEY,code TEXT DEFAULT '',name TEXT DEFAULT '',phone TEXT DEFAULT '',address TEXT DEFAULT '',current_debt REAL DEFAULT 0,extra_data TEXT DEFAULT '{}',is_deleted INTEGER DEFAULT 0,updated_at TEXT);
  CREATE TABLE debts_ledger(id TEXT PRIMARY KEY,transaction_code TEXT DEFAULT '',customer_id TEXT DEFAULT '',transaction_type TEXT DEFAULT '',amount REAL DEFAULT 0,balance_after REAL DEFAULT 0,extra_data TEXT DEFAULT '{}',is_deleted INTEGER DEFAULT 0,updated_at TEXT);
  CREATE TABLE sync_journal(cursor_seq INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT UNIQUE,id TEXT DEFAULT '',user_id TEXT DEFAULT '',device_id TEXT DEFAULT '',entity_type TEXT,entity_id TEXT,action TEXT,payload TEXT,created_at TEXT);`);
  const rid = 'guest_debt_order_create_207d55b5-54f5-41ce-a183-5417ffa86bd5_order_d0716e80_r4633';
  db.prepare('INSERT INTO customers VALUES (?,?,?,?,?,?,?,?,?)').run('guest_ANH THINH KHACH DAK RMANG','','ANH THINH KHACH DAK RMANG','','',9622000,'{}',0,'2026-12-26T18:11:26Z');
  db.prepare('INSERT INTO debts_ledger VALUES (?,?,?,?,?,?,?,?,?)').run(rid,rid,'guest_ANH THINH KHACH DAK RMANG','RECEIVABLE',4811000,9622000,'{}',0,'2026-12-26T07:22:22Z');
  const j = db.prepare('INSERT INTO sync_journal(event_id,user_id,device_id,entity_type,entity_id,action,payload,created_at) VALUES (?,?,?,?,?,?,?,?)');
  j.run('ev-r4633:guest-debt','u1','legacy-outbox-x','debts_ledger',rid,'UPSERT',JSON.stringify({id:rid,amount:4811000,is_deleted:false}),'2026-12-26T17:34:09Z');
  j.run('ev-cust','u1','legacy-outbox-x','customers','guest_ANH THINH KHACH DAK RMANG','UPSERT',JSON.stringify({id:'guest_ANH THINH KHACH DAK RMANG',name:'ANH THINH KHACH DAK RMANG',is_deleted:false}),'2026-12-26T07:22:22Z');
  const sql = readFileSync(new URL('./web625-remove-r4633.sql', import.meta.url), 'utf8');
  db.exec(sql);
  const snap = () => ({
    debt: db.prepare('SELECT current_debt FROM customers').get().current_debt,
    active: db.prepare('SELECT count(*) c FROM debts_ledger WHERE is_deleted=0').get().c,
    markers: db.prepare("SELECT count(*) c FROM sync_journal WHERE event_id LIKE 'web625-remove-r4633:%'").get().c,
    custPayload: JSON.parse(db.prepare("SELECT payload FROM sync_journal WHERE event_id='web625-remove-r4633:customers'").get().payload).current_debt,
  });
  assert.deepEqual(snap(), { debt: 4811000, active: 0, markers: 2, custPayload: 4811000 });
  db.exec(sql);
  assert.deepEqual(snap(), { debt: 4811000, active: 0, markers: 2, custPayload: 4811000 });
});
