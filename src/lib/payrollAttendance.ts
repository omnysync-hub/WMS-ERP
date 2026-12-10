import { pktDateString, pktEndOfDay, pktParts, pktStartOfDay } from "@/lib/pktTime";

/**
 * Pure payroll period + attendance-snapshot logic (client complaints
 * 2026-12-10). No database access here: PayrollService fetches punches /
 * leaves / holidays and this module turns them into the counts frozen on
 * each Payslip, so the preview, the draft, the drawer and the printed
 * slip all show the SAME period-bounded numbers. (The old bug: preview
 * counted "latest 60 punches ever" from a merged payload while the draft
 * drawer read attendanceLogs off a response that never carried them, so
 * every generated draft showed "0 verified punches".)
 *
 * Day classification mirrors the Monthly Register exactly
 * (src/app/api/hrm/attendance-sheet/route.ts): a day counts once, by
 * priority Present (any punch) → Approved Leave → Company Holiday →
 * Weekly Off → Absent.
 *
 * Join-date rule (client screenshots 2026-12-10 evening: "0 present ·
 * 0 absent / 16 punches in month"; Abdullah Iqbal slip Present 0 /
 * Punches 78 with joining date Dec 9 for a November cycle): most
 * employee records were created 18 Nov–10 Dec while punching began
 * 2 Nov, so joinDate is usually a record-creation artefact, not a real
 * start date. Present days therefore come from real punches and are
 * NEVER windowed away by joinDate. The join date only limits
 * absent/leave/weekly-off counting, and only when it is believable:
 * it falls inside the period AND the employee has no punches in the
 * period before it (a genuine mid-period joiner). Otherwise the
 * counted window is the whole period. A join date after period end
 * with zero punches in the period means the person was not there at
 * all: every count is zero. The window end is capped at today so
 * future days of a running month never count as absent.
 */

export const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export interface PayrollPeriod {
  year: number;
  /** 0-based month */
  month: number;
  /** Display label, e.g. "November 2026" */
  label: string;
  /** 00:00:00.000 PKT on the 1st */
  start: Date;
  /** 23:59:59.999 PKT on the last day */
  end: Date;
  daysInMonth: number;
}

/** PKT bounds + label for a calendar month (month is 0-based). */
export function payrollPeriod(year: number, month: number): PayrollPeriod {
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return {
    year,
    month,
    label: `${MONTH_NAMES[month]} ${year}`,
    start: pktStartOfDay(year, month, 1),
    end: pktEndOfDay(year, month, daysInMonth),
    daysInMonth,
  };
}

/** Parse a legacy free-text period label like "November 2026". */
export function parsePeriodLabel(label: string): { year: number; month: number } | null {
  const m = /^\s*([A-Za-z]+)\s+(\d{4})\s*$/.exec(label || "");
  if (!m) return null;
  const month = MONTH_NAMES.findIndex(
    (name) => name.toLowerCase() === m[1].toLowerCase()
  );
  if (month < 0) return null;
  return { year: Number(m[2]), month };
}

export interface AttendanceSnapshot {
  punchCount: number;
  presentDays: number;
  absentDays: number;
  leaveDays: number;
  holidayDays: number;
  weeklyOffDays: number;
}

/** Weekday (0=Sunday) of a YYYY-MM-DD calendar date. */
export function weekdayOfDateStr(ds: string): number {
  const [y, m, d] = ds.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function dateStrPlusDays(base: string, days: number): string {
  const [y, m, d] = base.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(
    dt.getUTCDate()
  ).padStart(2, "0")}`;
}

/**
 * Freeze one employee's attendance for a payroll period.
 * punchTimestamps: merged app + machine (+ manual) punches already
 * bounded to [period.start, period.end] by the caller.
 * leaveRanges: Approved LeaveRequests overlapping the period (any bounds;
 * clipped here). holidayDates: CompanyHoliday dates in the period.
 */
export function computeAttendanceSnapshot(input: {
  period: PayrollPeriod;
  today?: Date;
  joinDate?: Date | null;
  punchTimestamps: Date[];
  leaveRanges: Array<{ startDate: Date; endDate: Date }>;
  holidayDates: Date[];
  /** Weekly-off weekday 0=Sunday..6=Saturday (Settings → Payroll); null = none. */
  weeklyOffDay?: number | null;
}): AttendanceSnapshot {
  const { period } = input;
  const periodStartStr = pktDateString(period.start);
  const periodEndStr = pktDateString(period.end);
  const todayStr = pktDateString(input.today ?? new Date());
  const joinStr = input.joinDate ? pktDateString(input.joinDate) : null;

  const presentSet = new Set<string>();
  for (const ts of input.punchTimestamps) {
    const ds = pktDateString(ts);
    if (ds >= periodStartStr && ds <= periodEndStr) presentSet.add(ds);
  }

  // Joined after the period ended and never punched in it: not employed
  // during this period at all — every count stays zero (leave included;
  // a leave range here would be a data error, not eligibility).
  if (joinStr && joinStr > periodEndStr && presentSet.size === 0) {
    return {
      punchCount: input.punchTimestamps.length,
      presentDays: 0,
      absentDays: 0,
      leaveDays: 0,
      holidayDays: 0,
      weeklyOffDays: 0,
    };
  }

  // The join date bounds absent/leave/weekly-off counting only when it
  // is believable: inside the period with no punches before it. Punches
  // predating the recorded join date prove it is a record-creation
  // artefact, so the whole period counts.
  const hasPunchBeforeJoin =
    joinStr !== null && [...presentSet].some((ds) => ds < joinStr);
  const windowStartStr =
    joinStr &&
    joinStr > periodStartStr &&
    joinStr <= periodEndStr &&
    !hasPunchBeforeJoin
      ? joinStr
      : periodStartStr;
  const windowEndStr = periodEndStr < todayStr ? periodEndStr : todayStr;

  const leaveSet = new Set<string>();
  for (const lr of input.leaveRanges) {
    const from =
      pktDateString(lr.startDate) < periodStartStr
        ? periodStartStr
        : pktDateString(lr.startDate);
    const to =
      pktDateString(lr.endDate) > periodEndStr
        ? periodEndStr
        : pktDateString(lr.endDate);
    for (let ds = from; ds <= to; ds = dateStrPlusDays(ds, 1)) {
      leaveSet.add(ds);
    }
  }

  const holidaySet = new Set(input.holidayDates.map((d) => pktDateString(d)));

  // Present days are real punched days in the period, full stop — never
  // reduced by the join-date window. The loop below only classifies the
  // remaining window days, so absent = windowDays − present-in-window
  // − leave − holiday − weeklyOff.
  const presentDays = presentSet.size;
  let leaveDays = 0;
  let holidayDays = 0;
  let weeklyOffDays = 0;
  let absentDays = 0;
  if (windowStartStr <= windowEndStr) {
    for (let ds = windowStartStr; ds <= windowEndStr; ds = dateStrPlusDays(ds, 1)) {
      if (presentSet.has(ds)) continue;
      else if (leaveSet.has(ds)) leaveDays++;
      else if (holidaySet.has(ds)) holidayDays++;
      else if (
        input.weeklyOffDay !== null &&
        input.weeklyOffDay !== undefined &&
        weekdayOfDateStr(ds) === input.weeklyOffDay
      )
        weeklyOffDays++;
      else absentDays++;
    }
  }

  return {
    punchCount: input.punchTimestamps.length,
    presentDays,
    absentDays,
    leaveDays,
    holidayDays,
    weeklyOffDays,
  };
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Fine deduction for one payslip: all active fines due by period end,
 * capped so net pay never goes below zero. The un-deducted remainder
 * stays active for the next cycle (split at disbursement, mirroring
 * advance recovery).
 */
export function capFineDeduction(input: {
  gross: number;
  advanceDeduction: number;
  taxDeduction: number;
  eobiDeduction: number;
  expenseAdjustment: number;
  finesTotal: number;
  absentDeduction?: number;
  leaveDeduction?: number;
  /** Settings cap: max fine deduction as % of gross; null = no cap. */
  fineCapPercent?: number | null;
}): number {
  const headroom =
    input.gross -
    (input.absentDeduction || 0) -
    (input.leaveDeduction || 0) -
    input.advanceDeduction -
    input.taxDeduction -
    input.eobiDeduction +
    input.expenseAdjustment;
  const percentCap =
    input.fineCapPercent === null || input.fineCapPercent === undefined
      ? Infinity
      : (input.gross * input.fineCapPercent) / 100;
  return r2(Math.max(0, Math.min(input.finesTotal, headroom, percentCap)));
}

export interface PayslipAmounts {
  grossSalary: number;
  advanceDeduction: number;
  fineDeduction: number;
  absentDeduction?: number;
  leaveDeduction?: number;
  taxDeduction: number;
  eobiDeduction: number;
  expenseAdjustment: number;
}

export function payslipNet(a: PayslipAmounts): number {
  return r2(
    a.grossSalary -
      (a.absentDeduction || 0) -
      (a.leaveDeduction || 0) -
      a.advanceDeduction -
      a.fineDeduction -
      a.taxDeduction -
      a.eobiDeduction +
      a.expenseAdjustment
  );
}

export function payslipDeductions(a: PayslipAmounts): number {
  return r2(
    (a.absentDeduction || 0) +
      (a.leaveDeduction || 0) +
      a.advanceDeduction +
      a.fineDeduction +
      a.taxDeduction +
      a.eobiDeduction
  );
}

/** Run totals are always derived from the lines, never stored blind. */
export function computeRunTotals(slips: PayslipAmounts[]): {
  totalGross: number;
  totalDeductions: number;
  totalNet: number;
} {
  return {
    totalGross: r2(slips.reduce((s, x) => s + x.grossSalary, 0)),
    totalDeductions: r2(slips.reduce((s, x) => s + payslipDeductions(x), 0)),
    totalNet: r2(slips.reduce((s, x) => s + payslipNet(x), 0)),
  };
}

/** Current PKT month, for picker defaults. */
export function currentPktMonth(now: Date = new Date()): { year: number; month: number } {
  const p = pktParts(now);
  return { year: p.year, month: p.month };
}
