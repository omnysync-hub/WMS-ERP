export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { JobsService } from "@/lib/services/JobsService";
import { requireJobsPermission } from "@/lib/auth/erpActor";

/**
 * Auditor verification queue: CompletedPendingVerification (verify
 * auto-finalizes) plus Finalized jobs awaiting checklist verify.
 */
export async function GET(req: NextRequest) {
  const gate = await requireJobsPermission(req, "jobs.verify");
  if (gate.error) return gate.error;

  try {
    const { searchParams } = new URL(req.url);
    const search = searchParams.get("search") || undefined;
    const includeSentBack = searchParams.get("includeSentBack") === "true";
    const countOnly = searchParams.get("countOnly") === "true";

    if (countOnly) {
      const pendingCount = await JobsService.countPendingVerifications();
      return NextResponse.json({ pendingCount });
    }

    // Lazy photos for one job (pass5-02 P5-3): queue rows no longer carry
    // base64 completionPhotos; the Approve modal fetches just its job's.
    const photosFor = searchParams.get("photosFor");
    if (photosFor) {
      const job = await JobsService.getVerificationPhotos(photosFor);
      if (!job) return NextResponse.json({ error: "Job not in the verification queue." }, { status: 404 });
      return NextResponse.json({ id: job.id, jobNumber: job.jobNumber, completionPhotos: job.completionPhotos });
    }

    const limit = Math.min(Math.max(parseInt(searchParams.get("limit") || "50", 10) || 50, 1), 200);
    const offset = Math.max(parseInt(searchParams.get("offset") || "0", 10) || 0, 0);
    const [queue, total, pendingCount] = await Promise.all([
      JobsService.getVerificationQueue({ search, includeSentBack, limit, offset }),
      JobsService.countVerificationQueue({ search, includeSentBack }),
      JobsService.countPendingVerifications(),
    ]);
    return NextResponse.json({
      queue,
      pendingCount,
      total,
      limit,
      offset,
      hasMore: offset + queue.length < total,
      nextOffset: offset + queue.length < total ? offset + queue.length : null,
      truncated: offset + queue.length < total,
      actor: gate.actor.role,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}