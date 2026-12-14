import crypto from "crypto";
import { promises as fs } from "fs";
import path from "path";

/**
 * Job completion-photo file storage (app audit P8, 2026-12-08).
 *
 * Before P8 the field app embedded proof-of-work photos in the Finish
 * (complete) payload as base64 data-URLs — up to 4 photos, ≤2 MB each,
 * one multi-MB JSON.stringify on the phone's JS thread at submit. Now the
 * app uploads each photo as a file to POST /api/mobile/photos BEFORE the
 * submit, and the complete payload carries only the short URLs returned
 * here (`/api/mobile/photos/<uuid>`). Files live OUTSIDE the app tree
 * (default: a `workman-uploads/job-photos` sibling of the app directory,
 * override with env JOB_PHOTO_DIR) so deploys (git reset + rebuild) can
 * never wipe them. They are served only through the authenticated
 * GET /api/mobile/photos/[id] route — job photos are client-site photos
 * and are never public static files.
 */

/** Per-photo cap — the same 2 MB JobsService.completeJob enforced for data URLs. */
export const JOB_PHOTO_MAX_BYTES = 2 * 1024 * 1024;

export const JOB_PHOTO_URL_PREFIX = "/api/mobile/photos/";

const MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

const EXT_TO_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const PHOTO_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function jobPhotoDir(): string {
  return (
    process.env.JOB_PHOTO_DIR ||
    path.resolve(process.cwd(), "..", "workman-uploads", "job-photos")
  );
}

/** Sniff the real image type from magic bytes; null when not a supported image. */
export function sniffImageMime(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 && // P
    buf[2] === 0x4e && // N
    buf[3] === 0x47 && // G
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

/** True when `value` is a photo reference previously issued by the upload route. */
export function isJobPhotoRef(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith(JOB_PHOTO_URL_PREFIX)) {
    return false;
  }
  return PHOTO_ID_PATTERN.test(value.slice(JOB_PHOTO_URL_PREFIX.length));
}

export interface JobPhotoMeta {
  /** Employee id of the uploader (Jobs QA 2026-12-14: fetch is owner/job scoped). */
  ownerId: string | null;
  uploadedAt: string;
}

export async function saveJobPhoto(
  buf: Buffer,
  mime: string,
  ownerId?: string | null
): Promise<{ id: string; url: string }> {
  const ext = MIME_TO_EXT[mime];
  if (!ext) throw new Error("Unsupported image type");
  const id = crypto.randomUUID();
  const dir = jobPhotoDir();
  await fs.mkdir(dir, { recursive: true });
  // "wx": never overwrite an existing photo — ids are uuids, so a collision
  // would mean something is deeply wrong; failing loudly beats clobbering.
  await fs.writeFile(path.join(dir, `${id}${ext}`), buf, { flag: "wx" });
  // Ownership sidecar next to the photo: there is no photo table, and the
  // fetch route must scope a technician to their own uploads (or photos on
  // jobs assigned to them). Best-effort — a failed sidecar must not lose
  // the photo; the fetch route falls back to job-assignment scoping.
  try {
    const meta: JobPhotoMeta = { ownerId: ownerId || null, uploadedAt: new Date().toISOString() };
    await fs.writeFile(path.join(dir, `${id}.json`), JSON.stringify(meta), { flag: "wx" });
  } catch {
    // ignore — see above
  }
  return { id, url: `${JOB_PHOTO_URL_PREFIX}${id}` };
}

export async function readJobPhoto(
  id: string
): Promise<{ buf: Buffer; mime: string } | null> {
  if (!PHOTO_ID_PATTERN.test(id)) return null;
  const dir = jobPhotoDir();
  for (const [ext, mime] of Object.entries(EXT_TO_MIME)) {
    try {
      const buf = await fs.readFile(path.join(dir, `${id}${ext}`));
      return { buf, mime };
    } catch {
      // Not stored under this extension — try the next one.
    }
  }
  return null;
}

/** Ownership metadata recorded at upload; null for pre-sidecar (legacy) photos. */
export async function readJobPhotoMeta(id: string): Promise<JobPhotoMeta | null> {
  if (!PHOTO_ID_PATTERN.test(id)) return null;
  try {
    const raw = await fs.readFile(path.join(jobPhotoDir(), `${id}.json`), "utf8");
    const parsed = JSON.parse(raw);
    return {
      ownerId: typeof parsed?.ownerId === "string" ? parsed.ownerId : null,
      uploadedAt: typeof parsed?.uploadedAt === "string" ? parsed.uploadedAt : "",
    };
  } catch {
    return null;
  }
}

/** True when an uploaded-photo reference points at a file we actually hold. */
export async function jobPhotoRefExists(ref: string): Promise<boolean> {
  if (!isJobPhotoRef(ref)) return false;
  const id = ref.slice(JOB_PHOTO_URL_PREFIX.length);
  const dir = jobPhotoDir();
  for (const ext of Object.keys(EXT_TO_MIME)) {
    try {
      await fs.access(path.join(dir, `${id}${ext}`));
      return true;
    } catch {
      // Not stored under this extension — try the next one.
    }
  }
  return false;
}
