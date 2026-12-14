/**
 * Pure validation helpers for general vouchers / accounts endpoints
 * (QA 2026-12-14 accounts-gl + vouchers). No prisma imports — unit-testable.
 */
import { isValidCalendarDay, pktParts, pktStartOfDay, pktTodayStart } from "@/lib/pktTime";

/** Hard sane cap for a single general voucher (PKR). Float money loses paisa
 *  far below 1e12; the company's whole GL is single-digit millions. System
 *  postings (opening balances, year-end close) are exempt in the posting
 *  engine, not here. */
export const MAX_VOUCHER_AMOUNT = 100_000_000;

export const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Parse a money amount from an untrusted payload.
 * - Accepts numbers and numeric strings ("12.34").
 * - Rejects booleans, arrays, objects, null/undefined, NaN/Infinity
 *   (Number(true) === 1 and Number([5]) === 5 used to post as PKR 1 / 5).
 * - Rejects sub-cent precision explicitly instead of silently rounding
 *   (10.005 -> 10.01, and Dr 10.001 vs Cr 10.004 "balanced" at 10.00).
 * Returns { amount } (cent-exact) or { error }.
 */
export function parseMoneyAmount(
  value: unknown,
  label = "Amount"
): { amount: number } | { error: string } {
  if (typeof value === "boolean" || Array.isArray(value) || (value !== null && typeof value === "object")) {
    return { error: `${label} must be a number.` };
  }
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
    return { error: `${label} is required.` };
  }
  const n = typeof value === "number" ? value : Number(String(value).trim().replace(/,/g, ""));
  if (!Number.isFinite(n)) return { error: `${label} must be a valid number.` };
  if (n <= 0) return { error: `${label} must be greater than zero.` };
  const cents = n * 100;
  if (Math.abs(cents - Math.round(cents)) > 1e-6) {
    return { error: `${label} must be exact to the paisa (two decimal places); sub-cent amounts are not rounded.` };
  }
  const amount = Math.round(cents) / 100;
  if (amount > MAX_VOUCHER_AMOUNT) {
    return {
      error: `${label} of PKR ${amount.toLocaleString()} exceeds the maximum single-voucher amount of PKR ${MAX_VOUCHER_AMOUNT.toLocaleString()}. Split the voucher or ask an administrator to review it.`,
    };
  }
  return { amount };
}

/** Like parseMoneyAmount but allows zero (journal line sides). */
export function parseMoneySide(value: unknown, label = "Amount"): { amount: number } | { error: string } {
  if (value === null || value === undefined || value === "") return { amount: 0 };
  if (typeof value === "boolean" || Array.isArray(value) || (value !== null && typeof value === "object")) {
    return { error: `${label} must be a number.` };
  }
  const n = typeof value === "number" ? value : Number(String(value).trim().replace(/,/g, ""));
  if (!Number.isFinite(n)) return { error: `${label} must be a valid number.` };
  if (n < 0) return { error: `${label} cannot be negative.` };
  if (n === 0) return { amount: 0 };
  return parseMoneyAmount(n, label);
}

/**
 * Parse + policy-check a general-voucher date ("YYYY-MM-DD", PKT day).
 * Policy (QA D10): no future-dated vouchers, and backdating is limited to
 * the last 92 days (covers month-end corrections for the prior quarter);
 * the fiscal period covering the date must additionally be open — that is
 * enforced by AccountsPostingService.post. Returns the PKT-midnight instant.
 */
export const MAX_BACKDATE_DAYS = 92;

export function parseVoucherDate(
  value: unknown,
  now: Date = new Date()
): { date: Date } | { error: string } {
  const text = String(value ?? "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return { error: "Invalid voucher date. Use YYYY-MM-DD." };
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  if (!isValidCalendarDay(year, month, day)) {
    return { error: `Invalid voucher date '${text}': that calendar day does not exist.` };
  }
  const date = pktStartOfDay(year, month, day);
  const today = pktTodayStart(now);
  if (date.getTime() > today.getTime()) {
    return { error: "Voucher date cannot be in the future." };
  }
  if (today.getTime() - date.getTime() > MAX_BACKDATE_DAYS * 86_400_000) {
    return {
      error: `Voucher date is more than ${MAX_BACKDATE_DAYS} days in the past. Post it in the current open period with a note, or ask an administrator to reopen the old period.`,
    };
  }
  return { date };
}

/** Strict statement/report date ("YYYY-MM-DD" PKT day) or null. */
export function parsePktDay(value: unknown): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? "").trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  return isValidCalendarDay(year, month, day) ? { year, month, day } : null;
}

/**
 * Minimal RFC-4180 CSV parser: quoted fields may contain commas, quotes
 * ("" escape) and newlines. The old naive split(",") shifted every column
 * after a quoted comma in a bank-statement description.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows.map((r) => r.map((c) => c.trim()));
}

/** Parse a bank-statement date in common formats, strictly (no rollover).
 *  Returns the PKT-midnight instant or null. */
export function parseStatementDate(value: string): Date | null {
  const text = String(value || "").trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
    return isValidCalendarDay(y, mo, d) ? pktStartOfDay(y, mo, d) : null;
  }
  m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(text); // DD/MM/YYYY (Pakistan bank format)
  if (m) {
    const [d, mo, y] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
    return isValidCalendarDay(y, mo, d) ? pktStartOfDay(y, mo, d) : null;
  }
  m = /^(\d{1,2})[ -]([A-Za-z]{3,9})[ -](\d{4})$/.exec(text); // 14 Dec 2026 / 14-December-2026
  if (m) {
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const mo = months.indexOf(m[2].slice(0, 3).toLowerCase());
    const [d, y] = [Number(m[1]), Number(m[3])];
    return mo >= 0 && isValidCalendarDay(y, mo, d) ? pktStartOfDay(y, mo, d) : null;
  }
  return null;
}

export interface AgingBuckets {
  current: number;
  days31To60: number;
  days61To90: number;
  days90Plus: number;
}

export const ZERO_AGING: AgingBuckets = { current: 0, days31To60: 0, days61To90: 0, days90Plus: 0 };

function bucketFor(ageDays: number, bounds: [number, number, number]): keyof AgingBuckets {
  if (ageDays <= bounds[0]) return "current";
  if (ageDays <= bounds[1]) return "days31To60";
  if (ageDays <= bounds[2]) return "days61To90";
  return "days90Plus";
}

/**
 * FIFO ageing: payments/credits settle the OLDEST charges first; only the
 * unsettled remainder of each charge is aged, by its due date when present
 * (else posting date). The old proportional scaling spread a part-payment
 * across every bucket, so a fully-settled 100-day invoice still showed
 * 90+ ageing (QA accounts-gl D6).
 *
 * charges: amounts owed (positive), oldest first is NOT assumed — sorted here.
 * paymentsTotal: total settled against these charges.
 * Returns buckets summing to max(0, totalCharges - paymentsTotal) (cent-exact).
 */
export function fifoAging(
  charges: { amount: number; date: Date; dueDate?: Date | null }[],
  paymentsTotal: number,
  asOf: Date,
  bounds: [number, number, number] = [30, 60, 90]
): AgingBuckets {
  const sorted = [...charges]
    .filter((c) => c.amount > 0 && c.date.getTime() <= asOf.getTime())
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  let remainingPayments = Math.max(0, round2(paymentsTotal));
  const aging: AgingBuckets = { ...ZERO_AGING };
  for (const charge of sorted) {
    const amount = round2(charge.amount);
    const settled = Math.min(amount, remainingPayments);
    remainingPayments = round2(remainingPayments - settled);
    const outstanding = round2(amount - settled);
    if (outstanding <= 0) continue;
    const ageFrom = charge.dueDate && !Number.isNaN(charge.dueDate.getTime()) ? charge.dueDate : charge.date;
    const ageDays = Math.max(0, Math.floor((asOf.getTime() - ageFrom.getTime()) / 86_400_000));
    aging[bucketFor(ageDays, bounds)] = round2(aging[bucketFor(ageDays, bounds)] + outstanding);
  }
  return aging;
}

/** PKT year of an instant (voucher series are PKT-year based). */
export function pktYearOf(date: Date): number {
  return pktParts(date).year;
}
