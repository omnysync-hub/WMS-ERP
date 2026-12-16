/**
 * Shared job-status rules (safe for both server services and client components — no prisma).
 */

/** Pre-start statuses. */
export const JOB_PRE_START_STATUSES = ["Created", "Assigned"] as const;

/**
 * Reassignable statuses: changing technician must go through `reassign`
 * (creates a successor job with the new technician and marks the old one TechnicianReassigned).
 */
export const JOB_REASSIGNABLE_STATUSES = [
  "Created",
  "Assigned",
  "Accepted",
  "InProgress",
  "Paused",
] as const;

/**
 * Terminal / locked statuses: no new service or item lines, no technician changes.
 * (Accounting corrections after auditor send-back happen in CompletedPendingVerification.)
 */
export const JOB_TERMINAL_STATUSES = [
  "Finalized",
  "Verified",
  "Cancelled",
  "Canceled",
  "TechnicianReassigned",
  "Closed",
] as const;

/** Post-completion statuses where the field crew is done (no technician change either). */
export const JOB_POST_COMPLETION_STATUSES = [
  "AwaitingFeedback",
  "CompletedPendingVerification",
] as const;

/**
 * Completed statuses: the field crew has finished work (or audit/closeout).
 */
export const JOB_COMPLETED_STATUSES = [
  "Completed",
  "AwaitingFeedback",
  "CompletedPendingVerification",
  "Finalized",
  "Verified",
  "Closed",
] as const;

export function isCompletedJobStatus(status?: string | null): boolean {
  return (JOB_COMPLETED_STATUSES as readonly string[]).includes(String(status || ""));
}

/** Dead statuses: the job will never complete, whatever timestamps it carries. */
export const JOB_DEAD_STATUSES = ["Cancelled", "Canceled", "TechnicianReassigned"] as const;

export function isDeadJobStatus(status?: string | null): boolean {
  return (JOB_DEAD_STATUSES as readonly string[]).includes(String(status || ""));
}

export function isJobCompleted(
  job?: { status?: string | null; finalizedAt?: unknown; verifiedAt?: unknown; completedAt?: unknown } | null
): boolean {
  if (!job) return false;
  // Deep audit 2026-12-16 (expenses H2): a Cancelled/reassigned job that
  // carries finalizedAt/verifiedAt (cancelled after finalize, legacy rows)
  // was treated as completed, so its expense claims cleared, hisaab
  // settled and commission accrued on a dead job. The terminal status
  // wins over every timestamp.
  if (isDeadJobStatus(job.status)) return false;
  if (Boolean(job.finalizedAt) || Boolean(job.verifiedAt) || Boolean((job as any).completedAt)) return true;
  return isCompletedJobStatus(job.status);
}

export function isReassignableStatus(status?: string | null): boolean {
  return (JOB_REASSIGNABLE_STATUSES as readonly string[]).includes(String(status || ""));
}

export function isPreStartStatus(status?: string | null): boolean {
  return !status || (JOB_PRE_START_STATUSES as readonly string[]).includes(String(status));
}

export function isTerminalJobStatus(status?: string | null): boolean {
  return (JOB_TERMINAL_STATUSES as readonly string[]).includes(String(status || ""));
}

/** Technician can be assigned / changed (directly pre-start, or via reassign mid-job). */
export function canChangeTechnician(job: { status?: string | null; finalizedAt?: unknown }): boolean {
  if (job.finalizedAt) return false;
  return isPreStartStatus(job.status) || isReassignableStatus(job.status);
}

/** Service / item lines can be added (not finalized, not terminal). */
export function canAddServiceOrItem(job: { status?: string | null; finalizedAt?: unknown }): boolean {
  if (job.finalizedAt) return false;
  return !isTerminalJobStatus(job.status);
}

/**
 * Expense-clearance eligibility (client rule 2026-12-12, reversing the
 * 2026-12-08 "incomplete-job claims are payable" instruction): only jobs
 * whose field work is done — Closed or partially complete in the
 * client's words, i.e. every post-completion stage — come up for
 * expense clearance. Jobs still in Created / Assigned / Accepted /
 * InProgress / Paused (or cancelled / reassigned) do not: their claims
 * wait until the job completes. Daily unallocated claims (jobId NULL —
 * auto food/petrol) have no job to complete and stay clearable.
 */
export const JOB_CLEARANCE_ELIGIBLE_STATUSES = JOB_COMPLETED_STATUSES;

export function isJobClearanceEligible(
  job?: { status?: string | null; finalizedAt?: unknown; verifiedAt?: unknown; completedAt?: unknown } | null
): boolean {
  if (!job) return false;
  return isJobCompleted(job);
}

/** Human stage label for clearance screens (never "Job incomplete"). */
export function jobStageLabel(status?: string | null): string {
  switch (String(status || "")) {
    case "Created": return "Created";
    case "Assigned": return "Assigned";
    case "Accepted": return "Accepted";
    case "InProgress": return "In progress";
    case "Paused": return "Paused";
    case "Completed": return "Completed";
    case "AwaitingFeedback": return "Completed — awaiting feedback";
    case "CompletedPendingVerification": return "Completed — pending verification";
    case "Verified": return "Verified";
    case "Finalized": return "Finalized";
    case "Closed": return "Closed";
    case "Cancelled":
    case "Canceled": return "Cancelled";
    case "TechnicianReassigned": return "Reassigned";
    default: return status ? String(status) : "—";
  }
}

export type ClaimClearanceBlockCode = "JOB_NOT_COMPLETED_FOR_CLEARANCE" | "STOCK_NOT_RETURNED";

/**
 * Pure clearance-eligibility decision for one claim, shared by the API
 * payloads, the clearance screens and the logic tests. Server
 * enforcement lives in JobsService (clearExpense / clearJobExpenses)
 * and POST /api/hisaab; this mirrors it for display. Order matters:
 * the stage rule is reported before the stock rule, because a job that
 * has not completed cannot clear either way and its stage is the
 * actionable reason. Unallocated claims (jobId null) are never blocked
 * by either rule.
 */
export function claimClearanceBlock(claim: {
  jobId?: string | null;
  jobStatus?: string | null;
  jobFinalizedAt?: unknown;
  jobVerifiedAt?: unknown;
  stockBlocked?: boolean;
}): { code: ClaimClearanceBlockCode; reason: string } | null {
  if (!claim.jobId) return null;
  if (
    !isJobClearanceEligible({
      status: claim.jobStatus,
      finalizedAt: claim.jobFinalizedAt,
      verifiedAt: claim.jobVerifiedAt,
    })
  ) {
    return {
      code: "JOB_NOT_COMPLETED_FOR_CLEARANCE",
      reason: `Job is ${jobStageLabel(claim.jobStatus)} — expense clearance opens when the job is completed/closed.`,
    };
  }
  if (claim.stockBlocked) {
    return {
      code: "STOCK_NOT_RETURNED",
      reason: "Leftover stock not returned — clearance locked until the stock is returned to the warehouse.",
    };
  }
  return null;
}
