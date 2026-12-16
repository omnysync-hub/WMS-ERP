export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { JobsService } from "@/lib/services/JobsService";
import { requireJobsPermission } from "@/lib/auth/erpActor";
import { prisma } from "@/lib/prisma";
import { branchWhere } from "@/lib/branch/branchContext";
import { branchErrorResponse, branchScopeOrError } from "../_branch";

/**
 * Auditor verification queue.
 * Shows Finalized jobs awaiting checklist verify (LOGICS: Verified follows Finalized).
 * CompletedPendingVerification is accountant finalize work — not listed here.
 *
 * Multi-branch: the queue and its pending count are scoped to the
 * caller's branch. JobsService (outside this slice) has no branch
 * parameter yet, so the queue rows are filtered here by each job's
 * branchId and the count is recomputed with the same status rule
 * branchWhere-scoped; the super admin in "all" mode sees everything,
 * exactly as before.
 */
export async function GET(req: NextRequest) {
  const gate = await requireJobsPermission(req, "jobs.verify");
  if (gate.error) return gate.error;

  try {
    const branch = await branchScopeOrError(req, gate.actor);
    if (branch.error) return branch.error;
    const scope = branch.scope;

    const { searchParams } = new URL(req.url);
    const search = searchParams.get("search") || undefined;
    const includeSentBack = searchParams.get("includeSentBack") === "true";
    const countOnly = searchParams.get("countOnly") === "true";

    const scopedPendingCount = () =>
      scope.mode === "all"
        ? JobsService.countPendingVerifications()
        : prisma.job.count({
            where: {
              OR: [
                { status: "CompletedPendingVerification" },
                { status: "Finalized" },
              ],
              qualityFlag: { notIn: ["sent_back"] },
              AND: [branchWhere(scope) as never],
            },
          });

    if (countOnly) {
      const pendingCount = await scopedPendingCount();
      return NextResponse.json({ pendingCount });
    }

    const [allQueue, pendingCount] = await Promise.all([
      JobsService.getVerificationQueue({ search, includeSentBack }),
      scopedPendingCount(),
    ]);
    const queue =
      scope.mode === "all"
        ? allQueue
        : allQueue.filter((job: { branchId?: string | null }) =>
            // Selected-branch semantics, matching branchWhere lists:
            // null branchId is a Main Branch legacy row.
            job.branchId
              ? job.branchId === scope.branchId
              : Boolean(scope.isMainBranch)
          );
    return NextResponse.json({ queue, pendingCount, actor: gate.actor.role });
  } catch (err: any) {
    const branchError = branchErrorResponse(err);
    if (branchError) return branchError;
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
