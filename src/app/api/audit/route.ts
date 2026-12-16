export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { AuditService } from "@/lib/services/AuditService";
import { requirePermission, resolveErpActorFromRequest } from "@/lib/auth/erpActor";
import {
  branchAuditWhere,
  branchLabelFor,
  listBranchLabels,
  logBranchAudit,
  resolveAuditScope,
  rowBranchId,
  type AuditScope,
  type BranchLabel,
} from "@/lib/branch/audit";

/**
 * Audit log API (multi-branch slice 18).
 *
 * Read scope (contract): Super Admin sees every branch and may filter with
 * ?branchId=<id>|all; a branch admin sees only their own branch (a foreign
 * ?branchId is refused); everyone else is denied.
 *
 * Immutability: entries are append-only. There is no edit or delete
 * endpoint — PUT/PATCH/DELETE return 405 and the legacy `clear_activities`
 * wipe now returns 410. Rollback execution is unchanged (it reverts a
 * business record and itself writes new audit entries; it never edits or
 * removes log rows) and stays super-admin/permission gated below.
 */

function auditForbidden(message: string) {
  return NextResponse.json(
    { success: false, error: message, code: "AUDIT_FORBIDDEN" },
    { status: 403 }
  );
}

function isUnknownBranchColumn(err: any): boolean {
  const msg = String(err?.message || "");
  return /branchId/.test(msg) && /(Unknown argument|does not exist|Unknown field)/i.test(msg);
}

interface ListFilters {
  category: string | null;
  actor: string | null;
  action: string | null;
  search: string;
  entityType: string | null;
}

async function fetchAuditList(
  scope: AuditScope,
  effectiveBranchId: string | null, // null = all branches (super admin only)
  branches: BranchLabel[],
  filters: ListFilters
) {
  const isMainFilter =
    !!effectiveBranchId && branches.some((b) => b.id === effectiveBranchId && b.isMain);

  const buildActivityWhere = (includeColumn: boolean) => {
    const and: any[] = [];
    if (effectiveBranchId) {
      and.push(branchAuditWhere(effectiveBranchId, { isMain: isMainFilter, includeColumn }));
    }
    if (filters.category && filters.category !== "ALL") and.push({ category: filters.category });
    if (filters.actor && filters.actor !== "ALL") and.push({ actorName: { contains: filters.actor } });
    if (filters.action) and.push({ action: { contains: filters.action } });
    if (filters.search) {
      and.push({
        OR: [
          { action: { contains: filters.search } },
          { actorName: { contains: filters.search } },
          { target: { contains: filters.search } },
        ],
      });
    }
    return and.length ? { AND: and } : {};
  };

  // RollbackLog carries no branchId (contract scopes ActivityLog only), so
  // snapshots cannot be attributed to a branch: super admin sees them all,
  // a branch admin sees none rather than another branch's records.
  const rollbackWhere: any = {};
  if (filters.entityType && filters.entityType !== "ALL") rollbackWhere.entityType = filters.entityType;
  if (filters.actor && filters.actor !== "ALL") rollbackWhere.actorName = { contains: filters.actor };
  if (filters.search) {
    rollbackWhere.OR = [
      { action: { contains: filters.search } },
      { entityNumber: { contains: filters.search } },
      { actorName: { contains: filters.search } },
    ];
  }
  const showRollbacks = scope.isSuperAdmin;

  const run = (includeColumn: boolean) =>
    Promise.all([
      prisma.activityLog.findMany({
        where: buildActivityWhere(includeColumn) as any,
        orderBy: { timestamp: "desc" },
        take: 100,
      }),
      showRollbacks
        ? prisma.rollbackLog.findMany({ where: rollbackWhere, orderBy: { timestamp: "desc" }, take: 100 })
        : Promise.resolve([] as any[]),
      prisma.activityLog.count({ where: buildActivityWhere(includeColumn) as any }),
      showRollbacks ? prisma.rollbackLog.count() : Promise.resolve(0),
      showRollbacks
        ? prisma.rollbackLog.count({ where: { status: "ACTIVE", canRollback: true } })
        : Promise.resolve(0),
      showRollbacks
        ? prisma.rollbackLog.count({ where: { status: "ROLLED_BACK" } })
        : Promise.resolve(0),
    ]);

  try {
    return await run(true);
  } catch (err) {
    // ActivityLog.branchId not migrated yet: match the metadata stamp only.
    if (effectiveBranchId && isUnknownBranchColumn(err)) return run(false);
    throw err;
  }
}

export async function GET(req: NextRequest) {
  try {
    const actor = resolveErpActorFromRequest(req);
    const scope = await resolveAuditScope(actor as any);
    if (!scope.allowed) {
      return auditForbidden(
        "Forbidden: the audit log is available to the super admin and branch admins only."
      );
    }

    const { searchParams } = new URL(req.url);
    const requestedBranch = searchParams.get("branchId");
    const branches = await listBranchLabels();

    let effectiveBranchId: string | null = null;
    if (scope.isBranchAdmin) {
      if (requestedBranch && requestedBranch !== "all" && requestedBranch !== scope.branchId) {
        return auditForbidden("Forbidden: branch admins can only view their own branch's audit log.");
      }
      effectiveBranchId = scope.branchId;
    } else if (requestedBranch && requestedBranch !== "all") {
      effectiveBranchId = requestedBranch;
    }

    const filters: ListFilters = {
      category: searchParams.get("category"),
      actor: searchParams.get("actor"),
      action: searchParams.get("action"),
      search: searchParams.get("search") || "",
      entityType: searchParams.get("entityType"),
    };

    const [
      rawActivities,
      rollbacks,
      totalActivities,
      totalRollbacks,
      availableForRollback,
      executedRollbacks,
    ] = await fetchAuditList(scope, effectiveBranchId, branches, filters);

    const activities = (rawActivities as any[]).map((row) => {
      const branchId = rowBranchId(row);
      const { branchCode, branchLabel } = branchLabelFor(branchId, branches);
      return { ...row, branchId, branchCode, branchLabel };
    });

    return NextResponse.json({
      success: true,
      activities,
      rollbacks,
      // Filter options: super admin gets every branch, branch admin only
      // their own (the UI renders it as a fixed badge, not a picker).
      branches: scope.isSuperAdmin
        ? branches
        : branches.filter((b) => b.id === scope.branchId),
      scope: {
        isSuperAdmin: scope.isSuperAdmin,
        isBranchAdmin: scope.isBranchAdmin,
        branchId: effectiveBranchId,
        ownBranchId: scope.branchId,
      },
      stats: {
        totalActivities,
        totalRollbacks,
        availableForRollback,
        executedRollbacks,
      },
    });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { action, ...payload } = body;

    // The audit log is immutable: the legacy wipe is gone for every role,
    // including super admin. Answered before any permission gate so the
    // refusal is unambiguous.
    if (action === "clear_activities") {
      return NextResponse.json(
        {
          success: false,
          error: "Audit log entries are immutable and cannot be cleared or deleted.",
          code: "AUDIT_IMMUTABLE",
        },
        { status: 410 }
      );
    }

    // log_activity is fire-and-forget telemetry from every signed-in role.
    // Rollback keeps its own permission; a branch admin may not execute one
    // (snapshots are not branch-attributable — super admin / audit.rollback
    // holders only, as before).
    const gate =
      action === "log_activity"
        ? (() => {
            const actor = resolveErpActorFromRequest(req);
            return !actor.role || actor.role === "anonymous"
              ? { actor, error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }
              : { actor };
          })()
        : requirePermission(req, action === "rollback" ? "audit.rollback" : "audit.view_logs");
    if (gate.error) return gate.error;

    switch (action) {
      case "log_activity": {
        const activityPayload = (payload as any).activity || payload;
        // Stamp the actor's own branch (null for super admin / legacy users
        // = Main). A client-supplied branchId is honoured only for the
        // super admin; branch users cannot attribute entries elsewhere.
        const scope = await resolveAuditScope(gate.actor as any);
        const actorBranchId = (gate.actor as any).branchId ?? scope.branchId ?? null;
        const branchId = scope.isSuperAdmin
          ? activityPayload.branchId ?? actorBranchId
          : actorBranchId;
        const log = await logBranchAudit(
          gate.actor as any,
          branchId,
          activityPayload.actionKey || "activity.logged",
          activityPayload.target || "System Interface",
          {
            description: activityPayload.actionText || activityPayload.action || "User interaction",
            category: activityPayload.category || "UI_CLICK",
            target: activityPayload.target || "System Interface",
            metadata:
              activityPayload.metadata && typeof activityPayload.metadata === "object"
                ? activityPayload.metadata
                : activityPayload.metadata
                  ? { raw: activityPayload.metadata }
                  : null,
            ipAddress:
              activityPayload.ipAddress ||
              req.headers.get("x-forwarded-for") ||
              "127.0.0.1 (Local Session)",
          }
        );
        return NextResponse.json({ success: true, log }, { status: 201 });
      }

      case "rollback": {
        const scope = await resolveAuditScope(gate.actor as any);
        if (scope.isBranchAdmin) {
          return auditForbidden(
            "Forbidden: rollback execution is restricted to the super admin."
          );
        }
        const rollbackLogId = payload.rollbackLogId || payload.rollbackId;
        const reason = payload.reason;
        if (!rollbackLogId) {
          return NextResponse.json({ error: "Missing rollbackLogId" }, { status: 400 });
        }
        const result = await AuditService.executeRollback(
          rollbackLogId,
          gate.actor.name,
          reason || "User triggered instant state rollback"
        );
        return NextResponse.json({ success: true, rollback: result });
      }

      default:
        return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
    }
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

/* Immutable: no edit/delete endpoints exist for audit entries. These
   handlers exist only to refuse explicitly instead of 404ing. */
function immutableRefusal() {
  return NextResponse.json(
    {
      success: false,
      error: "Audit log entries are immutable and cannot be edited or deleted.",
      code: "AUDIT_IMMUTABLE",
    },
    { status: 405 }
  );
}

export async function PUT() {
  return immutableRefusal();
}

export async function PATCH() {
  return immutableRefusal();
}

export async function DELETE() {
  return immutableRefusal();
}
