export const dynamic = "force-dynamic";

/**
 * /api/branches/switch — validate + persist the caller's branch scope.
 *
 * GET  Current effective scope: { mode, branchId, branch, isSuperAdmin,
 *      homeBranchId, allowedBranchIds }. BranchSwitcher bootstraps from
 *      this (and from GET /api/branches for the branch list itself).
 * POST { branchId: "<id>" | "all" } — the only sanctioned way to change
 *      scope. Super admins may pick any active branch or "all"; branch
 *      users (incl. branch admins) may only confirm a branch they already
 *      have access to and can never select "all". On success the
 *      wms_branch cookie is set server-side; the client then reloads so
 *      every server component / API call re-resolves under the new scope.
 *      A forged cookie gains nothing: scope resolution re-validates
 *      against the actor on every request (lib/branch branchContext).
 */
import { NextRequest, NextResponse } from "next/server";
import {
  ALL_BRANCHES,
  BRANCH_COOKIE,
  branchDb,
  canAccessBranch,
  jsonError,
  logBranchChange,
  resolveBranchActor,
  serializeBranch,
  withBranchCookie,
  type BranchActorContext,
  type BranchRecord,
} from "../_branchApi";

async function findBranch(id: string): Promise<BranchRecord | null> {
  try {
    return await branchDb().findUnique({ where: { id } });
  } catch {
    return null;
  }
}

/** Effective scope for display: cookie for super admins, home for others. */
async function currentScope(request: NextRequest, ctx: BranchActorContext) {
  if (!ctx.isSuperAdmin) {
    const branch = ctx.homeBranchId ? await findBranch(ctx.homeBranchId) : null;
    return {
      mode: "one" as const,
      branchId: ctx.homeBranchId,
      branch: branch ? serializeBranch(branch) : null,
    };
  }
  const cookie = request.cookies.get(BRANCH_COOKIE)?.value || ALL_BRANCHES;
  if (cookie === ALL_BRANCHES) return { mode: "all" as const, branchId: null, branch: null };
  const branch = await findBranch(cookie);
  if (!branch || !branch.isActive) {
    // Stale cookie (branch deleted/deactivated): fall back to All Branches.
    return { mode: "all" as const, branchId: null, branch: null };
  }
  return { mode: "one" as const, branchId: branch.id, branch: serializeBranch(branch) };
}

export async function GET(request: NextRequest) {
  const resolved = await resolveBranchActor(request);
  if (resolved.error) return resolved.error;
  const { ctx } = resolved;
  const scope = await currentScope(request, ctx);
  return NextResponse.json(
    {
      ...scope,
      isSuperAdmin: ctx.isSuperAdmin,
      isBranchAdmin: ctx.isBranchAdmin,
      homeBranchId: ctx.homeBranchId,
      allowedBranchIds: ctx.allowedBranchIds,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(request: NextRequest) {
  const resolved = await resolveBranchActor(request);
  if (resolved.error) return resolved.error;
  const { ctx } = resolved;

  const body = await request.json().catch(() => ({}));
  const requested = String(body.branchId ?? "").trim();
  if (!requested) return jsonError("Select a branch (or 'all' for All Branches).", 400);

  if (requested === ALL_BRANCHES) {
    if (!ctx.isSuperAdmin) {
      return jsonError(
        "Only a Super Admin can view All Branches. Your account is locked to its own branch.",
        403,
        "BRANCH_ACCESS_DENIED"
      );
    }
    await logBranchChange(ctx, "Switched branch scope to All Branches", null);
    return withBranchCookie(
      NextResponse.json(
        { ok: true, mode: "all", branchId: null, branch: null },
        { headers: { "Cache-Control": "no-store" } }
      ),
      ALL_BRANCHES
    );
  }

  const branch = await findBranch(requested);
  if (!branch) return jsonError("Branch not found.", 404);
  if (!branch.isActive) {
    return jsonError(`Branch '${branch.name}' is inactive and cannot be selected.`, 409);
  }
  if (!canAccessBranch(ctx, branch.id)) {
    return jsonError(
      "You do not have access to that branch.",
      403,
      "BRANCH_ACCESS_DENIED"
    );
  }

  await logBranchChange(ctx, `Switched branch scope to ${branch.code} (${branch.name})`, branch.id);
  return withBranchCookie(
    NextResponse.json(
      { ok: true, mode: "one", branchId: branch.id, branch: serializeBranch(branch) },
      { headers: { "Cache-Control": "no-store" } }
    ),
    branch.id
  );
}
