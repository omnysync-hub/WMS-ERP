export const dynamic = "force-dynamic";

/**
 * /api/branches/[id] — single-branch read / update / deactivate.
 *
 * GET    Super admin, or a branch user with access to this branch.
 * PATCH  Super admin only. Code is immutable (transfer numbers embed it);
 *        { isMain: true } transfers main-branch status atomically;
 *        { branchAdminUserId } assigns a branch admin, null clears it.
 * DELETE Super admin only. Soft-deactivates by default (history, journals
 *        and transfers keep pointing at the branch). ?hard=1 permanently
 *        deletes only a non-main branch with no users/employees/accounts.
 *        The main branch can never be deactivated or deleted.
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  assignBranchAdmin,
  branchAdminsByBranch,
  branchCounts,
  branchDb,
  canAccessBranch,
  cleanBranchInput,
  jsonError,
  logBranchChange,
  requireSuperAdmin,
  resolveBranchActor,
  serializeBranch,
  type BranchRecord,
} from "../_branchApi";

async function findBranch(id: string): Promise<BranchRecord | null> {
  try {
    return await branchDb().findUnique({ where: { id } });
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const params = await context.params;
  const resolved = await resolveBranchActor(request);
  if (resolved.error) return resolved.error;
  const { ctx } = resolved;

  const branch = await findBranch(params.id);
  if (!branch) return jsonError("Branch not found.", 404);
  if (!canAccessBranch(ctx, branch.id)) {
    return jsonError("You do not have access to this branch.", 403, "PERMISSION_DENIED");
  }

  const [counts, admins] = await Promise.all([
    branchCounts([branch.id]),
    branchAdminsByBranch([branch.id]),
  ]);
  return NextResponse.json(
    {
      branch: serializeBranch(branch, {
        counts: counts[branch.id],
        branchAdmins: admins[branch.id] || [],
      }),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function PATCH(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const params = await context.params;
  const gate = await requireSuperAdmin(request);
  if (gate.error) return gate.error;
  const { ctx } = gate;

  const branch = await findBranch(params.id);
  if (!branch) return jsonError("Branch not found.", 404);

  const body = await request.json().catch(() => ({}));
  const { data, errors } = cleanBranchInput(body, true);
  if (errors.length) return jsonError(errors[0], 400);

  if (data.code !== undefined && data.code !== branch.code) {
    return jsonError(
      "Branch code cannot be changed — transfer numbers and account codes already reference it. Create a new branch instead.",
      409,
      "BRANCH_CODE_IMMUTABLE"
    );
  }
  delete data.code;

  if (branch.isMain && data.isActive === false) {
    return jsonError("The main branch cannot be deactivated.", 409, "MAIN_BRANCH_PROTECTED");
  }
  if (branch.isMain && data.isMain === false) {
    return jsonError(
      "Transfer main-branch status by marking another branch as main; the current main cannot simply be unset.",
      409,
      "MAIN_BRANCH_PROTECTED"
    );
  }

  const { isMain, ...rest } = data as Record<string, unknown> & { isMain?: boolean };
  let updated: BranchRecord = branch;
  if (Object.keys(rest).length || isMain === true) {
    updated = await (prisma as any).$transaction(async (tx: any) => {
      if (isMain === true && !branch.isMain) {
        await tx.branch.updateMany({ where: { isMain: true }, data: { isMain: false } });
      }
      return tx.branch.update({
        where: { id: branch.id },
        data: { ...rest, ...(isMain === true ? { isMain: true, isActive: true } : {}) },
      });
    });
    await logBranchChange(
      ctx,
      `Updated branch ${branch.code} (${Object.keys(data).join(", ") || "no field changes"})`,
      branch.id,
      { changes: Object.keys(data) }
    );
  }

  let branchAdmins: { id: string; name: string; username: string }[] | undefined;
  if (body.branchAdminUserId !== undefined) {
    const result = await assignBranchAdmin(
      ctx,
      updated,
      body.branchAdminUserId ? String(body.branchAdminUserId) : null
    );
    if (result.error) return result.error;
    branchAdmins = (await branchAdminsByBranch([branch.id]))[branch.id] || [];
  }

  return NextResponse.json(
    {
      branch: serializeBranch(updated, branchAdmins ? { branchAdmins } : {}),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function DELETE(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const params = await context.params;
  const gate = await requireSuperAdmin(request);
  if (gate.error) return gate.error;
  const { ctx } = gate;

  const branch = await findBranch(params.id);
  if (!branch) return jsonError("Branch not found.", 404);
  if (branch.isMain) {
    return jsonError("The main branch cannot be deleted or deactivated.", 409, "MAIN_BRANCH_PROTECTED");
  }

  const hard = request.nextUrl.searchParams.get("hard") === "1";
  if (hard) {
    const counts = (await branchCounts([branch.id]))[branch.id];
    const linked = counts.users + counts.employees + counts.accounts;
    if (linked > 0) {
      return jsonError(
        `This branch still has ${counts.users} user(s), ${counts.employees} employee(s) and ${counts.accounts} account(s). Deactivate it instead of deleting.`,
        409,
        "BRANCH_NOT_EMPTY"
      );
    }
    await branchDb().delete({ where: { id: branch.id } });
    await logBranchChange(ctx, `Permanently deleted empty branch ${branch.code} (${branch.name})`, null);
    return NextResponse.json({ ok: true, deleted: true, branchId: branch.id });
  }

  const updated = await branchDb().update({
    where: { id: branch.id },
    data: { isActive: false },
  });
  await logBranchChange(ctx, `Deactivated branch ${branch.code} (${branch.name})`, branch.id);
  return NextResponse.json({ ok: true, deleted: false, branch: serializeBranch(updated) });
}
