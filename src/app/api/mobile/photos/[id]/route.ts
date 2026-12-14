export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission } from "@/lib/auth/erpActor";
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
 * by id. Desk roles (view_directory / verify) keep full read access for
 * the ERP job and verification pages.
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const gate = await requireJobsPermission(req, [
    "jobs.view_directory",
    "jobs.complete",
    "jobs.verify",
  ]);
  if (gate.error) return gate.error;

  const { id } = await context.params;

  if ((gate.actor.role || "").toLowerCase() === "technician") {
    const meta = await readJobPhotoMeta(id);
    const ownUpload = Boolean(meta?.ownerId && meta.ownerId === gate.actor.id);
    if (!ownUpload) {
      const onOwnJob = await prisma.job.findFirst({
        where: {
          completionPhotos: { contains: `${JOB_PHOTO_URL_PREFIX}${id}` },
          OR: [
            { assignedTechnicianId: gate.actor.id },
            { assignments: { some: { technicianId: gate.actor.id } } },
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
      "Cache-Control": "private, max-age=86400, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
    },
  });
}
