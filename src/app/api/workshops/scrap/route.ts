export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { WorkshopService } from "@/lib/services/WorkshopService";
import { resolveJobsActor, workshopAuthGate, workshopRoleGate } from "@/lib/auth/erpActor";
import { workshopActionGate, workshopParticipantGate } from "@/lib/auth/workshopGate";
import {
  branchAccessError,
  branchErrorResponse,
  branchFragment,
  branchScopeOrError,
} from "@/app/api/dashboards/_branchScope";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-actor-role, x-actor-name, x-actor-id, *",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(req: NextRequest) {
  try {
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const participantGate = await workshopParticipantGate(resolved.actor);
    if (participantGate) return participantGate;
    const { searchParams } = new URL(req.url);
    const workshopType = searchParams.get("workshopType");
    const status = searchParams.get("status");
    const jobCardId = searchParams.get("jobCardId");

    const { scope, error: branchError } = await branchScopeOrError(req, resolved.actor);
    if (branchError) return branchError;
    const where: any = {};
    // WorkshopScrapItem has no branchId: scope through its job card.
    const bw = branchFragment(scope);
    if (Object.keys(bw).length) where.jobCard = bw;
    if (workshopType && workshopType !== "all") where.workshopType = workshopType;
    if (status && status !== "ALL") where.status = status;
    if (jobCardId) where.jobCardId = jobCardId;

    const items = await prisma.workshopScrapItem.findMany({
      where,
      include: {
        jobCard: true,
      },
      orderBy: { createdAt: "desc" },
    });

    return NextResponse.json({ success: true, count: items.length, data: items });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("GET /api/workshops/scrap error:", err);
    return NextResponse.json({ error: err.message || "Failed to fetch scrap items" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const resolved = await resolveJobsActor(req);
    const authError = workshopAuthGate(resolved);
    if (authError) return authError;
    const actor = resolved.actor;
    const actorName = actor?.name || "Workshop Manager";

    const body = await req.json();
    const { action } = body;

    const { scope, error: branchError } = await branchScopeOrError(req, actor);
    if (branchError) return branchError;
    // Target job card / scrap item must belong to an accessible branch.
    let targetBranchId: string | null | undefined;
    if (body?.jobCardId) {
      const job = await prisma.workshopJobCard.findUnique({
        where: { id: String(body.jobCardId) },
        select: { branchId: true },
      });
      targetBranchId = job?.branchId;
    } else if (body?.scrapId) {
      const scrap = await prisma.workshopScrapItem.findUnique({
        where: { id: String(body.scrapId) },
        select: { jobCard: { select: { branchId: true } } },
      });
      targetBranchId = scrap?.jobCard?.branchId;
    }
    if (targetBranchId !== undefined) {
      const denied = branchAccessError(scope, targetBranchId);
      if (denied) return denied;
    }

    switch (action) {
      case "record": {
        const gate = await workshopActionGate(actor, {
          workshopRoles: ["mechanic", "supervisor", "manager", "storekeeper"],
        });
        if (gate) return gate;
        const { jobCardId, itemDescription, quantity, unit, customerKept } = body;
        if (!jobCardId || !itemDescription) {
          return NextResponse.json(
            { error: "jobCardId and itemDescription are required" },
            { status: 400 }
          );
        }
        const scrap = await WorkshopService.recordScrapItem(
          jobCardId,
          { itemDescription, quantity, unit, customerKept },
          actorName
        );
        return NextResponse.json({ success: true, message: "Scrap item recorded", data: scrap });
      }

      case "return_to_store": {
        const gate = workshopRoleGate(actor, ["admin", "manager", "branch_admin", "storekeeper"]);
        if (gate) return gate;
        const { scrapId } = body;
        if (!scrapId) return NextResponse.json({ error: "scrapId is required" }, { status: 400 });
        const updated = await WorkshopService.returnScrapToStore(scrapId, actorName);
        return NextResponse.json({
          success: true,
          message: "Scrap received at store and recorded in scrap register",
          data: updated,
        });
      }

      case "dispose_or_sell": {
        const gate = workshopRoleGate(actor, ["admin", "manager", "branch_admin"]);
        if (gate) return gate;
        const { scrapId, saleAmount, disposalNotes, actionType } = body;
        if (!scrapId || !actionType) {
          return NextResponse.json(
            { error: "scrapId and actionType ('sold' | 'disposed') are required" },
            { status: 400 }
          );
        }
        const updated = await WorkshopService.disposeOrSellScrap(
          scrapId,
          { saleAmount, disposalNotes, actionType },
          actorName
        );
        return NextResponse.json({
          success: true,
          message:
            actionType === "sold"
              ? "Scrap sold, revenue approved, and GL journal entry posted to Other Income"
              : "Scrap disposed with manager approval",
          data: updated,
        });
      }

      default:
        return NextResponse.json({ error: `Invalid action '${action}'` }, { status: 400 });
    }
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("POST /api/workshops/scrap error:", err);
    return NextResponse.json({ error: err.message || "Failed to process scrap action" }, { status: 400 });
  }
}
