export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission } from "@/lib/auth/erpActor";
import {
  canSeeCustomerContactBulk,
  canSeeJobFinancials,
} from "@/lib/auth/exposure";
import { prisma } from "@/lib/prisma";
import { pktDayFromString, pktStartOfDay, pktParts } from "@/lib/pktTime";

/**
 * Server-side jobs CSV export by period + status (module 11, 2026-12-24).
 *
 * The list screen only loads the newest 500 jobs, so a client-side export
 * silently dropped everything older. This endpoint queries the full
 * period/status set directly. Rules mirror GET /api/jobs:
 *  - jobs.view_directory required; technicians are scoped to their own jobs.
 *  - Accountant only ever sees completed-family jobs (in-progress hidden),
 *    even if other statuses are requested.
 *  - Phone/address columns only with bulk-contact permission; money
 *    columns only with jobs.view_financials (technician: own jobs).
 *  - Hard cap with an explicit error, never silent truncation.
 *
 * GET /api/jobs/export?from=YYYY-MM-DD&to=YYYY-MM-DD&status=A,B&search=text
 * GET /api/jobs/export?...&count=1  -> { count } preview, no file.
 * Dates are Pakistan calendar days, inclusive both ends.
 */

const ALL_STATUSES = [
  "Created",
  "Assigned",
  "Accepted",
  "InProgress",
  "Paused",
  "AwaitingFeedback",
  "CompletedPendingVerification",
  "Finalized",
  "Verified",
  "Cancelled",
  "TechnicianReassigned",
] as const;

const ACCOUNTANT_STATUSES = [
  "CompletedPendingVerification",
  "Finalized",
  "Verified",
];

const STATUS_LABELS: Record<string, string> = {
  Created: "Created",
  Assigned: "Assigned",
  Accepted: "Accepted",
  InProgress: "In Progress",
  Paused: "Paused",
  AwaitingFeedback: "Awaiting Feedback",
  CompletedPendingVerification: "Completed (Pending Verification)",
  Finalized: "Finalized",
  Verified: "Verified",
  Cancelled: "Cancelled",
  TechnicianReassigned: "Technician Reassigned",
};

const MAX_EXPORT_ROWS = 20000;
const MAX_RANGE_DAYS = 366 * 5;

function pktDateTime(value: Date | string | null | undefined): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const { year, month, day } = pktParts(d);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Karachi",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${year}-${pad(month + 1)}-${pad(day)} ${time}`;
}

function csvCell(value: unknown): string {
  const text = String(value ?? "");
  // Neutralise spreadsheet formula injection from free-text fields.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

export async function GET(req: NextRequest) {
  try {
    const gate = await requireJobsPermission(req, "jobs.view_directory");
    if (gate.error) return gate.error;

    const { searchParams } = new URL(req.url);
    const fromText = searchParams.get("from") || "";
    const toText = searchParams.get("to") || "";
    const statusText = searchParams.get("status") || "";
    const search = (searchParams.get("search") || searchParams.get("q") || "").trim().slice(0, 200);
    const countOnly = searchParams.get("count") === "1";

    const from = fromText ? pktDayFromString(fromText) : null;
    const to = toText ? pktDayFromString(toText) : null;
    if (fromText && !from) {
      return NextResponse.json({ error: "Invalid from date." }, { status: 400 });
    }
    if (toText && !to) {
      return NextResponse.json({ error: "Invalid to date." }, { status: 400 });
    }
    const fromInstant = from ? pktStartOfDay(from.year, from.month, from.day) : null;
    // Inclusive end day: exclusive bound is start of the next PKT day.
    const toExclusive = to ? pktStartOfDay(to.year, to.month, to.day + 1) : null;
    if (fromInstant && toExclusive && toExclusive <= fromInstant) {
      return NextResponse.json(
        { error: "To date must be on or after from date." },
        { status: 400 }
      );
    }
    if (
      fromInstant &&
      toExclusive &&
      toExclusive.getTime() - fromInstant.getTime() > MAX_RANGE_DAYS * 86400000
    ) {
      return NextResponse.json(
        { error: "Export period is too large (max 5 years)." },
        { status: 400 }
      );
    }

    let statuses = statusText
      ? statusText.split(",").map((s) => s.trim()).filter(Boolean)
      : [];
    // status=ALL means every status, same as the list API (pass4 D-18).
    if (statuses.some((x) => x.toUpperCase() === "ALL")) statuses = [];
    const unknown = statuses.filter(
      (s) => !(ALL_STATUSES as readonly string[]).includes(s)
    );
    if (unknown.length) {
      return NextResponse.json(
        { error: `Unknown status: ${unknown.join(", ")}` },
        { status: 400 }
      );
    }

    const isTechnician = gate.actor.role === "technician";
    const isAccountant = gate.actor.role === "accountant";
    if (isAccountant) {
      statuses = statuses.length
        ? statuses.filter((s) => ACCOUNTANT_STATUSES.includes(s))
        : [...ACCOUNTANT_STATUSES];
      if (!statuses.length) {
        return NextResponse.json(
          { error: "Accountant export covers completed jobs only." },
          { status: 400 }
        );
      }
    }

    const where: any = {};
    if (statuses.length) where.status = { in: statuses };
    if (fromInstant || toExclusive) {
      where.createdAt = {
        ...(fromInstant ? { gte: fromInstant } : {}),
        ...(toExclusive ? { lt: toExclusive } : {}),
      };
    }
    if (isTechnician) {
      where.OR = [
        { assignedTechnicianId: gate.actor.id },
        {
          assignments: {
            some: { technicianId: gate.actor.id, status: { not: "Removed" } },
          },
        },
      ];
    }
    // Search mirrors GET /api/jobs (pass5-02 P5-8: export ignored it and
    // returned every row). Contact fields are not searched, so a role
    // without bulk-contact permission cannot probe phone/address.
    if (search) {
      const searchClause = [
        { jobNumber: { contains: search, mode: "insensitive" } },
        { manualJobNumber: { contains: search, mode: "insensitive" } },
        { remarks: { contains: search, mode: "insensitive" } },
        { jobType: { contains: search, mode: "insensitive" } },
        { customer: { name: { contains: search, mode: "insensitive" } } },
        { assignedTechnician: { name: { contains: search, mode: "insensitive" } } },
      ];
      if (where.OR) {
        where.AND = [{ OR: where.OR }, { OR: searchClause }];
        delete where.OR;
      } else {
        where.OR = searchClause;
      }
    }

    const count = await prisma.job.count({ where });
    if (countOnly) {
      return NextResponse.json({ count, maxRows: MAX_EXPORT_ROWS });
    }
    if (count === 0) {
      return NextResponse.json(
        { error: "No jobs match this period and status." },
        { status: 404 }
      );
    }
    if (count > MAX_EXPORT_ROWS) {
      return NextResponse.json(
        {
          error: `${count} jobs match — over the ${MAX_EXPORT_ROWS} row export limit. Narrow the period or status.`,
          count,
        },
        { status: 413 }
      );
    }

    const seeContact = isTechnician || canSeeCustomerContactBulk(gate.actor);
    const seeMoney = isTechnician || canSeeJobFinancials(gate.actor);

    const jobs = await prisma.job.findMany({
      where,
      select: {
        jobNumber: true,
        manualJobNumber: true,
        status: true,
        jobType: true,
        createdAt: true,
        finalizedAt: true,
        verifiedAt: true,
        discountAmount: true,
        customer: { select: { name: true, phone: true, addressText: true } },
        careOfParty: { select: { companyName: true, personName: true } },
        assignedTechnician: { select: { name: true } },
        items: {
          select: { quantityPlanned: true, quantityActual: true, unitRate: true },
        },
        hisaabSettlements: {
          select: { amountCollected: true, balanceDue: true, status: true },
        },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: MAX_EXPORT_ROWS,
    });

    const header = [
      "Job Number",
      "Ext / Manual #",
      "Status",
      "Customer",
      ...(seeContact ? ["Phone", "Address"] : []),
      "Job Type",
      "Technician",
      "Care-Of",
      "Created (PKT)",
      "Finalized (PKT)",
      "Verified (PKT)",
      ...(seeMoney
        ? ["Amount (PKR)", "Discount (PKR)", "Cash Collected (PKR)", "Balance Due (PKR)"]
        : []),
    ];

    const lines = jobs.map((j: any) => {
      const gross = (j.items || []).reduce(
        (sum: number, it: any) =>
          sum + (it.quantityActual ?? it.quantityPlanned ?? 0) * (Number(it.unitRate) || 0),
        0
      );
      const discount = Number(j.discountAmount) || 0;
      const settlements = (j.hisaabSettlements || []).filter(
        (s: any) => s.status !== "superseded"
      );
      const cashCollected = settlements.reduce(
        (sum: number, s: any) => sum + (Number(s.amountCollected) || 0),
        0
      );
      const balanceDue = settlements.reduce(
        (sum: number, s: any) => sum + (Number(s.balanceDue) || 0),
        0
      );
      const statusLabel =
        isAccountant && j.status === "CompletedPendingVerification"
          ? "Completed"
          : STATUS_LABELS[j.status] || j.status;
      return [
        j.jobNumber,
        j.manualJobNumber || "",
        statusLabel,
        j.customer?.name || "",
        ...(seeContact ? [j.customer?.phone || "", j.customer?.addressText || ""] : []),
        j.jobType || "",
        j.assignedTechnician?.name || "",
        j.careOfParty?.companyName || j.careOfParty?.personName || "",
        pktDateTime(j.createdAt),
        pktDateTime(j.finalizedAt),
        pktDateTime(j.verifiedAt),
        ...(seeMoney
          ? [Math.max(0, gross - discount), discount, cashCollected, balanceDue]
          : []),
      ]
        .map(csvCell)
        .join(",");
    });

    const statusSlug = statuses.length
      ? statuses.map((s) => (STATUS_LABELS[s] || s).toLowerCase().replace(/[^a-z0-9]+/g, "-")).join("-")
      : "all-statuses";
    const filename = `jobs_${fromText || "start"}_to_${toText || "today"}_${statusSlug}.csv`;
    // BOM so Excel reads UTF-8 names/addresses correctly.
    const body = "\uFEFF" + [header.map(csvCell).join(","), ...lines].join("\r\n");

    return new NextResponse(body, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "X-Export-Count": String(jobs.length),
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
