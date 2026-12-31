export const dynamic = "force-dynamic";
import { TaxSettingsService } from "@/lib/tax/TaxSettingsService";
import { computeTax, findRate } from "@/lib/tax/taxConfig";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { SubLedgerService } from "@/lib/services/SubLedgerService";
import { DocumentSequenceService } from "@/lib/services/DocumentSequenceService";
import { generateProjectCode, generateProjectPrNumber } from "@/lib/sequenceUtils";
import { actorHasPermission, requireJobsPermission, resolveJobsActor, type ErpActor } from "@/lib/auth/erpActor";
import { logProcurementActivity } from "@/lib/services/ProcurementService";
import { canViewPrs, isValidPrPriority } from "@/lib/procurement/prRules";
import { CustomerReceiptService } from "@/lib/services/CustomerReceiptService";
import {
  advisoryLock,
  isFuturePkt,
  isSaneAmount,
  isSanePositiveAmount,
  isSaneQty,
  MAX_PROJECT_AMOUNT,
  openPettySlips,
  overrunGate,
  parsePktDate,
  pettySlipTotals,
  postProjectExpenseGl,
  retentionOf,
  retentionWrite,
} from "@/lib/projects/projectMoney";
import { headForCategory } from "@/lib/projects/trackControl";
import { pktDateString, pktTodayStart } from "@/lib/pktTime";
import { isStoreViewer, STORE_PROJECT_WHERE } from "@/lib/projects/storeAccess";
import { PROJECT_DOC_KINDS, DRAWING_TYPES, DOC_SUBTYPES, FILE_REQUIRED_DOC_KINDS, DRAWING_AM_APPROVED_STATUS, canonicalDocKind, documentGateMissing, drawingAmApprover, drawingApprovalStep, filterDocumentsForSite, isDrawingKind, wccMirGateMissing, wccMirGateSummary, wirBlockers } from "@/lib/projects/projectDocs";
import { normalizeBoqMargin } from "@/lib/projects/boqMargin";
import { maybeStartExecution } from "@/lib/projects/executionStart";

// --- Deep-audit 2026-12-16 validation helpers ---
const numOrNaN = (v: unknown) =>
  typeof v === "number" ? v
  : typeof v === "string" && v.trim() !== "" ? Number(v)
  : NaN;
const isNonNeg = (v: unknown) => Number.isFinite(numOrNaN(v)) && numOrNaN(v) >= 0;
const isPos = (v: unknown) => Number.isFinite(numOrNaN(v)) && numOrNaN(v) > 0;
const isPct = (v: unknown) => isNonNeg(v) && numOrNaN(v) <= 100;
const round2 = (n: number) => Math.round(n * 100) / 100;
const bad = (msg: string) => NextResponse.json({ error: msg }, { status: 400 });
/** Pending change-order BOQ lines (version 0 + CO ref) are not contract BOQ yet. */
const isPendingCoItem = (i: any) => Number(i?.version) === 0 && !!i?.changeOrderRef;
/** BOQ edits freeze once submitted for approval, not only once approved (M2). */
const boqFrozen = (boqStatus: unknown) => ["submitted", "approved", "rejected"].includes(String(boqStatus));
const boqFrozenMsg = (boqStatus: unknown) =>
  boqStatus === "submitted"
    ? "BOQ is submitted for approval — it cannot be edited underneath the approver. Reject it back to draft first."
    : boqStatus === "rejected"
    ? "This BOQ was rejected. Make a new revision with the changes."
    : "BOQ is approved — changes go through a change order.";
const PROJECT_STATUSES = ["planning", "active", "completed", "on_hold"];
const BOQ_CATEGORIES = ["material", "labour", "labor", "subcontract", "equipment", "transport", "petty_cash", "other"];
const DOC_KINDS: readonly string[] = PROJECT_DOC_KINDS; // 26 register kinds + other (slice20)

/**
 * Paid-to-date against a project's invoices, derived from posted
 * customer_payment journals (receipts + advance adjustments). This is the
 * authoritative figure; Project.paidAmount is a maintained cache that
 * older receipt paths never updated (audit H10).
 */
async function projectPaidToDate(projectId: string): Promise<number> {
  const invoices = await prisma.invoice.findMany({ where: { projectId }, select: { id: true } });
  if (!invoices.length) return 0;
  let total = 0;
  for (const inv of invoices) {
    total += await CustomerReceiptService.paidToDate(prisma as any, inv.id).catch(() => 0);
  }
  return round2(Math.max(0, total));
}

/** Completion gate shared by legacy submit_completion and the flow action (audit C1/H8). */
async function completionGateMissing(projectId: string): Promise<string[]> {
  const db = prisma as any;
  const [project, documents, materials, assets, pettyDays, progressRows] = await Promise.all([
    prisma.project.findUnique({ where: { id: projectId } }).catch(() => null),
    prisma.projectDocument.findMany({ where: { projectId } }),
    db.projectMaterialRequest.findMany({ where: { projectId } }),
    db.projectAssetCustody.findMany({ where: { projectId, status: { in: ["issued", "acknowledged", "return_requested"] } } }),
    db.projectPettyCashDay.findMany({ where: { projectId, status: { notIn: ["cleared", "claim_paid"] } } }),
    db.projectDailyProgress.findMany({ where: { projectId } }),
  ]);
  const missing: string[] = [];
  // WCC + per-material MIR/DC: one shared definition (projectDocs
  // wccMirGateMissing) so completion submit and the final-bill recheck
  // can never drift apart. The zero-material register fallback is added
  // by documentGateMissing below via materialDocsRequired.
  missing.push(...wccMirGateMissing(documents, materials));
  if (assets.length) missing.push(`${assets.length} asset(s) not returned: ${assets.map((a: any) => a.assetName).join(", ")}`);
  if (pettyDays.length) missing.push(`Petty cash not fully closed: ${pettyDays.length} day(s) not cleared / claim paid — finish them in the Petty Cash tab first`);
  missing.push(...(await openPettySlips(projectId)));
  missing.push(...wirBlockers(progressRows));
  // Register documents the material/petty/asset records cannot prove:
  // test reports, warranty certs, as-builts, snag closure (slice20).
  let materialDocsRequired = false;
  if (!materials.some((m: any) => m.status !== "rejected")) {
    const boqMaterial = await prisma.bOQItem.count({ where: { projectId, category: "material" } }).catch(() => 0);
    materialDocsRequired = boqMaterial > 0;
  }
  missing.push(...documentGateMissing(documents, "completion", {
    drawingsRequired: !!(project as any)?.drawingsRequired,
    hasApprovedDrawing: documents.some((d: any) => d.kind === "drawing" && d.status === "approved"),
    testsRequired: (project as any)?.completionTestsRequired !== false,
    snagRequired: (project as any)?.completionSnagRequired !== false,
    warrantyRequired: (project as any)?.completionWarrantyRequired !== false,
    materialDocsRequired,
  }));
  return missing;
}

/**
 * WCC/MIR recheck for billing (module 03 G2.1): completion submit proved
 * WCC + MIR once, but create_final_bill / approve_final_bill /
 * billProjectInvoice(final|retention) used to trust completionStatus /
 * auditStatus alone. Re-prove the documents at billing time so a deleted
 * document, reset material or data fix after audit clearance cannot
 * invoice without a signed WCC and approved MIRs. Accepts the transaction
 * client so the posting path rechecks under the billing lock.
 */
async function wccMirBillingGate(projectId: string, client: any = prisma) {
  const [documents, materials] = await Promise.all([
    client.projectDocument.findMany({ where: { projectId } }),
    client.projectMaterialRequest.findMany({ where: { projectId } }),
  ]);
  let materialDocsRequired = false;
  if (!materials.some((m: any) => m.status !== "rejected")) {
    const boqMaterial = await client.bOQItem
      .count({ where: { projectId, category: "material" } })
      .catch(() => 0);
    materialDocsRequired = boqMaterial > 0;
  }
  return wccMirGateSummary(documents, materials, { materialDocsRequired });
}

function wccMirGateResponse(missing: string[]) {
  return NextResponse.json(
    {
      error:
        "Final bill blocked: signed WCC + approved MIR are re-checked at billing time and are not in place. Missing items listed.",
      code: "WCC_MIR_GATE",
      missing,
    },
    { status: 400 }
  );
}

/**
 * BOQ vs quotation distinction (module 03 G1.4): the document a project
 * came from (quotation / estimate / BOQ in Estimates) is a pre-contract
 * offer and is never billed directly. Billing runs only against the
 * client-locked contract BOQ revision inside the project. These labels
 * keep the two meanings apart in every projects-billing payload.
 */
const SOURCE_DOC_LABELS: Record<string, string> = {
  quotation: "Quotation",
  boq: "BOQ (Estimates)",
  estimate: "Estimate",
};

function sourceDocumentSummary(estimate: any | null | undefined) {
  if (!estimate) return null;
  const kind = String(estimate.kind || "estimate");
  return {
    id: estimate.id,
    kind,
    label: SOURCE_DOC_LABELS[kind] || "Estimate",
    number: estimate.estimateNumber || null,
    status: estimate.status || null,
    createdById: estimate.createdById || null,
    createdByName: estimate.createdByName || null,
    billable: false,
    note:
      kind === "quotation"
        ? "Quotation is the pre-contract offer. It is not billed directly; project billing runs against the client-locked contract BOQ revision."
        : "Source document from Estimates. It is not billed directly; project billing runs against the client-locked contract BOQ revision.",
  };
}

function contractBoqSummary(revision: any | null | undefined, boqStatus: unknown) {
  if (!revision) {
    return {
      locked: false,
      revisionNo: null,
      status: String(boqStatus || "draft"),
      totalSale: null,
      clientApprovedBy: null,
      clientApprovedAt: null,
      billableBasis: false,
      note: "No client-locked contract BOQ revision yet. Progress billing is blocked until the BOQ revision is client-approved and locked as contract (BOQ Revisions tab), even if a quotation/BOQ was approved in Estimates.",
    };
  }
  return {
    locked: true,
    revisionNo: revision.revisionNo ?? null,
    status: revision.status || "contract",
    totalSale: revision.totalSale ?? null,
    clientApprovedBy: revision.clientApprovedBy || null,
    clientApprovedAt: revision.clientApprovedAt || null,
    billableBasis: true,
    note: "Client-locked contract BOQ revision. This, not the quotation/estimate, is the billing basis for progress and final bills.",
  };
}

/**
 * Creator visibility (module 03 G4): own-only vs all, enforced server-side.
 * There is no projects.view_all key in permissions.ts yet, so this honours
 * one if the roles/sales work adds it (actor overrides already resolve
 * unknown keys), and otherwise derives the rule from existing keys:
 *  - oversight (manage / accounts billing / audit / hisaab / P&L) and
 *    operational project roles (storekeeper DC, call-center feedback,
 *    engineer drawings, petty/expenses...) keep seeing all projects;
 *  - creator roles (salesman shape: estimates.create / projects.inquiry /
 *    projects.boq_create with no oversight or operational key) are
 *    own-only by default and cannot widen to all;
 *  - a plain projects.view holder keeps the historic all-projects read.
 * "Mine" = PM/AM/supervisor/engineer/team member, creator of the source
 * estimate/BOQ/quotation, or the user who logged the project inquiry
 * (Project has no createdById column yet; the create_project stage event
 * carries the actor name — see build-03-boq.md schema ask).
 */
const VISIBILITY_OVERSIGHT_KEYS = [
  "projects.view_all",
  "estimates.view_all",
  "projects.manage",
  "projects.create_bill",
  "projects.final_bill_approve",
  "projects.audit_completion",
  "projects.hisaab",
  "projects.pnl_view",
];
const VISIBILITY_OPERATIONAL_KEYS = [
  "projects.delivery_order",
  "projects.asset_custody",
  "projects.feedback_record",
  "projects.drawings",
  "projects.tasks",
  "projects.petty_cash",
  "projects.expenses",
  "projects.assign_team",
  "projects.boq_approve",
  "projects.approve_change_order",
  "projects.documents_approve",
];
const VISIBILITY_CREATOR_KEYS = ["estimates.create", "projects.inquiry", "projects.boq_create"];
/** Cost/margin in list payloads: oversight roles, or the project's own creator/team. */
const COST_VISIBILITY_KEYS = VISIBILITY_OVERSIGHT_KEYS;

function visibilityProfile(actor: ErpActor) {
  const has = (k: string) => actorHasPermission(actor, k);
  const oversight = VISIBILITY_OVERSIGHT_KEYS.some(has);
  const operational = VISIBILITY_OPERATIONAL_KEYS.some(has);
  const creator = VISIBILITY_CREATOR_KEYS.some(has);
  // QA P1 2026-12-24: a non-member outsider (e.g. a second manager) could
  // list every project because oversight/operational keys implied
  // view-all. View-all is now explicit only: projects.view_all (admin
  // passes via actorHasPermission; accountant/head_accounts/auditor hold
  // it by default for billing/audit). Everyone else is own/member-scoped
  // by default and cannot widen with scope=all.
  // INTENDED (QA 2026-12-25 P2-6, kept): the manager is own-scoped too —
  // manager scope=all is 403 VISIBILITY_SCOPE_DENIED. BOQ/budget
  // approvals reach the manager through approval queues/deep links and
  // estimates view-all, not by browsing every project. Grant
  // projects.view_all in Settings if the client wants manager view-all.
  const canViewAll = has("projects.view_all") || has("estimates.view_all");
  return {
    oversight,
    canViewAll,
    creatorScoped: !canViewAll,
    canSeeCosts: COST_VISIBILITY_KEYS.some(has),
  };
}

async function ownProjectIds(actor: ErpActor, employeeId: string | null) {
  const [myEstimates, myInquiries, myConversions, approvableRevisions] = await Promise.all([
    actor.id
      ? prisma.estimate
          .findMany({ where: { createdById: actor.id }, select: { id: true } })
          .catch(() => [] as Array<{ id: string }>)
      : Promise.resolve([] as Array<{ id: string }>),
    actor.name
      ? (prisma as any).projectStageEvent
          .findMany({
            where: { action: "create_project", actor: actor.name },
            select: { projectId: true },
          })
          .catch(() => [] as Array<{ projectId: string }>)
      : Promise.resolve([] as Array<{ projectId: string }>),
    // The manager who converted a BOQ/quotation into the project is its
    // owner for visibility (EstimateConversion carries the converter).
    actor.id
      ? (prisma as any).estimateConversion
          .findMany({
            where: { createdById: actor.id, targetType: "project" },
            select: { targetId: true },
          })
          .catch(() => [] as Array<{ targetId: string }>)
      : Promise.resolve([] as Array<{ targetId: string }>),
    // BOQ approver (fix D, QA 01): a projects.boq_approve holder must see
    // projects whose revision is waiting for THEIR approval (or manager-
    // approved awaiting client lock), even when another manager created
    // the project — otherwise R0 can never be approved without adding the
    // approver to the team. Scoped to pending revisions only, and never
    // own-created revisions (segregation), so this is not view-all.
    actorHasPermission(actor, "projects.boq_approve")
      ? (prisma as any).projectBoqRevision
          .findMany({
            where: {
              status: { in: ["waiting_approval", "manager_approved"] },
              ...(actor.name ? { createdBy: { not: actor.name } } : {}),
            },
            select: { projectId: true },
          })
          .catch(() => [] as Array<{ projectId: string }>)
      : Promise.resolve([] as Array<{ projectId: string }>),
  ]);
  // Read-only doors (fix2-A, QA pass2 01 P2 + approver history):
  //  - salesman inquiry handoff: a manage/boq_approve holder sees every
  //    stage=inquiry project so it can be priced/awarded (was invisible
  //    to all managers). Write access on those is the explicit
  //    allowInquiryDoor path, not blanket own-scope.
  //  - approver history: the manager who approved a revision keeps
  //    read-only visibility after client lock (was hidden post-lock).
  const storeDoor = isStoreViewer((k) => actorHasPermission(actor, k))
    ? await prisma.project.findMany({ where: STORE_PROJECT_WHERE as any, select: { id: true } })
    : [];
  const [inquiryDoor, approverHistory] = await Promise.all([
    actorHasPermission(actor, "projects.manage") || actorHasPermission(actor, "projects.boq_approve")
      ? prisma.project.findMany({
          // Handoff persists past stage=inquiry (fix3-A P1): creating the
          // pricing revision moves the project to stage=boq with contract
          // still 0 — the pricing manager must keep seeing/working it
          // until a contract locks. Direct-contract projects (contract>0)
          // are never in this door.
          where: { OR: [{ stage: "inquiry" }, { stage: "boq", contractValue: { lte: 0 }, boqStatus: { not: "approved" } }] } as any,
          select: { id: true },
        }).catch(() => [] as Array<{ id: string }>)
      : Promise.resolve([] as Array<{ id: string }>),
    actor.name && actorHasPermission(actor, "projects.boq_approve")
      ? (prisma as any).projectBoqRevision
          .findMany({
            where: {
              OR: [
                { managerApprovedBy: actor.name },
                // Pricing manager (pass4-01 P2): the manager who priced
                // the inquiry (created the revision another manager
                // approved/locked) keeps read-only visibility after
                // lock instead of being stranded with managerId null.
                // Read door only — write-own is unchanged.
                { createdBy: actor.name, status: { in: ["waiting_approval", "manager_approved", "contract", "superseded"] } },
              ],
            },
            select: { projectId: true },
          })
          .catch(() => [] as Array<{ projectId: string }>)
      : Promise.resolve([] as Array<{ projectId: string }>),
  ]);
  return {
    employeeId,
    estimateIds: myEstimates.map((e: any) => e.id),
    // Write-own only: created / converted by this actor. Approvable and
    // read-door projects are NOT write-own (fix2-A P1).
    inquiryProjectIds: [
      ...new Set([
        ...myInquiries.map((e: any) => e.projectId),
        ...myConversions.map((e: any) => e.targetId),
      ]),
    ],
    readProjectIds: [
      ...new Set([
        ...approvableRevisions.map((e: any) => e.projectId),
        ...inquiryDoor.map((e: any) => e.id),
        ...storeDoor.map((e) => e.id),
        ...approverHistory.map((e: any) => e.projectId),
      ]),
    ],
  };
}

function ownProjectsWhere(own: Awaited<ReturnType<typeof ownProjectIds>>) {
  const clauses: any[] = [];
  if (own.employeeId) {
    clauses.push(
      { managerId: own.employeeId },
      { assistantManagerId: own.employeeId },
      { supervisorId: own.employeeId },
      { engineerId: own.employeeId },
      { teamMembers: { some: { employeeId: own.employeeId } } }
    );
  }
  if (own.estimateIds.length) clauses.push({ estimateId: { in: own.estimateIds } });
  const readIds = [...new Set([...own.inquiryProjectIds, ...(own.readProjectIds || [])])];
  if (readIds.length) clauses.push({ id: { in: readIds } });
  // No identity matched anything: own-only must mean empty, never all.
  if (!clauses.length) clauses.push({ id: "__no_own_projects__" });
  return { OR: clauses };
}

function isOwnProject(
  project: any,
  own: Awaited<ReturnType<typeof ownProjectIds>>,
  teamEmployeeIds: string[] = [],
  opts: { read?: boolean } = {}
) {
  if (
    own.employeeId &&
    [project.managerId, project.assistantManagerId, project.supervisorId, project.engineerId].includes(
      own.employeeId
    )
  )
    return true;
  if (own.employeeId && teamEmployeeIds.includes(own.employeeId)) return true;
  if (project.estimateId && own.estimateIds.includes(project.estimateId)) return true;
  if (own.inquiryProjectIds.includes(project.id)) return true;
  // Read doors (inquiry handoff, pending approver, approver history)
  // never grant write-own: callers doing writes pass { read: false }.
  if (opts.read !== false && (own.readProjectIds || []).includes(project.id)) return true;
  return false;
}

/**
 * Money masking for site seats (QA 2026-12-25 P1-2 / H-8): the
 * draftsman/engineer seat, supervisor and plain team members never
 * receive contract/budget/cost/margin or billing money, even though
 * they are "own" (member) viewers. PM/AM seats keep project money —
 * AM allocates the budget and PM approves it — and the BOQ creator
 * keeps their own project's cost. Oversight keys (canSeeCosts) always
 * see money. Applied identically to detail and list rows.
 */
function isMoneyMaskedViewer(
  actor: ErpActor,
  project: any,
  employeeId: string | null,
  teamEmployeeIds: string[],
  isMine: boolean,
  canSeeCosts: boolean
): boolean {
  if (canSeeCosts) return false;
  // BOQ approver/manager on the team is not site-only (fix D, QA 01).
  if (actorHasPermission(actor, "projects.boq_approve") || actorHasPermission(actor, "projects.manage")) return false;
  // The store reads running projects to issue material, never their money.
  if (isStoreViewer((k) => actorHasPermission(actor, k))) return true;
  const role = (actor.role || "").toLowerCase();
  if (["draftsman", "engineer", "supervisor"].includes(role)) return true;
  if (employeeId) {
    if (project.engineerId === employeeId || project.supervisorId === employeeId) return true;
    const pmAmSeat = project.managerId === employeeId || project.assistantManagerId === employeeId;
    if (!pmAmSeat && teamEmployeeIds.includes(employeeId)) return true;
    if (pmAmSeat) return false;
  }
  return !isMine;
}

function maskProjectMoney<T extends Record<string, any>>(row: T): T {
  const out: any = { ...row };
  out.contractValue = 0;
  out.totalBudget = 0;
  out.invoicedAmount = 0;
  out.paidAmount = 0;
  out.advanceAmount = 0;
  out.advanceAdjustedAmount = 0;
  out.retentionAmount = 0;
  out.expensesTotal = 0;
  out.finalBillAmount = 0;
  if (Array.isArray(out.boqItems)) {
    out.boqItems = out.boqItems.map((it: any) => ({
      // Quantity x rate would give the contract value away.
      ...it, unitRate: 0, costRate: undefined, marginPercent: undefined, actualCost: undefined,
      tasks: Array.isArray(it.tasks)
        ? it.tasks.map((t: any) => (t.boqItem ? { ...t, boqItem: { ...t.boqItem, unitRate: 0, costRate: undefined, marginPercent: undefined } } : t))
        : it.tasks,
    }));
  }
  if (Array.isArray(out.tasks)) {
    out.tasks = out.tasks.map((t: any) =>
      t.boqItem ? { ...t, boqItem: { ...t.boqItem, unitRate: 0, costRate: undefined, marginPercent: undefined, actualCost: undefined } } : t
    );
  }
  if (Array.isArray(out.milestones)) {
    out.milestones = out.milestones.map((m: any) => ({ ...m, amount: 0 }));
  }
  if (Array.isArray(out.changeOrders)) {
    out.changeOrders = out.changeOrders.map((c: any) => ({
      ...c, amount: 0, costImpact: undefined, saleImpact: undefined,
    }));
  }
  if (Array.isArray(out.invoices)) out.invoices = [];
  if (Array.isArray(out.expenses)) out.expenses = [];
  if (out.billingGate) out.billingGate = { ...out.billingGate, missing: [] };
  if (out.contractBoq) out.contractBoq = { ...out.contractBoq, totalSale: null };
  return out;
}

/** Pre-contract inquiry handoff (fix3-A P1): stage=inquiry, or stage=boq
 * after the pricing manager created a revision but before any contract
 * value/lock exists. Direct-contract projects never qualify. */
function isInquiryHandoffProject(project: any): boolean {
  if (!project) return false;
  if (project.stage === "inquiry") return true;
  return project.stage === "boq" && !(Number(project.contractValue) > 0) && project.boqStatus !== "approved";
}

/**
 * Strict own/member/view-all check for project writes (fix2-A P1).
 * projects.manage alone is NOT own-scope: a non-creator, non-team
 * manager whose list hides a project must not edit/delete/write it by
 * ID. Own = creator/converter, PM/AM/supervisor/engineer seat, team
 * member, source-estimate creator, or explicit view_all (admin).
 * allowInquiryDoor additionally lets a manage/boq_approve holder work
 * a stage=inquiry handoff (price/award) — never delete.
 */
async function actorOwnsProject(
  actor: ErpActor,
  projectId: string,
  opts: { allowInquiryDoor?: boolean } = {}
): Promise<boolean> {
  if (actorHasPermission(actor, "projects.view_all") || actorHasPermission(actor, "estimates.view_all")) return true;
  const project: any = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true, estimateId: true, managerId: true, assistantManagerId: true,
      supervisorId: true, engineerId: true, stage: true,
      contractValue: true, boqStatus: true,
      teamMembers: { select: { employeeId: true } },
    } as any,
  }).catch(() => null);
  if (!project) return false;
  if (
    opts.allowInquiryDoor &&
    isInquiryHandoffProject(project) &&
    (actorHasPermission(actor, "projects.manage") || actorHasPermission(actor, "projects.boq_approve"))
  ) return true;
  const employeeId = await resolveActorEmployeeId(actor);
  const own = await ownProjectIds(actor, employeeId);
  return isOwnProject(project, own, (project.teamMembers || []).map((m: any) => m.employeeId), { read: false });
}
const ownOnlyDenied = () =>
  NextResponse.json(
    { error: "This project is not one of yours (not your BOQ/quotation, inquiry or assigned team), so it is hidden in own-only visibility.", code: "VISIBILITY_OWN_ONLY" },
    { status: 403 }
  );
/** BOQ tab freeze while a revision is under approval (fix2-A): adding
 * lines underneath the approver diverged the tab from the revision and
 * the extra line was silently discarded at lock. */
async function revisionWaitingFreeze(projectId: string): Promise<NextResponse | null> {
  const open = await (prisma as any).projectBoqRevision
    .findFirst({
      where: { projectId, status: { in: ["waiting_approval", "manager_approved"] } },
      select: { revisionNo: true, status: true },
    })
    .catch(() => null);
  if (!open) return null;
  return NextResponse.json(
    {
      error: `BOQ revision R${open.revisionNo} is ${String(open.status).replace(/_/g, " ")} — BOQ lines cannot be added/edited/deleted underneath the approver. Reject it back to draft first, or wait for the contract lock and use a change order.`,
      code: "REVISION_WAITING",
    },
    { status: 409 }
  );
}

function permissionDenied(actor: ErpActor, what: string) {
  return NextResponse.json(
    {
      error: `Forbidden: role '${actor.role}' lacks permission '${what}'`,
      code: "PERMISSION_DENIED",
      role: actor.role,
    },
    { status: 403 }
  );
}

/**
 * Employee id behind an actor. Mobile actors carry the Employee id directly;
 * web actors carry the ErpUser id, which Employee.erpUserId links back to.
 */
async function resolveActorEmployeeId(actor: ErpActor): Promise<string | null> {
  if (!actor || !actor.id || actor.role === "anonymous") return null;
  const byId = await prisma.employee.findUnique({ where: { id: actor.id }, select: { id: true } });
  if (byId) return byId.id;
  const byUser = await prisma.employee.findUnique({ where: { erpUserId: actor.id }, select: { id: true } });
  return byUser?.id ?? null;
}

/** True when the actor is the assigned Project Manager of this project. */
async function isProjectPM(actor: ErpActor, project: { managerId?: string | null } | null): Promise<boolean> {
  if (!project?.managerId) return false;
  const empId = await resolveActorEmployeeId(actor);
  return !!empId && empId === project.managerId;
}

/**
 * Legacy task write gate (QA D5): projects.tasks alone used to let a
 * non-member outsider create/edit tasks on a project their list hides.
 * Writes now need the permission (or PM seat) AND project membership
 * (PM/AM/supervisor/engineer/team, or the inquiry/estimate owner),
 * unless the actor holds explicit view-all. Admin passes view-all.
 */
const TASK_PROJECT_SELECT = {
  id: true, managerId: true, assistantManagerId: true, supervisorId: true,
  engineerId: true, estimateId: true,
  teamMembers: { select: { employeeId: true } },
};
async function canWriteProjectTasks(actor: ErpActor, project: any): Promise<boolean> {
  const has = (k: string) => actorHasPermission(actor, k);
  if (!has("projects.tasks") && !(await isProjectPM(actor, project))) return false;
  if (visibilityProfile(actor).canViewAll) return true;
  const empId = await resolveActorEmployeeId(actor);
  const own = await ownProjectIds(actor, empId);
  const teamIds = (project?.teamMembers || []).map((m: any) => m.employeeId);
  return isOwnProject(project, own, teamIds, { read: false });
}
const TASK_PRIORITIES = ["low", "normal", "high", "critical"];
const TASK_STATUSES = ["Created", "Assigned", "Accepted", "InProgress", "Completed", "Verified", "Cancelled"];
/** Mirror of the workspace TASK_TRANSITIONS (QA D6: no Created->Verified jump). */
const TASK_TRANSITIONS: Record<string, string[]> = {
  Created: ["Created", "Assigned", "InProgress", "Cancelled"],
  Assigned: ["Assigned", "Created", "Accepted", "InProgress", "Cancelled"],
  Accepted: ["Accepted", "InProgress", "Cancelled"],
  InProgress: ["InProgress", "Assigned", "Completed", "Cancelled"],
  Completed: ["Completed", "InProgress", "Verified"],
  Verified: ["Verified", "Completed"],
  Cancelled: ["Cancelled"],
};
function taskTransitionError(from: string, to: string): string | null {
  const allowed = TASK_TRANSITIONS[from] || [from];
  return allowed.includes(to)
    ? null
    : `Task cannot move from ${from} to ${to} directly. Allowed next: ${allowed.filter((s) => s !== from).join(", ") || "none"}.`;
}

/**
 * Team allocation draft (module 04, 2026-12-24): AM allocates the team as
 * a draft, assigned PM approves/rejects with reason, roster applies only
 * on approval. No schema change this wave: the draft lives on the step-6
 * register record (kind budget_team, subtype team_allocation) with the
 * proposed roster as JSON in notes. A dedicated ProjectTeamAllocation
 * table is proposed in the build report SQL.
 */
const TEAM_ALLOCATION_ROLES = ["supervisor", "engineer", "foreman", "technician", "member"];
function parseTeamAllocation(doc: any) {
  if (!doc) return null;
  let parsed: any = {};
  try { parsed = JSON.parse(doc.notes || "{}"); } catch { parsed = {}; }
  return {
    id: doc.id, status: doc.status, title: doc.title, revisionNo: doc.revisionNo,
    submittedBy: doc.uploadedBy || parsed.submittedBy || null,
    submittedByEmployeeId: parsed.submittedByEmployeeId || null,
    submittedAt: parsed.submittedAt || null,
    approvedBy: doc.approvedBy || null,
    members: Array.isArray(parsed.members) ? parsed.members : [],
    decision: parsed.decision || null,
    createdAt: doc.createdAt,
  };
}
async function latestTeamAllocation(projectId: string) {
  const doc = await prisma.projectDocument.findFirst({
    where: { projectId, kind: "budget_team", subtype: "team_allocation" } as any,
    orderBy: [{ revisionNo: "desc" }, { createdAt: "desc" }],
  });
  return doc as any;
}
async function logProjectEvent(projectId: string, stage: string, action: string, actor: ErpActor, notes: string) {
  await (prisma as any).projectStageEvent.create({
    data: { projectId, stage: stage || "assigned", action, actor: actor.name, notes },
  }).catch(() => null);
}

/** Full single-project payload (existing shape + team/documents/expenses/DOs + money rollups). */
async function fetchProjectDetail(id: string) {
  const project = await prisma.project.findUnique({
    where: { id },
    include: {
      customer: true,
      boqItems: {
        include: { tasks: { include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } } } },
        orderBy: { itemCode: "asc" },
      },
      tasks: {
        include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
        orderBy: [{ startDate: "asc" }, { createdAt: "desc" }],
      },
      changeOrders: {
        orderBy: { createdAt: "desc" },
      },
      milestones: {
        orderBy: { targetDate: "asc" },
      },
      teamMembers: {
        include: { employee: { select: { id: true, name: true, designation: true } } },
        orderBy: { createdAt: "asc" },
      },
      documents: {
        orderBy: { createdAt: "desc" },
      },
      expenses: {
        orderBy: { createdAt: "desc" },
      },
      deliveryOrders: {
        orderBy: { createdAt: "desc" },
      },
    },
  });

  if (!project) return null;

  const [invoices, requisitions, billingGate, sourceEstimate, contractRevision] = await Promise.all([
    prisma.invoice.findMany({
      where: { projectId: id },
      orderBy: { createdAt: "desc" },
    }),
    prisma.purchaseRequisition.findMany({
      where: { projectId: id },
      include: { items: true },
      orderBy: { createdAt: "desc" },
    }),
    // WCC/MIR checklist for the Billing tab (module 03 G2.4): the same
    // gate the final bill re-checks, so "why can't I invoice?" is
    // answered on the billing screen, not only in Completion & Audit.
    wccMirBillingGate(id).catch(() => null),
    (project as any).estimateId
      ? prisma.estimate
          .findUnique({
            where: { id: (project as any).estimateId },
            select: {
              id: true,
              kind: true,
              estimateNumber: true,
              status: true,
              createdById: true,
              createdByName: true,
            },
          })
          .catch(() => null)
      : Promise.resolve(null),
    (prisma as any).projectBoqRevision
      .findFirst({
        where: { projectId: id, status: "contract" },
        orderBy: { revisionNo: "desc" },
        select: {
          revisionNo: true,
          status: true,
          totalSale: true,
          clientApprovedBy: true,
          clientApprovedAt: true,
        },
      })
      .catch(() => null),
  ]);

  const expenses = (project as any).expenses as Array<{ kind: string; amount: number }>;
  const expensesTotal = expenses.filter((e) => e.kind === "expense").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
  const pettyTopups = expenses.filter((e) => e.kind === "petty_topup").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
  // Real petty spends live on petty days/entries (audit C3): legacy
  // petty_spend expense rows are only a fallback for pre-flow projects.
  const pettyEntries = await (prisma as any).projectPettyCashEntry.findMany({ where: { projectId: id }, select: { amount: true } }).catch(() => []);
  const entrySpends = pettyEntries.reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
  const legacySpends = expenses.filter((e) => e.kind === "petty_spend").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
  const slips = await pettySlipTotals(id);
  const pettySpends = (entrySpends > 0 ? entrySpends : legacySpends) + slips.spent;
  const paidAmount = await projectPaidToDate(id);

  const paidInvoiceNumbers = new Set(
    invoices.filter((i: any) => i.status === "paid").map((i: any) => i.invoiceNumber)
  );
  if (paidInvoiceNumbers.size) {
    await prisma.projectMilestone
      .updateMany({
        where: { projectId: id, status: "billed", invoiceNumber: { in: [...paidInvoiceNumbers] } },
        data: { status: "paid" },
      })
      .catch(() => null);
  }
  return {
    ...project,
    milestones: ((project as any).milestones || []).map((m: any) =>
      m.status === "billed" && m.invoiceNumber && paidInvoiceNumbers.has(m.invoiceNumber)
        ? { ...m, status: "paid" }
        : m
    ),
    paidAmount,
    invoices,
    requisitions,
    expensesTotal,
    pettyBalance: round2(pettyTopups + slips.given - pettySpends),
    // Module 03: WCC/MIR final-bill gate + BOQ-vs-quotation distinction.
    billingGate: billingGate
      ? { ...billingGate, finalBillDocumentsReady: billingGate.ready }
      : null,
    sourceDocument: sourceDocumentSummary(sourceEstimate),
    contractBoq: contractBoqSummary(contractRevision, (project as any).boqStatus),
  };
}

/**
 * Shared billing core for progress invoices and the auditor-approved final bill:
 * sales tax, contract cap, invoice + GL posting + customer sub-ledger, atomically.
 * Numbering (verified 2026-12-18 unification): the invoice number is drawn
 * inside the transaction from DocumentSequenceService — the single
 * INV-YYYY-NNNN series shared with direct/estimate/job invoices. No
 * project-specific prefix or counter exists here; do not add one.
 *
 * Concurrency (C3/H11): a per-project advisory lock serializes every
 * billing door before the cap is read, and the per-customer receipt lock
 * (same key as receiveOnAccount) serializes advance consumption. The
 * final-bill status flip happens inside this transaction, and a duplicate
 * GL idempotency key aborts the whole billing instead of returning the
 * old journal to a caller that already created a second invoice.
 * Contract <= 0 is "not billable", never "uncapped" (C2).
 */
async function billProjectInvoice(opts: {
  project: any;
  invoiceAmount: number;
  milestoneId?: string | null;
  milestoneTitle?: string;
  percentage?: number;
  memoLabel: string;
  idempotencyKey?: string | null;
  actorName?: string;
  dueDate?: Date | null;
  /** progress/final bills may not consume the retention slice; retention bills may. */
  kind?: "progress" | "final" | "retention";
}): Promise<{ invoice: any } | { errorResponse: NextResponse }> {
  const { project, milestoneId, milestoneTitle, percentage, memoLabel } = opts;
  const projectId = project.id;
  const kind = opts.kind || "progress";
  let invoiceAmount = round2(Number(opts.invoiceAmount) || 0);
  if (invoiceAmount <= 0 || invoiceAmount > MAX_PROJECT_AMOUNT) {
    return {
      errorResponse: NextResponse.json(
        { error: `Invoice amount must be greater than zero and at most PKR ${MAX_PROJECT_AMOUNT.toLocaleString()}.` },
        { status: 400 }
      ),
    };
  }
  if (!project.customerId) {
    return {
      errorResponse: NextResponse.json(
        { error: "Project billing requires a linked customer so AR and the customer sub-ledger remain synchronized." },
        { status: 400 }
      ),
    };
  }
  const idempotencyKey =
    opts.idempotencyKey ?? (milestoneId ? `project_milestone_bill:${milestoneId}` : null);

  try {
    const invoice = await prisma.$transaction(
      async (tx) => {
        await advisoryLock(tx, `project_bill:${projectId}`);
        await advisoryLock(tx, `customer_receipt:${project.customerId}`);
        const fresh: any = await tx.project.findUnique({
          where: { id: projectId },
          include: { customer: true },
        });
        if (!fresh) throw new BillingConflict("Project not found.");
        if (fresh.hisaabStatus === "settled") {
          throw new BillingConflict("Hisaab is settled for this project; billing is closed. Unsettle hisaab first if a bill was missed.");
        }
        const contract = round2(Number(fresh.contractValue) || 0);
        if (!(contract > 0)) {
          throw new BillingConflict(
            "Project contract value is zero, so nothing is billable. Lock a priced contract BOQ / set the contract value before billing."
          );
        }
        const retention = retentionOf(fresh);
        if (retention > contract + 0.01) {
          throw new BillingConflict(
            `Retention held (PKR ${retention.toLocaleString()}) exceeds the contract value (PKR ${contract.toLocaleString()}); correct the retention before billing.`
          );
        }
        // Already-invoiced from the live invoices themselves (pre-tax
        // subtotal is the contract figure), never below the cache — a
        // drifted cache must not reopen billable headroom.
        const liveInvoices = await tx.invoice.findMany({
          where: { projectId, status: { not: "cancelled" } },
          select: { amount: true, subtotal: true },
        });
        const invoicedFromInvoices = round2(
          liveInvoices.reduce(
            (sum: number, i: any) => sum + (i.subtotal !== null && i.subtotal !== undefined ? Number(i.subtotal) || 0 : Number(i.amount) || 0),
            0
          )
        );
        const alreadyInvoiced = Math.max(round2(Number(fresh.invoicedAmount) || 0), invoicedFromInvoices);

        if (kind === "progress") {
          // H-3: freeze progress billing while a final bill is pending
          // OR approved-but-unposted, re-checked under project_bill lock.
          if (["pending_approval", "approved"].includes(String(fresh.finalBillStatus || ""))) {
            throw new BillingConflict("Progress billing is frozen while the final bill is pending/approved. Approve or reject the final bill first.");
          }
          if (fresh.boqStatus !== "approved") {
            throw new BillingConflict(
              `Progress billing needs an approved contract BOQ (current BOQ status: '${fresh.boqStatus}'). An approved quotation/estimate in Estimates is not a contract BOQ and cannot be billed.`
            );
          }
          if (!["assigned", "in_execution", "work_completed", "audit"].includes(String(fresh.stage))) {
            throw new BillingConflict(
              `Progress billing is not allowed at stage '${fresh.stage}'. The project must be awarded / in execution first.`
            );
          }
        }
        if (kind === "retention") {
          if (!["auditor_approved", "billed"].includes(String(fresh.completionStatus)) || fresh.auditStatus !== "cleared") {
            throw new BillingConflict("Retention can only be billed after completion audit is cleared.");
          }
          if (!(retention > 0)) throw new BillingConflict("No retention is held on this project.");
          const billedRetention = await tx.projectMilestone.aggregate({
            where: {
              projectId,
              title: "Retention release",
              status: { in: ["billed", "paid"] },
              ...(milestoneId ? { id: { not: milestoneId } } : {}),
            },
            _sum: { amount: true },
          });
          if ((Number(billedRetention._sum.amount) || 0) + invoiceAmount > retention + 0.01) {
            throw new BillingConflict(`Retention billed would exceed the retention held (PKR ${retention.toLocaleString()}).`);
          }
        }
        if (kind === "final") {
          if (fresh.completionStatus !== "auditor_approved" || fresh.auditStatus !== "cleared") {
            throw new BillingConflict(
              `Final bill requires an auditor-approved completion and cleared audit (completion: '${fresh.completionStatus}', audit: '${fresh.auditStatus}').`
            );
          }
          // Recompute the remaining amount under the lock: a progress bill
          // that landed first shrinks the final bill, never duplicates it.
          const retentionBilled = await tx.projectMilestone.aggregate({
            where: { projectId, title: "Retention release", status: { in: ["billed", "paid"] } },
            _sum: { amount: true },
          });
          const finalCap =
            (Number(retentionBilled._sum.amount) || 0) > 0 ? contract : Math.max(0, contract - retention);
          const recomputedFinal = round2(finalCap - alreadyInvoiced);
          // H-3: post the FROZEN amount Head approved, never a silently
          // recomputed smaller one. Drift = stale bill, refuse.
          if (Math.abs(recomputedFinal - invoiceAmount) > 0.01) {
            throw new BillingConflict(
              `Final bill amount PKR ${invoiceAmount.toLocaleString()} no longer matches the remaining contract slice PKR ${recomputedFinal.toLocaleString()} (billing changed after creation). Reject and recreate the final bill.`
            );
          }
          invoiceAmount = recomputedFinal;
          if (!(invoiceAmount > 0)) {
            throw new BillingConflict(
              retention > 0
                ? "Nothing left to bill before retention: contract minus retention has already been invoiced. Bill retention after the defect period."
                : "Nothing left to bill: the full contract value has already been invoiced."
            );
          }
        }
        if (kind === "final" || kind === "retention") {
          // WCC/MIR recheck under the billing lock (module 03 G2.1):
          // status flags alone never post a final/retention bill.
          const gate = await wccMirBillingGate(projectId, tx);
          if (!gate.ready) {
            throw new BillingConflict(
              `Final bill blocked: signed WCC + approved MIR are re-checked at billing time. Missing: ${gate.missing.join("; ")}`
            );
          }
        }
        const cap = kind === "retention" ? contract : Math.max(0, contract - retention);
        if (alreadyInvoiced + invoiceAmount > cap + 0.01) {
          throw new BillingConflict(
            kind === "retention"
              ? `Invoice would exceed the contract value: already invoiced PKR ${alreadyInvoiced.toLocaleString()} of PKR ${contract.toLocaleString()}.`
              : `Invoice would exceed the billable amount before retention: already invoiced PKR ${alreadyInvoiced.toLocaleString()} of PKR ${cap.toLocaleString()} (contract PKR ${contract.toLocaleString()} minus retention PKR ${retention.toLocaleString()}). Retention is billed separately after the defect period.`
          );
        }
        // Duplicate GL idempotency key = this bill already posted; abort
        // rather than create a second invoice against the old journal.
        if (idempotencyKey) {
          const existingJournal = await tx.journalEntry.findUnique({
            where: { idempotencyKey },
            select: { id: true },
          });
          if (existingJournal) {
            throw new BillingConflict("This bill has already been posted. Refresh the project to see the existing invoice.");
          }
        }
        // Idempotency: a milestone can be billed only once (conditional claim inside the tx).
        if (milestoneId) {
          const claimedMilestone = await tx.projectMilestone.updateMany({
            where: { id: milestoneId, projectId, status: { notIn: ["billed", "paid"] } },
            data: { status: "billed", billedAt: new Date() },
          });
          if (claimedMilestone.count !== 1) {
            throw new BillingConflict("This milestone has already been billed (or does not belong to this project).");
          }
        }

        // Sales tax on progress bills (Settings > Taxes). The contract figure stays tax-free.
        const { rates: taxRates, policy: taxPolicy } = await TaxSettingsService.load();
        const projectRate =
          taxPolicy.projects.enabled && !fresh.customer?.taxExempt
            ? findRate(taxRates, taxPolicy.projects.rateCode)
            : null;
        const projectTax = computeTax({
          gross: invoiceAmount,
          ratePercent: projectRate?.rate || 0,
          inclusive: taxPolicy.projects.pricesIncludeTax,
          applyAfterDiscount: true,
          rounding: taxPolicy.rounding,
        });
        const projectTaxAccount =
          projectTax.tax > 0 && projectRate
            ? await TaxSettingsService.accountFor(projectRate, "sales_tax_payable")
            : null;
        const billedTotal = projectTax.total;

        const [arAccount, revAccount] = await Promise.all([
          AccountMappingService.resolveAccount({
            transactionType: "job_revenue_receivable",
            prismaClient: tx,
          }),
          AccountMappingService.resolveAccount({
            transactionType: "job_revenue_sales",
            prismaClient: tx,
          }),
        ]);
        const invoiceNumber = await DocumentSequenceService.nextInvoiceNumber(tx);
        const createdInvoice = await tx.invoice.create({
          data: {
            invoiceNumber,
            projectId,
            customerId: fresh.customerId,
            customerName: fresh.customer?.name || "Client",
            amount: billedTotal,
            status: "unpaid",
            taxApplied: true,
            subtotal: invoiceAmount,
            taxAmount: projectTax.tax,
            taxRate: projectTax.tax > 0 ? projectTax.ratePercent : 0,
            taxCode: projectTax.tax > 0 ? projectRate?.code ?? null : null,
            taxName: projectTax.tax > 0 ? projectRate?.name ?? null : null,
            taxInclusive: projectTax.tax > 0 ? projectTax.inclusive : false,
            // Stamp the origin estimate (C1) so the estimate door's
            // prior-invoiced aggregate sees project-billed money too.
            estimateId: fresh.estimateId || null,
            sourceType: "project",
            amountPaid: 0,
            balanceDue: billedTotal,
            dueDate: opts.dueDate || null,
            issuedAt: new Date(),
            description: `${memoLabel} — ${fresh.name} (${fresh.projectNumber})`,
            createdByName: opts.actorName || null,
          } as any,
        });

        await tx.project.update({
          where: { id: projectId },
          data: {
            invoicedAmount: round2(alreadyInvoiced + invoiceAmount),
            ...(kind === "final"
              ? {
                  completionStatus: "billed",
                  finalBillStatus: "billed",
                  finalBillInvoiceId: createdInvoice.id,
                  status: "completed",
                  stage: "billed",
                }
              : {}),
          } as any,
        });
        if (milestoneId) {
          await tx.projectMilestone.update({
            where: { id: milestoneId },
            data: { status: "billed", invoiceNumber, billedAt: new Date() },
          });
        } else if (milestoneTitle) {
          await tx.projectMilestone.create({
            data: {
              projectId,
              title: milestoneTitle,
              percentage: Number(percentage) || 0,
              amount: invoiceAmount,
              status: "billed",
              invoiceNumber,
              billedAt: new Date(),
            },
          });
        }

        const entry = await AccountsPostingService.post({
          memo: `${memoLabel} ${invoiceNumber} for Project: "${fresh.name}"`,
          refType: "project_revenue",
          refId: createdInvoice.id,
          idempotencyKey,
          postedBy: opts.actorName || "Project Billing System",
          lines: [
            {
              accountId: arAccount.id,
              debit: billedTotal,
              credit: 0,
              partyType: "customer",
              partyId: fresh.customerId,
            },
            { accountId: revAccount.id, debit: 0, credit: Math.round((billedTotal - (projectTaxAccount ? projectTax.tax : 0)) * 100) / 100 },
            ...(projectTaxAccount ? [{ accountId: projectTaxAccount.id, debit: 0, credit: projectTax.tax }] : []),
          ],
          tx,
        });
        await SubLedgerService.recordCustomerEntry({
          customerId: fresh.customerId!,
          entryType: "invoice",
          documentNumber: invoiceNumber,
          journalEntryId: entry.id,
          debit: billedTotal,
          credit: 0,
          notes: `${memoLabel} invoice for Project: ${fresh.name}`,
          tx,
        });
        // Advance adjustment under the customer lock (Dr 21105 / Cr AR).
        // When this project recorded an advance, adjustment is capped at
        // its unadjusted remainder so another project's advance is not
        // consumed here (H11); with no recorded project advance, a
        // customer on-account advance settles as before.
        {
          const available = await CustomerReceiptService.availableAdvance(tx as any, fresh.customerId);
          const recordedAdvance = round2(Number(fresh.advanceAmount) || 0);
          const projectAdvanceRemaining =
            recordedAdvance > 0
              ? Math.max(0, round2(recordedAdvance - (Number(fresh.advanceAdjustedAmount) || 0)))
              : available;
          const adjustAmount = round2(Math.min(available, billedTotal, projectAdvanceRemaining));
          if (adjustAmount > 0.005) {
            const [advAccount, arOffsetAccount] = await Promise.all([
              AccountMappingService.resolveAccount({ transactionType: "customer_advance_liability", prismaClient: tx }),
              AccountMappingService.resolveAccount({ transactionType: "customer_payment_receivable", prismaClient: tx }),
            ]);
            await AccountsPostingService.post({
              memo: `Advance adjusted against invoice ${invoiceNumber} (${fresh.customer?.name || "Client"})`,
              refType: "customer_payment",
              refId: createdInvoice.id,
              postedBy: opts.actorName || "Project Billing System",
              lines: [
                { accountId: advAccount.id, debit: adjustAmount, credit: 0, partyType: "customer", partyId: fresh.customerId },
                { accountId: arOffsetAccount.id, debit: 0, credit: adjustAmount, partyType: "customer", partyId: fresh.customerId },
              ],
              tx,
            });
            await tx.project.update({
              where: { id: projectId },
              data: {
                paidAmount: { increment: adjustAmount },
                advanceAdjustedAmount: { increment: adjustAmount },
              } as any,
            });
          }
        }
        // Sync money caches from the GL truth (M6): amountPaid/balanceDue
        // and milestone paid status move with the advance adjustment.
        const paid = round2(await CustomerReceiptService.paidToDate(tx as any, createdInvoice.id));
        const fullyPaid = paid >= billedTotal - 0.01;
        await tx.invoice.update({
          where: { id: createdInvoice.id },
          data: {
            amountPaid: paid,
            balanceDue: round2(Math.max(0, billedTotal - paid)),
            status: fullyPaid ? "paid" : paid > 0 ? "partially_paid" : "unpaid",
          } as any,
        });
        if (fullyPaid) {
          await tx.projectMilestone.updateMany({
            where: { projectId, invoiceNumber },
            data: { status: "paid" },
          });
        }
        if (kind === "final") {
          try {
            await (tx as any).projectStageEvent.create({
              data: {
                projectId,
                stage: "billed",
                action: "create_final_bill",
                actor: opts.actorName || "Project Billing System",
                notes: `Final bill ${invoiceNumber}`,
              },
            });
          } catch {
            /* timeline must never break billing */
          }
        }
        return tx.invoice.findUnique({ where: { id: createdInvoice.id } });
      },
      { maxWait: 10000, timeout: 30000 }
    );

    return { invoice };
  } catch (e: any) {
    if (e instanceof BillingConflict) return { errorResponse: NextResponse.json({ error: e.message }, { status: 409 }) };
    throw e;
  }
}

async function projectDeleteGuard(projectId: string): Promise<NextResponse | null> {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { invoicedAmount: true, paidAmount: true, stage: true, completionStatus: true, boqStatus: true, contractValue: true } as any });
  if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  // Locked contract (fix2-A P1): a client-locked BOQ revision / approved
  // BOQ is a contract record — never deletable, even by its creator.
  const contractRev = await (prisma as any).projectBoqRevision
    .findFirst({ where: { projectId, status: "contract" }, select: { revisionNo: true } })
    .catch(() => null);
  // Open approval (fix3-A P2): deleting under a waiting/manager-approved
  // revision silently vanished the approver's queue item. Reject/discard
  // the revision first. Draft revisions may still be deleted with project.
  const openRev = await (prisma as any).projectBoqRevision
    .findFirst({ where: { projectId, status: { in: ["waiting_approval", "manager_approved"] } }, select: { revisionNo: true, status: true } })
    .catch(() => null);
  if (openRev) {
    return NextResponse.json(
      { error: `BOQ revision R${openRev.revisionNo} is ${String(openRev.status).replace(/_/g, " ")} — a project cannot be deleted while a revision is awaiting approval. Reject the revision first, then delete.`, code: "REVISION_WAITING" },
      { status: 409 }
    );
  }
  if (contractRev || (project as any).boqStatus === "approved") {
    return NextResponse.json(
      { error: `A project with a locked contract BOQ${contractRev ? ` (R${contractRev.revisionNo})` : ""} cannot be deleted. Close it instead; contract changes go through revisions/change orders.`, code: "CONTRACT_LOCKED" },
      { status: 409 }
    );
  }
  const invoiceCount = await prisma.invoice.count({ where: { projectId } });
  if (invoiceCount > 0 || Number((project as any).invoicedAmount) > 0 || Number((project as any).paidAmount) > 0) {
    return bad("A project with invoices / receipts cannot be deleted (GL and customer ledger would orphan). Close it instead.");
  }
  if (["billed", "closed", "warranty"].includes(String((project as any).stage))) {
    return bad(`A project at stage '${(project as any).stage}' cannot be deleted.`);
  }
  return null;
}

export async function GET(req: NextRequest) {
  // Projects are their own module (client role spec): read access is
  // projects.view, NOT the jobs directory key. Actors without it fall back
  // to PM / team membership scoping below. (Battery finding 2026-11-17:
  // the jobs.view_directory fallback let the job-creation-only Creator role
  // read every project.)
  const gate = await requireJobsPermission(req, "projects.view");
  try {
    const { searchParams } = new URL(req.url);
    const search = searchParams.get("search");
    const status = searchParams.get("status");
    const id = searchParams.get("id");

    // Creator visibility toggle (module 03 G4): ?scope=mine|own|all
    // (alias ?visibility=). Creator roles (salesman shape) default to
    // own-only and cannot widen to all without a view_all grant;
    // oversight/operational roles default to all and may narrow to mine.
    const scopeRaw = String(searchParams.get("scope") || searchParams.get("visibility") || "")
      .trim()
      .toLowerCase();
    if (scopeRaw && !["mine", "own", "all"].includes(scopeRaw)) {
      return NextResponse.json(
        { error: `Invalid visibility scope '${scopeRaw}'. Use scope=mine or scope=all.`, code: "VISIBILITY_SCOPE_INVALID" },
        { status: 400 }
      );
    }
    const requestedScope = scopeRaw === "own" ? "mine" : scopeRaw || null;
    const profile = visibilityProfile(gate.actor);

    // Actors without projects.view fall back to PM / team membership scoping.
    const hasProjectsView = !gate.error;
    if (requestedScope === "all" && !profile.canViewAll) {
      return NextResponse.json(
        {
          error:
            "Your role sees only its own projects (created BOQ/quotation, logged inquiry, or assigned team). Viewing all projects needs the projects.view_all permission.",
          code: "VISIBILITY_SCOPE_DENIED",
          scope: "mine",
          canViewAll: false,
        },
        { status: 403 }
      );
    }
    const effectiveScope = !hasProjectsView
      ? "mine"
      : requestedScope || (profile.canViewAll ? "all" : "mine");
    const memberEmployeeId = await resolveActorEmployeeId(gate.actor);
    if (!hasProjectsView) {
      // Auth failures (401/503 from token verification) are not curable by membership.
      if (!gate.error || gate.error.status !== 403) return gate.error;
      if (!memberEmployeeId) return gate.error;
    }
    const own = await ownProjectIds(gate.actor, memberEmployeeId);

    if (id) {
      const detail = await fetchProjectDetail(id);
      if (!detail) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
      // Site masking by PROJECT ROLE (slice02 P0-6 / slice03 P0-6), even
      // when the ERP role holds projects.view.
      const actorEmpId = memberEmployeeId;
      const teamEmployeeIds = ((detail as any).teamMembers || []).map((m: any) => m.employeeId);
      const isMember =
        !!actorEmpId &&
        (detail.managerId === actorEmpId ||
          (detail as any).assistantManagerId === actorEmpId ||
          (detail as any).supervisorId === actorEmpId ||
          (detail as any).engineerId === actorEmpId ||
          teamEmployeeIds.includes(actorEmpId));
      if (!hasProjectsView && !isMember) return gate.error;
      // Own-only enforcement on detail-by-id too (module 03 G4): a
      // creator-scoped actor (or anyone who asked for scope=mine) cannot
      // open another creator's project, its invoices or its BOQ costs.
      const isMine = isOwnProject(detail, own, teamEmployeeIds);
      if (hasProjectsView && !profile.canViewAll && !isMine) {
        return NextResponse.json(
          {
            error:
              "This project is not one of yours (not your BOQ/quotation, inquiry or assigned team), so it is hidden in own-only visibility.",
            code: "VISIBILITY_OWN_ONLY",
            scope: "mine",
            canViewAll: profile.canViewAll,
          },
          { status: 403 }
        );
      }
      (detail as any).visibility = {
        scope: effectiveScope,
        isMine,
        canViewAll: profile.canViewAll,
        creatorScoped: profile.creatorScoped,
      };
      // Money masking by seat (QA 2026-12-25 P1-2/H-8): draftsman/
      // engineer, supervisor and team members get no contract, budget,
      // cost, margin, invoices, expenses or milestone money. The old
      // siteOnly test excluded the engineer seat, so a seated draftsman
      // received contractValue/totalBudget/costRate/marginPercent.
      const moneyMasked = isMoneyMaskedViewer(gate.actor, detail, actorEmpId, teamEmployeeIds, isMine, profile.canSeeCosts);
      const engineerSeat = !!actorEmpId && (detail as any).engineerId === actorEmpId;
      let maskedDetail: any = detail;
      if (moneyMasked) {
        maskedDetail = maskProjectMoney(detail as any);
        // Engineer/draftsman keeps the drawing register (their work);
        // other site members keep the site-filtered document set.
        if (!engineerSeat && isMember) {
          maskedDetail.documents = filterDocumentsForSite(((detail as any).documents || []) as any);
        }
      }
      // Rights model: PRs are invisible to purchasing/accountant etc. — the
      // project payload must not embed requisitions for them.
      if (!canViewPrs((k) => actorHasPermission(gate.actor, k))) {
        return NextResponse.json({ ...maskedDetail, requisitions: [] });
      }
      return NextResponse.json(maskedDetail);
    }

    const where: any = {};
    if (status && status !== "ALL") {
      where.status = status;
    }

    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { name: { contains: q, mode: "insensitive" } },
        { projectNumber: { contains: q, mode: "insensitive" } },
        { customer: { name: { contains: q, mode: "insensitive" } } },
      ];
    }

    if (!hasProjectsView) {
      const membership = {
        OR: [{ managerId: memberEmployeeId }, { teamMembers: { some: { employeeId: memberEmployeeId } } }],
      };
      if (where.OR) {
        where.AND = [{ OR: where.OR }, membership];
        delete where.OR;
      } else {
        where.AND = [membership];
      }
    } else if (effectiveScope === "mine") {
      const mine = ownProjectsWhere(own);
      if (where.OR) {
        where.AND = [{ OR: where.OR }, mine];
        delete where.OR;
      } else {
        where.AND = [mine];
      }
    }

    const limitRaw = Number(searchParams.get("limit"));
    const offsetRaw = Number(searchParams.get("offset"));
    const take = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.trunc(limitRaw)) : 200;
    const skip = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.trunc(offsetRaw) : 0;
    const projects = await prisma.project.findMany({
      where,
      take,
      skip,
      include: {
        customer: true,
        boqItems: {
          include: { tasks: true },
          orderBy: { itemCode: "asc" },
        },
        tasks: {
          include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
          orderBy: { createdAt: "desc" },
        },
        changeOrders: {
          orderBy: { createdAt: "desc" },
        },
        milestones: {
          orderBy: { targetDate: "asc" },
        },
        teamMembers: {
          select: { employeeId: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // Tag each row with its source document (quotation vs BOQ vs
    // estimate — module 03 G1.4) and own/all visibility, and keep BOQ
    // cost/margin out of non-oversight, non-own list payloads (G4.1).
    const estimateIds = [...new Set(projects.map((p: any) => p.estimateId).filter(Boolean))];
    const sourceEstimates = estimateIds.length
      ? await prisma.estimate
          .findMany({
            where: { id: { in: estimateIds } },
            select: {
              id: true,
              kind: true,
              estimateNumber: true,
              status: true,
              createdById: true,
              createdByName: true,
            },
          })
          .catch(() => [] as any[])
      : [];
    const sourceById = new Map(sourceEstimates.map((e: any) => [e.id, e]));
    // No projects.view and not a member of anything: a clean 403, not a
    // 200-empty list (QA 2026-12-25 P2-5, purchasing direct /projects).
    if (!hasProjectsView && projects.length === 0) return gate.error;
    const rows = projects.map((p: any) => {
      const teamEmployeeIds = (p.teamMembers || []).map((m: any) => m.employeeId);
      const isMine = isOwnProject(p, own, teamEmployeeIds);
      const row: any = {
        ...p,
        sourceDocument: sourceDocumentSummary(p.estimateId ? sourceById.get(p.estimateId) : null),
        visibility: { scope: effectiveScope, isMine, canViewAll: profile.canViewAll },
      };
      return isMoneyMaskedViewer(gate.actor, p, memberEmployeeId, teamEmployeeIds, isMine, profile.canSeeCosts)
        ? maskProjectMoney(row)
        : row;
    });

    return NextResponse.json(rows, {
      headers: {
        "X-Visibility-Scope": effectiveScope,
        "X-Visibility-Can-View-All": String(profile.canViewAll),
      },
    });
  } catch (err: any) {
    console.error("Error in GET /api/projects:", err);
    return NextResponse.json({ error: "Failed to load projects. Please retry." }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return resolved.error;
  const actor = resolved.actor;
  if (!actor.role || actor.role === "anonymous") {
    return NextResponse.json(
      {
        error:
          "Forbidden: missing actor role. Send x-actor-role (and optionally x-actor-name / x-user-id) or a mobile Bearer token.",
        code: "PERMISSION_DENIED",
      },
      { status: 403 }
    );
  }
  const has = (key: string) => actorHasPermission(actor, key);
  try {
    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Request body must be valid JSON.", code: "INVALID_JSON" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Request body must be a JSON object.", code: "INVALID_JSON" }, { status: 400 });
    }
    const { action, ...payload } = body;
    // Id fields are text (pass4-01 P3): a numeric customerId/projectId
    // used to reach Prisma and leak a 500. Refuse non-text ids up front.
    for (const f of ["projectId", "id", "customerId", "boqItemId", "milestoneId", "taskId", "documentId", "employeeId", "assignedTechnicianId", "spentById", "changeOrderId", "estimateId", "invoiceId"] as const) {
      const v = (payload as any)[f];
      if (v !== undefined && v !== null && v !== "" && typeof v !== "string") {
        return NextResponse.json({ error: `${f} must be a text id.` }, { status: 400 });
      }
    }

    // ==========================================
    // 1. DIRECT PROCUREMENT LINKING
    // ==========================================
    if (action === "create_requisition_from_boq") {
      // This creates a purchase requisition, so it follows PR-create rights
      // (storekeeper only) — projects.manage must not bypass that model.
      if (!has("procurement.pr.create")) {
        return permissionDenied(actor, "procurement.pr.create");
      }
      const { projectId, boqItemIds, department, priority, dateRequired, notes } = payload;
      if (!projectId || !boqItemIds || !Array.isArray(boqItemIds) || boqItemIds.length === 0) {
        return NextResponse.json({ error: "Project ID and at least one BOQ item are required." }, { status: 400 });
      }
      if (new Set(boqItemIds).size !== boqItemIds.length) {
        return NextResponse.json({ error: "Duplicate BOQ items are not allowed." }, { status: 400 });
      }
      if (priority && !isValidPrPriority(priority)) {
        return NextResponse.json({ error: `Invalid priority '${priority}'. Use Low, Normal, High, or Urgent.` }, { status: 400 });
      }
      const parsedDateRequired = dateRequired ? parsePktDate(dateRequired) : null;
      if (dateRequired && !parsedDateRequired) {
        return NextResponse.json({ error: "Date required must be a valid date." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
      if ((project as any).boqStatus !== "approved") {
        return bad(`BOQ requisition needs an approved BOQ (current BOQ status: '${(project as any).boqStatus}').`);
      }
      {
        const contractRev = await (prisma as any).projectBoqRevision.findFirst({
          where: { projectId, status: "contract" }, select: { id: true },
        }).catch(() => null);
        if (!contractRev) {
          return bad("BOQ requisition needs a client-approved contract BOQ revision first (BOQ Revisions tab) — the legacy BOQ approval flag alone is not a contract.");
        }
      }
      // Overrun gate per BOQ line before the PR commitment exists (H3):
      // remaining quantity at quoted cost rate, honouring warn/block.
      {
        const gateItems = await prisma.bOQItem.findMany({ where: { id: { in: boqItemIds }, projectId } });
        for (const item of gateItems) {
          if (isPendingCoItem(item)) {
            return bad(`BOQ item '${item.description}' belongs to a pending change order and cannot be requisitioned until the change order is approved.`);
          }
          const remainingQty = Math.max(
            0,
            (Number(item.plannedQty) || 0) - Math.max(Number(item.completedQty) || 0, Number(item.actualQty) || 0)
          );
          const costRate = Number((item as any).costRate) > 0 ? Number((item as any).costRate) : Number(item.unitRate) || 0;
          const gate = await overrunGate({
            project,
            actorName: actor.name,
            payload,
            addAmount: round2(remainingQty * costRate),
            boqItemId: item.id,
            head: "material",
            title: `BOQ requisition: ${item.description}`,
          });
          if ("blocked" in gate) {
            return NextResponse.json({ error: gate.blocked.message, ...gate.blocked.detail }, { status: gate.blocked.status });
          }
        }
      }
      let requisition: any;
      try {
        requisition = await prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `proc-boq-pr:${projectId}`);
          const boqItems = await tx.bOQItem.findMany({ where: { id: { in: boqItemIds } } });
          if (boqItems.length !== boqItemIds.length) {
            throw Object.assign(new Error("BOQ item not found."), { status: 404 });
          }
          const foreign = boqItems.filter((b) => b.projectId !== projectId);
          if (foreign.length) {
            throw Object.assign(new Error("BOQ item does not belong to this project."), { status: 400 });
          }
          for (const b of boqItems) {
            if (!(b.plannedQty > 0) || !(b.unitRate >= 0)) {
              throw Object.assign(new Error(`BOQ item '${b.description}' has an invalid quantity or rate and cannot be requisitioned.`), { status: 400 });
            }
            if (isPendingCoItem(b)) {
              throw Object.assign(new Error(`BOQ item '${b.description}' belongs to a pending change order and cannot be requisitioned yet.`), { status: 400 });
            }
            const remaining = Math.max(0, b.plannedQty - Math.max(Number(b.completedQty) || 0, Number(b.actualQty) || 0));
            if (!(remaining > 0)) {
              throw Object.assign(new Error(`BOQ item '${b.description}' is already fully completed/used; nothing left to requisition.`), { status: 400 });
            }
          }
          // Double-order guard (linkage O-6): material already
          // AM-accepted through the material chain must be ordered via
          // its shortfall PR, not again from the BOQ door.
          const acceptedMaterial = await (tx as any).projectMaterialRequest.findFirst({
            where: { projectId, boqItemId: { in: boqItemIds }, status: { in: ["accepted", "partially_issued", "issued"] }, prId: null },
            select: { title: true },
          }).catch(() => null);
          if (acceptedMaterial) {
            throw Object.assign(new Error(`Material '${acceptedMaterial.title}' is already AM-accepted in the material chain. Order it via the material shortfall PR so it is not ordered twice.`), { status: 409, code: "MATERIAL_ALREADY_ACCEPTED" });
          }
          const already = await tx.purchaseRequisitionItem.findFirst({
            where: { boqItemId: { in: boqItemIds }, pr: { status: { notIn: ["void", "rejected"] } } },
            include: { pr: { select: { prNumber: true } } },
          });
          if (already) {
            throw Object.assign(new Error(`BOQ item is already requisitioned on ${already.pr.prNumber}. It cannot be requisitioned again.`), { status: 409 });
          }
          const prNumber = await generateProjectPrNumber(tx);
          const created = await tx.purchaseRequisition.create({
            data: {
              prNumber,
              // Requester is the signed actor, never a client-supplied name.
              requestedBy: actor.name,
              department: department || "HVAC Project Execution",
              site: `${project.name} (${project.projectNumber})`,
              dateRequired: parsedDateRequired,
              projectCode: project.projectNumber,
              projectId: project.id,
              priority: priority || "Normal",
              notes: notes || `Direct procurement requisition generated from BOQ items for project ${project.projectNumber}`,
              status: "draft",
              items: {
                create: boqItems.map((item) => ({
                  boqItemId: item.id,
                  itemCode: item.itemCode,
                  description: item.description,
                  // Remaining quantity only, at quoted COST rate (L3/H5):
                  // sale rate would inflate the commitment and the gate.
                  quantity: Math.max(0, item.plannedQty - Math.max(Number(item.completedQty) || 0, Number(item.actualQty) || 0)),
                  unit: item.unit,
                  estimatedPrice: Number((item as any).costRate) > 0 ? Number((item as any).costRate) : item.unitRate,
                })),
              },
            },
            include: { items: true },
          });
          // BOQ status flips to "procuring" when the PR is submitted in
          // procurement, not while it is still a draft here (L3).
          return created;
        }, { maxWait: 10000, timeout: 30000 });
      } catch (err: any) {
        if (typeof err?.status === "number") {
          return NextResponse.json({ error: err.message }, { status: err.status });
        }
        if (err?.code === "P2002") {
          return NextResponse.json({ error: "This requisition already exists. Refresh and retry." }, { status: 409 });
        }
        throw err;
      }
      await logProcurementActivity({
        entityType: "PurchaseRequisition",
        entityId: requisition.id,
        entityNumber: requisition.prNumber,
        action: `Purchase requisition ${requisition.prNumber} saved as draft from project BOQ by ${actor.name}`,
        actorName: actor.name,
        actorRole: actor.role,
        actorId: actor.id,
      });
      return NextResponse.json(requisition, { status: 201 });
    }

    // ==========================================
    // 2. MILESTONE & PROGRESS BILLING
    // ==========================================
    if (action === "generate_progress_invoice") {
      // Progress billing: manage or accounts (create_bill). Auditor holds
      // neither (create_bill revoked in auditor defaults).
      // Head retention door (fix3-A, pass3-03 D1 remaining leg):
      // projects.final_bill_approve (Head) may invoice the RETENTION
      // milestone only — scoped after the milestone loads below, so Head
      // does not gain general progress billing.
      const headRetentionDoor = !has("projects.manage") && !has("projects.create_bill") && has("projects.final_bill_approve");
      if (!has("projects.manage") && !has("projects.create_bill") && !headRetentionDoor) return permissionDenied(actor, "projects.manage' or 'projects.create_bill (progress billing)");
      const { projectId, milestoneId, amount } = payload;
      if (!projectId || !milestoneId) {
        return NextResponse.json({ error: "Project ID and milestoneId are required — progress invoices bill a defined milestone at its exact amount." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId }, include: { customer: true } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      const milestone = await prisma.projectMilestone.findFirst({ where: { id: milestoneId, projectId } });
      if (!milestone) return NextResponse.json({ error: "Milestone not found on this project." }, { status: 404 });
      if (milestone.status === "billed" || milestone.status === "paid") {
        return NextResponse.json({ error: "This milestone has already been billed." }, { status: 409 });
      }
      const milestoneAmount = round2(Number(milestone.amount) || 0);
      if (!(milestoneAmount > 0)) return bad("Milestone amount must be greater than zero before billing.");
      if (amount !== undefined && amount !== null && Math.abs(round2(Number(amount)) - milestoneAmount) > 0.01) {
        return bad(`Invoice amount must equal the milestone amount (PKR ${milestoneAmount.toLocaleString()}). Edit the milestone first if the certified amount changed.`);
      }
      const isRetention = milestone.title === "Retention release";
      if (headRetentionDoor && !isRetention) {
        return permissionDenied(actor, "projects.manage' or 'projects.create_bill (Head of Accounts may invoice the retention milestone only)");
      }
      if (!isRetention && (project as any).boqStatus !== "approved") {
        return bad(`Progress billing needs an approved BOQ (current BOQ status: '${(project as any).boqStatus}').`);
      }
      const stage = String((project as any).stage || "");
      const billableStages = isRetention
        ? ["billed", "closed", "warranty"]
        : ["assigned", "in_execution", "work_completed", "audit"];
      if (!isRetention && ["pending_approval", "approved"].includes(String((project as any).finalBillStatus || ""))) {
        return NextResponse.json({ error: "Progress billing is frozen while the final bill is pending/approved.", code: "FINAL_BILL_PENDING" }, { status: 409 });
      }
      if (!billableStages.includes(stage)) {
        return bad(
          isRetention
            ? `Retention billing is not allowed at stage '${stage}'.`
            : `Progress billing is not allowed at stage '${stage}'. The project must be awarded / in execution first.`
        );
      }
      if (isRetention) {
        if (!(project as any).finalBillInvoiceId) {
          return NextResponse.json({ error: "Retention is billed after the final bill (stage 13). Create and approve the final bill first.", code: "FINAL_BILL_REQUIRED" }, { status: 400 });
        }
        if (!["auditor_approved", "billed"].includes(String((project as any).completionStatus)) || (project as any).auditStatus !== "cleared") {
          return bad("Retention can only be billed after completion audit is cleared.");
        }
        const defectEnd = (project as any).defectPeriodEnd ? new Date((project as any).defectPeriodEnd) : null;
        if (defectEnd && defectEnd.getTime() > Date.now()) {
          // Early retention release needs a reason and an approver-grade
          // permission, not just projects.manage + force (M1/L2).
          const forceReason = String(payload.forceReason || payload.notes || "").trim();
          if (!payload.force || !forceReason) {
            return bad(`Defect period ends ${pktDateString(defectEnd)} — retention is not due yet. Early release needs force=true and a forceReason.`);
          }
          if (!has("projects.final_bill_approve") && !has("projects.approve_overrun")) {
            return NextResponse.json({ error: "Early retention release needs Head of Accounts (projects.final_bill_approve) or an overrun approver — accounts cannot approve their own early release.", code: "EARLY_RETENTION_APPROVER" }, { status: 403 });
          }
        }
        if (retentionOf(project) > 0 && Math.abs(milestoneAmount - retentionOf(project)) > 0.01) {
          return bad(`Retention milestone amount must equal retention held (PKR ${retentionOf(project).toLocaleString()}).`);
        }
      }
      if (!isRetention) {
        // Contract BOQ must be client-locked (revision), not just the
        // legacy boqStatus flag.
        const contractRev = await (prisma as any).projectBoqRevision.findFirst({
          where: { projectId, status: "contract" }, select: { id: true },
        }).catch(() => null);
        if (!contractRev) {
          // BOQ vs quotation (module 03 G1.4): name the source document
          // so nobody mistakes an approved quotation/BOQ in Estimates
          // for the billable contract BOQ.
          const source = (project as any).estimateId
            ? await prisma.estimate
                .findUnique({
                  where: { id: (project as any).estimateId },
                  select: { kind: true, estimateNumber: true },
                })
                .catch(() => null)
            : null;
          const sourceLabel = source
            ? ` This project came from ${SOURCE_DOC_LABELS[String(source.kind || "estimate")] || "Estimate"} ${source.estimateNumber || ""} in Estimates, which is a pre-contract document and is never billed directly.`
            : "";
          return NextResponse.json(
            {
              error: `Progress billing needs a client-approved contract BOQ revision first (BOQ Revisions tab).${sourceLabel}`,
              code: "CONTRACT_BOQ_REQUIRED",
            },
            { status: 400 }
          );
        }
        // Final slice is audit-gated: progress bills cannot consume the
        // whole contract-minus-retention before audit clearance, and no
        // progress billing once completion is submitted/auditing — the
        // remainder is the final bill after audit.
        const auditCleared = (project as any).auditStatus === "cleared";
        if (!auditCleared && ["work_completed", "audit"].includes(stage)) {
          return bad("Progress billing is closed once work completion is submitted. The remaining amount is billed as the final bill after audit clearance.");
        }
        const cap = Math.max(0, (Number(project.contractValue) || 0) - retentionOf(project));
        const invoiced = Number(project.invoicedAmount) || 0;
        if (!auditCleared && cap > 0 && invoiced + milestoneAmount >= cap - 0.01) {
          return bad(
            `Progress billing cannot consume the final slice (contract minus retention PKR ${cap.toLocaleString()}) before audit clearance. Bill a smaller progress milestone now; the remainder is the final bill after audit.`
          );
        }
      }
      const dueDate = payload.dueDate ? parsePktDate(payload.dueDate) : null;
      if (payload.dueDate && !dueDate) return bad("dueDate must be a valid date.");
      const result = await billProjectInvoice({
        project,
        invoiceAmount: milestoneAmount,
        milestoneId,
        memoLabel: isRetention ? "Retention release" : "Progress billing",
        kind: isRetention ? "retention" : "progress",
        actorName: actor.name,
        dueDate,
      });
      if ("errorResponse" in result) return result.errorResponse;
      return NextResponse.json({ invoice: result.invoice, message: "Progress billing invoice generated successfully" }, { status: 201 });
    }

    // ==========================================
    // 3. CHANGE ORDERS & BOQ REVISIONS
    // ==========================================
    if (action === "create_change_order") {
      const { projectId, title, description, requestedBy, amountImpact, daysImpact, newBoqItems = [] } = payload;
      if (!projectId || !title || !String(title).trim()) {
        return NextResponse.json({ error: "Project ID and change order title are required." }, { status: 400 });
      }
      if (!Number.isFinite(numOrNaN(amountImpact)) || Math.abs(numOrNaN(amountImpact)) > MAX_PROJECT_AMOUNT) {
        return NextResponse.json({ error: "Invalid amount impact." }, { status: 400 });
      }
      const amount = round2(numOrNaN(amountImpact));
      if (amount === 0) return bad("Change order amount impact cannot be zero — a variation must change the contract (positive addition or negative deduction).");
      if (daysImpact !== undefined && daysImpact !== null && daysImpact !== "" &&
          (!Number.isFinite(numOrNaN(daysImpact)) || numOrNaN(daysImpact) < 0 || !Number.isInteger(numOrNaN(daysImpact)) || numOrNaN(daysImpact) > 3650)) {
        return bad("daysImpact must be a whole number of days >= 0 (a variation cannot shorten time by a negative entry; record extensions only).");
      }
      const days = Math.trunc(numOrNaN(daysImpact) || 0);
      if (!Array.isArray(newBoqItems)) return bad("newBoqItems must be an array.");
      for (const i of newBoqItems) {
        const touched = String(i?.itemCode || "").trim() || Number(i?.unitRate) !== 0 || Number(i?.costRate) !== 0;
        if (touched && !String(i?.description || "").trim()) {
          return bad("Every change order line needs a description — a coded/priced line with an empty description is not dropped silently.");
        }
      }
      const coItems: any[] = newBoqItems.filter((i: any) => i?.description?.trim());
      const explicitCodes = coItems.map((i: any) => String(i.itemCode || "").trim()).filter(Boolean);
      if (new Set(explicitCodes).size !== explicitCodes.length) {
        return bad("Duplicate BOQ item codes in change order lines are not allowed.");
      }
      let itemsTotal = 0;
      for (const item of coItems) {
        // Deduction (negative) change orders carry negative-rate lines so
        // the BOQ total moves with the contract (H9).
        const rateOk =
          amount < 0
            ? Number.isFinite(numOrNaN(item.unitRate)) && numOrNaN(item.unitRate) <= 0 && Math.abs(numOrNaN(item.unitRate)) <= MAX_PROJECT_AMOUNT
            : isSaneAmount(item.unitRate ?? 0);
        if (!isSaneQty(item.plannedQty) || !(Number(item.plannedQty) > 0) || !rateOk) {
          return bad(
            amount < 0
              ? `Change order line '${item.description}' needs quantity > 0 and a negative deduction rate.`
              : `Change order line '${item.description}' needs quantity > 0 and rate >= 0.`
          );
        }
        if (item.category && !BOQ_CATEGORIES.includes(String(item.category))) return bad(`Invalid BOQ category '${item.category}'.`);
        itemsTotal = round2(itemsTotal + Number(item.plannedQty) * Number(item.unitRate));
        if (!Number.isFinite(itemsTotal) || Math.abs(itemsTotal) > MAX_PROJECT_AMOUNT) return bad("Change order lines total is too large.");
      }
      if (amount < 0 && !coItems.length) {
        return bad("A negative change order needs deduction BOQ lines (negative rates) summing to the amount impact, so the quoted BOQ total falls with the contract.");
      }
      if (coItems.length && Math.abs(itemsTotal - amount) > 0.01) {
        return bad(`Change order lines sum to PKR ${itemsTotal.toLocaleString()} but amount impact is PKR ${amount.toLocaleString()}. They must match.`);
      }

      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, projectNumber: true, managerId: true, stage: true } as any });
      if (!project) {
        return NextResponse.json({ error: "Project not found." }, { status: 404 });
      }
      if (!has("projects.manage") && !(await isProjectPM(actor, project))) {
        return permissionDenied(actor, "projects.manage' (or be the project manager");
      }
      if (!(await actorOwnsProject(actor, projectId))) return ownOnlyDenied();
      if (["billed", "closed", "warranty"].includes(String((project as any).stage))) {
        return bad(`Change orders cannot be raised at stage '${(project as any).stage}' — the project is already billed/closed.`);
      }
      {
        // Line codes must not duplicate the existing (contract) BOQ.
        const codes = coItems.map((i: any) => String(i.itemCode || "").trim()).filter(Boolean);
        if (codes.length) {
          const clash = await prisma.bOQItem.findFirst({
            where: { projectId, itemCode: { in: codes }, OR: [{ version: { not: 0 } }, { changeOrderRef: null }] },
            select: { itemCode: true },
          });
          if (clash) return bad(`Change order line code '${clash.itemCode}' already exists on this project's BOQ. Use a new code for the variation line.`);
        }
      }
      {
        const contractRev = await (prisma as any).projectBoqRevision.findFirst({
          where: { projectId, status: "contract" }, select: { id: true },
        }).catch(() => null);
        if (!contractRev) {
          return bad("Change orders change a locked contract BOQ — lock the contract revision first (BOQ Revisions tab), then raise the change order.");
        }
      }
      if (amount >= 0) {
        for (const item of coItems) {
          const norm = normalizeBoqMargin(item);
          if ("error" in norm) return NextResponse.json({ error: `Change order line '${item.description}': ${norm.error}`, code: "MARGIN_INCONSISTENT" }, { status: 400 });
          item.__norm = norm;
        }
      }

      // Atomic create (H9): CO + lines in one transaction under a
      // per-project lock, with a duplicate-submit guard on
      // project + title + amount while a twin is still pending.
      try {
        const changeOrder = await prisma.$transaction(async (tx) => {
          await advisoryLock(tx, `project_co:${projectId}`);
          const duplicate = await tx.bOQChangeOrder.findFirst({
            where: {
              projectId,
              title: String(title).trim().slice(0, 200),
              amountImpact: amount,
              status: { in: ["draft", "pending_client"] },
            },
            select: { changeNumber: true },
          });
          if (duplicate) {
            throw new BillingConflict(
              `Change order ${duplicate.changeNumber} with the same title and amount is already pending on this project. Approve/reject it first, or change the title if this is a separate change.`
            );
          }
          const coCount = await tx.bOQChangeOrder.count({ where: { projectId } });
          const changeNumber = `${project.projectNumber}-CO-${String(coCount + 1).padStart(2, "0")}`;
          const created = await tx.bOQChangeOrder.create({
            data: {
              projectId,
              changeNumber,
              title: String(title).trim().slice(0, 200),
              description: typeof description === "string" ? description.trim().slice(0, 4000) : "",
              requestedBy: typeof requestedBy === "string" && requestedBy.trim() ? requestedBy.trim().slice(0, 120) : "Client Representative",
              amountImpact: amount,
              daysImpact: days,
              status: "pending_client",
              approvedAt: null,
            },
          });
          for (let i = 0; i < coItems.length; i++) {
            const item = coItems[i];
            await tx.bOQItem.create({
              data: {
                projectId,
                itemCode: item.itemCode?.trim() || `${changeNumber}-${String(i + 1).padStart(2, "0")}`,
                description: item.description.trim(),
                unit: item.unit?.trim() || "unit",
                plannedQty: Number(item.plannedQty) || 1,
                unitRate: item.__norm ? item.__norm.unitRate : Number(item.unitRate) || 0,
                costRate: item.__norm ? item.__norm.costRate : Number(item.costRate ?? item.unitRate) || 0,
                marginPercent: item.__norm ? item.__norm.marginPercent : 0,
                category: item.category || "material",
                version: 0, // set to the new revision on approval
                changeOrderRef: changeNumber,
                status: "pending",
              },
            });
          }
          return created;
        });
        // Creator record for approve segregation (no createdBy column):
        // the stage event carries who raised this change order.
        await logProjectEvent(projectId, String((project as any).stage || "assigned"), "create_change_order", actor,
          `Change order ${changeOrder.changeNumber} created: ${changeOrder.title} (PKR ${amount.toLocaleString()})`);
        return NextResponse.json(changeOrder, { status: 201 });
      } catch (e: any) {
        if (e instanceof BillingConflict) return NextResponse.json({ error: e.message }, { status: 409 });
        if (e?.code === "P2002") return NextResponse.json({ error: "This change order already exists. Refresh and retry." }, { status: 409 });
        throw e;
      }
    }

    if (action === "approve_change_order" || action === "reject_change_order") {
      if (!actorHasPermission(actor, "projects.approve_change_order")) {
        return NextResponse.json(
          { error: "Forbidden: approving change orders requires a manager.", code: "PERMISSION_DENIED" },
          { status: 403 }
        );
      }
      const { changeOrderId } = payload;
      if (!changeOrderId) return NextResponse.json({ error: "changeOrderId is required." }, { status: 400 });
      const approve = action === "approve_change_order";
      if (approve && actor.role !== "admin") {
        // Segregation (fix2-A): the variation creator cannot approve
        // their own change order (revisions already enforce this).
        // Rejecting your own (withdraw) stays allowed.
        const coHead: any = await prisma.bOQChangeOrder.findUnique({
          where: { id: changeOrderId }, select: { projectId: true, changeNumber: true, requestedBy: true },
        }).catch(() => null);
        if (coHead) {
          const creatorEvent = actor.name
            ? await (prisma as any).projectStageEvent.findFirst({
                where: {
                  projectId: coHead.projectId, action: "create_change_order", actor: actor.name,
                  notes: { startsWith: `Change order ${coHead.changeNumber} created` },
                },
                select: { id: true },
              }).catch(() => null)
            : null;
          if (creatorEvent || (coHead.requestedBy && actor.name && coHead.requestedBy === actor.name)) {
            return NextResponse.json(
              { error: "Segregation of duties: the change order creator cannot approve their own variation. Another manager must approve it.", code: "SEGREGATION" },
              { status: 403 }
            );
          }
        }
      }

      try {
        const result = await prisma.$transaction(async (tx) => {
          const co = await tx.bOQChangeOrder.findUnique({ where: { id: changeOrderId } });
          if (!co) throw new BillingConflict("Change order not found.");
          // Serialize against billing and other CO approvals on this
          // project so contract increments cannot lose each other (H9).
          await advisoryLock(tx, `project_bill:${co.projectId}`);
          const claimed = await tx.bOQChangeOrder.updateMany({
            where: { id: co.id, status: { in: ["draft", "pending_client"] } },
            data: approve ? { status: "approved", approvedAt: new Date() } : { status: "rejected" },
          });
          if (claimed.count !== 1) throw new BillingConflict(`Change order ${co.changeNumber} is already ${co.status}.`);
          if (!approve) {
            await tx.bOQItem.deleteMany({ where: { projectId: co.projectId, changeOrderRef: co.changeNumber, version: 0 } });
            return tx.bOQChangeOrder.findUnique({ where: { id: co.id } });
          }
          const before: any = await tx.project.findUnique({ where: { id: co.projectId } });
          const contractRev = await (tx as any).projectBoqRevision.findFirst({
            where: { projectId: co.projectId, status: "contract" }, select: { id: true },
          });
          if (!contractRev) {
            throw new BillingConflict("Change order approval needs a locked contract BOQ revision first — a change order cannot create the contract.");
          }
          const coLines = await tx.bOQItem.findMany({
            where: { projectId: co.projectId, changeOrderRef: co.changeNumber, version: 0 },
            select: { plannedQty: true, unitRate: true, costRate: true } as any,
          });
          // Budget grows by COST, not sale (margin must not inflate budget).
          // Legacy lines with no cost entered fall back to sale amount.
          const costImpact = round2(coLines.reduce((sum: number, l: any) => sum + (Number(l.plannedQty) || 0) * (Number(l.costRate) || 0), 0));
          const budgetImpact = coLines.length && costImpact !== 0 ? costImpact : co.amountImpact;
          if (["billed", "closed", "warranty"].includes(String(before?.stage)) || before?.completionStatus === "billed") {
            throw new BillingConflict(
              `Change order cannot be approved at stage '${before?.stage}' — the final bill is already issued, so a contract change would have no billable path.`
            );
          }
          const newContract = round2((Number(before?.contractValue) || 0) + co.amountImpact);
          if (newContract < 0 || newContract + 0.01 < (Number(before?.invoicedAmount) || 0)) {
            throw new BillingConflict(`Approving this change order would take the contract to PKR ${newContract.toLocaleString()}, below the amount already invoiced (PKR ${(Number(before?.invoicedAmount) || 0).toLocaleString()}).`);
          }
          const project = await tx.project.update({
            where: { id: co.projectId },
            data: {
              revision: { increment: 1 },
              totalBudget: Math.max(0, round2((Number(before?.totalBudget) || 0) + budgetImpact)),
              contractValue: { increment: co.amountImpact },
              // Percent-based retention rescales with the contract; the
              // stored amount stays in sync (H10/L2).
              ...(Number(before?.retentionPercent) > 0
                ? { retentionAmount: round2((newContract * Number(before.retentionPercent)) / 100) }
                : {}),
            } as any,
            select: { revision: true },
          });
          await tx.bOQItem.updateMany({
            where: { projectId: co.projectId, changeOrderRef: co.changeNumber, version: 0 },
            data: { version: project.revision },
          });
          return tx.bOQChangeOrder.findUnique({ where: { id: co.id } });
        });
        return NextResponse.json(result);
      } catch (e: any) {
        if (e instanceof BillingConflict) return NextResponse.json({ error: e.message }, { status: 409 });
        throw e;
      }
    }

    // ==========================================
    // 4. BOQ PROGRESS & ACTUAL COST TRACKING
    // ==========================================
    if (action === "update_boq_progress") {
      const { boqItemId, completedQty, actualQty, actualCost, status, category } = payload;
      if (!boqItemId) {
        return NextResponse.json({ error: "BOQ Item ID is required." }, { status: 400 });
      }

      const item = await prisma.bOQItem.findUnique({
        where: { id: boqItemId },
        include: { project: { select: { id: true, managerId: true } } },
      });
      if (!item) {
        return NextResponse.json({ error: "BOQ item not found." }, { status: 404 });
      }
      const pm = await isProjectPM(actor, item.project);
      if (!has("projects.tasks") && !pm) return permissionDenied(actor, "projects.tasks' (or be the project manager");
      if (!(await actorOwnsProject(actor, item.project.id))) {
        return NextResponse.json({ error: "This project is not one of yours, so its BOQ is hidden in own-only visibility.", code: "VISIBILITY_OWN_ONLY" }, { status: 403 });
      }
      if (isPendingCoItem(item)) return bad("Actuals cannot be recorded against a pending change-order line.");
      for (const [field, v] of [["completedQty", completedQty], ["actualQty", actualQty]] as const) {
        if (v !== undefined && !isSaneQty(v)) return bad(`${field} must be a number >= 0.`);
      }
      if (actualCost !== undefined && !isSaneAmount(actualCost)) return bad("actualCost must be a number >= 0 within the single-amount ceiling.");
      if (completedQty !== undefined && item.plannedQty > 0 && Number(completedQty) > item.plannedQty) {
        return bad(`completedQty cannot exceed planned quantity (${item.plannedQty}). Raise a change order / revision first.`);
      }
      if (category !== undefined && !BOQ_CATEGORIES.includes(String(category))) return bad(`Invalid BOQ category '${category}'.`);
      if (status !== undefined && !["pending", "procuring", "in_progress", "completed"].includes(String(status))) return bad(`Invalid BOQ item status '${status}'.`);
      if ((completedQty !== undefined && item.plannedQty > 0 && Number(completedQty) >= item.plannedQty - 0.001) || status === "completed") {
        const openWir = await (prisma as any).projectDailyProgress.findFirst({
          where: { projectId: item.project.id, boqItemId: item.id, wirStatus: { in: ["requested", "rejected"] } },
          select: { wirStatus: true },
        });
        if (openWir) {
          return NextResponse.json({ error: `This BOQ line has a WIR '${openWir.wirStatus}' — hidden work cannot be completed until WIR is approved.`, code: "WIR_GATE" }, { status: 400 });
        }
      }

      // Overrun rule: actual usage above the BOQ norm (plannedQty) needs PM / approver
      // authority. Without it, the actuals are parked as pending until approved.
      if (actualQty !== undefined) {
        const requestedQty = Number(actualQty) || 0;
        const requestedCost = actualCost !== undefined ? Number(actualCost) || 0 : item.actualCost;
        const quotedCost = (Number((item as any).costRate) || 0) > 0 ? item.plannedQty * Number((item as any).costRate) : item.plannedQty * item.unitRate;
        const exceeds =
          (item.plannedQty > 0 && requestedQty > item.plannedQty) ||
          (quotedCost > 0 && requestedCost > quotedCost + 0.01);
        if (exceeds && !pm && !has("projects.approve_overrun")) {
          const parked = await prisma.bOQItem.update({
            where: { id: boqItemId },
            data: { pendingActualQty: requestedQty, pendingActualCost: requestedCost, overrunStatus: "pending" },
            include: { tasks: true },
          });
          return NextResponse.json({
            success: true,
            parked: true,
            message: `Actuals exceed the BOQ norm (qty ${requestedQty}/${item.plannedQty}, cost PKR ${requestedCost.toLocaleString()}); parked for PM/Manager overrun approval.`,
            boqItem: parked,
          });
        }
        if (exceeds) {
          // PM/approver authority does not bypass the warn/block setter
          // (H3): block mode still refuses without an approved overrun
          // issue; warn mode logs an open issue for approval.
          const gate = await overrunGate({
            project: item.project,
            actorName: actor.name,
            payload: { ...payload, acknowledgeOverrun: true },
            addAmount: Math.max(0, round2(requestedCost - (Number(item.actualCost) || 0))),
            boqItemId: item.id,
            head: headForCategory(item.category),
            title: `BOQ actuals overrun: ${item.description}`,
          });
          if ("blocked" in gate) {
            return NextResponse.json({ error: gate.blocked.message, ...gate.blocked.detail }, { status: gate.blocked.status });
          }
          const applied = await prisma.bOQItem.update({
            where: { id: boqItemId },
            data: {
              actualQty: requestedQty,
              actualCost: requestedCost,
              pendingActualQty: null,
              pendingActualCost: null,
              overrunStatus: "approved",
              ...(completedQty !== undefined ? { completedQty: Number(completedQty) } : {}),
              ...(status !== undefined ? { status } : {}),
              ...(category !== undefined ? { category } : {}),
            },
            include: { tasks: true },
          });
          return NextResponse.json(applied);
        }
      }

      if (actualCost !== undefined && actualQty === undefined) {
        const quotedCost = (Number((item as any).costRate) || 0) > 0 ? item.plannedQty * Number((item as any).costRate) : item.plannedQty * item.unitRate;
        if (quotedCost > 0 && Number(actualCost) > quotedCost + 0.01 && (pm || has("projects.approve_overrun"))) {
          const gate = await overrunGate({
            project: item.project,
            actorName: actor.name,
            payload: { ...payload, acknowledgeOverrun: true },
            addAmount: Math.max(0, round2(Number(actualCost) - (Number(item.actualCost) || 0))),
            boqItemId: item.id,
            head: headForCategory(item.category),
            title: `BOQ actual cost overrun: ${item.description}`,
          });
          if ("blocked" in gate) {
            return NextResponse.json({ error: gate.blocked.message, ...gate.blocked.detail }, { status: gate.blocked.status });
          }
        }
        if (quotedCost > 0 && Number(actualCost) > quotedCost + 0.01 && !pm && !has("projects.approve_overrun")) {
          const parked = await prisma.bOQItem.update({
            where: { id: boqItemId },
            data: { pendingActualQty: item.actualQty, pendingActualCost: Number(actualCost), overrunStatus: "pending" },
            include: { tasks: true },
          });
          return NextResponse.json({ success: true, parked: true, message: `Actual cost PKR ${Number(actualCost).toLocaleString()} exceeds quoted PKR ${quotedCost.toLocaleString()}; parked for PM/Manager overrun approval.`, boqItem: parked });
        }
      }
      const updateData: any = {};
      if (completedQty !== undefined) updateData.completedQty = Number(completedQty);
      if (actualQty !== undefined) updateData.actualQty = Number(actualQty);
      if (actualCost !== undefined) updateData.actualCost = Number(actualCost);
      if (status !== undefined) updateData.status = status;
      if (category !== undefined) updateData.category = category;

      const updated = await prisma.bOQItem.update({
        where: { id: boqItemId },
        data: updateData,
        include: { tasks: true },
      });

      return NextResponse.json(updated);
    }

    // ==========================================
    // 5. GANTT & TASK SCHEDULING
    // ==========================================
    if (action === "update_task_gantt") {
      const { taskId, id, startDate, dueDate, estimatedHours, actualHours, progressPercent, priority, dependencies, status } = payload;
      const targetId = taskId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Task ID is required." }, { status: 400 });
      }
      const ganttTask = await prisma.projectTask.findUnique({
        where: { id: targetId },
        select: { status: true, startDate: true, dueDate: true, projectId: true, project: { select: TASK_PROJECT_SELECT } },
      });
      if (!ganttTask) {
        return NextResponse.json({ error: "Task not found." }, { status: 404 });
      }
      if (!(await canWriteProjectTasks(actor, ganttTask.project))) {
        return permissionDenied(actor, "projects.tasks' on a project you are a member of (or be the project manager");
      }
      if (!(await actorOwnsProject(actor, ganttTask.projectId))) {
        return NextResponse.json({ error: "This project is not one of yours, so its tasks are hidden in own-only visibility.", code: "VISIBILITY_OWN_ONLY" }, { status: 403 });
      }

      for (const d of [startDate, dueDate]) if (d && !parsePktDate(d)) return bad("Task dates must be valid.");
      if (priority !== undefined && !TASK_PRIORITIES.includes(String(priority))) return bad(`Invalid task priority '${priority}'. Use low, normal, high or critical.`);
      if (status !== undefined && !TASK_STATUSES.includes(String(status))) return bad(`Invalid task status '${status}'.`);
      // Gantt progress slider may jump Created->Completed at 100%;
      // only the Verified gate is strict here (QA D6).
      if (status !== undefined && String(status) === "Verified" && ganttTask.status !== "Completed" && ganttTask.status !== "Verified") {
        return bad("Only a Completed task can be verified. Mark it complete first.");
      }
      {
        const effStart = startDate !== undefined ? (startDate ? parsePktDate(startDate) : null) : ganttTask.startDate;
        const effDue = dueDate !== undefined ? (dueDate ? parsePktDate(dueDate) : null) : ganttTask.dueDate;
        if (effStart && effDue && effDue < effStart) return bad("Task due date cannot be before its start date.");
      }
      const updateData: any = {};
      if (startDate !== undefined) updateData.startDate = startDate ? parsePktDate(startDate) : null;
      if (dueDate !== undefined) updateData.dueDate = dueDate ? parsePktDate(dueDate) : null;
      if (estimatedHours !== undefined && !isNonNeg(estimatedHours)) return bad("estimatedHours must be >= 0.");
      if (actualHours !== undefined && !isNonNeg(actualHours)) return bad("actualHours must be >= 0.");
      if (progressPercent !== undefined && !isPct(progressPercent)) return bad("progressPercent must be between 0 and 100.");
      if (estimatedHours !== undefined) updateData.estimatedHours = Number(estimatedHours) || 0;
      if (actualHours !== undefined) updateData.actualHours = Number(actualHours) || 0;
      if (progressPercent !== undefined) updateData.progressPercent = Math.min(100, Math.max(0, Number(progressPercent) || 0));
      if (priority !== undefined) updateData.priority = priority;
      if (dependencies !== undefined) updateData.dependencies = typeof dependencies === "string" ? dependencies : JSON.stringify(dependencies);
      if (status !== undefined) updateData.status = status;
      // 100% sync (fix2-A E3): progress 100 means Completed (never
      // Verified/Cancelled), so API callers cannot leave 100%-Created.
      if (updateData.progressPercent === 100 && !["Verified", "Cancelled"].includes(String(updateData.status ?? ganttTask.status))) {
        updateData.status = "Completed";
      }
      // Regression sync (pass4-02 P3): progress below 100 on a
      // Completed task reopens it to InProgress — Completed/0 and
      // Completed/50 left status and progress disagreeing. An
      // explicit Completed+<100 in one payload is contradictory and
      // refused; Verified must be unverified before regressing.
      if (updateData.progressPercent !== undefined && updateData.progressPercent < 100) {
        const effStatus = String(updateData.status ?? ganttTask.status);
        if (effStatus === "Verified") return bad("A Verified task cannot regress below 100% — move it back to Completed first.");
        if (effStatus === "Completed") {
          if (status !== undefined) return bad("Status Completed needs progressPercent 100 — send progress 100, or status InProgress with the regressed progress.");
          updateData.status = "InProgress";
        }
      }

      const task = await prisma.projectTask.update({
        where: { id: targetId },
        data: updateData,
        include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
      });

      return NextResponse.json(task);
    }

    // ==========================================
    // 6. MILESTONES CRUD
    // ==========================================
    if (action === "create_milestone") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { projectId, title, description, percentage, amount, targetDate } = payload;
      if (!projectId || typeof title !== "string" || !title.trim()) {
        return NextResponse.json({ error: "Project ID and title are required." }, { status: 400 });
      }
      if (title.trim() === "Retention release") return bad("Retention milestone is created by the retention action, not manually.");
      if (!isPct(percentage ?? 0)) return bad("Milestone percentage must be between 0 and 100.");
      // Sub-paisa amounts (0.001) round to a stored PKR 0 milestone
      // (pass4-03 D1): isSanePositiveAmount now requires round2 > 0.
      if (!isSanePositiveAmount(amount)) return bad("Milestone amount must be greater than zero within the single-amount ceiling.");
      const parsedTarget = targetDate ? parsePktDate(targetDate) : null;
      if (targetDate && !parsedTarget) return bad("targetDate must be a valid date.");
      const msProject: any = await prisma.project.findUnique({ where: { id: projectId } });
      if (!msProject) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      // Own-scope (pass4-02 P1): projects.manage alone let any manager
      // create milestones (billing %) on any project by ID.
      if (!(await actorOwnsProject(actor, projectId))) return ownOnlyDenied();
      const contract = Number(msProject.contractValue) || 0;
      if (!(contract > 0)) return bad("Project contract value is zero — milestones cannot be created until a priced contract is locked.");
      const billableCap = round2(contract - retentionOf(msProject));
      const siblings = await prisma.projectMilestone.findMany({ where: { projectId, title: { not: "Retention release" } }, select: { percentage: true, amount: true } });
      const amtSum = round2(siblings.reduce((a: number, m: any) => a + (Number(m.amount) || 0), 0) + Number(amount));
      if (amtSum > billableCap + 0.01) {
        return bad(
          `Milestone amounts would sum to PKR ${amtSum.toLocaleString()}, above the billable amount PKR ${billableCap.toLocaleString()} (contract PKR ${contract.toLocaleString()} minus retention PKR ${retentionOf(msProject).toLocaleString()}). Retention is billed separately.`
        );
      }
      const milestone = await prisma.$transaction(async (tx: any) => {
        await advisoryLock(tx, `project_milestones:${projectId}`);
        const freshSiblings = await tx.projectMilestone.findMany({ where: { projectId, title: { not: "Retention release" } }, select: { amount: true } });
        const freshSum = round2(freshSiblings.reduce((a: number, m: any) => a + (Number(m.amount) || 0), 0) + round2(Number(amount)));
        if (freshSum > billableCap + 0.01) {
          throw Object.assign(new Error(`Milestone amounts would sum to PKR ${freshSum.toLocaleString()}, above the billable amount PKR ${billableCap.toLocaleString()} (contract minus retention).`), { status: 400 });
        }
        return tx.projectMilestone.create({
        data: {
          projectId,
          title: title.trim(),
          description: description?.trim() || "",
          // Percentage is derived from amount/contract so the two can
          // never disagree (M1).
          percentage: round2((Number(amount) / contract) * 100),
          amount: round2(Number(amount)),
          targetDate: parsedTarget,
          status: "pending",
        },
        });
      }).catch((e: any) => {
        if (typeof e?.status === "number") return { __error: NextResponse.json({ error: e.message }, { status: e.status }) };
        throw e;
      });
      if ((milestone as any)?.__error) return (milestone as any).__error;
      return NextResponse.json(milestone, { status: 201 });
    }

    if (action === "update_milestone") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { milestoneId, id, title, description, percentage, amount, targetDate, status } = payload;
      const targetId = milestoneId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Milestone ID is required." }, { status: 400 });
      }

      const existingMs = await prisma.projectMilestone.findUnique({ where: { id: targetId } });
      if (!existingMs) return NextResponse.json({ error: "Milestone not found." }, { status: 404 });
      if (!(await actorOwnsProject(actor, existingMs.projectId))) return ownOnlyDenied();
      if (existingMs.status === "billed" || existingMs.status === "paid") return bad("A billed milestone cannot be edited.");
      if (percentage !== undefined && !isPct(percentage)) return bad("Milestone percentage must be between 0 and 100.");
      if (amount !== undefined && !isSanePositiveAmount(amount)) return bad("Milestone amount must be greater than zero within the single-amount ceiling.");
      const parsedTarget = targetDate ? parsePktDate(targetDate) : null;
      if (targetDate && !parsedTarget) return bad("targetDate must be a valid date.");
      if (status !== undefined && !["pending", "ready_to_bill"].includes(String(status))) {
        return bad("Milestone status can only be set to pending/ready_to_bill here; billed/paid come from billing and receipts.");
      }
      if (title !== undefined && String(title).trim() === "Retention release" && existingMs.title !== "Retention release") return bad("Retention milestone is created by the retention action, not manually.");
      const msSiblings = await prisma.projectMilestone.findMany({ where: { projectId: existingMs.projectId, id: { not: targetId }, title: { not: "Retention release" } }, select: { percentage: true, amount: true } });
      const newAmt = amount !== undefined ? round2(Number(amount)) : existingMs.amount;
      const proj: any = await prisma.project.findUnique({ where: { id: existingMs.projectId } });
      const contract = Number(proj?.contractValue) || 0;
      if (existingMs.title !== "Retention release") {
        if (!(contract > 0)) return bad("Project contract value is zero — milestones cannot be edited until a priced contract is locked.");
        const billableCap = round2(contract - retentionOf(proj));
        if (msSiblings.reduce((a: number, m: any) => a + (Number(m.amount) || 0), 0) + newAmt > billableCap + 0.01) {
          return bad(`Milestone amounts would sum above the billable amount (contract minus retention) PKR ${billableCap.toLocaleString()}.`);
        }
      }
      const updateData: any = {};
      if (title !== undefined) updateData.title = String(title).trim();
      if (description !== undefined) updateData.description = description?.trim() || "";
      if (amount !== undefined) updateData.amount = newAmt;
      // Percentage always re-derived from amount/contract (M1).
      if (contract > 0 && existingMs.title !== "Retention release") {
        updateData.percentage = round2((newAmt / contract) * 100);
      } else if (percentage !== undefined) {
        updateData.percentage = Number(percentage) || 0;
      }
      if (targetDate !== undefined) updateData.targetDate = parsedTarget;
      if (status !== undefined) updateData.status = status;

      const milestone = await prisma.projectMilestone.update({
        where: { id: targetId },
        data: updateData,
      });

      return NextResponse.json(milestone);
    }

    if (action === "delete_milestone") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { milestoneId, id } = payload;
      const targetId = milestoneId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Milestone ID is required." }, { status: 400 });
      }

      const delMs = await prisma.projectMilestone.findUnique({ where: { id: targetId }, select: { status: true, invoiceNumber: true, projectId: true } });
      if (!delMs) return NextResponse.json({ error: "Milestone not found." }, { status: 404 });
      if (!(await actorOwnsProject(actor, delMs.projectId))) return ownOnlyDenied();
      if (delMs.status === "billed" || delMs.status === "paid" || delMs.invoiceNumber) return bad("A billed milestone cannot be deleted.");
      await prisma.projectMilestone.delete({ where: { id: targetId } });
      return NextResponse.json({ success: true, deletedId: targetId });
    }

    // ==========================================
    // 7. TASK ACTIONS (Existing)
    // ==========================================
    if (action === "create_task") {
      const { projectId, boqItemId, title, description, assignedTechnicianId, status, startDate, dueDate, estimatedHours, priority } = payload;
      if (!projectId) {
        return NextResponse.json({ error: "Project ID and task title are required." }, { status: 400 });
      }
      // Permission/own-scope before payload validation (pass4-06 P3):
      // a foreign-project caller with an empty title got 400 instead
      // of 403. Actors who can never write tasks get 403 even for a
      // nonexistent project.
      if (!has("projects.tasks")) {
        const empId = await resolveActorEmployeeId(actor);
        const pmSomewhere = empId ? await prisma.project.count({ where: { managerId: empId } }).catch(() => 0) : 0;
        if (!pmSomewhere) return permissionDenied(actor, "projects.tasks' on a project you are a member of (or be the project manager");
      }
      const taskProject = await prisma.project.findUnique({ where: { id: projectId }, select: TASK_PROJECT_SELECT });
      if (!taskProject) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (!(await canWriteProjectTasks(actor, taskProject))) {
        return permissionDenied(actor, "projects.tasks' on a project you are a member of (or be the project manager");
      }
      if (!(await actorOwnsProject(actor, projectId))) {
        return NextResponse.json({ error: "This project is not one of yours, so its tasks are hidden in own-only visibility.", code: "VISIBILITY_OWN_ONLY" }, { status: 403 });
      }
      if (!title || typeof title !== "string" || !title.trim()) {
        return NextResponse.json({ error: "Project ID and task title are required." }, { status: 400 });
      }
      if (estimatedHours !== undefined && !isNonNeg(estimatedHours)) return bad("estimatedHours must be >= 0.");
      // A new task starts at the front of the workflow; Completed/
      // Verified at birth would bypass the verify flow (QA D6).
      if (status !== undefined && !["Created", "Assigned", "InProgress"].includes(String(status))) return bad(`Invalid initial task status '${status}'. New tasks start as Created, Assigned or InProgress.`);
      if (priority !== undefined && priority !== null && priority !== "" && !TASK_PRIORITIES.includes(String(priority))) return bad(`Invalid task priority '${priority}'. Use low, normal, high or critical.`);
      for (const d of [startDate, dueDate]) if (d && !parsePktDate(d)) return bad("Task dates must be valid.");
      if (startDate && dueDate && parsePktDate(dueDate)! < parsePktDate(startDate)!) return bad("Task due date cannot be before its start date.");
      if (boqItemId) {
        const bi = await prisma.bOQItem.findFirst({ where: { id: boqItemId, projectId }, select: { id: true } });
        if (!bi) return bad("BOQ item does not belong to this project.");
      }
      if (assignedTechnicianId) {
        const assignee = await prisma.employee.findUnique({ where: { id: String(assignedTechnicianId) }, select: { id: true } });
        if (!assignee) return bad("Assigned technician not found.");
      }
      const task = await prisma.projectTask.create({
        data: {
          projectId,
          boqItemId: boqItemId || null,
          title: title.trim(),
          description: description?.trim() || "",
          assignedTechnicianId: assignedTechnicianId || null,
          status: status || "Created",
          startDate: startDate ? parsePktDate(startDate) : null,
          dueDate: dueDate ? parsePktDate(dueDate) : null,
          estimatedHours: Number(estimatedHours) || 0,
          priority: priority || "normal",
        },
        include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
      });
      return NextResponse.json(task, { status: 201 });
    }

    if (action === "update_task") {
      const { taskId, id, title, description, boqItemId, assignedTechnicianId, status, startDate, dueDate, estimatedHours, actualHours, progressPercent, priority } = payload;
      const targetId = taskId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Task ID is required." }, { status: 400 });
      }
      const existingTask = await prisma.projectTask.findUnique({
        where: { id: targetId },
        select: { status: true, startDate: true, dueDate: true, projectId: true, project: { select: TASK_PROJECT_SELECT } },
      });
      if (!existingTask) {
        return NextResponse.json({ error: "Task not found." }, { status: 404 });
      }
      if (!(await canWriteProjectTasks(actor, existingTask.project))) {
        return permissionDenied(actor, "projects.tasks' on a project you are a member of (or be the project manager");
      }
      if (title !== undefined && !String(title).trim()) return bad("Task title is required.");
      if (priority !== undefined && priority !== null && priority !== "" && !TASK_PRIORITIES.includes(String(priority))) return bad(`Invalid task priority '${priority}'. Use low, normal, high or critical.`);
      for (const d of [startDate, dueDate]) if (d && !parsePktDate(d)) return bad("Task dates must be valid.");
      {
        const effStart = startDate !== undefined ? (startDate ? parsePktDate(startDate) : null) : existingTask.startDate;
        const effDue = dueDate !== undefined ? (dueDate ? parsePktDate(dueDate) : null) : existingTask.dueDate;
        if (effStart && effDue && effDue < effStart) return bad("Task due date cannot be before its start date.");
      }
      if (boqItemId) {
        const bi = await prisma.bOQItem.findFirst({ where: { id: boqItemId, projectId: existingTask.projectId }, select: { id: true } });
        if (!bi) return bad("BOQ item does not belong to this project.");
      }
      if (assignedTechnicianId) {
        const assignee = await prisma.employee.findUnique({ where: { id: String(assignedTechnicianId) }, select: { id: true } });
        if (!assignee) return bad("Assigned technician not found.");
      }
      if (!(await actorOwnsProject(actor, (existingTask as any).projectId))) {
        return NextResponse.json({ error: "This project is not one of yours, so its tasks are hidden in own-only visibility.", code: "VISIBILITY_OWN_ONLY" }, { status: 403 });
      }
      const updateData: any = {};
      if (title !== undefined) updateData.title = String(title).trim();
      if (description !== undefined) updateData.description = description?.trim() || "";
      if (boqItemId !== undefined) updateData.boqItemId = boqItemId || null;
      if (assignedTechnicianId !== undefined) updateData.assignedTechnicianId = assignedTechnicianId || null;
      if (status !== undefined) updateData.status = status;
      if (startDate !== undefined) updateData.startDate = startDate ? parsePktDate(startDate) : null;
      if (dueDate !== undefined) updateData.dueDate = dueDate ? parsePktDate(dueDate) : null;
      if (estimatedHours !== undefined && !isNonNeg(estimatedHours)) return bad("estimatedHours must be >= 0.");
      if (actualHours !== undefined && !isNonNeg(actualHours)) return bad("actualHours must be >= 0.");
      if (progressPercent !== undefined && !isPct(progressPercent)) return bad("progressPercent must be between 0 and 100.");
      if (status !== undefined && !TASK_STATUSES.includes(String(status))) return bad(`Invalid task status '${status}'.`);
      if (status !== undefined) {
        const terr = taskTransitionError(existingTask.status, String(status));
        if (terr) return bad(terr);
      }
      if (estimatedHours !== undefined) updateData.estimatedHours = Number(estimatedHours) || 0;
      if (actualHours !== undefined) updateData.actualHours = Number(actualHours) || 0;
      if (progressPercent !== undefined) updateData.progressPercent = Number(progressPercent) || 0;
      if (priority !== undefined) updateData.priority = priority;
      if (updateData.progressPercent === 100 && status === undefined && !["Verified", "Cancelled"].includes(String(existingTask.status))) {
        updateData.status = "Completed";
      }
      // Regression sync sibling of update_task_gantt (pass4-02 P3).
      if (updateData.progressPercent !== undefined && updateData.progressPercent < 100) {
        const effStatus = String(updateData.status ?? existingTask.status);
        if (effStatus === "Verified") return bad("A Verified task cannot regress below 100% — move it back to Completed first.");
        if (effStatus === "Completed") {
          if (status !== undefined) return bad("Status Completed needs progressPercent 100 — send progress 100, or status InProgress with the regressed progress.");
          // Completed -> InProgress is a legal transition (TASK_TRANSITIONS).
          updateData.status = "InProgress";
        }
      }

      const task = await prisma.projectTask.update({
        where: { id: targetId },
        data: updateData,
        include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
      });
      return NextResponse.json(task);
    }

    if (action === "update_task_status") {
      const { taskId, id, status } = payload;
      const targetId = taskId || id;
      if (!targetId || !status) {
        return NextResponse.json({ error: "Task ID and status are required." }, { status: 400 });
      }
      const existingTask = await prisma.projectTask.findUnique({
        where: { id: targetId },
        select: { status: true, projectId: true, project: { select: TASK_PROJECT_SELECT } },
      });
      if (!existingTask) {
        return NextResponse.json({ error: "Task not found." }, { status: 404 });
      }
      if (!(await canWriteProjectTasks(actor, existingTask.project))) {
        return permissionDenied(actor, "projects.tasks' on a project you are a member of (or be the project manager");
      }
      if (!TASK_STATUSES.includes(String(status))) return bad(`Invalid task status '${status}'.`);
      {
        const terr = taskTransitionError(existingTask.status, String(status));
        if (terr) return bad(terr);
      }
      const task = await prisma.projectTask.update({
        where: { id: targetId },
        data: { status },
        include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
      });
      return NextResponse.json(task);
    }

    if (action === "delete_task") {
      const { taskId, id } = payload;
      const targetId = taskId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Task ID is required." }, { status: 400 });
      }
      const existingTask = await prisma.projectTask.findUnique({
        where: { id: targetId },
        select: { projectId: true, project: { select: TASK_PROJECT_SELECT } },
      });
      if (!existingTask) {
        return NextResponse.json({ error: "Task not found." }, { status: 404 });
      }
      if (!(await canWriteProjectTasks(actor, existingTask.project))) {
        return permissionDenied(actor, "projects.tasks' on a project you are a member of (or be the project manager");
      }
      if (!(await actorOwnsProject(actor, (existingTask as any).projectId))) {
        return NextResponse.json({ error: "This project is not one of yours, so its tasks are hidden in own-only visibility.", code: "VISIBILITY_OWN_ONLY" }, { status: 403 });
      }
      await prisma.projectTask.delete({
        where: { id: targetId },
      });
      return NextResponse.json({ success: true, deletedId: targetId });
    }

    // ==========================================
    // 8. BOQ ITEM ACTIONS (Existing & Extended)
    // ==========================================
    if (action === "add_boq_item") {
      // Estimator (boq_create) builds BOQ lines; delete stays manage.
      if (!has("projects.manage") && !has("projects.boq_create")) return permissionDenied(actor, "projects.manage' or 'projects.boq_create (estimator)");
      const { projectId, itemCode, description, unit, plannedQty, unitRate, costRate, marginPercent, category } = payload;
      if (!projectId || typeof description !== "string" || !description.trim()) {
        return NextResponse.json({ error: "Project ID and description are required." }, { status: 400 });
      }
      if ((itemCode !== undefined && itemCode !== null && typeof itemCode !== "string") ||
          (unit !== undefined && unit !== null && typeof unit !== "string")) {
        return bad("BOQ itemCode and unit must be text.");
      }
      const boqProject = await prisma.project.findUnique({
        where: { id: projectId },
        select: { id: true, boqStatus: true, revision: true },
      });
      if (!boqProject) {
        return NextResponse.json({ error: "Project not found." }, { status: 404 });
      }
      // Own-scoped BOQ write (QA 2026-12-25 P2-4): boq_create alone does
      // not let an estimator edit another creator's project BOQ.
      // Inquiry handoff (fix3-A P1): the pricing manager (manage/
      // boq_approve) may add BOQ lines to a pre-contract inquiry.
      if (!(await actorOwnsProject(actor, projectId, { allowInquiryDoor: true }))) {
        return NextResponse.json({ error: "This project is not one of yours, so its BOQ is hidden in own-only visibility.", code: "VISIBILITY_OWN_ONLY" }, { status: 403 });
      }
      if (boqFrozen(boqProject.boqStatus)) {
        return NextResponse.json({ error: boqFrozenMsg(boqProject.boqStatus) }, { status: 400 });
      }
      const waitingFreeze = await revisionWaitingFreeze(projectId);
      if (waitingFreeze) return waitingFreeze;
      if (!isSaneQty(plannedQty ?? 1) || !(Number(plannedQty ?? 1) > 0) || (unitRate !== undefined && unitRate !== "" && !isSaneAmount(unitRate)) || (costRate !== undefined && costRate !== "" && !isSaneAmount(costRate))) return bad("BOQ plannedQty must be > 0 and rates >= 0 within sane ceilings.");
      if (category && !BOQ_CATEGORIES.includes(String(category))) return bad(`Invalid BOQ category '${category}'.`);
      const norm = normalizeBoqMargin({ costRate, unitRate, marginPercent });
      if ("error" in norm) return NextResponse.json({ error: norm.error, code: "MARGIN_INCONSISTENT" }, { status: 400 });

      // Concurrent same-code adds (pass4-01 P2): clash check + create
      // under a per-project advisory lock, re-checked inside, so two
      // parallel RACE-01 adds cannot both land. No DB unique exists on
      // (projectId,itemCode) yet (pass4-08 M-11, schema wave).
      const boqResult = await prisma.$transaction(async (tx: any) => {
        await advisoryLock(tx, `project_boq_items:${projectId}`);
        let finalCode = itemCode?.trim();
        if (finalCode) {
          const clash = await tx.bOQItem.findFirst({
            where: { projectId, itemCode: finalCode, OR: [{ version: { not: 0 } }, { changeOrderRef: null }] },
            select: { id: true },
          });
          if (clash) throw Object.assign(new Error(`BOQ item code '${finalCode}' already exists on this project. Item codes must be unique.`), { status: 400 });
        } else {
          const count = await tx.bOQItem.count({ where: { projectId } });
          finalCode = `BOQ-${String(count + 1).padStart(2, "0")}`;
          const clash = await tx.bOQItem.findFirst({ where: { projectId, itemCode: finalCode }, select: { id: true } });
          if (clash) finalCode = `BOQ-${String(count + 1).padStart(2, "0")}-${Date.now().toString(36).toUpperCase()}`;
        }
        return tx.bOQItem.create({
          data: {
            projectId,
            itemCode: finalCode,
            description: description.trim(),
            unit: unit?.trim() || "unit",
            plannedQty: Number(plannedQty) || 1,
            unitRate: norm.unitRate,
            costRate: norm.costRate,
            marginPercent: norm.marginPercent,
            category: category || "material",
            version: boqProject.revision,
          },
          include: { tasks: true },
        });
      }).catch((e: any) => {
        if (typeof e?.status === "number") return { __error: NextResponse.json({ error: e.message }, { status: e.status }) };
        throw e;
      });
      if ((boqResult as any)?.__error) return (boqResult as any).__error;
      return NextResponse.json(boqResult, { status: 201 });
    }

    if (action === "update_boq_item") {
      if (!has("projects.manage") && !has("projects.boq_create")) return permissionDenied(actor, "projects.manage' or 'projects.boq_create (estimator)");
      const { boqItemId, id, itemCode, description, unit, plannedQty, unitRate, costRate, marginPercent, category, actualQty, actualCost, completedQty, status } = payload;
      const targetId = boqItemId || id;
      if (!targetId) {
        return NextResponse.json({ error: "BOQ Item ID is required." }, { status: 400 });
      }
      const existingItem = await prisma.bOQItem.findUnique({
        where: { id: targetId },
        select: { projectId: true, plannedQty: true, version: true, changeOrderRef: true, unitRate: true, costRate: true, marginPercent: true, project: { select: { boqStatus: true } } },
      });
      if (!existingItem) {
        return NextResponse.json({ error: "BOQ item not found." }, { status: 404 });
      }
      if (!(await actorOwnsProject(actor, (existingItem as any).projectId))) {
        return NextResponse.json({ error: "This project is not one of yours, so its BOQ is hidden in own-only visibility.", code: "VISIBILITY_OWN_ONLY" }, { status: 403 });
      }
      if (boqFrozen(existingItem.project.boqStatus) && !isPendingCoItem(existingItem)) {
        return NextResponse.json({ error: boqFrozenMsg(existingItem.project.boqStatus) }, { status: 400 });
      }
      if (!isPendingCoItem(existingItem)) {
        const waitingFreeze = await revisionWaitingFreeze((existingItem as any).projectId);
        if (waitingFreeze) return waitingFreeze;
      }
      if (description !== undefined && !String(description).trim()) return bad("BOQ description cannot be empty.");
      if (itemCode !== undefined && !String(itemCode).trim()) return bad("BOQ item code cannot be empty.");
      if (plannedQty !== undefined && (!isSaneQty(plannedQty) || !(Number(plannedQty) > 0))) return bad("plannedQty must be > 0.");
      for (const [f, v] of [["unitRate", unitRate], ["costRate", costRate], ["actualCost", actualCost]] as const) {
        if (v !== undefined && !isSaneAmount(v)) return bad(`${f} must be >= 0 within the single-amount ceiling.`);
      }
      for (const [f, v] of [["actualQty", actualQty], ["completedQty", completedQty]] as const) {
        if (v !== undefined && !isSaneQty(v)) return bad(`${f} must be >= 0.`);
      }
      if (itemCode !== undefined && String(itemCode).trim()) {
        const clash = await prisma.bOQItem.findFirst({
          where: { projectId: (existingItem as any).projectId, itemCode: String(itemCode).trim(), id: { not: targetId } },
          select: { id: true },
        });
        if (clash) return bad(`BOQ item code '${String(itemCode).trim()}' already exists on this project. Item codes must be unique.`);
      }
      if (category !== undefined && !BOQ_CATEGORIES.includes(String(category))) return bad(`Invalid BOQ category '${category}'.`);
      if ((completedQty !== undefined && Number(existingItem.plannedQty) > 0 && Number(completedQty) >= Number(existingItem.plannedQty) - 0.001) || status === "completed") {
        const openWir = await (prisma as any).projectDailyProgress.findFirst({
          where: { projectId: (existingItem as any).projectId, boqItemId: targetId, wirStatus: { in: ["requested", "rejected"] } },
          select: { wirStatus: true },
        });
        if (openWir) {
          return NextResponse.json({ error: `This BOQ line has a WIR '${openWir.wirStatus}' — hidden work cannot be completed until WIR is approved.`, code: "WIR_GATE" }, { status: 400 });
        }
      }
      const updateData: any = {};
      if (itemCode !== undefined) updateData.itemCode = String(itemCode).trim();
      if (description !== undefined) updateData.description = String(description).trim();
      if (unit !== undefined) updateData.unit = String(unit).trim();
      if (plannedQty !== undefined) updateData.plannedQty = Number(plannedQty) || 0;
      if (unitRate !== undefined || costRate !== undefined || marginPercent !== undefined) {
        // Normalise against effective values: any two of cost/sale/markup
        // derive the third; an inconsistent triple is refused.
        const norm = normalizeBoqMargin({
          costRate: costRate !== undefined ? costRate : (existingItem as any).costRate,
          unitRate: unitRate !== undefined ? unitRate : (existingItem as any).unitRate,
          marginPercent: marginPercent !== undefined ? marginPercent : undefined,
        });
        if ("error" in norm) return NextResponse.json({ error: norm.error, code: "MARGIN_INCONSISTENT" }, { status: 400 });
        updateData.unitRate = norm.unitRate;
        updateData.costRate = norm.costRate;
        updateData.marginPercent = norm.marginPercent;
      }
      if (category !== undefined) updateData.category = category;
      if (actualQty !== undefined) updateData.actualQty = Number(actualQty) || 0;
      if (actualCost !== undefined) updateData.actualCost = Number(actualCost) || 0;
      if (completedQty !== undefined) updateData.completedQty = Number(completedQty) || 0;
      if (status !== undefined) updateData.status = status;

      // Code-change race sibling of add_boq_item: recheck clash under
      // the per-project BOQ lock before writing the new code.
      const boqItem = await prisma.$transaction(async (tx: any) => {
        if (updateData.itemCode !== undefined) {
          await advisoryLock(tx, `project_boq_items:${(existingItem as any).projectId}`);
          const clash = await tx.bOQItem.findFirst({
            where: { projectId: (existingItem as any).projectId, itemCode: updateData.itemCode, id: { not: targetId } },
            select: { id: true },
          });
          if (clash) throw Object.assign(new Error(`BOQ item code '${updateData.itemCode}' already exists on this project. Item codes must be unique.`), { status: 400 });
        }
        return tx.bOQItem.update({
          where: { id: targetId },
          data: updateData,
          include: { tasks: true },
        });
      }).catch((e: any) => {
        if (typeof e?.status === "number") return { __error: NextResponse.json({ error: e.message }, { status: e.status }) };
        throw e;
      });
      if ((boqItem as any)?.__error) return (boqItem as any).__error;
      return NextResponse.json(boqItem);
    }

    if (action === "delete_boq_item") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { boqItemId, id } = payload;
      const targetId = boqItemId || id;
      if (!targetId) {
        return NextResponse.json({ error: "BOQ Item ID is required." }, { status: 400 });
      }
      const existingItem = await prisma.bOQItem.findUnique({
        where: { id: targetId },
        select: { projectId: true, version: true, changeOrderRef: true, project: { select: { boqStatus: true } } },
      });
      if (!existingItem) {
        return NextResponse.json({ error: "BOQ item not found." }, { status: 404 });
      }
      if (!(await actorOwnsProject(actor, (existingItem as any).projectId))) return ownOnlyDenied();
      if (boqFrozen(existingItem.project.boqStatus)) {
        return NextResponse.json({ error: boqFrozenMsg(existingItem.project.boqStatus) }, { status: 400 });
      }
      if (!isPendingCoItem(existingItem)) {
        const waitingFreeze = await revisionWaitingFreeze((existingItem as any).projectId);
        if (waitingFreeze) return waitingFreeze;
      }
      await prisma.projectTask.updateMany({
        where: { boqItemId: targetId },
        data: { boqItemId: null },
      });
      await prisma.bOQItem.delete({
        where: { id: targetId },
      });
      return NextResponse.json({ success: true, deletedId: targetId });
    }

    // ==========================================
    // 9. PROJECT ACTIONS (Existing & Extended)
    // ==========================================
    if (action === "update_project") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { projectId, id, name, customerId, status, totalBudget, contractValue, retentionPercent, retentionAmount, billingMethod, startDate, endDate, siteAddress, scope, contactName, contactPhone, description } = payload;
      const targetId = projectId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      }
      const existingProj: any = await prisma.project.findUnique({ where: { id: targetId } });
      if (!existingProj) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      // Own-scope (fix2-A P1): manage alone does not edit another
      // manager's unseen project. Inquiry handoff may be worked.
      if (!(await actorOwnsProject(actor, targetId, { allowInquiryDoor: true }))) return ownOnlyDenied();
      if (name !== undefined && (typeof name !== "string" || !name.trim())) return bad("Project name must be non-empty text.");
      if (totalBudget !== undefined && totalBudget !== null && totalBudget !== "" && !(Number(totalBudget) > 0)) {
        return bad("Total budget must be greater than 0 — clearing it would wipe the budget (and the contract that follows it) to 0.");
      }
      if (contractValue !== undefined && contractValue !== null && contractValue !== "" && !(Number(contractValue) > 0)) {
        return bad("Contract value must be greater than 0.");
      }
      if (customerId !== undefined) {
        if (typeof customerId !== "string" || !customerId.trim()) return bad("Customer is required.");
        const cust = await prisma.customer.findUnique({ where: { id: String(customerId) }, select: { id: true } }).catch(() => null);
        if (!cust) return NextResponse.json({ error: "Customer not found." }, { status: 404 });
      }
      if (status !== undefined && !PROJECT_STATUSES.includes(String(status))) return bad(`Invalid project status '${status}'.`);
      if (status === "completed" && !["auditor_approved", "billed"].includes(String(existingProj.completionStatus))) {
        return bad("Project cannot be marked completed before completion audit approval / final bill.");
      }
      // Status cannot regress out of completed / billed (H10).
      if (
        status !== undefined &&
        status !== existingProj.status &&
        (existingProj.status === "completed" || ["billed", "closed", "warranty"].includes(String(existingProj.stage)))
      ) {
        return bad(`Project status cannot move from '${existingProj.status}' (stage '${existingProj.stage}') back to '${status}'.`);
      }
      for (const [f, v] of [["totalBudget", totalBudget], ["contractValue", contractValue], ["retentionAmount", retentionAmount]] as const) {
        if (v !== undefined && !isSaneAmount(v)) return bad(`${f} must be >= 0 within the single-amount ceiling.`);
      }
      const invoiced = Number(existingProj.invoicedAmount) || 0;
      const contractChanging =
        contractValue !== undefined && Math.abs(round2(Number(contractValue)) - round2(Number(existingProj.contractValue) || 0)) > 0.01;
      if (contractChanging && invoiced > 0) {
        return bad("Contract value cannot be changed after invoicing has started — raise a change order instead.");
      }
      if (contractChanging && existingProj.boqStatus === "approved") {
        return bad("Contract value is locked by the approved contract BOQ — change it through a BOQ revision or change order, not a direct edit.");
      }
      if (contractValue !== undefined && Number(contractValue) + 0.01 < invoiced) {
        return bad("Contract value cannot be reduced below the amount already invoiced.");
      }
      if (retentionPercent !== undefined && !isPct(retentionPercent)) return bad("retentionPercent must be between 0 and 100.");
      const retentionChanging =
        (retentionPercent !== undefined && Math.abs(Number(retentionPercent) - (Number(existingProj.retentionPercent) || 0)) > 0.001) ||
        (retentionAmount !== undefined && Math.abs(round2(Number(retentionAmount)) - retentionOf(existingProj)) > 0.01);
      if (retentionChanging && invoiced > 0) {
        return bad("Retention cannot be changed after invoicing has started — the held slice is already determined by progress billing.");
      }
      const budgetChanging =
        totalBudget !== undefined && Math.abs(round2(Number(totalBudget)) - round2(Number(existingProj.totalBudget) || 0)) > 0.01;
      if (budgetChanging && existingProj.budgetStatus === "approved") {
        return bad("Total budget is the approved budget-heads total — reopen the budget heads for revision instead of editing it directly.");
      }
      if (budgetChanging && invoiced > 0) {
        return bad("Total budget cannot be rewritten after invoicing has started — revise the budget heads through the budget approval flow.");
      }
      for (const d of [startDate, endDate]) if (d && !parsePktDate(d)) return bad("Project dates must be valid.");
      {
        const effStart = startDate !== undefined ? (startDate ? parsePktDate(startDate) : null) : existingProj.startDate;
        const effEnd = endDate !== undefined ? (endDate ? parsePktDate(endDate) : null) : existingProj.endDate;
        if (effStart && effEnd && effEnd < effStart) return bad("Project end date cannot be before its start date.");
      }
      if (
        customerId !== undefined &&
        customerId !== existingProj.customerId &&
        (invoiced > 0 || (Number(existingProj.advanceAmount) || 0) > 0)
      ) {
        return bad("Customer cannot be changed after invoicing or a customer advance has been recorded.");
      }
      const effectiveContract = contractValue !== undefined ? round2(Number(contractValue)) : Number(existingProj.contractValue) || 0;
      if (retentionAmount !== undefined && effectiveContract > 0 && Number(retentionAmount) > effectiveContract + 0.01) {
        return bad("Retention amount cannot exceed contract value.");
      }
      const updateData: any = {};
      if (name !== undefined) updateData.name = String(name).trim();
      if (customerId !== undefined) updateData.customerId = customerId;
      if (status !== undefined) updateData.status = status;
      if (totalBudget !== undefined) updateData.totalBudget = round2(Number(totalBudget) || 0);
      if (contractValue !== undefined) updateData.contractValue = effectiveContract;
      // Contract follows budget (fix D, QA 01): when the contract value was
      // derived from the budget at create (contract == budget) and no BOQ
      // is locked / nothing invoiced, editing the budget alone must move
      // the contract with it — otherwise billing caps stay on the old
      // figure. An explicitly sent contractValue always wins.
      const contractFollowsBudget =
        budgetChanging &&
        contractValue === undefined &&
        invoiced <= 0 &&
        existingProj.boqStatus !== "approved" &&
        Math.abs(round2(Number(existingProj.contractValue) || 0) - round2(Number(existingProj.totalBudget) || 0)) <= 0.01;
      if (contractFollowsBudget) updateData.contractValue = round2(Number(totalBudget) || 0);
      // One retention source of truth: percent and amount sync on write.
      Object.assign(
        updateData,
        retentionWrite(effectiveContract, {
          ...(retentionPercent !== undefined ? { retentionPercent } : {}),
          ...(retentionAmount !== undefined ? { retentionAmount } : {}),
        })
      );
      if ((contractChanging || contractFollowsBudget) && retentionPercent === undefined && retentionAmount === undefined && Number(existingProj.retentionPercent) > 0) {
        updateData.retentionAmount = round2(((updateData.contractValue ?? effectiveContract) * Number(existingProj.retentionPercent)) / 100);
      }
      if (billingMethod !== undefined) updateData.billingMethod = billingMethod;
      // Site/scope/contact/description persist (fix3-A P2: these were
      // silently dropped with a 200). Empty string clears to null.
      for (const [field, value] of [["siteAddress", siteAddress], ["scope", scope], ["contactName", contactName], ["contactPhone", contactPhone], ["description", description]] as const) {
        if (value !== undefined) {
          if (value !== null && typeof value !== "string") return bad(`${field} must be text.`);
          const text = value === null ? "" : String(value).trim();
          if (text.length > 4000) return bad(`${field} is too long (max 4000 characters).`);
          updateData[field] = text || null;
        }
      }
      if (startDate !== undefined) updateData.startDate = startDate ? parsePktDate(startDate) : null;
      if (endDate !== undefined) updateData.endDate = endDate ? parsePktDate(endDate) : null;

      const project = await prisma.project.update({
        where: { id: targetId },
        data: updateData,
        include: {
          customer: true,
          boqItems: { include: { tasks: true } },
          tasks: { include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true } },
          changeOrders: true,
          milestones: true,
        },
      });
      return NextResponse.json(project);
    }

    if (action === "delete_project") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { projectId, id } = payload;
      const targetId = projectId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      }
      if (!(await actorOwnsProject(actor, targetId))) return ownOnlyDenied();
      const guardErr = await projectDeleteGuard(targetId);
      if (guardErr) return guardErr;
      // Claim-delete: a concurrent delete/update race answers a clean
      // 404/409, never a Prisma P2025 500 (pass4-01 P3).
      const claimed = await prisma.project.deleteMany({ where: { id: targetId } });
      if (claimed.count !== 1) return NextResponse.json({ error: "Project not found (already deleted)." }, { status: 404 });
      return NextResponse.json({ success: true, deletedId: targetId });
    }

    // ==========================================
    // 10. ROLE-SPEC WORKFLOWS (BOQ approval, PM/team, documents,
    //     expenses & petty cash, overruns, hisaab, completion, DO)
    // ==========================================
    if (action === "submit_boq" || action === "approve_boq" || action === "reject_boq") {
      // Legacy door closed (slice02 P0-3): it flipped boqStatus with no
      // revision snapshot, no segregation and empty BOQs allowed. The
      // only BOQ approval path is R0/R1 revisions: create -> submit ->
      // manager approve -> client lock (flow API).
      return NextResponse.json(
        {
          error: "Legacy BOQ submit/approve is disabled. Use BOQ Revisions: create a revision, submit it, manager approves, then record client approval to lock the contract BOQ.",
          code: "USE_BOQ_REVISIONS",
        },
        { status: 410 }
      );
    }

    if (action === "assign_pm") {
      if (!has("projects.assign_team") && !has("projects.manage")) return permissionDenied(actor, "projects.assign_team");
      // Cross-seat block (QA 2026-12-25 P2-1): a seated PM/AM (or the
      // PM/AM role, which holds assign_team by default) cannot replace
      // the PM seat. Only manage/admin appoints PM/AM seats.
      if (!has("projects.manage") && ["project_manager", "assistant_manager"].includes((actor.role || "").toLowerCase())) {
        return NextResponse.json({ error: "PM/Assistant Manager seats are appointed by a manager — a seated PM/AM cannot replace the Project Manager.", code: "SEAT_REPLACE_DENIED" }, { status: 403 });
      }
      const { projectId, managerId } = payload;
      if (!projectId || !managerId) {
        return NextResponse.json({ error: "Project ID and managerId (Employee ID) are required." }, { status: 400 });
      }
      const employee: any = await prisma.employee.findUnique({ where: { id: managerId }, select: { id: true, active: true, status: true } });
      if (!employee) return NextResponse.json({ error: "Employee not found." }, { status: 404 });
      if (employee.active === false || ["terminated", "inactive"].includes(String(employee.status || "").toLowerCase())) {
        return bad("The selected Project Manager is not an active employee.");
      }
      const project: any = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      // Own-scope (fix3-A P1): assign_team/manage alone does not let an
      // outsider manager replace the PM on a project their list hides.
      // Own/member/view-all, or the pre-contract inquiry handoff door.
      if (!(await actorOwnsProject(actor, projectId, { allowInquiryDoor: true }))) return ownOnlyDenied();
      if (!has("projects.manage")) {
        const seatEmpId = await resolveActorEmployeeId(actor);
        if (seatEmpId && (project.managerId === seatEmpId || project.assistantManagerId === seatEmpId)) {
          return NextResponse.json({ error: "PM/Assistant Manager seats are appointed by a manager — a seated PM/AM cannot replace the Project Manager.", code: "SEAT_REPLACE_DENIED" }, { status: 403 });
        }
      }
      if (project.supervisorId && project.supervisorId === managerId) {
        return bad("Segregation of duties: the site supervisor cannot also be the Project Manager on the same project. Assign a different PM or change the supervisor first.");
      }
      const updated = await prisma.$transaction(async (tx) => {
        await tx.projectTeamMember.updateMany({
          where: { projectId, projectRole: "pm", employeeId: { not: managerId } },
          data: { projectRole: "member" },
        });
        await tx.projectTeamMember.upsert({
          where: { projectId_employeeId: { projectId, employeeId: managerId } },
          create: { projectId, employeeId: managerId, projectRole: "pm" },
          update: { projectRole: "pm" },
        });
        return tx.project.update({ where: { id: projectId }, data: { managerId } });
      });
      return NextResponse.json(updated);
    }

    if (["team_allocation_state", "save_team_allocation", "submit_team_allocation", "approve_team_allocation", "reject_team_allocation"].includes(action)) {
      const { projectId } = payload;
      if (!projectId) return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      const project: any = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      const actorEmpId = await resolveActorEmployeeId(actor);
      const isAm = !!actorEmpId && project.assistantManagerId === actorEmpId;
      const isPmActor = !!actorEmpId && project.managerId === actorEmpId;
      // Own-scope sibling (fix3-A P1): bare assign_team/manage does not
      // let an outsider read/propose/decide another project's roster.
      if (!isAm && !isPmActor && !(await actorOwnsProject(actor, projectId, { allowInquiryDoor: true }))) return ownOnlyDenied();
      const fullAssign = has("projects.assign_team") || has("projects.manage");
      const canPropose = fullAssign || isPmActor || isAm;
      const canDecide = fullAssign || isPmActor;
      if (action === "team_allocation_state") {
        if (!canPropose && !has("projects.documents_approve")) {
          return permissionDenied(actor, "projects.assign_team' (or be PM/AM");
        }
        const [allocDoc, roster] = await Promise.all([
          latestTeamAllocation(projectId),
          prisma.projectTeamMember.findMany({
            where: { projectId },
            include: { employee: { select: { id: true, name: true, designation: true } } },
            orderBy: { createdAt: "asc" },
          }),
        ]);
        return NextResponse.json({
          allocation: parseTeamAllocation(allocDoc),
          currentTeam: roster,
          canPropose, canDecide, isPM: isPmActor, isAM: isAm,
        });
      }
      if (["billed", "closed", "warranty"].includes(String(project.stage))) {
        return NextResponse.json({ error: `Team cannot be changed at stage '${project.stage}'.` }, { status: 409 });
      }

      if (action === "save_team_allocation" || action === "submit_team_allocation") {
        if (!canPropose) return permissionDenied(actor, "projects.assign_team' (or be PM/AM");
        const existing = await latestTeamAllocation(projectId);
        const existingParsed = parseTeamAllocation(existing);
        let membersIn: any[] = Array.isArray(payload.members) ? payload.members : [];
        if (action === "submit_team_allocation" && !membersIn.length) {
          if (!existing || !["draft", "rejected"].includes(String(existing.status))) {
            return bad("No team allocation draft to submit. Save a draft roster first.");
          }
          membersIn = existingParsed?.members || [];
        }
        if (!membersIn.length) return bad("members array [{employeeId, projectRole}] is required — propose at least the supervisor and one team member.");
        if (membersIn.length > 100) return bad("Team allocation is capped at 100 members.");
        const seen = new Set<string>();
        const members: Array<{ employeeId: string; projectRole: string; name: string }> = [];
        for (const m of membersIn) {
          const employeeId = String(m?.employeeId || "").trim();
          const role = String(m?.projectRole || "member").trim();
          if (!employeeId) return bad("Every proposed member needs an employeeId.");
          if (seen.has(employeeId)) return bad("The same employee appears twice in the proposed team.");
          seen.add(employeeId);
          if (!TEAM_ALLOCATION_ROLES.includes(role)) {
            return bad(`Team allocation roles are ${TEAM_ALLOCATION_ROLES.join(", ")} — PM/Assistant Manager seats are appointed by a manager, not through allocation.`);
          }
          if (employeeId === project.managerId || employeeId === project.assistantManagerId) {
            return bad("The sitting PM/Assistant Manager cannot be re-roled through team allocation.");
          }
          const employee: any = await prisma.employee.findUnique({
            where: { id: employeeId }, select: { id: true, name: true, active: true, status: true },
          });
          if (!employee) return NextResponse.json({ error: `Employee not found (${employeeId}).` }, { status: 404 });
          if (employee.active === false || ["terminated", "inactive"].includes(String(employee.status || "").toLowerCase())) {
            return bad(`${employee.name} is not an active employee.`);
          }
          members.push({ employeeId, projectRole: role, name: employee.name });
        }
        for (const single of ["supervisor", "engineer"]) {
          if (members.filter((m) => m.projectRole === single).length > 1) {
            return bad(`Only one ${single === "engineer" ? "draftsman / project engineer" : single} can be proposed.`);
          }
        }
        const submit = action === "submit_team_allocation" || payload.submit === true;
        if (submit) {
          if (!members.some((m) => m.projectRole === "supervisor")) {
            return bad("Submit needs a proposed supervisor — the supervisor holds petty cash, material requests and daily completion.");
          }
          if (!members.some((m) => ["foreman", "technician", "member"].includes(m.projectRole))) {
            return bad("Submit needs at least one team member under the supervisor (foreman/technician/member).");
          }
          if (!project.managerId && !fullAssign) {
            // Still submittable: manager queue decides until a PM exists.
          }
        }
        // Cross-project overlap warning (not a block): same people already
        // on other live projects.
        const overlaps = await prisma.projectTeamMember.findMany({
          where: {
            employeeId: { in: members.map((m) => m.employeeId) },
            projectId: { not: projectId },
            project: { stage: { in: ["assigned", "in_execution"] } } as any,
          },
          include: { project: { select: { projectNumber: true, name: true } }, employee: { select: { name: true } } } as any,
          take: 50,
        }).catch(() => [] as any[]);
        const warnings = (overlaps as any[]).map(
          (o: any) => `${o.employee?.name || o.employeeId} is already on ${o.project?.projectNumber || ""} ${o.project?.name || ""} (${o.projectRole}).`
        );
        const status = submit ? "pending_approval" : "draft";
        const notes = JSON.stringify({
          v: 1, members,
          submittedBy: actor.name, submittedByEmployeeId: actorEmpId,
          submittedAt: submit ? new Date().toISOString() : existingParsed?.submittedAt || null,
          decision: null,
        });
        const title = `Team allocation (${members.length} member${members.length === 1 ? "" : "s"})${submit ? " — awaiting PM approval" : " — draft"}`;
        let doc: any;
        if (existing && ["draft", "rejected", "pending_approval"].includes(String(existing.status))) {
          if (existing.status === "pending_approval" && existing.uploadedBy !== actor.name && !fullAssign && !isPmActor) {
            return NextResponse.json({ error: `Team allocation is waiting for PM approval (submitted by ${existing.uploadedBy}) — only the submitter, PM or a manager can change it now, or the PM rejects it back.` }, { status: 409 });
          }
          doc = await prisma.projectDocument.update({
            where: { id: existing.id },
            data: { title, notes, status, uploadedBy: actor.name, approvedBy: null } as any,
          });
        } else {
          const count = await prisma.projectDocument.count({
            where: { projectId, kind: "budget_team", subtype: "team_allocation" } as any,
          });
          doc = await prisma.projectDocument.create({
            data: {
              projectId, kind: "budget_team", subtype: "team_allocation",
              title, notes, status, uploadedBy: actor.name, revisionNo: count + 1,
              stage: String(project.stage || "assigned"),
            } as any,
          });
        }
        await logProjectEvent(projectId, String(project.stage || "assigned"), action, actor,
          submit
            ? `Team allocation submitted for PM approval: ${members.map((m) => `${m.name} (${m.projectRole})`).join(", ")}${project.managerId ? "" : " (no PM assigned yet — manager queue)"}`
            : `Team allocation draft saved: ${members.map((m) => `${m.name} (${m.projectRole})`).join(", ")}`);
        return NextResponse.json({ allocation: parseTeamAllocation(doc), warnings }, { status: 201 });
      }

      // approve / reject — assigned PM decides; assign_team/manage is the
      // manager override. Submitter never decides their own allocation.
      if (!canDecide) return permissionDenied(actor, "projects.assign_team' (or be the assigned Project Manager");
      const allocDoc = await latestTeamAllocation(projectId);
      if (!allocDoc || allocDoc.status !== "pending_approval") {
        return bad("No team allocation is waiting for approval. The AM must save and submit a draft first.");
      }
      const parsed = parseTeamAllocation(allocDoc);
      if ((parsed?.submittedBy && parsed.submittedBy === actor.name) ||
          (parsed?.submittedByEmployeeId && actorEmpId && parsed.submittedByEmployeeId === actorEmpId)) {
        if (actor.role !== "admin") {
          return NextResponse.json({ error: "Segregation of duties: the team allocation submitter cannot approve/reject their own allocation. The PM (or a manager) must decide." }, { status: 403 });
        }
      }
      if (action === "reject_team_allocation") {
        const reason = String(payload.reason || payload.notes || "").trim();
        if (!reason) return bad("A rejection reason is required so the AM knows what to fix.");
        const notes = JSON.stringify({
          v: 1, members: parsed?.members || [],
          submittedBy: parsed?.submittedBy, submittedByEmployeeId: parsed?.submittedByEmployeeId,
          submittedAt: parsed?.submittedAt,
          decision: { status: "rejected", by: actor.name, byEmployeeId: actorEmpId, at: new Date().toISOString(), reason },
        });
        const claimed = await (prisma as any).projectDocument.updateMany({
          where: { id: allocDoc.id, status: "pending_approval" },
          data: { status: "rejected", notes, title: "Team allocation — rejected by PM" },
        });
        if (claimed.count !== 1) return bad("Team allocation changed underneath you — refresh and retry.");
        await logProjectEvent(projectId, String(project.stage || "assigned"), action, actor,
          `Team allocation rejected by ${isPmActor ? "PM" : "Manager"}: ${reason}`);
        return NextResponse.json({ allocation: parseTeamAllocation(await latestTeamAllocation(projectId)) });
      }
      // approve_team_allocation — apply the roster atomically.
      const members: Array<{ employeeId: string; projectRole: string; name: string }> = parsed?.members || [];
      if (!members.length) return bad("Submitted team allocation has no members — reject it back to the AM.");
      for (const m of members) {
        const employee: any = await prisma.employee.findUnique({
          where: { id: m.employeeId }, select: { id: true, name: true, active: true, status: true },
        });
        if (!employee || employee.active === false || ["terminated", "inactive"].includes(String(employee.status || "").toLowerCase())) {
          return bad(`${m.name || m.employeeId} is no longer an active employee — reject the allocation back for correction.`);
        }
      }
      const supervisor = members.find((m) => m.projectRole === "supervisor");
      const engineer = members.find((m) => m.projectRole === "engineer");
      if (supervisor && supervisor.employeeId === project.managerId) {
        return bad("Segregation of duties: the PM cannot also be the site supervisor.");
      }
      const notes = JSON.stringify({
        v: 1, members,
        submittedBy: parsed?.submittedBy, submittedByEmployeeId: parsed?.submittedByEmployeeId,
        submittedAt: parsed?.submittedAt,
        decision: { status: "approved", by: actor.name, byEmployeeId: actorEmpId, at: new Date().toISOString(), reason: String(payload.reason || "").trim() || null },
      });
      try {
      await prisma.$transaction(async (tx: any) => {
        const claimed = await tx.projectDocument.updateMany({
          where: { id: allocDoc.id, status: "pending_approval" },
          data: { status: "approved", notes, approvedBy: actor.name, title: "Team allocation — approved by PM" },
        });
        if (claimed.count !== 1) throw Object.assign(new Error("Team allocation changed underneath you — refresh and retry."), { status: 409 });
        // Replace the site roster; PM/AM seats and their rows are preserved.
        await tx.projectTeamMember.deleteMany({
          where: {
            projectId,
            employeeId: { notIn: members.map((m) => m.employeeId) },
            projectRole: { notIn: ["pm", "assistant_manager"] },
          },
        });
        for (const m of members) {
          await tx.projectTeamMember.upsert({
            where: { projectId_employeeId: { projectId, employeeId: m.employeeId } },
            create: { projectId, employeeId: m.employeeId, projectRole: m.projectRole },
            update: { projectRole: m.projectRole },
          });
        }
        await tx.project.update({
          where: { id: projectId },
          data: {
            supervisorId: supervisor ? supervisor.employeeId : null,
            engineerId: engineer ? engineer.employeeId : null,
          },
        });
        await tx.projectStageEvent.create({
          data: {
            projectId, stage: String(project.stage || "assigned"), action, actor: actor.name,
            notes: `Team allocation approved by ${isPmActor ? "PM" : "Manager"} and applied: ${members.map((m) => `${m.name} (${m.projectRole})`).join(", ")}`,
          },
        });
      });
      } catch (e: any) {
        if (typeof e?.status === "number") return NextResponse.json({ error: e.message }, { status: e.status });
        throw e;
      }
      const started = await maybeStartExecution(prisma as any, projectId, actor.name, action).catch(() => null);
      return NextResponse.json({
        allocation: parseTeamAllocation(await latestTeamAllocation(projectId)),
        ...(started ? { executionStarted: true, stage: "in_execution" } : {}),
      });
    }

    if (action === "set_team_member" || action === "remove_team_member") {
      const { projectId, employeeId, projectRole } = payload;
      if (!projectId || !employeeId) {
        return NextResponse.json({ error: "Project ID and employeeId are required." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      const actorEmpId = await resolveActorEmployeeId(actor);
      const isAm = !!actorEmpId && (project as any).assistantManagerId === actorEmpId;
      const isPmActor = await isProjectPM(actor, project);
      // Own-scope (fix3-A P1): outsider manager removed the AM from a
      // locked project. Own/member/view-all or inquiry handoff only;
      // seated PM/AM pass via seat membership, their role limits below
      // (AM draft-only, PM/AM seat protection) are unchanged.
      if (!(await actorOwnsProject(actor, projectId, { allowInquiryDoor: true }))) return ownOnlyDenied();
      const fullAssign = has("projects.assign_team") || has("projects.manage");
      if (!fullAssign && !isPmActor && !isAm) {
        return permissionDenied(actor, "projects.assign_team' (or be PM/AM");
      }
      // Module 04: AM allocates via draft -> PM approval, never directly.
      // assign_team (held by the AM role by default) does not bypass the
      // draft; only projects.manage does (QA 2026-12-25 P2-1 sibling).
      if (isAm && !isPmActor && !has("projects.manage")) {
        return NextResponse.json(
          { error: "Assistant Manager team changes go through the Team allocation draft (Team & PM tab), then PM approval. Direct team edits are not applied.", code: "TEAM_ALLOCATION_REQUIRED" },
          { status: 403 }
        );
      }
      if (["billed", "closed", "warranty"].includes(String((project as any).stage))) {
        return NextResponse.json({ error: `Team cannot be changed at stage '${(project as any).stage}'.` }, { status: 409 });
      }

      if (action === "set_team_member") {
        const employee: any = await prisma.employee.findUnique({ where: { id: employeeId }, select: { id: true, active: true, status: true } });
        if (!employee) return NextResponse.json({ error: "Employee not found." }, { status: 404 });
        if (employee.active === false || ["terminated", "inactive"].includes(String(employee.status || "").toLowerCase())) {
          return bad("The selected employee is not an active employee.");
        }
        const role = projectRole || "member";
        if (!["pm", "assistant_manager", "supervisor", "engineer", "foreman", "technician", "member"].includes(String(role))) return bad(`Invalid project role '${role}'.`);
        // One rule set for both doors (slice05 P0-4): PM/AM identity can
        // staff the site team, never appoint/demote PM or AM. The
        // assign_team key held by PM/AM roles by default does not widen
        // this — only projects.manage appoints PM/AM seats (P2-1).
        if (!has("projects.manage") && (isPmActor || isAm || ["project_manager", "assistant_manager"].includes((actor.role || "").toLowerCase()))) {
          const allowedRoles = isPmActor
            ? ["supervisor", "engineer", "foreman", "technician", "member"]
            : ["supervisor", "engineer", "member"];
          if (!allowedRoles.includes(String(role))) {
            return NextResponse.json(
              { error: `As ${isPmActor ? "PM" : "AM"} you can assign ${allowedRoles.join(", ")} — PM/Assistant Manager seats are assigned by a manager (assign_team).` },
              { status: 403 }
            );
          }
          if (project.managerId === employeeId || (project as any).assistantManagerId === employeeId) {
            return NextResponse.json({ error: "The sitting PM/Assistant Manager cannot be demoted through the team list." }, { status: 403 });
          }
        }
        if (
          role !== "supervisor" &&
          (project as any).supervisorId === employeeId &&
          !["inquiry", "boq", "drawings"].includes(String((project as any).stage || "inquiry"))
        ) {
          return bad("This member is the site supervisor of an awarded project. Assign a different supervisor first — the supervisor cannot simply be demoted after award.");
        }
        if (role === "pm" && (project as any).supervisorId === employeeId) {
          return bad("Segregation of duties: the site supervisor cannot also be the Project Manager on the same project.");
        }
        if (role === "supervisor" && project.managerId === employeeId) {
          return bad("Segregation of duties: the Project Manager cannot also be the site supervisor on the same project.");
        }
        if (
          role !== "pm" &&
          project.managerId === employeeId &&
          !["inquiry", "boq", "drawings"].includes(String((project as any).stage || "inquiry"))
        ) {
          return bad("This member is the Project Manager of an awarded project. Assign a different PM first — the PM cannot simply be demoted or cleared after award.");
        }
        // Keep Project.managerId/supervisorId/assistantManagerId in sync with
        // the team list (audit M4): single holder per leadership role.
        const field = role === "pm" ? "managerId" : role === "supervisor" ? "supervisorId" : role === "assistant_manager" ? "assistantManagerId" : role === "engineer" ? "engineerId" : null;
        const member = await prisma.$transaction(async (tx: any) => {
          if (field) {
            await tx.projectTeamMember.updateMany({ where: { projectId, projectRole: role, employeeId: { not: employeeId } }, data: { projectRole: "member" } });
          }
          // If this member held a leadership field and is demoted, clear it.
          const clear: any = {};
          if ((project as any).managerId === employeeId && role !== "pm") clear.managerId = null;
          if ((project as any).supervisorId === employeeId && role !== "supervisor") clear.supervisorId = null;
          if ((project as any).assistantManagerId === employeeId && role !== "assistant_manager") clear.assistantManagerId = null;
          if ((project as any).engineerId === employeeId && role !== "engineer") clear.engineerId = null;
          if (field) clear[field] = employeeId;
          if (Object.keys(clear).length) await tx.project.update({ where: { id: projectId }, data: clear });
          return tx.projectTeamMember.upsert({
            where: { projectId_employeeId: { projectId, employeeId } },
            create: { projectId, employeeId, projectRole: role },
            update: { projectRole: role },
            include: { employee: { select: { id: true, name: true, designation: true } } },
          });
        });
        // Adding the last team member can be the execution trigger.
        const started = await maybeStartExecution(prisma as any, projectId, actor.name, action).catch(() => null);
        return NextResponse.json({ ...member, ...(started ? { executionStarted: true, stage: "in_execution" } : {}) }, { status: 201 });
      }

      // remove_team_member — PM/supervisor rows go away only by replacement.
      if (!has("projects.manage") && ((project as any).assistantManagerId === employeeId)) {
        return NextResponse.json({ error: "The Assistant Manager cannot be removed through the team list by PM/AM." }, { status: 403 });
      }
      if (
        (project as any).supervisorId === employeeId &&
        !["inquiry", "boq", "drawings"].includes(String((project as any).stage || "inquiry"))
      ) {
        return NextResponse.json(
          { error: "This member is the site supervisor. Assign a different supervisor before removing them from the team." },
          { status: 400 }
        );
      }
      if (project.managerId === employeeId) {
        return NextResponse.json(
          { error: "This member is the Project Manager. Assign a different PM before removing them from the team." },
          { status: 400 }
        );
      }
      // Ghost remove (pass4-01 P3): removing a non-member used to fake
      // 200 success. Nothing removed = 404.
      const removed = await prisma.$transaction(async (tx: any) => {
        const clear: any = {};
        if ((project as any).supervisorId === employeeId) clear.supervisorId = null;
        if ((project as any).assistantManagerId === employeeId) clear.assistantManagerId = null;
        if ((project as any).engineerId === employeeId) clear.engineerId = null;
        if (Object.keys(clear).length) await tx.project.update({ where: { id: projectId }, data: clear });
        const del = await tx.projectTeamMember.deleteMany({ where: { projectId, employeeId } });
        return del.count + (Object.keys(clear).length ? 1 : 0);
      });
      if (!removed) {
        return NextResponse.json({ error: "That employee is not on this project's team — nothing was removed." }, { status: 404 });
      }
      return NextResponse.json({ success: true, projectId, employeeId });
    }

    if (action === "add_document") {
      const { projectId, title, url, notes, signedAt } = payload;
      const kind = canonicalDocKind(payload.kind || "drawing");
      // Auditor is hard read-only (pass4-02 P2): view_all made
      // ownOrMember true, so a survey upload landed. The only auditor
      // document door is the audit record itself.
      if (actor.role === "auditor" && kind !== "audit") {
        return NextResponse.json({ error: "Auditor is read-only — documents cannot be uploaded.", code: "AUDITOR_READ_ONLY" }, { status: 403 });
      }
      if (!projectId || !title || !String(title).trim()) {
        return NextResponse.json({ error: "Project ID and document title are required." }, { status: 400 });
      }
      const project: any = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, managerId: true, assistantManagerId: true, engineerId: true, supervisorId: true, stage: true } as any });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (!DOC_KINDS.includes(kind)) return bad(`Invalid document kind '${payload.kind}'. Use: ${DOC_KINDS.join(", ")}.`);
      const subtype = payload.subtype ? String(payload.subtype).toLowerCase().trim() : null;
      if (DOC_SUBTYPES[kind] && !subtype) {
        return bad(`Select the ${kind} subtype: ${DOC_SUBTYPES[kind].join(" / ")}. The completion gate checks each subtype separately.`);
      }
      if (subtype && DOC_SUBTYPES[kind] && !DOC_SUBTYPES[kind].includes(subtype)) {
        return bad(`Invalid subtype '${payload.subtype}' for ${kind}. Use: ${DOC_SUBTYPES[kind].join(", ")}.`);
      }
      const docResult = payload.result ? String(payload.result).toLowerCase().trim() : (kind === "test_report" ? "pass" : subtype === "snag_closure" ? "closed" : null);
      if (docResult && !["pass", "fail", "closed"].includes(docResult)) return bad("result must be pass, fail or closed.");
      {
        const empId = await resolveActorEmployeeId(actor);
        const isPm = await isProjectPM(actor, project);
        const isAm = !!empId && project.assistantManagerId === empId;
        const isEngineer = !!empId && project.engineerId === empId;
        const isSupervisor = !!empId && project.supervisorId === empId;
        // Own/member/view-all gate (fix2-A E1): bare projects.manage /
        // tasks / inquiry / boq_create / drawings keys no longer let an
        // outsider upload by project ID. Kind-specific operational
        // doors below (store DC, accounts, auditor, feedback, asset
        // custody, petty) stay, as those roles work cross-project.
        const ownOrMember = await actorOwnsProject(actor, projectId, { allowInquiryDoor: true });
        const kindAllowed =
          ownOrMember || isPm || isAm ||
          // Site-produced completion records: supervisor uploads tests,
          // snag, as-builts and warranty docs (slice15 P0-4).
          (isSupervisor && ["test_report", "snag", "as_built", "warranty", "attendance", "daily_progress", "wir", "dc", "mir"].includes(kind)) ||
          (has("projects.asset_custody") && kind === "asset_note") ||
          (["drawing", "as_built"].includes(kind) && isEngineer) ||
          (kind === "feedback" && has("projects.feedback_record")) ||
          (["dc", "mir", "asset_note", "material_return"].includes(kind) && has("projects.delivery_order")) ||

          (kind === "petty_statement" && (has("projects.petty_cash") || has("projects.hisaab") || has("projects.expenses"))) ||
          (kind === "audit" && has("projects.audit_completion")) ||
          (["final_bill", "party_ledger", "retention", "po"].includes(kind) && (has("projects.hisaab") || has("projects.create_bill")));
        // Site staff: finishing papers come from the supervisor only; being
        // on the team is not enough (client flow: team only does the work).
        const siteStaffBlocked =
          actor.role === "technician" && !isPm && !isAm && !isEngineer &&
          !(isSupervisor && ["test_report", "snag", "as_built", "warranty", "attendance", "daily_progress", "wir", "dc", "mir"].includes(kind));
        if (!kindAllowed || siteStaffBlocked) {
          return permissionDenied(actor, `projects.manage' (or the role that owns '${kind}' documents`);
        }
      }
      // Drawing assignment gate BEFORE payload validation (pass2-06 D2):
      // an unassigned draftsman (drawings_upload key, no seat/team on
      // this project) gets 403 even when the upload payload is invalid
      // (missing file/sheet), not a 400 workflow answer. Same rule as
      // the late check in the drawing block below, which stays as
      // defence in depth.
      if (kind === "drawing" || kind === "as_built") {
        const empId = await resolveActorEmployeeId(actor);
        const isPm = await isProjectPM(actor, project);
        const isAm = !!empId && project.assistantManagerId === empId;
        const isEngineer = !!empId && project.engineerId === empId;
        const isTeam = !!empId && !!(await prisma.projectTeamMember.findUnique({
          where: { projectId_employeeId: { projectId, employeeId: empId } },
          select: { id: true },
        }).catch(() => null));
        const draftsmanAssigned = has("projects.drawings_upload") && (isEngineer || isTeam);
        if (!has("projects.manage") && !isPm && !isAm && !isEngineer && !draftsmanAssigned) {
          return permissionDenied(actor, "projects.drawings_upload' on a project you are assigned to (engineer seat or team), or be PM/AM/manage");
        }
      }
      if (kind === "budget_team" && subtype === "team_allocation") {
        return bad("Team allocation records are created by the Team allocation draft flow (Team & PM tab), not as manual documents.");
      }
      // Server-side file validation (module 04): UI checks alone let a
      // direct API caller store javascript:/huge payloads as "drawings".
      if (url && String(url).trim()) {
        const u = String(url).trim();
        const okScheme = /^https?:\/\//i.test(u) || u.startsWith("/") ||
          /^data:(image\/(jpeg|png|webp|heic|heif)|application\/pdf);base64,/i.test(u);
        if (!okScheme) return bad("Document file must be an uploaded PDF/image or an http(s) URL.");
        if (u.length > 3_600_000) return bad("Document file is too large (about 2.5 MB max). Compress the drawing PDF/image and upload again.");
      }
      if (FILE_REQUIRED_DOC_KINDS.includes(kind) && !String(url || "").trim()) {
        return bad(`A ${kind.toUpperCase()} document needs the actual file attached (url) — a record without a file cannot satisfy the stage gate.`);
      }
      if (signedAt && !parsePktDate(signedAt)) return bad("signedAt must be a valid date.");
      if (signedAt && parsePktDate(signedAt) && isFuturePkt(parsePktDate(signedAt)!)) return bad("signedAt cannot be in the future.");
      // Drawings: sheet identity + server-assigned revision (slice03
      // P0-1/P0-4/P0-5). Revision runs per sheet (type + drawingNo),
      // a file is mandatory, payload revisionNo is refused.
      let drawingType: string | null = null;
      let drawingNo: string | null = null;
      let source: string | null = null;
      if (kind === "drawing" || kind === "as_built") {
        drawingType = String(payload.drawingType || "other").toLowerCase().trim();
        if (!(DRAWING_TYPES as readonly string[]).includes(drawingType)) {
          return bad(`Invalid drawingType '${payload.drawingType}'. Use: ${DRAWING_TYPES.join(", ")}.`);
        }
        drawingNo = String(payload.drawingNo || "").trim().toUpperCase();
        if (!drawingNo) {
          return bad("Drawing number (sheet) is required, e.g. LAY-GF-01 — revisions run per sheet, so ground and first floor layouts stay separate.");
        }
        if (!/^[A-Z0-9][A-Z0-9._/-]{0,39}$/.test(drawingNo)) {
          return bad("Drawing number may contain letters, numbers, - _ . / only (max 40 characters).");
        }
        source = String(payload.source || (drawingType === "client_consultant" ? "client" : "shop")).toLowerCase().trim();
        if (!["shop", "client", "consultant"].includes(source)) return bad("Drawing source must be shop, client or consultant.");
        if (payload.revisionNo !== undefined && payload.revisionNo !== null && payload.revisionNo !== "") {
          return bad("Drawing revision is assigned by the system (next R number for this sheet) — do not send revisionNo.");
        }
        if (!String(url || "").trim()) {
          return bad("A drawing needs the actual file attached (upload or URL) — a title-only drawing cannot be approved, client-approved or built from.");
        }
        const stage = String(project.stage || "inquiry");
        if (kind === "drawing" && !["boq", "drawings", "assigned", "in_execution"].includes(stage)) {
          return NextResponse.json({ error: `Shop drawings are uploaded after BOQ approval (current stage '${stage}').` }, { status: 409 });
        }
        if (kind === "as_built" && !["in_execution", "work_completed"].includes(stage)) {
          return NextResponse.json({ error: `As-built drawings belong to execution/completion (current stage '${stage}').` }, { status: 409 });
        }
        // Engineer scope: drawings permission without manage/PM/AM acts
        // only on assigned projects. projects.drawings_upload is wired
        // here (deep-audit H-9: it was a dead key — a draftsman holding
        // it but not the engineer seat was refused): the key plus an
        // assignment (engineer seat OR team membership) may upload;
        // the key alone on an unassigned project may not.
        {
          const empId = await resolveActorEmployeeId(actor);
          const isPm = await isProjectPM(actor, project);
          const isAm = !!empId && project.assistantManagerId === empId;
          const isEngineer = !!empId && project.engineerId === empId;
          const isTeam = !!empId && !!(await prisma.projectTeamMember.findUnique({
            where: { projectId_employeeId: { projectId, employeeId: empId } },
            select: { id: true },
          }).catch(() => null));
          const draftsmanAssigned = has("projects.drawings_upload") && (isEngineer || isTeam);
          const ownOrMember = await actorOwnsProject(actor, projectId, { allowInquiryDoor: true });
          if (!ownOrMember && !isPm && !isAm && !isEngineer && !draftsmanAssigned) {
            return permissionDenied(actor, "projects.drawings_upload' on a project you are assigned to (engineer seat or team), or be PM/AM or the project creator");
          }
        }
      }
      const createDoc = async (client: any) => {
        let revisionNo = 0;
        if (kind === "drawing" || kind === "as_built") {
          await advisoryLock(client, `project_drawing:${projectId}:${kind}:${drawingType}:${drawingNo}`);
          const last = await client.projectDocument.findFirst({
            where: { projectId, kind, drawingType, drawingNo },
            orderBy: { revisionNo: "desc" }, select: { revisionNo: true },
          });
          revisionNo = last ? Number(last.revisionNo) + 1 : 0;
        }
        return client.projectDocument.create({
          data: {
            projectId,
            kind,
            title: String(title).trim(),
            url: url || null,
            notes: notes || null,
            status: "pending_approval",
            uploadedBy: actor.name,
            drawingType,
            drawingNo,
            source,
            revisionNo,
            subtype,
            result: docResult,
            stage: payload.stage ? String(payload.stage) : null,
            signedByName: null,
            signedAt: null,
            clientApprovedBy: null,
            clientApprovedAt: null,
          },
        });
      };
      let doc: any;
      try {
        doc = kind === "drawing" || kind === "as_built"
          ? await prisma.$transaction(async (tx: any) => createDoc(tx))
          : await createDoc(prisma as any);
      } catch (e: any) {
        if (e?.code === "P2002") return NextResponse.json({ error: "That drawing sheet revision already exists — refresh and upload again for the next revision." }, { status: 409 });
        throw e;
      }
      if (kind === "drawing" || kind === "as_built") {
        await (prisma as any).projectStageEvent.create({
          data: { projectId, stage: String(project.stage || "drawings"), action, actor: actor.name, notes: `${kind} ${drawingType} ${drawingNo} R${doc.revisionNo} uploaded by draftsman — awaiting AM approval (step 1 of 2, then PM)` },
        }).catch(() => null);
      }
      return NextResponse.json(doc, { status: 201 });
    }

    if (["approve_document", "reject_document", "sign_document", "client_approve_document", "client_reject_document", "withdraw_document"].includes(action)) {
      const { projectId, documentId, signedByName, signedAt } = payload;
      // Permission before validation (QA 2026-12-25 P2-4): an actor with
      // no approver key and no PM/AM/engineer seat gets 403 even when
      // the payload/document id is invalid — workflow state must not
      // leak through 400/404 to roles that can never act here.
      const approverKeys = has("projects.documents_approve") || has("projects.drawings_approve") || has("projects.manage");
      if (!approverKeys) {
        const seatProject: any = projectId
          ? await prisma.project.findUnique({ where: { id: projectId }, select: { managerId: true, assistantManagerId: true, engineerId: true } as any }).catch(() => null)
          : null;
        const seatEmpId = await resolveActorEmployeeId(actor);
        const seated = !!seatProject && !!seatEmpId &&
          [seatProject.managerId, seatProject.assistantManagerId, seatProject.engineerId].includes(seatEmpId);
        if (!seated) return permissionDenied(actor, "projects.documents_approve' (or be PM/AM");
      }
      if (!projectId || !documentId) {
        return NextResponse.json({ error: "Project ID and documentId are required." }, { status: 400 });
      }
      const project: any = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, managerId: true, assistantManagerId: true, engineerId: true } as any });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      // Permission before document existence (pass2-06 D2): an engineer/
      // draftsman seat alone can never approve/reject/sign a document
      // (only withdraw their own), so deny before loading the document
      // instead of answering 404 for an invalid documentId.
      if (action !== "withdraw_document" && !approverKeys) {
        const empId = await resolveActorEmployeeId(actor);
        const isAmSeat = !!empId && project.assistantManagerId === empId;
        const isPmSeat = await isProjectPM(actor, project);
        if (!isAmSeat && !isPmSeat)
          return permissionDenied(actor, "projects.documents_approve' (or be PM/AM");
      }
      const doc: any = await prisma.projectDocument.findFirst({ where: { id: documentId, projectId } });
      if (!doc) return NextResponse.json({ error: "Document not found." }, { status: 404 });
      if (doc.kind === "budget_team" && doc.subtype === "team_allocation") {
        return bad("Team allocation is decided in the Team & PM tab (PM approve/reject), not as a document.");
      }
      // Drawing chain (video 09:01-09:05, checklist #49, build-25):
      // draftsman uploads -> AM approves (step 1, status
      // pending_approval -> am_approved) -> PM approves (step 2,
      // am_approved -> approved) -> client approval recorded.
      // PM cannot decide before AM and AM cannot give the final
      // approval. Manager/documents_approve is the step-bound
      // override (no AM/PM assigned, or that seat uploaded it);
      // whoever did step 1 cannot also do step 2 (checked below).
      // Non-drawing documents keep the single-step AM/PM/approver rule.
      // Client-approval recording stays PM/approver only.
      const isDrawing = isDrawingKind(doc.kind);
      const drawingStep = drawingApprovalStep(doc);
      let actorIsAm = false;
      let actorIsPmSeat = false;
      let actorIsApprover = false;
      {
        const empId = await resolveActorEmployeeId(actor);
        const isAm = !!empId && project.assistantManagerId === empId;
        const isEngineer = !!empId && project.engineerId === empId;
        const isPm = await isProjectPM(actor, project);
        const approver = has("projects.documents_approve") || has("projects.drawings_approve") || has("projects.manage");
        actorIsAm = isAm;
        actorIsPmSeat = isPm;
        actorIsApprover = approver;
        // Seat order is strict (QA D7): the PM role holds
        // documents_approve, so a plain approver override let the PM
        // take the AM step and then segregation stranded the sheet.
        // The opposite seat can never take a step; a non-seat
        // approver (manager) remains the override/recovery door.
        const allowed =
          action === "withdraw_document"
            ? approver || isPm || isAm || isEngineer || doc.uploadedBy === actor.name
            : ["client_approve_document", "client_reject_document"].includes(action)
              ? approver || isPm
              : isDrawing && ["approve_document", "reject_document"].includes(action) && drawingStep === "am"
                ? isAm || (approver && !isPm)
                : isDrawing && ["approve_document", "reject_document"].includes(action) && drawingStep === "pm"
                  ? isPm || (approver && !isAm)
                  : approver || isPm || isAm;
        if (!allowed) {
          if (isDrawing && drawingStep === "am" && isPm) {
            return NextResponse.json(
              { error: "Drawings are approved in two steps: AM first, then PM. This drawing is still awaiting AM approval — the PM cannot approve or reject it before the AM step." },
              { status: 409 }
            );
          }
          if (isDrawing && drawingStep === "pm" && isAm) {
            return NextResponse.json(
              { error: "AM approval (step 1) is already recorded for this drawing. It is now awaiting PM approval (step 2) — the AM cannot give the final approval." },
              { status: 409 }
            );
          }
          return permissionDenied(actor, isDrawing && drawingStep === "am"
            ? "projects.documents_approve' (or be the assigned Assistant Manager for drawing step 1"
            : isDrawing && drawingStep === "pm"
              ? "projects.documents_approve' (or be the assigned Project Manager for drawing step 2"
              : "projects.documents_approve' (or be PM/AM");
        }
      }

      const logDocEvent = async (notes: string) => {
        await (prisma as any).projectStageEvent.create({
          data: { projectId, stage: String((project as any).stage || "drawings"), action, actor: actor.name, notes },
        }).catch(() => null);
      };
      const docLabel = `${doc.kind} ${doc.drawingType || ""} ${doc.drawingNo || doc.title} R${doc.revisionNo ?? 0}`.trim();
      if (action === "withdraw_document") {
        if (!["pending_approval", DRAWING_AM_APPROVED_STATUS].includes(String(doc.status))) return bad("Only a pending document can be withdrawn — approved/client-approved records stay in history.");
        if (doc.uploadedBy !== actor.name && !has("projects.manage") && !(await isProjectPM(actor, project))) {
          return NextResponse.json({ error: "Only the uploader, PM or a manager can withdraw this document." }, { status: 403 });
        }
        const claimed = await (prisma as any).projectDocument.updateMany({
          where: { id: documentId, projectId, status: doc.status }, data: { status: "withdrawn" },
        });
        if (claimed.count !== 1) return bad("Document changed underneath you — refresh and retry.");
        await logDocEvent(`${docLabel} withdrawn`);
        return NextResponse.json(await prisma.projectDocument.findUnique({ where: { id: documentId } }));
      }
      if (doc.status === "rejected" || doc.status === "withdrawn") return bad("A rejected/withdrawn document cannot be approved or signed. Upload a corrected document.");
      if (action === "sign_document" && doc.kind === "drawing") {
        return bad("Drawings are not signed — internal approval then recorded client approval are the drawing steps.");
      }
      if (action === "approve_document" && doc.status === "approved") return bad("Document is already approved.");
      if (action === "approve_document" && isDrawing && !drawingStep) {
        return bad(`Drawing cannot be approved from status '${doc.status}' — upload a new revision instead.`);
      }
      if (action === "reject_document" && !(isDrawing ? !!drawingStep : doc.status === "pending_approval")) {
        return bad(`Document cannot be rejected from status '${doc.status}'.`);
      }
      if (signedAt && !parsePktDate(signedAt)) return bad("signedAt must be a valid date.");
      if (signedAt && parsePktDate(signedAt) && isFuturePkt(parsePktDate(signedAt)!)) return bad("signedAt cannot be in the future.");
      if (["approve_document", "sign_document", "client_approve_document"].includes(action) && FILE_REQUIRED_DOC_KINDS.includes(String(doc.kind)) && !doc.url) {
        return bad(`This ${String(doc.kind).toUpperCase()} document has no file attached, so it cannot be approved or signed. Upload the document file first.`);
      }
      if (action === "sign_document") {
        if (!["wcc", "mir", "dc", "snag", "feedback"].includes(String(doc.kind))) {
          return bad(`Only WCC / MIR / DC / snag closure / feedback documents are client-signed (this is '${doc.kind}'). Approve it instead.`);
        }
        if (doc.signedAt || doc.signedByName) {
          return bad("This document is already signed. A correction is a new document — the signed original stays in the register.");
        }
        // Signer must not be the uploader or the PM signing their own
        // project's certificate (M3), unless they hold documents_approve
        // and are not the PM.
        const actorIsPm = await isProjectPM(actor, project);
        if (actorIsPm && !has("projects.documents_approve")) {
          return bad("Segregation of duties: the Project Manager cannot sign off their own project's WCC/MIR/DC. A documents approver must sign it.");
        }
        if (doc.uploadedBy && doc.uploadedBy === actor.name && actor.role !== "admin") {
          return bad("Segregation of duties: the uploader cannot sign their own document. Another approver must sign it.");
        }
        if (!signedByName || !String(signedByName).trim()) {
          return NextResponse.json({ error: "signedByName is required for sign-off." }, { status: 400 });
        }
        const updated = await (prisma as any).projectDocument.update({
          where: { id: documentId },
          data: {
            signedByName: String(signedByName).trim(),
            signedAt: signedAt ? parsePktDate(signedAt) : new Date(),
            signedRecordedBy: actor.name,
            status: "approved", approvedBy: actor.name,
            ...(doc.kind === "snag" ? { result: "closed" } : {}),
          },
        });
        return NextResponse.json(updated);
      }

      if (action === "client_approve_document" || action === "client_reject_document") {
        if (doc.kind !== "drawing") return bad("Client approval/rejection applies to drawing documents.");
        if (doc.status !== "approved") return bad("Drawing must be internally approved before the client decision is recorded.");
        const clientName = String(payload.clientApprovedBy || payload.clientRejectedBy || "").trim();
        if (!clientName) return bad("Client representative name is required.");
        if (doc.uploadedBy && doc.uploadedBy === actor.name && actor.role !== "admin") {
          return bad("Segregation of duties: the drawing uploader cannot record its client decision alone — PM/approver must record it.");
        }
        if (action === "client_approve_document") {
          if (doc.clientApprovedBy || doc.clientApprovedAt) {
            return NextResponse.json({ error: "This revision is already client-approved — the record cannot be overwritten. Upload a new revision for changes." }, { status: 409 });
          }
          const claimed = await (prisma as any).projectDocument.updateMany({
            where: { id: documentId, projectId, status: "approved", clientApprovedBy: null },
            data: { clientApprovedBy: clientName, clientApprovedAt: new Date() },
          });
          if (claimed.count !== 1) return bad("Drawing changed underneath you — refresh and retry.");
          await logDocEvent(`${docLabel} client approved by ${clientName}`);
          return NextResponse.json(await prisma.projectDocument.findUnique({ where: { id: documentId } }));
        }
        const reason = String(payload.reason || payload.notes || "").trim();
        if (!reason) return bad("Client rejection reason is required.");
        if (doc.clientApprovedBy || doc.clientApprovedAt) {
          return NextResponse.json({ error: "This revision is already client-approved — upload a new revision instead of rejecting the approved record." }, { status: 409 });
        }
        const claimed = await (prisma as any).projectDocument.updateMany({
          where: { id: documentId, projectId, status: "approved", clientApprovedBy: null },
          data: { status: "client_rejected", notes: [doc.notes, `Client rejected by ${clientName}: ${reason}`].filter(Boolean).join("\n") },
        });
        if (claimed.count !== 1) return bad("Drawing changed underneath you — refresh and retry.");
        await logDocEvent(`${docLabel} client rejected by ${clientName}: ${reason}`);
        return NextResponse.json(await prisma.projectDocument.findUnique({ where: { id: documentId } }));
      }
      if (action === "approve_document" && doc.uploadedBy && doc.uploadedBy === actor.name && actor.role !== "admin") {
        return bad("Segregation of duties: the uploader cannot approve their own document.");
      }
      const rejectReason = String(payload.reason || payload.notes || "").trim();
      // Reason is mandatory for drawings (draftsman correction loop);
      // other register kinds keep the legacy optional-reason behaviour so
      // sibling tabs that reject without a prompt do not break.
      if (action === "reject_document" && !rejectReason && ["drawing", "as_built"].includes(String(doc.kind))) {
        return bad("A rejection reason is required so the draftsman knows what to correct.");
      }
      const roleLabel = isDrawing && drawingStep === "am"
        ? (actorIsAm ? "AM" : "Manager")
        : isDrawing && drawingStep === "pm"
          ? (actorIsPmSeat ? "PM" : "Manager")
          : actorIsPmSeat ? "PM" : actorIsAm ? "AM" : "approver";
      const amApprover = isDrawing ? drawingAmApprover(doc.notes) : null;
      if (isDrawing && action === "approve_document" && drawingStep === "pm") {
        // Both steps must be in the history, by two different people.
        if (!amApprover && !actorIsApprover && actor.role !== "admin") {
          return bad("This drawing has no recorded AM approval (step 1), so the PM step cannot be completed. A manager/documents approver must verify the AM step first.");
        }
        if (amApprover && amApprover === actor.name && actor.role !== "admin") {
          return bad(`Segregation of duties: ${amApprover} already gave the AM approval (step 1) for this drawing, so the same person cannot also give the PM approval (step 2). The assigned PM or another approver must decide step 2.`);
        }
      }
      const nowIso = new Date().toISOString();
      const isAmStepApproval = isDrawing && action === "approve_document" && drawingStep === "am";
      const isPmStepApproval = isDrawing && action === "approve_document" && drawingStep === "pm";
      const historyLine = isAmStepApproval
        ? `AM approved by ${actor.name} (${roleLabel}) on ${nowIso} — step 1 of 2, awaiting PM approval.`
        : isPmStepApproval
          ? `PM approved by ${actor.name} (${roleLabel}) on ${nowIso} — step 2 of 2${amApprover ? ` (AM step by ${amApprover})` : " (AM step verified by manager override)"}.`
          : action === "reject_document" && rejectReason
            ? `Rejected by ${actor.name} (${roleLabel})${isDrawing ? ` at ${drawingStep === "am" ? "AM step 1" : "PM step 2"}` : ""}: ${rejectReason}`
            : null;
      const claimed = await (prisma as any).projectDocument.updateMany({
        where: { id: documentId, projectId, status: doc.status },
        data: {
          status: isAmStepApproval
            ? DRAWING_AM_APPROVED_STATUS
            : action === "approve_document" ? "approved" : "rejected",
          // approvedBy is the FINAL approver: it stays empty through
          // the AM step and is set by the PM step (or single-step docs).
          approvedBy: isAmStepApproval ? null : actor.name,
          ...(historyLine
            ? { notes: [doc.notes, historyLine].filter(Boolean).join("\n") }
            : {}),
        },
      });
      if (claimed.count !== 1) return bad("Document changed underneath you — refresh and retry.");
      const updated = await prisma.projectDocument.findUnique({ where: { id: documentId } });
      await logDocEvent(isAmStepApproval
        ? `${docLabel} AM approved by ${actor.name} (${roleLabel}) — step 1 of 2, awaiting PM approval`
        : isPmStepApproval
          ? `${docLabel} PM approved by ${actor.name} (${roleLabel}) — step 2 of 2${amApprover ? `, AM step by ${amApprover}` : ""}`
          : action === "approve_document"
            ? `${docLabel} approved by ${roleLabel}`
            : `${docLabel} rejected by ${roleLabel}${isDrawing ? ` at ${drawingStep === "am" ? "AM step 1" : "PM step 2"}` : ""}${rejectReason ? `: ${rejectReason}` : ""}`);
      return NextResponse.json({
        ...updated,
        approvalChain: isDrawing
          ? {
              stepCompleted: action === "approve_document" ? drawingStep : null,
              nextStep: isAmStepApproval ? "pm" : null,
              amApprovedBy: isAmStepApproval ? actor.name : amApprover,
              pmApprovedBy: isPmStepApproval ? actor.name : null,
            }
          : undefined,
      });
    }

    if (action === "petty_topup" || action === "petty_spend") {
      // Legacy petty bypass (audit C3): petty money only moves through petty
      // days in the flow API, where balance/approval gates live.
      return NextResponse.json(
        { error: "Petty cash is managed through Petty Cash Daily (issue day -> entries -> close -> PM approve -> accounts clear). Legacy petty_topup/petty_spend are disabled." },
        { status: 400 }
      );
    }
    if (action === "add_expense") {
      const { projectId, title, amount, category, notes, spentByName, spentById, expenseDate, boqItemId } = payload;
      // Permission before validation/existence (pass4-06 P3):
      // purchasing with amount=-5 got 400, auditor with a nonexistent
      // project got 404 — both must be 403.
      const gateKey = "projects.expenses";
      if (!has(gateKey)) {
        const empId = await resolveActorEmployeeId(actor);
        const pmSomewhere = empId ? await prisma.project.count({ where: { managerId: empId } }).catch(() => 0) : 0;
        if (!pmSomewhere) return permissionDenied(actor, `${gateKey}' (or be the project manager`);
      }
      if (!projectId || amount === undefined || amount === null) {
        return NextResponse.json({ error: "Project ID and amount are required." }, { status: 400 });
      }
      const project: any = await prisma.project.findUnique({ where: { id: projectId }, include: { customer: true } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (!has(gateKey) && !(await isProjectPM(actor, project))) {
        return permissionDenied(actor, `${gateKey}' (or be the project manager`);
      }
      if (!isSanePositiveAmount(amount)) return bad("Expense amount must be greater than zero within the single-amount ceiling.");
      const parsedExpenseDate = expenseDate ? parsePktDate(expenseDate) : null;
      if (expenseDate && !parsedExpenseDate) return bad("expenseDate must be a valid date.");
      if (parsedExpenseDate && isFuturePkt(parsedExpenseDate)) return bad("expenseDate cannot be in the future.");
      if (project.hisaabStatus === "settled") return bad("Hisaab is settled for this project; expenses are closed. Unsettle hisaab first.");
      if (!title || !String(title).trim()) {
        return NextResponse.json({ error: "Expense title is required." }, { status: 400 });
      }
      let linkedBoqId: string | null = null;
      if (boqItemId) {
        const item = await prisma.bOQItem.findFirst({ where: { id: String(boqItemId), projectId }, select: { id: true, version: true, changeOrderRef: true } });
        if (!item) return bad("BOQ item does not belong to this project.");
        if (isPendingCoItem(item)) return bad("Expenses cannot be recorded against a pending change-order line.");
        linkedBoqId = item.id;
      }
      // Overrun warn/block setter applies to project expenses too (H3).
      const gate = await overrunGate({
        project,
        actorName: actor.name,
        payload,
        addAmount: round2(Number(amount)),
        boqItemId: linkedBoqId,
        head: headForCategory(category || "other"),
        title: `Project expense: ${String(title).trim()}`,
      });
      if ("blocked" in gate) {
        return NextResponse.json({ error: gate.blocked.message, ...gate.blocked.detail }, { status: gate.blocked.status });
      }
      // Expense row + GL posting atomically (H7): Dr expense / Cr cash
      // drawer. A GL failure rolls the expense back with a clear error.
      const expense = await prisma.$transaction(async (tx) => {
        const created = await tx.projectExpense.create({
          data: {
            projectId,
            kind: "expense",
            title: String(title).trim(),
            category: category || null,
            amount: round2(Number(amount)),
            spentById: spentById || null,
            spentByName: spentByName || null,
            expenseDate: parsedExpenseDate || undefined,
            notes: notes || null,
            createdBy: actor.name,
          },
        });
        await postProjectExpenseGl(tx, {
          project,
          refId: created.id,
          idempotencyKey: `project_expense:${created.id}`,
          memo: `Project expense ${project.projectNumber}: ${String(title).trim()}`,
          parts: [{ amount: round2(Number(amount)), category: category || null }],
          date: parsedExpenseDate || undefined,
          postedBy: actor.name,
        });
        return created;
      });
      return NextResponse.json({ ...expense, overrunIssue: gate.issue }, { status: 201 });
    }
    if (action === "approve_overrun" || action === "reject_overrun") {
      const { projectId, boqItemId } = payload;
      if (!projectId || !boqItemId) {
        return NextResponse.json({ error: "Project ID and boqItemId are required." }, { status: 400 });
      }
      const item = await prisma.bOQItem.findFirst({
        where: { id: boqItemId, projectId },
        include: { project: { select: { id: true, managerId: true } } },
      });
      if (!item) return NextResponse.json({ error: "BOQ item not found." }, { status: 404 });
      if (!has("projects.approve_overrun") && !(await isProjectPM(actor, item.project))) {
        return permissionDenied(actor, "projects.approve_overrun' (or be the project manager");
      }
      if (action === "approve_overrun") {
        if (item.pendingActualQty === null && item.pendingActualCost === null) {
          return NextResponse.json({ error: "No pending overrun for this BOQ item." }, { status: 400 });
        }
        // Block mode: parked actuals still need an approved overrun
        // issue; warn mode logs one (H3).
        const gate = await overrunGate({
          project: item.project,
          actorName: actor.name,
          payload: { ...payload, acknowledgeOverrun: true },
          addAmount: Math.max(0, round2((item.pendingActualCost ?? item.actualCost) - (Number(item.actualCost) || 0))),
          boqItemId: item.id,
          head: headForCategory(item.category),
          title: `BOQ overrun approval: ${item.description}`,
        });
        if ("blocked" in gate) {
          return NextResponse.json({ error: gate.blocked.message, ...gate.blocked.detail }, { status: gate.blocked.status });
        }
        const updated = await prisma.bOQItem.update({
          where: { id: boqItemId },
          data: {
            actualQty: item.pendingActualQty ?? item.actualQty,
            actualCost: item.pendingActualCost ?? item.actualCost,
            pendingActualQty: null,
            pendingActualCost: null,
            overrunStatus: "approved",
          },
          include: { tasks: true },
        });
        return NextResponse.json(updated);
      }
      const updated = await prisma.bOQItem.update({
        where: { id: boqItemId },
        data: { pendingActualQty: null, pendingActualCost: null, overrunStatus: "rejected" },
        include: { tasks: true },
      });
      return NextResponse.json(updated);
    }

    if (action === "project_hisaab") {
      if (!has("projects.hisaab") && !has("projects.view")) return permissionDenied(actor, "projects.hisaab' or 'projects.view");
      const { projectId } = payload;
      if (!projectId) return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        include: { boqItems: true, expenses: true, _count: { select: { deliveryOrders: true } } },
      });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      const currentBoq = project.boqItems.filter((i: any) => !isPendingCoItem(i));
      const boqPlannedTotal = currentBoq.reduce((s: number, i: any) => s + (Number(i.plannedQty) || 0) * (Number(i.unitRate) || 0), 0);
      const boqActualTotal = currentBoq.reduce((s: number, i: any) => s + (Number(i.actualCost) || 0), 0);
      const expensesTotal = project.expenses.filter((e: any) => e.kind === "expense").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
      const slips = await pettySlipTotals(projectId);
      const pettyTopups = slips.given + project.expenses.filter((e: any) => e.kind === "petty_topup").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
      const legacyPettySpends = project.expenses.filter((e: any) => e.kind === "petty_spend").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
      const pettyEntries = await (prisma as any).projectPettyCashEntry.findMany({ where: { projectId }, select: { amount: true } }).catch(() => []);
      const entrySpends = pettyEntries.reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
      const pettySpends = (entrySpends > 0 ? entrySpends : legacyPettySpends) + slips.spent;
      const paidAmount = await projectPaidToDate(projectId);
      return NextResponse.json({
        projectId: project.id,
        projectNumber: project.projectNumber,
        contractValue: project.contractValue,
        invoicedAmount: project.invoicedAmount,
        paidAmount,
        advanceAmount: (project as any).advanceAmount || 0,
        advanceAdjustedAmount: (project as any).advanceAdjustedAmount || 0,
        retentionAmount: retentionOf(project),
        boqPlannedTotal,
        boqActualTotal,
        expensesTotal,
        pettyTopups,
        pettySpends,
        pettyBalance: round2(pettyTopups - pettySpends),
        excessAdvanceLiability: Math.max(0, round2(
          Math.max(0, (Number((project as any).advanceAmount) || 0) - (Number((project as any).advanceAdjustedAmount) || 0)) -
          Math.max(0, (Number((project as any).invoicedAmount) || 0) - paidAmount)
        )),
        balanceReceivable: Math.max(0, round2((Number((project as any).invoicedAmount) || 0) - paidAmount)),
        finalBillAmount: (project as any).finalBillAmount ?? null,
        finalBillStatus: (project as any).finalBillStatus || "none",
        deliveryOrderCount: project._count.deliveryOrders,
        hisaabStatus: project.hisaabStatus,
      });
    }

    if (action === "unsettle_hisaab") {
      if (!has("projects.hisaab") || actor.role === "cashier") return permissionDenied(actor, "projects.hisaab' (accountant/manager; cashier cannot unsettle");
      const { projectId, note } = payload;
      if (!projectId) return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      if (!String(note || "").trim()) return bad("A reason (note) is required to reopen settled hisaab.");
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if ((project as any).hisaabStatus !== "settled") return bad("Hisaab is not settled.");
      const updated = await prisma.project.update({
        where: { id: projectId },
        data: { hisaabStatus: "open", hisaabNote: String(note).trim(), hisaabSettledBy: null, hisaabSettledAt: null },
      });
      return NextResponse.json(updated);
    }

    if (action === "settle_hisaab") {
      // Cashier must not settle hisaab (audit H6) even if a stored role grant
      // still carries projects.hisaab; accountant/manager/admin settle.
      if (!has("projects.hisaab") || actor.role === "cashier") return permissionDenied(actor, "projects.hisaab' (accountant/manager; cashier cannot settle");
      const { projectId, note } = payload;
      if (!projectId) return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if ((project as any).hisaabStatus === "settled") return bad("Hisaab is already settled.");
      const openPetty = await (prisma as any).projectPettyCashDay.count({ where: { projectId, status: { notIn: ["cleared", "claim_paid"] } } }).catch(() => 0);
      if (openPetty > 0) return bad(`Hisaab cannot settle while ${openPetty} petty cash day(s) are not cleared / claim paid.`);
      const openSlips = await openPettySlips(projectId);
      if (openSlips.length) return bad(`Hisaab cannot settle yet. ${openSlips.join(". ")}.`);
      if (!["auditor_approved", "billed"].includes(String((project as any).completionStatus))) {
        return bad("Hisaab can only settle after completion audit approval.");
      }
      // Final bill + retention must be resolved first (M7), unless an
      // explicit override with a reason is recorded.
      {
        const contract = Number((project as any).contractValue) || 0;
        const invoiced = Number((project as any).invoicedAmount) || 0;
        const retention = retentionOf(project);
        const retentionBilled = await prisma.projectMilestone.aggregate({
          where: { projectId, title: "Retention release", status: { in: ["billed", "paid"] } },
          _sum: { amount: true },
        });
        const finalDone = (project as any).completionStatus === "billed";
        const retentionDone = retention <= 0.01 || (Number(retentionBilled._sum.amount) || 0) >= retention - 0.01;
        const fullyInvoiced = contract > 0 && invoiced >= contract - 0.01;
        if ((!finalDone || !retentionDone || !fullyInvoiced) && !(payload.force && String(payload.note || note || "").trim())) {
          return bad(
            `Hisaab cannot settle yet: ${!finalDone ? "final bill not issued; " : ""}${!retentionDone ? `retention PKR ${retention.toLocaleString()} not billed; ` : ""}${!fullyInvoiced ? `invoiced PKR ${invoiced.toLocaleString()} of contract PKR ${contract.toLocaleString()}; ` : ""}settle after billing completes, or pass force=true with a note explaining the override.`
          );
        }
      }
      const updated = await prisma.project.update({
        where: { id: projectId },
        data: {
          hisaabStatus: "settled",
          ...(note !== undefined ? { hisaabNote: note } : {}),
          hisaabSettledBy: actor.name,
          hisaabSettledAt: new Date(),
        },
      });
      return NextResponse.json(updated);
    }

    if (action === "submit_completion") {
      const { projectId } = payload;
      if (!projectId) return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      {
        const empId = await resolveActorEmployeeId(actor);
        const siteLead = !!empId && [(project as any).supervisorId, (project as any).assistantManagerId].includes(empId);
        if (!has("projects.manage") && !has("projects.completion_report") && !(await isProjectPM(actor, project)) && !siteLead) {
          return permissionDenied(actor, "projects.manage' (or be PM/AM/supervisor");
        }
      }
      if (project.completionStatus !== "none" && project.completionStatus !== "auditor_rejected") {
        return NextResponse.json(
          { error: `Completion cannot be submitted from status '${project.completionStatus}'.` },
          { status: 400 }
        );
      }
      if (!["in_execution", "work_completed"].includes(String((project as any).stage))) {
        return NextResponse.json(
          { error: `Work completion cannot be submitted at stage '${(project as any).stage}'.`, code: "WRONG_STAGE" },
          { status: 409 }
        );
      }
      const missing = await completionGateMissing(projectId);
      if (missing.length) {
        return NextResponse.json({ error: "Work completion cannot be submitted yet. Missing items listed.", code: "COMPLETION_GATE", missing }, { status: 400 });
      }
      const updated = await prisma.project.update({
        where: { id: projectId },
        data: { completionStatus: "submitted", completionSubmittedBy: actor.name, completionSubmittedAt: new Date(), stage: "work_completed" } as any,
      });
      return NextResponse.json(updated);
    }

    if (action === "audit_completion") {
      if (!has("projects.audit_completion")) return permissionDenied(actor, "projects.audit_completion");
      const { projectId, decision } = payload;
      if (!projectId || (decision !== "approved" && decision !== "rejected")) {
        return NextResponse.json({ error: "Project ID and decision ('approved' | 'rejected') are required." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (project.completionStatus !== "submitted") {
        return NextResponse.json(
          { error: `Completion can only be audited from status 'submitted' (current: '${project.completionStatus}').` },
          { status: 400 }
        );
      }
      if (decision === "approved" && (project as any).auditStatus !== "cleared") {
        return bad("Completion approval needs the audit checklist cleared first (Completion & Audit tab). Legacy one-click approval is disabled.");
      }
      if ((project as any).completionSubmittedBy && (project as any).completionSubmittedBy === actor.name && actor.role !== "admin") {
        return bad("Segregation of duties: the completion submitter cannot audit their own completion.");
      }
      if (decision === "approved") {
        const progressRows = await (prisma as any).projectDailyProgress.findMany({ where: { projectId } });
        const blockers = wirBlockers(progressRows);
        if (blockers.length) return NextResponse.json({ error: "Audit approval blocked by outstanding WIR.", code: "WIR_GATE", missing: blockers }, { status: 400 });
      }
      const updated = await prisma.project.update({
        where: { id: projectId },
        data: {
          completionStatus: decision === "approved" ? "auditor_approved" : "auditor_rejected",
          completionAuditedBy: actor.name,
          completionAuditedAt: new Date(),
        },
      });
      return NextResponse.json(updated);
    }

    if (action === "create_final_bill" || action === "approve_final_bill" || action === "reject_final_bill") {
      const { projectId } = payload;
      // Permission before existence (pass2-06 D2): an actor without the
      // final-bill key gets 403 even for a nonexistent projectId, never
      // a 404 that leaks workflow shape. Precise gates below unchanged.
      if (action === "create_final_bill") {
        if (!has("projects.create_bill") && !has("projects.final_bill_create"))
          return permissionDenied(actor, "projects.final_bill_create (accounts)");
      } else if (!has("projects.final_bill_approve")) {
        return permissionDenied(actor, "projects.final_bill_approve (Head of Accounts)");
      }
      if (!projectId) return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      const project: any = await prisma.project.findUnique({
        where: { id: projectId },
        include: { customer: true },
      });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });

      if (action === "reject_final_bill") {
        if (!has("projects.final_bill_approve")) return permissionDenied(actor, "projects.final_bill_approve (Head of Accounts)");
        const rejectReason = String(payload.reason || payload.notes || "").trim();
        if (!rejectReason) return bad("A reason is required to reject the final bill.");
        const claim = await (prisma as any).project.updateMany({
          where: { id: projectId, finalBillStatus: "pending_approval" },
          data: { finalBillStatus: "none", finalBillRequestedBy: null, finalBillRequestedAt: null, finalBillAmount: null },
        });
        if (claim.count !== 1) return NextResponse.json({ error: `No final bill is pending approval (current: '${project.finalBillStatus || "none"}').` }, { status: 409 });
        await (prisma as any).projectStageEvent.create({
          data: { projectId, stage: project.stage || "audit", action, actor: actor.name, notes: `Final bill rejected: ${rejectReason}` },
        }).catch(() => null);
        const updated = await prisma.project.findUnique({ where: { id: projectId } });
        return NextResponse.json({ project: updated, message: "Final bill request rejected — accountant can revise and resubmit." });
      }

      if (action === "create_final_bill") {
        // Accountants make the final bill; it posts only after Head of
        // Accounts approval (approve_final_bill). Nothing is invoiced here.
        if (!has("projects.create_bill") && !has("projects.final_bill_create")) return permissionDenied(actor, "projects.final_bill_create (accounts)");
        if (project.completionStatus !== "auditor_approved") {
          return NextResponse.json(
            { error: `Final bill requires an auditor-approved completion (current: '${project.completionStatus}').` },
            { status: 400 }
          );
        }
        if (project.auditStatus !== "cleared") {
          return NextResponse.json(
            { error: `Final bill requires a cleared project audit (current audit status: '${project.auditStatus || "none"}'). Clear the audit checklist first.` },
            { status: 400 }
          );
        }
        if (project.finalBillInvoiceId || project.finalBillStatus === "billed") {
          return bad("Final bill has already been created for this project.");
        }
        if (project.finalBillStatus === "pending_approval") {
          return NextResponse.json(
            { error: `Final bill is already pending Head of Accounts approval (requested by ${project.finalBillRequestedBy || "accounts"}).`, code: "FINAL_BILL_PENDING" },
            { status: 409 }
          );
        }
        {
          const wirRows = await (prisma as any).projectDailyProgress.findMany({ where: { projectId } });
          const blockers = wirBlockers(wirRows);
          if (blockers.length) return NextResponse.json({ error: "Final bill blocked: WIR outstanding.", code: "WIR_GATE", missing: blockers }, { status: 400 });
        }
        {
          // WCC/MIR recheck (module 03 G2.1): do not trust the
          // completion/audit flags alone at billing time.
          const gate = await wccMirBillingGate(projectId);
          if (!gate.ready) return wccMirGateResponse(gate.missing);
        }
        const retention = retentionOf(project);
        const cap = Math.max(0, (Number(project.contractValue) || 0) - retention);
        const liveInvoices = await prisma.invoice.findMany({
          where: { projectId, status: { not: "cancelled" } }, select: { amount: true, subtotal: true },
        });
        const liveInvoiced = round2(liveInvoices.reduce((s: number, i: any) => s + (i.subtotal !== null && i.subtotal !== undefined ? Number(i.subtotal) || 0 : Number(i.amount) || 0), 0));
        const remaining = round2(cap - Math.max(Number(project.invoicedAmount) || 0, liveInvoiced));
        if (!(remaining > 0)) return bad("No final-bill amount remains (contract minus retention already invoiced).");
        const claim = await (prisma as any).project.updateMany({
          where: { id: projectId, finalBillStatus: { in: ["none", "rejected"] }, finalBillInvoiceId: null },
          data: {
            finalBillStatus: "pending_approval",
            finalBillRequestedBy: actor.name,
            finalBillRequestedAt: new Date(),
            finalBillApprovedBy: null,
            finalBillApprovedAt: null,
            finalBillAmount: remaining,
          },
        });
        if (claim.count !== 1) {
          return NextResponse.json({ error: "Final bill state changed (already pending/billed). Refresh and retry.", code: "FINAL_BILL_PENDING" }, { status: 409 });
        }
        await (prisma as any).projectStageEvent.create({
          data: { projectId, stage: project.stage || "audit", action, actor: actor.name, notes: `Final bill PKR ${remaining.toLocaleString()} created for Head approval` },
        }).catch(() => null);
        const updated = await prisma.project.findUnique({ where: { id: projectId } });
        return NextResponse.json(
          { project: updated, finalBillAmount: remaining, message: "Final bill created and sent to Head of Accounts for approval. It posts after approval." },
          { status: 201 }
        );
      }

      // approve_final_bill: Head of Accounts (or manager) approves; the
      // maker cannot approve their own bill. Invoice + GL post here.
      if (!has("projects.final_bill_approve")) return permissionDenied(actor, "projects.final_bill_approve (Head of Accounts)");
      // H-3 recovery: an 'approved' bill with no invoice is a stranded
      // approve (throw/restart after claim) — allow approve to retry it
      // instead of requiring manual DB surgery.
      const strandedApproved = project.finalBillStatus === "approved" && !project.finalBillInvoiceId;
      if (project.finalBillStatus !== "pending_approval" && !strandedApproved) {
        return bad(`Final bill approval needs a pending accountant-created bill first (current: '${project.finalBillStatus || "none"}'). Create it from Completion & Audit.`);
      }
      if (project.finalBillRequestedBy && project.finalBillRequestedBy === actor.name && actor.role !== "admin") {
        return NextResponse.json(
          { error: "Segregation of duties: the final bill creator cannot approve their own bill. Head of Accounts / another approver must approve it.", code: "SEGREGATION" },
          { status: 403 }
        );
      }
      if (project.completionStatus !== "auditor_approved" || project.auditStatus !== "cleared") {
        return bad("Final bill approval requires auditor-approved completion and cleared audit.");
      }
      {
        const wirRows = await (prisma as any).projectDailyProgress.findMany({ where: { projectId } });
        const blockers = wirBlockers(wirRows);
        if (blockers.length) return NextResponse.json({ error: "Final bill blocked: WIR outstanding.", code: "WIR_GATE", missing: blockers }, { status: 400 });
      }
      {
        // WCC/MIR recheck (module 03 G2.1): do not trust the
        // completion/audit flags alone at billing time.
        const gate = await wccMirBillingGate(projectId);
        if (!gate.ready) return wccMirGateResponse(gate.missing);
      }
      const retention = retentionOf(project);
      const cap = Math.max(0, (Number(project.contractValue) || 0) - retention);
      const liveInvoices = await prisma.invoice.findMany({
        where: { projectId, status: { not: "cancelled" } }, select: { amount: true, subtotal: true },
      });
      const liveInvoiced = round2(liveInvoices.reduce((s: number, i: any) => s + (i.subtotal !== null && i.subtotal !== undefined ? Number(i.subtotal) || 0 : Number(i.amount) || 0), 0));
      const recomputed = round2(cap - Math.max(Number(project.invoicedAmount) || 0, liveInvoiced));
      const frozen = Number(project.finalBillAmount) > 0 ? round2(Number(project.finalBillAmount)) : recomputed;
      if (!(frozen > 0)) return bad("No final-bill amount remains (contract minus retention already invoiced).");
      if (frozen > recomputed + 0.01) {
        return NextResponse.json({ error: `Final bill amount PKR ${frozen.toLocaleString()} exceeds the remaining contract slice PKR ${recomputed.toLocaleString()} (progress billing after creation?). Reject and recreate the final bill.`, code: "FINAL_BILL_STALE" }, { status: 409 });
      }
      const dueDate = payload.dueDate ? parsePktDate(payload.dueDate) : null;
      if (payload.dueDate && !dueDate) return bad("dueDate must be a valid date.");
      const claim = await (prisma as any).project.updateMany({
        where: {
          id: projectId,
          OR: [
            { finalBillStatus: "pending_approval" },
            { finalBillStatus: "approved", finalBillInvoiceId: null },
          ],
        },
        data: { finalBillStatus: "approved", finalBillApprovedBy: actor.name, finalBillApprovedAt: new Date() },
      });
      if (claim.count !== 1) {
        return NextResponse.json({ error: "Final bill was already approved/rejected by someone else. Refresh and retry.", code: "FINAL_BILL_RACE" }, { status: 409 });
      }
      let result: Awaited<ReturnType<typeof billProjectInvoice>>;
      try {
        result = await billProjectInvoice({
          project,
          invoiceAmount: frozen,
          memoLabel: "Final billing",
          idempotencyKey: `project_final_bill:${projectId}`,
          kind: "final",
          actorName: actor.name,
          dueDate,
        });
      } catch (e: any) {
        // H-3: ANY throw (GL account missing, tx timeout, ...) rolls the
        // claim back to pending_approval — never strand in 'approved'.
        await (prisma as any).project.updateMany({
          where: { id: projectId, finalBillStatus: "approved", finalBillInvoiceId: null },
          data: { finalBillStatus: "pending_approval" },
        }).catch(() => null);
        throw e;
      }
      if ("errorResponse" in result) {
        // Guarded rollback (slice17 P0-2): only if still approved and
        // no invoice posted — never resurrect a billed project.
        await (prisma as any).project.updateMany({
          where: { id: projectId, finalBillStatus: "approved", finalBillInvoiceId: null },
          data: { finalBillStatus: "pending_approval" },
        }).catch(() => null);
        return result.errorResponse;
      }
      await (prisma as any).projectStageEvent.create({
        data: { projectId, stage: "billed", action, actor: actor.name, notes: `Final bill approved and posted PKR ${frozen.toLocaleString()}` },
      }).catch(() => null);
      const updated = await prisma.project.findUnique({ where: { id: projectId } });
      return NextResponse.json({ invoice: result.invoice, project: updated, message: "Final bill approved and generated successfully" }, { status: 201 });
    }

    if (action === "create_delivery_order") {
      // Deprecated dispatch door (slice11 P0-4): material dispatch must
      // go through Material -> Issue DC so stock + signed DC are recorded.
      return NextResponse.json(
        { error: "Dispatch material through Material Requests -> Issue DC so stock movement and the signed DC are recorded. Delivery orders are read-only history.", code: "USE_MATERIAL_DC" },
        { status: 409 }
      );
    }

    // ==========================================
    // 11. CREATE PROJECT (explicit action; a missing action with a
    // create-shaped payload is the legacy UI create call — any other
    // unknown action is a 400, never a silent project create, M8)
    // ==========================================
    if (action !== undefined && action !== null && action !== "" && action !== "create_project") {
      return NextResponse.json({ error: `Unknown action '${action}'.` }, { status: 400 });
    }
    const inquiryOnly = !has("projects.manage") && has("projects.inquiry");
    if (!has("projects.manage") && !inquiryOnly) return permissionDenied(actor, "projects.manage' or 'projects.inquiry (sales)");
    const { name, customerId, billingMethod, startDate, endDate, status, projectNumber: customNumber } = payload;
    // Sales inquiry creates stage=inquiry only: no contract value / BOQ
    // shortcut past BOQ approval. Manage create keeps existing behaviour.
    const totalBudget = inquiryOnly ? 0 : payload.totalBudget;
    const contractValue = inquiryOnly ? 0 : payload.contractValue;
    const retentionPercent = inquiryOnly ? 0 : payload.retentionPercent;
    const retentionAmount = inquiryOnly ? 0 : payload.retentionAmount;
    const boqItems = inquiryOnly ? [] : (payload.boqItems || []);
    if (typeof name !== "string" || !name.trim() || typeof customerId !== "string" || !customerId.trim()) {
      return NextResponse.json({ error: "Project name and customer are required. Use action 'create_project' to create a project." }, { status: 400 });
    }
    if (inquiryOnly) {
      const missingInquiry = ["siteAddress", "scope", "contactName", "contactPhone"].filter((f) => !String(payload[f] || "").trim());
      if (missingInquiry.length) {
        return NextResponse.json({ error: `Inquiry needs site, scope and contact recorded (missing: ${missingInquiry.join(", ")}).`, code: "INQUIRY_INCOMPLETE", missing: missingInquiry }, { status: 400 });
      }
      const phone = String(payload.contactPhone).replace(/[\s-]/g, "");
      if (!/^(\+92|0)3\d{9}$/.test(phone) && !/^0\d{9,10}$/.test(phone)) return bad("contactPhone must be a valid Pakistan mobile (03XX-XXXXXXX) or landline number.");
      if (payload.surveyDate && !parsePktDate(payload.surveyDate)) return bad("surveyDate must be a valid date (YYYY-MM-DD, Pakistan time).");
      if (payload.surveyDate && parsePktDate(payload.surveyDate) && pktDateString(parsePktDate(payload.surveyDate)!) < pktDateString(pktTodayStart())) {
        return bad("Survey date cannot be in the past.");
      }
    }
    if (status !== undefined && status !== null && status !== "" && !["planning", "active", "on_hold"].includes(String(status))) {
      return bad(`New project status must be planning/active/on_hold (got '${status}'). Completed comes from the completion flow.`);
    }
    for (const [f, v] of [["totalBudget", totalBudget], ["contractValue", contractValue], ["retentionAmount", retentionAmount]] as const) {
      if (v !== undefined && v !== null && v !== "" && !isSaneAmount(v)) return bad(`${f} must be >= 0 within the single-amount ceiling.`);
    }
    // Explicit zero budget/contract on a manage create is an entry
    // error, not an inquiry (inquiryOnly already forced both to 0 and
    // its payload carries neither; a bare create omits them).
    if (!inquiryOnly && payload.totalBudget !== undefined && payload.totalBudget !== null && payload.totalBudget !== "" && !(Number(payload.totalBudget) > 0)) {
      return bad("Total budget must be greater than 0. Log an inquiry instead if the value is not known yet.");
    }
    if (!inquiryOnly && payload.contractValue !== undefined && payload.contractValue !== null && payload.contractValue !== "" && !(Number(payload.contractValue) > 0)) {
      return bad("Contract value must be greater than 0.");
    }
    if (retentionPercent !== undefined && retentionPercent !== null && retentionPercent !== "" && !isPct(retentionPercent)) {
      return bad("retentionPercent must be between 0 and 100.");
    }
    for (const d of [startDate, endDate]) if (d && !parsePktDate(d)) return bad("Project dates must be valid.");
    if (startDate && endDate && parsePktDate(endDate)! < parsePktDate(startDate)!) {
      return bad("Project end date cannot be before its start date.");
    }
    if (!Array.isArray(boqItems)) return bad("boqItems must be an array.");
    {
      const codes = boqItems.map((i: any) => String(i?.itemCode || "").trim()).filter(Boolean);
      if (new Set(codes).size !== codes.length) return bad("Duplicate BOQ item codes are not allowed. Item codes must be unique.");
      for (const item of boqItems) {
        if (!String(item?.description || "").trim()) {
          // A touched row (code / price / cost / qty) with no
          // description must not be silently dropped; a fully blank
          // UI row still is.
          const touched =
            String(item?.itemCode || "").trim() || Number(item?.unitRate) !== 0 ||
            Number(item?.costRate) !== 0 || Number(item?.marginPercent) !== 0 ||
            (item?.plannedQty !== undefined && Number(item.plannedQty) !== 1);
          if (touched) return bad("Every BOQ row needs a description — a coded/priced row with an empty description is not dropped silently.");
          continue;
        }
        if (!isSaneQty(item.plannedQty ?? 1) || !(Number(item.plannedQty ?? 1) > 0) || !isSaneAmount(item.unitRate ?? 0)) {
          return bad(`BOQ item '${item.description}' needs plannedQty > 0 and unitRate >= 0 within sane ceilings.`);
        }
        if (item.costRate !== undefined && item.costRate !== null && item.costRate !== "" && !isSaneAmount(item.costRate)) {
          return bad(`BOQ item '${item.description}' costRate must be >= 0 within sane ceilings.`);
        }
        const norm = normalizeBoqMargin(item);
        if ("error" in norm) return bad(`BOQ item '${item.description}': ${norm.error}`);
        item.__norm = norm;
        if (item.category && !BOQ_CATEGORIES.includes(String(item.category))) return bad(`Invalid BOQ category '${item.category}'.`);
      }
    }
    const custExists = await prisma.customer.findUnique({ where: { id: customerId }, select: { id: true } });
    if (!custExists) return NextResponse.json({ error: "Customer not found." }, { status: 404 });

    const boqTotal = round2(
      boqItems
        .filter((item: any) => item?.description?.trim())
        .reduce((acc: number, item: any) => acc + (Number(item.plannedQty) || 0) * (Number(item.unitRate) || 0), 0)
    );
    if (!Number.isFinite(boqTotal) || boqTotal > MAX_PROJECT_AMOUNT) return bad("BOQ total exceeds the single-amount ceiling.");
    const calculatedBudget = round2(Number(totalBudget) || boqTotal);
    const finalContractValue = round2(Number(contractValue) || calculatedBudget);
    if (retentionAmount !== undefined && retentionAmount !== null && retentionAmount !== "" && finalContractValue > 0 && Number(retentionAmount) > finalContractValue + 0.01) {
      return bad("Retention amount cannot exceed contract value.");
    }

    let projectNumber = inquiryOnly ? "" : typeof customNumber === "string" ? customNumber.trim() : "";
    if (projectNumber) {
      const clash = await prisma.project.findUnique({ where: { projectNumber }, select: { id: true } });
      if (clash) return NextResponse.json({ error: `Project number '${projectNumber}' already exists.` }, { status: 409 });
    } else {
      // Double-submit guard: an identical project created moments ago is
      // almost certainly the same submit, not a second project (M8).
      const recentTwin = await prisma.project.findFirst({
        where: {
          name: String(name).trim(),
          customerId,
          contractValue: finalContractValue,
          totalBudget: calculatedBudget,
          createdAt: { gte: new Date(Date.now() - 120_000) },
        },
        select: { projectNumber: true },
        orderBy: { createdAt: "desc" },
      });
      if (recentTwin) {
        return NextResponse.json(
          { error: `Project ${recentTwin.projectNumber} with the same name, customer and value was just created — this looks like a duplicate submit. Refresh to see it, or wait two minutes / use a custom project number for a genuinely separate project.` },
          { status: 409 }
        );
      }
      projectNumber = await generateProjectCode();
    }

    try {
      const project = await prisma.project.create({
        data: {
          projectNumber,
          name: String(name).trim(),
          customerId,
          status: inquiryOnly ? "planning" : status || "planning",
          totalBudget: calculatedBudget,
          contractValue: finalContractValue,
          ...retentionWrite(finalContractValue, {
            ...(retentionPercent !== undefined && retentionPercent !== null && retentionPercent !== "" ? { retentionPercent } : {}),
            ...(retentionAmount !== undefined && retentionAmount !== null && retentionAmount !== "" ? { retentionAmount } : {}),
          }),
          billingMethod: billingMethod || "milestone",
          // Direct-contract create (fix D, QA 01): a manage create carrying
          // a budget/contract or BOQ lines is not a fresh inquiry — the
          // inquiry already happened offline. Landing it at stage
          // "inquiry" trapped it behind the stage-1 gate. Explicit
          // stage:"inquiry" still honoured; bare creates stay inquiry.
          stage: inquiryOnly
            ? "inquiry"
            : payload.stage && ["inquiry", "boq"].includes(String(payload.stage))
              ? String(payload.stage)
              : calculatedBudget > 0 || finalContractValue > 0 || boqItems.some((i: any) => i?.description?.trim())
                ? "boq"
                : "inquiry",
          siteAddress: payload.siteAddress ? String(payload.siteAddress) : null,
          scope: payload.scope ? String(payload.scope) : null,
          contactName: payload.contactName ? String(payload.contactName) : null,
          contactPhone: payload.contactPhone ? String(payload.contactPhone) : null,
          surveyDate: payload.surveyDate ? parsePktDate(payload.surveyDate) : null,
          surveyNotes: payload.surveyNotes ? String(payload.surveyNotes) : null,
          startDate: inquiryOnly ? null : startDate ? parsePktDate(startDate) : null,
          endDate: inquiryOnly ? null : endDate ? parsePktDate(endDate) : null,
          boqItems: {
            create: boqItems
              .filter((item: any) => item.description?.trim())
              .map((item: any, idx: number) => ({
                itemCode: item.itemCode?.trim() || `BOQ-${String(idx + 1).padStart(2, "0")}`,
                description: item.description.trim(),
                unit: item.unit?.trim() || "unit",
                plannedQty: Number(item.plannedQty) || 1,
                unitRate: item.__norm ? item.__norm.unitRate : Number(item.unitRate) || 0,
                // Keep cost/margin (fix D, QA 03 D3): dropping them made
                // pre-contract quotedCost == quotedSale (margin 0).
                costRate: item.__norm ? item.__norm.costRate : Number(item.costRate) || 0,
                marginPercent: item.__norm ? item.__norm.marginPercent : Number(item.marginPercent) || 0,
                category: item.category || "material",
              })),
          },
        } as any,
        include: {
          customer: true,
          boqItems: { include: { tasks: true } },
          tasks: { include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } } },
          changeOrders: true,
          milestones: true,
        },
      });
      try {
        await (prisma as any).projectStageEvent.create({
          data: {
            projectId: project.id,
            stage: project.stage,
            action: "create_project",
            actor: actor.name,
            notes: `Inquiry logged by ${actor.name}${project.surveyDate ? ` — survey booked ${pktDateString(project.surveyDate)}` : ""}`,
          },
        });
      } catch { /* stage event is audit trail, never blocks creation */ }
      return NextResponse.json(project, { status: 201 });
    } catch (e: any) {
      if (e?.code === "P2002") {
        return NextResponse.json({ error: `Project number '${projectNumber}' already exists.` }, { status: 409 });
      }
      throw e;
    }
  } catch (err: any) {
    console.error("Error in POST /api/projects:", err);
    // Prisma race codes map to clean statuses, never a leaked 500
    // (pass4-01 delete-vs-update P2025, pass4-08 M-8).
    if (err?.code === "P2025") return NextResponse.json({ error: "Record not found (it may have just been deleted). Refresh and retry." }, { status: 404 });
    if (err?.code === "P2002") return NextResponse.json({ error: "That record already exists — refresh and retry." }, { status: 409 });
    if (err?.code === "P2003") return NextResponse.json({ error: "A linked record no longer exists — refresh and retry." }, { status: 409 });
    return NextResponse.json({ error: "Project action failed. Please retry." }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return resolved.error;
  const actor = resolved.actor;
  if (!actor.role || actor.role === "anonymous") {
    return NextResponse.json(
      {
        error:
          "Forbidden: missing actor role. Send x-actor-role (and optionally x-actor-name / x-user-id) or a mobile Bearer token.",
        code: "PERMISSION_DENIED",
      },
      { status: 403 }
    );
  }
  const has = (key: string) => actorHasPermission(actor, key);
  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    const entity = searchParams.get("entity") || "project";

    if (!id) {
      return NextResponse.json({ error: "ID parameter is required." }, { status: 400 });
    }

    if (entity === "boq_item") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const item = await prisma.bOQItem.findUnique({
        where: { id },
        select: { projectId: true, version: true, changeOrderRef: true, project: { select: { boqStatus: true } } },
      });
      if (!item) {
        return NextResponse.json({ error: "BOQ item not found." }, { status: 404 });
      }
      if (!(await actorOwnsProject(actor, (item as any).projectId))) return ownOnlyDenied();
      if (boqFrozen(item.project.boqStatus)) {
        return NextResponse.json({ error: boqFrozenMsg(item.project.boqStatus) }, { status: 400 });
      }
      if (!isPendingCoItem(item)) {
        const waitingFreeze = await revisionWaitingFreeze((item as any).projectId);
        if (waitingFreeze) return waitingFreeze;
      }
      await prisma.projectTask.updateMany({
        where: { boqItemId: id },
        data: { boqItemId: null },
      });
      await prisma.bOQItem.delete({ where: { id } });
      return NextResponse.json({ success: true, deletedId: id });
    }

    if (entity === "task") {
      const task = await prisma.projectTask.findUnique({
        where: { id },
        select: { project: { select: TASK_PROJECT_SELECT } },
      });
      if (!task) {
        return NextResponse.json({ error: "Task not found." }, { status: 404 });
      }
      if (!(await canWriteProjectTasks(actor, task.project))) {
        return permissionDenied(actor, "projects.tasks' on a project you are a member of (or be the project manager");
      }
      await prisma.projectTask.delete({ where: { id } });
      return NextResponse.json({ success: true, deletedId: id });
    }

    if (entity === "document") {
      if (actor.role === "auditor") {
        return NextResponse.json({ error: "Auditor is read-only — documents cannot be deleted.", code: "AUDITOR_READ_ONLY" }, { status: 403 });
      }
      // Correction path for a mistaken upload (QA D8). Approved /
      // signed / client-approved records are gate evidence and stay;
      // withdraw covers pending drawings that must remain in history.
      const doc: any = await prisma.projectDocument.findUnique({
        where: { id },
        include: { project: { select: { managerId: true, assistantManagerId: true, stage: true } } },
      });
      if (!doc) {
        return NextResponse.json({ error: "Document not found." }, { status: 404 });
      }
      if (doc.kind === "budget_team" && doc.subtype === "team_allocation") {
        return bad("Team allocation records are decided in the Team & PM tab and cannot be deleted here.");
      }
      const empId = await resolveActorEmployeeId(actor);
      const isSeat = !!empId && [doc.project.managerId, doc.project.assistantManagerId].includes(empId);
      // Outsider delete-by-ID gate (fix2-A E1): manage/documents_approve
      // alone does not delete another project's pending document.
      // Own/member/view-all, PM/AM seat, or the uploader may.
      const ownOrMember = await actorOwnsProject(actor, doc.projectId);
      if (!ownOrMember && !isSeat && doc.uploadedBy !== actor.name) {
        return ownOnlyDenied();
      }
      if (!has("projects.manage") && !has("projects.documents_approve") && !isSeat && doc.uploadedBy !== actor.name && !ownOrMember) {
        return permissionDenied(actor, "projects.documents_approve' (or be PM/AM or the uploader");
      }
      if (doc.status === "approved" || doc.signedAt || doc.signedByName || doc.clientApprovedBy || doc.clientApprovedAt) {
        return bad("An approved/signed/client-approved document is gate evidence and cannot be deleted. Upload a corrected revision instead.");
      }
      await prisma.projectDocument.delete({ where: { id } });
      await logProjectEvent(doc.projectId, String(doc.project.stage || "drawings"), "delete_document", actor,
        `Document deleted: ${doc.kind} ${doc.title} (was ${doc.status})`);
      return NextResponse.json({ success: true, deletedId: id });
    }

    if (entity === "milestone") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const ms = await prisma.projectMilestone.findUnique({ where: { id }, select: { status: true, invoiceNumber: true, projectId: true } });
      if (!ms) return NextResponse.json({ error: "Milestone not found." }, { status: 404 });
      if (!(await actorOwnsProject(actor, ms.projectId))) return ownOnlyDenied();
      if (ms.status === "billed" || ms.status === "paid" || ms.invoiceNumber) return bad("A billed milestone cannot be deleted.");
      await prisma.projectMilestone.delete({ where: { id } });
      return NextResponse.json({ success: true, deletedId: id });
    }

    if (entity === "change_order") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const co = await prisma.bOQChangeOrder.findUnique({ where: { id } });
      if (!co) return NextResponse.json({ error: "Change order not found." }, { status: 404 });
      if (!(await actorOwnsProject(actor, co.projectId))) return ownOnlyDenied();
      if (co.status === "approved") return bad("An approved change order cannot be deleted — contract value and BOQ lines already include it. Raise a reversing change order.");
      await prisma.$transaction(async (tx: any) => {
        await tx.bOQItem.deleteMany({ where: { projectId: co.projectId, changeOrderRef: co.changeNumber, version: 0 } });
        await tx.bOQChangeOrder.delete({ where: { id } });
      });
      return NextResponse.json({ success: true, deletedId: id });
    }

    // Default: delete project
    if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
    if (!(await actorOwnsProject(actor, id))) return ownOnlyDenied();
    const guardErr = await projectDeleteGuard(id);
    if (guardErr) return guardErr;
    const claimed = await prisma.project.deleteMany({ where: { id } });
    if (claimed.count !== 1) return NextResponse.json({ error: "Project not found (already deleted)." }, { status: 404 });
    return NextResponse.json({ success: true, deletedId: id });
  } catch (err: any) {
    console.error("Error in DELETE /api/projects:", err);
    if (err?.code === "P2025") return NextResponse.json({ error: "Record not found (already deleted)." }, { status: 404 });
    return NextResponse.json({ error: "Delete failed. Please retry." }, { status: 500 });
  }
}

class BillingConflict extends Error {}
