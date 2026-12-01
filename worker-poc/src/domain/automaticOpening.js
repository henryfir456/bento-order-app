import { persistCalendarSetting } from './calendar.js';
import { scheduledBusinessDates } from './businessDays.js';
import { CANONICAL_HE_SHI_VENDOR, normalizeMenuVendor } from './menuVendors.js';
import { loadNonWorkingDates } from './taiwanHolidays.js';
import { getTaipeiDate } from './deadlines.js';
import { prepareStatement, resolveClock, runMutationBatch } from '../db/transactions.js';

const addDays = (dateOnly, days) => {
  const [year, month, day] = dateOnly.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const statementChanges = (result) => Number(result?.meta?.changes ?? result?.changes ?? 0);

// When the day already has another primary vendor, 禾拾 joins the same meal as
// an extra vendor (system-added: updated_by_user_id stays NULL). An existing
// extra row (e.g. an admin's own mode choice) is left untouched.
const addHeShiExtraVendor = async (database, orderDate, occurredAt) => {
  const [result] = await runMutationBatch(database, [
    prepareStatement(database, `
      INSERT INTO calendar_extra_vendors (
        order_date, vendor, mode, updated_by_user_id, created_at, updated_at
      )
      SELECT ?, ?, 'B', NULL, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM calendar_settings
        WHERE order_date = ? AND length(trim(vendor)) > 0
          AND vendor NOT IN (?, '合十')
      )
      ON CONFLICT(order_date, vendor) DO NOTHING
    `, [
      orderDate,
      CANONICAL_HE_SHI_VENDOR,
      occurredAt,
      occurredAt,
      orderDate,
      CANONICAL_HE_SHI_VENDOR
    ])
  ]);
  return statementChanges(result) === 1;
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

  const result = await persistCalendarSetting(database, {
    orderDate: targetDate,
    vendor: CANONICAL_HE_SHI_VENDOR,
    mode: 'B',
    onlyIfUnassigned: true
  }, scheduledTime);
  if (result.changed) {
    return { status: 'OPENED', businessDate, targetDate, vendor: CANONICAL_HE_SHI_VENDOR };
  }

  const primaryVendor = result.setting?.vendor || null;
  if (primaryVendor && normalizeMenuVendor(primaryVendor) !== CANONICAL_HE_SHI_VENDOR) {
    const added = await addHeShiExtraVendor(
      database,
      targetDate,
      resolveClock(scheduledTime).toISOString()
    );
    return {
      status: added ? 'ADDED_EXTRA' : 'SKIP_ALREADY_OPEN',
      businessDate,
      targetDate,
      vendor: primaryVendor,
      ...(added ? { extraVendor: CANONICAL_HE_SHI_VENDOR } : {})
    };
  }
  return { status: 'SKIP_ALREADY_OPEN', businessDate, targetDate, vendor: primaryVendor };
};
