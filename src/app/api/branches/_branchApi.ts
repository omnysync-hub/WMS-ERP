/**
 * Shared helpers for the /api/branches routes (multi-branch slice 04).
 *
 * Authority model (CONTRACT.md):
 *  - Super Admin  = role "admin" with ErpUser.branchId = null. Only a super
 *    admin may create / edit / deactivate branches or assign branch admins.
 *  - Branch Admin = role "branch_admin", locked to ErpUser.branchId.
 *  - Branch user  = any other role with branchId set, locked to that branch.
 *  - UserBranchAccess rows grant explicit access to extra branches.
 *
 * The caller's identity always comes from the live DB session
 * (authenticateErpRequest) plus a fresh ErpUser.branchId read, never from
 * browser-supplied headers or the wms_branch cookie. The cookie is only a
 * scope *selector* for super admins; every route re-validates it.
 *
 * NOTE for the coordinator: the Prisma delegates below are accessed through
 * `any` casts because the generated client in this worktree predates the
 * Branch / UserBranchAccess models (schema slice). Once `prisma generate`
 * runs on the integrated tree these casts can be dropped without behaviour
 * change. Branch creation itself goes through lib/branch `createBranch`
 * with `copyCoaToBranch` injected as its COA-copy hook (see route.ts).
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { authenticateErpRequest } from "@/lib/auth/webAuth";
import { logBranchAudit } from "@/lib/branch/audit";
import { copyCoaToBranch } from "@/lib/branch/coa";

export const BRANCH_COOKIE = "wms_branch";
export const ALL_BRANCHES = "all";

export interface BranchRecord {
  id: string;
  code: string;
  name: string;
  address: string | null;
  phone: string | null;
  managerName: string | null;
  isMain: boolean;
  isActive: boolean;
  settings: unknown;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface BranchActorContext {
  userId: string;
  name: string;
  username: string;
  role: string;
  /** Home branch (ErpUser.branchId). Null for super admins / legacy users. */
  homeBranchId: string | null;
  isSuperAdmin: boolean;
  isBranchAdmin: boolean;
  /** Branch ids this actor may work in; "all" only for super admins. */
  allowedBranchIds: string[] | "all";
}

// Prisma delegates for models added by the schema slice (see header note).
export const branchDb = () => (prisma as any).branch;
export const userBranchAccessDb = () => (prisma as any).userBranchAccess;

export function jsonError(message: string, status: number, code?: string) {
  return NextResponse.json(
    { error: message, ...(code ? { code } : {}) },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

/**
 * Resolve the signed-in actor + branch authority from the DB session.
 * Returns { error } (401/503) instead of throwing.
 */
export async function resolveBranchActor(
  request: NextRequest
): Promise<{ ctx: BranchActorContext; error?: undefined } | { ctx?: undefined; error: NextResponse }> {
  let auth: Awaited<ReturnType<typeof authenticateErpRequest>>;
  try {
    auth = await authenticateErpRequest(request);
  } catch {
    return {
      error: NextResponse.json(
        { error: "Session check unavailable. Retry.", code: "SESSION_CHECK_UNAVAILABLE" },
        { status: 503, headers: { "Retry-After": "3" } }
      ),
    };
  }
  if (!auth) return { error: jsonError("Sign in required.", 401) };

  const role = (auth.user.role || "").toLowerCase();
  // Fresh read: branchId is not part of the session payload yet (auth slice),
  // and a branch reassignment must take effect immediately.
  let homeBranchId: string | null = null;
  try {
    const row = await (prisma as any).erpUser.findUnique({
      where: { id: auth.user.id },
      select: { branchId: true, status: true },
    });
    if (!row || row.status === "suspended") {
      return { error: jsonError("This account is suspended.", 403, "PERMISSION_DENIED") };
    }
    homeBranchId = row.branchId ?? null;
  } catch {
    // Pre-migration database without the branchId column: treat as legacy
    // (admin = super admin, everyone else unscoped) rather than 500ing.
    homeBranchId = null;
  }

  const isSuperAdmin = role === "admin" && !homeBranchId;
  const isBranchAdmin = role === "branch_admin";

  let allowedBranchIds: string[] | "all" = "all";
  if (!isSuperAdmin) {
    const allowed = new Set<string>();
    if (homeBranchId) allowed.add(homeBranchId);
    try {
      const grants = await userBranchAccessDb().findMany({
        where: { userId: auth.user.id },
        select: { branchId: true },
      });
      for (const g of grants) if (g.branchId) allowed.add(g.branchId);
    } catch {
      /* UserBranchAccess table not migrated yet — home branch only. */
    }
    allowedBranchIds = Array.from(allowed);
  }

  return {
    ctx: {
      userId: auth.user.id,
      name: auth.user.name || auth.user.username,
      username: auth.user.username,
      role,
      homeBranchId,
      isSuperAdmin,
      isBranchAdmin,
      allowedBranchIds,
    },
  };
}

/** Gate: super admin only (branch CRUD + branch-admin assignment). */
export async function requireSuperAdmin(request: NextRequest) {
  const resolved = await resolveBranchActor(request);
  if (resolved.error) return resolved;
  if (!resolved.ctx.isSuperAdmin) {
    return {
      ctx: undefined,
      error: jsonError(
        "Only a Super Admin (admin with no home branch) can manage branches.",
        403,
        "PERMISSION_DENIED"
      ),
    } as { ctx?: undefined; error: NextResponse };
  }
  return resolved;
}

export function canAccessBranch(ctx: BranchActorContext, branchId: string): boolean {
  return ctx.allowedBranchIds === "all" || ctx.allowedBranchIds.includes(branchId);
}

export function serializeBranch(b: BranchRecord, extra?: Record<string, unknown>) {
  return {
    id: b.id,
    code: b.code,
    name: b.name,
    address: b.address ?? null,
    phone: b.phone ?? null,
    managerName: b.managerName ?? null,
    isMain: Boolean(b.isMain),
    isActive: b.isActive !== false,
    settings: b.settings ?? null,
    createdAt: b.createdAt instanceof Date ? b.createdAt.toISOString() : b.createdAt,
    updatedAt: b.updatedAt instanceof Date ? b.updatedAt.toISOString() : b.updatedAt,
    ...(extra || {}),
  };
}

export const BRANCH_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{1,15}$/;

export function cleanBranchInput(body: any, partial: boolean) {
  const out: Record<string, unknown> = {};
  const errors: string[] = [];

  if (!partial || body.code !== undefined) {
    const code = String(body.code || "").trim().toUpperCase();
    if (!BRANCH_CODE_RE.test(code)) {
      errors.push("Branch code must be 2–16 characters: capital letters, numbers, dash or underscore (e.g. LHR-01).");
    } else out.code = code;
  }
  if (!partial || body.name !== undefined) {
    const name = String(body.name || "").trim();
    if (name.length < 2 || name.length > 80) errors.push("Branch name must be 2–80 characters.");
    else out.name = name;
  }
  for (const field of ["address", "phone", "managerName"] as const) {
    if (body[field] !== undefined) {
      const value = String(body[field] ?? "").trim().slice(0, field === "address" ? 300 : 80);
      if (field === "phone" && value && !/^[+\d][\d\s-]{6,29}$/.test(value)) {
        errors.push("Enter a valid branch phone number.");
      } else out[field] = value || null;
    }
  }
  if (body.isActive !== undefined) out.isActive = body.isActive === true;
  if (body.isMain !== undefined) out.isMain = body.isMain === true;
  if (body.settings !== undefined) {
    if (body.settings !== null && (typeof body.settings !== "object" || Array.isArray(body.settings))) {
      errors.push("Branch settings must be a JSON object.");
    } else out.settings = body.settings;
  }
  return { data: out, errors };
}

export async function getMainBranch(): Promise<BranchRecord | null> {
  try {
    return (
      (await branchDb().findFirst({ where: { isMain: true } })) ||
      (await branchDb().findFirst({ where: { code: "MAIN" } })) ||
      null
    );
  } catch {
    return null;
  }
}

/** Counts shown on the admin list; every probe is best-effort. */
export async function branchCounts(branchIds: string[]) {
  const counts: Record<string, { users: number; employees: number; accounts: number }> = {};
  for (const id of branchIds) counts[id] = { users: 0, employees: 0, accounts: 0 };
  if (!branchIds.length) return counts;
  const probe = async (delegate: any, key: "users" | "employees" | "accounts") => {
    try {
      const rows = await delegate.groupBy({
        by: ["branchId"],
        where: { branchId: { in: branchIds } },
        _count: { _all: true },
      });
      for (const r of rows) if (r.branchId && counts[r.branchId]) counts[r.branchId][key] = r._count._all;
    } catch {
      /* column/table not migrated yet */
    }
  };
  await Promise.all([
    probe((prisma as any).erpUser, "users"),
    probe((prisma as any).employee, "employees"),
    probe((prisma as any).account, "accounts"),
  ]);
  return counts;
}

/** Current branch admins (role branch_admin + home branch) per branch id. */
export async function branchAdminsByBranch(branchIds: string[]) {
  const map: Record<string, { id: string; name: string; username: string }[]> = {};
  if (!branchIds.length) return map;
  try {
    const admins = await (prisma as any).erpUser.findMany({
      where: { role: "branch_admin", branchId: { in: branchIds } },
      select: { id: true, name: true, username: true, branchId: true },
      orderBy: { name: "asc" },
    });
    for (const a of admins) {
      (map[a.branchId] ||= []).push({ id: a.id, name: a.name, username: a.username });
    }
  } catch {
    /* branchId column not migrated yet */
  }
  return map;
}

export async function logBranchChange(
  ctx: BranchActorContext,
  action: string,
  branchId: string | null,
  metadata?: unknown
) {
  // Branch-scoped audit (slice 18): stamps ActivityLog.branchId so the
  // entry appears in that branch admin's audit list; never throws.
  await logBranchAudit(
    { id: ctx.userId, name: ctx.name, role: ctx.role, branchId: ctx.homeBranchId, isSuperAdmin: ctx.isSuperAdmin },
    branchId,
    "branch.change",
    { type: "Branch", id: branchId },
    {
      description: action,
      category: "DATA_MUTATION",
      metadata: metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : null,
    }
  );
}

/**
 * Assign (or clear) the branch admin for a branch.
 *  - Assign: target user becomes role "branch_admin" with home branch = this
 *    branch, plus a UserBranchAccess grant. A super admin can never be
 *    demoted through this path (409) — that would lock the business out.
 *  - Clear (userId = null): current branch admins of this branch revert to
 *    role "manager" and stay in the branch as ordinary branch users.
 */
export async function assignBranchAdmin(
  ctx: BranchActorContext,
  branch: BranchRecord,
  userId: string | null
): Promise<{ error?: NextResponse; assigned?: { id: string; name: string; username: string } | null }> {
  if (!userId) {
    const current = await (prisma as any).erpUser.findMany({
      where: { role: "branch_admin", branchId: branch.id },
      select: { id: true, username: true },
    });
    if (current.length) {
      await (prisma as any).erpUser.updateMany({
        where: { id: { in: current.map((u: any) => u.id) } },
        data: { role: "manager" },
      });
      await logBranchChange(
        ctx,
        `Removed branch admin(s) ${current.map((u: any) => "@" + u.username).join(", ")} from branch ${branch.code} (reverted to manager)`,
        branch.id
      );
    }
    return { assigned: null };
  }

  const user = await (prisma as any).erpUser.findUnique({
    where: { id: userId },
    select: { id: true, name: true, username: true, role: true, status: true, branchId: true },
  });
  if (!user) return { error: jsonError("The selected user was not found.", 404) };
  if (user.status === "suspended") {
    return { error: jsonError("A suspended user cannot be made branch admin.", 409) };
  }
  if ((user.role || "").toLowerCase() === "admin" && !user.branchId) {
    return {
      error: jsonError(
        "That user is a Super Admin and cannot be demoted to branch admin here. Pick another user.",
        409,
        "SUPER_ADMIN_PROTECTED"
      ),
    };
  }

  await (prisma as any).$transaction(async (tx: any) => {
    await tx.erpUser.update({
      where: { id: user.id },
      data: { role: "branch_admin", branchId: branch.id },
    });
    try {
      await tx.userBranchAccess.upsert({
        where: { userId_branchId: { userId: user.id, branchId: branch.id } },
        update: {},
        create: { userId: user.id, branchId: branch.id, grantedById: ctx.userId },
      });
    } catch {
      /* grant table not migrated yet — home branch alone still scopes them */
    }
  });
  await logBranchChange(
    ctx,
    `Assigned @${user.username} as branch admin of ${branch.code} (${branch.name})`,
    branch.id,
    { branchAdminUserId: user.id }
  );
  return { assigned: { id: user.id, name: user.name, username: user.username } };
}

export interface CoaCopyResult {
  ok: boolean;
  source: "lib/branch" | "skipped";
  copied: number;
  skipped: number;
  error?: string;
}

/**
 * Trigger the chart-of-accounts copy for a branch via the lib/branch COA
 * service (`copyCoaToBranch`): clones the source (main) chart — including
 * legacy branchId=null rows — preserving codes/hierarchy and core-lock
 * flags, idempotently. Branch creation (route.ts) injects the same service
 * as createBranch's hook so it runs inside the create transaction; this
 * wrapper is for standalone re-runs (e.g. after a failed copy).
 */
export async function triggerBranchCoaCopy(
  targetBranchId: string,
  sourceBranchId: string | null
): Promise<CoaCopyResult> {
  if (sourceBranchId && sourceBranchId === targetBranchId) {
    return { ok: true, source: "skipped", copied: 0, skipped: 0 };
  }
  try {
    const result = await copyCoaToBranch(sourceBranchId, targetBranchId);
    return {
      ok: true,
      source: "lib/branch",
      copied: result.created,
      skipped: result.skipped,
    };
  } catch (err: any) {
    return {
      ok: false,
      source: "lib/branch",
      copied: 0,
      skipped: 0,
      error: err?.message || "Chart of accounts copy failed.",
    };
  }
}

/** Set (or clear, with null) the wms_branch scope cookie on a response. */
export function withBranchCookie(response: NextResponse, value: string | null) {
  if (value === null) {
    response.cookies.set(BRANCH_COOKIE, "", { path: "/", maxAge: 0, sameSite: "lax" });
  } else {
    // Not httpOnly on purpose: BranchSwitcher reads/writes it client-side.
    // It carries no authority — the server re-validates the scope per request.
    response.cookies.set(BRANCH_COOKIE, value, {
      path: "/",
      maxAge: 60 * 60 * 24 * 30,
      sameSite: "lax",
    });
  }
  return response;
}
