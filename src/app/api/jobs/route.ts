export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { actorHasPermission, requireJobsPermission, resolveJobsActor } from "@/lib/auth/erpActor";
import {
  canSeeCustomerContactBulk,
  canSeeJobFinancials,
  canSeeTechnicianPhone,
  stripCustomerContact,
} from "@/lib/auth/exposure";
import { prisma } from "@/lib/prisma";
import { JobsService } from "@/lib/services/JobsService";
import { AuditService } from "@/lib/services/AuditService";
import { createCareOfParty } from "@/lib/careOfLedger";
import { generateJobNumber } from "@/lib/sequenceUtils";
import { withClientIdempotency, peekBodyAction } from "@/lib/idempotency";
import { readJsonBodyLimited } from "@/lib/requestBody";
import { isServiceProduct } from "@/lib/inventory/physicalStock";
import {
  jobLineError,
  MAX_JOB_ITEMS,
  MAX_JOB_REMARKS_LENGTH,
  MAX_JOB_TEXT_LENGTH,
  MAX_MANUAL_JOB_NUMBER_LENGTH,
} from "@/lib/jobInputValidation";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const status = searchParams.get("status");
    let technicianId = searchParams.get("technicianId");
    const customerId = searchParams.get("customerId");
    const search = searchParams.get("search");
    const hasInventoryRequest = searchParams.get("hasInventoryRequest") === "true";

    const gate = await requireJobsPermission(req, "jobs.view_directory");
    if (gate.error) return gate.error;
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;

    // Accountant notebook counts over the FULL completed-family set
    // (pass5-02 P5-11): KPI/tab counts were computed client-side from
    // the newest-500 window and silently truncated beyond it. Same
    // definitions as jobs/page.tsx + JobsKpiDashboard.
    if (searchParams.get("view") === "notebook_counts") {
      if (!canSeeJobFinancials(gate.actor) && gate.actor.role !== "accountant") {
        return NextResponse.json({ error: "Forbidden: notebook counts need financial access." }, { status: 403 });
      }
      const COMPLETED = ["CompletedPendingVerification", "Finalized", "Verified"];
      const rows = await prisma.job.findMany({
        where: { status: { in: COMPLETED } },
        select: {
          id: true, status: true, isFoc: true, careOfPartyId: true,
          discountAmount: true, focAmountReceived: true,
          items: { select: { description: true, quantityActual: true, quantityPlanned: true, unitRate: true } },
          discountRequests: { select: { status: true } },
          hisaabSettlements: { select: { status: true, amountCollected: true, amountReceivedByAccountant: true, balanceDue: true } },
          expenseClaims: { select: { status: true, amount: true, paidAmount: true } },
        },
      });
      const invRows = rows.length
        ? await prisma.invoice.findMany({
            where: { jobId: { in: rows.map((r) => r.id) }, status: { not: "cancelled" } },
            select: { jobId: true, amount: true, amountPaid: true, balanceDue: true },
            orderBy: { createdAt: "desc" },
          })
        : [];
      const invByJob = new Map<string, any>();
      for (const inv of invRows) if (inv.jobId && !invByJob.has(inv.jobId)) invByJob.set(inv.jobId, inv);
      const r2 = (n: number) => Math.round(n * 100) / 100;
      let discount = 0, uncollected = 0, uncollectedTotal = 0;
      let receivables = 0, receivablesTotal = 0, collected = 0, collectedTotal = 0;
      let pendingExp = 0, pendingExpTotal = 0, pendingExpTab = 0;
      for (const j of rows as any[]) {
        if (j.discountRequests?.some((r: any) => r.status === "pending") ||
            j.items?.some((it: any) => it.description?.includes("[Discount Requested:"))) discount++;
        const itemsTotal = (j.items || []).reduce(
          (sum: number, it: any) => sum + (it.quantityActual ?? it.quantityPlanned) * (Number(it.unitRate) || 0), 0);
        const net = Math.max(0, itemsTotal - (Number(j.discountAmount) || 0));
        let outstanding: number;
        const inv = invByJob.get(j.id);
        if (j.isFoc || j.careOfPartyId) outstanding = Math.max(0, r2(net - (Number(j.focAmountReceived) || 0)));
        else if (inv) outstanding = Math.max(0, r2(inv.balanceDue ?? inv.amount - (inv.amountPaid || 0)));
        else {
          const st = (j.hisaabSettlements || []).filter((s: any) => s.status !== "superseded");
          outstanding = st.length
            ? Math.max(0, r2(st.reduce((sum: number, s: any) => sum + (Number(s.balanceDue) || 0), 0)))
            : r2(net);
        }
        if (outstanding > 0.005) { uncollected++; uncollectedTotal = r2(uncollectedTotal + outstanding); }
        const settlements = (j.hisaabSettlements || []).filter((s: any) => s.status !== "superseded");
        const recv = settlements.reduce(
          (sum: number, s: any) => sum + Math.max(0, (Number(s.amountCollected) || 0) - (Number(s.amountReceivedByAccountant) || 0)), 0);
        if (settlements.some((s: any) => (Number(s.amountCollected) || 0) > (Number(s.amountReceivedByAccountant) || 0))) {
          receivables++; receivablesTotal = r2(receivablesTotal + recv);
        }
        if (settlements.some((s: any) => (Number(s.amountReceivedByAccountant) || 0) > 0 || s.status === "posted")) {
          collected++;
          collectedTotal = r2(collectedTotal + settlements.reduce(
            (sum: number, s: any) => sum + (Number(s.amountReceivedByAccountant) || (s.status === "posted" ? Number(s.amountCollected) || 0 : 0)), 0));
        }
        if (j.expenseClaims?.some((c: any) => c.status === "pending")) pendingExpTab++;
        if (j.expenseClaims?.some((c: any) => c.status === "pending" || c.status === "partially_paid")) {
          pendingExp++;
          pendingExpTotal = r2(pendingExpTotal + (j.expenseClaims || []).reduce((sum: number, c: any) =>
            c.status === "pending" ? sum + (Number(c.amount) || 0)
            : c.status === "partially_paid" ? sum + Math.max(0, (Number(c.amount) || 0) - (Number(c.paidAmount) || 0))
            : sum, 0));
        }
      }
      return NextResponse.json({
        completed: rows.length,
        discountRequested: discount,
        uncollectedPayments: uncollected,
        uncollectedTotal,
        receivablesFromTech: receivables,
        receivablesTotal,
        techPaymentsCollected: collected,
        collectedTotal,
        pendingExpenses: pendingExp,
        pendingExpensesTotal: pendingExpTotal,
        pendingExpensesTab: pendingExpTab,
      });
    }
    if (gate.actor.role === "technician") {
      // A field user can only list jobs assigned to their own account, even if
      // a different technicianId is supplied in the URL.
      technicianId = gate.actor.id;
    }

    const where: any = {};
    if (customerId) where.customerId = customerId;
    if (status && status !== "ALL") where.status = status;
    // Accountant completed-only, server-side (QA 2026-12-25 P2-2): the
    // jobs page filtered to completed-family statuses, but the API
    // returned every status to an accountant login. Intersect any
    // requested status with the accountant-visible set.
    if ((gate.actor.role || "").toLowerCase() === "accountant") {
      const ACCOUNTANT_VISIBLE_STATUSES = ["CompletedPendingVerification", "Finalized", "Verified"];
      where.status = status && status !== "ALL"
        ? (ACCOUNTANT_VISIBLE_STATUSES.includes(status) ? status : "__no_accountant_jobs__")
        : { in: ACCOUNTANT_VISIBLE_STATUSES };
    }
    if (technicianId) {
      // Include jobs where tech is primary assignee OR active JobAssignment member
      where.OR = [
        { assignedTechnicianId: technicianId },
        {
          assignments: {
            some: {
              technicianId,
              status: { not: "Removed" },
            },
          },
        },
      ];
    }
    if (hasInventoryRequest) {
      where.inventoryRequests = { some: {} };
    }
    if (search) {
      // Case-insensitive (Jobs QA 2026-12-14): a lowercase marker found
      // nothing while the uppercase form found every job.
      const searchClause = [
        { jobNumber: { contains: search, mode: "insensitive" } },
        { manualJobNumber: { contains: search, mode: "insensitive" } },
        { remarks: { contains: search, mode: "insensitive" } },
        { customer: { name: { contains: search, mode: "insensitive" } } },
      ];
      if (where.OR) {
        where.AND = [{ OR: where.OR }, { OR: searchClause }];
        delete where.OR;
      } else {
        where.OR = searchClause;
      }
    }

    // Lite list for the field app (?view=mobile): explicit select whitelist
    // instead of the deep include below. Drops the heavy payload — the
    // completionPhotos JSON (base64 proof photos), the full Employee record
    // (incl. the 512-value faceEmbedding) and the unbounded hisaab /
    // inventory-request / stock-return / status-history collections — that
    // list screens never display. The full payload stays available from
    // GET /api/jobs/[id], which the app's detail screen already uses.
    // expenseClaims is deliberately kept: the app's Expenses tab reads
    // claims straight off the list payload and has no other data source.
    // Items and claims are field-whitelisted (app audit E2, 2026-12-08),
    // and since the 2026-12-16 audit the list ships NO receipt photo
    // bodies at all: receiptUrl base64 (avg 449 KB, max 1 MB in prod)
    // rode every poll. Claims carry `hasReceipt` instead; the photo is
    // fetched on demand via GET /api/jobs/expenses?receiptFor=<claimId>
    // (or the job detail). Nested collections are capped so one job
    // cannot bloat the page. Supports limit + cursor pagination and
    // updatedSince, which filters on Job.updatedAt (added 2026-12-16)
    // so status/assignment changes to older jobs reach incremental sync.
    if (searchParams.get("view") === "mobile") {
      const LITE_ITEM_SELECT = {
        id: true,
        jobId: true,
        description: true,
        quantityPlanned: true,
        quantityActual: true,
        unitRate: true,
      } as const;
      const LITE_CLAIM_SELECT = {
        id: true,
        jobId: true,
        technicianId: true,
        amount: true,
        note: true,
        category: true,
        allocationGroupId: true,
        // Selected only to derive hasReceipt below; stripped before the
        // response is built so no base64 body ships in the list.
        receiptUrl: true,
        status: true,
        paidAt: true,
        paidAmount: true,
        lateAdjustment: true,
        source: true,
        expenseDate: true,
        createdAt: true,
      } as const;
      const rawLimit = parseInt(searchParams.get("limit") || "200", 10);
      const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 200, 1), 500);
      const cursor = searchParams.get("cursor");
      const updatedSince = searchParams.get("updatedSince");
      if (updatedSince) {
        const since = new Date(updatedSince);
        if (!isNaN(since.getTime())) {
          where.updatedAt = { gte: since };
        }
      }

      const page = await prisma.job.findMany({
        where,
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
          updatedAt: true,
          finalizedAt: true,
          verifiedAt: true,
          customer: {
            select: {
              id: true,
              name: true,
              phone: true,
              addressText: true,
              lat: true,
              lng: true,
            },
          },
          assignedTechnician: {
            select: { id: true, name: true, phone: true },
          },
          assignments: {
            where: { status: { not: "Removed" } },
            take: 20,
            select: {
              id: true,
              jobId: true,
              technicianId: true,
              role: true,
              status: true,
              assignedAt: true,
              assignedBy: true,
              acceptedAt: true,
              notes: true,
              technician: { select: { id: true, name: true, phone: true } },
            },
          },
          items: { select: LITE_ITEM_SELECT, take: 100 },
          expenseClaims: {
            select: LITE_CLAIM_SELECT,
            orderBy: { createdAt: "desc" },
            take: 50,
          },
        },
        take: limit + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });

      const hasMore = page.length > limit;
      const stripReceipt = <T extends { receiptUrl?: string | null }>(claim: T) => {
        const { receiptUrl, ...rest } = claim;
        return { ...rest, hasReceipt: Boolean(receiptUrl) };
      };
      const litePage = hasMore ? page.slice(0, limit) : page;
      const liteIsTechnician = gate.actor.role === "technician";
      const liteSeeContact = liteIsTechnician || canSeeCustomerContactBulk(gate.actor);
      const liteSeePhone = liteIsTechnician || canSeeTechnicianPhone(gate.actor);
      const liteSeeMoney = liteIsTechnician || canSeeJobFinancials(gate.actor);
      const liteJobs =
        !liteSeeContact || !liteSeePhone || !liteSeeMoney
          ? litePage.map((j: any) => ({
              ...j,
              ...(liteSeeMoney ? {} : { discountAmount: null, focAmountReceived: null }),
              customer: liteSeeContact ? j.customer : stripCustomerContact(j.customer),
              assignedTechnician: j.assignedTechnician
                ? { ...j.assignedTechnician, phone: liteSeePhone ? j.assignedTechnician.phone : "" }
                : j.assignedTechnician,
              assignments: (j.assignments || []).map((a: any) => ({
                ...a,
                technician: a.technician
                  ? { ...a.technician, phone: liteSeePhone ? a.technician.phone : "" }
                  : a.technician,
              })),
              items: liteSeeMoney ? j.items : (j.items || []).map((it: any) => ({ ...it, unitRate: null })),
              expenseClaims: liteSeeMoney ? (j.expenseClaims || []).map(stripReceipt) : [],
            }))
          : litePage.map((job: any) => ({
              ...job,
              expenseClaims: (job.expenseClaims || []).map(stripReceipt),
            }));

      // Unallocated expense claims (2026-12-01): a present technician's
      // auto food/petrol for a day with NO eligible job is one claim
      // with jobId NULL, so it is not nested under any job above. Serve
      // those claims flat, scoped to the listed technician, so the
      // app's Expenses tab can show them next to the job-nested ones.
      // This read no longer materialises the rows itself (app audit E3,
      // 2026-12-08): the two scoped auto-expense sync passes that ran
      // here made every phone's 30s poll pay write work on the server.
      // Materialisation stays with the attendance / expense triggers
      // that already run the same sync, so a claim can appear one
      // trigger later than before — never lost, just not forced by a
      // list read.
      let unallocatedExpenseClaims: unknown[] = [];
      // Only the technician themselves (their Expenses tab) or a
      // financials role may read another technician's unallocated
      // claims; receipt photos stay with the owner (J-02).
      if (technicianId && (liteIsTechnician || liteSeeMoney)) {
        try {
          const rows = await prisma.jobExpenseClaim.findMany({
            where: { technicianId, jobId: null },
            select: LITE_CLAIM_SELECT,
            orderBy: { createdAt: "desc" },
            take: 50,
          });
          unallocatedExpenseClaims = rows.map(stripReceipt);
        } catch (err) {
          console.error("Unallocated expense claims fetch failed:", err);
          unallocatedExpenseClaims = [];
        }
      }

      return NextResponse.json({
        jobs: liteJobs,
        nextCursor: hasMore ? liteJobs[liteJobs.length - 1].id : null,
        unallocatedExpenseClaims,
      });
    }

    // Select whitelist instead of a deep include: the full Job row carries
    // completionPhotos (base64 proof photos — ~91% of this payload in
    // production: 2.6 MB of 2.8 MB for 30 jobs) and the full assigned
    // Employee record (incl. the 512-value faceEmbedding). No list consumer
    // reads either — job detail (GET /api/jobs/[id]) serves the photos, and
    // list screens use only the technician's id/name. Everything else the
    // directory, care-of, dispatch and search consumers read is kept.
    //
    // Scaling fix 2026-12-14: expenseClaims was `true`, which shipped every
    // claim's receiptUrl + receiptUrls (base64 receipt photos, duplicated)
    // on every list poll — measured 1.33 MB of the 1.46 MB list payload
    // (76 claims) while no web list consumer reads a receipt field (the
    // directory filters on claim status/note only; receipts live on job
    // detail and /api/jobs/expenses). Nested collections are now explicit
    // whitelists keeping every field list consumers read, so a future
    // heavy column cannot silently re-bloat this payload.
    //
    // Pagination (backward-compatible): the response stays a bare array.
    // ?limit= (default 500, max 1000) + ?cursor=<last job id> page through
    // newest-first; X-Total-Count / X-Has-More / X-Next-Cursor headers
    // carry the paging state for consumers that want it. Existing callers
    // that pass nothing get the 500 most recent matching jobs — identical
    // behaviour until the matching set grows past 500, at which point the
    // header (not silent truncation) is the signal to page or filter.
    const rawLimit = parseInt(searchParams.get("limit") || "500", 10);
    const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 500, 1), 1000);
    const cursor = searchParams.get("cursor");
    const [page, totalCount] = await Promise.all([
      prisma.job.findMany({
        where,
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
          customer: {
            select: {
              id: true,
              name: true,
              phone: true,
              email: true,
              addressText: true,
              lat: true,
              lng: true,
              createdAt: true,
              taxExempt: true,
              ntnNumber: true,
              strnNumber: true,
            },
          },
          careOfParty: {
            select: {
              id: true,
              companyName: true,
              personName: true,
              phone: true,
              ledgerAccountId: true,
              createdAt: true,
            },
          },
          assignedTechnician: {
            select: {
              id: true,
              name: true,
              phone: true,
              designation: true,
              department: true,
              role: true,
              status: true,
              active: true,
            },
          },
          parentJob: { select: { id: true, jobNumber: true, status: true } },
          childJobs: { select: { id: true, jobNumber: true, status: true } },
          assignments: {
            where: { status: { not: "Removed" } },
            select: {
              id: true,
              jobId: true,
              technicianId: true,
              role: true,
              status: true,
              assignedAt: true,
              assignedBy: true,
              acceptedAt: true,
              notes: true,
              technician: { select: { id: true, name: true, phone: true } },
            },
          },
          items: true,
          expenseClaims: {
            // Every claim field EXCEPT receiptUrl/receiptUrls (base64
            // photos — see above). Directory KPI filters read status/note;
            // amounts stay so list totals remain exact.
            select: {
              id: true,
              jobId: true,
              technicianId: true,
              amount: true,
              note: true,
              category: true,
              allocationGroupId: true,
              status: true,
              paidAt: true,
              paidAmount: true,
              lateAdjustment: true,
              approvedBy: true,
              approvedAt: true,
              voidedBy: true,
              voidedAt: true,
              voidReason: true,
              accruedAt: true,
              createdAt: true,
              source: true,
              sourceKey: true,
              expenseDate: true,
            },
          },
          // Discount workflow state (A2): without this the jobs directory and
          // the KPI dashboard could only see the legacy "[Discount Requested:]"
          // description markers, so requests filed through the real
          // JobDiscountRequest workflow were invisible in the jobs list's
          // Discounts filter and the Pending/Approved Discount KPI cards.
          discountRequests: {
            select: {
              id: true,
              status: true,
              requestedAmount: true,
              approvedAmount: true,
              discountType: true,
              discountValue: true,
              createdAt: true,
            },
            orderBy: { createdAt: "desc" },
          },
          hisaabSettlements: {
            select: {
              id: true,
              jobId: true,
              technicianId: true,
              amountExpected: true,
              amountCollected: true,
              isFull: true,
              balanceDue: true,
              nextVisitDate: true,
              discountAmount: true,
              settledBy: true,
              settledAt: true,
              amountReceivedByAccountant: true,
              accountantReceivedBy: true,
              accountantReceivedAt: true,
              accountantNotes: true,
              accountantDepositAccount: true,
              status: true,
            },
            orderBy: { settledAt: "desc" },
          },
          inventoryRequests: {
            select: {
              id: true,
              jobId: true,
              technicianId: true,
              item: true,
              productId: true,
              qtyRequested: true,
              qtyIssued: true,
              status: true,
              createdAt: true,
            },
          },
          stockReturns: {
            select: {
              id: true,
              jobId: true,
              technicianId: true,
              item: true,
              productId: true,
              qtyReturned: true,
              acknowledgedBy: true,
              acknowledgedAt: true,
              createdAt: true,
            },
          },
          statusHistory: {
            select: {
              id: true,
              jobId: true,
              fromStatus: true,
              toStatus: true,
              changedBy: true,
              changedAt: true,
            },
            orderBy: { changedAt: "desc" },
            take: 1,
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      }),
      prisma.job.count({ where }),
    ]);
    const hasMore = page.length > limit;
    const jobsPage = hasMore ? page.slice(0, limit) : page;
    // Invoice outstanding per job for the receivables KPI (pass4 D-14):
    // the KPI previously guessed from items/remarks and ignored office
    // receipts and invoice paid status.
    const invoiceRows = jobsPage.length
      ? await prisma.invoice.findMany({
          where: { jobId: { in: jobsPage.map((j: any) => j.id) }, status: { not: "cancelled" } },
          select: { jobId: true, amount: true, amountPaid: true, balanceDue: true, status: true },
          orderBy: { createdAt: "desc" },
        })
      : [];
    const invoiceByJob = new Map<string, any>();
    for (const inv of invoiceRows) if (inv.jobId && !invoiceByJob.has(inv.jobId)) invoiceByJob.set(inv.jobId, inv);
    const jobs = jobsPage.map((j: any) => {
      const inv = invoiceByJob.get(j.id);
      return {
        ...j,
        // Trust balanceDue over a stale "paid" status (pass5-02 P5-1:
        // cross-job advance marked B paid with balanceDue 2,000 and the
        // notebook showed 0 outstanding for the uncollected job).
        invoiceOutstanding: inv
          ? Math.max(0, Math.round(((inv.balanceDue ?? inv.amount - (inv.amountPaid || 0)) || 0) * 100) / 100)
          : null,
        invoiceStatus: inv?.status ?? null,
      };
    });


    // QA 2026-12-14 (P1 sibling sweep): the directory list shipped every
    // customer's phone/address/coordinates, technician phones and job
    // money (discount/FOC/item rates/hisaab) to any view_directory role
    // (Creator, storekeeper, purchasing...). Strip by permission; a
    // technician's list is already scoped to their own jobs above, where
    // contact + collection amounts are their working data.
    const isTechnician = gate.actor.role === "technician";
    const seeContact = isTechnician || canSeeCustomerContactBulk(gate.actor);
    const seePhone = isTechnician || canSeeTechnicianPhone(gate.actor);
    const seeMoney = isTechnician || canSeeJobFinancials(gate.actor);
    const visibleJobs = (!seeContact || !seePhone || !seeMoney)
      ? jobs.map((j: any) => ({
          ...j,
          ...(seeMoney
            ? {}
            : { discountAmount: null, focAmountReceived: null, hisaabSettlements: [], invoiceOutstanding: null, invoiceStatus: null }),
          customer: seeContact ? j.customer : stripCustomerContact(j.customer),
          careOfParty:
            seeContact || !j.careOfParty ? j.careOfParty : { ...j.careOfParty, phone: null },
          assignedTechnician: j.assignedTechnician
            ? { ...j.assignedTechnician, phone: seePhone ? j.assignedTechnician.phone : "" }
            : j.assignedTechnician,
          assignments: (j.assignments || []).map((a: any) => ({
            ...a,
            technician: a.technician
              ? { ...a.technician, phone: seePhone ? a.technician.phone : "" }
              : a.technician,
          })),
          items: seeMoney
            ? j.items
            : (j.items || []).map((it: any) => ({ ...it, unitRate: null })),
          expenseClaims: seeMoney ? j.expenseClaims : [],
          discountRequests: seeMoney ? j.discountRequests : [],
        }))
      : jobs;
    return NextResponse.json(visibleJobs, {
      headers: {
        "X-Total-Count": String(totalCount),
        "X-Has-More": hasMore ? "true" : "false",
        ...(hasMore ? { "X-Next-Cursor": jobs[jobs.length - 1].id } : {}),
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  // Client-supplied idempotency (Jobs QA 2026-12-14), same pattern as the
  // other money/stock routes: a double-submit / retry carrying an
  // Idempotency-Key replays the first response instead of creating a
  // second job. No header = behaviour exactly as before.
  const action = await peekBodyAction(req);
  const isBatchAccept = action === "batch_accept" || action === "accept_jobs";
  // Authenticate before any replay: a stored response must never be
  // served to an unauthenticated caller who guesses a key.
  const gate = await requireJobsPermission(
    req,
    isBatchAccept ? "jobs.accept" : "jobs.create_job"
  );
  if (gate.error) return gate.error;
  const endpoint = isBatchAccept ? "POST /api/jobs:batch_accept" : "POST /api/jobs:create";
  return withClientIdempotency(req, endpoint, gate.actor.id || null, () => postJobs(req));
}

async function postJobs(req: NextRequest) {
  try {
    const parsed = await readJsonBodyLimited(req);
    if (parsed.error) return parsed.error;
    const body = parsed.body;

    // Batch accept (mobile): { action: "batch_accept", jobIds: [], technicianId }
    if (body.action === "batch_accept" || body.action === "accept_jobs") {
      const gate = await requireJobsPermission(req, "jobs.accept");
      if (gate.error) return gate.error;
      const { jobIds } = body;
      // Verified mobile technician: accept strictly as self
      const technicianId =
        (req.headers.get("authorization") || "").startsWith("Bearer ") && gate.actor.role === "technician"
          ? gate.actor.id
          : body.technicianId;
      if (!technicianId) {
        return NextResponse.json({ error: "technicianId required" }, { status: 400 });
      }
      const result = await JobsService.acceptJobs(jobIds || [], technicianId);
      return NextResponse.json(result);
    }

    const createGate = await requireJobsPermission(req, "jobs.create_job");
    if (createGate.error) return createGate.error;

    const {
      customerId,
      careOfPartyId,
      careOfCompanyName,
      careOfPersonName,
      manualJobNumber,
      isFoc,
      focReason,
      paymentCollectionMode,
      jobType,
      remarks,
      items,
      assignedTechnicianId,
      technicianIds,
      assistantTechnicianIds,
      assistantIds,
    } = body;

    if (!customerId || !jobType) {
      return NextResponse.json(
        { error: "Customer and job type are required." },
        { status: 400 }
      );
    }

    // FOC = referred by an external company: must be linked to that company (Care-Of party).
    const wantsFoc = Boolean(isFoc);
    const focReasonText = typeof focReason === "string" ? focReason.trim() : "";
    if (wantsFoc && !careOfPartyId && !(typeof careOfCompanyName === "string" && careOfCompanyName.trim())) {
      return NextResponse.json(
        { error: "An FOC job must name the referring company (Care-Of party)." },
        { status: 400 }
      );
    }
    const collectionMode = paymentCollectionMode === "office" ? "office" : "technician";

    // Text sanity (Jobs QA 2026-12-14): remarks had no cap (100k chars
    // stored) and free-text fields were unbounded.
    if (typeof jobType !== "string" || jobType.length > MAX_JOB_TEXT_LENGTH) {
      return NextResponse.json(
        { error: `Job type must be text of at most ${MAX_JOB_TEXT_LENGTH} characters.` },
        { status: 400 }
      );
    }
    // Job type must be a configured type (deep audit 2026-12-16, jobs
    // J-10): free text let a bogus/typo type through, and downstream
    // revenue-account routing keys off jobType, so a typo silently
    // changed GL mapping. Allowed = the standard list plus the
    // client-configured custom_job_types setting (Settings → Job
    // Types); matching is case-insensitive and the configured
    // spelling is stored.
    const STANDARD_JOB_TYPES = [
      "Installation & Commissioning",
      "Emergency Repair & Breakdown",
      "Preventive Maintenance Service",
      "AC Gas Recharge & Leakage Repair",
      "Duct Cleaning & Sanitization",
      "Compressor Overhaul & Replacement",
      "System Inspection & Thermostat Audit",
      "Annual Maintenance Contract (AMC)",
    ];
    let configuredJobTypes: string[] = [];
    try {
      const setting = await prisma.appSetting.findUnique({
        where: { key: "custom_job_types" },
        select: { value: true },
      });
      if (Array.isArray(setting?.value)) {
        configuredJobTypes = setting.value.filter(
          (v): v is string => typeof v === "string" && Boolean(v.trim())
        );
      }
    } catch {
      configuredJobTypes = [];
    }
    const allowedJobTypes = [...STANDARD_JOB_TYPES, ...configuredJobTypes];
    const canonicalJobType = allowedJobTypes.find(
      (t) => t.toLowerCase() === jobType.trim().toLowerCase()
    );
    if (!canonicalJobType) {
      return NextResponse.json(
        {
          error: `Job type '${jobType.trim()}' is not a configured job type. Pick one from the job type list, or add it in Settings → Job Types first.`,
          code: "INVALID_JOB_TYPE",
        },
        { status: 400 }
      );
    }
    if (remarks !== undefined && remarks !== null && typeof remarks !== "string") {
      return NextResponse.json({ error: "Remarks must be text." }, { status: 400 });
    }
    if (typeof remarks === "string" && remarks.length > MAX_JOB_REMARKS_LENGTH) {
      return NextResponse.json(
        { error: `Remarks cannot exceed ${MAX_JOB_REMARKS_LENGTH.toLocaleString()} characters.` },
        { status: 400 }
      );
    }
    const manualNumber =
      typeof manualJobNumber === "string" ? manualJobNumber.trim() : manualJobNumber;
    if (
      manualNumber !== undefined &&
      manualNumber !== null &&
      manualNumber !== "" &&
      (typeof manualNumber !== "string" ||
        manualNumber.length > MAX_MANUAL_JOB_NUMBER_LENGTH)
    ) {
      return NextResponse.json(
        {
          error: `Manual job number must be text of at most ${MAX_MANUAL_JOB_NUMBER_LENGTH} characters.`,
        },
        { status: 400 }
      );
    }

    // Referenced rows must exist (Jobs QA 2026-12-14): a nonexistent
    // customerId fell through to a Prisma FK 500 with internals leaked.
    const customer = await prisma.customer.findUnique({
      where: { id: String(customerId) },
      select: { id: true },
    });
    if (!customer) {
      return NextResponse.json(
        { error: "Customer not found. Pick an existing customer and retry." },
        { status: 404 }
      );
    }
    if (careOfPartyId) {
      const party = await prisma.careOfParty.findUnique({
        where: { id: String(careOfPartyId) },
        select: { id: true },
      });
      if (!party) {
        return NextResponse.json(
          { error: "Care-of party not found. Pick an existing party and retry." },
          { status: 404 }
        );
      }
    }

    // Duplicate manual (external) job numbers are refused (Jobs QA
    // 2026-12-14): two jobs silently carried the same manual reference.
    // Checked case-insensitively on the trimmed value. (Mid-job reassign
    // successors copy the number internally and are unaffected — this
    // guard is on new creates only.)
    if (typeof manualNumber === "string" && manualNumber) {
      const duplicate = await prisma.job.findFirst({
        where: { manualJobNumber: { equals: manualNumber, mode: "insensitive" } },
        select: { jobNumber: true },
      });
      if (duplicate) {
        return NextResponse.json(
          {
            error: `Manual job number '${manualNumber}' is already used by Job ${duplicate.jobNumber}. Use a different manual number.`,
            code: "DUPLICATE_MANUAL_JOB_NUMBER",
          },
          { status: 409 }
        );
      }
    }

    // Qty AND rate are validated on every job item (Jobs QA 2026-12-14):
    // a negative unitRate was accepted here (add_service already rejected
    // it) and finalize would have posted negative revenue; qty/rate also
    // had no sanity cap. Same shared rule as add_service / completion.
    if (items !== undefined && items !== null && !Array.isArray(items)) {
      return NextResponse.json({ error: "Job items must be a list." }, { status: 400 });
    }
    if (items && items.length > MAX_JOB_ITEMS) {
      return NextResponse.json(
        { error: `A job cannot have more than ${MAX_JOB_ITEMS} items.` },
        { status: 400 }
      );
    }
    if (items && items.length > 0) {
      for (let i = 0; i < items.length; i++) {
        const description = items[i]?.description;
        if (typeof description !== "string" || !description.trim()) {
          return NextResponse.json(
            { error: `Description is required for job item ${i + 1}.` },
            { status: 400 }
          );
        }
        if (description.length > MAX_JOB_TEXT_LENGTH) {
          return NextResponse.json(
            {
              error: `Description for job item ${i + 1} cannot exceed ${MAX_JOB_TEXT_LENGTH} characters.`,
            },
            { status: 400 }
          );
        }
        const lineError = jobLineError(
          items[i]?.quantityPlanned,
          items[i]?.unitRate,
          `job item ${i + 1}`
        );
        if (lineError) {
          return NextResponse.json({ error: lineError }, { status: 400 });
        }
      }
    }

    let effectiveCareOfId = careOfPartyId || null;
    if (!effectiveCareOfId && careOfCompanyName && typeof careOfCompanyName === "string" && careOfCompanyName.trim()) {
      let existingParty = await prisma.careOfParty.findFirst({
        where: {
          companyName: {
            equals: careOfCompanyName.trim(),
            mode: "insensitive",
          },
        },
      });
      if (!existingParty) {
        existingParty = await createCareOfParty(prisma, {
          companyName: careOfCompanyName.trim(),
          personName: careOfPersonName?.trim() || "",
        });
      }
      effectiveCareOfId = existingParty.id;
    }

    // FOC self-approval (pass4 D-6): only a jobs.approve_foc holder
    // creates an APPROVED FOC job; anyone else's FOC job is pending
    // approval (focApprovedBy null) until an approver confirms it in
    // the Billing panel — finalize/invoice refuse until then.
    const focApproved = wantsFoc && actorHasPermission(createGate.actor, "jobs.approve_foc");

    // Pass5-05 P3: assistantTechnicianIds on create was silently dropped
    // (only the primary got a JobAssignment row; the assistant's accept
    // then 403'd "not assigned"). Accept it (and the assistantIds alias
    // the reassign door already honours) as assistant roster members.
    const rawAssistants = assistantTechnicianIds ?? assistantIds;
    if (
      rawAssistants !== undefined &&
      (!Array.isArray(rawAssistants) ||
        rawAssistants.some((id: unknown) => typeof id !== "string" || !id.trim()))
    ) {
      return NextResponse.json(
        { error: "assistantTechnicianIds must be a list of technician ids." },
        { status: 400 }
      );
    }
    const assistantIdList: string[] = Array.isArray(rawAssistants) ? rawAssistants : [];
    if (technicianIds !== undefined && !Array.isArray(technicianIds)) {
      return NextResponse.json({ error: "technicianIds must be a list of technician ids." }, { status: 400 });
    }

    const effectivePrimaryId =
      assignedTechnicianId ||
      (Array.isArray(technicianIds) && technicianIds.length > 0 ? technicianIds[0] : null) ||
      (assistantIdList.length > 0 ? assistantIdList[0] : null);

    const allAssignees = Array.from(
      new Set(
        [
          ...(Array.isArray(technicianIds) ? technicianIds : []),
          ...assistantIdList,
          effectivePrimaryId,
        ].filter(Boolean)
      )
    ) as string[];

    if (allAssignees.length > 0) {
      try {
        await JobsService.assertTechniciansExist(allAssignees);
      } catch (err: any) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
    }

    const job = await prisma.$transaction(async (tx) => {
      // Number + manual-number uniqueness under locks (pass4 D-16):
      // concurrent creates previously raced count+1 into a 500.
      if (typeof manualNumber === "string" && manualNumber) {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `job_manual:${manualNumber.toLowerCase()}`);
        const dup = await tx.job.findFirst({
          where: { manualJobNumber: { equals: manualNumber, mode: "insensitive" } },
          select: { jobNumber: true },
        });
        if (dup) {
          const err: any = new Error(
            `Manual job number '${manualNumber}' is already used by Job ${dup.jobNumber}. Use a different manual number.`
          );
          err.code = "DUPLICATE_MANUAL_JOB_NUMBER";
          throw err;
        }
      }
      const jobNumber = await generateJobNumber(tx);
      return tx.job.create({
      data: {
        jobNumber,
        customerId,
        careOfPartyId: effectiveCareOfId,
        manualJobNumber: manualNumber || null,
        isFoc: wantsFoc,
        focReason: wantsFoc ? focReasonText || null : null,
        focApprovedBy: focApproved ? createGate.actor.name || null : null,
        focApprovedAt: focApproved ? new Date() : null,
        paymentCollectionMode: collectionMode,
        jobType: canonicalJobType,
        remarks: remarks || "",
        status: effectivePrimaryId ? "Assigned" : "Created",
        assignedTechnicianId: effectivePrimaryId || null,
        ...(items && items.length > 0
          ? {
              items: {
                create: items.map((it: any) => ({
                  description: it.description,
                  quantityPlanned: Number(it.quantityPlanned),
                  unitRate: Number(it.unitRate) || 0,
                })),
              },
            }
          : {}),
      },
      include: {
        customer: { select: { id: true, name: true } },
        items: true,
      },
      });
    }, { maxWait: 10000, timeout: 30000 });

    await JobsService.logStatusChange(
      job.id,
      "None",
      job.status,
      createGate.actor.name || "Dispatcher",
      { initialItems: items }
    );

    await AuditService.recordCrudAction({
      actorName: createGate.actor.name || "Dispatcher",
      actorRole: createGate.actor.role || "dispatcher",
      actorId: createGate.actor.id,
      entityType: "Job",
      entityId: job.id,
      entityNumber: job.jobNumber,
      actionType: "CREATE",
      description: `Created Work Order ${job.jobNumber} for ${job.customer?.name} (${job.jobType})`,
      stateBefore: null,
      stateAfter: {
        id: job.id,
        jobNumber: job.jobNumber,
        customerId: job.customerId,
        jobType: job.jobType,
        status: job.status,
        remarks: job.remarks,
        assignedTechnicianId: job.assignedTechnicianId,
        items: job.items,
      },
      canRollback: true,
    });

    // If any items are linked to inventory products, register pending inventory requests for the warehouse
    if (items && items.length > 0) {
      for (const it of items) {
        if (it.productId) {
          try {
            // Only link requests to products that actually exist — a
            // dangling productId leaves a store-queue row that can never
            // be fulfilled.
            const linked = await prisma.product.findUnique({
              where: { id: it.productId },
              select: { id: true, sku: true, unit: true },
            });
            if (!linked) {
              console.error(`Skipping inventory request for job ${job.jobNumber}: product '${it.productId}' not found.`);
              continue;
            }
            // Tariff SERVICE lines (SRV-/SVC- catalogue rows, Jobs QA
            // 2026-12-14) are labour, not warehouse stock: requesting one
            // polluted the store queue and could trip the stock-clearance
            // gate. Same service-product rule the inventory screens use.
            if (isServiceProduct(linked)) {
              continue;
            }
            await prisma.inventoryRequest.create({
              data: {
                jobId: job.id,
                technicianId: assignedTechnicianId || "warehouse_dispatch",
                item: it.description,
                productId: linked.id,
                qtyRequested: Number(it.quantityPlanned),
                qtyIssued: 0,
                status: "pending",
              },
            });
          } catch (e) {
            console.error("Failed to create inventory request for job item:", e);
          }
        }
      }
    }

    const multiIds: string[] = Array.from(
      new Set(
        [
          ...(Array.isArray(technicianIds) ? technicianIds.filter(Boolean) : []),
          ...assistantIdList,
          ...(effectivePrimaryId ? [effectivePrimaryId] : []),
        ].filter(Boolean)
      )
    ) as string[];

    if (multiIds.length > 0) {
      try {
        await JobsService.assignTechnicians(
          job.id,
          multiIds,
          "Dispatcher",
          effectivePrimaryId || multiIds[0]
        );
      } catch (e) {
        console.error("Failed to sync JobAssignment on create:", e);
        if (assignedTechnicianId) {
          await JobsService.notifyJobAssignedIfNeeded(job, "Dispatcher");
        }
      }
    }

    const fresh = await prisma.job.findUnique({
      where: { id: job.id },
      include: {
        customer: {
          select: { id: true, name: true, phone: true, email: true, addressText: true, lat: true, lng: true },
        },
        items: true,
        assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true } },
        assignments: { where: { status: { not: "Removed" } }, include: { technician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true } } } },
      },
    });

    return NextResponse.json(fresh || job, { status: 201 });
  } catch (err: any) {
    if (err?.code === "DUPLICATE_MANUAL_JOB_NUMBER") {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 409 });
    }
    console.error("POST /api/jobs:", err);
    const message = String(err?.message || "Request failed.");
    if (/prisma|invocation/i.test(message)) {
      return NextResponse.json(
        { error: "The request could not be completed. Check the entries and try again." },
        { status: 500 }
      );
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
