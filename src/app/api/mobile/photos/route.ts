export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission, resolveJobsActor } from "@/lib/auth/erpActor";
import { prisma } from "@/lib/prisma";
import {
  JOB_PHOTO_MAX_BYTES,
  saveJobPhoto,
  sniffImageMime,
} from "@/lib/jobPhotos";
import { contentLengthTooLarge, MAX_PHOTO_UPLOAD_BYTES } from "@/lib/requestBody";

/**
 * Proof-of-work photo upload (app audit P8, 2026-12-08).
 *
 * The field app uploads each Finish photo as a FILE (multipart form-data,
 * field name "photo") BEFORE submitting the completion; the complete
 * payload then carries only the returned `url` — no multi-MB base64 JSON
 * on the phone's JS thread, and the app's offline queue stores local file
 * paths instead of base64 payloads. Gated with the same `jobs.complete`
 * permission as the complete action itself. The declared Content-Type is
 * never trusted: the stored type is sniffed from the file's magic bytes.
 */
export async function POST(req: NextRequest) {
  let gate: any = await requireJobsPermission(req, "jobs.complete");
  if (gate.error) {
    // Project photo contract (slice23 P2-16): a site supervisor/team
    // member whose login role lacks jobs.complete still has to upload
    // receipt / signed DC / MIR / progress photos. Project membership
    // (identity columns or team row on any project) is the gate then;
    // the photo only becomes visible through project scoping.
    const resolved = await resolveJobsActor(req);
    const actor = resolved.error ? null : resolved.actor;
    let allowed = false;
    if (actor?.id && actor.role !== "anonymous") {
      const byId = await prisma.employee.findUnique({ where: { id: actor.id }, select: { id: true } });
      const employeeId = byId?.id ||
        (await prisma.employee.findUnique({ where: { erpUserId: actor.id }, select: { id: true } }))?.id;
      if (employeeId) {
        const db = prisma as any;
        const [project, membership] = await Promise.all([
          db.project.findFirst({
            where: {
              OR: [
                { managerId: employeeId }, { assistantManagerId: employeeId },
                { supervisorId: employeeId }, { engineerId: employeeId },
              ],
            },
            select: { id: true },
          }),
          prisma.projectTeamMember.findFirst({ where: { employeeId }, select: { id: true } }),
        ]);
        allowed = !!(project || membership);
      }
    }
    if (!allowed) return gate.error;
    gate = { actor };
  }

  // Clean JSON 413 on every host (Jobs QA 2026-12-14): reject an oversized
  // upload from its declared length before multipart parsing, instead of
  // the host-dependent 500 HTML a direct Next.js hit used to return.
  const tooLarge = contentLengthTooLarge(req, MAX_PHOTO_UPLOAD_BYTES);
  if (tooLarge) return tooLarge;

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json(
      { error: "Expected a multipart form-data upload." },
      { status: 400 }
    );
  }

  const file = form.get("photo");
  if (!(file instanceof File)) {
    return NextResponse.json(
      { error: "Missing 'photo' file field." },
      { status: 400 }
    );
  }
  if (file.size === 0) {
    return NextResponse.json({ error: "Photo file is empty." }, { status: 400 });
  }
  if (file.size > JOB_PHOTO_MAX_BYTES) {
    return NextResponse.json(
      { error: "Photo must be smaller than 2 MB." },
      { status: 413 }
    );
  }

  const buf = Buffer.from(await file.arrayBuffer());
  const mime = sniffImageMime(buf);
  if (!mime) {
    return NextResponse.json(
      { error: "Photo must be a JPEG, PNG or WebP image." },
      { status: 415 }
    );
  }

  try {
    const saved = await saveJobPhoto(buf, mime, gate.actor.id || null);
    return NextResponse.json(
      { id: saved.id, url: saved.url, contentType: mime, size: buf.length },
      { status: 201 }
    );
  } catch (e: any) {
    return NextResponse.json(
      { error: `Could not store photo (${e?.message || "unknown error"}).` },
      { status: 500 }
    );
  }
}
