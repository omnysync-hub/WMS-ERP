// LightCloud estimate-form parity helpers (checklist #35-#39, #41).
//
// There is no salesman / reference / place-of-supply / project / attachment
// column on Estimate, and this build owns UI only (no schema, no sales
// service). The parity fields therefore persist in a structured, human-
// readable footer inside the existing `notes` column and are parsed back
// out for the list columns and detail drawer. Nothing is faked: the values
// survive reload, conversions copy notes forward, and the raw footer is
// visible to anyone reading the record outside this UI. When the schema
// batch lands real columns, parseParityNotes is the migration source.

export interface ParityAttachment {
  name: string;
  dataUrl: string;
}

export interface EstimateParityMeta {
  salesman: string;
  referenceNo: string;
  placeOfSupply: string;
  projectId: string;
  projectName: string;
  currency: string;
  attachments: ParityAttachment[];
}

export const EMPTY_PARITY_META: EstimateParityMeta = {
  salesman: "",
  referenceNo: "",
  placeOfSupply: "",
  projectId: "",
  projectName: "",
  currency: "PKR",
  attachments: [],
};

export const PLACES_OF_SUPPLY = [
  "Punjab",
  "Sindh",
  "Khyber Pakhtunkhwa",
  "Balochistan",
  "Islamabad Capital Territory",
  "Gilgit-Baltistan",
  "Azad Jammu & Kashmir",
];

/** Attachments ride in notes, which the list API returns in full — keep the
 *  total small. Real file storage is the schema-batch follow-up. */
export const MAX_ATTACHMENTS = 3;
export const MAX_ATTACHMENT_TOTAL_CHARS = 340_000; // ~250 KB of file data

const META_START = "[WMS-DOC-META v1]";
const META_END = "[/WMS-DOC-META]";

const cleanLine = (v: string) => v.replace(/[\r\n|]+/g, " ").trim();

export function isSafeAttachmentDataUrl(dataUrl: string): boolean {
  return /^data:(image\/(jpeg|png|webp|heic|heif)|application\/pdf);base64,[A-Za-z0-9+/=]+$/.test(
    dataUrl
  );
}

export function encodeParityNotes(
  userNotes: string,
  meta: EstimateParityMeta
): string | null {
  const lines: string[] = [];
  if (meta.salesman.trim()) lines.push(`Salesman: ${cleanLine(meta.salesman)}`);
  if (meta.referenceNo.trim())
    lines.push(`Reference No: ${cleanLine(meta.referenceNo)}`);
  if (meta.placeOfSupply.trim())
    lines.push(`Place of Supply: ${cleanLine(meta.placeOfSupply)}`);
  if (meta.projectId.trim())
    lines.push(
      `Project: ${cleanLine(meta.projectName || meta.projectId)} | ${cleanLine(meta.projectId)}`
    );
  if (meta.currency.trim()) lines.push(`Currency: ${cleanLine(meta.currency)}`);
  for (const att of meta.attachments) {
    if (isSafeAttachmentDataUrl(att.dataUrl))
      lines.push(`Attachment: ${cleanLine(att.name) || "attachment"} | ${att.dataUrl}`);
  }
  const base = userNotes.trim();
  if (lines.length === 0) return base || null;
  const block = `${META_START}\n${lines.join("\n")}\n${META_END}`;
  return base ? `${base}\n\n${block}` : block;
}

export function parseParityNotes(notes: unknown): {
  userNotes: string;
  meta: EstimateParityMeta;
} {
  const meta: EstimateParityMeta = { ...EMPTY_PARITY_META, attachments: [] };
  const raw = typeof notes === "string" ? notes : "";
  const start = raw.indexOf(META_START);
  if (start === -1) return { userNotes: raw.trim(), meta };
  const end = raw.indexOf(META_END, start);
  const block = end === -1 ? raw.slice(start) : raw.slice(start, end);
  const userNotes = (
    raw.slice(0, start) + (end === -1 ? "" : raw.slice(end + META_END.length))
  ).trim();
  for (const line of block.split("\n")) {
    const m = line.match(/^([^:]+):\s*(.*)$/);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    const value = m[2].trim();
    if (key === "salesman") meta.salesman = value;
    else if (key === "reference no") meta.referenceNo = value;
    else if (key === "place of supply") meta.placeOfSupply = value;
    else if (key === "currency") meta.currency = value || "PKR";
    else if (key === "project") {
      const [name, id] = value.split("|").map((s) => s.trim());
      meta.projectName = name || "";
      meta.projectId = id || "";
    } else if (key === "attachment") {
      const sep = value.indexOf("|");
      if (sep > 0) {
        const name = value.slice(0, sep).trim();
        const dataUrl = value.slice(sep + 1).trim();
        if (isSafeAttachmentDataUrl(dataUrl))
          meta.attachments.push({ name: name || "attachment", dataUrl });
      }
    }
  }
  return { userNotes, meta };
}

/** Today in Pakistan as yyyy-mm-dd (house rule: PKT everywhere). */
export function pktToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** Default expiry: today (PKT) + days, as yyyy-mm-dd for DateField. */
export function defaultExpiryDate(days = 30): string {
  const [y, m, d] = pktToday().split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

type Row = Record<string, any>;
const num = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Outstanding balance for a customer from the invoices already loaded in
 *  the workspace (open = not cancelled, balance above zero). */
export function customerOutstanding(invoices: Row[], customerId: string): number {
  if (!customerId) return 0;
  return invoices
    .filter(
      (inv) =>
        inv.customerId === customerId &&
        String(inv.status || "").toLowerCase() !== "cancelled"
    )
    .reduce((sum, inv) => {
      const balance =
        inv.balanceDue !== null && inv.balanceDue !== undefined
          ? num(inv.balanceDue)
          : num(inv.amount) - num(inv.amountPaid);
      return sum + Math.max(0, balance);
    }, 0);
}

export interface CreditAssessment {
  creditApproved: boolean;
  creditLimit: number;
  creditTermsDays: number;
  outstanding: number;
  /** limit - outstanding; null when no credit limit is set */
  available: number | null;
  /** this document would push outstanding past the limit */
  overLimit: boolean;
}

export function assessCredit(
  customer: Row | null | undefined,
  outstanding: number,
  documentTotal: number
): CreditAssessment {
  const creditLimit = num(customer?.creditLimit);
  const creditApproved = customer?.creditApproved === true;
  const available = creditLimit > 0 ? creditLimit - outstanding : null;
  return {
    creditApproved,
    creditLimit,
    creditTermsDays: num(customer?.creditTermsDays),
    outstanding,
    available,
    overLimit:
      creditLimit > 0 && outstanding + documentTotal > creditLimit,
  };
}
