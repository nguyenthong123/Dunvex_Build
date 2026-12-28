import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';

const { mapOutboxEvent } = await import('./core-map.js');
const { listOutboxEvents } = await import('./outbox.js');
const { buildProductPayload, enqueueBackfill, backfillEventId } =
  await import('./web650-backfill-catalog.mjs');

const OWNER = 'owner-650';
function coreRow(id, extra = {}) {
  return {
    id, sku: `SKU-${id}`, barcode: '', name: `Hang ${id}`, unit: 'cai',
    cost_price: 1000, retail_price: 2000, current_stock: 7,
    updated_at: '2026-12-28T01:00:00.000Z', is_deleted: 0,
    extra_data: {
      legacy_entity: 'product', legacy_owner_id: OWNER, legacy_op: 'create',
      server_version: 4, base_version: 2, ...extra,
    },
  };
}
function fixtureDb() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE products (id TEXT PRIMARY KEY, doc TEXT)');
  const doc = { id: 'cat-650', ownerId: OWNER, name: 'Hang cat-650',
    category: '  Tran chim  ', stock: 7 };
  db.prepare('INSERT INTO products VALUES (?,?)').run(doc.id, JSON.stringify(doc));
  return db;
}
function entries() {
  return [
    { kind: 'category', id: 'cat-650', category: 'Tran chim',
      core_server_version: 4,
      core_payload: buildProductPayload(coreRow('cat-650'),
        { category: 'Tran chim' }, 'category') },
    { kind: 'stub', id: 'stub-650', core_server_version: 4,
      core_payload: buildProductPayload(coreRow('stub-650',
        { current_stock: 0 }), { legacyMissingProduct: true }, 'stub') },
  ];
}

test('WEB-650 mapCatalog giu category + legacyMissingProduct', () => {
  const mapped = mapOutboxEvent({
    event_id: 'ev-650-a', owner_id: OWNER, seq: 1, entity: 'product',
    entity_id: 'cat-650', op: 'update',
    payload: { name: 'Hang', category: ' Tran chim ',
      legacyMissingProduct: true, stock: 3, priceSell: 2000 },
    created_at: '2026-12-28T02:00:00.000Z',
  }, {});
  assert.deepEqual(mapped.errors, []);
  assert.equal(mapped.events[0].payload.extra_data.category, 'Tran chim');
  assert.equal(mapped.events[0].payload.extra_data.legacyMissingProduct, true);
});

test('WEB-650 buildProductPayload chi them extra, giu ton/gia Core', () => {
  const p = entries()[0].core_payload;
  assert.equal(p.current_stock, 7);
  assert.equal(p.cost_price, 1000);
  assert.equal(p.retail_price, 2000);
  assert.equal(p.extra_data.category, 'Tran chim');
  assert.equal(p.extra_data.is_backfill, true);
  assert.equal(p.extra_data.server_version, undefined);
  assert.equal(p.extra_data.base_version, undefined);
});

test('WEB-650 enqueue replay 2 lan idempotent, event backfill| chan notify', () => {
  const db = fixtureDb();
  const first = enqueueBackfill(db, { ownerId: OWNER, entries: entries() });
  assert.deepEqual(first,
    { scanned: 2, enqueued: 2, skipped: 0, category: 1, stub: 1 });
  const second = enqueueBackfill(db, { ownerId: OWNER, entries: entries() });
  assert.deepEqual(second,
    { scanned: 2, enqueued: 0, skipped: 2, category: 1, stub: 1 });
  const events = listOutboxEvents(db, OWNER);
  assert.equal(events.length, 2);
  for (const event of events) {
    assert.ok(event.event_id.startsWith('backfill|web650|'), event.event_id);
    assert.ok(event.event_id.length <= 128);
    const mapped = mapOutboxEvent(event,
      { baseVersions: { [event.entity_id]: 4 } });
    assert.deepEqual(mapped.errors, []);
    assert.equal(mapped.events.length, 1);
    assert.equal(mapped.events[0].entity_type, 'products');
    assert.equal(mapped.events[0].payload.base_version, 4);
    assert.equal(mapped.events[0].payload.extra_data.is_backfill, true);
  }
  assert.equal(mapOutboxEvent(events[0], {}).events[0]
    .payload.extra_data.category, 'Tran chim');
  assert.equal(mapOutboxEvent(events[1], {}).events[0]
    .payload.extra_data.legacyMissingProduct, true);
  db.close();
});

test('WEB-650 dry-run khong ghi, chan category doc cu khong khop + stub con catalog', () => {
  const db = fixtureDb();
  const out = enqueueBackfill(db, { ownerId: OWNER, entries: entries(), dryRun: true });
  assert.equal(out.enqueued, 2);
  assert.equal(listOutboxEvents(db, OWNER).length, 0);
  const wrong = entries();
  wrong[0] = { ...wrong[0], category: 'Khac' };
  assert.throws(() => enqueueBackfill(db, { ownerId: OWNER, entries: wrong }),
    /category/);
  const stubInCatalog = entries();
  stubInCatalog[1] = { ...stubInCatalog[1], id: 'cat-650',
    core_payload: buildProductPayload(coreRow('cat-650'),
      { legacyMissingProduct: true }, 'stub') };
  assert.throws(() => enqueueBackfill(db,
    { ownerId: OWNER, entries: [stubInCatalog[1]] }), /stub/);
  assert.equal(listOutboxEvents(db, OWNER).length, 0);
  db.close();
});

test('WEB-650 core-map tu choi product backfill thieu dau backfill', () => {
  const mapped = mapOutboxEvent({
    event_id: 'random-uuid', owner_id: OWNER, seq: 1, entity: 'product',
    entity_id: 'cat-650', op: 'update',
    payload: { _web650_product_only: true,
      _core_payload: entries()[0].core_payload },
    created_at: '2026-12-28T02:00:00.000Z',
  }, {});
  assert.equal(mapped.events.length, 0);
  assert.match(mapped.errors.join(' '), /backfill/);
  assert.equal(backfillEventId(OWNER, 'category', 'cat-650'),
    'backfill|web650|owner-650|category|cat-650');
});
