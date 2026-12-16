export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { WorkshopService } from "@/lib/services/WorkshopService";
import { resolveJobsActor, workshopAuthGate, workshopRoleGate } from "@/lib/auth/erpActor";
import { workshopActionGate, workshopParticipantGate } from "@/lib/auth/workshopGate";
import {
  auditStampedBranchId,
  branchAccessError,
  branchErrorResponse,
  branchFragment,
  branchScopeOrError,
  filterByAuditStampedBranch,
  safeStampBranchId,
  stampRowBranchViaAudit,
} from "@/app/api/dashboards/_branchScope";

/**
 * WorkshopTool / WorkshopToolCount have no branchId column in the schema
 * slice, so tool ownership is recorded as a branch-scoped audit stamp at
 * creation (legacy unstamped = Main Branch) and enforced from it here.
 * Tool issues additionally scope through their job card when linked.
 */
async function toolBranchDenied(scope: any, toolId: string) {
  const stamped = await auditStampedBranchId("WorkshopTool", toolId);
  return branchAccessError(scope, stamped === undefined ? null : stamped);
}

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
    const workshopType = searchParams.get("workshopType") || "all";
    const view = searchParams.get("view");
    const { scope, error: branchError } = await branchScopeOrError(req, resolved.actor);
    if (branchError) return branchError;

    if (view === "audits") {
      const allAudits = await prisma.workshopToolCount.findMany({
        where: workshopType !== "all" ? { workshopType } : undefined,
        orderBy: { createdAt: "desc" },
      });
      const audits = await filterByAuditStampedBranch(
        scope,
        "WorkshopToolCount",
        allAudits
      );
      return NextResponse.json({ success: true, data: audits });
    }

    if (view === "issues") {
      const bw = branchFragment(scope);
      const allIssues = await prisma.workshopToolIssue.findMany({
        where: {
          status: "issued",
          tool: workshopType !== "all" ? { workshopType: { in: [workshopType, "general"] } } : undefined,
          // Issues linked to a job card scope through it; unlinked
          // issues are filtered by their tool's audit stamp below.
          ...(Object.keys(bw).length
            ? { OR: [{ jobCard: bw }, { jobCardId: null }] }
            : {}),
        },
        include: {
          tool: true,
          jobCard: true,
        },
        orderBy: { issuedAt: "desc" },
      });
      let issues = allIssues;
      if (scope.mode === "one") {
        const stampedTools = await filterByAuditStampedBranch(
          scope,
          "WorkshopTool",
          [...new Map(allIssues.map((i: any) => [i.toolId, { id: i.toolId }])).values()]
        );
        const allowedToolIds = new Set(stampedTools.map((t) => t.id));
        issues = allIssues.filter(
          (i: any) => i.jobCardId || allowedToolIds.has(i.toolId)
        );
      }
      return NextResponse.json({ success: true, data: issues });
    }

    const allTools = await WorkshopService.listTools(workshopType);
    const tools = await filterByAuditStampedBranch(scope, "WorkshopTool", allTools);
    return NextResponse.json({ success: true, count: tools.length, data: tools });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("GET /api/workshops/tools error:", err);
    return NextResponse.json({ error: err.message || "Failed to fetch tools" }, { status: 500 });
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
    // Existing tool / issue / job card must belong to an accessible branch.
    if (body?.toolId) {
      const denied = await toolBranchDenied(scope, String(body.toolId));
      if (denied) return denied;
    }
    if (body?.issueId) {
      const issue = await prisma.workshopToolIssue.findUnique({
        where: { id: String(body.issueId) },
        select: { toolId: true, jobCard: { select: { branchId: true } } },
      });
      if (issue?.jobCard) {
        const denied = branchAccessError(scope, issue.jobCard.branchId);
        if (denied) return denied;
      } else if (issue?.toolId) {
        const denied = await toolBranchDenied(scope, issue.toolId);
        if (denied) return denied;
      }
    }
    if (body?.jobCardId) {
      const job = await prisma.workshopJobCard.findUnique({
        where: { id: String(body.jobCardId) },
        select: { branchId: true },
      });
      if (job) {
        const denied = branchAccessError(scope, job.branchId);
        if (denied) return denied;
      }
    }

    switch (action) {
      case "create": {
        const gate = workshopRoleGate(actor, ["admin", "manager", "branch_admin", "storekeeper"]);
        if (gate) return gate;
        const { toolCode, name, category, workshopType, totalQuantity, location } = body;
        if (!toolCode || !name || !category) {
          return NextResponse.json(
            { error: "toolCode, name, and category are required" },
            { status: 400 }
          );
        }
        const branchId = safeStampBranchId(scope, body.branchId);
        const tool: any = await WorkshopService.createTool({
          toolCode,
          name,
          category,
          workshopType: workshopType || "general",
          totalQuantity: Number(totalQuantity) || 1,
          location,
        });
        await stampRowBranchViaAudit(
          actor,
          branchId,
          "WorkshopTool",
          tool.id,
          `Tool ${tool.toolCode} added to branch register`
        );
        return NextResponse.json({ success: true, message: "Tool added to register", data: tool });
      }

      case "issue": {
        const gate = await workshopActionGate(actor, {
          workshopRoles: ["storekeeper", "manager"],
        });
        if (gate) return gate;
        const { toolId, staffId, staffName, jobCardId, quantity, expectedReturnDate, notes } = body;
        if (!toolId || !staffName) {
          return NextResponse.json(
            { error: "toolId and staffName are required" },
            { status: 400 }
          );
        }
        const issue = await WorkshopService.issueTool({
          toolId,
          staffId,
          staffName,
          jobCardId,
          quantity: Number(quantity) || 1,
          expectedReturnDate: expectedReturnDate ? new Date(expectedReturnDate) : undefined,
          notes,
          issuedBy: actorName,
        });
        return NextResponse.json({ success: true, message: "Tool issued successfully", data: issue });
      }

      case "return": {
        const gate = await workshopActionGate(actor, {
          workshopRoles: ["storekeeper", "manager"],
        });
        if (gate) return gate;
        const { issueId, returnCondition, notes } = body;
        if (!issueId || !returnCondition) {
          return NextResponse.json(
            { error: "issueId and returnCondition are required" },
            { status: 400 }
          );
        }
        const returned = await WorkshopService.returnTool(issueId, {
          returnCondition,
          notes,
          returnedBy: actorName,
        });
        return NextResponse.json({ success: true, message: "Tool returned to register", data: returned });
      }

      case "audit": {
        const gate = workshopRoleGate(actor, ["admin", "manager", "branch_admin", "storekeeper"]);
        if (gate) return gate;
        const { workshopType, auditMonth, totalToolsCounted, discrepancyCount, verifiedBy, notes } = body;
        if (!workshopType || !auditMonth) {
          return NextResponse.json(
            { error: "workshopType and auditMonth are required" },
            { status: 400 }
          );
        }
        const branchId = safeStampBranchId(scope, body.branchId);
        const audit: any = await WorkshopService.recordToolAudit({
          workshopType,
          auditMonth,
          countedBy: actorName,
          verifiedBy,
          totalToolsCounted: Number(totalToolsCounted) || 0,
          discrepancyCount: Number(discrepancyCount) || 0,
          notes,
        });
        await stampRowBranchViaAudit(
          actor,
          branchId,
          "WorkshopToolCount",
          audit.id,
          `Tool audit ${auditMonth} recorded for branch`
        );
        return NextResponse.json({ success: true, message: "Tool audit recorded", data: audit });
      }

      default:
        return NextResponse.json({ error: `Invalid action '${action}'` }, { status: 400 });
    }
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("POST /api/workshops/tools error:", err);
    return NextResponse.json({ error: err.message || "Failed to process tool action" }, { status: 400 });
  }
}
