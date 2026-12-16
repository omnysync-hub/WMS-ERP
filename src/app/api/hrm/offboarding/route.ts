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
      const item = await prisma.offboardingChecklist.findUnique({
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
        "offboarding",
        body.itemId,
        body.isDone
      );
      return NextResponse.json({ item: updated });
    } else if (action === "seed") {
      await HrmService.seedOffboardingChecklist(body.employeeId);
      return NextResponse.json({ success: true });
    } else if (action === "exit_interview") {
      const interview = await HrmService.recordExitInterview({
        employeeId: body.employeeId,
        reason: body.reason,
        feedback: body.feedback,
        rehireEligible: body.rehireEligible ?? true,
      });
      return NextResponse.json({ exitInterview: interview });
    } else if (action === "final_settlement") {
      const settlement = await HrmService.calculateAndPostFinalSettlement({
        employeeId: body.employeeId,
        proRatedSalary: Number(body.proRatedSalary) || 0,
        leaveEncashmentDays: Number(body.leaveEncashmentDays) || 0,
        dailyRate: Number(body.dailyRate) || 0,
        advanceDeduction: Number(body.advanceDeduction) || 0,
        expenseAdjustment: Number(body.expenseAdjustment) || 0,
        disbursingAccountCode: body.disbursingAccountCode,
        settledBy: body.settledBy || "Chief Accountant",
      });
      return NextResponse.json({ settlement });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
