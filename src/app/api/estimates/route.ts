export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import {
  actorHasPermission,
  resolveErpActorFromRequest,
  type ErpActor,
} from "@/lib/auth/erpActor";
import { estimatesErrorOf } from "@/lib/estimates/items";
import * as svc from "@/lib/estimates/service";
import { prisma } from "@/lib/prisma";
import { round2 } from "@/lib/projects/projectMoney";

const db: any = prisma;

/**
 * Estimates / BOQ / quotation flow API (2026-12-18).
 *
 * GET  /api/estimates?view=list|invoices|challans|payments|detail&id=
 * POST /api/estimates { action, ... }
 *   create_estimate { kind, customerId|customerName, siteAddress,
 *                     validUntil, notes, items[] }
 *   update_status   { id, status: sent|approved|rejected|cancelled }
 *   convert_project { id, customerId?, name? }
 *   convert_job     { id, customerId?, jobType?, assignedTechnicianId? }
 *   convert_invoice { id, amount?, dueDate?, description? }
 *   create_challan  { estimateId?, customerId|customerName, items?[] }
 *   challan_to_invoice { challanId, amount?, dueDate? }
 *   create_invoice_direct { customerId|customerName, items[]|amount }
 *   record_payment  { invoiceId, amount, method, reference }
 *   project_invoice { projectId, amount, description }
 *   job_invoice     { jobId, amount? }
 *
 * Permission keys (admin always passes): estimates.view,
 * estimates.create, estimates.convert, invoices.create,
 * receipts.create. Any one of an action's listed keys grants it.
 */

const ACTION_PERMISSIONS: Record<string, string[]> = {
  create_estimate: ["estimates.create"],
  update_estimate: ["estimates.create"],
  delete_estimate: ["estimates.create"],
  update_status: ["estimates.approve", "estimates.create"],
  convert_project: ["estimates.convert"],
  convert_job: ["estimates.convert"],
  convert_sale_order: ["estimates.convert"],
  sale_order_to_invoice: ["invoices.create", "estimates.convert"],
  sale_order_to_challan: ["challans.create", "invoices.create"],
  cancel_sale_order: ["estimates.convert"],
  invoice_to_challan: ["challans.create", "invoices.create"],
  create_sales_return: ["invoices.create", "accounts.post_entries"],
  create_estimate_from_job: ["estimates.create"],
  set_pos_flag: ["settings.accounting"],
  set_expired_policy: ["settings.accounting"],
  set_boq_template: ["settings.accounting", "estimates.approve"],
  convert_invoice: ["estimates.convert", "invoices.create"],
  create_challan: ["challans.create", "invoices.create"],
  challan_to_invoice: ["invoices.create"],
  create_invoice_direct: ["invoices.create"],
  record_payment: ["receipts.create"],
  // Project billing goes through the projects API (retention cap,
  // stage/BOQ/audit gates, projects.manage). This door is closed below;
  // the permission stays listed only so the refusal is explicit (H1).
  project_invoice: ["projects.manage"],
  job_invoice: ["invoices.create"],
};

const VIEW_PERMISSIONS: Record<string, string[]> = {
  list: ["estimates.view"],
  detail: ["estimates.view", "invoices.create", "receipts.create"],
  invoices: ["estimates.view", "invoices.create", "receipts.create"],
  challans: ["estimates.view", "invoices.create"],
  payments: ["estimates.view", "receipts.create"],
  "sale-orders": ["estimates.view", "invoices.create"],
  products: ["estimates.view", "estimates.create", "invoices.create"],
  "pos-flag": ["estimates.view", "invoices.view", "accounts.pos", "settings.accounting"],
  "expired-policy": ["estimates.view", "settings.accounting"],
  "boq-template": ["estimates.view", "estimates.create"],
  "job-prefill": ["estimates.create", "estimates.view"],
};

function gate(
  req: NextRequest,
  permissionKeys: string[]
): { actor: ErpActor; error?: undefined } | { actor: ErpActor; error: NextResponse } {
  const actor = resolveErpActorFromRequest(req);
  if (!actor.role || actor.role === "anonymous") {
    return {
      actor,
      error: NextResponse.json(
        { error: "Forbidden: sign in to use estimates.", code: "PERMISSION_DENIED" },
        { status: 403 }
      ),
    };
  }
  if (permissionKeys.length > 0 && !permissionKeys.some((k) => actorHasPermission(actor, k))) {
    return {
      actor,
      error: NextResponse.json(
        {
          error: `Forbidden: role '${actor.role}' lacks any of [${permissionKeys.join(", ")}]`,
          permissions: permissionKeys,
          role: actor.role,
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      ),
    };
  }
  return { actor };
}

/**
 * Serialize a conversion/invoice door under an advisory lock held in an
 * outer transaction while the service runs its own transaction. This
 * closes the route-level check-then-convert race.
 *
 * DEADLOCK RULE (2026-12-24 invoice hang): the door key must NEVER equal
 * a lock the inner service transaction takes on its own session, or the
 * inner session waits forever for the outer one, which waits for fn().
 * Invoice creation ends in CustomerReceiptService.applyAdvancesToInvoice,
 * which takes `customer_receipt:<customerId>` — so the invoice doors use
 * `estimate_invoice_door:<customerId>`. Advance consumption still
 * serializes against receipts under `customer_receipt:` inside the
 * service transaction. lock_timeout makes any future key collision or
 * stuck holder fail fast instead of hanging the request.
 */
async function withDoorLock<T>(_key: string, fn: () => Promise<T>): Promise<T> {
  // H-7 (2026-12-25 deep audit): NO outer door-lock transaction. It held
  // a pool connection idle while the service opened its own (3 per
  // convert_invoice vs pool 10/worker). Canonical aggregate locks now
  // live inside the service transaction (estimate_convert / sale_order /
  // challan_invoice / customer_receipt / invoice_money / job_billing),
  // lock-then-load, with cross-door guards re-checked under those locks.
  // Route pre-checks above remain friendly early refusals only.
  try {
    return await fn();
  } catch (e: any) {
    const known = estimatesErrorOf(e);
    if (known) throw known;
    throw e;
  }
}

function conflict(message: string, code: string, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ error: message, code, ...extra }, { status: 409 });
}

async function estimateConversions(estimateId: string) {
  const [project, job, invoices, estimate, saleOrder] = await Promise.all([
    db.project.findUnique({ where: { estimateId }, select: { id: true, projectNumber: true } }),
    db.job.findUnique({ where: { estimateId }, select: { id: true, jobNumber: true } }),
    db.invoice.findMany({
      where: { estimateId, status: { not: "cancelled" } },
      select: { id: true, invoiceNumber: true, amount: true, subtotal: true, projectId: true, jobId: true },
    }),
    db.estimate.findUnique({ where: { id: estimateId }, select: { id: true, estimateNumber: true, status: true, totalAmount: true, customerId: true, sourceJobId: true } }),
    db.saleOrder.findFirst({ where: { estimateId, status: { not: "cancelled" } }, select: { id: true, orderNumber: true } }).catch(() => null),
  ]);
  return { project, job, invoices, estimate, saleOrder };
}

/**
 * Repair/complete an estimate-converted project (M9): contract BOQ
 * revision snapshot for an approved estimate, budget fallback when the
 * estimate carried no cost rates, and normalised BOQ categories. Safe to
 * re-run; also used when convert_project is repeated for an estimate
 * that already has its project.
 */
async function ensureConvertedProjectSetup(projectId: string, actorName: string) {
  return db.$transaction(async (tx: any) => {
    const project = await tx.project.findUnique({ where: { id: projectId }, include: { boqItems: true } });
    if (!project) return null;
    const categoryMap: Record<string, string> = {
      material: "material", labour: "labour", labor: "labour", subcontract: "subcontract",
      equipment: "equipment", transport: "transport", petty_cash: "petty_cash", other: "other",
    };
    for (const item of project.boqItems || []) {
      const normalised = categoryMap[String(item.category || "").trim().toLowerCase()] || "other";
      if (normalised !== item.category) {
        await tx.bOQItem.update({ where: { id: item.id }, data: { category: normalised } });
        item.category = normalised;
      }
    }
    const data: any = {};
    if (!(Number(project.totalBudget) > 0) && Number(project.contractValue) > 0) {
      data.totalBudget = round2(Number(project.contractValue));
    }
    if (project.boqStatus === "approved") {
      const existing = await tx.projectBoqRevision.findFirst({ where: { projectId, status: "contract" } });
      const open = await tx.projectBoqRevision.findFirst({
        where: { projectId, status: { in: ["draft", "waiting_approval", "manager_approved"] } },
        select: { id: true },
      });
      if (!existing && !open) {
        const items = (project.boqItems || [])
          .filter((i: any) => !(Number(i.version) === 0 && i.changeOrderRef))
          .map((i: any) => ({
            itemCode: i.itemCode,
            description: i.description,
            unit: i.unit,
            plannedQty: Number(i.plannedQty) || 0,
            costRate: Number(i.costRate) || 0,
            unitRate: Number(i.unitRate) || 0,
            marginPercent: Number(i.marginPercent) || 0,
            category: i.category || "material",
          }));
        const totalSale = round2(items.reduce((sum: number, i: any) => sum + i.plannedQty * i.unitRate, 0));
        const totalCost = round2(items.reduce((sum: number, i: any) => sum + i.plannedQty * i.costRate, 0));
        const last = await tx.projectBoqRevision.findFirst({
          where: { projectId },
          orderBy: { revisionNo: "desc" },
          select: { revisionNo: true },
        });
        // Honest conversion (slice02 P0-4): an approved estimate is
        // manager-approved, NOT client-locked contract. Client lock
        // still happens through BOQ Revisions with a named client rep;
        // award/billing stay gated until then. Totals are the real
        // line sums, never invented from contractValue.
        await tx.projectBoqRevision.create({
          data: {
            projectId,
            revisionNo: last ? last.revisionNo + 1 : 0,
            status: "manager_approved",
            items,
            totalCost,
            totalSale,
            notes: "From approved estimate conversion — client lock still required (BOQ Revisions tab)",
            createdBy: actorName,
            managerApprovedBy: actorName,
            managerApprovedAt: new Date(),
            clientApprovedBy: null,
            clientApprovedAt: null,
          },
        });
        data.boqStatus = "submitted";
        if (!(Number(project.totalBudget) > 0) && totalCost > 0) data.totalBudget = totalCost;
      }
    }
    if (Object.keys(data).length) {
      return tx.project.update({ where: { id: projectId }, data, include: { boqItems: true } });
    }
    return project;
  });
}

function handleError(e: any) {
  const known = estimatesErrorOf(e);
  if (known) {
    return NextResponse.json(
      { error: known.message, ...(known.code ? { code: known.code } : {}), ...(known.extra || {}) },
      { status: known.status }
    );
  }
  if (e?.code === "P2002") {
    return NextResponse.json(
      { error: "That document already exists (duplicate number or conversion). Refresh and retry.", code: "DUPLICATE" },
      { status: 409 }
    );
  }
  console.error("[api/estimates]", e);
  return NextResponse.json(
    { error: e?.message || "Estimates request failed." },
    { status: 500 }
  );
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const view = searchParams.get("view") || "list";
    const permissions = VIEW_PERMISSIONS[view];
    if (!permissions)
      return NextResponse.json(
        { error: `Unknown view '${view}'. Use list, invoices, challans, payments, sale-orders, products, pos-flag, expired-policy, boq-template, job-prefill or detail.` },
        { status: 400 }
      );
    // Pass4-14 P3: pos-flag is a boolean the shell (Topbar/Sidebar)
    // reads for every role; gating it spammed 403 console errors on
    // landing for purchasing/hr/draftsman/etc. Any signed-in role may
    // read the flag; POS data itself stays gated/hidden.
    const { actor, error } =
      view === "pos-flag" ? gate(req, []) : gate(req, permissions);
    if (error) return error;

    switch (view) {
      case "list":
        return NextResponse.json(await svc.listEstimates(searchParams, actor));
      case "invoices":
        return NextResponse.json(await svc.listInvoices(searchParams, actor));
      case "challans":
        return NextResponse.json(await svc.listChallans(searchParams, actor));
      case "sale-orders":
        return NextResponse.json(await svc.listSaleOrders(searchParams, actor));
      case "products":
        return NextResponse.json(await svc.listProducts());
      case "pos-flag":
        return NextResponse.json(await svc.getPosEnabled());
      case "expired-policy":
        return NextResponse.json(await svc.getExpiredEstimatePolicy());
      case "boq-template":
        return NextResponse.json(await svc.getBoqTemplateSettings());
      case "job-prefill":
        return NextResponse.json(await svc.jobPrefill(searchParams.get("id") || ""));
      case "payments":
        return NextResponse.json(await svc.listPayments(searchParams, actor));
      case "detail":
        return NextResponse.json(await svc.detail(searchParams.get("id") || "", actor));
      default:
        return NextResponse.json({ error: "Unknown view." }, { status: 400 });
    }
  } catch (e: any) {
    return handleError(e);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object")
      return NextResponse.json({ error: "JSON body is required." }, { status: 400 });
    const action = String(body.action || "");
    const permissions = ACTION_PERMISSIONS[action];
    if (!permissions)
      return NextResponse.json(
        {
          error: `Unknown action '${action}'.`,
          actions: Object.keys(ACTION_PERMISSIONS),
        },
        { status: 400 }
      );
    const { actor, error } = gate(req, permissions);
    if (error) return error;
    // Approve/reject is a manager decision: estimates.create (salesman)
    // may only send/cancel. Self-approval is blocked in the service.
    if (
      action === "update_status" &&
      ["approved", "rejected"].includes(String(body.status || "")) &&
      !actorHasPermission(actor, "estimates.approve")
    ) {
      return NextResponse.json(
        {
          error: `Forbidden: role '${actor.role}' lacks 'estimates.approve' — approving/rejecting an estimate is a manager step.`,
          code: "PERMISSION_DENIED",
          role: actor.role,
        },
        { status: 403 }
      );
    }

    switch (action) {
      case "create_estimate": {
        const result: any = await svc.createEstimate(actor, body);
        return NextResponse.json(result, { status: result?.estimate?.alreadyCreated ? 200 : 201 });
      }
      case "update_estimate":
        return NextResponse.json(await svc.updateEstimate(actor, body));
      case "delete_estimate":
        return NextResponse.json(await svc.deleteEstimate(actor, body));
      case "update_status":
        return NextResponse.json(await svc.updateEstimateStatus(actor, body));
      case "convert_project": {
        const estimateId = String(body.id || "");
        if (!estimateId) return NextResponse.json({ error: "id is required." }, { status: 400 });
        return await withDoorLock(`estimate_door:${estimateId}`, async () => {
          const { project, job, invoices, estimate } = await estimateConversions(estimateId);
          if (!estimate) return NextResponse.json({ error: "Estimate not found." }, { status: 404 });
          if (project) {
            // Idempotent repeat: complete any missing conversion setup
            // (M9) and return the existing project instead of duplicating.
            const repaired = await ensureConvertedProjectSetup(project.id, actor.name);
            return NextResponse.json(
              { project: repaired, alreadyConverted: true },
              { status: 200 }
            );
          }
          if (job) {
            return conflict(
              `Estimate ${estimate.estimateNumber} is already converted to job ${job.jobNumber}; it cannot also become a project.`,
              "ALREADY_CONVERTED",
              { jobId: job.id, jobNumber: job.jobNumber }
            );
          }
          if (invoices.length) {
            return conflict(
              `Estimate ${estimate.estimateNumber} already has invoice(s) ${invoices.map((i: any) => i.invoiceNumber).join(", ")}; it cannot also be converted to a project (double billing).`,
              "ALREADY_INVOICED"
            );
          }
          if (!(Number(estimate.totalAmount) > 0)) {
            return NextResponse.json(
              { error: `Estimate ${estimate.estimateNumber} totals zero — a zero-value project cannot be awarded or billed. Price the estimate first.` },
              { status: 400 }
            );
          }
          const result: any = await svc.convertToProject(actor, body);
          const projectId = result?.project?.id;
          if (projectId) {
            result.project = await ensureConvertedProjectSetup(projectId, actor.name);
          }
          return NextResponse.json(result, { status: 201 });
        });
      }
      case "convert_job": {
        const estimateId = String(body.id || "");
        if (!estimateId) return NextResponse.json({ error: "id is required." }, { status: 400 });
        return await withDoorLock(`estimate_door:${estimateId}`, async () => {
          const { project, invoices, estimate } = await estimateConversions(estimateId);
          if (!estimate) return NextResponse.json({ error: "Estimate not found." }, { status: 404 });
          if (project) {
            return conflict(
              `Estimate ${estimate.estimateNumber} is already converted to project ${project.projectNumber}; it cannot also become a job. Bill it through the project.`,
              "ALREADY_CONVERTED",
              { projectId: project.id, projectNumber: project.projectNumber }
            );
          }
          if (invoices.length) {
            return conflict(
              `Estimate ${estimate.estimateNumber} already has invoice(s) ${invoices.map((i: any) => i.invoiceNumber).join(", ")}; it cannot also be converted to a job (double billing).`,
              "ALREADY_INVOICED"
            );
          }
          return NextResponse.json(await svc.convertToJob(actor, body), { status: 201 });
        });
      }
      case "convert_invoice": {
        const estimateId = String(body.id || "");
        if (!estimateId) return NextResponse.json({ error: "id is required." }, { status: 400 });
        return await withDoorLock(`estimate_door:${estimateId}`, async () => {
          const { project, job, estimate, saleOrder } = await estimateConversions(estimateId);
          if (!estimate) return NextResponse.json({ error: "Estimate not found." }, { status: 404 });
          if (saleOrder) {
            return conflict(
              `Estimate ${estimate.estimateNumber} was converted to sale order ${saleOrder.orderNumber}. Invoice it from the sale order so line quantities and stock deduction stay correct.`,
              "ALREADY_CONVERTED",
              { saleOrderId: saleOrder.id, orderNumber: saleOrder.orderNumber }
            );
          }
          // C1: once converted to a project/job, billing happens only
          // through that target (retention/stage caps there). The
          // estimate door must not raise a second full invoice.
          if (project) {
            return conflict(
              `Estimate ${estimate.estimateNumber} was converted to project ${project.projectNumber}. Invoice it through the project's milestone/final billing so the contract and retention caps apply — direct estimate invoicing is closed for converted estimates.`,
              "ALREADY_CONVERTED",
              { projectId: project.id, projectNumber: project.projectNumber }
            );
          }
          if (job) {
            return conflict(
              `Estimate ${estimate.estimateNumber} was converted to job ${job.jobNumber}. Invoice it through the job, not the estimate.`,
              "ALREADY_CONVERTED",
              { jobId: job.id, jobNumber: job.jobNumber }
            );
          }
          // Serialize invoice doors per customer (H11); advance
          // consumption serializes inside the service (see withDoorLock).
          if (estimate.customerId) {
            return await withDoorLock(`estimate_invoice_door:${estimate.customerId}`, async () =>
              NextResponse.json(await svc.convertToInvoice(actor, body), { status: 201 })
            );
          }
          return NextResponse.json(await svc.convertToInvoice(actor, body), { status: 201 });
        });
      }
      case "create_challan": {
        // A challan against a project/job-converted estimate is another
        // billing door for the same money (C1).
        const estimateId = String(body.estimateId || "");
        if (estimateId) {
          const { project, job, estimate, saleOrder } = await estimateConversions(estimateId);
          if (estimate && saleOrder) {
            return conflict(
              `Estimate ${estimate.estimateNumber} was converted to sale order ${saleOrder.orderNumber}; raise the challan from the sale order.`,
              "ALREADY_CONVERTED",
              { saleOrderId: saleOrder.id, orderNumber: saleOrder.orderNumber }
            );
          }
          if (estimate && (project || job)) {
            return conflict(
              `Estimate ${estimate.estimateNumber} was converted to ${project ? `project ${project.projectNumber}` : `job ${job.jobNumber}`}; delivery/invoicing goes through that target, not a challan.`,
              "ALREADY_CONVERTED"
            );
          }
        }
        return NextResponse.json(await svc.createChallan(actor, body), { status: 201 });
      }
      case "challan_to_invoice": {
        const challan = body.challanId
          ? await db.deliveryChallan.findUnique({ where: { id: String(body.challanId) }, select: { customerId: true, estimateId: true } })
          : null;
        if (challan?.estimateId) {
          const { project, job, estimate } = await estimateConversions(challan.estimateId);
          if (estimate && (project || job)) {
            return conflict(
              `This challan's estimate was converted to ${project ? `project ${project.projectNumber}` : `job ${job.jobNumber}`}; invoice through that target instead.`,
              "ALREADY_CONVERTED"
            );
          }
        }
        if (challan?.customerId) {
          return await withDoorLock(`estimate_invoice_door:${challan.customerId}`, async () =>
            NextResponse.json(await svc.challanToInvoice(actor, body), { status: 201 })
          );
        }
        return NextResponse.json(await svc.challanToInvoice(actor, body), { status: 201 });
      }
      case "create_invoice_direct": {
        if (body.customerId) {
          return await withDoorLock(`estimate_invoice_door:${String(body.customerId)}`, async () =>
            NextResponse.json(await svc.createInvoiceDirect(actor, body), { status: 201 })
          );
        }
        return NextResponse.json(await svc.createInvoiceDirect(actor, body), { status: 201 });
      }
      case "convert_sale_order": {
        const estimateId = String(body.id || body.estimateId || "");
        if (!estimateId) return NextResponse.json({ error: "id is required." }, { status: 400 });
        return await withDoorLock(`estimate_door:${estimateId}`, async () => {
          const { project, job, invoices, estimate, saleOrder } = await estimateConversions(estimateId);
          if (!estimate) return NextResponse.json({ error: "Estimate not found." }, { status: 404 });
          // QA P2 2026-12-24: second convert_sale_order returned 500.
          // Refuse explicitly with the existing sale order named.
          if (saleOrder) {
            return conflict(
              `Estimate ${estimate.estimateNumber} already has sale order ${saleOrder.orderNumber}. Invoice or deliver against that sale order.`,
              "ALREADY_CONVERTED",
              { saleOrderId: saleOrder.id, orderNumber: saleOrder.orderNumber }
            );
          }
          if (project || job || invoices.length) {
            return conflict(
              `Estimate ${estimate.estimateNumber} is already converted/billed (${project ? `project ${project.projectNumber}` : job ? `job ${job.jobNumber}` : `invoice ${invoices[0].invoiceNumber}`}); it cannot also become a sale order.`,
              "ALREADY_CONVERTED"
            );
          }
          return NextResponse.json(await svc.convertToSaleOrder(actor, body), { status: 201 });
        });
      }
      case "sale_order_to_invoice": {
        const order = body.saleOrderId || body.id
          ? await db.saleOrder.findUnique({ where: { id: String(body.saleOrderId || body.id) }, select: { customerId: true } }).catch(() => null)
          : null;
        if (order?.customerId) {
          return await withDoorLock(`estimate_invoice_door:${order.customerId}`, async () =>
            NextResponse.json(await svc.saleOrderToInvoice(actor, body), { status: 201 })
          );
        }
        return NextResponse.json(await svc.saleOrderToInvoice(actor, body), { status: 201 });
      }
      case "sale_order_to_challan":
        return NextResponse.json(await svc.saleOrderToChallan(actor, body), { status: 201 });
      case "cancel_sale_order":
        return NextResponse.json(await svc.cancelSaleOrder(actor, body));
      case "invoice_to_challan":
        return NextResponse.json(await svc.invoiceToChallan(actor, body), { status: 201 });
      case "create_sales_return":
        return NextResponse.json(await svc.createSalesReturnValidated(actor, body), { status: 201 });
      case "create_estimate_from_job":
        return NextResponse.json(await svc.createEstimateFromJob(actor, body), { status: 201 });
      case "set_pos_flag":
        return NextResponse.json(await svc.setPosEnabled(actor, body));
      case "set_expired_policy":
        return NextResponse.json(await svc.setExpiredEstimatePolicy(actor, body));
      case "set_boq_template":
        return NextResponse.json(await svc.setBoqTemplateSettings(actor, body));
      case "record_payment":
        return NextResponse.json(await svc.recordPayment(actor, body), { status: 201 });
      case "project_invoice":
        // H1: closed. This door bypassed retention, stage, BOQ/audit
        // gates and project-billing permissions. Project invoices are
        // raised only through POST /api/projects
        // (generate_progress_invoice / create_final_bill), which enforce
        // the contract-minus-retention cap under lock.
        return NextResponse.json(
          {
            error:
              "Project invoicing through Estimates is closed. Bill the project from Projects > Billing (milestone progress invoice or final bill) so contract, retention and audit gates apply.",
            code: "PROJECT_INVOICE_CLOSED",
          },
          { status: 409 }
        );
      case "job_invoice": {
        const job = body.jobId || body.id
          ? await db.job.findUnique({ where: { id: String(body.jobId || body.id) }, select: { customerId: true } })
          : null;
        if (job?.customerId) {
          return await withDoorLock(`estimate_invoice_door:${job.customerId}`, async () =>
            NextResponse.json(await svc.jobInvoice(actor, body), { status: 201 })
          );
        }
        return NextResponse.json(await svc.jobInvoice(actor, body), { status: 201 });
      }
      default:
        return NextResponse.json({ error: "Unknown action." }, { status: 400 });
    }
  } catch (e: any) {
    return handleError(e);
  }
}
