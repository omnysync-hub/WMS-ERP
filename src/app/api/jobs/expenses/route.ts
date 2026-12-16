export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireJobsPermission, actorHasPermission } from "@/lib/auth/erpActor";
import { JobsService } from "@/lib/services/JobsService";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { realtimeSync } from "@/lib/realtimeSync";
import { apiErrorResponse } from "@/lib/apiError";
import { claimClearanceBlock, isJobClearanceEligible, isJobCompleted } from "@/lib/jobStatus";
import { AutoExpenseService, getAutoExpenseSettings } from "@/lib/services/AutoExpenseService";
import {
  resolveBranchScope,
  branchWhere,
  assertCanAccessBranch,
  getMainBranchId,
  BranchAccessError,
  type BranchScope,
} from "@/lib/branch/branchContext";
import { resolveBranchAccountByCode } from "@/lib/expenseCategoryAccount";
import { applyClaimBranchWhere, claimBranchWhere } from "../_branch";

// Multi-branch helpers -----------------------------------------------------
function branchAccessResponse(err: any): NextResponse | null {
  if (err instanceof BranchAccessError || err?.name === "BranchAccessError") {
    return NextResponse.json(
      { error: err.message || "You do not have access to this branch.", code: "BRANCH_ACCESS_DENIED" },
      { status: 403 }
    );
  }
  return null;
}

/** A claim's branch: its own stamp, else its job's, else Main (legacy NULL). */
async function effectiveBranchId(
  claimBranchId?: string | null,
  jobBranchId?: string | null
): Promise<string | null> {
  return claimBranchId ?? jobBranchId ?? (await getMainBranchId());
}

/**
 * The disbursing account CODE to hand JobsService.clearExpense so clearance
 * pays from the claim branch's own cash account. An explicitly chosen code
 * must exist as a cash/bank row in that branch; with no choice, the mapped
 * expense-reimbursement disbursing account's code is resolved inside the
 * branch. Throws a coded BRANCH_CASH_ACCOUNT_MISSING error (400) when the
 * branch has no such account — clearance must never silently pay from
 * another branch's cash. (Row selection for the code inside clearExpense
 * is JobsService/AccountsPostingService territory; see slice report.)
 */
async function branchDisbursingCode(
  branchId: string | null,
  requestedCode?: string | null
): Promise<string | undefined> {
  if (requestedCode) {
    const anyRow = await prisma.account.findFirst({ where: { code: requestedCode }, select: { id: true } });
    if (!anyRow) return requestedCode; // unknown code: let the service raise its usual error
    const branchRow = await resolveBranchAccountByCode(prisma, branchId, requestedCode, { strict: true });
    if (!branchRow) {
      throw Object.assign(
        new Error(
          `Account ${requestedCode} does not belong to this branch. Choose this branch's cash/bank account to pay expenses from.`
        ),
        { code: "BRANCH_CASH_ACCOUNT_MISSING" }
      );
    }
    return branchRow.code;
  }
  const mapped = await AccountMappingService.resolveAccount({
    transactionType: "expense_reimbursement_disbursing",
  });
  const branchRow = await resolveBranchAccountByCode(prisma, branchId, mapped.code, { strict: true });
  if (!branchRow) {
    throw Object.assign(
      new Error(
        `This branch has no cash account ${mapped.code} (${mapped.name}) to pay expenses from. Set up the branch cash account first.`
      ),
      { code: "BRANCH_CASH_ACCOUNT_MISSING" }
    );
  }
  return branchRow.code;
}

// realtimeSync is a CLIENT module ("use client": BroadcastChannel /
// localStorage cross-tab bus). In a server route bundle its export is a
// client-reference stub and `.publish` is not callable — every successful
// clearance below used to post the payment and THEN throw
// "realtimeSync.publish is not a function", returning an error response
// for money that had already moved (the OBS-1 misleading-error pattern,
// found live during the 2026-12-02 decisions verification; present since
// before f4845ea). Cross-tab sync is a browser concern — the accounts
// pages refetch after clearance — so publish best-effort and never let
// it fail a completed payment.
function safePublishCleared(data: Record<string, unknown>) {
  try {
    realtimeSync.publish("EXPENSE_CLEARED", data as any);
  } catch {
    // server bundle / stub — nothing to notify from here
  }
}

function pakistanDayRange(dateText?: unknown) {
  const value =
    typeof dateText === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dateText)
      ? dateText
      : new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Karachi",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date());
  const start = new Date(`${value}T00:00:00+05:00`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { value, start, end };
}

export async function GET(req: NextRequest) {
  const gate = await requireJobsPermission(req, "jobs.view_financials");
  if (gate.error) return gate.error;

  try {
    const scope: BranchScope = await resolveBranchScope(req, gate.actor);
    const { searchParams } = new URL(req.url);

    // Receipt-on-demand: the queue/list payloads never inline receipt photo bodies
    // (data URLs up to ~2.7M chars each); the client fetches a claim's photos only
    // when a thumbnail/lightbox is actually opened.
    const receiptFor = searchParams.get("receiptFor");
    if (receiptFor) {
      const claim = await prisma.jobExpenseClaim.findUnique({
        where: { id: receiptFor },
        select: {
          id: true,
          receiptUrl: true,
          receiptUrls: true,
          branchId: true,
          job: { select: { branchId: true } },
        },
      });
      if (!claim) {
        return NextResponse.json({ error: "Expense claim not found" }, { status: 404 });
      }
      assertCanAccessBranch(scope, await effectiveBranchId(claim.branchId, claim.job?.branchId));
      const receiptUrls =
        claim.receiptUrls && claim.receiptUrls.length > 0
          ? claim.receiptUrls
          : claim.receiptUrl
            ? [claim.receiptUrl]
            : [];
      return NextResponse.json({ claimId: claim.id, receiptUrl: claim.receiptUrl, receiptUrls });
    }

    // Auditor confirmation queue (item 11, 2026-12-08 batch): expense
    // disbursement vouchers the accountant has PAID — journals already
    // posted with full ledger effect — that still await the auditor's
    // final confirmation (requiresApproval && !approvedBy).
    if (searchParams.get("auditorQueue") === "1") {
      const journals = await prisma.journalEntry.findMany({
        where: {
          refType: "expense_reimbursement",
          requiresApproval: true,
          approvedBy: null,
          status: "posted",
        },
        orderBy: { postedAt: "asc" },
        include: { lines: true },
        take: 200,
      });
      const journalIds = journals.map((j) => j.id);
      const payments = journalIds.length
        ? await prisma.jobExpenseClaimPayment.findMany({
            // Branch-scoped via the claim: a branch auditor only confirms
            // their own branch's expense vouchers.
            where: {
              journalEntryId: { in: journalIds },
              claim: { is: (await claimBranchWhere(scope)) as never },
            },
            include: {
              claim: {
                select: {
                  id: true,
                  amount: true,
                  category: true,
                  note: true,
                  technicianId: true,
                  job: { select: { jobNumber: true } },
                },
              },
            },
          })
        : [];
      const techIds = [...new Set(payments.map((p) => p.claim.technicianId))];
      const techs = techIds.length
        ? await prisma.employee.findMany({
            where: { id: { in: techIds } },
            select: { id: true, name: true },
          })
        : [];
      const techNameById = new Map(techs.map((t) => [t.id, t.name]));
      const paymentsByJournal = new Map<string, typeof payments>();
      for (const p of payments) {
        if (!p.journalEntryId) continue;
        const list = paymentsByJournal.get(p.journalEntryId) || [];
        list.push(p);
        paymentsByJournal.set(p.journalEntryId, list);
      }
      const vouchers = journals
        .filter((j) => scope.mode === "all" || (paymentsByJournal.get(j.id) || []).length > 0)
        .map((j) => ({
        journalEntryId: j.id,
        memo: j.memo,
        postedBy: j.postedBy,
        postedAt: j.postedAt,
        total: Math.round(j.lines.reduce((s, l) => s + (l.debit || 0), 0) * 100) / 100,
        payments: (paymentsByJournal.get(j.id) || []).map((p) => ({
          paymentId: p.id,
          claimId: p.claim.id,
          amount: p.amount,
          category: p.claim.category || "General",
          note: p.claim.note,
          jobNumber: p.claim.job?.jobNumber || "—",
          technicianName: techNameById.get(p.claim.technicianId) || "Technician",
        })),
        }));
      return NextResponse.json({ vouchers });
    }

    // Slim clearance queue: one flat row per PENDING claim across all technicians,
    // oldest first (peak-load fairness). No receipt bodies, no full job/customer
    // includes — just what the accountant needs to decide. Capped so an "all dates"
    // backlog can't produce an unbounded payload; `truncated` flags the cap.
    if (searchParams.get("queue") === "1") {
      // Auto food/petrol expenses (2026-11-30) reconcile into the same
      // pending queue: sync today + yesterday (late punches / readings)
      // before reading the queue so the accountant sees them. The service
      // never throws.
      await Promise.all([
        AutoExpenseService.syncAutoExpensesForTodayAndYesterday(),
        // Same for auto commission on jobs completed/edited in that window.
        AutoExpenseService.syncCommissionForRecentJobs(),
      ]);
      const QUEUE_CAP = 500;
      const technicianFilter = searchParams.get("technicianId") || undefined;
      const queueWhere: Record<string, unknown> = {
        status: { in: ["pending", "partially_paid"] },
        ...(technicianFilter ? { technicianId: technicianFilter } : {}),
      };
      // Claim scope = own stamp OR job branch OR (unallocated) technician
      // branch, so pre-stamping claims stay visible to their branch.
      await applyClaimBranchWhere(queueWhere, scope);
      const rows = await prisma.jobExpenseClaim.findMany({
        where: queueWhere as never,
        orderBy: { createdAt: "asc" },
        take: QUEUE_CAP + 1,
        select: {
          id: true,
          jobId: true,
          branchId: true,
          technicianId: true,
          amount: true,
          paidAmount: true,
          status: true,
          note: true,
          category: true,
          createdAt: true,
          accruedAt: true,
          source: true,
          receiptUrl: true,
          receiptUrls: true,
          lateAdjustment: true,
          approvedBy: true,
          approvedAt: true,
          voidReason: true,
          voidedBy: true,
          job: {
            select: {
              jobNumber: true,
              status: true,
              finalizedAt: true,
              verifiedAt: true,
              customer: { select: { name: true } },
            },
          },
        },
      });
      const truncated = rows.length > QUEUE_CAP;
      const pageRows = truncated ? rows.slice(0, QUEUE_CAP) : rows;

      const techIds = [...new Set(pageRows.map((c) => c.technicianId))];
      const techs = techIds.length
        ? await prisma.employee.findMany({
            where: { id: { in: techIds } },
            select: { id: true, name: true },
          })
        : [];
      const techNameById = new Map(techs.map((t) => [t.id, t.name]));

      // Client rule 2026-12-02: leftover-stock clearance state per job, so
      // the queue renders blocked claims as blocked (disabled + reason)
      // instead of failing only at pay time. JobsService.clearExpense
      // enforces the identical state server-side.
      const clearanceByJob = new Map<
        string,
        { blocked: boolean; outstanding: Array<{ description: string; qty: number }> }
      >();
      // Parallel (chunked): sequential per-job checks made the queue
      // spinner sit for seconds at ~100 pending claims.
      const queueJobIds = [...new Set(pageRows.map((c) => c.jobId).filter(Boolean))] as string[];
      for (let i = 0; i < queueJobIds.length; i += 10) {
        await Promise.all(
          queueJobIds.slice(i, i + 10).map(async (jid) => {
            clearanceByJob.set(jid, await JobsService.getJobStockClearance(jid));
          })
        );
      }

      const allClaims = pageRows.map((c) => {
        const receiptCount =
          c.receiptUrls && c.receiptUrls.length > 0
            ? c.receiptUrls.length
            : c.receiptUrl
              ? 1
              : 0;
        return {
          id: c.id,
          jobId: c.jobId,
          branchId: c.branchId ?? null,
          jobNumber: c.job?.jobNumber || "—",
          customerName: c.job?.customer?.name || "Customer",
          technicianId: c.technicianId,
          technicianName: techNameById.get(c.technicianId) || "Technician",
          amount: c.amount,
          // Instalment state (OBS-1, 2026-12-02): amount is the claim
          // total; paidAmount is paid-to-date; remainingAmount is what
          // can still be paid.
          paidAmount: c.paidAmount || 0,
          remainingAmount: JobsService.claimRemaining(c),
          note: c.note,
          category: c.category || "General",
          createdAt: c.createdAt,
          accruedAt: c.accruedAt,
          source: c.source || null,
          hasReceipt: receiptCount > 0,
          receiptCount,
          // A jobless (unallocated) auto claim has no job to complete —
          // it is attendance-based, so it is clearable as-is.
          isJobCompleted: c.job ? isJobCompleted(c.job) : true,
          // Client rule 2026-12-12: only completed/closed jobs come for
          // clearance. Ineligible claims are excluded from the queue
          // below and reported in the summary so the money stays visible.
          clearanceEligible: !c.jobId || isJobClearanceEligible(c.job),
          // Leftover-stock block (client rule 2026-12-02): claims of a job
          // whose technician still holds unaccounted stock cannot clear.
          stockBlocked: c.jobId ? (clearanceByJob.get(c.jobId)?.blocked ?? false) : false,
          stockOutstanding: c.jobId ? (clearanceByJob.get(c.jobId)?.outstanding ?? []) : [],
          jobStatus: c.job?.status,
          isPartial:
            c.status === "partially_paid" ||
            c.note?.includes("[Partially Cleared") ||
            c.note?.includes("[Remaining Balance"),
          // FIX-ALL #4: late-adjustment + void state for the clearance UI.
          lateAdjustment: (c as any).lateAdjustment ?? false,
          approvedBy: (c as any).approvedBy ?? null,
          approvedAt: (c as any).approvedAt ?? null,
          status: (c as any).status ?? "pending",
          voidReason: (c as any).voidReason ?? null,
          voidedBy: (c as any).voidedBy ?? null,
        };
      });

      // Client rule 2026-12-12: claims on jobs that are not yet
      // completed/closed do not come for clearance — they leave the
      // queue, but their total is reported so it never silently vanishes
      // (it clears when those jobs complete). Stock-blocked claims stay
      // in the queue, masked, exactly as before.
      const claims = allClaims.filter((c) => c.clearanceEligible);
      const excludedClaims = allClaims.filter((c) => !c.clearanceEligible);

      return NextResponse.json({
        queue: claims,
        summary: {
          pendingCount: claims.length,
          pendingTotal: Math.round(claims.reduce((s, c) => s + c.remainingAmount, 0) * 100) / 100,
          excludedJobIncompleteCount: excludedClaims.length,
          excludedJobIncompleteTotal:
            Math.round(excludedClaims.reduce((s, c) => s + c.remainingAmount, 0) * 100) / 100,
          truncated,
        },
      });
    }

    const dateParam = searchParams.get("date") || undefined;
    const isAllDates = dateParam === "all";
    const day = isAllDates ? null : pakistanDayRange(dateParam);
    const technicianFilter = searchParams.get("technicianId");

    // Retrieve active technicians
    const technicians = await prisma.employee.findMany({
      where: {
        role: "technician",
        active: true,
        ...(technicianFilter ? { id: technicianFilter } : {}),
      },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        role: true,
      },
      orderBy: { name: "asc" },
    });

    // Build claim date filter
    const claimDateFilter = day
      ? { createdAt: { gte: day.start, lt: day.end } }
      : {};

    // Retrieve all claims
    const claimsWhere: Record<string, unknown> = {
      ...claimDateFilter,
      ...(technicianFilter ? { technicianId: technicianFilter } : {}),
    };
    await applyClaimBranchWhere(claimsWhere, scope);
    const claims = await prisma.jobExpenseClaim.findMany({
      where: claimsWhere as never,
      include: {
        job: {
          include: {
            customer: true,
            assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // Client rule 2026-12-02: leftover-stock clearance state per job,
    // attached to each claim so the grouped clearance UI renders blocked
    // claims as blocked (the queue payload above carries the same fields).
    const clearanceByJob = new Map<
      string,
      { blocked: boolean; outstanding: Array<{ description: string; qty: number }> }
    >();
    const claimJobIds = [...new Set(claims.map((c) => c.jobId).filter(Boolean))] as string[];
    for (let i = 0; i < claimJobIds.length; i += 10) {
      await Promise.all(
        claimJobIds.slice(i, i + 10).map(async (jid) => {
          clearanceByJob.set(jid, await JobsService.getJobStockClearance(jid));
        })
      );
    }

    // Find jobs handled by each technician on this date (or currently active)
    const technicianData = await Promise.all(
      technicians.map(async (tech) => {
        const techClaims = claims.filter((c) => c.technicianId === tech.id);

        // Find jobs assigned to or worked by this technician on the given day
        const jobsWhere: any = {
          OR: [
            { assignedTechnicianId: tech.id },
            { assignments: { some: { technicianId: tech.id, status: { not: "Removed" } } } },
          ],
          status: { notIn: ["Cancelled", "Canceled", "TechnicianReassigned"] },
        };

        jobsWhere.AND = [{ ...branchWhere(scope) }];
        if (day) {
          jobsWhere.AND.push({
              OR: [
                { createdAt: { gte: day.start, lt: day.end } },
                { finalizedAt: { gte: day.start, lt: day.end } },
                { statusHistory: { some: { changedAt: { gte: day.start, lt: day.end } } } },
                { status: { in: ["InProgress", "Assigned", "Accepted", "Paused", "CompletedPendingVerification"] } },
                { expenseClaims: { some: { technicianId: tech.id, createdAt: { gte: day.start, lt: day.end } } } },
              ],
          });
        }

        const handledJobs = await prisma.job.findMany({
          where: jobsWhere,
          include: {
            customer: true,
            expenseClaims: {
              where: {
                technicianId: tech.id,
                ...(day ? { createdAt: { gte: day.start, lt: day.end } } : {}),
              },
              orderBy: { createdAt: "desc" },
            },
          },
          orderBy: { createdAt: "desc" },
        });

        // Instalment-aware totals (OBS-1, 2026-12-02): pending = Σ
        // remaining over payable claims; paid = Σ paid-to-date (a fully
        // paid claim's paid-to-date is its amount — legacy paid rows
        // predate the paidAmount column and read 0 there).
        const effectivePaid = (c: { status: string; amount: number; paidAmount?: number | null }) =>
          c.status === "paid" ? c.amount : c.paidAmount || 0;
        // Client rule 2026-12-12: pending splits into clearable (job
        // completed/closed, or daily unallocated claim) and waiting on
        // job completion. totalPending is the clearable figure every
        // payout surface uses; the waiting figure is reported alongside
        // so the money stays visible. Stock-blocked claims remain inside
        // totalPending exactly as before (masked, excluded at pay time).
        const isClearanceEligibleClaim = (c: (typeof techClaims)[number]) =>
          !c.jobId || isJobClearanceEligible(c.job);
        const pendingClaims = techClaims.filter(
          (c) => c.status === "pending" || c.status === "partially_paid"
        );
        const totalClaimed = techClaims.reduce((s, c) => s + c.amount, 0);
        const totalPending = pendingClaims
          .filter(isClearanceEligibleClaim)
          .reduce((s, c) => s + JobsService.claimRemaining(c), 0);
        const totalPendingJobIncomplete = pendingClaims
          .filter((c) => !isClearanceEligibleClaim(c))
          .reduce((s, c) => s + JobsService.claimRemaining(c), 0);
        const totalPaid = techClaims.reduce((s, c) => s + effectivePaid(c), 0);

        const hasPartial = techClaims.some(
          (c) =>
            c.status === "partially_paid" ||
            c.note?.includes("[Partially Cleared") ||
            c.note?.includes("[Remaining Balance")
        );

        // Commission split (client feedback 2026-12-02): commission claims
        // are presented in their own section everywhere, so the totals are
        // shipped split as well as combined. Grouping key: category /
        // source, same as the AutoExpenseService writes them.
        const commissionClaims = techClaims.filter(
          (c) => c.category === "Commission" || (c as any).source === "auto_commission"
        );
        const commissionTotalClaimed = commissionClaims.reduce((s, c) => s + c.amount, 0);
        const commissionTotalPending = commissionClaims
          .filter(
            (c) =>
              (c.status === "pending" || c.status === "partially_paid") &&
              isClearanceEligibleClaim(c)
          )
          .reduce((s, c) => s + JobsService.claimRemaining(c), 0);
        const commissionTotalPaid = commissionClaims.reduce((s, c) => s + effectivePaid(c), 0);

        return {
          id: tech.id,
          name: tech.name,
          phone: tech.phone,
          email: tech.email,
          role: tech.role,
          totalClaimed,
          totalPending,
          totalPendingJobIncomplete,
          totalPaid,
          hasPending: totalPending > 0,
          hasPendingJobIncomplete: totalPendingJobIncomplete > 0,
          hasPartial,
          isAllCleared:
            totalPending === 0 && totalPendingJobIncomplete === 0 && totalClaimed > 0,
          claimsCount: techClaims.length,
          commissionClaimsCount: commissionClaims.length,
          commissionTotalClaimed,
          commissionTotalPending,
          commissionTotalPaid,
          claims: techClaims.map((c) => ({
            id: c.id,
            jobId: c.jobId,
            branchId: c.branchId ?? null,
            jobNumber: c.job?.jobNumber || "—",
            customerName: c.job?.customer?.name || "Customer",
            amount: c.amount,
            paidAmount: effectivePaid(c),
            remainingAmount: JobsService.claimRemaining(c),
            note: c.note,
            category: c.category || "General",
            receiptUrl: c.receiptUrl,
            receiptUrls: c.receiptUrls && c.receiptUrls.length > 0 ? c.receiptUrls : (c.receiptUrl ? [c.receiptUrl] : []),
            status: c.status,
            paidAt: c.paidAt,
            createdAt: c.createdAt,
            allocationGroupId: c.allocationGroupId,
            source: (c as any).source || null,
            isPartial:
              c.status === "partially_paid" ||
              c.note?.includes("[Partially Cleared") ||
              c.note?.includes("[Remaining Balance"),
            isJobCompleted: c.jobId == null ? true : isJobCompleted(c.job),
            // Client rule 2026-12-12 stage eligibility + the shared
            // display block (stage first, then stock) — mirrors the
            // JobsService enforcement so the screen never offers a
            // clearance the server would refuse.
            clearanceEligible: !c.jobId || isJobClearanceEligible(c.job),
            clearanceBlock: claimClearanceBlock({
              jobId: c.jobId,
              jobStatus: c.job?.status,
              jobFinalizedAt: c.job?.finalizedAt,
              jobVerifiedAt: c.job?.verifiedAt,
              stockBlocked: c.jobId ? (clearanceByJob.get(c.jobId)?.blocked ?? false) : false,
            }),
            stockBlocked: c.jobId ? (clearanceByJob.get(c.jobId)?.blocked ?? false) : false,
            stockOutstanding: c.jobId ? (clearanceByJob.get(c.jobId)?.outstanding ?? []) : [],
            jobStatus: c.job?.status,
            // FIX-ALL #4: late-adjustment + void state for the clearance UI.
            lateAdjustment: (c as any).lateAdjustment ?? false,
            approvedBy: (c as any).approvedBy ?? null,
            approvedAt: (c as any).approvedAt ?? null,
            voidReason: (c as any).voidReason ?? null,
            voidedBy: (c as any).voidedBy ?? null,
          })),
          jobs: handledJobs.map((j) => ({
            id: j.id,
            jobNumber: j.jobNumber,
            jobType: j.jobType,
            status: j.status,
            // Item 4 (2026-12-08 batch): the disbursement detail shows each
            // job's date alongside its number, type and customer.
            createdAt: j.createdAt,
            customer: {
              name: j.customer?.name || "Customer",
              phone: j.customer?.phone || "",
              addressText: j.customer?.addressText || "",
            },
            // Per-job claim copies are used by the page for counts/totals only —
            // receipt photo bodies are NOT duplicated here (they ship once, on the
            // technician's itemized claims above, and on demand via ?receiptFor=).
            claims: (j.expenseClaims || []).map((c) => ({
              id: c.id,
              amount: c.amount,
              paidAmount: effectivePaid(c),
              remainingAmount: JobsService.claimRemaining(c),
              note: c.note,
              category: c.category || "General",
              source: (c as any).source || null,
              receiptUrl: null,
              receiptUrls: [] as string[],
              hasReceipt: Boolean(c.receiptUrl) || (c.receiptUrls?.length || 0) > 0,
              status: c.status,
              paidAt: c.paidAt,
              createdAt: c.createdAt,
              isPartial:
                c.status === "partially_paid" ||
                c.note?.includes("[Partially Cleared") ||
                c.note?.includes("[Remaining Balance"),
            })),
          })),
        };
      })
    );

    // Filter to technicians that have claims or active jobs on this date (unless filtered explicitly)
    const activeTechnicians = technicianFilter
      ? technicianData
      : technicianData.filter((t) => t.claimsCount > 0 || t.jobs.length > 0);

    const grandClaimed = activeTechnicians.reduce((s, t) => s + t.totalClaimed, 0);
    const grandPending = activeTechnicians.reduce((s, t) => s + t.totalPending, 0);
    const grandPendingJobIncomplete = activeTechnicians.reduce(
      (s, t) => s + (t.totalPendingJobIncomplete || 0),
      0
    );
    const grandPaid = activeTechnicians.reduce((s, t) => s + t.totalPaid, 0);
    const techniciansWithPending = activeTechnicians.filter((t) => t.totalPending > 0).length;
    // Auto food/petrol rates, so the screen can say plainly when the
    // per-km rate is unset and auto fuel is therefore off (client
    // batch 2026-12-12) instead of the expense silently never appearing.
    const autoExpenseSettings = await getAutoExpenseSettings();

    return NextResponse.json({
      date: day ? day.value : "all",
      isAllDates,
      autoExpenseSettings,
      summary: {
        totalClaimed: grandClaimed,
        totalPending: grandPending,
        totalPendingJobIncomplete: grandPendingJobIncomplete,
        totalPaid: grandPaid,
        commissionTotalClaimed: activeTechnicians.reduce((s, t) => s + (t.commissionTotalClaimed || 0), 0),
        commissionTotalPending: activeTechnicians.reduce((s, t) => s + (t.commissionTotalPending || 0), 0),
        commissionTotalPaid: activeTechnicians.reduce((s, t) => s + (t.commissionTotalPaid || 0), 0),
        commissionClaimsCount: activeTechnicians.reduce((s, t) => s + (t.commissionClaimsCount || 0), 0),
        activeTechniciansCount: activeTechnicians.length,
        pendingTechniciansCount: techniciansWithPending,
        totalClaimsCount: claims.length,
      },
      technicians: activeTechnicians,
    });
  } catch (err: any) {
    return branchAccessResponse(err) || apiErrorResponse(err, "GET /api/jobs/expenses");
  }
}

export async function POST(req: NextRequest) {
  // Outer gate admits EITHER permission: jobs.collect_payment for the
  // payment actions (same permission as the job-level clear_expense
  // action), or accounts.approve_vouchers for the item-11 auditor
  // confirmation actions. The auditor role deliberately lacks
  // jobs.collect_payment, so a collect-only gate locked real auditors out
  // before the handler's own approve_vouchers check could run (defect
  // found by live verification of the 2026-12-08 batch). Each action
  // family still enforces its own permission inside the handler below.
  const gate = await requireJobsPermission(req, ["jobs.collect_payment", "accounts.approve_vouchers"]);
  if (gate.error) return gate.error;

  try {
    const scope: BranchScope = await resolveBranchScope(req, gate.actor);
    const body = await req.json();
    const { action, claimId, jobId, technicianId, amountToPay, disbursingAccountCode, paymentNotes, claimPayments } = body;
    const actorName = gate.actor.name || "Accountant";

    // Actors admitted on accounts.approve_vouchers alone (auditors) may
    // ONLY run the voucher confirmation actions further below; every
    // payment action still requires jobs.collect_payment specifically,
    // exactly as the old collect-only outer gate enforced.
    if (
      action !== "approve_voucher" &&
      action !== "send_back_voucher" &&
      !actorHasPermission(gate.actor, "jobs.collect_payment")
    ) {
      return NextResponse.json(
        {
          error: `Forbidden: role '${gate.actor.role}' lacks permission 'jobs.collect_payment'`,
          permission: "jobs.collect_payment",
          role: gate.actor.role,
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      );
    }

    if (action === "clear_claim" && claimId) {
      // Multi-branch: only the claim's own branch may clear it, and the
      // money leaves that branch's cash account (see branchDisbursingCode).
      const claimRow = await prisma.jobExpenseClaim.findUnique({
        where: { id: claimId },
        select: { branchId: true, job: { select: { branchId: true } } },
      });
      let branchCode = disbursingAccountCode;
      if (claimRow) {
        const claimBranchId = await effectiveBranchId(claimRow.branchId, claimRow.job?.branchId);
        assertCanAccessBranch(scope, claimBranchId);
        branchCode = await branchDisbursingCode(claimBranchId, disbursingAccountCode);
      }
      // jobId comes from the caller for job-linked claims; an
      // unallocated claim (jobId NULL) is cleared with jobId null —
      // JobsService validates the claim's own job link either way.
      const result = await JobsService.clearExpense(
        jobId ?? null,
        claimId,
        actorName,
        branchCode,
        amountToPay !== undefined && amountToPay !== null && amountToPay !== ""
          ? Number(amountToPay)
          : undefined,
        paymentNotes
      );

      safePublishCleared({
        jobId,
        claimId,
        actor: actorName,
        message: `Expense claim cleared by ${actorName}.`,
      });

      return NextResponse.json({ success: true, result });
    }

    if (action === "clear_job" && jobId) {
      const jobRow = await prisma.job.findUnique({
        where: { id: jobId },
        select: { branchId: true },
      });
      let branchCode = disbursingAccountCode;
      if (jobRow) {
        const jobBranchId = await effectiveBranchId(jobRow.branchId);
        assertCanAccessBranch(scope, jobBranchId);
        branchCode = await branchDisbursingCode(jobBranchId, disbursingAccountCode);
      }
      const result = await JobsService.clearJobExpenses(
        jobId,
        actorName,
        branchCode,
        amountToPay !== undefined && amountToPay !== null && amountToPay !== ""
          ? Number(amountToPay)
          : undefined,
        paymentNotes,
        // OBS-1 (2026-12-02): optional per-claim pay-now amounts.
        claimPayments && typeof claimPayments === "object" ? claimPayments : undefined
      );

      safePublishCleared({
        jobId,
        actor: actorName,
        message: `Job expense claims cleared by ${actorName}.`,
      });

      return NextResponse.json({ success: true, result });
    }

    if (action === "clear_technician" && technicianId) {
      // Find all pending claims for this technician (filtered optionally by date)
      const day = body.date && body.date !== "all" ? pakistanDayRange(body.date) : null;
      const pendingWhere: Record<string, unknown> = {
        technicianId,
        status: { in: ["pending", "partially_paid"] },
        ...(day ? { createdAt: { gte: day.start, lt: day.end } } : {}),
      };
      await applyClaimBranchWhere(pendingWhere, scope);
      const pendingClaims = await prisma.jobExpenseClaim.findMany({
        where: pendingWhere as never,
        include: { job: true },
        orderBy: { createdAt: "asc" },
      });

      // Client rule 2026-12-12: only completed/closed jobs come for
      // clearance. Claims on jobs still in progress (or any other
      // pre-completion stage) are excluded from this sweep and reported
      // back; unallocated daily claims (jobId NULL) stay clearable.
      const jobIncompleteClaims = pendingClaims.filter(
        (c) => c.jobId && !isJobClearanceEligible(c.job)
      );
      const completedClaims = pendingClaims.filter(
        (c) => !c.jobId || isJobClearanceEligible(c.job)
      );

      // Client rule 2026-12-02: claims of a job whose leftover stock is
      // still unaccounted are excluded — ONLY that job's claims block;
      // the technician's other jobs' claims clear normally.
      const stockBlockedByJob = new Map<
        string,
        { jobNumber: string; outstanding: Array<{ description: string; qty: number }> }
      >();
      for (const jid of [...new Set(completedClaims.map((c) => c.jobId).filter(Boolean))] as string[]) {
        const sc = await JobsService.getJobStockClearance(jid);
        if (sc.blocked) {
          const jobNumber =
            completedClaims.find((c) => c.jobId === jid)?.job?.jobNumber || jid;
          stockBlockedByJob.set(jid, { jobNumber, outstanding: sc.outstanding });
        }
      }
      const stockBlockedClaims = completedClaims.filter(
        (c) => c.jobId && stockBlockedByJob.has(c.jobId)
      );
      const eligibleClaims = completedClaims.filter(
        (c) => !(c.jobId && stockBlockedByJob.has(c.jobId))
      );

      if (eligibleClaims.length === 0 && stockBlockedClaims.length > 0) {
        const first = [...stockBlockedByJob.values()][0];
        return NextResponse.json(
          {
            error: JobsService.stockClearanceBlockMessage(first.jobNumber, first.outstanding),
            code: "STOCK_NOT_RETURNED",
          },
          { status: 400 }
        );
      }

      if (eligibleClaims.length === 0 && jobIncompleteClaims.length > 0) {
        const firstJob = jobIncompleteClaims[0].job;
        return NextResponse.json(
          {
            error: firstJob
              ? JobsService.jobNotCompletedForClearanceMessage(firstJob)
              : "No pending expense claims to clear for this technician",
            code: "JOB_NOT_COMPLETED_FOR_CLEARANCE",
          },
          { status: 400 }
        );
      }

      if (eligibleClaims.length === 0) {
        return NextResponse.json(
          {
            error: "No pending expense claims to clear for this technician",
          },
          { status: 400 }
        );
      }

      const totalPending = eligibleClaims.reduce((sum, c) => sum + JobsService.claimRemaining(c), 0);
      let remainingFund =
        amountToPay !== undefined && amountToPay !== null && Number(amountToPay) > 0
          ? Math.min(Number(amountToPay), totalPending)
          : totalPending;

      if (remainingFund <= 0) {
        return NextResponse.json(
          { error: "Disbursement amount must be greater than zero" },
          { status: 400 }
        );
      }

      // Multi-branch: each claim pays from ITS branch's cash. Resolve every
      // eligible claim's disbursing code BEFORE paying any, so a branch
      // without a cash account fails the request up front instead of
      // half-clearing the technician. (In single-branch scope every claim
      // shares one branch; a super admin in "all" mode may span branches.)
      const codeByClaimId = new Map<string, string | undefined>();
      for (const claim of eligibleClaims) {
        const claimBranchId = await effectiveBranchId(claim.branchId, claim.job?.branchId);
        codeByClaimId.set(claim.id, await branchDisbursingCode(claimBranchId, disbursingAccountCode));
      }

      // Disburse across technician's eligible pending claims in sequence
      const clearedClaims = [];
      for (const claim of eligibleClaims) {
        if (remainingFund <= 0) break;
        const payThis = Math.min(remainingFund, JobsService.claimRemaining(claim));
        const updated = await JobsService.clearExpense(
          claim.jobId,
          claim.id,
          actorName,
          codeByClaimId.get(claim.id),
          payThis,
          paymentNotes
        );
        clearedClaims.push(updated);
        remainingFund = Math.round((remainingFund - payThis) * 100) / 100;
      }

      safePublishCleared({
        technicianId,
        actor: actorName,
        message: `Technician daily expenses cleared by ${actorName}.`,
      });

      return NextResponse.json({
        success: true,
        clearedCount: clearedClaims.length,
        disbursed: amountToPay || totalPending,
        ...(stockBlockedClaims.length > 0
          ? {
              stockBlockedClaims: stockBlockedClaims.length,
              stockBlockedJobs: [...stockBlockedByJob.values()].map((b) => b.jobNumber),
            }
          : {}),
        ...(jobIncompleteClaims.length > 0
          ? {
              jobIncompleteClaims: jobIncompleteClaims.length,
              jobIncompleteTotal:
                Math.round(
                  jobIncompleteClaims.reduce((s, c) => s + JobsService.claimRemaining(c), 0) * 100
                ) / 100,
            }
          : {}),
      });
    }

    if (action === "clear_claims_bulk") {
      // Bulk clearance for the peak-time queue: ONE request clears/pays many claims
      // across jobs and technicians. Each claim goes through the exact same
      // JobsService.clearExpense path as a single clear (its own transaction, its own
      // GL journal, its own idempotency key), so one bad claim never fails the batch
      // and money behaviour per claim is unchanged.
      const claimIds: string[] = Array.isArray(body.claimIds)
        ? [...new Set<string>(body.claimIds.filter((x: any) => typeof x === "string" && x))]
        : [];
      if (claimIds.length === 0) {
        return NextResponse.json(
          { error: "Select at least one pending claim to clear" },
          { status: 400 }
        );
      }
      if (claimIds.length > 200) {
        return NextResponse.json(
          { error: "At most 200 claims can be cleared in one batch" },
          { status: 400 }
        );
      }

      const claims = await prisma.jobExpenseClaim.findMany({
        where: { id: { in: claimIds } },
        select: {
          id: true,
          jobId: true,
          branchId: true,
          amount: true,
          paidAmount: true,
          status: true,
          createdAt: true,
          job: { select: { branchId: true } },
        },
        orderBy: { createdAt: "asc" }, // oldest first, same fairness as the queue
      });
      const foundIds = new Set(claims.map((c) => c.id));

      // Optional partial disbursement: allocate the given amount across the selected
      // claims oldest-first (same allocation as clear_technician); claims beyond
      // the funded amount are reported back as skipped, untouched. Amounts are
      // pay-now against each claim's REMAINING balance (OBS-1, 2026-12-02).
      const totalSelected = claims
        .filter((c) => c.status === "pending" || c.status === "partially_paid")
        .reduce((s, c) => s + JobsService.claimRemaining(c), 0);
      let remainingFund =
        amountToPay !== undefined && amountToPay !== null && amountToPay !== ""
          ? Math.min(Number(amountToPay), totalSelected)
          : null; // null = pay every selected claim in full
      if (remainingFund !== null && (!Number.isFinite(remainingFund) || remainingFund <= 0)) {
        return NextResponse.json(
          { error: "Disbursement amount must be greater than zero" },
          { status: 400 }
        );
      }

      const results: Array<{
        claimId: string;
        success: boolean;
        paidNow?: number;
        isPartial?: boolean;
        error?: string;
      }> = [];

      for (const claimId of claimIds) {
        if (!foundIds.has(claimId)) {
          results.push({ claimId, success: false, error: "Claim not found" });
        }
      }

      for (const claim of claims) {
        if (claim.status !== "pending" && claim.status !== "partially_paid") {
          results.push({ claimId: claim.id, success: false, error: "Claim is already cleared/paid" });
          continue;
        }
        const claimRemaining = JobsService.claimRemaining(claim);
        let payThis: number | undefined;
        if (remainingFund !== null) {
          if (remainingFund <= 0) {
            results.push({
              claimId: claim.id,
              success: false,
              error: "Not covered by the disbursement amount — left pending",
            });
            continue;
          }
          payThis = Math.min(remainingFund, claimRemaining);
        }
        try {
          // Per-claim branch gate: another branch's claim in the selection
          // fails as its own result row, never pays from this branch's cash.
          const claimBranchId = await effectiveBranchId(claim.branchId, claim.job?.branchId);
          assertCanAccessBranch(scope, claimBranchId);
          const branchCode = await branchDisbursingCode(claimBranchId, disbursingAccountCode);
          await JobsService.clearExpense(
            claim.jobId,
            claim.id,
            actorName,
            branchCode,
            payThis,
            paymentNotes
          );
          const paidNow = payThis !== undefined ? payThis : claimRemaining;
          if (remainingFund !== null) {
            remainingFund = Math.round((remainingFund - paidNow) * 100) / 100;
          }
          results.push({
            claimId: claim.id,
            success: true,
            paidNow,
            isPartial: paidNow < claimRemaining,
          });
        } catch (err: any) {
          results.push({ claimId: claim.id, success: false, error: err.message || "Clearance failed" });
        }
      }

      const cleared = results.filter((r) => r.success);
      safePublishCleared({
        actor: actorName,
        message: `Bulk expense clearance by ${actorName}: ${cleared.length} claim(s) paid.`,
      });

      return NextResponse.json({
        success: true,
        results,
        clearedCount: cleared.length,
        failedCount: results.length - cleared.length,
        totalPaid: Math.round(cleared.reduce((s, r) => s + (r.paidNow || 0), 0) * 100) / 100,
      });
    }

    // ── Item 11 (2026-12-08 batch): auditor confirmation of paid expense
    // vouchers. The accountant's payment already posted the journal (full
    // ledger effect); the auditor either CONFIRMS it (the final posting
    // control) or SENDS IT BACK, which reverses the journal through the
    // append-only reversal path and returns every linked claim to its
    // pre-payment state so it can be corrected and paid again.
    if (action === "approve_voucher" || action === "send_back_voucher") {
      const journalEntryId = typeof body.journalEntryId === "string" ? body.journalEntryId : "";
      if (!journalEntryId) {
        return NextResponse.json({ error: "journalEntryId is required" }, { status: 400 });
      }
      if (!actorHasPermission(gate.actor, "accounts.approve_vouchers")) {
        return NextResponse.json(
          {
            error: "Only an auditor (or admin) can confirm expense vouchers. The accountant who pays a voucher cannot confirm their own payment.",
            code: "PERMISSION_DENIED",
          },
          { status: 403 }
        );
      }
      const journal = await prisma.journalEntry.findUnique({ where: { id: journalEntryId } });
      if (!journal || journal.refType !== "expense_reimbursement") {
        return NextResponse.json({ error: "Expense voucher not found" }, { status: 404 });
      }
      if (journal.status !== "posted" || !journal.requiresApproval || journal.approvedBy) {
        return NextResponse.json(
          { error: "This voucher is not awaiting auditor confirmation." },
          { status: 400 }
        );
      }
      // Multi-branch: a branch auditor confirms only their branch's
      // vouchers (branch read off the linked claims; a voucher with no
      // linked claims cannot be attributed to a branch, so only a super
      // admin in "all" mode may act on it).
      if (scope.mode !== "all") {
        const voucherPayments = await prisma.jobExpenseClaimPayment.findMany({
          where: { journalEntryId },
          select: { claim: { select: { branchId: true, job: { select: { branchId: true } } } } },
        });
        if (voucherPayments.length === 0) {
          return NextResponse.json(
            { error: "This voucher is not linked to any expense claim in your branch.", code: "BRANCH_ACCESS_DENIED" },
            { status: 403 }
          );
        }
        for (const vp of voucherPayments) {
          assertCanAccessBranch(
            scope,
            await effectiveBranchId(vp.claim.branchId, vp.claim.job?.branchId)
          );
        }
      }
      // Segregation of duties: never confirm your own posting.
      if ((journal.postedBy || "").trim().toLowerCase() === actorName.trim().toLowerCase()) {
        return NextResponse.json(
          { error: "You cannot confirm a voucher you posted yourself — another auditor must check it." },
          { status: 400 }
        );
      }

      if (action === "approve_voucher") {
        await prisma.$transaction(async (tx) => {
          await tx.journalEntry.update({
            where: { id: journalEntryId },
            data: { approvedBy: actorName, approvedAt: new Date() },
          });
          await tx.financialAuditLog.create({
            data: {
              entity: "JournalEntry",
              entityId: journalEntryId,
              action: "APPROVE",
              afterValue: JSON.stringify({ memo: journal.memo, approvedBy: actorName }),
              userName: actorName,
              userRole: gate.actor.role || "auditor",
            },
          });
        });
        return NextResponse.json({ success: true, journalEntryId, approvedBy: actorName });
      }

      // send_back_voucher
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : "Sent back by auditor for correction";
      await prisma.$transaction(
        async (tx) => {
          await AccountsPostingService.reverseEntry({
            journalEntryId,
            reversedBy: actorName,
            reason,
            tx,
          });
          const payments = await tx.jobExpenseClaimPayment.findMany({
            where: { journalEntryId },
            include: { claim: { select: { id: true, amount: true, paidAmount: true, accruedAt: true, technicianId: true, jobId: true } } },
          });
          for (const payment of payments) {
            const claim = payment.claim;
            const newPaid = Math.max(
              0,
              Math.round(((claim.paidAmount || 0) - payment.amount) * 100) / 100
            );
            await tx.jobExpenseClaim.update({
              where: { id: claim.id },
              data: {
                paidAmount: newPaid,
                status: newPaid <= 0 ? "pending" : "partially_paid",
                paidAt: newPaid <= 0 ? null : undefined,
              },
            });
            // Accrued claims carry an expense_paid mirror row in the
            // technician ledger (PayrollService nets owed − paid): offset
            // it so the send-back leaves the mirror balanced.
            if (claim.accruedAt) {
              await tx.technicianLedgerEntry.create({
                data: {
                  technicianId: claim.technicianId,
                  type: "expense_paid",
                  amount: -payment.amount,
                  refJobId: claim.jobId,
                  notes: `Expense voucher sent back by auditor (${actorName}): ${reason}`,
                },
              });
            }
            await tx.jobExpenseClaimPayment.delete({ where: { id: payment.id } });
          }
          await tx.financialAuditLog.create({
            data: {
              entity: "JournalEntry",
              entityId: journalEntryId,
              action: "SEND_BACK",
              afterValue: JSON.stringify({
                memo: journal.memo,
                sentBackBy: actorName,
                reason,
                claimsReverted: payments.length,
              }),
              userName: actorName,
              userRole: gate.actor.role || "auditor",
            },
          });
        },
        { maxWait: 10000, timeout: 30000 }
      );
      return NextResponse.json({ success: true, journalEntryId, sentBack: true });
    }

    return NextResponse.json(
      { error: "Invalid action or missing required parameters" },
      { status: 400 }
    );
  } catch (err: any) {
    if ((err as any)?.code === "BRANCH_CASH_ACCOUNT_MISSING") {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 400 });
    }
    return branchAccessResponse(err) || apiErrorResponse(err, "POST /api/jobs/expenses");
  }
}
