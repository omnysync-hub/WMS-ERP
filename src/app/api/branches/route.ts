export const dynamic = "force-dynamic";

/**
 * /api/branches — branch list + creation (multi-branch slice 04).
 *
 * GET  Any signed-in user. Super admins see every branch (plus counts,
 *      branch admins and the assignable-user list for the admin UI);
 *      branch users see only their home branch + explicit grants — this is
 *      what BranchSwitcher / BranchBadge bootstrap from.
 * POST Super admin only. Creates the branch, triggers the chart-of-accounts
 *      copy from the main branch, and optionally assigns a branch admin.
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  createBranch,
  registerCopyChartOfAccountsHook,
  BranchServiceError,
} from "@/lib/branch/branchService";
import { copyCoaToBranch, copyChartOfAccountsForBranch } from "@/lib/branch/coa";
import { listBranchesForActor, isBranchAccessError } from "@/lib/branch/branchContext";
import {
  ALL_BRANCHES,
  BRANCH_COOKIE,
  assignBranchAdmin,
  branchAdminsByBranch,
  branchCounts,
  branchDb,
  cleanBranchInput,
  getMainBranch,
  jsonError,
  logBranchChange,
  requireSuperAdmin,
  resolveBranchActor,
  serializeBranch,
  type BranchRecord,
} from "./_branchApi";

// Server-init wiring (integration): register the COA-copy hook at module
// load so createBranch copies the main chart into a new branch even for
// callers that do not inject a hook. This route's POST still injects its
// hook explicitly (it needs the copy counts for the response); the
// registration covers every other in-process caller. Idempotent.
registerCopyChartOfAccountsHook((tx, branch) =>
  copyChartOfAccountsForBranch(tx as never, branch)
);

export async function GET(request: NextRequest) {
  const resolved = await resolveBranchActor(request);
  if (resolved.error) return resolved.error;
  const { ctx } = resolved;

  let branches: BranchRecord[] = [];
  try {
    // lib/branch decides visibility: super admin sees all (incl. inactive,
    // for audit/management); branch users see active allowed branches only.
    branches = (await listBranchesForActor({
      id: ctx.userId,
      role: ctx.role,
      name: ctx.name,
      branchId: ctx.homeBranchId,
      isSuperAdmin: ctx.isSuperAdmin,
    })) as BranchRecord[];
  } catch {
    // Branch table not migrated yet: report an empty, unscoped state instead
    // of breaking every page that renders the switcher.
    return NextResponse.json(
      {
        branches: [],
        isSuperAdmin: ctx.isSuperAdmin,
        isBranchAdmin: ctx.isBranchAdmin,
        homeBranchId: ctx.homeBranchId,
        currentBranchId: null,
        migrated: false,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  const ids = branches.map((b) => b.id);
  const [counts, admins] = await Promise.all([
    ctx.isSuperAdmin ? branchCounts(ids) : Promise.resolve({} as Record<string, any>),
    branchAdminsByBranch(ids),
  ]);

  // Assignable users for the branch-admin picker (super admin UI only).
  let users: unknown[] | undefined;
  if (ctx.isSuperAdmin) {
    try {
      const rows = await (prisma as any).erpUser.findMany({
        where: { status: "active" },
        select: { id: true, name: true, username: true, role: true, branchId: true },
        orderBy: { name: "asc" },
      });
      users = rows.filter(
        (u: any) => !((u.role || "").toLowerCase() === "admin" && !u.branchId)
      );
    } catch {
      users = [];
    }
  }

  const cookieValue = request.cookies.get(BRANCH_COOKIE)?.value || null;
  const currentBranchId = ctx.isSuperAdmin
    ? cookieValue === ALL_BRANCHES || ids.includes(cookieValue || "")
      ? cookieValue
      : ALL_BRANCHES
    : ctx.homeBranchId;

  return NextResponse.json(
    {
      branches: branches.map((b) =>
        serializeBranch(b, {
          ...(counts[b.id] ? { counts: counts[b.id] } : {}),
          branchAdmins: admins[b.id] || [],
        })
      ),
      isSuperAdmin: ctx.isSuperAdmin,
      isBranchAdmin: ctx.isBranchAdmin,
      homeBranchId: ctx.homeBranchId,
      currentBranchId,
      ...(users ? { users } : {}),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(request: NextRequest) {
  const gate = await requireSuperAdmin(request);
  if (gate.error) return gate.error;
  const { ctx } = gate;

  const body = await request.json().catch(() => ({}));
  const { data, errors } = cleanBranchInput(body, false);
  if (errors.length) return jsonError(errors[0], 400);

  const existingCount = await branchDb().count().catch(() => 0);
  const main = await getMainBranch();

  // Exactly one main branch. The very first branch becomes main; after that
  // main-ness moves only via PATCH { isMain: true } on the target branch.
  const wantsMain = data.isMain === true;
  if (wantsMain && main) {
    return jsonError(
      `'${main.name}' is already the main branch. Transfer main-branch status from its edit form instead.`,
      409,
      "MAIN_BRANCH_EXISTS"
    );
  }
  const isMain = existingCount === 0 || wantsMain;

  const duplicate = await branchDb()
    .findFirst({ where: { code: data.code as string }, select: { id: true, name: true } })
    .catch(() => null);
  if (duplicate) {
    return jsonError(`Branch code '${data.code}' is already used by '${duplicate.name}'.`, 409);
  }

  // Create via the lib/branch service: branch row + COA copy in ONE
  // transaction (a hook failure rolls the branch back, so a branch without
  // its chart of accounts never half-exists). The COA hook is the lib/branch
  // copyCoaToBranch service cloning the main chart; it is disabled for the
  // main branch itself, whose accounts are the legacy/main chart already.
  let branch: BranchRecord;
  let coaCopy: { ok: boolean; source: string; copied: number; skipped: number; coreLocked?: number; usedStandardTemplate?: boolean } | undefined;
  try {
    const result = await createBranch(
      {
        code: data.code as string,
        name: data.name as string,
        address: (data.address as string | null) ?? null,
        phone: (data.phone as string | null) ?? null,
        managerName: (data.managerName as string | null) ?? null,
        isMain,
        ...(data.settings !== undefined ? { settings: data.settings } : {}),
      },
      {
        actor: {
          id: ctx.userId,
          role: ctx.role,
          name: ctx.name,
          branchId: ctx.homeBranchId,
          isSuperAdmin: true,
        },
        copyChartOfAccounts: isMain
          ? false
          : async (tx, created) => {
              const copy = await copyCoaToBranch(main?.id ?? null, created.id, {
                tx: tx as any,
              });
              coaCopy = {
                ok: true,
                source: "lib/branch",
                copied: copy.created,
                skipped: copy.skipped,
                coreLocked: copy.coreLocked,
                usedStandardTemplate: copy.usedStandardTemplate,
              };
              return { copiedCount: copy.created };
            },
      }
    );
    branch = result.branch as BranchRecord;
    coaCopy = coaCopy ?? {
      ok: result.chartOfAccounts.status !== "skipped",
      source: isMain ? "skipped" : "lib/branch",
      copied: result.chartOfAccounts.copiedCount ?? 0,
      skipped: 0,
    };
  } catch (err: any) {
    if (err instanceof BranchServiceError || isBranchAccessError(err)) {
      return jsonError(err.message, err.status || 400, err.code);
    }
    if (err?.code === "P2002") return jsonError(`Branch code '${data.code}' already exists.`, 409);
    throw err;
  }

  // createBranch always creates active; honour an explicit isActive:false.
  if (data.isActive === false && !branch.isMain) {
    branch = await branchDb().update({ where: { id: branch.id }, data: { isActive: false } });
  }

  await logBranchChange(
    ctx,
    `Created branch ${branch.code} (${branch.name})${isMain ? " as main branch" : ` — COA copied (${coaCopy.copied} accounts)`}`,
    branch.id,
    { coaCopy }
  );

  // Optional branch-admin assignment in the same request.
  let branchAdmin = null;
  if (body.branchAdminUserId) {
    const result = await assignBranchAdmin(ctx, branch, String(body.branchAdminUserId));
    if (result.error) {
      // Branch + COA already exist; surface the assignment failure clearly
      // instead of pretending the whole create failed.
      return NextResponse.json(
        {
          branch: serializeBranch(branch),
          coaCopy,
          warning: "Branch created, but the branch admin could not be assigned. Assign one from the branch list.",
        },
        { status: 201, headers: { "Cache-Control": "no-store" } }
      );
    }
    branchAdmin = result.assigned ?? null;
  }

  return NextResponse.json(
    {
      branch: serializeBranch(branch, { branchAdmins: branchAdmin ? [branchAdmin] : [] }),
      coaCopy,
      ...(coaCopy.ok
        ? {}
        : { warning: "Branch created without a chart-of-accounts copy. Re-run the COA copy before posting in this branch." }),
    },
    { status: 201, headers: { "Cache-Control": "no-store" } }
  );
}
