import { prisma } from "@/lib/prisma";
import { AccountMappingService } from "./AccountMappingService";
import { AccountsPostingService } from "./AccountsPostingService";
import { buildChartOfAccountsTree } from "@/lib/constants/chartOfAccountsHierarchy";
import { accountClass, classContribution, PROFIT_AND_LOSS_TYPES, signedLineBalance } from "@/lib/accountTypes";
import { branchWhere, type BranchScope } from "@/lib/branch/branchContext";

/**
 * Multi-branch (2026-12-15): every statement accepts an optional
 * BranchScope. Scope "one" restricts both the chart (that branch's COA;
 * Main also matches null-branch legacy accounts via branchWhere) and the
 * journal lines (entries stamped with that branch). Scope "all" /
 * omitted is the consolidated company view. Account codes repeat across
 * branches, so group lookups by code are branch-scoped too.
 */

export class FinancialReportingService {
  /**
   * Accounts that belong to the same group as the accounts mapped to the given transaction types
   * (the mapped account's parent group, or the account itself). Returns null when nothing is mapped,
   * so callers can fall back to the legacy code-prefix rule.
   */
  private static async mappedGroupMembers(transactionTypes: string[], scope?: BranchScope): Promise<Set<string> | null> {
    const mappings = await prisma.accountMapping.findMany({
      where: { transactionType: { in: transactionTypes } },
      select: { accountId: true },
    });
    if (!mappings.length) return null;
    const all = await prisma.account.findMany({ where: scope ? branchWhere<any>(scope) : {}, select: { id: true, parentId: true, level: true } });
    const byId = new Map(all.map((a) => [a.id, a]));
    const roots = new Set<string>();
    for (const m of mappings) {
      const acc = byId.get(m.accountId);
      const parent = acc?.parentId ? byId.get(acc.parentId) : undefined;
      // Use the parent group only when it is a sub-category/control (level >= 2), never a top-level class.
      roots.add(parent && parent.level >= 2 ? parent.id : m.accountId);
    }
    // Mappings are company-level: when scoped to a branch whose chart does
    // not contain the mapped account, there is no group to derive — return
    // null so the caller falls back to the (branch-scoped) code rule.
    if (scope?.mode === "one" && ![...roots].some((id) => byId.has(id))) return null;
    const members = new Set<string>();
    for (const a of all) {
      let cur: string | null | undefined = a.id;
      for (let depth = 0; cur && depth < 10; depth++) {
        if (roots.has(cur)) {
          members.add(a.id);
          break;
        }
        cur = byId.get(cur)?.parentId;
      }
    }
    return members;
  }

  /** Every account under the group with this code (all levels), or null when the group does not exist. */
  private static async groupMembersByCode(groupCode: string, scope?: BranchScope): Promise<Set<string> | null> {
    const root = await prisma.account.findFirst({ where: { code: groupCode, ...(scope ? branchWhere<any>(scope) : {}) }, select: { id: true } });
    if (!root) return null;
    const all = await prisma.account.findMany({ where: scope ? branchWhere<any>(scope) : {}, select: { id: true, parentId: true } });
    const byId = new Map(all.map((a) => [a.id, a]));
    const members = new Set<string>();
    for (const a of all) {
      let cur: string | null | undefined = a.id;
      for (let depth = 0; cur && depth < 10; depth++) {
        if (cur === root.id) {
          members.add(a.id);
          break;
        }
        cur = byId.get(cur)?.parentId;
      }
    }
    return members;
  }

  /**
   * Generate Full 4-Level Trial Balance as of a specific date.
   * Pulls all posted journal lines, groups by account, and rolls up from Level 4 to Level 1.
   */
  static async getTrialBalance(asOfDate: Date = new Date(), fromDate?: Date, scope?: BranchScope) {
    // Include deactivated accounts too: their historical postings still belong in the TB/BS.
    const accounts = await prisma.account.findMany({
      where: scope ? branchWhere<any>(scope) : {},
      include: {
        journalLines: {
          where: {
            journalEntry: {
              date: { lte: asOfDate },
              status: { in: ["posted", "reversed", "reversal"] },
              ...(scope ? branchWhere<any>(scope) : {}),
            },
          },
          include: { journalEntry: { select: { date: true } } },
        },
      },
      orderBy: { code: "asc" },
    });

    let totalDebits = 0;
    let totalCredits = 0;
    let totalPeriodDebits = 0;
    let totalPeriodCredits = 0;

    const accountsWithBalance = accounts
      .filter((acc) => acc.isActive || acc.journalLines.length > 0)
      .map((acc) => {
      let balance = 0;
      let accountDebitSum = 0;
      let accountCreditSum = 0;
      let periodDebitSum = 0;
      let periodCreditSum = 0;

      for (const line of acc.journalLines) {
        accountDebitSum += line.debit;
        accountCreditSum += line.credit;

        balance += signedLineBalance(acc.type, line.debit, line.credit);

        if (!fromDate || line.journalEntry.date >= fromDate) {
          periodDebitSum += line.debit;
          periodCreditSum += line.credit;
        }
      }

      totalDebits += accountDebitSum;
      totalCredits += accountCreditSum;
      totalPeriodDebits += periodDebitSum;
      totalPeriodCredits += periodCreditSum;

      const debitTotal = Math.round(accountDebitSum * 100) / 100;
      const creditTotal = Math.round(accountCreditSum * 100) / 100;
      return {
        id: acc.id,
        code: acc.code,
        name: acc.name,
        type: acc.type,
        level: acc.level,
        parentId: acc.parentId,
        branchId: acc.branchId ?? null,
        isActive: acc.isActive,
        debitTotal,
        creditTotal,
        // The statements UI reads `debit` / `credit` for its movement columns; they must
        // carry the same footing totals or every row renders "—".
        debit: debitTotal,
        credit: creditTotal,
        // Movements inside [fromDate, asOfDate] only (equals the totals when no fromDate).
        periodDebit: Math.round(periodDebitSum * 100) / 100,
        periodCredit: Math.round(periodCreditSum * 100) / 100,
        balance: Math.round(balance * 100) / 100,
        entriesCount: acc.journalLines.length,
      };
    });

    const tree = buildChartOfAccountsTree(accountsWithBalance);

    const roundedTotalDebits = Math.round(totalDebits * 100) / 100;
    const roundedTotalCredits = Math.round(totalCredits * 100) / 100;
    const variance = Math.round((roundedTotalDebits - roundedTotalCredits) * 100) / 100;

    return {
      asOfDate,
      fromDate: fromDate || null,
      branchId: scope?.mode === "one" ? scope.branchId : null,
      scopeMode: scope?.mode ?? "all",
      totalDebits: roundedTotalDebits,
      totalCredits: roundedTotalCredits,
      totalDebit: roundedTotalDebits,
      totalCredit: roundedTotalCredits,
      totalPeriodDebit: Math.round(totalPeriodDebits * 100) / 100,
      totalPeriodCredit: Math.round(totalPeriodCredits * 100) / 100,
      variance,
      // Exact to the paisa: a 0.01 variance is a real imbalance, not
      // "balanced" (QA accounts-gl D11 masked 0.01-0.02 at huge magnitudes;
      // the voucher cap now prevents those magnitudes too).
      isInBalance: variance === 0,
      isBalanced: variance === 0,
      // Group rows (levels 1-3) only organise the tree; reports list posting accounts.
      accounts: accountsWithBalance.filter((a) => a.level >= 4),
      tree,
    };
  }

  /**
   * Generate Standard Balance Sheet (Statement of Financial Position).
   * Assets = Liabilities + Equity (Assets - Liabilities = Equity).
   */
  static async getBalanceSheet(asOfDate: Date = new Date(), scope?: BranchScope) {
    const tb = await this.getTrialBalance(asOfDate, undefined, scope);

    // Group accounts by Type
    // Contra-assets (15190 Accumulated Depreciation) are listed with the assets as a minus figure.
    const assetAccounts = tb.accounts
      .filter((a) => accountClass(a.type) === "asset")
      .map((a) => (a.type === "contra_asset" ? { ...a, balance: -a.balance } : a));
    const liabilityAccounts = tb.accounts.filter((a) => a.type === "liability");
    // Long-term liabilities = the "22" group; everything else is current.
    const longTermGroup = await this.groupMembersByCode("22", scope);
    const equityAccounts = tb.accounts.filter((a) => a.type === "equity");
    const revenueAccounts = tb.accounts.filter((a) => accountClass(a.type) === "revenue");
    const expenseAccounts = tb.accounts.filter((a) => accountClass(a.type) === "expense");

    const totalAssets = Math.round(assetAccounts.reduce((sum, a) => sum + a.balance, 0) * 100) / 100;
    const totalLiabilities = Math.round(liabilityAccounts.reduce((sum, a) => sum + a.balance, 0) * 100) / 100;
    const baseEquity = Math.round(equityAccounts.reduce((sum, a) => sum + a.balance, 0) * 100) / 100;

    // Current Year Net Income (Revenue - Expenses) that hasn't been closed into Retained Earnings yet
    const currentRevenue = revenueAccounts.reduce((sum, a) => sum + classContribution(a.type, a.balance), 0);
    const currentExpenses = expenseAccounts.reduce((sum, a) => sum + classContribution(a.type, a.balance), 0);
    const currentPeriodNetIncome = Math.round((currentRevenue - currentExpenses) * 100) / 100;

    const totalEquity = Math.round((baseEquity + currentPeriodNetIncome) * 100) / 100;
    const totalLiabilitiesAndEquity = Math.round((totalLiabilities + totalEquity) * 100) / 100;
    const accountingEquationDifference = Math.round((totalAssets - totalLiabilitiesAndEquity) * 100) / 100;

    // Fixed assets = the "15" Fixed Assets group (fallback: group of the account mapped to fixed_asset_cost, then 15xxx codes).
    const fixedGroup = (await this.groupMembersByCode("15", scope)) || (await this.mappedGroupMembers(["fixed_asset_cost"], scope));
    const isFixed = (a: { id: string; code: string }) => (fixedGroup ? fixedGroup.has(a.id) : a.code.startsWith("15"));
    const currentAssetsList = assetAccounts.filter((a) => !isFixed(a));
    const fixedAssetsList = assetAccounts.filter((a) => isFixed(a));
    const currentAssetsTotal = Math.round(currentAssetsList.reduce((s, a) => s + a.balance, 0) * 100) / 100;
    const fixedAssetsTotal = Math.round(fixedAssetsList.reduce((s, a) => s + a.balance, 0) * 100) / 100;

    return {
      asOfDate,
      branchId: scope?.mode === "one" ? scope.branchId : null,
      scopeMode: scope?.mode ?? "all",
      assets: {
        total: totalAssets,
        totalAssets,
        accounts: assetAccounts,
        currentAssets: {
          total: currentAssetsTotal,
          accounts: currentAssetsList,
        },
        fixedAssets: {
          total: fixedAssetsTotal,
          accounts: fixedAssetsList,
        },
      },
      liabilities: {
        total: totalLiabilities,
        accounts: liabilityAccounts,
        currentLiabilities: {
          total: Math.round(liabilityAccounts.filter((a) => !longTermGroup?.has(a.id)).reduce((s, a) => s + a.balance, 0) * 100) / 100,
          accounts: liabilityAccounts.filter((a) => !longTermGroup?.has(a.id)),
        },
        longTermLiabilities: {
          total: Math.round(liabilityAccounts.filter((a) => longTermGroup?.has(a.id)).reduce((s, a) => s + a.balance, 0) * 100) / 100,
          accounts: liabilityAccounts.filter((a) => longTermGroup?.has(a.id)),
        },
      },
      equity: {
        total: totalEquity,
        baseEquity,
        currentPeriodNetIncome,
        accounts: equityAccounts,
      },
      totalLiabilitiesAndEquity,
      accountingEquationDifference,
      discrepancy: accountingEquationDifference,
      isBalanced: accountingEquationDifference === 0,
    };
  }

  /**
   * Generate Income Statement (Profit and Loss Statement).
   * Net Profit = Revenue - COGS - Operating Expenses.
   */
  static async getIncomeStatement(fromDate: Date, toDate: Date = new Date(), scope?: BranchScope) {
    const journalLines = await prisma.journalLine.findMany({
      where: {
        journalEntry: {
          date: { gte: fromDate, lte: toDate },
          status: { in: ["posted", "reversed", "reversal"] },
          ...(scope ? branchWhere<any>(scope) : {}),
        },
        // Deactivated accounts keep their history in the P&L for the period.
        account: {
          type: { in: [...PROFIT_AND_LOSS_TYPES] },
        },
      },
      include: {
        account: true,
      },
    });

    const accountMap = new Map<string, { id: string; code: string; name: string; type: string; balance: number }>();

    for (const line of journalLines) {
      const acc = line.account;
      if (!accountMap.has(acc.code)) {
        accountMap.set(acc.code, { id: acc.id, code: acc.code, name: acc.name, type: acc.type, balance: 0 });
      }

      const item = accountMap.get(acc.code)!;
      item.balance += signedLineBalance(acc.type, line.debit, line.credit);
    }

    // `amount` is the class contribution the P&L UI renders per line; it
    // was missing, so every line showed PKR 0 while totals (computed from
    // balance) were non-zero — lines must foot to their section total.
    const accountsList = Array.from(accountMap.values()).map((a) => ({
      ...a,
      balance: Math.round(a.balance * 100) / 100,
      amount: Math.round(classContribution(a.type, a.balance) * 100) / 100,
    }));

    const revenueAccounts = accountsList.filter((a) => accountClass(a.type) === "revenue");
    // Cost of sales = everything under the "50" group (materials + direct job costs incl. technician wages).
    const cogsGroup = (await this.groupMembersByCode("50", scope)) ||
      (await this.mappedGroupMembers(["inventory_cogs_expense", "inventory_return_cogs"], scope));
    const isCogs = (a: { id: string; code: string; type: string }) =>
      accountClass(a.type) === "expense" && (cogsGroup ? cogsGroup.has(a.id) : a.code.startsWith("5"));
    const cogsAccounts = accountsList.filter((a) => isCogs(a));
    const opexAccounts = accountsList.filter((a) => accountClass(a.type) === "expense" && !isCogs(a));

    const totalGrossRevenue = Math.round(
      revenueAccounts.reduce((sum, a) => sum + classContribution(a.type, a.balance), 0) * 100
    ) / 100;

    const totalCogs = Math.round(cogsAccounts.reduce((sum, a) => sum + classContribution(a.type, a.balance), 0) * 100) / 100;
    const grossProfit = Math.round((totalGrossRevenue - totalCogs) * 100) / 100;

    const totalOpex = Math.round(opexAccounts.reduce((sum, a) => sum + classContribution(a.type, a.balance), 0) * 100) / 100;
    const netOperatingProfit = Math.round((grossProfit - totalOpex) * 100) / 100;

    return {
      fromDate,
      toDate,
      startDate: fromDate,
      endDate: toDate,
      branchId: scope?.mode === "one" ? scope.branchId : null,
      scopeMode: scope?.mode ?? "all",
      revenue: {
        total: totalGrossRevenue,
        accounts: revenueAccounts,
      },
      costOfGoodsSold: {
        total: totalCogs,
        accounts: cogsAccounts,
      },
      cogs: {
        total: totalCogs,
        accounts: cogsAccounts,
      },
      grossProfit,
      grossMargin: totalGrossRevenue > 0 ? Math.round((grossProfit / totalGrossRevenue) * 1000) / 10 : 0,
      operatingExpenses: {
        total: totalOpex,
        accounts: opexAccounts,
      },
      netOperatingProfit,
      netIncome: netOperatingProfit,
      isProfitable: netOperatingProfit >= 0,
      netMarginPercent: totalGrossRevenue > 0 ? Math.round((netOperatingProfit / totalGrossRevenue) * 1000) / 10 : 0,
      netProfitMargin: totalGrossRevenue > 0 ? Math.round((netOperatingProfit / totalGrossRevenue) * 1000) / 10 : 0,
    };
  }

  /**
   * Generate Cash Flow Statement (Indirect Method).
   * Net Income + Non-Cash Depreciation +/- Changes in Working Capital (AR, AP, Inventory).
   */
  static async getCashFlowStatement(fromDate: Date, toDate: Date = new Date(), scope?: BranchScope) {
    const incomeStmt = await this.getIncomeStatement(fromDate, toDate, scope);
    const netIncome = incomeStmt.netOperatingProfit;

    // Resolve GL proxies with safe fallbacks (never crash if an optional mapping is unconfigured)
    const resolveSafe = async (type: string, fallbackCode: string, fallbackType: string) => {
      // Branch-scoped statement: account mappings are company-level (they
      // point at one branch's account), so resolve the same code inside
      // this branch's chart instead.
      if (scope?.mode === "one") {
        return await prisma.account.findFirst({
          where: { code: fallbackCode, type: fallbackType, isActive: true, ...branchWhere<any>(scope) },
        });
      }
      try {
        return await AccountMappingService.resolveAccount({ transactionType: type });
      } catch {
        return await prisma.account.findFirst({
          where: {
            // Fallback by legacy code only. Matching "any account of this type" would pick a random
            // asset/liability and silently mis-state the cash flow.
            code: fallbackCode,
            type: fallbackType,
            isActive: true,
          },
        });
      }
    };

    const [deprAcc, arAcc, invAcc, apAcc, cashAcc, bankAcc] = await Promise.all([
      resolveSafe("depreciation_expense", "5", "expense"),
      resolveSafe("ar_control", "11201", "asset"),
      resolveSafe("inventory_cogs_asset", "11301", "asset"),
      resolveSafe("ap_control", "21101", "liability"),
      resolveSafe("customer_payment_receiving", "11101", "asset"),
      resolveSafe("bank_operating", "11103", "asset"),
    ]);
    // Cash = every cash/bank posting account in the chart (Cash & Bank group 1110 or a
    // configured Financial Account), not only the two mapped ones and not only the Setup
    // configuration — 11105 Cash with Technicians was silently left out of ending cash
    // whenever it was not itself a configured Financial Account.
    const chartCashBank = await prisma.account.findMany({
      where: { isActive: true, level: 4, type: "asset", ...(scope ? branchWhere<any>(scope) : {}) },
      include: {
        parent: { select: { code: true } },
        financialAccount: { select: { id: true } },
      },
    });
    const cashBankIds = chartCashBank
      .filter((a) => AccountsPostingService.isCashBankAccount(a))
      .map((a) => a.id);
    const configuredCash = await prisma.financialAccount.findMany({ where: { isActive: true, ...(scope ? branchWhere<any>(scope) : {}) }, select: { ledgerAccountId: true } });
    const cashAccountIds = Array.from(
      new Set([cashAcc?.id, bankAcc?.id, ...configuredCash.map((c) => c.ledgerAccountId), ...cashBankIds].filter(Boolean) as string[])
    );

    // 1. Depreciation (Non-Cash Expense)
    let depreciationAdjustment = 0;
    if (deprAcc) {
      const deprLines = await prisma.journalLine.findMany({
        where: {
          accountId: deprAcc.id,
          journalEntry: {
            date: { gte: fromDate, lte: toDate },
            status: { in: ["posted", "reversed", "reversal"] },
            ...(scope ? branchWhere<any>(scope) : {}),
          },
        },
      });
      depreciationAdjustment = Math.round(deprLines.reduce((sum, l) => sum + (l.debit - l.credit), 0) * 100) / 100;
    }

    // 2. Working Capital Changes
    // Change in AR (1100): Increase in AR reduces cash, decrease in AR increases cash
    let changeInAr = 0;
    if (arAcc) {
      const arLines = await prisma.journalLine.findMany({
        where: {
          accountId: arAcc.id,
          journalEntry: {
            date: { gte: fromDate, lte: toDate },
            status: { in: ["posted", "reversed", "reversal"] },
            ...(scope ? branchWhere<any>(scope) : {}),
          },
        },
      });
      changeInAr = Math.round(arLines.reduce((sum, l) => sum + (l.debit - l.credit), 0) * 100) / 100;
    }

    // Change in Inventory (1200): Increase in Inventory reduces cash
    let changeInInventory = 0;
    if (invAcc) {
      const invLines = await prisma.journalLine.findMany({
        where: {
          accountId: invAcc.id,
          journalEntry: {
            date: { gte: fromDate, lte: toDate },
            status: { in: ["posted", "reversed", "reversal"] },
            ...(scope ? branchWhere<any>(scope) : {}),
          },
        },
      });
      changeInInventory = Math.round(invLines.reduce((sum, l) => sum + (l.debit - l.credit), 0) * 100) / 100;
    }

    // Change in AP (2000): Increase in AP increases cash (delayed payment)
    let changeInAp = 0;
    if (apAcc) {
      const apLines = await prisma.journalLine.findMany({
        where: {
          accountId: apAcc.id,
          journalEntry: {
            date: { gte: fromDate, lte: toDate },
            status: { in: ["posted", "reversed", "reversal"] },
            ...(scope ? branchWhere<any>(scope) : {}),
          },
        },
      });
      changeInAp = Math.round(apLines.reduce((sum, l) => sum + (l.credit - l.debit), 0) * 100) / 100;
    }

    // Net Cash from Operating Activities
    const netWorkingCapital = Math.round((changeInAp - changeInAr - changeInInventory) * 100) / 100;
    const netCashFromOperations = Math.round(
      (netIncome + depreciationAdjustment + netWorkingCapital) * 100
    ) / 100;

    // Cash balances
    const cashAccounts = await prisma.account.findMany({
      where: {
        id: { in: cashAccountIds },
      },
      include: {
        journalLines: {
          where: {
            journalEntry: {
              date: { lte: toDate },
              status: { in: ["posted", "reversed", "reversal"] },
              ...(scope ? branchWhere<any>(scope) : {}),
            },
          },
        },
      },
    });

    const endingCash = Math.round(
      cashAccounts.reduce(
        (sum, a) => sum + a.journalLines.reduce((s, l) => s + (l.debit - l.credit), 0),
        0
      ) * 100
    ) / 100;

    const beginningCash = Math.round((endingCash - netCashFromOperations) * 100) / 100;

    return {
      fromDate,
      toDate,
      startDate: fromDate,
      endDate: toDate,
      branchId: scope?.mode === "one" ? scope.branchId : null,
      scopeMode: scope?.mode ?? "all",
      operatingActivities: {
        total: netCashFromOperations,
        netIncome,
        depreciation: depreciationAdjustment,
        workingCapitalChanges: netWorkingCapital,
        nonCashAdjustments: {
          depreciation: depreciationAdjustment,
        },
        workingCapitalBreakdown: {
          changeInAccountsReceivable: -changeInAr,
          changeInInventory: -changeInInventory,
          changeInAccountsPayable: changeInAp,
        },
        netCashFromOperations,
      },
      investingActivities: {
        total: 0,
        capitalExpenditures: 0,
      },
      financingActivities: {
        total: 0,
        equityChanges: 0,
      },
      netCashChange: netCashFromOperations,
      beginningCash,
      endingCash,
    };
  }
}
