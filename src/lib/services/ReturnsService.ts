import { prisma } from "@/lib/prisma";
import { AccountMappingService } from "./AccountMappingService";
import { AccountsPostingService } from "./AccountsPostingService";
import { InventoryService } from "./InventoryService";
import { SubLedgerService } from "./SubLedgerService";
import { CustomerReceiptService } from "./CustomerReceiptService";
import { TaxSettingsService } from "@/lib/tax/TaxSettingsService";
import { findRate, type TaxComponent } from "@/lib/tax/taxConfig";

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Validation/cap refusal with an HTTP status (pass3-05 D8): plain
 *  Errors surfaced as 500 in /api/returns and the estimates door.
 *  Duck-typed status is recognised by estimatesErrorOf as well. */
export class ReturnsError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (m: string) => new ReturnsError(400, m);
const conflict = (m: string) => new ReturnsError(409, m, "RETURN_CONFLICT");
const notFound = (m: string) => new ReturnsError(404, m);

/** Explicit line validation: missing/null quantity or unitPrice is a
 *  400 naming the line, never silently filtered to an empty return. */
function validateReturnLines(raw: ReturnLine[] | undefined): ReturnLine[] {
  if (!Array.isArray(raw) || raw.length === 0)
    throw bad("Add at least one returned line with a quantity and unit price.");
  return raw.map((l: any, i: number) => {
    const qty = l?.quantity === null || l?.quantity === undefined || l?.quantity === "" ? NaN : Number(l.quantity);
    if (!Number.isFinite(qty) || qty <= 0)
      throw bad(`Return line ${i + 1}: quantity must be greater than zero.`);
    const price = l?.unitPrice === null || l?.unitPrice === undefined || l?.unitPrice === "" ? NaN : Number(l.unitPrice);
    if (!Number.isFinite(price) || price < 0)
      throw bad(`Return line ${i + 1}: unitPrice is required and cannot be negative.`);
    return { ...l, quantity: qty, unitPrice: price };
  });
}
const TX = { maxWait: 10000, timeout: 30000 } as const;

export interface ReturnLine {
  /** Warehouse product (needed to put stock back / take it out). */
  productId?: string | null;
  description?: string | null;
  quantity: number;
  /** Sales return: selling price per unit. Purchase return: purchase cost per unit. */
  unitPrice: number;
  /** Sales return only: put the item back into stock (default true when productId is set). */
  restock?: boolean;
}

/**
 * Pure credit-note amounts for a sales return (pass2-05 P1): lines are
 * priced gross, so net AND tax scale by (subtotal - discount)/subtotal.
 * Exported for unit checks; createSalesReturn is the only caller.
 */
export function salesReturnAmounts(
  invoice: {
    invoiceNumber: string;
    amount: number;
    subtotal?: number | null;
    discountAmount?: number | null;
    taxAmount?: number | null;
    taxInclusive?: boolean | null;
  },
  gross: number,
  rate: number,
  hasComponent: boolean
): { net: number; tax: number; total: number; discountScale: number } {
  // P1 (pass2-05): a discounted invoice must credit only the
  // discounted slice. Lines are priced gross, so scale net AND tax by
  // (subtotal - discountAmount) / subtotal — returning every unit of a
  // 1,000 -10% +18% invoice credits 1,062, never 1,180. Subtotal falls
  // back to amount - tax + discount on legacy rows without a subtotal.
  const discountAmount = Math.max(0, Number(invoice.discountAmount) || 0);
  const subtotalBasis =
    Number(invoice.subtotal) > 0
      ? Number(invoice.subtotal)
      : r2((Number(invoice.amount) || 0) - (Number(invoice.taxAmount) || 0) + discountAmount);
  const discountScale =
    discountAmount > 0 && subtotalBasis > 0
      ? Math.min(1, Math.max(0, (subtotalBasis - discountAmount) / subtotalBasis))
      : 1;
  const grossNet = rate > 0 && invoice.taxInclusive ? r2(gross / (1 + rate / 100)) : gross;
  let net = r2(grossNet * discountScale);
  let tax: number;
  if (!(rate > 0) && !(Number(invoice.taxAmount) > 0)) {
    tax = 0;
  } else if (hasComponent) {
    // Split goods/services invoice: the returned part's own rate on
    // the discounted net.
    tax = r2((net * rate) / 100);
  } else if (!invoice.taxInclusive && Number(invoice.taxAmount) > 0 && subtotalBasis > 0) {
    // Proportional slice of the invoice's actual tax (covers an
    // explicit taxAmount that no longer matches taxRate exactly).
    tax = r2((Number(invoice.taxAmount) * gross) / subtotalBasis);
  } else {
    tax = r2((net * rate) / 100);
  }
  let total = r2(net + tax);
  if (!(total > 0)) {
    throw bad(
      discountScale <= 0
        ? `Invoice ${invoice.invoiceNumber} was discounted in full, so a return credits PKR 0. Restock through a delivery note return instead of a credit note.`
        : "Credit note total must be greater than zero."
    );
  }
  return { net, tax, total, discountScale };
}

/**
 * Returns ("Accounts Linking" #6).
 *
 * Sales Return / Credit Note (against a customer invoice):
 *   Dr 41201 Sales Returns (net) + Dr Output Tax / Cr 11201 AR   (excess over what is still owed -> Cr 21105 Advances)
 *   stock back : Dr Inventory / Cr COGS  (at the product's cost)
 *
 * Purchase Return / Debit Note (goods back to a supplier):
 *   Dr 21101 AP / Cr Inventory (stocked goods) or Cr 51106 Purchase Returns (non-stock) + Cr Input Tax
 */
export class ReturnsService {
  static async createSalesReturn(params: {
    invoiceId: string;
    lines: ReturnLine[];
    reason: string;
    actorName: string;
    /** Retry-safe key (module 17 idempotency): a second submit with the same
     *  key returns the original credit note instead of issuing another one
     *  (previously a double-submit created two credit notes up to the cap). */
    idempotencyKey?: string | null;
    /** H-6: run inside the caller's transaction (single-tx sales return). */
    tx?: any;
  }) {
    const lines = validateReturnLines(params.lines);
    if (!params.reason || params.reason.trim().length < 3) throw bad("A reason is required for a credit note.");
    const invoice = await (params.tx || prisma).invoice.findUnique({
      where: { id: params.invoiceId },
      include: {
        items: { select: { amount: true } },
        estimate: { select: { notes: true } },
      },
    });
    if (!invoice) throw notFound("Invoice not found.");
    if (invoice.status === "cancelled") throw conflict(`Invoice ${invoice.invoiceNumber} is cancelled.`);
    if (!invoice.customerId) throw bad(`Invoice ${invoice.invoiceNumber} has no customer.`);

    // Amounts entered at the invoice's own price basis (tax-inclusive invoices: price includes tax).
    const gross = r2(lines.reduce((s, l) => s + Number(l.quantity) * Number(l.unitPrice), 0));
    // Split invoices (services + goods rates): returned items carry the GOODS rate (e.g. GST 18%);
    // a return with no stock item at all is a service credit at the services rate.
    const breakdown = Array.isArray(invoice.taxBreakdown) ? (invoice.taxBreakdown as unknown as TaxComponent[]) : null;
    const isGoodsReturn = lines.some((l) => l.productId) || !breakdown?.some((c) => c.part === "services");
    const component = breakdown?.find((c) => c.part === (isGoodsReturn ? "goods" : "services")) || breakdown?.[0] || null;
    const rate =
      invoice.taxApplied && invoice.taxAmount > 0
        ? component
          ? Number(component.ratePercent) || 0
          : Number(invoice.taxRate) || 0
        : 0;
    // Pass5-01 D1 legacy heal: GST-inclusive estimate invoices raised
    // before taxInclusive was persisted carry taxInclusive=false while
    // their line rates are GST-inclusive gross. Detect that shape —
    // source estimate notes say Tax Mode: inclusive, or the line gross
    // sits a full tax slice above the excl-GST subtotal — and extract
    // the tax instead of adding it again. The flag is healed in the
    // transaction below so later returns take the direct path.
    const itemsGross = r2((invoice.items || []).reduce((s: number, i: any) => s + (Number(i.amount) || 0), 0));
    const legacyInclusive =
      !invoice.taxInclusive &&
      rate > 0 &&
      Number(invoice.taxAmount) > 0 &&
      (/^Tax Mode:\s*inclusive/m.test(String(invoice.estimate?.notes || "")) ||
        (Number(invoice.subtotal) > 0 &&
          itemsGross > Number(invoice.subtotal) * (1 + rate / 200) &&
          Math.abs(itemsGross - (Number(invoice.amount) + (Number(invoice.discountAmount) || 0) * (1 + rate / 100))) <=
            Math.max(1, Number(invoice.amount) * 0.01)));
    const effectiveInvoice = legacyInclusive ? { ...invoice, taxInclusive: true } : invoice;
    let { net, tax, total } = salesReturnAmounts(effectiveInvoice, gross, rate, Boolean(component));
    const { rates } = await TaxSettingsService.load();
    const rateCfg = component
      ? { accountRole: component.accountRole ?? (component.part === "goods" ? "sales_tax_payable" : "services_tax_payable") }
      : invoice.taxCode
        ? findRate(rates, invoice.taxCode, invoice.createdAt)
        : null;

    const journalKey = params.idempotencyKey ? `sales_return:${invoice.id}:${params.idempotencyKey}` : null;
    const work = async (tx: any) => {
      // Canonical invoice_money lock (H-2): serializes credit notes
      // against DNR receive and record_payment on the same invoice, so
      // restock/outstanding caps cannot be raced through another door.
      await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", `invoice_money:${invoice.id}`);
      if (journalKey) {
        const existing = await tx.journalEntry.findUnique({ where: { idempotencyKey: journalKey } });
        if (existing) {
          const entry = await tx.customerLedgerEntry.findFirst({ where: { journalEntryId: existing.id } });
          return {
            creditNoteNumber: entry?.documentNumber || `CN-${invoice.invoiceNumber}`,
            journalEntryId: existing.id,
            net,
            tax,
            total: entry?.credit ?? total,
            toAr: 0,
            toAdvance: 0,
            restocked: [] as { productId: string; qty: number; cost: number }[],
            duplicate: true,
          };
        }
      }
      if (legacyInclusive) {
        await tx.invoice.update({ where: { id: invoice.id }, data: { taxInclusive: true } });
      }
      const priorEntries = await tx.customerLedgerEntry.findMany({
        where: { customerId: invoice.customerId!, documentNumber: { startsWith: `CN-${invoice.invoiceNumber}-` } },
        select: { credit: true },
      });
      const cnNumber = `CN-${invoice.invoiceNumber}-${priorEntries.length + 1}`;
      // Cumulative cap: the credit notes against an invoice can never
      // exceed the invoice itself. There was NO cap — repeated credit
      // notes kept debiting Sales Returns and crediting the customer
      // (AR, then Advances) far beyond what was ever billed, and restocked
      // unlimited phantom quantities alongside.
      const priorCnTotal = r2(priorEntries.reduce((s: number, e: any) => s + (e.credit || 0), 0));
      if (priorCnTotal + total > invoice.amount + 0.01) {
        throw conflict(
          `Credit notes on invoice ${invoice.invoiceNumber} already total PKR ${priorCnTotal}; a further PKR ${total} would exceed the invoice amount (PKR ${invoice.amount}).`
        );
      }
      // Rounding cap: per-note net/tax rounding can push the cumulative
      // credit a cent or two past the invoice amount on the last return;
      // trim this note to the remaining amount instead of over-crediting
      // (or refusing a legitimate final return).
      const remainingCredit = r2(invoice.amount - priorCnTotal);
      if (total > remainingCredit && remainingCredit > 0) {
        const excess = r2(total - remainingCredit);
        tax = r2(Math.max(0, tax - excess));
        net = r2(remainingCredit - tax);
        total = remainingCredit;
      }
      const returnsAcc = await AccountMappingService.resolveAccount({ transactionType: "sales_return_contra", prismaClient: tx });
      const arAcc = await AccountMappingService.resolveAccount({ transactionType: "customer_payment_receivable", prismaClient: tx });
      const taxAcc = tax > 0 ? await TaxSettingsService.accountFor(rateCfg || { accountRole: null }, "sales_tax_payable", tx) : null;

      // Only what the customer still owes comes off AR; the rest becomes his advance (refund / next job).
      const paid = await CustomerReceiptService.paidToDate(tx, invoice.id);
      const outstanding = Math.max(0, r2(invoice.amount - paid));
      const toAr = r2(Math.min(total, outstanding));
      const toAdvance = r2(total - toAr);
      const advAcc = toAdvance > 0 ? await AccountMappingService.resolveAccount({ transactionType: "customer_advance_liability", prismaClient: tx }) : null;
      const party = { partyType: "customer", partyId: invoice.customerId! };

      // When part of it comes off AR, the journal is filed as a "customer_payment" against the invoice
      // (AR is its first credit line) so every existing outstanding / status / reversal calculation
      // counts the credit note. A credit note that only creates an advance is filed as "sales_return".
      const journal = await AccountsPostingService.post({
        memo: `Credit note ${cnNumber} on ${invoice.invoiceNumber} (${invoice.customerName}): ${params.reason.trim()}`,
        refType: toAr > 0 ? "customer_payment" : "sales_return",
        refId: invoice.id,
        postedBy: params.actorName,
        idempotencyKey: journalKey,
        lines: [
          { accountId: returnsAcc.id, debit: net, credit: 0 },
          ...(taxAcc && tax > 0 ? [{ accountId: taxAcc.id, debit: tax, credit: 0 }] : []),
          ...(toAr > 0 ? [{ accountId: arAcc.id, debit: 0, credit: toAr, ...party }] : []),
          ...(advAcc && toAdvance > 0 ? [{ accountId: advAcc.id, debit: 0, credit: toAdvance, ...party }] : []),
        ],
        tx,
      });
      if (toAr > 0) {
        const settledNow = r2(paid + toAr);
        await tx.invoice.update({
          where: { id: invoice.id },
          data: { status: settledNow >= invoice.amount - 0.01 ? "paid" : "partially_paid" },
        });
      }

      // Stock back into the store at cost: Dr Inventory / Cr COGS.
      const restocked: { productId: string; qty: number; cost: number }[] = [];
      for (const l of lines) {
        if (!l.productId || l.restock === false) continue;
        const product = await tx.product.findUnique({ where: { id: l.productId } });
        if (!product) throw bad(`Product ${l.productId} not found.`);
        const qty = Number(l.quantity);
        // Restock cap for job invoices: never restock more of a product
        // than the job actually consumed, net of earlier returns on this
        // invoice. (Invoices without a job/consumption trail are bounded
        // by the cumulative amount cap above.)
        {
          // Proven stock-out for this invoice: job consumption and/or the
          // sales-invoice deduction (module 01). Earlier restocks count
          // BOTH credit notes and delivery-note returns (module 23), so
          // the same goods can never restock twice through two doors.
          let consumedQty = 0;
          if (invoice.jobId) {
            const requests = await tx.inventoryRequest.findMany({ where: { jobId: invoice.jobId }, select: { id: true } });
            const refIds = [invoice.jobId, ...requests.map((r: any) => r.id)];
            const consumed = await tx.stockLedger.aggregate({
              where: { productId: product.id, refType: "job_consumption", direction: "out", refId: { in: refIds } },
              _sum: { qty: true },
            });
            consumedQty += consumed._sum.qty || 0;
          }
          const deducted = await tx.stockLedger.aggregate({
            where: { productId: product.id, refType: "sales_invoice", direction: "out", refId: invoice.id },
            _sum: { qty: true },
          });
          consumedQty += deducted._sum.qty || 0;
          if (consumedQty <= 0) {
            throw conflict(
              `Cannot restock ${qty} x ${product.name}: no proven stock-out on invoice ${invoice.invoiceNumber}. Post the credit note without restock, or use a delivery note return against the challan.`
            );
          }
          if (consumedQty > 0) {
            const alreadyCn = await tx.stockLedger.aggregate({
              where: { productId: product.id, refType: "sales_return", direction: "in", refId: invoice.id },
              _sum: { qty: true },
            });
            const dnrItems = await (tx as any).deliveryNoteReturnItem.findMany({
              where: { productId: product.id, return: { invoiceId: invoice.id, status: "received" } },
              select: { restockedQty: true },
            }).catch(() => []);
            const alreadyDnr = dnrItems.reduce((s: number, r: any) => s + (r.restockedQty || 0), 0);
            const alreadyRestockedQty = (alreadyCn._sum.qty || 0) + alreadyDnr;
            const inThisNote = restocked.filter((r) => r.productId === product.id).reduce((s, r) => s + r.qty, 0);
            if (alreadyRestockedQty + inThisNote + qty > consumedQty + 1e-9) {
              throw conflict(
                `Cannot restock ${qty} x ${product.name}: only ${consumedQty} went out on invoice ${invoice.invoiceNumber} and earlier returns (credit note / delivery note return) already restocked ${alreadyRestockedQty}.`
              );
            }
          }
        }
        const cost = r2(qty * (product.costPrice || 0));
        await tx.product.update({ where: { id: product.id }, data: { stockQuantity: { increment: qty } } });
        await tx.stockLedger.create({
          data: { productId: product.id, qty, direction: "in", refType: "sales_return", refId: invoice.id, notes: `${cnNumber}: ${params.reason.trim()}` },
        });
        if (cost > 0) {
          const invAcc = await InventoryService.stockAccountFor(tx, product, "inventory_return_asset");
          const cogsAcc = await AccountMappingService.resolveAccount({
            transactionType: product.forDirectSale ? "pos_cogs_expense" : "inventory_return_cogs",
            prismaClient: tx,
          });
          await AccountsPostingService.post({
            memo: `${cnNumber}: ${qty} x ${product.name} returned to stock`,
            refType: "sales_return_stock",
            refId: invoice.id,
            postedBy: params.actorName,
            lines: [
              { accountId: invAcc.id, debit: cost, credit: 0 },
              { accountId: cogsAcc.id, debit: 0, credit: cost },
            ],
            tx,
          });
        }
        restocked.push({ productId: product.id, qty, cost });
      }

      await SubLedgerService.recordCustomerEntry({
        customerId: invoice.customerId!,
        entryType: "credit_note",
        documentNumber: cnNumber,
        journalEntryId: journal.id,
        debit: 0,
        credit: total,
        notes: `Credit note on ${invoice.invoiceNumber}: ${params.reason.trim()}`,
        tx,
      });

      return { creditNoteNumber: cnNumber, journalEntryId: journal.id, net, tax, total, toAr, toAdvance, restocked, duplicate: false };
    };
    return params.tx ? work(params.tx) : prisma.$transaction(work, TX);
  }

  static async createPurchaseReturn(params: {
    vendorId: string;
    supplierInvoiceId?: string | null;
    lines: ReturnLine[];
    reason: string;
    actorName: string;
    /** Retry-safe key: a second submit with the same key returns the
     *  original debit note instead of issuing another one. */
    idempotencyKey?: string | null;
  }) {
    const lines0 = validateReturnLines(params.lines);
    if (!params.reason || params.reason.trim().length < 3) throw bad("A reason is required for a debit note.");
    const vendor = await prisma.vendor.findUnique({ where: { id: params.vendorId } });
    if (!vendor) throw notFound("Vendor not found.");
    const bill = params.supplierInvoiceId
      ? await prisma.supplierInvoice.findUnique({ where: { id: params.supplierInvoiceId } })
      : null;
    if (params.supplierInvoiceId && !bill) throw notFound("Supplier bill not found.");
    if (bill && bill.vendorId !== vendor.id) throw bad("That bill belongs to another vendor.");
    const lines = lines0;

    let value = r2(lines.reduce((s, l) => s + Number(l.quantity) * Number(l.unitPrice), 0));
    // Tax comes back at the bill's own tax ratio (0 when returned without a bill).
    const taxRatio = bill && bill.subtotal > 0 ? (Number(bill.taxAmount) || 0) / bill.subtotal : 0;
    let tax = r2(value * taxRatio);
    let total = r2(value + tax);
    if (!(total > 0)) throw bad("Debit note total must be greater than zero.");
    const { policy } = await TaxSettingsService.load();
    // Effective lines: when a bill is given, prices/quantities are re-based
    // on the BILL's lines inside the transaction (below) — the caller's
    // unit prices are never trusted against a source document.
    let effectiveLines = lines;

    const journalKey = params.idempotencyKey ? `purchase_return:${vendor.id}:${params.idempotencyKey}` : null;
    return prisma.$transaction(async (tx) => {
      if (journalKey) {
        await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", `purchase_return:${journalKey}`);
        const existing = await tx.journalEntry.findUnique({ where: { idempotencyKey: journalKey } });
        if (existing) {
          const entry = await tx.vendorLedgerEntry.findFirst({ where: { journalEntryId: existing.id } });
          return {
            debitNoteNumber: entry?.documentNumber || "DN",
            journalEntryId: existing.id,
            value,
            tax,
            total: entry?.debit ?? total,
            duplicate: true,
          };
        }
      }
      if (bill) {
        await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", `bill_dn:${bill.id}`);
        const freshBill = await tx.supplierInvoice.findUnique({
          where: { id: bill.id },
          include: { items: true },
        });
        if (!freshBill) throw notFound("Supplier bill not found.");
        const billLineByProduct = new Map(
          freshBill.items.filter((i) => i.productId).map((i) => [i.productId!, i])
        );
        const returnedSoFar = new Map<string, number>();
        effectiveLines = [];
        for (const l of lines) {
          if (l.productId && billLineByProduct.has(l.productId)) {
            const billLine = billLineByProduct.get(l.productId)!;
            // Cumulative quantity cap per product against the bill.
            if (!returnedSoFar.has(l.productId)) {
              const priorOut = await tx.stockLedger.aggregate({
                where: { productId: l.productId, refType: "purchase_return", direction: "out", refId: bill.id },
                _sum: { qty: true },
              });
              returnedSoFar.set(l.productId, priorOut._sum.qty || 0);
            }
            const already = returnedSoFar.get(l.productId)!;
            if (already + Number(l.quantity) > billLine.billedQuantity + 1e-9) {
              throw conflict(
                `Cannot return ${l.quantity} more of '${billLine.description}': bill ${freshBill.invoiceNumber} billed ${billLine.billedQuantity} and ${already} were already returned.`
              );
            }
            returnedSoFar.set(l.productId, already + Number(l.quantity));
            effectiveLines.push({ ...l, unitPrice: billLine.billedUnitPrice });
          } else {
            effectiveLines.push(l);
          }
        }
        value = r2(effectiveLines.reduce((s, l) => s + Number(l.quantity) * Number(l.unitPrice), 0));
        tax = r2(value * taxRatio);
        total = r2(value + tax);
        // The debit note settles the bill: it can never exceed what is
        // still owed on it (paidAmount already includes earlier debit
        // notes and cash payments).
        const remainingOwed = r2(freshBill.totalAmount - (freshBill.paidAmount || 0));
        if (total > remainingOwed + 0.01) {
          throw conflict(
            remainingOwed <= 0
              ? `Bill ${freshBill.invoiceNumber} is fully settled. Record a supplier refund instead of a debit note.`
              : `Debit note total (PKR ${total}) exceeds the amount still owed on bill ${freshBill.invoiceNumber} (PKR ${remainingOwed}).`
          );
        }
      }
      const prior = await tx.journalEntry.count({ where: { refType: "purchase_return", refId: vendor.id } });
      const dnNumber = `DN-${(vendor.vendorCode || vendor.name.slice(0, 6)).toUpperCase().replace(/\s+/g, "")}-${prior + 1}`;
      const apAcc = await AccountMappingService.resolveAccount({ transactionType: "vendor_bill_payable", prismaClient: tx });
      const taxAcc =
        tax > 0
          ? await AccountMappingService.resolveAccount({
              transactionType: policy.procurement.recordInputTax ? "input_tax_receivable" : "vendor_bill_tax_cost",
              prismaClient: tx,
            })
          : null;

      const credits = new Map<string, number>();
      const addCredit = (id: string, amt: number) => credits.set(id, r2((credits.get(id) || 0) + amt));
      for (const l of effectiveLines) {
        const amt = r2(Number(l.quantity) * Number(l.unitPrice));
        if (l.productId) {
          const product = await tx.product.findUnique({ where: { id: l.productId } });
          if (!product) throw bad(`Product ${l.productId} not found.`);
          const qty = Number(l.quantity);
          // Availability decided on the LEDGER balance under a row lock
          // (FIX-ALL #1 — the old counter claim let a drifted counter
          // decide what could be returned to the supplier).
          await InventoryService.claimStockOut(tx, product.id, qty, `purchase return of '${product.name}'`);
          await tx.stockLedger.create({
            data: { productId: product.id, qty, direction: "out", refType: "purchase_return", refId: bill?.id || vendor.id, notes: `${dnNumber}: ${params.reason.trim()}` },
          });
          const invAcc = await InventoryService.stockAccountFor(tx, product, "grn_receipt_asset");
          addCredit(invAcc.id, amt);
        } else {
          const contra = await AccountMappingService.resolveAccount({ transactionType: "purchase_return_contra", prismaClient: tx });
          addCredit(contra.id, amt);
        }
      }

      const journal = await AccountsPostingService.post({
        memo: `Debit note ${dnNumber} to ${vendor.name}${bill ? ` on bill ${bill.invoiceNumber}` : ""}: ${params.reason.trim()}`,
        refType: "purchase_return",
        refId: vendor.id,
        postedBy: params.actorName,
        idempotencyKey: journalKey,
        lines: [
          { accountId: apAcc.id, debit: total, credit: 0, partyType: "supplier", partyId: vendor.id },
          ...Array.from(credits.entries()).map(([accountId, credit]) => ({ accountId, debit: 0, credit })),
          ...(taxAcc && tax > 0 ? [{ accountId: taxAcc.id, debit: 0, credit: tax }] : []),
        ],
        tx,
      });

      // The debit note reduces what we still owe on the bill.
      if (bill) {
        // Re-read under the advisory lock: the outer copy's paidAmount may
        // predate a concurrent payment or debit note.
        const liveBill = await tx.supplierInvoice.findUnique({ where: { id: bill.id }, select: { paidAmount: true, totalAmount: true, matchNotes: true } });
        const paidAmount = r2(((liveBill?.paidAmount ?? bill.paidAmount) || 0) + total);
        await tx.supplierInvoice.update({
          where: { id: bill.id },
          data: {
            paidAmount,
            paymentStatus: paidAmount >= (liveBill?.totalAmount ?? bill.totalAmount) - 0.01 ? "paid" : "partially_paid",
            matchNotes: `${liveBill?.matchNotes || bill.matchNotes || ""} [Debit note ${dnNumber}: PKR ${total}]`.trim(),
          },
        });
      }
      await SubLedgerService.recordVendorEntry({
        vendorId: vendor.id,
        entryType: "debit_note",
        documentNumber: dnNumber,
        journalEntryId: journal.id,
        debit: total,
        credit: 0,
        notes: `Purchase return${bill ? ` on ${bill.invoiceNumber}` : ""}: ${params.reason.trim()}`,
        tx,
      });

      return { debitNoteNumber: dnNumber, journalEntryId: journal.id, value, tax, total, duplicate: false };
    }, TX);
  }
}

export type SalesReturnResult = Awaited<ReturnType<typeof ReturnsService.createSalesReturn>>;
export type PurchaseReturnResult = Awaited<ReturnType<typeof ReturnsService.createPurchaseReturn>>;
