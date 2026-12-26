import assert from 'node:assert/strict';
import { test } from 'node:test';

// WEB-605: core-map phai giu buyPrice tung dong + totalCost/
// totalProfit/discount/rebate/ship vao extra, payment_status suy
// tu paid/total. Du lieu TEST tu tao, khong day mang.
const { buildCorePush, validateCoreEvent } = await import('./core-map.js');
const OPTS = { branchId: 'branch-test-605', warehouseId: 'wh-test-605' };
const ev = (seq, entity, entityId, op, payload) => ({
  event_id: `ev-605-${seq}`, owner_id: 'owner-test-605', seq, entity,
  entity_id: entityId, op, payload,
  created_at: '2026-12-25T09:00:00.000Z',
});
const orderPayload = (paidAmount) => ({
  orderCode: 'TEST-WEB605-001', customerId: 'cust-605',
  status: 'Đơn chốt', totalAmount: 1150000, paidAmount,
  subTotal: 1100000, totalCost: 800000, totalProfit: 300000,
  discountValue: 50000, rebateAmount: 0, adjustmentValue: 100000,
  items: [{
    id: 'line-605-1', productId: '', sku: 'DV-605', name: 'Hang cu',
    qty: 10, price: 110000, buyPrice: 80000,
  }, {
    id: 'line-605-2', productId: 'prod-605', name: 'Thieu gia von',
    qty: 1, price: 0,
  }],
});

test('WEB-605 map don giu buyPrice + totalCost/totalProfit/discount/ship', () => {
  const { push, errors } = buildCorePush([
    ev(1, 'order', 'ord-605', 'update', orderPayload(1150000)),
  ], OPTS);
  assert.deepEqual(errors, []);
  const order = push.events.find((e) => e.entity_type === 'orders').payload;
  assert.equal(order.paid_amount, 1150000);
  assert.equal(order.payment_status, 'PAID');
  assert.equal(order.extra_data.totalCost, 800000);
  assert.equal(order.extra_data.total_cost, 800000);
  // WEB-622 audit: totalProfit tinh lai total-cost-shipping
  // (1.150.000-800.000-100.000), khong copy stored 300.000 lech
  // cong thuc WEB-611 nhu don Nhat Dang lech 310.000.
  assert.equal(order.extra_data.totalProfit, 250000);
  assert.equal(order.extra_data.discountValue, 50000);
  assert.equal(order.extra_data.rebateAmount, 0);
  assert.equal(order.extra_data.adjustmentValue, 100000);
  assert.equal(order.extra_data.shipping_fee, 100000);
  assert.equal(order.items[0].id, 'line-605-1');
  assert.equal(order.items[0].buyPrice, 80000);
  assert.equal(order.items[0].buy_price, 80000);
  assert.equal('buyPrice' in order.items[1], false);
  for (const event of push.events) assert.equal(validateCoreEvent(event), null);
});

test('WEB-605 payment_status: cong no/thu mot phan/tra du', () => {
  const cases = [[0, 'UNPAID'], [500000, 'PARTIAL'], [1150000, 'PAID']];
  cases.forEach(([paid, want], i) => {
    const { push, errors } = buildCorePush([
      ev(10 + i, 'order', `ord-605-${i}`, 'update', orderPayload(paid)),
    ], OPTS);
    assert.deepEqual(errors, []);
    const order = push.events.find((e) => e.entity_type === 'orders').payload;
    assert.equal(order.payment_status, want);
    assert.equal(order.debt_amount, 1150000 - paid);
  });
});

test('WEB-605 xoa phieu thu tien mat/chuyen khoan sinh REFUND dung so', () => {
  for (const [i, method] of ['cash', 'transfer'].entries()) {
    const { push, errors } = buildCorePush([
      ev(20 + i, 'payment', `pay-605-${method}`, 'delete', {
        _before: {
          customerId: 'cust-605', amount: 400000, method,
        },
      }),
    ], OPTS);
    assert.deepEqual(errors, []);
    const cash = push.events.find((e) => e.entity_type === 'cash_entries');
    assert.equal(cash.payload.receipt_type, 'REFUND');
    assert.equal(cash.payload.amount, 400000);
    assert.equal(cash.payload.payment_method, method.toUpperCase());
  }
});

test('WEB-605 guest ten dai: event_id guest khong vuot 128', () => {
  const longId = 'order_create_a3bd79c7-5195-4583-b3a7-0541793bd8d3_order_0fd1347b';
  const payload = {
    ...orderPayload(1150000), customerId: '',
    customerName: 'KHACH SAT NHA HANG K JANG NHA CHUNG RUOU DAI',
    // ADJ-FIX-0803: update guest phai co _before (nhap -> chot).
    _before: {
      ...orderPayload(0), customerId: '', status: 'Đơn nháp',
      customerName: 'KHACH SAT NHA HANG K JANG NHA CHUNG RUOU DAI',
    },
  };
  const event = {
    ...ev(30, 'order', longId, 'update', payload),
    event_id: `web605-nhatdang-${longId}`,
  };
  const { push, errors } = buildCorePush([event], OPTS);
  assert.deepEqual(errors, []);
  const guest = push.events.find((e) => e.entity_type === 'customers');
  assert.ok(guest);
  assert.ok(guest.event_id.length <= 128, guest.event_id);
  assert.equal(validateCoreEvent(guest), null);
});

test('WEB-605 dieu chinh ton giam giu chung cu unit_cost/notes', () => {
  const { push, errors } = buildCorePush([
    ev(40, 'inventory_log', 'inv-web605-adj', 'create', {
      productId: 'prod-605', quantity: 400, type: 'audit',
      diffType: 'decrease', code: 'WEB605-ADJ', stockAfter: 0,
      previousStock: 400, unitCost: 10250,
      referenceType: 'WEB605_STOCK_ADJUSTMENT',
      referenceId: 'order-605', notes: 'WEB-605 sua ton du 400',
    }),
  ], OPTS);
  assert.deepEqual(errors, []);
  const inv = push.events.find((e) => e.entity_type === 'inventory_transactions');
  assert.equal(inv.payload.transaction_type, 'OUT');
  assert.equal(inv.payload.quantity, -400);
  assert.equal(inv.payload.stock_after, 0);
  assert.equal(inv.payload.extra_data.unit_cost, 10250);
  assert.equal(inv.payload.extra_data.stock_before, 400);
  assert.match(inv.payload.extra_data.notes, /WEB-605/);
});
