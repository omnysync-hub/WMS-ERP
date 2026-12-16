/**
 * Branch-scoped audit logging (multi-branch slice 18).
 *
 * Every branch-relevant mutation should leave an immutable ActivityLog row
 * stamped with the branch it belongs to:
 *
 *   import { logBranchAudit } from "@/lib/branch/audit";
 *
 *   // Branch created by the super admin (branches API):
 *   await logBranchAudit(actor, branch.id, "branch.created",
 *     { type: "Branch", id: branch.id, number: branch.code },
 *     { description: `Branch ${branch.code} (${branch.name}) created` });
 *
 *   // Stock/cash transfer approved (branch-transfers API). Log once per
 *   // side so each branch admin sees the entry in their own audit list:
 *   await logBranchAudit(actor, transfer.fromBranchId, "branch_transfer.approved",
 *     { type: "BranchTransfer", id: transfer.id, number: transfer.transferNo },
 *     { description: `Transfer ${transfer.transferNo} approved (sending)`,
 *       metadata: { toBranchId: transfer.toBranchId, amount: transfer.amount } });
 *   await logBranchAudit(actor, transfer.toBranchId, "branch_transfer.approved",
 *     { type: "BranchTransfer", id: transfer.id, number: transfer.transferNo },
 *     { description: `Transfer ${transfer.transferNo} approved (receiving)`,
 *       metadata: { fromBranchId: transfer.fromBranchId, amount: transfer.amount } });
 *
 * Immutability: this module only ever INSERTs. There is deliberately no
 * update/delete helper, and /api/audit exposes no edit/delete endpoint
 * (the legacy `clear_activities` wipe was removed in this slice).
 *
 * Transition safety: ActivityLog.branchId and the Branch model land in the
 * schema slice. Until that migration is applied the generated Prisma client
 * rejects the unknown `branchId` argument, so the write retries without the
 * column and relies on the branchId embedded in `metadata` JSON (always
 * written, first key) — the audit row is never lost and callers never break.
 * The list endpoint matches on the column OR that metadata stamp, so rows
 * written either side of the migration are found.
 */
import { prisma } from "@/lib/prisma";

/** Structural actor shape — compatible with ErpActor once it gains
 *  branchId/isSuperAdmin (auth slice), and with plain {id,name,role}. */
export interface BranchAuditActor {
  id?: string | null;
  name?: string | null;
  role?: string | null;
  branchId?: string | null;
  isSuperAdmin?: boolean | null;
}

export type BranchAuditEntity =
  | string
  | { type: string; id?: string | null; number?: string | null };

export interface BranchAuditDetail {
  /** Human-readable action text stored in ActivityLog.action. Defaults to
   *  a prettified form of the action key. */
  description?: string;
  category?: string;
  target?: string | null;
  metadata?: Record<string, unknown> | null;
  ipAddress?: string | null;
}

/** Well-known branch audit action keys (free-form strings also accepted). */
export const BRANCH_AUDIT_ACTIONS = {
  branchCreated: "branch.created",
  branchUpdated: "branch.updated",
  branchDeactivated: "branch.deactivated",
  branchActivated: "branch.activated",
  branchSwitched: "branch.switched",
  userBranchAccessGranted: "branch.user_access_granted",
  userBranchAccessRevoked: "branch.user_access_revoked",
  transferCreated: "branch_transfer.created",
  transferSubmitted: "branch_transfer.submitted",
  transferApproved: "branch_transfer.approved",
  transferRejected: "branch_transfer.rejected",
  transferDispatched: "branch_transfer.dispatched",
  transferReceived: "branch_transfer.received",
  transferCancelled: "branch_transfer.cancelled",
} as const;

function prettifyAction(action: string): string {
  return action
    .replace(/[._-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function entityTarget(entity: BranchAuditEntity): string {
  if (typeof entity === "string") return entity;
  const ref = entity.number || entity.id;
  return ref ? `${entity.type}:${ref}` : entity.type;
}

/**
 * Write one immutable, branch-scoped ActivityLog entry.
 *
 * @param actor    Who did it (ErpActor or compatible).
 * @param branchId Branch the entry belongs to. Null = Main Branch / global
 *                 (legacy convention: null branchId means Main).
 * @param action   Action key, e.g. "branch_transfer.approved", or plain text.
 * @param entity   "BranchTransfer:<id>" or { type, id, number }.
 * @param detail   Description string, or structured detail/metadata.
 * @returns The created log row, or null if the write failed. Never throws:
 *          auditing must not break the mutation it records.
 */
export async function logBranchAudit(
  actor: BranchAuditActor | null | undefined,
  branchId: string | null | undefined,
  action: string,
  entity: BranchAuditEntity,
  detail?: string | BranchAuditDetail | null
): Promise<any | null> {
  try {
    const d: BranchAuditDetail =
      typeof detail === "string" ? { description: detail } : detail || {};
    const target = d.target ?? entityTarget(entity);
    const entityType = typeof entity === "string" ? entity.split(":")[0] : entity.type;
    const entityId = typeof entity === "string" ? entity.split(":")[1] || null : entity.id || null;
    const entityNumber = typeof entity === "string" ? null : entity.number || null;

    // branchId FIRST so the metadata stamp is a stable, searchable prefix
    // (`"branchId":"<id>"`) for pre-migration rows.
    const metadata = JSON.stringify({
      branchId: branchId ?? null,
      actionKey: action,
      entityType,
      entityId,
      entityNumber,
      ...(d.metadata || {}),
    });

    const base = {
      actorId: actor?.id && actor.id !== "anonymous" ? actor.id : null,
      actorName: actor?.name || "System",
      actorRole: actor?.role || "system",
      category: d.category || "DATA_MUTATION",
      action: d.description || prettifyAction(action),
      target,
      metadata,
      ipAddress: d.ipAddress || "127.0.0.1 (Local Session)",
    };

    try {
      // `as any`: branchId exists once the schema slice lands; before that
      // Prisma rejects the unknown argument and we retry without it.
      return await prisma.activityLog.create({
        data: { ...base, branchId: branchId ?? null } as any,
      });
    } catch (err: any) {
      const msg = String(err?.message || "");
      const unknownBranchArg =
        /branchId/.test(msg) && /(Unknown argument|does not exist|Unknown field)/i.test(msg);
      if (!unknownBranchArg) throw err;
      return await prisma.activityLog.create({ data: base as any });
    }
  } catch (err) {
    console.error("Failed writing branch audit log", err);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Audit list scoping                                                  */
/* ------------------------------------------------------------------ */

export interface AuditScope {
  /** Super admin: sees every branch (and may filter to one). */
  isSuperAdmin: boolean;
  /** Branch admin: sees only their own branch. */
  isBranchAdmin: boolean;
  /** Actor's home branch when known (branch admin's own branch; also set
   *  for denied branch users so their telemetry can be branch-stamped).
   *  Null for super admin / unknown. */
  branchId: string | null;
  /** False for everyone else — the audit list is denied to them. */
  allowed: boolean;
}

/**
 * Resolve who may read the audit list, per contract:
 *   - `admin` with branchId=null (or isSuperAdmin) -> Super Admin, all branches
 *   - `branch_admin` (or an admin locked to a branch) -> own branch only
 *   - everyone else -> denied
 *
 * If the actor carries no branchId yet (signed headers predate the auth
 * slice), fall back to the ErpUser row; before the schema slice that lookup
 * simply fails and role alone decides (admin = super, branch_admin without
 * a resolvable branch = denied rather than leaking every branch).
 */
export async function resolveAuditScope(
  actor: BranchAuditActor | null | undefined
): Promise<AuditScope> {
  const denied: AuditScope = { isSuperAdmin: false, isBranchAdmin: false, branchId: null, allowed: false };
  const role = (actor?.role || "").toLowerCase();
  if (!role || role === "anonymous") return denied;

  let branchId: string | null = actor?.branchId ?? null;
  const needsBranch = branchId === null && actor?.isSuperAdmin !== true && role !== "admin";
  if (needsBranch && actor?.id && actor.id !== "anonymous") {
    try {
      const user = await (prisma as any).erpUser.findUnique({
        where: { id: actor.id },
        select: { branchId: true },
      });
      branchId = user?.branchId ?? null;
    } catch {
      // ErpUser.branchId not in schema yet — role-only decision below.
    }
  }

  // Explicit isSuperAdmin (signed headers) is authoritative, matching
  // branchContext.isSuperAdminActor; otherwise admin + no branch = super.
  const isSuper =
    typeof actor?.isSuperAdmin === "boolean"
      ? actor.isSuperAdmin
      : role === "admin" && !branchId;
  if (isSuper) {
    return { isSuperAdmin: true, isBranchAdmin: false, branchId: null, allowed: true };
  }
  if (role === "branch_admin" || (role === "admin" && branchId)) {
    if (!branchId) return denied; // branch admin with no branch: fail closed
    return { isSuperAdmin: false, isBranchAdmin: true, branchId, allowed: true };
  }
  return { ...denied, branchId };
}

export interface BranchLabel {
  id: string;
  code: string;
  name: string;
  isMain: boolean;
}

/** All branches for labels/filter options. Empty until the Branch model
 *  lands (callers then fall back to legacy "Main Branch" labelling). */
export async function listBranchLabels(): Promise<BranchLabel[]> {
  try {
    const branches = await (prisma as any).branch.findMany({
      select: { id: true, code: true, name: true, isMain: true },
      orderBy: [{ isMain: "desc" }, { name: "asc" }],
    });
    return Array.isArray(branches) ? branches : [];
  } catch {
    return [];
  }
}

/** Display label for a log row's branch. Null branchId = Main (legacy). */
export function branchLabelFor(
  branchId: string | null | undefined,
  branches: BranchLabel[]
): { branchCode: string | null; branchLabel: string } {
  if (!branchId) {
    const main = branches.find((b) => b.isMain);
    return {
      branchCode: main?.code ?? "MAIN",
      branchLabel: main ? `${main.name} (${main.code})` : "Main Branch",
    };
  }
  const branch = branches.find((b) => b.id === branchId);
  if (branch) return { branchCode: branch.code, branchLabel: `${branch.name} (${branch.code})` };
  return { branchCode: null, branchLabel: `Branch ${branchId.slice(0, 8)}…` };
}

/** Effective branchId of a stored row: column if present, else the
 *  metadata stamp written by logBranchAudit before the migration. */
export function rowBranchId(row: { branchId?: string | null; metadata?: string | null }): string | null {
  if (row.branchId) return row.branchId;
  if (row.metadata) {
    try {
      const parsed = JSON.parse(row.metadata);
      if (parsed && typeof parsed.branchId === "string") return parsed.branchId;
    } catch {
      // Non-JSON metadata — no stamp to recover.
    }
  }
  return null;
}

/**
 * Prisma where-fragment restricting ActivityLog rows to one branch.
 * Matches the branchId column, the pre-migration metadata stamp, and —
 * for the main branch — legacy null-branchId rows (null = Main).
 * Returns null when the column does not exist yet and the caller must
 * filter in memory instead (signalled via `columnMissing` handling in the
 * route: it retries with metadata-only matching).
 */
export function branchAuditWhere(
  branchId: string,
  opts: { isMain?: boolean; includeColumn?: boolean } = {}
): Record<string, unknown> {
  const clauses: Record<string, unknown>[] = [
    { metadata: { contains: `"branchId":"${branchId}"` } },
  ];
  if (opts.includeColumn !== false) clauses.unshift({ branchId });
  if (opts.isMain) {
    if (opts.includeColumn !== false) {
      clauses.push({ branchId: null });
    } else {
      // Pre-migration: legacy Main rows carry no stamp (or a null stamp);
      // every row stamped with a real branch id belongs elsewhere.
      clauses.push({ metadata: null });
      clauses.push({ metadata: { not: { contains: '"branchId":"' } } });
    }
  }
  return { OR: clauses };
}
