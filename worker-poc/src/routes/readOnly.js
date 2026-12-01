import { ACTIONS, assertCan } from '../auth/permissions.js';
import { resolveCanonicalIdentity } from '../auth/identity.js';
import { getActiveAnnouncements } from '../domain/announcements.js';
import {
  getCalendarEvents,
  getCalendarSetting,
  getDayVendorOptions,
  getLikes
} from '../domain/calendar.js';
import { normalizeMenuVendor } from '../domain/menuVendors.js';
import { deadlineInfo, getTaipeiDate, isDateOnly } from '../domain/deadlines.js';
import { getCustomerMenu } from '../domain/menu.js';
import { rankCaiTeacherMenu } from '../domain/menuPopularity.js';
import { getCaiTeacherDailyFlavor } from '../domain/dailyFlavors.js';
import {
  getHistoricalOrdersMap,
  getHistoricalOrderSummaries,
  getOrderStatistics,
  getReadableOrder,
  isHistoricalOrderDate
} from '../domain/ordersRead.js';
import {
  normalizeTargetUserId,
  orderPolicyResponse,
  resolveOrderPermission
} from '../domain/orderAuthorization.js';
import { notFound, badRequest, forbidden } from '../http/errors.js';
import { jsonResponse } from '../http/response.js';
import { getMe } from '../domain/users.js';
import { publicUser } from '../db/users.js';
import { normalizeBootId } from '../contract.js';

const requireRegistered = (identity) => {
  if (!identity?.actor?.registered) throw forbidden('NOT_REGISTERED');
  assertCan(identity, ACTIONS.READ_SELF);
};

const bootId = () => (
  'BOOT-' + Date.now().toString() + '-' + Math.random().toString(36).slice(2, 8)
);

const requiredBootId = (url) => {
  const value = normalizeBootId(url.searchParams.get('bootId'), null);
  if (!value) throw badRequest('INVALID_BOOT_ID');
  return value;
};

const explicitOrderTarget = (url) => normalizeTargetUserId(
  url.searchParams.get('targetUserId')
);

const viewAsAndDelegatedTarget = (url, targetUserId) => Boolean(
  targetUserId && (url.searchParams.get('viewAs') || url.searchParams.get('viewAsUserId'))
);

export const handleReadOnlyRequest = async (request, env, {
  fetchImpl = globalThis.fetch,
  now = new Date()
} = {}) => {
  const url = new URL(request.url);
  if (request.method !== 'GET') return null;
  const allowViewAs = url.pathname !== '/api/me';
  const identity = await resolveCanonicalIdentity(request, env, fetchImpl, { allowViewAs, now });

  if (url.pathname === '/api/me') {
    return jsonResponse(getMe(identity));
  }

  if (identity?.actor?.role === 'Vendor') {
    if (url.pathname === '/api/bootstrap') {
      return jsonResponse({
        ...getMe(identity),
        user: publicUser(identity.effectiveSubject),
        calendar: { events: {}, announcements: [], announcement: null },
        ordersMap: {},
        targetDate: url.searchParams.get('targetDate') || null,
        bootId: bootId()
      });
    }
    if (url.pathname === '/api/bootstrap/deferred') {
      return jsonResponse({
        success: true,
        registered: true,
        likes: {},
        announcements: [],
        announcement: null,
        bootId: requiredBootId(url)
      });
    }
    if (url.pathname === '/api/calendar') {
      // Vendors see which shop runs on which day, but not order volumes,
      // likes or other members' data.
      assertCan(identity, ACTIONS.READ_VENDOR_CONTEXT);
      const events = await getCalendarEvents(env.DB, {
        fromDate: url.searchParams.get('from') || null,
        toDate: url.searchParams.get('to') || null,
        now
      });
      return jsonResponse({
        success: true,
        events: Object.fromEntries(Object.entries(events).map(([date, event]) => [date, {
          order_date: event.order_date,
          vendor: event.vendor,
          mode: event.mode,
          deadline: event.deadline,
          isExpired: event.isExpired,
          ...(event.dailyFlavorName ? { dailyFlavorName: event.dailyFlavorName } : {})
        }])),
        announcements: [],
        announcement: null
      });
    }
    throw forbidden('VENDOR_ROUTE_FORBIDDEN');
  }

  requireRegistered(identity);
  const subject = identity.effectiveSubject;

  if (url.pathname === '/api/calendar') {
    const announcements = await getActiveAnnouncements(env.DB, now);
    return jsonResponse({
      success: true,
      events: await getCalendarEvents(env.DB, {
        fromDate: url.searchParams.get('from') || null,
        toDate: url.searchParams.get('to') || null,
        now,
        includeLikes: true,
        userId: subject.userId,
        includeSource: true
      }),
      announcements,
      announcement: announcements[0] || null
    });
  }

  if (url.pathname === '/api/bootstrap') {
    const announcements = [];
    return jsonResponse({
      ...getMe(identity),
      user: publicUser(subject),
      calendar: {
        events: await getCalendarEvents(env.DB, { now }),
        announcements,
        announcement: null
      },
      ordersMap: await getHistoricalOrdersMap(env.DB, subject.userId, now),
      targetDate: url.searchParams.get('targetDate') || null,
      bootId: bootId()
    });
  }

  if (url.pathname === '/api/bootstrap/deferred') {
    const requestedBootId = requiredBootId(url);
    const announcements = await getActiveAnnouncements(env.DB, now);
    return jsonResponse({
      success: true,
      registered: true,
      likes: await getLikes(env.DB, { userId: subject.userId, now }),
      announcements,
      announcement: announcements[0] || null,
      bootId: requestedBootId
    });
  }

  if (url.pathname === '/api/orders/map') {
    const targetUserId = explicitOrderTarget(url);
    if (viewAsAndDelegatedTarget(url, targetUserId)) {
      throw forbidden('ORDER_TARGET_MODE_CONFLICT');
    }
    const target = targetUserId
      ? (await resolveOrderPermission(env.DB, identity, {
        targetUserId,
        targetDate: getTaipeiDate(now),
        mode: 'A',
        now
      })).target
      : subject;
    return jsonResponse({
      success: true,
      ordersMap: await getHistoricalOrdersMap(env.DB, target.userId, now),
      ...(targetUserId ? { targetUser: publicUser(target) } : {})
    });
  }

  if (url.pathname === '/api/orders/history') {
    const targetUserId = explicitOrderTarget(url);
    if (viewAsAndDelegatedTarget(url, targetUserId)) throw forbidden('ORDER_TARGET_MODE_CONFLICT');
    const target = targetUserId
      ? (await resolveOrderPermission(env.DB, identity, { targetUserId, targetDate: getTaipeiDate(now), mode: 'A', now })).target
      : subject;
    return jsonResponse({ success: true, orders: await getHistoricalOrderSummaries(env.DB, target.userId, now) });
  }

  if (url.pathname === '/api/orders/statistics') {
    const queryKeys = [...url.searchParams.keys()];
    const requestedPeriods = url.searchParams.getAll('period');
    if (queryKeys.some((key) => key !== 'period' && key !== 'viewAs')
      || requestedPeriods.length > 1
      || url.searchParams.getAll('viewAs').length > 1
      || !['all', 'year', 'month'].includes(requestedPeriods[0] || 'all')) {
      throw badRequest('INVALID_QUERY');
    }
    const period = requestedPeriods[0] || 'all';
    const statistics = await getOrderStatistics(env.DB, subject.userId, { period, now });
    return jsonResponse({ success: true, ...statistics });
  }

  if (url.pathname === '/api/order-page') {
    const targetDate = url.searchParams.get('targetDate') || '';
    if (!isDateOnly(targetDate)) throw badRequest('INVALID_DATE');
    const targetUserId = explicitOrderTarget(url);
    if (viewAsAndDelegatedTarget(url, targetUserId)) {
      throw forbidden('ORDER_TARGET_MODE_CONFLICT');
    }
    const requestedVendor = normalizeMenuVendor(url.searchParams.get('vendor'));
    const vendorOptions = (await getDayVendorOptions(env.DB, targetDate, now))
      .map(({ rawVendor, ...option }) => option);
    let setting = await getCalendarSetting(env.DB, targetDate, requestedVendor || null);
    if (!setting || !setting.vendor) {
      throw notFound(requestedVendor ? 'ORDER_VENDOR_NOT_OPEN' : 'ORDER_PAGE_SETTING_NOT_FOUND');
    }
    const orderPermission = (mode) => (identity.viewAs
      ? null
      : resolveOrderPermission(env.DB, identity, {
        targetUserId,
        targetDate,
        mode,
        now,
        enforceProxyDelegatedDate: false
      }));
    let permission = await orderPermission(setting.mode);
    // With several vendors open and none picked, show the one the user
    // already ordered from.
    if (!requestedVendor && vendorOptions.length > 1) {
      const subjectUserId = (permission?.target || subject).userId;
      const existing = await env.DB.prepare(`
        SELECT vendor FROM orders
        WHERE user_id = ? AND order_date = ? AND status <> 'CANCELLED'
        ORDER BY created_at DESC, order_id DESC
        LIMIT 1
      `).bind(subjectUserId, targetDate).first();
      const existingVendor = normalizeMenuVendor(existing?.vendor);
      const option = vendorOptions.find((candidate) => candidate.vendor === existingVendor);
      if (option && option.vendor !== setting.vendor) {
        setting = { order_date: targetDate, vendor: option.vendor, mode: option.mode };
        permission = await orderPermission(setting.mode);
      }
    }
    const baseMenu = await getCustomerMenu(env.DB, { vendor: setting.vendor, targetDate });
    const menu = targetDate >= '2026-10-14'
      ? await rankCaiTeacherMenu(env.DB, baseMenu, { vendor: setting.vendor, now })
      : baseMenu;
    const dailyFlavor = await getCaiTeacherDailyFlavor(env.DB, {
      vendor: setting.vendor,
      targetDate,
      menu
    });
    const orderSubject = permission?.target || subject;
    const myOrder = await getReadableOrder(env.DB, orderSubject.userId, targetDate, {
      includeCompleted: isHistoricalOrderDate(targetDate, now),
      menuItems: menu
    });
    return jsonResponse({
      success: true,
      setting,
      vendorOptions,
      deadline: permission?.timing.deadline || deadlineInfo(targetDate, setting.mode, now),
      menu,
      ...(dailyFlavor ? { dailyFlavor } : {}),
      myOrder,
      targetUser: publicUser(orderSubject),
      orderPolicy: permission
        ? orderPolicyResponse(permission)
        : {
          actorUserId: identity.authorizationActor.userId,
          targetUserId: orderSubject.userId,
          delegated: false,
          cutoffApplies: false,
          deadlineBypassed: false,
          canMutate: false
        }
    });
  }

  return null;
};
