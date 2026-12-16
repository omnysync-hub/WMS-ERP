export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireJobsPermission } from "@/lib/auth/erpActor";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { pktDayFromString, pktEndOfDay, pktParts, pktStartOfDay } from "@/lib/pktTime";
import { branchWhere, resolveBranchScope } from "@/lib/branch/branchContext";
import { mapAccountIdToBranch } from "@/lib/branch/coa";

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Tax summary for a period: output tax (sales tax charged), input tax (claimable on bills),
 * WHT deducted from suppliers (payable) and WHT deducted by customers (receivable).
 * GL figures come from the accounts mapped to the tax roles; document figures are for cross-checking.
 */
export async function GET(req: NextRequest) {
  const gate = await requireJobsPermission(req, ["accounts.financial_reports", "settings.taxes"]);
  if (gate.error) return gate.error;
  let scope;
  try {
    scope = await resolveBranchScope(req, gate.actor as never);
  } catch (err: any) {
    if (err?.name === "BranchAccessError" || err?.status === 403) {
      return NextResponse.json(
        { error: String(err?.message || "You do not have access to this branch."), code: "BRANCH_ACCESS_DENIED" },
        { status: 403 }
      );
    }
    throw err;
  }
  const bw: any = branchWhere(scope);

  const sp = req.nextUrl.searchParams;
  const now = new Date();
  // Period bounds are Pakistan calendar days: the client sends PKT date
  // strings, and parsing them with new Date("...T00:00:00") would interpret
  // them in the server's timezone, shifting the window by hours. An
  // unparseable value becomes an Invalid Date so the check below still 400s.
  const fromParam = sp.get("from");
  const toParam = sp.get("to");
  const fromParts = fromParam ? pktDayFromString(fromParam) : null;
  const toParts = toParam ? pktDayFromString(toParam) : null;
  const nowParts = pktParts(now);
  const from = fromParam
    ? fromParts
      ? pktStartOfDay(fromParts.year, fromParts.month, fromParts.day)
      : new Date(NaN)
    : pktStartOfDay(nowParts.year, nowParts.month, 1);
  const to = toParam
    ? toParts
      ? pktEndOfDay(toParts.year, toParts.month, toParts.day)
      : new Date(NaN)
    : now;
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
    return NextResponse.json({ error: "Choose a valid date range." }, { status: 400 });
  }

  const roles = [
    { role: "sales_tax_payable", label: "Output sales tax on goods - FBR (21201)", normal: "credit" as const },
    { role: "services_tax_payable", label: "Sales tax on services - PRA / SRB (21202)", normal: "credit" as const },
    { role: "input_tax_receivable", label: "Input tax (claimable on supplier bills)", normal: "debit" as const },
    { role: "vendor_payment_wht", label: "WHT deducted from suppliers (payable to FBR)", normal: "credit" as const },
    { role: "wht_receivable", label: "WHT deducted by customers (claimable)", normal: "debit" as const },
    { role: "payroll_wht_payable", label: "WHT deducted from salaries - Sec 149 (21204)", normal: "credit" as const },
    { role: "payroll_eobi_payable", label: "EOBI / PESSI payable (21205)", normal: "credit" as const },
  ];

  const gl = [];
  for (const r of roles) {
    const mapped = await AccountMappingService.resolveAccountOptional({ transactionType: r.role });
    // Mappings are company-level: in a branch view use the same-code tax
    // account from that branch's chart.
    let acc = mapped;
    if (mapped && scope.mode === "one" && scope.branchId && mapped.branchId !== scope.branchId) {
      const branchAccountId = await mapAccountIdToBranch(mapped.id, scope.branchId);
      acc = branchAccountId
        ? await prisma.account.findUnique({ where: { id: branchAccountId } })
        : mapped;
    }
    if (!acc) {
      gl.push({ ...r, account: null, debit: 0, credit: 0, net: 0, openingBalance: 0, closingBalance: 0 });
      continue;
    }
    const [period, before] = await Promise.all([
      prisma.journalLine.aggregate({
        where: { accountId: acc.id, journalEntry: { status: { in: ["posted", "reversed", "reversal"] }, ...bw, date: { gte: from, lte: to } } },
        _sum: { debit: true, credit: true },
      }),
      prisma.journalLine.aggregate({
        where: { accountId: acc.id, journalEntry: { status: { in: ["posted", "reversed", "reversal"] }, ...bw, date: { lt: from } } },
        _sum: { debit: true, credit: true },
      }),
    ]);
    const sign = r.normal === "credit" ? -1 : 1;
    const debit = r2(period._sum.debit || 0);
    const credit = r2(period._sum.credit || 0);
    const opening = r2(sign * ((before._sum.debit || 0) - (before._sum.credit || 0)));
    const net = r2(sign * (debit - credit));
    gl.push({ ...r, account: { code: acc.code, name: acc.name }, debit, credit, net, openingBalance: opening, closingBalance: r2(opening + net) });
  }

  const [invoiceTax, posTax, billTax, vendorWht] = await Promise.all([
    prisma.invoice.aggregate({ where: { ...bw, createdAt: { gte: from, lte: to }, status: { not: "cancelled" } }, _sum: { taxAmount: true, amount: true }, _count: { _all: true } }),
    prisma.posSale.aggregate({ where: { ...bw, createdAt: { gte: from, lte: to }, status: "completed" }, _sum: { taxAmount: true, totalAmount: true }, _count: { _all: true } }),
    prisma.supplierInvoice.aggregate({
      where: { ...bw, invoiceDate: { gte: from, lte: to }, matchStatus: { in: ["approved_for_payment", "paid"] } },
      _sum: { taxAmount: true, totalAmount: true },
      _count: { _all: true },
    }),
    prisma.vendorLedgerEntry.aggregate({ where: { ...bw, postingDate: { gte: from, lte: to } }, _sum: { whtWithheld: true } }),
  ]);

  // The chart has no tax asset accounts, so input tax / WHT receivable may be netted into the same
  // liability account as output tax / WHT payable. Then the account already shows the net figure.
  const sameOutIn = !!gl[0].account && gl[0].account.code === gl[1].account?.code;
  const sameWht = !!gl[2].account && gl[2].account.code === gl[3].account?.code;
  const output = gl[0].net;
  const input = sameOutIn ? 0 : gl[1].net;
  return NextResponse.json({
    branchId: scope.branchId,
    scopeMode: scope.mode,
    from: from.toISOString(),
    to: to.toISOString(),
    gl,
    documents: {
      invoices: { count: invoiceTax._count._all, tax: r2(invoiceTax._sum.taxAmount || 0), total: r2(invoiceTax._sum.amount || 0) },
      pos: { count: posTax._count._all, tax: r2(posTax._sum.taxAmount || 0), total: r2(posTax._sum.totalAmount || 0) },
      supplierBills: { count: billTax._count._all, tax: r2(billTax._sum.taxAmount || 0), total: r2(billTax._sum.totalAmount || 0) },
      supplierWhtFromLedger: r2(vendorWht._sum.whtWithheld || 0),
    },
    netSalesTaxPayable: r2(output - input),
    whtPayable: gl[2].net,
    whtReceivable: sameWht ? 0 : gl[3].net,
    netted: { salesTaxAndInputTaxShareAccount: sameOutIn, whtPayableAndReceivableShareAccount: sameWht },
  });
}
