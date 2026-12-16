export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { HrmService } from "@/lib/services/HrmService";
import { requirePermission, resolveJobsActor, actorHasPermission } from "@/lib/auth/erpActor";
import { AuditService } from "@/lib/services/AuditService";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const params = await context.params;
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const canViewAll = actorHasPermission(resolved.actor, "hrm.view_employees");
    // Identity comes only from the authenticated session / mobile token, never from client-sent headers.
    const callerId = resolved.actor && resolved.actor.id !== "anonymous" ? resolved.actor.id : null;
    if (!callerId) return NextResponse.json({ error: "Unauthorized: login required" }, { status: 401 });
    if (!canViewAll && callerId !== params.id) {
      const emp = await prisma.employee.findUnique({
        where: { id: params.id },
        select: { erpUserId: true },
      });
      if (!emp || emp.erpUserId !== resolved.actor?.id) {
        return NextResponse.json({ error: "You can only view your own employee profile." }, { status: 403 });
      }
    }
    const isSelf = callerId === params.id ||
      (await prisma.employee.findUnique({ where: { id: params.id }, select: { erpUserId: true } }))?.erpUserId === resolved.actor?.id;
    const employee = await HrmService.getEmployee(params.id, {
      fullPii: isSelf || actorHasPermission(resolved.actor, "hrm.manage_employees"),
    });
    if (!employee) {
      return NextResponse.json({ error: "Employee not found" }, { status: 404 });
    }
    return NextResponse.json({ employee });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const gate = requirePermission(req, "hrm.manage_employees");
    if (gate.error) return gate.error;
    const params = await context.params;
    const body = await req.json();
    const updated = await HrmService.updateEmployee(params.id, body);
    await AuditService.logActivity({
      actorName: gate.actor.name, actorRole: gate.actor.role, actorId: gate.actor.id,
      category: "DATA_MUTATION", action: "EMPLOYEE_UPDATED",
      target: `Employee: ${updated.name} (${updated.id})`,
      // Field names only — never CNIC/bank/salary values in the audit log.
      metadata: { changedFields: Object.keys(body || {}), salaryChanged: body?.salary !== undefined },
    });
    return NextResponse.json({ employee: updated });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
