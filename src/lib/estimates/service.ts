import { prisma } from "@/lib/prisma";
import { actorHasPermission } from "@/lib/auth/erpActor";
import { generateJobNumber, generateProjectCode } from "@/lib/sequenceUtils";
import { DocumentSequenceService } from "@/lib/services/DocumentSequenceService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { SubLedgerService } from "@/lib/services/SubLedgerService";
import { CustomerReceiptService } from "@/lib/services/CustomerReceiptService";
import { InventoryService } from "@/lib/services/InventoryService";
import { ReturnsService } from "@/lib/services/ReturnsService";
import { isServiceProduct } from "@/lib/inventory/physicalStock";
import {
  EstimatesError,
  discountTaxOf,
  hasDiscountTaxFields,
  proportionalDiscountTax,
  normalizeItems,
  totalsOf,
  parseOptionalDate,
  requirePositiveAmount,
  round2,
  str,
  type DiscountTax,
  type NormalizedItem,
} from "./items";
import {
  nextEstimateNumber,
  nextChallanNumber,
  nextReceiptNumber,
  nextSaleOrderNumber,
  nextSalesReturnNumber,
} from "./sequence";
import {
  normalizeBoqDocMeta,
  normalizeBoqTemplateSettings,
  parseBoqMeta,
  writeBoqMeta,
  type BoqDocMeta,
} from "./boqTemplate";

/**
 * Estimates flow backend (2026-12-18).
 *
 * Estimates / BOQs / quotations convert to a Project, a Job, an
 * Invoice or a Delivery Challan; challans convert to invoices;
 * direct, project-completion and job-completion invoices all land in
 * the SAME Invoice table and the SAME invoice series
 * (DocumentSequenceService.nextInvoiceNumber) as job/project billing.
 * Customer receipts (CustomerPayment, REC-YYYY-NNNN) allocate against
 * those invoices and post the same customer_payment GL leg the
 * accounts receipt paths post, so paid-to-date, AR and the customer
 * sub-ledger stay in agreement whichever door the money came through.
 *
 * Money rules:
 * - Totals are always recomputed server-side from items.
 * - Discount/tax (2026-12-25): explicit discountAmount/Percent +
 *   taxRate/Amount on estimate/direct/challan doors; tax on the
 *   discounted subtotal, GL Dr AR / Cr revenue (net) / Cr sales tax
 *   payable. Estimate/SO/DC have no discount/tax columns, so the
 *   amounts ride in the notes doc-meta footer (same pattern as
 *   salesman/reference) and partial invoices take a proportional slice.
 *   job/project tax policy stays with those modules' billing paths.
 * - Every invoice > 0 posts Dr AR / Cr revenue + a customer
 *   sub-ledger debit (when a customer is linked), mirroring
 *   billProjectInvoice in src/app/api/projects/route.ts.
 * - Conversions are guarded by EstimateConversion rows plus unique
 *   Project.estimateId / Job.estimateId, under a per-estimate
 *   advisory lock, so double-clicks/replays cannot duplicate.
 */

export interface EstimatesActor {
  id: string;
  role: string;
  name: string;
  overrides?: Record<string, boolean>;
}

/**
 * Estimates visibility (QA 2026-12-25 P1-2 / deep-audit H-8):
 * - View-all: oversight keys (projects.view_all / estimates.view_all /
 *   estimates.approve / estimates.convert — admin, manager, accountant,
 *   head_accounts, auditor by default).
 * - Creator roles (estimates.create without an oversight key: salesman,
 *   sales_estimator) are own-only server-side on list AND detail; the
 *   Mine/All toggle is no longer just a filter they can widen.
 * - Site roles with estimates.view but no create/oversight key (PM/AM)
 *   keep the sale-side register, with cost/margin stripped below.
 * - Cost fields (costRate/costAmount/costTotal/marginPercent) ship only
 *   to cost-key holders (inventory.view_costs / procurement.costs.view /
 *   projects.pnl_view / estimates.approve). The Estimates UI never
 *   renders cost, so stripping cannot break a screen.
 */
const ESTIMATES_VIEW_ALL_KEYS = ["projects.view_all", "estimates.view_all", "estimates.approve", "estimates.convert"];
const ESTIMATES_COST_KEYS = ["inventory.view_costs", "procurement.costs.view", "projects.pnl_view", "estimates.approve"];
function estimatesViewAll(actor?: EstimatesActor): boolean {
  if (!actor) return false;
  return ESTIMATES_VIEW_ALL_KEYS.some((k) => actorHasPermission(actor as any, k));
}
function estimatesOwnScoped(actor?: EstimatesActor): boolean {
  if (!actor || estimatesViewAll(actor)) return false;
  return actorHasPermission(actor as any, "estimates.create");
}
function estimatesCanSeeCosts(actor?: EstimatesActor): boolean {
  if (!actor) return false;
  return ESTIMATES_COST_KEYS.some((k) => actorHasPermission(actor as any, k));
}
const COST_FIELDS = new Set(["costRate", "costAmount", "costTotal", "marginPercent"]);
function maskEstimateCosts<T>(value: T, actor?: EstimatesActor): T {
  if (estimatesCanSeeCosts(actor)) return value;
  const walk = (v: any): any => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object" && !(v instanceof Date)) {
      const out: any = {};
      for (const [k, val] of Object.entries(v)) {
        if (COST_FIELDS.has(k)) continue;
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(value);
}
function assertEstimateVisible(actor: EstimatesActor | undefined, createdById: unknown) {
  if (estimatesOwnScoped(actor) && createdById !== actor?.id) {
    throw new EstimatesError(403, "This record belongs to another creator and is hidden in own-only visibility.", "VISIBILITY_OWN_ONLY");
  }
}

const db: any = prisma;
const ESTIMATE_KINDS = ["estimate", "boq", "quotation"];
const ESTIMATE_STATUSES = ["draft", "sent", "approved", "rejected", "cancelled"];
// Draft/sent estimates cannot convert (2026-12-24): conversion to
// project/job/invoice/challan requires manager-approved status first.
const CONVERTIBLE_STATUSES = ["approved"];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function resolveCustomer(
  tx: any,
  customerIdRaw: unknown,
  customerNameRaw: unknown,
  opts: { draft?: boolean } = {}
): Promise<{ customerId: string | null; customerName: string }> {
  const customerId = str(customerIdRaw) || null;
  if (customerId) {
    const customer = await tx.customer.findUnique({
      where: { id: customerId },
      select: { id: true, name: true },
    });
    if (!customer) throw new EstimatesError(400, "Customer not found for customerId.");
    return { customerId: customer.id, customerName: str(customerNameRaw) || customer.name };
  }
  const customerName = str(customerNameRaw);
  if (!customerName && !opts.draft)
    throw new EstimatesError(400, "customerId or customerName is required.");
  return { customerId: null, customerName };
}

async function loadEstimate(tx: any, id: unknown) {
  const estimateId = str(id);
  if (!estimateId) throw new EstimatesError(400, "id is required.");
  const estimate = await tx.estimate.findUnique({
    where: { id: estimateId },
    include: { items: { orderBy: { sortOrder: "asc" } }, conversions: true },
  });
  if (!estimate) throw new EstimatesError(404, "Estimate not found.");
  return estimate;
}

/** A draft may be saved half done; it may not leave draft like that. */
function assertComplete(estimate: any) {
  const items = estimate.items || [];
  const missing: string[] = [];
  if (!str(estimate.customerName)) missing.push("pick the customer");
  if (items.length === 0) missing.push("add at least one item");
  items.forEach((it: any, i: number) => {
    if (!str(it.description)) missing.push(`name item ${i + 1}`);
    if (!(Number(it.quantity) > 0)) missing.push(`enter a quantity for item ${i + 1}`);
  });
  if (missing.length)
    throw new EstimatesError(
      400,
      `${estimate.estimateNumber} is not finished yet. Still to do: ${missing.slice(0, 4).join(", ")}${missing.length > 4 ? ` and ${missing.length - 4} more` : ""}.`,
      "ESTIMATE_INCOMPLETE"
    );
}

function assertConvertible(estimate: any) {
  if (!CONVERTIBLE_STATUSES.includes(estimate.status))
    throw new EstimatesError(
      409,
      `Estimate ${estimate.estimateNumber} is ${estimate.status} and cannot be converted.`,
      "ESTIMATE_NOT_CONVERTIBLE"
    );
}

// Discount/tax persistence without schema columns: lines inside the
// existing [WMS-DOC-META v1] notes footer (see estimateParity.ts).
const DOC_META_START = "[WMS-DOC-META v1]";
const DOC_META_END = "[/WMS-DOC-META]";
const MONEY_META_RE = /^(Discount Amount|Discount Percent|Tax Rate|Tax Amount|Tax Mode|Idempotency-Key):.*$/gm;

/** What the user typed in notes, without the machine-readable footer. */
export function visibleNotes(notes: unknown): string | null {
  const text = String(notes ?? "");
  const start = text.indexOf(DOC_META_START);
  if (start < 0) return text.trim() || null;
  const end = text.indexOf(DOC_META_END, start);
  return (text.slice(0, start) + (end < 0 ? "" : text.slice(end + DOC_META_END.length))).trim() || null;
}

export function readDocMoney(notes: unknown): { discountAmount: number; discountPercent: number; taxRate: number; taxAmount: number; gstMode: "none" | "exclusive" | "inclusive" } {
  const raw = typeof notes === "string" ? notes : "";
  const grab = (label: string) => {
    const m = raw.match(new RegExp(`^${label}:\\s*([0-9]+(?:\\.[0-9]+)?)`, "m"));
    return m ? round2(Number(m[1])) : 0;
  };
  const taxAmount = grab("Tax Amount");
  const modeMatch = raw.match(/^Tax Mode:\s*(none|exclusive|inclusive)/m);
  return {
    discountAmount: grab("Discount Amount"),
    discountPercent: grab("Discount Percent"),
    taxRate: grab("Tax Rate"),
    taxAmount,
    // Legacy docs (tax stored before GST modes existed) are exclusive.
    gstMode: (modeMatch?.[1] as any) || (taxAmount > 0 ? "exclusive" : "none"),
  };
}

export function writeDocMoney(notes: string | null, dt: DiscountTax | null, idempotencyKey?: string | null): string | null {
  const lines: string[] = [];
  if (dt && dt.discountAmount > 0) lines.push(`Discount Amount: ${dt.discountAmount}`, `Discount Percent: ${dt.discountPercent}`);
  if (dt && dt.taxAmount > 0) lines.push(`Tax Rate: ${dt.taxRate}`, `Tax Amount: ${dt.taxAmount}`, `Tax Mode: ${dt.gstMode || "exclusive"}`);
  if (idempotencyKey) lines.push(`Idempotency-Key: ${idempotencyKey}`);
  let base = (notes || "").replace(MONEY_META_RE, "").replace(/\n{3,}/g, "\n\n").trim();
  if (lines.length === 0) return base || null;
  if (base.includes(DOC_META_START) && base.includes(DOC_META_END)) {
    return base.replace(DOC_META_END, `${lines.join("\n")}\n${DOC_META_END}`);
  }
  const block = `${DOC_META_START}\n${lines.join("\n")}\n${DOC_META_END}`;
  return base ? `${base}\n\n${block}` : block;
}

/**
 * Top-level salesman/referenceNo (pass2-04 P3-1): API callers send them
 * as fields, the UI encodes them in the notes doc-meta. Accept the
 * fields server-side and merge into the same doc-meta (top-level wins,
 * existing lines replaced, never duplicated) so API-created estimates
 * persist + search exactly like UI-created ones. Aliases salesmanName /
 * reference / referenceNumber are honoured; blank values change nothing.
 */
function mergeSalesmanReference(notes: string | null, body: any): string | null {
  const clean = (v: unknown) => str(v).replace(/[\r\n|]+/g, " ").slice(0, 160);
  const salesman = clean(body?.salesman ?? body?.salesmanName);
  const referenceNo = clean(body?.referenceNo ?? body?.referenceNumber ?? body?.reference);
  if (!salesman && !referenceNo) return notes;
  const lines: string[] = [];
  if (salesman) lines.push(`Salesman: ${salesman}`);
  if (referenceNo) lines.push(`Reference No: ${referenceNo}`);
  let base = (notes || "")
    .replace(/^Salesman:.*$/gm, "")
    .replace(/^Reference No:.*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (base.includes(DOC_META_START) && base.includes(DOC_META_END)) {
    return base.replace(DOC_META_END, `${lines.join("\n")}\n${DOC_META_END}`);
  }
  const block = `${DOC_META_START}\n${lines.join("\n")}\n${DOC_META_END}`;
  return base ? `${base}\n\n${block}` : block;
}

function readSalesmanReference(notes: unknown): { salesman: string; referenceNo: string } {
  const raw = typeof notes === "string" ? notes : "";
  const grab = (label: string) => {
    const m = raw.match(new RegExp(`^${label}:\\s*(.+)$`, "m"));
    return m ? m[1].trim() : "";
  };
  return { salesman: grab("Salesman"), referenceNo: grab("Reference No") };
}

/**
 * BOQ template meta (2026-12-27): GST mode/label, terms, column
 * toggles, prepared/checked/verified and per-line extras persist in
 * the notes footer (no schema change). Body fields win; absent fields
 * keep the stored meta; line extras always sync to the saved items.
 */
function applyBoqMeta(
  notes: string | null,
  body: any,
  items: NormalizedItem[],
  dt: DiscountTax,
  existingNotes?: string | null
): string | null {
  const existing = parseBoqMeta(existingNotes ?? notes);
  const hasBody = !!body && [
    "boqMeta", "boq", "gstMode", "taxMode", "terms", "taxLabel",
    "showMaterialLabour", "showModelTr", "preparedBy", "checkedBy", "verifiedBy",
  ].some((k) => body[k] !== undefined);
  const fromBody = body?.boqMeta || body?.boq || body || {};
  const meta: BoqDocMeta = normalizeBoqDocMeta(
    hasBody ? { ...fromBody, gstMode: dt.gstMode } : { ...existing, gstMode: dt.gstMode },
    existing
  );
  meta.lines = items.map((i) => ({
    itemNo: i.itemNo,
    materialRate: i.materialRate ?? null,
    labourRate: i.labourRate ?? null,
    model: i.model,
    capacity: i.capacity,
    taxPercent: i.taxPercent ?? null,
    lineNotes: i.lineNotes,
  }));
  return writeBoqMeta(notes, meta);
}

/** Estimate row + parsed discount/tax/BOQ fields for API/UI display. */
function presentEstimate<T extends Record<string, any>>(estimate: T): T {
  if (!estimate) return estimate;
  const money = readDocMoney(estimate.notes);
  const boq = parseBoqMeta(estimate.notes);
  const items = Array.isArray(estimate.items)
    ? estimate.items.map((item: any, idx: number) => ({ ...item, ...(boq.lines[idx] || {}) }))
    : estimate.items;
  // Display subtotal excludes GST; estimate.subtotal stays the entered
  // gross so conversion caps/slices keep their existing meaning.
  const subtotalExclTax = money.gstMode === "inclusive"
    ? round2((Number(estimate.totalAmount) || 0) + money.discountAmount - money.taxAmount)
    : round2(Number(estimate.subtotal) || 0);
  return {
    ...estimate, ...money, ...readSalesmanReference(estimate.notes),
    items,
    taxApplied: money.taxAmount > 0,
    gstMode: money.gstMode,
    taxLabel: boq.taxLabel || "GST",
    terms: boq.terms,
    showMaterialLabour: boq.showMaterialLabour,
    showModelTr: boq.showModelTr,
    preparedBy: boq.preparedBy,
    checkedBy: boq.checkedBy,
    verifiedBy: boq.verifiedBy,
    subtotalExclTax,
    displaySubtotal: subtotalExclTax,
  };
}

/** Serialize conversions of one estimate inside the transaction. */
async function lockEstimate(tx: any, estimateId: string) {
  await lockKey(tx, `estimate_convert:${estimateId}`);
}

/**
 * Canonical advisory-lock keys (deep-audit H-1/H-2/H-7, 2026-12-25).
 * ONE key per aggregate, taken INSIDE the service transaction (never an
 * outer door-lock transaction burning a second pool connection), always
 * lock-then-load so caps/status are read from a fresh snapshot.
 * Lock order (never invert): estimate_convert -> sale_order ->
 * challan_invoice -> customer_receipt -> invoice_money -> job_billing /
 * project_bill. customer_receipt matches CustomerReceiptService
 * (receiveOnAccount / applyAdvancesToInvoice); job_billing matches
 * JobsService finalize; project_bill matches projects billing.
 */
async function lockKey(tx: any, key: string) {
  await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '20s'`);
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, key);
}
const TX_OPTS = { maxWait: 10000, timeout: 30000 } as const;
const txRun = (fn: (tx: any) => Promise<any>) => db.$transaction(fn, TX_OPTS);

/** H-5: a caller-supplied amount may not decouple money from the
 *  selected lines whose quantities deduct stock / move counters. */
function assertAmountEqualsLines(body: any, linesTotal: number, label: string) {
  if (body.amount === undefined || body.amount === null || body.amount === "") return;
  const amount = requirePositiveAmount(body.amount);
  if (Math.abs(amount - round2(linesTotal)) > 0.01)
    throw new EstimatesError(
      400,
      `Invoice amount PKR ${amount.toLocaleString()} does not equal the selected ${label} lines total PKR ${round2(linesTotal).toLocaleString()}. Price the lines or select different quantities; amount overrides are not accepted with line selections.`,
      "AMOUNT_LINES_MISMATCH"
    );
}

/** Cross-door guard under the estimate lock (was route door-lock only):
 *  an estimate already billed/converted through another door cannot be
 *  billed again through this one, whichever request wins the lock. */
async function assertNoOtherConversion(tx: any, estimate: any, allow: string[] = []) {
  const [project, job, saleOrder, invoice] = await Promise.all([
    allow.includes("project") ? null : tx.project.findUnique({ where: { estimateId: estimate.id }, select: { projectNumber: true } }),
    allow.includes("job") ? null : tx.job.findUnique({ where: { estimateId: estimate.id }, select: { jobNumber: true } }),
    allow.includes("sale_order") ? null : tx.saleOrder.findFirst({ where: { estimateId: estimate.id, status: { not: "cancelled" } }, select: { orderNumber: true } }),
    allow.includes("invoice") ? null : tx.invoice.findFirst({ where: { estimateId: estimate.id, status: { not: "cancelled" } }, select: { invoiceNumber: true } }),
  ]);
  const hit = project
    ? `project ${project.projectNumber}`
    : job
      ? `job ${job.jobNumber}`
      : saleOrder
        ? `sale order ${saleOrder.orderNumber}`
        : invoice
          ? `invoice ${invoice.invoiceNumber}`
          : null;
  if (hit)
    throw new EstimatesError(
      409,
      `Estimate ${estimate.estimateNumber} is already converted/billed through ${hit}; this door is closed so the same money cannot be billed twice.`,
      "ALREADY_CONVERTED"
    );
}

/** Product lines must reference a real product; cost rate defaults to the
 *  product cost so BOQ/SO cost totals are honest. Free-text lines pass. */
async function validateProductLines(tx: any, items: NormalizedItem[]): Promise<NormalizedItem[]> {
  for (const item of items) {
    if (!item.productId) continue;
    const product = await tx.product.findUnique({
      where: { id: item.productId },
      select: { id: true, name: true, costPrice: true },
    });
    if (!product)
      throw new EstimatesError(400, `Product not found for line "${item.description}". Pick the product again.`);
    if (!(item.costRate > 0) && Number(product.costPrice) > 0) {
      item.costRate = round2(Number(product.costPrice));
      item.costAmount = round2(item.quantity * item.costRate);
    }
  }
  return items;
}

function lineFromRow(row: any, quantity: number): NormalizedItem {
  const unitRate = Number(row.unitRate) || 0;
  const costRate = Number(row.costRate) || 0;
  return {
    productId: row.productId || null,
    sourceItemId: row.id,
    description: row.description,
    unit: row.unit || "job",
    quantity,
    unitRate,
    costRate,
    amount: round2(quantity * unitRate),
    costAmount: round2(quantity * costRate),
    category: row.category || null,
    section: row.section || null,
    sortOrder: row.sortOrder ?? 0,
  };
}

/** Lines still available against a counter (qtyInvoiced / qtyDelivered). */
function remainingLines(rows: any[], counter: string): NormalizedItem[] {
  return (rows || [])
    .map((r: any) => ({ row: r, remaining: round2((Number(r.quantity) || 0) - (Number(r[counter]) || 0)) }))
    .filter((x: any) => x.remaining > 0.0001)
    .map((x: any) => lineFromRow(x.row, x.remaining));
}

/**
 * Partial selection: body items [{sourceItemId|id, quantity}] validated
 * against the source rows and their cumulative counter, so invoicing or
 * delivering more than ordered (across any number of partial documents)
 * is rejected. Returns null when the caller sent no selection.
 */
function selectLines(rows: any[], raw: unknown, counter: string, label: string): NormalizedItem[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length === 0)
    throw new EstimatesError(400, `items must be a non-empty array of {sourceItemId, quantity} for a partial ${label}.`);
  const byId = new Map((rows || []).map((r: any) => [r.id, r]));
  const claimed = new Map<string, number>();
  const out: NormalizedItem[] = [];
  for (const entry of raw as any[]) {
    const sourceId = str(entry?.sourceItemId ?? entry?.id ?? entry?.invoiceItemId);
    const row = byId.get(sourceId);
    if (!row)
      throw new EstimatesError(
        400,
        sourceId
          ? "One selected line does not belong to this document. Refresh and pick the lines again."
          : "Each selected line must identify which document line it belongs to (sourceItemId). Refresh and pick the lines again."
      );
    const qtyRaw = entry?.quantity ?? entry?.qty;
    const qty = typeof qtyRaw === "number" || (typeof qtyRaw === "string" && qtyRaw.trim() !== "") ? Number(qtyRaw) : NaN;
    if (!Number.isFinite(qty) || qty <= 0)
      throw new EstimatesError(400, `Quantity for "${row.description}" must be greater than zero.`);
    const already = (Number(row[counter]) || 0) + (claimed.get(sourceId) || 0);
    if (already + qty > (Number(row.quantity) || 0) + 0.0001)
      throw new EstimatesError(
        409,
        `Cannot ${label} ${qty} x "${row.description}": ordered ${row.quantity}, already ${counter === "qtyInvoiced" ? "invoiced" : "delivered"} ${already}.`,
        "QTY_EXCEEDS_ORDERED"
      );
    claimed.set(sourceId, (claimed.get(sourceId) || 0) + qty);
    out.push(lineFromRow(row, qty));
  }
  return out;
}

async function incrementLineCounters(tx: any, model: string, items: NormalizedItem[], field: string) {
  for (const item of items) {
    if (!item.sourceItemId) continue;
    await tx[model].update({
      where: { id: item.sourceItemId },
      data: { [field]: { increment: item.quantity } },
    });
  }
}

/** Money cap shared by every invoice door against one estimate. */
async function assertEstimateInvoiceCap(tx: any, estimate: any, amount: number) {
  const prior = await tx.invoice.aggregate({
    where: { estimateId: estimate.id, status: { not: "cancelled" } },
    _sum: { amount: true },
  });
  const already = round2(prior._sum.amount || 0);
  if (already + amount > round2(estimate.totalAmount) + 0.01)
    throw new EstimatesError(
      409,
      `Invoice PKR ${amount.toLocaleString()} would exceed estimate ${estimate.estimateNumber}: PKR ${already.toLocaleString()} already invoiced of PKR ${round2(estimate.totalAmount).toLocaleString()}.`,
      "EXCEEDS_ESTIMATE"
    );
  return already;
}


/** Trim a discount/tax slice so its total is exactly `target`
 *  (pass3-04 D1: final partial part caps at the uninvoiced balance;
 *  per-part rounding must never strand the last unit unbilleable).
 *  Tax absorbs first, then discount, then subtotal. */
function trimDt(dt: DiscountTax, target: number): DiscountTax {
  const total = round2(target);
  let { subtotal, discountAmount, taxAmount } = dt;
  let excess = round2(subtotal - discountAmount + taxAmount - total);
  if (excess > 0) {
    const cutTax = Math.min(taxAmount, excess);
    taxAmount = round2(taxAmount - cutTax); excess = round2(excess - cutTax);
    const cutDisc = Math.min(round2(subtotal - discountAmount), excess);
    // excess beyond tax means net must fall: raise discount slice
    discountAmount = round2(discountAmount + cutDisc); excess = round2(excess - cutDisc);
    if (excess > 0) subtotal = round2(subtotal - excess);
  } else if (excess < 0) {
    taxAmount = round2(taxAmount - excess);
  }
  return { ...dt, subtotal, discountAmount, taxAmount, taxApplied: taxAmount > 0, total };
}

/** True when selected lines complete every source line vs `counter`. */
function completesLines(rows: any[], selected: NormalizedItem[] | null, counter: string): boolean {
  if (!selected || !(rows || []).length) return false;
  return (rows || []).every((r: any) => {
    const used = selected.filter((i) => i.sourceItemId === r.id).reduce((a, i) => a + i.quantity, 0);
    return (Number(r[counter]) || 0) + used >= (Number(r.quantity) || 0) - 0.0001;
  });
}

const dnrKeyOf = (description: unknown, unit: unknown) =>
  `${String(description || "").trim().toLowerCase()}|${String(unit || "job").trim().toLowerCase()}`;

/** Lock every challan-return aggregate for a source (DNR receive takes
 *  challan_return:<id>) so a DNR receipt cannot race an invoice door
 *  that nets returned quantities. Sorted ids = stable lock order. */
async function lockChallanReturns(tx: any, where: any) {
  const challans = await tx.deliveryChallan.findMany({ where, select: { id: true } }).catch(() => []);
  for (const id of challans.map((c: any) => c.id).sort()) await lockKey(tx, `challan_return:${id}`);
  return challans.map((c: any) => c.id);
}

/** Received delivery-note-return quantities per description+unit for
 *  challans matching `where` (pass3-05 D3). Goods physically back in
 *  the store before invoicing must net out of the invoice quantity:
 *  they were never deducted, so restock stays 0 and billing the full
 *  challan would bill + deduct returned goods. */
async function receivedDnrByKey(tx: any, challanIds: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (!challanIds.length) return map;
  const dnrs = await tx.deliveryNoteReturn.findMany({
    where: { status: "received", challanId: { in: challanIds } },
    include: { items: true },
  }).catch(() => []);
  for (const doc of dnrs)
    for (const it of doc.items || []) {
      const k = dnrKeyOf(it.description, it.unit);
      map.set(k, round2((map.get(k) || 0) + (Number(it.quantity) || 0)));
    }
  return map;
}

/** Allocate returned qty to source rows (in order, capped per row). */
function returnedAlloc(rows: any[], returned: Map<string, number>): Map<string, number> {
  const alloc = new Map<string, number>();
  const pool = new Map(returned);
  for (const r of rows || []) {
    const k = dnrKeyOf(r.description, r.unit);
    const take = Math.min(Number(r.quantity) || 0, pool.get(k) || 0);
    if (take > 0) { alloc.set(r.id, take); pool.set(k, round2((pool.get(k) || 0) - take)); }
  }
  return alloc;
}

/** Refuse a selection that bills/delivers returned or already-used qty. */
function assertSelectionWithin(rows: any[], selected: NormalizedItem[], capOf: (r: any) => number, label: string) {
  const claimed = new Map<string, number>();
  for (const item of selected) {
    const row = (rows || []).find((r: any) => r.id === item.sourceItemId);
    if (!row) continue;
    const used = (claimed.get(row.id) || 0) + item.quantity;
    claimed.set(row.id, used);
    if (used > capOf(row) + 0.0001)
      throw new EstimatesError(
        409,
        `Cannot ${label} ${used} x "${row.description}": only ${round2(capOf(row))} remain(s) after earlier invoicing/delivery and received delivery-note returns (ordered ${row.quantity}).`,
        "QTY_EXCEEDS_ORDERED"
      );
  }
}

/** Qty invoiced VIA challans per source line id (overlap of the
 *  delivered + invoiced counters), for the SO/estimate challan cap. */
async function invoicedViaChallan(tx: any, sourceItemIds: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (!sourceItemIds.length) return map;
  const items = await tx.deliveryChallanItem.findMany({
    where: { sourceItemId: { in: sourceItemIds } },
    select: { sourceItemId: true, qtyInvoiced: true, challan: { select: { status: true, sourceInvoiceId: true } } },
  }).catch(() => []);
  for (const it of items) {
    if (it.challan?.status === "cancelled" || it.challan?.sourceInvoiceId) continue;
    map.set(it.sourceItemId, round2((map.get(it.sourceItemId) || 0) + (Number(it.qtyInvoiced) || 0)));
  }
  return map;
}

/**
 * Expired-estimate policy (pass3-04 P3-1): AppSetting
 * estimates_expired_policy = block (default) | warn | allow.
 * Block: approve/convert refuse 409 ESTIMATE_EXPIRED unless a
 * manager/admin passes expiredOverrideReason (>=3 chars), recorded
 * in the estimate notes. Warn: proceeds with a warning in the reply.
 * Expiry day itself is valid (validUntil + 24h grace for date values).
 */
export async function getExpiredEstimatePolicy() {
  const row = await db.appSetting.findUnique({ where: { key: "estimates_expired_policy" } }).catch(() => null);
  const v = String(row?.value || "block").toLowerCase();
  return { expiredEstimatePolicy: ["block", "warn", "allow"].includes(v) ? v : "block" };
}
export async function setExpiredEstimatePolicy(actor: EstimatesActor, body: any) {
  const v = String(body.policy || body.expiredEstimatePolicy || "").toLowerCase();
  if (!["block", "warn", "allow"].includes(v))
    throw new EstimatesError(400, "policy must be block, warn or allow.");
  await db.appSetting.upsert({
    where: { key: "estimates_expired_policy" },
    create: { key: "estimates_expired_policy", value: v, updatedBy: actor.name || actor.id || null },
    update: { value: v, updatedBy: actor.name || actor.id || null },
  });
  return { expiredEstimatePolicy: v };
}
/** Editable BOQ/estimate/quotation template defaults (2026-12-27):
 *  terms, tax label, default GST mode/rate, column toggles.
 *  AppSetting estimates_boq_template — no schema change. */
export async function getBoqTemplateSettings() {
  const row = await db.appSetting.findUnique({ where: { key: "estimates_boq_template" } }).catch(() => null);
  return { boqTemplate: normalizeBoqTemplateSettings(row?.value) };
}
export async function setBoqTemplateSettings(actor: EstimatesActor, body: any) {
  const settings = normalizeBoqTemplateSettings(body?.boqTemplate || body);
  await db.appSetting.upsert({
    where: { key: "estimates_boq_template" },
    create: { key: "estimates_boq_template", value: settings, updatedBy: actor.name || actor.id || null },
    update: { value: settings, updatedBy: actor.name || actor.id || null },
  });
  return { boqTemplate: settings };
}
async function assertNotExpired(tx: any, actor: EstimatesActor, estimate: any, body: any, actionLabel: string): Promise<string | null> {
  if (!estimate?.validUntil) return null;
  const until = new Date(estimate.validUntil);
  if (Number.isNaN(until.getTime()) || until.getTime() + 86400000 >= Date.now()) return null;
  const row = await tx.appSetting.findUnique({ where: { key: "estimates_expired_policy" } }).catch(() => null);
  const policy = ["warn", "allow"].includes(String(row?.value || "").toLowerCase())
    ? String(row.value).toLowerCase() : "block";
  const untilLabel = until.toISOString().slice(0, 10);
  if (policy === "allow") return null;
  if (policy === "warn")
    return `Estimate ${estimate.estimateNumber} expired on ${untilLabel}; ${actionLabel} proceeded under the warn policy. Re-price if rates changed.`;
  const reason = str(body?.expiredOverrideReason || body?.overrideReason);
  const isManager = ["admin", "manager"].includes(String(actor.role || "").toLowerCase());
  if (!isManager || reason.length < 3)
    throw new EstimatesError(
      409,
      `Estimate ${estimate.estimateNumber} expired on ${untilLabel} and cannot be ${actionLabel} under the expired-estimate policy (Settings > Accounting). A manager can override with expiredOverrideReason, or extend the validity / create a fresh estimate.`,
      "ESTIMATE_EXPIRED",
      { validUntil: untilLabel, policy, needsOverride: true }
    );
  const note = `Expired override (${actionLabel}) by ${actor.name || actor.role}: ${reason.slice(0, 300)}`;
  await tx.estimate.update({
    where: { id: estimate.id },
    data: { notes: estimate.notes ? `${estimate.notes}\n${note}` : note },
  });
  estimate.notes = estimate.notes ? `${estimate.notes}\n${note}` : note;
  return `Estimate ${estimate.estimateNumber} expired on ${untilLabel}; manager override recorded: ${reason.slice(0, 300)}`;
}

async function recomputeSaleOrderStatus(tx: any, saleOrderId: string) {
  const order = await tx.saleOrder.findUnique({
    where: { id: saleOrderId },
    include: { items: true },
  });
  if (!order || order.status === "cancelled") return order;
  const items = order.items || [];
  const allInvoiced = items.length > 0 && items.every((i: any) => (Number(i.qtyInvoiced) || 0) >= (Number(i.quantity) || 0) - 0.0001);
  const allDelivered = items.length > 0 && items.every((i: any) => (Number(i.qtyDelivered) || 0) >= (Number(i.quantity) || 0) - 0.0001);
  const anyInvoiced = items.some((i: any) => (Number(i.qtyInvoiced) || 0) > 0);
  const anyDelivered = items.some((i: any) => (Number(i.qtyDelivered) || 0) > 0);
  const status = allInvoiced
    ? "invoiced"
    : allDelivered
      ? "delivered"
      : anyInvoiced
        ? "partially_invoiced"
        : anyDelivered
          ? "partially_delivered"
          : "confirmed";
  if (status !== order.status)
    return tx.saleOrder.update({ where: { id: saleOrderId }, data: { status }, include: { items: true } });
  return order;
}

async function recordConversion(
  tx: any,
  actor: EstimatesActor,
  estimateId: string,
  targetType: string,
  targetId: string,
  targetNumber: string | null,
  amount: number | null
) {
  await tx.estimateConversion.create({
    data: {
      estimateId,
      targetType,
      targetId,
      targetNumber,
      amount,
      createdById: actor.id || null,
      createdByName: actor.name || null,
    },
  });
}

interface CreateInvoiceOpts {
  customerId: string | null;
  customerName: string;
  amount: number;
  sourceType: "estimate" | "challan" | "direct" | "project" | "job" | "sale_order";
  estimateId?: string | null;
  challanId?: string | null;
  saleOrderId?: string | null;
  projectId?: string | null;
  jobId?: string | null;
  description?: string | null;
  dueDate?: Date | null;
  items?: NormalizedItem[];
  memoLabel: string;
  /** Gross subtotal / discount / tax slice; amount = subtotal - discount + tax. */
  subtotal?: number;
  discountAmount?: number;
  taxAmount?: number;
  taxRate?: number;
  /** Entered rates already include GST (extract, never add on return). */
  taxInclusive?: boolean;
  /** Journal refType; defaults to estimate_invoice. */
  refType?: string;
  idempotencyKey?: string | null;
}

/**
 * The one invoice-creation core for this module: same series, GL
 * posting, customer sub-ledger and advance adjustment as the
 * project/job billing paths. Must run inside a transaction.
 */
const CREDIT_GATED_SOURCES = ["estimate", "challan", "direct", "sale_order"];

/**
 * Credit gate (QA05 D3): when a credit limit is configured on the
 * customer, a sales invoice that pushes outstanding exposure past the
 * limit (or any exposure past an unapproved limit) needs a manager /
 * admin to raise it — that IS the manager approval. Customers with no
 * limit configured (legacy default 0) are untouched, so existing cash
 * invoicing does not halt. Job/project billing has its own caps.
 */
async function assertCreditAllowed(tx: any, actor: EstimatesActor, opts: CreateInvoiceOpts, amount: number) {
  if (!opts.customerId || amount <= 0 || !CREDIT_GATED_SOURCES.includes(opts.sourceType)) return;
  if (["admin", "manager"].includes(String(actor.role || "").toLowerCase())) return;
  // Row lock (pass3-05 D1): the caller already holds the
  // customer_credit advisory lock for the whole transaction; locking
  // the customer row too serializes against any door that updates the
  // customer, and the outstanding read below then sees every invoice
  // committed by the previous holder.
  await tx.$queryRawUnsafe(`SELECT id FROM "Customer" WHERE id = $1 FOR UPDATE`, opts.customerId).catch(() => null);
  const customer = await tx.customer.findUnique({
    where: { id: opts.customerId },
    select: { name: true, creditApproved: true, creditLimit: true },
  });
  const limit = round2(Number(customer?.creditLimit) || 0);
  if (!customer || limit <= 0) return;
  const open = await tx.invoice.findMany({
    where: { customerId: opts.customerId, status: { not: "cancelled" } },
    select: { amount: true, amountPaid: true, balanceDue: true },
  });
  const outstanding = round2(
    open.reduce(
      (sum: number, i: any) =>
        sum + Math.max(0, i.balanceDue !== null && i.balanceDue !== undefined ? Number(i.balanceDue) : Number(i.amount) - Number(i.amountPaid)),
      0
    )
  );
  if (outstanding + amount > limit + 0.001) {
    throw new EstimatesError(
      409,
      customer.creditApproved
        ? `Credit limit exceeded for ${customer.name}: outstanding PKR ${outstanding.toLocaleString()} + this invoice PKR ${amount.toLocaleString()} exceeds the approved limit PKR ${limit.toLocaleString()}. A manager must raise this invoice or the customer must pay down the balance first.`
        : `${customer.name} has no credit approval and this invoice (PKR ${amount.toLocaleString()}, outstanding PKR ${outstanding.toLocaleString()}) exceeds the PKR ${limit.toLocaleString()} limit on file. A manager must approve credit or raise this invoice.`,
      "CREDIT_LIMIT_EXCEEDED",
      { creditLimit: limit, outstanding, creditApproved: Boolean(customer.creditApproved) }
    );
  }
}

async function createInvoiceInTx(tx: any, actor: EstimatesActor, opts: CreateInvoiceOpts) {
  const amount = round2(opts.amount);
  // P1 (pass3-05 D1): serialize ALL invoice creation for one customer
  // inside the transaction, whichever door (estimate / challan /
  // direct / sale order / recurring-via-direct / job / project), so
  // the credit check reads outstanding that includes every invoice
  // the previous holder committed. Manager-raised invoices take the
  // lock too (they bypass the check but still move exposure).
  // Lock order: aggregate locks (estimate/sale_order/challan/job/
  // project) -> customer_credit -> customer_receipt (advances).
  if (opts.customerId) await lockKey(tx, `customer_credit:${opts.customerId}`);
  await assertCreditAllowed(tx, actor, opts, amount);
  // Stock pre-check BEFORE the serial is allocated (pass2-04/05 note):
  // an insufficient-stock refusal must not burn an invoice number, and
  // its message must not name a number that was never issued. The
  // ledger balance is the authority (same as claimStockOut, which still
  // re-checks under the product row lock at deduction time).
  const deductsStock = ["estimate", "challan", "direct", "sale_order"].includes(opts.sourceType);
  if (deductsStock && opts.items && opts.items.some((i) => i.productId)) {
    await validateProductLines(tx, opts.items);
    const wanted = new Map<string, number>();
    for (const i of opts.items) {
      if (i.productId) wanted.set(i.productId, round2((wanted.get(i.productId) || 0) + i.quantity));
    }
    for (const [productId, qty] of wanted) {
      const product = await tx.product.findUnique({
        where: { id: productId },
        select: { name: true, sku: true, unit: true } // Product has no isService column; sku/unit drive isServiceProduct,
      });
      if (product && isServiceProduct(product)) {
        throw new EstimatesError(
          400,
          `'${product.name}' is a service, not physical stock, and cannot be deducted from inventory. The invoice was not created and no invoice number was used.`,
          "STOCK_DEDUCTION_FAILED"
        );
      }
      const available = await InventoryService.ledgerBalance(tx, productId);
      if (available < qty - 1e-9) {
        throw new EstimatesError(
          409,
          `Insufficient stock for product '${product?.name || "item"}'. Available: ${available}, Requested: ${qty}. The invoice was not created and no invoice number was used.`,
          "INSUFFICIENT_STOCK"
        );
      }
    }
  }
  const invoiceNumber = await DocumentSequenceService.nextInvoiceNumber(tx);
  const invoice = await tx.invoice.create({
    data: {
      invoiceNumber,
      jobId: opts.jobId || null,
      projectId: opts.projectId || null,
      customerId: opts.customerId,
      customerName: opts.customerName,
      amount,
      status: amount <= 0 ? "paid" : "unpaid",
      taxApplied: (opts.taxAmount || 0) > 0,
      subtotal: round2(opts.subtotal ?? amount),
      discountAmount: round2(opts.discountAmount || 0),
      taxRate: round2(opts.taxRate || 0),
      taxAmount: round2(opts.taxAmount || 0),
      // Pass5-01 D1: inclusive invoices were stored taxInclusive=false,
      // so a sales return added GST a second time (full return refused,
      // partial over-credited). Persist the document's GST mode.
      taxInclusive: Boolean(opts.taxInclusive) && (opts.taxAmount || 0) > 0,
      sourceType: opts.sourceType,
      estimateId: opts.estimateId || null,
      challanId: opts.challanId || null,
      saleOrderId: opts.saleOrderId || null,
      createdById: actor.id || null,
      amountPaid: 0,
      balanceDue: amount,
      dueDate: opts.dueDate || null,
      issuedAt: new Date(),
      description: opts.description || null,
      createdByName: actor.name || null,
    },
  });

  // Stock deduction point (2026-12-24 meeting): the INVOICE deducts, once.
  // Estimate/quotation/sale-order/challan never deduct; a challan raised
  // after this invoice never deducts again. Job/project invoices are
  // excluded — their stock already left via job issue / project DC.
  if (opts.items && opts.items.length > 0) {
    await tx.invoiceItem.createMany({
      data: opts.items.map((i) => ({
        invoiceId: invoice.id,
        productId: i.productId || null,
        sourceItemId: i.sourceItemId || null,
        qtyDeducted: deductsStock && i.productId ? i.quantity : 0,
        description: i.description,
        unit: i.unit,
        quantity: i.quantity,
        unitRate: i.unitRate,
        amount: i.amount,
        category: i.category,
        section: i.section,
        sortOrder: i.sortOrder,
      })),
    });
  }
  if (deductsStock && opts.items && opts.items.some((i) => i.productId)) {
    await validateProductLines(tx, opts.items);
    const byProduct = new Map<string, number>();
    for (const i of opts.items) {
      if (i.productId) byProduct.set(i.productId, round2((byProduct.get(i.productId) || 0) + i.quantity));
    }
    for (const [productId, qty] of byProduct) {
      try {
        // consumeStock: ledger OUT + Dr COGS / Cr Inventory, insufficient
        // stock throws and rolls back the whole invoice (no half GL).
        await InventoryService.consumeStock(
          productId,
          qty,
          "sales_invoice" as any,
          invoice.id,
          `Sales invoice ${invoiceNumber}`,
          tx
        );
      } catch (e: any) {
        const msg = e?.message || "Stock deduction failed.";
        throw new EstimatesError(
          /insufficient stock/i.test(msg) ? 409 : 400,
          `${msg} The invoice was not created.`,
          /insufficient stock/i.test(msg) ? "INSUFFICIENT_STOCK" : "STOCK_DEDUCTION_FAILED"
        );
      }
    }
    await tx.invoice.update({
      where: { id: invoice.id },
      data: { stockDeductedAt: new Date() },
    });
  }

  if (amount > 0) {
    const [arAccount, revAccount] = await Promise.all([
      AccountMappingService.resolveAccount({
        transactionType: "job_revenue_receivable",
        prismaClient: tx,
      }),
      AccountMappingService.resolveAccount({
        transactionType: "job_revenue_sales",
        prismaClient: tx,
      }),
    ]);
    const party = opts.customerId
      ? { partyType: "customer", partyId: opts.customerId }
      : {};
    // Revenue is net of discount; tax is a payable, never revenue.
    const taxAmount = round2(opts.taxAmount || 0);
    const revenueAmount = round2(amount - taxAmount);
    const glLines: any[] = [{ accountId: arAccount.id, debit: amount, credit: 0, ...party }];
    if (revenueAmount > 0) glLines.push({ accountId: revAccount.id, debit: 0, credit: revenueAmount });
    if (taxAmount > 0) {
      const taxAccount = await AccountMappingService.resolveAccount({
        transactionType: "sales_tax_payable",
        prismaClient: tx,
      });
      glLines.push({ accountId: taxAccount.id, debit: 0, credit: taxAmount });
    }
    const entry = await AccountsPostingService.post({
      memo: `${opts.memoLabel} ${invoiceNumber} for ${opts.customerName}`,
      refType: opts.refType || "estimate_invoice",
      refId: invoice.id,
      idempotencyKey: opts.idempotencyKey || `estimates_invoice:${invoice.id}`,
      postedBy: actor.name || "Estimates",
      actorRole: actor.role,
      lines: glLines,
      tx,
    });
    if (opts.customerId) {
      await SubLedgerService.recordCustomerEntry({
        customerId: opts.customerId,
        entryType: "invoice",
        documentNumber: invoiceNumber,
        journalEntryId: entry.id,
        debit: amount,
        credit: 0,
        dueDate: opts.dueDate || undefined,
        notes: `${opts.memoLabel} invoice`,
        tx,
      });
      // Money the customer already paid on account settles against
      // this invoice now (same as project/job billing), then the
      // amountPaid/balanceDue cache is synced from the GL truth.
      const adjusted = await CustomerReceiptService.applyAdvancesToInvoice(tx, {
        invoiceId: invoice.id,
        postedBy: actor.name || "Estimates",
      });
      if (adjusted > 0) {
        const paid = await CustomerReceiptService.paidToDate(tx, invoice.id);
        await tx.invoice.update({
          where: { id: invoice.id },
          data: {
            amountPaid: round2(paid),
            balanceDue: round2(Math.max(0, amount - paid)),
            status: paid >= amount - 0.01 ? "paid" : "partially_paid",
          },
        });
      }
    }
  }

  return tx.invoice.findUnique({
    where: { id: invoice.id },
    include: { items: { orderBy: { sortOrder: "asc" } } },
  });
}

/** Items of an existing estimate/challan row as NormalizedItem[]. */
function snapshotItems(rows: any[], extras?: any[]): NormalizedItem[] {
  return (rows || []).map((r: any, i: number) => ({
    itemNo: r.itemNo || extras?.[i]?.itemNo || undefined,
    materialRate: r.materialRate ?? extras?.[i]?.materialRate ?? null,
    labourRate: r.labourRate ?? extras?.[i]?.labourRate ?? null,
    model: r.model || extras?.[i]?.model || undefined,
    capacity: r.capacity || extras?.[i]?.capacity || undefined,
    taxPercent: r.taxPercent ?? extras?.[i]?.taxPercent ?? null,
    lineNotes: r.lineNotes || extras?.[i]?.lineNotes || undefined,
    productId: r.productId || null,
    sourceItemId: r.id || null,
    description: r.description,
    unit: r.unit || "job",
    quantity: Number(r.quantity) || 0,
    unitRate: Number(r.unitRate) || 0,
    costRate: Number(r.costRate) || 0,
    amount: round2(Number(r.amount) || 0),
    costAmount: round2(Number(r.costAmount) || 0),
    category: r.category || null,
    section: r.section || null,
    sortOrder: r.sortOrder ?? i,
  }));
}

function presentInvoice(inv: any) {
  if (!inv) return inv;
  const amount = Number(inv.amount) || 0;
  const amountPaid = Number(inv.amountPaid) || 0;
  return {
    ...inv,
    balanceDue:
      inv.balanceDue === null || inv.balanceDue === undefined
        ? round2(Math.max(0, amount - amountPaid))
        : Number(inv.balanceDue),
  };
}

// ---------------------------------------------------------------------------
// Reads (GET views)
// ---------------------------------------------------------------------------

export async function listEstimates(params: URLSearchParams, actor?: EstimatesActor) {
  const where: any = {};
  const status = str(params.get("status"));
  const kind = str(params.get("kind"));
  const customerId = str(params.get("customerId"));
  const q = str(params.get("q") || params.get("search"));
  if (status) where.status = status;
  if (kind) where.kind = kind;
  if (customerId) where.customerId = customerId;
  // Mine/All toggle (2026-12-24): mine is resolved from the signed-in
  // actor server-side, never from a client-supplied user id.
  if (estimatesOwnScoped(actor) || ((params.get("mine") === "1" || params.get("scope") === "mine") && actor?.id))
    where.createdById = actor?.id;
  if (q)
    where.OR = [
      { estimateNumber: { contains: q, mode: "insensitive" } },
      { customerName: { contains: q, mode: "insensitive" } },
      { siteAddress: { contains: q, mode: "insensitive" } },
      // Salesman + Reference No live in the notes doc-meta footer.
      { notes: { contains: q, mode: "insensitive" } },
      { createdByName: { contains: q, mode: "insensitive" } },
    ];
  const estimates = await db.estimate.findMany({
    where,
    include: {
      items: { orderBy: { sortOrder: "asc" } },
      conversions: { orderBy: { createdAt: "asc" } },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return { estimates: maskEstimateCosts(estimates.map(presentEstimate), actor) };
}

export async function listInvoices(params: URLSearchParams, actor?: EstimatesActor) {
  const where: any = {};
  const status = str(params.get("status"));
  const sourceType = str(params.get("sourceType"));
  const customerId = str(params.get("customerId"));
  const q = str(params.get("q") || params.get("search"));
  if (status) where.status = status;
  if (sourceType) where.sourceType = sourceType;
  if (customerId) where.customerId = customerId;
  if (estimatesOwnScoped(actor) || ((params.get("mine") === "1" || params.get("scope") === "mine") && actor?.id))
    where.createdById = actor?.id;
  if (q)
    where.OR = [
      { invoiceNumber: { contains: q, mode: "insensitive" } },
      { customerName: { contains: q, mode: "insensitive" } },
    ];
  const invoices = await db.invoice.findMany({
    where,
    include: {
      items: { orderBy: { sortOrder: "asc" } },
      allocations: { include: { payment: true } },
      salesReturns: { include: { items: true }, orderBy: { createdAt: "desc" } },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return { invoices: maskEstimateCosts(invoices.map(presentInvoice), actor) };
}

export async function listChallans(params: URLSearchParams, actor?: EstimatesActor) {
  const where: any = {};
  const status = str(params.get("status"));
  const customerId = str(params.get("customerId"));
  const q = str(params.get("q") || params.get("search"));
  if (status) where.status = status;
  if (customerId) where.customerId = customerId;
  if (estimatesOwnScoped(actor) || ((params.get("mine") === "1" || params.get("scope") === "mine") && actor?.id))
    where.createdById = actor?.id;
  if (q)
    where.OR = [
      { challanNumber: { contains: q, mode: "insensitive" } },
      { customerName: { contains: q, mode: "insensitive" } },
    ];
  const challans = await db.deliveryChallan.findMany({
    where,
    include: {
      items: { orderBy: { sortOrder: "asc" } },
      sourceInvoice: { select: { id: true, invoiceNumber: true } },
      saleOrder: { select: { id: true, orderNumber: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return { challans: maskEstimateCosts(challans, actor) };
}

export async function listSaleOrders(params: URLSearchParams, actor?: EstimatesActor) {
  const where: any = {};
  const status = str(params.get("status"));
  const customerId = str(params.get("customerId"));
  const q = str(params.get("q") || params.get("search"));
  if (status) where.status = status;
  if (customerId) where.customerId = customerId;
  if (estimatesOwnScoped(actor) || ((params.get("mine") === "1" || params.get("scope") === "mine") && actor?.id))
    where.createdById = actor?.id;
  if (q)
    where.OR = [
      { orderNumber: { contains: q, mode: "insensitive" } },
      { customerName: { contains: q, mode: "insensitive" } },
    ];
  const saleOrders = await db.saleOrder.findMany({
    where,
    include: {
      items: { orderBy: { sortOrder: "asc" } },
      invoices: { select: { id: true, invoiceNumber: true, amount: true, status: true }, orderBy: { createdAt: "desc" } },
      challans: { select: { id: true, challanNumber: true, status: true }, orderBy: { createdAt: "desc" } },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return { saleOrders: maskEstimateCosts(saleOrders, actor) };
}

/** Product picker feed: ledger-derived stock, no cost prices leaked. */
export async function listProducts() {
  const products = await db.product.findMany({
    select: { id: true, sku: true, name: true, unit: true, unitPrice: true, forDirectSale: true, isSerialized: true },
    orderBy: { name: "asc" },
    take: 1000,
  });
  const balances = await InventoryService.ledgerBalances(db, products.map((x: any) => x.id));
  return {
    products: products.map((x: any) => ({ ...x, stockQuantity: balances.get(x.id) ?? 0 })),
  };
}

/** POS hide flag (2026-12-24): AppSetting pos_enabled, absent = hidden.
 *  Nav/page/API guards read this; flipping it back restores POS with data. */
export async function getPosEnabled() {
  const row = await db.appSetting.findUnique({ where: { key: "pos_enabled" } }).catch(() => null);
  return { posEnabled: row?.value === true };
}

export async function setPosEnabled(actor: EstimatesActor, body: any) {
  const enabled = body.enabled === true;
  await db.appSetting.upsert({
    where: { key: "pos_enabled" },
    create: { key: "pos_enabled", value: enabled, updatedBy: actor.name || actor.id || null },
    update: { value: enabled, updatedBy: actor.name || actor.id || null },
  });
  return { posEnabled: enabled };
}

/** Prefill for Create Estimate from a visit/job (deep link ?jobId=). */
export async function jobPrefill(id: string) {
  if (!id) throw new EstimatesError(400, "id is required for view=job-prefill.");
  const job = await db.job.findUnique({
    where: { id },
    include: {
      items: true,
      customer: { select: { id: true, name: true, addressText: true } },
    },
  });
  if (!job) throw new EstimatesError(404, "Job not found.");
  return {
    job: {
      id: job.id,
      jobNumber: job.jobNumber,
      customerId: job.customerId,
      customerName: job.customer?.name || "",
      siteAddress: job.customer?.addressText || null,
      items: (job.items || []).map((i: any) => ({
        description: i.description,
        unit: "job",
        quantity: Number(i.quantityPlanned) || 1,
        unitRate: Number(i.unitRate) || 0,
      })),
    },
  };
}

export async function listPayments(params: URLSearchParams, actor?: EstimatesActor) {
  const where: any = {};
  const customerId = str(params.get("customerId"));
  const q = str(params.get("q") || params.get("search"));
  if (customerId) where.customerId = customerId;
  if (estimatesOwnScoped(actor)) where.createdById = actor?.id;
  if (q)
    where.OR = [
      { receiptNumber: { contains: q, mode: "insensitive" } },
      { customerName: { contains: q, mode: "insensitive" } },
    ];
  const payments = await db.customerPayment.findMany({
    where,
    include: {
      allocations: {
        include: { invoice: { select: { id: true, invoiceNumber: true, amount: true, status: true } } },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return { payments };
}

/** detail&id= resolves an estimate first, then invoice, then challan. */
export async function detail(id: string, actor?: EstimatesActor) {
  if (!id) throw new EstimatesError(400, "id is required for view=detail.");
  const estimate = await db.estimate.findUnique({
    where: { id },
    include: {
      items: { orderBy: { sortOrder: "asc" } },
      conversions: { orderBy: { createdAt: "asc" } },
      invoices: { include: { items: true }, orderBy: { createdAt: "desc" } },
      challans: { include: { items: true }, orderBy: { createdAt: "desc" } },
      projects: { select: { id: true, projectNumber: true, name: true, status: true } },
      jobs: { select: { id: true, jobNumber: true, status: true } },
      saleOrders: { include: { items: true }, orderBy: { createdAt: "desc" } },
      sourceJob: { select: { id: true, jobNumber: true, status: true } },
    },
  });
  if (estimate) {
    assertEstimateVisible(actor, estimate.createdById);
    return maskEstimateCosts({
      type: "estimate",
      estimate: { ...presentEstimate(estimate), invoices: estimate.invoices.map(presentInvoice) },
    }, actor);
  }
  const invoice = await db.invoice.findUnique({
    where: { id },
    include: {
      items: { orderBy: { sortOrder: "asc" } },
      allocations: { include: { payment: true } },
      salesReturns: { include: { items: true }, orderBy: { createdAt: "desc" } },
      saleOrder: { select: { id: true, orderNumber: true } },
    },
  });
  if (invoice) {
    assertEstimateVisible(actor, invoice.createdById);
    return maskEstimateCosts({ type: "invoice", invoice: presentInvoice(invoice) }, actor);
  }
  const saleOrder = await db.saleOrder.findUnique({
    where: { id },
    include: {
      items: { orderBy: { sortOrder: "asc" } },
      invoices: { orderBy: { createdAt: "desc" } },
      challans: { include: { items: true }, orderBy: { createdAt: "desc" } },
    },
  });
  if (saleOrder) {
    assertEstimateVisible(actor, saleOrder.createdById);
    return maskEstimateCosts({ type: "sale_order", saleOrder }, actor);
  }
  const challan = await db.deliveryChallan.findUnique({
    where: { id },
    include: {
      items: { orderBy: { sortOrder: "asc" } },
      sourceInvoice: { select: { id: true, invoiceNumber: true } },
      saleOrder: { select: { id: true, orderNumber: true } },
    },
  });
  if (challan) {
    assertEstimateVisible(actor, challan.createdById);
    return maskEstimateCosts({ type: "challan", challan }, actor);
  }
  throw new EstimatesError(404, "Record not found.");
}

// ---------------------------------------------------------------------------
// Estimate writes
// ---------------------------------------------------------------------------

export async function createEstimate(actor: EstimatesActor, body: any) {
  const kind = str(body.kind) || "estimate";
  if (!ESTIMATE_KINDS.includes(kind))
    throw new EstimatesError(400, `kind must be one of: ${ESTIMATE_KINDS.join(", ")}.`);
  const sourceJobId = str(body.sourceJobId || body.jobId) || null;
  const draft = body.draft === true;
  const hasItems = Array.isArray(body.items) && body.items.length > 0;
  if (!hasItems && !sourceJobId && !draft)
    throw new EstimatesError(400, "At least one item is required.");
  let items = hasItems ? normalizeItems(body.items, { required: true, draft }) : [];
  const validUntil = parseOptionalDate(body.validUntil, "validUntil");

  const idempotencyKey = str(body.idempotencyKey).slice(0, 120) || null;
  const estimate = await txRun(async (tx: any) => {
    // Double-click / retry guard (QA04 D2): same key from same actor
    // returns the first estimate instead of burning a second serial.
    if (idempotencyKey) {
      await tx.$executeRawUnsafe(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        `estimate_create:${actor.id || actor.name}:${idempotencyKey}`
      );
      const existing = await tx.estimate.findFirst({
        where: {
          notes: { contains: `Idempotency-Key: ${idempotencyKey}` },
          ...(actor.id ? { createdById: actor.id } : {}),
        },
        include: { items: { orderBy: { sortOrder: "asc" } } },
        orderBy: { createdAt: "desc" },
      });
      if (existing) return { ...existing, alreadyCreated: true };
    }
    let siteAddress = str(body.siteAddress) || null;
    let notes = str(body.notes) || null;
    let customerIdRaw = body.customerId;
    let customerNameRaw = body.customerName;
    if (sourceJobId) {
      // Estimate/BOQ raised directly from a visit/job: customer, site and
      // (when the caller sent none) lines prefill from the job.
      const job = await tx.job.findUnique({
        where: { id: sourceJobId },
        include: { items: true, customer: { select: { id: true, name: true, addressText: true } } },
      });
      if (!job) throw new EstimatesError(404, "Source job not found.");
      customerIdRaw = customerIdRaw || job.customerId;
      customerNameRaw = customerNameRaw || job.customer?.name;
      siteAddress = siteAddress || job.customer?.addressText || null;
      notes = notes || `Raised from job ${job.jobNumber}`;
      if (!hasItems) {
        items = normalizeItems(
          (job.items || []).map((i: any) => ({
            description: i.description,
            unit: "job",
            quantity: Number(i.quantityPlanned) || 1,
            unitRate: Number(i.unitRate) || 0,
          })),
          { required: !draft, draft }
        );
      }
    }
    await validateProductLines(tx, items);
    const { subtotal, costTotal } = totalsOf(items);
    const dt = discountTaxOf(body, subtotal);
    notes = applyBoqMeta(writeDocMoney(mergeSalesmanReference(notes, body), dt, idempotencyKey), body, items, dt);
    const { customerId, customerName } = await resolveCustomer(
      tx,
      customerIdRaw,
      customerNameRaw,
      { draft }
    );
    const estimateNumber = await nextEstimateNumber(tx);
    return tx.estimate.create({
      data: {
        estimateNumber,
        kind,
        status: "draft",
        customerId,
        customerName,
        siteAddress,
        validUntil,
        notes,
        sourceJobId,
        subtotal,
        costTotal,
        totalAmount: dt.total,
        createdById: actor.id || null,
        createdByName: actor.name || null,
        items: { create: items.map(({ sourceItemId, itemNo, materialRate, labourRate, model, capacity, taxPercent, lineNotes, ...rest }: any) => rest) },
      },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
  });
  return { estimate: presentEstimate(estimate) };
}

/** Edit a DRAFT estimate/BOQ/quotation in place (QA04 D4). Sent or
 *  later documents are locked: cancel + recreate, so approvals and
 *  conversions never point at silently changed lines. */
export async function updateEstimate(actor: EstimatesActor, body: any) {
  const estimate = await txRun(async (tx: any) => {
    const existing = await loadEstimate(tx, body.id || body.estimateId);
    await lockEstimate(tx, existing.id);
    const fresh = await loadEstimate(tx, existing.id);
    assertEstimateVisible(actor, fresh.createdById);
    if (fresh.status !== "draft")
      throw new EstimatesError(
        409,
        `Estimate ${fresh.estimateNumber} is ${fresh.status} and can no longer be edited. Only a draft can be edited; cancel it and create a fresh document if the details changed.`,
        "ESTIMATE_LOCKED"
      );
    const items = body.items !== undefined && body.items !== null
      ? normalizeItems(body.items, { required: body.draft !== true, draft: body.draft === true })
      : snapshotItems(fresh.items, parseBoqMeta(fresh.notes).lines);
    await validateProductLines(tx, items);
    const { subtotal, costTotal } = totalsOf(items);
    // Discount/tax: explicit fields win; absent fields keep the stored
    // amounts re-applied to the (possibly new) subtotal by percent/rate.
    const stored = readDocMoney(fresh.notes);
    const dt = hasDiscountTaxFields(body)
      ? discountTaxOf(body, subtotal)
      : discountTaxOf(
          {
            ...(stored.discountPercent > 0 ? { discountPercent: stored.discountPercent } : {}),
            ...(stored.taxRate > 0 ? { taxRate: stored.taxRate, gstMode: stored.gstMode } : {}),
          },
          subtotal
        );
    const { customerId, customerName } = await resolveCustomer(
      tx,
      body.customerId !== undefined ? body.customerId : fresh.customerId,
      body.customerName !== undefined ? body.customerName : fresh.customerName,
      { draft: body.draft === true }
    );
    const idem = (String(fresh.notes || "").match(/^Idempotency-Key:\s*(.+)$/m) || [])[1]?.trim() || null;
    const notes = applyBoqMeta(
      writeDocMoney(
        mergeSalesmanReference(body.notes !== undefined ? str(body.notes) || null : fresh.notes, body),
        dt,
        idem
      ),
      body, items, dt, fresh.notes
    );
    await tx.estimateItem.deleteMany({ where: { estimateId: fresh.id } });
    return tx.estimate.update({
      where: { id: fresh.id },
      data: {
        customerId,
        customerName,
        siteAddress: body.siteAddress !== undefined ? str(body.siteAddress) || null : fresh.siteAddress,
        validUntil: body.validUntil !== undefined ? parseOptionalDate(body.validUntil, "validUntil") : fresh.validUntil,
        notes,
        subtotal,
        costTotal,
        totalAmount: dt.total,
        items: { create: items.map(({ sourceItemId, itemNo, materialRate, labourRate, model, capacity, taxPercent, lineNotes, ...rest }: any) => rest) },
      },
      include: { items: { orderBy: { sortOrder: "asc" } }, conversions: true },
    });
  });
  return { estimate: presentEstimate(estimate) };
}

/** Delete a DRAFT estimate with no conversions (QA04 D4). Anything
 *  that reached a customer or another document must be cancelled,
 *  never erased. */
export async function deleteEstimate(actor: EstimatesActor, body: any) {
  const result = await txRun(async (tx: any) => {
    const existing = await loadEstimate(tx, body.id || body.estimateId);
    await lockEstimate(tx, existing.id);
    const fresh = await loadEstimate(tx, existing.id);
    assertEstimateVisible(actor, fresh.createdById);
    if (fresh.status !== "draft" || (fresh.conversions || []).length > 0)
      throw new EstimatesError(
        409,
        `Estimate ${fresh.estimateNumber} is ${fresh.status} and cannot be deleted. Only an unconverted draft can be deleted; cancel the document instead.`,
        "ESTIMATE_LOCKED"
      );
    await tx.estimate.delete({ where: { id: fresh.id } });
    return { deleted: true, id: fresh.id, estimateNumber: fresh.estimateNumber };
  });
  return result;
}

export async function updateEstimateStatus(actor: EstimatesActor, body: any) {
  const status = str(body.status);
  if (!ESTIMATE_STATUSES.includes(status) || status === "draft")
    throw new EstimatesError(
      400,
      "status must be one of: sent, approved, rejected, cancelled."
    );
  const estimate = await txRun(async (tx: any) => {
    // H-1: same lock conversions take, BEFORE loading, so cancel vs
    // convert serializes and neither acts on a stale snapshot.
    if (str(body.id)) await lockEstimate(tx, str(body.id));
    const existing = await loadEstimate(tx, body.id);
    // State machine (QA04 D1): rejected / converted / cancelled are
    // terminal; approved may only be cancelled while unconverted
    // (converted status means a target document exists). Same-status
    // repeats are idempotent no-ops.
    const TRANSITIONS: Record<string, string[]> = {
      draft: ["sent", "approved", "rejected", "cancelled"],
      sent: ["approved", "rejected", "cancelled"],
      approved: ["cancelled"],
      rejected: [],
      converted: [],
      cancelled: [],
    };
    if (existing.status !== status && !(TRANSITIONS[existing.status] || []).includes(status))
      throw new EstimatesError(
        409,
        existing.status === "converted"
          ? `Estimate ${existing.estimateNumber} is already converted; it cannot be ${status}. Cancel or reverse the converted document instead.`
          : `Estimate ${existing.estimateNumber} is ${existing.status} and cannot move to ${status}.` +
            (existing.status === "rejected" ? " Create a fresh document if the customer comes back." : ""),
        "INVALID_STATUS_TRANSITION",
        { from: existing.status, to: status }
      );
    if (existing.status === status)
      return presentEstimate(existing);
    if (status === "sent" || status === "approved") assertComplete(existing);
    if (status === "cancelled" && (existing.conversions || []).length > 0)
      throw new EstimatesError(
        409,
        `Estimate ${existing.estimateNumber} already has converted document(s) (${existing.conversions.map((c: any) => c.targetNumber || c.targetType).join(", ")}); it cannot be cancelled. Reverse those documents first.`,
        "ESTIMATE_CONVERTED"
      );
    // Segregation: creator cannot approve/reject own estimate (salesman
    // self-approve hole). Sending/cancelling own draft stays allowed;
    // the route additionally requires estimates.approve for decisions.
    if (
      (status === "approved" || status === "rejected") &&
      actor.role !== "admin" &&
      ((existing.createdById && actor.id && existing.createdById === actor.id) ||
        // Name fallback only for legacy rows with no creator id: a
        // same-name different user must not be blocked (M-2).
        (!existing.createdById && existing.createdByName && actor.name && existing.createdByName === actor.name))
    ) {
      throw new EstimatesError(
        403,
        "Segregation of duties: the estimate creator cannot approve or reject their own estimate. A manager must decide it.",
        "SEGREGATION"
      );
    }
    const warning = status === "approved"
      ? await assertNotExpired(tx, actor, existing, body, "approved")
      : null;
    const updated = await tx.estimate.update({
      where: { id: existing.id },
      data: { status },
      include: { items: { orderBy: { sortOrder: "asc" } }, conversions: true },
    });
    return { estimate: presentEstimate(updated), ...(warning ? { warning } : {}) };
  });
  return estimate;
}

// ---------------------------------------------------------------------------
// Conversions
// ---------------------------------------------------------------------------

export async function convertToProject(actor: EstimatesActor, body: any) {
  // generateProjectCode() scans outside the tx (existing util, no tx
  // param), so retry the whole conversion on a number clash — the
  // same pattern as create_warranty_job in projects/flow.
  let lastErr: any = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const projectNumber = await generateProjectCode();
    try {
      let warning: string | null = null;
      const project = await txRun(async (tx: any) => {
        await lockEstimate(tx, str(body.id));
        const estimate = await loadEstimate(tx, body.id);
        assertConvertible(estimate);
        warning = await assertNotExpired(tx, actor, estimate, body, "converted to a project");

        const existing = await tx.project.findUnique({
          where: { estimateId: estimate.id },
        });
        if (existing)
          throw new EstimatesError(
            409,
            `Estimate ${estimate.estimateNumber} already converted to project ${existing.projectNumber}.`,
            "ALREADY_CONVERTED",
            { projectId: existing.id, projectNumber: existing.projectNumber }
          );

        await assertNoOtherConversion(tx, estimate, ["project"]);
        const customerId = str(body.customerId) || estimate.customerId;
        if (!customerId)
          throw new EstimatesError(
            400,
            "This estimate has no linked customer; pass customerId to convert it to a project."
          );
        const customer = await tx.customer.findUnique({
          where: { id: customerId },
          select: { id: true, name: true },
        });
        if (!customer) throw new EstimatesError(400, "Customer not found for customerId.");

        const items = snapshotItems(estimate.items);
        const created = await tx.project.create({
          data: {
            projectNumber,
            name:
              str(body.name) ||
              str(body.title) ||
              `${estimate.kind.toUpperCase()} ${estimate.estimateNumber} - ${customer.name}`,
            customerId: customer.id,
            status: "planning",
            stage: "boq",
            boqStatus: estimate.status === "approved" ? "approved" : "draft",
            contractValue: round2(estimate.totalAmount),
            totalBudget: round2(estimate.costTotal),
            siteAddress: estimate.siteAddress || null,
            scope: visibleNotes(estimate.notes),
            estimateId: estimate.id,
            boqItems: {
              create: items.map((i, idx) => ({
                itemCode: parseBoqMeta(estimate.notes).lines[idx]?.itemNo || `EST-${String(idx + 1).padStart(3, "0")}`,
                description: i.description,
                unit: i.unit,
                plannedQty: i.quantity,
                unitRate: i.unitRate,
                costRate: i.costRate,
                marginPercent:
                  i.costRate > 0
                    ? round2(((i.unitRate - i.costRate) / i.costRate) * 100)
                    : 0,
                category: i.category || "material",
              })),
            },
          },
          include: { boqItems: true },
        });
        await recordConversion(
          tx, actor, estimate.id, "project", created.id,
          created.projectNumber, round2(estimate.totalAmount)
        );
        await tx.estimate.update({
          where: { id: estimate.id },
          data: { status: "converted" },
        });
        return created;
      });
      return { project, ...(warning ? { warning } : {}) };
    } catch (e: any) {
      if (e?.code === "P2002" && attempt < 4) {
        lastErr = e;
        continue;
      }
      throw e;
    }
  }
  throw lastErr || new EstimatesError(409, "Could not allocate a project number. Please retry.");
}

export async function convertToJob(actor: EstimatesActor, body: any) {
  let lastErr: any = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const jobNumber = await generateJobNumber();
    try {
      let warning: string | null = null;
      const job = await txRun(async (tx: any) => {
        await lockEstimate(tx, str(body.id));
        const estimate = await loadEstimate(tx, body.id);
        assertConvertible(estimate);
        warning = await assertNotExpired(tx, actor, estimate, body, "converted to a job");

        if (estimate.sourceJobId) {
          const source = await tx.job.findUnique({ where: { id: estimate.sourceJobId } });
          throw new EstimatesError(
            409,
            `Estimate ${estimate.estimateNumber} was raised from job ${source?.jobNumber || estimate.sourceJobId}; converting it back would duplicate that job.`,
            "ALREADY_CONVERTED",
            { jobId: estimate.sourceJobId, jobNumber: source?.jobNumber || null }
          );
        }
        const existing = await tx.job.findUnique({
          where: { estimateId: estimate.id },
        });
        if (existing)
          throw new EstimatesError(
            409,
            `Estimate ${estimate.estimateNumber} already converted to job ${existing.jobNumber}.`,
            "ALREADY_CONVERTED",
            { jobId: existing.id, jobNumber: existing.jobNumber }
          );

        await assertNoOtherConversion(tx, estimate, ["job"]);
        const customerId = str(body.customerId) || estimate.customerId;
        if (!customerId)
          throw new EstimatesError(
            400,
            "This estimate has no linked customer; pass customerId to convert it to a job."
          );
        const customer = await tx.customer.findUnique({
          where: { id: customerId },
          select: { id: true, name: true },
        });
        if (!customer) throw new EstimatesError(400, "Customer not found for customerId.");

        const items = snapshotItems(estimate.items);
        const created = await tx.job.create({
          data: {
            jobNumber,
            customerId: customer.id,
            estimateId: estimate.id,
            jobType: str(body.jobType) || "Installation & Commissioning",
            remarks: `[Estimate ${estimate.estimateNumber}]${visibleNotes(estimate.notes) ? ` ${visibleNotes(estimate.notes)}` : ""}`,
            discountAmount: readDocMoney(estimate.notes).discountAmount,
            discountReason: readDocMoney(estimate.notes).discountAmount > 0 ? `Discount from estimate ${estimate.estimateNumber}` : null,
            status: "Created",
            assignedTechnicianId: str(body.assignedTechnicianId) || null,
            items: {
              create: items.map((i) => ({
                description: i.description,
                quantityPlanned: i.quantity,
                unitRate: i.unitRate,
              })),
            },
          },
          include: { items: true, customer: { select: { id: true, name: true } } },
        });
        await tx.jobStatusHistory.create({
          data: {
            jobId: created.id,
            fromStatus: "None",
            toStatus: "Created",
            changedBy: actor.name || "Estimates",
            metaJson: JSON.stringify({
              action: "convert_estimate",
              estimateId: estimate.id,
              estimateNumber: estimate.estimateNumber,
            }),
          },
        });
        await recordConversion(
          tx, actor, estimate.id, "job", created.id,
          created.jobNumber, round2(estimate.totalAmount)
        );
        await tx.estimate.update({
          where: { id: estimate.id },
          data: { status: "converted" },
        });
        return created;
      });
      return { job, ...(warning ? { warning } : {}) };
    } catch (e: any) {
      if (e?.code === "P2002" && attempt < 4) {
        lastErr = e;
        continue;
      }
      throw e;
    }
  }
  throw lastErr || new EstimatesError(409, "Could not allocate a job number. Please retry.");
}

export async function convertToInvoice(actor: EstimatesActor, body: any) {
  const dueDate = parseOptionalDate(body.dueDate, "dueDate");
  let warning: string | null = null;
  const invoice = await txRun(async (tx: any) => {
    await lockEstimate(tx, str(body.id));
    const estimate = await loadEstimate(tx, body.id);
    assertConvertible(estimate);
    warning = await assertNotExpired(tx, actor, estimate, body, "converted to an invoice");
    await assertNoOtherConversion(tx, estimate, ["invoice"]);
    // DNR netting (pass3-05 D3): received returns against this
    // estimate's challans reduce billable qty on this door too.
    const dnrChallanIds = await lockChallanReturns(tx, { estimateId: estimate.id });
    const returned = await receivedDnrByKey(tx, dnrChallanIds);
    const alloc = returnedAlloc(estimate.items, returned);
    // Cross-door cap (pass4-04 P1): qty invoiced VIA a challan lives on
    // the challan lines, never on estimateItem.qtyInvoiced (direct door
    // only). Billable must subtract both, or selecting the full line
    // after a partial challan invoice re-deducts the challan qty from
    // stock and invents a phantom discount via the balance trim.
    const viaChallan = await invoicedViaChallan(tx, (estimate.items || []).map((r: any) => r.id));
    const invoicedOf = (r: any) => round2((Number(r.qtyInvoiced) || 0) + (viaChallan.get(r.id) || 0));
    const billableOf = (r: any) =>
      Math.max(0, round2((Number(r.quantity) || 0) - invoicedOf(r) - (alloc.get(r.id) || 0)));

    const total = round2(estimate.totalAmount);
    const prior = await tx.invoice.aggregate({
      where: { estimateId: estimate.id, status: { not: "cancelled" } },
      _sum: { amount: true },
    });
    const alreadyInvoiced = round2(prior._sum.amount || 0);
    const remaining = round2(total - alreadyInvoiced);
    if (remaining <= 0.005)
      throw new EstimatesError(
        409,
        `Estimate ${estimate.estimateNumber} is already fully invoiced (PKR ${alreadyInvoiced.toLocaleString()} of PKR ${total.toLocaleString()}).`,
        "ALREADY_INVOICED"
      );
    // Partial invoicing is line-quantity based (2026-12-24): body.items
    // [{sourceItemId, quantity}] caps cumulatively per line and the
    // invoice snapshots exactly those lines, so stock deduction
    // quantities are never guesswork. Amount-only partial stays allowed
    // for free-text estimates with no product lines.
    const selected = selectLines(estimate.items, body.items, "qtyInvoiced", "invoice");
    const docMoney = readDocMoney(estimate.notes);
    const grossTotal = round2(estimate.subtotal) || totalsOf(snapshotItems(estimate.items)).subtotal;
    let amount: number;
    let invoiceItems: NormalizedItem[] | undefined;
    let dt: DiscountTax;
    const completing = selected
      ? (estimate.items || []).every((r: any) =>
          invoicedOf(r) +
            selected.filter((i) => i.sourceItemId === r.id).reduce((a, i) => a + i.quantity, 0) +
            (alloc.get(r.id) || 0) >= (Number(r.quantity) || 0) - 0.0001)
      : true;
    if (selected) {
      assertSelectionWithin(estimate.items, selected, billableOf, "invoice");
      invoiceItems = selected;
      dt = proportionalDiscountTax(docMoney, totalsOf(selected).subtotal, grossTotal);
      amount = dt.total;
      if (!(amount > 0) && body.amount === undefined)
        throw new EstimatesError(400, "Selected lines total zero; pass amount explicitly for a zero-rate invoice.");
      if (body.amount !== undefined && body.amount !== null && body.amount !== "") {
        const explicit = requirePositiveAmount(body.amount);
        // Final part: explicit uninvoiced balance is accepted even
        // when per-part rounding made the line slice a cent or two
        // higher (pass3-04 D1 repro: amount 35.39 vs slice 35.41).
        if (Math.abs(explicit - amount) > 0.01 && !(completing && Math.abs(explicit - remaining) <= 0.01))
          throw new EstimatesError(400, `Invoice amount PKR ${explicit.toLocaleString()} does not match the selected lines after discount/tax (PKR ${amount.toLocaleString()}). Omit amount to bill the selected lines.`);
        amount = explicit;
        if (docMoney.discountAmount === 0 && docMoney.taxAmount === 0)
          dt = { ...dt, subtotal: amount, total: amount };
      }
      // Rounding cap: completing the document bills at most the
      // uninvoiced balance, trimming the tax/discount slice — but only
      // for a rounding-sized gap (<= PKR 0.10). A larger gap means qty
      // was already billed through another door; trimming it would
      // deduct full qty for partial money (pass4-04 P1).
      if (completing && amount > remaining + 0.10) {
        throw new EstimatesError(
          409,
          `Selected lines total PKR ${amount.toLocaleString()} but only PKR ${remaining.toLocaleString()} remains uninvoiced on estimate ${estimate.estimateNumber} (part was already invoiced, e.g. via a delivery challan). Select only the remaining quantity.`,
          "QTY_EXCEEDS_ORDERED"
        );
      }
      if (completing && amount > remaining) {
        amount = remaining;
        dt = trimDt(dt, amount);
      } else if (Math.abs(dt.total - amount) > 0.001) {
        dt = trimDt(dt, amount);
      }
    } else {
      const remainingItemLines = (estimate.items || [])
        .filter((r: any) => billableOf(r) > 0.0001)
        .map((r: any) => lineFromRow(r, billableOf(r)));
      const grossRemaining = totalsOf(remainingItemLines).subtotal;
      dt = proportionalDiscountTax(docMoney, grossRemaining, grossTotal);
      const hasReturned = [...alloc.values()].some((v) => v > 0);
      amount =
        body.amount === undefined || body.amount === null || body.amount === ""
          ? hasReturned ? dt.total : remaining
          : requirePositiveAmount(body.amount);
      if (hasReturned && amount > dt.total + 0.01)
        throw new EstimatesError(
          409,
          `Invoice amount PKR ${amount.toLocaleString()} exceeds the net billable PKR ${dt.total.toLocaleString()} on estimate ${estimate.estimateNumber} after received delivery-note returns. Returned goods are not billed.`,
          "QTY_EXCEEDS_ORDERED"
        );
      if (amount < (hasReturned ? dt.total : remaining) - 0.01 && (estimate.items || []).some((i: any) => i.productId))
        throw new EstimatesError(
          400,
          "This estimate has product lines: a partial invoice needs line quantities (items: [{sourceItemId, quantity}]) so stock deducts correctly."
        );
      // Full-remaining invoice snapshots lines (net of DNR returns);
      // rounding drift between slice and balance trims the slice,
      // never drops the lines/stock deduction (pass3-04 D1).
      invoiceItems =
        Math.abs(dt.total - amount) <= 0.10 || (body.amount === undefined || body.amount === null || body.amount === "")
          ? remainingItemLines
          : undefined;
      if (invoiceItems && Math.abs(dt.total - amount) > 0.001) dt = trimDt(dt, amount);
      if (!invoiceItems && (docMoney.discountAmount > 0 || docMoney.taxAmount > 0) && total > 0) {
        const ratio = amount / total;
        dt = {
          subtotal: round2(grossTotal * ratio),
          discountAmount: round2(docMoney.discountAmount * ratio),
          discountPercent: docMoney.discountPercent,
          taxRate: docMoney.taxRate,
          taxAmount: round2(docMoney.taxAmount * ratio),
          taxApplied: docMoney.taxAmount > 0,
          gstMode: docMoney.gstMode,
          total: amount,
        };
        dt.subtotal = round2(amount + dt.discountAmount - dt.taxAmount);
      } else if (!invoiceItems) {
        dt = { subtotal: amount, discountAmount: 0, discountPercent: 0, taxRate: 0, taxAmount: 0, taxApplied: false, gstMode: "none", total: amount };
      }
    }
    if (amount > remaining + 0.01)
      throw new EstimatesError(
        400,
        `Invoice amount PKR ${amount.toLocaleString()} exceeds the uninvoiced balance PKR ${remaining.toLocaleString()} on estimate ${estimate.estimateNumber}.`
      );
    const created = await createInvoiceInTx(tx, actor, {
      customerId: estimate.customerId,
      customerName: estimate.customerName,
      amount,
      sourceType: "estimate",
      estimateId: estimate.id,
      description:
        str(body.description) || `Against ${estimate.kind} ${estimate.estimateNumber}`,
      dueDate,
      items: invoiceItems,
      subtotal: dt.subtotal,
      discountAmount: dt.discountAmount,
      taxAmount: dt.taxAmount,
      taxRate: dt.taxRate,
      taxInclusive: dt.gstMode === "inclusive",
      memoLabel: `Estimate ${estimate.estimateNumber} invoice`,
    });
    if (invoiceItems) await incrementLineCounters(tx, "estimateItem", invoiceItems, "qtyInvoiced");
    await recordConversion(
      tx, actor, estimate.id, "invoice", created.id, created.invoiceNumber, amount
    );
    const billableExhausted = (estimate.items || []).length > 0 && (estimate.items || []).every((r: any) => {
      const used = (invoiceItems || []).filter((i) => i.sourceItemId === r.id).reduce((a, i) => a + i.quantity, 0);
      return invoicedOf(r) + used + (alloc.get(r.id) || 0) >= (Number(r.quantity) || 0) - 0.0001;
    });
    if (round2(alreadyInvoiced + amount) >= total - 0.01 || billableExhausted) {
      await tx.estimate.update({
        where: { id: estimate.id },
        data: { status: "converted" },
      });
    }
    return created;
  });
  return { invoice: presentInvoice(invoice), ...(warning ? { warning } : {}) };
}

// ---------------------------------------------------------------------------
// Delivery challans
// ---------------------------------------------------------------------------

export async function createChallan(actor: EstimatesActor, body: any) {
  let warning: string | null = null;
  const challan = await txRun(async (tx: any) => {
    let estimate: any = null;
    const estimateId = str(body.estimateId) || null;
    if (estimateId) {
      await lockEstimate(tx, estimateId);
      estimate = await loadEstimate(tx, estimateId);
      assertConvertible(estimate);
      warning = await assertNotExpired(tx, actor, estimate, body, "converted to a delivery challan");
      await assertNoOtherConversion(tx, estimate, ["invoice"]);
    }

    // Against an estimate, challan lines are capped per line by
    // qtyDelivered (2026-12-24): N full-value challans can no longer
    // over-deliver / over-bill one estimate. A selection uses
    // [{sourceItemId, quantity}]; no selection delivers what remains.
    let items: NormalizedItem[];
    if (estimate) {
      // Deliverable cap counts BOTH counters (pass3-05 D2 sibling):
      // qty - delivered - invoiced-not-delivered. Goods invoiced
      // direct (never delivered) deliver via invoice_to_challan, not
      // a second estimate challan; goods invoiced via a challan are
      // already in qtyDelivered and must not double-count.
      const viaChallan = await invoicedViaChallan(tx, (estimate.items || []).map((r: any) => r.id));
      const deliverableOf = (r: any) =>
        Math.max(0, round2((Number(r.quantity) || 0) - (Number(r.qtyDelivered) || 0) -
          Math.max(0, (Number(r.qtyInvoiced) || 0) - (viaChallan.get(r.id) || 0))));
      const selected = selectLines(estimate.items, body.items, "qtyDelivered", "deliver");
      if (selected) assertSelectionWithin(estimate.items, selected, deliverableOf, "deliver");
      items = selected || (estimate.items || [])
        .filter((r: any) => deliverableOf(r) > 0.0001)
        .map((r: any) => lineFromRow(r, deliverableOf(r)));
      if (items.length === 0)
        throw new EstimatesError(409, `Estimate ${estimate.estimateNumber} is already fully delivered/invoiced; nothing remains to deliver.`, "ALREADY_DELIVERED");
    } else {
      items = normalizeItems(body.items, { required: true });
    }
    if (items.length === 0)
      throw new EstimatesError(400, "At least one item is required.");
    await validateProductLines(tx, items);
    const { subtotal: grossSubtotal } = totalsOf(items);
    // Challan total is the net (discount/tax) value of the delivered
    // slice; lines stay gross. Direct challans accept discount/tax fields.
    const dt = estimate
      ? proportionalDiscountTax(readDocMoney(estimate.notes), grossSubtotal, round2(estimate.subtotal) || grossSubtotal)
      : discountTaxOf(body, grossSubtotal);
    const subtotal = dt.total;

    const { customerId, customerName } = await resolveCustomer(
      tx,
      body.customerId || estimate?.customerId,
      body.customerName || estimate?.customerName
    );
    const challanNumber = await nextChallanNumber(tx);
    const created = await tx.deliveryChallan.create({
      data: {
        challanNumber,
        estimateId: estimate?.id || null,
        customerId,
        customerName,
        siteAddress: str(body.siteAddress) || estimate?.siteAddress || null,
        status: "issued",
        notes: writeDocMoney(str(body.notes) || estimate?.notes || null, dt),
        deliveryDate: parseOptionalDate(body.deliveryDate, "deliveryDate"),
        totalAmount: subtotal,
        createdById: actor.id || null,
        createdByName: actor.name || null,
        items: {
          create: items.map((i) => ({
            productId: i.productId || null,
            sourceItemId: i.sourceItemId || null,
            description: i.description,
            unit: i.unit,
            quantity: i.quantity,
            unitRate: i.unitRate,
            amount: i.amount,
            category: i.category,
            section: i.section,
            sortOrder: i.sortOrder,
          })),
        },
      },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
    if (estimate) {
      await incrementLineCounters(tx, "estimateItem", items, "qtyDelivered");
      await recordConversion(
        tx, actor, estimate.id, "challan", created.id, created.challanNumber, subtotal
      );
    }
    return created;
  });
  return { challan, ...(warning ? { warning } : {}) };
}

export async function challanToInvoice(actor: EstimatesActor, body: any) {
  const challanId = str(body.challanId || body.id);
  if (!challanId) throw new EstimatesError(400, "challanId is required.");
  const dueDate = parseOptionalDate(body.dueDate, "dueDate");

  // Snapshot ONLY to choose lock keys; all decisions re-read under lock.
  const pre = await db.deliveryChallan.findUnique({
    where: { id: challanId },
    select: { estimateId: true, saleOrderId: true },
  }).catch(() => null);
  const invoice = await txRun(async (tx: any) => {
    if (pre?.estimateId) await lockEstimate(tx, pre.estimateId);
    await lockKey(tx, `challan_invoice:${challanId}`);
    if (pre?.saleOrderId) await lockKey(tx, `sale_order:${pre.saleOrderId}`);
    const challan = await tx.deliveryChallan.findUnique({
      where: { id: challanId },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
    if (!challan) throw new EstimatesError(404, "Delivery challan not found.");
    if (challan.status === "cancelled")
      throw new EstimatesError(409, `Challan ${challan.challanNumber} is cancelled.`);
    if (challan.sourceInvoiceId)
      throw new EstimatesError(
        409,
        `Challan ${challan.challanNumber} was raised from an invoice that already deducted stock; it cannot be invoiced again.`,
        "ALREADY_INVOICED",
        { invoiceId: challan.sourceInvoiceId }
      );
    // invoiceId is set only once the challan is FULLY invoiced, so partial
    // challan invoices can repeat until the line caps are exhausted.
    const existing = challan.invoiceId
      ? await tx.invoice.findUnique({ where: { id: challan.invoiceId } })
      : null;
    if (existing)
      throw new EstimatesError(
        409,
        `Challan ${challan.challanNumber} already invoiced as ${existing.invoiceNumber}.`,
        "ALREADY_INVOICED",
        { invoiceId: existing.id, invoiceNumber: existing.invoiceNumber }
      );

    if (challan.estimateId) {
      const est = await tx.estimate.findUnique({ where: { id: challan.estimateId }, select: { id: true, estimateNumber: true } });
      if (est) await assertNoOtherConversion(tx, est, ["invoice", "sale_order"]);
    }
    // DNR netting (pass3-05 D3): lock the return aggregate, then
    // received returns net out of billable qty. Returned goods were
    // never deducted (invoice is the deduction point), so invoicing
    // the net qty deducts/bills exactly what the customer kept.
    await lockKey(tx, `challan_return:${challan.id}`);
    const returned = await receivedDnrByKey(tx, [challan.id]);
    const alloc = returnedAlloc(challan.items, returned);
    const billableOf = (r: any) =>
      Math.max(0, round2((Number(r.quantity) || 0) - (Number(r.qtyInvoiced) || 0) - (alloc.get(r.id) || 0)));
    const priorChallan = await tx.invoice.aggregate({
      where: { challanId: challan.id, status: { not: "cancelled" } },
      _sum: { amount: true },
    });
    const remainingChallan = round2(round2(challan.totalAmount) - round2(priorChallan._sum.amount || 0));
    const selected = selectLines(challan.items, body.items, "qtyInvoiced", "invoice");
    if (selected) assertSelectionWithin(challan.items, selected, billableOf, "invoice");
    // Discount/tax slice stored on the challan (from its estimate or
    // direct-challan fields); explicit body fields override on a
    // challan that carries none.
    const challanGross = totalsOf(snapshotItems(challan.items)).subtotal;
    let docMoney = readDocMoney(challan.notes);
    if (docMoney.discountAmount === 0 && docMoney.taxAmount === 0 && hasDiscountTaxFields(body)) {
      const explicit = discountTaxOf(body, challanGross);
      docMoney = { discountAmount: explicit.discountAmount, discountPercent: explicit.discountPercent, taxRate: explicit.taxRate, taxAmount: explicit.taxAmount, gstMode: explicit.gstMode };
    }
    let amount: number;
    let invoiceItems: NormalizedItem[] | undefined;
    let dt: DiscountTax;
    const completingChallan = selected
      ? (challan.items || []).every((r: any) =>
          (Number(r.qtyInvoiced) || 0) +
            selected.filter((i) => i.sourceItemId === r.id).reduce((a, i) => a + i.quantity, 0) +
            (alloc.get(r.id) || 0) >= (Number(r.quantity) || 0) - 0.0001)
      : true;
    if (selected) {
      invoiceItems = selected;
      dt = proportionalDiscountTax(docMoney, totalsOf(selected).subtotal, challanGross);
      amount = dt.total;
      if (body.amount !== undefined && body.amount !== null && body.amount !== "") {
        const explicit = requirePositiveAmount(body.amount);
        if (Math.abs(explicit - amount) > 0.01 && !(completingChallan && Math.abs(explicit - remainingChallan) <= 0.01))
          throw new EstimatesError(400, `Invoice amount PKR ${explicit.toLocaleString()} does not match the selected lines after discount/tax (PKR ${amount.toLocaleString()}). Omit amount to bill the selected lines.`);
        amount = explicit;
        if (docMoney.discountAmount === 0 && docMoney.taxAmount === 0) dt = { ...dt, subtotal: amount, total: amount };
      }
      if (completingChallan && amount > remainingChallan + 0.10 && remainingChallan > 0) {
        throw new EstimatesError(
          409,
          `Selected lines total PKR ${amount.toLocaleString()} but only PKR ${remainingChallan.toLocaleString()} remains uninvoiced on challan ${challan.challanNumber}. Select only the remaining quantity.`,
          "QTY_EXCEEDS_ORDERED"
        );
      }
      if (completingChallan && amount > remainingChallan && remainingChallan > 0) {
        amount = remainingChallan;
        dt = trimDt(dt, amount);
      } else if (Math.abs(dt.total - amount) > 0.001) dt = trimDt(dt, amount);
    } else {
      const remainingItemLines = (challan.items || [])
        .filter((r: any) => billableOf(r) > 0.0001)
        .map((r: any) => lineFromRow(r, billableOf(r)));
      dt = proportionalDiscountTax(docMoney, totalsOf(remainingItemLines).subtotal, challanGross);
      amount =
        body.amount === undefined || body.amount === null || body.amount === ""
          ? dt.total
          : requirePositiveAmount(body.amount);
      if (amount > round2(challan.totalAmount) + 0.01 && Math.abs(dt.total - round2(challan.totalAmount)) <= 0.01)
        throw new EstimatesError(
          400,
          `Invoice amount PKR ${amount.toLocaleString()} exceeds challan ${challan.challanNumber} total PKR ${round2(challan.totalAmount).toLocaleString()}.`
        );
      if (amount < dt.total - 0.01 && (challan.items || []).some((i: any) => i.productId))
        throw new EstimatesError(
          400,
          "This challan has product lines: a partial invoice needs line quantities (items: [{sourceItemId, quantity}]) so stock deducts correctly."
        );
      if ((challan.items || []).length > 0 && amount > dt.total + 0.01)
        throw new EstimatesError(
          409,
          `Invoice amount PKR ${amount.toLocaleString()} exceeds the uninvoiced remainder PKR ${dt.total.toLocaleString()} on challan ${challan.challanNumber}.`,
          "ALREADY_INVOICED"
        );
      invoiceItems =
        Math.abs(dt.total - amount) <= 0.10 || body.amount === undefined || body.amount === null || body.amount === ""
          ? remainingItemLines
          : undefined;
      if (invoiceItems && Math.abs(dt.total - amount) > 0.001) dt = trimDt(dt, amount);
      if (!invoiceItems) dt = { subtotal: amount, discountAmount: 0, discountPercent: 0, taxRate: 0, taxAmount: 0, taxApplied: false, gstMode: "none", total: amount };
    }
    if (!(amount > 0))
      throw new EstimatesError(409, `Challan ${challan.challanNumber} is already fully invoiced (net of received delivery-note returns).`, "ALREADY_INVOICED");
    // Counter caps: this challan must not push estimate / sale-order
    // invoiced qty past ordered, whichever door billed first.
    if (invoiceItems && challan.saleOrderId) {
      const so = await tx.saleOrder.findUnique({ where: { id: challan.saleOrderId }, include: { items: true } });
      for (const ci of challan.items || []) {
        if (!ci.sourceItemId) continue;
        const used = invoiceItems.filter((i) => i.sourceItemId === ci.id).reduce((a, i) => a + i.quantity, 0);
        const soItem = (so?.items || []).find((x: any) => x.id === ci.sourceItemId);
        if (soItem && used > 0 && (Number(soItem.qtyInvoiced) || 0) + used > (Number(soItem.quantity) || 0) + 0.0001)
          throw new EstimatesError(409, `Sale order line "${soItem.description}" is already fully invoiced (${soItem.qtyInvoiced}/${soItem.quantity}); this challan cannot bill it again.`, "ALREADY_INVOICED");
      }
    }
    if (invoiceItems && challan.estimateId && !challan.saleOrderId) {
      // Estimate-line qty cap (pass4-04 P1 sibling): direct-door
      // invoiced qty + qty invoiced via any challan + this selection
      // must not exceed the ordered line qty.
      const estItems = await tx.estimateItem.findMany({
        where: { estimateId: challan.estimateId },
        select: { id: true, description: true, quantity: true, qtyInvoiced: true },
      }).catch(() => []);
      const via = await invoicedViaChallan(tx, estItems.map((r: any) => r.id));
      for (const ci of challan.items || []) {
        if (!ci.sourceItemId) continue;
        const used = invoiceItems.filter((i) => i.sourceItemId === ci.id).reduce((a, i) => a + i.quantity, 0);
        const estItem = estItems.find((x: any) => x.id === ci.sourceItemId);
        if (estItem && used > 0 &&
            (Number(estItem.qtyInvoiced) || 0) + (via.get(estItem.id) || 0) + used > (Number(estItem.quantity) || 0) + 0.0001)
          throw new EstimatesError(409, `Estimate line "${estItem.description}" is already fully invoiced (${round2((Number(estItem.qtyInvoiced) || 0) + (via.get(estItem.id) || 0))}/${estItem.quantity}); this challan cannot bill it again.`, "ALREADY_INVOICED");
      }
    }
    if (challan.estimateId) {
      const estimate = await tx.estimate.findUnique({ where: { id: challan.estimateId } });
      if (estimate) {
        // Rounding trim against the estimate balance before the cap.
        const priorEst = await tx.invoice.aggregate({
          where: { estimateId: estimate.id, status: { not: "cancelled" } }, _sum: { amount: true },
        });
        const estRemaining = round2(round2(estimate.totalAmount) - round2(priorEst._sum.amount || 0));
        if (amount > estRemaining && amount - estRemaining <= 0.10 && estRemaining > 0) {
          amount = estRemaining;
          dt = trimDt(dt, amount);
        }
        await assertEstimateInvoiceCap(tx, estimate, amount);
      }
    }
    const created = await createInvoiceInTx(tx, actor, {
      customerId: challan.customerId,
      customerName: challan.customerName,
      amount,
      sourceType: "challan",
      estimateId: challan.estimateId || null,
      challanId: challan.id,
      saleOrderId: challan.saleOrderId || null,
      description:
        str(body.description) || `Against delivery challan ${challan.challanNumber}`,
      dueDate,
      items: invoiceItems,
      subtotal: dt.subtotal,
      discountAmount: dt.discountAmount,
      taxAmount: dt.taxAmount,
      taxRate: dt.taxRate,
      taxInclusive: dt.gstMode === "inclusive",
      memoLabel: `Challan ${challan.challanNumber} invoice`,
    });
    if (invoiceItems) {
      await incrementLineCounters(tx, "deliveryChallanItem", invoiceItems, "qtyInvoiced");
      // Keep the sale-order counters honest when the challan came from one:
      // challan item.sourceItemId is the sale-order item id.
      if (challan.saleOrderId) {
        const soItems = (challan.items || [])
          .filter((ci: any) => ci.sourceItemId)
          .map((ci: any) => {
            const used = (invoiceItems || [])
              .filter((i) => i.sourceItemId === ci.id)
              .reduce((sum, i) => sum + i.quantity, 0);
            return used > 0 ? { ...lineFromRow(ci, used), sourceItemId: ci.sourceItemId } : null;
          })
          .filter(Boolean) as NormalizedItem[];
        await incrementLineCounters(tx, "saleOrderItem", soItems, "qtyInvoiced");
        await recomputeSaleOrderStatus(tx, challan.saleOrderId);
      }
    }
    const fullyInvoiced = (challan.items || []).every((ci: any) => {
      const used = (invoiceItems || [])
        .filter((i) => i.sourceItemId === ci.id)
        .reduce((sum, i) => sum + i.quantity, 0);
      return (Number(ci.qtyInvoiced) || 0) + used + (alloc.get(ci.id) || 0) >= (Number(ci.quantity) || 0) - 0.0001;
    });
    await tx.deliveryChallan.update({
      where: { id: challan.id },
      data: fullyInvoiced
        ? { status: "invoiced", invoiceId: created.id }
        : { invoiceId: challan.invoiceId || null },
    });
    if (challan.estimateId) {
      await recordConversion(
        tx, actor, challan.estimateId, "invoice", created.id,
        created.invoiceNumber, amount
      );
    }
    return created;
  });
  return { invoice: presentInvoice(invoice) };
}

// ---------------------------------------------------------------------------
// Direct / project / job invoices (same Invoice table + series)
// ---------------------------------------------------------------------------

export async function createInvoiceDirect(actor: EstimatesActor, body: any) {
  const dueDate = parseOptionalDate(body.dueDate, "dueDate");
  const items =
    body.items !== undefined && body.items !== null
      ? normalizeItems(body.items, { required: true })
      : [];
  const idemKey = str(body.idempotencyKey) || null;
  const invoice = await txRun(async (tx: any) => {
    if (idemKey) {
      await lockKey(tx, `direct_invoice:${idemKey}`);
      const prior = await tx.journalEntry.findUnique({
        where: { idempotencyKey: `direct_invoice:${idemKey}` },
        select: { refId: true },
      });
      if (prior?.refId) {
        const existing = await tx.invoice.findUnique({
          where: { id: prior.refId },
          include: { items: { orderBy: { sortOrder: "asc" } } },
        });
        if (existing) return existing;
      }
    }
    await validateProductLines(tx, items);
    const { customerId, customerName } = await resolveCustomer(
      tx,
      body.customerId,
      body.customerName
    );
    if (items.length > 0) assertAmountEqualsLines(body, totalsOf(items).subtotal, "direct invoice");
    const gross =
      items.length > 0
        ? totalsOf(items).subtotal
        : requirePositiveAmount(body.amount);
    const dt = discountTaxOf(body, gross);
    const amount = dt.total;
    if (amount <= 0) throw new EstimatesError(400, "Invoice amount must be greater than zero after discount.");
    return createInvoiceInTx(tx, actor, {
      customerId,
      customerName,
      amount,
      sourceType: "direct",
      description: str(body.description) || null,
      dueDate,
      items: items.length > 0 ? items : undefined,
      subtotal: dt.subtotal,
      discountAmount: dt.discountAmount,
      taxAmount: dt.taxAmount,
      taxRate: dt.taxRate,
      taxInclusive: dt.gstMode === "inclusive",
      memoLabel: "Direct invoice",
      idempotencyKey: idemKey ? `direct_invoice:${idemKey}` : null,
    });
  });
  return { invoice: presentInvoice(invoice) };
}

export async function projectInvoice(actor: EstimatesActor, body: any) {
  const projectId = str(body.projectId || body.id);
  if (!projectId) throw new EstimatesError(400, "projectId is required.");
  const amount = requirePositiveAmount(body.amount);
  const description = str(body.description) || "Project completion invoice";
  const dueDate = parseOptionalDate(body.dueDate, "dueDate");

  const invoice = await txRun(async (tx: any) => {
    await lockKey(tx, `project_bill:${projectId}`);
    const project = await tx.project.findUnique({
      where: { id: projectId },
      include: { customer: { select: { id: true, name: true } } },
    });
    if (!project) throw new EstimatesError(404, "Project not found.");

    // Duplicate guard: an identical (project, amount, description)
    // live invoice is a replay/double-click, not a second bill.
    const duplicate = await tx.invoice.findFirst({
      where: {
        projectId,
        amount,
        description,
        status: { not: "cancelled" },
      },
      orderBy: { createdAt: "desc" },
    });
    if (duplicate)
      throw new EstimatesError(
        409,
        `Project ${project.projectNumber} already has invoice ${duplicate.invoiceNumber} for PKR ${amount.toLocaleString()} (${description}).`,
        "ALREADY_INVOICED",
        { invoiceId: duplicate.id, invoiceNumber: duplicate.invoiceNumber }
      );

    const contract = Number(project.contractValue) || 0;
    const alreadyInvoiced = Number(project.invoicedAmount) || 0;
    if (contract > 0 && alreadyInvoiced + amount > contract + 0.01)
      throw new EstimatesError(
        409,
        `Invoice would exceed the contract value: already invoiced PKR ${alreadyInvoiced.toLocaleString()} of PKR ${contract.toLocaleString()} on project ${project.projectNumber}.`,
        "EXCEEDS_CONTRACT"
      );

    const created = await createInvoiceInTx(tx, actor, {
      customerId: project.customerId,
      customerName: project.customer?.name || "Client",
      amount,
      sourceType: "project",
      projectId,
      estimateId: project.estimateId || null,
      description,
      dueDate,
      memoLabel: `Project ${project.projectNumber} invoice`,
      refType: "project_revenue",
    });
    await tx.project.update({
      where: { id: projectId },
      data: { invoicedAmount: { increment: amount } },
    });
    return created;
  });
  return { invoice: presentInvoice(invoice) };
}

const JOB_INVOICEABLE_STATUSES = [
  "CompletedPendingVerification",
  "Finalized",
  "Verified",
];

export async function jobInvoice(actor: EstimatesActor, body: any) {
  const jobId = str(body.jobId || body.id);
  if (!jobId) throw new EstimatesError(400, "jobId is required.");
  const dueDate = parseOptionalDate(body.dueDate, "dueDate");

  const invoice = await txRun(async (tx: any) => {
    // Canonical: same key JobsService finalize takes (H-2 double invoice).
    await lockKey(tx, `job_billing:${jobId}`);
    const job = await tx.job.findUnique({
      where: { id: jobId },
      include: { items: true, customer: { select: { id: true, name: true } } },
    });
    if (!job) throw new EstimatesError(404, "Job not found.");

    // JobsService.finalizeJob already raises the job invoice; never
    // raise a second one for the same job.
    const existing = await tx.invoice.findFirst({
      where: { jobId, status: { not: "cancelled" } },
      orderBy: { createdAt: "desc" },
    });
    if (existing)
      throw new EstimatesError(
        409,
        `Job ${job.jobNumber} already invoiced as ${existing.invoiceNumber}.`,
        "ALREADY_INVOICED",
        { invoiceId: existing.id, invoiceNumber: existing.invoiceNumber }
      );
    const forceReason = str(body.forceReason) || str(body.reason);
    if (!JOB_INVOICEABLE_STATUSES.includes(job.status)) {
      if (!body.force || forceReason.length < 3)
        throw new EstimatesError(
          409,
          `Job ${job.jobNumber} is ${job.status}; only a completed job can be invoiced. Forcing an incomplete job needs force=true and a forceReason.`,
          "JOB_NOT_COMPLETED"
        );
    }

    const gross = round2(
      (job.items || []).reduce(
        (s: number, i: any) =>
          s + (Number(i.quantityActual ?? i.quantityPlanned) || 0) * (Number(i.unitRate) || 0),
        0
      )
    );
    const amount =
      body.amount === undefined || body.amount === null || body.amount === ""
        ? round2(Math.max(0, gross - (Number(job.discountAmount) || 0)))
        : requirePositiveAmount(body.amount);
    if (job.isFoc) {
      // FOC: customer pays 0 — record a zero paid invoice like finalize does.
      return createInvoiceInTx(tx, actor, {
        customerId: job.customerId,
        customerName: job.customer?.name || "Customer",
        amount: 0,
        sourceType: "job",
        jobId,
        estimateId: job.estimateId || null,
        description: str(body.description) || `FOC job ${job.jobNumber}`,
        dueDate,
        memoLabel: `Job ${job.jobNumber} invoice`,
        refType: "job_revenue",
        idempotencyKey: `job_invoice:${jobId}`,
      });
    }
    const billableCap = round2(Math.max(0, gross - (Number(job.discountAmount) || 0)));
    if (billableCap > 0 && amount > billableCap + 0.01)
      throw new EstimatesError(
        400,
        `Invoice amount PKR ${amount.toLocaleString()} exceeds job ${job.jobNumber} billable total PKR ${billableCap.toLocaleString()}. Correct the job items/discount first; amount overrides above the job gross are not accepted.`,
        "AMOUNT_LINES_MISMATCH"
      );
    if (amount <= 0)
      throw new EstimatesError(
        400,
        `Job ${job.jobNumber} has no billable amount (items total PKR ${gross.toLocaleString()}). Pass amount explicitly.`
      );
    return createInvoiceInTx(tx, actor, {
      customerId: job.customerId,
      customerName: job.customer?.name || "Customer",
      amount,
      sourceType: "job",
      jobId,
      estimateId: job.estimateId || null,
      description: str(body.description) || `Against job ${job.jobNumber}`,
      dueDate,
      items: (job.items || []).map((i: any, idx: number) => {
        const qty = Number(i.quantityActual ?? i.quantityPlanned) || 0;
        const rate = Number(i.unitRate) || 0;
        return {
          productId: null,
          sourceItemId: null,
          description: i.description,
          unit: "job",
          quantity: qty,
          unitRate: rate,
          costRate: 0,
          amount: round2(qty * rate),
          costAmount: 0,
          category: null,
          section: null,
          sortOrder: idx,
        };
      }),
      memoLabel: `Job ${job.jobNumber} invoice`,
      refType: "job_revenue",
      idempotencyKey: `job_invoice:${jobId}`,
    });
  });
  return { invoice: presentInvoice(invoice) };
}

// ---------------------------------------------------------------------------
// Customer receipts
// ---------------------------------------------------------------------------

export async function recordPayment(actor: EstimatesActor, body: any) {
  const invoiceId = str(body.invoiceId || body.id);
  if (!invoiceId) throw new EstimatesError(400, "invoiceId is required.");
  const amount = requirePositiveAmount(body.amount);
  // Payment method enum (pass3-05 D6): UI values + known aliases
  // normalised; anything else is a 400, never stored verbatim.
  const METHOD_ALIASES: Record<string, string> = {
    cash: "cash", bank: "bank", bank_transfer: "bank", transfer: "bank",
    card: "card", cheque: "cheque", check: "cheque",
    wallet: "wallet", online: "wallet", jazzcash: "wallet", easypaisa: "wallet",
  };
  const methodRaw = (str(body.method) || "cash").toLowerCase().replace(/[\s-]+/g, "_");
  const method = METHOD_ALIASES[methodRaw];
  if (!method)
    throw new EstimatesError(400, `method must be one of: cash, bank, card, cheque, wallet.`, "INVALID_PAYMENT_METHOD");
  const reference = str(body.reference) || null;
  const receivedAt = parseOptionalDate(body.receivedAt, "receivedAt") || new Date();

  const idemKey = str(body.idempotencyKey) || null;
  const preInvoice = await db.invoice.findUnique({
    where: { id: invoiceId },
    select: { customerId: true },
  }).catch(() => null);
  const result = await txRun(async (tx: any) => {
    // Canonical (H-2): customer_receipt serializes against
    // receiveOnAccount/applyAdvances; invoice_money against returns.
    if (preInvoice?.customerId) await lockKey(tx, `customer_receipt:${preInvoice.customerId}`);
    await lockKey(tx, `invoice_money:${invoiceId}`);
    if (idemKey) {
      const prior = await tx.journalEntry.findUnique({
        where: { idempotencyKey: `customer_payment_idem:${idemKey}` },
        select: { id: true },
      });
      if (prior) {
        const payment = await tx.customerPayment.findFirst({
          where: { journalEntryId: prior.id },
          include: { allocations: true },
        });
        const inv = await tx.invoice.findUnique({
          where: { id: invoiceId },
          include: { items: { orderBy: { sortOrder: "asc" } } },
        });
        if (payment && inv) return { payment, invoice: presentInvoice(inv), duplicate: true };
      }
    }
    const invoice = await tx.invoice.findUnique({ where: { id: invoiceId } });
    if (!invoice) throw new EstimatesError(404, "Invoice not found.");
    if (invoice.status === "cancelled")
      throw new EstimatesError(409, `Invoice ${invoice.invoiceNumber} is cancelled.`);
    if (invoice.status === "paid")
      throw new EstimatesError(
        409,
        `Invoice ${invoice.invoiceNumber} is already paid.`,
        "ALREADY_PAID"
      );

    // Prior receipts may have come through the accounts paths, which
    // post the GL leg but never maintained amountPaid — take the
    // larger of the cache and the GL-derived paid-to-date.
    const glPaid = await CustomerReceiptService.paidToDate(tx, invoice.id).catch(
      () => 0
    );
    const priorPaid = round2(Math.max(Number(invoice.amountPaid) || 0, glPaid));
    const outstanding = round2((Number(invoice.amount) || 0) - priorPaid);
    if (outstanding <= 0.005)
      throw new EstimatesError(
        409,
        `Invoice ${invoice.invoiceNumber} has no outstanding balance.`,
        "ALREADY_PAID"
      );
    // Exact cap (pass3-05 D5): overpaying by even PKR 0.01 refuses;
    // the excess belongs in a customer advance, not this receipt.
    if (amount > outstanding + 0.001)
      throw new EstimatesError(
        400,
        `Payment PKR ${amount.toLocaleString()} exceeds the outstanding PKR ${outstanding.toLocaleString()} on invoice ${invoice.invoiceNumber}. Record the excess as a customer advance instead.`,
        "OVERPAYMENT"
      );

    const receiptNumber = await nextReceiptNumber(tx);
    const payment = await tx.customerPayment.create({
      data: {
        receiptNumber,
        customerId: invoice.customerId || null,
        customerName: invoice.customerName,
        amount,
        method,
        reference,
        notes: str(body.notes) || null,
        receivedAt,
        createdById: actor.id || null,
        createdByName: actor.name || null,
        allocations: { create: [{ invoiceId: invoice.id, amount }] },
      },
      include: { allocations: true },
    });

    // GL: Dr cash/bank/wallet (by method), Cr AR — refType
    // customer_payment against the invoice, exactly like the
    // accounts receipt paths, so paidToDate counts this receipt.
    const receivingAccount = await CustomerReceiptService.receivingAccount(tx, {
      paymentMethod: method,
      receivingAccountCode: str(body.receivingAccountCode) || null,
    });
    const arAccount = await AccountMappingService.resolveAccount({
      transactionType: "customer_payment_receivable",
      prismaClient: tx,
    });
    const party = invoice.customerId
      ? { partyType: "customer", partyId: invoice.customerId }
      : {};
    const entry = await AccountsPostingService.post({
      date: receivedAt,
      memo: `Receipt ${receiptNumber} against invoice ${invoice.invoiceNumber} (${invoice.customerName})`,
      refType: "customer_payment",
      refId: invoice.id,
      idempotencyKey: idemKey ? `customer_payment_idem:${idemKey}` : `customer_payment:${receiptNumber}`,
      postedBy: actor.name || "Estimates",
      actorRole: actor.role,
      lines: [
        { accountId: receivingAccount.id, debit: amount, credit: 0 },
        { accountId: arAccount.id, debit: 0, credit: amount, ...party },
      ],
      tx,
    });
    await tx.customerPayment.update({
      where: { id: payment.id },
      data: { journalEntryId: entry.id },
    });

    if (invoice.customerId) {
      await SubLedgerService.recordCustomerEntry({
        customerId: invoice.customerId,
        entryType: "payment",
        documentNumber: receiptNumber,
        journalEntryId: entry.id,
        debit: 0,
        credit: amount,
        postingDate: receivedAt,
        notes: `Receipt against invoice ${invoice.invoiceNumber}${reference ? ` (ref ${reference})` : ""}`,
        tx,
      });
    }

    const newPaid = round2(priorPaid + amount);
    const updatedInvoice = await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        amountPaid: newPaid,
        balanceDue: round2(Math.max(0, (Number(invoice.amount) || 0) - newPaid)),
        status: newPaid >= (Number(invoice.amount) || 0) - 0.001 ? "paid" : "partially_paid",
      },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
    if (invoice.projectId) {
      await tx.project
        .update({
          where: { id: invoice.projectId },
          data: { paidAmount: { increment: amount } },
        })
        .catch(() => null);
    }

    const freshPayment = await tx.customerPayment.findUnique({
      where: { id: payment.id },
      include: { allocations: true },
    });
    return { payment: freshPayment, invoice: presentInvoice(updatedInvoice) };
  });
  return result;
}

// ---------------------------------------------------------------------------
// Sale orders (2026-12-24): estimate -> sale order -> challan / invoice.
// A sale order never deducts stock and never takes payment.
// ---------------------------------------------------------------------------

export async function convertToSaleOrder(actor: EstimatesActor, body: any) {
  const saleOrder = await txRun(async (tx: any) => {
    await lockEstimate(tx, str(body.id || body.estimateId));
    const estimate = await loadEstimate(tx, body.id || body.estimateId);
    // Existing-SO check before status check (QA P2 2026-12-24): a repeat
    // convert must answer 409 ALREADY_CONVERTED naming the sale order,
    // not a generic not-convertible/500.
    const existing = await tx.saleOrder.findFirst({
      where: { estimateId: estimate.id, status: { not: "cancelled" } },
      orderBy: { createdAt: "desc" },
    });
    if (existing)
      throw new EstimatesError(
        409,
        `Estimate ${estimate.estimateNumber} already has sale order ${existing.orderNumber}. Invoice or deliver against that sale order.`,
        "ALREADY_CONVERTED",
        { saleOrderId: existing.id, orderNumber: existing.orderNumber }
      );
    assertConvertible(estimate);
    const warning = await assertNotExpired(tx, actor, estimate, body, "converted to a sale order");
    await assertNoOtherConversion(tx, estimate, ["sale_order"]);
    const items = snapshotItems(estimate.items);
    await validateProductLines(tx, items);
    const { subtotal, costTotal } = totalsOf(items);
    const orderNumber = await nextSaleOrderNumber(tx);
    const created = await tx.saleOrder.create({
      data: {
        orderNumber,
        estimateId: estimate.id,
        customerId: estimate.customerId,
        customerName: estimate.customerName,
        siteAddress: estimate.siteAddress || null,
        status: "confirmed",
        notes: str(body.notes) || estimate.notes || null,
        subtotal,
        costTotal,
        totalAmount: round2(estimate.totalAmount),
        createdById: actor.id || null,
        createdByName: actor.name || null,
        items: {
          create: items.map((i) => ({
            productId: i.productId || null,
            sourceItemId: i.sourceItemId || null,
            description: i.description,
            unit: i.unit,
            quantity: i.quantity,
            unitRate: i.unitRate,
            costRate: i.costRate,
            amount: i.amount,
            costAmount: i.costAmount,
            category: i.category,
            section: i.section,
            sortOrder: i.sortOrder,
          })),
        },
      },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
    await recordConversion(
      tx, actor, estimate.id, "sale_order", created.id, created.orderNumber, round2(estimate.totalAmount)
    );
    // Converted: direct estimate invoice/challan/project/job doors close so
    // the same money cannot be billed twice; billing flows via the SO.
    await tx.estimate.update({ where: { id: estimate.id }, data: { status: "converted" } });
    return { created, warning };
  });
  return { saleOrder: saleOrder.created, ...(saleOrder.warning ? { warning: saleOrder.warning } : {}) };
}

async function loadSaleOrder(tx: any, id: unknown) {
  const saleOrderId = str(id);
  if (!saleOrderId) throw new EstimatesError(400, "saleOrderId is required.");
  await lockKey(tx, `sale_order:${saleOrderId}`);
  const order = await tx.saleOrder.findUnique({
    where: { id: saleOrderId },
    include: { items: { orderBy: { sortOrder: "asc" } } },
  });
  if (!order) throw new EstimatesError(404, "Sale order not found.");
  if (order.status === "cancelled")
    throw new EstimatesError(409, `Sale order ${order.orderNumber} is cancelled.`);
  return order;
}

export async function saleOrderToInvoice(actor: EstimatesActor, body: any) {
  const dueDate = parseOptionalDate(body.dueDate, "dueDate");
  const pre = await db.saleOrder.findUnique({
    where: { id: str(body.saleOrderId || body.id) },
    select: { estimateId: true },
  }).catch(() => null);
  const invoice = await txRun(async (tx: any) => {
    if (pre?.estimateId) await lockEstimate(tx, pre.estimateId);
    const order = await loadSaleOrder(tx, body.saleOrderId || body.id);
    // DNR netting on this door too (returns against SO challans).
    const dnrChallanIds = await lockChallanReturns(tx, { saleOrderId: order.id });
    const returned = await receivedDnrByKey(tx, dnrChallanIds);
    const alloc = returnedAlloc(order.items, returned);
    const billableOf = (r: any) =>
      Math.max(0, round2((Number(r.quantity) || 0) - (Number(r.qtyInvoiced) || 0) - (alloc.get(r.id) || 0)));
    const selected = selectLines(order.items, body.items, "qtyInvoiced", "invoice");
    if (selected) assertSelectionWithin(order.items, selected, billableOf, "invoice");
    const invoiceItems = selected || (order.items || [])
      .filter((r: any) => billableOf(r) > 0.0001)
      .map((r: any) => lineFromRow(r, billableOf(r)));
    if (invoiceItems.length === 0)
      throw new EstimatesError(409, `Sale order ${order.orderNumber} is already fully invoiced (net of received delivery-note returns).`, "ALREADY_INVOICED");
    let dt = proportionalDiscountTax(
      readDocMoney(order.notes),
      totalsOf(invoiceItems).subtotal,
      round2(order.subtotal) || totalsOf(snapshotItems(order.items)).subtotal
    );
    let amount = dt.total;
    // Uninvoiced balance for the final-part rounding cap.
    const priorSo = await tx.invoice.aggregate({
      where: { saleOrderId: order.id, status: { not: "cancelled" } }, _sum: { amount: true },
    });
    const remainingSo = round2(round2(order.totalAmount) - round2(priorSo._sum.amount || 0));
    const completingSo = (order.items || []).every((r: any) =>
      (Number(r.qtyInvoiced) || 0) +
        invoiceItems.filter((i: NormalizedItem) => i.sourceItemId === r.id).reduce((a: number, i: NormalizedItem) => a + i.quantity, 0) +
        (alloc.get(r.id) || 0) >= (Number(r.quantity) || 0) - 0.0001);
    if (body.amount !== undefined && body.amount !== null && body.amount !== "") {
      const explicit = requirePositiveAmount(body.amount);
      if (Math.abs(explicit - amount) > 0.01 && !(completingSo && Math.abs(explicit - remainingSo) <= 0.01))
        throw new EstimatesError(400, `Invoice amount PKR ${explicit.toLocaleString()} does not match the selected lines after discount/tax (PKR ${amount.toLocaleString()}). Omit amount to bill the selected lines.`);
      amount = explicit;
    }
    if (completingSo && amount > remainingSo + 0.10 && remainingSo > 0) {
      throw new EstimatesError(
        409,
        `Selected lines total PKR ${amount.toLocaleString()} but only PKR ${remainingSo.toLocaleString()} remains uninvoiced on sale order ${order.orderNumber}. Select only the remaining quantity.`,
        "QTY_EXCEEDS_ORDERED"
      );
    }
    if (completingSo && amount > remainingSo && remainingSo > 0) {
      amount = remainingSo;
      dt = trimDt(dt, amount);
    } else if (Math.abs(dt.total - amount) > 0.001) dt = trimDt(dt, amount);
    if (!(amount > 0))
      throw new EstimatesError(400, "Selected lines total zero after discount; nothing to invoice.");
    if (order.estimateId) {
      const estimate = await tx.estimate.findUnique({ where: { id: order.estimateId } });
      if (estimate) await assertEstimateInvoiceCap(tx, estimate, amount);
    }
    const created = await createInvoiceInTx(tx, actor, {
      customerId: order.customerId,
      customerName: order.customerName,
      amount,
      sourceType: "sale_order",
      estimateId: order.estimateId || null,
      saleOrderId: order.id,
      description: str(body.description) || `Against sale order ${order.orderNumber}`,
      dueDate,
      items: invoiceItems,
      subtotal: dt.subtotal,
      discountAmount: dt.discountAmount,
      taxAmount: dt.taxAmount,
      taxRate: dt.taxRate,
      taxInclusive: dt.gstMode === "inclusive",
      memoLabel: `Sale order ${order.orderNumber} invoice`,
    });
    await incrementLineCounters(tx, "saleOrderItem", invoiceItems, "qtyInvoiced");
    await recomputeSaleOrderStatus(tx, order.id);
    if (order.estimateId)
      await recordConversion(tx, actor, order.estimateId, "invoice", created.id, created.invoiceNumber, amount);
    return created;
  });
  return { invoice: presentInvoice(invoice) };
}

export async function saleOrderToChallan(actor: EstimatesActor, body: any) {
  const pre = await db.saleOrder.findUnique({
    where: { id: str(body.saleOrderId || body.id) },
    select: { estimateId: true },
  }).catch(() => null);
  const challan = await txRun(async (tx: any) => {
    if (pre?.estimateId) await lockEstimate(tx, pre.estimateId);
    const order = await loadSaleOrder(tx, body.saleOrderId || body.id);
    // Over-delivery cap (pass3-05 D2): deliverable = ordered -
    // delivered - invoiced-not-delivered. Invoiced via challan is
    // already delivered (no double-count); invoiced direct delivers
    // via invoice_to_challan, never a second SO challan. QA repro:
    // ordered 8, delivered 3, invoiced 8 (3 via challan + 5 direct)
    // -> deliverable 0, +1 challan refuses 409.
    const viaChallan = await invoicedViaChallan(tx, (order.items || []).map((r: any) => r.id));
    const deliverableOf = (r: any) =>
      Math.max(0, round2((Number(r.quantity) || 0) - (Number(r.qtyDelivered) || 0) -
        Math.max(0, (Number(r.qtyInvoiced) || 0) - (viaChallan.get(r.id) || 0))));
    const selected = selectLines(order.items, body.items, "qtyDelivered", "deliver");
    if (selected) assertSelectionWithin(order.items, selected, deliverableOf, "deliver");
    const items: NormalizedItem[] = selected || (order.items || [])
      .filter((r: any) => deliverableOf(r) > 0.0001)
      .map((r: any) => lineFromRow(r, deliverableOf(r)));
    if (items.length === 0)
      throw new EstimatesError(409, `Sale order ${order.orderNumber} is already fully delivered/invoiced; nothing remains to deliver.`, "ALREADY_DELIVERED");
    await validateProductLines(tx, items);
    const { subtotal: grossSubtotal } = totalsOf(items);
    const dt = proportionalDiscountTax(readDocMoney(order.notes), grossSubtotal, round2(order.subtotal) || grossSubtotal);
    const subtotal = dt.total;
    const challanNumber = await nextChallanNumber(tx);
    const created = await tx.deliveryChallan.create({
      data: {
        challanNumber,
        estimateId: order.estimateId || null,
        saleOrderId: order.id,
        customerId: order.customerId,
        customerName: order.customerName,
        siteAddress: str(body.siteAddress) || order.siteAddress || null,
        status: "issued",
        notes: writeDocMoney(str(body.notes) || order.notes || null, dt),
        deliveryDate: parseOptionalDate(body.deliveryDate, "deliveryDate"),
        totalAmount: subtotal,
        stockDeducted: false,
        createdById: actor.id || null,
        createdByName: actor.name || null,
        items: {
          create: items.map((i) => ({
            productId: i.productId || null,
            sourceItemId: i.sourceItemId || null,
            description: i.description,
            unit: i.unit,
            quantity: i.quantity,
            unitRate: i.unitRate,
            amount: i.amount,
            category: i.category,
            section: i.section,
            sortOrder: i.sortOrder,
          })),
        },
      },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
    await incrementLineCounters(tx, "saleOrderItem", items, "qtyDelivered");
    await recomputeSaleOrderStatus(tx, order.id);
    if (order.estimateId)
      await recordConversion(tx, actor, order.estimateId, "challan", created.id, created.challanNumber, subtotal);
    return created;
  });
  return { challan };
}

export async function cancelSaleOrder(actor: EstimatesActor, body: any) {
  const pre = await db.saleOrder.findUnique({
    where: { id: str(body.saleOrderId || body.id) },
    select: { estimateId: true },
  }).catch(() => null);
  const saleOrder = await txRun(async (tx: any) => {
    if (pre?.estimateId) await lockEstimate(tx, pre.estimateId);
    const order = await loadSaleOrder(tx, body.saleOrderId || body.id);
    const invoiced = (order.items || []).some((i: any) => (Number(i.qtyInvoiced) || 0) > 0);
    const delivered = (order.items || []).some((i: any) => (Number(i.qtyDelivered) || 0) > 0);
    if (invoiced || delivered)
      throw new EstimatesError(
        409,
        `Sale order ${order.orderNumber} already has ${invoiced ? "invoices" : "deliveries"} against it and cannot be cancelled.`
      );
    const updated = await tx.saleOrder.update({
      where: { id: order.id },
      data: { status: "cancelled" },
      include: { items: true },
    });
    // Reopen the estimate so it can convert another way.
    if (order.estimateId) {
      const estimate = await tx.estimate.findUnique({ where: { id: order.estimateId } });
      if (estimate && estimate.status === "converted")
        await tx.estimate.update({ where: { id: estimate.id }, data: { status: "approved" } });
    }
    return updated;
  });
  return { saleOrder };
}

// ---------------------------------------------------------------------------
// Delivery challan AFTER invoice: copies invoice lines, never deducts
// (the invoice already did), capped per invoice line by qtyDelivered.
// ---------------------------------------------------------------------------

export async function invoiceToChallan(actor: EstimatesActor, body: any) {
  const invoiceId = str(body.invoiceId || body.id);
  if (!invoiceId) throw new EstimatesError(400, "invoiceId is required.");
  const challan = await txRun(async (tx: any) => {
    await lockKey(tx, `invoice_money:${invoiceId}`);
    await lockKey(tx, `invoice_challan:${invoiceId}`);
    const invoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
    if (!invoice) throw new EstimatesError(404, "Invoice not found.");
    if (invoice.status === "cancelled")
      throw new EstimatesError(409, `Invoice ${invoice.invoiceNumber} is cancelled.`);
    if (!invoice.items || invoice.items.length === 0)
      throw new EstimatesError(
        400,
        `Invoice ${invoice.invoiceNumber} has no line items to deliver against. Raise a challan from its estimate or sale order instead.`
      );
    const selected = selectLines(invoice.items, body.items, "qtyDelivered", "deliver");
    const items = selected || remainingLines(invoice.items, "qtyDelivered");
    if (items.length === 0)
      throw new EstimatesError(409, `Invoice ${invoice.invoiceNumber} is already fully delivered.`, "ALREADY_DELIVERED");
    const { subtotal } = totalsOf(items);
    const challanNumber = await nextChallanNumber(tx);
    const created = await tx.deliveryChallan.create({
      data: {
        challanNumber,
        estimateId: invoice.estimateId || null,
        saleOrderId: invoice.saleOrderId || null,
        sourceInvoiceId: invoice.id,
        customerId: invoice.customerId,
        customerName: invoice.customerName,
        siteAddress: str(body.siteAddress) || null,
        status: "issued",
        notes:
          str(body.notes) ||
          `Delivered against invoice ${invoice.invoiceNumber} (stock already deducted on invoice)`,
        deliveryDate: parseOptionalDate(body.deliveryDate, "deliveryDate"),
        totalAmount: subtotal,
        stockDeducted: false,
        createdById: actor.id || null,
        createdByName: actor.name || null,
        items: {
          create: items.map((i) => ({
            productId: i.productId || null,
            sourceItemId: i.sourceItemId || null,
            description: i.description,
            unit: i.unit,
            quantity: i.quantity,
            unitRate: i.unitRate,
            amount: i.amount,
            category: i.category,
            section: i.section,
            sortOrder: i.sortOrder,
          })),
        },
      },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
    await incrementLineCounters(tx, "invoiceItem", items, "qtyDelivered");
    return created;
  });
  return { challan };
}

// ---------------------------------------------------------------------------
// Returns on invoice, validated against the invoice lines (2026-12-24).
// Restock is capped at qtyDeducted - qtyReturned per line, so phantom
// stock can never come back; price is the invoiced rate, never the
// caller's. Money/stock posting stays in ReturnsService.
// ---------------------------------------------------------------------------

export async function createSalesReturnValidated(actor: EstimatesActor, body: any) {
  const invoiceId = str(body.invoiceId || body.id);
  if (!invoiceId) throw new EstimatesError(400, "invoiceId is required.");
  const reason = str(body.reason);
  if (reason.length < 3) throw new EstimatesError(400, "A reason is required for a return / credit note.");
  if (!Array.isArray(body.lines) || body.lines.length === 0)
    throw new EstimatesError(400, "Add at least one returned line.");

  // H-6: ONE transaction end-to-end — validate, credit-note GL/restock
  // (ReturnsService runs in this tx), return document, counters and
  // balance cache commit or roll back together. Canonical invoice_money
  // lock also serializes against DNR receive / record_payment (H-2).
  return txRun(async (tx: any) => {
      await lockKey(tx, `invoice_money:${invoiceId}`);
      const invoice = await tx.invoice.findUnique({
        where: { id: invoiceId },
        include: { items: { orderBy: { sortOrder: "asc" } } },
      });
      if (!invoice) throw new EstimatesError(404, "Invoice not found.");
      if (invoice.status === "cancelled")
        throw new EstimatesError(409, `Invoice ${invoice.invoiceNumber} is cancelled.`);
      if (!invoice.customerId)
        throw new EstimatesError(
          400,
          `Invoice ${invoice.invoiceNumber} has no linked customer, so a credit note cannot be posted against it.`
        );

      const claimed = new Map<string, number>();
      const validated: {
        invoiceItemId: string | null;
        productId: string | null;
        description: string;
        quantity: number;
        unitPrice: number;
        restock: boolean;
      }[] = [];
      if (invoice.items && invoice.items.length > 0) {
        const byId = new Map<string, any>(invoice.items.map((i: any) => [i.id, i]));
        for (const entry of body.lines as any[]) {
          const itemId = str(entry?.invoiceItemId ?? entry?.sourceItemId ?? entry?.id);
          const item = byId.get(itemId);
          if (!item)
            throw new EstimatesError(400, "Every return line must reference an invoice line (invoiceItemId).");
          const qty = Number(entry?.quantity ?? entry?.qty);
          if (!Number.isFinite(qty) || qty <= 0)
            throw new EstimatesError(400, `Return quantity for "${item.description}" must be greater than zero.`);
          const restock = entry?.restock !== false && Boolean(item.productId);
          const alreadyClaimed = claimed.get(item.id) || 0;
          const returnable = restock
            ? (Number(item.qtyDeducted) || 0) - (Number(item.qtyReturned) || 0)
            : (Number(item.quantity) || 0) - (Number(item.qtyReturned) || 0);
          if (alreadyClaimed + qty > returnable + 0.0001)
            throw new EstimatesError(
              409,
              restock
                ? `Cannot return ${qty} x "${item.description}" to stock: ${Number(item.qtyDeducted) || 0} were deducted on ${invoice.invoiceNumber} and ${Number(item.qtyReturned) || 0} already returned.`
                : `Cannot credit ${qty} x "${item.description}": invoiced ${item.quantity}, already returned ${Number(item.qtyReturned) || 0}.`,
              "RETURN_EXCEEDS_INVOICED"
            );
          claimed.set(item.id, alreadyClaimed + qty);
          validated.push({
            invoiceItemId: item.id,
            productId: item.productId || null,
            description: item.description,
            quantity: qty,
            unitPrice: Number(item.unitRate) || 0,
            restock,
          });
        }
      } else {
        // Legacy invoice with no line snapshot: credit note only, never
        // restock (no deduction trail exists to restock against).
        for (const entry of body.lines as any[]) {
          const qty = Number(entry?.quantity ?? entry?.qty);
          const unitPrice = Number(entry?.unitPrice ?? entry?.unitRate ?? entry?.rate);
          if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(unitPrice) || unitPrice < 0)
            throw new EstimatesError(400, "Each return line needs a quantity and unit price.");
          validated.push({
            invoiceItemId: null,
            productId: null,
            description: str(entry?.description) || "Returned item",
            quantity: qty,
            unitPrice,
            restock: false,
          });
        }
      }

      const result: any = await ReturnsService.createSalesReturn({
        invoiceId: invoice.id,
        lines: validated.map((l) => ({
          productId: l.productId,
          description: l.description,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          restock: l.restock,
        })),
        reason,
        actorName: actor.name || "Estimates",
        idempotencyKey: str(body.idempotencyKey) || null,
        tx,
      });
      if (result.duplicate) {
        const existingDoc = await tx.salesReturn.findFirst({
          where: { invoiceId: invoice.id, journalEntryId: result.journalEntryId },
          include: { items: true },
          orderBy: { createdAt: "desc" },
        });
        if (existingDoc) return { salesReturn: existingDoc, ...result };
      }

      const salesReturn = await (async (tx: any) => {
        for (const l of validated) {
          if (l.invoiceItemId)
            await tx.invoiceItem.update({
              where: { id: l.invoiceItemId },
              data: { qtyReturned: { increment: l.quantity } },
            });
        }
        const returnNumber = await nextSalesReturnNumber(tx);
        const created = await tx.salesReturn.create({
          data: {
            returnNumber,
            invoiceId: invoice.id,
            customerId: invoice.customerId,
            customerName: invoice.customerName,
            status: "posted",
            reason,
            creditNoteNumber: result.creditNoteNumber || null,
            journalEntryId: result.journalEntryId || null,
            netAmount: Number(result.net) || 0,
            taxAmount: Number(result.tax) || 0,
            totalAmount: Number(result.total) || 0,
            createdById: actor.id || null,
            createdByName: actor.name || null,
            items: {
              create: validated.map((l) => ({
                invoiceItemId: l.invoiceItemId,
                productId: l.productId,
                description: l.description,
                quantity: l.quantity,
                unitPrice: l.unitPrice,
                amount: round2(l.quantity * l.unitPrice),
                restocked: l.restock,
              })),
            },
          },
          include: { items: true },
        });
        // Keep the Estimates balance cache in agreement with the GL:
        // the AR portion of the credit note settles balance like a receipt.
        const toAr = round2(Number(result.toAr) || 0);
        if (toAr > 0) {
          const fresh = await tx.invoice.findUnique({ where: { id: invoice.id } });
          const amount = Number(fresh.amount) || 0;
          const newPaid = round2(Math.min(amount, (Number(fresh.amountPaid) || 0) + toAr));
          await tx.invoice.update({
            where: { id: invoice.id },
            data: {
              amountPaid: newPaid,
              balanceDue: round2(Math.max(0, amount - newPaid)),
              status: newPaid >= amount - 0.01 ? "paid" : "partially_paid",
            },
          });
        }
        return created;
      })(tx);
      return { salesReturn, ...result };
  });
}

export async function createEstimateFromJob(actor: EstimatesActor, body: any) {
  return createEstimate(actor, { ...body, sourceJobId: body.sourceJobId || body.jobId || body.id });
}
