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
  ArrowRight,
  ExternalLink,
  DollarSign,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Check,
  X,
  CreditCard,
  Banknote,
  Building,
  RefreshCw,
  Search,
  Filter,
  Eye,
  Lock,
} from "lucide-react";
import ImageLightboxModal from "@/components/modals/ImageLightboxModal";
import QuickExpenseDrawer from "@/components/drawers/QuickExpenseDrawer";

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
  // Pending on jobs not yet completed — visible, clears on completion.
  totalPendingJobIncomplete?: number;
  totalPaid: number;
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

export default function TechnicianExpensesPage() {
  const router = useRouter();
  const { activeRole, currentPersona, hasPermission } = useRole();
  const isStorekeeper = activeRole === "storekeeper";
  const canViewFinancials = hasPermission("jobs.view_financials");
  const canApproveLateClaim = hasPermission("jobs.approve_late_claim");
  // Item 10 (2026-12-08 batch): the accountant can file an expense on a
  // technician's behalf from this screen when the technician didn't.
  const canFileExpense = hasPermission("jobs.expense_claim");
  const canApproveVouchers = hasPermission("accounts.approve_vouchers");

  const [dateParam, setDateParam] = useState<string>(() => {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Karachi",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  });

  const [isAllDates, setIsAllDates] = useState(true);
  const [statusFilter, setStatusFilter] = useState<"all" | "pending" | "partial" | "cleared">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<{
    date: string;
    autoExpenseSettings?: { foodPerDay: number; petrolPerKm: number };
    summary: {
      totalClaimed: number;
      totalPending: number;
      totalPendingJobIncomplete?: number;
      totalPaid: number;
      activeTechniciansCount: number;
      pendingTechniciansCount: number;
      totalClaimsCount: number;
    };
    technicians: TechnicianSummary[];
  } | null>(null);

  // Expanded technician accordion state
  const [expandedTechIds, setExpandedTechIds] = useState<Record<string, boolean>>({});

  // Clearance Modal State
  const [clearanceModalOpen, setClearanceModalOpen] = useState(false);
  const [clearanceTarget, setClearanceTarget] = useState<{
    type: "technician" | "job" | "claim";
    technicianId?: string;
    technicianName?: string;
    jobId?: string;
    jobNumber?: string;
    claimId?: string;
    maxAmount: number;
    noteLabel?: string;
  } | null>(null);

  const [clearanceMode, setClearanceMode] = useState<"full" | "partial">("full");
  const [partialAmount, setPartialAmount] = useState<string>("");
  const [disbursingAccountCode, setDisbursingAccountCode] = useState<string>("11101");
  const [cashBankAccounts, setCashBankAccounts] = useState<
    Array<{ code: string; name: string; isDefault?: boolean; balance?: number }>
  >([]);
  const [paymentNotes, setPaymentNotes] = useState<string>("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [successMsg, setSuccessMsg] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string>("");

  // Lightbox Modal state
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxImages, setLightboxImages] = useState<string[]>([]);
  const [lightboxIndex, setLightboxIndex] = useState(0);

  // ── Fast Clearance Queue (flat, pending-only, oldest first, all dates) ──────
  // Built for peak-time: decide and pay without opening a single modal per claim.
  interface QueueClaim {
    id: string;
    jobId: string;
    jobNumber: string;
    customerName: string;
    technicianId: string;
    technicianName: string;
    amount: number;
    note: string;
    category: string;
    source?: string | null;
    createdAt: string;
    hasReceipt: boolean;
    receiptCount: number;
    isJobCompleted: boolean;
    // Leftover-stock block (client rule 2026-12-02): the claim's job still
    // has unaccounted stock out with the technician — clearance is refused
    // server-side until it is returned (or reported misplaced).
    stockBlocked: boolean;
    stockOutstanding: Array<{ description: string; qty: number }>;
    jobStatus?: string;
    isPartial: boolean;
    status: string;
    paidAmount: number;
    remainingAmount: number;
  }
  const canCollectPayment = hasPermission("jobs.collect_payment");
  const [queueClaims, setQueueClaims] = useState<QueueClaim[]>([]);
  const [queueExcluded, setQueueExcluded] = useState<{ count: number; total: number }>({
    count: 0,
    total: 0,
  });
  const [queueTruncated, setQueueTruncated] = useState(false);
  const [queueLoading, setQueueLoading] = useState(true);
  const [showAllTechChips, setShowAllTechChips] = useState(false);
  const [queueFilter, setQueueFilter] = useState("");
  const [selectedQueueIds, setSelectedQueueIds] = useState<string[]>([]);
  const [queueNotes, setQueueNotes] = useState("");
  const [queueErrors, setQueueErrors] = useState<Record<string, string>>({});
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const [bulkProcessing, setBulkProcessing] = useState(false);
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);
  const [bulkPartialAmount, setBulkPartialAmount] = useState("");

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
      const res = await fetch("/api/jobs/expenses?auditorQueue=1");
      if (!res.ok) return;
      const json = await res.json();
      setAuditorVouchers(json.vouchers || []);
    } catch {
      // keep the last good queue on screen
    }
  }

  useEffect(() => {
    fetchAuditorQueue();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
      fetchQueue();
      fetchExpenses();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setAuditorBusyId("");
    }
  }

  async function fetchQueue() {
    try {
      setQueueLoading(true);
      const res = await fetch("/api/jobs/expenses?queue=1");
      if (!res.ok) return;
      const json = await res.json();
      const rows: QueueClaim[] = json.queue || [];
      setQueueClaims(rows);
      setQueueExcluded({
        count: Number(json.summary?.excludedJobIncompleteCount) || 0,
        total: Number(json.summary?.excludedJobIncompleteTotal) || 0,
      });
      setQueueTruncated(Boolean(json.summary?.truncated));
      setSelectedQueueIds((prev) =>
        prev.filter((id) => rows.some((c) => c.id === id && !c.stockBlocked))
      );
    } catch {
      // keep the last good queue on screen
    } finally {
      setQueueLoading(false);
    }
  }

  useEffect(() => {
    fetchQueue();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Receipt photos are fetched on demand (never inlined in the queue payload).
  async function fetchClaimReceipts(claimId: string): Promise<string[]> {
    try {
      const res = await fetch(`/api/jobs/expenses?receiptFor=${claimId}`);
      if (!res.ok) return [];
      const json = await res.json();
      return (json.receiptUrls || []).filter(Boolean);
    } catch {
      return [];
    }
  }

  async function ensureThumb(claimId: string) {
    if (thumbUrls[claimId]) return;
    const urls = await fetchClaimReceipts(claimId);
    if (urls[0]) setThumbUrls((prev) => ({ ...prev, [claimId]: urls[0] }));
  }

  async function openQueueReceipt(claim: QueueClaim) {
    const urls = await fetchClaimReceipts(claim.id);
    if (urls.length > 0) openLightbox(urls);
  }


  async function executeBulkClearance(partialAmount?: number) {
    if (selectedQueueIds.length === 0 || bulkProcessing) return;
    try {
      setBulkProcessing(true);
      setQueueErrors({});
      const res = await fetch("/api/jobs/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "clear_claims_bulk",
          claimIds: selectedQueueIds,
          disbursingAccountCode,
          paymentNotes: queueNotes.trim(),
          ...(partialAmount ? { amountToPay: partialAmount } : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Bulk clearance failed");

      const results: Array<{
        claimId: string;
        success: boolean;
        paidNow?: number;
        isPartial?: boolean;
        error?: string;
      }> = json.results || [];
      const succeededIds = new Set(
        results.filter((r) => r.success).map((r) => r.claimId)
      );
      const errors: Record<string, string> = {};
      results
        .filter((r) => !r.success)
        .forEach((r) => {
          errors[r.claimId] = r.error || "Failed";
        });
      setQueueErrors(errors);

      // Instalment model (2026-12-02): a succeeded claim may be fully
      // paid (leaves the queue) or Partially Paid (stays with a reduced
      // remaining balance on the SAME row). Refetch both views so the
      // numbers on screen are exactly the server's — no local rewriting.
      if (succeededIds.size > 0) {
        fetchQueue();
        fetchExpenses();
        fetchAuditorQueue();
      }

      setBulkConfirmOpen(false);
      setBulkPartialAmount("");
      setSuccessMsg(
        `Bulk clearance: paid ${formatCurrency(json.totalPaid || 0)} across ${json.clearedCount} claim(s)` +
          (json.failedCount
            ? ` · ${json.failedCount} failed/skipped and kept in the queue.`
            : ".")
      );
      setTimeout(() => setSuccessMsg(""), 8000);
    } catch (err: any) {
      alert(err.message);
    } finally {
      setBulkProcessing(false);
    }
  }

  async function fetchExpenses() {
    try {
      setLoading(true);
      const url = `/api/jobs/expenses?date=${isAllDates ? "all" : dateParam}`;
      const res = await fetch(url);
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to load expenses");
      }
      const json = await res.json();
      setData(json);
      // Item 9 (2026-12-08 batch): expense details stay COLLAPSED by
      // default — the client objected to every technician's breakdown
      // sitting open on load. Details open only when the user expands a
      // technician or clicks the "Pending Disbursal" summary card.
    } catch (e: any) {
      setErrorMsg(e.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchExpenses();
  }, [dateParam, isAllDates]);

  // Disbursing accounts for the clearance payout (items 7+8, 2026-12-08
  // batch): the FULL chart-derived cash & bank list with live balances
  // from /api/accounting-config (cashBankAccounts — readable by any
  // signed-in role). The older source, the onboarding-configured
  // FinancialAccount list, only held the few accounts set up there, which
  // is why accounts were "not showing completely". Fallbacks kept:
  // financialAccounts, then the accounts cashbook view.
  useEffect(() => {
    let cancelled = false;
    (async () => {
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
      if (cancelled || list.length === 0) return;
      setCashBankAccounts(list);
      setDisbursingAccountCode((current) => {
        if (current && list.some((a) => a.code === current)) return current;
        return list.find((a) => a.isDefault)?.code || list[0].code;
      });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Real-time synchronization subscription
  useEffect(() => {
    const unsub = realtimeSync.subscribe((evt) => {
      if (
        evt.type === "EXPENSE_CLEARED" ||
        evt.type === "JOB_UPDATED" ||
        evt.message?.toLowerCase().includes("expense")
      ) {
        fetchExpenses();
      }
    });
    return () => unsub();
  }, [dateParam, isAllDates]);

  const toggleExpand = (techId: string) => {
    setExpandedTechIds((prev) => ({ ...prev, [techId]: !prev[techId] }));
  };

  const openClearTechnician = (tech: TechnicianSummary) => {
    // Leftover-stock block (client rule 2026-12-02): claims of jobs with
    // unaccounted stock are not payable in this sweep either — the server
    // excludes them; the modal's ceiling excludes them too so the entered
    // amount can never silently cover a blocked claim.
    const blockedPending = (tech.claims || [])
      .filter((c) => (c.status === "pending" || c.status === "partially_paid") && c.stockBlocked)
      .reduce((s, c) => s + (c.remainingAmount ?? c.amount), 0);
    const clearablePending = Math.max(0, Math.round((tech.totalPending - blockedPending) * 100) / 100);
    setClearanceTarget({
      type: "technician",
      technicianId: tech.id,
      technicianName: tech.name,
      maxAmount: clearablePending,
      noteLabel:
        `All clearable pending claims for ${tech.name} on ${isAllDates ? "all dates" : dateParam}` +
        (blockedPending > 0
          ? ` — excluding ${formatCurrency(blockedPending)} blocked by unreturned stock`
          : "") +
        ((tech.totalPendingJobIncomplete || 0) > 0
          ? ` — ${formatCurrency(tech.totalPendingJobIncomplete || 0)} on jobs not yet completed clears when those jobs complete`
          : ""),
    });
    setClearanceMode("full");
    setPartialAmount(String(clearablePending));
    setPaymentNotes("");
    setClearanceModalOpen(true);
  };

  const openClearClaim = (claim: ClaimItem, techName: string) => {
    setClearanceTarget({
      type: "claim",
      claimId: claim.id,
      jobId: claim.jobId,
      jobNumber: claim.jobNumber,
      technicianName: techName,
      maxAmount: claim.remainingAmount ?? Math.max(0, claim.amount - (claim.paidAmount || 0)),
      noteLabel:
        `${claim.category} (${claim.note}) on Job #${claim.jobNumber}` +
        (claim.status === "partially_paid"
          ? ` — partially paid: ${formatCurrency(claim.paidAmount || 0)} of ${formatCurrency(claim.amount)} already disbursed`
          : ""),
    });
    setClearanceMode("full");
    setPartialAmount(String(claim.remainingAmount ?? Math.max(0, claim.amount - (claim.paidAmount || 0))));
    setPaymentNotes("");
    setClearanceModalOpen(true);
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

  const handleExecuteClearance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!clearanceTarget) return;

    try {
      setIsProcessing(true);
      setErrorMsg("");

      const amountToPay =
        clearanceMode === "partial" ? Number(partialAmount) : clearanceTarget.maxAmount;

      if (!amountToPay || amountToPay <= 0 || amountToPay > clearanceTarget.maxAmount) {
        alert("Please enter a valid disbursement amount.");
        return;
      }

      let payload: any = {
        disbursingAccountCode,
        paymentNotes: paymentNotes.trim(),
        amountToPay,
      };

      if (clearanceTarget.type === "technician") {
        payload.action = "clear_technician";
        payload.technicianId = clearanceTarget.technicianId;
        payload.date = isAllDates ? "all" : dateParam;
      } else if (clearanceTarget.type === "job") {
        payload.action = "clear_job";
        payload.jobId = clearanceTarget.jobId;
      } else if (clearanceTarget.type === "claim") {
        payload.action = "clear_claim";
        payload.claimId = clearanceTarget.claimId;
        payload.jobId = clearanceTarget.jobId;
      }

      const res = await fetch("/api/jobs/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Clearance failed");
      }

      setClearanceModalOpen(false);
      setSuccessMsg(
        `Successfully disbursed ${formatCurrency(amountToPay)} to ${
          clearanceTarget.technicianName || "technician"
        } with balanced General Ledger posting.`
      );
      setTimeout(() => setSuccessMsg(""), 6000);

      // Instalment model (2026-12-02): refetch both views so partially
      // paid claims show their exact paid/remaining state.
      fetchExpenses();
      fetchQueue();
      fetchAuditorQueue();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setIsProcessing(false);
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

  if (isStorekeeper || !canViewFinancials) {
    return (
      <div className="p-8 max-w-xl mx-auto text-center space-y-3">
        <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center mx-auto border border-rose-200">
          <Lock className="w-6 h-6" />
        </div>
        <h3 className="text-base font-bold text-[#18181B]">
          Technician Field Expenses Clearance Restricted
        </h3>
        <p className="text-xs text-[#71717A]">
          This section requires accountant or financial clearance privileges. Storekeeper accounts are restricted to material fulfillment queues.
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

  // Fast-queue derived values (visible = after the queue's own text filter)
  const visibleQueue = queueClaims.filter((c) => {
    if (!queueFilter.trim()) return true;
    const q = queueFilter.toLowerCase();
    return (
      c.technicianName.toLowerCase().includes(q) ||
      c.jobNumber.toLowerCase().includes(q) ||
      c.customerName.toLowerCase().includes(q) ||
      c.category.toLowerCase().includes(q) ||
      c.note.toLowerCase().includes(q)
    );
  });
  // Client rule 2026-12-12: the queue only contains clearance-eligible
  // claims (completed/closed jobs + daily unallocated); the
  // leftover-stock block disables a row within it.
  const selectableVisible = visibleQueue.filter((c) => !c.stockBlocked);
  const visibleQueueTotal = visibleQueue.reduce((s, c) => s + (c.remainingAmount ?? c.amount), 0);
  const selectedQueueClaims = queueClaims.filter((c) => selectedQueueIds.includes(c.id));
  const selectedQueueTotal = selectedQueueClaims.reduce((s, c) => s + (c.remainingAmount ?? c.amount), 0);
  const allVisibleSelected =
    selectableVisible.length > 0 &&
    selectableVisible.every((c) => selectedQueueIds.includes(c.id));

  // Commission separation in the queue (client feedback 2026-12-02): rows
  // render in two groups — Expense Claims, then Commission — each with its
  // own count/subtotal. One shared selection set; bulk clearance mechanics
  // are unchanged. Order inside each group stays oldest-first.
  const queueGroups = [
    { key: "expenses", title: "Expense Claims", rows: visibleQueue.filter((c) => !isCommissionClaim(c)) },
    { key: "commission", title: "Commission", rows: visibleQueue.filter((c) => isCommissionClaim(c)) },
  ]
    .filter((g) => g.rows.length > 0)
    // Item 12 (2026-12-08 batch): group subtotals must sum the REMAINING
    // payable amount like every other figure on this screen (queue total,
    // KPI pending, per-technician due) — summing the full claim amount
    // made the same screen disagree with itself on partially-paid claims.
    .map((g) => ({ ...g, subtotal: g.rows.reduce((s, c) => s + (c.remainingAmount ?? c.amount), 0) }));

  // Same split for one technician's itemized breakdown table. This table
  // shows claim history (paid rows included) under a "Claim Amount"
  // column, so its subtotal stays Σ claim amount — it agrees with the
  // header's "Total Claimed" pill; the "Due Payout" pill carries the
  // remaining-based figure.
  // Claims grouped expense/commission (client feedback 2026-12-02), then
  // under job headers (client layout 2026-12-12), filtered by the
  // technician card's tab: Pending & partial / Cleared / All.
  const techClaimGroups = (tech: TechnicianSummary) => {
    const tab = claimTabByTech[tech.id] || "pending";
    const inTab = (c: ClaimItem) =>
      tab === "all"
        ? true
        : tab === "cleared"
          ? c.status === "paid"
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
          jobNumber: first.jobId ? first.jobNumber : "Daily claims (no job)",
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
    return [
      { key: "expenses", title: "Expense Claims", rows: visible.filter((c) => !isCommissionClaim(c)) },
      { key: "commission", title: "Commission", rows: visible.filter((c) => isCommissionClaim(c)) },
    ]
      .filter((g) => g.rows.length > 0)
      .map((g) => ({
        ...g,
        subtotal: g.rows.reduce((sum, c) => sum + c.amount, 0),
        jobGroups: jobGroupsOf(g.rows),
      }));
  };

  // A claim can be ticked for the Payment panel only when clearance is
  // actually open for it: pending, stage-eligible, stock returned.
  const isPanelSelectable = (c: ClaimItem) =>
    (c.status === "pending" || c.status === "partially_paid") &&
    c.clearanceEligible !== false &&
    !c.stockBlocked &&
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
      const notes = [payMethod, payReference.trim()].filter(Boolean).join(" · ");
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
      setSuccessMsg(
        `Paid ${formatCurrency(json.totalPaid || 0)} to ${panelTech?.name || "technician"} across ${json.clearedCount} claim(s) — voucher posted to the General Ledger and awaiting auditor confirmation below.` +
          (json.failedCount ? ` ${json.failedCount} claim(s) could not be paid and stay pending.` : "")
      );
      setTimeout(() => setSuccessMsg(""), 8000);
      fetchExpenses();
      fetchQueue();
      fetchAuditorQueue();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setPanelProcessing(false);
    }
  }

  const toggleQueueClaim = (claimId: string, checked: boolean) => {
    setSelectedQueueIds((prev) =>
      checked ? [...new Set([...prev, claimId])] : prev.filter((id) => id !== claimId)
    );
  };
  const toggleSelectAllVisible = (checked: boolean) => {
    const visibleIds = selectableVisible.map((c) => c.id);
    setSelectedQueueIds((prev) =>
      checked
        ? [...new Set([...prev, ...visibleIds])]
        : prev.filter((id) => !visibleIds.includes(id))
    );
  };

  // Filter technicians based on search and status
  const filteredTechnicians = (data?.technicians || []).filter((tech) => {
    // Search query
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const matchName = tech.name.toLowerCase().includes(q);
      const matchPhone = tech.phone.includes(q);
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
    if (statusFilter === "cleared") return tech.isAllCleared;

    return true;
  });

  return (
    <div className="space-y-6 w-full max-w-[1600px] mx-auto p-4 sm:p-6">
      {/* Enterprise Page Header */}
      <PageHeader
        breadcrumbs={[
          { label: "Jobs", href: "/jobs" },
          { label: "Technician Field Expenses" },
        ]}
        title="Technician Field Expenses & Clearance"
        subtitle="Daily on-site expense claims logged by technicians. Only completed / closed jobs come for clearance — claims on jobs still in progress wait until the job completes; daily food/petrol claims clear any day. Reconcile, approve, and clear in full or partial payouts."
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <Link
              href="/jobs"
              className="h-8 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-2xs"
            >
              <Briefcase className="w-3.5 h-3.5 text-[#71717A]" />
              Jobs Directory
            </Link>
            <button
              type="button"
              onClick={fetchExpenses}
              disabled={loading}
              className="h-8 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-2xs"
            >
              <RefreshCw className={cn("w-3.5 h-3.5 text-[#0D7A5F]", loading && "animate-spin")} />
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

      {/* One flow, two entry points — say it plainly so the queue and the
          per-technician section don't read as two competing systems. */}
      <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-950">
        <strong>How to clear:</strong> use <strong>A · Pending Clearance Queue</strong> below to pay
        many technicians at once (all dates), <strong>or</strong> use{" "}
        <strong>B · Find technician</strong> further down to pay one technician. Both pay the{" "}
        <em>same</em> claims — paying in one removes the claim from the other. Totals differ
        because the cards follow the Date Scope ({isAllDates ? "All Dates" : dateParam}) while the
        queue is always all-dates clearable; blocked/waiting amounts are labelled in the queue.
      </div>

      {/* KPI Financial Overview Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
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
            setStatusFilter("pending");
            document
              .getElementById("tech-breakdown")
              ?.scrollIntoView({ behavior: "smooth", block: "start" });
          }}
          className="p-4 rounded-xl bg-white border border-amber-200 shadow-xs space-y-1 relative overflow-hidden text-left hover:border-amber-400 hover:shadow-sm transition cursor-pointer"
          title="Show the pending technicians' expense details"
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-amber-900 uppercase tracking-wider">
              Pending Disbursal · {isAllDates ? "All dates" : dateParam}
            </span>
            <div className="w-7 h-7 rounded-lg bg-amber-50 text-amber-700 flex items-center justify-center border border-amber-200">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-black font-mono text-amber-950">
            {formatCurrency(data?.summary.totalPending || 0)}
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
        </button>

        {/* Card 2: Disbursed / Cleared */}
        <div className="p-4 rounded-xl bg-white border border-emerald-200 shadow-xs space-y-1 relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-emerald-900 uppercase tracking-wider">
              Disbursed / Cleared
            </span>
            <div className="w-7 h-7 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center border border-emerald-200">
              <CheckCircle2 className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-black font-mono text-emerald-950">
            {formatCurrency(data?.summary.totalPaid || 0)}
          </div>
          <p className="text-[11px] text-emerald-800">
            Posted directly to General Ledger
          </p>
        </div>

        {/* Card 3: Total Gross Claimed */}
        <div className="p-4 rounded-xl bg-white border border-[#E4E4E7] shadow-xs space-y-1 relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider">
              Total Field Claims · {isAllDates ? "All dates" : dateParam}
            </span>
            <div className="w-7 h-7 rounded-lg bg-zinc-50 text-[#71717A] flex items-center justify-center border border-zinc-200">
              <Receipt className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-black font-mono text-[#18181B]">
            {formatCurrency(data?.summary.totalClaimed || 0)}
          </div>
          <p className="text-[11px] text-[#71717A]">
            {data?.summary.totalClaimsCount || 0} items logged from mobile app
          </p>
        </div>

        {/* Card 4: Active Technicians */}
        <div className="p-4 rounded-xl bg-white border border-blue-200 shadow-xs space-y-1 relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-blue-900 uppercase tracking-wider">
              Active Field Technicians
            </span>
            <div className="w-7 h-7 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center border border-blue-200">
              <User className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-black font-mono text-blue-950">
            {data?.summary.activeTechniciansCount || 0}
          </div>
          <p className="text-[11px] text-blue-800">
            Assigned or logged expenses on {isAllDates ? "all dates" : data?.date || "today"}
          </p>
        </div>
      </div>

      {/* ══════════ FAST CLEARANCE QUEUE (peak-time, one screen, bulk) ══════════ */}
      <div className="bg-white rounded-xl border border-amber-200 shadow-xs overflow-hidden ring-1 ring-amber-100">
        <div className="px-4 sm:px-5 py-3.5 bg-[#FFFBEB] border-b border-amber-200/80 flex flex-col xl:flex-row xl:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
              <Receipt className="w-4 h-4 text-amber-700" />
              A · Pending Clearance Queue (pay many at once)
              <span className="text-[10px] font-bold text-amber-900 bg-amber-100 border border-amber-300 px-2 py-0.5 rounded-full">
                {queueClaims.length} pending · {formatCurrency(queueClaims.reduce((s, c) => s + (c.remainingAmount ?? c.amount), 0))} remaining
              </span>
            </h3>
            <p className="text-[11px] text-[#71717A] mt-0.5">
              Every clearable technician claim across all dates, oldest first — only completed/closed
              jobs (plus daily food/petrol) come for clearance. Tick, then pay — no per-claim windows.
              <span className="block font-semibold text-[#0D7A5F] mt-0.5">
                Clearable now: {formatCurrency(queueClaims.filter((c) => !c.stockBlocked).reduce((sum, c) => sum + (c.remainingAmount ?? c.amount), 0))}
                {" "}({queueClaims.filter((c) => !c.stockBlocked).length} claim(s)) — tick the box next to a claim, then press Pay Selected.
              </span>
              {queueClaims.some((c) => c.stockBlocked) && (
                <span className="block font-semibold text-rose-700 mt-0.5">
                  Blocked: {formatCurrency(queueClaims.filter((c) => c.stockBlocked).reduce((sum, c) => sum + (c.remainingAmount ?? c.amount), 0))}
                  {" "}cannot clear until the leftover stock on that job is returned to the storekeeper
                  (or reported misplaced) — the blocked rows below name the stock.
                </span>
              )}
              {queueExcluded.total > 0 && (
                <span className="block font-semibold text-zinc-600 mt-0.5">
                  Waiting: {formatCurrency(queueExcluded.total)} across {queueExcluded.count} claim(s) is on
                  jobs not yet completed — it will appear here when those jobs complete.
                </span>
              )}
              {queueTruncated && (
                <span className="text-amber-800 font-semibold"> Showing the oldest 500 — clear some to reveal the rest.</span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={queueFilter}
                onChange={(e) => setQueueFilter(e.target.value)}
                placeholder="Filter queue: tech, job, category..."
                className="pl-9 pr-3 py-1.5 rounded-lg border border-[#D4D4D8] bg-white text-xs focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none w-52"
              />
            </div>
            <button
              type="button"
              onClick={fetchQueue}
              disabled={queueLoading}
              className="h-8 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition"
            >
              <RefreshCw className={cn("w-3.5 h-3.5 text-[#0D7A5F]", queueLoading && "animate-spin")} />
              Refresh Queue
            </button>
          </div>
        </div>

        {/* Bulk action bar */}
        <div className="px-4 sm:px-5 py-3 bg-white border-b border-[#E4E4E7] flex flex-col lg:flex-row lg:items-center gap-3">
          <div className="text-xs text-[#52525B] font-medium flex items-center gap-3 flex-wrap">
            <span>
              Visible: <strong className="text-zinc-900">{visibleQueue.length}</strong> ·{" "}
              <strong className="font-mono text-zinc-900">{formatCurrency(visibleQueueTotal)}</strong>
            </span>
            <span className="text-[#D4D4D8]">|</span>
            <span>
              Selected: <strong className="text-[#0D7A5F]">{selectedQueueClaims.length}</strong> ·{" "}
              <strong className="font-mono text-[#0D7A5F]">{formatCurrency(selectedQueueTotal)}</strong>
            </span>
          </div>
          <div className="flex items-center gap-2 flex-wrap lg:ml-auto">
            <select
              value={disbursingAccountCode}
              onChange={(e) => setDisbursingAccountCode(e.target.value)}
              className="bg-[#F4F4F5] px-2.5 py-2 rounded-lg border border-[#D4D4D8] font-semibold text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none"
              title="Disbursing account for bulk payments"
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
            <input
              type="text"
              value={queueNotes}
              onChange={(e) => setQueueNotes(e.target.value)}
              placeholder="Voucher ref / notes (optional)"
              className="px-2.5 py-2 rounded-lg border border-[#D4D4D8] bg-[#FAFAFA] text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none w-48"
            />
            {canCollectPayment ? (
              <>
                <button
                  type="button"
                  disabled={selectedQueueIds.length === 0 || bulkProcessing}
                  onClick={() => setBulkConfirmOpen(true)}
                  className="px-3.5 py-2 bg-white hover:bg-[#F4F4F5] disabled:opacity-40 text-zinc-800 border border-[#0D7A5F] rounded-lg text-xs font-bold transition inline-flex items-center gap-1.5"
                >
                  <Check className="w-3.5 h-3.5 text-[#0D7A5F]" />
                  Clear Selected…
                </button>
                <button
                  type="button"
                  disabled={selectedQueueIds.length === 0 || bulkProcessing}
                  onClick={() => executeBulkClearance()}
                  className="px-3.5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:opacity-40 text-white rounded-lg text-xs font-bold transition shadow-xs inline-flex items-center gap-1.5"
                >
                  <Banknote className="w-3.5 h-3.5" />
                  {bulkProcessing
                    ? "Paying..."
                    : `Pay Selected (${selectedQueueClaims.length}) · ${formatCurrency(selectedQueueTotal)}`}
                </button>
              </>
            ) : (
              <span className="text-[11px] text-[#71717A] italic">
                Your role can view the queue but cannot disburse payments.
              </span>
            )}
          </div>
        </div>

        {/* Queue table */}
        {queueLoading && queueClaims.length === 0 ? (
          <div className="p-10 text-center text-xs text-[#71717A] flex items-center justify-center gap-2">
            <div className="w-4 h-4 border-2 border-[#0D7A5F] border-t-transparent rounded-full animate-spin" />
            Loading pending claims...
          </div>
        ) : visibleQueue.length === 0 ? (
          <div className="p-10 text-center bg-white space-y-1.5">
            <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto" />
            <p className="text-xs font-bold text-[#18181B]">
              {queueClaims.length === 0 ? "No pending claims — all clear." : "No claims match the queue filter."}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[560px] overflow-y-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="sticky top-0 z-10">
                <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F9FAFB]">
                  <th className="py-2.5 px-3 w-10">
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      onChange={(e) => toggleSelectAllVisible(e.target.checked)}
                      className="w-4 h-4 rounded accent-[#0D7A5F]"
                      title="Select all visible (clearable) claims"
                    />
                  </th>
                  <th className="py-2.5 px-3">Logged</th>
                  <th className="py-2.5 px-3">Technician</th>
                  <th className="py-2.5 px-3">Work Order</th>
                  <th className="py-2.5 px-3">Category</th>
                  <th className="py-2.5 px-3">Description</th>
                  <th className="py-2.5 px-3 text-center">Receipt</th>
                  <th className="py-2.5 px-3 text-right">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7]">
                {queueGroups.map((g) => (
                  <Fragment key={g.key}>
                    <tr className="bg-[#F4F4F5]">
                      <td colSpan={8} className="py-1.5 px-3 text-[11px] font-bold uppercase tracking-wider text-[#52525B] border-y border-[#E4E4E7]">
                        {g.title} ({g.rows.length}) · {formatCurrency(g.subtotal)}
                      </td>
                    </tr>
                    {g.rows.map((claim) => {
                  const checked = selectedQueueIds.includes(claim.id);
                  return (
                    <tr
                      key={claim.id}
                      className={cn(
                        "transition",
                        checked ? "bg-emerald-50/60" : "hover:bg-[#FAFAFA]",
                        // Stock-blocked claims must LOOK inactive upfront
                        // (owner request 2026-12-04), not just refuse at pay time.
                        claim.stockBlocked && "opacity-60 bg-rose-50/40"
                      )}
                    >
                      <td className="py-2 px-3">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={claim.stockBlocked}
                          onChange={(e) => toggleQueueClaim(claim.id, e.target.checked)}
                          className="w-4 h-4 rounded accent-[#0D7A5F] disabled:opacity-30"
                          title={
                            claim.stockBlocked
                              ? "Leftover stock not returned for this job — cannot clear"
                              : "Select claim"
                          }
                        />
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap text-[#52525B]">
                        {formatDateTime(claim.createdAt)}
                        {claim.status === "partially_paid" ? (
                          <span className="block text-[10px] font-bold text-blue-700">Partially Paid</span>
                        ) : claim.isPartial ? (
                          <span className="block text-[10px] font-bold text-blue-700">Instalment remainder</span>
                        ) : null}
                      </td>
                      <td className="py-2 px-3 font-semibold text-zinc-900 whitespace-nowrap">{claim.technicianName}</td>
                      <td className="py-2 px-3">
                        <Link href={`/jobs/${claim.jobId}`} target="_blank" className="font-mono font-bold text-[#0D7A5F] hover:underline">
                          {claim.jobNumber}
                        </Link>
                        <span className="block text-[10px] text-zinc-500 truncate max-w-[150px]">{claim.customerName}</span>
                        {claim.jobId && (
                          <span className="inline-flex items-center gap-1 mt-0.5 text-[9px] font-bold text-zinc-700 bg-zinc-50 border border-zinc-200 px-1.5 py-0.5 rounded-full">
                            {jobStageLabel(claim.jobStatus)}
                          </span>
                        )}
                        {claim.stockBlocked && (
                          <span
                            className="inline-flex items-center gap-1 mt-0.5 text-[9px] font-bold text-rose-800 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded-full"
                            title={`Clearance blocked — leftover stock not returned: ${claim.stockOutstanding
                              .map((o) => `${o.description} (${o.qty})`)
                              .join(", ")}`}
                          >
                            <Lock className="w-2.5 h-2.5" /> Stock not returned:{" "}
                            {claim.stockOutstanding.map((o) => `${o.description} (${o.qty})`).join(", ")}
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-3">
                        <span className="px-2 py-0.5 rounded bg-zinc-100 text-zinc-800 font-semibold text-[11px] border border-zinc-200">
                          {claim.category}
                        </span>
                      </td>
                      <td className="py-2 px-3 max-w-[300px]">
                        <p className="font-medium text-zinc-900 leading-snug line-clamp-2">{claim.note}</p>
                        {queueErrors[claim.id] && (
                          <p className="text-[10px] font-semibold text-rose-700 mt-0.5 flex items-center gap-1">
                            <AlertTriangle className="w-3 h-3 shrink-0" /> {queueErrors[claim.id]}
                          </p>
                        )}
                      </td>
                      <td className="py-2 px-3 text-center">
                        {claim.hasReceipt ? (
                          <button
                            type="button"
                            onMouseEnter={() => ensureThumb(claim.id)}
                            onFocus={() => ensureThumb(claim.id)}
                            onClick={() => openQueueReceipt(claim)}
                            className="inline-flex items-center justify-center w-10 h-10 rounded-lg border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 overflow-hidden transition"
                            title={`View receipt photo${claim.receiptCount > 1 ? `s (${claim.receiptCount})` : ""}`}
                          >
                            {thumbUrls[claim.id] ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img src={thumbUrls[claim.id]} alt="Receipt" className="w-full h-full object-cover" />
                            ) : (
                              <ImageIcon className="w-4 h-4 text-emerald-700" />
                            )}
                          </button>
                        ) : (
                          <span className="text-[#A1A1AA] text-[10px] italic">None</span>
                        )}
                      </td>
                      <td className="py-2 px-3 text-right font-mono font-bold text-zinc-900 text-sm whitespace-nowrap">
                        {claim.status === "partially_paid" ? (
                          <>
                            {formatCurrency(claim.remainingAmount)}
                            <span className="block text-[10px] font-semibold text-[#71717A]">
                              of {formatCurrency(claim.amount)} · paid {formatCurrency(claim.paidAmount)}
                            </span>
                          </>
                        ) : (
                          formatCurrency(claim.amount)
                        )}
                      </td>
                    </tr>
                  );
                    })}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ══════════ 1 · FIND TECHNICIAN (client layout 2026-12-12) ══════════ */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-4 sm:p-5 shadow-xs space-y-3">
        <div>
          <h3 className="text-sm font-bold text-[#18181B]">
            <span className="text-[#0D7A5F]">B · 1</span> Find technician (pay one technician)
          </h3>
          <p className="text-[11px] text-[#71717A] mt-0.5">
            Search by name or phone. The technician&apos;s jobs and claims open below — tick claims
            and pay from the Payment panel.
          </p>
        </div>
        <div className="relative max-w-md">
          <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search technician, job, claim..."
            className="w-full pl-9 pr-3 py-2 rounded-lg border border-[#D4D4D8] bg-[#FAFAFA] text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none"
          />
        </div>
        {(data?.technicians || []).some((t) => t.hasPending) && (
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] font-semibold text-[#71717A]">
              Pending ({(data?.technicians || []).filter((t) => t.hasPending).length} technicians
              {searchQuery.trim() ? " — filtered by your search" : " — search above, or pick:"}):
            </span>
            {(data?.technicians || [])
              .filter((t) => t.hasPending)
              .filter((t) => !searchQuery.trim() || t.name.toLowerCase().includes(searchQuery.trim().toLowerCase()))
              .slice(0, showAllTechChips || searchQuery.trim() ? undefined : 12)
              .map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    setSearchQuery("");
                    setStatusFilter("all");
                    setExpandedTechIds((prev) => ({ ...prev, [t.id]: true }));
                    if (panelSelection.techId !== t.id) {
                      setPanelSelection({ techId: t.id, claimIds: [] });
                    }
                    setTimeout(() => {
                      document
                        .getElementById(`tech-card-${t.id}`)
                        ?.scrollIntoView({ behavior: "smooth", block: "start" });
                    }, 50);
                  }}
                  className="px-2.5 py-1 rounded-full bg-amber-50 hover:bg-amber-100 border border-amber-300 text-[11px] font-bold text-amber-900 transition"
                >
                  {t.name} · {formatCurrency(t.totalPending)}
                </button>
              ))}
            {!searchQuery.trim() &&
              (data?.technicians || []).filter((t) => t.hasPending).length > 12 && (
                <button
                  type="button"
                  onClick={() => setShowAllTechChips((v) => !v)}
                  className="px-2.5 py-1 rounded-full bg-white hover:bg-zinc-100 border border-zinc-300 text-[11px] font-bold text-zinc-700 transition"
                >
                  {showAllTechChips
                    ? "Show fewer"
                    : `Show all ${(data?.technicians || []).filter((t) => t.hasPending).length} technicians`}
                </button>
              )}
          </div>
        )}
      </div>

      {/* Date & Filter Toolbar */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-4 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-3">
        {/* Date Selector Shortcuts */}
        <div className="flex items-center gap-2 flex-wrap text-xs">
          <span className="text-[#71717A] font-semibold flex items-center gap-1.5 mr-1">
            <Calendar className="w-4 h-4 text-[#0D7A5F]" />
            Date Scope:
          </span>

          <button
            type="button"
            onClick={() => {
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
              !isAllDates &&
                dateParam !==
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
            Specific Date
          </button>

          {/* Custom Date Input */}
          <input
            type="date" lang="en-GB"
            value={dateParam}
            onChange={(e) => {
              if (e.target.value) {
                setIsAllDates(false);
                setDateParam(e.target.value);
              }
            }}
            className="px-2.5 py-1 rounded-lg border border-[#D4D4D8] bg-[#FAFAFA] font-mono text-xs focus:bg-white focus:ring-1 focus:ring-[#0D7A5F] focus:outline-none"
          />

          <button
            type="button"
            onClick={() => setIsAllDates(true)}
            className={cn(
              "px-3 py-1.5 rounded-lg font-bold transition text-xs",
              isAllDates
                ? "bg-[#0D7A5F] text-white shadow-2xs"
                : "bg-[#F4F4F5] text-[#52525B] hover:bg-[#E4E4E7]"
            )}
          >
            All Dates History
          </button>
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
              onClick={() => setStatusFilter("pending")}
              className={cn(
                "px-2.5 py-1 rounded-md transition text-[11px]",
                statusFilter === "pending"
                  ? "bg-white text-amber-900 shadow-2xs font-bold"
                  : "text-zinc-600 hover:text-zinc-900"
              )}
            >
              Pending Payout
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
              onClick={() => setStatusFilter("cleared")}
              className={cn(
                "px-2.5 py-1 rounded-md transition text-[11px]",
                statusFilter === "cleared"
                  ? "bg-white text-emerald-900 shadow-2xs font-bold"
                  : "text-zinc-600 hover:text-zinc-900"
              )}
            >
              Cleared
            </button>
          </div>
        </div>
      </div>

      {/* Main Technicians & Daily Jobs Breakdown + 2 · Payment panel
          (client layout 2026-12-12: technician detail left, sticky
          payment panel right; existing light theme throughout) */}
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_360px] gap-4 items-start">
      <div className="space-y-4 min-w-0" id="tech-breakdown">
        {loading ? (
          <div className="p-16 text-center text-xs text-[#71717A] bg-white rounded-xl border border-[#E4E4E7] flex items-center justify-center gap-2">
            <div className="w-4 h-4 border-2 border-[#0D7A5F] border-t-transparent rounded-full animate-spin" />
            Loading technician daily expenses & work orders...
          </div>
        ) : filteredTechnicians.length === 0 ? (
          <div className="p-16 text-center bg-white rounded-xl border border-[#E4E4E7] space-y-2">
            <Receipt className="w-10 h-10 text-[#A1A1AA] mx-auto stroke-1" />
            <h3 className="text-sm font-bold text-[#18181B]">No Field Expenses Found</h3>
            <p className="text-xs text-[#71717A] max-w-md mx-auto">
              No technicians have submitted on-site field expenses matching the selected date scope (
              <strong>{isAllDates ? "All Dates" : dateParam}</strong>) and filter.
            </p>
          </div>
        ) : (
          filteredTechnicians.map((tech) => {
            // Item 4 (2026-12-08 batch): searching for a technician opens
            // the matching technicians' details automatically — "select a
            // technician and their details show below".
            const isExpanded =
              Boolean(expandedTechIds[tech.id]) || Boolean(searchQuery.trim());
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
                <div className="p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-[#FAFAFA] border-b border-[#E4E4E7]/80">
                  {/* Left: Technician Info & Status Badges */}
                  <div className="flex items-center gap-3.5">
                    <div className="w-11 h-11 rounded-full bg-emerald-100 text-[#0D7A5F] border border-emerald-200 flex items-center justify-center font-bold text-sm shrink-0">
                      {initials}
                    </div>
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-sm font-bold text-[#18181B]">{tech.name}</h3>
                        <span className="text-[10px] font-semibold text-zinc-600 bg-zinc-100 border border-zinc-200 px-1.5 py-0.2 rounded font-mono">
                          {tech.role || "Lead Technician"}
                        </span>
                        {tech.hasPending && (
                          <span className="text-[10px] font-bold text-amber-900 bg-amber-100 border border-amber-300 px-2 py-0.5 rounded-full inline-flex items-center gap-1 animate-pulse">
                            ⏳ Pending Payout: {formatCurrency(tech.totalPending)}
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
                          {tech.jobs.length} Active / Handled Jobs Today
                        </span>
                        <span>•</span>
                        <span>
                          {tech.claims.filter((c) => !isCommissionClaim(c)).length} Itemized Expenses Logged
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
                    <div className="px-3.5 py-2 bg-white rounded-lg border border-[#E4E4E7] text-right space-y-0.5">
                      <div className="text-[10px] text-[#71717A] uppercase font-bold flex items-center justify-end gap-2">
                        <span>Total Claimed:</span>
                        <strong className="font-mono text-zinc-900">{formatCurrency(tech.totalClaimed)}</strong>
                      </div>
                      <div className="text-xs font-mono font-black flex items-center justify-end gap-2">
                        <span className="text-amber-800 font-bold">Due Payout:</span>
                        <span className="text-amber-900 text-sm">{formatCurrency(tech.totalPending)}</span>
                      </div>
                      {(tech.totalPendingJobIncomplete || 0) > 0 && (
                        <div className="text-[10px] text-zinc-600 font-semibold text-right">
                          + {formatCurrency(tech.totalPendingJobIncomplete || 0)} waiting on job
                          completion
                        </div>
                      )}
                    </div>

                    {/* Actions */}
                    <div className="flex items-center gap-2">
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
                          className="px-3 py-2 bg-white hover:bg-amber-50 text-amber-900 border border-amber-300 rounded-lg text-xs font-bold transition flex items-center gap-1.5"
                          title="File an expense for this technician (for when the technician didn't add it themselves)"
                        >
                          <Receipt className="w-3.5 h-3.5" />
                          <span>Add Expense</span>
                        </button>
                      )}
                      {tech.hasPending && (
                        <button
                          type="button"
                          onClick={() => openClearTechnician(tech)}
                          className="px-3.5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1.5"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Clear Expenses ({formatCurrency(tech.totalPending)})</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => toggleExpand(tech.id)}
                        className="px-3 py-2 bg-white hover:bg-[#F4F4F5] text-zinc-800 border border-[#D4D4D8] rounded-lg text-xs font-bold transition flex items-center gap-1"
                        title="Toggle daily jobs & itemized expenses breakdown"
                      >
                        <span>{isExpanded ? "Hide Details" : "Inspect Day Jobs & Claims"}</span>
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
                  <div className="p-5 space-y-5 animate-in fade-in duration-150 bg-white">
                    {/* SECTION 1: Technician's Jobs of That Day */}
                    <div>
                      <div className="flex items-center justify-between pb-2 mb-3 border-b border-[#F4F4F5]">
                        <h4 className="text-xs font-bold uppercase tracking-wider text-[#18181B] flex items-center gap-1.5">
                          <Briefcase className="w-3.5 h-3.5 text-[#0D7A5F]" />
                          Work Orders Assigned / Handled by {tech.name} on {isAllDates ? "All Dates" : dateParam} ({tech.jobs.length})
                        </h4>
                        <span className="text-[11px] text-[#71717A]">
                          Field mobile expenses are automatically split and mapped to these active work orders.
                        </span>
                      </div>

                      {tech.jobs.length === 0 ? (
                        <div className="p-4 text-center bg-[#FAFAFA] rounded-lg border border-[#E4E4E7] text-xs text-[#71717A] italic">
                          No work orders assigned or handled by {tech.name} on this date.
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                          {tech.jobs.map((job) => (
                            <div
                              key={job.id}
                              className="p-3 bg-[#FAFAFA] hover:bg-white rounded-lg border border-[#E4E4E7] hover:border-emerald-300 transition text-xs space-y-2 group shadow-2xs"
                            >
                              <div className="flex items-center justify-between">
                                <Link
                                  href={`/jobs/${job.id}`}
                                  target="_blank"
                                  className="font-mono font-bold text-[#0D7A5F] hover:underline inline-flex items-center gap-1"
                                >
                                  {job.jobNumber}
                                  <ExternalLink className="w-3 h-3 text-emerald-600 opacity-0 group-hover:opacity-100 transition-opacity" />
                                </Link>
                                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-white border border-[#E4E4E7] text-zinc-800">
                                  {job.status}
                                </span>
                              </div>

                              <div>
                                <p className="font-semibold text-zinc-900 truncate">{job.customer.name}</p>
                                <p className="text-[11px] text-[#71717A] truncate">{job.customer.addressText || "Site address"}</p>
                                {job.createdAt && (
                                  <p className="text-[11px] text-[#71717A]">
                                    {new Date(job.createdAt).toLocaleDateString("en-GB", {
                                      timeZone: "Asia/Karachi",
                                      day: "2-digit",
                                      month: "short",
                                      year: "numeric",
                                    })}
                                  </p>
                                )}
                              </div>

                              <div className="pt-2 border-t border-[#E4E4E7]/70 flex items-center justify-between text-[11px]">
                                <span className="text-[#71717A]">{formatJobType(job.jobType)}</span>
                                <span className="font-mono font-bold text-zinc-800">
                                  {job.claims.length} Claim{job.claims.length === 1 ? "" : "s"} (
                                  {formatCurrency(job.claims.reduce((s, c) => s + c.amount, 0))})
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* SECTION 2: Claims grouped under job headers, with
                        Pending & partial / Cleared / All tabs (client
                        layout 2026-12-12). Tick clearable claims and pay
                        from the Payment panel. */}
                    <div>
                      <div className="flex items-center justify-between pb-2 mb-3 border-b border-[#F4F4F5] flex-wrap gap-2">
                        <h4 className="text-xs font-bold uppercase tracking-wider text-[#18181B] flex items-center gap-1.5">
                          <Receipt className="w-3.5 h-3.5 text-amber-700" />
                          Claims by Job ({tech.claims.length})
                        </h4>
                        <div className="flex items-center gap-3 flex-wrap">
                          <div className="inline-flex rounded-lg bg-[#E4E4E7]/70 p-0.5 text-xs font-semibold">
                            {(
                              [
                                ["pending", `Pending & partial (${tech.claims.filter((c) => c.status === "pending" || c.status === "partially_paid").length})`],
                                ["cleared", `Cleared (${tech.claims.filter((c) => c.status === "paid").length})`],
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
                                <th className="py-2.5 px-3 w-10"></th>
                                <th className="py-2.5 px-4">Work Order</th>
                                <th className="py-2.5 px-4">Category</th>
                                <th className="py-2.5 px-4">Claim Description & Notes</th>
                                <th className="py-2.5 px-4 text-center">Receipt</th>
                                <th className="py-2.5 px-4 text-right">Claim Amount</th>
                                <th className="py-2.5 px-4 text-center">Status</th>
                                <th className="py-2.5 px-4 text-right">Clearance Action</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-[#E4E4E7]">
                              {techClaimGroups(tech).map((g) => (
                                <Fragment key={g.key}>
                                  <tr className="bg-[#F4F4F5]">
                                    <td colSpan={8} className="py-1.5 px-4 text-[11px] font-bold uppercase tracking-wider text-[#52525B] border-y border-[#E4E4E7]">
                                      {g.title} ({g.rows.length}) · Subtotal {formatCurrency(g.subtotal)}
                                    </td>
                                  </tr>
                                  {g.jobGroups.map((jg) => (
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
                                        <td colSpan={7} className="py-2 px-4">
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
                                              {canFileExpense && jg.jobId && (
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    setAddExpenseTarget({
                                                      technicianId: tech.id,
                                                      technicianName: tech.name,
                                                      jobs: tech.jobs,
                                                    });
                                                    setAddExpenseJobId(jg.jobId || "");
                                                    setQuickExpenseOpen(true);
                                                  }}
                                                  className="px-2 py-0.5 rounded border border-dashed border-amber-400 bg-amber-50 hover:bg-amber-100 text-amber-900 text-[10px] font-bold transition"
                                                  title="Add an expense claim on this job for this technician"
                                                >
                                                  + Add expense
                                                </button>
                                              )}
                                            </span>
                                          </span>
                                        </td>
                                      </tr>
                                      {jg.rows.map((claim) => (
                                <tr
                                  key={claim.id}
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
                                  <td className="py-2.5 px-3">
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
                                          : claim.clearanceBlock?.reason ||
                                            "This claim cannot be cleared yet"
                                      }
                                    />
                                  </td>

                                  {/* Work Order */}
                                  <td className="py-2.5 px-4 font-mono font-bold text-[#0D7A5F]">
                                    <Link href={`/jobs/${claim.jobId}`} target="_blank" className="hover:underline">
                                      {claim.jobNumber}
                                    </Link>
                                    <span className="block text-[10px] text-zinc-500 font-normal truncate max-w-[140px]">
                                      {claim.customerName}
                                    </span>
                                  </td>

                                  {/* Category */}
                                  <td className="py-2.5 px-4">
                                    <span className="px-2 py-0.5 rounded bg-zinc-100 text-zinc-800 font-semibold text-[11px] border border-zinc-200">
                                      {claim.category}
                                    </span>
                                  </td>

                                  {/* Description & Partial Note */}
                                  <td className="py-2.5 px-4 max-w-[340px]">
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

                                  {/* Receipt Image / Proof */}
                                  <td className="py-2.5 px-4 text-center">
                                    {(() => {
                                      const photos = claim.receiptUrls && claim.receiptUrls.length > 0
                                        ? claim.receiptUrls
                                        : (claim.receiptUrl ? [claim.receiptUrl] : []);
                                      if (photos.length === 0) {
                                        return <span className="text-[#A1A1AA] text-[10px] italic">None</span>;
                                      }
                                      return (
                                        <button
                                          type="button"
                                          onClick={() => openLightbox(photos)}
                                          className="p-1 px-2 rounded bg-emerald-50 hover:bg-emerald-100 text-emerald-800 transition inline-flex items-center gap-1.5 border border-emerald-200 text-[10px] font-bold shadow-2xs"
                                          title={`View and download ${photos.length} receipt photo${photos.length > 1 ? "s" : ""}`}
                                        >
                                          <ImageIcon className="w-3.5 h-3.5 text-emerald-700" />
                                          <span>{photos.length === 1 ? "Receipt (1)" : `Receipts (${photos.length})`}</span>
                                        </button>
                                      );
                                    })()}
                                  </td>

                                  {/* Amount */}
                                  <td className="py-2.5 px-4 text-right font-mono font-bold text-zinc-900 text-sm">
                                    {formatCurrency(claim.amount)}
                                    {claim.status === "partially_paid" && (
                                      <span className="block text-[10px] font-semibold text-blue-700">
                                        Paid {formatCurrency(claim.paidAmount || 0)} · Remaining {formatCurrency(claim.remainingAmount ?? Math.max(0, claim.amount - (claim.paidAmount || 0)))}
                                      </span>
                                    )}
                                  </td>

                                  {/* Status */}
                                  <td className="py-2.5 px-4 text-center">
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
                                  <td className="py-2.5 px-4 text-right">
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
                                        {(claim.jobStatus === "Cancelled" || claim.jobStatus === "Canceled") ? (
                                          <button
                                            type="button"
                                            onClick={() => handleVoidClaim(claim)}
                                            className="px-2.5 py-1 text-[11px] font-bold rounded-lg bg-white hover:bg-rose-50 text-rose-700 border border-rose-300 transition shadow-2xs inline-flex items-center gap-1"
                                          >
                                            <X className="w-3 h-3" />
                                            Void claim
                                          </button>
                                        ) : claim.clearanceEligible === false ? (
                                          <span
                                            className="px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-semibold cursor-not-allowed inline-flex items-center gap-1"
                                            title={claim.clearanceBlock?.reason || "Only completed/closed jobs come for clearance"}
                                          >
                                            <Clock className="w-3 h-3 text-amber-600" />
                                            {jobStageLabel(claim.jobStatus)} — clears on completion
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
                                          <button
                                            type="button"
                                            onClick={() => openClearClaim(claim, tech.name)}
                                            className="px-2.5 py-1 text-[11px] font-bold rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white transition shadow-2xs inline-flex items-center gap-1"
                                          >
                                            <CheckCircle2 className="w-3 h-3" />
                                            Clear Claim
                                          </button>
                                        )}
                                      </div>
                                    ) : (
                                      <span className="text-emerald-700 font-mono text-[11px] font-semibold">
                                        ✓ Reconciled
                                      </span>
                                    )}
                                  </td>
                                </tr>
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

      {/* ══════════ 2 · PAYMENT PANEL ══════════ */}
      <aside className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 sm:p-5 space-y-3 xl:sticky xl:top-4">
        <h3 className="text-sm font-bold text-[#18181B]">
          <span className="text-[#0D7A5F]">2</span> Payment
        </h3>
        {panelClaims.length === 0 ? (
          <p className="text-xs text-[#71717A]">
            Tick claims on the left. The total builds here.
          </p>
        ) : (
          <>
            <div className="flex items-center justify-between text-xs">
              <span className="text-[#52525B]">Selected claims</span>
              <span className="font-bold text-zinc-900">
                {panelClaims.length} · {formatCurrency(panelTotal)}
              </span>
            </div>
            <div className="text-xs">
              <span className="text-[#52525B] block">Pay to</span>
              <span className="font-bold text-zinc-900">
                {panelTech?.name}
                {panelTech?.phone ? <span className="font-mono font-semibold text-[#71717A]"> · {panelTech.phone}</span> : null}
              </span>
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
                  {panelPayNow <= 0 && (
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
                disabled={panelProcessing || panelPayNow <= 0}
                onClick={() => setPayConfirmOpen(true)}
                className="w-full px-4 py-2.5 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-[#D4D4D8] text-white rounded-lg text-xs font-bold transition shadow-xs flex items-center justify-center gap-1.5"
              >
                <Banknote className="w-4 h-4" />
                Pay {formatCurrency(panelPayNow)}
              </button>
            ) : (
              <p className="text-[11px] text-[#71717A] italic">
                Your role can view claims but cannot disburse payments.
              </p>
            )}
          </>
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
      {true && (
        <div className="bg-white rounded-xl border border-purple-200 shadow-xs overflow-hidden">
          <div className="px-4 sm:px-5 py-3.5 border-b border-purple-100 bg-purple-50/60 flex items-center justify-between gap-3 flex-wrap">
            <div>
              <h3 className="text-sm font-bold text-purple-950 flex items-center gap-2">
                <Lock className="w-4 h-4 text-purple-700" />
                3 · Payment Vouchers — Awaiting Auditor Confirmation ({auditorVouchers.length})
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
              No payments awaiting auditor confirmation. Every payout you post appears here for the
              auditor to confirm — or send back to reverse it into clearance again.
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


      {/* ACCOUNTANT EXPENSE CLEARANCE MODAL (FULL & PARTIAL DISBURSEMENT) */}
      {clearanceModalOpen && clearanceTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white rounded-xl max-w-lg w-full p-6 space-y-4 shadow-xl border border-[#E4E4E7] text-xs max-h-[90vh] overflow-y-auto">
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <div>
                <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                  <Banknote className="w-4 h-4 text-[#0D7A5F]" />
                  Disburse & Clear Technician Field Expenses
                </h3>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  Reconcile expense payouts and post balanced double-entry General Ledger journals.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setClearanceModalOpen(false)}
                className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md hover:bg-[#F4F4F5]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Target Breakdown Banner */}
            <div className="p-3.5 bg-emerald-50/60 border border-emerald-200/80 rounded-xl space-y-2">
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-[10px] text-emerald-800 uppercase font-bold block">
                    Recipient Technician:
                  </span>
                  <p className="font-bold text-emerald-950 text-sm mt-0.5">
                    {clearanceTarget.technicianName}
                  </p>
                </div>
                <div className="text-right">
                  <span className="text-[10px] text-emerald-800 uppercase font-bold block">
                    Total Due Balance:
                  </span>
                  <span className="font-mono text-xl font-black text-emerald-950">
                    {formatCurrency(clearanceTarget.maxAmount)}
                  </span>
                </div>
              </div>

              {clearanceTarget.noteLabel && (
                <p className="text-[11px] text-emerald-900 pt-1 border-t border-emerald-200/50">
                  <strong>Scope:</strong> {clearanceTarget.noteLabel}
                </p>
              )}
            </div>

            <form onSubmit={handleExecuteClearance} className="space-y-4">
              {/* Payment Source Account */}
              <div>
                <label className="font-bold text-[#18181B] block mb-1">
                  Disbursing Source (Payment Account) *
                </label>
                <select
                  value={disbursingAccountCode}
                  onChange={(e) => setDisbursingAccountCode(e.target.value)}
                  className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] font-semibold text-xs focus:bg-white focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none"
                >
                  {cashBankAccounts.length === 0 && (
                    <>
                      <option value="11101">11101 — Cash on Hand / Main Drawer (Cash Box / Office Safe)</option>
                      <option value="11102">11102 — Petty Cash – Expenses</option>
                      <option value="11103">11103 — Operating Bank Account</option>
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
                {(() => {
                  const selected = cashBankAccounts.find((a) => a.code === disbursingAccountCode);
                  return selected && typeof selected.balance === "number" ? (
                    <p className="text-[11px] text-[#52525B] mt-1">
                      Current balance: <strong className="font-mono">{formatCurrency(selected.balance)}</strong>
                    </p>
                  ) : null;
                })()}
                <p className="text-[10px] text-[#71717A] mt-1 font-mono">
                  GL Impact: Dr the expense account of each claim's category (fuel, meals, other job costs ...) | Cr {disbursingAccountCode}
                </p>
              </div>

              {/* Clearance Mode: Full vs Partial */}
              <div>
                <label className="font-bold text-[#18181B] block mb-1.5">
                  Clearance Settlement Type *
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setClearanceMode("full");
                      setPartialAmount(String(clearanceTarget.maxAmount));
                    }}
                    className={cn(
                      "p-2.5 rounded-xl border text-left transition font-semibold",
                      clearanceMode === "full"
                        ? "border-[#0D7A5F] bg-[#0D7A5F]/10 text-[#0D7A5F] ring-1 ring-[#0D7A5F]"
                        : "border-[#E4E4E7] bg-white text-[#71717A] hover:border-[#D4D4D8]"
                    )}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold">Clear Whole Amount</span>
                      <span className="text-[10px] font-mono">100%</span>
                    </div>
                    <p className="text-[10px] text-[#71717A] mt-0.5">
                      Pay full {formatCurrency(clearanceTarget.maxAmount)} now.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setClearanceMode("partial");
                      const half = Math.round(clearanceTarget.maxAmount / 2);
                      setPartialAmount(String(half));
                    }}
                    className={cn(
                      "p-2.5 rounded-xl border text-left transition font-semibold",
                      clearanceMode === "partial"
                        ? "border-amber-600 bg-amber-50 text-amber-900 ring-1 ring-amber-600"
                        : "border-[#E4E4E7] bg-white text-[#71717A] hover:border-[#D4D4D8]"
                    )}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold">Partial Clearance</span>
                      <span className="text-[10px] font-bold text-amber-700">Instalment</span>
                    </div>
                    <p className="text-[10px] text-[#71717A] mt-0.5">
                      Pay available cash; remainder stays pending.
                    </p>
                  </button>
                </div>
              </div>

              {/* Partial Amount Input & Real-time Math */}
              {clearanceMode === "partial" && (
                <div className="p-3 bg-amber-50/70 border border-amber-200 rounded-xl space-y-2.5 animate-in fade-in duration-150">
                  <div>
                    <label className="text-[11px] font-bold text-amber-950 block mb-1">
                      Amount to Disburse Now (PKR) *
                    </label>
                    <input
                      type="number"
                      min="1"
                      max={clearanceTarget.maxAmount}
                      value={partialAmount}
                      onChange={(e) => setPartialAmount(e.target.value)}
                      placeholder="e.g. 2000"
                      className="w-full bg-white p-2 rounded-lg border border-amber-300 font-mono font-bold text-xs focus:ring-2 focus:ring-amber-500 focus:outline-none"
                      required
                    />
                  </div>

                  {/* Percentage shortcuts */}
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[10px] text-amber-800 font-semibold">Quick Set:</span>
                    {[0.25, 0.5, 0.75].map((pct) => (
                      <button
                        key={pct}
                        type="button"
                        onClick={() =>
                          setPartialAmount(String(Math.round(clearanceTarget.maxAmount * pct)))
                        }
                        className="px-2 py-0.5 rounded bg-white hover:bg-amber-100 text-[10px] font-bold text-amber-900 border border-amber-300 transition"
                      >
                        {pct * 100}% ({formatCurrency(Math.round(clearanceTarget.maxAmount * pct))})
                      </button>
                    ))}
                  </div>

                  {/* Real-time Math Summary */}
                  {Number(partialAmount) > 0 && (
                    <div className="pt-2 border-t border-amber-200/80 flex items-center justify-between text-[11px]">
                      <div>
                        <span className="text-amber-800 block">Disbursing Now:</span>
                        <strong className="font-mono font-bold text-emerald-800">
                          {formatCurrency(Number(partialAmount))}
                        </strong>
                      </div>
                      <div className="text-right">
                        <span className="text-amber-800 block">Remaining Afterwards:</span>
                        <strong className="font-mono font-bold text-rose-800">
                          {formatCurrency(Math.max(0, clearanceTarget.maxAmount - Number(partialAmount)))}
                        </strong>
                      </div>
                    </div>
                  )}

                  <p className="text-[10px] text-amber-800 italic leading-snug">
                    ℹ️ The remaining unpaid balance of {formatCurrency(Math.max(0, clearanceTarget.maxAmount - (Number(partialAmount) || 0)))} will automatically stay as a pending expense on the job record so you can clear it whenever more cash is available.
                  </p>
                </div>
              )}

              {/* Reference / Notes */}
              <div>
                <label className="font-semibold text-[#18181B] block mb-1">
                  Disbursement Reference / Voucher Notes (Optional)
                </label>
                <input
                  type="text"
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  placeholder="e.g. Cash Voucher #402, Raast Transfer ID, or Cheque Number"
                  className="w-full bg-[#F4F4F5] p-2 rounded-lg border border-[#D4D4D8] text-xs focus:bg-white focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none"
                />
              </div>

              {/* Modal Footer Actions */}
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
                <button
                  type="button"
                  onClick={() => setClearanceModalOpen(false)}
                  className="px-3.5 py-1.5 text-xs text-[#71717A] hover:text-[#18181B] font-medium rounded-lg hover:bg-[#F4F4F5]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    isProcessing ||
                    (clearanceMode === "partial" &&
                      (!Number(partialAmount) ||
                        Number(partialAmount) <= 0 ||
                        Number(partialAmount) > clearanceTarget.maxAmount))
                  }
                  className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-[#D4D4D8] text-white rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1.5"
                >
                  {isProcessing
                    ? "Posting GL..."
                    : clearanceMode === "partial"
                    ? `Disburse Partial ${formatCurrency(Number(partialAmount) || 0)}`
                    : `Disburse Full ${formatCurrency(clearanceTarget.maxAmount)}`}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ADD EXPENSE ON BEHALF (item 10): pick the technician's job, then
          the shared QuickExpenseDrawer files the claim on that job. */}
      {addExpenseTarget && (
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
            fetchQueue();
          }}
        />
      )}

      {/* BULK CLEARANCE CONFIRM MODAL (review + optional partial disbursement) */}
      {bulkConfirmOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white rounded-xl max-w-lg w-full p-6 space-y-4 shadow-xl border border-[#E4E4E7] text-xs max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <div>
                <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                  <Banknote className="w-4 h-4 text-[#0D7A5F]" />
                  Clear {selectedQueueClaims.length} Selected Claim{selectedQueueClaims.length === 1 ? "" : "s"}
                </h3>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  One request pays every selected claim — each posts its own balanced GL journal, exactly like clearing them one by one.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setBulkConfirmOpen(false)}
                className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md hover:bg-[#F4F4F5]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3.5 bg-emerald-50/60 border border-emerald-200/80 rounded-xl space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[10px] text-emerald-800 uppercase font-bold">Selected total</span>
                <span className="font-mono text-lg font-black text-emerald-950">
                  {formatCurrency(selectedQueueTotal)}
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px] text-emerald-900">
                <span>Disbursing from</span>
                <strong>
                  {disbursingAccountCode} —{" "}
                  {cashBankAccounts.find((a) => a.code === disbursingAccountCode)?.name || "Selected account"}
                  {(() => {
                    const bal = cashBankAccounts.find((a) => a.code === disbursingAccountCode)?.balance;
                    return typeof bal === "number" ? ` · Bal ${formatCurrency(bal)}` : "";
                  })()}
                </strong>
              </div>
              {queueNotes.trim() && (
                <div className="flex items-center justify-between text-[11px] text-emerald-900">
                  <span>Voucher ref / notes</span>
                  <strong>{queueNotes.trim()}</strong>
                </div>
              )}
              <p className="text-[10px] text-emerald-800 pt-1 border-t border-emerald-200/50">
                Technicians: {[...new Set(selectedQueueClaims.map((c) => c.technicianName))].join(", ") || "—"}
              </p>
            </div>

            <div>
              <label className="font-bold text-[#18181B] block mb-1">
                Amount to Disburse Now (PKR) — blank pays the full selected total
              </label>
              <input
                type="number"
                min="1"
                max={selectedQueueTotal}
                value={bulkPartialAmount}
                onChange={(e) => setBulkPartialAmount(e.target.value)}
                placeholder={String(selectedQueueTotal)}
                className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] font-mono font-bold text-xs focus:bg-white focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none"
              />
              {Number(bulkPartialAmount) > 0 && Number(bulkPartialAmount) < selectedQueueTotal && (
                <p className="text-[10px] text-amber-800 mt-1.5 leading-snug">
                  Partial: funds are allocated oldest-first. Fully covered claims are paid; the claim at the
                  boundary splits (paid part now, remainder stays pending); later claims stay untouched.
                </p>
              )}
              {Number(bulkPartialAmount) > selectedQueueTotal && (
                <p className="text-[10px] text-rose-700 font-semibold mt-1.5">
                  Amount exceeds the selected total — it will be capped at {formatCurrency(selectedQueueTotal)}.
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
              <button
                type="button"
                onClick={() => setBulkConfirmOpen(false)}
                className="px-3.5 py-1.5 text-xs text-[#71717A] hover:text-[#18181B] font-medium rounded-lg hover:bg-[#F4F4F5]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  bulkProcessing ||
                  selectedQueueIds.length === 0 ||
                  (bulkPartialAmount !== "" &&
                    (!Number(bulkPartialAmount) || Number(bulkPartialAmount) <= 0))
                }
                onClick={() =>
                  executeBulkClearance(
                    bulkPartialAmount !== "" ? Number(bulkPartialAmount) : undefined
                  )
                }
                className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-[#D4D4D8] text-white rounded-lg text-xs font-bold transition shadow-xs flex items-center gap-1.5"
              >
                {bulkProcessing
                  ? "Posting GL..."
                  : `Disburse ${formatCurrency(
                      bulkPartialAmount !== ""
                        ? Math.min(Number(bulkPartialAmount) || 0, selectedQueueTotal)
                        : selectedQueueTotal
                    )}`}
              </button>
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
