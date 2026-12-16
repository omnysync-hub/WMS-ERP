/**
 * GET /api/reports/branch-comparison?from=YYYY-MM-DD&to=YYYY-MM-DD
 *     [&includeConsolidated=1]
 *
 * Branch comparison table for a PKT date range: jobs created/completed,
 * GL revenue, expenses, profit, margin and cashbook summary per branch.
 *
 * Access (enforced in lib/branch/reports):
 *  - Super Admin: every branch; includeConsolidated=1 adds the All-Branches
 *    consolidated P&L / trial balance / cashbook (accounts mapped by code).
 *  - Branch admin / branch user: only their granted branch(es), never the
 *    consolidated statements (asking for them is a 403, not a silent drop).
 */
import { NextRequest, NextResponse } from "next/server";
import {
  assertCanViewBranchReport,
  authorizeBranchReports,
  branchReportErrorResponse,
  getBranchComparison,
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
    const includeConsolidated =
      searchParams.get("includeConsolidated") === "1" ||
      searchParams.get("includeConsolidated") === "true";
    if (includeConsolidated) assertCanViewBranchReport(actor, "all");

    // Super admin compares every branch; everyone else only their grants.
    // A branch user with no grant yet on a pre-seed install sees legacy Main.
    const branchIds =
      actor.allowedBranchIds === "all"
        ? null
        : actor.allowedBranchIds.length
          ? actor.allowedBranchIds
          : [LEGACY_MAIN_BRANCH_ID];

    const comparison = await getBranchComparison(range, branchIds, {
      includeConsolidated,
    });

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
        ...comparison,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return branchReportErrorResponse(error);
  }
}
