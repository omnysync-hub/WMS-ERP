export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission } from "@/lib/auth/erpActor";
import { JOB_PHOTO_URL_PREFIX, readJobPhoto, readJobPhotoMeta } from "@/lib/jobPhotos";
import { prisma } from "@/lib/prisma";
import {
  actorBranchId,
  actorIsSuperAdmin,
  branchForEmployee,
  branchWhere,
} from "../../_branch";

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

  const isTechnician = (gate.actor.role || "").toLowerCase() === "technician";
  // Branch lock: technicians see own-branch jobs only; a branch-locked
  // desk role (branch_admin etc.) is scoped the same way, while the
  // super admin keeps full read access.
  const branchLocked = isTechnician || (!actorIsSuperAdmin(gate.actor) && Boolean(actorBranchId(gate.actor)));
  if (branchLocked) {
    const meta = await readJobPhotoMeta(id);
    const ownUpload = Boolean(meta?.ownerId && meta.ownerId === gate.actor.id);
    if (!ownUpload) {
      const branch = await branchForEmployee(gate.actor.id, actorBranchId(gate.actor));
      const onBranchJob = await prisma.job.findFirst({
        where: {
          completionPhotos: { contains: `${JOB_PHOTO_URL_PREFIX}${id}` },
          ...branchWhere(branch),
          ...(isTechnician
            ? {
                OR: [
                  { assignedTechnicianId: gate.actor.id },
                  { assignments: { some: { technicianId: gate.actor.id } } },
                ],
              }
            : {}),
        } as any,
        select: { id: true },
      });
      // Not yet attached to a job (completion in flight): the uploader's
      // branch decides, so branch verification of fresh uploads works.
      const uploaderSameBranch =
        !onBranchJob && branch.resolved && meta?.ownerId
          ? (await branchForEmployee(meta.ownerId)).id === branch.id
          : false;
      if (!onBranchJob && !uploaderSameBranch) {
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
