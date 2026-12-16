import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  BranchAccessError,
  branchWhere as coreBranchWhere,
  canAccessBranch,
  resolveBranchScope,
  stampBranchId,
  type BranchScope,
} from "@/lib/branch/branchContext";

/**
 * Multi-branch scoping shared by the HRM / users / roles APIs (slice 15).
 *
 * Rules enforced here and in the routes:
 * - Super Admin (role `admin`, branchId null) may act in any branch or "all".
 * - Branch Admin (`branch_admin`, branchId set) and every other branch-locked
 *   user only ever see / manage their own branch's users and employees, and
 *   can never create or promote a Super Admin or touch another branch.
 * - Legacy rows with branchId null belong to the Main Branch.
 */

export type { BranchScope };

export function branchAccessResponse(err: unknown): NextResponse | null {
  const e = err as { name?: string; message?: string } | null;
  if (err instanceof BranchAccessError || e?.name === "BranchAccessError") {
    return NextResponse.json(
      { error: e?.message || "You do not have access to this branch.", code: "BRANCH_ACCESS_DENIED" },
      { status: 403 }
    );
  }
  return null;
}

/** Actor shape resolveBranchScope expects, built from any session user / ErpActor. */
export function branchActor(user: {
  id: string;
  role: string;
  name?: string | null;
  branchId?: string | null;
  isSuperAdmin?: boolean;
}) {
  const role = String(user.role || "").toLowerCase();
  const branchId = user.branchId ?? null;
  return {
    id: user.id,
    role,
    name: user.name || "ERP User",
    branchId,
    // Contract: existing `admin` with branchId=null is the Super Admin.
    isSuperAdmin: user.isSuperAdmin ?? (role === "admin" && !branchId),
  };
}

export async function scopeFor(
  req: NextRequest,
  user: Parameters<typeof branchActor>[0]
): Promise<{ scope: BranchScope; error: null } | { scope: null; error: NextResponse }> {
  try {
    // If the session/actor shape does not carry branchId yet, read it from
    // the DB (ERP login first, then the HR employee for mobile actors) so a
    // branch-locked caller is never mistaken for a Main-Branch caller.
    let enriched = user;
    if (user.branchId === undefined && user.id && user.id !== "anonymous") {
      const dbUser = await prisma.erpUser
        .findUnique({ where: { id: user.id }, select: { branchId: true, role: true } })
        .catch(() => null);
      if (dbUser) {
        enriched = { ...user, branchId: dbUser.branchId, role: user.role || dbUser.role };
      } else {
        const dbEmployee = await prisma.employee
          .findUnique({ where: { id: user.id }, select: { branchId: true } })
          .catch(() => null);
        if (dbEmployee) enriched = { ...user, branchId: dbEmployee.branchId };
      }
    }
    const scope = await resolveBranchScope(req, branchActor(enriched));
    return { scope, error: null };
  } catch (err) {
    const denied = branchAccessResponse(err);
    if (denied) return { scope: null, error: denied };
    throw err;
  }
}

/**
 * List filter for the selected branch. Wraps the core branchWhere, with
 * one guard: in the pre-migration fallback (Branch table missing) the core
 * returns mode "all" for everyone; a branch-locked actor must still only
 * list their allowed branches, never the whole company.
 */
export function branchWhere<T extends Record<string, unknown> = Record<string, unknown>>(
  scope: BranchScope
): T {
  if (scope.mode === "all" && !scope.isSuperAdmin && Array.isArray(scope.allowedBranchIds)) {
    if (!scope.allowedBranchIds.length) return { branchId: "__no_branch_access__" } as unknown as T;
    const mainAllowed =
      scope.mainBranchId != null && scope.allowedBranchIds.includes(scope.mainBranchId);
    return {
      OR: [
        { branchId: { in: scope.allowedBranchIds } },
        ...(mainAllowed ? [{ branchId: null }] : []),
      ],
    } as unknown as T;
  }
  return coreBranchWhere<T>(scope);
}

/** Prisma where fragment for a nested employee relation, e.g. { employee: branchRelationWhere(scope) }. */
export function branchRelationWhere(scope: BranchScope) {
  return { is: branchWhere(scope) };
}

export async function stampBranch(scope: BranchScope, requested?: string | null): Promise<string | null> {
  return (await stampBranchId(scope, requested ?? undefined)) ?? null;
}

/**
 * True when a row with this branchId is inside the scope. Null = Main Branch
 * legacy, so it is visible to "all" and to the Main Branch scope only.
 */
export async function canAccessBranchId(scope: BranchScope, branchId: string | null | undefined): Promise<boolean> {
  // Core check: against the actor's full allowed set (home + grants),
  // with null treated as a legacy Main-Branch row. In the pre-migration
  // fallback a branch-locked actor keeps allowedBranchIds, so this still
  // denies other branches even though mode is "all".
  if (scope.mode === "all" && !scope.isSuperAdmin && Array.isArray(scope.allowedBranchIds)) {
    if (branchId == null) {
      return scope.mainBranchId != null && scope.allowedBranchIds.includes(scope.mainBranchId);
    }
    return scope.allowedBranchIds.includes(branchId);
  }
  return canAccessBranch(scope, branchId);
}

export async function filterByBranch<T extends { branchId?: string | null }>(
  scope: BranchScope,
  rows: T[]
): Promise<T[]> {
  if (scope.mode === "all" && scope.isSuperAdmin) return rows;
  if (scope.mode === "all" && Array.isArray(scope.allowedBranchIds)) {
    const allowed = scope.allowedBranchIds;
    return rows.filter(
      (r) =>
        (r.branchId != null && allowed.includes(r.branchId)) ||
        (r.branchId == null && scope.mainBranchId != null && allowed.includes(scope.mainBranchId))
    );
  }
  return rows.filter(
    (r) =>
      r.branchId === scope.branchId ||
      (r.branchId == null && scope.mainBranchId != null && scope.branchId === scope.mainBranchId)
  );
}

/** 403 response when the employee is outside the scope, 404 when missing, else null. */
export async function employeeScopeError(
  scope: BranchScope,
  employeeId: string
): Promise<
  | { error: NextResponse; employee: null }
  | { error: null; employee: { id: string; branchId: string | null; erpUserId: string | null } }
> {
  const employee = await prisma.employee.findUnique({
    where: { id: employeeId },
    select: { id: true, branchId: true, erpUserId: true },
  });
  if (!employee) {
    return { error: NextResponse.json({ error: "Employee not found." }, { status: 404 }), employee: null };
  }
  if (!(await canAccessBranchId(scope, employee.branchId))) {
    return {
      error: NextResponse.json(
        { error: "This employee belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
        { status: 403 }
      ),
      employee: null,
    };
  }
  return { error: null, employee };
}

export type BranchLabel = { id: string; code: string; name: string; isMain: boolean };

export async function branchLabelMap(): Promise<Map<string, BranchLabel>> {
  const branches = await prisma.branch
    .findMany({ select: { id: true, code: true, name: true, isMain: true } })
    .catch(() => [] as BranchLabel[]);
  return new Map(branches.map((b) => [b.id, b]));
}

export function branchLabel(
  labels: Map<string, BranchLabel>,
  branchId: string | null | undefined
): BranchLabel | null {
  if (branchId) return labels.get(branchId) || null;
  // Legacy null = Main Branch.
  for (const b of labels.values()) if (b.isMain) return b;
  return null;
}

/** Validate a requested branch exists and is active; returns an error response or null. */
export async function branchExistsError(branchId: string | null | undefined): Promise<NextResponse | null> {
  if (!branchId) return null;
  const branch = await prisma.branch
    .findUnique({ where: { id: branchId }, select: { id: true, isActive: true } })
    .catch(() => null);
  if (!branch) return NextResponse.json({ error: "Select a valid branch." }, { status: 400 });
  if (!branch.isActive) return NextResponse.json({ error: "That branch is inactive." }, { status: 400 });
  return null;
}

/**
 * Branch guard for the employee mobile-login / enrollment routes, whose
 * caller comes from resolveCaller (web actor or mobile session) instead of
 * the permission gates. Self-service is always allowed; an admin/HR caller
 * may only manage employees in their own branch (Super Admin: any).
 */
export async function callerEmployeeBranchError(
  req: NextRequest,
  caller: { id: string; role: string; name?: string; branchId?: string | null; isSuperAdmin?: boolean },
  employeeBranchId: string | null | undefined,
  isSelf = false
): Promise<NextResponse | null> {
  if (isSelf) return null;
  const scoped = await scopeFor(req, {
    ...caller,
    // null here can mean "not stamped yet" for web callers; let scopeFor
    // read the real home branch from the DB instead of assuming Main.
    branchId: caller.branchId ?? undefined,
  });
  if (scoped.error) return scoped.error;
  if (!(await canAccessBranchId(scoped.scope, employeeBranchId))) {
    return NextResponse.json(
      { error: "This employee belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
      { status: 403 }
    );
  }
  return null;
}
