import { prisma } from "@/lib/prisma";

/**
 * Multi-branch scoping for the mobile API (slice 16).
 *
 * A technician is locked to their own branch: the actor's branchId
 * (stamped by slice 03 auth) wins, then Employee.branchId, then the
 * main branch. Old app versions send no branch information at all and
 * keep working unchanged — they simply see their (main-branch) data,
 * and every response field added here is additive.
 *
 * Rollout safety: until the Branch table / branchId columns land and
 * the MAIN row is seeded, resolution returns the unresolved MAIN
 * fallback and callers add NO branch filter or stamp, so behaviour is
 * exactly the pre-multi-branch behaviour. Once MAIN exists, filters
 * and stamps switch on. `any` casts are contained in this file so the
 * route files stay clean while the schema slice is in flight.
 */
export interface MobileBranch {
  id: string | null;
  code: string;
  name: string;
  isMain: boolean;
  /** True when a real Branch row was found: branchId filters/stamps are safe to apply. */
  resolved: boolean;
}

export const MAIN_BRANCH_FALLBACK: MobileBranch = {
  id: null,
  code: "MAIN",
  name: "Main Branch",
  isMain: true,
  resolved: false,
};

/** Public profile shape: branch {id, code, name}. */
export function branchProfile(branch: MobileBranch) {
  return { id: branch.id, code: branch.code, name: branch.name };
}

/** Actor branch as stamped by slice 03 (ErpActor / AuthenticatedCaller). */
export function actorBranchId(actor: unknown): string | null {
  const id = (actor as { branchId?: unknown } | null)?.branchId;
  return typeof id === "string" && id ? id : null;
}

export function actorIsSuperAdmin(actor: unknown): boolean {
  const a = actor as { isSuperAdmin?: unknown; role?: unknown } | null;
  if (a?.isSuperAdmin === true) return true;
  // Pre-slice-03 shape: plain admin with no branch lock is the super admin.
  const role = typeof a?.role === "string" ? a.role.toLowerCase() : "";
  return (role === "admin" || role === "superadmin") && !actorBranchId(actor);
}

// Telemetry pings arrive every 15-45s per technician: cache branch
// resolution briefly so scoping adds no per-ping round-trips. A branch
// transfer therefore takes effect within a minute.
const CACHE_MS = 60_000;
const branchCache = new Map<string, { branch: MobileBranch; expires: number }>();
const employeeBranchCache = new Map<string, { branchId: string | null; expires: number }>();

async function lookupBranch(branchId: string | null): Promise<MobileBranch> {
  const key = branchId ?? "__main__";
  const hit = branchCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.branch;
  let branch = MAIN_BRANCH_FALLBACK;
  try {
    const db = prisma as any;
    const row = branchId
      ? await db.branch.findUnique({
          where: { id: branchId },
          select: { id: true, code: true, name: true, isMain: true },
        })
      : await db.branch.findFirst({
          where: { OR: [{ isMain: true }, { code: "MAIN" }] },
          orderBy: { isMain: "desc" },
          select: { id: true, code: true, name: true, isMain: true },
        });
    if (row) {
      branch = {
        id: row.id,
        code: row.code || "MAIN",
        name: row.name || "Main Branch",
        isMain: Boolean(row.isMain) || row.code === "MAIN",
        resolved: true,
      };
    } else if (branchId) {
      // Employee points at a branch that no longer exists: fall back to main.
      return lookupBranch(null);
    }
  } catch {
    branch = MAIN_BRANCH_FALLBACK; // Branch table not migrated yet
  }
  branchCache.set(key, { branch, expires: Date.now() + CACHE_MS });
  return branch;
}

async function employeeBranchId(employeeId: string): Promise<string | null> {
  const hit = employeeBranchCache.get(employeeId);
  if (hit && hit.expires > Date.now()) return hit.branchId;
  let branchId: string | null = null;
  try {
    const row = await (prisma as any).employee.findUnique({
      where: { id: employeeId },
      select: { branchId: true },
    });
    branchId = typeof row?.branchId === "string" && row.branchId ? row.branchId : null;
  } catch {
    branchId = null; // Employee.branchId not migrated yet
  }
  employeeBranchCache.set(employeeId, { branchId, expires: Date.now() + CACHE_MS });
  return branchId;
}

/**
 * Branch for a mobile employee. `actorBranch` (slice 03) is used when
 * the actor IS the employee; pass `preferEmployee` when an office user
 * acts for a technician (expense filing) so the technician's own
 * branch is stamped, not the office user's.
 */
export async function branchForEmployee(
  employeeId: string,
  actorBranch?: string | null,
  preferEmployee = false
): Promise<MobileBranch> {
  const branchId = preferEmployee
    ? (await employeeBranchId(employeeId)) ?? actorBranch ?? null
    : actorBranch ?? (await employeeBranchId(employeeId));
  return lookupBranch(branchId);
}

/**
 * Prisma where fragment scoping a branchId-bearing model to this
 * branch. Main branch also matches null (pre-migration legacy rows),
 * per CONTRACT.md. Unresolved (pre-migration) adds no filter.
 */
export function branchWhere(branch: MobileBranch): Record<string, unknown> {
  if (!branch.resolved || !branch.id) return {};
  return branch.isMain
    ? { OR: [{ branchId: branch.id }, { branchId: null }] }
    : { branchId: branch.id };
}

/** Create-data stamp: {branchId} once resolved, nothing before that. */
export function branchStamp(branch: MobileBranch): Record<string, unknown> {
  return branch.resolved && branch.id ? { branchId: branch.id } : {};
}

/**
 * Cross-employee access (admin/HR viewing or acting for someone else):
 * super admin unrestricted; a branch-locked caller only reaches
 * employees of their own branch. Self-access is always allowed and
 * pre-migration everything behaves as before.
 */
export async function callerCanAccessEmployee(
  caller: unknown,
  employeeId: string
): Promise<boolean> {
  const c = caller as { id?: string } | null;
  if (!c?.id || c.id === employeeId) return true;
  if (actorIsSuperAdmin(caller)) return true;
  const callerBranch = await branchForEmployee(c.id, actorBranchId(caller));
  if (!callerBranch.resolved) return true;
  const targetBranch = await branchForEmployee(employeeId);
  if (!targetBranch.resolved) return true;
  return callerBranch.id === targetBranch.id;
}
