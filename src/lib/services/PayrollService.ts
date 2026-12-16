import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "./AccountsPostingService";
import { AccountMappingService } from "./AccountMappingService";
import { UnifiedAttendanceService } from "./UnifiedAttendanceService";
import {
  PayrollPeriod,
  capFineDeduction,
  computeAttendanceSnapshot,
  computeRunTotals,
  parsePeriodLabel,
  payrollPeriod,
  payslipNet,
} from "@/lib/payrollAttendance";
import {
  AbsentDeductionWorking,
  PayrollRunOptions,
  PayrollSettings,
  computeAbsentDeductions,
  computeEobi,
  computeMonthlyTax,
  effectivePayrollSettings,
} from "@/lib/payrollSettings";
import {
  getBranchAbsentSettingsMap,
  getPayrollSettings,
} from "@/lib/payrollSettingsServer";
import {
  assertBranchAccess,
  canAccessBranchId,
  stampForEmployee,
  withBranch,
  type BranchScope,
} from "@/lib/payrollBranchScope";

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Employee fields the payroll screens + printed slip need. */
export const PAYROLL_EMPLOYEE_SELECT = {
  id: true,
  name: true,
  role: true,
  designation: true,
  department: true,
  cnic: true,
  joinDate: true,
  bankName: true,
  bankAccountNumber: true,
  bankIban: true,
  salary: true,
  monthlyIncomeTax: true,
  eobiEmployeeShare: true,
  eobiEmployerShare: true,
  branchId: true,
} as const;

export interface PayrollDraftRow {
  employee: any;
  grossSalary: number;
  advanceDeduction: number;
  fineDeduction: number;
  absentDeduction: number;
  leaveDeduction: number;
  taxDeduction: number;
  eobiDeduction: number;
  employerEobi: number;
  expenseAdjustment: number;
  netSalary: number;
  presentDays: number;
  absentDays: number;
  /** Days of pay deducted for absence under the client-set formula. */
  absentDeductedDays: number;
  /** Formula working (grace/ratio/rounding) for preview + slip. */
  absentWorking: AbsentDeductionWorking;
  leaveDays: number;
  weeklyOffDays: number;
  punchCount: number;
  settledClaimIds: string[];
  /** Approved advances outstanding (for edit-screen warnings). */
  outstandingAdvance: number;
  /** Active fines due by period end (for edit-screen warnings). */
  activeFinesTotal: number;
  /** Set when this line cannot be generated as-is (e.g. tax/EOBI > salary). */
  error: string | null;
}

export class PayrollService {
  /** Resolve {year, month} or a legacy "November 2026" label to a period. */
  static resolvePeriod(input: {
    year?: number;
    month?: number;
    period?: string;
  }): PayrollPeriod {
    if (
      typeof input.year === "number" &&
      typeof input.month === "number" &&
      input.month >= 0 &&
      input.month <= 11
    ) {
      return payrollPeriod(input.year, input.month);
    }
    const parsed = input.period ? parsePeriodLabel(input.period) : null;
    if (parsed) return payrollPeriod(parsed.year, parsed.month);
    throw new Error(
      "Pick a payroll month and year (the period must be a calendar month, e.g. November 2026)."
    );
  }

  /**
   * Compute every draft line for a period WITHOUT persisting anything.
   * Preview and draft generation share this exact computation, so the
   * numbers HR reviews are the numbers that get frozen on the payslips —
   * including the period-bounded attendance snapshot (app + machine +
   * manual punches) that fixes the "0 verified punches" defect.
   */
  static async computeDraft(
    period: PayrollPeriod,
    options?: PayrollRunOptions | null,
    scope?: BranchScope | null
  ): Promise<{
    period: PayrollPeriod;
    settings: PayrollSettings;
    rows: PayrollDraftRow[];
    excluded: Array<{ id: string; name: string; role: string; department: string; reason: string }>;
    totals: { totalGross: number; totalDeductions: number; totalNet: number };
  }> {
    // Settings → Payroll defaults, merged with generation-time overrides.
    // Absent-deduction policy may be overridden per branch
    // (Branch.settings.payroll); every other policy stays company-wide.
    // A generation-time absent toggle still wins over the branch policy
    // for this run only, exactly as it wins over the company default.
    const companySettings = await getPayrollSettings();
    const settings = effectivePayrollSettings(companySettings, options);
    const branchAbsentMap = await getBranchAbsentSettingsMap(companySettings);
    const absentSettingsFor = (branchId: string | null | undefined) =>
      effectivePayrollSettings(
        branchAbsentMap.get(branchId ?? null) ?? companySettings,
        options
      );
    const allActive = await prisma.employee.findMany({
      where: scope ? withBranch({ active: true }, scope) : { active: true },
      select: PAYROLL_EMPLOYEE_SELECT,
      orderBy: { name: "asc" },
    });
    // Only salaried staff get a payslip; salary-less staff are listed as
    // excluded with the reason instead of silently disappearing (the old
    // preview said 95 eligible, the draft quietly contained 78).
    const employees = allActive.filter((e) => e.salary > 0);
    const excluded = allActive
      .filter((e) => !(e.salary > 0))
      .map((e) => ({
        id: e.id,
        name: e.name,
        role: e.role,
        department: e.department,
        reason: "No salary set — set it in Payroll Setup to include this employee.",
      }));

    const ids = employees.map((e) => e.id);
    const [advances, fines, punches, leaveRows, holidayRows] = await Promise.all([
      prisma.employeeAdvance.findMany({
        where: { employeeId: { in: ids }, status: "approved" },
        select: { employeeId: true, amount: true },
      }),
      prisma.employeeFine.findMany({
        where: { employeeId: { in: ids }, status: "active", fineDate: { lte: period.end } },
        select: { employeeId: true, amount: true },
      }),
      UnifiedAttendanceService.getUnifiedPunches({
        employeeIds: ids,
        start: period.start,
        end: period.end,
      }),
      prisma.leaveRequest.findMany({
        where: {
          employeeId: { in: ids },
          status: "Approved",
          startDate: { lte: period.end },
          endDate: { gte: period.start },
        },
        select: { employeeId: true, startDate: true, endDate: true },
      }),
      prisma.companyHoliday.findMany({
        where: { date: { gte: period.start, lte: period.end } },
        select: { date: true },
      }),
    ]);

    const sumByEmployee = (rows: Array<{ employeeId: string; amount: number }>) => {
      const map = new Map<string, number>();
      for (const r of rows) map.set(r.employeeId, r2((map.get(r.employeeId) || 0) + r.amount));
      return map;
    };
    const advanceByEmployee = sumByEmployee(advances);
    const finesByEmployee = sumByEmployee(fines);

    const punchesByEmployee = new Map<string, Date[]>();
    for (const p of punches) {
      const list = punchesByEmployee.get(p.employeeId);
      if (list) list.push(p.timestamp);
      else punchesByEmployee.set(p.employeeId, [p.timestamp]);
    }
    const leavesByEmployee = new Map<string, Array<{ startDate: Date; endDate: Date }>>();
    for (const lr of leaveRows) {
      const list = leavesByEmployee.get(lr.employeeId);
      if (list) list.push(lr);
      else leavesByEmployee.set(lr.employeeId, [lr]);
    }
    const holidayDates = holidayRows.map((h) => h.date);

    const rows: PayrollDraftRow[] = [];
    for (const emp of employees) {
      const gross = emp.salary;
      const outstandingAdvance = advanceByEmployee.get(emp.id) || 0;
      // Pending advance deduction (cap % of salary from Settings, default 40)
      const advanceDeduction = r2(
        Math.min(outstandingAdvance, (gross * settings.advanceCapPercent) / 100)
      );

      // Net outstanding expense_owed after expense_paid clearances (LOGICS sections 4/6)
      let expenseAdj = 0;
      let settledClaimIds: string[] = [];
      if (emp.role === "technician") {
        // Remember exactly which carried-forward claims this payslip settles, so a claim added
        // after the payslip is worked out is not marked paid at disbursement.
        const accrued = await prisma.jobExpenseClaim.findMany({
          where: { technicianId: emp.id, status: { in: ["pending", "partially_paid"] }, accruedAt: { not: null } },
          select: { id: true },
        });
        settledClaimIds = accrued.map((c) => c.id);
        const expenseEntries = await prisma.technicianLedgerEntry.findMany({
          where: {
            technicianId: emp.id,
            type: { in: ["expense_owed", "expense_paid"] },
          },
        });
        let owed = 0;
        let paid = 0;
        for (const entry of expenseEntries) {
          if (entry.type === "expense_owed") owed += entry.amount;
          else paid += entry.amount;
        }
        expenseAdj = Math.max(0, r2(owed - paid));
      }

      // Attendance snapshot first: absent/leave deductions derive from it.
      const snapshot = computeAttendanceSnapshot({
        period,
        joinDate: emp.joinDate,
        punchTimestamps: punchesByEmployee.get(emp.id) || [],
        leaveRanges: leavesByEmployee.get(emp.id) || [],
        holidayDates,
        weeklyOffDay: settings.weeklyOffDay,
      });
      const { absentDeduction, leaveDeduction, working: absentWorking } =
        computeAbsentDeductions({
          gross,
          absentDays: snapshot.absentDays,
          leaveDays: snapshot.leaveDays,
          daysInMonth: period.daysInMonth,
          settings: absentSettingsFor(emp.branchId),
        });

      // Statutory deductions (Accounts Linking #3): WHT on salary (Sec 149)
      // and EOBI / PESSI. Modes from Settings → Payroll: manual amounts
      // (Payroll Setup), auto tax slabs, fixed/% EOBI.
      const taxDeduction =
        settings.taxMode === "slab"
          ? computeMonthlyTax(gross, settings.taxSlabs)
          : Math.max(0, r2(emp.monthlyIncomeTax || 0));
      const eobi = computeEobi(gross, settings, {
        employee: emp.eobiEmployeeShare || 0,
        employer: emp.eobiEmployerShare || 0,
      });
      const eobiDeduction = eobi.employee;
      const employerEobi = eobi.employer;

      // Staff fines due by period end, capped so net never goes below 0;
      // the remainder stays active for the next cycle.
      const activeFinesTotal = finesByEmployee.get(emp.id) || 0;
      const fineDeduction = capFineDeduction({
        gross,
        advanceDeduction,
        taxDeduction,
        eobiDeduction,
        expenseAdjustment: expenseAdj,
        finesTotal: activeFinesTotal,
        absentDeduction,
        leaveDeduction,
        fineCapPercent: settings.fineCapPercent,
      });

      const net = payslipNet({
        grossSalary: gross,
        advanceDeduction,
        fineDeduction,
        absentDeduction,
        leaveDeduction,
        taxDeduction,
        eobiDeduction,
        expenseAdjustment: expenseAdj,
      });
      const error =
        net < 0
          ? `${emp.name}: deductions exceed the salary (net would be PKR ${net}). Fix the tax / EOBI figures in Payroll Setup.`
          : null;

      rows.push({
        employee: emp,
        grossSalary: gross,
        advanceDeduction,
        fineDeduction,
        absentDeduction,
        leaveDeduction,
        taxDeduction,
        eobiDeduction,
        employerEobi,
        expenseAdjustment: expenseAdj,
        netSalary: net,
        presentDays: snapshot.presentDays,
        absentDays: snapshot.absentDays,
        absentDeductedDays: absentWorking.deductedDays,
        absentWorking,
        leaveDays: snapshot.leaveDays,
        weeklyOffDays: snapshot.weeklyOffDays,
        punchCount: snapshot.punchCount,
        settledClaimIds: expenseAdj > 0 ? settledClaimIds : [],
        outstandingAdvance,
        activeFinesTotal,
        error,
      });
    }

    return {
      period,
      // Preview shows the selected branch's effective absent policy;
      // a consolidated (all-branch) preview shows the company policy
      // and each row was still computed with its own branch's policy.
      settings:
        scope?.mode === "one" ? absentSettingsFor(scope.branchId) : settings,
      rows,
      excluded,
      totals: computeRunTotals(rows),
    };
  }

  /** Preview payload for the create-draft drawer (nothing persisted). */
  static async previewDraft(
    input: { year?: number; month?: number; period?: string },
    options?: PayrollRunOptions | null,
    scope?: BranchScope | null
  ) {
    const period = this.resolvePeriod(input);
    const { rows, excluded, totals, settings } = await this.computeDraft(
      period,
      options,
      scope
    );
    const existing = await this.findOverlappingRun(period.label, scope);
    return {
      period: period.label,
      periodStart: period.start,
      periodEnd: period.end,
      existingRun: existing
        ? { id: existing.id, status: existing.status, branchId: existing.branchId }
        : null,
      branchId: scope?.mode === "one" ? scope.branchId : null,
      settings,
      effectiveOptions: {
        absentDeductionEnabled: settings.absentDeductionEnabled,
        absentDeductionMode: settings.absentDeductionMode,
        taxMode: settings.taxMode,
        eobiMode: settings.eobiMode,
      },
      rows: rows.map(({ settledClaimIds, ...row }) => row),
      excluded,
      totals,
    };
  }

  /**
   * The existing run for a period that overlaps this scope, if any.
   * Payroll is per branch: each branch may hold its own run for the
   * same period, and a Super Admin "all" run is one consolidated run
   * (branchId null) covering every branch. A consolidated/legacy run
   * overlaps a branch scope when it contains that branch's payslips;
   * an "all" scope overlaps every run for the period (generating a
   * consolidated draft on top of branch drafts would double-pay).
   */
  static async findOverlappingRun(
    periodLabel: string,
    scope?: BranchScope | null
  ) {
    const runs = await prisma.payrollRun.findMany({
      where: { period: periodLabel },
      include: {
        payslips: {
          select: {
            branchId: true,
            employee: { select: { branchId: true } },
          },
        },
      },
      orderBy: { createdAt: "asc" },
    });
    if (!scope || scope.mode === "all") return runs[0] ?? null;
    for (const run of runs) {
      if (run.branchId === scope.branchId) return run;
      if (
        run.branchId === null &&
        run.payslips.some((slip) =>
          canAccessBranchId(scope, slip.branchId ?? slip.employee.branchId)
        )
      ) {
        return run;
      }
    }
    return null;
  }

  /** Branch stamp for a run created in this scope (null = consolidated). */
  private static runBranchId(scope?: BranchScope | null): string | null {
    return scope?.mode === "one" ? scope.branchId : null;
  }

  /**
   * Run-level mutations (approve / disburse / delete) require the WHOLE
   * run to be inside the actor's branches: a branch admin must never
   * approve or pay a consolidated run containing other branches' slips.
   */
  private static assertRunInScope(
    scope: BranchScope | null | undefined,
    run: {
      branchId?: string | null;
      payslips?: Array<{
        branchId?: string | null;
        employee?: { branchId?: string | null } | null;
      }>;
    }
  ) {
    if (!scope || scope.mode === "all") return;
    if (run.branchId) assertBranchAccess(scope, run.branchId, "This payroll run");
    for (const slip of run.payslips ?? []) {
      assertBranchAccess(
        scope,
        slip.branchId ?? slip.employee?.branchId,
        "This payroll run (it contains another branch's payslips)"
      );
    }
  }

  /**
   * Calculate a draft payroll run for a calendar month, freezing the
   * attendance snapshot + fine deduction on every payslip.
   */
  static async createDraftRun(
    input: { year?: number; month?: number; period?: string } | string,
    overwrite = false,
    options?: PayrollRunOptions | null,
    scope?: BranchScope | null
  ) {
    const period = this.resolvePeriod(
      typeof input === "string" ? { period: input } : input
    );
    const runBranchId = this.runBranchId(scope);
    const existing = await this.findOverlappingRun(period.label, scope);
    if (existing) {
      if (existing.status !== "Draft") {
        throw new Error(`Payroll run for period '${period.label}' already exists with status '${existing.status}'.`);
      }
      if (!overwrite) {
        throw new Error(`A draft payroll run for '${period.label}' already exists. You can review it or delete it to recalculate.`);
      }
      // Only this scope's own draft may be overwritten: a consolidated
      // draft (branchId null, other branches' slips inside) or another
      // branch's draft must be discarded by its owner / Super Admin.
      const ownDraft =
        existing.branchId === runBranchId &&
        (!scope ||
          scope.mode === "all" ||
          existing.payslips.every((slip) =>
            canAccessBranchId(scope, slip.branchId ?? slip.employee.branchId)
          ));
      if (!ownDraft) {
        throw new Error(
          `A draft payroll run for '${period.label}' already exists for another branch (or as a consolidated run). Discard that draft first, then recalculate.`
        );
      }
      // Clean up previous draft run (fines/advances are untouched: they
      // only flip at disbursement, so recalculating is always safe).
      await prisma.payrollRun.delete({ where: { id: existing.id } });
    }

    const { rows, totals, settings } = await this.computeDraft(
      period,
      options,
      scope
    );
    // Payslip branch stamp = the employee's own branch (Main fallback
    // for legacy employees), never the viewer's selected branch.
    const slipBranchByEmployee = new Map<string, string | null>();
    for (const row of rows) {
      if (!slipBranchByEmployee.has(row.employee.id)) {
        slipBranchByEmployee.set(
          row.employee.id,
          (await stampForEmployee(row.employee.branchId)) ?? runBranchId
        );
      }
    }
    const errored = rows.filter((r) => r.error);
    if (errored.length > 0) {
      throw new Error(errored.map((r) => r.error).join(" "));
    }

    const run = await prisma.payrollRun.create({
      data: {
        branchId: runBranchId,
        period: period.label,
        periodStart: period.start,
        periodEnd: period.end,
        // Effective options snapshot: this run stays explainable even if
        // Settings change later.
        options: { ...settings, branchId: runBranchId } as any,
        status: "Draft",
        totalGross: totals.totalGross,
        totalDeductions: totals.totalDeductions,
        totalNet: totals.totalNet,
        payslips: {
          create: rows.map((row) => ({
            branchId: slipBranchByEmployee.get(row.employee.id) ?? runBranchId,
            employeeId: row.employee.id,
            grossSalary: row.grossSalary,
            advanceDeduction: row.advanceDeduction,
            fineDeduction: row.fineDeduction,
            absentDeduction: row.absentDeduction,
            leaveDeduction: row.leaveDeduction,
            taxDeduction: row.taxDeduction,
            eobiDeduction: row.eobiDeduction,
            employerEobi: row.employerEobi,
            expenseAdjustment: row.expenseAdjustment,
            netSalary: row.netSalary,
            presentDays: row.presentDays,
            absentDays: row.absentDays,
            leaveDays: row.leaveDays,
            weeklyOffDays: row.weeklyOffDays,
            punchCount: row.punchCount,
            settledClaimIds: row.settledClaimIds,
            status: "generated",
          })),
        },
      },
      include: {
        payslips: { include: { employee: { select: PAYROLL_EMPLOYEE_SELECT } } },
      },
    });

    return run;
  }

  /**
   * Edit one payslip line of a DRAFT run (client ask 2026-12-10: "how can
   * I edit slips"). Approved/Paid runs are locked — their accrual is
   * already posted. Net + run totals are recomputed server-side from the
   * lines. Advance/fine amounts edited here are honoured at disbursement
   * by the same remainder logic (never recover more than was deducted,
   * never mark more than exists).
   */
  static async updatePayslip(
    payslipId: string,
    fields: {
      grossSalary?: number;
      advanceDeduction?: number;
      fineDeduction?: number;
      absentDeduction?: number;
      leaveDeduction?: number;
      taxDeduction?: number;
      eobiDeduction?: number;
      expenseAdjustment?: number;
      note?: string | null;
    },
    scope?: BranchScope | null
  ) {
    const slip = await prisma.payslip.findUnique({
      where: { id: payslipId },
      include: {
        payrollRun: { select: { id: true, status: true, branchId: true } },
        employee: { select: { branchId: true } },
      },
    });
    if (!slip) throw new Error("Payslip not found");
    assertBranchAccess(
      scope,
      slip.branchId ?? slip.employee.branchId,
      "This payslip"
    );
    if (slip.payrollRun.status !== "Draft") {
      throw new Error(
        `This payroll is ${slip.payrollRun.status} and locked. Only Draft slips can be edited — discard and regenerate, or adjust in the next cycle.`
      );
    }

    const amount = (value: number | undefined, current: number, label: string) => {
      if (value === undefined) return current;
      const n = r2(Number(value));
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`${label} must be a number of 0 or more.`);
      }
      return n;
    };
    const next = {
      grossSalary: amount(fields.grossSalary, slip.grossSalary, "Gross salary"),
      advanceDeduction: amount(fields.advanceDeduction, slip.advanceDeduction, "Advance deduction"),
      fineDeduction: amount(fields.fineDeduction, slip.fineDeduction, "Fine deduction"),
      absentDeduction: amount(fields.absentDeduction, slip.absentDeduction, "Absent deduction"),
      leaveDeduction: amount(fields.leaveDeduction, slip.leaveDeduction, "Unpaid leave deduction"),
      taxDeduction: amount(fields.taxDeduction, slip.taxDeduction, "Income tax"),
      eobiDeduction: amount(fields.eobiDeduction, slip.eobiDeduction, "EOBI deduction"),
      expenseAdjustment: amount(fields.expenseAdjustment, slip.expenseAdjustment, "Expense offset"),
    };
    const net = payslipNet(next);
    if (net < 0) {
      throw new Error(`Deductions exceed the salary (net would be PKR ${net}). Reduce a deduction first.`);
    }

    return prisma.$transaction(async (tx) => {
      // Re-check Draft inside the transaction so an approval racing the
      // edit cannot leave edited lines under a posted accrual.
      const claimed = await tx.payrollRun.updateMany({
        where: { id: slip.payrollRunId, status: "Draft" },
        data: {},
      });
      if (claimed.count === 0) {
        throw new Error("This payroll is no longer a Draft. Refresh and retry.");
      }
      await tx.payslip.update({
        where: { id: payslipId },
        data: {
          ...next,
          netSalary: net,
          ...(fields.note !== undefined
            ? { note: fields.note?.trim() ? fields.note.trim() : null }
            : {}),
        },
      });
      const slips = await tx.payslip.findMany({ where: { payrollRunId: slip.payrollRunId } });
      const totals = computeRunTotals(slips);
      return tx.payrollRun.update({
        where: { id: slip.payrollRunId },
        data: totals,
        include: {
          payslips: { include: { employee: { select: PAYROLL_EMPLOYEE_SELECT } } },
        },
      });
    });
  }

  /**
   * Payroll Setup bulk save: salary + monthly tax/EOBI figures for many
   * employees in one screen (they were previously buried one-by-one in
   * Edit Employee, so every slip showed PKR 0 tax/EOBI).
   */
  static async updatePayrollSetup(
    rows: Array<{
      employeeId: string;
      salary?: number;
      monthlyIncomeTax?: number;
      eobiEmployeeShare?: number;
      eobiEmployerShare?: number;
    }>,
    scope?: BranchScope | null
  ) {
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error("No payroll setup rows to save.");
    }
    const clean = rows.map((row) => {
      const num = (v: number | undefined, label: string) => {
        if (v === undefined) return undefined;
        const n = r2(Number(v));
        if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be 0 or more.`);
        return n;
      };
      return {
        employeeId: String(row.employeeId || ""),
        salary: num(row.salary, "Salary"),
        monthlyIncomeTax: num(row.monthlyIncomeTax, "Monthly income tax"),
        eobiEmployeeShare: num(row.eobiEmployeeShare, "EOBI employee share"),
        eobiEmployerShare: num(row.eobiEmployerShare, "EOBI employer share"),
      };
    });
    if (scope && scope.mode === "one") {
      const targets = await prisma.employee.findMany({
        where: { id: { in: clean.map((r) => r.employeeId) } },
        select: { id: true, branchId: true },
      });
      if (targets.length !== new Set(clean.map((r) => r.employeeId)).size) {
        throw new Error("One or more employees were not found.");
      }
      for (const target of targets) {
        assertBranchAccess(scope, target.branchId, "This employee");
      }
    }
    await prisma.$transaction(
      clean.map((row) =>
        prisma.employee.update({
          where: { id: row.employeeId },
          data: {
            ...(row.salary !== undefined ? { salary: row.salary } : {}),
            ...(row.monthlyIncomeTax !== undefined
              ? { monthlyIncomeTax: row.monthlyIncomeTax }
              : {}),
            ...(row.eobiEmployeeShare !== undefined
              ? { eobiEmployeeShare: row.eobiEmployeeShare }
              : {}),
            ...(row.eobiEmployerShare !== undefined
              ? { eobiEmployerShare: row.eobiEmployerShare }
              : {}),
          },
        })
      )
    );
    return prisma.employee.findMany({
      where: scope ? withBranch({ active: true }, scope) : { active: true },
      select: PAYROLL_EMPLOYEE_SELECT,
      orderBy: { name: "asc" },
    });
  }

  /**
   * Approve payroll run
   */
  static async approveRun(payrollRunId: string, approverName: string, scope?: BranchScope | null) {
    const run = await prisma.payrollRun.findUnique({
      where: { id: payrollRunId },
      include: { payslips: { include: { employee: true } } },
    });
    if (!run) throw new Error("Payroll run not found");
    this.assertRunInScope(scope, run);
    if (run.status !== "Draft") {
      throw new Error(`Only Draft runs can be approved. Current status: ${run.status}`);
    }

    // Step 1 (Payroll Run): the salary cost is booked and the net pay
    // becomes a liability — one accrual journal per branch (a journal
    // never mixes branches; each branch's lines resolve in its own COA).
    const accrualByBranch = await this.buildAccrualLinesByBranch(run.payslips, run.branchId);
    return prisma.$transaction(async (tx) => {
      const claimed = await tx.payrollRun.updateMany({
        where: { id: payrollRunId, status: "Draft" },
        data: { status: "Approved", approvedBy: approverName, approvedAt: new Date() },
      });
      if (claimed.count === 0) throw new Error("Payroll run is no longer a Draft. Refresh and retry.");
      for (const [branchId, lines] of accrualByBranch) {
        if (lines.length < 2) continue;
        await AccountsPostingService.post({
          memo: `Payroll run ${run.period}: salaries accrued to Salaries Payable`,
          refType: "payroll_accrual",
          refId: run.id,
          postedBy: approverName,
          idempotencyKey:
            accrualByBranch.size === 1
              ? `payroll_accrual:${run.id}`
              : `payroll_accrual:${run.id}:${branchId ?? "main"}`,
          lines,
          tx,
        });
      }
      return tx.payrollRun.findUnique({ where: { id: payrollRunId } });
    }, { maxWait: 10000, timeout: 30000 });
  }

  /**
   * Step 1 voucher ("Accounts Linking" #3):
   *   Dr 52104 Technician Wages (technicians) / Dr 61101 Office Salaries (everyone else)   gross
   *   Dr 61102 EOBI Employer Share                                                         employer EOBI
   *   Dr 21103 Technician Payable                                                          expense claims paid via salary
   *     Cr 21106 Salaries Payable   net pay
   *     Cr 21204 WHT - Salaries     income tax deducted
   *     Cr 21205 EOBI / PESSI       employee + employer EOBI
   *     Cr 11202 Advances           advance recovered
   *     Cr 42103 Staff Fine Income  fines deducted (2026-12-10)
   */
  /**
   * Accrual lines grouped by payslip branch (slip stamp, else employee
   * branch, else the run branch). A single-branch run yields one group —
   * identical to the legacy single journal. A consolidated run yields one
   * balanced group per branch, each resolving accounts in that branch.
   */
  private static async buildAccrualLinesByBranch(
    payslips: Array<any>,
    runBranchId?: string | null
  ): Promise<Map<string | null, Awaited<ReturnType<typeof PayrollService.buildAccrualLines>>>> {
    const groups = new Map<string | null, any[]>();
    for (const slip of payslips) {
      const branchId: string | null =
        slip.branchId ?? slip.employee?.branchId ?? runBranchId ?? null;
      const group = groups.get(branchId) ?? [];
      group.push(slip);
      groups.set(branchId, group);
    }
    const result = new Map<string | null, Awaited<ReturnType<typeof PayrollService.buildAccrualLines>>>();
    for (const [branchId, slips] of groups) {
      result.set(branchId, await this.buildAccrualLines(slips, branchId));
    }
    return result;
  }

  private static async buildAccrualLines(
    payslips: Array<{
      employeeId: string;
      grossSalary: number;
      advanceDeduction: number;
      fineDeduction?: number;
      absentDeduction?: number;
      leaveDeduction?: number;
      taxDeduction: number;
      eobiDeduction: number;
      employerEobi: number;
      expenseAdjustment: number;
      netSalary: number;
      employee?: { role?: string | null } | null;
    }>,
    branchId?: string | null
  ) {
    type Slip = (typeof payslips)[number];
    const sum = (f: (s: Slip) => number, only?: (s: Slip) => boolean) =>
      r2(payslips.filter((s) => (only ? only(s) : true)).reduce((a, s) => a + (f(s) || 0), 0));
    const isTech = (s: Slip) => (s.employee?.role || "").toLowerCase() === "technician";

    // Salary expense is debited NET of absent/unpaid-leave deductions:
    // salary for days not worked was never earned, so it is not an
    // expense (the slip still shows full gross, then the deduction line).
    const earnedGross = (s: Slip) =>
      r2(s.grossSalary - (s.absentDeduction || 0) - (s.leaveDeduction || 0));
    const techGross = sum(earnedGross, isTech);
    const officeGross = sum(earnedGross, (s) => !isTech(s));
    const employerEobi = sum((s) => s.employerEobi);
    const net = sum((s) => s.netSalary);
    const wht = sum((s) => s.taxDeduction);
    const eobi = r2(sum((s) => s.eobiDeduction) + employerEobi);

    const role = (transactionType: string) =>
      AccountMappingService.resolveAccount({ transactionType, branchId });
    const lines: { accountId: string; debit: number; credit: number; partyType?: string; partyId?: string }[] = [];
    if (techGross > 0) lines.push({ accountId: (await role("payroll_technician_wages_expense")).id, debit: techGross, credit: 0 });
    if (officeGross > 0) lines.push({ accountId: (await role("payroll_salaries_expense")).id, debit: officeGross, credit: 0 });
    if (employerEobi > 0) lines.push({ accountId: (await role("payroll_eobi_employer_expense")).id, debit: employerEobi, credit: 0 });
    if (payslips.some((s) => s.expenseAdjustment > 0)) {
      const techPayable = await role("tech_expense_settlement_payable");
      for (const s of payslips) {
        if (s.expenseAdjustment > 0) {
          lines.push({ accountId: techPayable.id, debit: r2(s.expenseAdjustment), credit: 0, partyType: "technician", partyId: s.employeeId });
        }
      }
    }
    if (net > 0) lines.push({ accountId: (await role("payroll_salaries_payable")).id, debit: 0, credit: net });
    if (wht > 0) lines.push({ accountId: (await role("payroll_wht_payable")).id, debit: 0, credit: wht });
    if (eobi > 0) lines.push({ accountId: (await role("payroll_eobi_payable")).id, debit: 0, credit: eobi });
    if (payslips.some((s) => s.advanceDeduction > 0)) {
      const advAcc = await role("payroll_advance_deduction");
      for (const s of payslips) {
        if (s.advanceDeduction > 0) {
          lines.push({ accountId: advAcc.id, debit: 0, credit: r2(s.advanceDeduction), partyType: "employee", partyId: s.employeeId });
        }
      }
    }
    if (payslips.some((s) => (s.fineDeduction || 0) > 0)) {
      const fineAcc = await role("payroll_fine_income");
      for (const s of payslips) {
        if ((s.fineDeduction || 0) > 0) {
          lines.push({ accountId: fineAcc.id, debit: 0, credit: r2(s.fineDeduction || 0), partyType: "employee", partyId: s.employeeId });
        }
      }
    }
    return lines;
  }

  /**
   * Delete / discard a Draft payroll run. Advances and fines are untouched
   * (they only flip at disbursement), so discarding is always safe.
   */
  static async deleteDraftRun(payrollRunId: string, scope?: BranchScope | null) {
    const run = await prisma.payrollRun.findUnique({
      where: { id: payrollRunId },
      include: {
        payslips: {
          select: { branchId: true, employee: { select: { branchId: true } } },
        },
      },
    });
    if (!run) throw new Error("Payroll run not found");
    this.assertRunInScope(scope, run);
    if (run.status !== "Draft") {
      throw new Error(`Only Draft runs can be discarded. Current status: ${run.status}`);
    }

    return await prisma.payrollRun.delete({
      where: { id: payrollRunId },
    });
  }

  /**
   * Disburse & Pay payroll run:
   * Posts to Accounts Posting Engine:
   * Debit Salary Expense, Debit Tech Payable (expenseAdj), Credit Cash/Bank, Credit Advance Recovery
   * Journal lines are balanced explicitly: debits == credits.
   */
  static async disburseRun(payrollRunId: string, opts?: { paidFromAccountCode?: string | null; paidBy?: string }, scope?: BranchScope | null) {
    const run = await prisma.payrollRun.findUnique({
      where: { id: payrollRunId },
      include: { payslips: { include: { employee: true } } },
    });
    if (!run) throw new Error("Payroll run not found");
    this.assertRunInScope(scope, run);
    if (run.status !== "Approved") {
      throw new Error(`Payroll must be 'Approved' before disbursement. Current status: ${run.status}`);
    }

    // Step 2 (Payroll Payment): Dr 21106 Salaries Payable / Cr Bank or Cash.
    // Single-branch run (or all slips in one branch): payable + disbursing
    // cash resolve in that branch, cash strict. A consolidated run paid
    // centrally keeps the legacy mapped accounts — splitting its payment
    // per branch needs inter-branch clearing (not built; see report).
    const slipBranches = Array.from(
      new Set(
        run.payslips
          .map((slip: any) => slip.branchId ?? slip.employee?.branchId ?? null)
          .filter(Boolean) as string[]
      )
    );
    const disburseBranchId =
      run.branchId ?? (slipBranches.length === 1 ? slipBranches[0] : null);
    const salariesPayable = await AccountMappingService.resolveAccount({
      transactionType: "payroll_salaries_payable",
      branchId: disburseBranchId,
    });
    const bankAccount = opts?.paidFromAccountCode
      ? await AccountsPostingService.getCashBankAccountByCode(
          String(opts.paidFromAccountCode),
          prisma,
          disburseBranchId
        )
      : await AccountMappingService.resolveAccount({
          transactionType: "payroll_net_disbursing",
          branchId: disburseBranchId,
          branchStrict: Boolean(disburseBranchId),
        });
    // Runs approved before the two-step flow have no accrual yet: post Step 1 first.
    const accrual = await prisma.journalEntry.findFirst({
      where: { refType: "payroll_accrual", refId: run.id, status: "posted" },
      select: { id: true },
    });
    const accrualByBranch = accrual
      ? null
      : await this.buildAccrualLinesByBranch(run.payslips, run.branchId);

    return prisma.$transaction(async (tx) => {
      // Conditional claim prevents a double-click/retry from creating a second payroll journal.
      const claimed = await tx.payrollRun.updateMany({
        where: { id: payrollRunId, status: "Approved" },
        data: { status: "Disbursing" },
      });
      if (claimed.count === 0) {
        throw new Error("Payroll run is no longer Approved (it may already be disbursed). Refresh and retry.");
      }

      if (accrualByBranch) {
        for (const [branchId, lines] of accrualByBranch) {
          if (lines.length < 2) continue;
          await AccountsPostingService.post({
            memo: `Payroll run ${run.period}: salaries accrued to Salaries Payable`,
            refType: "payroll_accrual",
            refId: run.id,
            postedBy: opts?.paidBy || run.approvedBy || "System",
            idempotencyKey:
              accrualByBranch.size === 1
                ? `payroll_accrual:${run.id}`
                : `payroll_accrual:${run.id}:${branchId ?? "main"}`,
            lines,
            tx,
          });
        }
      }
      if (run.totalNet > 0) {
        await AccountsPostingService.post({
          memo: `Payroll payment for period ${run.period} via ${bankAccount.name}`,
          refType: "payroll",
          refId: run.id,
          postedBy: opts?.paidBy || "System",
          idempotencyKey: `payroll_payment:${run.id}`,
          lines: [
            { accountId: salariesPayable.id, debit: run.totalNet, credit: 0 },
            { accountId: bankAccount.id, debit: 0, credit: run.totalNet },
          ],
          tx,
        });
      }

      await tx.payslip.updateMany({
        where: { payrollRunId },
        data: { status: "paid" },
      });

      // Settle expense_owed and recover only the advance amount deducted in this run.
      for (const slip of run.payslips) {
        const isTechnician = (slip.employee?.role || "").toLowerCase() === "technician";

        if (slip.expenseAdjustment > 0) {
          if (isTechnician) {
            await tx.technicianLedgerEntry.create({
              data: {
                technicianId: slip.employeeId,
                type: "expense_paid",
                amount: slip.expenseAdjustment,
                notes: `Settled via payroll run ${run.period} (${run.id})`,
              },
            });
          }
          // Carried-forward (accrued) claims are now settled through payroll.
          // Only the claims captured when this payslip was calculated.
          const ids = (slip as any).settledClaimIds as string[] | undefined;
          // (Payslips calculated before this tracking existed fall back to claims carried forward
          //  no later than the payslip's calculation time.)
          // OBS-1 (2026-12-02): a captured claim may be partially_paid
          // (an instalment was already paid in cash; payroll settles the
          // remainder — the payslip's expenseAdjustment is the sub-ledger
          // NET, so the money already agrees). Close each claim with
          // paidAmount = amount so its remainder can never be paid twice.
          const settleable = await tx.jobExpenseClaim.findMany({
            where:
              ids && ids.length > 0
                ? { id: { in: ids }, technicianId: slip.employeeId, status: { in: ["pending", "partially_paid"] }, accruedAt: { not: null } }
                : { technicianId: slip.employeeId, status: { in: ["pending", "partially_paid"] }, accruedAt: { not: null, lte: slip.createdAt } },
            select: { id: true, amount: true, paidAmount: true },
          });
          for (const claim of settleable) {
            await tx.jobExpenseClaim.updateMany({
              where: { id: claim.id, status: { in: ["pending", "partially_paid"] }, paidAmount: claim.paidAmount },
              data: { status: "paid", paidAt: new Date(), paidAmount: claim.amount },
            });
          }
        }

        if (slip.advanceDeduction > 0) {
          let remainingToRecover = slip.advanceDeduction;
          const advances = await tx.employeeAdvance.findMany({
            where: { employeeId: slip.employeeId, status: "approved" },
            orderBy: { createdAt: "asc" },
          });

          for (const adv of advances) {
            if (remainingToRecover <= 0) break;

            if (remainingToRecover >= adv.amount) {
              await tx.employeeAdvance.update({
                where: { id: adv.id },
                data: {
                  status: "recovered",
                  notes: `[Fully recovered in ${run.period}] ${adv.notes || ""}`.trim(),
                },
              });
              remainingToRecover = r2(remainingToRecover - adv.amount);
            } else {
              const recoveredAmount = remainingToRecover;
              const remainderAmount = r2(adv.amount - recoveredAmount);

              await tx.employeeAdvance.update({
                where: { id: adv.id },
                data: {
                  amount: recoveredAmount,
                  status: "recovered",
                  notes: `[Partially recovered PKR ${recoveredAmount} in ${run.period}] ${adv.notes || ""}`.trim(),
                },
              });
              await tx.employeeAdvance.create({
                data: {
                  branchId: adv.branchId ?? slip.branchId ?? null,
                  employeeId: adv.employeeId,
                  amount: remainderAmount,
                  status: "approved",
                  approvedBy: adv.approvedBy,
                  notes: `Remaining balance of advance (original: PKR ${adv.amount}, recovered: PKR ${recoveredAmount} in ${run.period})`,
                },
              });
              remainingToRecover = 0;
            }
          }

          if (isTechnician) {
            await tx.technicianLedgerEntry.create({
              data: {
                technicianId: slip.employeeId,
                type: "advance_recovered",
                amount: slip.advanceDeduction,
                notes: `Advance recovered via payroll deduction for period ${run.period}`,
              },
            });
          }
        }

        // Mark fines applied — only now, at disbursement, and only up to
        // the amount actually deducted on this slip (an edited-down fine
        // deduction leaves the rest active; an edited-up one can never
        // mark more than the active fines that exist). Remainder splits
        // mirror advance recovery.
        if ((slip.fineDeduction || 0) > 0) {
          let remainingToApply = slip.fineDeduction;
          const fines = await tx.employeeFine.findMany({
            where: {
              employeeId: slip.employeeId,
              status: "active",
              ...(run.periodEnd ? { fineDate: { lte: run.periodEnd } } : {}),
            },
            orderBy: [{ fineDate: "asc" }, { createdAt: "asc" }],
          });

          for (const fine of fines) {
            if (remainingToApply <= 0) break;

            if (remainingToApply >= fine.amount) {
              await tx.employeeFine.update({
                where: { id: fine.id },
                data: {
                  status: "applied",
                  appliedRunId: run.id,
                  notes: `[Deducted in ${run.period} payroll] ${fine.notes || ""}`.trim(),
                },
              });
              remainingToApply = r2(remainingToApply - fine.amount);
            } else {
              const appliedAmount = remainingToApply;
              const remainderAmount = r2(fine.amount - appliedAmount);

              await tx.employeeFine.update({
                where: { id: fine.id },
                data: {
                  amount: appliedAmount,
                  status: "applied",
                  appliedRunId: run.id,
                  notes: `[Partially deducted PKR ${appliedAmount} in ${run.period} payroll] ${fine.notes || ""}`.trim(),
                },
              });
              await tx.employeeFine.create({
                data: {
                  branchId: fine.branchId ?? slip.branchId ?? null,
                  employeeId: fine.employeeId,
                  amount: remainderAmount,
                  reason: fine.reason,
                  fineDate: fine.fineDate,
                  status: "active",
                  createdBy: fine.createdBy,
                  notes: `Remaining balance of fine (original: PKR ${fine.amount}, deducted: PKR ${appliedAmount} in ${run.period})`,
                },
              });
              remainingToApply = 0;
            }
          }
        }
      }

      return tx.payrollRun.update({
        where: { id: payrollRunId },
        data: { status: "Paid", paidAt: new Date(), paidFromAccountCode: bankAccount.code },
        include: { payslips: { include: { employee: { select: PAYROLL_EMPLOYEE_SELECT } } } },
      });
    }, { maxWait: 10000, timeout: 30000 });
  }
}
