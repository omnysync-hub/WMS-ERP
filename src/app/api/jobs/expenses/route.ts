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

// ── Module 12 (client meeting 2026-12-24) helpers ──────────────────────

/** PKT calendar day (YYYY-MM-DD) of an instant. */
function pktDayStringOf(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** The day a claim belongs to: its stamped expenseDate, else the PKT
 *  day it was logged (legacy rows) — same fallback AutoExpenseService
 *  uses. Date-wise views/filtering must use THIS, not createdAt. */
function claimExpenseDay(c: { expenseDate?: string | null; createdAt: Date }): string {
  return c.expenseDate && /^\d{4}-\d{2}-\d{2}$/.test(c.expenseDate)
    ? c.expenseDate
    : pktDayStringOf(c.createdAt);
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Auditor confirmation rights (module 12 §11): the permission key, OR
 * the auditor role itself. The auditor default for
 * accounts.approve_vouchers is currently false (2026-12-16 read-only
 * sweep), which left the confirmation queue admin-only; confirming
 * vouchers IS the auditor's function, so the role passes here until
 * permissions.ts restores the default (proposed in the build report).
 * An explicit per-user override of false still revokes.
 */
function canConfirmVouchers(actor: { role: string; overrides?: Record<string, boolean> }): boolean {
  if (actor.overrides?.["accounts.approve_vouchers"] === false) return false;
  if (actorHasPermission(actor as any, "accounts.approve_vouchers")) return true;
  return (actor.role || "").toLowerCase() === "auditor";
}

/**
 * Cash pending with a technician (module 12 §8): customer cash he has
 * collected in the field and not yet handed over to Accounts. That is
 * exactly a field-reported hisaab settlement (technician-declared at
 * completeJob, NO GL yet, accountantReceivedAt still null) — the same
 * definition JobsService.isFieldReportedSettlement uses. The
 * sub-ledger hisaab_received row posts only AT handover, so it cannot
 * measure cash still in his pocket. Hisaab settlement itself is NOT
 * blocked by this (it is the door that nets collection against
 * expenses); only expense payout from this screen/API is.
 */
async function cashPendingForTechnicians(technicianIds: string[]) {
  const byTech = new Map<string, { amount: number; count: number; oldestAt: Date | null }>();
  const ids = [...new Set(technicianIds.filter(Boolean))];
  if (ids.length === 0) return byTech;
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
    select: { technicianId: true, amountCollected: true, settledAt: true },
    orderBy: { settledAt: "asc" },
  });
  for (const st of settlements) {
    const cur = byTech.get(st.technicianId) || { amount: 0, count: 0, oldestAt: null };
    cur.amount = round2(cur.amount + (st.amountCollected || 0));
    cur.count += 1;
    if (!cur.oldestAt || st.settledAt < cur.oldestAt) cur.oldestAt = st.settledAt;
    byTech.set(st.technicianId, cur);
  }
  return byTech;
}

function cashPendingBlock(technicianName: string, amount: number) {
  return NextResponse.json(
    {
      error:
        `Expense payout blocked: ${technicianName} is holding PKR ${amount.toLocaleString()} ` +
        `of collected customer cash that has not been handed over to Accounts yet. ` +
        `Record the cash handover (or settle hisaab) first, then clear the expenses.`,
      code: "CASH_PENDING",
      cashPendingAmount: amount,
    },
    { status: 400 }
  );
}

/** 400 response when any of these technicians holds pending cash. */
async function cashPendingGate(technicianIds: string[]) {
  const pending = await cashPendingForTechnicians(technicianIds);
  for (const [techId, info] of pending) {
    if (info.amount > 0.005) {
      const tech = await prisma.employee.findUnique({
        where: { id: techId },
        select: { name: true },
      });
      return cashPendingBlock(tech?.name || "This technician", info.amount);
    }
  }
  return null;
}

/**
 * Meter pictures for an auto-petrol claim (module 12 §5): the claim
 * carries no receipt; its proof is the bike's morning (or carried
 * previous-afternoon) + afternoon meter photos for the claim day,
 * joined via sourceKey "petrol:<bikeRegNo>:<YYYY-MM-DD>".
 */
function parsePetrolSourceKey(sourceKey?: string | null) {
  if (!sourceKey || !sourceKey.startsWith("petrol:")) return null;
  const dateStr = sourceKey.slice(-10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const bikeRegNo = sourceKey.slice("petrol:".length, -11);
  return bikeRegNo ? { bikeRegNo, dateStr } : null;
}

async function meterPicturesForClaim(
  claim: { source?: string | null; sourceKey?: string | null },
  includePhotos: boolean
): Promise<Array<{ label: string; photo: string | null; odometerKm: number; bikeRegNo: string }>> {
  if (claim.source !== "auto_petrol") return [];
  const parsed = parsePetrolSourceKey(claim.sourceKey);
  if (!parsed) return [];
  const [y, m, d] = parsed.dateStr.split("-").map(Number);
  const dayStart = new Date(Date.UTC(y, m - 1, d));
  const prevStart = new Date(dayStart.getTime() - 24 * 60 * 60 * 1000);
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const rows = await prisma.bikeMeterReading.findMany({
    where: { bikeRegNo: parsed.bikeRegNo, readingDate: { gte: prevStart, lt: dayEnd } },
    orderBy: { createdAt: "asc" },
    select: {
      period: true,
      odometerKm: true,
      readingDate: true,
      bikeRegNo: true,
      ...(includePhotos ? { photo: true } : {}),
    } as any,
  });
  const inDay = (r: any) => r.readingDate >= dayStart && r.readingDate < dayEnd;
  const morning = rows.find((r: any) => inDay(r) && r.period === "morning");
  const afternoon = rows.find((r: any) => inDay(r) && r.period === "afternoon");
  const prevAfternoon = rows.find((r: any) => !inDay(r) && r.period === "afternoon");
  const start = morning || prevAfternoon;
  const out: Array<{ label: string; photo: string | null; odometerKm: number; bikeRegNo: string }> = [];
  if (start)
    out.push({
      label: morning
        ? `Meter — morning (${parsed.bikeRegNo}, ${start.odometerKm} km)`
        : `Meter — previous afternoon, carried start (${parsed.bikeRegNo}, ${start.odometerKm} km)`,
      photo: (start as any).photo || null,
      odometerKm: start.odometerKm,
      bikeRegNo: parsed.bikeRegNo,
    });
  if (afternoon)
    out.push({
      label: `Meter — afternoon (${parsed.bikeRegNo}, ${afternoon.odometerKm} km)`,
      photo: (afternoon as any).photo || null,
      odometerKm: afternoon.odometerKm,
      bikeRegNo: parsed.bikeRegNo,
    });
  return out;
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
        select: {
          id: true,
          receiptUrl: true,
          receiptUrls: true,
          source: true,
          sourceKey: true,
        },
      });
      if (!claim) {
        return NextResponse.json({ error: "Expense claim not found" }, { status: 404 });
      }
      let receiptUrls =
        claim.receiptUrls && claim.receiptUrls.length > 0
          ? claim.receiptUrls
          : claim.receiptUrl
            ? [claim.receiptUrl]
            : [];
      let receiptLabels = receiptUrls.map((_, i) => `Receipt picture ${i + 1}`);
      // Auto-petrol claims have no receipt of their own — their proof
      // is the bike meter pictures for that day (module 12 §5).
      if (receiptUrls.length === 0) {
        const meter = await meterPicturesForClaim(claim, true);
        receiptUrls = meter.map((m) => m.photo).filter(Boolean) as string[];
        receiptLabels = meter.filter((m) => m.photo).map((m) => m.label);
      }
      return NextResponse.json({
        claimId: claim.id,
        receiptUrl: receiptUrls[0] || null,
        receiptUrls,
        receiptLabels,
      });
    }

    // Auditor confirmation queue (item 11, 2026-12-08 batch): expense
    // disbursement vouchers the accountant has PAID — journals already
    // posted with full ledger effect — that still await the auditor's
    // final confirmation (requiresApproval && !approvedBy).
    if (searchParams.get("auditorQueue") === "1") {
      // Module 12 §11: the Waiting Auditor queue is for the auditor
      // (and admin) only — the accountant who paid must not see it,
      // in the UI or by calling this API directly.
      if (!canConfirmVouchers(gate.actor)) {
        return NextResponse.json(
          {
            error: "The auditor confirmation queue is visible to the auditor only.",
            code: "PERMISSION_DENIED",
          },
          { status: 403 }
        );
      }
      // Paginated (pass4 D-13): the old take:200 oldest-first cap hid
      // every newer voucher once 200 were unconfirmed, with no flag.
      const aqLimit = Math.min(Math.max(parseInt(searchParams.get("limit") || "200", 10) || 200, 1), 500);
      const aqOffset = Math.max(parseInt(searchParams.get("offset") || "0", 10) || 0, 0);
      const aqWhere = {
        refType: { in: ["expense_reimbursement", "tech_expense_settlement"] },
        requiresApproval: true,
        approvedBy: null,
        status: "posted",
      };
      const aqTotal = await prisma.journalEntry.count({ where: aqWhere as any });
      const journals = await prisma.journalEntry.findMany({
        where: aqWhere as any,
        orderBy: [{ postedAt: "asc" }, { id: "asc" }],
        include: { lines: true },
        take: aqLimit,
        skip: aqOffset,
      });
      const journalIds = journals.map((j) => j.id);
      const payments = journalIds.length
        ? await prisma.jobExpenseClaimPayment.findMany({
            where: { journalEntryId: { in: journalIds } },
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
      const vouchers = journals.map((j) => ({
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
      return NextResponse.json({
        vouchers,
        total: aqTotal,
        limit: aqLimit,
        offset: aqOffset,
        truncated: aqOffset + vouchers.length < aqTotal,
        nextOffset: aqOffset + vouchers.length < aqTotal ? aqOffset + vouchers.length : null,
      });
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
          sourceKey: true,
          expenseDate: true,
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
      const queueCashPending = await cashPendingForTechnicians(techIds);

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
          expenseDate: claimExpenseDay(c),
          accruedAt: c.accruedAt,
          source: c.source || null,
          // Module 12 §8: collected cash not handed over blocks payout.
          cashPendingAmount: queueCashPending.get(c.technicianId)?.amount || 0,
          cashPendingBlocked: (queueCashPending.get(c.technicianId)?.amount || 0) > 0.005,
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

      // Summary totals cover ALL pending claims, not only the capped
      // page (expenses M5: totals silently stopped at 500 rows). The
      // lightweight aggregate read runs only when truncated.
      let summaryClaims = allClaims;
      if (truncated) {
        const allRows = await prisma.jobExpenseClaim.findMany({
          where: {
            status: { in: ["pending", "partially_paid"] },
            ...(technicianFilter ? { technicianId: technicianFilter } : {}),
          },
          select: {
            amount: true,
            paidAmount: true,
            jobId: true,
            job: { select: { status: true, finalizedAt: true, verifiedAt: true } },
          },
        });
        summaryClaims = allRows.map((c) => ({
          remainingAmount: JobsService.claimRemaining(c),
          clearanceEligible: !c.jobId || isJobClearanceEligible(c.job),
        })) as typeof allClaims;
      }
      const summaryEligible = summaryClaims.filter((c) => c.clearanceEligible);
      const summaryExcluded = summaryClaims.filter((c) => !c.clearanceEligible);

      return NextResponse.json({
        queue: claims,
        summary: {
          pendingCount: summaryEligible.length,
          pendingTotal:
            Math.round(summaryEligible.reduce((s, c) => s + c.remainingAmount, 0) * 100) / 100,
          excludedJobIncompleteCount: summaryExcluded.length,
          excludedJobIncompleteTotal:
            Math.round(summaryExcluded.reduce((s, c) => s + c.remainingAmount, 0) * 100) / 100,
          truncated,
        },
      });
    }

    const dateParam = searchParams.get("date") || undefined;
    const fromParam = searchParams.get("from") || undefined;
    const toParam = searchParams.get("to") || undefined;
    const isValidDay = (v?: string) => Boolean(v && /^\d{4}-\d{2}-\d{2}$/.test(v));
    // Default scope is ALL dates (expenses M4): the today-only default
    // hid 118 pending claims / PKR 19,037.50 from before today. A
    // specific date scopes to that day; from/to scopes to a PKT range
    // (module 12 §7).
    const isRange = isValidDay(fromParam) || isValidDay(toParam);
    const isAllDates = !isRange && (dateParam === "all" || dateParam === undefined);
    const scopeFrom = isAllDates
      ? null
      : isRange
        ? isValidDay(fromParam)
          ? fromParam!
          : toParam!
        : pakistanDayRange(dateParam).value;
    const scopeTo = isAllDates
      ? null
      : isRange
        ? isValidDay(toParam)
          ? toParam!
          : fromParam!
        : scopeFrom;
    // Normalise a reversed range instead of returning nothing.
    const [rangeFrom, rangeTo] =
      scopeFrom && scopeTo && scopeFrom > scopeTo ? [scopeTo, scopeFrom] : [scopeFrom, scopeTo];
    const day = isAllDates
      ? null
      : {
          value: rangeFrom === rangeTo ? rangeFrom! : `${rangeFrom}..${rangeTo}`,
          start: new Date(`${rangeFrom}T00:00:00+05:00`),
          end: new Date(new Date(`${rangeTo}T00:00:00+05:00`).getTime() + 24 * 60 * 60 * 1000),
        };
    const inScopeDay = (dayStr: string) =>
      !rangeFrom || !rangeTo || (dayStr >= rangeFrom && dayStr <= rangeTo);
    const technicianFilter = searchParams.get("technicianId");

    // Retrieve active technicians
    const technicianRows = await prisma.employee.findMany({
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

    // Claim scope (module 12 §6/§7): a claim belongs to its EXPENSE
    // day, and a cleared claim also belongs to the day it was PAID —
    // so "what did we pay today" finds a claim filed last week and
    // cleared today. Legacy rows without expenseDate fall back to the
    // PKT day of createdAt.
    const claimDateFilter = day
      ? {
          OR: [
            { expenseDate: { gte: rangeFrom!, lte: rangeTo! } },
            { expenseDate: null, createdAt: { gte: day.start, lt: day.end } },
            { paidAt: { gte: day.start, lt: day.end } },
            { payments: { some: { createdAt: { gte: day.start, lt: day.end } } } },
          ],
        }
      : {};

    // Retrieve all claims (with instalments for the cleared register)
    const claims = await prisma.jobExpenseClaim.findMany({
      where: {
        ...claimDateFilter,
        ...(technicianFilter ? { technicianId: technicianFilter } : {}),
      },
      include: {
        job: {
          include: {
            customer: true,
            assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } },
          },
        },
        payments: {
          orderBy: { createdAt: "asc" },
          include: {
            disbursingAccount: { select: { code: true, name: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    // Voucher/journal state per instalment (cleared register §6):
    // voucher number + auditor confirmation state.
    const paymentJournalIds = [
      ...new Set(
        claims.flatMap((c) => c.payments.map((pay) => pay.journalEntryId).filter(Boolean))
      ),
    ] as string[];
    const paymentJournals = paymentJournalIds.length
      ? await prisma.journalEntry.findMany({
          where: { id: { in: paymentJournalIds } },
          select: {
            id: true,
            voucherNumber: true,
            requiresApproval: true,
            approvedBy: true,
            approvedAt: true,
            status: true,
            postedBy: true,
          },
        })
      : [];
    const journalById = new Map(paymentJournals.map((j) => [j.id, j]));
    // Meter-picture existence for auto-petrol claims (metadata only —
    // photo bodies ship on demand via ?receiptFor=, module 12 §5).
    const meterCountByClaim = new Map<string, number>();
    const autoPetrolClaims = claims.filter(
      (c) => c.source === "auto_petrol" && !c.receiptUrl && !(c.receiptUrls?.length > 0)
    );
    const meterCountByKey = new Map<string, number>();
    await Promise.all(
      [...new Set(autoPetrolClaims.map((c) => c.sourceKey || c.id))].map(async (key) => {
        const sample = autoPetrolClaims.find((c) => (c.sourceKey || c.id) === key)!;
        const pics = await meterPicturesForClaim(sample, false);
        meterCountByKey.set(key, pics.length);
      })
    );
    for (const c of autoPetrolClaims) {
      const n = meterCountByKey.get(c.sourceKey || c.id) || 0;
      if (n > 0) meterCountByClaim.set(c.id, n);
    }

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

    // Claim holders who are not active technicians (e.g. an HR-role
    // employee with auto-food claims, or a since-deactivated
    // technician) must still appear, or their pending money is
    // invisible here while summary counts include it (expenses M4).
    const knownTechIds = new Set(technicianRows.map((t) => t.id));
    const otherHolderIds = [
      ...new Set(claims.map((c) => c.technicianId).filter((id) => !knownTechIds.has(id))),
    ];
    const otherHolders = otherHolderIds.length
      ? await prisma.employee.findMany({
          where: { id: { in: otherHolderIds } },
          select: { id: true, name: true, phone: true, email: true, role: true },
          orderBy: { name: "asc" },
        })
      : [];
    const technicians = [...technicianRows, ...otherHolders];
    const cashPendingByTech = await cashPendingForTechnicians(technicians.map((t) => t.id));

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
                { expenseClaims: { some: { technicianId: tech.id, OR: [{ expenseDate: { gte: rangeFrom!, lte: rangeTo! } }, { expenseDate: null, createdAt: { gte: day.start, lt: day.end } }] } } },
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
                ...(day
                  ? {
                      OR: [
                        { expenseDate: { gte: rangeFrom!, lte: rangeTo! } },
                        { expenseDate: null, createdAt: { gte: day.start, lt: day.end } },
                      ],
                    }
                  : {}),
              },
              orderBy: { createdAt: "desc" },
            },
          },
          orderBy: { createdAt: "desc" },
          take: 100,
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
        // Payable-now split (expenses M4): totalPending included
        // stock-blocked and late-unapproved claims, overstating the
        // selectable money, and the page's stock-blocked KPI also
        // counted waiting-job claims (double-presenting the same
        // rupees). Buckets are mutually exclusive over ELIGIBLE
        // pending claims — stock first, then late — so
        // clearable + stockBlocked + lateUnapproved = totalPending.
        const eligiblePending = pendingClaims.filter(isClearanceEligibleClaim);
        // Module 12 §8: cash pending blocks ALL of this technician's
        // payout, so it is the first bucket; stock/late then split the
        // rest. clearable + cashBlocked + stock + late = totalPending.
        const cashPending = cashPendingByTech.get(tech.id);
        const cashPendingAmount = cashPending?.amount || 0;
        const isCashBlocked = cashPendingAmount > 0.005;
        const isStockBlockedClaim = (c: (typeof techClaims)[number]) =>
          Boolean(c.jobId && clearanceByJob.get(c.jobId)?.blocked);
        const isLateUnapprovedClaim = (c: (typeof techClaims)[number]) =>
          Boolean(c.lateAdjustment && !c.approvedAt);
        const totalCashBlockedPending = isCashBlocked ? totalPending : 0;
        const totalStockBlocked = isCashBlocked
          ? 0
          : eligiblePending
              .filter(isStockBlockedClaim)
              .reduce((s, c) => s + JobsService.claimRemaining(c), 0);
        const totalLateUnapproved = isCashBlocked
          ? 0
          : eligiblePending
              .filter((c) => !isStockBlockedClaim(c) && isLateUnapprovedClaim(c))
              .reduce((s, c) => s + JobsService.claimRemaining(c), 0);
        const totalClearable = Math.max(
          0,
          Math.round(
            (totalPending - totalCashBlockedPending - totalStockBlocked - totalLateUnapproved) * 100
          ) / 100
        );
        const totalPendingJobIncomplete = pendingClaims
          .filter((c) => !isClearanceEligibleClaim(c))
          .reduce((s, c) => s + JobsService.claimRemaining(c), 0);
        const totalPaidAllTime = techClaims.reduce((s, c) => s + effectivePaid(c), 0);
        // Paid IN SCOPE (module 12 §6): instalments whose payment day
        // is in scope; legacy paid claims without instalment rows use
        // paidAt. All-dates scope = all time.
        const totalPaid = !day
          ? totalPaidAllTime
          : round2(
              techClaims.reduce((sum, c) => {
                if (c.payments.length > 0)
                  return (
                    sum +
                    c.payments
                      .filter((pay) => inScopeDay(pktDayStringOf(pay.createdAt)))
                      .reduce((a, pay) => a + pay.amount, 0)
                  );
                return sum + (c.paidAt && inScopeDay(pktDayStringOf(c.paidAt)) ? effectivePaid(c) : 0);
              }, 0)
            );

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
          totalClearable,
          totalStockBlocked,
          totalLateUnapproved,
          totalPendingJobIncomplete,
          totalPaid,
          totalPaidAllTime,
          cashPendingAmount,
          cashPendingCount: cashPending?.count || 0,
          cashPendingOldestAt: cashPending?.oldestAt || null,
          totalCashBlockedPending,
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
          claims: [...techClaims]
            .sort((a, b) => {
              const da = claimExpenseDay(a);
              const db = claimExpenseDay(b);
              if (da !== db) return da < db ? 1 : -1;
              return b.createdAt.getTime() - a.createdAt.getTime();
            })
            .map((c) => ({
            id: c.id,
            jobId: c.jobId,
            jobNumber: c.job?.jobNumber || "—",
            customerName: c.job?.customer?.name || "Customer",
            amount: c.amount,
            paidAmount: effectivePaid(c),
            remainingAmount: JobsService.claimRemaining(c),
            note: c.note,
            category: c.category || "General",
            // Picture proof (module 12 §5): bodies ship on demand via
            // ?receiptFor= (auto-petrol resolves to meter pictures);
            // the list carries only existence + count + kind.
            receiptUrl: null,
            receiptUrls: [] as string[],
            hasReceipt:
              Boolean(c.receiptUrl) ||
              (c.receiptUrls?.length || 0) > 0 ||
              (meterCountByClaim.get(c.id) || 0) > 0,
            receiptCount:
              c.receiptUrls && c.receiptUrls.length > 0
                ? c.receiptUrls.length
                : c.receiptUrl
                  ? 1
                  : meterCountByClaim.get(c.id) || 0,
            receiptKind:
              c.receiptUrl || (c.receiptUrls?.length || 0) > 0
                ? "receipt"
                : (meterCountByClaim.get(c.id) || 0) > 0
                  ? "meter"
                  : null,
            cashPendingBlocked: isCashBlocked,
            cashPendingAmount,
            status: c.status,
            paidAt: c.paidAt,
            createdAt: c.createdAt,
            expenseDate: claimExpenseDay(c),
            // Cleared register (module 12 §6): every instalment with
            // voucher, pay-from account, paid-by and auditor state.
            payments: c.payments.map((pay) => {
              const journal = pay.journalEntryId ? journalById.get(pay.journalEntryId) : undefined;
              return {
                id: pay.id,
                amount: pay.amount,
                paidAt: pay.createdAt,
                paidBy: pay.paidBy,
                notes: pay.notes,
                disbursingAccountCode:
                  pay.disbursingAccountCode || pay.disbursingAccount?.code || null,
                disbursingAccountName: pay.disbursingAccount?.name || null,
                journalEntryId: pay.journalEntryId,
                voucherNumber: journal?.voucherNumber || null,
                auditorState: !journal
                  ? "legacy"
                  : journal.status !== "posted"
                    ? journal.status
                    : journal.approvedBy
                      ? "confirmed"
                      : journal.requiresApproval
                        ? "awaiting_auditor"
                        : "not_required",
                auditorConfirmedBy: journal?.approvedBy || null,
                auditorConfirmedAt: journal?.approvedAt || null,
              };
            }),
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

    // Module 12 §3: every active technician is returned so Find
    // technician / Add Expense / Ledger work even for a technician
    // with no activity in this date scope. KPI totals still cover
    // only technicians with claims/jobs in scope.
    const activeTechnicians = technicianData.filter(
      (t) => t.claimsCount > 0 || t.jobs.length > 0
    );

    const grandClaimed = activeTechnicians.reduce((s, t) => s + t.totalClaimed, 0);
    const grandPending = activeTechnicians.reduce((s, t) => s + t.totalPending, 0);
    const grandClearable = activeTechnicians.reduce((s, t) => s + (t.totalClearable || 0), 0);
    const grandStockBlocked = activeTechnicians.reduce(
      (s, t) => s + (t.totalStockBlocked || 0),
      0
    );
    const grandLateUnapproved = activeTechnicians.reduce(
      (s, t) => s + (t.totalLateUnapproved || 0),
      0
    );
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
        totalClearable: grandClearable,
        totalStockBlocked: grandStockBlocked,
        totalLateUnapproved: grandLateUnapproved,
        totalPendingJobIncomplete: grandPendingJobIncomplete,
        totalPaid: grandPaid,
        totalCashPending: round2(
          technicianData.reduce((s, t) => s + (t.cashPendingAmount || 0), 0)
        ),
        totalCashBlockedPending: round2(
          activeTechnicians.reduce((s, t) => s + (t.totalCashBlockedPending || 0), 0)
        ),
        cashPendingTechniciansCount: technicianData.filter(
          (t) => (t.cashPendingAmount || 0) > 0.005
        ).length,
        techniciansCount: technicianData.length,
        scopeFrom: rangeFrom,
        scopeTo: rangeTo,
        commissionTotalClaimed: activeTechnicians.reduce((s, t) => s + (t.commissionTotalClaimed || 0), 0),
        commissionTotalPending: activeTechnicians.reduce((s, t) => s + (t.commissionTotalPending || 0), 0),
        commissionTotalPaid: activeTechnicians.reduce((s, t) => s + (t.commissionTotalPaid || 0), 0),
        commissionClaimsCount: activeTechnicians.reduce((s, t) => s + (t.commissionClaimsCount || 0), 0),
        activeTechniciansCount: activeTechnicians.length,
        pendingTechniciansCount: techniciansWithPending,
        // Counts the claims actually listed under the technicians
        // above (incl. non-technician holders), so the KPI ties out.
        totalClaimsCount: activeTechnicians.reduce((s, t) => s + t.claimsCount, 0),
      },
      technicians: technicianData,
    });
  } catch (err: any) {
    return apiErrorResponse(err, "GET /api/jobs/expenses");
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
  // Module 12 §11: an auditor whose approve_vouchers default is still
  // false must still reach the voucher actions (canConfirmVouchers
  // re-checks inside); every other gated-out actor stops here.
  if (gate.error && !canConfirmVouchers(gate.actor)) return gate.error;

  try {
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
      const claimRow = await prisma.jobExpenseClaim.findUnique({
        where: { id: claimId },
        select: { technicianId: true },
      });
      if (claimRow) {
        const blocked = await cashPendingGate([claimRow.technicianId]);
        if (blocked) return blocked;
      }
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
      const jobClaims = await prisma.jobExpenseClaim.findMany({
        where: { jobId, status: { in: ["pending", "partially_paid"] } },
        select: { technicianId: true },
      });
      const blocked = await cashPendingGate(jobClaims.map((c) => c.technicianId));
      if (blocked) return blocked;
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
      const blocked = await cashPendingGate([technicianId]);
      if (blocked) return blocked;
      // Find all pending claims for this technician (filtered
      // optionally by expense date — module 12 §7)
      const day = body.date && body.date !== "all" ? pakistanDayRange(body.date) : null;
      const pendingClaims = await prisma.jobExpenseClaim.findMany({
        where: {
          technicianId,
          status: { in: ["pending", "partially_paid"] },
          ...(day
            ? {
                OR: [
                  { expenseDate: day.value },
                  { expenseDate: null, createdAt: { gte: day.start, lt: day.end } },
                ],
              }
            : {}),
        },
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
      // Late-unapproved claims are excluded up front too (expenses
      // M5): the sweep used to pay earlier claims, then throw on the
      // late one — an error response with no record of what was
      // already disbursed.
      const lateUnapprovedClaims = completedClaims.filter(
        (c) =>
          !(c.jobId && stockBlockedByJob.has(c.jobId)) &&
          c.lateAdjustment &&
          !c.approvedAt
      );
      const eligibleClaims = completedClaims.filter(
        (c) =>
          !(c.jobId && stockBlockedByJob.has(c.jobId)) &&
          !(c.lateAdjustment && !c.approvedAt)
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

      if (eligibleClaims.length === 0 && lateUnapprovedClaims.length > 0) {
        return NextResponse.json(
          {
            error: `${lateUnapprovedClaims.length} late-adjustment claim(s) are awaiting manager approval and cannot be cleared yet. Approve them first.`,
            code: "LATE_CLAIM_UNAPPROVED",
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
      // Present-but-invalid pay-now (negative/zero/NaN) is refused,
      // never treated as "pay everything" (H1); over-total is refused
      // instead of silently capped, matching clearExpense.
      const requestedFund =
        amountToPay !== undefined && amountToPay !== null && amountToPay !== ""
          ? JobsService.assertPayNowAmount(Number(amountToPay))
          : undefined;
      if (requestedFund !== undefined && requestedFund > totalPending + 0.005) {
        return NextResponse.json(
          {
            error: `Pay-now amount PKR ${requestedFund.toLocaleString()} exceeds the technician's clearable pending total PKR ${Math.round(totalPending * 100) / 100}.`,
          },
          { status: 400 }
        );
      }
      let remainingFund = requestedFund ?? totalPending;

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
        disbursed: Math.round((requestedFund ?? totalPending) * 100) / 100,
        ...(lateUnapprovedClaims.length > 0
          ? { lateUnapprovedClaims: lateUnapprovedClaims.length }
          : {}),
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
        select: { id: true, jobId: true, technicianId: true, amount: true, paidAmount: true, status: true, createdAt: true },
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
      let remainingFund: number | null = null; // null = pay every selected claim in full
      if (amountToPay !== undefined && amountToPay !== null && amountToPay !== "") {
        try {
          remainingFund = JobsService.assertPayNowAmount(Number(amountToPay)) ?? null;
        } catch (err: any) {
          return NextResponse.json({ error: err.message }, { status: 400 });
        }
        if (remainingFund !== null && remainingFund > totalSelected + 0.005) {
          return NextResponse.json(
            {
              error: `Pay-now amount PKR ${remainingFund.toLocaleString()} exceeds the selected claims' remaining total PKR ${Math.round(totalSelected * 100) / 100}.`,
            },
            { status: 400 }
          );
        }
      }

      const bulkCashPending = await cashPendingForTechnicians(claims.map((c) => c.technicianId));
      const results: Array<{
        claimId: string;
        success: boolean;
        paidNow?: number;
        isPartial?: boolean;
        error?: string;
        code?: string;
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
        const cashHeld = bulkCashPending.get(claim.technicianId)?.amount || 0;
        if (cashHeld > 0.005) {
          results.push({
            claimId: claim.id,
            success: false,
            code: "CASH_PENDING",
            error:
              `Blocked: this technician is holding PKR ${cashHeld.toLocaleString()} of collected ` +
              `customer cash not yet handed over. Record the handover first.`,
          });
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

      // success means at least one claim was paid (expenses M5): an
      // all-failed batch used to report success:true and the UI
      // announced "Paid PKR 0 — voucher posted".
      return NextResponse.json({
        success: cleared.length > 0,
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
      if (!canConfirmVouchers(gate.actor)) {
        return NextResponse.json(
          {
            error: "Only an auditor (or admin) can confirm expense vouchers. The accountant who pays a voucher cannot confirm their own payment.",
            code: "PERMISSION_DENIED",
          },
          { status: 403 }
        );
      }
      const journal = await prisma.journalEntry.findUnique({ where: { id: journalEntryId } });
      if (
        !journal ||
        !["expense_reimbursement", "tech_expense_settlement"].includes(journal.refType || "")
      ) {
        return NextResponse.json({ error: "Expense voucher not found" }, { status: 404 });
      }
      if (journal.status !== "posted" || !journal.requiresApproval || journal.approvedBy) {
        return NextResponse.json(
          { error: "This voucher is not awaiting auditor confirmation." },
          { status: 400 }
        );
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
          // Conditional claim (expenses H4b): state was checked
          // outside the transaction and then updated unconditionally,
          // so concurrent approve + send-back could both succeed.
          const claimed = await tx.journalEntry.updateMany({
            where: {
              id: journalEntryId,
              status: "posted",
              requiresApproval: true,
              approvedBy: null,
            },
            data: { approvedBy: actorName, approvedAt: new Date() },
          });
          if (claimed.count !== 1) {
            throw new Error(
              "This voucher is no longer awaiting auditor confirmation. Refresh and retry."
            );
          }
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
          // Claim the voucher before reversing (H4b): a concurrent
          // approve/send-back that already moved it makes this fail
          // instead of double-reversing or wiping a concurrent
          // instalment's paidAmount from a stale read.
          const claimed = await tx.journalEntry.updateMany({
            where: {
              id: journalEntryId,
              status: "posted",
              requiresApproval: true,
              approvedBy: null,
            },
            data: { approvedBy: actorName, approvedAt: new Date() },
          });
          if (claimed.count !== 1) {
            throw new Error(
              "This voucher is no longer awaiting auditor confirmation. Refresh and retry."
            );
          }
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
            const reverted = await tx.jobExpenseClaim.updateMany({
              where: { id: claim.id, paidAmount: claim.paidAmount },
              data: {
                paidAmount: newPaid,
                status: newPaid <= 0 ? "pending" : "partially_paid",
                paidAt: newPaid <= 0 ? null : undefined,
              },
            });
            if (reverted.count !== 1) {
              throw new Error(
                "A claim on this voucher changed while it was being sent back. Refresh and retry."
              );
            }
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
    return apiErrorResponse(err, "POST /api/jobs/expenses");
  }
}
