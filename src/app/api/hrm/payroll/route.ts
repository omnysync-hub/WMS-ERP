export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/apiError";
import { prisma } from "@/lib/prisma";
import { PAYROLL_EMPLOYEE_SELECT, PayrollService } from "@/lib/services/PayrollService";
import { requirePermission } from "@/lib/auth/erpActor";
import {
  branchAccessResponse,
  canAccessBranchId,
  scopeForActor,
  withBranch,
  type BranchScope,
} from "@/lib/payrollBranchScope";

/**
 * Branch view of a run: a branch-locked user opening a consolidated
 * (Super Admin, all-branch) run sees only their own branch's payslips,
 * with totals recomputed over those slips — never other branches' pay.
 */
function filterRunForScope(run: any, scope: BranchScope) {
  if (!run || scope.mode === "all" || !Array.isArray(run.payslips)) return run;
  const payslips = run.payslips.filter((slip: any) =>
    canAccessBranchId(scope, slip.branchId ?? slip.employee?.branchId)
  );
  if (payslips.length === run.payslips.length) return run;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    ...run,
    payslips,
    totalGross: r2(payslips.reduce((a: number, x: any) => a + x.grossSalary, 0)),
    totalNet: r2(payslips.reduce((a: number, x: any) => a + x.netSalary, 0)),
    totalDeductions: r2(
      payslips.reduce(
        (a: number, x: any) =>
          a +
          x.advanceDeduction +
          (x.fineDeduction || 0) +
          (x.absentDeduction || 0) +
          (x.leaveDeduction || 0) +
          (x.taxDeduction || 0) +
          (x.eobiDeduction || 0) -
          (x.expenseAdjustment || 0),
        0
      )
    ),
  };
}

/**
 * Payroll payload (2026-12-10 rebuild).
 *
 * Attendance reaches the screens ONLY through the snapshot frozen on
 * each Payslip at draft generation (presentDays / absentDays /
 * leaveDays / punchCount). The old payload merged "latest 60 punches
 * ever" into employee.attendanceLogs and the UI counted that array —
 * which is exactly how generated drafts showed "0 verified punches"
 * for everyone (the create-draft response never carried the merge).
 * No attendanceLogs / leaveRequests are shipped here any more.
 */
export async function GET(req: NextRequest) {
  try {
    // Read access: payroll staff (hrm.payroll) or salary-disbursement staff
    // (hrm.payroll_disburse, e.g. cashier) who must see approved runs to pay them.
    const gate = requirePermission(req, "hrm.payroll");
    if (gate.error && requirePermission(req, "hrm.payroll_disburse").error) {
      return gate.error;
    }
    const scoped = await scopeForActor(req, gate.actor as never);
    if (scoped.error) return scoped.error;
    const scope = scoped.scope;
    const [runsRaw, employees] = await Promise.all([
      prisma.payrollRun.findMany({
        // Own branch's runs, plus consolidated runs containing this
        // branch's payslips (payslips are filtered below).
        where:
          scope.mode === "all"
            ? {}
            : {
                OR: [
                  withBranch({}, scope),
                  { payslips: { some: withBranch({}, scope) } },
                ],
              },
        include: {
          payslips: {
            where: withBranch({}, scope),
            include: { employee: { select: PAYROLL_EMPLOYEE_SELECT } },
            orderBy: { createdAt: "asc" },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.employee.findMany({
        where: withBranch({ active: true }, scope),
        select: PAYROLL_EMPLOYEE_SELECT,
        orderBy: { name: "asc" },
      }),
    ]);

    const runs = runsRaw.map((run) => filterRunForScope(run, scope));
    // For Draft runs, attach each slip's outstanding advance / active fine
    // totals so the edit screen can warn when an edited deduction exceeds
    // what actually exists to recover.
    const draftEmployeeIds = new Set<string>();
    for (const run of runs) {
      if (run.status !== "Draft") continue;
      for (const slip of run.payslips) draftEmployeeIds.add(slip.employeeId);
    }
    if (draftEmployeeIds.size > 0) {
      const ids = Array.from(draftEmployeeIds);
      const [advances, fines] = await Promise.all([
        prisma.employeeAdvance.findMany({
          where: { employeeId: { in: ids }, status: "approved" },
          select: { employeeId: true, amount: true },
        }),
        prisma.employeeFine.findMany({
          where: { employeeId: { in: ids }, status: "active" },
          select: { employeeId: true, amount: true, fineDate: true },
        }),
      ]);
      const advanceBy = new Map<string, number>();
      for (const a of advances) {
        advanceBy.set(a.employeeId, (advanceBy.get(a.employeeId) || 0) + a.amount);
      }
      for (const run of runs) {
        if (run.status !== "Draft") continue;
        for (const slip of run.payslips as any[]) {
          slip.outstandingAdvance =
            Math.round((advanceBy.get(slip.employeeId) || 0) * 100) / 100;
          slip.activeFinesTotal =
            Math.round(
              fines
                .filter(
                  (f) =>
                    f.employeeId === slip.employeeId &&
                    (!run.periodEnd || f.fineDate <= run.periodEnd)
                )
                .reduce((sum, f) => sum + f.amount, 0) * 100
            ) / 100;
        }
      }
    }

    return NextResponse.json({
      runs,
      employees,
      branchId: scope.mode === "one" ? scope.branchId : null,
    });
  } catch (err: any) {
    return branchAccessResponse(err) ?? apiErrorResponse(err, "/api/hrm/payroll");
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { action, period, runId, overwrite } = body;

    // Separation of duties: creating/approving a payroll run is hrm.payroll
    // (accountant); paying the salaries out is hrm.payroll_disburse (cashier).
    const gate = requirePermission(
      req,
      action === "disburse" ? "hrm.payroll_disburse" : "hrm.payroll"
    );
    if (gate.error) return gate.error;
    const scoped = await scopeForActor(req, gate.actor as never);
    if (scoped.error) return scoped.error;
    const scope = scoped.scope;

    const periodInput = {
      year: typeof body.year === "number" ? body.year : undefined,
      month: typeof body.month === "number" ? body.month : undefined,
      period: typeof period === "string" ? period : undefined,
    };
    const options =
      body.options && typeof body.options === "object" ? body.options : null;

    switch (action) {
      case "preview": {
        const preview = await PayrollService.previewDraft(periodInput, options, scope);
        return NextResponse.json(preview);
      }

      case "calculate_draft": {
        const run = await PayrollService.createDraftRun(
          periodInput,
          Boolean(overwrite),
          options,
          scope
        );
        return NextResponse.json(filterRunForScope(run, scope), { status: 201 });
      }

      case "update_payslip": {
        const run = await PayrollService.updatePayslip(String(body.payslipId || ""), {
          grossSalary: body.grossSalary,
          advanceDeduction: body.advanceDeduction,
          fineDeduction: body.fineDeduction,
          absentDeduction: body.absentDeduction,
          leaveDeduction: body.leaveDeduction,
          taxDeduction: body.taxDeduction,
          eobiDeduction: body.eobiDeduction,
          expenseAdjustment: body.expenseAdjustment,
          note: body.note,
        }, scope);
        return NextResponse.json(filterRunForScope(run, scope));
      }

      case "update_payroll_setup": {
        const employees = await PayrollService.updatePayrollSetup(body.rows, scope);
        return NextResponse.json({ employees });
      }

      case "delete_draft": {
        const run = await PayrollService.deleteDraftRun(runId, scope);
        return NextResponse.json(run);
      }

      case "approve": {
        const run = await PayrollService.approveRun(runId, gate.actor.name, scope);
        return NextResponse.json(run);
      }

      case "disburse": {
        // Step 2: Dr Salaries Payable / Cr the chosen bank or cash account (default: payroll_net_disbursing).
        const run = await PayrollService.disburseRun(runId, {
          paidFromAccountCode: typeof body.paidFromAccountCode === "string" && body.paidFromAccountCode.trim() ? body.paidFromAccountCode.trim() : null,
          paidBy: gate.actor.name,
        }, scope);
        return NextResponse.json(filterRunForScope(run, scope));
      }

      default:
        return NextResponse.json({ error: `Unknown payroll action: ${action}` }, { status: 400 });
    }
  } catch (err: any) {
    return branchAccessResponse(err) ?? apiErrorResponse(err, "/api/hrm/payroll");
  }
}
