"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import DataTable, { ColumnDef } from "@/components/ui/DataTable";
import StatusBadge from "@/components/ui/StatusBadge";
import ReassignTechDrawer from "@/components/drawers/ReassignTechDrawer";
import RecordStockReturnDrawer from "@/components/drawers/RecordStockReturnDrawer";
import JobsExportDialog from "@/components/jobs/JobsExportDialog";
import JobsKpiDashboard from "@/components/jobs/JobsKpiDashboard";
import StorekeeperKpiDashboard from "@/components/jobs/StorekeeperKpiDashboard";
import { formatCurrency, formatJobType, capitalizeWords, cn, isServiceItem } from "@/lib/utils";
import {
  Plus,
  AlertTriangle,
  Package,
  Receipt,
  Lock,
  ChevronRight,
  RotateCcw,
  Download,
} from "lucide-react";
import { useRole } from "@/contexts/RoleContext";
import { pktParts, pktStartOfDay } from "@/lib/pktTime";
import { realtimeSync } from "@/lib/realtimeSync";
import { notify } from "@/lib/notify";

// Accountant ledger scope (module 09): completed-family jobs only.
// In-progress / awaiting-feedback work never reaches the accountant list;
// CompletedPendingVerification is shown as "Completed" (no pending-
// verification / waiting-auditor wording), and disputed (auditor sent-back)
// jobs stay visible so billing corrections can be made.
const ACCOUNTANT_VISIBLE_STATUSES = [
  "CompletedPendingVerification",
  "Finalized",
  "Verified",
];
const STATUS_LABELS: Record<string, string> = {
  Created: "Created",
  Assigned: "Assigned",
  Accepted: "Accepted",
  InProgress: "In Progress",
  Paused: "Paused",
  AwaitingFeedback: "Awaiting Feedback",
  CompletedPendingVerification: "Pending Verification",
  Finalized: "Finalized",
  Verified: "Verified",
  Cancelled: "Cancelled",
  TechnicianReassigned: "Technician Reassigned",
};
const ALL_STATUS_OPTIONS = Object.entries(STATUS_LABELS).map(([value, label]) => ({
  value,
  label,
}));
const ACCOUNTANT_STATUS_OPTIONS = [
  { value: "CompletedPendingVerification", label: "Completed" },
  { value: "Finalized", label: "Finalized" },
  { value: "Verified", label: "Verified" },
];

// Accountant notebook queues (2026-12-27), all inside the completed-family
// scope above. Definitions mirror JobsKpiDashboard so tab counts, KPI card
// counts and the filtered table always agree:
//  - Uncollected Payments: customer/company balance still outstanding
//    (invoice balance when invoiced, FOC/care-of due less received,
//    settlement balanceDue, else net bill with nothing collected yet).
//  - Receivables from Tech: cash the technician collected that has not
//    been handed over to the accountant yet.
//  - Tech Payments Collected: technician collection handed over / posted.
function accountantDiscountRequested(j: any): boolean {
  return Boolean(
    j.discountRequests?.some((r: any) => r.status === "pending") ||
      j.items?.some((it: any) => it.description?.includes("[Discount Requested:"))
  );
}
function accountantUncollectedOutstanding(j: any): number {
  if (!ACCOUNTANT_VISIBLE_STATUSES.includes(j.status)) return 0;
  const itemsTotal = (j.items || []).reduce(
    (sum: number, it: any) =>
      sum + (it.quantityActual ?? it.quantityPlanned) * (Number(it.unitRate) || 0),
    0
  );
  const net = Math.max(0, itemsTotal - (Number(j.discountAmount) || 0));
  if (j.isFoc || j.careOfPartyId) {
    return Math.max(0, Math.round((net - (Number(j.focAmountReceived) || 0)) * 100) / 100);
  }
  if (j.invoiceOutstanding !== null && j.invoiceOutstanding !== undefined) {
    return Math.max(0, Number(j.invoiceOutstanding) || 0);
  }
  const settlements = (j.hisaabSettlements || []).filter(
    (st: any) => st.status !== "superseded"
  );
  if (settlements.length > 0) {
    return Math.max(
      0,
      Math.round(
        settlements.reduce((sum: number, st: any) => sum + (Number(st.balanceDue) || 0), 0) * 100
      ) / 100
    );
  }
  return Math.round(net * 100) / 100;
}
function accountantReceivableFromTech(j: any): boolean {
  return Boolean(
    j.hisaabSettlements?.some((st: any) => {
      if (st.status === "superseded") return false;
      const collected = Number(st.amountCollected) || 0;
      const received = Number(st.amountReceivedByAccountant) || 0;
      return collected > received;
    })
  );
}
function accountantTechPaymentsCollected(j: any): boolean {
  return Boolean(
    j.hisaabSettlements?.some(
      (st: any) =>
        st.status !== "superseded" &&
        ((Number(st.amountReceivedByAccountant) || 0) > 0 || st.status === "posted")
    )
  );
}

export default function JobsListPage() {
  const { activeRole, currentPersona, hasPermission } = useRole();
  const isStorekeeper =
    activeRole === "storekeeper" ||
    currentPersona?.role === "storekeeper" ||
    (activeRole || "").toLowerCase().includes("store");
  const isAccountant = activeRole === "accountant";
  const isAdmin = activeRole === "admin";
  const isDispatcher = activeRole === "dispatcher";
  const isCallCenter = activeRole === "call_center";
  const canViewFinancials = hasPermission("jobs.view_financials");
  const canReassignTech = hasPermission("jobs.reassign_tech");
  const canCreateJob = hasPermission("jobs.create_job");
  const canViewDirectory = hasPermission("jobs.view_directory");
  const canStockReturn = hasPermission("jobs.stock_return");
  const router = useRouter();
  const [jobs, setJobs] = useState<any[]>([]);
  const [technicians, setTechnicians] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState("all");
  const [kpiFilter, setKpiFilter] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");

  // Redirect legacy /jobs?view=reports links to dedicated /jobs/reports page
  useEffect(() => {
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      if (params.get("view") === "reports" || params.get("tab") === "reports") {
        router.replace("/jobs/reports");
      }
      // Notification discount queue links here (?tab=discount_requests).
      const tabParam = params.get("tab");
      if (
        tabParam &&
        ["all", "discount_requests", "uncollected_payments", "receivables_from_tech", "tech_payments_collected", "pending_expenses", "completed"].includes(tabParam)
      ) {
        setActiveTab(tabParam);
      }
    }
  }, [router]);

  // Completed first for the accountant: entering the accountant persona
  // lands on the Completed tab and drops filters that no longer exist for
  // that role (pipeline / partially-cleared / technician-cash). Leaving it
  // returns to All Jobs. Role transitions only — the user's own tab clicks
  // (incl. "All Completed") are never overridden.
  const prevRoleRef = React.useRef<string | null>(null);
  useEffect(() => {
    const prev = prevRoleRef.current;
    prevRoleRef.current = activeRole;
    if (prev === activeRole) return;
    if (isAccountant) {
      const tabParam =
        typeof window !== "undefined"
          ? new URLSearchParams(window.location.search).get("tab")
          : null;
      setActiveTab(
        tabParam &&
          ["all", "discount_requests", "uncollected_payments", "receivables_from_tech", "tech_payments_collected", "pending_expenses", "completed"].includes(tabParam)
          ? tabParam
          : "completed"
      );
      setKpiFilter((f) =>
        f && ["completed", "pending_discount", "pending_expenses", "receivables", "pending_cash_handover", "cash_collected"].includes(f)
          ? f
          : null
      );
      setSelectedStatusFilter((f) =>
        ACCOUNTANT_VISIBLE_STATUSES.includes(f) ? f : ""
      );
      setSelectedPaymentFilter((f) =>
        ["receivables", "expenses_pending", "expenses_cleared", "has_expenses"].includes(f)
          ? f
          : ""
      );
      setSelectedQualityFilter("");
    } else if (prev === "accountant") {
      setActiveTab("all");
    }
  }, [activeRole, isAccountant]);

  // Reassign Drawer state
  const [reassignJob, setReassignJob] = useState<any>(null);
  const [returnJob, setReturnJob] = useState<any>(null);
  const [exportOpen, setExportOpen] = useState(false);
  // Server list cap (newest 500): surfaced, never silent (module 11).
  const [listCap, setListCap] = useState<{ total: number; hasMore: boolean } | null>(null);
  // Server notebook counts over the full completed set (P5-11); null
  // until loaded, then KPI/tab counts use these instead of the window.
  const [notebookCounts, setNotebookCounts] = useState<any>(null);
  const fetchSeqRef = React.useRef(0);

  async function fetchJobs() {
    // Pass5 fix-C: roles without jobs.view_directory (hr) get the
    // restricted panel below — do not fire jobs/care-of fetches that
    // only 403 into the console (and poll every 8s).
    if (!canViewDirectory) {
      setLoading(false);
      return;
    }
    // Care-Of master list fetch starts together with the jobs/technicians
    // fetch (below) instead of after it, so first paint is not serialized;
    // it is still awaited separately in its best-effort block further down.
    const coPromise = fetch("/api/care-of-parties");
    try {
      setLoading(true);
      // Technicians fetch gate (pass2-07 P3-2): mirror the API gate so
      // roles without a roster need (e.g. accountant) never fire a 403
      // fetch on every Jobs open / row click.
      const canLoadTechnicians = ["jobs.create_job", "jobs.reassign_tech", "jobs.manage", "jobs.verify", "dispatch.view_map", "dispatch.assign_job", "dispatch.surveillance", "hrm.view_employees", "inventory.storekeeper_queue", "projects.assign_team", "projects.tasks"].some((k) => hasPermission(k));
      // Retry + sequence guard (pass5-01 D2): one failed/slow first
      // fetch left the accountant notebook at 0 jobs (API had 91) until
      // the 8s poll, and overlapping fetches could let a stale empty
      // response win. Only the latest fetch may write state; a failed
      // attempt retries twice before giving up (existing rows kept).
      const seq = ++fetchSeqRef.current;
      let jobsRes: Response | null = null;
      let jobsData: any = null;
      let lastErr: any = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          jobsRes = await fetch("/api/jobs");
          if (!jobsRes.ok) throw new Error(`Jobs request failed (${jobsRes.status})`);
          jobsData = await jobsRes.json();
          if (!Array.isArray(jobsData)) throw new Error("Jobs response was not a list");
          lastErr = null;
          break;
        } catch (e: any) {
          lastErr = e;
          if (attempt < 2) await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        }
      }
      if (lastErr) throw lastErr;
      if (seq !== fetchSeqRef.current) return;
      const techRes = canLoadTechnicians ? await fetch("/api/technicians").catch(() => null) : null;
      const techData = techRes ? await techRes.json().catch(() => null) : null;
      const totalHeader = Number(jobsRes?.headers.get("X-Total-Count"));
      setListCap({
        total: Number.isFinite(totalHeader) ? totalHeader : Array.isArray(jobsData) ? jobsData.length : 0,
        hasMore: jobsRes?.headers.get("X-Has-More") === "true",
      });

      if (Array.isArray(jobsData)) setJobs(jobsData);
      if (techData?.technicians) setTechnicians(techData.technicians);
      // Notebook counts (accountant): full-set KPI/tab numbers.
      if (activeRole === "accountant") {
        fetch("/api/jobs?view=notebook_counts")
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            if (d && seq === fetchSeqRef.current) setNotebookCounts(d);
          })
          .catch(() => null);
      }
    } catch (e: any) {
      // Handled load failure: no console spam on navigation aborts.
      if (e?.name !== "AbortError") console.warn("Failed loading jobs", e?.message || e);
    } finally {
      setLoading(false);
    }
    // Care-Of master list for the Client / Care-Of filter chip (best-effort:
    // the chip falls back to job-derived names if this fails).
    try {
      const coRes = await coPromise;
      const coData = await coRes.json();
      if (Array.isArray(coData?.careOfParties)) {
        setCareOfMasterNames(
          coData.careOfParties
            .map((p: any) => p.companyName || p.personName)
            .filter(Boolean)
        );
      }
    } catch (e) {
      // Best-effort only — job-derived options still populate the chip —
      // but log it: a silent swallow here is how a broken master fetch
      // would present as an empty filter with no trace anywhere.
      console.warn("Care-Of master list fetch failed; using job-derived filter options.", e);
    }
  }

  useEffect(() => {
    fetchJobs();

    // Subscribe to realtime bus so updates from mobile app and other users reflect without refreshing
    const unsub = realtimeSync.subscribe(() => {
      fetchJobs();
    });

    // Auto-poll in background every 8 seconds for true zero-refresh live data.
    // Perf round 2: polling pauses while the tab is hidden (the cadence while
    // visible is unchanged) and refreshes once when the tab becomes visible.
    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      fetchJobs();
    }, 8000);
    const onVisibilityChange = () => {
      if (!document.hidden) fetchJobs();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      unsub();
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
    // Refetch when the session role resolves (admin default ->
    // accountant): the mount fetch can race session bootstrap and the
    // notebook must not sit empty on that first response (D2).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canViewDirectory, activeRole]);

  // Filter states for individual chips
  const [selectedTechFilter, setSelectedTechFilter] = useState("");
  const [selectedStatusFilter, setSelectedStatusFilter] = useState("");
  const [selectedTypeFilter, setSelectedTypeFilter] = useState("");
  const [selectedDateFilter, setSelectedDateFilter] = useState("all");
  const [selectedCareOfFilter, setSelectedCareOfFilter] = useState("");
  const [selectedPaymentFilter, setSelectedPaymentFilter] = useState("");
  const [selectedMaterialFilter, setSelectedMaterialFilter] = useState("");
  const [selectedQualityFilter, setSelectedQualityFilter] = useState("");
  const [selectedDiscountFilter, setSelectedDiscountFilter] = useState("");
  const [selectedEquipmentFilter, setSelectedEquipmentFilter] = useState("");

  // Care-Of master list (GET /api/care-of-parties) — the filter chip is sourced
  // from the master directory, not only from parties that happen to have jobs.
  const [careOfMasterNames, setCareOfMasterNames] = useState<string[]>([]);

  // Configured equipment types (app-settings custom_equipment_types, the
  // sharedSettings source of truth; localStorage is its synced local cache).
  const [configuredEquipmentTypes, setConfiguredEquipmentTypes] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const raw = window.localStorage.getItem("custom_equipment_types");
      const parsed = raw ? JSON.parse(raw) : null;
      return Array.isArray(parsed) ? parsed.filter((x: any) => typeof x === "string" && x.trim()) : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    fetch("/api/app-settings")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const list = data?.settings?.custom_equipment_types;
        if (Array.isArray(list)) {
          setConfiguredEquipmentTypes(list.filter((x: any) => typeof x === "string" && x.trim()));
        }
      })
      .catch(() => null);
  }, []);

  // Options for advanced filters: master/configured lists first, job-derived
  // values merged in so existing jobs remain filterable.
  const careOfOptions = React.useMemo(() => {
    const set = new Set<string>();
    careOfMasterNames.forEach((n) => set.add(n));
    jobs.forEach((j) => {
      const name = j.careOfParty?.companyName || j.careOfParty?.personName;
      if (name) set.add(name);
    });
    return Array.from(set).sort().map((n) => ({ label: n, value: n }));
  }, [jobs, careOfMasterNames]);

  const equipmentOptions = React.useMemo(() => {
    const set = new Set<string>();
    configuredEquipmentTypes.forEach((t) => set.add(t));
    jobs.forEach((j) => {
      (j.items || []).forEach((it: any) => {
        if (it.equipmentType) set.add(it.equipmentType);
        const desc = it.description || "";
        if (desc.includes("Split")) set.add("Split AC");
        if (desc.includes("Inverter")) set.add("Inverter AC");
        if (desc.includes("Cassette")) set.add("Cassette AC");
        if (desc.includes("Floor") || desc.includes("Tower")) set.add("Tower / Floor Standing AC");
        if (desc.includes("Duct")) set.add("Ducted AC");
        if (desc.includes("Chiller")) set.add("Chiller System");
      });
    });
    return Array.from(set).sort().map((e) => ({ label: e, value: e }));
  }, [jobs, configuredEquipmentTypes]);

  // Filter based on active tab & role
  const filteredByTab = jobs.filter((j) => {
    if (isStorekeeper) {
      // The storekeeper should see ONLY jobs with requests for inventory or returns, NEVER unrelated jobs
      const hasInventoryReq = Boolean(j.inventoryRequests && j.inventoryRequests.length > 0);
      const hasReturns = Boolean(j.stockReturns && j.stockReturns.length > 0);
      const isDoneOrPaused = ["AwaitingFeedback", "CompletedPendingVerification", "Finalized", "Verified", "Paused"].includes(j.status);
      const returnableQty = j.items?.reduce((sum: number, it: any) => {
        if (!isServiceItem(it) && it.quantityActual !== null && it.quantityActual !== undefined && it.quantityPlanned > it.quantityActual) {
          return sum + (it.quantityPlanned - it.quantityActual);
        }
        return sum;
      }, 0) || 0;
      const isReturnable = hasReturns || (isDoneOrPaused && returnableQty > 0);

      // Strictly isolate: hide jobs that have no inventory activity or returnable materials
      if (!hasInventoryReq && !isReturnable) return false;

      if (kpiFilter) {
        if (kpiFilter === "pending_requests" || kpiFilter === "pending_stock") {
          return j.inventoryRequests?.some((r: any) => r.status === "pending" || r.status === "partially_issued");
        }
        if (kpiFilter === "done_requests" || kpiFilter === "approved_stock") {
          return j.inventoryRequests?.some(
            (r: any) => r.status === "issued" || r.status === "fulfilled"
          );
        }
        if (kpiFilter === "returnable_stock" || kpiFilter === "returnable") {
          return isReturnable;
        }
        if (kpiFilter === "recorded_returns") {
          return hasReturns;
        }
        if (kpiFilter === "all_requisitions") {
          return true;
        }
      }

      if (activeTab === "pending_materials") {
        return j.inventoryRequests?.some((r: any) => r.status === "pending" || r.status === "partially_issued");
      }
      if (activeTab === "returnable") {
        return isReturnable;
      }
      return true;
    }

    // Accountant: completed-family only, whatever tab/filter/search says.
    if (isAccountant && !ACCOUNTANT_VISIBLE_STATUSES.includes(j.status)) return false;

    if (kpiFilter) {
      if (kpiFilter === "unassigned") {
        // One status = one pipeline stage (see JobsKpiDashboard): Created only.
        if (j.status !== "Created") return false;
      } else if (kpiFilter === "assigned") {
        if (j.status !== "Assigned") return false;
      } else if (kpiFilter === "accepted") {
        if (j.status !== "Accepted") return false;
      } else if (kpiFilter === "in_progress") {
        if (j.status !== "InProgress") return false;
      } else if (kpiFilter === "paused") {
        if (j.status !== "Paused") return false;
      } else if (kpiFilter === "awaiting_feedback") {
        if (j.status !== "AwaitingFeedback") return false;
      } else if (kpiFilter === "completed") {
        if (
          ![
            "CompletedPendingVerification",
            "Finalized",
            "Verified",
          ].includes(j.status)
        )
          return false;
      } else if (kpiFilter === "pending_stock") {
        if (!j.inventoryRequests?.some((r: any) => r.status === "pending" || r.status === "partially_issued")) return false;
      } else if (kpiFilter === "approved_stock") {
        if (
          !j.inventoryRequests?.some(
            (r: any) => r.status === "issued" || r.status === "fulfilled"
          )
        )
          return false;
      } else if (kpiFilter === "pending_discount") {
        const hasPending =
          j.discountRequests?.some((r: any) => r.status === "pending") ||
          j.items?.some((it: any) => it.description?.includes("[Discount Requested:"));
        if (!hasPending) return false;
      } else if (kpiFilter === "approved_discount") {
        const hasApprovedDiscount =
          (j.discountAmount && j.discountAmount > 0) ||
          j.discountRequests?.some((r: any) => r.status === "approved") ||
          j.items?.some(
            (it: any) =>
              it.description?.includes("[Discount Approved:") ||
              it.description?.includes("[Discount:")
          );
        if (!hasApprovedDiscount) return false;
      } else if (kpiFilter === "expenses_cleared") {
        if (!j.expenseClaims?.some((c: any) => c.status === "paid")) return false;
      } else if (kpiFilter === "pending_expenses") {
        if (!j.expenseClaims?.some((c: any) => c.status === "pending")) return false;
      } else if (kpiFilter === "receivables") {
        if (accountantUncollectedOutstanding(j) <= 0.005) return false;
      } else if (kpiFilter === "partially_cleared_expenses") {
        // Non-accountant only (card/dropdown hidden for accountant, module 09).
        if (isAccountant) return false;
        if (!j.expenseClaims?.some((c: any) => c.note?.includes("[Partially Cleared") || c.note?.includes("[Remaining Balance"))) return false;
      } else if (kpiFilter === "pending_cash_handover") {
        // Receivables from Tech: collected by the tech, not yet handed over.
        if (!accountantReceivableFromTech(j)) return false;
      } else if (kpiFilter === "cash_collected") {
        const hasHandover = j.hisaabSettlements?.some(
          (s: any) =>
            s.status !== "superseded" &&
            ((Number(s.amountReceivedByAccountant) || 0) > 0 || s.status === "posted")
        );
        if (!hasHandover) return false;
      }
    }

    // Timeframe / Date filters (Today, This Week, Last Week, This Month, Last Month, This Quarter, This Year)
    // Boundaries are PAKISTAN calendar days (the whole ERP runs on PKT):
    // these used the browser's local timezone, so "today"/"this month"
    // disagreed with every server-side PKT report for non-PKT browsers.
    if (selectedDateFilter && selectedDateFilter !== "all") {
      const jobTime = new Date(j.createdAt || j.jobDate || 0).getTime();
      const { year, month, day, weekday } = pktParts(new Date());
      const startOfToday = pktStartOfDay(year, month, day).getTime();
      const dayOfWeek = weekday;
      const startOfWeek = pktStartOfDay(year, month, day - dayOfWeek).getTime();
      const startOfLastWeek = pktStartOfDay(year, month, day - dayOfWeek - 7).getTime();
      const endOfLastWeek = pktStartOfDay(year, month, day - dayOfWeek).getTime() - 1;
      const startOfMonth = pktStartOfDay(year, month, 1).getTime();
      const startOfLastMonth = pktStartOfDay(year, month - 1, 1).getTime();
      const endOfLastMonth = pktStartOfDay(year, month, 1).getTime() - 1;
      const startOfQuarter = pktStartOfDay(year, Math.floor(month / 3) * 3, 1).getTime();
      const startOfYear = pktStartOfDay(year, 0, 1).getTime();

      const startOfYesterday = pktStartOfDay(year, month, day - 1).getTime();
      if (selectedDateFilter === "yesterday" && (jobTime < startOfYesterday || jobTime >= startOfToday)) return false;
      if (selectedDateFilter === "today" && jobTime < startOfToday) return false;
      if (selectedDateFilter === "this_week" && jobTime < startOfWeek) return false;
      if (selectedDateFilter === "last_week" && (jobTime < startOfLastWeek || jobTime > endOfLastWeek)) return false;
      if (selectedDateFilter === "this_month" && jobTime < startOfMonth) return false;
      if (selectedDateFilter === "last_month" && (jobTime < startOfLastMonth || jobTime > endOfLastMonth)) return false;
      if (selectedDateFilter === "this_quarter" && jobTime < startOfQuarter) return false;
      if (selectedDateFilter === "this_year" && jobTime < startOfYear) return false;
    }

    if (activeTab === "all") return true;

    if (isAccountant) {
      // Base scope above already limits to completed-family; "completed"
      // and "all" (All Completed) are that same set.
      if (activeTab === "discount_requests") return accountantDiscountRequested(j);
      if (activeTab === "uncollected_payments") return accountantUncollectedOutstanding(j) > 0.005;
      if (activeTab === "receivables_from_tech") return accountantReceivableFromTech(j);
      if (activeTab === "tech_payments_collected") return accountantTechPaymentsCollected(j);
      if (activeTab === "pending_expenses") return j.expenseClaims?.some((c: any) => c.status === "pending");
      return true;
    } else if (isDispatcher) {
      if (activeTab === "unassigned") {
        return j.status === "Created";
      }
      if (activeTab === "assigned") return j.status === "Assigned";
      if (activeTab === "in_progress") return j.status === "InProgress" || j.status === "Accepted";
      if (activeTab === "paused") return j.status === "Paused";
      if (activeTab === "completed") {
        return ["CompletedPendingVerification", "Finalized", "Verified"].includes(j.status);
      }
    } else {
      // Admin / Manager / Ops / Call Center / Cashier / Auditor
      if (activeTab === "assigned_today") return j.status === "Assigned" || j.status === "InProgress";
      if (activeTab === "needs_review") return j.qualityFlag === "disputed";
      if (activeTab === "completed") return ["AwaitingFeedback", "CompletedPendingVerification", "Finalized", "Verified"].includes(j.status);
    }

    return true;
  });

  // Filter based on search query and filter chips
  const filteredJobs = filteredByTab.filter((j) => {
    // Technician Filter (including Unassigned)
    if (selectedTechFilter) {
      if (selectedTechFilter === "unassigned") {
        const isUnassigned =
          j.status === "Created" ||
          (!j.assignedTechnicianId &&
            (!j.technicianIds || j.technicianIds.length === 0) &&
            (!j.assignments || j.assignments.length === 0));
        if (!isUnassigned) return false;
      } else if (j.assignedTechnician?.name !== selectedTechFilter) {
        return false;
      }
    }
    if (selectedStatusFilter && j.status !== selectedStatusFilter) return false;
    if (selectedTypeFilter && j.jobType !== selectedTypeFilter) return false;

    // Care-Of / B2B Corporate Client Filter
    if (selectedCareOfFilter) {
      const party = j.careOfParty?.companyName || j.careOfParty?.personName;
      if (party !== selectedCareOfFilter) return false;
    }

    // Payment & Cash Clearance Filter
    if (selectedPaymentFilter) {
      if (isAccountant && (selectedPaymentFilter === "cash_collected" || selectedPaymentFilter === "pending_cash")) {
        // Technician-cash filters removed for accountant (module 09).
      } else if (selectedPaymentFilter === "cash_collected") {
        const hasHandover = j.hisaabSettlements?.some((s: any) => s.status === "verified" || s.accountantVerifiedAt);
        if (!hasHandover) return false;
      } else if (selectedPaymentFilter === "pending_cash") {
        const hasPendingCash = j.hisaabSettlements?.some((s: any) => s.status === "pending_handover" || (!s.accountantVerifiedAt && s.amountCollected > 0));
        if (!hasPendingCash) return false;
      } else if (selectedPaymentFilter === "receivables") {
        const isAr = j.hisaabSettlements?.some((s: any) => s.paymentMethod === "customer_receivable" || s.isReceivable);
        if (!isAr) return false;
      } else if (selectedPaymentFilter === "expenses_pending") {
        const hasPendingExp = j.expenseClaims?.some((c: any) => c.status === "pending");
        if (!hasPendingExp) return false;
      } else if (selectedPaymentFilter === "expenses_cleared") {
        const hasClearedExp = j.expenseClaims?.length > 0 && j.expenseClaims.every((c: any) => c.status === "approved" || c.status === "paid");
        if (!hasClearedExp) return false;
      } else if (selectedPaymentFilter === "has_expenses") {
        if (!j.expenseClaims || j.expenseClaims.length === 0) return false;
      }
    }

    // Materials & Stock Requisitions Filter
    if (selectedMaterialFilter) {
      if (selectedMaterialFilter === "has_requests") {
        if (!j.inventoryRequests || j.inventoryRequests.length === 0) return false;
      } else if (selectedMaterialFilter === "pending_approval") {
        if (!j.inventoryRequests?.some((r: any) => r.status === "pending" || r.status === "partially_issued")) return false;
      } else if (selectedMaterialFilter === "issued") {
        if (!j.inventoryRequests?.some((r: any) => r.status === "issued" || r.status === "fulfilled")) return false;
      } else if (selectedMaterialFilter === "returnable") {
        const isReturnable = (j.stockReturns && j.stockReturns.length > 0) || j.inventoryRequests?.some((r: any) => r.requiresReturn);
        if (!isReturnable) return false;
      } else if (selectedMaterialFilter === "no_requests") {
        if (j.inventoryRequests && j.inventoryRequests.length > 0) return false;
      }
    }

    // Quality & Audit Review Filter
    if (selectedQualityFilter) {
      if (selectedQualityFilter === "clean") {
        if (j.qualityFlag === "disputed") return false;
      } else if (selectedQualityFilter === "disputed") {
        if (j.qualityFlag !== "disputed") return false;
      } else if (selectedQualityFilter === "verified") {
        if (!j.verifiedAt && j.status !== "Verified") return false;
      }
    }

    // Discount Filter — real JobDiscountRequest rows first (the current
    // workflow writes no description marker for whole-job requests, so a
    // marker-only check hid those jobs entirely), legacy markers kept for
    // requests filed through the old item action.
    if (selectedDiscountFilter) {
      const hasPendingRequest =
        j.discountRequests?.some((r: any) => r.status === "pending") ||
        j.items?.some((it: any) => it.description?.includes("[Discount Requested:"));
      const hasApprovedDiscount =
        (j.discountAmount && j.discountAmount > 0) ||
        j.discountRequests?.some((r: any) => r.status === "approved") ||
        j.items?.some(
          (it: any) =>
            it.description?.includes("[Discount Approved:") || it.description?.includes("[Discount:")
        );
      if (selectedDiscountFilter === "approved") {
        if (!hasApprovedDiscount) return false;
      } else if (selectedDiscountFilter === "requested") {
        if (!hasPendingRequest) return false;
      } else if (selectedDiscountFilter === "none") {
        if (hasApprovedDiscount || hasPendingRequest) return false;
      }
    }

    // Equipment / Appliance Type Filter
    if (selectedEquipmentFilter) {
      const matchEquip = (j.items || []).some((it: any) => {
        const text = `${it.equipmentType || ""} ${it.description || ""}`.toLowerCase();
        return text.includes(selectedEquipmentFilter.toLowerCase());
      });
      if (!matchEquip) return false;
    }
    if (!searchQuery.trim()) return true;
    const q = searchQuery.trim().toLowerCase();
    const formattedType = formatJobType(j.jobType).toLowerCase();
    const statusLabel = (
      isAccountant && j.status === "CompletedPendingVerification"
        ? "Completed"
        : STATUS_LABELS[j.status] || j.status || ""
    ).toLowerCase();
    // Phone: 0300… and +92 300… must find each other.
    const digits = (v: any) => String(v || "").replace(/\D/g, "");
    const phoneDigits = digits(j.customer?.phone);
    const qDigits = digits(q);
    const phoneHit =
      qDigits.length >= 4 &&
      phoneDigits.length > 0 &&
      (phoneDigits.includes(qDigits) ||
        phoneDigits.replace(/^92/, "0").includes(qDigits.replace(/^92/, "0")) ||
        qDigits.replace(/^92/, "0").includes(phoneDigits.replace(/^92/, "0")));
    const itemHit = (j.items || []).some((it: any) =>
      `${it.equipmentType || ""} ${it.description || ""}`.toLowerCase().includes(q)
    );
    return (
      j.jobNumber?.toLowerCase().includes(q) ||
      (!isStorekeeper && j.manualJobNumber?.toLowerCase().includes(q)) ||
      j.customer?.name?.toLowerCase().includes(q) ||
      phoneHit ||
      j.customer?.addressText?.toLowerCase().includes(q) ||
      j.remarks?.toLowerCase().includes(q) ||
      (!isStorekeeper && j.careOfParty?.companyName?.toLowerCase().includes(q)) ||
      (!isStorekeeper && j.careOfParty?.personName?.toLowerCase().includes(q)) ||
      j.assignedTechnician?.name?.toLowerCase().includes(q) ||
      statusLabel.includes(q) ||
      itemHit ||
      j.jobType?.toLowerCase().includes(q) ||
      formattedType.includes(q)
    );
  }).sort((a, b) => {
    if (isAccountant) {
      // Completed first: Verified, then Finalized, then Completed;
      // newest completion/creation first inside each group.
      const rank = (j: any) =>
        j.status === "Verified" ? 0 : j.status === "Finalized" ? 1 : 2;
      const r = rank(a) - rank(b);
      if (r !== 0) return r;
      const doneA = new Date(a.verifiedAt || a.finalizedAt || a.createdAt || 0).getTime();
      const doneB = new Date(b.verifiedAt || b.finalizedAt || b.createdAt || 0).getTime();
      if (doneA !== doneB) return doneB - doneA;
      return 0;
    }
    const dateA = new Date(a.createdAt || a.created_at || a.jobDate || 0).getTime();
    const dateB = new Date(b.createdAt || b.created_at || b.jobDate || 0).getTime();
    if (dateA && dateB && dateA !== dateB) return dateB - dateA;
    return 0;
  });

  function getJobTypeBadge(type: string | null | undefined) {
    const formatted = formatJobType(type);
    const lower = (type || "").toLowerCase();

    let colorClasses = "bg-zinc-100/90 text-zinc-700 border-zinc-200/90";
    let dotColor = "bg-zinc-400";

    if (lower.includes("install") || lower.includes("commission")) {
      colorClasses = "bg-sky-50 text-sky-800 border-sky-200/90";
      dotColor = "bg-sky-500";
    } else if (lower.includes("duct") || lower.includes("clean") || lower.includes("sanitiz")) {
      colorClasses = "bg-teal-50 text-teal-800 border-teal-200/90";
      dotColor = "bg-teal-500";
    } else if (lower.includes("repair") || lower.includes("breakdown") || lower.includes("leak")) {
      colorClasses = "bg-amber-50 text-amber-800 border-amber-200/90";
      dotColor = "bg-amber-500";
    } else if (lower.includes("maint") || lower.includes("inspect") || lower.includes("audit") || lower.includes("amc")) {
      colorClasses = "bg-emerald-50 text-emerald-800 border-emerald-200/90";
      dotColor = "bg-emerald-500";
    } else if (lower.includes("emergency") || lower.includes("overhaul")) {
      colorClasses = "bg-rose-50 text-rose-800 border-rose-200/90";
      dotColor = "bg-rose-500";
    }

    return (
      <span
        className={cn(
          "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border tracking-tight shadow-2xs whitespace-nowrap max-w-[145px]",
          colorClasses
        )}
      >
        <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", dotColor)} />
        <span className="truncate">{formatted}</span>
      </span>
    );
  }

  // Base columns — one line per row (module 11). Detail that used to stack
  // in cells (address, badges, successor/parent, cash/expense amounts,
  // created time) lives in the expanded row.
  const materialBadges = (row: any) => {
    const pendingCount = row.inventoryRequests?.filter((r: any) => r.status === "pending" || r.status === "partially_issued").length || 0;
    const issuedCount = row.inventoryRequests?.filter((r: any) => r.status === "issued" || r.status === "fulfilled").length || 0;
    const returns = row.stockReturns || [];
    const pendingAckCount = returns.filter((r: any) => !r.acknowledgedAt).length;
    const ackedCount = returns.filter((r: any) => r.acknowledgedAt).length;
    const ackedQty = returns.filter((r: any) => r.acknowledgedAt).reduce((sum: number, r: any) => sum + (Number(r.qtyReturned) || 0), 0);
    const isDone = ["AwaitingFeedback", "CompletedPendingVerification", "Finalized", "Verified", "Paused"].includes(row.status);
    const returnableQty = row.items?.reduce((sum: number, it: any) => {
      if (!isServiceItem(it) && it.quantityActual !== null && it.quantityActual !== undefined && it.quantityPlanned > it.quantityActual) {
        return sum + (it.quantityPlanned - it.quantityActual);
      }
      return sum;
    }, 0) || 0;
    const remainingReturnable = Math.max(0, returnableQty - ackedQty);
    const badges: { label: string; cls: string }[] = [];
    if (pendingCount > 0) badges.push({ label: `Pending Req (${pendingCount})`, cls: "text-amber-800 bg-amber-50 border-amber-200" });
    if (issuedCount > 0) badges.push({ label: `${issuedCount} Issued`, cls: "text-emerald-800 bg-emerald-50 border-emerald-200" });
    if (pendingAckCount > 0) badges.push({ label: `${pendingAckCount} Awaiting Ack`, cls: "text-amber-900 bg-amber-50 border-amber-300" });
    if (isDone && remainingReturnable > 0) badges.push({ label: `${remainingReturnable} Returnable`, cls: "text-purple-800 bg-purple-50 border-purple-200" });
    if (ackedCount > 0) badges.push({ label: `${ackedCount} Return Logged`, cls: "text-blue-800 bg-blue-50 border-blue-200" });
    if (!badges.length) return <span className="text-xs text-[#A1A1AA] italic">No Material Requests</span>;
    return (
      <span className="inline-flex items-center gap-1 whitespace-nowrap" title={badges.map((b) => b.label).join(" · ")}>
        {badges.slice(0, 2).map((b) => (
          <span key={b.label} className={cn("text-[11px] font-semibold border px-2 py-0.5 rounded-full", b.cls)}>{b.label}</span>
        ))}
        {badges.length > 2 && <span className="text-[11px] font-semibold text-[#71717A]">+{badges.length - 2}</span>}
      </span>
    );
  };

  const allColumns: ColumnDef<any>[] = [
    {
      id: "jobNumber",
      header: "Job #",
      accessorKey: "jobNumber",
      width: "165px",
      cell: (row) => (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap max-w-[165px]">
          <Link
            href={`/jobs/${row.id}`}
            scroll={false}
            className="font-mono font-bold text-[13px] text-[#0D7A5F] hover:underline focus-visible:outline-none"
          >
            {row.jobNumber}
          </Link>
          {!isStorekeeper && row.manualJobNumber && (
            <span className="text-[11px] text-blue-700 font-mono truncate" title={`External ref #${row.manualJobNumber}`}>
              #{row.manualJobNumber}
            </span>
          )}
          {row.isFoc && (
            <span className="text-[10px] font-bold text-purple-900 bg-purple-100 border border-purple-300 px-1.5 py-px rounded-full" title="FOC — referred by an external company (company pays later)">
              FOC
            </span>
          )}
          {!row.isFoc && row.paymentCollectionMode === "office" && (
            <span className="text-[10px] font-bold text-sky-900 bg-sky-100 border border-sky-300 px-1.5 py-px rounded-full" title="Payment collected by office / accounts">
              Office
            </span>
          )}
        </span>
      ),
    },
    {
      id: "customer",
      header: "Customer",
      width: "150px",
      cell: (row) => {
        const customerName = capitalizeWords(row.customer?.name || "Customer");
        const careOf = !isStorekeeper ? row.careOfParty?.companyName : null;
        return (
          <span
            className="block max-w-[170px] truncate font-semibold text-[#18181B] text-[13px]"
            title={[customerName, row.customer?.addressText, careOf ? `c/o ${careOf}` : ""].filter(Boolean).join(" — ")}
          >
            {customerName}
            {careOf && <span className="font-medium text-purple-700"> · c/o {careOf}</span>}
          </span>
        );
      },
    },
    {
      id: "type",
      header: "Job Type",
      accessorKey: "jobType",
      width: "135px",
      cell: (row) => getJobTypeBadge(row.jobType),
    },
    {
      id: "technician",
      header: "Technician",
      width: "135px",
      cell: (row) => {
        const techName = row.assignedTechnician?.name ? capitalizeWords(row.assignedTechnician.name) : null;
        if (!techName) return <span className="text-xs text-[#A1A1AA] italic">Unassigned</span>;
        const isLead = row.assignments?.some(
          (a: any) => a.technicianId === row.assignedTechnician?.id && a.role === "primary"
        );
        return (
          <span className="block max-w-[145px] truncate text-[13px] font-medium text-[#18181B]" title={techName}>
            {techName}
            {isLead && <span className="text-amber-600 font-bold" title="Lead technician"> ★</span>}
          </span>
        );
      },
    },
    {
      id: "status",
      header: isStorekeeper ? "Material Status" : "Status",
      width: isStorekeeper ? "235px" : "185px",
      cell: (row) => {
        if (isStorekeeper) return materialBadges(row);
        const hasDiscountReq =
          row.discountRequests?.some((r: any) => r.status === "pending") ||
          row.items?.some((it: any) => it.description?.includes("[Discount Requested:"));
        const pendingExpenseAmt = (row.expenseClaims || [])
          .filter((c: any) => c.status === "pending")
          .reduce((sum: number, c: any) => sum + (Number(c.amount) || 0), 0);
        return (
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            {isAccountant && row.status === "CompletedPendingVerification" ? (
              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                Completed
              </span>
            ) : (
              <StatusBadge status={row.status} size="md" />
            )}
            {row.qualityFlag === "disputed" && (
              <span className="text-[10px] font-bold text-rose-700 bg-rose-50 border border-rose-200 px-1.5 py-px rounded-full inline-flex items-center gap-0.5" title="Sent back for correction — open the job for the auditor note">
                <AlertTriangle className="w-3 h-3 text-rose-600" />
                Disputed
              </span>
            )}
            {isAccountant && hasDiscountReq && (
              <Link
                href={`/jobs/${row.id}#discount`}
                onClick={(e) => e.stopPropagation()}
                title="Open the discount request beside this job"
                className="text-[10px] font-bold text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-px rounded-full hover:bg-amber-100 hover:underline"
              >
                Discount Req
                {(row.discountRequests || []).some((r: any) => r.status === "pending") &&
                  ` · ${formatCurrency((row.discountRequests || []).filter((r: any) => r.status === "pending").reduce((sum: number, r: any) => sum + (Number(r.requestedAmount) || 0), 0))}`}
              </Link>
            )}
            {isAccountant && pendingExpenseAmt > 0 && (
              <span className="text-[10px] font-bold text-rose-700 bg-rose-50 border border-rose-200 px-1.5 py-px rounded-full" title={`Pending expenses ${formatCurrency(pendingExpenseAmt)}`}>
                Exp {formatCurrency(pendingExpenseAmt)}
              </span>
            )}
          </span>
        );
      },
    },
    // Amount only with financial permission; warehouse summary otherwise.
    ...((!canViewFinancials || isDispatcher || isCallCenter) && !isStorekeeper
      ? [
          {
            id: "storeInventorySummary",
            header: "Warehouse Material Status",
            width: "235px",
            cell: (row: any) => materialBadges(row),
          },
        ]
      : !isDispatcher && !isCallCenter && (isAdmin || isAccountant || canViewFinancials)
      ? [
          {
            id: "amount",
            header: "Amount",
            align: "right" as const,
            width: "165px",
            cell: (row: any) => {
              let total = 0;
              for (const it of row.items || []) {
                total += (it.quantityActual ?? it.quantityPlanned) * (Number(it.unitRate) || 0);
              }
              const net = Math.max(0, total - (row.discountAmount || 0));
              return (
                <span
                  className="font-mono font-bold text-[#18181B] text-[13px] whitespace-nowrap"
                  title={row.discountAmount > 0 ? `Discount -${formatCurrency(row.discountAmount)}` : undefined}
                >
                  {formatCurrency(net)}
                  {row.discountAmount > 0 && (
                    <Link
                      href={`/jobs/${row.id}#discount`}
                      onClick={(e) => e.stopPropagation()}
                      title="Open the discount beside this job"
                      className="text-[10px] font-semibold text-amber-700 hover:underline"
                    >
                      {" "}−{formatCurrency(row.discountAmount)}
                    </Link>
                  )}
                </span>
              );
            },
          },
        ]
      : []),
    {
      id: "createdAt",
      header: "Created",
      align: "right",
      width: "85px",
      cell: (row) => {
        if (!row.createdAt) return <span className="text-xs text-[#A1A1AA] font-mono">—</span>;
        const d = new Date(row.createdAt);
        const dateStr = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Karachi", month: "short", day: "numeric" }).format(d);
        const timeStr = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Karachi", hour: "numeric", minute: "2-digit", hour12: true }).format(d);
        return (
          <span className="text-xs font-semibold text-[#3F3F46] whitespace-nowrap" title={`${dateStr}, ${timeStr} PKT`}>
            {dateStr}
          </span>
        );
      },
    },
    {
      id: "actions",
      header: "Action",
      align: "right",
      width: "115px",
      cell: (row) => {
        const onReturnableTab =
          isStorekeeper &&
          (activeTab === "returnable" ||
            kpiFilter === "returnable_stock" ||
            kpiFilter === "returnable");
        if (onReturnableTab && canStockReturn) {
          return (
            <span className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setReturnJob(row);
                }}
                className="text-xs font-bold px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white shadow-2xs transition inline-flex items-center gap-1"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Record return
              </button>
              <Link
                href={`/jobs/${row.id}`}
                onClick={(e) => e.stopPropagation()}
                className="text-xs font-semibold px-2 py-1 rounded-lg text-[#52525B] bg-[#F4F4F5] hover:bg-[#E4E4E7] border border-[#E4E4E7] transition"
                title="Open job details / issue stock"
              >
                Details
              </Link>
            </span>
          );
        }
        // No Receive Cash on the list (module 11): technician-cash handover
        // lives on job detail / Field Settlements only.
        return (
          <Link
            href={`/jobs/${row.id}`}
            scroll={false}
            className={
              isStorekeeper
                ? "text-xs font-bold px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white shadow-2xs transition inline-flex items-center gap-1 whitespace-nowrap"
                : isAccountant
                ? "text-xs font-semibold px-2.5 py-1 rounded-lg text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 transition inline-flex items-center gap-1 shadow-2xs whitespace-nowrap"
                : "text-xs font-semibold px-2.5 py-1 rounded-lg text-[#0D7A5F] bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 transition inline-flex items-center gap-1 shadow-2xs whitespace-nowrap group"
            }
          >
            {isStorekeeper ? (
              <>
                <Package className="w-3.5 h-3.5" />
                Details & Issue
              </>
            ) : isAccountant ? (
              <>
                <Receipt className="w-3.5 h-3.5" />
                Financials
              </>
            ) : (
              <>
                Details
                <ChevronRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
              </>
            )}
          </Link>
        );
      },
    },
  ];

  // Role-specific tab presets
  const accountantJobs = jobs.filter((j) =>
    ACCOUNTANT_VISIBLE_STATUSES.includes(j.status)
  );
  // Notebook order: Completed Jobs, Discount Requested, Uncollected
  // Payments, Receivables from Tech, Tech Payments Collected.
  const accountantTabs = [
    { id: "completed", label: "Completed Jobs", count: notebookCounts?.completed ?? accountantJobs.length },
    { id: "discount_requests", label: "Discount Requested", count: notebookCounts?.discountRequested ?? accountantJobs.filter(accountantDiscountRequested).length },
    { id: "uncollected_payments", label: "Uncollected Payments", count: notebookCounts?.uncollectedPayments ?? accountantJobs.filter((j) => accountantUncollectedOutstanding(j) > 0.005).length },
    { id: "receivables_from_tech", label: "Receivables from Tech", count: notebookCounts?.receivablesFromTech ?? accountantJobs.filter(accountantReceivableFromTech).length },
    { id: "tech_payments_collected", label: "Tech Payments Collected", count: notebookCounts?.techPaymentsCollected ?? accountantJobs.filter(accountantTechPaymentsCollected).length },
    { id: "pending_expenses", label: "Pending Expenses", count: notebookCounts?.pendingExpensesTab ?? accountantJobs.filter((j) => j.expenseClaims?.some((c: any) => c.status === "pending")).length },
  ];

  const storekeeperJobs = jobs.filter((j) => {
    const hasInventoryReq = Boolean(j.inventoryRequests && j.inventoryRequests.length > 0);
    const hasReturns = Boolean(j.stockReturns && j.stockReturns.length > 0);
    const isDoneOrPaused = ["AwaitingFeedback", "CompletedPendingVerification", "Finalized", "Verified", "Paused"].includes(j.status);
    const returnableQty = j.items?.reduce((sum: number, it: any) => {
      if (it.quantityActual !== null && it.quantityActual !== undefined && it.quantityPlanned > it.quantityActual) {
        return sum + (it.quantityPlanned - it.quantityActual);
      }
      return sum;
    }, 0) || 0;
    return hasInventoryReq || hasReturns || (isDoneOrPaused && returnableQty > 0);
  });

  const storekeeperPendingJobs = storekeeperJobs.filter((j) =>
    j.inventoryRequests?.some((r: any) => r.status === "pending")
  );

  const storekeeperReturnableJobs = storekeeperJobs.filter((j) => {
    const hasReturns = Boolean(j.stockReturns && j.stockReturns.length > 0);
    const isDoneOrPaused = ["AwaitingFeedback", "CompletedPendingVerification", "Finalized", "Verified", "Paused"].includes(j.status);
    const returnableQty = j.items?.reduce((sum: number, it: any) => {
      if (it.quantityActual !== null && it.quantityActual !== undefined && it.quantityPlanned > it.quantityActual) {
        return sum + (it.quantityPlanned - it.quantityActual);
      }
      return sum;
    }, 0) || 0;
    return hasReturns || (isDoneOrPaused && returnableQty > 0);
  });

  const storekeeperTabs = [
    { id: "all", label: "Inventory Requested Jobs", count: storekeeperJobs.length },
    { id: "pending_materials", label: "Pending Material Requests", count: storekeeperPendingJobs.length },
    { id: "returnable", label: "Unused / Returnable Stock", count: storekeeperReturnableJobs.length },
  ];

  const adminTabs = [
    { id: "all", label: "All Jobs", count: jobs.length },
    { id: "assigned_today", label: "Assigned Today", count: jobs.filter((j) => j.status === "Assigned" || j.status === "InProgress").length },
    { id: "needs_review", label: "Needs Review", count: jobs.filter((j) => j.qualityFlag === "disputed").length },
    { id: "completed", label: "Completed", count: jobs.filter((j) => ["AwaitingFeedback", "CompletedPendingVerification", "Finalized", "Verified"].includes(j.status)).length },
  ];

  const dispatcherTabs = [
    { id: "all", label: "All Jobs", count: jobs.length },
    {
      id: "unassigned",
      label: "Unassigned Queue",
      count: jobs.filter((j) => j.status === "Created").length,
    },
    { id: "assigned", label: "Assigned", count: jobs.filter((j) => j.status === "Assigned").length },
    {
      id: "in_progress",
      label: "In Progress / Active",
      count: jobs.filter((j) => j.status === "InProgress" || j.status === "Accepted").length,
    },
    { id: "paused", label: "Paused", count: jobs.filter((j) => j.status === "Paused").length },
    {
      id: "completed",
      label: "Completed",
      count: jobs.filter((j) =>
        ["CompletedPendingVerification", "Finalized", "Verified"].includes(j.status)
      ).length,
    },
  ];

  // Bulk "Export Selected" stays client-side (ticked rows only); the main
  // Export button opens the period/status dialog backed by the server CSV
  // endpoint, so it is never limited to the loaded newest-500 window.
  const exportJobsCsv = (rows: any[], filename: string) => {
    if (!rows.length) { notify.info("No jobs to export."); return; }
    const esc = (v: any) => {
      const text = String(v ?? "");
      const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const pkt = (v: any) =>
      v
        ? new Intl.DateTimeFormat("en-GB", {
            timeZone: "Asia/Karachi",
            year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", hour12: false,
          }).format(new Date(v))
        : "";
    const header = ["Job Number", "Ext / Manual #", "Status", "Customer", "Phone", "Address", "Job Type", "Technician", "Care-Of", "Created (PKT)", "Amount (PKR)", "Discount (PKR)"];
    const lines = rows.map((j) => {
      const gross = (j.items || []).reduce(
        (sum: number, it: any) => sum + (it.quantityActual ?? it.quantityPlanned ?? 0) * (Number(it.unitRate) || 0),
        0
      );
      const status =
        isAccountant && j.status === "CompletedPendingVerification"
          ? "Completed"
          : STATUS_LABELS[j.status] || j.status;
      return [
        j.jobNumber, j.manualJobNumber || "", status, j.customer?.name,
        j.customer?.phone, j.customer?.addressText, formatJobType(j.jobType || ""),
        j.assignedTechnician?.name, j.careOfParty?.companyName || j.careOfParty?.personName,
        pkt(j.createdAt), Math.max(0, gross - (Number(j.discountAmount) || 0)),
        Number(j.discountAmount) || 0,
      ].map(esc).join(",");
    });
    const blob = new Blob(["\uFEFF" + [header.map(esc).join(","), ...lines].join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename; a.click();
    URL.revokeObjectURL(url);
    notify.success(`Exported ${rows.length} job(s) to CSV.`);
  };

  const activeTabsList = isAccountant
    ? accountantTabs
    : isStorekeeper
    ? storekeeperTabs
    : isDispatcher
    ? dispatcherTabs
    : adminTabs;

  // KPI cards restored (Muhammad 2026-12-24 23:50: do NOT remove KPI cards),
  // compact size; compact table/toolbar/search/export below are kept.
  // Accountant cards are scoped to accountantJobs and the dashboard drops
  // partially-cleared / technician-cash / waiting-auditor for that role.
  return (
    <div className="space-y-2">
      {!canViewDirectory ? (
        <div className="bg-white border border-rose-200 rounded-xl p-8 text-center space-y-3 shadow-xs">
          <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center mx-auto border border-rose-200">
            <Lock className="w-6 h-6" />
          </div>
          <h3 className="text-base font-bold text-[#18181B]">
            Work Orders Directory Access Restricted
          </h3>
          <p className="text-xs text-[#71717A] max-w-md mx-auto">
            Permission to view the jobs directory has been toggled off for your user account or role (<code className="font-mono text-rose-700 bg-rose-50 px-1 py-0.5 rounded">jobs.view_directory</code>). Please contact your administrator.
          </p>
        </div>
      ) : (
        <>
          {/* Compact header + restored KPI cards (compact size). */}
          <div className="flex items-center gap-2">
            <h1 className="text-base font-bold text-[#18181B] whitespace-nowrap">
              {isStorekeeper
                ? "Warehouse Material Dispatch"
                : isAccountant
                ? "Completed Jobs — Financial Ledger"
                : "Jobs"}
            </h1>
            {kpiFilter && (
              <button
                type="button"
                onClick={() => setKpiFilter(null)}
                className="text-[11px] font-semibold text-[#71717A] hover:text-[#18181B] underline whitespace-nowrap"
              >
                Clear KPI filter
              </button>
            )}
          </div>
          {isStorekeeper ? (
            <StorekeeperKpiDashboard
              jobs={jobs}
              activeFilter={kpiFilter}
              onFilterSelect={setKpiFilter}
            />
          ) : (
            <JobsKpiDashboard
              jobs={isAccountant ? accountantJobs : jobs}
              activeFilter={kpiFilter}
              onFilterSelect={setKpiFilter}
              isAccountant={isAccountant || isAdmin || canViewFinancials}
              isAccountantStrict={isAccountant}
              isDispatcher={isDispatcher || isCallCenter}
              pipelineOnly={!isAccountant}
              notebookCounts={isAccountant ? notebookCounts : null}
            />
          )}

          {listCap?.hasMore && (
            <p className="text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
              Showing the newest {jobs.length} of {listCap.total} jobs — counts and
              search cover this window. Use Export for a full period, or narrow
              by timeframe/status.
            </p>
          )}

          {/* Dense Data Table (Per 04-DESIGN.md Section 2) */}
          <DataTable
            data={filteredJobs}
            columns={allColumns}
            moduleName="jobs"
            compact
            preserveOrder
            primaryChipCount={3}
            pageSize={50}
            tabs={activeTabsList}
            activeTab={activeTab}
            onTabChange={setActiveTab}
            toolbarActions={
              <>
                <button
                  type="button"
                  onClick={() => setExportOpen(true)}
                  className="h-9 px-3 rounded-lg text-xs font-bold bg-white border border-[#D4D4D8] text-[#27272A] hover:border-emerald-400 hover:text-[#0D7A5F] inline-flex items-center gap-1.5 shadow-2xs shrink-0"
                  title="Export jobs by period and status (server CSV)"
                >
                  <Download className="w-3.5 h-3.5" />
                  Export
                </button>
                {canCreateJob && !isAccountant && (
                  <button
                    type="button"
                    onClick={() => {
                      window.location.href = "/jobs/new";
                    }}
                    className="h-9 px-3 rounded-lg text-xs font-bold bg-[#0D7A5F] hover:bg-[#0A624C] text-white inline-flex items-center gap-1 shadow-2xs shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    New Job
                  </button>
                )}
              </>
            }
            searchPlaceholder={
              isStorekeeper
                ? "Search job #, customer, materials, technician…"
                : "Search job #, customer, phone, address, technician, status…"
            }
            searchValue={searchQuery}
            onSearchChange={setSearchQuery}
            filterChips={[
              {
                id: "dateRange",
                label: "Timeframe",
                options: [
                  { label: "All Time", value: "all" },
                  { label: "Today", value: "today" },
                  { label: "Yesterday", value: "yesterday" },
                  { label: "This Week", value: "this_week" },
                  { label: "Last Week", value: "last_week" },
                  { label: "This Month", value: "this_month" },
                  { label: "Last Month", value: "last_month" },
                  { label: "This Quarter", value: "this_quarter" },
                  { label: "This Year", value: "this_year" },
                ],
                selected: selectedDateFilter,
                onSelect: setSelectedDateFilter,
              },
              {
                id: "status",
                label: "Status",
                options: isAccountant ? ACCOUNTANT_STATUS_OPTIONS : ALL_STATUS_OPTIONS,
                selected: selectedStatusFilter,
                onSelect: setSelectedStatusFilter,
              },
              {
                id: "technician",
                label: "Technician",
                options: [
                  ...(isAccountant ? [] : [{ label: "Unassigned Jobs", value: "unassigned" }]),
                  ...technicians.map((t) => ({
                    label: capitalizeWords(t.name),
                    value: t.name,
                  })),
                ],
                selected: selectedTechFilter,
                onSelect: setSelectedTechFilter,
              },
              {
                id: "jobType",
                label: "Job Type",
                options: Array.from(new Set(jobs.map((j) => j.jobType).filter(Boolean))).map((t) => ({
                  label: formatJobType(t),
                  value: t,
                })),
                selected: selectedTypeFilter,
                onSelect: setSelectedTypeFilter,
              },
              ...(!isStorekeeper ? [{
                id: "careOfParty",
                label: "Client / Care-Of",
                options: careOfOptions,
                selected: selectedCareOfFilter,
                onSelect: setSelectedCareOfFilter,
                // Disabled only once loading has finished AND there are
                // genuinely no parties to offer. Disabling on an empty
                // options list while the /api/care-of-parties master fetch
                // (and the jobs fetch behind the job-derived fallback) is
                // still in flight renders the chip dead with a misleading
                // "No Client / Care-Of options available yet" title — the
                // state QA round 2 captured on a directory of 23 parties.
                disabled: !loading && careOfOptions.length === 0,
              }] : []),
              // B8: for the dispatcher the option panels BELOW the pipeline
              // are dispatch-only — the Financial & Cash and Discounts
              // option chips are not rendered (they belong to accounts).
              // Every one of those filters stays reachable for dispatchers
              // through the KPI "Filter by KPI" dropdown above, and all
              // dispatch filters (timeframe, technician, status, type,
              // care-of, materials, quality, equipment) remain here.
              ...(!isStorekeeper && !isDispatcher ? [{
                id: "paymentClearance",
                label: isAccountant ? "Financial" : "Financial & Cash",
                options: [
                  ...(isAccountant
                    ? []
                    : [
                        { label: "Cash Collected / in Safe", value: "cash_collected" },
                        { label: "Cash Pending with Tech", value: "pending_cash" },
                      ]),
                  { label: "Customer Balance Due", value: "receivables" },
                  { label: "Expenses Pending Approval", value: "expenses_pending" },
                  { label: "Expenses Reimbursed / Cleared", value: "expenses_cleared" },
                  { label: "Has Expense Claim Logged", value: "has_expenses" },
                ],
                selected: selectedPaymentFilter,
                onSelect: setSelectedPaymentFilter,
              }] : []),
              {
                id: "materialsStock",
                label: "Materials & Stock",
                options: [
                  { label: "Has Stock Requisitions", value: "has_requests" },
                  { label: "Pending Stock Approval", value: "pending_approval" },
                  { label: "Stock Dispatched / Fulfilled", value: "issued" },
                  { label: "Returnable Parts / Tools", value: "returnable" },
                  { label: "No Materials Requested", value: "no_requests" },
                ],
                selected: selectedMaterialFilter,
                onSelect: setSelectedMaterialFilter,
              },
              ...(!isStorekeeper && !isAccountant ? [
                {
                  id: "qualityAudit",
                  label: "Quality & Audit",
                  options: [
                    { label: "Clean / No Dispute", value: "clean" },
                    { label: "Disputed / Review Needed", value: "disputed" },
                    { label: "Verified & Audited", value: "verified" },
                  ],
                  selected: selectedQualityFilter,
                  onSelect: setSelectedQualityFilter,
                },
              ] : []),
              ...(!isStorekeeper && !isDispatcher ? [
                {
                  id: "discountState",
                  label: "Discounts",
                  options: [
                    { label: "Has Approved Discount", value: "approved" },
                    { label: "Discount Requested (Pending)", value: "requested" },
                    { label: "Standard Rate (No Discount)", value: "none" },
                  ],
                  selected: selectedDiscountFilter,
                  onSelect: setSelectedDiscountFilter,
                },
              ] : []),
              ...(!isStorekeeper ? [{
                id: "equipmentType",
                label: "Appliance / Equipment",
                options: equipmentOptions,
                selected: selectedEquipmentFilter,
                onSelect: setSelectedEquipmentFilter,
                disabled: equipmentOptions.length === 0,
              }] : []),
            ]}
            renderExpandedRow={(row) => {
              const successors = (row.childJobs || []).filter((c: any) => c && c.id);
              const openSuccessor =
                successors.find((c: any) => c.status !== "TechnicianReassigned") || successors[0];
              const pendingExpenseAmt = (row.expenseClaims || [])
                .filter((c: any) => c.status === "pending")
                .reduce((sum: number, c: any) => sum + (Number(c.amount) || 0), 0);
              return (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs text-[#52525B]">
                  <div>
                    <span className="font-semibold text-[#71717A] text-[10px] uppercase block">
                      Site Address
                    </span>
                    <span className="text-[#18181B] font-medium">
                      {row.customer?.addressText || "No address on file"}
                    </span>
                    {row.customer?.phone && (
                      <span className="text-[11px] text-[#71717A] block mt-0.5">
                        Phone: {row.customer.phone}
                      </span>
                    )}
                    <span className="text-[11px] text-[#71717A] block mt-0.5">
                      Created:{" "}
                      {row.createdAt
                        ? new Intl.DateTimeFormat("en-GB", {
                            timeZone: "Asia/Karachi",
                            day: "2-digit", month: "short", year: "numeric",
                            hour: "numeric", minute: "2-digit", hour12: true,
                          }).format(new Date(row.createdAt)) + " PKT"
                        : "—"}
                      {!isStorekeeper && row.manualJobNumber
                        ? ` · Ext #${row.manualJobNumber}`
                        : ""}
                    </span>
                    {(openSuccessor || row.parentJob?.id) && (
                      <span className="flex items-center gap-2 mt-1">
                        {openSuccessor && (
                          <Link href={`/jobs/${openSuccessor.id}`} className="text-[11px] font-bold text-violet-800 hover:underline">
                            Successor {openSuccessor.jobNumber}
                          </Link>
                        )}
                        {row.parentJob?.id && (
                          <Link href={`/jobs/${row.parentJob.id}`} className="text-[11px] font-bold text-slate-700 hover:underline">
                            From {row.parentJob.jobNumber}
                          </Link>
                        )}
                      </span>
                    )}
                  </div>
                  <div>
                    <span className="font-semibold text-[#71717A] text-[10px] uppercase block">
                      {isStorekeeper ? "Materials & Stock Usage" : "Field Diagnostic Remarks"}
                    </span>
                    <span className="text-[#18181B]">{row.remarks || "No diagnostic remarks logged yet"}</span>
                    <span className="text-[11px] text-[#71717A] block mt-0.5">
                      Line Items: {row.items?.length || 0} items | Requests: {row.inventoryRequests?.length || 0}
                      {row.discountAmount > 0 ? ` | Discount: ${formatCurrency(row.discountAmount)}` : ""}
                      {pendingExpenseAmt > 0 ? ` | Pending expenses: ${formatCurrency(pendingExpenseAmt)}` : ""}
                    </span>
                  </div>
                  <div>
                    {!isStorekeeper && (
                      <>
                        <span className="font-semibold text-[#71717A] text-[10px] uppercase block">
                          Care-Of Party & Billing Entity
                        </span>
                        <span className="text-[#18181B]">
                          {row.careOfParty?.companyName
                            ? `c/o ${row.careOfParty.companyName}${row.careOfParty.personName ? ` (${row.careOfParty.personName})` : ""}`
                            : row.isFoc
                            ? "FOC — external company pays later"
                            : row.paymentCollectionMode === "office"
                            ? "Office collect — technician collects nothing"
                            : "Direct Customer Work Order"}
                        </span>
                      </>
                    )}
                    <div className="flex items-center justify-between gap-2 mt-2 pt-1 border-t border-[#EDEDED]">
                      <span className="text-[11px] text-[#71717A]">
                        Tech: <strong className="text-[#18181B]">{row.assignedTechnician?.name || "Unassigned"}</strong>
                      </span>
                      {!isStorekeeper && !isAccountant && canReassignTech ? (
                        <button
                          type="button"
                          onClick={() => setReassignJob(row)}
                          className="text-[11px] font-bold text-[#0D7A5F] hover:underline"
                        >
                          {row.assignedTechnician ? "Change Tech →" : "+ Assign Tech →"}
                        </button>
                      ) : isStorekeeper && activeTab === "returnable" && canStockReturn ? (
                        <button
                          type="button"
                          onClick={() => setReturnJob(row)}
                          className="text-[11px] font-bold text-blue-700 hover:underline"
                        >
                          Record unused return
                        </button>
                      ) : (
                        <Link
                          href={`/jobs/${row.id}`}
                          className="text-[11px] font-bold text-[#0D7A5F] hover:underline"
                        >
                          Open {isAccountant ? "Financials" : "Details"}
                        </Link>
                      )}
                    </div>
                  </div>
                </div>
              );
            }}
            bulkActions={[
              {
                label: "Export Selected",
                onClick: (ids) => exportJobsCsv(filteredJobs.filter((j: any) => ids.includes(j.id)), `jobs-selected-${new Date().toISOString().slice(0, 10)}.csv`),
              },
            ]}
            emptyMessage={
              isStorekeeper && activeTab === "returnable"
                ? "No unused or returnable stock in the queue. Completed/paused jobs with leftover materials or pending tech returns will appear here."
                : isStorekeeper && activeTab === "pending_materials"
                ? "No pending material requests. New technician inventory requests will show up here for fulfillment."
                : isAccountant
                ? "No completed jobs in this view yet. Completed jobs appear here once field work finishes."
                : "There is no data to show in this view. Try adjusting filters."
            }
            onRefresh={fetchJobs}
          />

          {/* Reassign Technician Drawer */}
          <ReassignTechDrawer
            isOpen={Boolean(reassignJob)}
            onClose={() => setReassignJob(null)}
            job={reassignJob}
            technicians={technicians}
            onAssigned={fetchJobs}
          />

          <RecordStockReturnDrawer
            isOpen={Boolean(returnJob)}
            onClose={() => setReturnJob(null)}
            job={returnJob}
            storekeeperName={`${currentPersona.name} (${currentPersona.designation || "Storekeeper"})`}
            onSuccess={fetchJobs}
          />

          <JobsExportDialog
            isOpen={exportOpen}
            onClose={() => setExportOpen(false)}
            statusOptions={isAccountant ? ACCOUNTANT_STATUS_OPTIONS : ALL_STATUS_OPTIONS}
            initialPreset={
              ["today", "yesterday", "this_week", "last_week", "this_month", "last_month"].includes(selectedDateFilter)
                ? selectedDateFilter
                : selectedDateFilter === "all"
                ? "all"
                : "this_month"
            }
            initialStatuses={selectedStatusFilter ? [selectedStatusFilter] : []}
          />
        </>
      )}
    </div>
  );
}
