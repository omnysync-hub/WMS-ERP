export const dynamic = "force-dynamic";
import { loadExpenseCategoryAccounts } from "@/lib/expenseCategoryAccount";
import { NextRequest, NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/apiError";
import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";

import { requireJobsPermission } from "@/lib/auth/erpActor";
import { isJobCompleted } from "@/lib/jobStatus";
import { withClientIdempotency } from "@/lib/idempotency";

export async function GET(req: NextRequest) {
  try {
    const gate = await requireJobsPermission(req, [
      "jobs.collect_payment",
      "jobs.view_financials",
      "accounts.view_reports",
      "accounts.view_coa",
    ]);
    if (gate.error) return gate.error;

    // Jobs awaiting hisaab settlement. Accountant sees completed jobs
    // only (notebook 2026-12-27) — no AwaitingFeedback/in-progress work;
    // other hisaab roles keep the existing queue.
    const pendingJobs = await prisma.job.findMany({
      where: {
        status: {
          in:
            (gate.actor.role || "").toLowerCase() === "accountant"
              ? ["CompletedPendingVerification"]
              : ["CompletedPendingVerification", "AwaitingFeedback"],
        },
      },
      include: {
        customer: true,
        assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } },
        items: true,
        expenseClaims: {
          where: { status: { in: ["pending", "partially_paid"] } },
        },
        stockReturns: {
          orderBy: { createdAt: "desc" },
        },
        // Technician field reports awaiting accountant confirmation (no GL yet)
        hisaabSettlements: {
          orderBy: { settledAt: "desc" },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // Client rule 2026-12-02: attach the leftover-stock clearance state so
    // the settlement UI can show claim clearance as blocked (with the
    // outstanding items) instead of failing only at submit. The POST below
    // enforces the same state server-side.
    const withStockClearance = await Promise.all(
      pendingJobs.map(async (j) => ({
        ...j,
        stockClearance: await JobsService.getJobStockClearance(j.id),
        // So the hisaab screen's Report Misplaced Item drawer can also
        // collect payment for items already reported misplaced unpaid.
        misplacedReports: await JobsService.getMisplacedReports(j.id),
      }))
    );

    return NextResponse.json(withStockClearance);
  } catch (err: any) {
    return apiErrorResponse(err, "GET /api/hisaab");
  }
}

import { JobsService, isFieldReportedSettlement } from "@/lib/services/JobsService";
import { SubLedgerService } from "@/lib/services/SubLedgerService";
import { TaxSettingsService } from "@/lib/tax/TaxSettingsService";

// Client-supplied idempotency (FIX-ALL #7): a settlement POST carrying an
// Idempotency-Key header replays its original result instead of settling
// twice.
export async function POST(req: NextRequest) {
  // Authenticate before any idempotent replay and bind the key to
  // this actor (deep audit 2026-12-16, jobs J-05).
  const gate = await requireJobsPermission(req, "jobs.collect_payment");
  if (gate.error) return gate.error;
  return withClientIdempotency(req, "POST /api/hisaab:settle", gate.actor.id || null, () =>
    postHisaab(req)
  );
}

async function postHisaab(req: NextRequest) {
  const gate = await requireJobsPermission(req, "jobs.collect_payment");
  if (gate.error) return gate.error;
  try {
    const body = await req.json();
    const {
      jobId,
      technicianId,
      amountExpected,
      amountCollected,
      nextVisitDate,
      paidExpenseClaimIds = [],
      pendingExpenseClaimIds = [],
      disbursingAccountCode,
      partialPayoutAmount,
      // OBS-1 (2026-12-02): optional per-claim pay-now amounts
      // [{ claimId, amount }] — amount 0 / absent skips the claim.
      claimPayments = [],
      adhocExpenses = [], // Verbal expenses written down by accountant [{ amount, note }]
      paymentMeans = "cash",
      finalizeAndLock = false,
    } = body;
    // Settler identity is the authenticated actor, never the request
    // body (deep audit 2026-12-16, expenses H5): body.settledBy let
    // the settler spoof any name into settlement/audit records and
    // self-approve late adhoc claims under that name.
    const settledBy = gate.actor.name || "Accountant";

    if (finalizeAndLock) {
      // Check before any mutation so a denied finalize doesn't leave a half-done hisaab
      const finGate = await requireJobsPermission(req, "jobs.finalize");
      if (finGate.error) return finGate.error;
    }
    if (!jobId) {
      return NextResponse.json({ error: "jobId required" }, { status: 400 });
    }
    if (!technicianId || typeof technicianId !== "string") {
      return NextResponse.json(
        { error: "technicianId required — a hisaab settlement is for one named technician." },
        { status: 400 }
      );
    }
    // Money inputs are validated before anything is created (H1/H5/M6):
    // negative collected used to store a negative settlement, and a
    // negative/zero/NaN partial payout paid every claim in full.
    if (
      amountCollected !== undefined &&
      amountCollected !== null &&
      amountCollected !== "" &&
      (!Number.isFinite(Number(amountCollected)) || Number(amountCollected) < 0)
    ) {
      return NextResponse.json(
        { error: "Amount collected must be a valid amount of 0 or more." },
        { status: 400 }
      );
    }
    if (
      partialPayoutAmount !== undefined &&
      partialPayoutAmount !== null &&
      partialPayoutAmount !== ""
    ) {
      try {
        JobsService.assertPayNowAmount(Number(partialPayoutAmount));
      } catch (err: any) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
    }
    if (!Array.isArray(paidExpenseClaimIds) || !Array.isArray(pendingExpenseClaimIds)) {
      return NextResponse.json(
        { error: "paidExpenseClaimIds and pendingExpenseClaimIds must be lists." },
        { status: 400 }
      );
    }
    if (!Array.isArray(adhocExpenses) || adhocExpenses.length > 20) {
      return NextResponse.json(
        { error: "adhocExpenses must be a list of at most 20 expenses." },
        { status: 400 }
      );
    }
    for (const adhoc of adhocExpenses) {
      const amt = Number(adhoc?.amount);
      if (!Number.isFinite(amt) || amt <= 0 || amt > 1_000_000) {
        return NextResponse.json(
          { error: "Each verbal (adhoc) expense must be between PKR 0.01 and PKR 1,000,000." },
          { status: 400 }
        );
      }
      if (Math.abs(amt * 100 - Math.round(amt * 100)) > 1e-8) {
        return NextResponse.json(
          { error: "Verbal expense amounts can have at most two decimal places." },
          { status: 400 }
        );
      }
      if (typeof adhoc?.note === "string" && adhoc.note.length > 200) {
        return NextResponse.json(
          { error: "Verbal expense note cannot exceed 200 characters." },
          { status: 400 }
        );
      }
    }

    // FOC and office-collected jobs: technician owes nothing — expected 0, no field collection allowed.
    const jobBilling = await prisma.job.findUnique({
      where: { id: jobId },
      select: { isFoc: true, paymentCollectionMode: true, jobNumber: true, customerId: true, status: true, finalizedAt: true, verifiedAt: true, assignedTechnicianId: true },
    });
    if (!jobBilling) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }
    // Accountant notebook scope is completed-only on POST too
    // (pass5-02 P5-4: GET hid AwaitingFeedback but a direct POST
    // settled it). Other hisaab roles keep the existing queue.
    if (
      (gate.actor.role || "").toLowerCase() === "accountant" &&
      !["CompletedPendingVerification", "Finalized", "Verified"].includes(jobBilling.status)
    ) {
      return NextResponse.json(
        {
          error: `Job ${jobBilling.jobNumber} is ${jobBilling.status}. The accountant hisaab covers completed jobs only; this job appears once field work finishes and feedback is recorded.`,
          code: "ACCOUNTANT_COMPLETED_ONLY",
        },
        { status: 403 }
      );
    }
    if (!isJobCompleted(jobBilling)) {
      return NextResponse.json(
        { error: `Job ${jobBilling.jobNumber} must be completed before expenses or collections can be settled.` },
        { status: 400 }
      );
    }
    // The named technician must actually be on this job (expenses
    // M6): an unvalidated technicianId paid claims first and failed
    // on the technician-ledger write after the settlement committed.
    if (technicianId !== jobBilling.assignedTechnicianId) {
      const assignment = await prisma.jobAssignment.findFirst({
        where: { jobId, technicianId, status: { not: "Removed" } },
        select: { id: true },
      });
      if (!assignment) {
        return NextResponse.json(
          { error: "The named technician is not assigned to this job." },
          { status: 400 }
        );
      }
    }
    // Claim ids must belong to this job + technician (M6): foreign
    // ids were silently ignored while the response reported success
    // and counted them as paid.
    const namedClaimIds = [...paidExpenseClaimIds, ...pendingExpenseClaimIds].filter(
      (id: any) => typeof id === "string" && id
    );
    if (namedClaimIds.length > 0) {
      const ownedClaims = await prisma.jobExpenseClaim.findMany({
        where: { id: { in: namedClaimIds }, jobId, technicianId },
        select: { id: true },
      });
      if (ownedClaims.length !== new Set(namedClaimIds).size) {
        return NextResponse.json(
          { error: "One or more expense claims do not belong to this job and technician." },
          { status: 400 }
        );
      }
    }
    // Late-adjustment claims (filed after the job was finalized, FIX-ALL
    // #4a) cannot be paid OR accrued at hisaab until a manager approves
    // them — checked before anything is created or posted.
    const requestedClaimIds = [...(paidExpenseClaimIds || []), ...(pendingExpenseClaimIds || [])];
    if (requestedClaimIds.length > 0) {
      const unapprovedLate = await prisma.jobExpenseClaim.findMany({
        where: { id: { in: requestedClaimIds }, lateAdjustment: true, approvedAt: null, status: { in: ["pending", "partially_paid"] } },
        select: { id: true, amount: true },
      });
      if (unapprovedLate.length > 0) {
        return NextResponse.json(
          {
            error: `${unapprovedLate.length} late-adjustment claim(s) are awaiting manager approval and cannot be settled yet. Approve them first.`,
            code: "LATE_CLAIM_UNAPPROVED",
          },
          { status: 400 }
        );
      }
    }

    // Client rule 2026-12-02, widened 2026-12-24 (module 10): inventory
    // not returned blocks the WHOLE hisaab — cash-only settlements and
    // finalize-and-lock included, not just claim clearance — until the
    // stock is returned or reported misplaced AND the misplaced payment
    // is collected (clearance credits paid misplaced quantity only).
    {
      const stockClearance = await JobsService.getJobStockClearance(jobId);
      if (stockClearance.blocked) {
        return NextResponse.json(
          {
            error: JobsService.stockClearanceBlockMessage(jobBilling.jobNumber, stockClearance.outstanding),
            code: "STOCK_NOT_RETURNED",
            stockClearance,
          },
          { status: 400 }
        );
      }
    }

    const techCollects = JobsService.technicianCollectsPayment(jobBilling);
    if (!techCollects && (Number(amountCollected) || 0) > 0) {
      return NextResponse.json(
        {
          error: jobBilling.isFoc
            ? `Job ${jobBilling.jobNumber} is FOC: the technician collects nothing (customer/company payment is recorded separately).`
            : `Job ${jobBilling.jobNumber} is office-collected: record the customer receipt in Accounts, not in technician hisaab.`,
        },
        { status: 400 }
      );
    }

    const collected = techCollects ? Number(amountCollected) || 0 : 0;
    // Expected is computed SERVER-SIDE with exactly completeJob's formula
    // (computeJobTotals + the job's tax resolution, tax-inclusive). The
    // client-supplied amountExpected was trusted before — and the hisaab
    // page computes it WITHOUT tax — so settlements systematically recorded
    // a shortfall (balanceDue) against the tax-inclusive amount the
    // technician actually collected.
    let expected = 0;
    if (techCollects) {
      const jobForExpected = await prisma.job.findUnique({
        where: { id: jobId },
        include: { items: true },
      });
      if (jobForExpected) {
        const t = JobsService.computeJobTotals(jobForExpected as any);
        expected = (await TaxSettingsService.forJob(jobForExpected as any, t.gross, t.discount)).total;
      }
    }
    if (techCollects && collected > expected + 0.005) {
      return NextResponse.json(
        {
          error: `Amount collected (PKR ${collected.toLocaleString()}) exceeds the amount due on Job ${jobBilling.jobNumber} (PKR ${expected.toLocaleString()}). Record any excess separately through Accounts.`,
        },
        { status: 400 }
      );
    }
    const isFull = collected >= expected;
    const balanceDue = Math.max(0, expected - collected);

    // 1. Verbal/adhoc expenses told to the accountant. On an
    // already-FINALIZED job these are late adjustments (FIX-ALL #4a)
    // and need MANAGER approval before they can be paid (deep audit
    // 2026-12-16, expenses H5): the settler used to approve their own
    // late claim in the same request (approvedBy = body settledBy).
    // A late adhoc expense is therefore refused here — file it as a
    // claim, get it approved, then settle — instead of being created
    // pre-approved. Non-late adhoc claims are created below, after
    // the payout plan/funds check inputs are known, and are removed
    // again if planning fails so a retry cannot duplicate them.
    const adhocIsLate = Boolean(
      jobBilling.finalizedAt ||
        jobBilling.status === "Finalized" ||
        jobBilling.status === "Verified" ||
        jobBilling.status === "Closed"
    );
    if (adhocExpenses.length > 0 && adhocIsLate) {
      return NextResponse.json(
        {
          error:
            "This job is already finalized, so a verbal expense is a late adjustment: file it as an expense claim and get manager approval before settling it. It cannot be approved and paid in the same hisaab.",
          code: "LATE_CLAIM_UNAPPROVED",
        },
        { status: 400 }
      );
    }
    const createdAdhocClaimIds: string[] = [];
    if (adhocExpenses.length > 0) {
      for (const adhoc of adhocExpenses) {
        const claim = await prisma.jobExpenseClaim.create({
          data: {
            jobId,
            technicianId,
            amount: Math.round(Number(adhoc.amount) * 100) / 100,
            note: `[Verbal Field Expense] ${typeof adhoc.note === "string" && adhoc.note.trim() ? adhoc.note.trim() : "Ad-hoc expense reported at settlement"}`,
            category:
              typeof adhoc.category === "string" && adhoc.category.trim()
                ? adhoc.category.trim().slice(0, 60)
                : "Other",
            status: "pending",
            lateAdjustment: false,
            approvedBy: null,
            approvedAt: null,
          },
        });
        createdAdhocClaimIds.push(claim.id);
      }
    }

    // Combine any paid claims + adhoc claims selected for payment
    const allClaimsToPay = [...paidExpenseClaimIds, ...createdAdhocClaimIds];

    // ── OBS-1 (2026-12-02): payout plan + FUNDS CHECK FIRST ──────────────
    // The payout plan (which claims, how much each, out of which account)
    // is computed and the disbursing account's funds are validated BEFORE
    // the settlement transaction below posts anything. Previously the
    // settlement + collection GL committed first and a payout-leg funds
    // failure surfaced afterwards — the settlement was already posted and
    // re-submitting "completed" it. Now an insufficient-funds request is
    // refused up front with the shortfall named, and NOTHING posts.
    let payoutPlan: Map<string, number> | null = null;
    let plannedDisbursingAccount: any = null;
    let plannedTotalPayout = 0;
    if (allClaimsToPay.length > 0) {
      // Only THIS job's + technician's PAYABLE claims can be paid by this
      // settlement (audit fix, 2026-12-01, extended to partially_paid).
      const payableClaims = await prisma.jobExpenseClaim.findMany({
        where: {
          id: { in: allClaimsToPay },
          status: { in: ["pending", "partially_paid"] },
          jobId,
          ...(technicianId ? { technicianId } : {}),
        },
        orderBy: { createdAt: "asc" },
      });
      if (payableClaims.length > 0) {
        let stage = "plan";
        try {
          const perClaim = new Map<string, number>();
          if (Array.isArray(claimPayments)) {
            for (const cp of claimPayments) {
              if (cp && cp.claimId) perClaim.set(String(cp.claimId), Number(cp.amount));
            }
          }
          const planRows =
            perClaim.size > 0
              ? JobsService.planClaimPayments(payableClaims, undefined, Object.fromEntries(perClaim))
              : JobsService.planClaimPayments(
                  payableClaims,
                  partialPayoutAmount !== undefined && partialPayoutAmount !== null && partialPayoutAmount !== ""
                    ? Number(partialPayoutAmount)
                    : undefined,
                  undefined
                );
          payoutPlan = new Map(planRows.map((p) => [p.claimId, p.amount]));
          plannedTotalPayout = Math.round([...payoutPlan.values()].reduce((s, a) => s + a, 0) * 100) / 100;
          if (plannedTotalPayout > 0) {
            stage = "accounts";
            // Default: paid out of the technician's field collection (Cr 11105). If he collected nothing,
            // the office pays him from petty cash (expense_reimbursement_disbursing) instead.
            plannedDisbursingAccount = disbursingAccountCode
              ? await AccountsPostingService.getCashBankAccountByCode(disbursingAccountCode)
              : await AccountMappingService.resolveAccount({
                  transactionType: collected > 0 ? "tech_expense_settlement_vault" : "expense_reimbursement_disbursing",
                });
            stage = "funds";
            await AccountsPostingService.assertSufficientFunds(plannedDisbursingAccount, plannedTotalPayout);
          }
        } catch (planErr: any) {
          // Nothing has posted yet. Remove the adhoc claims this request
          // just created so a corrected re-submit does not duplicate them.
          if (createdAdhocClaimIds.length > 0) {
            await prisma.jobExpenseClaim.deleteMany({ where: { id: { in: createdAdhocClaimIds } } });
          }
          if (planErr?.code === "INSUFFICIENT_FUNDS" || stage === "plan") {
            return NextResponse.json(
              { error: planErr.message, ...(planErr?.code ? { code: planErr.code } : {}) },
              { status: 400 }
            );
          }
          throw planErr;
        }
      }
    }

    // 2+3. Settlement + customer-collection GL, in ONE transaction.
    // If the technician already reported a field collection at completeJob, that row is
    // CONFIRMED/CONSUMED here (updated in place, status -> posted) instead of creating a
    // second settlement, and GL is synced to the confirmed amount exactly once (delta-only).
    // Field collection -> 11105 Cash with Technician (surrendered to the vault after expenses, step 4b).
    const cashAccount = collected > 0
      ? await AccountMappingService.resolveAccount({ transactionType: "settlement_collection_vault" })
      : null;
    const meansLabel = paymentMeans ? `via ${String(paymentMeans).toUpperCase()}` : "in cash";

    const settlement = await prisma.$transaction(async (tx) => {
      const fieldReports = (
        await tx.hisaabSettlement.findMany({
          where: { jobId, ...(technicianId ? { technicianId } : {}) },
          orderBy: { settledAt: "desc" },
        })
      ).filter(isFieldReportedSettlement);

      let saved;
      if (fieldReports.length > 0) {
        const [primary, ...extra] = fieldReports;
        saved = await tx.hisaabSettlement.update({
          where: { id: primary.id },
          data: {
            amountExpected: expected,
            amountCollected: collected,
            isFull,
            balanceDue,
            nextVisitDate: nextVisitDate ? new Date(nextVisitDate) : null,
            settledBy: `${settledBy} (confirmed field report)`,
            accountantNotes: [
              primary.accountantNotes,
              `Field-reported PKR ${primary.amountCollected.toLocaleString()} by technician; accountant confirmed PKR ${collected.toLocaleString()} ${meansLabel}.`,
            ]
              .filter(Boolean)
              .join(" | "),
            status: "posted",
          },
        });
        // Any further duplicate field reports are folded in (excluded from totals)
        if (extra.length > 0) {
          await tx.hisaabSettlement.updateMany({
            where: { id: { in: extra.map((e) => e.id) } },
            data: { status: "superseded", accountantNotes: `Superseded by settlement ${primary.id}` },
          });
        }
      } else {
        // Replay guard: a settlement for this job+technician may already
        // exist as "posted" — created by an earlier identical POST (its
        // settledBy is the accountant's name, so it is NOT a field report
        // and the filter above misses it). Creating a second row here made
        // syncSettlementCollectionGL post the FULL collection GL again
        // under the new settlement's id. Update the existing row in place;
        // the GL sync below is delta-only, so a replay posts nothing twice.
        const existingPosted = await tx.hisaabSettlement.findFirst({
          where: { jobId, ...(technicianId ? { technicianId } : {}), status: "posted" },
          orderBy: { settledAt: "desc" },
        });
        if (existingPosted) {
          saved = await tx.hisaabSettlement.update({
            where: { id: existingPosted.id },
            data: {
              amountExpected: expected,
              amountCollected: collected,
              isFull,
              balanceDue,
              nextVisitDate: nextVisitDate ? new Date(nextVisitDate) : null,
              settledBy: `${settledBy} (re-confirmed)`,
              accountantNotes: [
                existingPosted.accountantNotes,
                `Hisaab re-submitted: accountant confirmed PKR ${collected.toLocaleString()} ${meansLabel}.`,
              ]
                .filter(Boolean)
                .join(" | "),
              status: "posted",
            },
          });
        } else {
          saved = await tx.hisaabSettlement.create({
            data: {
              jobId,
              technicianId,
              amountExpected: expected,
              amountCollected: collected,
              isFull,
              balanceDue,
              nextVisitDate: nextVisitDate ? new Date(nextVisitDate) : null,
              settledBy,
              status: "posted",
            },
          });
        }
      }

      if (cashAccount) {
        // Invoiced job -> Cr AR; not invoiced yet -> Cr 21105 Customer Advances.
        const creditSide = await JobsService.collectionCreditAccount(tx, jobId);
        const gl = await JobsService.syncSettlementCollectionGL(tx, {
          settlementId: saved.id,
          targetAmount: collected,
          vaultAccountId: cashAccount.id,
          receivableAccountId: creditSide.account.id,
          memo: `Field collection ${meansLabel} from customer on Job (Settled by ${settledBy})`,
          postedBy: settledBy,
          refType: "settlement_collection",
          customerId: jobBilling.isFoc ? null : jobBilling.customerId,
        });
        // Keep the customer's sub-ledger in step with the AR credit just posted (delta only).
        if (gl.delta !== 0 && jobBilling.customerId && !jobBilling.isFoc) {
          await SubLedgerService.recordCustomerEntry({
            customerId: jobBilling.customerId,
            entryType: creditSide.isAdvance ? "advance" : "payment",
            documentNumber: `REC-${jobBilling.jobNumber}`,
            debit: gl.delta < 0 ? Math.abs(gl.delta) : 0,
            credit: gl.delta > 0 ? gl.delta : 0,
            notes: `Field collection confirmed at hisaab for Job ${jobBilling.jobNumber}`,
            journalEntryId: gl.journalEntryId || undefined,
            tx,
          });
        }
      }
      return saved;
    }, { maxWait: 10000, timeout: 30000 });

    // Audit trail: a hisaab confirmation moves collection GL, yet this POST
    // previously wrote no status-history/audit entry at all — the money
    // trail existed only inside the journal. Record it like every other
    // money-moving job action.
    await JobsService.logStatusChange(jobId, jobBilling.status, jobBilling.status, settledBy, {
      action: "hisaab_settlement_confirmed",
      settlementId: settlement.id,
      technicianId: technicianId || null,
      amountExpected: expected,
      amountCollected: collected,
      balanceDue,
      claimsPaid: allClaimsToPay.length,
      claimsCarriedForward: pendingExpenseClaimIds.length,
    });

    // 4. Handle Expense Reimbursements & Partial Payouts — INSTALMENTS
    // (OBS-1, 2026-12-02). The plan was computed and funds-checked before
    // the settlement posted (see above). Each claim is paid on its own
    // row: paidAmount grows, the status moves pending → partially_paid →
    // paid, and every instalment gets a JobExpenseClaimPayment audit row.
    // No split rows are created any more. GL + payment rows + the
    // technician ledger entry commit together (all or nothing).
    if (payoutPlan && plannedTotalPayout > 0 && plannedDisbursingAccount) {
      const disbursingAccount = plannedDisbursingAccount;
      const expenseCostingAccount = await AccountMappingService.resolveAccount({ transactionType: "tech_expense_settlement_expense" });

      await prisma.$transaction(async (tx) => {
        // Each claim is posted to the account of ITS expense category (fuel, meals, ...).
        const categoryAccountFor = await loadExpenseCategoryAccounts(tx);
        const paidByAccount = new Map<string, number>();
        // Claims already expensed when carried forward (accruedAt) clear the 2100 payable instead.
        const accruedPayable = await AccountMappingService.resolveAccount({ transactionType: "tech_expense_settlement_payable", prismaClient: tx });
        const addPaid = (claimRow: { category: string | null; accruedAt?: Date | null }, amt: number) => {
          const acc = claimRow.accruedAt ? accruedPayable : categoryAccountFor(claimRow.category) || expenseCostingAccount;
          paidByAccount.set(acc.id, Math.round(((paidByAccount.get(acc.id) || 0) + amt) * 100) / 100);
        };

        // Fresh in-transaction read of the settlement's payable claims:
        // instalments are capped at the CURRENT remaining balance, so a
        // concurrent payment can never overpay a claim.
        const freshClaims = await tx.jobExpenseClaim.findMany({
          where: {
            id: { in: allClaimsToPay },
            status: { in: ["pending", "partially_paid"] },
            jobId,
            ...(technicianId ? { technicianId } : {}),
          },
          orderBy: { createdAt: "asc" },
        });
        const totalRemainingBefore = Math.round(freshClaims.reduce((s, c) => s + JobsService.claimRemaining(c), 0) * 100) / 100;
        const freshById = new Map(freshClaims.map((c) => [c.id, c]));
        const paymentRowIds: string[] = [];
        let actuallyDisbursed = 0;

        for (const [claimId, plannedAmount] of payoutPlan) {
          const claim = freshById.get(claimId);
          if (!claim) continue;
          const amt = Math.min(plannedAmount, JobsService.claimRemaining(claim));
          if (amt <= 0) continue;
          await JobsService.applyClaimInstalment(tx, claim, amt, {
            disbursingAccountName: disbursingAccount.name,
            disbursingAccountCode: disbursingAccount.code,
          });
          addPaid(claim, amt);
          const payment = await JobsService.recordClaimPayment(tx, {
            claimId: claim.id,
            amount: amt,
            disbursingAccount,
            paidBy: settledBy,
            settlementId: settlement.id,
          });
          paymentRowIds.push(payment.id);
          actuallyDisbursed = Math.round((actuallyDisbursed + amt) * 100) / 100;
        }

        // GL + ledger only for the amount actually disbursed now (the
        // remainder stays outstanding on the same claim rows).
        if (actuallyDisbursed > 0) {
          const remainingUnpaid = Math.max(0, Math.round((totalRemainingBefore - actuallyDisbursed) * 100) / 100);
          const journalEntry = await AccountsPostingService.post({
            memo: `Technician expense settlement: PKR ${actuallyDisbursed} disbursed via ${disbursingAccount.name}${remainingUnpaid > 0.005 ? ` (PKR ${remainingUnpaid} remains outstanding on the claims)` : ""}`,
            refType: "tech_expense_settlement",
            refId: settlement.id,
            postedBy: settledBy,
            // Auditor confirmation (expenses H4a): hisaab payouts
            // bypassed the auditor queue, which only listed
            // expense_reimbursement. Flagged like every other
            // disbursement voucher; the queue lists both refTypes.
            requiresApproval: true,
            approvalMode: "confirm",
            lines: [
              ...Array.from(paidByAccount.entries()).map(([accountId, amt]) => ({
                accountId,
                debit: amt,
                credit: 0,
                // Accrued instalments settle the 21103 payable for THIS
                // technician (the settlement is single-technician): tag
                // the line so the per-technician party balance reconciles.
                ...(accountId === accruedPayable.id && technicianId
                  ? { partyType: "technician", partyId: technicianId }
                  : {}),
              })),
              { accountId: disbursingAccount.id, debit: 0, credit: actuallyDisbursed },
            ],
            tx,
          });
          for (const pid of paymentRowIds) {
            await tx.jobExpenseClaimPayment.update({
              where: { id: pid },
              data: { journalEntryId: journalEntry.id },
            });
          }

          await tx.technicianLedgerEntry.create({
            data: {
              technicianId,
              type: "expense_paid",
              amount: actuallyDisbursed,
              refJobId: jobId,
              notes: `Expense reimbursement paid via ${disbursingAccount.name} (${disbursingAccount.code}) at settlement`,
            },
          });
        }
      });
    }

    // 5. Handle deferred pending expenses (carried into technician running balance).
    // The expense is recognised NOW: Dr expense category / Cr 2100 Technician Payable (party = technician).
    // The claim is marked accrued so a later clearance (or payroll) settles 2100 instead of expensing it twice.
    if (pendingExpenseClaimIds.length > 0) {
      // Scoped to this job + technician like the payment step above —
      // a claim id from another job/technician must not accrue here.
      const pendingClaims = await prisma.jobExpenseClaim.findMany({
        where: {
          id: { in: pendingExpenseClaimIds },
          status: { in: ["pending", "partially_paid"] },
          accruedAt: null,
          jobId,
          ...(technicianId ? { technicianId } : {}),
        },
      });
      const jobRef = await prisma.job.findUnique({ where: { id: jobId }, select: { jobNumber: true } });

      for (const claim of pendingClaims) {
        await prisma.$transaction(async (tx) => {
          // OBS-1 (2026-12-02): a partially-paid claim accrues only its
          // REMAINING balance — the instalment already paid was expensed
          // when it was paid, so accruing the full amount would expense
          // it twice. The fresh in-transaction read + conditional mark
          // keep the accrued amount equal to the remainder at this moment.
          const fresh = await tx.jobExpenseClaim.findUnique({ where: { id: claim.id } });
          if (!fresh || fresh.accruedAt || (fresh.status !== "pending" && fresh.status !== "partially_paid")) return;
          const accrueAmount = JobsService.claimRemaining(fresh);
          const marked = await tx.jobExpenseClaim.updateMany({
            where: { id: claim.id, status: { in: ["pending", "partially_paid"] }, accruedAt: null, paidAmount: fresh.paidAmount },
            data: { accruedAt: new Date() },
          });
          if (marked.count !== 1) return;
          const categoryAccountFor = await loadExpenseCategoryAccounts(tx);
          const fallback = await AccountMappingService.resolveAccount({ transactionType: "tech_expense_settlement_expense", prismaClient: tx });
          const payable = await AccountMappingService.resolveAccount({ transactionType: "tech_expense_settlement_payable", prismaClient: tx });
          const expenseAcc = categoryAccountFor(fresh.category) || fallback;
          if (accrueAmount > 0) {
            await AccountsPostingService.post({
              memo: `Technician expense carried forward to payroll (Job ${jobRef?.jobNumber || jobId}): ${fresh.note}`,
              refType: "tech_expense_accrual",
              refId: claim.id,
              postedBy: settledBy,
              idempotencyKey: `claim_accrue:${claim.id}`,
              lines: [
                { accountId: expenseAcc.id, debit: accrueAmount, credit: 0 },
                { accountId: payable.id, debit: 0, credit: accrueAmount, partyType: "technician", partyId: technicianId },
              ],
              tx,
            });
          }
          await tx.technicianLedgerEntry.create({
            data: {
              technicianId,
              type: "expense_owed",
              amount: accrueAmount,
              refJobId: jobId,
              notes: `Pending expense voucher carried forward: ${fresh.note}`,
            },
          });
        }, { maxWait: 10000, timeout: 30000 });
      }
    }

    // 4b. Surrender: what is left in 11105 Cash with Technician for this settlement (collection less
    // expenses paid out of it) is handed to the office vault: Dr 11101 / Cr 11105.
    if (collected > 0) {
      await prisma.$transaction(
        (tx) =>
          JobsService.sweepTechnicianCashToVault(tx, {
            settlementId: settlement.id,
            postedBy: settledBy,
            technicianId,
            memo: `Daily Hisaab: technician cash surrendered to vault for Job ${jobBilling.jobNumber}`,
          }),
        { maxWait: 10000, timeout: 30000 }
      );
    }

    // 6. Sync & Lock Record (if requested by accountant)
    let finalizedJob = null;
    if (finalizeAndLock) {
      finalizedJob = await JobsService.finalizeJob(jobId, settledBy);
    }

    return NextResponse.json({
      success: true,
      settlement,
      finalized: !!finalizeAndLock,
      job: finalizedJob,
    });
  } catch (err: any) {
    return apiErrorResponse(err, "POST /api/hisaab");
  }
}
