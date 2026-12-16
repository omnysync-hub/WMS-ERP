export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/auth/erpActor";
import {
  UnifiedAttendanceService,
  punchSiteLabel,
  type UnifiedPunch,
  type UnifiedPunchSource,
} from "@/lib/services/UnifiedAttendanceService";

/** Attendance source views for the register / range report branches. */
type AttendanceSourceView = "combined" | "geofence" | "machine";

/**
 * Keep only punches reported by the requested source. A de-duplicated
 * punch carries BOTH provenances in `sources`, so it appears in each
 * source's own view (both systems did report that punch) and once in the
 * combined view. Filtering happens on the merged punch list, BEFORE
 * groupIntoDays, so each source view groups and classifies its own days
 * with the same rules as the combined view.
 */
function filterPunchesBySource(
  punches: UnifiedPunch[],
  view: AttendanceSourceView
): UnifiedPunch[] {
  if (view === "combined") return punches;
  const want: UnifiedPunchSource = view === "geofence" ? "app" : "machine";
  return punches.filter((p) => p.sources.includes(want));
}
import { pktDateString, pktEndOfDay, pktParts, pktStartOfDay } from "@/lib/pktTime";
import { AutoExpenseService } from "@/lib/services/AutoExpenseService";
import { getPayrollSettings } from "@/lib/payrollSettingsServer";
import { weekdayOfDateStr } from "@/lib/payrollAttendance";
import {
  branchAccessResponse,
  scopeForActor,
  withBranch,
  withEmployeeBranch,
} from "@/lib/payrollBranchScope";

/**
 * GET /api/hrm/attendance-sheet
 * Returns a comprehensive, daily attendance sheet for all employees/technicians,
 * showing exact check-in time, check-out time, hours logged, duty status
 * (Available & Ready, On Job, Checked Out, Absent), geofence verification, and flags.
 */
export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.attendance");
    if (gate.error) return gate.error;
    const scoped = await scopeForActor(req, gate.actor as never);
    if (scoped.error) return scoped.error;
    const scope = scoped.scope;

    const { searchParams } = new URL(req.url);
    const dateParam = searchParams.get("date"); // YYYY-MM-DD
    const department = searchParams.get("department") || undefined;
    const role = searchParams.get("role") || undefined;
    const search = searchParams.get("search")?.trim().toLowerCase() || "";
    // Source view (register + range branches only; the daily sheet below
    // always keeps the merged view). ?source=combined|geofence|machine —
    // geofence = mobile-app (GPS) punches, machine = biometric device
    // punches. Anything else falls back to the combined default, which is
    // byte-identical to the pre-source behaviour.
    const sourceParam = searchParams.get("source");
    const punchSource: AttendanceSourceView =
      sourceParam === "geofence" || sourceParam === "machine"
        ? sourceParam
        : "combined";

    // ── Monthly register mode (item 14 rebuild, 2026-12-09): the client's
    // own format — an embedded image in their doc, missed by the batch's
    // text-only read — is the biometric software's monthly register: one
    // calendar month, per employee a summary row (EmpCode, Name, Present,
    // HL, WO, Absent, Leave, PaidDays, Early Going, LateHrs., WorkHrs,
    // OvTim) over a day grid (Arrived Time, Dept.Time, Working Hrs.,
    // O.Times Hrs., Status, Shift). ?month=YYYY-MM (PKT). This branch runs
    // BEFORE the auto-food sync below: viewing a register is a pure read
    // and must not trigger expense side effects.
    //
    // Honest derivations only — never invented values:
    //   - EmpCode: the employee's ZLink device code from ZkbioEmployeeMap;
    //     blank where HR has not mapped the employee.
    //   - Present / times / hours: the unified attendance layer (app +
    //     machine punches), same first-in / last-out rule as the range
    //     report, so the register reconciles with the daily sheet.
    //   - Leave: Approved LeaveRequests covering the day.
    //   - HL: CompanyHoliday calendar days. (HL is read as "holiday";
    //     the calendar is the only source the ERP holds.)
    //   - WO / LateHrs / Early Going / OvTim: the ERP holds NO shift
    //     schedule or weekly-off rule anywhere (no model, no setting), so
    //     there is no baseline to compute these against. They render
    //     exactly as the client's sample renders missing data — WO 0,
    //     Early Going / LateHrs. blank, OvTim 00:00 — and are named in
    //     `limitations` rather than silently faked.
    //   - A day counts once, by priority: Present (any punch) → Leave →
    //     HL → WO → Absent. PaidDays = Present + Leave + HL + WO.
    //   - Counted window per employee: month start through month end,
    //     capped at today for the running month so future days never
    //     count as absent. The join date only narrows the window when
    //     it is believable (inside the month, no punches before it —
    //     a genuine mid-month joiner); punches predating the recorded
    //     join date prove it is a record-creation artefact (most
    //     records were created 18 Nov–10 Dec, punching since 2 Nov),
    //     so present days are never windowed away. Same rule as
    //     payroll (src/lib/payrollAttendance.ts) so register, preview
    //     and slip agree. Join date after month end with no punches
    //     in the month = not employed that month: all blank/zero.
    const monthParam = searchParams.get("month");
    if (monthParam && /^\d{4}-\d{2}$/.test(monthParam)) {
      const [my, mm] = monthParam.split("-").map(Number);
      const daysInMonth = new Date(Date.UTC(my, mm, 0)).getUTCDate();
      const monthStart = pktStartOfDay(my, mm - 1, 1);
      const monthEnd = pktEndOfDay(my, mm - 1, daysInMonth);
      const monthStartStr = `${monthParam}-01`;
      const monthEndStr = `${monthParam}-${String(daysInMonth).padStart(2, "0")}`;
      const todayStr = pktDateString(new Date());
      const countedThroughStr = monthEndStr < todayStr ? monthEndStr : todayStr;

      const regEmployeeWhere: any = withBranch({ active: true }, scope);
      if (department && department !== "all") {
        regEmployeeWhere.department = { equals: department, mode: "insensitive" };
      }
      if (role && role !== "all") {
        regEmployeeWhere.role = { equals: role, mode: "insensitive" };
      }
      if (search) {
        regEmployeeWhere.OR = [
          { name: { contains: search, mode: "insensitive" } },
          { phone: { contains: search } },
          { designation: { contains: search, mode: "insensitive" } },
        ];
      }

      const [regEmployees, regPunches, codeMaps, leaveRows, holidayRows, company, payrollSettings] =
        await Promise.all([
          prisma.employee.findMany({
            where: regEmployeeWhere,
            select: {
              id: true, name: true, role: true, department: true,
              designation: true, joinDate: true, status: true,
            },
            orderBy: [{ department: "asc" }, { name: "asc" }],
          }),
          UnifiedAttendanceService.getUnifiedPunches({ start: monthStart, end: monthEnd, scope })
            .then((p) => filterPunchesBySource(p, punchSource)),
          // An employee may hold several machine codes; the register's
          // single EmpCode column shows the earliest-mapped (primary)
          // code — see empCodeByEmployee below.
          prisma.zkbioEmployeeMap.findMany({
            where: withEmployeeBranch({}, scope),
            select: { employeeId: true, empCode: true },
            orderBy: { createdAt: "asc" },
          }),
          prisma.leaveRequest.findMany({
            where: withBranch(
              {
                status: "Approved",
                startDate: { lte: monthEnd },
                endDate: { gte: monthStart },
              },
              scope
            ),
            select: { employeeId: true, startDate: true, endDate: true },
          }),
          prisma.companyHoliday.findMany({
            where: { date: { gte: monthStart, lte: monthEnd } },
            select: { date: true, name: true },
          }),
          prisma.companySettings.findFirst({
            select: { legalName: true, tradeName: true, addressText: true },
          }),
          // Weekly-off rule lives in Settings → Payroll (2026-12-10);
          // null = no rule, WO stays 0 exactly as before.
          getPayrollSettings(),
        ]);
      const weeklyOffDay = payrollSettings.weeklyOffDay;

      // First (earliest-mapped) code per employee wins; later second
      // codes must not overwrite the register's EmpCode.
      const empCodeByEmployee = new Map<string, string>();
      for (const m of codeMaps) {
        if (!empCodeByEmployee.has(m.employeeId)) {
          empCodeByEmployee.set(m.employeeId, m.empCode);
        }
      }
      const holidaySet = new Set(holidayRows.map((h) => pktDateString(h.date)));

      // Approved-leave day sets per employee (PKT dates, clamped to month).
      const leaveDaysByEmployee = new Map<string, Set<string>>();
      for (const lr of leaveRows) {
        const from = pktDateString(lr.startDate) < monthStartStr ? monthStartStr : pktDateString(lr.startDate);
        const to = pktDateString(lr.endDate) > monthEndStr ? monthEndStr : pktDateString(lr.endDate);
        const set = leaveDaysByEmployee.get(lr.employeeId) || new Set<string>();
        for (let d = 1; d <= daysInMonth; d++) {
          const ds = `${monthParam}-${String(d).padStart(2, "0")}`;
          if (ds >= from && ds <= to) set.add(ds);
        }
        leaveDaysByEmployee.set(lr.employeeId, set);
      }

      const unifiedDays = UnifiedAttendanceService.groupIntoDays(regPunches);
      const dayByKey = new Map(unifiedDays.map((d) => [`${d.employeeId}|${d.date}`, d]));
      // Present dates per employee, for the join-date believability rule.
      const presentDatesByEmployee = new Map<string, Set<string>>();
      for (const d of unifiedDays) {
        if (!d.present) continue;
        const set = presentDatesByEmployee.get(d.employeeId) || new Set<string>();
        set.add(d.date);
        presentDatesByEmployee.set(d.employeeId, set);
      }

      const fmtHHMM = (dt: Date) =>
        dt.toLocaleTimeString("en-GB", {
          timeZone: "Asia/Karachi", hour: "2-digit", minute: "2-digit", hour12: false,
        });
      const fmtDuration = (mins: number) =>
        `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;

      const registerEmployees = regEmployees.map((emp) => {
        const joinStr = pktDateString(emp.joinDate);
        const presentDates = presentDatesByEmployee.get(emp.id) || new Set<string>();
        const hasPunchBeforeJoin = [...presentDates].some((ds) => ds < joinStr);
        const windowStartStr =
          joinStr > monthEndStr && presentDates.size === 0
            ? joinStr // not employed this month: no counted days
            : joinStr > monthStartStr &&
                joinStr <= monthEndStr &&
                !hasPunchBeforeJoin
              ? joinStr // genuine mid-month joiner
              : monthStartStr;
        const leaveSet = leaveDaysByEmployee.get(emp.id) || new Set<string>();
        let present = 0, hl = 0, absent = 0, leave = 0, woCount = 0, workMinutes = 0;
        const days = [];
        for (let d = 1; d <= 31; d++) {
          if (d > daysInMonth) {
            days.push({ day: d, date: null, inWindow: false, arrived: "", dept: "", workingHrs: "", otHrs: "", status: "", shift: "" });
            continue;
          }
          const ds = `${monthParam}-${String(d).padStart(2, "0")}`;
          const inWindow = ds >= windowStartStr && ds <= countedThroughStr;
          if (!inWindow) {
            days.push({ day: d, date: ds, inWindow: false, arrived: "", dept: "", workingHrs: "", otHrs: "", status: "", shift: "" });
            continue;
          }
          const rec = dayByKey.get(`${emp.id}|${ds}`);
          if (rec && rec.present) {
            const firstIn = rec.firstCheckIn?.timestamp ?? null;
            const lastOut =
              rec.lastCheckOut?.timestamp ??
              (rec.punches.length ? rec.punches[rec.punches.length - 1].timestamp : null);
            const mins =
              firstIn && lastOut ? Math.max(0, Math.floor((lastOut.getTime() - firstIn.getTime()) / 60000)) : 0;
            present++;
            workMinutes += mins;
            days.push({
              day: d, date: ds, inWindow: true,
              arrived: firstIn ? fmtHHMM(firstIn) : "00:00",
              dept: lastOut ? fmtHHMM(lastOut) : "00:00",
              workingHrs: fmtDuration(mins),
              otHrs: "00:00",
              status: "P",
              shift: "",
            });
          } else {
            let status = "A";
            if (leaveSet.has(ds)) { status = "L"; leave++; }
            else if (holidaySet.has(ds)) { status = "H"; hl++; }
            else if (weeklyOffDay !== null && weekdayOfDateStr(ds) === weeklyOffDay) {
              status = "WO";
              woCount++;
            }
            else absent++;
            days.push({ day: d, date: ds, inWindow: true, arrived: "00:00", dept: "00:00", workingHrs: "00:00", otHrs: "00:00", status, shift: "" });
          }
        }
        const wo = woCount; // weekly-off rule from Settings → Payroll (null = none)
        return {
          employee: {
            id: emp.id,
            name: emp.name,
            department: emp.department,
            designation: emp.designation || emp.role,
            empCode: empCodeByEmployee.get(emp.id) ?? null,
          },
          summary: {
            present, hl, wo, absent, leave,
            paidDays: present + leave + hl + wo,
            earlyGoing: null,
            lateHrs: null,
            workHrsMinutes: workMinutes,
            workHrs: fmtDuration(workMinutes),
            ovTim: "00:00",
          },
          days,
        };
      });

      // Branch label: the ERP is single-branch; the client's sheet names
      // the branch by its city. Derived from the company address on file
      // (first segment, e.g. "Lahore" from "Lahore, Punjab, Pakistan"),
      // falling back to the company name — never hard-coded.
      const branchLabel =
        (company?.addressText || "").split(",")[0]?.trim() ||
        company?.tradeName ||
        company?.legalName ||
        "";
      const monthLabel = new Date(Date.UTC(my, mm - 1, 1)).toLocaleDateString("en-US", {
        timeZone: "UTC", month: "short", year: "numeric",
      });

      return NextResponse.json({
        success: true,
        mode: "register",
        month: monthParam,
        monthLabel,
        branchLabel,
        source: punchSource,
        daysInMonth,
        countedThrough: countedThroughStr >= monthStartStr ? countedThroughStr : null,
        employees: registerEmployees,
        limitations: [
          ...(punchSource !== "combined"
            ? [
                punchSource === "geofence"
                  ? "Source view: Geofence (app) — only mobile-app punches are counted in this register. Leave / HL classification is unchanged (it does not come from punches)."
                  : "Source view: Machine — only biometric-device punches are counted in this register. Leave / HL classification is unchanged (it does not come from punches).",
              ]
            : []),
          weeklyOffDay === null
            ? "WO (weekly off): no weekly-off day is set in Settings → Payroll, so WO is 0 and no day is classified as a weekly off."
            : "WO (weekly off): the weekly-off day set in Settings → Payroll; a day with punches still counts as Present, not WO.",
          "LateHrs / Early Going / OvTim: the ERP holds no shift schedule to compare punches against, so these render blank / 00:00 exactly as the sample renders missing data.",
          "HL counts CompanyHoliday calendar days (currently the calendar is maintained in HRM); a day with punches counts as Present, not HL.",
          "Leave counts Approved leave requests only.",
          "EmpCode is the employee's biometric device code where HR has mapped one; blank where unmapped.",
        ],
      });
    }

    // Parse target date boundaries (00:00:00.000 to 23:59:59.999 Pakistan
    // time — the sheet is a PKT document; the server clock is not PKT, so
    // local Date constructions would bound the wrong day).
    let startDate: Date;
    let endDate: Date;

    if (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      const [year, month, day] = dateParam.split("-").map(Number);
      startDate = pktStartOfDay(year, month - 1, day);
      endDate = pktEndOfDay(year, month - 1, day);
    } else {
      const { year, month, day } = pktParts(new Date());
      startDate = pktStartOfDay(year, month, day);
      endDate = pktEndOfDay(year, month, day);
    }

    const isToday = pktDateString(new Date()) === pktDateString(startDate);

    // Auto food expense (2026-11-30): viewing a day's sheet reconciles that
    // day's attendance-based food claims — present employees get the day's
    // amount, anyone no longer present loses the pending claim. Idempotent;
    // failures here must never break the sheet itself.
    try {
      await AutoExpenseService.syncFoodForDay(pktDateString(startDate));
    } catch (err) {
      console.error("Attendance sheet: auto food sync failed:", err);
    }

    // ── Range report mode (item 14, 2026-12-08 batch): per-employee,
    // per-day in/out rows over a date range, for the attendance report
    // export. ?from=YYYY-MM-DD&to=YYYY-MM-DD (PKT), max 62 days.
    const fromParam = searchParams.get("from");
    const toParam = searchParams.get("to");
    if (fromParam && toParam && /^\d{4}-\d{2}-\d{2}$/.test(fromParam) && /^\d{4}-\d{2}-\d{2}$/.test(toParam)) {
      const [fy, fm, fd] = fromParam.split("-").map(Number);
      const [ty, tm, td] = toParam.split("-").map(Number);
      const rangeStart = pktStartOfDay(fy, fm - 1, fd);
      const rangeEnd = pktEndOfDay(ty, tm - 1, td);
      if (rangeEnd.getTime() - rangeStart.getTime() > 62 * 24 * 60 * 60 * 1000) {
        return NextResponse.json({ error: "Range too large — at most 62 days per report." }, { status: 400 });
      }
      const rangeEmployeeWhere: any = withBranch({ active: true }, scope);
      if (department && department !== "all") {
        rangeEmployeeWhere.department = { equals: department, mode: "insensitive" };
      }
      if (role && role !== "all") {
        rangeEmployeeWhere.role = { equals: role, mode: "insensitive" };
      }
      if (search) {
        rangeEmployeeWhere.OR = [
          { name: { contains: search, mode: "insensitive" } },
          { phone: { contains: search } },
          { designation: { contains: search, mode: "insensitive" } },
        ];
      }
      const [rangeEmployees, rangePunches] = await Promise.all([
        prisma.employee.findMany({
          where: rangeEmployeeWhere,
          select: { id: true, name: true, phone: true, role: true, department: true, designation: true, status: true },
          orderBy: [{ department: "asc" }, { name: "asc" }],
        }),
        UnifiedAttendanceService.getUnifiedPunches({ start: rangeStart, end: rangeEnd, scope })
          .then((p) => filterPunchesBySource(p, punchSource)),
      ]);
      const days = UnifiedAttendanceService.groupIntoDays(rangePunches);
      const daysByEmployee = new Map<string, typeof days>();
      for (const d of days) {
        const list = daysByEmployee.get(d.employeeId) || [];
        list.push(d);
        daysByEmployee.set(d.employeeId, list);
      }
      const fmtTime = (dt: Date | null | undefined) =>
        dt
          ? dt.toLocaleTimeString("en-US", { timeZone: "Asia/Karachi", hour: "2-digit", minute: "2-digit", hour12: true })
          : "";
      const report = rangeEmployees.map((emp) => {
        const empDays = (daysByEmployee.get(emp.id) || []).map((d) => {
          const firstIn = d.firstCheckIn?.timestamp ?? null;
          const lastOut = d.lastCheckOut?.timestamp ?? (d.punches.length ? d.punches[d.punches.length - 1].timestamp : null);
          const minutes =
            firstIn && lastOut ? Math.max(0, Math.floor((lastOut.getTime() - firstIn.getTime()) / 60000)) : 0;
          return {
            date: d.date,
            present: d.present,
            firstIn: firstIn ? firstIn.toISOString() : null,
            firstInTime: fmtTime(firstIn),
            lastOut: lastOut ? lastOut.toISOString() : null,
            lastOutTime: fmtTime(lastOut),
            hoursWorkedMinutes: minutes,
            hoursWorkedFormatted: firstIn ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : "—",
            punchesCount: d.punches.length,
            sources: d.sources,
          };
        });
        return {
          employee: {
            id: emp.id,
            name: emp.name,
            phone: emp.phone,
            role: emp.role,
            department: emp.department,
            designation: emp.designation || emp.role,
            status: emp.status,
          },
          daysPresent: empDays.filter((d) => d.present).length,
          days: empDays,
        };
      });
      return NextResponse.json({
        success: true,
        mode: "range",
        from: fromParam,
        to: toParam,
        source: punchSource,
        employees: report,
      });
    }

    // Query all active employees
    const employeeWhere: any = withBranch({ active: true }, scope);
    if (department && department !== "all") {
      employeeWhere.department = { equals: department, mode: "insensitive" };
    }
    if (role && role !== "all") {
      employeeWhere.role = { equals: role, mode: "insensitive" };
    }
    if (search) {
      employeeWhere.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { phone: { contains: search } },
        { designation: { contains: search, mode: "insensitive" } },
      ];
    }

    const [employees, unifiedPunches, activeJobs] = await Promise.all([
      prisma.employee.findMany({
        where: employeeWhere,
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          role: true,
          department: true,
          designation: true,
          status: true,
          faceEnrolled: true,
          lat: true,
          lng: true,
          lastPingAt: true,
        },
        orderBy: [{ department: "asc" }, { name: "asc" }],
      }),
      // Unified read: app punches (AttendanceLog) merged with mapped
      // biometric device punches (DevicePunch), de-duplicated — a
      // machine-only employee must not show as absent.
      UnifiedAttendanceService.getUnifiedPunches({
        start: startDate,
        end: endDate,
        scope,
      }),
      prisma.job.findMany({
        where: {
          status: { in: ["Assigned", "Accepted", "InProgress", "Paused"] },
        },
        select: {
          id: true,
          jobNumber: true,
          status: true,
          assignedTechnicianId: true,
          jobType: true,
        },
      }),
    ]);

    // Map unified punches by employeeId
    const logsByEmployee: Record<string, UnifiedPunch[]> = {};
    for (const punch of unifiedPunches) {
      if (!logsByEmployee[punch.employeeId]) logsByEmployee[punch.employeeId] = [];
      logsByEmployee[punch.employeeId].push(punch);
    }

    // Map active jobs by technicianId
    const activeJobsByTech: Record<string, typeof activeJobs[0]> = {};
    for (const job of activeJobs) {
      if (job.assignedTechnicianId) {
        if (!activeJobsByTech[job.assignedTechnicianId] || job.status === "InProgress") {
          activeJobsByTech[job.assignedTechnicianId] = job;
        }
      }
    }

    let summaryAvailable = 0;
    let summaryOnJob = 0;
    let summaryCheckedOut = 0;
    let summaryAbsent = 0;
    let summaryFlagged = 0;

    const records = employees.map((emp) => {
      const logs = logsByEmployee[emp.id] || [];

      // Categorize punches (already type-classified by the unified layer:
      // app punches from the notes prefix, device punches from punchType)
      const punches = logs.map((l) => {
        if (l.flaggedForReview) summaryFlagged++;
        return {
          id: l.id,
          timestamp: l.timestamp.toISOString(),
          timeStr: l.timestamp.toLocaleTimeString("en-US", {
            // The sheet is a Pakistan-time document; the server clock is not.
            timeZone: "Asia/Karachi",
            hour: "2-digit",
            minute: "2-digit",
            hour12: true,
          }),
          type: l.type,
          // Machine punches label as "Machine" — never the raw terminal
          // serial that ZLink sends as terminalAlias (punchSiteLabel).
          zoneName:
            punchSiteLabel(l) ||
            (l.withinGeofence ? "Authorized Site" : "Outside Zone"),
          // Device punches happen on a fixed on-premise terminal.
          withinGeofence: l.withinGeofence ?? l.source === "machine",
          faceMatchScore: l.faceMatchScore,
          // Machine verify method ("Face" / "Fingerprint" / "Code 1");
          // null for app punches, which carry faceMatchScore instead.
          verifyType: l.verifyType,
          livenessScore: l.livenessScore,
          flaggedForReview: l.flaggedForReview,
          flagReason: l.flagReason,
          notes: l.notes,
          source: l.source,
          sources: l.sources,
        };
      });

      // Machine punches carry no in/out type (ZLink single-mode terminal):
      // when no typed CHECK_IN exists, the day's first punch IS the
      // check-in for display and hours — otherwise machine-only staff
      // showed no in-time and no hours at all (batch items 2/13).
      const firstCheckIn = punches.find((p) => p.type === "CHECK_IN") || punches[0];
      const lastCheckOut = [...punches].reverse().find((p) => p.type === "CHECK_OUT");
      const latestPunch = punches[punches.length - 1];

      // Calculate working hours
      let minutesWorked = 0;
      if (firstCheckIn) {
        const inTime = new Date(firstCheckIn.timestamp).getTime();
        // No typed check-out (machine-only day): the day's span runs to
        // the last recorded punch — to "now" when viewing today.
        const outTime = lastCheckOut
          ? new Date(lastCheckOut.timestamp).getTime()
          : isToday
          ? Date.now()
          : latestPunch
          ? new Date(latestPunch.timestamp).getTime()
          : inTime;
        minutesWorked = Math.max(0, Math.floor((outTime - inTime) / (1000 * 60)));
      }

      const hours = Math.floor(minutesWorked / 60);
      const mins = minutesWorked % 60;
      const hoursWorkedStr = firstCheckIn ? `${hours}h ${mins}m` : "—";

      // Determine duty status
      let dutyStatus: "Available & Ready" | "On Job" | "Checked Out" | "Absent" | "On Leave" =
        "Absent";

      if (emp.status === "On Leave") {
        dutyStatus = "On Leave";
      } else if (punches.length === 0) {
        dutyStatus = "Absent";
        summaryAbsent++;
      } else if (latestPunch?.type === "CHECK_OUT") {
        dutyStatus = "Checked Out";
        summaryCheckedOut++;
      } else {
        // Currently checked in
        const activeJob = activeJobsByTech[emp.id];
        if (activeJob && activeJob.status === "InProgress") {
          dutyStatus = "On Job";
          summaryOnJob++;
        } else {
          dutyStatus = "Available & Ready";
          summaryAvailable++;
        }
      }

      return {
        employee: {
          id: emp.id,
          name: emp.name,
          phone: emp.phone,
          email: emp.email,
          role: emp.role,
          department: emp.department,
          designation: emp.designation || emp.role,
          faceEnrolled: emp.faceEnrolled,
        },
        dutyStatus,
        isCheckedIn: dutyStatus === "Available & Ready" || dutyStatus === "On Job",
        firstCheckIn: firstCheckIn || null,
        lastCheckOut: lastCheckOut || null,
        hoursWorkedMinutes: minutesWorked,
        hoursWorkedFormatted: hoursWorkedStr,
        punchesCount: punches.length,
        punchSources: Array.from(new Set(punches.flatMap((p) => p.sources))),
        punches,
        hasFlag: punches.some((p) => p.flaggedForReview),
        activeJob: activeJobsByTech[emp.id]
          ? {
              id: activeJobsByTech[emp.id].id,
              jobNumber: activeJobsByTech[emp.id].jobNumber,
              title: activeJobsByTech[emp.id].jobType,
            }
          : null,
      };
    });

    const summary = {
      date: pktDateString(startDate),
      isToday,
      totalEmployees: employees.length,
      availableAndReady: summaryAvailable,
      onJob: summaryOnJob,
      checkedOut: summaryCheckedOut,
      absent: summaryAbsent,
      flaggedCount: summaryFlagged,
    };

    // Machine sync freshness (item 13, 2026-12-08 batch): when the
    // biometric sync last delivered punches, and how many of the viewed
    // day's machine punches are still unmapped to an employee (those
    // people cannot show as present until HR maps their device code).
    const [lastIngest, unmappedToday] = await Promise.all([
      prisma.devicePunch.findFirst({
        where: withBranch({}, scope),
        orderBy: { importedAt: "desc" },
        select: { importedAt: true, punchTime: true },
      }),
      prisma.devicePunch.count({
        where: withBranch(
          { employeeId: null, punchTime: { gte: startDate, lte: endDate } },
          scope
        ),
      }),
    ]);
    const machineSync = {
      lastIngestAt: lastIngest?.importedAt?.toISOString() ?? null,
      lastPunchAt: lastIngest?.punchTime?.toISOString() ?? null,
      unmappedPunchesForDay: unmappedToday,
      presentNow: summaryAvailable + summaryOnJob,
    };

    return NextResponse.json({
      success: true,
      summary,
      machineSync,
      records,
    });
  } catch (err: any) {
    return branchAccessResponse(err) ?? NextResponse.json({ error: err.message }, { status: 500 });
  }
}
