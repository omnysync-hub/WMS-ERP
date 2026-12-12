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
import { formatPktDate } from "@/lib/pktTime";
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
  if (error) throw new Error(error);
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
  }[];
}

export interface SubmitQuoteInput {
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
  expiryDate?: string | Date;
}

export interface CreateGrnInput {
  poId: string;
  receivedBy: string;
  receivedDate?: string | Date;
  warehouseLocation?: string;
  deliveryChallan?: string;
  qualityStatus?: "Accepted" | "Rejected" | "Hold";
  notes?: string;
  items: CreateGrnItemInput[];
}

export interface CreateSupplierInvoiceInput {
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
        purchaseOrders: {
          select: { id: true, totalAmount: true, status: true },
        },
        vendorLedgerEntries: {
          orderBy: { postingDate: "desc" },
          take: 1,
          select: { runningBalance: true },
        },
        supplierInvoices: {
          select: { id: true, totalAmount: true, paidAmount: true, paymentStatus: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return vendors.map((v) => {
      const totalPoSpend = v.purchaseOrders.reduce((sum, po) => sum + po.totalAmount, 0);
      const totalInvoiced = v.supplierInvoices.reduce((sum, inv) => sum + inv.totalAmount, 0);
      const totalPaid = v.supplierInvoices.reduce((sum, inv) => sum + inv.paidAmount, 0);
      const outstandingPayable = totalInvoiced - totalPaid;
      const runningBalance = v.vendorLedgerEntries[0]?.runningBalance ?? outstandingPayable;

      return {
        ...v,
        totalPoSpend,
        totalInvoiced,
        totalPaid,
        outstandingPayable,
        runningBalance,
        poCount: v.purchaseOrders.length,
      };
    });
  }

  static async createVendor(data: CreateVendorInput) {
    let vendorCode = data.vendorCode;
    if (!vendorCode) {
      const count = await prisma.vendor.count();
      vendorCode = `VND-${String(count + 1).padStart(4, "0")}`;
    }

    return await prisma.vendor.create({
      data: {
        vendorCode,
        name: data.name.trim(),
        contactPerson: data.contactPerson?.trim() || null,
        phone: data.phone?.trim() || null,
        email: data.email?.trim() || null,
        addressText: data.addressText?.trim() || null,
        ntnNumber: data.ntnNumber?.trim() || null,
        strnNumber: data.strnNumber?.trim() || null,
        taxId: data.taxId?.trim() || data.ntnNumber?.trim() || null,
        paymentTerms: data.paymentTerms || "Net 30",
        paymentTermsDays: data.paymentTermsDays ?? 30,
        currency: data.currency || "PKR",
        bankName: data.bankName?.trim() || null,
        bankAccountTitle: data.bankAccountTitle?.trim() || null,
        bankAccountNumber: data.bankAccountNumber?.trim() || null,
        category: data.category || "Spares & Raw Material",
        status: data.status || "Active",
        whtRate: data.whtRate ?? 0,
        whtExempt: Boolean(data.whtExempt),
      },
    });
  }

  static async updateVendor(id: string, data: Partial<CreateVendorInput>) {
    return await prisma.vendor.update({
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

  static async createPurchaseRequisition(data: CreatePrInput) {
    if (data.priority && !isValidPrPriority(data.priority)) {
      throw new Error(`Invalid priority '${data.priority}'. Use Low, Normal, High, or Urgent.`);
    }
    const attachments = normalizePrAttachmentsInput(data.attachments);
    const prNumber = await generatePrNumber();

    const itemsData = [];
    for (const it of data.items) {
      let desc = it.description;
      let unit = it.unit || "unit";
      let price = it.estimatedPrice ?? 0;
      let code = it.itemCode;

      if (it.productId) {
        const prod = await prisma.product.findUnique({ where: { id: it.productId } });
        if (prod) {
          desc = desc || prod.name;
          unit = unit || prod.unit;
          price = price || prod.costPrice || 0;
          code = code || prod.sku;
        }
      }

      itemsData.push({
        productId: it.productId || null,
        itemCode: code || null,
        description: desc || "Procurement Item",
        quantity: Number(it.quantity) || 1,
        unit,
        estimatedPrice: price,
        convertedQuantity: 0,
        boqItemId: it.boqItemId || null,
      });
    }

    const techInfo = data.technicianName ? `[Tech: ${data.technicianName}]` : "";
    const supInfo = data.supervisorName ? `[Supervisor: ${data.supervisorName}]` : "";
    const targetInfo = data.targetType ? `[Target: ${data.targetType.toUpperCase()}${data.targetName ? ` - ${data.targetName}` : ""}]` : "";
    const prefix = [techInfo, supInfo, targetInfo].filter(Boolean).join(" ");
    const finalNotes = prefix ? (data.notes ? `${prefix} ${data.notes}` : prefix) : data.notes || null;

    return await prisma.purchaseRequisition.create({
      data: {
        prNumber,
        requestedBy: data.requestedBy.trim(),
        department: data.department || "HVAC Operations",
        site: data.site || (data.targetName || "Central Store / General"),
        dateRequired: data.dateRequired ? new Date(data.dateRequired) : null,
        costCenter: data.costCenter || null,
        projectCode: data.projectCode || null,
        budgetCode: data.budgetCode || null,
        projectId: data.projectId || null,
        priority: data.priority || "Normal",
        status: data.submit ? "submitted" : "draft",
        notes: finalNotes,
        attachments: serializePrAttachments(attachments),
        items: {
          create: itemsData,
        },
      },
      include: {
        items: { include: { product: true } },
      },
    }).then(async (pr) => {
      await logProcurementActivity({
        entityType: "PurchaseRequisition",
        entityId: pr.id,
        entityNumber: pr.prNumber,
        action: data.submit
          ? `Purchase requisition ${pr.prNumber} created and submitted for approval by ${data.actorName || data.requestedBy}`
          : `Purchase requisition ${pr.prNumber} saved as draft by ${data.actorName || data.requestedBy}`,
        actorName: data.actorName || data.requestedBy,
        actorRole: data.actorRole,
        actorId: data.actorId,
      });
      return pr;
    });
  }

  static async updatePurchaseRequisition(
    id: string,
    data: Partial<CreatePrInput>
  ) {
    const existingPr = await prisma.purchaseRequisition.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!existingPr) throw new Error("Purchase requisition not found");

    if (!canEditPr(existingPr.status)) {
      throw new Error(
        `PR in '${existingPr.status}' status cannot be edited. Only Draft or Rejected PRs can be edited.`
      );
    }
    if (data.priority && !isValidPrPriority(data.priority)) {
      throw new Error(`Invalid priority '${data.priority}'. Use Low, Normal, High, or Urgent.`);
    }

    const updateData: any = {};
    if (data.department !== undefined) updateData.department = data.department;
    if (data.site !== undefined) updateData.site = data.site || data.targetName;
    if (data.dateRequired !== undefined) {
      updateData.dateRequired = data.dateRequired ? new Date(data.dateRequired) : null;
    }
    if (data.costCenter !== undefined) updateData.costCenter = data.costCenter;
    if (data.projectCode !== undefined) updateData.projectCode = data.projectCode;
    if (data.budgetCode !== undefined) updateData.budgetCode = data.budgetCode;
    if (data.priority !== undefined) updateData.priority = data.priority;
    if (data.projectId !== undefined) updateData.projectId = data.projectId || null;
    if (data.attachments !== undefined) {
      updateData.attachments = serializePrAttachments(
        normalizePrAttachmentsInput(data.attachments)
      );
    }
    // Save & Submit from the edit form: draft/rejected -> submitted.
    if (data.submit) {
      if (!canTransitionPr(existingPr.status, "submitted")) {
        throw new Error(prTransitionError(existingPr.status, "submitted"));
      }
      updateData.status = "submitted";
      updateData.rejectedBy = null;
      updateData.rejectedAt = null;
      updateData.rejectionReason = null;
    }

    let finalNotes = data.notes;
    if (finalNotes !== undefined) {
      const techInfo = data.technicianName ? `[Tech: ${data.technicianName}]` : "";
      const supInfo = data.supervisorName ? `[Supervisor: ${data.supervisorName}]` : "";
      const targetInfo = data.targetType
        ? `[Target: ${data.targetType.toUpperCase()}${data.targetName ? ` - ${data.targetName}` : ""}]`
        : "";
      const prefix = [techInfo, supInfo, targetInfo].filter(Boolean).join(" ");
      if (prefix && (!finalNotes || !finalNotes.includes(prefix))) {
        finalNotes = finalNotes ? `${prefix} ${finalNotes}` : prefix;
      }
      updateData.notes = finalNotes || null;
    }

    // If items are provided, replace items atomically
    if (data.items && Array.isArray(data.items)) {
      const itemsData: any[] = [];
      for (const it of data.items) {
        let desc = it.description;
        let unit = it.unit || "unit";
        let price = it.estimatedPrice ?? 0;
        let code = it.itemCode;

        if (it.productId) {
          const prod = await prisma.product.findUnique({ where: { id: it.productId } });
          if (prod) {
            desc = desc || prod.name;
            unit = unit || prod.unit;
            price = price || prod.costPrice || 0;
            code = code || prod.sku;
          }
        }

        itemsData.push({
          productId: it.productId || null,
          itemCode: code || null,
          description: desc || "Procurement Item",
          quantity: Number(it.quantity) || 1,
          unit,
          estimatedPrice: price,
          convertedQuantity: 0,
          boqItemId: it.boqItemId || null,
        });
      }

      const updated = await prisma.$transaction(async (tx) => {
        await tx.purchaseRequisitionItem.deleteMany({ where: { prId: id } });
        return await tx.purchaseRequisition.update({
          where: { id },
          data: {
            ...updateData,
            items: {
              create: itemsData,
            },
          },
          include: {
            items: { include: { product: true } },
          },
        });
      });
      await logPrUpdateActivity(updated, data);
      return updated;
    }

    const updated = await prisma.purchaseRequisition.update({
      where: { id },
      data: updateData,
      include: {
        items: { include: { product: true } },
      },
    });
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
    const pr = await prisma.purchaseRequisition.findUnique({ where: { id } });
    if (!pr) throw new Error("Purchase requisition not found");

    // Root guard: no bare status jumps (e.g. draft -> approved skipping the
    // manager queue, or resurrecting a converted requisition).
    if (!canTransitionPr(pr.status, status)) {
      throw new Error(prTransitionError(pr.status, status));
    }

    const now = new Date();
    const updateData: any = { status };

    if (status === "approved") {
      updateData.approvedBy = actorName;
      updateData.approvedAt = now;
      updateData.rejectedBy = null;
      updateData.rejectedAt = null;
      updateData.rejectionReason = null;
    } else if (status === "rejected") {
      updateData.rejectedBy = actorName;
      updateData.rejectedAt = now;
      updateData.rejectionReason = reason || "Requisition was not approved.";
    } else if (status === "submitted") {
      // Resubmission after rejection clears the old decision.
      updateData.rejectedBy = null;
      updateData.rejectedAt = null;
      updateData.rejectionReason = null;
    }

    const updated = await prisma.purchaseRequisition.update({
      where: { id },
      data: updateData,
      include: { items: { include: { product: true } } },
    });

    const verb =
      status === "submitted"
        ? "submitted for approval"
        : status === "approved"
          ? "approved"
          : status === "rejected"
            ? `rejected${reason ? ` — ${reason}` : ""}`
            : `made void${reason ? ` — ${reason}` : ""}`;
    await logProcurementActivity({
      entityType: "PurchaseRequisition",
      entityId: updated.id,
      entityNumber: updated.prNumber,
      action: `Purchase requisition ${updated.prNumber} ${verb} by ${actorName}`,
      actorName,
      actorRole: actor?.role,
      actorId: actor?.id,
    });
    return updated;
  }

  /** Duplicate any non-void requisition into a fresh draft (new PR number). */
  static async duplicatePurchaseRequisition(
    id: string,
    actor: { name: string; role?: string; id?: string }
  ) {
    const source = await prisma.purchaseRequisition.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!source) throw new Error("Purchase requisition not found");
    if (!canDuplicatePr(source.status)) {
      throw new Error("A void purchase requisition cannot be duplicated.");
    }

    const prNumber = await generatePrNumber();
    const copy = await prisma.purchaseRequisition.create({
      data: {
        prNumber,
        requestedBy: actor.name,
        department: source.department,
        site: source.site,
        dateRequired: source.dateRequired,
        costCenter: source.costCenter,
        projectCode: source.projectCode,
        projectId: source.projectId,
        budgetCode: source.budgetCode,
        priority: source.priority,
        status: "draft",
        notes: `[Duplicated from ${source.prNumber}]${source.notes ? ` ${source.notes}` : ""}`,
        attachments: source.attachments,
        items: {
          create: source.items.map((it) => ({
            productId: it.productId,
            itemCode: it.itemCode,
            description: it.description,
            quantity: it.quantity,
            unit: it.unit,
            estimatedPrice: it.estimatedPrice,
            convertedQuantity: 0,
            boqItemId: it.boqItemId,
          })),
        },
      },
      include: { items: { include: { product: true } } },
    });

    await logProcurementActivity({
      entityType: "PurchaseRequisition",
      entityId: copy.id,
      entityNumber: copy.prNumber,
      action: `Purchase requisition ${copy.prNumber} duplicated from ${source.prNumber} by ${actor.name}`,
      actorName: actor.name,
      actorRole: actor.role,
      actorId: actor.id,
    });
    await logProcurementActivity({
      entityType: "PurchaseRequisition",
      entityId: source.id,
      entityNumber: source.prNumber,
      action: `Purchase requisition ${source.prNumber} duplicated as ${copy.prNumber} by ${actor.name}`,
      actorName: actor.name,
      actorRole: actor.role,
      actorId: actor.id,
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
    if (!pr) throw new Error("Purchase requisition not found");
    if (pr.status === "void") {
      throw new Error("Attachments cannot change on a void purchase requisition.");
    }
    const attachments = normalizePrAttachmentsInput(attachmentsInput);
    const updated = await prisma.purchaseRequisition.update({
      where: { id },
      data: { attachments: serializePrAttachments(attachments) },
      include: { items: { include: { product: true } } },
    });
    await logProcurementActivity({
      entityType: "PurchaseRequisition",
      entityId: updated.id,
      entityNumber: updated.prNumber,
      action: `Attachments updated on purchase requisition ${updated.prNumber} (${attachments.length} file(s)) by ${actor.name}`,
      actorName: actor.name,
      actorRole: actor.role,
      actorId: actor.id,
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
    const rfqNumber = await generateRfqNumber();

    const itemsData = [];
    for (const it of data.items) {
      let code = it.itemCode;
      let desc = it.description;
      let unit = it.unit || "unit";

      if (it.productId) {
        const prod = await prisma.product.findUnique({ where: { id: it.productId } });
        if (prod) {
          code = code || prod.sku;
          desc = desc || prod.name;
          unit = unit || prod.unit;
        }
      }

      itemsData.push({
        productId: it.productId || null,
        itemCode: code || null,
        description: desc,
        quantity: Number(it.quantity) || 1,
        unit,
        targetPrice: it.targetPrice ? Number(it.targetPrice) : null,
      });
    }

    const vendorsData = (data.invitedVendorIds || []).map((vId) => ({
      vendorId: vId,
      status: "invited",
      qualityScore: 85,
    }));

    const prLinksData = (data.prIds || []).map((prId) => ({
      prId,
    }));

    return await prisma.requestForQuotation.create({
      data: {
        rfqNumber,
        title: data.title.trim(),
        dueDate: new Date(data.dueDate),
        status: "sent",
        notes: data.notes || null,
        items: {
          create: itemsData,
        },
        vendors: {
          create: vendorsData,
        },
        prLinks: {
          create: prLinksData,
        },
      },
      include: {
        items: true,
        vendors: { include: { vendor: true } },
        prLinks: { include: { pr: true } },
      },
    });
  }

  static async submitVendorQuote(input: SubmitQuoteInput) {
    const rfqVendor = await prisma.rfqVendor.findUnique({
      where: { id: input.rfqVendorId },
      include: { rfq: { include: { items: true } } },
    });
    if (!rfqVendor) throw new Error("RFQ Vendor entry not found");

    // Clear any previous quotation items for this vendor
    await prisma.vendorQuotationItem.deleteMany({
      where: { rfqVendorId: input.rfqVendorId },
    });

    let totalQuoted = 0;
    const quoteItemsData = [];

    for (const item of input.items) {
      const lineTotal = Number(item.unitPrice) * (rfqVendor.rfq.items.find((i) => i.id === item.rfqItemId)?.quantity || 1);
      totalQuoted += lineTotal;
      quoteItemsData.push({
        rfqItemId: item.rfqItemId,
        unitPrice: Number(item.unitPrice),
        taxRate: Number(item.taxRate) || 0,
        lineTotal,
        notes: item.notes || null,
      });
    }

    const updatedVendor = await prisma.rfqVendor.update({
      where: { id: input.rfqVendorId },
      data: {
        status: "quoted",
        deliveryDays: input.deliveryDays !== undefined ? Number(input.deliveryDays) : null,
        paymentTerms: input.paymentTerms || null,
        quotationReference: input.quotationReference || null,
        qualityScore: input.qualityScore !== undefined ? Number(input.qualityScore) : 85,
        remarks: input.remarks || null,
        totalQuoted,
        submittedAt: new Date(),
        quotationItems: {
          create: quoteItemsData,
        },
      },
      include: {
        vendor: true,
        quotationItems: true,
      },
    });

    // Update parent RFQ status to quotes_received
    await prisma.requestForQuotation.update({
      where: { id: rfqVendor.rfqId },
      data: { status: "quotes_received" },
    });

    return updatedVendor;
  }

  static async awardRfqAndGeneratePo(rfqId: string, winnerVendorId: string, actorName = "Procurement Lead", actorId?: string) {
    const rfq = await prisma.requestForQuotation.findUnique({
      where: { id: rfqId },
      include: {
        items: { include: { product: true } },
        vendors: {
          include: { vendor: true, quotationItems: true },
        },
        prLinks: true,
      },
    });
    if (!rfq) throw new Error("RFQ not found");
    if (["awarded", "closed", "cancelled"].includes(rfq.status)) {
      throw new Error(`RFQ in '${rfq.status}' status cannot be awarded again.`);
    }
    // Awarding generates a PO: linked requisitions must be manager-approved,
    // same rule as direct PR -> PO conversion.
    if (rfq.prLinks.length > 0) {
      const linkedPrs = await prisma.purchaseRequisition.findMany({
        where: { id: { in: rfq.prLinks.map((l) => l.prId) } },
        select: { prNumber: true, status: true },
      });
      const ineligible = linkedPrs.filter(
        (pr) => pr.status !== "approved" && pr.status !== "partially_converted"
      );
      if (ineligible.length > 0) {
        throw new Error(
          `Linked purchase requisition(s) ${ineligible.map((pr) => `${pr.prNumber} (${pr.status})`).join(", ")} are not approved, so this RFQ cannot be awarded into a PO.`
        );
      }
    }

    const winnerRfqVendor = rfq.vendors.find((v) => v.vendorId === winnerVendorId || v.id === winnerVendorId);
    if (!winnerRfqVendor) throw new Error("Winner vendor quote not found for this RFQ");

    // Reset winner flag for others and set for winner
    await prisma.rfqVendor.updateMany({
      where: { rfqId },
      data: { isWinner: false, status: "declined" },
    });
    await prisma.rfqVendor.update({
      where: { id: winnerRfqVendor.id },
      data: { isWinner: true, status: "winner" },
    });

    const now = new Date();
    await prisma.requestForQuotation.update({
      where: { id: rfqId },
      data: {
        status: "awarded",
        winnerVendorId: winnerRfqVendor.vendorId,
        awardedAt: now,
      },
    });

    // Generate PO automatically
    const poNumber = await generatePoNumber();

    let totalAmount = 0;
    const poItemsData = [];

    for (const rfqItem of rfq.items) {
      const quoteItem = winnerRfqVendor.quotationItems.find((qi) => qi.rfqItemId === rfqItem.id);
      const unitCost = quoteItem?.unitPrice ?? (rfqItem.product?.costPrice || 0);
      const lineTotal = unitCost * rfqItem.quantity;
      totalAmount += lineTotal;

      poItemsData.push({
        productId: rfqItem.productId || null,
        itemCode: rfqItem.itemCode || rfqItem.product?.sku || null,
        description: rfqItem.description || rfqItem.product?.name || "RFQ Item",
        quantity: rfqItem.quantity,
        unit: rfqItem.unit,
        unitCost,
        discountPercent: 0,
        taxPercent: quoteItem?.taxRate || 0,
        lineTotal,
      });
    }

    // Expected delivery = today + deliveryDays as Pakistan calendar days.
    // Adding whole days to the instant (instead of setDate on server-local
    // time) makes the PKT day of the result exactly PKT-today + N.
    const deliveryDays = winnerRfqVendor.deliveryDays || 7;
    const expectedDate = new Date(Date.now() + deliveryDays * 24 * 60 * 60 * 1000);

    const po = await prisma.purchaseOrder.create({
      data: {
        poNumber,
        poType: "standard",
        vendorId: winnerRfqVendor.vendorId,
        rfqId: rfq.id,
        prId: rfq.prLinks[0]?.prId || null,
        supplierName: winnerRfqVendor.vendor.name,
        supplierEmail: winnerRfqVendor.vendor.email || "orders@vendor.pk",
        poDate: now,
        expectedDeliveryDate: expectedDate,
        paymentTerms: winnerRfqVendor.paymentTerms || winnerRfqVendor.vendor.paymentTerms || "Net 30",
        currency: winnerRfqVendor.vendor.currency || "PKR",
        shippingAddress: "Central Warehouse, Workshop St, Gulberg III, Lahore, Pakistan",
        termsAndConditions: "Standard Commercial Terms: Goods subject to Quality Inspection upon receipt. 3-Way Invoice Matching strictly enforced before disbursement.",
        status: "draft",
        // Maker–checker: the user who awarded the RFQ is the PO's creator, so the
        // segregation-of-duties check in approvePurchaseOrder applies to RFQ-generated POs too.
        createdBy: actorName || null,
        createdById: actorId || null,
        approvedBy: null,
        approvedAt: null,
        totalAmount,
        whtAmount: 0,
        netPayable: totalAmount,
        items: {
          create: poItemsData,
        },
      },
      include: {
        items: true,
        vendor: true,
      },
    });

    await logProcurementActivity({
      entityType: "RequestForQuotation",
      entityId: rfq.id,
      entityNumber: rfq.rfqNumber,
      action: `RFQ ${rfq.rfqNumber} awarded to ${winnerRfqVendor.vendor.name}, generating purchase order ${po.poNumber}, by ${actorName}`,
      actorName,
      actorId,
    });
    await logProcurementActivity({
      entityType: "PurchaseOrder",
      entityId: po.id,
      entityNumber: po.poNumber,
      action: `Purchase order ${po.poNumber} created from RFQ ${rfq.rfqNumber} award by ${actorName}`,
      actorName,
      actorId,
    });

    return { rfq, winner: winnerRfqVendor, po };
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
    const poNumber = await generatePoNumber();

    let vendor = null;
    if (data.vendorId) {
      vendor = await prisma.vendor.findUnique({ where: { id: data.vendorId } });
    }

    let totalAmount = 0;
    const poItemsData = [];

    for (const it of data.items) {
      let code = it.itemCode;
      let desc = it.description;
      let unit = it.unit || "unit";
      let cost = Number(it.unitCost) || 0;

      if (it.productId) {
        const prod = await prisma.product.findUnique({ where: { id: it.productId } });
        if (prod) {
          code = code || prod.sku;
          desc = desc || prod.name;
          unit = unit || prod.unit;
          if (!cost) cost = prod.costPrice;
        }
      }

      const qty = Number(it.quantity) || 1;
      const discount = Number(it.discountPercent) || 0;
      const tax = Number(it.taxPercent) || 0;
      const sub = cost * qty * (1 - discount / 100);
      const lineTot = sub * (1 + tax / 100);
      totalAmount += lineTot;

      poItemsData.push({
        productId: it.productId || null,
        itemCode: code || null,
        description: desc || "Ordered Material",
        quantity: qty,
        unitCost: cost,
        unit,
        discountPercent: discount,
        taxPercent: tax,
        lineTotal: Math.round(lineTot * 100) / 100,
        deliverySchedule: it.deliverySchedule || null,
        prItemId: it.prItemId || null,
        quantityReceived: 0,
        quantityInvoiced: 0,
      });

      // Update PR item converted quantity if linked
      if (it.prItemId) {
        const prItem = await prisma.purchaseRequisitionItem.findUnique({
          where: { id: it.prItemId },
        });
        if (prItem) {
          const remaining = Math.max(0, prItem.quantity - prItem.convertedQuantity);
          if (qty > remaining + 1e-9) {
            throw new Error(
              `Quantity ${qty} for item '${prItem.description || desc}' cannot be converted. Only ${remaining} remaining of ${prItem.quantity} approved on PR.`
            );
          }
        }
        await prisma.purchaseRequisitionItem.update({
          where: { id: it.prItemId },
          data: { convertedQuantity: { increment: qty } },
        });
      }
    }

    const whtAmount = 0;
    const netPayable = totalAmount;

    const po = await prisma.purchaseOrder.create({
      data: {
        poNumber,
        poType: data.poType || "standard",
        vendorId: data.vendorId || null,
        supplierName: data.supplierName || vendor?.name || "Direct Supplier",
        supplierEmail: data.supplierEmail || vendor?.email || "orders@vendor.pk",
        prId: data.prId || null,
        rfqId: data.rfqId || null,
        poDate: data.poDate ? new Date(data.poDate) : new Date(),
        expectedDeliveryDate: data.expectedDeliveryDate ? new Date(data.expectedDeliveryDate) : null,
        paymentTerms: data.paymentTerms || vendor?.paymentTerms || "Net 30",
        currency: data.currency || vendor?.currency || "PKR",
        shippingAddress: data.shippingAddress || "Central Warehouse, Workshop St, Gulberg III, Lahore, Pakistan",
        termsAndConditions: data.termsAndConditions || "Standard Purchase Terms: 100% inspection upon receipt. Discrepancies reportable within 48h.",
        status: "draft",
        createdBy: data.createdBy || data.actorName || null,
        createdById: data.createdById || data.actorId || null,
        totalAmount,
        whtAmount,
        netPayable,
        items: {
          create: poItemsData,
        },
      },
      include: {
        items: { include: { product: true } },
        vendor: true,
      },
    });

    // If linked to a PR, mark PR as converted or partially converted
    if (data.prId) {
      await prisma.purchaseRequisition.update({
        where: { id: data.prId },
        data: { status: "converted_to_po" },
      });
    }

    return po;
  }

  static async approvePurchaseOrder(id: string, actorName = "Admin", actorId?: string) {
    const po = await prisma.purchaseOrder.findUnique({ where: { id } });
    if (!po) throw new Error("Purchase order not found");

    // Segregation of duties: prefer the stable user ID (immune to name variants / shared names);
    // fall back to the creator name for POs recorded before createdById existed.
    // Legacy POs with no creator recorded at all stay approvable — their creator is unknowable.
    const sameById = Boolean(po.createdById && actorId && po.createdById === actorId);
    const sameByName = Boolean(
      po.createdBy && actorName && po.createdBy.trim().toLowerCase() === actorName.trim().toLowerCase()
    );
    if (sameById || sameByName) {
      throw new Error(
        `Segregation of Duties Violation: You cannot approve Purchase Order #${po.poNumber} because you created it (${po.createdBy}). An independent approver must review and approve this PO.`
      );
    }

    if (po.status !== "draft") {
      throw new Error(
        `Purchase order in '${po.status}' status cannot be approved. Only Draft POs await approval.`
      );
    }

    const updated = await prisma.purchaseOrder.update({
      where: { id },
      data: {
        status: "approved",
        approvedBy: actorName,
        approvedAt: new Date(),
      },
      include: { items: true, vendor: true },
    });
    await logProcurementActivity({
      entityType: "PurchaseOrder",
      entityId: updated.id,
      entityNumber: updated.poNumber,
      action: `Purchase order ${updated.poNumber} approved by ${actorName}`,
      actorName,
      actorId,
    });
    return updated;
  }

  static async rejectPurchaseOrder(id: string, actorName = "Admin", reason?: string) {
    const po = await prisma.purchaseOrder.findUnique({ where: { id } });
    if (!po) throw new Error("Purchase order not found");

    const rejectionNote = `[REJECTED by ${actorName} on ${formatPktDate(new Date())}: ${reason || "Purchase order rejected"}]`;
    const updatedTerms = po.termsAndConditions
      ? `${rejectionNote}\n\n${po.termsAndConditions}`
      : rejectionNote;

    if (po.status !== "draft") {
      throw new Error(
        `Purchase order in '${po.status}' status cannot be rejected. Only Draft POs await approval.`
      );
    }

    const updated = await prisma.purchaseOrder.update({
      where: { id },
      data: {
        status: "rejected",
        termsAndConditions: updatedTerms,
      },
      include: { items: true, vendor: true },
    });
    await logProcurementActivity({
      entityType: "PurchaseOrder",
      entityId: updated.id,
      entityNumber: updated.poNumber,
      action: `Purchase order ${updated.poNumber} rejected by ${actorName}${reason ? ` — ${reason}` : ""}`,
      actorName,
    });
    return updated;
  }

  static async sendPoToVendor(id: string, actorName = "Procurement") {
    const po = await prisma.purchaseOrder.findUnique({ where: { id } });
    if (!po) throw new Error("Purchase order not found");
    if (po.status !== "approved") {
      throw new Error(
        `Purchase order in '${po.status}' status cannot be sent to the vendor. Only Approved POs can be sent.`
      );
    }
    const updated = await prisma.purchaseOrder.update({
      where: { id },
      data: {
        status: "sent_to_vendor",
        sentAt: new Date(),
      },
      include: { items: true, vendor: true },
    });
    await logProcurementActivity({
      entityType: "PurchaseOrder",
      entityId: updated.id,
      entityNumber: updated.poNumber,
      action: `Purchase order ${updated.poNumber} sent to vendor by ${actorName}`,
      actorName,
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
  }) {
    const prs = await prisma.purchaseRequisition.findMany({
      where: { id: { in: params.prIds } },
      include: { items: { include: { product: true } } },
    });
    if (prs.length === 0) throw new Error("No purchase requisitions found");

    // Only manager-approved requisitions may become purchase orders —
    // converting a draft/submitted PR would bypass approval entirely.
    const ineligible = prs.filter(
      (pr) => pr.status !== "approved" && pr.status !== "partially_converted"
    );
    if (ineligible.length > 0) {
      throw new Error(
        `Purchase requisition(s) ${ineligible.map((pr) => `${pr.prNumber} (${pr.status})`).join(", ")} cannot be converted to a PO. Only Approved requisitions can be converted.`
      );
    }

    const vendor = await prisma.vendor.findUnique({ where: { id: params.vendorId } });
    if (!vendor) throw new Error("Vendor not found");

    let poItems: CreatePoItemInput[] = [];

    if (params.items && params.items.length > 0) {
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

    if (poItems.length === 0) {
      throw new Error("All items from selected PRs have already been converted to POs.");
    }

    const createdPo = await this.createPurchaseOrder({
      poType: params.poType || "standard",
      vendorId: vendor.id,
      supplierName: vendor.name,
      supplierEmail: vendor.email || "orders@vendor.pk",
      prId: prs[0]?.id,
      expectedDeliveryDate: params.expectedDeliveryDate,
      paymentTerms: vendor.paymentTerms || "Net 30",
      // Maker–checker: record who converted the PR(s), so they cannot approve this PO themselves.
      createdBy: params.actorName || undefined,
      createdById: params.actorId || undefined,
      items: poItems,
    });

    // Atomically update convertedQuantity per PR line and set requisition status
    await prisma.$transaction(async (tx) => {
      for (const poItem of poItems) {
        if (!poItem.prItemId) continue;
        const qty = Number(poItem.quantity) || 0;
        if (qty <= 0) continue;
        await tx.purchaseRequisitionItem.update({
          where: { id: poItem.prItemId },
          data: { convertedQuantity: { increment: qty } },
        });
      }

      for (const pr of prs) {
        const freshItems = await tx.purchaseRequisitionItem.findMany({
          where: { prId: pr.id },
        });
        const allConverted = freshItems.every(
          (it) => (it.convertedQuantity || 0) >= it.quantity - 1e-9
        );
        const anyConverted = freshItems.some((it) => (it.convertedQuantity || 0) > 0);
        const nextStatus = allConverted
          ? "converted_to_po"
          : anyConverted
            ? "partially_converted"
            : pr.status;
        await tx.purchaseRequisition.update({
          where: { id: pr.id },
          data: { status: nextStatus },
        });
      }
    }, { maxWait: 10000, timeout: 30000 });

    for (const pr of prs) {
      await logProcurementActivity({
        entityType: "PurchaseRequisition",
        entityId: pr.id,
        entityNumber: pr.prNumber,
        action: `Purchase requisition ${pr.prNumber} converted to purchase order ${createdPo.poNumber} by ${params.actorName || "purchasing"}`,
        actorName: params.actorName || "purchasing",
        actorId: params.actorId,
      });
    }
    await logProcurementActivity({
      entityType: "PurchaseOrder",
      entityId: createdPo.id,
      entityNumber: createdPo.poNumber,
      action: `Purchase order ${createdPo.poNumber} created from requisition(s) ${prs.map((pr) => pr.prNumber).join(", ")} by ${params.actorName || "purchasing"}`,
      actorName: params.actorName || "purchasing",
      actorId: params.actorId,
    });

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
    if (!po) throw new Error("Purchase order not found");
    if (!ProcurementService.GRN_RECEIVABLE_PO_STATUSES.includes(po.status)) {
      throw new Error(
        `Goods cannot be received against PO ${po.poNumber} in status '${po.status}'. Allowed: approved, sent_to_vendor, partially_received.`
      );
    }
    if (!Array.isArray(data.items) || data.items.length === 0) {
      throw new Error("At least one GRN line is required");
    }

    // Pre-validate all lines for over-receive before any mutations
    const seenPoItemIds = new Set<string>();
    for (const item of data.items) {
      const poItem = po.items.find((pi) => pi.id === item.poItemId);
      if (!poItem) {
        throw new Error(`GRN line '${item.poItemId || "(missing)"}' does not belong to PO ${po.poNumber}.`);
      }
      // Duplicate lines for the same PO item each passed the remaining
      // check individually while their SUM over-received (the in-tx
      // re-check reads the same pre-increment snapshot per line). One
      // GRN line per PO item, always.
      if (seenPoItemIds.has(poItem.id)) {
        throw new Error(`Duplicate GRN lines for PO item '${poItem.description || poItem.itemCode || poItem.id}'. Combine them into one line.`);
      }
      seenPoItemIds.add(poItem.id);
      // The stocked product is the PO LINE's product: a caller-supplied
      // productId previously overrode it, so stock landed in a different
      // product than the one ordered while the PO line was marked received.
      if (item.productId && poItem.productId && item.productId !== poItem.productId) {
        throw new Error(
          `GRN line product does not match the PO line's product for '${poItem.description || poItem.itemCode || poItem.id}'. Receive the product that was ordered.`
        );
      }
      const qtyRec = Number(item.quantityReceived);
      if (!Number.isFinite(qtyRec) || qtyRec <= 0) {
        throw new Error(`Received quantity for '${poItem.description || poItem.itemCode}' must be a positive number.`);
      }
      const alreadyReceived = Number(poItem.quantityReceived) || 0;
      const ordered = Number(poItem.quantity) || 0;
      const remaining = Math.max(0, ordered - alreadyReceived);
      if (qtyRec > remaining + 1e-9) {
        throw new Error(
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
      const unitCost = poItem?.unitCost || 0;

      const qtyRec = Number(item.quantityReceived);
      const quality = item.qualityStatus || "Accepted";
      const qtyAcc = quality === "Accepted" ? Number(item.quantityAccepted ?? qtyRec) : 0;
      if (!Number.isFinite(qtyAcc) || qtyAcc < 0 || qtyAcc > qtyRec) {
        throw new Error(`Accepted quantity for '${poItem?.description || item.itemCode}' must be between 0 and the received quantity.`);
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

    // Resolve GL accounts before the write transaction (read-only)
    const roundedValue = Math.round(totalAcceptedValue * 100) / 100;
    // Inventory debit is split by stock account: direct-sale goods (forDirectSale) -> 1210, others -> 1200.
    const grnProducts = await prisma.product.findMany({
      where: { id: { in: grnItemsData.map((g) => g.productId).filter((x): x is string => !!x) } },
      select: { id: true, forDirectSale: true },
    });
    const grnProductById = new Map(grnProducts.map((p) => [p.id, p]));
    const debitByAccount = new Map<string, number>();
    for (let i = 0; i < grnItemsData.length; i++) {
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
        // Re-check PO status inside the transaction (concurrent GRN / cancel)
        const livePo = await tx.purchaseOrder.findUnique({
          where: { id: po.id },
          include: { items: true },
        });
        if (!livePo || !ProcurementService.GRN_RECEIVABLE_PO_STATUSES.includes(livePo.status)) {
          throw new Error(`PO ${po.poNumber} is no longer receivable (status '${livePo?.status}').`);
        }
        for (const gi of grnItemsData) {
          if (!gi.poItemId) continue;
          const li = livePo.items.find((x) => x.id === gi.poItemId);
          if (!li) continue;
          const remaining = Math.max(0, (Number(li.quantity) || 0) - (Number(li.quantityReceived) || 0));
          if (gi.quantityReceived > remaining + 1e-9) {
            throw new Error(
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
            receivedDate: data.receivedDate ? new Date(data.receivedDate) : new Date(),
            warehouseLocation: data.warehouseLocation || "Central Warehouse",
            deliveryChallan: data.deliveryChallan || null,
            qualityStatus: data.qualityStatus || "Accepted",
            status: "received",
            notes: data.notes || null,
            items: { create: grnItemsData },
          },
        });

        for (let gIdx = 0; gIdx < grnItemsData.length; gIdx++) {
          const gi = grnItemsData[gIdx];
          if (gi.poItemId && gi.quantityAccepted > 0) {
            await tx.purchaseOrderItem.update({
              where: { id: gi.poItemId },
              data: { quantityReceived: { increment: gi.quantityAccepted } },
            });
          }
          if (gi.productId && gi.quantityAccepted > 0) {
            // Moving-average cost: new cost = (old qty x old cost + received qty x PO cost) / new qty.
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
        const isFullyReceived = updatedItems.every((it) => it.quantityReceived >= it.quantity);
        await tx.purchaseOrder.update({
          where: { id: po.id },
          data: { status: isFullyReceived ? "fully_received" : "partially_received" },
        });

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
      actorName: data.receivedBy,
    });
    await logProcurementActivity({
      entityType: "PurchaseOrder",
      entityId: po.id,
      entityNumber: po.poNumber,
      action: `Goods received under purchase order ${po.poNumber} (GRN ${createdGrn.grnNumber}) by ${data.receivedBy}`,
      actorName: data.receivedBy,
    });
    return createdGrn;
  }

  static processGrn = this.createGoodsReceipt;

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
    const po = data.poId
      ? await prisma.purchaseOrder.findUnique({
          where: { id: data.poId },
          include: { items: true, vendor: true },
        })
      : null;

    // A bill may only be raised against an APPROVED purchase order (the AP
    // chain is: PO approved by manager -> goods received -> bill -> payment).
    // Draft / rejected / cancelled POs take no bills; a dangling poId is a
    // client error, not a silent direct bill.
    if (data.poId) {
      if (!po) {
        throw new Error("Purchase order not found for this bill.");
      }
      const BILLABLE_PO_STATUSES = ["approved", "sent", "sent_to_vendor", "partially_received", "fully_received"];
      if (!BILLABLE_PO_STATUSES.includes(po.status)) {
        throw new Error(
          `Bill cannot be recorded against Purchase Order ${po.poNumber}: the PO must be approved before bills can be raised against it (current status: '${po.status}').`
        );
      }
    }

    // Support single or multiple GRNs
    const allGrnIds = Array.from(new Set([
      ...(data.grnId ? [data.grnId] : []),
      ...(data.grnIds || []),
    ])).filter(Boolean);

    const grnList = allGrnIds.length > 0
      ? await prisma.goodsReceipt.findMany({
          where: { id: { in: allGrnIds } },
          include: { items: true },
        })
      : [];

    const primaryGrn = grnList[0] || null;
    if (!data.vendorId && !po?.vendorId) {
      throw new Error("Choose the supplier for this bill (or link it to a purchase order).");
    }

    let totalQuantityVariance = 0;
    let totalPriceVariance = 0;
    let hasDiscrepancy = false;

    const allGrnItems = grnList.flatMap((g) => g.items);

    const invoiceItemsData: any[] = [];
    // PO quantityInvoiced increments are COLLECTED here and applied inside
    // the create transaction below — they previously ran during this loop,
    // outside any transaction, so a bill that failed afterwards (or a
    // duplicate submission) left PO lines marked invoiced with no bill.
    const poInvoicedIncrements: Array<{ id: string; qty: number }> = [];

    // Discount math (validates percent 0-100 and fixed amount <= subtotal) — throws before any write
    // Settings > Taxes: optionally work out the bill's sales tax from the configured purchase rate.
    let billTaxAmount = data.taxAmount;
    // No tax entered on the bill: carry the tax % agreed on the PO lines over to the billed lines.
    if ((billTaxAmount === undefined || billTaxAmount === null) && po) {
      let poTax = 0;
      for (const it of data.items) {
        const poItem = po.items.find((p) => p.id === it.poItemId);
        const pct = Number(poItem?.taxPercent) || 0;
        if (!pct) continue;
        const net = (Number(it.billedQuantity) || 0) * (Number(it.billedUnitPrice) || 0) * (1 - (Number(it.discountPercent) || 0) / 100);
        poTax += (net * pct) / 100;
      }
      billTaxAmount = Math.round(poTax * 100) / 100;
    }
    const { rates: taxRates, policy: taxPolicy } = await TaxSettingsService.load();
    if (taxPolicy.procurement.autoCalculate && taxPolicy.procurement.rateCode) {
      const rate = findRate(taxRates, taxPolicy.procurement.rateCode, data.invoiceDate ? new Date(data.invoiceDate) : new Date());
      if (rate) {
        const pre = computeSupplierBillTotals({ items: data.items, discountType: data.discountType, discountValue: data.discountValue, taxAmount: 0 });
        const base = taxPolicy.procurement.applyAfterDiscount ? pre.subtotal : pre.grossAmount;
        billTaxAmount = roundTax((base * rate.rate) / 100, taxPolicy.rounding);
      }
    }
    const totals = computeSupplierBillTotals({
      items: data.items,
      discountType: data.discountType,
      discountValue: data.discountValue,
      taxAmount: billTaxAmount,
    });
    // Share of the bill-level discount carried by each net line (for matching at NET cost)
    const billDiscountFactor = totals.netLines > 0 ? 1 - totals.billDiscount / totals.netLines : 1;

    for (const [idx, item] of data.items.entries()) {
      const poItem = po?.items.find((p) => p.id === item.poItemId);
      const grnItem = allGrnItems.find((g) => g.id === item.grnItemId);
      const lineCalc = totals.lines[idx];

      const billedQty = Number(item.billedQuantity) || 0;
      const billedPrice = Number(item.billedUnitPrice) || 0;
      const lineTotal = lineCalc.net; // net of line discount

      const expectedPoPrice = poItem ? poItem.unitCost : billedPrice;
      // Received-quantity expectation for the match. A line linked to a GRN
      // item matches against that receipt's accepted quantity. A line linked
      // to a PO item WITHOUT a GRN item must still match against what was
      // actually received on that PO line (PurchaseOrderItem.quantityReceived,
      // maintained by GRN posting) — previously it silently expected the
      // billed quantity itself, so a bill against an approved PO with no
      // goods receipt at all computed a clean "matched" and could be approved
      // and paid. Service POs (poType "service") are billed without goods
      // receipt by design and keep the billed-quantity expectation.
      const expectedGrnQty = grnItem
        ? grnItem.quantityAccepted
        : poItem && po && po.poType !== "service"
          ? Number(poItem.quantityReceived) || 0
          : billedQty;

      // Variances: compare the NET unit cost (after line + allocated bill discount) with the PO price
      const qtyVar = billedQty - expectedGrnQty;
      const netLineCost = lineTotal * billDiscountFactor;
      const priceVar = poItem
        ? Math.round((netLineCost - expectedPoPrice * billedQty) * 100) / 100
        : 0;

      totalQuantityVariance += qtyVar;
      totalPriceVariance += priceVar;

      // Flag discrepancy if vendor billed more than received OR price exceeds PO agreed price
      if (qtyVar > 0.001 || priceVar > 0.01) {
        hasDiscrepancy = true;
      }

      invoiceItemsData.push({
        poItemId: item.poItemId || null,
        grnItemId: item.grnItemId || null,
        productId: item.productId || poItem?.productId || null,
        description: item.description || poItem?.description || "Invoiced Product/Service",
        billedQuantity: billedQty,
        billedUnitPrice: billedPrice,
        poUnitPrice: expectedPoPrice,
        grnQuantity: expectedGrnQty,
        lineTotal,
        variance: priceVar,
        discountPercent: lineCalc.discountPercent,
        discountAmount: lineCalc.discountAmount,
      });

      // PO item invoiced quantity — applied inside the transaction below.
      if (poItem) {
        poInvoicedIncrements.push({ id: poItem.id, qty: billedQty });
      }
    }

    const { subtotal, taxAmount, totalAmount } = totals;
    // Non-PO lines carry no PO price; any bill discount on them is still a cost reduction
    const nonPoBillDiscount = data.items.reduce((sum, item, idx) => {
      const poItem = po?.items.find((p) => p.id === item.poItemId);
      return poItem ? sum : sum + totals.lines[idx].net * (1 - billDiscountFactor);
    }, 0);
    totalPriceVariance = Math.round((totalPriceVariance - nonPoBillDiscount) * 100) / 100;

    const matchStatus = hasDiscrepancy ? "discrepancy" : "matched";
    const grnNotesPrefix = allGrnIds.length > 1
      ? `[Consolidated Bill for ${allGrnIds.length} GRNs: ${grnList.map(g => g.grnNumber).join(", ")}]`
      : "";
    const finalMatchNotes = [
      grnNotesPrefix,
      data.matchNotes || (hasDiscrepancy ? "Discrepancy detected during 3-Way Match calculation." : "3-Way Match Passed successfully.")
    ].filter(Boolean).join(" ");

    // Number + insert in one transaction under the VINV advisory lock: race-safe.
    return await prisma.$transaction(async (tx) => {
     // One bill per (vendor, vendor invoice number): the number was never
     // checked, so the same supplier bill could be recorded — and paid —
     // twice. Checked inside the locked transaction so it cannot be raced.
     const vendorIdForBill = (data.vendorId || po?.vendorId) as string;
     const duplicateBill = await tx.supplierInvoice.findFirst({
       where: {
         vendorId: vendorIdForBill,
         invoiceNumber: { equals: data.invoiceNumber.trim(), mode: "insensitive" },
       },
       select: { id: true, referenceNumber: true },
     });
     if (duplicateBill) {
       throw new Error(
         `A bill with invoice number '${data.invoiceNumber.trim()}' from this supplier is already recorded (${duplicateBill.referenceNumber}). Refusing to record it twice.`
       );
     }
     for (const inc of poInvoicedIncrements) {
       await tx.purchaseOrderItem.update({
         where: { id: inc.id },
         data: { quantityInvoiced: { increment: inc.qty } },
       });
     }
     const referenceNumber = await generateSupplierInvoiceNumber(tx);
     return tx.supplierInvoice.create({
      data: {
        invoiceNumber: data.invoiceNumber.trim(),
        referenceNumber,
        vendorId: (data.vendorId || po?.vendorId) as string,
        poId: data.poId || null,
        grnId: primaryGrn?.id || data.grnId || null,
        invoiceDate: data.invoiceDate ? new Date(data.invoiceDate) : new Date(),
        dueDate: data.dueDate ? new Date(data.dueDate) : null,
        subtotal,
        taxAmount,
        totalAmount,
        grossAmount: totals.grossAmount,
        lineDiscountTotal: totals.lineDiscountTotal,
        discountType: totals.discountType,
        discountValue: totals.discountValue,
        discountAmount: totals.billDiscount,
        matchStatus,
        priceVariance: totalPriceVariance,
        quantityVariance: totalQuantityVariance,
        matchNotes: finalMatchNotes,
        items: {
          create: invoiceItemsData,
        },
      },
      include: {
        items: true,
        vendor: true,
        po: true,
        grn: true,
      },
     });
    }, { maxWait: 10000, timeout: 30000 });
  }

  // Approve invoice for payment & post to General Ledger & Vendor Sub-Ledger
  static async approveSupplierInvoice(invoiceId: string, actorName = "Chief Financial Accountant") {
    const invoice = await prisma.supplierInvoice.findUnique({
      where: { id: invoiceId },
      include: {
        vendor: true,
        items: true,
        po: true,
      },
    });
    if (!invoice) throw new Error("Supplier invoice not found");

    if (invoice.matchStatus === "approved_for_payment" || invoice.matchStatus === "paid") {
      return invoice; // Idempotent no-op to prevent duplicate GL and AP posting
    }

    if (invoice.matchStatus === "discrepancy" && !invoice.matchNotes?.includes("[Variance Approved]")) {
      throw new Error(
        `Approval refused: invoice ${invoice.invoiceNumber} cannot be approved — it has an unresolved 3-Way Match discrepancy (Qty variance: ${invoice.quantityVariance}, Price variance: ${invoice.priceVariance}). Please reconcile or add '[Variance Approved]' to match notes before approving.`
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
        action: `Supplier bill ${invoice.invoiceNumber} approved for payment (3-way match) by ${actorName}`,
        actorName,
      });
      return approved;
    } catch (err: any) {
      throw new Error(`Invoice approval aborted: ${err.message || err}. Nothing was posted.`);
    }
  }

  static async processVendorBill(data: any, actorName = "Chief Financial Accountant") {
    const invoice = await this.createSupplierInvoice(data);
    return await this.approveSupplierInvoice(invoice.id, actorName);
  }

  static recordSupplierInvoice = this.createSupplierInvoice;

  // ==========================================
  // 7. VENDOR PAYMENT & DISBURSEMENT
  // ==========================================

  static async recordSupplierPayment(data: RecordPaymentInput, actorName = "Finance & Accounts") {
    const amountPaid = Math.round(Number(data.amount) * 100) / 100;
    if (!Number.isFinite(amountPaid) || amountPaid <= 0) {
      throw new Error("Payment amount must be greater than zero.");
    }
    // WHT not given by the caller: apply the vendor's own WHT rate (Vendor master, Sec 153) when
    // Settings > Taxes says WHT is deducted on supplier payments and the vendor is not exempt.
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
      throw new Error("Withholding tax amount cannot be negative.");
    }
    if (whtAmount > amountPaid) {
      throw new Error(`Withholding tax (PKR ${whtAmount}) cannot exceed total payment amount (PKR ${amountPaid}).`);
    }
    if (whtAmount > 0 && !(await TaxSettingsService.load()).policy.wht.deductOnSupplierPayments) {
      throw new Error("WHT deduction on supplier payments is switched off in Settings > Taxes.");
    }
    const netDisbursed = Math.round((amountPaid - whtAmount) * 100) / 100;

    const apAccount = await AccountMappingService.resolveAccount({ transactionType: "vendor_payment_payable" });
    let bankAccount = data.bankAccountId
      ? await prisma.account.findFirst({
          where: { OR: [{ code: data.bankAccountId }, { id: data.bankAccountId }], isActive: true },
        })
      : null;
    if (bankAccount) bankAccount = await AccountsPostingService.getCashBankAccountByCode(bankAccount.code);
    if (!bankAccount) {
      bankAccount = await AccountMappingService.resolveAccount({ transactionType: "vendor_payment_disbursing" });
    }
    const whtAccount = whtAmount > 0
      ? await AccountMappingService.resolveAccount({ transactionType: "vendor_payment_wht" })
      : null;
    const fallbackBankCode = data.bankAccountId || await AccountMappingService.resolveAccountCode({
      transactionType: "vendor_payment_disbursing",
    });

    const recordedPayment = await prisma.$transaction(async (tx) => {
      const invoice = await tx.supplierInvoice.findUnique({
        where: { id: data.supplierInvoiceId },
        include: { vendor: true },
      });
      if (!invoice) throw new Error("Supplier invoice not found");
      // Only invoices explicitly approved for payment may be paid ("matched" still needs approval).
      if (invoice.matchStatus !== "approved_for_payment") {
        if (invoice.matchStatus === "discrepancy") {
          // Name the mismatch: the bill failed the 3-way match computed at
          // bill entry (billed vs GRN-received quantities / billed vs PO price).
          throw new Error(
            `Payment rejected: Bill ${invoice.invoiceNumber} failed the 3-way match (quantity variance: ${invoice.quantityVariance}, price variance: PKR ${invoice.priceVariance}) — the billed quantity exceeds the received (GRN) quantity or the billed price exceeds the PO price. The match must be reconciled and the bill approved for payment before it can be paid.`
          );
        }
        throw new Error(
          `Payment rejected: invoice matchStatus must be 'approved_for_payment' (current: '${invoice.matchStatus}')`
        );
      }
      if (invoice.paymentStatus === "paid") {
        throw new Error(`Invoice ${invoice.invoiceNumber} is already fully paid.`);
      }

      const remainingBalance = Math.round((invoice.totalAmount - invoice.paidAmount) * 100) / 100;
      if (amountPaid > remainingBalance + 0.01) {
        throw new Error(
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
        },
      });
      if (claimed.count === 0) {
        throw new Error("Invoice balance changed while this payment was being recorded. Refresh and retry.");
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
          notes: `Disbursement against Invoice ${invoice.invoiceNumber} (${data.paymentMethod || "bank_transfer"})`,
        },
      });

      const payment = await tx.supplierPayment.create({
        data: {
          paymentNumber,
          supplierInvoiceId: invoice.id,
          vendorId: invoice.vendorId,
          paymentDate: now,
          amount: amountPaid,
          paymentMethod: data.paymentMethod || "bank_transfer",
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
      actorName,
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
        purchaseOrders: { select: { totalAmount: true } },
        supplierInvoices: { select: { totalAmount: true, paidAmount: true } },
      },
    });

    let globalSpend = 0;
    const vendorSpendList = allVendors.map((v) => {
      const poTotal = v.purchaseOrders.reduce((sum, po) => sum + po.totalAmount, 0);
      const invoicedTotal = v.supplierInvoices.reduce((sum, inv) => sum + inv.totalAmount, 0);
      const paidTotal = v.supplierInvoices.reduce((sum, inv) => sum + inv.paidAmount, 0);
      globalSpend += poTotal;

      return {
        vendorId: v.id,
        vendorCode: v.vendorCode,
        vendorName: v.name,
        category: v.category,
        status: v.status,
        paymentTerms: v.paymentTerms,
        orderCount: v.purchaseOrders.length,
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
        supplierInvoices: { some: { matchStatus: "approved_for_payment" } },
      },
      include: {
        pr: true,
        goodsReceipts: { orderBy: { createdAt: "asc" }, take: 1 },
        supplierInvoices: { where: { matchStatus: "approved_for_payment" }, take: 1 },
      },
      take: 20,
    });

    const cycleTimeRecords = completedCyclePos.map((po) => {
      const prCreated = po.pr?.createdAt ? new Date(po.pr.createdAt).getTime() : 0;
      const prApproved = po.pr?.approvedAt ? new Date(po.pr.approvedAt).getTime() : prCreated;
      const poIssued = new Date(po.createdAt).getTime();
      const grnReceived = po.goodsReceipts[0]?.createdAt ? new Date(po.goodsReceipts[0].createdAt).getTime() : poIssued;
      const invoiceApproved = po.supplierInvoices[0]?.approvedAt ? new Date(po.supplierInvoices[0].approvedAt).getTime() : grnReceived;

      const prApprovalHours = prApproved > prCreated ? Math.round((prApproved - prCreated) / (1000 * 3600)) : 2;
      const poIssuanceHours = poIssued > prApproved ? Math.round((poIssued - prApproved) / (1000 * 3600)) : 4;
      const deliveryDays = grnReceived > poIssued ? Math.round((grnReceived - poIssued) / (1000 * 3600 * 24)) : 3;
      const matchingHours = invoiceApproved > grnReceived ? Math.round((invoiceApproved - grnReceived) / (1000 * 3600)) : 6;
      const totalCycleDays = Math.round((invoiceApproved - prCreated) / (1000 * 3600 * 24)) || 4;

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
