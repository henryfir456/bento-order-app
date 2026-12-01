import { ACTIONS, assertCan, assertSelfTarget } from '../auth/permissions.js';
import { prepareStatement, runMutationBatch, resolveClock, randomId } from '../db/transactions.js';
import {
  cancelCalendarGroup,
  getCalendarSetting,
  persistCalendarSetting,
  removeExtraVendor,
  saveExtraVendor
} from '../domain/calendar.js';
import { isDateOnly } from '../domain/deadlines.js';
import { normalizeMenuVendor } from '../domain/menuVendors.js';
import { badRequest } from '../http/errors.js';
import { jsonResponse } from '../http/response.js';
import { requireIdentity } from '../http/authMiddleware.js';
import { assertCurrentIdentity, currentIdentityPredicate } from '../auth/mutationIdentity.js';
import { conflict } from '../http/errors.js';

const text = (value) => (typeof value === 'string' ? value.trim() : '');

const readJson = async (request) => {
  if (!request.body) return {};
  try {
    const value = await request.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('body');
    return value;
  } catch {
    throw badRequest('INVALID_JSON');
  }
};

const dateFromPath = (pathname, pattern) => {
  const match = pathname.match(pattern);
  if (!match) return null;
  const date = decodeURIComponent(match[1]).trim();
  if (!isDateOnly(date)) throw badRequest('INVALID_DATE');
  return date;
};

export const toggleLike = async (database, identity, orderDate, clock = new Date()) => {
  assertCan(identity, ACTIONS.WRITE_SELF);
  assertSelfTarget(identity, identity.actor.userId);
  if (!isDateOnly(orderDate)) throw badRequest('INVALID_DATE');
  const occurredAt = resolveClock(clock).toISOString();
  const identityGuard = await assertCurrentIdentity(database, identity, occurredAt);
  const actorUserId = identity.actor.userId;
  const identityParams = identityGuard.params;
  const currentIdentity = currentIdentityPredicate(identity, occurredAt);
  const assertIdentity = prepareStatement(database, `
    UPDATE users SET updated_at = updated_at
    WHERE user_id = ? AND active = 1 AND ${identityGuard.sql}
  `, [actorUserId, ...identityParams]);
  const toggle = prepareStatement(database, `
    DELETE FROM likes
    WHERE order_date = ? AND user_id = ? AND changes() = 1
  `, [orderDate, actorUserId]);
  const add = prepareStatement(database, `
    INSERT INTO likes (order_date, user_id, created_at)
    SELECT ?, ?, ?
    WHERE changes() = 0 AND ${currentIdentity.sql}
  `, [orderDate, actorUserId, occurredAt, ...currentIdentity.params]);
  const autoOpen = prepareStatement(database, `
    INSERT INTO calendar_settings (
      order_date, vendor, mode, vendor_source, updated_by_user_id,
      created_at, updated_at
    )
    SELECT ?, '蔡老師', 'A', 'LIKE_DEFAULT', NULL, ?, ?
    WHERE EXISTS (SELECT 1 FROM likes WHERE order_date = ?)
      AND NOT EXISTS (
        SELECT 1 FROM calendar_settings
        WHERE order_date = ? AND length(trim(vendor)) > 0
      )
      AND ${currentIdentity.sql}
    ON CONFLICT(order_date) DO UPDATE SET
      vendor = '蔡老師',
      mode = 'A',
      vendor_source = 'LIKE_DEFAULT',
      updated_by_user_id = NULL,
      updated_at = excluded.updated_at
  `, [orderDate, occurredAt, occurredAt, orderDate, orderDate, ...currentIdentity.params]);
  // A day already open with another vendor (e.g. 禾拾) gets 蔡老師 added as a
  // second vendor for the same meal instead.
  const autoOpenExtra = prepareStatement(database, `
    INSERT OR IGNORE INTO calendar_extra_vendors (
      order_date, vendor, mode, updated_by_user_id, created_at, updated_at
    )
    SELECT ?, '蔡老師', 'A', NULL, ?, ?
    WHERE EXISTS (SELECT 1 FROM likes WHERE order_date = ?)
      AND EXISTS (
        SELECT 1 FROM calendar_settings
        WHERE order_date = ? AND length(trim(vendor)) > 0 AND vendor <> '蔡老師'
      )
      AND ${currentIdentity.sql}
  `, [orderDate, occurredAt, occurredAt, orderDate, orderDate, ...currentIdentity.params]);
  const noCaiTeacherDemand = `
      NOT EXISTS (SELECT 1 FROM likes WHERE order_date = ?)
      AND NOT EXISTS (
        SELECT 1 FROM orders
        WHERE order_date = ? AND vendor = '蔡老師' AND status = 'ACTIVE'
      )`;
  // Last like withdrawn: drop a like-opened 蔡老師 second vendor.
  const autoCloseExtra = prepareStatement(database, `
    DELETE FROM calendar_extra_vendors
    WHERE order_date = ? AND vendor = '蔡老師' AND updated_by_user_id IS NULL
      AND ${noCaiTeacherDemand}
      AND ${currentIdentity.sql}
  `, [orderDate, orderDate, orderDate, ...currentIdentity.params]);
  // ...or, when 蔡老師 is the day's main vendor and another vendor was added,
  // that other vendor becomes the main one.
  const promoteExtra = prepareStatement(database, `
    UPDATE calendar_settings
    SET vendor = (
          SELECT e.vendor FROM calendar_extra_vendors e
          WHERE e.order_date = calendar_settings.order_date ORDER BY e.vendor LIMIT 1
        ),
        mode = (
          SELECT e.mode FROM calendar_extra_vendors e
          WHERE e.order_date = calendar_settings.order_date ORDER BY e.vendor LIMIT 1
        ),
        vendor_source = 'CONFIGURED', updated_by_user_id = NULL, updated_at = ?
    WHERE order_date = ? AND vendor = '蔡老師'
      AND EXISTS (SELECT 1 FROM calendar_extra_vendors WHERE order_date = ?)
      AND ${noCaiTeacherDemand}
      AND ${currentIdentity.sql}
  `, [occurredAt, orderDate, orderDate, orderDate, orderDate, ...currentIdentity.params]);
  const promotedCleanup = prepareStatement(database, `
    DELETE FROM calendar_extra_vendors
    WHERE order_date = ?
      AND vendor = (SELECT vendor FROM calendar_settings WHERE order_date = ?)
  `, [orderDate, orderDate]);
  const autoClose = prepareStatement(database, `
    UPDATE calendar_settings
    SET vendor = '', mode = 'A', vendor_source = 'LIKE_DEFAULT',
        updated_by_user_id = NULL, updated_at = ?
    WHERE order_date = ? AND vendor = '蔡老師'
      AND NOT EXISTS (SELECT 1 FROM likes WHERE order_date = ?)
      AND NOT EXISTS (SELECT 1 FROM calendar_extra_vendors WHERE order_date = ?)
      AND NOT EXISTS (
        SELECT 1 FROM orders
        WHERE order_date = ? AND status = 'ACTIVE'
      )
      AND ${currentIdentity.sql}
  `, [occurredAt, orderDate, orderDate, orderDate, orderDate, ...currentIdentity.params]);
  const results = await runMutationBatch(database, [
    assertIdentity, toggle, add, autoOpen, autoOpenExtra,
    autoCloseExtra, promoteExtra, promotedCleanup, autoClose
  ]);
  const identityChanges = Number(results[0]?.meta?.changes ?? results[0]?.changes ?? 0);
  if (identityChanges !== 1) throw conflict('IDENTITY_SESSION_STALE');
  const state = await database.prepare(`
      SELECT EXISTS(
      SELECT 1 FROM likes WHERE order_date = ? AND user_id = ?
    ) AS is_liked,
    (SELECT COUNT(*) FROM likes WHERE order_date = ?) AS total_likes
  `).bind(orderDate, identity.actor.userId, orderDate).first();
  return {
    success: true,
    isLiked: Boolean(state?.is_liked),
    totalLikes: Number(state?.total_likes || 0),
    setting: await getCalendarSetting(database, orderDate)
  };
};

export const setCalendarSetting = async (database, identity, orderDate, input, clock = new Date()) => {
  assertCan(identity, ACTIONS.ADMIN_CALENDAR);
  if (!isDateOnly(orderDate)) throw badRequest('INVALID_DATE');
  const vendor = normalizeMenuVendor(input?.vendor);
  const mode = text(input?.mode).toUpperCase();
  if (!['A', 'B'].includes(mode)) throw badRequest('CALENDAR_MODE_REQUIRED');
  if (vendor.length > 200) throw badRequest('CALENDAR_VENDOR_TOO_LONG');
  if (!vendor) {
    return cancelCalendarGroup(database, { identity, orderDate, mode }, clock);
  }
  const auditId = randomId('audit');
  const result = await persistCalendarSetting(database, {
    orderDate,
    vendor,
    mode,
    updatedByUserId: identity.actor.userId,
    audit: {
      auditId,
      actorUserId: identity.actor.userId,
      actorAuthMode: identity.actor.authMode,
      actorEmployeeIdSnapshot: identity.actor.employeeId,
      actorLineUserIdSnapshot: identity.actor.lineUserId,
      action: 'CALENDAR_SETTING_UPDATED',
      metadata: { orderDate, vendor, mode }
    }
  }, clock);
  return { success: true, setting: result.setting };
};

export const setCalendarExtraVendor = async (database, identity, orderDate, input, clock = new Date()) => {
  assertCan(identity, ACTIONS.ADMIN_CALENDAR);
  if (!isDateOnly(orderDate)) throw badRequest('INVALID_DATE');
  const vendor = normalizeMenuVendor(input?.vendor);
  const mode = text(input?.mode).toUpperCase();
  if (!vendor) throw badRequest('CALENDAR_VENDOR_REQUIRED');
  if (vendor.length > 200) throw badRequest('CALENDAR_VENDOR_TOO_LONG');
  if (!['A', 'B'].includes(mode)) throw badRequest('CALENDAR_MODE_REQUIRED');
  return saveExtraVendor(database, { identity, orderDate, vendor, mode }, clock);
};

export const deleteCalendarExtraVendor = async (database, identity, orderDate, vendorInput, clock = new Date()) => {
  assertCan(identity, ACTIONS.ADMIN_CALENDAR);
  if (!isDateOnly(orderDate)) throw badRequest('INVALID_DATE');
  const vendor = normalizeMenuVendor(vendorInput);
  if (!vendor) throw badRequest('CALENDAR_VENDOR_REQUIRED');
  return removeExtraVendor(database, { identity, orderDate, vendor }, clock);
};

export const handleCalendarRoute = async (request, env, {
  fetchImpl = globalThis.fetch,
  now = new Date()
} = {}) => {
  const url = new URL(request.url);
  const likeDate = request.method === 'POST'
    ? dateFromPath(url.pathname, /^\/api\/calendar\/([^/]+)\/like$/)
    : null;
  const adminDate = request.method === 'PUT'
    ? dateFromPath(url.pathname, /^\/api\/admin\/calendar\/([^/]+)$/)
    : null;
  const extraVendorDate = ['PUT', 'DELETE'].includes(request.method)
    ? dateFromPath(url.pathname, /^\/api\/admin\/calendar\/([^/]+)\/extra-vendor$/)
    : null;
  if (!likeDate && !adminDate && !extraVendorDate) return null;
  const identity = await requireIdentity(request, env, {
    fetchImpl,
    allowViewAs: false,
    now
  });
  if (likeDate) return jsonResponse(await toggleLike(env.DB, identity, likeDate, now));
  if (extraVendorDate && request.method === 'DELETE') {
    return jsonResponse(await deleteCalendarExtraVendor(
      env.DB,
      identity,
      extraVendorDate,
      url.searchParams.get('vendor'),
      now
    ));
  }
  if (extraVendorDate) {
    return jsonResponse(await setCalendarExtraVendor(
      env.DB,
      identity,
      extraVendorDate,
      await readJson(request),
      now
    ));
  }
  return jsonResponse(await setCalendarSetting(
    env.DB,
    identity,
    adminDate,
    await readJson(request),
    now
  ));
};
