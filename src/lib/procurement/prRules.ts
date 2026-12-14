/**
 * Pure purchase-requisition rules (no prisma) — shared by the service layer,
 * the API route, and the UI so eligibility is decided in exactly one place.
 *
 * Rights model (Muhammad, 2026-11-28 — inviolable): PRs are created only by
 * storekeepers (procurement.pr.create), submitted with procurement.pr.submit,
 * approved/rejected only by the manager (procurement.pr.approve), and the
 * procurement/purchasing role cannot view PRs at all. These helpers encode
 * the status side of that model; permission checks stay in the API route.
 */

export const PR_STATUSES = [
  "draft",
  "submitted",
  "approved",
  "rejected",
  "partially_converted",
  "converted_to_po",
  "void",
] as const;

export type PrStatus = (typeof PR_STATUSES)[number];

/** Priorities offered on the form (prototype: Low / Normal / High). "Urgent"
 * is the pre-2026-12-12 vocabulary and stays valid for existing rows. */
export const PR_PRIORITIES = ["Low", "Normal", "High", "Urgent"] as const;

export function isValidPrPriority(priority: string | null | undefined): boolean {
  return (PR_PRIORITIES as readonly string[]).includes(String(priority || ""));
}

/**
 * Manual status transitions. Conversion to PO (approved ->
 * partially_converted / converted_to_po) happens only through the PO
 * conversion flow, never through a bare status change.
 */
export const PR_TRANSITIONS: Record<string, readonly string[]> = {
  draft: ["submitted", "void"],
  submitted: ["approved", "rejected", "void"],
  rejected: ["submitted", "void"],
  approved: [],
  partially_converted: [],
  converted_to_po: [],
  void: [],
};

export function canTransitionPr(from: string | null | undefined, to: string): boolean {
  return (PR_TRANSITIONS[String(from || "")] || []).includes(to);
}

export function prTransitionError(from: string | null | undefined, to: string): string {
  return `Purchase requisition in '${from || "unknown"}' status cannot move to '${to}'.`;
}

/** Edit is allowed while the requisition is still the requester's to change. */
export function canEditPr(status: string | null | undefined): boolean {
  return status === "draft" || status === "rejected";
}

/** Void is a withdrawal before approval/conversion — never after. */
export function canVoidPr(status: string | null | undefined): boolean {
  return canTransitionPr(status, "void");
}

/** Any requisition except a void one can be duplicated into a fresh draft. */
export function canDuplicatePr(status: string | null | undefined): boolean {
  return Boolean(status) && status !== "void";
}

/** Permissions that entitle an actor to see requisitions at all. */
export const PR_VIEW_PERMISSIONS = [
  "procurement.view_pr",
  "procurement.pr.create",
  "procurement.pr.submit",
  "procurement.pr.approve",
] as const;

export function canViewPrs(hasPermission: (key: string) => boolean): boolean {
  return PR_VIEW_PERMISSIONS.some((key) => hasPermission(key));
}

/**
 * Next PR number preview for the create form (PR-YYYY-0001 series, PKT year).
 * Advisory only — the server allocates the real number on save, so two
 * storekeepers creating at once can both preview the same number.
 */
export function nextPrNumberPreview(existingNumbers: string[], pktYear: number): string {
  const prefix = `PR-${pktYear}-`;
  let seq = 1;
  for (const n of existingNumbers) {
    if (!n || !n.startsWith(prefix)) continue;
    const num = parseInt(n.slice(prefix.length), 10);
    if (!Number.isNaN(num) && num >= seq) seq = num + 1;
  }
  return `${prefix}${String(seq).padStart(4, "0")}`;
}

// ---------------------------------------------------------------------------
// Attachments: stored as a JSON array in PurchaseRequisition.attachments
// (existing String column — no migration). Files ride as data URLs, the same
// pattern as expense receipts, with a hard size cap per file and in total so
// the row (and every list payload carrying it) stays bounded.
// ---------------------------------------------------------------------------

export interface PrAttachment {
  name: string;
  type: string;
  size: number;
  dataUrl: string;
  uploadedBy?: string;
  uploadedAt?: string;
}

export const PR_ATTACHMENT_MAX_FILES = 10;
/** ~1.5 MB binary per file once base64-encoded. */
export const PR_ATTACHMENT_MAX_DATA_URL_LENGTH = 2_000_000;
/** Whole JSON payload cap for one requisition. */
export const PR_ATTACHMENTS_MAX_TOTAL_LENGTH = 6_000_000;

export const PR_ATTACHMENT_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
] as const;

const DATA_URL_PATTERN =
  /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/]+={0,2})$/;

export function parsePrAttachments(raw: string | null | undefined): PrAttachment[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (a) => a && typeof a.name === "string" && typeof a.dataUrl === "string"
    );
  } catch {
    // Legacy free-text notes/URLs in the column — not attachments we can list.
    return [];
  }
}

/** Returns an error message, or null when the attachment set is acceptable. */
export function validatePrAttachments(attachments: PrAttachment[]): string | null {
  if (attachments.length > PR_ATTACHMENT_MAX_FILES) {
    return `At most ${PR_ATTACHMENT_MAX_FILES} attachments per requisition.`;
  }
  let total = 0;
  for (const a of attachments) {
    if (!a.name || !a.name.trim()) return "Every attachment needs a file name.";
    if (!(PR_ATTACHMENT_TYPES as readonly string[]).includes(a.type)) {
      return `Attachment '${a.name}' must be a JPG, PNG, WebP, or PDF file.`;
    }
    const dataUrlMatch = DATA_URL_PATTERN.exec(a.dataUrl || "");
    if (!dataUrlMatch) {
      return `Attachment '${a.name}' is not a valid uploaded file.`;
    }
    // Declared type must match the actual payload MIME (a PNG label on a PDF
    // payload would mislead reviewers and downstream viewers).
    if (dataUrlMatch[1] !== a.type) {
      return `Attachment '${a.name}' type does not match its file content.`;
    }
    if (a.dataUrl.length > PR_ATTACHMENT_MAX_DATA_URL_LENGTH) {
      return `Attachment '${a.name}' is too large (max about 1.5 MB per file).`;
    }
    total += a.dataUrl.length;
  }
  if (total > PR_ATTACHMENTS_MAX_TOTAL_LENGTH) {
    return "Attachments are too large in total (max about 4.5 MB per requisition).";
  }
  return null;
}

export function serializePrAttachments(attachments: PrAttachment[]): string | null {
  if (!attachments.length) return null;
  return JSON.stringify(attachments);
}
