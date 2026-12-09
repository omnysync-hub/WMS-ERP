export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/auth/erpActor";
import {
  UnifiedAttendanceService,
  type UnifiedPunch,
} from "@/lib/services/UnifiedAttendanceService";
import { pktDateString, pktEndOfDay, pktParts, pktStartOfDay } from "@/lib/pktTime";
import { AutoExpenseService } from "@/lib/services/AutoExpenseService";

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

    const { searchParams } = new URL(req.url);
    const dateParam = searchParams.get("date"); // YYYY-MM-DD
    const department = searchParams.get("department") || undefined;
    const role = searchParams.get("role") || undefined;
    const search = searchParams.get("search")?.trim().toLowerCase() || "";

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
      const rangeEmployeeWhere: any = { active: true };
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
        UnifiedAttendanceService.getUnifiedPunches({ start: rangeStart, end: rangeEnd }),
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
        employees: report,
      });
    }

    // Query all active employees
    const employeeWhere: any = {
      active: true,
    };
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
          zoneName:
            l.geofenceZoneName ||
            (l.source === "machine"
              ? l.terminalAlias || "Biometric Device"
              : l.withinGeofence
              ? "Authorized Site"
              : "Outside Zone"),
          // Device punches happen on a fixed on-premise terminal.
          withinGeofence: l.withinGeofence ?? l.source === "machine",
          faceMatchScore: l.faceMatchScore,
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
        orderBy: { importedAt: "desc" },
        select: { importedAt: true, punchTime: true },
      }),
      prisma.devicePunch.count({
        where: { employeeId: null, punchTime: { gte: startDate, lte: endDate } },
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
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
