"use client";

import React, { useEffect, useState, useCallback, useRef } from "react";
import Link from "next/link";
import PageHeader from "@/components/layout/PageHeader";
import StatusBadge from "@/components/ui/StatusBadge";
import StatementOfAccountsTab from "@/components/accounts/StatementOfAccountsTab";
import FinancialStatementsTab from "@/components/accounts/FinancialStatementsTab";
import BankReconciliationTab from "@/components/accounts/BankReconciliationTab";
import FixedAssetsTab from "@/components/accounts/FixedAssetsTab";
import SubLedgerReconciliationTab from "@/components/accounts/SubLedgerReconciliationTab";
import FocPaymentsTab from "@/components/accounts/FocPaymentsTab";
import ReturnsTab from "@/components/accounts/ReturnsTab";
import AccountSelect from "@/components/accounts/AccountSelect";
import CompanyLetterhead from "@/components/company/CompanyLetterhead";
import ReverseJournalEntryModal from "@/components/accounts/ReverseJournalEntryModal";
import CoaManagerModal from "@/components/accounts/CoaManagerModal";
import SideDrawer from "@/components/ui/SideDrawer";
import ReportMisplacedItemDrawer from "@/components/drawers/ReportMisplacedItemDrawer";
import { FieldErrorText, INVALID_FIELD_CLS } from "@/components/ui/form";
import { useRole } from "@/contexts/RoleContext";
import { usePosEnabled } from "@/lib/pos/usePosEnabled";
import { cn, formatCurrency, formatDate, formatDateTime, numberToWords } from "@/lib/utils";
import { printDocument } from "@/lib/printUtils";
import { realtimeSync } from "@/lib/realtimeSync";
import { pktDateString, pktParts, pktStartOfDay, pktTodayStart } from "@/lib/pktTime";
import { notify } from "@/lib/notify";
import {
  CreditCard,
  User,
  BookOpen,
  DollarSign,
  Receipt,
  CheckCircle2,
  AlertCircle,
  Plus,
  ArrowRight,
  TrendingDown,
  TrendingUp,
  Scale,
  Calendar,
  X,
  ChevronRight,
  ChevronDown,
  ShieldCheck,
  Lock,
  AlertTriangle,
  Check,
  Percent,
  Search,
  FileText,
  ShoppingBag,
  ExternalLink,
  Users,
  Wallet,
  Building,
  RefreshCw,
  FolderTree,
  ArrowUpRight,
  ArrowDownLeft,
  ArrowLeftRight,
  Layers,
  Table as TableIcon,
  Sparkles,
  RotateCcw,
  Sliders,
  Upload,
  Download,
  Edit2,
  Printer,
} from "lucide-react";
import DateField from "@/components/ui/DateField";

// Expected customer collection for a hisaab-pending job, computed exactly as
// handleOpenSettlement does: Σ (quantityActual ?? quantityPlanned) × unitRate,
// less the job discount; zero when the technician does not collect the cash
// himself (FOC job, or payment collected at the office).
function expectedJobCollection(job: any): number {
  const gross = (job.items || []).reduce(
    (s: number, item: any) => s + (item.quantityActual ?? item.quantityPlanned) * item.unitRate,
    0
  );
  if (job.isFoc || job.paymentCollectionMode === "office") return 0;
  return Math.max(0, gross - (job.discountAmount || 0));
}

// Perf round 2: the chart view is this page's heaviest payload and it used
// to be fetched by the mount effect AND the chart tab loads at the
// same time. All callers now share one in-flight request; once it settles,
// the next caller refetches fresh, so there is no staleness window.
let chartRequestInFlight: Promise<any> | null = null;
function fetchChartShared(): Promise<any> {
  if (!chartRequestInFlight) {
    chartRequestInFlight = fetch("/api/accounts?view=chart")
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Failed to load the chart of accounts");
        return data;
      })
      .finally(() => {
        chartRequestInFlight = null;
      });
  }
  return chartRequestInFlight;
}

const REF_TYPE_LABELS: Record<string, string> = {
  manual_journal: "Journal Voucher",
  temporary_voucher: "Legacy Voucher",
  cashbook_receipt: "Cash Receipt",
  cashbook_payment: "Cash Payment",
  cashbook_transfer: "Contra / Transfer",
  customer_payment: "Customer Receipt",
  customer_advance: "Customer Advance",
  expense_voucher: "Expense Voucher",
  tech_advance: "Technician Advance",
  vendor_payment: "Supplier Payment",
  vendor_payment_wht: "Supplier Payment (WHT)",
  reversal: "Reversal Voucher",
  commission_payment: "Commission Payment",
};
const refTypeLabel = (t: string) => REF_TYPE_LABELS[t] || String(t || "").replaceAll("_", " ");

// Ledger dates: vouchers dated at PKT midnight are date-only entries —
// showing "12:00 AM" reads like a real timestamp, so drop the time part.
function formatLedgerDate(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  const pktMs = d.getTime() + 5 * 60 * 60 * 1000; // Asia/Karachi = UTC+05:00
  return pktMs % (24 * 60 * 60 * 1000) === 0 ? formatDate(d) : formatDateTime(d);
}

// Badge for non-posted ledger lines (reversed originals / reversal vouchers).
function ledgerStatusBadge(
  status: string | null | undefined
): { label: string; cls: string } | null {
  if (!status || status === "posted") return null;
  if (status === "reversed")
    return { label: "Reversed", cls: "text-rose-700 bg-rose-50 border-rose-200" };
  if (status === "reversal")
    return { label: "Reversal", cls: "text-purple-700 bg-purple-50 border-purple-200" };
  return {
    label: status.replaceAll("_", " "),
    cls: "text-amber-800 bg-amber-50 border-amber-200",
  };
}

export default function AccountsPage() {
  const { currentPersona, activeUser, hasPermission, activeRole } = useRole();
  const currentActor = `${activeUser?.name || currentPersona?.name || "Accountant"}`;

  // Mutation gating (mirrors the API's per-action permission map): controls the role
  // cannot use are not rendered at all.
  const canPostEntries = hasPermission("accounts.post_entries");
  const canManageChart = hasPermission("accounts.chart_of_accounts");
  const canFinancialReports = hasPermission("accounts.financial_reports");
  const canGeneralLedger = hasPermission("accounts.general_ledger");
  const posEnabled = usePosEnabled();
  const canPosRegister = posEnabled && hasPermission("accounts.pos");
  // Tabs whose API views require accounts.financial_reports (party ledgers,
  // statements, bank rec, sub-ledger): rendering them for a cashier only
  // produced a silent empty screen (403 swallowed).
  // Deep-audit 2026-12-16 accounts D2: journal/cashbook are financial
  // reports too (full GL), and chart needs chart or financial access.
  const FINANCIAL_REPORT_TABS = ["ledgers", "reports", "bankrec", "subledgers", "cashbook", "journal", "statements"];
  // Owner rule: POS Register, Bank Reconciliation and Fixed Assets
  // are hidden entirely for the accountant role. No permission key separates
  // accountant from admin/manager for these tabs (accountant holds accounts.pos,
  // settings.accounting and every other accounts.* key), so this is an explicit
  // role gate — mirrored in the Sidebar sub-item list, and enforced here so a
  // stale ?tab= URL cannot render the sections either.
  const ACCOUNTANT_HIDDEN_TABS: string[] = ["pos", "bankrec", "fixedassets"];
  const [activeTab, setActiveTab] = useState<
    | "ledgers"
    | "expenses"
    | "pos"
    | "cashbook"
    | "chart"
    | "journal"
    | "reports"
    | "bankrec"
    | "fixedassets"
    | "subledgers"
    | "foc"
    | "returns"
    | "statements"
  >("ledgers");
  const activeTabHiddenForAccountant =
    activeRole === "accountant" && ACCOUNTANT_HIDDEN_TABS.includes(activeTab);
  const activeTabNoAccess =
    (FINANCIAL_REPORT_TABS.includes(activeTab) && !canFinancialReports) ||
    (activeTab === "chart" && !canManageChart && !canFinancialReports) ||
    (activeTab === "pos" && !canPosRegister) ||
    (activeTab === "returns" && !canPostEntries) ||
    ((activeTab === "expenses" || activeTab === "fixedassets" || activeTab === "foc") &&
      !canGeneralLedger);

  // Sync tab with URL query parameter (?tab=...)
  useEffect(() => {
    const syncTabFromUrl = () => {
      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        const tab = params.get("tab");
        if (
          tab &&
          [
            "ledgers",
            "expenses",
            "pos",
            "cashbook",
            "chart",
            "journal",
            "reports",
            "bankrec",
            "fixedassets",
            "subledgers",
            "foc",
            "returns",
            "statements",
          ].includes(tab)
        ) {
          setActiveTab(tab as any);
        }
      }
    };
    syncTabFromUrl();
    window.addEventListener("popstate", syncTabFromUrl);
    return () => window.removeEventListener("popstate", syncTabFromUrl);
  }, []);

  // Sub-tabs for Party Ledgers
  const [partySubTab, setPartySubTab] = useState<"customers" | "care_of" | "vendors">("customers");

  // Data states
  const [partiesData, setPartiesData] = useState<{
    customers: any[];
    careOf: any[];
    technicians: any[];
    vendors: any[];
  }>({ customers: [], careOf: [], technicians: [], vendors: [] });
  const [partySearch, setPartySearch] = useState("");

  // Care-Of / FOC Corporate Ledger state
  const [selectedCareOf, setSelectedCareOf] = useState<any>(null);
  const [careOfStatement, setCareOfStatement] = useState<any[]>([]);
  const [careOfStatementLoading, setCareOfStatementLoading] = useState(false);

  // Job Payment Modal state (for any Job or FOC Job)
  const [showJobPaymentModal, setShowJobPaymentModal] = useState(false);
  const [selectedJobForPayment, setSelectedJobForPayment] = useState<any>(null);
  const [jobPaymentAmount, setJobPaymentAmount] = useState("");
  const [jobPaymentMethod, setJobPaymentMethod] = useState("bank_transfer");
  const [jobPaymentAccount, setJobPaymentAccount] = useState("11103");
  const [jobPaymentNotes, setJobPaymentNotes] = useState("");
  const [isSubmittingJobPayment, setIsSubmittingJobPayment] = useState(false);

  // Customer Statement Drawer state
  const [selectedCustomer, setSelectedCustomer] = useState<any>(null);
  const [customerStatement, setCustomerStatement] = useState<any[]>([]);
  const [statementLoading, setStatementLoading] = useState(false);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [paymentAmount, setPaymentAmount] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("cash");
  // Receipt mode (Accounts Linking #4): Cash -> 11101, Bank -> 11103, Wallet -> 11104. "" = from payment method.
  const [paymentReceiptMode, setPaymentReceiptMode] = useState("");
  const [paymentNotes, setPaymentNotes] = useState("");


  // Vendor Payment state
  const [selectedVendor, setSelectedVendor] = useState<any>(null);
  const [showVendorPayModal, setShowVendorPayModal] = useState(false);
  const [vendorPayAmount, setVendorPayAmount] = useState("");
  const [vendorPayMemo, setVendorPayMemo] = useState("");
  // Disbursing account for supplier payments: Cash -> 11101, Bank -> 11103 (default Cash, as before).
  const [vendorPaymentAccountCode, setVendorPaymentAccountCode] = useState("11101");

  // Expenses & Outflows state
  const [expenses, setExpenses] = useState<any[]>([]);
  const [showAddExpenseModal, setShowAddExpenseModal] = useState(false);
  const [newExpensePayee, setNewExpensePayee] = useState("");
  const [newExpenseAccount, setNewExpenseAccount] = useState("");
  const [newExpenseDisbursing, setNewExpenseDisbursing] = useState("11101");
  const [newExpenseAmount, setNewExpenseAmount] = useState("");
  const [newExpenseMemo, setNewExpenseMemo] = useState("");
  const [newExpenseRef, setNewExpenseRef] = useState("");
  const [expenseSubmitAttempted, setExpenseSubmitAttempted] = useState(false);
  const [expenseTouched, setExpenseTouched] = useState<Record<string, boolean>>({});
  const touchExpenseField = (key: string) =>
    setExpenseTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  // Inline errors for the expense voucher — payee was already required via
  // the form's native validation; the amount check used to fail silently.
  const expensePayeeError = !newExpensePayee.trim()
    ? "Payee / beneficiary is required."
    : null;
  const expenseAmountError = !newExpenseAmount
    ? "Amount is required."
    : Number(newExpenseAmount) <= 0
      ? "Amount must be greater than zero."
      : null;
  const showExpenseError = (key: string, error: string | null) =>
    Boolean(error) && (Boolean(expenseTouched[key]) || expenseSubmitAttempted);

  // POS Sales state
  const [posSales, setPosSales] = useState<any[]>([]);
  const [posStats, setPosStats] = useState<any>({ totalCount: 0, totalRevenue: 0, cashSales: 0, cardSales: 0 });

  // Chart of Accounts Drilldown Drawer state & Level 4 Hierarchy
  const [accounts, setAccounts] = useState<any[]>([]);
  const [coaTree, setCoaTree] = useState<any[]>([]);
  const [coaFlat, setCoaFlat] = useState<any[]>([]);  // COA Hierarchy Manager Modal
  const [showCoaModal, setShowCoaModal] = useState(false);
  const [coaModalMode, setCoaModalMode] = useState<"create" | "edit" | "import">("create");
  const [selectedAccountToEdit, setSelectedAccountToEdit] = useState<any>(null);

  const handleExportCoaCsv = () => {
    if (coaFlat.length === 0) return;
    const headers = "code,name,type,parentCode,level,balance,entriesCount";
    const rows = coaFlat.map(
      (a) =>
        `"${a.code}","${a.name}","${a.type}","${a.parentCode || ""}","${a.level}","${a.balance}","${a.entriesCount || 0}"`
    );
    const csvContent = [headers, ...rows].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.setAttribute("download", `chart_of_accounts_${pktDateString()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };
  const [coaViewMode, setCoaViewMode] = useState<"tree" | "table">("tree");
  const [coaSearch, setCoaSearch] = useState("");
  const [coaLevelFilter, setCoaLevelFilter] = useState<"ALL" | "1" | "2" | "3" | "4">("ALL");
  const [coaTypeFilter, setCoaTypeFilter] = useState<string>("ALL");
  const [expandedTreeNodes, setExpandedTreeNodes] = useState<Set<string>>(
    new Set(["10", "11", "20", "21", "30", "40", "50", "60"])
  );
  const [selectedAccountDrilldown, setSelectedAccountDrilldown] = useState<any>(null);
  const [accountLedgerLines, setAccountLedgerLines] = useState<any[]>([]);
  const [drilldownLoading, setDrilldownLoading] = useState(false);
  const [ledgerFrom, setLedgerFrom] = useState("");
  const [ledgerTo, setLedgerTo] = useState("");
  const [ledgerSummary, setLedgerSummary] = useState<any>(null);
  const [showLedgerPrint, setShowLedgerPrint] = useState(false);
  // Period summary from view=account_drilldown (opening/total/closing);
  // totals fall back to the loaded lines if an older API omits them.
  const ledgerOpeningBalance: number | null = ledgerSummary?.openingBalance ?? null;
  const ledgerTotalDebit: number =
    ledgerSummary?.totalDebit ??
    accountLedgerLines.reduce((sum, l) => sum + (Number(l.debit) || 0), 0);
  const ledgerTotalCredit: number =
    ledgerSummary?.totalCredit ??
    accountLedgerLines.reduce((sum, l) => sum + (Number(l.credit) || 0), 0);
  const ledgerClosingBalance: number | null =
    ledgerSummary?.closingBalance ?? selectedAccountDrilldown?.balance ?? null;
  const ledgerPeriod: { from: string | null; to: string | null } =
    ledgerSummary?.period ?? { from: null, to: null };
  const ledgerPeriodLabel =
    ledgerPeriod.from || ledgerPeriod.to
      ? `${ledgerPeriod.from ? formatDate(ledgerPeriod.from) : "Inception"} to ${
          ledgerPeriod.to ? formatDate(ledgerPeriod.to) : "Current date"
        }`
      : "All dates";

  // Cashbook State
  const [cashbookEntries, setCashbookEntries] = useState<any[]>([]);
  const [cashbookSummary, setCashbookSummary] = useState<any>({
    totalReceipts: 0,
    totalPayments: 0,
    netClosingBalance: 0,
    totalTransactions: 0,
  });
  const [cashAccounts, setCashAccounts] = useState<any[]>([]);
  const [cashbookFilterAccount, setCashbookFilterAccount] = useState("ALL");
  const [cashbookPeriod, setCashbookPeriod] = useState<"all" | "today" | "7d" | "month">("all");
  const [cashbookSearch, setCashbookSearch] = useState("");
  const [cashbookLoading, setCashbookLoading] = useState(false);
  // Pass5 fix-C: paginate the cashbook DOM (529 rows rendered at once).
  // Summary/running balances stay server-computed over the full set;
  // only the rendered page is sliced.
  const CASHBOOK_PAGE_SIZE = 50;
  const [cashbookPage, setCashbookPage] = useState(0);
  const cashbookFiltered = cashbookEntries.filter((entry) => {
    if (!cashbookSearch.trim()) return true;
    const query = cashbookSearch.toLowerCase().trim();
    return (
      entry.voucherRef?.toLowerCase().includes(query) ||
      entry.memo?.toLowerCase().includes(query) ||
      entry.contraAccount?.toLowerCase().includes(query) ||
      entry.cashAccount?.name?.toLowerCase().includes(query)
    );
  });
  const cashbookPageCount = Math.max(1, Math.ceil(cashbookFiltered.length / CASHBOOK_PAGE_SIZE));
  const cashbookSafePage = Math.min(cashbookPage, cashbookPageCount - 1);
  const cashbookPageRows = cashbookFiltered.slice(
    cashbookSafePage * CASHBOOK_PAGE_SIZE,
    cashbookSafePage * CASHBOOK_PAGE_SIZE + CASHBOOK_PAGE_SIZE
  );
  useEffect(() => {
    setCashbookPage(0);
  }, [cashbookSearch, cashbookFilterAccount, cashbookPeriod]);
  const [showRecordCashModal, setShowRecordCashModal] = useState(false);
  const [cashFormType, setCashFormType] = useState<"receipt" | "payment" | "transfer">("receipt");
  const [cashFormAccount, setCashFormAccount] = useState("11101");
  const [cashFormContra, setCashFormContra] = useState("41101");
  const [cashFormTransferTo, setCashFormTransferTo] = useState("11103");
  const [cashFormAmount, setCashFormAmount] = useState("");
  const [cashFormMemo, setCashFormMemo] = useState("");
  const [cashFormParty, setCashFormParty] = useState("");
  const [cashFormSubmitting, setCashFormSubmitting] = useState(false);

  // General Journal & Manual Entry state
  const [journalEntries, setJournalEntries] = useState<any[]>([]);
  const [journalTotal, setJournalTotal] = useState(0);
  const [journalSearch, setJournalSearch] = useState("");
  const [journalStatus, setJournalStatus] = useState("");
  const [journalFrom, setJournalFrom] = useState("");
  const [journalTo, setJournalTo] = useState("");
  const [journalLimit, setJournalLimit] = useState(100);
  const [printEntry, setPrintEntry] = useState<any>(null);
  const [tabLoadError, setTabLoadError] = useState("");
  const [tabLoading, setTabLoading] = useState(false);
  const [expensesMeta, setExpensesMeta] = useState<any>(null);
  const [expenseSearch, setExpenseSearch] = useState("");
  const [posCappedAt, setPosCappedAt] = useState<number | null>(null);
  const [submittingAction, setSubmittingAction] = useState("");
  // One idempotency key per modal-open per action; rotated after success so
  // a retry of the SAME submission replays, the next voucher is fresh.
  const idempotencyKeysRef = useRef<Record<string, string>>({});
  const idemKey = (action: string) =>
    (idempotencyKeysRef.current[action] ||= crypto.randomUUID());
  const rotateIdemKey = (action: string) => {
    idempotencyKeysRef.current[action] = crypto.randomUUID();
  };
  const [showManualJournalModal, setShowManualJournalModal] = useState(false);
  const [manualMemo, setManualMemo] = useState("");
  // Voucher date (client feedback 2026-12-02): the API has accepted an
  // optional PKT `date` for manual_journal_entry since the Dec-01 C3 fix,
  // but the form never exposed it — every voucher posted at the server's
  // current instant. Defaults to today (Asia/Karachi).
  const [manualDate, setManualDate] = useState(() => pktDateString());
  const [manualLines, setManualLines] = useState<
    Array<{ accountId: string; debit: string; credit: string; partyType: string; partyId: string }>
  >([
    { accountId: "", debit: "", credit: "", partyType: "", partyId: "" },
    { accountId: "", debit: "", credit: "", partyType: "", partyId: "" },
  ]);
  // Optional party attribution per general-voucher line (customer / vendor /
  // technician / care-of), loaded lazily when the modal opens.
  const [partyOptions, setPartyOptions] = useState<{
    customers: any[]; vendors: any[]; technicians: any[]; careOf: any[];
  }>({ customers: [], vendors: [], technicians: [], careOf: [] });
  // JV parity, hoisted so the parity bar and the Post button share it:
  // posting needs a balanced voucher with at least one debit AND one
  // credit line (a single-sided or empty voucher must never post).
  const manualTotalDebit = manualLines.reduce((sum, l) => sum + (Number(l.debit) || 0), 0);
  const manualTotalCredit = manualLines.reduce((sum, l) => sum + (Number(l.credit) || 0), 0);
  const manualDiff = Math.abs(manualTotalDebit - manualTotalCredit);
  const manualHasDebitLine = manualLines.some((l) => Number(l.debit) > 0);
  const manualHasCreditLine = manualLines.some((l) => Number(l.credit) > 0);
  const manualBalanced = manualHasDebitLine && manualHasCreditLine && manualDiff < 0.01;

  // Settlements queue state
  const [pendingSettlements, setPendingSettlements] = useState<any[]>([]);
  const [settlementJob, setSettlementJob] = useState<any>(null);
  const [misplacedDrawerOpen, setMisplacedDrawerOpen] = useState(false);
  const [amountCollected, setAmountCollected] = useState("");
  const [customerPaymentMeans, setCustomerPaymentMeans] = useState("cash");
  const [selectedPaidExpenses, setSelectedPaidExpenses] = useState<string[]>([]);
  // Per-claim pay-now amounts for the hisaab modal (partial payments,
  // OBS-1 2026-12-02). Keyed by claim id; default = the claim's full
  // remaining balance. Sent as claimPayments; the server funds-checks
  // the total BEFORE posting anything.
  const [claimPayAmounts, setClaimPayAmounts] = useState<Record<string, string>>({});
  const [disbursingAccountCode, setDisbursingAccountCode] = useState("11101");
  const [adhocExpenses, setAdhocExpenses] = useState<{ amount: number; note: string }[]>([]);
  const [newAdhocAmount, setNewAdhocAmount] = useState("");
  const [newAdhocNote, setNewAdhocNote] = useState("");
  const [isPartialPayoutEnabled, setIsPartialPayoutEnabled] = useState(false);
  const [partialPayoutAmount, setPartialPayoutAmount] = useState("");
  const [syncAndLockJob, setSyncAndLockJob] = useState(true);
  const [nextVisitDate, setNextVisitDate] = useState("");
  const [isSubmittingSettlement, setIsSubmittingSettlement] = useState(false);

  // Queue-only refresh for the hisaab settlement list (1 request instead of the
  // full tab reload) after a settlement changes it.
  const refreshSettlementsQueue = useCallback(async () => {
    try {
      const res = await fetch("/api/hisaab");
      const data = await res.json();
      if (Array.isArray(data)) setPendingSettlements(data);
    } catch {
      // ignore — the row was already updated locally where it mattered
    }
  }, []);

  const refreshSettlementJobAfterMisplaced = useCallback(async () => {
    try {
      const res = await fetch("/api/hisaab");
      const data = await res.json();
      if (!Array.isArray(data)) return;
      setPendingSettlements(data);
      setSettlementJob((current: any) => {
        if (!current) return current;
        return data.find((j: any) => j.id === current.id) || current;
      });
    } catch {
      // Queue refresh is best-effort; the misplaced report itself saved.
    }
  }, []);


  // Notifications
  const [actionSuccessMsg, setActionSuccessMsg] = useState("");
  const [actionErrorMsg, setActionErrorMsg] = useState("");

  // Enterprise Features State
  const [companySettings, setCompanySettings] = useState<any>(null);
  const [accountingConfig, setAccountingConfig] = useState<any>(null);
  const [reversingEntry, setReversingEntry] = useState<any>(null);
  const [vendorCprNumber, setVendorCprNumber] = useState("");

  useEffect(() => {
    fetch("/api/accounts?view=company_settings")
      .then((res) => res.json())
      .then((data) => {
        if (data.settings) setCompanySettings(data.settings);
      })
      .catch(() => null);
    fetch("/api/accounting-config")
      .then((res) => res.json())
      .then((data) => {
        setAccountingConfig(data);
        const configuredCash = (data.financialAccounts || []).map((item: any) => item.ledgerAccount).filter(Boolean);
        if (configuredCash.length) {
          // Merge with (never shrink) the cashbook view's chart-derived list, which also
          // carries group accounts like 11105 that Setup may not have configured.
          setCashAccounts((prev: any[]) => {
            const byCode = new Map<string, any>();
            for (const acc of [...prev, ...configuredCash]) if (acc?.code) byCode.set(acc.code, acc);
            return [...byCode.values()].sort((a, b) => String(a.code).localeCompare(String(b.code)));
          });
          const defaultCode =
            configuredCash.find((a: any) => a.code === "11101")?.code ||
            (data.financialAccounts || []).find((item: any) => item.isDefault)?.ledgerAccount?.code ||
            configuredCash[0].code;
          setCashFormAccount(defaultCode);
          setCashFormTransferTo(configuredCash.find((item: any) => item.code !== defaultCode)?.code || defaultCode);
          setNewExpenseDisbursing(defaultCode);
        }
        const firstExpense = (data.expenseCategories || [])[0]?.account?.code;
        if (firstExpense) setNewExpenseAccount(firstExpense);
        const firstMethod = (data.paymentMethods || [])[0]?.code;
        if (firstMethod) setPaymentMethod(firstMethod);
      })
      .catch(() => null);
    // Load the chart on mount: the cashbook contra picker, the expense drawer's
    // fallback list and the COA drilldown all read it, on whichever tab opens first.
    // Pass5 fix-C: roles without chart/financial-reports (cashier) must
    // not fire it — it only 403s into the console on their landing.
    if (!canManageChart && !canFinancialReports) return;
    fetchChartShared()
      .then((data) => {
        if (data.rawAccounts) setAccounts(data.rawAccounts);
        else if (Array.isArray(data)) setAccounts(data);
        if (data.flat) setCoaFlat(data.flat);
        if (data.tree) setCoaTree(data.tree);
      })
      .catch((e: any) => { if (canManageChart || canFinancialReports) setTabLoadError(e.message || "Failed to load the chart of accounts"); });
  }, []);

  // ---- Chart-derived picker lists (the pickers follow the live COA, never frozen lists) ----
  // Active posting (leaf) accounts from the chart view's raw accounts.
  const chartLeafAccounts = (accounts || []).filter((a: any) => a && a.level >= 4 && a.isActive !== false);
  // Cash/bank codes: the loaded cash list plus every chart leaf sitting under the
  // "1110 Cash & Bank" group (so 11105 is recognised even before the cashbook loads).
  const cashGroupId = (accounts || []).find((a: any) => a.code === "1110")?.id;
  const cashBankCodeSet = new Set<string>([
    ...(cashAccounts || []).map((a: any) => a.code),
    ...chartLeafAccounts.filter((a: any) => cashGroupId && a.parentId === cashGroupId).map((a: any) => a.code),
  ]);
  // Cash/bank list for the payment pickers: the loaded list when present, otherwise the
  // chart's Cash & Bank group leaves — a picker must never render empty just because
  // the cashbook tab has not been visited yet.
  // Union of configured financial accounts AND every chart Cash & Bank
  // leaf: preferring the configured list hid the main drawer (11101/11102/
  // 11103) from the expense payment-source picker.
  const effectiveCashAccounts = Array.from(
    new Map(
      [
        ...cashAccounts,
        ...chartLeafAccounts
          .filter((a: any) => cashGroupId && a.parentId === cashGroupId)
          .map((a: any) => ({ id: a.id, code: a.code, name: a.name })),
      ]
        .filter((a: any) => a?.code)
        .map((a: any) => [a.code, a])
    ).values()
  ).sort((a: any, b: any) => String(a.code).localeCompare(String(b.code)));

  // Contra / allocation picker for cashbook entries: any active leaf except the cash/bank
  // accounts themselves (those are picked in the Cash / Bank Account select).
  const contraAccountOptions = chartLeafAccounts.filter((a: any) => !cashBankCodeSet.has(a.code) && !a.isControl);
  // Expense voucher debit picker: configured categories when onboarding provided them,
  // otherwise the chart's expense ledgers — the form must stay completable either way.
  const configuredExpenseOptions = (accountingConfig?.expenseCategories || [])
    .filter((item: any) => item.account)
    .map((item: any) => ({ code: item.account.code, label: `${item.account.code} — ${item.name}` }));
  // Configured categories first, then every other chart expense ledger —
  // configured-only hid rent/utilities/salaries from the voucher form.
  const expenseAccountOptions = Array.from(
    new Map(
      [
        ...configuredExpenseOptions,
        ...chartLeafAccounts
          .filter((a: any) => (a.type === "expense" || a.type === "contra_expense") && !a.isControl)
          .map((a: any) => ({ code: a.code, label: `${a.code} — ${a.name}` })),
      ].map((o: any) => [o.code, o])
    ).values()
  );

  const defaultContraFor = (type: "receipt" | "payment" | "transfer") => {
    const pool = contraAccountOptions.filter((a: any) =>
      type === "payment" ? a.type === "expense" : a.type === "revenue"
    );
    return (pool[0] || contraAccountOptions[0])?.code || cashFormContra;
  };
  const openCashForm = (type: "receipt" | "payment" | "transfer") => {
    setCashFormType(type);
    if (type !== "transfer") setCashFormContra(defaultContraFor(type));
    if (effectiveCashAccounts.some((a: any) => a.code === "11101")) setCashFormAccount("11101");
    setShowRecordCashModal(true);
  };

  // Keep the contra + expense selections valid as the chart loads.
  useEffect(() => {
    if (contraAccountOptions.length && !contraAccountOptions.some((a: any) => a.code === cashFormContra)) {
      setCashFormContra(contraAccountOptions[0].code);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, cashAccounts]);
  useEffect(() => {
    if (expenseAccountOptions.length && !expenseAccountOptions.some((o: any) => o.code === newExpenseAccount)) {
      setNewExpenseAccount(expenseAccountOptions[0].code);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountingConfig, accounts]);

  // 1. DATA LOADER — every tab checks res.ok and surfaces failures in a
  // banner with Retry; a 403/500/offline must never look like "no data".
  const loadData = useCallback(async () => {
    if (activeTabNoAccess) return;
    setTabLoading(true);
    setTabLoadError("");
    const fetchJson = async (url: string) => {
      const res = await fetch(url);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      return { res, data };
    };
    try {
      if (activeTab === "ledgers") {
        const [{ data }, hisaabRes] = await Promise.all([
          fetchJson("/api/accounts?view=parties"),
          fetch("/api/hisaab"),
        ]);
        setPartiesData({
          customers: data.customers || [],
          careOf: data.careOf || [],
          technicians: data.technicians || [],
          vendors: data.vendors || [],
        });
        const hisaabData = await hisaabRes.json().catch(() => null);
        if (Array.isArray(hisaabData)) setPendingSettlements(hisaabData);
      } else if (activeTab === "expenses") {
        const { data } = await fetchJson("/api/accounts?view=expenses");
        setExpenses(data.expenses || []);
        setExpensesMeta(data);
      } else if (activeTab === "pos") {
        const { data } = await fetchJson("/api/accounts?view=pos_sales");
        setPosSales(data.sales || []);
        if (data.stats) setPosStats(data.stats);
        setPosCappedAt(data.cappedAt ?? null);
      } else if (activeTab === "chart") {
        const data = await fetchChartShared();
        if (data.tree) setCoaTree(data.tree);
        if (data.flat) setCoaFlat(data.flat);
        if (data.rawAccounts) setAccounts(data.rawAccounts);
        else if (Array.isArray(data)) setAccounts(data);
      } else if (activeTab === "cashbook") {
        setCashbookLoading(true);
        try {
          const queryParams = new URLSearchParams({
            view: "cashbook",
            accountCode: cashbookFilterAccount,
          });
          if (cashbookPeriod === "today") {
            queryParams.set("from", pktTodayStart().toISOString());
          } else if (cashbookPeriod === "7d") {
            const start = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
            queryParams.set("from", start.toISOString());
          } else if (cashbookPeriod === "month") {
            const { year, month } = pktParts();
            queryParams.set("from", pktStartOfDay(year, month, 1).toISOString());
          }
          const { data } = await fetchJson(`/api/accounts?${queryParams.toString()}`);
          setCashbookEntries(data.entries || []);
          if (data.summary) setCashbookSummary(data.summary);
          if (data.cashAccounts) {
            setCashAccounts((prev: any[]) => {
              const byCode = new Map<string, any>();
              for (const acc of [...prev, ...data.cashAccounts]) if (acc?.code) byCode.set(acc.code, acc);
              return [...byCode.values()].sort((a, b) => String(a.code).localeCompare(String(b.code)));
            });
          }
        } finally {
          // Spinner must clear even when the fetch throws.
          setCashbookLoading(false);
        }
      } else if (activeTab === "journal") {
        const params = new URLSearchParams({ view: "journal", limit: String(journalLimit) });
        if (journalSearch.trim()) params.set("search", journalSearch.trim());
        if (journalStatus) params.set("status", journalStatus);
        if (journalFrom) params.set("from", journalFrom);
        if (journalTo) params.set("to", journalTo);
        const { res, data } = await fetchJson(`/api/accounts?${params.toString()}`);
        setJournalEntries(Array.isArray(data) ? data : []);
        setJournalTotal(Number(res.headers.get("X-Total-Count") || (Array.isArray(data) ? data.length : 0)));
      }
    } catch (e: any) {
      setTabLoadError(e.message || "Failed to load accounts data");
    } finally {
      setTabLoading(false);
    }
  }, [activeTab, activeTabNoAccess, cashbookFilterAccount, cashbookPeriod, journalLimit, journalSearch, journalStatus, journalFrom, journalTo]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Real-time synchronization
  useEffect(() => {
    const unsub = realtimeSync.subscribe((event) => {
      if (
        event.type === "DISCOUNT_REQUESTED" ||
        event.type === "DISCOUNT_GRANTED" ||
        event.type === "JOB_UPDATED" ||
        event.type === "INVENTORY_SYNC"
      ) {
        loadData();
      }
    });
    return () => unsub();
  }, [loadData]);

  // Load customer statement
  const handleOpenCustomerStatement = async (cust: any) => {
    setSelectedCustomer(cust);
    setStatementLoading(true);
    try {
      const res = await fetch(`/api/accounts?view=party_ledger&partyType=customer&partyId=${cust.id}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load customer statement");
      setCustomerStatement(data.statement || []);
    } catch (e: any) {
      setTabLoadError(e.message || "Failed to load customer statement");
      notify.error(e.message || "Failed to load customer statement");
    } finally {
      setStatementLoading(false);
    }
  };

  // Load Care-Of / Principal Company statement
  const handleOpenCareOfStatement = async (co: any) => {
    setSelectedCareOf(co);
    setCareOfStatementLoading(true);
    try {
      const res = await fetch(`/api/accounts?view=party_ledger&partyType=care_of&partyId=${co.id}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load statement");
      setCareOfStatement(data.statement || []);
    } catch (e: any) {
      setTabLoadError(e.message || "Failed to load statement");
      notify.error(e.message || "Failed to load statement");
    } finally {
      setCareOfStatementLoading(false);
    }
  };

  // Load account general ledger drilldown, optionally for a PKT period.
  const fetchAccountDrilldown = async (acc: any, from = "", to = "") => {
    setDrilldownLoading(true);
    try {
      const params = new URLSearchParams({ view: "account_drilldown", accountId: acc.id });
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      const res = await fetch(`/api/accounts?${params.toString()}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load account ledger");
      setAccountLedgerLines(data.lines || []);
      setLedgerSummary({
        openingBalance: data.openingBalance ?? null,
        totalDebit: data.totalDebit ?? null,
        totalCredit: data.totalCredit ?? null,
        closingBalance: data.closingBalance ?? null,
        period: data.period ?? { from: from || null, to: to || null },
      });
    } catch (e: any) {
      setTabLoadError(e.message || "Failed to load account ledger");
      notify.error(e.message || "Failed to load account ledger");
    } finally {
      setDrilldownLoading(false);
    }
  };

  const handleOpenAccountDrilldown = async (acc: any) => {
    setSelectedAccountDrilldown(acc);
    setLedgerFrom("");
    setLedgerTo("");
    setShowLedgerPrint(false);
    setAccountLedgerLines([]);
    setLedgerSummary(null);
    await fetchAccountDrilldown(acc);
  };

  // 3. ACTION: RECORD CUSTOMER PAYMENT
  const handleRecordCustomerPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCustomer || !paymentAmount || Number(paymentAmount) <= 0) return;
    if (submittingAction) return;
    setSubmittingAction("record_customer_payment");
    try {
      const res = await fetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey("record_customer_payment") },
        body: JSON.stringify({
          action: "record_customer_payment",
          customerId: selectedCustomer.id,
          amount: Number(paymentAmount),
          paymentMethod,
          ...(paymentReceiptMode ? { receiptMode: paymentReceiptMode } : {}),
          notes: paymentNotes || `Customer payment from ${selectedCustomer.name}`,
          actorName: currentActor,
        }),
      });

      const payData = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(payData?.error || "Payment recording failed");
      rotateIdemKey("record_customer_payment");
      const payVoucher = payData.journal?.journal?.voucherNumber || payData.journal?.voucherNumber;
      setShowPaymentModal(false);
      setPaymentAmount("");
      setPaymentNotes("");
      setActionSuccessMsg(`Recorded payment of ${formatCurrency(Number(paymentAmount))} from ${selectedCustomer.name}${payVoucher ? ` — voucher ${payVoucher}` : ""}.`);
      notify.success(`Recorded payment of ${formatCurrency(Number(paymentAmount))} from ${selectedCustomer.name}${payVoucher ? ` — voucher ${payVoucher}` : ""}.`);
      handleOpenCustomerStatement(selectedCustomer);
      loadData();
    } catch (err: any) {
      setActionErrorMsg(err.message);
      notify.error(err.message);
    } finally {
      setSubmittingAction("");
    }
  };

  // 3.5 ACTION: RECORD JOB / FOC PAYMENT (Corporate or Customer)
  const handleOpenJobPayment = (job: any, defaultCompany?: string) => {
    setSelectedJobForPayment({
      ...job,
      companyName: defaultCompany || job.companyName || job.careOfParty?.companyName,
    });
    setJobPaymentAmount(String(job.balanceDue ?? job.amount ?? ""));
    setJobPaymentMethod("bank_transfer");
    setJobPaymentAccount(cashAccounts[0]?.code || "11103");
    setJobPaymentNotes(
      job.isFoc
        ? `FOC settlement payment for Work Order ${job.jobNumber} (${defaultCompany || job.companyName || "Principal Partner"})`
        : `Payment collection for Work Order ${job.jobNumber}`
    );
    setShowJobPaymentModal(true);
  };

  const handleSubmitJobPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedJobForPayment || !jobPaymentAmount || Number(jobPaymentAmount) <= 0) {
      notify.warning("Please enter a valid positive payment amount");
      return;
    }

    try {
      setIsSubmittingJobPayment(true);
      const res = await fetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey("record_job_payment") },
        body: JSON.stringify({
          action: "record_job_payment",
          jobId: selectedJobForPayment.id || selectedJobForPayment.jobId,
          amount: Number(jobPaymentAmount),
          paymentMethod: jobPaymentMethod,
          receivingAccountCode: jobPaymentAccount,
          notes: jobPaymentNotes,
          actorName: currentActor,
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to record job payment");
      rotateIdemKey("record_job_payment");

      setActionSuccessMsg(
        `Recorded payment of ${formatCurrency(Number(jobPaymentAmount))} on Job #${selectedJobForPayment.jobNumber}${selectedJobForPayment.isFoc ? " (FOC Company Settlement)" : ""}.`
      );
      notify.success(`Recorded payment of ${formatCurrency(Number(jobPaymentAmount))} on Job #${selectedJobForPayment.jobNumber}${selectedJobForPayment.isFoc ? " (FOC Company Settlement)" : ""}.`);
      setShowJobPaymentModal(false);
      setSelectedJobForPayment(null);
      loadData();
      if (selectedCareOf) {
        handleOpenCareOfStatement(selectedCareOf);
      }
      if (selectedCustomer) {
        handleOpenCustomerStatement(selectedCustomer);
      }
    } catch (err: any) {
      setActionErrorMsg(err.message || "Failed to record payment");
      notify.error(err.message || "Failed to record payment");
    } finally {
      setIsSubmittingJobPayment(false);
    }
  };

  // 5. ACTION: RECORD VENDOR PAYMENT WITH CUSTOM WHT & CPR LOGGING
  const handleRecordVendorPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedVendor || !vendorPayAmount || Number(vendorPayAmount) <= 0) return;
    if (submittingAction) return;
    setSubmittingAction("vendor_payment");
    try {
      const isDbVendor = Boolean(selectedVendor.id);
      const actionName = isDbVendor ? "vendor_payment" : "record_vendor_payment";
      const payload: any = {
        action: actionName,
        vendorName: selectedVendor.name,
        memo: vendorPayMemo || `Supplier payment to ${selectedVendor.name}`,
        actorName: currentActor,
      };

      if (isDbVendor) {
        payload.vendorId = selectedVendor.id;
        payload.grossAmount = Number(vendorPayAmount);
        payload.paymentAccountCode = vendorPaymentAccountCode;
        payload.cprNumber = vendorCprNumber || undefined;
      } else {
        payload.amount = Number(vendorPayAmount);
      }

      const res = await fetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey("vendor_payment") },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Vendor payment failed");
      }

      const result = await res.json();
      rotateIdemKey("vendor_payment");
      const vendorVoucher = result.journal?.voucherNumber;
      setShowVendorPayModal(false);
      setVendorPayAmount("");
      setVendorPayMemo("");
      setVendorCprNumber("");

      const whtInfo = result.taxCalculation
        ? ` (Net disbursed: ${formatCurrency(result.taxCalculation.netPayable)}, WHT: ${formatCurrency(result.taxCalculation.whtAmount)})`
        : "";
      setActionSuccessMsg(
        `Disbursed supplier payment of ${formatCurrency(Number(vendorPayAmount))} to ${selectedVendor.name}${whtInfo}${vendorVoucher ? ` — voucher ${vendorVoucher}` : ""}.`
      );
      notify.success(`Disbursed supplier payment of ${formatCurrency(Number(vendorPayAmount))} to ${selectedVendor.name}${whtInfo}${vendorVoucher ? ` — voucher ${vendorVoucher}` : ""}.`);
      loadData();
    } catch (err: any) {
      setActionErrorMsg(err.message);
      notify.error(err.message);
    } finally {
      setSubmittingAction("");
    }
  };

  // 6. ACTION: ADD GENERAL EXPENSE
  const handleAddExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    setExpenseSubmitAttempted(true);
    if (expensePayeeError || expenseAmountError) {
      const firstInvalidId = expensePayeeError
        ? "expense-payee-input"
        : "expense-amount-input";
      const el = document.getElementById(firstInvalidId);
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
      el?.focus({ preventScroll: true });
      return;
    }

    if (submittingAction) return;
    setSubmittingAction("add_expense");
    try {
      const res = await fetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey("add_expense") },
        body: JSON.stringify({
          action: "add_expense",
          payeeType: "company",
          payeeName: newExpensePayee || "Operations",
          expenseAccountCode: newExpenseAccount,
          disbursingAccountCode: newExpenseDisbursing,
          amount: Number(newExpenseAmount),
          memo: newExpenseMemo || "Operating business expense",
          receiptRef: newExpenseRef || undefined,
          actorName: currentActor,
        }),
      });

      const expData = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(expData.error || "Expense posting failed");
      rotateIdemKey("add_expense");
      const expVoucher = expData.journal?.voucherNumber || expData.voucher?.voucherNumber;
      setShowAddExpenseModal(false);
      setNewExpenseAmount("");
      setNewExpenseMemo("");
      setNewExpenseRef("");
      setNewExpensePayee("");
      setExpenseSubmitAttempted(false);
      setExpenseTouched({});
      setActionSuccessMsg(`Expense voucher ${expVoucher || ""} recorded and posted to General Ledger.`);
      notify.success(`Expense voucher ${expVoucher || ""} recorded and posted to General Ledger.`);
      loadData();
    } catch (err: any) {
      setActionErrorMsg(err.message);
      notify.error(err.message);
    } finally {
      setSubmittingAction("");
    }
  };

  // 7. ACTION: MANUAL BALANCED JOURNAL ENTRY
  const handlePostManualJournal = async (e: React.FormEvent) => {
    e.preventDefault();
    const totalDebit = manualLines.reduce((s, l) => s + (Number(l.debit) || 0), 0);
    const totalCredit = manualLines.reduce((s, l) => s + (Number(l.credit) || 0), 0);

    if (totalDebit <= 0) {
      notify.warning("Enter at least one debit and one credit line.");
      return;
    }
    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      notify.warning(`Journal entry is unbalanced! Total Debit: ${formatCurrency(totalDebit)} vs Total Credit: ${formatCurrency(totalCredit)}`);
      return;
    }

    if (submittingAction) return;
    setSubmittingAction("manual_journal_entry");
    try {
      const res = await fetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey("manual_journal_entry") },
        body: JSON.stringify({
          action: "manual_journal_entry",
          memo: manualMemo || "Manual General Journal Adjustment",
          date: manualDate || undefined,
          lines: manualLines
            .filter((l) => l.accountId && (Number(l.debit) > 0 || Number(l.credit) > 0))
            .map((l) => ({
              accountId: l.accountId,
              debit: l.debit,
              credit: l.credit,
              ...(l.partyType && l.partyId ? { partyType: l.partyType, partyId: l.partyId } : {}),
            })),
          actorName: currentActor,
        }),
      });

      const jData = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(jData.error || "Posting failed");
      rotateIdemKey("manual_journal_entry");
      const jVoucher = jData.journal?.voucherNumber;
      setShowManualJournalModal(false);
      setManualMemo("");
      setManualDate(pktDateString());
      setManualLines([
        { accountId: "", debit: "", credit: "", partyType: "", partyId: "" },
        { accountId: "", debit: "", credit: "", partyType: "", partyId: "" },
      ]);
      setActionSuccessMsg(`Journal voucher ${jVoucher || ""} posted successfully to General Ledger.`);
      notify.success(`Journal voucher ${jVoucher || ""} posted successfully to General Ledger.`);
      // Show the just-posted voucher at the top immediately: clear any
      // filters that would hide it and prepend the server's entry, then
      // refresh from the API (newest voucher date first).
      setJournalSearch("");
      setJournalStatus("");
      setJournalFrom("");
      setJournalTo("");
      if (jData.journal) {
        setJournalEntries((prev) => [jData.journal, ...prev.filter((e: any) => e.id !== jData.journal.id)]);
        setJournalTotal((n) => n + 1);
      }
      setTimeout(() => loadData(), 50);
    } catch (err: any) {
      setActionErrorMsg(err.message);
      notify.error(err.message);
    } finally {
      setSubmittingAction("");
    }
  };

  // Settlement Handlers
  const handleStorekeeperAcknowledge = async (stockReturnId: string) => {
    try {
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "acknowledge_return",
          stockReturnId,
          storeKeeperName: "Warehouse Storekeeper",
        }),
      });
      if (!res.ok) throw new Error("Failed to acknowledge stock return");

      if (settlementJob) {
        const updatedReturns = settlementJob.stockReturns?.map((sr: any) =>
          sr.id === stockReturnId
            ? { ...sr, acknowledgedAt: new Date().toISOString(), acknowledgedBy: "Warehouse Storekeeper" }
            : sr
        );
        setSettlementJob({ ...settlementJob, stockReturns: updatedReturns });
      }
      setActionSuccessMsg("Stock return acknowledged by Warehouse Storekeeper. Settlement clearance unlocked.");
      notify.success("Stock return acknowledged by Warehouse Storekeeper. Settlement clearance unlocked.");
      refreshSettlementsQueue();
    } catch (e: any) {
      notify.error(e.message);
    }
  };

  const handleOpenSettlement = (job: any) => {
    setSettlementJob(job);
    let expected = 0;
    for (const item of job.items || []) {
      const qty = item.quantityActual ?? item.quantityPlanned;
      expected += qty * item.unitRate;
    }
    const finalExpected = Math.max(0, expected - (job.discountAmount || 0));

    // Technician already field-reported a collection at completion: prefill it. Submitting
    // confirms/consumes that same record (server posts GL once — no second settlement).
    const fieldReport = (job.hisaabSettlements || []).find(
      (h: any) => h.status === "field_reported"
    );
    if (job.isFoc || job.paymentCollectionMode === "office") {
      setAmountCollected("0");
      setCustomerPaymentMeans("unmarked");
    } else if (fieldReport) {
      const m = /field app · (\w+)/i.exec(fieldReport.settledBy || "");
      setAmountCollected(String(fieldReport.amountCollected || 0));
      setCustomerPaymentMeans(m?.[1]?.toLowerCase() || "cash");
    } else if (job.remarks?.toLowerCase().includes("unmarked")) {
      setAmountCollected("0");
      setCustomerPaymentMeans("unmarked");
    } else if (job.remarks?.toLowerCase().includes("online")) {
      setAmountCollected(String(finalExpected));
      setCustomerPaymentMeans("online");
    } else {
      setAmountCollected(String(finalExpected));
      setCustomerPaymentMeans("cash");
    }

    if (job.expenseClaims) {
      setSelectedPaidExpenses(job.expenseClaims.map((c: any) => c.id));
      const payNow: Record<string, string> = {};
      for (const c of job.expenseClaims as any[]) {
        payNow[c.id] = String(Math.max(0, c.amount - (c.paidAmount || 0)));
      }
      setClaimPayAmounts(payNow);
    } else {
      setSelectedPaidExpenses([]);
      setClaimPayAmounts({});
    }

    setAdhocExpenses([]);
    setNewAdhocAmount("");
    setNewAdhocNote("");
    setDisbursingAccountCode("1000");
    setIsPartialPayoutEnabled(false);
    setSyncAndLockJob(true);

    const initialTotalExpenses = (job.expenseClaims || []).reduce((s: number, c: any) => s + c.amount, 0);
    setPartialPayoutAmount(String(initialTotalExpenses));
  };

  const handleAddAdhocExpense = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newAdhocAmount || Number(newAdhocAmount) <= 0) return;
    setAdhocExpenses([
      ...adhocExpenses,
      {
        amount: Number(newAdhocAmount),
        note: newAdhocNote || "Ad-hoc field expense reported verbally to accountant",
      },
    ]);
    setNewAdhocAmount("");
    setNewAdhocNote("");
  };

  const handleSubmitSettlement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settlementJob) return;

    try {
      setIsSubmittingSettlement(true);
      let expected = 0;
      for (const item of settlementJob.items || []) {
        const qty = item.quantityActual ?? item.quantityPlanned;
        expected += qty * item.unitRate;
      }
      // FOC / office-collected: technician is expected to hand over nothing
      const techCollects = !settlementJob.isFoc && settlementJob.paymentCollectionMode !== "office";
      const finalExpected = techCollects ? Math.max(0, expected - (settlementJob.discountAmount || 0)) : 0;

      // Leftover-stock block (client rule 2026-12-02): while this job has
      // unaccounted stock out with the technician, NO claim ids are sent —
      // the settlement records cash only and the claims stay pending. The
      // hisaab API enforces the same rule (STOCK_NOT_RETURNED) if any
      // claim id were sent for a blocked job.
      const stockBlocked = Boolean(settlementJob.stockClearance?.blocked);
      const pendingClaimIds = stockBlocked
        ? []
        : (settlementJob.expenseClaims || [])
            .filter((c: any) => !selectedPaidExpenses.includes(c.id))
            .map((c: any) => c.id);

      // Per-claim pay-now (partial payments): checked claims carry an
      // explicit instalment amount (default = full remaining). A pay-now
      // of 0 skips the claim — it stays unpaid, not an error.
      const claimPayments = stockBlocked
        ? []
        : (settlementJob.expenseClaims || [])
            .filter((c: any) => selectedPaidExpenses.includes(c.id))
            .map((c: any) => {
              const remaining = Math.max(0, c.amount - (c.paidAmount || 0));
              const raw = claimPayAmounts[c.id];
              const amount = raw === undefined || raw === "" ? remaining : Number(raw);
              return { claimId: c.id, amount: Number.isFinite(amount) ? amount : remaining };
            })
            .filter((p: any) => p.amount > 0);

      const res = await fetch("/api/hisaab", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jobId: settlementJob.id,
          technicianId: settlementJob.assignedTechnicianId,
          amountExpected: finalExpected,
          amountCollected: customerPaymentMeans === "unmarked" ? 0 : Number(amountCollected) || 0,
          paymentMeans: customerPaymentMeans,
          nextVisitDate: nextVisitDate || null,
          paidExpenseClaimIds: stockBlocked ? [] : selectedPaidExpenses,
          claimPayments,
          pendingExpenseClaimIds: pendingClaimIds,
          disbursingAccountCode,
          partialPayoutAmount: isPartialPayoutEnabled ? Number(partialPayoutAmount) : undefined,
          adhocExpenses,
          finalizeAndLock: syncAndLockJob,
          settledBy: currentActor,
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }

      setActionSuccessMsg(
        `Settlement clearance recorded successfully for Job ${settlementJob.jobNumber}.${
          syncAndLockJob ? " Work order synced and locked in read-only mode with official invoice generated." : ""
        }`
      );
      notify.success(`Settlement clearance recorded successfully for Job ${settlementJob.jobNumber}.`);
      // No full tab reload: a finalized job leaves the queue locally right away;
      // otherwise refresh ONLY the settlement queue feed (1 request) so the row's
      // claim states are exact.
      if (syncAndLockJob) {
        setPendingSettlements((prev) => prev.filter((j: any) => j.id !== settlementJob.id));
      } else {
        refreshSettlementsQueue();
      }
      setSettlementJob(null);
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setIsSubmittingSettlement(false);
    }
  };

  // Record Cashbook Transaction (Receipt, Payment, Transfer)
  const handleRecordCashTransaction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cashFormAmount || Number(cashFormAmount) <= 0) {
      notify.warning("Please enter a valid positive transaction amount");
      return;
    }
    try {
      setCashFormSubmitting(true);
      const res = await fetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey("record_cash_transaction") },
        body: JSON.stringify({
          action: "record_cash_transaction",
          transactionType: cashFormType,
          cashAccountCode: cashFormAccount,
          contraAccountCode: cashFormContra,
          transferToAccountCode: cashFormTransferTo,
          amount: Number(cashFormAmount),
          memo: cashFormMemo,
          partyName: cashFormParty,
          actorName: currentActor,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to record cash transaction");
      rotateIdemKey("record_cash_transaction");
      const cashVoucher = data.journal?.voucherNumber;
      setActionSuccessMsg(
        `Successfully recorded Cashbook ${cashFormType.toUpperCase()} of ${formatCurrency(
          Number(cashFormAmount)
        )}${cashVoucher ? ` — voucher ${cashVoucher}` : ""}`
      );
      notify.success(`Successfully recorded Cashbook ${cashFormType.toUpperCase()} of ${formatCurrency(Number(cashFormAmount))}${cashVoucher ? ` — voucher ${cashVoucher}` : ""}`);
      setShowRecordCashModal(false);
      setCashFormAmount("");
      setCashFormMemo("");
      setCashFormParty("");
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setCashFormSubmitting(false);
    }
  };

  // Tree View Expand/Collapse Handlers
  const toggleTreeNode = (code: string) => {
    setExpandedTreeNodes((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  };

  const expandAllTreeNodes = () => {
    const allCodes = new Set<string>();
    coaFlat.forEach((n) => allCodes.add(n.code));
    setExpandedTreeNodes(allCodes);
  };

  const collapseAllTreeNodes = () => {
    setExpandedTreeNodes(new Set());
  };


  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-12">
      {/* Page Header */}
      <PageHeader
        breadcrumbs={[{ label: "Finance & Accounts" }]}
        title="Accountant Workstation & Financial Suite"
        subtitle="Complete GAAP double-entry ledger, multi-party statements (AR/AP/Hisaab), cash book, and financial statements"
        badge={
          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
            Double-Entry Balanced
          </span>
        }
      />

      {/* Enterprise Onboarding Banner */}
      {companySettings && !companySettings.isSetupCompleted && (
        <div className="p-4 bg-gradient-to-r from-emerald-950 via-teal-950 to-zinc-900 text-white rounded-2xl shadow-lg border border-emerald-800/80 flex flex-col md:flex-row items-start md:items-center justify-between gap-4 animate-in fade-in">
          <div className="flex items-center gap-3.5">
            <div className="w-10 h-10 rounded-xl bg-white/10 flex items-center justify-center shrink-0 border border-white/15">
              <Sparkles className="w-5 h-5 text-emerald-300" />
            </div>
            <div>
              <div className="font-bold text-sm flex items-center gap-2">
                Enterprise SAP-FICO Accounting Onboarding Incomplete
                <span className="text-[10px] bg-emerald-500/20 text-emerald-300 px-2 py-0.5 rounded-full border border-emerald-500/30">
                  Step-by-Step Guided Setup
                </span>
              </div>
              <p className="text-xs text-emerald-100/80 mt-0.5">
                Configure legal tenant profile, FBR tax credentials (NTN/STRN), fiscal periods, and 4-Level Chart of Accounts opening balances (offset to 3900 Opening Balance Equity).
              </p>
            </div>
          </div>
          <Link
            href="/setup"
            className="px-4 py-2 bg-emerald-500 hover:bg-emerald-400 text-emerald-950 font-bold rounded-xl text-xs inline-flex items-center gap-1.5 transition shadow-sm shrink-0"
          >
            Launch Setup Wizard <ArrowRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      )}

      {/* Notifications */}
      {actionSuccessMsg && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium rounded-xl flex items-center justify-between animate-in fade-in">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            {actionSuccessMsg}
          </span>
          <button onClick={() => setActionSuccessMsg("")} className="text-emerald-700 hover:text-emerald-900 font-bold">
            ✕
          </button>
        </div>
      )}

      {actionErrorMsg && (
        <div className="p-3.5 bg-rose-50 border border-rose-200 text-rose-900 text-xs font-medium rounded-xl flex items-center justify-between animate-in fade-in">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            {actionErrorMsg}
          </span>
          <button onClick={() => setActionErrorMsg("")} className="text-rose-700 hover:text-rose-900 font-bold">
            ✕
          </button>
        </div>
      )}


      {tabLoadError && (
        <div className="p-3.5 bg-rose-50 border border-rose-200 text-rose-900 text-xs font-medium rounded-xl flex items-center justify-between gap-3 flex-wrap">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            Could not load this section: {tabLoadError} — the figures below may be missing or out of date, this is not an empty ledger.
          </span>
          <button type="button" onClick={() => loadData()} className="px-3 py-1.5 bg-rose-700 text-white rounded-lg font-bold">
            Retry
          </button>
        </div>
      )}
      {activeTabNoAccess && (
        <div className="p-12 text-center bg-white rounded-xl border border-[#E4E4E7] text-xs text-[#71717A]">
          Your role does not have access to this section. Ask an administrator if you need it.
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: PARTY LEDGERS (Customers, Technicians, Vendors) */}
      {/* ========================================================================= */}
      {activeTab === "ledgers" && canFinancialReports && (
        <div className="space-y-5">
          {/* Party Sub-Navigation */}
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div className="inline-flex p-1 bg-[#F4F4F5] rounded-xl border border-[#E4E4E7]">
              <button
                onClick={() => setPartySubTab("customers")}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                  partySubTab === "customers"
                    ? "bg-white text-[#18181B] shadow-xs"
                    : "text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                Customers (Receivables / AR)
              </button>
              <button
                onClick={() => setPartySubTab("care_of")}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition inline-flex items-center gap-1.5 ${
                  partySubTab === "care_of"
                    ? "bg-white text-purple-900 shadow-xs"
                    : "text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                <Building className="w-3.5 h-3.5 text-purple-600" />
                Care-Of & Corporate (FOC)
                {partiesData.careOf?.some((c: any) => c.focJobsCount > 0) && (
                  <span className="px-1.5 py-0.2 rounded-full text-[9px] font-bold bg-purple-100 text-purple-800">
                    FOC
                  </span>
                )}
              </button>
              <button
                onClick={() => setPartySubTab("vendors")}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                  partySubTab === "vendors"
                    ? "bg-white text-[#18181B] shadow-xs"
                    : "text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                Vendors & Suppliers (Payables / AP)
              </button>
            </div>

            <div className="relative w-64">
              <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                placeholder="Search party by name or phone..."
                value={partySearch}
                onChange={(e) => setPartySearch(e.target.value)}
                className="w-full bg-white pl-9 pr-3 py-1.5 rounded-lg border border-[#D4D4D8] text-xs focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none"
              />
            </div>
          </div>

          {/* SUB-VIEW A: CUSTOMER RECEIVABLES */}
          {partySubTab === "customers" && (
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
              <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7] flex items-center justify-between">
                <div>
                  <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                    Customer Statements of Account (Accounts Receivable)
                  </h3>
                  <p className="text-[11px] text-[#71717A] mt-0.5">
                    Live balance due from clients for HVAC work orders and preventive maintenance agreements.
                  </p>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                      <th className="py-2.5 px-4">Customer Name</th>
                      <th className="py-2.5 px-4">Phone / Contact</th>
                      <th className="py-2.5 px-4 text-right">Total Invoiced</th>
                      <th className="py-2.5 px-4 text-right">Total Paid</th>
                      <th className="py-2.5 px-4 text-right">Outstanding Balance</th>
                      <th className="py-2.5 px-4 text-center">Status</th>
                      <th className="py-2.5 px-4 text-right">Statement Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {partiesData.customers
                      .filter(
                        (c) =>
                          (c.name || "").toLowerCase().includes(partySearch.toLowerCase()) ||
                          (c.phone || "").includes(partySearch)
                      )
                      .map((cust) => (
                        <tr key={cust.id} className="hover:bg-[#FAFAFA] transition">
                          <td className="py-3 px-4">
                            <span className="font-bold text-[#18181B] block">{cust.name}</span>
                            <span className="text-[10px] text-[#71717A]">{cust.address}</span>
                          </td>
                          <td className="py-3 px-4 font-mono text-[#52525B]">{cust.phone}</td>
                          <td className="py-3 px-4 text-right font-mono text-[#71717A]">
                            {formatCurrency(cust.totalBilled)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-emerald-700">
                            {formatCurrency(cust.totalPaid)}
                          </td>
                          <td className="py-3 px-4 text-right">
                            <span
                              className={`font-mono font-bold text-xs px-2 py-0.5 rounded-full ${
                                cust.balanceDue > 0
                                  ? "bg-amber-50 text-amber-800 border border-amber-200"
                                  : "bg-emerald-50 text-emerald-800 border border-emerald-200"
                              }`}
                            >
                              {formatCurrency(cust.balanceDue)}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-center">
                            {cust.balanceDue > 0 ? (
                              <span className="text-amber-700 font-bold text-[11px]">Due</span>
                            ) : (
                              <span className="text-emerald-700 font-bold text-[11px]">Paid Up</span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right">
                            <button
                              type="button"
                              onClick={() => handleOpenCustomerStatement(cust)}
                              className="px-3 py-1.5 bg-[#18181B] hover:bg-black text-white rounded-lg font-bold text-[11px] inline-flex items-center gap-1.5 transition"
                            >
                              <FileText className="w-3 h-3" /> View Statement
                            </button>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* SUB-VIEW B: CARE-OF & CORPORATE FOC ORDERS */}
          {partySubTab === "care_of" && (
            <div className="space-y-4">
              <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
                <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7] flex items-center justify-between flex-wrap gap-2">
                  <div>
                    <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                      <Building className="w-4 h-4 text-purple-600" />
                      Care-Of & Principal Corporate Ledgers (Warranty & FOC Billed)
                    </h3>
                    <p className="text-[11px] text-[#71717A] mt-0.5">
                      Corporate affiliate work orders and brand warranty claims where the customer pays PKR 0 (FOC) and revenue is received directly from the company.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] font-bold text-purple-900 bg-purple-50 border border-purple-200 px-2.5 py-1 rounded-lg">
                      {(partiesData.careOf || []).reduce((acc: number, c: any) => acc + (c.focJobsCount || 0), 0)} Total FOC Orders
                    </span>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full min-w-[680px] text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                        <th className="py-2.5 px-4">Company / Partner Name</th>
                        <th className="py-2.5 px-4">Contact Person / Phone</th>
                        <th className="py-2.5 px-4 text-center">Orders & FOC Status</th>
                        <th className="py-2.5 px-4 text-right">Total Invoiced</th>
                        <th className="py-2.5 px-4 text-right">Total Received</th>
                        <th className="py-2.5 px-4 text-right">Outstanding Balance</th>
                        <th className="py-2.5 px-4 text-center">Status</th>
                        <th className="py-2.5 px-4 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E4E4E7]">
                      {(partiesData.careOf || [])
                        .filter(
                          (c: any) =>
                            (c.companyName || "").toLowerCase().includes(partySearch.toLowerCase()) ||
                            (c.contactPerson || "").toLowerCase().includes(partySearch.toLowerCase()) ||
                            (c.phone || "").includes(partySearch)
                        )
                        .map((co: any) => (
                          <tr key={co.id} className="hover:bg-[#FAFAFA] transition">
                            <td className="py-3 px-4">
                              <span className="font-bold text-[#18181B] block">{co.companyName}</span>
                              <span className="text-[10px] text-[#71717A]">Corporate Partner Account</span>
                            </td>
                            <td className="py-3 px-4">
                              <span className="font-medium text-[#18181B] block">{co.contactPerson || "—"}</span>
                              <span className="font-mono text-[11px] text-[#71717A]">{co.phone || "—"}</span>
                            </td>
                            <td className="py-3 px-4 text-center">
                              <div className="inline-flex items-center gap-1.5 flex-wrap justify-center">
                                <span className="font-mono font-bold text-xs text-[#18181B] bg-zinc-100 px-2 py-0.5 rounded">
                                  {co.jobsCount} Orders
                                </span>
                                {co.focJobsCount > 0 && (
                                  <span className="font-bold text-[10px] bg-purple-100 text-purple-900 border border-purple-200 px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                                    <Sparkles className="w-3 h-3 text-purple-700" />
                                    {co.focJobsCount} FOC
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-3 px-4 text-right font-mono text-[#71717A]">
                              {formatCurrency(co.totalBilled)}
                            </td>
                            <td className="py-3 px-4 text-right font-mono text-emerald-700 font-semibold">
                              {formatCurrency(co.totalPaid)}
                            </td>
                            <td className="py-3 px-4 text-right">
                              <span
                                className={`font-mono font-bold text-xs px-2 py-0.5 rounded-full ${
                                  co.balanceDue > 0
                                    ? "bg-amber-50 text-amber-800 border border-amber-200"
                                    : "bg-emerald-50 text-emerald-800 border border-emerald-200"
                                }`}
                              >
                                {formatCurrency(co.balanceDue)}
                              </span>
                            </td>
                            <td className="py-3 px-4 text-center">
                              {co.balanceDue > 0 ? (
                                <span className="text-amber-700 font-bold text-[11px]">Due</span>
                              ) : (
                                <span className="text-emerald-700 font-bold text-[11px]">Settled</span>
                              )}
                            </td>
                            <td className="py-3 px-4 text-right">
                              <button
                                type="button"
                                onClick={() => handleOpenCareOfStatement(co)}
                                className="px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg font-bold text-[11px] inline-flex items-center gap-1.5 transition shadow-xs"
                              >
                                <FileText className="w-3 h-3" /> View Orders & Settle
                              </button>
                            </td>
                          </tr>
                        ))}
                      {(!partiesData.careOf || partiesData.careOf.length === 0) && (
                        <tr>
                          <td colSpan={8} className="py-8 text-center text-[#71717A]">
                            No Care-Of or corporate partner accounts found.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* SUB-VIEW C: VENDOR PAYABLES */}
          {partySubTab === "vendors" && (
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
              <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7] flex items-center justify-between">
                <div>
                  <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                    Vendor & Supplier Ledgers (Accounts Payable)
                  </h3>
                  <p className="text-[11px] text-[#71717A] mt-0.5">
                    Spare parts suppliers, refrigerant distributors, and equipment wholesalers.
                  </p>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                      <th className="py-2.5 px-4">Supplier / Vendor</th>
                      <th className="py-2.5 px-4 text-right">Total Purchases</th>
                      <th className="py-2.5 px-4 text-right">Total Disbursed</th>
                      <th className="py-2.5 px-4 text-right">Balance Payable</th>
                      <th className="py-2.5 px-4 text-center">Orders</th>
                      <th className="py-2.5 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {partiesData.vendors
                      .filter((v) => (v.name || "").toLowerCase().includes(partySearch.toLowerCase()) || (v.phone || "").includes(partySearch))
                      .map((vnd, idx) => (
                        <tr key={idx} className="hover:bg-[#FAFAFA] transition">
                          <td className="py-3 px-4 font-bold text-[#18181B]">{vnd.name}</td>
                          <td className="py-3 px-4 text-right font-mono text-[#71717A]">
                            {formatCurrency(vnd.totalPurchases)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-emerald-700">
                            {formatCurrency(vnd.totalPaid)}
                          </td>
                          <td className="py-3 px-4 text-right">
                            <span
                              className={`font-mono font-bold text-xs px-2 py-0.5 rounded-full ${
                                vnd.balanceDue > 0
                                  ? "bg-rose-50 text-rose-700 border border-rose-200"
                                  : "bg-emerald-50 text-emerald-700 border border-emerald-200"
                              }`}
                            >
                              {formatCurrency(vnd.balanceDue)}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-center font-mono text-xs">{vnd.ordersCount} POs</td>
                          <td className="py-3 px-4 text-right">
                            {canPostEntries && (
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedVendor(vnd);
                                  setVendorPayAmount(String(vnd.balanceDue));
                                  setShowVendorPayModal(true);
                                }}
                                className="px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg font-bold text-[11px] transition inline-flex items-center gap-1"
                              >
                                <DollarSign className="w-3 h-3" /> Disburse Payment
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          {/* ── FIELD SETTLEMENTS (hisaab sessions) ─────────────────────────────
              Jobs whose field work is finished, settled with the technician in
              one session: confirm the customer collection, clear the job's
              pending expense claims, and lock the job. Each row opens the Field
              Settlement modal (handleOpenSettlement → handleSubmitSettlement →
              POST /api/hisaab). Data: pendingSettlements from GET /api/hisaab,
              loaded with this tab and refreshed by refreshSettlementsQueue. */}
          <div className="bg-white rounded-xl border border-emerald-200 shadow-xs overflow-hidden ring-1 ring-emerald-100 mt-4">
            <div className="px-5 py-3.5 bg-[#ECFDF5] border-b border-emerald-200/80 flex flex-col lg:flex-row lg:items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                  <Scale className="w-4 h-4 text-emerald-700" />
                  Field Settlements — Jobs Awaiting Hisaab
                  <span className="text-[10px] font-bold text-emerald-900 bg-emerald-100 border border-emerald-300 px-2 py-0.5 rounded-full normal-case tracking-normal">
                    {pendingSettlements.length} awaiting ·{" "}
                    {formatCurrency(
                      pendingSettlements.reduce((s, job) => s + expectedJobCollection(job), 0)
                    )}{" "}
                    to collect
                  </span>
                </h3>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  Completed jobs waiting for their settlement session with the technician — confirm what the
                  customer paid, clear the job&apos;s pending claims, and lock the job, all in one sitting.
                </p>
              </div>
              <button
                type="button"
                onClick={refreshSettlementsQueue}
                className="h-8 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shrink-0"
              >
                <RefreshCw className="w-3.5 h-3.5 text-[#0D7A5F]" />
                Refresh
              </button>
            </div>

            {pendingSettlements.length === 0 ? (
              <div className="p-10 text-center space-y-1.5">
                <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto" />
                <p className="text-xs font-bold text-[#18181B]">No jobs awaiting settlement</p>
              </div>
            ) : (
              <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
                <table className="w-full min-w-[680px] text-left text-xs border-collapse">
                  <thead className="sticky top-0 z-10">
                    <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F9FAFB]">
                      <th className="py-2.5 px-3">Work Order</th>
                      <th className="py-2.5 px-3">Technician</th>
                      <th className="py-2.5 px-3">Customer</th>
                      <th className="py-2.5 px-3 text-right">Expected Collection</th>
                      <th className="py-2.5 px-3 text-right">Pending Claims</th>
                      <th className="py-2.5 px-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {pendingSettlements.map((job) => {
                      const claims = job.expenseClaims || [];
                      const claimsTotal = claims.reduce((s: number, c: any) => s + c.amount, 0);
                      const fieldReported = (job.hisaabSettlements || []).some(
                        (h: any) => h.status === "field_reported"
                      );
                      // Leftover-stock block (client rule 2026-12-02, owner
                      // masking request 2026-12-04): a job whose technician
                      // still holds unreturned stock must LOOK locked here —
                      // dimmed row + reason — instead of the accountant only
                      // finding out inside the session. The session itself
                      // stays openable (cash collection + stock return are
                      // recorded there); the modal locks the claim controls.
                      const jobStockBlocked = Boolean(job.stockClearance?.blocked);
                      const jobStockOutstanding = job.stockClearance?.outstanding || [];
                      return (
                        <tr
                          key={job.id}
                          className={
                            jobStockBlocked
                              ? "bg-rose-50/40 opacity-60 transition"
                              : "hover:bg-[#FAFAFA] transition"
                          }
                        >
                          <td className="py-2 px-3">
                            <span className="font-mono font-bold text-[#0D7A5F]">{job.jobNumber}</span>
                            {fieldReported && (
                              <span className="block mt-0.5">
                                <span className="inline-flex items-center gap-1 text-[9px] font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full">
                                  Field reported
                                </span>
                              </span>
                            )}
                            {jobStockBlocked && (
                              <span className="block mt-0.5">
                                <span
                                  className="inline-flex items-center gap-1 text-[9px] font-bold text-rose-800 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded-full"
                                  title={`Stock not returned to store — clearance locked: ${jobStockOutstanding
                                    .map((o: any) => `${o.description} (${o.qty})`)
                                    .join(", ")}`}
                                >
                                  <Lock className="w-2.5 h-2.5" /> Stock not returned — clearance locked
                                </span>
                              </span>
                            )}
                          </td>
                          <td className="py-2 px-3 font-semibold text-zinc-900 whitespace-nowrap">
                            {job.assignedTechnician?.name || "—"}
                          </td>
                          <td className="py-2 px-3 text-[#52525B]">{job.customer?.name || "—"}</td>
                          <td className="py-2 px-3 text-right font-mono font-bold text-zinc-900 text-sm whitespace-nowrap">
                            {job.isFoc ? (
                              <span className="font-sans text-[11px] font-bold text-[#71717A]">FOC — PKR 0</span>
                            ) : job.paymentCollectionMode === "office" ? (
                              <span className="font-sans text-[11px] font-bold text-[#71717A]">
                                Collected at office
                              </span>
                            ) : (
                              formatCurrency(expectedJobCollection(job))
                            )}
                          </td>
                          <td className="py-2 px-3 text-right whitespace-nowrap">
                            {claims.length > 0 ? (
                              <>
                                <span className="font-mono font-bold text-zinc-900">
                                  {formatCurrency(claimsTotal)}
                                </span>
                                <span className="block text-[10px] text-zinc-500">
                                  {claims.length} claim{claims.length === 1 ? "" : "s"} pending
                                </span>
                              </>
                            ) : (
                              <span className="text-[#A1A1AA] text-[10px] italic">None</span>
                            )}
                          </td>
                          <td className="py-2 px-3 text-right">
                            {canPostEntries ? (
                              <button
                                type="button"
                                onClick={() => handleOpenSettlement(job)}
                                className="px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg font-bold text-[11px] transition inline-flex items-center gap-1"
                              >
                                <Scale className="w-3 h-3" /> Open Clearance Session
                              </button>
                            ) : (
                              <span className="text-[11px] text-[#71717A] italic">View only</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}


      {/* ========================================================================= */}
      {/* TAB 4: EXPENSES & OUTFLOWS */}
      {/* ========================================================================= */}
      {activeTab === "expenses" && canGeneralLedger && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-[#18181B]">Company & Field Expenses Register</h3>
              <p className="text-xs text-[#71717A] mt-0.5">
                Every operating expense, tool purchase, vehicle fuel, and technician field reimbursement.
              </p>
            </div>
            {canPostEntries && (
              <button
                type="button"
                onClick={() => setShowAddExpenseModal(true)}
                className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs"
              >
                <Plus className="w-4 h-4" /> + Add Expense Voucher
              </button>
            )}
          </div>

          <div className="flex items-center justify-between gap-3 flex-wrap">
            <p className="text-[11px] text-[#71717A]">
              Showing latest {expensesMeta?.cappedAtPerSource ?? 50} field claims
              {expensesMeta ? ` of ${expensesMeta.totalFieldClaims}` : ""} and latest {expensesMeta?.cappedAtPerSource ?? 50} journal expenses
              {expensesMeta ? ` of ${expensesMeta.totalJournalExpenses}` : ""} — search filters this register; for older entries open the expense account’s ledger from the Chart of Accounts.
            </p>
            <input type="text" placeholder="Search voucher, payee, notes…" value={expenseSearch}
              onChange={(e) => setExpenseSearch(e.target.value)}
              className="bg-white px-3 py-1.5 text-xs rounded-lg border border-[#E4E4E7] w-full sm:w-64" />
          </div>
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                    <th className="py-2.5 px-4">Date</th>
                    <th className="py-2.5 px-4">Voucher / JV #</th>
                    <th className="py-2.5 px-4">Payee / Entity</th>
                    <th className="py-2.5 px-4">Account & Category</th>
                    <th className="py-2.5 px-4">Description / Notes</th>
                    <th className="py-2.5 px-4 text-right">Amount</th>
                    <th className="py-2.5 px-4 text-center">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {expenses.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-[#71717A]">
                        {tabLoading ? "Loading expenses…" : tabLoadError ? "Expenses could not be loaded — use Retry above." : "No expenses recorded yet."}
                      </td>
                    </tr>
                  ) : expenses.filter((exp) => {
                      const q = expenseSearch.trim().toLowerCase();
                      return !q || [exp.voucherNumber, exp.payee, exp.notes, exp.category].some((v) => String(v || "").toLowerCase().includes(q));
                    }).length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-[#71717A]">
                        No expenses match “{expenseSearch}” in the loaded list. <button type="button" className="font-bold text-[#0D7A5F]" onClick={() => setExpenseSearch("")}>Clear search</button>
                      </td>
                    </tr>
                  ) : (
                    expenses.filter((exp) => {
                      const q = expenseSearch.trim().toLowerCase();
                      return !q || [exp.voucherNumber, exp.payee, exp.notes, exp.category].some((v) => String(v || "").toLowerCase().includes(q));
                    }).map((exp) => (
                      <tr key={exp.id} className="hover:bg-[#FAFAFA] transition">
                        <td className="py-3 px-4 font-mono text-[#71717A] text-[11px]">
                          {formatDateTime(exp.date)}
                        </td>
                        <td className="py-3 px-4 font-mono font-bold text-[#18181B]">{exp.voucherNumber}</td>
                        <td className="py-3 px-4 font-medium text-[#18181B]">{exp.payee}</td>
                        <td className="py-3 px-4">
                          <span className="font-semibold text-[#18181B] block">{exp.category}</span>
                          <span className="text-[10px] text-[#71717A] font-mono">Code {exp.accountCode}</span>
                        </td>
                        <td className="py-3 px-4 text-[#52525B] max-w-xs">{exp.notes || "—"}</td>
                        <td className="py-3 px-4 text-right font-mono font-bold text-rose-600">
                          {formatCurrency(exp.amount)}
                        </td>
                        <td className="py-3 px-4 text-center">
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                            {exp.status}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 5: POINT OF SALE (POS) SALES REGISTER */}
      {/* ========================================================================= */}
      {activeTab === "pos" && !activeTabHiddenForAccountant && canPosRegister && (
        <div className="space-y-4">
          {/* POS Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
            <div className="p-4 bg-white rounded-xl border border-[#E4E4E7] shadow-xs">
              <span className="text-xs font-semibold text-[#71717A] block">Total POS Revenue</span>
              <span className="text-xl font-bold font-mono text-[#0D7A5F] block mt-1">
                {formatCurrency(posStats.totalRevenue)}
              </span>
              <span className="text-[10px] text-[#71717A]">{posStats.totalCount} counter transactions{posCappedAt ? ` — register below shows latest ${posCappedAt}` : ""}</span>
            </div>
            <div className="p-4 bg-white rounded-xl border border-[#E4E4E7] shadow-xs">
              <span className="text-xs font-semibold text-[#71717A] block">Cash on Hand Collected</span>
              <span className="text-xl font-bold font-mono text-[#18181B] block mt-1">
                {formatCurrency(posStats.cashSales)}
              </span>
              <span className="text-[10px] text-emerald-700">Debited to Account 11101</span>
            </div>
            <div className="p-4 bg-white rounded-xl border border-[#E4E4E7] shadow-xs">
              <span className="text-xs font-semibold text-[#71717A] block">POS Card / Bank Receipts</span>
              <span className="text-xl font-bold font-mono text-[#18181B] block mt-1">
                {formatCurrency(posStats.cardSales)}
              </span>
              <span className="text-[10px] text-emerald-700">Debited to Operating Bank</span>
            </div>
            <div className="p-4 bg-white rounded-xl border border-[#E4E4E7] shadow-xs">
              <span className="text-xs font-semibold text-[#71717A] block">Automatic Postings</span>
              <span className="text-xl font-bold text-emerald-700 flex items-center gap-1.5 mt-1">
                <CheckCircle2 className="w-5 h-5" /> 100% Synced
              </span>
              <span className="text-[10px] text-[#71717A]">Auto COGS & Inventory offset</span>
            </div>
          </div>

          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                  <ShoppingBag className="w-4 h-4 text-[#0D7A5F]" />
                  Over-the-Counter POS Sales Register & Terminal
                </h3>
                <p className="text-[11px] text-[#71717A]">
                  Full-featured countertop point of sale with barcode scanning, cash drawer shift sessions, and thermal receipts.
                </p>
              </div>

              <a
                href="/pos"
                className="px-4 py-2 rounded-xl bg-[#0D7A5F] hover:bg-[#0A634D] text-white font-bold text-xs shadow-xs transition inline-flex items-center gap-2 self-start sm:self-auto"
              >
                <ShoppingBag className="w-4 h-4" />
                Launch Full POS Terminal
                <ArrowUpRight className="w-3.5 h-3.5" />
              </a>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                    <th className="py-2.5 px-4">Receipt #</th>
                    <th className="py-2.5 px-4">Date</th>
                    <th className="py-2.5 px-4">Items Sold</th>
                    <th className="py-2.5 px-4 text-center">Payment Method</th>
                    <th className="py-2.5 px-4 text-right">Total Amount</th>
                    <th className="py-2.5 px-4 text-center">Journal Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {posSales.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-[#71717A]">
                        No POS counter sales logged yet.
                      </td>
                    </tr>
                  ) : (
                    posSales.map((sale) => (
                      <tr key={sale.id} className="hover:bg-[#FAFAFA] transition">
                        <td className="py-3 px-4 font-mono font-bold text-[#0D7A5F]">{sale.saleNumber}</td>
                        <td className="py-3 px-4 font-mono text-[#71717A] text-[11px]">
                          {formatDateTime(sale.createdAt)}
                        </td>
                        <td className="py-3 px-4">
                          <div className="space-y-0.5">
                            {sale.items?.map((it: any, i: number) => (
                              <div key={i} className="text-[11px]">
                                <span className="font-semibold text-[#18181B]">
                                  {it.quantity}x {it.product?.name}
                                </span>{" "}
                                <span className="text-[#71717A]">@ {formatCurrency(it.unitPrice)}</span>
                              </div>
                            ))}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-center">
                          <span className="capitalize px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#F4F4F5] text-[#18181B] border border-[#E4E4E7]">
                            {sale.paymentMethod}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-bold text-[#18181B]">
                          {formatCurrency(sale.totalAmount)}
                        </td>
                        <td className="py-3 px-4 text-center">
                          <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                            ✓ Balanced Posted
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* ========================================================================= */}
      {/* TAB 5.5: CASHBOOK (CASH & BANK BOOK) */}
      {/* ========================================================================= */}
      {activeTab === "cashbook" && canFinancialReports && (
        <div className="space-y-6 animate-in fade-in">
          {/* Cashbook Header & Controls */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#E4E4E7]">
              <div>
                <div className="flex items-center gap-2">
                  <div className="w-7 h-7 rounded-lg bg-emerald-50 text-[#0D7A5F] flex items-center justify-center">
                    <Wallet className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                      Cash & Bank Book Register
                    </h3>
                    <p className="text-[11px] text-[#71717A]">
                      Real-time chronological record of all cash collections, bank receipts, field disbursements, and running liquidity.
                    </p>
                  </div>
                </div>
              </div>

              {canPostEntries && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => openCashForm("receipt")}
                    className="px-3 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-[#0D7A5F] border border-emerald-200 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition shadow-2xs"
                  >
                    <ArrowDownLeft className="w-3.5 h-3.5 text-emerald-700" />
                    + Cash Receipt
                  </button>
                  <button
                    type="button"
                    onClick={() => openCashForm("payment")}
                    className="px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition shadow-2xs"
                  >
                    <ArrowUpRight className="w-3.5 h-3.5 text-rose-700" />
                    + Cash Payment
                  </button>
                  <button
                    type="button"
                    onClick={() => openCashForm("transfer")}
                    className="px-3 py-1.5 bg-[#F4F4F5] hover:bg-[#E4E4E7] text-[#18181B] border border-[#D4D4D8] rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition shadow-2xs"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5 text-[#52525B]" />
                    Transfer
                  </button>
                </div>
              )}
            </div>

            {/* Cashbook Summary KPI Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-3 bg-[#F9FAFB] rounded-xl border border-[#EDEDED]">
                <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider block">
                  Total Cash Inflows (Receipts)
                </span>
                <span className="font-mono text-base font-extrabold text-[#0D7A5F] block mt-1">
                  +{formatCurrency(cashbookSummary.totalReceipts)}
                </span>
                <span className="text-[10px] text-[#71717A] block mt-0.5">Collections & Counter Sales</span>
              </div>

              <div className="p-3 bg-[#F9FAFB] rounded-xl border border-[#EDEDED]">
                <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider block">
                  Total Cash Outflows (Payments)
                </span>
                <span className="font-mono text-base font-extrabold text-rose-700 block mt-1">
                  -{formatCurrency(cashbookSummary.totalPayments)}
                </span>
                <span className="text-[10px] text-[#71717A] block mt-0.5">Expenses & Vendor Payouts</span>
              </div>

              <div className="p-3 bg-emerald-50 rounded-xl border border-emerald-200">
                <span className="text-[10px] uppercase font-bold text-[#065F46] tracking-wider block">
                  Net Closing Cash on Hand
                </span>
                <span className="font-mono text-base font-extrabold text-[#0D7A5F] block mt-1">
                  {formatCurrency(cashbookSummary.netClosingBalance)}
                </span>
                <span className="text-[10px] text-[#065F46] block mt-0.5 font-medium">Reconciled Ledger Balance</span>
              </div>

              <div className="p-3 bg-white rounded-xl border border-[#EDEDED]">
                <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider block">
                  Active Vouchers Logged
                </span>
                <span className="font-mono text-base font-extrabold text-[#18181B] block mt-1">
                  {cashbookSummary.totalTransactions || cashbookEntries.length}
                </span>
                <span className="text-[10px] text-[#71717A] block mt-0.5">Double-entry cash postings</span>
              </div>
            </div>

            {/* Filter Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {/* Account Filter */}
                <select
                  value={cashbookFilterAccount}
                  onChange={(e) => setCashbookFilterAccount(e.target.value)}
                  className="bg-[#F4F4F5] border border-[#EDEDED] rounded-lg px-2.5 py-1.5 text-xs font-semibold text-[#18181B] focus:bg-white focus:outline-none"
                >
                  <option value="ALL">All Cash & Bank Accounts</option>
                  {cashAccounts.map((acc) => (
                    <option key={acc.code} value={acc.code}>
                      {acc.code} — {acc.name}
                    </option>
                  ))}
                </select>

                {/* Period Chips */}
                <div className="inline-flex rounded-lg border border-[#EDEDED] p-0.5 bg-[#F4F4F5]">
                  {(["all", "today", "7d", "month"] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setCashbookPeriod(p)}
                      className={cn(
                        "px-2.5 py-1 text-[11px] font-bold rounded-md capitalize transition",
                        cashbookPeriod === p
                          ? "bg-white text-[#18181B] shadow-2xs"
                          : "text-[#71717A] hover:text-[#18181B]"
                      )}
                    >
                      {p === "7d" ? "7 Days" : p === "month" ? "This Month" : p}
                    </button>
                  ))}
                </div>
              </div>

              {/* Search Bar */}
              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[#71717A]" />
                <input
                  type="text"
                  placeholder="Search voucher, memo, contra..."
                  value={cashbookSearch}
                  onChange={(e) => setCashbookSearch(e.target.value)}
                  className="w-full bg-[#F4F4F5] pl-8 pr-3 py-1.5 text-xs rounded-lg border border-[#EDEDED] focus:bg-white focus:border-[#0D7A5F] focus:outline-none font-medium"
                />
              </div>
            </div>
          </div>

          {/* Cashbook Ledger Table */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-[#E4E4E7] text-[10px] font-bold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                    <th className="py-2.5 px-4">Date & Time</th>
                    <th className="py-2.5 px-3">Voucher Ref</th>
                    <th className="py-2.5 px-3">Cash/Bank A/C</th>
                    <th className="py-2.5 px-4">Particulars / Contra Account & Narration</th>
                    <th className="py-2.5 px-4 text-right">Receipt (Dr +)</th>
                    <th className="py-2.5 px-4 text-right">Payment (Cr -)</th>
                    <th className="py-2.5 px-4 text-right">Running Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {cashbookLoading ? (
                    <tr>
                      <td colSpan={7} className="py-12 text-center text-xs text-[#71717A]">
                        <div className="inline-flex items-center gap-2">
                          <div className="w-4 h-4 border-2 border-[#0D7A5F] border-t-transparent rounded-full animate-spin" />
                          Loading Cashbook entries...
                        </div>
                      </td>
                    </tr>
                  ) : cashbookEntries.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-12 text-center text-xs text-[#71717A]">
                        {tabLoadError ? "Cashbook could not be loaded — use Retry above." : "No cash transactions recorded for the selected period."}
                      </td>
                    </tr>
                  ) : cashbookSearch.trim() && cashbookFiltered.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-12 text-center text-xs text-[#71717A]">
                        No cashbook entries match “{cashbookSearch}” in the selected account/period. <button type="button" className="font-bold text-[#0D7A5F]" onClick={() => setCashbookSearch("")}>Clear search</button>
                      </td>
                    </tr>
                  ) : (
                    cashbookPageRows.map((entry) => (
                        <tr key={entry.id} className="hover:bg-[#F9FAFB] transition">
                          <td className="py-2.5 px-4 font-mono text-[11px] text-[#52525B]">
                            {formatDateTime(entry.date)}
                          </td>
                          <td className="py-2.5 px-3">
                            <span className="font-mono font-bold text-[10px] bg-[#F4F4F5] px-1.5 py-0.5 rounded border border-[#EDEDED] text-[#18181B]">
                              {entry.voucherRef}
                            </span>
                          </td>
                          <td className="py-2.5 px-3">
                            <span className="font-mono text-xs font-semibold text-[#18181B] block">
                              {entry.cashAccount?.code}
                            </span>
                            <span className="text-[10px] text-[#71717A] block truncate max-w-[140px]">
                              {entry.cashAccount?.name}
                            </span>
                          </td>
                          <td className="py-2.5 px-4">
                            <p className="font-medium text-[#18181B] text-xs">
                              {entry.memo}
                            </p>
                            <p className="text-[10px] text-[#71717A] mt-0.5 font-mono">
                              Contra: {entry.contraAccount}
                            </p>
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono font-bold">
                            {entry.receiptAmount > 0 ? (
                              <span className="text-[#0D7A5F]">
                                +{formatCurrency(entry.receiptAmount)}
                              </span>
                            ) : (
                              <span className="text-[#D4D4D8]">—</span>
                            )}
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono font-bold">
                            {entry.paymentAmount > 0 ? (
                              <span className="text-rose-700">
                                -{formatCurrency(entry.paymentAmount)}
                              </span>
                            ) : (
                              <span className="text-[#D4D4D8]">—</span>
                            )}
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono font-bold text-[#18181B]">
                            {formatCurrency(entry.runningBalance)}
                          </td>
                        </tr>
                      ))
                  )}
                </tbody>
              </table>
            </div>
            {cashbookFiltered.length > CASHBOOK_PAGE_SIZE && (
              <div className="flex items-center justify-between gap-3 px-4 py-3 border-t border-[#E4E4E7] text-xs">
                <span className="text-[#71717A]">
                  Showing {cashbookSafePage * CASHBOOK_PAGE_SIZE + 1}–{Math.min(cashbookFiltered.length, cashbookSafePage * CASHBOOK_PAGE_SIZE + CASHBOOK_PAGE_SIZE)} of {cashbookFiltered.length} entries
                </span>
                <div className="flex items-center gap-2">
                  <button type="button" disabled={cashbookSafePage === 0} onClick={() => setCashbookPage(cashbookSafePage - 1)} className="px-3 py-1.5 rounded-lg border border-[#D4D4D8] font-bold disabled:opacity-40">Previous</button>
                  <span className="font-mono font-bold">Page {cashbookSafePage + 1} / {cashbookPageCount}</span>
                  <button type="button" disabled={cashbookSafePage >= cashbookPageCount - 1} onClick={() => setCashbookPage(cashbookSafePage + 1)} className="px-3 py-1.5 rounded-lg border border-[#D4D4D8] font-bold disabled:opacity-40">Next</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 6: CHART OF ACCOUNTS (COA) — LEVEL 1 TO LEVEL 4 (TREE & TABULAR)      */}
      {/* ========================================================================= */}
      {activeTab === "chart" && (canManageChart || canFinancialReports) && (
        <div className="space-y-4 animate-in fade-in">
          {/* Header & View Mode Switcher */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 space-y-4">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-3 border-b border-[#E4E4E7]">
              <div>
                <div className="flex items-center gap-2">
                  <div className="w-7 h-7 rounded-lg bg-emerald-50 text-[#0D7A5F] flex items-center justify-center">
                    <BookOpen className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                      Chart of Accounts (COA) — 4-Level Accounting Hierarchy
                    </h3>
                    <p className="text-[11px] text-[#71717A]">
                      Tree-like hierarchy from broad financial elements down to granular Level 4 posting ledgers with automated reporting roll-up.
                    </p>
                  </div>
                </div>
              </div>

              {/* View Switcher & Actions */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-xl border border-[#EDEDED] p-1 bg-[#F4F4F5]">
                  <button
                    type="button"
                    onClick={() => setCoaViewMode("tree")}
                    className={cn(
                      "px-3 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition",
                      coaViewMode === "tree"
                        ? "bg-white text-[#0D7A5F] shadow-xs"
                        : "text-[#71717A] hover:text-[#18181B]"
                    )}
                  >
                    <FolderTree className="w-3.5 h-3.5" />
                    Tree View
                  </button>
                  <button
                    type="button"
                    onClick={() => setCoaViewMode("table")}
                    className={cn(
                      "px-3 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition",
                      coaViewMode === "table"
                        ? "bg-white text-[#0D7A5F] shadow-xs"
                        : "text-[#71717A] hover:text-[#18181B]"
                    )}
                  >
                    <TableIcon className="w-3.5 h-3.5" />
                    Tabular View
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  {canManageChart && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedAccountToEdit(null);
                          setCoaModalMode("create");
                          setShowCoaModal(true);
                        }}
                        className="px-3 py-1.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        New Account
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCoaModalMode("import");
                          setShowCoaModal(true);
                        }}
                        className="px-2.5 py-1.5 rounded-lg border border-[#EDEDED] hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        Import CSV
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={handleExportCoaCsv}
                    className="px-2.5 py-1.5 rounded-lg border border-[#EDEDED] hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Export CSV
                  </button>
                </div>
              </div>
            </div>

            {/* 4-Level Architecture Explainer Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              <div className="p-2.5 rounded-xl bg-blue-50/70 border border-blue-200 text-xs">
                <div className="flex items-center justify-between font-bold text-blue-950 mb-0.5">
                  <span className="flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-blue-600" />
                    Level 1 (Category)
                  </span>
                  <span className="text-[9px] uppercase font-mono px-1.5 py-0.2 rounded bg-blue-200/80 text-blue-900">
                    Header
                  </span>
                </div>
                <p className="text-[11px] text-blue-900 leading-snug">
                  Main elements: Assets, Liabilities, Equity, Revenue, Expenses. Summary roll-up container.
                </p>
              </div>

              <div className="p-2.5 rounded-xl bg-purple-50/70 border border-purple-200 text-xs">
                <div className="flex items-center justify-between font-bold text-purple-950 mb-0.5">
                  <span className="flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-purple-600" />
                    Level 2 (Type)
                  </span>
                  <span className="text-[9px] uppercase font-mono px-1.5 py-0.2 rounded bg-purple-200/80 text-purple-900">
                    Sub-Group
                  </span>
                </div>
                <p className="text-[11px] text-purple-900 leading-snug">
                  Sub-groupings: Current Assets vs Fixed Assets, Operating Expenses vs Field Fleet.
                </p>
              </div>

              <div className="p-2.5 rounded-xl bg-amber-50/70 border border-amber-200 text-xs">
                <div className="flex items-center justify-between font-bold text-amber-950 mb-0.5">
                  <span className="flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-amber-600" />
                    Level 3 (Sub-Type)
                  </span>
                  <span className="text-[9px] uppercase font-mono px-1.5 py-0.2 rounded bg-amber-200/80 text-amber-900">
                    Parent Group
                  </span>
                </div>
                <p className="text-[11px] text-amber-900 leading-snug">
                  Specific control parent: Bank Accounts, Trade Receivables, Utilities & Office Costs.
                </p>
              </div>

              <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 text-xs shadow-2xs">
                <div className="flex items-center justify-between font-bold text-emerald-950 mb-0.5">
                  <span className="flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-emerald-600" />
                    Level 4 (Transactional)
                  </span>
                  <span className="text-[9px] uppercase font-mono px-1.5 py-0.2 rounded bg-emerald-200 text-[#065F46] font-bold">
                    ✓ Posting Ready
                  </span>
                </div>
                <p className="text-[11px] text-emerald-900 leading-snug font-medium">
                  Active ledgers (Printer Ink, Meezan Bank, Drawer). Real-time double-entry posting target.
                </p>
              </div>
            </div>

            {/* Abnormal Negative Balances Alert Banner */}
            {accounts.some((a: any) => a.level >= 4 && a.balance < 0) && (
              <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl flex items-center justify-between gap-4 animate-in fade-in">
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-amber-100 text-amber-800 flex items-center justify-center shrink-0">
                    <AlertTriangle className="w-4 h-4" />
                  </div>
                  <div>
                    <h4 className="text-xs font-bold text-amber-900">
                      Unfunded Ledger Balances Detected
                    </h4>
                    <p className="text-[11px] text-amber-800 mt-0.5">
                      These posting accounts have an unusual (negative) balance — usually opening balances were not entered, or a payment was posted before its bill or deposit:{" "}
                      <strong>
                        {accounts
                          .filter((a: any) => a.level >= 4 && a.balance < 0)
                          .slice(0, 6)
                          .map((a: any) => `${a.code} ${a.name} (${formatCurrency(a.balance)})`)
                          .join(" · ")}
                        {accounts.filter((a: any) => a.level >= 4 && a.balance < 0).length > 6
                          ? ` · +${accounts.filter((a: any) => a.level >= 4 && a.balance < 0).length - 6} more`
                          : ""}
                      </strong>
                    </p>
                  </div>
                </div>
                <span className="text-[11px] font-semibold text-amber-900 whitespace-nowrap">
                  Fix with Setup &gt; Opening Balances or a manual journal
                </span>
              </div>
            )}

            {/* Tree View Controls */}
            {coaViewMode === "tree" ? (
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={expandAllTreeNodes}
                    className="px-2.5 py-1 text-xs font-semibold bg-[#F4F4F5] hover:bg-[#E4E4E7] text-[#18181B] rounded-lg transition"
                  >
                    + Expand All
                  </button>
                  <button
                    type="button"
                    onClick={collapseAllTreeNodes}
                    className="px-2.5 py-1 text-xs font-semibold bg-[#F4F4F5] hover:bg-[#E4E4E7] text-[#18181B] rounded-lg transition"
                  >
                    - Collapse All
                  </button>

                  <div className="hidden lg:flex items-center gap-2 ml-3 text-[10px] font-mono">
                    <span className="px-2 py-0.5 rounded bg-blue-100 text-blue-900 border border-blue-200">
                      L1 · Category
                    </span>
                    <span className="px-2 py-0.5 rounded bg-purple-100 text-purple-900 border border-purple-200">
                      L2 · Type
                    </span>
                    <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-200">
                      L3 · Sub-Type / Parent
                    </span>
                    <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-900 border border-emerald-200 font-bold">
                      L4 · Transactional (Posting Ready)
                    </span>
                  </div>
                </div>

                <div className="relative w-full sm:w-64">
                  <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[#71717A]" />
                  <input
                    type="text"
                    placeholder="Search accounts in tree..."
                    value={coaSearch}
                    onChange={(e) => setCoaSearch(e.target.value)}
                    className="w-full bg-[#F4F4F5] pl-8 pr-3 py-1.5 text-xs rounded-lg border border-[#EDEDED] focus:bg-white focus:border-[#0D7A5F] focus:outline-none font-medium"
                  />
                </div>
              </div>
            ) : (
              /* Tabular View Controls */
              <div className="flex flex-wrap items-center justify-between gap-3 pt-3">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {/* Level Filter */}
                  <select
                    value={coaLevelFilter}
                    onChange={(e) => setCoaLevelFilter(e.target.value as any)}
                    className="bg-[#F4F4F5] border border-[#EDEDED] rounded-lg px-2.5 py-1.5 text-xs font-semibold text-[#18181B] focus:bg-white focus:outline-none"
                  >
                    <option value="ALL">All Hierarchy Levels (L1-L4)</option>
                    <option value="1">Level 1: Main Heads</option>
                    <option value="2">Level 2: Groups</option>
                    <option value="3">Level 3: Control Accounts</option>
                    <option value="4">Level 4: Posting Ledgers</option>
                  </select>

                  {/* Classification Filter */}
                  <select
                    value={coaTypeFilter}
                    onChange={(e) => setCoaTypeFilter(e.target.value)}
                    className="bg-[#F4F4F5] border border-[#EDEDED] rounded-lg px-2.5 py-1.5 text-xs font-semibold text-[#18181B] focus:bg-white focus:outline-none"
                  >
                    <option value="ALL">All Classifications</option>
                    <option value="asset">Assets</option>
                    <option value="liability">Liabilities</option>
                    <option value="equity">Equity</option>
                    <option value="revenue">Revenue</option>
                    <option value="expense">Expenses</option>
                    <option value="contra_revenue">Contra-Revenue</option>
                    <option value="contra_asset">Contra-Asset</option>
                    <option value="contra_expense">Contra-Expense</option>
                  </select>
                </div>

                <div className="relative w-full sm:w-64">
                  <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[#71717A]" />
                  <input
                    type="text"
                    placeholder="Search code or account title..."
                    value={coaSearch}
                    onChange={(e) => setCoaSearch(e.target.value)}
                    className="w-full bg-[#F4F4F5] pl-8 pr-3 py-1.5 text-xs rounded-lg border border-[#EDEDED] focus:bg-white focus:border-[#0D7A5F] focus:outline-none font-medium"
                  />
                </div>
              </div>
            )}
          </div>

          {/* VIEW MODE 1: TREE VIEW */}
          {coaViewMode === "tree" && (
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
              <div className="px-5 py-3 bg-[#F4F4F5] border-b border-[#E4E4E7] flex items-center justify-between text-[11px] font-bold text-[#71717A] uppercase tracking-wider">
                <span>Account Hierarchy & Code</span>
                <span>Rolled-up Balance & Actions</span>
              </div>

              <div className="divide-y divide-[#EDEDED]">
                {coaTree.length === 0 ? (
                  <div className="p-12 text-center text-xs text-[#71717A]">
                    <div className="inline-flex items-center gap-2">
                      <div className="w-4 h-4 border-2 border-[#0D7A5F] border-t-transparent rounded-full animate-spin" />
                      Building Chart of Accounts hierarchy...
                    </div>
                  </div>
                ) : (
                  coaTree.map((rootNode) => {
                    const renderNode = (node: any): React.ReactNode => {
                      const isExpanded = expandedTreeNodes.has(node.code);
                      const hasChildren = node.children && node.children.length > 0;

                      const matchesSearch =
                        !coaSearch.trim() ||
                        node.code.toLowerCase().includes(coaSearch.toLowerCase().trim()) ||
                        (node.name || "").toLowerCase().includes(coaSearch.toLowerCase().trim());

                      const hasMatchingDescendant = (n: any): boolean => {
                        if (!coaSearch.trim()) return true;
                        if (
                          n.code.toLowerCase().includes(coaSearch.toLowerCase().trim()) ||
                          (n.name || "").toLowerCase().includes(coaSearch.toLowerCase().trim())
                        ) {
                          return true;
                        }
                        return n.children?.some((c: any) => hasMatchingDescendant(c)) || false;
                      };

                      if (!hasMatchingDescendant(node)) return null;

                      const levelColors: Record<number, { bg: string; border: string; badge: string; label: string }> = {
                        1: {
                          bg: "bg-[#F4F4F5] font-bold text-[#18181B]",
                          border: "border-l-4 border-l-blue-600",
                          badge: "bg-blue-100 text-blue-900 border-blue-200",
                          label: "L1 · Category",
                        },
                        2: {
                          bg: "bg-[#FAFAFA] font-semibold text-[#27272A]",
                          border: "border-l-4 border-l-purple-500",
                          badge: "bg-purple-100 text-purple-900 border-purple-200",
                          label: "L2 · Type",
                        },
                        3: {
                          bg: "bg-white font-medium text-[#3F3F46]",
                          border: "border-l-4 border-l-amber-500",
                          badge: "bg-amber-100 text-amber-900 border-amber-200",
                          label: "L3 · Sub-Type / Parent",
                        },
                        4: {
                          bg: "bg-[#F9FAFB]/60 hover:bg-emerald-50/50 text-[#18181B]",
                          border: "border-l-4 border-l-emerald-600",
                          badge: "bg-emerald-100 text-emerald-900 border-emerald-200 font-bold",
                          label: "L4 · Transactional (Data-Entry Ready)",
                        },
                      };

                      const style = levelColors[node.level] || levelColors[4];
                      const indentPadding =
                        node.level === 1 ? "pl-3" : node.level === 2 ? "pl-8" : node.level === 3 ? "pl-14" : "pl-20";

                      return (
                        <div key={node.code} className="border-b border-[#EDEDED] last:border-b-0 animate-in fade-in duration-100">
                          <div
                            className={cn(
                              "flex items-center justify-between text-xs transition pr-4 py-2.5",
                              style.bg,
                              style.border,
                              indentPadding
                            )}
                          >
                            <div className="flex items-center gap-2.5 flex-1 min-w-0">
                              {hasChildren ? (
                                <button
                                  type="button"
                                  onClick={() => toggleTreeNode(node.code)}
                                  className="p-1 hover:bg-[#E4E4E7] rounded text-[#71717A] transition"
                                  title={isExpanded ? "Collapse" : "Expand"}
                                >
                                  {isExpanded ? (
                                    <ChevronDown className="w-3.5 h-3.5" />
                                  ) : (
                                    <ChevronRight className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              ) : (
                                <div className="w-5 h-5 flex items-center justify-center">
                                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-600" />
                                </div>
                              )}

                              <span className="font-mono font-bold text-[11px] text-[#18181B] bg-white border border-[#EDEDED] px-2 py-0.5 rounded shadow-2xs">
                                {node.code}
                              </span>

                              <span className="truncate font-medium text-[#18181B]">{node.name}</span>

                              <span
                                className={cn(
                                  "text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded border font-mono shrink-0",
                                  style.badge
                                )}
                              >
                                {style.label}
                              </span>

                              <span className="text-[10px] text-[#71717A] capitalize font-medium hidden md:inline">
                                ({node.type})
                              </span>
                            </div>

                            <div className="flex items-center gap-4 text-right shrink-0">
                              {node.balance < 0 ? (
                                <div className="text-right">
                                  <span className="font-mono font-bold text-xs text-rose-600 block">
                                    ({formatCurrency(Math.abs(node.balance))})
                                  </span>
                                  <span className="text-[9px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 px-1 py-0.2 rounded inline-block">
                                    {node.type === "asset" ? "Overdrawn / Unfunded" : "Abnormal Debit"}
                                  </span>
                                </div>
                              ) : (
                                <span className="font-mono font-bold text-xs text-[#18181B]">
                                  {formatCurrency(node.balance)}
                                </span>
                              )}

                              {canManageChart && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedAccountToEdit(node);
                                    setCoaModalMode("edit");
                                    setShowCoaModal(true);
                                  }}
                                  className="text-[11px] font-bold text-[#18181B] hover:underline inline-flex items-center gap-0.5 px-2 py-1 bg-white rounded border border-[#E4E4E7] hover:bg-[#F4F4F5] transition"
                                >
                                  Edit
                                </button>
                              )}
                              {node.level === 4 ? (
                                <button
                                  type="button"
                                  onClick={() => handleOpenAccountDrilldown(node)}
                                  className="text-[11px] font-bold text-[#0D7A5F] hover:underline inline-flex items-center gap-0.5 px-2 py-1 bg-white rounded border border-emerald-200 hover:bg-emerald-50 transition"
                                >
                                  Inspect <ChevronRight className="w-3 h-3" />
                                </button>
                              ) : (
                                <span className="text-[10px] text-[#A1A1AA] w-16 text-right font-mono">
                                  Rollup
                                </span>
                              )}
                            </div>
                          </div>

                          {hasChildren && (isExpanded || Boolean(coaSearch.trim())) && (
                            <div>
                              {node.children.map((child: any) => renderNode(child))}
                            </div>
                          )}
                        </div>
                      );
                    };

                    return renderNode(rootNode);
                  })
                )}
              </div>
            </div>
          )}

          {/* VIEW MODE 2: TABULAR VIEW */}
          {coaViewMode === "table" && (
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                      <th className="py-2.5 px-4">Account Code</th>
                      <th className="py-2.5 px-4">Account Name</th>
                      <th className="py-2.5 px-3 text-center">Level & Role</th>
                      <th className="py-2.5 px-3">Parent Group</th>
                      <th className="py-2.5 px-3">Classification</th>
                      <th className="py-2.5 px-4 text-right">Journal Lines</th>
                      <th className="py-2.5 px-4 text-right">Balance</th>
                      <th className="py-2.5 px-4 text-right">Posting / Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {coaFlat.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="py-8 text-center text-[#71717A]">
                          Loading tabular chart of accounts...
                        </td>
                      </tr>
                    ) : (
                      coaFlat
                        .filter((acc) => {
                          if (coaLevelFilter !== "ALL" && String(acc.level) !== coaLevelFilter) {
                            return false;
                          }
                          if (coaTypeFilter !== "ALL" && acc.type !== coaTypeFilter) {
                            return false;
                          }
                          if (coaSearch.trim()) {
                            const query = coaSearch.toLowerCase().trim();
                            return (
                              acc.code.toLowerCase().includes(query) ||
                              (acc.name || "").toLowerCase().includes(query)
                            );
                          }
                          return true;
                        })
                        .map((acc) => {
                          const levelBadge =
                            acc.level === 1
                              ? { badge: "bg-blue-100 text-blue-900 border-blue-200", label: "L1 · Category" }
                              : acc.level === 2
                              ? { badge: "bg-purple-100 text-purple-900 border-purple-200", label: "L2 · Type" }
                              : acc.level === 3
                              ? { badge: "bg-amber-100 text-amber-900 border-amber-200", label: "L3 · Sub-Type" }
                              : { badge: "bg-emerald-100 text-emerald-900 border-emerald-200 font-bold", label: "L4 · Transactional" };

                          return (
                            <tr
                              key={acc.code}
                              className={cn(
                                "hover:bg-[#F9FAFB] transition",
                                acc.level === 1
                                  ? "bg-[#FAFAFA] font-bold"
                                  : acc.level === 2
                                  ? "font-semibold"
                                  : ""
                              )}
                            >
                              <td className="py-2.5 px-4 font-mono font-bold text-[#18181B]">
                                {acc.code}
                              </td>
                              <td className="py-2.5 px-4 text-[#18181B]">
                                <span
                                  style={{
                                    paddingLeft: `${(acc.level - 1) * 16}px`,
                                  }}
                                  className="inline-flex items-center gap-1.5"
                                >
                                  {acc.level > 1 && (
                                    <span className="text-[#A1A1AA] font-mono text-[10px]">
                                      └──
                                    </span>
                                  )}
                                  {acc.name}
                                </span>
                              </td>
                              <td className="py-2.5 px-3 text-center">
                                <span
                                  className={cn(
                                    "px-2 py-0.5 rounded text-[10px] font-mono border whitespace-nowrap",
                                    levelBadge.badge
                                  )}
                                >
                                  {levelBadge.label}
                                </span>
                              </td>
                              <td className="py-2.5 px-3 font-mono text-[11px] text-[#71717A]">
                                {acc.parentCode || "—"}
                              </td>
                              <td className="py-2.5 px-3 capitalize text-[#71717A]">
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#F4F4F5] text-[#3F3F46] border border-[#E4E4E7]">
                                  {acc.type}
                                </span>
                              </td>
                              <td className="py-2.5 px-4 text-right font-mono text-[#71717A]">
                                {acc.entriesCount || 0}
                              </td>
                              <td className="py-2.5 px-4 text-right">
                                {acc.balance < 0 ? (
                                  <div>
                                    <span className="font-mono font-bold text-xs text-rose-600 block">
                                      ({formatCurrency(Math.abs(acc.balance))})
                                    </span>
                                    <span className="text-[9px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 px-1 py-0.2 rounded inline-block">
                                      {acc.type === "asset" ? "Overdrawn" : "Abnormal"}
                                    </span>
                                  </div>
                                ) : (
                                  <span className="font-mono font-bold text-xs text-[#18181B]">
                                    {formatCurrency(acc.balance)}
                                  </span>
                                )}
                              </td>
                              <td className="py-2.5 px-4 text-right">
                                {canManageChart && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setSelectedAccountToEdit(acc);
                                      setCoaModalMode("edit");
                                      setShowCoaModal(true);
                                    }}
                                    className="text-[#18181B] hover:underline font-bold text-[11px] inline-flex items-center gap-1 px-2 py-0.5 bg-white rounded border border-[#E4E4E7] hover:bg-[#F4F4F5] transition mr-1.5"
                                  >
                                    Edit
                                  </button>
                                )}
                                {acc.level === 4 ? (
                                  <button
                                    type="button"
                                    onClick={() => handleOpenAccountDrilldown(acc)}
                                    className="text-[#0D7A5F] hover:underline font-bold text-[11px] inline-flex items-center gap-1 px-2 py-0.5 bg-emerald-50 rounded border border-emerald-200 hover:bg-emerald-100 transition"
                                  >
                                    Data-Entry Ready <ChevronRight className="w-3 h-3" />
                                  </button>
                                ) : (
                                  <span className="text-[10px] text-[#A1A1AA] font-mono px-2 py-0.5 rounded bg-[#F4F4F5]">
                                    Summary Rollup
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 7: GENERAL JOURNAL & MANUAL BALANCED POSTINGS */}
      {/* ========================================================================= */}
      {activeTab === "journal" && canFinancialReports && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-[#18181B]">General Voucher Entries Log</h3>
              <p className="text-xs text-[#71717A] mt-0.5">
                Strictly enforced mathematical parity: sum(debit) == sum(credit) for every voucher.
              </p>
            </div>
            {canPostEntries && (
              <button
                type="button"
                onClick={() => {
                  setManualDate(pktDateString());
                  setShowManualJournalModal(true);
                  fetch("/api/accounts?view=party_options")
                    .then((r) => r.json())
                    .then((d) => {
                      if (d && d.success) {
                        setPartyOptions({
                          customers: d.customers || [],
                          vendors: d.vendors || [],
                          technicians: d.technicians || [],
                          careOf: d.careOf || [],
                        });
                      }
                    })
                    .catch(() => {});
                }}
                className="px-4 py-2 bg-[#18181B] hover:bg-black text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs"
              >
                <Plus className="w-4 h-4" /> + New General Voucher
              </button>
            )}
          </div>

          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-3 flex flex-wrap items-center gap-2 text-xs">
            <input type="text" placeholder="Search JV / RV voucher no., memo, ref…"
              value={journalSearch} onChange={(e) => { setJournalSearch(e.target.value); setJournalLimit(100); }}
              className="flex-1 min-w-[200px] bg-[#F4F4F5] px-3 py-1.5 rounded-lg border border-[#EDEDED] focus:bg-white" />
            <select value={journalStatus} onChange={(e) => { setJournalStatus(e.target.value); setJournalLimit(100); }}
              className="bg-[#F4F4F5] px-2.5 py-1.5 rounded-lg border border-[#EDEDED] font-semibold">
              <option value="">All statuses</option>
              <option value="posted">Posted</option>
              <option value="reversed">Reversed</option>
              <option value="reversal">Reversal</option>
            </select>
            <label className="flex items-center gap-1 text-[#71717A]">From
              <DateField value={journalFrom} onChange={(e) => { setJournalFrom(e.target.value); setJournalLimit(100); }}
                className="bg-[#F4F4F5] px-2 py-1.5 rounded-lg border border-[#EDEDED]" />
            </label>
            <label className="flex items-center gap-1 text-[#71717A]">To
              <DateField value={journalTo} onChange={(e) => { setJournalTo(e.target.value); setJournalLimit(100); }}
                className="bg-[#F4F4F5] px-2 py-1.5 rounded-lg border border-[#EDEDED]" />
            </label>
            {(journalSearch || journalStatus || journalFrom || journalTo) && (
              <button type="button" className="font-bold text-[#0D7A5F]"
                onClick={() => { setJournalSearch(""); setJournalStatus(""); setJournalFrom(""); setJournalTo(""); setJournalLimit(100); }}>
                Clear filters
              </button>
            )}
            <span className="ml-auto text-[11px] text-[#71717A]">
              Showing {journalEntries.length} of {journalTotal} entries
            </span>
          </div>

          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden divide-y divide-[#E4E4E7]">
            {journalEntries.length === 0 ? (
              <div className="p-12 text-center text-xs text-[#71717A]">
                {tabLoading ? "Loading journal entries…" : tabLoadError ? "Journal could not be loaded — use Retry above." : journalSearch || journalStatus || journalFrom || journalTo ? "No journal entries match these filters." : "No journal entries posted yet."}
              </div>
            ) : (
              journalEntries.map((je) => {
                const totalDebit = je.lines?.reduce((s: number, l: any) => s + (l.debit || 0), 0) || 0;
                const totalCredit = je.lines?.reduce((s: number, l: any) => s + (l.credit || 0), 0) || 0;
                const isBalanced = Math.abs(totalDebit - totalCredit) < 0.01;

                return (
                  <div key={je.id} className="p-4 hover:bg-[#FAFAFA] transition space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs pb-2 border-b border-[#E4E4E7]">
                      <div className="flex items-center gap-2 flex-wrap min-w-0">
                        {je.voucherNumber && (
                          <span className="font-mono font-bold text-[11px] bg-[#18181B] text-white px-2 py-0.5 rounded">{je.voucherNumber}</span>
                        )}
                        <span className="font-bold text-[#18181B] break-words">{je.memo}</span>
                        <span className="text-[10px] text-[#71717A] px-1.5 py-0.5 rounded bg-[#F4F4F5]">
                          {refTypeLabel(je.refType)}
                        </span>
                        {je.status === "pending_approval" && (
                          <span className="text-[10px] font-bold text-amber-800 bg-amber-50 px-2 py-0.5 rounded-full border border-amber-200">Pending approval — not in balances</span>
                        )}
                        {je.status === "rejected" && (
                          <span className="text-[10px] font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded-full border border-rose-200">Rejected</span>
                        )}
                        {isBalanced && (
                          <span className="text-[10px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                            ✓ Balanced
                          </span>
                        )}
                        {je.status === "reversed" && (
                          <span className="text-[10px] font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded-full border border-rose-200">
                            Reversed
                          </span>
                        )}
                        {je.status === "reversal" && (
                          <span className="text-[10px] font-bold text-purple-700 bg-purple-50 px-2 py-0.5 rounded-full border border-purple-200">
                            Reversal Voucher
                          </span>
                        )}
                        {je.reversalOfId && (
                          <button type="button" className="text-[10px] font-mono font-bold text-purple-700 hover:underline"
                            onClick={() => je.reversalOfVoucherNumber && setJournalSearch(je.reversalOfVoucherNumber)}>
                            Reverses {je.reversalOfVoucherNumber || `#${je.reversalOfId.slice(0, 8).toUpperCase()}`}
                          </button>
                        )}
                        {je.reversedById && (
                          <button type="button" className="text-[10px] font-mono font-bold text-rose-700 hover:underline"
                            onClick={() => je.reversedByVoucherNumber && setJournalSearch(je.reversedByVoucherNumber)}>
                            Reversed by {je.reversedByVoucherNumber || `#${je.reversedById.slice(0, 8).toUpperCase()}`}
                          </button>
                        )}
                      </div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[11px] text-[#71717A] font-mono">{formatDateTime(je.date)}</span>
                        <button type="button" onClick={() => setPrintEntry(je)}
                          className="h-9 text-sm font-semibold text-[#3F3F46] bg-white hover:bg-[#F4F4F5] px-3 rounded-lg border border-[#D4D4D8]">
                          View / Print voucher
                        </button>
                        {canPostEntries && (!je.status || je.status === "posted") && (
                          <button
                            type="button"
                            onClick={() => setReversingEntry(je)}
                            className="text-[10px] font-bold text-rose-600 hover:text-rose-800 bg-rose-50 hover:bg-rose-100 px-2 py-0.5 rounded border border-rose-200 inline-flex items-center gap-1 transition"
                          >
                            <RotateCcw className="w-3 h-3" /> Reverse Voucher
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="space-y-1 text-xs">
                      {je.lines?.map((line: any) => (
                        <div key={line.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-0.5 text-[11px] py-0.5">
                          <span className="text-[#52525B] break-words">
                            {line.account?.code} — {line.account?.name}
                            {line.partyType ? ` · ${line.partyType}` : ""}
                          </span>
                          <div className="flex items-center gap-4 sm:gap-6 font-mono">
                            <span className={line.debit > 0 ? "text-[#18181B] font-semibold" : "text-[#D4D4D8]"}>
                              Dr: {formatCurrency(line.debit)}
                            </span>
                            <span className={line.credit > 0 ? "text-[#18181B] font-semibold" : "text-[#D4D4D8]"}>
                              Cr: {formatCurrency(line.credit)}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {activeTab === "journal" && journalEntries.length < journalTotal && (
        <div className="text-center">
          <button type="button" disabled={tabLoading}
            onClick={() => setJournalLimit((n) => Math.min(n + 100, 500))}
            className="px-4 py-2 bg-white border border-[#E4E4E7] rounded-xl text-xs font-bold disabled:opacity-50">
            {tabLoading ? "Loading…" : `Load more (${journalEntries.length} of ${journalTotal} shown)`}
          </button>
          {journalLimit >= 500 && <p className="text-[11px] text-[#71717A] mt-1">Showing first 500 — narrow with search/date filters for older entries.</p>}
        </div>
      )}

      {/* Printable voucher (journal detail) */}
      {printEntry && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 overflow-y-auto" role="dialog">
          <div className="bg-white w-full max-w-2xl rounded-2xl shadow-2xl border border-[#E4E4E7] my-auto">
            <div className="flex items-center justify-between p-4 border-b border-[#E4E4E7] no-print">
              <h3 className="text-sm font-bold">Voucher {printEntry.voucherNumber || ""}</h3>
              <div className="flex gap-2">
                <button type="button"
                  onClick={() => printDocument("printable-voucher", `Voucher_${printEntry.voucherNumber || printEntry.id}`)}
                  className="px-4 py-2 bg-[#18181B] text-white rounded-xl text-xs font-bold">Print</button>
                <button type="button" onClick={() => setPrintEntry(null)}
                  className="px-3 py-2 bg-[#F4F4F5] rounded-xl text-xs font-bold">Close</button>
              </div>
            </div>
            <div id="printable-voucher" className="printable-document p-6 text-xs text-[#18181B]">
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b-2 border-[#18181B] pb-4">
                <CompanyLetterhead qualifier={refTypeLabel(printEntry.refType)} />
                <div className="text-right shrink-0">
                  <p className="text-[10px] font-mono uppercase tracking-wider text-[#71717A]">{refTypeLabel(printEntry.refType)}</p>
                  <p className="font-mono font-extrabold text-sm">{printEntry.voucherNumber || "—"}</p>
                  <p className="text-[#71717A]">Date: {formatLedgerDate(printEntry.date)} (PKT)</p>
                  <p className="text-[#71717A] capitalize">Status: {String(printEntry.status || "posted").replaceAll("_", " ")}</p>
                </div>
              </div>
              <p className="mt-3"><span className="font-bold">Memo:</span> {printEntry.memo}</p>
              <p className="text-[#71717A]">Prepared by: {printEntry.postedBy || "—"}{printEntry.approvedBy ? ` · Approved/posted by: ${printEntry.approvedBy}` : ""}</p>
              <table className="w-full mt-4 border-collapse">
                <thead>
                  <tr className="border-b border-[#18181B] text-left">
                    <th className="py-2 pr-2">Account</th>
                    <th className="py-2 pr-2 text-right">Debit (PKR)</th>
                    <th className="py-2 text-right">Credit (PKR)</th>
                  </tr>
                </thead>
                <tbody>
                  {(printEntry.lines || []).map((line: any) => (
                    <tr key={line.id} className="border-b border-[#E4E4E7]">
                      <td className="py-2 pr-2">{line.account?.code} — {line.account?.name}{line.partyType ? ` (${line.partyType})` : ""}</td>
                      <td className="py-2 pr-2 text-right font-mono">{line.debit > 0 ? formatCurrency(line.debit) : "—"}</td>
                      <td className="py-2 text-right font-mono">{line.credit > 0 ? formatCurrency(line.credit) : "—"}</td>
                    </tr>
                  ))}
                  <tr className="font-bold">
                    <td className="py-2 pr-2">Total</td>
                    <td className="py-2 pr-2 text-right font-mono">{formatCurrency((printEntry.lines || []).reduce((s: number, l: any) => s + (l.debit || 0), 0))}</td>
                    <td className="py-2 text-right font-mono">{formatCurrency((printEntry.lines || []).reduce((s: number, l: any) => s + (l.credit || 0), 0))}</td>
                  </tr>
                </tbody>
              </table>
              <p className="mt-3"><span className="font-bold">Amount in words:</span> {numberToWords((printEntry.lines || []).reduce((s: number, l: any) => s + (l.debit || 0), 0))}</p>
              <div className="grid grid-cols-3 gap-8 mt-12 text-center text-[#52525B]">
                <div className="border-t border-[#18181B] pt-1">Prepared by</div>
                <div className="border-t border-[#18181B] pt-1">Checked / Approved by</div>
                <div className="border-t border-[#18181B] pt-1">Received by</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Accountant-hidden tabs (POS / Mapping / Bank Rec / Fixed Assets): if the
          accountant lands here via a stale ?tab= URL, show a notice instead of the
          section. */}
      {activeTabHiddenForAccountant && (
        <div className="p-12 text-center bg-white rounded-xl border border-[#E4E4E7] text-xs text-[#71717A]">
          This section is not available for the accountant role.
        </div>
      )}

      {/* ========================================================================= */}
      {/* ENTERPRISE TAB 8: FINANCIAL STATEMENTS */}
      {/* ========================================================================= */}
      {activeTab === "reports" && canFinancialReports && <FinancialStatementsTab />}

      {/* ========================================================================= */}
      {/* ENTERPRISE TAB 9: BANK RECONCILIATION */}
      {/* ========================================================================= */}
      {activeTab === "bankrec" && !activeTabHiddenForAccountant && canFinancialReports && <BankReconciliationTab />}

      {/* ========================================================================= */}
      {/* ENTERPRISE TAB 10: FIXED ASSETS & DEPRECIATION */}
      {/* ========================================================================= */}
      {activeTab === "fixedassets" && !activeTabHiddenForAccountant && canGeneralLedger && <FixedAssetsTab />}

      {/* ========================================================================= */}
      {/* ENTERPRISE TAB 11: SUB-LEDGER DRIFT & AGING */}
      {/* ========================================================================= */}
      {activeTab === "subledgers" && canFinancialReports && <SubLedgerReconciliationTab />}
      {activeTab === "foc" && canGeneralLedger && <FocPaymentsTab />}
      {activeTab === "returns" && canPostEntries && <ReturnsTab />}
      {activeTab === "statements" && canFinancialReports && <StatementOfAccountsTab />}

      {/* ========================================================================= */}
      {/* DRAWER 1: CUSTOMER STATEMENT OF ACCOUNT */}
      {/* ========================================================================= */}
      {selectedCustomer && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-end bg-black/40 backdrop-blur-xs animate-in fade-in"
          role="dialog"
        >
          <div className="bg-white w-full max-w-4xl h-full p-6 space-y-4 shadow-2xl border-l border-[#E4E4E7] overflow-y-auto text-xs">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4E4E7]">
              <div>
                <h3 className="text-sm font-bold text-[#18181B]">Customer Statement of Account</h3>
                <p className="text-xs text-[#71717A]">{selectedCustomer.name} • {selectedCustomer.phone}</p>
              </div>
              <button
                onClick={() => setSelectedCustomer(null)}
                className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md"
              >
                ✕
              </button>
            </div>

            <div className="grid grid-cols-3 gap-3 p-3.5 bg-[#FAFAFA] rounded-xl border border-[#E4E4E7]">
              <div>
                <span className="text-[10px] text-[#71717A] uppercase font-bold block">Total Billed</span>
                <span className="text-sm font-bold font-mono text-[#18181B]">
                  {formatCurrency(selectedCustomer.totalBilled || 0)}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-[#71717A] uppercase font-bold block">Total Paid</span>
                <span className="text-sm font-bold font-mono text-emerald-700">
                  {formatCurrency(selectedCustomer.totalPaid || 0)}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-[#71717A] uppercase font-bold block">Balance Due</span>
                <span className="text-sm font-bold font-mono text-amber-700">
                  {formatCurrency(selectedCustomer.balanceDue || 0)}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-between">
              <span className="font-bold text-xs text-[#18181B]">Chronological Statement Ledger</span>
              {canPostEntries && (
                <button
                  type="button"
                  onClick={() => {
                    setPaymentAmount(String(selectedCustomer.balanceDue || ""));
                    setShowPaymentModal(true);
                  }}
                  className="px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg font-bold text-xs inline-flex items-center gap-1"
                >
                  <DollarSign className="w-3.5 h-3.5" /> Record Payment
                </button>
              )}
            </div>

            <div className="overflow-x-auto border border-[#E4E4E7] rounded-xl">
              <table className="w-full min-w-[680px] text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] bg-[#F4F4F5]">
                    <th className="p-2.5">Date</th>
                    <th className="p-2.5">Ref #</th>
                    <th className="p-2.5">Description</th>
                    <th className="p-2.5 text-right">Debit (Billed)</th>
                    <th className="p-2.5 text-right">Credit (Paid)</th>
                    <th className="p-2.5 text-right">Running Due</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {statementLoading ? (
                    <tr>
                      <td colSpan={6} className="p-6 text-center text-[#71717A]">
                        Loading customer statement...
                      </td>
                    </tr>
                  ) : customerStatement.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="p-6 text-center text-[#71717A]">
                        No billing transactions found for this customer.
                      </td>
                    </tr>
                  ) : (
                    customerStatement.map((st, i) => (
                      <tr key={i} className="hover:bg-[#FAFAFA]">
                        <td className="p-2.5 font-mono text-[11px] text-[#71717A]">{formatDateTime(st.date)}</td>
                        <td className="p-2.5 font-mono font-bold text-[#0D7A5F]">{st.refNumber}</td>
                        <td className="p-2.5 text-[#18181B]">{st.description}</td>
                        <td className="p-2.5 text-right font-mono font-bold text-[#18181B]">
                          {st.debit > 0 ? formatCurrency(st.debit) : "—"}
                        </td>
                        <td className="p-2.5 text-right font-mono font-bold text-emerald-700">
                          {st.credit > 0 ? formatCurrency(st.credit) : "—"}
                        </td>
                        <td className="p-2.5 text-right font-mono font-bold text-amber-800">
                          {formatCurrency(st.balance)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* DRAWER 1.5: CARE-OF / CORPORATE PARTNER STATEMENT OF ACCOUNT */}
      {/* ========================================================================= */}
      {selectedCareOf && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-end bg-black/40 backdrop-blur-xs animate-in fade-in"
          role="dialog"
        >
          <div className="bg-white w-full max-w-4xl h-full p-6 space-y-4 shadow-2xl border-l border-[#E4E4E7] overflow-y-auto text-xs">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4E4E7]">
              <div>
                <div className="flex items-center gap-2">
                  <Building className="w-4 h-4 text-purple-600" />
                  <h3 className="text-sm font-bold text-[#18181B]">{selectedCareOf.companyName}</h3>
                  <span className="text-[10px] font-bold bg-purple-100 text-purple-900 border border-purple-200 px-2 py-0.5 rounded-full">
                    Corporate Partner
                  </span>
                </div>
                <p className="text-xs text-[#71717A] mt-0.5">
                  Contact: {selectedCareOf.contactPerson || "—"} • Phone: {selectedCareOf.phone || "—"}
                </p>
              </div>
              <button
                onClick={() => setSelectedCareOf(null)}
                className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md"
              >
                ✕
              </button>
            </div>

            <div className="grid grid-cols-3 gap-3 p-3.5 bg-[#FAFAFA] rounded-xl border border-[#E4E4E7]">
              <div>
                <span className="text-[10px] text-[#71717A] uppercase font-bold block">Total Invoiced</span>
                <span className="text-sm font-bold font-mono text-[#18181B]">
                  {formatCurrency(selectedCareOf.totalBilled || 0)}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-[#71717A] uppercase font-bold block">Total Received</span>
                <span className="text-sm font-bold font-mono text-emerald-700">
                  {formatCurrency(selectedCareOf.totalPaid || 0)}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-[#71717A] uppercase font-bold block">Balance Due</span>
                <span className="text-sm font-bold font-mono text-amber-700">
                  {formatCurrency(selectedCareOf.balanceDue || 0)}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-between">
              <span className="font-bold text-xs text-[#18181B]">Chronological Work Orders & Settlements</span>
              <span className="text-[11px] text-[#71717A]">
                Click <strong>"+ Add Payment"</strong> on any order to record corporate receipt
              </span>
            </div>

            <div className="overflow-x-auto border border-[#E4E4E7] rounded-xl">
              <table className="w-full min-w-[680px] text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] bg-[#F4F4F5]">
                    <th className="p-2.5">Date</th>
                    <th className="p-2.5">Ref #</th>
                    <th className="p-2.5">Description & FOC</th>
                    <th className="p-2.5 text-right">Debit (Invoiced)</th>
                    <th className="p-2.5 text-right">Credit (Paid)</th>
                    <th className="p-2.5 text-right">Running Due</th>
                    <th className="p-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {careOfStatementLoading ? (
                    <tr>
                      <td colSpan={7} className="p-6 text-center text-[#71717A]">
                        Loading corporate statement...
                      </td>
                    </tr>
                  ) : careOfStatement.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="p-6 text-center text-[#71717A]">
                        No billing or settlement entries found for this partner.
                      </td>
                    </tr>
                  ) : (
                    careOfStatement.map((st, i) => (
                      <tr key={i} className="hover:bg-[#FAFAFA]">
                        <td className="p-2.5 font-mono text-[11px] text-[#71717A]">{formatDateTime(st.date)}</td>
                        <td className="p-2.5 font-mono font-bold text-[#0D7A5F]">{st.refNumber}</td>
                        <td className="p-2.5 text-[#18181B]">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {st.isFoc && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-900 border border-purple-200 shadow-2xs">
                                FOC
                              </span>
                            )}
                            <span>{st.description}</span>
                          </div>
                        </td>
                        <td className="p-2.5 text-right font-mono font-bold text-[#18181B]">
                          {st.debit > 0 ? formatCurrency(st.debit) : "—"}
                        </td>
                        <td className="p-2.5 text-right font-mono font-bold text-emerald-700">
                          {st.credit > 0 ? formatCurrency(st.credit) : "—"}
                        </td>
                        <td className="p-2.5 text-right font-mono font-bold text-amber-800">
                          {formatCurrency(st.balance)}
                        </td>
                        <td className="p-2.5 text-right">
                          {canPostEntries && st.jobId && (st.debit > 0 || st.focAwaiting) ? (
                            <button
                              type="button"
                              onClick={() =>
                                handleOpenJobPayment(
                                  {
                                    id: st.jobId,
                                    jobNumber: st.refNumber,
                                    amount: st.debit,
                                    isFoc: st.isFoc,
                                    // FOC: amount unknown until received — accountant enters it
                                    balanceDue: st.isFoc ? "" : st.debit,
                                  },
                                  selectedCareOf.companyName
                                )
                              }
                              className="px-2 py-1 bg-purple-50 hover:bg-purple-100 text-purple-900 border border-purple-200 rounded text-[10px] font-bold inline-flex items-center gap-1 transition shadow-2xs"
                              title="Record payment against this work order"
                            >
                              <DollarSign className="w-3 h-3 text-purple-700" />
                              Add Payment
                            </button>
                          ) : (
                            <span className="text-[10px] text-[#A1A1AA]">Receipt</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* DRAWER 2: ACCOUNT DRILLDOWN GENERAL LEDGER */}
      {/* ========================================================================= */}
      {selectedAccountDrilldown && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-end bg-black/40 backdrop-blur-xs animate-in fade-in"
          role="dialog"
        >
          <div className="bg-white w-full max-w-5xl h-full p-6 space-y-4 shadow-2xl border-l border-[#E4E4E7] overflow-y-auto text-xs">
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-[#E4E4E7]">
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                  <BookOpen className="w-4 h-4 text-[#0D7A5F] shrink-0" />
                  <span className="break-words">
                    General Ledger Drilldown: {selectedAccountDrilldown.code} — {selectedAccountDrilldown.name}
                  </span>
                </h3>
                <p className="text-xs text-[#71717A] uppercase font-mono mt-0.5">
                  Classification: {selectedAccountDrilldown.type}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={drilldownLoading}
                  onClick={() => setShowLedgerPrint(true)}
                  className="px-3 py-1.5 bg-[#18181B] hover:bg-black text-white rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition disabled:opacity-50"
                >
                  <Printer className="w-3.5 h-3.5" /> Print Ledger
                </button>
                <button
                  onClick={() => setSelectedAccountDrilldown(null)}
                  className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md"
                >
                  ✕
                </button>
              </div>
            </div>

            <div className="p-4 bg-emerald-50/70 border border-emerald-200 rounded-xl flex items-center justify-between">
              <div>
                <span className="text-xs font-bold text-emerald-950 block">Current Account Balance</span>
                <span className="text-[11px] text-emerald-800">Calculated from all posted double-entry journal vouchers</span>
              </div>
              <span className="text-xl font-mono font-bold text-[#0D7A5F]">
                {formatCurrency(selectedAccountDrilldown.balance)}
              </span>
            </div>

            {/* Period filter: refetches the drilldown with from/to (PKT days) */}
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5 text-[#71717A] font-semibold">From
                <DateField value={ledgerFrom}
                  onChange={(e) => setLedgerFrom(e.target.value)}
                  className="bg-[#F4F4F5] px-2 py-1.5 rounded-lg border border-[#EDEDED] text-[#18181B]" />
              </label>
              <label className="flex items-center gap-1.5 text-[#71717A] font-semibold">To
                <DateField value={ledgerTo}
                  onChange={(e) => setLedgerTo(e.target.value)}
                  className="bg-[#F4F4F5] px-2 py-1.5 rounded-lg border border-[#EDEDED] text-[#18181B]" />
              </label>
              <button
                type="button"
                disabled={drilldownLoading}
                onClick={() => {
                  if (ledgerFrom && ledgerTo && ledgerFrom > ledgerTo) {
                    notify.warning("From date must be on or before the To date.");
                    return;
                  }
                  void fetchAccountDrilldown(selectedAccountDrilldown, ledgerFrom, ledgerTo);
                }}
                className="px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition disabled:opacity-50"
              >
                {drilldownLoading ? "Loading…" : "Apply"}
              </button>
              {(ledgerFrom || ledgerTo || ledgerPeriod.from || ledgerPeriod.to) && (
                <button
                  type="button"
                  disabled={drilldownLoading}
                  onClick={() => {
                    setLedgerFrom("");
                    setLedgerTo("");
                    void fetchAccountDrilldown(selectedAccountDrilldown);
                  }}
                  className="font-bold text-[#0D7A5F] disabled:opacity-50"
                >
                  Clear
                </button>
              )}
              <span className="ml-auto text-[11px] text-[#71717A]">
                Period: <strong className="text-[#18181B]">{ledgerPeriodLabel}</strong>
              </span>
            </div>

            {/* Period summary */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                { label: "Opening Balance", value: ledgerOpeningBalance },
                { label: "Total Debit", value: ledgerTotalDebit },
                { label: "Total Credit", value: ledgerTotalCredit },
                { label: "Closing Balance", value: ledgerClosingBalance },
              ].map((cell) => (
                <div key={cell.label} className="p-3 rounded-xl border border-[#E4E4E7] bg-[#FAFAFA]">
                  <span className="text-[10px] font-mono uppercase text-[#71717A] font-bold block">{cell.label}</span>
                  <div className="text-sm font-mono font-bold text-[#18181B] mt-1">
                    {cell.value === null || cell.value === undefined ? "—" : formatCurrency(cell.value)}
                  </div>
                </div>
              ))}
            </div>

            <div className="overflow-x-auto border border-[#E4E4E7] rounded-xl">
              <table className="w-full min-w-[640px] table-fixed text-left text-xs border-collapse">
                <colgroup>
                  <col className="w-[96px]" />
                  <col className="w-[120px]" />
                  <col />
                  <col className="w-[120px]" />
                  <col className="w-[120px]" />
                  <col className="w-[130px]" />
                </colgroup>
                <thead>
                  <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] bg-[#F4F4F5]">
                    <th className="p-2.5">Date</th>
                    <th className="p-2.5">Voucher</th>
                    <th className="p-2.5">Description</th>
                    <th className="p-2.5 text-right">Debit</th>
                    <th className="p-2.5 text-right">Credit</th>
                    <th className="p-2.5 text-right">Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {drilldownLoading ? (
                    <tr>
                      <td colSpan={6} className="p-6 text-center text-[#71717A]">
                        Loading account transactions...
                      </td>
                    </tr>
                  ) : accountLedgerLines.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="p-6 text-center text-[#71717A]">
                        {ledgerPeriod.from || ledgerPeriod.to
                          ? "No transactions recorded for this account in this period."
                          : "No transactions recorded for this account."}
                      </td>
                    </tr>
                  ) : (
                    accountLedgerLines.map((line, idx) => {
                      const badge = ledgerStatusBadge(line.status);
                      return (
                        <tr key={line.id ?? idx} className="hover:bg-[#FAFAFA]">
                          <td className="p-2.5 font-mono text-[11px] text-[#71717A] whitespace-nowrap">{formatLedgerDate(line.date)}</td>
                          <td className="p-2.5 font-mono text-[11px] font-bold text-[#18181B] whitespace-nowrap">
                            {line.voucherNumber || refTypeLabel(line.refType)}
                          </td>
                          <td className="p-2.5 font-medium text-[#18181B]" title={line.memo}>
                            <span className="break-words">{line.memo}</span>
                            {badge && (
                              <span className={`ml-2 px-1.5 py-0.5 rounded-full text-[10px] font-bold border capitalize ${badge.cls}`}>
                                {badge.label}
                              </span>
                            )}
                          </td>
                          <td className="p-2.5 text-right font-mono font-bold whitespace-nowrap">
                            {line.debit > 0 ? formatCurrency(line.debit) : "—"}
                          </td>
                          <td className="p-2.5 text-right font-mono font-bold text-emerald-700 whitespace-nowrap">
                            {line.credit > 0 ? formatCurrency(line.credit) : "—"}
                          </td>
                          <td className="p-2.5 text-right font-mono font-bold text-[#18181B] whitespace-nowrap">
                            {line.runningBalance === null || line.runningBalance === undefined
                              ? "—"
                              : formatCurrency(line.runningBalance)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Printable account ledger (from the drilldown drawer) */}
      {selectedAccountDrilldown && showLedgerPrint && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4 overflow-y-auto" role="dialog">
          <div className="bg-white w-full max-w-3xl rounded-2xl shadow-2xl border border-[#E4E4E7] my-auto">
            <div className="flex items-center justify-between p-4 border-b border-[#E4E4E7] no-print">
              <h3 className="text-sm font-bold">
                Account Ledger — {selectedAccountDrilldown.code} — {selectedAccountDrilldown.name}
              </h3>
              <div className="flex gap-2 shrink-0">
                <button type="button"
                  onClick={() => printDocument("printable-account-ledger", `Account_Ledger_${selectedAccountDrilldown.code}`)}
                  className="px-4 py-2 bg-[#18181B] text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5">
                  <Printer className="w-3.5 h-3.5" /> Print
                </button>
                <button type="button" onClick={() => setShowLedgerPrint(false)}
                  className="px-3 py-2 bg-[#F4F4F5] rounded-xl text-xs font-bold">Close</button>
              </div>
            </div>
            <div id="printable-account-ledger" className="printable-document p-6 text-xs text-[#18181B]">
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b-2 border-[#18181B] pb-4">
                <CompanyLetterhead qualifier="Account Ledger" />
                <div className="text-right shrink-0">
                  <p className="text-lg font-black font-mono tracking-wider uppercase">Account Ledger</p>
                  <p className="font-mono font-bold text-[#0D7A5F]">
                    {selectedAccountDrilldown.code} — {selectedAccountDrilldown.name}
                  </p>
                  <p className="text-[10px] font-mono text-[#71717A] mt-1">
                    Period: <strong className="text-[#18181B]">{ledgerPeriodLabel}</strong>
                  </p>
                  <p className="text-[10px] font-mono text-[#71717A]">
                    Printed: <strong className="text-[#18181B]">{formatDate(new Date())}</strong> · Currency: <strong className="text-[#18181B]">PKR</strong>
                  </p>
                </div>
              </div>

              <div className="overflow-x-auto border border-zinc-300 rounded-xl mt-5">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-zinc-100/80 border-b border-zinc-300 text-[10px] font-mono uppercase text-zinc-700 tracking-wider">
                      <th className="py-2.5 px-3 w-8 text-center">#</th>
                      <th className="py-2.5 px-3">Date</th>
                      <th className="py-2.5 px-3">Voucher</th>
                      <th className="py-2.5 px-3">Description</th>
                      <th className="py-2.5 px-3 text-right">Debit (PKR)</th>
                      <th className="py-2.5 px-3 text-right">Credit (PKR)</th>
                      <th className="py-2.5 px-3 text-right">Balance (PKR)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-200">
                    <tr className="bg-zinc-50/60 font-medium">
                      <td className="py-2 px-3 text-center font-mono text-zinc-400 text-[10px]">—</td>
                      <td className="py-2 px-3 font-mono text-zinc-600 text-[11px] whitespace-nowrap">
                        {ledgerPeriod.from ? formatDate(ledgerPeriod.from) : "—"}
                      </td>
                      <td className="py-2 px-3 font-mono font-bold text-zinc-700 text-[11px]">OPENING-BAL</td>
                      <td className="py-2 px-3 text-zinc-600 italic">Opening Balance Brought Forward</td>
                      <td className="py-2 px-3 text-right font-mono text-zinc-400">—</td>
                      <td className="py-2 px-3 text-right font-mono text-zinc-400">—</td>
                      <td className="py-2 px-3 text-right font-mono font-bold text-zinc-900 whitespace-nowrap">
                        {ledgerOpeningBalance === null ? "—" : formatCurrency(ledgerOpeningBalance)}
                      </td>
                    </tr>
                    {accountLedgerLines.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-zinc-500">
                          No transactions recorded for this account in this period.
                        </td>
                      </tr>
                    ) : (
                      [...accountLedgerLines].reverse().map((line, idx) => {
                        const badge = ledgerStatusBadge(line.status);
                        return (
                          <tr key={line.id ?? idx}>
                            <td className="py-2.5 px-3 text-center font-mono text-zinc-500 text-[10px]">{idx + 1}</td>
                            <td className="py-2.5 px-3 font-mono text-[11px] text-zinc-700 whitespace-nowrap">{formatLedgerDate(line.date)}</td>
                            <td className="py-2.5 px-3 font-mono font-bold text-zinc-900 text-[11px] whitespace-nowrap">
                              {line.voucherNumber || refTypeLabel(line.refType)}
                            </td>
                            <td className="py-2.5 px-3 font-medium text-zinc-900">
                              <span className="break-words">{line.memo}</span>
                              {badge && (
                                <span className={`ml-2 px-1.5 py-0.5 rounded-full text-[10px] font-bold border capitalize ${badge.cls}`}>
                                  {badge.label}
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-[11px] font-semibold whitespace-nowrap">
                              {line.debit > 0 ? formatCurrency(line.debit) : <span className="text-zinc-400 font-normal">—</span>}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-[11px] font-semibold whitespace-nowrap">
                              {line.credit > 0 ? formatCurrency(line.credit) : <span className="text-zinc-400 font-normal">—</span>}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-[11px] font-bold whitespace-nowrap">
                              {line.runningBalance === null || line.runningBalance === undefined
                                ? "—"
                                : formatCurrency(line.runningBalance)}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                  <tfoot>
                    <tr className="bg-zinc-100/90 font-bold border-t-2 border-b-4 border-double border-zinc-900 text-zinc-900">
                      <td colSpan={4} className="py-3 px-3 text-right uppercase font-mono text-[11px] tracking-wider">
                        Total Period Activity & Closing Balance:
                      </td>
                      <td className="py-3 px-3 text-right font-mono whitespace-nowrap">{formatCurrency(ledgerTotalDebit)}</td>
                      <td className="py-3 px-3 text-right font-mono whitespace-nowrap">{formatCurrency(ledgerTotalCredit)}</td>
                      <td className="py-3 px-3 text-right font-mono font-black whitespace-nowrap bg-zinc-200/50">
                        {ledgerClosingBalance === null ? "—" : formatCurrency(ledgerClosingBalance)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>

              {ledgerClosingBalance !== null && (
                <p className="mt-4">
                  <span className="font-bold">Closing Balance:</span>{" "}
                  <span className="font-mono font-bold">{formatCurrency(ledgerClosingBalance)}</span>
                  <span className="text-[#71717A]"> ({numberToWords(Math.abs(ledgerClosingBalance))})</span>
                </p>
              )}
              <div className="grid grid-cols-3 gap-8 mt-12 text-center text-[#52525B]">
                <div className="border-t border-[#18181B] pt-1">Prepared by</div>
                <div className="border-t border-[#18181B] pt-1">Checked / Approved by</div>
                <div className="border-t border-[#18181B] pt-1">Received by</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* DRAWER: ADD EXPENSE VOUCHER */}
      {/* ========================================================================= */}
      <SideDrawer
        isOpen={showAddExpenseModal}
        onClose={() => setShowAddExpenseModal(false)}
        width="max-w-md"
        title={
          <div className="flex items-center gap-2">
            <TrendingDown className="w-4 h-4 text-rose-600" />
            <span>Record Expense Voucher</span>
          </div>
        }
        subtitle="Post a verified business operating expense directly to General Ledger."
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setShowAddExpenseModal(false)}
              className="px-3.5 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="add-expense-form"
              disabled={submittingAction === "add_expense"}
              className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-xl text-xs font-bold shadow-xs transition inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <Check className="w-3.5 h-3.5" />
              {submittingAction === "add_expense" ? "Posting…" : "Post Expense to General Ledger"}
            </button>
          </div>
        }
      >
        <form id="add-expense-form" onSubmit={handleAddExpense} noValidate className="space-y-4 text-xs">
          <div data-field-invalid={showExpenseError("payee", expensePayeeError) ? "true" : undefined}>
            <label className="text-xs font-semibold text-[#18181B] block mb-1">
              Payee / Beneficiary <span className="text-rose-500">*</span>
            </label>
            <input
              id="expense-payee-input"
              type="text"
              placeholder="e.g. Shell Petrol Station, DEWA Electricity, Office Supplies"
              value={newExpensePayee}
              onChange={(e) => setNewExpensePayee(e.target.value)}
              onBlur={() => touchExpenseField("payee")}
              className={cn(
                "w-full bg-[#F4F4F5] p-2.5 rounded-xl border border-[#EDEDED] text-xs focus:bg-white focus:border-[#0D7A5F] focus:outline-none text-[#18181B]",
                showExpenseError("payee", expensePayeeError) && INVALID_FIELD_CLS
              )}
            />
            {showExpenseError("payee", expensePayeeError) && (
              <FieldErrorText>{expensePayeeError}</FieldErrorText>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-semibold text-[#18181B] block mb-1">
                Expense Account (Debit)
              </label>
              <AccountSelect
                options={expenseAccountOptions.map((opt: any) => ({ value: opt.code, label: opt.label }))}
                value={newExpenseAccount}
                onChange={setNewExpenseAccount}
                required
                className="bg-[#F4F4F5] p-2.5 rounded-xl border border-[#EDEDED] text-xs font-semibold focus:bg-white focus:border-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
              {configuredExpenseOptions.length === 0 && (
                <p className="text-[10px] text-[#71717A] mt-1">
                  No expense categories configured in Accounting Onboarding — showing the
                  chart&apos;s expense accounts.
                </p>
              )}
            </div>
            <div>
              <label className="text-xs font-semibold text-[#18181B] block mb-1">
                Payment Source (Credit)
              </label>
              <select
                value={newExpenseDisbursing}
                onChange={(e) => setNewExpenseDisbursing(e.target.value)}
                className="w-full bg-[#F4F4F5] p-2.5 rounded-xl border border-[#EDEDED] text-xs font-semibold focus:bg-white focus:border-[#0D7A5F] focus:outline-none text-[#18181B]"
              >
                {effectiveCashAccounts.length === 0 && <option value="">Loading accounts…</option>}
                {effectiveCashAccounts.map((account: any) => (
                  <option key={account.id || account.code} value={account.code}>
                    {account.code} — {account.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div data-field-invalid={showExpenseError("amount", expenseAmountError) ? "true" : undefined}>
              <label className="text-xs font-semibold text-[#18181B] block mb-1">
                Amount (PKR) <span className="text-rose-500">*</span>
              </label>
              <input
                id="expense-amount-input"
                type="number"
                min="1"
                step="0.01"
                placeholder="0.00"
                value={newExpenseAmount}
                onChange={(e) => setNewExpenseAmount(e.target.value)}
                onBlur={() => touchExpenseField("amount")}
                className={cn(
                  "w-full bg-[#F4F4F5] p-2.5 rounded-xl border border-[#EDEDED] font-mono font-bold text-sm focus:bg-white focus:border-[#0D7A5F] focus:outline-none text-[#18181B]",
                  showExpenseError("amount", expenseAmountError) && INVALID_FIELD_CLS
                )}
              />
              {showExpenseError("amount", expenseAmountError) && (
                <FieldErrorText>{expenseAmountError}</FieldErrorText>
              )}
            </div>
            <div>
              <label className="text-xs font-semibold text-[#18181B] block mb-1">
                Receipt / Invoice Ref #
              </label>
              <input
                type="text"
                placeholder="e.g. REC-8921"
                value={newExpenseRef}
                onChange={(e) => setNewExpenseRef(e.target.value)}
                className="w-full bg-[#F4F4F5] p-2.5 rounded-xl border border-[#EDEDED] text-xs font-mono focus:bg-white focus:border-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>
          </div>

          <div>
            <label className="text-xs font-semibold text-[#18181B] block mb-1">
              Memo / Description
            </label>
            <input
              type="text"
              placeholder="e.g. Emergency copper tubing purchased on job site"
              value={newExpenseMemo}
              onChange={(e) => setNewExpenseMemo(e.target.value)}
              className="w-full bg-[#F4F4F5] p-2.5 rounded-xl border border-[#EDEDED] text-xs focus:bg-white focus:border-[#0D7A5F] focus:outline-none text-[#18181B]"
            />
          </div>
        </form>
      </SideDrawer>

      {/* ========================================================================= */}
      {/* MODAL: RECORD CUSTOMER PAYMENT */}
      {/* ========================================================================= */}
      {showPaymentModal && selectedCustomer && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 space-y-4 shadow-2xl border border-[#E4E4E7] text-xs">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4E4E7]">
              <h3 className="text-sm font-bold text-[#18181B]">Record Customer Payment</h3>
              <button onClick={() => setShowPaymentModal(false)} className="text-[#71717A]">
                ✕
              </button>
            </div>

            <form onSubmit={handleRecordCustomerPayment} className="space-y-3">
              <p className="text-[#71717A]">
                Record cash or bank receipt from <strong>{selectedCustomer.name}</strong> to reduce outstanding balance.
              </p>

              <div>
                <label className="text-xs font-semibold text-[#71717A] block mb-1">Amount *</label>
                <input
                  type="number"
                  min="1"
                  step="0.01"
                  value={paymentAmount}
                  onChange={(e) => setPaymentAmount(e.target.value)}
                  className="w-full bg-white p-2 rounded-lg border border-[#D4D4D8] font-mono font-bold text-sm"
                  required
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-[#71717A] block mb-1">Payment Method</label>
                <select
                  value={paymentMethod}
                  onChange={(e) => setPaymentMethod(e.target.value)}
                  className="w-full bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs font-semibold"
                >
                  {(accountingConfig?.paymentMethods || []).map((item: any) => <option key={item.id || item.code} value={item.code}>{item.name}</option>)}
                </select>
              </div>

              <div>
                <label className="text-xs font-semibold text-[#71717A] block mb-1">Received Into</label>
                <select
                  value={paymentReceiptMode}
                  onChange={(e) => setPaymentReceiptMode(e.target.value)}
                  className="w-full bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs font-semibold"
                >
                  <option value="">Auto (from payment method)</option>
                  <option value="cash">Cash — 11101 Cash on Hand</option>
                  <option value="bank">Bank — 11103 Operating Bank</option>
                  <option value="wallet">Wallet — 11104 JazzCash / Easypaisa</option>
                </select>
                <p className="text-[10px] text-[#71717A] mt-0.5">With no open invoice the payment is kept as a customer advance (21105) and adjusted on the next invoice.</p>
              </div>

              <div>
                <label className="text-xs font-semibold text-[#71717A] block mb-1">Reference Notes</label>
                <input
                  type="text"
                  placeholder="e.g. Cheque #49281 cleared"
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  className="w-full bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
                <button
                  type="button"
                  onClick={() => setShowPaymentModal(false)}
                  className="px-3 py-1.5 text-xs text-[#71717A]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingAction === "record_customer_payment"}
                  className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg font-bold text-xs shadow-xs disabled:opacity-50"
                >
                  {submittingAction === "record_customer_payment" ? "Posting…" : "Confirm & Generate Receipt"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: RECORD JOB / FOC SETTLEMENT PAYMENT */}
      {/* ========================================================================= */}
      {showJobPaymentModal && selectedJobForPayment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 space-y-4 shadow-2xl border border-[#E4E4E7] text-xs">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4E4E7]">
              <div>
                <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                  <span>Record Payment on Job</span>
                  <span className="font-mono text-[#0D7A5F]">{selectedJobForPayment.jobNumber}</span>
                  {selectedJobForPayment.isFoc && (
                    <span className="px-2 py-0.5 text-[10px] font-bold rounded-full bg-purple-100 text-purple-800 border border-purple-200">
                      FOC Company Billing
                    </span>
                  )}
                </h3>
                <p className="text-xs text-[#71717A] mt-0.5">
                  Post client or principal company settlement directly to General Ledger.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowJobPaymentModal(false)}
                className="text-[#71717A] hover:text-[#18181B] p-1"
              >
                ✕
              </button>
            </div>

            {selectedJobForPayment.isFoc && (
              <div className="p-3 bg-purple-50 border border-purple-200 rounded-xl space-y-1">
                <span className="font-bold text-purple-900 text-xs block">
                  Corporate / Care-Of FOC Work Order
                </span>
                <p className="text-[11px] text-purple-700 leading-relaxed">
                  The end customer was charged PKR 0. This settlement payment is received from{" "}
                  <strong>{selectedJobForPayment.careOfCompany || selectedJobForPayment.careOfParty?.companyName || "the Principal Company"}</strong>.
                </p>
              </div>
            )}

            <form onSubmit={handleSubmitJobPayment} className="space-y-3.5">
              <div className="grid grid-cols-2 gap-3 p-3 bg-[#F4F4F5] rounded-xl border border-[#E4E4E7]">
                <div>
                  <span className="text-[10px] uppercase font-bold text-[#71717A] block">Billable Value</span>
                  <span className="font-mono font-bold text-sm text-[#18181B]">
                    {formatCurrency(Number(selectedJobForPayment.billableValue || selectedJobForPayment.totalAmount || 0))}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] uppercase font-bold text-[#71717A] block">Remaining Balance</span>
                  <span className="font-mono font-bold text-sm text-[#0D7A5F]">
                    {formatCurrency(Number(selectedJobForPayment.balanceDue || 0))}
                  </span>
                </div>
              </div>

              <div>
                <label className="text-xs font-semibold text-[#71717A] block mb-1">Payment Amount (PKR) *</label>
                <input
                  type="number"
                  min="1"
                  step="0.01"
                  value={jobPaymentAmount}
                  onChange={(e) => setJobPaymentAmount(e.target.value)}
                  className="w-full bg-white p-2.5 rounded-lg border border-[#D4D4D8] font-mono font-bold text-sm focus:border-[#0D7A5F] focus:outline-none"
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-semibold text-[#71717A] block mb-1">Payment Method</label>
                  <select
                    value={jobPaymentMethod}
                    onChange={(e) => setJobPaymentMethod(e.target.value)}
                    className="w-full bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs font-semibold"
                  >
                    <option value="bank_transfer">Online Bank Transfer</option>
                    <option value="cheque">Cheque</option>
                    <option value="cash">Cash on Hand</option>
                    <option value="card">Debit / Credit Card</option>
                  </select>
                </div>

                <div>
                  <label className="text-xs font-semibold text-[#71717A] block mb-1">Deposit To Vault / Bank</label>
                  <select
                    value={jobPaymentAccount}
                    onChange={(e) => setJobPaymentAccount(e.target.value)}
                    className="w-full bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs font-semibold"
                  >
                    {effectiveCashAccounts.map((account: any) => (
                      <option key={account.id || account.code} value={account.code}>
                        {account.code} — {account.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="text-xs font-semibold text-[#71717A] block mb-1">Reference Notes / Bank Receipt #</label>
                <input
                  type="text"
                  placeholder="e.g. Meezan Online Ref #TRX-91823"
                  value={jobPaymentNotes}
                  onChange={(e) => setJobPaymentNotes(e.target.value)}
                  className="w-full bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs focus:border-[#0D7A5F] focus:outline-none"
                />
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-[#E4E4E7]">
                <button
                  type="button"
                  onClick={() => setShowJobPaymentModal(false)}
                  disabled={isSubmittingJobPayment}
                  className="px-3 py-1.5 text-xs text-[#71717A] hover:text-[#18181B]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingJobPayment}
                  className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg font-bold text-xs shadow-xs disabled:opacity-50 inline-flex items-center gap-1.5"
                >
                  {isSubmittingJobPayment ? "Posting..." : "Confirm & Post GL Receipt"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}



      {/* ========================================================================= */}
      {/* MODAL: DISBURSE VENDOR PAYMENT */}
      {/* ========================================================================= */}
      {showVendorPayModal && selectedVendor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full p-5 space-y-3.5 shadow-2xl border border-[#E4E4E7] text-xs">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <h3 className="text-sm font-bold text-[#18181B]">Disburse Supplier Payment</h3>
              <button onClick={() => setShowVendorPayModal(false)} className="text-[#71717A]">
                ✕
              </button>
            </div>

            <form onSubmit={handleRecordVendorPayment} className="space-y-3">
              <div className="p-3 bg-[#FAFAFA] rounded-xl border border-[#E4E4E7] space-y-1">
                <div className="flex justify-between">
                  <span className="text-[#71717A]">Supplier:</span>
                  <span className="font-bold text-[#18181B]">{selectedVendor.name}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#71717A]">NTN / STRN:</span>
                  <span className="font-mono">{selectedVendor.ntnNumber || "Unregistered / Individual"}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#71717A]">WHT Rate (Sec 153):</span>
                  <span className="font-mono font-bold text-emerald-800">
                    {selectedVendor.whtExempt ? "0% (Exempt)" : `${selectedVendor.whtRate || 0}%`}
                  </span>
                </div>
              </div>

              <div>
                <label className="text-xs font-semibold text-[#71717A] block mb-1">Gross Bill Amount (PKR) *</label>
                <input
                  type="number"
                  min="1"
                  step="0.01"
                  value={vendorPayAmount}
                  onChange={(e) => setVendorPayAmount(e.target.value)}
                  placeholder="e.g. 50000"
                  className="w-full bg-white p-2 rounded-lg border border-[#D4D4D8] font-mono font-bold text-sm"
                  required
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-[#71717A] block mb-1">Pay From</label>
                <select
                  value={vendorPaymentAccountCode}
                  onChange={(e) => setVendorPaymentAccountCode(e.target.value)}
                  className="w-full bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs font-semibold"
                >
                  {effectiveCashAccounts.length === 0 && <option value="">Loading accounts…</option>}
                  {effectiveCashAccounts.map((account: any) => (
                    <option key={account.id || account.code} value={account.code}>
                      {account.code} — {account.name}
                    </option>
                  ))}
                </select>
              </div>

              {/* Tax Deduction Breakdown */}
              {Number(vendorPayAmount) > 0 && (
                <div className="p-3 bg-emerald-50/70 border border-emerald-200 rounded-xl space-y-1.5 text-[11px]">
                  <span className="font-bold text-emerald-950 block uppercase tracking-wide">
                    Double-Entry Tax Breakdown
                  </span>
                  <div className="flex justify-between text-emerald-900">
                    <span>Dr 21101 Accounts Payable (Gross):</span>
                    <span className="font-mono font-bold">{formatCurrency(Number(vendorPayAmount))}</span>
                  </div>
                  <div className="flex justify-between text-rose-800">
                    <span>Cr 21203 WHT Payable to FBR ({selectedVendor.whtRate || 0}%):</span>
                    <span className="font-mono font-bold">
                      -{formatCurrency(
                        Math.round((Number(vendorPayAmount) * (selectedVendor.whtExempt ? 0 : (selectedVendor.whtRate || 0))) / 100 * 100) / 100
                      )}
                    </span>
                  </div>
                  <div className="border-t border-emerald-200 pt-1 flex justify-between font-bold text-emerald-950">
                    <span>Cr {vendorPaymentAccountCode} Net Payable Disbursed:</span>
                    <span className="font-mono text-xs">
                      {formatCurrency(
                        Math.round(
                          (Number(vendorPayAmount) -
                            Math.round((Number(vendorPayAmount) * (selectedVendor.whtExempt ? 0 : (selectedVendor.whtRate || 0))) / 100 * 100) / 100) *
                            100
                        ) / 100
                      )}
                    </span>
                  </div>
                </div>
              )}

              <div>
                <label className="text-xs font-semibold text-[#71717A] block mb-1">
                  FBR CPR Number (Computerized Payment Receipt)
                </label>
                <input
                  type="text"
                  placeholder="e.g. CPR-IT-2026-009124"
                  value={vendorCprNumber}
                  onChange={(e) => setVendorCprNumber(e.target.value)}
                  className="w-full bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs font-mono"
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-[#71717A] block mb-1">Payment Reference / Memo</label>
                <input
                  type="text"
                  placeholder="e.g. Bank wire ref #99821 / Cheque clearance"
                  value={vendorPayMemo}
                  onChange={(e) => setVendorPayMemo(e.target.value)}
                  className="w-full bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
                <button
                  type="button"
                  onClick={() => setShowVendorPayModal(false)}
                  className="px-3 py-1.5 text-xs text-[#71717A]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingAction === "vendor_payment"}
                  className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg font-bold text-xs shadow-xs disabled:opacity-50"
                >
                  {submittingAction === "vendor_payment" ? "Posting…" : "Disburse & Deduct WHT"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: MANUAL BALANCED JOURNAL ENTRY BUILDER */}
      {/* ========================================================================= */}
      {showManualJournalModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl max-w-4xl w-full p-4 sm:p-6 space-y-4 shadow-2xl border border-[#E4E4E7] text-sm max-h-[90vh] overflow-y-auto overflow-x-hidden">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4E4E7]">
              <h3 className="text-base font-bold text-[#18181B] flex items-center gap-2">
                <Scale className="w-5 h-5 text-[#0D7A5F]" />
                New General Voucher (Balanced Double-Entry)
              </h3>
              <button onClick={() => setShowManualJournalModal(false)} className="text-[#71717A]">
                ✕
              </button>
            </div>

            <form onSubmit={handlePostManualJournal} className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-[1fr_200px]">
                <div>
                  <label className="text-xs font-semibold text-[#71717A] block mb-1">Entry Memo / Purpose *</label>
                  <input
                    type="text"
                    autoFocus
                    placeholder="e.g. Year-end tool depreciation, accrued utility expense, bank charge adjustment"
                    value={manualMemo}
                    onChange={(e) => setManualMemo(e.target.value)}
                    className="w-full bg-white p-2.5 rounded-lg border border-[#D4D4D8] text-sm"
                    required
                  />
                </div>

                <div>
                  <label className="text-xs font-semibold text-[#71717A] block mb-1">Voucher Date (PKT)</label>
                  <DateField
                    value={manualDate}
                    onChange={(e) => setManualDate(e.target.value)}
                    className="w-full bg-white p-2.5 rounded-lg border border-[#D4D4D8] text-sm"
                    required
                  />
                </div>
              </div>
              <p className="text-[11px] text-[#A1A1AA] -mt-2">
                The voucher posts into the fiscal period containing this date — set it to the day the entry belongs to, not necessarily today.
              </p>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-[#18181B]">Voucher Lines (Dr / Cr)</span>
                  <button
                    type="button"
                    onClick={() =>
                      setManualLines([...manualLines, { accountId: "", debit: "", credit: "", partyType: "", partyId: "" }])
                    }
                    className="text-[11px] font-bold text-[#0D7A5F] hover:underline"
                  >
                    + Add Line
                  </button>
                </div>

                <div className="hidden sm:flex gap-2 px-0.5 text-[11px] font-bold uppercase tracking-wider text-[#71717A]">
                  <span className="flex-1">Account</span>
                  <span className="w-36 shrink-0 text-right">Debit (PKR)</span>
                  <span className="w-36 shrink-0 text-right">Credit (PKR)</span>
                  {manualLines.length > 2 && <span className="w-[22px] shrink-0" />}
                </div>

                <div className="space-y-2">
                  {manualLines.map((line, idx) => (
                    <div key={idx} className="space-y-1.5">
                    <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
                      <AccountSelect
                        options={accounts
                          .filter((a) => a.level >= 4 && a.isActive !== false && !a.isControl)
                          .map((a) => ({ value: a.id, label: `${a.code} — ${a.name} (${a.type})` }))}
                        value={line.accountId}
                        onChange={(v) => {
                          const updated = [...manualLines];
                          updated[idx].accountId = v;
                          setManualLines(updated);
                        }}
                        required
                        className="bg-white p-2.5 rounded-lg border border-[#D4D4D8] text-sm font-semibold"
                      />
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        placeholder="0.00"
                        aria-label="Debit (PKR)"
                        value={line.debit}
                        onChange={(e) => {
                          const updated = [...manualLines];
                          updated[idx].debit = e.target.value;
                          if (e.target.value) updated[idx].credit = "";
                          setManualLines(updated);
                        }}
                        className="w-full sm:w-36 shrink-0 bg-white p-2.5 rounded-lg border border-[#D4D4D8] font-mono text-sm text-right"
                      />
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        placeholder="0.00"
                        aria-label="Credit (PKR)"
                        value={line.credit}
                        onChange={(e) => {
                          const updated = [...manualLines];
                          updated[idx].credit = e.target.value;
                          if (e.target.value) updated[idx].debit = "";
                          setManualLines(updated);
                        }}
                        className="w-full sm:w-36 shrink-0 bg-white p-2.5 rounded-lg border border-[#D4D4D8] font-mono text-sm text-right"
                      />
                      {manualLines.length > 2 && (
                        <button
                          type="button"
                          onClick={() => setManualLines(manualLines.filter((_, i) => i !== idx))}
                          className="text-rose-600 font-bold p-1"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
                      <select
                        value={line.partyType}
                        onChange={(e) => {
                          const updated = [...manualLines];
                          updated[idx].partyType = e.target.value;
                          updated[idx].partyId = "";
                          setManualLines(updated);
                        }}
                        className="bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A]"
                        aria-label="Party type (optional)"
                      >
                        <option value="">Party (optional)…</option>
                        <option value="customer">Customer</option>
                        <option value="vendor">Vendor</option>
                        <option value="technician">Technician</option>
                        <option value="care_of">Care-of</option>
                      </select>
                      {line.partyType && (
                        <select
                          value={line.partyId}
                          onChange={(e) => {
                            const updated = [...manualLines];
                            updated[idx].partyId = e.target.value;
                            setManualLines(updated);
                          }}
                          className="flex-1 bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs"
                          aria-label="Party"
                        >
                          <option value="">Select party…</option>
                          {(line.partyType === "customer"
                            ? partyOptions.customers
                            : line.partyType === "vendor"
                              ? partyOptions.vendors
                              : line.partyType === "technician"
                                ? partyOptions.technicians
                                : partyOptions.careOf
                          ).map((party: any) => (
                            <option key={party.id} value={party.id}>{party.name}</option>
                          ))}
                        </select>
                      )}
                    </div>
                    </div>
                  ))}
                </div>

                {/* Mathematical Parity Checker (values hoisted above) */}
                <div
                  className={`p-3 rounded-xl border flex flex-wrap items-center justify-between gap-2 text-sm font-mono font-bold ${
                    manualBalanced
                      ? "bg-emerald-50 text-emerald-950 border-emerald-200"
                      : "bg-rose-50 text-rose-950 border-rose-200"
                  }`}
                >
                  <span>Total Debit: {formatCurrency(manualTotalDebit)}</span>
                  <span>Total Credit: {formatCurrency(manualTotalCredit)}</span>
                  <span>
                    {manualTotalDebit === 0 && manualTotalCredit === 0
                      ? "Enter debit and credit lines — totals must match"
                      : manualBalanced
                        ? "✓ Balanced — ready to post"
                        : manualDiff < 0.01
                          ? "Add at least one debit and one credit line"
                          : `Difference: ${formatCurrency(manualDiff)} — not balanced yet`}
                  </span>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
                <button
                  type="button"
                  onClick={() => setShowManualJournalModal(false)}
                  className="px-3 py-1.5 text-xs text-[#71717A]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingAction === "manual_journal_entry" || !manualBalanced}
                  title={
                    manualBalanced
                      ? undefined
                      : "Totals must balance with at least one debit and one credit line"
                  }
                  className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg font-bold text-sm shadow-xs disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {submittingAction === "manual_journal_entry" ? "Posting…" : "Post General Voucher"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* FIELD SETTLEMENT & EXPENSE CLEARANCE SESSION MODAL */}
      {settlementJob && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white rounded-2xl max-w-xl w-full p-6 space-y-4 shadow-2xl border border-[#E4E4E7] max-h-[92vh] overflow-y-auto text-xs">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4E4E7]">
              <div>
                <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                  <Receipt className="w-4 h-4 text-[#0D7A5F]" />
                  Field Settlement & Expense Clearance — {settlementJob.jobNumber}
                </h3>
                <p className="text-xs text-[#71717A] mt-0.5">
                  Customer: {settlementJob.customer?.name} • Technician: {settlementJob.assignedTechnician?.name}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSettlementJob(null)}
                className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Compulsory Store Return Clearance Check */}
            {settlementJob.stockReturns?.some((sr: any) => !sr.acknowledgedAt) ? (
              <div className="space-y-3">
                <div className="p-4 bg-[#FEF2F2] border border-[#FECACA] rounded-xl text-xs text-[#991B1B] space-y-2.5">
                  <div className="flex items-center gap-2 font-bold text-sm text-[#991B1B]">
                    <Lock className="w-4 h-4 text-rose-600 shrink-0" />
                    <span>Accountant Clearance Locked — Store Return Required</span>
                  </div>
                  <p className="text-[11px] text-[#B91C1C] leading-relaxed">
                    Technician <strong>{settlementJob.assignedTechnician?.name || "Technician"}</strong> has unused items that must be checked in with the Warehouse Storekeeper.
                  </p>

                  <div className="p-2.5 bg-white rounded-lg border border-rose-200 text-[#18181B] space-y-1">
                    <span className="font-bold text-rose-900 block text-[10px] uppercase">
                      Pending Warehouse Return:
                    </span>
                    {settlementJob.stockReturns
                      ?.filter((sr: any) => !sr.acknowledgedAt)
                      .map((sr: any) => (
                        <div key={sr.id} className="text-xs">
                          <p className="font-semibold text-[#18181B]">{sr.item}</p>
                          <p className="text-[10px] text-[#71717A] font-mono">
                            Qty to return: {sr.qtyReturned} units
                          </p>
                        </div>
                      ))}
                  </div>

                  {settlementJob.stockReturns?.find((sr: any) => !sr.acknowledgedAt) && (
                    <button
                      type="button"
                      onClick={() =>
                        handleStorekeeperAcknowledge(
                          settlementJob.stockReturns.find((sr: any) => !sr.acknowledgedAt).id
                        )
                      }
                      className="w-full py-2.5 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg font-bold text-xs flex items-center justify-center gap-1.5 transition shadow-xs"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      Warehouse Storekeeper: Sign-Off & Acknowledge Return
                    </button>
                  )}
                </div>
              </div>
            ) : null}

            <form onSubmit={handleSubmitSettlement} className="space-y-4">
              {settlementJob.isFoc && (
                <div className="p-3.5 rounded-xl bg-purple-50 border border-purple-200 text-xs text-purple-900 flex items-start gap-2.5">
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-200 text-purple-800 uppercase tracking-wider shrink-0 mt-0.5">
                    FOC Order
                  </span>
                  <div>
                    <p className="font-semibold text-purple-900">
                      Free of Charge (Corporate / Care-Of Contract)
                    </p>
                    <p className="text-[11px] text-purple-700 mt-0.5">
                      End customer <strong>{settlementJob.customer?.name}</strong> pays <strong>PKR 0</strong> at completion. All billing and settlement are reconciled directly with the principal company ({settlementJob.careOfParty?.companyName || "Care-Of Company"}).
                    </p>
                  </div>
                </div>
              )}

              {/* Part A: Customer Payment */}
              <div className="bg-[#FAFAFA] p-3.5 rounded-xl border border-[#E4E4E7] space-y-2.5">
                <span className="text-xs font-bold text-[#18181B] uppercase tracking-wider block">
                  A. Customer Payment Collection
                </span>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-semibold text-[#71717A] block mb-1">Payment Status *</label>
                    <select
                      disabled={settlementJob.stockReturns?.some((sr: any) => !sr.acknowledgedAt)}
                      value={customerPaymentMeans}
                      onChange={(e) => {
                        setCustomerPaymentMeans(e.target.value);
                        if (e.target.value === "unmarked") setAmountCollected("0");
                      }}
                      className="w-full bg-white p-2 rounded-lg text-xs font-semibold border border-[#D4D4D8]"
                    >
                      <option value="cash">Cash on Hand (Account 11101)</option>
                      <option value="online">Online Bank Transfer</option>
                      <option value="cheque">Cheque / POS Card</option>
                      <option value="unmarked">Unmarked / Unpaid (Formal AR Invoice)</option>
                    </select>
                  </div>

                  <div>
                    <label className="text-xs font-semibold text-[#71717A] block mb-1">Amount Collected (PKR) *</label>
                    <input
                      type="number"
                      disabled={
                        customerPaymentMeans === "unmarked" ||
                        settlementJob.stockReturns?.some((sr: any) => !sr.acknowledgedAt)
                      }
                      value={amountCollected}
                      onChange={(e) => setAmountCollected(e.target.value)}
                      className="w-full bg-white p-2 rounded-lg text-sm font-mono font-bold border border-[#D4D4D8]"
                      required
                    />
                  </div>
                </div>
              </div>

              {(settlementJob.hisaabSettlements || []).some((h: any) => h.status === "field_reported") && (
                <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-900">
                  Technician field-reported{" "}
                  <strong>
                    PKR{" "}
                    {Number(
                      (settlementJob.hisaabSettlements || []).find((h: any) => h.status === "field_reported")
                        ?.amountCollected || 0
                    ).toLocaleString()}
                  </strong>{" "}
                  at completion (not yet posted). Saving confirms that same record and posts GL once.
                </div>
              )}

              {/* Leftover-stock block (client rule 2026-12-02): claim
                  clearance for this job is locked until the technician's
                  unaccounted stock is returned to the warehouse (or
                  reported misplaced). Cash settlement above is unaffected;
                  the hisaab API enforces the same block server-side. */}
              {settlementJob.stockClearance?.blocked && (
                <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-900 space-y-1.5">
                  <div className="flex items-center gap-2 font-bold text-sm text-rose-900">
                    <Lock className="w-4 h-4 text-rose-600 shrink-0" />
                    <span>Expense Clearance Locked — Leftover Stock Not Returned</span>
                  </div>
                  <p className="text-[11px] text-rose-800 leading-relaxed">
                    The technician still holds stock from this job that is neither used, returned
                    nor reported misplaced. This job&rsquo;s expense claims cannot be cleared until
                    it is accounted for:
                  </p>
                  <div className="p-2.5 bg-white rounded-lg border border-rose-200 text-[#18181B] space-y-1">
                    {(settlementJob.stockClearance.outstanding || []).map((o: any) => (
                      <div key={o.itemId} className="text-xs flex items-center justify-between">
                        <span className="font-semibold">{o.description}</span>
                        <span className="font-mono text-[11px] text-[#71717A]">Outstanding: {o.qty}</span>
                      </div>
                    ))}
                  </div>
                  {(settlementJob.stockClearance.misplacedUnpaid || []).length > 0 && (
                    <p className="text-[11px] text-rose-800">
                      Misplaced payment pending:{" "}
                      {settlementJob.stockClearance.misplacedUnpaid
                        .map((u: any) => `${u.qty}x ${u.item}`)
                        .join(", ")}
                      .
                    </p>
                  )}
                  {hasPermission("jobs.misplaced_item") && (
                    <button
                      type="button"
                      onClick={() => setMisplacedDrawerOpen(true)}
                      className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold transition shadow-2xs inline-flex items-center gap-1.5"
                    >
                      <AlertTriangle className="w-3.5 h-3.5" />
                      Report Misplaced Item
                    </button>
                  )}
                </div>
              )}

              {/* Part B: Technician In-App Logged Expense Claims — split
                  into Expenses and Commission sub-lists (client feedback
                  2026-12-02). ONE shared selection set (selectedPaidExpenses)
                  and the settlement maths are unchanged; only the grouping
                  and per-group selected subtotals are new. */}
              {settlementJob.expenseClaims?.length > 0 && (
                <div className="bg-[#FAFAFA] p-3.5 rounded-xl border border-[#E4E4E7] space-y-2">
                  {[
                    {
                      key: "expenses",
                      title: "B. Mobile-Logged Technician Expenses",
                      claims: (settlementJob.expenseClaims || []).filter(
                        (c: any) => !(c.category === "Commission" || c.source === "auto_commission")
                      ),
                    },
                    {
                      key: "commission",
                      title: "B2. Commission",
                      claims: (settlementJob.expenseClaims || []).filter(
                        (c: any) => c.category === "Commission" || c.source === "auto_commission"
                      ),
                    },
                  ]
                    .filter((group) => group.claims.length > 0)
                    .map((group) => (
                      <div key={group.key} className="space-y-2">                        <span className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center justify-between">
                          <span>{group.title}</span>
                          <span className="font-mono normal-case tracking-normal">
                            Pay now:{" "}
                            {formatCurrency(
                              group.claims
                                .filter((c: any) => selectedPaidExpenses.includes(c.id))
                                .reduce((s: number, c: any) => {
                                  const remaining = Math.max(0, c.amount - (c.paidAmount || 0));
                                  const raw = claimPayAmounts[c.id];
                                  const v = raw === undefined || raw === "" ? remaining : Number(raw);
                                  return s + (Number.isFinite(v) ? Math.min(Math.max(v, 0), remaining) : remaining);
                                }, 0)
                            )}
                          </span>
                        </span>
                        <div className="space-y-1.5 pt-1">
                          {group.claims.map((claim: any) => {
                            const remaining = Math.max(0, claim.amount - (claim.paidAmount || 0));
                            const checked = selectedPaidExpenses.includes(claim.id);
                            return (
                            <label
                              key={claim.id}
                              className={`flex items-center justify-between gap-2 p-2.5 bg-white rounded-lg border border-[#E4E4E7] text-xs ${
                                settlementJob.stockClearance?.blocked
                                  ? "opacity-60 cursor-not-allowed"
                                  : "cursor-pointer"
                              }`}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={Boolean(settlementJob.stockClearance?.blocked)}
                                  onChange={(e) => {
                                    if (e.target.checked) {
                                      setSelectedPaidExpenses([...selectedPaidExpenses, claim.id]);
                                    } else {
                                      setSelectedPaidExpenses(
                                        selectedPaidExpenses.filter((id) => id !== claim.id)
                                      );
                                    }
                                  }}
                                  className="w-4 h-4 rounded text-[#0D7A5F] accent-[#0D7A5F] disabled:opacity-40"
                                />
                                <span className="font-medium text-[#18181B]">
                                  {claim.category ? `${claim.category} · ` : ""}{claim.note}
                                  {claim.status === "partially_paid" && (
                                    <span className="block text-[10px] font-bold text-blue-700">
                                      Partially Paid — paid {formatCurrency(claim.paidAmount || 0)} · remaining {formatCurrency(remaining)}
                                    </span>
                                  )}
                                </span>
                              </div>
                              <span className="flex items-center gap-1.5 shrink-0">
                                <span className="text-[10px] font-semibold text-[#71717A]">Pay now</span>
                                <input
                                  type="number"
                                  min="0"
                                  max={remaining}
                                  step="any"
                                  value={claimPayAmounts[claim.id] ?? String(remaining)}
                                  disabled={!checked || Boolean(settlementJob.stockClearance?.blocked)}
                                  onClick={(e) => e.preventDefault()}
                                  onChange={(e) =>
                                    setClaimPayAmounts((prev) => ({ ...prev, [claim.id]: e.target.value }))
                                  }
                                  className="w-24 bg-white p-1.5 rounded-lg border border-[#D4D4D8] font-mono font-bold text-xs text-right disabled:opacity-40"
                                  title={`Remaining balance ${formatCurrency(remaining)} — lower it to pay part now; the rest stays pending for the technician`}
                                />
                                <span className="font-mono text-[10px] text-[#71717A] w-20 text-right">
                                  of {formatCurrency(remaining)}
                                </span>
                              </span>
                            </label>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                <p className="text-[11px] text-[#52525B]">
                  Pay-now defaults to each claim&apos;s full remaining balance. Lower it to pay part now — the
                  unpaid remainder stays pending under Technician Payable and can be cleared later from the
                  expenses queue. The total pay-now is checked against the disbursing account <em>before</em>{" "}
                  anything posts: if the money is not there, nothing is recorded and you can lower the amounts
                  and submit again.
                </p>
              </div>
              )}

              {/* Part C: Verbal Expenses */}
              <div className="bg-[#FAFAFA] p-3.5 rounded-xl border border-[#E4E4E7] space-y-2.5">
                <span className="text-xs font-bold text-[#18181B] uppercase tracking-wider block">
                  C. Verbal / Ad-hoc Field Expenses Told to Accountant
                </span>
                <div className="flex gap-2">
                  <input
                    type="number"
                    min="1"
                    placeholder="Amount"
                    value={newAdhocAmount}
                    onChange={(e) => setNewAdhocAmount(e.target.value)}
                    className="w-24 bg-white p-2 rounded-lg border border-[#D4D4D8] font-mono font-bold text-xs"
                  />
                  <input
                    type="text"
                    placeholder="Expense Description (e.g. Copper coupling, parking)"
                    value={newAdhocNote}
                    onChange={(e) => setNewAdhocNote(e.target.value)}
                    className="flex-1 bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs"
                  />
                  <button
                    type="button"
                    onClick={handleAddAdhocExpense}
                    className="px-3 py-1.5 bg-[#18181B] hover:bg-black text-white rounded-lg text-xs font-bold"
                  >
                    + Add
                  </button>
                </div>
                {adhocExpenses.map((adhoc, idx) => (
                  <div key={idx} className="flex items-center justify-between p-2 bg-white rounded-lg border text-xs">
                    <span>{adhoc.note}</span>
                    <span className="font-mono font-bold text-[#0D7A5F]">{formatCurrency(adhoc.amount)}</span>
                  </div>
                ))}
              </div>

              {/* Part D: Sync and Finalize */}
              <div className="p-3 bg-emerald-50/50 border border-emerald-200/70 rounded-xl space-y-1">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={syncAndLockJob}
                    onChange={(e) => setSyncAndLockJob(e.target.checked)}
                    className="w-4 h-4 mt-0.5 rounded text-[#0D7A5F] accent-[#0D7A5F]"
                  />
                  <div>
                    <span className="text-xs font-bold text-[#18181B] block">
                      Sync & Lock Record (Make Work Order Immutable & Invoiced)
                    </span>
                    <p className="text-[10px] text-[#52525B]">
                      Finalizes work order into read-only mode, posts revenue & expense debits to General Ledger, and generates official invoice INV-2026-XXXX.
                    </p>
                  </div>
                </label>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-[#E4E4E7]">
                <button
                  type="button"
                  onClick={() => setSettlementJob(null)}
                  className="px-3.5 py-1.5 text-xs text-[#71717A]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    isSubmittingSettlement ||
                    settlementJob.stockReturns?.some((sr: any) => !sr.acknowledgedAt)
                  }
                  className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold shadow-xs transition"
                >
                  {isSubmittingSettlement ? "Recording..." : "Record Settlement Clearance"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Report Misplaced Item from the hisaab stock block (notebook
          2026-12-27): reporting + collecting the misplaced payment is the
          way hisaab unblocks when inventory does not return. */}
      {settlementJob && (
        <ReportMisplacedItemDrawer
          isOpen={misplacedDrawerOpen}
          onClose={() => setMisplacedDrawerOpen(false)}
          job={settlementJob}
          actor={currentActor}
          onSuccess={() => {
            setMisplacedDrawerOpen(false);
            notify.success("Misplaced item recorded. Hisaab unblocks once no stock is outstanding.");
            void refreshSettlementJobAfterMisplaced();
          }}
        />
      )}

      {/* ========================================================================= */}
      {/* MODAL: RECORD CASHBOOK TRANSACTION (RECEIPT, PAYMENT, CONTRA TRANSFER)    */}
      {/* ========================================================================= */}
      {showRecordCashModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4 animate-in fade-in"
          role="dialog"
        >
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 space-y-4 shadow-2xl border border-[#E4E4E7] text-xs">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4E4E7]">
              <div>
                <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                  <Wallet className="w-4 h-4 text-[#0D7A5F]" />
                  Record Cashbook Entry
                </h3>
                <p className="text-[11px] text-[#71717A]">
                  Post a verified double-entry receipt, payment, or contra bank/cash transfer.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowRecordCashModal(false)}
                className="p-1 text-[#71717A] hover:text-[#18181B] rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Type Selector (Receipt, Payment, Transfer) */}
            <div className="grid grid-cols-3 gap-2 p-1 bg-[#F4F4F5] rounded-xl">
              <button
                type="button"
                onClick={() => { setCashFormType("receipt"); setCashFormContra(defaultContraFor("receipt")); }}
                className={cn(
                  "py-2 rounded-lg font-bold text-xs flex items-center justify-center gap-1.5 transition",
                  cashFormType === "receipt"
                    ? "bg-white text-emerald-800 shadow-xs"
                    : "text-[#71717A] hover:text-[#18181B]"
                )}
              >
                <ArrowDownLeft className="w-3.5 h-3.5 text-emerald-600" />
                Receipt (In)
              </button>
              <button
                type="button"
                onClick={() => { setCashFormType("payment"); setCashFormContra(defaultContraFor("payment")); }}
                className={cn(
                  "py-2 rounded-lg font-bold text-xs flex items-center justify-center gap-1.5 transition",
                  cashFormType === "payment"
                    ? "bg-white text-rose-800 shadow-xs"
                    : "text-[#71717A] hover:text-[#18181B]"
                )}
              >
                <ArrowUpRight className="w-3.5 h-3.5 text-rose-600" />
                Payment (Out)
              </button>
              <button
                type="button"
                onClick={() => setCashFormType("transfer")}
                className={cn(
                  "py-2 rounded-lg font-bold text-xs flex items-center justify-center gap-1.5 transition",
                  cashFormType === "transfer"
                    ? "bg-white text-[#18181B] shadow-xs"
                    : "text-[#71717A] hover:text-[#18181B]"
                )}
              >
                <ArrowLeftRight className="w-3.5 h-3.5 text-[#52525B]" />
                Transfer
              </button>
            </div>

            <form onSubmit={handleRecordCashTransaction} className="space-y-3.5 pt-1">
              {/* Cash Account Selection */}
              <div>
                <label className="font-semibold text-[#18181B] block mb-1">
                  {cashFormType === "transfer" ? "Source Cash / Bank Account *" : "Cash / Bank Account *"}
                </label>
                <select
                  value={cashFormAccount}
                  onChange={(e) => setCashFormAccount(e.target.value)}
                  className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#EDEDED] focus:bg-white focus:border-[#0D7A5F] focus:outline-none font-medium text-[#18181B]"
                >
                  {effectiveCashAccounts.map((account: any) => <option key={account.id || account.code} value={account.code}>{account.code} — {account.name}</option>)}
                </select>
              </div>

              {/* Transfer Target OR Contra Account */}
              {cashFormType === "transfer" ? (
                <div>
                  <label className="font-semibold text-[#18181B] block mb-1">
                    Destination Cash / Bank Account *
                  </label>
                  <select
                    value={cashFormTransferTo}
                    onChange={(e) => setCashFormTransferTo(e.target.value)}
                    className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#EDEDED] focus:bg-white focus:border-[#0D7A5F] focus:outline-none font-medium text-[#18181B]"
                  >
                    {effectiveCashAccounts.map((account: any) => <option key={account.id || account.code} value={account.code}>{account.code} — {account.name}</option>)}
                  </select>
                  <p className="text-[10px] text-[#71717A] mt-1">
                    Contra entry: will debit destination account and credit source account.
                  </p>
                </div>
              ) : (
                <div>
                  <label className="font-semibold text-[#18181B] block mb-1">
                    Contra General Ledger Account (Reason / Allocation) *
                  </label>
                  <AccountSelect
                    options={contraAccountOptions.map((acc: any) => ({ value: acc.code, label: `${acc.code} — ${acc.name}` }))}
                    value={cashFormContra}
                    onChange={setCashFormContra}
                    required
                    className="bg-[#F4F4F5] p-2.5 rounded-lg border border-[#EDEDED] focus:bg-white focus:border-[#0D7A5F] focus:outline-none font-medium text-[#18181B]"
                  />
                  <p className="text-[10px] text-[#71717A] mt-1">
                    Any active posting account from the chart of accounts
                    {cashFormType === "receipt" ? " (revenue, receivables, capital…)" : " (expenses, payables, drawings…)"}.
                  </p>
                </div>
              )}

              {/* Amount */}
              <div>
                <label className="font-semibold text-[#18181B] block mb-1">
                  Amount (PKR) *
                </label>
                <input
                  type="number"
                  min="1"
                  step="1"
                  placeholder="e.g. 15000"
                  value={cashFormAmount}
                  onChange={(e) => setCashFormAmount(e.target.value)}
                  className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#EDEDED] focus:bg-white focus:border-[#0D7A5F] focus:outline-none font-mono font-bold text-sm text-[#18181B]"
                  required
                />
              </div>

              {/* Counterparty Name */}
              <div>
                <label className="font-semibold text-[#18181B] block mb-1">
                  Counterparty / Person (Optional)
                </label>
                <input
                  type="text"
                  placeholder="e.g. Packages Mall, Ali Raza (Tech), Lahore Electric..."
                  value={cashFormParty}
                  onChange={(e) => setCashFormParty(e.target.value)}
                  className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#EDEDED] focus:bg-white focus:border-[#0D7A5F] focus:outline-none text-[#18181B]"
                />
              </div>

              {/* Memo */}
              <div>
                <label className="font-semibold text-[#18181B] block mb-1">
                  Narration / Description *
                </label>
                <input
                  type="text"
                  placeholder="Detailed description for the Cashbook journal voucher..."
                  value={cashFormMemo}
                  onChange={(e) => setCashFormMemo(e.target.value)}
                  className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#EDEDED] focus:bg-white focus:border-[#0D7A5F] focus:outline-none text-[#18181B]"
                  required
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-[#E4E4E7]">
                <button
                  type="button"
                  onClick={() => setShowRecordCashModal(false)}
                  className="px-3.5 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={cashFormSubmitting}
                  className="px-5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-xl text-xs font-bold shadow-xs transition disabled:opacity-50 flex items-center gap-1.5"
                >
                  <Check className="w-3.5 h-3.5" />
                  {cashFormSubmitting ? "Posting..." : "Post Cashbook Entry"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* ENTERPRISE MODAL: REVERSE JOURNAL ENTRY */}
      {/* ========================================================================= */}
      {reversingEntry && (
        <ReverseJournalEntryModal
          entry={reversingEntry}
          onClose={() => setReversingEntry(null)}
          onSuccess={(reversal) => {
            setReversingEntry(null);
            const rvNumber = reversal.voucherNumber || `#${reversal.id.slice(0, 8).toUpperCase()}`;
            setActionSuccessMsg(
              `Journal Entry reversed. Reversal voucher ${rvNumber} posted to General Ledger.`
            );
            notify.success(`Journal Entry reversed. Reversal voucher ${rvNumber} posted to General Ledger.`);
            loadData();
          }}
        />
      )}

      {/* COA HIERARCHY MANAGER MODAL */}
      <CoaManagerModal
        key={`${coaModalMode}-${selectedAccountToEdit?.id || "new"}`}
        isOpen={showCoaModal}
        mode={coaModalMode}
        accountToEdit={selectedAccountToEdit}
        allAccounts={coaFlat}
        onClose={() => setShowCoaModal(false)}
        onSuccess={() => loadData()}
      />
    </div>
  );
}
