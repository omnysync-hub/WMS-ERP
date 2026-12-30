import { NextRequest, NextResponse } from "next/server";

/**
 * Clean 413 handling for oversized request bodies (Jobs QA 2026-12-14).
 *
 * Large bodies used to fail host-dependently: the public edge returned
 * 413 while a direct Next.js hit returned a 500 HTML page (100k-char
 * remarks, >2 MB photo upload). These guards run in the app itself —
 * middleware first (Content-Length, before auth work), then the route —
 * so every host answers the same JSON 413.
 *
 * Limits: job JSON must still fit a completion carrying legacy base64
 * proof photos (4 x ~2.7 MB data-URLs + overhead), hence 12 MB; a photo
 * upload is one <=2 MB file plus multipart overhead, hence 3 MB.
 */
export const MAX_JOB_JSON_BYTES = 12 * 1024 * 1024;
export const MAX_PHOTO_UPLOAD_BYTES = 3 * 1024 * 1024;
/** BOQ Excel import: one <=5 MB file plus multipart overhead
 *  (pass5-01 D4: oversize died as framework 500 HTML). */
export const MAX_EXCEL_UPLOAD_BYTES = 5 * 1024 * 1024 + 64 * 1024;

export function payloadTooLargeResponse(maxBytes: number): NextResponse {
  return NextResponse.json(
    {
      error: `Request body is too large (max ${Math.round(maxBytes / (1024 * 1024))} MB). Reduce the payload and retry.`,
      code: "PAYLOAD_TOO_LARGE",
    },
    { status: 413 }
  );
}

/** 413 response when the declared Content-Length exceeds the cap, else null. */
export function contentLengthTooLarge(
  req: NextRequest,
  maxBytes: number
): NextResponse | null {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return payloadTooLargeResponse(maxBytes);
  }
  return null;
}

/**
 * Read + parse a JSON body with a hard byte cap (also covers chunked
 * bodies with no Content-Length). Returns { body } or { error } where
 * error is a ready-to-return 413 / 400 response.
 */
export async function readJsonBodyLimited(
  req: NextRequest,
  maxBytes: number = MAX_JOB_JSON_BYTES
): Promise<{ body: any; error: null } | { body: null; error: NextResponse }> {
  const declared = contentLengthTooLarge(req, maxBytes);
  if (declared) return { body: null, error: declared };
  let text: string;
  try {
    text = await req.text();
  } catch {
    return {
      body: null,
      error: NextResponse.json({ error: "Request body could not be read." }, { status: 400 }),
    };
  }
  if (new TextEncoder().encode(text).length > maxBytes) {
    return { body: null, error: payloadTooLargeResponse(maxBytes) };
  }
  try {
    return { body: text ? JSON.parse(text) : {}, error: null };
  } catch {
    return {
      body: null,
      error: NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 }),
    };
  }
}
