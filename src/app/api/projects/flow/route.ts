export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, requireJobsPermission, resolveJobsActor, type ErpActor } from "@/lib/auth/erpActor";
import { canViewPrs } from "@/lib/procurement/prRules";
import { pktDateString, pktDayFromString, pktStartOfDay, pktTodayStart } from "@/lib/pktTime";
import { generateJobNumber } from "@/lib/sequenceUtils";
import { computeTrackControl, type TrackControlResult } from "@/lib/projects/trackControl";
import { getTrackControlSettings } from "@/lib/projects/trackControlSettings";

/**
 * Projects flow API (2026-12-16, Projects handling flow + Track & Control).
 * Contract: audits/wms-erp/projects-module-2026-12-16/CONTRACT.md (worker B).
 *
 * New models/fields (ProjectBoqRevision, ProjectBudgetHead, ProjectStageEvent,
 * ProjectPettyCashDay/Entry, ProjectMaterialRequest, ProjectDailyProgress,
 * ProjectAssetCustody, ProjectOverrunIssue, ProjectAuditCheck, Project.stage
 * & friends, BOQItem.costRate/marginPercent, Job.projectId) are worker A's
 * schema; they are accessed through `db` (prisma as any) with the exact
 * contract names so this file typechecks before/after that schema lands.
 * Existing models keep their typed client. computeTrackControl is worker A's
 * lib, imported per the contract signature; local types below mirror it.
 */

// TrackControlResult / settings shapes come from worker A's lib:
// settings = { warnPercent, overrunMode: "warn_approval" | "block" }.
// API responses also expose `mode` as an alias of overrunMode for the UI.
interface TrackSettings { warnPercent: number; mode: "warn_approval" | "block"; overrunMode: "warn_approval" | "block" }

const db = prisma as any;

const STAGES = ["inquiry", "boq", "drawings", "assigned", "in_execution", "work_completed", "audit", "billed", "closed", "warranty"] as const;
const BUDGET_HEADS = ["material", "labour", "petty_cash", "transport", "other"] as const;
const AUDIT_CHECKLIST: Array<{ checkKey: string; label: string }> = [
  { checkKey: "boq_vs_actual", label: "BOQ quantities vs actual usage verified" },
  { checkKey: "material_dc_mir", label: "Material DCs signed and MIRs approved" },
  { checkKey: "petty_cash", label: "Petty cash days closed, approved and cleared / claims paid" },
  { checkKey: "assets_returned", label: "All issued assets/tools returned" },
  { checkKey: "documents", label: "Drawings, WCC, reports and as-builts on file" },
  { checkKey: "billing_advance_retention", label: "Advance, progress bills and retention reconciled" },
  { checkKey: "snag_list", label: "Snag list cleared" },
  { checkKey: "warranty_terms", label: "Warranty / defect period recorded" },
];

// ---------------------------------------------------------------------------
// Small helpers (same shapes as src/app/api/projects/route.ts)
// ---------------------------------------------------------------------------
function err(message: string, status = 400, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ error: message, ...extra }, { status });
}
function permissionDenied(actor: ErpActor, what: string) {
  return NextResponse.json(
    { error: `Forbidden: role '${actor.role}' lacks permission '${what}'`, code: "PERMISSION_DENIED", role: actor.role },
    { status: 403 }
  );
}
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
const round2 = (n: number) => Math.round(n * 100) / 100;
const isNonNeg = (v: unknown) => v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0;
const isPos = (v: unknown) => isNonNeg(v) && Number(v) > 0;
const isPct = (v: unknown) => isNonNeg(v) && Number(v) <= 100;

/** Parse a payload date as an Asia/Karachi calendar day (DD/MM/YYYY picker sends YYYY-MM-DD). */
function parsePktDate(v: unknown): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const text = String(v).trim();
  // Full ISO instant (has Z / offset): keep the instant as-is.
  if (/T.*(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
    const d = new Date(text);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const day = pktDayFromString(text);
  return day ? pktStartOfDay(day.year, day.month, day.day) : null;
}

async function resolveActorEmployeeId(actor: ErpActor): Promise<string | null> {
  if (!actor || !actor.id || actor.role === "anonymous") return null;
  const byId = await prisma.employee.findUnique({ where: { id: actor.id }, select: { id: true } });
  if (byId) return byId.id;
  const byUser = await prisma.employee.findUnique({ where: { erpUserId: actor.id }, select: { id: true } });
  return byUser?.id ?? null;
}

interface ActorContext {
  actor: ErpActor;
  has: (key: string) => boolean;
  employeeId: string | null;
}
async function actorContext(actor: ErpActor): Promise<ActorContext> {
  return { actor, has: (k) => actorHasPermission(actor, k), employeeId: await resolveActorEmployeeId(actor) };
}
const isPM = (ctx: ActorContext, p: any) => !!ctx.employeeId && !!p?.managerId && ctx.employeeId === p.managerId;
const isAM = (ctx: ActorContext, p: any) => !!ctx.employeeId && !!p?.assistantManagerId && ctx.employeeId === p.assistantManagerId;
const isSupervisor = (ctx: ActorContext, p: any) => !!ctx.employeeId && !!p?.supervisorId && ctx.employeeId === p.supervisorId;
async function isTeamMember(ctx: ActorContext, projectId: string): Promise<boolean> {
  if (!ctx.employeeId) return false;
  const m = await prisma.projectTeamMember.findUnique({
    where: { projectId_employeeId: { projectId, employeeId: ctx.employeeId } },
    select: { id: true },
  });
  return !!m;
}

async function loadProject(projectId: unknown): Promise<any | null> {
  const id = str(projectId);
  if (!id) return null;
  return db.project.findUnique({ where: { id }, include: { customer: true } });
}

/** Write a ProjectStageEvent (best-effort inside caller tx when provided). */
async function stageEvent(client: any, projectId: string, stage: string, action: string, actor: ErpActor, notes?: string | null) {
  await client.projectStageEvent.create({
    data: { projectId, stage, action, actor: actor.name || actor.role, notes: notes || null },
  });
}

/**
 * Move project to `stage` (+ extra field updates) and log the event atomically.
 * No-op stage value still logs the action against the current stage.
 */
async function setStage(project: any, stage: string, action: string, actor: ErpActor, extra: Record<string, unknown> = {}, notes?: string | null) {
  const target = (STAGES as readonly string[]).includes(stage) ? stage : project.stage || "inquiry";
  return db.$transaction(async (tx: any) => {
    const updated = await tx.project.update({ where: { id: project.id }, data: { ...extra, stage: target } });
    await stageEvent(tx, project.id, target, action, actor, notes);
    return updated;
  });
}

/** Log an action without changing stage. */
async function logEvent(project: any, action: string, actor: ErpActor, notes?: string | null) {
  try {
    await stageEvent(db, project.id, project.stage || "inquiry", action, actor, notes);
  } catch {
    /* event log must never break the action itself */
  }
}

// ---------------------------------------------------------------------------
// Track & Control settings + computation
// ---------------------------------------------------------------------------
async function readTrackSettings(): Promise<TrackSettings> {
  const s = await getTrackControlSettings();
  return { warnPercent: s.warnPercent, mode: s.overrunMode, overrunMode: s.overrunMode } as TrackSettings;
}

/** Gather every actual/committed feed for one project and run the lib. */
async function buildTrackControl(projectId: string, settings: TrackSettings): Promise<TrackControlResult> {
  const [boqItems, budgetHeads, materialRequests, pettyEntries, expenses, requisitions] = await Promise.all([
    db.bOQItem.findMany({ where: { projectId }, orderBy: { itemCode: "asc" } }),
    db.projectBudgetHead.findMany({ where: { projectId } }),
    db.projectMaterialRequest.findMany({ where: { projectId } }),
    db.projectPettyCashEntry.findMany({ where: { projectId } }),
    prisma.projectExpense.findMany({ where: { projectId } }),
    prisma.purchaseRequisition.findMany({
      where: { projectId },
      include: { items: true, purchaseOrders: { select: { id: true, status: true, totalAmount: true } } },
    }),
  ]);
  // Committed PR/PO money: approved-ish PR lines, or live PO totals once a
  // PO exists (never both). A PR already linked from a material request
  // (prId) is the same commitment as that request — count it once (H4).
  // BOQ-generated PR lines carry estimatedPrice = BOQ sale rate; cost
  // control must use the BOQ cost rate for those lines.
  const linkedPrIds = new Set(materialRequests.map((m: any) => m.prId).filter(Boolean));
  const boqById = new Map<string, any>(boqItems.map((b: any) => [b.id, b]));
  const committed = requisitions
    .filter((r: any) => !["draft", "rejected"].includes(r.status) && !linkedPrIds.has(r.id))
    .map((r: any) => {
      const poTotal = (r.purchaseOrders || [])
        .filter((po: any) => po.status !== "cancelled")
        .reduce((a: number, po: any) => a + Math.max(0, num(po.totalAmount)), 0);
      const prTotal = (r.items || []).reduce((a: number, it: any) => {
        const boq = it.boqItemId ? boqById.get(it.boqItemId) : null;
        const rate = boq && num(boq.costRate) > 0 ? num(boq.costRate) : num(it.estimatedPrice);
        return a + Math.max(0, num(it.quantity)) * Math.max(0, rate);
      }, 0);
      return { amount: poTotal > 0 ? poTotal : prTotal, head: "material", status: r.status };
    })
    .filter((c: any) => c.amount > 0);

  // NOTE (lib double-count rule): petty entries and ProjectExpense rows are
  // summed by computeTrackControl, so petty spends are NOT mirrored into
  // ProjectExpense below; only petty_topup funding is (lib excludes it).
  return computeTrackControl({
    boqItems,
    budgetHeads,
    materialRequests,
    pettyEntries,
    expenses,
    committed,
    settings: { warnPercent: settings.warnPercent, overrunMode: settings.mode },
  });
}

/**
 * Overrun gate for money-adding actions (material request, petty entry,
 * budget save). Projected spend (committed + actual + new amount) over the
 * quoted/budget basis:
 *  - an approved ProjectOverrunIssue for the item/head already exists -> pass
 *  - block mode -> 409 unless such an approved issue exists
 *  - warn_approval -> 409 OVERRUN_WARNING until payload.acknowledgeOverrun,
 *    then an open ProjectOverrunIssue is created and the action proceeds.
 */
async function overrunGate(opts: {
  project: any;
  actor: ErpActor;
  payload: any;
  addAmount: number;
  boqItemId?: string | null;
  head?: string | null;
  title: string;
}): Promise<{ blocked: NextResponse } | { issue: any | null }> {
  const { project, payload, addAmount } = opts;
  if (!(addAmount > 0)) return { issue: null };
  const settings = await readTrackSettings();
  let tc: TrackControlResult;
  try {
    tc = await buildTrackControl(project.id, settings);
  } catch {
    // Fail closed (audit H4): a tracking read failure must not silently
    // wave spend through the gate.
    return { blocked: err("Track & Control could not be read, so the overrun gate cannot verify this spend. Retry; if it persists, contact admin.", 503, { code: "TRACK_UNAVAILABLE" }) };
  }
  let basis = 0;
  let spent = 0;
  let label = "";
  if (opts.boqItemId) {
    const item = (tc.perItem || []).find((i) => i.boqItemId === opts.boqItemId);
    if (item) {
      basis = num(item.costQuoted) > 0 ? num(item.costQuoted) : num(item.quotedAmount);
      spent = num(item.committed) + num(item.actual);
      label = `BOQ item ${item.itemCode} (${item.description})`;
    }
  }
  if (!basis && opts.head) {
    const head = (tc.perHead || []).find((h) => h.head === opts.head);
    if (head) {
      basis = num(head.budget) > 0 ? num(head.budget) : num(head.quoted);
      spent = num(head.committed) + num(head.actual);
      label = `budget head '${opts.head}'`;
    }
  }
  if (!basis) {
    // No quoted/budget basis: spend is unbudgeted, not automatically fine.
    basis = 0;
    spent = num(tc.totals?.exposure);
    label = label || "this project (no approved budget / quoted cost basis)";
  }
  const projected = spent + addAmount;
  if (basis > 0 && projected <= basis + 0.01) return { issue: null };

  const approved = await db.projectOverrunIssue.findFirst({
    where: {
      projectId: project.id,
      status: "approved",
      ...(opts.boqItemId ? { boqItemId: opts.boqItemId } : {}),
      ...(opts.head && !opts.boqItemId ? { head: opts.head } : {}),
    },
    orderBy: { createdAt: "desc" },
  });
  // An approved issue covers only up to its approved projected amount,
  // not any future amount forever (audit H4).
  if (approved && num(approved.actualAmount) >= projected - 0.01) return { issue: null };

  const detail = {
    code: "OVERRUN",
    label,
    basis: round2(basis),
    spent: round2(spent),
    addAmount: round2(addAmount),
    projected: round2(projected),
    overBy: round2(projected - basis),
    mode: settings.mode,
  };
  if (settings.mode === "block") {
    return {
      blocked: err(
        `Blocked: this would exceed the quoted amount for ${label} by PKR ${round2(projected - basis).toLocaleString()}. ` +
          `Raise an overrun issue and get it approved first (Settings: project overrun mode = block).`,
        409,
        detail
      ),
    };
  }
  if (!payload?.acknowledgeOverrun) {
    return {
      blocked: err(
        `Overrun warning: this pushes ${label} PKR ${round2(projected - basis).toLocaleString()} over the quoted amount. ` +
          `Resubmit with acknowledgeOverrun=true to proceed; an overrun issue will be logged for approval.`,
        409,
        { ...detail, code: "OVERRUN_WARNING", requiresAcknowledgement: true }
      ),
    };
  }
  const issue = await db.projectOverrunIssue.create({
    data: {
      projectId: project.id,
      boqItemId: opts.boqItemId || null,
      head: opts.head || null,
      title: opts.title,
      reason: str(payload.overrunReason) || `Projected spend PKR ${round2(projected).toLocaleString()} exceeds quoted PKR ${round2(basis).toLocaleString()} for ${label}.`,
      quotedAmount: round2(basis),
      actualAmount: round2(projected),
      status: "open",
      requestedBy: opts.actor.name || opts.actor.role,
    },
  });
  return { issue };
}

// ---------------------------------------------------------------------------
// GET
// ---------------------------------------------------------------------------
export async function GET(req: NextRequest) {
  const gate = await requireJobsPermission(req, "projects.view");
  try {
    const { searchParams } = new URL(req.url);
    const projectId = searchParams.get("projectId") || searchParams.get("id");
    const overruns = searchParams.get("overruns") === "1";
    const settings = await readTrackSettings();

    if (overruns) {
      // Cross-project list is a management view: projects.view required.
      if (gate.error) return gate.error;
      const projects = await db.project.findMany({
        where: { stage: { notIn: ["closed"] } },
        select: { id: true, projectNumber: true, name: true, stage: true, status: true, contractValue: true, customer: { select: { id: true, name: true } } },
        orderBy: { createdAt: "desc" },
        take: 200,
      });
      const rows: any[] = [];
      for (const p of projects) {
        const [tc, openIssues] = await Promise.all([
          buildTrackControl(p.id, settings).catch(() => null),
          db.projectOverrunIssue.findMany({ where: { projectId: p.id, status: "open" }, orderBy: { createdAt: "desc" } }),
        ]);
        const badItems = (tc?.perItem || []).filter((i) => i.status !== "within");
        const badHeads = (tc?.perHead || []).filter((h) => h.status !== "within");
        if (badItems.length || badHeads.length || openIssues.length) {
          rows.push({ project: p, totals: tc?.totals ?? null, items: badItems, heads: badHeads, openIssues });
        }
      }
      return NextResponse.json({ settings, overruns: rows });
    }

    if (!projectId) return err("projectId is required (or use ?overruns=1).", 400);
    const project = await loadProject(projectId);
    if (!project) return err("Project not found.", 404);

    // Same scoping as GET /api/projects: projects.view, else PM/team member
    // (supervisor / assistant manager count as members here).
    if (gate.error) {
      if (gate.error.status !== 403) return gate.error;
      const ctx = await actorContext(gate.actor);
      const member =
        isPM(ctx, project) || isAM(ctx, project) || isSupervisor(ctx, project) || (await isTeamMember(ctx, project.id));
      if (!member) return gate.error;
    }

    const [revisions, budgetHeads, stageEvents, pettyDays, materialRequests, dailyProgress, assetCustody, overrunIssues, auditChecks, documents, trackControl] =
      await Promise.all([
        db.projectBoqRevision.findMany({ where: { projectId }, orderBy: { revisionNo: "asc" } }),
        db.projectBudgetHead.findMany({ where: { projectId }, orderBy: { head: "asc" } }),
        db.projectStageEvent.findMany({ where: { projectId }, orderBy: { createdAt: "desc" }, take: 200 }),
        db.projectPettyCashDay.findMany({
          where: { projectId },
          include: { entries: { orderBy: { createdAt: "asc" } } },
          orderBy: { date: "desc" },
        }),
        db.projectMaterialRequest.findMany({ where: { projectId }, orderBy: { createdAt: "desc" } }),
        db.projectDailyProgress.findMany({ where: { projectId }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 200 }),
        db.projectAssetCustody.findMany({ where: { projectId }, orderBy: { issuedAt: "desc" } }),
        db.projectOverrunIssue.findMany({ where: { projectId }, orderBy: { createdAt: "desc" } }),
        db.projectAuditCheck.findMany({ where: { projectId }, orderBy: { createdAt: "asc" } }),
        prisma.projectDocument.findMany({ where: { projectId }, orderBy: { createdAt: "desc" } }),
        buildTrackControl(projectId, settings).catch(() => null),
      ]);

    // Petty remaining per day: opening + issued - entries.
    const pettyDaysWithBalance = pettyDays.map((d: any) => ({
      ...d,
      spent: round2((d.entries || []).reduce((s: number, e: any) => s + num(e.amount), 0)),
      remaining: round2(num(d.opening) + num(d.issued) - (d.entries || []).reduce((s: number, e: any) => s + num(e.amount), 0)),
    }));

    return NextResponse.json({
      project,
      revisions,
      budgetHeads,
      stageEvents,
      pettyDays: pettyDaysWithBalance,
      materialRequests,
      dailyProgress,
      assetCustody,
      overrunIssues,
      auditChecks,
      documents,
      trackControl,
      settings,
      // PR visibility rule (procurement cannot see PRs) is enforced on the
      // main project payload; flow carries no requisition rows.
      canViewPrs: canViewPrs((k) => actorHasPermission(gate.actor, k)),
    });
  } catch (e: any) {
    console.error("Error in GET /api/projects/flow:", e);
    return err(e.message || "Failed to load project flow.", 500);
  }
}

// ---------------------------------------------------------------------------
// POST action dispatch
// ---------------------------------------------------------------------------
export async function POST(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return resolved.error;
  const actor = resolved.actor;
  if (!actor.role || actor.role === "anonymous") {
    return NextResponse.json(
      { error: "Forbidden: missing actor role. Send x-actor-role (and optionally x-actor-name / x-user-id) or a mobile Bearer token.", code: "PERMISSION_DENIED" },
      { status: 403 }
    );
  }
  const ctx = await actorContext(actor);
  const { has } = ctx;

  try {
    const body = await req.json();
    const { action, ...payload } = body || {};
    if (!action || typeof action !== "string") return err("action is required.", 400);

    // Settings action has no project.
    if (action === "update_track_settings") {
      if (!(actor.role === "admin" || actor.role === "manager" || has("settings.accounting"))) {
        return permissionDenied(actor, "settings.accounting' (admin/manager");
      }
      const updates: Array<{ key: string; value: string }> = [];
      if (payload.warnPercent !== undefined) {
        const v = num(payload.warnPercent);
        if (!(v > 0 && v <= 100)) return err("warnPercent must be between 1 and 100.", 400);
        updates.push({ key: "project_overrun_warn_percent", value: String(v) });
      }
      const modeIn = payload.mode ?? payload.overrunMode;
      if (modeIn !== undefined) {
        if (modeIn !== "warn_approval" && modeIn !== "block") {
          return err("mode must be 'warn_approval' or 'block'.", 400);
        }
        updates.push({ key: "project_overrun_mode", value: modeIn });
      }
      if (!updates.length) return err("Provide warnPercent and/or mode.", 400);
      for (const u of updates) {
        await prisma.appSetting.upsert({
          where: { key: u.key },
          create: { key: u.key, value: u.value, updatedBy: actor.name },
          update: { value: u.value, updatedBy: actor.name },
        });
      }
      return NextResponse.json({ settings: await readTrackSettings() });
    }

    const project = await loadProject(payload.projectId || payload.id);
    if (!project) return err("Project not found (projectId required).", 404);
    const projectId = project.id;
    const manageOrPM = has("projects.manage") || isPM(ctx, project);
    const managePmAm = manageOrPM || isAM(ctx, project);

    switch (action) {
      // -----------------------------------------------------------------
      case "update_inquiry": {
        if (!manageOrPM) return permissionDenied(actor, "projects.manage' (or be the project manager");
        const data: any = {};
        for (const f of ["siteAddress", "scope", "contactName", "contactPhone"] as const) {
          if (payload[f] !== undefined) data[f] = str(payload[f]) || null;
        }
        if (payload.name !== undefined && str(payload.name)) data.name = str(payload.name);
        if (!Object.keys(data).length) return err("Nothing to update.", 400);
        const updated = await db.project.update({ where: { id: projectId }, data });
        await logEvent(project, action, actor);
        return NextResponse.json(updated);
      }

      case "book_survey": {
        if (!manageOrPM) return permissionDenied(actor, "projects.manage' (or be the project manager");
        const surveyDate = parsePktDate(payload.surveyDate);
        if (!surveyDate) return err("A valid surveyDate (YYYY-MM-DD, Pakistan time) is required.", 400);
        const updated = await db.project.update({
          where: { id: projectId },
          data: { surveyDate, ...(payload.surveyNotes !== undefined ? { surveyNotes: str(payload.surveyNotes) || null } : {}) },
        });
        await logEvent(project, action, actor, `Survey booked for ${pktDateString(surveyDate)}`);
        return NextResponse.json(updated);
      }

      // -----------------------------------------------------------------
      case "create_boq_revision": {
        if (!manageOrPM) return permissionDenied(actor, "projects.manage' (or be the project manager");
        let items: any[];
        if (Array.isArray(payload.items) && payload.items.length) {
          for (const it of payload.items) {
            if (!str(it?.description)) continue;
            if (!isPos(it.plannedQty ?? 1) || !isNonNeg(it.unitRate ?? 0) || (it.costRate !== undefined && !isNonNeg(it.costRate)) || (it.marginPercent !== undefined && !isNonNeg(it.marginPercent))) {
              return err(`Revision item '${str(it.description)}' needs plannedQty > 0 and rates/margin >= 0.`, 400);
            }
          }
          items = payload.items
            .filter((it: any) => str(it?.description))
            .map((it: any, idx: number) => {
              const unitRate = num(it.unitRate);
              const marginPercent = num(it.marginPercent);
              const costRate = num(it.costRate) || (marginPercent ? round2(unitRate / (1 + marginPercent / 100)) : 0);
              return {
                itemCode: str(it.itemCode) || `BOQ-${String(idx + 1).padStart(2, "0")}`,
                description: str(it.description),
                unit: str(it.unit) || "unit",
                plannedQty: num(it.plannedQty) || 1,
                costRate,
                unitRate,
                marginPercent: marginPercent || (costRate > 0 ? round2(((unitRate - costRate) / costRate) * 100) : 0), // markup on cost (lib convention)
                category: str(it.category) || "material",
              };
            });
        } else {
          const boqItems = (await db.bOQItem.findMany({ where: { projectId }, orderBy: { itemCode: "asc" } }))
            .filter((it: any) => !(Number(it.version) === 0 && it.changeOrderRef));
          items = boqItems.map((it: any) => ({
            itemCode: it.itemCode,
            description: it.description,
            unit: it.unit,
            plannedQty: num(it.plannedQty),
            costRate: num(it.costRate),
            unitRate: num(it.unitRate),
            marginPercent: num(it.marginPercent),
            category: it.category || "material",
          }));
        }
        if (!items.length) return err("BOQ revision needs at least one item (add BOQ items first or pass items).", 400);
        const totalSale = round2(items.reduce((s, it) => s + it.plannedQty * it.unitRate, 0));
        const totalCost = round2(items.reduce((s, it) => s + it.plannedQty * it.costRate, 0));
        // Earlier revisions are immutable snapshots: always a new revisionNo.
        let revision: any = null;
        for (let attempt = 0; attempt < 5 && !revision; attempt++) {
          const last = await db.projectBoqRevision.findFirst({ where: { projectId }, orderBy: { revisionNo: "desc" }, select: { revisionNo: true } });
          const revisionNo = last ? last.revisionNo + 1 : 0;
          try {
            revision = await db.projectBoqRevision.create({
              data: { projectId, revisionNo, status: "draft", items, totalCost, totalSale, notes: str(payload.notes) || null, createdBy: actor.name },
            });
          } catch (e: any) {
            if (e?.code !== "P2002") throw e;
          }
        }
        if (!revision) return err("Could not allocate a revision number. Please retry.", 409);
        if (project.stage === "inquiry") {
          await setStage(project, "boq", action, actor, {}, `BOQ revision R${revision.revisionNo} created`);
        } else {
          await logEvent(project, action, actor, `BOQ revision R${revision.revisionNo} created`);
        }
        return NextResponse.json(revision, { status: 201 });
      }

      case "submit_revision":
      case "manager_approve_revision":
      case "client_approve_revision":
      case "reject_revision": {
        const revisionId = str(payload.revisionId);
        if (!revisionId) return err("revisionId is required.", 400);
        const revision = await db.projectBoqRevision.findFirst({ where: { id: revisionId, projectId } });
        if (!revision) return err("BOQ revision not found.", 404);

        if (action === "submit_revision") {
          if (!manageOrPM) return permissionDenied(actor, "projects.manage' (or be the project manager");
          if (revision.status !== "draft") return err(`Revision cannot be submitted from status '${revision.status}'.`, 400);
          const updated = await db.projectBoqRevision.update({ where: { id: revisionId }, data: { status: "waiting_approval" } });
          await logEvent(project, action, actor, `R${revision.revisionNo} submitted for manager approval`);
          return NextResponse.json(updated);
        }
        if (action === "manager_approve_revision") {
          if (!has("projects.boq_approve")) return permissionDenied(actor, "projects.boq_approve");
          if (revision.status !== "waiting_approval") return err(`Revision cannot be manager-approved from status '${revision.status}'.`, 400);
          if (revision.createdBy && revision.createdBy === actor.name && actor.role !== "admin") {
            return err("Segregation of duties: the revision creator cannot manager-approve their own revision.", 403, { code: "SEGREGATION" });
          }
          const updated = await db.projectBoqRevision.update({
            where: { id: revisionId },
            data: { status: "manager_approved", managerApprovedBy: actor.name, managerApprovedAt: new Date() },
          });
          await logEvent(project, action, actor, `R${revision.revisionNo} manager approved`);
          return NextResponse.json(updated);
        }
        if (action === "reject_revision") {
          if (!has("projects.boq_approve") && !manageOrPM) return permissionDenied(actor, "projects.boq_approve");
          if (!["waiting_approval", "manager_approved"].includes(revision.status)) {
            return err(`Revision cannot be rejected from status '${revision.status}'.`, 400);
          }
          const updated = await db.projectBoqRevision.update({
            where: { id: revisionId },
            data: { status: "rejected", notes: str(payload.notes) || revision.notes },
          });
          await logEvent(project, action, actor, `R${revision.revisionNo} rejected`);
          return NextResponse.json(updated);
        }
        // client_approve_revision -> contract lock
        if (!manageOrPM && !has("projects.boq_approve")) return permissionDenied(actor, "projects.manage' (or be the project manager");
        if (revision.status !== "manager_approved") {
          return err(`Client approval needs a manager-approved revision first (current: '${revision.status}').`, 400);
        }
        if (!str(payload.clientApprovedBy)) {
          return err("clientApprovedBy (client representative name) is required to lock the contract BOQ.", 400);
        }
        if (revision.managerApprovedBy && revision.managerApprovedBy === actor.name && actor.role !== "admin" && ["in_execution", "work_completed", "audit", "billed"].includes(project.stage)) {
          return err("Segregation of duties: mid-execution revision lock cannot be recorded by the same user who manager-approved it.", 403, { code: "SEGREGATION" });
        }
        if (["billed", "closed", "warranty"].includes(project.stage)) {
          return err(`BOQ revision cannot be locked at stage '${project.stage}'.`, 400);
        }
        const items: any[] = Array.isArray(revision.items) ? revision.items : [];
        if (!items.length) return err("Revision has no items to lock as contract BOQ.", 400);
        for (const it of items) {
          if (!isPos(it.plannedQty ?? 1) || !isNonNeg(it.unitRate ?? 0) || !isNonNeg(it.costRate ?? 0)) {
            return err(`Revision item '${str(it.description)}' has invalid quantity/rate and cannot lock.`, 400);
          }
        }
        if (num(project.invoicedAmount) > num(revision.totalSale) + 0.01) {
          return err(`Revision total PKR ${num(revision.totalSale).toLocaleString()} is below amount already invoiced PKR ${num(project.invoicedAmount).toLocaleString()}; contract cannot shrink under billing.`, 400);
        }
        const awarded = !!(project.clientPoNumber || project.workOrderRef);
        const nextStage = ["in_execution", "work_completed", "audit"].includes(project.stage)
          ? project.stage
          : project.drawingsRequired ? "drawings" : awarded ? "assigned" : "boq";
        const result = await db.$transaction(async (tx: any) => {
          await tx.projectBoqRevision.updateMany({
            where: { projectId, status: "contract", id: { not: revisionId } },
            data: { status: "superseded" },
          });
          const locked = await tx.projectBoqRevision.update({
            where: { id: revisionId },
            data: { status: "contract", clientApprovedBy: str(payload.clientApprovedBy), clientApprovedAt: new Date() },
          });
          // Preserve execution actuals + links (audit H2): match old live
          // items to new lines by itemCode, carry actuals over, and remap
          // task/material/petty/daily boqItemId references to the new ids.
          const oldItems = (await tx.bOQItem.findMany({ where: { projectId } }))
            .filter((o: any) => !(Number(o.version) === 0 && o.changeOrderRef));
          const oldByCode = new Map<string, any>(oldItems.map((o: any) => [String(o.itemCode), o]));
          const idRemap = new Map<string, string>();
          const linkedTasks = await tx.projectTask.findMany({ where: { projectId, boqItemId: { not: null } }, select: { id: true, boqItemId: true } });
          await tx.projectTask.updateMany({ where: { projectId }, data: { boqItemId: null } });
          // Pending change-order lines survive a revision lock.
          await tx.bOQItem.deleteMany({ where: { projectId, OR: [{ version: { not: 0 } }, { changeOrderRef: null }] } });
          for (const it of items) {
            const old = oldByCode.get(str(it.itemCode));
            const created = await tx.bOQItem.create({
              data: {
                projectId,
                itemCode: str(it.itemCode) || "BOQ-01",
                description: str(it.description),
                unit: str(it.unit) || "unit",
                plannedQty: num(it.plannedQty) || 1,
                unitRate: num(it.unitRate),
                costRate: num(it.costRate),
                marginPercent: num(it.marginPercent),
                category: str(it.category) || "material",
                version: revision.revisionNo + 1,
                actualQty: old ? num(old.actualQty) : 0,
                actualCost: old ? num(old.actualCost) : 0,
                completedQty: old ? Math.min(num(old.completedQty), num(it.plannedQty) || num(old.completedQty)) : 0,
                pendingActualQty: old?.pendingActualQty ?? null,
                pendingActualCost: old?.pendingActualCost ?? null,
                overrunStatus: old?.overrunStatus || "none",
                status: old?.status || "pending",
                changeOrderRef: old?.changeOrderRef || null,
              },
            });
            if (old) idRemap.set(old.id, created.id);
          }
          for (const [oldId, newId] of idRemap) {
            await tx.projectMaterialRequest.updateMany({ where: { projectId, boqItemId: oldId }, data: { boqItemId: newId } });
            await tx.projectPettyCashEntry.updateMany({ where: { projectId, boqItemId: oldId }, data: { boqItemId: newId } });
            await tx.projectDailyProgress.updateMany({ where: { projectId, boqItemId: oldId }, data: { boqItemId: newId } });
          }
          for (const t of linkedTasks) {
            const newId = idRemap.get(t.boqItemId);
            if (newId) await tx.projectTask.update({ where: { id: t.id }, data: { boqItemId: newId } });
          }
          const approvedHeads = await tx.projectBudgetHead.count({ where: { projectId, status: "approved" } });
          const updatedProject = await tx.project.update({
            where: { id: projectId },
            data: {
              contractValue: num(revision.totalSale),
              // Do not overwrite an approved budget basis with revision cost.
              ...(approvedHeads === 0 ? { totalBudget: num(revision.totalCost) > 0 ? num(revision.totalCost) : num(revision.totalSale) } : {}),
              boqStatus: "approved",
              revision: revision.revisionNo + 1,
              stage: nextStage,
            },
          });
          await stageEvent(tx, projectId, nextStage, action, actor, `R${revision.revisionNo} client approved — contract BOQ locked at PKR ${num(revision.totalSale).toLocaleString()}`);
          return { revision: locked, project: updatedProject };
        });
        return NextResponse.json(result);
      }

      // -----------------------------------------------------------------
      case "set_drawings_required": {
        if (!manageOrPM) return permissionDenied(actor, "projects.manage' (or be the project manager");
        const required = payload.drawingsRequired === true;
        const awarded = !!(project.clientPoNumber || project.workOrderRef);
        let stage = project.stage || "inquiry";
        if (required && ["boq", "assigned"].includes(stage)) stage = "drawings";
        if (!required && stage === "drawings") stage = awarded ? "assigned" : "boq";
        const updated = await setStage(project, stage, action, actor, { drawingsRequired: required }, `Drawings ${required ? "required" : "not required"}`);
        return NextResponse.json(updated);
      }

      case "award_project": {
        if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
        const contract = await db.projectBoqRevision.findFirst({ where: { projectId, status: "contract" } });
        if (!contract) return err("Award needs a client-approved contract BOQ revision first.", 400);
        const clientPoNumber = str(payload.clientPoNumber) || project.clientPoNumber || null;
        const workOrderRef = str(payload.workOrderRef) || project.workOrderRef || null;
        if (!clientPoNumber && !workOrderRef) return err("Client PO number or work order reference is required to award.", 400);
        if (["billed", "closed", "warranty"].includes(project.stage)) return err(`Project cannot be awarded at stage '${project.stage}'.`, 400);
        if (payload.advanceAmount !== undefined && !isNonNeg(payload.advanceAmount)) return err("advanceAmount must be >= 0.", 400);
        if (payload.advanceAmount !== undefined && num(project.contractValue) > 0 && num(payload.advanceAmount) > num(project.contractValue) + 0.01) {
          return err("Advance cannot exceed contract value.", 400);
        }
        if (payload.retentionPercent !== undefined && !isPct(payload.retentionPercent)) return err("retentionPercent must be between 0 and 100.", 400);
        if (payload.retentionAmount !== undefined && !isNonNeg(payload.retentionAmount)) return err("retentionAmount must be >= 0.", 400);
        if (payload.retentionAmount !== undefined && num(project.contractValue) > 0 && num(payload.retentionAmount) > num(project.contractValue) + 0.01) {
          return err("Retention amount cannot exceed contract value.", 400);
        }
        const advanceReceivedAt = parsePktDate(payload.advanceReceivedAt);
        if (payload.advanceReceivedAt && !advanceReceivedAt) return err("advanceReceivedAt must be a valid date.", 400);
        const defectPeriodEnd = parsePktDate(payload.defectPeriodEnd);
        if (payload.defectPeriodEnd && !defectPeriodEnd) return err("defectPeriodEnd must be a valid date.", 400);
        const warrantyUntil = parsePktDate(payload.warrantyUntil);
        if (payload.warrantyUntil && !warrantyUntil) return err("warrantyUntil must be a valid date.", 400);
        const data: any = {
          clientPoNumber,
          workOrderRef,
          status: "active",
          ...(payload.advanceAmount !== undefined ? { advanceAmount: num(payload.advanceAmount) } : {}),
          ...(advanceReceivedAt ? { advanceReceivedAt } : num(payload.advanceAmount) > 0 && !project.advanceReceivedAt ? { advanceReceivedAt: new Date() } : {}),
          ...(payload.retentionPercent !== undefined ? { retentionPercent: num(payload.retentionPercent) } : {}),
          ...(payload.retentionAmount !== undefined ? { retentionAmount: num(payload.retentionAmount) } : {}),
          ...(defectPeriodEnd ? { defectPeriodEnd } : {}),
          ...(warrantyUntil ? { warrantyUntil } : {}),
        };
        const updated = await setStage(project, "assigned", action, actor, data, `Awarded (${clientPoNumber || workOrderRef})`);
        return NextResponse.json(updated);
      }

      case "assign_roles": {
        if (!has("projects.assign_team") && !has("projects.manage")) return permissionDenied(actor, "projects.assign_team");
        const data: any = {};
        const roleMap: Array<[string, string, string]> = [
          ["managerId", "managerId", "pm"],
          ["assistantManagerId", "assistantManagerId", "assistant_manager"],
          ["supervisorId", "supervisorId", "supervisor"],
        ];
        for (const [field] of roleMap) {
          if (payload[field] !== undefined) {
            const empId = str(payload[field]) || null;
            if (empId) {
              const emp = await prisma.employee.findUnique({ where: { id: empId }, select: { id: true } });
              if (!emp) return err(`Employee not found for ${field}.`, 404);
            }
            data[field] = empId;
          }
        }
        if (!Object.keys(data).length) return err("Provide managerId, assistantManagerId and/or supervisorId.", 400);
        const updated = await db.$transaction(async (tx: any) => {
          for (const [field, , teamRole] of roleMap) {
            if (data[field] === undefined) continue;
            // Single holder per role: demote previous holder in the team list.
            await tx.projectTeamMember.updateMany({
              where: { projectId, projectRole: teamRole, ...(data[field] ? { employeeId: { not: data[field] } } : {}) },
              data: { projectRole: "member" },
            });
            if (data[field]) {
              await tx.projectTeamMember.upsert({
                where: { projectId_employeeId: { projectId, employeeId: data[field] } },
                create: { projectId, employeeId: data[field], projectRole: teamRole },
                update: { projectRole: teamRole },
              });
            }
          }
          const p = await tx.project.update({ where: { id: projectId }, data });
          await stageEvent(tx, projectId, p.stage || "inquiry", action, actor, `Roles: ${Object.keys(data).join(", ")}`);
          return p;
        });
        return NextResponse.json(updated);
      }

      // -----------------------------------------------------------------
      case "save_budget": {
        if (!manageOrPM) return permissionDenied(actor, "projects.manage' (or be the project manager");
        const headsIn: any[] = Array.isArray(payload.heads) ? payload.heads : [];
        if (!headsIn.length) return err("heads array [{head, amount}] is required.", 400);
        const heads = headsIn.map((h) => ({ head: str(h?.head), amount: num(h?.amount) }));
        if (new Set(heads.map((h) => h.head)).size !== heads.length) {
          return err("Duplicate budget heads are not allowed — combine each head into one row.", 400);
        }
        for (const h of headsIn) if (!isNonNeg(h?.amount)) return err("Budget amounts must be numbers >= 0.", 400);
        if (project.budgetStatus === "approved" && !payload.reopenBudget) {
          return err("Budget is approved. Saving would silently reset it to draft — pass reopenBudget=true to explicitly reopen it for revision.", 409, { code: "BUDGET_APPROVED" });
        }
        for (const h of heads) {
          if (!(BUDGET_HEADS as readonly string[]).includes(h.head)) {
            return err(`Invalid budget head '${h.head}'. Use: ${BUDGET_HEADS.join(", ")}.`, 400);
          }
          if (h.amount < 0) return err("Budget amounts cannot be negative.", 400);
        }
        const total = round2(heads.reduce((s, h) => s + h.amount, 0));
        const contractValue = num(project.contractValue);
        let issue: any = null;
        if (contractValue > 0 && total > contractValue + 0.01) {
          // Whole-budget vs contract value: same warn/block policy as the
          // item/head overrun gate, checked directly here.
          {
            const settings = await readTrackSettings();
            if (settings.mode === "block") {
              const approved = await db.projectOverrunIssue.findFirst({ where: { projectId, status: "approved", boqItemId: null, head: null } });
              if (!approved) return err(`Blocked: budget PKR ${total.toLocaleString()} exceeds contract value PKR ${contractValue.toLocaleString()}. Get an overrun issue approved first.`, 409, { code: "OVERRUN", mode: settings.mode });
            } else if (!payload.acknowledgeOverrun) {
              return err(`Overrun warning: budget PKR ${total.toLocaleString()} exceeds contract value PKR ${contractValue.toLocaleString()}. Resubmit with acknowledgeOverrun=true to proceed; an overrun issue will be logged.`, 409, { code: "OVERRUN_WARNING", requiresAcknowledgement: true });
            } else {
              issue = await db.projectOverrunIssue.create({
                data: { projectId, title: "Budget exceeds contract value", reason: str(payload.overrunReason) || `Budget PKR ${total.toLocaleString()} vs contract PKR ${contractValue.toLocaleString()}.`, quotedAmount: contractValue, actualAmount: total, status: "open", requestedBy: actor.name },
              });
            }
          }
        }
        const saved = await db.$transaction(async (tx: any) => {
          const rows = [];
          for (const h of heads) {
            rows.push(await tx.projectBudgetHead.upsert({
              where: { projectId_head: { projectId, head: h.head } },
              create: { projectId, head: h.head, amount: h.amount, status: "draft" },
              update: { amount: h.amount, status: "draft" },
            }));
          }
          await tx.project.update({ where: { id: projectId }, data: { budgetStatus: payload.submit ? "waiting_approval" : "draft", budgetSubmittedBy: payload.submit ? actor.name : null } as any });
          await stageEvent(tx, projectId, project.stage || "inquiry", action, actor, `Budget saved PKR ${total.toLocaleString()}`);
          return rows;
        });
        return NextResponse.json({ budgetHeads: saved, total, overrunIssue: issue });
      }

      case "submit_budget": {
        if (!manageOrPM) return permissionDenied(actor, "projects.manage' (or be the project manager");
        if (!["none", "draft"].includes(project.budgetStatus || "none")) {
          return err(`Budget cannot be submitted from status '${project.budgetStatus}'.`, 400);
        }
        const heads = await db.projectBudgetHead.findMany({ where: { projectId } });
        if (!heads.length || heads.reduce((a: number, h: any) => a + num(h.amount), 0) <= 0) return err("Save budget heads with a positive total before submitting.", 400);
        const updated = await db.project.update({ where: { id: projectId }, data: { budgetStatus: "waiting_approval", budgetSubmittedBy: actor.name } as any });
        await logEvent(project, action, actor);
        return NextResponse.json(updated);
      }

      case "approve_budget": {
        if (!has("projects.boq_approve")) return permissionDenied(actor, "projects.boq_approve");
        if (project.budgetStatus !== "waiting_approval") {
          return err(`Budget can only be approved after submission (current: '${project.budgetStatus}'). Submit it first.`, 400);
        }
        if (project.budgetSubmittedBy && project.budgetSubmittedBy === actor.name && actor.role !== "admin") {
          return err("Segregation of duties: the budget submitter cannot approve their own budget.", 403, { code: "SEGREGATION" });
        }
        const heads = await db.projectBudgetHead.findMany({ where: { projectId } });
        const total = heads.reduce((s: number, h: any) => s + num(h.amount), 0);
        if (!heads.length || total <= 0) return err("Budget approval needs saved budget heads with a positive total.", 400);
        const teamCount = await prisma.projectTeamMember.count({ where: { projectId } });
        const ready = !!project.managerId && !!project.supervisorId && teamCount > 0;
        const stage = ready && ["assigned", "drawings", "boq"].includes(project.stage) ? "in_execution" : project.stage || "assigned";
        const updated = await db.$transaction(async (tx: any) => {
          await tx.projectBudgetHead.updateMany({ where: { projectId }, data: { status: "approved" } });
          const p = await tx.project.update({ where: { id: projectId }, data: { budgetStatus: "approved", stage } });
          await stageEvent(tx, projectId, stage, action, actor, ready ? "Budget approved — execution started" : "Budget approved (waiting for supervisor/team to start execution)");
          return p;
        });
        return NextResponse.json({ project: updated, executionStarted: stage === "in_execution", missingForExecution: ready ? [] : [!project.managerId ? "pm" : null, !project.supervisorId ? "supervisor" : null, teamCount === 0 ? "team" : null].filter(Boolean) });
      }

      // -----------------------------------------------------------------
      case "issue_asset": {
        if (!managePmAm && !isSupervisor(ctx, project)) return permissionDenied(actor, "projects.manage' (or be PM/AM/supervisor");
        const assetName = str(payload.assetName);
        if (!assetName) return err("assetName is required.", 400);
        const issuedToId = str(payload.issuedToId) || null;
        if (issuedToId) {
          const emp = await prisma.employee.findUnique({ where: { id: issuedToId }, select: { id: true } });
          if (!emp) return err("issuedToId employee not found.", 404);
        }
        const asset = await db.projectAssetCustody.create({
          data: { projectId, assetName, issuedToId, issuedToName: str(payload.issuedToName) || null, issuedBy: actor.name, conditionNotes: str(payload.conditionNotes) || null, status: "issued" },
        });
        await logEvent(project, action, actor, `Asset issued: ${assetName}`);
        return NextResponse.json(asset, { status: 201 });
      }

      case "return_asset": {
        if (!managePmAm && !isSupervisor(ctx, project)) return permissionDenied(actor, "projects.manage' (or be PM/AM/supervisor");
        const assetId = str(payload.assetId || payload.custodyId);
        if (!assetId) return err("assetId is required.", 400);
        const asset = await db.projectAssetCustody.findFirst({ where: { id: assetId, projectId } });
        if (!asset) return err("Asset custody record not found.", 404);
        if (asset.status === "returned") return err("Asset already returned.", 400);
        const updated = await db.projectAssetCustody.update({
          where: { id: assetId },
          data: { status: "returned", returnedAt: new Date(), conditionNotes: str(payload.conditionNotes) || asset.conditionNotes },
        });
        await logEvent(project, action, actor, `Asset returned: ${asset.assetName}`);
        return NextResponse.json(updated);
      }

      // -----------------------------------------------------------------
      case "petty_issue": {
        if (!has("projects.petty_cash") && !managePmAm) return permissionDenied(actor, "projects.petty_cash' (or be PM/AM");
        const mode = payload.mode === "own_pocket" ? "own_pocket" : "petty";
        const amount = num(payload.amount);
        if (mode === "petty" && !(amount > 0)) return err("Petty issue amount must be greater than zero.", 400);
        if (payload.opening !== undefined && !isNonNeg(payload.opening)) return err("Petty opening balance must be >= 0.", 400);
        const date = parsePktDate(payload.date) ?? pktTodayStart();
        if (!date) return err("date must be a valid date.", 400);
        if (mode === "petty") {
          // Top-up gate: previous petty day must be fully cleared first —
          // closed / PM-approved but uncleared still blocks (audit C3).
          const uncleared = await db.projectPettyCashDay.findFirst({
            where: { projectId, mode: "petty", status: { notIn: ["cleared", "claim_paid"] } },
            orderBy: { date: "desc" },
          });
          if (uncleared) {
            return err(`Previous petty cash day is '${uncleared.status}'. It must be closed, PM-approved and cleared by accounts before a top-up.`, 409, { code: "PETTY_DAY_OPEN", openDayId: uncleared.id });
          }
        } else {
          const openOwn = await db.projectPettyCashDay.findFirst({ where: { projectId, mode: "own_pocket", status: "open" } });
          if (openOwn) return err("An own-pocket day is already open. Close it before opening another.", 409, { code: "PETTY_DAY_OPEN", openDayId: openOwn.id });
        }
        const day = await db.$transaction(async (tx: any) => {
          const created = await tx.projectPettyCashDay.create({
            data: {
              projectId,
              supervisorId: str(payload.supervisorId) || project.supervisorId || null,
              date,
              mode,
              opening: num(payload.opening),
              issued: mode === "petty" ? amount : 0,
              status: "open",
              notes: str(payload.notes) || null,
            },
            include: { entries: true },
          });
          if (mode === "petty") {
            // Mirror into legacy ProjectExpense so pettyBalance/hisaab stay true.
            await tx.projectExpense.create({
              data: { projectId, kind: "petty_topup", title: "Petty cash top-up", amount, spentById: created.supervisorId, expenseDate: date, createdBy: actor.name },
            });
          }
          await stageEvent(tx, projectId, project.stage || "inquiry", action, actor, mode === "petty" ? `Petty issued PKR ${amount.toLocaleString()}` : "Own-pocket day opened");
          return created;
        });
        return NextResponse.json(day, { status: 201 });
      }

      case "petty_add_entry": {
        if (!has("projects.petty_cash") && !managePmAm && !isSupervisor(ctx, project)) {
          return permissionDenied(actor, "projects.petty_cash' (or be PM/AM/supervisor");
        }
        const title = str(payload.title);
        const amount = num(payload.amount);
        const receiptUrl = str(payload.receiptUrl);
        if (!title) return err("Entry title is required.", 400);
        if (!(amount > 0)) return err("Entry amount must be greater than zero.", 400);
        if (!receiptUrl) return err("Receipt is required for every petty cash entry (receiptUrl).", 400);
        let day: any = null;
        if (payload.dayId) day = await db.projectPettyCashDay.findFirst({ where: { id: str(payload.dayId), projectId }, include: { entries: true } });
        else {
          const wantMode = payload.mode === "own_pocket" ? "own_pocket" : "petty";
          day = await db.projectPettyCashDay.findFirst({ where: { projectId, status: "open", mode: wantMode }, orderBy: { date: "desc" }, include: { entries: true } });
        }
        if (!day) return err("No open petty cash day. Issue petty cash first.", 400);
        if (day.status !== "open") return err(`Petty day is '${day.status}' — entries only go on an open day.`, 400);
        if (payload.mode && payload.mode !== day.mode) return err(`Entry mode '${payload.mode}' does not match the day mode '${day.mode}'.`, 400);
        if (day.mode === "petty") {
          const spentSoFar = round2((day.entries || []).reduce((a: number, e: any) => a + num(e.amount), 0));
          const available = round2(num(day.opening) + num(day.issued) - spentSoFar);
          if (amount > available + 0.01) {
            return err(`Petty entry PKR ${amount.toLocaleString()} exceeds the day balance PKR ${available.toLocaleString()} (issued PKR ${num(day.issued).toLocaleString()}, spent PKR ${spentSoFar.toLocaleString()}). Top up after clearing, or use own-pocket.`, 400, { code: "PETTY_BALANCE", available });
          }
        }
        const boqItemId = str(payload.boqItemId) || null;
        if (boqItemId) {
          const item = await prisma.bOQItem.findFirst({ where: { id: boqItemId, projectId }, select: { id: true } });
          if (!item) return err("BOQ item not found on this project.", 404);
        }
        const head = str(payload.head) || "petty_cash";
        const gate = await overrunGate({ project, actor, payload, addAmount: amount, boqItemId, head, title: `Petty entry: ${title}` });
        if ("blocked" in gate) return gate.blocked;
        // No ProjectExpense mirror for the spend: Track & Control sums petty
        // entries + expenses, so mirroring would double-count (lib rule).
        const entry = await db.projectPettyCashEntry.create({
          data: { dayId: day.id, projectId, boqItemId, title, head, amount, receiptUrl, createdBy: actor.name },
        });
        return NextResponse.json({ entry, overrunIssue: gate.issue }, { status: 201 });
      }

      case "petty_close_day":
      case "petty_approve_statement":
      case "petty_clear":
      case "petty_submit_claim":
      case "petty_pay_claim": {
        const dayId = str(payload.dayId);
        if (!dayId) return err("dayId is required.", 400);
        const day = await db.projectPettyCashDay.findFirst({ where: { id: dayId, projectId }, include: { entries: true } });
        if (!day) return err("Petty cash day not found.", 404);
        const spent = round2((day.entries || []).reduce((s: number, e: any) => s + num(e.amount), 0));
        const remaining = round2(num(day.opening) + num(day.issued) - spent);

        if (action === "petty_close_day") {
          if (!has("projects.petty_cash") && !managePmAm && !isSupervisor(ctx, project)) return permissionDenied(actor, "projects.petty_cash' (or be PM/AM/supervisor");
          if (day.status !== "open") return err(`Petty day cannot be closed from status '${day.status}'.`, 400);
          const updated = await db.projectPettyCashDay.update({ where: { id: dayId }, data: { status: "closed", submittedBy: actor.name } });
          await logEvent(project, action, actor, `Petty day closed, remaining PKR ${remaining.toLocaleString()}`);
          return NextResponse.json({ ...updated, spent, remaining });
        }
        if (action === "petty_approve_statement") {
          if (!managePmAm) return permissionDenied(actor, "projects.manage' (or be PM/AM");
          if (day.status !== "closed") return err(`Statement can only be approved from 'closed' (current: '${day.status}').`, 400);
          const updated = await db.projectPettyCashDay.update({ where: { id: dayId }, data: { status: "pm_approved", approvedBy: actor.name } });
          await logEvent(project, action, actor, "Petty statement approved");
          return NextResponse.json({ ...updated, spent, remaining });
        }
        if (action === "petty_clear") {
          if ((!has("projects.hisaab") && !has("projects.manage")) || actor.role === "cashier") return permissionDenied(actor, "projects.hisaab' (accounts; cashier cannot clear");
          if (day.status !== "pm_approved") return err(`Petty day can only be cleared after PM approval (current: '${day.status}').`, 400);
          const updated = await db.projectPettyCashDay.update({ where: { id: dayId }, data: { status: "cleared", clearedBy: actor.name } });
          await logEvent(project, action, actor, "Petty day cleared by accounts");
          return NextResponse.json({ ...updated, spent, remaining });
        }
        if (action === "petty_submit_claim") {
          if (!has("projects.petty_cash") && !managePmAm && !isSupervisor(ctx, project)) return permissionDenied(actor, "projects.petty_cash' (or be PM/AM/supervisor");
          if (day.mode !== "own_pocket") return err("Claims are only for own-pocket days.", 400);
          if (!["closed", "pm_approved"].includes(day.status)) return err(`Claim cannot be submitted from status '${day.status}' — close the day first.`, 400);
          const updated = await db.projectPettyCashDay.update({ where: { id: dayId }, data: { status: "claim_submitted", submittedBy: actor.name } });
          await logEvent(project, action, actor, `Own-pocket claim submitted PKR ${spent.toLocaleString()}`);
          return NextResponse.json({ ...updated, spent, remaining });
        }
        // petty_pay_claim
        if ((!has("projects.hisaab") && !has("projects.manage")) || actor.role === "cashier") return permissionDenied(actor, "projects.hisaab' (accounts; cashier cannot pay claims");
        if (day.status !== "claim_submitted") return err(`Claim can only be paid from 'claim_submitted' (current: '${day.status}').`, 400);
        const updated = await db.projectPettyCashDay.update({ where: { id: dayId }, data: { status: "claim_paid", clearedBy: actor.name } });
        await logEvent(project, action, actor, `Own-pocket claim paid PKR ${spent.toLocaleString()}`);
        return NextResponse.json({ ...updated, spent, remaining });
      }

      // -----------------------------------------------------------------
      case "material_request_create": {
        // Supervisor-only: team members cannot raise material requests.
        if (!isSupervisor(ctx, project) && !has("projects.manage")) {
          return err("Only the project supervisor (or projects.manage) can raise a material request. Team members cannot.", 403, { code: "SUPERVISOR_ONLY" });
        }
        const title = str(payload.title);
        const qty = num(payload.qty);
        if (!title) return err("Material title is required.", 400);
        if (!(qty > 0)) return err("Quantity must be greater than zero.", 400);
        const boqItemId = str(payload.boqItemId) || null;
        if (boqItemId) {
          const item = await prisma.bOQItem.findFirst({ where: { id: boqItemId, projectId }, select: { id: true } });
          if (!item) return err("BOQ item not found on this project.", 404);
        }
        if (payload.estimatedRate !== undefined && !isNonNeg(payload.estimatedRate)) return err("estimatedRate must be >= 0.", 400);
        const estimatedRate = num(payload.estimatedRate);
        const gate = await overrunGate({
          project, actor, payload,
          addAmount: qty * estimatedRate,
          boqItemId, head: "material",
          title: `Material request: ${title}`,
        });
        if ("blocked" in gate) return gate.blocked;
        const request = await db.projectMaterialRequest.create({
          data: {
            projectId, boqItemId, title, qty,
            unit: str(payload.unit) || "unit",
            estimatedRate,
            status: "pending_pm",
            requestedBy: actor.name,
          },
        });
        await logEvent(project, action, actor, `Material requested: ${title} x${qty}`);
        return NextResponse.json({ request, overrunIssue: gate.issue }, { status: 201 });
      }

      case "material_pm_decide":
      case "material_issue_dc":
      case "material_signed_dc":
      case "material_mir":
      case "material_return": {
        const requestId = str(payload.requestId || payload.materialRequestId);
        if (!requestId) return err("requestId is required.", 400);
        const request = await db.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
        if (!request) return err("Material request not found.", 404);

        if (action === "material_pm_decide") {
          if (!managePmAm) return permissionDenied(actor, "projects.manage' (or be PM/AM");
          if (request.status !== "pending_pm") return err(`Request cannot be decided from status '${request.status}'.`, 400);
          if (payload.actualRate !== undefined && !isNonNeg(payload.actualRate)) return err("actualRate must be >= 0.", 400);
          const approve = payload.decision !== "reject" && payload.approve !== false;
          const updated = await db.projectMaterialRequest.update({
            where: { id: requestId },
            data: {
              status: approve ? "pm_approved" : "rejected",
              approvedBy: actor.name,
              ...(payload.actualRate !== undefined ? { actualRate: num(payload.actualRate) } : {}),
            },
          });
          await logEvent(project, action, actor, `Material ${approve ? "approved" : "rejected"}: ${request.title}`);
          return NextResponse.json(updated);
        }
        if (action === "material_issue_dc") {
          if (!has("projects.delivery_order") && !managePmAm) return permissionDenied(actor, "projects.delivery_order' (or be PM/AM");
          if (request.status !== "pm_approved") return err(`DC can only be issued after PM approval (current: '${request.status}').`, 400);
          if (payload.actualRate !== undefined && !isNonNeg(payload.actualRate)) return err("actualRate must be >= 0.", 400);
          if (payload.actualRate !== undefined && num(request.actualRate) > 0 && Math.abs(num(payload.actualRate) - num(request.actualRate)) > 0.01 && !has("projects.manage")) {
            return err("Actual rate was set at PM approval and cannot be changed at DC stage without projects.manage.", 403);
          }
          let dcNumber = str(payload.dcNumber);
          if (dcNumber) {
            const clash = await db.projectMaterialRequest.findFirst({ where: { projectId, dcNumber, id: { not: requestId } }, select: { id: true } });
            if (clash) return err(`DC number '${dcNumber}' is already used on this project.`, 409);
          } else {
            for (let attempt = 0; attempt < 20 && !dcNumber; attempt++) {
              const count = await db.projectMaterialRequest.count({ where: { projectId, dcNumber: { not: null } } });
              const candidate = `DC-${project.projectNumber}-${count + 1 + attempt}`;
              const clash = await db.projectMaterialRequest.findFirst({ where: { projectId, dcNumber: candidate }, select: { id: true } });
              if (!clash) dcNumber = candidate;
            }
            if (!dcNumber) return err("Could not allocate a DC number. Please retry.", 409);
          }
          const updated = await db.projectMaterialRequest.update({
            where: { id: requestId },
            data: {
              status: payload.purchased ? "purchased" : "issued",
              dcNumber,
              ...(payload.actualRate !== undefined ? { actualRate: num(payload.actualRate) } : {}),
            },
          });
          await logEvent(project, action, actor, `Material ${updated.status} on ${dcNumber}: ${request.title}`);
          return NextResponse.json(updated);
        }
        if (action === "material_signed_dc") {
          if (!managePmAm && !isSupervisor(ctx, project)) return permissionDenied(actor, "projects.manage' (or be PM/AM/supervisor");
          const signedDcUrl = str(payload.signedDcUrl);
          if (!signedDcUrl) return err("Signed DC is required before material can be marked delivered (signedDcUrl).", 400);
          if (!["issued", "purchased"].includes(request.status)) {
            return err(`Signed DC needs an issued/purchased request (current: '${request.status}').`, 400);
          }
          const updated = await db.projectMaterialRequest.update({
            where: { id: requestId },
            data: { status: "delivered", signedDcUrl },
          });
          await logEvent(project, action, actor, `Signed DC received, material delivered: ${request.title}`);
          return NextResponse.json(updated);
        }
        if (action === "material_mir") {
          if (!has("projects.documents_approve") && !managePmAm) return permissionDenied(actor, "projects.documents_approve' (or be PM/AM");
          const approve = payload.decision !== "reject" && payload.approve !== false;
          if (!approve) {
            if (request.status !== "delivered" || request.mirStatus === "approved") {
              return err(`MIR cannot be rejected from status '${request.status}' / MIR '${request.mirStatus}'. Installed material stays installed.`, 400);
            }
            const updated = await db.projectMaterialRequest.update({ where: { id: requestId }, data: { mirStatus: "rejected" } });
            await logEvent(project, action, actor, `MIR rejected: ${request.title}`);
            return NextResponse.json(updated);
          }
          if (request.mirStatus === "approved" || request.status === "installed") return err("MIR is already approved and material installed.", 400);
          if (request.status !== "delivered" || !request.signedDcUrl) {
            return err("MIR approval (installed) needs delivered material with a signed DC first.", 400);
          }
          if (!str(payload.mirSignedUrl) && !request.mirSignedUrl) {
            return err("Signed MIR is required (mirSignedUrl).", 400);
          }
          const updated = await db.projectMaterialRequest.update({
            where: { id: requestId },
            data: { mirStatus: "approved", mirSignedUrl: str(payload.mirSignedUrl) || request.mirSignedUrl || null, status: "installed" },
          });
          await logEvent(project, action, actor, `MIR approved, material installed: ${request.title}`);
          return NextResponse.json(updated);
        }
        // material_return
        if (!managePmAm && !isSupervisor(ctx, project)) return permissionDenied(actor, "projects.manage' (or be PM/AM/supervisor");
        if (!["issued", "purchased", "delivered"].includes(request.status)) {
          return err(`Material cannot be returned from status '${request.status}'. Installed material cannot be returned.`, 400);
        }
        const updated = await db.projectMaterialRequest.update({
          where: { id: requestId },
          data: { status: "returned", returnNote: str(payload.returnNote) || str(payload.notes) || null },
        });
        await logEvent(project, action, actor, `Material returned: ${request.title}`);
        return NextResponse.json(updated);
      }

      // -----------------------------------------------------------------
      case "daily_progress_post": {
        const member = managePmAm || isSupervisor(ctx, project) || (await isTeamMember(ctx, projectId));
        if (!member && !has("projects.tasks")) return permissionDenied(actor, "projects.tasks' (or be on the project team");
        const workDone = str(payload.workDone);
        if (!workDone) return err("workDone is required.", 400);
        // Completion % is supervisor-only (manage/PM may correct).
        const hasCompletion = payload.completionPercent !== undefined && payload.completionPercent !== null && payload.completionPercent !== "";
        if (hasCompletion && !isSupervisor(ctx, project) && !manageOrPM) {
          return err("Only the supervisor can record completion percentage. Team members can post work done, problems and photos.", 403, { code: "SUPERVISOR_ONLY" });
        }
        const completionPercent = hasCompletion ? Math.min(100, Math.max(0, num(payload.completionPercent))) : 0;
        const date = parsePktDate(payload.date) ?? pktTodayStart();
        if (!date) return err("date must be a valid date.", 400);
        if (date.getTime() > pktTodayStart().getTime() + 24 * 3600 * 1000 - 1) {
          return err("Daily progress cannot be dated in the future (Pakistan time).", 400);
        }
        const boqItemId = str(payload.boqItemId) || null;
        let boqItem: any = null;
        if (boqItemId) {
          boqItem = await prisma.bOQItem.findFirst({ where: { id: boqItemId, projectId } });
          if (!boqItem) return err("BOQ item not found on this project.", 404);
        }
        const progress = await db.projectDailyProgress.create({
          data: {
            projectId, date, boqItemId, workDone, completionPercent,
            teamPresent: payload.teamPresent ?? null,
            problems: str(payload.problems) || null,
            photos: Array.isArray(payload.photos) ? payload.photos : null,
            wirStatus: payload.requestWir ? "requested" : "none",
            postedBy: actor.name,
          },
        });
        // Roll supervisor completion % up to the BOQ line (audit M5).
        if (boqItem && hasCompletion && num(boqItem.plannedQty) > 0) {
          const rolled = round2((num(boqItem.plannedQty) * completionPercent) / 100);
          if (rolled > num(boqItem.completedQty)) {
            await prisma.bOQItem.update({ where: { id: boqItem.id }, data: { completedQty: rolled } }).catch(() => null);
          }
        }
        return NextResponse.json(progress, { status: 201 });
      }

      case "wir_request":
      case "wir_decide": {
        const progressId = str(payload.dailyProgressId || payload.progressId);
        if (!progressId) return err("dailyProgressId is required.", 400);
        const progress = await db.projectDailyProgress.findFirst({ where: { id: progressId, projectId } });
        if (!progress) return err("Daily progress entry not found.", 404);
        if (action === "wir_request") {
          if (!managePmAm && !isSupervisor(ctx, project)) return permissionDenied(actor, "projects.manage' (or be PM/AM/supervisor");
          if (!["none", "rejected"].includes(progress.wirStatus || "none")) {
            return err(`WIR cannot be requested from status '${progress.wirStatus}'. Approved/requested WIRs are not reset.`, 400);
          }
          const updated = await db.projectDailyProgress.update({
            where: { id: progressId },
            data: { wirStatus: "requested", wirNotes: str(payload.wirNotes) || progress.wirNotes },
          });
          await logEvent(project, action, actor, "WIR requested");
          return NextResponse.json(updated);
        }
        if (!has("projects.documents_approve") && !managePmAm) return permissionDenied(actor, "projects.documents_approve' (or be PM/AM");
        if (progress.wirStatus !== "requested") return err(`WIR can only be decided from 'requested' (current: '${progress.wirStatus}').`, 400);
        const approve = payload.decision !== "reject" && payload.approve !== false;
        const updated = await db.projectDailyProgress.update({
          where: { id: progressId },
          data: { wirStatus: approve ? "approved" : "rejected", wirNotes: str(payload.wirNotes) || progress.wirNotes },
        });
        await logEvent(project, action, actor, `WIR ${approve ? "approved" : "rejected"}`);
        return NextResponse.json(updated);
      }

      // -----------------------------------------------------------------
      case "submit_work_completion": {
        if (!manageOrPM) return permissionDenied(actor, "projects.manage' (or be the project manager");
        if (!["in_execution", "work_completed"].includes(project.stage) || ["submitted", "auditor_approved", "billed"].includes(project.completionStatus)) {
          return err(`Work completion cannot be submitted at stage '${project.stage}' / completion '${project.completionStatus}'.`, 400);
        }
        const [documents, materials, assets, pettyDays] = await Promise.all([
          prisma.projectDocument.findMany({ where: { projectId } }),
          db.projectMaterialRequest.findMany({ where: { projectId } }),
          db.projectAssetCustody.findMany({ where: { projectId, status: "issued" } }),
          // Petty cash must be FULLY closed: only cleared (petty float) and
          // claim_paid (own pocket) days stop blocking completion.
          db.projectPettyCashDay.findMany({
            where: { projectId, status: { notIn: ["cleared", "claim_paid"] } },
          }),
        ]);
        const signedDoc = (kind: string) =>
          documents.some((d: any) => d.kind === kind && d.status === "approved" && (d.signedAt || d.signedByName));
        const missing: string[] = [];
        if (!signedDoc("wcc")) missing.push("Signed WCC (work completion certificate) document");
        const activeMaterials = materials.filter((m: any) => !["rejected", "returned"].includes(m.status));
        for (const m of activeMaterials) {
          if (m.status !== "installed" || m.mirStatus !== "approved" || !m.signedDcUrl) {
            missing.push(`Material '${m.title}' is not installed with signed DC + approved MIR (status: ${m.status}, MIR: ${m.mirStatus})`);
          }
        }
        if (assets.length) missing.push(`${assets.length} asset(s) not returned: ${assets.map((a: any) => a.assetName).join(", ")}`);
        if (pettyDays.length) {
          const pettyCount = (status: string) =>
            pettyDays.filter((d: any) => (d.status || "open") === status).length;
          const pettyParts: string[] = [];
          if (pettyCount("open")) pettyParts.push(`${pettyCount("open")} still open`);
          if (pettyCount("closed"))
            pettyParts.push(`${pettyCount("closed")} closed awaiting PM approval`);
          if (pettyCount("pm_approved"))
            pettyParts.push(`${pettyCount("pm_approved")} PM-approved awaiting accounts clearing`);
          if (pettyCount("claim_submitted"))
            pettyParts.push(`${pettyCount("claim_submitted")} claim(s) awaiting claim payment`);
          const pettyKnown =
            pettyCount("open") + pettyCount("closed") + pettyCount("pm_approved") + pettyCount("claim_submitted");
          if (pettyDays.length > pettyKnown)
            pettyParts.push(`${pettyDays.length - pettyKnown} not yet cleared / claim paid`);
          missing.push(
            `Petty cash not fully closed: ${pettyParts.join(", ")} — finish them in the Petty Cash tab first`
          );
        }
        if (missing.length) {
          return err("Work completion cannot be submitted yet. Missing items listed.", 400, { code: "COMPLETION_GATE", missing });
        }
        const updated = await setStage(project, "work_completed", action, actor, {
          completionStatus: "submitted",
          completionSubmittedBy: actor.name,
          completionSubmittedAt: new Date(),
        }, "Work completion submitted");
        return NextResponse.json(updated);
      }

      case "audit_start": {
        if (!has("projects.audit_completion") && !has("projects.manage")) return permissionDenied(actor, "projects.audit_completion");
        if (["billed", "closed", "warranty"].includes(project.stage) || project.completionStatus === "billed") {
          return err("Audit cannot be (re)started after the final bill.", 400);
        }
        if (project.auditStatus === "cleared") return err("Audit is already cleared.", 400);
        if (!["work_completed", "audit"].includes(project.stage) && project.completionStatus !== "submitted") {
          return err(`Audit can only start after work completion is submitted (stage: '${project.stage}').`, 400);
        }
        const checks = await db.$transaction(async (tx: any) => {
          // Drop obsolete legacy checklist keys so they cannot block clearing.
          await tx.projectAuditCheck.deleteMany({ where: { projectId, checkKey: { notIn: AUDIT_CHECKLIST.map((c) => c.checkKey) } } });
          for (const c of AUDIT_CHECKLIST) {
            await tx.projectAuditCheck.upsert({
              where: { projectId_checkKey: { projectId, checkKey: c.checkKey } },
              create: { projectId, checkKey: c.checkKey, label: c.label, status: "pending" },
              // Re-audit after a return: returned items go back to pending, cleared stay.
              // Refresh the label so seeded rows stay consistent with AUDIT_CHECKLIST.
              update: { label: c.label },
            });
          }
          await tx.projectAuditCheck.updateMany({ where: { projectId, status: "returned" }, data: { status: "pending" } });
          await tx.project.update({ where: { id: projectId }, data: { auditStatus: "in_progress", stage: "audit" } });
          await stageEvent(tx, projectId, "audit", action, actor, "Audit started, checklist seeded");
          return tx.projectAuditCheck.findMany({ where: { projectId }, orderBy: { createdAt: "asc" } });
        });
        return NextResponse.json({ auditChecks: checks, auditStatus: "in_progress", stage: "audit" });
      }

      case "audit_check_update": {
        if (!has("projects.audit_completion") && !has("projects.manage")) return permissionDenied(actor, "projects.audit_completion");
        if (project.auditStatus !== "in_progress") return err(`Audit checks can only change while the audit is in progress (current: '${project.auditStatus}').`, 400);
        const status = str(payload.status);
        if (!["pending", "cleared", "returned"].includes(status)) return err("status must be pending, cleared or returned.", 400);
        const where = payload.checkId
          ? { id: str(payload.checkId), projectId }
          : payload.checkKey
            ? { projectId_checkKey: { projectId, checkKey: str(payload.checkKey) } }
            : null;
        if (!where) return err("checkId or checkKey is required.", 400);
        const existing = payload.checkId
          ? await db.projectAuditCheck.findFirst({ where })
          : await db.projectAuditCheck.findUnique({ where });
        if (!existing) return err("Audit check not found. Start the audit first.", 404);
        const updated = await db.projectAuditCheck.update({
          where: { id: existing.id },
          data: { status, notes: payload.notes !== undefined ? str(payload.notes) || null : existing.notes, checkedBy: actor.name },
        });
        return NextResponse.json(updated);
      }

      case "audit_clear":
      case "audit_return": {
        if (!has("projects.audit_completion")) return permissionDenied(actor, "projects.audit_completion");
        if (["billed", "closed", "warranty"].includes(project.stage) || project.completionStatus === "billed") {
          return err("Audit state cannot be rewound after the final bill has been issued.", 400);
        }
        if (project.auditStatus !== "in_progress") {
          return err(`Audit can only be ${action === "audit_return" ? "returned" : "cleared"} while in progress (current: '${project.auditStatus}').`, 400);
        }
        if (action === "audit_return") {
          const updated = await setStage(project, "work_completed", action, actor, {
            auditStatus: "returned",
            completionStatus: "auditor_rejected",
            completionAuditedBy: actor.name,
            completionAuditedAt: new Date(),
          }, str(payload.notes) || "Audit returned for corrections");
          return NextResponse.json(updated);
        }
        const allChecks = await db.projectAuditCheck.findMany({ where: { projectId } });
        const checks = allChecks.filter((c: any) => AUDIT_CHECKLIST.some((k) => k.checkKey === c.checkKey));
        if (checks.length < AUDIT_CHECKLIST.length) return err("Audit checklist is incomplete — start the audit first.", 400);
        const notCleared = checks.filter((c: any) => c.status !== "cleared");
        if (notCleared.length) {
          return err("Audit cannot be cleared until every checklist item is cleared.", 400, {
            code: "AUDIT_GATE",
            missing: notCleared.map((c: any) => `${c.label} (${c.status})`),
          });
        }
        const updated = await setStage(project, "audit", action, actor, {
          auditStatus: "cleared",
          completionStatus: "auditor_approved",
          completionAuditedBy: actor.name,
          completionAuditedAt: new Date(),
        }, "Audit cleared — final bill unlocked");
        return NextResponse.json(updated);
      }

      // -----------------------------------------------------------------
      case "record_feedback": {
        if (!managePmAm) return permissionDenied(actor, "projects.manage' (or be PM/AM");
        const rating = Math.round(num(payload.feedbackRating ?? payload.rating));
        if (rating < 1 || rating > 5) return err("feedbackRating must be 1–5.", 400);
        const stage = project.stage === "billed" ? "closed" : project.stage || "inquiry";
        const updated = await setStage(project, stage, action, actor, {
          feedbackRating: rating,
          feedbackNotes: str(payload.feedbackNotes ?? payload.notes) || null,
          feedbackAt: new Date(),
        }, `Client feedback ${rating}/5`);
        return NextResponse.json(updated);
      }

      case "create_warranty_job": {
        if (!managePmAm) return permissionDenied(actor, "projects.manage' (or be PM/AM");
        if (!project.customerId) return err("Project has no linked customer for the warranty job.", 400);
        const warrantyUntil = project.warrantyUntil ? new Date(project.warrantyUntil) : null;
        if (warrantyUntil && warrantyUntil.getTime() < Date.now() && !payload.force) {
          return err(`Warranty expired on ${pktDateString(warrantyUntil)}. Pass force=true to create the job anyway.`, 400, { code: "WARRANTY_EXPIRED" });
        }
        const complaint = str(payload.complaint) || str(payload.notes) || "Warranty complaint";
        let job: any = null;
        for (let attempt = 0; attempt < 5 && !job; attempt++) {
          try {
            job = await db.job.create({
              data: {
                jobNumber: await generateJobNumber(),
                customerId: project.customerId,
                projectId,
                jobType: str(payload.jobType) || "complaint",
                remarks: `[Project ${project.projectNumber} warranty] ${complaint}`,
                status: "Created",
                isFoc: payload.isFoc === false ? false : true,
                assignedTechnicianId: str(payload.assignedTechnicianId) || null,
              },
            });
          } catch (e: any) {
            if (e?.code !== "P2002") throw e;
          }
        }
        if (!job) return err("Could not allocate a job number. Please retry.", 409);
        if (["billed", "closed"].includes(project.stage)) {
          await setStage(project, "warranty", action, actor, {}, `Warranty job ${job.jobNumber} created`);
        } else {
          await logEvent(project, action, actor, `Warranty job ${job.jobNumber} created`);
        }
        return NextResponse.json(job, { status: 201 });
      }

      case "retention_bill": {
        if (!has("projects.manage")) return permissionDenied(actor, "projects.manage' (retention billing; auditor create_bill covers the final bill only");
        if (project.auditStatus !== "cleared" || !["auditor_approved", "billed"].includes(project.completionStatus)) {
          return err("Retention can only be billed after completion audit is cleared.", 400);
        }
        const retention =
          num(project.retentionAmount) > 0
            ? num(project.retentionAmount)
            : round2((num(project.contractValue) * num(project.retentionPercent)) / 100);
        if (!(retention > 0)) return err("No retention amount/percent set on this project.", 400);
        if (project.defectPeriodEnd && new Date(project.defectPeriodEnd).getTime() > Date.now() && !payload.force) {
          return err(`Defect period ends ${pktDateString(new Date(project.defectPeriodEnd))} — retention is not due yet. Pass force=true to bill early.`, 400, { code: "RETENTION_NOT_DUE" });
        }
        if (payload.amount !== undefined && Math.abs(num(payload.amount) - retention) > 0.01) {
          return err(`Retention amount must equal retention held (PKR ${retention.toLocaleString()}).`, 400);
        }
        if (num(project.invoicedAmount) + retention > num(project.contractValue) + 0.01 && num(project.contractValue) > 0) {
          return err("Retention cannot be billed: invoiced amount plus retention exceeds contract value (retention slice was already billed).", 409);
        }
        const alreadyBilled = await prisma.projectMilestone.findFirst({
          where: { projectId, title: "Retention release", status: "billed" },
        });
        if (alreadyBilled) return err("Retention has already been billed.", 409);
        const existing = await prisma.projectMilestone.findFirst({
          where: { projectId, title: "Retention release", status: { not: "billed" } },
        });
        if (existing && Math.abs(num(existing.amount) - retention) > 0.01) {
          await prisma.projectMilestone.update({ where: { id: existing.id }, data: { amount: retention, percentage: num(project.retentionPercent) } });
          existing.amount = retention;
        }
        const milestone =
          existing ||
          (await prisma.projectMilestone.create({
            data: { projectId, title: "Retention release", percentage: num(project.retentionPercent), amount: retention, status: "pending" },
          }));
        await logEvent(project, action, actor, `Retention milestone PKR ${retention.toLocaleString()} ready`);
        // Billing itself reuses the existing progress-invoice path
        // (POST /api/projects action=generate_progress_invoice, milestoneId)
        // so GL + customer sub-ledger posting stays in one core.
        return NextResponse.json({
          milestone,
          retentionAmount: retention,
          next: { endpoint: "/api/projects", action: "generate_progress_invoice", milestoneId: milestone.id },
        }, { status: 201 });
      }

      // -----------------------------------------------------------------
      case "overrun_issue_create": {
        if (!managePmAm && !isSupervisor(ctx, project) && !has("projects.approve_overrun")) {
          return permissionDenied(actor, "projects.manage' (or be PM/AM/supervisor");
        }
        const title = str(payload.title);
        const reason = str(payload.reason);
        if (!title || !reason) return err("title and reason are required for an overrun issue.", 400);
        if ((payload.quotedAmount !== undefined && !isNonNeg(payload.quotedAmount)) || (payload.actualAmount !== undefined && !isNonNeg(payload.actualAmount))) {
          return err("Overrun amounts must be >= 0.", 400);
        }
        if (str(payload.boqItemId)) {
          const bi = await prisma.bOQItem.findFirst({ where: { id: str(payload.boqItemId), projectId }, select: { id: true } });
          if (!bi) return err("BOQ item not found on this project.", 404);
        }
        const issue = await db.projectOverrunIssue.create({
          data: {
            projectId,
            boqItemId: str(payload.boqItemId) || null,
            head: str(payload.head) || null,
            title, reason,
            quotedAmount: num(payload.quotedAmount),
            actualAmount: num(payload.actualAmount),
            status: "open",
            requestedBy: actor.name,
          },
        });
        await logEvent(project, action, actor, `Overrun issue raised: ${title}`);
        return NextResponse.json(issue, { status: 201 });
      }

      case "overrun_issue_decide": {
        if (!has("projects.approve_overrun") && !manageOrPM) return permissionDenied(actor, "projects.approve_overrun' (or be the project manager");
        const issueId = str(payload.issueId);
        if (!issueId) return err("issueId is required.", 400);
        const issue = await db.projectOverrunIssue.findFirst({ where: { id: issueId, projectId } });
        if (!issue) return err("Overrun issue not found.", 404);
        const decision = str(payload.decision) || (payload.approve === false ? "reject" : "approve");
        const status = decision === "approve" ? "approved" : decision === "resolve" ? "resolved" : decision === "reject" ? "rejected" : "";
        if (!status) return err("decision must be approve, reject or resolve.", 400);
        if (status === "approved" && issue.requestedBy && issue.requestedBy === actor.name && !["admin", "manager"].includes(actor.role)) {
          return err("Segregation of duties: the user who raised/logged this overrun cannot approve it.", 403, { code: "SEGREGATION" });
        }
        if (status === "resolved" && issue.status !== "approved") return err(`Only an approved issue can be resolved (current: '${issue.status}').`, 400);
        if (status !== "resolved" && issue.status !== "open") return err(`Issue cannot be ${decision}d from status '${issue.status}'.`, 400);
        const updated = await db.projectOverrunIssue.update({
          where: { id: issueId },
          data: { status, approvedBy: actor.name },
        });
        await logEvent(project, action, actor, `Overrun issue ${status}: ${issue.title}`);
        return NextResponse.json(updated);
      }

      default:
        return err(`Unknown flow action '${action}'.`, 400);
    }
  } catch (e: any) {
    console.error("Error in POST /api/projects/flow:", e);
    return err(e.message || "Project flow action failed.", 500);
  }
}
