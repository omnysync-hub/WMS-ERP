import { isJobPhotoRef, jobPhotoRefExists, readJobPhotoMeta, sniffImageMime } from "@/lib/jobPhotos";
import {
  isExternalPhotoUrl,
  jobLineError,
  jobPaymentError,
  jobQuantityError,
  MAX_JOB_PAYMENT,
  MAX_JOB_UNIT_RATE,
} from "@/lib/jobInputValidation";
import { isServiceItem } from "@/lib/utils";
import { loadExpenseCategoryAccounts } from "@/lib/expenseCategoryAccount";
import { AutoExpenseService } from "@/lib/services/AutoExpenseService";
import { goodsShareOfItems, isGoodsLine, jobRevenueRole } from "@/lib/jobRevenue";
import { prisma } from "../prisma";
import { AccountsPostingService } from "./AccountsPostingService";
import { AccountMappingService } from "./AccountMappingService";
import { InventoryService } from "./InventoryService";
import { SubLedgerService } from "./SubLedgerService";
import { CustomerReceiptService, type ReceiptMode } from "./CustomerReceiptService";
import { DocumentSequenceService } from "./DocumentSequenceService";
import { MobilePushService } from "./MobilePushService";
import { AuditService } from "./AuditService";
import { TaxSettingsService } from "../tax/TaxSettingsService";
import {
  getDepositIntoPostingMode,
  getMisplacedOnFinalizedAllowed,
  getMisplacedRecoveryAccountCode,
} from "@/lib/behaviourSettings";
import { computeTax, jobTaxRate } from "../tax/taxConfig";
import { Prisma } from "@prisma/client";
import type { TaxComponent } from "../tax/taxConfig";
import {
  JOB_REASSIGNABLE_STATUSES,
  canAddServiceOrItem,
  canChangeTechnician,
  isPreStartStatus,
  isJobCompleted,
  isJobClearanceEligible,
  isReassignableStatus,
  jobStageLabel,
} from "../jobStatus";

/** Interactive transaction options: remote Postgres (Vercel) needs more than Prisma's 5s default. */
const TX_OPTS = { maxWait: 10000, timeout: 30000 } as const;

/**
 * Relation whitelists for job payloads that leave the API (deep audit
 * 2026-12-16, jobs J-06): mutation/queue responses used
 * `assignedTechnician: true, customer: true`, shipping the full Employee
 * row (salary, CNIC, bank, faceEmbedding, mobilePasswordHash, live
 * lat/lng) and the full Customer row (CNIC, NTN, credit limit) to
 * whoever performed the action. These selects carry only what the ERP
 * and field app render from those responses.
 */
const JOB_CUSTOMER_SELECT = {
  id: true,
  name: true,
  phone: true,
  email: true,
  addressText: true,
  lat: true,
  lng: true,
  // TaxSettingsService.forJob reads customer.taxExempt off job rows.
  taxExempt: true,
} as const;
const JOB_TECHNICIAN_SELECT = {
  id: true,
  name: true,
  phone: true,
  designation: true,
  department: true,
  role: true,
  status: true,
  active: true,
} as const;

/**
 * Tax fields stored on an invoice when it is raised. A split invoice (services + goods rates) keeps
 * every rate in `taxBreakdown`, so re-finalizing re-uses exactly those rates.
 */
function invoiceTaxSnapshot(
  taxRes: { rate?: { code: string; name: string } | null; ratePercent?: number; inclusive?: boolean; components?: TaxComponent[] } | null | undefined,
  taxAmount: number
) {
  if (!(taxAmount > 0) || !taxRes) {
    return { taxCode: null, taxName: null, taxRate: 0, taxInclusive: false, taxBreakdown: Prisma.DbNull };
  }
  const split = taxRes.components && taxRes.components.length > 0 ? taxRes.components : null;
  return {
    taxCode: taxRes.rate?.code ?? split?.[0]?.code ?? null,
    taxName: split ? split.map((c) => `${c.name} ${c.ratePercent}%`).join(" + ") : taxRes.rate?.name ?? null,
    taxRate: split ? split.find((c) => c.part === "services")?.ratePercent ?? split[0].ratePercent : taxRes.ratePercent ?? 0,
    taxInclusive: Boolean(taxRes.inclusive),
    taxBreakdown: split ? (split as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
  };
}

/** Settlement money-movement JE ref types (vault Dr / AR Cr and their adjustments). */
const SETTLEMENT_GL_REF_TYPES = [
  "settlement_collection",
  "settlement_handover",
  "settlement_adjustment",
];

/** Technician-declared collection not yet confirmed / GL-posted by the accountant. */
export function isFieldReportedSettlement(s: {
  status?: string | null;
  settledBy?: string | null;
  accountantReceivedAt?: Date | string | null;
}): boolean {
  if (s.status === "field_reported") return true;
  // Legacy rows (before the status column) created by completeJob
  return (
    (s.status === undefined || s.status === null || s.status === "posted") &&
    /\(field app/i.test(s.settledBy || "") &&
    !s.accountantReceivedAt
  );
}

/** Actual-qty sanity cap (pass5-02 P5-9): 99 vs planned 2 inflated the
 *  bill 49.5x with no approval. Genuine over-consumption stays allowed
 *  up to max(10x planned, planned + 50); beyond that the line is almost
 *  certainly a typing error or extra work that must be added as its
 *  own service line / approved, not silently billed. */
function actualQtyCapError(
  item: { description?: string | null; quantityPlanned?: number | null },
  quantity: number
): string | null {
  const planned = Number(item.quantityPlanned) || 0;
  if (planned <= 0) return null;
  const cap = Math.max(planned * 10, planned + 50);
  if (quantity > cap) {
    return `Actual quantity ${quantity} for '${item.description || "item"}' is far above the planned ${planned} (max ${cap} without approval). Correct the quantity, or add the extra work as a separate service line.`;
  }
  return null;
}

export class JobsService {
  /**
   * Per-job mutation lock (pass4 fix-B): serialises the money/status
   * doors that read-then-write a job (finalize, add/remove service,
   * discount apply/decide, rate decide, set-billing, FOC payment,
   * send-back, custom invoice) so two concurrent doors cannot both
   * pass their status checks on a stale read. Lock order everywhere:
   * job_mutation first, then job_billing / foc_payment.
   */
  private static async lockJobMutation(tx: Prisma.TransactionClient, jobId: string) {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `job_mutation:${jobId}`);
  }

  /**
   * Log transition immutably to JobStatusHistory and persist an audit rollback snapshot.
   */
  static async logStatusChange(
    jobId: string,
    fromStatus: string,
    toStatus: string,
    changedBy: string,
    meta?: Record<string, any>
  ) {
    const history = await prisma.jobStatusHistory.create({
      data: {
        jobId,
        fromStatus,
        toStatus,
        changedBy,
        metaJson: meta ? JSON.stringify(meta) : null,
      },
    });

    // Automatically record to Audit Trail & Reversible Rollback Engine
    try {
      const job = await prisma.job.findUnique({
        where: { id: jobId },
        select: {
          id: true,
          jobNumber: true,
          assignedTechnicianId: true,
          discountAmount: true,
          discountReason: true,
          finalizedAt: true,
          verifiedAt: true,
          qualityFlag: true,
          remarks: true,
        },
      });

      if (job) {
        await AuditService.recordCrudAction({
          actorName: changedBy || "System",
          actorRole: "user",
          entityType: "Job",
          entityId: jobId,
          entityNumber: job.jobNumber,
          actionType: "STATUS_CHANGE",
          description: `Work Order ${job.jobNumber} status transition: ${fromStatus} → ${toStatus}${
            meta?.action ? ` (${meta.action})` : ""
          }`,
          stateBefore: {
            status: fromStatus,
            assignedTechnicianId: meta?.previousTechnicianId || job.assignedTechnicianId,
            discountAmount: job.discountAmount,
            discountReason: job.discountReason,
            qualityFlag: job.qualityFlag,
            meta,
          },
          stateAfter: {
            status: toStatus,
            assignedTechnicianId: meta?.assignedTechnicianId || job.assignedTechnicianId,
            discountAmount: job.discountAmount,
            discountReason: job.discountReason,
            qualityFlag: job.qualityFlag,
            meta,
          },
          metadata: meta,
          canRollback: true,
        });
      }
    } catch (err) {
      console.error("[JobsService] Failed recording audit rollback for status change:", err);
    }

    return history;
  }

  /**
   * Transition job to Assigned
   */
  /**
   * Verify that technician(s) exist before assigning them.
   *
   * Presence is deliberately NOT checked here. Since the client's
   * 2026-12-09 ask, today's attendance (biometric machine + app, via the
   * unified layer) is shown to the assigner on every assign surface —
   * present, check-in time, and source — as information to pick by.
   * Assignment itself is never blocked by absence: a technician who has
   * not punched in yet can still be assigned (they may be on their way),
   * so this guard validates existence only. (This replaces the former
   * checked-in assertion, which read app punches only and rejected
   * machine-only technicians outright.)
   */
  static async assertTechniciansExist(technicianIds: string[]) {
    const ids = Array.from(new Set(technicianIds.filter(Boolean)));
    if (ids.length === 0) return;

    const employees = await prisma.employee.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        active: true,
        status: true,
        role: true,
        designation: true,
        department: true,
      },
    });

    const found = new Set(employees.map((e) => e.id));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new Error(`Cannot assign job: technician not found (${missing.join(", ")}).`);
    }
    // Inactive employees cannot take new work (Jobs QA 2026-12-14): an
    // active=false technician was assignable and got the dispatch push.
    // Presence/absence is still NOT checked (see above) — only the HR
    // active flag and terminal employment statuses block assignment.
    const inactive = employees.filter(
      (e) => e.active === false || /^(inactive|terminated)$/i.test(String(e.status || ""))
    );
    if (inactive.length > 0) {
      throw new Error(
        `Cannot assign job: technician is inactive (${inactive
          .map((e) => e.name || e.id)
          .join(", ")}). Reactivate the employee in HR before assigning work.`
      );
    }
    // Assignable = field staff (deep audit 2026-12-16, jobs J-10): an
    // accountant-role employee could be assigned as a job technician.
    // The rule mirrors the /api/technicians picker exactly — technician
    // role, a technician designation, or the Operations department — so
    // everyone the UI offers stays assignable and nobody else is.
    const notFieldStaff = employees.filter(
      (e) =>
        !(
          String(e.role || "").toLowerCase() === "technician" ||
          String(e.designation || "").toLowerCase().includes("technician") ||
          String(e.department || "").toLowerCase() === "operations"
        )
    );
    if (notFieldStaff.length > 0) {
      throw new Error(
        `Cannot assign job: ${notFieldStaff
          .map((e) => `${e.name || e.id} (${e.role || "no role"})`)
          .join(", ")} is not a technician. Only field staff (technician role/designation or Operations department) can be assigned to jobs.`
      );
    }
  }

  static async assignTechnician(jobId: string, technicianId: string, assignedBy: string) {
    await this.assertTechniciansExist([technicianId]);
    const job = await prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new Error("Job not found");

    if (job.finalizedAt) {
      throw new Error("Job is finalized and locked. Edits are rejected.");
    }
    if (!canChangeTechnician(job)) {
      throw new Error(
        `Cannot assign a technician to a job in status '${job.status}'. Assignment is only allowed before start (Created/Assigned) or via reassign mid-job (${JOB_REASSIGNABLE_STATUSES.join("/")}).`
      );
    }

    // If a technician is already assigned and is being changed to a new technician:
    // Create a new successor job for the new technician, and end the old job with intact history
    if (job.assignedTechnicianId && job.assignedTechnicianId !== technicianId) {
      return await this.reassignTechnician(jobId, technicianId, assignedBy, {
        copyItems: true,
        notes: `Technician changed by ${assignedBy}`,
      });
    }

    // Status-scoped write: if the job moved since the read above (cancel,
    // finalize, another assignment), fail instead of overwriting that change.
    const claimed = await prisma.job.updateMany({
      where: { id: jobId, status: job.status, finalizedAt: null },
      data: {
        assignedTechnicianId: technicianId,
        status: job.status === "Created" || !job.assignedTechnicianId ? "Assigned" : job.status,
      },
    });
    if (claimed.count === 0) {
      throw new Error("Job changed while the technician was being assigned. Refresh and retry.");
    }
    const updated = (await prisma.job.findUnique({
      where: { id: jobId },
      include: { assignedTechnician: { select: JOB_TECHNICIAN_SELECT }, customer: { select: JOB_CUSTOMER_SELECT }, assignments: true },
    })) as any;

    await prisma.jobAssignment.upsert({
      where: { jobId_technicianId: { jobId, technicianId } },
      create: {
        jobId,
        technicianId,
        role: "primary",
        status: "Assigned",
        assignedBy,
      },
      update: {
        role: "primary",
        status: "Assigned",
        assignedBy,
        acceptedAt: null,
      },
    });

    // Demote any other primary assignments on this job
    await prisma.jobAssignment.updateMany({
      where: { jobId, technicianId: { not: technicianId }, role: "primary", status: { not: "Removed" } },
      data: { role: "assistant" },
    });

    await this.logStatusChange(jobId, job.status, updated.status, assignedBy, {
      assignedTechnicianId: technicianId,
      action: "assign_technician",
    });

    try {
      await MobilePushService.sendAppRequest({
        recipientId: technicianId,
        senderName: assignedBy,
        senderRole: "dispatcher",
        type: "JOB_DISPATCH",
        title: `New job — ${updated.jobNumber}`,
        body: `${updated.customer?.name || "Customer"} · ${updated.jobType}. Tap to accept.`,
        priority: "high",
        actionRequired: true,
        payload: {
          jobId: updated.id,
          jobNumber: updated.jobNumber,
          customerName: updated.customer?.name,
          customerPhone: updated.customer?.phone,
          addressText: updated.customer?.addressText,
          lat: updated.customer?.lat,
          lng: updated.customer?.lng,
          jobType: updated.jobType,
          remarks: updated.remarks,
        },
      });
    } catch (e) {
      console.error("[JobsService] Failed to dispatch mobile push for job assignment:", e);
    }

    return updated;
  }

  /** Notify technician when a job is created already assigned to them. */
  static async notifyJobAssignedIfNeeded(
    job: {
      id: string;
      jobNumber: string;
      jobType: string;
      assignedTechnicianId: string | null;
      customer?: { name?: string | null; phone?: string | null; addressText?: string | null; lat?: number | null; lng?: number | null } | null;
      remarks?: string | null;
    },
    assignedBy = "Dispatcher"
  ) {
    if (!job.assignedTechnicianId) return;
    try {
      await MobilePushService.sendAppRequest({
        recipientId: job.assignedTechnicianId,
        senderName: assignedBy,
        senderRole: "dispatcher",
        type: "JOB_DISPATCH",
        title: `New job — ${job.jobNumber}`,
        body: `${job.customer?.name || "Customer"} · ${job.jobType}. Tap to accept.`,
        priority: "high",
        actionRequired: true,
        payload: {
          jobId: job.id,
          jobNumber: job.jobNumber,
          customerName: job.customer?.name,
          jobType: job.jobType,
        },
      });
    } catch (e) {
      console.error("[JobsService] Failed to notify on job create:", e);
    }
  }

  /**
   * Technician accepts job
   */
  static async acceptJob(jobId: string, technicianId: string) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { assignments: true },
    });
    if (!job) throw new Error("Job not found");
    if (job.status === "TechnicianReassigned") {
      throw new Error("This job was reassigned to another work order. Open the successor job instead.");
    }

    const isPrimary = job.assignedTechnicianId === technicianId;
    const assignment = (job.assignments || []).find(
      (a) => a.technicianId === technicianId && a.status !== "Removed"
    );
    if (!isPrimary && !assignment) {
      throw new Error("You are not assigned to this job.");
    }
    const isPrimaryAcceptor = isPrimary || assignment?.role === "primary" || !job.assignedTechnicianId;
    if (isPrimaryAcceptor) {
      if (job.status !== "Assigned") {
        throw new Error(`Cannot accept job with status '${job.status}'. Must be 'Assigned'.`);
      }
    } else if (!["Assigned", "Accepted", "InProgress", "Paused"].includes(job.status)) {
      // Assistant accept (deep audit 2026-12-16, jobs J-09): the status
      // gate used to run before the assistant branch, so once the
      // primary accepted (job -> Accepted) an assistant could never
      // record acceptance. Assistants may accept while the job is
      // active; only their assignment row changes.
      throw new Error(
        `Cannot accept job with status '${job.status}'. Assistant acceptance is only open while the job is active.`
      );
    }

    // Primary accept moves job to Accepted; assistant accept only updates their assignment row
    let updated = job;
    if (isPrimaryAcceptor) {
      // Status-scoped claim: a concurrent cancel/reassign that moved the job
      // out of Assigned wins; this accept then fails instead of overwriting it.
      const claimed = await prisma.job.updateMany({
        where: { id: jobId, status: "Assigned" },
        data: {
          status: "Accepted",
          assignedTechnicianId: job.assignedTechnicianId || technicianId,
        },
      });
      if (claimed.count === 0) {
        throw new Error("Job is no longer 'Assigned' (it changed while you were accepting). Refresh and retry.");
      }
      updated = (await prisma.job.findUnique({
        where: { id: jobId },
        include: { assignments: true, assignedTechnician: { select: JOB_TECHNICIAN_SELECT }, customer: { select: JOB_CUSTOMER_SELECT }, items: true },
      })) as any;
      await this.logStatusChange(jobId, "Assigned", "Accepted", technicianId);
    } else {
      await this.logStatusChange(jobId, job.status, job.status, technicianId, {
        action: "assistant_accepted",
        technicianId,
      });
      updated = (await prisma.job.findUnique({
        where: { id: jobId },
        include: { assignments: true, assignedTechnician: { select: JOB_TECHNICIAN_SELECT }, customer: { select: JOB_CUSTOMER_SELECT }, items: true },
      })) as any;
    }

    await prisma.jobAssignment.upsert({
      where: { jobId_technicianId: { jobId, technicianId } },
      create: {
        jobId,
        technicianId,
        role: isPrimary || assignment?.role === "primary" ? "primary" : "assistant",
        status: "Accepted",
        assignedBy: "self-accept",
        acceptedAt: new Date(),
      },
      update: {
        status: "Accepted",
        acceptedAt: new Date(),
      },
    });

    return updated;
  }

  /**
   * Batch-accept multiple Assigned jobs for one technician (mobile multi-select).
   */
  static async acceptJobs(jobIds: string[], technicianId: string) {
    if (!Array.isArray(jobIds) || jobIds.length === 0) {
      throw new Error("jobIds required");
    }
    const results: { jobId: string; ok: boolean; error?: string; job?: any }[] = [];
    for (const jobId of jobIds) {
      try {
        const job = await this.acceptJob(jobId, technicianId);
        results.push({ jobId, ok: true, job });
      } catch (e: any) {
        results.push({ jobId, ok: false, error: e?.message || "Failed" });
      }
    }
    return {
      accepted: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
  }

  /**
   * Assign multiple technicians to one job. First id (or primaryTechnicianId) becomes primary
   * and is mirrored onto Job.assignedTechnicianId for backward compatibility.
   */
  static async assignTechnicians(
    jobId: string,
    technicianIds: string[],
    assignedBy: string,
    primaryTechnicianId?: string
  ) {
    const job = await prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new Error("Job not found");
    if (job.finalizedAt) throw new Error("Job is finalized and locked.");
    if (job.status === "TechnicianReassigned") {
      throw new Error("Cannot assign technicians to a reassigned (closed) job.");
    }
    if (!canChangeTechnician(job)) {
      throw new Error(
        `Cannot change technicians on a job in status '${job.status}'. Allowed before start (Created/Assigned) or mid-job (${JOB_REASSIGNABLE_STATUSES.join("/")}).`
      );
    }
    const ids = Array.from(new Set((technicianIds || []).filter(Boolean)));
    if (ids.length === 0) throw new Error("At least one technicianId is required");
    await this.assertTechniciansExist(ids);

    const primaryId = primaryTechnicianId && ids.includes(primaryTechnicianId) ? primaryTechnicianId : ids[0];
    // If primary technician is already assigned and is being changed to another technician:
    // Create a new successor job for the new crew, and end the old job with intact history
    if (job.assignedTechnicianId && primaryId !== job.assignedTechnicianId) {
      const assistantIds = ids.filter((id) => id !== primaryId);
      return await this.reassignTechnician(jobId, primaryId, assignedBy, {
        copyItems: true,
        notes: `Technicians changed by ${assignedBy}`,
        assistantTechnicianIds: assistantIds,
      });
    }

    // Upsert all assignments
    for (const techId of ids) {
      await prisma.jobAssignment.upsert({
        where: { jobId_technicianId: { jobId, technicianId: techId } },
        create: {
          jobId,
          technicianId: techId,
          role: techId === primaryId ? "primary" : "assistant",
          status: "Assigned",
          assignedBy,
        },
        update: {
          role: techId === primaryId ? "primary" : "assistant",
          status: "Assigned",
          assignedBy,
          acceptedAt: null,
        },
      });
    }

    // Soft-remove assignments not in the new set
    await prisma.jobAssignment.updateMany({
      where: { jobId, technicianId: { notIn: ids }, status: { not: "Removed" } },
      data: { status: "Removed" },
    });

    const nextStatus =
      job.status === "Created" || job.status === "Assigned" ? "Assigned" : job.status;

    const updated = await prisma.job.update({
      where: { id: jobId },
      data: {
        assignedTechnicianId: primaryId,
        status: nextStatus,
      },
      include: {
        assignedTechnician: { select: JOB_TECHNICIAN_SELECT },
        customer: { select: JOB_CUSTOMER_SELECT },
        assignments: {
          where: { status: { not: "Removed" } },
          include: { technician: { select: JOB_TECHNICIAN_SELECT } },
        },
        items: true,
      },
    });

    await this.logStatusChange(jobId, job.status, updated.status, assignedBy, {
      action: "assign_technicians",
      technicianIds: ids,
      primaryTechnicianId: primaryId,
    });

    for (const techId of ids) {
      try {
        await MobilePushService.sendAppRequest({
          recipientId: techId,
          senderName: assignedBy,
          senderRole: "dispatcher",
          type: "JOB_DISPATCH",
          title: `New job — ${updated.jobNumber}`,
          body: `${updated.customer?.name || "Customer"} · ${updated.jobType} (${techId === primaryId ? "lead" : "helper"}). Tap to accept.`,
          priority: "high",
          actionRequired: true,
          payload: {
            jobId: updated.id,
            jobNumber: updated.jobNumber,
            customerName: updated.customer?.name,
            jobType: updated.jobType,
            role: techId === primaryId ? "primary" : "assistant",
          },
        });
      } catch (e) {
        console.error("[JobsService] multi-assign push failed:", e);
      }
    }

    return updated;
  }

  /**
   * Mid-job reassignment: do NOT overwrite the old job's technician.
   * Creates a NEW job copying relevant fields/items, assigns the new tech,
   * marks the OLD job TechnicianReassigned, and links via parentJobId / reassignedFromJobId.
   */
  static async reassignTechnician(
    jobId: string,
    newTechnicianId: string,
    assignedBy: string,
    opts?: {
      copyItems?: boolean;
      notes?: string;
      assistantTechnicianIds?: string[];
    }
  ) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true, customer: true, assignments: true },
    });
    if (!job) throw new Error("Job not found");
    if (job.finalizedAt) throw new Error("Job is finalized and locked.");
    if (job.status === "TechnicianReassigned") {
      throw new Error("Job was already reassigned. Use the successor job.");
    }
    if (!isReassignableStatus(job.status)) {
      throw new Error(`Cannot reassign a job in status '${job.status}'. Reassignment is only permitted while the job is active.`);
    }
    if (!newTechnicianId) throw new Error("newTechnicianId required");
    await this.assertTechniciansExist([newTechnicianId, ...(opts?.assistantTechnicianIds || [])]);
    if (job.assignedTechnicianId === newTechnicianId) {
      throw new Error("New technician is already the primary assignee.");
    }

    const copyItems = opts?.copyItems !== false;
    const count = await prisma.job.count();
    let jobNumber = `JOB-2026-${String(count + 1).padStart(4, "0")}`;
    let collision = await prisma.job.findUnique({ where: { jobNumber } });
    let attempts = 1;
    while (collision) {
      jobNumber = `JOB-2026-${String(count + 1 + attempts).padStart(4, "0")}`;
      collision = await prisma.job.findUnique({ where: { jobNumber } });
      attempts++;
    }

    const newJob = await prisma.$transaction(async (tx) => {
      const assistantIds = (opts?.assistantTechnicianIds || []).filter(
        (id: string) => id && id !== newTechnicianId
      );

      const created = await tx.job.create({
        data: {
          jobNumber,
          customerId: job.customerId,
          careOfPartyId: job.careOfPartyId,
          manualJobNumber: job.manualJobNumber,
          jobType: job.jobType,
          remarks: [
            job.remarks || "",
            `Reassigned from ${job.jobNumber}`,
            opts?.notes ? `Note: ${opts.notes}` : "",
          ]
            .filter(Boolean)
            .join(" | "),
          status: "Assigned",
          assignedTechnicianId: newTechnicianId,
          parentJobId: job.id,
          reassignedFromJobId: job.id,
          // Billing identity carries to the successor (deep audit
          // 2026-12-16, jobs J-03): dropping isFoc/paymentCollectionMode
          // turned an FOC, office-collected job into a customer-billable
          // job the new technician was told to collect cash on, and
          // finalize would have booked customer AR instead of care-of AR.
          isFoc: job.isFoc,
          focReason: job.focReason,
          focApprovedBy: job.focApprovedBy,
          focApprovedAt: job.focApprovedAt,
          focAmountReceived: job.focAmountReceived,
          focPaymentReceivedAt: job.focPaymentReceivedAt,
          focPaymentRef: job.focPaymentRef,
          paymentCollectionMode: job.paymentCollectionMode,
          projectId: job.projectId,
          discountAmount: job.discountAmount || 0,
          discountReason: job.discountReason,
          ...(copyItems && job.items.length > 0
            ? {
                items: {
                  create: job.items.map((it) => ({
                    description: it.description,
                    quantityPlanned: it.quantityPlanned,
                    quantityActual: null,
                    unitRate: it.unitRate,
                  })),
                },
              }
            : {}),
          assignments: {
            create: [
              {
                technicianId: newTechnicianId,
                role: "primary",
                status: "Assigned",
                assignedBy,
              },
              ...assistantIds.map((astId: string) => ({
                technicianId: astId,
                role: "assistant",
                status: "Assigned",
                assignedBy,
              })),
            ],
          },
        },
        include: {
          customer: { select: JOB_CUSTOMER_SELECT },
          assignedTechnician: { select: JOB_TECHNICIAN_SELECT },
          items: true,
          assignments: true,
        },
      });

      await tx.job.update({
        where: { id: job.id },
        data: { status: "TechnicianReassigned" },
      });

      await tx.jobStatusHistory.create({
        data: {
          jobId: job.id,
          fromStatus: job.status,
          toStatus: "TechnicianReassigned",
          changedBy: assignedBy,
          metaJson: JSON.stringify({
            action: "technician_reassigned",
            previousTechnicianId: job.assignedTechnicianId,
            newTechnicianId,
            successorJobId: created.id,
            successorJobNumber: created.jobNumber,
            notes: opts?.notes || null,
          }),
        },
      });

      await tx.jobStatusHistory.create({
        data: {
          jobId: created.id,
          fromStatus: "None",
          toStatus: "Assigned",
          changedBy: assignedBy,
          metaJson: JSON.stringify({
            action: "created_via_reassignment",
            parentJobId: job.id,
            parentJobNumber: job.jobNumber,
            newTechnicianId,
          }),
        },
      });

      return created;
    });

    // The transaction above writes JobStatusHistory directly; route the
    // transition through logStatusChange as well so it reaches the Audit
    // Trail (ActivityLog / RollbackLog), like every other status change.
    await this.logStatusChange(jobId, job.status, "TechnicianReassigned", assignedBy, {
      action: "reassignTechnician",
      previousTechnicianId: job.assignedTechnicianId,
      newTechnicianId,
      successorJobId: newJob.id,
      successorJobNumber: newJob.jobNumber,
      notes: opts?.notes || null,
    });

    try {
      await MobilePushService.sendAppRequest({
        recipientId: newTechnicianId,
        senderName: assignedBy,
        senderRole: "dispatcher",
        type: "JOB_DISPATCH",
        title: `New job — ${newJob.jobNumber}`,
        body: `${newJob.customer?.name || "Customer"} · reassigned from ${job.jobNumber}. Tap to accept.`,
        priority: "high",
        actionRequired: true,
        payload: {
          jobId: newJob.id,
          jobNumber: newJob.jobNumber,
          parentJobId: job.id,
          parentJobNumber: job.jobNumber,
          customerName: newJob.customer?.name,
          jobType: newJob.jobType,
          reassigned: true,
        },
      });
    } catch (e) {
      console.error("[JobsService] reassign push failed:", e);
    }

    // Notify previous tech that job moved
    if (job.assignedTechnicianId) {
      try {
        await MobilePushService.sendAppRequest({
          recipientId: job.assignedTechnicianId,
          senderName: assignedBy,
          senderRole: "dispatcher",
          type: "JOB_RESCHEDULED",
          title: `Job moved — ${job.jobNumber}`,
          body: `This job was given to someone else. New job is ${newJob.jobNumber}.`,
          priority: "normal",
          actionRequired: false,
          payload: {
            jobId: job.id,
            successorJobId: newJob.id,
            successorJobNumber: newJob.jobNumber,
          },
        });
      } catch (e) {
        console.error("[JobsService] prior-tech notify failed:", e);
      }
    }

    return {
      oldJob: await prisma.job.findUnique({
        where: { id: job.id },
        include: { assignedTechnician: { select: JOB_TECHNICIAN_SELECT }, statusHistory: { orderBy: { changedAt: "desc" }, take: 3 } },
      }),
      newJob,
    };
  }

  /**
   * Technician starts job (capturing GPS & timestamp)
   */
  static async startJob(jobId: string, technicianId: string, lat?: number, lng?: number) {
    const job = await prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new Error("Job not found");
    if (job.status !== "Accepted" && job.status !== "Paused") {
      throw new Error(`Cannot start job with status '${job.status}'.`);
    }

    // If previously Paused, enforce server-side mandatory gate
    if (job.status === "Paused") {
      await this.verifyResumeAllowed(jobId);
    }

    // Status-scoped claim (see acceptJob): a concurrent cancel/send-back wins.
    const claimed = await prisma.job.updateMany({
      where: { id: jobId, status: job.status },
      data: { status: "InProgress" },
    });
    if (claimed.count === 0) {
      throw new Error("Job changed while it was being started. Refresh and retry.");
    }
    const updated = (await prisma.job.findUnique({ where: { id: jobId } })) as any;

    await this.logStatusChange(jobId, job.status, "InProgress", technicianId, {
      lat,
      lng,
      timestamp: new Date().toISOString(),
    });

    return updated;
  }

  /**
   * Save the quantity consumed on site while work is still in progress.
   * Consumption may exceed the originally issued quantity: this is retained as
   * an auditable over-consumption instead of silently capping the technician.
   */
  static async updateItemUsage(
    jobId: string,
    itemId: string,
    quantityActual: number,
    technicianName: string
  ) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true },
    });
    if (!job) throw new Error("Job not found");
    if (job.status !== "InProgress") {
      throw new Error("Used quantity can only be updated while the job is in progress.");
    }

    const item = job.items.find((row) => row.id === itemId);
    if (!item) throw new Error("Item not found on this job.");

    // null/undefined/boolean must not coerce to 0 (pass4 D-15: Number(null)===0 stored).
    if (quantityActual === null || quantityActual === undefined || typeof quantityActual === "boolean" || (quantityActual as any) === "") {
      throw new Error("Used quantity is required.");
    }
    const quantity = Number(quantityActual);
    const qtyError = jobQuantityError(quantity, "Used quantity", { allowZero: true });
    if (qtyError) throw new Error(qtyError);
    const capError = actualQtyCapError(item, quantity);
    if (capError) throw new Error(capError);

    const updated = await prisma.jobItem.update({
      where: { id: itemId },
      data: { quantityActual: quantity },
    });

    await this.logStatusChange(jobId, job.status, job.status, technicianName, {
      action: "item_usage_updated",
      itemId,
      issuedQuantity: item.quantityPlanned,
      usedQuantity: quantity,
      overConsumedQuantity: Math.max(0, quantity - Number(item.quantityPlanned || 0)),
    });

    return updated;
  }

  /**
   * Technician saves actual used quantities for issued inventory items.
   */
  static async saveInventoryUsage(
    jobId: string,
    items: Array<{ id?: string; itemId?: string; quantityActual: number }>,
    actorName: string
  ) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true },
    });
    if (!job) throw new Error("Job not found");
    if (!["InProgress", "Paused"].includes(job.status)) {
      throw new Error("Inventory usage can only be saved while the job is in progress or paused.");
    }

    const updatedItems = [];
    const unmatched: string[] = [];
    for (const entry of items) {
      const targetId = entry.id || entry.itemId;
      if (!targetId) continue;
      if (entry.quantityActual === null || entry.quantityActual === undefined || typeof entry.quantityActual === "boolean" || (entry.quantityActual as any) === "") {
        throw new Error("Used quantity is required for every item.");
      }
      const quantity = Number(entry.quantityActual);
      const qtyError = jobQuantityError(quantity, "Used quantity", { allowZero: true });
      if (qtyError) throw new Error(qtyError);
      const existing = job.items.find((row) => row.id === targetId);
      if (existing) {
        const capError = actualQtyCapError(existing, quantity);
        if (capError) throw new Error(capError);
      }
      if (existing) {
        const updated = await prisma.jobItem.update({
          where: { id: targetId },
          data: { quantityActual: quantity },
        });
        updatedItems.push(updated);
      } else {
        unmatched.push(targetId);
      }
    }
    // Never report success for a line that was not saved: a silently skipped
    // entry (e.g. a product id sent instead of the JobItem id) used to surface
    // only at Finish Job as a missing-quantity error. Fail the save instead,
    // naming the line id that does not belong to this job.
    if (unmatched.length > 0) {
      throw new Error(
        `Inventory usage not saved: item id(s) ${unmatched.join(", ")} do not belong to this job. Send the JobItem id of each used line.`
      );
    }
    if (updatedItems.length === 0) {
      throw new Error("Inventory usage not saved: no items were provided.");
    }

    await this.logStatusChange(jobId, job.status, job.status, actorName, {
      action: "inventory_usage_saved",
      itemsCount: updatedItems.length,
    });

    return { success: true, updatedCount: updatedItems.length, items: updatedItems };
  }

  /**
   * Technician stops job (Day not finished -> Paused)
   */
  static async pauseJob(jobId: string, technicianId: string, note?: string) {
    const job = await prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new Error("Job not found");
    if (job.status !== "InProgress") {
      throw new Error(`Cannot pause job with status '${job.status}'.`);
    }

    // Status-scoped claim (pass4 D-1): a concurrent completeJob must win;
    // the old unconditional update resurrected completed jobs to Paused.
    const claimed = await prisma.job.updateMany({
      where: { id: jobId, status: "InProgress" },
      data: { status: "Paused" },
    });
    if (claimed.count === 0) {
      throw new Error("Job changed while it was being paused (already completed or changed). Refresh and retry.");
    }
    const updated = (await prisma.job.findUnique({ where: { id: jobId } })) as any;

    await this.logStatusChange(jobId, "InProgress", "Paused", technicianId, { note });
    return updated;
  }

    /**
   * Resume gate from Paused state:
   * Enforces that any outstanding stock returns have been acknowledged by storekeeper.
   *
   * NOTE (2026-12-01, Job Card SOP): this gate used to also require an
   * accountant hisaab settlement for the paused job. That made resume a
   * deadlock — hisaab settlements are only allowed AFTER completion
   * (POST /api/hisaab and clearExpense enforce isJobCompleted), so a paused
   * job could never obtain the settlement its resume demanded — and it
   * invited exactly the payment-before-completion the SOP forbids. The
   * settlement requirement is removed; hisaab happens after completion.
   */
  static async verifyResumeAllowed(jobId: string) {
    // Check stock returns acknowledged
    const unacknowledgedReturns = await prisma.stockReturn.findFirst({
      where: {
        jobId,
        acknowledgedAt: null,
      },
    });
    if (unacknowledgedReturns) {
      throw new Error(
        "Cannot resume: There is an unacknowledged stock return pending storekeeper sign-off."
      );
    }

    return true;
  }

  /**
   * Technician completes job:
   * MANDATORY RULE: Must supply quantity_actual for every line item.
   * Also accepts working execution remarks and payment collection means.
   */
  static async completeJob(
    jobId: string,
    technicianId: string,
    actualItems: { id?: string; itemId?: string; quantityActual: number }[],
    completionDetails?: {
      workingRemarks?: string;
      paymentAmount?: number;
      paymentMeans?: string; // cash, online, cheque, unmarked
      paymentNotes?: string;
      unusedReason?: string;
      /** Proof-of-work photos: uploaded-photo refs (/api/mobile/photos/<id>), data URLs (legacy builds) or remote URLs */
      photos?: string[];
      /** Prefer employee UUID when available (mobile app). */
      technicianEmployeeId?: string;
    }
  ) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true },
    });
    if (!job) throw new Error("Job not found");
    if (job.status !== "InProgress") {
      throw new Error(`Cannot complete job with status '${job.status}'. Must be InProgress.`);
    }

    // Effective actual quantity for every line, in priority order:
    //   1. the quantity sent with this completion (by JobItem id, or the
    //      itemId alias the save-inventory-usage flow also accepts);
    //   2. the quantity ALREADY SAVED on the line — save_inventory_usage /
    //      update_inventory_usage persist quantityActual during the job, and
    //      stock issuance sets it when the item is issued. Requiring the app
    //      to re-select and re-send every used item at Finish Job made
    //      already-saved usage fail completion (client defect 2026-12-01);
    //   3. service lines keep their planned quantity (same rule the save
    //      loop below has always applied to them).
    // A non-service line with NO quantity from any source is still an error:
    // actual quantities remain strictly required, they just may be the ones
    // already saved instead of a fresh re-send.
    const isServiceLine = (description: string) =>
      /\[Service/i.test(description) || /\[Service Added by/i.test(description);
    const effectiveActuals = new Map<string, number>();
    for (const item of job.items) {
      const match = (actualItems || []).find(
        (a) => a && (a.id === item.id || a.itemId === item.id)
      );
      let quantity: number | null = null;
      if (match && match.quantityActual !== null && match.quantityActual !== undefined) {
        quantity = Number(match.quantityActual);
      } else if (item.quantityActual !== null && item.quantityActual !== undefined) {
        quantity = Number(item.quantityActual);
      } else if (isServiceLine(item.description)) {
        quantity = Number(item.quantityPlanned) || 0;
      }
      if (quantity === null) {
        throw new Error(
          `Cannot complete: Missing actual quantity for item '${item.description}'. Actual quantities are strictly required.`
        );
      }
      const actualQtyError = jobQuantityError(
        quantity,
        `Actual quantity for item '${item.description}'`,
        { allowZero: true }
      );
      if (actualQtyError) {
        throw new Error(`Cannot complete: ${actualQtyError}`);
      }
      const capError = actualQtyCapError(item, quantity);
      if (capError) throw new Error(`Cannot complete: ${capError}`);
      effectiveActuals.set(item.id, quantity);
    }

    if (completionDetails?.paymentAmount !== undefined && completionDetails.paymentAmount !== null) {
      const paymentError = jobPaymentError(
        completionDetails.paymentAmount,
        "Collected payment amount"
      );
      if (paymentError) {
        throw new Error(`Cannot complete: ${paymentError}`);
      }
    }

    const allowedPaymentMeans = new Set(["cash", "online", "cheque", "unmarked"]);
    if (completionDetails?.paymentMeans && !allowedPaymentMeans.has(completionDetails.paymentMeans)) {
      throw new Error("Cannot complete: Payment means must be cash, online, cheque, or unmarked.");
    }
    // Declared cash must be traceable (deep audit 2026-12-16, jobs J-08):
    // paymentMeans "unmarked" (or missing) with an amount completed the
    // job and silently discarded the money — no settlement, no trace.
    // An amount needs a real means; a real means needs an amount.
    const declaredAmount = Number(completionDetails?.paymentAmount) || 0;
    const declaredMeans = completionDetails?.paymentMeans;
    if (declaredAmount > 0 && (!declaredMeans || declaredMeans === "unmarked")) {
      throw new Error(
        `Cannot complete: PKR ${declaredAmount.toLocaleString()} was declared collected but no payment means (cash/online/cheque) was marked. Mark how the money was taken, or submit with no payment collected.`
      );
    }
    if (declaredMeans && declaredMeans !== "unmarked" && !(declaredAmount > 0)) {
      throw new Error(
        "Cannot complete: a payment means was marked but no collected amount was entered. Enter the amount collected, or mark the job unmarked/unpaid."
      );
    }

    // FOC jobs and office-collected jobs: the technician must not take any money.
    const technicianCollects = JobsService.technicianCollectsPayment(job);
    if (!technicianCollects) {
      const attempted =
        completionDetails?.paymentMeans && completionDetails.paymentMeans !== "unmarked"
          ? Number(completionDetails?.paymentAmount) || 0
          : 0;
      if (attempted > 0) {
        throw new Error(
          job.isFoc
            ? "Cannot complete: this is a Free-of-Charge (FOC) job. No payment should be collected from the customer."
            : "Cannot complete: payment for this job is collected by the office/accounts. Do not collect cash — submit with no payment."
        );
      }
    }

    // Proof-of-work photos are mandatory (server-side; mobile no longer offers "Finish without").
    // Own uploads only (Jobs QA 2026-12-14): an arbitrary external https URL
    // was accepted as proof, so a job could complete with a stock photo from
    // the internet. Accepted: uploaded-photo refs issued by
    // POST /api/mobile/photos (verified to exist, and — when the uploader is
    // recorded and the completing technician is known — to be their own),
    // plus legacy inline data:image payloads from older app builds (the
    // photo itself, captured on device, not an external reference).
    const rawPhotos = completionDetails?.photos ?? [];
    if (!Array.isArray(rawPhotos) || rawPhotos.some((p) => typeof p !== "string" || !p)) {
      throw new Error("Cannot complete: proof photos must be uploaded photo references.");
    }
    if (rawPhotos.length > 4) {
      throw new Error(
        `Cannot complete: at most 4 proof photos can be attached (${rawPhotos.length} were sent). Remove the extras and retry.`
      );
    }
    if (rawPhotos.some((p) => isExternalPhotoUrl(p))) {
      throw new Error(
        "Cannot complete: proof photos must be uploaded from the app. External photo URLs are not accepted."
      );
    }
    const photos = rawPhotos.filter(
      (p) => /^data:image\//i.test(p) || isJobPhotoRef(p)
    );
    if (photos.length !== rawPhotos.length || photos.length === 0) {
      throw new Error(
        "Cannot complete: at least one proof-of-work photo is required (uploaded photo or data:image/...)."
      );
    }
    // Legacy inline data URLs get the same magic-byte sniff as uploads
    // (deep audit 2026-12-16, jobs J-08): "data:image/png;base64,AAAA"
    // (3 garbage bytes) was accepted as proof-of-work. The declared
    // type must match the sniffed type and the payload must decode.
    for (const photo of photos) {
      if (!/^data:image\//i.test(photo)) continue;
      const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(photo);
      if (!match) {
        throw new Error(
          "Cannot complete: a proof photo is not a valid JPEG/PNG/WebP image. Re-take the photo and retry."
        );
      }
      let decoded: Buffer;
      try {
        decoded = Buffer.from(match[2].replace(/\s/g, ""), "base64");
      } catch {
        throw new Error(
          "Cannot complete: a proof photo could not be decoded. Re-take the photo and retry."
        );
      }
      if (decoded.length < 32 || sniffImageMime(decoded) !== match[1].toLowerCase()) {
        throw new Error(
          "Cannot complete: a proof photo is not a real image (its contents do not match its type). Re-take the photo and retry."
        );
      }
    }
    for (const photo of photos) {
      if (!isJobPhotoRef(photo)) continue;
      if (!(await jobPhotoRefExists(photo))) {
        throw new Error(
          "Cannot complete: an uploaded proof photo could not be found. Re-upload the photo and retry."
        );
      }
      const meta = await readJobPhotoMeta(photo.slice("/api/mobile/photos/".length));
      const completingTechId = completionDetails?.technicianEmployeeId;
      if (meta?.ownerId && completingTechId && meta.ownerId !== completingTechId) {
        throw new Error(
          "Cannot complete: a proof photo uploaded by another technician cannot be used on this job. Upload your own photo and retry."
        );
      }
    }
    if (photos.some((photo) => photo.startsWith("data:image/") && photo.length > 2_700_000)) {
      throw new Error("Cannot complete: each proof photo must be smaller than 2 MB.");
    }
    if (photos.reduce((sum, photo) => sum + photo.length, 0) > 8_000_000) {
      throw new Error("Cannot complete: proof photos are too large together. Remove one and retry.");
    }

    // Build consolidated job remarks
    let newRemarks = job.remarks || "";
    if (completionDetails) {
      const parts: string[] = [];
      if (completionDetails.workingRemarks) {
        parts.push(`Field Work Execution: ${completionDetails.workingRemarks}`);
      }
      if (!technicianCollects) {
        parts.push(
          `Customer Payment: Not collected by technician (${job.isFoc ? "FOC job" : "office/accounts collection"})`
        );
      } else if (completionDetails.paymentMeans) {
        const meansLabel =
          completionDetails.paymentMeans === "unmarked"
            ? "Unmarked / Unpaid (Pending)"
            : `${completionDetails.paymentMeans.toUpperCase()} (PKR ${completionDetails.paymentAmount || 0})`;
        parts.push(`Customer Payment: ${meansLabel}${completionDetails.paymentNotes ? ` [${completionDetails.paymentNotes}]` : ""}`);
      }
      if (completionDetails.unusedReason) {
        parts.push(`Unused Stock Reason: ${completionDetails.unusedReason}`);
      }
      parts.push(`Proof photos: ${photos.length}`);
      if (parts.length > 0) {
        newRemarks = newRemarks ? `${newRemarks} | ${parts.join(" • ")}` : parts.join(" • ");
      }
    }

    const means = completionDetails?.paymentMeans;
    const collected =
      technicianCollects && means && means !== "unmarked" ? Number(completionDetails?.paymentAmount) || 0 : 0;

    await prisma.$transaction(async (tx) => {
      // Status guard: only one completion wins (double-tap / offline replay safe)
      const claimed = await tx.job.updateMany({
        where: { id: jobId, status: "InProgress" },
        data: {
          status: "CompletedPendingVerification",
          remarks: newRemarks,
          completionPhotos: JSON.stringify(photos),
        },
      });
      if (claimed.count === 0) {
        throw new Error("Job is no longer InProgress (already completed or changed). Refresh and retry.");
      }

      // Save the EFFECTIVE actual quantities for every line (payload value,
      // already-saved usage, or planned for services) — not only the lines
      // the payload happened to re-send, so saved usage carries through.
      for (const row of job.items) {
        const effective = effectiveActuals.get(row.id);
        if (effective === undefined) continue;
        await tx.jobItem.update({
          where: { id: row.id },
          data: { quantityActual: isServiceLine(row.description) ? (row.quantityPlanned || 1) : Math.max(0, effective) },
        });
      }

      // Field collection → FIELD-REPORTED settlement only (no GL). The accountant hisaab POST /
      // cash handover confirms it, posts GL once and updates this same row (never a 2nd settlement).
      if (collected > 0) {
        const techId =
          completionDetails?.technicianEmployeeId || job.assignedTechnicianId || "";
        {
          const items = await tx.jobItem.findMany({ where: { jobId } });
          // Amount due = lines - discount (+ sales tax when Settings > Taxes charges it on jobs)
          const t = JobsService.computeJobTotals({ items, discountAmount: job.discountAmount });
          const expected = (await TaxSettingsService.forJob(job, t.gross, t.discount, tx)).total;

          // Overpayment guard (Jobs QA 2026-12-14): collecting far more than
          // the amount due was recorded with the excess invisible in hisaab
          // (expected 1,000 / collected 99,999 / balanceDue 0). There is no
          // excess/credit representation to park it in, so reject here —
          // inside the transaction, so the completion rolls back whole —
          // and let the office record any genuine extra (tip / advance for
          // another job) through Accounts instead.
          if (collected > expected + 0.005) {
            throw new Error(
              `Cannot complete: collected payment PKR ${collected.toLocaleString()} exceeds the amount due PKR ${expected.toLocaleString()} on this job. Collect the amount due, or have the office record the excess separately.`
            );
          }
          if (techId) {

          await tx.hisaabSettlement.create({
            data: {
              jobId,
              technicianId: techId,
              amountExpected: expected,
              amountCollected: collected,
              isFull: collected >= expected,
              balanceDue: Math.max(0, expected - collected),
              settledBy: `${technicianId} (field app · ${means})`,
              status: "field_reported",
            },
          });
          }
        }
      }
    }, TX_OPTS);

    // Don't re-store full base64 blobs in history meta - count only
    const { photos: _photos, ...detailsSansPhotos } = completionDetails ?? {};
    await this.logStatusChange(
      jobId,
      "InProgress",
      "CompletedPendingVerification",
      technicianId,
      {
        actualItems,
        completionDetails: {
          ...detailsSansPhotos,
          photoCount: photos.length,
          fieldCollectionLogged: collected > 0,
        },
      }
    );

    // Auto commission (2026-11-30 client batch): the job is now completed,
    // so reconcile its Tech Commission List claim. Never throws.
    await AutoExpenseService.syncCommissionForJob(jobId);

    return prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true, hisaabSettlements: true },
    });
  }

  /**
   * Technician requests an item-level discount from the field (legacy mobile action).
   * Creates a REAL JobDiscountRequest through requestJobDiscount (the
   * jobs.approve_discount workflow: approver queue + notification + finalize
   * block) instead of only rewriting the item description as before. The
   * "[Discount Requested: ...]" description marker is still written so every
   * description-based surface (KPI counts, jobs filters, legacy queue parsing)
   * keeps working unchanged; the accounts discounts view de-duplicates the
   * marker entry against the pending request so it is decided exactly once.
   */
  static async requestItemDiscount(
    jobId: string,
    itemId: string,
    discountRequested: number,
    reason: string,
    technicianName: string
  ) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true },
    });
    if (!job) throw new Error("Job not found");
    if (job.finalizedAt) throw new Error("Job is finalized and locked.");

    const item = job.items.find((it) => it.id === itemId);
    if (!item) throw new Error("Item not found on job.");

    const requestReason = (reason || "").trim() || "Technician on-site request";

    await this.requestJobDiscount(
      jobId,
      {
        discountType: "amount",
        discountValue: Number(discountRequested),
        reason: requestReason,
        itemId,
        technicianId: job.assignedTechnicianId || null,
      },
      technicianName
    );

    const cleanDesc = item.description.replace(/\s*\[Discount.*?\]/gi, "");
    const updatedDesc = `${cleanDesc} [Discount Requested: $${discountRequested} - ${requestReason}]`;

    await prisma.jobItem.update({
      where: { id: itemId },
      data: { description: updatedDesc },
    });

    await this.logStatusChange(jobId, job.status, job.status, technicianName, {
      action: "item_discount_requested",
      itemId,
      discountRequested,
      reason: requestReason,
    });

    return await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true, discountRequests: true },
    });
  }

  /**
   * Discount actions open only once the job has started (client rule,
   * 2026-11-27: store & discount stay closed until job end approaches) —
   * the same status set requestJobDiscount enforces. Before this helper the
   * direct "discount" / "give_item_discount" actions had NO status guard, so
   * a discount could be applied to a Created/Assigned job while a technician
   * request on the same job was refused — one of the ways the discount chain
   * behaved inconsistently (client defect 2026-12-01).
   */
  private static assertDiscountWindowOpen(job: { status: string; finalizedAt?: Date | null }) {
    if (job.finalizedAt || ["Finalized", "Verified", "Cancelled", "TechnicianReassigned"].includes(job.status)) {
      throw new Error("Job is finalized/closed. Discounts can no longer be applied.");
    }
    if (!["InProgress", "Paused", "AwaitingFeedback", "CompletedPendingVerification"].includes(job.status)) {
      throw new Error(`Discounts cannot be applied while the job is '${job.status}'. Discounts open once the job has started.`);
    }
  }

  /**
   * Accountant grants / approves item-level discount
   */
  static async giveItemDiscount(
    jobId: string,
    itemId: string,
    discountAmount: number,
    accountantName: string
  ) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true },
    });
    if (!job) throw new Error("Job not found");
    if (job.finalizedAt) throw new Error("Job is finalized and locked.");
    this.assertDiscountWindowOpen(job);

    const item = job.items.find((it) => it.id === itemId);
    if (!item) throw new Error("Item not found on job.");

    const discount = Number(discountAmount);
    if (!Number.isFinite(discount) || discount <= 0) {
      throw new Error("Discount amount must be a positive number.");
    }
    // Replay guard: a grant writes a "[Discount Approved: -$X …]" marker into
    // the line. The same grant retried (mobile offline replay / double-click)
    // carries the same per-unit amount and must not cut the rate a second
    // time. A genuinely new grant for a different amount still works.
    const priorGrant = item.description.match(/\[Discount Approved: -\$(\d+(?:\.\d+)?)/);
    if (priorGrant && Math.abs(Number(priorGrant[1]) - discount) < 0.005) {
      throw new Error(
        `This item already has an approved discount of PKR ${discount} per unit. Refusing to apply the same grant twice.`
      );
    }
    const oldRate = item.unitRate;
    if (discount > oldRate) {
      throw new Error(`Discount amount ($${discount}) cannot exceed the item rate ($${oldRate}).`);
    }
    const newRate = Math.round((oldRate - discount) * 100) / 100;
    const cleanDesc = item.description
      .replace(/\s*\[[^\]]*\]/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    const updatedDesc = `${cleanDesc} [Discount Approved: -$${discountAmount}, Rate: $${oldRate} -> $${newRate}]`;

    await prisma.$transaction(async (tx) => {
      await JobsService.lockJobMutation(tx, jobId);
      const fresh = await tx.job.findUnique({ where: { id: jobId }, select: { status: true, finalizedAt: true } });
      if (!fresh || fresh.finalizedAt) throw new Error("Job is finalized and locked.");
      this.assertDiscountWindowOpen(fresh);
      const freshItem = await tx.jobItem.findUnique({ where: { id: itemId }, select: { unitRate: true, description: true } });
      if (!freshItem || Math.abs(freshItem.unitRate - oldRate) > 0.005) {
        throw new Error("This item's rate changed concurrently. Refresh and retry.");
      }
      await tx.jobItem.update({
        where: { id: itemId },
        data: { unitRate: newRate, description: updatedDesc },
      });
      await tx.jobDiscountRequest.updateMany({
        where: { jobId, itemId, status: "pending" },
        data: {
          status: "approved",
          approvedAmount: Math.round(discount * (item.quantityActual ?? item.quantityPlanned) * 100) / 100,
          decidedBy: accountantName,
          decidedAt: new Date(),
          decisionNote: "Granted directly as a line-rate reduction (give_item_discount); not added to the job-level discount.",
        },
      });
    }, TX_OPTS);

    // DOUBLE-COUNT GUARD: this discount is applied by reducing the line's
    // unitRate, so it is already inside the gross total. If a JobDiscountRequest
    // for this same item is still pending, decide it HERE (approved, for the
    // amount just granted) WITHOUT adding anything to Job.discountAmount —
    // otherwise approving that request later through decideDiscountRequest
    // would add the same discount a second time and the whole-job total
    // would be discounted twice (client defect 2026-12-01).

    await this.logStatusChange(jobId, job.status, job.status, accountantName, {
      action: "item_discount_approved",
      itemId,
      oldRate,
      discountAmount,
      newRate,
    });

    if (job.assignedTechnicianId) {
      MobilePushService.sendAppRequest({
        recipientId: job.assignedTechnicianId,
        senderName: accountantName,
        senderRole: "accountant",
        type: "DISCOUNT_DECISION",
        title: `Discount approved — ${job.jobNumber}`,
        body: `${cleanDesc || "Item"}: PKR ${discountAmount} off. New price PKR ${newRate}.`,
        priority: "high",
        actionRequired: false,
        payload: { jobId, itemId, discountAmount, newRate },
      }).catch((e) => console.error("[JobsService] Failed to send discount push:", e));
    }

    return await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true },
    });
  }

  /**
   * Accountant rejects item-level discount request
   */
  static async rejectItemDiscount(
    jobId: string,
    itemId: string,
    accountantName: string,
    reason?: string
  ) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true },
    });
    if (!job) throw new Error("Job not found");
    if (job.finalizedAt) throw new Error("Job is finalized and locked.");
    this.assertDiscountWindowOpen(job);

    const item = job.items.find((it) => it.id === itemId);
    if (!item) throw new Error("Item not found on job.");

    const cleanDesc = item.description
      .replace(/\s*\[[^\]]*\]/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();

    await prisma.jobItem.update({
      where: { id: itemId },
      data: {
        description: cleanDesc,
      },
    });

    // Decide the REAL request row too: previously this only stripped the
    // description marker, leaving the JobDiscountRequest "pending" forever —
    // finalizeJob kept blocking on it, and the same request could later be
    // APPROVED after the technician had already been told it was declined.
    await prisma.jobDiscountRequest.updateMany({
      where: { jobId, itemId, status: "pending" },
      data: {
        status: "rejected",
        decidedBy: accountantName,
        decidedAt: new Date(),
        decisionNote: reason || "Discount request declined by accounting (reject_item_discount).",
      },
    });

    await this.logStatusChange(jobId, job.status, job.status, accountantName, {
      action: "item_discount_rejected",
      itemId,
      reason: reason || "Discount request declined by accounting",
    });

    if (job.assignedTechnicianId) {
      MobilePushService.sendAppRequest({
        recipientId: job.assignedTechnicianId,
        senderName: accountantName,
        senderRole: "accountant",
        type: "DISCOUNT_DECISION",
        title: `Discount declined — ${job.jobNumber}`,
        body: `${cleanDesc || "Item"} — ${reason || "office kept the normal price."}`,
        priority: "high",
        actionRequired: false,
        payload: { jobId, itemId, reason },
      }).catch((e) => console.error("[JobsService] Failed to send discount rejection push:", e));
    }

    return await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true },
    });
  }

  /**
   * Mid-job discount approved by accountant (Job-level)
   */
  static async applyDiscount(
    jobId: string,
    discountAmount: number,
    reason: string,
    accountantName: string
  ) {
    const discount = Number(discountAmount);
    if (!Number.isFinite(discount) || discount <= 0) {
      throw new Error("Discount amount must be a positive number.");
    }
    // Additive + locked (pass4 D-9/D-2 class): a direct discount is an
    // ADDITIONAL amount on top of any already-approved discount — the old
    // code overwrote Job.discountAmount, silently erasing an approved
    // request's grant. The job_mutation lock serialises against finalize
    // and discount-request decisions, and totals are read fresh inside it.
    const { updated, job, newDiscount } = await prisma.$transaction(async (tx) => {
      await JobsService.lockJobMutation(tx, jobId);
      const fresh = await tx.job.findUnique({ where: { id: jobId }, include: { items: true } });
      if (!fresh) throw new Error("Job not found");
      if (fresh.finalizedAt) throw new Error("Job is finalized and locked. Cannot apply discount.");
      this.assertDiscountWindowOpen(fresh);
      const { gross } = this.computeJobTotals(fresh);
      const existing = Math.round((fresh.discountAmount || 0) * 100) / 100;
      const total = Math.round((existing + discount) * 100) / 100;
      if (total > gross + 0.005) {
        throw new Error(
          `Discount of PKR ${discount.toLocaleString()} on top of the existing PKR ${existing.toLocaleString()} exceeds the gross total (PKR ${gross.toLocaleString()}) of this job.`
        );
      }
      const reasonText = reason?.trim() || "Customer requested discount";
      const row = await tx.job.update({
        where: { id: jobId },
        data: {
          discountAmount: total,
          discountReason: fresh.discountReason ? `${fresh.discountReason}; ${reasonText}` : reasonText,
        },
      });
      return { updated: row, job: fresh, newDiscount: total };
    }, TX_OPTS);

    await this.logStatusChange(jobId, job.status, job.status, accountantName, {
      discountAmount: discount,
      totalDiscountAmount: newDiscount,
      reason,
      action: "discount_applied",
    });

    if (job.assignedTechnicianId) {
      MobilePushService.sendAppRequest({
        recipientId: job.assignedTechnicianId,
        senderName: accountantName,
        senderRole: "accountant",
        type: "DISCOUNT_DECISION",
        title: `Discount approved — ${job.jobNumber}`,
        body: `PKR ${discountAmount} off this job. ${reason}`,
        priority: "high",
        payload: { jobId, discountAmount, reason },
      }).catch((e) => console.error("[JobsService] discount push failed:", e));
    }

    return updated;
  }


  /**
   * Every door through which money was already collected for this job
   * (client rule 2026-12-24 module 10: a job whose payment is collected can
   * never be marked FOC). Field collection = hisaab settlements (any status,
   * incl. superseded/field-reported — conservative, the technician's word
   * already counts). Office money = office-receipt / customer-advance metas
   * (recordOfficeJobReceipt) + CustomerPayment allocations against the
   * job's invoices (Accounts receipt door).
   */
  static async getJobCollectedPayment(jobId: string) {
    const [settlements, invoices, history] = await Promise.all([
      prisma.hisaabSettlement.findMany({ where: { jobId }, select: { amountCollected: true } }),
      prisma.invoice.findMany({ where: { jobId }, select: { id: true } }),
      prisma.jobStatusHistory.findMany({
        where: { jobId, metaJson: { contains: "receipt_recorded" } },
        select: { metaJson: true },
      }),
    ]);
    const fieldCollected =
      Math.round(settlements.reduce((s, h) => s + (Number(h.amountCollected) || 0), 0) * 100) / 100;
    let officeCollected = 0;
    for (const h of history) {
      try {
        const meta = JSON.parse(h.metaJson || "{}");
        if (meta.action === "office_receipt_recorded" || meta.action === "customer_advance_recorded") {
          officeCollected += Number(meta.amount) || 0;
        }
      } catch { /* unparseable legacy meta — ignore */ }
    }
    // customer_advance_recorded does not contain "receipt_recorded" — read it too.
    const advances = await prisma.jobStatusHistory.findMany({
      where: { jobId, metaJson: { contains: "customer_advance_recorded" } },
      select: { metaJson: true },
    });
    for (const h of advances) {
      try {
        const meta = JSON.parse(h.metaJson || "{}");
        if (meta.action === "customer_advance_recorded") officeCollected += Number(meta.amount) || 0;
      } catch { /* ignore */ }
    }
    if (invoices.length > 0) {
      const allocations = await prisma.paymentAllocation.findMany({
        where: { invoiceId: { in: invoices.map((i) => i.id) } },
        select: { amount: true },
      });
      officeCollected += allocations.reduce((s, a) => s + (Number(a.amount) || 0), 0);
    }
    officeCollected = Math.round(officeCollected * 100) / 100;
    const total = Math.round((fieldCollected + officeCollected) * 100) / 100;
    return { total, fieldCollected, officeCollected, collected: total > 0 };
  }

  /** Technician collects from the customer only for normal (non-FOC) technician-collection jobs. */
  static technicianCollectsPayment(job: { isFoc?: boolean | null; paymentCollectionMode?: string | null }) {
    return !job.isFoc && (job.paymentCollectionMode || "technician") !== "office";
  }

  /**
   * Billing options: FOC flag (job referred by an external company) / reason and payment collection mode.
   * Caller (route) enforces jobs.edit_job, and jobs.approve_foc whenever the FOC flag changes.
   */
  static async setBillingOptions(
    jobId: string,
    opts: {
      isFoc?: boolean;
      focReason?: string;
      careOfPartyId?: string | null;
      paymentCollectionMode?: string;
    },
    actorName: string
  ) {
    const job = await prisma.job.findUnique({ where: { id: jobId }, include: { hisaabSettlements: true } });
    if (!job) throw new Error("Job not found");
    if (job.finalizedAt || ["Finalized", "Verified", "Cancelled", "TechnicianReassigned"].includes(job.status)) {
      throw new Error("Job is finalized/closed. Billing options can no longer be changed.");
    }

    const nextIsFoc = opts.isFoc ?? job.isFoc;
    const nextCareOf = opts.careOfPartyId !== undefined ? opts.careOfPartyId || null : job.careOfPartyId;
    const nextMode = opts.paymentCollectionMode ?? job.paymentCollectionMode ?? "technician";
    if (!["technician", "office"].includes(nextMode)) {
      throw new Error("paymentCollectionMode must be 'technician' or 'office'.");
    }
    if (nextIsFoc && !nextCareOf) {
      throw new Error("An FOC job must be linked to the referring company (Care-Of party).");
    }
    if (nextCareOf && nextCareOf !== job.careOfPartyId) {
      const party = await prisma.careOfParty.findUnique({ where: { id: nextCareOf }, select: { id: true } });
      if (!party) throw new Error("Referring company (Care-Of party) not found.");
    }
    const focChanged = nextIsFoc !== job.isFoc;
    const reason = (opts.focReason ?? "").trim();
    if (focChanged && nextIsFoc && reason.length < 3) {
      throw new Error("A reason is required to mark a job as FOC.");
    }
    if (focChanged && !nextIsFoc && (job.focAmountReceived || 0) > 0) {
      throw new Error("A company payment is already recorded on this FOC job; it cannot be un-marked.");
    }

    // Client rule 2026-12-24 (module 10): once payment is collected for a
    // job — field collection by the technician OR office/customer receipt —
    // the job can NEVER be marked FOC. The block is permanent (settling the
    // hisaab does not undo the collection), so the message says so.
    const techCollectsNext = !nextIsFoc && nextMode !== "office";
    const collectedPayment = await this.getJobCollectedPayment(jobId);
    if (focChanged && nextIsFoc && collectedPayment.collected) {
      const err: any = new Error(
        `Payment of PKR ${collectedPayment.total.toLocaleString()} has already been collected for Job ${job.jobNumber}` +
          `${collectedPayment.fieldCollected > 0 ? ` (field collection PKR ${collectedPayment.fieldCollected.toLocaleString()})` : ""}` +
          `${collectedPayment.officeCollected > 0 ? ` (office receipt PKR ${collectedPayment.officeCollected.toLocaleString()})` : ""}` +
          `. A job whose payment is collected cannot be marked FOC.`
      );
      err.code = "FOC_AFTER_COLLECTION";
      throw err;
    }
    // Notebook rule (2026-12-27): once the technician has collected
    // payment, the billing option cannot be changed at all — collection
    // mode, FOC flag and Care-Of party are all locked. (This subsumes the
    // earlier technician->office-only block; the cash is with the tech and
    // must come through hisaab under the original billing option.)
    const billingChanged =
      focChanged ||
      nextMode !== (job.paymentCollectionMode ?? "technician") ||
      nextCareOf !== (job.careOfPartyId ?? null);
    if (billingChanged && collectedPayment.fieldCollected > 0) {
      const err: any = new Error(
        `Technician has already collected PKR ${collectedPayment.fieldCollected.toLocaleString()} for Job ${job.jobNumber}. ` +
          `The billing option can no longer be changed; the collected cash must come through hisaab.`
      );
      err.code = "BILLING_LOCKED_AFTER_TECH_COLLECTION";
      throw err;
    }

    const now = new Date();
    // Serialise against collection doors taking the same advisory lock
    // (cash handover / office receipt) and re-check FOC inside the lock, so
    // a collection landing concurrently cannot slip past the check above.
    const updated = await prisma.$transaction(async (tx) => {
      await JobsService.lockJobMutation(tx, jobId);
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `job_billing:${jobId}`);
      const freshJob = await tx.job.findUnique({ where: { id: jobId }, select: { status: true, finalizedAt: true, isFoc: true, paymentCollectionMode: true, careOfPartyId: true } });
      if (!freshJob || freshJob.finalizedAt || ["Finalized", "Verified", "Cancelled", "TechnicianReassigned"].includes(freshJob.status)) {
        throw new Error("Job is finalized/closed. Billing options can no longer be changed.");
      }
      // Re-check the tech-collection billing lock inside the lock, against
      // the fresh row, so a collection landing concurrently cannot slip a
      // billing change past the pre-check above.
      {
        const freshBillingChanged =
          nextIsFoc !== freshJob.isFoc ||
          nextMode !== (freshJob.paymentCollectionMode ?? "technician") ||
          nextCareOf !== (freshJob.careOfPartyId ?? null);
        if (freshBillingChanged) {
          const freshCollected = await this.getJobCollectedPayment(jobId);
          if (freshCollected.fieldCollected > 0) {
            const err: any = new Error(
              `Technician has already collected PKR ${freshCollected.fieldCollected.toLocaleString()} for this job. The billing option can no longer be changed.`
            );
            err.code = "BILLING_LOCKED_AFTER_TECH_COLLECTION";
            throw err;
          }
        }
      }
      if (focChanged && nextIsFoc) {
        const fresh = await this.getJobCollectedPayment(jobId);
        if (fresh.collected) {
          const err: any = new Error(
            `Payment of PKR ${fresh.total.toLocaleString()} has already been collected for Job ${job.jobNumber}. A job whose payment is collected cannot be marked FOC.`
          );
          err.code = "FOC_AFTER_COLLECTION";
          throw err;
        }
      }
      // Approving a pending FOC created by a non-approver (pass4 D-6):
      // isFoc already true, focApprovedBy still null; the route required
      // jobs.approve_foc for this call.
      const approvingPendingFoc = Boolean(job.isFoc && nextIsFoc && !job.focApprovedBy);
      return tx.job.update({
        where: { id: jobId },
        data: {
          isFoc: nextIsFoc,
          careOfPartyId: nextCareOf,
          paymentCollectionMode: nextMode,
          ...(focChanged || approvingPendingFoc
            ? { focReason: reason || job.focReason || null, focApprovedBy: actorName, focApprovedAt: now }
            : {}),
        },
      });
    }, TX_OPTS);

    await this.logStatusChange(jobId, job.status, job.status, actorName, {
      action: "billing_options_changed",
      before: { isFoc: job.isFoc, careOfPartyId: job.careOfPartyId, paymentCollectionMode: job.paymentCollectionMode },
      after: { isFoc: nextIsFoc, careOfPartyId: nextCareOf, paymentCollectionMode: nextMode },
      reason: reason || undefined,
    });

    if (job.assignedTechnicianId && (focChanged || nextMode !== job.paymentCollectionMode)) {
      MobilePushService.sendAppRequest({
        recipientId: job.assignedTechnicianId,
        senderName: actorName,
        senderRole: "office",
        type: "GENERAL_MESSAGE",
        title: `Billing updated — ${job.jobNumber}`,
        body: techCollectsNext
          ? "Collect payment from the customer as usual."
          : nextIsFoc
            ? "This job is FOC (referred by a company). Do not collect any payment from the customer."
            : "Office will collect payment for this job. Do not collect cash.",
        priority: "high",
        actionRequired: false,
        payload: { jobId, isFoc: nextIsFoc, paymentCollectionMode: nextMode },
      }).catch((e) => console.error("[JobsService] billing push failed:", e));
    }

    return updated;
  }

  /**
   * Accountant records the referring company's payment for an FOC job (amount only known now).
   * Receipt-time revenue recognition: Dr Cash/Bank, Cr Job Revenue (job_revenue_sales).
   * Legacy FOC jobs whose finalize already booked revenue + AR (old company-billed behaviour):
   * Cr AR (job_revenue_receivable) instead, so revenue is never double counted.
   * Caller enforces accounts.general_ledger or jobs.approve_foc.
   */
  static async recordFocPayment(
    jobId: string,
    input: {
      amount: number;
      receivingAccountCode?: string | null;
      receivedDate?: string | Date | null;
      reference?: string | null;
      notes?: string | null;
      paymentMethod?: string | null;
    },
    actorName: string
  ) {
    const amount = Math.round((Number(input.amount) || 0) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Payment amount must be greater than zero.");
    if (amount > MAX_JOB_PAYMENT) {
      throw new Error(`Payment amount exceeds the maximum of PKR ${MAX_JOB_PAYMENT.toLocaleString()}. Check the amount and retry.`);
    }
    const job = await prisma.job.findUnique({ where: { id: jobId }, include: { careOfParty: true, customer: true } });
    if (!job) throw new Error("Job not found");
    if (!job.isFoc) throw new Error("This is not an FOC job. Use the normal customer receipt instead.");
    if (["Cancelled", "TechnicianReassigned"].includes(job.status)) {
      throw new Error(`Job is ${job.status}; FOC payment cannot be recorded on it.`);
    }
    // Finalize first (pass4 D-5): recording before finalize credited
    // revenue directly and finalize then skipped booking the remaining
    // company receivable — the unpaid balance existed nowhere. After
    // finalize the AR is booked and this payment clears it.
    if (!job.finalizedAt || !["Finalized", "Verified"].includes(job.status)) {
      throw new Error(
        `Job ${job.jobNumber} must be finalized before an FOC payment can be recorded, so the company receivable is booked first. Finalize the job, then record the payment.`
      );
    }
    const receivedAt = input.receivedDate ? new Date(input.receivedDate) : new Date();
    if (Number.isNaN(receivedAt.getTime())) throw new Error("Invalid payment date.");
    if (receivedAt.getTime() > Date.now() + 24 * 3600 * 1000) throw new Error("Payment date cannot be in the future.");
    const reference = (input.reference || "").trim();
    // Reference is the idempotency key (pass4 D-5): a no-reference
    // double-submit posted twice. Bank reference / receipt number required.
    if (reference.length < 3) {
      throw new Error("A payment reference (bank reference or receipt number) is required for an FOC payment, so the same payment cannot be recorded twice.");
    }
    const company = job.careOfParty?.companyName || "Referring company";
    const method = (input.paymentMethod || "bank_transfer").toString();

    // Settings > Taxes "tax FOC company payments": the payment is treated as tax-inclusive.
    const { rates: taxRates, policy: taxPolicy } = await TaxSettingsService.load();
    const focRate = taxPolicy.jobs.taxFocPayments
      ? jobTaxRate(taxPolicy, taxRates, { jobType: job.jobType, careOfPartyId: job.careOfPartyId, customerTaxExempt: false, isFoc: false }, receivedAt)
      : null;
    const focTax = focRate
      ? computeTax({ gross: amount, ratePercent: focRate.rate, inclusive: true, applyAfterDiscount: true, rounding: taxPolicy.rounding }).tax
      : 0;
    const focTaxAccount = focRate && focTax > 0 ? await TaxSettingsService.accountFor(focRate, "sales_tax_payable") : null;

    const focResult = await prisma.$transaction(async (tx) => {
      // Serialise payments per job (the commission action's advisory-lock
      // pattern): the totals below are read inside this transaction, and two
      // concurrent payments must not both read the same pre-payment state.
      await JobsService.lockJobMutation(tx, job.id);
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `foc_payment:${job.id}`);
      // Re-read the job INSIDE the transaction — the outer read is stale by
      // the time we post, which is how a replayed payment used to post the
      // full GL a second time and overwrite (not accumulate) the total.
      const freshJob = await tx.job.findUnique({
        where: { id: job.id },
        select: { focAmountReceived: true, isFoc: true, status: true, finalizedAt: true, discountAmount: true, items: true },
      });
      if (!freshJob?.isFoc || !freshJob.finalizedAt || !["Finalized", "Verified"].includes(freshJob.status)) {
        throw new Error(`Job ${job.jobNumber} must be finalized before an FOC payment can be recorded.`);
      }
      // Bound by the billable due (pass4 D-5: PKR 999,999 on a 5,000 job
      // was booked as extra revenue). Total received can never exceed
      // lines minus discount; genuine excess goes through Accounts.
      const dueTotals = JobsService.computeJobTotals(freshJob as any);
      const amountDue = dueTotals.net;
      const alreadyReceived = Math.round((freshJob.focAmountReceived || 0) * 100) / 100;
      if (alreadyReceived + amount > amountDue + 0.005) {
        throw new Error(
          `FOC payment of PKR ${amount.toLocaleString()} exceeds the amount due from the company on Job ${job.jobNumber} (due PKR ${amountDue.toLocaleString()}, already received PKR ${alreadyReceived.toLocaleString()}, remaining PKR ${Math.max(0, amountDue - alreadyReceived).toLocaleString()}). Record any excess separately through Accounts.`
        );
      }
      if (reference) {
        const dup = await tx.jobStatusHistory.findFirst({
          where: { jobId: job.id, metaJson: { contains: `"reference":"${reference.replace(/["\\]/g, "")}"` } },
          select: { id: true },
        });
        if (dup) {
          throw new Error(`An FOC payment with reference '${reference}' is already recorded for Job ${job.jobNumber}. Refusing to record it twice.`);
        }
      }
      const cashAcc = input.receivingAccountCode
        ? await AccountsPostingService.getCashBankAccountByCode(String(input.receivingAccountCode), tx)
        : await AccountMappingService.resolveAccount({ transactionType: "customer_payment_receiving", prismaClient: tx });
      // Care-of companies live inside 1100 AR (sub-ledger by party). The payment first clears what
      // this job still owes in AR (booked at finalize); anything above that is extra revenue.
      const arAcc = await AccountMappingService.resolveAccount({ transactionType: "job_revenue_receivable", prismaClient: tx });
      const party = job.careOfPartyId
        ? { partyType: "care_of", partyId: job.careOfPartyId }
        : { partyType: "customer", partyId: job.customerId };
      const arLines = await tx.journalLine.findMany({
        where: {
          accountId: arAcc.id,
          journalEntry: { refId: job.id, refType: { in: ["job_revenue", "foc_payment"] }, status: "posted" },
        },
        select: { debit: true, credit: true },
      });
      const outstanding = Math.max(0, Math.round(arLines.reduce((a, l) => a + l.debit - l.credit, 0) * 100) / 100);
      if (outstanding > 0.005 && amount > outstanding + 0.005) {
        throw new Error(
          `FOC payment of PKR ${amount.toLocaleString()} exceeds the company receivable outstanding on Job ${job.jobNumber} (PKR ${outstanding.toLocaleString()}).`
        );
      }
      const toAr = Math.min(amount, outstanding);
      const extra = Math.round((amount - toAr) * 100) / 100;
      const extraTax = extra > 0 && focTaxAccount && focRate
        ? computeTax({ gross: extra, ratePercent: focRate.rate, inclusive: true, applyAfterDiscount: true, rounding: taxPolicy.rounding }).tax
        : 0;
      const revAcc = extra > 0
        ? await AccountMappingService.resolveAccount({ transactionType: jobRevenueRole(job.jobType), prismaClient: tx })
        : null;
      const legacyRevenue = toAr > 0 ? 1 : 0;

      const journal = await AccountsPostingService.post({
        date: receivedAt,
        memo: `FOC payment from ${company} for Job ${job.jobNumber}${reference ? ` (ref ${reference})` : ""} via ${method.toUpperCase()}${input.notes ? ` — ${input.notes}` : ""}`,
        refType: "foc_payment",
        refId: job.id,
        postedBy: actorName,
        idempotencyKey: `foc_payment:${job.id}:${reference}`,
        lines: [
          { accountId: cashAcc.id, debit: amount, credit: 0 },
          ...(toAr > 0 ? [{ accountId: arAcc.id, debit: 0, credit: toAr, ...party }] : []),
          ...(revAcc && extra > 0 ? [{ accountId: revAcc.id, debit: 0, credit: Math.round((extra - extraTax) * 100) / 100 }] : []),
          ...(focTaxAccount && extraTax > 0 ? [{ accountId: focTaxAccount.id, debit: 0, credit: extraTax }] : []),
        ],
        tx,
      });

      const totalReceived = Math.round(((freshJob?.focAmountReceived || 0) + amount) * 100) / 100;
      await tx.job.update({
        where: { id: job.id },
        data: {
          focAmountReceived: totalReceived,
          focPaymentReceivedAt: receivedAt,
          focPaymentRef: reference || job.focPaymentRef,
        },
      });

      await tx.jobStatusHistory.create({
        data: {
          jobId: job.id,
          fromStatus: job.status,
          toStatus: job.status,
          changedBy: actorName,
          metaJson: JSON.stringify({
            action: "foc_payment_recorded",
            company,
            careOfPartyId: job.careOfPartyId,
            amount,
            totalReceived,
            receivedAt: receivedAt.toISOString(),
            reference: reference || null,
            paymentMethod: method,
            receivingAccount: cashAcc.code,
            creditedTo: extra > 0 ? (toAr > 0 ? `receivable ${toAr} + revenue ${extra}` : "revenue") : "receivable (care-of AR)",
            journalEntryId: journal.id,
          }),
        },
      });

      return { journal, totalReceived, creditedTo: legacyRevenue > 0 ? "receivable" : "revenue", clearedReceivable: toAr, extraRevenue: extra };
    }, TX_OPTS);

    // The transaction above writes JobStatusHistory directly; log through
    // logStatusChange as well so the payment reaches the Audit Trail.
    await this.logStatusChange(jobId, job.status, job.status, actorName, {
      action: "recordFocPayment",
      amount,
      totalReceived: focResult.totalReceived,
      paymentMethod: method,
      reference: reference || null,
    });

    return focResult;
  }

  // ------------------------------------------------------------------
  // Technician discount requests (percent / fixed) -> approval workflow
  // ------------------------------------------------------------------

  private static discountBase(
    job: { items: { id: string; quantityActual: number | null; quantityPlanned: number; unitRate: number }[]; discountAmount?: number | null },
    itemId?: string | null
  ) {
    const { gross, net } = this.computeJobTotals(job);
    if (itemId) {
      const it = job.items.find((i) => i.id === itemId);
      if (!it) throw new Error("Item not found on job.");
      const lineGross = Math.round((it.quantityActual ?? it.quantityPlanned) * it.unitRate * 100) / 100;
      return { base: lineGross, gross, net };
    }
    return { base: gross, gross, net };
  }

  /** Normalise the discount-type spellings clients send ("fixed"/"flat" = amount, "percentage" = percent). */
  static normalizeDiscountType(raw: unknown): string {
    const t = String(raw || "").trim().toLowerCase();
    if (t === "percent" || t === "percentage" || t === "%") return "percent";
    if (t === "amount" || t === "fixed" || t === "flat") return "amount";
    return t;
  }

  /** PKR amount for a percent/fixed discount, validated against limits. */
  static computeRequestedDiscount(
    discountType: string,
    discountValue: number,
    base: number,
    netRemaining: number
  ) {
    const value = Number(discountValue);
    if (!Number.isFinite(value) || value <= 0) throw new Error("Discount value must be greater than zero.");
    let amount: number;
    if (discountType === "percent") {
      if (value > 100) throw new Error("Discount percentage must be between 0 and 100.");
      amount = (base * value) / 100;
    } else if (discountType === "amount") {
      if (value > base + 0.005) {
        throw new Error(`Discount (PKR ${value}) cannot exceed the amount it applies to (PKR ${base}).`);
      }
      amount = value;
    } else {
      throw new Error("discountType must be 'percent' or 'amount'.");
    }
    amount = Math.round(amount * 100) / 100;
    if (amount > netRemaining + 0.005) {
      throw new Error(
        `Discount (PKR ${amount}) exceeds the remaining amount due on this job (PKR ${netRemaining}).`
      );
    }
    if (amount <= 0) throw new Error("Computed discount is zero — nothing to request.");
    return amount;
  }

  static async requestJobDiscount(
    jobId: string,
    input: { discountType: string; discountValue: number; reason: string; itemId?: string | null; technicianId?: string | null },
    actorName: string
  ) {
    const job = await prisma.job.findUnique({ where: { id: jobId }, include: { items: true } });
    if (!job) throw new Error("Job not found");
    if (job.finalizedAt || ["Finalized", "Verified", "Cancelled", "TechnicianReassigned"].includes(job.status)) {
      throw new Error("Job is finalized/closed. Discounts can no longer be requested.");
    }
    if (!["InProgress", "Paused", "AwaitingFeedback", "CompletedPendingVerification"].includes(job.status)) {
      throw new Error(`Discounts cannot be requested while the job is '${job.status}'.`);
    }
    if (job.isFoc) throw new Error("This is a Free-of-Charge job — there is nothing to discount.");
    const reason = (input.reason || "").trim();
    if (reason.length < 3) throw new Error("Please give a reason for the discount.");

    const pending = await prisma.jobDiscountRequest.findFirst({ where: { jobId, status: "pending" } });
    if (pending) throw new Error("A discount request is already pending for this job. Wait for the office decision.");

    const discountType = this.normalizeDiscountType(input.discountType);
    const { base, net } = this.discountBase(job, input.itemId);
    const amount = this.computeRequestedDiscount(discountType, Number(input.discountValue), base, net);

    const request = await prisma.jobDiscountRequest.create({
      data: {
        jobId,
        itemId: input.itemId || null,
        discountType,
        discountValue: Number(input.discountValue),
        requestedAmount: amount,
        reason,
        status: "pending",
        requestedById: input.technicianId || null,
        requestedByName: actorName,
      },
    });

    await this.logStatusChange(jobId, job.status, job.status, actorName, {
      action: "discount_requested",
      requestId: request.id,
      itemId: input.itemId || null,
      discountType,
      discountValue: Number(input.discountValue),
      requestedAmount: amount,
      reason,
    });

    // Notify the discount approvers (client defect 2026-12-01: "discount
    // option not appearing, no notification"). Approvers are the roles whose
    // default permission map grants jobs.approve_discount (admin, accountant).
    // Best-effort only — a push failure must never fail the request itself.
    try {
      const approvers = await prisma.employee.findMany({
        where: { role: { in: ["admin", "accountant"] }, status: "Active" },
        select: { id: true },
        take: 25,
      });
      for (const approver of approvers) {
        if (input.technicianId && approver.id === input.technicianId) continue;
        await MobilePushService.sendAppRequest({
          recipientId: approver.id,
          senderName: actorName,
          senderRole: "technician",
          type: "GENERAL_MESSAGE",
          title: `Discount requested — ${job.jobNumber}`,
          body: `${actorName} requested PKR ${amount.toLocaleString()} off${input.itemId ? " an item" : " the whole job"}: ${reason}. Open Accounts > Discounts to approve or decline.`,
          priority: "high",
          actionRequired: true,
          payload: { jobId, requestId: request.id, requestedAmount: amount },
        }).catch(() => null);
      }
    } catch (e) {
      console.error("[JobsService] discount request approver notify failed:", e);
    }

    return request;
  }

  static async decideDiscountRequest(
    jobId: string,
    requestId: string,
    decision: "approve" | "reject",
    actorName: string,
    opts?: { note?: string; overrideAmount?: number | null }
  ) {
    const now = new Date();
    const result = await prisma.$transaction(async (tx) => {
      await JobsService.lockJobMutation(tx, jobId);
      const request = await tx.jobDiscountRequest.findUnique({ where: { id: requestId } });
      if (!request || request.jobId !== jobId) throw new Error("Discount request not found for this job.");
      if (request.status !== "pending") throw new Error(`Discount request is already ${request.status}.`);
      const job = await tx.job.findUnique({ where: { id: jobId }, include: { items: true } });
      if (!job) throw new Error("Job not found");
      if (job.finalizedAt) throw new Error("Job is finalized and locked.");
      // Same status window the request/apply paths enforce: without it a
      // pending request on a Cancelled job could still be approved (mutating
      // a dead job's discount), or approved after an invoice was issued,
      // silently changing the billable total behind the issued invoice.
      this.assertDiscountWindowOpen(job);

      if (decision === "reject") {
        const claimed = await tx.jobDiscountRequest.updateMany({
          where: { id: requestId, status: "pending" },
          data: { status: "rejected", decidedBy: actorName, decidedAt: now, decisionNote: opts?.note || null },
        });
        if (claimed.count === 0) throw new Error("Discount request was already decided.");
        return { job, request, amount: 0 };
      }

      const { base, net } = this.discountBase(job, request.itemId);
      let amount: number;
      if (opts?.overrideAmount !== undefined && opts?.overrideAmount !== null && String(opts.overrideAmount) !== "") {
        amount = this.computeRequestedDiscount("amount", Number(opts.overrideAmount), base, net);
      } else {
        amount = this.computeRequestedDiscount(request.discountType, request.discountValue, base, net);
      }

      const claimed = await tx.jobDiscountRequest.updateMany({
        where: { id: requestId, status: "pending" },
        data: {
          status: "approved",
          approvedAmount: amount,
          decidedBy: actorName,
          decidedAt: now,
          decisionNote: opts?.note || null,
        },
      });
      if (claimed.count === 0) throw new Error("Discount request was already decided.");

      const label =
        request.discountType === "percent" ? `${request.discountValue}%` : `PKR ${request.discountValue}`;
      const newDiscount = Math.round(((job.discountAmount || 0) + amount) * 100) / 100;
      const reasonText = `${label} (PKR ${amount}) — ${request.reason}`;
      await tx.job.update({
        where: { id: jobId },
        data: {
          discountAmount: newDiscount,
          discountReason: job.discountReason ? `${job.discountReason}; ${reasonText}` : reasonText,
        },
      });
      return { job, request, amount };
    }, TX_OPTS);

    const { job, request, amount } = result;

    // Requests that came through the legacy mobile action also carry a
    // "[Discount Requested: ...]" marker in the item description. Clear it now
    // that the request is decided, so description-based queues/filters stop
    // showing it as pending.
    if (request.itemId) {
      const reqItem = job.items.find((it) => it.id === request.itemId);
      if (reqItem && reqItem.description.includes("[Discount Requested:")) {
        await prisma.jobItem.update({
          where: { id: reqItem.id },
          data: {
            description: reqItem.description.replace(/\s*\[Discount Requested:[^\]]*\]/gi, "").trim(),
          },
        });
      }
    }

    const updatedJob = await prisma.job.findUnique({ where: { id: jobId }, include: { items: true } });
    const net = updatedJob ? this.computeJobTotals(updatedJob).net : 0;

    await this.logStatusChange(jobId, job.status, job.status, actorName, {
      action: decision === "approve" ? "discount_request_approved" : "discount_request_rejected",
      requestId,
      discountType: request.discountType,
      discountValue: request.discountValue,
      requestedAmount: request.requestedAmount,
      approvedAmount: decision === "approve" ? amount : undefined,
      note: opts?.note || undefined,
      newNetTotal: net,
    });

    const techId = request.requestedById || job.assignedTechnicianId;
    if (techId) {
      MobilePushService.sendAppRequest({
        recipientId: techId,
        senderName: actorName,
        senderRole: "office",
        type: "DISCOUNT_DECISION",
        title: `Discount ${decision === "approve" ? "approved" : "declined"} — ${job.jobNumber}`,
        body:
          decision === "approve"
            ? `PKR ${amount} off. New amount due PKR ${net}.`
            : `Request declined${opts?.note ? `: ${opts.note}` : ""}. Amount due stays PKR ${net}.`,
        priority: "high",
        actionRequired: false,
        payload: { jobId, requestId, decision, approvedAmount: amount, amountDue: net },
      }).catch((e) => console.error("[JobsService] discount decision push failed:", e));
    }

    return prisma.jobDiscountRequest.findUnique({ where: { id: requestId } });
  }

  /**
   * Technician rate-change PROPOSAL (FIX-ALL #8). Finish-screen rates are
   * read-only — office-set rates are the billing truth — so a technician
   * who finds a wrong rate proposes a new one with a note. The proposal
   * changes NOTHING about billing until the office approves it through
   * decideRateChangeRequest. One open proposal per line at a time.
   */
  static async requestRateChange(
    jobId: string,
    jobItemId: string,
    proposedRate: number,
    note: string,
    requestedBy: { id?: string | null; name: string }
  ) {
    const cleanNote = typeof note === "string" ? note.trim() : "";
    if (!cleanNote) throw new Error("A note explaining the proposed rate is required.");
    const rate = Number(proposedRate);
    if (!Number.isFinite(rate) || rate < 0) throw new Error("Proposed rate must be a valid amount (0 or more).");
    if (rate > MAX_JOB_UNIT_RATE) {
      throw new Error(`Proposed rate exceeds the maximum of PKR ${MAX_JOB_UNIT_RATE.toLocaleString()}. Check the rate and retry.`);
    }

    const job = await prisma.job.findUnique({ where: { id: jobId }, include: { items: true } });
    if (!job) throw new Error("Job not found");
    if (job.finalizedAt || ["Finalized", "Verified", "Cancelled", "Canceled", "TechnicianReassigned", "Closed"].includes(job.status)) {
      throw new Error(`Rates cannot be changed on a job in status '${job.status}'.`);
    }
    const item = job.items.find((it) => it.id === jobItemId);
    if (!item) throw new Error("Job line not found.");
    if (Math.abs(rate - Number(item.unitRate)) < 1e-9) {
      throw new Error("The proposed rate is the same as the current rate.");
    }
    const existing = await prisma.jobRateChangeRequest.findFirst({
      where: { jobItemId, status: "pending" },
      select: { id: true },
    });
    if (existing) {
      throw new Error("A rate-change request for this line is already pending with the office.");
    }

    const created = await prisma.jobRateChangeRequest.create({
      data: {
        jobId,
        jobItemId,
        itemDescription: item.description,
        currentRate: Number(item.unitRate),
        proposedRate: rate,
        note: cleanNote,
        requestedById: requestedBy.id || null,
        requestedByName: requestedBy.name,
      },
    });

    await this.logStatusChange(jobId, job.status, job.status, requestedBy.name, {
      action: "rate_change_requested",
      requestId: created.id,
      jobItemId,
      itemDescription: item.description,
      currentRate: Number(item.unitRate),
      proposedRate: rate,
      note: cleanNote,
    });

    return created;
  }

  /**
   * Office decision on a rate-change proposal (FIX-ALL #8), mirroring the
   * discount-decision pattern: pending-claim inside one transaction.
   * Approve applies the proposed rate to the JobItem.unitRate snapshot —
   * the same field billing reads — but never on a finalized job (its
   * invoice is already issued). Reject leaves billing untouched.
   */
  static async decideRateChangeRequest(
    jobId: string,
    requestId: string,
    decision: "approve" | "reject",
    actorName: string,
    opts?: { note?: string }
  ) {
    const now = new Date();
    const result = await prisma.$transaction(async (tx) => {
      await JobsService.lockJobMutation(tx, jobId);
      const request = await tx.jobRateChangeRequest.findUnique({ where: { id: requestId } });
      if (!request || request.jobId !== jobId) throw new Error("Rate change request not found for this job.");
      if (request.status !== "pending") throw new Error(`Rate change request is already ${request.status}.`);
      const job = await tx.job.findUnique({ where: { id: jobId }, include: { items: true } });
      if (!job) throw new Error("Job not found");

      if (decision === "reject") {
        const claimed = await tx.jobRateChangeRequest.updateMany({
          where: { id: requestId, status: "pending" },
          data: { status: "rejected", decidedBy: actorName, decidedAt: now, decisionNote: opts?.note || null },
        });
        if (claimed.count === 0) throw new Error("Rate change request was already decided.");
        return { job, request, appliedRate: null as number | null };
      }

      if (job.finalizedAt || ["Finalized", "Verified", "Cancelled", "Canceled", "TechnicianReassigned", "Closed"].includes(job.status)) {
        throw new Error("Job is finalized and locked; its rates can no longer be changed.");
      }
      const item = job.items.find((it) => it.id === request.jobItemId);
      if (!item) throw new Error("The job line this request refers to no longer exists.");

      const claimed = await tx.jobRateChangeRequest.updateMany({
        where: { id: requestId, status: "pending" },
        data: { status: "approved", decidedBy: actorName, decidedAt: now, decisionNote: opts?.note || null },
      });
      if (claimed.count === 0) throw new Error("Rate change request was already decided.");

      await tx.jobItem.update({
        where: { id: item.id },
        data: { unitRate: Number(request.proposedRate) },
      });
      return { job, request, appliedRate: Number(request.proposedRate) };
    }, TX_OPTS);

    const { job, request, appliedRate } = result;
    const updatedJob = await prisma.job.findUnique({ where: { id: jobId }, include: { items: true } });
    const net = updatedJob ? this.computeJobTotals(updatedJob).net : 0;

    await this.logStatusChange(jobId, job.status, job.status, actorName, {
      action: decision === "approve" ? "rate_change_approved" : "rate_change_rejected",
      requestId,
      jobItemId: request.jobItemId,
      itemDescription: request.itemDescription,
      currentRate: request.currentRate,
      proposedRate: request.proposedRate,
      appliedRate: appliedRate ?? undefined,
      note: opts?.note || undefined,
      newNetTotal: net,
    });
    await AuditService.recordCrudAction({
      actorName,
      actorRole: "office",
      entityType: "JobRateChangeRequest",
      entityId: requestId,
      entityNumber: job.jobNumber,
      actionType: "UPDATE",
      description:
        decision === "approve"
          ? `Approved rate change for Job ${job.jobNumber} line "${request.itemDescription}": PKR ${request.currentRate} → PKR ${request.proposedRate}`
          : `Rejected rate change for Job ${job.jobNumber} line "${request.itemDescription}" (proposed PKR ${request.proposedRate})`,
      stateBefore: { status: "pending", unitRate: request.currentRate },
      stateAfter: { status: decision === "approve" ? "approved" : "rejected", unitRate: appliedRate },
      canRollback: false,
    });

    const techId = request.requestedById || job.assignedTechnicianId;
    if (techId) {
      MobilePushService.sendAppRequest({
        recipientId: techId,
        senderName: actorName,
        senderRole: "office",
        type: "RATE_CHANGE_DECISION",
        title: `Rate change ${decision === "approve" ? "approved" : "declined"} — ${job.jobNumber}`,
        body:
          decision === "approve"
            ? `"${request.itemDescription}" is now billed at PKR ${request.proposedRate}.`
            : `The office kept the current rate for "${request.itemDescription}"${opts?.note ? `: ${opts.note}` : ""}.`,
        priority: "high",
        actionRequired: false,
        payload: { jobId, requestId, decision, proposedRate: request.proposedRate },
      }).catch((e) => console.error("[JobsService] rate change decision push failed:", e));
    }

    return prisma.jobRateChangeRequest.findUnique({ where: { id: requestId } });
  }

  /** Billable totals from ACTUAL quantities (planned as fallback) minus job-level discount. */
  static computeJobTotals(job: {
    items: { quantityActual: number | null; quantityPlanned: number; unitRate: number }[];
    discountAmount?: number | null;
  }) {
    let gross = 0;
    for (const item of job.items) {
      const qty = item.quantityActual ?? item.quantityPlanned;
      gross += qty * item.unitRate;
    }
    gross = Math.round(gross * 100) / 100;
    const discount = Math.round(Math.min(Math.max(0, job.discountAmount || 0), gross) * 100) / 100;
    const net = Math.round((gross - discount) * 100) / 100;
    return { gross, discount, net };
  }

  /**
   * Finalize Job by Accountant:
   * Locks the job (read-only from here), creates/updates the invoice and posts revenue/AR
   * through AccountsPostingService using AccountMappingService roles (no hardcoded codes).
   *
   * Re-finalize after auditor send-back: the total is recomputed. If it differs from what is
   * currently booked, the invoice amount is updated, the active revenue JE(s) are reversed and a
   * fresh revenue JE is posted — all inside ONE transaction. Unchanged totals → no GL activity.
   * Idempotent: calling finalize on an already-Finalized job is a no-op that returns the job.
   */
  /**
   * Works out the job's invoice voucher (Dr AR [+ Dr Discounts] / Cr Service + Goods revenue / Cr output tax).
   * Shared by finalizeJob and generateCustomInvoice so an invoice can never exist without its GL voucher.
   */
  static async prepareJobRevenuePosting(job: Prisma.JobGetPayload<{ include: { items: true; customer: true } }>) {
    const { gross, discount } = this.computeJobTotals(job);
    // FOC / care-of (referred by an external company): the customer pays nothing (invoice 0/paid), but the
    // work is billable to the care-of company. Revenue is recognised now against 1100 AR with the care-of
    // company as the sub-ledger party (no separate COA account per company); recordFocPayment clears it.
    // Material cost was already expensed to COGS when stock was issued.
    const trueFoc = Boolean(job.isFoc);
    const arParty = trueFoc
      ? job.careOfPartyId
        ? { partyType: "care_of", partyId: job.careOfPartyId }
        : { partyType: "customer", partyId: job.customerId }
      : { partyType: "customer", partyId: job.customerId };

    // Sales tax (Settings > Taxes). Re-finalizing reuses the invoice's tax snapshot, so jobs
    // invoiced before tax was switched on never gain tax. FOC jobs: no customer charge, no tax.
    const taxRes = trueFoc ? null : await TaxSettingsService.forJob(job, gross, discount);
    // FOC: tax only when Settings > Taxes "tax FOC company payments" is on (tax-inclusive, same as the payment).
    let focTaxAmount = 0;
    let focTaxAccount: Awaited<ReturnType<typeof TaxSettingsService.accountFor>> | null = null;
    if (trueFoc) {
      const { rates: taxRates, policy: taxPolicy } = await TaxSettingsService.load();
      const focRate = taxPolicy.jobs.taxFocPayments
        ? jobTaxRate(taxPolicy, taxRates, { jobType: job.jobType, careOfPartyId: job.careOfPartyId, customerTaxExempt: false, isFoc: false }, new Date())
        : null;
      const focNet = Math.max(0, Math.round((gross - discount) * 100) / 100);
      focTaxAmount = focRate
        ? computeTax({ gross: focNet, ratePercent: focRate.rate, inclusive: true, applyAfterDiscount: true, rounding: taxPolicy.rounding }).tax
        : 0;
      focTaxAccount = focRate && focTaxAmount > 0 ? await TaxSettingsService.accountFor(focRate, "sales_tax_payable") : null;
      if (!focTaxAccount) focTaxAmount = 0;
    }
    const taxAmount = trueFoc ? focTaxAmount : taxRes?.tax || 0;
    const finalAmount = taxRes ? taxRes.total : Math.max(0, Math.round((gross - discount) * 100) / 100);
    const revenueGross = taxRes ? taxRes.revenueGross : trueFoc ? Math.round((gross - focTaxAmount) * 100) / 100 : gross;
    // Output tax lines: one per rate. A split invoice credits services tax (PRA/SRB, 21202) and goods
    // tax (GST/FBR, 21201) separately ("Accounts Linking" 4a); otherwise one line on the job's rate.
    const taxLines: { accountId: string; amount: number }[] = [];
    const addTaxLine = (accountId: string, amount: number) => {
      const r = Math.round(amount * 100) / 100;
      if (!(r > 0)) return;
      const existing = taxLines.find((t) => t.accountId === accountId);
      if (existing) existing.amount = Math.round((existing.amount + r) * 100) / 100;
      else taxLines.push({ accountId, amount: r });
    };
    if (trueFoc) {
      if (focTaxAccount && focTaxAmount > 0) addTaxLine(focTaxAccount.id, focTaxAmount);
    } else if (taxAmount > 0 && taxRes?.components?.length) {
      for (const c of taxRes.components) {
        const acc = await TaxSettingsService.accountFor(
          { accountRole: c.accountRole },
          c.part === "goods" ? "sales_tax_payable" : "services_tax_payable"
        );
        addTaxLine(acc.id, c.tax);
      }
    } else if (taxAmount > 0 && taxRes?.rate) {
      addTaxLine((await TaxSettingsService.accountFor(taxRes.rate, "sales_tax_payable")).id, taxAmount);
    }
    const taxAccountIds = new Set(taxLines.map((t) => t.accountId));

    // Resolve accounts via AccountMappingService (read-only, before the write transaction)
    const arAccount = await AccountMappingService.resolveAccount({
      transactionType: "job_revenue_receivable",
    });
    // Service revenue follows the job type (installation vs repair); goods sold on the invoice
    // (stock issued, market-purchased items) go to the goods revenue account.
    const revAccount = await AccountMappingService.resolveAccount({
      transactionType: jobRevenueRole(job.jobType),
    });
    const goodsShare = goodsShareOfItems(job.items);
    const goodsAccount =
      goodsShare > 0 ? await AccountMappingService.resolveAccount({ transactionType: "job_revenue_goods" }) : null;
    const discountAccount =
      discount > 0
        ? await AccountMappingService.resolveAccount({
            transactionType: "job_revenue_discount",
          })
        : null;
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const revenueCredit = discount > 0 && discountAccount ? revenueGross : r2(finalAmount - taxAmount);
    // Goods revenue = goods value (less its own tax when prices include tax, less its share of the
    // discount when there is no separate discount account); services take the rest, so it balances.
    const goodsComponent = taxRes?.components?.find((c) => c.part === "goods");
    const goodsGrossValue = r2(gross * goodsShare);
    const goodsDiscount = gross > 0 ? r2((discount * goodsGrossValue) / gross) : 0;
    const goodsCredit = !goodsAccount
      ? 0
      : taxRes?.components?.length
        ? r2(goodsGrossValue - (taxRes.inclusive ? goodsComponent?.tax || 0 : 0) - (discount > 0 && discountAccount ? 0 : goodsDiscount))
        : r2(revenueCredit * goodsShare);
    const serviceCredit = r2(revenueCredit - goodsCredit);
    const revenueCredits: { accountId: string; credit: number }[] = [];
    if (serviceCredit !== 0 || goodsCredit === 0) revenueCredits.push({ accountId: revAccount.id, credit: serviceCredit });
    if (goodsAccount && goodsCredit !== 0) revenueCredits.push({ accountId: goodsAccount.id, credit: goodsCredit });

    const postingLines: { accountId: string; debit: number; credit: number; partyType?: string; partyId?: string }[] = [];
    if (trueFoc && (finalAmount <= 0 || !job.careOfPartyId)) {
      // Nothing billable: FOC with no care-of company means nobody owes us for this job, so no AR is
      // booked against the customer (whose invoice is 0 / paid).
    } else if (discount > 0 && discountAccount) {
      postingLines.push({ accountId: arAccount.id, debit: finalAmount, credit: 0, ...arParty });
      postingLines.push({ accountId: discountAccount.id, debit: discount, credit: 0 });
      for (const rc of revenueCredits) postingLines.push({ accountId: rc.accountId, debit: 0, credit: rc.credit });
    } else {
      postingLines.push({ accountId: arAccount.id, debit: finalAmount, credit: 0, ...arParty });
      for (const rc of revenueCredits) postingLines.push({ accountId: rc.accountId, debit: 0, credit: rc.credit });
    }
    if (postingLines.length > 0) {
      for (const t of taxLines) postingLines.push({ accountId: t.accountId, debit: 0, credit: t.amount });
    }
    const hasAmount = postingLines.some((l) => l.debit > 0 || l.credit > 0);
    return {
      gross,
      discount,
      trueFoc,
      taxRes,
      taxAmount,
      finalAmount,
      arAccount,
      taxLines,
      taxAccountIds,
      discountAccount,
      revenueCredits,
      postingLines,
      hasAmount,
    };
  }

  /**
   * Brings the job's "job_revenue" voucher in line with `prep`: nothing is posted when the booked
   * voucher already matches; otherwise the old voucher(s) are reversed and one fresh voucher posted.
   * Must run inside the caller's transaction.
   */
  static async syncJobRevenueGL(
    tx: Prisma.TransactionClient,
    job: { id: string; jobNumber: string; customer: { name: string } },
    prep: Awaited<ReturnType<typeof JobsService.prepareJobRevenuePosting>>,
    accountantName: string,
    opts?: { date?: Date }
  ) {
    const { trueFoc, finalAmount, arAccount, taxAccountIds, discountAccount } = prep;
    let taxLines = prep.taxLines.map((t) => ({ ...t }));
    let revenueCredits = prep.revenueCredits.map((r) => ({ ...r }));
    let postingLines = prep.postingLines.map((l) => ({ ...l }));
    let hasAmount = prep.hasAmount;
    let expectedArNet = finalAmount;
    const r2 = (n: number) => Math.round(n * 100) / 100;
    // Active (non-reversed) revenue entries for this job
    const activeRevenue = await tx.journalEntry.findMany({
      where: { refType: "job_revenue", refId: job.id, status: "posted" },
      include: { lines: true },
      orderBy: { postedAt: "asc" },
    });
    const bookedNet =
      Math.round(
        activeRevenue.reduce(
          (sum, je) =>
            sum +
            je.lines
              .filter((l) => l.accountId === arAccount.id)
              .reduce((a, l) => a + (l.debit - l.credit), 0),
          0
        ) * 100
      ) / 100;
    // Revenue is compared account by account (service / goods), so a change in the split re-posts.
    const bookedByRevenueAccount = new Map<string, number>();
    for (const je of activeRevenue) {
      for (const l of je.lines) {
        if (l.accountId === arAccount.id || taxAccountIds.has(l.accountId) || l.accountId === discountAccount?.id) continue;
        bookedByRevenueAccount.set(l.accountId, r2((bookedByRevenueAccount.get(l.accountId) || 0) + (l.credit - l.debit)));
      }
    }
    const expectedByRevenueAccount = new Map<string, number>();
    for (const rc of revenueCredits) {
      expectedByRevenueAccount.set(rc.accountId, r2((expectedByRevenueAccount.get(rc.accountId) || 0) + rc.credit));
    }
    let revenueUnchanged = Array.from(new Set([...bookedByRevenueAccount.keys(), ...expectedByRevenueAccount.keys()])).every(
      (id) => Math.abs((bookedByRevenueAccount.get(id) || 0) - (expectedByRevenueAccount.get(id) || 0)) < 0.005
    );
    // Tax is compared account by account too (services tax vs goods tax).
    let taxUnchanged = taxLines.every((t) => {
      const booked = activeRevenue.reduce(
        (sum, je) => sum + je.lines.filter((l) => l.accountId === t.accountId).reduce((a, l) => a + (l.credit - l.debit), 0),
        0
      );
      return Math.abs(Math.round(booked * 100) / 100 - t.amount) < 0.005;
    });
    // Legacy FOC pre-finalize payments (pass4 D-5): a payment recorded
    // before finalize credited revenue directly, and finalize used to
    // skip booking entirely — the unpaid balance had no AR. Now book
    // only the REMAINING receivable/revenue/tax: cash already received
    // (Dr cash in the foc_payment journals) is netted off, revenue/tax
    // already credited there is not credited again. Payments that
    // cleared AR (revenueCredited = 0) need no adjustment: re-finalize
    // re-books the full AR and the earlier AR credit nets against it.
    if (trueFoc && activeRevenue.length === 0) {
      const focJournals = await tx.journalEntry.findMany({
        where: { refType: "foc_payment", refId: job.id, status: "posted" },
        include: { lines: true },
      });
      let focCash = 0;
      let revenueCredited = 0;
      const taxCreditedByAccount = new Map<string, number>();
      for (const je of focJournals) {
        for (const l of je.lines) {
          if (l.debit > 0 && l.accountId !== arAccount.id && l.accountId !== discountAccount?.id) focCash += l.debit;
          if (l.credit > 0 && l.accountId !== arAccount.id) {
            if (taxAccountIds.has(l.accountId)) {
              taxCreditedByAccount.set(l.accountId, r2((taxCreditedByAccount.get(l.accountId) || 0) + l.credit));
            } else {
              revenueCredited += l.credit;
            }
          }
        }
      }
      focCash = r2(focCash);
      revenueCredited = r2(revenueCredited);
      if (revenueCredited > 0.005) {
        expectedArNet = Math.max(0, r2(finalAmount - focCash));
        const revenueTotal = revenueCredits.reduce((a, r) => a + r.credit, 0);
        const remainingRevenue = Math.max(0, r2(revenueTotal - revenueCredited));
        revenueCredits = revenueCredits
          .map((r) => ({ ...r, credit: revenueTotal > 0 ? r2((r.credit / revenueTotal) * remainingRevenue) : 0 }))
          .filter((r) => r.credit > 0.005);
        // Rounding: force the split to sum to remainingRevenue exactly.
        const splitSum = revenueCredits.reduce((a, r) => a + r.credit, 0);
        if (revenueCredits.length && Math.abs(splitSum - remainingRevenue) >= 0.005) {
          revenueCredits[0].credit = r2(revenueCredits[0].credit + (remainingRevenue - splitSum));
        }
        taxLines = taxLines
          .map((t) => ({ ...t, amount: Math.max(0, r2(t.amount - (taxCreditedByAccount.get(t.accountId) || 0))) }))
          .filter((t) => t.amount > 0.005);
        const discountDebit = postingLines.find((l) => discountAccount && l.accountId === discountAccount.id)?.debit || 0;
        const arPartyLine = postingLines.find((l) => l.accountId === arAccount.id);
        postingLines = [
          ...(expectedArNet > 0.005 && arPartyLine ? [{ ...arPartyLine, debit: expectedArNet }] : []),
          ...(discountDebit > 0 && remainingRevenue > 0.005 && discountAccount
            ? [{ accountId: discountAccount.id, debit: discountDebit, credit: 0 }]
            : []),
          ...revenueCredits.map((r) => ({ accountId: r.accountId, debit: 0, credit: r.credit })),
          ...taxLines.map((t) => ({ accountId: t.accountId, debit: 0, credit: t.amount })),
        ];
        hasAmount = postingLines.some((l) => l.debit > 0.005 || l.credit > 0.005);
        if (!hasAmount) postingLines = [];
        const adjExpected = new Map<string, number>();
        for (const rc of revenueCredits) adjExpected.set(rc.accountId, r2((adjExpected.get(rc.accountId) || 0) + rc.credit));
        revenueUnchanged = Array.from(new Set([...bookedByRevenueAccount.keys(), ...adjExpected.keys()])).every(
          (id) => Math.abs((bookedByRevenueAccount.get(id) || 0) - (adjExpected.get(id) || 0)) < 0.005
        );
        taxUnchanged = taxLines.every((t) => {
          const booked = activeRevenue.reduce(
            (sum, je) => sum + je.lines.filter((l) => l.accountId === t.accountId).reduce((a, l) => a + (l.credit - l.debit), 0),
            0
          );
          return Math.abs(Math.round(booked * 100) / 100 - t.amount) < 0.005;
        });
      }
    }
    const glUnchanged =
      (activeRevenue.length > 0 || !hasAmount) &&
      Math.abs(bookedNet - expectedArNet) < 0.005 &&
      revenueUnchanged &&
      taxUnchanged;

    let reversedEntryIds: string[] = [];
    let revenueEntryId: string | null = activeRevenue[0]?.id ?? null;
    if (!glUnchanged) {
      for (const je of activeRevenue) {
        const rev = await AccountsPostingService.reverseEntry({
          journalEntryId: je.id,
          reversedBy: accountantName,
          reason: `Re-finalize of Job ${job.jobNumber}: total revised ${bookedNet} -> ${finalAmount}`,
          tx,
        });
        reversedEntryIds.push(rev.id);
      }
      revenueEntryId = null;
      if (hasAmount) {
        const entry = await AccountsPostingService.post({
          memo: `${activeRevenue.length ? "Revised revenue" : "Revenue"} recognition for Job ${job.jobNumber} (${job.customer.name})`,
          refType: "job_revenue",
          refId: job.id,
          postedBy: accountantName,
          lines: postingLines,
          ...(opts?.date ? { date: opts.date } : {}),
          tx,
        });
        revenueEntryId = entry.id;
      }
    }
    return { glUnchanged, reversedEntryIds, revenueEntryId, activeRevenueCount: activeRevenue.length, bookedNet };
  }

  /**
   * Feedback finalize gate state (FIX-ALL #3). Satisfied when a decisive
   * customer feedback call (approved / disapproved) exists for the job, or
   * a manager/admin override with a mandatory reason was recorded.
   */
  static async feedbackGateState(job: {
    id: string;
    feedbackOverrideBy?: string | null;
    feedbackOverrideAt?: Date | null;
    feedbackOverrideReason?: string | null;
  }): Promise<{
    satisfied: boolean;
    via: "feedback" | "override" | null;
    override: { by: string; at: Date; reason: string } | null;
  }> {
    if (job.feedbackOverrideBy && job.feedbackOverrideAt && job.feedbackOverrideReason) {
      return {
        satisfied: true,
        via: "override",
        override: {
          by: job.feedbackOverrideBy,
          at: job.feedbackOverrideAt,
          reason: job.feedbackOverrideReason,
        },
      };
    }
    const decisive = await prisma.feedbackCall.findFirst({
      where: { jobId: job.id, outcome: { in: ["approved", "disapproved"] } },
      select: { id: true },
    });
    return { satisfied: Boolean(decisive), via: decisive ? "feedback" : null, override: null };
  }

  /**
   * Manager/admin override of the feedback finalize gate (FIX-ALL #3).
   * The reason is mandatory; the override is stored on the job (shown on
   * the job everywhere) and written to the audit trail + status history.
   */
  static async overrideFeedbackGate(jobId: string, actorName: string, reason: string) {
    const cleanReason = typeof reason === "string" ? reason.trim() : "";
    if (!cleanReason) throw new Error("A reason is required to override the feedback gate.");
    const job = await prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new Error("Job not found");
    if (job.finalizedAt) throw new Error("Job is already finalized; the feedback gate no longer applies.");
    const updated = await prisma.job.update({
      where: { id: jobId },
      data: {
        feedbackOverrideBy: actorName,
        feedbackOverrideAt: new Date(),
        feedbackOverrideReason: cleanReason,
      },
    });
    await this.logStatusChange(jobId, job.status, job.status, actorName, {
      action: "feedback_gate_override",
      reason: cleanReason,
    });
    await AuditService.recordCrudAction({
      actorName,
      actorRole: "manager",
      entityType: "Job",
      entityId: jobId,
      entityNumber: job.jobNumber,
      actionType: "UPDATE",
      description: `Feedback-gate override for Job ${job.jobNumber}: ${cleanReason}`,
      stateBefore: { feedbackOverrideBy: job.feedbackOverrideBy || null },
      stateAfter: { feedbackOverrideBy: actorName, feedbackOverrideReason: cleanReason },
      canRollback: false,
    });
    return updated;
  }

  /**
   * Material-return gate for job final (module 08, client meeting
   * 2026-12-24): a job cannot be finalized — or verified — while material
   * issued to it is still unaccounted for. Three checks, most actionable
   * first, all coded STOCK_NOT_RETURNED (apiError maps it to HTTP 400):
   *   1. a filed stock return still awaiting storekeeper acknowledgement
   *      (finalizing first used to deadlock the job: acknowledgement was
   *      refused on a finalized job, verification was refused while the
   *      return stayed unacknowledged, and only an auditor send-back that
   *      reverses revenue/invoice could escape);
   *   2. an inventory request still pending / partially issued (it can
   *      never be fulfilled once the job leaves InProgress/Paused, so it
   *      would strand in the storekeeper queue forever — the storekeeper
   *      closes it with the reject_request action, note mandatory);
   *   3. leftover stock per getJobStockClearance (planned/issued − used
   *      − acknowledged-returned − misplaced > 0 on a physical line),
   *      the same math expense clearance/hisaab already enforce.
   * The gate sits at finalize, not completeJob: the technician completes
   * at the customer site and physically returns unused material to the
   * warehouse afterwards, so an acknowledged return cannot exist yet at
   * completion time. Between completion and finalize every escape stays
   * open (file + acknowledge a return, record_stock_return, report
   * misplaced, reject an open request, correct actuals).
   */
  static async assertMaterialReturnsClearForFinal(job: { id: string; jobNumber: string }) {
    const unacked = await prisma.stockReturn.findMany({
      where: { jobId: job.id, acknowledgedAt: null },
      select: { item: true, qtyReturned: true },
      orderBy: { createdAt: "asc" },
    });
    if (unacked.length > 0) {
      const list = unacked.map((r) => `${r.item} (${r.qtyReturned})`).join(", ");
      const err: any = new Error(
        `Job ${job.jobNumber} cannot be finalized: ${unacked.length} stock return(s) are still ` +
          `unacknowledged by the storekeeper — ${list}. The storekeeper must acknowledge the ` +
          `return(s) in the Storekeeper Queue before this job can be finalized.`
      );
      err.code = "STOCK_NOT_RETURNED";
      throw err;
    }
    const openRequests = await prisma.inventoryRequest.findMany({
      where: { jobId: job.id, status: { in: ["pending", "partially_issued"] } },
      select: { item: true, qtyRequested: true, qtyIssued: true, status: true },
      orderBy: { createdAt: "asc" },
    });
    if (openRequests.length > 0) {
      const list = openRequests
        .map((r) => `${r.item} (${r.qtyIssued}/${r.qtyRequested} issued, ${r.status})`)
        .join(", ");
      const err: any = new Error(
        `Job ${job.jobNumber} cannot be finalized: ${openRequests.length} inventory request(s) are ` +
          `still open — ${list}. Stock can no longer be issued to a completed job, so the ` +
          `storekeeper must reject/close the open request(s) with a note before finalizing.`
      );
      err.code = "STOCK_NOT_RETURNED";
      throw err;
    }
    const clearance = await this.getJobStockClearance(job.id);
    if (clearance.blocked) {
      const list = clearance.outstanding
        .map((o) => `${o.description} (${o.qty % 1 === 0 ? o.qty.toFixed(0) : o.qty})`)
        .join(", ");
      const err: any = new Error(
        `Job ${job.jobNumber} cannot be finalized: leftover material has not been returned to ` +
          `the warehouse — ${list}. Return the material and have the storekeeper acknowledge ` +
          `the return (or report it misplaced) before finalizing.`
      );
      err.code = "STOCK_NOT_RETURNED";
      throw err;
    }
  }

  static async finalizeJob(jobId: string, accountantName: string) {
    const pre = await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true, customer: true },
    });
    if (!pre) throw new Error("Job not found");
    if (pre.status === "Finalized" && pre.finalizedAt) {
      return pre; // idempotent (double-click / hisaab finalizeAndLock replay)
    }
    if (pre.status !== "CompletedPendingVerification") {
      throw new Error(`Job must be 'CompletedPendingVerification' to finalize.`);
    }

    // Everything that decides the invoice total runs INSIDE the
    // job_mutation lock on a fresh read (pass4 D-2): previously the
    // totals were prepared before the transaction, so a concurrent
    // add_service committed a line the invoice excluded. Add/remove
    // service, discount and billing doors take the same lock.
    let finalizedInvoiceNumber: string | null = null;
    let finalAmount = 0;
    let alreadyFinalized = false;
    const result = await prisma.$transaction(async (tx) => {
      await JobsService.lockJobMutation(tx, jobId);
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `job_billing:${jobId}`);
      const job = await tx.job.findUnique({
        where: { id: jobId },
        include: { items: true, customer: true },
      });
      if (!job) throw new Error("Job not found");
      if (job.status === "Finalized" && job.finalizedAt) {
        alreadyFinalized = true;
        return job;
      }
      if (job.status !== "CompletedPendingVerification") {
        throw new Error("Job status changed while finalizing (already finalized?). Refresh and retry.");
      }
      const pendingDiscountRequests = await tx.jobDiscountRequest.count({
        where: { jobId, status: "pending" },
      });
      if (pendingDiscountRequests > 0) {
        throw new Error(
          `Job ${job.jobNumber} has ${pendingDiscountRequests} pending discount request(s). Approve or reject them before finalizing.`
        );
      }
      // Feedback gate (FIX-ALL #3) + material-return gate (module 08),
      // re-checked on the fresh row inside the lock.
      const gateState = await JobsService.feedbackGateState(job);
      if (!gateState.satisfied) {
        const err: any = new Error(
          `Job ${job.jobNumber} cannot be finalized: customer feedback has not been recorded for this job. ` +
            `Record the feedback call, or have a manager record a feedback-gate override with a reason.`
        );
        err.code = "FEEDBACK_REQUIRED";
        throw err;
      }
      await this.assertMaterialReturnsClearForFinal(job);
      if (job.isFoc && !job.focApprovedBy) {
        throw new Error(
          `Job ${job.jobNumber} is marked FOC but the FOC approval is still pending. A jobs.approve_foc holder must approve it (Billing panel) before finalizing.`
        );
      }

      const prep = await this.prepareJobRevenuePosting(job);
      const { gross, discount, taxRes, taxAmount } = prep;
      finalAmount = prep.finalAmount;
      const wasSentBack = job.qualityFlag === "sent_back";

      const claimed = await tx.job.updateMany({
        where: { id: jobId, status: "CompletedPendingVerification" },
        data: {
          status: "Finalized",
          finalizedAt: new Date(),
          qualityFlag: wasSentBack ? null : job.qualityFlag,
        },
      });
      if (claimed.count === 0) {
        throw new Error("Job status changed while finalizing (already finalized?). Refresh and retry.");
      }

      const gl = await JobsService.syncJobRevenueGL(tx, job, prep, accountantName);
      const { glUnchanged, reversedEntryIds, revenueEntryId } = gl;

      // Invoice: create once; on re-finalize update amount AND un-cancel
      // (pass4 D-4: after auditor send-back the invoice stayed cancelled
      // with the new amount, invisible to receipts/AR aging).
      const existingInvoice = await tx.invoice.findFirst({
        where: { jobId: job.id },
        orderBy: { createdAt: "desc" },
      });
      let invoiceNumber = existingInvoice?.invoiceNumber;
      const invoiceAmountBefore: number | null = existingInvoice?.amount ?? null;
      if (!existingInvoice) {
        invoiceNumber = await DocumentSequenceService.nextInvoiceNumber(tx);
        await tx.invoice.create({
          data: {
            invoiceNumber,
            jobId: job.id,
            customerId: job.customerId,
            customerName: job.customer.name,
            amount: job.isFoc ? 0 : finalAmount,
            status: job.isFoc ? "paid" : "unpaid",
            balanceDue: job.isFoc ? 0 : finalAmount,
            taxApplied: true,
            subtotal: gross,
            discountAmount: discount,
            ...invoiceTaxSnapshot(taxRes, taxAmount),
            taxAmount,
          },
        });
        if (finalAmount > 0 && !job.isFoc) {
          await SubLedgerService.recordCustomerEntry({
            customerId: job.customerId,
            entryType: "invoice",
            documentNumber: invoiceNumber!,
            journalEntryId: revenueEntryId || undefined,
            debit: finalAmount,
            credit: 0,
            notes: `Invoice for finalized Job ${job.jobNumber}`,
            tx,
          });
        }
      } else {
        const wasCancelled = (existingInvoice.status || "").toLowerCase() === "cancelled";
        const amountPaid = Math.round((existingInvoice.amountPaid || 0) * 100) / 100;
        if (job.isFoc) {
          await tx.invoice.update({
            where: { id: existingInvoice.id },
            data: { amount: 0, status: "paid", subtotal: gross, discountAmount: discount, taxAmount, balanceDue: 0 },
          });
        } else {
          const status =
            finalAmount > 0.005 && amountPaid >= finalAmount - 0.005
              ? "paid"
              : amountPaid > 0.005
                ? "partially_paid"
                : "unpaid";
          await tx.invoice.update({
            where: { id: existingInvoice.id },
            data: {
              amount: finalAmount,
              subtotal: gross,
              discountAmount: discount,
              taxAmount,
              status,
              balanceDue: Math.max(0, Math.round((finalAmount - amountPaid) * 100) / 100),
            },
          });
          if (wasCancelled && finalAmount > 0.005) {
            // Send-back reversed the sub-ledger debit in full; reinstate
            // the full (possibly corrected) amount, not just the delta.
            await SubLedgerService.recordCustomerEntry({
              customerId: job.customerId,
              entryType: "invoice",
              documentNumber: existingInvoice.invoiceNumber,
              journalEntryId: revenueEntryId || undefined,
              debit: finalAmount,
              credit: 0,
              notes: `Invoice reinstated on re-finalization of Job ${job.jobNumber} after auditor send-back`,
              tx,
            });
          } else {
            const invoiceDelta = Math.round((finalAmount - (existingInvoice.amount || 0)) * 100) / 100;
            if (invoiceDelta !== 0) {
              await SubLedgerService.recordCustomerEntry({
                customerId: job.customerId,
                entryType: invoiceDelta > 0 ? "invoice" : "credit_note",
                documentNumber: `${existingInvoice.invoiceNumber}-ADJ`,
                journalEntryId: revenueEntryId || undefined,
                debit: invoiceDelta > 0 ? invoiceDelta : 0,
                credit: invoiceDelta < 0 ? Math.abs(invoiceDelta) : 0,
                notes: `Re-finalization adjustment for Job ${job.jobNumber}: ${existingInvoice.amount} -> ${finalAmount}`,
                tx,
              });
            }
          }
        }
      }

      // Customer paid in advance (Cr 21105)? Adjust it against this invoice: Dr Advances / Cr AR.
      let advanceAdjusted = 0;
      if (!job.isFoc && finalAmount > 0) {
        const inv = await tx.invoice.findFirst({ where: { jobId: job.id }, orderBy: { createdAt: "desc" } });
        if (inv) advanceAdjusted = await CustomerReceiptService.applyAdvancesToInvoice(tx, { invoiceId: inv.id, postedBy: accountantName });
      }

      finalizedInvoiceNumber = invoiceNumber ?? null;
      await tx.jobStatusHistory.create({
        data: {
          jobId,
          fromStatus: "CompletedPendingVerification",
          toStatus: "Finalized",
          changedBy: accountantName,
          metaJson: JSON.stringify({
            invoiceNumber,
            finalAmount,
            gross,
            discount,
            reFinalize: Boolean(existingInvoice) || gl.activeRevenueCount > 0,
            isFoc: job.isFoc,
            invoiceAmountBefore,
            glUnchanged,
            reversedEntryIds,
            revenueEntryId,
            advanceAdjusted,
          }),
        },
      });

      return await tx.job.findUnique({ where: { id: jobId } });
    }, { maxWait: 10000, timeout: 30000 });

    if (!alreadyFinalized) {
      await this.logStatusChange(jobId, "CompletedPendingVerification", "Finalized", accountantName, {
        action: "finalize",
        invoiceNumber: finalizedInvoiceNumber,
        finalAmount,
      });
      await AutoExpenseService.syncCommissionForJob(jobId);
    }

    return result!;
  }

  /**
   * Admin / Auditor verification:
   * Checklist-gated approval (work confirmed / payment reconciled / inventory returned).
   * Called after Call Center feedback is completed (or on Finalized jobs) to audit and approve.
   */
  static async verifyJob(
    jobId: string,
    adminName: string,
    checklist: { workConfirmed: boolean; paymentReconciled: boolean; inventoryReturned: boolean }
  ) {
    // A missing/malformed checklist is a caller error (400), not a 500
    // with internals (deep audit 2026-12-16, jobs J-11).
    if (
      !checklist ||
      typeof checklist !== "object" ||
      typeof checklist.workConfirmed !== "boolean" ||
      typeof checklist.paymentReconciled !== "boolean" ||
      typeof checklist.inventoryReturned !== "boolean"
    ) {
      throw new Error(
        "Verification checklist is required: confirm workConfirmed, paymentReconciled and inventoryReturned (true/false) to verify the job."
      );
    }
    const job = await prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new Error("Job not found");

    if (job.status !== "Finalized" && job.status !== "CompletedPendingVerification") {
      throw new Error(
        `Job must be awaiting audit (CompletedPendingVerification or Finalized) before it can be verified. Current status: ${job.status}.`
      );
    }

    if (!checklist.workConfirmed || !checklist.paymentReconciled || !checklist.inventoryReturned) {
      throw new Error(
        "All verification checklist items (Work Confirmed, Payment Reconciled, Inventory Returned) must be confirmed to verify the job."
      );
    }

    // The checklist booleans are client attestations; cross-check the
    // server-verifiable facts behind "Inventory Returned" with the same
    // material-return gate finalizeJob enforces (module 08): no
    // unacknowledged return, no open inventory request, no leftover
    // stock. This also covers jobs finalized before the gate existed —
    // acknowledgement of a pre-filed return stays possible on a
    // Finalized job (InventoryService), and open requests can still be
    // rejected, so a legacy job is blocked with a named escape, never
    // deadlocked. Auto-finalize below re-runs the gate via finalizeJob.
    try {
      await this.assertMaterialReturnsClearForFinal(job);
    } catch (err: any) {
      const wrapped: any = new Error(
        `Cannot verify Job ${job.jobNumber}: ${String(err?.message || err).replace(
          `Job ${job.jobNumber} cannot be finalized: `,
          ""
        )}`
      );
      wrapped.code = err?.code || "STOCK_NOT_RETURNED";
      throw wrapped;
    }

    // If job was in CompletedPendingVerification without finalizedAt, auto-finalize to post revenue & invoice
    if (job.status === "CompletedPendingVerification") {
      // A finalize failure (unmapped account, locked period, pending discount) must stop verification:
      // verifying anyway left jobs Verified with no invoice voucher and no revenue in the GL.
      try {
        await this.finalizeJob(jobId, adminName);
      } catch (err: any) {
        throw new Error(`Cannot verify Job ${job.jobNumber}: posting its invoice failed - ${err.message}`);
      }
    }

    // Status-scoped flip from the EXPECTED status only (pass4 D-11):
    // Finalized at entry, or Finalized after auto-finalize. Claiming
    // whatever status is current let a concurrent send-back to
    // CompletedPendingVerification be overwritten to Verified with its
    // invoice cancelled and revenue reversed.
    const claimed = await prisma.job.updateMany({
      where: { id: jobId, status: "Finalized" },
      data: {
        status: "Verified",
        verifiedAt: new Date(),
        verifiedChecklist: JSON.stringify(checklist),
        qualityFlag: "clean",
      },
    });
    if (claimed.count === 0) {
      throw new Error(`Job ${job.jobNumber} changed while it was being verified. Refresh and retry.`);
    }
    const updated = (await prisma.job.findUnique({ where: { id: jobId } })) as any;

    await this.logStatusChange(jobId, job.status, "Verified", adminName, {
      checklist,
      action: "auditor_approved",
    });

    await AutoExpenseService.syncCommissionForJob(jobId);

    return updated;
  }

  /**
   * Auditor / supervisor send-back & disapproval:
   * Disapproves a job awaiting audit with a required note and targets rework or dispute.
   */
  static async sendBackFromVerification(
    jobId: string,
    actorName: string,
    note: string,
    targetStatus?: "InProgress" | "AwaitingFeedback" | "CompletedPendingVerification"
  ) {
    const job = await prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new Error("Job not found");
    if (job.status !== "Finalized" && job.status !== "CompletedPendingVerification") {
      throw new Error(
        `Only jobs in audit review (CompletedPendingVerification or Finalized) can be disapproved/sent back. Current status: ${job.status}.`
      );
    }
    const reason = (note || "").trim();
    if (!reason) {
      throw new Error("A reason / note is required to disapprove or send back the job.");
    }

    // targetStatus is client-supplied (the route passes the payload value
    // through): whitelist it at runtime. The TS union type alone let a
    // jobs.verify holder send a job to ANY status string — "Verified"
    // (skipping the checklist), "Cancelled" (bypassing every cancel guard),
    // or "Created" (resurrecting a job whose revenue was just reversed).
    const ALLOWED_SEND_BACK_TARGETS = ["InProgress", "AwaitingFeedback", "CompletedPendingVerification"];
    if (targetStatus !== undefined && targetStatus !== null && !ALLOWED_SEND_BACK_TARGETS.includes(targetStatus as string)) {
      throw new Error(`Invalid send-back target status '${targetStatus}'. Allowed: ${ALLOWED_SEND_BACK_TARGETS.join(", ")}.`);
    }

    const nextStatus = targetStatus || (job.status === "Finalized" ? "CompletedPendingVerification" : "InProgress");

    // Reverse recognised revenue, cancel the job's invoices and move the job back, all in ONE
    // transaction. Any failure (e.g. an invoice already has customer receipts, or the period is
    // locked) throws and rolls everything back, so the books and invoices never disagree.
    const updated = await prisma.$transaction(
      async (tx) => {
        await JobsService.lockJobMutation(tx, jobId);
        // Claim the transition FIRST from the observed status (pass4
        // D-11): a concurrent verify that already flipped the job to
        // Verified makes this claim fail instead of being overwritten;
        // if this claim wins, verify's Finalized-only claim fails. Any
        // reversal failure below rolls the claim back with everything.
        const claimed = await tx.job.updateMany({
          where: { id: jobId, status: job.status },
          data: {
            status: nextStatus,
            finalizedAt: null,
            qualityFlag: "disputed",
            verifiedAt: null,
            verifiedChecklist: null,
          },
        });
        if (claimed.count === 0) {
          throw new Error(`Job ${job.jobNumber} changed while it was being sent back. Refresh and retry.`);
        }
        if (job.status === "Finalized") {
          const invoices = await tx.invoice.findMany({ where: { jobId } });
          for (const inv of invoices) {
            const st = (inv.status || "").toLowerCase();
            if (st === "cancelled") continue;
            const receipts = await tx.journalEntry.count({
              where: { refType: "customer_payment", refId: inv.id, status: "posted" },
            });
            if (receipts > 0 || st === "partially_paid" || (st === "paid" && (inv.amount || 0) > 0.005)) {
              throw new Error(
                `Cannot send back Job ${job.jobNumber}: invoice ${inv.invoiceNumber} already has customer receipts (status ${inv.status}). Reverse the receipts first.`
              );
            }
          }

          const activeRevenueEntries = await tx.journalEntry.findMany({
            where: { refType: "job_revenue", refId: jobId, status: "posted" },
          });
          for (const entry of activeRevenueEntries) {
            // Also cancels the job's invoices and mirrors the AR sub-ledger (see reverseDocumentEffects).
            await AccountsPostingService.reverseEntry({
              journalEntryId: entry.id,
              reversedBy: actorName || "Auditor",
              reason: `Auditor rejection/send-back of Job ${job.jobNumber}: ${reason}`,
              tx,
            });
          }

          // Cancel any remaining open invoice (statuses are stored lowercase; match legacy casing too).
          await tx.invoice.updateMany({
            where: {
              jobId,
              status: {
                in: ["draft", "unpaid", "issued", "sent", "open", "paid", "Draft", "Unpaid", "Issued", "Sent", "Open", "Paid"],
              },
            },
            data: { status: "cancelled" },
          });
        }

        return tx.job.findUnique({ where: { id: jobId } });
      },
      { maxWait: 10000, timeout: 30000 }
    );

    await this.logStatusChange(jobId, job.status, nextStatus, actorName, {
      action: "auditor_disapproved",
      note: reason,
      supervisorOverride: true,
    });

    // A job sent back to InProgress is no longer completed — the sync
    // removes its pending auto commission (paid claims stay locked).
    await AutoExpenseService.syncCommissionForJob(jobId);

    return updated;
  }

  /**
   * Jobs awaiting auditor action:
   * Includes jobs where call-center feedback completed (CompletedPendingVerification)
   * as well as accountant-locked (Finalized) jobs awaiting auditor sign-off.
   */
  private static verificationWhere(opts?: { search?: string; includeSentBack?: boolean }) {
    const where: any = {
      OR: [
        { status: "CompletedPendingVerification" },
        { status: "Finalized" },
      ],
    };
    if (!opts?.includeSentBack) {
      // NULL-safe (deep audit 2026-12-16, jobs J-01): qualityFlag is
      // NULL until verify/send-back, and `NULL NOT IN (...)` is NULL in
      // Postgres — the old filter hid every normal job (35 awaiting,
      // queue showed 0). Send-back actually sets "disputed", so exclude
      // both markers while keeping NULL rows visible. The status OR
      // must AND with the flag OR, not replace it.
      where.AND = [
        { OR: [{ status: "CompletedPendingVerification" }, { status: "Finalized" }] },
        {
          OR: [
            { qualityFlag: null },
            { qualityFlag: { notIn: ["sent_back", "disputed"] } },
          ],
        },
      ];
      delete where.OR;
    }
    if (opts?.search) {
      const q = opts.search;
      const searchClause = [
        { jobNumber: { contains: q, mode: "insensitive" } },
        { manualJobNumber: { contains: q, mode: "insensitive" } },
        { remarks: { contains: q, mode: "insensitive" } },
        { customer: { name: { contains: q, mode: "insensitive" } } },
      ];
      where.AND = [...(where.AND || []), { OR: searchClause }];
    }
    return where;
  }

  static async countVerificationQueue(opts?: { search?: string; includeSentBack?: boolean }) {
    return prisma.job.count({ where: this.verificationWhere(opts) });
  }

  static async getVerificationQueue(opts?: { search?: string; includeSentBack?: boolean; limit?: number; offset?: number }) {
    const where = this.verificationWhere(opts);

    // Light queue rows (pass5-02 P5-3): the old include shipped every
    // Job scalar incl. base64 completionPhotos for the whole page —
    // 26.3 MB for 87 jobs, page stuck on "Loading…". Photos are fetched
    // per job when the auditor opens Approve (?photosFor= on the route);
    // the full detail already loads via JobDetailSection. Relations the
    // queue table never renders (inventory/stock/hisaab/history) are
    // dropped; expense claims stay as light totals rows.
    return prisma.job.findMany({
      where,
      select: {
        id: true,
        jobNumber: true,
        manualJobNumber: true,
        jobType: true,
        remarks: true,
        status: true,
        assignedTechnicianId: true,
        isFoc: true,
        focReason: true,
        paymentCollectionMode: true,
        discountAmount: true,
        qualityFlag: true,
        createdAt: true,
        finalizedAt: true,
        verifiedAt: true,
        customer: { select: JOB_CUSTOMER_SELECT },
        careOfParty: {
          select: { id: true, companyName: true, personName: true, phone: true },
        },
        assignedTechnician: { select: JOB_TECHNICIAN_SELECT },
        items: {
          select: { id: true, description: true, quantityPlanned: true, quantityActual: true, unitRate: true },
        },
        expenseClaims: {
          select: {
            id: true,
            jobId: true,
            technicianId: true,
            amount: true,
            paidAmount: true,
            note: true,
            category: true,
            status: true,
            source: true,
            expenseDate: true,
            createdAt: true,
          },
        },
        feedbackCalls: {
          orderBy: { calledAt: "desc" },
          take: 3,
          select: {
            id: true, jobId: true, calledBy: true, calledAt: true,
            outcome: true, remarks: true, rating: true, followUpDate: true, createdAt: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      // Bounded page (pass4 D-19; pass5-02 P5-3 default page 50).
      take: Math.min(Math.max(opts?.limit ?? 50, 1), 200),
      skip: Math.max(opts?.offset ?? 0, 0),
    });
  }

  /** Completion photos for ONE queue job (lazy, pass5-02 P5-3). */
  static async getVerificationPhotos(jobId: string) {
    return prisma.job.findFirst({
      where: {
        id: jobId,
        status: { in: ["CompletedPendingVerification", "Finalized", "Verified"] },
      },
      select: { id: true, jobNumber: true, completionPhotos: true },
    });
  }

  static async countPendingVerifications() {
    return prisma.job.count({
      where: {
        AND: [
          {
            OR: [
              { status: "CompletedPendingVerification" },
              { status: "Finalized" },
            ],
          },
          // Same NULL-safe flag rule as getVerificationQueue (J-01) so
          // the badge count matches the queue it labels.
          {
            OR: [
              { qualityFlag: null },
              { qualityFlag: { notIn: ["sent_back", "disputed"] } },
            ],
          },
        ],
      },
    });
  }

  /**
   * Clear technician expense claim by accountant:
   * Supports selecting payment source (Cash on Hand, Meezan Bank, HBL, Petty Cash, etc.)
   * Supports partial clearance when resources are constrained:
   *  - Disburses partial amount now and records balanced double-entry in General Ledger
   *  - Retains the remaining balance as a pending claim so it can be cleared afterwards
   *  - Or clears full claim if paying in full
   */
  /** Resolve disbursing + expense accounts for technician expense payouts (read-only). */
  private static async resolveExpensePayoutAccounts(disbursingAccountCode?: string) {
    // A caller-chosen disbursing account must be a real cash/bank account:
    // getCashBankAccountByCode enforces active + level-4 + cash/bank type.
    // Previously this used the lenient getAccountByCode (ANY active leaf —
    // a revenue or liability account could be credited as "cash paid out")
    // and silently fell back to the mapped account on ANY error, so an
    // invalid code the accountant typed was ignored and the money posted
    // out of a different account than the one selected, with no error shown.
    const disbursingAccount = disbursingAccountCode
      ? await AccountsPostingService.getCashBankAccountByCode(disbursingAccountCode)
      : await AccountMappingService.resolveAccount({ transactionType: "expense_reimbursement_disbursing" });
    const expenseCostingAccount = await AccountMappingService.resolveAccount({
      transactionType: "expense_reimbursement_expense",
    });
    return { disbursingAccount, expenseCostingAccount };
  }

  /** Remaining payable balance of a claim under the instalment model
   *  (OBS-1 partial payments, 2026-12-02): amount − paid-to-date. */
  static claimRemaining(claim: { amount: number; paidAmount?: number | null }): number {
    return Math.max(0, Math.round((claim.amount - (claim.paidAmount || 0)) * 100) / 100);
  }

  /**
   * Pay-now validation (deep audit 2026-12-16, expenses H1): a PRESENT
   * amountToPay must be finite and > 0. Negative / zero / NaN used to
   * fall through to "pay the full remaining balance" in clearExpense,
   * planClaimPayments, clear_technician and hisaab — amountToPay: -5
   * or "abc" disbursed in full with a success response. Absent
   * (undefined/null) still means "pay everything outstanding".
   * Returns the validated amount, or undefined when absent.
   */
  static assertPayNowAmount(amountToPay?: number | null): number | undefined {
    if (amountToPay === undefined || amountToPay === null) return undefined;
    const value = Number(amountToPay);
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(
        "Pay-now amount must be greater than zero. Leave it blank to pay the full remaining balance."
      );
    }
    if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-8) {
      throw new Error("Pay-now amount can have at most two decimal places.");
    }
    return Math.round(value * 100) / 100;
  }

  /**
   * Apply ONE instalment to a claim inside a money transaction: bumps
   * paidAmount and moves the status pending → partially_paid → paid.
   * The claim row is claimed conditionally on the paidAmount the caller
   * read, so a concurrent instalment (or a void) makes this fail instead
   * of overpaying. Returns the post-instalment state.
   */
  static async applyClaimInstalment(
    tx: Prisma.TransactionClient,
    claim: { id: string; amount: number; paidAmount?: number | null; note: string },
    instalmentAmount: number,
    opts: { disbursingAccountName: string; disbursingAccountCode: string; refLabel?: string }
  ): Promise<{ newPaidAmount: number; remainingAfter: number; isFullyPaid: boolean }> {
    const paidBefore = Math.round((claim.paidAmount || 0) * 100) / 100;
    const newPaidAmount = Math.round((paidBefore + instalmentAmount) * 100) / 100;
    const remainingAfter = Math.max(0, Math.round((claim.amount - newPaidAmount) * 100) / 100);
    const isFullyPaid = remainingAfter <= 0.005;
    const refLabel = opts.refLabel || "";
    const updated = await tx.jobExpenseClaim.updateMany({
      where: {
        id: claim.id,
        status: { in: ["pending", "partially_paid"] },
        paidAmount: claim.paidAmount || 0,
      },
      data: isFullyPaid
        ? {
            paidAmount: claim.amount,
            status: "paid",
            paidAt: new Date(),
            ...(refLabel ? { note: `${claim.note}${refLabel}` } : {}),
          }
        : {
            paidAmount: newPaidAmount,
            status: "partially_paid",
            note: `${claim.note} [Instalment: PKR ${instalmentAmount.toLocaleString()} via ${opts.disbursingAccountName} (${opts.disbursingAccountCode}) — PKR ${remainingAfter.toLocaleString()} remaining${refLabel}]`,
          },
    });
    if (updated.count !== 1) {
      throw new Error("Expense claim changed while it was being paid (already cleared, voided or paid concurrently). Refresh and retry.");
    }
    return { newPaidAmount: isFullyPaid ? claim.amount : newPaidAmount, remainingAfter, isFullyPaid };
  }

  /** The auditable instalment record (JobExpenseClaimPayment). Created
   *  inside the money transaction; journalEntryId is filled in once the
   *  caller's journal entry exists. */
  static async recordClaimPayment(
    tx: Prisma.TransactionClient,
    params: {
      claimId: string;
      amount: number;
      disbursingAccount: { id: string; code: string };
      paidBy: string;
      settlementId?: string | null;
      journalEntryId?: string | null;
      notes?: string | null;
    }
  ) {
    return tx.jobExpenseClaimPayment.create({
      data: {
        claimId: params.claimId,
        settlementId: params.settlementId || null,
        amount: params.amount,
        disbursingAccountId: params.disbursingAccount.id,
        disbursingAccountCode: params.disbursingAccount.code,
        journalEntryId: params.journalEntryId || null,
        paidBy: params.paidBy,
        notes: params.notes || null,
      },
    });
  }

  /**
   * Manager approval of a LATE expense claim (FIX-ALL #4a): a claim filed
   * against an already-finalized job is an adjustment, not a normal claim —
   * it stays unpayable until a manager approves it here. Clearance then
   * posts GL with the same per-category mapping as any other claim.
   */
  static async approveLateExpenseClaim(claimId: string, actorName: string) {
    const claim = await prisma.jobExpenseClaim.findUnique({
      where: { id: claimId },
      include: { job: { select: { jobNumber: true } } },
    });
    if (!claim) throw new Error("Expense claim not found");
    if (!claim.lateAdjustment) throw new Error("This claim is not a late-adjustment claim; it needs no approval.");
    if (claim.status === "partially_paid") {
      throw new Error("This claim is already partially paid; late approval can no longer be recorded for it.");
    }
    if (claim.status !== "pending") throw new Error(`Claim is already ${claim.status}.`);
    if (claim.approvedAt) throw new Error("This late claim was already approved.");

    const claimed = await prisma.jobExpenseClaim.updateMany({
      where: { id: claimId, status: "pending", approvedAt: null },
      data: { approvedBy: actorName, approvedAt: new Date() },
    });
    if (claimed.count === 0) throw new Error("Claim changed while it was being approved. Refresh and retry.");

    await AuditService.recordCrudAction({
      actorName,
      actorRole: "manager",
      entityType: "JobExpenseClaim",
      entityId: claimId,
      entityNumber: claim.job?.jobNumber || claimId,
      actionType: "UPDATE",
      description: `Approved late expense claim PKR ${claim.amount} (${claim.category || "expense"}) for ${claim.job ? `Job ${claim.job.jobNumber}` : "an unallocated day"} — filed after the job was finalized`,
      stateBefore: { approvedAt: null },
      stateAfter: { approvedBy: actorName },
      canRollback: false,
    });
    return prisma.jobExpenseClaim.findUnique({ where: { id: claimId } });
  }

  /**
   * Void a pending expense claim (FIX-ALL #4b). Used for the dangling
   * pending claims on already-cancelled jobs (job cancellation voids its
   * own pending claims in the same transaction — see the cancel action).
   * Accrued claims are refused: their GL already posted at hisaab, so they
   * must be settled/reversed through the hisaab flow, not voided here.
   */
  static async voidExpenseClaim(claimId: string, actorName: string, reason?: string) {
    const claim = await prisma.jobExpenseClaim.findUnique({
      where: { id: claimId },
      include: { job: { select: { jobNumber: true, status: true } } },
    });
    if (!claim) throw new Error("Expense claim not found");
    if (claim.status === "paid") throw new Error("A paid claim cannot be voided.");
    if (claim.status === "voided") throw new Error("Claim is already voided.");
    if (claim.status === "partially_paid") {
      throw new Error(
        "A partially-paid claim cannot be voided — money has already been disbursed against it. Send the voucher back through auditor confirmation to reverse the payment first."
      );
    }
    if (claim.accruedAt) {
      throw new Error(
        "This claim was already accrued at hisaab (its GL has posted). Settle or reverse it through the hisaab flow instead of voiding."
      );
    }
    const cleanReason = typeof reason === "string" && reason.trim() ? reason.trim() : "Voided by office";

    const claimed = await prisma.jobExpenseClaim.updateMany({
      where: { id: claimId, status: "pending", accruedAt: null },
      data: {
        status: "voided",
        voidedBy: actorName,
        voidedAt: new Date(),
        voidReason: cleanReason,
        note: `${claim.note} [Voided by ${actorName}: ${cleanReason}]`,
      },
    });
    if (claimed.count === 0) throw new Error("Claim changed while it was being voided. Refresh and retry.");

    await AuditService.recordCrudAction({
      actorName,
      actorRole: "office",
      entityType: "JobExpenseClaim",
      entityId: claimId,
      entityNumber: claim.job?.jobNumber || claimId,
      actionType: "UPDATE",
      description: `Voided pending expense claim PKR ${claim.amount} (${claim.category || "expense"})${claim.job ? ` on Job ${claim.job.jobNumber} (${claim.job.status})` : ""}: ${cleanReason}`,
      stateBefore: { status: "pending" },
      stateAfter: { status: "voided", voidReason: cleanReason },
      canRollback: false,
    });
    return prisma.jobExpenseClaim.findUnique({ where: { id: claimId } });
  }

  /** Fuzzy item-text match — the same rule the ERP stock pickers use:
   *  stock-return rows and misplaced-history metas store the item as free
   *  text, so match on containment either way. */
  private static stockTextMatches(storedItem: string, description: string): boolean {
    if (!storedItem || !description) return false;
    const a = storedItem.toLowerCase();
    const b = description.toLowerCase();
    return a.includes(b) || b.includes(a.split(" [unused")[0].trim());
  }

  private static cleanStockDescription(desc: string): string {
    return (desc || "")
      .replace(/\s*\[Service Added by.*?\]/gi, "")
      .replace(/\s*\[Discount.*?\]/gi, "")
      .trim();
  }

  /**
   * DEFECT-A1 (full audit 2026-12-02) — candidate planned line for linking a
   * warehouse issue. A job created with a product-linked item carries BOTH a
   * planned JobItem and an InventoryRequest for the same material (the
   * request's `item` text is the planned line's description, copied at
   * creation). Fulfilling that request must bill the material ONCE, so the
   * issue links to the planned line instead of creating a second billable
   * line for the same product.
   *
   * Deterministic match, strongest first:
   *  1. Exact pairing — the request's own item text equals the line's
   *     cleaned description (the creation-time pairing; no service skip:
   *     the request names this line by construction).
   *  2. Product identity — the line's cleaned description text-matches the
   *     product's canonical "Name - SKU" text (or the request text) in
   *     either direction; service lines are excluded here so a service
   *     that merely mentions the product is never swallowed.
   * Within a tier, a line not yet carrying a goods marker wins (each
   * fulfilment links one more planned line); remaining ties break by the
   * job's item order. Linking only flips the line's goods marker — every
   * candidate carries its own quantities — so a tie can never move money.
   * Discount placeholder lines never qualify.
   */
  private static findPlannedLineForIssue(
    items: Array<{ id: string; description: string }>,
    product: { name: string; sku?: string | null },
    requestItem?: string | null
  ): { id: string; description: string } | null {
    const canonical = `${product.name}${product.sku ? ` - ${product.sku}` : ""}`;
    const reqText = requestItem ? this.cleanStockDescription(requestItem) : "";
    const matchesText = (cleanDesc: string, target: string) =>
      !!target &&
      (this.stockTextMatches(cleanDesc, target) || this.stockTextMatches(target, cleanDesc));
    let best: { line: { id: string; description: string }; tier: number; marked: boolean } | null =
      null;
    for (const it of items) {
      const cleanDesc = this.cleanStockDescription(it.description);
      if (!cleanDesc || cleanDesc.includes("[Discount Requested:")) continue;
      let tier = 0;
      if (reqText && cleanDesc === reqText) tier = 1;
      else if (
        !isServiceItem(it) &&
        (matchesText(cleanDesc, canonical) || matchesText(cleanDesc, reqText))
      )
        tier = 2;
      if (!tier) continue;
      const marked = isGoodsLine(it.description);
      if (!best || tier < best.tier || (tier === best.tier && best.marked && !marked)) {
        best = { line: it, tier, marked };
      }
    }
    return best?.line ?? null;
  }

  /**
   * Link a warehouse issue of `product` on `jobId` to the job's existing
   * planned line for that product (DEFECT-A1): no new billable line is
   * created; the planned line gains the storekeeper-issued marker so the
   * revenue split (lib/jobRevenue isGoodsLine) classifies it as goods —
   * the material WAS issued by the storekeeper — and every text-matching
   * reader (stock clearance, returns, misplaced pickers) keeps matching
   * it by containment. Quantities are NOT touched: planned qty stays the
   * line's own, quantityActual stays owned by the technician's usage
   * save, and the issued qty lives on the InventoryRequest / StockLedger
   * exactly as before. The line's own unitRate (the rate the job was
   * created with) is never repriced by an issue.
   * Returns the line + its pre-issue description (for the caller's
   * rollback snapshot), or null when the job carries no planned line for
   * the product — the caller then creates the issued line as before
   * (technician-request flow: the issue IS the only line).
   */
  static async linkIssueToPlannedLine(
    tx: Prisma.TransactionClient,
    jobId: string,
    product: { name: string; sku?: string | null },
    requestItem?: string | null
  ): Promise<{ line: { id: string; description: string }; previousDescription: string } | null> {
    const items = await tx.jobItem.findMany({
      where: { jobId },
      select: { id: true, description: true },
    });
    const candidate = this.findPlannedLineForIssue(items, product, requestItem);
    if (!candidate) return null;
    const previousDescription = candidate.description;
    if (isGoodsLine(previousDescription)) {
      return { line: candidate, previousDescription };
    }
    const line = await tx.jobItem.update({
      where: { id: candidate.id },
      data: { description: `${previousDescription} - Issued by Storekeeper` },
      select: { id: true, description: true },
    });
    return { line, previousDescription };
  }

  /**
   * Parse the misplaced-item metas of one job (there is no misplaced-items
   * table): reports (`misplaced_item_by_technician`) and later payments
   * (`misplaced_payment_recorded`, module 10 2026-12-24). A report is PAID
   * when it carries a cash recovery (amount > 0, or the shared-batch stamp
   * for items 2+ of a batch collected once), or when a later payment meta
   * covers its quantity. Returns per-item unpaid quantities so clearance,
   * the collect-later action and the job page all read the same truth.
   */
  static parseMisplacedMetas(statusHistory: Array<{ metaJson?: string | null; changedAt?: Date | string }>) {
    const reports: Array<{
      item: string;
      qty: number;
      paidAtReport: boolean;
      cashAmount: number;
      reason?: string;
      changedAt?: Date | string;
    }> = [];
    const payments: Array<{ item: string; qtyPaid: number; amount: number; changedAt?: Date | string }> = [];
    for (const h of statusHistory || []) {
      if (!h?.metaJson || !String(h.metaJson).includes("misplaced_")) continue;
      try {
        const meta = JSON.parse(h.metaJson);
        if (meta.action === "misplaced_item_by_technician" && meta.item) {
          const cash = meta.cashRecovery;
          reports.push({
            item: String(meta.item),
            qty: Number(meta.qtyMisplaced) || 0,
            paidAtReport: Boolean(cash && (Number(cash.amount) > 0 || cash.sharedBatch)),
            cashAmount: Number(cash?.amount) || 0,
            reason: meta.reason,
            changedAt: h.changedAt,
          });
        } else if (meta.action === "misplaced_payment_recorded" && meta.item) {
          payments.push({
            item: String(meta.item),
            qtyPaid: Number(meta.qtyPaid) || 0,
            amount: Number(meta.amount) || 0,
            changedAt: h.changedAt,
          });
        }
      } catch { /* unparseable legacy meta — ignore */ }
    }
    // Unpaid quantity per exact reported item text: reported − paid-at-report
    // − covered by later payments (capped at what was reported unpaid, so a
    // stray payment meta can never credit stock that was never reported).
    const unpaidByItem = new Map<string, number>();
    for (const r of reports) {
      if (!r.paidAtReport) unpaidByItem.set(r.item, (unpaidByItem.get(r.item) || 0) + r.qty);
    }
    const paymentCredits: Array<{ item: string; qty: number }> = [];
    for (const pay of payments) {
      const unpaid = unpaidByItem.get(pay.item) || 0;
      const applied = Math.min(pay.qtyPaid, unpaid);
      if (applied > 0) {
        paymentCredits.push({ item: pay.item, qty: applied });
        unpaidByItem.set(pay.item, Math.round((unpaid - applied) * 100) / 100);
      }
    }
    const unpaid = [...unpaidByItem.entries()]
      .filter(([, qty]) => qty > 0.001)
      .map(([item, qty]) => ({ item, qty }));
    return { reports, payments, paymentCredits, unpaid };
  }

  /** Misplaced reports + unpaid summary for the job detail page / drawer. */
  static async getMisplacedReports(jobId: string) {
    const history = await prisma.jobStatusHistory.findMany({
      where: { jobId, metaJson: { contains: "misplaced_" } },
      orderBy: { changedAt: "asc" },
      select: { metaJson: true, changedAt: true },
    });
    const parsed = this.parseMisplacedMetas(history);
    return { reports: parsed.reports, payments: parsed.payments, unpaid: parsed.unpaid };
  }

  /**
   * Leftover-stock accounting for one job (client rule 2026-12-02, widened
   * 2026-12-24 module 10): for every PHYSICAL inventory line,
   * outstanding = issued − used − returned − misplaced-PAID. "Returned"
   * counts only storekeeper-ACKNOWLEDGED returns (receipt-only crediting);
   * "misplaced" counts ONLY quantities whose misplaced payment was actually
   * collected (cash recovery at report time, shared-batch stamp, or a later
   * collect-misplaced-payment) — a bare report no longer unblocks hisaab.
   * Services are never stock.
   */
  static async getJobStockClearance(jobId: string): Promise<{
    blocked: boolean;
    outstanding: Array<{ itemId: string; description: string; qty: number }>;
    misplacedUnpaid: Array<{ item: string; qty: number }>;
  }> {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true, stockReturns: true, statusHistory: true },
    });
    if (!job) return { blocked: false, outstanding: [], misplacedUnpaid: [] };

    const misplaced = this.parseMisplacedMetas(job.statusHistory || []);
    const misplacedMetas: Array<{ item: string; qty: number }> = [
      ...misplaced.reports
        .filter((r) => r.paidAtReport)
        .map((r) => ({ item: r.item, qty: r.qty })),
      ...misplaced.paymentCredits,
    ];

    // Return/misplaced credits are allocated to ONE line each, best
    // match first (deep audit 2026-12-16, expenses M1): substring
    // matching let a return for "Pipe" credit "Copper Pipe 1/2" AND
    // "Pipe Insulation" at once, and over-returns on one line masked
    // a real shortage on another. Exact cleaned-text matches win;
    // containment is the fallback; each credit row is consumed once
    // and capped at the line's outstanding quantity.
    const physicalLines = (job.items || []).filter((it) => {
      const desc = this.cleanStockDescription(it.description);
      return desc && !desc.includes("[Discount Requested:") && !isServiceItem(it);
    });
    type Credit = { text: string; qty: number; used: boolean };
    const credits: Credit[] = [
      ...(job.stockReturns || [])
        .filter((r) => r.acknowledgedAt)
        .map((r) => ({
          text: this.cleanStockDescription(String(r.item || "")),
          qty: Number(r.qtyReturned) || 0,
          used: false,
        })),
      ...misplacedMetas.map((m) => ({
        text: this.cleanStockDescription(m.item),
        qty: m.qty,
        used: false,
      })),
    ].filter((c) => c.text && c.qty > 0);

    const outstanding: Array<{ itemId: string; description: string; qty: number }> = [];
    for (const it of physicalLines) {
      const desc = this.cleanStockDescription(it.description);
      const issued = Number(it.quantityPlanned) || 0;
      // Usage never recorded (quantityActual NULL) means the issued
      // stock is unaccounted, not consumed (M1): used = 0, so the
      // line blocks clearance until usage is saved or the stock is
      // returned/reported. Service lines never reach here, and
      // completeJob requires actuals on physical lines, so a NULL on
      // a completed job is exactly the unaccounted case.
      const used =
        it.quantityActual !== null && it.quantityActual !== undefined
          ? Number(it.quantityActual)
          : 0;
      let qty = Math.round((issued - used) * 100) / 100;
      if (qty > 0.001) {
        const exact = credits.filter(
          (c) => !c.used && c.text.toLowerCase() === desc.toLowerCase()
        );
        const fuzzy = credits.filter(
          (c) => !c.used && !exact.includes(c) && this.stockTextMatches(c.text, desc)
        );
        for (const credit of [...exact, ...fuzzy]) {
          if (qty <= 0.001) break;
          const applied = Math.min(credit.qty, qty);
          credit.qty = Math.round((credit.qty - applied) * 100) / 100;
          if (credit.qty <= 0.001) credit.used = true;
          qty = Math.round((qty - applied) * 100) / 100;
        }
      }
      if (qty > 0.001) outstanding.push({ itemId: it.id, description: desc, qty });
    }
    return { blocked: outstanding.length > 0, outstanding, misplacedUnpaid: misplaced.unpaid };
  }

  /** Shared wording for the clearance block (service throw + route responses). */
  static stockClearanceBlockMessage(
    jobNumber: string,
    outstanding: Array<{ description: string; qty: number }>
  ): string {
    const list = outstanding
      .map((o) => `${o.description} (${o.qty % 1 === 0 ? o.qty.toFixed(0) : o.qty})`)
      .join(", ");
    return (
      `Hisaab is blocked for Job ${jobNumber}: leftover stock has not been returned ` +
      `to the warehouse — ${list}. The stock must be returned to the warehouse, or reported ` +
      `misplaced AND the misplaced payment collected from the technician, before this job's ` +
      `hisaab, cash handover or expense claims can be settled.`
    );
  }

  /**
   * Gate used by every claim-clearance path (clearExpense, clearJobExpenses,
   * hisaab). Throws a coded STOCK_NOT_RETURNED error — apiErrorResponse maps
   * the code to HTTP 400 (same pattern as LATE_CLAIM_UNAPPROVED).
   */
  /** Shared wording for the stage block (service throw + route responses). */
  static jobNotCompletedForClearanceMessage(job: { jobNumber: string; status?: string | null }): string {
    return (
      `Expense clearance is not open for Job ${job.jobNumber}: the job is ${jobStageLabel(job.status)}. ` +
      `Only completed/closed jobs come for clearance (client rule 2026-12-12) — this job's claims ` +
      `can be cleared once the job is completed. Daily food/petrol claims without a job are unaffected.`
    );
  }

  /**
   * Stage gate used by every claim-clearance path (clearExpense,
   * clearJobExpenses; POST /api/hisaab enforces the same completion rule
   * itself). Client rule 2026-12-12: only Closed / partially-complete
   * (post-completion stage) jobs come for clearance; in-progress and
   * other-stage jobs do not. Throws coded JOB_NOT_COMPLETED_FOR_CLEARANCE
   * — apiErrorResponse maps the code to HTTP 400, mirroring
   * STOCK_NOT_RETURNED. Unallocated claims (jobId NULL) never reach here.
   */
  static assertJobEligibleForClearance(job: {
    jobNumber: string;
    status?: string | null;
    finalizedAt?: unknown;
    verifiedAt?: unknown;
  }) {
    if (!isJobClearanceEligible(job)) {
      const err: any = new Error(this.jobNotCompletedForClearanceMessage(job));
      err.code = "JOB_NOT_COMPLETED_FOR_CLEARANCE";
      throw err;
    }
  }

  /**
   * Cash-pending gate (module 12): a technician holding collected
   * customer cash not yet handed to Accounts (field-reported hisaab,
   * accountantReceivedAt null) cannot be paid expense claims through
   * ANY door — desk screen, job detail, or bulk. Hisaab settlement
   * itself does not call clearExpense/clearJobExpenses, so it stays
   * the exempt netting door. Throws coded CASH_PENDING -> HTTP 400.
   */
  static async assertNoCashPendingForClearance(technicianIds: string[]) {
    const ids = [...new Set(technicianIds.filter(Boolean))];
    if (ids.length === 0) return;
    const settlements = await prisma.hisaabSettlement.findMany({
      where: {
        technicianId: { in: ids },
        status: { not: "superseded" },
        amountCollected: { gt: 0 },
        accountantReceivedAt: null,
        OR: [
          { status: "field_reported" },
          { settledBy: { contains: "(field app", mode: "insensitive" } },
        ],
      },
      select: { technicianId: true, amountCollected: true },
    });
    const byTech = new Map<string, number>();
    for (const st of settlements) {
      byTech.set(st.technicianId, Math.round(((byTech.get(st.technicianId) || 0) + (st.amountCollected || 0)) * 100) / 100);
    }
    for (const [techId, amount] of byTech) {
      if (amount > 0.005) {
        const tech = await prisma.employee.findUnique({ where: { id: techId }, select: { name: true } });
        const err: any = new Error(
          `Expense payout blocked: ${tech?.name || "This technician"} is holding PKR ${amount.toLocaleString()} ` +
          `of collected customer cash that has not been handed over to Accounts yet. ` +
          `Record the cash handover (or settle hisaab) first, then clear the expenses.`
        );
        err.code = "CASH_PENDING";
        err.cashPendingAmount = amount;
        throw err;
      }
    }
  }

  static async assertJobStockReturnedForClearance(job: { id: string; jobNumber: string }) {
    const clearance = await this.getJobStockClearance(job.id);
    if (clearance.blocked) {
      const err: any = new Error(this.stockClearanceBlockMessage(job.jobNumber, clearance.outstanding));
      err.code = "STOCK_NOT_RETURNED";
      throw err;
    }
    return clearance;
  }

  /**
   * Clear (fully or partially) one technician expense claim.
   * Atomic: the claim update, remainder claim and GL journal are written in ONE transaction.
   * Race-safe: the claim is "claimed" with a conditional update (status still pending), and the
   * journal carries idempotency key `expense_clear:<claimId>`, so a double-click/retry cannot pay twice.
   */
  static async clearExpense(
    jobId: string | null,
    claimId: string,
    accountantName: string,
    disbursingAccountCode?: string,
    amountToPay?: number,
    paymentNotes?: string
  ) {
    // A claim with jobId NULL is an unallocated auto expense (a present
    // technician's food/petrol for a day he had no job): there is no job
    // to find or to complete first — it clears directly, with the same
    // GL as a job-linked claim. A job-linked claim keeps the full
    // job-exists + job-completed gate below.
    const job = jobId
      ? await prisma.job.findUnique({ where: { id: jobId }, select: { id: true, jobNumber: true, status: true, finalizedAt: true, verifiedAt: true } })
      : null;
    if (jobId && !job) throw new Error("Job not found");
    // Client rule 2026-12-12 (reversing the 2026-12-08 instruction that
    // made in-progress-job claims payable): only Closed / partially-
    // complete jobs come for clearance — claims on a job still in
    // progress or any other pre-completion stage wait until the job
    // completes. Coded JOB_NOT_COMPLETED_FOR_CLEARANCE → HTTP 400.
    // Daily unallocated claims (jobId NULL, auto food/petrol) have no
    // job and stay clearable. Final hisaab settlement enforces the same
    // completion rule in POST /api/hisaab.
    if (job) this.assertJobEligibleForClearance(job);
    // Client rule 2026-12-02: a job's claims cannot be cleared while the
    // technician still holds unaccounted leftover stock from that job
    // (issued − used − acknowledged-returned − misplaced > 0 on any
    // physical line). Coded STOCK_NOT_RETURNED → HTTP 400.
    if (job) await this.assertJobStockReturnedForClearance(job);
    const jobLabel = job ? `Job ${job.jobNumber}` : "no job (daily auto expense)";

    const { disbursingAccount, expenseCostingAccount } = await this.resolveExpensePayoutAccounts(disbursingAccountCode);
    const paymentRefLabel = paymentNotes ? ` [Ref: ${paymentNotes}]` : "";

    // FUNDS CHECK FIRST + instalment planning (OBS-1, 2026-12-02): the
    // pay-now amount is computed against the claim's REMAINING balance and
    // the disbursing account's funds are validated before anything posts.
    const claimPreview = await prisma.jobExpenseClaim.findUnique({ where: { id: claimId } });
    if (!claimPreview) throw new Error("Expense claim not found");
    if (claimPreview.jobId !== jobId) throw new Error("Claim does not belong to this job");
    if (claimPreview.status === "paid") throw new Error("Expense claim is already cleared/paid");
    if (claimPreview.status === "voided") throw new Error("Expense claim was voided and cannot be cleared.");
    if (claimPreview.status !== "pending" && claimPreview.status !== "partially_paid") {
      throw new Error(`Expense claim cannot be cleared from status '${claimPreview.status}'.`);
    }
    if (claimPreview.lateAdjustment && !claimPreview.approvedAt) {
      const lateError: any = new Error(
        "This is a late-adjustment claim (filed after the job was finalized). A manager must approve it before it can be cleared."
      );
      lateError.code = "LATE_CLAIM_UNAPPROVED";
      throw lateError;
    }
    await this.assertNoCashPendingForClearance([claimPreview.technicianId]);
    const remainingPreview = this.claimRemaining(claimPreview);
    const requestedPreview = this.assertPayNowAmount(amountToPay) ?? NaN;
    // Pay-now must be > 0 and ≤ remaining (OBS-1 design): an amount
    // ABOVE the remaining balance is a mis-keyed figure — refuse it
    // loudly instead of silently capping (the hisaab/bulk planner,
    // planClaimPayments, refuses identically).
    if (
      amountToPay !== undefined &&
      amountToPay !== null &&
      Number.isFinite(requestedPreview) &&
      requestedPreview > remainingPreview + 0.005
    ) {
      throw new Error(
        `Pay-now amount PKR ${requestedPreview} exceeds the remaining balance PKR ${remainingPreview} of this claim.`
      );
    }
    const plannedPayNow = Math.round(
      (Number.isFinite(requestedPreview) ? requestedPreview : remainingPreview) * 100
    ) / 100;
    if (!Number.isFinite(plannedPayNow) || plannedPayNow <= 0) {
      throw new Error("Disbursement amount must be greater than 0");
    }
    await AccountsPostingService.assertSufficientFunds(disbursingAccount, plannedPayNow);

    const result = await prisma.$transaction(
      async (tx) => {
        const claim = await tx.jobExpenseClaim.findUnique({ where: { id: claimId } });
        if (!claim) throw new Error("Expense claim not found");
        if (claim.jobId !== jobId) throw new Error("Claim does not belong to this job");
        if (claim.status === "paid") throw new Error("Expense claim is already cleared/paid");
        if (claim.status === "voided") throw new Error("Expense claim was voided and cannot be cleared.");
        if (claim.status !== "pending" && claim.status !== "partially_paid") {
          throw new Error(`Expense claim cannot be cleared from status '${claim.status}'.`);
        }
        // Late-adjustment claims (filed after finalize) stay unpayable
        // until a manager approves them (FIX-ALL #4a). Coded
        // LATE_CLAIM_UNAPPROVED — the same code the hisaab route returns
        // for this exact block, so every clearance surface reports it
        // identically (apiErrorResponse maps the code to 400).
        if (claim.lateAdjustment && !claim.approvedAt) {
          const lateError: any = new Error(
            "This is a late-adjustment claim (filed after the job was finalized). A manager must approve it before it can be cleared."
          );
          lateError.code = "LATE_CLAIM_UNAPPROVED";
          throw lateError;
        }

        const remainingBalance0 = this.claimRemaining(claim);
        const requested = this.assertPayNowAmount(amountToPay);
        if (requested !== undefined && requested > remainingBalance0 + 0.005) {
          throw new Error(
            `Pay-now amount PKR ${requested} exceeds the remaining balance PKR ${remainingBalance0} of this claim.`
          );
        }
        const paidNow = Math.round((requested ?? remainingBalance0) * 100) / 100;
        if (!Number.isFinite(paidNow) || paidNow <= 0) throw new Error("Disbursement amount must be greater than 0");

        const applied = await this.applyClaimInstalment(tx, claim, paidNow, {
          disbursingAccountName: disbursingAccount.name,
          disbursingAccountCode: disbursingAccount.code,
          refLabel: paymentRefLabel,
        });
        const isPartial = !applied.isFullyPaid;
        const remainingBalance = applied.remainingAfter;
        const originalNote = claim.note;

        const payment = await this.recordClaimPayment(tx, {
          claimId: claim.id,
          amount: paidNow,
          disbursingAccount,
          paidBy: accountantName,
          notes: paymentNotes || null,
        });

        // A claim already expensed when carried forward at hisaab (accruedAt) settles the 2100 payable instead.
        const categoryAccount = claim.accruedAt
          ? await AccountMappingService.resolveAccount({ transactionType: "tech_expense_settlement_payable", prismaClient: tx })
          : (await loadExpenseCategoryAccounts(tx))(claim.category) || expenseCostingAccount;
        if (claim.accruedAt) {
          await tx.technicianLedgerEntry.create({
            data: {
              technicianId: claim.technicianId,
              type: "expense_paid",
              amount: paidNow,
              refJobId: claim.jobId,
              notes: `Carried-forward expense paid directly via ${disbursingAccount.name} (${disbursingAccount.code})`,
            },
          });
        }
        const journalEntry = await AccountsPostingService.post({
          memo: isPartial
            ? `Partial technician expense payout (PKR ${paidNow.toLocaleString()} of PKR ${claim.amount.toLocaleString()} claim) for ${jobLabel}: ${originalNote}${paymentRefLabel}`
            : `Technician expense clearance for ${jobLabel}: ${originalNote}${paymentRefLabel}`,
          refType: "expense_reimbursement",
          refId: claim.id,
          postedBy: accountantName,
          // Item 11 (client batch 2026-12-08): the disbursement voucher
          // posts immediately (the cash has moved) but is flagged for
          // auditor confirmation — the auditor's approval is the final
          // posting control. See AccountsPostingService approvalMode.
          requiresApproval: true,
          approvalMode: "confirm",
          idempotencyKey: `expense_clear:${payment.id}`,
          lines: [
            {
              accountId: categoryAccount.id,
              debit: paidNow,
              credit: 0,
              // Accrued claims settle the 21103 payable: tag the line with
              // the technician so the per-technician party balance on
              // 21103 is complete (Phase 5 ledger reconciliation).
              ...(claim.accruedAt ? { partyType: "technician", partyId: claim.technicianId } : {}),
            },
            { accountId: disbursingAccount.id, debit: 0, credit: paidNow },
          ],
          tx,
        });
        await tx.jobExpenseClaimPayment.update({
          where: { id: payment.id },
          data: { journalEntryId: journalEntry.id },
        });

        const updatedClaim = await tx.jobExpenseClaim.findUnique({ where: { id: claimId } });
        return { updatedClaim, paidNow, isPartial, remainingBalance, remainingClaimId: null as string | null, note: originalNote };
      },
      { maxWait: 10000, timeout: 30000 }
    );

    // History is informational; written after the money transaction committed.
    // Job-linked claims only — an unallocated claim has no job history to write.
    if (job) {
      await this.logStatusChange(job.id, job.status, job.status, accountantName, {
        action: result.isPartial ? "expense_partially_cleared" : "expense_cleared",
        claimId,
        amount: result.paidNow,
        amountPaid: result.paidNow,
        remainingBalance: result.remainingBalance,
        newRemainingClaimId: result.remainingClaimId,
        note: result.note,
        disbursingAccountCode: disbursingAccount.code,
        disbursingAccountName: disbursingAccount.name,
        paymentNotes,
      });
    }

    return result.updatedClaim;
  }

  /**
   * Clear all or partial pending technician expenses for a job in one action.
   * Atomic + race-safe: every claim is claimed with a conditional update inside one transaction
   * together with the single GL journal; if any claim was already paid concurrently, nothing is written.
   */
  static async clearJobExpenses(
    jobId: string,
    accountantName: string,
    disbursingAccountCode?: string,
    amountToPay?: number,
    paymentNotes?: string,
    claimPayments?: Record<string, number>
  ) {
    const job = await prisma.job.findUnique({ where: { id: jobId }, select: { id: true, jobNumber: true, status: true, finalizedAt: true, verifiedAt: true } });
    if (!job) throw new Error("Job not found");
    // Client rule 2026-12-12 — same stage gate as clearExpense above:
    // only completed/closed jobs come for clearance.
    this.assertJobEligibleForClearance(job);
    // Client rule 2026-12-02: same leftover-stock gate as clearExpense.
    await this.assertJobStockReturnedForClearance(job);

    const { disbursingAccount, expenseCostingAccount } = await this.resolveExpensePayoutAccounts(disbursingAccountCode);
    const paymentRefLabel = paymentNotes ? ` [Ref: ${paymentNotes}]` : "";

    // Instalment planning (OBS-1, 2026-12-02): payable claims are the
    // job's pending + partially_paid claims; every amount is a pay-now
    // against a claim's REMAINING balance. Per-claim amounts win when
    // supplied; otherwise the pot is allocated oldest-first over
    // remainders. Funds are checked on the planned total BEFORE the
    // money transaction opens.
    const previewClaims = await prisma.jobExpenseClaim.findMany({
      where: { jobId, status: { in: ["pending", "partially_paid"] } },
      orderBy: { createdAt: "asc" },
    });
    if (previewClaims.length === 0) throw new Error("No pending expense claims to clear on this job");
    await this.assertNoCashPendingForClearance(previewClaims.map((c) => c.technicianId));
    const previewUnapprovedLate = previewClaims.filter((c) => c.lateAdjustment && !c.approvedAt);
    if (previewUnapprovedLate.length > 0) {
      const lateError: any = new Error(
        `${previewUnapprovedLate.length} late-adjustment claim(s) on this job are awaiting manager approval and cannot be cleared yet. Approve them first, or clear the other claims individually.`
      );
      lateError.code = "LATE_CLAIM_UNAPPROVED";
      throw lateError;
    }
    const previewTotalRemaining = Math.round(previewClaims.reduce((s, c) => s + this.claimRemaining(c), 0) * 100) / 100;
    const previewPlan = this.planClaimPayments(previewClaims, amountToPay, claimPayments);
    const previewPlannedTotal = Math.round(previewPlan.reduce((s, p) => s + p.amount, 0) * 100) / 100;
    if (previewPlannedTotal <= 0) throw new Error("Disbursement amount must be greater than 0");
    await AccountsPostingService.assertSufficientFunds(disbursingAccount, previewPlannedTotal);

    const result = await prisma.$transaction(
      async (tx) => {
        const pendingClaims = await tx.jobExpenseClaim.findMany({
          where: { jobId, status: { in: ["pending", "partially_paid"] } },
          orderBy: { createdAt: "asc" },
        });
        if (pendingClaims.length === 0) throw new Error("No pending expense claims to clear on this job");
        // Late-adjustment claims need manager approval before ANY
        // clearance pays them (FIX-ALL #4a) — block the batch so an
        // unapproved late claim is never swept into a bulk payout.
        const unapprovedLate = pendingClaims.filter((c) => c.lateAdjustment && !c.approvedAt);
        if (unapprovedLate.length > 0) {
          const lateError: any = new Error(
            `${unapprovedLate.length} late-adjustment claim(s) on this job are awaiting manager approval and cannot be cleared yet. Approve them first, or clear the other claims individually.`
          );
          lateError.code = "LATE_CLAIM_UNAPPROVED";
          throw lateError;
        }

        const totalRemaining = Math.round(pendingClaims.reduce((s, c) => s + this.claimRemaining(c), 0) * 100) / 100;
        const plan = this.planClaimPayments(pendingClaims, amountToPay, claimPayments);
        const plannedTotal = Math.round(plan.reduce((s, p) => s + p.amount, 0) * 100) / 100;
        if (plannedTotal <= 0) throw new Error("Disbursement amount must be greater than 0");

        const categoryAccountFor = await loadExpenseCategoryAccounts(tx);
        const paidByAccount = new Map<string, number>();
        const accruedPayable = await AccountMappingService.resolveAccount({ transactionType: "tech_expense_settlement_payable", prismaClient: tx });
        const accruedPaidByTech = new Map<string, number>();
        const claimById = new Map(pendingClaims.map((c) => [c.id, c]));
        const paymentRows: Array<{ id: string }> = [];
        let actuallyPaid = 0;

        for (const step of plan) {
          const claim = claimById.get(step.claimId);
          if (!claim) continue;
          await this.applyClaimInstalment(tx, claim, step.amount, {
            disbursingAccountName: disbursingAccount.name,
            disbursingAccountCode: disbursingAccount.code,
            refLabel: paymentRefLabel,
          });
          if (claim.accruedAt) {
            accruedPaidByTech.set(claim.technicianId, Math.round(((accruedPaidByTech.get(claim.technicianId) || 0) + step.amount) * 100) / 100);
          } else {
            const acc = categoryAccountFor(claim.category) || expenseCostingAccount;
            paidByAccount.set(acc.id, Math.round(((paidByAccount.get(acc.id) || 0) + step.amount) * 100) / 100);
          }
          const payment = await this.recordClaimPayment(tx, {
            claimId: claim.id,
            amount: step.amount,
            disbursingAccount,
            paidBy: accountantName,
            notes: paymentNotes || null,
          });
          paymentRows.push({ id: payment.id });
          actuallyPaid = Math.round((actuallyPaid + step.amount) * 100) / 100;
        }

        const journalEntry = await AccountsPostingService.post({
          memo: `Technician field expense payout (PKR ${actuallyPaid.toLocaleString()}${actuallyPaid < totalRemaining ? ` of total PKR ${totalRemaining.toLocaleString()} outstanding` : ""}) for Job ${job.jobNumber}${paymentRefLabel}`,
          refType: "expense_reimbursement",
          refId: job.id,
          postedBy: accountantName,
          // Item 11 (2026-12-08 batch): posted now, auditor confirmation
          // pending — see clearExpense above.
          requiresApproval: true,
          approvalMode: "confirm",
          // Per-instalment-batch key: the same claims can be paid again
          // later (their remainder), so the key names THIS batch's
          // payment rows, not the claim set.
          idempotencyKey: `expense_clear_batch:${paymentRows.map((p) => p.id).join(",")}`.slice(0, 900),
          lines: [
            ...Array.from(paidByAccount.entries()).map(([accountId, amt]) => ({ accountId, debit: amt, credit: 0 })),
            // Accrued instalments settle 21103 per technician: one tagged
            // line per technician so the party balance on the payable
            // reconciles per person (Phase 5 ledger).
            ...Array.from(accruedPaidByTech.entries()).map(([techId, amt]) => ({
              accountId: accruedPayable.id,
              debit: amt,
              credit: 0,
              partyType: "technician",
              partyId: techId,
            })),
            { accountId: disbursingAccount.id, debit: 0, credit: actuallyPaid },
          ],
          tx,
        });
        for (const row of paymentRows) {
          await tx.jobExpenseClaimPayment.update({
            where: { id: row.id },
            data: { journalEntryId: journalEntry.id },
          });
        }

        for (const [technicianId, amt] of accruedPaidByTech) {
          await tx.technicianLedgerEntry.create({
            data: {
              technicianId,
              type: "expense_paid",
              amount: amt,
              refJobId: job.id,
              notes: `Carried-forward expense paid directly via ${disbursingAccount.name} (${disbursingAccount.code})`,
            },
          });
        }

        const remainingBalance = Math.round((totalRemaining - actuallyPaid) * 100) / 100;
        return {
          paidNow: actuallyPaid,
          isPartial: remainingBalance > 0.005,
          remainingBalance,
          totalPending: totalRemaining,
          claimsClearedCount: plan.length,
        };
      },
      { maxWait: 10000, timeout: 30000 }
    );

    await this.logStatusChange(jobId, job.status, job.status, accountantName, {
      action: result.isPartial ? "job_expenses_partially_cleared" : "job_expenses_cleared",
      amountPaid: result.paidNow,
      totalPending: result.totalPending,
      remainingBalance: result.remainingBalance,
      disbursingAccountCode: disbursingAccount.code,
      disbursingAccountName: disbursingAccount.name,
      paymentNotes,
    });

    return {
      success: true,
      amountPaid: result.paidNow,
      remainingBalance: result.remainingBalance,
      isPartial: result.isPartial,
      totalPending: result.totalPending,
      claimsClearedCount: result.claimsClearedCount,
    };
  }

  /**
   * Plan instalments over payable claims (OBS-1, 2026-12-02). With a
   * per-claim map, each named claim gets exactly its pay-now (0/absent =
   * skip; more than the remaining balance is a caller error). Without
   * one, the pot (amountToPay, default = everything outstanding) is
   * allocated oldest-first over remainders.
   */
  static planClaimPayments(
    claims: Array<{ id: string; amount: number; paidAmount?: number | null }>,
    amountToPay?: number,
    claimPayments?: Record<string, number>
  ): Array<{ claimId: string; amount: number }> {
    const plan: Array<{ claimId: string; amount: number }> = [];
    if (claimPayments && Object.keys(claimPayments).length > 0) {
      for (const claim of claims) {
        const raw = claimPayments[claim.id];
        if (raw === undefined || raw === null) continue;
        // Per-claim pay-now 0 = skip the claim (the panel sends 0 for
        // unticked rows); negative/NaN is a caller error, never a skip
        // and never "pay in full" (H1).
        if (Number(raw) === 0) continue;
        const amt = this.assertPayNowAmount(Number(raw)) as number;
        const remaining = this.claimRemaining(claim);
        if (amt > remaining + 0.005) {
          throw new Error(
            `Pay-now amount PKR ${amt.toLocaleString()} exceeds the remaining balance PKR ${remaining.toLocaleString()} of a claim on this job.`
          );
        }
        plan.push({ claimId: claim.id, amount: Math.min(amt, remaining) });
      }
      return plan;
    }
    const totalRemaining = Math.round(claims.reduce((s, c) => s + this.claimRemaining(c), 0) * 100) / 100;
    const requested = this.assertPayNowAmount(amountToPay);
    if (requested !== undefined && requested > totalRemaining + 0.005) {
      throw new Error(
        `Pay-now amount PKR ${requested.toLocaleString()} exceeds the total remaining balance PKR ${totalRemaining.toLocaleString()} of these claims.`
      );
    }
    let pot = Math.round((requested ?? totalRemaining) * 100) / 100;
    for (const claim of claims) {
      if (pot <= 0) break;
      const remaining = this.claimRemaining(claim);
      if (remaining <= 0) continue;
      const amt = Math.min(pot, remaining);
      plan.push({ claimId: claim.id, amount: amt });
      pot = Math.round((pot - amt) * 100) / 100;
    }
    return plan;
  }

  /**
   * Storekeeper issues physical inventory to a job:
   * Deducts warehouse inventory, records stock ledger, posts COGS to accounts,
   * adds the item to the job's line items, and marks matching inventory request as issued.
   */
  static async issueInventory(
    jobId: string,
    productId: string,
    quantity: number,
    storekeeperName: string,
    requestId?: string
  ) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true },
    });
    if (!job) throw new Error("Job not found");

    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new Error("Product not found in warehouse inventory");

    const qty = Number(quantity);
    const issueQtyError = jobQuantityError(qty, "Quantity");
    if (issueQtyError) throw new Error(issueQtyError);

    // Early availability check on the LEDGER balance (source of truth,
    // FIX-ALL #1); the authoritative claim happens inside the transaction
    // via consumeStock → claimStockOut.
    const ledgerAvailable = await InventoryService.ledgerBalance(prisma, productId);
    if (ledgerAvailable < qty) {
      throw new Error(
        `Insufficient stock for '${product.name}'. Available in warehouse: ${ledgerAvailable}, Requested: ${qty}`
      );
    }

    let targetReq: any = null;
    if (requestId) {
      targetReq = await prisma.inventoryRequest.findUnique({ where: { id: requestId } });
      if (!targetReq) throw new Error("Inventory request not found.");
    } else {
      targetReq = await prisma.inventoryRequest.findFirst({
        where: {
          jobId,
          status: { in: ["pending", "partially_issued"] },
          OR: [
            { productId: productId },
            { item: { contains: product.name, mode: "insensitive" } },
          ],
        },
      });
    }

    if (targetReq) {
      const currentIssued = Number(targetReq.qtyIssued) || 0;
      const totalReq = Number(targetReq.qtyRequested) || 0;
      if (targetReq.status === "issued" || (currentIssued >= totalReq && totalReq > 0)) {
        throw new Error(`Inventory request for '${targetReq.item}' has already been fully issued.`);
      }
      if (targetReq.status === "rejected") {
        throw new Error(`Cannot issue rejected inventory request.`);
      }
      const remainingNeeded = Math.max(0, totalReq - currentIssued);
      if (qty > remainingNeeded) {
        throw new Error(
          `Cannot issue more than the requested amount. Only ${remainingNeeded} unit(s) remaining out of ${totalReq} requested (attempted to issue ${qty}).`
        );
      }
    }

    // Execute stock deduction, inventory request update, and job item creation atomically.
    // Everything the pre-checks above read (job status, request state) is
    // RE-READ AND CLAIMED inside the transaction: previously the request was
    // validated on a stale outside read and qtyIssued was written back from
    // that stale value, so two concurrent issues both passed the remaining
    // check and both deducted stock; the request's job/product binding was
    // never verified at all; and no job-status gate existed on this path, so
    // stock could be issued to Created/Cancelled/Finalized jobs.
    const txResult = await prisma.$transaction(async (tx) => {
      // 0. Gates, inside the transaction before any stock moves.
      const jobForGate = await tx.job.findUnique({
        where: { id: jobId },
        select: {
          status: true,
          finalizedAt: true,
          assignedTechnicianId: true,
          assignments: {
            where: { status: { not: "Removed" } },
            select: { id: true },
            take: 1,
          },
        },
      });
      if (!jobForGate) throw new Error("Job not found");
      // Assignment gate: stock is never issued to a job with no technician.
      if (!jobForGate.assignedTechnicianId && !jobForGate.assignments.length) {
        const gateError: any = new Error(
          "Assign a technician before issuing stock to this job"
        );
        gateError.code = "JOB_NOT_ASSIGNED";
        throw gateError;
      }
      // Status gate: stock only moves while the work is live.
      if (jobForGate.finalizedAt || !["InProgress", "Paused"].includes(jobForGate.status)) {
        const statusError: any = new Error(
          `Stock cannot be issued to Job ${job.jobNumber} in status '${jobForGate.status}'. The job must be in progress.`
        );
        statusError.code = "JOB_NOT_IN_PROGRESS";
        throw statusError;
      }

      // 1. Re-read, validate and CLAIM the inventory request inside the tx.
      let reqBefore: { status: string; qtyIssued: number } | null = null;
      let reqRow: any = null;
      if (targetReq) {
        reqRow = await tx.inventoryRequest.findUnique({ where: { id: targetReq.id } });
        if (!reqRow) throw new Error("Inventory request not found.");
        if (reqRow.jobId !== jobId) {
          throw new Error("Inventory request belongs to a different job. Refusing to fulfil it against this job.");
        }
        if (reqRow.productId && reqRow.productId !== productId) {
          const mismatchError: any = new Error(
            "The product being issued does not match the product on the inventory request."
          );
          mismatchError.code = "REQUEST_PRODUCT_MISMATCH";
          throw mismatchError;
        }
        const currentIssued = Number(reqRow.qtyIssued) || 0;
        const totalReq = Number(reqRow.qtyRequested) || 0;
        if (reqRow.status === "rejected") {
          throw new Error("Cannot issue rejected inventory request.");
        }
        if (reqRow.status === "issued" || (totalReq > 0 && currentIssued >= totalReq)) {
          throw new Error(`Inventory request for '${reqRow.item}' has already been fully issued.`);
        }
        const remainingNeeded = Math.max(0, totalReq - currentIssued);
        if (qty > remainingNeeded) {
          throw new Error(
            `Cannot issue more than the requested amount. Only ${remainingNeeded} unit(s) remaining out of ${totalReq} requested (attempted to issue ${qty}).`
          );
        }
        reqBefore = { status: reqRow.status, qtyIssued: currentIssued };
        const newQtyIssued = Math.round((currentIssued + qty) * 1000) / 1000;
        const claimed = await tx.inventoryRequest.updateMany({
          where: {
            id: reqRow.id,
            status: { in: ["pending", "partially_issued"] },
            qtyIssued: reqRow.qtyIssued,
          },
          data: {
            qtyIssued: newQtyIssued,
            productId: reqRow.productId || productId,
            status: newQtyIssued >= totalReq ? "issued" : "partially_issued",
          },
        });
        if (claimed.count === 0) {
          throw new Error("Inventory request changed concurrently. Refresh and retry.");
        }
      }

      // 2. Consume stock through InventoryService (handles ledger and COGS journal entry)
      const stockLedger = await InventoryService.consumeStock(
        productId,
        qty,
        "job_consumption",
        targetReq?.id || requestId || jobId,
        `Issued to Job ${job.jobNumber} by ${storekeeperName}`,
        tx
      );

      // 3. Attach the issue to the job's line items — WITHOUT duplicating a
      //    planned line (DEFECT-A1): when the job already carries a planned
      //    line for this product (job created with a product-linked item),
      //    the issue links to it and no second billable line is created.
      //    Only when no planned line exists (technician-request flow) does
      //    the issue create the line, exactly as before.
      const link = await this.linkIssueToPlannedLine(tx, jobId, product, reqRow?.item);
      const item = link
        ? await tx.jobItem.findUnique({ where: { id: link.line.id } })
        : await tx.jobItem.create({
            data: {
              jobId,
              description: `${product.name}${product.sku ? ` - ${product.sku}` : ""} - Issued by Storekeeper`,
              quantityPlanned: qty,
              quantityActual: qty,
              unitRate: product.unitPrice,
            },
          });

      const updatedRequest = reqRow
        ? await tx.inventoryRequest.findUnique({ where: { id: reqRow.id } })
        : null;
      return { updatedRequest, newItem: item, stockLedger, reqBefore, linkedFromIssue: link };
    }, { maxWait: 10000, timeout: 30000 });
    const { updatedRequest, newItem } = txResult;

    // Rollback snapshot (same shape fulfill_request records, so the audit
    // rollback engine's exact inverse covers this path too): previously an
    // issue through here wrote NO RollbackLog at all — only a Job-type
    // status entry whose rollback restores job fields while the stock,
    // ledger row and COGS stay moved.
    if (targetReq && txResult.reqBefore) {
      try {
        const cogsJournal = txResult.stockLedger
          ? await prisma.journalEntry.findFirst({
              where: { refType: "inventory_cogs", refId: txResult.stockLedger.id },
              select: { id: true },
            })
          : null;
        await AuditService.recordCrudAction({
          actorName: storekeeperName || "Storekeeper",
          actorRole: "storekeeper",
          entityType: "InventoryRequest",
          entityId: targetReq.id,
          entityNumber: job.jobNumber || `REQ-${targetReq.id.slice(0, 8)}`,
          actionType: "INVENTORY",
          description: `Storekeeper issued ${qty}x ${product.name} for Job #${job.jobNumber} (direct issue)`,
          stateBefore: {
            status: txResult.reqBefore.status,
            qtyIssued: txResult.reqBefore.qtyIssued,
            productId,
            quantity: qty,
            // DEFECT-A1: a linked issue created no line — the rollback
            // inverse restores this recorded pre-issue description instead
            // of deleting anything.
            ...(txResult.linkedFromIssue
              ? { jobItemDescription: txResult.linkedFromIssue.previousDescription }
              : {}),
          },
          stateAfter: {
            status: updatedRequest?.status || "issued",
            qtyIssued: Number(updatedRequest?.qtyIssued) || 0,
            productId,
            quantity: qty,
            jobItemId: txResult.linkedFromIssue ? undefined : newItem?.id,
            ...(txResult.linkedFromIssue
              ? { linkedJobItemId: newItem?.id, jobItemDescription: newItem?.description }
              : {}),
            stockLedgerId: txResult.stockLedger?.id || null,
            journalEntryId: cogsJournal?.id || null,
          },
          canRollback: true,
        });
      } catch (err) {
        console.error("[JobsService] Failed recording audit rollback for direct issue:", err);
      }
    }

    // 4. Log status history
    await this.logStatusChange(jobId, job.status, job.status, storekeeperName, {
      action: "inventory_issued",
      productId,
      productName: product.name,
      quantity: qty,
      requestId,
    });

    if (job.assignedTechnicianId) {
      const isPartial = updatedRequest && updatedRequest.status === "partially_issued";
      const totalReq = targetReq ? Number(targetReq.qtyRequested) : qty;
      const totalIssued = updatedRequest ? Number(updatedRequest.qtyIssued) : qty;
      const remaining = Math.max(0, totalReq - totalIssued);

      MobilePushService.sendAppRequest({
        recipientId: job.assignedTechnicianId,
        senderName: storekeeperName,
        senderRole: "storekeeper",
        type: "INVENTORY_ISSUED",
        title: isPartial ? `Parts partially issued — ${job.jobNumber}` : `Parts ready — ${job.jobNumber}`,
        body: isPartial
          ? `${qty} x ${product.name} issued (${totalIssued}/${totalReq} received, ${remaining} pending).`
          : `${qty} x ${product.name} is ready (${totalIssued}/${totalReq} complete). Open the job to check.`,
        priority: "high",
        payload: {
          jobId,
          productId,
          productName: product.name,
          quantity: qty,
          qtyIssued: totalIssued,
          qtyRequested: totalReq,
          qtyPending: remaining,
        },
      }).catch((e) => console.error("[JobsService] inventory push failed:", e));
    }

    return {
      success: true,
      jobItem: newItem,
      product: {
        id: product.id,
        name: product.name,
        remainingStock: product.stockQuantity - qty,
      },
    };
  }

  /**
   * Accountant or Admin adds services / items to the job even after creation.
   * Services are always quantity 1 (billable line, not stock units).
   */
  static async addJobServiceOrItem(
    jobId: string,
    description: string,
    quantity: number,
    unitRate: number,
    addedBy: string
  ) {
    const job = await prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new Error("Job not found");
    if (!canAddServiceOrItem(job)) {
      throw new Error(
        job.finalizedAt
          ? "Job is finalized and locked. Services/items cannot be added (auditor send-back reopens it for correction)."
          : `Cannot add services/items to a job in status '${job.status}'.`
      );
    }
    if (!description || !String(description).trim()) {
      throw new Error("Service/item description is required.");
    }

    const rate = Number(unitRate);
    if (!Number.isFinite(rate) || rate < 0) {
      throw new Error("Unit rate must be a non-negative number.");
    }
    const parsedQty = Number(quantity);
    if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
      throw new Error("Quantity must be a positive number.");
    }
    const lineError = jobLineError(parsedQty, rate, "service");
    if (lineError) throw new Error(lineError);
    const qty = parsedQty;

    // Locked fresh re-check (pass4 D-2): finalize takes the same lock,
    // so the line either lands before finalize's fresh totals read
    // (and is invoiced) or is refused on the finalized job.
    const newItem = await prisma.$transaction(async (tx) => {
      await JobsService.lockJobMutation(tx, jobId);
      const fresh = await tx.job.findUnique({ where: { id: jobId }, select: { status: true, finalizedAt: true } });
      if (!fresh || !canAddServiceOrItem(fresh)) {
        throw new Error(
          fresh?.finalizedAt
            ? "Job is finalized and locked. Services/items cannot be added (auditor send-back reopens it for correction)."
            : `Cannot add services/items to a job in status '${fresh?.status}'.`
        );
      }
      return tx.jobItem.create({
        data: {
          jobId,
          description: `${description} [Service Added by ${addedBy}]`,
          quantityPlanned: qty,
          quantityActual: qty,
          unitRate: rate,
        },
      });
    }, TX_OPTS);

    await this.logStatusChange(jobId, job.status, job.status, addedBy, {
      action: "service_added",
      itemId: newItem.id,
      description,
      quantity: qty,
      unitRate: rate,
    });

    // Lines can still be added while a job awaits verification — keep its
    // pending auto commission in step. Never throws.
    await AutoExpenseService.syncCommissionForJob(jobId);

    return newItem;
  }

  /**
   * Accountant or Admin removes a service line that was added through
   * addJobServiceOrItem (client rule 2026-12-02, companion to item 9).
   *
   * Boundary mirrors the add path exactly: the same canAddServiceOrItem
   * gate (not finalized, not terminal) — once a job is finalized its lines
   * are locked and the auditor send-back is the only reopening path.
   * Planned scope lines (created with the job) are NOT removable here;
   * only lines carrying a `service_added` audit entry (or the legacy
   * "[Service Added by …]" description stamp) qualify. Inventory lines are
   * never removable here — they carry stock and belong to the
   * return / misplaced flows.
   *
   * Money integrity: job totals are derived live from the remaining lines
   * and revenue posts only at finalize, so a pre-finalize removal needs no
   * GL entry. Collections already recorded against the job are NEVER
   * rewritten: if removing the line would drop the amount due (the same
   * tax-inclusive total the completion flow records as the settlement's
   * amountExpected) below what has already been collected, the removal is
   * refused with a coded SERVICE_REMOVAL_OVER_COLLECTED error (HTTP 400) —
   * the excess collection must be resolved in Accounts first; there is no
   * job-level over-collection / credit representation to park it in.
   * The delete + due recomputation run in ONE transaction, so a refused
   * removal leaves the line untouched. Pending discount requests for the
   * line are cancelled (the grant workflow must not decide a dead line);
   * an already-granted per-line discount lives on the line itself and
   * disappears with it. The removal is audit-logged (`service_removed`)
   * and the pending auto commission is re-synced from the remaining
   * lines, symmetric with the add path (paid/accrued claims stay locked).
   */
  static async removeJobServiceItem(jobId: string, itemId: string, removedBy: string) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { items: true },
    });
    if (!job) throw new Error("Job not found");
    if (!canAddServiceOrItem(job)) {
      throw new Error(
        job.finalizedAt
          ? "Job is finalized and locked. Services/items cannot be removed (auditor send-back reopens it for correction)."
          : `Cannot remove services/items from a job in status '${job.status}'.`
      );
    }
    if (!itemId || !String(itemId).trim()) {
      throw new Error("itemId is required.");
    }
    const item = job.items.find((it) => it.id === itemId);
    if (!item) throw new Error("Item not found on job.");
    if (!isServiceItem(item)) {
      throw new Error(
        "Only service lines can be removed here. Inventory lines are handled through stock returns or misplaced-item reports."
      );
    }

    // Only lines added through the Add Service flow qualify: a
    // `service_added` history entry for this item, or the description
    // stamp older builds wrote. Planned scope lines have neither.
    const history = await prisma.jobStatusHistory.findMany({
      where: { jobId },
      select: { metaJson: true },
    });
    const hasAddEntry = history.some((h) => {
      if (!h.metaJson || !String(h.metaJson).includes("service_added")) return false;
      try {
        const meta = JSON.parse(h.metaJson);
        return meta.action === "service_added" && String(meta.itemId || "") === String(item.id);
      } catch {
        return false;
      }
    });
    const hasAddStamp = /\[Service Added by\s+[^\]]+\]/i.test(item.description || "");
    if (!hasAddEntry && !hasAddStamp) {
      throw new Error(
        "Only services added through Add Service can be removed here. Planned job lines are part of the original work order scope."
      );
    }

    const cleanDesc = String(item.description || "")
      .replace(/\s*\[[^\]]*\]/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    const qty = item.quantityActual ?? item.quantityPlanned;
    const lineTotal = Math.round(qty * item.unitRate * 100) / 100;

    const { newDue, collected } = await prisma.$transaction(
      async (tx) => {
        await JobsService.lockJobMutation(tx, jobId);
        const fresh = await tx.job.findUnique({ where: { id: jobId }, select: { status: true, finalizedAt: true } });
        if (!fresh || !canAddServiceOrItem(fresh)) {
          throw new Error("Job is finalized and locked. Services/items cannot be removed (auditor send-back reopens it for correction).");
        }
        await tx.jobItem.delete({ where: { id: item.id } });

        const remaining = await tx.jobItem.findMany({ where: { jobId } });
        const t = JobsService.computeJobTotals({
          items: remaining,
          discountAmount: job.discountAmount,
        });
        // Same amount-due basis the completion flow records as the
        // settlement's amountExpected (tax-inclusive total).
        const due = (await TaxSettingsService.forJob(job, t.gross, t.discount, tx)).total;

        const settlements = await tx.hisaabSettlement.findMany({
          where: { jobId, status: { not: "superseded" } },
          select: { amountCollected: true },
        });
        const collectedTotal =
          Math.round(settlements.reduce((sum, s) => sum + (s.amountCollected || 0), 0) * 100) / 100;

        if (collectedTotal > due + 0.005) {
          const err: any = new Error(
            `Cannot remove '${cleanDesc}' from Job ${job.jobNumber}: PKR ${collectedTotal.toLocaleString()} has already been collected on this job, but removing the service would drop the amount due to PKR ${due.toLocaleString()}. The collected amount cannot be rewritten here — resolve the excess collection in Accounts before removing this service.`
          );
          err.code = "SERVICE_REMOVAL_OVER_COLLECTED";
          throw err;
        }

        // A pending discount request must not outlive its line.
        await tx.jobDiscountRequest.updateMany({
          where: { jobId, itemId: item.id, status: "pending" },
          data: {
            status: "cancelled",
            decidedBy: removedBy,
            decidedAt: new Date(),
            decisionNote: "Service line removed by office; request no longer applicable.",
          },
        });

        return { newDue: due, collected: collectedTotal };
      },
      { maxWait: 10000, timeout: 30000 }
    );

    await this.logStatusChange(jobId, job.status, job.status, removedBy, {
      action: "service_removed",
      itemId: item.id,
      description: cleanDesc,
      quantity: qty,
      unitRate: item.unitRate,
      lineTotal,
    });

    // Symmetric with the add path: recompute the pending auto commission
    // from the remaining lines, so a removed service never pays commission.
    // Never throws.
    await AutoExpenseService.syncCommissionForJob(jobId);

    return {
      success: true,
      removedItem: {
        id: item.id,
        description: cleanDesc,
        quantity: qty,
        unitRate: item.unitRate,
        lineTotal,
      },
      amountDue: newDue,
      amountCollected: collected,
    };
  }

  /**
   * Storekeeper records stock returned by technician upon job completion or pause.
   * Creates the StockReturn AND acknowledges it (restock + ledger + GL) in ONE transaction,
   * so a failed product match / GL posting leaves no half-recorded return.
   * The product must resolve (productId, linked jobItemId "(SKU)", SKU or exact name).
   */
  static async recordStockReturn(
    jobId: string,
    technicianId: string,
    item: string,
    qtyReturned: number,
    storekeeperName: string,
    notes?: string,
    opts?: { productId?: string | null; jobItemId?: string | null }
  ) {
    const job = await prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new Error("Job not found");

    // Terminal-status guard: once a job is finalized/verified its billing is
    // locked — restocking then would post a COGS reversal while the customer
    // stays billed for the returned material. The auditor send-back is the
    // only reopening path. (acknowledgeStockReturn enforces the same rule
    // for returns filed before the lock.)
    if (job.finalizedAt || ["Finalized", "Verified", "Cancelled", "Canceled", "TechnicianReassigned", "Closed"].includes(job.status)) {
      throw new Error(
        `Stock returns cannot be recorded on Job ${job.jobNumber} in status '${job.status}'. The job's billing is locked.`
      );
    }

    const qty = Number(qtyReturned);
    const returnQtyError = jobQuantityError(qty, "Quantity returned");
    if (returnQtyError) throw new Error(returnQtyError);

    const product = await InventoryService.resolveReturnProduct(prisma, {
      productId: opts?.productId,
      jobItemId: opts?.jobItemId,
      item,
    });
    if (!product) {
      throw new Error(
        `Cannot record stock return: '${item}' does not match any warehouse product (by id, SKU or exact name). Pick the product and retry.`
      );
    }

    // Cap verification (module 08 / G8): quantity returned can never
    // exceed what the ledger issued to this job minus returns already
    // filed — the exact getReturnableQty math acknowledgeStockReturn
    // enforces, applied unconditionally. The old check was skipped when
    // ledger-issued was 0 (planned-but-never-issued material could be
    // "returned" in any qty) and inflated issued qty by matching ledger
    // notes containing the job number (another job's note could match).
    const cap = await InventoryService.getReturnableQty(prisma, jobId, product.id);
    if (qty > cap.returnable + 1e-9) {
      throw new Error(
        `Cannot return ${qty} of '${product.name}'. Total issued to Job ${job.jobNumber}: ${cap.issuedQty}, already returned/filed: ${cap.returnedQty}. Maximum returnable: ${cap.returnable}.`
      );
    }

    const acknowledged = await prisma.$transaction(async (tx) => {
      const record = await tx.stockReturn.create({
        data: {
          jobId,
          technicianId: technicianId || job.assignedTechnicianId || "unknown",
          item,
          productId: product.id,
          qtyReturned: qty,
        },
      });

      const ack = await InventoryService.acknowledgeStockReturn(record.id, storekeeperName, {
        productId: product.id,
        tx,
      });

      await tx.jobStatusHistory.create({
        data: {
          jobId,
          fromStatus: job.status,
          toStatus: job.status,
          changedBy: storekeeperName,
          metaJson: JSON.stringify({
            action: "stock_return_recorded",
            returnId: record.id,
            item,
            productId: product.id,
            qtyReturned: qty,
            notes,
            acknowledgedAt: ack.acknowledgedAt,
          }),
        },
      });
      return ack;
    }, TX_OPTS);

    // The transaction above writes JobStatusHistory directly; log through
    // logStatusChange as well so the return reaches the Audit Trail.
    await this.logStatusChange(jobId, job.status, job.status, storekeeperName, {
      action: "recordStockReturn",
      item,
      productId: product.id,
      qtyReturned: qty,
    });

    // Rollback snapshot (entityType StockReturn): the AuditService rollback
    // engine's exact inverse reverses the inventory_return journal, takes
    // the restocked quantity back out and deletes the return row. Without
    // this entry a stock return could never be rolled back at all.
    try {
      const returnJournal = await prisma.journalEntry.findFirst({
        where: { refType: "inventory_return", refId: acknowledged.id },
        select: { id: true },
      });
      await AuditService.recordCrudAction({
        actorName: storekeeperName || "Storekeeper",
        actorRole: "storekeeper",
        entityType: "StockReturn",
        entityId: acknowledged.id,
        entityNumber: job.jobNumber,
        actionType: "INVENTORY",
        description: `Stock return recorded & acknowledged: ${qty}x ${product.name} from Job #${job.jobNumber}`,
        stateBefore: null,
        stateAfter: {
          stockReturnId: acknowledged.id,
          jobId,
          productId: product.id,
          qtyReturned: qty,
          journalEntryId: returnJournal?.id || null,
        },
        canRollback: true,
      });
    } catch (err) {
      console.error("[JobsService] Failed recording audit rollback for stock return:", err);
    }

    return acknowledged;
  }

  /**
   * Storekeeper / Supervisor records misplaced or lost items by technician.
   */
  static async recordMisplacedItem(
    jobId: string,
    technicianId: string,
    item: string,
    qtyMisplaced: number,
    reportedBy: string,
    reason?: string,
    cashCollection?: {
      amount: number;
      notes?: string;
      /** COA code the collected cash is received into. Absent = mapped default (11105). */
      accountCode?: string;
    },
    opts?: {
      /**
       * Batch stamp (module 10): items 2+ of one batch whose cash was
       * collected once on item 1. No GL posts here; the meta is stamped
       * sharedBatch so clearance credits the quantity as paid.
       */
      batchCashRecovery?: { amount: number; receivedBy: string };
    }
  ) {
    const job = await prisma.job.findUnique({ where: { id: jobId }, include: { items: true } });
    if (!job) throw new Error("Job not found");

    // DEC-2 (2026-12-02): Settings → Posting & Payments can block
    // misplaced-item reports on finalized jobs (the stock-return rule).
    // Default stays "allow" — the deliberate Dec-01 any-status design.
    if (
      !(await getMisplacedOnFinalizedAllowed()) &&
      (job.finalizedAt || job.status === "Finalized" || job.status === "Verified")
    ) {
      const err: any = new Error(
        `Job ${job.jobNumber} is finalized. Misplaced items cannot be reported on a finalized job (Settings → Posting & Payments).`
      );
      err.code = "MISPLACED_JOB_FINALIZED";
      throw err;
    }

    // Job Card SOP (2026-12-01): NO payment collection before job completion.
    // Recording the misplaced item itself stays allowed at any status, but
    // collecting cash for it (collectCashNow) is a collection against the job
    // and is gated exactly like hisaab / cash handover.
    if (cashCollection && cashCollection.amount > 0 && !isJobCompleted(job)) {
      throw new Error(
        `Job ${job.jobNumber} is not completed. Cash for a misplaced item cannot be collected before the work order is completed — record the item now and collect the cash after completion.`
      );
    }

    // Client rule 2026-12-24 (module 10): inventory not returned blocks
    // hisaab UNLESS the misplaced payment is collected. On a completed job
    // the payment is therefore compulsory at report time (every door —
    // ERP drawer, technician app, crafted PATCH). Before completion the
    // report may be recorded without cash (collection is barred then), but
    // it does NOT unblock hisaab: collectMisplacedPayment settles it later.
    if (isJobCompleted(job) && !opts?.batchCashRecovery && !(cashCollection && cashCollection.amount > 0)) {
      const err: any = new Error(
        `Misplaced payment is compulsory for Job ${job.jobNumber}: collect the cash from the technician with this report. ` +
          `Without the payment the job's hisaab stays blocked.`
      );
      err.code = "MISPLACED_PAYMENT_REQUIRED";
      throw err;
    }
    if (cashCollection && cashCollection.amount > 0 && !(technicianId || job.assignedTechnicianId)) {
      throw new Error(
        `Job ${job.jobNumber} has no technician assigned, so the misplaced cash recovery cannot be recorded against a technician. Assign the technician first.`
      );
    }

    const qty = Number(qtyMisplaced);
    const misplacedQtyError = jobQuantityError(qty, "Quantity misplaced");
    if (misplacedQtyError) throw new Error(misplacedQtyError);
    if (cashCollection) {
      const cashError = jobPaymentError(cashCollection.amount, "Cash amount");
      if (cashError) throw new Error(cashError);
    }
    // Only physical stock can be misplaced (client rule 2026-12-02, item 3):
    // the ERP picker already filters service lines out, but the API accepted
    // them, writing a meaningless misplaced record for a service (and, via
    // the clearance maths, for a line that can never hold stock). Refuse a
    // report that names one of this job's service lines.
    const namedLine = (job.items || []).find(
      (it) =>
        this.stockTextMatches(String(item || ""), this.cleanStockDescription(it.description)) ||
        this.stockTextMatches(this.cleanStockDescription(it.description), String(item || ""))
    );
    if (namedLine && isServiceItem(namedLine)) {
      const err: any = new Error(
        `'${item}' is a service on Job ${job.jobNumber}. Only physical inventory items can be reported as misplaced.`
      );
      err.code = "MISPLACED_SERVICE_ITEM";
      throw err;
    }
    // Cap: cumulative misplaced quantity for an item can never exceed what
    // was actually issued to this job. Prior records live in the job's
    // status-history metas (there is no misplaced-items table).
    {
      const product = await InventoryService.resolveReturnProduct(prisma, { item }).catch(() => null);
      if (product) {
        const outRows = await prisma.stockLedger.findMany({
          where: {
            productId: product.id,
            direction: "out",
            refType: "job_consumption",
            OR: [{ refId: jobId }, { notes: { contains: job.jobNumber } }],
          },
          select: { qty: true },
        });
        const totalIssued = outRows.reduce((s, e) => s + e.qty, 0);
        if (totalIssued > 0) {
          const priorMeta = await prisma.jobStatusHistory.findMany({
            where: { jobId, metaJson: { contains: "misplaced_item_by_technician" } },
            select: { metaJson: true },
          });
          let alreadyMisplaced = 0;
          for (const row of priorMeta) {
            try {
              const meta = JSON.parse(row.metaJson || "{}");
              if (meta.action === "misplaced_item_by_technician" && meta.item === item) {
                alreadyMisplaced += Number(meta.qtyMisplaced) || 0;
              }
            } catch { /* unparseable legacy meta — ignore */ }
          }
          if (alreadyMisplaced + qty > totalIssued + 1e-9) {
            throw new Error(
              `Cannot record ${qty} more of '${item}' as misplaced: ${totalIssued} were issued to Job ${job.jobNumber} and ${alreadyMisplaced} are already recorded misplaced.`
            );
          }
        }
      }
    }
    const techId = technicianId || job.assignedTechnicianId;

    let cashRecoveryResult = null;
    let receivedIntoAccountCode: string | null = null;
    if (cashCollection && cashCollection.amount > 0 && techId) {
      const recoveredAmt = Number(cashCollection.amount);
      if (!Number.isFinite(recoveredAmt) || recoveredAmt <= 0) {
        throw new Error("Cash recovery amount must be a positive number.");
      }
      // The collected cash must reach the GL, not only the technician sub-ledger:
      // Dr receiving account (the account the recorder chose; the mapped settlement
      // collection vault 11105 when none was chosen) / Cr job revenue receivable
      // (11201), posted in the SAME transaction as the ledger entry. If the GL post
      // fails the whole recording fails with that error — the money is never
      // silently lost.
      await prisma.$transaction(async (tx) => {
        // Duplicate guard: the same on-the-spot collection (same job,
        // technician, item and amount) must never be recorded twice — a
        // replay previously credited AR again for money collected once.
        const alreadyCollected = await tx.technicianLedgerEntry.findFirst({
          where: {
            technicianId: techId,
            type: "hisaab_received",
            refJobId: jobId,
            amount: recoveredAmt,
            notes: { contains: `misplaced item (${qty}x ${item})` },
          },
          select: { id: true },
        });
        if (alreadyCollected) {
          throw new Error(
            `A cash recovery of PKR ${recoveredAmt} for ${qty}x ${item} is already recorded on Job ${job.jobNumber}. Refusing to collect it twice.`
          );
        }
        // Resolve the receiving account FIRST: cash received must land in a
        // real cash/bank account — getCashBankAccountByCode enforces that (a
        // caller-chosen code previously only had to be any active leaf).
        const receivingAccount = cashCollection.accountCode
          ? await AccountsPostingService.getCashBankAccountByCode(cashCollection.accountCode, tx)
          : await AccountMappingService.resolveAccount({
              transactionType: "settlement_collection_vault",
              prismaClient: tx,
            });
        receivedIntoAccountCode = receivingAccount.code;

        const ledgerEntry = await tx.technicianLedgerEntry.create({
          data: {
            technicianId: techId,
            type: "hisaab_received",
            amount: recoveredAmt,
            refJobId: jobId,
            notes: `On-the-spot cash collection for misplaced item (${qty}x ${item}). Received by ${reportedBy}. ${cashCollection.notes || ""}`,
          },
        });

        // C6 Q1 (2026-12-02): Settings → Posting & Payments can name the
        // account a misplaced-item recovery is credited to. Unselected
        // (default) = the job revenue receivable (11201) with the customer
        // as party, exactly as before. A stored code that no longer
        // resolves to a postable leaf account fails the collection loudly
        // rather than posting somewhere silently.
        const recoveryAccountCode = await getMisplacedRecoveryAccountCode();
        let creditAccount;
        let creditParty: { partyType: string; partyId: string } | Record<string, never> = {};
        if (recoveryAccountCode) {
          creditAccount = await tx.account.findFirst({
            where: { code: recoveryAccountCode, isActive: true },
          });
          if (!creditAccount) {
            throw new Error(
              `The misplaced-item recovery account set in Settings (${recoveryAccountCode}) does not exist or is inactive. Fix it in Settings → Posting & Payments.`
            );
          }
          const childCount = await tx.account.count({ where: { parentId: creditAccount.id } });
          if (childCount > 0) {
            throw new Error(
              `The misplaced-item recovery account set in Settings (${recoveryAccountCode}) is a group account. Choose a posting (leaf) account in Settings → Posting & Payments.`
            );
          }
        } else {
          creditAccount = await AccountMappingService.resolveAccount({
            transactionType: "job_revenue_receivable",
            prismaClient: tx,
          });
          creditParty = job.customerId ? { partyType: "customer", partyId: job.customerId } : {};
        }

        await AccountsPostingService.post({
          memo: `Misplaced item cash recovery on Job ${job.jobNumber}: ${qty}x ${item} collected from technician by ${reportedBy}`,
          refType: "misplaced_item_collection",
          refId: ledgerEntry.id,
          idempotencyKey: `misplaced_item_collection:${ledgerEntry.id}`,
          postedBy: reportedBy,
          lines: [
            { accountId: receivingAccount.id, debit: recoveredAmt, credit: 0 },
            {
              accountId: creditAccount.id,
              debit: 0,
              credit: recoveredAmt,
              ...creditParty,
            },
          ],
          tx,
        });
      }, TX_OPTS);

      cashRecoveryResult = {
        amount: recoveredAmt,
        receivedBy: reportedBy,
        notes: cashCollection.notes,
        receivedIntoAccountCode,
      };
    }

    const cashRecoveryMeta =
      cashRecoveryResult ||
      (opts?.batchCashRecovery
        ? {
            amount: 0,
            sharedBatch: true,
            batchAmount: opts.batchCashRecovery.amount,
            receivedBy: opts.batchCashRecovery.receivedBy,
          }
        : null);
    await this.logStatusChange(jobId, job.status, job.status, reportedBy, {
      action: "misplaced_item_by_technician",
      technicianId: techId,
      item,
      qtyMisplaced: qty,
      reason: reason || "Item misplaced/lost on site during execution",
      cashRecovery: cashRecoveryMeta,
    });

    return {
      success: true,
      message:
        `Recorded ${qty}x ${item} as misplaced by technician.` +
        (cashRecoveryResult
          ? ` Recovered PKR ${cashRecoveryResult.amount.toLocaleString()} on the spot cash.`
          : opts?.batchCashRecovery
            ? ` Covered by the batch cash recovery of PKR ${opts.batchCashRecovery.amount.toLocaleString()}.`
            : ` No payment collected yet — hisaab for this job stays blocked until the misplaced payment is collected.`) +
        ` Logged in audit trail.`,
      cashRecovery: cashRecoveryMeta,
      paymentPending: !cashRecoveryMeta,
    };
  }

  /**
   * Collect the payment for a misplaced item that was reported WITHOUT cash
   * (module 10 collect-later door: pre-completion reports, legacy/app
   * reports). Posts the same GL as the at-report recovery (Dr receiving
   * account / Cr recovery account) + technician sub-ledger, then writes a
   * `misplaced_payment_recorded` meta covering `qtyCovered` of the unpaid
   * reported quantity — only then does stock clearance credit it and hisaab
   * unblock. Amount is free (accountant judgement, same as at-report).
   */
  static async collectMisplacedPayment(
    jobId: string,
    input: {
      technicianId?: string;
      item: string;
      qtyCovered: number;
      amount: number;
      notes?: string;
      accountCode?: string;
    },
    reportedBy: string
  ) {
    const job = await prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new Error("Job not found");
    if (!isJobCompleted(job)) {
      throw new Error(
        `Job ${job.jobNumber} is not completed. Cash for a misplaced item cannot be collected before the work order is completed.`
      );
    }
    const item = String(input.item || "").trim();
    const qty = Number(input.qtyCovered);
    const qtyError = jobQuantityError(qty, "Quantity covered");
    if (!item || qtyError) throw new Error(qtyError || "Item is required.");
    const amount = Math.round((Number(input.amount) || 0) * 100) / 100;
    const cashError = jobPaymentError(amount, "Cash amount");
    if (cashError) throw new Error(cashError);
    const techId = input.technicianId || job.assignedTechnicianId;
    if (!techId) {
      throw new Error(
        `Job ${job.jobNumber} has no technician assigned, so the misplaced payment cannot be recorded against a technician.`
      );
    }

    const { unpaid } = await this.getMisplacedReports(jobId);
    const unpaidForItem = unpaid.find((u) => u.item === item)?.qty || 0;
    if (unpaidForItem <= 0.001) {
      throw new Error(
        `No unpaid misplaced report for '${item}' on Job ${job.jobNumber} — it was either never reported or its payment is already collected.`
      );
    }
    if (qty > unpaidForItem + 0.001) {
      throw new Error(
        `Only ${unpaidForItem}x ${item} is reported misplaced without payment on Job ${job.jobNumber}; cannot collect payment for ${qty}.`
      );
    }

    let receivedIntoAccountCode: string | null = null;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `misplaced_payment:${jobId}`);
      // Re-check unpaid inside the lock: a concurrent collection for the
      // same report must not double-collect.
      const history = await tx.jobStatusHistory.findMany({
        where: { jobId, metaJson: { contains: "misplaced_" } },
        select: { metaJson: true, changedAt: true },
      });
      const stillUnpaid =
        this.parseMisplacedMetas(history).unpaid.find((u) => u.item === item)?.qty || 0;
      if (qty > stillUnpaid + 0.001) {
        throw new Error(
          `The misplaced payment for '${item}' on Job ${job.jobNumber} is already collected. Refusing to collect it twice.`
        );
      }
      const alreadyCollected = await tx.technicianLedgerEntry.findFirst({
        where: {
          technicianId: techId,
          type: "hisaab_received",
          refJobId: jobId,
          amount,
          notes: { contains: `misplaced payment (${qty}x ${item})` },
        },
        select: { id: true },
      });
      if (alreadyCollected) {
        throw new Error(
          `A misplaced payment of PKR ${amount} for ${qty}x ${item} is already recorded on Job ${job.jobNumber}. Refusing to collect it twice.`
        );
      }
      const receivingAccount = input.accountCode
        ? await AccountsPostingService.getCashBankAccountByCode(input.accountCode, tx)
        : await AccountMappingService.resolveAccount({
            transactionType: "settlement_collection_vault",
            prismaClient: tx,
          });
      receivedIntoAccountCode = receivingAccount.code;
      const ledgerEntry = await tx.technicianLedgerEntry.create({
        data: {
          technicianId: techId,
          type: "hisaab_received",
          amount,
          refJobId: jobId,
          notes: `Misplaced payment (${qty}x ${item}) collected after report. Received by ${reportedBy}. ${input.notes || ""}`,
        },
      });
      const recoveryAccountCode = await getMisplacedRecoveryAccountCode();
      let creditAccount;
      let creditParty: { partyType: string; partyId: string } | Record<string, never> = {};
      if (recoveryAccountCode) {
        creditAccount = await tx.account.findFirst({
          where: { code: recoveryAccountCode, isActive: true },
        });
        if (!creditAccount) {
          throw new Error(
            `The misplaced-item recovery account set in Settings (${recoveryAccountCode}) does not exist or is inactive. Fix it in Settings → Posting & Payments.`
          );
        }
        const childCount = await tx.account.count({ where: { parentId: creditAccount.id } });
        if (childCount > 0) {
          throw new Error(
            `The misplaced-item recovery account set in Settings (${recoveryAccountCode}) is a group account. Choose a posting (leaf) account in Settings → Posting & Payments.`
          );
        }
      } else {
        creditAccount = await AccountMappingService.resolveAccount({
          transactionType: "job_revenue_receivable",
          prismaClient: tx,
        });
        creditParty = job.customerId ? { partyType: "customer", partyId: job.customerId } : {};
      }
      await AccountsPostingService.post({
        memo: `Misplaced item payment on Job ${job.jobNumber}: ${qty}x ${item} collected from technician by ${reportedBy}`,
        refType: "misplaced_item_collection",
        refId: ledgerEntry.id,
        idempotencyKey: `misplaced_item_collection:${ledgerEntry.id}`,
        postedBy: reportedBy,
        lines: [
          { accountId: receivingAccount.id, debit: amount, credit: 0 },
          { accountId: creditAccount.id, debit: 0, credit: amount, ...creditParty },
        ],
        tx,
      });
      await tx.jobStatusHistory.create({
        data: {
          jobId,
          fromStatus: job.status,
          toStatus: job.status,
          changedBy: reportedBy,
          metaJson: JSON.stringify({
            action: "misplaced_payment_recorded",
            technicianId: techId,
            item,
            qtyPaid: qty,
            amount,
            receivedBy: reportedBy,
            receivedIntoAccountCode,
            notes: input.notes || undefined,
          }),
        },
      });
    }, TX_OPTS);

    await this.logStatusChange(jobId, job.status, job.status, reportedBy, {
      action: "collect_misplaced_payment",
      technicianId: techId,
      item,
      qtyPaid: qty,
      amount,
      receivedIntoAccountCode,
    });

    return {
      success: true,
      message: `Collected PKR ${amount.toLocaleString()} misplaced payment for ${qty}x ${item} on Job ${job.jobNumber}.`,
      amount,
      receivedIntoAccountCode,
    };
  }

  /**
   * Generate (or revise) the job's official tax invoice.
   *
   * Numbering unification (2026-12-18): a NEW invoice always draws the next
   * number from the single ERP series via DocumentSequenceService
   * (INV-YYYY-NNNN) inside the transaction below — the old
   * `INV-{jobNumber}` fallback and the caller-supplied custom-number bypass
   * are gone. `customInvoiceNumber` is kept in the signature only so
   * existing callers (TaxInvoiceDrawer via generate_custom_invoice) keep
   * working: the drawer's legacy pre-fill `INV-{jobNumber}` and the
   * existing invoice's own number are treated as "no custom number", and
   * any other value is rejected rather than silently ignored (Invoice has
   * no externalRef column to park it in). Revising an existing invoice
   * never renumbers it, even if it carries a legacy INV-{jobNumber}.
   */
  static async generateCustomInvoice(
    jobId: string,
    customInvoiceNumber: string,
    createdBy: string,
    manualItems?: Array<{ description: string; quantity: number; unitRate: number }>,
    discountAmount?: number
  ) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: { customer: true, items: true },
    });
    if (!job) throw new Error("Job not found");

    // Finalize lock: once a job is finalized its invoice + GL are settled and
    // the only way back is the auditor send-back. This path previously
    // bypassed the lock entirely — on a Finalized/Verified job it rewrote
    // the billed items and discount and re-issued the invoice, while the
    // printed invoice and dashboards kept reading the old figures.
    if (
      job.finalizedAt ||
      ["Finalized", "Verified", "Cancelled", "TechnicianReassigned"].includes(job.status)
    ) {
      throw new Error(
        `Job ${job.jobNumber} is ${job.status} and its billing is locked. Its invoice can no longer be revised here.`
      );
    }

    // Guard: Invoices can only be raised after field work is completed
    // Any completed status counts (Completed, AwaitingFeedback, CompletedPendingVerification ...).
    const isCompleted = isJobCompleted(job);
    // The job's own live invoice (resolved by JOB, not by the requested
    // number): keying on the number let a re-issue under a different number
    // create a SECOND invoice for the same job and double-debit the
    // customer sub-ledger.
    const jobInvoice = await prisma.invoice.findFirst({
      where: { jobId: job.id, status: { not: "cancelled" } },
      orderBy: { createdAt: "desc" },
    });
    if (!jobInvoice && !isCompleted) {
      throw new Error(
        `Cannot generate an invoice for Work Order #${job.jobNumber} while status is "${job.status}". The job must be completed ("CompletedPendingVerification" or "Finalized") before an invoice can be issued.`
      );
    }
    // Same gates as finalize (pass4 D-10 note): this door posts revenue,
    // so it must not bypass the feedback gate, a pending discount
    // decision, or the material-return gate, and AwaitingFeedback is
    // not invoiceable yet.
    if (job.status === "AwaitingFeedback") {
      throw new Error(
        `Job ${job.jobNumber} is awaiting customer feedback. Record the feedback first, then generate the invoice.`
      );
    }
    const pendingDiscounts = await prisma.jobDiscountRequest.count({ where: { jobId, status: "pending" } });
    if (pendingDiscounts > 0) {
      throw new Error(`Job ${job.jobNumber} has ${pendingDiscounts} pending discount request(s). Approve or reject them before generating the invoice.`);
    }
    const feedbackGate = await JobsService.feedbackGateState(job);
    if (!feedbackGate.satisfied) {
      const err: any = new Error(
        `Job ${job.jobNumber} cannot be invoiced: customer feedback has not been recorded for this job. Record the feedback call, or have a manager record a feedback-gate override with a reason.`
      );
      err.code = "FEEDBACK_REQUIRED";
      throw err;
    }
    await this.assertMaterialReturnsClearForFinal(job);
    if (job.isFoc && !job.focApprovedBy) {
      throw new Error(`Job ${job.jobNumber} is marked FOC but the FOC approval is still pending. A jobs.approve_foc holder must approve it before invoicing.`);
    }

    // Custom numbers no longer bypass the series (see method doc). The
    // TaxInvoiceDrawer still pre-fills `INV-{jobNumber}` for a new invoice
    // and the real number when revising — both mean "system assigns /
    // keep existing". Anything else was typed deliberately, so fail loudly
    // instead of issuing a different number than the accountant expects.
    const requestedNumber = typeof customInvoiceNumber === "string" ? customInvoiceNumber.trim() : "";
    const isLegacyDrawerDefault = requestedNumber === `INV-${job.jobNumber}`;
    if (requestedNumber && !isLegacyDrawerDefault && requestedNumber !== jobInvoice?.invoiceNumber) {
      throw new Error(
        jobInvoice
          ? `Job ${job.jobNumber} already has invoice '${jobInvoice.invoiceNumber}'. Revise that invoice — a job cannot carry two invoices, and invoices are never renumbered.`
          : `Invoice numbers are assigned automatically from the INV-YYYY-NNNN series and cannot be set manually ('${requestedNumber}' was not used). Clear the invoice number and generate again to draw the next number.`
      );
    }
    if (jobInvoice?.status === "paid") {
      throw new Error(`Invoice '${jobInvoice.invoiceNumber}' is already marked paid and cannot be modified.`);
    }

    // Manual lines are validated BEFORE anything is wiped (Jobs QA
    // 2026-12-14 sibling sweep): a negative rate / quantity here rewrote the
    // billed items and posted negative revenue, the same hole the create
    // path had. Discount likewise cannot be negative or absurd.
    if (Array.isArray(manualItems) && manualItems.length > 0) {
      for (let i = 0; i < manualItems.length; i++) {
        const lineError = jobLineError(
          manualItems[i]?.quantity,
          manualItems[i]?.unitRate,
          `invoice item ${i + 1}`
        );
        if (lineError) throw new Error(lineError);
      }
    }
    if (discountAmount !== undefined && discountAmount !== null) {
      const discountError = jobPaymentError(discountAmount, "Discount amount");
      if (discountError) throw new Error(discountError);
    }

    // Everything below is ONE transaction: the manual-item wipe, the
    // discount change, the totals, the invoice write, the GL sync and the
    // sub-ledger delta commit or roll back together. Previously the wipe
    // and discount update ran outside the transaction, so a failed invoice
    // (duplicate number, unmapped account) left the job's billed items
    // already replaced with no invoice to show for it.
    const { invoice, invoiceNum, gl, advanceAdjusted, net, freshStatus, itemsCount, isRevision } =
      await prisma.$transaction(async (tx) => {
        // One invoice-creation at a time per job. Previously a duplicate
        // custom number died on the unique constraint; now that numbers
        // are auto-drawn, two concurrent generates would each draw a
        // different serial and create TWO invoices for the job without
        // this lock (the in-tx re-read below then revises instead).
        await JobsService.lockJobMutation(tx, jobId);
        await tx.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtext($1))`,
          `wms:job-invoice:${jobId}`
        );
        // Re-check the lock on a fresh in-tx read.
        const locked = await tx.job.findUnique({
          where: { id: jobId },
          select: { finalizedAt: true, status: true, jobNumber: true },
        });
        if (
          !locked ||
          locked.finalizedAt ||
          ["Finalized", "Verified", "Cancelled", "TechnicianReassigned"].includes(locked.status)
        ) {
          throw new Error(
            `Job ${locked?.jobNumber || ""} was finalized or cancelled while the invoice was being prepared. Refresh and retry.`
          );
        }

        // If manual items are provided by accounting, replace the JobItem records
        if (Array.isArray(manualItems) && manualItems.length > 0) {
          await tx.jobItem.deleteMany({ where: { jobId } });
          await tx.jobItem.createMany({
            data: manualItems.map((it) => ({
              jobId,
              description: it.description?.trim() || "Service Item",
              quantityPlanned: Number(it.quantity) || 1,
              quantityActual: Number(it.quantity) || 1,
              unitRate: Number(it.unitRate) || 0,
            })),
          });
        }

        if (discountAmount !== undefined && discountAmount !== null) {
          await tx.job.update({
            where: { id: jobId },
            data: { discountAmount: Math.max(0, Number(discountAmount) || 0) },
          });
        }

        // Reload job with fresh items
        const freshJob = await tx.job.findUnique({
          where: { id: jobId },
          include: { customer: true, items: true },
        });
        if (!freshJob) throw new Error("Job not found");

        // Compute billable total
        let total = 0;
        for (const it of freshJob.items) {
          const q = it.quantityActual !== null && it.quantityActual !== undefined ? it.quantityActual : it.quantityPlanned;
          total += q * it.unitRate;
        }
        const grossTotal = Math.round(total * 100) / 100;
        if ((freshJob.discountAmount || 0) > grossTotal + 0.005) {
          throw new Error(`Discount amount cannot exceed the gross total (PKR ${grossTotal.toLocaleString()}) of this job.`);
        }
        const disc = Math.round(Math.min(Math.max(0, freshJob.discountAmount || 0), grossTotal) * 100) / 100;
        // Sales tax per Settings > Taxes (an existing invoice keeps its own tax snapshot)
        const taxRes = freshJob.isFoc ? null : await TaxSettingsService.forJob(freshJob, grossTotal, disc);
        const net = freshJob.isFoc ? 0 : taxRes ? taxRes.total : Math.max(0, grossTotal - disc);
        const taxFields = {
          subtotal: grossTotal,
          discountAmount: disc,
          taxAmount: taxRes?.tax || 0,
        };

        // The invoice voucher (Dr AR / Cr Revenue / Cr Output tax) is posted together with the invoice
        // ("Accounts Linking" #1): an invoice can no longer exist without its journal, so a later receipt
        // never drives AR negative while revenue stays 0. FOC jobs keep their voucher at finalize.
        const prep = freshJob.isFoc ? null : await this.prepareJobRevenuePosting(freshJob);

        // Re-resolve by JOB inside the tx (not only the pre-tx snapshot):
        // a concurrent generate that committed first is revised, never
        // duplicated. Its number is kept exactly as issued.
        const existingInTx = await tx.invoice.findFirst({
          where: { jobId: freshJob.id, status: { not: "cancelled" } },
          orderBy: { createdAt: "desc" },
        });
        if (existingInTx?.status === "paid") {
          throw new Error(`Invoice '${existingInTx.invoiceNumber}' is already marked paid and cannot be modified.`);
        }
        const amountBefore = existingInTx ? existingInTx.amount || 0 : 0;
        // New invoice: draw from the single INV-YYYY-NNNN series, inside
        // this tx so the serial commits/rolls back with the invoice.
        const invoiceNum = existingInTx
          ? existingInTx.invoiceNumber
          : await DocumentSequenceService.nextInvoiceNumber(tx);
        let invoice;
        if (existingInTx) {
          invoice = await tx.invoice.update({
            where: { id: existingInTx.id },
            data: {
              amount: net,
              jobId: freshJob.id,
              customerId: freshJob.customerId,
              customerName: freshJob.customer.name,
              ...(existingInTx.taxApplied ? taxFields : {}),
            },
          });
        } else {
          invoice = await tx.invoice.create({
            data: {
              invoiceNumber: invoiceNum,
              jobId: freshJob.id,
              customerId: freshJob.customerId,
              customerName: freshJob.customer.name,
              amount: net,
              status: "unpaid",
              taxApplied: true,
              ...taxFields,
              ...invoiceTaxSnapshot(taxRes, taxFields.taxAmount),
            },
          });
        }

        const gl = prep ? await JobsService.syncJobRevenueGL(tx, freshJob, prep, createdBy) : null;

        // Customer sub-ledger follows the invoice amount (first issue, or the change on re-issue).
        const delta = Math.round((net - amountBefore) * 100) / 100;
        if (prep && freshJob.customerId && Math.abs(delta) >= 0.005) {
          await SubLedgerService.recordCustomerEntry({
            customerId: freshJob.customerId,
            entryType: delta > 0 ? "invoice" : "credit_note",
            documentNumber: amountBefore > 0 ? `${invoiceNum}-ADJ` : invoiceNum,
            journalEntryId: gl?.revenueEntryId || undefined,
            debit: delta > 0 ? delta : 0,
            credit: delta < 0 ? Math.abs(delta) : 0,
            notes: amountBefore > 0
              ? `Invoice ${invoiceNum} revised for Job ${freshJob.jobNumber}: ${amountBefore} -> ${net}`
              : `Invoice ${invoiceNum} for Job ${freshJob.jobNumber}`,
            tx,
          });
        }

        // Money the customer paid in advance (21105) is adjusted against the new invoice.
        const advanceAdjusted =
          prep && net > 0 ? await CustomerReceiptService.applyAdvancesToInvoice(tx, { invoiceId: invoice.id, postedBy: createdBy }) : 0;

        return {
          invoice,
          invoiceNum,
          gl,
          advanceAdjusted,
          net,
          freshStatus: freshJob.status,
          itemsCount: freshJob.items.length,
          isRevision: Boolean(existingInTx),
        };
      }, TX_OPTS);

    await this.logStatusChange(jobId, freshStatus, freshStatus, createdBy, {
      action: isRevision ? "custom_invoice_updated" : "custom_invoice_generated",
      invoiceNumber: invoiceNum,
      amount: net,
      itemsCount,
      revenueEntryId: gl?.revenueEntryId || null,
      reversedEntryIds: gl?.reversedEntryIds || [],
      advanceAdjusted,
    });

    return advanceAdjusted > 0 ? await prisma.invoice.findUnique({ where: { id: invoice.id } }) : invoice;
  }

  /**
   * Bring the GL for one settlement to `targetAmount` (vault Dr / AR Cr), posting only the delta.
   * Makes hisaab confirm + cash handover + "update received amount" idempotent: the same
   * money is never posted twice. Must run inside the caller's transaction.
   */
  /**
   * Which account a customer collection is credited to:
   *   job already invoiced (active invoice)  -> AR (settlement_collection_receivable)
   *   no invoice yet                          -> 21105 Customer Advances (adjusted when the invoice is raised)
   * ("Accounts Linking" #2: a payment before the invoice must never drive AR negative.)
   */
  static async collectionCreditAccount(tx: Prisma.TransactionClient, jobId: string) {
    const invoice = await tx.invoice.findFirst({
      where: { jobId, status: { not: "cancelled" } },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (invoice) {
      return {
        account: await AccountMappingService.resolveAccount({ transactionType: "settlement_collection_receivable", prismaClient: tx }),
        isAdvance: false,
      };
    }
    return {
      account: await AccountMappingService.resolveAccount({ transactionType: "customer_advance_liability", prismaClient: tx }),
      isAdvance: true,
    };
  }

  /**
   * Daily Hisaab surrender ("Accounts Linking" #5): whatever is still sitting in 11105 Cash with Technician
   * for this settlement (collection less expenses he paid from it) is moved to the vault:
   *   Dr 11101 Cash on Hand (settlement_cash_surrender) / Cr 11105 Cash with Technician.
   * Idempotent: it posts only the balance left for the settlement, so replays post nothing.
   */
  static async sweepTechnicianCashToVault(
    tx: Prisma.TransactionClient,
    params: {
      settlementId: string;
      postedBy: string;
      memo: string;
      technicianId?: string | null;
      /** DEC-1 (2026-12-02): when the Deposit Into posting setting is
       *  "selected_account", the handover's surrender posts to THIS account
       *  (the one staff selected) instead of the settlement_cash_surrender
       *  mapping (11101). Absent = mapped behaviour, unchanged. */
      vaultAccountOverrideId?: string | null;
    }
  ) {
    const techCash = await AccountMappingService.resolveAccount({ transactionType: "settlement_collection_vault", prismaClient: tx });
    const vault = params.vaultAccountOverrideId
      ? await tx.account.findUnique({ where: { id: params.vaultAccountOverrideId } })
      : await AccountMappingService.resolveAccountOptional({ transactionType: "settlement_cash_surrender", prismaClient: tx });
    if (!vault || vault.id === techCash.id) return { posted: false, amount: 0 };
    const agg = await tx.journalLine.aggregate({
      where: { accountId: techCash.id, journalEntry: { refId: params.settlementId, status: "posted" } },
      _sum: { debit: true, credit: true },
    });
    const balance = Math.round(((agg._sum.debit || 0) - (agg._sum.credit || 0)) * 100) / 100;
    if (Math.abs(balance) < 0.005) return { posted: false, amount: 0 };
    const amt = Math.abs(balance);
    const party = params.technicianId ? { partyType: "technician", partyId: params.technicianId } : {};
    await AccountsPostingService.post({
      memo: balance > 0 ? params.memo : `[Adjustment] ${params.memo} (vault returned PKR ${amt.toLocaleString()})`,
      refType: "settlement_surrender",
      refId: params.settlementId,
      postedBy: params.postedBy,
      lines:
        balance > 0
          ? [
              { accountId: vault.id, debit: amt, credit: 0 },
              { accountId: techCash.id, debit: 0, credit: amt, ...party },
            ]
          : [
              { accountId: techCash.id, debit: amt, credit: 0, ...party },
              { accountId: vault.id, debit: 0, credit: amt },
            ],
      tx,
    });
    return { posted: true, amount: balance };
  }

  static async syncSettlementCollectionGL(
    tx: Prisma.TransactionClient,
    params: {
      settlementId: string;
      targetAmount: number;
      vaultAccountId: string;
      receivableAccountId: string;
      memo: string;
      postedBy: string;
      refType?: string;
      /** Tag the AR line with the customer so the AR sub-ledger by party stays complete. */
      customerId?: string | null;
    }
  ) {
    const entries = await tx.journalEntry.findMany({
      where: {
        refId: params.settlementId,
        refType: { in: SETTLEMENT_GL_REF_TYPES },
        status: "posted",
      },
      include: { lines: true },
    });
    const alreadyPosted =
      Math.round(
        entries.reduce(
          (sum, je) =>
            sum +
            je.lines
              .filter((l) => l.accountId === params.vaultAccountId)
              .reduce((a, l) => a + (l.debit - l.credit), 0),
          0
        ) * 100
      ) / 100;
    const target = Math.round((Number(params.targetAmount) || 0) * 100) / 100;
    const delta = Math.round((target - alreadyPosted) * 100) / 100;
    if (Math.abs(delta) < 0.005) return { posted: false, alreadyPosted, delta: 0, journalEntryId: null as string | null };

    const amt = Math.abs(delta);
    const party = params.customerId ? { partyType: "customer", partyId: params.customerId } : {};
    const je = await AccountsPostingService.post({
      memo: delta > 0 ? params.memo : `[Adjustment] ${params.memo} (reduced by PKR ${amt.toLocaleString()})`,
      refType: entries.length === 0 ? params.refType || "settlement_collection" : "settlement_adjustment",
      refId: params.settlementId,
      postedBy: params.postedBy,
      lines:
        delta > 0
          ? [
              { accountId: params.vaultAccountId, debit: amt, credit: 0 },
              { accountId: params.receivableAccountId, debit: 0, credit: amt, ...party },
            ]
          : [
              { accountId: params.receivableAccountId, debit: amt, credit: 0, ...party },
              { accountId: params.vaultAccountId, debit: 0, credit: amt },
            ],
      tx,
    });
    return { posted: true, alreadyPosted, delta, journalEntryId: je.id as string | null };
  }

  /**
   * Record cash handover from field technician to the office accountant.
   * - Confirms (consumes) a field-reported settlement instead of creating a second one.
   * - GL is synced to the received amount via syncSettlementCollectionGL (delta only), so a
   *   settlement already posted by hisaab is not double-posted.
   */
  static async recordTechnicianCashHandover(
    jobId: string,
    settlementId: string | null,
    amountReceived: number,
    actor: string,
    options?: {
      depositAccount?: string;
      notes?: string;
      technicianId?: string;
      amountExpected?: number;
    }
  ) {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      include: {
        items: true,
        hisaabSettlements: true,
        customer: { select: JOB_CUSTOMER_SELECT },
        assignments: {
          where: { status: { not: "Removed" } },
          select: { technicianId: true },
        },
      },
    });
    if (!job) throw new Error("Job not found");

    const amount = Math.round(Number(amountReceived) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Amount received must be greater than zero.");
    }
    if (amount > MAX_JOB_PAYMENT) {
      throw new Error(
        `Amount received exceeds the maximum of PKR ${MAX_JOB_PAYMENT.toLocaleString()}. Check the amount and retry.`
      );
    }
    if (!isJobCompleted(job)) {
      throw new Error(
        `Job ${job.jobNumber} is not completed. Technician cash payments cannot be collected before the work order is completed.`
      );
    }
    // FOC and office-collected jobs: the technician holds no customer
    // cash (deep audit 2026-12-16, jobs J-04 — FOC was not refused).
    if (job.isFoc) {
      throw new Error(
        `Job ${job.jobNumber} is FOC: the technician collects nothing. Record the referring company's payment with 'Record FOC payment' instead.`
      );
    }
    if (job.paymentCollectionMode === "office") {
      throw new Error(
        `Job ${job.jobNumber} is office-collected: the technician holds no cash for it. Record the customer receipt via Accounts (office receipt) instead.`
      );
    }
    // Client rule 2026-12-24 (module 10): unreturned inventory blocks
    // hisaab — including this cash-handover door — until the stock is
    // returned or the misplaced payment is collected.
    await this.assertJobStockReturnedForClearance(job);
    // Cap at the amount actually due, computed server-side (J-04): a
    // handover of PKR 6,000 on a PKR 1,000 job posted to GL when notes
    // explained the excess — notes no longer waive the cap. The invoice
    // amount wins once finalized; otherwise lines - discount + tax,
    // the same formula completeJob/hisaab use. Genuine extra money
    // (tip, advance for another job) is recorded through Accounts.
    const invoice = await prisma.invoice.findFirst({
      where: { jobId, status: { not: "cancelled" } },
      orderBy: { createdAt: "desc" },
      select: { amount: true, invoiceNumber: true },
    });
    const totals = JobsService.computeJobTotals(job);
    const amountDue = invoice
      ? Math.round(invoice.amount * 100) / 100
      : (await TaxSettingsService.forJob(job, totals.gross, totals.discount)).total;
    if (amount > amountDue + 0.005) {
      throw new Error(
        `Amount handed over (PKR ${amount.toLocaleString()}) exceeds the amount due on Job ${job.jobNumber} (PKR ${amountDue.toLocaleString()}${invoice ? `, invoice ${invoice.invoiceNumber}` : ""}). Record any excess separately through Accounts.`
      );
    }
    if (
      options?.technicianId &&
      options.technicianId !== job.assignedTechnicianId &&
      !job.assignments.some((a) => a.technicianId === options.technicianId)
    ) {
      throw new Error("The named technician is not assigned to this job.");
    }

    const depositAccount = options?.depositAccount || "Cash on Hand (Office Safe)";
    const notes = options?.notes || `Cash collection handed over to Accounts (${actor}) from technician`;

    // DEC-1 (2026-12-02): Settings → Posting & Payments can switch the
    // handover's surrender posting from the mapped Cash on Hand (11101) to
    // the account staff actually selected in Deposit Into. The selection is
    // the stored "<code> - <name>" label; its code must resolve to a real
    // cash/bank posting account. An unresolvable selection is a coded
    // block BEFORE anything posts — never a silent fallback to 11101.
    let surrenderAccountOverrideId: string | null = null;
    if ((await getDepositIntoPostingMode()) === "selected_account") {
      const selectedCode = String(depositAccount).split(" - ")[0]?.trim();
      try {
        if (!selectedCode) throw new Error("no code in selection");
        const selected = await AccountsPostingService.getCashBankAccountByCode(selectedCode);
        surrenderAccountOverrideId = selected.id;
      } catch {
        const err: any = new Error(
          `The Deposit Into selection "${depositAccount}" cannot be posted to: it does not match an active cash/bank account in the chart of accounts. Choose a configured cash or bank account, or switch the Deposit Into posting setting back to "Always post to Cash in Hand".`
        );
        err.code = "DEPOSIT_ACCOUNT_UNMAPPED";
        throw err;
      }
    }

    // Field collection is booked to 11105 Cash with Technician, then surrendered to the vault below.
    const cashAccount = await AccountMappingService.resolveAccount({ transactionType: "settlement_collection_vault" });

    const settlement = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `job_billing:${jobId}`);
      const freshBilling = await tx.job.findUnique({
        where: { id: jobId },
        select: { isFoc: true, paymentCollectionMode: true },
      });
      if (freshBilling?.isFoc || freshBilling?.paymentCollectionMode === "office") {
        throw new Error(
          `Job ${job.jobNumber} is ${freshBilling.isFoc ? "FOC" : "office-collected"}: technician cash handover does not apply.`
        );
      }
      let target =
        settlementId
          ? await tx.hisaabSettlement.findUnique({ where: { id: settlementId } })
          : null;
      if (target && target.jobId !== jobId) throw new Error("Settlement does not belong to this job");

      // No explicit settlement: consume the technician's field report if there is one
      if (!target) {
        const fieldReports = (
          await tx.hisaabSettlement.findMany({ where: { jobId }, orderBy: { settledAt: "desc" } })
        ).filter(isFieldReportedSettlement);
        target = fieldReports[0] || null;
      }

      // Still none: fall back to the job's latest live settlement (e.g. one
      // the hisaab POST already created and posted). Creating a fresh row
      // here instead made syncSettlementCollectionGL post the FULL
      // collection GL a second time under the new settlement's id — the
      // same double-post class as the hisaab replay. Targeting the existing
      // row keeps the GL sync delta-only.
      if (!target) {
        target = await tx.hisaabSettlement.findFirst({
          where: { jobId, status: { not: "superseded" } },
          orderBy: { settledAt: "desc" },
        });
      }

      // Excess over the technician's reported collection needs
      // explanatory notes (checked BEFORE any GL posts; the amount-due
      // cap above applies regardless of notes).
      if (target && amount > target.amountCollected + 0.005) {
        if (!options?.notes || options.notes.trim().length < 5) {
          throw new Error(
            `Amount handed over (PKR ${amount.toLocaleString()}) exceeds the technician's reported collection (PKR ${target.amountCollected.toLocaleString()}). Please provide detailed receipt notes explaining this excess.`
          );
        }
      }

      // Never lower a recorded handover (pass4 D-12): amount is the
      // TOTAL received; a smaller replay/fat-finger silently un-received
      // cash and reversed GL. Corrections go through Accounts reversal.
      if (target && (target.amountReceivedByAccountant || 0) > amount + 0.005) {
        throw new Error(
          `PKR ${(target.amountReceivedByAccountant || 0).toLocaleString()} has already been recorded as handed over for Job ${job.jobNumber}; a handover of PKR ${amount.toLocaleString()} would lower it. Handovers only top up — correct an earlier entry through Accounts.`
        );
      }
      let saved;
      if (target) {
        const wasFieldReported = isFieldReportedSettlement(target);
        saved = await tx.hisaabSettlement.update({
          where: { id: target.id },
          data: {
            amountReceivedByAccountant: amount,
            accountantReceivedBy: actor,
            accountantReceivedAt: new Date(),
            accountantNotes: wasFieldReported
              ? `${notes} [Confirms field report of PKR ${target.amountCollected.toLocaleString()}]`
              : notes,
            accountantDepositAccount: depositAccount,
            status: "posted",
          },
        });
      } else {
        // Expected is server-computed (J-04): the client-supplied
        // amountExpected was trusted when no settlement existed.
        const expected = amountDue;
        const techId = options?.technicianId || job.assignedTechnicianId || "technician";
        saved = await tx.hisaabSettlement.create({
          data: {
            jobId,
            technicianId: techId,
            amountExpected: expected,
            amountCollected: amount,
            isFull: amount >= expected,
            balanceDue: Math.max(0, expected - amount),
            settledBy: `Direct Office Handover (${actor})`,
            amountReceivedByAccountant: amount,
            accountantReceivedBy: actor,
            accountantReceivedAt: new Date(),
            accountantNotes: notes,
            accountantDepositAccount: depositAccount,
            status: "posted",
          },
        });
      }

      const creditSide = await JobsService.collectionCreditAccount(tx, jobId);
      const gl = await JobsService.syncSettlementCollectionGL(tx, {
        settlementId: saved.id,
        targetAmount: amount,
        vaultAccountId: cashAccount.id,
        receivableAccountId: creditSide.account.id,
        memo: `Technician field collection of PKR ${amount.toLocaleString()} for Job ${job.jobNumber}${creditSide.isAdvance ? " (no invoice yet: customer advance)" : ""}`,
        postedBy: actor,
        refType: "settlement_handover",
        customerId: job.isFoc ? null : job.customerId,
      });
      // Cash handed to the office: Dr Vault / Cr Cash with Technician.
      await JobsService.sweepTechnicianCashToVault(tx, {
        settlementId: saved.id,
        postedBy: actor,
        technicianId: saved.technicianId,
        memo: `Technician cash surrendered to ${depositAccount} (received by ${actor}) for Job ${job.jobNumber}`,
        vaultAccountOverrideId: surrenderAccountOverrideId,
      });

      if (saved.technicianId && gl.delta !== 0) {
        await tx.technicianLedgerEntry.create({
          data: {
            technicianId: saved.technicianId,
            type: "hisaab_received",
            amount: gl.delta,
            refJobId: jobId,
            notes: `Cash collection handed over to Accounts (${actor}) for Job ${job.jobNumber}. Deposit: ${depositAccount}. ${notes}`,
          },
        });
      }

      if (job.customerId && gl.delta !== 0 && !job.isFoc) {
        await SubLedgerService.recordCustomerEntry({
          customerId: job.customerId,
          entryType: creditSide.isAdvance ? "advance" : "payment",
          documentNumber: `REC-${job.jobNumber}`,
          debit: gl.delta < 0 ? Math.abs(gl.delta) : 0,
          credit: gl.delta > 0 ? gl.delta : 0,
          notes: `Customer collection handed over by technician for Job ${job.jobNumber} (${depositAccount})`,
          journalEntryId: gl.journalEntryId || undefined,
          tx,
        });
      }

      await tx.jobStatusHistory.create({
        data: {
          jobId,
          fromStatus: job.status,
          toStatus: job.status,
          changedBy: actor,
          metaJson: JSON.stringify({
            action: "technician_cash_handover_recorded",
            amountReceived: amount,
            settlementId: saved.id,
            depositAccount,
            notes,
            glDelta: gl.delta,
          }),
        },
      });

      return saved;
    }, TX_OPTS);

    // The transaction above writes JobStatusHistory directly; log through
    // logStatusChange as well so the handover reaches the Audit Trail.
    await this.logStatusChange(jobId, job.status, job.status, actor, {
      action: "recordTechnicianCashHandover",
      amountReceived: amount,
      settlementId: settlement?.id ?? settlementId,
      depositAccount,
    });

    return settlement;
  }

  /**
   * Office / accountant receipt for an office-collected job (paymentCollectionMode "office").
   * Dr Cash/Bank (chosen level-4 asset or customer_payment_receiving) / Cr AR (customer_payment_receivable),
   * customer sub-ledger payment, invoice status -> partially_paid / paid. Technician ledger untouched.
   * Requires the job to be finalized (the invoice + AR exist); outstanding = invoice - receipts.
   */
  static async recordOfficeJobReceipt(
    jobId: string,
    amountReceived: number,
    actorName: string,
    opts?: {
      receivingAccountCode?: string | null;
      paymentMethod?: string;
      /** cash -> 11101, bank -> 11103, wallet -> 11104 (an explicit receivingAccountCode wins). */
      receiptMode?: ReceiptMode | null;
      notes?: string | null;
      whtAmount?: number | null;
    }
  ) {
    const amount = Math.round((Number(amountReceived) || 0) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Receipt amount must be greater than zero.");
    // WHT the customer deducted (Settings > Taxes): settles the invoice too, booked as WHT receivable.
    const whtDeducted = Math.round((Number(opts?.whtAmount) || 0) * 100) / 100;
    if (whtDeducted < 0) throw new Error("WHT deducted cannot be negative.");
    if (whtDeducted > 0 && !(await TaxSettingsService.load()).policy.wht.allowOnCustomerReceipts) {
      throw new Error("Recording customer-deducted WHT is switched off in Settings > Taxes.");
    }
    const settled = Math.round((amount + whtDeducted) * 100) / 100;
    const job = await prisma.job.findUnique({ where: { id: jobId }, include: { customer: true } });
    if (!job) throw new Error("Job not found");
    if (job.isFoc) throw new Error("This is an FOC job — record the referring company's payment with 'Record FOC payment'.");
    // Job Card SOP (2026-12-01): no collection before completion — this also
    // closes the no-invoice "customer advance" branch below for incomplete jobs.
    if (!isJobCompleted(job)) {
      throw new Error(`Job ${job.jobNumber} must be completed before a payment can be collected for it.`);
    }
    const invoice = await prisma.invoice.findFirst({
      where: { jobId, status: { not: "cancelled" } },
      orderBy: { createdAt: "desc" },
    });
    const paymentMethod = (opts?.paymentMethod || "bank_transfer").toString();
    if (!invoice) {
      // Paid before the invoice exists: Dr Cash/Bank/Wallet / Cr 21105 Customer Advances.
      // It is adjusted (Dr Advances / Cr AR) automatically when the job is invoiced.
      if (whtDeducted > 0) throw new Error("WHT can only be recorded against an invoice. Record the advance without WHT.");
      const advanceResult = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `job_billing:${jobId}`);
        const freshJob = await tx.job.findUnique({ where: { id: jobId }, select: { isFoc: true } });
        if (freshJob?.isFoc) throw new Error("This is an FOC job — record the referring company's payment with 'Record FOC payment'.");
        const cashAcc = await CustomerReceiptService.receivingAccount(tx, {
          receivingAccountCode: opts?.receivingAccountCode,
          mode: opts?.receiptMode,
          paymentMethod,
        });
        const journal = await CustomerReceiptService.recordAdvance(tx, {
          customerId: job.customerId,
          amount,
          receivingAccount: cashAcc,
          memo: opts?.notes || `Advance from ${job.customer?.name || "customer"} for Job ${job.jobNumber} via ${paymentMethod.toUpperCase()} (no invoice yet)`,
          postedBy: actorName,
          refId: job.id,
          documentNumber: `ADV-${job.jobNumber}`,
        });
        await tx.jobStatusHistory.create({
          data: {
            jobId,
            fromStatus: job.status,
            toStatus: job.status,
            changedBy: actorName,
            metaJson: JSON.stringify({ action: "customer_advance_recorded", amount, paymentMethod, journalEntryId: journal.id }),
          },
        });
        return {
          journal,
          invoiceNumber: null as string | null,
          invoiceAmount: 0,
          paidToDate: 0,
          outstanding: 0,
          status: "advance" as string,
          advance: amount,
        };
      }, TX_OPTS);

      // The transaction above writes JobStatusHistory directly; log through
      // logStatusChange as well so the advance reaches the Audit Trail.
      await this.logStatusChange(jobId, job.status, job.status, actorName, {
        action: "recordOfficeJobReceipt",
        amount,
        paymentMethod,
        advance: true,
      });

      return advanceResult;
    }
    if (invoice.status === "paid") throw new Error(`Invoice ${invoice.invoiceNumber} is already fully paid.`);

    const receiptResult = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `job_billing:${jobId}`);
      const freshJob = await tx.job.findUnique({ where: { id: jobId }, select: { isFoc: true } });
      if (freshJob?.isFoc) throw new Error("This is an FOC job — record the referring company's payment with 'Record FOC payment'.");
      // Serialize receipts per invoice: alreadyPaid is derived from posted
      // journals, and two concurrent receipts could both read the same
      // prior set under READ COMMITTED and both pass the outstanding check.
      await tx.$executeRawUnsafe(
        "SELECT pg_advisory_xact_lock(hashtext($1))",
        `invoice_receipt:${invoice.id}`
      );
      const arAcc = await AccountMappingService.resolveAccount({
        transactionType: "customer_payment_receivable",
        prismaClient: tx,
      });
      const prior = await tx.journalEntry.findMany({
        where: { refType: "customer_payment", refId: invoice.id, status: "posted" },
        include: { lines: true },
      });
      // Paid-to-date = net movement on the AR account's own lines
      // (credit − debit), not "the first credit line of each journal" —
      // that heuristic breaks whenever a journal's line order or shape
      // differs (WHT splits, adjustments, reversals).
      const alreadyPaid = Math.round(
        prior.reduce(
          (sum, je) =>
            sum +
            je.lines
              .filter((l) => l.accountId === arAcc.id)
              .reduce((s, l) => s + (l.credit - l.debit), 0),
          0
        ) * 100
      ) / 100;
      const outstanding = Math.round((invoice.amount - alreadyPaid) * 100) / 100;
      if (settled > outstanding + 0.01) {
        throw new Error(
          `Receipt (PKR ${settled}) exceeds the outstanding balance (PKR ${outstanding}) of invoice ${invoice.invoiceNumber}.`
        );
      }

      const cashAcc = await CustomerReceiptService.receivingAccount(tx, {
        receivingAccountCode: opts?.receivingAccountCode,
        mode: opts?.receiptMode,
        paymentMethod,
      });
      if (!cashAcc || !cashAcc.isActive || cashAcc.type !== "asset" || cashAcc.level < 4) {
        throw new Error("Receiving account must be an active level-4 asset (cash/bank) account.");
      }
      const memo =
        opts?.notes ||
        `Office receipt for Job ${job.jobNumber} / ${invoice.invoiceNumber} via ${paymentMethod.toUpperCase()} (${job.customer?.name || "Customer"})`;
      const journal = await AccountsPostingService.post({
        memo,
        refType: "customer_payment",
        refId: invoice.id,
        postedBy: actorName,
        lines: [
          { accountId: cashAcc.id, debit: amount, credit: 0 },
          ...(whtDeducted > 0
            ? [{ accountId: (await AccountMappingService.resolveAccount({ transactionType: "wht_receivable", prismaClient: tx })).id, debit: whtDeducted, credit: 0 }]
            : []),
          { accountId: arAcc.id, debit: 0, credit: settled, partyType: "customer", partyId: job.customerId },
        ],
        tx,
      });

      const totalNowPaid = Math.round((alreadyPaid + settled) * 100) / 100;
      const fullyPaid = totalNowPaid >= invoice.amount - 0.01;
      await tx.invoice.update({
        where: { id: invoice.id },
        data: { status: fullyPaid ? "paid" : "partially_paid" },
      });

      if (job.customerId) {
        await SubLedgerService.recordCustomerEntry({
          customerId: job.customerId,
          entryType: "payment",
          documentNumber: invoice.invoiceNumber,
          journalEntryId: journal.id,
          debit: 0,
          credit: settled,
          notes: `Office receipt (${paymentMethod}) for Job ${job.jobNumber}${whtDeducted > 0 ? ` incl. WHT PKR ${whtDeducted} deducted by customer` : ""}`,
          tx,
        });
      }

      await tx.jobStatusHistory.create({
        data: {
          jobId,
          fromStatus: job.status,
          toStatus: job.status,
          changedBy: actorName,
          metaJson: JSON.stringify({
            action: "office_receipt_recorded",
            amount,
            paymentMethod,
            invoiceNumber: invoice.invoiceNumber,
            journalEntryId: journal.id,
            outstandingAfter: Math.max(0, Math.round((invoice.amount - totalNowPaid) * 100) / 100),
          }),
        },
      });

      return {
        journal,
        invoiceNumber: invoice.invoiceNumber,
        invoiceAmount: invoice.amount,
        paidToDate: totalNowPaid,
        outstanding: Math.max(0, Math.round((invoice.amount - totalNowPaid) * 100) / 100),
        status: fullyPaid ? "paid" : "partially_paid",
      };
    }, TX_OPTS);

    // The transaction above writes JobStatusHistory directly; log through
    // logStatusChange as well so the receipt reaches the Audit Trail.
    await this.logStatusChange(jobId, job.status, job.status, actorName, {
      action: "recordOfficeJobReceipt",
      amount,
      paymentMethod,
      invoiceNumber: receiptResult.invoiceNumber,
      status: receiptResult.status,
    });

    return receiptResult;
  }

  /** Invoice outstanding for a job (invoice amount minus posted customer receipts). */
  static async getJobReceivableStatus(jobId: string) {
    const invoice = await prisma.invoice.findFirst({ where: { jobId }, orderBy: { createdAt: "desc" } });
    if (!invoice) return null;
    const arAcc = await AccountMappingService.resolveAccount({
      transactionType: "customer_payment_receivable",
    });
    const prior = await prisma.journalEntry.findMany({
      where: { refType: "customer_payment", refId: invoice.id, status: "posted" },
      include: { lines: true },
    });
    // Same AR-scoped measure as recordOfficeJobReceipt: net credit on the
    // AR account's lines, not the first credit line of each journal.
    const paid = prior.reduce(
      (sum, je) =>
        sum +
        je.lines
          .filter((l) => l.accountId === arAcc.id)
          .reduce((s, l) => s + (l.credit - l.debit), 0),
      0
    );
    return {
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      invoiceAmount: invoice.amount,
      paid: Math.round(paid * 100) / 100,
      outstanding: Math.max(0, Math.round((invoice.amount - paid) * 100) / 100),
      status: invoice.status,
    };
  }
}

