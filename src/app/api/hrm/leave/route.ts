export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { HrmService } from "@/lib/services/HrmService";
import { prisma } from "@/lib/prisma";
import { resolveJobsActor, actorHasPermission } from "@/lib/auth/erpActor";
import { AuditService } from "@/lib/services/AuditService";
import { actorEmployeeId } from "@/lib/hr/actorEmployee";

async function auditLeave(actor: any, action: string, target: string, metadata: any = {}) {
  await AuditService.logActivity({
    actorName: actor.name, actorRole: actor.role, actorId: actor.id,
    category: "DATA_MUTATION", action, target, metadata,
  });
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    let employeeId = searchParams.get("employeeId") || undefined;
    const status = searchParams.get("status") || undefined;
    const typesOnly = searchParams.get("typesOnly") === "true";
    const holidaysOnly = searchParams.get("holidaysOnly") === "true";

    const foundations = searchParams.get("foundations") === "true";

    // Authenticate before any foundation data leaves (was any-caller).
    const resolvedEarly = await resolveJobsActor(req);
    if (resolvedEarly.error) return resolvedEarly.error;

    if (holidaysOnly) {
      const holidays = await HrmService.getCompanyHolidays();
      return NextResponse.json({ holidays });
    }

    if (typesOnly) {
      const leaveTypes = await prisma.leaveType.findMany({ orderBy: { name: "asc" } });
      return NextResponse.json({ leaveTypes });
    }

    if (foundations) {
      const [leaveTypes, holidays] = await Promise.all([
        prisma.leaveType.findMany({ orderBy: { name: "asc" } }),
        HrmService.getCompanyHolidays(),
      ]);
      return NextResponse.json({ leaveTypes, holidays });
    }

    const resolved = resolvedEarly;
    const canManage = actorHasPermission(resolved.actor, "hrm.manage_employees");

    let reportingManagerId = searchParams.get("reportingManagerId") || undefined;
    const managerScope = searchParams.get("managerOnly") === "true";
    // Pass4-12 P1: reportingManagerId is an EMPLOYEE id; actor.id is the
    // ERP user id. Resolve the linked employee or managerOnly matched 0.
    const linkedEmployeeId = await actorEmployeeId(resolved.actor.id);
    if (managerScope && !reportingManagerId) {
      reportingManagerId = linkedEmployeeId || resolved.actor.id;
    }

    // IDOR fix (deep audit 2026-12-16): a non-HR caller may only scope to
    // THEMSELVES as reporting manager (their direct reports) or view
    // their own records. Passing someone else's manager id is refused.
    if (!canManage) {
      if (reportingManagerId && reportingManagerId !== resolved.actor.id) {
        // The actor id may be an ERP user id; allow their linked employee id.
        const linked = await prisma.employee.findFirst({
          where: { erpUserId: resolved.actor.id },
          select: { id: true },
        });
        if (!linked || linked.id !== reportingManagerId) {
          return NextResponse.json(
            { error: "You can only view leave for yourself or your direct reports." },
            { status: 403 }
          );
        }
      }
      if (!reportingManagerId) {
        if (employeeId && employeeId !== resolved.actor.id) {
          const linked = await prisma.employee.findFirst({
            where: { erpUserId: resolved.actor.id },
            select: { id: true },
          });
          if (!linked || linked.id !== employeeId) {
            return NextResponse.json({ error: "You can only view your own leave records or your direct reports." }, { status: 403 });
          }
        } else {
          employeeId = linkedEmployeeId || resolved.actor.id;
        }
      }
    }
    await HrmService.revertExpiredOnLeave().catch(() => null);

    const [requests, leaveTypes, holidays] = await Promise.all([
      HrmService.listLeaveRequests({ employeeId, status, reportingManagerId }),
      prisma.leaveType.findMany({ orderBy: { name: "asc" } }),
      HrmService.getCompanyHolidays(),
    ]);

    let balances: any[] = [];
    if (employeeId) {
      balances = await prisma.leaveBalance.findMany({
        where: { employeeId },
        include: { leaveType: true },
      });
    }

    // Pass5 fix-C: negative balance = over-entitlement unpaid days, named.
    const flaggedBalances = balances.map((b: any) => ({
      ...b,
      unpaidDays: Math.max(0, -Number(b.balance || 0)),
      overEntitlementDays: Math.max(0, -Number(b.balance || 0)),
    }));
    return NextResponse.json({ requests, leaveTypes, holidays, balances: flaggedBalances });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const canManage = actorHasPermission(resolved.actor, "hrm.manage_employees");
    const body = await req.json();
    const action = body.action || "request";

    if (action === "create_leave_type") {
      if (!canManage) return NextResponse.json({ error: "Only HR managers can configure leave types." }, { status: 403 });
      const name = String(body.name || "").trim();
      const accrualRule = String(body.accrualRule || "").trim();
      const maxDays = Number(body.maxDays);
      if (!name || !accrualRule || !Number.isFinite(maxDays) || maxDays <= 0) {
        return NextResponse.json({ error: "Name, accrual rule, and a positive annual allowance are required." }, { status: 400 });
      }
      const existing = await prisma.leaveType.findFirst({ where: { name } });
      if (existing) return NextResponse.json({ error: "A leave type with this name already exists." }, { status: 409 });
      const leaveType = await prisma.leaveType.create({ data: { name, accrualRule, maxDays } });
      const employees = await prisma.employee.findMany({ where: { active: true }, select: { id: true } });
      for (const employee of employees) {
        await prisma.leaveBalance.create({
          data: { employeeId: employee.id, leaveTypeId: leaveType.id, accrued: maxDays, taken: 0, balance: maxDays },
        });
      }
      return NextResponse.json({ leaveType }, { status: 201 });
    } else if (action === "update_leave_type") {
      if (!canManage) return NextResponse.json({ error: "Only HR managers can configure leave types." }, { status: 403 });
      const id = String(body.id || "").trim();
      const name = String(body.name || "").trim();
      const accrualRule = String(body.accrualRule || "").trim();
      const maxDays = Number(body.maxDays);
      if (!id || !name || !accrualRule || !Number.isFinite(maxDays) || maxDays <= 0) {
        return NextResponse.json({ error: "ID, name, accrual rule, and a positive annual allowance are required." }, { status: 400 });
      }
      const duplicate = await prisma.leaveType.findFirst({
        where: { name, NOT: { id } },
      });
      if (duplicate) return NextResponse.json({ error: "Another leave type with this name already exists." }, { status: 409 });
      const before = await prisma.leaveType.findUnique({ where: { id } });
      if (!before) return NextResponse.json({ error: "Leave type not found." }, { status: 404 });
      const delta = maxDays - before.maxDays;
      const leaveType = await prisma.$transaction(async (tx) => {
        const updated = await tx.leaveType.update({
          where: { id },
          data: { name, accrualRule, maxDays },
        });
        if (delta !== 0) {
          const balances = await tx.leaveBalance.findMany({ where: { leaveTypeId: id } });
          for (const b of balances) {
            const accrued = Math.max(0, b.accrued + delta);
            await tx.leaveBalance.update({
              where: { id: b.id },
              data: { accrued, balance: accrued - b.taken },
            });
          }
        }
        return updated;
      });
      await auditLeave(resolved.actor, "LEAVE_TYPE_UPDATED", `LeaveType: ${leaveType.name}`, { maxDays });
      return NextResponse.json({ leaveType });
    } else if (action === "delete_leave_type") {
      if (!canManage) return NextResponse.json({ error: "Only HR managers can delete leave types." }, { status: 403 });
      const id = String(body.id || "").trim();
      if (!id) return NextResponse.json({ error: "Leave type ID is required." }, { status: 400 });
      const historyCount = await prisma.leaveRequest.count({ where: { leaveTypeId: id } });
      if (historyCount > 0) {
        return NextResponse.json(
          { error: `This leave type has ${historyCount} leave request(s) in history and cannot be deleted. Rename it or set its allowance instead.` },
          { status: 409 }
        );
      }
      await prisma.$transaction(async (tx) => {
        await tx.leaveBalance.deleteMany({ where: { leaveTypeId: id } });
        await tx.leaveType.delete({ where: { id } });
      });
      await auditLeave(resolved.actor, "LEAVE_TYPE_DELETED", `LeaveType: ${id}`);
      return NextResponse.json({ success: true, deletedId: id });
    } else if (action === "create_holiday") {
      if (!canManage) return NextResponse.json({ error: "Only HR managers can configure holidays." }, { status: 403 });
      const name = String(body.name || "").trim();
      const description = String(body.description || "").trim();
      const date = new Date(`${String(body.date || "").slice(0, 10)}T00:00:00.000Z`);
      if (!name || Number.isNaN(date.getTime())) {
        return NextResponse.json({ error: "Holiday name and date are required." }, { status: 400 });
      }
      const dupHoliday = await prisma.companyHoliday.findFirst({ where: { date } });
      if (dupHoliday) return NextResponse.json({ error: `A holiday already exists on this date (${dupHoliday.name}).` }, { status: 409 });
      const holiday = await prisma.companyHoliday.create({ data: { name, date, description: description || null } });
      await auditLeave(resolved.actor, "HOLIDAY_CREATED", `Holiday: ${name}`, { date: date.toISOString().slice(0, 10) });
      return NextResponse.json({ holiday }, { status: 201 });
    } else if (action === "update_holiday") {
      if (!canManage) return NextResponse.json({ error: "Only HR managers can configure holidays." }, { status: 403 });
      const id = String(body.id || "").trim();
      const name = String(body.name || "").trim();
      const description = String(body.description || "").trim();
      const date = new Date(`${String(body.date || "").slice(0, 10)}T00:00:00.000Z`);
      if (!id || !name || Number.isNaN(date.getTime())) {
        return NextResponse.json({ error: "Holiday ID, name, and valid date are required." }, { status: 400 });
      }
      const dupHoliday = await prisma.companyHoliday.findFirst({ where: { date, NOT: { id } } });
      if (dupHoliday) return NextResponse.json({ error: `A holiday already exists on this date (${dupHoliday.name}).` }, { status: 409 });
      const holiday = await prisma.companyHoliday.update({
        where: { id },
        data: { name, date, description: description || null },
      });
      await auditLeave(resolved.actor, "HOLIDAY_UPDATED", `Holiday: ${name}`, { date: date.toISOString().slice(0, 10) });
      return NextResponse.json({ holiday });
    } else if (action === "delete_holiday") {
      if (!canManage) return NextResponse.json({ error: "Only HR managers can delete holidays." }, { status: 403 });
      const id = String(body.id || "").trim();
      if (!id) return NextResponse.json({ error: "Holiday ID is required." }, { status: 400 });
      await prisma.companyHoliday.delete({ where: { id } });
      return NextResponse.json({ success: true, deletedId: id });
    } else if (action === "seed_defaults") {
      if (!canManage) return NextResponse.json({ error: "Only HR managers can restore defaults." }, { status: 403 });
      // Safety (deep audit 2026-12-16): seeding is a first-run bootstrap
      // only. If leave types already exist it is refused — the old button
      // added a second, different entitlement set (22/15/7/5) beside the
      // live one and invented Eid dates. Holidays are never auto-created;
      // HR enters the real calendar.
      const existingTypes = await prisma.leaveType.count();
      if (existingTypes > 0) {
        return NextResponse.json(
          { error: "Leave types already exist — defaults seeding is disabled to protect live entitlements. Edit the existing types instead." },
          { status: 409 }
        );
      }
      const defaultTypes = [
        { name: "Annual Leave", accrualRule: "20 days/year", maxDays: 20 },
        { name: "Casual Leave", accrualRule: "10 days/year", maxDays: 10 },
        { name: "Sick Leave", accrualRule: "8 days/year", maxDays: 8 },
      ];
      const employees = await prisma.employee.findMany({ where: { active: true }, select: { id: true } });
      for (const dt of defaultTypes) {
        const created = await prisma.leaveType.create({ data: dt });
        for (const emp of employees) {
          await prisma.leaveBalance.create({
            data: { employeeId: emp.id, leaveTypeId: created.id, accrued: dt.maxDays, taken: 0, balance: dt.maxDays },
          });
        }
      }
      await auditLeave(resolved.actor, "LEAVE_DEFAULTS_SEEDED", "LeaveType: defaults");
      const [leaveTypes, holidays] = await Promise.all([
        prisma.leaveType.findMany({ orderBy: { name: "asc" } }),
        HrmService.getCompanyHolidays(),
      ]);
      return NextResponse.json({ success: true, leaveTypes, holidays });
    } else if (action === "request") {
      // Self-service: the actor id is the ERP user id, not the employee id —
      // resolve the linked employee so Profile leave requests land correctly.
      let selfEmployeeId = resolved.actor.id;
      if (!canManage) {
        const linked = await prisma.employee.findFirst({
          where: { OR: [{ id: resolved.actor.id }, { erpUserId: resolved.actor.id }] },
          select: { id: true },
        });
        if (!linked) {
          return NextResponse.json(
            { error: "Your login is not linked to an employee record. Ask HR to link it before requesting leave." },
            { status: 404 }
          );
        }
        selfEmployeeId = linked.id;
      }
      const result = await HrmService.requestLeave({
        employeeId: canManage && typeof body.employeeId === "string" ? body.employeeId : selfEmployeeId,
        leaveTypeId: body.leaveTypeId,
        startDate: body.startDate,
        endDate: body.endDate,
        reason: body.reason,
      });
      await auditLeave(resolved.actor, "LEAVE_REQUESTED", `LeaveRequest: ${result.id}`, { employeeId: result.employeeId, daysCount: result.daysCount });
      return NextResponse.json({ leaveRequest: result }, { status: 201 });
    } else if (action === "hr_add") {
      // HR records leave for an employee directly (default: already
      // Approved, balance deducted). Self-service "request" is unchanged.
      if (!canManage) {
        return NextResponse.json(
          { error: "Only HR managers can add leave for an employee." },
          { status: 403 }
        );
      }
      const result = await HrmService.hrAddLeave({
        employeeId: String(body.employeeId || ""),
        leaveTypeId: String(body.leaveTypeId || ""),
        startDate: body.startDate,
        endDate: body.endDate,
        reason: String(body.reason || ""),
        approved: body.approved !== false,
        actorName: resolved.actor.name,
      });
      await auditLeave(resolved.actor, "LEAVE_HR_ADDED", `LeaveRequest: ${result.id}`, { employeeId: result.employeeId, daysCount: result.daysCount, approved: result.status === "Approved" });
      return NextResponse.json({ leaveRequest: result }, { status: 201 });
    } else if (action === "approve") {
      const reqRecord = await prisma.leaveRequest.findUnique({
        where: { id: body.requestId },
        include: { employee: { select: { id: true, reportingManagerId: true } } },
      });
      if (!reqRecord) return NextResponse.json({ error: "Leave request not found." }, { status: 404 });

      const approverEmployeeId = await actorEmployeeId(resolved.actor.id);
      const isReportingManager =
        Boolean(reqRecord.employee?.reportingManagerId) &&
        (reqRecord.employee?.reportingManagerId === resolved.actor.id ||
          reqRecord.employee?.reportingManagerId === approverEmployeeId) &&
        reqRecord.employee?.id !== approverEmployeeId;
      if (!canManage && !isReportingManager) {
        return NextResponse.json({ error: "Only the designated Reporting Manager or HR Administrator can approve this leave." }, { status: 403 });
      }
      if (reqRecord.employee?.id === approverEmployeeId) {
        return NextResponse.json({ error: "You cannot approve your own leave. Your reporting manager or HR must approve it." }, { status: 403 });
      }

      const approverTitle = isReportingManager
        ? `${resolved.actor.name} (Reporting Manager)`
        : `${resolved.actor.name} (HR Admin)`;

      const result = await HrmService.approveLeave(
        body.requestId,
        approverTitle
      );
      await auditLeave(resolved.actor, "LEAVE_APPROVED", `LeaveRequest: ${result.id}`, { employeeId: result.employeeId, daysCount: result.daysCount });
      return NextResponse.json({ leaveRequest: result });
    } else if (action === "reject") {
      const reqRecord = await prisma.leaveRequest.findUnique({
        where: { id: body.requestId },
        include: { employee: { select: { id: true, reportingManagerId: true } } },
      });
      if (!reqRecord) return NextResponse.json({ error: "Leave request not found." }, { status: 404 });

      const rejecterEmployeeId = await actorEmployeeId(resolved.actor.id);
      const isReportingManager =
        Boolean(reqRecord.employee?.reportingManagerId) &&
        (reqRecord.employee?.reportingManagerId === resolved.actor.id ||
          reqRecord.employee?.reportingManagerId === rejecterEmployeeId) &&
        reqRecord.employee?.id !== rejecterEmployeeId;
      if (!canManage && !isReportingManager) {
        return NextResponse.json({ error: "Only the designated Reporting Manager or HR Administrator can reject this leave." }, { status: 403 });
      }

      const approverTitle = isReportingManager
        ? `${resolved.actor.name} (Reporting Manager)`
        : `${resolved.actor.name} (HR Admin)`;

      const result = await HrmService.rejectLeave(
        body.requestId,
        approverTitle,
        body.reason
      );
      await auditLeave(resolved.actor, "LEAVE_REJECTED", `LeaveRequest: ${result.id}`, { employeeId: result.employeeId });
      return NextResponse.json({ leaveRequest: result });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
