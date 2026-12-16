export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { WorkshopService, WorkshopType } from "@/lib/services/WorkshopService";
import { resolveJobsActor, workshopAuthGate, workshopRoleGate } from "@/lib/auth/erpActor";
import { workshopActionGate, workshopParticipantGate } from "@/lib/auth/workshopGate";
import {
  applyBranchWhere,
  branchAccessError,
  branchErrorResponse,
  branchScopeOrError,
  safeStampBranchId,
  type BranchScope,
} from "@/app/api/dashboards/_branchScope";

/** 403 when the target job card (or material requisition's job card) is another branch's. */
async function workshopJobBranchGuard(
  scope: BranchScope,
  body: any
): Promise<NextResponse | null> {
  let branchId: string | null | undefined;
  if (body?.jobCardId) {
    const job = await prisma.workshopJobCard.findUnique({
      where: { id: String(body.jobCardId) },
      select: { branchId: true },
    });
    if (!job) return null; // service raises its existing not-found error
    branchId = job.branchId;
  } else if (body?.requisitionId) {
    const requisition = await prisma.workshopMaterialRequisition.findUnique({
      where: { id: String(body.requisitionId) },
      select: { jobCard: { select: { branchId: true } } },
    });
    if (!requisition) return null;
    branchId = requisition.jobCard?.branchId;
  } else {
    return null;
  }
  const denied = branchAccessError(scope, branchId);
  if (denied) return denied;
  // Assigned staff must belong to the job card's branch (selected-branch view).
  if (scope.mode === "one" && body?.staffId) {
    const employee = await prisma.employee.findUnique({
      where: { id: String(body.staffId) },
      select: { branchId: true },
    });
    if (employee) {
      const staffDenied = branchAccessError(
        { ...scope, allowedBranchIds: scope.branchId ? [scope.branchId] : [] },
        employee.branchId
      );
      if (staffDenied) {
        return NextResponse.json(
          {
            error: "That staff member belongs to a different branch and cannot be assigned to this job card.",
            code: "BRANCH_ACCESS_DENIED",
          },
          { status: 400 }
        );
      }
    }
  }
  return null;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-actor-role, x-actor-name, x-actor-id, *",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

/**
 * Per-app separation: a session opened from the Bikes app may only touch
 * bike jobs, and an HVAC-app session only HVAC jobs. Sessions without an
 * app tag (web ERP, main app) are not restricted here — HR provisioning
 * already controls which apps an employee can open at all.
 */
function workshopAppGuard(actorApp: string | undefined, workshopType: string | null | undefined): NextResponse | null {
  if (!actorApp || !workshopType) return null;
  // App ids are "bikes"/"hvac"; job records use workshopType "bike"/"hvac".
  const typeApp = workshopType === "bike" ? "bikes" : workshopType;
  if ((actorApp === "bikes" || actorApp === "hvac") && actorApp !== typeApp) {
    return NextResponse.json(
      {
        error: `This account is signed in from the ${actorApp === "bikes" ? "Bikes" : "HVAC"} Workshop app and cannot access ${workshopType} jobs.`,
        code: "APP_WORKSHOP_MISMATCH",
      },
      { status: 403 }
    );
  }
  return null;
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const workshopType = searchParams.get("workshopType") as WorkshopType | null;
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const getActor = resolved.actor;
    const participantGate = await workshopParticipantGate(getActor);
    if (participantGate) return participantGate;
    const appGuard = workshopAppGuard(getActor?.app, workshopType);
    if (appGuard) return appGuard;
    const { scope, error: branchError } = await branchScopeOrError(req, getActor);
    if (branchError) return branchError;
    const status = searchParams.get("status");
    const assignedStaffId = searchParams.get("assignedStaffId");
    const customerId = searchParams.get("customerId");
    const search = searchParams.get("search");
    const id = searchParams.get("id");

    if (id) {
      const single = await prisma.workshopJobCard.findUnique({
        where: { id },
        include: {
          customer: true,
          assignedEmployee: true,
          requisitions: {
            include: { product: true },
            orderBy: { createdAt: "desc" },
          },
          scrapItems: {
            orderBy: { createdAt: "desc" },
          },
          toolIssues: {
            include: { tool: true },
            orderBy: { createdAt: "desc" },
          },
          statusLogs: {
            orderBy: { changedAt: "desc" },
          },
        },
      });

      if (!single) {
        return NextResponse.json({ error: "Workshop Job Card not found" }, { status: 404 });
      }
      const singleGuard = workshopAppGuard(getActor?.app, single.workshopType);
      if (singleGuard) return singleGuard;
      const branchDenied = branchAccessError(scope, (single as any).branchId);
      if (branchDenied) return branchDenied;
      return NextResponse.json({ success: true, data: single });
    }

    const where: any = {};
    applyBranchWhere(where, scope);
    if (workshopType) where.workshopType = workshopType;
    if (status && status !== "ALL") where.status = status;
    if (assignedStaffId) where.assignedStaffId = assignedStaffId;
    if (customerId) where.customerId = customerId;

    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { jobNumber: { contains: q, mode: "insensitive" } },
        { bikeRegNo: { contains: q, mode: "insensitive" } },
        { chassisNumber: { contains: q, mode: "insensitive" } },
        { engineNumber: { contains: q, mode: "insensitive" } },
        { bikeMakeModel: { contains: q, mode: "insensitive" } },
        { serialNumber: { contains: q, mode: "insensitive" } },
        { brandModel: { contains: q, mode: "insensitive" } },
        { unitType: { contains: q, mode: "insensitive" } },
        { customerName: { contains: q, mode: "insensitive" } },
        { customerPhone: { contains: q, mode: "insensitive" } },
        { complaint: { contains: q, mode: "insensitive" } },
      ];
    }

    const jobs = await prisma.workshopJobCard.findMany({
      where,
      include: {
        customer: true,
        assignedEmployee: true,
        requisitions: true,
        scrapItems: true,
        toolIssues: {
          where: { status: "issued" },
        },
        statusLogs: {
          take: 3,
          orderBy: { changedAt: "desc" },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return NextResponse.json({ success: true, count: jobs.length, data: jobs });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("GET /api/workshops/jobs error:", err);
    return NextResponse.json({ error: err.message || "Failed to fetch workshop jobs" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const resolved = await resolveJobsActor(req);
    const authError = workshopAuthGate(resolved);
    if (authError) return authError;
    const actor = resolved.actor;
    const actorName = actor?.name || "Workshop Supervisor";

    const body = await req.json();
    const { action } = body;

    const { scope, error: branchError } = await branchScopeOrError(req, actor);
    if (branchError) return branchError;
    const guardError = await workshopJobBranchGuard(scope, body);
    if (guardError) return guardError;

    switch (action) {
      case "create": {
        const gate = await workshopActionGate(actor, {
          workshopRoles: ["supervisor", "manager"],
          erpRoles: ["dispatcher", "hr"],
        });
        if (gate) return gate;
        const appGuard = workshopAppGuard(actor?.app, body.workshopType);
        if (appGuard) return appGuard;
        // Stamp the selected branch (branch users forced to their own).
        // Passed to the service for when it learns branchId, and applied
        // here so the row is stamped either way.
        const branchId = safeStampBranchId(scope, body.branchId);
        const job: any = await WorkshopService.createJobCard(
          { ...body, branchId },
          actorName
        );
        if (branchId && job?.id && job.branchId !== branchId) {
          await prisma.workshopJobCard.update({
            where: { id: job.id },
            data: { branchId },
          });
          job.branchId = branchId;
        }
        return NextResponse.json({ success: true, message: "Job card created successfully", data: job });
      }

      case "assign": {
        const gate = await workshopActionGate(actor, {
          workshopRoles: ["supervisor", "manager"],
          erpRoles: ["dispatcher"],
        });
        if (gate) return gate;
        const { jobCardId, staffId, staffName } = body;
        if (!jobCardId || !staffId || !staffName) {
          return NextResponse.json(
            { error: "jobCardId, staffId, and staffName are required" },
            { status: 400 }
          );
        }
        const updated = await WorkshopService.assignStaff(jobCardId, staffId, staffName, actorName);
        return NextResponse.json({ success: true, message: "Staff assigned successfully", data: updated });
      }

      case "diagnose": {
        const gate = await workshopActionGate(actor, {
          workshopRoles: ["mechanic", "supervisor", "manager"],
        });
        if (gate) return gate;
        const { jobCardId, inspectionFindings, workRequired, estimatedHours, estimatedCost } = body;
        if (!jobCardId || !inspectionFindings || !workRequired) {
          return NextResponse.json(
            { error: "jobCardId, inspectionFindings, and workRequired are required" },
            { status: 400 }
          );
        }
        const updated = await WorkshopService.saveDiagnosis(
          jobCardId,
          { inspectionFindings, workRequired, estimatedHours, estimatedCost },
          actorName
        );
        return NextResponse.json({
          success: true,
          message: "Diagnosis submitted for manager approval",
          data: updated,
        });
      }

      case "approve_diagnosis":
      case "approve": {
        const gate = workshopRoleGate(actor, ["admin", "manager", "branch_admin"]);
        if (gate) return gate;
        const { jobCardId, reason } = body;
        if (!jobCardId) return NextResponse.json({ error: "jobCardId is required" }, { status: 400 });
        const updated = await WorkshopService.approveOrRejectDiagnosis(
          jobCardId,
          "approve",
          reason,
          actorName
        );
        return NextResponse.json({
          success: true,
          message: "Diagnosis approved. Work can now commence.",
          data: updated,
        });
      }

      case "reject_diagnosis":
      case "reject": {
        const gate = workshopRoleGate(actor, ["admin", "manager", "branch_admin"]);
        if (gate) return gate;
        const { jobCardId, reason } = body;
        if (!jobCardId) return NextResponse.json({ error: "jobCardId is required" }, { status: 400 });
        const updated = await WorkshopService.approveOrRejectDiagnosis(
          jobCardId,
          "reject",
          reason,
          actorName
        );
        return NextResponse.json({
          success: true,
          message: "Diagnosis rejected.",
          data: updated,
        });
      }

      case "request_material": {
        const gate = await workshopActionGate(actor, {
          workshopRoles: ["mechanic", "supervisor", "manager"],
        });
        if (gate) return gate;
        const { jobCardId, items } = body;
        if (!jobCardId || !Array.isArray(items) || items.length === 0) {
          return NextResponse.json(
            { error: "jobCardId and an array of items are required" },
            { status: 400 }
          );
        }
        const requisitions = await WorkshopService.requestMaterial(jobCardId, items, actorName);
        return NextResponse.json({
          success: true,
          message: "Material requisition submitted to Store Keeper",
          data: requisitions,
        });
      }

      case "issue_material": {
        const gate = workshopRoleGate(actor, ["admin", "manager", "branch_admin", "storekeeper"]);
        if (gate) return gate;
        const { requisitionId, issuedQty } = body;
        if (!requisitionId || issuedQty == null) {
          return NextResponse.json(
            { error: "requisitionId and issuedQty are required" },
            { status: 400 }
          );
        }
        const updated = await WorkshopService.issueMaterial(
          requisitionId,
          Number(issuedQty),
          actorName
        );
        return NextResponse.json({
          success: true,
          message: "Material issued against job card and ERP stock updated",
          data: updated,
        });
      }

      case "return_material": {
        const gate = await workshopActionGate(actor, {
          workshopRoles: ["mechanic", "supervisor", "manager", "storekeeper"],
        });
        if (gate) return gate;
        const { requisitionId, returnedQty, returnReason } = body;
        if (!requisitionId || returnedQty == null || !returnReason) {
          return NextResponse.json(
            { error: "requisitionId, returnedQty, and returnReason are required" },
            { status: 400 }
          );
        }
        const updated = await WorkshopService.returnMaterial(
          requisitionId,
          Number(returnedQty),
          returnReason,
          actorName
        );
        return NextResponse.json({
          success: true,
          message: "Unused material returned to store and inventory adjusted",
          data: updated,
        });
      }

      case "record_testing":
      case "test": {
        const gate = await workshopActionGate(actor, {
          workshopRoles: ["mechanic", "supervisor", "manager"],
        });
        if (gate) return gate;
        const { jobCardId, testingPressurePsi, testingLeakTest, testingRunTestAmps, testingNotes } = body;
        if (!jobCardId) return NextResponse.json({ error: "jobCardId is required" }, { status: 400 });
        const updated = await WorkshopService.recordTesting(
          jobCardId,
          { testingPressurePsi, testingLeakTest, testingRunTestAmps, testingNotes },
          actorName
        );
        return NextResponse.json({
          success: true,
          message: "Testing results logged successfully",
          data: updated,
        });
      }

      case "complete_job":
      case "complete": {
        const gate = await workshopActionGate(actor, {
          workshopRoles: ["mechanic", "supervisor", "manager"],
        });
        if (gate) return gate;
        const { jobCardId, workDoneSummary } = body;
        if (!jobCardId || !workDoneSummary) {
          return NextResponse.json(
            { error: "jobCardId and workDoneSummary are required" },
            { status: 400 }
          );
        }
        const updated = await WorkshopService.completeJob(jobCardId, workDoneSummary, actorName);
        return NextResponse.json({
          success: true,
          message: "Job marked Completed. Handover for returnable items & final close.",
          data: updated,
        });
      }

      case "record_scrap": {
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
        return NextResponse.json({
          success: true,
          message: "Scrap item recorded against job card",
          data: scrap,
        });
      }

      case "close_job":
      case "close": {
        const gate = workshopRoleGate(actor, ["admin", "manager", "branch_admin"]);
        if (gate) return gate;
        const { jobCardId, closeNotes, deliveryStatus, deliveredTo } = body;
        if (!jobCardId) return NextResponse.json({ error: "jobCardId is required" }, { status: 400 });
        const updated = await WorkshopService.closeJobCard(
          jobCardId,
          { closeNotes, deliveryStatus, deliveredTo },
          actorName
        );
        return NextResponse.json({
          success: true,
          message: "Job card closed and unit ready for delivery",
          data: updated,
        });
      }

      default:
        return NextResponse.json(
          { error: `Invalid or unrecognized action: '${action}'` },
          { status: 400 }
        );
    }
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("POST /api/workshops/jobs error:", err);
    return NextResponse.json({ error: err.message || "Failed to process workshop action" }, { status: 400 });
  }
}
