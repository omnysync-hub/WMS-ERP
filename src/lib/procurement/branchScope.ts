/**
 * Multi-branch scoping for procurement (slice 09, 2026-12-15).
 *
 * Ownership note: ProcurementService (src/lib/services/) is outside this
 * slice, so branch isolation is enforced at the API boundary here, on top
 * of the core scope from src/lib/branch/branchContext.ts (slice 02):
 *  - reads: service rows are filtered to the selected branch and any
 *    nested cross-branch document (PR inside a PO, GRN inside a PR, ...)
 *    is scrubbed out before the payload leaves the route;
 *  - writes: every referenced document (PR/RFQ/PO/GRN/invoice/payment
 *    parent) is branch-checked BEFORE the service runs (against the
 *    actor's full granted set, per core semantics), and a newly created
 *    document is stamped with its branch immediately after the service
 *    creates it (the service does not accept branchId yet — see
 *    stampCreatedDocument; coordinator integration should move the stamp
 *    into the service create transactions).
 *
 * Rights model is unchanged and now applies within branch: PRs by
 * storekeepers, POs by purchasing, manager approves, PRs hidden from
 * purchasing. Vendors/products are shared masters (no branchId).
 * Documents with branchId=null are Main Branch (legacy) documents.
 */
import { prisma } from "@/lib/prisma";

/** Dynamic delegate access (model name is a runtime string). */
const db = prisma as any;
import {
  BranchAccessError,
  branchWhere as coreBranchWhere,
  canAccessBranch,
  listBranchesForActor,
  resolveBranchScope,
  stampBranchId as coreStampBranchId,
  type BranchScope,
} from "@/lib/branch/branchContext";

export { BranchAccessError };

export interface BranchInfo {
  id: string;
  code: string;
  name: string;
  isMain: boolean;
  isActive: boolean;
}

export interface ProcurementBranchScope {
  /** Core scope (slice 02) — authoritative for access checks/stamping. */
  core: BranchScope;
  /** "all" = Super Admin consolidated view; "branches" = selected branch. */
  mode: "all" | "branches";
  isSuperAdmin: boolean;
  isBranchAdmin: boolean;
  homeBranchId: string | null;
  mainBranchId: string | null;
  /** Branch ids list queries are filtered to (selected branch only). */
  listBranchIds: string[];
  /** True when null-branchId (legacy/Main) documents are in list scope. */
  includesMain: boolean;
  /** The single branch the actor is currently working in, if narrowed. */
  activeBranchId: string | null;
  branches: BranchInfo[];
  /** Human label for the UI ("All branches", "Lahore (LHR-01)", ...). */
  label: string;
}

type ActorLike = {
  id?: string;
  role?: string;
  branchId?: string | null;
  isSuperAdmin?: boolean;
};

export async function resolveProcurementBranchScope(
  req: { headers: { get(name: string): string | null } },
  actor: ActorLike
): Promise<ProcurementBranchScope> {
  const core = await resolveBranchScope(req as any, {
    id: actor.id || "anonymous",
    role: actor.role || "anonymous",
    branchId: actor.branchId ?? null,
    isSuperAdmin: actor.isSuperAdmin,
  });
  let branches: BranchInfo[] = [];
  try {
    branches = (await listBranchesForActor({
      id: actor.id || "anonymous",
      role: actor.role || "anonymous",
      branchId: actor.branchId ?? null,
      isSuperAdmin: actor.isSuperAdmin,
    })) as BranchInfo[];
  } catch {
    branches = [];
  }
  const mode = core.mode === "all" ? "all" : "branches";
  const activeBranchId = core.mode === "one" ? core.branchId : null;
  const includesMain =
    mode === "all" ||
    (core.mainBranchId != null && activeBranchId === core.mainBranchId) ||
    (core.mainBranchId == null && activeBranchId == null);
  const active = activeBranchId ? branches.find((b) => b.id === activeBranchId) : null;
  return {
    core,
    mode,
    isSuperAdmin: core.isSuperAdmin,
    isBranchAdmin: core.isBranchAdmin,
    homeBranchId: core.homeBranchId,
    mainBranchId: core.mainBranchId ?? null,
    listBranchIds: activeBranchId ? [activeBranchId] : [],
    includesMain,
    activeBranchId,
    branches,
    label:
      mode === "all"
        ? branches.length
          ? "All branches"
          : "Main Branch"
        : active
          ? `${active.name} (${active.code})`
          : "Main Branch",
  };
}

/** Effective branch of a document: null/undefined branchId = Main Branch. */
export function effectiveBranchId(
  scope: ProcurementBranchScope,
  docBranchId: string | null | undefined
): string | null {
  return docBranchId ?? scope.mainBranchId;
}

/** List-view check: is this document in the selected branch? */
export function scopeAllowsBranchId(
  scope: ProcurementBranchScope,
  docBranchId: string | null | undefined
): boolean {
  if (scope.mode === "all") return true;
  if (docBranchId == null) return scope.includesMain;
  return scope.listBranchIds.includes(docBranchId);
}

/** Document-access check: full granted set (core semantics), not just the
 *  currently selected branch. */
export function accessAllowsBranchId(
  scope: ProcurementBranchScope,
  docBranchId: string | null | undefined
): boolean {
  return canAccessBranch(scope.core, docBranchId);
}

export function assertScopeAllowsBranchId(
  scope: ProcurementBranchScope,
  docBranchId: string | null | undefined,
  documentLabel: string
): void {
  if (!accessAllowsBranchId(scope, docBranchId)) {
    throw new BranchAccessError(
      `${documentLabel} belongs to another branch and cannot be accessed from ${scope.label}.`
    );
  }
}

/**
 * Branch to stamp on a newly created document. Delegates to the core
 * stampBranchId (branch user forced to an allowed branch, Super Admin in
 * "all" mode defaults to Main), resolving a branch code to its id and
 * refusing inactive branches as create targets.
 */
export function stampBranchId(
  scope: ProcurementBranchScope,
  requested?: string | null
): string | null {
  // Pre-migration / no branches seeded yet: legacy null (= Main) stamp,
  // matching core resolveBranchScope's unscoped fallback.
  if (scope.branches.length === 0 && !scope.mainBranchId) return null;
  let wanted = requested || null;
  if (wanted) {
    const target = scope.branches.find(
      (b) => b.id === wanted || b.code.toLowerCase() === String(wanted).toLowerCase()
    );
    if (target) {
      if (!target.isActive) throw new BranchAccessError(`Branch '${target.name}' is inactive.`);
      wanted = target.id;
    }
    // Unknown id: core access check + FK reject it cleanly.
  }
  return coreStampBranchId(scope.core, wanted);
}

/** Prisma where-fragment for branch-scoped counts/queries (core). */
export function branchWhere(scope: ProcurementBranchScope): Record<string, any> {
  return coreBranchWhere(scope.core) as Record<string, any>;
}

/** Keep only rows in scope (rows without a branchId key are legacy/Main). */
export function filterRowsByBranch<T extends Record<string, any>>(
  scope: ProcurementBranchScope,
  rows: T[] | null | undefined
): T[] {
  if (!rows) return [];
  if (scope.mode === "all") return rows;
  return rows.filter((r) => scopeAllowsBranchId(scope, r?.branchId ?? null));
}

const columnKnown = new Set<string>();
/** Does this Prisma model already have the branchId column? (migration-safe) */
export async function modelHasBranchColumn(model: string): Promise<boolean> {
  if (columnKnown.has(model)) return true;
  if (!db[model]?.findFirst) return false;
  try {
    await db[model].findFirst({ select: { branchId: true } });
    columnKnown.add(model);
    return true;
  } catch {
    return false;
  }
}

export type ProcurementDocModel =
  | "purchaseRequisition"
  | "requestForQuotation"
  | "purchaseOrder"
  | "goodsReceipt"
  | "supplierInvoice"
  | "supplierPayment"
  | "account";

const DOC_LABEL: Record<string, string> = {
  purchaseRequisition: "This purchase requisition",
  requestForQuotation: "This RFQ",
  purchaseOrder: "This purchase order",
  goodsReceipt: "This goods receipt",
  supplierInvoice: "This supplier invoice",
  supplierPayment: "This supplier payment",
  account: "This account",
};

/**
 * Load a document's branch and assert the actor may touch it.
 * Returns the document's effective branchId (for stamping children), or
 * null when the document does not exist (the service then produces its
 * own clean not-found error) / pre-migration Main.
 */
export async function assertDocumentInScope(
  scope: ProcurementBranchScope,
  model: ProcurementDocModel,
  id: string | null | undefined
): Promise<string | null> {
  if (!id) return null;
  if (!(await modelHasBranchColumn(model))) {
    // No branchId column yet: every document is a legacy Main document.
    assertScopeAllowsBranchId(scope, null, DOC_LABEL[model]);
    return scope.mainBranchId;
  }
  const row = await db[model].findUnique({ where: { id }, select: { branchId: true } });
  if (!row) return null;
  assertScopeAllowsBranchId(scope, row.branchId ?? null, DOC_LABEL[model]);
  return effectiveBranchId(scope, row.branchId ?? null);
}

/**
 * Supplier-payment bank account check. The client sends an account CODE
 * (e.g. "11103") or id, and core cash/bank codes are identical in every
 * branch — so resolve all matches and require one belonging to the
 * invoice's branch. Paying a branch's bill from another branch's cash is
 * a cross-branch movement and is blocked. No match = the service's own
 * clean not-found error. (Integration: the service must also resolve the
 * account within branch, not findFirst by code across branches.)
 */
export async function assertPaymentAccountBranch(
  scope: ProcurementBranchScope,
  bankAccountId: string,
  expectedBranchId: string | null
): Promise<void> {
  if (!(await modelHasBranchColumn("account"))) {
    assertScopeAllowsBranchId(scope, null, DOC_LABEL.account);
    return;
  }
  const rows = await db.account.findMany({
    where: { OR: [{ code: String(bankAccountId) }, { id: String(bankAccountId) }] },
    select: { branchId: true },
  });
  if (!rows.length) return;
  const ok = rows.some((r: any) => {
    const eff = effectiveBranchId(scope, r.branchId ?? null);
    return accessAllowsBranchId(scope, r.branchId ?? null) &&
      (!expectedBranchId || !eff || eff === expectedBranchId);
  });
  if (!ok) {
    throw new BranchAccessError(
      "This cash/bank account belongs to another branch. Choose an account of the invoice's branch."
    );
  }
}

/** All referenced documents must share one branch; returns that branch. */
export function assertSameBranch(
  branchIds: (string | null)[],
  documentLabel: string
): string | null {
  const distinct = Array.from(new Set(branchIds.filter(Boolean) as string[]));
  if (distinct.length > 1) {
    throw new BranchAccessError(
      `${documentLabel} from different branches cannot be combined into one document.`
    );
  }
  return distinct[0] ?? null;
}

/**
 * Stamp a just-created document with its branch. ProcurementService does
 * not accept branchId yet (outside this slice), so the route stamps right
 * after creation; a created row that already carries the right branchId
 * (once the service learns to stamp in-transaction) is left untouched.
 * Pre-migration rows have no branchId key and are skipped. A failed stamp
 * throws loudly — an unstamped document would silently belong to Main.
 */
export async function stampCreatedDocument<T extends Record<string, any>>(
  model: ProcurementDocModel,
  created: T,
  branchId: string | null
): Promise<T> {
  if (!created || !branchId) return created;
  if (!("branchId" in created)) return created; // pre-migration schema
  if (created.branchId === branchId) return created;
  await db[model].update({ where: { id: created.id }, data: { branchId } });
  return { ...created, branchId };
}

const NESTED_DOC_MODELS: { key: string; model: ProcurementDocModel }[] = [
  { key: "prNumber", model: "purchaseRequisition" },
  { key: "rfqNumber", model: "requestForQuotation" },
  { key: "poNumber", model: "purchaseOrder" },
  { key: "grnNumber", model: "goodsReceipt" },
  { key: "referenceNumber", model: "supplierInvoice" },
  { key: "paymentNumber", model: "supplierPayment" },
];

/**
 * Remove nested cross-branch documents from a payload (e.g. the PO list
 * nested inside a PR row uses a narrow select without branchId, so branch
 * is resolved through id->branchId maps). Objects whose branch cannot be
 * determined are left alone only when they carry no document number.
 */
const scrubMapsCache = new WeakMap<ProcurementBranchScope, Promise<Map<string, Map<string, string | null>>>>();

export async function scrubNestedDocuments<T>(scope: ProcurementBranchScope, payload: T): Promise<T> {
  if (scope.mode === "all" || payload == null) return payload;
  // One id->branchId map set per request scope, reused across list scrubs.
  let mapsPromise = scrubMapsCache.get(scope);
  if (!mapsPromise) {
    mapsPromise = (async () => {
      const maps = new Map<string, Map<string, string | null>>();
      for (const { model } of NESTED_DOC_MODELS) {
        if (await modelHasBranchColumn(model)) {
          try {
            const rows = await db[model].findMany({ select: { id: true, branchId: true } });
            maps.set(model, new Map(rows.map((r: any) => [r.id, r.branchId ?? null])));
          } catch {
            /* leave unmapped; branchId-key check below still applies */
          }
        }
      }
      return maps;
    })();
    scrubMapsCache.set(scope, mapsPromise);
  }
  const maps = await mapsPromise;
  const docBranch = (obj: Record<string, any>): { isDoc: boolean; branchId: string | null } => {
    for (const { key, model } of NESTED_DOC_MODELS) {
      if (key in obj && obj.id) {
        if ("branchId" in obj) return { isDoc: true, branchId: obj.branchId ?? null };
        const map = maps.get(model);
        if (map?.has(obj.id)) return { isDoc: true, branchId: map.get(obj.id) ?? null };
        return { isDoc: true, branchId: null }; // unknown id = legacy/Main
      }
    }
    return { isDoc: false, branchId: null };
  };
  const walk = (value: any): any => {
    if (Array.isArray(value)) {
      return value
        .map(walk)
        .filter((v) => v !== undefined);
    }
    if (value && typeof value === "object" && !(value instanceof Date)) {
      const { isDoc, branchId } = docBranch(value);
      if (isDoc && !scopeAllowsBranchId(scope, branchId)) return undefined;
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(value)) {
        const walked = walk(v);
        out[k] = walked === undefined ? null : walked;
      }
      return out;
    }
    return value;
  };
  return walk(payload);
}

/**
 * Branch-filtered procurement reports. The service report aggregates over
 * every branch, so for a locked scope the same definitions are recomputed
 * from branch-filtered rows (status sets mirror ProcurementService).
 */
export function buildBranchReports(input: {
  prs: any[];
  pos: any[];
  grns: any[];
  invoices: any[];
  vendors: any[];
}) {
  const { prs, pos, grns, invoices, vendors } = input;
  const today = new Date();
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const PO_SPEND_STATUSES = ["approved", "sent", "sent_to_vendor", "partially_received", "fully_received", "closed"];

  const pendingPrs = prs.filter((p) =>
    ["draft", "submitted", "approved", "partially_converted"].includes(p.status)
  );
  const openPos = pos.filter((p) =>
    ["approved", "sent_to_vendor", "partially_received"].includes(p.status)
  );
  const overdueDeliveries = pos.filter(
    (p) =>
      ["draft", "approved", "sent_to_vendor", "partially_received"].includes(p.status) &&
      p.expectedDeliveryDate &&
      new Date(p.expectedDeliveryDate) < today
  );
  const grnPendingInvoice = grns.filter(
    (g) =>
      !g.supplierInvoices?.length ||
      g.supplierInvoices.every((inv: any) => inv.matchStatus === "pending_match")
  );

  let globalSpend = 0;
  const vendorSpendList = vendors.map((v) => {
    const spendPos = pos.filter(
      (po) => po.vendorId === v.id && PO_SPEND_STATUSES.includes(po.status)
    );
    const poTotal = round2(spendPos.reduce((s, po) => s + (po.totalAmount || 0), 0));
    const approvedBills = invoices.filter(
      (inv) => inv.vendorId === v.id && ["approved_for_payment", "paid"].includes(inv.matchStatus)
    );
    const invoicedTotal = round2(approvedBills.reduce((s, inv) => s + (inv.totalAmount || 0), 0));
    const paidTotal = round2(approvedBills.reduce((s, inv) => s + (inv.paidAmount || 0), 0));
    globalSpend += poTotal;
    return {
      vendorId: v.id,
      vendorCode: v.vendorCode,
      vendorName: v.name,
      category: v.category,
      status: v.status,
      paymentTerms: v.paymentTerms,
      orderCount: spendPos.length,
      totalPoAmount: poTotal,
      totalInvoiced: invoicedTotal,
      totalPaid: paidTotal,
      outstanding: invoicedTotal - paidTotal,
    };
  }).map((v) => ({
    ...v,
    spendSharePercent: globalSpend > 0 ? Math.round((v.totalPoAmount / globalSpend) * 1000) / 10 : 0,
  })).sort((a, b) => b.totalPoAmount - a.totalPoAmount);

  const priceVarianceAnalysis = invoices
    .flatMap((inv) =>
      (inv.items || [])
        .filter((it: any) => it.variance)
        .map((it: any) => {
          const poPrice = it.poUnitPrice || 0;
          const billedPrice = it.billedUnitPrice;
          return {
            id: it.id,
            invoiceNumber: inv.invoiceNumber,
            referenceNumber: inv.referenceNumber,
            vendorName: inv.vendor?.name,
            poNumber: inv.po?.poNumber || "N/A",
            itemDescription: it.description,
            billedQuantity: it.billedQuantity,
            poUnitPrice: poPrice,
            billedUnitPrice: billedPrice,
            varianceAmount: it.variance,
            variancePercent: poPrice > 0 ? Math.round(((billedPrice - poPrice) / poPrice) * 1000) / 10 : 0,
          };
        })
    )
    .sort((a, b) => b.varianceAmount - a.varianceAmount)
    .slice(0, 50);

  const hours = (from: number, to: number) => Math.max(0, Math.round(((to - from) / 3600000) * 10) / 10);
  const days = (from: number, to: number) => Math.max(0, Math.round(((to - from) / 86400000) * 10) / 10);
  const purchaseCycleTime = pos
    .filter(
      (po) =>
        po.prId &&
        po.pr &&
        po.goodsReceipts?.length &&
        po.supplierInvoices?.some((inv: any) =>
          ["approved_for_payment", "paid"].includes(inv.matchStatus)
        )
    )
    .slice(0, 20)
    .map((po) => {
      const prCreated = po.pr?.createdAt ? new Date(po.pr.createdAt).getTime() : 0;
      const prApproved = po.pr?.approvedAt ? new Date(po.pr.approvedAt).getTime() : prCreated;
      const poIssued = new Date(po.createdAt).getTime();
      const grnReceived = po.goodsReceipts[0]?.createdAt
        ? new Date(po.goodsReceipts[0].createdAt).getTime()
        : poIssued;
      const approvedInv = po.supplierInvoices.find((inv: any) =>
        ["approved_for_payment", "paid"].includes(inv.matchStatus)
      );
      const invoiceApproved = approvedInv?.approvedAt
        ? new Date(approvedInv.approvedAt).getTime()
        : grnReceived;
      return {
        poNumber: po.poNumber,
        prNumber: po.pr?.prNumber || "N/A",
        vendorName: po.supplierName,
        prApprovalHours: hours(prCreated, prApproved),
        poIssuanceHours: hours(prApproved, poIssued),
        deliveryDays: days(poIssued, grnReceived),
        matchingHours: hours(grnReceived, invoiceApproved),
        totalCycleDays: days(prCreated, invoiceApproved),
      };
    });

  const matchedInvoices = invoices.filter((inv) =>
    ["matched", "approved_for_payment", "paid"].includes(inv.matchStatus)
  ).length;

  return {
    kpi: {
      totalSpend: globalSpend,
      activeVendorsCount: vendors.filter((v) => v.status === "Active").length,
      openPosCount: openPos.length,
      pendingPrsCount: pendingPrs.length,
      overdueDeliveriesCount: overdueDeliveries.length,
      grnPendingInvoiceCount: grnPendingInvoice.length,
      matchAccuracyRate: invoices.length > 0 ? Math.round((matchedInvoices / invoices.length) * 100) : 100,
      totalPos: pos.length,
    },
    reports: {
      pendingRequisitions: pendingPrs,
      openPurchaseOrders: openPos,
      overdueDeliveries,
      grnPendingInvoice,
      vendorWiseSpend: vendorSpendList,
      priceVarianceAnalysis,
      purchaseCycleTime,
    },
  };
}

export function branchScopeSummary(scope: ProcurementBranchScope) {
  return {
    mode: scope.mode,
    label: scope.label,
    activeBranchId: scope.activeBranchId,
    homeBranchId: scope.homeBranchId,
    isSuperAdmin: scope.isSuperAdmin,
    isBranchAdmin: scope.isBranchAdmin,
  };
}
