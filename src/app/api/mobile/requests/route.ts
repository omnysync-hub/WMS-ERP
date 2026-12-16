export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { MobilePushService } from "@/lib/services/MobilePushService";
import { resolveCaller } from "@/lib/auth/mobileAuth";
import { requireOfficePermission } from "@/lib/auth/erpActor";
import {
  actorBranchId,
  actorIsSuperAdmin,
  branchForEmployee,
  callerCanAccessEmployee,
} from "../_branch";

export async function GET(req: NextRequest) {
  try {
    const caller = await resolveCaller(req);
    if (!caller) {
      return NextResponse.json(
        { error: "Unauthorized: Missing or invalid authentication credentials." },
        { status: 401 }
      );
    }

    const { searchParams } = new URL(req.url);
    const technicianId = searchParams.get("technicianId");
    const status = searchParams.get("status"); // pending, accepted, rejected, acknowledged
    const unreadOnly = searchParams.get("unreadOnly") === "true";
    const type = searchParams.get("type");
    // Cap the page (scaling fix 2026-12-14): an unbounded ?limit= could
    // pull a technician's entire request history on every poll.
    const limit = Math.min(Math.max(Number(searchParams.get("limit")) || 50, 1), 100);

    if (!technicianId) {
      return NextResponse.json(
        { error: "technicianId parameter is required." },
        { status: 400 }
      );
    }

    if (caller.id !== technicianId && !caller.isAdminOrHr) {
      return NextResponse.json(
        { error: "Forbidden: You are not authorized to view dispatch requests for another technician." },
        { status: 403 }
      );
    }
    if (!(await callerCanAccessEmployee(caller, technicianId))) {
      return NextResponse.json(
        { error: "Forbidden: This technician belongs to another branch." },
        { status: 403 }
      );
    }

    const where: any = { recipientId: technicianId };
    if (status) where.actionStatus = status;
    if (unreadOnly) where.deliveryStatus = { in: ["queued", "sent", "delivered"] };
    if (type) where.type = type;

    // Independent reads in one parallel batch (was two sequential
    // round-trips on every phone poll).
    const [requests, unreadCount] = await Promise.all([
      prisma.mobileAppRequest.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: limit,
      }),
      prisma.mobileAppRequest.count({
        where: {
          recipientId: technicianId,
          deliveryStatus: { in: ["queued", "sent", "delivered"] },
        },
      }),
    ]);

    return NextResponse.json({
      requests,
      unreadCount,
      serverTime: new Date().toISOString(),
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    // Only office staff who dispatch work may push requests to technicians' phones.
    const gate = await requireOfficePermission(req, ["dispatch.assign_job", "jobs.reassign_tech", "hrm.manage_employees"]);
    if (gate.error) return gate.error;
    const body = await req.json();
    const {
      recipientId,
      senderId,
      senderName,
      senderRole,
      type,
      title,
      body: messageBody,
      priority,
      payload,
      actionRequired,
    } = body;

    if (!recipientId || !title || !messageBody || !type) {
      return NextResponse.json(
        { error: "Missing required fields: recipientId, title, body, and type are required." },
        { status: 400 }
      );
    }

    // Branch lock: a branch-locked dispatcher may only push requests to
    // technicians of their own branch (super admin unrestricted). A
    // JOB_DISPATCH payload must also reference an own-branch job.
    if (!actorIsSuperAdmin(gate.actor) && actorBranchId(gate.actor)) {
      const senderBranch = await branchForEmployee(gate.actor.id, actorBranchId(gate.actor));
      const recipientBranch = await branchForEmployee(String(recipientId));
      if (senderBranch.resolved && recipientBranch.resolved && senderBranch.id !== recipientBranch.id) {
        return NextResponse.json(
          { error: "This technician belongs to another branch." },
          { status: 403 }
        );
      }
      const payloadJobId = (payload as any)?.jobId;
      if (payloadJobId && senderBranch.resolved) {
        const job = await (prisma as any).job.findUnique({
          where: { id: String(payloadJobId) },
          select: { branchId: true },
        }).catch(() => null);
        const jobBranchId = job?.branchId ?? null;
        const jobInBranch = senderBranch.isMain
          ? jobBranchId === null || jobBranchId === senderBranch.id
          : jobBranchId === senderBranch.id;
        if (job && !jobInBranch) {
          return NextResponse.json(
            { error: "This job belongs to another branch." },
            { status: 403 }
          );
        }
      }
    }

    const request = await MobilePushService.sendAppRequest({
      recipientId,
      // Sender is always the signed-in user (never trusted from the request body).
      senderId: gate.actor.id || senderId,
      senderName: gate.actor.name || senderName || "Dispatcher",
      senderRole: gate.actor.role || senderRole || "dispatcher",
      type,
      title,
      body: messageBody,
      priority: priority || "normal",
      payload: payload || {},
      actionRequired: Boolean(actionRequired),
    });

    return NextResponse.json(request, { status: 201 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
