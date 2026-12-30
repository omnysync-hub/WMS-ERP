/**
 * Enterprise Procurement Service
 * Handles End-to-End Requisition, RFQ/Sourcing, PO, GRN, 3-Way Match & Reports
 */
import { TaxSettingsService } from "@/lib/tax/TaxSettingsService";
import { findRate, roundTax } from "@/lib/tax/taxConfig";
import { computeSupplierBillTotals } from "../procurement/billDiscount";
import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "./AccountsPostingService";
import { AccountMappingService } from "./AccountMappingService";
import { InventoryService } from "./InventoryService";
import {
  generatePoNumber,
  generatePrNumber,
  generateRfqNumber,
  generateGrnNumber,
  generateSupplierInvoiceNumber,
  generateSupplierPaymentNumber,
} from "@/lib/sequenceUtils";
import { formatPktDate, pktDateString } from "@/lib/pktTime";
import {
  canDuplicatePr,
  canEditPr,
  canTransitionPr,
  isValidPrPriority,
  parsePrAttachments,
  prTransitionError,
  serializePrAttachments,
  validatePrAttachments,
  type PrAttachment,
} from "@/lib/procurement/prRules";


/** Business error carrying an HTTP status so routes never guess / leak Prisma text. */
export class ProcurementError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}
export const badRequest = (m: string) => new ProcurementError(m, 400);
export const notFound = (m: string) => new ProcurementError(m, 404);
export const conflict = (m: string) => new ProcurementError(m, 409);
export const forbidden = (m: string) => new ProcurementError(m, 403);

/**
 * Pass4-10 D2: PR ownership. requestedById (new column) is authoritative;
 * legacy rows without it fall back to the requestedBy name the create
 * path stamped from the signed actor. Admin may act on any PR (break-
 * glass); approvers do NOT get edit/submit/void rights over others' PRs.
 */
function assertPrOwner(
  pr: { requestedBy: string; requestedById?: string | null; prNumber: string },
  actor: { name?: string; role?: string; id?: string }
) {
  if ((actor.role || "").toLowerCase() === "admin") return;
  const byId = Boolean(pr.requestedById && actor.id && pr.requestedById === actor.id);
  const byName = !pr.requestedById && Boolean(actor.name && pr.requestedBy === actor.name);
  if (!byId && !byName) {
    throw forbidden(
      `Purchase requisition ${pr.prNumber} belongs to ${pr.requestedBy}. Only its requester can edit, submit or void it.`
    );
  }
}

export interface ProcActor { name?: string; role?: string; id?: string }

const MAX_QTY = 1_000_000;
const MAX_MONEY = 1_000_000_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

function reqNum(value: unknown, label: string, opts: { min?: number; max?: number; exclusiveMin?: boolean } = {}): number {
  if (typeof value === "boolean" || Array.isArray(value) || (value !== null && typeof value === "object"))
    throw badRequest(`${label} must be a valid number.`);
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : (value as number);
  if (typeof n !== "number" || !Number.isFinite(n)) throw badRequest(`${label} must be a valid number.`);
  const min = opts.min ?? 0;
  if (opts.exclusiveMin ? n <= min : n < min) throw badRequest(`${label} must be ${opts.exclusiveMin ? "greater than" : "at least"} ${min}.`);
  if (opts.max !== undefined && n > opts.max) throw badRequest(`${label} cannot exceed ${opts.max.toLocaleString()}.`);
  return n;
}
function qty(value: unknown, label = "Quantity"): number {
  return reqNum(value, label, { min: 0, exclusiveMin: true, max: MAX_QTY });
}
function money(value: unknown, label: string): number {
  return reqNum(value, label, { min: 0, max: MAX_MONEY });
}
function percent(value: unknown, label: string): number {
  if (value === undefined || value === null || value === "") return 0;
  return reqNum(value, label, { min: 0, max: 100 });
}
function validDate(value: string | Date | undefined | null, label: string): Date | null {
  if (value === undefined || value === null || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw badRequest(`${label} must be a valid date.`);
  return d;
}
function assertVendorActive(vendor: { name: string; status?: string | null }) {
  if (String(vendor.status || "Active").toLowerCase() !== "active") {
    throw badRequest(`Vendor '${vendor.name}' is ${vendor.status} and cannot be used for new procurement. Choose an active vendor.`);
  }
}
/** Serialise a critical section inside a transaction (Postgres advisory xact lock). */
const normText = (v: unknown) => String(v || "").trim().toLowerCase().replace(/\s+/g, " ");
/**
 * PR-line identity (deep-audit 2026-12-16 procurement #5): a PO/RFQ line
 * claiming an approved requisition line must be the SAME goods — same
 * product (or both description-only), same unit, same description.
 * Claiming "widget, unit" quantity for "different goods, crate" was 201.
 */
function assertPrLineIdentity(
  line: { productId?: string | null; description?: string | null; unit?: string | null },
  prItem: { productId?: string | null; description?: string | null; unit?: string | null },
  idx: number
) {
  if ((line.productId || null) !== (prItem.productId || null)) {
    throw badRequest(
      `Line ${idx + 1} product does not match the approved requisition line. Order the goods that were approved, or raise a new requisition.`
    );
  }
  if (normText(line.unit || "unit") !== normText(prItem.unit || "unit")) {
    throw badRequest(
      `Line ${idx + 1} unit '${line.unit || "unit"}' does not match the approved requisition unit '${prItem.unit || "unit"}'.`
    );
  }
  if (prItem.description && normText(line.description) !== normText(prItem.description)) {
    throw badRequest(
      `Line ${idx + 1} description does not match the approved requisition line. Order the goods that were approved, or raise a new requisition.`
    );
  }
}
async function advisoryLock(tx: any, key: string) {
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, key);
}
async function assertProductsExist(db: any, ids: Array<string | undefined | null>) {
  const wanted = Array.from(new Set(ids.filter(Boolean))) as string[];
  if (!wanted.length) return new Map<string, any>();
  const rows = await db.product.findMany({ where: { id: { in: wanted } } });
  if (rows.length !== wanted.length) throw notFound("Product not found. Choose an existing product.");
  return new Map(rows.map((r: any) => [r.id, r]));
}
const PO_SPEND_STATUSES = ["approved", "sent", "sent_to_vendor", "partially_received", "fully_received", "closed"];

/**
 * Best-effort activity trail for procurement documents (Activity Logs tab).
 * Writes to the shared ActivityLog with target "<Entity>:<id>"; a logging
 * failure never fails the business action.
 */
export async function logProcurementActivity(params: {
  entityType: string;
  entityId: string;
  entityNumber?: string;
  action: string;
  actorName: string;
  actorRole?: string;
  actorId?: string;
}) {
  try {
    await prisma.activityLog.create({
      data: {
        actorName: params.actorName || "System",
        actorRole: params.actorRole || "user",
        actorId: params.actorId || null,
        category: "DATA_MUTATION",
        action: params.action,
        target: `${params.entityType}:${params.entityId}`,
        metadata: JSON.stringify({
          entityType: params.entityType,
          entityNumber: params.entityNumber,
        }),
      },
    });
  } catch (err) {
    console.error("Failed writing procurement activity log", err);
  }
}


async function logPrUpdateActivity(
  pr: { id: string; prNumber: string },
  data: Partial<CreatePrInput>
) {
  await logProcurementActivity({
    entityType: "PurchaseRequisition",
    entityId: pr.id,
    entityNumber: pr.prNumber,
    action: data.submit
      ? `Purchase requisition ${pr.prNumber} updated and submitted for approval by ${data.actorName || "requester"}`
      : `Purchase requisition ${pr.prNumber} updated by ${data.actorName || "requester"}`,
    actorName: data.actorName || "requester",
    actorRole: data.actorRole,
    actorId: data.actorId,
  });
}

/** Accepts the JSON attachment array from the UI (or a legacy string) and validates it. */
function normalizePrAttachmentsInput(
  input: PrAttachment[] | string | undefined
): PrAttachment[] {
  if (!input) return [];
  const attachments = Array.isArray(input) ? input : parsePrAttachments(input);
  const error = validatePrAttachments(attachments);
  if (error) throw badRequest(error);
  return attachments;
}

export interface CreateVendorInput {
  name: string;
  vendorCode?: string;
  contactPerson?: string;
  phone?: string;
  email?: string;
  addressText?: string;
  ntnNumber?: string;
  strnNumber?: string;
  taxId?: string;
  paymentTerms?: string;
  currency?: string;
  bankName?: string;
  bankAccountTitle?: string;
  bankAccountNumber?: string;
  category?: string;
  status?: string;
  whtRate?: number;
  whtExempt?: boolean;
  paymentTermsDays?: number;
}

export interface CreatePrItemInput {
  productId?: string;
  itemCode?: string;
  description?: string;
  quantity: number;
  unit?: string;
  estimatedPrice?: number;
  boqItemId?: string;
}

export interface CreatePrInput {
  requestedBy: string;
  department?: string;
  site?: string;
  dateRequired?: string | Date;
  costCenter?: string;
  projectCode?: string;
  budgetCode?: string;
  priority?: string; // Low | Normal | High | Urgent (legacy)
  notes?: string;
  attachments?: PrAttachment[] | string;
  items: CreatePrItemInput[];
  technicianName?: string;
  supervisorName?: string;
  targetType?: "store" | "site" | "job";
  targetName?: string;
  projectId?: string;
  /** Save & Submit: create straight into the manager's approval queue. */
  submit?: boolean;
  actorName?: string;
  actorRole?: string;
  actorId?: string;
}

export interface CreateRfqInput {
  actor?: ProcActor;
  title: string;
  dueDate: string | Date;
  notes?: string;
  prIds?: string[];
  invitedVendorIds: string[];
  items: {
    productId?: string;
    itemCode?: string;
    description: string;
    quantity: number;
    unit?: string;
    targetPrice?: number;
    prItemId?: string;
  }[];
}

export interface SubmitQuoteInput {
  actor?: ProcActor;
  rfqVendorId: string;
  deliveryDays?: number;
  paymentTerms?: string;
  quotationReference?: string;
  qualityScore?: number;
  remarks?: string;
  items: {
    rfqItemId: string;
    unitPrice: number;
    taxRate?: number;
    notes?: string;
  }[];
}

export interface CreatePoItemInput {
  productId?: string;
  itemCode?: string;
  description?: string;
  quantity: number;
  unitCost: number;
  unit?: string;
  discountPercent?: number;
  taxPercent?: number;
  deliverySchedule?: string;
  prItemId?: string;
}

export interface CreatePoInput {
  poType?: "standard" | "blanket" | "service";
  vendorId?: string;
  supplierName: string;
  supplierEmail: string;
  prId?: string;
  rfqId?: string;
  poDate?: string | Date;
  expectedDeliveryDate?: string | Date;
  paymentTerms?: string;
  currency?: string;
  shippingAddress?: string;
  termsAndConditions?: string;
  createdBy?: string;
  createdById?: string;
  actorName?: string;
  actorId?: string;
  actorRole?: string;
  items: CreatePoItemInput[];
}

export interface CreateGrnItemInput {
  poItemId?: string;
  productId?: string;
  itemCode?: string;
  description?: string;
  unit?: string;
  quantityReceived: number;
  quantityAccepted?: number;
  quantityRejected?: number;
  qualityStatus?: "Accepted" | "Rejected" | "Hold";
  rejectionReason?: string;
  batchNumber?: string;
  serialNumber?: string;
  /** Serialized products: one indoor+outdoor pair per accepted unit. */
  serials?: Array<{ indoorSerial?: string; outdoorSerial?: string } | string>;
  serialPairs?: Array<{ indoorSerial?: string; outdoorSerial?: string }>;
  expiryDate?: string | Date;
}

export interface CreateGrnInput {
  poId: string;
  receivedBy: string;
  actorRole?: string;
  actorId?: string;
  receivedDate?: string | Date;
  warehouseLocation?: string;
  deliveryChallan?: string;
  qualityStatus?: "Accepted" | "Rejected" | "Hold";
  notes?: string;
  items: CreateGrnItemInput[];
}

export interface CreateSupplierInvoiceInput {
  actor?: ProcActor;
  invoiceNumber: string;
  vendorId: string;
  poId?: string;
  grnId?: string;
  grnIds?: string[];
  invoiceDate?: string | Date;
  dueDate?: string | Date;
  subtotal?: number;
  taxAmount?: number;
  totalAmount?: number;
  matchNotes?: string;
  /** Bill-level discount: "percent" (0-100 of net line subtotal) or "amount" (PKR, <= net line subtotal) */
  discountType?: "percent" | "amount" | "" | null;
  discountValue?: number;
  items: {
    poItemId?: string;
    grnItemId?: string;
    productId?: string;
    description: string;
    billedQuantity: number;
    billedUnitPrice: number;
    /** Optional line-level discount percent (0-100) */
    discountPercent?: number;
  }[];
}

export { computeSupplierBillTotals };

export interface RecordPaymentInput {
  supplierInvoiceId: string;
  amount: number;
  paymentMethod?: "bank_transfer" | "cheque" | "cash";
  reference?: string;
  bankAccountId?: string;
  whtAmount?: number;
  notes?: string;
}

export class ProcurementService {
  // ==========================================
  // 1. VENDOR MASTER (Supplier Management)
  // ==========================================


  static async getVendors(filter?: { status?: string; category?: string; search?: string }) {
    const where: any = {};
    if (filter?.status && filter.status !== "all") where.status = filter.status;
    if (filter?.category && filter.category !== "all") where.category = filter.category;
    if (filter?.search) {
      where.OR = [
        { name: { contains: filter.search, mode: "insensitive" } },
        { vendorCode: { contains: filter.search, mode: "insensitive" } },
        { contactPerson: { contains: filter.search, mode: "insensitive" } },
        { email: { contains: filter.search, mode: "insensitive" } },
      ];
    }
    const vendors = await prisma.vendor.findMany({
      where,
      include: {
        purchaseOrders: { select: { id: true, totalAmount: true, status: true } },
        vendorLedgerEntries: { orderBy: { postingDate: "desc" }, take: 1, select: { runningBalance: true } },
        supplierInvoices: { select: { id: true, totalAmount: true, paidAmount: true, paymentStatus: true, matchStatus: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    return vendors.map((v) => {
      // Spend = committed POs only; drafts/rejected/cancelled (and any legacy
      // negative drafts) must not inflate vendor spend.
      const spendPos = v.purchaseOrders.filter((po) => PO_SPEND_STATUSES.includes(po.status));
      const totalPoSpend = round2(spendPos.reduce((sum, po) => sum + po.totalAmount, 0));
      const approvedBills = v.supplierInvoices.filter((inv) => ["approved_for_payment", "paid"].includes(inv.matchStatus));
      const totalInvoiced = round2(approvedBills.reduce((sum, inv) => sum + inv.totalAmount, 0));
      const totalPaid = round2(approvedBills.reduce((sum, inv) => sum + inv.paidAmount, 0));
      const outstandingPayable = round2(totalInvoiced - totalPaid);
      const runningBalance = v.vendorLedgerEntries[0]?.runningBalance ?? outstandingPayable;
      return { ...v, totalPoSpend, totalInvoiced, totalPaid, outstandingPayable, runningBalance, poCount: v.purchaseOrders.length };
    });
  }

  
  static async createVendor(data: CreateVendorInput, actor?: ProcActor) {
    const name = String(data.name || "").trim();
    if (!name) throw badRequest("Vendor name is required.");
    const status = data.status || "Active";
    if (!["Active", "Blocked", "Blacklisted"].includes(status)) throw badRequest(`Invalid vendor status '${status}'. Use Active, Blocked, or Blacklisted.`);
    if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(data.email).trim())) throw badRequest("Vendor email must be a valid email address.");
    const whtRate = data.whtRate === undefined ? 0 : percent(data.whtRate, "WHT rate");
    const paymentTermsDays = data.paymentTermsDays === undefined ? 30 : reqNum(data.paymentTermsDays, "Payment terms days", { min: 0, max: 365 });
    if (!Number.isInteger(paymentTermsDays)) throw badRequest("Payment terms days must be a whole number.");
    const vendor = await prisma.$transaction(async (tx) => {
      await advisoryLock(tx, "proc-vendor-create");
      const dupName = await tx.vendor.findFirst({ where: { name: { equals: name, mode: "insensitive" } }, select: { id: true } });
      if (dupName) throw conflict(`A vendor named '${name}' already exists.`);
      let vendorCode = data.vendorCode?.trim() || "";
      if (vendorCode) {
        const dupCode = await tx.vendor.findFirst({ where: { vendorCode }, select: { id: true } });
        if (dupCode) throw conflict(`Vendor code '${vendorCode}' is already in use.`);
      } else {
        const codes = await tx.vendor.findMany({ where: { vendorCode: { startsWith: "VND-" } }, select: { vendorCode: true } });
        let seq = 1;
        for (const c of codes) { const m = String(c.vendorCode || "").match(/^VND-(\d+)$/); if (m) seq = Math.max(seq, parseInt(m[1], 10) + 1); }
        vendorCode = `VND-${String(seq).padStart(4, "0")}`;
      }
      return tx.vendor.create({
        data: {
          vendorCode, name,
          contactPerson: data.contactPerson?.trim() || null,
          phone: data.phone?.trim() || null,
          email: data.email?.trim() || null,
          addressText: data.addressText?.trim() || null,
          ntnNumber: data.ntnNumber?.trim() || null,
          strnNumber: data.strnNumber?.trim() || null,
          taxId: data.taxId?.trim() || data.ntnNumber?.trim() || null,
          paymentTerms: data.paymentTerms || "Net 30",
          paymentTermsDays,
          currency: data.currency || "PKR",
          bankName: data.bankName?.trim() || null,
          bankAccountTitle: data.bankAccountTitle?.trim() || null,
          bankAccountNumber: data.bankAccountNumber?.trim() || null,
          category: data.category || "Spares & Raw Material",
          status, whtRate, whtExempt: Boolean(data.whtExempt),
        },
      });
    }, { maxWait: 10000, timeout: 30000 });
    await logProcurementActivity({
      entityType: "Vendor", entityId: vendor.id, entityNumber: vendor.vendorCode || vendor.name,
      action: `Vendor ${vendor.name} (${vendor.vendorCode}) created by ${actor?.name || "procurement"}`,
      actorName: actor?.name || "procurement", actorRole: actor?.role, actorId: actor?.id,
    });
    return vendor;
  }

  
  static async updateVendor(id: string, data: Partial<CreateVendorInput>, actor?: ProcActor) {
    if (!data || typeof data !== "object") throw badRequest("Vendor details are required ('data').");
    const existing = await prisma.vendor.findUnique({ where: { id } });
    if (!existing) throw notFound("Vendor not found.");
    if (data.status !== undefined && !["Active", "Blocked", "Blacklisted"].includes(data.status)) {
      throw badRequest(`Invalid vendor status '${data.status}'. Use Active, Blocked, or Blacklisted.`);
    }
    if (data.name !== undefined && !String(data.name).trim()) throw badRequest("Vendor name is required.");
    if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(data.email).trim())) throw badRequest("Vendor email must be a valid email address.");
    if (data.whtRate !== undefined) percent(data.whtRate, "WHT rate");
    if (data.paymentTermsDays !== undefined) {
      const d = reqNum(data.paymentTermsDays, "Payment terms days", { min: 0, max: 365 });
      if (!Number.isInteger(d)) throw badRequest("Payment terms days must be a whole number.");
    }
    if (data.name && data.name.trim().toLowerCase() !== existing.name.toLowerCase()) {
      const dup = await prisma.vendor.findFirst({ where: { name: { equals: data.name.trim(), mode: "insensitive" }, id: { not: id } }, select: { id: true } });
      if (dup) throw conflict(`A vendor named '${data.name.trim()}' already exists.`);
    }
    const updated = await prisma.vendor.update({
      where: { id },
      data: {
        ...(data.name && { name: data.name.trim() }),
        ...(data.contactPerson !== undefined && { contactPerson: data.contactPerson?.trim() || null }),
        ...(data.phone !== undefined && { phone: data.phone?.trim() || null }),
        ...(data.email !== undefined && { email: data.email?.trim() || null }),
        ...(data.addressText !== undefined && { addressText: data.addressText?.trim() || null }),
        ...(data.ntnNumber !== undefined && { ntnNumber: data.ntnNumber?.trim() || null }),
        ...(data.strnNumber !== undefined && { strnNumber: data.strnNumber?.trim() || null }),
        ...(data.taxId !== undefined && { taxId: data.taxId?.trim() || null }),
        ...(data.paymentTerms && { paymentTerms: data.paymentTerms }),
        ...(data.paymentTermsDays !== undefined && { paymentTermsDays: data.paymentTermsDays }),
        ...(data.currency && { currency: data.currency }),
        ...(data.bankName !== undefined && { bankName: data.bankName?.trim() || null }),
        ...(data.bankAccountTitle !== undefined && { bankAccountTitle: data.bankAccountTitle?.trim() || null }),
        ...(data.bankAccountNumber !== undefined && { bankAccountNumber: data.bankAccountNumber?.trim() || null }),
        ...(data.category && { category: data.category }),
        ...(data.status && { status: data.status }),
        ...(data.whtRate !== undefined && { whtRate: data.whtRate }),
        ...(data.whtExempt !== undefined && { whtExempt: data.whtExempt }),
      },
    });
    await logProcurementActivity({
      entityType: "Vendor", entityId: updated.id, entityNumber: updated.vendorCode || updated.name,
      action: `Vendor ${updated.name} (${updated.vendorCode}) updated by ${actor?.name || "procurement"}`,
      actorName: actor?.name || "procurement", actorRole: actor?.role, actorId: actor?.id,
    });
    return updated;
  }

    // ==========================================
  // 2. PURCHASE REQUISITION (PR) & APPROVAL
  // ==========================================

  static async getPurchaseRequisitions(filter?: { status?: string; priority?: string }) {
    const where: any = {};
    if (filter?.status && filter.status !== "all") where.status = filter.status;
    if (filter?.priority && filter.priority !== "all") where.priority = filter.priority;

    return await prisma.purchaseRequisition.findMany({
      where,
      include: {
        items: {
          include: { product: true },
        },
        purchaseOrders: {
          select: {
            id: true,
            poNumber: true,
            status: true,
            totalAmount: true,
            goodsReceipts: {
              select: { id: true, grnNumber: true, status: true, receivedDate: true },
            },
            supplierInvoices: {
              select: { id: true, invoiceNumber: true, matchStatus: true },
            },
          },
        },
        rfqLinks: {
          include: {
            rfq: { select: { id: true, rfqNumber: true, title: true, status: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }


  /** Validate + normalise PR lines. Shared by create/update. */
  static async buildPrItems(items: CreatePrItemInput[], opts: { projectId?: string | null; excludePrId?: string } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      throw badRequest("At least one requisition line item is required ('items').");
    }
    if (items.length > 200) throw badRequest("A requisition cannot have more than 200 line items.");
    const products = await assertProductsExist(prisma, items.map((i) => i.productId));
    const boqIds = Array.from(new Set(items.map((i) => i.boqItemId).filter(Boolean))) as string[];
    if (boqIds.length !== items.filter((i) => i.boqItemId).length) throw badRequest("Duplicate BOQ items on one requisition are not allowed.");
    if (boqIds.length) {
      const boqItems = await prisma.bOQItem.findMany({ where: { id: { in: boqIds } } });
      if (boqItems.length !== boqIds.length) throw notFound("BOQ item not found.");
      for (const b of boqItems) {
        if (opts.projectId && b.projectId !== opts.projectId) throw badRequest("BOQ item does not belong to the selected project.");
      }
      const already = await prisma.purchaseRequisitionItem.findFirst({
        where: {
          boqItemId: { in: boqIds },
          ...(opts.excludePrId ? { prId: { not: opts.excludePrId } } : {}),
          pr: { status: { notIn: ["void", "rejected"] } },
        },
        include: { pr: { select: { prNumber: true } } },
      });
      if (already) throw conflict(`BOQ item is already requisitioned on ${already.pr.prNumber}. It cannot be requisitioned again.`);
    }
    return items.map((it, idx) => {
      const prod = it.productId ? products.get(it.productId) : null;
      const description = String(it.description || prod?.name || "").trim();
      if (!description) throw badRequest(`Line ${idx + 1}: description is required.`);
      return {
        productId: it.productId || null,
        itemCode: it.itemCode || prod?.sku || null,
        description,
        quantity: qty(it.quantity, `Line ${idx + 1} quantity`),
        unit: it.unit || prod?.unit || "unit",
        estimatedPrice: it.estimatedPrice === undefined || it.estimatedPrice === null ? (prod?.costPrice || 0) : money(it.estimatedPrice, `Line ${idx + 1} estimated price`),
        convertedQuantity: 0,
        boqItemId: it.boqItemId || null,
      };
    });
  }

  static async createPurchaseRequisition(data: CreatePrInput) {
    if (data.priority && !isValidPrPriority(data.priority)) {
      throw badRequest(`Invalid priority '${data.priority}'. Use Low, Normal, High, or Urgent.`);
    }
    const dateRequired = validDate(data.dateRequired, "Date required");
    if (data.projectId) {
      const project = await prisma.project.findUnique({ where: { id: data.projectId }, select: { id: true } });
      if (!project) throw notFound("Project not found.");
    }
    const attachments = normalizePrAttachmentsInput(data.attachments);
    const itemsData = await this.buildPrItems(data.items, { projectId: data.projectId || null });
    // Requester is the signed actor, never a client-supplied name.
    const requestedBy = String(data.actorName || data.requestedBy || "").trim();
    if (!requestedBy) throw badRequest("Requested by is required.");
    const techInfo = data.technicianName ? `[Tech: ${data.technicianName}]` : "";
    const supInfo = data.supervisorName ? `[Supervisor: ${data.supervisorName}]` : "";
    const targetInfo = data.targetType ? `[Target: ${data.targetType.toUpperCase()}${data.targetName ? ` - ${data.targetName}` : ""}]` : "";
    const prefix = [techInfo, supInfo, targetInfo].filter(Boolean).join(" ");
    const finalNotes = prefix ? (data.notes ? `${prefix} ${data.notes}` : prefix) : data.notes || null;
    const pr = await prisma.$transaction(async (tx) => {
      const prNumber = await generatePrNumber(tx);
      return tx.purchaseRequisition.create({
        data: {
          prNumber, requestedBy, requestedById: data.actorId || null,
          department: data.department || "HVAC Operations",
          site: data.site || (data.targetName || "Central Store / General"),
          dateRequired,
          costCenter: data.costCenter || null,
          projectCode: data.projectCode || null,
          budgetCode: data.budgetCode || null,
          projectId: data.projectId || null,
          priority: data.priority || "Normal",
          status: data.submit ? "submitted" : "draft",
          notes: finalNotes,
          attachments: serializePrAttachments(attachments),
          items: { create: itemsData },
        },
        include: { items: { include: { product: true } } },
      });
    }, { maxWait: 10000, timeout: 30000 });
    await logProcurementActivity({
      entityType: "PurchaseRequisition", entityId: pr.id, entityNumber: pr.prNumber,
      action: data.submit
        ? `Purchase requisition ${pr.prNumber} created and submitted for approval by ${requestedBy}`
        : `Purchase requisition ${pr.prNumber} saved as draft by ${requestedBy}`,
      actorName: requestedBy, actorRole: data.actorRole, actorId: data.actorId,
    });
    return pr;
  }

  
  static async updatePurchaseRequisition(id: string, data: Partial<CreatePrInput>) {
    const existingPr = await prisma.purchaseRequisition.findUnique({ where: { id }, include: { items: true } });
    if (!existingPr) throw notFound("Purchase requisition not found.");
    assertPrOwner(existingPr, { name: data.actorName, role: data.actorRole, id: data.actorId });
    if (!canEditPr(existingPr.status)) {
      throw badRequest(`PR in '${existingPr.status}' status cannot be edited. Only Draft or Rejected PRs can be edited.`);
    }
    if (data.priority && !isValidPrPriority(data.priority)) {
      throw badRequest(`Invalid priority '${data.priority}'. Use Low, Normal, High, or Urgent.`);
    }
    if (data.projectId) {
      const project = await prisma.project.findUnique({ where: { id: data.projectId }, select: { id: true } });
      if (!project) throw notFound("Project not found.");
    }
    const updateData: any = {};
    if (data.department !== undefined) updateData.department = data.department;
    if (data.site !== undefined) updateData.site = data.site || data.targetName;
    if (data.dateRequired !== undefined) updateData.dateRequired = validDate(data.dateRequired, "Date required");
    if (data.costCenter !== undefined) updateData.costCenter = data.costCenter;
    if (data.projectCode !== undefined) updateData.projectCode = data.projectCode;
    if (data.budgetCode !== undefined) updateData.budgetCode = data.budgetCode;
    if (data.priority !== undefined) updateData.priority = data.priority;
    if (data.projectId !== undefined) updateData.projectId = data.projectId || null;
    if (data.attachments !== undefined) {
      updateData.attachments = serializePrAttachments(normalizePrAttachmentsInput(data.attachments));
    }
    if (data.submit) {
      if (!canTransitionPr(existingPr.status, "submitted")) throw badRequest(prTransitionError(existingPr.status, "submitted"));
      const lineCount = data.items !== undefined ? (Array.isArray(data.items) ? data.items.length : 0) : existingPr.items.length;
      if (lineCount === 0) throw badRequest("A requisition with no line items cannot be submitted. Add at least one item.");
      updateData.status = "submitted";
      updateData.rejectedBy = null; updateData.rejectedAt = null; updateData.rejectionReason = null;
    }
    let finalNotes = data.notes;
    if (finalNotes !== undefined) {
      const techInfo = data.technicianName ? `[Tech: ${data.technicianName}]` : "";
      const supInfo = data.supervisorName ? `[Supervisor: ${data.supervisorName}]` : "";
      const targetInfo = data.targetType ? `[Target: ${data.targetType.toUpperCase()}${data.targetName ? ` - ${data.targetName}` : ""}]` : "";
      const prefix = [techInfo, supInfo, targetInfo].filter(Boolean).join(" ");
      if (prefix && (!finalNotes || !finalNotes.includes(prefix))) {
        finalNotes = finalNotes ? `${prefix} ${finalNotes}` : prefix;
      }
      updateData.notes = finalNotes || null;
    }
    if (data.items !== undefined) {
      // items:[] must not silently empty a draft.
      const itemsData = await this.buildPrItems(data.items, {
        projectId: data.projectId !== undefined ? data.projectId : existingPr.projectId,
        excludePrId: id,
      });
      const updated = await prisma.$transaction(async (tx) => {
        // CAS on the status we validated, so a concurrent submit/approve wins.
        // Pass4-10 D3: items-only edit built an EMPTY updateData and the
        // CAS matched 0 -> spurious 409. Touch updatedAt so the claim
        // always has a write to make.
        const claimed = await tx.purchaseRequisition.updateMany({
          where: { id, status: existingPr.status },
          data: Object.keys(updateData).length ? updateData : { updatedAt: new Date() },
        });
        if (claimed.count === 0) throw conflict("This requisition changed while you were editing it. Refresh and retry.");
        await tx.purchaseRequisitionItem.deleteMany({ where: { prId: id } });
        await tx.purchaseRequisitionItem.createMany({ data: itemsData.map((it) => ({ ...it, prId: id })) });
        return tx.purchaseRequisition.findUniqueOrThrow({ where: { id }, include: { items: { include: { product: true } } } });
      }, { maxWait: 10000, timeout: 30000 });
      await logPrUpdateActivity(updated, data);
      return updated;
    }
    const claimed = await prisma.purchaseRequisition.updateMany({
      where: { id, status: existingPr.status },
      data: Object.keys(updateData).length ? updateData : { updatedAt: new Date() },
    });
    if (claimed.count === 0) throw conflict("This requisition changed while you were editing it. Refresh and retry.");
    const updated = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id }, include: { items: { include: { product: true } } } });
    await logPrUpdateActivity(updated, data);
    return updated;
  }

  
  static async updateRequisitionStatus(
    id: string,
    status: "submitted" | "approved" | "rejected" | "void",
    actorName: string,
    reason?: string,
    actor?: { role?: string; id?: string }
  ) {
    const pr = await prisma.purchaseRequisition.findUnique({ where: { id }, include: { items: { select: { id: true } } } });
    if (!pr) throw notFound("Purchase requisition not found.");
    // Pass4-10 D2: submit/void are the requester's own actions.
    if (status === "submitted" || status === "void") {
      assertPrOwner(pr, { name: actorName, role: actor?.role, id: actor?.id });
    }
    if (status === "rejected" && !String(reason || "").trim()) {
      throw badRequest("A rejection reason is required so the requester knows why the requisition was not approved.");
    }
    if (!canTransitionPr(pr.status, status)) throw badRequest(prTransitionError(pr.status, status));
    if (status === "submitted" && pr.items.length === 0) {
      throw badRequest("A requisition with no line items cannot be submitted. Add at least one item.");
    }
    const now = new Date();
    const updateData: any = { status };
    if (status === "approved") {
      updateData.approvedBy = actorName; updateData.approvedAt = now;
      updateData.rejectedBy = null; updateData.rejectedAt = null; updateData.rejectionReason = null;
    } else if (status === "rejected") {
      updateData.rejectedBy = actorName; updateData.rejectedAt = now;
      updateData.rejectionReason = reason || "Requisition was not approved.";
    } else if (status === "submitted") {
      updateData.rejectedBy = null; updateData.rejectedAt = null; updateData.rejectionReason = null;
    }
    // Compare-and-set on the validated status: two concurrent approvals ->
    // exactly one wins, the other gets a clean 409 (not a second 200).
    const claimed = await prisma.purchaseRequisition.updateMany({ where: { id, status: pr.status }, data: updateData });
    if (claimed.count === 0) throw conflict(`Purchase requisition ${pr.prNumber} was already actioned by someone else. Refresh and retry.`);
    const updated = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id }, include: { items: { include: { product: true } } } });
    const verb = status === "submitted" ? "submitted for approval"
      : status === "approved" ? "approved"
      : status === "rejected" ? `rejected${reason ? ` — ${reason}` : ""}`
      : `made void${reason ? ` — ${reason}` : ""}`;
    await logProcurementActivity({
      entityType: "PurchaseRequisition", entityId: updated.id, entityNumber: updated.prNumber,
      action: `Purchase requisition ${updated.prNumber} ${verb} by ${actorName}`,
      actorName, actorRole: actor?.role, actorId: actor?.id,
    });
    return updated;
  }

    /** Duplicate any non-void requisition into a fresh draft (new PR number). */

  static async duplicatePurchaseRequisition(
    id: string,
    actor: { name: string; role?: string; id?: string }
  ) {
    const source = await prisma.purchaseRequisition.findUnique({ where: { id }, include: { items: true } });
    if (!source) throw notFound("Purchase requisition not found.");
    if (!canDuplicatePr(source.status)) throw badRequest("A void purchase requisition cannot be duplicated.");
    if (source.items.length === 0) throw badRequest("A requisition with no line items cannot be duplicated.");
    const copy = await prisma.$transaction(async (tx) => {
      const prNumber = await generatePrNumber(tx);
      return tx.purchaseRequisition.create({
        data: {
          prNumber, requestedBy: actor.name, requestedById: actor.id || null,
          department: source.department, site: source.site,
          dateRequired: source.dateRequired, costCenter: source.costCenter,
          projectCode: source.projectCode, projectId: source.projectId,
          budgetCode: source.budgetCode, priority: source.priority,
          status: "draft",
          notes: `[Duplicated from ${source.prNumber}]${source.notes ? ` ${source.notes}` : ""}`,
          attachments: source.attachments,
          items: {
            create: source.items.map((it) => ({
              productId: it.productId, itemCode: it.itemCode, description: it.description,
              quantity: it.quantity, unit: it.unit, estimatedPrice: it.estimatedPrice,
              convertedQuantity: 0,
              // A copy must not re-requisition the same BOQ item.
              boqItemId: null,
            })),
          },
        },
        include: { items: { include: { product: true } } },
      });
    }, { maxWait: 10000, timeout: 30000 });
    await logProcurementActivity({
      entityType: "PurchaseRequisition", entityId: copy.id, entityNumber: copy.prNumber,
      action: `Purchase requisition ${copy.prNumber} duplicated from ${source.prNumber} by ${actor.name}`,
      actorName: actor.name, actorRole: actor.role, actorId: actor.id,
    });
    await logProcurementActivity({
      entityType: "PurchaseRequisition", entityId: source.id, entityNumber: source.prNumber,
      action: `Purchase requisition ${source.prNumber} duplicated as ${copy.prNumber} by ${actor.name}`,
      actorName: actor.name, actorRole: actor.role, actorId: actor.id,
    });
    return copy;
  }

    /** Replace the attachment set (Attachments tab upload/remove). */

  static async updatePrAttachments(
    id: string,
    attachmentsInput: PrAttachment[],
    actor: { name: string; role?: string; id?: string }
  ) {
    const pr = await prisma.purchaseRequisition.findUnique({ where: { id } });
    if (!pr) throw notFound("Purchase requisition not found.");
    // Pass4-10 D2 sibling: attachment edits by the requester, or by the
    // approving manager/admin reviewing it — not any storekeeper.
    if (!["admin", "manager"].includes((actor.role || "").toLowerCase())) {
      assertPrOwner(pr, actor);
    }
    // Once approved (or converted/void) the requisition is a controlled
    // document: its evidence set must not change underneath the approval.
    if (!["draft", "rejected", "submitted"].includes(pr.status)) {
      throw badRequest(`Attachments cannot change on a purchase requisition in '${pr.status}' status. Only Draft, Rejected, or Submitted requisitions can change attachments.`);
    }
    const attachments = normalizePrAttachmentsInput(attachmentsInput);
    const claimed = await prisma.purchaseRequisition.updateMany({
      where: { id, status: pr.status },
      data: { attachments: serializePrAttachments(attachments) },
    });
    if (claimed.count === 0) throw conflict("This requisition changed while attachments were being saved. Refresh and retry.");
    const updated = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id }, include: { items: { include: { product: true } } } });
    await logProcurementActivity({
      entityType: "PurchaseRequisition", entityId: updated.id, entityNumber: updated.prNumber,
      action: `Attachments updated on purchase requisition ${updated.prNumber} (${attachments.length} file(s)) by ${actor.name}`,
      actorName: actor.name, actorRole: actor.role, actorId: actor.id,
    });
    return updated;
  }

    /** Activity trail for one procurement document (Activity Logs tab). */
  static async getDocumentActivity(entityType: string, entityId: string) {
    return await prisma.activityLog.findMany({
      where: { target: `${entityType}:${entityId}` },
      orderBy: { createdAt: "desc" },
      take: 200,
      select: {
        id: true,
        actorName: true,
        actorRole: true,
        action: true,
        createdAt: true,
      },
    });
  }

  // ==========================================
  // 3. REQUEST FOR QUOTATION (RFQ) & SOURCING
  // ==========================================

  static async getRfqs() {
    return await prisma.requestForQuotation.findMany({
      include: {
        items: {
          include: { product: true },
        },
        vendors: {
          include: {
            vendor: true,
            quotationItems: {
              include: { rfqItem: true },
            },
          },
        },
        prLinks: {
          include: { pr: true },
        },
        purchaseOrders: {
          select: { id: true, poNumber: true, totalAmount: true, status: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }


  static async createRfq(data: CreateRfqInput) {
    const title = String(data.title || "").trim();
    if (!title) throw badRequest("RFQ title is required.");
    const dueDate = validDate(data.dueDate, "RFQ due date");
    if (!dueDate) throw badRequest("RFQ due date is required.");
    if (pktDateString(dueDate) < pktDateString(new Date())) {
      throw badRequest("RFQ due date cannot be in the past. Choose today or a future date.");
    }
    if (!Array.isArray(data.items) || data.items.length === 0) throw badRequest("At least one RFQ line item is required ('items').");
    if (data.items.length > 200) throw badRequest("An RFQ cannot have more than 200 line items.");
    const invited = Array.isArray(data.invitedVendorIds) ? data.invitedVendorIds.filter(Boolean) : [];
    if (invited.length === 0) throw badRequest("Invite at least one vendor to this RFQ.");
    if (new Set(invited).size !== invited.length) throw badRequest("Duplicate invited vendors are not allowed.");
    const vendors = await prisma.vendor.findMany({ where: { id: { in: invited } } });
    if (vendors.length !== invited.length) throw notFound("Invited vendor not found. Choose existing vendors.");
    vendors.forEach(assertVendorActive);
    const prIds = Array.from(new Set((data.prIds || []).filter(Boolean)));
    if (prIds.length !== (data.prIds || []).filter(Boolean).length) throw badRequest("Duplicate linked requisitions are not allowed.");
    let linkedPrs: any[] = [];
    if (prIds.length) {
      linkedPrs = await prisma.purchaseRequisition.findMany({ where: { id: { in: prIds } }, include: { items: true } });
      if (linkedPrs.length !== prIds.length) throw notFound("Linked purchase requisition not found.");
      // Purchasing cannot view PRs; sourcing may only start from a
      // manager-approved requisition (same gate as conversion/award).
      const ineligible = linkedPrs.filter((pr) => pr.status !== "approved" && pr.status !== "partially_converted");
      if (ineligible.length) {
        throw badRequest("Linked purchase requisition(s) are not approved, so they cannot be linked to an RFQ. Only manager-approved requisitions can be sourced.");
      }
    }
    const products = await assertProductsExist(prisma, data.items.map((i) => i.productId));
    const prItemById = new Map<string, any>(linkedPrs.flatMap((pr) => pr.items.map((it: any) => [it.id, { ...it, prId: pr.id }] as [string, any])));
    // Header-only linkage hole (procurement #1 sibling): an RFQ linked to
    // approved requisitions must link EVERY line to a requisition line,
    // otherwise unlinked quantity rides on the approval unchecked.
    if (prIds.length && data.items.some((it) => !it.prItemId)) {
      throw badRequest("Every RFQ line must be linked to an approved requisition line when the RFQ is raised from requisitions.");
    }
    const itemsData = data.items.map((it, idx) => {
      const prod = it.productId ? products.get(it.productId) : null;
      const description = String(it.description || prod?.name || "").trim();
      if (!description) throw badRequest(`Line ${idx + 1}: description is required.`);
      const quantity = qty(it.quantity, `Line ${idx + 1} quantity`);
      if (it.prItemId) {
        const prItem = prItemById.get(it.prItemId);
        if (!prItem) throw badRequest(`Line ${idx + 1} does not belong to a linked approved requisition.`);
        assertPrLineIdentity(
          { productId: it.productId || null, description, unit: it.unit || prod?.unit || "unit" },
          prItem,
          idx
        );
        const remaining = Math.max(0, prItem.quantity - prItem.convertedQuantity);
        if (quantity > remaining + 1e-9) throw badRequest(`Line ${idx + 1} quantity ${quantity} exceeds the ${remaining} remaining on the approved requisition.`);
      }
      return {
        productId: it.productId || null,
        itemCode: it.itemCode || prod?.sku || null,
        description, quantity,
        unit: it.unit || prod?.unit || "unit",
        targetPrice: it.targetPrice === undefined || it.targetPrice === null ? null : money(it.targetPrice, `Line ${idx + 1} target price`),
      };
    });
    const rfq = await prisma.$transaction(async (tx) => {
      const rfqNumber = await generateRfqNumber(tx);
      return tx.requestForQuotation.create({
        data: {
          rfqNumber, title, dueDate, status: "sent", notes: data.notes || null,
          items: { create: itemsData },
          vendors: { create: invited.map((vId) => ({ vendorId: vId, status: "invited", qualityScore: 85 })) },
          prLinks: { create: prIds.map((prId) => ({ prId })) },
        },
        include: { items: true, vendors: { include: { vendor: true } }, prLinks: true },
      });
    }, { maxWait: 10000, timeout: 30000 });
    await logProcurementActivity({
      entityType: "RequestForQuotation", entityId: rfq.id, entityNumber: rfq.rfqNumber,
      action: `RFQ ${rfq.rfqNumber} created by ${data.actor?.name || "purchasing"} (${invited.length} vendor(s) invited)`,
      actorName: data.actor?.name || "purchasing", actorRole: data.actor?.role, actorId: data.actor?.id,
    });
    return rfq;
  }

  
  static async submitVendorQuote(input: SubmitQuoteInput) {
    if (!input.rfqVendorId) throw badRequest("RFQ vendor entry is required ('rfqVendorId').");
    if (!Array.isArray(input.items) || input.items.length === 0) throw badRequest("At least one quotation line is required ('items').");
    const deliveryDays = input.deliveryDays === undefined || input.deliveryDays === null ? null
      : reqNum(input.deliveryDays, "Delivery days", { min: 0, max: 365 });
    if (deliveryDays !== null && !Number.isInteger(deliveryDays)) throw badRequest("Delivery days must be a whole number.");
    const qualityScore = input.qualityScore === undefined || input.qualityScore === null ? 85
      : reqNum(input.qualityScore, "Quality score", { min: 0, max: 100 });
    const result = await prisma.$transaction(async (tx) => {
      const rfqVendor = await tx.rfqVendor.findUnique({
        where: { id: input.rfqVendorId },
        include: { rfq: { include: { items: true } }, vendor: true },
      });
      if (!rfqVendor) throw notFound("RFQ vendor entry not found.");
      await advisoryLock(tx, `proc-rfq:${rfqVendor.rfqId}`);
      // Re-read under the lock: an awarded/closed RFQ can never be un-awarded
      // by a late quote resetting its status.
      const rfq = await tx.requestForQuotation.findUniqueOrThrow({ where: { id: rfqVendor.rfqId }, include: { items: true } });
      if (!["sent", "quotes_received", "evaluated"].includes(rfq.status)) {
        throw badRequest(`Quotes cannot be submitted for an RFQ in '${rfq.status}' status.`);
      }
      const freshVendor = await tx.rfqVendor.findUniqueOrThrow({ where: { id: input.rfqVendorId } });
      if (!["invited", "quoted"].includes(freshVendor.status)) {
        throw badRequest(`This vendor entry is '${freshVendor.status}' and cannot submit a quote.`);
      }
      assertVendorActive(rfqVendor.vendor);
      const rfqItemById = new Map(rfq.items.map((i) => [i.id, i]));
      const seen = new Set<string>();
      let totalQuoted = 0;
      const quoteItemsData = input.items.map((item, idx) => {
        const rfqItem = rfqItemById.get(item.rfqItemId);
        if (!rfqItem) throw badRequest(`Quotation line ${idx + 1} does not belong to this RFQ.`);
        if (seen.has(item.rfqItemId)) throw badRequest("Duplicate quotation lines for the same RFQ item are not allowed.");
        seen.add(item.rfqItemId);
        const unitPrice = reqNum(item.unitPrice, `Line ${idx + 1} unit price`, { min: 0, exclusiveMin: true, max: MAX_MONEY });
        const taxRate = percent(item.taxRate, `Line ${idx + 1} tax rate`);
        // Quoted totals are tax-inclusive, matching PO line totals.
        const lineTotal = round2(unitPrice * rfqItem.quantity * (1 + taxRate / 100));
        totalQuoted = round2(totalQuoted + lineTotal);
        return { rfqItemId: item.rfqItemId, unitPrice, taxRate, lineTotal, notes: item.notes || null };
      });
      if (seen.size !== rfq.items.length) {
        throw badRequest("The quotation must price every RFQ line item before it can be awarded.");
      }
      await tx.vendorQuotationItem.deleteMany({ where: { rfqVendorId: input.rfqVendorId } });
      const updatedVendor = await tx.rfqVendor.update({
        where: { id: input.rfqVendorId },
        data: {
          status: "quoted", deliveryDays,
          paymentTerms: input.paymentTerms || null,
          quotationReference: input.quotationReference || null,
          qualityScore, remarks: input.remarks || null,
          totalQuoted, submittedAt: new Date(),
          quotationItems: { create: quoteItemsData },
        },
        include: { vendor: true, quotationItems: true },
      });
      const claimed = await tx.requestForQuotation.updateMany({
        where: { id: rfq.id, status: { in: ["sent", "quotes_received", "evaluated"] } },
        data: { status: "quotes_received" },
      });
      if (claimed.count === 0) throw conflict("This RFQ changed while the quote was being saved. Refresh and retry.");
      return { updatedVendor, rfqNumber: rfq.rfqNumber, rfqId: rfq.id, vendorName: rfqVendor.vendor.name };
    }, { maxWait: 10000, timeout: 30000 });
    await logProcurementActivity({
      entityType: "RequestForQuotation", entityId: result.rfqId, entityNumber: result.rfqNumber,
      action: `Vendor quote from ${result.vendorName} recorded on RFQ ${result.rfqNumber} by ${input.actor?.name || "purchasing"}`,
      actorName: input.actor?.name || "purchasing", actorRole: input.actor?.role, actorId: input.actor?.id,
    });
    return result.updatedVendor;
  }

  
  static async awardRfqAndGeneratePo(rfqId: string, winnerVendorId: string, actorName = "Procurement Lead", actorId?: string, actorRole?: string) {
    const result = await prisma.$transaction(async (tx) => {
      await advisoryLock(tx, `proc-rfq:${rfqId}`);
      const rfq = await tx.requestForQuotation.findUnique({
        where: { id: rfqId },
        include: {
          items: { include: { product: true } },
          vendors: { include: { vendor: true, quotationItems: true } },
          prLinks: true,
        },
      });
      if (!rfq) throw notFound("RFQ not found.");
      if (!["sent", "quotes_received", "evaluated"].includes(rfq.status)) {
        throw badRequest(`RFQ in '${rfq.status}' status cannot be awarded again.`);
      }
      const winner = rfq.vendors.find((v) => v.vendorId === winnerVendorId || v.id === winnerVendorId);
      if (!winner) throw notFound("Winner vendor not found for this RFQ.");
      assertVendorActive(winner.vendor);
      // Only a vendor who actually quoted (every line priced) can win; the PO
      // is priced from the quote, never from product cost.
      if (winner.status !== "quoted" || winner.quotationItems.length === 0) {
        throw badRequest(`Vendor '${winner.vendor.name}' has not submitted a quotation for this RFQ and cannot be awarded it.`);
      }
      const quoteByItem = new Map(winner.quotationItems.map((qi) => [qi.rfqItemId, qi]));
      for (const item of rfq.items) {
        const qi = quoteByItem.get(item.id);
        if (!qi || !(qi.unitPrice > 0)) throw badRequest(`The winning quotation does not price '${item.description}'. A complete quotation is required to award.`);
      }
      // Linked requisitions: approved only, and the award CONVERTS them
      // (convertedQuantity + status) so the same requisition cannot be
      // ordered twice. Allocation matches RFQ lines to PR lines by product,
      // then description+unit; exceeding the approved remainder blocks award.
      const prIds = rfq.prLinks.map((l) => l.prId);
      const allocations: Array<{ rfqItemId: string; prItemId: string; prId: string; quantity: number }> = [];
      if (prIds.length) {
        for (const prId of [...prIds].sort()) await advisoryLock(tx, `proc-pr:${prId}`);
        const linkedPrs = await tx.purchaseRequisition.findMany({ where: { id: { in: prIds } }, include: { items: true } });
        if (linkedPrs.length !== prIds.length) throw notFound("Linked purchase requisition not found.");
        const ineligible = linkedPrs.filter((pr) => pr.status !== "approved" && pr.status !== "partially_converted");
        if (ineligible.length) {
          throw badRequest("Linked purchase requisition(s) are not approved, so this RFQ cannot be awarded into a PO.");
        }
        const remaining = new Map<string, number>();
        const prItemMeta = new Map<string, any>();
        for (const pr of linkedPrs) for (const it of pr.items) {
          remaining.set(it.id, Math.max(0, it.quantity - it.convertedQuantity));
          prItemMeta.set(it.id, { ...it, prId: pr.id });
        }
        const norm = (v: string) => String(v || "").trim().toLowerCase();
        for (const rfqItem of rfq.items) {
          let need = rfqItem.quantity;
          const candidates = Array.from(prItemMeta.values()).filter((it) =>
            norm(it.unit || "unit") === norm(rfqItem.unit || "unit") &&
            ((rfqItem.productId && it.productId === rfqItem.productId &&
              (!it.description || norm(it.description) === norm(rfqItem.description))) ||
              (!rfqItem.productId && !it.productId && norm(it.description) === norm(rfqItem.description)))
          );
          for (const cand of candidates) {
            if (need <= 1e-9) break;
            const avail = remaining.get(cand.id) || 0;
            if (avail <= 1e-9) continue;
            const take = Math.min(avail, need);
            allocations.push({ rfqItemId: rfqItem.id, prItemId: cand.id, prId: cand.prId, quantity: take });
            remaining.set(cand.id, avail - take);
            need = round2(need - take);
          }
          if (need > 1e-9) {
            throw badRequest(`Awarding '${rfqItem.description}' (${rfqItem.quantity}) exceeds the quantity remaining on the approved requisition(s). Convert the requisition directly or reduce the RFQ quantity.`);
          }
        }
      }
      const now = new Date();
      const claimed = await tx.requestForQuotation.updateMany({
        where: { id: rfqId, status: { in: ["sent", "quotes_received", "evaluated"] } },
        data: { status: "awarded", winnerVendorId: winner.vendorId, awardedAt: now },
      });
      if (claimed.count === 0) throw conflict("This RFQ was already awarded. Refresh and retry.");
      await tx.rfqVendor.updateMany({ where: { rfqId }, data: { isWinner: false, status: "declined" } });
      await tx.rfqVendor.update({ where: { id: winner.id }, data: { isWinner: true, status: "winner" } });
      // PO lines: one per allocation segment (keeps prItemId traceability),
      // tax-inclusive line totals consistent with direct POs.
      let totalAmount = 0;
      const poItemsData: any[] = [];
      for (const rfqItem of rfq.items) {
        const qi = quoteByItem.get(rfqItem.id)!;
        const segments = allocations.filter((a) => a.rfqItemId === rfqItem.id);
        const parts = segments.length ? segments.map((a) => ({ quantity: a.quantity, prItemId: a.prItemId })) : [{ quantity: rfqItem.quantity, prItemId: null as string | null }];
        for (const part of parts) {
          const lineTotal = round2(qi.unitPrice * part.quantity * (1 + (qi.taxRate || 0) / 100));
          totalAmount = round2(totalAmount + lineTotal);
          poItemsData.push({
            productId: rfqItem.productId || null,
            itemCode: rfqItem.itemCode || rfqItem.product?.sku || null,
            description: rfqItem.description || rfqItem.product?.name || "RFQ Item",
            quantity: part.quantity, unit: rfqItem.unit,
            unitCost: qi.unitPrice, discountPercent: 0,
            taxPercent: qi.taxRate || 0, lineTotal,
            prItemId: part.prItemId,
          });
        }
      }
      const poNumber = await generatePoNumber(tx);
      const deliveryDays = winner.deliveryDays || 7;
      const expectedDate = new Date(Date.now() + deliveryDays * 24 * 60 * 60 * 1000);
      const po = await tx.purchaseOrder.create({
        data: {
          poNumber, poType: "standard",
          vendorId: winner.vendorId, rfqId: rfq.id,
          prId: prIds[0] || null,
          supplierName: winner.vendor.name,
          supplierEmail: winner.vendor.email || "orders@vendor.pk",
          poDate: now, expectedDeliveryDate: expectedDate,
          paymentTerms: winner.paymentTerms || winner.vendor.paymentTerms || "Net 30",
          currency: winner.vendor.currency || "PKR",
          shippingAddress: "Central Warehouse, Workshop St, Gulberg III, Lahore, Pakistan",
          termsAndConditions: "Standard Commercial Terms: Goods subject to Quality Inspection upon receipt. 3-Way Invoice Matching strictly enforced before disbursement.",
          status: "draft",
          createdBy: actorName || null, createdById: actorId || null,
          approvedBy: null, approvedAt: null,
          totalAmount, whtAmount: 0, netPayable: totalAmount,
          items: { create: poItemsData },
        },
        include: { items: true, vendor: true },
      });
      for (const a of allocations) {
        const updated: number = await tx.$executeRawUnsafe(
          `UPDATE "PurchaseRequisitionItem" SET "convertedQuantity" = "convertedQuantity" + $1 WHERE "id" = $2 AND "convertedQuantity" + $1 <= "quantity" + 0.000000001`,
          a.quantity, a.prItemId
        );
        if (updated === 0) throw conflict("The approved requisition quantity changed during award. Refresh and retry.");
      }
      for (const prId of prIds) {
        const items = await tx.purchaseRequisitionItem.findMany({ where: { prId } });
        const allConverted = items.length > 0 && items.every((it) => it.convertedQuantity >= it.quantity - 1e-9);
        const anyConverted = items.some((it) => it.convertedQuantity > 0);
        await tx.purchaseRequisition.update({
          where: { id: prId },
          data: { status: allConverted ? "converted_to_po" : anyConverted ? "partially_converted" : "approved" },
        });
      }
      const freshRfq = await tx.requestForQuotation.findUniqueOrThrow({ where: { id: rfqId } });
      return { rfq: freshRfq, winner, po, prIds };
    }, { maxWait: 10000, timeout: 30000 });
    await logProcurementActivity({
      entityType: "RequestForQuotation", entityId: result.rfq.id, entityNumber: result.rfq.rfqNumber,
      action: `RFQ ${result.rfq.rfqNumber} awarded to ${result.winner.vendor.name}, generating purchase order ${result.po.poNumber}, by ${actorName}`,
      actorName, actorRole, actorId,
    });
    await logProcurementActivity({
      entityType: "PurchaseOrder", entityId: result.po.id, entityNumber: result.po.poNumber,
      action: `Purchase order ${result.po.poNumber} created from RFQ ${result.rfq.rfqNumber} award by ${actorName}`,
      actorName, actorRole, actorId,
    });
    for (const prId of result.prIds) {
      await logProcurementActivity({
        entityType: "PurchaseRequisition", entityId: prId,
        action: `Purchase requisition converted to purchase order ${result.po.poNumber} via RFQ ${result.rfq.rfqNumber} award by ${actorName}`,
        actorName, actorRole, actorId,
      });
    }
    return { rfq: result.rfq, winner: result.winner, po: result.po };
  }

    // ==========================================
  // 4. PURCHASE ORDER (PO) LIFECYCLE
  // ==========================================

  static async getPurchaseOrders(filter?: { status?: string; poType?: string }) {
    const where: any = {};
    if (filter?.status && filter.status !== "all") where.status = filter.status;
    if (filter?.poType && filter.poType !== "all") where.poType = filter.poType;

    return await prisma.purchaseOrder.findMany({
      where,
      include: {
        vendor: true,
        pr: true,
        rfq: true,
        items: {
          include: { product: true },
        },
        goodsReceipts: {
          include: { items: true },
        },
        supplierInvoices: {
          include: { payments: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }


  static async createPurchaseOrder(data: CreatePoInput) {
    const poType = data.poType || "standard";
    if (!["standard", "blanket", "service"].includes(poType)) {
      throw badRequest(`Invalid PO type '${poType}'. Use standard, blanket, or service.`);
    }
    if (data.rfqId) throw badRequest("A purchase order linked to an RFQ can only be created by awarding the RFQ.");
    if (!data.vendorId) throw badRequest("Choose a vendor for this purchase order. Direct purchase orders without a vendor are not allowed.");
    if (!Array.isArray(data.items) || data.items.length === 0) throw badRequest("At least one order line item is required ('items').");
    if (data.items.length > 200) throw badRequest("A purchase order cannot have more than 200 line items.");
    const poDate = validDate(data.poDate, "PO date") || new Date();
    const expectedDeliveryDate = validDate(data.expectedDeliveryDate, "Expected delivery date");
    const vendor = await prisma.vendor.findUnique({ where: { id: data.vendorId } });
    if (!vendor) throw notFound("Vendor not found.");
    assertVendorActive(vendor);
    const products = await assertProductsExist(prisma, data.items.map((i) => i.productId));
    // Normalise + validate lines before any write.
    const lines = data.items.map((it, idx) => {
      const prod = it.productId ? products.get(it.productId) : null;
      const description = String(it.description || prod?.name || "").trim();
      if (!description) throw badRequest(`Line ${idx + 1}: description is required.`);
      const quantity = qty(it.quantity, `Line ${idx + 1} quantity`);
      const unitCost = it.unitCost === undefined || it.unitCost === null
        ? (prod ? money(prod.costPrice, `Line ${idx + 1} unit cost`) : (() => { throw badRequest(`Line ${idx + 1}: unit cost is required.`); })())
        : money(it.unitCost, `Line ${idx + 1} unit cost`);
      const discountPercent = percent(it.discountPercent, `Line ${idx + 1} discount percent`);
      const taxPercent = percent(it.taxPercent, `Line ${idx + 1} tax percent`);
      const lineTotal = round2(unitCost * quantity * (1 - discountPercent / 100) * (1 + taxPercent / 100));
      return {
        productId: it.productId || null,
        itemCode: it.itemCode || prod?.sku || null,
        description, quantity, unitCost,
        unit: it.unit || prod?.unit || "unit",
        discountPercent, taxPercent, lineTotal,
        deliverySchedule: it.deliverySchedule || null,
        prItemId: it.prItemId || null,
        quantityReceived: 0, quantityInvoiced: 0,
      };
    });
    // Service PO rule (procurement #9): goods (stock product lines) can
    // never be labelled "service" to skip goods receipt.
    if (poType === "service" && lines.some((l) => l.productId)) {
      throw badRequest("A service purchase order cannot contain stock product lines. Use a standard PO for goods so they are received on a GRN.");
    }
    // Header-only PR linkage (procurement #1, High): a PO linked to an
    // approved requisition (header prId and/or any line prItemId) must
    // link EVERY line to a requisition line whose approved quantity is
    // claimed. Previously header-only lines ordered 999 against an
    // approved quantity of 2, repeatably.
    if ((data.prId || lines.some((l) => l.prItemId)) && lines.some((l) => !l.prItemId)) {
      throw badRequest("Every line of a purchase order raised from an approved requisition must be linked to a requisition line. Unlinked lines cannot ride on the requisition approval.");
    }
    const totalAmount = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
    const po = await prisma.$transaction(async (tx) => {
      // Any PR linkage (header prId and/or line prItemIds) requires a
      // manager-approved requisition — direct PO creation must not bypass
      // PR approval. Locks serialise concurrent conversions of the same PR.
      const prItemIds = Array.from(new Set(lines.map((l) => l.prItemId).filter(Boolean))) as string[];
      let prItems: any[] = [];
      if (prItemIds.length) {
        prItems = await tx.purchaseRequisitionItem.findMany({ where: { id: { in: prItemIds } } });
        if (prItems.length !== prItemIds.length) throw notFound("Linked requisition line not found.");
      }
      const involvedPrIds = Array.from(new Set([
        ...(data.prId ? [data.prId] : []),
        ...prItems.map((it) => it.prId),
      ]));
      for (const prId of [...involvedPrIds].sort()) await advisoryLock(tx, `proc-pr:${prId}`);
      if (involvedPrIds.length) {
        const prs = await tx.purchaseRequisition.findMany({ where: { id: { in: involvedPrIds } }, select: { id: true, prNumber: true, status: true } });
        if (prs.length !== involvedPrIds.length) throw notFound("Linked purchase requisition not found.");
        const ineligible = prs.filter((pr) => pr.status !== "approved" && pr.status !== "partially_converted");
        if (ineligible.length) {
          throw badRequest("Linked purchase requisition(s) cannot be converted to a PO. Only manager-approved requisitions can become purchase orders.");
        }
        // Multi-PR conversion passes prId of the first PR with lines from
        // several approved PRs; allowed only when every line's PR is
        // itself approved (checked above).
        // PR-line identity (#5): same product/unit/description as approved.
        const prItemById = new Map(prItems.map((it: any) => [it.id, it]));
        lines.forEach((l, idx) => {
          if (l.prItemId) assertPrLineIdentity(l, prItemById.get(l.prItemId), idx);
        });
        // Aggregate duplicate lines per PR item, then claim atomically.
        const claimByPrItem = new Map<string, number>();
        for (const l of lines) if (l.prItemId) claimByPrItem.set(l.prItemId, (claimByPrItem.get(l.prItemId) || 0) + l.quantity);
        for (const [prItemId, claimQty] of claimByPrItem) {
          const updated: number = await tx.$executeRawUnsafe(
            `UPDATE "PurchaseRequisitionItem" SET "convertedQuantity" = "convertedQuantity" + $1 WHERE "id" = $2 AND "convertedQuantity" + $1 <= "quantity" + 0.000000001`,
            claimQty, prItemId
          );
          if (updated === 0) {
            const fresh = await tx.purchaseRequisitionItem.findUnique({ where: { id: prItemId } });
            const remaining = fresh ? Math.max(0, fresh.quantity - fresh.convertedQuantity) : 0;
            throw badRequest(`Quantity ${claimQty} cannot be converted. Only ${remaining} remaining of ${fresh?.quantity ?? 0} approved on the requisition.`);
          }
        }
      }
      const poNumber = await generatePoNumber(tx);
      const created = await tx.purchaseOrder.create({
        data: {
          poNumber, poType,
          vendorId: vendor.id,
          // Supplier identity comes from the vendor master, not the request.
          supplierName: vendor.name,
          supplierEmail: vendor.email || "orders@vendor.pk",
          prId: data.prId || involvedPrIds[0] || null,
          rfqId: null,
          poDate, expectedDeliveryDate,
          paymentTerms: data.paymentTerms || vendor.paymentTerms || "Net 30",
          currency: data.currency || vendor.currency || "PKR",
          shippingAddress: data.shippingAddress || "Central Warehouse, Workshop St, Gulberg III, Lahore, Pakistan",
          termsAndConditions: data.termsAndConditions || "Standard Purchase Terms: 100% inspection upon receipt. Discrepancies reportable within 48h.",
          status: "draft",
          createdBy: data.createdBy || data.actorName || null,
          createdById: data.createdById || data.actorId || null,
          totalAmount, whtAmount: 0, netPayable: totalAmount,
          items: { create: lines },
        },
        include: { items: { include: { product: true } }, vendor: true },
      });
      // Requisition status follows actual converted quantities (partial vs full).
      for (const prId of involvedPrIds) {
        const items = await tx.purchaseRequisitionItem.findMany({ where: { prId } });
        const allConverted = items.length > 0 && items.every((it) => it.convertedQuantity >= it.quantity - 1e-9);
        const anyConverted = items.some((it) => it.convertedQuantity > 0);
        await tx.purchaseRequisition.update({
          where: { id: prId },
          data: { status: allConverted ? "converted_to_po" : anyConverted ? "partially_converted" : "approved" },
        });
      }
      return created;
    }, { maxWait: 10000, timeout: 30000 });
    await logProcurementActivity({
      entityType: "PurchaseOrder", entityId: po.id, entityNumber: po.poNumber,
      action: `Purchase order ${po.poNumber} created by ${data.createdBy || data.actorName || "purchasing"}`,
      actorName: data.createdBy || data.actorName || "purchasing",
      actorRole: (data as any).actorRole, actorId: data.createdById || data.actorId,
    });
    return po;
  }

  
  static async approvePurchaseOrder(id: string, actorName = "Admin", actorId?: string, actorRole?: string) {
    const po = await prisma.purchaseOrder.findUnique({ where: { id } });
    if (!po) throw notFound("Purchase order not found.");
    // Segregation of duties by stable user ID. Name comparison is only a
    // legacy fallback when neither side has an ID — two different people who
    // share a name must not block each other.
    const sameById = Boolean(po.createdById && actorId && po.createdById === actorId);
    const sameByName = Boolean(
      !po.createdById && !actorId && po.createdBy && actorName &&
      po.createdBy.trim().toLowerCase() === actorName.trim().toLowerCase()
    );
    if (sameById || sameByName) {
      throw new ProcurementError(
        `Segregation of Duties Violation: You cannot approve Purchase Order #${po.poNumber} because you created it (${po.createdBy}). An independent approver must review and approve this PO.`,
        403
      );
    }
    if (po.status !== "draft") {
      throw badRequest(`Purchase order in '${po.status}' status cannot be approved. Only Draft POs await approval.`);
    }
    const claimed = await prisma.purchaseOrder.updateMany({
      where: { id, status: "draft" },
      data: { status: "approved", approvedBy: actorName, approvedAt: new Date() },
    });
    if (claimed.count === 0) throw conflict(`Purchase order ${po.poNumber} was already actioned by someone else. Refresh and retry.`);
    const updated = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: true, vendor: true } });
    await logProcurementActivity({
      entityType: "PurchaseOrder", entityId: updated.id, entityNumber: updated.poNumber,
      action: `Purchase order ${updated.poNumber} approved by ${actorName}`,
      actorName, actorRole, actorId,
    });
    return updated;
  }

  
  static async rejectPurchaseOrder(id: string, actorName = "Admin", reason?: string, actorId?: string, actorRole?: string) {
    const po = await prisma.purchaseOrder.findUnique({ where: { id }, include: { items: true } });
    if (!po) throw notFound("Purchase order not found.");
    if (po.status !== "draft") {
      throw badRequest(`Purchase order in '${po.status}' status cannot be rejected. Only Draft POs await approval.`);
    }
    if (!String(reason || "").trim()) {
      throw badRequest("A rejection reason is required so the purchaser knows why the PO was not approved.");
    }
    const rejectionNote = `[REJECTED by ${actorName} on ${formatPktDate(new Date())}: ${reason || "Purchase order rejected"}]`;
    const updatedTerms = po.termsAndConditions ? `${rejectionNote}\n\n${po.termsAndConditions}` : rejectionNote;
    // Deep-audit 2026-12-16 procurement #6: rejection used to leave the
    // requisition permanently consumed (convertedQuantity + status) and
    // an RFQ stuck awarded. Release both in the same transaction so the
    // approved requisition can be converted/sourced again.
    const releasedPrIds = Array.from(
      new Set(po.items.map((it) => (it as any).prItemId).filter(Boolean))
    ) as string[];
    const result = await prisma.$transaction(async (tx) => {
      if (po.rfqId) await advisoryLock(tx, `proc-rfq:${po.rfqId}`);
      const prItemRows = releasedPrIds.length
        ? await tx.purchaseRequisitionItem.findMany({ where: { id: { in: releasedPrIds } }, select: { id: true, prId: true } })
        : [];
      const prIds = Array.from(new Set([
        ...(po.prId ? [po.prId] : []),
        ...prItemRows.map((r) => r.prId),
      ]));
      for (const prId of [...prIds].sort()) await advisoryLock(tx, `proc-pr:${prId}`);
      const claimed = await tx.purchaseOrder.updateMany({
        where: { id, status: "draft" },
        data: { status: "rejected", termsAndConditions: updatedTerms },
      });
      if (claimed.count === 0) throw conflict(`Purchase order ${po.poNumber} was already actioned by someone else. Refresh and retry.`);
      // Give the claimed quantity back, line by line (floored at zero for
      // any legacy header-only claim that never incremented).
      for (const item of po.items) {
        const prItemId = (item as any).prItemId;
        if (!prItemId) continue;
        await tx.$executeRawUnsafe(
          `UPDATE "PurchaseRequisitionItem" SET "convertedQuantity" = GREATEST(0, "convertedQuantity" - $1) WHERE "id" = $2`,
          item.quantity, prItemId
        );
      }
      for (const prId of prIds) {
        const pr = await tx.purchaseRequisition.findUnique({ where: { id: prId }, select: { status: true } });
        if (!pr || !["approved", "partially_converted", "converted_to_po"].includes(pr.status)) continue;
        const items = await tx.purchaseRequisitionItem.findMany({ where: { prId } });
        const allConverted = items.length > 0 && items.every((it) => it.convertedQuantity >= it.quantity - 1e-9);
        const anyConverted = items.some((it) => it.convertedQuantity > 0);
        await tx.purchaseRequisition.update({
          where: { id: prId },
          data: { status: allConverted ? "converted_to_po" : anyConverted ? "partially_converted" : "approved" },
        });
      }
      // RFQ-award PO rejected: un-award the RFQ so it can be re-awarded.
      // Winner goes back to quoted; declined vendors return to quoted
      // (they priced) or invited (they never did).
      let rfqReleased = false;
      if (po.rfqId) {
        const rfq = await tx.requestForQuotation.findUnique({
          where: { id: po.rfqId },
          include: { vendors: { include: { quotationItems: { select: { id: true } } } } },
        });
        if (rfq && rfq.status === "awarded") {
          await tx.requestForQuotation.update({
            where: { id: rfq.id },
            data: { status: "quotes_received", winnerVendorId: null, awardedAt: null },
          });
          for (const v of rfq.vendors) {
            await tx.rfqVendor.update({
              where: { id: v.id },
              data: {
                isWinner: false,
                status: v.quotationItems.length > 0 ? "quoted" : "invited",
              },
            });
          }
          rfqReleased = true;
        }
      }
      const updated = await tx.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: true, vendor: true } });
      return { updated, prIds, rfqReleased };
    }, { maxWait: 10000, timeout: 30000 });
    await logProcurementActivity({
      entityType: "PurchaseOrder", entityId: result.updated.id, entityNumber: result.updated.poNumber,
      action: `Purchase order ${result.updated.poNumber} rejected by ${actorName}${reason ? ` — ${reason}` : ""}; linked requisition quantity released`,
      actorName, actorRole, actorId,
    });
    for (const prId of result.prIds) {
      await logProcurementActivity({
        entityType: "PurchaseRequisition", entityId: prId,
        action: `Requisition quantity released after purchase order ${result.updated.poNumber} was rejected by ${actorName}`,
        actorName, actorRole, actorId,
      });
    }
    if (result.rfqReleased && po.rfqId) {
      await logProcurementActivity({
        entityType: "RequestForQuotation", entityId: po.rfqId,
        action: `RFQ award released after purchase order ${result.updated.poNumber} was rejected by ${actorName}`,
        actorName, actorRole, actorId,
      });
    }
    return result.updated;
  }


  static async sendPoToVendor(id: string, actorName = "Procurement", actorId?: string, actorRole?: string) {
    const po = await prisma.purchaseOrder.findUnique({ where: { id } });
    if (!po) throw notFound("Purchase order not found.");
    if (po.status !== "approved") {
      throw badRequest(`Purchase order in '${po.status}' status cannot be sent to the vendor. Only Approved POs can be sent.`);
    }
    const claimed = await prisma.purchaseOrder.updateMany({
      where: { id, status: "approved" },
      data: { status: "sent_to_vendor", sentAt: new Date() },
    });
    if (claimed.count === 0) throw conflict(`Purchase order ${po.poNumber} was already actioned by someone else. Refresh and retry.`);
    const updated = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: true, vendor: true } });
    await logProcurementActivity({
      entityType: "PurchaseOrder", entityId: updated.id, entityNumber: updated.poNumber,
      action: `Purchase order ${updated.poNumber} sent to vendor by ${actorName}`,
      actorName, actorRole, actorId,
    });
    return updated;
  }

    // Convert multiple PRs or single PR into a single PO

  static async convertPrsToPo(params: {
    prIds: string[];
    vendorId: string;
    poType?: "standard" | "blanket" | "service";
    expectedDeliveryDate?: string | Date;
    items?: CreatePoItemInput[];
    actorName?: string;
    actorId?: string;
    actorRole?: string;
  }) {
    const prIds = Array.from(new Set((params.prIds || []).filter(Boolean)));
    if (prIds.length === 0) throw badRequest("At least one purchase requisition is required ('prIds').");
    const prs = await prisma.purchaseRequisition.findMany({
      where: { id: { in: prIds } },
      include: { items: { include: { product: true } } },
    });
    // Every requested PR must exist — a fake id must not be silently ignored.
    if (prs.length !== prIds.length) throw notFound("Purchase requisition not found. One or more requisition ids do not exist.");
    const ineligible = prs.filter((pr) => pr.status !== "approved" && pr.status !== "partially_converted");
    if (ineligible.length > 0) {
      throw badRequest("Linked purchase requisition(s) cannot be converted to a PO. Only approved requisitions can be converted.");
    }
    const vendor = await prisma.vendor.findUnique({ where: { id: params.vendorId } });
    if (!vendor) throw notFound("Vendor not found.");
    assertVendorActive(vendor);
    let poItems: CreatePoItemInput[] = [];
    if (params.items && params.items.length > 0) {
      const allowedPrItemIds = new Set(prs.flatMap((pr) => pr.items.map((it) => it.id)));
      for (const [idx, it] of params.items.entries()) {
        if (!it.prItemId || !allowedPrItemIds.has(it.prItemId)) {
          throw badRequest(`Line ${idx + 1} does not belong to the selected approved requisition(s).`);
        }
      }
      poItems = params.items;
    } else {
      for (const pr of prs) {
        for (const it of pr.items) {
          const remainingQty = Math.max(0, it.quantity - it.convertedQuantity);
          if (remainingQty > 0) {
            poItems.push({
              productId: it.productId || undefined,
              itemCode: it.itemCode || it.product?.sku || undefined,
              description: it.description || it.product?.name || "PR Item",
              quantity: remainingQty,
              unitCost: it.estimatedPrice || it.product?.costPrice || 0,
              unit: it.unit,
              prItemId: it.id,
            });
          }
        }
      }
    }
    if (poItems.length === 0) throw badRequest("All items from selected PRs have already been converted to POs.");
    // createPurchaseOrder atomically claims convertedQuantity and updates PR
    // status exactly once (the old second increment here double-counted
    // partial conversions).
    const createdPo = await this.createPurchaseOrder({
      poType: params.poType || "standard",
      vendorId: vendor.id,
      supplierName: vendor.name,
      supplierEmail: vendor.email || "orders@vendor.pk",
      prId: prs[0]?.id,
      expectedDeliveryDate: params.expectedDeliveryDate,
      paymentTerms: vendor.paymentTerms || "Net 30",
      createdBy: params.actorName || undefined,
      createdById: params.actorId || undefined,
      actorRole: params.actorRole,
      items: poItems,
    } as CreatePoInput);
    for (const pr of prs) {
      await logProcurementActivity({
        entityType: "PurchaseRequisition", entityId: pr.id, entityNumber: pr.prNumber,
        action: `Purchase requisition ${pr.prNumber} converted to purchase order ${createdPo.poNumber} by ${params.actorName || "purchasing"}`,
        actorName: params.actorName || "purchasing", actorRole: params.actorRole, actorId: params.actorId,
      });
    }
    return createdPo;
  }

    // ==========================================
  // 5. GOODS RECEIPT NOTE (GRN) & INVENTORY RECEIPT
  // ==========================================

  static async getGoodsReceipts() {
    return await prisma.goodsReceipt.findMany({
      include: {
        po: { include: { vendor: true } },
        items: { include: { product: true, poItem: true } },
        supplierInvoices: true,
      },
      orderBy: { createdAt: "desc" },
    });
  }

  /** PO statuses that may receive goods (schema: draft, approved, sent_to_vendor, partially_received, fully_received, closed, cancelled, rejected). */
  static readonly GRN_RECEIVABLE_PO_STATUSES = ["approved", "sent_to_vendor", "sent", "partially_received"];

  static async createGoodsReceipt(data: CreateGrnInput) {
    const po = await prisma.purchaseOrder.findUnique({
      where: { id: data.poId },
      include: { items: { include: { product: true } }, vendor: true },
    });
    if (!po) throw notFound("Purchase order not found.");
    if (!ProcurementService.GRN_RECEIVABLE_PO_STATUSES.includes(po.status)) {
      throw badRequest(
        `Goods cannot be received against PO ${po.poNumber} in status '${po.status}'. Allowed: approved, sent_to_vendor, partially_received.`
      );
    }
    const QUALITY_STATUSES = ["Accepted", "Rejected", "Hold"];
    if (data.qualityStatus && !QUALITY_STATUSES.includes(data.qualityStatus)) {
      throw badRequest(`Invalid quality status '${data.qualityStatus}'. Use Accepted, Rejected, or Hold.`);
    }
    // Header quality is not decorative (procurement #13): a Rejected/Hold
    // header with Accepted lines used to fully receive the PO.
    if (
      data.qualityStatus && data.qualityStatus !== "Accepted" &&
      Array.isArray(data.items) &&
      data.items.some((it) => (it.qualityStatus || "Accepted") === "Accepted")
    ) {
      throw badRequest(`GRN header quality is '${data.qualityStatus}' but a line is Accepted. Make the header and lines agree before receiving.`);
    }
    const receivedDate = validDate(data.receivedDate, "Received date") || new Date();
    if (!String(data.receivedBy || "").trim()) throw badRequest("Received by is required.");
    if (!Array.isArray(data.items) || data.items.length === 0) {
      throw badRequest("At least one GRN line is required.");
    }

    // Pre-validate all lines for over-receive before any mutations
    const seenPoItemIds = new Set<string>();
    for (const item of data.items) {
      const poItem = po.items.find((pi) => pi.id === item.poItemId);
      if (!poItem) {
        throw badRequest(`GRN line '${item.poItemId || "(missing)"}' does not belong to PO ${po.poNumber}.`);
      }
      // Duplicate lines for the same PO item each passed the remaining
      // check individually while their SUM over-received (the in-tx
      // re-check reads the same pre-increment snapshot per line). One
      // GRN line per PO item, always.
      if (seenPoItemIds.has(poItem.id)) {
        throw badRequest(`Duplicate GRN lines for PO item '${poItem.description || poItem.itemCode || poItem.id}'. Combine them into one line.`);
      }
      seenPoItemIds.add(poItem.id);
      // The stocked product is the PO LINE's product: a caller-supplied
      // productId previously overrode it, so stock landed in a different
      // product than the one ordered while the PO line was marked received.
      if (item.productId && poItem.productId && item.productId !== poItem.productId) {
        throw badRequest(
          `GRN line product does not match the PO line's product for '${poItem.description || poItem.itemCode || poItem.id}'. Receive the product that was ordered.`
        );
      }
      if (item.qualityStatus && !["Accepted", "Rejected", "Hold"].includes(item.qualityStatus)) {
        throw badRequest(`Invalid quality status '${item.qualityStatus}'. Use Accepted, Rejected, or Hold.`);
      }
      validDate(item.expiryDate, "Expiry date");
      const qtyRec = qty(item.quantityReceived, `Received quantity for '${poItem.description || poItem.itemCode}'`);
      const alreadyReceived = Number(poItem.quantityReceived) || 0;
      const ordered = Number(poItem.quantity) || 0;
      const remaining = Math.max(0, ordered - alreadyReceived);
      if (qtyRec > remaining + 1e-9) {
        throw badRequest(
          `Cannot over-receive for PO line "${poItem.description || poItem.itemCode || poItem.id}": received ${qtyRec} but only ${remaining} remaining of ${ordered} ordered`
        );
      }
    }

    // Build GRN lines (pure computation)
    const grnItemsData: Array<{
      poItemId: string | null;
      productId: string | null;
      itemCode: string | null;
      description: string;
      unit: string;
      quantityReceived: number;
      quantityAccepted: number;
      quantityRejected: number;
      qualityStatus: string;
      rejectionReason: string | null;
      batchNumber: string | null;
      serialNumber: string | null;
      expiryDate: Date | null;
    }> = [];
    let totalAcceptedValue = 0;
    const unitCostByIndex: number[] = [];

    for (const item of data.items) {
      const poItem = po.items.find((pi) => pi.id === item.poItemId);
      // PO line's product wins; a caller productId is only a link for
      // PO lines that carry no product of their own.
      const pId = poItem?.productId || item.productId;
      // GR/IR and inventory clear at the PO NET price (procurement #3):
      // gross unitCost ignored the approved PO discount, so a 90%-off PO
      // received at 10x its approved value.
      const unitCost = round2((poItem?.unitCost || 0) * (1 - (Number(poItem?.discountPercent) || 0) / 100));

      const qtyRec = Number(item.quantityReceived);
      const quality = item.qualityStatus || "Accepted";
      const qtyAcc = quality === "Accepted" ? Number(item.quantityAccepted ?? qtyRec) : 0;
      if (!Number.isFinite(qtyAcc) || qtyAcc < 0 || qtyAcc > qtyRec) {
        throw badRequest(`Accepted quantity for '${poItem?.description || item.itemCode}' must be between 0 and the received quantity.`);
      }
      const qtyRej = qtyRec - qtyAcc;

      totalAcceptedValue += qtyAcc * unitCost;
      unitCostByIndex.push(unitCost);

      grnItemsData.push({
        poItemId: item.poItemId || null,
        productId: pId || null,
        itemCode: item.itemCode || poItem?.itemCode || null,
        description: item.description || poItem?.description || "Received Material",
        unit: item.unit || poItem?.unit || "unit",
        quantityReceived: qtyRec,
        quantityAccepted: qtyAcc,
        quantityRejected: qtyRej,
        qualityStatus: quality,
        rejectionReason: qtyRej > 0 ? (item.rejectionReason || "Failed QA inspection") : null,
        batchNumber: item.batchNumber || null,
        serialNumber: item.serialNumber || null,
        expiryDate: item.expiryDate ? new Date(item.expiryDate) : null,
      });
    }


    // Pass4-10 D4: serialized stock must be tracked at GRN. A serialized
    // product accepted with no serials created counter stock with zero
    // PosUnitSerial rows, duplicate serialNumber GRNs were accepted, and
    // the only register path (POS register_serials) is 403 while POS is
    // hidden. Now: pairs are required per accepted unit here, duplicates
    // (within the GRN, against PosUnitSerial, against prior GRN lines)
    // are refused, rows are created in the GRN transaction below, and
    // registerGrnSerials (procurement action) covers already-received
    // lines without unhiding POS.
    const serialNorm = (v: unknown) => String(v || "").trim().toUpperCase();
    const serialPairsByIndex: Array<Array<{ indoor: string; outdoor: string }>> =
      grnItemsData.map(() => []);
    {
      const seenSerials = new Set<string>();
      const productRows = await prisma.product.findMany({
        where: { id: { in: grnItemsData.map((g) => g.productId).filter((x): x is string => !!x) } },
        select: { id: true, name: true, isSerialized: true },
      });
      const productById = new Map(productRows.map((p) => [p.id, p]));
      for (let i = 0; i < data.items.length; i++) {
        const item = data.items[i];
        const gi = grnItemsData[i];
        const product = gi.productId ? productById.get(gi.productId) : null;
        const rawPairs = (item.serialPairs || item.serials || []) as any[];
        if (!Array.isArray(rawPairs)) throw badRequest("Serials must be a list of indoor/outdoor pairs.");
        const pairs = rawPairs.map((p: any) => ({
          indoor: String(p?.indoorSerial || p?.indoor || "").trim(),
          outdoor: String(p?.outdoorSerial || p?.outdoor || "").trim(),
        }));
        if (product?.isSerialized && gi.quantityAccepted > 0 && po.poType !== "service") {
          if (!Number.isInteger(gi.quantityAccepted)) {
            throw badRequest(`Serialized product '${product.name}' must be received in whole units.`);
          }
          if (pairs.length !== gi.quantityAccepted) {
            throw badRequest(
              `'${product.name}' is a serialized product: enter one indoor + outdoor serial pair for each of the ${gi.quantityAccepted} accepted unit(s) (got ${pairs.length}).`
            );
          }
        } else if (pairs.length > 0 && !product?.isSerialized) {
          throw badRequest(`'${product?.name || gi.description}' is not a serialized product; serial pairs cannot be registered for it.`);
        } else if (pairs.length > 0 && (gi.quantityAccepted <= 0 || po.poType === "service")) {
          throw badRequest("Serial pairs can only be registered for accepted units on a goods GRN.");
        }
        for (const pair of pairs) {
          if (!pair.indoor || !pair.outdoor) throw badRequest("Every serialized unit needs BOTH indoor and outdoor serials.");
          if (serialNorm(pair.indoor) === serialNorm(pair.outdoor)) {
            throw badRequest("Indoor and outdoor serials of a unit cannot be identical.");
          }
          for (const v of [pair.indoor, pair.outdoor]) {
            const n = serialNorm(v);
            if (seenSerials.has(n)) throw conflict(`Serial ${v} appears twice in this GRN.`);
            seenSerials.add(n);
          }
        }
        serialPairsByIndex[i] = pairs;
        if (gi.serialNumber) {
          const n = serialNorm(gi.serialNumber);
          if (seenSerials.has(n) && pairs.length === 0) throw conflict(`Serial ${gi.serialNumber} appears twice in this GRN.`);
          seenSerials.add(n);
        }
      }
      if (seenSerials.size > 0) {
        const norms = [...seenSerials];
        const dupUnit = await prisma.posUnitSerial.findFirst({
          where: { OR: [{ indoorNorm: { in: norms } }, { outdoorNorm: { in: norms } }] },
          select: { indoorSerial: true, outdoorSerial: true },
        });
        if (dupUnit) throw conflict(`Serial already registered: ${dupUnit.indoorSerial} / ${dupUnit.outdoorSerial}.`);
        const priorGrnSerials = await prisma.goodsReceiptItem.findMany({
          where: { serialNumber: { not: null } },
          select: { serialNumber: true },
        });
        const dupGrn = priorGrnSerials.find((r) => r.serialNumber && seenSerials.has(serialNorm(r.serialNumber)));
        // A serialNumber repeated from an earlier GRN line is a duplicate
        // receipt of the same physical unit.
        const thisGrnSerialNumbers = new Set(
          grnItemsData.map((g) => (g.serialNumber ? serialNorm(g.serialNumber) : "")).filter(Boolean)
        );
        if (dupGrn && thisGrnSerialNumbers.has(serialNorm(dupGrn.serialNumber))) {
          throw conflict(`Serial ${dupGrn.serialNumber} was already received on an earlier GRN.`);
        }
      }
    }
    await assertProductsExist(prisma, grnItemsData.map((g) => g.productId));
    // Service PO (#9): a GRN against it is a service-acceptance record
    // only — no stock movement and no inventory GL. Bills then match
    // against accepted quantity exactly like goods.
    const isServicePo = po.poType === "service";
    // Resolve GL accounts before the write transaction (read-only)
    const roundedValue = isServicePo ? 0 : Math.round(totalAcceptedValue * 100) / 100;
    // Inventory debit is split by stock account: direct-sale goods (forDirectSale) -> 1210, others -> 1200.
    const grnProducts = await prisma.product.findMany({
      where: { id: { in: grnItemsData.map((g) => g.productId).filter((x): x is string => !!x) } },
      select: { id: true, forDirectSale: true },
    });
    const grnProductById = new Map(grnProducts.map((p) => [p.id, p]));
    const debitByAccount = new Map<string, number>();
    for (let i = 0; i < grnItemsData.length; i++) {
      if (isServicePo) break;
      const gi = grnItemsData[i];
      const val = gi.quantityAccepted * (unitCostByIndex[i] || 0);
      if (!(val > 0)) continue;
      const acc = await InventoryService.stockAccountFor(prisma, gi.productId ? grnProductById.get(gi.productId) : null, "grn_receipt_asset");
      debitByAccount.set(acc.id, Math.round(((debitByAccount.get(acc.id) || 0) + val) * 100) / 100);
    }
    const debitTotal = Math.round(Array.from(debitByAccount.values()).reduce((a, b) => a + b, 0) * 100) / 100;
    const inventoryAccount = debitTotal > 0 ? true : null;
    const grirAccount = debitTotal > 0 ? await AccountMappingService.resolveAccount({ transactionType: "grn_receipt_clearing" }) : null;

    // GRN + PO lines + PO status + stock movements + GL: all-or-nothing
    const createdGrn = await prisma.$transaction(
      async (tx) => {
        // Serialise receipts against this PO: concurrent GRNs can no longer
        // both pass the remaining-quantity check (over-receive).
        await advisoryLock(tx, `proc-grn-po:${po.id}`);
        // Re-check PO status inside the transaction (concurrent GRN / cancel)
        const livePo = await tx.purchaseOrder.findUnique({
          where: { id: po.id },
          include: { items: true },
        });
        if (!livePo || !ProcurementService.GRN_RECEIVABLE_PO_STATUSES.includes(livePo.status)) {
          throw conflict(`PO ${po.poNumber} is no longer receivable (status '${livePo?.status}').`);
        }
        for (const gi of grnItemsData) {
          if (!gi.poItemId) continue;
          const li = livePo.items.find((x) => x.id === gi.poItemId);
          if (!li) continue;
          const remaining = Math.max(0, (Number(li.quantity) || 0) - (Number(li.quantityReceived) || 0));
          if (gi.quantityReceived > remaining + 1e-9) {
            throw conflict(
              `Cannot over-receive for PO line "${li.description || li.itemCode || li.id}": received ${gi.quantityReceived} but only ${remaining} remaining`
            );
          }
        }

        const grnNumber = await generateGrnNumber(tx);

        const grn = await tx.goodsReceipt.create({
          data: {
            grnNumber,
            poId: po.id,
            receivedBy: data.receivedBy.trim(),
            receivedDate,
            warehouseLocation: data.warehouseLocation || "Central Warehouse",
            deliveryChallan: data.deliveryChallan || null,
            qualityStatus: data.qualityStatus || "Accepted",
            status: "received",
            notes: data.notes || null,
            items: { create: grnItemsData },
          },
        });

        // Serialized units land in the register in the same transaction.
        if (serialPairsByIndex.some((pairs) => pairs.length > 0)) {
          await advisoryLock(tx, "pos_serial_register");
          const grnItemRows = await tx.goodsReceiptItem.findMany({ where: { grnId: grn.id } });
          for (let sIdx = 0; sIdx < serialPairsByIndex.length; sIdx++) {
            const pairs = serialPairsByIndex[sIdx];
            if (!pairs.length) continue;
            const gi = grnItemsData[sIdx];
            const grnItemRow = grnItemRows.find((r) => r.poItemId === gi.poItemId);
            for (const pair of pairs) {
              await tx.posUnitSerial.create({
                data: {
                  productId: gi.productId!,
                  indoorSerial: pair.indoor,
                  outdoorSerial: pair.outdoor,
                  indoorNorm: pair.indoor.trim().toUpperCase(),
                  outdoorNorm: pair.outdoor.trim().toUpperCase(),
                  status: "available",
                  location: data.warehouseLocation || "Central Warehouse",
                  grnId: grn.id,
                  grnItemId: grnItemRow?.id || null,
                  costPrice: unitCostByIndex[sIdx] || 0,
                },
              });
            }
          }
        }

        for (let gIdx = 0; gIdx < grnItemsData.length; gIdx++) {
          const gi = grnItemsData[gIdx];
          if (gi.poItemId && gi.quantityAccepted > 0) {
            const updated: number = await tx.$executeRawUnsafe(
              `UPDATE "PurchaseOrderItem" SET "quantityReceived" = "quantityReceived" + $1 WHERE "id" = $2 AND "quantityReceived" + $1 <= "quantity" + 0.000000001`,
              gi.quantityAccepted, gi.poItemId
            );
            if (updated === 0) throw conflict(`Cannot over-receive PO line '${gi.description}': it was already received by a concurrent GRN. Refresh and retry.`);
          }
          if (!isServicePo && gi.productId && gi.quantityAccepted > 0) {
            // Moving-average cost: new cost = (old qty x old cost + received qty x PO cost) / new qty.
            await tx.$queryRawUnsafe(`SELECT "id" FROM "Product" WHERE "id" = $1 FOR UPDATE`, gi.productId);
            const liveProduct = await tx.product.findUnique({ where: { id: gi.productId } });
            const lineCost = unitCostByIndex[gIdx] || 0;
            await tx.product.update({
              where: { id: gi.productId },
              data: {
                stockQuantity: { increment: gi.quantityAccepted },
                ...(lineCost > 0 && liveProduct
                  ? { costPrice: InventoryService.movingAverageCost(liveProduct.stockQuantity, liveProduct.costPrice, gi.quantityAccepted, lineCost) }
                  : {}),
              },
            });
            await tx.stockLedger.create({
              data: {
                productId: gi.productId,
                qty: gi.quantityAccepted,
                direction: "in",
                refType: "grn",
                refId: grnNumber,
                notes: `Inward GRN ${grnNumber} under PO ${po.poNumber} (${gi.qualityStatus})`,
              },
            });
          }
        }

        // Double-entry: Dr Inventory Asset / Cr GR-IR clearing (AccountMappingService roles)
        if (roundedValue > 0 && inventoryAccount && grirAccount) {
          const journal = await AccountsPostingService.post({
            memo: `Goods Receipt ${grnNumber} for PO ${po.poNumber} (${po.supplierName}) [Accepted Val: PKR ${debitTotal.toLocaleString()}]`,
            refType: "grn_receipt",
            refId: grn.id,
            postedBy: data.receivedBy,
            lines: [
              ...Array.from(debitByAccount.entries()).map(([accountId, v]) => ({ accountId, debit: v, credit: 0 })),
              { accountId: grirAccount.id, debit: 0, credit: debitTotal },
            ],
            tx,
          });
          await tx.goodsReceipt.update({
            where: { id: grn.id },
            data: { accountingJournalId: journal.id },
          });
        }

        const updatedItems = await tx.purchaseOrderItem.findMany({ where: { poId: po.id } });
        const isFullyReceived = updatedItems.every((it) => it.quantityReceived >= it.quantity - 1e-9);
        const anyReceived = updatedItems.some((it) => it.quantityReceived > 0);
        // A fully rejected / on-hold receipt (0 accepted) must not flip the
        // PO to partially_received.
        if (isFullyReceived || anyReceived) {
          await tx.purchaseOrder.update({
            where: { id: po.id },
            data: { status: isFullyReceived ? "fully_received" : "partially_received" },
          });
        }

        return tx.goodsReceipt.findUniqueOrThrow({
          where: { id: grn.id },
          include: { items: true, po: { include: { vendor: true } } },
        });
      },
      { maxWait: 10000, timeout: 30000 }
    );
    await logProcurementActivity({
      entityType: "GoodsReceipt",
      entityId: createdGrn.id,
      entityNumber: createdGrn.grnNumber,
      action: `Goods receipt ${createdGrn.grnNumber} recorded against purchase order ${po.poNumber} by ${data.receivedBy}`,
      actorName: data.receivedBy, actorRole: data.actorRole, actorId: data.actorId,
    });
    await logProcurementActivity({
      entityType: "PurchaseOrder",
      entityId: po.id,
      entityNumber: po.poNumber,
      action: `Goods received under purchase order ${po.poNumber} (GRN ${createdGrn.grnNumber}) by ${data.receivedBy}`,
      actorName: data.receivedBy, actorRole: data.actorRole, actorId: data.actorId,
    });
    return createdGrn;
  }

  static processGrn = this.createGoodsReceipt;

  /**
   * Register serial pairs against an already-received GRN line — the
   * non-POS path (Pass4-10 D4). Stock/GL already moved at GRN; this
   * only creates the unit register rows, capped at accepted qty.
   */
  static async registerGrnSerials(data: {
    grnItemId?: string;
    grnId?: string;
    productId?: string;
    pairs?: Array<{ indoorSerial?: string; outdoorSerial?: string; indoor?: string; outdoor?: string }>;
    location?: string;
    actor?: ProcActor;
  }) {
    const pairs = (Array.isArray(data.pairs) ? data.pairs : []).map((p) => ({
      indoor: String(p?.indoorSerial || p?.indoor || "").trim(),
      outdoor: String(p?.outdoorSerial || p?.outdoor || "").trim(),
    }));
    if (!pairs.length) throw badRequest("Enter at least one indoor + outdoor serial pair.");
    const norm = (v: string) => v.trim().toUpperCase();
    const seen = new Set<string>();
    for (const pair of pairs) {
      if (!pair.indoor || !pair.outdoor) throw badRequest("Every serialized unit needs BOTH indoor and outdoor serials.");
      if (norm(pair.indoor) === norm(pair.outdoor)) throw badRequest("Indoor and outdoor serials of a unit cannot be identical.");
      for (const v of [pair.indoor, pair.outdoor]) {
        if (seen.has(norm(v))) throw conflict(`Serial ${v} appears twice in this batch.`);
        seen.add(norm(v));
      }
    }
    const grnItem = data.grnItemId
      ? await prisma.goodsReceiptItem.findUnique({
          where: { id: String(data.grnItemId) },
          include: { grn: true, poItem: true },
        })
      : data.grnId && data.productId
        ? await prisma.goodsReceiptItem.findFirst({
            where: { grnId: String(data.grnId), productId: String(data.productId) },
            include: { grn: true, poItem: true },
          })
        : null;
    if (!grnItem) throw notFound("GRN line not found. Select the GRN line these units arrived on.");
    if (!grnItem.productId) throw badRequest("This GRN line has no linked product; serials cannot be registered against it.");
    const product = await prisma.product.findUnique({ where: { id: grnItem.productId } });
    if (!product) throw notFound("Product not found.");
    const created = await prisma.$transaction(async (tx) => {
      await advisoryLock(tx, "pos_serial_register");
      const norms = [...seen];
      const dup = await tx.posUnitSerial.findFirst({
        where: { OR: [{ indoorNorm: { in: norms } }, { outdoorNorm: { in: norms } }] },
        select: { indoorSerial: true, outdoorSerial: true },
      });
      if (dup) throw conflict(`Serial already registered: ${dup.indoorSerial} / ${dup.outdoorSerial}.`);
      const already = await tx.posUnitSerial.count({ where: { grnItemId: grnItem.id } });
      const accepted = Number(grnItem.quantityAccepted || 0);
      if (already + pairs.length > accepted + 1e-9) {
        throw conflict(
          `GRN line accepted ${accepted} unit(s), ${already} serial(s) already registered — cannot register ${pairs.length} more against it.`
        );
      }
      const unitCost = round2((grnItem.poItem?.unitCost || 0) * (1 - (Number(grnItem.poItem?.discountPercent) || 0) / 100));
      const rows = [];
      for (const pair of pairs) {
        rows.push(
          await tx.posUnitSerial.create({
            data: {
              productId: product.id,
              indoorSerial: pair.indoor,
              outdoorSerial: pair.outdoor,
              indoorNorm: norm(pair.indoor),
              outdoorNorm: norm(pair.outdoor),
              status: "available",
              location: data.location || grnItem.grn?.warehouseLocation || "Central Warehouse",
              grnId: grnItem.grnId,
              grnItemId: grnItem.id,
              costPrice: unitCost,
            },
          })
        );
      }
      if (!product.isSerialized) {
        await tx.product.update({ where: { id: product.id }, data: { isSerialized: true } });
      }
      return rows;
    });
    await logProcurementActivity({
      entityType: "GoodsReceipt",
      entityId: grnItem.grnId,
      entityNumber: grnItem.grn?.grnNumber || grnItem.grnId,
      action: `Registered ${created.length} serial unit(s) for ${product.name} against GRN ${grnItem.grn?.grnNumber || grnItem.grnId} by ${data.actor?.name || "warehouse"}`,
      actorName: data.actor?.name || "warehouse", actorRole: data.actor?.role || "", actorId: data.actor?.id || "",
    });
    return { success: true, serials: created.map(({ costPrice, ...rest }: any) => rest) };
  }

  // ==========================================
  // 6. INVOICE VERIFICATION (3-WAY MATCHING)
  // ==========================================

  static async getSupplierInvoices() {
    return await prisma.supplierInvoice.findMany({
      include: {
        vendor: true,
        po: { include: { items: true } },
        grn: { include: { items: true } },
        items: {
          include: { product: true, poItem: true, grnItem: true },
        },
        payments: true,
      },
      orderBy: { createdAt: "desc" },
    });
  }


  static async createSupplierInvoice(data: CreateSupplierInvoiceInput) {
    const invoiceNumber = String(data.invoiceNumber || "").trim();
    if (!invoiceNumber) throw badRequest("Supplier invoice number is required.");
    if (!Array.isArray(data.items) || data.items.length === 0) throw badRequest("At least one bill line item is required ('items').");
    if (data.items.length > 200) throw badRequest("A supplier bill cannot have more than 200 line items.");
    const invoiceDate = validDate(data.invoiceDate, "Invoice date") || new Date();
    const dueDate = validDate(data.dueDate, "Due date");
    if (data.taxAmount !== undefined && data.taxAmount !== null) money(data.taxAmount, "Tax amount");
    for (const [idx, item] of data.items.entries()) {
      qty(item.billedQuantity, `Line ${idx + 1} billed quantity`);
      money(item.billedUnitPrice, `Line ${idx + 1} billed unit price`);
      if (item.discountPercent !== undefined) percent(item.discountPercent, `Line ${idx + 1} discount percent`);
    }
    await assertProductsExist(prisma, data.items.map((i) => i.productId));
    // The creator can never pre-approve their own variance.
    const creatorNotes = String(data.matchNotes || "").replace(/\[\s*variance approved\s*\]/gi, "").trim();

    const created = await prisma.$transaction(async (tx) => {
      // Resolve PO / GRNs under locks so concurrent bills cannot both match
      // against the same received quantity.
      let po: any = null;
      if (data.poId) {
        await advisoryLock(tx, `proc-invoice-po:${data.poId}`);
        po = await tx.purchaseOrder.findUnique({ where: { id: data.poId }, include: { items: true, vendor: true } });
        if (!po) throw notFound("Purchase order not found for this bill.");
        const BILLABLE_PO_STATUSES = ["approved", "sent", "sent_to_vendor", "partially_received", "fully_received"];
        if (!BILLABLE_PO_STATUSES.includes(po.status)) {
          throw badRequest(`Bill cannot be recorded against Purchase Order ${po.poNumber}: the PO must be approved before bills can be raised against it (current status: '${po.status}').`);
        }
      }
      const allGrnIds = Array.from(new Set([...(data.grnId ? [data.grnId] : []), ...(data.grnIds || [])])).filter(Boolean);
      let grnList: any[] = [];
      if (allGrnIds.length) {
        grnList = await tx.goodsReceipt.findMany({ where: { id: { in: allGrnIds } }, include: { items: true } });
        if (grnList.length !== allGrnIds.length) throw notFound("Goods receipt not found for this bill.");
        for (const g of grnList) {
          if (po && g.poId !== po.id) throw badRequest(`Goods receipt ${g.grnNumber} does not belong to purchase order ${po.poNumber}.`);
        }
        if (!po) {
          const poIds = Array.from(new Set(grnList.map((g) => g.poId)));
          if (poIds.length !== 1) throw badRequest("All goods receipts on one bill must belong to the same purchase order.");
          await advisoryLock(tx, `proc-invoice-po:${poIds[0]}`);
          po = await tx.purchaseOrder.findUnique({ where: { id: poIds[0] }, include: { items: true, vendor: true } });
          if (!po) throw notFound("Purchase order not found for this bill.");
        }
      }
      const vendorIdForBill = data.vendorId || po?.vendorId;
      if (!vendorIdForBill) throw badRequest("Choose the supplier for this bill (or link it to a purchase order).");
      const vendor = await tx.vendor.findUnique({ where: { id: vendorIdForBill } });
      if (!vendor) throw notFound("Vendor not found for this bill.");
      // Blocked/blacklisted vendor (procurement #11): PO/RFQ paths already
      // refused; a direct bill still went through.
      assertVendorActive(vendor);
      if (po?.vendorId && vendorIdForBill !== po.vendorId) {
        throw badRequest(`Bill vendor '${vendor.name}' does not match the purchase order vendor '${po.vendor?.name || po.supplierName}'. A bill can only be raised by the PO supplier.`);
      }
      const isDirectBill = !po;
      // Already-invoiced quantities (authoritative: prior bill lines).
      const poItemIds = po ? po.items.map((i: any) => i.id) : [];
      const priorByPoItem = new Map<string, number>();
      const priorByGrnItem = new Map<string, number>();
      if (poItemIds.length) {
        const sums = await tx.supplierInvoiceItem.groupBy({
          by: ["poItemId"],
          // Cancelled bills release their quantity (procurement #8) so a
          // corrected re-bill can match instead of discrepating forever.
          where: { poItemId: { in: poItemIds }, invoice: { matchStatus: { not: "cancelled" } } },
          _sum: { billedQuantity: true },
        });
        for (const r of sums) if (r.poItemId) priorByPoItem.set(r.poItemId, r._sum.billedQuantity || 0);
      }
      const allGrnItems = grnList.flatMap((g) => g.items);
      if (allGrnItems.length) {
        const sums = await tx.supplierInvoiceItem.groupBy({
          by: ["grnItemId"],
          where: { grnItemId: { in: allGrnItems.map((g: any) => g.id) }, invoice: { matchStatus: { not: "cancelled" } } },
          _sum: { billedQuantity: true },
        });
        for (const r of sums) if (r.grnItemId) priorByGrnItem.set(r.grnItemId, r._sum.billedQuantity || 0);
      }
      // Tax / discount totals (validates discount bounds).
      let billTaxAmount = data.taxAmount;
      // Tax derived by the server (from PO taxPercent or Settings
      // auto-calculation) is expected by definition — only caller-
      // supplied tax is variance-checked below.
      let taxServerDerived = false;
      if ((billTaxAmount === undefined || billTaxAmount === null) && po) {
        taxServerDerived = true;
        let poTax = 0;
        for (const it of data.items) {
          const poItem = po.items.find((p: any) => p.id === it.poItemId);
          const pct = Number(poItem?.taxPercent) || 0;
          if (!pct) continue;
          const net = (Number(it.billedQuantity) || 0) * (Number(it.billedUnitPrice) || 0) * (1 - (Number(it.discountPercent) || 0) / 100);
          poTax += (net * pct) / 100;
        }
        billTaxAmount = round2(poTax);
      }
      const { rates: taxRates, policy: taxPolicy } = await TaxSettingsService.load();
      if (taxPolicy.procurement.autoCalculate && taxPolicy.procurement.rateCode) {
        const rate = findRate(taxRates, taxPolicy.procurement.rateCode, invoiceDate);
        if (rate) {
          const pre = computeSupplierBillTotals({ items: data.items, discountType: data.discountType, discountValue: data.discountValue, taxAmount: 0 });
          const base = taxPolicy.procurement.applyAfterDiscount ? pre.subtotal : pre.grossAmount;
          billTaxAmount = roundTax((base * rate.rate) / 100, taxPolicy.rounding);
          taxServerDerived = true;
        }
      }
      const totals = computeSupplierBillTotals({
        items: data.items, discountType: data.discountType,
        discountValue: data.discountValue, taxAmount: billTaxAmount,
      });
      if (!(totals.totalAmount > 0)) throw badRequest("Bill total must be greater than zero.");
      const billDiscountFactor = totals.netLines > 0 ? 1 - totals.billDiscount / totals.netLines : 1;
      let totalQuantityVariance = 0;
      let totalPriceVariance = 0;
      let hasDiscrepancy = isDirectBill; // no PO/GRN = no 3-way match possible
      const invoiceItemsData: any[] = [];
      const poInvoicedIncrements: Array<{ id: string; qty: number }> = [];
      const cumulativeByPoItem = new Map<string, number>();
      const cumulativeByGrnItem = new Map<string, number>();
      for (const [idx, item] of data.items.entries()) {
        const billedQty = Number(item.billedQuantity);
        const billedPrice = Number(item.billedUnitPrice);
        const lineCalc = totals.lines[idx];
        let poItem: any = null;
        let grnItem: any = null;
        if (po) {
          if (!item.poItemId) throw badRequest(`Line ${idx + 1} must be linked to a purchase order line for 3-way matching.`);
          poItem = po.items.find((p: any) => p.id === item.poItemId);
          if (!poItem) throw badRequest(`Line ${idx + 1} does not belong to purchase order ${po.poNumber}.`);
        } else if (item.poItemId) {
          throw badRequest(`Line ${idx + 1} references a purchase order line but the bill has no purchase order.`);
        }
        if (item.grnItemId) {
          grnItem = allGrnItems.find((g: any) => g.id === item.grnItemId);
          if (!grnItem) throw badRequest(`Line ${idx + 1} goods receipt line does not belong to the selected goods receipt(s).`);
          if (poItem && grnItem.poItemId && grnItem.poItemId !== poItem.id) {
            throw badRequest(`Line ${idx + 1} goods receipt line does not match its purchase order line.`);
          }
        }
        if (item.productId && poItem?.productId && item.productId !== poItem.productId) {
          throw badRequest(`Line ${idx + 1} product does not match the purchase order line product.`);
        }
        // Expected price is the PO NET price (procurement #3): billing
        // gross against a discounted PO used to "match" at 10x the
        // approved net. Bill-side discounts still count in netLineCost.
        const expectedPoPrice = poItem
          ? round2(poItem.unitCost * (1 - (Number(poItem.discountPercent) || 0) / 100))
          : billedPrice;
        // Match against what remains UNBILLED: received/accepted minus
        // already-invoiced minus earlier lines of this same bill.
        // Service POs match against service-acceptance (GRN) quantity
        // too (#9) — ordered quantity alone no longer matches a bill
        // with no receipt/acceptance; it discrepates for variance
        // approval by an independent approver.
        let expectedGrnQty = billedQty;
        if (poItem) {
          const alreadyPo = (priorByPoItem.get(poItem.id) || 0) + (cumulativeByPoItem.get(poItem.id) || 0);
          const basis = Number(poItem.quantityReceived) || 0;
          expectedGrnQty = Math.max(0, basis - alreadyPo);
          if (grnItem) {
            const alreadyGrn = (priorByGrnItem.get(grnItem.id) || 0) + (cumulativeByGrnItem.get(grnItem.id) || 0);
            expectedGrnQty = Math.min(expectedGrnQty, Math.max(0, (Number(grnItem.quantityAccepted) || 0) - alreadyGrn));
          }
        }
        const qtyVar = round2(billedQty - expectedGrnQty);
        const netLineCost = lineCalc.net * billDiscountFactor;
        const priceVar = poItem ? round2(netLineCost - expectedPoPrice * billedQty) : 0;
        totalQuantityVariance = round2(totalQuantityVariance + qtyVar);
        totalPriceVariance = round2(totalPriceVariance + priceVar);
        if (qtyVar > 0.001 || priceVar > 0.01) hasDiscrepancy = true;
        const description = String(item.description || poItem?.description || "").trim();
        if (!description) throw badRequest(`Line ${idx + 1}: description is required.`);
        invoiceItemsData.push({
          poItemId: item.poItemId || null,
          grnItemId: item.grnItemId || null,
          productId: item.productId || poItem?.productId || null,
          description, billedQuantity: billedQty, billedUnitPrice: billedPrice,
          poUnitPrice: expectedPoPrice, grnQuantity: expectedGrnQty,
          lineTotal: lineCalc.net, variance: priceVar,
          discountPercent: lineCalc.discountPercent, discountAmount: lineCalc.discountAmount,
        });
        if (poItem) {
          cumulativeByPoItem.set(poItem.id, (cumulativeByPoItem.get(poItem.id) || 0) + billedQty);
          poInvoicedIncrements.push({ id: poItem.id, qty: billedQty });
        }
        if (grnItem) cumulativeByGrnItem.set(grnItem.id, (cumulativeByGrnItem.get(grnItem.id) || 0) + billedQty);
      }
      const nonPoBillDiscount = data.items.reduce((sum, item, idx) => {
        return item.poItemId ? sum : sum + totals.lines[idx].net * (1 - billDiscountFactor);
      }, 0);
      totalPriceVariance = round2(totalPriceVariance - nonPoBillDiscount);
      // Tax match (procurement #2, High): bill tax was taken as-is, so
      // PKR 100,000 tax on a PKR 10 bill "matched". Expected tax is the
      // PO lines' taxPercent on the billed net (after line+bill
      // discounts); excess beyond rounding tolerance is a discrepancy.
      // Settings auto-calculated tax is by definition expected.
      let taxVariance = 0;
      if (po && !taxServerDerived) {
        let expectedTax = 0;
        data.items.forEach((item, idx) => {
          const poItem = po.items.find((pp: any) => pp.id === item.poItemId);
          const pct = Number(poItem?.taxPercent) || 0;
          expectedTax += (totals.lines[idx].net * billDiscountFactor * pct) / 100;
        });
        expectedTax = round2(expectedTax);
        taxVariance = round2(totals.taxAmount - expectedTax);
        const taxTolerance = Math.max(0.01, Math.abs(expectedTax) * 0.005);
        if (taxVariance > taxTolerance) hasDiscrepancy = true;
      }
      const matchStatus = hasDiscrepancy ? "discrepancy" : "matched";
      const grnNotesPrefix = allGrnIds.length > 1
        ? `[Consolidated Bill for ${allGrnIds.length} GRNs: ${grnList.map((g) => g.grnNumber).join(", ")}]`
        : "";
      const directPrefix = isDirectBill ? "[Direct Bill - No PO: 3-way match not possible, variance approval required]" : "";
      const taxPrefix = taxVariance > 0.01 ? `[Tax variance PKR ${taxVariance.toLocaleString()} above PO tax]` : "";
      const finalMatchNotes = [
        directPrefix, grnNotesPrefix, taxPrefix,
        creatorNotes || (hasDiscrepancy ? "Discrepancy detected during 3-Way Match calculation." : "3-Way Match Passed successfully."),
      ].filter(Boolean).join(" ");
      await advisoryLock(tx, `proc-bill:${vendorIdForBill}:${invoiceNumber.toLowerCase()}`);
      const duplicateBill = await tx.supplierInvoice.findFirst({
        where: {
          vendorId: vendorIdForBill,
          invoiceNumber: { equals: invoiceNumber, mode: "insensitive" },
          // A cancelled bill frees its invoice number for the corrected
          // re-bill (procurement #8).
          matchStatus: { not: "cancelled" },
        },
        select: { id: true, referenceNumber: true },
      });
      if (duplicateBill) {
        throw conflict(`A bill with invoice number '${invoiceNumber}' from this supplier is already recorded (${duplicateBill.referenceNumber}). Refusing to record it twice.`);
      }
      for (const inc of poInvoicedIncrements) {
        await tx.purchaseOrderItem.update({ where: { id: inc.id }, data: { quantityInvoiced: { increment: inc.qty } } });
      }
      const referenceNumber = await generateSupplierInvoiceNumber(tx);
      return tx.supplierInvoice.create({
        data: {
          invoiceNumber, referenceNumber,
          vendorId: vendorIdForBill,
          poId: po?.id || null,
          grnId: grnList[0]?.id || null,
          invoiceDate, dueDate,
          subtotal: totals.subtotal, taxAmount: totals.taxAmount, totalAmount: totals.totalAmount,
          grossAmount: totals.grossAmount, lineDiscountTotal: totals.lineDiscountTotal,
          discountType: totals.discountType, discountValue: totals.discountValue,
          discountAmount: totals.billDiscount,
          matchStatus, priceVariance: totalPriceVariance,
          quantityVariance: totalQuantityVariance, matchNotes: finalMatchNotes,
          createdBy: data.actor?.name || null,
          createdById: data.actor?.id || null,
          items: { create: invoiceItemsData },
        },
        include: { items: true, vendor: true, po: true, grn: true },
      });
    }, { maxWait: 10000, timeout: 30000 });
    await logProcurementActivity({
      entityType: "SupplierInvoice", entityId: created.id, entityNumber: created.invoiceNumber,
      action: `Supplier bill ${created.invoiceNumber} (${created.referenceNumber}) recorded by ${data.actor?.name || "procurement"} — match status ${created.matchStatus}`,
      actorName: data.actor?.name || "procurement", actorRole: data.actor?.role, actorId: data.actor?.id,
    });
    return created;
  }

  /**
   * Re-run the 3-way match on an unapproved bill (button sweep P-3:
   * procurement.invoice.match had no action — match was only computed
   * at creation, so a bill that discrepated because the GRN had not
   * landed yet could never be re-matched). Recomputes quantity/price
   * variance against CURRENT PO received quantities and other bills,
   * excluding this bill itself. Approved/paid/cancelled bills are
   * locked. Tax variance is not recomputed (creation-time check).
   */
  static async rerunThreeWayMatch(invoiceId: string, actor: { name?: string; role?: string; id?: string } = {}) {
    const invoice = await prisma.supplierInvoice.findUnique({
      where: { id: invoiceId },
      include: { items: true, po: { include: { items: true } } },
    });
    if (!invoice) throw notFound("Supplier invoice not found.");
    if (!["pending_match", "matched", "discrepancy"].includes(invoice.matchStatus)) {
      throw badRequest(`Bill in '${invoice.matchStatus}' status cannot be re-matched. Only unapproved bills can.`);
    }
    const isDirectBill = !invoice.poId || !invoice.po;
    let totalQuantityVariance = 0;
    let totalPriceVariance = 0;
    let hasDiscrepancy = isDirectBill;
    // subtotal = sum(net lines) - discountAmount, so the factor that
    // maps a net line total to its after-bill-discount cost is:
    const billDiscountFactor =
      invoice.discountAmount > 0 && invoice.subtotal + invoice.discountAmount > 0
        ? Math.max(0, invoice.subtotal / (invoice.subtotal + invoice.discountAmount))
        : 1;
    const cumulativeByPoItem = new Map<string, number>();
    for (const item of invoice.items) {
      const billedQty = Number(item.billedQuantity) || 0;
      const poItem = invoice.po?.items.find((pi: any) => pi.id === item.poItemId) || null;
      let expectedQty = billedQty;
      if (poItem) {
        const others = await prisma.supplierInvoiceItem.aggregate({
          where: {
            poItemId: poItem.id,
            invoiceId: { not: invoice.id },
            invoice: { matchStatus: { not: "cancelled" } },
          },
          _sum: { billedQuantity: true },
        });
        const alreadyBilled = (others._sum.billedQuantity || 0) + (cumulativeByPoItem.get(poItem.id) || 0);
        expectedQty = Math.max(0, (Number(poItem.quantityReceived) || 0) - alreadyBilled);
        cumulativeByPoItem.set(poItem.id, (cumulativeByPoItem.get(poItem.id) || 0) + billedQty);
      }
      const qtyVar = round2(billedQty - expectedQty);
      const expectedPoPrice = poItem
        ? round2(poItem.unitCost * (1 - (Number(poItem.discountPercent) || 0) / 100))
        : Number(item.billedUnitPrice) || 0;
      const priceVar = poItem
        ? round2((Number(item.lineTotal) || 0) * billDiscountFactor - expectedPoPrice * billedQty)
        : 0;
      totalQuantityVariance = round2(totalQuantityVariance + qtyVar);
      totalPriceVariance = round2(totalPriceVariance + priceVar);
      if (qtyVar > 0.001 || priceVar > 0.01) hasDiscrepancy = true;
      await prisma.supplierInvoiceItem.update({
        where: { id: item.id },
        data: { grnQuantity: expectedQty, poUnitPrice: expectedPoPrice, variance: priceVar },
      });
    }
    const matchStatus = hasDiscrepancy ? "discrepancy" : "matched";
    const updated = await prisma.supplierInvoice.update({
      where: { id: invoice.id },
      data: {
        matchStatus,
        quantityVariance: totalQuantityVariance,
        priceVariance: totalPriceVariance,
        matchNotes: `${invoice.matchNotes || ""} [3-way match re-run by ${actor.name || "procurement"}: ${matchStatus}]`.trim(),
      },
      include: { items: true, vendor: true, po: true, grn: true },
    });
    await logProcurementActivity({
      entityType: "SupplierInvoice", entityId: updated.id, entityNumber: updated.invoiceNumber,
      action: `3-way match re-run on bill ${updated.invoiceNumber} by ${actor.name || "procurement"} — ${matchStatus}`,
      actorName: actor.name || "procurement", actorRole: actor.role, actorId: actor.id,
    });
    return updated;
  }

    // Approve invoice for payment & post to General Ledger & Vendor Sub-Ledger
  static async approveSupplierInvoice(invoiceId: string, actorName = "Chief Financial Accountant", actorId?: string, actorRole?: string, varianceApproved = false) {
    const invoice = await prisma.supplierInvoice.findUnique({
      where: { id: invoiceId },
      include: {
        vendor: true,
        items: true,
        po: true,
      },
    });
    if (!invoice) throw notFound("Supplier invoice not found.");

    if (invoice.matchStatus === "approved_for_payment" || invoice.matchStatus === "paid") {
      return invoice; // Idempotent no-op to prevent duplicate GL and AP posting
    }
    if (invoice.matchStatus === "cancelled") {
      throw badRequest(`Bill ${invoice.invoiceNumber} was cancelled and cannot be approved. Record the corrected bill instead.`);
    }
    // Maker-checker (procurement #4, High): the accountant held invoice
    // create + approve + payment, so one person created a direct bill,
    // approved their own variance and paid it. The creator can never
    // approve their own bill (matched, discrepancy or direct).
    let creatorId = (invoice as any).createdById as string | null;
    let creatorName = (invoice as any).createdBy as string | null;
    if (!creatorId && !creatorName) {
      // Legacy bills predate createdBy: the creation activity log is the
      // creator record.
      const creationLog = await prisma.activityLog.findFirst({
        where: { target: `SupplierInvoice:${invoice.id}` },
        orderBy: { createdAt: "asc" },
        select: { actorId: true, actorName: true },
      });
      creatorId = creationLog?.actorId || null;
      creatorName = creationLog?.actorName || null;
    }
    const selfById = Boolean(creatorId && actorId && creatorId === actorId);
    const selfByName = Boolean(
      !creatorId && !actorId && creatorName && actorName &&
      creatorName.trim().toLowerCase() === actorName.trim().toLowerCase()
    );
    // Name fallback also when the bill has a creator name but no id and
    // the approver is the same named person under a session id.
    const selfByNameOnly = Boolean(
      !creatorId && creatorName && actorName &&
      creatorName.trim().toLowerCase() === actorName.trim().toLowerCase()
    );
    if (selfById || selfByName || selfByNameOnly) {
      throw new ProcurementError(
        `Segregation of Duties Violation: You cannot approve supplier bill ${invoice.invoiceNumber} because you recorded it. An independent approver must review and approve this bill.`,
        403
      );
    }

    // Variance approval is an explicit act by the APPROVER at approval time.
    // A "[Variance Approved]" string in creator-supplied notes proves nothing
    // and is stripped at bill creation.
    if (invoice.matchStatus === "discrepancy" && !varianceApproved) {
      throw badRequest(
        `Approval refused: invoice ${invoice.invoiceNumber} cannot be approved — it has an unresolved 3-Way Match discrepancy (Qty variance: ${invoice.quantityVariance}, Price variance: ${invoice.priceVariance}). Reconcile it, or explicitly approve the variance to proceed.`
      );
    }

    const now = new Date();

    // 1. Post to General Ledger:
    // Debit:  21102 GR/IR Clearing (received PO value cleared)
    // Debit/Credit: 51105 Purchase Price Variance (billed list price vs PO price)
    // Credit: 42102 Discount Received from Suppliers (line + bill discounts) - kept apart from variance
    // Debit:  11204 Input Tax (claimable) or 62107 Non-Claimable Sales Tax
    // Credit: 21101 Accounts Payable (what the vendor is owed, net of discounts)
    // priceVariance is net cost vs PO cost (discounts inside it), so the pure price variance is
    // priceVariance + discounts.
    const { policy: taxPolicyForBill } = await TaxSettingsService.load();
    // GL journal, vendor sub-ledger and invoice status are written in ONE transaction, and the
    // journal carries an idempotency key, so a double click / retry can never post the bill twice.
    try {
      const approved = await prisma.$transaction(
        async (tx) => {
          await advisoryLock(tx, `proc-invoice-approve:${invoiceId}`);
          const fresh = await tx.supplierInvoice.findUnique({ where: { id: invoiceId }, select: { matchStatus: true } });
          if (fresh && (fresh.matchStatus === "approved_for_payment" || fresh.matchStatus === "paid")) {
            return tx.supplierInvoice.findUniqueOrThrow({
              where: { id: invoiceId },
              include: { vendor: true, items: true, payments: true },
            });
          }
          const grirAccount = await AccountMappingService.resolveAccount({ transactionType: "vendor_bill_clearing", prismaClient: tx });
          const apAccount = await AccountMappingService.resolveAccount({ transactionType: "vendor_bill_payable", prismaClient: tx });
          const ppvAccount = await AccountMappingService.resolveAccount({ transactionType: "vendor_bill_ppv", prismaClient: tx });

          const totalPayable = invoice.totalAmount;
          const supplierDiscount =
            Math.round(((Number(invoice.discountAmount) || 0) + (Number(invoice.lineDiscountTotal) || 0)) * 100) / 100;
          // Without a mapped discount account the discount stays inside the variance (old behaviour).
          const discountAccount =
            supplierDiscount > 0.005
              ? await AccountMappingService.resolveAccountOptional({ transactionType: "vendor_bill_discount_received", prismaClient: tx })
              : null;
          const discountCredit = discountAccount ? supplierDiscount : 0;
          const netPriceVariance = invoice.priceVariance; // Positive means invoice > PO (after discounts)
          const priceVariance = Math.round((netPriceVariance + discountCredit) * 100) / 100; // list price vs PO
          // Sales tax on the bill: claimable input tax (Settings > Taxes) or, if not claimable, a cost.
          // GR/IR always clears at the tax-free value.
          const billTax = Math.round((Number(invoice.taxAmount) || 0) * 100) / 100;
          const inputTaxAccount =
            billTax > 0
              ? await AccountMappingService.resolveAccount({
                  transactionType: taxPolicyForBill.procurement.recordInputTax ? "input_tax_receivable" : "vendor_bill_tax_cost",
                  prismaClient: tx,
                })
              : null;
          const grirDebit = Math.round((totalPayable - billTax - netPriceVariance) * 100) / 100;

          const lines: any[] = [];
          // A negative GR/IR amount (extreme price/quantity variance) was
          // silently DROPPED here, leaving the journal unbalanced — the
          // posting engine then rejected every approval attempt, so such a
          // bill could never be approved at all. Emit it as a credit line
          // on the clearing account instead: the journal stays balanced.
          if (grirDebit > 0) {
            lines.push({ accountId: grirAccount.id, debit: grirDebit, credit: 0 });
          } else if (grirDebit < -0.01) {
            lines.push({ accountId: grirAccount.id, debit: 0, credit: Math.abs(grirDebit) });
          }
          if (billTax > 0) {
            lines.push({ accountId: inputTaxAccount!.id, debit: billTax, credit: 0 });
          }
          if (priceVariance > 0.01) {
            lines.push({ accountId: ppvAccount.id, debit: priceVariance, credit: 0 });
          } else if (priceVariance < -0.01) {
            lines.push({ accountId: ppvAccount.id, debit: 0, credit: Math.abs(priceVariance) });
          }
          if (discountAccount && discountCredit > 0) {
            lines.push({ accountId: discountAccount.id, debit: 0, credit: discountCredit });
          }
          lines.push({ accountId: apAccount.id, debit: 0, credit: totalPayable });

          const journal = await AccountsPostingService.post({
            memo: `3-Way Match Approved: Vendor Bill ${invoice.invoiceNumber} (${invoice.vendor.name}) for PO ${invoice.po?.poNumber || "Direct"}`,
            refType: "vendor_bill",
            refId: invoice.id,
            postedBy: actorName,
            lines,
            idempotencyKey: `vendor_bill:${invoice.id}`,
            tx,
          });

          // Vendor sub-ledger (AP credit)
          const latestVendorLedger = await tx.vendorLedgerEntry.findFirst({
            where: { vendorId: invoice.vendorId },
            orderBy: [{ postingDate: "desc" }, { createdAt: "desc" }],
          });
          const prevBalance = latestVendorLedger?.runningBalance || 0;
          await tx.vendorLedgerEntry.create({
            data: {
              vendorId: invoice.vendorId,
              postingDate: now,
              entryType: "bill",
              documentNumber: invoice.referenceNumber,
              journalEntryId: journal.id,
              debit: 0,
              credit: invoice.totalAmount,
              runningBalance: Math.round((prevBalance + invoice.totalAmount) * 100) / 100,
              dueDate: invoice.dueDate,
              notes: `3-Way Matched Bill ${invoice.invoiceNumber}`,
            },
          });

          return tx.supplierInvoice.update({
            where: { id: invoiceId },
            data: {
              matchStatus: "approved_for_payment",
              approvedBy: actorName,
              approvedAt: now,
              journalEntryId: journal.id,
              ...(invoice.matchStatus === "discrepancy"
                ? { matchNotes: `${invoice.matchNotes || ""} [Variance Approved by ${actorName} on ${formatPktDate(now)}]`.trim() }
                : {}),
            },
            include: { vendor: true, items: true, payments: true },
          });
        },
        { maxWait: 10000, timeout: 30000 }
      );
      await logProcurementActivity({
        entityType: "SupplierInvoice",
        entityId: invoice.id,
        entityNumber: invoice.invoiceNumber,
        action: `Supplier bill ${invoice.invoiceNumber} approved for payment (3-way match${invoice.matchStatus === "discrepancy" ? ", variance explicitly approved" : ""}) by ${actorName}`,
        actorName, actorRole, actorId,
      });
      return approved;
    } catch (err: any) {
      if (err instanceof ProcurementError) throw err;
      throw new ProcurementError(`Invoice approval aborted: ${err.message || err}. Nothing was posted.`, 400);
    }
  }

  /**
   * Cancel/void an erroneous bill before approval (procurement #8).
   * Releases its billed quantity and invoice number so the corrected
   * bill can be recorded and match cleanly, instead of every re-bill
   * discrepating forever. Approved/paid bills can never be cancelled
   * here — they have GL/AP postings and need a debit note / reversal.
   */
  static async cancelSupplierInvoice(
    invoiceId: string,
    actor: ProcActor = {},
    reason?: string
  ) {
    const result = await prisma.$transaction(async (tx) => {
      await advisoryLock(tx, `proc-invoice-approve:${invoiceId}`);
      const invoice = await tx.supplierInvoice.findUnique({
        where: { id: invoiceId },
        include: { items: true, payments: { select: { id: true } } },
      });
      if (!invoice) throw notFound("Supplier invoice not found.");
      if (!["pending_match", "matched", "discrepancy"].includes(invoice.matchStatus)) {
        throw badRequest(
          `Bill ${invoice.invoiceNumber} in '${invoice.matchStatus}' status cannot be cancelled. Only unapproved bills can be cancelled; approved bills need a debit note or journal reversal.`
        );
      }
      if (invoice.paidAmount > 0 || invoice.payments.length > 0) {
        throw badRequest(`Bill ${invoice.invoiceNumber} has payments recorded and cannot be cancelled.`);
      }
      if (invoice.poId) await advisoryLock(tx, `proc-invoice-po:${invoice.poId}`);
      const claimed = await tx.supplierInvoice.updateMany({
        where: { id: invoiceId, matchStatus: { in: ["pending_match", "matched", "discrepancy"] } },
        data: {
          matchStatus: "cancelled",
          matchNotes: `${invoice.matchNotes || ""} [Cancelled by ${actor.name || "procurement"} on ${formatPktDate(new Date())}${reason ? `: ${reason}` : ""}]`.trim(),
        },
      });
      if (claimed.count === 0) throw conflict(`Bill ${invoice.invoiceNumber} was already actioned by someone else. Refresh and retry.`);
      for (const item of invoice.items) {
        if (!item.poItemId) continue;
        await tx.$executeRawUnsafe(
          `UPDATE "PurchaseOrderItem" SET "quantityInvoiced" = GREATEST(0, "quantityInvoiced" - $1) WHERE "id" = $2`,
          item.billedQuantity, item.poItemId
        );
      }
      return tx.supplierInvoice.findUniqueOrThrow({
        where: { id: invoiceId },
        include: { vendor: true, items: true, payments: true },
      });
    }, { maxWait: 10000, timeout: 30000 });
    await logProcurementActivity({
      entityType: "SupplierInvoice",
      entityId: result.id,
      entityNumber: result.invoiceNumber,
      action: `Supplier bill ${result.invoiceNumber} (${result.referenceNumber}) cancelled by ${actor.name || "procurement"}${reason ? ` — ${reason}` : ""}; billed quantity and invoice number released`,
      actorName: actor.name || "procurement", actorRole: actor.role, actorId: actor.id,
    });
    return result;
  }

  static async processVendorBill(data: any, actorName = "Chief Financial Accountant") {
    const invoice = await this.createSupplierInvoice(data);
    return await this.approveSupplierInvoice(invoice.id, actorName, data?.actor?.id, data?.actor?.role, Boolean(data?.varianceApproved));
  }

  static recordSupplierInvoice = this.createSupplierInvoice;

  // ==========================================
  // 7. VENDOR PAYMENT & DISBURSEMENT
  // ==========================================

  static async recordSupplierPayment(data: RecordPaymentInput, actorName = "Finance & Accounts", actorId?: string, actorRole?: string) {
    // Payment method must be a configured active method (or a legacy code).
    const paymentMethod = String(data.paymentMethod || "bank_transfer").trim();
    const settings = await prisma.companySettings.findFirst({ select: { paymentMethods: true } }).catch(() => null);
    const configured = Array.isArray((settings as any)?.paymentMethods)
      ? ((settings as any).paymentMethods as any[]).filter((m) => m?.active).flatMap((m) => [m.code, m.kind]).filter(Boolean)
      : [];
    const allowedMethods = new Set(["bank_transfer", "cheque", "cash", "bank", "digital", "card", ...configured]);
    if (!allowedMethods.has(paymentMethod)) {
      throw badRequest(`Invalid payment method '${paymentMethod}'. Choose a configured payment method.`);
    }
    if (typeof data.amount !== "number" || !Number.isFinite(data.amount)) {
      throw badRequest("Payment amount must be a number.");
    }
    const amountPaid = Math.round(data.amount * 100) / 100;
    if (!Number.isFinite(amountPaid) || amountPaid <= 0) {
      throw badRequest("Payment amount must be greater than zero.");
    }
    // WHT not given by the caller: apply the vendor's own WHT rate (Vendor master, Sec 153) when
    // Settings > Taxes says WHT is deducted on supplier payments and the vendor is not exempt.
    if (data.whtAmount != null && (data.whtAmount as any) !== "" && typeof data.whtAmount !== "number") {
      throw badRequest("Withholding tax amount must be a number.");
    }
    let whtAmount = data.whtAmount == null || (data.whtAmount as any) === "" ? NaN : Math.round(Number(data.whtAmount) * 100) / 100;
    if (Number.isNaN(whtAmount)) {
      whtAmount = 0;
      const billForWht = await prisma.supplierInvoice.findUnique({
        where: { id: data.supplierInvoiceId },
        select: { subtotal: true, totalAmount: true, vendor: { select: { whtRate: true, whtExempt: true } } },
      });
      const rate = Number(billForWht?.vendor?.whtRate) || 0;
      if (rate > 0 && !billForWht?.vendor?.whtExempt && (await TaxSettingsService.load()).policy.wht.deductOnSupplierPayments) {
        // Same base as the payment screen: the bill value excluding sales tax, pro-rata for part payments.
        const exTaxShare =
          billForWht && billForWht.totalAmount > 0 && billForWht.subtotal > 0 ? billForWht.subtotal / billForWht.totalAmount : 1;
        whtAmount = Math.round(((amountPaid * exTaxShare * rate) / 100) * 100) / 100;
      }
    }
    if (!Number.isFinite(whtAmount) || whtAmount < 0) {
      throw badRequest("Withholding tax amount cannot be negative.");
    }
    if (whtAmount > amountPaid) {
      throw badRequest(`Withholding tax (PKR ${whtAmount}) cannot exceed total payment amount (PKR ${amountPaid}).`);
    }
    if (whtAmount > 0 && !(await TaxSettingsService.load()).policy.wht.deductOnSupplierPayments) {
      throw badRequest("WHT deduction on supplier payments is switched off in Settings > Taxes.");
    }
    const netDisbursed = Math.round((amountPaid - whtAmount) * 100) / 100;

    const apAccount = await AccountMappingService.resolveAccount({ transactionType: "vendor_payment_payable" });
    // A supplied bank account must exist and be a cash/bank ledger — never
    // silently disburse from the default account while storing a fake id.
    let bankAccount: any = null;
    if (data.bankAccountId) {
      const found = await prisma.account.findFirst({
        where: { OR: [{ code: String(data.bankAccountId) }, { id: String(data.bankAccountId) }], isActive: true },
      });
      if (!found) throw badRequest(`Bank account '${data.bankAccountId}' not found. Choose an existing cash or bank account.`);
      try {
        bankAccount = await AccountsPostingService.getCashBankAccountByCode(found.code);
      } catch {
        throw badRequest(`Account ${found.code} (${found.name}) is not a cash or bank account. Choose a Cash & Bank account.`);
      }
    } else {
      bankAccount = await AccountMappingService.resolveAccount({ transactionType: "vendor_payment_disbursing" });
    }
    const whtAccount = whtAmount > 0
      ? await AccountMappingService.resolveAccount({ transactionType: "vendor_payment_wht" })
      : null;
    const fallbackBankCode = bankAccount.code;

    const recordedPayment = await prisma.$transaction(async (tx) => {
      const invoice = await tx.supplierInvoice.findUnique({
        where: { id: data.supplierInvoiceId },
        include: { vendor: true },
      });
      if (!invoice) throw notFound("Supplier invoice not found.");
      // Only invoices explicitly approved for payment may be paid ("matched" still needs approval).
      if (invoice.matchStatus !== "approved_for_payment") {
        if (invoice.matchStatus === "discrepancy") {
          // Name the mismatch: the bill failed the 3-way match computed at
          // bill entry (billed vs GRN-received quantities / billed vs PO price).
          throw badRequest(
            `Payment rejected: Bill ${invoice.invoiceNumber} failed the 3-way match (quantity variance: ${invoice.quantityVariance}, price variance: PKR ${invoice.priceVariance}) — the billed quantity exceeds the received (GRN) quantity or the billed price exceeds the PO price. The match must be reconciled and the bill approved for payment before it can be paid.`
          );
        }
        throw badRequest(
          `Payment rejected: invoice matchStatus must be 'approved_for_payment' (current: '${invoice.matchStatus}')`
        );
      }
      if (invoice.paymentStatus === "paid") {
        throw badRequest(`Invoice ${invoice.invoiceNumber} is already fully paid.`);
      }

      const remainingBalance = Math.round((invoice.totalAmount - invoice.paidAmount) * 100) / 100;
      if (amountPaid > remainingBalance + 0.01) {
        throw badRequest(
          `Payment amount (PKR ${amountPaid}) cannot exceed remaining balance of PKR ${remainingBalance} on Invoice ${invoice.invoiceNumber}.`
        );
      }

      const newPaidAmount = Math.round((invoice.paidAmount + amountPaid) * 100) / 100;
      const claimed = await tx.supplierInvoice.updateMany({
        // Conditional (compare-and-set) update: fails if a concurrent payment changed the balance,
        // the status, or the approval in the meantime, so the invoice can never be overpaid.
        where: {
          id: invoice.id,
          matchStatus: "approved_for_payment",
          paidAmount: invoice.paidAmount,
          paymentStatus: invoice.paymentStatus,
        },
        data: {
          paidAmount: newPaidAmount,
          paymentStatus: newPaidAmount >= invoice.totalAmount - 0.01 ? "paid" : "partially_paid",
          ...(newPaidAmount >= invoice.totalAmount - 0.01 ? { matchStatus: "paid" } : {}),
        },
      });
      if (claimed.count === 0) {
        throw conflict("Invoice balance changed while this payment was being recorded. Refresh and retry.");
      }

      const paymentNumber = await generateSupplierPaymentNumber(tx);
      const now = new Date();
      const lines = [{ accountId: apAccount.id, debit: amountPaid, credit: 0 }];
      if (netDisbursed > 0) {
        lines.push({ accountId: bankAccount.id, debit: 0, credit: netDisbursed });
      }
      if (whtAmount > 0 && whtAccount) {
        lines.push({ accountId: whtAccount.id, debit: 0, credit: whtAmount });
      }

      const journal = await AccountsPostingService.post({
        memo: `Vendor Payment ${paymentNumber} to ${invoice.vendor.name} for Bill ${invoice.invoiceNumber}`,
        refType: "vendor_payment",
        refId: paymentNumber,
        postedBy: actorName,
        lines,
        tx,
      });

      const latestLedger = await tx.vendorLedgerEntry.findFirst({
        where: { vendorId: invoice.vendorId },
        orderBy: [{ postingDate: "desc" }, { id: "desc" }],
      });
      await tx.vendorLedgerEntry.create({
        data: {
          vendorId: invoice.vendorId,
          postingDate: now,
          entryType: "payment",
          documentNumber: paymentNumber,
          journalEntryId: journal.id,
          debit: amountPaid,
          credit: 0,
          runningBalance: (latestLedger?.runningBalance || 0) - amountPaid,
          whtWithheld: whtAmount,
          notes: `Disbursement against Invoice ${invoice.invoiceNumber} (${paymentMethod})`,
        },
      });

      const payment = await tx.supplierPayment.create({
        data: {
          paymentNumber,
          supplierInvoiceId: invoice.id,
          vendorId: invoice.vendorId,
          paymentDate: now,
          amount: amountPaid,
          paymentMethod,
          reference: data.reference || null,
          bankAccountId: fallbackBankCode,
          whtAmount,
          journalEntryId: journal.id,
          notes: data.notes || null,
        },
      });

      return payment;
    }, { maxWait: 10000, timeout: 30000 });
    await logProcurementActivity({
      entityType: "SupplierInvoice",
      entityId: data.supplierInvoiceId,
      action: `Vendor payment ${recordedPayment.paymentNumber} of PKR ${amountPaid.toLocaleString()} recorded by ${actorName}`,
      actorName, actorRole, actorId,
    });
    return recordedPayment;
  }

  static payVendorBill = this.recordSupplierPayment;

  // ==========================================
  // 8. PROCUREMENT REPORTS & DASHBOARDS
  // ==========================================

  static async getProcurementReports() {
    const today = new Date();

    // 1. Pending Requisitions: draft or submitted, or approved without full PO conversion
    const pendingPrs = await prisma.purchaseRequisition.findMany({
      where: {
        status: { in: ["draft", "submitted", "approved", "partially_converted"] },
      },
      include: {
        items: { include: { product: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    // 2. Open Purchase Orders: approved, sent_to_vendor, partially_received
    const openPos = await prisma.purchaseOrder.findMany({
      where: {
        status: { in: ["approved", "sent_to_vendor", "partially_received"] },
      },
      include: {
        vendor: true,
        items: { include: { product: true } },
        goodsReceipts: true,
      },
      orderBy: { createdAt: "desc" },
    });

    // 3. Overdue Deliveries: expectedDeliveryDate < today and not fully_received
    const overdueDeliveries = await prisma.purchaseOrder.findMany({
      where: {
        status: { in: ["draft", "approved", "sent_to_vendor", "partially_received"] },
        expectedDeliveryDate: { lt: today },
      },
      include: {
        vendor: true,
        items: { include: { product: true } },
      },
      orderBy: { expectedDeliveryDate: "asc" },
    });

    // 4. GRN Pending Invoice: Goods Receipts without matched/cleared supplier invoices
    const allGrns = await prisma.goodsReceipt.findMany({
      include: {
        po: { include: { vendor: true } },
        items: { include: { product: true } },
        supplierInvoices: true,
      },
      orderBy: { createdAt: "desc" },
    });

    const grnPendingInvoice = allGrns.filter(
      (g) => g.supplierInvoices.length === 0 || g.supplierInvoices.every((inv) => inv.matchStatus === "pending_match")
    );

    // 5. Vendor-wise Spend
    const allVendors = await prisma.vendor.findMany({
      include: {
        purchaseOrders: { select: { totalAmount: true, status: true } },
        supplierInvoices: { select: { totalAmount: true, paidAmount: true, matchStatus: true } },
      },
    });

    let globalSpend = 0;
    const vendorSpendList = allVendors.map((v) => {
      // Committed spend only: draft/rejected/cancelled POs are not spend.
      const spendPos = v.purchaseOrders.filter((po) => PO_SPEND_STATUSES.includes(po.status));
      const poTotal = round2(spendPos.reduce((sum, po) => sum + po.totalAmount, 0));
      const approvedBills = v.supplierInvoices.filter((inv) => ["approved_for_payment", "paid"].includes(inv.matchStatus));
      const invoicedTotal = round2(approvedBills.reduce((sum, inv) => sum + inv.totalAmount, 0));
      const paidTotal = round2(approvedBills.reduce((sum, inv) => sum + inv.paidAmount, 0));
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
    });

    const vendorSpendWithShare = vendorSpendList
      .map((v) => ({
        ...v,
        spendSharePercent: globalSpend > 0 ? Math.round((v.totalPoAmount / globalSpend) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.totalPoAmount - a.totalPoAmount);

    // 6. Price Variance Analysis: Compare PO unitCost vs Invoiced unitPrice
    const invoiceItemsWithVariance = await prisma.supplierInvoiceItem.findMany({
      where: { variance: { not: 0 } },
      include: {
        invoice: { include: { vendor: true, po: true } },
        product: true,
        poItem: true,
      },
      orderBy: { variance: "desc" },
      take: 50,
    });

    const priceVarianceAnalysis = invoiceItemsWithVariance.map((it) => {
      const poPrice = it.poUnitPrice || 0;
      const billedPrice = it.billedUnitPrice;
      const variancePercent = poPrice > 0 ? Math.round(((billedPrice - poPrice) / poPrice) * 1000) / 10 : 0;

      return {
        id: it.id,
        invoiceNumber: it.invoice.invoiceNumber,
        referenceNumber: it.invoice.referenceNumber,
        vendorName: it.invoice.vendor.name,
        poNumber: it.invoice.po?.poNumber || "N/A",
        itemDescription: it.description,
        billedQuantity: it.billedQuantity,
        poUnitPrice: poPrice,
        billedUnitPrice: billedPrice,
        varianceAmount: it.variance,
        variancePercent,
      };
    });

    // 7. Purchase Cycle Time Analysis
    const completedCyclePos = await prisma.purchaseOrder.findMany({
      where: {
        prId: { not: null },
        goodsReceipts: { some: {} },
        supplierInvoices: { some: { matchStatus: { in: ["approved_for_payment", "paid"] } } },
      },
      include: {
        pr: true,
        goodsReceipts: { orderBy: { createdAt: "asc" }, take: 1 },
        supplierInvoices: { where: { matchStatus: { in: ["approved_for_payment", "paid"] } }, take: 1 },
      },
      take: 20,
    });

    const cycleTimeRecords = completedCyclePos.map((po) => {
      const prCreated = po.pr?.createdAt ? new Date(po.pr.createdAt).getTime() : 0;
      const prApproved = po.pr?.approvedAt ? new Date(po.pr.approvedAt).getTime() : prCreated;
      const poIssued = new Date(po.createdAt).getTime();
      const grnReceived = po.goodsReceipts[0]?.createdAt ? new Date(po.goodsReceipts[0].createdAt).getTime() : poIssued;
      const invoiceApproved = po.supplierInvoices[0]?.approvedAt ? new Date(po.supplierInvoices[0].approvedAt).getTime() : grnReceived;

      // Real elapsed times only — never fabricated defaults.
      const hours = (from: number, to: number) => Math.max(0, Math.round(((to - from) / (1000 * 3600)) * 10) / 10);
      const days = (from: number, to: number) => Math.max(0, Math.round(((to - from) / (1000 * 3600 * 24)) * 10) / 10);
      const prApprovalHours = hours(prCreated, prApproved);
      const poIssuanceHours = hours(prApproved, poIssued);
      const deliveryDays = days(poIssued, grnReceived);
      const matchingHours = hours(grnReceived, invoiceApproved);
      const totalCycleDays = days(prCreated, invoiceApproved);

      return {
        poNumber: po.poNumber,
        prNumber: po.pr?.prNumber || "N/A",
        vendorName: po.supplierName,
        prApprovalHours,
        poIssuanceHours,
        deliveryDays,
        matchingHours,
        totalCycleDays,
      };
    });

    // KPI Summary
    const totalPos = await prisma.purchaseOrder.count();
    const activeVendorsCount = allVendors.filter((v) => v.status === "Active").length;
    const totalInvoices = await prisma.supplierInvoice.count();
    const matchedInvoices = await prisma.supplierInvoice.count({
      where: { matchStatus: { in: ["matched", "approved_for_payment", "paid"] } },
    });
    const matchAccuracyRate = totalInvoices > 0 ? Math.round((matchedInvoices / totalInvoices) * 100) : 100;

    return {
      kpi: {
        totalSpend: globalSpend,
        activeVendorsCount,
        openPosCount: openPos.length,
        pendingPrsCount: pendingPrs.length,
        overdueDeliveriesCount: overdueDeliveries.length,
        grnPendingInvoiceCount: grnPendingInvoice.length,
        matchAccuracyRate,
        totalPos,
      },
      reports: {
        pendingRequisitions: pendingPrs,
        openPurchaseOrders: openPos,
        overdueDeliveries,
        grnPendingInvoice,
        vendorWiseSpend: vendorSpendWithShare,
        priceVarianceAnalysis,
        purchaseCycleTime: cycleTimeRecords,
      },
    };
  }
}
