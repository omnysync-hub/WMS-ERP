import { prisma } from "@/lib/prisma";
import { AuditService } from "./AuditService";

/** Business rejection with HTTP status (pass5-02 P5-7: feedback on an
 *  InProgress job surfaced as 500). Route maps .status directly. */
export class FeedbackError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const bad = (m: string) => new FeedbackError(400, m);

export interface FeedbackCallParams {
  jobId: string;
  calledBy: string;
  outcome: "approved" | "disapproved" | "no_answer" | "rescheduled";
  remarks: string;
  /** Notes from calling the assigned technician (required). */
  technicianRemarks: string;
  followUpDate?: Date | null;
  /** Customer's 1–5 star rating for the job, when the customer gives one
   * (FIX-ALL #9). Technician ratings are the real average of these. */
  rating?: number | null;
}

export class FeedbackService {
  /**
   * Queue of jobs needing call-center feedback AFTER technician complete,
   * BEFORE accountant finalize / auditor verification.
   * Includes AwaitingFeedback plus legacy CompletedPendingVerification with no call yet.
   */
  static async getFeedbackQueue() {
    const jobs = await prisma.job.findMany({
      where: {
        OR: [
          { status: "AwaitingFeedback" },
          {
            // Pass5-02 P5-2: no feedbackCalls:none filter here — a
            // no_answer/rescheduled call made the job vanish from the
            // queue while the finalize gate stayed shut. The post-filter
            // below keeps non-decisive latest outcomes and drops only
            // approved/disapproved.
            status: "CompletedPendingVerification",
            finalizedAt: null,
          },
          {
            status: "Verified",
          },
          {
            // finalizeJob does not require feedback, so a job can reach
            // Finalized with no call ever recorded. recordFeedback accepts
            // Finalized jobs — without this branch they would vanish from
            // the queue forever once finalized.
            status: "Finalized",
          },
        ],
      },
      // Select whitelist: the bare include pulled every Job scalar (incl.
      // the base64 completionPhotos — this queue measured 2.7 MB / 4.1 s in
      // production) and the full assigned Employee record (incl.
      // faceEmbedding). The queue screen reads neither; it uses the
      // technician's name and the job's display fields, all kept here.
      select: {
        id: true,
        jobNumber: true,
        customerId: true,
        careOfPartyId: true,
        manualJobNumber: true,
        jobType: true,
        remarks: true,
        status: true,
        assignedTechnicianId: true,
        parentJobId: true,
        reassignedFromJobId: true,
        isFoc: true,
        focReason: true,
        focApprovedBy: true,
        focApprovedAt: true,
        focAmountReceived: true,
        focPaymentReceivedAt: true,
        focPaymentRef: true,
        paymentCollectionMode: true,
        discountAmount: true,
        discountReason: true,
        qualityFlag: true,
        verifiedChecklist: true,
        createdAt: true,
        finalizedAt: true,
        verifiedAt: true,
        customer: true,
        assignedTechnician: {
          select: { id: true, name: true, phone: true },
        },
        feedbackCalls: {
          orderBy: { calledAt: "desc" },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return jobs.filter((job) => {
      if (job.feedbackCalls.length === 0) return true;
      const latest = job.feedbackCalls[0];
      // Anything not decisive still needs a call — including legacy
      // invalid outcomes that used to vanish from the queue (pass4 D-7).
      return latest.outcome !== "approved" && latest.outcome !== "disapproved";
    });
  }

  /**
   * Record quality feedback: staff calls customer and technician, writes remarks.
   * On approved/disapproved, advances job to CompletedPendingVerification (accountant queue)
   * or updates qualityFlag on verified jobs.
   */
  static async recordFeedback(params: FeedbackCallParams) {
    const { jobId, calledBy, outcome, remarks, technicianRemarks, followUpDate, rating } = params;

    // Outcome enum (pass4 D-7): "banana" was stored, the job vanished
    // from the queue and the finalize gate stayed unsatisfied forever.
    const OUTCOMES = ["approved", "disapproved", "no_answer", "rescheduled"];
    if (!OUTCOMES.includes(outcome as string)) {
      throw bad(`Feedback outcome must be one of: ${OUTCOMES.join(", ")}.`);
    }
    if (typeof remarks !== "string" || remarks.length > 2000) {
      throw bad("Customer call remarks must be text of at most 2,000 characters.");
    }
    if (typeof technicianRemarks !== "string" || technicianRemarks.length > 2000) {
      throw bad("Technician call remarks must be text of at most 2,000 characters.");
    }
    let cleanFollowUp: Date | null = null;
    if (followUpDate) {
      cleanFollowUp = new Date(followUpDate as any);
      if (Number.isNaN(cleanFollowUp.getTime())) throw bad("Follow-up date is not a valid date.");
      if (cleanFollowUp.getTime() > Date.now() + 366 * 24 * 3600 * 1000) {
        throw bad("Follow-up date cannot be more than a year ahead.");
      }
    }

    // A rating only makes sense when the customer was actually reached,
    // and it must be a whole number of stars from 1 to 5.
    let cleanRating: number | null = null;
    if (rating !== undefined && rating !== null && rating !== ("" as any)) {
      const r = Number(rating);
      if (!Number.isInteger(r) || r < 1 || r > 5) {
        throw bad("Customer rating must be a whole number of stars from 1 to 5.");
      }
      if (outcome === "no_answer" || outcome === "rescheduled") {
        throw bad("A customer rating can only be recorded when the customer was reached (approved / disapproved).");
      }
      cleanRating = r;
    }

    const job = await prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new FeedbackError(404, "Job not found");

    if (
      job.status !== "AwaitingFeedback" &&
      job.status !== "CompletedPendingVerification" &&
      job.status !== "Finalized" &&
      job.status !== "Verified"
    ) {
      throw bad(
        `Feedback is recorded after job complete (AwaitingFeedback, CompletedPendingVerification, Finalized, or Verified). Current status: ${job.status}.`
      );
    }

    if (!remarks || String(remarks).trim().length === 0) {
      throw bad("Customer call remarks are required.");
    }
    if (!technicianRemarks || String(technicianRemarks).trim().length === 0) {
      throw bad("Technician call remarks are required (call the assigned technician and note their account).");
    }

    if ((outcome === "no_answer" || outcome === "rescheduled") && !cleanFollowUp) {
      throw bad("A follow-up date is required when call outcome is 'no_answer' or 'rescheduled'.");
    }

    const combinedRemarks = [
      remarks.trim(),
      `[Technician call] ${String(technicianRemarks).trim()}`,
    ]
      .filter(Boolean)
      .join(" | ");

    const call = await prisma.$transaction(async (tx) => {
      // Serialize per job so duplicate decisive calls cannot race in
      // (pass5-02 P5-12: second "approved" recorded 201).
      await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", `feedback:${jobId}`);
      if (outcome === "approved" || outcome === "disapproved") {
        const latest = await tx.feedbackCall.findFirst({
          where: { jobId },
          orderBy: { calledAt: "desc" },
          select: { outcome: true },
        });
        if (latest?.outcome === outcome) {
          throw bad(
            `Feedback "${outcome}" is already recorded for Job ${job.jobNumber}. Record the opposite outcome only if the customer changed their answer.`
          );
        }
      }
      const created = await tx.feedbackCall.create({
        data: {
          jobId,
          calledBy,
          outcome,
          remarks: combinedRemarks,
          rating: cleanRating,
          followUpDate: cleanFollowUp,
        },
      });
      if (outcome === "approved" || outcome === "disapproved") {
        // Disapproval after Finalized/Verified reopens the job to the
        // auditor queue (pass4 D-7 related): previously it stayed
        // Verified + Disputed with no reopen path. Revenue/invoice stay
        // booked; re-finalize + re-verify, or auditor send-back, decide.
        const nextStatus =
          outcome === "disapproved" && (job.status === "Verified" || job.status === "Finalized")
            ? "CompletedPendingVerification"
            : job.status === "Verified" || job.status === "Finalized"
              ? job.status
              : "CompletedPendingVerification";
        const claimed = await tx.job.updateMany({
          where: { id: jobId, status: job.status },
          data: {
            status: nextStatus,
            qualityFlag: outcome === "approved" ? "clean" : "disputed",
            ...(nextStatus !== job.status && job.status === "Verified"
              ? { verifiedAt: null, verifiedChecklist: null }
              : {}),
          },
        });
        if (claimed.count === 0) {
          throw bad("Job changed while feedback was being recorded. Refresh and retry.");
        }
        (created as any).__nextStatus = nextStatus;
      }
      return created;
    });

    if (outcome === "approved" || outcome === "disapproved") {
      const nextStatus = (call as any).__nextStatus || job.status;
      await prisma.jobStatusHistory.create({
        data: {
          jobId,
          fromStatus: job.status,
          toStatus: nextStatus,
          changedBy: calledBy,
          metaJson: JSON.stringify({
            action: "feedback_recorded",
            outcome,
            callId: call.id,
          }),
        },
      });

      await AuditService.recordCrudAction({
        actorName: calledBy,
        actorRole: "call_center",
        entityType: "FeedbackCall",
        entityId: call.id,
        entityNumber: job.jobNumber,
        actionType: "CREATE",
        description: `Logged call center quality feedback (${outcome}) for Job ${job.jobNumber}: "${remarks.slice(0, 80)}"`,
        stateBefore: null,
        stateAfter: {
          callId: call.id,
          jobId,
          outcome,
          remarks: combinedRemarks,
          previousJobStatus: job.status,
          newJobStatus: "CompletedPendingVerification",
        },
        canRollback: true,
      });
    }

    delete (call as any).__nextStatus;
    return call;
  }
}
