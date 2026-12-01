const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const orders = [
  { order_id: 'o1', vendor: '蔡老師', item_name: 'C.特餐', quantity: 1, subtotal: 100, pickup_floor: '1樓' },
  { order_id: 'o2', vendor: '蔡老師', item_name: 'E.風味餐', quantity: 2, subtotal: 160, pickup_floor: '9樓' },
  { order_id: 'o3', item_vendor: '禾拾', vendor: '禾拾', item_name: '蕃茄便當', quantity: 1, subtotal: 100, pickup_floor: '9樓' }
];

test('order summary splits a multi-vendor day by vendor', async () => {
  const { filterOrdersByVendor } = await import('../src/features/admin/orderSummary.js');

  const all = filterOrdersByVendor(orders, '');
  assert.deepEqual(all.vendorNames, ['蔡老師', '禾拾']);
  assert.equal(all.activeVendor, '');
  assert.equal(all.visibleOrders.length, 3);
  assert.equal(all.activeTotals, null);
  assert.deepEqual(all.vendorTotals, [
    { vendor: '蔡老師', quantity: 3, amount: 260 },
    { vendor: '禾拾', quantity: 1, amount: 100 }
  ]);

  const heShi = filterOrdersByVendor(orders, '禾拾');
  assert.equal(heShi.activeVendor, '禾拾');
  assert.deepEqual(heShi.visibleOrders.map((order) => order.order_id), ['o3']);
  assert.deepEqual(heShi.activeTotals, { vendor: '禾拾', quantity: 1, amount: 100 });
});

test('a stale or single-vendor filter falls back to all orders', async () => {
  const { filterOrdersByVendor } = await import('../src/features/admin/orderSummary.js');

  const stale = filterOrdersByVendor(orders, '不存在');
  assert.equal(stale.activeVendor, '');
  assert.equal(stale.visibleOrders.length, 3);

  const single = filterOrdersByVendor(orders.slice(0, 2), '蔡老師');
  assert.equal(single.activeVendor, '');
  assert.equal(single.visibleOrders.length, 2);

  const empty = filterOrdersByVendor(undefined, '蔡老師');
  assert.deepEqual(empty.vendorNames, []);
  assert.deepEqual(empty.visibleOrders, []);
});

test('order summary view uses the filtered orders in every tab', () => {
  const view = fs.readFileSync(path.join(__dirname, '../src/features/admin/AdminOrderSummary.jsx'), 'utf8');
  assert.match(view, /filterOrdersByVendor\(adminSummary\.todayOrders, vendorFilter\)/);
  assert.match(view, /groupOrdersByFloor\(visibleOrders\)/);
  assert.match(view, /aggregateOrdersByItem\(visibleOrders\)/);
  assert.match(view, /visibleAggregatedOrders\.map\(/);
  assert.match(view, /aria-label="依店家檢視"/);
  assert.doesNotMatch(view, /groupOrdersByFloor\(adminSummary\.todayOrders\)/);
});
