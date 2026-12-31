export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission, resolveJobsActor } from "@/lib/auth/erpActor";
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
const db = prisma as any;

/**
 * Project evidence scoping (slice23 P1-7): a photo filed on a project
 * (petty/claim receipt, signed DC, signed MIR, daily-progress photo) is
 * viewable by that project's PM/AM/supervisor/engineer/team — the
 * supervisor's receipt/DC was write-only in the app because technician
 * scoping only knew own uploads and own jobs. Membership is identity
 * columns + team rows, same as the mobile projects API.
 */
async function projectMemberCanSee(req: NextRequest, id: string): Promise<boolean> {
  const resolved = await resolveJobsActor(req);
  if (resolved.error || !resolved.actor?.id || resolved.actor.role === "anonymous") return false;
  const ref = `${JOB_PHOTO_URL_PREFIX}${id}`;
  const [slipEntry, entry, material, progress] = await Promise.all([
    db.pettyCashEntry.findFirst({ where: { receiptUrl: ref }, select: { projectId: true } }).catch(() => null),
    db.projectPettyCashEntry.findFirst({ where: { receiptUrl: ref }, select: { projectId: true } }).catch(() => null),
    db.projectMaterialRequest.findFirst({
      where: { OR: [{ signedDcUrl: ref }, { mirSignedUrl: ref }] },
      select: { projectId: true },
    }).catch(() => null),
    db.projectDailyProgress.findFirst({
      where: { photos: { array_contains: ref } },
      select: { projectId: true },
    }).catch(() => null),
  ]);
  const projectId = slipEntry?.projectId || entry?.projectId || material?.projectId || progress?.projectId;
  if (!projectId) return false;
  const byId = await prisma.employee.findUnique({ where: { id: resolved.actor.id }, select: { id: true } });
  const employeeId = byId?.id ||
    (await prisma.employee.findUnique({ where: { erpUserId: resolved.actor.id }, select: { id: true } }))?.id;
  if (!employeeId) return false;
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { managerId: true, assistantManagerId: true, supervisorId: true, engineerId: true },
  });
  if (!project) return false;
  if ([project.managerId, project.assistantManagerId, project.supervisorId, project.engineerId].includes(employeeId)) {
    return true;
  }
  const member = await prisma.projectTeamMember.findUnique({
    where: { projectId_employeeId: { projectId, employeeId } },
    select: { id: true },
  });
  return !!member;
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id: photoId } = await context.params;
  if (await projectMemberCanSee(req, photoId)) {
    const photo = await readJobPhoto(photoId);
    if (!photo) return NextResponse.json({ error: "Photo not found." }, { status: 404 });
    return new NextResponse(new Uint8Array(photo.buf), {
      status: 200,
      headers: {
        "Content-Type": photo.mime,
        "Content-Length": String(photo.buf.length),
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "inline",
      },
    });
  }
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
