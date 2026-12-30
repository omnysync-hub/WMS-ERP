import { pktParts, pktStartOfDay, pktDateString } from "@/lib/pktTime";

/**
 * Recurring-invoice schedule math (2026-12-24, video-review item 1).
 * Pure functions, all calendar arithmetic on Pakistan (Asia/Karachi)
 * days: a template due "on the 1st" is due on the 1st in PKT whatever
 * timezone the server runs in. Scheduled instants are 00:00 PKT of the
 * due day; periodKey is that PKT day as YYYY-MM-DD and is half of the
 * idempotency key (templateId, periodKey) on RecurringInvoiceRun.
 */

export const RECURRING_FREQUENCIES = [
  "weekly",
  "monthly",
  "quarterly",
  "yearly",
] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

export function isRecurringFrequency(v: unknown): v is RecurringFrequency {
  return (RECURRING_FREQUENCIES as readonly string[]).includes(String(v || ""));
}

/** 00:00 PKT of the PKT day containing `date`. */
export function pktDayStart(date: Date): Date {
  const p = pktParts(date);
  return pktStartOfDay(p.year, p.month, p.day);
}

export function periodKeyOf(scheduledFor: Date): string {
  return pktDateString(scheduledFor);
}

function daysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/**
 * The scheduled day after `current`, stepping `intervalCount` periods.
 * Month-based steps keep the anchor day (the template start day),
 * clamped to short months: start 31 Jan -> 28 Feb -> 31 Mar, never
 * drifting to the 28th forever.
 */
export function advanceSchedule(
  current: Date,
  frequency: RecurringFrequency,
  intervalCount: number,
  anchorDay: number
): Date {
  const interval = Math.max(1, Math.floor(intervalCount) || 1);
  const p = pktParts(current);
  if (frequency === "weekly") {
    // pktStartOfDay tolerates day overflow across month/year ends.
    return pktStartOfDay(p.year, p.month, p.day + 7 * interval);
  }
  const months =
    frequency === "monthly" ? interval : frequency === "quarterly" ? 3 * interval : 12 * interval;
  const totalMonth = p.year * 12 + p.month + months;
  const year = Math.floor(totalMonth / 12);
  const month = totalMonth - year * 12;
  const day = Math.min(Math.max(1, anchorDay || p.day), daysInMonth(year, month));
  return pktStartOfDay(year, month, day);
}

/**
 * Every scheduled day in (fromExclusive..asOf] is the caller's loop;
 * this helper just answers "is this template due by end of PKT today".
 */
export function isDue(nextRunDate: Date | null | undefined, asOf: Date = new Date()): boolean {
  if (!nextRunDate) return false;
  return pktDayStart(new Date(nextRunDate)).getTime() <= pktDayStart(asOf).getTime();
}
