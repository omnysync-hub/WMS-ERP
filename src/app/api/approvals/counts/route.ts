export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { resolveJobsActor } from "@/lib/auth/erpActor";
import { visibleQueueCounts, myProjectsSummary } from "@/lib/approvalQueues";

/**
 * GET /api/approvals/counts — permission-scoped pending-work queues
 * (module 22). One endpoint powers the role-home approval cards and
 * sidebar badges; the bell (/api/notifications) reads the same queue
 * definitions, so counts can never disagree between surfaces.
 *
 * Response: { success, role, queues: [{key,label,href,count,
 * oldestAgeHours,amountPkr?,mineOnly?}], myProjects: [...] }
 * Queues the caller cannot act on are absent. Counts are current
 * backlog, never date-range filtered. myProjects is non-empty only
 * for an assigned Project Manager / project supervisor.
 */
export async function GET(req: NextRequest) {
  try {
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const actor = resolved.actor;
    const [queues, myProjects] = await Promise.all([
      visibleQueueCounts(actor),
      myProjectsSummary(actor),
    ]);
    return NextResponse.json({
      success: true,
      role: actor.role,
      queues,
      totalPending: queues.filter((q) => !q.informational).reduce((s, q) => s + q.count, 0),
      myProjects,
    });
  } catch (err: any) {
    console.error("[api/approvals/counts]", err);
    return NextResponse.json({ error: "Could not load approval counts." }, { status: 500 });
  }
}
