export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { JobsService } from "@/lib/services/JobsService";
import { withClientIdempotency, peekBodyAction } from "@/lib/idempotency";
import { CustomerReceiptService, type ReceiptMode } from "@/lib/services/CustomerReceiptService";
import { AuditService } from "@/lib/services/AuditService";
import {
  buildChartOfAccountsTree,
  flattenChartOfAccounts,
  STANDARD_COA_DEFINITIONS,
} from "@/lib/constants/chartOfAccountsHierarchy";
import { ACCOUNT_TYPES, isDebitNormal, signedLineBalance, typeFitsGroup } from "@/lib/accountTypes";
import { FinancialReportingService } from "@/lib/services/FinancialReportingService";
import { BankReconciliationService } from "@/lib/services/BankReconciliationService";
import { SubLedgerService } from "@/lib/services/SubLedgerService";
import { FixedAssetService } from "@/lib/services/FixedAssetService";
import { TaxService } from "@/lib/services/TaxService";
import { FiscalPeriodService } from "@/lib/services/FiscalPeriodService";
import { AccountSuggestionAgent } from "@/lib/services/AccountSuggestionAgent";
import { requirePermission, resolveJobsActor, actorHasPermission } from "@/lib/auth/erpActor";
import { isJobCompleted } from "@/lib/jobStatus";
import { pktDayFromString, pktEndOfDay, pktParts, pktStartOfDay } from "@/lib/pktTime";
import { parseMoneyAmount, parseMoneySide, parseVoucherDate, parsePktDay } from "@/lib/voucherValidation";
import { generateCustomerReceiptNumber } from "@/lib/sequenceUtils";
import {
  resolveBranchScope,
  branchWhere,
  assertCanAccessBranch,
  stampBranchId,
  type BranchScope,
} from "@/lib/branch/branchContext";
import {
  accountWhereForBranch,
  copyCoaToBranch,
  coreLockError,
  isCoreAccountCode,
  isCoreLockedAccount,
  mapAccountIdToBranch,
  openingBalanceLineFor,
  postBranchOpeningBalances,
} from "@/lib/branch/coa";

/** Views that expose company financial position. accounts.financial_reports
 *  gates them — it previously gated NOTHING, so a cashier (financial_reports
 *  = false) read trial balance / balance sheet / bank rec / party balances
 *  through accounts.general_ledger (QA accounts-gl D8). */
const FINANCIAL_REPORT_VIEWS = new Set([
  "financial_statements",
  "bank_reconciliation",
  "subledger_reconciliation",
  "parties",
  "party_ledger",
]);

/** General-voucher actions protected by client idempotency (header or
 *  payload key) — duplicate submission / timeout-retry must not double-post
 *  (QA vouchers D8; only customer receipts were protected before). */
const IDEMPOTENT_VOUCHER_ACTIONS = new Set([
  "add_expense",
  "record_customer_payment",
  "give_tech_advance",
  "record_vendor_payment",
  "manual_journal_entry",
  "record_cash_transaction",
  "vendor_payment",
  "post_vendor_payment_wht",
  "record_commission",
  "pay_commission",
  "bank_rec_import",
  "record_job_payment",
  "reverse_entry",
]);

/** Account-mapping roles whose accounts are sub-ledger control accounts:
 *  direct journal/cash voucher lines to them are rejected (the
 *  sub-ledger would drift), and pickers must not offer them. */
const CONTROL_ACCOUNT_ROLES = [
  "ar_control",
  "ap_control",
  "job_revenue_receivable",
  "customer_payment_receivable",
  "vendor_bill_payable",
  "vendor_payment_payable",
  "pos_sale_receivable",
];

/** Business-rule error -> 400; anything else -> sanitized 500 (no Prisma /
 *  JSON-parse internals leaked to the client, QA vouchers D9).
 *  Prefix list swept 2026-12-14 (verification D-1) against every throw
 *  reachable from this route — bank-rec "This journal line is already
 *  matched…" 500'd because only "The " was listed; the same sweep found
 *  fiscal-period, tax/WHT, customer-receipt, suggestion-agent, COA and
 *  JobsService discount/receipt/handover messages that would 500 too.
 *  When a service reachable from here gains a throw, keep its first word
 *  in this list or it surfaces as the sanitized 500. */
function accountsErrorResponse(err: any, context: string) {
  const msg = String(err?.message || "Request failed.");
  const isBusiness =
    /^(Posting|Reversal|Payment|Vendor|Supplier|Customer|Bank|Statement|Journal|Account|Expense|Commission|Technician|Invalid|Missing|Choose|The |This |That |A |An |No |Cannot |cannot |must |Insufficient|already|exceeds|not found|rejected|duplicate|already exists|Receiving|Parent|COA|Suggestion|Unable|CSV|Amounts|Advance|Fiscal|Period|Permanently|Gross|WHT|Opening|copyCoaToBranch|You do not have access|Select a branch|Bill|Job|Item|Discount|Amount|Settlement|Receipt|Recording|Invoice)/i.test(
      msg
    ) && !/prisma|invocation|unique constraint/i.test(msg);
  if (isBusiness) return NextResponse.json({ error: msg }, { status: 400 });
  console.error(`${context} failed:`, err);
  return NextResponse.json(
    { error: "The accounting action could not be completed. Check the entries and try again." },
    { status: 500 }
  );
}

/** Every `view` this route serves. Anything else is a client bug — fail loudly instead of
 *  silently returning the chart of accounts (which masked typos as "the chart loaded"). */
const KNOWN_VIEWS = new Set([
  "company_settings",
  "account_mappings",
  "mapping_suggestions",
  "financial_statements",
  "bank_reconciliation",
  "subledger_reconciliation",
  "fixed_assets",
  "fiscal_periods",
  "vendors",
  "foc_payments",
  "discounts",
  "parties",
  "party_ledger",
  "expenses",
  "pos_sales",
  "account_drilldown",
  "technicians",
  "journal",
  "invoices",
  "cashbook",
  "chart",
  "party_options",
  // Removed 2026-12-15 (owner order: only General Voucher). Kept in the
  // known set so the handler below answers 410, not "unknown view".
  "vouchers",
]);

/**
 * Owner rule — the accountant role is excluded from four Accounts areas:
 * POS Register, Account Mapping, Bank Reconciliation and Fixed Assets. The UI
 * already hides those tabs for the accountant (Sidebar
 * ACCOUNTANT_HIDDEN_ACCOUNT_TABS + the accounts page role gate); these sets
 * are the API mirror, so the areas are closed to an accountant login here too.
 *
 * No permission key can express this: the accountant legitimately holds
 * accounts.general_ledger, accounts.post_entries and settings.accounting, and
 * every one of those keys is shared with flows the accountant must keep
 * (all other ledger views, expense/cashbook/vendor postings, tax settings) —
 * stripping any of them would break legitimate accountant work. So, exactly
 * like the UI, the denial is keyed on the role itself. Every other role is
 * completely unaffected.
 */
const ACCOUNTANT_BLOCKED_VIEWS = new Set([
  "pos_sales", // POS Register
  "account_mappings", // Account Mapping
  "mapping_suggestions", // Account Mapping — AI suggestions review queue
  "bank_reconciliation", // Bank Reconciliation
  "fixed_assets", // Fixed Assets
]);

const ACCOUNTANT_BLOCKED_ACTIONS = new Set([
  // Account Mapping writes (scan_suggestions included: it feeds the mapping queue)
  "update_account_mapping",
  "apply_same_as",
  "review_suggestion",
  "accept_high_confidence",
  "create_and_map_account",
  "scan_suggestions",
  // Bank Reconciliation
  "bank_rec_import",
  "bank_rec_automatch",
  "bank_rec_manualmatch",
  "bank_rec_unmatch",
  // Fixed Assets (register + depreciation runs)
  "add_fixed_asset",
  "run_depreciation",
]);

function isAccountantRole(role: string | undefined | null): boolean {
  return (role || "").toLowerCase() === "accountant";
}

/**
 * All cash/bank posting accounts, derived from the chart itself: active level-4 asset
 * ledgers under the "Cash & Bank" group (1110) or linked to a configured Financial
 * Account. No fixed code lists — an account the client adds to the group (11105 Cash
 * with Technicians included) shows up everywhere automatically.
 */
/** Resolve the caller's branch scope; a BranchAccessError becomes its 403. */
async function scopeOrError(
  req: NextRequest,
  actor: unknown
): Promise<{ scope: BranchScope; error?: undefined } | { scope?: undefined; error: NextResponse }> {
  try {
    return { scope: await resolveBranchScope(req, actor as never) };
  } catch (err: any) {
    if (err?.name === "BranchAccessError" || err?.status === 403) {
      return {
        error: NextResponse.json(
          { error: String(err?.message || "You do not have access to this branch."), code: "BRANCH_ACCESS_DENIED" },
          { status: 403 }
        ),
      };
    }
    throw err;
  }
}

/** stampBranchId with BranchAccessError mapped to its HTTP response. */
function stampOrError(
  scope: BranchScope,
  requested: unknown
): { branchId: string; error?: undefined } | { branchId?: undefined; error: NextResponse } {
  try {
    return { branchId: stampBranchId(scope, typeof requested === "string" ? requested : undefined) };
  } catch (err: any) {
    if (err?.name === "BranchAccessError") {
      return {
        error: NextResponse.json(
          { error: String(err.message), code: "BRANCH_ACCESS_DENIED" },
          { status: err.status || 403 }
        ),
      };
    }
    throw err;
  }
}

/** Where fragment for one concrete branch (main also matches legacy null rows). */
async function concreteBranchWhere(branchId: string | null) {
  return accountWhereForBranch(branchId);
}

/**
 * Branch to stamp on a new voucher (slice 12). Branch users are forced to
 * their branch; a Super Admin in "all" mode defaults to Main (or the
 * payload's explicit branchId, access-checked by stampBranchId). Before
 * any branch is set up (no main branch), stampBranchId has nothing to
 * default to — post legacy-style with branchId null (= Main) instead of
 * blocking vouchers on a pre-migration database.
 */
function voucherBranchId(
  scope: BranchScope,
  requested?: unknown
): { branchId: string | null; error?: undefined } | { branchId?: undefined; error: NextResponse } {
  try {
    return {
      branchId: stampBranchId(
        scope,
        typeof requested === "string" && requested.trim() ? requested : undefined
      ),
    };
  } catch (err: any) {
    if (err?.status === 400 && !scope.mainBranchId) return { branchId: null };
    return {
      error: NextResponse.json(
        { error: String(err?.message || "You do not have access to this branch."), code: "BRANCH_ACCESS_DENIED" },
        { status: err?.status === 400 ? 400 : 403 }
      ),
    };
  }
}

/**
 * Account-mapping roles resolve to one company-level account. When posting
 * for a branch, swap a mapped account from another branch for the same-code
 * account in the target branch's chart (slice 05 coa helper); returns the
 * original when it already belongs to the branch (or is legacy/main).
 */
async function accountInBranch<T extends { id: string; branchId?: string | null }>(
  account: T,
  branchId: string | null,
  mainBranchId: string | null | undefined
): Promise<T> {
  if (!branchId) return account;
  if (account.branchId === branchId) return account;
  if (!account.branchId && branchId === mainBranchId) return account;
  const mappedId = await mapAccountIdToBranch(account.id, branchId);
  if (!mappedId) return account; // post() rejects with a clear branch message
  const mapped = await prisma.account.findUnique({ where: { id: mappedId } });
  return (mapped as T | null) ?? account;
}

/** Employee-party branch guard: technicians belong to a branch (null = Main). */
function employeePartyBranchError(
  employeeBranchId: string | null | undefined,
  branchId: string | null,
  mainBranchId: string | null | undefined
): string | null {
  if (!branchId) return null;
  const effective = employeeBranchId ?? mainBranchId ?? null;
  if (effective && effective !== branchId) {
    return "That technician belongs to another branch. Choose a technician from this branch.";
  }
  return null;
}

async function cashBankLeafAccounts(scope?: BranchScope) {
  const accounts = await prisma.account.findMany({
    where: { isActive: true, level: 4, type: "asset", ...(scope ? branchWhere(scope) : {}) },
    include: {
      parent: { select: { code: true } },
      financialAccount: { select: { id: true } },
    },
    orderBy: { code: "asc" },
  });
  return accounts.filter((a) => AccountsPostingService.isCashBankAccount(a));
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const view = searchParams.get("view"); // "technicians", "journal", "accounts", "invoices", "discounts", "parties", "party_ledger", "expenses", "pos_sales", "account_drilldown", "financial_statements", "bank_reconciliation", "subledger_reconciliation", "fixed_assets", "fiscal_periods", "vendors", "company_settings"
    const technicianId = searchParams.get("technicianId");
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const isOwnTechnicianLedger =
      resolved.viaMobileToken &&
      resolved.actor.role === "technician" &&
      view === "technicians" &&
      technicianId === resolved.actor.id;
    // Discount queue exception (A2): the discounts view is the discount
    // approvers' work queue, gated by jobs.approve_discount in every other
    // layer (bell feed, RealtimeRequestWatcher, accounts POST actions). It
    // used to fall under the general_ledger gate below, so an approver
    // without ledger access got the bell notification and the sidebar entry
    // but a 403 on the queue itself — "the discount option does not appear".
    const isDiscountQueueView =
      view === "discounts" && actorHasPermission(resolved.actor, "jobs.approve_discount");
    if (!isOwnTechnicianLedger && !isDiscountQueueView && !actorHasPermission(resolved.actor, "accounts.general_ledger")) {
      return NextResponse.json(
        { error: "You do not have permission to view accounting records.", code: "PERMISSION_DENIED" },
        { status: 403 }
      );
    }
    if (view !== null && !KNOWN_VIEWS.has(view)) {
      return NextResponse.json(
        { error: `Unknown accounts view '${view}'.`, code: "UNKNOWN_VIEW" },
        { status: 400 }
      );
    }
    // Owner rule: POS Register, Account Mapping, Bank Reconciliation and Fixed
    // Assets are closed to the accountant role at the API level too (see
    // ACCOUNTANT_BLOCKED_VIEWS above).
    if (view !== null && isAccountantRole(resolved.actor.role) && ACCOUNTANT_BLOCKED_VIEWS.has(view)) {
      return NextResponse.json(
        {
          error: "This accounting area is not available to the accountant role.",
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      );
    }
    if (
      view !== null &&
      FINANCIAL_REPORT_VIEWS.has(view) &&
      !actorHasPermission(resolved.actor, "accounts.financial_reports")
    ) {
      return NextResponse.json(
        {
          error: "You do not have permission to view financial reports.",
          permission: "accounts.financial_reports",
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      );
    }
    const partyType = searchParams.get("partyType"); // "customer", "technician", "vendor"
    const partyId = searchParams.get("partyId");
    const accountId = searchParams.get("accountId");
    const accountCode = searchParams.get("accountCode");

    // 0. COMPANY SETTINGS & ONBOARDING STATUS
    if (view === "company_settings") {
      const settings = await prisma.companySettings.findFirst();
      return NextResponse.json({
        success: true,
        settings: settings || {
          legalName: "",
          tradeName: "",
          addressText: "",
          phone: "",
          email: "",
          ntnNumber: "",
          strnNumber: "",
          currency: "PKR",
          fiscalYearStartMonth: 7,
          isSetupCompleted: false,
        },
      });
    }

    // 0.05 ACCOUNT MAPPINGS & COMPLETENESS
    if (view === "account_mappings") {
      const companyId = searchParams.get("companyId") || "DEFAULT";
      const mappings = await AccountMappingService.getAllMappings(companyId);
      const completeness = await AccountMappingService.getCompleteness(companyId);
      return NextResponse.json({ success: true, mappings, completeness });
    }

    // 0.06 AI MAPPING SUGGESTIONS REVIEW QUEUE
    if (view === "mapping_suggestions") {
      const status = searchParams.get("status") || "pending";
      const companyId = searchParams.get("companyId") || "DEFAULT";
      const suggestions = await AccountSuggestionAgent.getSuggestions(status, companyId);
      return NextResponse.json({ success: true, suggestions });
    }

    // 0.09 TEMPORARY VOUCHERS — REMOVED 2026-12-15 (owner order: only
    // General Voucher). The queue view answers 410; historical entries
    // (none live at removal) remain readable in the journal log.
    if (view === "vouchers") {
      return NextResponse.json(
        {
          error: "Temporary vouchers have been removed. Use General Vouchers (manual_journal_entry) instead.",
          code: "TEMPORARY_VOUCHERS_REMOVED",
        },
        { status: 410 }
      );
    }

    // 0.095 PARTY OPTIONS — lightweight id/name lists for the optional
    // party picker on General Voucher lines.
    if (view === "party_options") {
      const scoped = await scopeOrError(req, resolved.actor);
      if (scoped.error) return scoped.error;
      // Customers/vendors/care-of parties are shared across branches
      // (contract default); technicians belong to a branch, so their
      // picker list is branch-scoped.
      const [customers, vendors, technicians, careOf] = await Promise.all([
        prisma.customer.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" }, take: 500 }),
        prisma.vendor.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" }, take: 500 }),
        prisma.employee.findMany({
          where: { active: true, ...branchWhere<any>(scoped.scope) },
          select: { id: true, name: true },
          orderBy: { name: "asc" },
          take: 500,
        }),
        prisma.careOfParty
          .findMany({ select: { id: true, companyName: true }, orderBy: { companyName: "asc" }, take: 500 })
          .then((rows) => rows.map((r) => ({ id: r.id, name: r.companyName }))),
      ]);
      return NextResponse.json({ success: true, customers, vendors, technicians, careOf, branchId: scoped.scope.branchId, scopeMode: scoped.scope.mode });
    }

    // 0.1 FINANCIAL STATEMENTS (Trial Balance, Balance Sheet, Income Statement, Cash Flow)
    if (view === "financial_statements") {
      const scoped = await scopeOrError(req, resolved.actor);
      if (scoped.error) return scoped.error;
      const statement = searchParams.get("statement") || "all";
      const asOfStr = searchParams.get("asOfDate");
      const startStr = searchParams.get("startDate");
      const endStr = searchParams.get("endDate");

      // Statement dates are PKT calendar days: "2026-11-28" means the Pakistan day, so the
      // window is 00:00–23:59 PKT. Parsing them as UTC days shifted every report by one
      // day (statements came out dated tomorrow for PKT users).
      const asOfParts = asOfStr ? pktDayFromString(asOfStr) : null;
      const startParts = startStr ? pktDayFromString(startStr) : null;
      const endParts = endStr ? pktDayFromString(endStr) : null;
      if ((asOfStr && !asOfParts) || (startStr && !startParts) || (endStr && !endParts)) {
        return NextResponse.json(
          { error: "Invalid statement date. Use a real calendar date as YYYY-MM-DD." },
          { status: 400 }
        );
      }
      const asOfDate = asOfParts ? pktEndOfDay(asOfParts.year, asOfParts.month, asOfParts.day) : new Date();
      const todayParts = pktParts();
      const startDate = startParts
        ? pktStartOfDay(startParts.year, startParts.month, startParts.day)
        : pktStartOfDay(todayParts.year, 0, 1);
      const endDate = endParts ? pktEndOfDay(endParts.year, endParts.month, endParts.day) : new Date();
      if (startDate > endDate) {
        return NextResponse.json({ error: "Start date must be on or before end date." }, { status: 400 });
      }

      if (statement === "trial_balance") {
        const tb = await FinancialReportingService.getTrialBalance(asOfDate, startStr ? startDate : undefined, scoped.scope);
        return NextResponse.json({ success: true, trialBalance: tb, branchId: scoped.scope.branchId, scopeMode: scoped.scope.mode });
      } else if (statement === "balance_sheet") {
        const bs = await FinancialReportingService.getBalanceSheet(asOfDate, scoped.scope);
        return NextResponse.json({ success: true, balanceSheet: bs, branchId: scoped.scope.branchId, scopeMode: scoped.scope.mode });
      } else if (statement === "income_statement") {
        const is = await FinancialReportingService.getIncomeStatement(startDate, endDate, scoped.scope);
        return NextResponse.json({ success: true, incomeStatement: is, branchId: scoped.scope.branchId, scopeMode: scoped.scope.mode });
      } else if (statement === "cash_flow") {
        const cf = await FinancialReportingService.getCashFlowStatement(startDate, endDate, scoped.scope);
        return NextResponse.json({ success: true, cashFlow: cf, branchId: scoped.scope.branchId, scopeMode: scoped.scope.mode });
      } else {
        const [tb, bs, is, cf] = await Promise.all([
          FinancialReportingService.getTrialBalance(asOfDate, startStr ? startDate : undefined, scoped.scope),
          FinancialReportingService.getBalanceSheet(asOfDate, scoped.scope),
          FinancialReportingService.getIncomeStatement(startDate, endDate, scoped.scope),
          FinancialReportingService.getCashFlowStatement(startDate, endDate, scoped.scope),
        ]);
        return NextResponse.json({
          success: true,
          trialBalance: tb,
          balanceSheet: bs,
          incomeStatement: is,
          cashFlow: cf,
          branchId: scoped.scope.branchId,
          scopeMode: scoped.scope.mode,
        });
      }
    }

    // 0.2 BANK RECONCILIATION
    if (view === "bank_reconciliation") {
      const bankAccountId = searchParams.get("bankAccountId");
      if (!bankAccountId) {
        // Reconcilable accounts = every cash/bank posting ledger in the chart (the old
        // name/code guess offered a level-3 header and the 64103 Bank Charges expense
        // account, and missed real cash/bank ledgers). Setup > Cash & Bank "bank"
        // accounts are unioned in so a configured bank outside the 1110 group still shows.
        const configuredBanks = await prisma.financialAccount.findMany({
          where: { isActive: true, kind: "bank" },
          select: { ledgerAccountId: true },
        });
        const configuredIds = new Set(configuredBanks.map((b) => b.ledgerAccountId));
        const bankScope = await scopeOrError(req, resolved.actor);
        if (bankScope.error) return bankScope.error;
        const chartCashBank = await cashBankLeafAccounts(bankScope.scope);
        const extraConfigured = configuredIds.size
          ? await prisma.account.findMany({
              where: { id: { in: [...configuredIds] }, isActive: true, level: 4, ...branchWhere(bankScope.scope) },
              orderBy: { code: "asc" },
            })
          : [];
        const byId = new Map<string, (typeof extraConfigured)[number]>();
        for (const acc of [...chartCashBank, ...extraConfigured]) byId.set(acc.id, acc);
        const bankAccounts = [...byId.values()].sort((a, b) => a.code.localeCompare(b.code));
        return NextResponse.json({ success: true, bankAccounts });
      }

      const stmtDateStr = searchParams.get("statementDate");
      const stmtParts = stmtDateStr ? parsePktDay(stmtDateStr) : null;
      if (stmtDateStr && !stmtParts) {
        return NextResponse.json({ error: "Invalid statement date. Use YYYY-MM-DD." }, { status: 400 });
      }
      const statementDate = stmtParts
        ? pktStartOfDay(stmtParts.year, stmtParts.month, stmtParts.day)
        : new Date();
      // Fake/unknown bank accounts are a 400, not a silent fallback to the
      // mapped operating bank (QA accounts-gl D1).
      const bankAccount = await BankReconciliationService.resolveBankAccount(bankAccountId);
      const bankKeys = [bankAccount.id, bankAccount.code];

      const [unreconciled, statement, reconciled] = await Promise.all([
        prisma.bankStatementLine.findMany({
          where: { bankAccountId: { in: bankKeys }, status: "unreconciled" },
          orderBy: [{ statementDate: "desc" }, { createdAt: "desc" }],
        }),
        BankReconciliationService.generateReconciliationStatement(bankAccount.id),
        prisma.bankStatementLine.findMany({
          where: { bankAccountId: { in: bankKeys }, status: { in: ["matched", "manually_reconciled"] } },
          orderBy: { reconciledAt: "desc" },
          take: 100,
        }),
      ]);

      const matchedJournalIds = reconciled
        .map((r) => r.matchedJournalLineId)
        .filter(Boolean) as string[];

      let journalMap = new Map<string, any>();
      if (matchedJournalIds.length > 0) {
        const jLines = await prisma.journalLine.findMany({
          where: { id: { in: matchedJournalIds } },
          include: { journalEntry: true },
        });
        journalMap = new Map(jLines.map((jl) => [jl.id, jl]));
      }

      const reconciledLines = reconciled.map((r) => ({
        ...r,
        matchedJournalLine: r.matchedJournalLineId ? journalMap.get(r.matchedJournalLineId) : null,
      }));

      return NextResponse.json({
        success: true,
        statementDate,
        reconciliationStatement: statement,
        unreconciledLines: unreconciled,
        reconciledLines,
      });
    }

    // 0.3 SUB-LEDGER RECONCILIATION & DRIFT
    if (view === "subledger_reconciliation") {
      const asOfStr = searchParams.get("asOfDate");
      // As-of is a PKT calendar day: include everything posted on that Pakistan day.
      const asOfParts = asOfStr ? pktDayFromString(asOfStr) : null;
      if (asOfStr && !asOfParts) {
        return NextResponse.json({ error: "Invalid as-of date. Use YYYY-MM-DD." }, { status: 400 });
      }
      const asOfDate = asOfParts ? pktEndOfDay(asOfParts.year, asOfParts.month, asOfParts.day) : new Date();

      const [drift, customerAging, vendorAging] = await Promise.all([
        SubLedgerService.checkReconciliationDrift(),
        SubLedgerService.getArAging(asOfDate),
        SubLedgerService.getApAging(asOfDate),
      ]);

      return NextResponse.json({
        success: true,
        drift,
        customerAging,
        vendorAging,
      });
    }

    // 0.4 FIXED ASSETS
    if (view === "fixed_assets") {
      const assets = await FixedAssetService.listAssets();
      return NextResponse.json({
        success: true,
        assets,
      });
    }

    // 0.5 FISCAL PERIODS
    if (view === "fiscal_periods") {
      const yearParam = searchParams.get("year");
      const year = yearParam ? parseInt(yearParam, 10) : pktParts().year;
      if (!Number.isInteger(year) || year < 2000 || year > 2100) {
        return NextResponse.json({ error: "Invalid fiscal year." }, { status: 400 });
      }
      const periods = await FiscalPeriodService.listPeriods(year);
      return NextResponse.json({
        success: true,
        year,
        periods,
      });
    }

    // 0.6 VENDORS
    if (view === "vendors") {
      const vendors = await TaxService.getVendors();
      return NextResponse.json({
        success: true,
        vendors,
      });
    }

    // 1. PENDING DISCOUNT REQUESTS QUEUE
    // FOC jobs (referred by external companies): awaiting vs received company payment, by company
    if (view === "foc_payments") {
      const statusFilter = searchParams.get("status") || "all"; // all | pending | received
      const companyId = searchParams.get("companyId") || undefined;
      const focJobs = await prisma.job.findMany({
        where: {
          isFoc: true,
          status: { notIn: ["Cancelled", "TechnicianReassigned"] },
          ...(companyId ? { careOfPartyId: companyId } : {}),
        },
        include: {
          customer: true,
          careOfParty: true,
          items: true,
          hisaabSettlements: { where: { status: "posted" } },
        },
        orderBy: { createdAt: "desc" },
      });
      const rows = focJobs.map((j) => {
        const legacy = j.hisaabSettlements.reduce((sum, h) => sum + (h.amountReceivedByAccountant || 0), 0);
        const received = Math.round(((j.focAmountReceived || 0) + legacy) * 100) / 100;
        const listValue = j.items.reduce((sum, it) => sum + (it.quantityActual ?? it.quantityPlanned) * it.unitRate, 0);
        return {
          jobId: j.id,
          jobNumber: j.jobNumber,
          status: j.status,
          finalizedAt: j.finalizedAt,
          createdAt: j.createdAt,
          customerName: j.customer?.name || "Customer",
          companyId: j.careOfPartyId,
          companyName: j.careOfParty?.companyName || "Unlinked company",
          focReason: j.focReason,
          listValue: Math.round(listValue * 100) / 100, // reference only — the company decides the amount
          amountReceived: received,
          lastReceivedAt: j.focPaymentReceivedAt,
          lastReference: j.focPaymentRef,
          paymentStatus: received > 0 ? "received" : "awaiting_company_payment",
        };
      });
      const filtered = rows.filter((r) =>
        statusFilter === "pending"
          ? r.paymentStatus === "awaiting_company_payment"
          : statusFilter === "received"
            ? r.paymentStatus === "received"
            : true
      );
      const byCompany = new Map<string, { companyId: string | null; companyName: string; pending: number; received: number; receivedAmount: number }>();
      for (const r of rows) {
        const key = r.companyId || r.companyName;
        const agg = byCompany.get(key) || { companyId: r.companyId, companyName: r.companyName, pending: 0, received: 0, receivedAmount: 0 };
        if (r.paymentStatus === "received") {
          agg.received++;
          agg.receivedAmount = Math.round((agg.receivedAmount + r.amountReceived) * 100) / 100;
        } else agg.pending++;
        byCompany.set(key, agg);
      }
      return NextResponse.json({
        success: true,
        jobs: filtered,
        summary: {
          total: rows.length,
          pending: rows.filter((r) => r.paymentStatus !== "received").length,
          received: rows.filter((r) => r.paymentStatus === "received").length,
          receivedAmount: Math.round(rows.reduce((s2, r) => s2 + r.amountReceived, 0) * 100) / 100,
        },
        byCompany: Array.from(byCompany.values()),
      });
    }

    if (view === "discounts") {
      // Technician discount requests (percent / fixed) awaiting jobs.approve_discount.
      // Fetched first: a legacy "[Discount Requested: ...]" description marker for
      // the same job+item is the SAME request (the legacy mobile action now also
      // creates a real JobDiscountRequest), so the marker entry is skipped below
      // and the request is decided exactly once, through the request workflow.
      const pendingRequests = await prisma.jobDiscountRequest.findMany({
        where: { status: "pending", job: { finalizedAt: null } },
        include: { job: { include: { customer: true, assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, items: true } } },
        orderBy: { createdAt: "desc" },
      });
      const pendingRequestKeys = new Set(
        pendingRequests.map((r) => `${r.jobId}:${r.itemId ?? ""}`)
      );

      const jobsWithDiscounts = await prisma.job.findMany({
        where: {
          finalizedAt: null,
          items: {
            some: {
              description: { contains: "[Discount Requested:" },
            },
          },
        },
        include: {
          customer: true,
          assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } },
          items: true,
        },
        orderBy: { createdAt: "desc" },
      });

      const pendingDiscounts: any[] = [];

      for (const job of jobsWithDiscounts) {
        for (const item of job.items) {
          if (pendingRequestKeys.has(`${job.id}:${item.id}`)) continue;
          if (item.description.includes("[Discount Requested:")) {
            const match = item.description.match(/\[Discount Requested:\s*(?:PKR|Rs\.?|\$)?\s*([\d,.]+)(?: - (.*?))?\]/i);
            const discountAmount = match ? parseFloat(match[1].replace(/,/g, "")) : 0;
            const reason = match && match[2] ? match[2].trim() : "On-site customer negotiation";
            const cleanDesc = item.description.replace(/\s*\[Discount.*?\]/gi, "");

            pendingDiscounts.push({
              jobId: job.id,
              jobNumber: job.jobNumber,
              customerName: job.customer?.name || "Customer",
              customerPhone: job.customer?.phone || "—",
              technicianName: job.assignedTechnician?.name || "Unassigned",
              technicianPhone: job.assignedTechnician?.phone || "—",
              itemId: item.id,
              itemDescription: cleanDesc,
              currentRate: item.unitRate,
              requestedDiscount: discountAmount,
              proposedRate: Math.max(0, item.unitRate - discountAmount),
              discountPercent: item.unitRate > 0 ? Math.round((discountAmount / item.unitRate) * 100) : 0,
              reason,
              createdAt: job.createdAt,
            });
          }
        }
      }

      // (pendingRequests were fetched above for de-duplication against markers)
      for (const r of pendingRequests) {
        const job = r.job;
        const item = r.itemId ? job.items.find((it) => it.id === r.itemId) : null;
        const base = item
          ? (item.quantityActual ?? item.quantityPlanned) * item.unitRate
          : job.items.reduce((s2, it) => s2 + (it.quantityActual ?? it.quantityPlanned) * it.unitRate, 0);
        pendingDiscounts.push({
          requestId: r.id,
          isRequest: true,
          jobId: job.id,
          jobNumber: job.jobNumber,
          customerName: job.customer?.name || "Customer",
          customerPhone: job.customer?.phone || "—",
          technicianName: r.requestedByName || job.assignedTechnician?.name || "Unassigned",
          technicianPhone: job.assignedTechnician?.phone || "—",
          itemId: r.itemId,
          itemDescription: item
            ? item.description.replace(/\s*\[Discount.*?\]/gi, "")
            : `Whole job (${job.jobNumber})`,
          currentRate: Math.round(base * 100) / 100,
          requestedDiscount: r.requestedAmount,
          discountType: r.discountType,
          discountValue: r.discountValue,
          proposedRate: Math.max(0, Math.round((base - r.requestedAmount) * 100) / 100),
          discountPercent:
            r.discountType === "percent" ? r.discountValue : base > 0 ? Math.round((r.requestedAmount / base) * 100) : 0,
          reason: r.reason,
          createdAt: r.createdAt,
        });
      }

      // Also check job-level discounts if any are pending approval
      // (jobs whose discount came from an approved technician request are not "pending")
      const jobLevelDiscounts = await prisma.job.findMany({
        where: {
          finalizedAt: null,
          discountAmount: { gt: 0 },
          discountRequests: { none: { status: "approved" } },
        },
        include: {
          customer: true,
          assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } },
          items: true,
        },
      });

      for (const job of jobLevelDiscounts) {
        // If not already in pending discounts as item-level
        const alreadyIn = pendingDiscounts.some((d) => d.jobId === job.id);
        if (!alreadyIn) {
          const expectedTotal = job.items.reduce((s, it) => s + (it.quantityActual ?? it.quantityPlanned) * it.unitRate, 0);
          pendingDiscounts.push({
            jobId: job.id,
            jobNumber: job.jobNumber,
            customerName: job.customer?.name || "Customer",
            customerPhone: job.customer?.phone || "—",
            technicianName: job.assignedTechnician?.name || "Unassigned",
            technicianPhone: job.assignedTechnician?.phone || "—",
            itemId: null,
            itemDescription: `Job-Level Overall Discount (${job.jobNumber})`,
            currentRate: expectedTotal,
            requestedDiscount: job.discountAmount,
            proposedRate: Math.max(0, expectedTotal - job.discountAmount),
            discountPercent: expectedTotal > 0 ? Math.round((job.discountAmount / expectedTotal) * 100) : 0,
            reason: job.discountReason || "Customer concession / Price match",
            createdAt: job.createdAt,
          });
        }
      }

      // The Discount List (A2): approved requests — previously this view
      // returned ONLY the pending queue, so the moment a discount was
      // approved the job vanished from every list ("discounted jobs do not
      // land in the discount list"). Real JobDiscountRequest rows with
      // status "approved", newest decision first.
      const approvedRequests = await prisma.jobDiscountRequest.findMany({
        where: { status: "approved" },
        include: { job: { include: { customer: true, assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } } } },
        orderBy: { decidedAt: "desc" },
        take: 200,
      });
      const approvedDiscounts = approvedRequests.map((r: any) => ({
        requestId: r.id,
        jobId: r.jobId,
        jobNumber: r.job.jobNumber,
        jobStatus: r.job.status,
        customerName: r.job.customer?.name || "Customer",
        technicianName: r.requestedByName || r.job.assignedTechnician?.name || "Unassigned",
        discountType: r.discountType,
        discountValue: r.discountValue,
        requestedAmount: r.requestedAmount,
        approvedAmount: r.approvedAmount ?? r.requestedAmount,
        reason: r.reason,
        decidedBy: r.decidedBy,
        decidedAt: r.decidedAt,
        createdAt: r.createdAt,
      }));

      return NextResponse.json({
        success: true,
        count: pendingDiscounts.length,
        discounts: pendingDiscounts,
        approvedDiscounts,
      });
    }

    // 2. ALL PARTIES SUMMARY (Customers, Technicians, Vendors)
    if (view === "parties") {
      const scoped = await scopeOrError(req, resolved.actor);
      if (scoped.error) return scoped.error;
      // A. Customers with AR Balances (shared parties, company-wide balances)
      const customers = await prisma.customer.findMany({
        include: {
          jobs: {
            include: {
              items: true,
            },
          },
        },
        orderBy: { name: "asc" },
      });

      const customerLedgers = await Promise.all(
        customers.map(async (cust) => {
          const invoices = await prisma.invoice.findMany({
            where: { customerId: cust.id },
          });

          // Bug 13: when the customer has sub-ledger entries, the balance comes
          // from those entries (the same rows the ledger/GL are built on), not
          // from invoice documents. Invoice logic below is only a fallback for
          // customers with no ledger entries at all.
          const ledgerAgg = await prisma.customerLedgerEntry.aggregate({
            where: { customerId: cust.id },
            _sum: { debit: true, credit: true },
            _count: true,
          });
          const hasLedgerEntries = ledgerAgg._count > 0;
          const ledgerDebits = ledgerAgg._sum.debit || 0;
          const ledgerCredits = ledgerAgg._sum.credit || 0;

          const focJobIds = new Set(cust.jobs.filter((j) => j.isFoc).map((j) => j.id));

          // Also get jobs for this customer (cancelled invoices bill nothing)
          let totalBilled = 0;
          for (const inv of invoices) {
            if (inv.status === "cancelled") continue;
            if (inv.jobId && focJobIds.has(inv.jobId)) continue;
            totalBilled += inv.amount;
          }

          // Total paid from invoices
          let totalPaid = 0;
          for (const inv of invoices) {
            if (inv.status === "cancelled") continue;
            if (inv.jobId && focJobIds.has(inv.jobId)) continue;
            if (inv.status === "paid") totalPaid += inv.amount;
          }

          // If no invoices yet, fall back to BILLED jobs only (Finalized /
          // Verified — the statuses that carry an invoice). The old
          // fallback billed every job at any status and then counted
          // Finalized/Verified jobs as fully PAID — a fabricated payment:
          // finalization is not a receipt, and without ledger entries the
          // honest paid figure is 0, not the billed amount.
          if (invoices.length === 0) {
            for (const j of cust.jobs) {
              if (j.isFoc) continue;
              if (j.status !== "Finalized" && j.status !== "Verified") continue;
              let jobTot = 0;
              for (const it of j.items) {
                jobTot += (it.quantityActual ?? it.quantityPlanned) * it.unitRate;
              }
              totalBilled += Math.max(0, jobTot - (j.discountAmount || 0));
            }
          }

          const balance = hasLedgerEntries
            ? Math.round((ledgerDebits - ledgerCredits) * 100) / 100
            : Math.round((totalBilled - totalPaid) * 100) / 100;

          return {
            id: cust.id,
            name: cust.name,
            phone: cust.phone,
            email: cust.email || "—",
            address: cust.addressText,
            // With ledger entries, billed/paid are the ledger debit/credit sums
            // so the three figures always reconcile (billed - paid = balanceDue).
            totalBilled: hasLedgerEntries ? Math.round(ledgerDebits * 100) / 100 : totalBilled,
            totalPaid: hasLedgerEntries ? Math.round(ledgerCredits * 100) / 100 : totalPaid,
            balanceDue: balance,
            jobsCount: cust.jobs.length,
            invoicesCount: invoices.length,
          };
        })
      );

      // B. Technicians Hisaab Balances (this branch's technicians only)
      const technicians = await prisma.employee.findMany({
        where: { role: "technician", ...branchWhere<any>(scoped.scope) },
        include: {
          jobs: {
            where: { status: { in: ["InProgress", "Assigned", "Accepted"] } },
          },
        },
      });

      const techBalances = await Promise.all(
        technicians.map(async (tech) => {
          const entries = await prisma.technicianLedgerEntry.findMany({
            where: { technicianId: tech.id },
            orderBy: { createdAt: "desc" },
          });

          let balance = 0;
          let totalAdvances = 0;
          let totalExpensesOwed = 0;
          let totalExpensesPaid = 0;

          for (const entry of entries) {
            if (entry.type === "advance" || entry.type === "hisaab_given") {
              balance += entry.amount;
              totalAdvances += entry.amount;
            } else if (entry.type === "hisaab_received" || entry.type === "advance_recovered") {
              balance -= entry.amount;
              totalAdvances = Math.max(0, totalAdvances - entry.amount);
            } else if (entry.type === "expense_owed") {
              balance -= entry.amount;
              totalExpensesOwed += entry.amount;
            } else if (entry.type === "expense_paid") {
              balance += entry.amount;
              totalExpensesPaid += entry.amount;
            }
          }

          return {
            id: tech.id,
            name: tech.name,
            phone: tech.phone,
            email: tech.email,
            netBalance: Math.round(balance * 100) / 100,
            totalAdvances,
            totalExpensesOwed,
            totalExpensesPaid,
            entriesCount: entries.length,
            activeJobsCount: tech.jobs.length,
          };
        })
      );

      // C. Vendors / Suppliers (from Vendor database model with WHT configuration)
      let dbVendors = await prisma.vendor.findMany({
        include: {
          vendorLedgerEntries: {
            orderBy: { postingDate: "desc" },
            take: 1,
          },
          purchaseOrders: true,
          supplierInvoices: true,
        },
        orderBy: { name: "asc" },
      });

      if (dbVendors.length === 0) {
        // Seed standard HVAC suppliers with custom WHT rates
        await prisma.vendor.createMany({
          data: [
            {
              name: "Pak Electron Limited (PEL Spares)",
              contactPerson: "Kamran Siddiqui",
              phone: "+92 300 1234567",
              ntnNumber: "0819234-1",
              whtRate: 8, // Section 153 standard goods
              whtExempt: false,
              paymentTermsDays: 30,
            },
            {
              name: "Dawood Engineering Copper & Gas",
              contactPerson: "Tariq Mahmood",
              phone: "+92 321 9876543",
              ntnNumber: "1482930-5",
              whtRate: 11, // Section 153 services/mixed
              whtExempt: false,
              paymentTermsDays: 15,
            },
            {
              name: "Al-Rehman Refrigerants & Chemicals",
              contactPerson: "Hamza Farooq",
              phone: "+92 333 4567890",
              ntnNumber: "2948102-7",
              whtRate: 5,
              whtExempt: false,
              paymentTermsDays: 30,
            },
          ],
        });

        dbVendors = await prisma.vendor.findMany({
          include: {
            vendorLedgerEntries: {
              orderBy: { postingDate: "desc" },
              take: 1,
            },
            purchaseOrders: true,
            supplierInvoices: true,
          },
          orderBy: { name: "asc" },
        });
      }

      const vendors = await Promise.all(dbVendors.map(async (v) => {
        const totalPurchases = v.purchaseOrders.reduce((s, po) => s + po.totalAmount, 0);
        // Bug 13: when the vendor has sub-ledger entries, balanceDue is the sum
        // of those entries (credits - debits for AP), not the stored
        // runningBalance of the latest row, which can be stale. The approved-
        // invoice calculation below is only a fallback when there are no entries.
        const ledgerAgg = await prisma.vendorLedgerEntry.aggregate({
          where: { vendorId: v.id },
          _sum: { debit: true, credit: true },
          _count: true,
        });
        let balanceDue = 0;
        if (ledgerAgg._count > 0) {
          balanceDue = Math.round(((ledgerAgg._sum.credit || 0) - (ledgerAgg._sum.debit || 0)) * 100) / 100;
        } else {
          // Purchase orders are commitments, not AP liabilities.
          // Only approved/unpaid supplier bills constitute an Accounts Payable liability in GL.
          const approvedInvoices = (v.supplierInvoices || []).filter(
            (si: any) => si.matchStatus === "approved_for_payment" || si.paymentStatus === "partially_paid"
          );
          balanceDue = approvedInvoices.reduce(
            (s: number, inv: any) => s + Math.max(0, inv.totalAmount - (inv.paidAmount || 0)),
            0
          );
        }

        return {
          id: v.id,
          name: v.name,
          contactPerson: v.contactPerson,
          phone: v.phone,
          ntnNumber: v.ntnNumber,
          whtRate: v.whtRate,
          whtExempt: v.whtExempt,
          totalPurchases,
          totalPaid: totalPurchases - balanceDue,
          balanceDue,
          ordersCount: v.purchaseOrders.length,
        };
      }));

      // D. Care-Of / Principal Companies & FOC Orders
      const dbCareOf = await prisma.careOfParty.findMany({
        include: {
          jobs: {
            include: {
              customer: true,
              items: true,
              hisaabSettlements: {
                where: { status: { not: "superseded" } },
                orderBy: { settledAt: "desc" },
              },
            },
            orderBy: { createdAt: "desc" },
          },
        },
        orderBy: { companyName: "asc" },
      });

      const careOf = dbCareOf.map((co) => {
        let totalBilled = 0;
        let totalPaid = 0;
        let focJobsCount = 0;

        const jobs = co.jobs.map((j) => {
          let itemsTot = 0;
          for (const it of j.items) {
            itemsTot += (it.quantityActual ?? it.quantityPlanned) * it.unitRate;
          }
          const effectiveSettlements = j.hisaabSettlements.filter((s) => s.status === "posted");
          // Canonical FOC/company-payment measure: amountReceivedByAccountant
          // ONLY. The old `|| s.amountCollected` fallback counted the
          // technician's field collections as company payments.
          const settled = (effectiveSettlements.length ? effectiveSettlements : j.hisaabSettlements.slice(-1)).reduce(
            (sum, s) => sum + (s.amountReceivedByAccountant || 0),
            0
          );
          // FOC (referred by this company): price unknown until the company pays -> billed = received.
          const collected = j.isFoc ? settled + (j.focAmountReceived || 0) : settled;
          const jobNet = j.isFoc ? collected : Math.max(0, itemsTot - (j.discountAmount || 0));
          totalBilled += jobNet;
          totalPaid += collected;
          if (j.isFoc) focJobsCount++;

          return {
            id: j.id,
            jobNumber: j.jobNumber,
            jobType: j.jobType,
            status: j.status,
            isFoc: j.isFoc,
            remarks: j.remarks,
            customerName: j.customer?.name || "Customer",
            customerPhone: j.customer?.phone,
            createdAt: j.createdAt,
            finalizedAt: j.finalizedAt,
            amount: jobNet,
            paid: collected,
            balanceDue: Math.max(0, jobNet - collected),
            focPaymentStatus: j.isFoc ? (collected > 0 ? "received" : "awaiting_company_payment") : null,
          };
        });
        const focPendingCount = jobs.filter((x) => x.focPaymentStatus === "awaiting_company_payment").length;

        return {
          id: co.id,
          name: co.companyName,
          companyName: co.companyName,
          contactPerson: co.personName || "—",
          phone: co.phone || "—",
          totalBilled,
          totalPaid,
          balanceDue: Math.max(0, totalBilled - totalPaid),
          jobsCount: co.jobs.length,
          focJobsCount,
          focPendingCount,
          jobs,
        };
      });

      return NextResponse.json({
        success: true,
        customers: customerLedgers,
        technicians: techBalances,
        vendors,
        careOf,
      });
    }

    // 3. DETAILED STATEMENT OF ACCOUNT / PARTY LEDGER
    if (view === "party_ledger") {
      // Shared party, branch statement: the party record is company-wide,
      // the transactions shown are this branch's (super admin "all" =
      // consolidated). Technicians are branch-owned outright.
      const scoped = await scopeOrError(req, resolved.actor);
      if (scoped.error) return scoped.error;
      const partyBranchWhere = branchWhere<any>(scoped.scope);
      if (partyType === "customer" && partyId) {
        const customer = await prisma.customer.findUnique({
          where: { id: partyId },
          include: {
            jobs: {
              where: partyBranchWhere,
              include: { items: true, careOfParty: true },
              orderBy: { createdAt: "desc" },
            },
          },
        });

        if (!customer) {
          return NextResponse.json({ error: "Customer not found" }, { status: 404 });
        }

        // Bug 13: when sub-ledger entries exist, the statement IS those entries —
        // do not synthesise invoice lines (or invent payment lines dated
        // invoice-date + 1 day) from documents. The invoice/job synthesis below
        // remains only as a fallback for customers with no ledger entries.
        const subLedgerEntries = await prisma.customerLedgerEntry.findMany({
          where: { customerId: partyId, ...partyBranchWhere },
          orderBy: [{ postingDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        });

        if (subLedgerEntries.length > 0) {
          let ledgerRunning = 0;
          const subLedgerLines = subLedgerEntries.map((entry) => {
            ledgerRunning = Math.round((ledgerRunning + entry.debit - entry.credit) * 100) / 100;
            return {
              id: entry.id,
              date: entry.postingDate,
              refNumber: entry.documentNumber,
              type: entry.entryType.toUpperCase(),
              description: entry.notes || `Ledger entry (${entry.entryType.replaceAll("_", " ")})`,
              debit: entry.debit,
              credit: entry.credit,
              balance: ledgerRunning,
              status: entry.isFullyCleared ? "cleared" : "open",
            };
          });

          return NextResponse.json({
            success: true,
            party: {
              id: customer.id,
              name: customer.name,
              phone: customer.phone,
              email: customer.email,
              address: customer.addressText,
              balanceDue: ledgerRunning,
            },
            statement: subLedgerLines.reverse(), // most recent first
          });
        }

        const invoices = await prisma.invoice.findMany({
          where: { customerId: partyId, ...partyBranchWhere },
          orderBy: { createdAt: "asc" },
        });

        // Construct running statement
        const ledgerLines: any[] = [];
        let runningBalance = 0;

        for (const inv of invoices) {
          // Debit entry: Invoiced amount
          runningBalance += inv.amount;
          ledgerLines.push({
            id: `inv-${inv.id}`,
            date: inv.createdAt,
            refNumber: inv.invoiceNumber,
            type: "INVOICE",
            description: `HVAC Work Order Billing (${inv.jobId || "Direct"})`,
            debit: inv.amount,
            credit: 0,
            balance: runningBalance,
            status: inv.status,
          });

          // If paid, credit entry
          if (inv.status === "paid") {
            runningBalance -= inv.amount;
            ledgerLines.push({
              id: `pay-${inv.id}`,
              date: new Date(new Date(inv.createdAt).getTime() + 86400000),
              refNumber: `REC-${inv.invoiceNumber.replace("INV-", "")}`,
              type: "PAYMENT",
              description: `Payment received via Cash/Bank Transfer`,
              debit: 0,
              credit: inv.amount,
              balance: runningBalance,
              status: "cleared",
            });
          }
        }

        // If no formal invoices, list jobs directly
        if (ledgerLines.length === 0) {
          for (const j of customer.jobs) {
            if (j.isFoc) {
              ledgerLines.push({
                id: `job-${j.id}`,
                date: j.createdAt,
                refNumber: j.jobNumber,
                type: "FOC_ORDER",
                description: `[FOC — Free of Charge] ${j.jobType.toUpperCase()} (Billed to Corporate Partner: ${j.careOfParty?.companyName || "Principal"})`,
                debit: 0,
                credit: 0,
                balance: runningBalance,
                status: j.status,
                isFoc: true,
              });
              continue;
            }

            // Only billed jobs (Finalized / Verified) appear as charges —
            // and NO payment line is synthesized for them. The old code
            // added a "Settlement payment received on completion" credit
            // for every finalized job: a fabricated receipt that zeroed
            // the customer's balance on paper.
            if (j.status !== "Finalized" && j.status !== "Verified") continue;

            let total = 0;
            for (const it of j.items) {
              total += (it.quantityActual ?? it.quantityPlanned) * it.unitRate;
            }
            const net = Math.max(0, total - (j.discountAmount || 0));

            runningBalance += net;
            ledgerLines.push({
              id: `job-${j.id}`,
              date: j.createdAt,
              refNumber: j.jobNumber,
              type: "WORK_ORDER",
              description: `${j.jobType.toUpperCase()} — ${j.remarks || "HVAC Services"}`,
              debit: net,
              credit: 0,
              balance: runningBalance,
              status: j.status,
            });
          }
        }

        return NextResponse.json({
          success: true,
          party: {
            id: customer.id,
            name: customer.name,
            phone: customer.phone,
            email: customer.email,
            address: customer.addressText,
            balanceDue: runningBalance,
          },
          statement: ledgerLines.reverse(), // most recent first
        });
      }

      if (partyType === "care_of" && partyId) {
        const careOf = await prisma.careOfParty.findUnique({
          where: { id: partyId },
          include: {
            jobs: {
              where: partyBranchWhere,
              include: {
                customer: true,
                items: true,
                hisaabSettlements: {
                  where: { status: { not: "superseded" } },
                  orderBy: { settledAt: "asc" },
                },
              },
              orderBy: { createdAt: "desc" },
            },
          },
        });

        if (!careOf) {
          return NextResponse.json({ error: "Care-of partner not found" }, { status: 404 });
        }

        const ledgerLines: any[] = [];
        let runningBalance = 0;

        for (const j of careOf.jobs) {
          let total = 0;
          for (const it of j.items) {
            total += (it.quantityActual ?? it.quantityPlanned) * it.unitRate;
          }
          const postedForFoc = j.hisaabSettlements.filter((s) => s.status === "posted");
          const legacyFocPaid = j.isFoc
            ? (postedForFoc.length ? postedForFoc : j.hisaabSettlements.slice(-1)).reduce(
                (sum, s) => sum + (s.amountReceivedByAccountant || s.amountCollected || 0),
                0
              )
            : 0;
          // FOC: amount is unknown until the company pays -> billed = what was received (balance 0)
          const net = j.isFoc
            ? legacyFocPaid + (j.focAmountReceived || 0)
            : Math.max(0, total - (j.discountAmount || 0));
          const focAwaiting = j.isFoc && net <= 0;

          runningBalance += net;
          ledgerLines.push({
            id: `job-${j.id}`,
            jobId: j.id,
            date: j.createdAt,
            refNumber: j.jobNumber,
            type: j.isFoc ? "FOC_ORDER" : "WORK_ORDER",
            description: `${j.isFoc ? (focAwaiting ? "[FOC — awaiting company payment] " : "[FOC Order] ") : ""}${j.jobType.toUpperCase()} for ${j.customer?.name || "Customer"}${j.remarks ? ` — ${j.remarks}` : ""}`,
            debit: net,
            credit: 0,
            balance: runningBalance,
            status: j.status,
            isFoc: j.isFoc,
            focAwaiting,
          });

          if (j.isFoc && (j.focAmountReceived || 0) > 0) {
            runningBalance -= j.focAmountReceived;
            ledgerLines.push({
              id: `focpay-${j.id}`,
              jobId: j.id,
              date: j.focPaymentReceivedAt || j.createdAt,
              refNumber: j.focPaymentRef || `FOC-${j.jobNumber}`,
              type: "PAYMENT",
              description: `FOC payment received for ${j.jobNumber}`,
              debit: 0,
              credit: j.focAmountReceived,
              balance: runningBalance,
              status: "cleared",
              isFoc: true,
            });
          }

          const postedSettlements = j.hisaabSettlements.filter((s) => s.status === "posted");
          const effective = postedSettlements.length ? postedSettlements : j.hisaabSettlements.slice(-1);
          for (const st of effective) {
            const paid = st.amountReceivedByAccountant || st.amountCollected || 0;
            if (paid > 0) {
              runningBalance -= paid;
              ledgerLines.push({
                id: `set-${st.id}`,
                jobId: j.id,
                date: st.settledAt,
                refNumber: `REC-${j.jobNumber}`,
                type: "PAYMENT",
                description: `Payment received against ${j.jobNumber} (${st.settledBy || "Corporate"})`,
                debit: 0,
                credit: paid,
                balance: runningBalance,
                status: "cleared",
                isFoc: j.isFoc,
              });
            }
          }
        }

        return NextResponse.json({
          success: true,
          party: {
            id: careOf.id,
            name: careOf.companyName,
            companyName: careOf.companyName,
            contactPerson: careOf.personName,
            phone: careOf.phone,
            balanceDue: Math.round(runningBalance * 100) / 100,
          },
          statement: ledgerLines.reverse(),
        });
      }

      if (partyType === "technician" && partyId) {
        const tech = await prisma.employee.findUnique({
          where: { id: partyId },
        });
        if (tech) {
          try {
            assertCanAccessBranch(scoped.scope, tech.branchId ?? null);
          } catch (err: any) {
            return NextResponse.json(
              { error: "That technician belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
              { status: 403 }
            );
          }
        }

        const entries = await prisma.technicianLedgerEntry.findMany({
          where: { technicianId: partyId },
          orderBy: { createdAt: "desc" },
        });

        let running = 0;
        const formatted = entries.map((e) => {
          const isDebit = e.type === "advance" || e.type === "hisaab_given";
          return {
            id: e.id,
            date: e.createdAt,
            type: e.type,
            notes: e.notes || "—",
            refJobId: e.refJobId,
            amount: e.amount,
            isAdvance: isDebit,
          };
        });

        return NextResponse.json({
          success: true,
          party: tech,
          statement: formatted,
        });
      }

      if (partyType === "vendor") {
        // Vendor statement = the vendor sub-ledger (bills, payments, WHT),
        // not purchase orders only — payments never appeared before
        // (QA vouchers 1.9). Orders are still returned for compatibility.
        const vendorRef = partyId || searchParams.get("vendorName");
        if (!vendorRef) {
          return NextResponse.json({ error: "Vendor id or name is required" }, { status: 400 });
        }
        const vendor =
          (await prisma.vendor.findUnique({ where: { id: vendorRef } })) ||
          (await prisma.vendor.findFirst({
            where: { name: { equals: vendorRef, mode: "insensitive" } },
          }));
        if (!vendor) {
          return NextResponse.json({ error: "Vendor not found" }, { status: 404 });
        }
        const [ledgerEntries, pos] = await Promise.all([
          prisma.vendorLedgerEntry.findMany({
            where: { vendorId: vendor.id, ...partyBranchWhere },
            orderBy: [{ postingDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
          }),
          prisma.purchaseOrder.findMany({
            where: { supplierName: vendor.name, ...partyBranchWhere },
            include: { items: { include: { product: true } } },
            orderBy: { createdAt: "desc" },
          }),
        ]);
        let vendorRunning = 0;
        const statement = ledgerEntries.map((entry) => {
          vendorRunning = Math.round((vendorRunning + entry.credit - entry.debit) * 100) / 100;
          return {
            id: entry.id,
            date: entry.postingDate,
            refNumber: entry.documentNumber,
            type: entry.entryType.toUpperCase(),
            description: entry.notes || `Ledger entry (${entry.entryType.replaceAll("_", " ")})`,
            debit: entry.debit,
            credit: entry.credit,
            whtWithheld: entry.whtWithheld,
            balance: vendorRunning,
            status: entry.isFullyCleared ? "cleared" : "open",
          };
        });
        return NextResponse.json({
          success: true,
          vendorName: vendor.name,
          party: {
            id: vendor.id,
            name: vendor.name,
            phone: vendor.phone,
            email: vendor.email,
            address: vendor.addressText,
            balanceDue: vendorRunning,
          },
          statement: statement.reverse(),
          orders: pos,
        });
      }
    }

    // 4. EXPENSES & OUTFLOWS VIEW
    if (view === "expenses") {
      const scoped = await scopeOrError(req, resolved.actor);
      if (scoped.error) return scoped.error;
      // Query both field claims and operating journal expense entries
      const fieldClaims = await prisma.jobExpenseClaim.findMany({
        where: branchWhere<any>(scoped.scope),
        include: {
          job: {
            include: { customer: true },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 50,
      });

      // Query Journal entries hitting 5xxx and 6xxx accounts
      const expenseAccounts = await prisma.account.findMany({
        where: {
          type: "expense",
          ...branchWhere<any>(scoped.scope),
        },
      });
      const expenseAccIds = expenseAccounts.map((a) => a.id);

      const journalExpenses = await prisma.journalEntry.findMany({
        where: {
          ...branchWhere<any>(scoped.scope),
          status: { in: ["posted", "reversed", "reversal"] },
          lines: {
            some: {
              accountId: { in: expenseAccIds },
              debit: { gt: 0 },
            },
          },
        },
        include: {
          lines: {
            include: { account: true },
          },
        },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }],
        take: 50,
      });

      const formattedExpenses: any[] = [];

      for (const fc of fieldClaims) {
        formattedExpenses.push({
          id: fc.id,
          source: "FIELD_CLAIM",
          date: fc.createdAt,
          voucherNumber: `EXP-CLAIM-${fc.id.slice(-5)}`,
          payee: fc.job
            ? `Technician Field Claim (Job #${fc.job.jobNumber})`
            : "Technician Field Claim (no job — daily auto expense)",
          customerName: fc.job?.customer?.name,
          category: "Technician Field Expense",
          amount: fc.amount,
          accountCode: fc.category || "JOB",
          accountName: "Job expense claim (posted by its category at payout)",
          status: fc.status === "paid" ? "Paid / Reimbursed" : "Pending Clearance",
          notes: fc.note,
          receiptUrl: fc.receiptUrl,
        });
      }

      for (const je of journalExpenses) {
        const expLines = je.lines.filter((l) => expenseAccIds.includes(l.accountId) && l.debit > 0);
        const expLine = expLines[0];
        const credLine = je.lines.find((l) => l.credit > 0);
        if (expLine) {
          formattedExpenses.push({
            id: je.id,
            source: "JOURNAL_EXPENSE",
            date: je.date,
            voucherNumber: je.voucherNumber || `JV-${je.id.slice(-6).toUpperCase()}`,
            payee: je.memo,
            category: expLine.account?.name || "Operating Expense",
            amount: Math.round(expLines.reduce((sum, l) => sum + l.debit, 0) * 100) / 100,
            accountCode: expLine.account?.code,
            accountName: expLine.account?.name,
            disbursingAccount: credLine ? `${credLine.account?.code} - ${credLine.account?.name}` : "Cash Drawer",
            // Real status — reversed/pending used to display as "Posted".
            status: je.status === "posted" ? "Posted" : je.status === "reversed" ? "Reversed" : "Reversal",
            postedBy: je.postedBy,
            notes: je.memo,
            refType: je.refType,
          });
        }
      }

      const [totalFieldClaims, totalJournalExpenses] = await Promise.all([
        prisma.jobExpenseClaim.count({ where: branchWhere<any>(scoped.scope) }),
        prisma.journalEntry.count({
          where: {
            ...branchWhere<any>(scoped.scope),
            status: { in: ["posted", "reversed", "reversal"] },
            lines: { some: { accountId: { in: expenseAccIds }, debit: { gt: 0 } } },
          },
        }),
      ]);
      return NextResponse.json({
        success: true,
        expenses: formattedExpenses.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
        // Each source is capped at its latest 50 — say so instead of
        // silently dropping older vouchers from the register.
        cappedAtPerSource: 50,
        totalFieldClaims,
        totalJournalExpenses,
      });
    }

    // 5. POS COUNTER SALES REGISTER
    if (view === "pos_sales") {
      const sales = await prisma.posSale.findMany({
        include: {
          items: {
            include: { product: true },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 50,
      });

      const totalRevenue = sales.reduce((s, sl) => s + sl.totalAmount, 0);
      const cashSales = sales.filter((sl) => sl.paymentMethod === "cash").reduce((s, sl) => s + sl.totalAmount, 0);
      const cardSales = sales.filter((sl) => sl.paymentMethod === "card").reduce((s, sl) => s + sl.totalAmount, 0);

      const totalSalesCount = await prisma.posSale.count();
      return NextResponse.json({
        success: true,
        sales,
        cappedAt: 50,
        stats: {
          totalCount: totalSalesCount,
          shownCount: sales.length,
          totalRevenue,
          cashSales,
          cardSales,
        },
      });
    }

    // 6. GENERAL LEDGER ACCOUNT DRILLDOWN (T-Account View)
    // Optional from/to (YYYY-MM-DD, PKT calendar days): lines are limited to
    // the inclusive window and the running balance starts from the signed
    // opening balance of everything posted before `from` (cashbook pattern).
    // No params = full history from 0, as before, plus the summary fields.
    if (view === "account_drilldown") {
      const scoped = await scopeOrError(req, resolved.actor);
      if (scoped.error) return scoped.error;
      const fromParam = searchParams.get("from")?.trim() || null;
      const toParam = searchParams.get("to")?.trim() || null;
      const fromParts = fromParam ? parsePktDay(fromParam) : null;
      const toParts = toParam ? parsePktDay(toParam) : null;
      if ((fromParam && !fromParts) || (toParam && !toParts)) {
        return NextResponse.json(
          { error: "Invalid ledger date filter. Use YYYY-MM-DD." },
          { status: 400 }
        );
      }
      const fromBound = fromParts ? pktStartOfDay(fromParts.year, fromParts.month, fromParts.day) : null;
      const toBound = toParts ? pktEndOfDay(toParts.year, toParts.month, toParts.day) : null;
      if (fromBound && toBound && fromBound > toBound) {
        return NextResponse.json({ error: "Ledger 'from' must be on or before 'to'." }, { status: 400 });
      }
      // Same-day vouchers are all dated PKT midnight, so date alone ties:
      // createdAt then entry id give the true posting order, without which
      // intermediate running balances shuffle between same-day vouchers.
      const drilldownLines = {
        where: {
          journalEntry: {
            status: { in: ["posted", "reversed", "reversal"] },
            ...branchWhere<any>(scoped.scope),
            ...(fromBound || toBound
              ? {
                  date: {
                    ...(fromBound ? { gte: fromBound } : {}),
                    ...(toBound ? { lte: toBound } : {}),
                  },
                }
              : {}),
          },
        },
        include: {
          journalEntry: true,
        },
        orderBy: [
          { journalEntry: { date: "asc" as const } },
          { journalEntry: { createdAt: "asc" as const } },
          { journalEntry: { id: "asc" as const } },
        ],
      };
      let acc;
      if (accountId) {
        acc = await prisma.account.findFirst({
          where: { id: accountId, ...branchWhere<any>(scoped.scope) },
          include: { journalLines: drilldownLines },
        });
      } else if (accountCode) {
        // Codes are unique per branch: resolve inside the caller's branch
        // (super admin "all" prefers the main-branch row; pass accountId
        // for a specific branch's ledger).
        const candidates = await prisma.account.findMany({
          where: { code: accountCode, ...branchWhere<any>(scoped.scope) },
          include: { journalLines: drilldownLines },
        });
        acc =
          candidates.find((c) => c.branchId === scoped.scope.branchId) ||
          candidates.find((c) => c.branchId === scoped.scope.mainBranchId) ||
          candidates.find((c) => c.branchId === null) ||
          candidates[0];
      }

      if (!acc) {
        return NextResponse.json({ error: "Account not found" }, { status: 404 });
      }

      // Opening balance: signed (normal-balance direction) aggregate of
      // every line dated before the window — same status set as the lines.
      let openingBalance = 0;
      if (fromBound) {
        const openingAgg = await prisma.journalLine.aggregate({
          where: {
            accountId: acc.id,
            journalEntry: {
              status: { in: ["posted", "reversed", "reversal"] },
              ...branchWhere<any>(scoped.scope),
              date: { lt: fromBound },
            },
          },
          _sum: { debit: true, credit: true },
        });
        openingBalance =
          Math.round(
            signedLineBalance(acc.type, openingAgg._sum.debit ?? 0, openingAgg._sum.credit ?? 0) * 100
          ) / 100;
      }

      let runningBalance = openingBalance;
      let totalDebit = 0;
      let totalCredit = 0;
      const isNormalDebit = isDebitNormal(acc.type);

      const lines = acc.journalLines.map((jl) => {
        totalDebit += jl.debit;
        totalCredit += jl.credit;
        if (isNormalDebit) {
          runningBalance += jl.debit - jl.credit;
        } else {
          runningBalance += jl.credit - jl.debit;
        }

        return {
          id: jl.id,
          date: jl.journalEntry.date,
          memo: jl.journalEntry.memo,
          refType: jl.journalEntry.refType,
          refId: jl.journalEntry.refId,
          voucherNumber: jl.journalEntry.voucherNumber,
          branchId: jl.journalEntry.branchId ?? null,
          status: jl.journalEntry.status,
          partyType: jl.partyType,
          partyId: jl.partyId,
          debit: jl.debit,
          credit: jl.credit,
          runningBalance: Math.round(runningBalance * 100) / 100,
        };
      });

      const closingBalance = Math.round(runningBalance * 100) / 100;
      // account.totalBalance keeps its all-time meaning even for a bounded
      // period: closing already covers everything up to `to` (or all
      // history when `to` is absent), so only post-`to` movement is added.
      let totalBalance = closingBalance;
      if (toBound) {
        const afterAgg = await prisma.journalLine.aggregate({
          where: {
            accountId: acc.id,
            journalEntry: {
              status: { in: ["posted", "reversed", "reversal"] },
              ...branchWhere<any>(scoped.scope),
              date: { gt: toBound },
            },
          },
          _sum: { debit: true, credit: true },
        });
        totalBalance =
          Math.round(
            (closingBalance +
              signedLineBalance(acc.type, afterAgg._sum.debit ?? 0, afterAgg._sum.credit ?? 0)) *
              100
          ) / 100;
      }

      return NextResponse.json({
        success: true,
        account: {
          id: acc.id,
          code: acc.code,
          name: acc.name,
          type: acc.type,
          description: acc.description,
          branchId: acc.branchId ?? null,
          totalBalance,
        },
        branchId: scoped.scope.branchId,
        scopeMode: scoped.scope.mode,
        openingBalance,
        totalDebit: Math.round(totalDebit * 100) / 100,
        totalCredit: Math.round(totalCredit * 100) / 100,
        closingBalance,
        period: { from: fromParam, to: toParam },
        lines: lines.reverse(), // most recent on top
      });
    }

    // 7. TECHNICIANS ONLY (Legacy compatibility)
    if (view === "technicians") {
      const scoped = isOwnTechnicianLedger
        ? null
        : await scopeOrError(req, resolved.actor);
      if (scoped?.error) return scoped.error;
      const technicians = await prisma.employee.findMany({
        where: isOwnTechnicianLedger
          ? { role: "technician", id: technicianId! }
          : { role: "technician", ...branchWhere(scoped!.scope) },
        include: {
          jobs: {
            where: { status: { in: ["InProgress", "Assigned", "Accepted"] } },
          },
        },
      });

      const techBalances = await Promise.all(
        technicians.map(async (tech) => {
          const entries = await prisma.technicianLedgerEntry.findMany({
            where: { technicianId: tech.id },
            orderBy: { createdAt: "desc" },
          });

          let balance = 0;
          let totalAdvances = 0;
          let totalExpensesOwed = 0;
          let totalExpensesPaid = 0;

          for (const entry of entries) {
            if (entry.type === "advance" || entry.type === "hisaab_given") {
              balance += entry.amount;
              totalAdvances += entry.amount;
            } else if (entry.type === "hisaab_received" || entry.type === "advance_recovered") {
              balance -= entry.amount;
              totalAdvances = Math.max(0, totalAdvances - entry.amount);
            } else if (entry.type === "expense_owed") {
              balance -= entry.amount;
              totalExpensesOwed += entry.amount;
            } else if (entry.type === "expense_paid") {
              balance += entry.amount;
              totalExpensesPaid += entry.amount;
            }
          }

          return {
            id: tech.id,
            name: tech.name,
            phone: tech.phone,
            email: tech.email,
            netBalance: Math.round(balance * 100) / 100,
            totalAdvances,
            totalExpensesOwed,
            totalExpensesPaid,
            entriesCount: entries.length,
            activeJobsCount: tech.jobs.length,
          };
        })
      );

      let detailedEntries: any[] = [];
      if (technicianId && technicians.some((t) => t.id === technicianId)) {
        detailedEntries = await prisma.technicianLedgerEntry.findMany({
          where: { technicianId },
          orderBy: { createdAt: "desc" },
        });
      }

      return NextResponse.json({
        technicians: techBalances,
        detailedEntries,
      });
    }

    // 8. GENERAL JOURNAL (filters + pagination; array shape kept for the UI,
    // total/limit/offset ride in headers)
    if (view === "journal") {
      const scoped = await scopeOrError(req, resolved.actor);
      if (scoped.error) return scoped.error;
      const limitParam = parseInt(searchParams.get("limit") || "100", 10);
      const offsetParam = parseInt(searchParams.get("offset") || "0", 10);
      if (!Number.isInteger(limitParam) || limitParam < 1 || !Number.isInteger(offsetParam) || offsetParam < 0) {
        return NextResponse.json({ error: "Invalid limit/offset." }, { status: 400 });
      }
      const limit = Math.min(limitParam, 500);
      const fromParam = searchParams.get("from");
      const toParam = searchParams.get("to");
      const fromParts = fromParam ? parsePktDay(fromParam) : null;
      const toParts = toParam ? parsePktDay(toParam) : null;
      if ((fromParam && !fromParts) || (toParam && !toParts)) {
        return NextResponse.json({ error: "Invalid journal date filter. Use YYYY-MM-DD." }, { status: 400 });
      }
      const statusParam = searchParams.get("status");
      if (statusParam && !["posted", "reversed", "reversal", "pending_approval", "draft", "rejected"].includes(statusParam)) {
        return NextResponse.json({ error: `Unknown journal status '${statusParam}'.` }, { status: 400 });
      }
      const searchParam = searchParams.get("search")?.trim();
      // General Journal = journal vouchers ONLY (client rule). Without an
      // explicit refType the list used to flood with every system posting
      // (expense_reimbursement, customer_payment, …) because the UI never
      // passes refType. Default: manual_journal entries plus reversals OF
      // manual journals (a reversed JV and its reversal both belong here;
      // reversals of system postings do not). JournalEntry has no
      // self-relation, so reversalOfId membership needs the id lookup.
      // An explicit refType param is honoured exactly (lookup tool).
      const refTypeParam = searchParams.get("refType");
      let refTypeClause: any;
      if (refTypeParam) {
        refTypeClause = { refType: refTypeParam };
      } else {
        const manualJournals = await prisma.journalEntry.findMany({
          where: { refType: "manual_journal", ...branchWhere<any>(scoped.scope) },
          select: { id: true },
        });
        refTypeClause = {
          OR: [
            { refType: "manual_journal" },
            { refType: "reversal", reversalOfId: { in: manualJournals.map((e) => e.id) } },
          ],
        };
      }
      // AND array: the refType OR and the search OR must compose, not
      // overwrite each other as sibling OR keys would.
      const where: any = {
        ...(statusParam ? { status: statusParam } : {}),
        ...(fromParts || toParts
          ? {
              date: {
                ...(fromParts ? { gte: pktStartOfDay(fromParts.year, fromParts.month, fromParts.day) } : {}),
                ...(toParts ? { lte: pktEndOfDay(toParts.year, toParts.month, toParts.day) } : {}),
              },
            }
          : {}),
        AND: [
          branchWhere<any>(scoped.scope),
          refTypeClause,
          ...(searchParam
            ? [
                {
                  OR: [
                    { memo: { contains: searchParam, mode: "insensitive" } },
                    { voucherNumber: { contains: searchParam, mode: "insensitive" } },
                    { refId: { contains: searchParam, mode: "insensitive" } },
                  ],
                },
              ]
            : []),
        ],
      };
      const [entries, total] = await Promise.all([
        prisma.journalEntry.findMany({
          where,
          include: { lines: { include: { account: true } } },
          orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
          take: limit,
          skip: offsetParam,
        }),
        prisma.journalEntry.count({ where }),
      ]);
      // Resolve reversal links to voucher numbers so the UI never has to
      // show raw UUID fragments for cross-referencing.
      const linkedIds = Array.from(
        new Set(entries.flatMap((e) => [e.reversalOfId, e.reversedById]).filter(Boolean) as string[])
      );
      const linked = linkedIds.length
        ? await prisma.journalEntry.findMany({
            where: { id: { in: linkedIds }, ...branchWhere<any>(scoped.scope) },
            select: { id: true, voucherNumber: true },
          })
        : [];
      const numberById = new Map(linked.map((e) => [e.id, e.voucherNumber]));
      const withNumbers = entries.map((e) => ({
        ...e,
        reversalOfVoucherNumber: e.reversalOfId ? numberById.get(e.reversalOfId) || null : null,
        reversedByVoucherNumber: e.reversedById ? numberById.get(e.reversedById) || null : null,
      }));
      return NextResponse.json(withNumbers, {
        headers: {
          "X-Total-Count": String(total),
          "X-Limit": String(limit),
          "X-Offset": String(offsetParam),
        },
      });
    }

    // 9. INVOICES
    if (view === "invoices") {
      const invoices = await prisma.invoice.findMany({
        orderBy: { createdAt: "desc" },
      });
      return NextResponse.json(invoices);
    }

    // 9.5 CASHBOOK (CASH & BANK BOOK)
    if (view === "cashbook") {
      const targetAccountCode = searchParams.get("accountCode");
      const fromDate = searchParams.get("from");
      const toDate = searchParams.get("to");

      // All Cash and Bank posting accounts, derived from the chart (Cash & Bank group
      // 1110 or a configured Financial Account). Previously this used only the Setup
      // configuration when present and a fixed code list otherwise — both dropped
      // 11105 Cash with Technicians, so its movements never appeared in the cashbook.
      const cashScope = await scopeOrError(req, resolved.actor);
      if (cashScope.error) return cashScope.error;
      const cashAccounts = await cashBankLeafAccounts(cashScope.scope);

      if (
        targetAccountCode &&
        targetAccountCode !== "ALL" &&
        !cashAccounts.some((a) => a.code === targetAccountCode)
      ) {
        return NextResponse.json(
          { error: `Account '${targetAccountCode}' is not a cash or bank account.` },
          { status: 400 }
        );
      }
      const cashAccountIds = targetAccountCode && targetAccountCode !== "ALL"
        ? cashAccounts.filter((a) => a.code === targetAccountCode).map((a) => a.id)
        : cashAccounts.map((a) => a.id);

      // from/to may be full instants (the UI's rolling 7-day window is
      // exactly 168h) or PKT calendar days (YYYY-MM-DD). Invalid values are
      // a 400 — they used to 500 with raw Prisma text (QA D7).
      const parseCashbookBound = (raw: string | null, endOfDay: boolean): Date | null | "invalid" => {
        if (!raw) return null;
        const day = parsePktDay(raw);
        if (day) return endOfDay ? pktEndOfDay(day.year, day.month, day.day) : pktStartOfDay(day.year, day.month, day.day);
        const instant = new Date(raw);
        return Number.isNaN(instant.getTime()) ? "invalid" : instant;
      };
      const fromBound = parseCashbookBound(fromDate, false);
      const toBound = parseCashbookBound(toDate, true);
      if (fromBound === "invalid" || toBound === "invalid") {
        return NextResponse.json(
          { error: "Invalid cashbook date filter. Use YYYY-MM-DD or a full timestamp." },
          { status: 400 }
        );
      }
      if (fromBound && toBound && fromBound > toBound) {
        return NextResponse.json({ error: "Cashbook 'from' must be on or before 'to'." }, { status: 400 });
      }

      // Opening balance: everything posted before the window. The filtered
      // closing used to restart from 0, so "7 Days/Today/Month" closing was
      // period movement mislabelled as balance (QA accounts-gl D7).
      let openingBalance = 0;
      if (fromBound) {
        const openingAgg = await prisma.journalLine.aggregate({
          where: {
            accountId: { in: cashAccountIds },
            journalEntry: {
              status: { in: ["posted", "reversed", "reversal"] },
              ...branchWhere<any>(cashScope.scope),
              date: { lt: fromBound },
            },
          },
          _sum: { debit: true, credit: true },
        });
        openingBalance =
          Math.round(((openingAgg._sum.debit || 0) - (openingAgg._sum.credit || 0)) * 100) / 100;
      }

      const entries = await prisma.journalEntry.findMany({
        where: {
          ...branchWhere<any>(cashScope.scope),
          status: { in: ["posted", "reversed", "reversal"] },
          lines: {
            some: {
              accountId: { in: cashAccountIds },
            },
          },
          ...(fromBound || toBound
            ? {
                date: {
                  ...(fromBound ? { gte: fromBound } : {}),
                  ...(toBound ? { lte: toBound } : {}),
                },
              }
            : {}),
        },
        include: {
          lines: {
            include: {
              account: true,
            },
          },
        },
        orderBy: [{ date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      });

      let runningBalance = openingBalance;
      let totalReceipts = 0;
      let totalPayments = 0;

      const cashbookLines: any[] = [];

      for (const je of entries) {
        // Find the cash line(s)
        const cashLines = je.lines.filter((l) => cashAccountIds.includes(l.accountId));
        // Find the contra line(s) (the non-cash lines in this balanced entry)
        const contraLines = je.lines.filter((l) => !cashAccountIds.includes(l.accountId));

        for (const cl of cashLines) {
          const debit = cl.debit || 0;
          const credit = cl.credit || 0;
          const netEffect = debit - credit;
          runningBalance += netEffect;

          totalReceipts += debit;
          totalPayments += credit;

          // Determine contra account and description
          const contraNames = contraLines.map((c) => `${c.account?.code} - ${c.account?.name}`).join(", ");

          cashbookLines.push({
            id: cl.id,
            entryId: je.id,
            date: je.date,
            voucherRef:
              je.voucherNumber ||
              (je.refId && !/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(je.refId)
                ? je.refId
                : `${String(je.refType || "entry").replaceAll("_", " ")} · ${je.id.slice(0, 8).toUpperCase()}`),
            voucherNumber: je.voucherNumber,
            branchId: je.branchId ?? null,
            status: je.status,
            postedBy: je.postedBy,
            refType: je.refType,
            memo: je.memo,
            cashAccount: {
              id: cl.account.id,
              code: cl.account.code,
              name: cl.account.name,
            },
            contraAccount: contraNames || "Contra Posting / Balance",
            contraLines: contraLines.map((c) => ({
              accountCode: c.account.code,
              accountName: c.account.name,
              debit: c.debit,
              credit: c.credit,
            })),
            receiptAmount: debit, // Cash Inflow (Dr)
            paymentAmount: credit, // Cash Outflow (Cr)
            runningBalance: Math.round(runningBalance * 100) / 100,
          });
        }
      }

      // Reverse so newest transactions are first for UI display
      const sortedCashbook = [...cashbookLines].reverse();

      return NextResponse.json({
        success: true,
        summary: {
          openingBalance,
          totalReceipts: Math.round(totalReceipts * 100) / 100,
          totalPayments: Math.round(totalPayments * 100) / 100,
          periodNet: Math.round((totalReceipts - totalPayments) * 100) / 100,
          netClosingBalance: Math.round(runningBalance * 100) / 100,
          totalTransactions: cashbookLines.length,
        },
        entries: sortedCashbook,
        branchId: cashScope.scope.branchId,
        scopeMode: cashScope.scope.mode,
        cashAccounts: cashAccounts.map((a) => ({ id: a.id, code: a.code, name: a.name, branchId: a.branchId ?? null })),
      });
    }

    // 10. CHART OF ACCOUNTS (LEVEL 4 HIERARCHY + TREE + TABULAR)
    // Branch-scoped (slice 05): a branch user sees only their branch's chart;
    // a super admin in "all" mode gets the consolidated chart — same-code
    // accounts across branches rolled into one row per code (balances summed,
    // per-branch breakdown attached) so the code-keyed tree stays correct.
    // Perf round 2: balances come from a JournalLine groupBy aggregation
    // instead of fetching every journal line into JS. signedLineBalance is
    // linear (debit - credit or credit - debit), so summing first gives
    // identical balances; entriesCount is the group count.
    const scoped = await scopeOrError(req, resolved.actor);
    if (scoped.error) return scoped.error;
    const scope = scoped.scope;
    const [accounts, lineAggregates, controlMappings, branches] = await Promise.all([
      prisma.account.findMany({
        where: branchWhere(scope),
        orderBy: [{ code: "asc" }, { branchId: "asc" }],
      }),
      prisma.journalLine.groupBy({
        by: ["accountId"],
        where: { journalEntry: { status: { in: ["posted", "reversed", "reversal"] } } },
        _sum: { debit: true, credit: true },
        _count: { _all: true },
      }),
      prisma.accountMapping.findMany({
        where: { transactionType: { in: CONTROL_ACCOUNT_ROLES } },
        select: { accountId: true },
      }),
      prisma.branch.findMany({ select: { id: true, code: true, name: true, isMain: true } }),
    ]);
    const controlAccountIds = new Set(controlMappings.map((m) => m.accountId));
    const aggregateByAccount = new Map(lineAggregates.map((g) => [g.accountId, g]));
    const branchById = new Map(branches.map((b) => [b.id, b]));
    const mainBranch = branches.find((b) => b.isMain) || null;
    const branchLabelFor = (branchId: string | null) => {
      const b = branchId ? branchById.get(branchId) : mainBranch;
      return b ? `${b.name} (${b.code})` : "Main Branch";
    };

    const perAccount = accounts.map((acc) => {
      const aggregate = aggregateByAccount.get(acc.id);
      const balance = signedLineBalance(acc.type, aggregate?._sum.debit ?? 0, aggregate?._sum.credit ?? 0);
      return {
        id: acc.id,
        code: acc.code,
        name: acc.name,
        type: acc.type,
        level: acc.level,
        parentId: acc.parentId,
        isSystem: acc.isSystem,
        isActive: acc.isActive,
        // Core accounts (cash/bank, receivables, payables, inter-branch) are
        // identical in every branch: no rename/recode/delete (slice 05).
        isCoreLocked: isCoreLockedAccount(acc),
        branchId: acc.branchId,
        branchLabel: branchLabelFor(acc.branchId),
        // AR/AP control: pickers exclude these; direct lines are rejected.
        isControl: controlAccountIds.has(acc.id),
        currency: acc.currency,
        description: acc.description,
        balance: Math.round(balance * 100) / 100,
        entriesCount: aggregate?._count._all ?? 0,
      };
    });

    // Consolidated ("all branches"): one row per code. The representative row
    // (main branch first) supplies id/name/parent; balances sum across branches.
    let accountsWithBalance = perAccount;
    if (scope.mode === "all") {
      const byCode = new Map<string, (typeof perAccount)[number] & { branchBreakdown: any[] }>();
      const ordered = [...perAccount].sort((a, b) => {
        const rank = (x: (typeof perAccount)[number]) =>
          x.branchId === mainBranch?.id ? 0 : x.branchId === null ? 1 : 2;
        return rank(a) - rank(b);
      });
      for (const acc of ordered) {
        const existing = byCode.get(acc.code);
        if (!existing) {
          byCode.set(acc.code, {
            ...acc,
            branchLabel: "All branches (consolidated)",
            branchBreakdown: [
              { branchId: acc.branchId, branchLabel: acc.branchLabel, accountId: acc.id, balance: acc.balance, entriesCount: acc.entriesCount },
            ],
          });
        } else {
          existing.balance = Math.round((existing.balance + acc.balance) * 100) / 100;
          existing.entriesCount += acc.entriesCount;
          existing.isControl = existing.isControl || acc.isControl;
          existing.isCoreLocked = existing.isCoreLocked || acc.isCoreLocked;
          existing.branchBreakdown.push({
            branchId: acc.branchId,
            branchLabel: acc.branchLabel,
            accountId: acc.id,
            balance: acc.balance,
            entriesCount: acc.entriesCount,
          });
        }
      }
      accountsWithBalance = Array.from(byCode.values()).sort((a, b) => a.code.localeCompare(b.code));
    }

    // Optional chart filters (search/type/level) — honoured instead of
    // silently ignored. Unfiltered requests keep the exact old shape.
    const chartSearch = searchParams.get("search")?.trim().toLowerCase();
    const chartType = searchParams.get("type")?.trim().toLowerCase();
    const chartLevel = searchParams.get("level") ? parseInt(searchParams.get("level")!, 10) : null;
    const filteredAccounts = accountsWithBalance.filter(
      (a) =>
        (!chartSearch || a.code.toLowerCase().includes(chartSearch) || a.name.toLowerCase().includes(chartSearch)) &&
        (!chartType || a.type.toLowerCase() === chartType) &&
        (chartLevel === null || a.level === chartLevel)
    );
    const tree = buildChartOfAccountsTree(filteredAccounts);
    const flat = flattenChartOfAccounts(tree);

    if (view === "chart") {
      return NextResponse.json({
        success: true,
        tree,
        flat,
        rawAccounts: filteredAccounts,
        branchScope: {
          mode: scope.mode,
          branchId: scope.branchId,
          branchLabel: scope.mode === "all" ? "All branches (consolidated)" : branchLabelFor(scope.branchId),
          isSuperAdmin: scope.isSuperAdmin,
        },
      });
    }

    return NextResponse.json(filteredAccounts.filter((a) => a.level >= 4));
  } catch (err: any) {
    return accountsErrorResponse(err, "GET /api/accounts");
  }
}

/**
 * AR/AP control accounts must only move together with a customer/supplier sub-ledger entry.
 * Returns an error message when any of the given account ids is such a control account.
 */
async function controlAccountMessage(accountIds: string[]): Promise<string | null> {
  const mapped = await prisma.accountMapping.findMany({
    where: { transactionType: { in: CONTROL_ACCOUNT_ROLES } },
    select: { accountId: true, account: { select: { code: true, name: true } } },
  });
  const hit = mapped.find((m) => accountIds.includes(m.accountId));
  if (!hit) return null;
  return `${hit.account.code} ${hit.account.name} is a customer/supplier control account. Use Record Customer Payment, Supplier Payment, or the customer/supplier ledger adjustment so their sub-ledger stays in step.`;
}

/**
 * Resolve + validate journal lines (used by manual_journal_entry): each
 * line must name a valid, active, leaf (level 4) account by id or code and carry either a debit
 * or a credit — never both, never zero. Returns the resolved lines (accountId filled in) or an
 * error message for the caller to return as a 400.
 */
async function resolveJournalLines(
  rawLines: any[],
  branchId: string | null,
  mainBranchId?: string | null
): Promise<{ resolvedLines: any[] } | { error: string }> {
  // Accounts resolve inside the voucher branch's chart only: codes repeat
  // across branches, and an id from another branch must not post here.
  // Legacy null-branch accounts belong to Main (concreteBranchWhere).
  const accountBranchClause: any = await concreteBranchWhere(branchId);
  const resolvedLines: any[] = [];
  for (const [i, l] of rawLines.entries()) {
    const ref = String(l?.accountId || l?.accountCode || "").trim();
    const candidates = ref
      ? await prisma.account.findMany({
          where: { AND: [{ OR: [{ id: ref }, { code: ref }] }, accountBranchClause] },
        })
      : [];
    const acc =
      candidates.find((c) => c.id === ref) ||
      candidates.find((c) => c.branchId === branchId) ||
      candidates[0] ||
      null;
    if (!acc) {
      const elsewhere = ref
        ? await prisma.account.findFirst({ where: { OR: [{ id: ref }, { code: ref }] }, select: { code: true } })
        : null;
      return {
        error: elsewhere
          ? `Line ${i + 1}: account ${elsewhere.code} belongs to another branch. Choose the same account from this branch's chart.`
          : `Line ${i + 1}: choose a valid account.`,
      };
    }
    if (!acc.isActive || acc.level < 4) return { error: `Line ${i + 1}: account ${acc.code} is inactive or a group account.` };
    const drParsed = parseMoneySide(l.debit, `Line ${i + 1} debit`);
    if ("error" in drParsed) return { error: drParsed.error };
    const crParsed = parseMoneySide(l.credit, `Line ${i + 1} credit`);
    if ("error" in crParsed) return { error: crParsed.error };
    const dr = drParsed.amount, cr = crParsed.amount;
    if ((dr > 0) === (cr > 0)) return { error: `Line ${i + 1}: enter either a debit or a credit (not both, not zero).` };
    // Party attribution is preserved (it used to be silently dropped), but
    // the party must exist — a fake partyId would corrupt sub-ledger views.
    let partyType: string | null = null;
    let partyId: string | null = null;
    if (l.partyType || l.partyId) {
      partyType = String(l.partyType || "").trim().toLowerCase();
      partyId = String(l.partyId || "").trim();
      const partyExists =
        partyType === "customer"
          ? await prisma.customer.findUnique({ where: { id: partyId }, select: { id: true } })
          : partyType === "vendor" || partyType === "supplier"
            ? await prisma.vendor.findUnique({ where: { id: partyId }, select: { id: true } })
            : partyType === "technician" || partyType === "employee"
              ? await prisma.employee.findUnique({ where: { id: partyId }, select: { id: true, branchId: true } })
              : partyType === "care_of"
                ? await prisma.careOfParty.findUnique({ where: { id: partyId }, select: { id: true } })
                : null;
      if (!partyId || !partyExists) {
        return { error: `Line ${i + 1}: party '${l.partyType}/${l.partyId}' not found. Choose a real customer, vendor, technician or care-of party.` };
      }
      if (partyType === "technician" || partyType === "employee") {
        const branchErr = employeePartyBranchError(
          (partyExists as { branchId?: string | null }).branchId,
          branchId,
          mainBranchId
        );
        if (branchErr) return { error: `Line ${i + 1}: ${branchErr}` };
      }
      if (partyType === "supplier") partyType = "vendor";
    }
    resolvedLines.push({ accountId: acc.id, debit: dr, credit: cr, partyType, partyId });
  }
  // Same account on both sides is a net-zero wash that hides movement.
  const sidesByAccount = new Map<string, Set<string>>();
  for (const l of resolvedLines) {
    const sides = sidesByAccount.get(l.accountId) || new Set<string>();
    sides.add(l.debit > 0 ? "debit" : "credit");
    sidesByAccount.set(l.accountId, sides);
  }
  for (const sides of Array.from(sidesByAccount.values())) {
    if (sides.size > 1) {
      return { error: "The same account cannot be both debited and credited in one voucher. Net it to a single line." };
    }
  }
  return { resolvedLines };
}

/** Namespaced journal idempotency key from payload, or null. */
function voucherIdempotencyKey(action: string, payload: any): string | null {
  const raw = typeof payload?.idempotencyKey === "string" ? payload.idempotencyKey.trim() : "";
  return raw ? `${action}:${raw}`.slice(0, 190) : null;
}

/** Optional voucher date from payload with the back/future policy applied. */
function voucherDateFromPayload(payload: any): { date?: Date } | { error: string } {
  const raw = payload?.date ?? payload?.voucherDate ?? payload?.paymentDate;
  if (raw === undefined || raw === null || raw === "") return {};
  const parsed = parseVoucherDate(raw);
  if ("error" in parsed) return { error: parsed.error };
  return { date: parsed.date };
}

/**
 * Approval-threshold enforcement for general vouchers (QA D5): above
 * CompanySettings.approvalThreshold (default PKR 50,000) a manual journal /
 * cashbook / expense voucher needs a second-person role — admin, manager,
 * or accounts.approve_vouchers — instead of posting on one accountant's
 * say-so. Party payments (customer/vendor) are exempt: they carry their
 * own sub-ledger balance guards. Returns an error message or null.
 */
async function approvalThresholdError(
  actor: { role: string },
  amount: number,
  actorHas: (permission: string) => boolean
): Promise<string | null> {
  const settings = await prisma.companySettings.findFirst({ select: { approvalThreshold: true } });
  const threshold = settings?.approvalThreshold && settings.approvalThreshold > 0 ? settings.approvalThreshold : 50000;
  if (amount <= threshold) return null;
  const role = String(actor.role || "").toLowerCase();
  if (role === "admin" || role === "branch_admin" || role === "manager" || actorHas("accounts.approve_vouchers")) return null;
  return `This voucher of PKR ${amount.toLocaleString()} is above the approval threshold of PKR ${threshold.toLocaleString()}. A manager, admin or voucher approver must post or approve it.`;
}

/**
 * COA shape validation (QA accounts-gl D3/D4): real type, level 1-4, trimmed
 * code/name, and a parent exactly one level up of the same class (level 1
 * has no parent). Returns an error message or null. `parent` is the resolved
 * parent account or null when no parentId was given.
 */
function coaShapeError(opts: {
  code: unknown;
  name: unknown;
  type: unknown;
  level: unknown;
  parentId: unknown;
  parent: { level: number; type: string; isActive: boolean; code: string } | null;
}): string | null {
  const code = typeof opts.code === "string" ? opts.code.trim() : "";
  if (!code) return "Account code is required.";
  if (code !== opts.code || /\s/.test(code)) return "Account code cannot contain spaces.";
  if (code.length > 20) return "Account code is too long (max 20 characters).";
  const name = typeof opts.name === "string" ? opts.name.trim() : "";
  if (!name) return "Account name is required.";
  const type = typeof opts.type === "string" ? opts.type.trim().toLowerCase() : "";
  if (!(ACCOUNT_TYPES as readonly string[]).includes(type)) {
    return `Account type must be one of ${ACCOUNT_TYPES.join(", ")}.`;
  }
  const level = Number(opts.level);
  if (!Number.isInteger(level) || level < 1 || level > 4) {
    return "Account level must be a whole number from 1 to 4.";
  }
  if (level === 1) {
    if (opts.parentId) return "A level-1 account cannot have a parent.";
    return null;
  }
  if (!opts.parentId || !opts.parent) {
    return `Choose a parent group (level ${level - 1}) for the new account.`;
  }
  if (opts.parent.level !== level - 1) {
    return `Parent ${opts.parent.code} is level ${opts.parent.level}; a level-${level} account needs a level-${level - 1} parent.`;
  }
  if (!opts.parent.isActive) return `Parent account ${opts.parent.code} is inactive.`;
  if (!typeFitsGroup(type, opts.parent.type)) {
    return `A ${type} account cannot sit under parent ${opts.parent.code} (${opts.parent.type}). Choose a parent of the same class.`;
  }
  return null;
}

/** Permission required per POST action (anything not listed needs accounts.post_entries). */
const ACCOUNTS_ACTION_PERMISSION: Record<string, string> = {
  // Chart of accounts maintenance
  create_account: "accounts.chart_of_accounts",
  update_account: "accounts.chart_of_accounts",
  delete_account: "accounts.chart_of_accounts",
  bulk_import_accounts: "accounts.chart_of_accounts",
  post_opening_balance: "accounts.chart_of_accounts",
  copy_coa_to_branch: "accounts.chart_of_accounts",
  check_account_usage: "accounts.general_ledger",
  // Account role mapping / accounting engine configuration
  update_account_mapping: "settings.accounting",
  apply_same_as: "settings.accounting",
  review_suggestion: "settings.accounting",
  accept_high_confidence: "settings.accounting",
  create_and_map_account: "settings.accounting",
  scan_suggestions: "accounts.general_ledger",
  // Period control
  lock_fiscal_period: "settings.accounting",
  year_end_close: "settings.accounting",
  // Discount decisions belong to the discount approvers, same key as the job discount flow
  approve_item_discount: "jobs.approve_discount",
  reject_item_discount: "jobs.approve_discount",
};

// Client-supplied idempotency: every general-voucher action honours an
// Idempotency-Key header — a replay returns the original response instead
// of posting twice (timeout-retry safe). Payload idempotencyKey is also
// honoured at the journal level inside each action.
/** Temporary-voucher actions removed 2026-12-15 (owner order: only
 *  General Voucher). Answered 410 before any permission/idempotency
 *  handling so no role retains a back door. */
const REMOVED_TEMP_VOUCHER_ACTIONS = new Set(["create_voucher", "post_voucher", "reject_voucher"]);

export async function POST(req: NextRequest) {
  const action = await peekBodyAction(req);
  if (action && REMOVED_TEMP_VOUCHER_ACTIONS.has(action)) {
    return NextResponse.json(
      {
        error: "Temporary vouchers have been removed. Use General Vouchers (manual_journal_entry) instead.",
        code: "TEMPORARY_VOUCHERS_REMOVED",
      },
      { status: 410 }
    );
  }
  if (action && IDEMPOTENT_VOUCHER_ACTIONS.has(action)) {
    return withClientIdempotency(req, `POST /api/accounts:${action}`, null, () => postAccounts(req));
  }
  return postAccounts(req);
}

/** Vouchers are append-only: correction is by reversal, never edit/delete. */
export async function PATCH() {
  return NextResponse.json(
    { error: "Method not allowed. Posted vouchers cannot be edited; reverse the entry and post a corrected voucher." },
    { status: 405 }
  );
}
export async function PUT() {
  return PATCH();
}
export async function DELETE() {
  return PATCH();
}

async function postAccounts(req: NextRequest) {
  try {
    const gate = requirePermission(req, "accounts.general_ledger");
    if (gate.error) return gate.error;
    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: "Request body must be valid JSON." },
        { status: 400 }
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Request body must be a JSON object with an action." }, { status: 400 });
    }
    const { action, ...payload } = body;

    // Per-action permission: viewing the ledger is not enough to change it.
    const requiredForAction = ACCOUNTS_ACTION_PERMISSION[String(action)] || "accounts.post_entries";
    if (requiredForAction !== "accounts.general_ledger" && !actorHasPermission(gate.actor, requiredForAction)) {
      return NextResponse.json(
        {
          error: `Forbidden: role '${gate.actor.role}' lacks permission '${requiredForAction}' for '${action}'.`,
          permission: requiredForAction,
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      );
    }
    // Owner rule: the four hidden Accounts areas stay closed to the accountant
    // here too — their writes ride on shared keys (settings.accounting /
    // accounts.post_entries) that the accountant legitimately holds, so the
    // denial is keyed on the role (see ACCOUNTANT_BLOCKED_ACTIONS above).
    if (isAccountantRole(gate.actor.role) && ACCOUNTANT_BLOCKED_ACTIONS.has(String(action))) {
      return NextResponse.json(
        {
          error: `Forbidden: role 'accountant' cannot use '${action}': this accounting area is restricted for the accountant role.`,
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      );
    }
    // The audit trail always records the signed-in user, never a name sent by the browser.
    payload.actorName = gate.actor.name;
    payload.accountantName = gate.actor.name;
    payload.actorRole = gate.actor.role;

    // Branch scope for chart-of-accounts maintenance (slice 05). Other
    // actions keep their existing (GL slice) scoping; COA writes are confined
    // to the caller's branch, and core accounts cannot be renamed/recoded/
    // deleted in any branch.
    const COA_BRANCH_ACTIONS = new Set([
      "create_account",
      "update_account",
      "delete_account",
      "bulk_import_accounts",
      "check_account_usage",
      "create_and_map_account",
      "post_opening_balance",
      "copy_coa_to_branch",
    ]);
    let coaScope: BranchScope | null = null;
    if (COA_BRANCH_ACTIONS.has(String(action))) {
      const scoped = await scopeOrError(req, gate.actor);
      if (scoped.error) return scoped.error;
      coaScope = scoped.scope;
    }

    // Branch scope for journal/voucher postings (slice 12): these actions
    // stamp the entry with the caller's branch and resolve every account
    // inside that branch's chart. Service-backed party payments
    // (customer/job/vendor) are threaded by their owning slices;
    // AccountsPostingService.post still rejects mixed-branch lines and
    // derives the entry branch from its accounts meanwhile.
    const GL_BRANCH_ACTIONS = new Set([
      "manual_journal_entry",
      "record_cash_transaction",
      "reverse_entry",
      "add_expense",
      "give_tech_advance",
      "record_commission",
      "pay_commission",
    ]);
    let glScope: BranchScope | null = null;
    if (GL_BRANCH_ACTIONS.has(String(action))) {
      const scoped = await scopeOrError(req, gate.actor);
      if (scoped.error) return scoped.error;
      glScope = scoped.scope;
    }
    const glBranch = () => voucherBranchId(glScope!, payload.branchId);

    switch (action) {
      // 1. APPROVE ITEM DISCOUNT
      case "approve_item_discount": {
        const { jobId, itemId, discountAmount, accountantName = "Finance & Accounts" } = payload;
        if (!jobId || !itemId) {
          return NextResponse.json({ error: "Missing jobId or itemId" }, { status: 400 });
        }

        const updatedJob = await JobsService.giveItemDiscount(
          jobId,
          itemId,
          Number(discountAmount),
          accountantName
        );

        await AuditService.logActivity({
          actorName: accountantName,
          actorRole: payload.actorRole || "accountant",
          category: "DATA_MUTATION",
          action: `Approved item discount of PKR ${discountAmount} on Job #${updatedJob?.jobNumber}`,
          target: `Job:${jobId}:Item:${itemId}`,
          metadata: { discountAmount, approvedBy: accountantName },
        });

        return NextResponse.json({ success: true, job: updatedJob });
      }

      // 2. REJECT ITEM DISCOUNT
      case "reject_item_discount": {
        const { jobId, itemId, reason, accountantName = "Finance & Accounts" } = payload;
        if (!jobId || !itemId) {
          return NextResponse.json({ error: "Missing jobId or itemId" }, { status: 400 });
        }

        const updatedJob = await JobsService.rejectItemDiscount(
          jobId,
          itemId,
          accountantName,
          reason || "Discount declined by accounting department"
        );

        await AuditService.logActivity({
          actorName: accountantName,
          actorRole: payload.actorRole || "accountant",
          category: "DATA_MUTATION",
          action: `Rejected item discount request on Job #${updatedJob?.jobNumber}`,
          target: `Job:${jobId}:Item:${itemId}`,
          metadata: { reason },
        });

        return NextResponse.json({ success: true, job: updatedJob });
      }

      // 3. RECORD EXPENSE (Company Operating Expense or Technician Reimbursement)
      case "add_expense": {
        const {
          payeeType = "company",
          payeeName = "Operations",
          technicianId,
          expenseAccountCode = "",
          disbursingAccountCode,
          amount,
          memo,
          receiptRef,
          actorName = "Finance & Accounts",
        } = payload;

        const parsedAmount = parseMoneyAmount(amount, "Expense amount");
        if ("error" in parsedAmount) {
          return NextResponse.json({ error: parsedAmount.error }, { status: 400 });
        }
        const numAmount = parsedAmount.amount;
        const vDate = voucherDateFromPayload(payload);
        if ("error" in vDate) return NextResponse.json({ error: vDate.error }, { status: 400 });
        const thresholdErr = await approvalThresholdError(gate.actor, numAmount, (perm) =>
          actorHasPermission(gate.actor, perm)
        );
        if (thresholdErr) return NextResponse.json({ error: thresholdErr }, { status: 400 });

        const stamped = glBranch();
        if (stamped.error) return stamped.error;
        const branchId: string | null = stamped.branchId ?? null;
        // Fake technician / job must not create orphan ledger rows (D4).
        let technician: { id: string; name: string; branchId: string | null } | null = null;
        if (technicianId) {
          technician = await prisma.employee.findUnique({
            where: { id: String(technicianId) },
            select: { id: true, name: true, branchId: true },
          });
          if (!technician) {
            return NextResponse.json({ error: "Technician not found. Choose a real technician." }, { status: 404 });
          }
          const techBranchErr = employeePartyBranchError(technician.branchId, branchId, glScope!.mainBranchId);
          if (techBranchErr) return NextResponse.json({ error: techBranchErr }, { status: 400 });
        }
        if (payload.jobId) {
          const job = await prisma.job.findUnique({ where: { id: String(payload.jobId) }, select: { id: true } });
          if (!job) return NextResponse.json({ error: "Job not found." }, { status: 404 });
        }
        // Duplicate receipt reference = duplicate submission guard.
        const cleanReceiptRef = typeof receiptRef === "string" ? receiptRef.trim() : receiptRef;
        if (cleanReceiptRef) {
          const duplicate = await prisma.journalEntry.findFirst({
            where: { refType: "expense_voucher", refId: String(cleanReceiptRef), status: "posted", ...((await concreteBranchWhere(branchId)) as any) },
            select: { id: true, voucherNumber: true },
          });
          if (duplicate) {
            return NextResponse.json(
              {
                error: `Expense receipt reference '${cleanReceiptRef}' was already posted${duplicate.voucherNumber ? ` as ${duplicate.voucherNumber}` : ""}. Use a new reference if this is a different expense.`,
              },
              { status: 400 }
            );
          }
        }

        const expenseAcc = expenseAccountCode
          ? await AccountsPostingService.getAccountByCode(String(expenseAccountCode), prisma, { branchId })
          : await accountInBranch(
              await AccountMappingService.resolveAccount({ transactionType: "expense_reimbursement_expense" }),
              branchId,
              glScope!.mainBranchId
            );
        // An expense voucher debits an EXPENSE account only — cash, income
        // and AR/AP control accounts were all accepted before (QA D2/D9),
        // desyncing control accounts from their sub-ledgers.
        if (expenseAcc.type !== "expense") {
          return NextResponse.json(
            {
              error: `Account ${expenseAcc.code} (${expenseAcc.name}) is a ${expenseAcc.type} account. An expense voucher must debit an expense account; use a journal voucher for other adjustments.`,
            },
            { status: 400 }
          );
        }
        const expenseControlMsg = await controlAccountMessage([expenseAcc.id]);
        if (expenseControlMsg) return NextResponse.json({ error: expenseControlMsg }, { status: 400 });
        const disbursingAcc = disbursingAccountCode
          ? await AccountsPostingService.getCashBankAccountByCode(String(disbursingAccountCode), prisma, branchId)
          : await accountInBranch(
              await AccountMappingService.resolveAccount({ transactionType: "expense_reimbursement_disbursing" }),
              branchId,
              glScope!.mainBranchId
            );
        if (disbursingAcc.id === expenseAcc.id) {
          return NextResponse.json({ error: "Expense and disbursing accounts cannot be the same." }, { status: 400 });
        }

        const journal = await prisma.$transaction(async (tx) => {
          const posted = await AccountsPostingService.post({
            ...(vDate.date ? { date: vDate.date } : {}),
            memo: memo || `Expense: ${payeeName} (${cleanReceiptRef || "Voucher"})`,
            refType: "expense_voucher",
            refId: cleanReceiptRef ? String(cleanReceiptRef) : null,
            postedBy: actorName,
            actorRole: payload.actorRole,
            branchId,
            idempotencyKey: voucherIdempotencyKey("add_expense", payload),
            lines: [
              {
                accountId: expenseAcc.id,
                debit: numAmount,
                credit: 0,
                ...(technician ? { partyType: "technician", partyId: technician.id } : {}),
              },
              { accountId: disbursingAcc.id, debit: 0, credit: numAmount },
            ],
            tx,
          });
          if (technician) {
            await tx.technicianLedgerEntry.create({
              data: {
                technicianId: technician.id,
                type: "expense_paid",
                amount: numAmount,
                refJobId: payload.jobId ? String(payload.jobId) : null,
                journalEntryId: posted.id,
                ...(vDate.date ? { createdAt: vDate.date } : {}),
                notes: `${memo || "Field expense clearance"} [Ref: ${cleanReceiptRef || posted.voucherNumber || posted.id.slice(-4)}]`,
              },
            });
          }
          return posted;
        });

        await AuditService.logActivity({
          actorName,
          actorRole: payload.actorRole || "accountant",
          category: "DATA_MUTATION",
          action: `Recorded expense of PKR ${numAmount} for ${payeeName} [${expenseAcc.name}]`,
          target: `JournalEntry:${journal.id}`,
          metadata: { amount: numAmount, debitAccount: expenseAcc.code, creditAccount: disbursingAcc.code },
        });

        return NextResponse.json({ success: true, journal });
      }

      // 4. RECORD CUSTOMER PAYMENT (Receivable Clearance)
      case "record_customer_payment": {
        const {
          customerId,
          invoiceId,
          amount,
          paymentMethod = "cash",
          receiptMode,
          receivingAccountCode,
          notes,
          actorName = "Finance & Accounts",
        } = payload;

        const parsedAmount = parseMoneyAmount(amount, "Payment amount");
        if ("error" in parsedAmount) {
          return NextResponse.json({ error: parsedAmount.error }, { status: 400 });
        }
        const numAmount = parsedAmount.amount;
        const vDate = voucherDateFromPayload(payload);
        if ("error" in vDate) return NextResponse.json({ error: vDate.error }, { status: 400 });
        const mode = ["cash", "bank", "wallet"].includes(String(receiptMode)) ? (receiptMode as ReceiptMode) : null;

        let targetInvoice = null;
        let effectiveCustomerId = customerId;
        let alreadyPaid = 0;

        if (invoiceId) {
          targetInvoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
          if (!targetInvoice) {
            return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
          }
          if (targetInvoice.status === "paid") {
            return NextResponse.json(
              { error: `Invoice ${targetInvoice.invoiceNumber} is already fully paid.` },
              { status: 400 }
            );
          }
          if (targetInvoice.status === "cancelled") {
            return NextResponse.json(
              { error: `Invoice ${targetInvoice.invoiceNumber} is cancelled and cannot receive a payment.` },
              { status: 400 }
            );
          }
          if (effectiveCustomerId && targetInvoice.customerId && effectiveCustomerId !== targetInvoice.customerId) {
            return NextResponse.json(
              { error: `Invoice ${targetInvoice.invoiceNumber} belongs to a different customer.` },
              { status: 400 }
            );
          }
          effectiveCustomerId = effectiveCustomerId || targetInvoice.customerId;

          // Advisory pre-check only — the AUTHORITATIVE paid-to-date is
          // recomputed inside the transaction under a per-invoice lock
          // (below). This used to be the only check, computed outside the
          // tx with a "first credit line" heuristic, so two concurrent
          // receipts both passed it and overpaid the invoice.
          alreadyPaid = await CustomerReceiptService.paidToDate(prisma as any, invoiceId);

          const pendingBalance = Math.round((targetInvoice.amount - alreadyPaid) * 100) / 100;
          if (numAmount > pendingBalance + 0.01) {
            return NextResponse.json(
              {
                error: `Payment amount (PKR ${numAmount}) exceeds pending balance (PKR ${pendingBalance}) of Invoice ${targetInvoice.invoiceNumber}. Overpayment is rejected.`,
              },
              { status: 400 }
            );
          }
        }

        if (!effectiveCustomerId) {
          return NextResponse.json(
            { error: "Customer payment requires a customer or an invoice linked to a customer." },
            { status: 400 }
          );
        }
        // Fake customer was a 500; it is a clean 404 now.
        const customerExists = await prisma.customer.findUnique({
          where: { id: String(effectiveCustomerId) },
          select: { id: true },
        });
        if (!customerExists) {
          return NextResponse.json({ error: "Customer not found. Choose a real customer." }, { status: 404 });
        }

        const journal = await prisma.$transaction(async (tx) => {
          // Receipt mode decides the ledger: Cash -> 11101, Bank -> 11103, Wallet -> 11104.
          const cashAcc = await CustomerReceiptService.receivingAccount(tx, {
            receivingAccountCode,
            mode,
            paymentMethod,
          });
          if (!cashAcc || !cashAcc.isActive || cashAcc.type !== "asset" || cashAcc.level < 4) {
            throw new Error("Receiving account must be an active level-4 asset account.");
          }
          // No invoice named: settle what the customer owes (oldest invoices first); only the excess
          // becomes a customer advance (Cr 21105). AR is never credited beyond what is owed.
          if (!invoiceId) {
            return CustomerReceiptService.receiveOnAccount(tx, {
              customerId: effectiveCustomerId,
              amount: numAmount,
              receivingAccount: cashAcc,
              memo: notes || `Customer payment received via ${paymentMethod.toUpperCase()}`,
              postedBy: actorName,
              postedByRole: payload.actorRole,
              date: vDate.date,
              documentNumber: await generateCustomerReceiptNumber(tx, vDate.date || new Date()),
            });
          }
          const arAcc = await AccountMappingService.resolveAccount({
            transactionType: "customer_payment_receivable",
            prismaClient: tx,
          });
          // Serialize receipts per invoice and re-verify the balance
          // in-tx: the outside pre-check can be stale by the time we post.
          await tx.$executeRawUnsafe(
            "SELECT pg_advisory_xact_lock(hashtext($1))",
            `invoice_receipt:${invoiceId}`
          );
          const paidInTx = await CustomerReceiptService.paidToDate(tx, invoiceId);
          const pendingInTx = Math.round((targetInvoice!.amount - paidInTx) * 100) / 100;
          if (numAmount > pendingInTx + 0.01) {
            throw new Error(
              `Payment amount (PKR ${numAmount}) exceeds pending balance (PKR ${pendingInTx}) of Invoice ${targetInvoice!.invoiceNumber}. Overpayment is rejected.`
            );
          }
          const posted = await AccountsPostingService.post({
            ...(vDate.date ? { date: vDate.date } : {}),
            memo: notes || `Customer payment received via ${paymentMethod.toUpperCase()}`,
            refType: "customer_payment",
            refId: invoiceId,
            postedBy: actorName,
            actorRole: payload.actorRole,
            idempotencyKey: voucherIdempotencyKey("record_customer_payment", payload),
            lines: [
              { accountId: cashAcc.id, debit: numAmount, credit: 0 },
              { accountId: arAcc.id, debit: 0, credit: numAmount, partyType: "customer", partyId: effectiveCustomerId },
            ],
            tx,
          });

          if (invoiceId && targetInvoice) {
            const totalNowPaid = Math.round((numAmount + paidInTx) * 100) / 100;
            const isFullyPaid = totalNowPaid >= targetInvoice.amount - 0.01;
            await tx.invoice.update({
              where: { id: invoiceId },
              data: { status: isFullyPaid ? "paid" : "partially_paid" },
            });
            if (targetInvoice.projectId) {
              await tx.project.update({
                where: { id: targetInvoice.projectId },
                data: { paidAmount: { increment: numAmount } },
              });
            }
          }

          await SubLedgerService.recordCustomerEntry({
            customerId: effectiveCustomerId,
            entryType: "payment",
            documentNumber: targetInvoice!.invoiceNumber,
            journalEntryId: posted.id,
            debit: 0,
            credit: numAmount,
            notes: notes || `Customer payment receipt via ${paymentMethod}`,
            postingDate: vDate.date,
            tx,
          });
          return posted;
        });

        await AuditService.logActivity({
          actorName,
          actorRole: payload.actorRole || "accountant",
          category: "DATA_MUTATION",
          action: `Recorded customer payment receipt of PKR ${numAmount} via ${paymentMethod}`,
          target: customerId ? `Customer:${customerId}` : "CustomerPayment",
          metadata: { amount: numAmount, invoiceId, paymentMethod },
        });

        return NextResponse.json({ success: true, journal });
      }

      // 4.5 RECORD JOB / FOC PAYMENT (Corporate / Customer Job Payment)
      case "record_job_payment": {
        const {
          jobId,
          amount,
          paymentMethod = "bank_transfer",
          receivingAccountCode,
          notes,
          source = "company",
          actorName = "Finance & Accounts",
        } = payload;

        const parsedJobAmount = parseMoneyAmount(amount, "Payment amount");
        if (!jobId || "error" in parsedJobAmount) {
          return NextResponse.json(
            { error: "error" in parsedJobAmount ? parsedJobAmount.error : "Valid Job ID and positive payment amount are required." },
            { status: 400 }
          );
        }
        const numAmount = parsedJobAmount.amount;

        const job = await prisma.job.findUnique({
          where: { id: jobId },
          include: { customer: true, careOfParty: true, items: true, hisaabSettlements: true },
        });

        if (!job) {
          return NextResponse.json({ error: "Job not found" }, { status: 404 });
        }

        // Route-level completion gate (Job Card SOP, tightened 2026-12-01):
        // NO collection of any kind against an incomplete job — including an
        // office-mode "customer advance" (the previous asAdvance: true escape
        // hatch let money be taken for a job before completion, which the SOP
        // forbids; it is removed). FOC is rejected here and again inside
        // recordFocPayment; technician collections are rejected here and again
        // inside recordTechnicianCashHandover.
        if (!isJobCompleted(job)) {
          return NextResponse.json(
            { error: `Job ${job.jobNumber} must be completed before a payment can be collected for it.` },
            { status: 400 }
          );
        }

        // FOC job (referred by an external company): company payment, amount entered now.
        // Dr Cash/Bank, Cr Revenue (or Cr AR for legacy FOC jobs whose finalize booked revenue).
        if (job.isFoc) {
          const focResult = await JobsService.recordFocPayment(
            job.id,
            {
              amount: numAmount,
              receivingAccountCode,
              receivedDate: payload.receivedDate || null,
              reference: payload.reference || null,
              notes,
              paymentMethod,
            },
            actorName
          );
          await AuditService.logActivity({
            actorName,
            actorRole: payload.actorRole || "accountant",
            category: "DATA_MUTATION",
            action: `Recorded FOC company payment of PKR ${numAmount} on Job #${job.jobNumber} via ${paymentMethod}`,
            target: `Job:${job.id}`,
            metadata: { jobId: job.id, jobNumber: job.jobNumber, amount: numAmount, paymentMethod, company: job.careOfParty?.companyName, creditedTo: focResult.creditedTo },
          });
          return NextResponse.json({ success: true, focPayment: { totalReceived: focResult.totalReceived, creditedTo: focResult.creditedTo, journalEntryId: focResult.journal.id }, job });
        }

        // Office-collected (non-FOC) job: proper customer receipt against the invoice
        // (Dr Cash/Bank, Cr AR, customer sub-ledger). Technician hisaab/ledger untouched.
        if (!job.isFoc && job.paymentCollectionMode === "office") {
          const receipt = await JobsService.recordOfficeJobReceipt(job.id, numAmount, actorName, {
            receivingAccountCode,
            paymentMethod,
            receiptMode: ["cash", "bank", "wallet"].includes(String(payload.receiptMode)) ? payload.receiptMode : null,
            notes,
            whtAmount: payload.whtAmount,
          });
          await AuditService.logActivity({
            actorName,
            actorRole: payload.actorRole || "accountant",
            category: "DATA_MUTATION",
            action: `Recorded office receipt of PKR ${numAmount} on Job #${job.jobNumber} via ${paymentMethod}`,
            target: `Job:${job.id}`,
            metadata: { jobId: job.id, jobNumber: job.jobNumber, amount: numAmount, paymentMethod, ...receipt, journal: undefined },
          });
          return NextResponse.json({ success: true, receipt, job });
        }

        const depositAccLabel = receivingAccountCode
          ? `Account ${receivingAccountCode}`
          : "1000 - Cash on Hand";

        const paymentNotes =
          notes ||
          `${job.isFoc ? "FOC Company Payment" : "Work Order Payment"} received via ${paymentMethod.toUpperCase()} (${job.careOfParty?.companyName || job.customer?.name})`;

        const result = await JobsService.recordTechnicianCashHandover(
          job.id,
          null,
          numAmount,
          actorName,
          {
            depositAccount: depositAccLabel,
            notes: paymentNotes,
          }
        );

        await AuditService.logActivity({
          actorName,
          actorRole: payload.actorRole || "accountant",
          category: "DATA_MUTATION",
          action: `Recorded ${job.isFoc ? "FOC " : ""}job payment of PKR ${numAmount} on Job #${job.jobNumber} via ${paymentMethod}`,
          target: `Job:${job.id}`,
          metadata: { jobId: job.id, jobNumber: job.jobNumber, amount: numAmount, paymentMethod, isFoc: job.isFoc },
        });

        return NextResponse.json({ success: true, settlement: result, job });
      }

      // 5. GIVE TECHNICIAN CASH ADVANCE
      case "give_tech_advance": {
        const {
          technicianId,
          amount,
          disbursingAccountCode,
          notes,
          actorName = "Finance & Accounts",
        } = payload;

        const parsedAmount = parseMoneyAmount(amount, "Advance amount");
        if ("error" in parsedAmount || !technicianId) {
          return NextResponse.json(
            { error: "error" in parsedAmount ? parsedAmount.error : "Technician is required." },
            { status: 400 }
          );
        }
        const numAmount = parsedAmount.amount;
        const vDate = voucherDateFromPayload(payload);
        if ("error" in vDate) return NextResponse.json({ error: vDate.error }, { status: 400 });
        // Fake technician paid cash to nobody with an orphan ledger row (D4).
        const technician = await prisma.employee.findUnique({
          where: { id: String(technicianId) },
          select: { id: true, name: true, branchId: true },
        });
        if (!technician) {
          return NextResponse.json({ error: "Technician not found. Choose a real technician." }, { status: 404 });
        }
        const stamped = glBranch();
        if (stamped.error) return stamped.error;
        const branchId: string | null = stamped.branchId ?? null;
        const techBranchErr = employeePartyBranchError(technician.branchId, branchId, glScope!.mainBranchId);
        if (techBranchErr) return NextResponse.json({ error: techBranchErr }, { status: 400 });

        const advanceAcc = await accountInBranch(
          await AccountMappingService.resolveAccount({ transactionType: "advance_granted_receivable" }),
          branchId,
          glScope!.mainBranchId
        );
        const cashAcc = disbursingAccountCode
          ? await AccountsPostingService.getCashBankAccountByCode(String(disbursingAccountCode), prisma, branchId)
          : await accountInBranch(
              await AccountMappingService.resolveAccount({ transactionType: "advance_granted_disbursing" }),
              branchId,
              glScope!.mainBranchId
            );

        const { journal, entry } = await prisma.$transaction(async (tx) => {
          const journal = await AccountsPostingService.post({
            ...(vDate.date ? { date: vDate.date } : {}),
            memo: `Cash advance / float disbursed to technician ${technician.name}`,
            refType: "tech_advance",
            refId: technician.id,
            postedBy: actorName,
            actorRole: payload.actorRole,
            branchId,
            idempotencyKey: voucherIdempotencyKey("give_tech_advance", payload),
            lines: [
              { accountId: advanceAcc.id, debit: numAmount, credit: 0, partyType: "technician", partyId: technician.id },
              { accountId: cashAcc.id, debit: 0, credit: numAmount },
            ],
            tx,
          });
          const entry = await tx.technicianLedgerEntry.create({
            data: {
              technicianId: technician.id,
              type: "advance",
              amount: numAmount,
              journalEntryId: journal.id,
              ...(vDate.date ? { createdAt: vDate.date } : {}),
              notes: notes || "Cash advance disbursed by accounting",
            },
          });
          return { journal, entry };
        });

        await AuditService.logActivity({
          actorName,
          actorRole: payload.actorRole || "accountant",
          category: "DATA_MUTATION",
          action: `Issued cash advance of PKR ${numAmount} to technician`,
          target: `Technician:${technicianId}`,
          metadata: { amount: numAmount, entryId: entry.id },
        });

        return NextResponse.json({ success: true, journal, entry });
      }

      // 6. RECORD VENDOR / SUPPLIER PAYMENT
      case "record_vendor_payment": {
        const {
          vendorName,
          amount,
          disbursingAccountCode,
          memo,
          actorName = "Finance & Accounts",
        } = payload;

        const parsedAmount = parseMoneyAmount(amount, "Vendor payment amount");
        if ("error" in parsedAmount) {
          return NextResponse.json({ error: parsedAmount.error }, { status: 400 });
        }
        const numAmount = parsedAmount.amount;
        const vDate = voucherDateFromPayload(payload);
        if ("error" in vDate) return NextResponse.json({ error: vDate.error }, { status: 400 });

        // AP control may only move together with a supplier's sub-ledger, so the supplier must exist.
        const vendor = payload.vendorId
          ? await prisma.vendor.findUnique({ where: { id: String(payload.vendorId) } })
          : vendorName
            ? await prisma.vendor.findFirst({ where: { name: { equals: String(vendorName), mode: "insensitive" } } })
            : null;
        if (!vendor) {
          return NextResponse.json(
            { error: "Supplier not found in the supplier master. Add the supplier first so the payment is recorded on their ledger." },
            { status: 400 }
          );
        }

        // One payment path for on-account supplier payments: the same service the WHT screen uses
        // (applies the supplier's WHT rate when WHT is on, checks the paying account is cash/bank,
        // and writes the supplier sub-ledger).
        if (disbursingAccountCode) await AccountsPostingService.getCashBankAccountByCode(String(disbursingAccountCode));
        const paid = await TaxService.postVendorPaymentWithWht({
          vendorId: vendor.id,
          grossAmount: numAmount,
          disbursingAccountCode: disbursingAccountCode ? String(disbursingAccountCode) : undefined,
          paymentDate: vDate.date,
          supplierInvoiceId: payload.supplierInvoiceId ? String(payload.supplierInvoiceId) : undefined,
          memo: memo || `Payment to supplier: ${vendor.name}`,
          postedBy: actorName,
          postedByRole: payload.actorRole,
          idempotencyKey: voucherIdempotencyKey("record_vendor_payment", payload),
        });
        const journal = paid.journal;

        await AuditService.logActivity({
          actorName,
          actorRole: payload.actorRole || "accountant",
          category: "DATA_MUTATION",
          action: `Disbursed supplier payment of PKR ${numAmount} to ${vendor.name}`,
          target: `Vendor:${vendorName}`,
          metadata: { amount: numAmount, vendorName },
        });

        return NextResponse.json({ success: true, journal, taxCalculation: paid.taxCalculation });
      }

      // 7. GENERAL VOUCHER — manual balanced journal entry. Carries every
      // setting the removed temporary-voucher flow had: voucher-date
      // policy, validated party attribution, JV numbering, searchable
      // account picker (UI), idempotency, control-account guard, plus the
      // approval-threshold rule below.
      case "manual_journal_entry": {
        const { memo, lines, actorName = "Finance & Accounts" } = payload;
        if (!lines || lines.length < 2) {
          return NextResponse.json({ error: "At least two lines required for double-entry" }, { status: 400 });
        }

        // Optional voucher date ("YYYY-MM-DD", read as a Pakistan calendar
        // day). Until now the JV had NO date input at all: every voucher was
        // stamped with the server's current instant, so a voucher belonging
        // to a prior month could never be posted into it (and one posted
        // near a PKT month boundary could land in the wrong fiscal period).
        const vDate = voucherDateFromPayload(payload);
        if ("error" in vDate) return NextResponse.json({ error: vDate.error }, { status: 400 });
        const voucherDate = vDate.date;

        const stamped = glBranch();
        if (stamped.error) return stamped.error;
        const branchId: string | null = stamped.branchId ?? null;
        // Accept an account id or code per line, resolved inside this
        // branch's chart; reject unknown/other-branch accounts and
        // one-sided lines with a clear message.
        const resolved = await resolveJournalLines(lines as any[], branchId, glScope!.mainBranchId);
        if ("error" in resolved) return NextResponse.json({ error: resolved.error }, { status: 400 });
        const resolvedLines = resolved.resolvedLines;

        const controlMsg = await controlAccountMessage(resolvedLines.map((l: any) => String(l.accountId)));
        if (controlMsg) return NextResponse.json({ error: controlMsg }, { status: 400 });

        const journalTotal = resolvedLines.reduce((sum: number, l: any) => sum + l.debit, 0);
        const thresholdErr = await approvalThresholdError(gate.actor, journalTotal, (perm) =>
          actorHasPermission(gate.actor, perm)
        );
        if (thresholdErr) return NextResponse.json({ error: thresholdErr }, { status: 400 });

        const journal = await AccountsPostingService.post({
          ...(voucherDate ? { date: voucherDate } : {}),
          memo: memo || "Manual General Journal Adjustment",
          postedBy: actorName,
          actorRole: payload.actorRole,
          refType: "manual_journal",
          branchId,
          idempotencyKey: voucherIdempotencyKey("manual_journal_entry", payload),
          lines: resolvedLines,
        });

        await AuditService.logActivity({
          actorName,
          actorRole: payload.actorRole || "accountant",
          category: "DATA_MUTATION",
          action: `Posted manual balanced journal entry: "${memo}"`,
          target: `JournalEntry:${journal.id}`,
          metadata: { memo, linesCount: lines.length, branchId },
        });

        return NextResponse.json({ success: true, journal, branchId });
      }

      // 8. RECORD CASHBOOK TRANSACTION (Receipt, Payment, or Contra Bank/Cash Transfer)
      case "record_cash_transaction": {
        const {
          transactionType, // "receipt", "payment", "transfer"
          cashAccountCode,
          contraAccountCode,
          transferToAccountCode,
          amount,
          memo,
          partyName,
          actorName = "Finance & Accounts",
        } = payload;

        const parsedAmount = parseMoneyAmount(amount, "Transaction amount");
        if ("error" in parsedAmount) {
          return NextResponse.json({ error: parsedAmount.error }, { status: 400 });
        }
        const numAmount = parsedAmount.amount;
        const vDate = voucherDateFromPayload(payload);
        if ("error" in vDate) return NextResponse.json({ error: vDate.error }, { status: 400 });
        const thresholdErr = await approvalThresholdError(gate.actor, numAmount, (perm) =>
          actorHasPermission(gate.actor, perm)
        );
        if (thresholdErr) return NextResponse.json({ error: thresholdErr }, { status: 400 });

        const stamped = glBranch();
        if (stamped.error) return stamped.error;
        const branchId: string | null = stamped.branchId ?? null;
        const cashAcc = cashAccountCode
          ? await AccountsPostingService.getCashBankAccountByCode(String(cashAccountCode), prisma, branchId)
          : await accountInBranch(
              await AccountMappingService.resolveAccount({ transactionType: "customer_payment_receiving" }),
              branchId,
              glScope!.mainBranchId
            );
        let postingLines: Array<{ accountId: string; debit: number; credit: number; partyType?: string; partyId?: string }> = [];

        // Optional party attribution, validated + preserved on the contra line.
        let party: { partyType: string; partyId: string } | undefined;
        if (payload.partyType || payload.partyId) {
          const partyType = String(payload.partyType || "").trim().toLowerCase();
          const partyId = String(payload.partyId || "").trim();
          const exists =
            partyType === "customer"
              ? await prisma.customer.findUnique({ where: { id: partyId }, select: { id: true } })
              : partyType === "vendor" || partyType === "supplier"
                ? await prisma.vendor.findUnique({ where: { id: partyId }, select: { id: true } })
                : partyType === "technician" || partyType === "employee"
                  ? await prisma.employee.findUnique({ where: { id: partyId }, select: { id: true, branchId: true } })
                  : null;
          if (!partyId || !exists) {
            return NextResponse.json({ error: "Party not found. Choose a real customer, vendor or technician." }, { status: 404 });
          }
          if (partyType === "technician" || partyType === "employee") {
            const partyBranchErr = employeePartyBranchError(
              (exists as { branchId?: string | null }).branchId,
              branchId,
              glScope!.mainBranchId
            );
            if (partyBranchErr) return NextResponse.json({ error: partyBranchErr }, { status: 400 });
          }
          party = { partyType: partyType === "supplier" ? "vendor" : partyType, partyId };
        }

        if (transactionType === "receipt" || transactionType === "payment") {
          const contraAcc = contraAccountCode
            ? await AccountsPostingService.getAccountByCode(String(contraAccountCode), prisma, { branchId })
            : await accountInBranch(
                await AccountMappingService.resolveAccount({
                  transactionType: transactionType === "receipt" ? "cashbook_contra_revenue" : "cashbook_contra_expense",
                }),
                branchId,
                glScope!.mainBranchId
              );
          if (contraAcc.id === cashAcc.id) {
            return NextResponse.json(
              { error: "Contra account cannot be the same cash/bank account. A movement between cash/bank accounts is a transfer." },
              { status: 400 }
            );
          }
          const contraFull = await prisma.account.findUnique({
            where: { id: contraAcc.id },
            include: { parent: { select: { code: true } }, financialAccount: { select: { id: true } } },
          });
          if (contraFull && AccountsPostingService.isCashBankAccount(contraFull)) {
            return NextResponse.json(
              { error: `Contra account ${contraAcc.code} is another cash/bank account. Record this as a transfer, not a ${transactionType}.` },
              { status: 400 }
            );
          }
          postingLines =
            transactionType === "receipt"
              ? [
                  { accountId: cashAcc.id, debit: numAmount, credit: 0 },
                  { accountId: contraAcc.id, debit: 0, credit: numAmount, ...party },
                ]
              : [
                  { accountId: contraAcc.id, debit: numAmount, credit: 0, ...party },
                  { accountId: cashAcc.id, debit: 0, credit: numAmount },
                ];
        } else if (transactionType === "transfer") {
          if (!transferToAccountCode) {
            return NextResponse.json({ error: "A distinct destination account is required for transfers" }, { status: 400 });
          }
          // Intra-branch contra transfer only: both accounts resolve in
          // this branch's chart. Cash moving BETWEEN branches goes through
          // a BranchTransfer (approval + inter-branch clearing), never a
          // cashbook transfer voucher.
          const toAcc = await AccountsPostingService.getCashBankAccountByCode(String(transferToAccountCode), prisma, branchId);
          if (toAcc.id === cashAcc.id) {
            return NextResponse.json({ error: "A distinct destination account is required for transfers" }, { status: 400 });
          }
          postingLines = [
            { accountId: toAcc.id, debit: numAmount, credit: 0 },
            { accountId: cashAcc.id, debit: 0, credit: numAmount },
          ];
        } else {
          return NextResponse.json({ error: `Invalid transaction type: ${transactionType}` }, { status: 400 });
        }

        const controlMsg = await controlAccountMessage(postingLines.map((l) => l.accountId));
        if (controlMsg) return NextResponse.json({ error: controlMsg }, { status: 400 });

        const cleanPartyName = typeof partyName === "string" ? partyName.trim() : "";
        const journal = await AccountsPostingService.post({
          ...(vDate.date ? { date: vDate.date } : {}),
          postedBy: actorName,
          actorRole: payload.actorRole,
          // Party name is preserved even when a memo is supplied.
          memo: memo
            ? cleanPartyName && !String(memo).includes(cleanPartyName)
              ? `${memo} (${cleanPartyName})`
              : memo
            : `Cashbook ${transactionType.toUpperCase()} - ${cleanPartyName || "Direct Transaction"}`,
          refType: `cashbook_${transactionType}`,
          branchId,
          idempotencyKey: voucherIdempotencyKey("record_cash_transaction", payload),
          lines: postingLines,
        });

        await AuditService.logActivity({
          actorName,
          actorRole: payload.actorRole || "accountant",
          category: "DATA_MUTATION",
          action: `Recorded Cashbook ${transactionType}: PKR ${numAmount} (${memo || "Direct Entry"})`,
          target: `JournalEntry:${journal.id}`,
          metadata: { transactionType, amount: numAmount, cashAccountCode, partyName, branchId },
        });

        return NextResponse.json({ success: true, journal, branchId });
      }

      // 9. REVERSE JOURNAL ENTRY (Immutable Reversal)
      case "reverse_entry": {
        const { entryId, reason, actorName = "Finance & Accounts" } = payload;
        if (!entryId) {
          return NextResponse.json({ error: "Missing entryId to reverse" }, { status: 400 });
        }
        const original = await prisma.journalEntry.findUnique({
          where: { id: String(entryId) },
          select: { id: true, branchId: true },
        });
        if (!original) {
          return NextResponse.json({ error: "Journal entry not found." }, { status: 404 });
        }
        try {
          assertCanAccessBranch(glScope!, original.branchId ?? null);
        } catch {
          return NextResponse.json(
            { error: "That voucher belongs to another branch and cannot be reversed from here.", code: "BRANCH_ACCESS_DENIED" },
            { status: 403 }
          );
        }
        const reversal = await AccountsPostingService.reverseEntry({
          journalEntryId: String(entryId),
          reason: reason || "Manual correction via reversal voucher",
          reversedBy: actorName,
          reversedByRole: payload.actorRole,
        });
        return NextResponse.json({ success: true, reversal, branchId: original.branchId ?? null });
      }

      // 10. VENDOR PAYMENT WITH SECTION 153 WHT & CPR LOGGING
      case "vendor_payment":
      case "post_vendor_payment_wht": {
        const {
          vendorId,
          grossAmount,
          paymentAccountCode,
          memo,
          cprNumber,
          actorName = "Finance & Accounts",
        } = payload;

        if (!vendorId) {
          return NextResponse.json({ error: "Missing vendorId" }, { status: 400 });
        }
        const parsedGross = parseMoneyAmount(grossAmount, "Gross payment amount");
        if ("error" in parsedGross) {
          return NextResponse.json({ error: parsedGross.error }, { status: 400 });
        }
        const vDate = voucherDateFromPayload(payload);
        if ("error" in vDate) return NextResponse.json({ error: vDate.error }, { status: 400 });
        if (paymentAccountCode) await AccountsPostingService.getCashBankAccountByCode(String(paymentAccountCode));

        const result = await TaxService.postVendorPaymentWithWht({
          vendorId: String(vendorId),
          grossAmount: parsedGross.amount,
          disbursingAccountCode: paymentAccountCode ? String(paymentAccountCode) : undefined,
          paymentDate: vDate.date,
          supplierInvoiceId: payload.supplierInvoiceId ? String(payload.supplierInvoiceId) : undefined,
          memo,
          cprNumber,
          postedBy: actorName,
          postedByRole: payload.actorRole,
          idempotencyKey: voucherIdempotencyKey("vendor_payment", payload),
        });

        return NextResponse.json(result);
      }

      // 11. BANK RECONCILIATION - CSV IMPORT
      case "bank_rec_import": {
        const { bankAccountId, csvText } = payload;
        if (!bankAccountId || !csvText) {
          return NextResponse.json({ error: "Missing bankAccountId or csvText" }, { status: 400 });
        }
        const result = await BankReconciliationService.importCsvStatement(String(bankAccountId), String(csvText));
        return NextResponse.json(result);
      }

      // 12. BANK RECONCILIATION - AUTO MATCH
      case "bank_rec_automatch": {
        const { bankAccountId } = payload;
        if (!bankAccountId) {
          return NextResponse.json({ error: "Missing bankAccountId" }, { status: 400 });
        }
        const result = await BankReconciliationService.autoMatch(String(bankAccountId));
        return NextResponse.json(result);
      }

      // 13. BANK RECONCILIATION - MANUAL MATCH
      case "bank_rec_manualmatch": {
        const { statementLineId, journalLineId, actorName = "Finance & Accounts" } = payload;
        if (!statementLineId || !journalLineId) {
          return NextResponse.json({ error: "Missing statementLineId or journalLineId" }, { status: 400 });
        }
        const matched = await BankReconciliationService.manualMatch(String(statementLineId), String(journalLineId), actorName, payload.actorRole);
        return NextResponse.json({ success: true, matched });
      }

      // 14. BANK RECONCILIATION - UNMATCH
      case "bank_rec_unmatch": {
        const { statementLineId, actorName = "Finance & Accounts" } = payload;
        if (!statementLineId) {
          return NextResponse.json({ error: "Missing statementLineId" }, { status: 400 });
        }
        const unmatched = await BankReconciliationService.unmatch(String(statementLineId), actorName, payload.actorRole);
        return NextResponse.json({ success: true, unmatched });
      }

      // 15. FIXED ASSET - CREATE
      case "add_fixed_asset": {
        const {
          assetTag,
          name,
          category,
          cost,
          salvageValue,
          usefulLifeMonths,
          inServiceDate,
          assetAccountCode,
          depExpenseAccountCode,
          accumDepAccountCode,
        } = payload;

        const inServiceParts = inServiceDate ? parsePktDay(String(inServiceDate).slice(0, 10)) : null;
        if (inServiceDate && !inServiceParts) {
          return NextResponse.json({ error: "Invalid in-service date. Use a real calendar date as YYYY-MM-DD." }, { status: 400 });
        }
        if (typeof cost === "boolean" || Array.isArray(cost) || (cost !== undefined && cost !== null && cost !== "" && !Number.isFinite(Number(cost)))) {
          return NextResponse.json({ error: "Asset cost must be a valid number." }, { status: 400 });
        }
        // Bought on credit (Cr 2000 AP) needs the supplier, so the AP sub-ledger knows who is owed.
        const onCredit = (Number(cost) || 0) > 0 && payload.paidFromAccountCode !== "none" &&
          (!payload.paidFromAccountCode || payload.paidFromAccountCode === "ap");
        const apVendor = onCredit && payload.vendorId
          ? await prisma.vendor.findUnique({ where: { id: String(payload.vendorId) }, select: { id: true, name: true } })
          : null;
        if (onCredit && !apVendor) {
          return NextResponse.json(
            { error: "Choose the supplier when the asset is bought on credit (Accounts Payable), or pick the cash/bank account it was paid from." },
            { status: 400 }
          );
        }

        // Asset record and purchase journal are saved together (one transaction).
        const { asset, purchaseJournal } = await prisma.$transaction(async (tx) => {
        const asset = await FixedAssetService.createAsset({
          tx,
          assetTag,
          name,
          category,
          cost: Number(cost) || 0,
          salvageValue: Number(salvageValue) || 0,
          usefulLifeMonths: Number(usefulLifeMonths) || 12,
          inServiceDate: inServiceParts
            ? pktStartOfDay(inServiceParts.year, inServiceParts.month, inServiceParts.day)
            : new Date(),
          assetAccountCode,
          depExpenseAccountCode,
          accumDepAccountCode,
          // Vehicles / tools / machinery live in 1510; office equipment & other assets in 1500.
          ...(assetAccountCode ? {} : /vehicle|tool|machin|equipment.*(field|workshop)/i.test(String(category || "")) ? { assetAccountCode: "15102" } : {}),
        });

        // Purchase journal: Dr fixed-asset account / Cr cash-bank (paid now) or 2000 AP (on credit).
        const assetCost = Number(asset.acquisitionCost) || 0;
        let purchaseJournal = null;
        if (assetCost > 0 && payload.paidFromAccountCode !== "none") {
          const assetAcc = await AccountsPostingService.getAccountByCode(asset.assetAccountCode, tx);
          const creditAcc = payload.paidFromAccountCode && payload.paidFromAccountCode !== "ap"
            ? await AccountsPostingService.getCashBankAccountByCode(String(payload.paidFromAccountCode), tx)
            : await AccountMappingService.resolveAccount({ transactionType: "ap_control", prismaClient: tx });
          purchaseJournal = await AccountsPostingService.post({
            date: asset.acquisitionDate,
            memo: `Fixed asset purchase ${asset.assetNumber} - ${asset.name}`,
            refType: "fixed_asset_purchase",
            refId: asset.id,
            postedBy: payload.actorName || "Accountant",
            actorRole: payload.actorRole,
            idempotencyKey: `fixed_asset_purchase:${asset.id}`,
            lines: [
              { accountId: assetAcc.id, debit: assetCost, credit: 0 },
              apVendor
                ? { accountId: creditAcc.id, debit: 0, credit: assetCost, partyType: "vendor", partyId: apVendor.id }
                : { accountId: creditAcc.id, debit: 0, credit: assetCost },
            ],
            tx,
          });
          if (apVendor) {
            await SubLedgerService.recordVendorEntry({
              vendorId: apVendor.id,
              entryType: "bill",
              documentNumber: asset.assetNumber,
              journalEntryId: purchaseJournal.id,
              debit: 0,
              credit: assetCost,
              notes: `Fixed asset bought on credit: ${asset.name}`,
              tx,
            });
          }
        }
        return { asset, purchaseJournal };
        }, { maxWait: 10000, timeout: 30000 });

        return NextResponse.json({ success: true, asset, purchaseJournal });
      }

      // FIXED ASSET helper ends. TECHNICIAN COMMISSION - accrue (Dr 5120 / Cr 2110)
      case "record_commission":
      case "pay_commission": {
        const { technicianId, amount, jobId, memo, cashAccountCode, actorName = "Accountant" } = payload;
        const parsedAmount = parseMoneyAmount(amount, "Commission amount");
        if (!technicianId || "error" in parsedAmount) {
          return NextResponse.json(
            { error: "error" in parsedAmount ? parsedAmount.error : "technicianId and a positive amount are required" },
            { status: 400 }
          );
        }
        const numAmount = parsedAmount.amount;
        const vDate = voucherDateFromPayload(payload);
        if ("error" in vDate) return NextResponse.json({ error: vDate.error }, { status: 400 });
        const tech = await prisma.employee.findUnique({ where: { id: String(technicianId) }, select: { id: true, name: true, branchId: true } });
        if (!tech) return NextResponse.json({ error: "Technician not found" }, { status: 404 });
        const stamped = glBranch();
        if (stamped.error) return stamped.error;
        const branchId: string | null = stamped.branchId ?? null;
        const techBranchErr = employeePartyBranchError(tech.branchId, branchId, glScope!.mainBranchId);
        if (techBranchErr) return NextResponse.json({ error: techBranchErr }, { status: 400 });
        // Fake jobId was accepted and stored as the ref (QA D9).
        let commissionJob: { id: string; jobNumber: string } | null = null;
        if (jobId) {
          commissionJob = await prisma.job.findUnique({
            where: { id: String(jobId) },
            select: { id: true, jobNumber: true },
          });
          if (!commissionJob) return NextResponse.json({ error: "Job not found. Choose a real job." }, { status: 404 });
        }
        const payable = await accountInBranch(
          await AccountMappingService.resolveAccount({ transactionType: "technician_commission_payable" }),
          branchId,
          glScope!.mainBranchId
        );
        const isPay = action === "pay_commission";
        const other = isPay
          ? cashAccountCode
            ? await AccountsPostingService.getCashBankAccountByCode(String(cashAccountCode), prisma, branchId)
            : await accountInBranch(
                await AccountMappingService.resolveAccount({ transactionType: "expense_reimbursement_disbursing" }),
                branchId,
                glScope!.mainBranchId
              )
          : await accountInBranch(
              await AccountMappingService.resolveAccount({ transactionType: "technician_commission_expense" }),
              branchId,
              glScope!.mainBranchId
            );
        if (!isPay && other.type !== "expense") {
          return NextResponse.json(
            { error: `Commission expense mapping points at ${other.code} (${other.name}), a ${other.type} account. Fix the account mapping to an expense account.` },
            { status: 400 }
          );
        }
        const refType = isPay ? "commission_payment" : "commission_accrual";
        const refId = commissionJob ? commissionJob.id : tech.id;
        const clientKey = typeof payload.idempotencyKey === "string" && payload.idempotencyKey.trim()
          ? `${refType}:${payload.idempotencyKey.trim()}`.slice(0, 190)
          : null;
        const journal = await prisma.$transaction(async (tx) => {
          // One commission post per technician at a time (stops double-clicks racing each other).
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `commission:${tech.id}`);
          if (clientKey) {
            const prior = await tx.journalEntry.findUnique({ where: { idempotencyKey: clientKey } });
            if (prior) return prior;
          } else {
            // No key sent: treat an identical post in the last 2 minutes as a duplicate submit.
            const recent = await tx.journalEntry.findFirst({
              where: { refType, refId, status: "posted", createdAt: { gte: new Date(Date.now() - 2 * 60 * 1000) } },
              include: { lines: true },
              orderBy: { createdAt: "desc" },
            });
            const sameAmount = recent?.lines.some(
              (l) => l.accountId === payable.id && l.partyId === tech.id && Math.abs((isPay ? l.debit : l.credit) - numAmount) < 0.005
            );
            if (recent && sameAmount) {
              throw new Error(`The same commission ${isPay ? "payment" : "entry"} for ${tech.name} was just posted. Refresh before posting again.`);
            }
          }
          if (isPay) {
            const lines = await tx.journalLine.findMany({
              where: { accountId: payable.id, partyType: "technician", partyId: tech.id },
              select: { debit: true, credit: true },
            });
            const owed = Math.round(lines.reduce((a, l) => a + (l.credit || 0) - (l.debit || 0), 0) * 100) / 100;
            if (numAmount > owed + 0.005) {
              throw new Error(`Commission payable for ${tech.name} is only PKR ${owed}. Cannot pay PKR ${numAmount}.`);
            }
          }
          return AccountsPostingService.post({
            ...(vDate.date ? { date: vDate.date } : {}),
            memo: memo || `${isPay ? "Commission paid to" : "Commission earned by"} ${tech.name}${commissionJob ? ` (job ${commissionJob.jobNumber})` : ""}`,
            refType,
            refId,
            postedBy: actorName,
            actorRole: payload.actorRole,
            branchId,
            idempotencyKey: clientKey,
            lines: isPay
              ? [
                  { accountId: payable.id, debit: numAmount, credit: 0, partyType: "technician", partyId: tech.id },
                  { accountId: other.id, debit: 0, credit: numAmount },
                ]
              : [
                  { accountId: other.id, debit: numAmount, credit: 0 },
                  { accountId: payable.id, debit: 0, credit: numAmount, partyType: "technician", partyId: tech.id },
                ],
            tx,
          });
        }, { maxWait: 10000, timeout: 30000 });
        await AuditService.logActivity({
          actorName,
          actorRole: payload.actorRole || "accountant",
          category: "DATA_MUTATION",
          action: `${isPay ? "Paid" : "Recorded"} commission PKR ${numAmount} for ${tech.name}`,
          target: `Technician:${tech.id}`,
          metadata: { amount: numAmount, jobId: jobId || null },
        });
        return NextResponse.json({ success: true, journal });
      }

      // 16. FIXED ASSET - RUN DEPRECIATION
      case "run_depreciation": {
        // Default depreciation period = the current Pakistan calendar month.
        const pktNow = pktParts();
        const { year = pktNow.year, month = pktNow.month + 1, actorName = "Finance & Accounts" } = payload;
        if (!Number.isInteger(Number(year)) || Number(year) < 2000 || Number(year) > 2100 ||
            !Number.isInteger(Number(month)) || Number(month) < 1 || Number(month) > 12) {
          return NextResponse.json({ error: "Depreciation year must be 2000-2100 and month 1-12." }, { status: 400 });
        }
        const periodStr = `${Number(year)}-${String(Number(month)).padStart(2, "0")}`;
        const result = await FixedAssetService.runMonthlyDepreciation(
          periodStr,
          actorName
        );
        return NextResponse.json(result);
      }

      // 17. FISCAL PERIOD - LOCK PERIOD
      case "lock_fiscal_period": {
        const { periodId, actorName = "Finance & Accounts" } = payload;
        if (!periodId) {
          return NextResponse.json({ error: "Missing periodId" }, { status: 400 });
        }
        const period = await FiscalPeriodService.lockPeriod(periodId, actorName);
        return NextResponse.json({ success: true, period });
      }

      // 18. FISCAL PERIOD - YEAR END CLOSE
      case "year_end_close": {
        const { year, actorName = "Finance & Accounts" } = payload;
        if (!year || !Number.isInteger(Number(year)) || Number(year) < 2000 || Number(year) > 2100) {
          return NextResponse.json({ error: "Fiscal year must be a whole year from 2000 to 2100." }, { status: 400 });
        }
        const result = await FiscalPeriodService.runYearEndClose(Number(year), actorName);
        return NextResponse.json(result);
      }

      // 19. CREATE VENDOR
      case "create_vendor": {
        const vendor = await TaxService.createVendor(payload);
        return NextResponse.json({ success: true, vendor });
      }

      // 20. UPDATE ACCOUNT MAPPING
      case "update_account_mapping": {
        const { transactionType, accountId, categoryScope = null, companyId = "DEFAULT", actorName = "Finance & Accounts" } = payload;
        if (!transactionType || !accountId) {
          return NextResponse.json({ error: "transactionType and accountId are required" }, { status: 400 });
        }
        const updated = await AccountMappingService.setMapping(companyId, transactionType, accountId, categoryScope, actorName);
        return NextResponse.json({ success: true, mapping: updated });
      }

      // 20.05 SAME-AS QUICK FILL
      case "apply_same_as": {
        const {
          sourceTransactionType,
          targetTransactionTypes,
          companyId = "DEFAULT",
          actorName = "Accountant",
        } = payload;
        if (!sourceTransactionType || !Array.isArray(targetTransactionTypes) || targetTransactionTypes.length === 0) {
          return NextResponse.json(
            { error: "sourceTransactionType and targetTransactionTypes[] are required" },
            { status: 400 }
          );
        }
        const result = await AccountMappingService.applySameAs(
          companyId,
          sourceTransactionType,
          targetTransactionTypes,
          actorName
        );
        return NextResponse.json({ success: true, ...result });
      }

      // 20.1 AI AGENT: SCAN TRANSACTIONS FOR ACCOUNT MAPPING SUGGESTIONS
      case "scan_suggestions": {
        const { companyId = "DEFAULT" } = payload;
        const result = await AccountSuggestionAgent.scanTransactions(companyId);
        return NextResponse.json({ success: true, ...result });
      }

      // 20.2 AI AGENT: REVIEW SINGLE SUGGESTION (ACCEPT, SKIP, REJECT)
      case "review_suggestion": {
        const { auditId, decision, reviewAction, overrideAccountId, actorName = "Finance & Accounts", companyId = "DEFAULT" } = payload;
        const finalDecision = decision || reviewAction;
        if (!auditId) {
          return NextResponse.json({ error: "auditId is required" }, { status: 400 });
        }
        if (finalDecision === "accept") {
          const res = await AccountSuggestionAgent.acceptSuggestion(auditId, actorName, overrideAccountId, companyId);
          return NextResponse.json({ ...res });
        } else if (finalDecision === "skip") {
          const res = await AccountSuggestionAgent.skipSuggestion(auditId, actorName);
          return NextResponse.json({ success: true, audit: res });
        } else if (finalDecision === "reject") {
          const res = await AccountSuggestionAgent.rejectSuggestion(auditId, actorName);
          return NextResponse.json({ success: true, audit: res });
        } else {
          return NextResponse.json({ error: `Unknown review action '${finalDecision}'. Valid actions: accept, skip, reject.` }, { status: 400 });
        }
      }

      // 20.3 AI AGENT: BATCH ACCEPT ALL HIGH CONFIDENCE SUGGESTIONS (>= 85%)
      case "accept_high_confidence": {
        const { companyId = "DEFAULT", actorName = "Finance & Accounts", threshold = 0.85 } = payload;
        const res = await AccountSuggestionAgent.acceptAllHighConfidence(companyId, actorName, Number(threshold));
        return NextResponse.json({ success: true, ...res });
      }

      // 20.4 ONBOARDING: ATOMICALLY CREATE A CUSTOM LEAF ACCOUNT AND MAP IT
      case "create_and_map_account": {
        const {
          transactionType,
          code,
          name,
          type,
          description,
          parentId,
          currency = "PKR",
          companyId = "DEFAULT",
          categoryScope = null,
          actorName = "Setup Wizard",
        } = payload;
        if (!transactionType || !code?.trim() || !name?.trim() || !type) {
          return NextResponse.json(
            { error: "transactionType, code, name, and type are required" },
            { status: 400 }
          );
        }
        const validTypes = new Set<string>(ACCOUNT_TYPES);
        if (!validTypes.has(type)) {
          return NextResponse.json({ error: `Unsupported account type '${type}'.` }, { status: 400 });
        }

        const stamped = stampOrError(coaScope!, payload.branchId);
        if (stamped.error) return stamped.error;
        const targetBranchId = stamped.branchId;
        const targetWhere = await concreteBranchWhere(targetBranchId);
        const result = await prisma.$transaction(async (tx) => {
          const normalizedCode = String(code).trim();
          const existing = await tx.account.findFirst({ where: { code: normalizedCode, ...targetWhere } });
          if (existing) throw new Error(`Account with code '${normalizedCode}' already exists in this branch.`);

          if (parentId) {
            const parent = await tx.account.findFirst({ where: { id: parentId, ...targetWhere } });
            if (!parent || !parent.isActive || parent.level !== 3 || !typeFitsGroup(type, parent.type)) {
              throw new Error("Parent must be an active level-3 account in the same branch with the same classification.");
            }
          }

          const account = await tx.account.create({
            data: {
              code: normalizedCode,
              name: String(name).trim(),
              type,
              description: description?.trim() || null,
              parentId: parentId || null,
              level: 4,
              currency: currency || "PKR",
              companyId: companyId || "DEFAULT",
              isSystem: false,
              isActive: true,
              branchId: targetBranchId,
              isCoreLocked: isCoreAccountCode(normalizedCode, String(name).trim()),
            },
          });
          const mapping = await AccountMappingService.setMapping(
            companyId,
            transactionType,
            account.id,
            categoryScope,
            actorName,
            tx
          );
          return { account, mapping };
        });

        return NextResponse.json({ success: true, ...result });
      }

      // 21. CREATE ACCOUNT (WITH 4-LEVEL HIERARCHY SUPPORT)
      case "create_account": {
        const { code, name, type, description, parentId, level = 4, currency = "PKR", companyId = "DEFAULT" } = payload;
        const cleanCode = typeof code === "string" ? code.trim() : code;
        const cleanName = typeof name === "string" ? name.trim() : name;
        const cleanType = typeof type === "string" ? type.trim().toLowerCase() : type;
        // Branch: branch users are forced to their own branch; a super admin
        // may name one, otherwise the account lands in the selected/main branch.
        const stamped = stampOrError(coaScope!, payload.branchId);
        if (stamped.error) return stamped.error;
        const targetBranchId = stamped.branchId;
        const targetWhere = await concreteBranchWhere(targetBranchId);
        const parent = parentId
          ? await prisma.account.findFirst({ where: { id: String(parentId), ...targetWhere } })
          : null;
        if (parentId && !parent) {
          return NextResponse.json({ error: "Parent account not found in this branch." }, { status: 400 });
        }
        const shapeError = coaShapeError({
          code: cleanCode,
          name: cleanName,
          type: cleanType,
          level,
          parentId: parentId || null,
          parent,
        });
        // Whitespace-padded codes are rejected, not silently trimmed into a
        // different account (" 99908 " was created verbatim before).
        if (typeof code === "string" && code !== cleanCode) {
          return NextResponse.json({ error: "Account code cannot contain spaces." }, { status: 400 });
        }
        if (shapeError) return NextResponse.json({ error: shapeError }, { status: 400 });
        const existing = await prisma.account.findFirst({ where: { code: cleanCode, ...targetWhere } });
        if (existing) {
          return NextResponse.json({ error: `Account with code '${cleanCode}' already exists in this branch.` }, { status: 400 });
        }
        // Optional go-live opening balance for THIS branch (signed, in the
        // account's normal direction), posted against the branch's 31104.
        const openingRaw = payload.openingBalance;
        const openingAmount =
          openingRaw === undefined || openingRaw === null || openingRaw === "" ? 0 : Number(openingRaw);
        if (!Number.isFinite(openingAmount)) {
          return NextResponse.json({ error: "Opening balance must be a number." }, { status: 400 });
        }
        if (openingAmount !== 0 && Number(level) < 4) {
          return NextResponse.json({ error: "An opening balance can only be set on a level-4 posting account." }, { status: 400 });
        }
        const account = await prisma.$transaction(async (tx) => {
          const created = await tx.account.create({
            data: {
              code: cleanCode,
              name: cleanName,
              type: cleanType,
              description: typeof description === "string" ? description.trim() || null : null,
              parentId: parentId ? String(parentId) : null,
              level: Number(level),
              currency: currency || "PKR",
              companyId: companyId || "DEFAULT",
              isSystem: false,
              isActive: true,
              branchId: targetBranchId,
              isCoreLocked: isCoreAccountCode(cleanCode, cleanName),
            },
          });
          if (openingAmount !== 0) {
            const vDate = voucherDateFromPayload(payload);
            if ("error" in vDate) throw new Error(vDate.error);
            await postBranchOpeningBalances({
              branchId: targetBranchId,
              lines: [openingBalanceLineFor(created, openingAmount)],
              date: vDate.date,
              memo: `Opening balance – ${created.code} ${created.name}`,
              postedBy: payload.actorName,
              actorRole: payload.actorRole,
              tx,
            });
          }
          return created;
        });
        return NextResponse.json({ success: true, account });
      }

      // 22. UPDATE ACCOUNT (RENAME, REPARENT, DEACTIVATE WITH REASSIGNMENT GUARD)
      case "update_account": {
        const { id, name, description, isActive, parentId, level, type, forceDeactivate = false } = payload;
        if (!id) return NextResponse.json({ error: "Account ID is required" }, { status: 400 });

        // Confined to the caller's branch scope; another branch's account is
        // a plain 404 (no cross-branch existence leak).
        const existing = await prisma.account.findFirst({
          where: { id: String(id), ...branchWhere(coaScope!) },
          include: { mappings: true, children: { select: { id: true } } },
        });
        if (!existing) return NextResponse.json({ error: "Account not found" }, { status: 404 });

        // Core accounts (cash/bank, receivables, payables, inter-branch) are
        // identical in every branch: no rename, recode, reparent, level
        // change or deactivation. Description edits remain allowed.
        const core = isCoreLockedAccount(existing);
        if (core) {
          const attempted: [boolean, "rename" | "recode" | "reparent" | "deactivate" | "change level"][] = [
            [name !== undefined && String(name).trim() !== existing.name, "rename"],
            [
              payload.code !== undefined && String(payload.code).trim() !== existing.code,
              "recode",
            ],
            [parentId !== undefined && (parentId ? String(parentId) : null) !== existing.parentId, "reparent"],
            [level !== undefined && Number(level) !== existing.level, "change level"],
            [isActive === false && existing.isActive, "deactivate"],
          ];
          for (const [hit, op] of attempted) {
            if (hit) {
              return NextResponse.json(
                { error: coreLockError(existing, op), code: "CORE_ACCOUNT_LOCKED" },
                { status: 403 }
              );
            }
          }
        }
        // Recode (non-core only): same-branch duplicate check.
        let newCode: string | undefined;
        if (payload.code !== undefined && String(payload.code).trim() !== existing.code) {
          newCode = String(payload.code).trim();
          if (!newCode || /\s/.test(newCode) || newCode.length > 20) {
            return NextResponse.json({ error: "Account code cannot contain spaces (max 20 characters)." }, { status: 400 });
          }
          if (isCoreAccountCode(newCode, existing.name)) {
            return NextResponse.json(
              { error: `Code '${newCode}' is a core-account code (cash/bank, receivables, payables or inter-branch) and cannot be assigned by recoding.` },
              { status: 400 }
            );
          }
          const dupe = await prisma.account.findFirst({
            where: { code: newCode, ...(await concreteBranchWhere(existing.branchId)) },
            select: { id: true },
          });
          if (dupe) {
            return NextResponse.json({ error: `Account with code '${newCode}' already exists in this branch.` }, { status: 400 });
          }
        }

        if (name !== undefined && (typeof name !== "string" || !name.trim())) {
          return NextResponse.json({ error: "Account name cannot be blank." }, { status: 400 });
        }
        // Type is immutable once created (retyping corrupts statements);
        // bulk import had the same hole.
        if (type !== undefined && String(type).trim().toLowerCase() !== existing.type) {
          return NextResponse.json(
            { error: `Account type cannot be changed (${existing.code} is ${existing.type}). Create a new account of the right type instead.` },
            { status: 400 }
          );
        }
        const newLevel = level !== undefined ? Number(level) : existing.level;
        if (!Number.isInteger(newLevel) || newLevel < 1 || newLevel > 4) {
          return NextResponse.json({ error: "Account level must be a whole number from 1 to 4." }, { status: 400 });
        }
        if (newLevel !== existing.level) {
          if (existing.isSystem) {
            return NextResponse.json({ error: "System-defined control accounts cannot change level." }, { status: 400 });
          }
          const [lineCount] = await Promise.all([
            prisma.journalLine.count({ where: { accountId: existing.id } }),
          ]);
          if (lineCount > 0 || existing.children.length > 0 || existing.mappings.length > 0) {
            return NextResponse.json(
              { error: `Account ${existing.code} has ${lineCount} journal line(s), ${existing.children.length} sub-account(s) and ${existing.mappings.length} mapping(s); its level cannot change. Create a new account at the right level instead.` },
              { status: 400 }
            );
          }
        }
        const newParentId = parentId !== undefined ? (parentId ? String(parentId) : null) : existing.parentId;
        if (existing.isSystem && (newParentId !== existing.parentId || isActive === false)) {
          return NextResponse.json(
            { error: "System-defined control accounts cannot be reparented or deactivated." },
            { status: 400 }
          );
        }
        if (newParentId !== existing.parentId || newLevel !== existing.level) {
          if (newParentId === existing.id) {
            return NextResponse.json({ error: "An account cannot be its own parent." }, { status: 400 });
          }
          const parent = newParentId
            ? await prisma.account.findFirst({
                where: { id: newParentId, ...(await concreteBranchWhere(existing.branchId)) },
              })
            : null;
          if (newParentId && !parent) {
            return NextResponse.json({ error: "Parent account not found in this branch." }, { status: 400 });
          }
          // No cycles: the new parent must not be a descendant.
          let cursor: string | null = parent?.parentId || null;
          const seen = new Set<string>();
          while (cursor && !seen.has(cursor)) {
            if (cursor === existing.id) {
              return NextResponse.json({ error: "That parent is a sub-account of this account; reparenting would create a cycle." }, { status: 400 });
            }
            seen.add(cursor);
            const next: { parentId: string | null } | null = await prisma.account.findUnique({
              where: { id: cursor },
              select: { parentId: true },
            });
            cursor = next?.parentId || null;
          }
          const shapeError = coaShapeError({
            code: existing.code,
            name: name !== undefined ? name : existing.name,
            type: existing.type,
            level: newLevel,
            parentId: newParentId,
            parent,
          });
          if (shapeError) return NextResponse.json({ error: shapeError }, { status: 400 });
        }

        // Deactivation Guard: check if account is currently used in active account mappings
        if (isActive === false && existing.mappings.length > 0 && !forceDeactivate) {
          const mappedTypes = existing.mappings.map((m) => m.transactionType);
          return NextResponse.json(
            {
              success: false,
              blockedByMappings: true,
              mappedTransactionTypes: mappedTypes,
              error: `Cannot deactivate account "${existing.code} — ${existing.name}" because it is currently assigned to ${mappedTypes.length} active transaction type(s). Please reassign these mappings first or force-confirm deactivation.`,
            },
            { status: 409 }
          );
        }

        const account = await prisma.account.update({
          where: { id: existing.id },
          data: {
            ...(newCode !== undefined ? { code: newCode } : {}),
            ...(name !== undefined ? { name: String(name).trim() } : {}),
            ...(description !== undefined
              ? { description: typeof description === "string" ? description.trim() || null : null }
              : {}),
            ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {}),
            ...(parentId !== undefined ? { parentId: newParentId } : {}),
            ...(level !== undefined ? { level: newLevel } : {}),
          },
        });
        return NextResponse.json({ success: true, account });
      }

      // 22.1 CHECK ACCOUNT USAGE (MAPPINGS & JOURNAL LINES)
      case "check_account_usage": {
        const { id } = payload;
        if (!id) return NextResponse.json({ error: "Account ID is required" }, { status: 400 });

        const acc = await prisma.account.findFirst({
          where: { id: String(id), ...branchWhere(coaScope!) },
          include: { mappings: true },
        });

        if (!acc) return NextResponse.json({ error: "Account not found" }, { status: 404 });

        const mappedTypes = acc.mappings.map((m) => m.transactionType);
        // Real count, not capped at 10 (QA low list).
        const journalLinesCount = await prisma.journalLine.count({ where: { accountId: acc.id } });
        const accCoreLocked = isCoreLockedAccount(acc);
        const canDelete = !acc.isSystem && !accCoreLocked && journalLinesCount === 0 && mappedTypes.length === 0;

        return NextResponse.json({
          success: true,
          account: {
            id: acc.id,
            code: acc.code,
            name: acc.name,
            isSystem: acc.isSystem,
            isActive: acc.isActive,
            branchId: acc.branchId,
            isCoreLocked: accCoreLocked,
          },
          mappedTransactionTypes: mappedTypes,
          journalLinesCount,
          canDelete,
          deleteBlockReason: accCoreLocked
            ? "Core accounts (cash/bank, receivables, payables, inter-branch) are identical in every branch and cannot be deleted."
            : acc.isSystem
            ? "System-protected accounts cannot be deleted."
            : journalLinesCount > 0
            ? `Account has ${journalLinesCount} posted journal entry lines and must be retained for GAAP audit compliance.`
            : mappedTypes.length > 0
            ? `Account is mapped to ${mappedTypes.length} transaction type(s).`
            : null,
        });
      }

      // 22.2 DELETE ACCOUNT (STRICT AUDIT & SAFETY GATES)
      case "delete_account": {
        const { id } = payload;
        if (!id) return NextResponse.json({ error: "Account ID is required" }, { status: 400 });

        const existing = await prisma.account.findFirst({
          where: { id: String(id), ...branchWhere(coaScope!) },
          include: {
            mappings: true,
            journalLines: { select: { id: true }, take: 1 },
            children: { select: { id: true }, take: 1 },
          },
        });

        if (!existing) return NextResponse.json({ error: "Account not found" }, { status: 404 });

        if (isCoreLockedAccount(existing)) {
          return NextResponse.json(
            { error: coreLockError(existing, "delete"), code: "CORE_ACCOUNT_LOCKED" },
            { status: 403 }
          );
        }

        if (existing.children.length > 0) {
          return NextResponse.json(
            { error: `Account "${existing.code} — ${existing.name}" has sub-accounts and cannot be deleted. Move or delete them first.` },
            { status: 400 }
          );
        }

        if (existing.isSystem) {
          return NextResponse.json(
            { error: `System account "${existing.code} — ${existing.name}" is permanently locked and cannot be deleted.` },
            { status: 403 }
          );
        }

        if (existing.journalLines.length > 0) {
          return NextResponse.json(
            { error: `Account "${existing.code} — ${existing.name}" has recorded general ledger activity and cannot be deleted. Deactivate it instead.` },
            { status: 400 }
          );
        }

        if (existing.mappings.length > 0) {
          const types = existing.mappings.map((m) => m.transactionType).join(", ");
          return NextResponse.json(
            { error: `Account is actively mapped to transaction type(s): ${types}. Reassign these mappings before deletion.` },
            { status: 400 }
          );
        }

        // Safe to delete
        await prisma.account.delete({ where: { id: existing.id } });

        await AuditService.logActivity({
          actorName: payload.actorName || "Admin User",
          actorRole: payload.actorRole || "admin",
          category: "DATA_MUTATION",
          action: `Permanently deleted unused Level 4 account ${existing.code} (${existing.name})`,
          target: `Account:${existing.id}`,
          metadata: { code: existing.code, name: existing.name },
        });

        return NextResponse.json({ success: true, deletedCode: existing.code });
      }

      // 23. BULK IMPORT ACCOUNTS (CSV BATCH IMPORT)
      // Guarded + atomic (QA accounts-gl D3): existing accounts keep their
      // type/level/parent/active flag — only name/description may update,
      // and system/control accounts are never touched. Any invalid row
      // rejects the WHOLE batch (no partial chart corruption).
      case "bulk_import_accounts": {
        const { accounts: importAccounts, companyId = "DEFAULT" } = payload;
        if (!Array.isArray(importAccounts) || importAccounts.length === 0) {
          return NextResponse.json({ error: "A valid array of accounts is required" }, { status: 400 });
        }
        if (importAccounts.length > 1000) {
          return NextResponse.json({ error: "Bulk import is limited to 1000 accounts per batch." }, { status: 400 });
        }

        const errors: string[] = [];
        const seenCodes = new Set<string>();
        type ImportRow = {
          code: string; name: string; type: string; level: number;
          parentCode: string | null; parentId: string | null;
          description: string | null; isActive: boolean; currency: string;
        };
        const rows: ImportRow[] = [];
        for (let i = 0; i < importAccounts.length; i++) {
          const item = importAccounts[i] || {};
          const code = item.code != null ? String(item.code).trim() : "";
          if (!code || /\s/.test(code)) {
            errors.push(`Row ${i + 1}: code is required and cannot contain spaces`);
            continue;
          }
          if (seenCodes.has(code)) errors.push(`Row ${i + 1}: duplicate code "${code}" in import file`);
          seenCodes.add(code);
          const name = item.name != null ? String(item.name).trim() : "";
          if (!name) errors.push(`Row ${i + 1} (${code}): name is required`);
          const type = item.type ? String(item.type).trim().toLowerCase() : "";
          if (!(ACCOUNT_TYPES as readonly string[]).includes(type)) {
            errors.push(`Row ${i + 1} (${code}): type must be one of ${ACCOUNT_TYPES.join(", ")}`);
          }
          const level = item.level != null && item.level !== "" ? Number(item.level) : 4;
          if (!Number.isInteger(level) || level < 1 || level > 4) {
            errors.push(`Row ${i + 1} (${code}): level must be a whole number from 1 to 4`);
          }
          rows.push({
            code,
            name,
            type,
            level,
            parentCode: item.parentCode ? String(item.parentCode).trim() : null,
            parentId: item.parentId ? String(item.parentId) : null,
            description: item.description ? String(item.description).trim() : null,
            isActive:
              item.isActive === undefined || item.isActive === null
                ? true
                : String(item.isActive).toLowerCase() !== "false" && item.isActive !== false && item.isActive !== 0 && item.isActive !== "0",
            currency: item.currency ? String(item.currency) : "PKR",
          });
        }
        if (errors.length) {
          return NextResponse.json({ error: "COA import validation failed", details: errors.slice(0, 25) }, { status: 400 });
        }

        // Import lands in one branch only (caller's branch, or the branch a
        // super admin named); codes/parents resolve inside that branch.
        const stampedImport = stampOrError(coaScope!, payload.branchId);
        if (stampedImport.error) return stampedImport.error;
        const importBranchId = stampedImport.branchId;
        const importWhere = await concreteBranchWhere(importBranchId);
        const result = await prisma.$transaction(async (tx) => {
          const allExisting = await tx.account.findMany({
            where: importWhere,
            include: { mappings: { select: { id: true } } },
          });
          const byCode = new Map(allExisting.map((a) => [a.code, a]));
          const byId = new Map(allExisting.map((a) => [a.id, a]));
          const batchByCode = new Map(rows.map((r) => [r.code, r]));
          const txErrors: string[] = [];

          const resolveParent = (row: ImportRow) => {
            if (row.parentId) return byId.get(row.parentId) || null;
            if (row.parentCode) return byCode.get(row.parentCode) || null;
            return null;
          };

          // Validate everything before writing anything.
          for (const row of rows) {
            const existing = byCode.get(row.code);
            const parent = resolveParent(row);
            const parentInBatch = row.parentCode ? batchByCode.get(row.parentCode) : undefined;
            if (existing) {
              const protectedAccount =
                existing.isSystem || existing.mappings.length > 0 || isCoreLockedAccount(existing);
              if (row.type !== existing.type) {
                txErrors.push(`Account ${row.code}: type cannot change from ${existing.type} to ${row.type} via import`);
              }
              if (row.level !== existing.level) {
                txErrors.push(`Account ${row.code}: level cannot change from ${existing.level} to ${row.level} via import`);
              }
              const wantedParentId = parent?.id || (parentInBatch ? "batch" : row.parentCode || row.parentId ? "missing" : null);
              if (wantedParentId === "missing") {
                txErrors.push(`Account ${row.code}: parent "${row.parentCode || row.parentId}" not found`);
              } else if (wantedParentId && wantedParentId !== "batch" && wantedParentId !== existing.parentId) {
                txErrors.push(`Account ${row.code}: reparenting via import is not allowed; use Edit Account`);
              } else if (wantedParentId === "batch" && existing.parentId) {
                txErrors.push(`Account ${row.code}: reparenting via import is not allowed; use Edit Account`);
              }
              if (protectedAccount && row.isActive !== existing.isActive) {
                txErrors.push(`Account ${row.code}: system/mapped accounts cannot be ${row.isActive ? "activated" : "deactivated"} via import`);
              }
              if (protectedAccount && row.name !== existing.name) {
                txErrors.push(`Account ${row.code}: system/mapped account name cannot change via import`);
              }
            } else {
              if (row.level > 1 && !parent && !parentInBatch) {
                txErrors.push(`Account ${row.code}: parent "${row.parentCode || row.parentId || ""}" not found (level-${row.level} accounts need a level-${row.level - 1} parent)`);
              } else if (parent) {
                const shapeError = coaShapeError({
                  code: row.code, name: row.name, type: row.type, level: row.level,
                  parentId: parent.id, parent,
                });
                if (shapeError) txErrors.push(`Account ${row.code}: ${shapeError}`);
              } else if (parentInBatch) {
                if (parentInBatch.level !== row.level - 1 || !typeFitsGroup(row.type, parentInBatch.type)) {
                  txErrors.push(`Account ${row.code}: batch parent ${parentInBatch.code} must be an active level-${row.level - 1} account of the same class`);
                }
              } else if (row.level === 1 && (row.parentCode || row.parentId)) {
                txErrors.push(`Account ${row.code}: a level-1 account cannot have a parent`);
              }
            }
          }
          if (txErrors.length) {
            throw new Error(`COA import validation failed: ${txErrors.slice(0, 10).join("; ")}`);
          }

          let createdCount = 0;
          let updatedCount = 0;
          let deactivatedCount = 0;
          // Create parents before children (level order), then updates.
          const createdIdByCode = new Map<string, string>();
          for (const row of [...rows].sort((a, b) => a.level - b.level)) {
            if (byCode.has(row.code)) continue;
            const parentId =
              resolveParent(row)?.id ||
              (row.parentCode ? createdIdByCode.get(row.parentCode) || null : null);
            const created = await tx.account.create({
              data: {
                code: row.code,
                name: row.name,
                type: row.type,
                description: row.description,
                level: row.level,
                parentId,
                companyId,
                currency: row.currency,
                isSystem: false,
                isActive: row.isActive,
                branchId: importBranchId,
                isCoreLocked: isCoreAccountCode(row.code, row.name),
              },
            });
            createdIdByCode.set(row.code, created.id);
            createdCount++;
          }
          for (const row of rows) {
            const existing = byCode.get(row.code);
            if (!existing) continue;
            await tx.account.update({
              where: { id: existing.id },
              data: {
                name: row.name,
                description: row.description || existing.description,
                // Non-protected accounts may toggle active; type/level/parent
                // were validated unchanged above.
                isActive: row.isActive,
              },
            });
            updatedCount++;
            if (!row.isActive && existing.isActive) deactivatedCount++;
          }
          return { createdCount, updatedCount, deactivatedCount };
        });

        return NextResponse.json({ success: true, ...result });
      }

      // 24. POST OPENING BALANCES FOR ONE BRANCH (go-live, slice 05)
      // Lines resolve by code inside the branch; an unbalanced set plugs to
      // the branch's 31104 Opening Balance Equity. Idempotent per payload.
      case "post_opening_balance": {
        const stamped = stampOrError(coaScope!, payload.branchId);
        if (stamped.error) return stamped.error;
        const targetBranchId = stamped.branchId;
        if (!Array.isArray(payload.lines) || payload.lines.length === 0) {
          return NextResponse.json({ error: "Opening balances need at least one line." }, { status: 400 });
        }
        const vDate = voucherDateFromPayload(payload);
        if ("error" in vDate) return NextResponse.json({ error: vDate.error }, { status: 400 });
        const entry = await postBranchOpeningBalances({
          branchId: targetBranchId,
          lines: payload.lines,
          date: vDate.date,
          memo: typeof payload.memo === "string" && payload.memo.trim() ? payload.memo.trim() : undefined,
          postedBy: payload.actorName,
          actorRole: payload.actorRole,
          balanceToEquity: payload.balanceToEquity !== false,
          idempotencyKey:
            typeof payload.idempotencyKey === "string" && payload.idempotencyKey.trim()
              ? `opening_balance:${payload.idempotencyKey.trim()}`.slice(0, 190)
              : undefined,
          allowRepeat: payload.allowRepeat === true,
        });
        await AuditService.logActivity({
          actorName: payload.actorName || "Admin User",
          actorRole: payload.actorRole || "admin",
          category: "DATA_MUTATION",
          action: `Posted opening balances for branch ${targetBranchId || "MAIN"}`,
          target: `JournalEntry:${entry.id}`,
          metadata: { branchId: targetBranchId, lines: payload.lines.length },
        });
        return NextResponse.json({ success: true, entry, branchId: targetBranchId });
      }

      // 25. COPY COA TO A BRANCH (super admin; idempotent, slice 05)
      case "copy_coa_to_branch": {
        if (!coaScope!.isSuperAdmin) {
          return NextResponse.json(
            { error: "Only a super admin can copy the chart of accounts to a branch.", code: "PERMISSION_DENIED" },
            { status: 403 }
          );
        }
        const targetBranchId = typeof payload.targetBranchId === "string" ? payload.targetBranchId.trim() : "";
        if (!targetBranchId) {
          return NextResponse.json({ error: "targetBranchId is required." }, { status: 400 });
        }
        assertCanAccessBranch(coaScope!, targetBranchId);
        const sourceBranchId =
          typeof payload.sourceBranchId === "string" && payload.sourceBranchId.trim()
            ? payload.sourceBranchId.trim()
            : null;
        const result = await copyCoaToBranch(sourceBranchId, targetBranchId);
        await AuditService.logActivity({
          actorName: payload.actorName || "Admin User",
          actorRole: payload.actorRole || "admin",
          category: "DATA_MUTATION",
          action: `Copied chart of accounts to branch ${targetBranchId} (${result.created} created, ${result.skipped} already present)`,
          target: `Branch:${targetBranchId}`,
          metadata: { sourceBranchId, created: result.created, skipped: result.skipped },
        });
        return NextResponse.json({ success: true, ...result });
      }

      default:
        return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
    }
  } catch (err: any) {
    return accountsErrorResponse(err, "POST /api/accounts");
  }
}
