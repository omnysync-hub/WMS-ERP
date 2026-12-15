/**
 * Date-only helpers for the custom DD/MM/YYYY date picker.
 *
 * The ERP stores/submits dates as ISO `YYYY-MM-DD` strings (date-only, no
 * timezone). The native <input type="date"> renders that value in the
 * browser's locale order (MM/DD/YYYY on en-US), which misleads Pakistan
 * users. These helpers convert between the ISO value and the fixed
 * DD/MM/YYYY display/entry format without ever swapping day and month.
 */

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DISPLAY_RE = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/;

export function daysInMonth(year: number, month1to12: number): number {
  return new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
}

export function isRealDate(year: number, month1to12: number, day: number): boolean {
  return (
    Number.isInteger(year) &&
    month1to12 >= 1 &&
    month1to12 <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month1to12)
  );
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}

export function toIso(year: number, month1to12: number, day: number): string {
  return `${pad(year, 4)}-${pad(month1to12)}-${pad(day)}`;
}

/** Parse a strict ISO date-only string. Returns null for anything else. */
export function parseIso(value: string | null | undefined): { year: number; month: number; day: number } | null {
  if (!value) return null;
  const m = ISO_RE.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  return isRealDate(year, month, day) ? { year, month, day } : null;
}

export function isValidIso(value: string | null | undefined): boolean {
  return parseIso(value) !== null;
}

/** ISO `YYYY-MM-DD` -> display `DD/MM/YYYY`. Empty/invalid -> "". */
export function isoToDisplay(value: string | null | undefined): string {
  const p = parseIso(value);
  if (!p) return "";
  return `${pad(p.day)}/${pad(p.month)}/${pad(p.year, 4)}`;
}

/**
 * Parse typed DD/MM/YYYY entry (also accepts `-` or `.` separators and
 * single-digit day/month). Day always comes first — never reinterpreted
 * as MM/DD. Returns the ISO string, or null when the text is not a real
 * calendar date (e.g. 31/02/2026).
 */
export function parseDisplayToIso(text: string): string | null {
  const m = DISPLAY_RE.exec(text.trim());
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  if (!isRealDate(year, month, day)) return null;
  return toIso(year, month, day);
}

/**
 * Mask raw typed digits into DD/MM/YYYY as the user types:
 * "05122026" -> "05/12/2026", "0512" -> "05/12".
 */
export function maskDateDigits(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 8);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
}

/** True when iso is within [min, max] (either bound optional, ISO strings compare lexicographically). */
export function isoInRange(iso: string, min?: string, max?: string): boolean {
  if (min && isValidIso(min) && iso < min) return false;
  if (max && isValidIso(max) && iso > max) return false;
  return true;
}
