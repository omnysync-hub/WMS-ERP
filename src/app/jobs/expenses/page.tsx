"use client";

import React, { Fragment, useState, useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import PageHeader from "@/components/layout/PageHeader";
import { useRole } from "@/contexts/RoleContext";
import { realtimeSync } from "@/lib/realtimeSync";
import { formatCurrency, formatDateTime, formatJobType, cn } from "@/lib/utils";
import { jobStageLabel } from "@/lib/jobStatus";
import {
  Receipt,
  User,
  Phone,
  Briefcase,
  Calendar,
  CheckCircle2,
  Clock,
  ExternalLink,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Check,
  X,
  Banknote,
  RefreshCw,
  Search,
  Lock,
  BookOpen,
  Printer,
} from "lucide-react";
import ImageLightboxModal from "@/components/modals/ImageLightboxModal";
import QuickExpenseDrawer from "@/components/drawers/QuickExpenseDrawer";
import DateField from "@/components/ui/DateField";
import TechnicianLedgerView from "@/components/jobs/TechnicianLedgerView";

interface ClaimItem {
  id: string;
  jobId: string;
  jobNumber: string;
  customerName: string;
  amount: number;
  note: string;
  category: string;
  source?: string | null;
  receiptUrl: string | null;
  receiptUrls?: string[];
  // Picture proof (module 12 §5): bodies load on demand; auto-petrol
  // resolves to bike meter pictures server-side.
  hasReceipt?: boolean;
  receiptCount?: number;
  receiptKind?: "receipt" | "meter" | null;
  expenseDate?: string;
  cashPendingBlocked?: boolean;
  cashPendingAmount?: number;
  payments?: Array<{
    id: string;
    amount: number;
    paidAt: string;
    paidBy: string;
    notes?: string | null;
    disbursingAccountCode?: string | null;
    disbursingAccountName?: string | null;
    voucherNumber?: string | null;
    auditorState?: string;
    auditorConfirmedBy?: string | null;
    auditorConfirmedAt?: string | null;
  }>;
  status: string;
  paidAt: string | null;
  createdAt: string;
  isPartial: boolean;
  // Partial payments (OBS-1, 2026-12-02): instalments against the SAME
  // claim row — paidAmount paid so far, remainingAmount still owed.
  paidAmount?: number;
  remainingAmount?: number;
  isJobCompleted?: boolean;
  // Stage eligibility (client rule 2026-12-12): only completed/closed
  // jobs come for clearance; daily unallocated claims stay clearable.
  clearanceEligible?: boolean;
  clearanceBlock?: { code: string; reason: string } | null;
  // Leftover-stock block (client rule 2026-12-02), attached by the API.
  stockBlocked?: boolean;
  stockOutstanding?: Array<{ description: string; qty: number }>;
  jobStatus?: string;
  lateAdjustment?: boolean;
  approvedBy?: string | null;
  approvedAt?: string | null;
  voidReason?: string | null;
  voidedBy?: string | null;
}

interface HandledJob {
  id: string;
  jobNumber: string;
  jobType: string;
  status: string;
  createdAt?: string;
  customer: {
    name: string;
    phone: string;
    addressText: string;
  };
  claims: ClaimItem[];
}

interface TechnicianSummary {
  id: string;
  name: string;
  phone: string;
  email: string;
  role: string;
  totalClaimed: number;
  totalPending: number;
  // Payable-now split of totalPending (expenses M4): clearable today,
  // stock-blocked, and late-awaiting-approval buckets.
  totalClearable?: number;
  totalStockBlocked?: number;
  totalLateUnapproved?: number;
  // Pending on jobs not yet completed — visible, clears on completion.
  totalPendingJobIncomplete?: number;
  totalPaid: number;
  totalPaidAllTime?: number;
  cashPendingAmount?: number;
  cashPendingCount?: number;
  cashPendingOldestAt?: string | null;
  totalCashBlockedPending?: number;
  hasPending: boolean;
  hasPendingJobIncomplete?: boolean;
  hasPartial: boolean;
  isAllCleared: boolean;
  claimsCount: number;
  // Commission split (client feedback 2026-12-02): commission claims are
  // presented in their own section, never inside Expense Claims.
  commissionClaimsCount?: number;
  commissionTotalClaimed?: number;
  commissionTotalPending?: number;
  commissionTotalPaid?: number;
  claims: ClaimItem[];
  jobs: HandledJob[];
}

/** Commission claims (auto per-job commission + manual commission claims)
 *  are identified by category / source — the same grouping key the ERP
 *  uses everywhere (GL 52103). Presentation only; clearance is unchanged. */
const isCommissionClaim = (c: { category?: string | null; source?: string | null }) =>
  c.category === "Commission" || c.source === "auto_commission";

/** "Tue 23 Dec 2026" for a YYYY-MM-DD expense day (PKT). */
function expenseDayLabel(day: string): string {
  const d = new Date(`${day}T12:00:00+05:00`);
  if (Number.isNaN(d.getTime())) return day;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Karachi",
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(d);
}

const pictureCache = new Map<string, { urls: string[]; labels: string[] }>();

/**
 * Claim picture thumbnail (module 12 §5): the actual picture shows in
 * the row — receipt photo for manual claims, bike meter photo(s) for
 * auto-petrol. Bodies load on demand per visible row and are cached;
 * click opens the lightbox with every picture.
 */
function ClaimPicture({
  claim,
  onOpen,
}: {
  claim: ClaimItem;
  onOpen: (urls: string[]) => void;
}) {
  const [urls, setUrls] = useState<string[]>(pictureCache.get(claim.id)?.urls || []);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!claim.hasReceipt || urls.length > 0) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/jobs/expenses?receiptFor=${claim.id}`);
        if (!res.ok) throw new Error("picture load failed");
        const json = await res.json();
        const list: string[] = json.receiptUrls || [];
        pictureCache.set(claim.id, { urls: list, labels: json.receiptLabels || [] });
        if (!cancelled) setUrls(list);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [claim.id, claim.hasReceipt]);

  if (!claim.hasReceipt) {
    const isFuel = claim.category === "Fuel" || claim.source === "auto_petrol";
    return (
      <span
        className={
          isFuel
            ? "text-amber-800 bg-amber-50 border border-amber-300 rounded px-1.5 py-0.5 text-[10px] font-bold"
            : "text-[#A1A1AA] text-[10px] italic"
        }
        title={isFuel ? "Petrol claim with no picture proof" : "No picture attached"}
      >
        No picture
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => urls.length > 0 && onOpen(urls)}
      className="relative inline-block rounded-lg overflow-hidden border border-[#E4E4E7] hover:border-[#0D7A5F] transition shadow-2xs"
      title={
        claim.receiptKind === "meter"
          ? `View bike meter picture${(claim.receiptCount || 1) > 1 ? "s" : ""}`
          : `View receipt picture${(claim.receiptCount || 1) > 1 ? "s" : ""}`
      }
    >
      {urls[0] ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={urls[0]} alt="Expense proof" className="w-10 h-10 object-cover block" />
      ) : (
        <span className="w-10 h-10 flex items-center justify-center bg-emerald-50 text-emerald-700">
          <ImageIcon className="w-4 h-4" />
        </span>
      )}
      {(claim.receiptCount || 0) > 1 && (
        <span className="absolute bottom-0 right-0 bg-black/70 text-white text-[9px] font-bold px-1 rounded-tl">
          {claim.receiptCount}
        </span>
      )}
      {failed && <span className="sr-only">Picture failed to load</span>}
    </button>
  );
}

export default function TechnicianExpensesPage() {
  const router = useRouter();
  const { activeRole, currentPersona, hasPermission } = useRole();
  const canViewFinancials = hasPermission("jobs.view_financials");
  const canApproveLateClaim = hasPermission("jobs.approve_late_claim");
  const canVoidClaim = hasPermission("jobs.void_expense_claim");
  // Module 12 §12 (2026-12-24): adding an expense on a technician's
  // behalf is Head Accounts only (admin excepted) — NOT the
  // accountant. The desk API enforces the same rule.
  const roleKey = String(activeRole || "").toLowerCase();
  const canFileExpense =
    roleKey === "head_accounts" ||
    roleKey === "admin" ||
    hasPermission("jobs.expense_claim_on_behalf");
  // Module 12 §11: Waiting Auditor is auditor/admin only.
  const canApproveVouchers =
    hasPermission("accounts.approve_vouchers") || roleKey === "auditor" || roleKey === "admin";

  const [dateParam, setDateParam] = useState<string>(() => {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Karachi",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  });

  const [isAllDates, setIsAllDates] = useState(true);
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const isRange = Boolean(fromDate || toDate);
  const scopeLabel = isRange
    ? `${fromDate || toDate} to ${toDate || fromDate}`
    : isAllDates
      ? "All dates"
      : dateParam;
  const [statusFilter, setStatusFilter] = useState<"all" | "pending" | "partial" | "cleared">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<{
    date: string;
    autoExpenseSettings?: { foodPerDay: number; petrolPerKm: number };
    summary: {
      totalClaimed: number;
      totalPending: number;
      totalClearable?: number;
      totalStockBlocked?: number;
      totalLateUnapproved?: number;
      totalPendingJobIncomplete?: number;
      totalPaid: number;
      totalCashPending?: number;
      totalCashBlockedPending?: number;
      cashPendingTechniciansCount?: number;
      activeTechniciansCount: number;
      pendingTechniciansCount: number;
      totalClaimsCount: number;
    };
    technicians: TechnicianSummary[];
  } | null>(null);

  // Expanded technician accordion state
  const [expandedTechIds, setExpandedTechIds] = useState<Record<string, boolean>>({});

  const [disbursingAccountCode, setDisbursingAccountCode] = useState<string>("11101");
  const [cashBankAccounts, setCashBankAccounts] = useState<
    Array<{ code: string; name: string; isDefault?: boolean; balance?: number }>
  >([]);
  const [successMsg, setSuccessMsg] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<string>("");
  const [chipMode, setChipMode] = useState<"pending" | "all">("pending");
  const [ledgerTech, setLedgerTech] = useState<{ id: string; name: string } | null>(null);

  // Lightbox Modal state
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxImages, setLightboxImages] = useState<string[]>([]);
  const [lightboxIndex, setLightboxIndex] = useState(0);

  const canCollectPayment = hasPermission("jobs.collect_payment");
  const [showAllTechChips, setShowAllTechChips] = useState(false);

  // Item 10: add-expense-on-behalf — pick one of the technician's jobs,
  // then the shared QuickExpenseDrawer files the claim on that job.
  const [addExpenseTarget, setAddExpenseTarget] = useState<{
    technicianId: string;
    technicianName: string;
    jobs: HandledJob[];
  } | null>(null);
  const [addExpenseJobId, setAddExpenseJobId] = useState<string>("");
  const [quickExpenseOpen, setQuickExpenseOpen] = useState(false);

  // Client-approved layout (2026-12-12 mockup): 1 Find technician →
  // technician card (tabs Pending & partial / Cleared / All, claims
  // grouped under job headers, tick to select) → 2 Payment panel →
  // 3 Payment vouchers. Selection belongs to one technician at a time;
  // switching technician clears it, exactly like the mockup.
  const [claimTabByTech, setClaimTabByTech] = useState<
    Record<string, "pending" | "cleared" | "all">
  >({});
  const [panelSelection, setPanelSelection] = useState<{ techId: string; claimIds: string[] }>({
    techId: "",
    claimIds: [],
  });
  const [payMode, setPayMode] = useState<"full" | "partial">("full");
  const [payPartialAmount, setPayPartialAmount] = useState("");
  const [payMethod, setPayMethod] = useState("Cash");
  const [payReference, setPayReference] = useState("");
  const [payDescription, setPayDescription] = useState("");
  // One flow (client confirmed 2026-12-15): pick a technician first;
  // selecting one isolates their card, clearing shows everyone again.
  const [selectedTechId, setSelectedTechId] = useState("");
  const [payConfirmOpen, setPayConfirmOpen] = useState(false);
  const [panelProcessing, setPanelProcessing] = useState(false);

  // Item 11: auditor confirmation queue (paid vouchers awaiting the
  // auditor's final confirmation).
  interface AuditorVoucher {
    journalEntryId: string;
    memo: string;
    postedBy: string;
    postedAt: string;
    total: number;
    payments: Array<{
      paymentId: string;
      claimId: string;
      amount: number;
      category: string;
      note: string;
      jobNumber: string;
      technicianName: string;
    }>;
  }
  const [auditorVouchers, setAuditorVouchers] = useState<AuditorVoucher[]>([]);
  const [auditorBusyId, setAuditorBusyId] = useState<string>("");
  const [sendBackFor, setSendBackFor] = useState<string>("");
  const [sendBackReason, setSendBackReason] = useState<string>("");

  async function fetchAuditorQueue() {
    try {
      // Page through the whole queue (pass4 D-13): a single capped
      // response hid newer vouchers behind 200 older ones.
      const all: any[] = [];
      let offset = 0;
      for (let page = 0; page < 20; page++) {
        const res = await fetch(`/api/jobs/expenses?auditorQueue=1&limit=500&offset=${offset}`);
        if (!res.ok) return;
        const json = await res.json();
        all.push(...(json.vouchers || []));
        if (!json.truncated || json.nextOffset == null) break;
        offset = json.nextOffset;
      }
      setAuditorVouchers(all);
    } catch {
      // keep the last good list on screen
    }
  }

  useEffect(() => {
    if (canApproveVouchers) fetchAuditorQueue();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canApproveVouchers]);

  async function handleAuditorAction(voucher: AuditorVoucher, action: "approve_voucher" | "send_back_voucher") {
    if (auditorBusyId) return;
    try {
      setAuditorBusyId(voucher.journalEntryId);
      const res = await fetch("/api/jobs/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          journalEntryId: voucher.journalEntryId,
          ...(action === "send_back_voucher" ? { reason: sendBackReason.trim() || undefined } : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Action failed");
      setSendBackFor("");
      setSendBackReason("");
      setSuccessMsg(
        action === "approve_voucher"
          ? `Voucher confirmed by auditor: ${formatCurrency(voucher.total)} is now final.`
          : `Voucher sent back: the payment was reversed and the claim(s) are pending again.`
      );
      setTimeout(() => setSuccessMsg(""), 8000);
      fetchAuditorQueue();
      fetchExpenses();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setAuditorBusyId("");
    }
  }

  async function fetchExpenses() {
    try {
      // Refresh must not blank the list (module 12 §2): only the very
      // first load shows the full spinner; later loads keep the data
      // (ticks, expansion, scroll) and spin the Refresh icon.
      setRefreshing(true);
      const url = isRange
        ? `/api/jobs/expenses?from=${fromDate || toDate}&to=${toDate || fromDate}`
        : `/api/jobs/expenses?date=${isAllDates ? "all" : dateParam}`;
      const res = await fetch(url);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to load expenses");
      }
      const json = await res.json();
      setData(json);
      setErrorMsg("");
      setLastUpdated(
        new Intl.DateTimeFormat("en-GB", {
          timeZone: "Asia/Karachi",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
        }).format(new Date())
      );
      // Item 9 (2026-12-08 batch): expense details stay COLLAPSED by
      // default — the client objected to every technician's breakdown
      // sitting open on load. Details open only when the user expands a
      // technician or clicks the "Pending Disbursal" summary card.
    } catch (e: any) {
      setErrorMsg(e.message || "Failed to load expenses");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    fetchExpenses();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateParam, isAllDates, fromDate, toDate]);

  // Disbursing accounts for the clearance payout (items 7+8, 2026-12-08
  // batch): the FULL chart-derived cash & bank list with live balances
  // from /api/accounting-config (cashBankAccounts — readable by any
  // signed-in role). The older source, the onboarding-configured
  // FinancialAccount list, only held the few accounts set up there, which
  // is why accounts were "not showing completely". Fallbacks kept:
  // financialAccounts, then the accounts cashbook view.
  async function fetchCashBankAccounts() {
    let cancelled = false;
    await (async () => {
      let list: Array<{ code: string; name: string; isDefault?: boolean; balance?: number }> = [];
      try {
        const res = await fetch("/api/accounting-config");
        if (res.ok) {
          const data = await res.json();
          list = (data.cashBankAccounts || []).map((a: any) => ({
            code: a.code,
            name: a.name,
            isDefault: Boolean(a.isDefault),
            balance: typeof a.balance === "number" ? a.balance : undefined,
          }));
          if (list.length === 0) {
            list = (data.financialAccounts || [])
              .filter((fa: any) => fa.isActive !== false && fa.ledgerAccount?.code)
              .map((fa: any) => ({
                code: fa.ledgerAccount.code,
                name: fa.name || fa.ledgerAccount.name,
                isDefault: Boolean(fa.isDefault),
              }));
          }
        }
      } catch {
        // fall through to the cashbook view
      }
      if (list.length === 0) {
        try {
          const res = await fetch("/api/accounts?view=cashbook");
          if (res.ok) {
            const data = await res.json();
            list = (data.cashAccounts || []).map((a: any) => ({ code: a.code, name: a.name }));
          }
        } catch {
          // keep the built-in defaults in the select
        }
      }
      // 11105 Cash with Technicians is the field-collection clearing
      // account, not a payout drawer/bank — never offer it as the
      // account an expense payout is paid from on this page.
      list = list.filter((a) => a.code !== "11105");
      if (cancelled || list.length === 0) return;
      setCashBankAccounts(list);
      setDisbursingAccountCode((current) => {
        if (current && list.some((a) => a.code === current)) return current;
        return list.find((a) => a.isDefault)?.code || list[0].code;
      });
    })();
  }

  useEffect(() => {
    fetchCashBankAccounts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ledger print (module 12 §13): A4 LANDSCAPE, 12px, repeating
  // header row, opening/closing + totals — built from the same ledger
  // API the full view reads, printed in an isolated iframe so no app
  // chrome leaks in.
  async function printTechnicianLedger(tech: { id: string; name: string }) {
    try {
      const res = await fetch(`/api/technicians/${tech.id}/ledger`, { cache: "no-store" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Could not load the ledger for printing.");
      const esc = (v: unknown) =>
        String(v ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch] as string);
      const money = (n: number) => esc(formatCurrency(n || 0));
      const rows = (body.lines || [])
        .map(
          (l: any) => `<tr>
            <td>${esc(formatDateTime(l.date))}</td>
            <td>${esc(l.kind)}${l.category ? ` · ${esc(l.category)}` : ""}<br/><span class="muted">${esc(l.description)}</span></td>
            <td>${esc(l.jobNumber || "—")}</td>
            <td class="r">${l.amount === 0 ? "—" : money(l.amount)}</td>
            <td class="r"><strong>${money(l.runningBalance)}</strong></td>
          </tr>`
        )
        .join("");
      const cashPending =
        (data?.technicians || []).find((t) => t.id === tech.id)?.cashPendingAmount || 0;
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"/>
        <title>Technician Ledger — ${esc(tech.name)}</title>
        <style>
          @page { size: A4 landscape; margin: 10mm; }
          body { font-family: Arial, sans-serif; font-size: 12px; color: #18181B; margin: 0; }
          h1 { font-size: 18px; margin: 0 0 2px; }
          .muted { color: #71717A; font-size: 11px; }
          table { width: 100%; border-collapse: collapse; margin-top: 10px; }
          thead { display: table-header-group; }
          th, td { border-bottom: 1px solid #E4E4E7; padding: 5px 6px; text-align: left; vertical-align: top; }
          th { background: #F9FAFB; text-transform: uppercase; font-size: 10px; letter-spacing: .04em; }
          .r { text-align: right; font-family: monospace; white-space: nowrap; }
          tr { page-break-inside: avoid; }
          .totals { margin-top: 12px; font-size: 12px; line-height: 1.7; }
          .sign { margin-top: 36px; display: flex; gap: 60px; }
          .sign div { border-top: 1px solid #18181B; padding-top: 4px; width: 220px; }
        </style></head><body>
        <h1>Technician Ledger — ${esc(tech.name)}</h1>
        <div class="muted">Work Man Services · Field expenses khata · printed ${esc(formatDateTime(new Date().toISOString()))} PKT · Positive balance = company owes the technician</div>
        ${cashPending > 0 ? `<div style="margin-top:8px;font-weight:bold;color:#9F1239">Cash pending (collected, not handed over): ${money(cashPending)} — expense payout blocked</div>` : ""}
        <table><thead><tr><th>Date</th><th>Entry</th><th>Job</th><th class="r">Amount</th><th class="r">Balance</th></tr></thead>
        <tbody>
          <tr><td colspan="4">Opening balance</td><td class="r">${money(body.openingBalance)}</td></tr>
          ${rows}
          <tr><td colspan="4"><strong>Closing balance</strong></td><td class="r"><strong>${money(body.closingBalance)}</strong></td></tr>
        </tbody></table>
        <div class="totals">
          Total claimed ${money(body.totals?.totalClaimed)} · Total paid ${money(body.totals?.totalPaid)} · Remaining ${money(body.totals?.totalRemaining)}<br/>
          Expenses claimed/paid/remaining: ${money(body.totals?.expenseClaimed)} / ${money(body.totals?.expensePaid)} / ${money(body.totals?.expenseRemaining)} ·
          Commission: ${money(body.totals?.commissionClaimed)} / ${money(body.totals?.commissionPaid)} / ${money(body.totals?.commissionRemaining)}
        </div>
        <div class="sign"><div>Prepared by</div><div>Checked by (Auditor)</div><div>Technician signature</div></div>
        </body></html>`;
      const iframe = document.createElement("iframe");
      iframe.setAttribute("style", "position:fixed;left:-9999px;top:0;width:1200px;height:850px;border:0;");
      document.body.appendChild(iframe);
      const doc = iframe.contentWindow?.document;
      if (!doc) return;
      doc.open();
      doc.write(html);
      doc.close();
      setTimeout(() => {
        try {
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
        } finally {
          setTimeout(() => document.body.contains(iframe) && document.body.removeChild(iframe), 3000);
        }
      }, 250);
    } catch (err: any) {
      alert(err.message || "Ledger print failed");
    }
  }

  // One Refresh = claims + auditor queue (auditor only) + pay-from
  // account balances (module 12 §2).
  async function refreshAll() {
    await Promise.all([
      fetchExpenses(),
      fetchCashBankAccounts(),
      ...(canApproveVouchers ? [fetchAuditorQueue()] : []),
    ]);
  }

  // Real-time synchronization subscription
  useEffect(() => {
    const unsub = realtimeSync.subscribe((evt) => {
      if (
        evt.type === "EXPENSE_CLEARED" ||
        evt.type === "JOB_UPDATED" ||
        evt.message?.toLowerCase().includes("expense")
      ) {
        fetchExpenses();
        if (canApproveVouchers) fetchAuditorQueue();
      }
    });
    return () => unsub();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateParam, isAllDates, fromDate, toDate, canApproveVouchers]);

  const toggleExpand = (techId: string) => {
    setExpandedTechIds((prev) => ({ ...prev, [techId]: !prev[techId] }));
  };

  const handleApproveLateClaim = async (claim: ClaimItem) => {
    try {
      const res = await fetch(`/api/jobs/${claim.jobId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve_late_claim", claimId: claim.id }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to approve late claim");
      }
      setSuccessMsg("Late claim approved. It can now be cleared.");
      setTimeout(() => setSuccessMsg(""), 6000);
      fetchExpenses();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const handleVoidClaim = async (claim: ClaimItem) => {
    try {
      const res = await fetch(`/api/jobs/${claim.jobId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "void_expense_claim", claimId: claim.id }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to void claim");
      }
      setSuccessMsg("Claim voided.");
      setTimeout(() => setSuccessMsg(""), 6000);
      fetchExpenses();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const openLightbox = (urlOrUrls: string | string[], initialIndex = 0) => {
    const list = Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls];
    const valid = list.filter(Boolean);
    if (valid.length === 0) return;
    setLightboxImages(valid);
    setLightboxIndex(Math.min(initialIndex, valid.length - 1));
    setLightboxOpen(true);
  };

  if (!canViewFinancials) {
    return (
      <div className="p-8 max-w-xl mx-auto text-center space-y-3">
        <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center mx-auto border border-rose-200">
          <Lock className="w-6 h-6" />
        </div>
        <h3 className="text-base font-bold text-[#18181B]">
          Technician Field Expenses Clearance Restricted
        </h3>
        <p className="text-xs text-[#71717A]">
          This section requires the jobs.view_financials permission. Please contact your administrator.
        </p>
        <button
          type="button"
          onClick={() => router.push("/jobs")}
          className="px-4 py-2 bg-[#0D7A5F] text-white rounded-lg text-xs font-bold hover:bg-emerald-700 transition"
        >
          Return to Work Orders
        </button>
      </div>
    );
  }

  // One technician's claims: Expense/Commission, then DATE-WISE
  // (module 12 §7, newest expense day first), then by job. Cleared
  // tab includes partially-paid claims so their instalments show in
  // the cleared register too (§6).
  const techClaimGroups = (tech: TechnicianSummary) => {
    const tab = claimTabByTech[tech.id] || "pending";
    const inTab = (c: ClaimItem) =>
      tab === "all"
        ? true
        : tab === "cleared"
          ? c.status === "paid" || c.status === "partially_paid"
          : c.status === "pending" || c.status === "partially_paid";
    const visible = tech.claims.filter(inTab);
    const jobGroupsOf = (rows: ClaimItem[]) => {
      const byJob = new Map<string, ClaimItem[]>();
      for (const c of rows) {
        const key = c.jobId || "__daily__";
        byJob.set(key, [...(byJob.get(key) || []), c]);
      }
      return [...byJob.entries()].map(([key, jobRows]) => {
        const first = jobRows[0];
        return {
          key,
          jobId: first.jobId || null,
          jobNumber: first.jobId ? first.jobNumber : "Daily — no job",
          customerName: first.jobId ? first.customerName : "Food / petrol for the day",
          jobStatus: first.jobStatus,
          clearanceEligible: first.clearanceEligible !== false,
          stockBlocked: Boolean(first.stockBlocked),
          stockOutstanding: first.stockOutstanding || [],
          rows: jobRows,
          pendingTotal: jobRows
            .filter((c) => c.status === "pending" || c.status === "partially_paid")
            .reduce((sum, c) => sum + (c.remainingAmount ?? c.amount), 0),
        };
      });
    };
    const dateGroupsOf = (rows: ClaimItem[]) => {
      const byDay = new Map<string, ClaimItem[]>();
      for (const c of rows) {
        const day = c.expenseDate || c.createdAt.slice(0, 10);
        byDay.set(day, [...(byDay.get(day) || []), c]);
      }
      return [...byDay.entries()]
        .sort((a, b) => (a[0] < b[0] ? 1 : -1))
        .map(([day, dayRows]) => ({
          day,
          label: expenseDayLabel(day),
          rows: dayRows,
          pendingTotal: dayRows
            .filter((c) => c.status === "pending" || c.status === "partially_paid")
            .reduce((sum, c) => sum + (c.remainingAmount ?? c.amount), 0),
          clearedTotal: dayRows.reduce((sum, c) => sum + (c.paidAmount || 0), 0),
          jobGroups: jobGroupsOf(dayRows),
        }));
    };
    return [
      { key: "expenses", title: "Expense Claims", rows: visible.filter((c) => !isCommissionClaim(c)) },
      { key: "commission", title: "Commission", rows: visible.filter((c) => isCommissionClaim(c)) },
    ]
      .filter((g) => g.rows.length > 0)
      .map((g) => ({
        ...g,
        subtotal: g.rows.reduce((sum, c) => sum + c.amount, 0),
        dateGroups: dateGroupsOf(g.rows),
      }));
  };

  // A claim can be ticked for the Payment panel only when clearance is
  // actually open for it: pending, stage-eligible, stock returned.
  const isPanelSelectable = (c: ClaimItem) =>
    (c.status === "pending" || c.status === "partially_paid") &&
    c.clearanceEligible !== false &&
    !c.stockBlocked &&
    !c.cashPendingBlocked &&
    !(c.lateAdjustment && !c.approvedAt);

  const togglePanelClaim = (techId: string, claimId: string, checked: boolean) => {
    setPanelSelection((prev) => {
      const base = prev.techId === techId ? prev.claimIds : [];
      return {
        techId,
        claimIds: checked ? [...new Set([...base, claimId])] : base.filter((id) => id !== claimId),
      };
    });
  };

  const selectedTech =
    (data?.technicians || []).find((t) => t.id === selectedTechId) || null;

  // Selecting a technician (chip or search match) isolates their card
  // and opens it; ticked claims belong to one technician, so switching
  // technician clears the tick selection.
  const selectTechnician = (techId: string) => {
    setSelectedTechId(techId);
    setSearchQuery("");
    setStatusFilter("all");
    setExpandedTechIds((prev) => ({ ...prev, [techId]: true }));
    if (panelSelection.techId !== techId) {
      setPanelSelection({ techId, claimIds: [] });
    }
    setTimeout(() => {
      document
        .getElementById(`tech-card-${techId}`)
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 50);
  };

  const panelTech = (data?.technicians || []).find((t) => t.id === panelSelection.techId) || null;
  const panelClaims = panelTech
    ? panelTech.claims.filter(
        (c) => panelSelection.claimIds.includes(c.id) && isPanelSelectable(c)
      )
    : [];
  const panelTotal = panelClaims.reduce((sum, c) => sum + (c.remainingAmount ?? c.amount), 0);
  const panelPayNow =
    payMode === "partial"
      ? Math.min(Math.max(0, Number(payPartialAmount) || 0), panelTotal)
      : panelTotal;

  async function executePanelPayment() {
    if (panelClaims.length === 0 || panelProcessing || panelPayNow <= 0) return;
    try {
      setPanelProcessing(true);
      // Description first so the journal memo reads as the payment's
      // purpose, then method/reference in brackets.
      const methodRef = [payMethod, payReference.trim()].filter(Boolean).join(" · ");
      const notes = payDescription.trim()
        ? `${payDescription.trim()} [${methodRef}]`
        : methodRef;
      const res = await fetch("/api/jobs/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "clear_claims_bulk",
          claimIds: panelClaims.map((c) => c.id),
          disbursingAccountCode,
          paymentNotes: notes,
          ...(payMode === "partial" ? { amountToPay: panelPayNow } : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Payment failed");
      setPayConfirmOpen(false);
      setPanelSelection({ techId: panelSelection.techId, claimIds: [] });
      setPayPartialAmount("");
      setPayReference("");
      setPayDescription("");
      setSuccessMsg(
        `Paid ${formatCurrency(json.totalPaid || 0)} to ${panelTech?.name || "technician"} across ${json.clearedCount} claim(s) — voucher posted to the General Ledger and sent for auditor confirmation.` +
          (json.failedCount ? ` ${json.failedCount} claim(s) could not be paid and stay pending.` : "")
      );
      setTimeout(() => setSuccessMsg(""), 8000);
      fetchExpenses();
      fetchCashBankAccounts();
      if (canApproveVouchers) fetchAuditorQueue();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setPanelProcessing(false);
    }
  }

  const digitsOnly = (v: string) => v.replace(/\D/g, "").replace(/^92/, "0");

  // Filter technicians based on search and status
  const filteredTechnicians = (data?.technicians || []).filter((tech) => {
    // One flow: a selected technician's card is the only one shown.
    if (selectedTechId && tech.id !== selectedTechId) return false;
    // Technicians with no activity in scope stay findable (search /
    // All-technicians chips) but don't pad the default list.
    if (
      chipMode === "pending" &&
      !searchQuery.trim() &&
      tech.claimsCount === 0 &&
      tech.jobs.length === 0 &&
      (tech.cashPendingAmount || 0) <= 0
    )
      return false;
    // Search query
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const matchName = tech.name.toLowerCase().includes(q);
      const matchPhone =
        tech.phone.includes(q) ||
        (digitsOnly(searchQuery).length >= 3 &&
          digitsOnly(tech.phone || "").includes(digitsOnly(searchQuery)));
      const matchJob = tech.jobs.some(
        (j) =>
          j.jobNumber.toLowerCase().includes(q) ||
          j.customer.name.toLowerCase().includes(q)
      );
      const matchClaim = tech.claims.some(
        (c) =>
          c.note.toLowerCase().includes(q) ||
          c.category.toLowerCase().includes(q)
      );
      if (!matchName && !matchPhone && !matchJob && !matchClaim) return false;
    }

    // Status filter
    if (statusFilter === "pending") return tech.hasPending;
    if (statusFilter === "partial") return tech.hasPartial;
    // Cleared = ANY cleared money in scope (module 12 §6), not only
    // technicians who are entirely cleared.
    if (statusFilter === "cleared")
      return (tech.totalPaid || 0) > 0 || tech.claims.some((c) => c.status === "paid");

    return true;
  });

  // Clickable search matches for the Find technician box (name/phone,
  // phone digit-normalised so 03xx and +92 3xx both match).
  const searchMatches = searchQuery.trim()
    ? (data?.technicians || [])
        .filter((t) => {
          const q = searchQuery.trim().toLowerCase();
          const qDigits = digitsOnly(searchQuery);
          return (
            t.name.toLowerCase().includes(q) ||
            (qDigits.length >= 3 && digitsOnly(t.phone || "").includes(qDigits))
          );
        })
        .slice(0, 8)
    : [];

  // Stock-blocked / late-unapproved pending totals from the server
  // buckets (expenses M4): eligible claims only, mutually exclusive
  // with the clearable figure — the old client-side sum also counted
  // waiting-job claims, double-presenting the same rupees.
  const stockBlockedPending = data?.summary.totalStockBlocked ?? 0;
  const lateUnapprovedPending = data?.summary.totalLateUnapproved ?? 0;

  return (
    <div className="space-y-4 w-full max-w-[1600px] mx-auto p-3 sm:p-4">
      {/* Enterprise Page Header */}
      <PageHeader
        breadcrumbs={[
          { label: "Jobs", href: "/jobs" },
          { label: "Technician Field Expenses" },
        ]}
        title="Technician Field Expenses & Clearance"
        subtitle="Technician expense claims, date-wise. Only completed / closed jobs clear; daily food/petrol clears any day. Cash a technician collected but has not handed over blocks his payout."
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            {lastUpdated && (
              <span className="text-[11px] text-[#71717A] font-mono">Updated {lastUpdated} PKT</span>
            )}
            <button
              type="button"
              onClick={refreshAll}
              disabled={refreshing}
              className="h-8 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-2xs"
            >
              <RefreshCw className={cn("w-3.5 h-3.5 text-[#0D7A5F]", refreshing && "animate-spin")} />
              Refresh
            </button>
          </div>
        }
      />

      {/* Success Notification Alert */}
      {successMsg && (
        <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-900 font-bold flex items-center justify-between animate-in fade-in">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{successMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setSuccessMsg("")}
            className="text-emerald-700 hover:text-emerald-900"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-900 font-semibold flex items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            {data
              ? `Could not refresh — showing data from ${lastUpdated || "earlier"}. ${errorMsg}`
              : `Could not load field expenses. ${errorMsg}`}
          </span>
          <button type="button" onClick={refreshAll} className="font-bold underline shrink-0">
            Retry
          </button>
        </div>
      )}

      {/* Auto fuel state (client batch 2026-12-12): when the per-km rate
          is unset, auto petrol silently never appears — say so plainly. */}
      {data?.autoExpenseSettings && data.autoExpenseSettings.petrolPerKm <= 0 && (
        <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 flex items-center gap-2 flex-wrap">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>
            <strong>Per-km rate not set — auto fuel expense is off.</strong> Bike meter readings
            are recorded, but no fuel claim is created until the rate is set.
          </span>
          <Link href="/settings/auto-expenses" className="font-bold text-[#0D7A5F] underline">
            Set it in Settings → Auto Expenses
          </Link>
        </div>
      )}

      {/* KPI Financial Overview Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {/* Card 1: Pending Disbursal — click to open the pending
            technicians' expense details (item 9, 2026-12-08 batch:
            details stay closed until this is clicked). */}
        <button
          type="button"
          onClick={() => {
            const pending: Record<string, boolean> = {};
            (data?.technicians || []).forEach((t) => {
              if (t.hasPending) pending[t.id] = true;
            });
            setExpandedTechIds((prev) => ({ ...prev, ...pending }));
            setSelectedTechId("");
            setStatusFilter("pending");
            document
              .getElementById("tech-breakdown")
              ?.scrollIntoView({ behavior: "smooth", block: "start" });
          }}
          className="p-3 rounded-xl bg-white border border-amber-200 shadow-xs space-y-0.5 relative overflow-hidden text-left hover:border-amber-400 hover:shadow-sm transition cursor-pointer"
          title="Show the pending technicians' expense details"
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-amber-900 uppercase tracking-wider">
              Pending to pay · {scopeLabel} (expense date)
            </span>
            <div className="w-6 h-6 rounded-lg bg-amber-50 text-amber-700 flex items-center justify-center border border-amber-200">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <div className="text-xl font-black font-mono text-amber-950">
            {formatCurrency(data?.summary.totalClearable ?? data?.summary.totalPending ?? 0)}
          </div>
          <p className="text-[11px] text-amber-800">
            {data?.summary.pendingTechniciansCount || 0} technicians with pending payouts — click to view details
          </p>
          {(data?.summary.totalPendingJobIncomplete || 0) > 0 && (
            <p className="text-[11px] font-semibold text-zinc-600">
              + {formatCurrency(data?.summary.totalPendingJobIncomplete || 0)} on jobs not yet
              completed — clears when those jobs complete
            </p>
          )}
          {stockBlockedPending > 0 && (
            <p className="text-[11px] font-semibold text-rose-700">
              {formatCurrency(stockBlockedPending)} blocked — leftover stock not returned
            </p>
          )}
          {lateUnapprovedPending > 0 && (
            <p className="text-[11px] font-semibold text-rose-700">
              {formatCurrency(lateUnapprovedPending)} awaiting manager approval (late claims)
            </p>
          )}
          {(data?.summary.totalCashBlockedPending || 0) > 0 && (
            <p className="text-[11px] font-semibold text-rose-700">
              {formatCurrency(data?.summary.totalCashBlockedPending || 0)} blocked — technician
              holding collected cash ({formatCurrency(data?.summary.totalCashPending || 0)} cash
              pending with {data?.summary.cashPendingTechniciansCount || 0} technician(s))
            </p>
          )}
        </button>

        {/* Card 2: Disbursed / Cleared */}
        <div className="p-3 rounded-xl bg-white border border-emerald-200 shadow-xs space-y-0.5 relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-emerald-900 uppercase tracking-wider">
              Paid (cleared) · {scopeLabel} (paid date)
            </span>
            <div className="w-6 h-6 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center border border-emerald-200">
              <CheckCircle2 className="w-4 h-4" />
            </div>
          </div>
          <div className="text-xl font-black font-mono text-emerald-950">
            {formatCurrency(data?.summary.totalPaid || 0)}
          </div>
          <p className="text-[11px] text-emerald-800">
            Instalments paid in this scope — see Cleared tab per technician
          </p>
        </div>

        {/* Card 3: Total Gross Claimed */}
        <div className="p-3 rounded-xl bg-white border border-[#E4E4E7] shadow-xs space-y-0.5 relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider">
              Total claimed · {scopeLabel} (expense date)
            </span>
            <div className="w-6 h-6 rounded-lg bg-zinc-50 text-[#71717A] flex items-center justify-center border border-zinc-200">
              <Receipt className="w-4 h-4" />
            </div>
          </div>
          <div className="text-xl font-black font-mono text-[#18181B]">
            {formatCurrency(data?.summary.totalClaimed || 0)}
          </div>
          <p className="text-[11px] text-[#71717A]">
            {data?.summary.totalClaimsCount || 0} items logged from mobile app
          </p>
        </div>

        {/* Card 4: Active Technicians */}
        <div className="p-3 rounded-xl bg-white border border-blue-200 shadow-xs space-y-0.5 relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-blue-900 uppercase tracking-wider">
              Technicians
            </span>
            <div className="w-6 h-6 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center border border-blue-200">
              <User className="w-4 h-4" />
            </div>
          </div>
          <div className="text-xl font-black font-mono text-blue-950">
            {data?.summary.activeTechniciansCount || 0}
          </div>
          <p className="text-[11px] text-blue-800">
            With claims or jobs in {scopeLabel}
          </p>
        </div>
      </div>

      {/* ══════════ 1 · FIND TECHNICIAN (client layout 2026-12-12) ══════════ */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-3 sm:p-4 shadow-xs space-y-3">
        <div>
          <h3 className="text-sm font-bold text-[#18181B]">
            <span className="text-[#0D7A5F]">1 ·</span> Find technician
          </h3>
          <p className="text-[11px] text-[#71717A] mt-0.5">
            Search by name or phone, or pick from the chips. Their claims open below — tick claims
            and pay from the Clear Payments panel.
          </p>
        </div>
        <div className="relative max-w-xl">
          <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && searchMatches[0]) selectTechnician(searchMatches[0].id);
            }}
            placeholder="Search technician name or phone..."
            className="w-full pl-9 pr-8 py-2 rounded-lg border border-[#D4D4D8] bg-[#FAFAFA] text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[#71717A] hover:text-[#18181B]"
              title="Clear search"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        {searchQuery.trim() && searchMatches.length === 0 && (
          <p className="text-[11px] text-[#71717A]">No technician matches “{searchQuery.trim()}”.</p>
        )}
        {searchMatches.length > 0 && (
          <div className="max-w-md rounded-lg border border-[#E4E4E7] divide-y divide-[#F4F4F5] overflow-hidden">
            {searchMatches.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => selectTechnician(t.id)}
                className="w-full px-3 py-2 bg-white hover:bg-emerald-50 text-left text-xs flex items-center justify-between gap-2 transition"
              >
                <span className="font-bold text-zinc-900">
                  {t.name}
                  <span className="font-mono font-semibold text-[#71717A]"> · {t.phone}</span>
                </span>
                {t.hasPending && (
                  <span className="font-mono font-bold text-amber-900">
                    {formatCurrency(t.totalPending)} pending
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        {selectedTechId && (
          <div className="flex items-center gap-2 flex-wrap text-xs bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
            <span className="font-semibold text-emerald-950">
              {selectedTech ? (
                <>
                  Showing <strong>{selectedTech.name}</strong>
                  {selectedTech.hasPending
                    ? ` · ${formatCurrency(selectedTech.totalPending)} pending`
                    : " · nothing pending"}
                </>
              ) : (
                "Selected technician has no claims in this date scope."
              )}
            </span>
            <button
              type="button"
              onClick={() => setSelectedTechId("")}
              className="ml-auto px-2.5 py-1 rounded-full bg-white hover:bg-zinc-100 border border-zinc-300 text-[11px] font-bold text-zinc-700 transition inline-flex items-center gap-1"
            >
              <X className="w-3 h-3" />
              Clear selection — show all technicians
            </button>
          </div>
        )}
        {(data?.technicians || []).length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="inline-flex rounded-lg bg-[#E4E4E7]/70 p-0.5 text-[11px] font-semibold">
              <button
                type="button"
                onClick={() => setChipMode("pending")}
                className={cn("px-2 py-0.5 rounded-md transition", chipMode === "pending" ? "bg-white text-amber-900 shadow-2xs font-bold" : "text-zinc-600")}
              >
                Pending ({(data?.technicians || []).filter((t) => t.hasPending).length})
              </button>
              <button
                type="button"
                onClick={() => setChipMode("all")}
                className={cn("px-2 py-0.5 rounded-md transition", chipMode === "all" ? "bg-white text-zinc-900 shadow-2xs font-bold" : "text-zinc-600")}
              >
                All technicians ({(data?.technicians || []).length})
              </button>
            </span>
            {(data?.technicians || [])
              .filter((t) => chipMode === "all" || t.hasPending)
              .filter((t) => !searchQuery.trim() || t.name.toLowerCase().includes(searchQuery.trim().toLowerCase()))
              .slice(0, showAllTechChips || searchQuery.trim() ? undefined : 12)
              .map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => selectTechnician(t.id)}
                  className={cn(
                    "px-2.5 py-1 rounded-full border text-[11px] font-bold transition",
                    selectedTechId === t.id
                      ? "bg-[#0D7A5F] border-[#0D7A5F] text-white"
                      : "bg-amber-50 hover:bg-amber-100 border-amber-300 text-amber-900"
                  )}
                >
                  {t.name}
                  {t.hasPending ? ` · ${formatCurrency(t.totalPending)}` : ""}
                  {(t.cashPendingAmount || 0) > 0
                    ? ` · cash pending ${formatCurrency(t.cashPendingAmount || 0)}`
                    : ""}
                </button>
              ))}
            {!searchQuery.trim() &&
              (data?.technicians || []).filter((t) => chipMode === "all" || t.hasPending).length > 12 && (
                <button
                  type="button"
                  onClick={() => setShowAllTechChips((v) => !v)}
                  className="px-2.5 py-1 rounded-full bg-white hover:bg-zinc-100 border border-zinc-300 text-[11px] font-bold text-zinc-700 transition"
                >
                  {showAllTechChips
                    ? "Show fewer"
                    : `Show all ${(data?.technicians || []).filter((t) => chipMode === "all" || t.hasPending).length} technicians`}
                </button>
              )}
          </div>
        )}
      </div>

      {/* 2 · Date & status */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs space-y-2">
        <h3 className="text-sm font-bold text-[#18181B]">
          <span className="text-[#0D7A5F]">2 ·</span> Date &amp; status
          <span className="ml-2 text-[11px] font-semibold text-[#71717A]">
            Claims by expense date · cleared by paid date · {scopeLabel}
          </span>
        </h3>
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        {/* Date Selector Shortcuts */}
        <div className="flex items-center gap-2 flex-wrap text-xs">
          <span className="text-[#71717A] font-semibold flex items-center gap-1.5 mr-1">
            <Calendar className="w-4 h-4 text-[#0D7A5F]" />
            Date Scope:
          </span>

          <button
            type="button"
            onClick={() => {
              setFromDate("");
              setToDate("");
              setIsAllDates(false);
              const today = new Intl.DateTimeFormat("en-CA", {
                timeZone: "Asia/Karachi",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              }).format(new Date());
              setDateParam(today);
            }}
            className={cn(
              "px-3 py-1.5 rounded-lg font-bold transition text-xs",
              !isRange &&
                !isAllDates &&
                dateParam ===
                  new Intl.DateTimeFormat("en-CA", {
                    timeZone: "Asia/Karachi",
                    year: "numeric",
                    month: "2-digit",
                    day: "2-digit",
                  }).format(new Date())
                ? "bg-[#0D7A5F] text-white shadow-2xs"
                : "bg-[#F4F4F5] text-[#52525B] hover:bg-[#E4E4E7]"
            )}
          >
            Today
          </button>

          <button
            type="button"
            onClick={() => {
              setFromDate("");
              setToDate("");
              setIsAllDates(false);
              const yesterday = new Date();
              yesterday.setDate(yesterday.getDate() - 1);
              const yStr = new Intl.DateTimeFormat("en-CA", {
                timeZone: "Asia/Karachi",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              }).format(yesterday);
              setDateParam(yStr);
            }}
            className={cn(
              "px-3 py-1.5 rounded-lg font-bold transition text-xs",
              !isRange &&
                !isAllDates &&
                dateParam ===
                  new Intl.DateTimeFormat("en-CA", {
                    timeZone: "Asia/Karachi",
                    year: "numeric",
                    month: "2-digit",
                    day: "2-digit",
                  }).format(new Date(Date.now() - 24 * 60 * 60 * 1000))
                ? "bg-[#0D7A5F] text-white shadow-2xs"
                : "bg-[#F4F4F5] text-[#52525B] hover:bg-[#E4E4E7]"
            )}
          >
            Yesterday
          </button>

          {/* Custom Date Input */}
          <DateField
            value={dateParam}
            onChange={(e) => {
              if (e.target.value) {
                setFromDate("");
                setToDate("");
                setIsAllDates(false);
                setDateParam(e.target.value);
              }
            }}
            className="px-2.5 py-1 rounded-lg border border-[#D4D4D8] bg-[#FAFAFA] font-mono text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none"
          />

          <button
            type="button"
            onClick={() => {
              setFromDate("");
              setToDate("");
              setIsAllDates(true);
            }}
            className={cn(
              "px-3 py-1.5 rounded-lg font-bold transition text-xs",
              isAllDates && !isRange
                ? "bg-[#0D7A5F] text-white shadow-2xs"
                : "bg-[#F4F4F5] text-[#52525B] hover:bg-[#E4E4E7]"
            )}
          >
            All Dates
          </button>

          <span className="text-[#71717A] font-semibold ml-1">Range:</span>
          <DateField
            value={fromDate}
            onChange={(e) => {
              setFromDate(e.target.value);
              if (e.target.value && !toDate) setToDate(e.target.value);
            }}
            className="px-2.5 py-1 rounded-lg border border-[#D4D4D8] bg-[#FAFAFA] font-mono text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none"
          />
          <span className="text-[#71717A]">to</span>
          <DateField
            value={toDate}
            onChange={(e) => {
              setToDate(e.target.value);
              if (e.target.value && !fromDate) setFromDate(e.target.value);
            }}
            className="px-2.5 py-1 rounded-lg border border-[#D4D4D8] bg-[#FAFAFA] font-mono text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none"
          />
          {isRange && (
            <button
              type="button"
              onClick={() => {
                setFromDate("");
                setToDate("");
              }}
              className="px-2 py-1 rounded-full bg-white hover:bg-zinc-100 border border-zinc-300 text-[11px] font-bold text-zinc-700"
            >
              Clear range
            </button>
          )}
        </div>

        {/* Status Filters */}
        <div className="flex items-center gap-2 flex-wrap">

          <div className="inline-flex rounded-lg bg-[#E4E4E7]/70 p-0.5 text-xs font-semibold">
            <button
              type="button"
              onClick={() => setStatusFilter("all")}
              className={cn(
                "px-2.5 py-1 rounded-md transition text-[11px]",
                statusFilter === "all"
                  ? "bg-white text-zinc-900 shadow-2xs font-bold"
                  : "text-zinc-600 hover:text-zinc-900"
              )}
            >
              All
            </button>
            <button
              type="button"
              onClick={() => {
                setStatusFilter("pending");
                setClaimTabByTech((prev) => {
                  const next = { ...prev };
                  (data?.technicians || []).forEach((t) => (next[t.id] = "pending"));
                  return next;
                });
              }}
              className={cn(
                "px-2.5 py-1 rounded-md transition text-[11px]",
                statusFilter === "pending"
                  ? "bg-white text-amber-900 shadow-2xs font-bold"
                  : "text-zinc-600 hover:text-zinc-900"
              )}
            >
              Pending
            </button>
            <button
              type="button"
              onClick={() => setStatusFilter("partial")}
              className={cn(
                "px-2.5 py-1 rounded-md transition text-[11px]",
                statusFilter === "partial"
                  ? "bg-white text-blue-900 shadow-2xs font-bold"
                  : "text-zinc-600 hover:text-zinc-900"
              )}
            >
              Partial
            </button>
            <button
              type="button"
              onClick={() => {
                setStatusFilter("cleared");
                setClaimTabByTech((prev) => {
                  const next = { ...prev };
                  (data?.technicians || []).forEach((t) => (next[t.id] = "cleared"));
                  return next;
                });
              }}
              className={cn(
                "px-2.5 py-1 rounded-md transition text-[11px]",
                statusFilter === "cleared"
                  ? "bg-white text-emerald-900 shadow-2xs font-bold"
                  : "text-zinc-600 hover:text-zinc-900"
              )}
            >
              Cleared (any)
            </button>
          </div>
        </div>
        </div>
      </div>

      {/* Main Technicians & Daily Jobs Breakdown + 2 · Payment panel
          (client layout 2026-12-12: technician detail left, sticky
          payment panel right; existing light theme throughout) */}
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_360px] gap-4 items-start">
      <div className="space-y-3 min-w-0" id="tech-breakdown">
        <h3 className="text-sm font-bold text-[#18181B]">
          <span className="text-[#0D7A5F]">3 ·</span> Clear Expenses
          <span className="ml-2 text-[11px] font-semibold text-[#71717A]">
            {scopeLabel} · {filteredTechnicians.length} shown
          </span>
        </h3>
        {loading && !data ? (
          <div className="p-16 text-center text-xs text-[#71717A] bg-white rounded-xl border border-[#E4E4E7] flex items-center justify-center gap-2">
            <div className="w-4 h-4 border-2 border-[#0D7A5F] border-t-transparent rounded-full animate-spin" />
            Loading technician daily expenses & work orders...
          </div>
        ) : filteredTechnicians.length === 0 ? (
          <div className="p-16 text-center bg-white rounded-xl border border-[#E4E4E7] space-y-2">
            <Receipt className="w-10 h-10 text-[#A1A1AA] mx-auto stroke-1" />
            <h3 className="text-sm font-bold text-[#18181B]">
              {errorMsg ? "Could not load field expenses" : "No Field Expenses Found"}
            </h3>
            <p className="text-xs text-[#71717A] max-w-md mx-auto">
              {errorMsg
                ? errorMsg
                : <>No technicians match the selected date scope (<strong>{scopeLabel}</strong>) and filter.</>}
            </p>
          </div>
        ) : (
          filteredTechnicians.map((tech) => {
            // Item 4 (2026-12-08 batch): searching for a technician opens
            // the matching technicians' details automatically — "select a
            // technician and their details show below".
            const isExpanded =
              Boolean(expandedTechIds[tech.id]) || selectedTechId === tech.id;
            const clearableClaims = tech.claims.filter(isPanelSelectable);
            const clearableTotal = clearableClaims.reduce(
              (sum, c) => sum + (c.remainingAmount ?? c.amount),
              0
            );
            const initials = tech.name
              .split(" ")
              .map((n) => n[0])
              .join("")
              .slice(0, 2)
              .toUpperCase();

            return (
              <div
                key={tech.id}
                id={`tech-card-${tech.id}`}
                className={cn(
                  "bg-white rounded-xl border transition shadow-xs overflow-hidden",
                  tech.hasPending
                    ? "border-amber-200/90 ring-1 ring-amber-100"
                    : "border-[#E4E4E7]"
                )}
              >
                {/* Technician Master Header Card */}
                <div className="p-3 flex flex-col lg:flex-row lg:items-center justify-between gap-2 bg-[#FAFAFA] border-b border-[#E4E4E7]/80">
                  {/* Left: Technician Info & Status Badges */}
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-full bg-emerald-100 text-[#0D7A5F] border border-emerald-200 flex items-center justify-center font-bold text-xs shrink-0">
                      {initials}
                    </div>
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-sm font-bold text-[#18181B]">{tech.name}</h3>
                        <span className="text-[10px] font-semibold text-zinc-600 bg-zinc-100 border border-zinc-200 px-1.5 py-0.2 rounded font-mono">
                          {tech.role || "Lead Technician"}
                        </span>
                        {tech.hasPending && (
                          <span className="text-[10px] font-bold text-amber-900 bg-amber-100 border border-amber-300 px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                            Pending: {formatCurrency(tech.totalPending)}
                          </span>
                        )}
                        {(tech.cashPendingAmount || 0) > 0 && (
                          <span
                            className="text-[10px] font-bold text-rose-900 bg-rose-100 border border-rose-300 px-2 py-0.5 rounded-full inline-flex items-center gap-1"
                            title="Collected customer cash not yet handed over to Accounts — expense payout is blocked until handover / hisaab settlement"
                          >
                            <Lock className="w-3 h-3" /> Cash pending{" "}
                            {formatCurrency(tech.cashPendingAmount || 0)} — expenses blocked
                          </span>
                        )}
                        {tech.hasPartial && (
                          <span className="text-[10px] font-bold text-blue-900 bg-blue-100 border border-blue-300 px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                            Instalment Cleared
                          </span>
                        )}
                        {tech.isAllCleared && (
                          <span className="text-[10px] font-bold text-emerald-900 bg-emerald-100 border border-emerald-300 px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                            ✓ All Claims Cleared
                          </span>
                        )}
                        {tech.claimsCount === 0 && (
                          <span className="text-[10px] text-zinc-500 bg-zinc-100 px-2 py-0.5 rounded-full">
                            No Expenses Claimed
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-3 text-xs text-[#71717A] flex-wrap">
                        <span className="flex items-center gap-1 font-mono">
                          <Phone className="w-3 h-3 text-[#A1A1AA]" />
                          {tech.phone}
                        </span>
                        <span>•</span>
                        <span className="font-semibold text-zinc-800">
                          {tech.jobs.length} jobs ({scopeLabel})
                        </span>
                        <span>•</span>
                        <span>
                          {tech.claims.filter((c) => !isCommissionClaim(c)).length} expenses
                          {tech.claims.some((c) => isCommissionClaim(c)) && (
                            <> · {tech.claims.filter((c) => isCommissionClaim(c)).length} Commission</>
                          )}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Right: Amounts & Action Buttons */}
                  <div className="flex items-center gap-3 flex-wrap justify-between lg:justify-end">
                    {/* Financial Summary Pill */}
                    <div className="px-2.5 py-1.5 bg-white rounded-lg border border-[#E4E4E7] text-right space-y-0.5">
                      <div className="text-[11px] font-mono flex items-center justify-end gap-2">
                        <span className="text-[#71717A] font-semibold">Claimed</span>
                        <strong className="text-zinc-900">{formatCurrency(tech.totalClaimed)}</strong>
                        <span className="text-emerald-700 font-semibold">Cleared</span>
                        <strong className="text-emerald-800">{formatCurrency(tech.totalPaid || 0)}</strong>
                        <span className="text-amber-800 font-bold">Due</span>
                        <strong className="text-amber-900">{formatCurrency(tech.totalPending)}</strong>
                      </div>
                      {(tech.totalPendingJobIncomplete || 0) > 0 && (
                        <div className="text-[10px] text-zinc-600 font-semibold text-right">
                          + {formatCurrency(tech.totalPendingJobIncomplete || 0)} waiting on job
                          completion
                        </div>
                      )}
                    </div>

                    {/* Actions */}
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        onClick={() => setLedgerTech({ id: tech.id, name: tech.name })}
                        className="px-2.5 py-1.5 bg-white hover:bg-emerald-50 text-[#0D7A5F] border border-emerald-300 rounded-lg text-[11px] font-bold transition flex items-center gap-1"
                        title="Open this technician's full ledger (khata)"
                      >
                        <BookOpen className="w-3.5 h-3.5" />
                        <span>Ledger</span>
                      </button>
                      {canFileExpense && tech.jobs.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setAddExpenseTarget({
                              technicianId: tech.id,
                              technicianName: tech.name,
                              jobs: tech.jobs,
                            });
                            setAddExpenseJobId(tech.jobs[0]?.id || "");
                          }}
                          className="px-2.5 py-1.5 bg-white hover:bg-amber-50 text-amber-900 border border-amber-300 rounded-lg text-[11px] font-bold transition flex items-center gap-1"
                          title="File an expense for this technician (for when the technician didn't add it themselves)"
                        >
                          <Receipt className="w-3.5 h-3.5" />
                          <span>Add Expense</span>
                        </button>
                      )}
                      {canFileExpense && tech.jobs.length === 0 && (
                        <span
                          className="px-2.5 py-1.5 bg-zinc-50 text-zinc-400 border border-zinc-200 rounded-lg text-[11px] font-bold"
                          title="No job assigned to this technician in this date scope — widen the date scope to add an expense"
                        >
                          Add Expense (no job in scope)
                        </span>
                      )}
                      {tech.hasPending && (
                        <button
                          type="button"
                          disabled={clearableClaims.length === 0}
                          onClick={() => {
                            // One flow: tick every clearable pending claim
                            // for this technician and go to the Payment
                            // panel — no separate disburse window.
                            setSelectedTechId(tech.id);
                            setExpandedTechIds((prev) => ({ ...prev, [tech.id]: true }));
                            setPanelSelection({
                              techId: tech.id,
                              claimIds: clearableClaims.map((c) => c.id),
                            });
                            setTimeout(() => {
                              document
                                .getElementById("payment-panel")
                                ?.scrollIntoView({ behavior: "smooth", block: "start" });
                            }, 50);
                          }}
                          className="px-2.5 py-1.5 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-[#D4D4D8] text-white rounded-lg text-[11px] font-bold transition shadow-xs flex items-center gap-1"
                          title={
                            clearableClaims.length === 0
                              ? "Nothing clearable yet — pending claims are blocked or waiting on job completion"
                              : "Select all clearable pending claims and pay from the Payment panel"
                          }
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Clear ({formatCurrency(clearableTotal)})</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => toggleExpand(tech.id)}
                        className="px-2.5 py-1.5 bg-white hover:bg-[#F4F4F5] text-zinc-800 border border-[#D4D4D8] rounded-lg text-[11px] font-bold transition flex items-center gap-1"
                        title="Toggle daily jobs & itemized expenses breakdown"
                      >
                        <span>{isExpanded ? "Hide" : "Inspect"}</span>
                        {isExpanded ? (
                          <ChevronUp className="w-3.5 h-3.5 text-zinc-500" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5 text-zinc-500" />
                        )}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Expanded Detailed View: Daily Jobs & Itemized Claims */}
                {isExpanded && (
                  <div className="p-3 sm:p-4 space-y-3 animate-in fade-in duration-150 bg-white">
                    {(tech.cashPendingAmount || 0) > 0 && (
                      <p className="text-[11px] font-semibold text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2 flex items-center gap-1.5">
                        <Lock className="w-3.5 h-3.5 shrink-0" />
                        Cash pending {formatCurrency(tech.cashPendingAmount || 0)} collected from
                        customers and not handed over
                        {tech.cashPendingOldestAt
                          ? ` (oldest ${formatDateTime(tech.cashPendingOldestAt)})`
                          : ""}
                        — expense payout is blocked until the cash handover is recorded or hisaab
                        is settled.
                      </p>
                    )}
                    {tech.jobs.length > 0 && (
                      <p className="text-[11px] text-[#71717A] flex items-center gap-1.5 flex-wrap">
                        <Briefcase className="w-3.5 h-3.5 text-[#0D7A5F]" />
                        <span className="font-bold text-zinc-800">Jobs ({scopeLabel}):</span>
                        {tech.jobs.slice(0, 12).map((job) => (
                          <span key={job.id} className="inline-flex items-center gap-1">
                            <Link href={`/jobs/${job.id}`} target="_blank" className="font-mono font-bold text-[#0D7A5F] hover:underline">
                              {job.jobNumber}
                            </Link>
                            <span>({jobStageLabel(job.status)})</span>
                          </span>
                        ))}
                        {tech.jobs.length > 12 && <span>+{tech.jobs.length - 12} more</span>}
                      </p>
                    )}

                    {/* SECTION 2: Claims grouped under job headers, with
                        Pending & partial / Cleared / All tabs (client
                        layout 2026-12-12). Tick clearable claims and pay
                        from the Payment panel. */}
                    <div>
                      <div className="flex items-center justify-between pb-2 mb-3 border-b border-[#F4F4F5] flex-wrap gap-2">
                        <h4 className="text-xs font-bold uppercase tracking-wider text-[#18181B] flex items-center gap-1.5">
                          <Receipt className="w-3.5 h-3.5 text-amber-700" />
                          Claims — date-wise ({tech.claims.length})
                        </h4>
                        <div className="flex items-center gap-3 flex-wrap">
                          <div className="inline-flex rounded-lg bg-[#E4E4E7]/70 p-0.5 text-xs font-semibold">
                            {(
                              [
                                ["pending", `Pending & partial (${tech.claims.filter((c) => c.status === "pending" || c.status === "partially_paid").length})`],
                                ["cleared", `Cleared (${tech.claims.filter((c) => c.status === "paid" || c.status === "partially_paid").length})`],
                                ["all", "All"],
                              ] as const
                            ).map(([tab, label]) => (
                              <button
                                key={tab}
                                type="button"
                                onClick={() =>
                                  setClaimTabByTech((prev) => ({ ...prev, [tech.id]: tab }))
                                }
                                className={cn(
                                  "px-2.5 py-1 rounded-md transition text-[11px]",
                                  (claimTabByTech[tech.id] || "pending") === tab
                                    ? "bg-white text-zinc-900 shadow-2xs font-bold"
                                    : "text-zinc-600 hover:text-zinc-900"
                                )}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                          <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-zinc-700 cursor-pointer">
                            <input
                              type="checkbox"
                              className="w-4 h-4 rounded accent-[#0D7A5F]"
                              checked={
                                tech.claims.some(isPanelSelectable) &&
                                tech.claims
                                  .filter(isPanelSelectable)
                                  .every(
                                    (c) =>
                                      panelSelection.techId === tech.id &&
                                      panelSelection.claimIds.includes(c.id)
                                  )
                              }
                              onChange={(e) =>
                                setPanelSelection({
                                  techId: tech.id,
                                  claimIds: e.target.checked
                                    ? tech.claims.filter(isPanelSelectable).map((c) => c.id)
                                    : [],
                                })
                              }
                            />
                            Select all pending
                          </label>
                        </div>
                      </div>
                      {(tech.totalPendingJobIncomplete || 0) > 0 && (
                        <p className="text-[11px] font-semibold text-zinc-600 bg-zinc-50 border border-zinc-200 rounded-lg px-3 py-2 mb-3">
                          {formatCurrency(tech.totalPendingJobIncomplete || 0)} is on jobs not yet
                          completed — those claims clear when the jobs complete. Daily food/petrol
                          claims are clearable now.
                        </p>
                      )}

                      {tech.claims.length === 0 ? (
                        <div className="p-4 text-center bg-[#FAFAFA] rounded-lg border border-[#E4E4E7] text-xs text-[#71717A] italic">
                          No expense claims logged for {tech.name} on this date.
                        </div>
                      ) : (
                        <div className="overflow-x-auto rounded-lg border border-[#E4E4E7]">
                          <table className="w-full text-left text-xs border-collapse">
                            <thead>
                              <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F9FAFB]">
                                <th className="py-1.5 px-2 w-8"></th>
                                <th className="py-1.5 px-3">Date</th>
                                <th className="py-1.5 px-3">Job</th>
                                <th className="py-1.5 px-3">Category</th>
                                <th className="py-1.5 px-3">Description</th>
                                <th className="py-1.5 px-3 text-center">Picture</th>
                                <th className="py-1.5 px-3 text-right">Amount</th>
                                <th className="py-1.5 px-3 text-center">Status</th>
                                <th className="py-1.5 px-3 text-right">Action</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-[#E4E4E7]">
                              {techClaimGroups(tech).map((g) => (
                                <Fragment key={g.key}>
                                  <tr className="bg-[#F4F4F5]">
                                    <td colSpan={9} className="py-1 px-3 text-[11px] font-bold uppercase tracking-wider text-[#52525B] border-y border-[#E4E4E7]">
                                      {g.title} ({g.rows.length}) · Subtotal {formatCurrency(g.subtotal)}
                                    </td>
                                  </tr>
                                  {g.dateGroups.map((dg) => (
                                    <Fragment key={dg.day}>
                                      <tr className="bg-emerald-50/60">
                                        <td colSpan={9} className="py-1 px-3 text-[11px] font-bold text-emerald-950 border-y border-emerald-100">
                                          {dg.label}
                                          <span className="ml-2 font-semibold text-[#52525B]">
                                            {dg.pendingTotal > 0 && <>pending {formatCurrency(dg.pendingTotal)}</>}
                                            {dg.pendingTotal > 0 && dg.clearedTotal > 0 && " · "}
                                            {dg.clearedTotal > 0 && <>cleared {formatCurrency(dg.clearedTotal)}</>}
                                          </span>
                                        </td>
                                      </tr>
                                  {dg.jobGroups.map((jg) => (
                                    <Fragment key={jg.key}>
                                      <tr className={jg.clearanceEligible ? "bg-[#FAFAFA]" : "bg-zinc-100/70"}>
                                        <td className="py-2 px-3">
                                          <input
                                            type="checkbox"
                                            className="w-4 h-4 rounded accent-[#0D7A5F] disabled:opacity-30"
                                            disabled={!jg.rows.some(isPanelSelectable)}
                                            checked={
                                              jg.rows.some(isPanelSelectable) &&
                                              jg.rows
                                                .filter(isPanelSelectable)
                                                .every(
                                                  (c) =>
                                                    panelSelection.techId === tech.id &&
                                                    panelSelection.claimIds.includes(c.id)
                                                )
                                            }
                                            onChange={(e) => {
                                              const ids = jg.rows.filter(isPanelSelectable).map((c) => c.id);
                                              setPanelSelection((prev) => {
                                                const base = prev.techId === tech.id ? prev.claimIds : [];
                                                return {
                                                  techId: tech.id,
                                                  claimIds: e.target.checked
                                                    ? [...new Set([...base, ...ids])]
                                                    : base.filter((id) => !ids.includes(id)),
                                                };
                                              });
                                            }}
                                            title="Select this job's clearable claims"
                                          />
                                        </td>
                                        <td colSpan={8} className="py-1 px-3">
                                          <span className="flex items-center gap-2 flex-wrap text-[11px]">
                                            {jg.jobId ? (
                                              <Link href={`/jobs/${jg.jobId}`} target="_blank" className="font-mono font-bold text-[#0D7A5F] hover:underline">
                                                {jg.jobNumber}
                                              </Link>
                                            ) : (
                                              <span className="font-bold text-zinc-800">{jg.jobNumber}</span>
                                            )}
                                            <span className="text-zinc-600">{jg.customerName}</span>
                                            {jg.jobId && (
                                              <span className={cn(
                                                "px-1.5 py-0.5 rounded-full border text-[9px] font-bold",
                                                jg.clearanceEligible
                                                  ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                                                  : "bg-amber-50 border-amber-200 text-amber-800"
                                              )}>
                                                {jobStageLabel(jg.jobStatus)}
                                                {!jg.clearanceEligible && " — clears on completion"}
                                              </span>
                                            )}
                                            {jg.stockBlocked && (
                                              <span className="px-1.5 py-0.5 rounded-full bg-rose-50 border border-rose-200 text-rose-800 text-[9px] font-bold inline-flex items-center gap-1">
                                                <Lock className="w-2.5 h-2.5" /> Stock not returned:{" "}
                                                {jg.stockOutstanding.map((o) => `${o.description} (${o.qty})`).join(", ")}
                                              </span>
                                            )}
                                            <span className="ml-auto flex items-center gap-2">
                                              {jg.pendingTotal > 0 && (
                                                <span className="font-mono font-bold text-zinc-900">
                                                  Pending {formatCurrency(jg.pendingTotal)}
                                                </span>
                                              )}
                                            </span>
                                          </span>
                                        </td>
                                      </tr>
                                      {jg.rows.map((claim) => (
                                <Fragment key={claim.id}>
                                <tr
                                  className={
                                    claim.stockBlocked
                                      ? "bg-rose-50/40 opacity-60 transition"
                                      : claim.clearanceEligible === false &&
                                          (claim.status === "pending" || claim.status === "partially_paid")
                                        ? "bg-zinc-50 opacity-70 transition"
                                        : "hover:bg-[#FAFAFA] transition"
                                  }
                                >
                                  {/* Select for Payment panel */}
                                  <td className="py-1.5 px-2">
                                    <input
                                      type="checkbox"
                                      className="w-4 h-4 rounded accent-[#0D7A5F] disabled:opacity-30"
                                      disabled={!isPanelSelectable(claim)}
                                      checked={
                                        panelSelection.techId === tech.id &&
                                        panelSelection.claimIds.includes(claim.id)
                                      }
                                      onChange={(e) =>
                                        togglePanelClaim(tech.id, claim.id, e.target.checked)
                                      }
                                      title={
                                        isPanelSelectable(claim)
                                          ? "Select claim for payment"
                                          : claim.cashPendingBlocked
                                            ? `Blocked: cash pending ${formatCurrency(claim.cashPendingAmount || 0)} not handed over`
                                            : claim.clearanceBlock?.reason ||
                                              "This claim cannot be cleared yet"
                                      }
                                    />
                                  </td>

                                  {/* Expense date */}
                                  <td className="py-1.5 px-3 whitespace-nowrap text-[11px] font-semibold text-zinc-700">
                                    {claim.expenseDate ? expenseDayLabel(claim.expenseDate) : "—"}
                                  </td>

                                  {/* Job */}
                                  <td className="py-1.5 px-3 font-mono font-bold text-[#0D7A5F]">
                                    {claim.jobId ? (
                                      <Link href={`/jobs/${claim.jobId}`} target="_blank" className="hover:underline">
                                        {claim.jobNumber}
                                      </Link>
                                    ) : (
                                      <span className="text-zinc-700">Daily — no job</span>
                                    )}
                                    <span className="block text-[10px] text-zinc-500 font-normal truncate max-w-[140px]">
                                      {claim.customerName}
                                    </span>
                                  </td>

                                  {/* Category */}
                                  <td className="py-1.5 px-3">
                                    <span className="px-2 py-0.5 rounded bg-zinc-100 text-zinc-800 font-semibold text-[11px] border border-zinc-200">
                                      {claim.category}
                                    </span>
                                  </td>

                                  {/* Description & Partial Note */}
                                  <td className="py-1.5 px-3 max-w-[340px]">
                                    <p className="font-medium text-zinc-900 leading-snug">{claim.note}</p>
                                    <p className="text-[10px] text-zinc-400 mt-0.5">
                                      Logged: {formatDateTime(claim.createdAt)}
                                    </p>
                                    {claim.paidAt && (
                                      <p className="text-[10px] text-emerald-700 font-semibold mt-0.5">
                                        Cleared on: {formatDateTime(claim.paidAt)}
                                      </p>
                                    )}
                                  </td>

                                  {/* Picture proof */}
                                  <td className="py-1.5 px-3 text-center">
                                    <ClaimPicture claim={claim} onOpen={(urls) => openLightbox(urls)} />
                                    {claim.receiptKind === "meter" && (
                                      <span className="block text-[9px] font-bold text-[#71717A] mt-0.5">Meter</span>
                                    )}
                                  </td>

                                  {/* Amount */}
                                  <td className="py-1.5 px-3 text-right font-mono font-bold text-zinc-900">
                                    {formatCurrency(claim.amount)}
                                    {claim.status === "partially_paid" && (
                                      <span className="block text-[10px] font-semibold text-blue-700">
                                        Paid {formatCurrency(claim.paidAmount || 0)} · Remaining {formatCurrency(claim.remainingAmount ?? Math.max(0, claim.amount - (claim.paidAmount || 0)))}
                                      </span>
                                    )}
                                  </td>

                                  {/* Status */}
                                  <td className="py-1.5 px-3 text-center">
                                    {claim.status === "voided" ? (
                                      <span
                                        className="px-2 py-0.5 rounded-full bg-zinc-100 text-zinc-600 border border-zinc-300 font-bold text-[10px]"
                                        title={claim.voidReason || undefined}
                                      >
                                        Voided
                                      </span>
                                    ) : claim.status === "paid" ? (
                                      <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 font-bold text-[10px] inline-flex items-center gap-1">
                                        <Check className="w-3 h-3" />
                                        Cleared
                                      </span>
                                    ) : claim.status === "partially_paid" ? (
                                      <span className="px-2 py-0.5 rounded-full bg-blue-50 text-blue-800 border border-blue-200 font-bold text-[10px]">
                                        Partially Paid
                                      </span>
                                    ) : claim.isPartial ? (
                                      <span className="px-2 py-0.5 rounded-full bg-blue-50 text-blue-800 border border-blue-200 font-bold text-[10px]">
                                        Instalment Due
                                      </span>
                                    ) : (
                                      <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-300 font-bold text-[10px] animate-pulse">
                                        Pending
                                      </span>
                                    )}
                                    {claim.status === "voided" && claim.voidReason && (
                                      <span className="block text-[10px] text-zinc-500 mt-1">
                                        {claim.voidReason}
                                      </span>
                                    )}
                                    {claim.lateAdjustment === true && (
                                      <span className="block mt-1">
                                        <span className="px-2 py-0.5 rounded-full bg-purple-50 text-purple-800 border border-purple-200 font-bold text-[10px]">
                                          Late adjustment
                                        </span>
                                      </span>
                                    )}
                                  </td>

                                  {/* Action */}
                                  <td className="py-1.5 px-3 text-right">
                                    {claim.status === "voided" ? (
                                      <span className="text-zinc-400 text-[11px]">—</span>
                                    ) : claim.status === "pending" || claim.status === "partially_paid" ? (
                                      <div className="flex flex-col items-end gap-1.5">
                                        {claim.lateAdjustment === true && !claim.approvedAt && (
                                          <>
                                            <span className="text-[10px] font-semibold text-purple-800">
                                              Awaiting manager approval
                                            </span>
                                            {canApproveLateClaim && (
                                              <button
                                                type="button"
                                                onClick={() => handleApproveLateClaim(claim)}
                                                className="px-2.5 py-1 text-[11px] font-bold rounded-lg bg-purple-700 hover:bg-purple-800 text-white transition shadow-2xs inline-flex items-center gap-1"
                                              >
                                                <CheckCircle2 className="w-3 h-3" />
                                                Approve late claim
                                              </button>
                                            )}
                                          </>
                                        )}
                                        {(claim.jobStatus === "Cancelled" || claim.jobStatus === "Canceled") && canVoidClaim ? (
                                          <button
                                            type="button"
                                            onClick={() => handleVoidClaim(claim)}
                                            className="px-2.5 py-1 text-[11px] font-bold rounded-lg bg-white hover:bg-rose-50 text-rose-700 border border-rose-300 transition shadow-2xs inline-flex items-center gap-1"
                                          >
                                            <X className="w-3 h-3" />
                                            Void claim
                                          </button>
                                        ) : (claim.jobStatus === "Cancelled" || claim.jobStatus === "Canceled") ? (
                                          <span className="text-zinc-400 text-[11px]">—</span>
                                        ) : claim.clearanceEligible === false ? (
                                          <span
                                            className="px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-semibold cursor-not-allowed inline-flex items-center gap-1"
                                            title={claim.clearanceBlock?.reason || "Only completed/closed jobs come for clearance"}
                                          >
                                            <Clock className="w-3 h-3 text-amber-600" />
                                            {jobStageLabel(claim.jobStatus)} — clears on completion
                                          </span>
                                        ) : claim.cashPendingBlocked ? (
                                          <span
                                            className="px-2 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-semibold cursor-not-allowed inline-flex items-center gap-1"
                                            title={`Cash pending ${formatCurrency(claim.cashPendingAmount || 0)} collected from customers and not handed over — payout blocked until handover / hisaab settlement`}
                                          >
                                            <Lock className="w-3 h-3 text-rose-500" />
                                            Cash Pending
                                          </span>
                                        ) : claim.stockBlocked ? (
                                          <span
                                            className="px-2 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-semibold cursor-not-allowed inline-flex items-center gap-1"
                                            title={`Clearance blocked — leftover stock not returned for Job ${claim.jobNumber}: ${(claim.stockOutstanding || [])
                                              .map((o) => `${o.description} (${o.qty})`)
                                              .join(", ")}. The stock must be returned to the warehouse (or reported misplaced) first.`}
                                          >
                                            <Lock className="w-3 h-3 text-rose-500" />
                                            Stock Not Returned
                                          </span>
                                        ) : (
                                          <span
                                            className="text-[11px] font-semibold text-[#0D7A5F]"
                                            title="Tick the claim, then pay from the Payment panel"
                                          >
                                            Tick to pay
                                          </span>
                                        )}
                                      </div>
                                    ) : (
                                      <span className="text-emerald-700 font-mono text-[11px] font-semibold">
                                        ✓ Reconciled
                                      </span>
                                    )}
                                  </td>
                                </tr>
                                {(claim.payments || []).length > 0 && (
                                  <tr className="bg-emerald-50/40">
                                    <td></td>
                                    <td colSpan={8} className="py-1.5 px-3">
                                      <span className="text-[10px] font-bold uppercase tracking-wide text-emerald-800">
                                        Cleared payments
                                      </span>
                                      {(claim.payments || []).map((pay) => (
                                        <span key={pay.id} className="block text-[11px] text-zinc-700 mt-0.5">
                                          <strong className="font-mono">{formatCurrency(pay.amount)}</strong>
                                          {" · "}{formatDateTime(pay.paidAt)}
                                          {" · paid by "}{pay.paidBy}
                                          {pay.disbursingAccountCode
                                            ? ` · from ${pay.disbursingAccountCode}${pay.disbursingAccountName ? ` ${pay.disbursingAccountName}` : ""}`
                                            : ""}
                                          {pay.voucherNumber ? ` · voucher ${pay.voucherNumber}` : ""}
                                          {pay.notes ? ` · ${pay.notes}` : ""}
                                          {" · "}
                                          {pay.auditorState === "confirmed"
                                            ? `auditor confirmed${pay.auditorConfirmedBy ? ` by ${pay.auditorConfirmedBy}` : ""}`
                                            : pay.auditorState === "awaiting_auditor"
                                              ? "waiting auditor confirmation"
                                              : pay.auditorState === "legacy"
                                                ? "legacy payment"
                                                : pay.auditorState}
                                        </span>
                                      ))}
                                    </td>
                                  </tr>
                                )}
                                </Fragment>
                                      ))}
                                    </Fragment>
                                  ))}
                                    </Fragment>
                                  ))}
                                </Fragment>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* ══════════ 2 · PAYMENT PANEL ══════════
          Always rendered with its fields visible (client confirmed
          2026-12-15) — Pay enables once claims are ticked. */}
      <aside
        id="payment-panel"
        className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-3 sm:p-4 space-y-2.5 xl:sticky xl:top-4 scroll-mt-4"
      >
        <h3 className="text-sm font-bold text-[#18181B]">
          <span className="text-[#0D7A5F]">4 ·</span> Clear Payments
        </h3>
        {(panelTech || selectedTech) && (
          <button
            type="button"
            onClick={() => {
              const t = panelTech || selectedTech;
              if (t) setLedgerTech({ id: t.id, name: t.name });
            }}
            className="px-2.5 py-1.5 bg-white hover:bg-emerald-50 text-[#0D7A5F] border border-emerald-300 rounded-lg text-[11px] font-bold transition inline-flex items-center gap-1"
          >
            <BookOpen className="w-3.5 h-3.5" /> Open full ledger
          </button>
        )}
        {((panelTech || selectedTech)?.cashPendingAmount || 0) > 0 && (
          <p className="text-[11px] font-semibold text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
            Cash pending {formatCurrency((panelTech || selectedTech)?.cashPendingAmount || 0)} —
            payout blocked until the collected cash is handed over or hisaab is settled.
          </p>
        )}
        <div className="flex items-center justify-between text-xs">
          <span className="text-[#52525B]">Selected claims</span>
          <span className="font-bold text-zinc-900">
            {panelClaims.length} · {formatCurrency(panelTotal)}
          </span>
        </div>
        <div className="text-xs">
          <span className="text-[#52525B] block">Pay to</span>
          {panelTech || selectedTech ? (
            <span className="font-bold text-zinc-900">
              {(panelTech || selectedTech)?.name}
              {(panelTech || selectedTech)?.phone ? (
                <span className="font-mono font-semibold text-[#71717A]">
                  {" "}· {(panelTech || selectedTech)?.phone}
                </span>
              ) : null}
            </span>
          ) : (
            <span className="font-semibold text-[#71717A]">
              Select a technician above, then tick their claims.
            </span>
          )}
        </div>
        <div>
          <label className="text-xs font-bold text-[#18181B] block mb-1">Pay from account</label>
          <select
            value={disbursingAccountCode}
            onChange={(e) => setDisbursingAccountCode(e.target.value)}
            className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] font-semibold text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none"
          >
            {cashBankAccounts.length === 0 && (
              <>
                <option value="11101">11101 — Cash on Hand</option>
                <option value="11102">11102 — Petty Cash</option>
                <option value="11103">11103 — Operating Bank</option>
              </>
            )}
            {cashBankAccounts.map((acc) => (
              <option key={acc.code} value={acc.code}>
                {acc.code} — {acc.name}
                {typeof acc.balance === "number" ? ` · Bal ${formatCurrency(acc.balance)}` : ""}
                {acc.isDefault ? " (Default)" : ""}
              </option>
            ))}
          </select>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="text-xs font-bold text-[#18181B] block mb-1">Payment method</label>
            <select
              value={payMethod}
              onChange={(e) => setPayMethod(e.target.value)}
              className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] font-semibold text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none"
            >
              {["Cash", "Bank transfer", "JazzCash", "EasyPaisa"].map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold text-[#18181B] block mb-1">Reference (optional)</label>
            <input
              type="text"
              value={payReference}
              onChange={(e) => setPayReference(e.target.value)}
              placeholder="e.g. TXN-12345, cheque no."
              className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none"
            />
          </div>
        </div>
        <div>
          <label className="text-xs font-bold text-[#18181B] block mb-1">Description (optional)</label>
          <textarea
            value={payDescription}
            onChange={(e) => setPayDescription(e.target.value)}
            placeholder="What is this payment for? Shown on the voucher / journal memo."
            rows={2}
            className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none resize-y"
          />
        </div>
        <div>
          <label className="text-xs font-bold text-[#18181B] block mb-1.5">Amount paying now (PKR)</label>
          <div className="grid grid-cols-2 gap-2 mb-2">
            <button
              type="button"
              onClick={() => setPayMode("full")}
              className={cn(
                "p-2 rounded-lg border text-xs font-bold transition",
                payMode === "full"
                  ? "border-[#0D7A5F] bg-[#0D7A5F]/10 text-[#0D7A5F]"
                  : "border-[#E4E4E7] bg-white text-[#71717A] hover:border-[#D4D4D8]"
              )}
            >
              Pay full
            </button>
            <button
              type="button"
              onClick={() => setPayMode("partial")}
              className={cn(
                "p-2 rounded-lg border text-xs font-bold transition",
                payMode === "partial"
                  ? "border-amber-600 bg-amber-50 text-amber-900"
                  : "border-[#E4E4E7] bg-white text-[#71717A] hover:border-[#D4D4D8]"
              )}
            >
              Pay partial
            </button>
          </div>
          {payMode === "partial" && (
            <>
              <input
                type="number"
                min="1"
                max={panelTotal}
                value={payPartialAmount}
                onChange={(e) => setPayPartialAmount(e.target.value)}
                placeholder="Amount greater than 0"
                className="w-full bg-white p-2.5 rounded-lg border border-amber-300 font-mono font-bold text-xs focus:ring-2 focus:ring-amber-500 focus:outline-none"
              />
              {panelClaims.length > 0 && panelPayNow <= 0 && (
                <p className="text-[11px] font-semibold text-rose-700 mt-1">
                  Enter an amount greater than 0
                </p>
              )}
            </>
          )}
        </div>
        <div className="p-3 bg-[#FAFAFA] border border-[#E4E4E7] rounded-lg space-y-1 text-xs">
          <div className="flex justify-between">
            <span className="text-[#52525B]">Paying now</span>
            <span className="font-mono font-black text-zinc-900">{formatCurrency(panelPayNow)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-[#52525B]">Balance after</span>
            <span className="font-mono font-bold text-zinc-900">
              {formatCurrency(Math.max(0, panelTotal - panelPayNow))}
            </span>
          </div>
        </div>
        <p className="text-[10px] text-[#71717A] leading-snug">
          Posts one payment voucher per claim to the General Ledger and marks these claims
          cleared (partial pays oldest first; the remainder stays pending).
        </p>
        {canCollectPayment ? (
          <button
            type="button"
            disabled={panelProcessing || panelClaims.length === 0 || panelPayNow <= 0}
            onClick={() => setPayConfirmOpen(true)}
            className="w-full px-4 py-2.5 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-[#D4D4D8] text-white rounded-lg text-xs font-bold transition shadow-xs flex items-center justify-center gap-1.5"
          >
            <Banknote className="w-4 h-4" />
            {panelClaims.length === 0
              ? "Tick claims to pay"
              : `Pay ${formatCurrency(panelPayNow)}`}
          </button>
        ) : (
          <p className="text-[11px] text-[#71717A] italic">
            Your role can view claims but cannot disburse payments.
          </p>
        )}
      </aside>
      </div>

      {/* Sticky pay bar (<xl): the payment panel is below the technician
          list on smaller screens, so keep the pay action reachable the
          moment claims are ticked. */}
      {canCollectPayment && panelClaims.length > 0 && !payConfirmOpen && (
        <div className="fixed bottom-0 inset-x-0 z-40 xl:hidden bg-white border-t border-[#E4E4E7] shadow-[0_-4px_16px_rgba(0,0,0,0.08)] px-4 py-3 flex items-center gap-3">
          <div className="text-xs min-w-0">
            <span className="block font-bold text-zinc-900 truncate">
              {panelClaims.length} claim(s) · {formatCurrency(panelTotal)}
            </span>
            <span className="block text-[#71717A] truncate">Pay to {panelTech?.name || "technician"}</span>
          </div>
          <button
            type="button"
            disabled={panelProcessing || panelPayNow <= 0}
            onClick={() => setPayConfirmOpen(true)}
            className="ml-auto shrink-0 px-4 py-2.5 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-[#D4D4D8] text-white rounded-lg text-xs font-bold transition shadow-xs inline-flex items-center gap-1.5"
          >
            <Banknote className="w-4 h-4" />
            Pay {formatCurrency(panelPayNow)}
          </button>
        </div>
      )}

      {/* PAYMENT PANEL CONFIRM MODAL */}
      {payConfirmOpen && panelClaims.length > 0 && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white rounded-xl max-w-md w-full p-6 space-y-4 shadow-xl border border-[#E4E4E7] text-xs max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                <Banknote className="w-4 h-4 text-[#0D7A5F]" />
                Confirm payment
              </h3>
              <button
                type="button"
                onClick={() => setPayConfirmOpen(false)}
                className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md hover:bg-[#F4F4F5]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[#52525B]">Post this payment voucher to the General Ledger?</p>
            <div className="divide-y divide-[#F4F4F5] border border-[#E4E4E7] rounded-lg px-3">
              {[
                ["Pay to", `${panelTech?.name || "Technician"}${panelTech?.phone ? ` (${panelTech.phone})` : ""}`],
                ["Claims cleared", String(panelClaims.length)],
                ["Amount", formatCurrency(panelPayNow)],
                [
                  "From",
                  cashBankAccounts.find((a) => a.code === disbursingAccountCode)?.name ||
                    disbursingAccountCode,
                ],
                ["Method", payMethod],
                ...(payReference.trim() ? [["Reference", payReference.trim()]] : []),
                ...(payDescription.trim() ? [["Description", payDescription.trim()]] : []),
              ].map(([label, value]) => (
                <div key={label} className="flex items-center justify-between py-2">
                  <span className="text-[#71717A] font-semibold">{label}</span>
                  <span className="font-bold text-zinc-900">{value}</span>
                </div>
              ))}
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setPayConfirmOpen(false)}
                className="px-3.5 py-2 bg-white hover:bg-[#F4F4F5] text-zinc-800 border border-[#D4D4D8] rounded-lg text-xs font-bold transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={panelProcessing}
                onClick={executePanelPayment}
                className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-[#D4D4D8] text-white rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1.5"
              >
                <Check className="w-3.5 h-3.5" />
                {panelProcessing ? "Posting GL..." : "Post & pay"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══════════ 3 · PAYMENT VOUCHERS (client layout 2026-12-12):
          every payout posted to the General Ledger awaits the auditor's
          final confirmation here; sending one back reverses the payment
          and returns the claims to clearance. ══════════ */}
      {canApproveVouchers && (
        <div className="bg-white rounded-xl border border-purple-200 shadow-xs overflow-hidden">
          <div className="px-4 sm:px-5 py-3.5 border-b border-purple-100 bg-purple-50/60 flex items-center justify-between gap-3 flex-wrap">
            <div>
              <h3 className="text-sm font-bold text-purple-950 flex items-center gap-2">
                <Lock className="w-4 h-4 text-purple-700" />
                5 · Waiting auditor confirmation ({auditorVouchers.length})
              </h3>
              <p className="text-[11px] text-purple-900/70 mt-0.5">
                These expense vouchers are PAID and posted to the ledger. The auditor&apos;s confirmation is the final step — or send a voucher back to reverse the payment.
              </p>
            </div>
            <button
              type="button"
              onClick={fetchAuditorQueue}
              className="h-8 px-3 rounded-lg border border-purple-200 bg-white hover:bg-purple-50 text-xs font-semibold text-purple-900 inline-flex items-center gap-1.5 transition"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Refresh
            </button>
          </div>
          {auditorVouchers.length === 0 ? (
            <p className="px-4 sm:px-5 py-6 text-center text-xs text-[#71717A]">
              No payments waiting for auditor confirmation. Paid vouchers appear here to confirm —
              or send back to reverse the payment into clearance again.
            </p>
          ) : (
          <div className="divide-y divide-[#F4F4F5]">
            {auditorVouchers.map((voucher) => (
              <div key={voucher.journalEntryId} className="px-4 sm:px-5 py-3 space-y-2">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="text-xs">
                    <span className="font-mono font-bold text-zinc-900">{formatCurrency(voucher.total)}</span>
                    <span className="text-[#71717A]">
                      {" "}· paid by {voucher.postedBy} · {formatDateTime(voucher.postedAt)}
                    </span>
                    <span className="block text-[11px] text-[#52525B] mt-0.5">
                      {voucher.payments
                        .map((p) => `${p.technicianName} — ${p.jobNumber} · ${p.category} ${formatCurrency(p.amount)}`)
                        .join("  |  ") || voucher.memo}
                    </span>
                  </div>
                  {canApproveVouchers ? (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={auditorBusyId === voucher.journalEntryId}
                        onClick={() => handleAuditorAction(voucher, "approve_voucher")}
                        className="px-3 py-1.5 bg-purple-700 hover:bg-purple-800 disabled:opacity-40 text-white rounded-lg text-xs font-bold transition inline-flex items-center gap-1.5"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Confirm (Final Post)
                      </button>
                      <button
                        type="button"
                        disabled={auditorBusyId === voucher.journalEntryId}
                        onClick={() => {
                          setSendBackFor(sendBackFor === voucher.journalEntryId ? "" : voucher.journalEntryId);
                          setSendBackReason("");
                        }}
                        className="px-3 py-1.5 bg-white hover:bg-rose-50 disabled:opacity-40 text-rose-700 border border-rose-300 rounded-lg text-xs font-bold transition"
                      >
                        Send Back
                      </button>
                    </div>
                  ) : (
                    <span className="text-[11px] font-semibold text-purple-800 bg-purple-50 border border-purple-200 px-2 py-1 rounded-full">
                      Awaiting auditor
                    </span>
                  )}
                </div>
                {canApproveVouchers && sendBackFor === voucher.journalEntryId && (
                  <div className="flex items-center gap-2 flex-wrap bg-rose-50/60 border border-rose-100 rounded-lg p-2.5">
                    <input
                      type="text"
                      value={sendBackReason}
                      onChange={(e) => setSendBackReason(e.target.value)}
                      placeholder="Reason for sending back (shown in the audit log)"
                      className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded-lg border border-rose-200 bg-white text-xs focus:ring-1 focus:ring-rose-400 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={auditorBusyId === voucher.journalEntryId}
                      onClick={() => handleAuditorAction(voucher, "send_back_voucher")}
                      className="px-3 py-1.5 bg-rose-700 hover:bg-rose-800 disabled:opacity-40 text-white rounded-lg text-xs font-bold transition"
                    >
                      Reverse payment &amp; send back
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
          )}
        </div>
      )}


      {/* ADD EXPENSE ON BEHALF (item 10): pick the technician's job, then
          the shared QuickExpenseDrawer files the claim on that job. */}
      {addExpenseTarget && !quickExpenseOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white rounded-xl max-w-md w-full p-6 space-y-4 shadow-xl border border-[#E4E4E7] text-xs">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <div>
                <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                  <Receipt className="w-4 h-4 text-amber-700" />
                  Add Expense for {addExpenseTarget.technicianName}
                </h3>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  For when the technician didn&apos;t add the expense themselves. The claim is filed on the selected job, in the technician&apos;s name.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAddExpenseTarget(null)}
                className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md hover:bg-[#F4F4F5]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="font-bold text-[#18181B] block mb-1">Job *</label>
              <select
                value={addExpenseJobId}
                onChange={(e) => setAddExpenseJobId(e.target.value)}
                className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] font-semibold text-xs focus:bg-white focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none"
              >
                {addExpenseTarget.jobs.map((job) => (
                  <option key={job.id} value={job.id}>
                    {job.jobNumber} — {job.customer.name} ({job.status})
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setAddExpenseTarget(null)}
                className="px-3.5 py-2 bg-white hover:bg-[#F4F4F5] text-zinc-800 border border-[#D4D4D8] rounded-lg text-xs font-bold transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!addExpenseJobId}
                onClick={() => setQuickExpenseOpen(true)}
                className="px-3.5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:opacity-40 text-white rounded-lg text-xs font-bold transition"
              >
                Continue
              </button>
            </div>
          </div>
        </div>
      )}
      {addExpenseTarget && (
        <QuickExpenseDrawer
          isOpen={quickExpenseOpen}
          onClose={() => {
            setQuickExpenseOpen(false);
            setAddExpenseTarget(null);
          }}
          jobId={addExpenseJobId}
          technicianId={addExpenseTarget.technicianId}
          onExpenseLogged={() => {
            setQuickExpenseOpen(false);
            setAddExpenseTarget(null);
            fetchExpenses();
          }}
        />
      )}

      {/* Full technician ledger (module 12 §13) */}
      {ledgerTech && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-2 sm:p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white rounded-xl w-[96vw] max-w-[1400px] h-[92vh] flex flex-col shadow-xl border border-[#E4E4E7]">
            <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-[#E4E4E7] flex-wrap">
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                <BookOpen className="w-4 h-4 text-[#0D7A5F]" />
                Technician Ledger — {ledgerTech.name}
                {((data?.technicians || []).find((t) => t.id === ledgerTech.id)?.cashPendingAmount || 0) > 0 && (
                  <span className="text-[10px] font-bold text-rose-900 bg-rose-100 border border-rose-300 px-2 py-0.5 rounded-full">
                    Cash pending{" "}
                    {formatCurrency(
                      (data?.technicians || []).find((t) => t.id === ledgerTech.id)?.cashPendingAmount || 0
                    )}{" "}
                    — expenses blocked
                  </span>
                )}
              </h3>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => printTechnicianLedger(ledgerTech)}
                  className="px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition inline-flex items-center gap-1.5"
                >
                  <Printer className="w-3.5 h-3.5" /> Print ledger (A4 landscape)
                </button>
                <button
                  type="button"
                  onClick={() => setLedgerTech(null)}
                  className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md hover:bg-[#F4F4F5]"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <TechnicianLedgerView technicianId={ledgerTech.id} />
            </div>
          </div>
        </div>
      )}

      {/* Lightbox Modal for Receipt Images */}
      <ImageLightboxModal
        isOpen={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        images={lightboxImages}
        initialIndex={lightboxIndex}
        title="Expense Receipt Proof"
        filePrefix="expense-receipt"
      />
    </div>
  );
}
