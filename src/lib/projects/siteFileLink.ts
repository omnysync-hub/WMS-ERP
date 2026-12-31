import crypto from "crypto";
import { getMobileAuthSecret } from "@/lib/auth/mobileAuth";

/**
 * Short-lived link that lets the phone's own viewer open one project file
 * (drawings are mostly PDFs, which the app cannot draw itself). The link is
 * made only after the project/role check, names one document, and dies after
 * five minutes, so the login token never appears in a web address.
 */
const LIFETIME_MS = 5 * 60 * 1000;

function sign(documentId: string, expires: number): string {
  return crypto
    .createHmac("sha256", getMobileAuthSecret())
    .update(`project-file:${documentId}:${expires}`)
    .digest("hex");
}

export function siteFileLink(documentId: string, now = Date.now()): string {
  const expires = now + LIFETIME_MS;
  const q = new URLSearchParams({ d: documentId, e: String(expires), s: sign(documentId, expires) });
  return `/api/mobile/projects/file?${q}`;
}

export function siteFileLinkValid(documentId: string, expires: number, signature: string, now = Date.now()): boolean {
  if (!documentId || !Number.isFinite(expires) || expires < now || expires > now + LIFETIME_MS + 1000) return false;
  const want = Buffer.from(sign(documentId, expires));
  const got = Buffer.from(String(signature || ""));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
