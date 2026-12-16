import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  assertCanAccessBranch,
  branchWhere,
  findBranchByIdOrCode,
  getMainBranchId,
  isBranchAccessError as isContractBranchAccessError,
  resolveBranchScope,
  stampBranchId,
  type BranchActor,
  type BranchScope,
} from "@/lib/branch/branchContext";

/**
 * Multi-branch scoping for the jobs API (slice 06).
 *
 * Every jobs route resolves the caller's BranchScope once (x-branch-id
 * header / wms_branch cookie, forced to the home branch for branch
 * users, any/'all' for the super admin) and then:
 *  - list/queue queries merge `branchWhere(scope)` into their where,
 *  - detail/mutation routes assert access to the target job's branch
 *    before touching it,
 *  - creates stamp the resolved branch via `stampBranchId`,
 *  - technician assignment requires the technician's branch to equal
 *    the job's branch (null branchId = Main Branch legacy on both
 *    sides, normalised through getMainBranchId).
 *
 * Existing permission gates and exposure masking stay exactly as they
 * were — branch scope is an additional, orthogonal filter.
 */

export type { BranchScope };

/** True for the contract's BranchAccessError (403 semantics). */
export function isBranchAccessError(err: unknown): boolean {
  if (isContractBranchAccessError(err)) return true;
  const e = err as { name?: unknown } | null;
  return Boolean(e && typeof e === "object" && e.name === "BranchAccessError");
}

/** Map a BranchAccessError to its 403 response; null for anything else. */
export function branchErrorResponse(err: unknown): NextResponse | null {
  if (!isBranchAccessError(err)) return null;
  const message =
    err instanceof Error && err.message
      ? err.message
      : "Forbidden: you do not have access to this branch.";
  const status =
    typeof (err as { status?: unknown })?.status === "number"
      ? ((err as { status: number }).status as number)
      : 403;
  return NextResponse.json(
    { error: message, code: "BRANCH_ACCESS_DENIED" },
    { status }
  );
}

/**
 * Resolve the caller's branch scope, or the 403 response to return.
 * Call AFTER the existing permission gate so unauthenticated/unauthorised
 * callers keep getting the exact same errors as before.
 */
export async function branchScopeOrError(
  req: NextRequest,
  actor: unknown
): Promise<{ scope: BranchScope; error?: undefined } | { scope?: undefined; error: NextResponse }> {
  try {
    const scope = await resolveBranchScope(req, actor as BranchActor);
    return { scope };
  } catch (err) {
    const response = branchErrorResponse(err);
    if (response) return { error: response };
    throw err;
  }
}

/**
 * Merge the branch fragment into a Prisma where object. The fragment is
 * ANDed (never spread) because the main-branch fragment is an OR
 * ({branchId: main} OR {branchId: null} legacy) and several jobs queries
 * already carry their own top-level OR (technician/search clauses) that a
 * spread would silently overwrite.
 */
export function applyBranchWhere(where: Record<string, unknown>, scope: BranchScope): void {
  const fragment = branchWhere(scope) as Record<string, unknown>;
  if (!fragment || Object.keys(fragment).length === 0) return; // mode 'all'
  const existing = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
  where.AND = [...existing, fragment];
}

/**
 * Branch fragment for JobExpenseClaim queries. A claim is in scope when
 * its own branchId matches, OR its job's branch matches (claims filed
 * before stamping / by services that only stamp the job), OR it is an
 * unallocated daily claim (jobId null) of a technician in the branch.
 * Returns {} in 'all' mode.
 */
export async function claimBranchWhere(
  scope: BranchScope
): Promise<Record<string, unknown>> {
  const fragment = branchWhere(scope) as Record<string, unknown>;
  if (!fragment || Object.keys(fragment).length === 0) return {};
  const branchTechnicians = await prisma.employee.findMany({
    where: fragment as never,
    select: { id: true },
  });
  return {
    OR: [
      fragment,
      { job: fragment },
      {
        jobId: null,
        technicianId: { in: branchTechnicians.map((t) => t.id) },
      },
    ],
  };
}

/** AND a claim branch fragment (see claimBranchWhere) into a where. */
export async function applyClaimBranchWhere(
  where: Record<string, unknown>,
  scope: BranchScope
): Promise<void> {
  const fragment = await claimBranchWhere(scope);
  if (Object.keys(fragment).length === 0) return;
  const existing = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
  where.AND = [...existing, fragment];
}

/**
 * Assert the caller may access a branch id (null = Main Branch legacy).
 * Returns the 403 response to send, or null when access is allowed.
 */
export async function branchAccessError(
  scope: BranchScope,
  branchId: string | null | undefined
): Promise<NextResponse | null> {
  try {
    await assertCanAccessBranch(scope, branchId ?? null);
    return null;
  } catch (err) {
    const response = branchErrorResponse(err);
    if (response) return response;
    throw err;
  }
}

/**
 * Load a job's branch and assert access before a detail read or any
 * mutation. Returns the job's branchId (null = main legacy) or the
 * 404/403 response to send. The 404 shape matches the routes' existing
 * "Job not found" responses.
 */
export async function assertJobBranchAccess(
  scope: BranchScope,
  jobId: string
): Promise<
  | { branchId: string | null; error?: undefined }
  | { branchId?: undefined; error: NextResponse }
> {
  const job = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true, branchId: true },
  });
  if (!job) {
    return { error: NextResponse.json({ error: "Job not found" }, { status: 404 }) };
  }
  const denied = await branchAccessError(scope, job.branchId);
  if (denied) return { error: denied };
  return { branchId: job.branchId ?? null };
}

/**
 * Assert access to an expense claim's branch. The claim's own stamp
 * wins; unstamped claims fall back to their job's branch, then to the
 * technician's branch (unallocated daily claims), then main legacy.
 */
export async function assertClaimBranchAccess(
  scope: BranchScope,
  claimId: string
): Promise<{ error?: undefined } | { error: NextResponse }> {
  const claim = await prisma.jobExpenseClaim.findUnique({
    where: { id: claimId },
    select: {
      id: true,
      branchId: true,
      technicianId: true,
      job: { select: { branchId: true } },
    },
  });
  if (!claim) {
    return {
      error: NextResponse.json({ error: "Expense claim not found" }, { status: 404 }),
    };
  }
  let branchId: string | null = claim.branchId ?? claim.job?.branchId ?? null;
  if (!branchId && claim.technicianId) {
    const tech = await prisma.employee.findUnique({
      where: { id: claim.technicianId },
      select: { branchId: true },
    });
    branchId = tech?.branchId ?? null;
  }
  const denied = await branchAccessError(scope, branchId);
  if (denied) return { error: denied };
  return {};
}

/**
 * Branch id to stamp on a newly created job. Delegates to the contract
 * stampBranchId (branch user forced own; super admin requested/picked,
 * else Main), resolving a requested branch CODE to its id and refusing
 * an unknown requested branch with a clean 400 instead of an FK 500.
 * Pre-migration (no Branch table / no Main seeded, legacy "all" scope)
 * returns null so job creation keeps working exactly as before until
 * the migration + MAIN seed land.
 */
export async function stampJobBranchId(
  scope: BranchScope,
  requested?: string | null
): Promise<string | null> {
  const wanted = typeof requested === "string" ? requested.trim() : "";
  if (wanted && wanted.toLowerCase() !== "all") {
    const branch = await findBranchByIdOrCode(wanted).catch((err) => {
      if ((err as { code?: unknown })?.code === "P2021") return null;
      throw err;
    });
    if (!branch) {
      // No Branch table yet (legacy scope): ignore the request rather
      // than breaking creates; otherwise it is a bad branch reference.
      if (scope.mode === "all" && !scope.mainBranchId) return null;
      const denied = new Error(`Unknown branch: ${wanted}`);
      (denied as { name?: string }).name = "BranchAccessError";
      (denied as { status?: number }).status = 400;
      throw denied;
    }
    return stampBranchId(scope, branch.id);
  }
  if (scope.mode === "all" && !scope.mainBranchId) return null;
  return stampBranchId(scope);
}

/** Normalise a nullable branchId: null is the Main Branch (legacy). */
async function normalisedBranchId(
  branchId: string | null | undefined,
  mainBranchId: string | null
): Promise<string | null> {
  return branchId ?? mainBranchId;
}

/**
 * Technician assignment same-branch check: every named technician must
 * belong to the job's branch. Technicians that do not exist are left to
 * the existing existence checks/services (their error shape is
 * preserved); only a real branch mismatch is refused here.
 * Returns the 400 response to send, or null when all match.
 */
export async function technicianBranchMismatch(
  jobBranchId: string | null | undefined,
  technicianIds: Array<string | null | undefined>
): Promise<NextResponse | null> {
  const ids = [...new Set(technicianIds.filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return null;
  const [technicians, mainBranchId] = await Promise.all([
    prisma.employee.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, branchId: true },
    }),
    Promise.resolve()
      .then(() => getMainBranchId())
      .catch(() => null),
  ]);
  const jobBranch = await normalisedBranchId(jobBranchId, mainBranchId);
  for (const tech of technicians) {
    const techBranch = await normalisedBranchId(tech.branchId, mainBranchId);
    if (techBranch !== jobBranch) {
      return NextResponse.json(
        {
          error: `Technician ${tech.name} belongs to a different branch and cannot be assigned to this job.`,
          code: "TECHNICIAN_BRANCH_MISMATCH",
        },
        { status: 400 }
      );
    }
  }
  return null;
}
