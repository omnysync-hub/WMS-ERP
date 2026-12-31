export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { isJobPhotoRef, readJobPhoto, JOB_PHOTO_URL_PREFIX } from "@/lib/jobPhotos";
import { siteFileLinkValid } from "@/lib/projects/siteFileLink";

/**
 * GET /api/mobile/projects/file?d=&e=&s= — one project document, opened from
 * the app in the phone's browser. No session: the signed five-minute link IS
 * the permission (made by POST /api/mobile/projects { action: "document_link" }
 * after the role check). Only PDFs and pictures are served.
 */
const page = (text: string, status: number) =>
  new NextResponse(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

const file = (buf: Buffer, mime: string) =>
  new NextResponse(new Uint8Array(buf), {
    headers: {
      "Content-Type": mime,
      "Content-Disposition": "inline",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const id = q.get("d") || "";
  if (!siteFileLinkValid(id, Number(q.get("e")), q.get("s") || "")) {
    return page("This link has expired. Go back to the app and open the file again.", 403);
  }
  const doc = await prisma.projectDocument.findUnique({ where: { id }, select: { url: true } });
  const url = String(doc?.url || "");
  const inline = /^data:(application\/pdf|image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(url);
  if (inline) return file(Buffer.from(inline[2], "base64"), inline[1]);
  if (isJobPhotoRef(url as unknown)) {
    const photo = await readJobPhoto(url.slice(JOB_PHOTO_URL_PREFIX.length));
    if (photo) return file(photo.buf, photo.mime);
  }
  if (/^https:\/\//i.test(url)) return NextResponse.redirect(url);
  return page("This file could not be found. Ask the office to upload it again.", 404);
}
