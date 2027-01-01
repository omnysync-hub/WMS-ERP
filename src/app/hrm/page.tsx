"use client";

import React, { useEffect, useState, Suspense } from "react";
import Link from "next/link";
import { useSearchParams, useRouter } from "next/navigation";
import PageHeader from "@/components/layout/PageHeader";
import { Count, Dot, Empty, IconChip, Initials, Kpi, look, Meter, Ring, SearchBox, seg, segGroup, Split, Status, StepLine, tab, tabRow, Two, type Tone } from "@/components/ui/Look";
import StatusBadge from "@/components/ui/StatusBadge";
import { useRole } from "@/contexts/RoleContext";
import { cn, formatCurrency, formatDateTime } from "@/lib/utils";
import { formatPktDate, pktDateString } from "@/lib/pktTime";
import { notify } from "@/lib/notify";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import AddEmployeeDrawer from "@/components/drawers/AddEmployeeDrawer";
import LeaveRequestDrawer from "@/components/drawers/LeaveRequestDrawer";
import AddAssetDrawer from "@/components/drawers/AddAssetDrawer";
import AssignAssetDrawer from "@/components/drawers/AssignAssetDrawer";
import NewRequisitionDrawer from "@/components/drawers/NewRequisitionDrawer";
import AddCandidateDrawer from "@/components/drawers/AddCandidateDrawer";
import CreatePayrollDrawer from "@/components/drawers/CreatePayrollDrawer";
import PayrollRunDetailDrawer from "@/components/drawers/PayrollRunDetailDrawer";
import PayslipModal from "@/components/drawers/PayslipModal";
import IssueAdvanceDrawer from "@/components/drawers/IssueAdvanceDrawer";
import GeofenceSitesPanel from "@/components/hrm/GeofenceSitesPanel";
import CompanyOnboardingTab from "@/components/hrm/CompanyOnboardingTab";
import DetailedAttendanceSheet from "@/components/hrm/DetailedAttendanceSheet";
import MonthlyAttendanceRegister from "@/components/hrm/MonthlyAttendanceRegister";
import DevicePunchesPanel from "@/components/hrm/DevicePunchesPanel";
import FinesPanel from "@/components/hrm/FinesPanel";
import ManualAttendancePanel from "@/components/hrm/ManualAttendancePanel";
import EmployeeAttendanceRecordDrawer from "@/components/hrm/EmployeeAttendanceRecordDrawer";
import PayrollSetupPanel from "@/components/hrm/PayrollSetupPanel";
import {
  Users,
  Clock,
  DollarSign,
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  Camera,
  MapPin,
  Plus,
  Play,
  Check,
  CreditCard,
  X,
  FileCheck,
  ChevronRight,
  TrendingDown,
  BarChart3,
  Calendar,
  Info,
  Banknote,
  Wrench,
  Inbox,
  ChevronLeft,
  Package,
  UserCheck,
  LifeBuoy,
  UserPlus,
  FolderTree,
  List,
  Eye,
  ArrowRight,
  Send,
  RotateCcw,
  Sparkles,
  Search,
  Briefcase,
  CalendarDays,
} from "lucide-react";

function HrmPayrollContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const tabParam = searchParams.get("tab");

  const [activeTab, setActiveTab] = useState<
    | "analytics"
    | "company-onboarding"
    | "employees"
    | "leave"
    | "assets"
    | "recruitment"
    | "attendance"
    | "device-punches"
    | "payroll"
    | "advances"
    | "fines"
  >(() => {
    if (
      tabParam &&
      [
        "analytics",
        "company-onboarding",
        "employees",
        "leave",
        "assets",
        "recruitment",
        "attendance",
        "device-punches",
        "payroll",
        "advances",
        "fines",
      ].includes(tabParam)
    ) {
      return tabParam as any;
    }
    return "analytics";
  });

  useEffect(() => {
    if (
      tabParam &&
      [
        "analytics",
        "company-onboarding",
        "employees",
        "leave",
        "assets",
        "recruitment",
        "attendance",
        "device-punches",
        "payroll",
        "advances",
        "fines",
      ].includes(tabParam)
    ) {
      setActiveTab(tabParam as any);
    }
  }, [tabParam]);

  // General data
  const [employees, setEmployees] = useState<any[]>([]);
  const [textPrompt, setTextPrompt] = useState<{ title: string; label: string; placeholder?: string; required?: boolean; confirmLabel: string; value: string; action: (value: string) => void } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{ title: string; message: string; confirmLabel: string; danger?: boolean; action: () => void } | null>(null);
  const [notification, setNotification] = useState("");

  // ---------------------------------------------------------------------------
  // Permission gating — mirrors the HRM APIs so a role only sees the tabs and
  // actions it can actually use (the server still enforces the same keys):
  //   employees / analytics / onboarding : GET /api/hrm/employees + analytics
  //       require hrm.view_employees; mutations require hrm.manage_employees
  //   leave    : approvals require hrm.manage_employees (or being the
  //       requester's reporting manager — checked per row at render time)
  //   assets / recruitment : reads hrm.view_employees, writes hrm.manage_employees
  //   attendance           : /api/attendance requires hrm.attendance
  //   device-punches       : /api/integrations/zkbio requires hrm.attendance
  //   payroll  : reads hrm.payroll OR hrm.payroll_disburse; calculate/approve
  //       require hrm.payroll; disburse requires hrm.payroll_disburse
  //   advances : /api/hrm/advances requires hrm.advances
  // ---------------------------------------------------------------------------
  const { activeUser, hasPermission } = useRole();
  const canViewEmployees =
    hasPermission("hrm.view_employees") || hasPermission("hrm.manage_employees");
  const canManageEmployees = hasPermission("hrm.manage_employees");
  const canPayroll = hasPermission("hrm.payroll");
  const canDisbursePayroll = hasPermission("hrm.payroll_disburse");
  const canAdvances = hasPermission("hrm.advances");
  const canAttendance = hasPermission("hrm.attendance");
  const canDevicePunches = canAttendance; // hrm.attendance (manager + custom roles), not role names

  type HrmTabKey =
    | "analytics"
    | "company-onboarding"
    | "employees"
    | "leave"
    | "assets"
    | "recruitment"
    | "attendance"
    | "device-punches"
    | "payroll"
    | "advances"
    | "fines";

  const tabAccess: Record<HrmTabKey, boolean> = {
    analytics: canViewEmployees,
    "company-onboarding": canViewEmployees,
    employees: canViewEmployees,
    leave: canViewEmployees,
    assets: canViewEmployees,
    recruitment: canViewEmployees,
    attendance: canAttendance,
    "device-punches": canDevicePunches,
    payroll: canPayroll || canDisbursePayroll,
    advances: canAdvances,
    fines: canAdvances || canPayroll,
  };
  const visibleTabs = (Object.keys(tabAccess) as HrmTabKey[]).filter((t) => tabAccess[t]);

  // If the requested tab is not available to this role, land on the first
  // tab the role can actually use.
  useEffect(() => {
    if (visibleTabs.length > 0 && !tabAccess[activeTab as HrmTabKey]) {
      setActiveTab(visibleTabs[0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, visibleTabs.join(",")]);

  // Cash/bank accounts for the payroll disburse picker: the configured
  // accounts (/api/accounting-config financialAccounts — readable by any
  // signed-in role), falling back to the accounts cashbook view.
  const [cashBankAccounts, setCashBankAccounts] = useState<
    Array<{ code: string; name: string; isDefault?: boolean }>
  >([]);
  const [mappedPayrollAccountCode, setMappedPayrollAccountCode] = useState<string>("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let list: Array<{ code: string; name: string; isDefault?: boolean }> = [];
      try {
        const res = await fetch("/api/accounting-config");
        if (res.ok) {
          const data = await res.json();
          list = (data.financialAccounts || [])
            .filter((fa: any) => fa.isActive !== false && fa.ledgerAccount?.code)
            .map((fa: any) => ({
              code: fa.ledgerAccount.code,
              name: fa.name || fa.ledgerAccount.name,
              isDefault: Boolean(fa.isDefault),
            }));
        }
      } catch {
        // fall through to the cashbook view
      }
      if (list.length === 0 && hasPermission("accounts.financial_reports")) {
        try {
          const res = await fetch("/api/accounts?view=cashbook");
          if (res.ok) {
            const data = await res.json();
            list = (data.cashAccounts || []).map((a: any) => ({ code: a.code, name: a.name }));
          }
        } catch {
          // the picker keeps its "mapped account" default option only
        }
      }
      if (!cancelled && list.length > 0) setCashBankAccounts(list);
    })();
    (async () => {
      // Best effort: the account mapped for payroll disbursement
      // (payroll_net_disbursing) becomes the picker's pre-selection. The
      // mappings view needs accounts access, so failure just leaves the
      // picker's explicit "mapped account" default in place.
      if (!hasPermission("accounts.financial_reports")) return;
      try {
        const res = await fetch("/api/accounts?view=account_mappings");
        if (!res.ok) return;
        const data = await res.json();
        const mapping = (data.mappings || []).find(
          (m: any) => m.transactionType === "payroll_net_disbursing"
        );
        if (!cancelled && mapping?.accountCode) {
          setMappedPayrollAccountCode(mapping.accountCode);
        }
      } catch {
        // ignore — server resolves the mapping when no code is sent
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Payroll disburse dialog state (replaces the old free-text prompt())
  const [disburseTarget, setDisburseTarget] = useState<{ runId: string; period?: string } | null>(null);
  const [disburseAccountCode, setDisburseAccountCode] = useState<string>("");
  const [isDisbursing, setIsDisbursing] = useState(false);

  // Tab: Analytics
  const [analytics, setAnalytics] = useState<any>(null);

  // Tab: Employees
  const [employeeSubTab, setEmployeeSubTab] = useState<"all" | "technicians" | "office" | "on_leave">("all");
  const [employeeSearchTerm, setEmployeeSearchTerm] = useState("");
  const [isOrgChartOpen, setIsOrgChartOpen] = useState(false);
  const [orgTree, setOrgTree] = useState<any[]>([]);
  const [showAddEmployeeDrawer, setShowAddEmployeeDrawer] = useState(false);

  // Tab: Leave Management
  const [leaveSubTab, setLeaveSubTab] = useState<"pending" | "all" | "holidays">("pending");
  const [leaveRequests, setLeaveRequests] = useState<any[]>([]);
  const [leaveTypes, setLeaveTypes] = useState<any[]>([]);
  const [holidays, setHolidays] = useState<any[]>([]);
  const [showLeaveDrawer, setShowLeaveDrawer] = useState(false);
  const [showHrLeaveDrawer, setShowHrLeaveDrawer] = useState(false);

  // Tab: Asset Management
  const [assetSubTab, setAssetSubTab] = useState<"All" | "Assigned" | "In Storage" | "Under Repair">("All");
  const [assets, setAssets] = useState<any[]>([]);
  const [showAddAssetDrawer, setShowAddAssetDrawer] = useState(false);
  const [assignTargetAsset, setAssignTargetAsset] = useState<any>(null);

  // Tab: Recruitment (ATS)
  const [atsView, setAtsView] = useState<"pipeline" | "requisitions">("pipeline");
  const [candidates, setCandidates] = useState<any[]>([]);
  const [requisitions, setRequisitions] = useState<any[]>([]);
  const [showNewRequisitionDrawer, setShowNewRequisitionDrawer] = useState(false);
  const [showAddCandidateDrawer, setShowAddCandidateDrawer] = useState(false);
  const [candidateDefaultStage, setCandidateDefaultStage] = useState("Applied");
  const [candidateSearch, setCandidateSearch] = useState("");
  const [selectedRequisitionFilter, setSelectedRequisitionFilter] = useState("all");
  const [onboardCandidate, setOnboardCandidate] = useState<any>(null);

  // Existing Attendance States
  const [attendanceViewMode, setAttendanceViewMode] = useState<"sheet" | "register" | "manual" | "sites" | "logs">("sheet");
  const [attendanceRecordOpen, setAttendanceRecordOpen] = useState(false);
  const [attendanceLogs, setAttendanceLogs] = useState<any[]>([]);
  const [attendanceSubTab, setAttendanceSubTab] = useState<"all" | "flagged">("all");
  const [flaggedCount, setFlaggedCount] = useState(0);
  const [resolveTargetLog, setResolveTargetLog] = useState<any>(null);

  // Escape closes the page-level modals (resolve-flag, disburse) — same
  // close affordances as every other HRM modal: ×, backdrop, Escape.
  useEffect(() => {
    if (!resolveTargetLog && !disburseTarget) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (resolveTargetLog) setResolveTargetLog(null);
      else if (disburseTarget) setDisburseTarget(null);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [resolveTargetLog, disburseTarget]);
  const [resolutionNotes, setResolutionNotes] = useState("");
  const [isResolving, setIsResolving] = useState(false);
  const [zones, setZones] = useState<any[]>([]);

  // Existing Payroll States
  const [payrollRuns, setPayrollRuns] = useState<any[]>([]);
  const [payrollSubTab, setPayrollSubTab] = useState<"cycles" | "setup">("cycles");
  const [showCreatePayrollDrawer, setShowCreatePayrollDrawer] = useState(false);
  const [selectedPayrollRunForDetail, setSelectedPayrollRunForDetail] = useState<any>(null);
  const [selectedPayslipForModal, setSelectedPayslipForModal] = useState<any>(null);
  const [showAdvanceModal, setShowAdvanceModal] = useState(false);
  const [advances, setAdvances] = useState<any[]>([]);
  const [advanceEmpId, setAdvanceEmpId] = useState("");
  const [employeePage, setEmployeePage] = useState(0);
  const [showFinesHelp, setShowFinesHelp] = useState(false);

  async function loadData() {
    if (!tabAccess[activeTab as HrmTabKey]) return;
    try {
      if (activeTab === "analytics") {
        const res = await fetch("/api/hrm/analytics");
        const data = await res.json();
        if (data.analytics) setAnalytics(data.analytics);
      } else if (activeTab === "employees") {
        const [empRes, treeRes] = await Promise.all([
          fetch(`/api/hrm/employees?tab=${employeeSubTab}`),
          fetch(`/api/hrm/employees?hierarchy=true`),
        ]);
        const empData = await empRes.json();
        const treeData = await treeRes.json();
        if (empData.employees) setEmployees(empData.employees);
        if (treeData.hierarchy) setOrgTree(treeData.hierarchy);
      } else if (activeTab === "leave") {
        const res = await fetch("/api/hrm/leave");
        const data = await res.json();
        if (data.requests) setLeaveRequests(data.requests);
        if (data.leaveTypes) setLeaveTypes(data.leaveTypes);
        if (data.holidays) setHolidays(data.holidays);
        // Also ensure employees are loaded for drawer
        const empRes = await fetch("/api/hrm/employees");
        const empData = await empRes.json();
        if (empData.employees) setEmployees(empData.employees);
      } else if (activeTab === "assets") {
        const res = await fetch("/api/hrm/assets?status=All");
        const data = await res.json();
        if (data.assets) setAssets(data.assets);
        const empRes = await fetch("/api/hrm/employees");
        const empData = await empRes.json();
        if (empData.employees) setEmployees(empData.employees);
      } else if (activeTab === "recruitment") {
        const res = await fetch("/api/hrm/recruitment");
        const data = await res.json();
        if (data.candidates) setCandidates(data.candidates);
        if (data.requisitions) setRequisitions(data.requisitions);
      } else if (activeTab === "attendance") {
        const url = `/api/attendance${attendanceSubTab === "flagged" ? "?flagged=true" : ""}`;
        const res = await fetch(url);
        const data = await res.json();
        if (data.logs) setAttendanceLogs(data.logs);
        if (data.flaggedCount !== undefined) setFlaggedCount(data.flaggedCount);
        if (data.employees) {
          setEmployees(data.employees);
        }
        if (data.zones) {
          setZones(data.zones);
        }
      } else if (activeTab === "payroll") {
        const res = await fetch("/api/hrm/payroll");
        const data = await res.json();
        if (data.runs) setPayrollRuns(data.runs);
        if (data.employees) setEmployees(data.employees);
      } else if (activeTab === "advances") {
        const res = await fetch("/api/hrm/advances");
        const data = await res.json();
        if (data.advances) setAdvances(data.advances);
        if (data.employees) setEmployees(data.employees);
      }
    } catch (e) {
      console.error("HRM data fetch failed", e);
    }
  }

  useEffect(() => {
    loadData();
  }, [activeTab, employeeSubTab, leaveSubTab, assetSubTab, atsView, attendanceSubTab]);

  useEffect(() => setEmployeePage(0), [employeeSubTab, employeeSearchTerm]);

  // Leave approval / rejection
  const handleApproveLeave = async (requestId: string) => {
    try {
      const res = await fetch("/api/hrm/leave", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "approve",
          requestId,
        }),
      });
      if (res.ok) {
        setNotification("Leave request approved and balance deducted.");
        notify.success("Leave request approved and balance deducted.");
        loadData();
      } else {
        const data = await res.json().catch(() => ({}));
        notify.error(data.error || "Failed to approve leave request");
      }
    } catch (e: any) {
      notify.error(e.message);
    }
  };

  const handleRejectLeave = (requestId: string) => {
    setTextPrompt({
      title: "Reject leave request",
      label: "Reason for rejection *",
      required: true,
      confirmLabel: "Reject leave",
      value: "",
      action: (reason) => void executeRejectLeave(requestId, reason),
    });
  };

  const executeRejectLeave = async (requestId: string, reason: string) => {
    try {
      const res = await fetch("/api/hrm/leave", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "reject",
          requestId,
          reason,
        }),
      });
      if (res.ok) {
        setNotification("Leave request rejected.");
        notify.success("Leave request rejected.");
        loadData();
      } else {
        const data = await res.json().catch(() => ({}));
        notify.error(data.error || "Failed to reject leave request");
      }
    } catch (e: any) {
      notify.error(e.message);
    }
  };

  // Asset return
  const handleReturnAsset = async (assetId: string) => {
    if (!canManageEmployees) {
      setNotification("You don't have permission to manage assets (hrm.manage_employees required).");
      notify.error("You don't have permission to manage assets (hrm.manage_employees required).");
      return;
    }
    setTextPrompt({
      title: "Return asset to store",
      label: "Return condition notes",
      placeholder: "e.g. good condition, cleaned, tested",
      confirmLabel: "Record return",
      value: "",
      action: (notes) => void executeReturnAsset(assetId, notes),
    });
  };

  const executeReturnAsset = async (assetId: string, notes: string) => {
    try {
      const res = await fetch("/api/hrm/assets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "return",
          assetId,
          conditionNotes: notes || undefined,
        }),
      });
      if (res.ok) {
        setNotification("Asset returned to store inventory.");
        notify.success("Asset returned to store inventory.");
        loadData();
      } else {
        const data = await res.json().catch(() => ({}));
        notify.error(data.error || "Failed to record asset return");
      }
    } catch (e: any) {
      notify.error(e.message);
    }
  };

  // Approve Requisition
  const handleApproveRequisition = async (reqId: string) => {
    if (!canManageEmployees) {
      setNotification("You don't have permission to manage recruitment (hrm.manage_employees required).");
      notify.error("You don't have permission to manage recruitment (hrm.manage_employees required).");
      return;
    }
    try {
      const res = await fetch("/api/hrm/recruitment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "approve_requisition",
          requisitionId: reqId,
        }),
      });
      if (res.ok) {
        setNotification("Requisition approved and opened for hiring.");
        notify.success("Requisition approved and opened for hiring.");
        loadData();
      } else {
        const data = await res.json().catch(() => ({}));
        notify.error(data.error || "Failed to approve requisition");
      }
    } catch (e: any) {
      notify.error(e.message);
    }
  };

  // Move candidate stage
  const handleUpdateCandidateStage = async (candidateId: string, newStage: string) => {
    if (!canManageEmployees) {
      setNotification("You don't have permission to manage recruitment (hrm.manage_employees required).");
      notify.error("You don't have permission to manage recruitment (hrm.manage_employees required).");
      return;
    }
    try {
      const res = await fetch("/api/hrm/recruitment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_stage",
          candidateId,
          stage: newStage,
        }),
      });
      if (res.ok) {
        setCandidates((prev) =>
          prev.map((c) => (c.id === candidateId ? { ...c, stage: newStage } : c))
        );
        setNotification(`Candidate advanced to ${newStage}.`);
        notify.success(`Candidate advanced to ${newStage}.`);
      } else {
        const data = await res.json().catch(() => ({}));
        notify.error(data.error || "Failed to update candidate stage");
      }
    } catch (e: any) {
      notify.error(e.message || "Failed to update candidate stage");
    }
  };

  // Handle Resolving / Dismissing Flagged Attendance Entries
  const handleResolveFlag = async (action: "approve" | "dismiss") => {
    if (!resolveTargetLog) return;
    try {
      setIsResolving(true);
      const res = await fetch("/api/attendance", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          logId: resolveTargetLog.id,
          action,
          notes: resolutionNotes,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        setNotification(data.message || `Flag ${action}d successfully.`);
        notify.success(data.message || `Flag ${action}d successfully.`);
        setResolveTargetLog(null);
        setResolutionNotes("");
        loadData();
      } else {
        notify.error(data.error || data.message || "Failed to resolve flag");
      }
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setIsResolving(false);
    }
  };

  // Handle Payroll Approval
  const handleApprovePayroll = async (runId: string) => {
    if (!canPayroll) {
      setNotification("You don't have permission to approve payroll (hrm.payroll required).");
      notify.error("You don't have permission to approve payroll (hrm.payroll required).");
      return;
    }
    try {
      const res = await fetch("/api/hrm/payroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "approve",
          runId,
        }),
      });
      if (!res.ok) throw new Error((await res.json()).error);
      setNotification("Payroll approved: salaries posted to Salaries Payable (WHT and EOBI booked). Ready for payment.");
      notify.success("Payroll approved: salaries posted to Salaries Payable (WHT and EOBI booked). Ready for payment.");
      setSelectedPayrollRunForDetail((prev: any) =>
        prev?.id === runId ? { ...prev, status: "Approved" } : prev
      );
      loadData();
    } catch (e: any) {
      notify.error(e.message);
    }
  };

  // Handle Payroll Payout — opens the disburse dialog with a real cash/bank
  // account picker (previously a free-text prompt() for the account code).
  const handleDisbursePayroll = (runId: string) => {
    if (!canDisbursePayroll) {
      setNotification("You don't have permission to disburse payroll (hrm.payroll_disburse required).");
      notify.error("You don't have permission to disburse payroll (hrm.payroll_disburse required).");
      return;
    }
    const run = payrollRuns.find((r) => r.id === runId) || selectedPayrollRunForDetail;
    // Pre-select the account mapped for payroll disbursement when it is one
    // of the configured cash/bank accounts; otherwise leave the explicit
    // "mapped account" default selected (server resolves the mapping).
    setDisburseAccountCode(
      mappedPayrollAccountCode && cashBankAccounts.some((a) => a.code === mappedPayrollAccountCode)
        ? mappedPayrollAccountCode
        : ""
    );
    setDisburseTarget({ runId, period: run?.period });
  };

  const handleConfirmDisbursePayroll = async () => {
    if (!disburseTarget) return;
    try {
      setIsDisbursing(true);
      const res = await fetch("/api/hrm/payroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "disburse",
          runId: disburseTarget.runId,
          ...(disburseAccountCode ? { paidFromAccountCode: disburseAccountCode } : {}),
        }),
      });
      if (!res.ok) throw new Error((await res.json()).error);
      setNotification("Payroll paid: Salaries Payable cleared against bank / cash.");
      notify.success("Payroll paid: Salaries Payable cleared against bank / cash.");
      setSelectedPayrollRunForDetail((prev: any) =>
        prev?.id === disburseTarget.runId ? { ...prev, status: "Paid" } : prev
      );
      setDisburseTarget(null);
      loadData();
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setIsDisbursing(false);
    }
  };

  // Handle Discarding Draft Payroll
  const handleDeleteDraftPayroll = async (runId: string) => {
    if (!canPayroll) {
      setNotification("You don't have permission to discard payroll drafts (hrm.payroll required).");
      notify.error("You don't have permission to discard payroll drafts (hrm.payroll required).");
      return;
    }
    setPendingConfirm({
      title: "Discard this draft payroll cycle?",
      message: "The draft and its computed lines are deleted. This cannot be undone.",
      confirmLabel: "Discard draft",
      danger: true,
      action: () => void executeDeleteDraftPayroll(runId),
    });
  };

  const executeDeleteDraftPayroll = async (runId: string) => {
    try {
      const res = await fetch("/api/hrm/payroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_draft",
          runId,
        }),
      });
      if (!res.ok) throw new Error((await res.json()).error);
      setNotification("Draft payroll cycle discarded.");
      notify.success("Draft payroll cycle discarded.");
      if (selectedPayrollRunForDetail?.id === runId) {
        setSelectedPayrollRunForDetail(null);
      }
      loadData();
    } catch (e: any) {
      notify.error(e.message || "Failed to delete draft");
    }
  };

  const tabTitles: Record<string, { label: string; title: string; subtitle: string }> = {
    analytics: {
      label: "HR Dashboard",
      title: "Human Resources & Workforce Overview",
      subtitle: "Executive KPI widgets, department headcounts, live shifts, and workforce metrics",
    },
    "company-onboarding": {
      label: "Company Onboarding",
      title: "Company & HR Onboarding",
      subtitle: "Company details used on every document",
    },
    employees: {
      label: "Employees",
      title: "Employees",
      subtitle: "Records, departments, pay grades and who reports to whom",
    },
    leave: {
      label: "Leave Management",
      title: "Leave",
      subtitle: "Requests, leave balance and holidays",
    },
    assets: {
      label: "Assets Register",
      title: "Company Assets",
      subtitle: "Vehicles, tools and laptops, and who has them",
    },
    recruitment: {
      label: "Recruitment (ATS)",
      title: "Recruitment",
      subtitle: "Open roles and each candidate’s stage",
    },
    attendance: {
      label: "Attendance & Face",
      title: "Attendance",
      subtitle: "Face check, site zones and punch records",
    },
    "device-punches": {
      label: "Device Punches",
      title: "Biometric Device Punches & Employee Mapping",
      subtitle: "Review punches imported from the ZKBio / Zlink attendance machines and map device employee codes to ERP employees",
    },
    payroll: {
      label: "Payroll Runs",
      title: "Payroll",
      subtitle: "Salaries, deductions and payslips",
    },
    advances: {
      label: "Advances",
      title: "Salary Advances",
      subtitle: "Money given early, taken back from salary",
    },
    fines: {
      label: "Fines",
      title: "Staff Fines",
      subtitle: "Taken from the next salary by itself",
    },
  };

  const filteredEmployees = employees.filter((emp) => {
    if (!employeeSearchTerm.trim()) return true;
    const q = employeeSearchTerm.toLowerCase().trim();
    return (
      (emp.name && emp.name.toLowerCase().includes(q)) ||
      (emp.designation && emp.designation.toLowerCase().includes(q)) ||
      (emp.role && emp.role.toLowerCase().includes(q)) ||
      (emp.department && emp.department.toLowerCase().includes(q)) ||
      (emp.phone && emp.phone.toLowerCase().includes(q)) ||
      (emp.email && emp.email.toLowerCase().includes(q)) ||
      (emp.reportingManager?.name && emp.reportingManager.name.toLowerCase().includes(q)) ||
      (emp.status && emp.status.toLowerCase().includes(q))
    );
  });

  const currentTabInfo = tabTitles[activeTab] || tabTitles.analytics;

  // No HRM tab is available to this role — show a clean access notice
  // instead of an empty shell whose every action would be denied.
  if (visibleTabs.length === 0) {
    return (
      <div className="space-y-6 max-w-7xl mx-auto pb-12">
        <PageHeader
          breadcrumbs={[{ label: "HRM & Workforce" }]}
          title="Human Resources & Workforce"
          subtitle="Employee records, attendance, payroll, and advances"
        />
        <div className="bg-white border border-[#E4E4E7] rounded-xl p-10 text-center space-y-3 shadow-xs">
          <div className="w-12 h-12 rounded-full bg-zinc-100 flex items-center justify-center mx-auto text-zinc-400">
            <ShieldCheck className="w-6 h-6" />
          </div>
          <h3 className="text-sm font-bold text-[#18181B]">No HRM access for your role</h3>
          <p className="text-xs text-[#71717A] max-w-md mx-auto">
            Your account doesn&apos;t hold any HRM permissions (employee records, attendance,
            payroll, or advances), so there is nothing to show here. If you need access, ask an
            administrator to grant the relevant HRM permissions to your role.
          </p>
        </div>
      </div>
    );
  }

  const pendingHr =
    (analytics?.pendingActions?.pendingLeavesCount || 0) +
    (analytics?.pendingActions?.pendingAdvancesCount || 0) +
    (analytics?.probationEndingSoon?.length || 0);

  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-12">
      <ConfirmDialog
        open={!!pendingConfirm}
        title={pendingConfirm?.title || ""}
        message={pendingConfirm?.message || ""}
        confirmLabel={pendingConfirm?.confirmLabel || "Confirm"}
        danger={!!pendingConfirm?.danger}
        onCancel={() => setPendingConfirm(null)}
        onConfirm={() => { const a = pendingConfirm?.action; setPendingConfirm(null); void a?.(); }}
      />
      {textPrompt && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label={textPrompt.title}>
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl">
            <h3 className="text-sm font-bold text-[#18181B]">{textPrompt.title}</h3>
            <label className="mt-4 block text-xs font-semibold text-[#52525B]">
              {textPrompt.label}
              <input
                autoFocus
                value={textPrompt.value}
                onChange={(e) => setTextPrompt({ ...textPrompt, value: e.target.value })}
                placeholder={textPrompt.placeholder}
                className="mt-1 w-full rounded-lg border border-[#D4D4D8] px-3 py-2 text-sm"
              />
            </label>
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setTextPrompt(null)} className="h-9 rounded-lg border border-[#D4D4D8] px-4 text-xs font-bold">Cancel</button>
              <button
                type="button"
                onClick={() => {
                  if (textPrompt.required && !textPrompt.value.trim()) return notify.warning("Please enter a reason.");
                  const a = textPrompt.action;
                  const v = textPrompt.value.trim();
                  setTextPrompt(null);
                  a(v);
                }}
                className="h-9 rounded-lg bg-[#0D7A5F] px-4 text-xs font-bold text-white"
              >
                {textPrompt.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Page Header */}
      <PageHeader
        clean={activeTab !== "device-punches"}
        breadcrumbs={activeTab !== "device-punches" ? [] : [{ label: "HRM & Workforce" }, { label: currentTabInfo.label }]}
        title={activeTab === "analytics" ? "Human Resources" : currentTabInfo.title}
        subtitle={activeTab === "analytics" ? undefined : currentTabInfo.subtitle}
        actions={
          activeTab === "analytics" ? (
            <>
              <button type="button" onClick={() => setShowLeaveDrawer(true)} className={look.btn}><Calendar className="h-4 w-4" /> Log Leave</button>
              {canManageEmployees && <button type="button" onClick={() => setShowAddAssetDrawer(true)} className={look.btn}><Package className="h-4 w-4" /> Issue Asset</button>}
              {canManageEmployees && <button type="button" onClick={() => setShowNewRequisitionDrawer(true)} className={look.btn}><Briefcase className="h-4 w-4" /> Post Requisition</button>}
              {canAttendance && <button type="button" onClick={() => setActiveTab("attendance")} className={look.btn}><Clock className="h-4 w-4" /> Live Terminal</button>}
              {canManageEmployees && <button type="button" onClick={() => setShowAddEmployeeDrawer(true)} className={look.primary}><Plus className="h-4 w-4" /> Add Employee</button>}
            </>
          ) : activeTab === "employees" && canManageEmployees ? (
            <button type="button" onClick={() => setShowAddEmployeeDrawer(true)} className={look.primary}><Plus className="h-4 w-4" /> Add Employee</button>
          ) : activeTab === "leave" ? (
            <>
              <button type="button" onClick={() => setShowLeaveDrawer(true)} className={look.btn}><Calendar className="h-4 w-4" /> Apply for Leave</button>
              {canManageEmployees && <button type="button" onClick={() => setShowHrLeaveDrawer(true)} className={look.primary}><Plus className="h-4 w-4" /> Add Leave for Employee</button>}
            </>
          ) : activeTab === "assets" && canManageEmployees ? (
            <button type="button" onClick={() => setShowAddAssetDrawer(true)} className={look.primary}><Plus className="h-4 w-4" /> Register Asset</button>
          ) : activeTab === "recruitment" && canManageEmployees ? (
            <>
              <button type="button" onClick={() => setShowNewRequisitionDrawer(true)} className={look.btn}><Plus className="h-4 w-4" /> Raise Requisition</button>
              <button type="button" onClick={() => { setCandidateDefaultStage("Applied"); setShowAddCandidateDrawer(true); }} className={look.primary}><UserPlus className="h-4 w-4" /> Add Candidate</button>
            </>
          ) : activeTab === "attendance" ? (
            <button type="button" onClick={() => setAttendanceViewMode("manual")} className={look.primary}><Plus className="h-4 w-4" /> Manual Attendance</button>
          ) : activeTab === "payroll" && canPayroll ? (
            <button type="button" onClick={() => setShowCreatePayrollDrawer(true)} className={look.primary}><Play className="h-4 w-4" /> Generate Monthly Draft</button>
          ) : activeTab === "fines" ? (
            <button type="button" aria-expanded={showFinesHelp} onClick={() => setShowFinesHelp((v) => !v)} className={look.btn}><Info className="h-4 w-4" /> How fines work</button>
          ) : activeTab === "advances" && canAdvances ? (
            <button
              type="button"
              onClick={() => {
                if (employees.length > 0 && !advanceEmpId) setAdvanceEmpId(employees[0].id);
                setShowAdvanceModal(true);
              }}
              className={look.primary}
            >
              <Plus className="h-4 w-4" /> Issue Staff Advance
            </button>
          ) : undefined
        }
      />

      {notification && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium rounded-lg flex items-center justify-between">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            {notification}
          </span>
          <button onClick={() => setNotification("")} className="font-bold">
            ✕
          </button>
        </div>
      )}

      {activeTab === "company-onboarding" && <CompanyOnboardingTab />}

      {activeTab === "device-punches" && <DevicePunchesPanel />}

      {/* ========================================================================= */}
      {/* TAB 1: HR ANALYTICS DASHBOARD (ROLE-AWARE KPI WIDGETS)                     */}
      {/* ========================================================================= */}
      {activeTab === "analytics" && (
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Kpi
              label="Active staff"
              title="Including people on leave"
              value={analytics ? analytics.headcount?.total || 0 : "\u2026"}
              visual={analytics && <Split className="max-w-28" label="Working and on leave" parts={[{ value: analytics.headcount?.active || 0, tone: "green" }, { value: analytics.headcount?.onLeave || 0, tone: "amber" }]} />}
              note={analytics ? `${analytics.headcount?.active || 0} working, ${analytics.headcount?.onLeave || 0} on leave, turnover ${analytics.turnoverRate || 0}%` : "Loading"}
              onClick={() => setActiveTab("employees")}
            />
            <Kpi
              label="Attendance today"
              value={analytics ? analytics.attendance?.present || 0 : "\u2026"}
              unit="present"
              visual={analytics && <Ring size={44} label="Attendance today" value={analytics.attendance?.rate || 0} />}
              note={analytics ? `${analytics.attendance?.absent || 0} absent, ${analytics.attendance?.geofenceVerifiedCount || 0} GPS punches` : "Loading"}
              onClick={() => setActiveTab("attendance")}
            />
            <Kpi
              label="Monthly wages"
              title={analytics?.payroll?.latest?.period || "Current month"}
              value={analytics ? formatCurrency(analytics.payroll?.monthlyWageLiability || 0) : "\u2026"}
              note={analytics ? `Active advances ${formatCurrency(analytics.payroll?.activeAdvancesTotal || 0)}` : "Loading"}
              onClick={() => setActiveTab("payroll")}
            />
            <Kpi
              label="Assets & recruitment"
              value={analytics ? analytics.assets?.assigned || 0 : "\u2026"}
              unit={`/ ${analytics?.assets?.total || 0} assets`}
              visual={analytics?.assets?.total > 0 && <Ring size={44} tone="blue" label="Assets handed to staff" value={((analytics.assets.assigned || 0) / analytics.assets.total) * 100} />}
              note={analytics ? `${analytics.assets?.inStorage || 0} in store, ${analytics.openRequisitions || 0} roles, ${analytics.pendingGrievances || 0} tickets` : "Loading"}
              onClick={() => setActiveTab("assets")}
            />
          </div>

          {/* 3. Operational Hub: Pending HR Approvals vs Live Shift Geofence Terminal */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 [&>*]:!self-stretch">
            {/* Left: Action Required & Pending Approvals Hub (Col span 7) */}
            <div className="lg:col-span-7 self-start bg-white p-5 rounded-[14px] border border-[#E9EAEE] space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className={look.title}>Pending HR approvals</h3>
                  <p className={look.sub}>Leave, salary advances and probation reviews</p>
                </div>
                {pendingHr > 0 && <Count tone="amber">{pendingHr} waiting</Count>}
              </div>

              {/* Pending Items List */}
              <div className="space-y-3">
                {/* 1. Pending Leaves */}
                {analytics?.pendingActions?.pendingLeaves && analytics.pendingActions.pendingLeaves.length > 0 ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[13px] font-semibold text-[#18181B]">
                      <span className="flex items-center gap-1.5">
                        <Calendar className="w-3.5 h-3.5 text-[#8A5200]" />
                        <span>Pending Leave Requests ({analytics.pendingActions.pendingLeavesCount})</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setActiveTab("leave")}
                        className="text-[13px] font-medium text-[#0B6B53] hover:underline"
                      >
                        Review all leaves
                      </button>
                    </div>
                    {analytics.pendingActions.pendingLeaves.map((lv: any) => (
                      <div
                        key={lv.id}
                        className="flex items-center justify-between p-2.5 bg-white hover:bg-[#FAFBFB] rounded-lg border border-[#E9EAEE] text-[13px] transition"
                      >
                        <div>
                          <span className="font-medium text-[#18181B]">{lv.employee?.name || "Employee"}</span>
                          <span className="text-[#63636B] text-[13px] ml-2">
                            {lv.employee?.department}, {lv.leaveType?.name || "Leave"} ({lv.daysCount} days)
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveTab("leave")}
                          className={look.btn}
                        >
                          Review Request
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}

                {/* 2. Pending Salary Advances */}
                {analytics?.pendingActions?.pendingAdvances && analytics.pendingActions.pendingAdvances.length > 0 ? (
                  <div className="space-y-1.5 pt-2 border-t border-[#F4F4F5]">
                    <div className="flex items-center justify-between text-[13px] font-semibold text-[#18181B]">
                      <span className="flex items-center gap-1.5">
                        <DollarSign className="w-3.5 h-3.5 text-purple-600" />
                        <span>Salary Advance Requests ({analytics.pendingActions.pendingAdvancesCount})</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setActiveTab("advances")}
                        className="text-[13px] font-medium text-[#0B6B53] hover:underline"
                      >
                        Open Advance Portal
                      </button>
                    </div>
                    {analytics.pendingActions.pendingAdvances.map((adv: any) => (
                      <div
                        key={adv.id}
                        className="flex items-center justify-between p-2.5 bg-white hover:bg-[#FAFBFB] rounded-lg border border-[#E9EAEE] text-[13px] transition"
                      >
                        <div>
                          <span className="font-medium text-[#18181B]">{adv.employee?.name || "Employee"}</span>
                          <span className="text-[#63636B] text-[13px] ml-2 tabular-nums">
                            Requested: {formatCurrency(adv.amount)}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveTab("advances")}
                          className={look.btn}
                        >
                          Authorize
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}

                {/* 3. Probation Ending Soon */}
                {analytics?.probationEndingSoon && analytics.probationEndingSoon.length > 0 ? (
                  <div className="space-y-1.5 pt-2 border-t border-[#F4F4F5]">
                    <div className="flex items-center justify-between text-[13px] font-semibold text-[#18181B]">
                      <span className="flex items-center gap-1.5">
                        <UserCheck className="w-3.5 h-3.5 text-[#8A5200]" />
                        <span>Probation Expiring Within 30 Days ({analytics.probationEndingSoon.length})</span>
                      </span>
                      <span className="text-[13px] text-[#8A5200] tabular-nums font-semibold">Evaluation Due</span>
                    </div>
                    {analytics.probationEndingSoon.slice(0, 3).map((emp: any) => (
                      <Link
                        key={emp.id}
                        href={`/hrm/employees/${emp.id}`}
                        className="flex items-center justify-between p-2.5 bg-[#FBFBFC] hover:bg-zinc-100 rounded-lg border border-[#E9EAEE] text-[13px] transition"
                      >
                        <div>
                          <span className="font-medium text-[#18181B]">{emp.name}</span>
                          <span className="text-[#63636B] text-[13px] ml-2">
                            {emp.designation}, {emp.department}
                          </span>
                        </div>
                        <span className="text-[13px] tabular-nums text-amber-800 font-medium bg-amber-50 px-2 py-0.5 rounded border border-[#E9EAEE]">
                          Due {formatDateTime(emp.probationEndDate)}
                        </span>
                      </Link>
                    ))}
                  </div>
                ) : null}

                {/* All clear state if none of the above */}
                {(!analytics?.pendingActions?.pendingLeaves || analytics.pendingActions.pendingLeaves.length === 0) &&
                  (!analytics?.pendingActions?.pendingAdvances || analytics.pendingActions.pendingAdvances.length === 0) &&
                  (!analytics?.probationEndingSoon || analytics.probationEndingSoon.length === 0) && (
                    <Empty icon={<CheckCircle2 className="!text-[#0D9A75]" />} title={analytics ? "All clear" : "Loading"}>{analytics && "Leave, advances and probation reviews are up to date."}</Empty>
                  )}
              </div>
            </div>

            <section className={`${look.panel} px-5 py-4 lg:col-span-5`}>
              <div className="flex items-center justify-between gap-3">
                <h3 className={look.title}>Live attendance</h3>
                <span className={look.sub}>{analytics?.attendance?.present || 0} of {analytics?.headcount?.active || 0} checked in</span>
              </div>
              <div className="py-4 text-center">
                <Ring size={140} stroke={16} label="Present now" value={analytics?.attendance?.rate || 0}>
                  <span className="block text-2xl font-semibold leading-7 tabular-nums text-[#18181B]">{analytics?.attendance?.rate || 0}%</span>
                  <span className="block text-[13px] text-[#63636B]">present</span>
                </Ring>
                <div className="mt-4 flex flex-wrap justify-center gap-x-4 gap-y-1">
                  <Dot tone="green">Present {analytics?.attendance?.present || 0}</Dot>
                  <Dot tone="amber">On leave {analytics?.attendance?.onLeave || 0}</Dot>
                  <Dot>Absent {analytics?.attendance?.absent || 0}</Dot>
                </div>
              </div>
              <div className="flex items-center gap-3 rounded-[10px] border border-[#CFE7DE] bg-[#F1F9F6] px-3.5 py-2.5">
                <MapPin className="h-4 w-4 shrink-0 text-[#0D7A5F]" aria-hidden />
                <p className="text-[13px] text-[#52525B]"><span className="font-medium text-[#18181B]">{analytics?.attendance?.geofenceVerifiedCount || 0} punches</span> verified inside the work area</p>
              </div>
              <button type="button" onClick={() => setActiveTab("attendance")} className={`${look.btn} mt-3 w-full`}><Clock className="h-4 w-4" /> Open attendance and log a punch</button>
            </section>
          </div>

          {/* 4. Bottom 3-Column Grid: Departments, Assets & Calendar */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 [&>*]:!self-stretch">
            {/* Column 1: Headcount by Department */}
            <div className="self-start bg-white p-5 rounded-[14px] border border-[#E9EAEE] space-y-3">
              <div className="flex items-center justify-between ">
                <h3 className={look.title}>Staff by department</h3>
                <button
                  type="button"
                  onClick={() => setActiveTab("employees")}
                  className="text-[13px] font-medium text-[#0B6B53] hover:underline"
                >
                  Directory
                </button>
              </div>
              <div className="space-y-2.5">
                {analytics?.headcount?.byDepartment && analytics.headcount.byDepartment.length > 0 ? (
                  analytics.headcount.byDepartment.map((d: any) => {
                    const total = analytics?.headcount?.total || 1;
                    const pct = Math.round((d.count / total) * 100);
                    return (
                      <div key={d.department} className="space-y-1">
                        <div className="flex items-center justify-between text-[13px]">
                          <span className="font-semibold text-[#18181B]">{d.department || "Unassigned"}</span>
                          <span className="tabular-nums text-[#52525B]">
                            {d.count} staff <span className="text-[#63636B] font-normal text-[13px]">({pct}%)</span>
                          </span>
                        </div>
                        <Meter value={pct} label={`${d.department || "Unassigned"} staff`} />
                      </div>
                    );
                  })
                ) : (
                  <p className="text-[13px] text-[#63636B] py-3 text-center">No departments configured yet.</p>
                )}
              </div>
            </div>

            {/* Column 2: Equipment & Assets Deployed */}
            <div className="self-start bg-white p-5 rounded-[14px] border border-[#E9EAEE] space-y-3">
              <div className="flex items-center justify-between ">
                <h3 className={look.title}>Equipment & assets</h3>
                <button
                  type="button"
                  onClick={() => setActiveTab("assets")}
                  className="text-[13px] font-medium text-[#0B6B53] hover:underline"
                >
                  View All
                </button>
              </div>
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2 text-center">
                  <div className="p-3 bg-white rounded-lg border border-[#E9EAEE]">
                    <span className="text-xl font-medium tabular-nums text-[#18181B] block">
                      {analytics?.assets?.assigned || 0}
                    </span>
                    <span className="text-[13px] text-blue-700 font-semibold">With staff</span>
                  </div>
                  <div className="p-3 bg-[#F9FAFB] rounded-lg border border-[#E9EAEE]">
                    <span className="text-xl font-medium tabular-nums text-[#18181B] block">
                      {analytics?.assets?.inStorage || 0}
                    </span>
                    <span className="text-[13px] text-[#63636B] font-semibold">In store</span>
                  </div>
                </div>
                {canManageEmployees && (
                <button
                  type="button"
                  onClick={() => setShowAddAssetDrawer(true)}
                  className={`${look.btn} w-full`}
                >
                  <Plus className="w-3.5 h-3.5 text-[#0D7A5F]" />
                  <span>Register New Asset</span>
                </button>
                )}
              </div>
            </div>

            {/* Column 3: Upcoming Holidays & Recent Joiners */}
            <div className="self-start bg-white p-5 rounded-[14px] border border-[#E9EAEE] space-y-3">
              <div className="flex items-center justify-between ">
                <h3 className={look.title}>Holidays & recent joiners</h3>
              </div>
              <div className="space-y-2">
                {/* Upcoming Holidays */}
                {analytics?.upcomingHolidays && analytics.upcomingHolidays.length > 0 ? (
                  analytics.upcomingHolidays.map((h: any) => (
                    <div
                      key={h.id}
                      className="flex items-center justify-between p-2 bg-white rounded-lg border border-[#E9EAEE] text-[13px]"
                    >
                      <span className="font-semibold text-[#18181B]">{h.name}</span>
                      <span className="text-[13px] tabular-nums text-emerald-800 font-medium bg-white px-2 py-0.5 rounded border border-[#E9EAEE]">
                        {formatDateTime(h.date)}
                      </span>
                    </div>
                  ))
                ) : (
                  <p className="text-[13px] text-[#63636B]">No upcoming holidays scheduled this month.</p>
                )}

                {/* Recent Joiners */}
                {analytics?.recentJoiners && analytics.recentJoiners.length > 0 && (
                  <div className="pt-2 border-t border-[#F4F4F5] space-y-1">
                    <span className="text-[13px] font-medium text-[#63636B] block">
                      Recent Joiners
                    </span>
                    {analytics.recentJoiners.slice(0, 2).map((emp: any) => (
                      <Link
                        key={emp.id}
                        href={`/hrm/employees/${emp.id}`}
                        className="flex items-center justify-between text-[13px] py-1 hover:text-[#0D7A5F] transition"
                      >
                        <span className="font-semibold truncate">{emp.name}</span>
                        <span className="text-[13px] text-[#63636B] shrink-0 tabular-nums">
                          Joined {formatDateTime(emp.joinDate)}
                        </span>
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: EMPLOYEES TABLE & ORG CHART VIEW                                   */}
      {/* ========================================================================= */}
      {activeTab === "employees" && (() => {
        const PER_PAGE = 20;
        const pages = Math.max(1, Math.ceil(filteredEmployees.length / PER_PAGE));
        const page = Math.min(employeePage, pages - 1);
        const shown = filteredEmployees.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
        return (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className={segGroup} role="group" aria-label="Which employees">
              {(["all", "technicians", "office", "on_leave"] as const).map((st) => (
                <button key={st} type="button" aria-pressed={employeeSubTab === st} onClick={() => setEmployeeSubTab(st)} className={seg(employeeSubTab === st)}>
                  {st === "on_leave" ? "On leave" : st[0].toUpperCase() + st.slice(1)}
                  {employeeSubTab === st && <span className="tabular-nums text-[#63636B]">{employees.length}</span>}
                </button>
              ))}
            </div>
            <div className="flex w-full items-center gap-2 sm:w-auto">
              <SearchBox value={employeeSearchTerm} onChange={setEmployeeSearchTerm} placeholder="Name, role, department, phone" className="flex-1 sm:w-72" />
              <button type="button" onClick={() => setIsOrgChartOpen(!isOrgChartOpen)} className={look.btn}>
                {isOrgChartOpen ? <List className="h-4 w-4" /> : <FolderTree className="h-4 w-4" />}
                {isOrgChartOpen ? "Show list" : "Org chart"}
              </button>
            </div>
          </div>

          {isOrgChartOpen ? (
            <div className={cn(look.panel, "p-5")}>
              <h2 className={look.title}>Who reports to whom</h2>
              <div className="mt-4 space-y-3">
                {orgTree.length === 0 && <p className={look.sub}>Nobody has a manager set yet.</p>}
                {orgTree.map((rootNode: any) => (
                  <div key={rootNode.id} className="rounded-xl border border-[#E9EAEE] p-4">
                    <div className="flex items-center justify-between gap-3">
                      <span className="flex min-w-0 items-center gap-3">
                        <Initials name={rootNode.name} />
                        <Two main={<Link href={`/hrm/employees/${rootNode.id}`} className={look.link}>{rootNode.name}</Link>} sub={`${rootNode.designation || rootNode.role}, ${rootNode.department}`} />
                      </span>
                      <Status status={rootNode.status} />
                    </div>
                    {rootNode.directReports?.length > 0 && (
                      <ul className="ml-4 mt-3 border-l-2 border-[#CFE6DE] pl-4">
                        {rootNode.directReports.map((dr: any) => (
                          <li key={dr.id} className="flex items-center justify-between gap-3 border-t border-[#F0F1F4] py-2 first:border-0">
                            <Two main={<Link href={`/hrm/employees/${dr.id}`} className={look.link}>{dr.name}</Link>} sub={dr.designation || dr.role} />
                            <Status status={dr.status} />
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className={cn(look.panel, "overflow-hidden")}>
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead><tr><th className={look.th}>Employee</th><th className={look.th}>Department</th><th className={look.th}>Reports to</th><th className={look.th}>Status</th><th className={look.th}><span className="sr-only">Open</span></th></tr></thead>
                  <tbody>
                    {shown.map((emp) => (
                      <tr key={emp.id} className={look.row}>
                        <td className={look.td}>
                          <span className="flex items-center gap-3">
                            <Initials name={emp.name} />
                            <Two main={<Link href={`/hrm/employees/${emp.id}`} className="hover:text-[#0B6B53] hover:underline">{emp.name}</Link>} sub={[emp.designation || emp.role, emp.phone].filter(Boolean).join(", ")} />
                          </span>
                        </td>
                        <td className={look.td}>{emp.department}</td>
                        <td className={look.td}>{emp.reportingManager ? emp.reportingManager.name : <span className="text-[#63636B]">Not set</span>}</td>
                        <td className={look.td}><Status status={emp.status} /></td>
                        <td className={cn(look.td, "text-right")}><Link href={`/hrm/employees/${emp.id}`} aria-label={`Profile of ${emp.name}`} className={look.btn}>Profile</Link></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {filteredEmployees.length === 0 && (
                <Empty icon={<Users />} title="No employees found">
                  {employeeSearchTerm ? (
                    <>
                      <p>Nothing matches &ldquo;{employeeSearchTerm}&rdquo;.</p>
                      <button type="button" onClick={() => setEmployeeSearchTerm("")} className={cn(look.btn, "mt-3")}>Clear search</button>
                    </>
                  ) : "No employees in this group."}
                </Empty>
              )}
              {pages > 1 && (
                <div className="flex items-center justify-between gap-3 border-t border-[#F0F1F4] px-5 py-3">
                  <span className={look.sub}>{page * PER_PAGE + 1} to {Math.min((page + 1) * PER_PAGE, filteredEmployees.length)} of {filteredEmployees.length}</span>
                  <span className="flex gap-2">
                    <button type="button" disabled={page === 0} onClick={() => setEmployeePage(page - 1)} className={look.btn}>Previous</button>
                    <button type="button" disabled={page >= pages - 1} onClick={() => setEmployeePage(page + 1)} className={look.btn}>Next</button>
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
        );
      })()}

      {/* ========================================================================= */}
      {/* TAB 3: LEAVE MANAGEMENT (REQUESTS, APPROVALS, BALANCES & HOLIDAYS)         */}
      {/* ========================================================================= */}
      {activeTab === "leave" && (() => {
        const today = pktDateString();
        const dayOf = (d: any) => pktDateString(new Date(d));
        const pending = leaveRequests.filter((r) => r.status === "Pending");
        const away = new Set(leaveRequests.filter((r) => r.status === "Approved" && dayOf(r.startDate) <= today && dayOf(r.endDate) >= today).map((r) => r.employeeId || r.employee?.id));
        const awayNames = employees.filter((e) => away.has(e.id)).map((e) => e.name);
        const nextHoliday = [...holidays].filter((h) => dayOf(h.date) >= today).sort((a, b) => +new Date(a.date) - +new Date(b.date))[0];
        const shown = leaveSubTab === "pending" ? pending : leaveRequests;
        return (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <Kpi label="Waiting for an answer" value={pending.length} note={pending.length ? "Requests to approve" : "Nothing waiting"} visual={<IconChip tone={pending.length ? "amber" : "green"}><Inbox /></IconChip>} onClick={() => setLeaveSubTab("pending")} />
            <Kpi label="On leave today" value={away.size} unit={employees.length ? `of ${employees.length}` : undefined} note={<span title={awayNames.join(", ")}>{away.size ? awayNames.slice(0, 2).join(", ") + (away.size > 2 ? ` and ${away.size - 2} more` : "") || "Approved leave" : "Everyone is available"}</span>} visual={<Ring value={employees.length ? (away.size / employees.length) * 100 : 0} size={36} stroke={5} tone="blue" label="On leave today" />} />
            <Kpi label="Next holiday" value={<span className="block max-w-[14rem] truncate" title={nextHoliday?.name}>{nextHoliday ? nextHoliday.name : "\u2014"}</span>} note={nextHoliday ? formatPktDate(nextHoliday.date) : "None added yet"} visual={<IconChip tone="blue"><CalendarDays /></IconChip>} onClick={() => setLeaveSubTab("holidays")} />
          </div>

          <div className={tabRow}>
            <button type="button" onClick={() => setLeaveSubTab("pending")} className={tab(leaveSubTab === "pending")}>Waiting <Count tone={pending.length ? "amber" : "grey"}>{pending.length}</Count></button>
            <button type="button" onClick={() => setLeaveSubTab("all")} className={tab(leaveSubTab === "all")}>All requests <Count>{leaveRequests.length}</Count></button>
            <button type="button" onClick={() => setLeaveSubTab("holidays")} className={tab(leaveSubTab === "holidays")}>Company holidays <Count>{holidays.length}</Count></button>
          </div>

          {leaveSubTab === "holidays" ? (
            <div className={cn(look.panel, "overflow-hidden")}>
              {holidays.length === 0 ? <Empty icon={<CalendarDays />} title="No holidays yet">Add them in Company Onboarding.</Empty> : (
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead><tr><th className={look.th}>Holiday</th><th className={look.th}>Date</th><th className={look.th}>Note</th></tr></thead>
                    <tbody>
                      {holidays.map((h) => (
                        <tr key={h.id} className={cn(look.row, dayOf(h.date) < today && "text-[#63636B]")}>
                          <td className={cn(look.td, "font-medium")}>{h.name}</td>
                          <td className={cn(look.td, "whitespace-nowrap")}>{formatPktDate(h.date)}</td>
                          <td className={look.td}>{h.description || "\u2014"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : (
            <div className={cn(look.panel, "overflow-hidden")}>
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead><tr><th className={look.th}>Employee</th><th className={look.th}>Leave type</th><th className={look.th}>Dates</th><th className={look.th}>Reason</th><th className={look.th}>Status</th><th className={look.th}><span className="sr-only">Answer</span></th></tr></thead>
                  <tbody>
                    {shown.map((req) => (
                      <tr key={req.id} className={look.row}>
                        <td className={look.td}><span className="flex items-center gap-3"><Initials name={req.employee?.name} /><Two main={req.employee?.name} sub={req.employee?.designation || undefined} /></span></td>
                        <td className={look.td}>{req.leaveType?.name}</td>
                        <td className={cn(look.td, "whitespace-nowrap")}><Two main={dayOf(req.startDate) === dayOf(req.endDate) ? formatPktDate(req.startDate) : `${formatPktDate(req.startDate)} to ${formatPktDate(req.endDate)}`} sub={`${req.daysCount} working day${Number(req.daysCount) === 1 ? "" : "s"}`} /></td>
                        <td className={cn(look.td, "min-w-40 max-w-xs")}><span className="line-clamp-2" title={req.reason}>{req.reason}</span></td>
                        <td className={look.td}>
                          <Status status={req.status} />
                          {Number(req.unpaidDays || req.overEntitlementDays || 0) > 0 && (
                            <span className="block text-[13px] text-[#8A5200]" title="Days beyond the leave allowed (unpaid)">{Number(req.unpaidDays || req.overEntitlementDays)} days over, unpaid</span>
                          )}
                        </td>
                        <td className={cn(look.td, "text-right")}>
                          {req.status === "Pending" && (canManageEmployees || req.employee?.reportingManagerId === activeUser?.id) ? (
                            <span className="inline-flex gap-2">
                              <button type="button" onClick={() => handleRejectLeave(req.id)} className={look.btn}>Reject</button>
                              <button type="button" onClick={() => handleApproveLeave(req.id)} className={look.primary}>Approve</button>
                            </span>
                          ) : (
                            <span className={look.sub}>{req.status === "Pending" ? "Waiting for HR or their manager" : req.approvedBy ? `By ${req.approvedBy}` : "Done"}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {shown.length === 0 && <Empty icon={<Calendar />} title={leaveSubTab === "pending" ? "Nothing to approve" : "No leave requests yet"}>New leave requests from the app and office show here.</Empty>}
            </div>
          )}
        </div>
        );
      })()}

      {/* ========================================================================= */}
      {/* TAB 4: ASSETS MANAGEMENT REGISTER                                         */}
      {/* ========================================================================= */}
      {activeTab === "assets" && (() => {
        const n = (s: string) => assets.filter((a) => a.status === s).length;
        const withStaff = n("Assigned"), inStore = n("In Storage"), repair = n("Under Repair");
        const shown = assetSubTab === "All" ? assets : assets.filter((a) => a.status === assetSubTab);
        const words: Record<string, [string, Tone]> = { Assigned: ["With staff", "blue"], "In Storage": ["In store", "green"], "Under Repair": ["Under repair", "amber"] };
        return (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Kpi label="All assets" value={assets.length} note="Registered items" visual={<Split className="max-w-28" label={`${withStaff} with staff, ${inStore} in store, ${repair} under repair`} parts={[{ value: withStaff, tone: "blue" }, { value: inStore, tone: "green" }, { value: repair, tone: "amber" }]} />} onClick={() => setAssetSubTab("All")} />
            <Kpi label="With staff" value={withStaff} note="Handed over" visual={<IconChip tone="blue"><UserCheck /></IconChip>} onClick={() => setAssetSubTab("Assigned")} />
            <Kpi label="In store" value={inStore} note="Ready to give out" visual={<IconChip tone="green"><Package /></IconChip>} onClick={() => setAssetSubTab("In Storage")} />
            <Kpi label="Under repair" value={repair} note={repair ? "Not usable now" : "None"} visual={<IconChip tone={repair ? "amber" : "grey"}><Wrench /></IconChip>} onClick={() => setAssetSubTab("Under Repair")} />
          </div>

          <div className={segGroup} role="group" aria-label="Which assets">
            {(["All", "Assigned", "In Storage", "Under Repair"] as const).map((st) => (
              <button key={st} type="button" aria-pressed={assetSubTab === st} onClick={() => setAssetSubTab(st)} className={seg(assetSubTab === st)}>{words[st]?.[0] || "All"}</button>
            ))}
          </div>

          <div className={cn(look.panel, "overflow-hidden")}>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead><tr><th className={look.th}>Asset</th><th className={look.th}>Category</th><th className={look.th}>Who has it</th><th className={look.th}>Status</th><th className={look.th}><span className="sr-only">Hand over</span></th></tr></thead>
                <tbody>
                  {shown.map((ast) => {
                    const holder = ast.status === "Assigned" ? ast.assignments?.[0]?.employee : null;
                    const [word, tone] = words[ast.status] || [ast.status, "grey" as Tone];
                    return (
                      <tr key={ast.id} className={look.row}>
                        <td className={look.td}><Two main={ast.name} sub={[ast.tag, ast.registrationNo && `Reg. ${ast.registrationNo}`].filter(Boolean).join(", ")} /></td>
                        <td className={look.td}>{ast.category}</td>
                        <td className={look.td}>{holder ? <span className="flex items-center gap-2"><Initials name={holder.name} size={26} /><Link href={`/hrm/employees/${holder.id}`} className={look.link}>{holder.name}</Link></span> : "Warehouse"}</td>
                        <td className={look.td}><Dot tone={tone} className="whitespace-nowrap">{word}</Dot></td>
                        <td className={cn(look.td, "text-right")}>
                          {!canManageEmployees ? null : ast.status === "Assigned" ? (
                            <button type="button" onClick={() => handleReturnAsset(ast.id)} className={look.btn}><RotateCcw className="h-4 w-4" /> Return Asset</button>
                          ) : (
                            <button type="button" onClick={() => setAssignTargetAsset(ast)} className={look.primary}><UserCheck className="h-4 w-4" /> Assign Staff</button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {shown.length === 0 && <Empty icon={<Package />} title={assets.length ? "None here" : "No assets yet"}>{assets.length ? "No asset has this status." : "Register vehicles, tools and laptops to know who has them."}</Empty>}
          </div>
        </div>
        );
      })()}

      {/* ========================================================================= */}
      {/* TAB 5: RECRUITMENT / ATS (KANBAN PIPELINE & REQUISITIONS)                  */}
      {/* ========================================================================= */}
      {activeTab === "recruitment" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className={segGroup} role="group" aria-label="Candidates or open roles">
              <button type="button" aria-pressed={atsView === "pipeline"} onClick={() => setAtsView("pipeline")} className={seg(atsView === "pipeline")}>Candidates <span className="tabular-nums text-[#63636B]">{candidates.length}</span></button>
              <button type="button" aria-pressed={atsView === "requisitions"} onClick={() => setAtsView("requisitions")} className={seg(atsView === "requisitions")}>Open roles <span className="tabular-nums text-[#63636B]">{requisitions.length}</span></button>
            </div>
            {atsView === "pipeline" && (
              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                <select aria-label="Role" value={selectedRequisitionFilter} onChange={(e) => setSelectedRequisitionFilter(e.target.value)} className={cn(look.input, "!h-9 flex-1 sm:w-52 sm:flex-none")}>
                  <option value="all">All roles</option>
                  {requisitions.map((req) => <option key={req.id} value={req.id}>{req.role} ({req.requisitionNumber})</option>)}
                </select>
                <SearchBox value={candidateSearch} onChange={setCandidateSearch} placeholder="Candidate, phone, email" className="flex-1 sm:w-60" />
              </div>
            )}
          </div>

          {atsView === "requisitions" ? (
            <div className={cn(look.panel, "overflow-hidden")}>
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead><tr><th className={look.th}>Role</th><th className={look.th}>Department</th><th className={cn(look.th, "!text-right")}>People needed</th><th className={look.th}>Candidates</th><th className={look.th}>Why</th><th className={look.th}>Status</th><th className={look.th}><span className="sr-only">Next step</span></th></tr></thead>
                  <tbody>
                    {requisitions.map((req) => {
                      const count = candidates.filter((c) => c.requisitionId === req.id).length;
                      return (
                        <tr key={req.id} className={look.row}>
                          <td className={look.td}><Two main={req.role} sub={req.requisitionNumber} /></td>
                          <td className={look.td}>{req.department}</td>
                          <td className={cn(look.td, "text-right tabular-nums")}>{req.headcount}</td>
                          <td className={look.td}><button type="button" onClick={() => { setSelectedRequisitionFilter(req.id); setAtsView("pipeline"); }} className={cn(look.link, "whitespace-nowrap")}>{count} candidate{count === 1 ? "" : "s"}</button></td>
                          <td className={cn(look.td, "min-w-40 max-w-xs")}><span className="line-clamp-2" title={req.reason}>{req.reason}</span></td>
                          <td className={look.td}><Status status={req.status} />{req.status !== "Draft" && req.approvedBy && <span className="block text-[13px] text-[#63636B]">By {req.approvedBy}</span>}</td>
                          <td className={cn(look.td, "text-right")}>
                            {req.status === "Draft" && canManageEmployees ? (
                              <button type="button" onClick={() => handleApproveRequisition(req.id)} className={look.primary}>Approve</button>
                            ) : req.status === "Draft" ? (
                              <span className={look.sub}>Waiting for HR</span>
                            ) : (
                              <button type="button" onClick={() => { setSelectedRequisitionFilter(req.id); setCandidateDefaultStage("Applied"); setShowAddCandidateDrawer(true); }} className={look.btn}><Plus className="h-4 w-4" /> Add Candidate</button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {requisitions.length === 0 && <Empty icon={<Briefcase />} title="No open roles yet">Raise a requisition to start hiring.</Empty>}
            </div>
          ) : (
            /* Kanban Pipeline Board */
            (() => {
              const q = candidateSearch.toLowerCase().trim();
              const filteredCandidates = candidates.filter((c) => {
                const matchesReq =
                  selectedRequisitionFilter === "all" || c.requisitionId === selectedRequisitionFilter;
                const matchesSearch =
                  !q ||
                  c.name?.toLowerCase().includes(q) ||
                  c.phone?.toLowerCase().includes(q) ||
                  c.email?.toLowerCase().includes(q) ||
                  c.requisition?.role?.toLowerCase().includes(q);
                return matchesReq && matchesSearch;
              });

              const stages = ["Applied", "Screening", "Interview", "Offer", "Hired"] as const;

              return (
                <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2 lg:grid-cols-5">
                  {stages.map((stage) => {
                    const stageCandidates = filteredCandidates.filter((c) => c.stage === stage);
                    return (
                      <section key={stage} aria-label={`${stage}: ${stageCandidates.length}`} className="min-w-0 rounded-[14px] border border-[#E9EAEE] bg-[#FBFBFC] p-3 lg:min-h-[320px]">
                        <span aria-hidden className={cn("block h-1.5 rounded-full", stage === "Applied" ? "bg-[#4A80F0]" : stage === "Screening" ? "bg-[#8B6FE8]" : stage === "Interview" ? "bg-[#E59A1C]" : "bg-[#0D9A75]")} />
                        <div className="mt-2.5 flex h-8 items-center justify-between">
                          <span className="flex items-center gap-2 text-sm font-medium text-[#18181B]">{stage} <Count>{stageCandidates.length}</Count></span>
                          {canManageEmployees && (
                            <button type="button" onClick={() => { setCandidateDefaultStage(stage); setShowAddCandidateDrawer(true); }} aria-label={`Add candidate to ${stage}`} title={`Add candidate to ${stage}`} className="grid h-8 w-8 place-items-center rounded-lg text-[#63636B] transition hover:bg-[#ECEDF1] hover:text-[#18181B] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"><Plus className="h-4 w-4" /></button>
                          )}
                        </div>
                        <div>
                          <div className="mt-2 space-y-2.5">
                            {stageCandidates.length === 0 ? (
                              <p className="py-6 text-center text-[13px] text-[#63636B] lg:py-12">No candidates</p>
                            ) : (
                              stageCandidates.map((cand) => (
                                <div
                                  key={cand.id}
                                  className="space-y-2 rounded-xl border border-[#E9EAEE] bg-white p-3"
                                >
                                  <div className="flex items-start justify-between gap-1">
                                    <div>
                                      <Link
                                        href={`/hrm/recruitment/candidates/${cand.id}`}
                                        className="text-sm font-medium text-[#18181B] hover:text-[#0B6B53] hover:underline"
                                      >
                                        {cand.name}
                                      </Link>
                                      <p className="text-[13px] text-[#63636B]">
                                        {cand.requisition?.role || "General Applicant"}
                                      </p>
                                    </div>
                                    <span className="shrink-0 rounded-full bg-[#F1F2F5] px-2 py-px text-xs text-[#52525B]">
                                      {cand.requisition?.department || "HR"}
                                    </span>
                                  </div>

                                  <div className="space-y-0.5 text-[13px] text-[#63636B]">
                                    <p>{cand.phone}</p>
                                    {cand.email && <p className="truncate" title={cand.email}>{cand.email}</p>}
                                    {cand.notes && (
                                      <p className="line-clamp-2" title={cand.notes}>
                                        &ldquo;{cand.notes}&rdquo;
                                      </p>
                                    )}
                                  </div>

                                  {/* ATS Stage Transition Actions (mutations require hrm.manage_employees) */}
                                  {canManageEmployees && (
                                  <div className="space-y-1.5 border-t border-[#F0F1F4] pt-2">
                                    {stage === "Applied" && (
                                      <button
                                        onClick={() => handleUpdateCandidateStage(cand.id, "Screening")}
                                        className="inline-flex min-h-9 w-full items-center justify-center gap-1 rounded-lg border border-[#DFE1E6] bg-white px-2 text-[13px] font-medium text-[#27272A] transition hover:bg-[#F6F7F8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                                      >
                                        Move to Screening →
                                      </button>
                                    )}

                                    {stage === "Screening" && (
                                      <div className="grid gap-1.5">
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Applied")}
                                          className="inline-flex min-h-9 w-full items-center justify-center gap-1 rounded-lg border border-[#DFE1E6] bg-white px-2 text-[13px] font-medium text-[#27272A] transition hover:bg-[#F6F7F8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                                        >
                                          ← Applied
                                        </button>
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Interview")}
                                          className="inline-flex min-h-9 w-full items-center justify-center gap-1 rounded-lg border border-[#DFE1E6] bg-white px-2 text-[13px] font-medium text-[#27272A] transition hover:bg-[#F6F7F8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                                        >
                                          Interview →
                                        </button>
                                      </div>
                                    )}

                                    {stage === "Interview" && (
                                      <div className="grid gap-1.5">
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Screening")}
                                          className="inline-flex min-h-9 w-full items-center justify-center gap-1 rounded-lg border border-[#DFE1E6] bg-white px-2 text-[13px] font-medium text-[#27272A] transition hover:bg-[#F6F7F8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                                        >
                                          ← Screening
                                        </button>
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Offer")}
                                          className="inline-flex min-h-9 w-full items-center justify-center gap-1 rounded-lg border border-[#DFE1E6] bg-white px-2 text-[13px] font-medium text-[#27272A] transition hover:bg-[#F6F7F8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                                        >
                                          Offer →
                                        </button>
                                      </div>
                                    )}

                                    {stage === "Offer" && (
                                      <div className="grid gap-1.5">
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Interview")}
                                          className="inline-flex min-h-9 w-full items-center justify-center gap-1 rounded-lg border border-[#DFE1E6] bg-white px-2 text-[13px] font-medium text-[#27272A] transition hover:bg-[#F6F7F8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                                        >
                                          ← Interview
                                        </button>
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Hired")}
                                          className="inline-flex min-h-9 w-full items-center justify-center gap-1 rounded-lg bg-[#0D7A5F] px-2 text-[13px] font-semibold text-white transition hover:bg-[#0A624C] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F] focus-visible:ring-offset-2"
                                        >
                                          Mark Hired
                                        </button>
                                      </div>
                                    )}

                                    {stage === "Hired" && (
                                      <div className="space-y-1.5">
                                        <button
                                          onClick={() => {
                                            setOnboardCandidate({
                                              name: cand.name,
                                              phone: cand.phone,
                                              email: cand.email || "",
                                              role: cand.requisition?.role?.toLowerCase().includes("tech")
                                                ? "technician"
                                                : "sales",
                                              department: cand.requisition?.department || "Operations",
                                              designation: cand.requisition?.role || "Staff",
                                              salary: "6000",
                                            });
                                            setShowAddEmployeeDrawer(true);
                                          }}
                                          className="inline-flex min-h-9 w-full items-center justify-center gap-1 rounded-lg bg-[#0D7A5F] px-2 text-[13px] font-semibold text-white transition hover:bg-[#0A624C] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F] focus-visible:ring-offset-2"
                                        >
                                          <UserPlus className="h-4 w-4" />
                                          Onboard as Employee
                                        </button>
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Offer")}
                                          className="w-full py-1.5 text-center text-[13px] text-[#63636B] hover:text-[#18181B] hover:underline"
                                        >
                                          ← Revert to Offer
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                  )}
                                </div>
                              ))
                            )}
                          </div>
                        </div>

                      </section>
                    );
                  })}
                </div>
              );
            })()
          )}
        </div>
      )}



      {/* ========================================================================= */}
      {/* TAB 7: ATTENDANCE & BIOMETRICS & GEOFENCE REVIEW                         */}
      {/* ========================================================================= */}
      {activeTab === "attendance" && (
        <div className="space-y-4">
          <div className={tabRow}>
            <button type="button" onClick={() => setAttendanceViewMode("sheet")} className={tab(attendanceViewMode === "sheet")}>Daily sheet</button>
            <button type="button" onClick={() => setAttendanceViewMode("register")} className={tab(attendanceViewMode === "register")}>Monthly register</button>
            <button type="button" onClick={() => setAttendanceRecordOpen(true)} className={tab(attendanceRecordOpen)}>Employee record</button>
            <button type="button" onClick={() => setAttendanceViewMode("sites")} className={tab(attendanceViewMode === "sites")}>Site zones <Count>{zones.length}</Count></button>
            <button type="button" onClick={() => setAttendanceViewMode("logs")} className={tab(attendanceViewMode === "logs")}>Raw punches {flaggedCount > 0 && <Count tone="amber">{flaggedCount}</Count>}</button>
            {attendanceViewMode === "manual" && <button type="button" className={tab(true)}>Manual attendance</button>}
          </div>

          <EmployeeAttendanceRecordDrawer
            isOpen={attendanceRecordOpen}
            onClose={() => setAttendanceRecordOpen(false)}
          />

          {attendanceViewMode === "sheet" && <DetailedAttendanceSheet />}

          {attendanceViewMode === "register" && <MonthlyAttendanceRegister />}

          {attendanceViewMode === "manual" && <ManualAttendancePanel />}

          {attendanceViewMode === "sites" && (
            <GeofenceSitesPanel
              employees={employees}
              onZonesChanged={(list) => {
                setZones(list.filter((z) => z.isActive));
              }}
            />
          )}

          {attendanceViewMode === "logs" && (
            <div className="space-y-3">
              <div className={segGroup} role="group" aria-label="Which punches">
                <button type="button" aria-pressed={attendanceSubTab === "all"} onClick={() => setAttendanceSubTab("all")} className={seg(attendanceSubTab === "all")}>All punches</button>
                <button type="button" aria-pressed={attendanceSubTab === "flagged"} onClick={() => setAttendanceSubTab("flagged")} className={seg(attendanceSubTab === "flagged")}>To check {flaggedCount > 0 && <Count tone="amber">{flaggedCount}</Count>}</button>
              </div>
              {attendanceSubTab === "flagged" && <p className={look.sub}>Marked by the system: outside the site zone, moved too fast between punches, or a PIN used after the face check failed.</p>}
              <div className={cn(look.panel, "overflow-hidden")}>
                <div className="max-h-[560px] overflow-auto">
                  <table className="w-full">
                    <thead className="sticky top-0 z-10">
                      <tr>
                        <th className={look.th}>Person</th><th className={look.th}>Time</th><th className={look.th}>Site</th>
                        {attendanceSubTab === "flagged" ? <th className={look.th}>Why it was marked</th> : <><th className={look.th}>Face</th><th className={look.th}>Real person</th><th className={look.th}>Zone</th><th className={look.th}>Result</th></>}
                        <th className={look.th}><span className="sr-only">Check</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {attendanceLogs.map((lg) => (
                        <tr key={lg.id} className={look.row}>
                          <td className={look.td}><Two main={lg.employee?.name} sub={<>{lg.employee?.role || lg.employee?.designation}{lg.source === "manual" ? <span className="text-[#8A5200]">, entered by {lg.createdBy || "HR"}</span> : lg.source === "machine" ? ", from machine" : ""}</>} /></td>
                          <td className={cn(look.td, "whitespace-nowrap")}>{formatDateTime(lg.timestamp)}</td>
                          <td className={look.td}>{lg.source === "manual" ? <span className="text-[#63636B]">Entered by HR, no GPS</span> : <Two main={lg.geofenceZone?.name || "Nearest zone"} sub={lg.lat != null ? `${Number(lg.lat).toFixed(4)}, ${Number(lg.lng).toFixed(4)}` : undefined} />}</td>
                          {attendanceSubTab === "flagged" ? (
                            <td className={cn(look.td, "min-w-52 max-w-sm")}>{lg.flagReason || "Marked by the system"}</td>
                          ) : (
                            <>
                              <td className={cn(look.td, "tabular-nums")}>{lg.source === "manual" || lg.faceMatchScore == null ? "\u2014" : lg.faceMatchScore > 1 ? `${Number(lg.faceMatchScore).toFixed(1)}%` : `${(Number(lg.faceMatchScore) * 100).toFixed(1)}%`}</td>
                              <td className={cn(look.td, "tabular-nums")}>{lg.livenessScore != null ? `${(Number(lg.livenessScore) * 100).toFixed(0)}%` : "\u2014"}</td>
                              <td className={look.td}>{lg.source === "manual" ? <Dot tone="amber">Manual</Dot> : <Dot tone={lg.withinGeofence ? "green" : "red"}>{lg.withinGeofence ? "Inside" : "Outside"}</Dot>}</td>
                              <td className={look.td}><Dot tone={lg.flaggedForReview ? "amber" : lg.result === "pass" ? "green" : "red"}>{lg.flaggedForReview ? "To check" : lg.result === "pass" ? "Pass" : lg.result ? lg.result[0].toUpperCase() + lg.result.slice(1) : "\u2014"}</Dot></td>
                            </>
                          )}
                          <td className={cn(look.td, "text-right")}>{(attendanceSubTab === "flagged" || lg.flaggedForReview) && <button type="button" onClick={() => setResolveTargetLog(lg)} className={look.btn}>Check</button>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {attendanceLogs.length === 0 && <Empty icon={<Clock />} title={attendanceSubTab === "flagged" ? "Nothing to check" : "No punches yet"}>{attendanceSubTab === "flagged" ? "Every punch is inside its site zone." : "Punches from the app and the machines show here."}</Empty>}
              </div>
            </div>
          )}

          {/* Resolve Flagged Attendance Modal */}
          {resolveTargetLog && (
            <div
              className="fixed inset-0 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4 z-50"
              role="dialog"
              aria-modal="true"
              onClick={(e) => {
                if (e.target === e.currentTarget) setResolveTargetLog(null);
              }}
            >
              <div className="bg-white rounded-2xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-6 shadow-2xl space-y-4 border border-[#E4E4E7]">
                <div className="flex items-center justify-between border-b border-[#E4E4E7] pb-3">
                  <div className="flex items-center gap-2">
                    <AlertCircle className="w-5 h-5 text-amber-600" />
                    <h3 className="font-bold text-sm text-[#18181B]">Resolve Attendance Flag</h3>
                  </div>
                  <button
                    onClick={() => setResolveTargetLog(null)}
                    className="text-[#71717A] hover:text-[#18181B]"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                <div className="bg-[#F8FAFC] border border-[#E2E8F0] p-3 rounded-lg text-xs space-y-1.5">
                  <div className="flex justify-between">
                    <span className="text-[#71717A]">Employee:</span>
                    <span className="font-semibold text-[#18181B]">{resolveTargetLog.employee?.name}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#71717A]">Time:</span>
                    <span className="font-mono text-[#18181B]">{formatDateTime(resolveTargetLog.timestamp)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#71717A]">GPS Coordinates:</span>
                    <span className="font-mono text-[#18181B]">{resolveTargetLog.lat}, {resolveTargetLog.lng}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#71717A]">Device ID:</span>
                    <span className="font-mono text-[#18181B]">{resolveTargetLog.deviceId || "N/A"}</span>
                  </div>
                  <div className="pt-1 border-t border-[#E2E8F0]">
                    <span className="text-[#71717A] block mb-0.5">Flag Reason:</span>
                    <span className="text-amber-900 font-semibold">{resolveTargetLog.flagReason}</span>
                  </div>
                </div>

                <div>
                  <label className="text-xs font-semibold text-[#18181B] block mb-1">
                    Administrative Resolution Notes
                  </label>
                  <textarea
                    rows={3}
                    value={resolutionNotes}
                    onChange={(e) => setResolutionNotes(e.target.value)}
                    placeholder="E.g., Employee verified en route to remote site with manager's permission..."
                    className="w-full text-xs p-2.5 border border-[#E4E4E7] rounded-lg focus:outline-none focus:ring-1 focus:ring-[#0D7A5F]"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
                  <button
                    onClick={() => setResolveTargetLog(null)}
                    className="px-3 py-2 text-xs font-semibold text-[#71717A] hover:bg-[#F4F4F5] rounded-lg transition"
                  >
                    Cancel
                  </button>
                  <button
                    disabled={isResolving}
                    onClick={() => handleResolveFlag("dismiss")}
                    className="px-3 py-2 text-xs font-semibold bg-[#F4F4F5] hover:bg-rose-50 text-rose-700 border border-[#E4E4E7] rounded-lg transition"
                  >
                    {isResolving ? "Resolving..." : "Dismiss Flag"}
                  </button>
                  <button
                    disabled={isResolving}
                    onClick={() => handleResolveFlag("approve")}
                    className="px-4 py-2 text-xs font-bold bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg transition shadow-xs"
                  >
                    {isResolving ? "Resolving..." : "Approve & Clear Flag"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 8: PAYROLL RUNS (DETAILED BREAKDOWN & 3-STAGE WORKFLOW)                */}
      {/* ========================================================================= */}
      {activeTab === "payroll" && (() => {
        const latest = payrollRuns[0];
        const at = !latest ? 0 : latest.status === "Draft" ? 1 : latest.status === "Paid" ? 5 : 3;
        const drafts = payrollRuns.filter((r) => r.status === "Draft").length;
        const year = pktDateString().slice(0, 4);
        const paidThisYear = payrollRuns.filter((r) => r.status === "Paid" && pktDateString(new Date(r.paidAt || r.createdAt)).startsWith(year)).reduce((n, r) => n + Number(r.totalNet || 0), 0);
        const salaried = employees.filter((e) => Number(e.salary) > 0).length;
        return (
        <div className="space-y-4">
          <div className={tabRow}>
            <button type="button" onClick={() => setPayrollSubTab("cycles")} className={tab(payrollSubTab === "cycles")}>Payroll cycles</button>
            {canPayroll && <button type="button" onClick={() => setPayrollSubTab("setup")} className={tab(payrollSubTab === "setup")}>Payroll setup</button>}
          </div>

          {payrollSubTab === "setup" && canPayroll ? (
            <PayrollSetupPanel
              employees={employees}
              onSaved={(updated) => setEmployees(updated)}
            />
          ) : (
          <>
          <div className={cn(look.panel, "px-5 py-4")}>
            {latest && <p className="mb-3 text-center text-[13px] text-[#63636B]">{latest.period}</p>}
            <StepLine steps={["Draft", "Check", "Approve", "Pay", "Payslips"].map((label, i) => ({ label, state: i < at ? "done" as const : i === at ? "now" as const : "todo" as const }))} />
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Kpi label="Payroll cycles" value={payrollRuns.length} note="Drafts and finished" />
            <Kpi label="Staff on payroll" value={canPayroll ? salaried : employees.length} unit={canPayroll && employees.length ? `of ${employees.length}` : undefined} note={canPayroll && salaried < employees.length ? "The rest have no salary set" : "Can be paid"} visual={canPayroll ? <Ring value={employees.length ? (salaried / employees.length) * 100 : 0} size={36} stroke={5} label="Staff with a salary" /> : undefined} />
            <Kpi label="Waiting for approval" value={drafts} tone={drafts ? "amber" : undefined} note={drafts ? "Drafts to approve" : "Nothing waiting"} visual={<IconChip tone={drafts ? "amber" : "green"}><Clock /></IconChip>} />
            <Kpi label="Paid this year" value={formatCurrency(paidThisYear)} note="Bank transfers" />
          </div>

          <div className={cn(look.panel, "overflow-hidden")}>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead><tr><th className={look.th}>Month</th><th className={cn(look.th, "!text-right")}>Staff</th><th className={cn(look.th, "!text-right")}>Gross</th><th className={cn(look.th, "!text-right")}>Taken off</th><th className={cn(look.th, "!text-right")}>Net pay</th><th className={look.th}>Status</th><th className={look.th}><span className="sr-only">Next step</span></th></tr></thead>
                <tbody>
                  {payrollRuns.map((r) => (
                    <tr key={r.id} className={cn(look.row, "cursor-pointer")} onClick={() => setSelectedPayrollRunForDetail(r)}>
                      <td className={cn(look.td, "whitespace-nowrap font-medium")}>{r.period}</td>
                      <td className={cn(look.td, "text-right tabular-nums")}>{r.payslips?.length || 0}</td>
                      <td className={cn(look.td, "whitespace-nowrap text-right tabular-nums")}>{formatCurrency(r.totalGross)}</td>
                      <td className={cn(look.td, "whitespace-nowrap text-right tabular-nums")}>{formatCurrency(r.totalDeductions || 0)}</td>
                      <td className={cn(look.td, "whitespace-nowrap text-right font-semibold tabular-nums")}>{formatCurrency(r.totalNet)}</td>
                      <td className={look.td}><Status status={r.status} />{r.status === "Draft" && !canPayroll ? <span className="block text-[13px] text-[#63636B]">Waiting for approval</span> : r.status === "Approved" && !canDisbursePayroll ? <span className="block text-[13px] text-[#63636B]">Waiting to be paid</span> : null}</td>
                      <td className={cn(look.td, "text-right")} onClick={(e) => e.stopPropagation()}>
                        <span className="inline-flex gap-2">
                          <button type="button" onClick={() => setSelectedPayrollRunForDetail(r)} className={look.btn}><Eye className="h-4 w-4" /> View Breakdown</button>
                          {r.status === "Draft" && canPayroll ? (
                            <button type="button" onClick={() => handleApprovePayroll(r.id)} className={look.primary}>Approve</button>
                          ) : r.status === "Approved" && canDisbursePayroll ? (
                            <button type="button" onClick={() => handleDisbursePayroll(r.id)} className={look.primary}><CreditCard className="h-4 w-4" /> Pay salaries</button>
                          ) : null}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {payrollRuns.length === 0 && (
              <Empty icon={<Banknote />} title="No payroll yet">
                <p>{canPayroll ? "The first draft reads attendance, advances and fines by itself." : "Payrolls show here once they are approved."}</p>
                {canPayroll && <button type="button" onClick={() => setShowCreatePayrollDrawer(true)} className={cn(look.primary, "mt-4")}><Play className="h-4 w-4" /> Generate first draft</button>}
              </Empty>
            )}
          </div>
          </>
          )}
        </div>
        );
      })()}

      {activeTab === "fines" && <FinesPanel showHelp={showFinesHelp} />}

      {/* ========================================================================= */}
      {/* TAB 9: STAFF ADVANCES LEDGER & DISBURSEMENTS                              */}
      {/* ========================================================================= */}
      {activeTab === "advances" && (() => {
        const sum = (list: any[]) => list.reduce((n, a) => n + Number(a.amount || 0), 0);
        const open = advances.filter((a) => a.status === "approved");
        const toRecover = sum(open), recovered = sum(advances.filter((a) => a.status === "recovered"));
        const people = new Set(open.map((a) => a.employeeId)).size;
        const share = toRecover + recovered > 0 ? (recovered / (toRecover + recovered)) * 100 : 0;
        return (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <Kpi label="Still to recover" value={formatCurrency(toRecover)} tone={toRecover ? "amber" : undefined} note={`${people} ${people === 1 ? "person" : "people"}`} visual={<Ring value={share} size={36} stroke={5} label="Recovered so far" />} />
            <Kpi label="Recovered" value={formatCurrency(recovered)} note="Taken from salaries" />
            <Kpi label="Advances given" value={advances.length} note="Posted to account 11202" />
          </div>

          <div className={cn(look.panel, "overflow-hidden")}>
            <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-4">
              <h2 className={look.title}>Advance ledger</h2>
              <p className={look.sub}>Recovered in the monthly payroll by itself</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead><tr><th className={look.th}>Employee</th><th className={look.th}>Date</th><th className={look.th}>Reason</th><th className={cn(look.th, "!text-right")}>Amount</th><th className={look.th}>Recovered</th><th className={look.th}>Status</th><th className={look.th}>Approved by</th></tr></thead>
                <tbody>
                  {advances.map((adv) => {
                    const back = adv.status === "recovered";
                    return (
                      <tr key={adv.id} className={look.row}>
                        <td className={look.td}><span className="flex items-center gap-3"><Initials name={adv.employee?.name || "Staff"} /><Two main={adv.employee?.name || "Staff"} sub={[adv.employee?.department || "Operations", adv.employee?.designation || adv.employee?.role].filter(Boolean).join(", ")} /></span></td>
                        <td className={cn(look.td, "whitespace-nowrap")}>{formatDateTime(adv.createdAt)}</td>
                        <td className={cn(look.td, "min-w-40 max-w-xs")}><span className="line-clamp-2" title={adv.notes || undefined}>{adv.notes || "Salary advance"}</span></td>
                        <td className={cn(look.td, "whitespace-nowrap text-right font-semibold tabular-nums")}>{formatCurrency(adv.amount)}</td>
                        <td className={look.td}><span className="flex min-w-32 items-center gap-2"><Meter value={back ? 100 : 0} label="Recovered" className="max-w-20" /><span className="whitespace-nowrap text-[13px] text-[#63636B]">{back ? "All" : "Not yet"}</span></span></td>
                        <td className={look.td}><Status status={adv.status} /></td>
                        <td className={look.td}>{adv.approvedBy || "Admin"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {advances.length === 0 && (
              <Empty icon={<CreditCard />} title="No salary advances yet">
                <p>Money given early is taken back in the monthly payroll by itself.</p>
                <button
                  type="button"
                  onClick={() => {
                    if (employees.length > 0 && !advanceEmpId) setAdvanceEmpId(employees[0].id);
                    setShowAdvanceModal(true);
                  }}
                  className={cn(look.primary, "mt-4")}
                >
                  <Plus className="h-4 w-4" /> Issue first advance
                </button>
              </Empty>
            )}
          </div>
        </div>
        );
      })()}

      {/* DRAWERS & MODALS */}
      <AddEmployeeDrawer
        isOpen={showAddEmployeeDrawer}
        onClose={() => {
          setShowAddEmployeeDrawer(false);
          setOnboardCandidate(null);
        }}
        managers={employees}
        initialValues={onboardCandidate || undefined}
        onEmployeeAdded={() => {
          setNotification("Employee created successfully.");
          notify.success("Employee created successfully.");
          setOnboardCandidate(null);
          loadData();
        }}
      />

      <LeaveRequestDrawer
        isOpen={showLeaveDrawer}
        onClose={() => setShowLeaveDrawer(false)}
        employees={employees}
        leaveTypes={leaveTypes}
        defaultEmployeeId={undefined}
        onLeaveRequested={() => {
          setNotification("Leave application submitted.");
          notify.success("Leave application submitted.");
          loadData();
        }}
      />

      <LeaveRequestDrawer
        isOpen={showHrLeaveDrawer}
        onClose={() => setShowHrLeaveDrawer(false)}
        employees={employees}
        leaveTypes={leaveTypes}
        defaultEmployeeId={undefined}
        hrMode
        onLeaveRequested={() => {
          setNotification("Leave recorded for employee.");
          notify.success("Leave recorded for employee.");
          loadData();
        }}
      />

      <AddAssetDrawer
        isOpen={showAddAssetDrawer}
        onClose={() => setShowAddAssetDrawer(false)}
        onAssetAdded={() => {
          setNotification("Asset registered.");
          notify.success("Asset registered.");
          loadData();
        }}
      />

      {assignTargetAsset && (
        <AssignAssetDrawer
          isOpen={!!assignTargetAsset}
          onClose={() => setAssignTargetAsset(null)}
          asset={assignTargetAsset}
          employees={employees}
          onAssetAssigned={() => {
            setNotification("Asset assigned.");
            notify.success("Asset assigned.");
            setAssignTargetAsset(null);
            loadData();
          }}
        />
      )}

      <NewRequisitionDrawer
        isOpen={showNewRequisitionDrawer}
        onClose={() => setShowNewRequisitionDrawer(false)}
        onRequisitionCreated={() => {
          setNotification("Requisition raised.");
          notify.success("Requisition raised.");
          loadData();
        }}
      />

      <AddCandidateDrawer
        isOpen={showAddCandidateDrawer}
        onClose={() => setShowAddCandidateDrawer(false)}
        requisitions={requisitions}
        defaultStage={candidateDefaultStage}
        onCandidateAdded={() => {
          setNotification("Candidate profile added to pipeline.");
          notify.success("Candidate profile added to pipeline.");
          loadData();
        }}
      />

      <CreatePayrollDrawer
        isOpen={showCreatePayrollDrawer}
        onClose={() => setShowCreatePayrollDrawer(false)}
        existingRuns={payrollRuns}
        onRunCreated={(newRun) => {
          setNotification(`Draft payroll cycle for ${newRun.period} generated!`);
          notify.success(`Draft payroll cycle for ${newRun.period} generated!`);
          loadData();
          setSelectedPayrollRunForDetail(newRun);
        }}
      />

      {selectedPayrollRunForDetail && (
        <PayrollRunDetailDrawer
          isOpen={!!selectedPayrollRunForDetail}
          onClose={() => setSelectedPayrollRunForDetail(null)}
          run={selectedPayrollRunForDetail}
          onApprove={handleApprovePayroll}
          onDisburse={handleDisbursePayroll}
          onDeleteDraft={handleDeleteDraftPayroll}
          onViewPayslip={(payslip, run) => {
            setSelectedPayslipForModal({ payslip, run });
          }}
          onRunUpdated={(updatedRun) => {
            setSelectedPayrollRunForDetail(updatedRun);
            loadData();
          }}
        />
      )}

      {selectedPayslipForModal && (
        <PayslipModal
          isOpen={!!selectedPayslipForModal}
          onClose={() => setSelectedPayslipForModal(null)}
          payslip={selectedPayslipForModal.payslip}
          payrollRun={selectedPayslipForModal.run}
        />
      )}



      {/* Payroll Disburse Dialog — pick the cash/bank account to pay from */}
      {disburseTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDisburseTarget(null);
          }}
        >
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-5 space-y-4 text-xs text-[#18181B]">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-[#18181B]">Disburse Payroll via WPS</h3>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  {disburseTarget.period ? `${disburseTarget.period} cycle — ` : ""}
                  this clears Salaries Payable against the account you choose below.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDisburseTarget(null)}
                className="text-[#71717A] hover:text-[#18181B] transition"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div>
              <label className="font-bold text-[#18181B] block mb-1">Pay From Account *</label>
              <select
                value={disburseAccountCode}
                onChange={(e) => setDisburseAccountCode(e.target.value)}
                className="w-full h-9 px-3 bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-xs font-semibold text-[#18181B] focus:outline-hidden"
              >
                <option value="">
                  Mapped payroll account{mappedPayrollAccountCode ? ` — ${mappedPayrollAccountCode}` : ""} (default)
                </option>
                {cashBankAccounts.map((acc) => (
                  <option key={acc.code} value={acc.code}>
                    {acc.code} — {acc.name}
                    {acc.isDefault ? " (Default)" : ""}
                  </option>
                ))}
              </select>
              <p className="text-[10px] text-[#71717A] mt-1 font-mono">
                GL Impact: Dr Salaries Payable | Cr {disburseAccountCode || mappedPayrollAccountCode || "mapped payroll account"}
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#EDEDED]">
              <button
                type="button"
                onClick={() => setDisburseTarget(null)}
                className="px-4 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDisbursePayroll}
                disabled={isDisbursing}
                className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-zinc-300 text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs cursor-pointer"
              >
                <CreditCard className="w-3.5 h-3.5" />
                {isDisbursing ? "Paying..." : "Pay Payroll Now"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Staff Advance Modal */}
      <IssueAdvanceDrawer
        isOpen={showAdvanceModal}
        onClose={() => setShowAdvanceModal(false)}
        employees={employees}
        defaultEmployeeId={advanceEmpId}
        onAdvanceIssued={() => {
          setNotification("Salary advance issued! Advance ledger debited.");
          notify.success("Salary advance issued! Advance ledger debited.");
          loadData();
        }}
      />
    </div>
  );
}

export default function HrmPayrollPage() {
  return (
    <Suspense
      fallback={
        <div className="p-12 text-center text-xs text-zinc-500 flex items-center justify-center gap-2">
          <div className="w-4 h-4 border-2 border-emerald-600 border-t-transparent rounded-full animate-spin" />
          <span>Loading HRM & Workforce...</span>
        </div>
      }
    >
      <HrmPayrollContent />
    </Suspense>
  );
}

