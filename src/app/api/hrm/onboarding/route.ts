export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { HrmService } from "@/lib/services/HrmService";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/auth/erpActor";
import { canAccessBranchId, employeeScopeError, scopeFor } from "@/app/api/hrm/_branchScope";

export async function POST(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.manage_employees");
    if (gate.error) return gate.error;
    const scoped = await scopeFor(req, gate.actor);
    if (scoped.error) return scoped.error;
    const { scope } = scoped;
    const body = await req.json();
    // Branch guard: the employee (directly, or via the checklist item)
    // must belong to the caller's branch.
    if (body.employeeId) {
      const guard = await employeeScopeError(scope, String(body.employeeId));
      if (guard.error) return guard.error;
    } else if (body.itemId) {
      const item = await prisma.onboardingChecklist.findUnique({
        where: { id: String(body.itemId) },
        select: { employee: { select: { branchId: true } } },
      });
      if (!item) return NextResponse.json({ error: "Checklist item not found." }, { status: 404 });
      if (!(await canAccessBranchId(scope, item.employee.branchId))) {
        return NextResponse.json(
          { error: "This employee belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
          { status: 403 }
        );
      }
    }
    const action = body.action || "toggle";

    if (action === "toggle") {
      const updated = await HrmService.toggleChecklistItem(
        "onboarding",
        body.itemId,
        body.isDone
      );
      return NextResponse.json({ item: updated });
    } else if (action === "seed") {
      await HrmService.seedOnboardingChecklist(body.employeeId);
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
