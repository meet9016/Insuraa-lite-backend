/**
 * Renewal rules shared by the premium calendar, Customer 360, Policy 360 and the Customer Book.
 * Pure functions: no database access.
 *
 * Events of a policy:
 *   renewal   its end date (status Active or Expired, as everywhere else in the app).
 *   maturity  the end date of a Life policy of more than one year: the cover ends there, nothing is renewed.
 *   premium   the later premium dates of a Life policy (each one the policy's premium, by its frequency,
 *             until its premium term ends), or of another policy the user marked as paid in
 *             instalments (its total premium split over the term). Never assumed for other policies:
 *             the stored frequency does not say whether the total was already paid in one amount.
 * Dates are UTC midnights of calendar days, like the policy dates.
 */
import { IPolicy, PREMIUM_FREQUENCIES } from '../policies/policy.model.js';
import { IRenewalRecord, RenewalStage } from './renewal.model.js';

export const DAY = 86_400_000;
/** The same "today" as policy.service.ts effectiveStatus, so the pages never disagree. */
export const startOfToday = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};
export const daysUntil = (d: Date, today = startOfToday()) => Math.round((d.getTime() - today.getTime()) / DAY);

export type ShownStage = RenewalStage | 'Upcoming' | 'Expired';
/** Renewals closer than this with no work recorded are "Contact Pending" (the app's 30-day "due" rule). */
export const DUE_DAYS = 30;

/** The stage shown: an outcome always; past its date Expired; else the recorded stage; else from the date. */
export const shownStage = (record: Pick<IRenewalRecord, 'stage'> | null | undefined, date: Date, today = startOfToday()): ShownStage => {
  if (record?.stage === 'Renewed' || record?.stage === 'Lost') return record.stage;
  if (date < today) return 'Expired';
  if (record) return record.stage;
  return daysUntil(date, today) <= DUE_DAYS ? 'Contact Pending' : 'Upcoming';
};
/** Still to be won: not renewed, not lost. */
export const isOpen = (stage: ShownStage) => stage !== 'Renewed' && stage !== 'Lost';

const STEP: Record<(typeof PREMIUM_FREQUENCIES)[number], number> = { Monthly: 1, Quarterly: 3, HalfYearly: 6, Yearly: 12, Single: 0 };
/** The same day n months later; the last day of shorter months. */
export const plusMonths = (d: Date, n: number) => {
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, Math.min(d.getUTCDate(), last)));
};

type PolicyDates = Pick<IPolicy, 'type' | 'status' | 'startDate' | 'endDate' | 'premiumFrequency' | 'premiumTermYears' | 'premiumEndDate'> & { premiumPaise?: number; payInInstalments?: boolean };

export const isMaturity = (p: Pick<IPolicy, 'type' | 'startDate' | 'endDate'>) => p.type === 'Life' && p.endDate.getTime() - p.startDate.getTime() > 367 * DAY;

/**
 * Every premium date of a policy from its start until `to`, with its amount. One date (the start) unless
 * it is paid in instalments; the paise left over by splitting a total are on the first instalment.
 */
export const premiumSchedule = (p: PolicyDates, to: Date): { date: Date; amountPaise: number }[] => {
  if (p.status === 'Draft' || p.status === 'Cancelled') return [];
  const total = p.premiumPaise ?? 0;
  const step = STEP[p.premiumFrequency] ?? 0;
  const life = isMaturity(p);
  if (!step || !(life || (p.type !== 'Life' && p.payInInstalments))) return p.startDate < to ? [{ date: p.startDate, amountPaise: total }] : [];
  // premiumEndDate may be printed as the last due date, so that day is included.
  const payEnd = !life ? p.endDate : p.premiumTermYears ? plusMonths(p.startDate, p.premiumTermYears * 12) : p.premiumEndDate ? new Date(p.premiumEndDate.getTime() + DAY) : p.endDate;
  const end = Math.min(p.endDate.getTime(), payEnd.getTime());
  const dates = [p.startDate];
  // The last day of cover can fall exactly on the next anniversary: that is the renewal, not an instalment.
  for (let k = 1; ; k++) {
    const d = plusMonths(p.startDate, k * step);
    if (d.getTime() >= end) break;
    dates.push(d);
  }
  const each = Math.floor(total / dates.length);
  return dates.map((date, i) => ({ date, amountPaise: life ? total : i === 0 ? total - each * (dates.length - 1) : each })).filter((x) => x.date < to);
};

/** The premium dates in [from, to) after the first one (the start, paid when the policy is bought). */
export const premiumDues = (p: PolicyDates, from: Date, to: Date) => (p.status === 'Active' ? premiumSchedule(p, to).filter((d) => d.date >= from && d.date > p.startDate) : []);
export const premiumDueDates = (p: PolicyDates, from: Date, to: Date): Date[] => premiumDues(p, from, to).map((d) => d.date);

/** A policy's premium per year: Life is stored per payment; other types as the term's total; Single is paid once. */
export const annualPremiumPaise = (p: Pick<IPolicy, 'type' | 'startDate' | 'endDate' | 'premiumFrequency'> & { premiumPaise?: number }) => {
  const step = STEP[p.premiumFrequency] ?? 0;
  if (!isMaturity(p)) return p.premiumPaise ?? 0;
  return step ? ((p.premiumPaise ?? 0) * 12) / step : 0;
};
