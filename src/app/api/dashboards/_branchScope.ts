import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  assertCanAccessBranch,
  branchWhere,
  isBranchAccessError,
  resolveBranchScope,
  stampBranchId,
  type BranchScope,
} from "@/lib/branch/branchContext";
import { logBranchAudit, rowBranchId } from "@/lib/branch/audit";

/**
 * Multi-branch scoping shared by slice 21 modules (dashboards, projects,
 * workshops, POS, customers, technicians, geofence-zones, notifications).
 *
 * Conventions (contract 2026-12-15):
 *  - Resolve the caller's BranchScope AFTER the existing permission gate,
 *    so unauthorised callers keep getting the exact same errors as before.
 *  - List/aggregate queries merge `branchWhere(scope)` (ANDed, never
 *    spread over an existing OR). Super Admin "all" = consolidated, no
 *    filter; a branch user is forced to their own branch; Main also
 *    matches legacy null-branchId rows.
 *  - By-id reads/writes assert access to the record's branch (403).
 *  - Creates stamp `stampBranchId(scope, requested)`; branch users are
 *    forced to their own branch whatever the client sends.
 *  - Customers (and the product catalogue) are SHARED company-wide by
 *    chosen default: no branch filter on the customer record itself.
 *    Branch-owned data hanging off a customer (jobs, projects, invoices,
 *    ledger entries) is still scoped.
 */

export type { BranchScope };
export { branchWhere };

/** Map a BranchAccessError to its 403/400 response; null for anything else. */
export function branchErrorResponse(err: unknown): NextResponse | null {
  if (!isBranchAccessError(err)) return null;
  return NextResponse.json(
    { error: err.message, code: "BRANCH_ACCESS_DENIED" },
    { status: err.status || 403 }
  );
}

/** Resolve scope, or the error response to return. */
export async function branchScopeOrError(
  req: NextRequest,
  actor: unknown
): Promise<
  | { scope: BranchScope; error?: undefined }
  | { scope?: undefined; error: NextResponse }
> {
  try {
    const scope = await resolveBranchScope(req, actor as never);
    return { scope };
  } catch (err) {
    const response = branchErrorResponse(err);
    if (response) return { error: response };
    throw err;
  }
}

/**
 * AND the branch fragment into a Prisma where object. ANDed (never
 * spread) because the main-branch fragment is itself an OR and several
 * queries already carry a top-level OR (search clauses) a spread would
 * silently overwrite.
 */
export function applyBranchWhere(
  where: Record<string, unknown>,
  scope: BranchScope
): void {
  const fragment = branchWhere(scope) as Record<string, unknown>;
  if (!fragment || Object.keys(fragment).length === 0) return; // mode "all"
  const existing = Array.isArray(where.AND)
    ? where.AND
    : where.AND
      ? [where.AND]
      : [];
  where.AND = [...existing, fragment];
}

/** Branch fragment for a nested relation filter, e.g. { job: branchFragment(scope) }. */
export function branchFragment(scope: BranchScope): Record<string, unknown> {
  return branchWhere(scope) as Record<string, unknown>;
}

/**
 * Assert the caller may access a record's branch (null = Main legacy).
 * Returns the 403 response to send, or null when allowed.
 */
export function branchAccessError(
  scope: BranchScope,
  branchId: string | null | undefined
): NextResponse | null {
  try {
    assertCanAccessBranch(scope, branchId ?? null);
    return null;
  } catch (err) {
    const response = branchErrorResponse(err);
    if (response) return response;
    throw err;
  }
}

/**
 * Branch id to stamp on a create. Returns null only in the pre-migration
 * legacy state (no Branch table / no MAIN seeded yet), where the row is
 * written exactly as before multi-branch and reads as Main once seeded.
 * A branch user requesting another branch still gets the 403.
 */
export function safeStampBranchId(
  scope: BranchScope,
  requested?: string | null
): string | null {
  try {
    return stampBranchId(scope, requested ?? null);
  } catch (err) {
    if (isBranchAccessError(err) && err.status === 400 && !requested) {
      return null; // no main branch set up yet — legacy null (= Main)
    }
    throw err;
  }
}

/**
 * Selected-branch membership for post-filtering rows a service returned
 * (list semantics: the selected branch, not every granted branch).
 * Null branchId = Main Branch legacy.
 */
export function rowInSelectedBranch(
  scope: BranchScope,
  branchId: string | null | undefined
): boolean {
  if (scope.mode === "all") return true;
  if (branchId == null) return Boolean(scope.isMainBranch);
  return branchId === scope.branchId;
}

/* ------------------------------------------------------------------ */
/* Audit-stamp fallback for models with no branchId column yet         */
/* (PosRegisterSession, WorkshopTool, WorkshopToolCount).              */
/*                                                                     */
/* The schema slice did not add branchId to these models, so the      */
/* owning branch is recorded as a branch-scoped ActivityLog entry     */
/* (target "<Type>:<id>", branchId column + metadata stamp) at        */
/* creation, and read back here. No stamp = pre-multi-branch legacy   */
/* row = Main Branch. If the schema later gains the column, these     */
/* helpers can be dropped for plain branchWhere.                      */
/* ------------------------------------------------------------------ */

/** Record the owning branch of a branchId-less row (never throws). */
export async function stampRowBranchViaAudit(
  actor: unknown,
  branchId: string | null,
  entityType: string,
  entityId: string,
  description: string
): Promise<void> {
  await logBranchAudit(actor as never, branchId, "branch.row_stamped", {
    type: entityType,
    id: entityId,
  }, { description });
}

/**
 * Owning branch of a branchId-less row from its audit stamp.
 * Returns undefined when no stamp exists (legacy = Main).
 */
export async function auditStampedBranchId(
  entityType: string,
  entityId: string
): Promise<string | null | undefined> {
  const map = await auditStampedBranchIds(entityType, [entityId]);
  return map.get(entityId);
}

/** Batch version: entityId -> branchId (absent key = no stamp = Main legacy). */
export async function auditStampedBranchIds(
  entityType: string,
  entityIds: string[]
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  const ids = [...new Set(entityIds.filter(Boolean))];
  if (ids.length === 0) return result;
  try {
    const rows = await (prisma as any).activityLog.findMany({
      where: { target: { in: ids.map((id) => `${entityType}:${id}`) } },
      select: { target: true, branchId: true, metadata: true },
      orderBy: { timestamp: "asc" },
    });
    for (const row of rows || []) {
      const id = String(row.target || "").slice(entityType.length + 1);
      if (!id) continue;
      const branchId = rowBranchId(row);
      // Earliest stamp wins: the creation stamp, not later mutations.
      if (branchId && !result.has(id)) result.set(id, branchId);
    }
  } catch {
    // ActivityLog.branchId not migrated yet / transient: treat as legacy.
  }
  return result;
}

/**
 * Keep only rows belonging to the selected branch, resolving ownership
 * through audit stamps (absent stamp = Main legacy).
 */
export async function filterByAuditStampedBranch<T extends { id: string }>(
  scope: BranchScope,
  entityType: string,
  rows: T[]
): Promise<T[]> {
  if (scope.mode === "all") return rows;
  const stamps = await auditStampedBranchIds(
    entityType,
    rows.map((r) => r.id)
  );
  return rows.filter((r) =>
    rowInSelectedBranch(scope, stamps.has(r.id) ? stamps.get(r.id) : null)
  );
}
