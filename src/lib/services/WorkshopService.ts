import { prisma } from "@/lib/prisma";
import { pktParts } from "@/lib/pktTime";
import { AccountsPostingService } from "./AccountsPostingService";
import { AccountMappingService } from "./AccountMappingService";
import { InventoryService } from "./InventoryService";

export type WorkshopType = "bike" | "hvac";

export type WorkshopJobStatus =
  | "Open"
  | "Assigned"
  | "Under Inspection"
  | "Pending Approval"
  | "Approved"
  | "Rejected"
  | "In Progress"
  | "On Hold"
  | "Completed"
  | "Closed";

export interface CreateWorkshopJobCardInput {
  workshopType: WorkshopType;
  // Bike Fields
  bikeRegNo?: string;
  chassisNumber?: string;
  engineNumber?: string;
  currentKm?: number;
  bikeMakeModel?: string;
  // HVAC Fields
  unitType?: string;
  brandModel?: string;
  serialNumber?: string;
  customerSite?: string;
  compressorSpec?: string;
  refrigerantType?: string;
  // Customer
  customerId?: string;
  customerName?: string;
  customerPhone?: string;
  // Intake
  complaint: string;
  supervisorName?: string;
  supervisorId?: string;
  // Initial assignment (optional)
  assignedStaffId?: string;
  assignedStaffName?: string;
}

function cleanText(v: unknown, label: string, max = 500, required = false): string | null {
  if (v === undefined || v === null || v === "") {
    if (required) throw new Error(`${label} is required.`);
    return null;
  }
  if (typeof v !== "string") throw new Error(`${label} must be text.`);
  const t = v.trim();
  if (required && !t) throw new Error(`${label} is required.`);
  if (t.length > max) throw new Error(`${label} cannot exceed ${max.toLocaleString()} characters.`);
  return t || null;
}
function cleanNumber(v: unknown, label: string, opts: { min?: number; max?: number; integer?: boolean } = {}): number | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "boolean") throw new Error(`${label} must be a number.`);
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${label} must be a number.`);
  if (opts.integer && !Number.isInteger(n)) throw new Error(`${label} must be a whole number.`);
  if (opts.min !== undefined && n < opts.min) throw new Error(`${label} cannot be less than ${opts.min}.`);
  if (opts.max !== undefined && n > opts.max) throw new Error(`${label} cannot exceed ${opts.max.toLocaleString()}.`);
  return n;
}

export class WorkshopService {
  /**
   * Generates next sequential job card number:
   * Bike: BJC-2026-0001
   * HVAC: HJC-2026-0001
   */
  static async generateJobCardNumber(workshopType: WorkshopType): Promise<string> {
    const year = pktParts().year;
    const prefix = workshopType === "bike" ? `BJC-${year}-` : `HJC-${year}-`;

    const count = await prisma.workshopJobCard.count({
      where: {
        workshopType,
        jobNumber: { startsWith: prefix },
      },
    });

    const seq = String(count + 1).padStart(4, "0");
    return `${prefix}${seq}`;
  }

  /**
   * Step 1: Create Job Card (Responsible: Workshop Supervisor)
   */
  static async createJobCard(data: CreateWorkshopJobCardInput, actorName = "Workshop Supervisor") {
    if (data.workshopType !== "bike" && data.workshopType !== "hvac") {
      throw new Error("workshopType must be 'bike' or 'hvac'.");
    }
    const complaint = cleanText(data.complaint, "Complaint / Initial Fault Description", 2000, true)!;
    const currentKm = cleanNumber(data.currentKm, "Current km", { min: 0, max: 2000000 });
    for (const [v, label] of [
      [data.bikeRegNo, "Bike registration"], [data.chassisNumber, "Chassis number"],
      [data.engineNumber, "Engine number"], [data.bikeMakeModel, "Bike make/model"],
      [data.unitType, "Unit type"], [data.brandModel, "Brand/model"],
      [data.serialNumber, "Serial number"], [data.customerSite, "Customer site"],
      [data.compressorSpec, "Compressor spec"], [data.refrigerantType, "Refrigerant type"],
      [data.customerName, "Customer name"], [data.customerPhone, "Customer phone"],
    ] as const) cleanText(v, label, 200);

    if (data.workshopType === "bike") {
      if (!data.bikeRegNo?.trim()) {
        throw new Error("Bike Registration Number is required for Bike Workshop job cards.");
      }
    } else {
      if (!data.unitType?.trim() || !data.brandModel?.trim()) {
        throw new Error("Unit Type and Brand/Model are required for HVAC Workshop job cards.");
      }
    }
    if (data.customerId) {
      const customer = await prisma.customer.findUnique({ where: { id: String(data.customerId) }, select: { id: true } });
      if (!customer) throw new Error("Customer not found. Pick an existing customer and retry.");
    }
    if (data.assignedStaffId) {
      const staff = await prisma.employee.findUnique({ where: { id: String(data.assignedStaffId) }, select: { id: true } });
      if (!staff) throw new Error("Assigned staff member not found.");
    }

    const initialStatus: WorkshopJobStatus = data.assignedStaffId ? "Assigned" : "Open";

    // Number generation + create under one lock: count+1 raced into
    // duplicate job numbers on concurrent creates.
    const jobCard = await prisma.$transaction(async (tx) => {
      const year = pktParts().year;
      const prefix = data.workshopType === "bike" ? `BJC-${year}-` : `HJC-${year}-`;
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `workshop_job_number:${prefix}`);
      const rows = await tx.workshopJobCard.findMany({
        where: { workshopType: data.workshopType, jobNumber: { startsWith: prefix } },
        select: { jobNumber: true },
      });
      let seq = 1;
      for (const r of rows) {
        const n = parseInt(String(r.jobNumber).slice(prefix.length), 10);
        if (Number.isFinite(n) && n >= seq) seq = n + 1;
      }
      const jobNumber = `${prefix}${String(seq).padStart(4, "0")}`;
      return tx.workshopJobCard.create({
      data: {
        jobNumber,
        workshopType: data.workshopType,
        status: initialStatus,
        bikeRegNo: data.bikeRegNo?.trim().toUpperCase() || null,
        chassisNumber: data.chassisNumber?.trim().toUpperCase() || null,
        engineNumber: data.engineNumber?.trim().toUpperCase() || null,
        currentKm,
        bikeMakeModel: data.bikeMakeModel?.trim() || null,
        unitType: data.unitType?.trim() || null,
        brandModel: data.brandModel?.trim() || null,
        serialNumber: data.serialNumber?.trim().toUpperCase() || null,
        customerSite: data.customerSite?.trim() || null,
        compressorSpec: data.compressorSpec?.trim() || null,
        refrigerantType: data.refrigerantType?.trim() || null,
        customerId: data.customerId || null,
        customerName: data.customerName?.trim() || null,
        customerPhone: data.customerPhone?.trim() || null,
        complaint,
        supervisorName: data.supervisorName || actorName,
        supervisorId: data.supervisorId || null,
        assignedStaffId: data.assignedStaffId || null,
        assignedStaffName: data.assignedStaffName || null,
        assignedStaffRole: data.workshopType === "bike" ? "mechanic" : "technician",
        assignedAt: data.assignedStaffId ? new Date() : null,
        statusLogs: {
          create: {
            fromStatus: "None",
            toStatus: initialStatus,
            changedBy: actorName,
            notes: `Job Card created by ${actorName}`,
          },
        },
      },
      include: {
        customer: true,
        assignedEmployee: true,
        requisitions: true,
        scrapItems: true,
        toolIssues: true,
      },
      });
    }, { maxWait: 10000, timeout: 30000 });

    return jobCard;
  }

  /**
   * Step 2: Assign Mechanic / Technician (Responsible: Workshop Supervisor)
   */
  static async assignStaff(
    jobCardId: string,
    staffId: string,
    staffName: string,
    actorName = "Workshop Supervisor"
  ) {
    const jobCard = await prisma.workshopJobCard.findUnique({ where: { id: jobCardId } });
    if (!jobCard) throw new Error("Workshop Job Card not found");

    if (jobCard.status === "Closed") {
      throw new Error("Cannot reassign a closed Job Card.");
    }

    const updated = await prisma.workshopJobCard.update({
      where: { id: jobCardId },
      data: {
        assignedStaffId: staffId,
        assignedStaffName: staffName,
        assignedStaffRole: jobCard.workshopType === "bike" ? "mechanic" : "technician",
        assignedAt: new Date(),
        status: jobCard.status === "Open" ? "Assigned" : jobCard.status,
        statusLogs: {
          create: {
            fromStatus: jobCard.status,
            toStatus: jobCard.status === "Open" ? "Assigned" : jobCard.status,
            changedBy: actorName,
            notes: `Assigned to ${staffName}`,
          },
        },
      },
    });

    return updated;
  }

  /**
   * Step 3: Inspection & Diagnosis (Responsible: Mechanic / Technician)
   */
  static async saveDiagnosis(
    jobCardId: string,
    data: {
      inspectionFindings: string;
      workRequired: string;
      estimatedHours?: number;
      estimatedCost?: number;
    },
    mechanicName = "Technician"
  ) {
    const findings = cleanText(data.inspectionFindings, "Inspection findings", 2000, true)!;
    const workRequired = cleanText(data.workRequired, "Work required", 2000, true)!;
    const estimatedHours = cleanNumber(data.estimatedHours, "Estimated hours", { min: 0, max: 1000 });
    const estimatedCost = cleanNumber(data.estimatedCost, "Estimated cost", { min: 0, max: 10000000 }) ?? 0;
    const jobCard = await prisma.workshopJobCard.findUnique({ where: { id: jobCardId } });
    if (!jobCard) throw new Error("Workshop Job Card not found");

    // Diagnosis only before approval (pass4 13 P2): re-diagnosing while
    // Pending Approval overwrote the estimate the manager was reviewing.
    if (!["Open", "Assigned", "Under Inspection", "Rejected"].includes(jobCard.status)) {
      throw new Error(
        `Diagnosis cannot be changed while the Job Card is "${jobCard.status}". ` +
          (jobCard.status === "Pending Approval"
            ? "It is awaiting manager approval — the manager must reject it before a new diagnosis."
            : "Manager approval has already been given for this card.")
      );
    }

    const updated = await prisma.$transaction(async (tx) => {
      const claimed = await tx.workshopJobCard.updateMany({
        where: { id: jobCardId, status: jobCard.status },
        data: {
          inspectionFindings: findings,
          workRequired,
          estimatedHours,
          estimatedCost,
          diagnosedAt: new Date(),
          diagnosedBy: mechanicName,
          approvalStatus: "pending",
          status: "Pending Approval",
        },
      });
      if (claimed.count === 0) throw new Error("Job Card changed while the diagnosis was being saved. Refresh and retry.");
      await tx.workshopStatusLog.create({
        data: {
          jobCardId,
          fromStatus: jobCard.status,
          toStatus: "Pending Approval",
          changedBy: mechanicName,
          notes: `Diagnosis submitted for Manager Approval: ${workRequired.slice(0, 100)}`,
        },
      });
      return tx.workshopJobCard.findUnique({ where: { id: jobCardId } });
    });
    return updated;
  }

  /**
   * Step 4: Manager Approval (Responsible: Workshop Manager)
   * Hard Control: Work cannot start before Manager approval!
   */
  static async approveOrRejectDiagnosis(
    jobCardId: string,
    action: "approve" | "reject",
    reason?: string,
    managerName = "Workshop Manager"
  ) {
    const jobCard = await prisma.workshopJobCard.findUnique({ where: { id: jobCardId } });
    if (!jobCard) throw new Error("Workshop Job Card not found");

    if (jobCard.status !== "Pending Approval" && jobCard.status !== "Under Inspection") {
      throw new Error(
        `Job Card #${jobCard.jobNumber} is currently in status "${jobCard.status}". Approval can only be made on pending diagnosis.`
      );
    }

    if (action !== "approve" && action !== "reject") throw new Error("Action must be 'approve' or 'reject'.");
    const cleanReason = cleanText(reason, "Reason", 1000);
    const nextStatus: WorkshopJobStatus = action === "approve" ? "Approved" : "Rejected";

    // Exactly-one decision (pass4 13 P3 dual approve 200/200).
    const updated = await prisma.$transaction(async (tx) => {
      const claimed = await tx.workshopJobCard.updateMany({
        where: { id: jobCardId, status: jobCard.status },
        data: {
          approvalStatus: action === "approve" ? "approved" : "rejected",
          managerApprovedAt: new Date(),
          managerApprovedBy: managerName,
          rejectionReason: action === "reject" ? cleanReason || "Diagnosis rejected by manager" : null,
          status: nextStatus,
        },
      });
      if (claimed.count === 0) throw new Error("This diagnosis was already decided. Refresh and retry.");
      await tx.workshopStatusLog.create({
        data: {
          jobCardId,
          fromStatus: jobCard.status,
          toStatus: nextStatus,
          changedBy: managerName,
          notes:
            action === "approve"
              ? `Diagnosis approved by ${managerName}`
              : `Diagnosis rejected by ${managerName}: ${cleanReason || "No reason specified"}`,
        },
      });
      return tx.workshopJobCard.findUnique({ where: { id: jobCardId } });
    });

    return updated;
  }

  /**
   * Step 5: Store Requisition (Responsible: Mechanic / Technician)
   * Hard Control: No material can be requisitioned without Manager Approval!
   */
  static async requestMaterial(
    jobCardId: string,
    items: Array<{
      productId?: string;
      itemCode?: string;
      description: string;
      requestedQty: number;
      unit?: string;
      unitCost?: number;
    }>,
    mechanicName = "Technician"
  ) {
    const jobCard = await prisma.workshopJobCard.findUnique({ where: { id: jobCardId } });
    if (!jobCard) throw new Error("Workshop Job Card not found");

    if (!["Approved", "In Progress", "On Hold"].includes(jobCard.status)) {
      throw new Error(
        `Control Policy: Work / Material Requisition cannot start without Manager approval. Current status is "${jobCard.status}".`
      );
    }

    if (!items || items.length === 0) {
      throw new Error("At least one material item must be specified.");
    }
    if (items.length > 50) throw new Error("At most 50 material items per requisition.");

    const requisitionsData = items.map((it, i) => ({
      jobCardId,
      productId: it.productId || null,
      itemCode: cleanText(it.itemCode, `Item ${i + 1} code`, 100),
      description: cleanText(it.description, `Item ${i + 1} description`, 500, true)!,
      unit: cleanText(it.unit, `Item ${i + 1} unit`, 50) || "unit",
      // No silent clamping (pass4 13 P3: qty -3 was accepted and then
      // blocked close as a pending requisition).
      requestedQty: cleanNumber(it.requestedQty, `Item ${i + 1} requested quantity`, { min: 0.001, max: 100000 }) ??
        (() => { throw new Error(`Item ${i + 1} requested quantity is required.`); })(),
      unitCost: cleanNumber(it.unitCost, `Item ${i + 1} unit cost`, { min: 0, max: 10000000 }) ?? 0,
      totalCost: 0,
      status: "requested",
      requestedBy: mechanicName,
    }));

    await prisma.workshopMaterialRequisition.createMany({
      data: requisitionsData,
    });

    // Advance Job Card to In Progress if it was Approved
    if (jobCard.status === "Approved") {
      await prisma.workshopJobCard.update({
        where: { id: jobCardId },
        data: {
          status: "In Progress",
          statusLogs: {
            create: {
              fromStatus: "Approved",
              toStatus: "In Progress",
              changedBy: mechanicName,
              notes: `Material requisition raised for ${items.length} item(s). Job moved to In Progress.`,
            },
          },
        },
      });
    }

    return await prisma.workshopMaterialRequisition.findMany({
      where: { jobCardId },
      include: { product: true },
    });
  }

  /**
   * Step 6: Inventory Issue (Responsible: Store Keeper)
   * Hard Control: No material is issued without a Job Card No.
   * Stock is reduced in ERP and cost is charged to the job.
   */
  static async issueMaterial(
    requisitionId: string,
    issuedQty: number,
    storeKeeperName = "Store Keeper"
  ) {
    const req = await prisma.workshopMaterialRequisition.findUnique({
      where: { id: requisitionId },
      include: { jobCard: true, product: true },
    });

    if (!req) throw new Error("Material requisition item not found");

    if (req.jobCard.status === "Closed" || req.jobCard.status === "Rejected") {
      throw new Error(`Cannot issue material for Job Card in status "${req.jobCard.status}".`);
    }

    // A non-positive issue used to be clamped UP to 0.01 by Math.max —
    // phantom stock-outs of material nobody asked for. Reject it instead.
    const qty = Number(issuedQty);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error("Issued quantity must be greater than zero.");
    }
    // Never issue beyond what the requisition asked for.
    if ((req.issuedQty || 0) + qty > (req.requestedQty || 0) + 1e-9) {
      throw new Error(
        `Cannot issue ${qty} ${req.unit}: only ${Math.max(0, (req.requestedQty || 0) - (req.issuedQty || 0))} of the requested ${req.requestedQty} ${req.unit} remain unissued.`
      );
    }

    // Stock decrement + ledger + requisition update in ONE transaction,
    // with the stock claim and the requisition claim both conditional:
    // previously these were separate awaits, so a failure mid-way (or two
    // concurrent issues) left the counter, the ledger and the requisition
    // disagreeing with each other.
    const updated = await prisma.$transaction(async (tx) => {
      let effectiveCost = req.unitCost;
      if (req.productId) {
        const prod = await tx.product.findUnique({ where: { id: req.productId } });
        if (prod) {
          effectiveCost = prod.costPrice > 0 ? prod.costPrice : prod.unitPrice || effectiveCost;

          // Availability decided on the LEDGER balance under a row lock
          // (FIX-ALL #1), replacing the counter claim.
          await InventoryService.claimStockOut(tx, prod.id, qty, `workshop issue of '${prod.name}'`);

          await tx.stockLedger.create({
            data: {
              productId: prod.id,
              qty,
              direction: "out",
              refType: "workshop_consumption",
              refId: req.jobCard.jobNumber,
            },
          });
        }
      }

      const newIssuedQty = Math.round(((req.issuedQty || 0) + qty) * 1000) / 1000;
      const netUsed = Math.max(0, newIssuedQty - (req.returnedQty || 0));
      const totalCost = Math.round(netUsed * effectiveCost * 100) / 100;

      const flipped = await tx.workshopMaterialRequisition.updateMany({
        where: { id: requisitionId, issuedQty: req.issuedQty },
        data: {
          issuedQty: newIssuedQty,
          unitCost: effectiveCost,
          totalCost,
          status: newIssuedQty >= req.requestedQty ? "issued" : "partially_issued",
          issuedAt: new Date(),
          issuedBy: storeKeeperName,
        },
      });
      if (flipped.count === 0) {
        throw new Error("Requisition changed concurrently. Refresh and retry.");
      }
      return tx.workshopMaterialRequisition.findUnique({ where: { id: requisitionId } });
    }, { maxWait: 10000, timeout: 30000 });

    // Recompute total job material cost
    await this.recalculateJobCost(req.jobCardId);

    return updated;
  }

  /**
   * Step 9: Return of Unused Material (Responsible: Mechanic / Technician -> Store)
   * Unused / returnable items (e.g. remaining gas cylinder weight, extra parts) returned against Job Card;
   * stock and job cost adjusted.
   */
  static async returnMaterial(
    requisitionId: string,
    returnedQty: number,
    returnReason: string,
    storeKeeperName = "Store Keeper"
  ) {
    const req = await prisma.workshopMaterialRequisition.findUnique({
      where: { id: requisitionId },
      include: { jobCard: true, product: true },
    });

    if (!req) throw new Error("Material requisition item not found");

    // Same phantom-quantity clamp as issueMaterial had: reject <= 0.
    const returnQty = Number(returnedQty);
    if (!Number.isFinite(returnQty) || returnQty <= 0) {
      throw new Error("Returned quantity must be greater than zero.");
    }

    const availableToReturn = Math.max(0, req.issuedQty - (req.returnedQty || 0));
    if (returnQty > availableToReturn + 0.001) {
      throw new Error(
        `Cannot return ${returnQty} ${req.unit}. Only ${availableToReturn} ${req.unit} of issued material is unreturned.`
      );
    }

    // Restock + ledger + requisition update atomically, with a conditional
    // claim on the observed returnedQty (see issueMaterial).
    const updated = await prisma.$transaction(async (tx) => {
      if (req.productId) {
        await tx.product.update({
          where: { id: req.productId },
          data: { stockQuantity: { increment: returnQty } },
        });

        await tx.stockLedger.create({
          data: {
            productId: req.productId,
            qty: returnQty,
            direction: "in",
            refType: "workshop_return",
            refId: req.jobCard.jobNumber,
          },
        });
      }

      const newReturnedQty = Math.round(((req.returnedQty || 0) + returnQty) * 1000) / 1000;
      const netUsed = Math.max(0, req.issuedQty - newReturnedQty);
      const totalCost = Math.round(netUsed * req.unitCost * 100) / 100;

      const flipped = await tx.workshopMaterialRequisition.updateMany({
        where: { id: requisitionId, returnedQty: req.returnedQty },
        data: {
          returnedQty: newReturnedQty,
          totalCost,
          status: netUsed === 0 ? "returned" : "reconciled",
          returnedAt: new Date(),
          returnedBy: storeKeeperName,
          returnReason: returnReason.trim(),
        },
      });
      if (flipped.count === 0) {
        throw new Error("Requisition changed concurrently. Refresh and retry.");
      }
      return tx.workshopMaterialRequisition.findUnique({ where: { id: requisitionId } });
    }, { maxWait: 10000, timeout: 30000 });

    await this.recalculateJobCost(req.jobCardId);

    return updated;
  }

  /**
   * Step 7 & 8: Testing & Quality Checks (HVAC & Bike)
   */
  static async recordTesting(
    jobCardId: string,
    data: {
      testingPressurePsi?: number;
      testingLeakTest?: string;
      testingRunTestAmps?: number;
      testingNotes?: string;
    },
    technicianName = "Technician"
  ) {
    const jobCard = await prisma.workshopJobCard.findUnique({ where: { id: jobCardId } });
    if (!jobCard) throw new Error("Workshop Job Card not found");

    if (jobCard.status === "Closed") throw new Error("Cannot record testing on a closed Job Card.");
    const updated = await prisma.workshopJobCard.update({
      where: { id: jobCardId },
      data: {
        testingPressurePsi: cleanNumber(data.testingPressurePsi, "Testing pressure (psi)", { min: 0, max: 10000 }),
        testingLeakTest: cleanText(data.testingLeakTest, "Leak test", 100) || "Pass",
        testingRunTestAmps: cleanNumber(data.testingRunTestAmps, "Run test amps", { min: 0, max: 10000 }),
        testingNotes: cleanText(data.testingNotes, "Testing notes", 2000),
        testedAt: new Date(),
        testedBy: technicianName,
      },
    });

    return updated;
  }

  /**
   * Step 8: Job Completion (Responsible: Mechanic / Technician)
   */
  static async completeJob(
    jobCardId: string,
    workDoneSummary: string,
    technicianName = "Technician"
  ) {
    const jobCard = await prisma.workshopJobCard.findUnique({
      where: { id: jobCardId },
      include: { requisitions: true },
    });
    if (!jobCard) throw new Error("Workshop Job Card not found");

    if (jobCard.status === "Closed") {
      throw new Error("Job Card is already closed.");
    }

    // SOP control: no work (and therefore no completion) before Manager approval.
    if (!["Approved", "In Progress", "On Hold"].includes(jobCard.status)) {
      throw new Error(
        `Job Card cannot be completed from status "${jobCard.status}". Manager approval is required before work can be completed.`
      );
    }

    cleanText(workDoneSummary, "Work done summary", 2000, true);
    if (!workDoneSummary || !workDoneSummary.trim()) {
      throw new Error("Work Done Summary is required to complete the Job Card.");
    }

    const updated = await prisma.workshopJobCard.update({
      where: { id: jobCardId },
      data: {
        status: "Completed",
        workDoneSummary: workDoneSummary.trim(),
        completedAt: new Date(),
        completedBy: technicianName,
        statusLogs: {
          create: {
            fromStatus: jobCard.status,
            toStatus: "Completed",
            changedBy: technicianName,
            notes: `Work completed: ${workDoneSummary.slice(0, 100)}`,
          },
        },
      },
    });

    return updated;
  }

  /**
   * Scrap Management: Record replaced parts & scrap against Job Card
   */
  static async recordScrapItem(
    jobCardId: string,
    data: {
      itemDescription: string;
      quantity?: number;
      unit?: string;
      customerKept?: boolean;
    },
    actorName = "Technician"
  ) {
    const jobCard = await prisma.workshopJobCard.findUnique({ where: { id: jobCardId } });
    if (!jobCard) throw new Error("Workshop Job Card not found");

    const scrap = await prisma.workshopScrapItem.create({
      data: {
        jobCardId,
        workshopType: jobCard.workshopType,
        itemDescription: cleanText(data.itemDescription, "Scrap item description", 500, true)!,
        quantity: cleanNumber(data.quantity ?? 1, "Scrap quantity", { min: 0.001, max: 100000 })!,
        unit: cleanText(data.unit, "Scrap unit", 50) || (jobCard.workshopType === "bike" ? "pcs" : "kg"),
        customerKept: Boolean(data.customerKept),
        status: data.customerKept ? "disposed" : "recorded",
        disposalNotes: data.customerKept ? "Customer retained replaced parts upon delivery." : null,
      },
    });

    return scrap;
  }

  /**
   * Scrap Return to Store: Handover to Storekeeper and entry in Scrap Register
   */
  static async returnScrapToStore(scrapId: string, storeKeeperName = "Store Keeper") {
    const scrap = await prisma.workshopScrapItem.findUnique({ where: { id: scrapId } });
    if (!scrap) throw new Error("Scrap record not found");

    if (scrap.customerKept) {
      throw new Error("This scrap item was retained by the customer.");
    }

    const updated = await prisma.workshopScrapItem.update({
      where: { id: scrapId },
      data: {
        returnedToStore: true,
        returnedToStoreAt: new Date(),
        storeKeeperName,
        status: "in_store",
      },
    });

    return updated;
  }

  /**
   * Scrap Disposal / Sale: Sold or disposed with Manager Approval, posting scrap income to accounts
   */
  static async disposeOrSellScrap(
    scrapId: string,
    data: {
      saleAmount?: number;
      disposalNotes?: string;
      actionType: "sold" | "disposed";
    },
    managerName = "Workshop Manager"
  ) {
    const scrap = await prisma.workshopScrapItem.findUnique({
      where: { id: scrapId },
      include: { jobCard: true },
    });
    if (!scrap) throw new Error("Scrap record not found");

    // A sold/disposed item can never be sold again: there was NO status
    // check here, so the same scrap could be re-sold repeatedly.
    if (scrap.status === "sold" || scrap.status === "disposed") {
      throw new Error(`Scrap item '${scrap.itemDescription}' is already ${scrap.status}.`);
    }
    if (scrap.customerKept) {
      throw new Error("This scrap item was retained by the customer and cannot be sold or disposed.");
    }

    if (data.actionType !== "sold" && data.actionType !== "disposed") {
      throw new Error("actionType must be 'sold' or 'disposed'.");
    }
    const saleAmount = cleanNumber(data.saleAmount ?? 0, "Sale amount", { min: 0, max: 10000000 }) ?? 0;
    cleanText(data.disposalNotes, "Disposal notes", 1000);

    // Status flip + GL in ONE transaction, and GL failures PROPAGATE.
    // Previously the journal was posted outside any transaction inside a
    // try/catch that swallowed errors — and the income lookup
    // (code 42100 / 4200 / name contains "Other Income") resolved to the
    // level-2 GROUP account "Other Income" (code 42), which the posting
    // engine rejects as a non-leaf. Net effect: EVERY scrap sale flipped
    // the item to "sold" with journalEntryId null and posted NO income at
    // all, silently. The income side now resolves through the
    // `other_income` account mapping (a real level-4 revenue leaf), the
    // cash side through `pos_sale_cash`, and the post carries an
    // idempotency key so a retry can never double-post.
    const updated = await prisma.$transaction(async (tx) => {
      const flipped = await tx.workshopScrapItem.updateMany({
        where: { id: scrapId, status: { notIn: ["sold", "disposed"] } },
        data: {
          status: data.actionType === "sold" ? "sold" : "disposed",
          disposalValue: saleAmount,
          disposalNotes: data.disposalNotes?.trim() || null,
          disposedAt: new Date(),
          disposedBy: managerName,
          approvedBy: managerName,
        },
      });
      if (flipped.count === 0) {
        throw new Error(`Scrap item '${scrap.itemDescription}' was already sold or disposed.`);
      }

      let journalId: string | null = null;
      if (data.actionType === "sold" && saleAmount > 0) {
        const cashAccount = await AccountMappingService.resolveAccount({
          transactionType: "pos_sale_cash",
          prismaClient: tx,
        });
        const scrapIncomeAccount = await AccountMappingService.resolveAccount({
          transactionType: "other_income",
          prismaClient: tx,
        });
        const journal = await AccountsPostingService.post({
          memo: `Workshop Scrap Sale (${scrap.workshopType.toUpperCase()} Job #${scrap.jobCard.jobNumber}): ${scrap.itemDescription} (${scrap.quantity} ${scrap.unit})`,
          refType: "scrap_sale",
          refId: scrap.id,
          idempotencyKey: `scrap_sale:${scrap.id}`,
          postedBy: managerName,
          lines: [
            { accountId: cashAccount.id, debit: saleAmount, credit: 0 },
            { accountId: scrapIncomeAccount.id, debit: 0, credit: saleAmount },
          ],
          tx,
        });
        journalId = journal.id;
        await tx.workshopScrapItem.update({
          where: { id: scrapId },
          data: { journalEntryId: journalId },
        });
      }
      return tx.workshopScrapItem.findUnique({ where: { id: scrapId } });
    }, { maxWait: 10000, timeout: 30000 });

    return updated;
  }

  /**
   * Step 10: Final Check & Close (Responsible: Workshop Manager)
   * Hard Controls:
   * 1. A Job Card cannot be closed until all unused / returnable material is reconciled.
   * 2. Must be in Completed status.
   */
  static async closeJobCard(
    jobCardId: string,
    data?: { closeNotes?: string; deliveryStatus?: string; deliveredTo?: string },
    managerName = "Workshop Manager"
  ) {
    const jobCard = await prisma.workshopJobCard.findUnique({
      where: { id: jobCardId },
      include: {
        requisitions: true,
        scrapItems: true,
        toolIssues: { where: { status: "issued" } },
      },
    });

    if (!jobCard) throw new Error("Workshop Job Card not found");

    if (jobCard.status === "Closed") {
      throw new Error(`Job Card #${jobCard.jobNumber} is already closed.`);
    }

    if (jobCard.status !== "Completed") {
      throw new Error(
        `Job Card must be marked "Completed" by the technician before manager closure. Current status is "${jobCard.status}".`
      );
    }

    // Check 1: Tool issues must be returned
    if (jobCard.toolIssues && jobCard.toolIssues.length > 0) {
      throw new Error(
        `Cannot close Job Card: ${jobCard.toolIssues.length} workshop tool(s) are still checked out to this job. All tools must be returned to Store first.`
      );
    }

    // Check 2: All material requests must be fully accounted for
    const pendingRequests = jobCard.requisitions.filter((r) => r.status === "requested");
    if (pendingRequests.length > 0) {
      throw new Error(
        `Cannot close Job Card: ${pendingRequests.length} material requisition(s) are pending at Store. Fulfill or cancel them first.`
      );
    }

    const updated = await prisma.workshopJobCard.update({
      where: { id: jobCardId },
      data: {
        status: "Closed",
        closedAt: new Date(),
        closedBy: managerName,
        closeNotes: data?.closeNotes?.trim() || "Work and material reconciliation verified.",
        deliveryStatus: data?.deliveryStatus || "ready_for_delivery",
        deliveredAt: data?.deliveryStatus === "delivered" ? new Date() : null,
        deliveredTo: data?.deliveredTo?.trim() || null,
        statusLogs: {
          create: {
            fromStatus: jobCard.status,
            toStatus: "Closed",
            changedBy: managerName,
            notes: `Final check completed, material reconciled, Job Card closed by ${managerName}.`,
          },
        },
      },
    });

    return updated;
  }

  /**
   * Helper: Recalculate material and job cost
   */
  private static async recalculateJobCost(jobCardId: string) {
    const requisitions = await prisma.workshopMaterialRequisition.findMany({
      where: { jobCardId },
    });

    const totalMaterialCost = Math.round(
      requisitions.reduce((sum, r) => sum + (r.totalCost || 0), 0) * 100
    ) / 100;

    const job = await prisma.workshopJobCard.findUnique({ where: { id: jobCardId } });
    const labourCost = job?.totalLabourCost || 0;
    const totalJobCost = Math.round((totalMaterialCost + labourCost) * 100) / 100;

    await prisma.workshopJobCard.update({
      where: { id: jobCardId },
      data: {
        totalMaterialCost,
        totalJobCost,
      },
    });
  }

  // ==========================================================================
  // WORKSHOP TOOLS MANAGEMENT
  // ==========================================================================

  static async listTools(workshopType?: string) {
    const where: any = {};
    if (workshopType && workshopType !== "all") {
      where.OR = [{ workshopType }, { workshopType: "general" }];
    }

    return await prisma.workshopTool.findMany({
      where,
      include: {
        issues: {
          where: { status: "issued" },
          include: { jobCard: true },
        },
      },
      orderBy: { toolCode: "asc" },
    });
  }

  static async createTool(data: {
    toolCode: string;
    name: string;
    category: string;
    workshopType: string;
    totalQuantity: number;
    location?: string;
  }) {
    const toolCode = cleanText(data.toolCode, "Tool code", 100, true)!.toUpperCase();
    const name = cleanText(data.name, "Tool name", 200, true)!;
    const category = cleanText(data.category, "Tool category", 100, true)!;
    const workshopType = data.workshopType || "general";
    if (!["bike", "hvac", "general"].includes(workshopType)) {
      throw new Error("workshopType must be 'bike', 'hvac' or 'general'.");
    }
    const totalQuantity = cleanNumber(data.totalQuantity, "Total quantity", { min: 1, max: 100000, integer: true });
    if (totalQuantity === null) throw new Error("Total quantity is required.");
    const existing = await prisma.workshopTool.findUnique({ where: { toolCode }, select: { id: true } });
    if (existing) throw new Error(`Tool code '${toolCode}' already exists in the register. Use a different code.`);
    try {
      return await prisma.workshopTool.create({
        data: {
          toolCode,
          name,
          category,
          workshopType,
          totalQuantity,
          availableQuantity: totalQuantity,
          location: cleanText(data.location, "Location", 200),
          condition: "Operational",
        },
      });
    } catch (err: any) {
      if (err?.code === "P2002") throw new Error(`Tool code '${toolCode}' already exists in the register. Use a different code.`);
      throw err;
    }
  }

  static async issueTool(data: {
    toolId: string;
    staffId?: string;
    staffName: string;
    jobCardId?: string;
    quantity: number;
    expectedReturnDate?: Date;
    notes?: string;
    issuedBy: string;
  }) {
    const tool = await prisma.workshopTool.findUnique({ where: { id: data.toolId } });
    if (!tool) throw new Error("Tool not found");
    cleanText(data.staffName, "Staff name", 200, true);
    cleanText(data.notes, "Notes", 1000);
    if (data.expectedReturnDate && Number.isNaN(new Date(data.expectedReturnDate).getTime())) {
      throw new Error("Expected return date is not a valid date.");
    }
    if (data.jobCardId) {
      const card = await prisma.workshopJobCard.findUnique({ where: { id: data.jobCardId }, select: { id: true } });
      if (!card) throw new Error("Workshop Job Card not found.");
    }
    const qty = cleanNumber(data.quantity, "Issue quantity", { min: 1, max: 100000, integer: true });
    if (qty === null) throw new Error("Issue quantity is required.");

    const issue = await prisma.$transaction(async (tx) => {
      // Atomic stock claim (pass4 13 P1): concurrent issues of the last
      // unit both succeeded on the stale availableQuantity read.
      const claimed = await tx.workshopTool.updateMany({
        where: { id: data.toolId, availableQuantity: { gte: qty } },
        data: { availableQuantity: { decrement: qty } },
      });
      if (claimed.count === 0) {
        const fresh = await tx.workshopTool.findUnique({ where: { id: data.toolId }, select: { availableQuantity: true } });
        throw new Error(
          `Insufficient tool quantity available. Available: ${fresh?.availableQuantity ?? 0}, Requested: ${qty}`
        );
      }

      return await tx.workshopToolIssue.create({
        data: {
          toolId: data.toolId,
          jobCardId: data.jobCardId || null,
          staffId: data.staffId || null,
          staffName: data.staffName.trim(),
          quantity: qty,
          issuedBy: data.issuedBy,
          expectedReturnDate: data.expectedReturnDate || null,
          notes: data.notes?.trim() || null,
          status: "issued",
        },
      });
    });

    return issue;
  }

  static async returnTool(
    issueId: string,
    data: {
      returnCondition: "Operational" | "Damaged" | "Under Repair" | "Lost";
      notes?: string;
      returnedBy: string;
    }
  ) {
    const issue = await prisma.workshopToolIssue.findUnique({
      where: { id: issueId },
      include: { tool: true },
    });
    if (!issue) throw new Error("Tool issue record not found");

    if (issue.status !== "issued") {
      throw new Error("This tool issue is already marked returned or closed.");
    }
    if (!["Operational", "Damaged", "Under Repair", "Lost"].includes(data.returnCondition)) {
      throw new Error("Return condition must be Operational, Damaged, Under Repair or Lost.");
    }
    cleanText(data.notes, "Notes", 1000);

    const updated = await prisma.$transaction(async (tx) => {
      // Claim the return first so a concurrent double-return cannot
      // increment availableQuantity twice.
      const claimed = await tx.workshopToolIssue.updateMany({
        where: { id: issueId, status: "issued" },
        data: {
          status: data.returnCondition === "Operational" ? "returned" : (data.returnCondition.toLowerCase() as any),
          returnedAt: new Date(),
          returnedBy: data.returnedBy,
          returnCondition: data.returnCondition,
          notes: data.notes?.trim() || issue.notes,
        },
      });
      if (claimed.count === 0) throw new Error("This tool issue is already marked returned or closed.");
      const isAvailableAgain = data.returnCondition === "Operational";
      await tx.workshopTool.update({
        where: { id: issue.toolId },
        data: {
          availableQuantity: isAvailableAgain ? { increment: issue.quantity } : undefined,
          condition: data.returnCondition,
          conditionNotes: data.notes?.trim() || null,
        },
      });
      return tx.workshopToolIssue.findUnique({ where: { id: issueId } });
    });

    return updated;
  }

  static async recordToolAudit(data: {
    workshopType: string;
    auditMonth: string;
    countedBy: string;
    verifiedBy?: string;
    totalToolsCounted: number;
    discrepancyCount: number;
    notes?: string;
  }) {
    if (!["bike", "hvac", "general"].includes(data.workshopType)) {
      throw new Error("workshopType must be 'bike', 'hvac' or 'general'.");
    }
    const auditMonth = cleanText(data.auditMonth, "Audit month", 20, true)!;
    if (!/^\d{4}-\d{2}$/.test(auditMonth)) throw new Error("Audit month must be YYYY-MM.");
    return await prisma.workshopToolCount.create({
      data: {
        auditMonth,
        workshopType: data.workshopType,
        countedBy: data.countedBy,
        verifiedBy: cleanText(data.verifiedBy, "Verified by", 200),
        totalToolsCounted: cleanNumber(data.totalToolsCounted, "Total tools counted", { min: 0, max: 1000000, integer: true }) ?? 0,
        discrepancyCount: cleanNumber(data.discrepancyCount, "Discrepancy count", { min: 0, max: 1000000, integer: true }) ?? 0,
        notes: cleanText(data.notes, "Notes", 1000),
        status: "completed",
      },
    });
  }

  // ==========================================================================
  // 8 WORKSHOP ENTERPRISE REPORTS
  // ==========================================================================

  static async getReports(
    reportType:
      | "bike_history"
      | "hvac_history"
      | "mechanic_productivity"
      | "job_costing"
      | "material_flow"
      | "pending_jobs"
      | "tools_report"
      | "scrap_report",
    params?: { workshopType?: string; search?: string; startDate?: Date; endDate?: Date }
  ) {
    switch (reportType) {
      case "bike_history": {
        const where: any = { workshopType: "bike" };
        if (params?.search) {
          where.OR = [
            { bikeRegNo: { contains: params.search, mode: "insensitive" } },
            { chassisNumber: { contains: params.search, mode: "insensitive" } },
            { customerName: { contains: params.search, mode: "insensitive" } },
          ];
        }
        return await prisma.workshopJobCard.findMany({
          where,
          include: { requisitions: true, scrapItems: true },
          orderBy: { createdAt: "desc" },
        });
      }

      case "hvac_history": {
        const where: any = { workshopType: "hvac" };
        if (params?.search) {
          where.OR = [
            { serialNumber: { contains: params.search, mode: "insensitive" } },
            { brandModel: { contains: params.search, mode: "insensitive" } },
            { customerSite: { contains: params.search, mode: "insensitive" } },
          ];
        }
        return await prisma.workshopJobCard.findMany({
          where,
          include: { requisitions: true, scrapItems: true },
          orderBy: { createdAt: "desc" },
        });
      }

      case "mechanic_productivity": {
        const jobs = await prisma.workshopJobCard.findMany({
          where: params?.workshopType ? { workshopType: params.workshopType } : {},
          include: { requisitions: true },
        });

        const staffMap: Record<string, any> = {};
        for (const j of jobs) {
          const staff = j.assignedStaffName || "Unassigned";
          if (!staffMap[staff]) {
            staffMap[staff] = {
              staffName: staff,
              role: j.assignedStaffRole || "technician",
              totalJobs: 0,
              completedJobs: 0,
              inProgressJobs: 0,
              totalEstHours: 0,
              totalMaterialCost: 0,
            };
          }
          staffMap[staff].totalJobs++;
          if (j.status === "Completed" || j.status === "Closed") staffMap[staff].completedJobs++;
          if (j.status === "In Progress" || j.status === "Assigned") staffMap[staff].inProgressJobs++;
          staffMap[staff].totalEstHours += j.estimatedHours || 0;
          staffMap[staff].totalMaterialCost += j.totalMaterialCost || 0;
        }

        return Object.values(staffMap);
      }

      case "job_costing": {
        return await prisma.workshopJobCard.findMany({
          where: params?.workshopType ? { workshopType: params.workshopType } : {},
          select: {
            id: true,
            jobNumber: true,
            workshopType: true,
            status: true,
            bikeRegNo: true,
            serialNumber: true,
            brandModel: true,
            customerName: true,
            totalMaterialCost: true,
            totalLabourCost: true,
            totalJobCost: true,
            createdAt: true,
            closedAt: true,
          },
          orderBy: { createdAt: "desc" },
        });
      }

      case "material_flow": {
        return await prisma.workshopMaterialRequisition.findMany({
          where: params?.workshopType ? { jobCard: { workshopType: params.workshopType } } : {},
          include: { jobCard: true, product: true },
          orderBy: { createdAt: "desc" },
        });
      }

      case "pending_jobs": {
        return await prisma.workshopJobCard.findMany({
          where: {
            status: { notIn: ["Closed", "Rejected"] },
            ...(params?.workshopType ? { workshopType: params.workshopType } : {}),
          },
          include: { requisitions: true },
          orderBy: { createdAt: "asc" },
        });
      }

      case "tools_report": {
        const tools = await prisma.workshopTool.findMany({
          where: params?.workshopType ? { OR: [{ workshopType: params.workshopType }, { workshopType: "general" }] } : {},
          include: { issues: { where: { status: "issued" } } },
        });
        return tools;
      }

      case "scrap_report": {
        return await prisma.workshopScrapItem.findMany({
          where: params?.workshopType ? { workshopType: params.workshopType } : {},
          include: { jobCard: true },
          orderBy: { createdAt: "desc" },
        });
      }

      default:
        throw new Error(`Unknown report type: ${reportType}`);
    }
  }
}
