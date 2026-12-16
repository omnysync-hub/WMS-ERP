export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { MobilePushService } from "@/lib/services/MobilePushService";
import { JobsService } from "@/lib/services/JobsService";
import { resolveCaller } from "@/lib/auth/mobileAuth";
import { actorBranchId, branchForEmployee } from "../../../_branch";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const params = await context.params;
    const caller = await resolveCaller(req);
    if (!caller) {
      return NextResponse.json(
        { error: "Unauthorized: Missing or invalid authentication credentials." },
        { status: 401 }
      );
    }

    const requestId = params.id;
    const body = await req.json();
    const { employeeId = caller.id, actionStatus, notes, reason, etaMinutes } = body;

    if (!actionStatus) {
      return NextResponse.json(
        { error: "actionStatus ('accepted' | 'rejected' | 'acknowledged') is required." },
        { status: 400 }
      );
    }

    const request = await prisma.mobileAppRequest.findUnique({
      where: { id: requestId },
    });

    if (!request) {
      return NextResponse.json({ error: "Request not found" }, { status: 404 });
    }

    if (request.recipientId !== caller.id && !caller.isAdminOrHr) {
      return NextResponse.json(
        { error: "Forbidden: Request does not belong to this employee." },
        { status: 403 }
      );
    }

    // Own-branch jobs only: a JOB_DISPATCH for another branch's job
    // cannot be accepted from this phone (legacy null-branch jobs count
    // as main branch).
    if (request.type === "JOB_DISPATCH" && actionStatus === "accepted") {
      try {
        const payload = request.payloadJson ? JSON.parse(request.payloadJson) : {};
        if (payload.jobId) {
          const branch = await branchForEmployee(caller.id, actorBranchId(caller));
          if (branch.resolved) {
            const job = await (prisma as any).job.findUnique({
              where: { id: String(payload.jobId) },
              select: { branchId: true },
            }).catch(() => null);
            const jobBranchId = job?.branchId ?? null;
            const jobInBranch = branch.isMain
              ? jobBranchId === null || jobBranchId === branch.id
              : jobBranchId === branch.id;
            if (job && !jobInBranch) {
              return NextResponse.json(
                { error: "This job belongs to another branch." },
                { status: 403 }
              );
            }
          }
        }
      } catch (err: any) {
        if (err instanceof NextResponse) throw err;
        console.warn("[MobileGateway] Branch check notice:", err.message);
      }
    }

    const updatedRequest = await MobilePushService.respondToRequest(
      requestId,
      employeeId,
      actionStatus,
      { notes, reason, etaMinutes }
    );

    // If this was a JOB_DISPATCH and the technician accepted, advance Job status to "Accepted"
    let jobUpdateResult = null;
    if (request.type === "JOB_DISPATCH" && actionStatus === "accepted") {
      try {
        const payload = request.payloadJson ? JSON.parse(request.payloadJson) : {};
        if (payload.jobId) {
          jobUpdateResult = await JobsService.acceptJob(payload.jobId, employeeId);
        }
      } catch (err: any) {
        console.warn("[MobileGateway] Job acceptance transition notice:", err.message);
      }
    }

    return NextResponse.json({
      success: true,
      request: updatedRequest,
      job: jobUpdateResult,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
