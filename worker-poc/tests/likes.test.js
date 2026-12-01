import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleFormalRequest } from './helpers/formal-fixtures.js';
import { SqliteD1 } from './helpers/formal-db.js';
import { profileFetch, request, seedUser } from './helpers/formal-fixtures.js';

const call = async (database, path, profile = {}) => {
  const response = await handleFormalRequest(
    request(path, { method: 'POST', token: profile.token || 'token-user' }),
    { DB: database },
    {
      fetchImpl: profileFetch(profile),
      now: new Date('2026-09-08T00:00:00.000Z')
    }
  );
  return { response, body: await response.json() };
};

const databaseWithUsers = () => {
  const database = new SqliteD1();
  seedUser(database, { lineUserId: 'user-1' });
  seedUser(database, { lineUserId: 'user-2' });
  seedUser(database, { lineUserId: 'admin-1', role: 'Admin' });
  return database;
};

test('like toggle is actor-bound and opens/closes only the like-created vendor', async () => {
  const database = databaseWithUsers();
  const first = await call(
    database,
    '/api/calendar/2026-09-10/like',
    { token: 'user-token', lineUserId: 'user-1', displayName: 'User' }
  );
  assert.equal(first.response.status, 200);
  assert.equal(first.body.isLiked, true);
  assert.equal(first.body.totalLikes, 1);
  assert.equal(database.get("SELECT vendor, vendor_source FROM calendar_settings WHERE order_date = '2026-09-10'").vendor, '蔡老師');
  assert.equal(database.get("SELECT vendor_source FROM calendar_settings WHERE order_date = '2026-09-10'").vendor_source, 'LIKE_DEFAULT');

  const second = await call(
    database,
    '/api/calendar/2026-09-10/like',
    { token: 'user-token', lineUserId: 'user-1', displayName: 'User' }
  );
  assert.equal(second.body.isLiked, false);
  assert.equal(second.body.totalLikes, 0);
  assert.equal(database.get("SELECT vendor FROM calendar_settings WHERE order_date = '2026-09-10'").vendor, '');

  database.run(`
    INSERT INTO calendar_settings (order_date, vendor, mode)
    VALUES ('2026-09-11', 'Vendor A', 'B')
  `);
  await call(database, '/api/calendar/2026-09-11/like', {
    token: 'user-token', lineUserId: 'user-1', displayName: 'User'
  });
  await call(database, '/api/calendar/2026-09-11/like', {
    token: 'user-token', lineUserId: 'user-1', displayName: 'User'
  });
  assert.equal(database.get("SELECT vendor FROM calendar_settings WHERE order_date = '2026-09-11'").vendor, 'Vendor A');
});

test('like on a 禾拾 day adds 蔡老師 as an extra vendor and the last unlike removes it', async () => {
  const database = databaseWithUsers();
  database.run(`
    INSERT INTO calendar_settings (order_date, vendor, mode)
    VALUES ('2026-09-11', '禾拾', 'B')
  `);
  const extraCount = () => database.get(
    "SELECT COUNT(*) AS count FROM calendar_extra_vendors WHERE order_date = '2026-09-11' AND vendor = '蔡老師'"
  ).count;

  await call(database, '/api/calendar/2026-09-11/like', { token: 'user-token', lineUserId: 'user-1', displayName: 'User' });
  assert.equal(extraCount(), 1);
  assert.deepEqual({ ...database.get(
    "SELECT mode, updated_by_user_id FROM calendar_extra_vendors WHERE order_date = '2026-09-11'"
  ) }, { mode: 'A', updated_by_user_id: null });
  assert.equal(database.get("SELECT vendor FROM calendar_settings WHERE order_date = '2026-09-11'").vendor, '禾拾');

  await call(database, '/api/calendar/2026-09-11/like', { token: 'user-2-token', lineUserId: 'user-2', displayName: 'User 2' });
  await call(database, '/api/calendar/2026-09-11/like', { token: 'user-token', lineUserId: 'user-1', displayName: 'User' });
  assert.equal(extraCount(), 1, 'another like still holds the extra vendor');

  await call(database, '/api/calendar/2026-09-11/like', { token: 'user-2-token', lineUserId: 'user-2', displayName: 'User 2' });
  assert.equal(extraCount(), 0);
  assert.equal(database.get("SELECT vendor FROM calendar_settings WHERE order_date = '2026-09-11'").vendor, '禾拾');
});

test('unlike never removes an admin-added extra 蔡老師', async () => {
  const database = databaseWithUsers();
  const adminId = database.get("SELECT user_id FROM users WHERE line_user_id = 'admin-1'").user_id;
  database.run(`
    INSERT INTO calendar_settings (order_date, vendor, mode)
    VALUES ('2026-09-11', '禾拾', 'B')
  `);
  database.run(`
    INSERT INTO calendar_extra_vendors (order_date, vendor, mode, updated_by_user_id)
    VALUES ('2026-09-11', '蔡老師', 'A', ?)
  `, adminId);

  await call(database, '/api/calendar/2026-09-11/like', { token: 'user-token', lineUserId: 'user-1', displayName: 'User' });
  await call(database, '/api/calendar/2026-09-11/like', { token: 'user-token', lineUserId: 'user-1', displayName: 'User' });
  assert.equal(database.get(
    "SELECT COUNT(*) AS count FROM calendar_extra_vendors WHERE order_date = '2026-09-11' AND vendor = '蔡老師'"
  ).count, 1);
});

test('View As cannot redirect the like mutation', async () => {
  const database = databaseWithUsers();
  const result = await call(
    database,
    '/api/calendar/2026-09-10/like?viewAs=user-2',
    { token: 'admin-token', lineUserId: 'admin-1', displayName: 'Admin' }
  );
  assert.equal(result.response.status, 403);
  assert.equal(result.body.error, 'VIEW_AS_FORBIDDEN');
  assert.equal(database.get('SELECT COUNT(*) AS count FROM likes').count, 0);
});
