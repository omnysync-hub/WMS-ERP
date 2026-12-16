export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission } from "@/lib/auth/erpActor";
import { canSeeJobProofPhotos } from "@/lib/auth/exposure";
import { JOB_PHOTO_URL_PREFIX, readJobPhoto, readJobPhotoMeta } from "@/lib/jobPhotos";
import { prisma } from "@/lib/prisma";

/**
 * Authenticated serving for uploaded job photos (app audit P8, 2026-12-08).
 *
 * The ERP job / verification pages render stored photo URLs in <img> tags
 * with the web session; the field app uses its mobile Bearer token. The
 * gate accepts any of the jobs read/act permissions those callers hold.
 * Anonymous callers are refused by the gate — job photos are client-site
 * photos and are never public files.
 *
 * Owner/job scoping (Jobs QA 2026-12-14): a technician may fetch only
 * photos they uploaded themselves, or proof photos attached to a job
 * assigned to them (legacy uploads predate the ownership sidecar).
 * Previously any jobs.complete holder could fetch any client-site photo
 * by id.
 *
 * Desk roles (deep audit 2026-12-16, jobs J-06): view_directory alone
 * no longer suffices — a storekeeper fetched any proof photo by id.
 * Non-technicians need a proof-photo right (jobs.verify /
 * view_financials / finalize / feedback, see canSeeJobProofPhotos);
 * everyone else gets the same 404 as a missing photo.
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const gate = await requireJobsPermission(req, [
    "jobs.view_directory",
    "jobs.complete",
    "jobs.verify",
    "jobs.view_financials",
    "jobs.finalize",
    "jobs.feedback",
  ]);
  if (gate.error) return gate.error;

  const { id } = await context.params;

  if ((gate.actor.role || "").toLowerCase() !== "technician" && !canSeeJobProofPhotos(gate.actor)) {
    return NextResponse.json({ error: "Photo not found." }, { status: 404 });
  }

  if ((gate.actor.role || "").toLowerCase() === "technician") {
    const meta = await readJobPhotoMeta(id);
    const ownUpload = Boolean(meta?.ownerId && meta.ownerId === gate.actor.id);
    if (!ownUpload) {
      const onOwnJob = await prisma.job.findFirst({
        where: {
          completionPhotos: { contains: `${JOB_PHOTO_URL_PREFIX}${id}` },
          OR: [
            { assignedTechnicianId: gate.actor.id },
            {
              assignments: {
                some: { technicianId: gate.actor.id, status: { not: "Removed" } },
              },
            },
          ],
        },
        select: { id: true },
      });
      if (!onOwnJob) {
        return NextResponse.json({ error: "Photo not found." }, { status: 404 });
      }
    }
  }

  const photo = await readJobPhoto(id);
  if (!photo) {
    return NextResponse.json({ error: "Photo not found." }, { status: 404 });
  }

  return new NextResponse(new Uint8Array(photo.buf), {
    status: 200,
    headers: {
      "Content-Type": photo.mime,
      "Content-Length": String(photo.buf.length),
      // Short private cache: a day-long immutable cache meant photo
      // removal/access changes could not revoke already-cached copies.
      "Cache-Control": "private, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
    },
  });
}
