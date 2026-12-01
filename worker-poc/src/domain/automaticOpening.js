import { persistCalendarSetting } from './calendar.js';
import { AUTOMATIC_OPENING_BUSINESS_DAYS_AHEAD, nthFollowingBusinessDay, scheduledBusinessDates } from './businessDays.js';
import { CANONICAL_HE_SHI_VENDOR, compatibilityVendorCandidates } from './menuVendors.js';
import { loadNonWorkingDates } from './taiwanHolidays.js';
import { getTaipeiDate } from './deadlines.js';
import { prepareStatement, resolveClock, runMutationBatch } from '../db/transactions.js';

const addDays = (dateOnly, days) => {
  const [year, month, day] = dateOnly.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const HE_SHI_NAMES = compatibilityVendorCandidates(CANONICAL_HE_SHI_VENDOR);

// Open 禾拾 (mode B) on `targetDate`: as the day's vendor when none is set,
// otherwise as a second vendor for the same meal.
const openHeShi = async (database, targetDate, scheduledTime) => {
  const primary = await database.prepare(`
    SELECT vendor FROM calendar_settings WHERE order_date = ?
  `).bind(targetDate).first();
  const primaryVendor = String(primary?.vendor || '').trim();
  if (!primaryVendor) {
    const result = await persistCalendarSetting(database, {
      orderDate: targetDate,
      vendor: CANONICAL_HE_SHI_VENDOR,
      mode: 'B',
      onlyIfUnassigned: true
    }, scheduledTime);
    return result.changed
      ? { status: 'OPENED', vendor: CANONICAL_HE_SHI_VENDOR }
      : { status: 'SKIP_ALREADY_OPEN', vendor: result.setting?.vendor || null };
  }
  if (HE_SHI_NAMES.includes(primaryVendor)) {
    return { status: 'SKIP_ALREADY_OPEN', vendor: primaryVendor };
  }
  const occurredAt = resolveClock(scheduledTime).toISOString();
  const placeholders = HE_SHI_NAMES.map(() => '?').join(', ');
  const [inserted] = await runMutationBatch(database, [prepareStatement(database, `
    INSERT OR IGNORE INTO calendar_extra_vendors (
      order_date, vendor, mode, updated_by_user_id, created_at, updated_at
    )
    SELECT ?, ?, 'B', NULL, ?, ?
    WHERE EXISTS (
      SELECT 1 FROM calendar_settings
      WHERE order_date = ? AND vendor = ?
    )
      AND NOT EXISTS (
        SELECT 1 FROM calendar_extra_vendors
        WHERE order_date = ? AND vendor IN (${placeholders})
      )
  `, [
    targetDate, CANONICAL_HE_SHI_VENDOR, occurredAt, occurredAt,
    targetDate, primary.vendor,
    targetDate, ...HE_SHI_NAMES
  ])]);
  const changed = Number(inserted?.meta?.changes ?? inserted?.changes ?? 0) === 1;
  return changed
    ? { status: 'OPENED_EXTRA', vendor: CANONICAL_HE_SHI_VENDOR, primaryVendor }
    : { status: 'SKIP_ALREADY_OPEN', vendor: CANONICAL_HE_SHI_VENDOR, primaryVendor };
};

export const runAutomaticDailyOpening = async (database, scheduledTime) => {
  const businessDate = getTaipeiDate(resolveClock(scheduledTime));
  const nonWorkingDates = await loadNonWorkingDates(
    database,
    businessDate,
    addDays(businessDate, 45)
  );
  const { targetDate } = scheduledBusinessDates(scheduledTime, nonWorkingDates);
  if (!targetDate) {
    return {
      status: 'SKIP_NON_BUSINESS_DAY',
      businessDate,
      targetDate: null
    };
  }

  const result = await openHeShi(database, targetDate, scheduledTime);

  // The lead time grew from 3 to 5 business days (v0.24.1). The two business
  // days before the target are filled too, but only when nobody has set
  // anything on them, so an Admin's "不開團" is never undone. (Nearer days are
  // left alone: a mode B group there would already be closed.)
  const backfilledDates = [];
  for (const offset of [AUTOMATIC_OPENING_BUSINESS_DAYS_AHEAD - 2, AUTOMATIC_OPENING_BUSINESS_DAYS_AHEAD - 1]) {
    const date = nthFollowingBusinessDay(businessDate, offset, nonWorkingDates);
    if (!date) continue;
    const touched = await database.prepare(`
      SELECT 1 AS found FROM calendar_settings WHERE order_date = ?
    `).bind(date).first();
    if (touched) continue;
    const backfill = await openHeShi(database, date, scheduledTime);
    if (backfill.status === 'OPENED') backfilledDates.push(date);
  }

  return {
    status: result.status,
    businessDate,
    targetDate,
    vendor: result.vendor,
    ...(result.primaryVendor ? { primaryVendor: result.primaryVendor } : {}),
    ...(backfilledDates.length ? { backfilledDates } : {})
  };
};
