export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { resolveErpActorFromRequest } from "@/lib/auth/erpActor";
import { pktTodayStart, pktParts, pktStartOfDay } from "@/lib/pktTime";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import {
  branchScopeOrError,
  branchWhere,
  filterByAuditStampedBranch,
} from "@/app/api/dashboards/_branchScope";

// In-flight coalescing (scaling fix 2026-12-14): this endpoint runs ~25
// parallel queries and contains money / attendance / job-state figures, so
// it must NEVER be TTL-cached. But N admins (or one dashboard polling
// while a slow computation is still running) firing the same range at the
// same moment should share ONE computation instead of stampeding the pool
// N times. A coalesced caller gets figures as of the moment the shared
// computation started — exactly what its own request would have produced
// had it started then; nothing is served stale after completion because
// the entry is dropped as soon as the promise settles. The response
// contains no per-user fields (admin-only, verified), so sharing across
// admin callers is safe. Actor check happens inside, before any data read,
// and a 403 result is never shared with a different caller because the
// key includes the actor role.
const inFlightStats = new Map<string, Promise<NextResponse>>();

export async function GET(req: NextRequest) {
  const actor = resolveErpActorFromRequest(req);
  const range = new URL(req.url).searchParams.get("range") || "this_month";
  // Branch-scoped figures: never share a computation across actors or
  // branch selections (a branch admin must not receive the consolidated
  // numbers a super admin just requested, or vice versa).
  const branchSelection =
    req.headers.get("x-branch-id") || req.cookies.get("wms_branch")?.value || "";
  const key = `${actor.id}:${actor.role}:${range}:${branchSelection}`;
  const existing = inFlightStats.get(key);
  if (existing) {
    const shared = await existing;
    // Clone: a NextResponse body can only be consumed once.
    return shared.clone();
  }
  const promise = computeDashboardStats(req);
  inFlightStats.set(key, promise);
  try {
    return await promise;
  } finally {
    if (inFlightStats.get(key) === promise) inFlightStats.delete(key);
  }
}

async function computeDashboardStats(req: NextRequest) {
  try {
    const actor = resolveErpActorFromRequest(req);
    // QA 2026-12-14 (P2 manager blind spot): the manager approves
    // PR/PO/payroll and holds financial_reports, but the dashboard was
    // admin-only. Manager = all operational rights (role spec), so the
    // dashboard opens to admin + manager; other roles stay out.
    if (actor.role !== "admin" && actor.role !== "manager" && actor.role !== "branch_admin") {
      return NextResponse.json(
        { error: "Forbidden: Dashboards are restricted to Administrators and Managers.", code: "FORBIDDEN" },
        { status: 403 }
      );
    }

    // Multi-branch: every aggregate below is restricted to the selected
    // branch; Super Admin "all" stays consolidated (branchWhere = {}).
    // Customers are SHARED company-wide (chosen default), so the customer
    // count is deliberately unfiltered. The product catalogue is shared
    // too; branch stock comes from the branch-scoped StockLedger.
    const { scope, error: branchError } = await branchScopeOrError(req, actor);
    if (branchError) return branchError;
    const bw = branchWhere(scope);

    const { searchParams } = new URL(req.url);
    const range = searchParams.get("range") || "this_month";

    // Date range filter helper
    const now = new Date();
    let startDate: Date | undefined;

    // Calendar ranges start on Pakistan calendar boundaries (the server
    // clock is not PKT, so local Date constructions would start the range
    // on the server's day/month, not Pakistan's).
    const rangeParts = pktParts(now);
    if (range === "today") {
      startDate = pktTodayStart(now);
    } else if (range === "this_week") {
      startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    } else if (range === "this_month") {
      startDate = pktStartOfDay(rangeParts.year, rangeParts.month, 1);
    } else if (range === "this_quarter") {
      startDate = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    } else if (range === "this_year") {
      startDate = pktStartOfDay(rangeParts.year, 0, 1);
    }

    const dateFilter = startDate ? { gte: startDate } : undefined;
    const jobWhere = { ...(dateFilter ? { createdAt: dateFilter } : {}), ...bw };

    const todayStart = pktTodayStart(); // PKT midnight (server runs in UTC)

    // PKT month boundaries for the month-over-month revenue query below
    // (hoisted so that query can join the parallel batch instead of running
    // as a lone sequential round-trip after it).
    const pNow = pktParts(now);
    const thisMonthStart = pktStartOfDay(pNow.year, pNow.month, 1);
    const lastMonthStart = pktStartOfDay(pNow.year, pNow.month - 1, 1);

    // The AR control account (for the paid-to-date aggregation in the batch).
    const arAccountForStats = await AccountMappingService.resolveAccount({
      transactionType: "customer_payment_receivable",
    }).catch(() => null);

    // Parallel queries to fetch core entities
    const [
      jobs,
      customers,
      technicians,
      allEmployees,
      invoices,
      accounts,
      journalEntries,
      products,
      pendingRequestsCount,
      pendingReturnsCount,
      attendancesToday,
      pendingLeaveCount,
      advances,
      feedbackCalls,
      projects,
      ledgerEntries,
      workshopJobs,
      workshopTools,
      workshopScrap,
      momInvoices,
      trendInvoices,
      trendJobs,
      arLines,
      ledgerStockBalances,
      techRatingRows,
    ]: any = await Promise.all([
      // Select whitelist: the metrics below read only a handful of job
      // fields, but a bare include pulled every Job scalar (incl. the
      // base64 completionPhotos) plus the full customer / assigned
      // Employee records (incl. faceEmbedding) for the whole range.
      prisma.job.findMany({
        where: jobWhere,
        select: {
          id: true,
          status: true,
          isFoc: true,
          discountAmount: true,
          qualityFlag: true,
          assignedTechnicianId: true,
          createdAt: true,
          items: {
            select: { quantityActual: true, quantityPlanned: true, unitRate: true },
          },
          hisaabSettlements: {
            where: { status: { not: "superseded" } },
            select: { amountCollected: true, amountExpected: true },
          },
          expenseClaims: { select: { amount: true } },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.customer.count(), // SHARED customers: no branch filter (see above)
      prisma.employee.findMany({
        where: { role: "technician", active: true, ...bw },
        select: {
          id: true,
          name: true,
          phone: true,
          // Only the count and (for the availability derivation below) the
          // status of each active job are read — not the full job rows.
          // "Paused" is included to mirror /api/technicians' active set.
          jobs: {
            where: { status: { in: ["InProgress", "Assigned", "Accepted", "Paused"] }, ...bw },
            select: { id: true, status: true },
          },
        },
      }),
      // Headcount by department only — aggregate in the DB instead of
      // shipping every active employee row to count them here.
      prisma.employee.groupBy({
        by: ["department"],
        where: { active: true, ...bw },
        _count: { _all: true },
      }),
      prisma.invoice.findMany({
        where: { ...(dateFilter ? { createdAt: dateFilter } : {}), ...bw },
        select: { id: true, amount: true, status: true, createdAt: true, discountAmount: true },
      }),
      prisma.account.count({ where: bw }),
      // Recent journal entries = journal vouchers only, same rule as the
      // General Journal list (system postings flooded this before).
      prisma.journalEntry.findMany({
        where: { refType: "manual_journal", ...bw },
        take: 8,
        orderBy: { createdAt: "desc" },
        // Only id/date/memo/refType + line debits are read below; the old
        // include also shipped every line's full Account row.
        select: {
          id: true,
          date: true,
          memo: true,
          refType: true,
          lines: { select: { debit: true } },
        },
      }),
      prisma.product.findMany({
        select: {
          id: true,
          name: true,
          sku: true,
          stockQuantity: true,
          reorderLevel: true,
          costPrice: true,
          unit: true,
        },
      }),
      // Only the pending counts are read from these two — count in the DB
      // instead of fetching every row with its job + customer attached.
      // (StockReturn has no status column, so every row counted before.)
      // Pending = awaiting the storekeeper: requests not yet fully issued
      // (the old `not: "issued"` also counted REJECTED requests as pending
      // work) and returns not yet acknowledged (the old count was every
      // return ever filed).
      prisma.inventoryRequest.count({
        where: {
          ...(dateFilter ? { createdAt: dateFilter } : {}),
          ...bw,
          status: { in: ["pending", "partially_issued"] },
        },
      }),
      prisma.stockReturn.count({
        where: {
          ...(dateFilter ? { createdAt: dateFilter } : {}),
          ...bw,
          acknowledgedAt: null,
        },
      }),
      prisma.attendanceLog.findMany({
        where: {
          timestamp: { gte: todayStart },
          ...bw,
        },
        select: { employeeId: true, result: true, notes: true, timestamp: true },
      }),
      prisma.leaveRequest.count({
        where: { status: "pending", ...bw },
      }),
      prisma.employeeAdvance.aggregate({
        where: { status: "approved", ...bw },
        _sum: { amount: true },
      }),
      prisma.feedbackCall.findMany({
        where: { ...(dateFilter ? { calledAt: dateFilter } : {}), ...bw },
        select: {
          id: true,
          outcome: true,
          remarks: true,
          calledAt: true,
          job: {
            select: {
              jobNumber: true,
              customer: { select: { name: true } },
              assignedTechnician: { select: { name: true } },
            },
          },
        },
        orderBy: { calledAt: "desc" },
      }),
      prisma.project.findMany({
        where: bw,
        select: {
          id: true,
          name: true,
          contractValue: true,
          status: true,
          customer: { select: { name: true } },
        },
      }),
      // Per-technician/type totals aggregated in the DB; the old findMany
      // shipped the entire ledger history on every dashboard hit.
      prisma.technicianLedgerEntry.groupBy({
        by: ["technicianId", "type"],
        _sum: { amount: true },
      }),
      prisma.workshopJobCard.findMany({
        where: bw,
        // Select whitelist (scaling fix 2026-12-14): the old deep include
        // shipped the full Customer + assigned Employee (incl.
        // faceEmbedding) + every requisition's Product + scrap/tool-issue
        // relations for every job card ever, on every dashboard hit. The
        // dashboard reads the scalars below + requisition rows + status
        // log notes; all of those are kept verbatim.
        select: {
          id: true,
          jobNumber: true,
          workshopType: true,
          status: true,
          bikeRegNo: true,
          chassisNumber: true,
          engineNumber: true,
          currentKm: true,
          bikeMakeModel: true,
          unitType: true,
          brandModel: true,
          serialNumber: true,
          customerSite: true,
          compressorSpec: true,
          refrigerantType: true,
          customerId: true,
          customerName: true,
          customerPhone: true,
          complaint: true,
          receivedAt: true,
          supervisorName: true,
          supervisorId: true,
          assignedStaffId: true,
          assignedStaffName: true,
          assignedStaffRole: true,
          assignedAt: true,
          inspectionFindings: true,
          workRequired: true,
          estimatedHours: true,
          estimatedCost: true,
          diagnosedAt: true,
          diagnosedBy: true,
          approvalStatus: true,
          managerApprovedAt: true,
          managerApprovedBy: true,
          testingPressurePsi: true,
          testingLeakTest: true,
          testingRunTestAmps: true,
          testingNotes: true,
          testedAt: true,
          testedBy: true,
          workDoneSummary: true,
          completedAt: true,
          completedBy: true,
          closedAt: true,
          closedBy: true,
          closeNotes: true,
          deliveryStatus: true,
          deliveredAt: true,
          deliveredTo: true,
          totalMaterialCost: true,
          totalLabourCost: true,
          totalJobCost: true,
          createdAt: true,
          updatedAt: true,
          requisitions: {
            select: {
              id: true,
              itemCode: true,
              description: true,
              unit: true,
              requestedQty: true,
              issuedQty: true,
              returnedQty: true,
              unitCost: true,
              totalCost: true,
              status: true,
            },
          },
          statusLogs: {
            select: {
              id: true,
              fromStatus: true,
              toStatus: true,
              changedBy: true,
              changedAt: true,
              notes: true,
            },
            orderBy: { changedAt: "desc" },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.workshopTool.findMany({
        select: {
          id: true,
          toolCode: true,
          name: true,
          category: true,
          workshopType: true,
          totalQuantity: true,
          availableQuantity: true,
          location: true,
          condition: true,
          issues: {
            where: { status: "issued" },
            select: { id: true, staffName: true, status: true },
          },
        },
        orderBy: { toolCode: "asc" },
      }),
      prisma.workshopScrapItem.findMany({
        where: Object.keys(bw).length ? { jobCard: bw } : {},
        select: {
          id: true,
          jobCardId: true,
          workshopType: true,
          itemDescription: true,
          quantity: true,
          unit: true,
          customerKept: true,
          status: true,
          disposalValue: true,
          createdAt: true,
          jobCard: { select: { id: true, jobNumber: true } },
        },
        orderBy: { createdAt: "desc" },
      }),
      // Month-over-month + trend revenue inputs: INVOICES are the canonical
      // billed-revenue source (the old job-items recomputation used its own
      // formula — status exactly "Finalized", no tax — that disagreed with
      // billing, and the trend series was fabricated from multipliers).
      prisma.invoice.findMany({
        where: { createdAt: { gte: lastMonthStart }, status: { not: "cancelled" }, ...bw },
        select: { amount: true, createdAt: true },
      }),
      prisma.invoice.findMany({
        where: { createdAt: { gte: pktStartOfDay(pNow.year, pNow.month - 5, 1) }, status: { not: "cancelled" }, ...bw },
        select: { amount: true, createdAt: true },
      }),
      prisma.job.findMany({
        where: { createdAt: { gte: pktStartOfDay(pNow.year, pNow.month - 5, 1) }, ...bw },
        select: { createdAt: true },
      }),
      // AR paid-to-date per invoice, from the AR account's own journal
      // lines (same measure as CustomerReceiptService.paidToDate).
      prisma.journalLine.findMany({
        where: {
          journalEntry: { refType: "customer_payment", status: "posted", ...bw },
          accountId: arAccountForStats?.id || "__none__",
        },
        select: {
          debit: true,
          credit: true,
          journalEntry: { select: { refId: true } },
        },
      }),
      // Ledger-derived stock balances (FIX-ALL #1): warehouse stock and
      // low-stock on this dashboard are decided from the StockLedger,
      // not the Product counter.
      prisma.stockLedger.groupBy({
        by: ["productId", "direction"],
        where: bw,
        _sum: { qty: true },
      }),
      // REAL customer ratings (FIX-ALL #9): every FeedbackCall that carries
      // a 1–5 customer rating, attributed to the job's technician. All-time
      // (a technician's rating is not a range metric).
      prisma.feedbackCall.findMany({
        where: { rating: { not: null }, ...bw },
        select: {
          rating: true,
          job: { select: { assignedTechnicianId: true } },
        },
      }),
    ]);

    // WorkshopTool has no branchId column: ownership comes from the
    // audit stamp written when the tool was created (legacy = Main).
    const scopedWorkshopTools = await filterByAuditStampedBranch(
      scope,
      "WorkshopTool",
      workshopTools || []
    );

    const ledgerStockByProduct = new Map<string, number>();
    for (const row of ledgerStockBalances || []) {
      const signed = (Number(row._sum.qty) || 0) * (row.direction === "out" ? -1 : 1);
      ledgerStockByProduct.set(
        row.productId,
        Math.round(((ledgerStockByProduct.get(row.productId) || 0) + signed) * 1000) / 1000
      );
    }
    // technicianId -> { sum, count } of real customer ratings
    const ratingAggByTech = new Map<string, { sum: number; count: number }>();
    for (const row of techRatingRows || []) {
      const techId = row.job?.assignedTechnicianId;
      if (!techId || typeof row.rating !== "number") continue;
      const agg = ratingAggByTech.get(techId) || { sum: 0, count: 0 };
      agg.sum += row.rating;
      agg.count += 1;
      ratingAggByTech.set(techId, agg);
    }

    // 1. EXECUTIVE / BUSINESS OVERVIEW METRICS
    // Billed revenue comes from INVOICES — the same documents the GL
    // revenue and the customer sub-ledger follow. This loop previously
    // recomputed revenue from job items with its own formula (status
    // exactly "Finalized" — Verified jobs vanished — and no tax), so the
    // dashboard disagreed with billing by construction.
    let totalActualCosts = 0;
    for (const j of jobs) {
      for (const exp of j.expenseClaims || []) totalActualCosts += exp.amount || 0;
    }
    const liveInvoices = invoices.filter((i: any) => i.status !== "cancelled");
    const totalRevenue = liveInvoices.reduce((s: number, i: any) => s + (i.amount || 0), 0);
    const totalDiscountGiven = liveInvoices.reduce((s: number, i: any) => s + (i.discountAmount || 0), 0);

    const netRevenue = Math.round(totalRevenue * 100) / 100;
    const grossProfit = Math.max(0, netRevenue - totalActualCosts);
    const grossMarginPct = netRevenue > 0 ? (grossProfit / netRevenue) * 100 : 0;

    const totalJobsCount = jobs.length;
    const completedJobs = jobs.filter((j: any) =>
      ["CompletedPendingVerification", "Finalized", "Verified"].includes(j.status)
    ).length;
    const inProgressJobs = jobs.filter((j: any) =>
      ["InProgress", "Assigned", "Accepted"].includes(j.status)
    ).length;
    const unassignedJobs = jobs.filter(
      (j: any) => !j.assignedTechnicianId || j.status === "Created"
    ).length;
    const disputedJobs = jobs.filter((j: any) => j.qualityFlag === "disputed").length;
    const completionRate = totalJobsCount > 0 ? (completedJobs / totalJobsCount) * 100 : 0;

    // 2. TECHNICIANS & FIELD OPS METRICS
    // Availability derivation — mirrors /api/technicians: a technician is
    // checked in when their latest punch today is not a check-out; checked
    // in + an InProgress job = "On Job"; checked in with no active job =
    // "Available". The Employee model has NO currentStatus column, so the
    // old code read tech.currentStatus (always undefined): the leaderboard
    // defaulted everyone to "Available" while the available count — taken
    // from the same raw field — was always 0. Both now use this one
    // derivation, so the count and the leaderboard can never disagree.
    const logsByTech = new Map<string, any[]>();
    for (const a of attendancesToday) {
      const arr = logsByTech.get(a.employeeId);
      if (arr) arr.push(a);
      else logsByTech.set(a.employeeId, [a]);
    }
    const deriveTechStatus = (tech: any): string => {
      const logs = (logsByTech.get(tech.id) || [])
        .slice()
        .sort((x: any, y: any) => new Date(y.timestamp).getTime() - new Date(x.timestamp).getTime());
      const latest = logs[0] || null;
      const isCheckedIn = latest ? !latest.notes?.includes("[CHECK_OUT]") : false;
      const activeJob =
        (tech.jobs || []).find((j: any) => j.status === "InProgress") || (tech.jobs || [])[0];
      if (isCheckedIn) {
        if (activeJob) {
          if (activeJob.status === "InProgress") return "On Job";
          if (activeJob.status === "Paused") return "Paused";
          return "Assigned";
        }
        return "Available";
      }
      if (logs.some((l: any) => l.notes?.includes("[CHECK_OUT]"))) return "Checked Out";
      return "Off Duty";
    };

    const techMetrics = technicians.map((tech: any) => {
      const techJobs = jobs.filter((j: any) => j.assignedTechnicianId === tech.id);
      const techCompleted = techJobs.filter((j: any) =>
        ["CompletedPendingVerification", "Finalized", "Verified"].includes(j.status)
      ).length;
      const techDisputed = techJobs.filter((j: any) => j.qualityFlag === "disputed").length;

      // Net Hisaab balance (ledgerEntries is now DB-aggregated by
      // technician+type; sign rules unchanged, totals identical).
      let balance = 0;
      for (const e of ledgerEntries) {
        if (e.technicianId !== tech.id) continue;
        const amount = e._sum?.amount || 0;
        if (e.type === "advance" || e.type === "hisaab_given") balance += amount;
        else if (e.type === "expense_owed") balance -= amount;
        else if (e.type === "expense_paid") balance += amount;
      }

      // Check attendance
      const isPresentToday = attendancesToday.some((a: any) => a.employeeId === tech.id);

      // REAL rating (FIX-ALL #9): the average of the customer's 1–5 star
      // ratings recorded on feedback calls for this technician's jobs.
      // No ratings → null, and the UI shows "No ratings yet" — a number is
      // never invented (the old synthetic formula is gone).
      const ratingAgg = ratingAggByTech.get(tech.id);
      return {
        id: tech.id,
        name: tech.name,
        phone: tech.phone,
        currentStatus: deriveTechStatus(tech),
        activeJobsCount: tech.jobs?.length || 0,
        completedJobsCount: techCompleted,
        disputeCount: techDisputed,
        rating: ratingAgg ? Math.round((ratingAgg.sum / ratingAgg.count) * 10) / 10 : null,
        ratingCount: ratingAgg?.count || 0,
        netHisaabBalance: Math.round(balance * 100) / 100,
        isPresentToday,
      };
    });

    const techAvailable = techMetrics.filter((t: any) => t.currentStatus === "Available").length;
    const techOnJob = techMetrics.filter((t: any) => t.currentStatus === "On Job").length;

    // 3. FINANCE & ACCOUNTS METRICS
    // Paid-to-date per invoice from the AR journal lines: a partially-paid
    // invoice previously counted its FULL amount as unpaid and none of
    // its receipts as paid.
    const paidByInvoice = new Map<string, number>();
    for (const l of arLines || []) {
      const refId = l.journalEntry?.refId;
      if (!refId) continue;
      paidByInvoice.set(refId, Math.round(((paidByInvoice.get(refId) || 0) + (l.credit - l.debit)) * 100) / 100);
    }
    const paidOf = (inv: any) =>
      inv.status === "paid" ? inv.amount || 0 : Math.min(inv.amount || 0, Math.max(0, paidByInvoice.get(inv.id) || 0));
    const totalInvoiced = liveInvoices.reduce((s: number, i: any) => s + (i.amount || 0), 0);
    const totalPaid = liveInvoices.reduce((s: number, i: any) => s + paidOf(i), 0);
    const totalUnpaid = liveInvoices.reduce(
      (s: number, i: any) => s + Math.max(0, (i.amount || 0) - paidOf(i)),
      0
    );

    // Aging buckets on the OUTSTANDING balance of each open invoice
    const nowMs = Date.now();
    let arUnder30 = 0;
    let ar30to60 = 0;
    let ar60Plus = 0;

    for (const inv of liveInvoices) {
      const outstanding = Math.max(0, (inv.amount || 0) - paidOf(inv));
      if (outstanding <= 0.005) continue;
      const ageDays = (nowMs - new Date(inv.createdAt).getTime()) / (1000 * 60 * 60 * 24);
      if (ageDays <= 30) arUnder30 += outstanding;
      else if (ageDays <= 60) ar30to60 += outstanding;
      else ar60Plus += outstanding;
    }

    // Collections from Hisaab
    let totalCashCollected = 0;
    let totalCashExpected = 0;
    for (const j of jobs) {
      for (const h of j.hisaabSettlements || []) {
        totalCashCollected += h.amountCollected || 0;
        totalCashExpected += h.amountExpected || 0;
      }
    }

    // 4. INVENTORY & WAREHOUSE METRICS
    let totalStockValuation = 0;
    let lowStockCount = 0;

    const inventoryList = products.map((p: any) => {
      // Warehouse stock is LEDGER-DERIVED (FIX-ALL #1): the StockLedger is
      // the source of truth; the Product counter rides along and any
      // difference is exposed as stockVariance (never masked — the old
      // Math.max(0, …) mask hid negative stock, the exact variance signal
      // the warehouse team needs to see).
      const currentStock = ledgerStockByProduct.get(p.id) ?? 0;
      const effectiveStock = currentStock;
      const counterStock = typeof p.stockQuantity === "number" ? p.stockQuantity : 0;
      // Inventory asset valuation uses cost price (or unit price if cost is 0)
      const valuationRate = p.costPrice > 0 ? p.costPrice : p.unitPrice || 0;
      const value = effectiveStock * valuationRate;
      totalStockValuation += value;

      const minLevel = p.reorderLevel ?? p.minStockLevel ?? 5;
      if (effectiveStock <= minLevel) {
        lowStockCount++;
      }

      return {
        id: p.id,
        name: p.name,
        category: p.category || "HVAC Material",
        sku: p.sku || `SKU-${p.id.slice(0, 6).toUpperCase()}`,
        currentStock: effectiveStock,
        counterStock,
        stockVariance: Math.round((counterStock - effectiveStock) * 1000) / 1000,
        unitPrice: p.unitPrice || valuationRate,
        value,
        isLow: effectiveStock <= minLevel,
      };
    });

    const pendingRequests = pendingRequestsCount;
    const pendingReturns = pendingReturnsCount;

    // 5. HRM & WORKFORCE METRICS
    const totalStaff = (allEmployees || []).reduce((s: number, g: any) => s + (g._count?._all || 0), 0);
    // Present today = UNIQUE employees with a passing attendance result today,
    // the same definition HrmService uses for HRM Attendance (not raw log rows,
    // which double-count check-outs / repeat punches and include failures).
    const presentTodayCount = new Set(
      attendancesToday.filter((a: any) => a.result === "pass").map((a: any) => a.employeeId)
    ).size;
    const attendancePct = totalStaff > 0 ? (presentTodayCount / totalStaff) * 100 : 0;
    const pendingLeaves = pendingLeaveCount;
    const totalAdvancesAmount = advances?._sum?.amount || 0;

    const deptCounts: Record<string, number> = {};
    for (const g of allEmployees || []) {
      const dept = g.department || "Operations";
      deptCounts[dept] = (deptCounts[dept] || 0) + (g._count?._all || 0);
    }

    // 6. CUSTOMER CARE & FEEDBACK METRICS
    const totalCalls = feedbackCalls.length;
    const satisfiedCalls = feedbackCalls.filter((c: any) =>
      c.outcome === "approved" || c.outcome === "satisfied" || c.outcome === "RESOLVED_SATISFIED" || c.status === "satisfied"
    ).length;
    const csatScore = totalCalls > 0 ? Math.round((satisfiedCalls / totalCalls) * 50) / 10 : 0;
    const disputeResolutionPct = totalJobsCount > 0 ? ((totalJobsCount - disputedJobs) / totalJobsCount) * 100 : 100;

    // 7. COMMERCIAL PROJECTS (BOQ) METRICS
    const totalProjectsVal = projects.reduce((sum: number, p: any) => sum + (p.contractValue || 0), 0);
    const activeProjectsCount = projects.filter((p: any) => p.status === "active").length;
    const completedProjectsCount = projects.filter((p: any) => p.status === "completed").length;

    // Monthly trend series for visual graphs — REAL monthly sums from
    // invoices and job creations over the last 6 PKT months. This series
    // was previously FABRICATED: fixed multipliers (×0.65, ×0.75, ×0.9…)
    // of the current range's totals, labelled Apr–Aug regardless of the
    // actual date.
    const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const revenueTrend: Array<{ name: string; revenue: number; jobs: number }> = [];
    for (let back = 5; back >= 0; back--) {
      const parts = pktParts(pktStartOfDay(pNow.year, pNow.month - back, 15));
      const key = `${parts.year}-${parts.month}`;
      revenueTrend.push({ name: MONTH_NAMES[parts.month], revenue: 0, jobs: 0 });
      const slot = revenueTrend[revenueTrend.length - 1];
      for (const inv of trendInvoices || []) {
        const ip = pktParts(new Date(inv.createdAt));
        if (`${ip.year}-${ip.month}` === key) slot.revenue += inv.amount || 0;
      }
      for (const jb of trendJobs || []) {
        const jp = pktParts(new Date(jb.createdAt));
        if (`${jp.year}-${jp.month}` === key) slot.jobs += 1;
      }
      slot.revenue = Math.round(slot.revenue);
    }

    // Month-over-month change of billed revenue (invoices, PKT months).
    let revThisMonth = 0;
    let revLastMonth = 0;
    for (const inv of momInvoices || []) {
      if (new Date(inv.createdAt) >= thisMonthStart) revThisMonth += inv.amount || 0;
      else revLastMonth += inv.amount || 0;
    }
    const revenueMomPct =
      revLastMonth > 0 ? Math.round(((Math.max(0, revThisMonth) - revLastMonth) / revLastMonth) * 1000) / 10 : null;

    return NextResponse.json({
      branch: { mode: scope.mode, branchId: scope.branchId },
      overview: {
        totalRevenue: Math.round(netRevenue),
        revenueMomPct,
        grossProfit: Math.round(grossProfit),
        grossMarginPct: Math.round(grossMarginPct * 10) / 10,
        totalJobsCount,
        completedJobs,
        inProgressJobs,
        unassignedJobs,
        completionRate: Math.round(completionRate * 10) / 10,
        activeCustomersCount: typeof customers === "number" ? customers : (customers as any)?.length || 0,
        csatScore,
        attendancePct: Math.round(attendancePct),
        totalStockValuation: Math.round(totalStockValuation),
        totalProjectsVal: Math.round(totalProjectsVal),
        disputedJobs,
        revenueTrend,
      },
      technicians: {
        total: technicians.length,
        available: techAvailable,
        onJob: techOnJob,
        leaderboard: techMetrics.sort((a: any, b: any) => b.completedJobsCount - a.completedJobsCount),
      },
      finance: {
        totalInvoiced: Math.round(totalInvoiced),
        totalPaid: Math.round(totalPaid),
        totalUnpaid: Math.round(totalUnpaid),
        arUnder30: Math.round(arUnder30),
        ar30to60: Math.round(ar30to60),
        ar60Plus: Math.round(ar60Plus),
        discountsGiven: Math.round(totalDiscountGiven),
        cashCollected: Math.round(totalCashCollected),
        cashExpected: Math.round(totalCashExpected),
        accountsCount: typeof accounts === "number" ? accounts : (accounts as any)?.length || 0,
        recentJournals: journalEntries.map((j: any) => ({
          id: j.id,
          date: j.date,
          memo: j.memo,
          refType: j.refType,
          totalAmount: j.lines.reduce((s: number, l: any) => s + l.debit, 0),
        })),
      },
      inventory: {
        totalSKUs: products.length,
        totalStockValuation: Math.round(totalStockValuation),
        lowStockCount,
        pendingRequests,
        pendingReturns,
        topItems: inventoryList.slice(0, 8),
      },
      hrm: {
        totalStaff,
        presentToday: presentTodayCount,
        attendancePct: Math.round(attendancePct),
        pendingLeaves,
        totalAdvancesAmount: Math.round(totalAdvancesAmount),
        deptCounts,
      },
      feedback: {
        totalCalls,
        csatScore,
        disputeCount: disputedJobs,
        resolutionPct: Math.round(disputeResolutionPct * 10) / 10,
        recentCalls: feedbackCalls.slice(0, 6).map((c: any) => ({
          id: c.id,
          customerName: c.job?.customer?.name || "Customer",
          jobNumber: c.job?.jobNumber || "—",
          technicianName: c.job?.assignedTechnician?.name || "Unassigned",
          status: c.status,
          notes: c.notes,
          calledAt: c.calledAt,
        })),
      },
      projects: {
        totalProjects: projects.length,
        activeProjects: activeProjectsCount,
        completedProjects: completedProjectsCount,
        totalContractValue: Math.round(totalProjectsVal),
        list: projects.slice(0, 6).map((p: any) => ({
          id: p.id,
          name: p.name,
          customerName: p.customer?.name || "Commercial Client",
          contractValue: p.contractValue,
          status: p.status,
          completionPct: p.completionPct || (p.status === "completed" ? 100 : 45),
        })),
      },
      workshops: {
        total: (workshopJobs || []).length,
        bikeJobsCount: (workshopJobs || []).filter((j: any) => j.workshopType === "bike").length,
        hvacJobsCount: (workshopJobs || []).filter((j: any) => j.workshopType === "hvac").length,
        active: (workshopJobs || []).filter((j: any) => !["Completed", "Closed", "Rejected"].includes(j.status)).length,
        pendingApproval: (workshopJobs || []).filter((j: any) => j.status === "Pending Approval").length,
        inTesting: (workshopJobs || []).filter((j: any) => (j.statusLogs || []).some((l: any) => l.notes?.includes("testing") || l.notes?.includes("Testing"))).length,
        completed: (workshopJobs || []).filter((j: any) => j.status === "Completed").length,
        closed: (workshopJobs || []).filter((j: any) => j.status === "Closed").length,
        totalMaterialCost: Math.round(
          (workshopJobs || []).reduce((acc: number, j: any) => acc + Number(j.totalMaterialCost || 0), 0)
        ),
        toolsTotal: scopedWorkshopTools.length,
        toolsIssued: scopedWorkshopTools.reduce((acc: number, t: any) => acc + (t.issues?.length || 0), 0),
        scrapItemsCount: (workshopScrap || []).length,
        scrapSalesRevenue: Math.round(
          (workshopScrap || [])
            .filter((s: any) => s.status === "sold")
            .reduce((acc: number, s: any) => acc + Number(s.disposalValue || 0), 0)
        ),
        jobsList: workshopJobs || [],
        toolsList: scopedWorkshopTools,
        scrapList: workshopScrap || [],
      },
    });
  } catch (err: any) {
    console.error("Dashboard stats aggregation failed", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
