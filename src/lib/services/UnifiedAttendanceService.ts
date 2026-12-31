import { prisma } from "@/lib/prisma";
import { pktDateString, pktEndOfDay, pktParts, pktStartOfDay } from "@/lib/pktTime";

/**
 * UnifiedAttendanceService — read-only merge layer over the two attendance
 * sources of truth:
 *
 *   - AttendanceLog  — mobile app punches (face + GPS geofence). Punch type is
 *                      encoded in the notes prefix: "[CHECK_OUT]" means a
 *                      check-out, anything else is a check-in. This mirrors
 *                      exactly how the HR attendance sheet has always read
 *                      them.
 *   - DevicePunch    — biometric terminal punches (ZKBio / Zlink). Per the
 *                      2026-11-16 decision these stay in their OWN table and
 *                      are never copied into AttendanceLog; this service is
 *                      the layer that makes them visible alongside app
 *                      punches. Only punches whose emp_code HR has mapped
 *                      (employeeId resolved) can be merged — unmapped punches
 *                      (employeeId = null) are excluded here and remain
 *                      reviewable via /api/integrations/zkbio/punches.
 *
 * Merge semantics (documented choices where the raw data is ambiguous):
 *
 *   - De-duplication: an app punch and a machine punch for the same employee
 *     and the same type (CHECK_IN↔CHECK_IN, CHECK_OUT↔CHECK_OUT) within
 *     ±5 minutes are the same physical punch reported twice, and count ONCE.
 *     The machine punch is the surviving record (the fixed terminal is the
 *     source of record), the canonical timestamp is the EARLIER of the two,
 *     and `sources` records both provenances. "OTHER" device punches (break /
 *     overtime states) never de-duplicate and never count as in/out.
 *   - Flagged app logs are NEVER de-duplicated away: a punch HR must review
 *     stays visible as its own entry, even if a machine punch matches it.
 *   - Days are grouped by server-local calendar date, matching the local-day
 *     boundaries the attendance sheet already uses.
 */

export type UnifiedPunchType = "CHECK_IN" | "CHECK_OUT" | "OTHER";
export type UnifiedPunchSource = "app" | "machine" | "manual";

export const DEDUPE_WINDOW_MS = 5 * 60 * 1000;

/**
 * Site label shown for biometric-machine punches. The terminal reports its
 * serial number as `terminalAlias` (e.g. "NYU7262300552"), which used to
 * render raw in site/location columns — Muhammad, 2026-12-10: write it as
 * "Machine", not the serial. Stored DevicePunch data is untouched; the
 * serial remains available on device-diagnostic surfaces (HRM Device
 * Punches tab). Every site-label derivation goes through punchSiteLabel so
 * no consumer can leak the serial into a location column again.
 */
export const MACHINE_SITE_LABEL = "Machine";

/** Display site for a unified punch: the geofence zone for app punches,
 *  "Machine" for biometric-terminal punches, "Manual (HR)" for HR-entered
 *  punches, null when an app punch has no zone. */
export function punchSiteLabel(
  p: Pick<UnifiedPunch, "source" | "geofenceZoneName">
): string | null {
  if (p.geofenceZoneName) return p.geofenceZoneName;
  if (p.source === "machine") return MACHINE_SITE_LABEL;
  if (p.source === "manual") return "Manual (HR)";
  return null;
}

export interface UnifiedPunch {
  /** Id of the surviving source row (the machine punch when de-duplicated). */
  id: string;
  employeeId: string;
  timestamp: Date;
  type: UnifiedPunchType;
  /** Primary source of the surviving record. */
  source: UnifiedPunchSource;
  /** Every source that reported this punch (provenance). */
  sources: UnifiedPunchSource[];
  /** True when an app punch and a machine punch were merged into this one. */
  deduped: boolean;
  attendanceLogId: string | null;
  devicePunchId: string | null;
  // App-punch detail (null for pure machine punches)
  notes: string | null;
  flaggedForReview: boolean;
  flagReason: string | null;
  withinGeofence: boolean | null;
  geofenceZoneName: string | null;
  geofenceZoneAddress: string | null;
  /** App-punch GPS as recorded (null for pure machine/manual punches). */
  lat: number | null;
  lng: number | null;
  /** Who entered a manual punch (audit); null otherwise. */
  createdBy: string | null;
  faceMatchScore: number | null;
  livenessScore: number | null;
  // Machine-punch detail (null for pure app punches)
  verifyType: string | null;
  terminalAlias: string | null;
  terminalSn: string | null;
  /** Device emp_code the punch arrived under (second codes included). */
  empCode: string | null;
  punchStateText: string | null;
}

export interface UnifiedAttendanceDay {
  employeeId: string;
  /** Server-local calendar date, YYYY-MM-DD. */
  date: string;
  present: boolean;
  firstCheckIn: UnifiedPunch | null;
  lastCheckOut: UnifiedPunch | null;
  punches: UnifiedPunch[];
  /** Sources that reported at least one punch that day. */
  sources: UnifiedPunchSource[];
}

/** One employee's presence for the current Pakistan day (assign surfaces). */
export interface TodayPresence {
  employeeId: string;
  /** Punched in today (either source) and not checked out afterwards. */
  present: boolean;
  /** The day's latest punch is a typed check-out. */
  checkedOut: boolean;
  /** Check-in punch for display: the typed CHECK_IN, else the day's first
   *  punch (machine punches carry no in/out type — see groupIntoDays). */
  firstCheckIn: UnifiedPunch | null;
  lastCheckOut: UnifiedPunch | null;
  lastPunch: UnifiedPunch | null;
  /** Every source that reported a punch today. */
  sources: UnifiedPunchSource[];
  punchCount: number;
}

/** Minimal structural shape of an AttendanceLog row this service needs. */
export interface AppPunchInput {
  id: string;
  employeeId: string;
  timestamp: Date;
  notes?: string | null;
  flaggedForReview?: boolean;
  flagReason?: string | null;
  withinGeofence?: boolean | null;
  faceMatchScore?: number | null;
  livenessScore?: number | null;
  lat?: number | null;
  lng?: number | null;
  createdBy?: string | null;
  geofenceZone?: { name: string; address?: string | null } | null;
  /** AttendanceLog.source: "app" | "manual" (HR-entered). */
  source?: string | null;
  /** AttendanceLog.result: "pass" | "flagged" | "superseded" | ... */
  result?: string | null;
  flagResolvedAt?: Date | string | null;
}

/** Minimal structural shape of a DevicePunch row this service needs. */
export interface DevicePunchInput {
  id: string;
  employeeId: string | null;
  punchTime: Date;
  punchType: string;
  verifyType?: string | null;
  terminalAlias?: string | null;
  terminalSn?: string | null;
  empCode?: string | null;
  punchStateText?: string | null;
}

function appPunchType(notes: string | null | undefined): UnifiedPunchType {
  return notes?.includes("[CHECK_OUT]") ? "CHECK_OUT" : "CHECK_IN";
}

function devicePunchType(raw: string): UnifiedPunchType {
  const t = (raw || "").trim().toUpperCase();
  if (t === "CHECK_IN" || t === "CHECK_OUT") return t;
  return "OTHER";
}

function localDateKey(d: Date): string {
  // Punches are grouped by Pakistan calendar day — the server's local day
  // would split one PKT workday across two groups around midnight.
  return pktDateString(d);
}

export class UnifiedAttendanceService {
  /**
   * Pure merge of already-fetched rows. Returns punches sorted ascending by
   * timestamp. Exported separately so callers that already hold one side of
   * the data (e.g. the payroll route's included attendanceLogs) can merge
   * without re-querying.
   */
  static mergePunches(
    appLogs: AppPunchInput[],
    devicePunches: DevicePunchInput[]
  ): UnifiedPunch[] {
    const machine: UnifiedPunch[] = [];
    for (const p of devicePunches) {
      if (!p.employeeId) continue; // unmapped — cannot attribute to an employee
      machine.push({
        id: p.id,
        employeeId: p.employeeId,
        timestamp: p.punchTime,
        type: devicePunchType(p.punchType),
        source: "machine",
        sources: ["machine"],
        deduped: false,
        attendanceLogId: null,
        devicePunchId: p.id,
        notes: null,
        flaggedForReview: false,
        flagReason: null,
        withinGeofence: null,
        geofenceZoneName: null,
        geofenceZoneAddress: null,
        lat: null,
        lng: null,
        createdBy: null,
        faceMatchScore: null,
        livenessScore: null,
        verifyType: p.verifyType ?? null,
        terminalAlias: p.terminalAlias ?? null,
        terminalSn: p.terminalSn ?? null,
        empCode: p.empCode ?? null,
        punchStateText: p.punchStateText ?? null,
      });
    }

    // Superseded (corrected-away) punches never count; flagged punches
    // count only after HR resolves the flag (deep audit 2026-12-16).
    const countableLogs = appLogs.filter(
      (l) => l.result !== "superseded" && !(l.result === "flagged" && !l.flagResolvedAt)
    );
    const app: UnifiedPunch[] = countableLogs.map((l) => ({
      id: l.id,
      employeeId: l.employeeId,
      timestamp: l.timestamp,
      type: appPunchType(l.notes),
      // HR-entered manual punches keep their own provenance so screens can
      // badge them; they count for presence/register/payroll like app ones.
      source: (l.source === "manual" ? "manual" : "app") as UnifiedPunchSource,
      sources: [(l.source === "manual" ? "manual" : "app") as UnifiedPunchSource],
      deduped: false,
      attendanceLogId: l.id,
      devicePunchId: null,
      notes: l.notes ?? null,
      flaggedForReview: Boolean(l.flaggedForReview),
      flagReason: l.flagReason ?? null,
      withinGeofence: l.withinGeofence ?? null,
      geofenceZoneName: l.geofenceZone?.name ?? null,
      geofenceZoneAddress: l.geofenceZone?.address ?? null,
      // Manual rows store lat/lng 0 (no GPS) — surface as null so no
      // screen renders a fake pin in the Atlantic.
      lat: l.source === "manual" ? null : l.lat ?? null,
      lng: l.source === "manual" ? null : l.lng ?? null,
      createdBy: l.createdBy ?? null,
      faceMatchScore: l.faceMatchScore ?? null,
      livenessScore: l.livenessScore ?? null,
      verifyType: null,
      terminalAlias: null,
      terminalSn: null,
      empCode: null,
      punchStateText: null,
    }));

    // Greedy cross-source de-duplication: machine punches are the anchors.
    // Each machine punch absorbs at most one app punch (nearest in time).
    const matchedAppIds = new Set<string>();
    for (const m of machine) {
      if (m.type === "OTHER") continue;
      let best: UnifiedPunch | null = null;
      let bestDelta = Infinity;
      for (const a of app) {
        if (a.employeeId !== m.employeeId || a.type !== m.type) continue;
        if (a.flaggedForReview) continue; // flagged logs always stay visible
        if (matchedAppIds.has(a.id)) continue;
        const delta = Math.abs(a.timestamp.getTime() - m.timestamp.getTime());
        if (delta <= DEDUPE_WINDOW_MS && delta < bestDelta) {
          best = a;
          bestDelta = delta;
        }
      }
      if (best) {
        matchedAppIds.add(best.id);
        m.deduped = true;
        m.attendanceLogId = best.attendanceLogId;
        m.sources = ["machine", "app"];
        m.notes = best.notes;
        // Keep the app side's location evidence on the surviving
        // machine record — the record view answers "kahaan lagi"
        // (which site/city) from exactly these fields.
        m.withinGeofence = best.withinGeofence;
        m.geofenceZoneName = best.geofenceZoneName;
        m.geofenceZoneAddress = best.geofenceZoneAddress;
        m.lat = best.lat;
        m.lng = best.lng;
        m.faceMatchScore = best.faceMatchScore;
        m.livenessScore = best.livenessScore;
        if (best.timestamp.getTime() < m.timestamp.getTime()) {
          m.timestamp = best.timestamp; // earlier of the pair wins
        }
      }
    }

    const merged = [
      ...machine,
      ...app.filter((a) => !matchedAppIds.has(a.id)),
    ];
    merged.sort((x, y) => x.timestamp.getTime() - y.timestamp.getTime());
    return merged;
  }

  /** Fetch both tables for a range and merge. Omit employeeIds for all staff. */
  static async getUnifiedPunches(opts: {
    employeeIds?: string[];
    start: Date;
    end: Date;
  }): Promise<UnifiedPunch[]> {
    const { employeeIds, start, end } = opts;
    const empFilter =
      employeeIds && employeeIds.length > 0
        ? { employeeId: { in: employeeIds } }
        : {};
    const [appLogs, devicePunches] = await Promise.all([
      prisma.attendanceLog.findMany({
        where: {
          ...empFilter,
          timestamp: { gte: start, lte: end },
          NOT: [
            { result: "superseded" },
            { result: "flagged", flagResolvedAt: null },
          ],
        },
        include: { geofenceZone: { select: { name: true, address: true } } },
        orderBy: { timestamp: "asc" },
      }),
      prisma.devicePunch.findMany({
        where: {
          employeeId: employeeIds && employeeIds.length > 0 ? { in: employeeIds } : { not: null },
          punchTime: { gte: start, lte: end },
        },
        orderBy: { punchTime: "asc" },
      }),
    ]);
    return UnifiedAttendanceService.mergePunches(appLogs, devicePunches);
  }

  /** Group merged punches into per-employee, per-Pakistan-day records. */
  static groupIntoDays(punches: UnifiedPunch[]): UnifiedAttendanceDay[] {
    const byKey = new Map<string, UnifiedPunch[]>();
    for (const p of punches) {
      const key = `${p.employeeId}|${localDateKey(p.timestamp)}`;
      const list = byKey.get(key);
      if (list) list.push(p);
      else byKey.set(key, [p]);
    }
    const days: UnifiedAttendanceDay[] = [];
    for (const [key, list] of byKey) {
      const [employeeId, date] = key.split("|");
      const sorted = [...list].sort(
        (a, b) => a.timestamp.getTime() - b.timestamp.getTime()
      );
      const sources: UnifiedPunchSource[] = [];
      for (const p of sorted) {
        for (const s of p.sources) {
          if (!sources.includes(s)) sources.push(s);
        }
      }
      days.push({
        employeeId,
        date,
        present: sorted.length > 0,
        // ZLink machine punches carry no in/out distinction (every stored
        // DevicePunch is punchType "OTHER" — the terminal is single-mode),
        // so a machine-only day has no typed CHECK_IN at all. For presence
        // purposes the day's FIRST recorded punch is the check-in: without
        // this fallback, machine-only staff never counted as present and
        // attendance-based auto food never generated for them (client
        // batch 2026-12-08, items 2 + 13).
        firstCheckIn:
          sorted.find((p) => p.type === "CHECK_IN") ?? sorted[0] ?? null,
        lastCheckOut:
          [...sorted].reverse().find((p) => p.type === "CHECK_OUT") ?? null,
        punches: sorted,
        sources,
      });
    }
    days.sort((a, b) =>
      a.employeeId === b.employeeId
        ? a.date.localeCompare(b.date)
        : a.employeeId.localeCompare(b.employeeId)
    );
    return days;
  }

  static async getUnifiedDays(opts: {
    employeeIds?: string[];
    start: Date;
    end: Date;
  }): Promise<UnifiedAttendanceDay[]> {
    const punches = await UnifiedAttendanceService.getUnifiedPunches(opts);
    return UnifiedAttendanceService.groupIntoDays(punches);
  }

  /**
   * Today-presence for the job-assign surfaces (client ask, 2026-12-09:
   * machine attendance must be usable when assigning jobs — the dispatcher
   * sees who is actually present before giving them work).
   *
   * Presence is INFORMATION for the assigner, never a gate: this helper
   * only reports it. An employee is `present` when they have at least one
   * punch today (Pakistan day) from EITHER source — biometric machine
   * (DevicePunch, via the HR device-code mapping) or the app
   * (AttendanceLog) — and have not checked out afterwards. Employees with
   * no punch today are simply absent from the returned map; unmapped
   * machine codes can never mark a specific employee present OR absent
   * (mergePunches already drops them).
   */
  static async getTodayPresence(
    employeeIds?: string[]
  ): Promise<Map<string, TodayPresence>> {
    const { year, month, day } = pktParts(new Date());
    const days = await UnifiedAttendanceService.getUnifiedDays({
      employeeIds,
      start: pktStartOfDay(year, month, day),
      end: pktEndOfDay(year, month, day),
    });
    const out = new Map<string, TodayPresence>();
    for (const d of days) {
      const lastPunch = d.punches.length ? d.punches[d.punches.length - 1] : null;
      const checkedOut = lastPunch?.type === "CHECK_OUT";
      out.set(d.employeeId, {
        employeeId: d.employeeId,
        present: d.present && !checkedOut,
        checkedOut,
        firstCheckIn: d.firstCheckIn,
        lastCheckOut: d.lastCheckOut,
        lastPunch,
        sources: d.sources,
        punchCount: d.punches.length,
      });
    }
    return out;
  }

  /**
   * Biometric sync freshness for assign-surface headers: when the ZLink
   * sync last delivered punches, and the newest punch it has delivered.
   * Nulls when no machine punch has ever been imported.
   */
  static async getMachineSyncStatus(): Promise<{
    lastIngestAt: Date | null;
    lastPunchAt: Date | null;
  }> {
    const last = await prisma.devicePunch.findFirst({
      orderBy: { importedAt: "desc" },
      select: { importedAt: true, punchTime: true },
    });
    return {
      lastIngestAt: last?.importedAt ?? null,
      lastPunchAt: last?.punchTime ?? null,
    };
  }

  /**
   * Shape a machine-involved unified punch as an AttendanceLog-like history
   * entry for API payloads that historically carried AttendanceLog rows
   * (GET /api/attendance, payroll). The notes keep the "[CHECK_IN]" /
   * "[CHECK_OUT]" prefix convention so existing consumers that parse punch
   * type from notes keep working; `source`/`sources` carry the provenance.
   */
  static toHistoryEntry(p: UnifiedPunch): Record<string, any> {
    const detail = [
      p.punchStateText || "Device punch",
      p.verifyType,
      // Site label, not the raw terminal serial (see MACHINE_SITE_LABEL).
      p.source === "machine" ? MACHINE_SITE_LABEL : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const notes =
      p.notes ??
      (p.type === "OTHER" ? `[DEVICE] ${detail}` : `[${p.type}] ${detail}`);
    return {
      id: p.id,
      employeeId: p.employeeId,
      timestamp: p.timestamp,
      type: p.type,
      source: p.source,
      sources: p.sources,
      deduped: p.deduped,
      attendanceLogId: p.attendanceLogId,
      devicePunchId: p.devicePunchId,
      notes,
      result: "pass",
      faceMatchScore: p.faceMatchScore,
      livenessScore: p.livenessScore,
      lat: p.lat,
      lng: p.lng,
      deviceId: null,
      geofenceZoneId: null,
      geofenceZone: p.geofenceZoneName
        ? { name: p.geofenceZoneName, address: p.geofenceZoneAddress }
        : null,
      withinGeofence: p.withinGeofence,
      flaggedForReview: false,
      flagReason: null,
      flagResolvedAt: null,
      flagResolvedBy: null,
      flagResolutionNotes: null,
      verifyType: p.verifyType,
      terminalAlias: p.terminalAlias,
      punchStateText: p.punchStateText,
    };
  }

  /**
   * Merge device punches into a list of raw AttendanceLog rows (as returned
   * by Prisma) for history-style payloads: app rows pass through untouched
   * (plus a `source: "app"` marker), app rows that de-duplicated into a
   * machine punch are replaced by the merged entry, and machine punches are
   * appended as history entries. Result is sorted newest first.
   */
  static mergeIntoHistoryLogs<T extends AppPunchInput>(
    appLogs: T[],
    devicePunches: DevicePunchInput[],
    // The person's own phone: a punch waiting for office review must still
    // show, or the app says "Off Duty" and never offers Check Out.
    opts: { includePendingReview?: boolean } = {}
  ): any[] {
    appLogs = appLogs.filter(
      (l) => l.result !== "superseded" &&
        (opts.includePendingReview || !(l.result === "flagged" && !l.flagResolvedAt))
    );
    if (devicePunches.length === 0) {
      return appLogs.map((l) => ({
        ...l,
        source: (l.source === "manual" ? "manual" : "app") as UnifiedPunchSource,
      }));
    }
    const unified = UnifiedAttendanceService.mergePunches(appLogs, devicePunches);
    const dedupedAppIds = new Set(
      unified
        .filter((p) => p.deduped && p.attendanceLogId)
        .map((p) => p.attendanceLogId as string)
    );
    const out: any[] = [];
    for (const l of appLogs) {
      if (!dedupedAppIds.has(l.id)) {
        out.push({
          ...l,
          source: (l.source === "manual" ? "manual" : "app") as UnifiedPunchSource,
        });
      }
    }
    for (const p of unified) {
      if (p.devicePunchId) out.push(UnifiedAttendanceService.toHistoryEntry(p));
    }
    out.sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
    return out;
  }
}
