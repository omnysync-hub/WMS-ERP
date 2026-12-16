/**
 * GET /api/reports/branch?branchId=<id|all>&from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * One branch's P&L, trial balance (as of `to`, with period movement) and
 * cashbook summary for a PKT date range. branchId=all returns the
 * All-Branches consolidated statements (chart mapped by account code) and
 * is Super Admin only; a branch admin may request only their own branch
 * (plus any UserBranchAccess grants). Omitting branchId defaults to the
 * caller's home branch; a super admin must say which branch (or "all").
 */
import { NextRequest, NextResponse } from "next/server";
import {
  assertCanViewBranchReport,
  authorizeBranchReports,
  BranchReportError,
  branchReportErrorResponse,
  getBranchReport,
  LEGACY_MAIN_BRANCH_ID,
  parseReportRange,
} from "@/lib/branch/reports";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const { actor, error } = await authorizeBranchReports(req);
    if (error) return error;

    const { searchParams } = new URL(req.url);
    const range = parseReportRange(searchParams);

    let branchId = searchParams.get("branchId")?.trim() || "";
    if (!branchId) {
      if (actor.homeBranchId) branchId = actor.homeBranchId;
      else if (actor.allowedBranchIds !== "all" && actor.allowedBranchIds.length === 1) {
        branchId = actor.allowedBranchIds[0];
      } else if (actor.allowedBranchIds !== "all" && actor.allowedBranchIds.length === 0) {
        branchId = LEGACY_MAIN_BRANCH_ID;
      } else {
        throw new BranchReportError(
          "Specify branchId, or branchId=all for the consolidated statements.",
          400,
          "BRANCH_REQUIRED"
        );
      }
    }

    assertCanViewBranchReport(actor, branchId);
    const report = await getBranchReport(range, branchId);

    return NextResponse.json(
      {
        success: true,
        range: { from: range.fromDay, to: range.toDay },
        scope: {
          isSuperAdmin: actor.isSuperAdmin,
          isBranchAdmin: actor.isBranchAdmin,
          homeBranchId: actor.homeBranchId,
          canViewConsolidated: actor.canViewConsolidated,
        },
        report,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return branchReportErrorResponse(error);
  }
}
