export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireJobsPermission } from "@/lib/auth/erpActor";
import { JobsService } from "@/lib/services/JobsService";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { realtimeSync } from "@/lib/realtimeSync";
import { apiErrorResponse } from "@/lib/apiError";
import { isJobCompleted } from "@/lib/jobStatus";
import { AutoExpenseService } from "@/lib/services/AutoExpenseService";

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
    const { searchParams } = new URL(req.url);

    // Receipt-on-demand: the queue/list payloads never inline receipt photo bodies
    // (data URLs up to ~2.7M chars each); the client fetches a claim's photos only
    // when a thumbnail/lightbox is actually opened.
    const receiptFor = searchParams.get("receiptFor");
    if (receiptFor) {
      const claim = await prisma.jobExpenseClaim.findUnique({
        where: { id: receiptFor },
        select: { id: true, receiptUrl: true, receiptUrls: true },
      });
      if (!claim) {
        return NextResponse.json({ error: "Expense claim not found" }, { status: 404 });
      }
      const receiptUrls =
        claim.receiptUrls && claim.receiptUrls.length > 0
          ? claim.receiptUrls
          : claim.receiptUrl
            ? [claim.receiptUrl]
            : [];
      return NextResponse.json({ claimId: claim.id, receiptUrl: claim.receiptUrl, receiptUrls });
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
      await AutoExpenseService.syncAutoExpensesForTodayAndYesterday();
      // Same for auto commission on jobs completed/edited in that window.
      await AutoExpenseService.syncCommissionForRecentJobs();
      const QUEUE_CAP = 500;
      const technicianFilter = searchParams.get("technicianId") || undefined;
      const rows = await prisma.jobExpenseClaim.findMany({
        where: {
          status: { in: ["pending", "partially_paid"] },
          ...(technicianFilter ? { technicianId: technicianFilter } : {}),
        },
        orderBy: { createdAt: "asc" },
        take: QUEUE_CAP + 1,
        select: {
          id: true,
          jobId: true,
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
      for (const jid of [...new Set(pageRows.map((c) => c.jobId).filter(Boolean))] as string[]) {
        clearanceByJob.set(jid, await JobsService.getJobStockClearance(jid));
      }

      const claims = pageRows.map((c) => {
        const receiptCount =
          c.receiptUrls && c.receiptUrls.length > 0
            ? c.receiptUrls.length
            : c.receiptUrl
              ? 1
              : 0;
        return {
          id: c.id,
          jobId: c.jobId,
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

      return NextResponse.json({
        queue: claims,
        summary: {
          pendingCount: claims.length,
          pendingTotal: Math.round(claims.reduce((s, c) => s + c.remainingAmount, 0) * 100) / 100,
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
    const claims = await prisma.jobExpenseClaim.findMany({
      where: {
        ...claimDateFilter,
        ...(technicianFilter ? { technicianId: technicianFilter } : {}),
      },
      include: {
        job: {
          include: {
            customer: true,
            assignedTechnician: true,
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
    for (const jid of [...new Set(claims.map((c) => c.jobId).filter(Boolean))] as string[]) {
      clearanceByJob.set(jid, await JobsService.getJobStockClearance(jid));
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

        if (day) {
          jobsWhere.AND = [
            {
              OR: [
                { createdAt: { gte: day.start, lt: day.end } },
                { finalizedAt: { gte: day.start, lt: day.end } },
                { statusHistory: { some: { changedAt: { gte: day.start, lt: day.end } } } },
                { status: { in: ["InProgress", "Assigned", "Accepted", "Paused", "CompletedPendingVerification"] } },
                { expenseClaims: { some: { technicianId: tech.id, createdAt: { gte: day.start, lt: day.end } } } },
              ],
            },
          ];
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
        const totalClaimed = techClaims.reduce((s, c) => s + c.amount, 0);
        const totalPending = techClaims
          .filter((c) => c.status === "pending" || c.status === "partially_paid")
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
          .filter((c) => c.status === "pending" || c.status === "partially_paid")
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
          totalPaid,
          hasPending: totalPending > 0,
          hasPartial,
          isAllCleared: totalPending === 0 && totalClaimed > 0,
          claimsCount: techClaims.length,
          commissionClaimsCount: commissionClaims.length,
          commissionTotalClaimed,
          commissionTotalPending,
          commissionTotalPaid,
          claims: techClaims.map((c) => ({
            id: c.id,
            jobId: c.jobId,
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
    const grandPaid = activeTechnicians.reduce((s, t) => s + t.totalPaid, 0);
    const techniciansWithPending = activeTechnicians.filter((t) => t.totalPending > 0).length;

    return NextResponse.json({
      date: day ? day.value : "all",
      isAllDates,
      summary: {
        totalClaimed: grandClaimed,
        totalPending: grandPending,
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
    return apiErrorResponse(err, "GET /api/jobs/expenses");
  }
}

export async function POST(req: NextRequest) {
  // Paying out money: same permission as the job-level clear_expense action (jobs.collect_payment).
  const gate = await requireJobsPermission(req, "jobs.collect_payment");
  if (gate.error) return gate.error;

  try {
    const body = await req.json();
    const { action, claimId, jobId, technicianId, amountToPay, disbursingAccountCode, paymentNotes, claimPayments } = body;
    const actorName = gate.actor.name || "Accountant";

    if (action === "clear_claim" && claimId) {
      // jobId comes from the caller for job-linked claims; an
      // unallocated claim (jobId NULL) is cleared with jobId null —
      // JobsService validates the claim's own job link either way.
      const result = await JobsService.clearExpense(
        jobId ?? null,
        claimId,
        actorName,
        disbursingAccountCode,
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
      const result = await JobsService.clearJobExpenses(
        jobId,
        actorName,
        disbursingAccountCode,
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
      const pendingClaims = await prisma.jobExpenseClaim.findMany({
        where: {
          technicianId,
          status: { in: ["pending", "partially_paid"] },
          ...(day ? { createdAt: { gte: day.start, lt: day.end } } : {}),
        },
        include: { job: true },
        orderBy: { createdAt: "asc" },
      });

      // Claims can only be cleared if the underlying job is completed —
      // except unallocated claims (jobId NULL), which have no job and
      // are attendance-based, so they are clearable directly.
      const completedClaims = pendingClaims.filter(
        (c) => c.jobId == null || isJobCompleted(c.job)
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

      if (eligibleClaims.length === 0) {
        return NextResponse.json(
          {
            error: pendingClaims.length > 0
              ? "Cannot clear expenses: the associated work order(s) must be completed by the technician first."
              : "No pending expense claims to clear for this technician",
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

      // Disburse across technician's eligible pending claims in sequence
      const clearedClaims = [];
      for (const claim of eligibleClaims) {
        if (remainingFund <= 0) break;
        const payThis = Math.min(remainingFund, JobsService.claimRemaining(claim));
        const updated = await JobsService.clearExpense(
          claim.jobId,
          claim.id,
          actorName,
          disbursingAccountCode,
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
        select: { id: true, jobId: true, amount: true, paidAmount: true, status: true, createdAt: true },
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
          await JobsService.clearExpense(
            claim.jobId,
            claim.id,
            actorName,
            disbursingAccountCode,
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

    return NextResponse.json(
      { error: "Invalid action or missing required parameters" },
      { status: 400 }
    );
  } catch (err: any) {
    return apiErrorResponse(err, "POST /api/jobs/expenses");
  }
}
