import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "./AccountsPostingService";
import { AccountMappingService } from "./AccountMappingService";
import { SubLedgerService } from "./SubLedgerService";
import { TaxSettingsService } from "../tax/TaxSettingsService";
import { findRate } from "../tax/taxConfig";

export interface PostVendorPaymentParams {
  vendorId: string;
  grossAmount: number;
  disbursingAccountCode?: string; // optional override; defaults via vendor_payment_disbursing mapping
  paymentDate?: Date;
  cprNumber?: string; // FBR CPR (Computerized Payment Receipt)
  memo?: string;
  postedBy?: string;
  supplierInvoiceId?: string; // optional: the specific bill this payment settles (for the ex-tax WHT base)
  /** Client/business idempotency key; a replay returns the original payment. */
  idempotencyKey?: string | null;
  postedByRole?: string;
}

export class TaxService {
  /**
   * Calculate Withholding Tax (WHT) under customizable vendor rate.
   * As confirmed by user: fully custom rate configured per vendor (e.g. 8%, 11%, 5%, 0% exempt).
   */
  static calculateWht(grossAmount: number, whtRate: number, isExempt: boolean = false) {
    if (!Number.isFinite(grossAmount) || grossAmount <= 0) {
      throw new Error("Gross payment amount must be a positive finite number.");
    }
    if (!Number.isFinite(whtRate) || whtRate < 0 || whtRate > 100) {
      throw new Error("WHT rate must be a finite percentage between 0 and 100.");
    }
    if (isExempt || whtRate <= 0) {
      return {
        grossAmount,
        whtRate: 0,
        whtAmount: 0,
        netPayable: grossAmount,
      };
    }

    const whtAmount = Math.round(((grossAmount * whtRate) / 100) * 100) / 100;
    const netPayable = Math.round((grossAmount - whtAmount) * 100) / 100;

    return {
      grossAmount,
      whtRate,
      whtAmount,
      netPayable,
    };
  }

  /**
   * Process a Vendor Payment with Automatic WHT Withholding Posting.
   * Standard GAAP / FBR Double-Entry Posting:
   * Dr 2000 Accounts Payable (Full gross bill amount)
   * Cr 2200 Withholding Tax (WHT) Payable (FBR) (Tax withheld)
   * Cr 1000/1010 Cash or Bank Account (Net payment disbursed)
   * Also updates Vendor sub-ledger and logs CPR number.
   */
  static async postVendorPaymentWithWht(params: PostVendorPaymentParams) {
    const {
      vendorId,
      grossAmount,
      disbursingAccountCode,
      paymentDate = new Date(),
      cprNumber,
      memo,
      postedBy = "Accountant",
      supplierInvoiceId,
      idempotencyKey,
      postedByRole,
    } = params;
    if (!Number.isFinite(grossAmount) || grossAmount <= 0) {
      throw new Error("Vendor payment amount must be a positive finite number.");
    }
    if (Math.abs(grossAmount * 100 - Math.round(grossAmount * 100)) > 1e-6) {
      throw new Error("Vendor payment amount must be exact to the paisa (two decimal places).");
    }

    // Settings > Taxes: WHT can be switched off, and a default WHT rate covers suppliers with no own %.
    const { rates: taxRates, policy: taxPolicy } = await TaxSettingsService.load();
    const defaultWht = findRate(taxRates, taxPolicy.wht.defaultRateCode, paymentDate);

    return prisma.$transaction(async (tx) => {
      // Serialize payments per vendor: the AP-balance guard below reads the
      // sub-ledger, so two concurrent payments must not both pass it
      // (mirrors the procurement path's CAS on the bill).
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `vendor_payment:${vendorId}`);
      if (idempotencyKey) {
        const prior = await tx.journalEntry.findUnique({
          where: { idempotencyKey },
          include: { lines: { include: { account: true } } },
        });
        if (prior) {
          const priorSub = await tx.vendorLedgerEntry.findFirst({ where: { journalEntryId: prior.id } });
          return {
            success: true,
            journal: prior,
            subledger: priorSub,
            taxCalculation: {
              grossAmount: priorSub?.debit ?? grossAmount,
              whtBaseAmount: priorSub?.debit ?? grossAmount,
              whtRate: 0,
              whtAmount: priorSub?.whtWithheld ?? 0,
              netPayable: Math.round(((priorSub?.debit ?? grossAmount) - (priorSub?.whtWithheld ?? 0)) * 100) / 100,
            },
            idempotentReplay: true,
          };
        }
      }
      const vendor = await tx.vendor.findUnique({ where: { id: vendorId } });
      if (!vendor) throw new Error("Vendor not found. Add the supplier first so the payment is recorded on their ledger.");
      if (!Number.isFinite(vendor.whtRate) || vendor.whtRate < 0 || vendor.whtRate > 100) {
        throw new Error(`Supplier ${vendor.name} has an invalid WHT rate (${vendor.whtRate}%). Fix it on the supplier record (0-100) before paying.`);
      }

      const effectiveWhtRate = !taxPolicy.wht.deductOnSupplierPayments
        ? 0
        : vendor.whtRate > 0
          ? vendor.whtRate
          : defaultWht?.rate || 0;

      // WHT base: Sec 153 WHT is charged on the bill value EXCLUDING sales tax — the same base
      // ProcurementService.recordSupplierPayment uses (amountPaid x subtotal/totalAmount).
      // This path is usually an on-account payment with no single bill attached, so the ex-tax
      // share is derived from the bill being settled when supplierInvoiceId is given, otherwise
      // from the vendor's open approved bills in aggregate. Limit: with neither available
      // (no open approved bill), the share falls back to 1 and WHT is computed on the gross.
      let exTaxShare = 1;
      const shareOf = (subtotal: number, totalAmount: number) =>
        totalAmount > 0 && subtotal > 0 ? subtotal / totalAmount : null;
      // Bill-linked payment: the bill must be approved for payment, the
      // amount is capped at its remaining balance, and the bill's
      // paidAmount/paymentStatus are CAS-updated in this same transaction.
      // Previously NONE of that happened — the payment posted to AP but the
      // bill still showed fully unpaid, so the same bill could be paid a
      // second time through ProcurementService.recordSupplierPayment.
      let billToSettle: { id: string; invoiceNumber: string; totalAmount: number; paidAmount: number; paymentStatus: string } | null = null;
      if (supplierInvoiceId) {
        const bill = await tx.supplierInvoice.findFirst({
          where: { id: supplierInvoiceId, vendorId: vendor.id },
          select: { id: true, invoiceNumber: true, subtotal: true, totalAmount: true, paidAmount: true, paymentStatus: true, matchStatus: true },
        });
        if (!bill) throw new Error("Supplier bill not found for this vendor.");
        if (bill.matchStatus !== "approved_for_payment") {
          throw new Error(
            `Payment rejected: bill ${bill.invoiceNumber} must be approved for payment before it can be paid (current: '${bill.matchStatus}').`
          );
        }
        if (bill.paymentStatus === "paid") {
          throw new Error(`Bill ${bill.invoiceNumber} is already fully paid.`);
        }
        const remaining = Math.round((bill.totalAmount - bill.paidAmount) * 100) / 100;
        if (Math.round(grossAmount * 100) / 100 > remaining + 0.01) {
          throw new Error(
            `Payment amount (PKR ${grossAmount}) cannot exceed remaining balance of PKR ${remaining} on bill ${bill.invoiceNumber}.`
          );
        }
        billToSettle = bill;
        exTaxShare = shareOf(bill.subtotal, bill.totalAmount) ?? 1;
      } else {
        const openBills = await tx.supplierInvoice.findMany({
          where: { vendorId: vendor.id, matchStatus: "approved_for_payment", paymentStatus: { not: "paid" } },
          select: { subtotal: true, totalAmount: true },
        });
        if (openBills.length) {
          const sumSubtotal = openBills.reduce((s: number, b: { subtotal: number; totalAmount: number }) => s + (Number(b.subtotal) || 0), 0);
          const sumTotal = openBills.reduce((s: number, b: { subtotal: number; totalAmount: number }) => s + (Number(b.totalAmount) || 0), 0);
          exTaxShare = shareOf(sumSubtotal, sumTotal) ?? 1;
        }
      }
      // AP-balance guard (QA accounts-gl D2): an on-account payment may not
      // exceed what this vendor is actually owed on the sub-ledger — the
      // procurement path caps at the bill balance, this path had NO cap and
      // drove AP debit for a vendor owed nothing. Bill-linked payments are
      // already capped at the bill's remaining balance above.
      if (!billToSettle) {
        const agg = await tx.vendorLedgerEntry.aggregate({
          where: { vendorId: vendor.id },
          _sum: { debit: true, credit: true },
        });
        const owed = Math.round(((agg._sum.credit || 0) - (agg._sum.debit || 0)) * 100) / 100;
        if (grossAmount > owed + 0.005) {
          throw new Error(
            owed <= 0
              ? `Payment rejected: ${vendor.name} has no payable balance (PKR ${owed}). Record/approve the supplier bill first — an on-account payment cannot create a debit balance in Accounts Payable.`
              : `Payment rejected: PKR ${grossAmount.toLocaleString()} exceeds the payable balance of PKR ${owed.toLocaleString()} owed to ${vendor.name}.`
          );
        }
      }
      const whtBaseAmount = Math.round(grossAmount * exTaxShare * 100) / 100;
      const whtOnly = this.calculateWht(whtBaseAmount, effectiveWhtRate, vendor.whtExempt);
      const taxCalc = {
        grossAmount,
        whtBaseAmount,
        whtRate: whtOnly.whtRate,
        whtAmount: whtOnly.whtAmount,
        netPayable: Math.round((grossAmount - whtOnly.whtAmount) * 100) / 100,
      };
      const apAccount = await AccountMappingService.resolveAccount({
        transactionType: "vendor_payment_payable",
        prismaClient: tx,
      });
      const whtAccount = taxCalc.whtAmount > 0
        ? await AccountMappingService.resolveAccount({ transactionType: "vendor_payment_wht", prismaClient: tx })
        : null;
      let disbursingAccount = disbursingAccountCode
        ? await tx.account.findFirst({
            where: { OR: [{ code: disbursingAccountCode }, { id: disbursingAccountCode }], isActive: true },
          })
        : null;
      if (disbursingAccount) disbursingAccount = await AccountsPostingService.getCashBankAccountByCode(disbursingAccount.code, tx);
      if (!disbursingAccount) {
        disbursingAccount = await AccountMappingService.resolveAccount({
          transactionType: "vendor_payment_disbursing",
          prismaClient: tx,
        });
      }

      const lines: { accountId: string; debit: number; credit: number; partyType?: string; partyId?: string }[] = [
        { accountId: apAccount.id, debit: taxCalc.grossAmount, credit: 0, partyType: "vendor", partyId: vendor.id },
      ];
      if (taxCalc.whtAmount > 0 && whtAccount) {
        lines.push({ accountId: whtAccount.id, debit: 0, credit: taxCalc.whtAmount });
      }
      if (taxCalc.netPayable > 0) {
        lines.push({ accountId: disbursingAccount.id, debit: 0, credit: taxCalc.netPayable });
      }

      // The SPAY document number is the journal's voucherNumber, assigned
      // atomically in post() from the multi-source SPAY sequence. (The old
      // code generated SPAY from SupplierPayment but never wrote such a
      // row, so every accounts payment reused SPAY-YYYY-0001.)
      if (billToSettle) {
        const newPaidAmount = Math.round((billToSettle.paidAmount + grossAmount) * 100) / 100;
        const claimed = await tx.supplierInvoice.updateMany({
          where: {
            id: billToSettle.id,
            matchStatus: "approved_for_payment",
            paidAmount: billToSettle.paidAmount,
            paymentStatus: billToSettle.paymentStatus,
          },
          data: {
            paidAmount: newPaidAmount,
            paymentStatus: newPaidAmount >= billToSettle.totalAmount - 0.01 ? "paid" : "partially_paid",
          },
        });
        if (claimed.count === 0) {
          throw new Error("Bill balance changed while this payment was being recorded. Refresh and retry.");
        }
      }
      const journal = await AccountsPostingService.post({
        date: paymentDate,
        memo: memo || `Payment to ${vendor.name}: Net PKR ${taxCalc.netPayable} (WHT PKR ${taxCalc.whtAmount} withheld @ ${taxCalc.whtRate}% on ex-tax base PKR ${taxCalc.whtBaseAmount})`,
        refType: "vendor_payment_wht",
        refId: vendor.id,
        postedBy,
        actorRole: postedByRole,
        idempotencyKey: idempotencyKey || null,
        lines,
        tx,
      });
      const docNumber = journal.voucherNumber || `SPAY-${journal.id.slice(0, 8).toUpperCase()}`;
      const subledger = await SubLedgerService.recordVendorEntry({
        vendorId: vendor.id,
        entryType: "payment",
        documentNumber: docNumber,
        journalEntryId: journal.id,
        debit: taxCalc.grossAmount,
        credit: 0,
        whtWithheld: taxCalc.whtAmount,
        cprNumber: cprNumber || undefined,
        notes: `Disbursed via ${disbursingAccount.name}. WHT withheld: PKR ${taxCalc.whtAmount}`,
        postingDate: paymentDate,
        tx,
      });

      return { success: true, journal, subledger, taxCalculation: taxCalc };
    });
  }

  static recordVendorPaymentWithWht = this.postVendorPaymentWithWht;

  static async getVendors() {
    return await prisma.vendor.findMany({
      include: {
        vendorLedgerEntries: {
          orderBy: { postingDate: "desc" },
          take: 5,
        },
      },
      orderBy: { name: "asc" },
    });
  }

  static async createVendor(data: any) {
    const name = typeof data?.name === "string" ? data.name.trim() : "";
    if (!name) throw new Error("Supplier name is required.");
    const whtRate = data.whtRate === undefined || data.whtRate === null || data.whtRate === "" ? 0 : Number(data.whtRate);
    if (typeof data.whtRate === "boolean" || Array.isArray(data.whtRate) || !Number.isFinite(whtRate) || whtRate < 0 || whtRate > 100) {
      throw new Error("WHT rate must be a percentage between 0 and 100.");
    }
    const paymentTermsDays =
      data.paymentTermsDays === undefined || data.paymentTermsDays === null || data.paymentTermsDays === ""
        ? 30
        : Number(data.paymentTermsDays);
    if (!Number.isInteger(paymentTermsDays) || paymentTermsDays < 0 || paymentTermsDays > 365) {
      throw new Error("Payment terms must be a whole number of days between 0 and 365.");
    }
    const existing = await prisma.vendor.findFirst({
      where: { name: { equals: name, mode: "insensitive" } },
      select: { id: true },
    });
    if (existing) throw new Error(`Supplier '${name}' already exists.`);
    return await prisma.vendor.create({
      data: {
        name,
        contactPerson: data.contactPerson || null,
        phone: data.phone || null,
        email: data.email || null,
        addressText: data.addressText || null,
        ntnNumber: data.ntnNumber || null,
        strnNumber: data.strnNumber || null,
        whtRate,
        whtExempt: Boolean(data.whtExempt),
        paymentTermsDays,
      },
    });
  }
}
