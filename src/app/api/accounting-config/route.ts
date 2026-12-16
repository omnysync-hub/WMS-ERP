export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, resolveJobsActor } from "@/lib/auth/erpActor";
import { accountingPolicyReadiness } from "@/lib/accountingConfig";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";

export async function GET(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return resolved.error;
  if (!resolved.actor.role || resolved.actor.role === "anonymous") {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }

  const [settings, financialAccounts] = await Promise.all([
    prisma.companySettings.findFirst(),
    prisma.financialAccount.findMany({
      where: { isActive: true },
      include: { ledgerAccount: true },
      orderBy: [{ isDefault: "desc" }, { name: "asc" }],
    }),
  ]);

  if (!settings) {
    return NextResponse.json({
      invoice: { prefix: "", nextNumber: 1, padding: 4 },
      taxRules: [],
      paymentMethods: [],
      agingBuckets: [30, 60, 90],
      expenseCategories: [],
      financialAccounts: [],
      cashBankAccounts: [],
      complete: false,
    });
  }

  const readiness = accountingPolicyReadiness(settings);
  const expenseAccountIds = [...new Set(readiness.expenseCategories.map((item) => item.accountId).filter(Boolean))];
  const expenseAccounts = expenseAccountIds.length ? await prisma.account.findMany({ where: { id: { in: expenseAccountIds } }, select: { id: true, code: true, name: true } }) : [];
  const expenseAccountMap = new Map(expenseAccounts.map((account) => [account.id, account]));

  // Items 7+8 (client batch 2026-12-08): the FULL cash & bank picker list,
  // derived from the chart exactly like the accounts cashbook (active
  // level-4 asset ledgers under the Cash & Bank group or linked to a
  // Financial Account) — the configured-FinancialAccount list above only
  // holds the handful of accounts set up in onboarding, which is why the
  // disbursement picker "did not show all accounts". Each entry carries
  // its live GL balance so pickers can show the balance next to the name.
  const leafAccounts = await prisma.account.findMany({
    where: { isActive: true, level: 4, type: "asset" },
    include: {
      parent: { select: { code: true } },
      financialAccount: { select: { id: true, isDefault: true } },
    },
    orderBy: { code: "asc" },
  });
  const cashBankLeaves = leafAccounts.filter((a) => AccountsPostingService.isCashBankAccount(a));
  const balanceRows = cashBankLeaves.length
    ? await prisma.journalLine.groupBy({
        by: ["accountId"],
        where: {
          accountId: { in: cashBankLeaves.map((a) => a.id) },
          journalEntry: { status: { in: ["posted", "reversed", "reversal"] } },
        },
        _sum: { debit: true, credit: true },
      })
    : [];
  const balanceByAccount = new Map(
    balanceRows.map((r) => [r.accountId, Math.round(((r._sum.debit || 0) - (r._sum.credit || 0)) * 100) / 100])
  );
  // M1 (deep audit 2026-12-16): account names/codes feed pickers in many
  // roles, but live cash/bank BALANCES are finance data. Roles without a
  // finance permission get balance: null instead of the GL figure.
  const canSeeBalances = [
    "accounts.general_ledger",
    "accounts.financial_reports",
    "accounts.cashier_register",
    "settings.accounting",
    "hrm.payroll",
    "hrm.payroll_disburse",
    "hrm.advances",
  ].some((k) => actorHasPermission(resolved.actor, k));
  const cashBankAccounts = cashBankLeaves.map((a) => ({
    id: a.id,
    code: a.code,
    name: a.name,
    balance: canSeeBalances ? balanceByAccount.get(a.id) ?? 0 : null,
    isDefault: Boolean((a as any).financialAccount?.isDefault),
  }));
  const visibleFinancialAccounts = canSeeBalances
    ? financialAccounts
    : financialAccounts.map((fa: any) => ({
        ...fa,
        ledgerAccount: fa.ledgerAccount
          ? { id: fa.ledgerAccount.id, code: fa.ledgerAccount.code, name: fa.ledgerAccount.name }
          : fa.ledgerAccount,
      }));

  return NextResponse.json({
    invoice: {
      prefix: settings.invoicePrefix,
      nextNumber: settings.invoiceNextNumber,
      padding: settings.invoiceNumberPadding,
    },
    taxRules: readiness.taxRules,
    paymentMethods: readiness.paymentMethods,
    agingBuckets: readiness.agingBuckets,
    expenseCategories: readiness.expenseCategories.map((item) => ({ ...item, account: expenseAccountMap.get(item.accountId) || null })),
    financialAccounts: visibleFinancialAccounts,
    cashBankAccounts,
    complete: readiness.complete && settings.financialAccountsCompleted,
  });
}
