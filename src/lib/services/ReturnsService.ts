import { prisma } from "@/lib/prisma";
import { AccountMappingService } from "./AccountMappingService";
import { AccountsPostingService } from "./AccountsPostingService";
import { InventoryService } from "./InventoryService";
import { SubLedgerService } from "./SubLedgerService";
import { CustomerReceiptService } from "./CustomerReceiptService";
import { TaxSettingsService } from "@/lib/tax/TaxSettingsService";
import { findRate, type TaxComponent } from "@/lib/tax/taxConfig";

const r2 = (n: number) => Math.round(n * 100) / 100;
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
  }) {
    const invoice = await prisma.invoice.findUnique({ where: { id: params.invoiceId } });
    if (!invoice) throw new Error("Invoice not found.");
    if (invoice.status === "cancelled") throw new Error(`Invoice ${invoice.invoiceNumber} is cancelled.`);
    if (!invoice.customerId) throw new Error(`Invoice ${invoice.invoiceNumber} has no customer.`);
    const lines = (params.lines || []).filter((l) => Number(l.quantity) > 0 && Number(l.unitPrice) >= 0);
    if (!lines.length) throw new Error("Add at least one returned line with a quantity.");
    if (!params.reason || params.reason.trim().length < 3) throw new Error("A reason is required for a credit note.");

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
    const net = rate > 0 && invoice.taxInclusive ? r2(gross / (1 + rate / 100)) : gross;
    const tax = rate > 0 ? (invoice.taxInclusive ? r2(gross - net) : r2((net * rate) / 100)) : 0;
    const total = r2(net + tax);
    if (!(total > 0)) throw new Error("Credit note total must be greater than zero.");

    const { rates } = await TaxSettingsService.load();
    const rateCfg = component
      ? { accountRole: component.accountRole ?? (component.part === "goods" ? "sales_tax_payable" : "services_tax_payable") }
      : invoice.taxCode
        ? findRate(rates, invoice.taxCode, invoice.createdAt)
        : null;

    return prisma.$transaction(async (tx) => {
      // Serialize credit notes per invoice so the cumulative cap below
      // cannot be raced by two concurrent submissions.
      await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", `invoice_cn:${invoice.id}`);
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
      const priorCnTotal = r2(priorEntries.reduce((s, e) => s + (e.credit || 0), 0));
      if (priorCnTotal + total > invoice.amount + 0.01) {
        throw new Error(
          `Credit notes on invoice ${invoice.invoiceNumber} already total PKR ${priorCnTotal}; a further PKR ${total} would exceed the invoice amount (PKR ${invoice.amount}).`
        );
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
        if (!product) throw new Error(`Product ${l.productId} not found.`);
        const qty = Number(l.quantity);
        // Restock cap for job invoices: never restock more of a product
        // than the job actually consumed, net of earlier returns on this
        // invoice. (Invoices without a job/consumption trail are bounded
        // by the cumulative amount cap above.)
        if (invoice.jobId) {
          const requests = await tx.inventoryRequest.findMany({ where: { jobId: invoice.jobId }, select: { id: true } });
          const refIds = [invoice.jobId, ...requests.map((r) => r.id)];
          const consumed = await tx.stockLedger.aggregate({
            where: { productId: product.id, refType: "job_consumption", direction: "out", refId: { in: refIds } },
            _sum: { qty: true },
          });
          const consumedQty = consumed._sum.qty || 0;
          if (consumedQty > 0) {
            const alreadyRestocked = await tx.stockLedger.aggregate({
              where: { productId: product.id, refType: "sales_return", direction: "in", refId: invoice.id },
              _sum: { qty: true },
            });
            const inThisNote = restocked.filter((r) => r.productId === product.id).reduce((s, r) => s + r.qty, 0);
            if ((alreadyRestocked._sum.qty || 0) + inThisNote + qty > consumedQty + 1e-9) {
              throw new Error(
                `Cannot restock ${qty} x ${product.name}: only ${consumedQty} were issued to Job on invoice ${invoice.invoiceNumber} and earlier returns already restocked ${alreadyRestocked._sum.qty || 0}.`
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

      return { creditNoteNumber: cnNumber, journalEntryId: journal.id, net, tax, total, toAr, toAdvance, restocked };
    }, TX);
  }

  static async createPurchaseReturn(params: {
    vendorId: string;
    supplierInvoiceId?: string | null;
    lines: ReturnLine[];
    reason: string;
    actorName: string;
  }) {
    const vendor = await prisma.vendor.findUnique({ where: { id: params.vendorId } });
    if (!vendor) throw new Error("Vendor not found.");
    const bill = params.supplierInvoiceId
      ? await prisma.supplierInvoice.findUnique({ where: { id: params.supplierInvoiceId } })
      : null;
    if (params.supplierInvoiceId && !bill) throw new Error("Supplier bill not found.");
    if (bill && bill.vendorId !== vendor.id) throw new Error("That bill belongs to another vendor.");
    const lines = (params.lines || []).filter((l) => Number(l.quantity) > 0 && Number(l.unitPrice) >= 0);
    if (!lines.length) throw new Error("Add at least one returned line with a quantity.");
    if (!params.reason || params.reason.trim().length < 3) throw new Error("A reason is required for a debit note.");

    let value = r2(lines.reduce((s, l) => s + Number(l.quantity) * Number(l.unitPrice), 0));
    // Tax comes back at the bill's own tax ratio (0 when returned without a bill).
    const taxRatio = bill && bill.subtotal > 0 ? (Number(bill.taxAmount) || 0) / bill.subtotal : 0;
    let tax = r2(value * taxRatio);
    let total = r2(value + tax);
    if (!(total > 0)) throw new Error("Debit note total must be greater than zero.");
    const { policy } = await TaxSettingsService.load();
    // Effective lines: when a bill is given, prices/quantities are re-based
    // on the BILL's lines inside the transaction (below) — the caller's
    // unit prices are never trusted against a source document.
    let effectiveLines = lines;

    return prisma.$transaction(async (tx) => {
      if (bill) {
        await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", `bill_dn:${bill.id}`);
        const freshBill = await tx.supplierInvoice.findUnique({
          where: { id: bill.id },
          include: { items: true },
        });
        if (!freshBill) throw new Error("Supplier bill not found.");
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
              throw new Error(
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
          throw new Error(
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
          if (!product) throw new Error(`Product ${l.productId} not found.`);
          const qty = Number(l.quantity);
          // Conditional claim: the old read-check-then-decrement let two
          // concurrent debit notes both pass the stock check.
          const claimed = await tx.product.updateMany({
            where: { id: product.id, stockQuantity: { gte: qty } },
            data: { stockQuantity: { decrement: qty } },
          });
          if (claimed.count === 0) {
            throw new Error(`Only ${product.stockQuantity} ${product.unit} of ${product.name} in stock; cannot return ${qty}.`);
          }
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

      return { debitNoteNumber: dnNumber, journalEntryId: journal.id, value, tax, total };
    }, TX);
  }
}

export type SalesReturnResult = Awaited<ReturnType<typeof ReturnsService.createSalesReturn>>;
export type PurchaseReturnResult = Awaited<ReturnType<typeof ReturnsService.createPurchaseReturn>>;
