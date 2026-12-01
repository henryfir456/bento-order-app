import assert from 'node:assert/strict';
import { test } from 'node:test';

import { callOrderRoute, ORDER_DATE, seedOrderDatabase, userProfile } from './helpers/order-fixtures.js';
import { seedMenuVersion, seedVendor } from './helpers/formal-fixtures.js';
import { notifyVendorsOrderClosed } from '../src/domain/userNotifications.js';

const ADMIN = { token: 'token-admin', lineUserId: 'admin-1', displayName: 'admin-1' };
// 2026-09-07 19:00 Taipei: Vendor B (mode B, closed 09-07 18:00) is closed,
// Vendor A (mode A, closes 09-08 10:00) is still open.
const AFTER_B_CLOSE = new Date('2026-09-07T11:00:00.000Z');

const seedTwoVendors = () => {
  const database = seedOrderDatabase({ balance: 500 });
  seedVendor(database, { vendorId: 'canonical-vendor-b', name: 'Vendor B' });
  seedMenuVersion(database, { menuVersionId: 'version-b', vendor: 'Vendor B', effectiveDate: '2026-09-01' });
  database.run(`
    INSERT INTO menu_items (
      menu_item_id, menu_version_id, legacy_item_id, item_name, price,
      enabled, note, image_url, source_order
    ) VALUES ('menu-vb', 'version-b', 'VB1', 'Bento B', 95, 1, '', '', 1)
  `);
  return database;
};

const addExtra = (database, body, date = ORDER_DATE) => callOrderRoute(database, `/api/admin/calendar/${date}/extra-vendor`, {
  method: 'PUT',
  body
}, ADMIN);

const order = (database, body, key, now, profile = userProfile()) => callOrderRoute(database, '/api/orders', {
  method: 'POST',
  body: { targetDate: ORDER_DATE, pickupFloor: '1樓', ...body },
  headers: { 'Idempotency-Key': key },
  now
}, profile);

test('Admin adds a second vendor for the day; it needs a primary vendor and a different name', async () => {
  const database = seedTwoVendors();
  const noPrimary = await addExtra(database, { vendor: 'Vendor B', mode: 'B' }, '2026-09-09');
  assert.equal(noPrimary.response.status, 409);
  assert.equal(noPrimary.body.error, 'CALENDAR_PRIMARY_VENDOR_REQUIRED');

  const same = await addExtra(database, { vendor: 'Vendor A', mode: 'B' });
  assert.equal(same.body.error, 'CALENDAR_VENDOR_ALREADY_OPEN');

  const missingMode = await addExtra(database, { vendor: 'Vendor B' });
  assert.equal(missingMode.body.error, 'CALENDAR_MODE_REQUIRED');

  const forbidden = await callOrderRoute(database, `/api/admin/calendar/${ORDER_DATE}/extra-vendor`, {
    method: 'PUT',
    body: { vendor: 'Vendor B', mode: 'B' }
  }, userProfile());
  assert.equal(forbidden.response.status, 403);

  const saved = await addExtra(database, { vendor: 'Vendor B', mode: 'B' });
  assert.equal(saved.response.status, 200);
  assert.deepEqual(saved.body.vendorOptions.map(({ vendor, mode, isPrimary }) => ({ vendor, mode, isPrimary })), [
    { vendor: 'Vendor A', mode: 'A', isPrimary: true },
    { vendor: 'Vendor B', mode: 'B', isPrimary: false }
  ]);
  assert.equal(database.get("SELECT COUNT(*) AS count FROM admin_audit_log WHERE action = 'CALENDAR_EXTRA_VENDOR_UPDATED'").count, 1);

  const calendar = await callOrderRoute(database, '/api/calendar', { method: 'GET' }, userProfile());
  const event = calendar.body.events?.[ORDER_DATE] || calendar.body[ORDER_DATE];
  assert.equal(event.vendor, 'Vendor A');
  assert.deepEqual(event.extraVendors.map(({ vendor, mode }) => ({ vendor, mode })), [{ vendor: 'Vendor B', mode: 'B' }]);
});

test('each vendor keeps its own close time and the order records the chosen vendor', async () => {
  const database = seedTwoVendors();
  await addExtra(database, { vendor: 'Vendor B', mode: 'B' });

  const late = await order(database, { vendor: 'Vendor B', items: [{ menu_item_id: 'menu-vb', quantity: 1 }] }, 'late-b', AFTER_B_CLOSE);
  assert.equal(late.response.status, 400);
  assert.equal(late.body.error, 'DEADLINE_CLOSED');

  const unknown = await order(database, { vendor: 'Vendor Z', items: [{ menu_item_id: 'menu-vb', quantity: 1 }] }, 'unknown', AFTER_B_CLOSE);
  assert.equal(unknown.response.status, 404);
  assert.equal(unknown.body.error, 'ORDER_VENDOR_NOT_OPEN');

  const wrongMenu = await order(database, { vendor: 'Vendor A', items: [{ menu_item_id: 'menu-vb', quantity: 1 }] }, 'wrong-menu', AFTER_B_CLOSE);
  assert.equal(wrongMenu.response.status, 400);

  const okA = await order(database, { vendor: 'Vendor A', items: [{ menu_item_id: 'menu-a', quantity: 1 }] }, 'ok-a', AFTER_B_CLOSE);
  assert.equal(okA.response.status, 200);
  assert.equal(database.get("SELECT vendor FROM orders WHERE status = 'ACTIVE'").vendor, 'Vendor A');

  const early = new Date('2026-09-07T05:00:00.000Z');
  const okB = await order(database, { vendor: 'Vendor B', items: [{ menu_item_id: 'menu-vb', quantity: 2 }] }, 'ok-b', early, userProfile('user-2', 'token-user-2'));
  assert.equal(okB.response.status, 200);
  const bOrder = database.get("SELECT vendor, vendor_id, total_amount FROM orders WHERE user_id = 'user-2' AND status = 'ACTIVE'");
  assert.deepEqual({ ...bOrder }, { vendor: 'Vendor B', vendor_id: 'canonical-vendor-b', total_amount: 190 });
});

test('one order per day: switching vendor replaces the order, but not after the old vendor closed', async () => {
  const database = seedTwoVendors();
  await addExtra(database, { vendor: 'Vendor B', mode: 'B' });
  const early = new Date('2026-09-07T05:00:00.000Z');
  const first = await order(database, { vendor: 'Vendor B', items: [{ menu_item_id: 'menu-vb', quantity: 1 }] }, 'first', early);
  assert.equal(first.response.status, 200);

  const switchLate = await order(database, { vendor: 'Vendor A', items: [{ menu_item_id: 'menu-a', quantity: 1 }] }, 'switch-late', AFTER_B_CLOSE);
  assert.equal(switchLate.response.status, 400);
  assert.equal(switchLate.body.error, 'DEADLINE_CLOSED');

  const switched = await order(database, { vendor: 'Vendor A', items: [{ menu_item_id: 'menu-a', quantity: 1 }] }, 'switch', early);
  assert.equal(switched.response.status, 200);
  const rows = database.database.prepare("SELECT vendor, status FROM orders WHERE user_id = 'user-1' ORDER BY created_at, order_id").all();
  assert.deepEqual(rows.map((row) => `${row.vendor}:${row.status}`).sort(), ['Vendor A:ACTIVE', 'Vendor B:CANCELLED']);
  assert.equal(switched.body.newBalance, 500 - 80);
});

test('cancelling an extra-vendor order follows that vendor close time', async () => {
  const database = seedTwoVendors();
  await addExtra(database, { vendor: 'Vendor B', mode: 'B' });
  const early = new Date('2026-09-07T05:00:00.000Z');
  await order(database, { vendor: 'Vendor B', items: [{ menu_item_id: 'menu-vb', quantity: 1 }] }, 'b', early);
  const orderId = database.get("SELECT order_id FROM orders WHERE status = 'ACTIVE'").order_id;
  const cancelLate = await callOrderRoute(database, `/api/orders/${orderId}/cancel`, {
    method: 'POST',
    headers: { 'Idempotency-Key': 'cancel-late' },
    now: AFTER_B_CLOSE
  }, userProfile());
  assert.equal(cancelLate.body.error, 'DEADLINE_CLOSED');
  const cancel = await callOrderRoute(database, `/api/orders/${orderId}/cancel`, {
    method: 'POST',
    headers: { 'Idempotency-Key': 'cancel' },
    now: early
  }, userProfile());
  assert.equal(cancel.response.status, 200);
});

test('order page lists the vendors and opens the vendor the user ordered from', async () => {
  const database = seedTwoVendors();
  await addExtra(database, { vendor: 'Vendor B', mode: 'B' });
  const early = new Date('2026-09-07T05:00:00.000Z');
  const pageB = await callOrderRoute(database, `/api/order-page?targetDate=${ORDER_DATE}&vendor=${encodeURIComponent('Vendor B')}`, { method: 'GET', now: early }, userProfile());
  assert.equal(pageB.response.status, 200);
  assert.equal(pageB.body.setting.vendor, 'Vendor B');
  assert.equal(pageB.body.setting.mode, 'B');
  assert.deepEqual(pageB.body.menu.map((item) => item.item_name || item.name), ['Bento B']);
  assert.deepEqual(pageB.body.vendorOptions.map((option) => option.vendor), ['Vendor A', 'Vendor B']);

  const defaultPage = await callOrderRoute(database, `/api/order-page?targetDate=${ORDER_DATE}`, { method: 'GET', now: early }, userProfile());
  assert.equal(defaultPage.body.setting.vendor, 'Vendor A');

  await order(database, { vendor: 'Vendor B', items: [{ menu_item_id: 'menu-vb', quantity: 1 }] }, 'b', early);
  const ordered = await callOrderRoute(database, `/api/order-page?targetDate=${ORDER_DATE}`, { method: 'GET', now: early }, userProfile());
  assert.equal(ordered.body.setting.vendor, 'Vendor B');
  assert.equal(ordered.body.myOrder.vendor, 'Vendor B');
  assert.equal(ordered.body.myOrder.items.length, 1);

  const notOpen = await callOrderRoute(database, `/api/order-page?targetDate=${ORDER_DATE}&vendor=Nope`, { method: 'GET', now: early }, userProfile());
  assert.equal(notOpen.body.error, 'ORDER_VENDOR_NOT_OPEN');
});

test('an extra vendor with active orders cannot be removed; without orders it can', async () => {
  const database = seedTwoVendors();
  await addExtra(database, { vendor: 'Vendor B', mode: 'B' });
  const early = new Date('2026-09-07T05:00:00.000Z');
  await order(database, { vendor: 'Vendor B', items: [{ menu_item_id: 'menu-vb', quantity: 1 }] }, 'b', early);
  const remove = () => callOrderRoute(database, `/api/admin/calendar/${ORDER_DATE}/extra-vendor?vendor=${encodeURIComponent('Vendor B')}`, { method: 'DELETE' }, ADMIN);
  const blocked = await remove();
  assert.equal(blocked.body.error, 'CALENDAR_EXTRA_VENDOR_HAS_ORDERS');
  database.run("UPDATE orders SET status = 'CANCELLED' WHERE vendor = 'Vendor B'");
  const removed = await remove();
  assert.equal(removed.response.status, 200);
  assert.deepEqual(removed.body.vendorOptions.map((option) => option.vendor), ['Vendor A']);
});

test('cancelling the whole day also closes the extra vendor and refunds its orders', async () => {
  const database = seedTwoVendors();
  await addExtra(database, { vendor: 'Vendor B', mode: 'B' });
  const early = new Date('2026-09-07T05:00:00.000Z');
  await order(database, { vendor: 'Vendor B', items: [{ menu_item_id: 'menu-vb', quantity: 1 }] }, 'b', early);
  await order(database, { vendor: 'Vendor A', items: [{ menu_item_id: 'menu-a', quantity: 1 }] }, 'a', early, userProfile('user-2', 'token-user-2'));
  const cancelled = await callOrderRoute(database, `/api/admin/calendar/${ORDER_DATE}`, {
    method: 'PUT',
    body: { vendor: '', mode: 'A' }
  }, ADMIN);
  assert.equal(cancelled.response.status, 200);
  assert.equal(cancelled.body.cancellationSummary.orderCount, 2);
  assert.equal(database.get("SELECT COUNT(*) AS count FROM orders WHERE status = 'ACTIVE'").count, 0);
  assert.equal(database.get('SELECT COUNT(*) AS count FROM calendar_extra_vendors').count, 0);
});

test('18:00 close notice goes to each mode-B vendor with only its own orders', async () => {
  const database = seedTwoVendors();
  database.run("UPDATE calendar_settings SET mode = 'B' WHERE order_date = ?", ORDER_DATE);
  await addExtra(database, { vendor: 'Vendor B', mode: 'B' });
  const early = new Date('2026-09-07T05:00:00.000Z');
  await order(database, { vendor: 'Vendor B', items: [{ menu_item_id: 'menu-vb', quantity: 2 }] }, 'b', early);
  await order(database, { vendor: 'Vendor A', items: [{ menu_item_id: 'menu-a', quantity: 1 }] }, 'a', early, userProfile('user-2', 'token-user-2'));
  // Admin opted in, so both vendors' notices reach them.
  database.run(`
    INSERT INTO user_reminder_prefs (user_id, mode, enabled, lead_minutes, updated_at)
    VALUES ('admin-1', 'ADMIN_VENDOR_CLOSE', 1, 10, '2026-09-01T00:00:00.000Z')
  `);
  const result = await notifyVendorsOrderClosed(database, {}, '2026-09-07T10:00:00.000Z');
  assert.equal(result.status, 'NOTIFIED');
  assert.deepEqual(result.groups.map(({ vendor, orderCount, portions }) => ({ vendor, orderCount, portions })), [
    { vendor: 'Vendor A', orderCount: 1, portions: 1 },
    { vendor: 'Vendor B', orderCount: 1, portions: 2 }
  ]);
  const bodies = database.database.prepare("SELECT body FROM user_notifications WHERE user_id = 'admin-1' ORDER BY body").all().map((row) => row.body);
  assert.equal(bodies.length, 2);
  assert.match(bodies[0], /^Vendor A：/);
  assert.match(bodies[1], /^Vendor B：.*Bento B × 2/s);
});

const like = (database, date, lineUserId = 'user-1', token = 'token-user') => callOrderRoute(
  database,
  `/api/calendar/${date}/like`,
  { method: 'POST', now: new Date('2026-09-05T00:00:00.000Z') },
  userProfile(lineUserId, token)
);
const extraRows = (database, date = ORDER_DATE) => database.database.prepare(
  'SELECT vendor, mode FROM calendar_extra_vendors WHERE order_date = ? ORDER BY vendor'
).all(date).map((row) => ({ ...row }));

test('a like on a day already open with 禾拾 adds 蔡老師 as a second vendor; withdrawing it removes it', async () => {
  const database = seedTwoVendors();
  database.run("UPDATE calendar_settings SET vendor = '禾拾', mode = 'B' WHERE order_date = ?", ORDER_DATE);
  const liked = await like(database, ORDER_DATE);
  assert.equal(liked.response.status, 200);
  assert.equal(database.get('SELECT vendor FROM calendar_settings WHERE order_date = ?', ORDER_DATE).vendor, '禾拾');
  assert.deepEqual(extraRows(database), [{ vendor: '蔡老師', mode: 'A' }]);

  await like(database, ORDER_DATE);
  assert.deepEqual(extraRows(database), []);
  assert.equal(database.get('SELECT vendor FROM calendar_settings WHERE order_date = ?', ORDER_DATE).vendor, '禾拾');
});

test('an Admin-added 蔡老師 second vendor is not removed by likes', async () => {
  const database = seedTwoVendors();
  database.run("UPDATE calendar_settings SET vendor = '禾拾', mode = 'B' WHERE order_date = ?", ORDER_DATE);
  await addExtra(database, { vendor: '蔡老師', mode: 'A' });
  await like(database, ORDER_DATE);
  await like(database, ORDER_DATE);
  assert.deepEqual(extraRows(database), [{ vendor: '蔡老師', mode: 'A' }]);
});

test('withdrawing the last like of a like-opened 蔡老師 day hands the day to the second vendor', async () => {
  const database = seedTwoVendors();
  const date = '2026-09-10';
  await like(database, date);
  assert.equal(database.get('SELECT vendor FROM calendar_settings WHERE order_date = ?', date).vendor, '蔡老師');
  database.run(`
    INSERT INTO calendar_extra_vendors (order_date, vendor, mode) VALUES (?, '禾拾', 'B')
  `, date);
  await like(database, date);
  assert.deepEqual({ ...database.get('SELECT vendor, mode FROM calendar_settings WHERE order_date = ?', date) }, { vendor: '禾拾', mode: 'B' });
  assert.deepEqual(extraRows(database, date), []);
});

test('calendar shows each vendor its own portion count', async () => {
  const database = seedTwoVendors();
  await addExtra(database, { vendor: 'Vendor B', mode: 'B' });
  const early = new Date('2026-09-07T05:00:00.000Z');
  await order(database, { vendor: 'Vendor B', items: [{ menu_item_id: 'menu-vb', quantity: 2 }] }, 'b', early);
  await order(database, { vendor: 'Vendor A', items: [{ menu_item_id: 'menu-a', quantity: 3 }] }, 'a', early, userProfile('user-2', 'token-user-2'));
  const calendar = await callOrderRoute(database, '/api/calendar', { method: 'GET' }, userProfile());
  const event = calendar.body.events?.[ORDER_DATE] || calendar.body[ORDER_DATE];
  assert.equal(event.totalQuantity, 5);
  assert.equal(event.primaryQuantity, 3);
  assert.equal(event.extraVendors[0].totalQuantity, 2);
});
