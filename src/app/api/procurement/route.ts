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
import { withClientIdempotency, peekBodyAction } from "@/lib/idempotency";
import { prisma } from "@/lib/prisma";
import {
  requireProcurementPermission,
  requireAnyProcurementPermission,
  actorHasPermission,
} from "@/lib/auth/erpActor";
import { canViewPrs, PR_VIEW_PERMISSIONS } from "@/lib/procurement/prRules";
import {
  BranchAccessError,
  assertDocumentInScope,
  assertPaymentAccountBranch,
  assertSameBranch,
  branchScopeSummary,
  branchWhere,
  buildBranchReports,
  filterRowsByBranch,
  modelHasBranchColumn,
  resolveProcurementBranchScope,
  scrubNestedDocuments,
  stampBranchId,
  stampCreatedDocument,
  type ProcurementBranchScope,
} from "@/lib/procurement/branchScope";

/**
 * Multi-branch (slice 09): rights model unchanged, now enforced within the
 * actor's branch scope. Super Admin may pick a branch / "all" (x-branch-id
 * header or wms_branch cookie); branch users are locked to their branch
 * (+ UserBranchAccess grants). Cross-branch document access is a 403.
 * Vendors/products are shared masters. See lib/procurement/branchScope.ts.
 */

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
  create_supplier_invoice: "procurement.invoice.create",
  approve_supplier_invoice: "procurement.invoice.approve",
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
    const scope = await resolveProcurementBranchScope(req, actor as any);

    if (view === "counts") {
      // Branch-scoped counts (vendors are a shared master). Pre-migration
      // (no branchId column) every document is Main, so a non-Main scope
      // counts zero instead of leaking Main totals.
      const bw = branchWhere(scope);
      const scopedCount = async (model: string, where: any) => {
        if (scope.mode === "all") return (prisma as any)[model].count({ where });
        if (!(await modelHasBranchColumn(model))) return scope.includesMain ? (prisma as any)[model].count({ where }) : 0;
        return (prisma as any)[model].count({ where: { AND: [where, bw] } });
      };
      const [pendingPrs, activeVendors, openPos, openRfqs, pendingGrns, submittedPrs, draftPos, pendingInvoices] = await Promise.all([
        scopedCount("purchaseRequisition", { status: "submitted" }),
        prisma.vendor.count({ where: { status: "Active" } }),
        scopedCount("purchaseOrder", { status: { in: ["approved", "sent_to_vendor", "partially_received", "sent"] } }),
        scopedCount("requestForQuotation", { status: { notIn: ["awarded", "cancelled", "closed"] } }),
        scopedCount("goodsReceipt", { supplierInvoices: { none: {} } }),
        scopedCount("purchaseRequisition", { status: "submitted" }),
        scopedCount("purchaseOrder", { status: "draft" }),
        scopedCount("supplierInvoice", { matchStatus: { in: ["pending_match", "matched", "discrepancy"] } }),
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
        branchScope: branchScopeSummary(scope),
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
      const entityModel: Record<string, any> = {
        PurchaseRequisition: "purchaseRequisition",
        PurchaseOrder: "purchaseOrder",
        RequestForQuotation: "requestForQuotation",
        GoodsReceipt: "goodsReceipt",
        SupplierInvoice: "supplierInvoice",
      };
      if (entityModel[entityType]) {
        await assertDocumentInScope(scope, entityModel[entityType], entityId);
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
      return NextResponse.json(vendors);
    }

    if (view === "prs") {
      const prs = filterRowsByBranch(scope, await ProcurementService.getPurchaseRequisitions({
        status: searchParams.get("status") || undefined,
        priority: searchParams.get("priority") || undefined,
      }) as any[]);
      return NextResponse.json(await scrubNestedDocuments(scope, prs));
    }

    if (view === "rfqs") {
      const rfqs = await scrubNestedDocuments(scope, filterRowsByBranch(scope, await ProcurementService.getRfqs() as any[]));
      const prSafe = canViewPrs((k) => actorHasPermission(actor, k)) ? rfqs : stripPrFromRfqs(rfqs);
      return NextResponse.json(canViewCosts ? prSafe : maskRfqCosts(prSafe));
    }

    if (view === "pos") {
      const pos = await scrubNestedDocuments(scope, filterRowsByBranch(scope, await ProcurementService.getPurchaseOrders({
        status: searchParams.get("status") || undefined,
        poType: searchParams.get("poType") || undefined,
      }) as any[]));
      const prSafe = canViewPrs((k) => actorHasPermission(actor, k)) ? pos : stripPrFromPos(pos);
      return NextResponse.json(canViewCosts ? prSafe : maskPoCosts(prSafe));
    }

    if (view === "grns") {
      const grns = filterRowsByBranch(scope, await ProcurementService.getGoodsReceipts() as any[]);
      return NextResponse.json(await scrubNestedDocuments(scope, grns));
    }

    if (view === "invoices") {
      const invoices = await scrubNestedDocuments(scope, filterRowsByBranch(scope, await ProcurementService.getSupplierInvoices() as any[]));
      return NextResponse.json(canViewCosts ? invoices : maskInvoiceCosts(invoices));
    }

    if (view === "reports") {
      const reports = scope.mode === "all"
        ? await ProcurementService.getProcurementReports()
        : await scopedReports(scope);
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
          reports: { ...prSafe.reports, vendorWiseSpend: [], priceVarianceAnalysis: [] },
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
      scope.mode === "all" ? ProcurementService.getProcurementReports() : Promise.resolve(null),
      prisma.product.findMany({ select: { id: true, name: true, sku: true, costPrice: true, unit: true, stockQuantity: true } }),
      (async () => {
        const withBranch = await modelHasBranchColumn("employee");
        return (prisma as any).employee.findMany({
          where: { status: "Active" },
          select: { id: true, name: true, role: true, department: true, ...(withBranch ? { branchId: true } : {}) },
          orderBy: { name: "asc" },
        });
      })(),
      (async () => {
        const withBranch = await modelHasBranchColumn("job");
        return (prisma as any).job.findMany({
          where: { status: { notIn: ["Verified", "Cancelled"] } },
          select: {
            id: true,
            jobNumber: true,
            jobType: true,
            ...(withBranch ? { branchId: true } : {}),
            customer: { select: { name: true, addressText: true } },
          },
          orderBy: { createdAt: "desc" },
          take: 100,
        });
      })(),
      (async () => {
        const withBranch = await modelHasBranchColumn("project");
        return (prisma as any).project.findMany({
          where: { status: { notIn: ["completed"] } },
          select: {
            id: true,
            projectNumber: true,
            name: true,
            status: true,
            ...(withBranch ? { branchId: true } : {}),
            customer: { select: { name: true } },
          },
          orderBy: { createdAt: "desc" },
          take: 200,
        });
      })(),
    ]);

    // Branch scope: filter every document list (and the branch-owned
    // employee/job/project pickers) and scrub nested cross-branch docs.
    // Vendors/products are shared masters and stay unfiltered.
    const [fPrs, fRfqs, fPos, fGrns, fInvoices] = await Promise.all([
      scrubNestedDocuments(scope, filterRowsByBranch(scope, prs as any[])),
      scrubNestedDocuments(scope, filterRowsByBranch(scope, rfqs as any[])),
      scrubNestedDocuments(scope, filterRowsByBranch(scope, pos as any[])),
      scrubNestedDocuments(scope, filterRowsByBranch(scope, grns as any[])),
      scrubNestedDocuments(scope, filterRowsByBranch(scope, invoices as any[])),
    ]);
    const fEmployees = filterRowsByBranch(scope, employees as any[]);
    const fJobs = filterRowsByBranch(scope, jobs as any[]);
    const fProjects = filterRowsByBranch(scope, projects as any[]);
    const branchReports = reportsData ?? buildBranchReports({
      prs: fPrs, pos: fPos, grns: fGrns, invoices: fInvoices, vendors: vendors as any[],
    });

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
      ? branchReports.reports
      : {
          ...branchReports.reports,
          pendingRequisitions: [],
          purchaseCycleTime: (branchReports.reports.purchaseCycleTime || []).map((r: any) => ({ ...r, prNumber: null })),
        };
    const safeRfqs = actorCanViewPrs ? fRfqs : stripPrFromRfqs(fRfqs);
    const safePos = actorCanViewPrs ? fPos : stripPrFromPos(fPos);
    const safeKpi = actorCanViewPrs
      ? branchReports.kpi
      : { ...branchReports.kpi, pendingPrsCount: 0 };

    return NextResponse.json({
      vendors,
      prs: actorCanViewPrs ? fPrs : [],
      rfqs: canViewCosts ? safeRfqs : maskRfqCosts(safeRfqs),
      pos: canViewCosts ? safePos : maskPoCosts(safePos),
      grns: fGrns,
      invoices: canViewCosts ? fInvoices : maskInvoiceCosts(fInvoices),
      products: safeProducts,
      employees: fEmployees,
      jobs: fJobs,
      projects: fProjects,
      branchScope: branchScopeSummary(scope),
      kpi: canViewCosts
        ? safeKpi
        : { ...safeKpi, totalSpend: null, masked: true },
      reports: canViewCosts
        ? safeReports
        : { ...safeReports, vendorWiseSpend: [], priceVarianceAnalysis: [] },
      actor: { role: actor.role, name: actor.name },
    });
  } catch (err: any) {
    if (err instanceof BranchAccessError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status || 403 });
    }
    console.error("Procurement API GET Error:", err);
    return NextResponse.json({ error: "Failed to load procurement data. Please retry." }, { status: 500 });
  }
}

/** Reports recomputed from branch-filtered rows for a locked scope. */
async function scopedReports(scope: ProcurementBranchScope) {
  const [prs, pos, grns, invoices, vendors] = await Promise.all([
    ProcurementService.getPurchaseRequisitions(),
    ProcurementService.getPurchaseOrders(),
    ProcurementService.getGoodsReceipts(),
    ProcurementService.getSupplierInvoices(),
    ProcurementService.getVendors(),
  ]);
  const [fPrs, fPos, fGrns, fInvoices] = await Promise.all([
    scrubNestedDocuments(scope, filterRowsByBranch(scope, prs as any[])),
    scrubNestedDocuments(scope, filterRowsByBranch(scope, pos as any[])),
    scrubNestedDocuments(scope, filterRowsByBranch(scope, grns as any[])),
    scrubNestedDocuments(scope, filterRowsByBranch(scope, invoices as any[])),
  ]);
  return buildBranchReports({ prs: fPrs, pos: fPos, grns: fGrns, invoices: fInvoices, vendors: vendors as any[] });
}

/** Rights model: roles without PR-view rights must not receive embedded PRs. */
function stripPrFromPos(pos: any[]) {
  return pos.map((po) => ({ ...po, pr: null }));
}
function stripPrFromRfqs(rfqs: any[]) {
  return rfqs.map((rfq) => ({
    ...rfq,
    prLinks: (rfq.prLinks || []).map((l: any) => ({ id: l.id, rfqId: l.rfqId, pr: null })),
  }));
}

function maskPoCosts(pos: any[]) {
  return pos.map((po) => ({
    ...po,
    totalAmount: null,
    whtAmount: null,
    netPayable: null,
    items: (po.items || []).map((it: any) => ({ ...it, unitCost: null, lineTotal: null })),
  }));
}

function maskRfqCosts(rfqs: any[]) {
  return rfqs.map((rfq) => ({
    ...rfq,
    vendors: (rfq.vendors || []).map((v: any) => ({
      ...v,
      quotationItems: (v.quotationItems || []).map((qi: any) => ({
        ...qi,
        unitPrice: null,
        lineTotal: null,
      })),
    })),
  }));
}

function maskInvoiceCosts(invoices: any[]) {
  return invoices.map((inv) => ({
    ...inv,
    subtotal: null,
    taxAmount: null,
    totalAmount: null,
    priceVariance: null,
    paidAmount: null,
    items: (inv.items || []).map((it: any) => ({ ...it, unitPrice: null, lineTotal: null })),
  }));
}

// Client-supplied idempotency (FIX-ALL #7): vendor payments honour an
// Idempotency-Key header — a replay returns the original payment instead
// of paying the bill twice.
export async function POST(req: NextRequest) {
  const action = await peekBodyAction(req);
  if (action === "record_payment") {
    return withClientIdempotency(req, "POST /api/procurement:record_payment", null, () => postProcurement(req));
  }
  return postProcurement(req);
}

async function postProcurement(req: NextRequest) {
  try {
    const body = await req.json();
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
      const attachScope = await resolveProcurementBranchScope(req, gatedAny.actor as any);
      await assertDocumentInScope(attachScope, "purchaseRequisition", payload.id);
      const pr = await ProcurementService.updatePrAttachments(
        payload.id,
        payload.attachments,
        { name: gatedAny.actor.name, role: gatedAny.actor.role, id: gatedAny.actor.id }
      );
      return NextResponse.json(pr);
    }

    const permKey = ACTION_PERMISSION[action];
    if (!permKey) {
      return NextResponse.json({ error: `Unknown action '${action}'` }, { status: 400 });
    }

    const gated = requireProcurementPermission(req, permKey);
    if (gated.error) return gated.error;
    const actor = gated.actor;
    const scope = await resolveProcurementBranchScope(req, actor as any);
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
        const vendor = await ProcurementService.createVendor(payload, { name: actor.name, role: actor.role, id: actor.id });
        return NextResponse.json(vendor, { status: 201 });
      }

      case "update_vendor": {
        if (!payload.id) return missingField("id");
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
        const prBranchId = stampBranchId(scope, payload.branchId);
        const pr = await stampCreatedDocument("purchaseRequisition", await ProcurementService.createPurchaseRequisition({
          ...payload,
          branchId: prBranchId,
          requestedBy: actor.name,
          actorName: actor.name,
          actorRole: actor.role,
          actorId: actor.id,
        } as any), prBranchId);
        return NextResponse.json(pr, { status: 201 });
      }

      case "update_pr": {
        if (!payload.id) return missingField("id");
        const existingPrBranch = await assertDocumentInScope(scope, "purchaseRequisition", payload.id);
        if (payload.branchId && existingPrBranch && payload.branchId !== existingPrBranch) {
          throw new BranchAccessError("A purchase requisition cannot be moved to another branch.");
        }
        payload.branchId = existingPrBranch;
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
        await assertDocumentInScope(scope, "purchaseRequisition", payload.id);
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
        const sourceBranch = await assertDocumentInScope(scope, "purchaseRequisition", payload.id);
        const pr = await stampCreatedDocument("purchaseRequisition", await ProcurementService.duplicatePurchaseRequisition(payload.id, {
          name: actor.name,
          role: actor.role,
          id: actor.id,
        }), sourceBranch ?? stampBranchId(scope));
        return NextResponse.json(pr, { status: 201 });
      }

      case "submit_pr":
      case "submitted_pr": {
        if (!payload.id) return missingField("id");
        await assertDocumentInScope(scope, "purchaseRequisition", payload.id);
        const pr = await ProcurementService.updateRequisitionStatus(payload.id, "submitted", actor.name, undefined, { role: actor.role, id: actor.id });
        return NextResponse.json(pr);
      }

      case "approve_pr":
      case "approved_pr": {
        if (!payload.id) return missingField("id");
        await assertDocumentInScope(scope, "purchaseRequisition", payload.id);
        const pr = await ProcurementService.updateRequisitionStatus(payload.id, "approved", actor.name, undefined, { role: actor.role, id: actor.id });
        return NextResponse.json(pr);
      }

      case "reject_pr":
      case "rejected_pr": {
        if (!payload.id) return missingField("id");
        await assertDocumentInScope(scope, "purchaseRequisition", payload.id);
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
        const convertBranches = await Promise.all(
          payload.prIds.map((id: string) => assertDocumentInScope(scope, "purchaseRequisition", id))
        );
        const convertBranchId = assertSameBranch(convertBranches, "Purchase requisitions") ?? stampBranchId(scope, payload.branchId);
        const po = await stampCreatedDocument("purchaseOrder", await ProcurementService.convertPrsToPo({
          prIds: payload.prIds,
          vendorId: payload.vendorId,
          poType: payload.poType,
          expectedDeliveryDate: payload.expectedDeliveryDate,
          items: payload.items,
          // Maker–checker: creator = the signed actor, never a name sent by the browser.
          actorName: actor.name,
          actorId: actor.id,
          actorRole: actor.role,
          branchId: convertBranchId,
        } as any), convertBranchId);
        return NextResponse.json(po, { status: 201 });
      }

      case "create_rfq": {
        // The service calls `title.trim()` unguarded — a missing title used
        // to surface as a raw TypeError 500. Validate up front instead.
        if (!payload.title || !String(payload.title).trim()) return missingField("title");
        const rfqPrBranches = await Promise.all(
          (Array.isArray(payload.prIds) ? payload.prIds : []).map((id: string) =>
            assertDocumentInScope(scope, "purchaseRequisition", id)
          )
        );
        const rfqBranchId = assertSameBranch(rfqPrBranches, "Purchase requisitions") ?? stampBranchId(scope, payload.branchId);
        const rfq = await stampCreatedDocument("requestForQuotation", await ProcurementService.createRfq({ ...payload, branchId: rfqBranchId, actor: { name: actor.name, role: actor.role, id: actor.id } } as any), rfqBranchId);
        return NextResponse.json(rfq, { status: 201 });
      }

      case "submit_vendor_quote": {
        if (payload.rfqVendorId) {
          const rfqVendor = await (prisma as any).rfqVendor.findUnique({
            where: { id: payload.rfqVendorId },
            select: { rfqId: true },
          });
          if (rfqVendor?.rfqId) await assertDocumentInScope(scope, "requestForQuotation", rfqVendor.rfqId);
        }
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
        const awardBranchId = await assertDocumentInScope(scope, "requestForQuotation", payload.rfqId);
        // Creator of the generated PO = the signed actor who awarded the RFQ (not a body-supplied name).
        const result: any = await ProcurementService.awardRfqAndGeneratePo(
          payload.rfqId,
          payload.winnerVendorId,
          actor.name,
          actor.id,
          actor.role
        );
        // Generated PO inherits the RFQ's branch.
        const generatedPo = result?.purchaseOrder ?? result?.po ?? (result?.poNumber ? result : null);
        if (generatedPo?.id) {
          const stampedPo = await stampCreatedDocument("purchaseOrder", generatedPo, awardBranchId ?? stampBranchId(scope));
          if (result.purchaseOrder) result.purchaseOrder = stampedPo;
          else if (result.po) result.po = stampedPo;
          else Object.assign(result, stampedPo);
        }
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
        const poPrBranch = payload.prId
          ? await assertDocumentInScope(scope, "purchaseRequisition", payload.prId)
          : null;
        const poBranchId = poPrBranch ?? stampBranchId(scope, payload.branchId);
        payload.branchId = poBranchId;
        payload.createdBy = actor.name;
        payload.createdById = actor.id;
        payload.actorName = actor.name;
        payload.actorId = actor.id;
        payload.actorRole = actor.role;
        const po = await stampCreatedDocument("purchaseOrder", await ProcurementService.createPurchaseOrder(payload), poBranchId);
        return NextResponse.json(po, { status: 201 });
      }

      case "approve_po": {
        if (!payload.id) return missingField("id");
        await assertDocumentInScope(scope, "purchaseOrder", payload.id);
        // Approver = the logged-in user (the creator cannot approve their own PO; compared by user ID first).
        const po = await ProcurementService.approvePurchaseOrder(payload.id, actor.name, actor.id, actor.role);
        return NextResponse.json(po);
      }

      case "reject_po":
      case "rejected_po": {
        if (!payload.id) return missingField("id");
        await assertDocumentInScope(scope, "purchaseOrder", payload.id);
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
        await assertDocumentInScope(scope, "purchaseOrder", payload.id);
        const po = await ProcurementService.sendPoToVendor(payload.id, actor.name, actor.id, actor.role);
        return NextResponse.json(po);
      }

      case "create_grn": {
        if (!payload.poId) return missingField("poId");
        const grnBranchId = (await assertDocumentInScope(scope, "purchaseOrder", payload.poId)) ?? stampBranchId(scope, payload.branchId);
        const grn = await stampCreatedDocument("goodsReceipt", await ProcurementService.createGoodsReceipt({
          ...payload,
          branchId: grnBranchId,
          receivedBy: actor.name,
          actorRole: actor.role,
          actorId: actor.id,
        } as any), grnBranchId);
        return NextResponse.json(grn, { status: 201 });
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
        const invoiceBranches = await Promise.all([
          payload.poId ? assertDocumentInScope(scope, "purchaseOrder", payload.poId) : Promise.resolve(null),
          payload.grnId ? assertDocumentInScope(scope, "goodsReceipt", payload.grnId) : Promise.resolve(null),
          ...(Array.isArray(payload.grnIds) ? payload.grnIds : []).map((id: string) =>
            assertDocumentInScope(scope, "goodsReceipt", id)
          ),
        ]);
        const invoiceBranchId = assertSameBranch(invoiceBranches, "Purchase orders / goods receipts") ?? stampBranchId(scope, payload.branchId);
        const invoice = await stampCreatedDocument("supplierInvoice", await ProcurementService.createSupplierInvoice({ ...payload, branchId: invoiceBranchId, actor: { name: actor.name, role: actor.role, id: actor.id } } as any), invoiceBranchId);
        return NextResponse.json(invoice, { status: 201 });
      }

      case "approve_supplier_invoice": {
        // Accept `id` (the field every sibling action uses) as well as `invoiceId`.
        const invoiceId = payload.id ?? payload.invoiceId;
        if (!invoiceId) return missingField("id");
        await assertDocumentInScope(scope, "supplierInvoice", invoiceId);
        const invoice = await ProcurementService.approveSupplierInvoice(invoiceId, actor.name, actor.id, actor.role, payload.varianceApproved === true);
        return NextResponse.json(invoice);
      }

      case "record_payment": {
        if (!payload.supplierInvoiceId) return missingField("supplierInvoiceId");
        const paymentBranchId = (await assertDocumentInScope(scope, "supplierInvoice", payload.supplierInvoiceId)) ?? stampBranchId(scope, payload.branchId);
        if (payload.bankAccountId) {
          // Paying from another branch's cash/bank account is cross-branch.
          await assertPaymentAccountBranch(scope, payload.bankAccountId, paymentBranchId);
        }
        payload.branchId = paymentBranchId;
        const payment = await stampCreatedDocument("supplierPayment", await ProcurementService.recordSupplierPayment(payload, actor.name, actor.id, actor.role), paymentBranchId);
        return NextResponse.json(payment, { status: 201 });
      }

      default:
        return NextResponse.json({ error: `Unknown action '${action}'` }, { status: 400 });
    }
  } catch (err: any) {
    console.error("Procurement API POST Error:", err);
    const message = String(err?.message || "Failed to execute procurement action");
    // Explicit business-error status from the service wins.
    if (err instanceof BranchAccessError) {
      return NextResponse.json({ error: message, code: err.code }, { status: err.status || 403 });
    }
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
