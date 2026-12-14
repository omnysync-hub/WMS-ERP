/**
 * Sanity validation for job money / quantity inputs (Jobs QA 2026-12-14).
 *
 * The create path accepted a negative unitRate (finalize would have posted
 * negative revenue) and unbounded qty x rate, while add_service already
 * rejected negative rates. These caps are deliberately far above any real
 * HVAC job line (the largest tariff lines are a few hundred feet of pipe;
 * expense claims already cap at PKR 1,000,000) — they exist to stop
 * fat-finger / hostile values reaching revenue, GL and stock, not to
 * constrain legitimate work. Shared by create, add_service, completion,
 * usage saves, rate changes, FOC payments and custom invoices so every
 * door into JobItem / settlement money applies the same rule.
 */
export const MAX_JOB_QUANTITY = 100_000;
export const MAX_JOB_UNIT_RATE = 10_000_000; // PKR per unit
export const MAX_JOB_LINE_TOTAL = 100_000_000; // PKR per line (qty x rate)
export const MAX_JOB_PAYMENT = 100_000_000; // PKR collected / paid on one job action
export const MAX_JOB_ITEMS = 200;
export const MAX_JOB_REMARKS_LENGTH = 5_000;
export const MAX_MANUAL_JOB_NUMBER_LENGTH = 64;
export const MAX_JOB_TEXT_LENGTH = 500; // descriptions, job type, reasons

/** Error message when a billable line's qty/rate are not sane, else null. */
export function jobLineError(
  quantity: unknown,
  unitRate: unknown,
  label = "job item"
): string | null {
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty <= 0) {
    return `Qty is required and must be greater than zero for ${label}.`;
  }
  if (qty > MAX_JOB_QUANTITY) {
    return `Qty for ${label} exceeds the maximum of ${MAX_JOB_QUANTITY.toLocaleString()}. Check the quantity and retry.`;
  }
  // An omitted rate means a zero-rated (free / to-be-priced) line, as before;
  // a present rate must be a finite, non-negative, sane number.
  if (unitRate !== undefined && unitRate !== null && unitRate !== "") {
    const rate = Number(unitRate);
    if (!Number.isFinite(rate) || rate < 0) {
      return `Unit rate must be a non-negative number for ${label}.`;
    }
    if (rate > MAX_JOB_UNIT_RATE) {
      return `Unit rate for ${label} exceeds the maximum of PKR ${MAX_JOB_UNIT_RATE.toLocaleString()}. Check the rate and retry.`;
    }
    if (qty * rate > MAX_JOB_LINE_TOTAL) {
      return `Line total for ${label} exceeds the maximum of PKR ${MAX_JOB_LINE_TOTAL.toLocaleString()}. Check the quantity and rate and retry.`;
    }
  }
  return null;
}

/** Error message when a standalone quantity (usage / stock movement) is not sane. */
export function jobQuantityError(
  quantity: unknown,
  label: string,
  opts?: { allowZero?: boolean }
): string | null {
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty < 0 || (!opts?.allowZero && qty === 0)) {
    return opts?.allowZero
      ? `${label} must be a valid non-negative number.`
      : `${label} must be greater than zero.`;
  }
  if (qty > MAX_JOB_QUANTITY) {
    return `${label} exceeds the maximum of ${MAX_JOB_QUANTITY.toLocaleString()}. Check the quantity and retry.`;
  }
  return null;
}

/** Error message when a job money amount (collection / payment) is not sane. */
export function jobPaymentError(amount: unknown, label = "Payment amount"): string | null {
  const value = Number(amount);
  if (!Number.isFinite(value) || value < 0) {
    return `${label} must be a valid non-negative number.`;
  }
  if (value > MAX_JOB_PAYMENT) {
    return `${label} exceeds the maximum of PKR ${MAX_JOB_PAYMENT.toLocaleString()}. Check the amount and retry.`;
  }
  return null;
}

/** True for an http(s) URL — an externally hosted proof photo is never accepted. */
export function isExternalPhotoUrl(value: unknown): boolean {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim());
}
