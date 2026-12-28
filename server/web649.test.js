import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';

const { mapOutboxEvent } = await import('./core-map.js');
const { listOutboxEvents } = await import('./outbox.js');
const { buildDateOnlyPayload, enqueueBackfill, backfillEventId } =
  await import('./web649-backfill-order-date.mjs');

const OWNER = 'owner-649';
function coreRow(id, orderType, total, paid, extra = {}) {
  return {
    id, order_code: `CODE-${id}`, customer_id: 'cust-649',
    total_amount: total, paid_amount: paid, status: 'CONFIRMED',
    payment_status: paid > 0 ? 'PARTIAL' : 'UNPAID',
    branch_id: 'branch-649', confirmed_at: null,
    updated_at: '2026-12-28T01:07:25.659Z', is_deleted: 0,
    extra_data: {
      legacy_owner_id: OWNER, legacy_entity: orderType === 'SALE' ? 'order' : 'purchase_order',
      order_type: orderType, server_version: 6, base_version: 3,
      supplier_id: orderType === 'PURCHASE' ? 'sup-649' : '',
      items: [{ product_id: 'prod-649', product_name: 'Hang 649', quantity: 40,
        unit_price: 12938, subtotal: 517520 }],
      customer_name: 'Khach 649', totalCost: 900000, ...extra,
    },
  };
}
function fixtureDb() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE orders (id TEXT PRIMARY KEY, doc TEXT);'
    + 'CREATE TABLE purchase_orders (id TEXT PRIMARY KEY, doc TEXT);');
  const sale = { id: 'sale-649', ownerId: OWNER, orderDate: '2026-12-22',
    totalAmount: 13143449, status: 'Don chot', customerId: 'cust-649',
    items: [{ productId: 'prod-649', qty: 50, price: 12938 }] };
  const po = { id: 'po-649', ownerId: OWNER, orderDate: '2026-07-15',
    totalAmount: 2000000, status: 'Da nhap', supplierId: 'sup-649', items: [] };
  db.prepare('INSERT INTO orders VALUES (?,?)').run(sale.id, JSON.stringify(sale));
  db.prepare('INSERT INTO purchase_orders VALUES (?,?)').run(po.id, JSON.stringify(po));
  return db;
}
function entries() {
  return [
    { kind: 'order', id: 'sale-649', order_date: '2026-12-22',
      core_server_version: 6,
      core_payload: buildDateOnlyPayload(coreRow('sale-649', 'SALE', 13014069, 0,
        { order_date: '2026-12-26' }), '2026-12-22') },
    { kind: 'purchase_order', id: 'po-649', order_date: '2026-07-15',
      core_server_version: 2,
      core_payload: buildDateOnlyPayload(coreRow('po-649', 'PURCHASE', 2000000, 500000),
        '2026-07-15') },
  ];
}

test('WEB-649 buildDateOnlyPayload chi doi order_date, giu total/paid/items Core', () => {
  const p = entries()[0].core_payload;
  assert.equal(p.total_amount, 13014069);
  assert.equal(p.paid_amount, 0);
  assert.equal(p.extra_data.order_date, '2026-12-22');
  assert.equal(p.extra_data.is_backfill, true);
  assert.equal(p.extra_data.items[0].quantity, 40);
  assert.equal(p.extra_data.customer_name, 'Khach 649');
  assert.equal(p.extra_data.server_version, undefined);
  assert.equal(p.debt_amount, undefined);
  assert.equal(p.supplier_id, undefined);
});

test('WEB-649 enqueue replay 2 lan idempotent, event_id backfill| chan notify', () => {
  const db = fixtureDb();
  const first = enqueueBackfill(db, { ownerId: OWNER, entries: entries() });
  assert.deepEqual(first, { scanned: 2, enqueued: 2, skipped: 0, sale: 1, purchase: 1 });
  const second = enqueueBackfill(db, { ownerId: OWNER, entries: entries() });
  assert.deepEqual(second, { scanned: 2, enqueued: 0, skipped: 2, sale: 1, purchase: 1 });
  const events = listOutboxEvents(db, OWNER);
  assert.equal(events.length, 2);
  for (const event of events) {
    assert.ok(event.event_id.startsWith('backfill|web649|'), event.event_id);
    assert.ok(event.event_id.length <= 128);
    const mapped = mapOutboxEvent(event, { baseVersions: { [event.entity_id]: 6 } });
    assert.deepEqual(mapped.errors, []);
    assert.equal(mapped.events.length, 1);
    assert.equal(mapped.events[0].entity_type, 'orders');
    assert.equal(mapped.events[0].action, 'UPSERT');
    assert.equal(mapped.events[0].payload.base_version, 6);
    assert.equal(mapped.events[0].payload.extra_data.is_backfill, true);
  }
  const sale = mapOutboxEvent(events[0], {}).events[0].payload;
  assert.equal(sale.total_amount, 13014069);
  assert.equal(sale.extra_data.order_date, '2026-12-22');
  db.close();
});

test('WEB-649 dry-run khong ghi outbox', () => {
  const db = fixtureDb();
  const out = enqueueBackfill(db, { ownerId: OWNER, entries: entries(), dryRun: true });
  assert.equal(out.enqueued, 2);
  assert.equal(listOutboxEvents(db, OWNER).length, 0);
  db.close();
});

test('WEB-649 loai TEST PO va chan ngay doc cu khong khop allowlist', () => {
  const db = fixtureDb();
  const testEntry = { kind: 'purchase_order', id: 'TEST_TEST_1784767517',
    order_date: '2026-07-15', core_server_version: 1,
    core_payload: buildDateOnlyPayload(
      coreRow('TEST_TEST_1784767517', 'PURCHASE', 2000000, 0), '2026-07-15') };
  assert.throws(() => enqueueBackfill(db, { ownerId: OWNER, entries: [testEntry] }),
    /TEST/);
  const wrongDate = entries();
  wrongDate[0] = { ...wrongDate[0], order_date: '2026-12-21' };
  assert.throws(() => enqueueBackfill(db, { ownerId: OWNER, entries: wrongDate }),
    /order_date/);
  assert.equal(listOutboxEvents(db, OWNER).length, 0);
  db.close();
});

test('WEB-649 core-map tu choi date-only thieu dau backfill', () => {
  const payload = { _web649_date_only: true,
    _core_payload: entries()[0].core_payload };
  const mapped = mapOutboxEvent({ event_id: 'random-uuid', owner_id: OWNER, seq: 1,
    entity: 'order', entity_id: 'sale-649', op: 'update', payload,
    created_at: '2026-12-28T02:00:00.000Z' }, {});
  assert.equal(mapped.events.length, 0);
  assert.match(mapped.errors.join(' '), /backfill/);
  assert.equal(backfillEventId(OWNER, 'order', 'sale-649'),
    'backfill|web649|owner-649|order|sale-649');
});
