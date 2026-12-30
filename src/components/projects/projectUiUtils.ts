// Shared Projects-UI helpers: one final-bill definition, safe file URLs,
// phone-photo upload handling (HEIC + compression) and print windows.

/** Retention held: a fixed amount wins over the percent (mirrors the API). */
export function retentionHeld(
  contractValue: number,
  retentionPercent?: number | null,
  retentionAmount?: number | null
): number {
  const fixed = Number(retentionAmount) || 0;
  if (fixed > 0) return fixed;
  const pct = Number(retentionPercent) || 0;
  return pct > 0 ? (contractValue * pct) / 100 : 0;
}

/**
 * THE final-bill amount, everywhere: contract − retention − already invoiced
 * (matches the server create_final_bill). Signed on purpose: a negative value
 * means the contract is already over-billed and must be shown, not floored.
 */
export function finalBillRemaining(
  contractValue: number,
  retention: number,
  invoicedAmount: number
): number {
  return contractValue - retention - invoicedAmount;
}

/** Only http(s), data:image/pdf, blob and same-site relative URLs are links. */
export function safeHref(url?: string | null): string | null {
  if (!url) return null;
  const u = String(url).trim();
  if (!u) return null;
  if (/^https?:\/\//i.test(u)) return u;
  if (/^data:(image\/(jpeg|png|webp|gif)|application\/pdf)[;,]/i.test(u)) return u;
  if (/^blob:/i.test(u)) return u;
  if (u.startsWith("/") && !u.startsWith("//")) return u;
  return null;
}

export function isValidFileUrl(url: string): boolean {
  return safeHref(url) !== null;
}

const DATA_URL_MAX = 2_700_000;

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("read"));
    reader.onerror = () => reject(new Error("read"));
    reader.readAsDataURL(file);
  });
}

/**
 * Read an uploaded receipt/photo/document as a data URL.
 * - Accepts JPEG/PNG/WebP/PDF plus iPhone HEIC/HEIF.
 * - Images are downscaled/re-encoded to JPEG when large (or HEIC, where the
 *   browser can decode it, e.g. Safari) so phone photos fit the ~2 MB cap.
 * Throws Error with a user-facing message on failure.
 */
export async function readUploadAsDataUrl(
  file: File,
  opts: { allowPdf?: boolean } = {}
): Promise<string> {
  const allowPdf = opts.allowPdf !== false;
  const name = (file.name || "").toLowerCase();
  const isHeic =
    file.type === "image/heic" || file.type === "image/heif" || /\.(heic|heif)$/.test(name);
  const isImage = isHeic || ["image/jpeg", "image/png", "image/webp"].includes(file.type);
  const isPdf = allowPdf && file.type === "application/pdf";
  if (!isImage && !isPdf) {
    throw new Error(
      allowPdf
        ? "File must be a JPEG, PNG, WebP or HEIC image, or a PDF."
        : "Photo must be a JPEG, PNG, WebP or HEIC image."
    );
  }
  if (isPdf) {
    const url = await readAsDataUrl(file);
    if (url.length > DATA_URL_MAX)
      throw new Error("File is too large. Please choose a smaller file (under ~2 MB) or paste a URL.");
    return url;
  }
  // Small web-safe images pass through untouched.
  if (!isHeic && file.size <= 1_800_000) {
    const url = await readAsDataUrl(file);
    if (url.length <= DATA_URL_MAX) return url;
  }
  // Downscale / convert (also the HEIC path where the browser can decode it).
  try {
    const bitmap = await createImageBitmap(file);
    const maxSide = 1600;
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas");
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    let url = canvas.toDataURL("image/jpeg", 0.82);
    if (url.length > DATA_URL_MAX) url = canvas.toDataURL("image/jpeg", 0.6);
    if (url.length > DATA_URL_MAX) throw new Error("too-large");
    return url;
  } catch {
    if (isHeic)
      throw new Error(
        "This browser cannot convert HEIC photos. Please share the photo as JPEG (iPhone: Settings > Camera > Formats > Most Compatible) or paste a file URL."
      );
    throw new Error("Could not read that photo, or it is too large (over ~2 MB). Please choose a smaller photo.");
  }
}

export const UPLOAD_ACCEPT =
  "image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif,application/pdf";
export const PHOTO_ACCEPT =
  "image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif";

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Open a clean print window for a document (BOQ / DO / petty statement). */
export function printDocument(title: string, bodyHtml: string): boolean {
  const win = window.open("", "_blank", "width=900,height=700");
  if (!win) return false;
  win.document.write(
    `<!doctype html><html><head><title>${escapeHtml(title)}</title><style>` +
      `body{font-family:Arial,sans-serif;color:#18181b;margin:32px;font-size:12px}` +
      `h1{font-size:16px;margin:0 0 4px}h2{font-size:13px;margin:18px 0 6px}` +
      `.sub{color:#52525b;margin-bottom:16px}table{width:100%;border-collapse:collapse}` +
      `th,td{border:1px solid #d4d4d8;padding:6px 8px;text-align:left;vertical-align:top}` +
      `th{background:#f4f4f5}.r{text-align:right}.tot{font-weight:bold;background:#fafafa}` +
      `@media print{body{margin:12px}}</style></head><body>${bodyHtml}</body></html>`
  );
  win.document.close();
  win.focus();
  win.setTimeout(() => win.print(), 250);
  return true;
}

/** Calendar day (YYYY-MM-DD) of an ISO timestamp in Pakistan time. */
export function pktIsoDay(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : "";
  // en-CA gives YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}
