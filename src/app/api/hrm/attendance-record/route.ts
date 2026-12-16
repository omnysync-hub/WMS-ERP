export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/auth/erpActor";
import { UnifiedAttendanceService } from "@/lib/services/UnifiedAttendanceService";
import { payrollPeriod } from "@/lib/payrollAttendance";
import {
  buildAttendanceRecord,
  punchLocation,
  type RecordPunch,
} from "@/lib/attendanceRecord";
import { getPayrollSettings } from "@/lib/payrollSettingsServer";
import { formatPktTime } from "@/lib/pktTime";
import { branchWhere, canAccessBranchId, scopeFor } from "@/app/api/hrm/_branchScope";

/**
 * GET /api/hrm/attendance-record
 *
 * Per-employee day-by-day attendance record for one calendar month
 * (client ask 2026-12-10 evening: "konse din absent, aur konse din
 * iski kahaan attendance lagi — sites work, working on other cities").
 * One row per day: status, first-in/last-out, every punch with its
 * source and stored location (geofence site name/address, machine
 * terminal, GPS coordinates + Maps link, manual marker + reason).
 * Classification + summary use the payroll/register computation, so
 * the record always agrees with the Monthly Register and the slip.
 *
 *   ?employeeId=<id>&month=YYYY-MM   → the record
 *   (no employeeId)                  → active employees for the picker
 *
 * Only linked punches appear: machine punches under unmapped device
 * codes cannot be attributed to an employee and stay in Device
 * Punches review until HR maps the code.
 */
export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.attendance");
    if (gate.error) return gate.error;
    const scoped = await scopeFor(req, gate.actor);
    if (scoped.error) return scoped.error;
    const { scope } = scoped;

    const { searchParams } = new URL(req.url);
    const employeeId = searchParams.get("employeeId");
    const monthParam = searchParams.get("month") || "";

    if (!employeeId) {
      const employees = await prisma.employee.findMany({
        where: { active: true, ...branchWhere(scope) },
        select: {
          id: true,
          name: true,
          role: true,
          designation: true,
          department: true,
        },
        orderBy: { name: "asc" },
      });
      return NextResponse.json({ employees });
    }

    if (!/^\d{4}-\d{2}$/.test(monthParam)) {
      return NextResponse.json(
        { error: "month must be YYYY-MM." },
        { status: 400 }
      );
    }
    const [year, month1] = monthParam.split("-").map(Number);
    if (month1 < 1 || month1 > 12) {
      return NextResponse.json({ error: "Invalid month." }, { status: 400 });
    }
    const period = payrollPeriod(year, month1 - 1);

    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      select: {
        id: true,
        name: true,
        role: true,
        designation: true,
        department: true,
        joinDate: true,
        active: true,
        branchId: true,
      },
    });
    if (!employee) {
      return NextResponse.json({ error: "Employee not found." }, { status: 404 });
    }
    if (!(await canAccessBranchId(scope, employee.branchId))) {
      return NextResponse.json(
        { error: "This employee belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
        { status: 403 }
      );
    }

    const [unified, leaveRows, holidayRows, codeMaps, settings] =
      await Promise.all([
        UnifiedAttendanceService.getUnifiedPunches({
          employeeIds: [employeeId],
          start: period.start,
          end: period.end,
        }),
        prisma.leaveRequest.findMany({
          where: {
            employeeId,
            status: "Approved",
            startDate: { lte: period.end },
            endDate: { gte: period.start },
          },
          select: { startDate: true, endDate: true },
        }),
        prisma.companyHoliday.findMany({
          where: { date: { gte: period.start, lte: period.end } },
          select: { date: true, name: true },
        }),
        prisma.zkbioEmployeeMap.findMany({
          where: { employeeId },
          select: { empCode: true },
          orderBy: { createdAt: "asc" },
        }),
        getPayrollSettings(),
      ]);

    const punches: RecordPunch[] = unified.map((p) => ({
      id: p.id,
      timestamp: p.timestamp,
      type: p.type,
      source: p.source,
      sources: p.sources,
      geofenceZoneName: p.geofenceZoneName,
      geofenceZoneAddress: p.geofenceZoneAddress,
      lat: p.lat,
      lng: p.lng,
      withinGeofence: p.withinGeofence,
      terminalAlias: p.terminalAlias,
      terminalSn: p.terminalSn,
      empCode: p.empCode,
      verifyType: p.verifyType,
      punchStateText: p.punchStateText,
      notes: p.notes,
      createdBy: p.createdBy,
      flaggedForReview: p.flaggedForReview,
      flagReason: p.flagReason,
    }));

    const { summary, days } = buildAttendanceRecord({
      period,
      joinDate: employee.joinDate,
      punches,
      leaveRanges: leaveRows,
      holidays: holidayRows,
      weeklyOffDay: settings.weeklyOffDay,
    });

    return NextResponse.json({
      employee: {
        id: employee.id,
        name: employee.name,
        designation: employee.designation || employee.role,
        department: employee.department,
        joinDate: employee.joinDate,
        empCodes: codeMaps.map((m) => m.empCode),
      },
      period: {
        month: monthParam,
        label: period.label,
        daysInMonth: period.daysInMonth,
      },
      summary,
      days: days.map((d) => ({
        date: d.date,
        dayOfMonth: d.dayOfMonth,
        weekday: d.weekday,
        status: d.status,
        holidayName: d.holidayName,
        punchCount: d.punchCount,
        firstIn: d.firstIn ? formatPktTime(d.firstIn) : null,
        lastOut: d.lastOut ? formatPktTime(d.lastOut) : null,
        sources: d.sources,
        punches: d.punches.map((p) => {
          const loc = punchLocation(p);
          return {
            id: p.id,
            time: formatPktTime(p.timestamp),
            timestamp: p.timestamp,
            type: p.type,
            source: p.source,
            sources: p.sources,
            locationLabel: loc.label,
            locationDetail: loc.detail,
            mapsUrl: loc.mapsUrl,
            flaggedForReview: Boolean(p.flaggedForReview),
            flagReason: p.flagReason ?? null,
          };
        }),
      })),
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
