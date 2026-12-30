export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/apiError";
import { prisma } from "@/lib/prisma";
import { PAYROLL_DISBURSE_EMPLOYEE_SELECT, PAYROLL_EMPLOYEE_SELECT, PAYROLL_SLIP_EMPLOYEE_SELECT, PayrollService } from "@/lib/services/PayrollService";
import { actorHasPermission } from "@/lib/auth/erpActor";
import { AuditService } from "@/lib/services/AuditService";
import { requirePermission } from "@/lib/auth/erpActor";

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
    const disburseGate = requirePermission(req, "hrm.payroll_disburse");
    if (gate.error && disburseGate.error) {
      return gate.error;
    }
    // H1 (deep audit 2026-12-16): disburse-only holders (cashier) see
    // approved runs with employee name + net amounts only — no CNIC,
    // bank, salary, tax/EOBI, and no draft runs or employee directory.
    const payrollStaff = !gate.error;
    const actor = payrollStaff ? gate.actor : disburseGate.actor;
    // Single printed payslip: the ONLY bulk-free path that returns
    // CNIC/bank, payroll staff only, audited (Pass4-12 P2).
    const payslipId = new URL(req.url).searchParams.get("payslipId");
    if (payslipId) {
      if (!payrollStaff) {
        return NextResponse.json({ error: "Only payroll staff can open a full payslip." }, { status: 403 });
      }
      const slip = await prisma.payslip.findUnique({
        where: { id: payslipId },
        include: {
          employee: { select: PAYROLL_SLIP_EMPLOYEE_SELECT },
          payrollRun: { select: { id: true, period: true, status: true, periodStart: true, periodEnd: true, options: true } },
        },
      });
      if (!slip) return NextResponse.json({ error: "Payslip not found." }, { status: 404 });
      await AuditService.logActivity({
        actorName: actor.name, actorRole: actor.role, actorId: actor.id,
        category: "EXPORT", action: "PAYSLIP_VIEWED",
        target: `Payslip: ${slip.id}`, metadata: { employeeId: slip.employeeId },
      });
      return NextResponse.json({ payslip: slip, payrollRun: slip.payrollRun });
    }
    const employeeSelect = payrollStaff ? PAYROLL_EMPLOYEE_SELECT : PAYROLL_DISBURSE_EMPLOYEE_SELECT;
    const [runs, employees] = await Promise.all([
      prisma.payrollRun.findMany({
        where: payrollStaff ? undefined : { status: { in: ["Approved", "Paid", "Disbursing"] } },
        include: {
          payslips: {
            include: { employee: { select: employeeSelect } },
            orderBy: { createdAt: "asc" },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      payrollStaff
        ? prisma.employee.findMany({
            where: { active: true },
            select: PAYROLL_EMPLOYEE_SELECT,
            orderBy: { name: "asc" },
          })
        : Promise.resolve([]),
    ]);
    if (!payrollStaff) {
      // Strip deduction/gross detail from slips; net is what cashier pays.
      for (const run of runs as any[]) {
        for (const slip of run.payslips) {
          for (const k of ["grossSalary", "advanceDeduction", "fineDeduction", "absentDeduction",
            "leaveDeduction", "taxDeduction", "eobiDeduction", "employerEobi", "expenseAdjustment"])
            delete slip[k];
        }
        delete run.options;
      }
      return NextResponse.json({ runs, employees });
    }
    void actor;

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

    return NextResponse.json({ runs, employees });
  } catch (err: any) {
    return apiErrorResponse(err, "/api/hrm/payroll");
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

    const periodInput = {
      year: typeof body.year === "number" ? body.year : undefined,
      month: typeof body.month === "number" ? body.month : undefined,
      period: typeof period === "string" ? period : undefined,
    };
    const options =
      body.options && typeof body.options === "object" ? body.options : null;

    const auditPayroll = async (act: string, target: string, metadata: any = {}) => {
      await AuditService.logActivity({
        actorName: gate.actor.name, actorRole: gate.actor.role, actorId: gate.actor.id,
        category: "DATA_MUTATION", action: act, target, metadata,
      });
    };
    switch (action) {
      case "preview": {
        const preview = await PayrollService.previewDraft(periodInput, options);
        if (options && Object.keys(options).length)
          await auditPayroll("PAYROLL_PREVIEW_OVERRIDE", "Payroll: preview", { options });
        return NextResponse.json(preview);
      }

      case "calculate_draft": {
        const run = await PayrollService.createDraftRun(
          periodInput,
          Boolean(overwrite),
          options,
          { id: gate.actor.id, name: gate.actor.name }
        );
        await auditPayroll("PAYROLL_DRAFT_CREATED", `PayrollRun: ${run.id}`, {
          period: (run as any).period, overwrite: Boolean(overwrite),
          overrideOptions: options && Object.keys(options).length ? options : null,
        });
        return NextResponse.json(run, { status: 201 });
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
        });
        await auditPayroll("PAYROLL_PAYSLIP_EDITED", `Payslip: ${String(body.payslipId || "")}`, {
          changedFields: ["grossSalary", "advanceDeduction", "fineDeduction", "absentDeduction",
            "leaveDeduction", "taxDeduction", "eobiDeduction", "expenseAdjustment"]
            .filter((k) => body[k] !== undefined),
        });
        return NextResponse.json(run);
      }

      case "update_payroll_setup": {
        const employees = await PayrollService.updatePayrollSetup(body.rows);
        await auditPayroll("PAYROLL_SETUP_UPDATED", "Payroll: setup", {
          rows: Array.isArray(body.rows) ? body.rows.length : 0,
        });
        return NextResponse.json({ employees });
      }

      case "delete_draft": {
        const run = await PayrollService.deleteDraftRun(runId);
        await auditPayroll("PAYROLL_DRAFT_DELETED", `PayrollRun: ${runId}`);
        return NextResponse.json(run);
      }

      case "approve": {
        const run = await PayrollService.approveRun(runId, gate.actor.name, gate.actor.id);
        await auditPayroll("PAYROLL_APPROVED", `PayrollRun: ${runId}`);
        return NextResponse.json(run);
      }

      case "disburse": {
        // Step 2: Dr Salaries Payable / Cr the chosen bank or cash account (default: payroll_net_disbursing).
        const run = await PayrollService.disburseRun(runId, {
          paidFromAccountCode: typeof body.paidFromAccountCode === "string" && body.paidFromAccountCode.trim() ? body.paidFromAccountCode.trim() : null,
          paidBy: gate.actor.name,
          paidById: gate.actor.id,
        });
        await auditPayroll("PAYROLL_DISBURSED", `PayrollRun: ${runId}`);
        return NextResponse.json(run);
      }

      default:
        return NextResponse.json({ error: `Unknown payroll action: ${action}` }, { status: 400 });
    }
  } catch (err: any) {
    return apiErrorResponse(err, "/api/hrm/payroll");
  }
}
