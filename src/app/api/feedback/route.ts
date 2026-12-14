export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission, requireOfficePermission } from "@/lib/auth/erpActor";
import { FeedbackService } from "@/lib/services/FeedbackService";
import { prisma } from "@/lib/prisma";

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
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const gate = await requireJobsPermission(req, "jobs.feedback");
  if (gate.error) return gate.error;
  try {
    const body = await req.json();
    const { jobId, calledBy = gate.actor.name || "Call Center Agent", outcome, remarks, technicianRemarks, followUpDate, rating } = body;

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
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
