export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/apiError";
import { HrmService } from "@/lib/services/HrmService";
import { prisma } from "@/lib/prisma";
import { resolveJobsActor, actorHasPermission } from "@/lib/auth/erpActor";
import {
  canAccessBranchId,
  employeeScopeError,
  scopeFor,
} from "@/app/api/hrm/_branchScope";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    let employeeId = searchParams.get("employeeId") || undefined;
    const status = searchParams.get("status") || undefined;
    const category = searchParams.get("category") || undefined;

    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const canManage = actorHasPermission(resolved.actor, "hrm.manage_employees");
    if (!canManage) {
      if (employeeId && employeeId !== resolved.actor.id) {
        return NextResponse.json({ error: "You can only view your own grievance tickets." }, { status: 403 });
      }
      employeeId = resolved.actor.id;
    }

    const scoped = await scopeFor(req, resolved.actor);
    if (scoped.error) return scoped.error;
    const allTickets = await HrmService.listGrievanceTickets({ employeeId, status, category });
    // Managers see only their branch's tickets; own tickets always visible.
    const empRows = await prisma.employee.findMany({
      where: { id: { in: Array.from(new Set(allTickets.map((t: any) => t.employeeId))) } },
      select: { id: true, branchId: true, erpUserId: true },
    });
    const empBranch = new Map(empRows.map((e) => [e.id, e]));
    const tickets = [];
    for (const t of allTickets as any[]) {
      const emp = empBranch.get(t.employeeId);
      const own = t.employeeId === resolved.actor.id || emp?.erpUserId === resolved.actor.id;
      if (own || (await canAccessBranchId(scoped.scope, emp?.branchId))) {
        tickets.push({ ...t, branchId: emp?.branchId ?? null });
      }
    }
    return NextResponse.json({ tickets });
  } catch (err: any) {
    return apiErrorResponse(err, "/api/hrm/grievances");
  }
}

export async function POST(req: NextRequest) {
  try {
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const canManage = actorHasPermission(resolved.actor, "hrm.manage_employees");
    const scoped = await scopeFor(req, resolved.actor);
    if (scoped.error) return scoped.error;
    const { scope } = scoped;
    const body = await req.json();
    const action = body.action || "raise";

    if (action === "raise") {
      if (canManage && typeof body.employeeId === "string" && body.employeeId !== resolved.actor.id) {
        const guard = await employeeScopeError(scope, body.employeeId);
        if (guard.error) return guard.error;
      }
      const ticket = await HrmService.raiseGrievanceTicket({
        employeeId: canManage && typeof body.employeeId === "string" ? body.employeeId : resolved.actor.id,
        category: body.category,
        description: body.description,
      });
      return NextResponse.json({ ticket }, { status: 201 });
    } else if (action === "comment") {
      const ticket = await prisma.grievanceTicket.findUnique({
        where: { id: body.ticketId },
        select: { employeeId: true, employee: { select: { branchId: true } } },
      });
      if (!ticket) return NextResponse.json({ error: "Grievance ticket not found." }, { status: 404 });
      if (!canManage && ticket.employeeId !== resolved.actor.id) {
        return NextResponse.json({ error: "You can only comment on your own grievance." }, { status: 403 });
      }
      if (canManage && ticket.employeeId !== resolved.actor.id && !(await canAccessBranchId(scope, ticket.employee.branchId))) {
        return NextResponse.json(
          { error: "This employee belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
          { status: 403 }
        );
      }
      const comment = await HrmService.addGrievanceComment({
        ticketId: body.ticketId,
        authorId: resolved.actor.id,
        authorName: resolved.actor.name,
        comment: body.comment,
      });
      return NextResponse.json({ comment }, { status: 201 });
    } else if (action === "update_status") {
      if (!canManage) {
        return NextResponse.json({ error: "Only HR managers can change grievance status." }, { status: 403 });
      }
      const existing = await prisma.grievanceTicket.findUnique({
        where: { id: String(body.ticketId || "") },
        select: { employee: { select: { branchId: true } } },
      });
      if (!existing) return NextResponse.json({ error: "Grievance ticket not found." }, { status: 404 });
      if (!(await canAccessBranchId(scope, existing.employee.branchId))) {
        return NextResponse.json(
          { error: "This employee belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
          { status: 403 }
        );
      }
      const ticket = await HrmService.updateGrievanceStatus({
        ticketId: body.ticketId,
        newStatus: body.newStatus,
        changedBy: resolved.actor.name,
      });
      return NextResponse.json({ ticket });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return apiErrorResponse(err, "/api/hrm/grievances");
  }
}
