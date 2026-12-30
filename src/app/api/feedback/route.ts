export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission, requireOfficePermission } from "@/lib/auth/erpActor";
import { FeedbackService } from "@/lib/services/FeedbackService";
import { prisma } from "@/lib/prisma";
import { apiErrorResponse } from "@/lib/apiError";

export async function GET(req: NextRequest) {
  const gate = await requireOfficePermission(req, ["jobs.feedback", "jobs.reports", "jobs.verify"]);
  if (gate.error) return gate.error;
  try {
    // Independent reads — one parallel batch instead of two sequential trips.
    const [queue, allFeedbackCalls] = await Promise.all([
      FeedbackService.getFeedbackQueue(),
      prisma.feedbackCall.findMany({
        include: {
          job: {
            include: { customer: true, assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } },
          },
        },
        orderBy: { calledAt: "desc" },
        take: 50,
      }),
    ]);

    return NextResponse.json({ queue, calls: allFeedbackCalls });
  } catch (err: any) {
    return apiErrorResponse(err, "Could not load feedback.");
  }
}

export async function POST(req: NextRequest) {
  const gate = await requireJobsPermission(req, "jobs.feedback");
  if (gate.error) return gate.error;
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Send a feedback object." }, { status: 400 });
    }
    const { jobId, outcome, remarks, technicianRemarks, followUpDate, rating } = body;
    // Pass4-14 P3: {} reached Prisma and the raw invocation error was
    // returned. Validate before the service.
    if (typeof jobId !== "string" || !jobId.trim()) {
      return NextResponse.json({ error: "Select the job this feedback is for." }, { status: 400 });
    }
    if (!["approved", "disapproved", "no_answer", "rescheduled"].includes(outcome)) {
      return NextResponse.json({ error: "Select a valid feedback outcome." }, { status: 400 });
    }
    if (rating !== undefined && rating !== null && rating !== "" && (typeof rating !== "number" || rating < 1 || rating > 5)) {
      return NextResponse.json({ error: "Rating must be a number from 1 to 5." }, { status: 400 });
    }
    // Attribution is server-side only; a body calledBy must never override the actor.
    const calledBy = gate.actor.name || "Call Center Agent";

    const call = await FeedbackService.recordFeedback({
      jobId,
      calledBy,
      outcome,
      remarks,
      technicianRemarks,
      followUpDate,
      rating: rating === undefined || rating === null || rating === "" ? null : Number(rating),
    });

    return NextResponse.json(call, { status: 201 });
  } catch (err: any) {
    if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 500) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return apiErrorResponse(err, "Could not record feedback.");
  }
}
