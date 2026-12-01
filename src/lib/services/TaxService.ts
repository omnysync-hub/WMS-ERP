import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "./AccountsPostingService";
import { AccountMappingService } from "./AccountMappingService";
import { SubLedgerService } from "./SubLedgerService";
import { TaxSettingsService } from "../tax/TaxSettingsService";
import { findRate } from "../tax/taxConfig";
import { generateSupplierPaymentNumber } from "@/lib/sequenceUtils";

export interface PostVendorPaymentParams {
  vendorId: string;
  grossAmount: number;
  disbursingAccountCode?: string; // optional override; defaults via vendor_payment_disbursing mapping
  paymentDate?: Date;
  cprNumber?: string; // FBR CPR (Computerized Payment Receipt)
  memo?: string;
  postedBy?: string;
  supplierInvoiceId?: string; // optional: the specific bill this payment settles (for the ex-tax WHT base)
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
    } = params;

    // Settings > Taxes: WHT can be switched off, and a default WHT rate covers suppliers with no own %.
    const { rates: taxRates, policy: taxPolicy } = await TaxSettingsService.load();
    const defaultWht = findRate(taxRates, taxPolicy.wht.defaultRateCode, paymentDate);

    return prisma.$transaction(async (tx) => {
      const vendor = await tx.vendor.findUnique({ where: { id: vendorId } });
      if (!vendor) throw new Error("Vendor not found");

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

      const lines = [{ accountId: apAccount.id, debit: taxCalc.grossAmount, credit: 0 }];
      if (taxCalc.whtAmount > 0 && whtAccount) {
        lines.push({ accountId: whtAccount.id, debit: 0, credit: taxCalc.whtAmount });
      }
      if (taxCalc.netPayable > 0) {
        lines.push({ accountId: disbursingAccount.id, debit: 0, credit: taxCalc.netPayable });
      }

      // Sequence-based document number: `PAY-${Date.now().slice(-6)}`
      // repeated every ~17 minutes and collided across payments.
      const docNumber = await generateSupplierPaymentNumber(tx);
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
        lines,
        tx,
      });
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
    return await prisma.vendor.create({
      data: {
        name: data.name,
        contactPerson: data.contactPerson || null,
        phone: data.phone || null,
        email: data.email || null,
        addressText: data.addressText || null,
        ntnNumber: data.ntnNumber || null,
        strnNumber: data.strnNumber || null,
        whtRate: Number(data.whtRate) || 0,
        whtExempt: Boolean(data.whtExempt),
        paymentTermsDays: Number(data.paymentTermsDays) || 30,
      },
    });
  }
}
