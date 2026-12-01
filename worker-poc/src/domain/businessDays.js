import { getTaipeiDate, isDateOnly } from './deadlines.js';
import { resolveClock } from '../db/transactions.js';

const isWeekend = (date) => {
  const day = date.getUTCDay();
  return day === 0 || day === 6;
};

const formatDate = (date) => date.toISOString().slice(0, 10);

// The automatic opening runs five business days ahead (two until v0.23.2,
// three until v0.24.0).
export const AUTOMATIC_OPENING_BUSINESS_DAYS_AHEAD = 5;

export const nthFollowingBusinessDay = (dateOnly, count, nonWorkingDates = new Set()) => {
  if (!isDateOnly(dateOnly)) return null;
  const [year, month, day] = dateOnly.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (isWeekend(date) || nonWorkingDates.has(dateOnly)) return null;

  let followingBusinessDays = 0;
  while (followingBusinessDays < count) {
    date.setUTCDate(date.getUTCDate() + 1);
    const nextDate = formatDate(date);
    if (!isWeekend(date) && !nonWorkingDates.has(nextDate)) followingBusinessDays += 1;
  }
  return formatDate(date);
};

export const secondFollowingBusinessDay = (dateOnly, nonWorkingDates = new Set()) => (
  nthFollowingBusinessDay(dateOnly, 2, nonWorkingDates)
);

export const scheduledBusinessDates = (scheduledTime, nonWorkingDates = new Set()) => {
  const businessDate = getTaipeiDate(resolveClock(scheduledTime));
  return {
    businessDate,
    targetDate: nthFollowingBusinessDay(businessDate, AUTOMATIC_OPENING_BUSINESS_DAYS_AHEAD, nonWorkingDates)
  };
};

