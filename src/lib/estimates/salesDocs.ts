import { prisma } from "@/lib/prisma";
import { actorHasPermission, type ErpActor } from "@/lib/auth/erpActor";
import { EstimatesError, str } from "./items";

/**
 * WCC / MIR as Sales-section documents — listing only (2026-12-24,
 * VIDEO-REVIEW item 4: audio 39:21-39:32 lists Invoice, DC, WCC, MIR,
 * Delivery Note Return inside Sales navigation; module 03 treats
 * WCC/MIR only as project final-invoice gates).
 *
 * This is a read-only register across all projects. The documents
 * themselves still live where they are created and approved:
 *  - WCC + register MIR: ProjectDocument kind wcc|mir (file-required,
 *    signed + approved before completion/final bill).
 *  - Material MIR: ProjectMaterialRequest mirStatus/mirSignedUrl
 *    (delivered with signed DC -> signed MIR -> PM/AM approves =
 *    installed). Surfaced here so Sales sees every MIR, not only the
 *    register copies.
 * No schema change, no writes: approving/signing stays in Projects,
 * so this listing can never bypass the completion gate.
 */

const db: any = prisma;

export interface SalesDocRow {
  id: string;
  kind: "wcc" | "mir";
  source: "register" | "material";
  title: string;
  projectId: string;
  projectNumber: string;
  projectName: string;
  customerName: string;
  status: string;
  signedByName: string | null;
  signedAt: Date | null;
  approvedBy: string | null;
  url: string | null;
  createdAt: Date;
}

const projectSelect = {
  id: true,
  projectNumber: true,
  name: true,
  customer: { select: { name: true } },
};

/**
 * Own-only scoping (QA 2026-12-25 H-8): estimates.view alone listed
 * WCC/MIR across every project. Unless the actor holds
 * projects.view_all / projects.manage, rows are limited to projects
 * they are seated/teamed on, created the source estimate for, or
 * logged/converted. Returns null for view-all, else the id list.
 */
async function ownProjectIds(actor?: ErpActor): Promise<string[] | null> {
  if (!actor) return [];
  if (actorHasPermission(actor, "projects.view_all") || actorHasPermission(actor, "projects.manage")) return null;
  let employeeId: string | null = null;
  if (actor.id && actor.role !== "anonymous") {
    const byId = await prisma.employee.findUnique({ where: { id: actor.id }, select: { id: true } }).catch(() => null);
    if (byId) employeeId = byId.id;
    else {
      const byUser = await prisma.employee.findUnique({ where: { erpUserId: actor.id }, select: { id: true } }).catch(() => null);
      employeeId = byUser?.id ?? null;
    }
  }
  const clauses: any[] = [];
  if (employeeId) {
    clauses.push(
      { managerId: employeeId }, { assistantManagerId: employeeId },
      { supervisorId: employeeId }, { engineerId: employeeId },
      { teamMembers: { some: { employeeId } } }
    );
  }
  if (actor.id) {
    const myEstimates = await prisma.estimate.findMany({
      where: { createdById: actor.id }, select: { id: true },
    }).catch(() => [] as Array<{ id: string }>);
    if (myEstimates.length) clauses.push({ estimateId: { in: myEstimates.map((e: any) => e.id) } });
    const convs = await db.estimateConversion.findMany({
      where: { createdById: actor.id, targetType: "project" }, select: { targetId: true },
    }).catch(() => [] as Array<{ targetId: string }>);
    if (convs.length) clauses.push({ id: { in: convs.map((c: any) => c.targetId) } });
  }
  if (actor.name) {
    const evs = await db.projectStageEvent.findMany({
      where: { action: "create_project", actor: actor.name }, select: { projectId: true },
    }).catch(() => [] as Array<{ projectId: string }>);
    if (evs.length) clauses.push({ id: { in: evs.map((e: any) => e.projectId) } });
  }
  if (!clauses.length) return [];
  const projects = await db.project.findMany({ where: { OR: clauses }, select: { id: true } });
  return projects.map((p: any) => p.id);
}

export async function listSalesDocs(params: URLSearchParams, actor?: ErpActor) {
  const kind = str(params.get("kind")).toLowerCase();
  if (kind && kind !== "wcc" && kind !== "mir")
    throw new EstimatesError(400, "kind must be wcc or mir.");
  const status = str(params.get("status"));
  const projectId = str(params.get("projectId"));
  const q = str(params.get("q") || params.get("search")).toLowerCase();

  const rows: SalesDocRow[] = [];
  const ownIds = await ownProjectIds(actor);
  // A requested projectId outside the own set must not widen the scope.
  const projectScope =
    ownIds === null ? {} : { projectId: { in: projectId && !ownIds.includes(projectId) ? [] : ownIds } };

  const registerDocs = await db.projectDocument.findMany({
    where: {
      kind: kind ? kind : { in: ["wcc", "mir"] },
      ...projectScope,
      ...(projectId ? { projectId } : {}),
      ...(status ? { status } : {}),
    },
    include: { project: { select: projectSelect } },
    orderBy: { createdAt: "desc" },
    take: 400,
  });
  for (const d of registerDocs) {
    rows.push({
      id: d.id,
      kind: d.kind,
      source: "register",
      title: d.title,
      projectId: d.projectId,
      projectNumber: d.project?.projectNumber || "",
      projectName: d.project?.name || "",
      customerName: d.project?.customer?.name || "",
      status: d.status,
      signedByName: d.signedByName || null,
      signedAt: d.signedAt || null,
      approvedBy: d.approvedBy || null,
      url: d.url || null,
      createdAt: d.createdAt,
    });
  }

  if (kind !== "wcc") {
    const materialMirs = await db.projectMaterialRequest.findMany({
      where: {
        ...projectScope,
        ...(projectId ? { projectId } : {}),
        OR: [
          { mirSignedUrl: { not: null } },
          { mirStatus: { in: ["approved", "rejected"] } },
          { status: { in: ["delivered", "installed"] } },
        ],
      },
      include: { project: { select: projectSelect } },
      orderBy: { updatedAt: "desc" },
      take: 400,
    });
    for (const m of materialMirs) {
      const mirStatus =
        m.mirStatus === "approved"
          ? "approved"
          : m.mirStatus === "rejected"
            ? "rejected"
            : "pending_approval";
      if (status && mirStatus !== status) continue;
      rows.push({
        id: m.id,
        kind: "mir",
        source: "material",
        title: `MIR — ${m.title} (${Number(m.qty) || 0} ${m.unit || "unit"})`,
        projectId: m.projectId,
        projectNumber: m.project?.projectNumber || "",
        projectName: m.project?.name || "",
        customerName: m.project?.customer?.name || "",
        status: mirStatus,
        signedByName: m.signedByName || m.mirSignedBy || null,
        signedAt: m.mirSignedAt || null,
        approvedBy: m.mirStatus === "approved" ? m.approvedBy || null : null,
        url: m.mirSignedUrl || null,
        createdAt: m.createdAt,
      });
    }
  }

  const filtered = q
    ? rows.filter((r) =>
        [r.title, r.projectNumber, r.projectName, r.customerName]
          .join(" ")
          .toLowerCase()
          .includes(q)
      )
    : rows;
  filtered.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  const isSignedApproved = (r: SalesDocRow) =>
    r.status === "approved" && Boolean(r.signedByName || r.signedAt) && Boolean(r.url);
  return {
    documents: filtered.slice(0, 400),
    summary: {
      total: filtered.length,
      wcc: filtered.filter((r) => r.kind === "wcc").length,
      mir: filtered.filter((r) => r.kind === "mir").length,
      approvedSigned: filtered.filter(isSignedApproved).length,
      pending: filtered.filter((r) => r.status === "pending_approval").length,
      rejected: filtered.filter((r) => r.status === "rejected").length,
    },
  };
}
