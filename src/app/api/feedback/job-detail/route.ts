export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { requireOfficePermission } from "@/lib/auth/erpActor";
import { prisma } from "@/lib/prisma";
import { JobsService } from "@/lib/services/JobsService";
import { isServiceItem } from "@/lib/utils";

/**
 * Full read-only job detail for the Call Center Feedback drawer and the
 * Auditor Verification modal (client complaint 2026-12-12: the feedback
 * caller could not tell what work was done, what the technician
 * installed, or how much money was taken — "proper job open ho, har
 * cheez detail feedback wale ke samne ho").
 *
 * Gate is exactly the feedback queue's gate (jobs.feedback /
 * jobs.reports / jobs.verify) — the same roles that already see this
 * queue; access is not widened. Loaded on demand per job so the queue
 * payload stays slim (completion photos are heavy data URLs).
 */
export async function GET(req: NextRequest) {
  const gate = await requireOfficePermission(req, ["jobs.feedback", "jobs.reports", "jobs.verify"]);
  if (gate.error) return gate.error;

  try {
    const jobId = new URL(req.url).searchParams.get("jobId") || "";
    if (!jobId) {
      return NextResponse.json({ error: "jobId is required" }, { status: 400 });
    }

    const job = await prisma.job.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        jobNumber: true,
        jobType: true,
        status: true,
        remarks: true,
        completionPhotos: true,
        isFoc: true,
        focReason: true,
        focAmountReceived: true,
        paymentCollectionMode: true,
        discountAmount: true,
        discountReason: true,
        qualityFlag: true,
        createdAt: true,
        finalizedAt: true,
        verifiedAt: true,
        customer: { select: { name: true, phone: true, addressText: true } },
        careOfParty: { select: { companyName: true, personName: true } },
        assignedTechnician: { select: { id: true, name: true, phone: true } },
        items: {
          select: {
            id: true,
            description: true,
            quantityPlanned: true,
            quantityActual: true,
            unitRate: true,
          },
        },
        stockReturns: {
          select: {
            id: true,
            item: true,
            qtyReturned: true,
            acknowledgedBy: true,
            acknowledgedAt: true,
            createdAt: true,
          },
          orderBy: { createdAt: "asc" },
        },
        expenseClaims: {
          select: {
            id: true,
            category: true,
            note: true,
            amount: true,
            paidAmount: true,
            status: true,
            source: true,
            createdAt: true,
          },
          orderBy: { createdAt: "asc" },
        },
        hisaabSettlements: {
          select: {
            id: true,
            amountExpected: true,
            amountCollected: true,
            balanceDue: true,
            isFull: true,
            status: true,
            settledBy: true,
            settledAt: true,
            accountantDepositAccount: true,
          },
          orderBy: { settledAt: "asc" },
        },
        statusHistory: {
          select: {
            id: true,
            fromStatus: true,
            toStatus: true,
            changedBy: true,
            changedAt: true,
            metaJson: true,
          },
          orderBy: { changedAt: "asc" },
        },
        feedbackCalls: {
          select: {
            id: true,
            calledBy: true,
            outcome: true,
            remarks: true,
            rating: true,
            calledAt: true,
          },
          orderBy: { calledAt: "asc" },
        },
      },
    });
    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    const totals = JobsService.computeJobTotals(job);
    const stockClearance = await JobsService.getJobStockClearance(job.id);

    let photos: string[] = [];
    try {
      if (job.completionPhotos && job.completionPhotos.trim()) {
        const parsed = JSON.parse(job.completionPhotos);
        if (Array.isArray(parsed)) {
          photos = parsed.filter((p) => typeof p === "string" && p.length > 0);
        }
      }
    } catch {
      photos = [];
    }

    // Money collected: technician hisaab settlements (superseded field
    // reports are duplicates folded into another settlement — excluded,
    // matching every other total in the ERP).
    const settlements = job.hisaabSettlements.filter((s) => s.status !== "superseded");
    const amountCollected =
      Math.round(settlements.reduce((s, x) => s + (x.amountCollected || 0), 0) * 100) / 100;
    const latestSettlement = settlements[settlements.length - 1] || null;

    return NextResponse.json({
      job: {
        id: job.id,
        jobNumber: job.jobNumber,
        jobType: job.jobType,
        status: job.status,
        remarks: job.remarks,
        isFoc: job.isFoc,
        focReason: job.focReason,
        focAmountReceived: job.focAmountReceived,
        paymentCollectionMode: job.paymentCollectionMode,
        discountReason: job.discountReason,
        qualityFlag: job.qualityFlag,
        createdAt: job.createdAt,
        finalizedAt: job.finalizedAt,
        verifiedAt: job.verifiedAt,
        customer: job.customer,
        careOfPartyName: job.careOfParty ? `${job.careOfParty.companyName} (${job.careOfParty.personName})` : null,
        technician: job.assignedTechnician,
      },
      items: job.items.map((it) => {
        const qty = it.quantityActual ?? it.quantityPlanned;
        return {
          id: it.id,
          description: it.description,
          isService: isServiceItem(it),
          quantityPlanned: it.quantityPlanned,
          quantityActual: it.quantityActual,
          unitRate: it.unitRate,
          lineAmount: Math.round(qty * it.unitRate * 100) / 100,
        };
      }),
      totals: {
        gross: totals.gross,
        discount: totals.discount,
        net: totals.net,
        amountCollected,
        balanceDue: Math.round(Math.max(0, totals.net - amountCollected) * 100) / 100,
      },
      settlements: settlements.map((s) => ({
        id: s.id,
        amountExpected: s.amountExpected,
        amountCollected: s.amountCollected,
        balanceDue: s.balanceDue,
        isFull: s.isFull,
        status: s.status,
        settledBy: s.settledBy,
        settledAt: s.settledAt,
        depositAccount: s.accountantDepositAccount,
      })),
      latestSettlementStatus: latestSettlement?.status || null,
      stock: {
        outstanding: stockClearance.outstanding,
        blocked: stockClearance.blocked,
        returns: job.stockReturns,
      },
      expenseClaims: job.expenseClaims,
      timeline: job.statusHistory.map((h) => {
        let action: string | null = null;
        let note: string | null = null;
        try {
          if (h.metaJson) {
            const meta = JSON.parse(h.metaJson);
            if (meta && typeof meta === "object") {
              if (typeof meta.action === "string") action = meta.action;
              if (typeof meta.note === "string" && meta.note.trim()) note = meta.note;
            }
          }
        } catch {
          // legacy unparseable meta — timeline still shows the transition
        }
        return {
          id: h.id,
          fromStatus: h.fromStatus,
          toStatus: h.toStatus,
          changedBy: h.changedBy,
          changedAt: h.changedAt,
          action,
          note,
        };
      }),
      feedbackCalls: job.feedbackCalls,
      photos,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || "Failed to load job detail" }, { status: 500 });
  }
}
