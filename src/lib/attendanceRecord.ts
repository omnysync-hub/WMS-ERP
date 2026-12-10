import { pktDateString } from "@/lib/pktTime";
import { MACHINE_SITE_LABEL } from "@/lib/services/UnifiedAttendanceService";
import {
  computeAttendanceSnapshot,
  weekdayOfDateStr,
  type AttendanceSnapshot,
  type PayrollPeriod,
} from "@/lib/payrollAttendance";

/**
 * Per-employee day-by-day attendance record (client ask 2026-12-10
 * evening: "Main record kahaan dekh sakta — konse din absent, aur konse
 * din iski kahaan attendance lagi? Means if we see for sites work,
 * working on other cities.").
 *
 * Pure assembly only: the API route fetches unified punches / leaves /
 * holidays and this module turns them into one row per calendar day of
 * the month. Day classification is EXACTLY the payroll/register rule
 * (src/lib/payrollAttendance.ts, incl. the 236f235 join-date window
 * logic): Present (any punch) → Approved Leave → Company Holiday →
 * Weekly Off → Absent, counted window capped at today, present days
 * never windowed away by a record-creation join date. The summary is
 * literally computeAttendanceSnapshot over the same inputs, so the
 * record, the Monthly Register and the salary slip always agree.
 */

export type RecordPunchSource = "app" | "machine" | "manual";
export type RecordPunchType = "CHECK_IN" | "CHECK_OUT" | "OTHER";

export interface RecordPunch {
  id: string;
  timestamp: Date;
  type: RecordPunchType;
  source: RecordPunchSource;
  /** Every source that reported this punch (dedupe provenance). */
  sources: RecordPunchSource[];
  // Location evidence, as stored — never reverse-geocoded.
  geofenceZoneName?: string | null;
  geofenceZoneAddress?: string | null;
  lat?: number | null;
  lng?: number | null;
  withinGeofence?: boolean | null;
  // Machine detail.
  terminalAlias?: string | null;
  terminalSn?: string | null;
  empCode?: string | null;
  verifyType?: string | null;
  punchStateText?: string | null;
  // Manual / app detail.
  notes?: string | null;
  createdBy?: string | null;
  flaggedForReview?: boolean;
  flagReason?: string | null;
}

export interface PunchLocation {
  /** Human label: site name, terminal, coordinates, or manual marker. */
  label: string;
  /** Secondary line (zone address, terminal serial, manual reason...). */
  detail: string | null;
  /** Google Maps pin when real coordinates exist, else null. */
  mapsUrl: string | null;
}

function manualReason(notes: string | null | undefined): string | null {
  if (!notes) return null;
  const cleaned = notes
    .replace(/\[CHECK_OUT\]/g, "")
    .replace(/\[CHECK_IN\]/g, "")
    .replace(/\[MANUAL\]/g, "")
    .trim();
  return cleaned || null;
}

function hasCoords(p: RecordPunch): boolean {
  return (
    typeof p.lat === "number" &&
    typeof p.lng === "number" &&
    (p.lat !== 0 || p.lng !== 0)
  );
}

/**
 * Where a punch was marked, from stored data only — no external
 * reverse-geocoding. Priority: manual marker → geofence site name
 * (the "which site / city" answer for site work) → machine terminal →
 * raw coordinates. Coordinates always ride along as a Maps link when
 * the app recorded them, even when a site name exists.
 */
export function punchLocation(p: RecordPunch): PunchLocation {
  const mapsUrl = hasCoords(p)
    ? `https://www.google.com/maps?q=${p.lat},${p.lng}`
    : null;

  if (p.source === "manual") {
    const reason = manualReason(p.notes);
    return {
      label: "Manual entry (HR)",
      detail: [reason, p.createdBy ? `entered by ${p.createdBy}` : null]
        .filter(Boolean)
        .join(" · ") || null,
      mapsUrl: null,
    };
  }

  if (p.geofenceZoneName) {
    return {
      label: p.geofenceZoneName,
      detail:
        p.geofenceZoneAddress ||
        (p.withinGeofence === false ? "punched outside the site boundary" : null),
      mapsUrl,
    };
  }

  if (p.sources.includes("machine")) {
    // "Machine", never the raw terminal serial (terminalAlias/terminalSn
    // both carry it) — Muhammad, 2026-12-10. Serial stays in stored data
    // and on the Device Punches diagnostic tab.
    return {
      label: MACHINE_SITE_LABEL,
      detail:
        [p.empCode ? `code ${p.empCode}` : null, p.verifyType]
          .filter(Boolean)
          .join(" · ") || null,
      mapsUrl,
    };
  }

  if (hasCoords(p)) {
    return {
      label: `${(p.lat as number).toFixed(5)}, ${(p.lng as number).toFixed(5)}`,
      detail:
        p.withinGeofence === false
          ? "GPS punch — outside every assigned site"
          : "GPS punch — no site matched",
      mapsUrl,
    };
  }

  return { label: "Location not recorded", detail: null, mapsUrl: null };
}

export type DayStatus =
  | "present"
  | "absent"
  | "leave"
  | "weekly_off"
  | "holiday"
  | "not_joined"
  | "upcoming";

export interface AttendanceRecordDay {
  /** YYYY-MM-DD (PKT) */
  date: string;
  dayOfMonth: number;
  /** 0=Sunday */
  weekday: number;
  status: DayStatus;
  /** Holiday name when status is holiday. */
  holidayName: string | null;
  punchCount: number;
  firstIn: Date | null;
  lastOut: Date | null;
  sources: RecordPunchSource[];
  punches: RecordPunch[];
}

export interface AttendanceRecordSummary extends AttendanceSnapshot {
  /** Register definition: present + leave + holiday + weekly off. */
  paidDays: number;
}

function dateStrPlusDays(base: string, days: number): string {
  const [y, m, d] = base.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(
    dt.getUTCDate()
  ).padStart(2, "0")}`;
}

/**
 * Assemble one employee's month. `punches` must already be bounded to
 * the period (the API fetches [period.start, period.end]); stray
 * out-of-period punches are ignored for both days and summary so the
 * two can never diverge.
 */
export function buildAttendanceRecord(input: {
  period: PayrollPeriod;
  today?: Date;
  joinDate?: Date | null;
  punches: RecordPunch[];
  leaveRanges: Array<{ startDate: Date; endDate: Date }>;
  holidays: Array<{ date: Date; name?: string | null }>;
  weeklyOffDay?: number | null;
}): { summary: AttendanceRecordSummary; days: AttendanceRecordDay[] } {
  const { period } = input;
  const periodStartStr = pktDateString(period.start);
  const periodEndStr = pktDateString(period.end);
  const todayStr = pktDateString(input.today ?? new Date());
  const joinStr = input.joinDate ? pktDateString(input.joinDate) : null;

  const punches = input.punches
    .filter((p) => {
      const ds = pktDateString(p.timestamp);
      return ds >= periodStartStr && ds <= periodEndStr;
    })
    .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

  const snapshot = computeAttendanceSnapshot({
    period,
    today: input.today,
    joinDate: input.joinDate,
    punchTimestamps: punches.map((p) => p.timestamp),
    leaveRanges: input.leaveRanges,
    holidayDates: input.holidays.map((h) => h.date),
    weeklyOffDay: input.weeklyOffDay,
  });
  const summary: AttendanceRecordSummary = {
    ...snapshot,
    paidDays:
      snapshot.presentDays +
      snapshot.leaveDays +
      snapshot.holidayDays +
      snapshot.weeklyOffDays,
  };

  const punchesByDay = new Map<string, RecordPunch[]>();
  for (const p of punches) {
    const ds = pktDateString(p.timestamp);
    const list = punchesByDay.get(ds);
    if (list) list.push(p);
    else punchesByDay.set(ds, [p]);
  }
  const presentSet = new Set(punchesByDay.keys());

  // Same window rule as computeAttendanceSnapshot / the register.
  const notEmployedThisPeriod =
    joinStr !== null && joinStr > periodEndStr && presentSet.size === 0;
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
  const holidayNameByDate = new Map<string, string | null>();
  for (const h of input.holidays) {
    holidayNameByDate.set(pktDateString(h.date), h.name ?? null);
  }

  const days: AttendanceRecordDay[] = [];
  for (let d = 1; d <= period.daysInMonth; d++) {
    const ds = `${period.year}-${String(period.month + 1).padStart(2, "0")}-${String(
      d
    ).padStart(2, "0")}`;
    const dayPunches = punchesByDay.get(ds) || [];
    const sources: RecordPunchSource[] = [];
    for (const p of dayPunches) {
      for (const s of p.sources) if (!sources.includes(s)) sources.push(s);
    }
    const firstIn =
      dayPunches.find((p) => p.type === "CHECK_IN")?.timestamp ??
      dayPunches[0]?.timestamp ??
      null;
    const lastOut =
      [...dayPunches].reverse().find((p) => p.type === "CHECK_OUT")
        ?.timestamp ??
      (dayPunches.length > 1
        ? dayPunches[dayPunches.length - 1].timestamp
        : null);

    let status: DayStatus;
    if (dayPunches.length > 0) status = "present";
    else if (notEmployedThisPeriod || ds < windowStartStr)
      status = "not_joined";
    else if (ds > windowEndStr) status = "upcoming";
    else if (leaveSet.has(ds)) status = "leave";
    else if (holidayNameByDate.has(ds)) status = "holiday";
    else if (
      input.weeklyOffDay !== null &&
      input.weeklyOffDay !== undefined &&
      weekdayOfDateStr(ds) === input.weeklyOffDay
    )
      status = "weekly_off";
    else status = "absent";

    days.push({
      date: ds,
      dayOfMonth: d,
      weekday: weekdayOfDateStr(ds),
      status,
      holidayName:
        status === "holiday" ? holidayNameByDate.get(ds) ?? null : null,
      punchCount: dayPunches.length,
      firstIn,
      lastOut,
      sources,
      punches: dayPunches,
    });
  }

  return { summary, days };
}
