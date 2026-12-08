export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission } from "@/lib/auth/erpActor";
import { readJobPhoto } from "@/lib/jobPhotos";

/**
 * Authenticated serving for uploaded job photos (app audit P8, 2026-12-08).
 *
 * The ERP job / verification pages render stored photo URLs in <img> tags
 * with the web session; the field app uses its mobile Bearer token. The
 * gate accepts any of the jobs read/act permissions those callers hold.
 * Anonymous callers are refused by the gate — job photos are client-site
 * photos and are never public files.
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
