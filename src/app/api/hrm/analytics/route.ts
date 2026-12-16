export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { HrmService } from "@/lib/services/HrmService";
import { requireJobsPermission } from "@/lib/auth/erpActor";
import { pktEndOfDay, pktParts, pktStartOfDay } from "@/lib/pktTime";
import {
  branchAccessResponse,
  branchRelationWhere,
  branchWhere,
  scopeFor,
} from "@/app/api/hrm/_branchScope";

export async function GET(req: NextRequest) {
  const gate = await requireJobsPermission(req, ["hrm.view_employees", "hrm.manage_employees"]);
  if (gate.error) return gate.error;
  try {
    const scoped = await scopeFor(req, gate.actor);
    if (scoped.error) return scoped.error;
    const { scope } = scoped;
    const analytics: any = await HrmService.getHrAnalytics();
    if (scope.mode === "all") {
      return NextResponse.json({ analytics, branchScope: { mode: scope.mode, branchId: null } });
    }

    // Branch-scoped dashboard: recompute the headline figures for this
    // branch only, so a Branch Admin never sees other branches' headcount,
    // wage liability, assets or pending-action names. Company-wide items
    // (holidays, open requisitions) stay as they are.
    const empWhere = branchWhere(scope);
    const { year, month, day } = pktParts(new Date());
    const startOfToday = pktStartOfDay(year, month, day);
    const endOfToday = pktEndOfDay(year, month, day);
    const [
      total,
      active,
      onLeave,
      deptBreakdown,
      salarySum,
      assetTotal,
      assetAssigned,
      assetInStorage,
      recentJoiners,
      probationEndingSoon,
      pendingLeaves,
      pendingLeavesCount,
      pendingAdvances,
      pendingAdvancesCount,
      activeAdvancesSum,
      pendingGrievances,
      todayLogs,
      latestRun,
    ] = await Promise.all([
      prisma.employee.count({ where: { ...empWhere, active: true } }),
      prisma.employee.count({ where: { ...empWhere, active: true, status: "Active" } }),
      prisma.employee.count({ where: { ...empWhere, active: true, status: "On Leave" } }),
      prisma.employee.groupBy({
        by: ["department"],
        where: { ...empWhere, active: true },
        _count: { id: true },
      }),
      prisma.employee.aggregate({
        where: { ...empWhere, active: true, status: "Active" },
        _sum: { salary: true },
      }),
      prisma.asset.count({ where: branchWhere(scope) }),
      prisma.asset.count({ where: { ...branchWhere(scope), status: "Assigned" } }),
      prisma.asset.count({ where: { ...branchWhere(scope), status: "In Storage" } }),
      prisma.employee.findMany({
        where: { ...empWhere, active: true },
        orderBy: { joinDate: "desc" },
        take: 5,
        select: { id: true, name: true, department: true, designation: true, joinDate: true },
      }),
      prisma.employee.findMany({
        where: {
          ...empWhere,
          active: true,
          probationStatus: "On Probation",
          probationEndDate: { lte: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) },
        },
        select: { id: true, name: true, department: true, designation: true, probationEndDate: true },
      }),
      prisma.leaveRequest.findMany({
        where: { status: "Pending", employee: branchRelationWhere(scope) },
        include: { employee: { select: { id: true, name: true, department: true } }, leaveType: true },
        orderBy: { createdAt: "desc" },
        take: 5,
      }),
      prisma.leaveRequest.count({
        where: { status: "Pending", employee: branchRelationWhere(scope) },
      }),
      prisma.employeeAdvance.findMany({
        where: { status: "pending", employee: branchRelationWhere(scope) },
        include: { employee: { select: { id: true, name: true, department: true } } },
        orderBy: { createdAt: "desc" },
        take: 5,
      }),
      prisma.employeeAdvance.count({
        where: { status: "pending", employee: branchRelationWhere(scope) },
      }),
      prisma.employeeAdvance.aggregate({
        where: { status: "approved", employee: branchRelationWhere(scope) },
        _sum: { amount: true },
      }),
      prisma.grievanceTicket.count({
        where: {
          status: { in: ["Open", "In Progress"] },
          employee: branchRelationWhere(scope),
        },
      }),
      prisma.attendanceLog.findMany({
        where: {
          timestamp: { gte: startOfToday, lte: endOfToday },
          employee: branchRelationWhere(scope),
        },
        select: { employeeId: true, withinGeofence: true, result: true },
      }),
      prisma.payrollRun.findFirst({
        where: branchWhere(scope),
        orderBy: { createdAt: "desc" },
        select: { id: true, period: true, status: true, totalNet: true, totalGross: true, createdAt: true },
      }),
    ]);

    const present = new Set(todayLogs.filter((l) => l.result === "pass").map((l) => l.employeeId)).size;
    analytics.headcount = {
      total,
      active,
      onLeave,
      byDepartment: deptBreakdown.map((d) => ({ department: d.department, count: d._count.id })),
    };
    analytics.pendingGrievances = pendingGrievances;
    analytics.probationEndingSoon = probationEndingSoon;
    analytics.attendance = {
      present,
      absent: Math.max(0, active - present - onLeave),
      onLeave,
      rate: active > 0 ? Math.round((present / active) * 100) : 0,
      geofenceVerifiedCount: todayLogs.filter((l) => l.withinGeofence).length,
      totalPunchesToday: todayLogs.length,
    };
    analytics.pendingActions = {
      pendingLeavesCount,
      pendingLeaves,
      pendingAdvancesCount,
      pendingAdvances,
      probationEndingSoonCount: probationEndingSoon.length,
    };
    analytics.payroll = {
      latest: latestRun,
      monthlyWageLiability: salarySum._sum.salary || 0,
      activeAdvancesTotal: activeAdvancesSum._sum.amount || 0,
    };
    analytics.assets = { total: assetTotal, assigned: assetAssigned, inStorage: assetInStorage };
    analytics.recentJoiners = recentJoiners;

    return NextResponse.json({
      analytics,
      branchScope: { mode: scope.mode, branchId: scope.branchId },
    });
  } catch (err: any) {
    return branchAccessResponse(err) || NextResponse.json({ error: err.message }, { status: 500 });
  }
}
