export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/apiError";
import { HrmService } from "@/lib/services/HrmService";
import { prisma } from "@/lib/prisma";
import { resolveJobsActor, actorHasPermission } from "@/lib/auth/erpActor";
import { canAccessBranchId, scopeFor } from "@/app/api/hrm/_branchScope";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const params = await context.params;
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const ticket = await HrmService.getGrievanceTicket(params.id);
    if (!ticket) {
      return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
    }
    if (!actorHasPermission(resolved.actor, "hrm.manage_employees") && ticket.employeeId !== resolved.actor.id) {
      return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
    }
    if (ticket.employeeId !== resolved.actor.id) {
      const scoped = await scopeFor(req, resolved.actor);
      if (scoped.error) return scoped.error;
      const emp = await prisma.employee.findUnique({
        where: { id: ticket.employeeId },
        select: { branchId: true, erpUserId: true },
      });
      if (emp?.erpUserId !== resolved.actor.id && !(await canAccessBranchId(scoped.scope, emp?.branchId))) {
        return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
      }
    }
    return NextResponse.json({ ticket });
  } catch (err: any) {
    return apiErrorResponse(err, "/api/hrm/grievances/[id]");
  }
}
