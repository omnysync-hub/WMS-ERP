export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission, actorHasPermission } from "@/lib/auth/erpActor";
import { prisma } from "@/lib/prisma";
import { validateReceiptPhotos } from "@/lib/receiptUrl";
import { pktDateString } from "@/lib/pktTime";
import { AutoExpenseService } from "@/lib/services/AutoExpenseService";
import { withClientIdempotency } from "@/lib/idempotency";
import { readJsonBodyLimited } from "@/lib/requestBody";

/**
 * Module 12 §12 (client meeting 2026-12-24): adding a field expense
 * ON BEHALF of a technician is Head Accounts only (admin excepted).
 * The technician's own mobile filing keeps jobs.expense_claim. Until
 * permissions.ts gains jobs.expense_claim_on_behalf (proposed in the
 * build report), the head_accounts role itself passes; an explicit
 * per-user override of false on that key still revokes.
 */
function canAddExpenseOnBehalf(actor: { role: string; overrides?: Record<string, boolean> }): boolean {
  if (actor.overrides?.["jobs.expense_claim_on_behalf"] === false) return false;
  if (actorHasPermission(actor as any, "jobs.expense_claim_on_behalf")) return true;
  const role = (actor.role || "").toLowerCase();
  return role === "head_accounts" || role === "admin";
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  // Client-supplied idempotency (Jobs QA 2026-12-14): the mobile expense
  // route already honoured Idempotency-Key; this desk route did not, so a
  // retried submit created two claims. Same wrapper, job-scoped endpoint.
  const { id } = await context.params;
  // Authenticate before any replay (see POST /api/jobs).
  const gate = await requireJobsPermission(req, "jobs.expense_claim");
  if (gate.error && !canAddExpenseOnBehalf(gate.actor)) return gate.error;
  return withClientIdempotency(req, `POST /api/jobs/${id}/expense`, gate.actor.id || null, () =>
    postJobExpense(req, context)
  );
}

async function postJobExpense(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const params = await context.params;
  const gate = await requireJobsPermission(req, "jobs.expense_claim");
  if (gate.error && !canAddExpenseOnBehalf(gate.actor)) return gate.error;
  try {
    const parsed = await readJsonBodyLimited(req);
    if (parsed.error) return parsed.error;
    const body = parsed.body;
    const { technicianId, amount, note, receiptUrl, receiptUrls, category } = body;
    // Verified mobile technician: file strictly as self
    const isMobileTechnician =
      (req.headers.get("authorization") || "").startsWith("Bearer ") &&
      gate.actor.role === "technician";
    const techId =
      isMobileTechnician ? gate.actor.id : technicianId;
    if (!techId) {
      return NextResponse.json({ error: "technicianId required" }, { status: 400 });
    }
    // On-behalf filing (anyone who is not the technician filing for
    // himself from the app) is Head Accounts only — the accountant's
    // jobs.expense_claim no longer opens this door.
    if (!isMobileTechnician && !canAddExpenseOnBehalf(gate.actor)) {
      return NextResponse.json(
        {
          error:
            "Only Head Accounts can add a field expense for a technician. " +
            "Ask Head Accounts to file it, or have the technician file it from the app.",
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      );
    }
    const numericAmount = Number(amount);
    const cleanNote = typeof note === "string" ? note.trim() : "";
    const cleanCategory = typeof category === "string" ? category.trim().toUpperCase() : "";
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return NextResponse.json({ error: "Expense amount must be greater than zero" }, { status: 400 });
    }
    if (numericAmount > 1_000_000) {
      return NextResponse.json({ error: "Expense amount exceeds the PKR 1,000,000 limit" }, { status: 400 });
    }
    const amountInCents = numericAmount * 100;
    if (Math.abs(amountInCents - Math.round(amountInCents)) > 1e-8) {
      return NextResponse.json({ error: "Expense amount can have at most two decimal places" }, { status: 400 });
    }
    if (cleanNote.length > 200) {
      return NextResponse.json({ error: "Expense note cannot exceed 200 characters" }, { status: 400 });
    }
    const settings = await prisma.companySettings.findFirst({ select: { expenseCategories: true } });
    const configuredCategories = Array.isArray(settings?.expenseCategories) ? settings.expenseCategories as Array<{ code?: string; active?: boolean }> : [];
    if (!cleanCategory || !configuredCategories.some((item) => item.active !== false && String(item.code || "").toUpperCase() === cleanCategory)) {
      return NextResponse.json({ error: "Select an active expense category configured in Accounting Onboarding." }, { status: 400 });
    }

    // Accept the multi-photo set (receiptUrls) or the legacy single
    // receiptUrl; the claim stores the full set plus the primary photo.
    const receipt = validateReceiptPhotos(receiptUrls ?? receiptUrl);
    if (!receipt.ok) {
      return NextResponse.json({ error: receipt.error }, { status: 400 });
    }

    // Every claim (mobile or ERP-entered on a technician's behalf) must be for a job that
    // technician is actually assigned to.
    {
      const assignedJob = await prisma.job.findFirst({
        where: {
          id: params.id,
          OR: [
            { assignedTechnicianId: techId },
            {
              assignments: {
                some: { technicianId: techId, status: { not: "Removed" } },
              },
            },
          ],
        },
        select: { id: true },
      });
      if (!assignedJob) {
        return NextResponse.json(
          {
            error: isMobileTechnician
              ? "You can only log expenses for jobs assigned to you"
              : "This technician is not assigned to this job",
            code: "PERMISSION_DENIED",
          },
          { status: 403 }
        );
      }
    }

    // Manual replacement of auto food/petrol — the SAME rules the mobile
    // route enforces (audit fix, 2026-12-01: this desk route previously
    // skipped both, so a desk-entered Food/Fuel claim could be paid on
    // top of an already-paid auto expense for the same day). A manual
    // Food/Fuel claim for today replaces today's auto amount; if the
    // auto money already moved (paid or hisaab-accrued), refuse.
    const expenseDay = pktDateString(new Date());
    const autoCategory =
      cleanCategory === "FOOD" ? "Food" : cleanCategory === "FUEL" ? "Fuel" : null;
    if (autoCategory) {
      const block = await AutoExpenseService.manualReplacementBlock(
        techId,
        expenseDay,
        autoCategory
      );
      if (block) {
        const label = autoCategory === "Food" ? "Food" : "Petrol";
        return NextResponse.json(
          {
            error: block.manual
              ? `${label} for ${expenseDay} was already claimed manually (Rs ${block.amount}). One ${label} claim per day — adjust the existing claim instead of filing another.`
              : `${label} for ${expenseDay} was already paid as an auto expense (Rs ${block.amount}). Ask the accountant to adjust it.`,
          },
          { status: 409 }
        );
      }
    }

    // Late-adjustment path (FIX-ALL #4a): a claim filed against an
    // already-FINALIZED/Verified job is a late adjustment — it is labelled
    // as such and stays unpayable until a manager approves it
    // (JobsService.approveLateExpenseClaim). Clearance then posts GL with
    // the same per-category mapping as a normal claim.
    const jobState = await prisma.job.findUnique({
      where: { id: params.id },
      select: { status: true, finalizedAt: true, jobNumber: true },
    });
    if (!jobState) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }
    // Job-status gate (deep audit 2026-12-16, expenses M2): claims
    // could be filed on Cancelled/Closed jobs; a Closed-job claim
    // skipped late approval and cleared immediately.
    if (["Cancelled", "Canceled", "TechnicianReassigned"].includes(jobState.status)) {
      return NextResponse.json(
        {
          error: `Job ${jobState.jobNumber} is ${jobState.status}; expense claims cannot be filed on it.`,
        },
        { status: 400 }
      );
    }
    const isLateAdjustment = Boolean(
      jobState.finalizedAt ||
        jobState.status === "Finalized" ||
        jobState.status === "Verified" ||
        jobState.status === "Closed"
    );

    const claim = await prisma.$transaction(async (tx) => {
      if (autoCategory) {
        await tx.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtext($1))`,
          `manual_expense:${techId}:${expenseDay}:${autoCategory}`
        );
        const dup = await tx.jobExpenseClaim.findFirst({
          where: {
            technicianId: techId,
            source: null,
            category: { in: [autoCategory, autoCategory.toUpperCase()] },
            expenseDate: expenseDay,
            status: { in: ["pending", "partially_paid", "paid"] },
          },
          select: { id: true },
        });
        if (dup) {
          throw new Error(
            `${autoCategory === "Food" ? "Food" : "Petrol"} for ${expenseDay} was already claimed manually. One claim per day — adjust the existing claim.`
          );
        }
      }
      return tx.jobExpenseClaim.create({
      data: {
        jobId: params.id,
        technicianId: techId,
        amount: numericAmount,
        note: isLateAdjustment
          ? `[Late adjustment — job already finalized] ${cleanNote || "Job expense"}`
          : cleanNote || "Job expense",
        category: cleanCategory,
        receiptUrl: receipt.values[0] || null,
        receiptUrls: receipt.values,
        status: "pending",
        lateAdjustment: isLateAdjustment,
        // Desk-entered claims belong to the day they are logged (PKT);
        // the stamp lets AutoExpenseService match them as manual
        // Food/Fuel replacements for that day's auto expenses.
        expenseDate: expenseDay,
      },
      });
    });

    if (autoCategory) {
      // Remove the pending auto rows this manual claim replaces, in the
      // same request, then reconcile the day as a backstop.
      await AutoExpenseService.applyManualReplacement(techId, expenseDay, autoCategory);
      await AutoExpenseService.syncAutoExpensesForDay(expenseDay);
    }

    return NextResponse.json(claim, { status: 201 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
