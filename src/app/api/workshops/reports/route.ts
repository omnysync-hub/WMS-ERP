export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { corsHeadersFor } from "@/lib/cors";
import { WorkshopService } from "@/lib/services/WorkshopService";
import { resolveJobsActor } from "@/lib/auth/erpActor";
import { workshopReportsGate } from "@/lib/auth/workshopGate";


export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(req) });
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
    const REPORT_TYPES = ["bike_history", "hvac_history", "mechanic_productivity", "job_costing", "material_flow", "pending_jobs", "tools_report", "scrap_report"];
    if (!REPORT_TYPES.includes(reportType)) {
      return NextResponse.json({ error: `Unknown reportType. Use one of: ${REPORT_TYPES.join(", ")}.` }, { status: 400 });
    }
    if (workshopType && !["bike", "hvac", "general"].includes(workshopType)) {
      return NextResponse.json({ error: "workshopType must be 'bike', 'hvac' or 'general'." }, { status: 400 });
    }

    const data = await WorkshopService.getReports(reportType, {
      workshopType,
      search,
    });

    return NextResponse.json({ success: true, reportType, count: Array.isArray(data) ? data.length : 1, data });
  } catch (err: any) {
    console.error("GET /api/workshops/reports error:", err);
    return NextResponse.json({ error: "Failed to generate workshop report" }, { status: 500 });
  }
}
