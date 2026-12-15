/**
 * Pure helpers for MonthField / TimeField / DateTimeField.
 *
 * Display formats are fixed regardless of browser locale (native
 * month/datetime-local/time inputs render by OS locale, same problem
 * DateField fixed for dates):
 *   month    -> "December 2026"   value "YYYY-MM"
 *   time     -> "9:00 AM"         value "HH:MM" (24h)
 *   datetime -> "15/12/2026, 9:00 AM"  value "YYYY-MM-DDTHH:MM" (PKT wall time)
 * Typed entry: month "MM/YYYY", time "H:MM AM/PM" (no meridiem = 24h),
 * datetime "DD/MM/YYYY H:MM AM/PM" (no meridiem = 24h).
 */

export const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const pad = (n: number) => String(n).padStart(2, "0");

function isRealDay(y: number, m: number, d: number): boolean {
  if (m < 0 || m > 11 || d < 1 || d > 31 || y < 1900 || y > 2100) return false;
  const date = new Date(Date.UTC(y, m, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m && date.getUTCDate() === d;
}

/* ---------------- Month: value "YYYY-MM" ---------------- */

export function monthToDisplay(value?: string | null): string {
  const match = /^(\d{4})-(\d{2})$/.exec(String(value || ""));
  if (!match) return "";
  const m = Number(match[2]) - 1;
  if (m < 0 || m > 11) return "";
  return `${MONTH_NAMES[m]} ${match[1]}`;
}

export function monthToEditText(value?: string | null): string {
  const match = /^(\d{4})-(\d{2})$/.exec(String(value || ""));
  if (!match) return "";
  return `${match[2]}/${match[1]}`;
}

export function maskMonthDigits(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 6);
  if (digits.length <= 2) return digits;
  return `${digits.slice(0, 2)}/${digits.slice(2)}`;
}

/** Parse typed "MM/YYYY" (or "December 2026" / "Dec 2026") to "YYYY-MM", else null. */
export function parseMonthText(raw: string): string | null {
  const text = String(raw || "").trim();
  const digits = /^(\d{1,2})\/(\d{4})$/.exec(text);
  if (digits) {
    const m = Number(digits[1]);
    const y = Number(digits[2]);
    if (m < 1 || m > 12 || y < 1900 || y > 2100) return null;
    return `${y}-${pad(m)}`;
  }
  const named = /^([A-Za-z]+)\s+(\d{4})$/.exec(text);
  if (named) {
    const idx = MONTH_NAMES.findIndex(
      (n) => n.toLowerCase() === named[1].toLowerCase() ||
        n.slice(0, 3).toLowerCase() === named[1].toLowerCase()
    );
    const y = Number(named[2]);
    if (idx < 0 || y < 1900 || y > 2100) return null;
    return `${y}-${pad(idx + 1)}`;
  }
  return null;
}

export function pktCurrentMonth(): string {
  const shifted = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}`;
}

/* ---------------- Time: value "HH:MM" (24h) ---------------- */

export function timeToDisplay(value?: string | null): string {
  const match = /^(\d{2}):(\d{2})/.exec(String(value || ""));
  if (!match) return "";
  const h = Number(match[1]);
  const min = Number(match[2]);
  if (h > 23 || min > 59) return "";
  const meridiem = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${pad(min)} ${meridiem}`;
}

/** Parse typed "9:00 AM" / "09:00" (24h) / "1730" to "HH:MM", else null. */
export function parseTimeText(raw: string): string | null {
  const text = String(raw || "").trim().toUpperCase();
  const match = /^(\d{1,2})(?::?(\d{2}))?\s*(AM|PM|A|P)?$/.exec(text);
  if (!match) return null;
  let h = Number(match[1]);
  const min = match[2] === undefined ? 0 : Number(match[2]);
  const meridiem = match[3];
  if (min > 59) return null;
  if (meridiem) {
    if (h < 1 || h > 12) return null;
    const pm = meridiem.startsWith("P");
    if (pm && h !== 12) h += 12;
    if (!pm && h === 12) h = 0;
  } else if (h > 23) {
    return null;
  }
  return `${pad(h)}:${pad(min)}`;
}

export function pktNowTime(): string {
  const shifted = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`;
}

/* ---------------- DateTime: value "YYYY-MM-DDTHH:MM" ---------------- */

export function dateTimeToDisplay(value?: string | null): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value || ""));
  if (!match) return "";
  const [, y, mo, d, hh, mm] = match;
  if (!isRealDay(Number(y), Number(mo) - 1, Number(d))) return "";
  const time = timeToDisplay(`${hh}:${mm}`);
  if (!time) return "";
  return `${d}/${mo}/${y}, ${time}`;
}

export function dateTimeToEditText(value?: string | null): string {
  const display = dateTimeToDisplay(value);
  return display.replace(", ", " ");
}

export function maskDateTimeDigits(raw: string): string {
  const meridiem = /[apAP]\s*$/.test(raw.trim())
    ? ` ${raw.trim().slice(-1).toUpperCase()}M`
    : "";
  const digits = raw.replace(/\D/g, "").slice(0, 12);
  let out = digits.slice(0, 2);
  if (digits.length > 2) out += `/${digits.slice(2, 4)}`;
  if (digits.length > 4) out += `/${digits.slice(4, 8)}`;
  if (digits.length > 8) out += ` ${digits.slice(8, 10)}`;
  if (digits.length > 10) out += `:${digits.slice(10, 12)}`;
  return out + (digits.length === 12 ? meridiem : "");
}

/** Parse typed "DD/MM/YYYY H:MM AM/PM" (meridiem optional = 24h) to value, else null. */
export function parseDateTimeText(raw: string): string | null {
  const text = String(raw || "").trim().replace(",", " ");
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2})(?::(\d{2}))?\s*(AM|PM|A|P)?$/i.exec(text);
  if (!match) return null;
  const d = Number(match[1]);
  const m = Number(match[2]) - 1;
  const y = Number(match[3]);
  if (!isRealDay(y, m, d)) return null;
  const time = parseTimeText(
    `${match[4]}:${match[5] ?? "00"}${match[6] ? ` ${match[6]}` : ""}`
  );
  if (!time) return null;
  return `${y}-${pad(m + 1)}-${pad(d)}T${time}`;
}

export function pktNowDateTime(): string {
  const shifted = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pktNowTime()}`;
}
