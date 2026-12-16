export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { WorkshopService } from "@/lib/services/WorkshopService";
import { resolveJobsActor } from "@/lib/auth/erpActor";
import { workshopReportsGate } from "@/lib/auth/workshopGate";
import {
  branchErrorResponse,
  branchFragment,
  branchScopeOrError,
  rowInSelectedBranch,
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
    const reportsGate = workshopReportsGate(resolved.actor);
    if (reportsGate) return reportsGate;
    const { searchParams } = new URL(req.url);
    const reportType = searchParams.get("reportType") as any;
    const workshopType = searchParams.get("workshopType") || undefined;
    const search = searchParams.get("search") || undefined;

    if (!reportType) {
      return NextResponse.json(
        { error: "Query parameter 'reportType' is required." },
        { status: 400 }
      );
    }

    const { scope, error: branchError } = await branchScopeOrError(req, resolved.actor);
    if (branchError) return branchError;

    // Pass the branch fragment through for when WorkshopService honours
    // it, and post-filter rows that carry a branch (job cards / scrap
    // via jobCard) so a branch user never sees another branch's rows.
    // Aggregate rows without a branch (e.g. mechanic productivity) rely
    // on the service honouring branchWhere — see slice report.
    const rawData: any = await WorkshopService.getReports(reportType, {
      workshopType,
      search,
      branchWhere: branchFragment(scope),
      branchId: scope.branchId,
    } as any);
    const data =
      scope.mode === "all" || !Array.isArray(rawData)
        ? rawData
        : rawData.filter((row: any) => {
            const rowBranch =
              row?.branchId ?? row?.jobCard?.branchId ?? undefined;
            return rowBranch === undefined
              ? true
              : rowInSelectedBranch(scope, rowBranch);
          });

    return NextResponse.json({ success: true, reportType, count: Array.isArray(data) ? data.length : 1, data });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("GET /api/workshops/reports error:", err);
    return NextResponse.json({ error: err.message || "Failed to generate workshop report" }, { status: 500 });
  }
}
