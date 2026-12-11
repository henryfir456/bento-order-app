import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleScheduled } from '../src/formalWorker.js';
import { purgeOldNotifications, pushLineText } from '../src/domain/userNotifications.js';
import { handleFormalRequest, profileFetch, request, seedUser } from './helpers/formal-fixtures.js';
import { callOrderRoute, ORDER_DATE, seedOrderDatabase, userProfile } from './helpers/order-fixtures.js';

const seedVendorPrincipal = (database) => {
  seedUser(database, { userId: 'vendor-user', lineUserId: 'vendor-line', employeeId: null });
  database.run("INSERT INTO vendor_principals (user_id, principal_role, status) VALUES ('vendor-user', 'Vendor', 'ACTIVE')");
  database.run("INSERT INTO vendor_memberships (user_id, vendor_id, status) VALUES ('vendor-user', 'canonical-vendor-a', 'ACTIVE')");
};

const notificationsFor = async (database, profile, now) => {
  const response = await handleFormalRequest(
    request('/api/me/notifications', { token: profile.token }),
    { DB: database },
    { fetchImpl: profileFetch(profile), now }
  );
  return { status: response.status, body: await response.json() };
};

test('group cancellation notifies refunded buyers and the assigned vendor, readable through the bell API', async () => {
  const database = seedOrderDatabase({ balance: 100 });
  seedVendorPrincipal(database);
  const buyer = userProfile('user-1', 'token-user-1');
  const created = await callOrderRoute(database, '/api/orders', {
    method: 'POST',
    body: { targetDate: ORDER_DATE, pickupFloor: '1樓', items: [{ menu_item_id: 'menu-a', quantity: 1 }] },
    headers: { 'Idempotency-Key': 'notify-cancel-1' }
  }, buyer);
  assert.equal(created.response.status, 200);

  const closedAt = new Date('2026-09-08T02:30:00.000Z');
  const closed = await handleFormalRequest(
    request(`/api/admin/calendar/${ORDER_DATE}`, { method: 'PUT', token: 'admin-token', body: { vendor: '', mode: 'A' } }),
    { DB: database },
    { fetchImpl: profileFetch({ token: 'admin-token', lineUserId: 'admin-1', displayName: 'Admin One' }), now: closedAt }
  );
  assert.equal(closed.status, 200);

  const mine = await notificationsFor(database, buyer, closedAt);
  assert.equal(mine.status, 200);
  assert.equal(mine.body.unreadCount, 1);
  assert.equal(mine.body.notifications[0].kind, 'GROUP_CANCELLED');
  assert.match(mine.body.notifications[0].body, /80 元已退回餘額/);

  const vendor = await notificationsFor(database, { token: 'vendor-token', lineUserId: 'vendor-line' }, closedAt);
  assert.equal(vendor.status, 200);
  assert.equal(vendor.body.notifications.length, 1);
  assert.match(vendor.body.notifications[0].body, /1 筆訂單全部取消/);

  const other = await notificationsFor(database, userProfile('user-2', 'token-user-2'), closedAt);
  assert.equal(other.body.notifications.length, 0);

  const read = await handleFormalRequest(
    request(`/api/me/notifications/${mine.body.notifications[0].id}/read`, { method: 'POST', token: buyer.token, body: {} }),
    { DB: database },
    { fetchImpl: profileFetch(buyer), now: closedAt }
  );
  assert.equal(read.status, 200);
  assert.equal((await notificationsFor(database, buyer, closedAt)).body.unreadCount, 0);

  const foreign = await handleFormalRequest(
    request(`/api/me/notifications/${mine.body.notifications[0].id}/read`, { method: 'POST', token: 'token-user-2', body: {} }),
    { DB: database },
    { fetchImpl: profileFetch(userProfile('user-2', 'token-user-2')), now: closedAt }
  );
  assert.equal(foreign.status, 404);
});

test('18:00 cron sends the vendor one order-closed notification and stays idempotent', async () => {
  const database = seedOrderDatabase({ balance: 100 });
  seedVendorPrincipal(database);
  database.run("UPDATE calendar_settings SET mode = 'B' WHERE order_date = ?", ORDER_DATE);
  database.run("INSERT INTO calendar_settings (order_date, vendor, mode) VALUES ('2026-09-10', 'Vendor A', 'B')");
  database.run("INSERT INTO calendar_settings (order_date, vendor, mode) VALUES ('2026-09-11', '蔡老師', 'A')");
  const buyer = userProfile('user-1', 'token-user-1');
  const created = await callOrderRoute(database, '/api/orders', {
    method: 'POST',
    body: { targetDate: ORDER_DATE, pickupFloor: '1樓', items: [{ menu_item_id: 'menu-a', quantity: 2 }] },
    headers: { 'Idempotency-Key': 'notify-close-1' }
  }, buyer);
  assert.equal(created.response.status, 200);

  const controller = { cron: '0 2,10 * * *', scheduledTime: Date.parse('2026-09-07T10:00:00.000Z') };
  const lines = [];
  const first = await handleScheduled(controller, { DB: database }, { logger: { log: (line) => lines.push(line) } });
  assert.equal(first.status, 'NOTIFIED');
  assert.equal(first.orderDate, ORDER_DATE);
  assert.equal(JSON.parse(lines[0]).event, 'vendor_order_closed_notification');
  await handleScheduled(controller, { DB: database }, { logger: { log() {} } });

  const vendor = await notificationsFor(database, { token: 'vendor-token', lineUserId: 'vendor-line' }, new Date(controller.scheduledTime));
  assert.equal(vendor.body.notifications.length, 1);
  assert.equal(vendor.body.notifications[0].kind, 'VENDOR_ORDER_CLOSED');
  assert.match(vendor.body.notifications[0].body, /1 筆訂單、2 份餐點/);
  assert.match(vendor.body.notifications[0].body, /總金額 [1-9][0-9,]* 元：/);
  assert.match(vendor.body.notifications[0].body, /接下來三次日期/);
  assert.match(vendor.body.notifications[0].body, /2026\/09\/09（三） 尚未開團/);
  assert.match(vendor.body.notifications[0].body, /2026\/09\/10（四） 已開團/);
  assert.doesNotMatch(vendor.body.notifications[0].body, /2026\/09\/11/);
  assert.match(vendor.body.notifications[0].body, /2026\/09\/14（一） 尚未開團/);

  const nothing = await handleScheduled(
    { cron: '0 2,10 * * *', scheduledTime: Date.parse('2026-09-10T10:00:00.000Z') },
    { DB: database }, { logger: { log() {} } }
  );
  assert.equal(nothing.status, 'SKIP_NO_GROUP');
});

test('Admin member list shows the vendor login code in place of an employee ID, only to LINE Admin', async () => {
  const database = seedOrderDatabase({ balance: 100 });
  seedVendorPrincipal(database);
  database.run("UPDATE vendor_principals SET vendor_login_id = 'VSYN01' WHERE user_id = 'vendor-user'");
  const fetchAs = async (profile) => {
    const response = await handleFormalRequest(
      request('/api/admin/members/balances', { token: profile.token }),
      { DB: database },
      { fetchImpl: profileFetch(profile), now: new Date('2026-09-08T00:00:00.000Z') }
    );
    return { status: response.status, body: await response.json() };
  };
  const admin = await fetchAs({ token: 'admin-token', lineUserId: 'admin-1' });
  assert.equal(admin.status, 200);
  const vendor = admin.body.members.find((member) => member.role === 'Vendor');
  assert.equal(vendor.vendorLoginId, 'VSYN01');
  assert.equal(vendor.employeeId, null);
  assert.ok(admin.body.members.filter((member) => member.role !== 'Vendor').every((member) => !('vendorLoginId' in member)));
});

test('10:00 cron tells Admin and ProxyAdmin the 蔡老師 group closed, via bell and one LINE multicast', async () => {
  const database = seedOrderDatabase({ balance: 100 });
  seedUser(database, { lineUserId: 'proxy-1', displayName: 'Proxy One', role: 'ProxyAdmin' });
  const buyer = userProfile('user-1', 'token-user-1');
  const created = await callOrderRoute(database, '/api/orders', {
    method: 'POST',
    body: { targetDate: ORDER_DATE, pickupFloor: '1樓', items: [{ menu_item_id: 'menu-a', quantity: 1 }] },
    headers: { 'Idempotency-Key': 'admin-close-1' }
  }, buyer);
  assert.equal(created.response.status, 200);
  database.run("UPDATE calendar_settings SET vendor = '蔡老師' WHERE order_date = ?", ORDER_DATE);

  const controller = { cron: '0 2,10 * * *', scheduledTime: Date.parse('2026-09-08T02:00:00.000Z') };
  const pushes = [];
  const fetchImpl = async (url, init) => {
    pushes.push({ url, init });
    return { ok: true, status: 200 };
  };
  const env = { DB: database, LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: 'secret' };
  const lines = [];
  const first = await handleScheduled(controller, env, { logger: { log: (line) => lines.push(line) }, fetchImpl });
  assert.equal(first.status, 'NOTIFIED');
  assert.equal(first.notified, 2);
  assert.equal(first.push.sent, 2);
  assert.equal(JSON.parse(lines[0]).event, 'admin_order_closed_notification');
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].url, 'https://api.line.me/v2/bot/message/multicast');
  assert.deepEqual(JSON.parse(pushes[0].init.body).to.sort(), ['admin-1', 'proxy-1']);

  // A retried run neither duplicates bells nor pushes again.
  await handleScheduled(controller, env, { logger: { log() {} }, fetchImpl });
  assert.equal(pushes.length, 1);

  const admin = await notificationsFor(database, { token: 'admin-token', lineUserId: 'admin-1' }, new Date(controller.scheduledTime));
  assert.equal(admin.body.notifications.length, 1);
  assert.equal(admin.body.notifications[0].kind, 'ADMIN_ORDER_CLOSED');
  assert.match(admin.body.notifications[0].body, /1 筆訂單、1 份餐點/);

  // Without a token only the bell is written; other vendors are skipped.
  const noToken = await handleScheduled(
    { cron: '0 2,10 * * *', scheduledTime: Date.parse('2026-09-09T02:00:00.000Z') },
    { DB: database }, { logger: { log() {} }, fetchImpl }
  );
  assert.equal(noToken.status, 'SKIP_NO_GROUP');
  database.run("UPDATE calendar_settings SET vendor = 'Vendor A' WHERE order_date = ?", ORDER_DATE);
  const other = await handleScheduled(controller, env, { logger: { log() {} }, fetchImpl });
  assert.equal(other.status, 'SKIP_NO_GROUP');
});

test('notifications older than 14 days are hidden from the list and purged', async () => {
  const database = seedOrderDatabase({ balance: 100 });
  const buyer = userProfile('user-1', 'token-user-1');
  const now = new Date('2026-09-20T00:00:00.000Z');
  const insert = (id, createdAt) => database.run(
    "INSERT INTO user_notifications (notification_id, user_id, kind, title, body, dedupe_key, created_at) VALUES (?, 'user-1', 'GROUP_CANCELLED', 't', 'b', ?, ?)",
    id, `k-${id}`, createdAt
  );
  insert('ntf-old', '2026-09-05T23:59:59.000Z');
  insert('ntf-new', '2026-09-06T00:00:01.000Z');
  const listed = await notificationsFor(database, buyer, now);
  assert.deepEqual(listed.body.notifications.map((item) => item.id), ['ntf-new']);
  assert.equal(listed.body.unreadCount, 1);
  assert.equal(await purgeOldNotifications(database, now), 1);
  const left = database.database.prepare('SELECT notification_id FROM user_notifications').all();
  assert.deepEqual(left.map((row) => row.notification_id), ['ntf-new']);
});

test('read-all marks only the caller\'s notifications read', async () => {
  const database = seedOrderDatabase({ balance: 100 });
  const now = new Date('2026-09-08T02:30:00.000Z');
  const insert = (id, userId) => database.run(`
    INSERT INTO user_notifications (notification_id, user_id, kind, title, body, dedupe_key, created_at)
    VALUES (?, ?, 'GROUP_CANCELLED', 't', 'b', ?, ?)
  `, id, userId, `k-${id}`, now.toISOString());
  insert('n1', 'user-1');
  insert('n2', 'user-1');
  insert('n3', 'user-2');
  const buyer = userProfile('user-1', 'token-user-1');
  assert.equal((await notificationsFor(database, buyer, now)).body.unreadCount, 2);

  const response = await handleFormalRequest(
    request('/api/me/notifications/read-all', { method: 'POST', token: buyer.token, body: {} }),
    { DB: database },
    { fetchImpl: profileFetch(buyer), now }
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).updated, 2);
  assert.equal((await notificationsFor(database, buyer, now)).body.unreadCount, 0);
  const other = userProfile('user-2', 'token-user-2');
  assert.equal((await notificationsFor(database, other, now)).body.unreadCount, 1);
});

test('LINE push retries a timed-out or 5xx multicast with the same retry key, then reports success', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init.headers['X-Line-Retry-Key']);
    if (calls.length === 1) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    if (calls.length === 2) return { ok: false, status: 500, json: async () => ({ message: 'busy' }) };
    return { ok: true, status: 200 };
  };
  const result = await pushLineText({ LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: 'secret' }, fetchImpl, ['u1', 'u2'], 'hi', { sleep: async () => {} });
  assert.equal(result.status, 'PUSHED');
  assert.equal(result.sent, 2);
  assert.equal(result.attempts, 3);
  assert.equal(calls.length, 3);
  assert.ok(calls[0]);
  assert.equal(new Set(calls).size, 1);
});

test('LINE push treats 409 on a retry as already delivered, and does not retry a 4xx error', async () => {
  let count = 0;
  const conflict = await pushLineText({ LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: 'secret' }, async () => {
    count += 1;
    return count === 1 ? { ok: false, status: 503, json: async () => ({}) } : { ok: false, status: 409, json: async () => ({}) };
  }, ['u1'], 'hi', { sleep: async () => {} });
  assert.equal(conflict.status, 'PUSHED');

  let badCalls = 0;
  const bad = await pushLineText({ LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: 'secret' }, async () => {
    badCalls += 1;
    return { ok: false, status: 400, json: async () => ({ message: 'The request body has 1 error(s)' }) };
  }, ['u1'], 'hi', { sleep: async () => {} });
  assert.equal(badCalls, 1);
  assert.equal(bad.status, 'LINE_PUSH_FAILED');
  assert.equal(bad.httpStatus, 400);
  assert.equal(bad.message, 'The request body has 1 error(s)');
  assert.equal(bad.sent, 0);
});
