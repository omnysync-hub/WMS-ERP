/**
 * Branch financial reports (multi-branch slice 13): per-branch P&L, trial
 * balance and cashbook summary, the All-Branches consolidated statements
 * (chart of accounts mapped across branches by account CODE), and the
 * branch-comparison table (jobs / revenue / expenses / profit / cash).
 *
 * How a journal line gets its branch: through its Account. Every branch owns
 * a copy of the chart (Account.branchId + @@unique([branchId, code])), so a
 * branch's ledger is exactly the lines posted to that branch's accounts.
 * Legacy rows with Account.branchId = null belong to the Main Branch (the
 * contract's null = Main rule), and legacy Job.branchId = null jobs count
 * under Main too. This needs no JournalEntry.branchId and stays correct even
 * for entries posted before branch stamping existed.
 *
 * Definitions deliberately mirror the existing single-branch reports so a
 * one-branch install reconciles to the paisa with Accounts > Statements:
 *  - posted / reversed / reversal entries only (FinancialReportingService);
 *  - signed balances via lib/accountTypes (signedLineBalance /
 *    classContribution), contra accounts reducing their class;
 *  - cost of sales = expense accounts under the "50" group, falling back to
 *    5xxxx codes when the group is absent (getIncomeStatement's rule);
 *  - cash/bank accounts = AccountsPostingService.isCashBankAccount (Cash &
 *    Bank group 1110 leaves + configured Financial Accounts), the same set
 *    the cashbook view uses. Cashbook receipts/payments are period debit /
 *    credit movement on those accounts, so a transfer between two of the
 *    same branch's own cash accounts inflates both sides — exactly as the
 *    existing cashbook "ALL" view behaves.
 *
 * Consolidation maps accounts by code and sums them. No inter-branch
 * elimination is applied: inter-branch receivable/payable balances are shown
 * gross (they net to zero across branches when both sides are posted).
 *
 * Authorization (authorizeBranchReports): identity from the live DB session
 * (authenticateErpRequest) plus a fresh ErpUser.branchId read, then
 * resolveBranchScope (lib/branch/branchContext) for the allowed-branch set.
 * The wms_branch cookie / x-branch-id header is only a scope selector: it
 * never widens access, and a super admin pinned to one branch in the
 * switcher may still explicitly request another branch's report or the
 * consolidated statements — the explicit branchId is checked against the
 * actor's grants, not against the switcher selection.
 *  - Consolidated (all branches) and the full comparison: Super Admin only
 *    (role "admin" with no home branch) holding reports.consolidated, a
 *    super-admin-only permission key (lib/permissions).
 *  - A branch admin / branch user sees only branches they are granted
 *    (home branch + UserBranchAccess), and needs accounts.financial_reports
 *    (branch_admin holds it by default; a Settings role edit can revoke it).
 *
 * NOTE for the coordinator: Branch / branchId delegates are reached through
 * `any` casts because the generated Prisma client in this worktree predates
 * the branch schema (same precedent as src/app/api/branches/_branchApi.ts).
 * After `prisma generate` on the integrated tree the casts can be dropped
 * without behaviour change.
 */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { authenticateErpRequest } from "@/lib/auth/webAuth";
import { actorHasPermission } from "@/lib/auth/erpActor";
import {
  accountClass,
  classContribution,
  PROFIT_AND_LOSS_TYPES,
  signedLineBalance,
} from "@/lib/accountTypes";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { JOB_COMPLETED_STATUSES } from "@/lib/jobStatus";
import {
  isBranchAccessError,
  resolveBranchScope,
  type BranchScope,
} from "@/lib/branch/branchContext";
import { pktDayFromString, pktEndOfDay, pktParts, pktStartOfDay } from "@/lib/pktTime";

const POSTED_STATUSES = ["posted", "reversed", "reversal"];
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Synthetic Main Branch used until the Branch table is seeded/migrated. */
export const LEGACY_MAIN_BRANCH_ID = "legacy-main";

export class BranchReportError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = "BRANCH_REPORT_ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface BranchRef {
  id: string;
  code: string;
  name: string;
  isMain: boolean;
  isActive: boolean;
}

export interface ReportRange {
  from: Date;
  to: Date;
  /** PKT calendar days, YYYY-MM-DD. */
  fromDay: string;
  toDay: string;
}

export interface ReportAccountRow {
  code: string;
  name: string;
  type: string;
  level: number;
  /** How many branch charts contributed to this row (1 for a single branch). */
  branchCount: number;
  /** Cumulative movement up to the range end (trial-balance footing). */
  debitTotal: number;
  creditTotal: number;
  /** Movement inside the range. */
  periodDebit: number;
  periodCredit: number;
  /** Cumulative balance in the account's normal direction. */
  balance: number;
  /** Period contribution to its statement class (P&L line amount). */
  amount: number;
}

export interface BranchFinancials {
  branch: BranchRef & { consolidated: boolean };
  profitAndLoss: {
    revenue: { total: number; accounts: ReportAccountRow[] };
    costOfGoodsSold: { total: number; accounts: ReportAccountRow[] };
    grossProfit: number;
    grossMarginPercent: number;
    operatingExpenses: { total: number; accounts: ReportAccountRow[] };
    /** COGS + operating expenses. */
    totalExpenses: number;
    netProfit: number;
    netMarginPercent: number;
    isProfitable: boolean;
  };
  trialBalance: {
    asOf: string;
    totalDebits: number;
    totalCredits: number;
    totalPeriodDebits: number;
    totalPeriodCredits: number;
    variance: number;
    isBalanced: boolean;
    accounts: ReportAccountRow[];
  };
  cashbook: {
    openingBalance: number;
    totalReceipts: number;
    totalPayments: number;
    periodNet: number;
    closingBalance: number;
    accounts: Array<{
      code: string;
      name: string;
      branchCount: number;
      openingBalance: number;
      receipts: number;
      payments: number;
      closingBalance: number;
    }>;
  };
}

export interface BranchComparisonRow {
  branch: BranchRef;
  jobsCreated: number;
  jobsCompleted: number;
  revenue: number;
  expenses: number;
  profit: number;
  marginPercent: number;
  cashOpening: number;
  cashReceipts: number;
  cashPayments: number;
  cashClosing: number;
}

/* ------------------------------------------------------------------ */
/* Range parsing (PKT calendar days, same rules as financial statements) */
/* ------------------------------------------------------------------ */

const dayString = (p: { year: number; month: number; day: number }) =>
  `${p.year}-${String(p.month + 1).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;

/**
 * Parse ?from=&to= as PKT days. Defaults: first of the current PKT month to
 * today (PKT). Throws BranchReportError(400) on a bad or reversed range.
 */
export function parseReportRange(searchParams: URLSearchParams): ReportRange {
  const fromRaw = searchParams.get("from");
  const toRaw = searchParams.get("to");
  const fromParts = fromRaw ? pktDayFromString(fromRaw) : null;
  const toParts = toRaw ? pktDayFromString(toRaw) : null;
  if ((fromRaw && !fromParts) || (toRaw && !toParts)) {
    throw new BranchReportError("Invalid report date. Use a real calendar date as YYYY-MM-DD.", 400, "INVALID_DATE");
  }
  const today = pktParts();
  const fromP = fromParts || { year: today.year, month: today.month, day: 1 };
  const toP = toParts || today;
  const from = pktStartOfDay(fromP.year, fromP.month, fromP.day);
  const to = pktEndOfDay(toP.year, toP.month, toP.day);
  if (from > to) {
    throw new BranchReportError("Report 'from' date must be on or before 'to' date.", 400, "INVALID_DATE_RANGE");
  }
  return { from, to, fromDay: dayString(fromP), toDay: dayString(toP) };
}

/* ------------------------------------------------------------------ */
/* Authorization                                                        */
/* ------------------------------------------------------------------ */

export interface BranchReportActor {
  userId: string;
  name: string;
  role: string;
  homeBranchId: string | null;
  isSuperAdmin: boolean;
  isBranchAdmin: boolean;
  /** "all" only for super admins. */
  allowedBranchIds: string[] | "all";
  canViewConsolidated: boolean;
  scope: BranchScope;
}

function jsonError(message: string, status: number, code: string) {
  return NextResponse.json(
    { error: message, code },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

/**
 * Resolve the caller and gate branch reports. Returns { error } (401/403/503)
 * instead of throwing, mirroring resolveBranchActor in the branches API.
 */
export async function authorizeBranchReports(
  req: NextRequest
): Promise<
  | { actor: BranchReportActor; error?: undefined }
  | { actor?: undefined; error: NextResponse }
> {
  let auth: Awaited<ReturnType<typeof authenticateErpRequest>>;
  try {
    auth = await authenticateErpRequest(req);
  } catch {
    return { error: jsonError("Session check unavailable. Retry.", 503, "SESSION_CHECK_UNAVAILABLE") };
  }
  if (!auth) return { error: jsonError("Sign in required.", 401, "UNAUTHORIZED") };

  const role = (auth.user.role || "").toLowerCase();
  // Fresh read: a branch reassignment must take effect immediately, and
  // branchId is not trusted from any client-supplied value.
  let homeBranchId: string | null = null;
  try {
    const row = await (prisma as any).erpUser.findUnique({
      where: { id: auth.user.id },
      select: { branchId: true, status: true },
    });
    if (!row || row.status === "suspended") {
      return { error: jsonError("This account is suspended.", 403, "PERMISSION_DENIED") };
    }
    homeBranchId = row.branchId ?? null;
  } catch {
    // Pre-migration database without the branchId column: legacy behaviour
    // (admin = super admin) rather than a 500.
    homeBranchId = null;
  }

  const isSuperAdmin = role === "admin" && !homeBranchId;
  const isBranchAdmin = role === "branch_admin";
  const overrides = (auth.user as any).permissionOverrides || {};
  const permissionActor = { role, overrides };

  // Consolidated reporting is super-admin only, enforced twice: the actor
  // shape AND the super-admin-only permission key (which actorHasPermission
  // hard-denies to everyone else once the auth slice lands).
  const canViewConsolidated =
    isSuperAdmin && actorHasPermission(permissionActor, "reports.consolidated");

  if (!canViewConsolidated && !actorHasPermission(permissionActor, "accounts.financial_reports")) {
    return {
      error: jsonError(
        "You do not have permission to view financial reports.",
        403,
        "PERMISSION_DENIED"
      ),
    };
  }

  // Allowed-branch set from the core branch scope (home branch +
  // UserBranchAccess grants; legacy unassigned users scope to Main).
  let scope: BranchScope;
  try {
    scope = await resolveBranchScope(req, {
      id: auth.user.id,
      role,
      name: auth.user.name || auth.user.username,
      branchId: homeBranchId,
      isSuperAdmin,
    });
  } catch (err) {
    if (isBranchAccessError(err)) {
      return { error: jsonError(err.message, err.status, err.code) };
    }
    throw err;
  }

  return {
    actor: {
      userId: auth.user.id,
      name: auth.user.name || auth.user.username,
      role,
      homeBranchId,
      isSuperAdmin,
      isBranchAdmin,
      allowedBranchIds: scope.allowedBranchIds,
      canViewConsolidated,
      scope,
    },
  };
}

/** Throw 403 unless the actor may see this branch ("all" = consolidated). */
export function assertCanViewBranchReport(actor: BranchReportActor, branchId: string): void {
  if (branchId === "all") {
    if (!actor.canViewConsolidated) {
      throw new BranchReportError(
        "Consolidated all-branch reports are available to the Super Admin only.",
        403,
        "PERMISSION_DENIED"
      );
    }
    return;
  }
  if (actor.allowedBranchIds === "all") return;
  if (actor.allowedBranchIds.includes(branchId)) return;
  // Pre-seed legacy install: the only "branch" is the synthetic Main, and a
  // branch user with no home branch yet is looking at that same ledger.
  if (branchId === LEGACY_MAIN_BRANCH_ID && actor.allowedBranchIds.length === 0) return;
  throw new BranchReportError(
    "You can only view reports for your own branch.",
    403,
    "PERMISSION_DENIED"
  );
}

/* ------------------------------------------------------------------ */
/* Ledger loading                                                       */
/* ------------------------------------------------------------------ */

interface LedgerAccount {
  id: string;
  code: string;
  name: string;
  type: string;
  level: number;
  isActive: boolean;
  parentId: string | null;
  branchId: string | null;
  parent: { code: string } | null;
  financialAccount: { id: string } | null;
  cumDebit: number;
  cumCredit: number;
  periodDebit: number;
  periodCredit: number;
  isCogs: boolean;
  isCashBank: boolean;
}

interface Ledger {
  branches: BranchRef[];
  mainBranchId: string;
  accounts: LedgerAccount[];
}

async function listBranches(): Promise<BranchRef[]> {
  try {
    const rows = await (prisma as any).branch.findMany({
      orderBy: [{ isMain: "desc" }, { code: "asc" }],
      select: { id: true, code: true, name: true, isMain: true, isActive: true },
    });
    if (rows.length) {
      return rows.map((b: any) => ({
        id: b.id,
        code: b.code,
        name: b.name,
        isMain: Boolean(b.isMain),
        isActive: b.isActive !== false,
      }));
    }
  } catch {
    /* Branch table not migrated yet — fall through to the legacy Main. */
  }
  return [{ id: LEGACY_MAIN_BRANCH_ID, code: "MAIN", name: "Main Branch", isMain: true, isActive: true }];
}

/**
 * Load every branch chart plus two journal aggregates (cumulative to the
 * range end, and movement inside the range). One pass serves the comparison
 * table, any single branch, and the consolidated statements, so all three
 * always agree with each other.
 */
async function loadLedger(range: ReportRange): Promise<Ledger> {
  const branches = await listBranches();
  const main = branches.find((b) => b.isMain) || branches[0];

  const accountRows: any[] = await (prisma as any).account.findMany({
    orderBy: { code: "asc" },
    select: {
      id: true,
      code: true,
      name: true,
      type: true,
      level: true,
      isActive: true,
      parentId: true,
      branchId: true,
      parent: { select: { code: true } },
      financialAccount: { select: { id: true } },
    },
  });

  const [cumulative, period] = await Promise.all([
    prisma.journalLine.groupBy({
      by: ["accountId"],
      where: {
        journalEntry: { status: { in: POSTED_STATUSES }, date: { lte: range.to } },
      },
      _sum: { debit: true, credit: true },
    }),
    prisma.journalLine.groupBy({
      by: ["accountId"],
      where: {
        journalEntry: {
          status: { in: POSTED_STATUSES },
          date: { gte: range.from, lte: range.to },
        },
      },
      _sum: { debit: true, credit: true },
    }),
  ]);
  const cumByAccount = new Map(cumulative.map((g) => [g.accountId, g._sum]));
  const periodByAccount = new Map(period.map((g) => [g.accountId, g._sum]));

  // Cost-of-sales membership: expense account under the "50" group of its own
  // branch chart (ancestor chain by parentId). When a chart has no "50"
  // group, getIncomeStatement's 5xxxx fallback applies to that chart.
  const byId = new Map(accountRows.map((a) => [a.id, a]));
  const chartsWithCogsGroup = new Set(
    accountRows.filter((a) => a.code === "50").map((a) => a.branchId ?? LEGACY_MAIN_BRANCH_ID)
  );
  const isCogsAccount = (a: any): boolean => {
    if (accountClass(a.type) !== "expense") return false;
    const chartKey = a.branchId ?? LEGACY_MAIN_BRANCH_ID;
    if (!chartsWithCogsGroup.has(chartKey)) return a.code.startsWith("5");
    let cur: any = a;
    for (let depth = 0; cur && depth < 10; depth++) {
      if (cur.code === "50") return true;
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    return false;
  };

  const accounts: LedgerAccount[] = accountRows.map((a) => {
    const cum = cumByAccount.get(a.id);
    const per = periodByAccount.get(a.id);
    return {
      ...a,
      branchId: a.branchId ?? null,
      cumDebit: cum?.debit || 0,
      cumCredit: cum?.credit || 0,
      periodDebit: per?.debit || 0,
      periodCredit: per?.credit || 0,
      isCogs: isCogsAccount(a),
      isCashBank: AccountsPostingService.isCashBankAccount(a),
    };
  });

  return { branches, mainBranchId: main.id, accounts };
}

/** Accounts belonging to one branch (Main also owns legacy null-branch rows). */
function branchAccounts(ledger: Ledger, branchId: string): LedgerAccount[] {
  if (branchId === LEGACY_MAIN_BRANCH_ID) {
    return ledger.accounts.filter((a) => !a.branchId);
  }
  const isMain = branchId === ledger.mainBranchId;
  return ledger.accounts.filter(
    (a) => a.branchId === branchId || (isMain && !a.branchId)
  );
}

/* ------------------------------------------------------------------ */
/* Statement building                                                   */
/* ------------------------------------------------------------------ */

interface MergedRow extends ReportAccountRow {
  isCogs: boolean;
  isCashBank: boolean;
  rawCumDebit: number;
  rawCumCredit: number;
  rawPeriodDebit: number;
  rawPeriodCredit: number;
}

/**
 * Merge posting accounts (level >= 4) by code. For a single branch each code
 * appears once; consolidated, the same code from every branch chart sums
 * into one row, named from the Main Branch chart when it has that code.
 * Inactive accounts with historical postings stay in, as in the existing
 * trial balance.
 */
function mergeByCode(accounts: LedgerAccount[], mainBranchId: string): MergedRow[] {
  const ordered = [...accounts].sort((a, b) => {
    const aMain = !a.branchId || a.branchId === mainBranchId ? 0 : 1;
    const bMain = !b.branchId || b.branchId === mainBranchId ? 0 : 1;
    return aMain - bMain || a.code.localeCompare(b.code);
  });
  const byCode = new Map<string, MergedRow>();
  const branchesByCode = new Map<string, Set<string>>();
  for (const a of ordered) {
    if (a.level < 4) continue;
    if (!a.isActive && a.cumDebit === 0 && a.cumCredit === 0) continue;
    let row = byCode.get(a.code);
    if (!row) {
      row = {
        code: a.code,
        name: a.name,
        type: a.type,
        level: a.level,
        branchCount: 0,
        debitTotal: 0,
        creditTotal: 0,
        periodDebit: 0,
        periodCredit: 0,
        balance: 0,
        amount: 0,
        isCogs: false,
        isCashBank: false,
        rawCumDebit: 0,
        rawCumCredit: 0,
        rawPeriodDebit: 0,
        rawPeriodCredit: 0,
      };
      byCode.set(a.code, row);
      branchesByCode.set(a.code, new Set());
    }
    branchesByCode.get(a.code)!.add(a.branchId ?? LEGACY_MAIN_BRANCH_ID);
    row.rawCumDebit += a.cumDebit;
    row.rawCumCredit += a.cumCredit;
    row.rawPeriodDebit += a.periodDebit;
    row.rawPeriodCredit += a.periodCredit;
    row.isCogs = row.isCogs || a.isCogs;
    row.isCashBank = row.isCashBank || a.isCashBank;
  }
  const rows = Array.from(byCode.values());
  for (const row of rows) {
    row.branchCount = branchesByCode.get(row.code)!.size;
    row.debitTotal = round2(row.rawCumDebit);
    row.creditTotal = round2(row.rawCumCredit);
    row.periodDebit = round2(row.rawPeriodDebit);
    row.periodCredit = round2(row.rawPeriodCredit);
    row.balance = round2(signedLineBalance(row.type, row.rawCumDebit, row.rawCumCredit));
    const periodBalance = signedLineBalance(row.type, row.rawPeriodDebit, row.rawPeriodCredit);
    row.amount = round2(classContribution(row.type, periodBalance));
  }
  return rows.sort((a, b) => a.code.localeCompare(b.code));
}

const publicRow = (r: MergedRow): ReportAccountRow => ({
  code: r.code,
  name: r.name,
  type: r.type,
  level: r.level,
  branchCount: r.branchCount,
  debitTotal: r.debitTotal,
  creditTotal: r.creditTotal,
  periodDebit: r.periodDebit,
  periodCredit: r.periodCredit,
  balance: r.balance,
  amount: r.amount,
});

function buildFinancials(
  branch: BranchRef & { consolidated: boolean },
  accounts: LedgerAccount[],
  mainBranchId: string,
  range: ReportRange
): BranchFinancials {
  const rows = mergeByCode(accounts, mainBranchId);
  const plTypes = new Set<string>(PROFIT_AND_LOSS_TYPES as unknown as string[]);
  const plRows = rows.filter(
    (r) => plTypes.has(r.type) && (r.rawPeriodDebit !== 0 || r.rawPeriodCredit !== 0)
  );
  const revenueRows = plRows.filter((r) => accountClass(r.type) === "revenue");
  const cogsRows = plRows.filter((r) => r.isCogs);
  const opexRows = plRows.filter(
    (r) => accountClass(r.type) === "expense" && !r.isCogs
  );
  const sumAmount = (list: MergedRow[]) => round2(list.reduce((s, r) => s + r.amount, 0));
  const totalRevenue = sumAmount(revenueRows);
  const totalCogs = sumAmount(cogsRows);
  const totalOpex = sumAmount(opexRows);
  const grossProfit = round2(totalRevenue - totalCogs);
  const totalExpenses = round2(totalCogs + totalOpex);
  const netProfit = round2(totalRevenue - totalExpenses);

  const totalDebits = round2(rows.reduce((s, r) => s + r.rawCumDebit, 0));
  const totalCredits = round2(rows.reduce((s, r) => s + r.rawCumCredit, 0));
  const variance = round2(totalDebits - totalCredits);

  const cashRows = rows.filter((r) => r.isCashBank);
  const cashAccounts = cashRows.map((r) => {
    const closing = round2(r.rawCumDebit - r.rawCumCredit);
    const receipts = round2(r.rawPeriodDebit);
    const payments = round2(r.rawPeriodCredit);
    return {
      code: r.code,
      name: r.name,
      branchCount: r.branchCount,
      openingBalance: round2(closing - (receipts - payments)),
      receipts,
      payments,
      closingBalance: closing,
    };
  });
  const cashReceipts = round2(cashAccounts.reduce((s, a) => s + a.receipts, 0));
  const cashPayments = round2(cashAccounts.reduce((s, a) => s + a.payments, 0));
  const cashClosing = round2(cashAccounts.reduce((s, a) => s + a.closingBalance, 0));

  return {
    branch,
    profitAndLoss: {
      revenue: { total: totalRevenue, accounts: revenueRows.map(publicRow) },
      costOfGoodsSold: { total: totalCogs, accounts: cogsRows.map(publicRow) },
      grossProfit,
      grossMarginPercent:
        totalRevenue > 0 ? Math.round((grossProfit / totalRevenue) * 1000) / 10 : 0,
      operatingExpenses: { total: totalOpex, accounts: opexRows.map(publicRow) },
      totalExpenses,
      netProfit,
      netMarginPercent:
        totalRevenue > 0 ? Math.round((netProfit / totalRevenue) * 1000) / 10 : 0,
      isProfitable: netProfit >= 0,
    },
    trialBalance: {
      asOf: range.toDay,
      totalDebits,
      totalCredits,
      totalPeriodDebits: round2(rows.reduce((s, r) => s + r.rawPeriodDebit, 0)),
      totalPeriodCredits: round2(rows.reduce((s, r) => s + r.rawPeriodCredit, 0)),
      variance,
      // Exact to the paisa, as in FinancialReportingService.getTrialBalance.
      isBalanced: variance === 0,
      accounts: rows.map(publicRow),
    },
    cashbook: {
      openingBalance: round2(cashClosing - (cashReceipts - cashPayments)),
      totalReceipts: cashReceipts,
      totalPayments: cashPayments,
      periodNet: round2(cashReceipts - cashPayments),
      closingBalance: cashClosing,
      accounts: cashAccounts,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Public report builders (callers authorize first)                     */
/* ------------------------------------------------------------------ */

/**
 * P&L + trial balance + cashbook summary for one branch, or the consolidated
 * All-Branches statements when branchId is "all" (accounts mapped by code).
 */
export async function getBranchReport(
  range: ReportRange,
  branchId: string
): Promise<BranchFinancials> {
  const ledger = await loadLedger(range);
  if (branchId === "all") {
    return buildFinancials(
      {
        id: "all",
        code: "ALL",
        name: "All Branches (Consolidated)",
        isMain: false,
        isActive: true,
        consolidated: true,
      },
      ledger.accounts,
      ledger.mainBranchId,
      range
    );
  }
  const branch = ledger.branches.find((b) => b.id === branchId);
  if (!branch) {
    throw new BranchReportError("Branch not found.", 404, "BRANCH_NOT_FOUND");
  }
  return buildFinancials(
    { ...branch, consolidated: false },
    branchAccounts(ledger, branchId),
    ledger.mainBranchId,
    range
  );
}

/**
 * Comparison table for the given branches (null = every branch; the route
 * passes null only for a super admin, an explicit id list otherwise).
 * Jobs are the cohort created inside the range; "completed" counts that
 * cohort now in a completed status. Revenue/expenses/profit are GL P&L for
 * the range; cash is the cashbook summary (closing = balance at range end).
 */
export async function getBranchComparison(
  range: ReportRange,
  branchIds: string[] | null,
  options: { includeConsolidated?: boolean } = {}
): Promise<{
  branches: BranchComparisonRow[];
  totals: Omit<BranchComparisonRow, "branch">;
  consolidated?: BranchFinancials;
}> {
  const ledger = await loadLedger(range);
  const visible =
    branchIds === null
      ? ledger.branches
      : ledger.branches.filter((b) => branchIds.includes(b.id));

  // Job counts per branch (legacy null-branch jobs belong to Main).
  const jobWhere = { createdAt: { gte: range.from, lte: range.to } };
  const [createdGroups, completedGroups] = await Promise.all([
    (prisma as any).job.groupBy({ by: ["branchId"], where: jobWhere, _count: { _all: true } }),
    (prisma as any).job.groupBy({
      by: ["branchId"],
      where: { ...jobWhere, status: { in: [...JOB_COMPLETED_STATUSES] } },
      _count: { _all: true },
    }),
  ]);
  const countFor = (groups: any[], branchId: string) =>
    groups.reduce((sum, g) => {
      const owner = g.branchId ?? ledger.mainBranchId;
      return owner === branchId ? sum + (g._count?._all || 0) : sum;
    }, 0);

  const rows: BranchComparisonRow[] = visible.map((branch) => {
    const fin = buildFinancials(
      { ...branch, consolidated: false },
      branchAccounts(ledger, branch.id),
      ledger.mainBranchId,
      range
    );
    return {
      branch,
      jobsCreated: countFor(createdGroups, branch.id),
      jobsCompleted: countFor(completedGroups, branch.id),
      revenue: fin.profitAndLoss.revenue.total,
      expenses: fin.profitAndLoss.totalExpenses,
      profit: fin.profitAndLoss.netProfit,
      marginPercent: fin.profitAndLoss.netMarginPercent,
      cashOpening: fin.cashbook.openingBalance,
      cashReceipts: fin.cashbook.totalReceipts,
      cashPayments: fin.cashbook.totalPayments,
      cashClosing: fin.cashbook.closingBalance,
    };
  });

  const sum = (pick: (r: BranchComparisonRow) => number) =>
    round2(rows.reduce((s, r) => s + pick(r), 0));
  const totalRevenue = sum((r) => r.revenue);
  const totalProfit = sum((r) => r.profit);
  const totals: Omit<BranchComparisonRow, "branch"> = {
    jobsCreated: rows.reduce((s, r) => s + r.jobsCreated, 0),
    jobsCompleted: rows.reduce((s, r) => s + r.jobsCompleted, 0),
    revenue: totalRevenue,
    expenses: sum((r) => r.expenses),
    profit: totalProfit,
    marginPercent:
      totalRevenue > 0 ? Math.round((totalProfit / totalRevenue) * 1000) / 10 : 0,
    cashOpening: sum((r) => r.cashOpening),
    cashReceipts: sum((r) => r.cashReceipts),
    cashPayments: sum((r) => r.cashPayments),
    cashClosing: sum((r) => r.cashClosing),
  };

  return {
    branches: rows,
    totals,
    ...(options.includeConsolidated
      ? {
          consolidated: buildFinancials(
            {
              id: "all",
              code: "ALL",
              name: "All Branches (Consolidated)",
              isMain: false,
              isActive: true,
              consolidated: true,
            },
            ledger.accounts,
            ledger.mainBranchId,
            range
          ),
        }
      : {}),
  };
}

/** Shared route error mapping: BranchReportError keeps its status/code. */
export function branchReportErrorResponse(error: unknown): NextResponse {
  if (error instanceof BranchReportError) {
    return jsonError(error.message, error.status, error.code);
  }
  console.error("[branch-reports]", error);
  return jsonError("The branch report could not be generated. Check the entries and try again.", 500, "BRANCH_REPORT_FAILED");
}
