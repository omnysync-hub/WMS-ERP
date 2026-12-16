import { NextRequest, NextResponse } from "next/server";
import {
  BranchAccessError,
  branchWhere,
  canAccessBranch,
  getMainBranchId,
  resolveBranchScope,
  type BranchScope,
} from "@/lib/branch/branchContext";

/**
 * Multi-branch scoping for attendance + payroll (slice 14).
 *
 * Rules:
 * - Super Admin (admin, branchId null) may work in one branch or "all"
 *   (central payroll processing across branches).
 * - Branch-locked users (incl. branch_admin) only ever see / mutate
 *   their own branch's attendance, leaves, advances, fines and payroll.
 * - Legacy rows with branchId null belong to the Main Branch
 *   (branchWhere encodes that for queries; canAccessBranchId mirrors it
 *   for in-memory checks).
 * - Employee-derived rows are stamped with the EMPLOYEE's branch, never
 *   the viewer's selected branch, so a super admin processing centrally
 *   still files every punch / advance / fine / payslip under the
 *   employee's own branch.
 */

export type { BranchScope };

export function branchAccessResponse(err: unknown): NextResponse | null {
  const e = err as { name?: string; message?: string } | null;
  if (err instanceof BranchAccessError || e?.name === "BranchAccessError") {
    return NextResponse.json(
      {
        error: e?.message || "You do not have access to this branch.",
        code: "BRANCH_ACCESS_DENIED",
      },
      { status: 403 }
    );
  }
  return null;
}

/** Resolve the branch scope for an ERP actor, or a ready 403 response. */
export async function scopeForActor(
  req: NextRequest,
  actor: { id: string; role: string; name?: string; branchId?: string | null; isSuperAdmin?: boolean }
): Promise<
  | { scope: BranchScope; error?: undefined }
  | { scope?: undefined; error: NextResponse }
> {
  try {
    const scope = await resolveBranchScope(req, actor as never);
    return { scope };
  } catch (err) {
    const denied = branchAccessResponse(err);
    if (denied) return { error: denied };
    throw err;
  }
}

/**
 * Add the branch fragment to a Prisma where object via AND, so it never
 * clobbers an existing OR (e.g. name search) in the caller's where.
 * Works for models carrying branchId directly (Employee, AttendanceLog,
 * DevicePunch, EmployeeAdvance, EmployeeFine, PayrollRun, Payslip,
 * LeaveRequest, GeofenceZone).
 */
export function withBranch<T extends Record<string, any>>(where: T, scope: BranchScope): T {
  if (scope.mode === "all") return where;
  const existing = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
  return { ...where, AND: [...existing, branchWhere(scope)] };
}

/**
 * Same, for child models WITHOUT their own branchId column
 * (AttendanceCorrectionRequest, LeaveBalance, ZkbioEmployeeMap):
 * scope through the employee relation.
 */
export function withEmployeeBranch<T extends Record<string, any>>(
  where: T,
  scope: BranchScope
): T {
  if (scope.mode === "all") return where;
  const existing = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
  return { ...where, AND: [...existing, { employee: { is: branchWhere(scope) } }] };
}

/** True when a row stamped with this branchId is inside the scope. Null = Main. */
export function canAccessBranchId(
  scope: BranchScope,
  branchId: string | null | undefined
): boolean {
  return canAccessBranch(scope, branchId);
}

/** Throw a BranchAccessError when outside the scope (service layer). */
export function assertBranchAccess(
  scope: BranchScope | null | undefined,
  branchId: string | null | undefined,
  what = "This record"
): void {
  if (!scope) return;
  if (!canAccessBranch(scope, branchId)) {
    throw new BranchAccessError(`${what} belongs to another branch.`);
  }
}

/**
 * Branch stamp for an employee-derived row: the employee's own branch,
 * falling back to the Main Branch for legacy employees (branchId null).
 * Returns null only when no Main Branch row exists yet (pre-seed), which
 * keeps the legacy null = Main convention intact.
 */
export async function stampForEmployee(
  employeeBranchId: string | null | undefined
): Promise<string | null> {
  if (employeeBranchId) return employeeBranchId;
  return getMainBranchId().catch(() => null);
}

/** 403/404 response when the target employee is outside the scope, else the employee. */
export async function employeeInScope(
  scope: BranchScope,
  employee: { id: string; branchId?: string | null } | null | undefined
): Promise<NextResponse | null> {
  if (!employee) {
    return NextResponse.json({ error: "Employee not found." }, { status: 404 });
  }
  if (!canAccessBranchId(scope, employee.branchId)) {
    return NextResponse.json(
      { error: "This employee belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
      { status: 403 }
    );
  }
  return null;
}
