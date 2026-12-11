import { ACTIONS, assertCan } from '../auth/permissions.js';
import { prepareStatement, randomId, resolveClock } from '../db/transactions.js';
import { getTaipeiDate } from './deadlines.js';
import { loadNonWorkingDates } from './taiwanHolidays.js';
import { compatibilityVendorCandidates } from './menuVendors.js';
import { notFound } from '../http/errors.js';

const rowsFrom = (result) => (
  Array.isArray(result) ? result : (Array.isArray(result?.results) ? result.results : [])
);

const LIST_LIMIT = 50;
// Non-announcement notifications (this table) are kept for 14 days.
export const NOTIFICATION_RETENTION_DAYS = 14;
const retentionCutoff = (now) => new Date(
  resolveClock(now).getTime() - NOTIFICATION_RETENTION_DAYS * 24 * 60 * 60 * 1000
).toISOString();

export const purgeOldNotifications = async (database, now = new Date()) => {
  const result = await database.prepare(
    'DELETE FROM user_notifications WHERE created_at < ?'
  ).bind(retentionCutoff(now)).run();
  return Number(result?.meta?.changes ?? result?.changes ?? 0);
};

const assertCanReadNotifications = (identity) => assertCan(
  identity,
  identity?.actor?.role === 'Vendor' ? ACTIONS.READ_VENDOR_CONTEXT : ACTIONS.READ_SELF
);

export const notificationStatement = (database, {
  userId, kind, title, body, refDate = null, dedupeKey, occurredAt, guard = null
}) => prepareStatement(database, `
  INSERT OR IGNORE INTO user_notifications (
    notification_id, user_id, kind, title, body, ref_date, dedupe_key, created_at
  )
  SELECT ?, ?, ?, ?, ?, ?, ?, ?
  ${guard ? `WHERE ${guard.sql}` : ''}
`, [randomId('ntf'), userId, kind, title, body, refDate, dedupeKey, occurredAt, ...(guard?.params || [])]);

export const getUserNotifications = async (database, identity, now = new Date()) => {
  assertCanReadNotifications(identity);
  const userId = identity.actor.userId;
  const result = await database.prepare(`
    SELECT notification_id, kind, title, body, ref_date, created_at, read_at
    FROM user_notifications
    WHERE user_id = ? AND created_at >= ?
    ORDER BY created_at DESC, notification_id DESC
    LIMIT ${LIST_LIMIT}
  `).bind(userId, retentionCutoff(now)).all();
  const notifications = rowsFrom(result).map((row) => ({
    id: row.notification_id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    refDate: row.ref_date || null,
    createdAt: row.created_at,
    readAt: row.read_at || null
  }));
  return {
    success: true,
    unreadCount: notifications.filter((item) => !item.readAt).length,
    notifications
  };
};

export const markUserNotificationRead = async (database, identity, notificationId, now = new Date()) => {
  assertCanReadNotifications(identity);
  const userId = identity.actor.userId;
  const readAt = resolveClock(now).toISOString();
  const row = await database.prepare(`
    SELECT notification_id FROM user_notifications
    WHERE notification_id = ? AND user_id = ?
  `).bind(notificationId, userId).first();
  if (!row) throw notFound('NOTIFICATION_NOT_FOUND');
  await database.prepare(`
    UPDATE user_notifications SET read_at = COALESCE(read_at, ?)
    WHERE notification_id = ? AND user_id = ?
  `).bind(readAt, notificationId, userId).run();
  return { success: true, notificationId, readAt };
};

// Opening the bell counts as having seen every notification.
export const markAllUserNotificationsRead = async (database, identity, now = new Date()) => {
  assertCanReadNotifications(identity);
  const readAt = resolveClock(now).toISOString();
  const result = await database.prepare(`
    UPDATE user_notifications SET read_at = ?
    WHERE user_id = ? AND read_at IS NULL
  `).bind(readAt, identity.actor.userId).run();
  return { success: true, readAt, updated: Number(result?.meta?.changes ?? result?.changes ?? 0) };
};

// Vendor principals (ACTIVE) whose membership is on a vendor with this name.
export const vendorPrincipalsForName = async (database, vendorName) => {
  const candidates = compatibilityVendorCandidates(vendorName);
  const placeholders = candidates.map(() => '?').join(', ');
  const result = await database.prepare(`
    SELECT DISTINCT vm.user_id, v.vendor_id, u.line_user_id,
      COALESCE((
        SELECT p.enabled FROM user_reminder_prefs p
        WHERE p.user_id = vm.user_id AND p.mode = 'VENDOR_CLOSE'
      ), 1) AS line_enabled
    FROM vendors v
    JOIN vendor_memberships vm ON vm.vendor_id = v.vendor_id AND vm.status = 'ACTIVE'
    JOIN vendor_principals vp ON vp.user_id = vm.user_id AND vp.status = 'ACTIVE'
    JOIN users u ON u.user_id = vm.user_id
    WHERE v.enabled = 1 AND v.name IN (${placeholders})
  `).bind(...candidates).all();
  return rowsFrom(result).map((row) => ({
    userId: row.user_id,
    vendorId: row.vendor_id,
    lineUserId: row.line_user_id || null,
    lineEnabled: Number(row.line_enabled) === 1
  }));
};

export const addDays = (dateOnly, days) => {
  const [year, month, day] = dateOnly.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

// Orders that belong to `vendorName`'s group on their day. Orders whose
// vendor matches no vendor open that day (e.g. the Admin renamed the day's
// vendor after people ordered) count toward the day's primary vendor.
const vendorOrderFilter = async (database, orderDate, vendorName) => {
  const candidates = compatibilityVendorCandidates(vendorName);
  const primary = await database.prepare(`
    SELECT vendor FROM calendar_settings WHERE order_date = ?
  `).bind(orderDate).first();
  const isPrimary = candidates.includes(String(primary?.vendor || '').trim()) ? 1 : 0;
  return {
    sql: `(o.vendor IN (${candidates.map(() => '?').join(', ')})
      OR (? = 1 AND NOT EXISTS (
        SELECT 1 FROM calendar_day_vendors open_vendor
        WHERE open_vendor.order_date = o.order_date AND open_vendor.vendor = o.vendor
      )))`,
    params: [...candidates, isPrimary]
  };
};

const VARIANT_LABELS = { HALF: '半飯', PLUS: '加量' };
// A name that already says the variant (e.g. 醬燒板豆腐（加飯）) gets no label.
const VARIANT_SYNONYMS = { HALF: ['半飯'], PLUS: ['加量', '加飯'] };

// "品名 × 份數" lines for the day's active orders, largest first.
const vendorClosedItemLines = async (database, orderDate, vendorName) => {
  const filter = await vendorOrderFilter(database, orderDate, vendorName);
  const result = await database.prepare(`
    SELECT oi.item_name_snapshot AS name, COALESCE(mi.variant_key, '') AS variant_key,
      SUM(oi.quantity) AS quantity
    FROM orders o
    JOIN order_items oi ON oi.order_id = o.order_id
    LEFT JOIN menu_items mi ON mi.menu_item_id = oi.menu_item_id
    WHERE o.order_date = ? AND o.status = 'ACTIVE'
      AND ${filter.sql}
    GROUP BY oi.item_name_snapshot, COALESCE(mi.variant_key, '')
    ORDER BY quantity DESC, name
  `).bind(orderDate, ...filter.params).all();
  return rowsFrom(result).map((row) => {
    const key = String(row.variant_key).trim().toUpperCase();
    const variant = VARIANT_LABELS[key] || '';
    const said = (VARIANT_SYNONYMS[key] || []).some((word) => row.name.includes(word));
    const name = variant && !said ? `${row.name}（${variant}）` : row.name;
    return `${name} × ${Number(row.quantity)}`;
  });
};

const UPCOMING_DATE_COUNT = 3;
const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

// The next three business days after `orderDate` (weekends and holidays
// skipped) that are not taken by another vendor's group (e.g. 蔡老師), each
// marked 已開團 when this vendor's own group is open, otherwise 尚未開團.
export const upcomingGroupLines = async (database, orderDate, vendorName) => {
  const rangeStart = addDays(orderDate, 1);
  const rangeEnd = addDays(orderDate, 21);
  const nonWorking = await loadNonWorkingDates(database, rangeStart, rangeEnd);
  const candidates = compatibilityVendorCandidates(vendorName);
  const rows = rowsFrom(await database.prepare(`
    SELECT order_date, vendor FROM calendar_day_vendors
    WHERE order_date BETWEEN ? AND ?
  `).bind(rangeStart, rangeEnd).all());
  const ownDates = new Set();
  const otherDates = new Set();
  rows.forEach((row) => {
    (candidates.includes(row.vendor) ? ownDates : otherDates).add(row.order_date);
  });
  const lines = [];
  for (let offset = 1; lines.length < UPCOMING_DATE_COUNT && offset <= 21; offset += 1) {
    const date = addDays(orderDate, offset);
    const [year, month, day] = date.split('-').map(Number);
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (weekday === 0 || weekday === 6 || nonWorking.has(date)) continue;
    if (otherDates.has(date) && !ownDates.has(date)) continue;
    lines.push(`${date.replace(/-/g, '/')}（${WEEKDAY_LABELS[weekday]}） ${ownDates.has(date) ? '已開團' : '尚未開團'}`);
  }
  return lines;
};

// Active order and portion totals of one vendor's group on a day.
const vendorDayTotals = async (database, orderDate, vendorName) => {
  const filter = await vendorOrderFilter(database, orderDate, vendorName);
  const totals = await database.prepare(`
    SELECT COUNT(DISTINCT o.order_id) AS order_count,
      COALESCE(SUM(oi.quantity), 0) AS portions,
      COALESCE(SUM(oi.subtotal), 0) AS amount
    FROM orders o
    LEFT JOIN order_items oi ON oi.order_id = o.order_id
    WHERE o.order_date = ? AND o.status = 'ACTIVE'
      AND ${filter.sql}
  `).bind(orderDate, ...filter.params).first();
  return {
    orderCount: Number(totals?.order_count || 0),
    portions: Number(totals?.portions || 0),
    amount: Number(totals?.amount || 0)
  };
};

// 18:00 Taipei cron: tomorrow's mode-B group has just closed. Tell each vendor
// principal of the assigned vendor how many orders and portions came in, through
// the bell and (unless they opted out) a LINE push.
export const notifyVendorsOrderClosed = async (database, env, scheduledTime, {
  fetchImpl = globalThis.fetch
} = {}) => {
  const now = resolveClock(scheduledTime);
  const orderDate = addDays(getTaipeiDate(now), 1);
  const settings = rowsFrom(await database.prepare(`
    SELECT vendor FROM calendar_day_vendors
    WHERE order_date = ? AND mode = 'B'
    ORDER BY is_primary DESC, vendor ASC
  `).bind(orderDate).all());
  if (!settings.length) return { status: 'SKIP_NO_GROUP', orderDate, notified: 0 };
  // Admin/ProxyAdmin who ticked the opt-in get the same message (bell + LINE).
  const adminRows = rowsFrom(await database.prepare(`
    SELECT u.user_id, u.line_user_id
    FROM user_reminder_prefs p
    JOIN users u ON u.user_id = p.user_id
    WHERE p.mode = 'ADMIN_VENDOR_CLOSE' AND p.enabled = 1
      AND u.active = 1 AND u.role IN ('Admin', 'ProxyAdmin')
  `).all());
  const groups = [];
  for (const setting of settings) {
    groups.push(await notifyOneVendorClosed(database, env, now, orderDate, setting.vendor, adminRows, {
      fetchImpl,
      // The first (primary) vendor keeps the original dedupe key, so a cron
      // retried across this release does not notify twice.
      dedupeVendor: groups.length ? setting.vendor : '',
      multiVendor: settings.length > 1
    }));
  }
  if (groups.length === 1) return groups[0];
  return {
    status: groups.some((group) => group.status === 'NOTIFIED') ? 'NOTIFIED' : groups[0].status,
    orderDate,
    notified: groups.reduce((sum, group) => sum + group.notified, 0),
    groups
  };
};

const notifyOneVendorClosed = async (database, env, now, orderDate, vendorName, adminRows, {
  fetchImpl, dedupeVendor, multiVendor
}) => {
  const vendorPrincipals = await vendorPrincipalsForName(database, vendorName);
  const vendorUserIds = new Set(vendorPrincipals.map((principal) => principal.userId));
  const adminSubscribers = adminRows
    .filter((row) => !vendorUserIds.has(row.user_id))
    .map((row) => ({ userId: row.user_id, lineUserId: row.line_user_id || null, lineEnabled: true }));
  const principals = [...vendorPrincipals, ...adminSubscribers];
  if (!principals.length) return { status: 'SKIP_NO_VENDOR_PRINCIPAL', orderDate, vendor: vendorName, notified: 0 };

  const { orderCount, portions, amount } = await vendorDayTotals(database, orderDate, vendorName);
  const label = orderDate.replace(/-/g, '/');
  const items = orderCount > 0 ? await vendorClosedItemLines(database, orderDate, vendorName) : [];
  const orderPart = orderCount > 0
    ? `${label} 已收單，共 ${orderCount} 筆訂單、${portions} 份餐點，總金額 ${amount.toLocaleString('en-US')} 元：\n${items.join('\n')}`
    : `${label} 已收單，這一天沒有訂單。`;
  let upcoming = [];
  try {
    upcoming = await upcomingGroupLines(database, orderDate, vendorName);
  } catch {
    upcoming = [];
  }
  const body = upcoming.length
    ? `${orderPart}\n\n接下來三次日期：\n${upcoming.join('\n')}`
    : orderPart;
  const occurredAt = now.toISOString();
  const keyPrefix = dedupeVendor
    ? `VENDOR_ORDER_CLOSED:${orderDate}:${dedupeVendor}`
    : `VENDOR_ORDER_CLOSED:${orderDate}`;
  const results = await database.batch(principals.map((principal) => notificationStatement(database, {
    userId: principal.userId,
    kind: 'VENDOR_ORDER_CLOSED',
    title: '已收單通知',
    body: multiVendor ? `${vendorName}：${body}` : body,
    refDate: orderDate,
    dedupeKey: `${keyPrefix}:${principal.userId}`,
    occurredAt
  })));
  // A retried cron run only pushes to principals whose bell row is new.
  const lineUserIds = principals
    .filter((_, index) => (results?.[index]?.meta?.changes ?? results?.[index]?.changes ?? 1) > 0)
    .filter((principal) => principal.lineEnabled)
    .map((principal) => principal.lineUserId)
    .filter(Boolean);
  let push;
  try {
    push = await pushLineText(env, fetchImpl, lineUserIds, `【便當】${vendorName} ${body}`);
  } catch (error) {
    push = { status: 'LINE_PUSH_ERROR', error: error?.name || 'Error', sent: 0 };
  }
  return { status: 'NOTIFIED', orderDate, vendor: vendorName, notified: principals.length, orderCount, portions, push };
};

const LATE_ORDER_VENDOR = '蔡老師';
const LINE_MULTICAST_URL = 'https://api.line.me/v2/bot/message/multicast';
// LINE can be slow for a moment; one cron run may wait longer than a page
// request, and a failed or timed-out call is retried with the same
// X-Line-Retry-Key so LINE never delivers the message twice.
const LINE_PUSH_TIMEOUT_MS = 8000;
const LINE_PUSH_ATTEMPTS = 3;
const LINE_PUSH_RETRY_DELAY_MS = 1000;
const LINE_MULTICAST_LIMIT = 500;

const isRetryableStatus = (status) => status === 429 || status >= 500;
const errorMessageFrom = async (response) => {
  try {
    const body = await response.json();
    return typeof body?.message === 'string' ? body.message.slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
};

const postMulticast = async (fetchImpl, token, to, text, { sleep }) => {
  const retryKey = globalThis.crypto.randomUUID();
  let last = { ok: false, error: 'Error' };
  for (let attempt = 1; attempt <= LINE_PUSH_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(LINE_MULTICAST_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-Line-Retry-Key': retryKey
        },
        body: JSON.stringify({ to, messages: [{ type: 'text', text }] }),
        signal: AbortSignal.timeout(LINE_PUSH_TIMEOUT_MS)
      });
      // 409 means LINE already accepted this retry key on an earlier attempt.
      if (response.ok || (attempt > 1 && response.status === 409)) return { ok: true, attempts: attempt };
      last = { ok: false, httpStatus: response.status, message: await errorMessageFrom(response), attempts: attempt };
      if (!isRetryableStatus(response.status)) return last;
    } catch (error) {
      last = { ok: false, error: error?.name || 'Error', attempts: attempt };
    }
    if (attempt < LINE_PUSH_ATTEMPTS) await sleep(LINE_PUSH_RETRY_DELAY_MS * attempt);
  }
  return last;
};

export const pushLineText = async (env, fetchImpl, lineUserIds, text, {
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
} = {}) => {
  const token = env?.LINE_MESSAGING_CHANNEL_ACCESS_TOKEN;
  if (!token || !lineUserIds.length) return { status: token ? 'SKIP_NO_RECIPIENT' : 'SKIP_NO_TOKEN', sent: 0 };
  let sent = 0;
  let attempts = 0;
  for (let index = 0; index < lineUserIds.length; index += LINE_MULTICAST_LIMIT) {
    const to = lineUserIds.slice(index, index + LINE_MULTICAST_LIMIT);
    const result = await postMulticast(fetchImpl, token, to, text, { sleep });
    attempts += result.attempts || 0;
    if (!result.ok) {
      return {
        status: result.httpStatus ? 'LINE_PUSH_FAILED' : 'LINE_PUSH_ERROR',
        ...(result.httpStatus ? { httpStatus: result.httpStatus } : {}),
        ...(result.message ? { message: result.message } : {}),
        ...(result.error ? { error: result.error } : {}),
        attempts,
        sent
      };
    }
    sent += to.length;
  }
  return { status: 'PUSHED', sent, attempts };
};

// 10:00 Taipei cron: today's 蔡老師 (mode A) group has just closed. Tell each
// active Admin/ProxyAdmin the totals through the bell and a LINE push.
export const notifyAdminsLateGroupClosed = async (database, env, scheduledTime, {
  fetchImpl = globalThis.fetch
} = {}) => {
  const now = resolveClock(scheduledTime);
  const orderDate = getTaipeiDate(now);
  const setting = await database.prepare(`
    SELECT vendor FROM calendar_day_vendors
    WHERE order_date = ? AND mode = 'A' AND vendor = ?
  `).bind(orderDate, LATE_ORDER_VENDOR).first();
  if (!setting) return { status: 'SKIP_NO_GROUP', orderDate, notified: 0 };

  const recipients = rowsFrom(await database.prepare(`
    SELECT u.user_id, u.line_user_id,
      COALESCE((
        SELECT p.enabled FROM user_reminder_prefs p
        WHERE p.user_id = u.user_id AND p.mode = 'ADMIN_CLOSE'
      ), 1) AS line_enabled
    FROM users u
    WHERE u.active = 1 AND u.role IN ('Admin', 'ProxyAdmin')
  `).all());
  if (!recipients.length) return { status: 'SKIP_NO_RECIPIENT', orderDate, notified: 0 };

  const { orderCount, portions } = await vendorDayTotals(database, orderDate, LATE_ORDER_VENDOR);
  const label = orderDate.replace(/-/g, '/');
  const body = orderCount > 0
    ? `${label} 蔡老師已於 10:00 結單，共 ${orderCount} 筆訂單、${portions} 份餐點。`
    : `${label} 蔡老師已於 10:00 結單，這一天沒有訂單。`;
  const occurredAt = now.toISOString();
  const results = await database.batch(recipients.map((recipient) => notificationStatement(database, {
    userId: recipient.user_id,
    kind: 'ADMIN_ORDER_CLOSED',
    title: '蔡老師已結單',
    body,
    refDate: orderDate,
    dedupeKey: `ADMIN_ORDER_CLOSED:${orderDate}:${recipient.user_id}`,
    occurredAt
  })));
  // A retried cron run only pushes to recipients whose bell row is new.
  const lineUserIds = recipients
    .filter((_, index) => (results?.[index]?.meta?.changes ?? results?.[index]?.changes ?? 1) > 0)
    .filter((recipient) => Number(recipient.line_enabled) === 1)
    .map((recipient) => recipient.line_user_id)
    .filter(Boolean);
  let push;
  try {
    push = await pushLineText(env, fetchImpl, lineUserIds, `【便當】${body}`);
  } catch (error) {
    push = { status: 'LINE_PUSH_ERROR', error: error?.name || 'Error', sent: 0 };
  }
  return { status: 'NOTIFIED', orderDate, notified: recipients.length, orderCount, portions, push };
};
