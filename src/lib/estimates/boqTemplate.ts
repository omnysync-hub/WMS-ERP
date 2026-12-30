/**
 * BOQ / Estimate / Quotation template + GST helpers (2026-12-27).
 *
 * No schema change: per-document GST mode, tax label, terms, column
 * toggles and per-line extras (item no, material/labour split, model,
 * TR/capacity, line tax %, line notes) ride in the existing
 * [WMS-DOC-META v1] notes footer as one `BOQ Meta:` line — the same
 * pattern already used for salesman/reference and discount/tax amounts.
 * Template defaults live in AppSetting `estimates_boq_template`.
 * This module is pure (no prisma / exceljs) so the client form, the
 * server service and the Excel builder all share one definition.
 */

export type GstMode = "none" | "exclusive" | "inclusive";

export interface BoqLineExtra {
  itemNo?: string;
  materialRate?: number | null;
  labourRate?: number | null;
  model?: string;
  capacity?: string;
  /** Blank / null = no tax on this line. */
  taxPercent?: number | null;
  lineNotes?: string;
}

export interface BoqDocMeta {
  gstMode: GstMode;
  taxLabel: string;
  terms: string;
  showMaterialLabour: boolean;
  showModelTr: boolean;
  preparedBy: string;
  checkedBy: string;
  verifiedBy: string;
  lines: BoqLineExtra[];
}

export interface BoqTemplateSettings {
  terms: string;
  taxLabel: string;
  defaultGstMode: GstMode;
  defaultTaxRate: number;
  showMaterialLabour: boolean;
  showModelTr: boolean;
}

export const DEFAULT_BOQ_TERMS = [
  "Payment: as agreed in writing before work starts; balance on completion unless stated otherwise.",
  "Delivery / completion: as per mutually agreed schedule, subject to site readiness.",
  "Tax: GST applies only where shown on this document; if no GST line is shown, no GST is charged.",
  "Validity: rates are valid until the expiry date shown on this document.",
].join("\n");

export const DEFAULT_BOQ_TEMPLATE: BoqTemplateSettings = {
  terms: DEFAULT_BOQ_TERMS,
  taxLabel: "GST",
  defaultGstMode: "none",
  defaultTaxRate: 18,
  showMaterialLabour: true,
  showModelTr: true,
};

export const EMPTY_BOQ_META: BoqDocMeta = {
  gstMode: "none",
  taxLabel: "GST",
  terms: "",
  showMaterialLabour: true,
  showModelTr: true,
  preparedBy: "",
  checkedBy: "",
  verifiedBy: "",
  lines: [],
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const text = (v: unknown, max = 4000): string =>
  v === undefined || v === null ? "" : String(v).trim().slice(0, max);
const boolOr = (v: unknown, fallback: boolean): boolean =>
  v === undefined || v === null || v === "" ? fallback : v === true || v === "true" || v === 1 || v === "1";

export function normalizeGstMode(v: unknown, fallback: GstMode = "none"): GstMode {
  const s = String(v ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (["none", "no", "no_gst", "no_tax", "off", "blank", ""].includes(s))
    return s === "" ? fallback : "none";
  if (["exclusive", "exclude", "excluded", "add", "added", "plus", "plus_gst", "gst_exclusive"].includes(s))
    return "exclusive";
  if (["inclusive", "include", "included", "extract", "gst_inclusive", "incl"].includes(s))
    return "inclusive";
  return fallback;
}

function cleanExtra(raw: any): BoqLineExtra {
  const out: BoqLineExtra = {};
  const itemNo = text(raw?.itemNo ?? raw?.item_no, 40);
  if (itemNo) out.itemNo = itemNo;
  for (const key of ["materialRate", "labourRate"] as const) {
    const v = raw?.[key];
    if (v !== undefined && v !== null && v !== "") {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) out[key] = round2(n);
    }
  }
  const model = text(raw?.model, 160);
  if (model) out.model = model;
  const capacity = text(raw?.capacity ?? raw?.tr ?? raw?.trCapacity, 80);
  if (capacity) out.capacity = capacity;
  const tax = raw?.taxPercent ?? raw?.tax_percent;
  if (tax !== undefined && tax !== null && tax !== "") {
    const n = Number(tax);
    if (Number.isFinite(n) && n >= 0 && n <= 100) out.taxPercent = round2(n);
  }
  const lineNotes = text(raw?.lineNotes ?? raw?.notes, 500);
  if (lineNotes) out.lineNotes = lineNotes;
  return out;
}

export function hasLineExtra(extra: BoqLineExtra | undefined | null): boolean {
  return !!extra && Object.keys(cleanExtra(extra)).length > 0;
}

export function normalizeBoqDocMeta(raw: any, fallback?: Partial<BoqDocMeta>): BoqDocMeta {
  const base: BoqDocMeta = { ...EMPTY_BOQ_META, ...(fallback || {}), lines: fallback?.lines || [] };
  if (!raw || typeof raw !== "object") return base;
  return {
    gstMode: normalizeGstMode(raw.gstMode ?? raw.taxMode, base.gstMode),
    taxLabel: text(raw.taxLabel, 40) || base.taxLabel || "GST",
    terms: raw.terms !== undefined ? text(raw.terms) : base.terms,
    showMaterialLabour: boolOr(raw.showMaterialLabour, base.showMaterialLabour),
    showModelTr: boolOr(raw.showModelTr, base.showModelTr),
    preparedBy: raw.preparedBy !== undefined ? text(raw.preparedBy, 120) : base.preparedBy,
    checkedBy: raw.checkedBy !== undefined ? text(raw.checkedBy, 120) : base.checkedBy,
    verifiedBy: raw.verifiedBy !== undefined ? text(raw.verifiedBy, 120) : base.verifiedBy,
    lines: Array.isArray(raw.lines) ? raw.lines.map(cleanExtra) : base.lines,
  };
}

export function normalizeBoqTemplateSettings(raw: any): BoqTemplateSettings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_BOQ_TEMPLATE };
  const rate = Number(raw.defaultTaxRate ?? raw.taxRate);
  return {
    terms: raw.terms !== undefined ? text(raw.terms) : DEFAULT_BOQ_TEMPLATE.terms,
    taxLabel: text(raw.taxLabel, 40) || DEFAULT_BOQ_TEMPLATE.taxLabel,
    defaultGstMode: normalizeGstMode(raw.defaultGstMode ?? raw.gstMode, DEFAULT_BOQ_TEMPLATE.defaultGstMode),
    defaultTaxRate: Number.isFinite(rate) && rate >= 0 && rate <= 100 ? round2(rate) : 18,
    showMaterialLabour: boolOr(raw.showMaterialLabour, true),
    showModelTr: boolOr(raw.showModelTr, true),
  };
}

const BOQ_META_RE = /^BOQ Meta:.*$/gm;

export function parseBoqMeta(notes: unknown): BoqDocMeta {
  const raw = typeof notes === "string" ? notes : "";
  const m = raw.match(/^BOQ Meta:\s*(\S+)\s*$/m);
  if (!m) return { ...EMPTY_BOQ_META, lines: [] };
  try {
    return normalizeBoqDocMeta(JSON.parse(decodeURIComponent(m[1])));
  } catch {
    return { ...EMPTY_BOQ_META, lines: [] };
  }
}

export function stripBoqMeta(notes: string | null): string | null {
  const base = (notes || "").replace(BOQ_META_RE, "").replace(/\n{3,}/g, "\n\n").trim();
  return base || null;
}

function metaIsDefault(meta: BoqDocMeta): boolean {
  return (
    meta.gstMode === "none" &&
    !meta.terms &&
    !meta.preparedBy && !meta.checkedBy && !meta.verifiedBy &&
    meta.showMaterialLabour && meta.showModelTr &&
    (meta.taxLabel === "GST" || !meta.taxLabel) &&
    !meta.lines.some(hasLineExtra)
  );
}

/** Insert/replace the BOQ Meta line inside the doc-meta footer. */
export function writeBoqMeta(notes: string | null, metaRaw: BoqDocMeta): string | null {
  const meta = normalizeBoqDocMeta(metaRaw);
  const base = stripBoqMeta(notes);
  if (metaIsDefault(meta)) return base;
  const line = `BOQ Meta: ${encodeURIComponent(JSON.stringify(meta))}`;
  if (base && base.includes("[WMS-DOC-META v1]") && base.includes("[/WMS-DOC-META]")) {
    return base.replace("[/WMS-DOC-META]", `${line}\n[/WMS-DOC-META]`);
  }
  const block = `[WMS-DOC-META v1]\n${line}\n[/WMS-DOC-META]`;
  return base ? `${base}\n\n${block}` : block;
}

export interface GstTotals {
  /** Sum of line amounts exactly as entered. */
  grossSubtotal: number;
  /** Subtotal excluding GST (equals gross unless inclusive). */
  subtotalExclTax: number;
  /** Discount in excl-GST terms for inclusive docs, so
   *  subtotalExclTax - discountAmount + taxAmount = total always. */
  discountAmount: number;
  discountPercent: number;
  taxRate: number;
  taxAmount: number;
  taxApplied: boolean;
  gstMode: GstMode;
  total: number;
}

/**
 * One GST calculation for form, server and Excel:
 * - none:      total = gross - discount, no tax line.
 * - exclusive: GST added on the discounted subtotal.
 * - inclusive: entered rates already include GST; it is extracted.
 */
export function computeGstTotals(
  grossRaw: number,
  discountPercentRaw: number,
  gstModeRaw: unknown,
  taxRateRaw: number
): GstTotals {
  const grossSubtotal = round2(Math.max(0, Number(grossRaw) || 0));
  const discountPercent = Math.min(100, Math.max(0, Number(discountPercentRaw) || 0));
  const gstMode = normalizeGstMode(gstModeRaw, "none");
  const taxRate = gstMode === "none" ? 0 : Math.min(100, Math.max(0, Number(taxRateRaw) || 0));
  const discountGross = round2((grossSubtotal * discountPercent) / 100);
  if (gstMode === "inclusive" && taxRate > 0) {
    const factor = 1 + taxRate / 100;
    const subtotalExclTax = round2(grossSubtotal / factor);
    const discountAmount = round2(discountGross / factor);
    const taxable = round2(subtotalExclTax - discountAmount);
    const taxAmount = round2((taxable * taxRate) / 100);
    return {
      grossSubtotal, subtotalExclTax, discountAmount, discountPercent,
      taxRate, taxAmount, taxApplied: taxAmount > 0, gstMode,
      total: round2(taxable + taxAmount),
    };
  }
  const taxable = round2(grossSubtotal - discountGross);
  const taxAmount = gstMode === "exclusive" ? round2((taxable * taxRate) / 100) : 0;
  return {
    grossSubtotal, subtotalExclTax: grossSubtotal, discountAmount: discountGross,
    discountPercent, taxRate, taxAmount, taxApplied: taxAmount > 0, gstMode,
    total: round2(taxable + taxAmount),
  };
}
