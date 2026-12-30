export const dynamic = "force-dynamic";

/**
 * Procurement API — server-side RBAC
 *
 * Auth approach (ERP still uses client-role demo personas):
 * - Actor resolved from request headers x-actor-role / x-user-role,
 *   x-actor-name, x-user-id (same header names as mobileAuth gateway fallback).
 * - Permissions checked against DEFAULT_ROLE_PERMISSIONS via requireProcurementPermission.
 * - UI must send headers; never trust UI alone.
 */
import { NextRequest, NextResponse } from "next/server";
import { ProcurementService } from "@/lib/services/ProcurementService";
import { InventoryService } from "@/lib/services/InventoryService";
import { withClientIdempotency, peekBodyAction, canonicalJson } from "@/lib/idempotency";
import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import {
  requireProcurementPermission,
  requireAnyProcurementPermission,
  actorHasPermission,
} from "@/lib/auth/erpActor";
import { canViewPrs, PR_VIEW_PERMISSIONS } from "@/lib/procurement/prRules";

// Per-view gates mirror TAB_PERMS in src/app/procurement/page.tsx exactly: a role
// that cannot see a tab in the UI must not be able to read its data via the API
// either (previously e.g. reports.view opened the vendors list and view_pr opened
// the PO list). "counts" (sidebar badges) and "all" (the page's bootstrap fetch)
// intentionally stay broad — every procurement role needs them to load the shell.
const VIEW_PERMISSION: Record<string, string | string[]> = {
  vendors: ["procurement.vendor.manage", "procurement.po.create", "procurement.rfq.manage"],
  prs: ["procurement.view_pr", "procurement.pr.create", "procurement.pr.submit", "procurement.pr.approve"],
  rfqs: ["procurement.rfq.manage", "procurement.rfq.award"],
  pos: ["procurement.po.create", "procurement.po.approve", "procurement.po.send", "procurement.costs.view"],
  grns: ["procurement.grn.create", "procurement.grn.quality"],
  invoices: ["procurement.invoice.create", "procurement.invoice.match", "procurement.invoice.approve"],
  reports: ["procurement.reports.view"],
  // Broad shell gate; the per-entity check inside the handler decides.
  activity: ["procurement.view_pr", "procurement.pr.create", "procurement.pr.approve", "procurement.po.create", "procurement.po.approve", "procurement.rfq.manage", "procurement.grn.create", "procurement.invoice.create", "procurement.invoice.approve", "procurement.payment.record"],
  counts: ["procurement.view_pr", "procurement.pr.create", "procurement.rfq.manage", "procurement.po.create", "procurement.grn.create", "procurement.invoice.create", "procurement.payment.record", "procurement.reports.view", "procurement.costs.view", "procurement.vendor.manage", "procurement.pr.approve"],
  all: ["procurement.view_pr", "procurement.pr.create", "procurement.rfq.manage", "procurement.po.create", "procurement.grn.create", "procurement.invoice.create", "procurement.payment.record", "procurement.reports.view", "procurement.costs.view", "procurement.vendor.manage"],
};

const ACTION_PERMISSION: Record<string, string> = {
  create_vendor: "procurement.vendor.manage",
  update_vendor: "procurement.vendor.manage",
  create_pr: "procurement.pr.create",
  update_pr: "procurement.pr.create",
  submit_pr: "procurement.pr.submit",
  submitted_pr: "procurement.pr.submit",
  approve_pr: "procurement.pr.approve",
  approved_pr: "procurement.pr.approve",
  reject_pr: "procurement.pr.approve",
  rejected_pr: "procurement.pr.approve",
  void_pr: "procurement.pr.create",
  duplicate_pr: "procurement.pr.create",
  // update_pr_attachments is gated any-of (pr.create | pr.approve) below.
  convert_pr_to_po: "procurement.po.create",
  create_rfq: "procurement.rfq.manage",
  submit_vendor_quote: "procurement.rfq.manage",
  award_rfq: "procurement.rfq.award",
  create_po: "procurement.po.create",
  approve_po: "procurement.po.approve",
  reject_po: "procurement.po.approve",
  rejected_po: "procurement.po.approve",
  send_po: "procurement.po.send",
  create_grn: "procurement.grn.create",
  register_serials: "procurement.grn.create",
  create_supplier_invoice: "procurement.invoice.create",
  approve_supplier_invoice: "procurement.invoice.approve",
  cancel_supplier_invoice: "procurement.invoice.approve",
  run_three_way_match: "procurement.invoice.match",
  record_payment: "procurement.payment.record",
};

function gateView(req: NextRequest, view: string) {
  const keys = VIEW_PERMISSION[view] || VIEW_PERMISSION.all;
  const list = Array.isArray(keys) ? keys : [keys];
  return requireAnyProcurementPermission(req, list);
}

/** Clean 400 for a missing required field (instead of a raw Prisma/TypeError 500). */
function missingField(field: string) {
  return NextResponse.json(
    { error: `Missing required field: '${field}'.` },
    { status: 400 }
  );
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const view = searchParams.get("view") || "all";

    const gated = gateView(req, view);
    if (gated.error) return gated.error;

    const actor = gated.actor;
    const canViewCosts = actorHasPermission(actor, "procurement.costs.view");

    if (view === "counts") {
      const [pendingPrs, activeVendors, openPos, openRfqs, pendingGrns, submittedPrs, draftPos, pendingInvoices] = await Promise.all([
        prisma.purchaseRequisition.count({ where: { status: "submitted" } }),
        prisma.vendor.count({ where: { status: "Active" } }),
        prisma.purchaseOrder.count({ where: { status: { in: ["approved", "sent_to_vendor", "partially_received", "sent"] } } }),
        prisma.requestForQuotation.count({ where: { status: { notIn: ["awarded", "cancelled", "closed"] } } }),
        prisma.goodsReceipt.count({ where: { supplierInvoices: { none: {} } } }),
        prisma.purchaseRequisition.count({ where: { status: "submitted" } }),
        prisma.purchaseOrder.count({ where: { status: "draft" } }),
        prisma.supplierInvoice.count({ where: { matchStatus: { in: ["pending_match", "matched", "discrepancy"] } } }),
      ]);
      // Rights model: roles that cannot view PRs (purchasing) must not learn
      // requisition counts either; approval counts split by approve rights.
      const actorCanViewPrs = canViewPrs((k) => actorHasPermission(actor, k));
      const approvals =
        (actorHasPermission(actor, "procurement.pr.approve") ? submittedPrs : 0) +
        (actorHasPermission(actor, "procurement.po.approve") ? draftPos : 0) +
        (actorHasPermission(actor, "procurement.invoice.approve") ? pendingInvoices : 0);
      return NextResponse.json({
        approvals,
        prs: actorCanViewPrs ? pendingPrs : 0,
        rfqs: openRfqs,
        pos: openPos,
        grns: pendingGrns,
        vendors: activeVendors,
      });
    }

    if (view === "activity") {
      // Activity Logs tab for one document; gated by that document's own
      // view rights so e.g. purchasing can never read a requisition's trail.
      const entityType = searchParams.get("entityType") || "";
      const entityId = searchParams.get("entityId") || "";
      if (!entityType || !entityId) {
        return NextResponse.json(
          { error: "Missing required field: 'entityType'/'entityId'." },
          { status: 400 }
        );
      }
      const entityPerms: Record<string, readonly string[]> = {
        PurchaseRequisition: PR_VIEW_PERMISSIONS,
        PurchaseOrder: ["procurement.po.create", "procurement.po.approve", "procurement.po.send", "procurement.costs.view"],
        RequestForQuotation: ["procurement.rfq.manage", "procurement.rfq.award"],
        GoodsReceipt: ["procurement.grn.create", "procurement.grn.quality"],
        SupplierInvoice: ["procurement.invoice.create", "procurement.invoice.match", "procurement.invoice.approve", "procurement.payment.record"],
        Vendor: ["procurement.vendor.manage", "procurement.po.create", "procurement.rfq.manage"],
      };
      const keys = entityPerms[entityType];
      if (!keys) {
        return NextResponse.json({ error: `Unknown entityType '${entityType}'` }, { status: 400 });
      }
      if (!keys.some((k) => actorHasPermission(actor, k))) {
        return NextResponse.json(
          { error: `Forbidden: role '${actor.role}' cannot view ${entityType} activity`, code: "PERMISSION_DENIED" },
          { status: 403 }
        );
      }
      const activity = await ProcurementService.getDocumentActivity(entityType, entityId);
      return NextResponse.json(activity);
    }

    if (view === "vendors") {
      const vendors = await ProcurementService.getVendors({
        status: searchParams.get("status") || undefined,
        category: searchParams.get("category") || undefined,
        search: searchParams.get("search") || undefined,
      });
      return NextResponse.json(canViewCosts ? vendors : maskCostsDeep(vendors));
    }

    if (view === "prs") {
      const prs = await ProcurementService.getPurchaseRequisitions({
        status: searchParams.get("status") || undefined,
        priority: searchParams.get("priority") || undefined,
      });
      return NextResponse.json(prs);
    }

    if (view === "rfqs") {
      const rfqs = await ProcurementService.getRfqs();
      const prSafe = canViewPrs((k) => actorHasPermission(actor, k)) ? rfqs : stripPrFromRfqs(rfqs);
      return NextResponse.json(canViewCosts ? prSafe : maskRfqCosts(prSafe));
    }

    if (view === "pos") {
      const pos = await ProcurementService.getPurchaseOrders({
        status: searchParams.get("status") || undefined,
        poType: searchParams.get("poType") || undefined,
      });
      const prSafe = canViewPrs((k) => actorHasPermission(actor, k)) ? pos : stripPrFromPos(pos);
      return NextResponse.json(canViewCosts ? prSafe : maskPoCosts(prSafe));
    }

    if (view === "grns") {
      const grns = await ProcurementService.getGoodsReceipts();
      return NextResponse.json(canViewCosts ? grns : maskCostsDeep(grns));
    }

    if (view === "invoices") {
      const invoices = await ProcurementService.getSupplierInvoices();
      return NextResponse.json(canViewCosts ? invoices : maskInvoiceCosts(invoices));
    }

    if (view === "reports") {
      const reports = await ProcurementService.getProcurementReports();
      const actorCanViewPrs = canViewPrs((k) => actorHasPermission(actor, k));
      const prSafe = actorCanViewPrs
        ? reports
        : {
            ...reports,
            kpi: { ...reports.kpi, pendingPrsCount: 0 },
            reports: {
              ...reports.reports,
              pendingRequisitions: [],
              purchaseCycleTime: (reports.reports.purchaseCycleTime || []).map((r: any) => ({ ...r, prNumber: null })),
            },
          };
      if (!canViewCosts) {
        return NextResponse.json({
          ...prSafe,
          kpi: { ...prSafe.kpi, totalSpend: null, masked: true },
          reports: maskCostsDeep({
            ...prSafe.reports,
            vendorWiseSpend: [],
            priceVarianceAnalysis: [],
          }),
        });
      }
      return NextResponse.json(prSafe);
    }

    const [vendors, prs, rfqs, pos, grns, invoices, reportsData, products, employees, jobs, projects] = await Promise.all([
      ProcurementService.getVendors(),
      ProcurementService.getPurchaseRequisitions(),
      ProcurementService.getRfqs(),
      ProcurementService.getPurchaseOrders(),
      ProcurementService.getGoodsReceipts(),
      ProcurementService.getSupplierInvoices(),
      ProcurementService.getProcurementReports(),
      prisma.product.findMany({ select: { id: true, name: true, sku: true, costPrice: true, unit: true, stockQuantity: true } }),
      prisma.employee.findMany({
        where: { status: "Active" },
        select: { id: true, name: true, role: true, department: true },
        orderBy: { name: "asc" },
      }),
      prisma.job.findMany({
        where: { status: { notIn: ["Verified", "Cancelled"] } },
        select: {
          id: true,
          jobNumber: true,
          jobType: true,
          customer: { select: { name: true, addressText: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      prisma.project.findMany({
        where: { status: { notIn: ["completed"] } },
        select: {
          id: true,
          projectNumber: true,
          name: true,
          status: true,
          customer: { select: { name: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 200,
      }),
    ]);

    // Product stock shown for ordering decisions is LEDGER-DERIVED
    // (FIX-ALL #1); the counter rides along as counterStockQuantity.
    const ledgerBalances = await InventoryService.ledgerBalances(prisma, products.map((p: any) => p.id));
    const productsWithLedgerStock = products.map((p: any) => ({
      ...p,
      counterStockQuantity: p.stockQuantity,
      stockQuantity: ledgerBalances.get(p.id) ?? 0,
    }));

    const safeProducts = canViewCosts
      ? productsWithLedgerStock
      : productsWithLedgerStock.map((p: any) => ({ ...p, costPrice: null }));

    // Rights model (2026-11-28): purchasing/procurement cannot view PRs.
    // The bootstrap payload must not carry requisitions (or their report
    // rows / KPI count) to roles without PR-view rights.
    const actorCanViewPrs = canViewPrs((k) => actorHasPermission(actor, k));
    const safeReports = actorCanViewPrs
      ? reportsData.reports
      : {
          ...reportsData.reports,
          pendingRequisitions: [],
          purchaseCycleTime: (reportsData.reports.purchaseCycleTime || []).map((r: any) => ({ ...r, prNumber: null })),
        };
    const safeRfqs = actorCanViewPrs ? rfqs : stripPrFromRfqs(rfqs);
    const safePos = actorCanViewPrs ? pos : stripPrFromPos(pos);
    const safeKpi = actorCanViewPrs
      ? reportsData.kpi
      : { ...reportsData.kpi, pendingPrsCount: 0 };

    // Pass5 fix-C: view=all must not exceed view=vendors — roles without
    // a vendor-view key (auditor/accountant/storekeeper) get no vendor
    // rows at all, not merely masked bank fields.
    const canViewVendors = ["procurement.vendor.manage", "procurement.po.create", "procurement.rfq.manage"].some((k) => actorHasPermission(actor, k));
    return NextResponse.json({
      // Deep-audit 2026-12-16 procurement #7: view=all leaked vendor bank
      // details/spend and nested invoice/PO/RFQ costs to non-cost roles;
      // maskers only nulled top-level fields. Deep-mask everything.
      vendors: !canViewVendors ? [] : canViewCosts ? vendors : maskCostsDeep(vendors),
      prs: actorCanViewPrs ? prs : [],
      rfqs: canViewCosts ? safeRfqs : maskRfqCosts(safeRfqs),
      pos: canViewCosts ? safePos : maskPoCosts(safePos),
      grns: canViewCosts ? grns : maskCostsDeep(grns),
      invoices: canViewCosts ? invoices : maskInvoiceCosts(invoices),
      products: safeProducts,
      employees,
      jobs,
      projects,
      kpi: canViewCosts
        ? safeKpi
        : { ...safeKpi, totalSpend: null, masked: true },
      reports: canViewCosts
        ? safeReports
        : maskCostsDeep({ ...safeReports, vendorWiseSpend: [], priceVarianceAnalysis: [] }),
      actor: { role: actor.role, name: actor.name },
    });
  } catch (err: any) {
    console.error("Procurement API GET Error:", err);
    return NextResponse.json({ error: "Failed to load procurement data. Please retry." }, { status: 500 });
  }
}

/** Rights model: roles without PR-view rights must not receive embedded PRs.
 *  Deep-audit 2026-12-16 procurement #10: prId/prItemId identifiers also
 *  leaked (only the embedded pr object was nulled). */
function stripPrFromPos(pos: any[]) {
  return pos.map((po) => ({
    ...po,
    pr: null,
    prId: null,
    items: (po.items || []).map((it: any) => ({ ...it, prItemId: null })),
  }));
}
function stripPrFromRfqs(rfqs: any[]) {
  return rfqs.map((rfq) => ({
    ...rfq,
    prLinks: (rfq.prLinks || []).map((l: any) => ({ id: l.id, rfqId: l.rfqId, prId: null, pr: null })),
    purchaseOrders: (rfq.purchaseOrders || []).map((po: any) => ({ ...po, prId: null })),
  }));
}

/**
 * Deep cost masking for roles without procurement.costs.view (#7).
 * The old maskers nulled only top-level totals, so nested supplier
 * invoices, PO items, RFQ totalQuoted, payments and vendor bank/spend
 * all leaked through view=all. Null every known cost/bank key at any
 * depth; quantities, statuses and names stay visible for operations.
 */
const COST_KEYS = new Set([
  "totalAmount", "totalQuoted", "unitCost", "lineTotal", "unitPrice",
  "billedUnitPrice", "poUnitPrice", "costPrice", "targetPrice",
  "taxAmount", "subtotal", "grossAmount", "discountAmount",
  "lineDiscountTotal", "priceVariance", "paidAmount", "whtAmount",
  "netPayable", "totalPoSpend", "totalInvoiced", "totalPaid",
  "outstandingPayable", "runningBalance", "totalSpend",
  "bankName", "bankAccountTitle", "bankAccountNumber",
]);
function maskCostsDeep(value: any): any {
  if (Array.isArray(value)) return value.map(maskCostsDeep);
  if (value && typeof value === "object") {
    if (value instanceof Date) return value;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = COST_KEYS.has(k) ? null : maskCostsDeep(v);
    }
    // Supplier payments carry their amount under plain `amount`.
    if ("supplierInvoiceId" in out && "paymentNumber" in out) out.amount = null;
    return out;
  }
  return value;
}

function maskPoCosts(pos: any[]) {
  return maskCostsDeep(pos);
}

function maskRfqCosts(rfqs: any[]) {
  return maskCostsDeep(rfqs);
}

function maskInvoiceCosts(invoices: any[]) {
  return maskCostsDeep(invoices);
}

// Client-supplied idempotency (FIX-ALL #7): vendor payments honour an
// Idempotency-Key header — a replay returns the original payment instead
// of paying the bill twice.
export async function POST(req: NextRequest) {
  const action = await peekBodyAction(req);
  if (action === "record_payment") {
    // Permission + actor/payload binding before replay (accounts D1
    // pattern): a role without payment.record must get 403, never the
    // stored payment response.
    const gated = requireProcurementPermission(req, "procurement.payment.record");
    if (gated.error) return gated.error;
    let requestHash: string | null = null;
    try {
      const body = await req.clone().json();
      requestHash = createHash("sha256").update(canonicalJson(body)).digest("hex");
    } catch {
      requestHash = null;
    }
    return withClientIdempotency(
      req,
      "POST /api/procurement:record_payment",
      gated.actor.id || null,
      () => postProcurement(req),
      { requestHash }
    );
  }
  return postProcurement(req);
}

async function postProcurement(req: NextRequest) {
  try {
    let body: any;
    try { body = await req.json(); } catch {
      return NextResponse.json({ error: "Request body must be valid JSON.", code: "INVALID_JSON" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Request body must be a JSON object with an action.", code: "INVALID_JSON" }, { status: 400 });
    }
    const { action, ...payload } = body;

    // Attachments may be managed by the requester side (pr.create) or the
    // approving manager (pr.approve) — any-of gate.
    if (action === "update_pr_attachments") {
      const gatedAny = requireAnyProcurementPermission(req, [
        "procurement.pr.create",
        "procurement.pr.approve",
      ]);
      if (gatedAny.error) return gatedAny.error;
      if (!payload.id) return missingField("id");
      if (!Array.isArray(payload.attachments)) return missingField("attachments");
      const pr = await ProcurementService.updatePrAttachments(
        payload.id,
        payload.attachments,
        { name: gatedAny.actor.name, role: gatedAny.actor.role, id: gatedAny.actor.id }
      );
      return NextResponse.json(pr);
    }

    // Cancelling an erroneous unapproved bill: its creator (invoice.create)
    // or an approver (invoice.approve) may do it.
    if (action === "cancel_supplier_invoice") {
      const gatedAny = requireAnyProcurementPermission(req, [
        "procurement.invoice.create",
        "procurement.invoice.approve",
      ]);
      if (gatedAny.error) return gatedAny.error;
      const invoiceId = payload.id ?? payload.invoiceId;
      if (!invoiceId) return missingField("id");
      const invoice = await ProcurementService.cancelSupplierInvoice(
        invoiceId,
        { name: gatedAny.actor.name, role: gatedAny.actor.role, id: gatedAny.actor.id },
        payload.reason
      );
      return NextResponse.json(invoice);
    }

    const permKey = ACTION_PERMISSION[action];
    if (!permKey) {
      return NextResponse.json({ error: `Unknown action '${action}'` }, { status: 400 });
    }

    const gated = requireProcurementPermission(req, permKey);
    if (gated.error) return gated.error;
    const actor = gated.actor;
    // Actor attribution always comes from the signed session, never the body.
    const actorName = actor.name;

    // Extra hard gate: discrepancy invoice approve requires invoice.approve (already gated),
    // but double-check when client signals discrepancy or invoice is discrepancy.
    if (action === "approve_supplier_invoice") {
      // Sibling actions address their record by `id`; accept it as well as the
      // historical `invoiceId` so both client shapes work.
      const targetInvoiceId = payload.id ?? payload.invoiceId;
      if (targetInvoiceId) {
        const inv = await prisma.supplierInvoice.findUnique({
          where: { id: targetInvoiceId },
          select: { matchStatus: true },
        });
        if (inv?.matchStatus === "discrepancy" && !actorHasPermission(actor, "procurement.invoice.approve")) {
          return NextResponse.json(
            { error: "Forbidden: discrepancy invoices require procurement.invoice.approve" },
            { status: 403 }
          );
        }
      }
    }

    switch (action) {
      case "create_vendor": {
        // The service calls `name.trim()` unguarded — a missing name used to
        // surface as a raw TypeError 500. Validate up front instead.
        if (!payload.name || !String(payload.name).trim()) return missingField("name");
        // Pass5 fix-C SoD: the approving manager must not also set the
        // vendor bank destination single-handed (create or update);
        // purchasing/admin record bank details, manager approves spend.
        if (actor.role === "manager" && ["bankName", "bankAccountTitle", "bankAccountNumber"].some((f) => payload[f] !== undefined && String(payload[f] ?? "").trim())) {
          return NextResponse.json({ error: "Segregation of duties: a manager cannot set vendor bank details. Ask purchasing or admin to record them; you approve the spend.", code: "PERMISSION_DENIED" }, { status: 403 });
        }
        const vendor = await ProcurementService.createVendor(payload, { name: actor.name, role: actor.role, id: actor.id });
        return NextResponse.json(vendor, { status: 201 });
      }

      case "update_vendor": {
        if (!payload.id) return missingField("id");
        // Pass5 fix-C SoD (see create_vendor): manager bank-detail changes
        // are refused; non-bank vendor edits stay available to the manager.
        if (actor.role === "manager" && payload.data && typeof payload.data === "object") {
          const bankFields = ["bankName", "bankAccountTitle", "bankAccountNumber"] as const;
          const touched = bankFields.filter((f) => payload.data[f] !== undefined);
          if (touched.length) {
            const current = await prisma.vendor.findUnique({ where: { id: payload.id }, select: { bankName: true, bankAccountTitle: true, bankAccountNumber: true } });
            if (!current) return NextResponse.json({ error: "Vendor not found." }, { status: 404 });
            const changed = touched.some((f) => String(payload.data[f] ?? "").trim() !== String((current as any)[f] ?? "").trim());
            if (changed) {
              return NextResponse.json({ error: "Segregation of duties: a manager cannot change vendor bank details. Ask purchasing or admin to record them; you approve the spend.", code: "PERMISSION_DENIED" }, { status: 403 });
            }
          }
        }
        const vendor = await ProcurementService.updateVendor(payload.id, payload.data, { name: actor.name, role: actor.role, id: actor.id });
        return NextResponse.json(vendor);
      }

      case "create_pr": {
        // The service calls `requestedBy.trim()` and iterates `items`
        // unguarded — missing either used to surface as a raw TypeError 500.
        // Validate up front instead.
        // requestedBy is derived from the signed actor in the service.
        if (!Array.isArray(payload.items) || payload.items.length === 0) {
          return NextResponse.json(
            { error: "At least one requisition line item is required ('items')." },
            { status: 400 }
          );
        }
        // Save & Submit also needs submit rights — creating straight into
        // the approval queue must not bypass them.
        if (payload.submit && !actorHasPermission(actor, "procurement.pr.submit")) {
          return NextResponse.json(
            {
              error: `Forbidden: role '${actor.role}' lacks permission 'procurement.pr.submit'`,
              permission: "procurement.pr.submit",
              role: actor.role,
              code: "PERMISSION_DENIED",
            },
            { status: 403 }
          );
        }
        const pr = await ProcurementService.createPurchaseRequisition({
          ...payload,
          requestedBy: actor.name,
          actorName: actor.name,
          actorRole: actor.role,
          actorId: actor.id,
        });
        return NextResponse.json(pr, { status: 201 });
      }

      case "update_pr": {
        if (!payload.id) return missingField("id");
        if (payload.submit && !actorHasPermission(actor, "procurement.pr.submit")) {
          return NextResponse.json(
            {
              error: `Forbidden: role '${actor.role}' lacks permission 'procurement.pr.submit'`,
              permission: "procurement.pr.submit",
              role: actor.role,
              code: "PERMISSION_DENIED",
            },
            { status: 403 }
          );
        }
        const pr = await ProcurementService.updatePurchaseRequisition(payload.id, {
          ...payload,
          actorName: actor.name,
          actorRole: actor.role,
          actorId: actor.id,
        });
        return NextResponse.json(pr);
      }

      case "void_pr": {
        if (!payload.id) return missingField("id");
        const pr = await ProcurementService.updateRequisitionStatus(
          payload.id,
          "void",
          actor.name,
          payload.reason,
          { role: actor.role, id: actor.id }
        );
        return NextResponse.json(pr);
      }

      case "duplicate_pr": {
        if (!payload.id) return missingField("id");
        const pr = await ProcurementService.duplicatePurchaseRequisition(payload.id, {
          name: actor.name,
          role: actor.role,
          id: actor.id,
        });
        return NextResponse.json(pr, { status: 201 });
      }

      case "submit_pr":
      case "submitted_pr": {
        if (!payload.id) return missingField("id");
        const pr = await ProcurementService.updateRequisitionStatus(payload.id, "submitted", actor.name, undefined, { role: actor.role, id: actor.id });
        return NextResponse.json(pr);
      }

      case "approve_pr":
      case "approved_pr": {
        if (!payload.id) return missingField("id");
        const pr = await ProcurementService.updateRequisitionStatus(payload.id, "approved", actor.name, undefined, { role: actor.role, id: actor.id });
        return NextResponse.json(pr);
      }

      case "reject_pr":
      case "rejected_pr": {
        if (!payload.id) return missingField("id");
        const pr = await ProcurementService.updateRequisitionStatus(
          payload.id,
          "rejected",
          actor.name,
          payload.reason,
          { role: actor.role, id: actor.id }
        );
        return NextResponse.json(pr);
      }

      case "convert_pr_to_po": {
        if (!Array.isArray(payload.prIds) || payload.prIds.length === 0) {
          return NextResponse.json(
            { error: "At least one purchase requisition is required ('prIds')." },
            { status: 400 }
          );
        }
        if (!payload.vendorId) return missingField("vendorId");
        const po = await ProcurementService.convertPrsToPo({
          prIds: payload.prIds,
          vendorId: payload.vendorId,
          poType: payload.poType,
          expectedDeliveryDate: payload.expectedDeliveryDate,
          items: payload.items,
          // Maker–checker: creator = the signed actor, never a name sent by the browser.
          actorName: actor.name,
          actorId: actor.id,
          actorRole: actor.role,
        });
        return NextResponse.json(po, { status: 201 });
      }

      case "create_rfq": {
        // The service calls `title.trim()` unguarded — a missing title used
        // to surface as a raw TypeError 500. Validate up front instead.
        if (!payload.title || !String(payload.title).trim()) return missingField("title");
        const rfq = await ProcurementService.createRfq({ ...payload, actor: { name: actor.name, role: actor.role, id: actor.id } });
        return NextResponse.json(rfq, { status: 201 });
      }

      case "submit_vendor_quote": {
        const quote = await ProcurementService.submitVendorQuote({ ...payload, actor: { name: actor.name, role: actor.role, id: actor.id } });
        return NextResponse.json(quote);
      }

      case "award_rfq": {
        if (!payload.rfqId) return missingField("rfqId");
        if (!payload.winnerVendorId) return missingField("winnerVendorId");
        // Awarding an RFQ generates a purchase order, so it must also follow
        // PO-create rights (purchasing only) — not rfq.award alone.
        if (!actorHasPermission(actor, "procurement.po.create")) {
          return NextResponse.json(
            {
              error: `Forbidden: role '${actor.role}' lacks permission 'procurement.po.create' (awarding an RFQ creates a purchase order)`,
              permission: "procurement.po.create",
              role: actor.role,
              code: "PERMISSION_DENIED",
            },
            { status: 403 }
          );
        }
        // Creator of the generated PO = the signed actor who awarded the RFQ (not a body-supplied name).
        const result = await ProcurementService.awardRfqAndGeneratePo(
          payload.rfqId,
          payload.winnerVendorId,
          actor.name,
          actor.id,
          actor.role
        );
        return NextResponse.json(result);
      }

      case "create_po": {
        // The service iterates `items` unconditionally — a missing list used
        // to surface as a raw TypeError 500. Validate up front instead.
        if (!Array.isArray(payload.items) || payload.items.length === 0) {
          return NextResponse.json(
            { error: "At least one order line item is required ('items')." },
            { status: 400 }
          );
        }
        // Segregation of duties: the creator is the logged-in user, never a name sent by the browser.
        payload.createdBy = actor.name;
        payload.createdById = actor.id;
        payload.actorName = actor.name;
        payload.actorId = actor.id;
        payload.actorRole = actor.role;
        const po = await ProcurementService.createPurchaseOrder(payload);
        return NextResponse.json(po, { status: 201 });
      }

      case "approve_po": {
        if (!payload.id) return missingField("id");
        // Approver = the logged-in user (the creator cannot approve their own PO; compared by user ID first).
        const po = await ProcurementService.approvePurchaseOrder(payload.id, actor.name, actor.id, actor.role);
        return NextResponse.json(po);
      }

      case "reject_po":
      case "rejected_po": {
        if (!payload.id) return missingField("id");
        const po = await ProcurementService.rejectPurchaseOrder(
          payload.id,
          actor.name,
          payload.reason,
          actor.id,
          actor.role
        );
        return NextResponse.json(po);
      }

      case "send_po": {
        if (!payload.id) return missingField("id");
        const po = await ProcurementService.sendPoToVendor(payload.id, actor.name, actor.id, actor.role);
        return NextResponse.json(po);
      }

      case "create_grn": {
        if (!payload.poId) return missingField("poId");
        const grn = await ProcurementService.createGoodsReceipt({
          ...payload,
          receivedBy: actor.name,
          actorRole: actor.role,
          actorId: actor.id,
        });
        return NextResponse.json(grn, { status: 201 });
      }

      case "register_serials": {
        // Non-POS serial registration against a received GRN line
        // (Pass4-10 D4): warehouse/storekeeper path while POS is hidden.
        const result = await ProcurementService.registerGrnSerials({
          grnItemId: payload.grnItemId,
          grnId: payload.grnId,
          productId: payload.productId,
          pairs: payload.pairs || payload.serials,
          location: payload.location,
          actor: { name: actor.name, role: actor.role, id: actor.id },
        });
        return NextResponse.json(result, { status: 201 });
      }

      case "create_supplier_invoice": {
        // The service iterates `items` unconditionally — a missing list used to
        // surface as a raw TypeError 500. Validate up front instead.
        if (!Array.isArray(payload.items) || payload.items.length === 0) {
          return NextResponse.json(
            { error: "At least one bill line item is required ('items')." },
            { status: 400 }
          );
        }
        // The service also calls `invoiceNumber.trim()` unguarded.
        if (!payload.invoiceNumber || !String(payload.invoiceNumber).trim()) {
          return missingField("invoiceNumber");
        }
        const invoice = await ProcurementService.createSupplierInvoice({ ...payload, actor: { name: actor.name, role: actor.role, id: actor.id } });
        return NextResponse.json(invoice, { status: 201 });
      }

      case "approve_supplier_invoice": {
        // Accept `id` (the field every sibling action uses) as well as `invoiceId`.
        const invoiceId = payload.id ?? payload.invoiceId;
        if (!invoiceId) return missingField("id");
        const invoice = await ProcurementService.approveSupplierInvoice(invoiceId, actor.name, actor.id, actor.role, payload.varianceApproved === true);
        return NextResponse.json(invoice);
      }

      case "run_three_way_match": {
        const invoiceId = payload.id ?? payload.invoiceId;
        if (!invoiceId) return missingField("id");
        const invoice = await ProcurementService.rerunThreeWayMatch(invoiceId, {
          name: actor.name, role: actor.role, id: actor.id,
        });
        return NextResponse.json(invoice);
      }

      case "record_payment": {
        if (!payload.supplierInvoiceId) return missingField("supplierInvoiceId");
        const payment = await ProcurementService.recordSupplierPayment(payload, actor.name, actor.id, actor.role);
        return NextResponse.json(payment, { status: 201 });
      }

      default:
        return NextResponse.json({ error: `Unknown action '${action}'` }, { status: 400 });
    }
  } catch (err: any) {
    console.error("Procurement API POST Error:", err);
    const message = String(err?.message || "Failed to execute procurement action");
    // Explicit business-error status from the service wins.
    if (typeof err?.status === "number" && err.status >= 400 && err.status < 500) {
      return NextResponse.json({ error: message }, { status: err.status });
    }
    // Prisma internals never leak: map known codes to clean client errors.
    if (err?.code === "P2002") {
      return NextResponse.json({ error: "This record already exists (duplicate number or name). Refresh and retry." }, { status: 409 });
    }
    if (err?.code === "P2025") {
      return NextResponse.json({ error: "Record not found." }, { status: 404 });
    }
    if (typeof err?.code === "string" && /^P20\d\d$/.test(err.code)) {
      return NextResponse.json({ error: "The request could not be completed. Check the entries and try again." }, { status: 400 });
    }
    if (/prisma|invocation|unique constraint|foreign key/i.test(message)) {
      return NextResponse.json({ error: "The request could not be completed. Check the entries and try again." }, { status: 400 });
    }
    let status = 500;
    if (/segregation of duties/i.test(message) || /forbidden|not allowed/i.test(message)) {
      status = 403;
    } else if (/not found/i.test(message)) {
      status = 404;
    } else if (/already|refresh and retry|changed while/i.test(message)) {
      status = 409;
    } else if (
      /must be|is required|choose |at least one|no longer|over-receive|over receive|approved_for_payment|switched off|exceed|negative|fully paid|invalid|at most|too large|does not belong|do not belong|duplicate/i.test(
        message
      ) ||
      /cannot/.test(message)
    ) {
      status = 400;
    }
    return NextResponse.json(
      { error: status === 500 ? "Failed to execute procurement action. Please retry." : message },
      { status }
    );
  }
}
