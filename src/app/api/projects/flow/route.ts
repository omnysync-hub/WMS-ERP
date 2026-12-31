export const dynamic = "force-dynamic";
import { isStoreViewer, STORE_PROJECT_WHERE } from "@/lib/projects/storeAccess";
import { siteWorkStarted, SITE_WORK_NOT_STARTED } from "@/lib/projects/stageRules";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, requireJobsPermission, resolveJobsActor, type ErpActor } from "@/lib/auth/erpActor";
import { canViewPrs } from "@/lib/procurement/prRules";
import { pktDateString, pktDayFromString, pktStartOfDay, pktTodayStart } from "@/lib/pktTime";
import { generateJobNumber, generateProjectPrNumber } from "@/lib/sequenceUtils";
import {
  MATERIAL_PENDING_DECISION_STATUSES,
  MATERIAL_STORE_QUEUE_STATUSES,
  deriveMaterialStatus,
  materialCompletionBlocker,
  materialQuantities,
} from "@/lib/projects/materialReconciliation";
import type { TrackControlResult } from "@/lib/projects/trackControl";
import {
  advisoryLock,
  buildTrackControl as buildTrackControlShared,
  isFuturePkt,
  isSaneAmount,
  isSanePositiveAmount,
  isSaneQty,
  MAX_PROJECT_AMOUNT,
  openPettySlips,
  overrunGate as overrunGateShared,
  parsePktDate,
  postPettyClear,
  postPettyIssue,
  postProjectExpenseGl,
  readTrackSettings as readTrackSettingsShared,
  retentionOf,
  retentionWrite,
} from "@/lib/projects/projectMoney";
import { MobilePushService } from "@/lib/services/MobilePushService";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { CustomerReceiptService } from "@/lib/services/CustomerReceiptService";
import { InventoryService } from "@/lib/services/InventoryService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { DRAWING_AM_APPROVED_STATUS, documentGateMissing, drawingAmApprover, isDrawingKind, drawingSheetKey, filterDocumentsForSite, isClientApprovedDrawing, isShopDrawing, latestClientApprovedDrawings, pendingDrawingRevisions, wccMirGateSummary, SHOP_DRAWING_TYPES, wirBlockers } from "@/lib/projects/projectDocs";
import { normalizeBoqMargin } from "@/lib/projects/boqMargin";
import { executionReadiness, maybeStartExecution } from "@/lib/projects/executionStart";
import { isJobPhotoRef, jobPhotoRefExists, readJobPhotoMeta, JOB_PHOTO_URL_PREFIX } from "@/lib/jobPhotos";
import { validateReceiptUrl } from "@/lib/receiptUrl";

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
  { checkKey: "material_reconciliation", label: "Material issued vs used vs returned reconciled (daily usage + store-confirmed returns; variance approved where issued differs)" },
  { checkKey: "purchases", label: "Purchases checked: PR/PO/GRN and purchase bills matched to material received" },
  { checkKey: "petty_cash", label: "Petty cash days closed, approved and cleared / claims paid" },
  { checkKey: "attendance", label: "Team attendance sheet vs days worked / labour cost checked" },
  { checkKey: "assets_returned", label: "All issued assets/tools returned" },
  { checkKey: "documents", label: "Signed WCC/MIR/DC, test reports, snag closure, warranty certs/serials, as-builts and feedback on file" },
  { checkKey: "billing_advance_retention", label: "Advance, progress bills and retention reconciled" },
  { checkKey: "accounting_entries", label: "All accounting entries checked: advance, petty/expense, purchases, progress bills, retention, GL + party ledger" },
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
const isNonNeg = (v: unknown) =>
  ((typeof v === "number" && Number.isFinite(v)) ||
    (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)))) &&
  Number(v) >= 0;
const isPos = (v: unknown) => isNonNeg(v) && Number(v) > 0;
const isPct = (v: unknown) => isNonNeg(v) && Number(v) <= 100;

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

/** Signed DC/MIR/feedback evidence uses validateEvidenceRef below (slice11/23). */
const OPEN_CUSTODY_STATUSES = ["issued", "acknowledged", "return_requested"];

/** Deduped project roster: supervisor + PM/AM/engineer + team members (slice07 P1-6). */
async function projectRoster(project: any) {
  const members = await prisma.projectTeamMember.findMany({
    where: { projectId: project.id },
    include: { employee: { select: { id: true, name: true, designation: true, active: true } } },
  });
  const byId = new Map<string, any>();
  for (const m of members) {
    byId.set(m.employeeId, {
      employeeId: m.employeeId, name: m.employee?.name || "Team member",
      designation: m.employee?.designation || null, projectRole: m.projectRole,
    });
  }
  const roleIds: Array<[string, string | null]> = [
    ["supervisor", project.supervisorId], ["pm", project.managerId],
    ["assistant_manager", project.assistantManagerId], ["engineer", project.engineerId],
  ];
  for (const [role, id] of roleIds) {
    if (!id) continue;
    if (byId.has(id)) { if (role === "supervisor") byId.get(id).projectRole = "supervisor"; continue; }
    const emp = await prisma.employee.findUnique({ where: { id }, select: { id: true, name: true, designation: true } });
    if (emp) byId.set(id, { employeeId: id, name: emp.name, designation: emp.designation, projectRole: role });
  }
  return [...byId.values()];
}

/**
 * Site attendance for one PKT day from project-linked app/manual punches
 * only (slice07). Machine punches never count as site presence; flagged
 * unresolved punches are their own status, not absent.
 */
async function siteAttendance(project: any, day?: string) {
  const date = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : pktDateString(pktTodayStart());
  const roster = await projectRoster(project);
  const dayParts = pktDayFromString(date);
  const dayStart = dayParts ? pktStartOfDay(dayParts.year, dayParts.month, dayParts.day) : pktTodayStart();
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000 - 1);
  const logs = roster.length
    ? await (prisma as any).attendanceLog.findMany({
        where: {
          projectId: project.id,
          employeeId: { in: roster.map((r: any) => r.employeeId) },
          result: { not: "superseded" },
          OR: [{ punchDay: date }, { timestamp: { gte: dayStart, lte: dayEnd } }],
        },
        orderBy: { timestamp: "asc" },
        select: { employeeId: true, punchType: true, timestamp: true, flaggedForReview: true, flagResolvedAt: true, source: true, notes: true },
      }).catch(() => [])
    : [];
  const members = roster.map((r: any) => {
    const mine = logs.filter((l: any) => l.employeeId === r.employeeId);
    const typeOf = (l: any) => l.punchType || (String(l.notes || "").startsWith("[CHECK_OUT]") ? "CHECK_OUT" : "CHECK_IN");
    const checkIn = mine.find((l: any) => typeOf(l) === "CHECK_IN");
    const checkOut = mine.find((l: any) => typeOf(l) === "CHECK_OUT");
    const flagged = mine.some((l: any) => l.flaggedForReview && !l.flagResolvedAt);
    const status = !checkIn && !checkOut ? "not_marked"
      : flagged ? "flagged"
      : checkOut ? "checked_out" : "present";
    return {
      ...r,
      presentToday: status === "present",
      attendanceToday: status,
      checkInAt: checkIn?.timestamp || null,
      checkOutAt: checkOut?.timestamp || null,
      source: checkIn?.source || checkOut?.source || null,
    };
  });
  return {
    date,
    present: members.filter((m: any) => m.presentToday).length,
    total: members.length,
    members,
  };
}

/** Document-gate context from project applicability flags (slice15). */
async function completionDocCtx(project: any, documents: any[], materials: any[]) {
  let materialDocsRequired = false;
  if (!materials.some((m: any) => !["rejected"].includes(m.status))) {
    const boqMaterial = await prisma.bOQItem.count({
      where: { projectId: project.id, category: "material" },
    }).catch(() => 0);
    materialDocsRequired = boqMaterial > 0;
  }
  return {
    drawingsRequired: !!project.drawingsRequired,
    hasApprovedDrawing: documents.some((d: any) => d.kind === "drawing" && d.status === "approved"),
    testsRequired: project.completionTestsRequired !== false,
    snagRequired: project.completionSnagRequired !== false,
    warrantyRequired: project.completionWarrantyRequired !== false,
    materialDocsRequired,
  };
}

/**
 * One party-ledger computation (slice17 P0-3): live invoices (subtotal =
 * contract basis, amount = tax-inclusive receivable), paid from journals,
 * retention billed vs still held split. Panel/print/flow/hisaab share it.
 */
async function computePartyLedger(project: any) {
  const invoices = await prisma.invoice.findMany({
    where: { projectId: project.id, status: { not: "cancelled" } },
    select: { id: true, invoiceNumber: true, amount: true, subtotal: true, taxAmount: true, status: true, createdAt: true, description: true },
    orderBy: { createdAt: "asc" },
  }).catch(() => []);
  let paid = 0;
  for (const inv of invoices) {
    paid += await CustomerReceiptService.paidToDate(prisma as any, inv.id).catch(() => 0);
  }
  paid = round2(Math.max(0, paid));
  const invoicedSubtotal = round2(invoices.reduce((s: number, i: any) => s + (i.subtotal !== null && i.subtotal !== undefined ? num(i.subtotal) : num(i.amount)), 0));
  const invoicedTotal = round2(invoices.reduce((s: number, i: any) => s + num(i.amount), 0));
  const tax = round2(invoices.reduce((s: number, i: any) => s + num(i.taxAmount), 0));
  const contract = round2(num(project.contractValue));
  const advance = round2(num(project.advanceAmount));
  const advanceAdjusted = round2(num(project.advanceAdjustedAmount));
  const retention = retentionOf(project);
  const retentionMilestone = await prisma.projectMilestone.findFirst({
    where: { projectId: project.id, title: "Retention release", status: { in: ["billed", "paid"] } },
    select: { amount: true, status: true, invoiceNumber: true },
  }).catch(() => null);
  const retentionBilled = retentionMilestone ? round2(num(retentionMilestone.amount)) : 0;
  const unadjustedAdvance = Math.max(0, round2(advance - advanceAdjusted));
  const excessAdvanceLiability = Math.max(0, round2(unadjustedAdvance - Math.max(0, invoicedTotal - paid)));
  return {
    contract,
    contractValue: contract,
    advance,
    advanceReceived: advance,
    retention,
    retentionPercent: num(project.retentionPercent),
    advanceAdjusted,
    unadjustedAdvance,
    invoiced: invoicedSubtotal,
    invoicedTotal,
    tax,
    paid,
    received: round2(paid + unadjustedAdvance),
    retentionHeld: Math.max(0, round2(retention - retentionBilled)),
    retentionTotal: retention,
    retentionBilled,
    retentionPaid: retentionMilestone?.status === "paid",
    finalBillRemaining: Math.max(0, round2(contract - retention - Math.max(0, invoicedSubtotal - retentionBilled))),
    balanceToBill: Math.max(0, round2(contract - invoicedSubtotal)),
    balanceReceivable: Math.max(0, round2(invoicedTotal - paid)),
    excessAdvanceLiability,
    excessAdvanceNote: excessAdvanceLiability > 0
      ? "Excess advance is a liability owed to the client until adjusted against bills or refunded."
      : null,
    lines: invoices.map((i: any) => ({
      date: i.createdAt, ref: i.invoiceNumber, label: i.description || "Project invoice",
      amount: round2(num(i.amount)), subtotal: i.subtotal !== null && i.subtotal !== undefined ? round2(num(i.subtotal)) : round2(num(i.amount)),
      status: i.status,
    })),
  };
}

/**
 * Evidence gate (slice23 P0-1): a receipt / signed DC / signed MIR /
 * progress photo must be a real uploaded file, not any non-empty string
 * ("x" used to satisfy the mandatory-receipt and signed-DC gates).
 * Accepted: an app photo ref `/api/mobile/photos/<uuid>` that exists on
 * disk and was uploaded by the caller (office manage/PM/AM may file on
 * behalf; legacy photos without an owner sidecar pass on existence), a
 * capped base64 data image/PDF (ERP web upload path), or an https URL on
 * an approved storage host (validateReceiptUrl allow-list). Everything
 * else — arbitrary external URLs, http, relative paths, junk — is refused.
 */
/** Sync shape check for a stored signed-file ref (legacy rows). */
function isSignedFileUrl(value: string): boolean {
  const v = str(value);
  if (!v) return false;
  if (isJobPhotoRef(v as unknown)) return true;
  if (/^data:(application\/pdf|image\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/]+={0,2}$/i.test(v)) return true;
  return validateReceiptUrl(v).ok;
}

async function validateEvidenceRef(
  value: string,
  ctx: ActorContext,
  opts: { officeOnBehalf: boolean; allowPdf?: boolean }
): Promise<string | null> {
  const v = str(value);
  if (!v) return "Evidence file is required.";
  if (isJobPhotoRef(v as unknown)) {
    if (!(await jobPhotoRefExists(v))) {
      return "Evidence photo was not found on the server — upload the photo again and retry.";
    }
    const meta = await readJobPhotoMeta(v.slice(JOB_PHOTO_URL_PREFIX.length));
    const mine = !!meta?.ownerId && (meta.ownerId === ctx.actor.id || (!!ctx.employeeId && meta.ownerId === ctx.employeeId));
    if (meta?.ownerId && !mine && !opts.officeOnBehalf) {
      return "Evidence photo belongs to another user — upload your own photo of the document.";
    }
    return null;
  }
  if (opts.allowPdf && /^data:application\/pdf;base64,[A-Za-z0-9+/]+={0,2}$/.test(v)) {
    return v.length > 2_700_000 ? "Evidence PDF is too large (max ~2 MB)." : null;
  }
  const checked = validateReceiptUrl(v);
  if (!checked.ok) {
    return `Evidence must be an uploaded photo/document, not a typed link (${checked.error})`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Track & Control settings + computation
// ---------------------------------------------------------------------------
async function readTrackSettings(): Promise<TrackSettings> {
  return readTrackSettingsShared();
}

/** Gather every actual/committed feed for one project and run the lib (shared assembly, H4/H5). */
async function buildTrackControl(projectId: string, settings: TrackSettings): Promise<TrackControlResult> {
  return buildTrackControlShared(projectId, settings);
}

/**
 * Overrun gate for money-adding actions. Delegates to the shared gate so
 * every door (material, petty, expense, BOQ actuals, PR) honours the
 * same warn/block setter (H3).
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
  const result = await overrunGateShared({
    project: opts.project,
    actorName: opts.actor.name || opts.actor.role,
    payload: opts.payload,
    addAmount: opts.addAmount,
    boqItemId: opts.boqItemId,
    head: opts.head,
    title: opts.title,
  });
  if ("blocked" in result) {
    return { blocked: err(result.blocked.message, result.blocked.status, result.blocked.detail) };
  }
  return result;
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
    const queue = searchParams.get("queue") === "1";

    // Approval queue (module 04, 2026-12-24; drawings two-step build-25):
    // everything waiting on THIS actor — budgets submitted by the AM
    // awaiting the assigned PM, team allocations awaiting PM approval,
    // drawings awaiting AM approval (step 1) then PM approval (step 2)
    // and client-approval recording. Manager-grade approvers
    // (boq_approve / documents_approve / assign_team / manage) see every
    // project as the override queue; a PM sees projects they manage and
    // an AM sees projects they assist on (their drawing step-1 items).
    // This is the data source for in-app queue panels; the notification
    // bell (src/app/api/notifications) can consume the same counts.
    if (queue) {
      if (gate.error && gate.error.status !== 403) return gate.error;
      const ctx = await actorContext(gate.actor);
      const managerQueue =
        ctx.has("projects.manage") || ctx.has("projects.boq_approve") ||
        ctx.has("projects.documents_approve") || ctx.has("projects.assign_team");
      if (!managerQueue && !ctx.employeeId) {
        return gate.error || err("Approval queue needs an approver permission or a linked employee record (PM).", 403);
      }
      const scope: any = managerQueue
        ? {}
        : { OR: [{ managerId: ctx.employeeId }, { assistantManagerId: ctx.employeeId }] };
      if (projectId) scope.id = projectId;
      const projects: any[] = await db.project.findMany({
        where: { ...scope, stage: { notIn: ["closed", "billed", "warranty"] } },
        select: {
          id: true, projectNumber: true, name: true, stage: true,
          budgetStatus: true, budgetSubmittedBy: true,
          managerId: true, assistantManagerId: true, supervisorId: true, engineerId: true,
        },
        orderBy: { createdAt: "desc" },
        take: 200,
      });
      const ids = projects.map((x: any) => x.id);
      const docs = ids.length
        ? await prisma.projectDocument.findMany({
            where: {
              projectId: { in: ids },
              OR: [
                { kind: { in: ["drawing", "as_built"] }, status: { in: ["pending_approval", DRAWING_AM_APPROVED_STATUS] } },
                { kind: "drawing", status: "approved", clientApprovedBy: null },
                { kind: "budget_team", subtype: "team_allocation", status: "pending_approval" },
                { kind: { notIn: ["drawing", "as_built", "budget_team"] }, status: "pending_approval" },
              ],
            },
            // No file contents: they are large and this runs often.
            select: {
              id: true, projectId: true, kind: true, subtype: true, title: true, status: true, notes: true,
              uploadedBy: true, drawingNo: true, drawingType: true, revisionNo: true, createdAt: true,
            },
            orderBy: { createdAt: "asc" },
            take: 500,
          })
        : [];
      const byId = new Map<string, any>(projects.map((x: any) => [x.id, x]));
      const items: any[] = [];
      // Only list what this person can really decide: the rules below repeat
      // the ones each action checks, so "Approve" is never shown and refused.
      const isAdmin = ctx.actor.role === "admin";
      const notOwn = (by?: string | null) => isAdmin || !by || by !== ctx.actor.name;
      const docApprover = ctx.has("projects.documents_approve") || ctx.has("projects.drawings_approve") || ctx.has("projects.manage");
      const push = (proj: any, item: any) =>
        items.push({ projectId: proj.id, projectNumber: proj.projectNumber, projectName: proj.name, ...item });

      if (ctx.has("projects.boq_approve") && ids.length) {
        const waitingRevisions = await db.projectBoqRevision.findMany({
          where: { projectId: { in: ids }, status: "waiting_approval" },
          orderBy: { createdAt: "asc" },
          take: 200,
        }).catch(() => []);
        for (const rev of waitingRevisions as any[]) {
          const proj = byId.get(rev.projectId);
          if (!proj || !notOwn(rev.createdBy)) continue;
          push(proj, {
            type: "boq_revision", title: `BOQ revision R${rev.revisionNo}`,
            submittedBy: rev.createdBy || null, status: rev.status, revisionId: rev.id,
            revisionNo: rev.revisionNo, amount: rev.totalSale, totalSale: rev.totalSale, totalCost: rev.totalCost,
            createdAt: rev.createdAt, mine: false,
          });
        }
      }
      // Sales inquiries are the "Quoting" filter in the list; still returned for managers.
      if (ctx.has("projects.manage") || ctx.has("projects.boq_approve")) {
        for (const proj of projects) {
          if (proj.stage !== "inquiry") continue;
          push(proj, { type: "inquiry", title: "Sales inquiry awaiting pricing / award", submittedBy: null, status: "inquiry", mine: false });
        }
      }
      const budgetProjects = projects.filter((proj: any) =>
        proj.budgetStatus === "waiting_approval" && (ctx.has("projects.boq_approve") || isPM(ctx, proj)) && notOwn(proj.budgetSubmittedBy));
      const heads = budgetProjects.length
        ? await db.projectBudgetHead.findMany({ where: { projectId: { in: budgetProjects.map((x: any) => x.id) } }, select: { projectId: true, amount: true } })
        : [];
      for (const proj of budgetProjects) {
        push(proj, {
          type: "budget", title: "Budget", submittedBy: proj.budgetSubmittedBy || null, status: "waiting_approval",
          amount: round2(heads.filter((h: any) => h.projectId === proj.id).reduce((sum: number, h: any) => sum + num(h.amount), 0)),
          mine: isPM(ctx, proj),
        });
      }
      for (const d of docs as any[]) {
        const proj = byId.get(d.projectId);
        if (!proj) continue;
        const pm = isPM(ctx, proj);
        const am = isAM(ctx, proj);
        // The person who added a paper cannot approve it.
        if (d.status === "pending_approval" && !notOwn(d.uploadedBy)) continue;
        const base = { submittedBy: d.uploadedBy || null, status: d.status, documentId: d.id, createdAt: d.createdAt };
        if (d.kind === "budget_team") {
          if (!pm && !ctx.has("projects.assign_team") && !ctx.has("projects.manage")) continue;
          push(proj, { ...base, type: "team_allocation", title: "Site team", mine: pm });
          continue;
        }
        const sheet = `${d.kind === "as_built" ? "As-built drawing" : "Drawing"} ${d.drawingNo || d.title} R${d.revisionNo ?? 0}`;
        if (!isDrawingKind(d.kind)) {
          if (!docApprover && !pm && !am) continue;
          push(proj, { ...base, type: "document", title: d.title, mine: pm || am });
        } else if (d.status === "pending_approval") {
          if (!am && !(docApprover && !pm)) continue;
          push(proj, { ...base, type: "drawing", step: "am", title: sheet, note: "First check, then the Project Manager", mine: am });
        } else if (d.status === DRAWING_AM_APPROVED_STATUS) {
          const by = drawingAmApprover(d.notes);
          if ((!pm && !(docApprover && !am)) || !notOwn(by) || !notOwn(d.uploadedBy)) continue;
          push(proj, { ...base, type: "drawing", step: "pm", title: sheet, note: by ? `Already checked by ${by}` : "Already checked by the Assistant Manager", amApprovedBy: by, mine: pm });
        } else {
          if ((!docApprover && !pm) || !notOwn(d.uploadedBy)) continue;
          push(proj, { ...base, type: "drawing_client_approval", title: sheet, note: "Record the client's answer", mine: pm });
        }
      }
      const running = projects.filter((x: any) => x.stage === "in_execution").map((x: any) => x.id);
      if (ids.length) {
        const [materials, inspections, tools] = await Promise.all([
          db.projectMaterialRequest.findMany({
            where: { projectId: { in: running }, status: { in: [...MATERIAL_PENDING_DECISION_STATUSES] } },
            select: { id: true, projectId: true, title: true, qty: true, unit: true, estimatedRate: true, actualRate: true, requestedBy: true, status: true, createdAt: true },
            orderBy: { createdAt: "asc" }, take: 200,
          }).catch(() => []),
          db.projectDailyProgress.findMany({
            where: { projectId: { in: ids }, wirStatus: "requested" },
            select: { id: true, projectId: true, workDone: true, postedBy: true, wirRequestedBy: true, createdAt: true },
            orderBy: { createdAt: "asc" }, take: 200,
          }).catch(() => []),
          db.projectAssetRequest.findMany({
            where: { projectId: { in: ids }, status: "requested" },
            orderBy: { createdAt: "asc" }, take: 200,
          }).catch(() => []),
        ]);
        for (const m of materials as any[]) {
          const proj = byId.get(m.projectId);
          const decides = isAM(ctx, proj) || isAdmin || (!proj.assistantManagerId && (isPM(ctx, proj) || ctx.has("projects.manage")));
          if (!decides || !notOwn(m.requestedBy)) continue;
          const rate = num(m.actualRate) || num(m.estimatedRate);
          push(proj, {
            type: "material", title: `${m.title}, ${num(m.qty)} ${m.unit || ""}`.trim(), submittedBy: m.requestedBy, status: m.status,
            requestId: m.id, amount: rate > 0 ? round2(num(m.qty) * rate) : null, needsRate: !(rate > 0), createdAt: m.createdAt, mine: isAM(ctx, proj),
          });
        }
        for (const w of inspections as any[]) {
          const proj = byId.get(w.projectId);
          if (!ctx.has("projects.documents_approve") && !ctx.has("projects.manage") && !isPM(ctx, proj) && !isAM(ctx, proj)) continue;
          if (!notOwn(w.postedBy) || !notOwn(w.wirRequestedBy)) continue;
          push(proj, { type: "inspection", title: String(w.workDone || "Work").slice(0, 90), submittedBy: w.wirRequestedBy || w.postedBy, status: "requested", progressId: w.id, createdAt: w.createdAt, mine: isPM(ctx, proj) });
        }
        for (const t of tools as any[]) {
          const proj = byId.get(t.projectId);
          if (!ctx.has("projects.manage") && !isPM(ctx, proj) && !isAM(ctx, proj)) continue;
          push(proj, { type: "tool", title: `${t.assetName} x${num(t.quantity)}`, submittedBy: t.requestedByName, status: t.status, requestId: t.id, note: t.purpose || undefined, createdAt: t.createdAt, mine: isPM(ctx, proj) || isAM(ctx, proj) });
        }
      }
      // Oldest first; items without a date (budgets) lead because nothing can start before them.
      items.sort((x, y) => new Date(x.createdAt || 0).getTime() - new Date(y.createdAt || 0).getTime());
      const approvals = items.filter((i) => i.type !== "inquiry").length;
      if (searchParams.get("countOnly") === "1") return NextResponse.json({ count: approvals });
      const counts = {
        inquiries: items.filter((i) => i.type === "inquiry").length,
        boqRevisions: items.filter((i) => i.type === "boq_revision").length,
        budget: items.filter((i) => i.type === "budget").length,
        teamAllocation: items.filter((i) => i.type === "team_allocation").length,
        drawings: items.filter((i) => i.type === "drawing").length,
        drawingsAm: items.filter((i) => i.type === "drawing" && i.step === "am").length,
        drawingsPm: items.filter((i) => i.type === "drawing" && i.step === "pm").length,
        drawingClientApproval: items.filter((i) => i.type === "drawing_client_approval").length,
        approvals,
        total: items.length,
      };
      // Identity for the requested project (Documents/Team tabs use this to
      // show PM approve buttons to the assigned PM, not only permission
      // holders — module 04 UI/API alignment).
      let identity: any = null;
      if (projectId) {
        const proj = byId.get(projectId) || (await loadProject(projectId));
        const seatHolder = proj && !!ctx.employeeId &&
          [proj.managerId, proj.assistantManagerId, proj.supervisorId, proj.engineerId].includes(ctx.employeeId);
        if (proj && (!gate.error || seatHolder || managerQueue)) {
          identity = {
            employeeId: ctx.employeeId,
            isPM: isPM(ctx, proj), isAM: isAM(ctx, proj),
            isSupervisor: isSupervisor(ctx, proj),
            isEngineer: !!ctx.employeeId && proj.engineerId === ctx.employeeId,
            managerId: proj.managerId || null,
            assistantManagerId: proj.assistantManagerId || null,
            engineerId: proj.engineerId || null,
          };
        }
      }
      return NextResponse.json({ queue: items, counts, managerQueue, identity });
    }
    const settings = await readTrackSettings();

    if (overruns) {
      // Cross-project list is a management view: projects.view required,
      // and own-scoped unless projects.view_all (QA P1 2026-12-24).
      if (gate.error) return gate.error;
      const octx = await actorContext(gate.actor);
      const ownWhere = octx.has("projects.view_all")
        ? {}
        : octx.employeeId
          ? {
              // These rows carry contract value and budgets, so a site seat
              // (supervisor, engineer, team) only counts for money roles.
              OR: [
                { managerId: octx.employeeId },
                { assistantManagerId: octx.employeeId },
                ...(["projects.pnl_view", "projects.hisaab", "projects.create_bill", "projects.boq_approve", "projects.manage"].some((k) => octx.has(k))
                  ? [{ supervisorId: octx.employeeId }, { engineerId: octx.employeeId }, { teamMembers: { some: { employeeId: octx.employeeId } } }]
                  : []),
              ],
            }
          : { id: "__no_own_projects__" };
      const projects = await db.project.findMany({
        where: { stage: { notIn: ["closed"] }, ...ownWhere },
        select: { id: true, projectNumber: true, name: true, stage: true, status: true, contractValue: true, customer: { select: { id: true, name: true } } },
        orderBy: { createdAt: "desc" },
        take: Math.min(200, Math.max(1, Math.trunc(Number(searchParams.get("limit")) || 100))),
      });
      const rows: any[] = [];
      // Bounded parallelism instead of a sequential N+1 scan (L1).
      for (let i = 0; i < projects.length; i += 10) {
        const batch = projects.slice(i, i + 10);
        const batchRows = await Promise.all(
          batch.map(async (p: any) => {
            const [tc, openIssues] = await Promise.all([
              buildTrackControl(p.id, settings).catch(() => null),
              db.projectOverrunIssue.findMany({ where: { projectId: p.id, status: "open" }, orderBy: { createdAt: "desc" } }),
            ]);
            const badItems = (tc?.perItem || []).filter((x: any) => x.status !== "within");
            const badHeads = (tc?.perHead || []).filter((x: any) => x.status !== "within");
            return badItems.length || badHeads.length || openIssues.length
              ? { project: p, totals: tc?.totals ?? null, items: badItems, heads: badHeads, openIssues }
              : null;
          })
        );
        rows.push(...batchRows.filter(Boolean));
      }
      return NextResponse.json({ settings, overruns: rows });
    }

    if (!projectId) return err("projectId is required (or use ?overruns=1).", 400);
    const project = await loadProject(projectId);
    if (!project) return err("Project not found.", 404);

    // Scoping: projects.view, else PM/team membership. Site-only masking
    // is by PROJECT ROLE (slice02 P0-6 / slice03 P0-6): a supervisor/team
    // member is masked even if their ERP role holds projects.view.
    const ctx = await actorContext(gate.actor);
    const pmOrAm = isPM(ctx, project) || isAM(ctx, project);
    // Engineer/draftsman seat is site-masked too (H-8: it was excluded,
    // so budget heads / Track & Control / party ledger shipped unmasked
    // to the draftsman). Oversight money keys still see money, and a
    // BOQ approver / manager added as a team member is not site-only
    // (fix D, QA 01: masking hid every non-contract revision from the
    // person who must approve R0).
    const engineerSeat = !!ctx.employeeId && project.engineerId === ctx.employeeId;
    const moneyOversight = ctx.has("projects.pnl_view") || ctx.has("projects.hisaab") || ctx.has("projects.create_bill") || ctx.has("projects.view_all") || ctx.has("projects.boq_approve") || ctx.has("projects.manage");
    // Read-scope (fix3-A, pass3-06 D1): site masking is by SEAT/team
    // membership on THIS project. The draftsman/engineer/supervisor ROLE
    // alone used to make siteRole true for ANY project, skipping the
    // own-scope check below and leaking customer phone + sale rates +
    // material/petty/daily by ID. Unassigned site roles now fall through
    // to the own check and 403, exactly like list/detail.
    const siteRole = !pmOrAm && !moneyOversight &&
      (engineerSeat || isSupervisor(ctx, project) || (await isTeamMember(ctx, project.id)));
    if (gate.error) {
      if (gate.error.status !== 403) return gate.error;
      if (!pmOrAm && !siteRole) return gate.error;
    }
    // QA P1 2026-12-24 sibling: projects.view alone must not open a
    // non-member outsider's flow detail. Own = seat/team, source
    // estimate creator, or the user who logged/converted the project;
    // otherwise projects.view_all (billing/audit oversight) is required.
    const storeViewer = !pmOrAm && isStoreViewer(ctx.has);
    if (!ctx.has("projects.view_all") && !pmOrAm && !siteRole) {
      const seat = !!ctx.employeeId &&
        [project.managerId, project.assistantManagerId, project.supervisorId, project.engineerId].includes(ctx.employeeId);
      let own = seat;
      if (!own && project.estimateId && gate.actor.id) {
        const est = await prisma.estimate.findUnique({ where: { id: project.estimateId }, select: { createdById: true } }).catch(() => null);
        own = !!est && est.createdById === gate.actor.id;
      }
      if (!own && gate.actor.id) {
        const conv = await (prisma as any).estimateConversion.findFirst({
          where: { createdById: gate.actor.id, targetType: "project", targetId: project.id },
          select: { id: true },
        }).catch(() => null);
        own = !!conv;
      }
      if (!own && (project.stage === "inquiry" || (project.stage === "boq" && !(num(project.contractValue) > 0) && project.boqStatus !== "approved")) && (ctx.has("projects.manage") || ctx.has("projects.boq_approve"))) {
        // Inquiry handoff door (fix2-A, extended fix3-A): managers open
        // a salesman inquiry to price/award it, including after the
        // pricing revision moves it to stage=boq (contract still 0).
        own = true;
      }
      if (!own && ctx.has("projects.boq_approve")) {
        // Approver door (fix D, QA 01): pending revision not created by
        // this actor opens the flow detail so they can review + approve.
        // Approver history (fix2-A): the manager who approved a
        // revision keeps read-only flow visibility after client lock.
        const pending = await db.projectBoqRevision.findFirst({
          where: {
            projectId: project.id,
            OR: [
              {
                status: { in: ["waiting_approval", "manager_approved"] },
                ...(gate.actor.name ? { createdBy: { not: gate.actor.name } } : {}),
              },
              ...(gate.actor.name ? [{ managerApprovedBy: gate.actor.name }] : []),
              // Pricing manager (pass4-01 P2): revision creator keeps
              // read-only flow visibility after another manager locks.
              ...(gate.actor.name ? [{ createdBy: gate.actor.name, status: { in: ["contract", "superseded"] } }] : []),
            ],
          },
          select: { id: true },
        }).catch(() => null);
        own = !!pending;
      }
      if (!own && gate.actor.name) {
        const ev = await db.projectStageEvent.findFirst({
          where: { projectId: project.id, action: "create_project", actor: gate.actor.name },
          select: { id: true },
        }).catch(() => null);
        own = !!ev;
      }
      if (!own && storeViewer) {
        own = !!(await prisma.project.findFirst({
          where: { AND: [{ id: project.id }, STORE_PROJECT_WHERE as any] },
          select: { id: true },
        }));
      }
      if (!own) {
        return err("This project is not one of yours (not your BOQ/quotation, inquiry or assigned team), so it is hidden in own-only visibility.", 403, { code: "VISIBILITY_OWN_ONLY" });
      }
    }
    const siteOnlyViewer = siteRole || storeViewer;

    const attendanceDay = searchParams.get("attendanceDate") || undefined;
    const [revisions, budgetHeads, stageEvents, pettyDays, materialRequests, dailyProgress, assetCustody, overrunIssues, auditChecks, documents, trackControl, siteAtt, warrantyJobs, partyLedger] =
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
        siteAttendance(project, attendanceDay).catch(() => null),
        db.job.findMany({
          where: { projectId },
          select: { id: true, jobNumber: true, status: true, remarks: true, createdAt: true, isFoc: true },
          orderBy: { createdAt: "desc" }, take: 50,
        }).catch(() => []),
        computePartyLedger(project).catch(() => null),
      ]);

    // Petty remaining per day: opening + issued - entries.
    const pettyDaysWithBalance = pettyDays.map((d: any) => ({
      ...d,
      spent: round2((d.entries || []).reduce((s: number, e: any) => s + num(e.amount), 0)),
      remaining: round2(num(d.opening) + num(d.issued) - (d.entries || []).reduce((s: number, e: any) => s + num(e.amount), 0)),
    }));

    // Material balances (module 06): usage/return/issue rows + derived
    // issued/delivered/used/returned/on-site per request. Tables arrive
    // with db-06-material.sql; pre-SQL reads degrade to counters only.
    const assetRequests = await db.projectAssetRequest.findMany({
      where: { projectId }, orderBy: { createdAt: "desc" }, take: 100,
    }).catch(() => []);
    const [materialUsage, materialReturns, materialIssues] = await Promise.all([
      db.projectMaterialUsage.findMany({ where: { projectId }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 500 }).catch(() => []),
      db.projectMaterialReturn.findMany({ where: { projectId }, orderBy: { createdAt: "desc" }, take: 200 }).catch(() => []),
      db.projectMaterialIssue.findMany({ where: { projectId }, orderBy: { createdAt: "desc" }, take: 200 }).catch(() => []),
    ]);
    const materialRequestsEnriched = materialRequests.map((m: any) => {
      const usageRows = materialUsage.filter((u: any) => u.materialRequestId === m.id);
      const base = siteOnlyViewer
        ? { ...m, estimatedRate: undefined, actualRate: undefined, stockUnitCost: undefined, prId: undefined }
        : m;
      return {
        ...base,
        quantities: materialQuantities(m, usageRows),
        usageRows,
        returnRows: materialReturns.filter((r: any) => r.materialRequestId === m.id),
        issueRows: materialIssues
          .filter((i: any) => i.materialRequestId === m.id)
          .map((i: any) => (siteOnlyViewer ? { ...i, stockUnitCost: undefined } : i)),
      };
    });

    const readiness = await executionReadiness(db, project).catch(() => ({ ready: false, missing: [], teamCount: 0 }));
    // Team allocation draft/decision (module 04): latest budget_team
    // record with subtype team_allocation carries the proposed roster in
    // notes JSON until a dedicated table lands (see build report SQL).
    const allocDoc = (documents as any[]).find(
      (d: any) => d.kind === "budget_team" && d.subtype === "team_allocation"
    );
    let teamAllocation: any = null;
    if (allocDoc) {
      let parsed: any = {};
      try { parsed = JSON.parse(allocDoc.notes || "{}"); } catch { parsed = {}; }
      teamAllocation = {
        id: allocDoc.id, status: allocDoc.status, title: allocDoc.title,
        revisionNo: allocDoc.revisionNo, submittedBy: allocDoc.uploadedBy || parsed.submittedBy || null,
        approvedBy: allocDoc.approvedBy || null, createdAt: allocDoc.createdAt,
        members: Array.isArray(parsed.members) ? parsed.members : [],
        submittedAt: parsed.submittedAt || null,
        decision: parsed.decision || null,
      };
    }
    // Margin/money mask for site team: contract revision only, sale side
    // only (no costRate/marginPercent/totalCost), no budget heads, no
    // Track & Control, no party ledger, contract money zeroed.
    const maskedRevisions = siteOnlyViewer
      ? revisions
          .filter((r: any) => r.status === "contract")
          .map((r: any) => ({
            ...r,
            totalCost: undefined,
            totalSale: 0,
            items: (Array.isArray(r.items) ? r.items : []).map((it: any) => {
              const { costRate, marginPercent, costMissing, ...saleSide } = it || {};
              // Quantity x rate would give the contract value away.
              return { ...saleSide, unitRate: 0 };
            }),
          }))
      : revisions;
    const maskedProject = siteOnlyViewer
      ? { ...project, contractValue: 0, totalBudget: 0, advanceAmount: 0, advanceAdjustedAmount: 0, retentionAmount: 0, invoicedAmount: 0, paidAmount: 0, finalBillAmount: 0 }
      : project;
    // Event notes spell out contract, budget and bill amounts. Site users
    // keep the event itself; any note that names a figure is dropped.
    const visibleEvents = siteOnlyViewer
      ? stageEvents.map((e: any) => (/PKR|\d,\d{3}/.test(String(e.notes || "")) ? { ...e, notes: null } : e))
      : stageEvents;
    return NextResponse.json({
      project: maskedProject,
      revisions: maskedRevisions,
      budgetHeads: siteOnlyViewer ? [] : budgetHeads,
      executionTeamCount: readiness.teamCount,
      missingForExecution: readiness.missing,
      stageEvents: visibleEvents,
      pettyDays: siteOnlyViewer && engineerSeat ? [] : pettyDaysWithBalance,
      openPettySlips: siteOnlyViewer ? [] : await openPettySlips(projectId),
      materialRequests: materialRequestsEnriched,
      dailyProgress,
      assetCustody,
      assetRequests,
      overrunIssues: siteOnlyViewer ? [] : overrunIssues,
      auditChecks,
      documents: siteOnlyViewer && !engineerSeat ? filterDocumentsForSite(documents as any) : documents,
      latestDrawings: latestClientApprovedDrawings(documents as any),
      pendingDrawingRevisions: siteOnlyViewer && !engineerSeat ? [] : pendingDrawingRevisions(documents as any),
      partyLedger: siteOnlyViewer ? null : partyLedger,
      siteAttendance: siteAtt,
      warrantyJobs,
      trackControl: siteOnlyViewer ? null : trackControl,
      settings,
      // PR visibility rule (procurement cannot see PRs) is enforced on the
      // main project payload; flow carries no requisition rows.
      canViewPrs: canViewPrs((k) => actorHasPermission(gate.actor, k)),
      teamAllocation: siteOnlyViewer ? null : teamAllocation,
      actorProjectRole: {
        employeeId: ctx.employeeId,
        isPM: isPM(ctx, project), isAM: isAM(ctx, project),
        isSupervisor: isSupervisor(ctx, project),
        isEngineer: !!ctx.employeeId && project.engineerId === ctx.employeeId,
      },
      pendingApprovals: {
        boqRevisions: revisions.filter((r: any) => r.status === "waiting_approval").length,
        budget: project.budgetStatus === "waiting_approval" ? 1 : 0,
        teamAllocation: teamAllocation?.status === "pending_approval" ? 1 : 0,
        drawings: (documents as any[]).filter(
          (d: any) => ["drawing", "as_built"].includes(d.kind) && ["pending_approval", DRAWING_AM_APPROVED_STATUS].includes(d.status)
        ).length,
        drawingsAm: (documents as any[]).filter(
          (d: any) => ["drawing", "as_built"].includes(d.kind) && d.status === "pending_approval"
        ).length,
        drawingsPm: (documents as any[]).filter(
          (d: any) => ["drawing", "as_built"].includes(d.kind) && d.status === DRAWING_AM_APPROVED_STATUS
        ).length,
      },
    });
  } catch (e: any) {
    console.error("Error in GET /api/projects/flow:", e);
    return err("Failed to load project flow. Please retry.", 500);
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
    let body: any;
    try {
      body = await req.json();
    } catch {
      return err("Request body must be valid JSON.", 400, { code: "INVALID_JSON" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return err("Request body must be a JSON object.", 400, { code: "INVALID_JSON" });
    }
    const { action, ...payload } = body;
    if (!action || typeof action !== "string") return err("action is required.", 400);

    // Settings action has no project.
    if (action === "update_track_settings") {
      // Permission, not role name (M4): a revoked override must stick.
      if (!has("settings.accounting")) {
        return permissionDenied(actor, "settings.accounting");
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

    // Permission before existence (pass2-06 D2): for actions whose gate
    // is a permission key (no seat alternative), an actor without the
    // key gets 403 even when projectId is invalid/nonexistent — never a
    // 404 workflow leak. material_request_create is seat-only, so deny
    // pre-load only when the actor holds no material_request key AND is
    // not the supervisor seat on any project (they could not pass on
    // any real project either). Precise gates below are unchanged.
    {
      const keyOnlyGate: Record<string, string[]> = {
        manager_approve_revision: ["projects.boq_approve"],
        petty_clear: ["projects.hisaab", "projects.manage"],
        petty_pay_claim: ["projects.hisaab", "projects.manage"],
      };
      const keys = keyOnlyGate[action];
      if (keys && !keys.some((k) => has(k))) return permissionDenied(actor, keys[0]);
      if ((action === "petty_clear" || action === "petty_pay_claim") && actor.role === "cashier")
        return permissionDenied(actor, "projects.hisaab' (accounts; cashier cannot clear");
      if (action === "material_am_decide" || action === "material_pm_decide") {
        // Permission before existence (fix3-A, pass3-06 D2 residual):
        // purchasing (no manage, no PM/AM seat anywhere) got 404 for a
        // nonexistent project instead of 403. Actors who could decide
        // on SOME project (manage/admin or a seated PM/AM) fall through
        // to the precise seat gate after load.
        if (!has("projects.manage") && actor.role !== "admin") {
          const seatedSomewhere = ctx.employeeId
            ? await prisma.project.count({ where: { OR: [{ managerId: ctx.employeeId }, { assistantManagerId: ctx.employeeId }] } }).catch(() => 0)
            : 0;
          if (!seatedSomewhere) {
            return err("Material acceptance is the Assistant Manager's decision on this project.", 403, { code: "AM_ACCEPT_REQUIRED" });
          }
        }
      }
      if (action === "approve_budget" && !has("projects.boq_approve")) {
        // Auditor/outsider with a nonexistent project got 404 instead
        // of 403 (pass4-06 P3). Seated PMs fall through to the precise
        // gate after load.
        const seatedSomewhere = ctx.employeeId
          ? await prisma.project.count({ where: { managerId: ctx.employeeId } }).catch(() => 0)
          : 0;
        if (!seatedSomewhere) return permissionDenied(actor, "projects.boq_approve' (or be the assigned Project Manager");
      }
      if (action === "material_request_create" && !has("projects.material_request")) {
        const seatedSomewhere = ctx.employeeId
          ? await prisma.project.count({ where: { supervisorId: ctx.employeeId } }).catch(() => 0)
          : 0;
        if (!seatedSomewhere) {
          return err("Only the project supervisor can raise a material request (in the Field Companion app). Team members, PM/AM and managers cannot raise it for him.", 403, { code: "SUPERVISOR_ONLY" });
        }
      }
    }
    const project = await loadProject(payload.projectId || payload.id);
    if (!project) return err("Project not found (projectId required).", 404);
    const projectId = project.id;
    const manageOrPM = has("projects.manage") || isPM(ctx, project);
    const managePmAm = manageOrPM || isAM(ctx, project);
    // Permission before validation (QA 2026-12-25 P2-4): named flow
    // actions used to load sub-records / validate state before their
    // gate, so purchasing/draftsman/etc. got 400 workflow answers
    // instead of 403. Coarse gate first (key or seat); the precise
    // gate inside each case still runs unchanged.
    const flowPreGate = (): NextResponse | null => {
      const deny = (what: string) => permissionDenied(actor, what);
      switch (action) {
        case "manager_approve_revision":
          return has("projects.boq_approve") ? null : deny("projects.boq_approve");
        case "approve_budget":
          return isPM(ctx, project) || has("projects.boq_approve") ? null : deny("projects.boq_approve' (or be the assigned Project Manager");
        case "reject_budget":
          return isPM(ctx, project) || has("projects.boq_approve") || has("projects.budget_approve") ? null : deny("projects.budget_approve' (or be the assigned Project Manager");
        case "save_budget":
        case "submit_budget":
          return managePmAm ? null : deny("projects.manage' (or be the project manager");
        case "petty_clear":
        case "petty_pay_claim":
          return (has("projects.hisaab") || has("projects.manage")) && actor.role !== "cashier"
            ? null : deny("projects.hisaab' (accounts; cashier cannot clear");
        case "petty_approve_statement":
          return managePmAm ? null : deny("projects.manage' (or be PM/AM");
        case "material_am_decide":
        case "material_pm_decide":
          // Seat identity (fix2-A, QA 06 D1): the bare
          // projects.material_decide key (held by PM/AM roles) is NOT a
          // fallback — an unseated PM/AM-role user must not decide.
          // Documented no-AM fallback: seated PM, projects.manage, or
          // admin only, so requests never strand.
          return isAM(ctx, project) || actor.role === "admin" ||
            (!project.assistantManagerId && (isPM(ctx, project) || has("projects.manage")))
            ? null : err("Material acceptance is the Assistant Manager's decision on this project.", 403, { code: "AM_ACCEPT_REQUIRED" });
        case "material_issue_dc":
          return has("projects.delivery_order") || has("projects.material_issue") || managePmAm
            ? null : deny("projects.material_issue (or be PM/AM)");
        case "material_request_create":
          return isSupervisor(ctx, project)
            ? null : err("Only the project supervisor can raise a material request (in the Field Companion app). Team members, PM/AM and managers cannot raise it for him.", 403, { code: "SUPERVISOR_ONLY" });
        default:
          return null;
      }
    };
    const preGateError = flowPreGate();
    if (preGateError) return preGateError;
    // Own-project test for BOQ revision writes by boq_create holders.
    const actorOwnsThisProject = async (): Promise<boolean> => {
      // Strict own/member/view-all (fix2-A P1): manage alone is not
      // own-scope. Inquiry handoff: manage/boq_approve may work a
      // stage=inquiry project (price/award) without being its creator.
      if (has("projects.view_all") || has("estimates.view_all") || isPM(ctx, project) || isAM(ctx, project)) return true;
      // Inquiry handoff persists to stage=boq pre-contract (fix3-A P1):
      // creating the pricing revision flips inquiry->boq, which used to
      // strand submit_revision/add_boq_item for the pricing manager.
      if ((project.stage === "inquiry" || (project.stage === "boq" && !(num(project.contractValue) > 0) && project.boqStatus !== "approved")) && (has("projects.manage") || has("projects.boq_approve"))) return true;
      if (ctx.employeeId && [project.supervisorId, project.engineerId].includes(ctx.employeeId)) return true;
      if (await isTeamMember(ctx, projectId)) return true;
      if (project.estimateId && actor.id) {
        const est = await prisma.estimate.findUnique({ where: { id: project.estimateId }, select: { createdById: true } }).catch(() => null);
        if (est && est.createdById === actor.id) return true;
      }
      if (actor.id) {
        const conv = await (prisma as any).estimateConversion.findFirst({
          where: { createdById: actor.id, targetType: "project", targetId: projectId }, select: { id: true },
        }).catch(() => null);
        if (conv) return true;
      }
      if (actor.name) {
        const ev = await db.projectStageEvent.findFirst({
          where: { projectId, action: "create_project", actor: actor.name }, select: { id: true },
        }).catch(() => null);
        if (ev) return true;
      }
      return false;
    };
    if (
      project.hisaabStatus === "settled" &&
      ["material_request_create", "petty_add_entry", "petty_issue", "save_budget", "award_project", "issue_asset", "return_asset", "material_issue_dc", "material_shortfall_pr", "material_am_decide"].includes(action)
    ) {
      return err("Hisaab is settled for this project; spending is closed. Unsettle hisaab first (Projects > Hisaab).", 409);
    }

    switch (action) {
      // -----------------------------------------------------------------
      case "update_inquiry": {
        if (!manageOrPM && !has("projects.inquiry")) return permissionDenied(actor, "projects.manage' (or be the project manager");
        if (!(await actorOwnsThisProject())) return err("This project is not one of yours (not your inquiry or assigned team), so it is hidden in own-only visibility.", 403, { code: "VISIBILITY_OWN_ONLY" });
        if (!["inquiry", "boq"].includes(project.stage) && !has("projects.manage")) {
          return err("Inquiry is locked after BOQ stage; manager correction only.", 409, { code: "INQUIRY_LOCKED" });
        }
        const data: any = {};
        for (const f of ["siteAddress", "scope", "contactName", "contactPhone"] as const) {
          if (payload[f] !== undefined) data[f] = str(payload[f]) || null;
        }
        if (payload.name !== undefined && str(payload.name)) data.name = str(payload.name);
        // Survey fields save here too (slice01 P0-4: Save silently dropped them).
        if (payload.surveyDate !== undefined) {
          if (payload.surveyDate === null || payload.surveyDate === "") data.surveyDate = null;
          else {
            const sd = parsePktDate(payload.surveyDate);
            if (!sd) return err("surveyDate must be a valid date (YYYY-MM-DD, Pakistan time).", 400);
            data.surveyDate = sd;
          }
        }
        if (payload.surveyNotes !== undefined) data.surveyNotes = str(payload.surveyNotes) || null;
        if (data.contactPhone) {
          const phone = String(data.contactPhone).replace(/[\s-]/g, "");
          if (!/^(\+92|0)3\d{9}$/.test(phone) && !/^0\d{9,10}$/.test(phone)) {
            return err("contactPhone must be a valid Pakistan mobile (03XX-XXXXXXX) or landline number.", 400);
          }
          data.contactPhone = phone;
        }
        // Once a BOQ revision exists the inquiry record cannot be blanked.
        const revisionCount = await db.projectBoqRevision.count({ where: { projectId } });
        if (revisionCount > 0) {
          for (const f of ["siteAddress", "scope", "contactName", "contactPhone"] as const) {
            if (f in data && !data[f]) return err(`Inquiry ${f} cannot be blanked after a BOQ revision exists.`, 400);
          }
        }
        if (!Object.keys(data).length) return err("Nothing to update.", 400);
        const updated = await db.project.update({ where: { id: projectId }, data });
        await logEvent(project, action, actor);
        return NextResponse.json(updated);
      }

      case "book_survey": {
        if (!manageOrPM && !has("projects.inquiry")) return permissionDenied(actor, "projects.manage' (or be the project manager");
        if (!(await actorOwnsThisProject())) return err("This project is not one of yours (not your inquiry or assigned team), so it is hidden in own-only visibility.", 403, { code: "VISIBILITY_OWN_ONLY" });
        if (!["inquiry", "boq"].includes(project.stage) && !has("projects.manage")) {
          return err("Inquiry is locked after BOQ stage; manager correction only.", 409, { code: "INQUIRY_LOCKED" });
        }
        const surveyDate = parsePktDate(payload.surveyDate);
        if (!surveyDate) return err("A valid surveyDate (YYYY-MM-DD, Pakistan time) is required.", 400);
        if (pktDateString(surveyDate) < pktDateString(pktTodayStart())) {
          return err("Survey date cannot be in the past — record the visit as a survey report document instead.", 400);
        }
        const updated = await db.project.update({
          where: { id: projectId },
          data: { surveyDate, ...(payload.surveyNotes !== undefined ? { surveyNotes: str(payload.surveyNotes) || null } : {}) },
        });
        await logEvent(project, action, actor, project.surveyDate ? `Survey rescheduled ${pktDateString(project.surveyDate)} -> ${pktDateString(surveyDate)}` : `Survey booked for ${pktDateString(surveyDate)}`);
        return NextResponse.json(updated);
      }

      // -----------------------------------------------------------------
      case "create_boq_revision": {
        if (!manageOrPM && !has("projects.boq_create")) return permissionDenied(actor, "projects.manage' (or be the project manager");
        if (!(await actorOwnsThisProject())) {
          return err("This project is not one of yours, so its BOQ is hidden in own-only visibility.", 403, { code: "VISIBILITY_OWN_ONLY" });
        }
        {
          const missingInquiry = (["siteAddress", "scope", "contactName", "contactPhone"] as const).filter((f) => !str((project as any)[f]));
          // Direct-contract projects (fix D, QA 01) already carry BOQ
          // lines / a contract value from creation — the inquiry happened
          // offline, so missing stage-1 fields must not trap R0 forever.
          const directContract =
            num(project.contractValue) > 0 ||
            (await db.bOQItem.count({ where: { projectId } }).catch(() => 0)) > 0;
          if (missingInquiry.length && !directContract) {
            return err("Complete stage 1 inquiry (site, scope, contact) in Project Flow first.", 400, { code: "INQUIRY_INCOMPLETE", missing: missingInquiry });
          }
        }
        if (["billed", "closed", "warranty"].includes(String(project.stage))) {
          return err(`BOQ revisions cannot be created at stage '${project.stage}'.`, 409);
        }
        {
          const open = await db.projectBoqRevision.findFirst({
            where: { projectId, status: { in: ["draft", "waiting_approval", "manager_approved"] } },
            select: { revisionNo: true, status: true },
          });
          if (open) {
            return err(`Revision R${open.revisionNo} is still ${String(open.status).replace(/_/g, " ")} — finish, reject or discard it before creating a parallel revision.`, 409, { code: "REVISION_OPEN" });
          }
          const existingCount = await db.projectBoqRevision.count({ where: { projectId } });
          if (existingCount > 0 && !str(payload.notes)) {
            return err("A reason for this revision is required (e.g. client discount / change) — it is part of the immutable revision record.", 400, { code: "REVISION_REASON_REQUIRED" });
          }
        }
        let items: any[];
        if (payload.items !== undefined && !Array.isArray(payload.items)) return err("items must be an array.", 400);
        if (Array.isArray(payload.items) && payload.items.length) {
          const codes = payload.items.map((it: any) => str(it?.itemCode)).filter(Boolean);
          if (new Set(codes).size !== codes.length) {
            return err("Duplicate BOQ item codes in the revision are not allowed. Item codes must be unique.", 400);
          }
          for (const it of payload.items) {
            if (!str(it?.description)) {
              const touched = str(it?.itemCode) || num(it?.unitRate) !== 0 || num(it?.costRate) !== 0 || num(it?.marginPercent) !== 0;
              if (touched) return err("Every revision line needs a description — a coded/priced line with an empty description is not dropped silently.", 400);
              continue;
            }
            if (!isSaneQty(it.plannedQty ?? 1) || !(num(it.plannedQty ?? 1) > 0) || (it.unitRate !== undefined && it.unitRate !== "" && !isSaneAmount(it.unitRate)) || (it.costRate !== undefined && it.costRate !== "" && !isSaneAmount(it.costRate))) {
              return err(`Revision item '${str(it.description)}' needs plannedQty > 0 and rates >= 0 within sane ceilings.`, 400);
            }
            const normCheck = normalizeBoqMargin(it);
            if ("error" in normCheck) return err(`Revision item '${str(it.description)}': ${normCheck.error}`, 400, { code: "MARGIN_INCONSISTENT" });
            if (it.category && !["material", "labour", "labor", "subcontract", "equipment", "transport", "petty_cash", "other"].includes(str(it.category))) {
              return err(`Invalid BOQ category '${str(it.category)}'.`, 400);
            }
          }
          items = payload.items
            .filter((it: any) => str(it?.description))
            .map((it: any, idx: number) => {
              const norm = normalizeBoqMargin(it) as any;
              return {
                itemCode: str(it.itemCode) || `BOQ-${String(idx + 1).padStart(2, "0")}`,
                description: str(it.description),
                unit: str(it.unit) || "unit",
                plannedQty: num(it.plannedQty) || 1,
                costRate: norm.costRate,
                unitRate: norm.unitRate,
                marginPercent: norm.marginPercent, // markup on cost, normalised
                costMissing: norm.costMissing || undefined,
                category: str(it.category) || "material",
              };
            });
        } else {
          const boqItems = (await db.bOQItem.findMany({ where: { projectId }, orderBy: { itemCode: "asc" } }))
            .filter((it: any) => !(Number(it.version) === 0 && it.changeOrderRef));
          items = boqItems.map((it: any) => {
            const norm = normalizeBoqMargin({ costRate: it.costRate, unitRate: it.unitRate }) as any;
            return {
              itemCode: it.itemCode,
              description: it.description,
              unit: it.unit,
              plannedQty: num(it.plannedQty),
              costRate: norm.costRate,
              unitRate: norm.unitRate,
              marginPercent: norm.marginPercent,
              costMissing: norm.costMissing || undefined,
              category: it.category || "material",
            };
          });
        }
        if (!items.length) return err("BOQ revision needs at least one item (add BOQ items first or pass items).", 400);
        {
          const codes = items.map((it: any) => str(it.itemCode)).filter(Boolean);
          if (new Set(codes).size !== codes.length) {
            return err("Duplicate BOQ item codes in the revision are not allowed. Item codes must be unique.", 400);
          }
        }
        const totalSale = round2(items.reduce((s, it) => s + it.plannedQty * it.unitRate, 0));
        if (!Number.isFinite(totalSale) || totalSale > MAX_PROJECT_AMOUNT) return err("Revision total exceeds the single-amount ceiling.", 400);
        const totalCost = round2(items.reduce((s, it) => s + it.plannedQty * it.costRate, 0));
        // Concurrent create race (pass4-01 P1): the one-open-revision
        // guard was check-then-insert, so two parallel creates both
        // landed as R0 drafts. Serialize per project and re-check the
        // open revision inside the lock; loser gets 409 REVISION_OPEN.
        const revisionResult = await db.$transaction(async (tx: any) => {
          await advisoryLock(tx, `project_boq_revision:${projectId}`);
          const open = await tx.projectBoqRevision.findFirst({
            where: { projectId, status: { in: ["draft", "waiting_approval", "manager_approved"] } },
            select: { revisionNo: true, status: true },
          });
          if (open) {
            throw Object.assign(
              new Error(`Revision R${open.revisionNo} is still ${String(open.status).replace(/_/g, " ")} — finish, reject or discard it before creating a parallel revision.`),
              { status: 409, code: "REVISION_OPEN" }
            );
          }
          const existingCount = await tx.projectBoqRevision.count({ where: { projectId } });
          if (existingCount > 0 && !str(payload.notes)) {
            throw Object.assign(new Error("A reason for this revision is required (e.g. client discount / change) — it is part of the immutable revision record."), { status: 400, code: "REVISION_REASON_REQUIRED" });
          }
          const last = await tx.projectBoqRevision.findFirst({ where: { projectId }, orderBy: { revisionNo: "desc" }, select: { revisionNo: true } });
          const revisionNo = last ? last.revisionNo + 1 : 0;
          return tx.projectBoqRevision.create({
            data: { projectId, revisionNo, status: "draft", items, totalCost, totalSale, notes: str(payload.notes) || null, createdBy: actor.name },
          });
        }, { maxWait: 10000, timeout: 30000 }).catch((e: any) => {
          if (typeof e?.status === "number") return { __error: err(e.message, e.status, e.code ? { code: e.code } : {}) };
          throw e;
        });
        if ((revisionResult as any)?.__error) return (revisionResult as any).__error;
        const revision: any = revisionResult;
        if (project.stage === "inquiry") {
          await setStage(project, "boq", action, actor, {}, `BOQ revision R${revision.revisionNo} created`);
        } else {
          await logEvent(project, action, actor, `BOQ revision R${revision.revisionNo} created`);
        }
        {
          const coLines = (await db.bOQItem.findMany({ where: { projectId, changeOrderRef: { not: null } } }))
            .filter((o: any) => Number(o.version) !== 0);
          const codes = new Set(items.map((it: any) => str(it.itemCode)));
          const dropped = coLines.filter((o: any) => !codes.has(String(o.itemCode)));
          if (dropped.length) {
            return NextResponse.json(
              { ...revision, warning: `Approved change-order line(s) ${dropped.map((o: any) => `${o.itemCode} (${o.changeOrderRef})`).join(", ")} are not in this revision — locking it will be refused until they are included.` },
              { status: 201 }
            );
          }
        }
        return NextResponse.json(revision, { status: 201 });
      }

      case "discard_draft_revision": {
        const revisionId = str(payload.revisionId);
        if (!revisionId) return err("revisionId is required.", 400);
        const revision = await db.projectBoqRevision.findFirst({ where: { id: revisionId, projectId } });
        if (!revision) return err("BOQ revision not found.", 404);
        if (revision.status !== "draft") return err("Only a draft revision can be discarded — submitted revisions stay in the record.", 409);
        if (revision.createdBy !== actor.name && !(has("projects.manage") && (await actorOwnsThisProject()))) {
          return err("Only the revision creator or the project's own manager can discard this draft.", 403, { code: "SEGREGATION" });
        }
        const claimed = await db.projectBoqRevision.deleteMany({ where: { id: revisionId, projectId, status: "draft" } });
        if (claimed.count !== 1) return err("Draft revision changed underneath you — refresh and retry.", 409);
        await logEvent(project, action, actor, `Draft revision R${revision.revisionNo} discarded before submission`);
        return NextResponse.json({ success: true, discardedRevisionNo: revision.revisionNo });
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
          if (!manageOrPM && !has("projects.boq_create") && !has("projects.boq_approve")) return permissionDenied(actor, "projects.manage' (or be the project manager");
          // Pricing-manager handoff (fix3-A P1): whoever created the
          // draft revision may submit it. Segregation is unchanged —
          // manager_approve_revision still refuses the creator.
          const isRevisionCreator = !!revision.createdBy && revision.createdBy === actor.name;
          if (!isRevisionCreator && !(await actorOwnsThisProject())) {
            return err("This project is not one of yours, so its BOQ is hidden in own-only visibility.", 403, { code: "VISIBILITY_OWN_ONLY" });
          }
          if (revision.status !== "draft") return err(`Revision cannot be submitted from status '${revision.status}'.`, 400);
          if (project.surveyDate) {
            const surveyDoc = await prisma.projectDocument.findFirst({ where: { projectId, kind: "survey" }, select: { id: true } });
            if (!surveyDoc) {
              return err(`Survey was booked for ${pktDateString(project.surveyDate)} — upload the survey report (Documents → Survey) or clear/reschedule the survey before submitting BOQ for approval.`, 400, { code: "SURVEY_REPORT_MISSING" });
            }
          }
          if (!(num(revision.totalSale) > 0)) {
            return err("Revision total is zero — price the BOQ lines before submitting for approval.", 400);
          }
          {
            const revItems: any[] = Array.isArray(revision.items) ? revision.items : [];
            const costMissing = revItems.filter((it: any) => num(it.unitRate) > 0 && !(num(it.costRate) > 0));
            if (costMissing.length) {
              return err(`Cost rate not entered on line(s) ${costMissing.map((it: any) => it.itemCode || it.description).join(", ")} — margin cannot be shown without cost. Enter cost (or markup %) on those lines in a new draft revision.`, 400, { code: "COST_MISSING", lines: costMissing.map((it: any) => it.itemCode) });
            }
          }
          const claimed = await db.projectBoqRevision.updateMany({ where: { id: revisionId, projectId, status: "draft" }, data: { status: "waiting_approval" } });
          if (claimed.count !== 1) return err("Revision changed underneath you — refresh and retry.", 409);
          const updated = await db.projectBoqRevision.findUnique({ where: { id: revisionId } });
          await db.project.updateMany({ where: { id: projectId, boqStatus: { in: ["draft", "rejected"] } }, data: { boqStatus: "submitted" } });
          await logEvent(project, action, actor, `R${revision.revisionNo} submitted for manager approval`);
          return NextResponse.json(updated);
        }
        if (action === "manager_approve_revision") {
          if (!has("projects.boq_approve")) return permissionDenied(actor, "projects.boq_approve");
          if (revision.status !== "waiting_approval") return err(`Revision cannot be manager-approved from status '${revision.status}'.`, 400);
          if (revision.createdBy && revision.createdBy === actor.name && actor.role !== "admin") {
            return err("Segregation of duties: the revision creator cannot manager-approve their own revision.", 403, { code: "SEGREGATION" });
          }
          const claimed = await db.projectBoqRevision.updateMany({
            where: { id: revisionId, projectId, status: "waiting_approval" },
            data: { status: "manager_approved", managerApprovedBy: actor.name, managerApprovedAt: new Date() },
          });
          if (claimed.count !== 1) return err("Revision changed underneath you — refresh and retry.", 409);
          const updated = await db.projectBoqRevision.findUnique({ where: { id: revisionId } });
          await logEvent(project, action, actor, `R${revision.revisionNo} manager approved`);
          return NextResponse.json(updated);
        }
        if (action === "reject_revision") {
          if (!has("projects.boq_approve") && !manageOrPM) return permissionDenied(actor, "projects.boq_approve");
          if (!["waiting_approval", "manager_approved"].includes(revision.status)) {
            return err(`Revision cannot be rejected from status '${revision.status}'.`, 400);
          }
          const reason = str(payload.notes) || str(payload.reason);
          if (!reason) return err("A rejection reason is required.", 400);
          const claimed = await db.projectBoqRevision.updateMany({
            where: { id: revisionId, projectId, status: revision.status },
            // Append, never overwrite: the original revision reason is record.
            data: { status: "rejected", notes: [revision.notes, `Rejected: ${reason}`].filter(Boolean).join("\n") },
          });
          if (claimed.count !== 1) return err("Revision changed underneath you — refresh and retry.", 409);
          const updated = await db.projectBoqRevision.findUnique({ where: { id: revisionId } });
          // An approved contract BOQ stays approved when a later change is refused.
          await db.project.updateMany({ where: { id: projectId, boqStatus: "submitted" }, data: { boqStatus: "rejected" } });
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
        if (!(num(revision.totalSale) > 0)) {
          return err("Revision total is zero — a zero-value contract cannot be locked or billed. Price the BOQ lines first.", 400);
        }
        if (num(project.invoicedAmount) > num(revision.totalSale) + 0.01) {
          return err(`Revision total PKR ${num(revision.totalSale).toLocaleString()} is below amount already invoiced PKR ${num(project.invoicedAmount).toLocaleString()}; contract cannot shrink under billing.`, 400);
        }
        {
          const codes = items.map((it: any) => str(it.itemCode)).filter(Boolean);
          if (new Set(codes).size !== codes.length) {
            return err("Duplicate BOQ item codes in this revision — actuals would be duplicated on lock. Fix the codes and create a new revision.", 400);
          }
          // Unmatched old lines carrying actuals/links must not silently
          // drop them on lock (H8): rename back or resolve first.
          const newCodes = new Set(items.map((it: any) => str(it.itemCode)));
          const oldLive = (await db.bOQItem.findMany({ where: { projectId } }))
            .filter((o: any) => !(Number(o.version) === 0 && o.changeOrderRef));
          const unmatched = oldLive.filter((o: any) => !newCodes.has(String(o.itemCode)));
          const stranded: string[] = [];
          for (const o of unmatched) {
            const [mat, petty, daily, prItems, issues, slices] = await Promise.all([
              db.projectMaterialRequest.count({ where: { projectId, boqItemId: o.id } }),
              db.projectPettyCashEntry.count({ where: { projectId, boqItemId: o.id } }),
              db.projectDailyProgress.count({ where: { projectId, boqItemId: o.id } }),
              prisma.purchaseRequisitionItem.count({ where: { boqItemId: o.id } }),
              db.projectOverrunIssue.count({ where: { projectId, boqItemId: o.id } }),
              // Grouped-task slices (pass4-08 M-6) cascade-delete with
              // the old BOQ row if their code is not in the revision.
              db.projectTaskBoqItem.count({ where: { boqItemId: o.id } }).catch(() => 0),
            ]);
            if (num(o.actualCost) > 0 || num(o.actualQty) > 0 || mat + petty + daily + prItems + issues + slices > 0 || o.changeOrderRef) {
              stranded.push(`${o.itemCode} (${o.description}${o.changeOrderRef ? `, change order ${o.changeOrderRef}` : ""})`);
            }
          }
          if (stranded.length) {
            return err(
              `Revision lock would orphan actuals/links on BOQ line(s) ${stranded.join(", ")} — their item codes are not in this revision. Keep the original item codes for lines with actuals, material, petty, progress, requisitions or overrun issues.`,
              409,
              { code: "REVISION_ORPHANS_ACTUALS", stranded }
            );
          }
        }
        const awarded = !!(project.clientPoNumber || project.workOrderRef);
        const nextStage = ["in_execution", "work_completed", "audit"].includes(project.stage)
          ? project.stage
          : project.drawingsRequired ? "drawings" : awarded ? "assigned" : "boq";
        const result = await db.$transaction(async (tx: any) => {
          await advisoryLock(tx, `project_bill:${projectId}`);
          // Re-read inside the lock: a concurrent reject/lock must not
          // interleave into two contracts or a rejected contract.
          const freshRev = await tx.projectBoqRevision.findFirst({ where: { id: revisionId, projectId } });
          const freshProject = await tx.project.findUnique({ where: { id: projectId } });
          if (!freshRev || freshRev.status !== "manager_approved") {
            throw Object.assign(new Error(`Revision cannot be locked from status '${freshRev?.status}' — refresh and retry.`), { status: 409 });
          }
          if (["billed", "closed", "warranty"].includes(String(freshProject?.stage)) || num(freshProject?.invoicedAmount) > num(revision.totalSale) + 0.01) {
            throw Object.assign(new Error("Project stage/invoicing changed underneath you — contract cannot lock now. Refresh and retry."), { status: 409 });
          }
          await tx.projectBoqRevision.updateMany({
            where: { projectId, status: "contract", id: { not: revisionId } },
            data: { status: "superseded" },
          });
          const claimed = await tx.projectBoqRevision.updateMany({
            where: { id: revisionId, projectId, status: "manager_approved" },
            data: { status: "contract", clientApprovedBy: str(payload.clientApprovedBy), clientApprovedAt: new Date() },
          });
          if (claimed.count !== 1) throw Object.assign(new Error("Revision changed underneath you — refresh and retry."), { status: 409 });
          const locked = await tx.projectBoqRevision.findUnique({ where: { id: revisionId } });
          // Preserve execution actuals + links (audit H2): match old live
          // items to new lines by itemCode, carry actuals over, and remap
          // task/material/petty/daily boqItemId references to the new ids.
          const oldItems = (await tx.bOQItem.findMany({ where: { projectId } }))
            .filter((o: any) => !(Number(o.version) === 0 && o.changeOrderRef));
          const oldByCode = new Map<string, any>(oldItems.map((o: any) => [String(o.itemCode), o]));
          const idRemap = new Map<string, string>();
          const linkedTasks = await tx.projectTask.findMany({ where: { projectId, boqItemId: { not: null } }, select: { id: true, boqItemId: true } });
          await tx.projectTask.updateMany({ where: { projectId }, data: { boqItemId: null } });
          // Capture grouped-task slices before the BOQ delete cascades
          // them away (pass4-08 M-6); restored onto remapped lines below.
          const linkedSlices = await tx.projectTaskBoqItem.findMany({
            where: { boqItemId: { in: oldItems.map((o: any) => o.id) } },
          }).catch(() => []);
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
            // Procurement + overrun links follow the line too (H8), so an
            // already-requisitioned line cannot be requisitioned again.
            await tx.purchaseRequisitionItem.updateMany({ where: { boqItemId: oldId }, data: { boqItemId: newId } });
            await tx.projectOverrunIssue.updateMany({ where: { projectId, boqItemId: oldId }, data: { boqItemId: newId } });
          }
          for (const t of linkedTasks) {
            const newId = idRemap.get(t.boqItemId);
            if (newId) await tx.projectTask.update({ where: { id: t.id }, data: { boqItemId: newId } });
          }
          for (const s of linkedSlices) {
            const newId = idRemap.get(s.boqItemId);
            if (!newId) continue; // unmapped slices blocked the lock above
            const { id: _sliceId, createdAt: _c, updatedAt: _u, ...sliceData } = s;
            await tx.projectTaskBoqItem.create({ data: { ...sliceData, boqItemId: newId } }).catch(() => null);
          }
          // Daily posts carry boqQuantities JSON with old line ids:
          // remap so a later edit/delete rollback finds the live line.
          {
            const dailyRows = await tx.projectDailyProgress.findMany({
              where: { projectId, boqQuantities: { not: null } },
              select: { id: true, boqQuantities: true },
            }).catch(() => []);
            for (const row of dailyRows) {
              if (!Array.isArray(row.boqQuantities)) continue;
              let changed = false;
              const next = row.boqQuantities.map((q: any) => {
                const mapped = q?.boqItemId ? idRemap.get(String(q.boqItemId)) : null;
                if (mapped) { changed = true; return { ...q, boqItemId: mapped }; }
                return q;
              });
              if (changed) await tx.projectDailyProgress.update({ where: { id: row.id }, data: { boqQuantities: next } });
            }
          }
          const approvedHeads = await tx.projectBudgetHead.count({ where: { projectId, status: "approved" } });
          const updatedProject = await tx.project.update({
            where: { id: projectId },
            data: {
              contractValue: num(revision.totalSale),
              ...(num(project.retentionPercent) > 0
                ? { retentionAmount: round2((num(revision.totalSale) * num(project.retentionPercent)) / 100) }
                : {}),
              // Budget policy (fix2-A): lock sets the CONTRACT; it does
              // not silently overwrite an existing budget with revision
              // cost. Budget is only seeded when none exists yet and no
              // budget heads are approved. The stage event logs both.
              ...(approvedHeads === 0 && !(num(freshProject?.totalBudget) > 0)
                ? { totalBudget: num(revision.totalCost) > 0 ? num(revision.totalCost) : num(revision.totalSale) }
                : {}),
              boqStatus: "approved",
              revision: revision.revisionNo + 1,
              stage: nextStage,
            },
          });
          await stageEvent(tx, projectId, nextStage, action, actor,
            `R${revision.revisionNo} client approved — contract BOQ locked at PKR ${num(revision.totalSale).toLocaleString()}; budget PKR ${num(freshProject?.totalBudget).toLocaleString()} -> PKR ${num(updatedProject.totalBudget).toLocaleString()}${num(freshProject?.totalBudget) > 0 ? " (existing budget kept, not overwritten by revision cost)" : " (seeded from revision cost, no budget existed)"}`);
          return { revision: locked, project: updatedProject };
        }).catch((e: any) => {
          if (typeof e?.status === "number") return { __error: err(e.message, e.status) };
          throw e;
        });
        if ((result as any)?.__error) return (result as any).__error;
        return NextResponse.json(result);
      }

      // -----------------------------------------------------------------
      case "set_drawings_required": {
        // Waiving/declaring a client requirement is manage/PM only —
        // the engineer who owes the drawings cannot switch it off.
        if (!manageOrPM) return permissionDenied(actor, "projects.manage' (or be the project manager");
        if (!["inquiry", "boq", "drawings"].includes(String(project.stage))) {
          return err(`Drawings requirement cannot be changed at stage '${project.stage}' (pre-award only).`, 409);
        }
        const required = payload.drawingsRequired === true;
        const awarded = !!(project.clientPoNumber || project.workOrderRef);
        let requiredTypes: string[] = [];
        try { requiredTypes = JSON.parse(String(project.requiredDrawingTypes || "[]")); } catch { requiredTypes = []; }
        if (payload.requiredDrawingTypes !== undefined) {
          if (!Array.isArray(payload.requiredDrawingTypes)) return err("requiredDrawingTypes must be an array.", 400);
          requiredTypes = [...new Set<string>(payload.requiredDrawingTypes.map((t: any) => String(str(t)).toLowerCase()))];
          const invalid = requiredTypes.filter((t) => !(SHOP_DRAWING_TYPES as readonly string[]).includes(t));
          if (invalid.length) return err(`Invalid required drawing type(s): ${invalid.join(", ")}. Use: ${SHOP_DRAWING_TYPES.join(", ")}.`, 400);
        }
        if (required && !requiredTypes.length) {
          return err("Pick which drawing types this project needs (layout, piping, ducting, drain, electrical) — 'drawings required' with no types cannot be checked at award.", 400, { code: "DRAWING_TYPES_REQUIRED" });
        }
        if (!required && project.drawingsRequired) {
          const contract = await db.projectBoqRevision.findFirst({ where: { projectId, status: "contract" }, select: { id: true } });
          if (contract && !str(payload.reason)) {
            return err("Turning drawings off after the contract BOQ is locked needs a reason (recorded in the stage history).", 400);
          }
        }
        let stage = project.stage || "inquiry";
        if (required && ["boq", "assigned"].includes(stage)) stage = "drawings";
        if (!required && stage === "drawings") stage = awarded ? "assigned" : "boq";
        const updated = await setStage(
          project, stage, action, actor,
          { drawingsRequired: required, requiredDrawingTypes: required ? JSON.stringify(requiredTypes) : null },
          required
            ? `Drawings required: ${requiredTypes.join(", ")}`
            : `Drawings not required${str(payload.reason) ? ` — ${str(payload.reason)}` : ""}`
        );
        return NextResponse.json(updated);
      }

      case "award_project": {
        // Accounts record advance at award (PDF stage 5); manage also may.
        if (!has("projects.manage") && !has("projects.hisaab")) return permissionDenied(actor, "projects.manage' or 'projects.hisaab (accounts advance)");
        // Award is a one-way pre-award transition (H10): re-awarding a
        // project in execution/audit must not regress its stage or
        // rewrite advance/retention after billing has started.
        if (!["inquiry", "boq", "drawings"].includes(String(project.stage))) {
          return err(
            `Project cannot be awarded at stage '${project.stage}'. Award only happens before execution; contract/retention/advance changes after that go through change orders and accounts.`,
            409
          );
        }
        if (num(project.invoicedAmount) > 0) {
          return err("Project already has invoices; it cannot be re-awarded.", 409);
        }
        const contract = await db.projectBoqRevision.findFirst({ where: { projectId, status: "contract" } });
        if (!contract) return err("Award needs a client-approved contract BOQ revision first.", 400);
        if (!(num(contract.totalSale) > 0) || !(num(project.contractValue) > 0)) {
          return err("Contract value is zero — a zero-value contract cannot be awarded or billed. Lock a priced contract BOQ first.", 400);
        }
        // Drawings gate (slice03 P0-3): every required shop type needs a
        // sheet whose LATEST revision is client-approved; any shop sheet
        // with a newer non-client-approved latest revision blocks. Design
        // (client/consultant) drawings and 'other' never satisfy a type.
        {
          const drawings = (await prisma.projectDocument.findMany({ where: { projectId, kind: "drawing" } }))
            .filter((d: any) => isShopDrawing(d) && d.status !== "withdrawn");
          let requiredTypes: string[] = [];
          try { requiredTypes = JSON.parse(String(project.requiredDrawingTypes || "[]")); } catch { requiredTypes = []; }
          const latestBySheet = new Map<string, any>();
          for (const d of drawings) {
            const key = drawingSheetKey(d);
            const cur = latestBySheet.get(key);
            if (!cur || (Number(d.revisionNo) || 0) > (Number(cur.revisionNo) || 0)) latestBySheet.set(key, d);
          }
          const unapprovedSheets = [...latestBySheet.values()]
            .filter((d: any) => !isClientApprovedDrawing(d))
            .map((d: any) => `${d.drawingType} ${d.drawingNo || d.title} R${Number(d.revisionNo) || 0}${d.status === "client_rejected" ? " (client rejected)" : ""}`);
          const missingTypes = requiredTypes.filter(
            (t) => ![...latestBySheet.values()].some((d: any) => String(d.drawingType) === t && isClientApprovedDrawing(d))
          );
          if (project.drawingsRequired && !requiredTypes.length && !drawings.length) {
            return err("Drawings are required for this project but none are uploaded. Upload drawings, get them approved and client-approved before award.", 400, { code: "DRAWINGS_GATE" });
          }
          if (missingTypes.length || unapprovedSheets.length) {
            return err(
              `Award blocked by drawings: ${[
                missingTypes.length ? `missing client-approved type(s): ${missingTypes.join(", ")}` : "",
                unapprovedSheets.length ? `latest revision not client-approved: ${unapprovedSheets.join(", ")}` : "",
              ].filter(Boolean).join("; ")}. Approve + record client approval first (or withdraw a stray drawing).`,
              400,
              { code: "DRAWINGS_GATE", missingTypes, unapproved: unapprovedSheets }
            );
          }
        }
        const clientPoNumber = str(payload.clientPoNumber) || project.clientPoNumber || null;
        const workOrderRef = str(payload.workOrderRef) || project.workOrderRef || null;
        if (!clientPoNumber && !workOrderRef) return err("Client PO number or work order reference is required to award.", 400);
        // PO document gate (PDF stage 5 + document register): the award
        // record is the client PO / work order itself, not just a typed
        // reference. A 'po' document with the actual file must be on the
        // register first (Documents tab > Client PO / Work Order).
        {
          const poDoc = await prisma.projectDocument.findFirst({
            where: { projectId, kind: "po", url: { not: null } },
            select: { id: true, url: true },
          });
          if (!poDoc || !String(poDoc.url || "").trim()) {
            return err(
              "Award blocked: upload the client PO / work order document first (Documents tab > Client PO / Work Order, with the file attached), then record the award.",
              400,
              { code: "PO_DOCUMENT_REQUIRED" }
            );
          }
        }
        // PM assignment is part of award (PDF stage 5: assign PM, stage
        // Assigned) — a project must not sit in 'assigned' with nobody
        // accountable. Accept managerId/pmId in the award payload or a
        // PM assigned beforehand via assign_roles.
        const awardManagerId =
          str(payload.managerId) || str(payload.pmId) || project.managerId || null;
        if (!awardManagerId) {
          return err(
            "Award blocked: assign the Project Manager first (Project Roles below, or pick the PM in the award form). Stage 'Assigned' means a named PM owns the project.",
            400,
            { code: "PM_REQUIRED" }
          );
        }
        {
          const pm = await prisma.employee.findUnique({
            where: { id: awardManagerId },
            select: { id: true, active: true, status: true },
          });
          if (!pm) return err("Project Manager employee not found.", 404);
          if (pm.active === false || ["terminated", "inactive"].includes(String(pm.status || "").toLowerCase())) {
            return err("The selected Project Manager is not an active employee.", 400);
          }
          if (project.supervisorId && project.supervisorId === awardManagerId) {
            return err("Segregation of duties: the site supervisor cannot also be the Project Manager on the same project.", 400);
          }
        }
        if (
          payload.advanceMethod !== undefined &&
          payload.advanceMethod !== null &&
          payload.advanceMethod !== "" &&
          !["cash", "bank", "bank_transfer", "cheque", "check", "online", "wallet", "raast", "jazzcash", "easypaisa"].includes(
            String(payload.advanceMethod).toLowerCase().trim()
          )
        ) {
          return err("advanceMethod must be cash, bank, cheque, online or wallet.", 400);
        }
        if (payload.advanceAmount !== undefined && !isSaneAmount(payload.advanceAmount)) return err("advanceAmount must be >= 0 within the single-amount ceiling.", 400);
        const advanceAmount = payload.advanceAmount !== undefined ? round2(num(payload.advanceAmount)) : round2(num(project.advanceAmount));
        if (advanceAmount > num(project.contractValue) + 0.01) {
          return err("Advance cannot exceed contract value.", 400);
        }
        if (payload.retentionPercent !== undefined && !isPct(payload.retentionPercent)) return err("retentionPercent must be between 0 and 100.", 400);
        if (payload.retentionAmount !== undefined && !isSaneAmount(payload.retentionAmount)) return err("retentionAmount must be >= 0 within the single-amount ceiling.", 400);
        if (payload.retentionAmount !== undefined && num(payload.retentionAmount) > num(project.contractValue) + 0.01) {
          return err("Retention amount cannot exceed contract value.", 400);
        }
        const advanceReceivedAt = parsePktDate(payload.advanceReceivedAt);
        if (payload.advanceReceivedAt && !advanceReceivedAt) return err("advanceReceivedAt must be a valid date.", 400);
        if (advanceReceivedAt && isFuturePkt(advanceReceivedAt)) return err("advanceReceivedAt cannot be in the future.", 400);
        const defectPeriodEnd = parsePktDate(payload.defectPeriodEnd);
        if (payload.defectPeriodEnd && !defectPeriodEnd) return err("defectPeriodEnd must be a valid date.", 400);
        const warrantyUntil = parsePktDate(payload.warrantyUntil);
        if (payload.warrantyUntil && !warrantyUntil) return err("warrantyUntil must be a valid date.", 400);
        const data: any = {
          clientPoNumber,
          workOrderRef,
          managerId: awardManagerId,
          status: "active",
          advanceAmount,
          ...(advanceReceivedAt ? { advanceReceivedAt } : advanceAmount > 0 && !project.advanceReceivedAt ? { advanceReceivedAt: new Date() } : {}),
          ...retentionWrite(num(project.contractValue), {
            ...(payload.retentionPercent !== undefined ? { retentionPercent: payload.retentionPercent } : {}),
            ...(payload.retentionAmount !== undefined ? { retentionAmount: payload.retentionAmount } : {}),
          }),
          ...(defectPeriodEnd ? { defectPeriodEnd } : {}),
          ...(warrantyUntil ? { warrantyUntil } : {}),
        };
        // Advance GL (H7): Dr cash/bank / Cr customer advances (party =
        // customer) + sub-ledger, atomically with the award, so
        // applyAdvancesToInvoice can actually adjust it. Idempotent per
        // project: a second award attempt is already blocked above, and
        // an existing advance journal is never posted twice.
        const updated = await db.$transaction(async (tx: any) => {
          await advisoryLock(tx, `project_bill:${projectId}`);
          const fresh = await tx.project.findUnique({ where: { id: projectId } });
          if (!["inquiry", "boq", "drawings"].includes(String(fresh.stage)) || num(fresh.invoicedAmount) > 0) {
            throw Object.assign(new Error(`Project cannot be awarded at stage '${fresh.stage}'.`), { status: 409 });
          }
          if (advanceAmount > 0) {
            const idempotencyKey = `project_advance:${projectId}`;
            const existing = await tx.journalEntry.findUnique({ where: { idempotencyKey }, select: { id: true } });
            if (!existing) {
              if (!fresh.customerId) throw new Error("Project advance needs a linked customer for the advance liability and sub-ledger.");
              const receivingAccount = await CustomerReceiptService.receivingAccount(tx, {
                mode: CustomerReceiptService.modeFromPaymentMethod(str(payload.advanceMethod) || "cash"),
              });
              await CustomerReceiptService.recordAdvance(tx, {
                customerId: fresh.customerId,
                amount: advanceAmount,
                receivingAccount,
                memo: `Project advance received — ${fresh.projectNumber} (${fresh.name})`,
                postedBy: actor.name,
                postedByRole: actor.role,
                refId: projectId,
                documentNumber: `ADV-${fresh.projectNumber}`,
                date: advanceReceivedAt || undefined,
                idempotencyKey,
              });
            } else if (Math.abs(round2(num(fresh.advanceAmount)) - advanceAmount) > 0.01 && num(fresh.advanceAmount) > 0) {
              throw Object.assign(
                new Error("A different project advance is already posted to the GL. Correct it through accounts (receipt/voucher), not by re-awarding."),
                { status: 409 }
              );
            }
          }
          // Keep the team list in sync with the PM named at award:
          // single 'pm' holder, same rule as assign_roles/assign_pm.
          await tx.projectTeamMember.updateMany({
            where: { projectId, projectRole: "pm", employeeId: { not: awardManagerId } },
            data: { projectRole: "member" },
          });
          await tx.projectTeamMember.upsert({
            where: { projectId_employeeId: { projectId, employeeId: awardManagerId } },
            create: { projectId, employeeId: awardManagerId, projectRole: "pm" },
            update: { projectRole: "pm" },
          });
          const p = await tx.project.update({ where: { id: projectId }, data: { ...data, stage: "assigned" } });
          await stageEvent(
            tx, projectId, "assigned", action, actor,
            `Awarded (${clientPoNumber || workOrderRef}) — PM assigned${advanceAmount > 0 ? `, advance PKR ${advanceAmount.toLocaleString()} received (ADV-${fresh.projectNumber})` : ", no advance"}`
          );
          return {
            ...p,
            advanceReceiptNumber: advanceAmount > 0 ? `ADV-${fresh.projectNumber}` : null,
          };
        }).catch((e: any) => {
          if (typeof e?.status === "number") return { __error: err(e.message, e.status) };
          throw e;
        });
        if ((updated as any)?.__error) return (updated as any).__error;
        // Budget may already be approved: award can be the last piece.
        const started = await maybeStartExecution(db, projectId, actor.name, action).catch(() => null);
        return NextResponse.json(started ? { ...updated, stage: "in_execution", executionStarted: true } : updated);
      }

      case "assign_roles": {
        // Cross-seat block (QA 2026-12-25 P2-1): seated PM/AM (or the
        // PM/AM role holding assign_team by default) cannot replace the
        // PM or AM seat. Only projects.manage/admin appoints those seats.
        if ((payload.managerId !== undefined || payload.assistantManagerId !== undefined) &&
            !has("projects.manage") &&
            (isPM(ctx, project) || isAM(ctx, project) ||
              ["project_manager", "assistant_manager"].includes((actor.role || "").toLowerCase()))) {
          return err("PM/Assistant Manager seats are appointed by a manager — a seated PM/AM cannot replace the PM or Assistant Manager seat.", 403, { code: "SEAT_REPLACE_DENIED" });
        }
        // Own-scope sibling (fix3-A P1): bare assign_team/manage does
        // not let an outsider manager re-seat another project's team
        // through assign_roles either. Seated PM/AM site assignment and
        // the inquiry handoff door are preserved.
        if (!isPM(ctx, project) && !isAM(ctx, project) && !(await actorOwnsThisProject())) {
          return err("This project is not one of yours (not your inquiry or assigned team), so it is hidden in own-only visibility.", 403, { code: "VISIBILITY_OWN_ONLY" });
        }
        const amAssigningSite = isAM(ctx, project) && payload.managerId === undefined && payload.assistantManagerId === undefined;
        // PM assigns supervisor/engineer (stage 6 text); AM assigns site
        // roles; neither may touch PM/AM seats through this door.
        const pmAssigningSite = isPM(ctx, project) && payload.managerId === undefined && payload.assistantManagerId === undefined;
        if (!has("projects.assign_team") && !has("projects.manage") && !amAssigningSite && !pmAssigningSite) return permissionDenied(actor, "projects.assign_team");
        // Module 04: the AM allocates the team as a DRAFT that the PM
        // approves (save_team_allocation -> approve_team_allocation).
        // Direct supervisor/engineer changes by the AM would bypass that
        // approval, so they are refused here; geofence-only saves pass.
        if (amAssigningSite && !pmAssigningSite && !has("projects.manage") &&
            (payload.supervisorId !== undefined || payload.engineerId !== undefined) &&
            (str(payload.supervisorId) !== str(project.supervisorId) || str(payload.engineerId) !== str(project.engineerId))) {
          return err("Assistant Manager team changes go through Team & PM tab > Team allocation draft, then PM approval. Direct supervisor/draftsman changes are not applied.", 403, { code: "TEAM_ALLOCATION_REQUIRED" });
        }
        if (["billed", "closed", "warranty"].includes(String(project.stage))) {
          return err(`Project roles cannot be changed at stage '${project.stage}'.`, 409);
        }
        const data: any = {};
        const roleMap: Array<[string, string, string]> = [
          ["managerId", "managerId", "pm"],
          ["assistantManagerId", "assistantManagerId", "assistant_manager"],
          ["supervisorId", "supervisorId", "supervisor"],
          ["engineerId", "engineerId", "engineer"],
        ];
        for (const [field] of roleMap) {
          if (payload[field] !== undefined) {
            const empId = str(payload[field]) || null;
            if (empId) {
              const emp = await prisma.employee.findUnique({ where: { id: empId }, select: { id: true, active: true, status: true } });
              if (!emp) return err(`Employee not found for ${field}.`, 404);
              if (emp.active === false || ["terminated", "inactive"].includes(String(emp.status || "").toLowerCase())) {
                return err(`The selected employee for ${field} is not an active employee.`, 400);
              }
            }
            data[field] = empId;
          }
        }
        if (payload.geofenceZoneId !== undefined) {
          const zoneId = str(payload.geofenceZoneId) || null;
          if (zoneId) {
            const zone = await prisma.geofenceZone.findUnique({ where: { id: zoneId }, select: { id: true, isActive: true } });
            if (!zone) return err("Site geofence zone not found.", 404);
            if (!zone.isActive) return err("Site geofence zone is inactive.", 400);
          }
          data.geofenceZoneId = zoneId;
        }
        if (!Object.keys(data).length) return err("Provide managerId, assistantManagerId, supervisorId, engineerId and/or geofenceZoneId.", 400);
        // Once awarded, the PM (and the one supervisor) can be replaced
        // but never cleared — 'assigned'/execution with no PM breaks
        // every PM approval gate downstream.
        if (!["inquiry", "boq", "drawings"].includes(String(project.stage))) {
          if (data.managerId === null && project.managerId) {
            return err("The Project Manager cannot be cleared after award. Assign a different PM instead.", 400, { code: "PM_REQUIRED" });
          }
          if (data.supervisorId === null && project.supervisorId) {
            return err("The site supervisor cannot be cleared after award. Assign a different supervisor instead.", 400);
          }
        }
        {
          const effective = {
            managerId: data.managerId !== undefined ? data.managerId : project.managerId,
            supervisorId: data.supervisorId !== undefined ? data.supervisorId : project.supervisorId,
          };
          if (effective.managerId && effective.supervisorId && effective.managerId === effective.supervisorId) {
            return err("Segregation of duties: one employee cannot be both Project Manager and site supervisor on the same project.", 400);
          }
        }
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
        const started = await maybeStartExecution(db, projectId, actor.name, action).catch(() => null);
        const readiness = await executionReadiness(db, started || updated).catch(() => null);
        return NextResponse.json({ ...updated, ...(started ? { stage: "in_execution", executionStarted: true } : {}), missingForExecution: readiness?.missing ?? [] });
      }

      // -----------------------------------------------------------------
      case "save_budget":
      case "submit_budget":
      case "approve_budget":
      case "reject_budget": {
        // Budget is allocated WITHIN the contract BOQ (stage 6): no
        // contract revision, no budget — an approved budget cannot
        // predate the BOQ it must fit inside (slice05 P0-5).
        const contractRev = await db.projectBoqRevision.findFirst({
          where: { projectId, status: "contract" }, select: { id: true, totalSale: true },
        });
        if (!contractRev) {
          return err("Budget needs a client-approved contract BOQ revision first (BOQ Revisions tab) — budget heads are allocated within the contract BOQ.", 400, { code: "CONTRACT_REQUIRED" });
        }
        if (["work_completed", "audit", "billed", "closed", "warranty"].includes(String(project.stage))) {
          return err(`Budget cannot be changed at stage '${project.stage}'.`, 409);
        }
        const contractValue = num(project.contractValue) || num(contractRev.totalSale);

        if (action === "save_budget") {
          if (!managePmAm) return permissionDenied(actor, "projects.manage' (or be the project manager");
          const headsIn: any[] = Array.isArray(payload.heads) ? payload.heads : [];
          if (!headsIn.length) return err("heads array [{head, amount}] is required.", 400);
          const heads = headsIn.map((h) => ({ head: str(h?.head), amount: round2(num(h?.amount)) }));
          if (new Set(heads.map((h) => h.head)).size !== heads.length) {
            return err("Duplicate budget heads are not allowed — combine each head into one row.", 400);
          }
          for (const h of headsIn) if (!isSaneAmount(h?.amount)) return err("Budget amounts must be numbers >= 0 within the single-amount ceiling.", 400);
          for (const h of heads) {
            if (!(BUDGET_HEADS as readonly string[]).includes(h.head)) {
              return err(`Invalid budget head '${h.head}'. Use: ${BUDGET_HEADS.join(", ")}.`, 400);
            }
          }
          if (project.budgetStatus === "approved" && !payload.reopenBudget) {
            return err("Budget is approved. Saving would silently reset it to draft — pass reopenBudget=true to explicitly reopen it for revision.", 409, { code: "BUDGET_APPROVED" });
          }
          if (project.budgetStatus === "approved" && project.stage === "in_execution" && !str(payload.reopenReason)) {
            return err("Reopening an approved budget during execution needs a reason — execution continues without an approved budget until re-approved.", 400);
          }
          if (project.budgetStatus === "waiting_approval" && project.budgetSubmittedBy && project.budgetSubmittedBy !== actor.name && !has("projects.manage")) {
            return err(`Budget is waiting for PM approval (submitted by ${project.budgetSubmittedBy}) — only the submitter or a manager can change it now, or the PM rejects it back with a reason.`, 409);
          }
          const total = round2(heads.reduce((s, h) => s + h.amount, 0));
          let issue: any = null;
          if (contractValue > 0 && total > contractValue + 0.01) {
            const settings = await readTrackSettings();
            if (settings.mode === "block") {
              const approved = await db.projectOverrunIssue.findFirst({
                where: { projectId, status: "approved", boqItemId: null, head: null, actualAmount: { gte: total } },
              });
              if (!approved) return err(`Blocked: budget PKR ${total.toLocaleString()} exceeds contract value PKR ${contractValue.toLocaleString()}. Get an overrun issue approved for at least this amount first.`, 409, { code: "OVERRUN", mode: settings.mode });
            } else if (!payload.acknowledgeOverrun) {
              return err(`Budget PKR ${total.toLocaleString()} exceeds contract value PKR ${contractValue.toLocaleString()}. If you go ahead, the extra must be approved before the budget can be approved.`, 409, { code: "OVERRUN_WARNING", requiresAcknowledgement: true });
            } else {
              issue = await db.projectOverrunIssue.create({
                data: { projectId, title: "Budget exceeds contract value", reason: str(payload.overrunReason) || `Budget PKR ${total.toLocaleString()} vs contract PKR ${contractValue.toLocaleString()}.`, quotedAmount: contractValue, actualAmount: total, status: "open", requestedBy: actor.name },
              });
            }
          }
          const previousApprovedTotal = project.budgetStatus === "approved"
            ? round2((await db.projectBudgetHead.findMany({ where: { projectId } })).reduce((a: number, h: any) => a + num(h.amount), 0))
            : null;
          const saved = await db.$transaction(async (tx: any) => {
            await advisoryLock(tx, `project_budget:${projectId}`);
            await tx.projectBudgetHead.updateMany({
              where: { projectId, head: { notIn: heads.map((h) => h.head) } },
              data: { amount: 0, status: "draft" },
            });
            const rows = [];
            for (const h of heads) {
              rows.push(await tx.projectBudgetHead.upsert({
                where: { projectId_head: { projectId, head: h.head } },
                create: { projectId, head: h.head, amount: h.amount, status: "draft" },
                update: { amount: h.amount, status: "draft" },
              }));
            }
            await tx.project.update({ where: { id: projectId }, data: { budgetStatus: payload.submit ? "waiting_approval" : "draft", budgetSubmittedBy: payload.submit ? actor.name : null } as any });
            await stageEvent(tx, projectId, project.stage || "inquiry", action, actor,
              `Budget ${previousApprovedTotal !== null ? `reopened (was approved PKR ${previousApprovedTotal.toLocaleString()}${str(payload.reopenReason) ? ` — ${str(payload.reopenReason)}` : ""}) and ` : ""}saved PKR ${total.toLocaleString()} (${heads.map((h) => `${h.head} ${h.amount.toLocaleString()}`).join(", ")})${payload.submit ? ` — submitted for PM approval${project.managerId ? "" : " (no PM assigned yet — manager queue)"}` : ""}`);
            return rows;
          });
          return NextResponse.json({
            budgetHeads: saved, total, overrunIssue: issue,
            ...(previousApprovedTotal !== null && project.stage === "in_execution"
              ? { warning: "Execution continues without an approved budget until this budget is re-approved." }
              : {}),
          });
        }

        if (action === "submit_budget") {
          if (!managePmAm) return permissionDenied(actor, "projects.manage' (or be the project manager");
          if (!["none", "draft"].includes(project.budgetStatus || "none")) {
            return err(`Budget cannot be submitted from status '${project.budgetStatus}'.`, 400);
          }
          const heads = await db.projectBudgetHead.findMany({ where: { projectId } });
          const total = round2(heads.reduce((a: number, h: any) => a + num(h.amount), 0));
          if (!heads.length || total <= 0) return err("Save budget heads with a positive total before submitting.", 400);
          const claimed = await db.project.updateMany({
            where: { id: projectId, budgetStatus: project.budgetStatus || "none" },
            data: { budgetStatus: "waiting_approval", budgetSubmittedBy: actor.name } as any,
          });
          if (claimed.count !== 1) return err("Budget changed underneath you — refresh and retry.", 409);
          await logEvent(project, action, actor, `Budget submitted for PM approval PKR ${total.toLocaleString()}${project.managerId ? "" : " (no PM assigned yet — manager queue)"}`);
          const updated = await db.project.findUnique({ where: { id: projectId } });
          return NextResponse.json(updated);
        }

        if (action === "reject_budget") {
          // Module 04: AM allocates, assigned PM approves/rejects.
          // projects.boq_approve (Manager) remains the override queue when
          // there is no PM or the PM submitted the budget themselves.
          if (!isPM(ctx, project) && !has("projects.boq_approve") && !has("projects.budget_approve")) return permissionDenied(actor, "projects.budget_approve' (or be the assigned Project Manager");
          if (project.budgetStatus !== "waiting_approval") {
            return err(`Budget can only be rejected while waiting for approval (current: '${project.budgetStatus}').`, 400);
          }
          const reason = str(payload.reason) || str(payload.notes);
          if (!reason) return err("A rejection reason is required so the allocator knows what to fix.", 400);
          const claimed = await db.project.updateMany({
            where: { id: projectId, budgetStatus: "waiting_approval" },
            data: { budgetStatus: "draft", budgetSubmittedBy: null } as any,
          });
          if (claimed.count !== 1) return err("Budget changed underneath you — refresh and retry.", 409);
          await logEvent(project, action, actor, `Budget rejected by ${isPM(ctx, project) ? "PM" : "Manager"}: ${reason}`);
          const updated = await db.project.findUnique({ where: { id: projectId } });
          return NextResponse.json(updated);
        }

        // approve_budget — assigned PM approves the AM's budget;
        // boq_approve holders (Manager) are the override (module 04).
        if (!isPM(ctx, project) && !has("projects.boq_approve")) return permissionDenied(actor, "projects.boq_approve' (or be the assigned Project Manager");
        if (project.budgetStatus !== "waiting_approval") {
          return err(`Budget can only be approved after submission (current: '${project.budgetStatus}'). Submit it first.`, 400);
        }
        if (project.budgetSubmittedBy && project.budgetSubmittedBy === actor.name && actor.role !== "admin") {
          return err("Segregation of duties: the budget submitter cannot approve their own budget.", 403, { code: "SEGREGATION" });
        }
        const result = await db.$transaction(async (tx: any) => {
          await advisoryLock(tx, `project_budget:${projectId}`);
          const fresh = await tx.project.findUnique({ where: { id: projectId } });
          if (fresh.budgetStatus !== "waiting_approval") {
            throw Object.assign(new Error("Budget changed underneath you — refresh and retry."), { status: 409 });
          }
          const heads = await tx.projectBudgetHead.findMany({ where: { projectId } });
          const total = round2(heads.reduce((s: number, h: any) => s + num(h.amount), 0));
          if (!heads.length || total <= 0) {
            throw Object.assign(new Error("Budget approval needs saved budget heads with a positive total."), { status: 400 });
          }
          // Re-check against CURRENT contract (it may have shrunk via
          // revision/change order after the budget was saved).
          const currentContract = num(fresh.contractValue) || contractValue;
          if (currentContract > 0 && total > currentContract + 0.01) {
            const approved = await tx.projectOverrunIssue.findFirst({
              where: { projectId, status: "approved", boqItemId: null, head: null, actualAmount: { gte: total } },
            });
            if (!approved) {
              throw Object.assign(
                new Error(`Budget PKR ${total.toLocaleString()} exceeds current contract value PKR ${currentContract.toLocaleString()} — an approved overrun issue for at least this amount is required before approval.`),
                { status: 409, code: "OVERRUN" }
              );
            }
          }
          await tx.projectBudgetHead.updateMany({ where: { projectId }, data: { status: "approved" } });
          // One budget total: approved heads are the totalBudget basis.
          const p = await tx.project.update({
            where: { id: projectId },
            data: { budgetStatus: "approved", totalBudget: total },
          });
          await stageEvent(tx, projectId, p.stage || "boq", action, actor,
            `Budget approved by ${ctx.employeeId && fresh.managerId === ctx.employeeId ? "PM" : "Manager"} PKR ${total.toLocaleString()} (${heads.map((h: any) => `${h.head} ${num(h.amount).toLocaleString()}`).join(", ")})${fresh.budgetSubmittedBy ? ` — submitted by ${fresh.budgetSubmittedBy}` : ""}${fresh.budgetSubmittedBy === actor.name ? " — admin self-approval (submitter = approver)" : ""}`);
          const started = await maybeStartExecution(tx, projectId, actor.name, action);
          const finalProject = started || p;
          const readiness = await executionReadiness(tx, finalProject);
          return { project: finalProject, executionStarted: Boolean(started), missingForExecution: readiness.missing, total };
        }).catch((e: any) => {
          if (typeof e?.status === "number") return { __error: err(e.message, e.status, e.code ? { code: e.code } : {}) };
          throw e;
        });
        if ((result as any)?.__error) return (result as any).__error;
        return NextResponse.json(result);
      }

      // -----------------------------------------------------------------
      case "asset_request_decide": {
        // Site asset/tool request (module 15): PM/AM/manage approve or
        // reject; issue itself stays issue_asset custody below.
        if (!managePmAm) return permissionDenied(actor, "project PM/AM (asset request decision)");
        const requestId = str(payload.requestId || payload.assetRequestId);
        const decision = str(payload.decision);
        if (!requestId || !["approve", "reject"].includes(decision)) {
          return err("requestId and decision (approve|reject) are required.");
        }
        const note = str(payload.note || payload.decisionNote);
        if (decision === "reject" && !note) return err("A reason is required to reject an asset request.");
        const existing = await db.projectAssetRequest.findFirst({ where: { id: requestId, projectId } }).catch(() => null);
        if (!existing) return err("Asset request not found on this project.", 404);
        if (existing.status !== "requested") return err(`Asset request is already '${existing.status}'.`, 409);
        // Conditional claim (fix3-A, pass3-08 M-4 sibling): dual decide
        // cannot both win — only the still-'requested' row transitions.
        const claimed = await db.projectAssetRequest.updateMany({
          where: { id: requestId, projectId, status: "requested" },
          data: {
            status: decision === "approve" ? "approved" : "rejected",
            decidedBy: actor.name || actor.role, decidedAt: new Date(),
            decisionNote: note || null,
          },
        });
        if (claimed.count !== 1) return err("Asset request changed underneath you — refresh and retry.", 409);
        const updated = await db.projectAssetRequest.findFirst({ where: { id: requestId, projectId } });
        await logEvent(project, action, actor, `Asset request ${decision}d: ${existing.assetName} x${existing.quantity}${note ? ` — ${note}` : ""}`);
        return NextResponse.json({ assetRequest: updated });
      }

      case "issue_asset":
      case "acknowledge_asset":
      case "request_asset_return":
      case "return_asset": {
        // Custody chain (slice06, PDF stages 7/11): Store/Admin
        // (projects.asset_custody, legacy delivery_order alias, or
        // PM/AM/manage) issues and confirms take-back. The holder
        // acknowledges receipt and requests return — he can no longer
        // issue to himself and return to himself.
        const canCustody = has("projects.asset_custody") || has("projects.delivery_order") || managePmAm;
        const custodyStages = ["assigned", "drawings", "in_execution", "work_completed", "audit"];
        if (action === "issue_asset") {
          if (!canCustody) return permissionDenied(actor, "projects.asset_custody (Store/Admin custody, or be PM/AM)");
          if (!custodyStages.includes(project.stage)) {
            return err(`Assets are issued after award (stage: '${project.stage}'). Award and team assignment come first.`, 409, { code: "STAGE_GATE" });
          }
          const issuedToId = str(payload.issuedToId);
          if (!issuedToId) {
            return err("Select who the asset is issued to (issuedToId — the project supervisor or a team member). A typed name alone cannot hold custody.", 400, { code: "HOLDER_REQUIRED" });
          }
          const holder = await prisma.employee.findUnique({
            where: { id: issuedToId },
            select: { id: true, name: true, active: true, status: true },
          });
          if (!holder) return err("issuedToId employee not found.", 404);
          if (holder.active === false || ["terminated", "inactive"].includes(String(holder.status || "").toLowerCase())) {
            return err("The selected holder is not an active employee.", 400);
          }
          const roster = await projectRoster(project);
          if (!roster.some((r: any) => r.employeeId === issuedToId)) {
            return err(`Custody can only go to this project's supervisor/team/PM/AM (${roster.map((r: any) => r.name).join(", ") || "assign the team first"}).`, 400, { code: "HOLDER_NOT_ON_PROJECT" });
          }
          const registerAssetId = str(payload.assetId) || null;
          const qty = Math.max(1, Math.trunc(num(payload.qty)) || 1);
          const issuePhotos = Array.isArray(payload.photoUrls) ? payload.photoUrls.map(str).filter(Boolean).slice(0, 5) : [];
          let asset: any;
          try {
            asset = await db.$transaction(async (tx: any) => {
              // Dual-issue race (fix3-A, pass3-08 M-4 PROVEN 201/201):
              // serialise check-then-create per registered asset (or per
              // project+tool name for unregistered) under an advisory
              // xact lock, so the loser re-reads the open custody and
              // 409s instead of creating a second issued custody.
              await advisoryLock(tx, registerAssetId
                ? `asset_custody:${registerAssetId}`
                : `asset_custody_name:${projectId}:${str(payload.assetName).trim().toLowerCase()}`);
              let assetName = str(payload.assetName);
              let assetTag: string | null = null;
              let category: string | null = str(payload.category) || null;
              if (registerAssetId) {
                const reg = await tx.asset.findUnique({ where: { id: registerAssetId } });
                if (!reg) throw Object.assign(new Error("Registered asset not found."), { status: 404 });
                if (String(reg.status).toLowerCase() === "under repair") {
                  throw Object.assign(new Error(`Asset ${reg.tag} is Under Repair and cannot be issued.`), { status: 409 });
                }
                const openCustody = await tx.projectAssetCustody.findFirst({
                  where: { assetId: registerAssetId, status: { in: OPEN_CUSTODY_STATUSES } },
                  include: { project: { select: { projectNumber: true } } },
                });
                if (openCustody) {
                  throw Object.assign(new Error(`Asset ${reg.tag} is already on custody to ${openCustody.issuedToName || "another holder"} (${openCustody.project?.projectNumber || "another project"}). It must be returned first.`), { status: 409, code: "ASSET_ALREADY_ISSUED" });
                }
                const openAssignment = await tx.assetAssignment.findFirst({
                  where: { assetId: registerAssetId, returnedAt: null },
                });
                if (openAssignment && openAssignment.employeeId !== issuedToId) {
                  throw Object.assign(new Error(`Asset ${reg.tag} is assigned in the HR register to another employee. HR must take it back before project issue.`), { status: 409, code: "ASSET_ASSIGNED" });
                }
                assetName = reg.name;
                assetTag = reg.tag;
                category = reg.category;
                await tx.asset.update({
                  where: { id: reg.id },
                  data: { status: "Assigned", currentEmployeeId: issuedToId },
                });
                if (!openAssignment) {
                  await tx.assetAssignment.create({
                    data: { assetId: reg.id, employeeId: issuedToId, assignedBy: actor.name, conditionNotes: str(payload.conditionNotes) || null },
                  });
                }
              } else {
                if (!assetName) throw Object.assign(new Error("Pick a registered asset or name the unregistered tool/PPE (assetName)."), { status: 400 });
                const openRows = await tx.projectAssetCustody.findMany({
                  where: { projectId, status: { in: OPEN_CUSTODY_STATUSES } },
                  select: { assetName: true, issuedToName: true },
                });
                const clash = openRows.find((r: any) => String(r.assetName).trim().toLowerCase() === assetName.trim().toLowerCase());
                if (clash) {
                  throw Object.assign(new Error(`'${assetName}' is already on custody on this project (to ${clash.issuedToName || "site"}). Return it first, or register/name the second unit distinctly.`), { status: 409, code: "ASSET_ALREADY_ISSUED" });
                }
              }
              const created = await tx.projectAssetCustody.create({
                data: {
                  projectId, assetName, assetId: registerAssetId, assetTag, category, qty,
                  issuedToId, issuedToName: holder.name, issuedBy: actor.name,
                  conditionNotes: str(payload.conditionNotes) || null,
                  issuePhotoUrls: issuePhotos.length ? issuePhotos : undefined,
                  expectedReturnAt: payload.expectedReturnAt ? parsePktDate(payload.expectedReturnAt) : null,
                  status: "issued",
                },
              });
              await tx.projectDocument.create({
                data: {
                  projectId, kind: "asset_note",
                  title: `Asset issue note — ${assetTag || assetName} to ${holder.name} (${project.projectNumber})`,
                  url: issuePhotos[0] || null, status: "approved", uploadedBy: actor.name,
                  notes: str(payload.conditionNotes) || null, stage: project.stage,
                },
              }).catch(() => null);
              return created;
            });
          } catch (e: any) {
            if (typeof e?.status === "number") return err(e.message, e.status, e.code ? { code: e.code } : {});
            throw e;
          }
          await logEvent(project, action, actor, `Asset issued: ${asset.assetTag || asset.assetName} to ${holder.name}`);
          // Link back to the site asset request so the app stops
          // showing "approved" forever (linkage O-8c).
          const reqId = str(payload.assetRequestId || payload.requestId);
          if (reqId) {
            await db.projectAssetRequest.updateMany({
              where: { id: reqId, projectId, status: "approved" },
              data: { status: "issued" },
            }).catch(() => null);
          } else {
            const match = await db.projectAssetRequest.findFirst({
              where: { projectId, status: "approved", assetName: asset.assetName },
              orderBy: { createdAt: "asc" },
            }).catch(() => null);
            if (match) await db.projectAssetRequest.update({ where: { id: match.id }, data: { status: "issued" } }).catch(() => null);
          }
          return NextResponse.json(asset, { status: 201 });
        }

        const custodyId = str(payload.custodyId || payload.assetCustodyId || payload.id || (action === "return_asset" ? payload.assetId : ""));
        // Legacy callers sent the custody row id as assetId; new callers
        // send custodyId. Accept either when it matches a custody row.
        const lookupId = custodyId || str(payload.assetId);
        if (!lookupId) return err("custodyId is required.", 400);
        const custody = await db.projectAssetCustody.findFirst({ where: { id: lookupId, projectId } });
        if (!custody) return err("Asset custody record not found.", 404);
        const isHolder = !!ctx.employeeId && custody.issuedToId === ctx.employeeId;

        if (action === "acknowledge_asset") {
          if (!isHolder) return err("Only the employee the asset was issued to can accept custody.", 403, { code: "HOLDER_ONLY" });
          const claim = await db.projectAssetCustody.updateMany({
            where: { id: custody.id, projectId, status: "issued" },
            data: { status: "acknowledged", acknowledgedAt: new Date() },
          });
          if (claim.count !== 1) return err(`Custody cannot be accepted from status '${custody.status}'.`, 409);
          const updated = await db.projectAssetCustody.findFirst({ where: { id: custody.id } });
          await logEvent(project, action, actor, `Custody accepted: ${custody.assetTag || custody.assetName}`);
          return NextResponse.json({ ...updated, message: "Custody accepted." });
        }

        if (action === "request_asset_return") {
          if (!isHolder && !isSupervisor(ctx, project) && !canCustody) {
            return err("Only the holder (or supervisor) can request this asset's return.", 403, { code: "HOLDER_ONLY" });
          }
          const note = str(payload.conditionNotes) || str(payload.note);
          if (!note) return err("A condition note is required when returning an asset.", 400);
          const photos = Array.isArray(payload.photoUrls) ? payload.photoUrls.map(str).filter(Boolean).slice(0, 5)
            : str(payload.photoUrl) ? [str(payload.photoUrl)] : [];
          const claim = await db.projectAssetCustody.updateMany({
            where: { id: custody.id, projectId, status: { in: ["issued", "acknowledged"] } },
            data: {
              status: "return_requested", returnRequestedAt: new Date(),
              conditionNotes: custody.conditionNotes ? `${custody.conditionNotes} | Return: ${note}` : `Return: ${note}`,
              returnPhotoUrls: photos.length ? photos : undefined,
            },
          });
          if (claim.count !== 1) return err(`Return cannot be requested from status '${custody.status}'.`, 409);
          const updated = await db.projectAssetCustody.findFirst({ where: { id: custody.id } });
          await logEvent(project, action, actor, `Asset return requested: ${custody.assetTag || custody.assetName} — ${note}`);
          return NextResponse.json({ ...updated, message: "Return requested — Store/Admin will confirm take-back." });
        }

        // return_asset: Store/Admin confirms physical take-back.
        if (!canCustody) return permissionDenied(actor, "projects.asset_custody (Store/Admin confirms take-back, or be PM/AM)");
        if (isHolder && !has("projects.manage") && actor.role !== "admin") {
          return err("Segregation of duties: the holder cannot confirm their own asset return. Store/Admin (or PM/AM) must take it back.", 403, { code: "SEGREGATION" });
        }
        if (![...custodyStages, "billed"].includes(project.stage) && project.stage !== "warranty") {
          return err(`Asset return cannot be recorded at stage '${project.stage}'.`, 409, { code: "STAGE_GATE" });
        }
        const verdict = ["ok", "damaged", "lost"].includes(str(payload.returnCondition)) ? str(payload.returnCondition) : "ok";
        const returnNote = str(payload.conditionNotes) || str(payload.note);
        if ((verdict !== "ok" || custody.status === "return_requested") && !returnNote && !String(custody.conditionNotes || "").includes("Return:")) {
          return err("A condition note is required to confirm this return.", 400);
        }
        const returnPhotos = Array.isArray(payload.photoUrls) ? payload.photoUrls.map(str).filter(Boolean).slice(0, 5)
          : str(payload.photoUrl) ? [str(payload.photoUrl)] : [];
        let updated: any;
        try {
          updated = await db.$transaction(async (tx: any) => {
            const claim = await tx.projectAssetCustody.updateMany({
              where: { id: custody.id, projectId, status: { in: OPEN_CUSTODY_STATUSES } },
              data: {
                status: verdict === "lost" ? "lost" : verdict === "damaged" ? "damaged" : "returned",
                returnedAt: new Date(), returnedBy: actor.name, returnCondition: verdict,
                conditionNotes: returnNote
                  ? (custody.conditionNotes ? `${custody.conditionNotes} | Take-back (${verdict}): ${returnNote}` : `Take-back (${verdict}): ${returnNote}`)
                  : custody.conditionNotes,
                returnPhotoUrls: returnPhotos.length ? returnPhotos : undefined,
              },
            });
            if (claim.count !== 1) throw Object.assign(new Error("Asset already returned / state changed. Refresh and retry."), { status: 409 });
            if (custody.assetId) {
              await tx.assetAssignment.updateMany({
                where: { assetId: custody.assetId, employeeId: custody.issuedToId, returnedAt: null },
                data: { returnedAt: new Date(), conditionNotes: returnNote || `Returned (${verdict}) via project ${project.projectNumber}` },
              });
              await tx.asset.update({
                where: { id: custody.assetId },
                data: verdict === "lost"
                  ? { status: "Assigned" }
                  : { status: verdict === "damaged" ? "Under Repair" : "In Storage", currentEmployeeId: null },
              }).catch(() => null);
            }
            await tx.projectDocument.create({
              data: {
                projectId, kind: "asset_note",
                title: `Asset return note — ${custody.assetTag || custody.assetName} condition ${verdict} (${project.projectNumber})`,
                url: returnPhotos[0] || null, status: "approved", uploadedBy: actor.name,
                notes: returnNote || null, stage: project.stage,
              },
            }).catch(() => null);
            return tx.projectAssetCustody.findFirst({ where: { id: custody.id } });
          });
        } catch (e: any) {
          if (typeof e?.status === "number") return err(e.message, e.status);
          throw e;
        }
        await logEvent(project, action, actor, `Asset take-back confirmed (${verdict}): ${custody.assetTag || custody.assetName}`);
        return NextResponse.json(updated);
      }

      // -----------------------------------------------------------------
      case "petty_issue": {
        const mode: string = payload.mode === "own_pocket" ? "own_pocket" : "petty";
        // Legacy float issue retired (linkage O-6): new petty money
        // goes request -> AM/PM approve -> accountant release in
        // /petty-cash. Open legacy days can still add entries/close.
        if (mode === "petty") {
          return err("Legacy petty issue is retired. Raise a petty cash request in Petty Cash (/petty-cash) — AM/PM approves, Accounts releases.", 409, { code: "LEGACY_PETTY_RETIRED" });
        }
        // Petty float is issued by Accounts/PM/AM; an own-pocket day may
        // be opened by the supervisor/team member spending their own cash.
        const ownPocketSelf = mode === "own_pocket" && (isSupervisor(ctx, project) || (await isTeamMember(ctx, projectId)));
        if (!has("projects.petty_cash") && !managePmAm && !ownPocketSelf) return permissionDenied(actor, "projects.petty_cash' (or be PM/AM");
        const amount = round2(num(payload.amount));
        if (mode === "petty" && !isSanePositiveAmount(payload.amount)) return err("Petty issue amount must be greater than zero within the single-amount ceiling.", 400);
        // Opening is server-derived, never client-supplied (H6): the
        // previous day's unspent cash is returned to the drawer at clear,
        // so every new day opens at 0 and is funded only by its issue.
        if (payload.opening !== undefined && num(payload.opening) !== 0) {
          return err("Petty opening balance is set by the system (previous unspent cash returns at clear). Do not send an opening balance; issue the full amount needed.", 400);
        }
        if (project.hisaabStatus === "settled") return err("Hisaab is settled for this project; petty cash is closed. Unsettle hisaab first.", 409);
        if (payload.date !== undefined && payload.date !== null && payload.date !== "" && !parsePktDate(payload.date)) {
          return err("date must be a valid date (YYYY-MM-DD, Pakistan time).", 400);
        }
        const date = parsePktDate(payload.date) ?? pktTodayStart();
        if (isFuturePkt(date)) return err("Petty cash cannot be issued with a future date.", 400);
        // Day ownership (slice23 P0-2): an own-pocket day belongs to the
        // person spending; only office (petty_cash/manage/PM/AM) may open
        // one for someone else. A team member cannot open a claim day in
        // a colleague's name via a client-sent supervisorId.
        const officeIssuer = has("projects.petty_cash") || managePmAm;
        const ownDayOwnerId = mode === "own_pocket"
          ? (officeIssuer ? str(payload.supervisorId) || ctx.employeeId || project.supervisorId || null : ctx.employeeId)
          : null;
        if (mode === "own_pocket" && !ownDayOwnerId) {
          return err("Own-pocket day needs your employee profile to own the claim.", 403);
        }
        try {
          const day = await db.$transaction(async (tx: any) => {
            await advisoryLock(tx, `project_petty:${projectId}:${mode}`);
            if (mode === "petty") {
              const uncleared = await tx.projectPettyCashDay.findFirst({
                where: { projectId, mode: "petty", status: { notIn: ["cleared", "claim_paid"] } },
                orderBy: { date: "desc" },
              });
              if (uncleared) {
                throw Object.assign(
                  new Error(`Previous petty cash day is '${uncleared.status}'. It must be closed, PM-approved and cleared by accounts before a top-up.`),
                  { status: 409, code: "PETTY_DAY_OPEN", openDayId: uncleared.id }
                );
              }
            } else {
              const openOwn = await tx.projectPettyCashDay.findFirst({ where: { projectId, mode: "own_pocket", status: "open", supervisorId: ownDayOwnerId } });
              if (openOwn) {
                throw Object.assign(new Error("An own-pocket day is already open. Close it before opening another."), {
                  status: 409, code: "PETTY_DAY_OPEN", openDayId: openOwn.id,
                });
              }
            }
            const created = await tx.projectPettyCashDay.create({
              data: {
                projectId,
                supervisorId: mode === "own_pocket" ? ownDayOwnerId : str(payload.supervisorId) || project.supervisorId || null,
                date,
                mode,
                opening: 0,
                issued: mode === "petty" ? amount : 0,
                status: "open",
                notes: str(payload.notes) || null,
              },
              include: { entries: true },
            });
            if (mode === "petty") {
              await tx.projectExpense.create({
                data: { projectId, kind: "petty_topup", title: "Petty cash top-up", amount, spentById: created.supervisorId, expenseDate: date, createdBy: actor.name },
              });
              // GL (H7): Dr supervisor float / Cr cash drawer, atomically.
              await postPettyIssue(tx, { project, dayId: created.id, amount, date, postedBy: actor.name });
            }
            await stageEvent(tx, projectId, project.stage || "inquiry", action, actor, mode === "petty" ? `Petty issued PKR ${amount.toLocaleString()}` : "Own-pocket day opened");
            return created;
          });
          return NextResponse.json(day, { status: 201 });
        } catch (e: any) {
          if (typeof e?.status === "number") return err(e.message, e.status, { code: e.code, openDayId: e.openDayId });
          throw e;
        }
      }

      case "petty_add_entry": {
        if (!has("projects.petty_cash") && !managePmAm && !isSupervisor(ctx, project) && !(payload.mode === "own_pocket" && (await isTeamMember(ctx, projectId)))) {
          return permissionDenied(actor, "projects.petty_cash' (or be PM/AM/supervisor");
        }
        const title = str(payload.title);
        const amount = round2(num(payload.amount));
        const receiptUrl = str(payload.receiptUrl);
        if (!title) return err("Entry title is required.", 400);
        if (!isSanePositiveAmount(payload.amount)) return err("Entry amount must be greater than zero within the single-amount ceiling.", 400);
        if (!receiptUrl) return err("Receipt is required for every petty cash entry (receiptUrl).", 400);
        const receiptError = await validateEvidenceRef(receiptUrl, ctx, {
          officeOnBehalf: has("projects.petty_cash") || managePmAm,
          allowPdf: true,
        });
        if (receiptError) return err(receiptError, 400, { code: "EVIDENCE_INVALID" });
        const head = str(payload.head) || "petty_cash";
        if (!(BUDGET_HEADS as readonly string[]).includes(head)) {
          return err(`Invalid budget head '${head}'. Use: ${BUDGET_HEADS.join(", ")}.`, 400);
        }
        let day: any = null;
        if (payload.dayId) day = await db.projectPettyCashDay.findFirst({ where: { id: str(payload.dayId), projectId }, include: { entries: true } });
        else {
          const wantMode = payload.mode === "own_pocket" ? "own_pocket" : "petty";
          // Own-pocket lookup is scoped to the caller: without a dayId it
          // used to pick the latest open own-pocket day of ANYONE
          // (slice22 P0-2), posting the entry into a colleague's claim.
          day = await db.projectPettyCashDay.findFirst({
            where: {
              projectId, status: "open", mode: wantMode,
              ...(wantMode === "own_pocket" ? { supervisorId: ctx.employeeId || "__none__" } : {}),
            },
            orderBy: { date: "desc" }, include: { entries: true },
          });
        }
        if (!day) return err("No open petty cash day. Issue petty cash first.", 400);
        if (day.status !== "open") return err(`Petty day is '${day.status}' — entries only go on an open day.`, 400);
        if (payload.mode && payload.mode !== day.mode) return err(`Entry mode '${payload.mode}' does not match the day mode '${day.mode}'.`, 400);
        // Day ownership (slice23 P0-2): own-pocket entries only by the day
        // owner (office petty_cash/manage/PM/AM may file on behalf — the
        // supervisor identity alone may NOT add to a teammate's claim).
        // Petty-float entries only by supervisor/PM/AM/petty_cash.
        const officePetty = has("projects.petty_cash") || managePmAm;
        if (day.mode === "own_pocket") {
          const dayOwner = !!ctx.employeeId && day.supervisorId === ctx.employeeId;
          if (!dayOwner && !officePetty) {
            return err("This expense-claim day belongs to another team member. Entries can only be added to your own claim day.", 403, { code: "DAY_OWNER_ONLY" });
          }
        } else if (!officePetty && !isSupervisor(ctx, project)) {
          return permissionDenied(actor, "projects.petty_cash' (or be PM/AM/supervisor");
        }
        const boqItemId = str(payload.boqItemId) || null;
        if (boqItemId) {
          const item = await prisma.bOQItem.findFirst({ where: { id: boqItemId, projectId }, select: { id: true, version: true, changeOrderRef: true } });
          if (!item) return err("BOQ item not found on this project.", 404);
          if (Number(item.version) === 0 && item.changeOrderRef) return err("Petty entries cannot be recorded against a pending change-order line.", 400);
        }
        const gate = await overrunGate({ project, actor, payload, addAmount: amount, boqItemId, head, title: `Petty entry: ${title}` });
        if ("blocked" in gate) return gate.blocked;
        try {
          // Balance re-checked under the day lock (H6): concurrent
          // entries cannot together exceed the issued amount.
          const entry = await db.$transaction(async (tx: any) => {
            await advisoryLock(tx, `project_petty_day:${day.id}`);
            const freshDay = await tx.projectPettyCashDay.findFirst({
              where: { id: day.id, projectId },
              include: { entries: true },
            });
            if (!freshDay || freshDay.status !== "open") {
              throw Object.assign(new Error(`Petty day is '${freshDay?.status || "missing"}' — entries only go on an open day.`), { status: 409 });
            }
            if (freshDay.mode === "petty") {
              const spentSoFar = round2((freshDay.entries || []).reduce((a: number, e: any) => a + num(e.amount), 0));
              const available = round2(num(freshDay.opening) + num(freshDay.issued) - spentSoFar);
              if (amount > available + 0.01) {
                throw Object.assign(
                  new Error(`Petty entry PKR ${amount.toLocaleString()} exceeds the day balance PKR ${available.toLocaleString()} (issued PKR ${num(freshDay.issued).toLocaleString()}, spent PKR ${spentSoFar.toLocaleString()}). Top up after clearing, or use own-pocket.`),
                  { status: 400, code: "PETTY_BALANCE", available }
                );
              }
            }
            return tx.projectPettyCashEntry.create({
              data: { dayId: day.id, projectId, boqItemId, title, head, amount, receiptUrl, createdBy: actor.name },
            });
          });
          return NextResponse.json({ entry, overrunIssue: gate.issue }, { status: 201 });
        } catch (e: any) {
          if (typeof e?.status === "number") return err(e.message, e.status, { code: e.code, available: e.available });
          throw e;
        }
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
        // Conditional claim: a transition only applies from its expected
        // status, so double-clicks/concurrent clears cannot double-post.
        const claim = async (from: string[], data: any, gl?: (tx: any, freshDay: any) => Promise<void>) => {
          return db.$transaction(async (tx: any) => {
            await advisoryLock(tx, `project_petty_day:${dayId}`);
            const freshDay = await tx.projectPettyCashDay.findFirst({ where: { id: dayId, projectId }, include: { entries: true } });
            if (!freshDay || !from.includes(freshDay.status)) {
              throw Object.assign(
                new Error(`Petty day cannot move from status '${freshDay?.status || "missing"}' via ${action}.`),
                { status: 409 }
              );
            }
            if (gl) await gl(tx, freshDay);
            return tx.projectPettyCashDay.update({ where: { id: dayId }, data });
          });
        };
        try {
          if (action === "petty_close_day") {
            const dayOwner = !!ctx.employeeId && day.supervisorId === ctx.employeeId;
            // Own-pocket: owner or office only — the supervisor cannot
            // prematurely close a teammate's claim day (slice23 P0-2).
            // Petty float: supervisor/PM/AM/petty_cash as before.
            const canClose = day.mode === "own_pocket"
              ? dayOwner || has("projects.petty_cash") || managePmAm
              : has("projects.petty_cash") || managePmAm || isSupervisor(ctx, project);
            if (!canClose) return permissionDenied(actor, "projects.petty_cash' (or be PM/AM/day owner");
            if (day.status !== "open") return err(`Petty day cannot be closed from status '${day.status}'.`, 400);
            const updated = await claim(["open"], { status: "closed", submittedBy: actor.name });
            await logEvent(project, action, actor, `Petty day closed, remaining PKR ${remaining.toLocaleString()}`);
            return NextResponse.json({ ...updated, spent, remaining });
          }
          if (action === "petty_approve_statement") {
            if (!managePmAm) return permissionDenied(actor, "projects.manage' (or be PM/AM");
            if (day.status !== "closed") return err(`Statement can only be approved from 'closed' (current: '${day.status}').`, 400);
            const updated = await claim(["closed"], { status: "pm_approved", approvedBy: actor.name });
            await logEvent(project, action, actor, "Petty statement approved");
            return NextResponse.json({ ...updated, spent, remaining });
          }
          if (action === "petty_clear") {
            if ((!has("projects.hisaab") && !has("projects.manage")) || actor.role === "cashier") return permissionDenied(actor, "projects.hisaab' (accounts; cashier cannot clear");
            if (day.mode !== "petty") return err("Own-pocket days are settled through claim submission/payment, not petty clear.", 400);
            if (day.status !== "pm_approved") return err(`Petty day can only be cleared after PM approval (current: '${day.status}').`, 400);
            const updated = await claim(["pm_approved"], { status: "cleared", clearedBy: actor.name }, async (tx: any, freshDay: any) => {
              // GL (H7): Dr expense per head + Dr drawer (unspent return)
              // / Cr supervisor float.
              await postPettyClear(tx, { project, day: freshDay, entries: freshDay.entries || [], postedBy: actor.name });
            });
            await logEvent(project, action, actor, "Petty day cleared by accounts");
            return NextResponse.json({ ...updated, spent, remaining });
          }
          if (action === "petty_submit_claim") {
            const claimOwner = !!ctx.employeeId && day.supervisorId === ctx.employeeId;
            if (!has("projects.petty_cash") && !managePmAm && !claimOwner) return permissionDenied(actor, "projects.petty_cash' (or be PM/AM/day owner");
            if (day.mode !== "own_pocket") return err("Claims are only for own-pocket days.", 400);
            if (!["closed", "pm_approved"].includes(day.status)) return err(`Claim cannot be submitted from status '${day.status}' — close the day first.`, 400);
            const updated = await claim(["closed", "pm_approved"], { status: "claim_submitted", submittedBy: actor.name });
            await logEvent(project, action, actor, `Own-pocket claim submitted PKR ${spent.toLocaleString()}`);
            return NextResponse.json({ ...updated, spent, remaining });
          }
          // petty_pay_claim
          if ((!has("projects.hisaab") && !has("projects.manage")) || actor.role === "cashier") return permissionDenied(actor, "projects.hisaab' (accounts; cashier cannot pay claims");
          if (day.status !== "claim_submitted") return err(`Claim can only be paid from 'claim_submitted' (current: '${day.status}').`, 400);
          const updated = await claim(["claim_submitted"], { status: "claim_paid", clearedBy: actor.name }, async (tx: any, freshDay: any) => {
            // GL (H7): Dr expense per head / Cr cash drawer.
            await postProjectExpenseGl(tx, {
              project,
              refId: freshDay.id,
              idempotencyKey: `project_petty_claim:${freshDay.id}`,
              memo: `Own-pocket claim paid — ${project.projectNumber} (${project.name})`,
              parts: (freshDay.entries || []).map((e: any) => ({ amount: num(e.amount), category: e.head || "petty_cash" })),
              postedBy: actor.name,
            });
          });
          await logEvent(project, action, actor, `Own-pocket claim paid PKR ${spent.toLocaleString()}`);
          return NextResponse.json({ ...updated, spent, remaining });
        } catch (e: any) {
          if (typeof e?.status === "number") return err(e.message, e.status);
          throw e;
        }
      }

      // -----------------------------------------------------------------
      case "material_request_create": {
        // Supervisor-only (2026-12-24, PDF step 9): ONLY the project's
        // supervisor identity raises material requests, from the app.
        // No projects.manage/PM/AM/team bypass — one accountable person.
        // Seat identity only (H-9): projects.material_request held by
        // the supervisor ROLE no longer lets any supervisor-role user
        // raise requests on projects they are not assigned to.
        if (!isSupervisor(ctx, project)) {
          return err("Only the project supervisor can raise a material request (in the Field Companion app). Team members, PM/AM and managers cannot raise it for him.", 403, { code: "SUPERVISOR_ONLY" });
        }
        if (project.stage !== "in_execution") {
          return err(`Material can only be requested while the project is in execution (current stage: '${project.stage || "inquiry"}'). Award, budget approval and team assignment come first.`, 409, { code: "WRONG_STAGE" });
        }
        if (project.boqStatus !== "approved") {
          return err(`Material requests need an approved BOQ (current BOQ status: '${project.boqStatus || "draft"}').`, 409, { code: "BOQ_NOT_APPROVED" });
        }
        const title = str(payload.title);
        const qty = num(payload.qty);
        if (!title) return err("Material title is required.", 400);
        if (!isSaneQty(payload.qty) || !(qty > 0)) return err("Quantity must be greater than zero within sane ceilings.", 400);
        // Against a BOQ line, always: a free-text request has no quoted
        // qty/rate basis for the PM or the overrun gate to verify.
        const boqItemId = str(payload.boqItemId) || null;
        if (!boqItemId) {
          return err("Select the BOQ line this material is requested against (boqItemId is required).", 400, { code: "BOQ_REQUIRED" });
        }
        const boqItem: any = await prisma.bOQItem.findFirst({ where: { id: boqItemId, projectId } });
        if (!boqItem) return err("BOQ item not found on this project.", 404);
        if (Number(boqItem.version) === 0 && boqItem.changeOrderRef) {
          return err("Material cannot be requested against a pending change-order line until the change order is approved.", 400);
        }
        // Balance qty on the line: quoted minus everything already
        // requested and not rejected/returned (pending counts, so two
        // pending requests cannot both claim the same balance).
        const priorRequests = await db.projectMaterialRequest.findMany({
          where: { projectId, boqItemId, status: { notIn: ["rejected", "returned"] } },
          select: { qty: true },
        });
        const alreadyRequestedQty = round2(priorRequests.reduce((s: number, r: any) => s + num(r.qty), 0));
        const balanceQty = round2(num(boqItem.plannedQty) - alreadyRequestedQty);
        if (qty > balanceQty + 0.001 && !payload.acknowledgeOverrun) {
          return err(
            `Quantity ${qty} ${boqItem.unit || ""} exceeds the BOQ balance for '${boqItem.itemCode || boqItem.description}' (quoted ${num(boqItem.plannedQty)}, already requested ${alreadyRequestedQty}, balance ${Math.max(balanceQty, 0)}). Go ahead only if the extra quantity is really needed; the Assistant Manager will see it as over the BOQ.`,
            409,
            { code: "OVERRUN_WARNING", requiresAcknowledgement: true, boqItemId, quotedQty: num(boqItem.plannedQty), alreadyRequestedQty, balanceQty: Math.max(balanceQty, 0) }
          );
        }
        if (payload.estimatedRate !== undefined && !isSaneAmount(payload.estimatedRate)) return err("estimatedRate must be >= 0 within the single-amount ceiling.", 400);
        // Rate 0 must not slip past the gate (H3): fall back to the BOQ
        // quoted cost rate, and refuse a request with no rate at all.
        const boqCostRate = boqItem ? (num(boqItem.costRate) > 0 ? num(boqItem.costRate) : num(boqItem.unitRate)) : 0;
        const estimatedRate = num(payload.estimatedRate) > 0 ? num(payload.estimatedRate) : boqCostRate;
        if (!(estimatedRate > 0)) {
          return err("estimatedRate is required (greater than zero) so the overrun gate can verify this material cost.", 400);
        }
        if (round2(qty * estimatedRate) > MAX_PROJECT_AMOUNT) return err("Material request total exceeds the single-amount ceiling.", 400);
        const gate = await overrunGate({
          project, actor, payload,
          addAmount: qty * estimatedRate,
          boqItemId, head: "material",
          title: `Material request: ${title}`,
        });
        if ("blocked" in gate) return gate.blocked;
        const productId = str(payload.productId) || null;
        if (productId) {
          const prod = await prisma.product.findUnique({ where: { id: productId }, select: { id: true } });
          if (!prod) return err("productId not found in warehouse inventory.", 404);
        }
        const request = await db.projectMaterialRequest.create({
          data: {
            projectId, boqItemId, title, qty, productId,
            // Unit follows the BOQ line; a client-sent unit cannot
            // re-denominate the quantity against the quoted balance.
            unit: boqItem.unit || "unit",
            estimatedRate,
            // AM accepts first (client flow 2026-12-24); legacy
            // pending_pm rows stay decidable by the same door.
            status: "pending_am",
            requestedBy: actor.name,
          },
        });
        await logEvent(project, action, actor, `Material requested: ${title} x${qty} ${boqItem.unit || ""} against BOQ ${boqItem.itemCode || boqItem.description} (balance before: ${Math.max(balanceQty, 0)}) — awaiting AM acceptance`);
        return NextResponse.json({ request, overrunIssue: gate.issue, boqBalanceQty: round2(balanceQty - qty) }, { status: 201 });
      }


      case "material_am_decide":
      case "material_pm_decide": // legacy alias; decision is the AM's now
      case "material_issue_dc":
      case "material_shortfall_pr":
      case "material_signed_dc":
      case "material_usage_post":
      case "material_mir":
      case "material_return_request":
      case "material_return_confirm":
      case "material_return":
      case "material_variance_approve": {
        const requestId = str(payload.requestId || payload.materialRequestId);
        if (!requestId) return err("requestId is required.", 400);
        const request = await db.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
        if (!request) return err("Material request not found.", 404);
        // Stage gate (slice11 B6 + module 06): dispatch after award/
        // budget/team; after billing only the closing legs (final
        // return, variance sign-off) stay open. Daily usage freezes
        // with billing like daily progress.
        const closingLeg = ["material_return_request", "material_return_confirm", "material_return", "material_variance_approve"].includes(action);
        if (["inquiry", "boq", "drawings"].includes(project.stage) && !payload.stageOverride) {
          return err(`Material starts after award and budget/team (stage 6); project is at '${project.stage}'.`, 409, { code: "STAGE_GATE" });
        }
        if (["billed", "closed", "warranty"].includes(project.stage) && !closingLeg && !payload.stageOverride) {
          return err(`Material dispatch is closed at stage '${project.stage}'; only final return / variance sign-off is allowed.`, 409, { code: "STAGE_GATE" });
        }
        if (payload.stageOverride && !has("projects.manage")) {
          return err("Stage override needs projects.manage.", 403, { code: "STAGE_GATE" });
        }
        const q0 = materialQuantities(request);
        const respond = (row: any, extra: Record<string, unknown> = {}) =>
          NextResponse.json({ ...row, quantities: materialQuantities(row), ...extra });

        // ---- AM accept / reject -------------------------------------
        if (action === "material_am_decide" || action === "material_pm_decide") {
          // Client flow: the AM accepts. When an AM is assigned the
          // decision is the AM seat's alone (QA D2 / H-9: role keys
          // projects.material_decide / manage must not let PM/manager
          // decide over the assigned AM, or on unassigned projects).
          // Seated PM / manage are only the documented no-AM fallback
          // so a request never strands; admin stays the recovery door.
          // The bare material_decide role key is not a fallback.
          const amDecides = isAM(ctx, project) || actor.role === "admin" ||
            (!project.assistantManagerId && (isPM(ctx, project) || has("projects.manage")));
          if (!amDecides) {
            return err(
              project.assistantManagerId
                ? "Material acceptance is the Assistant Manager's decision on this project. PM/manager approval no longer applies."
                : "Only the Assistant Manager (or projects.manage) can accept material. No AM is assigned, so the project PM may decide.",
              403,
              { code: "AM_ACCEPT_REQUIRED" }
            );
          }
          if (!MATERIAL_PENDING_DECISION_STATUSES.includes(request.status)) {
            return err(`Request cannot be decided from status '${request.status}'.`, 400);
          }
          if (request.requestedBy && request.requestedBy === actor.name && actor.role !== "admin") {
            return err("The person who raised this material request cannot accept or reject it. Another AM/manager must decide.", 403, { code: "SELF_APPROVAL" });
          }
          if (payload.actualRate !== undefined && !isSaneAmount(payload.actualRate)) return err("actualRate must be >= 0 within the single-amount ceiling.", 400);
          const approve = payload.decision !== "reject" && payload.approve !== false;
          const decisionNote = str(payload.note) || str(payload.decisionNote) || str(payload.notes) || null;
          if (!approve && !decisionNote) {
            return err("A note explaining the rejection is required, so the supervisor knows what to change.", 400, { code: "NOTE_REQUIRED" });
          }
          if (approve && project.stage !== "in_execution") {
            return err(`Material can only be AM-accepted while the project is in execution (current stage: '${project.stage || "inquiry"}'). Reject it, or wait until execution starts.`, 409, { code: "WRONG_STAGE" });
          }
          let linkedPrId: string | null = request.prId || null;
          if (approve) {
            const rate = payload.actualRate !== undefined ? num(payload.actualRate) : num(request.actualRate) > 0 ? num(request.actualRate) : num(request.estimatedRate);
            if (!(rate > 0)) return err("actualRate (greater than zero) is required to accept material so its cost is gated and tracked.", 400);
            const gate = await overrunGate({
              project, actor, payload,
              addAmount: round2(num(request.qty) * rate),
              boqItemId: request.boqItemId, head: "material",
              title: `Material acceptance: ${request.title}`,
            });
            if ("blocked" in gate) return gate.blocked;
            if (!linkedPrId && request.boqItemId) {
              const prItem = await prisma.purchaseRequisitionItem.findFirst({
                where: { boqItemId: request.boqItemId, pr: { projectId, status: { notIn: ["draft", "rejected", "void"] } } },
                select: { prId: true },
                orderBy: { id: "desc" },
              });
              if (prItem) linkedPrId = prItem.prId;
            }
            if (str(payload.prId)) {
              const pr = await prisma.purchaseRequisition.findFirst({ where: { id: str(payload.prId), projectId }, select: { id: true } });
              if (!pr) return err("Linked purchase requisition not found on this project.", 404);
              linkedPrId = pr.id;
            }
          }
          const claim = await db.projectMaterialRequest.updateMany({
            where: { id: requestId, projectId, status: { in: [...MATERIAL_PENDING_DECISION_STATUSES] } },
            data: {
              status: approve ? "am_accepted" : "rejected",
              approvedBy: approve ? actor.name : null,
              decisionNote,
              decidedAt: new Date(),
              ...(payload.actualRate !== undefined ? { actualRate: num(payload.actualRate) } : {}),
              ...(linkedPrId ? { prId: linkedPrId } : {}),
            },
          });
          if (claim.count !== 1) return err("Material state changed. Refresh and retry.", 409);
          const updated = await db.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
          await logEvent(project, action, actor, `Material ${approve ? "accepted by AM — store can issue" : "rejected by AM"}: ${request.title}${decisionNote ? ` — ${decisionNote}` : ""}`);
          return respond(updated);
        }

        // ---- Shortfall PR (storekeeper only, PR rights inviolable) --
        if (action === "material_shortfall_pr") {
          // PR create = storekeeper only (2026-11-28). projects.manage,
          // AM, PM and procurement do NOT bypass this door; manager
          // approves the PR, purchaser raises the PO, GRN restocks.
          if (!has("procurement.pr.create")) return permissionDenied(actor, "procurement.pr.create (storekeeper only — shortfall PR)");
          if (!MATERIAL_STORE_QUEUE_STATUSES.includes(request.status)) {
            return err(`Shortfall PR needs an AM-accepted request in the store queue (current: '${request.status}').`, 400);
          }
          const productId = str(payload.productId) || request.productId || null;
          let product: any = null;
          if (productId) {
            product = await prisma.product.findUnique({ where: { id: productId } });
            if (!product) return err("productId not found in warehouse inventory.", 404);
          }
          const priority = str(payload.priority) || "Normal";
          if (!["Low", "Normal", "High", "Urgent"].includes(priority)) {
            return err(`Invalid priority '${priority}'. Use Low, Normal, High, or Urgent.`, 400);
          }
          const dateRequired = payload.dateRequired ? parsePktDate(payload.dateRequired) : null;
          if (payload.dateRequired && !dateRequired) return err("dateRequired must be a valid date.", 400);
          let created: any;
          try {
            created = await db.$transaction(async (tx: any) => {
              await advisoryLock(tx, `project_material:${requestId}`);
              const fresh = await tx.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
              if (!fresh || !MATERIAL_STORE_QUEUE_STATUSES.includes(fresh.status)) {
                throw Object.assign(new Error(`Shortfall PR needs an AM-accepted request in the store queue (current: '${fresh?.status || "missing"}').`), { status: 409 });
              }
              const fq = materialQuantities(fresh);
              // Already requisitioned for THIS request on open PRs.
              const openItems = await (tx as any).purchaseRequisitionItem.findMany({
                where: { materialRequestId: requestId, pr: { status: { notIn: ["void", "rejected"] } } },
                select: { quantity: true },
              }).catch(() => []);
              const alreadyRequisitioned = Math.round(openItems.reduce((s: number, i: any) => s + num(i.quantity), 0) * 1000) / 1000;
              const shortfall = Math.round((fq.qtyToIssue - alreadyRequisitioned) * 1000) / 1000;
              if (!(shortfall > 0.0001)) {
                throw Object.assign(new Error(`No shortfall left to requisition: accepted ${fq.qtyRequested}, issued ${fq.qtyIssued}, already on open PRs ${alreadyRequisitioned} ${fresh.unit || ""}.`), { status: 409, code: "NO_SHORTFALL" });
              }
              const prQty = payload.qty === undefined || payload.qty === null || payload.qty === ""
                ? shortfall
                : num(payload.qty);
              if (!isSaneQty(prQty) || !(prQty > 0) || prQty > shortfall + 0.0001) {
                throw Object.assign(new Error(`Shortfall PR qty must be greater than zero and no more than the shortfall (${shortfall} ${fresh.unit || ""}).`), { status: 400 });
              }
              const prNumber = await generateProjectPrNumber(tx);
              const pr = await (tx as any).purchaseRequisition.create({
                data: {
                  prNumber,
                  requestedBy: actor.name,
                  department: str(payload.department) || "HVAC Project Execution",
                  site: `${project.name} (${project.projectNumber})`,
                  dateRequired,
                  projectCode: project.projectNumber,
                  projectId,
                  priority,
                  notes: str(payload.notes) || `Material shortfall for accepted request '${fresh.title}' (${prQty} ${fresh.unit || ""} of ${fq.qtyRequested} accepted, ${fq.qtyIssued} issued from store). AM-accepted; store stock short.`,
                  status: "draft",
                  items: {
                    create: [{
                      materialRequestId: requestId,
                      boqItemId: fresh.boqItemId || null,
                      productId: product?.id || null,
                      itemCode: product?.sku || null,
                      description: product?.name || fresh.title,
                      quantity: prQty,
                      unit: fresh.unit || product?.unit || "unit",
                      estimatedPrice: num(fresh.actualRate) > 0 ? num(fresh.actualRate) : num(fresh.estimatedRate),
                    }],
                  },
                },
                include: { items: true },
              });
              const updated = await tx.projectMaterialRequest.update({
                where: { id: requestId },
                data: {
                  prId: pr.id,
                  ...(product?.id ? { productId: product.id } : {}),
                  status: fq.qtyIssued > 0.0001 ? "partially_issued" : "awaiting_pr",
                },
              });
              return { pr, updated, prQty, shortfall };
            }, { maxWait: 10000, timeout: 30000 });
          } catch (e: any) {
            return err(e?.message || "Shortfall PR failed.", typeof e?.status === "number" ? e.status : 400, { code: e?.code || "SHORTFALL_PR" });
          }
          await logEvent(project, action, actor, `Shortfall PR ${created.pr.prNumber} raised by storekeeper for ${created.prQty} ${request.unit || ""}: ${request.title} (draft — submit, manager approves, purchaser PO)`);
          return respond(created.updated, { pr: created.pr, prNumber: created.pr.prNumber, shortfallQty: created.prQty });
        }

        // ---- Store issue DC (product, partial allowed) --------------
        if (action === "material_issue_dc") {
          if (!has("projects.delivery_order") && !has("projects.material_issue") && !managePmAm) return permissionDenied(actor, "projects.material_issue (or be PM/AM)");
          if (!MATERIAL_STORE_QUEUE_STATUSES.includes(request.status)) {
            return err(`DC can only be issued after AM acceptance, from the store queue (current: '${request.status}').`, 400);
          }
          if (!(q0.qtyToIssue > 0.0001)) return err("This request is already fully issued; nothing left for store to issue.", 409);
          const issueQty = payload.qtyIssued === undefined && payload.issueQty === undefined && payload.qty === undefined
            ? q0.qtyToIssue
            : num(payload.qtyIssued ?? payload.issueQty ?? payload.qty);
          if (!isSaneQty(issueQty) || !(issueQty > 0) || issueQty > q0.qtyToIssue + 0.0001) {
            return err(`Issue qty must be greater than zero and no more than the balance still to issue (${q0.qtyToIssue} ${request.unit || ""} of ${q0.qtyRequested} accepted, ${q0.qtyIssued} already issued).`, 400);
          }
          if (payload.actualRate !== undefined && !isSaneAmount(payload.actualRate)) return err("actualRate must be >= 0 within the single-amount ceiling.", 400);
          if (payload.actualRate !== undefined && num(request.actualRate) > 0 && Math.abs(num(payload.actualRate) - num(request.actualRate)) > 0.01 && !has("projects.manage")) {
            return err("Actual rate was set at AM acceptance and cannot be changed at DC stage without projects.manage.", 403);
          }
          if (payload.actualRate !== undefined) {
            const countedRate = num(request.actualRate) > 0 ? num(request.actualRate) : num(request.estimatedRate);
            const increase = round2(issueQty * Math.max(0, num(payload.actualRate) - countedRate));
            if (increase > 0) {
              const gate = await overrunGate({
                project, actor, payload,
                addAmount: increase,
                boqItemId: request.boqItemId, head: "material",
                title: `Material DC rate increase: ${request.title}`,
              });
              if ("blocked" in gate) return gate.blocked;
            }
          }
          const productId = str(payload.productId) || request.productId || null;
          let purchasedWarning: string | null = null;
          let linkedPrId: string | null = request.prId || null;
          if (payload.purchased) {
            // Purchased direct-to-site needs PR -> PO (slice11 P0-3);
            // GRN may follow site delivery, so missing GRN only warns.
            if (str(payload.prId)) {
              const pr = await prisma.purchaseRequisition.findFirst({
                where: { id: str(payload.prId), projectId }, select: { id: true },
              });
              if (!pr) return err("Linked purchase requisition not found on this project.", 404);
              linkedPrId = pr.id;
            }
            if (!linkedPrId) {
              return err("Supplier-purchased material needs a linked purchase requisition (raise the shortfall PR first: storekeeper PR -> manager approve -> purchaser PO -> delivery to site).", 400, { code: "PURCHASED_NO_PR" });
            }
            const po = await prisma.purchaseOrder.findFirst({
              where: { prId: linkedPrId, status: { notIn: ["draft", "cancelled"] } },
              select: { id: true, poNumber: true },
            });
            if (!po) {
              return err("Supplier-purchased material needs a purchase order raised against the linked PR before DC issue.", 400, { code: "PURCHASED_NO_PO" });
            }
            const grn = await prisma.goodsReceipt.findFirst({ where: { poId: po.id }, select: { id: true } });
            if (!grn) purchasedWarning = "purchased_without_grn";
          } else if (!productId) {
            // No more manual material: store issues a named warehouse
            // product, or the shortfall goes through a PR. This is
            // what makes stock decrement + shortfall detection real.
            return err("Select the warehouse product store is issuing (productId). If it is not in stock, issue what is available and raise a shortfall PR for the balance.", 400, { code: "PRODUCT_REQUIRED" });
          }
          let stockUnitCost: number | null = null;
          if (productId && !payload.purchased) {
            const prod = await prisma.product.findUnique({ where: { id: productId }, select: { id: true, costPrice: true, name: true, unit: true } });
            if (!prod) return err("productId not found in warehouse inventory.", 404);
            stockUnitCost = num(prod.costPrice);
            // Ledger balance is the stock truth; never issue past it.
            // Shortfall is reported exactly so store can partial-issue
            // the available qty and PR the rest in one sitting.
            const available = await InventoryService.ledgerBalance(prisma as any, productId);
            if (issueQty > available + 0.0001) {
              return err(
                `Insufficient stock for '${prod.name}'. Available: ${available} ${prod.unit || ""}, requested issue: ${issueQty}, balance still to issue: ${q0.qtyToIssue}. Issue ${Math.max(available, 0)} now (partial) and raise a shortfall PR for the rest.`,
                409,
                { code: "SHORTFALL", availableQty: available, issueQty, qtyToIssue: q0.qtyToIssue, shortfallQty: Math.round((q0.qtyToIssue - Math.max(available, 0)) * 1000) / 1000 }
              );
            }
          }
          let dcNumber = str(payload.dcNumber);
          if (dcNumber) {
            const clashReq = await db.projectMaterialRequest.findFirst({ where: { projectId, dcNumber, id: { not: requestId } }, select: { id: true } });
            const clashIssue = await db.projectMaterialIssue.findFirst({ where: { projectId, dcNumber }, select: { id: true } }).catch(() => null);
            if (clashReq || clashIssue) return err(`DC number '${dcNumber}' is already used on this project.`, 409);
          } else {
            for (let attempt = 0; attempt < 20 && !dcNumber; attempt++) {
              const [reqCount, issueCount] = await Promise.all([
                db.projectMaterialRequest.count({ where: { projectId, dcNumber: { not: null } } }),
                db.projectMaterialIssue.count({ where: { projectId } }).catch(() => 0),
              ]);
              const candidate = `DC-${project.projectNumber}-${Math.max(reqCount, issueCount) + 1 + attempt}`;
              const clash = await db.projectMaterialIssue.findFirst({ where: { projectId, dcNumber: candidate }, select: { id: true } }).catch(() => null);
              if (!clash) dcNumber = candidate;
            }
            if (!dcNumber) return err("Could not allocate a DC number. Please retry.", 409);
          }
          let updated: any;
          let issueRow: any = null;
          try {
            updated = await db.$transaction(async (tx: any) => {
              await advisoryLock(tx, `project_material:${requestId}`);
              const fresh = await tx.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
              if (!fresh || !MATERIAL_STORE_QUEUE_STATUSES.includes(fresh.status)) {
                throw Object.assign(new Error(`DC can only be issued from the store queue (current: '${fresh?.status || "missing"}').`), { status: 409 });
              }
              const fq = materialQuantities(fresh);
              if (issueQty > fq.qtyToIssue + 0.0001) {
                throw Object.assign(new Error(`Issue qty exceeds the balance still to issue (${fq.qtyToIssue}). Refresh and retry.`), { status: 409 });
              }
              let ledgerId: string | null = null;
              if (productId && !payload.purchased) {
                const ledger = await InventoryService.consumeStock(
                  productId, issueQty, "project_dc", requestId,
                  `Project DC ${dcNumber}: ${fresh.title} (${project.projectNumber})`, tx as any
                );
                ledgerId = ledger.id;
              }
              issueRow = await tx.projectMaterialIssue.create({
                data: {
                  id: crypto.randomUUID(),
                  projectId, materialRequestId: requestId, dcNumber,
                  qtyIssued: issueQty,
                  productId: payload.purchased ? null : productId,
                  stockLedgerId: ledgerId,
                  stockUnitCost: ledgerId ? stockUnitCost : null,
                  purchased: Boolean(payload.purchased),
                  prId: linkedPrId,
                  issuedBy: actor.name,
                },
              });
              const next = { ...fresh, qtyIssued: Math.round((fq.qtyIssued + issueQty) * 1000) / 1000 };
              return tx.projectMaterialRequest.update({
                where: { id: requestId },
                data: {
                  status: deriveMaterialStatus(fresh.status, materialQuantities(next), { purchased: Boolean(payload.purchased) }),
                  dcNumber,
                  qtyIssued: next.qtyIssued,
                  ...(productId && !payload.purchased ? { productId } : {}),
                  ...(linkedPrId ? { prId: linkedPrId } : {}),
                  ...(ledgerId ? {
                    stockLedgerId: ledgerId,
                    // Stock-sourced qty still out on site (restock cap).
                    stockQty: Math.round((num(fresh.stockQty) + issueQty) * 1000) / 1000,
                    stockUnitCost,
                  } : {}),
                  ...(payload.actualRate !== undefined ? { actualRate: num(payload.actualRate) } : {}),
                },
              });
            }, { maxWait: 10000, timeout: 30000 });
          } catch (e: any) {
            return err(e?.message || "Stock issue failed.", typeof e?.status === "number" ? e.status : 400, { code: "STOCK_ISSUE" });
          }
          const uq = materialQuantities(updated);
          await logEvent(project, action, actor, `Material DC ${dcNumber}: issued ${issueQty} ${request.unit || ""} (${uq.qtyIssued} of ${uq.qtyRequested} issued${uq.qtyToIssue > 0 ? `, ${uq.qtyToIssue} still to issue` : ""}): ${request.title}${purchasedWarning ? ` (${purchasedWarning})` : ""}`);
          return respond(updated, {
            stockDecremented: Boolean(issueRow?.stockLedgerId),
            issue: issueRow,
            partialIssue: uq.qtyToIssue > 0.0001,
            ...(purchasedWarning ? { warning: purchasedWarning } : {}),
          });
        }

        // ---- Signed DC = delivered (per partial DC) -----------------
        if (action === "material_signed_dc") {
          if (!managePmAm && !isSupervisor(ctx, project)) return permissionDenied(actor, "projects.manage (or be PM/AM/supervisor)");
          const signedDcUrl = str(payload.signedDcUrl);
          if (!signedDcUrl) return err("Signed DC is required before material can be marked delivered (signedDcUrl).", 400);
          const dcError = await validateEvidenceRef(signedDcUrl, ctx, { officeOnBehalf: managePmAm, allowPdf: true });
          if (dcError) return err(dcError, 400, { code: "EVIDENCE_INVALID" });
          if (!["issued", "purchased", "partially_issued"].includes(request.status)) {
            return err(`Signed DC needs issued material awaiting delivery confirmation (current: '${request.status}').`, 400);
          }
          const inTransit = q0.qtyInTransit;
          if (!(inTransit > 0.0001)) return err("All issued material is already signed for; no DC is awaiting a signature.", 409);
          const deliveredQty = payload.deliveredQty === undefined || payload.deliveredQty === null || payload.deliveredQty === ""
            ? inTransit
            : num(payload.deliveredQty);
          if (!isSaneQty(deliveredQty) || !(deliveredQty > 0) || deliveredQty > inTransit + 0.0001) {
            return err(`deliveredQty must be greater than zero and no more than the qty in transit (${inTransit} ${request.unit || ""}).`, 400);
          }
          let updated: any;
          try {
            updated = await db.$transaction(async (tx: any) => {
              await advisoryLock(tx, `project_material:${requestId}`);
              const fresh = await tx.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
              const fq = materialQuantities(fresh);
              if (!fresh || deliveredQty > fq.qtyInTransit + 0.0001) {
                throw Object.assign(new Error("Material state changed. Refresh and retry."), { status: 409 });
              }
              const next = { ...fresh, qtyDelivered: Math.round((fq.qtyDelivered + deliveredQty) * 1000) / 1000 };
              return tx.projectMaterialRequest.update({
                where: { id: requestId },
                data: {
                  status: deriveMaterialStatus(fresh.status, materialQuantities(next), { mirApproved: fresh.mirStatus === "approved" }),
                  qtyDelivered: next.qtyDelivered,
                  signedDcUrl,
                  signedDcBy: actor.name,
                  signedDcAt: new Date(),
                  ...(str(payload.signedByName) ? { signedByName: str(payload.signedByName) } : {}),
                },
              });
            });
          } catch (e: any) {
            return err(e?.message || "Signed DC failed.", typeof e?.status === "number" ? e.status : 400);
          }
          await logEvent(project, action, actor, `Signed DC received, ${deliveredQty} ${request.unit || ""} delivered: ${request.title}`);
          return respond(updated);
        }

        // ---- Daily usage (supervisor, app) --------------------------
        if (action === "material_usage_post") {
          if (!isSupervisor(ctx, project) && !managePmAm) {
            return err("Only the project supervisor posts daily material usage (PM/AM/manage may correct). Team members cannot.", 403, { code: "SUPERVISOR_ONLY" });
          }
          if (!(q0.qtyDelivered > 0.0001)) {
            return err("Daily usage needs delivered material first (signed DC). Nothing has been signed for on this request yet.", 409, { code: "NOT_DELIVERED" });
          }
          const qtyUsed = num(payload.qtyUsed ?? payload.usedQty ?? payload.qty);
          const wastageQty = num(payload.wastageQty);
          if (!isSaneQty(qtyUsed + wastageQty) || qtyUsed < 0 || wastageQty < 0 || !(qtyUsed + wastageQty > 0)) {
            return err("qtyUsed (plus any wastageQty) must be greater than zero.", 400);
          }
          if (payload.date !== undefined && payload.date !== null && payload.date !== "" && !parsePktDate(payload.date)) {
            return err("date must be a valid date (YYYY-MM-DD, Pakistan time).", 400);
          }
          const date = parsePktDate(payload.date) ?? pktTodayStart();
          if (isFuturePkt(date)) return err("Daily usage cannot be dated in the future (Pakistan time).", 400);
          const ageDays = Math.floor((pktTodayStart().getTime() - date.getTime()) / 86400000);
          if (ageDays > 30 && !has("projects.manage")) {
            return err("Daily usage can be backdated at most 30 days. Older corrections need projects.manage.", 400, { code: "BACKDATE_WINDOW" });
          }
          const photoUrl = str(payload.photoUrl) || null;
          if (photoUrl) {
            const photoError = await validateEvidenceRef(photoUrl, ctx, { officeOnBehalf: managePmAm, allowPdf: false });
            if (photoError) return err(photoError, 400, { code: "EVIDENCE_INVALID" });
          }
          const idempotencyKey = str(payload.idempotencyKey) || null;
          if (idempotencyKey) {
            const existing = await db.projectMaterialUsage.findFirst({ where: { idempotencyKey } }).catch(() => null);
            if (existing) {
              if (existing.materialRequestId !== requestId) return err("idempotencyKey already used for another material request.", 409);
              return respond(request, { usage: existing, duplicate: true });
            }
          }
          let result: any;
          try {
            result = await db.$transaction(async (tx: any) => {
              await advisoryLock(tx, `project_material:${requestId}`);
              const fresh = await tx.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
              const fq = materialQuantities(fresh);
              const onSite = fq.qtyOnSite;
              if (qtyUsed + wastageQty > onSite + 0.0001) {
                throw Object.assign(new Error(`Usage exceeds material on site: delivered ${fq.qtyDelivered}, already used ${fq.qtyUsed}, returned ${fq.qtyReturned}, on site ${onSite} ${fresh.unit || ""}.`), { status: 409, code: "USAGE_EXCEEDS_ON_SITE" });
              }
              const usage = await tx.projectMaterialUsage.create({
                data: {
                  id: crypto.randomUUID(),
                  projectId, materialRequestId: requestId,
                  boqItemId: fresh.boqItemId || null,
                  date, qtyUsed, wastageQty,
                  note: str(payload.note) || str(payload.notes) || null,
                  photoUrl,
                  postedBy: actor.name,
                  idempotencyKey,
                },
              });
              const updated = await tx.projectMaterialRequest.update({
                where: { id: requestId },
                data: { qtyUsed: Math.round((fq.qtyUsed + qtyUsed + wastageQty) * 1000) / 1000 },
              });
              return { usage, updated };
            });
          } catch (e: any) {
            if (e?.code === "P2002" && idempotencyKey) {
              const existing = await db.projectMaterialUsage.findFirst({ where: { idempotencyKey } }).catch(() => null);
              if (existing) return respond(request, { usage: existing, duplicate: true });
            }
            return err(e?.message || "Daily usage failed.", typeof e?.status === "number" ? e.status : 400, { code: e?.code || "USAGE" });
          }
          const uq = materialQuantities(result.updated);
          await logEvent(project, action, actor, `Daily usage ${pktDateString(date)}: used ${qtyUsed}${wastageQty ? ` + wastage ${wastageQty}` : ""} ${request.unit || ""} — ${request.title} (on site now ${uq.qtyOnSite})`);
          return respond(result.updated, { usage: result.usage });
        }

        // ---- MIR approves the USED qty ------------------------------
        if (action === "material_mir") {
          if (!has("projects.documents_approve") && !managePmAm) return permissionDenied(actor, "projects.documents_approve (or be PM/AM)");
          const approve = payload.decision !== "reject" && payload.approve !== false;
          if (!approve) {
            const reason = str(payload.notes) || str(payload.mirNotes) || str(payload.reason) || str(payload.note);
            if (!reason) return err("A reason is required to reject the MIR (notes). Material stays delivered, not installed.", 400);
            if (!["delivered", "partially_issued"].includes(request.status) || request.mirStatus === "approved") {
              return err(`MIR cannot be rejected from status '${request.status}' / MIR '${request.mirStatus}'. Installed material stays installed.`, 400);
            }
            if (request.mirStatus === "rejected" && !request.mirSignedUrl) {
              return err("MIR is already rejected. Return the material to store/supplier, or submit a corrected signed MIR for re-inspection.", 409, { code: "MIR_ALREADY_REJECTED" });
            }
            const claim = await db.projectMaterialRequest.updateMany({
              where: { id: requestId, status: { in: ["delivered", "partially_issued"] }, mirStatus: { not: "approved" } },
              data: { mirStatus: "rejected", mirSignedUrl: null },
            });
            if (claim.count !== 1) return err("Material state changed (already installed/returned). Refresh and retry.", 409);
            const updated = await db.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
            await logEvent(project, action, actor, `MIR rejected: ${request.title} — ${reason}. Material not installed; return it or submit a corrected MIR.`);
            return respond(updated, { mirRejectionReason: reason });
          }
          if (request.mirStatus === "approved" && request.status === "installed") return err("MIR is already approved and material installed.", 400);
          if (!["delivered", "partially_issued"].includes(request.status) || !request.signedDcUrl || !(q0.qtyDelivered > 0.0001)) {
            return err("MIR approval needs delivered material with a signed DC first.", 400);
          }
          const mirSignedUrl = str(payload.mirSignedUrl) || request.mirSignedUrl || "";
          if (str(payload.mirSignedUrl)) {
            const mirError = await validateEvidenceRef(mirSignedUrl, ctx, { officeOnBehalf: true, allowPdf: true });
            if (mirError) return err(mirError, 400, { code: "EVIDENCE_INVALID" });
          }
          if (!mirSignedUrl) {
            return err(
              request.mirStatus === "rejected"
                ? "MIR was rejected — upload a corrected signed MIR (mirSignedUrl) before re-approving, or return the material to store/supplier."
                : "Signed MIR is required (mirSignedUrl).",
              400,
              { code: "MIR_SIGNED_REQUIRED" }
            );
          }
          if (mirSignedUrl && !isSignedFileUrl(mirSignedUrl) && !str(payload.mirSignedUrl)) {
            return err("Signed MIR must be an uploaded image/PDF file or an https URL.", 400, { code: "MIR_SIGNED_INVALID" });
          }
          // MIR certifies what was actually used/installed, not the
          // whole issued qty — the remainder stays returnable.
          const mirQty = payload.mirQty === undefined && payload.installedQty === undefined
            ? q0.qtyUsed
            : num(payload.mirQty ?? payload.installedQty);
          if (!(mirQty > 0.0001)) {
            return err("MIR needs a used/installed qty: post daily usage first, or send mirQty for the qty being certified as installed.", 400, { code: "MIR_QTY_REQUIRED" });
          }
          if (mirQty > q0.qtyDelivered - q0.qtyReturned + 0.0001) {
            return err(`MIR qty ${mirQty} exceeds delivered-not-returned qty (${Math.round((q0.qtyDelivered - q0.qtyReturned) * 1000) / 1000} ${request.unit || ""}).`, 400);
          }
          let updated: any;
          try {
            updated = await db.$transaction(async (tx: any) => {
              await advisoryLock(tx, `project_material:${requestId}`);
              const fresh = await tx.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
              if (!fresh || !["delivered", "partially_issued"].includes(fresh.status) || fresh.mirStatus === "approved") {
                throw Object.assign(new Error("Material state changed (already installed/returned). Refresh and retry."), { status: 409 });
              }
              const fq = materialQuantities(fresh);
              const nextUsed = Math.max(fq.qtyUsed, mirQty);
              const next = { ...fresh, qtyUsed: nextUsed };
              return tx.projectMaterialRequest.update({
                where: { id: requestId },
                data: {
                  mirStatus: "approved",
                  mirSignedUrl,
                  mirSignedBy: actor.name,
                  mirSignedAt: new Date(),
                  ...(str(payload.signedByName) ? { signedByName: str(payload.signedByName) } : {}),
                  qtyUsed: nextUsed,
                  status: deriveMaterialStatus(fresh.status, materialQuantities(next), { mirApproved: true }),
                },
              });
            });
          } catch (e: any) {
            return err(e?.message || "MIR approval failed.", typeof e?.status === "number" ? e.status : 400);
          }
          const uq = materialQuantities(updated);
          await logEvent(project, action, actor, `MIR approved for used qty ${mirQty} ${request.unit || ""}: ${request.title} (remaining on site ${uq.qtyOnSite} to return)`);
          return respond(updated, { mirQty });
        }

        // ---- Final return: request -> store confirms ----------------
        // Shared confirm: restock + GL only on store confirmation.
        const confirmReturnRow = async (returnRowId: string) => {
          return db.$transaction(async (tx: any) => {
            await advisoryLock(tx, `project_material:${requestId}`);
            const fresh = await tx.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
            const row = await tx.projectMaterialReturn.findFirst({ where: { id: returnRowId, materialRequestId: requestId } });
            if (!fresh || !row) throw Object.assign(new Error("Material return not found."), { status: 404 });
            if (row.status !== "requested") {
              throw Object.assign(new Error(`Return is already '${row.status}'; it cannot be confirmed again.`), { status: 409 });
            }
            const fq = materialQuantities(fresh);
            const returnableNow = Math.round((fq.qtyIssued - fq.qtyUsed - fq.qtyReturned) * 1000) / 1000;
            if (num(row.qty) > returnableNow + 0.0001) {
              throw Object.assign(new Error(`Return qty ${num(row.qty)} exceeds returnable material (${returnableNow} ${fresh.unit || ""}: issued ${fq.qtyIssued}, used ${fq.qtyUsed}, already returned ${fq.qtyReturned}).`), { status: 409 });
            }
            let returnLedgerId: string | null = null;
            let restockQty = 0;
            if (fresh.productId && num(fresh.stockQty) > 0.0001) {
              restockQty = Math.min(num(row.qty), num(fresh.stockQty));
              const product = await tx.product.findUnique({ where: { id: fresh.productId } });
              if (!product) throw new Error("Returned product no longer exists in inventory; cannot restock.");
              await tx.product.update({ where: { id: product.id }, data: { stockQuantity: { increment: restockQty } } });
              const ledger = await tx.stockLedger.create({
                data: { productId: product.id, qty: restockQty, direction: "in", refType: "project_dc_return", refId: requestId, notes: `Project material return ${fresh.dcNumber || ""}: ${fresh.title} (${project.projectNumber})` },
              });
              returnLedgerId = ledger.id;
              const unitCost = num(fresh.stockUnitCost) > 0 ? num(fresh.stockUnitCost) : num(product.costPrice);
              const value = round2(restockQty * unitCost);
              if (value > 0) {
                const [assetAccount, cogsAccount] = await Promise.all([
                  InventoryService.stockAccountFor(tx as any, product, "inventory_return_asset"),
                  AccountMappingService.resolveAccount({ transactionType: "inventory_return_cogs", prismaClient: tx }),
                ]);
                await AccountsPostingService.post({
                  memo: `Project material return restock ${restockQty}x ${product.name} (${project.projectNumber})`,
                  refType: "inventory_return", refId: ledger.id, postedBy: actor.name,
                  lines: [
                    { accountId: assetAccount.id, debit: value, credit: 0 },
                    { accountId: cogsAccount.id, debit: 0, credit: value },
                  ],
                  tx,
                });
              }
            }
            const confirmedRow = await tx.projectMaterialReturn.update({
              where: { id: row.id },
              data: {
                status: "confirmed",
                confirmedBy: actor.name,
                confirmedAt: new Date(),
                returnLedgerId,
                restockedQty: restockQty,
              },
            });
            const nextReturned = Math.round((fq.qtyReturned + num(row.qty)) * 1000) / 1000;
            const next = { ...fresh, qtyReturned: nextReturned };
            const updated = await tx.projectMaterialRequest.update({
              where: { id: requestId },
              data: {
                qtyReturned: nextReturned,
                stockQty: Math.max(0, Math.round((num(fresh.stockQty) - restockQty) * 1000) / 1000),
                ...(returnLedgerId ? { returnLedgerId } : {}),
                returnNote: fresh.returnNote ? `${fresh.returnNote}; Returned ${num(row.qty)} ${fresh.unit || ""} — ${row.note || ""}` : `Returned ${num(row.qty)} ${fresh.unit || ""} — ${row.note || ""}`,
                status: deriveMaterialStatus(fresh.status, materialQuantities(next), { mirApproved: fresh.mirStatus === "approved" }),
              },
            });
            return { updated, confirmedRow, restockQty };
          }, { maxWait: 10000, timeout: 30000 });
        };

        if (action === "material_return_request" || action === "material_return") {
          const storeSide = has("projects.delivery_order") || managePmAm;
          if (!storeSide && !isSupervisor(ctx, project)) {
            return permissionDenied(actor, "projects.delivery_order (or be PM/AM/supervisor)");
          }
          if (!["issued", "purchased", "delivered", "partially_issued", "installed"].includes(request.status)) {
            return err(`Material cannot be returned from status '${request.status}'.`, 400);
          }
          const returnNote = str(payload.returnNote) || str(payload.notes) || str(payload.note);
          if (!returnNote) return err("A return note (condition / reason) is required.", 400);
          const photoUrl = str(payload.photoUrl) || str(payload.returnPhotoUrl) || null;
          if (photoUrl) {
            const photoError = await validateEvidenceRef(photoUrl, ctx, { officeOnBehalf: managePmAm, allowPdf: false });
            if (photoError) return err(photoError, 400, { code: "EVIDENCE_INVALID" });
          }
          const idempotencyKey = str(payload.idempotencyKey) || null;
          // M-5 lock (pass4-08, proven live): pending-qty cap was
          // computed outside any lock, so dual return requests both
          // landed (pending 20 vs issued 10). Serialize on the same
          // project_material lock as confirm/issue and re-read inside.
          const returnResult = await db.$transaction(async (tx: any) => {
            await advisoryLock(tx, `project_material:${requestId}`);
            const fresh = await tx.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
            if (!fresh) throw Object.assign(new Error("Material request not found."), { status: 404 });
            if (!["issued", "purchased", "delivered", "partially_issued", "installed"].includes(fresh.status)) {
              throw Object.assign(new Error(`Material cannot be returned from status '${fresh.status}'.`), { status: 400 });
            }
            if (idempotencyKey) {
              const existing = await tx.projectMaterialReturn.findFirst({ where: { idempotencyKey } }).catch(() => null);
              if (existing) {
                if (existing.materialRequestId !== requestId)
                  throw Object.assign(new Error("idempotencyKey already used for another material request."), { status: 409 });
                return { returnRow: existing, duplicate: true, returnQty: num(existing.qty) };
              }
            }
            const fq = materialQuantities(fresh);
            const pendingReturns = await tx.projectMaterialReturn.findMany({
              where: { materialRequestId: requestId, status: "requested" },
              select: { qty: true },
            }).catch(() => []);
            const pendingQty = Math.round(pendingReturns.reduce((s: number, r: any) => s + num(r.qty), 0) * 1000) / 1000;
            // Returnable = issued - used - returned - pending.
            const returnable = Math.round((fq.qtyIssued - fq.qtyUsed - fq.qtyReturned - pendingQty) * 1000) / 1000;
            const returnQty = payload.returnQty === undefined || payload.returnQty === null || payload.returnQty === ""
              ? returnable
              : num(payload.returnQty);
            if (!isSaneQty(payload.returnQty ?? returnQty) || !(returnQty > 0) || returnQty > returnable + 0.0001) {
              throw Object.assign(
                new Error(`returnQty must be greater than zero and no more than the remaining returnable (${returnable} ${fresh.unit || ""} = issued ${fq.qtyIssued} - used ${fq.qtyUsed} - returned ${fq.qtyReturned}${pendingQty ? ` - pending return ${pendingQty}` : ""}).`),
                { status: 409, code: "RETURN_QTY_EXCEEDS" }
              );
            }
            const returnRow = await tx.projectMaterialReturn.create({
              data: {
                id: crypto.randomUUID(),
                projectId, materialRequestId: requestId,
                qty: returnQty, status: "requested",
                note: returnNote, photoUrl,
                requestedBy: actor.name,
                idempotencyKey,
              },
            });
            return { returnRow, duplicate: false, returnQty };
          }, { maxWait: 10000, timeout: 30000 }).catch((e: any) => {
            if (typeof e?.status === "number") return { __error: err(e.message, e.status, e.code ? { code: e.code } : {}) };
            throw e;
          });
          if ((returnResult as any)?.__error) return (returnResult as any).__error;
          const { returnRow, returnQty } = returnResult as any;
          if ((returnResult as any).duplicate) {
            return respond(request, { returnRow, duplicate: true, returnRequested: returnRow.status === "requested" });
          }
          // Supervisor-raised returns wait for store receipt. A store/
          // PM/AM caller using the legacy single-step action IS the
          // receipt confirmation, so it confirms immediately.
          const directConfirm = action === "material_return" && storeSide && !(isSupervisor(ctx, project) && !managePmAm && !has("projects.delivery_order"));
          if (!directConfirm) {
            await logEvent(project, action, actor, `Material return requested (${returnQty} ${request.unit || ""}, awaiting store receipt): ${request.title} — ${returnNote}`);
            return respond(request, { returnRow, returnRequested: true, returnedQty: returnQty });
          }
          try {
            const { updated, confirmedRow, restockQty } = await confirmReturnRow(returnRow.id);
            await logEvent(project, action, actor, `Material returned to store (${returnQty} ${request.unit || ""}, restocked ${restockQty}): ${request.title} — ${returnNote}`);
            return respond(updated, { returnRow: confirmedRow, restocked: restockQty > 0, returnedQty: returnQty });
          } catch (e: any) {
            return err(e?.message || "Material return failed.", typeof e?.status === "number" ? e.status : 400, { code: "STOCK_RETURN" });
          }
        }

        if (action === "material_return_confirm") {
          if (!has("projects.delivery_order") && !managePmAm) {
            return permissionDenied(actor, "projects.delivery_order (store confirms receipt, or PM/AM)");
          }
          const returnId = str(payload.returnId || payload.materialReturnId);
          const row = returnId
            ? await db.projectMaterialReturn.findFirst({ where: { id: returnId, materialRequestId: requestId } }).catch(() => null)
            : await db.projectMaterialReturn.findFirst({ where: { materialRequestId: requestId, status: "requested" }, orderBy: { createdAt: "asc" } }).catch(() => null);
          if (!row) return err("No pending material return to confirm for this request.", 404);
          if (row.status !== "requested") return err(`Return is already '${row.status}'.`, 409);
          if (payload.decision === "reject" || payload.approve === false) {
            const reason = str(payload.reason) || str(payload.note) || str(payload.notes);
            if (!reason) return err("A reason is required to reject a material return (condition / qty mismatch).", 400);
            const rejected = await db.projectMaterialReturn.update({
              where: { id: row.id },
              data: { status: "rejected", rejectReason: reason, confirmedBy: actor.name, confirmedAt: new Date() },
            });
            await logEvent(project, action, actor, `Material return rejected by store (${num(row.qty)} ${request.unit || ""}): ${request.title} — ${reason}`);
            return respond(request, { returnRow: rejected });
          }
          if (row.requestedBy && row.requestedBy === actor.name && !has("projects.manage")) {
            return err("The person who requested this return cannot confirm store receipt. Another storekeeper/PM/AM must confirm.", 403, { code: "SELF_CONFIRM" });
          }
          try {
            const { updated, confirmedRow, restockQty } = await confirmReturnRow(row.id);
            await logEvent(project, action, actor, `Store confirmed material return (${num(row.qty)} ${request.unit || ""}, restocked ${restockQty}): ${request.title}`);
            return respond(updated, { returnRow: confirmedRow, restocked: restockQty > 0, returnedQty: num(row.qty) });
          } catch (e: any) {
            return err(e?.message || "Material return confirmation failed.", typeof e?.status === "number" ? e.status : 400, { code: "STOCK_RETURN" });
          }
        }

        // ---- Variance sign-off (issued <> used + returned) ----------
        if (action === "material_variance_approve") {
          if (!managePmAm) return permissionDenied(actor, "projects.manage (or be PM/AM — variance sign-off)");
          const note = str(payload.note) || str(payload.varianceNote) || str(payload.notes);
          if (!note) return err("A variance note explaining the difference (loss / damage / measurement) is required.", 400, { code: "NOTE_REQUIRED" });
          if (!(q0.qtyIssued > 0.0001)) return err("Variance sign-off needs issued material.", 400);
          if (q0.reconciled) return err("This material already reconciles (issued = used + returned); no variance sign-off needed.", 409);
          // Variance guards (pass4-08 M-5 sibling): an early sign-off
          // permanently waived completion reconciliation. Refuse while
          // a return is still pending store confirmation, before the
          // material is delivered/installed, or when already approved.
          if (request.varianceApprovedAt) return err("Variance was already approved for this material — the sign-off is part of the record and cannot be overwritten.", 409);
          if (!["issued", "delivered", "partially_issued", "installed", "returned"].includes(request.status)) {
            return err(`Variance sign-off needs delivered/installed material (current status '${request.status}').`, 409);
          }
          const pendingReturn = await db.projectMaterialReturn.findFirst({
            where: { materialRequestId: requestId, status: "requested" }, select: { id: true, qty: true },
          }).catch(() => null);
          if (pendingReturn) {
            return err(`A return of ${num(pendingReturn.qty)} ${request.unit || ""} is still pending store confirmation — confirm or reject it before variance sign-off, so the variance is computed on final quantities.`, 409, { code: "RETURN_PENDING" });
          }
          const updated = await db.projectMaterialRequest.update({
            where: { id: requestId },
            data: { varianceNote: note, varianceApprovedBy: actor.name, varianceApprovedAt: new Date() },
          });
          await logEvent(project, action, actor, `Material variance approved (issued ${q0.qtyIssued}, used ${q0.qtyUsed}, returned ${q0.qtyReturned} ${request.unit || ""}): ${request.title} — ${note}`);
          return respond(updated);
        }

        return err(`Unknown material action '${action}'.`, 400);
      }

      // -----------------------------------------------------------------
      case "daily_progress_post": {
        // Auditor hard read-only (pass4-02 P2): view_all made the
        // member test pass for a plain daily post.
        if (actor.role === "auditor") {
          return err("Auditor is read-only — daily progress cannot be posted.", 403, { code: "AUDITOR_READ_ONLY" });
        }
        // Outsider gate (fix2-A E1): projects.tasks / manage alone do
        // not post by ID on a project the actor cannot see. Own =
        // creator/member/seat/view-all (actorOwnsThisProject, which
        // also covers PM/AM/supervisor/engineer/team via seats/team).
        const member = isSupervisor(ctx, project) || (await isTeamMember(ctx, projectId)) || (await actorOwnsThisProject());
        if (!member) return err("This project is not one of yours (not your inquiry or assigned team), so daily progress is hidden in own-only visibility.", 403, { code: "VISIBILITY_OWN_ONLY" });
        if (!siteWorkStarted(project.stage)) return err(SITE_WORK_NOT_STARTED, 409, { code: "WRONG_STAGE" });
        if (["billed", "closed", "warranty"].includes(project.stage) || project.completionStatus === "billed") {
          return err(`Daily progress cannot be posted at stage '${project.stage}' — execution writes are frozen after billing.`, 409, { code: "STAGE_FROZEN" });
        }
        const workDone = str(payload.workDone) || str(payload.note);
        if (!workDone) return err("workDone is required.", 400);
        if (workDone.length > 4000) return err("workDone is too long (max 4000 characters).", 400);
        const problems = str(payload.problems) || null;
        if (problems && problems.length > 2000) return err("problems is too long (max 2000 characters).", 400);
        // Completion % and BOQ quantities are supervisor-only (manage/PM
        // may correct). Team members post work done, problems and photos.
        const supervisorFigure = isSupervisor(ctx, project) || manageOrPM;
        const hasCompletion = payload.completionPercent !== undefined && payload.completionPercent !== null && payload.completionPercent !== "";
        // Per-BOQ-line qty done today (app daily report). Accept
        // boqQuantities/boqLines: [{ boqItemId, qtyDone }] or a single
        // qtyDone alongside boqItemId.
        const rawQuantities: any[] = Array.isArray(payload.boqQuantities)
          ? payload.boqQuantities
          : Array.isArray(payload.boqLines)
            ? payload.boqLines
            : payload.qtyDone !== undefined && payload.qtyDone !== null && payload.qtyDone !== "" && str(payload.boqItemId)
              ? [{ boqItemId: str(payload.boqItemId), qtyDone: payload.qtyDone }]
              : [];
        if ((hasCompletion || rawQuantities.length > 0) && !supervisorFigure) {
          return err("Only the supervisor can record completion percentage and BOQ quantities. Team members can post work done, problems and photos.", 403, { code: "SUPERVISOR_ONLY" });
        }
        // Percent: reject out-of-range / non-numeric instead of silently
        // clamping (150 -> 100, "abc" -> 0 hid real entry errors).
        let completionPercent: number | null = null;
        if (hasCompletion) {
          const pct = typeof payload.completionPercent === "number" || (typeof payload.completionPercent === "string" && payload.completionPercent.trim() !== "") ? Number(payload.completionPercent) : NaN;
          if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
            return err("completionPercent must be a number between 0 and 100.", 400);
          }
          completionPercent = round2(pct);
        }
        // Date is required (fix3-A, pass3-02 O1): empty/missing used to
        // silently date the post today PKT, mis-dating backdated reports.
        if (payload.date === undefined || payload.date === null || payload.date === "") {
          return err("date is required (YYYY-MM-DD, Pakistan time).", 400, { code: "DATE_REQUIRED" });
        }
        if (!parsePktDate(payload.date)) {
          return err("date must be a valid date (YYYY-MM-DD, Pakistan time).", 400);
        }
        const date = parsePktDate(payload.date) ?? pktTodayStart();
        if (isFuturePkt(date)) {
          return err("Daily progress cannot be dated in the future (Pakistan time).", 400);
        }
        const boqItemId = str(payload.boqItemId) || null;
        let boqItem: any = null;
        if (boqItemId) {
          boqItem = await prisma.bOQItem.findFirst({ where: { id: boqItemId, projectId } });
          if (!boqItem) return err("BOQ item not found on this project.", 404);
        }
        // Validate + normalise per-line quantities against this project.
        const quantities: Array<{ boqItemId: string; description: string; unit: string; qtyDone: number; item: any }> = [];
        const seenLines = new Set<string>();
        for (const raw of rawQuantities) {
          const lineId = str(raw?.boqItemId || raw?.id);
          const qtyRaw = raw?.qtyDone ?? raw?.qty ?? raw?.quantityDone;
          const qtyDone = typeof qtyRaw === "number" || (typeof qtyRaw === "string" && qtyRaw.trim() !== "") ? Number(qtyRaw) : NaN;
          if (!lineId) return err("Each BOQ quantity needs a boqItemId.", 400);
          if (seenLines.has(lineId)) return err("The same BOQ line appears twice in boqQuantities; combine it into one quantity.", 400);
          seenLines.add(lineId);
          if (!Number.isFinite(qtyDone) || qtyDone <= 0) {
            return err("BOQ qtyDone must be greater than zero for every line reported.", 400);
          }
          const item = lineId === boqItemId && boqItem
            ? boqItem
            : await prisma.bOQItem.findFirst({ where: { id: lineId, projectId } });
          if (!item) return err("BOQ item not found on this project.", 404);
          const remaining = round2(num(item.plannedQty) - num(item.completedQty));
          if (num(item.plannedQty) > 0 && qtyDone > remaining + 0.001) {
            return err(
              `'${item.description}' has only ${remaining} ${item.unit || ""} remaining of ${num(item.plannedQty)} planned (${num(item.completedQty)} already done). Report at most the remaining quantity, or revise the BOQ first.`,
              400,
              { code: "BOQ_QTY_OVERRUN" }
            );
          }
          quantities.push({ boqItemId: lineId, description: item.description, unit: item.unit || "", qtyDone: round2(qtyDone), item });
        }
        // Photos (slice23 P1-6): the app uploads files first and posts
        // `/api/mobile/photos/<uuid>` refs — those were rejected here
        // (only https/data passed), so every app progress photo failed.
        // Accept a real uploaded photo ref (exists + own upload), the ERP
        // web capped data-image upload, or an approved-host https URL.
        // Arbitrary typed URLs are fake evidence and are refused.
        let photos: string[] | null = null;
        if (payload.photos === undefined && Array.isArray(payload.photoUrls)) payload.photos = payload.photoUrls;
        if (payload.photos !== undefined && payload.photos !== null) {
          if (!Array.isArray(payload.photos)) return err("photos must be an array of photo urls.", 400);
          if (payload.photos.length > 10) return err("Maximum 10 photos per daily progress post.", 400);
          photos = [];
          for (const photo of payload.photos) {
            const url = str(photo);
            if (!url) return err("Each photo must be an uploaded photo.", 400);
            const photoError = await validateEvidenceRef(url, ctx, { officeOnBehalf: managePmAm });
            if (photoError) return err(photoError, 400, { code: "EVIDENCE_INVALID" });
            photos.push(url);
          }
          if (photos.length === 0) photos = null;
        }
        // Team present: normalise to [{ name }] / strings, bounded.
        let teamPresent: any = null;
        if ((payload.teamPresent === undefined || payload.teamPresent === null) && Array.isArray(payload.teamPresentIds)) {
          payload.teamPresent = payload.teamPresentIds.map((id: any) => ({ employeeId: str(id), name: str(id) }));
        }
        if (payload.teamPresent !== undefined && payload.teamPresent !== null) {
          if (!Array.isArray(payload.teamPresent)) return err("teamPresent must be an array of team member names.", 400);
          if (payload.teamPresent.length > 50) return err("teamPresent is too large (max 50 people).", 400);
          teamPresent = payload.teamPresent
            .map((entry: any) => (typeof entry === "string" ? { name: entry.trim() } : { employeeId: str(entry?.employeeId) || undefined, name: str(entry?.name) }))
            .filter((entry: any) => entry.name);
          if (teamPresent.length === 0) teamPresent = null;
          // Team-present must be the app attendance record (slice07 P1-5):
          // names/ids are checked against today's project punches when
          // punches exist; free-text absent people are refused.
          if (teamPresent) {
            const att = await siteAttendance(project, pktDateString(date));
            const presentIds = new Set(att.members.filter((m: any) => m.presentToday).map((m: any) => m.employeeId));
            const presentNames = new Set(att.members.filter((m: any) => m.presentToday).map((m: any) => String(m.name).trim().toLowerCase()));
            if (presentIds.size > 0) {
              const absent = teamPresent.filter((e: any) =>
                e.employeeId ? !presentIds.has(e.employeeId) : !presentNames.has(String(e.name).trim().toLowerCase()));
              if (absent.length) {
                return err(`Team present must match site attendance punches. Not punched in at site today: ${absent.map((e: any) => e.name).join(", ")}.`, 400, { code: "TEAM_PRESENT_MISMATCH" });
              }
            }
          }
        } else {
          const att = await siteAttendance(project, pktDateString(date)).catch(() => null);
          const present = att?.members.filter((m: any) => m.presentToday) || [];
          if (present.length) teamPresent = present.map((m: any) => ({ employeeId: m.employeeId, name: m.name }));
        }
        const hiddenWork = payload.hiddenWork === true || payload.requestWir === true || payload.wirRequested === true;
        if (hiddenWork && !supervisorFigure && !managePmAm) {
          return err("Only the supervisor can request a WIR for hidden work.", 403, { code: "SUPERVISOR_ONLY" });
        }
        // Hidden work cannot be closed (100% / full BOQ qty) before WIR
        // approval, and a BOQ line with WIR requested/rejected cannot
        // be completed.
        const completingLineIds = new Set<string>();
        if (completionPercent !== null && completionPercent >= 100 && boqItemId) completingLineIds.add(boqItemId);
        for (const q of quantities) {
          if (num(q.item.plannedQty) > 0 && num(q.item.completedQty) + q.qtyDone >= num(q.item.plannedQty) - 0.001) {
            completingLineIds.add(q.boqItemId);
          }
        }
        const completingOverall = completionPercent !== null && completionPercent >= 100;
        if (completingOverall || completingLineIds.size > 0) {
          if (hiddenWork) {
            return err("Hidden work cannot be marked 100% / closed until its WIR is approved. Post progress below 100% with requestWir, get WIR approved, then complete it.", 400, { code: "WIR_GATE" });
          }
          if (completingOverall && !boqItemId) {
            const anyWir = await db.projectDailyProgress.findFirst({
              where: { projectId, wirStatus: { in: ["requested", "rejected"] } },
              select: { id: true, wirStatus: true },
            });
            if (anyWir) {
              return err(`This project has a WIR '${anyWir.wirStatus}' — hidden work cannot be marked 100% until WIR is approved.`, 400, { code: "WIR_GATE" });
            }
          }
          for (const lineId of completingLineIds) {
            const openWir = await db.projectDailyProgress.findFirst({
              where: { projectId, boqItemId: lineId, wirStatus: { in: ["requested", "rejected"] } },
              select: { id: true, wirStatus: true },
            });
            if (openWir) {
              return err(`This BOQ line has a WIR '${openWir.wirStatus}' — hidden work cannot be completed until WIR is approved.`, 400, { code: "WIR_GATE" });
            }
          }
        }
        // Store the post and roll quantities / % into BOQ completedQty
        // atomically, so a failed rollup never leaves a phantom report.
        // BOQ qty race (pass4-02 P2): concurrent qty1+qty1 against
        // planned 1 both landed (completed capped, delete rollback
        // then corrupted). Lock each BOQ line, re-read remaining
        // inside, refuse the loser 409 BOQ_QTY_OVERRUN.
        const progressResult = await prisma.$transaction(async (tx: any) => {
          const lockLineIds = [...new Set([...quantities.map((q) => q.boqItemId), ...(boqItem ? [boqItem.id] : [])])].sort();
          for (const lineId of lockLineIds) await advisoryLock(tx, `project_boq_qty:${lineId}`);
          const freshById = new Map<string, any>();
          for (const q of quantities) {
            const fresh = await tx.bOQItem.findFirst({ where: { id: q.boqItemId, projectId } });
            if (!fresh) throw Object.assign(new Error("BOQ item not found on this project."), { status: 404 });
            freshById.set(q.boqItemId, fresh);
            const remaining = round2(num(fresh.plannedQty) - num(fresh.completedQty));
            if (num(fresh.plannedQty) > 0 && q.qtyDone > remaining + 0.001) {
              throw Object.assign(
                new Error(`'${fresh.description}' has only ${remaining} ${fresh.unit || ""} remaining of ${num(fresh.plannedQty)} planned (${num(fresh.completedQty)} already done). Report at most the remaining quantity, or revise the BOQ first.`),
                { status: 409, code: "BOQ_QTY_OVERRUN" }
              );
            }
          }
          let freshBoqItem: any = null;
          if (boqItem) {
            freshBoqItem = freshById.get(boqItem.id) ||
              await tx.bOQItem.findFirst({ where: { id: boqItem.id, projectId } });
          }
          const created = await tx.projectDailyProgress.create({
            data: {
              projectId, date, boqItemId, workDone, completionPercent,
              boqQuantities: quantities.length
                ? quantities.map(({ boqItemId: id, description, unit, qtyDone }) => ({ boqItemId: id, description, unit, qtyDone }))
                : null,
              teamPresent,
              problems,
              photos,
              wirStatus: hiddenWork ? "requested" : "none",
              hiddenWork,
              wirRequestedBy: hiddenWork ? actor.name : null,
              postedBy: actor.name,
            },
          });
          for (const q of quantities) {
            const fresh = freshById.get(q.boqItemId);
            await tx.bOQItem.update({
              where: { id: q.boqItemId },
              data: { completedQty: round2(num(fresh.completedQty) + q.qtyDone) },
            });
          }
          // Supervisor % on a single BOQ line rolls up too, but never
          // lowers completedQty (a corrected lower % is a report fix,
          // not negative work) and never double-counts a qty line.
          if (boqItem && freshBoqItem && completionPercent !== null && num(freshBoqItem.plannedQty) > 0 && !quantities.some((q) => q.boqItemId === boqItem.id)) {
            const rolled = round2((num(freshBoqItem.plannedQty) * completionPercent) / 100);
            if (rolled > num(freshBoqItem.completedQty)) {
              await tx.bOQItem.update({ where: { id: boqItem.id }, data: { completedQty: rolled } });
            }
          }
          return created;
        }, { maxWait: 10000, timeout: 30000 }).catch((e: any) => {
          if (typeof e?.status === "number") return { __error: err(e.message, e.status, e.code ? { code: e.code } : {}) };
          throw e;
        });
        if ((progressResult as any)?.__error) return (progressResult as any).__error;
        return NextResponse.json(progressResult, { status: 201 });
      }

      case "daily_progress_update":
      case "daily_progress_edit":
      case "daily_progress_delete": {
        // Correction path for a wrong daily post (QA D8). Poster,
        // supervisor, PM/AM or manage may correct; figures (%/BOQ
        // quantities) stay supervisor/PM/manage. BOQ completedQty is
        // rolled back/re-applied by delta so edits never double-count.
        // A WIR-approved post is inspection evidence: locked.
        if (actor.role === "auditor") {
          return err("Auditor is read-only — daily progress cannot be edited or deleted.", 403, { code: "AUDITOR_READ_ONLY" });
        }
        const progressId = str(payload.progressId || payload.dailyProgressId);
        if (!progressId) return err("progressId is required.", 400);
        // Foreign-project caller + invalid progressId must be 403, not
        // 404 existence leak (pass4-06 P3): non-members never reach the
        // post lookup. Members/poster keep the precise gate below.
        {
          const member = isPM(ctx, project) || isAM(ctx, project) || isSupervisor(ctx, project) ||
            (await isTeamMember(ctx, projectId)) || (await actorOwnsThisProject());
          if (!member) {
            return err("Only the poster, Project Manager, Assistant Manager or supervisor can edit or delete this daily progress post.", 403, { code: "DAILY_POST_OWNER_ONLY" });
          }
        }
        const existing = await db.projectDailyProgress.findFirst({ where: { id: progressId, projectId } });
        if (!existing) return err("Daily progress post not found on this project.", 404);
        const mine = !!existing.postedBy && existing.postedBy === actor.name;
        // Poster + PM/AM/supervisor seat ONLY (fix3-A, pass3-02 D1):
        // bare own/member (seated engineer/team member, creator manager)
        // used to rewrite/delete another member's post incl. BOQ qty.
        if (!isPM(ctx, project) && !isAM(ctx, project) && !isSupervisor(ctx, project) && !mine) {
          return err("Only the poster, Project Manager, Assistant Manager or supervisor can edit or delete this daily progress post.", 403, { code: "DAILY_POST_OWNER_ONLY" });
        }
        if (["billed", "closed", "warranty"].includes(project.stage) || project.completionStatus === "billed") {
          return err(`Daily progress cannot be changed at stage '${project.stage}' — execution writes are frozen after billing.`, 409, { code: "STAGE_FROZEN" });
        }
        if (existing.wirStatus === "approved") {
          return err("This post has an approved WIR and is inspection evidence — it cannot be edited or deleted. Post a correcting update instead.", 409, { code: "WIR_APPROVED_LOCKED" });
        }
        const oldQuantities: Array<{ boqItemId: string; qtyDone: number }> = (
          Array.isArray(existing.boqQuantities) ? existing.boqQuantities : []
        )
          .filter((q: any) => q?.boqItemId && num(q.qtyDone) > 0)
          .map((q: any) => ({ boqItemId: String(q.boqItemId), qtyDone: round2(num(q.qtyDone)) }));
        const applyQtyDeltas = async (tx: any, deltas: Map<string, number>) => {
          // Same BOQ-line lock as daily post, so edit/delete rollback
          // cannot interleave with a concurrent post (pass4-02 P2).
          for (const lineId of [...deltas.keys()].sort()) await advisoryLock(tx, `project_boq_qty:${lineId}`);
          for (const [lineId, delta] of deltas) {
            if (!delta) continue;
            const item = await tx.bOQItem.findFirst({ where: { id: lineId, projectId } });
            if (!item) throw new Error("BOQ item not found on this project.");
            const next = round2(num(item.completedQty) + delta);
            if (next < -0.001) throw new Error(`Correction would take '${item.description}' completed qty below zero.`);
            if (num(item.plannedQty) > 0 && next > num(item.plannedQty) + 0.001) {
              throw new Error(`Correction would take '${item.description}' to ${next} of ${num(item.plannedQty)} planned. Report at most the planned quantity, or revise the BOQ first.`);
            }
            await tx.bOQItem.update({ where: { id: lineId }, data: { completedQty: Math.max(0, next) } });
          }
        };
        if (action === "daily_progress_delete") {
          try {
            await prisma.$transaction(async (tx: any) => {
              await applyQtyDeltas(tx, new Map(oldQuantities.map((q) => [q.boqItemId, -q.qtyDone])));
              await tx.projectDailyProgress.delete({ where: { id: progressId } });
            });
          } catch (e: any) {
            return err(e.message || "Daily progress delete failed.", 400);
          }
          await logEvent(project, action, actor, `Daily progress deleted (${existing.date ? String(existing.date).slice(0, 10) : ""}): ${String(existing.workDone).slice(0, 120)}`);
          return NextResponse.json({ success: true, deletedId: progressId });
        }
        const supervisorFigure = isSupervisor(ctx, project) || manageOrPM;
        const touchesFigures =
          payload.completionPercent !== undefined || payload.boqQuantities !== undefined || payload.boqLines !== undefined;
        if (touchesFigures && !supervisorFigure) {
          return err("Only the supervisor (or PM/manage) can correct completion percentage and BOQ quantities.", 403, { code: "SUPERVISOR_ONLY" });
        }
        const data: any = {};
        if (payload.workDone !== undefined || payload.note !== undefined) {
          const workDone = str(payload.workDone) || str(payload.note);
          if (!workDone) return err("workDone is required.", 400);
          if (workDone.length > 4000) return err("workDone is too long (max 4000 characters).", 400);
          data.workDone = workDone;
        }
        if (payload.problems !== undefined) {
          const problems = str(payload.problems) || null;
          if (problems && problems.length > 2000) return err("problems is too long (max 2000 characters).", 400);
          data.problems = problems;
        }
        if (payload.date !== undefined) {
          const date = parsePktDate(payload.date);
          if (!date) return err("date must be a valid date.", 400);
          if (isFuturePkt(date)) return err("Daily progress cannot be dated in the future (Pakistan time).", 400);
          data.date = date;
        }
        if (payload.boqItemId !== undefined) {
          const boqItemId = str(payload.boqItemId) || null;
          if (boqItemId) {
            const item = await prisma.bOQItem.findFirst({ where: { id: boqItemId, projectId }, select: { id: true } });
            if (!item) return err("BOQ item not found on this project.", 404);
          }
          data.boqItemId = boqItemId;
        }
        if (payload.completionPercent !== undefined) {
          if (payload.completionPercent === null || payload.completionPercent === "") {
            data.completionPercent = null;
          } else {
            const pct = typeof payload.completionPercent === "number" || (typeof payload.completionPercent === "string" && payload.completionPercent.trim() !== "") ? Number(payload.completionPercent) : NaN;
            if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
              return err("completionPercent must be a number between 0 and 100.", 400);
            }
            data.completionPercent = round2(pct);
          }
        }
        let newQuantities: Array<{ boqItemId: string; description: string; unit: string; qtyDone: number }> | null = null;
        const rawQuantities: any[] | null = Array.isArray(payload.boqQuantities)
          ? payload.boqQuantities
          : Array.isArray(payload.boqLines)
            ? payload.boqLines
            : null;
        if (rawQuantities) {
          newQuantities = [];
          const seenLines = new Set<string>();
          for (const raw of rawQuantities) {
            const lineId = str(raw?.boqItemId || raw?.id);
            const qtyRaw = raw?.qtyDone ?? raw?.qty ?? raw?.quantityDone;
            const qtyDone = typeof qtyRaw === "number" || (typeof qtyRaw === "string" && qtyRaw.trim() !== "") ? Number(qtyRaw) : NaN;
            if (!lineId) return err("Each BOQ quantity needs a boqItemId.", 400);
            if (seenLines.has(lineId)) return err("The same BOQ line appears twice in boqQuantities; combine it into one quantity.", 400);
            seenLines.add(lineId);
            if (!Number.isFinite(qtyDone) || qtyDone < 0) return err("BOQ qtyDone must be zero or greater for every line reported.", 400);
            const item = await prisma.bOQItem.findFirst({ where: { id: lineId, projectId } });
            if (!item) return err("BOQ item not found on this project.", 404);
            if (qtyDone > 0) {
              newQuantities.push({ boqItemId: lineId, description: item.description, unit: item.unit || "", qtyDone: round2(qtyDone) });
            }
          }
          data.boqQuantities = newQuantities.length ? newQuantities : null;
        }
        if (!Object.keys(data).length) return err("Nothing to update. Send workDone, problems, date, completionPercent or boqQuantities.", 400);
        try {
          const updated = await prisma.$transaction(async (tx: any) => {
            if (newQuantities) {
              const deltas = new Map<string, number>();
              for (const q of oldQuantities) deltas.set(q.boqItemId, round2((deltas.get(q.boqItemId) || 0) - q.qtyDone));
              for (const q of newQuantities) deltas.set(q.boqItemId, round2((deltas.get(q.boqItemId) || 0) + q.qtyDone));
              await applyQtyDeltas(tx, deltas);
            }
            return tx.projectDailyProgress.update({ where: { id: progressId }, data });
          });
          await logEvent(project, action, actor, `Daily progress corrected: ${String(updated.workDone).slice(0, 120)}`);
          return NextResponse.json(updated);
        } catch (e: any) {
          return err(e.message || "Daily progress update failed.", 400);
        }
      }

      case "wir_request":
      case "wir_decide": {
        const progressId = str(payload.dailyProgressId || payload.progressId);
        if (!progressId) return err("dailyProgressId is required.", 400);
        const progress = await db.projectDailyProgress.findFirst({ where: { id: progressId, projectId } });
        if (!progress) return err("Daily progress entry not found.", 404);
        if (action === "wir_request") {
          if (!managePmAm && !isSupervisor(ctx, project)) return permissionDenied(actor, "projects.manage' (or be PM/AM/supervisor");
          if (["billed", "closed", "warranty"].includes(project.stage) || project.completionStatus === "billed") {
            return err("WIR cannot be requested after the final bill.", 409, { code: "STAGE_FROZEN" });
          }
          if (!["none", "rejected"].includes(progress.wirStatus || "none")) {
            return err(`WIR cannot be requested from status '${progress.wirStatus}'. Approved/requested WIRs are not reset.`, 400);
          }
          const evidencePhotos = Array.isArray(progress.photos) ? [...progress.photos] : [];
          const suppliedPhoto = str(payload.photo) || str(payload.photoUrl);
          if (suppliedPhoto) {
            const wirPhotoError = await validateEvidenceRef(suppliedPhoto, ctx, { officeOnBehalf: managePmAm });
            if (wirPhotoError) return err(wirPhotoError, 400, { code: "EVIDENCE_INVALID" });
            if (!evidencePhotos.includes(suppliedPhoto)) evidencePhotos.push(suppliedPhoto);
          }
          if (!evidencePhotos.length) {
            return err("WIR needs photo evidence of the hidden work before closing — attach a photo to the progress post first.", 400, { code: "WIR_EVIDENCE" });
          }
          const updated = await db.projectDailyProgress.update({
            where: { id: progressId },
            data: { wirStatus: "requested", hiddenWork: true, photos: evidencePhotos, wirRequestedBy: actor.name, wirDecidedBy: null, wirDecidedAt: null, wirNotes: str(payload.wirNotes) || progress.wirNotes },
          });
          await logEvent(project, action, actor, "WIR requested");
          return NextResponse.json(updated);
        }
        if (!has("projects.documents_approve") && !managePmAm) return permissionDenied(actor, "projects.documents_approve' (or be PM/AM");
        if (progress.wirStatus !== "requested") return err(`WIR can only be decided from 'requested' (current: '${progress.wirStatus}').`, 400);
        if (((progress.postedBy && progress.postedBy === actor.name) || (progress.wirRequestedBy && progress.wirRequestedBy === actor.name)) && actor.role !== "admin") {
          return err("Segregation of duties: the person who posted/requested this WIR cannot decide it.", 403, { code: "SEGREGATION" });
        }
        if (!["approve", "reject"].includes(str(payload.decision)) && typeof payload.approve !== "boolean") {
          return err("decision must be explicitly 'approve' or 'reject'.", 400);
        }
        const approve = str(payload.decision) ? str(payload.decision) === "approve" : payload.approve === true;
        const updated = await db.projectDailyProgress.update({
          where: { id: progressId },
          data: { wirStatus: approve ? "approved" : "rejected", wirDecidedBy: actor.name, wirDecidedAt: new Date(), wirNotes: str(payload.wirNotes) || progress.wirNotes },
        });
        await logEvent(project, action, actor, `WIR ${approve ? "approved" : "rejected"}${!approve && progress.boqItemId ? ` — BOQ line ${progress.boqItemId} flagged wirRejected, rectify and re-request` : ""}`);
        return NextResponse.json({ ...updated, wirRejected: !approve });
      }

      // -----------------------------------------------------------------
      case "remind_daily_progress": {
        // Office nudge to the supervisor's phone when today's report is missing.
        if (!managePmAm) return permissionDenied(actor, "projects.manage' (or be PM/AM");
        if (project.stage !== "in_execution") return err("Daily reports are only needed while site work is running.", 409, { code: "STAGE_GATE" });
        if (!project.supervisorId) return err("Choose a supervisor for this project first.", 400);
        const recent = await db.projectStageEvent.findFirst({
          where: { projectId, action: "remind_daily_progress", createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) } },
        });
        if (recent) return err("A reminder was already sent in the last hour.", 409, { code: "ALREADY_REMINDED" });
        await MobilePushService.sendAppRequest({
          recipientId: project.supervisorId,
          senderName: actor.name || "Projects",
          senderRole: "manager",
          type: "GENERAL_MESSAGE",
          title: "Daily progress is missing",
          body: `Please add today's progress for ${project.name}.`,
          priority: "high",
          payload: { projectId },
        });
        await logEvent(project, action, actor, "Supervisor reminded to add today's progress");
        return NextResponse.json({ ok: true, message: "Reminder sent to the supervisor's app." });
      }

      case "report_work_completion": {
        // PDF order (slice15 P0-3): supervisor reports finished work
        // first; PM/AM then gets WCC/MIR/DC signed and submits.
        if (!managePmAm && !isSupervisor(ctx, project)) return permissionDenied(actor, "projects.manage (or be PM/AM/supervisor)");
        if (!["in_execution", "work_completed"].includes(project.stage) || ["submitted", "auditor_approved", "billed"].includes(project.completionStatus)) {
          return err(`Work completion cannot be reported at stage '${project.stage}' / completion '${project.completionStatus}'.`, 400);
        }
        const [repAssets, repPetty, repDocs, repMaterials] = await Promise.all([
          db.projectAssetCustody.findMany({ where: { projectId, status: { in: OPEN_CUSTODY_STATUSES } } }),
          db.projectPettyCashDay.findMany({ where: { projectId, status: { notIn: ["cleared", "claim_paid"] } } }),
          prisma.projectDocument.findMany({ where: { projectId } }),
          db.projectMaterialRequest.findMany({ where: { projectId } }),
        ]);
        const repMissing: string[] = [];
        if (repAssets.length) repMissing.push(`${repAssets.length} asset(s) not returned: ${repAssets.map((a: any) => a.assetName).join(", ")}`);
        if (repPetty.length) repMissing.push(`Petty cash not fully closed: ${repPetty.length} day(s) not cleared / claim paid`);
        const repCtx = await completionDocCtx(project, repDocs, repMaterials);
        repMissing.push(...documentGateMissing(repDocs, "completion", repCtx));
        if (repMissing.length) {
          return err("Work cannot be reported complete yet. Missing items listed.", 400, { code: "COMPLETION_REPORT_GATE", missing: repMissing });
        }
        const updated = await db.project.update({
          where: { id: projectId },
          data: { completionReportedBy: actor.name, completionReportedAt: new Date() },
        });
        await logEvent(project, action, actor, `Work reported complete by ${actor.name} — PM/AM to get WCC/MIR/DC signed and submit${str(payload.note) ? `: ${str(payload.note)}` : ""}`);
        return NextResponse.json({ ...updated, message: "Completion reported. PM/AM will get the WCC signed and submit work completion." });
      }

      case "update_completion_requirements": {
        if (!managePmAm) return permissionDenied(actor, "projects.manage (or be PM/AM)");
        const reason = str(payload.reason);
        const data: any = {};
        const map: Array<[string, string]> = [
          ["testsRequired", "completionTestsRequired"],
          ["snagRequired", "completionSnagRequired"],
          ["warrantyRequired", "completionWarrantyRequired"],
          ["feedbackRequired", "completionFeedbackRequired"],
        ];
        for (const [key, field] of map) {
          if (typeof payload[key] === "boolean") data[field] = payload[key];
        }
        if (!Object.keys(data).length) return err("Provide testsRequired / snagRequired / warrantyRequired / feedbackRequired.", 400);
        if (Object.values(data).includes(false) && !reason) {
          return err("Switching a completion requirement off needs a reason (logged).", 400, { code: "REASON_REQUIRED" });
        }
        const updated = await db.project.update({ where: { id: projectId }, data });
        await logEvent(project, action, actor, `Completion requirements ${JSON.stringify(data)}${reason ? ` — ${reason}` : ""}`);
        return NextResponse.json(updated);
      }

      case "submit_work_completion": {
        if (!managePmAm && !isSupervisor(ctx, project)) return permissionDenied(actor, "projects.manage (or be PM/AM/supervisor)");
        if (!["in_execution", "work_completed"].includes(project.stage) || ["submitted", "auditor_approved", "billed"].includes(project.completionStatus)) {
          return err(`Work completion cannot be submitted at stage '${project.stage}' / completion '${project.completionStatus}'.`, 400);
        }
        const [documents, materials, assets, pettyDays] = await Promise.all([
          prisma.projectDocument.findMany({ where: { projectId } }),
          db.projectMaterialRequest.findMany({ where: { projectId } }),
          db.projectAssetCustody.findMany({ where: { projectId, status: { in: OPEN_CUSTODY_STATUSES } } }),
          // Petty cash must be FULLY closed: only cleared (petty float) and
          // claim_paid (own pocket) days stop blocking completion.
          db.projectPettyCashDay.findMany({
            where: { projectId, status: { notIn: ["cleared", "claim_paid"] } },
          }),
        ]);
        const signedDoc = (kind: string) =>
          documents.some((d: any) => d.kind === kind && d.status === "approved" && (d.signedAt || d.signedByName) && d.url);
        const missing: string[] = [];
        if (!signedDoc("wcc")) missing.push("Signed WCC (work completion certificate) document");
        // Module 06 reconciliation gate: fully issued, signed DC,
        // MIR on the used qty, and issued = used + returned (or an
        // AM/PM-approved variance). Remaining on site blocks.
        for (const m of materials) {
          const blocker = materialCompletionBlocker(m);
          if (blocker) missing.push(blocker);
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
        missing.push(...(await openPettySlips(projectId)));
        {
          const progressRows = await db.projectDailyProgress.findMany({ where: { projectId } });
          missing.push(...wirBlockers(progressRows));
        }
        // Register documents (slice15/20): test subtypes, snag list +
        // signed closure, warranty certs + O&M, as-builts, signed
        // MIR/DC documents when no material row proves them.
        missing.push(...documentGateMissing(documents, "completion", await completionDocCtx(project, documents, materials)));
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
        if (!has("projects.audit_completion")) return permissionDenied(actor, "projects.audit_completion (auditor only)");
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
        if (!has("projects.audit_completion")) return permissionDenied(actor, "projects.audit_completion (auditor only)");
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
        const noteText = payload.notes !== undefined ? str(payload.notes) || null : existing.notes;
        if (status === "returned" && !noteText) {
          return err("A returned audit check needs a note saying what to fix.", 400, { code: "AUDIT_POINTS_REQUIRED" });
        }
        const updated = await db.projectAuditCheck.update({
          where: { id: existing.id },
          data: { status, notes: noteText, checkedBy: actor.name },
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
          if (!str(payload.notes)) {
            const returnedChecks = await db.projectAuditCheck.findMany({ where: { projectId, status: "returned" }, select: { label: true, notes: true } });
            if (!returnedChecks.length) {
              return err("Audit return must carry points to fix — add return notes or mark checklist items 'returned' with notes.", 400, { code: "AUDIT_POINTS_REQUIRED" });
            }
            payload.notes = returnedChecks.map((c: any) => `${c.label}: ${c.notes || "fix required"}`).join("; ");
          }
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
        if (project.completionSubmittedBy && project.completionSubmittedBy === actor.name && actor.role !== "admin") {
          return err("Segregation of duties: the completion submitter cannot clear their own audit.", 403, { code: "SEGREGATION" });
        }
        {
          const progressRows = await db.projectDailyProgress.findMany({ where: { projectId } });
          const blockers = wirBlockers(progressRows);
          if (blockers.length) {
            return err("Audit cannot be cleared while WIR is outstanding.", 400, { code: "WIR_GATE", missing: blockers });
          }
          // Defence in depth: completion documents must still be on
          // file at audit clearance (slice20 register gate).
          const docs = await prisma.projectDocument.findMany({ where: { projectId } });
          const mats = await db.projectMaterialRequest.findMany({ where: { projectId } });
          const docBlockers = documentGateMissing(docs, "audit_clear", {
            ...(await completionDocCtx(project, docs, mats)),
            requireFeedback: project.completionFeedbackRequired !== false,
            feedbackRecorded: !!project.feedbackAt,
          });
          if (docBlockers.length) {
            return err("Audit cannot be cleared until the completion documents are on file.", 400, { code: "DOCUMENT_GATE", missing: docBlockers });
          }
        }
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
        if (!managePmAm && !has("projects.feedback_record")) return permissionDenied(actor, "projects.manage (or be PM/AM, or hold projects.feedback_record)");
        if (!["work_completed", "audit", "billed", "warranty", "closed"].includes(project.stage)) {
          return err(`Client feedback is recorded at completion (stage: '${project.stage}').`, 409, { code: "WRONG_STAGE" });
        }
        const rating = Math.round(num(payload.feedbackRating ?? payload.rating));
        if (rating < 1 || rating > 5) return err("feedbackRating must be 1–5.", 400);
        const clientRep = str(payload.clientRepName) || str(payload.clientRep) || str(payload.signedByName);
        // Feedback form document (approved + file) or a form upload in
        // this call; client rep name required for a first recording.
        const feedbackDocs = await prisma.projectDocument.findMany({ where: { projectId, kind: "feedback" } });
        const hasForm = feedbackDocs.some((d: any) => d.status === "approved" && d.url);
        const formUrl = str(payload.feedbackFormUrl) || str(payload.formUrl);
        if (formUrl) {
          const formError = await validateEvidenceRef(formUrl, ctx, { officeOnBehalf: true, allowPdf: true });
          if (formError) return err(formError, 400, { code: "FEEDBACK_FORM_INVALID" });
        }
        if (project.completionFeedbackRequired !== false && !hasForm && !formUrl && !payload.force) {
          return err("Upload the signed client feedback form (Documents > Client Feedback, approved with file) or attach feedbackFormUrl when recording feedback.", 400, { code: "FEEDBACK_FORM_REQUIRED" });
        }
        if (!clientRep && !project.feedbackAt && !payload.force) {
          return err("Client representative name is required (clientRepName).", 400, { code: "CLIENT_REP_REQUIRED" });
        }
        if (formUrl) {
          await prisma.projectDocument.create({
            data: {
              projectId, kind: "feedback",
              title: `Client feedback form${clientRep ? ` — ${clientRep}` : ""} (${project.projectNumber})`,
              url: formUrl, status: "approved", uploadedBy: actor.name,
              signedByName: clientRep || null, signedAt: clientRep ? new Date() : null,
              signedRecordedBy: actor.name, stage: project.stage,
              notes: str(payload.feedbackNotes ?? payload.notes) || null,
            },
          }).catch(() => null);
        }
        // Close only when balance/retention actually received, defect
        // over, hisaab settled and no open warranty jobs (slice17/18).
        // Force-close needs its own reason + projects.manage.
        let stage = project.stage || "inquiry";
        let closeReason: string | null = null;
        if (["billed", "warranty"].includes(project.stage)) {
          const ledger = await computePartyLedger(project).catch(() => null);
          const retention = retentionOf(project);
          const retentionPaid = retention <= 0.01 || (ledger?.retentionPaid === true);
          const defectOpen = project.defectPeriodEnd && new Date(project.defectPeriodEnd).getTime() > Date.now();
          const openJobs = await db.job.count({
            where: { projectId, status: { notIn: ["CompletedPendingVerification", "Finalized", "Verified"] } },
          }).catch(() => 0);
          const balanceClear = !ledger || ledger.balanceReceivable <= 0.01;
          const canClose = retentionPaid && !defectOpen && project.hisaabStatus === "settled" && openJobs === 0 && balanceClear;
          if (canClose) { stage = "closed"; closeReason = "Balance and retention received, hisaab settled, no open warranty jobs"; }
          else if (payload.force) {
            if (!has("projects.manage")) return err("Force-close needs projects.manage.", 403);
            const forceReason = str(payload.forceReason);
            if (!forceReason) return err("Force-close needs its own forceReason (separate from feedback notes).", 400, { code: "FORCE_REASON_REQUIRED" });
            stage = "closed"; closeReason = `Force-close override: ${forceReason}`;
          }
        }
        const updated = await setStage(project, stage, action, actor, {
          feedbackRating: rating,
          feedbackNotes: str(payload.feedbackNotes ?? payload.notes) || null,
          feedbackAt: new Date(),
        }, `Client feedback ${rating}/5${clientRep ? ` by ${clientRep}` : ""}${closeReason ? ` — ${closeReason}` : ""}`);
        return NextResponse.json({ ...updated, closed: stage === "closed", closeReason });
      }

      case "create_warranty_job": {
        if (!managePmAm && !has("projects.feedback_record")) return permissionDenied(actor, "projects.manage (or be PM/AM, or hold projects.feedback_record)");
        if (!project.customerId) return err("Project has no linked customer for the warranty job.", 400);
        if (!["billed", "closed", "warranty"].includes(String(project.stage))) {
          return err(`Warranty jobs can only be created after the final bill (stage: '${project.stage}').`, 400);
        }
        const complaint = str(payload.complaint) || str(payload.title) || str(payload.notes);
        const detail = str(payload.description);
        if (!complaint) return err("Complaint title is required.", 400, { code: "COMPLAINT_REQUIRED" });
        const forceReason = str(payload.forceReason) || (payload.force ? str(payload.notes) : "");
        const warrantyUntil = project.warrantyUntil ? new Date(project.warrantyUntil) : null;
        if (warrantyUntil && warrantyUntil.getTime() < Date.now() && !(payload.force && forceReason)) {
          return err(`Warranty expired on ${pktDateString(warrantyUntil)}. Pass force=true with a reason to create the job anyway.`, 400, { code: "WARRANTY_EXPIRED" });
        }
        const remarksHead = `[Project ${project.projectNumber} warranty] ${complaint}`;
        if (!payload.force) {
          const duplicate = await db.job.findFirst({
            where: {
              projectId,
              status: { notIn: ["CompletedPendingVerification", "Finalized", "Verified"] },
              remarks: { contains: remarksHead },
            },
            select: { jobNumber: true },
          });
          if (duplicate) {
            return err(`Open warranty job ${duplicate.jobNumber} already covers this complaint. Pass force=true for a separate job.`, 409, { code: "DUPLICATE_WARRANTY_JOB" });
          }
        }
        let assignedTechnicianId: string | null = null;
        if (str(payload.assignedTechnicianId)) {
          const tech = await prisma.employee.findUnique({
            where: { id: str(payload.assignedTechnicianId) },
            select: { id: true, active: true, status: true },
          });
          if (!tech) return err("assignedTechnicianId employee not found.", 404);
          if (tech.active === false || ["terminated", "inactive"].includes(String(tech.status || "").toLowerCase())) {
            return err("The selected technician is not active.", 400);
          }
          assignedTechnicianId = tech.id;
        }
        const chargeable = payload.isFoc === false;
        if (chargeable && (!has("projects.manage") || !str(payload.focReason))) {
          return err("Warranty jobs are free of charge. A chargeable warranty job needs projects.manage and a focReason.", 403, { code: "WARRANTY_FOC" });
        }
        const remarks = remarksHead
          + (detail && detail !== complaint ? ` — ${detail}` : "")
          + (project.siteAddress ? ` | Site: ${project.siteAddress}` : "")
          + (project.contactName || project.contactPhone ? ` | Contact: ${[project.contactName, project.contactPhone].filter(Boolean).join(" ")}` : "")
          + (!warrantyUntil ? " | No warranty end date recorded on project" : "")
          + (payload.force && forceReason ? ` | Force reason: ${forceReason}` : "");
        let job: any = null;
        for (let attempt = 0; attempt < 5 && !job; attempt++) {
          try {
            job = await db.job.create({
              data: {
                jobNumber: await generateJobNumber(),
                customerId: project.customerId,
                projectId,
                jobType: "complaint",
                remarks,
                status: "Created",
                isFoc: !chargeable,
                focReason: chargeable ? str(payload.focReason) : (payload.force && forceReason ? forceReason : null),
                assignedTechnicianId,
              },
            });
          } catch (e: any) {
            if (e?.code !== "P2002") throw e;
          }
        }
        if (!job) return err("Could not allocate a job number. Please retry.", 409);
        // Zero-rate visit line so the technician sees the work item.
        await db.jobItem?.create?.({
          data: { jobId: job.id, description: `Warranty visit — ${complaint}`, quantityPlanned: 1, unitRate: 0 },
        }).catch(() => null);
        if (["billed", "closed"].includes(project.stage)) {
          await setStage(project, "warranty", action, actor, {}, `Warranty job ${job.jobNumber} created: ${complaint}`);
        } else {
          await logEvent(project, action, actor, `Warranty job ${job.jobNumber} created: ${complaint}`);
        }
        return NextResponse.json({ ...job, warrantyUntilRecorded: !!warrantyUntil }, { status: 201 });
      }

      case "update_retention_terms": {
        // Head door (fix2-A, QA 03 D1): final_bill_approve must pass
        // the door or the H-4 Head+reason path can never run.
        if (!has("projects.manage") && !has("projects.create_bill") && !has("projects.final_bill_approve")) {
          return permissionDenied(actor, "projects.manage or projects.create_bill or projects.final_bill_approve (retention terms)");
        }
        const billedMilestone = await prisma.projectMilestone.findFirst({
          where: { projectId, title: "Retention release", status: { in: ["billed", "paid"] } },
          select: { id: true },
        });
        if (billedMilestone) return err("Retention terms cannot change after the retention bill is issued.", 409);
        // H-4 segregation: after first invoicing (or final bill), moving
        // retention/defect dates is an early-release decision — Head
        // (final_bill_approve) + reason only, never the accounts biller
        // alone. Pre-invoice setup stays manage/create_bill as before.
        const liveInvoice = await prisma.invoice.findFirst({
          where: { projectId, status: { not: "cancelled" } },
          select: { id: true },
        });
        const afterInvoicing =
          !!liveInvoice ||
          num(project.invoicedAmount) > 0 ||
          !!project.finalBillInvoiceId ||
          ["pending_approval", "approved", "billed"].includes(String(project.finalBillStatus || ""));
        const retentionChangeReason = str(payload.reason) || str(payload.forceReason);
        if (afterInvoicing && (!has("projects.final_bill_approve") || retentionChangeReason.length < 3)) {
          return err(
            "Retention terms are frozen after invoicing. Changing retention amount/percent or the defect-period end now needs Head of Accounts (projects.final_bill_approve) and a reason.",
            403,
            { code: "RETENTION_TERMS_FROZEN" }
          );
        }
        const data: any = {};
        if (payload.retentionAmount !== undefined || payload.retentionPercent !== undefined) {
          if (payload.retentionAmount !== undefined && !isSaneAmount(payload.retentionAmount)) return err("retentionAmount must be >= 0 within the single-amount ceiling.", 400);
          if (payload.retentionPercent !== undefined && !isPct(payload.retentionPercent)) return err("retentionPercent must be between 0 and 100.", 400);
          Object.assign(data, retentionWrite(num(project.contractValue), {
            ...(payload.retentionAmount !== undefined ? { retentionAmount: payload.retentionAmount } : {}),
            ...(payload.retentionPercent !== undefined ? { retentionPercent: payload.retentionPercent } : {}),
          }));
          if (num(data.retentionAmount) > num(project.contractValue) + 0.01 && num(project.contractValue) > 0) {
            return err("Retention amount cannot exceed contract value.", 400);
          }
        }
        for (const field of ["defectPeriodEnd", "warrantyUntil"] as const) {
          if (payload[field] !== undefined) {
            if (payload[field] === null || payload[field] === "") data[field] = null;
            else {
              const d = parsePktDate(payload[field]);
              if (!d) return err(`${field} must be a valid date (YYYY-MM-DD, Pakistan time).`, 400);
              data[field] = d;
            }
          }
        }
        if (!Object.keys(data).length) return err("Provide retentionAmount/retentionPercent, defectPeriodEnd and/or warrantyUntil.", 400);
        // Under the billing lock so terms cannot move mid-bill; re-check
        // the after-invoicing gate on fresh state inside the lock.
        let updated: any;
        try {
          updated = await db.$transaction(async (tx: any) => {
          await advisoryLock(tx, `project_bill:${projectId}`);
          const fresh = await tx.project.findUnique({ where: { id: projectId } });
          if (!fresh) throw new Error("Project not found.");
          const freshInvoice = await tx.invoice.findFirst({
            where: { projectId, status: { not: "cancelled" } },
            select: { id: true },
          });
          const freshAfter =
            !!freshInvoice || num(fresh.invoicedAmount) > 0 || !!fresh.finalBillInvoiceId ||
            ["pending_approval", "approved", "billed"].includes(String(fresh.finalBillStatus || ""));
          if (freshAfter && (!has("projects.final_bill_approve") || retentionChangeReason.length < 3)) {
            throw Object.assign(
              new Error("Retention terms are frozen after invoicing (Head + reason required)."),
              { status: 403, code: "RETENTION_TERMS_FROZEN" }
            );
          }
            return tx.project.update({ where: { id: projectId }, data });
          }, { maxWait: 10000, timeout: 30000 });
        } catch (e: any) {
          if (e?.code === "RETENTION_TERMS_FROZEN") return err(e.message, 403, { code: e.code });
          throw e;
        }
        await logEvent(project, action, actor,
          `Retention terms updated: amount ${num(project.retentionAmount)} -> ${num(updated.retentionAmount)}, defect end ${project.defectPeriodEnd ? pktDateString(new Date(project.defectPeriodEnd)) : "none"} -> ${updated.defectPeriodEnd ? pktDateString(new Date(updated.defectPeriodEnd)) : "none"}, warranty until ${project.warrantyUntil ? pktDateString(new Date(project.warrantyUntil)) : "none"} -> ${updated.warrantyUntil ? pktDateString(new Date(updated.warrantyUntil)) : "none"}${afterInvoicing ? ` (after invoicing, Head-approved: ${retentionChangeReason})` : ""}`);
        return NextResponse.json(updated);
      }

      case "retention_bill": {
        if (!has("projects.manage") && !has("projects.create_bill") && !has("projects.final_bill_approve")) return permissionDenied(actor, "projects.manage' or 'projects.create_bill or 'projects.final_bill_approve (accounts retention billing)");
        if (project.auditStatus !== "cleared" || !["auditor_approved", "billed"].includes(project.completionStatus)) {
          return err("Retention can only be billed after completion audit is cleared.", 400);
        }
        if (!project.finalBillInvoiceId) {
          return err("Retention is billed after the final bill (stage 13). Create and approve the final bill first.", 400, { code: "FINAL_BILL_REQUIRED" });
        }
        {
          const [docs, mats] = await Promise.all([
            prisma.projectDocument.findMany({ where: { projectId } }),
            db.projectMaterialRequest.findMany({ where: { projectId } }),
          ]);
          const gate = wccMirGateSummary(docs, mats, {});
          if (!gate.ready) return err("Retention bill blocked: signed WCC + approved MIR re-check failed.", 400, { code: "WCC_MIR_GATE", missing: gate.missing });
        }
        if (!(num(project.contractValue) > 0)) return err("Project contract value is zero — retention cannot be billed.", 400);
        const retention = retentionOf(project);
        if (!(retention > 0)) return err("No retention amount/percent set on this project.", 400);
        if (project.defectPeriodEnd && new Date(project.defectPeriodEnd).getTime() > Date.now()) {
          const forceReason = str(payload.forceReason) || str(payload.notes);
          if (!payload.force || !forceReason) {
            return err(`Defect period ends ${pktDateString(new Date(project.defectPeriodEnd))} — retention is not due yet. Early release needs force=true and a reason.`, 400, { code: "RETENTION_NOT_DUE" });
          }
          // Early release approver must be Head/overrun grade; the
          // biller's own create_bill no longer self-approves (slice18 B2).
          if (!has("projects.final_bill_approve") && !has("projects.approve_overrun")) {
            return err("Early retention release needs Head of Accounts (projects.final_bill_approve) or an overrun approver — accounts cannot approve their own early release.", 403, { code: "EARLY_RETENTION_APPROVER" });
          }
        }
        if (payload.amount !== undefined && Math.abs(num(payload.amount) - retention) > 0.01) {
          return err(`Retention amount must equal retention held (PKR ${retention.toLocaleString()}).`, 400);
        }
        if (num(project.invoicedAmount) + retention > num(project.contractValue) + 0.01) {
          return err("Retention cannot be billed: invoiced amount plus retention exceeds contract value (retention slice was already billed).", 409);
        }
        const alreadyBilled = await prisma.projectMilestone.findFirst({
          where: { projectId, title: "Retention release", status: { in: ["billed", "paid"] } },
        });
        if (alreadyBilled) return err("Retention has already been billed.", 409);
        const existing = await prisma.projectMilestone.findFirst({
          where: { projectId, title: "Retention release", status: { notIn: ["billed", "paid"] } },
        });
        if (existing && (Math.abs(num(existing.amount) - retention) > 0.01 || existing.status !== "ready_to_bill")) {
          await prisma.projectMilestone.update({ where: { id: existing.id }, data: { amount: retention, percentage: num(project.retentionPercent), status: "ready_to_bill" } });
          existing.amount = retention;
          existing.status = "ready_to_bill";
        }
        const alreadyPrepared = !!existing && Math.abs(num(existing.amount) - retention) <= 0.01 && existing.status === "ready_to_bill";
        const milestone =
          existing ||
          (await prisma.projectMilestone.create({
            data: { projectId, title: "Retention release", percentage: num(project.retentionPercent), amount: retention, status: "ready_to_bill" },
          }));
        const retentionDoc = await prisma.projectDocument.findFirst({
          where: { projectId, kind: "retention", status: "approved" }, select: { id: true },
        }).catch(() => null);
        const openWarrantyJobs = await db.job.findMany({
          where: { projectId, status: { notIn: ["CompletedPendingVerification", "Finalized", "Verified"] } },
          select: { jobNumber: true }, take: 20,
        }).catch(() => []);
        const retentionWarnings: string[] = [];
        if (!retentionDoc) retentionWarnings.push("No approved retention release request document on file (step 14).");
        if (openWarrantyJobs.length) retentionWarnings.push(`Open warranty job(s): ${openWarrantyJobs.map((j: any) => j.jobNumber).join(", ")} — client may withhold retention.`);
        const earlyReason = str(payload.forceReason) || str(payload.notes);
        if (!alreadyPrepared) {
          await logEvent(project, action, actor, `Retention milestone PKR ${retention.toLocaleString()} ready${payload.force && earlyReason ? ` — early release by ${actor.name}: ${earlyReason}` : ""}${retentionWarnings.length ? ` — warnings: ${retentionWarnings.join(" ")}` : ""}`);
        }
        // Billing itself reuses the existing progress-invoice path
        // (POST /api/projects action=generate_progress_invoice, milestoneId)
        // so GL + customer sub-ledger posting stays in one core.
        // Repeat call (fix D, QA 03 D5): already-prepared is a 200 with an
        // explicit message, not a fresh 201 success — no double money and
        // no misleading "created" toast. Two steps stay explicit: this
        // prepares the milestone; generate_progress_invoice posts it.
        return NextResponse.json({
          milestone,
          retentionAmount: retention,
          warnings: retentionWarnings,
          alreadyPrepared,
          message: alreadyPrepared
            ? "Retention milestone was already prepared — bill it from the Billing tab (step 2: generate the progress invoice). Nothing new was created."
            : "Retention milestone prepared (step 1 of 2) — now generate its progress invoice from the Billing tab to post the retention bill.",
          next: { endpoint: "/api/projects", action: "generate_progress_invoice", milestoneId: milestone.id },
        }, { status: alreadyPrepared ? 200 : 201 });
      }

      // -----------------------------------------------------------------
      case "overrun_issue_create": {
        if (!managePmAm && !isSupervisor(ctx, project) && !has("projects.approve_overrun")) {
          return permissionDenied(actor, "projects.manage' (or be PM/AM/supervisor");
        }
        const title = str(payload.title);
        const reason = str(payload.reason);
        if (!title || !reason) return err("title and reason are required for an overrun issue.", 400);
        if ((payload.quotedAmount !== undefined && !isSaneAmount(payload.quotedAmount)) || (payload.actualAmount !== undefined && !isSaneAmount(payload.actualAmount))) {
          return err("Overrun amounts must be >= 0 within the single-amount ceiling.", 400);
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
        if (status === "approved" && issue.requestedBy && issue.requestedBy === actor.name && actor.role !== "admin") {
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
    if (e?.code === "P2025") return err("Record not found (it may have just been deleted). Refresh and retry.", 404);
    if (e?.code === "P2002") return err("That record already exists — refresh and retry.", 409);
    if (e?.code === "P2003") return err("A linked record no longer exists — refresh and retry.", 409);
    return err("Project flow action failed. Please retry.", 500);
  }
}
