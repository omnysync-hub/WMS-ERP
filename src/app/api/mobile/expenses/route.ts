export const dynamic = "force-dynamic";

import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission } from "@/lib/auth/erpActor";
import { prisma } from "@/lib/prisma";
import { validateReceiptUrl, validateReceiptPhotos } from "@/lib/receiptUrl";
import { AutoExpenseService } from "@/lib/services/AutoExpenseService";
import { withClientIdempotency } from "@/lib/idempotency";

const EXPENSE_CATEGORIES = [
  "Food",
  "Fuel",
  // "Commission" exists for the two Tech Commission List rules that have
  // no structured source on a job — in-warranty (Rs 50) and out-of-warranty
  // (Rs 100) complaint commission — which technicians claim manually with
  // the complaint noted. Job-derived commission is auto-created instead.
  "Commission",
  "Parking & Tolls",
  "Transport",
  "Materials",
  "Lodging",
  "Communication",
  "Other",
] as const;

function pakistanDayRange(dateText?: unknown) {
  const value = typeof dateText === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dateText)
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

// Client-supplied idempotency (app audit E1, 2026-12-08): the field app
// sends a stable Idempotency-Key per expense row and re-sends the stored
// key when its offline queue drains — a replay returns the original
// result instead of filing the claim twice.
export async function POST(req: NextRequest) {
  // Authenticate before any idempotent replay and bind the key to
  // this actor (deep audit 2026-12-16, jobs J-05).
  const gate = await requireJobsPermission(req, "jobs.expense_claim");
  if (gate.error) return gate.error;
  return withClientIdempotency(req, "POST /api/mobile/expenses", gate.actor.id || null, () =>
    postMobileExpense(req)
  );
}

async function postMobileExpense(req: NextRequest) {
  const gate = await requireJobsPermission(req, "jobs.expense_claim");
  if (gate.error) return gate.error;

  try {
    const body = await req.json();
    const isMobileTechnician =
      (req.headers.get("authorization") || "").startsWith("Bearer ") &&
      gate.actor.role === "technician";
    const technicianId = isMobileTechnician ? gate.actor.id : body.technicianId;
    if (!technicianId) {
      return NextResponse.json({ error: "technicianId required" }, { status: 400 });
    }
    const rawPhotos = body.photos ?? body.receiptUrls ?? (body.receiptUrl ? [body.receiptUrl] : []);
    const photosCheck = validateReceiptPhotos(rawPhotos);
    if (!photosCheck.ok) {
      return NextResponse.json({ error: photosCheck.error }, { status: 400 });
    }

    const amount = Number(body.amount);
    const amountInCents = Math.round(amount * 100);
    const note = typeof body.note === "string" ? body.note.trim() : "";
    const category = typeof body.category === "string" ? body.category.trim() : "";
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
      return NextResponse.json(
        { error: "Expense amount must be between PKR 0.01 and PKR 1,000,000" },
        { status: 400 }
      );
    }
    if (Math.abs(amount * 100 - amountInCents) > 1e-8) {
      return NextResponse.json(
        { error: "Expense amount can have at most two decimal places" },
        { status: 400 }
      );
    }
    if (!EXPENSE_CATEGORIES.includes(category as (typeof EXPENSE_CATEGORIES)[number])) {
      return NextResponse.json({ error: "Choose a valid expense category" }, { status: 400 });
    }
    if (note.length > 180) {
      return NextResponse.json({ error: "Expense note cannot exceed 180 characters" }, { status: 400 });
    }
    if (category === "Other" && note.length < 3) {
      return NextResponse.json({ error: "Describe the other expense in at least 3 characters" }, { status: 400 });
    }

    const day = pakistanDayRange(body.expenseDate);
    // A future expense date is never valid (expenses M2 backdating
    // class): it would replace a future day's auto expense.
    const todayPkt = pakistanDayRange(undefined).value;
    if (day.value > todayPkt) {
      return NextResponse.json(
        { error: "Expense date cannot be in the future." },
        { status: 400 }
      );
    }

    // Manual replacement of auto food/petrol (Muhammad's decision,
    // 2026-11-30): a manual Food/Fuel claim REPLACES that day's auto
    // amount for this technician — but if the auto expense for the day
    // is already paid or hisaab-accrued, the money has moved and a
    // second payable claim would pay the day twice. Refuse the filing
    // and point the technician at the accountant instead.
    if (category === "Food" || category === "Fuel") {
      const block = await AutoExpenseService.manualReplacementBlock(
        technicianId,
        day.value,
        category
      );
      if (block) {
        const label = category === "Food" ? "Food" : "Petrol";
        return NextResponse.json(
          {
            error: `${label} for ${day.value} was already paid as an auto expense (Rs ${block.amount}). Ask the accountant to adjust it.`,
          },
          { status: 409 }
        );
      }
    }

    const assignedToTechnician = {
      OR: [
        { assignedTechnicianId: technicianId },
        { assignments: { some: { technicianId, status: { not: "Removed" } } } },
      ],
    };
    const jobs = await prisma.job.findMany({
      where: {
        AND: [
          assignedToTechnician,
          { status: { notIn: ["Cancelled", "Canceled", "TechnicianReassigned"] } },
          {
            OR: [
              { createdAt: { gte: day.start, lt: day.end } },
              { finalizedAt: { gte: day.start, lt: day.end } },
              { statusHistory: { some: { changedAt: { gte: day.start, lt: day.end } } } },
              {
                assignments: {
                  some: {
                    technicianId,
                    status: { not: "Removed" },
                    assignedAt: { gte: day.start, lt: day.end },
                  },
                },
              },
            ],
          },
        ],
      },
      select: { id: true, jobNumber: true, status: true, finalizedAt: true },
      orderBy: { createdAt: "asc" },
    });

    if (jobs.length === 0) {
      return NextResponse.json(
        { error: `No eligible jobs were handled on ${day.value}. Record the expense after a job is assigned or updated.` },
        { status: 409 }
      );
    }
    if (amountInCents < jobs.length) {
      return NextResponse.json(
        { error: `Expense is too small to divide across ${jobs.length} jobs` },
        { status: 400 }
      );
    }

    const allocationGroupId = crypto.randomUUID();
    const baseCents = Math.floor(amountInCents / jobs.length);
    const extraCents = amountInCents % jobs.length;
    const cleanNote = note || `${category} expense`;
    const primaryReceiptUrl = photosCheck.values[0] || null;
    const claims = await prisma.$transaction(
      jobs.map((job, index) => {
        // Late-adjustment path (FIX-ALL #4a): an allocation landing on an
        // already-FINALIZED/Verified job is a late adjustment — labelled,
        // and unpayable until a manager approves it.
        const isLateAdjustment = Boolean(
          job.finalizedAt ||
            job.status === "Finalized" ||
            job.status === "Verified" ||
            job.status === "Closed"
        );
        return prisma.jobExpenseClaim.create({
          data: {
            jobId: job.id,
            technicianId,
            amount: (baseCents + (index < extraCents ? 1 : 0)) / 100,
            category,
            allocationGroupId,
            note: isLateAdjustment ? `[Late adjustment — job already finalized] ${cleanNote}` : cleanNote,
            receiptUrl: primaryReceiptUrl,
            receiptUrls: photosCheck.values,
            status: "pending",
            lateAdjustment: isLateAdjustment,
            expenseDate: day.value,
          },
        });
      })
    );

    // The manual claim replaces the day's auto Food/Fuel amount for this
    // technician: remove its pending auto rows now, in the same request,
    // so the expense list never shows both. (Paid auto rows can't exist
    // here — the filing was refused above in that case.)
    if (category === "Food" || category === "Fuel") {
      await AutoExpenseService.applyManualReplacement(technicianId, day.value, category);
    }

    // A manual expense proves this technician has eligible jobs today, so
    // reconcile their auto food/petrol expenses for the day too (they may
    // have been waiting for a job to exist). Never throws.
    await AutoExpenseService.syncAutoExpensesForDay(day.value);

    return NextResponse.json(
      {
        id: allocationGroupId,
        allocationGroupId,
        amount: amountInCents / 100,
        category,
        note: cleanNote,
        expenseDate: day.value,
        status: "pending",
        allocationCount: claims.length,
        allocations: claims.map((claim, index) => ({
          claimId: claim.id,
          jobId: claim.jobId,
          jobNumber: jobs[index].jobNumber,
          amount: claim.amount,
        })),
      },
      { status: 201 }
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Could not save expense";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
