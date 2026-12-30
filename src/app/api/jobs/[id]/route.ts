export const dynamic = "force-dynamic";
import { TaxSettingsService } from "@/lib/tax/TaxSettingsService";
import { NextRequest, NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/apiError";
import { prisma } from "@/lib/prisma";
import { JobsService } from "@/lib/services/JobsService";
import { actorHasPermission, requireJobsPermission, resolveJobsActor } from "@/lib/auth/erpActor";
import {
  canSeeCustomerContact,
  canSeeJobFinancials,
  canSeeJobProofPhotos,
  canSeeTechnicianPhone,
  stripCustomerContact,
  stripCustomerIdentity,
  stripEmployeeSecrets,
} from "@/lib/auth/exposure";
import { withClientIdempotency, peekBodyAction } from "@/lib/idempotency";
import { contentLengthTooLarge, MAX_JOB_JSON_BYTES, readJsonBodyLimited } from "@/lib/requestBody";
import { jobLineError } from "@/lib/jobInputValidation";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const params = await context.params;
    const gate = await requireJobsPermission(req, "jobs.view_directory");
    if (gate.error) return gate.error;
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    // Technicians may only open jobs they are currently assigned to.
    // A Removed assignment grants nothing (deep audit 2026-12-16,
    // jobs code-only observation: "are (or were) assigned" let a
    // removed technician keep opening the job and its photos).
    if ((gate.actor.role || "").toLowerCase() === "technician") {
      const owned = await prisma.job.findFirst({
        where: {
          id: params.id,
          OR: [
            { assignedTechnicianId: gate.actor.id },
            {
              assignments: {
                some: { technicianId: gate.actor.id, status: { not: "Removed" } },
              },
            },
          ],
        },
        select: { id: true },
      });
      if (!owned) {
        return NextResponse.json(
          { error: "Forbidden: you are not assigned to this job.", code: "PERMISSION_DENIED" },
          { status: 403 }
        );
      }
    }
    const job = await prisma.job.findUnique({
      where: { id: params.id },
      include: {
        customer: true,
        careOfParty: true,
        assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true } },
        parentJob: { select: { id: true, jobNumber: true, status: true } },
        childJobs: { select: { id: true, jobNumber: true, status: true, assignedTechnicianId: true } },
        assignments: {
          where: { status: { not: "Removed" } },
          include: { technician: { select: { id: true, name: true, phone: true } } },
        },
        items: true,
        statusHistory: {
          orderBy: { changedAt: "desc" },
        },
        inventoryRequests: {
          orderBy: { createdAt: "desc" },
        },
        stockReturns: {
          orderBy: { createdAt: "desc" },
        },
        expenseClaims: {
          orderBy: { createdAt: "desc" },
        },
        hisaabSettlements: {
          orderBy: { settledAt: "desc" },
        },
        feedbackCalls: {
          orderBy: { calledAt: "desc" },
        },
        discountRequests: {
          orderBy: { createdAt: "desc" },
        },
        rateChangeRequests: {
          orderBy: { createdAt: "desc" },
        },
      },
    });

    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    // Accountant completed-only by ID too (pass4 D-8): list/search/export
    // were scoped, but detail returned a Created job with rates, customer
    // phone and claims.
    if (
      (gate.actor.role || "").toLowerCase() === "accountant" &&
      !["CompletedPendingVerification", "Finalized", "Verified"].includes(job.status)
    ) {
      return NextResponse.json(
        { error: "Forbidden: accountant access covers completed jobs only.", code: "PERMISSION_DENIED" },
        { status: 403 }
      );
    }

    if (resolved.viaMobileToken && gate.actor.role === "technician") {
      const assignedToCaller =
        job.assignedTechnicianId === gate.actor.id ||
        job.assignments.some((assignment) => assignment.technicianId === gate.actor.id);
      if (!assignedToCaller) {
        return NextResponse.json({ error: "Job not found" }, { status: 404 });
      }
    }

    // Invoice + customer history are independent reads — one parallel
    // batch instead of two sequential round-trips (scaling fix 2026-12-14).
    const showHistory =
      Boolean(job.customerId) &&
      !(resolved.viaMobileToken && gate.actor.role === "technician");
    const [invoice, customerJobHistory] = await Promise.all([
      prisma.invoice.findFirst({
        where: { jobId: params.id },
        orderBy: { createdAt: "desc" },
      }),
      showHistory
        ? prisma.job.findMany({
            where: {
              customerId: job.customerId,
              id: { not: params.id },
              ...((gate.actor.role || "").toLowerCase() === "accountant"
                ? { status: { in: ["CompletedPendingVerification", "Finalized", "Verified"] } }
                : {}),
            },
            orderBy: { createdAt: "desc" },
            take: 8,
            select: {
              id: true,
              jobNumber: true,
              status: true,
              jobType: true,
              remarks: true,
              createdAt: true,
              finalizedAt: true,
              assignedTechnician: { select: { id: true, name: true, phone: true } },
              items: {
                select: {
                  id: true,
                  description: true,
                  quantityPlanned: true,
                  quantityActual: true,
                  unitRate: true,
                },
              },
            },
          })
        : Promise.resolve([] as any[]),
    ]);

    // Server-side billing summary (same math as finalize) so ERP + app show one amount due.
    const totals = JobsService.computeJobTotals(job);
    const taxRes = job.isFoc ? null : await TaxSettingsService.forJob(job as any, totals.gross, totals.discount);
    const amountDue = taxRes ? taxRes.total : totals.net;
    const technicianCollects = JobsService.technicianCollectsPayment(job);
    const receivable = invoice ? await JobsService.getJobReceivableStatus(job.id) : null;
    const billingSummary = {
      gross: totals.gross,
      discount: totals.discount,
      net: totals.net,
      customerPays: job.isFoc ? 0 : amountDue,
      // Sales tax (Settings > Taxes); apps recompute with edited lines using these rules.
      tax: taxRes ? TaxSettingsService.describe(taxRes) : null,
      totalWithTax: job.isFoc ? 0 : amountDue,
      isFoc: job.isFoc,
      referringCompany: job.careOfParty?.companyName ?? null,
      focAmountReceived: job.focAmountReceived,
      focPaymentStatus: job.isFoc ? (job.focAmountReceived > 0 ? "received" : "awaiting_company_payment") : null,
      paymentCollectionMode: job.paymentCollectionMode,
      technicianCollects,
      technicianExpectedCollection: technicianCollects ? amountDue : 0,
      pendingDiscountRequests: job.discountRequests.filter((r) => r.status === "pending").length,
      receivable,
    };

    // Module 10 (2026-12-24): stock-clearance block state, collected-payment
    // total (FOC pre-disable) and misplaced reports/unpaid — the accountant
    // detail page renders the hisaab block banner, disabled Receive Cash /
    // FOC controls and the collect-misplaced-payment door from these.
    const [stockClearance, collectedPayment, misplacedReports] = await Promise.all([
      JobsService.getJobStockClearance(job.id),
      JobsService.getJobCollectedPayment(job.id),
      JobsService.getMisplacedReports(job.id),
    ]);

    // Feedback finalize gate state (FIX-ALL #3): both the ERP job page and
    // the app present this block — satisfied via a decisive feedback call
    // or a manager override (with its reason), otherwise finalize is shut.
    const feedbackGate = await JobsService.feedbackGateState(job);

    // QA 2026-12-14 (P1 sibling sweep): job detail shipped the invoice,
    // discount/FOC amounts, rate-change requests, the customer's contact
    // details and the FULL assigned-technician Employee row (salary,
    // CNIC, bank, face embedding, mobile password hash, live lat/lng)
    // to any view_directory role. Strip by permission; an assigned
    // technician keeps customer contact + collection amounts for their
    // own job (ownership already enforced above).
    const isTechnician = (gate.actor.role || "").toLowerCase() === "technician";
    const seeContact = isTechnician || canSeeCustomerContact(gate.actor);
    const seePhone = isTechnician || canSeeTechnicianPhone(gate.actor);
    const seeMoney = isTechnician || canSeeJobFinancials(gate.actor);
    // Proof photos + customer CNIC/NTN/credit (J-06): detail shipped
    // completionPhotos and the full customer row to any
    // view_directory role. Photos need a verify/financials/finalize/
    // feedback right (or be the assigned technician); identity fields
    // need view_financials.
    const seePhotos = isTechnician || canSeeJobProofPhotos(gate.actor);
    const safeAssignedTechnician = job.assignedTechnician
      ? {
          ...stripEmployeeSecrets(job.assignedTechnician),
          phone: seePhone ? job.assignedTechnician.phone : "",
        }
      : job.assignedTechnician;
    return NextResponse.json({
      ...job,
      ...(seeMoney ? {} : { discountAmount: null, focAmountReceived: null }),
      ...(seePhotos ? {} : { completionPhotos: null }),
      customer: !seeContact
        ? stripCustomerContact(job.customer)
        : seeMoney
          ? job.customer
          : stripCustomerIdentity(job.customer),
      careOfParty:
        seeContact || !job.careOfParty ? job.careOfParty : { ...job.careOfParty, phone: null },
      assignedTechnician: safeAssignedTechnician,
      assignments: (job.assignments || []).map((a: any) => ({
        ...a,
        technician: a.technician
          ? { ...a.technician, phone: seePhone ? a.technician.phone : "" }
          : a.technician,
      })),
      items: seeMoney ? job.items : (job.items || []).map((it: any) => ({ ...it, unitRate: null })),
      expenseClaims: seeMoney ? job.expenseClaims : [],
      discountRequests: seeMoney ? job.discountRequests : [],
      rateChangeRequests: seeMoney ? job.rateChangeRequests : [],
      hisaabSettlements: seeMoney ? job.hisaabSettlements : [],
      invoice: seeMoney ? invoice : null,
      customerJobHistory: seeMoney
        ? customerJobHistory
        : customerJobHistory.map((h: any) => ({
            ...h,
            items: (h.items || []).map((it: any) => ({ ...it, unitRate: null })),
            assignedTechnician: h.assignedTechnician
              ? { ...h.assignedTechnician, phone: seePhone ? h.assignedTechnician.phone : "" }
              : h.assignedTechnician,
          })),
      billingSummary: seeMoney
        ? billingSummary
        : {
            ...billingSummary,
            gross: null,
            discount: null,
            net: null,
            customerPays: null,
            tax: null,
            totalWithTax: null,
            focAmountReceived: null,
            technicianExpectedCollection: null,
            receivable: null,
          },
      feedbackGate,
      stockClearance: seeMoney ? stockClearance : null,
      collectedPayment: seeMoney ? collectedPayment : null,
      misplacedReports: seeMoney ? misplacedReports : null,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

/**
 * Every PATCH action is gated server-side with a jobs.* permission (see DEFAULT_ROLE_PERMISSIONS).
 * Actor = verified mobile Bearer token (DB role) or ERP demo headers (x-actor-role ...).
 */
/** Assign actions accept jobs.reassign_tech OR dispatch.assign_job
 * (button sweep D-1: the dispatch permission existed but the API only
 * honoured reassign_tech, so an assign_job-only grant was dead). */
const ASSIGN_ACTIONS = new Set(["assign", "assign_technicians", "assign_multiple", "reassign"]);
function permissionForAction(action: string): string | string[] | undefined {
  if (action === "record_foc_payment") return ["jobs.approve_foc", "accounts.general_ledger"];
  if (ASSIGN_ACTIONS.has(action)) return ["jobs.reassign_tech", "dispatch.assign_job"];
  return ACTION_PERMISSION[action];
}

const ACTION_PERMISSION: Record<string, string> = {
  assign: "jobs.reassign_tech",
  assign_technicians: "jobs.reassign_tech",
  assign_multiple: "jobs.reassign_tech",
  reassign: "jobs.reassign_tech",
  accept: "jobs.accept",
  start: "jobs.start",
  resume: "jobs.start",
  pause: "jobs.pause",
  complete: "jobs.complete",
  update_item_usage: "jobs.complete",
  save_inventory_usage: "jobs.complete",
  update_inventory_usage: "jobs.complete",
  request_item_discount: "jobs.request_discount",
  request_discount: "jobs.request_discount",
  approve_discount_request: "jobs.approve_discount",
  reject_discount_request: "jobs.approve_discount",
  request_rate_change: "jobs.request_rate_change",
  approve_rate_request: "jobs.approve_rate_change",
  reject_rate_request: "jobs.approve_rate_change",
  override_feedback_gate: "jobs.feedback_override",
  approve_late_claim: "jobs.approve_late_claim",
  void_expense_claim: "jobs.void_expense_claim",
  set_billing: "jobs.edit_job",
  // also allowed with accounts.post_entries (checked in the handler) — recording
  // an FOC payment posts to the GL, so read-only ledger access is not enough
  record_foc_payment: "jobs.approve_foc",
  give_item_discount: "jobs.discount",
  reject_item_discount: "jobs.discount",
  discount: "jobs.discount",
  finalize: "jobs.finalize",
  sync_and_lock: "jobs.finalize",
  verify: "jobs.verify",
  send_back: "jobs.verify",
  send_back_verification: "jobs.verify",
  disapprove_verification: "jobs.verify",
  reject_verification: "jobs.verify",
  clear_expense: "jobs.collect_payment",
  clear_job_expenses: "jobs.collect_payment",
  record_technician_cash_handover: "jobs.collect_payment",
  receive_technician_cash: "jobs.collect_payment",
  issue_inventory: "jobs.issue_stock",
  add_service: "jobs.add_service",
  remove_service: "jobs.remove_service",
  record_stock_return: "jobs.stock_return",
  record_misplaced_item: "jobs.misplaced_item",
  record_misplaced_payment: "jobs.misplaced_item",
  generate_custom_invoice: "jobs.generate_invoice",
  cancel_job: "jobs.cancel_job",
  cancel: "jobs.cancel_job",
};

/** Field actions a technician may only perform on jobs they are assigned to. */
const TECH_OWNED_ACTIONS = new Set([
  "accept",
  "start",
  "resume",
  "pause",
  "complete",
  "update_item_usage",
  "save_inventory_usage",
  "update_inventory_usage",
  "request_item_discount",
  "request_discount",
  "request_rate_change",
  "add_service",
  "record_misplaced_item",
]);

// Client-supplied idempotency (FIX-ALL #7): the money/stock actions of
// this route honour an Idempotency-Key header — a replay returns the
// original result instead of paying / issuing twice. Extended by the
// 2026-12-08 app audit (E1) to every technician field action: the app
// sends a stable key per submit (and re-sends the stored key when its
// offline queue drains), so a retried complete / usage save / service
// add / discount or rate request can never apply twice.
const IDEMPOTENT_JOB_ACTIONS = new Set([
  ...TECH_OWNED_ACTIONS,
  "record_misplaced_payment",
  "clear_expense",
  "clear_job_expenses",
  "record_technician_cash_handover",
  "receive_technician_cash",
  "issue_inventory",
]);

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const tooLarge = contentLengthTooLarge(req, MAX_JOB_JSON_BYTES);
  if (tooLarge) return tooLarge;
  const action = await peekBodyAction(req);
  if (action && IDEMPOTENT_JOB_ACTIONS.has(action)) {
    const { id } = await context.params;
    // Authenticate + authorize BEFORE any replay and bind the key to
    // this actor (deep audit 2026-12-16, jobs J-05): the wrapper used
    // to pass actorId=null and replay before the handler's permission
    // and ownership checks, so any authenticated caller who learned a
    // key received another actor's stored response. patchJob re-runs
    // the same gate before executing.
    const permission = permissionForAction(action);
    if (permission) {
      const gate = await requireJobsPermission(req, permission);
      if (gate.error) return gate.error;
      return withClientIdempotency(req, `PATCH /api/jobs/${id}:${action}`, gate.actor.id || null, () =>
        patchJob(req, context)
      );
    }
  }
  return patchJob(req, context);
}

async function patchJob(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const params = await context.params;
    const parsed = await readJsonBodyLimited(req);
    if (parsed.error) return parsed.error;
    const body = parsed.body;
    const { action, ...payload } = body;

    const permission = ACTION_PERMISSION[action];
    if (!permission) {
      return NextResponse.json(
        { error: `Unknown action: '${action}'` },
        { status: 400 }
      );
    }
    const gate = await requireJobsPermission(req, permissionForAction(action) || permission);
    if (gate.error) return gate.error;

    // History/audit actor is ALWAYS the authenticated gate actor
    // (deep audit 2026-12-16, jobs J-07): body.actor let any caller
    // forge status-history attribution ("SPOOFED-MANAGER"). The field
    // is ignored now; legacy clients sending it are unaffected.
    const actor: string = gate.actor.name || "User";

    // Mobile technician sessions: identity comes from the verified token, and field actions
    // are restricted to jobs the technician is actually assigned to.
    if (gate.actor.role === "technician") {
      payload.technicianId = gate.actor.id;
      if (payload.completionDetails && typeof payload.completionDetails === "object") {
        payload.completionDetails.technicianEmployeeId = gate.actor.id;
      }
      if (TECH_OWNED_ACTIONS.has(action)) {
        const owned = await prisma.job.findFirst({
          where: {
            id: params.id,
            OR: [
              { assignedTechnicianId: gate.actor.id },
              { assignments: { some: { technicianId: gate.actor.id, status: { not: "Removed" } } } },
            ],
          },
          select: { id: true },
        });
        if (!owned) {
          return NextResponse.json(
            { error: "Forbidden: you are not assigned to this job.", code: "PERMISSION_DENIED" },
            { status: 403 }
          );
        }
      }
    }

    let result;

    switch (action) {
      case "assign":
        result = await JobsService.assignTechnician(
          params.id,
          payload.technicianId,
          actor
        );
        break;

      case "assign_technicians":
      case "assign_multiple": {
        const ids = payload.technicianIds || payload.technicians || [];
        result = await JobsService.assignTechnicians(
          params.id,
          ids,
          actor,
          payload.primaryTechnicianId || payload.primaryId
        );
        break;
      }

      case "reassign": {
        result = await JobsService.reassignTechnician(
          params.id,
          payload.technicianId || payload.newTechnicianId,
          actor,
          {
            copyItems: payload.copyItems !== false,
            notes: payload.notes || payload.reason,
            assistantTechnicianIds: payload.assistantTechnicianIds || payload.assistantIds,
          }
        );
        break;
      }

      case "accept":
        result = await JobsService.acceptJob(
          params.id,
          payload.technicianId || actor
        );
        break;

      case "start":
      case "resume":
        result = await JobsService.startJob(
          params.id,
          actor,
          payload.lat,
          payload.lng
        );
        break;

      case "pause":
        result = await JobsService.pauseJob(params.id, actor, payload.note);
        break;

      case "complete":
        result = await JobsService.completeJob(
          params.id,
          actor,
          // Accept the items under any of the keys clients have used; the
          // service also falls back to usage already saved on each line.
          payload.actualItems || payload.items || payload.actual_items || [],
          {
            ...(payload.completionDetails || {}),
            technicianEmployeeId:
              payload.completionDetails?.technicianEmployeeId ||
              payload.technicianId ||
              payload.completionDetails?.technicianId,
          }
        );
        break;

      case "update_item_usage":
        if (payload.quantityActual === null || payload.quantityActual === undefined || payload.quantityActual === "" || typeof payload.quantityActual === "boolean") {
          return NextResponse.json({ error: "quantityActual is required." }, { status: 400 });
        }
        result = await JobsService.updateItemUsage(
          params.id,
          payload.itemId,
          Number(payload.quantityActual),
          actor
        );
        break;

      case "save_inventory_usage":
      case "update_inventory_usage": {
        const itemsList = Array.isArray(payload.items) ? payload.items : [payload];
        result = await JobsService.saveInventoryUsage(
          params.id,
          itemsList,
          actor
        );
        break;
      }

      case "request_item_discount":
        result = await JobsService.requestItemDiscount(
          params.id,
          payload.itemId || payload.jobItemId,
          // Field-name tolerance: clients have sent the requested amount as
          // discountRequested, discountAmount, amount or discountValue — a
          // strict single-key read turned the others into NaN and the
          // request silently failed to save (client defect 2026-12-01).
          Number(
            payload.discountRequested ?? payload.discountAmount ?? payload.amount ?? payload.discountValue ?? payload.value
          ),
          payload.reason || "Technician on-site request",
          actor
        );
        break;

      case "request_discount": {
        // Same field-name tolerance for the whole-job request: infer the type
        // from whichever value the client sent (amount-style fields default
        // to a fixed PKR amount, percent-style fields to a percentage).
        const percentValue = payload.discountPercent ?? payload.percent ?? payload.percentage;
        const amountValue =
          payload.discountAmount ?? payload.amount ?? payload.discountValue ?? payload.value;
        const discountType =
          payload.discountType ||
          payload.type ||
          (payload.discountValue !== undefined || payload.value !== undefined
            ? undefined
            : percentValue !== undefined
              ? "percent"
              : "amount");
        result = await JobsService.requestJobDiscount(
          params.id,
          {
            discountType,
            discountValue: Number(payload.discountValue ?? payload.value ?? percentValue ?? amountValue),
            reason: payload.reason,
            itemId: payload.itemId || payload.jobItemId || null,
            technicianId: gate.actor.role === "technician" ? gate.actor.id : payload.technicianId || null,
          },
          gate.actor.name || actor
        );
        break;
      }

      case "approve_discount_request":
      case "reject_discount_request":
        if (!payload.requestId) {
          return NextResponse.json({ error: "requestId required" }, { status: 400 });
        }
        result = await JobsService.decideDiscountRequest(
          params.id,
          payload.requestId,
          action === "approve_discount_request" ? "approve" : "reject",
          gate.actor.name || actor,
          {
            note: payload.note || payload.reason,
            overrideAmount:
              payload.approvedAmount !== undefined && payload.approvedAmount !== null && payload.approvedAmount !== ""
                ? Number(payload.approvedAmount)
                : null,
          }
        );
        break;

      case "request_rate_change": {
        if (!payload.jobItemId && !payload.itemId) {
          return NextResponse.json({ error: "jobItemId required" }, { status: 400 });
        }
        result = await JobsService.requestRateChange(
          params.id,
          payload.jobItemId || payload.itemId,
          Number(payload.proposedRate),
          payload.note || payload.reason || "",
          {
            id: gate.actor.role === "technician" ? gate.actor.id : payload.technicianId || null,
            name: gate.actor.name || actor,
          }
        );
        break;
      }

      case "approve_rate_request":
      case "reject_rate_request":
        if (!payload.requestId) {
          return NextResponse.json({ error: "requestId required" }, { status: 400 });
        }
        result = await JobsService.decideRateChangeRequest(
          params.id,
          payload.requestId,
          action === "approve_rate_request" ? "approve" : "reject",
          gate.actor.name || actor,
          { note: payload.note || payload.reason }
        );
        break;

      case "override_feedback_gate":
        result = await JobsService.overrideFeedbackGate(
          params.id,
          gate.actor.name || actor,
          payload.reason || ""
        );
        break;

      case "approve_late_claim": {
        if (!payload.claimId) {
          return NextResponse.json({ error: "claimId required" }, { status: 400 });
        }
        const claimForJob = await prisma.jobExpenseClaim.findUnique({
          where: { id: payload.claimId },
          select: { jobId: true },
        });
        if (!claimForJob || claimForJob.jobId !== params.id) {
          return NextResponse.json({ error: "Claim not found for this job" }, { status: 404 });
        }
        result = await JobsService.approveLateExpenseClaim(payload.claimId, gate.actor.name || actor);
        break;
      }

      case "void_expense_claim": {
        if (!payload.claimId) {
          return NextResponse.json({ error: "claimId required" }, { status: 400 });
        }
        const claimForJob = await prisma.jobExpenseClaim.findUnique({
          where: { id: payload.claimId },
          select: { jobId: true },
        });
        if (!claimForJob || claimForJob.jobId !== params.id) {
          return NextResponse.json({ error: "Claim not found for this job" }, { status: 404 });
        }
        result = await JobsService.voidExpenseClaim(
          payload.claimId,
          gate.actor.name || actor,
          payload.reason || payload.note
        );
        break;
      }

      case "set_billing": {
        const current = await prisma.job.findUnique({
          where: { id: params.id },
          select: { isFoc: true, focApprovedBy: true },
        });
        if (!current) return NextResponse.json({ error: "Job not found" }, { status: 404 });
        const nextIsFoc = payload.isFoc === undefined ? current.isFoc : Boolean(payload.isFoc);
        const focChanged = nextIsFoc !== current.isFoc;
        const approvingPendingFoc = Boolean(current.isFoc && nextIsFoc && !current.focApprovedBy);
        if ((focChanged || approvingPendingFoc) && !actorHasPermission(gate.actor, "jobs.approve_foc")) {
          return NextResponse.json(
            { error: "Forbidden: marking/unmarking FOC requires jobs.approve_foc.", code: "PERMISSION_DENIED" },
            { status: 403 }
          );
        }
        result = await JobsService.setBillingOptions(
          params.id,
          {
            isFoc: payload.isFoc === undefined ? undefined : Boolean(payload.isFoc),
            focReason: payload.focReason,
            careOfPartyId: payload.careOfPartyId,
            paymentCollectionMode: payload.paymentCollectionMode,
          },
          gate.actor.name || actor
        );
        break;
      }

      case "record_foc_payment":
        result = await JobsService.recordFocPayment(
          params.id,
          {
            amount: Number(payload.amount),
            receivingAccountCode: payload.receivingAccountCode || null,
            receivedDate: payload.receivedDate || null,
            reference: payload.reference || null,
            notes: payload.notes || null,
            paymentMethod: payload.paymentMethod || null,
          },
          gate.actor.name || actor
        );
        break;

      case "give_item_discount":
        result = await JobsService.giveItemDiscount(
          params.id,
          payload.itemId || payload.jobItemId,
          Number(payload.discountAmount ?? payload.amount ?? payload.discountValue ?? payload.value),
          actor
        );
        break;

      case "reject_item_discount":
        result = await JobsService.rejectItemDiscount(
          params.id,
          payload.itemId,
          actor,
          payload.reason
        );
        break;

      case "discount":
        result = await JobsService.applyDiscount(
          params.id,
          Number(payload.discountAmount ?? payload.amount ?? payload.discountValue ?? payload.value),
          payload.reason || "Customer requested discount",
          actor
        );
        break;

      case "finalize":
      case "sync_and_lock":
        result = await JobsService.finalizeJob(params.id, actor);
        break;

      case "verify": {
        const actorName = gate.actor.name || actor;
        result = await JobsService.verifyJob(params.id, actorName, payload.checklist);
        break;
      }

      case "send_back":
      case "send_back_verification":
      case "disapprove_verification":
      case "reject_verification": {
        const actorName = gate.actor.name || actor;
        result = await JobsService.sendBackFromVerification(
          params.id,
          actorName,
          payload.note || payload.reason || "",
          payload.targetStatus
        );
        break;
      }

      case "clear_expense":
      case "clear_job_expenses":
        if (payload.claimId) {
          result = await JobsService.clearExpense(
            params.id,
            payload.claimId,
            actor,
            payload.disbursingAccountCode,
            payload.amountToPay !== undefined && payload.amountToPay !== null && payload.amountToPay !== ""
              ? Number(payload.amountToPay)
              : undefined,
            payload.paymentNotes || payload.notes
          );
        } else {
          result = await JobsService.clearJobExpenses(
            params.id,
            actor,
            payload.disbursingAccountCode,
            payload.amountToPay !== undefined && payload.amountToPay !== null && payload.amountToPay !== ""
              ? Number(payload.amountToPay)
              : undefined,
            payload.paymentNotes || payload.notes
          );
        }
        break;

      case "record_technician_cash_handover":
      case "receive_technician_cash":
        result = await JobsService.recordTechnicianCashHandover(
          params.id,
          payload.settlementId || null,
          Number(payload.amountReceived),
          actor,
          {
            depositAccount: payload.depositAccount,
            notes: payload.notes,
            technicianId: payload.technicianId,
            amountExpected: payload.amountExpected ? Number(payload.amountExpected) : undefined,
          }
        );
        break;

      case "issue_inventory":
        result = await JobsService.issueInventory(
          params.id,
          payload.productId,
          Number(payload.quantity),
          actor,
          payload.requestId
        );
        break;

      case "add_service": {
        // Qty is mandatory: validate the WHOLE batch before adding anything,
        // instead of silently defaulting a missing quantity to 1 or skipping rows.
        const isBatch = Array.isArray(payload.services) && payload.services.length > 0;
        const servicesToAdd = (
          isBatch
            ? payload.services
            : [{ description: payload.description, quantity: payload.quantity, unitRate: payload.unitRate }]
        ).map((s: any) => ({
          description: s?.description,
          quantity: Number(s?.quantity),
          // Preserve NaN for a non-numeric rate so validation rejects it
          // instead of silently pricing the line at 0.
          unitRate:
            s?.unitRate === undefined || s?.unitRate === null || s?.unitRate === ""
              ? 0
              : Number(s.unitRate),
        }));
        for (let i = 0; i < servicesToAdd.length; i++) {
          const s = servicesToAdd[i];
          if (!s.description || !Number.isFinite(s.quantity) || s.quantity <= 0) {
            return NextResponse.json(
              {
                error: `Qty is required and must be greater than zero for service ${i + 1}${s.description ? ` (${s.description})` : ""}.`,
              },
              { status: 400 }
            );
          }
          // Whole-batch rate/cap validation BEFORE adding anything (Jobs QA
          // 2026-12-14): a negative or absurd rate on line 2 must not leave
          // line 1 already added. Same shared rule as job create.
          const lineError = jobLineError(s.quantity, s.unitRate, `service ${i + 1}`);
          if (lineError) {
            return NextResponse.json({ error: lineError }, { status: 400 });
          }
        }
        const addedItems = [];
        for (const s of servicesToAdd) {
          addedItems.push(
            await JobsService.addJobServiceOrItem(params.id, s.description, s.quantity, s.unitRate, actor)
          );
        }
        result = isBatch ? addedItems : addedItems[0];
        break;
      }

      case "remove_service": {
        // Companion to add_service (item 11): removes ONE line that was
        // added through Add Service. Gated by jobs.remove_service — a
        // dedicated key, NOT jobs.add_service, because technicians hold
        // add_service for the mobile on-site add flow and must not be
        // able to remove lines. Boundary, over-collection guard and
        // audit logging live in JobsService.removeJobServiceItem.
        if (!payload.itemId || !String(payload.itemId).trim()) {
          return NextResponse.json(
            { error: "itemId is required to remove a service line." },
            { status: 400 }
          );
        }
        result = await JobsService.removeJobServiceItem(params.id, payload.itemId, actor);
        break;
      }

      case "record_stock_return":
        result = await JobsService.recordStockReturn(
          params.id,
          payload.technicianId,
          payload.item,
          Number(payload.quantity || 1),
          actor,
          payload.notes,
          { productId: payload.productId || null, jobItemId: payload.jobItemId || null }
        );
        break;

      case "record_misplaced_item": {
        const cashCollection = payload.collectCashNow && Number(payload.cashAmount) > 0
          ? {
              amount: Number(payload.cashAmount),
              notes: payload.cashNotes,
              // Optional: COA account the collected cash is received into.
              // Absent (older clients) = mapped default 11105, as before.
              accountCode:
                typeof payload.cashAccountCode === "string" && payload.cashAccountCode.trim()
                  ? payload.cashAccountCode.trim()
                  : undefined,
            }
          : undefined;

        if (Array.isArray(payload.items) && payload.items.length > 0) {
          const results = [];
          for (let i = 0; i < payload.items.length; i++) {
            const itm = payload.items[i];
            if (itm.item && Number(itm.quantity) > 0) {
              results.push(
                await JobsService.recordMisplacedItem(
                  params.id,
                  payload.technicianId,
                  itm.item,
                  Number(itm.quantity || 1),
                  actor,
                  itm.reason || payload.reason,
                  // Cash is collected once for the batch (item 1 posts the
                  // GL); items 2+ are stamped shared-batch so clearance
                  // credits them as paid instead of blocking hisaab forever.
                  i === 0 ? cashCollection : undefined,
                  i > 0 && cashCollection
                    ? { batchCashRecovery: { amount: cashCollection.amount, receivedBy: actor } }
                    : undefined
                )
              );
            }
          }
          result = { success: true, count: results.length, items: results, cashRecovery: cashCollection };
        } else {
          result = await JobsService.recordMisplacedItem(
            params.id,
            payload.technicianId,
            payload.item,
            Number(payload.quantity || 1),
            actor,
            payload.reason,
            cashCollection
          );
        }
        break;
      }

      case "record_misplaced_payment": {
        // Collect-later door (module 10): payment for a misplaced item
        // reported without cash. Same permission as the report itself.
        result = await JobsService.collectMisplacedPayment(
          params.id,
          {
            technicianId: payload.technicianId,
            item: payload.item,
            qtyCovered: Number(payload.quantity || payload.qtyCovered || 1),
            amount: Number(payload.cashAmount ?? payload.amount),
            notes: payload.cashNotes || payload.notes,
            accountCode:
              typeof payload.cashAccountCode === "string" && payload.cashAccountCode.trim()
                ? payload.cashAccountCode.trim()
                : undefined,
          },
          actor
        );
        break;
      }

      case "generate_custom_invoice":
        result = await JobsService.generateCustomInvoice(
          params.id,
          payload.invoiceNumber,
          actor,
          payload.items,
          payload.discountAmount
        );
        break;

      case "cancel_job":
      case "cancel": {
        const job = await prisma.job.findUnique({
          where: { id: params.id },
          select: {
            id: true,
            jobNumber: true,
            status: true,
            finalizedAt: true,
            assignedTechnicianId: true,
          },
        });
        if (!job) {
          return NextResponse.json({ error: "Job not found" }, { status: 404 });
        }
        if (job.status === "Cancelled") {
          return NextResponse.json(
            { error: "Job is already cancelled." },
            { status: 400 }
          );
        }
        if (job.finalizedAt || job.status === "Finalized") {
          return NextResponse.json(
            { error: "Job is finalized and locked. It cannot be cancelled." },
            { status: 400 }
          );
        }
        if (
          ["CompletedPendingVerification", "Verified", "Closed", "TechnicianReassigned"].includes(
            job.status
          )
        ) {
          return NextResponse.json(
            { error: `Job with status '${job.status}' cannot be cancelled.` },
            { status: 400 }
          );
        }

        // Partially-paid claims block cancel as a clean 400, not a 500
        // from inside the transaction (pass5-02 P5-6). The in-tx check
        // below remains the race guard.
        const partialClaimsPre = await prisma.jobExpenseClaim.count({
          where: { jobId: job.id, status: "partially_paid" },
        });
        if (partialClaimsPre > 0) {
          return NextResponse.json(
            {
              error: `Job ${job.jobNumber} has ${partialClaimsPre} partially-paid expense claim(s). Clear the remaining balance (or void the claim) before cancelling, so the unpaid remainder is not stranded.`,
              code: "PARTIALLY_PAID_CLAIMS",
            },
            { status: 400 }
          );
        }
        const previousTechnicianId = job.assignedTechnicianId;
        const cancelTx = await prisma.$transaction(async (tx) => {
          // Partially-paid claims must not strand (pass4 D-14): cancelling
          // left the remainder unpayable and unvoidable. Settle or void
          // the remainder first, then cancel.
          const partialClaims = await tx.jobExpenseClaim.count({
            where: { jobId: job.id, status: "partially_paid" },
          });
          if (partialClaims > 0) {
            throw new Error(
              `Job ${job.jobNumber} has ${partialClaims} partially-paid expense claim(s). Clear the remaining balance (or void the claim) before cancelling, so the unpaid remainder is not stranded.`
            );
          }
          // Status-scoped claim: the guards above read the job outside the
          // transaction, so a concurrent finalize/complete could otherwise
          // be silently overwritten to Cancelled here.
          const claimed = await tx.job.updateMany({
            where: { id: job.id, status: job.status, finalizedAt: null },
            data: { status: "Cancelled", assignedTechnicianId: null },
          });
          if (claimed.count === 0) {
            throw new Error("Job changed while it was being cancelled. Refresh and retry.");
          }
          // Release every technician still attached to the job.
          await tx.jobAssignment.updateMany({
            where: { jobId: job.id, status: { not: "Removed" } },
            data: { status: "Removed" },
          });
          // Close the job's open queues: pending inventory requests can
          // never be fulfilled against a cancelled job, and pending discount
          // requests can no longer be decided (the decision window is shut)
          // — left open they sat in the store/discount queues forever.
          await tx.inventoryRequest.updateMany({
            where: { jobId: job.id, status: { in: ["pending", "partially_issued"] } },
            data: { status: "rejected" },
          });
          await tx.jobDiscountRequest.updateMany({
            where: { jobId: job.id, status: "pending" },
            data: {
              status: "rejected",
              decidedBy: actor,
              decidedAt: new Date(),
              decisionNote: "Job cancelled",
            },
          });
          // Pending rate-change proposals die with the job too (FIX-ALL #8).
          await tx.jobRateChangeRequest.updateMany({
            where: { jobId: job.id, status: "pending" },
            data: {
              status: "cancelled",
              decidedBy: actor,
              decidedAt: new Date(),
              decisionNote: "Job cancelled",
            },
          });
          // Void the job's pending expense claims in the SAME transaction
          // (FIX-ALL #4b): a cancelled job's claims can never legitimately
          // be paid, and left "pending" they sat in the clearance queue
          // forever. Accrued claims are EXCLUDED — their GL already posted
          // at hisaab (Dr category / Cr technician payable), so voiding
          // them here would orphan the payable; they stay for the office
          // to settle/reverse through hisaab, and the count is reported in
          // the status history below.
          const voided = await tx.jobExpenseClaim.updateMany({
            where: { jobId: job.id, status: "pending", accruedAt: null },
            data: {
              status: "voided",
              voidedBy: actor,
              voidedAt: new Date(),
              voidReason: "Job cancelled",
            },
          });
          const accruedPending = await tx.jobExpenseClaim.count({
            where: { jobId: job.id, status: "pending", accruedAt: { not: null } },
          });
          return { job: await tx.job.findUnique({ where: { id: job.id } }), voidedClaims: voided.count, accruedPending };
        });

        result = cancelTx.job;
        // Same status-history + audit-trail entry every other transition
        // writes — now including the claim voids (FIX-ALL #4b audit log).
        await JobsService.logStatusChange(params.id, job.status, "Cancelled", actor, {
          action: "cancel_job",
          previousTechnicianId,
          assignedTechnicianId: null,
          reason: payload.reason || payload.notes || null,
          voidedExpenseClaims: cancelTx.voidedClaims,
          accruedClaimsLeftPending: cancelTx.accruedPending,
        });
        break;
      }

      default:
        return NextResponse.json(
          { error: `Unknown action: '${action}'` },
          { status: 400 }
        );
    }

    return NextResponse.json(result);
  } catch (err: any) {
    return apiErrorResponse(err, "PATCH /api/jobs/[id]");
  }
}
