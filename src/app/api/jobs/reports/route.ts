export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { JobReportService } from "@/lib/services/JobReportService";
import { requireOfficePermission } from "@/lib/auth/erpActor";
import { prisma } from "@/lib/prisma";
import { branchWhere } from "@/lib/branch/branchContext";
import { applyBranchWhere, branchErrorResponse, branchScopeOrError } from "../_branch";

export async function GET(req: NextRequest) {
  const gate = await requireOfficePermission(req, ["jobs.reports", "jobs.view_financials"]);
  if (gate.error) return gate.error;
  try {
    // Multi-branch: reports are scoped to the caller's selected branch.
    const branch = await branchScopeOrError(req, gate.actor);
    if (branch.error) return branch.error;
    const scope = branch.scope;
    const { searchParams } = new URL(req.url);
    const period = (searchParams.get("period") || "today") as any;
    const startDate = searchParams.get("startDate") || undefined;
    const endDate = searchParams.get("endDate") || undefined;
    const technicianId = searchParams.get("technicianId") || undefined;
    const statusGroup = (searchParams.get("statusGroup") || "all") as any;
    const jobType = searchParams.get("jobType") || undefined;

    const report = await JobReportService.generateReport({
      period,
      startDate,
      endDate,
      technicianId,
      statusGroup,
      jobType,
      // Branch scope for JobReportService to merge into its job query
      // (branchWhere fragment + selected branch id). Until the service
      // honours it, the guard below refuses to serve a report whose
      // rows/totals reach outside the caller's branch.
      ...(scope.mode === "one"
        ? { branchId: scope.branchId, branchWhere: branchWhere(scope) }
        : {}),
    } as never);

    if (scope.mode === "one") {
      const detailedIds = (report.jobsDetailed || [])
        .map((j: { id?: string }) => j.id)
        .filter(Boolean) as string[];
      const inScopeWhere: any = {
        createdAt: {
          gte: new Date(report.meta.startDate),
          lte: new Date(report.meta.endDate),
        },
      };
      applyBranchWhere(inScopeWhere, scope);
      if (technicianId && technicianId !== "ALL") {
        inScopeWhere.assignedTechnicianId = technicianId;
      }
      if (jobType && jobType !== "ALL") inScopeWhere.jobType = jobType;
      const [inScopeTotal, inScopeDetailed] = await Promise.all([
        prisma.job.count({ where: inScopeWhere }),
        detailedIds.length
          ? prisma.job.count({
              where: { id: { in: detailedIds }, AND: [branchWhere(scope) as never] },
            })
          : Promise.resolve(0),
      ]);
      if (
        report.summary.totalJobs > inScopeTotal ||
        inScopeDetailed < detailedIds.length
      ) {
        return NextResponse.json(
          {
            error:
              "Branch-scoped job reports are not available yet. Ask the Super Admin for a consolidated report, or switch to a branch you can report on.",
            code: "BRANCH_REPORT_UNSCOPED",
          },
          { status: 403 }
        );
      }
    }

    return NextResponse.json(report);
  } catch (err: any) {
    const branchError = branchErrorResponse(err);
    if (branchError) return branchError;
    console.error("Job Reports generation error:", err);
    return NextResponse.json({ error: err.message || "Failed to generate report" }, { status: 500 });
  }
}
