/**
 * Shared validation / totals for estimate, challan and direct-invoice
 * line items. Totals are ALWAYS recomputed here on the server; any
 * amount/total the client sends for a line or document is ignored.
 */

export class EstimatesError extends Error {
  status: number;
  code?: string;
  extra?: Record<string, unknown>;
  constructor(status: number, message: string, code?: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/**
 * Recognise an EstimatesError even after it crossed a Prisma
 * transaction / door-lock boundary, where `instanceof` can fail
 * (duplicate module instance) or the error arrives wrapped in `cause`
 * — the QA04/QA05 "HTTP 500 {}" defect. Duck-typing on the numeric
 * 4xx status + message is deliberate and narrow.
 */
export function estimatesErrorOf(e: any): EstimatesError | null {
  let cur: any = e;
  for (let depth = 0; cur && depth < 5; depth++) {
    if (cur instanceof EstimatesError) return cur;
    const status = Number(cur.status);
    if (
      Number.isInteger(status) && status >= 400 && status < 500 &&
      typeof cur.message === "string" && cur.message.trim()
    ) {
      return new EstimatesError(status, cur.message, cur.code, cur.extra);
    }
    cur = cur.cause;
  }
  return null;
}

export const round2 = (n: number) => Math.round(n * 100) / 100;

export const str = (v: unknown): string =>
  v === undefined || v === null ? "" : String(v).trim();

export const numOrNaN = (v: unknown): number =>
  typeof v === "number" ? v
  : typeof v === "string" && v.trim() !== "" ? Number(v)
  : NaN;

export interface NormalizedItem {
  /** BOQ line extras (2026-12-27): persisted in notes BOQ Meta, not columns. */
  itemNo?: string;
  materialRate?: number | null;
  labourRate?: number | null;
  model?: string;
  capacity?: string;
  taxPercent?: number | null;
  lineNotes?: string;
  /** Optional warehouse product link; invoice deducts these lines once. */
  productId: string | null;
  /** Immediate source line id when this line is a partial selection. */
  sourceItemId: string | null;
  description: string;
  unit: string;
  quantity: number;
  unitRate: number;
  costRate: number;
  amount: number;
  costAmount: number;
  category: string | null;
  section: string | null;
  sortOrder: number;
}

const MAX_ITEMS = 500;
/** Sane ceilings, same scale as project BOQ (projectMoney): a qty of
 *  1e9 / rate of 1e15 used to save and render a quadrillion-rupee KPI
 *  (pass5-01 D3). Line/doc caps sit above any single real BOQ while
 *  still refusing fat-finger / hostile magnitudes. */
export const MAX_ESTIMATE_QTY = 10_000_000;
export const MAX_ESTIMATE_RATE = 100_000_000;
export const MAX_ESTIMATE_LINE_AMOUNT = 1_000_000_000;
export const MAX_ESTIMATE_DOC_TOTAL = 1_000_000_000;

/**
 * Validate + normalize a client items array. Accepts quantity or qty,
 * unitRate or rate. Throws EstimatesError(400) on the first bad line.
 */
export function normalizeItems(raw: unknown, opts: { required?: boolean; draft?: boolean } = {}): NormalizedItem[] {
  if (raw === undefined || raw === null) {
    if (opts.required) throw new EstimatesError(400, "At least one item is required.");
    return [];
  }
  if (!Array.isArray(raw)) throw new EstimatesError(400, "items must be an array.");
  if (opts.required && raw.length === 0)
    throw new EstimatesError(400, "At least one item is required.");
  if (raw.length > MAX_ITEMS)
    throw new EstimatesError(400, `Too many items (max ${MAX_ITEMS}).`);

  return raw.map((it: any, i: number) => {
    const description = str(it?.description ?? it?.name ?? it?.title);
    // A half-done draft keeps unnamed / unmeasured lines; assertComplete()
    // in the service stops it being sent or approved like that.
    if (!description && !opts.draft)
      throw new EstimatesError(400, `Item ${i + 1}: description is required.`);
    // Explicit null/"" quantity is a 400, never a silent default of 1
    // (pass3-05 D7: quantity:null invoiced 1 unit). Absent still defaults.
    const quantity =
      it && ("quantity" in it || "qty" in it)
        ? numOrNaN(it?.quantity ?? it?.qty)
        : 1;
    if (!Number.isFinite(quantity) || quantity < 0 || (quantity === 0 && !opts.draft))
      throw new EstimatesError(400, `Item ${i + 1} (${description}): quantity must be greater than zero.`);
    if (quantity > MAX_ESTIMATE_QTY)
      throw new EstimatesError(400, `Item ${i + 1} (${description}): quantity ${quantity.toLocaleString()} exceeds the maximum of ${MAX_ESTIMATE_QTY.toLocaleString()}. Split the line or check for a typing error.`);
    const unitRate =
      it && ("unitRate" in it || "rate" in it)
        ? numOrNaN(it?.unitRate ?? it?.rate)
        : 0;
    if (!Number.isFinite(unitRate) || unitRate < 0)
      throw new EstimatesError(400, `Item ${i + 1} (${description}): unitRate cannot be negative.`);
    if (unitRate > MAX_ESTIMATE_RATE)
      throw new EstimatesError(400, `Item ${i + 1} (${description}): unitRate PKR ${unitRate.toLocaleString()} exceeds the maximum rate of PKR ${MAX_ESTIMATE_RATE.toLocaleString()}. Check for a typing error.`);
    const costRate = numOrNaN(it?.costRate ?? 0);
    if (!Number.isFinite(costRate) || costRate < 0)
      throw new EstimatesError(400, `Item ${i + 1} (${description}): costRate cannot be negative.`);
    if (costRate > MAX_ESTIMATE_RATE)
      throw new EstimatesError(400, `Item ${i + 1} (${description}): costRate exceeds the maximum rate of PKR ${MAX_ESTIMATE_RATE.toLocaleString()}.`);
    // BOQ extras: material/labour split, model, TR/capacity, line tax.
    // Blank tax % means no tax on the line; blank sale rate falls back
    // to material + labour so a split-only BOQ still prices correctly.
    const extraRate = (v: unknown, label: string): number | null => {
      if (v === undefined || v === null || v === "") return null;
      const n = numOrNaN(v);
      if (!Number.isFinite(n) || n < 0)
        throw new EstimatesError(400, `Item ${i + 1} (${description}): ${label} cannot be negative.`);
      if (n > MAX_ESTIMATE_RATE)
        throw new EstimatesError(400, `Item ${i + 1} (${description}): ${label} exceeds the maximum rate of PKR ${MAX_ESTIMATE_RATE.toLocaleString()}.`);
      return round2(n);
    };
    const materialRate = extraRate(it?.materialRate, "materialRate");
    const labourRate = extraRate(it?.labourRate ?? it?.laborRate, "labourRate");
    const taxPercent = extraRate(it?.taxPercent, "taxPercent");
    if (taxPercent !== null && taxPercent > 100)
      throw new EstimatesError(400, `Item ${i + 1} (${description}): taxPercent must be between 0 and 100 (blank = no tax).`);
    const saleRate = unitRate > 0 ? unitRate : round2((materialRate || 0) + (labourRate || 0));
    if (saleRate > MAX_ESTIMATE_RATE)
      throw new EstimatesError(400, `Item ${i + 1} (${description}): rate PKR ${saleRate.toLocaleString()} exceeds the maximum rate of PKR ${MAX_ESTIMATE_RATE.toLocaleString()}.`);
    if (quantity * saleRate > MAX_ESTIMATE_LINE_AMOUNT)
      throw new EstimatesError(400, `Item ${i + 1} (${description}): line amount PKR ${round2(quantity * saleRate).toLocaleString()} exceeds the maximum line amount of PKR ${MAX_ESTIMATE_LINE_AMOUNT.toLocaleString()}. Split the document or check quantity/rate.`);
    return {
      itemNo: str(it?.itemNo) || undefined,
      materialRate,
      labourRate,
      model: str(it?.model) || undefined,
      capacity: str(it?.capacity ?? it?.tr ?? it?.trCapacity) || undefined,
      taxPercent,
      lineNotes: str(it?.lineNotes) || undefined,
      productId: str(it?.productId) || null,
      sourceItemId: str(it?.sourceItemId ?? it?.sourceId) || null,
      description,
      unit: str(it?.unit) || "job",
      quantity,
      unitRate: round2(saleRate),
      costRate: round2(costRate),
      amount: round2(quantity * saleRate),
      costAmount: round2(quantity * costRate),
      category: str(it?.category) || null,
      section: str(it?.section) || null,
      sortOrder: i,
    };
  });
}

export function totalsOf(items: NormalizedItem[]) {
  return {
    subtotal: round2(items.reduce((s, i) => s + i.amount, 0)),
    costTotal: round2(items.reduce((s, i) => s + i.costAmount, 0)),
  };
}

export interface DiscountTax {
  /** Excl-GST subtotal (equals entered gross unless GST inclusive). */
  subtotal: number;
  gstMode: "none" | "exclusive" | "inclusive";
  discountAmount: number;
  discountPercent: number;
  taxRate: number;
  taxAmount: number;
  taxApplied: boolean;
  total: number;
}

const present = (v: unknown) => v !== undefined && v !== null && v !== "";

/**
 * Discount + tax for a sales document (2026-12-25 fix B). Accepts
 * discountAmount xor discountPercent and taxRate/taxPercent xor
 * taxAmount; tax is charged on the discounted subtotal. Conflicting or
 * out-of-range money fields are a 400 — never silently ignored (QA05 D4).
 */
export function discountTaxOf(body: any, subtotalRaw: number): DiscountTax {
  const subtotal = round2(subtotalRaw);
  if (!Number.isFinite(subtotal) || subtotal < 0 || subtotal > MAX_ESTIMATE_DOC_TOTAL)
    throw new EstimatesError(400, `Document subtotal PKR ${subtotal.toLocaleString()} exceeds the maximum of PKR ${MAX_ESTIMATE_DOC_TOTAL.toLocaleString()}. Split the document or check quantity/rate for a typing error.`);
  let discountAmount = 0;
  let discountPercent = 0;
  if (present(body?.discountPercent)) {
    discountPercent = numOrNaN(body.discountPercent);
    if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100)
      throw new EstimatesError(400, "discountPercent must be between 0 and 100.");
    discountAmount = round2((subtotal * discountPercent) / 100);
  }
  if (present(body?.discountAmount) || present(body?.discount)) {
    const amt = numOrNaN(body.discountAmount ?? body.discount);
    if (!Number.isFinite(amt) || amt < 0)
      throw new EstimatesError(400, "discountAmount cannot be negative.");
    if (present(body?.discountPercent) && Math.abs(round2(amt) - discountAmount) > 0.01)
      throw new EstimatesError(400, "discountAmount and discountPercent disagree; send only one.");
    discountAmount = round2(amt);
    discountPercent = subtotal > 0 ? round2((discountAmount / subtotal) * 100) : 0;
  }
  if (discountAmount > subtotal + 0.01)
    throw new EstimatesError(400, `Discount PKR ${discountAmount.toLocaleString()} exceeds the subtotal PKR ${subtotal.toLocaleString()}.`);
  const taxable = round2(subtotal - discountAmount);
  // GST mode (2026-12-27): none = no GST line at all; exclusive = add
  // GST on the discounted subtotal (legacy taxRate behaviour);
  // inclusive = entered rates already include GST, extract it.
  const rawMode = String(body?.gstMode ?? body?.taxMode ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  // Unknown mode is a 400, never a silent exclusive/none fallback
  // (pass5-01 D5: gstMode "banana" quietly taxed the document).
  const KNOWN_GST_MODES = ["", "none", "no", "no_gst", "no_tax", "off", "inclusive", "include", "included", "extract", "gst_inclusive", "exclusive", "exclude", "excluded", "add", "plus", "gst_exclusive"];
  if (!KNOWN_GST_MODES.includes(rawMode))
    throw new EstimatesError(400, `gstMode "${String(body?.gstMode ?? body?.taxMode)}" is not valid. Use "none", "exclusive" or "inclusive".`);
  const gstMode: DiscountTax["gstMode"] =
    ["none", "no", "no_gst", "no_tax", "off"].includes(rawMode) ? "none"
    : ["inclusive", "include", "included", "extract", "gst_inclusive"].includes(rawMode) ? "inclusive"
    : ["exclusive", "exclude", "excluded", "add", "plus", "gst_exclusive"].includes(rawMode) ? "exclusive"
    : (present(body?.taxRate) || present(body?.taxPercent) || present(body?.taxAmount)) ? "exclusive"
    : "none";
  let taxRate = 0;
  let taxAmount = 0;
  if (gstMode !== "none" && !present(body?.taxRate) && !present(body?.taxPercent) && !present(body?.taxAmount)) {
    taxRate = 18; // editable default when a GST mode is chosen without a rate
    taxAmount = gstMode === "inclusive"
      ? round2(taxable - taxable / (1 + taxRate / 100))
      : round2((taxable * taxRate) / 100);
  }
  if (present(body?.taxRate) || present(body?.taxPercent)) {
    // taxRate and taxPercent are aliases for the same percent: sending
    // both with different values is a conflict (400), never a silent
    // pick-one (pass2-04 P3-2). Agreeing values are accepted, matching
    // the discountAmount/discountPercent and taxAmount pairs.
    const rateA = present(body?.taxRate) ? numOrNaN(body.taxRate) : null;
    const rateB = present(body?.taxPercent) ? numOrNaN(body.taxPercent) : null;
    if (
      (rateA !== null && (!Number.isFinite(rateA) || rateA < 0 || rateA > 100)) ||
      (rateB !== null && (!Number.isFinite(rateB) || rateB < 0 || rateB > 100))
    )
      throw new EstimatesError(400, "taxRate must be between 0 and 100.");
    if (rateA !== null && rateB !== null && Math.abs(rateA - rateB) > 0.01)
      throw new EstimatesError(400, "taxRate and taxPercent disagree; send only one.");
    taxRate = gstMode === "none" ? 0 : rateA ?? rateB ?? 0;
    taxAmount = gstMode === "inclusive" && taxRate > 0
      ? round2(taxable - taxable / (1 + taxRate / 100))
      : round2((taxable * taxRate) / 100);
  }
  if (present(body?.taxAmount)) {
    const amt = numOrNaN(body.taxAmount);
    if (!Number.isFinite(amt) || amt < 0)
      throw new EstimatesError(400, "taxAmount cannot be negative.");
    if ((present(body?.taxRate) || present(body?.taxPercent)) && Math.abs(round2(amt) - taxAmount) > 0.01)
      throw new EstimatesError(400, "taxAmount and taxRate disagree; send only one.");
    taxAmount = gstMode === "none" ? 0 : round2(amt);
    const exclBase = taxable - taxAmount;
    taxRate = gstMode === "none" ? 0
      : gstMode === "inclusive"
        ? exclBase > 0 ? round2((taxAmount / exclBase) * 100) : 0
        : taxable > 0 ? round2((taxAmount / taxable) * 100) : 0;
  }
  if (gstMode === "inclusive" && taxRate > 0) {
    // Re-express in excl-GST terms so every downstream slice keeps
    // subtotal - discount + tax = total (invoice/challan/SO doors).
    const factor = 1 + taxRate / 100;
    const exclSubtotal = round2(subtotal / factor);
    const exclDiscount = round2(discountAmount / factor);
    const exclTaxable = round2(exclSubtotal - exclDiscount);
    const extracted = round2((exclTaxable * taxRate) / 100);
    return {
      subtotal: exclSubtotal, discountAmount: exclDiscount, discountPercent,
      taxRate, taxAmount: extracted, taxApplied: extracted > 0, gstMode,
      total: round2(exclTaxable + extracted),
    };
  }
  return {
    subtotal, discountAmount, discountPercent, taxRate, taxAmount,
    taxApplied: taxAmount > 0, gstMode,
    total: round2(taxable + (gstMode === "none" ? 0 : taxAmount)),
  };
}

/** True when the caller sent any discount/tax field at all. */
export function hasDiscountTaxFields(body: any): boolean {
  return ["discountAmount","discount","discountPercent","taxRate","taxPercent","taxAmount","gstMode","taxMode"]
    .some((k) => present(body?.[k]));
}

/**
 * The discount/tax slice belonging to a partial (gross) part of a
 * document, proportional to gross lines, so partial invoices sum back
 * to the document total. grossTotal 0 / no discount-tax = identity.
 */
export function proportionalDiscountTax(
  doc: { discountAmount: number; taxAmount: number; taxRate: number; gstMode?: string },
  grossPartRaw: number,
  grossTotalRaw: number
): DiscountTax {
  const grossPart = round2(grossPartRaw);
  const grossTotal = round2(grossTotalRaw);
  const ratio = grossTotal > 0 ? Math.min(1, Math.max(0, grossPart / grossTotal)) : 0;
  const discountAmount = round2((doc.discountAmount || 0) * ratio);
  const taxAmount = round2((doc.taxAmount || 0) * ratio);
  const gstMode: DiscountTax["gstMode"] =
    doc.gstMode === "inclusive" ? "inclusive" : taxAmount > 0 ? "exclusive" : "none";
  // Inclusive: the entered part already contains GST, so the slice
  // subtotal is the excl-GST part; total then equals the entered
  // part minus its discount slice — GST is never added twice.
  const exclPart = gstMode === "inclusive" && (doc.taxRate || 0) > 0
    ? round2(grossPart / (1 + (doc.taxRate || 0) / 100))
    : grossPart;
  return {
    subtotal: exclPart,
    gstMode,
    discountAmount,
    discountPercent: grossPart > 0 ? round2((discountAmount / grossPart) * 100) : 0,
    taxRate: doc.taxRate || 0,
    taxAmount,
    taxApplied: taxAmount > 0,
    total: round2(exclPart - discountAmount + taxAmount),
  };
}

/** Parse an optional date field; invalid dates are a 400, never NaN rows. */
export function parseOptionalDate(v: unknown, field: string): Date | null {
  if (v === undefined || v === null || v === "") return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime()))
    throw new EstimatesError(400, `${field} is not a valid date.`);
  return d;
}

/** Positive money amount from the payload, or a 400 naming the field.
 *  JSON number only (pass4-05 P3): a string "100" or boolean true used
 *  to coerce into a recorded payment of PKR 100 / PKR 1. */
export function requirePositiveAmount(v: unknown, field = "amount"): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || round2(v) <= 0)
    throw new EstimatesError(400, `${field} must be a number greater than zero.`);
  return round2(v);
}
