"use client";

import React, { useEffect, useState, Suspense } from "react";
import Link from "next/link";
import { useSearchParams, useRouter } from "next/navigation";
import PageHeader from "@/components/layout/PageHeader";
import StatusBadge from "@/components/ui/StatusBadge";
import { useRole } from "@/contexts/RoleContext";
import { formatCurrency, formatDateTime } from "@/lib/utils";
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
  //   device-punches       : /api/integrations/zkbio is role-gated (admin / HR)
  //   payroll  : reads hrm.payroll OR hrm.payroll_disburse; calculate/approve
  //       require hrm.payroll; disburse requires hrm.payroll_disburse
  //   advances : /api/hrm/advances requires hrm.advances
  // ---------------------------------------------------------------------------
  const { activeRole, activeUser, hasPermission } = useRole();
  const canViewEmployees =
    hasPermission("hrm.view_employees") || hasPermission("hrm.manage_employees");
  const canManageEmployees = hasPermission("hrm.manage_employees");
  const canPayroll = hasPermission("hrm.payroll");
  const canDisbursePayroll = hasPermission("hrm.payroll_disburse");
  const canAdvances = hasPermission("hrm.advances");
  const canAttendance = hasPermission("hrm.attendance");
  const canDevicePunches = ["admin", "hr", "management", "superadmin"].includes(activeRole);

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
      if (list.length === 0) {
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
  const [advanceAmount, setAdvanceAmount] = useState("");
  const [advanceReason, setAdvanceReason] = useState("");
  const [isSubmittingAdvance, setIsSubmittingAdvance] = useState(false);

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
        const res = await fetch(`/api/hrm/leave?status=${leaveSubTab === "pending" ? "Pending" : ""}`);
        const data = await res.json();
        if (data.requests) setLeaveRequests(data.requests);
        if (data.leaveTypes) setLeaveTypes(data.leaveTypes);
        if (data.holidays) setHolidays(data.holidays);
        // Also ensure employees are loaded for drawer
        const empRes = await fetch("/api/hrm/employees");
        const empData = await empRes.json();
        if (empData.employees) setEmployees(empData.employees);
      } else if (activeTab === "assets") {
        const res = await fetch(`/api/hrm/assets?status=${assetSubTab}`);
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

  // Handle Payroll Calculation
  const handleCalculatePayroll = async () => {
    if (!canPayroll) {
      setNotification("You don't have permission to calculate payroll (hrm.payroll required).");
      notify.error("You don't have permission to calculate payroll (hrm.payroll required).");
      return;
    }
    try {
      const res = await fetch("/api/hrm/payroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "calculate_draft",
          period: new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "Asia/Karachi" }).format(new Date()),
        }),
      });
      if (!res.ok) throw new Error((await res.json()).error);
      setNotification("Draft payroll run generated successfully!");
      notify.success("Draft payroll run generated successfully!");
      loadData();
    } catch (e: any) {
      notify.error(e.message);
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

  // Issue Staff Advance
  const handleIssueAdvance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!advanceAmount || Number(advanceAmount) <= 0) return;
    try {
      setIsSubmittingAdvance(true);
      const res = await fetch("/api/hrm/advances", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          employeeId: advanceEmpId || employees[0]?.id,
          amount: Number(advanceAmount),
          reason: advanceReason.trim() || undefined,
        }),
      });
      if (!res.ok) throw new Error((await res.json()).error);
      setShowAdvanceModal(false);
      setAdvanceAmount("");
      setAdvanceReason("");
      setNotification("Salary advance issued! Advance ledger debited.");
      notify.success("Salary advance issued! Advance ledger debited.");
      loadData();
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setIsSubmittingAdvance(false);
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
      subtitle: "Configure company identity and the HR foundations used across every department",
    },
    employees: {
      label: "Employees",
      title: "Employee Directory & Organization Master",
      subtitle: "Employee records, departments, designations, pay grades, and reporting hierarchies",
    },
    leave: {
      label: "Leave Management",
      title: "Leave Policy & Application Approvals",
      subtitle: "Review pending employee leave requests, leave quotas, and statutory holiday schedules",
    },
    assets: {
      label: "Assets Register",
      title: "Company Assets & Equipment Tracking",
      subtitle: "Company vehicle, tools, and hardware asset registry with assignment audit trails",
    },
    recruitment: {
      label: "Recruitment (ATS)",
      title: "Talent Acquisition & ATS Pipeline",
      subtitle: "Job requisitions, applicant tracking system, interview stages, and offers",
    },
    attendance: {
      label: "Attendance & Face",
      title: "Geofenced Attendance & Facial Verification",
      subtitle: "Multi-site geofencing, facial liveness verification, and dual-gate biometric audit logs",
    },
    "device-punches": {
      label: "Device Punches",
      title: "Biometric Device Punches & Employee Mapping",
      subtitle: "Review punches imported from the ZKBio / Zlink attendance machines and map device employee codes to ERP employees",
    },
    payroll: {
      label: "Payroll Runs",
      title: "Automated Monthly Payroll Engine",
      subtitle: "Salary structure calculations, deductions, allowances, bank disbursements, and payslips",
    },
    advances: {
      label: "Advances",
      title: "Staff Salary Advance Ledger",
      subtitle: "Record and manage employee advance disbursements and automated payroll recovery",
    },
    fines: {
      label: "Fines",
      title: "Staff Fines",
      subtitle: "Record fines — deducted automatically in the next payroll covering the fine date",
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
        breadcrumbs={[
          { label: "HRM & Workforce" },
          ...(activeTab !== "analytics" ? [{ label: currentTabInfo.label }] : []),
        ]}
        title={currentTabInfo.title}
        subtitle={currentTabInfo.subtitle}
        actions={
          activeTab === "employees" && canManageEmployees ? (
            <button
              onClick={() => setShowAddEmployeeDrawer(true)}
              className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Employee
            </button>
          ) : activeTab === "leave" ? (
            <div className="flex items-center gap-2">
              {canManageEmployees && (
                <button
                  onClick={() => setShowHrLeaveDrawer(true)}
                  className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Leave for Employee
                </button>
              )}
              <button
                onClick={() => setShowLeaveDrawer(true)}
                className="h-8 px-3.5 rounded-lg bg-white border border-[#E4E4E7] hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-xs"
              >
                <Calendar className="w-3.5 h-3.5" />
                Apply for Leave
              </button>
            </div>
          ) : activeTab === "assets" && canManageEmployees ? (
            <button
              onClick={() => setShowAddAssetDrawer(true)}
              className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs"
            >
              <Package className="w-3.5 h-3.5" />
              Register Asset
            </button>
          ) : activeTab === "recruitment" && canManageEmployees ? (
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  setCandidateDefaultStage("Applied");
                  setShowAddCandidateDrawer(true);
                }}
                className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs"
              >
                <UserPlus className="w-3.5 h-3.5" />
                Add Candidate
              </button>
              <button
                onClick={() => setShowNewRequisitionDrawer(true)}
                className="h-8 px-3.5 rounded-lg bg-white border border-[#E4E4E7] hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-xs"
              >
                <Plus className="w-3.5 h-3.5 text-[#71717A]" />
                Raise Requisition
              </button>
            </div>
          ) : activeTab === "payroll" && canPayroll ? (
            <button
              onClick={() => setShowCreatePayrollDrawer(true)}
              className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs"
            >
              <Play className="w-3.5 h-3.5" />
              Generate Monthly Draft
            </button>
          ) : activeTab === "advances" && canAdvances ? (
            <button
              onClick={() => {
                if (employees.length > 0 && !advanceEmpId) setAdvanceEmpId(employees[0].id);
                setShowAdvanceModal(true);
              }}
              className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              Issue Staff Advance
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
          {/* 1. Quick HR Action Toolbar */}
          <div className="bg-white p-4 rounded-xl border border-[#EDEDED] shadow-xs flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-[#0D7A5F]/10 text-[#0D7A5F] flex items-center justify-center font-bold">
                <Sparkles className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                  HR Management Operations Hub
                </h3>
                <p className="text-[11px] text-[#71717A]">
                  Executive workforce command, daily approvals, live attendance, and roster tracking.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              {canManageEmployees && (
                <button
                  type="button"
                  onClick={() => setShowAddEmployeeDrawer(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#0D7A5F] hover:bg-[#0A614B] rounded-lg transition shadow-xs cursor-pointer"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  <span>+ Add Employee</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowLeaveDrawer(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#18181B] bg-[#F4F4F5] hover:bg-[#E4E4E7] border border-[#D4D4D8] rounded-lg transition cursor-pointer"
              >
                <Calendar className="w-3.5 h-3.5 text-[#0D7A5F]" />
                <span>Log Leave</span>
              </button>
              {canManageEmployees && (
                <button
                  type="button"
                  onClick={() => setShowAddAssetDrawer(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#18181B] bg-[#F4F4F5] hover:bg-[#E4E4E7] border border-[#D4D4D8] rounded-lg transition cursor-pointer"
                >
                  <Package className="w-3.5 h-3.5 text-blue-600" />
                  <span>Issue Asset</span>
                </button>
              )}
              {canManageEmployees && (
                <button
                  type="button"
                  onClick={() => setShowNewRequisitionDrawer(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#18181B] bg-[#F4F4F5] hover:bg-[#E4E4E7] border border-[#D4D4D8] rounded-lg transition cursor-pointer"
                >
                  <Briefcase className="w-3.5 h-3.5 text-purple-600" />
                  <span>Post Requisition</span>
                </button>
              )}
              {canAttendance && (
                <button
                  type="button"
                  onClick={() => setActiveTab("attendance")}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-sky-800 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded-lg transition cursor-pointer"
                >
                  <Clock className="w-3.5 h-3.5 text-sky-600" />
                  <span>Live Terminal</span>
                </button>
              )}
            </div>
          </div>

          {/* 2. Top Executive KPI Metric Cards (4 Cards) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {/* Card 1: Total Workforce */}
            <div
              onClick={() => setActiveTab("employees")}
              className="bg-white p-5 rounded-xl border border-[#EDEDED] shadow-xs hover:border-[#0D7A5F]/60 transition cursor-pointer group flex flex-col justify-between"
            >
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider">
                    Total Active Staff (incl. On Leave)
                  </span>
                  <div className="w-7 h-7 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center group-hover:scale-110 transition-transform">
                    <Users className="w-4 h-4" />
                  </div>
                </div>
                <div className="flex items-baseline justify-between">
                  <span className="text-2xl font-bold font-mono text-[#18181B]">
                    {analytics?.headcount?.total || 0}
                  </span>
                  <span className="text-xs font-semibold text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                    {analytics?.headcount?.active || 0} Currently Active (excl. On Leave)
                  </span>
                </div>
              </div>
              <div className="pt-3 mt-3 border-t border-[#F4F4F5] flex items-center justify-between text-[11px] text-[#71717A]">
                <span>{analytics?.headcount?.onLeave || 0} on leave today</span>
                <span className="font-semibold text-emerald-700 font-mono">
                  Turnover: {analytics?.turnoverRate || 0}%
                </span>
              </div>
            </div>

            {/* Card 2: Live Shift Attendance Today */}
            <div
              onClick={() => setActiveTab("attendance")}
              className="bg-white p-5 rounded-xl border border-[#EDEDED] shadow-xs hover:border-sky-500/60 transition cursor-pointer group flex flex-col justify-between"
            >
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider">
                    Shift Attendance Today
                  </span>
                  <div className="w-7 h-7 rounded-lg bg-sky-50 text-sky-700 flex items-center justify-center group-hover:scale-110 transition-transform">
                    <Clock className="w-4 h-4" />
                  </div>
                </div>
                <div className="flex items-baseline justify-between">
                  <span className="text-2xl font-bold font-mono text-[#18181B]">
                    {analytics?.attendance?.present || 0} Present
                  </span>
                  <span className="text-xs font-semibold text-sky-800 bg-sky-50 px-2 py-0.5 rounded-full border border-sky-200">
                    {analytics?.attendance?.rate || 0}% Attendance
                  </span>
                </div>
              </div>
              <div className="pt-3 mt-3 border-t border-[#F4F4F5] flex items-center justify-between text-[11px] text-[#71717A]">
                <span>{analytics?.attendance?.absent || 0} absent / pending</span>
                <span className="font-semibold text-sky-700 font-mono">
                  {analytics?.attendance?.geofenceVerifiedCount || 0} GPS punches
                </span>
              </div>
            </div>

            {/* Card 3: Monthly Wage & Payroll Liability */}
            <div
              onClick={() => setActiveTab("payroll")}
              className="bg-white p-5 rounded-xl border border-[#EDEDED] shadow-xs hover:border-purple-500/60 transition cursor-pointer group flex flex-col justify-between"
            >
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider">
                    Monthly Wage & Payroll
                  </span>
                  <div className="w-7 h-7 rounded-lg bg-purple-50 text-purple-700 flex items-center justify-center group-hover:scale-110 transition-transform">
                    <DollarSign className="w-4 h-4" />
                  </div>
                </div>
                <div className="flex items-baseline justify-between">
                  <span className="text-xl sm:text-2xl font-bold font-mono text-[#18181B] truncate">
                    {formatCurrency(analytics?.payroll?.monthlyWageLiability || 0)}
                  </span>
                  <span className="text-[10px] font-bold text-purple-800 bg-purple-50 px-2 py-0.5 rounded border border-purple-200 shrink-0">
                    {analytics?.payroll?.latest?.period || "Current Month"}
                  </span>
                </div>
              </div>
              <div className="pt-3 mt-3 border-t border-[#F4F4F5] flex items-center justify-between text-[11px] text-[#71717A]">
                <span>Active Advances:</span>
                <span className="font-semibold text-amber-700 font-mono">
                  {formatCurrency(analytics?.payroll?.activeAdvancesTotal || 0)}
                </span>
              </div>
            </div>

            {/* Card 4: Equipment Assets & Talent ATS */}
            <div
              onClick={() => setActiveTab("assets")}
              className="bg-white p-5 rounded-xl border border-[#EDEDED] shadow-xs hover:border-amber-500/60 transition cursor-pointer group flex flex-col justify-between"
            >
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider">
                    Assets & Recruitment
                  </span>
                  <div className="w-7 h-7 rounded-lg bg-amber-50 text-amber-700 flex items-center justify-center group-hover:scale-110 transition-transform">
                    <ShieldCheck className="w-4 h-4" />
                  </div>
                </div>
                <div className="flex items-baseline justify-between">
                  <span className="text-2xl font-bold font-mono text-[#18181B]">
                    {analytics?.assets?.assigned || 0}
                    <span className="text-sm text-[#71717A] font-normal font-sans">
                      /{analytics?.assets?.total || 0} Assets
                    </span>
                  </span>
                  <span className="text-xs font-semibold text-amber-800 bg-amber-50 px-2 py-0.5 rounded-full border border-amber-200">
                    {analytics?.openRequisitions || 0} ATS Roles
                  </span>
                </div>
              </div>
              <div className="pt-3 mt-3 border-t border-[#F4F4F5] flex items-center justify-between text-[11px] text-[#71717A]">
                <span>{analytics?.assets?.inStorage || 0} assets in store</span>
                <span className="font-semibold text-purple-700 font-mono">
                  {analytics?.pendingGrievances || 0} tickets
                </span>
              </div>
            </div>
          </div>

          {/* 3. Operational Hub: Pending HR Approvals vs Live Shift Geofence Terminal */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Left: Action Required & Pending Approvals Hub (Col span 7) */}
            <div className="lg:col-span-7 bg-white p-5 rounded-xl border border-[#EDEDED] shadow-xs space-y-4">
              <div className="flex items-center justify-between pb-3 border-b border-[#F4F4F5]">
                <div className="flex items-center gap-2">
                  <div className="w-6 h-6 rounded-md bg-amber-500 text-white flex items-center justify-center shadow-xs">
                    <AlertCircle className="w-3.5 h-3.5" />
                  </div>
                  <div>
                    <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                      Priority Actions & Pending HR Approvals
                    </h3>
                    <p className="text-[11px] text-[#71717A]">
                      Leave applications, salary advance authorizations, and probation reviews.
                    </p>
                  </div>
                </div>
                {((analytics?.pendingActions?.pendingLeavesCount || 0) +
                  (analytics?.pendingActions?.pendingAdvancesCount || 0) +
                  (analytics?.probationEndingSoon?.length || 0)) > 0 && (
                  <span className="text-[10px] font-bold uppercase tracking-wider text-amber-900 bg-amber-100 px-2 py-0.5 rounded-full">
                    {((analytics?.pendingActions?.pendingLeavesCount || 0) +
                      (analytics?.pendingActions?.pendingAdvancesCount || 0) +
                      (analytics?.probationEndingSoon?.length || 0))}{" "}
                    Action Required
                  </span>
                )}
              </div>

              {/* Pending Items List */}
              <div className="space-y-3">
                {/* 1. Pending Leaves */}
                {analytics?.pendingActions?.pendingLeaves && analytics.pendingActions.pendingLeaves.length > 0 ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs font-semibold text-amber-900">
                      <span className="flex items-center gap-1.5">
                        <Calendar className="w-3.5 h-3.5 text-amber-600" />
                        <span>Pending Leave Requests ({analytics.pendingActions.pendingLeavesCount})</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setActiveTab("leave")}
                        className="text-[11px] text-[#0D7A5F] hover:underline font-semibold cursor-pointer"
                      >
                        Review all leaves &rarr;
                      </button>
                    </div>
                    {analytics.pendingActions.pendingLeaves.map((lv: any) => (
                      <div
                        key={lv.id}
                        className="flex items-center justify-between p-2.5 bg-amber-50/40 hover:bg-amber-50 rounded-lg border border-amber-200/80 text-xs transition"
                      >
                        <div>
                          <span className="font-bold text-[#18181B]">{lv.employee?.name || "Employee"}</span>
                          <span className="text-[#71717A] text-[11px] ml-2">
                            {lv.employee?.department} • {lv.leaveType?.name || "Leave"} ({lv.daysCount} days)
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveTab("leave")}
                          className="text-[10px] font-bold text-amber-900 bg-white hover:bg-amber-100 border border-amber-300 px-2 py-1 rounded transition cursor-pointer"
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
                    <div className="flex items-center justify-between text-xs font-semibold text-purple-900">
                      <span className="flex items-center gap-1.5">
                        <DollarSign className="w-3.5 h-3.5 text-purple-600" />
                        <span>Salary Advance Requests ({analytics.pendingActions.pendingAdvancesCount})</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setActiveTab("advances")}
                        className="text-[11px] text-[#0D7A5F] hover:underline font-semibold cursor-pointer"
                      >
                        Open Advance Portal &rarr;
                      </button>
                    </div>
                    {analytics.pendingActions.pendingAdvances.map((adv: any) => (
                      <div
                        key={adv.id}
                        className="flex items-center justify-between p-2.5 bg-purple-50/40 hover:bg-purple-50 rounded-lg border border-purple-200/80 text-xs transition"
                      >
                        <div>
                          <span className="font-bold text-[#18181B]">{adv.employee?.name || "Employee"}</span>
                          <span className="text-[#71717A] text-[11px] ml-2 font-mono">
                            Requested: {formatCurrency(adv.amount)}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveTab("advances")}
                          className="text-[10px] font-bold text-purple-900 bg-white hover:bg-purple-100 border border-purple-300 px-2 py-1 rounded transition cursor-pointer"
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
                    <div className="flex items-center justify-between text-xs font-semibold text-[#18181B]">
                      <span className="flex items-center gap-1.5">
                        <UserCheck className="w-3.5 h-3.5 text-amber-600" />
                        <span>Probation Expiring Within 30 Days ({analytics.probationEndingSoon.length})</span>
                      </span>
                      <span className="text-[10px] text-amber-700 font-mono font-semibold">Evaluation Due</span>
                    </div>
                    {analytics.probationEndingSoon.slice(0, 3).map((emp: any) => (
                      <Link
                        key={emp.id}
                        href={`/hrm/employees/${emp.id}`}
                        className="flex items-center justify-between p-2.5 bg-[#FAFAFA] hover:bg-zinc-100 rounded-lg border border-[#E4E4E7] text-xs transition"
                      >
                        <div>
                          <span className="font-bold text-[#18181B]">{emp.name}</span>
                          <span className="text-[#71717A] text-[11px] ml-2">
                            {emp.designation} • {emp.department}
                          </span>
                        </div>
                        <span className="text-[10px] font-mono text-amber-800 font-bold bg-amber-50 px-2 py-0.5 rounded border border-amber-200">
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
                    <div className="p-6 text-center bg-[#F9FAFB] rounded-lg border border-[#EDEDED] space-y-1.5">
                      <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto" />
                      <p className="text-xs font-bold text-[#18181B]">All Clear! No Pending Approvals</p>
                      <p className="text-[11px] text-[#71717A]">
                        All employee leave requests, salary advances, and probation reviews are up to date.
                      </p>
                    </div>
                  )}
              </div>
            </div>

            {/* Right: Live Shift & Geofence Verification Terminal (Col span 5) */}
            <div className="lg:col-span-5 bg-white p-5 rounded-xl border border-[#EDEDED] shadow-xs space-y-4 flex flex-col justify-between">
              <div className="space-y-3">
                <div className="flex items-center justify-between pb-3 border-b border-[#F4F4F5]">
                  <div className="flex items-center gap-2">
                    <div className="w-6 h-6 rounded-md bg-sky-500 text-white flex items-center justify-center shadow-xs">
                      <Clock className="w-3.5 h-3.5" />
                    </div>
                    <div>
                      <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                        Live Attendance & Geofence
                      </h3>
                      <p className="text-[11px] text-[#71717A]">
                        Real-time GPS geofence checks and shift progress today.
                      </p>
                    </div>
                  </div>
                  <span className="text-[10px] font-mono font-bold text-sky-800 bg-sky-50 px-2 py-0.5 rounded border border-sky-200">
                    {analytics?.attendance?.rate || 0}% Present
                  </span>
                </div>

                {/* Progress Bar */}
                <div className="space-y-1.5">
                  <div className="flex justify-between text-xs text-[#71717A] font-medium">
                    <span>Shift Attendance Rate</span>
                    <span className="font-bold text-[#18181B]">
                      {analytics?.attendance?.present || 0} of {analytics?.headcount?.active || 0} checked in
                    </span>
                  </div>
                  <div className="w-full bg-[#E4E4E7] h-2.5 rounded-full overflow-hidden flex">
                    <div
                      className="bg-emerald-500 h-full transition-all duration-500"
                      style={{ width: `${Math.min(100, analytics?.attendance?.rate || 0)}%` }}
                    />
                    <div
                      className="bg-amber-400 h-full transition-all duration-500"
                      style={{
                        width: `${Math.min(
                          100,
                          analytics?.headcount?.active
                            ? ((analytics?.headcount?.onLeave || 0) / analytics.headcount.active) * 100
                            : 0
                        )}%`,
                      }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-[#71717A] pt-1">
                    <span className="flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-emerald-500" /> Present (
                      {analytics?.attendance?.present || 0})
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-amber-400" /> On Leave (
                      {analytics?.attendance?.onLeave || 0})
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-rose-400" /> Absent (
                      {analytics?.attendance?.absent || 0})
                    </span>
                  </div>
                </div>

                {/* Geofence verification callout */}
                <div className="p-3 bg-sky-50/60 rounded-lg border border-sky-200 text-xs text-sky-950 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <MapPin className="w-4 h-4 text-sky-600 shrink-0" />
                    <span>
                      <strong>{analytics?.attendance?.geofenceVerifiedCount || 0} punches</strong> verified inside
                      active geofenced boundaries.
                    </span>
                  </div>
                </div>
              </div>

              <div className="pt-3 border-t border-[#F4F4F5] flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setActiveTab("attendance")}
                  className="w-full py-2 bg-[#0D7A5F] hover:bg-[#0A614B] text-white text-xs font-semibold rounded-lg text-center transition flex items-center justify-center gap-1.5 shadow-xs cursor-pointer"
                >
                  <Clock className="w-3.5 h-3.5" />
                  <span>Open Full Attendance Terminal & Log Punch</span>
                </button>
              </div>
            </div>
          </div>

          {/* 4. Bottom 3-Column Grid: Departments, Assets & Calendar */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {/* Column 1: Headcount by Department */}
            <div className="bg-white p-5 rounded-xl border border-[#EDEDED] shadow-xs space-y-3">
              <div className="flex items-center justify-between pb-2 border-b border-[#F4F4F5]">
                <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-1.5">
                  <FolderTree className="w-3.5 h-3.5 text-[#0D7A5F]" />
                  <span>Department Distribution</span>
                </h3>
                <button
                  type="button"
                  onClick={() => setActiveTab("employees")}
                  className="text-[11px] text-[#0D7A5F] hover:underline font-semibold cursor-pointer"
                >
                  Directory &rarr;
                </button>
              </div>
              <div className="space-y-2.5">
                {analytics?.headcount?.byDepartment && analytics.headcount.byDepartment.length > 0 ? (
                  analytics.headcount.byDepartment.map((d: any) => {
                    const total = analytics?.headcount?.total || 1;
                    const pct = Math.round((d.count / total) * 100);
                    return (
                      <div key={d.department} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-semibold text-[#18181B]">{d.department || "Unassigned"}</span>
                          <span className="font-mono font-bold text-[#0D7A5F]">
                            {d.count} staff <span className="text-[#71717A] font-normal text-[10px]">({pct}%)</span>
                          </span>
                        </div>
                        <div className="w-full bg-[#F4F4F5] h-1.5 rounded-full overflow-hidden">
                          <div className="bg-[#0D7A5F] h-full rounded-full" style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <p className="text-xs text-[#71717A] py-3 text-center">No departments configured yet.</p>
                )}
              </div>
            </div>

            {/* Column 2: Equipment & Assets Deployed */}
            <div className="bg-white p-5 rounded-xl border border-[#EDEDED] shadow-xs space-y-3">
              <div className="flex items-center justify-between pb-2 border-b border-[#F4F4F5]">
                <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-1.5">
                  <Package className="w-3.5 h-3.5 text-blue-600" />
                  <span>Company Equipment & Assets</span>
                </h3>
                <button
                  type="button"
                  onClick={() => setActiveTab("assets")}
                  className="text-[11px] text-blue-600 hover:underline font-semibold cursor-pointer"
                >
                  View All &rarr;
                </button>
              </div>
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2 text-center">
                  <div className="p-3 bg-blue-50/60 rounded-lg border border-blue-200">
                    <span className="text-xl font-bold font-mono text-blue-900 block">
                      {analytics?.assets?.assigned || 0}
                    </span>
                    <span className="text-[10px] text-blue-700 font-semibold uppercase">Assigned to Staff</span>
                  </div>
                  <div className="p-3 bg-[#F9FAFB] rounded-lg border border-[#EDEDED]">
                    <span className="text-xl font-bold font-mono text-[#18181B] block">
                      {analytics?.assets?.inStorage || 0}
                    </span>
                    <span className="text-[10px] text-[#71717A] font-semibold uppercase">In Storage Store</span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAddAssetDrawer(true)}
                  className="w-full py-1.5 bg-[#F4F4F5] hover:bg-[#E4E4E7] border border-[#D4D4D8] text-xs font-semibold rounded-lg text-[#18181B] transition flex items-center justify-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5 text-[#0D7A5F]" />
                  <span>+ Register New Asset</span>
                </button>
              </div>
            </div>

            {/* Column 3: Upcoming Holidays & Recent Joiners */}
            <div className="bg-white p-5 rounded-xl border border-[#EDEDED] shadow-xs space-y-3">
              <div className="flex items-center justify-between pb-2 border-b border-[#F4F4F5]">
                <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-1.5">
                  <CalendarDays className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Calendar & Recent Hires</span>
                </h3>
                <span className="text-[10px] font-mono text-[#71717A]">Workforce Pulse</span>
              </div>
              <div className="space-y-2">
                {/* Upcoming Holidays */}
                {analytics?.upcomingHolidays && analytics.upcomingHolidays.length > 0 ? (
                  analytics.upcomingHolidays.map((h: any) => (
                    <div
                      key={h.id}
                      className="flex items-center justify-between p-2 bg-emerald-50/50 rounded-lg border border-emerald-200 text-xs"
                    >
                      <span className="font-semibold text-emerald-950">{h.name}</span>
                      <span className="text-[10px] font-mono text-emerald-800 font-bold bg-white px-2 py-0.5 rounded border border-emerald-200">
                        {formatDateTime(h.date)}
                      </span>
                    </div>
                  ))
                ) : (
                  <p className="text-[11px] text-[#71717A]">No upcoming holidays scheduled this month.</p>
                )}

                {/* Recent Joiners */}
                {analytics?.recentJoiners && analytics.recentJoiners.length > 0 && (
                  <div className="pt-2 border-t border-[#F4F4F5] space-y-1">
                    <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
                      Recent Joiners
                    </span>
                    {analytics.recentJoiners.slice(0, 2).map((emp: any) => (
                      <Link
                        key={emp.id}
                        href={`/hrm/employees/${emp.id}`}
                        className="flex items-center justify-between text-xs py-1 hover:text-[#0D7A5F] transition"
                      >
                        <span className="font-semibold truncate">{emp.name}</span>
                        <span className="text-[10px] text-[#71717A] shrink-0 font-mono">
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
      {activeTab === "employees" && (
        <div className="space-y-4">
          {/* Sub-view switcher: Table vs Org Chart & Search Bar */}
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div className="flex items-center gap-1.5 bg-[#F4F4F5] p-1 rounded-lg">
              {(["all", "technicians", "office", "on_leave"] as const).map((st) => (
                <button
                  key={st}
                  onClick={() => setEmployeeSubTab(st)}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold capitalize transition ${
                    employeeSubTab === st
                      ? "bg-white text-[#18181B] shadow-2xs font-bold"
                      : "text-[#71717A] hover:text-[#18181B]"
                  }`}
                >
                  {st.replace("_", " ")}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2.5 flex-1 max-w-lg justify-end">
              {/* Search Bar for Searching Employees */}
              <div className="relative w-full max-w-xs">
                <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  placeholder="Search by name, role, dept, phone..."
                  value={employeeSearchTerm}
                  onChange={(e) => setEmployeeSearchTerm(e.target.value)}
                  className="w-full pl-9 pr-7 py-1.5 rounded-xl border border-[#D4D4D8] text-xs bg-white focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] placeholder:text-zinc-400 transition"
                />
                {employeeSearchTerm && (
                  <button
                    type="button"
                    onClick={() => setEmployeeSearchTerm("")}
                    className="absolute right-2.5 top-2 text-zinc-400 hover:text-zinc-600 text-xs"
                    title="Clear search"
                  >
                    ✕
                  </button>
                )}
              </div>

              <button
                onClick={() => setIsOrgChartOpen(!isOrgChartOpen)}
                className={`h-8 px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 border transition shrink-0 ${
                  isOrgChartOpen
                    ? "bg-[#18181B] text-white border-[#18181B]"
                    : "bg-white text-[#18181B] border-[#E4E4E7] hover:bg-[#F4F4F5]"
                }`}
              >
                <FolderTree className="w-3.5 h-3.5" />
                {isOrgChartOpen ? "Show Dense Table" : "View Org Hierarchy"}
              </button>
            </div>
          </div>

          {/* Org Chart Tree View */}
          {isOrgChartOpen ? (
            <div className="bg-white rounded-xl border border-[#E4E4E7] p-6 shadow-xs space-y-4">
              <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                Organizational Hierarchy & Reporting Lines
              </h3>
              <div className="space-y-4">
                {orgTree.map((rootNode: any) => (
                  <div key={rootNode.id} className="p-4 bg-[#F9FAFB] rounded-xl border border-[#EDEDED] space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2.5">
                        <div className="w-7 h-7 rounded-full bg-[#18181B] text-white flex items-center justify-center font-bold text-xs">
                          {rootNode.name[0]}
                        </div>
                        <div>
                          <Link
                            href={`/hrm/employees/${rootNode.id}`}
                            className="font-bold text-xs text-[#0D7A5F] hover:underline"
                          >
                            {rootNode.name}
                          </Link>
                          <span className="text-[11px] text-[#71717A] ml-2">
                            {rootNode.designation || rootNode.role} ({rootNode.department})
                          </span>
                        </div>
                      </div>
                      <StatusBadge status={rootNode.status} />
                    </div>

                    {/* Direct Reports */}
                    {rootNode.directReports && rootNode.directReports.length > 0 && (
                      <div className="ml-6 pl-4 border-l-2 border-[#0D7A5F]/30 space-y-2">
                        {rootNode.directReports.map((dr: any) => (
                          <div
                            key={dr.id}
                            className="p-2.5 bg-white rounded-lg border border-[#EDEDED] flex items-center justify-between text-xs"
                          >
                            <div className="flex items-center gap-2">
                              <span className="text-[#0D7A5F] font-mono font-bold">↳</span>
                              <Link
                                href={`/hrm/employees/${dr.id}`}
                                className="font-bold text-[#18181B] hover:text-[#0D7A5F]"
                              >
                                {dr.name}
                              </Link>
                              <span className="text-[11px] text-[#71717A]">
                                {dr.designation || dr.role}
                              </span>
                            </div>
                            <StatusBadge status={dr.status} />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            /* Dense Employee Table (per 04-DESIGN.md Section 2) */
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-[#F4F4F5] text-[#71717A] border-b border-[#E4E4E7]">
                    <tr>
                      <th className="p-3 font-semibold">Employee</th>
                      <th className="p-3 font-semibold">Designation</th>
                      <th className="p-3 font-semibold">Department</th>
                      <th className="p-3 font-semibold">Reporting Manager</th>
                      <th className="p-3 font-semibold">Status</th>
                      <th className="p-3 font-semibold text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {filteredEmployees.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-12 px-4 text-center">
                          <div className="w-10 h-10 rounded-full bg-zinc-100 text-zinc-400 flex items-center justify-center mx-auto mb-2">
                            <Users className="w-5 h-5" />
                          </div>
                          <p className="text-xs font-bold text-zinc-700">No employees found</p>
                          <p className="text-[11px] text-zinc-400 mt-0.5">
                            {employeeSearchTerm
                              ? `No employee records match "${employeeSearchTerm}". Try checking your spelling or clear search.`
                              : "No employees in this category."}
                          </p>
                          {employeeSearchTerm && (
                            <button
                              type="button"
                              onClick={() => setEmployeeSearchTerm("")}
                              className="mt-2.5 px-3 py-1 rounded-lg border border-zinc-300 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 transition"
                            >
                              Clear Search
                            </button>
                          )}
                        </td>
                      </tr>
                    ) : (
                      filteredEmployees.map((emp) => {
                        const empInitials = emp.name
                          .split(" ")
                          .map((n: string) => n[0])
                          .join("")
                          .slice(0, 2)
                          .toUpperCase();
                        return (
                          <tr key={emp.id} className="hover:bg-[#F9FAFB] transition">
                            <td className="p-3">
                              <div className="flex items-center gap-2.5">
                                <div className="w-7 h-7 rounded-full bg-[#0D7A5F] text-white flex items-center justify-center font-bold text-[10px] shrink-0">
                                  {empInitials}
                                </div>
                                <div>
                                  <Link
                                    href={`/hrm/employees/${emp.id}`}
                                    className="font-bold text-[#0D7A5F] hover:underline block"
                                  >
                                    {emp.name}
                                  </Link>
                                  <span className="text-[10px] text-[#71717A]">{emp.phone}</span>
                                </div>
                              </div>
                            </td>
                            <td className="p-3 font-semibold text-[#18181B]">{emp.designation || emp.role}</td>
                            <td className="p-3 text-[#71717A]">{emp.department}</td>
                            <td className="p-3 font-medium text-[#18181B]">
                              {emp.reportingManager ? emp.reportingManager.name : <span className="text-[#71717A]">—</span>}
                            </td>
                            <td className="p-3">
                              <StatusBadge status={emp.status} />
                            </td>
                            <td className="p-3 text-right">
                              <Link
                                href={`/hrm/employees/${emp.id}`}
                                className="px-2.5 py-1 text-xs font-semibold text-[#0D7A5F] bg-emerald-50 hover:bg-emerald-100 rounded-lg border border-emerald-200 transition inline-flex items-center gap-1"
                              >
                                <Eye className="w-3 h-3" />
                                Profile
                              </Link>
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
      {/* TAB 3: LEAVE MANAGEMENT (REQUESTS, APPROVALS, BALANCES & HOLIDAYS)         */}
      {/* ========================================================================= */}
      {activeTab === "leave" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div className="flex items-center gap-1.5 bg-[#F4F4F5] p-1 rounded-lg">
              <button
                onClick={() => setLeaveSubTab("pending")}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                  leaveSubTab === "pending"
                    ? "bg-white text-[#18181B] shadow-2xs font-bold"
                    : "text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                Pending My Approval ({leaveRequests.filter((r) => r.status === "Pending").length})
              </button>
              <button
                onClick={() => setLeaveSubTab("all")}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                  leaveSubTab === "all"
                    ? "bg-white text-[#18181B] shadow-2xs font-bold"
                    : "text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                All Requests ({leaveRequests.length})
              </button>
              <button
                onClick={() => setLeaveSubTab("holidays")}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                  leaveSubTab === "holidays"
                    ? "bg-white text-[#18181B] shadow-2xs font-bold"
                    : "text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                Company Holiday Calendar ({holidays.length})
              </button>
            </div>
          </div>

          {leaveSubTab === "holidays" ? (
            <div className="bg-white rounded-xl border border-[#E4E4E7] p-5 shadow-xs space-y-3">
              <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                Company Holiday Calendar
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {holidays.map((h) => (
                  <div
                    key={h.id}
                    className="p-3 bg-[#F9FAFB] rounded-xl border border-[#EDEDED] flex items-center justify-between text-xs"
                  >
                    <div>
                      <p className="font-bold text-[#18181B]">{h.name}</p>
                      <p className="text-[11px] text-[#71717A]">{h.description}</p>
                    </div>
                    <span className="font-mono font-bold text-[#0D7A5F] bg-white px-2.5 py-1 rounded border">
                      {formatDateTime(h.date)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-[#F4F4F5] text-[#71717A] border-b border-[#E4E4E7]">
                    <tr>
                      <th className="p-3 font-semibold">Employee</th>
                      <th className="p-3 font-semibold">Leave Type</th>
                      <th className="p-3 font-semibold">Dates (Duration)</th>
                      <th className="p-3 font-semibold">Reason</th>
                      <th className="p-3 font-semibold">Status</th>
                      <th className="p-3 font-semibold text-right">Approval Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {leaveRequests.map((req) => (
                      <tr key={req.id} className="hover:bg-[#F9FAFB] transition">
                        <td className="p-3 font-bold text-[#18181B]">{req.employee?.name}</td>
                        <td className="p-3 font-semibold text-[#0D7A5F]">{req.leaveType?.name}</td>
                        <td className="p-3">
                          <span className="font-mono text-[#18181B]">
                            {formatDateTime(req.startDate)} → {formatDateTime(req.endDate)}
                          </span>
                          <span className="text-[10px] text-[#71717A] block font-bold">
                            {req.daysCount} working days
                          </span>
                        </td>
                        <td className="p-3 text-[#52525B] max-w-xs truncate">{req.reason}</td>
                        <td className="p-3">
                          <StatusBadge status={req.status} />
                        </td>
                        <td className="p-3 text-right">
                          {req.status === "Pending" &&
                          (canManageEmployees || req.employee?.reportingManagerId === activeUser?.id) ? (
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                onClick={() => handleApproveLeave(req.id)}
                                className="px-2.5 py-1 text-xs font-bold text-white bg-[#0D7A5F] hover:bg-[#0A624C] rounded-lg shadow-2xs transition"
                              >
                                Approve
                              </button>
                              <button
                                onClick={() => handleRejectLeave(req.id)}
                                className="px-2 py-1 text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 rounded-lg border border-rose-200 transition"
                              >
                                Reject
                              </button>
                            </div>
                          ) : req.status === "Pending" ? (
                            <span className="text-[11px] text-[#71717A]">
                              Awaiting HR / reporting manager
                            </span>
                          ) : (
                            <span className="text-[11px] text-[#71717A]">
                              {req.approvedBy ? `By ${req.approvedBy}` : "Processed"}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 4: ASSETS MANAGEMENT REGISTER                                         */}
      {/* ========================================================================= */}
      {activeTab === "assets" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div className="flex items-center gap-1.5 bg-[#F4F4F5] p-1 rounded-lg">
              {(["All", "Assigned", "In Storage", "Under Repair"] as const).map((st) => (
                <button
                  key={st}
                  onClick={() => setAssetSubTab(st)}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                    assetSubTab === st
                      ? "bg-white text-[#18181B] shadow-2xs font-bold"
                      : "text-[#71717A] hover:text-[#18181B]"
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>

          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-[#F4F4F5] text-[#71717A] border-b border-[#E4E4E7]">
                  <tr>
                    <th className="p-3 font-semibold">Asset Tag</th>
                    <th className="p-3 font-semibold">Name & Description</th>
                    <th className="p-3 font-semibold">Category</th>
                    <th className="p-3 font-semibold">Current Possession</th>
                    <th className="p-3 font-semibold">Status</th>
                    <th className="p-3 font-semibold text-right">Handover Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {assets.map((ast) => {
                    const currentAssignment = ast.assignments?.[0];
                    return (
                      <tr key={ast.id} className="hover:bg-[#F9FAFB] transition">
                        <td className="p-3 font-mono font-bold text-[#18181B]">{ast.tag}</td>
                        <td className="p-3 font-bold text-[#18181B]">
                          {ast.name}
                          {ast.registrationNo ? (
                            <span className="block text-[11px] font-mono font-bold text-[#0D7A5F]">
                              Reg: {ast.registrationNo}
                            </span>
                          ) : null}
                        </td>
                        <td className="p-3 text-[#71717A]">{ast.category}</td>
                        <td className="p-3">
                          {ast.status === "Assigned" && currentAssignment ? (
                            <Link
                              href={`/hrm/employees/${currentAssignment.employee?.id}`}
                              className="font-semibold text-[#0D7A5F] hover:underline block"
                            >
                              {currentAssignment.employee?.name}
                            </Link>
                          ) : (
                            <span className="text-[#71717A]">In Warehouse Storage</span>
                          )}
                        </td>
                        <td className="p-3">
                          <StatusBadge status={ast.status} />
                        </td>
                        <td className="p-3 text-right">
                          {!canManageEmployees ? (
                            <span className="text-[11px] text-[#71717A]">—</span>
                          ) : ast.status === "Assigned" ? (
                            <button
                              onClick={() => handleReturnAsset(ast.id)}
                              className="px-2.5 py-1 text-xs font-semibold text-amber-800 bg-amber-50 hover:bg-amber-100 rounded-lg border border-amber-200 transition inline-flex items-center gap-1"
                            >
                              <RotateCcw className="w-3 h-3" />
                              Return Asset
                            </button>
                          ) : (
                            <button
                              onClick={() => setAssignTargetAsset(ast)}
                              className="px-2.5 py-1 text-xs font-semibold text-white bg-[#0D7A5F] hover:bg-[#0A624C] rounded-lg transition inline-flex items-center gap-1"
                            >
                              <UserCheck className="w-3 h-3" />
                              Assign Staff
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 5: RECRUITMENT / ATS (KANBAN PIPELINE & REQUISITIONS)                  */}
      {/* ========================================================================= */}
      {activeTab === "recruitment" && (
        <div className="space-y-4">
          {/* Top Controls & Filter Bar */}
          <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-xs flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="flex items-center gap-1 bg-[#F4F4F5] p-1 rounded-lg">
                <button
                  onClick={() => setAtsView("pipeline")}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                    atsView === "pipeline"
                      ? "bg-white text-[#18181B] shadow-2xs font-bold"
                      : "text-[#71717A] hover:text-[#18181B]"
                  }`}
                >
                  Candidate Pipeline (Kanban)
                </button>
                <button
                  onClick={() => setAtsView("requisitions")}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                    atsView === "requisitions"
                      ? "bg-white text-[#18181B] shadow-2xs font-bold"
                      : "text-[#71717A] hover:text-[#18181B]"
                  }`}
                >
                  Job Requisitions ({requisitions.length})
                </button>
              </div>

              {atsView === "pipeline" && (
                <div className="flex items-center gap-2 flex-wrap">
                  {/* Requisition Filter */}
                  <select
                    value={selectedRequisitionFilter}
                    onChange={(e) => setSelectedRequisitionFilter(e.target.value)}
                    className="h-8 px-2.5 bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-xs font-medium text-[#18181B] focus:outline-hidden"
                  >
                    <option value="all">All Requisitions ({candidates.length})</option>
                    {requisitions.map((req) => (
                      <option key={req.id} value={req.id}>
                        {req.role} ({req.requisitionNumber})
                      </option>
                    ))}
                  </select>

                  {/* Candidate Search */}
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      placeholder="Search candidate, phone, email..."
                      value={candidateSearch}
                      onChange={(e) => setCandidateSearch(e.target.value)}
                      className="h-8 pl-8 pr-2.5 bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-xs placeholder:text-[#71717A] text-[#18181B] focus:outline-hidden w-52 md:w-64"
                    />
                    {candidateSearch && (
                      <button
                        onClick={() => setCandidateSearch("")}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-[#71717A] hover:text-[#18181B]"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {atsView === "requisitions" ? (
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-[#F4F4F5] text-[#71717A] border-b border-[#E4E4E7]">
                    <tr>
                      <th className="p-3 font-semibold">Req #</th>
                      <th className="p-3 font-semibold">Role Title</th>
                      <th className="p-3 font-semibold">Department</th>
                      <th className="p-3 font-semibold">Headcount</th>
                      <th className="p-3 font-semibold">Candidates</th>
                      <th className="p-3 font-semibold">Justification</th>
                      <th className="p-3 font-semibold">Status</th>
                      <th className="p-3 font-semibold text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {requisitions.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="p-8 text-center text-xs text-[#71717A]">
                          No job requisitions found. Raise a requisition to start hiring.
                        </td>
                      </tr>
                    ) : (
                      requisitions.map((req) => {
                        const reqCandidatesCount = candidates.filter((c) => c.requisitionId === req.id).length;
                        return (
                          <tr key={req.id} className="hover:bg-[#F9FAFB] transition">
                            <td className="p-3 font-mono font-bold text-[#18181B]">{req.requisitionNumber}</td>
                            <td className="p-3 font-bold text-[#18181B]">{req.role}</td>
                            <td className="p-3 text-[#71717A]">{req.department}</td>
                            <td className="p-3 font-mono font-bold">{req.headcount}</td>
                            <td className="p-3">
                              <span
                                onClick={() => {
                                  setSelectedRequisitionFilter(req.id);
                                  setAtsView("pipeline");
                                }}
                                className="inline-flex items-center gap-1 cursor-pointer font-bold text-[#0D7A5F] hover:underline"
                              >
                                {reqCandidatesCount} applicant{reqCandidatesCount === 1 ? "" : "s"}
                              </span>
                            </td>
                            <td className="p-3 text-[#52525B] max-w-xs truncate">{req.reason}</td>
                            <td className="p-3">
                              <StatusBadge status={req.status} />
                            </td>
                            <td className="p-3 text-right">
                              <div className="flex items-center justify-end gap-1.5">
                                {req.status === "Draft" && canManageEmployees ? (
                                  <button
                                    onClick={() => handleApproveRequisition(req.id)}
                                    className="px-2.5 py-1 text-xs font-bold text-white bg-[#0D7A5F] hover:bg-[#0A624C] rounded-lg transition"
                                  >
                                    Approve Requisition
                                  </button>
                                ) : req.status === "Draft" ? (
                                  <span className="text-[11px] text-[#71717A]">Awaiting HR approval</span>
                                ) : (
                                  <>
                                    <span className="text-[11px] text-emerald-800 font-bold mr-2">
                                      ✓ {req.approvedBy || "Approved"}
                                    </span>
                                    <button
                                      onClick={() => {
                                        setSelectedRequisitionFilter(req.id);
                                        setCandidateDefaultStage("Applied");
                                        setShowAddCandidateDrawer(true);
                                      }}
                                      className="px-2 py-1 text-[11px] font-semibold text-[#0D7A5F] bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg transition inline-flex items-center gap-1"
                                    >
                                      <Plus className="w-3 h-3" />
                                      Add Candidate
                                    </button>
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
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
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3 items-start">
                  {stages.map((stage) => {
                    const stageCandidates = filteredCandidates.filter((c) => c.stage === stage);
                    return (
                      <div
                        key={stage}
                        className="bg-[#F9FAFB] rounded-xl border border-[#EDEDED] p-3 space-y-3 min-h-[460px] flex flex-col justify-between"
                      >
                        <div className="space-y-3">
                          <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
                            <div className="flex items-center gap-1.5">
                              <span className="font-bold text-xs text-[#18181B]">{stage}</span>
                              <span className="text-[10px] font-mono font-bold bg-white px-2 py-0.5 rounded border border-[#E4E4E7] text-[#71717A]">
                                {stageCandidates.length}
                              </span>
                            </div>
                            {canManageEmployees && (
                              <button
                                onClick={() => {
                                  setCandidateDefaultStage(stage);
                                  setShowAddCandidateDrawer(true);
                                }}
                                className="w-5 h-5 rounded hover:bg-white text-zinc-500 hover:text-emerald-700 flex items-center justify-center transition border border-transparent hover:border-[#E4E4E7]"
                                title={`Add candidate to ${stage}`}
                              >
                                <Plus className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>

                          <div className="space-y-2.5">
                            {stageCandidates.length === 0 ? (
                              <div className="border border-dashed border-[#D4D4D8] rounded-xl p-4 text-center space-y-2 bg-white/60">
                                <p className="text-[11px] text-[#A1A1AA]">No candidates in {stage}</p>
                                {canManageEmployees && (
                                  <button
                                    onClick={() => {
                                      setCandidateDefaultStage(stage);
                                      setShowAddCandidateDrawer(true);
                                    }}
                                    className="px-2.5 py-1 text-[11px] font-semibold text-[#0D7A5F] hover:bg-emerald-50 rounded-md border border-[#0D7A5F]/20 transition inline-flex items-center gap-1"
                                  >
                                    <Plus className="w-3 h-3" />
                                    Add Candidate
                                  </button>
                                )}
                              </div>
                            ) : (
                              stageCandidates.map((cand) => (
                                <div
                                  key={cand.id}
                                  className="bg-white p-3 rounded-xl border border-[#EDEDED] shadow-2xs hover:border-[#0D7A5F]/60 transition space-y-2"
                                >
                                  <div className="flex items-start justify-between gap-1">
                                    <div>
                                      <Link
                                        href={`/hrm/recruitment/candidates/${cand.id}`}
                                        className="font-bold text-xs text-[#18181B] hover:text-[#0D7A5F] transition"
                                      >
                                        {cand.name}
                                      </Link>
                                      <p className="text-[11px] text-[#71717A] truncate">
                                        {cand.requisition?.role || "General Applicant"}
                                      </p>
                                    </div>
                                    <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-zinc-100 text-zinc-600 shrink-0">
                                      {cand.requisition?.department || "HR"}
                                    </span>
                                  </div>

                                  <div className="text-[10px] text-[#71717A] space-y-0.5 pt-1 border-t border-[#F4F4F5]">
                                    <div className="flex items-center justify-between">
                                      <span>{cand.phone}</span>
                                      {cand.email && <span className="truncate max-w-[110px]">{cand.email}</span>}
                                    </div>
                                    {cand.notes && (
                                      <p className="text-[10px] text-zinc-500 italic line-clamp-1 pt-0.5">
                                        &ldquo;{cand.notes}&rdquo;
                                      </p>
                                    )}
                                  </div>

                                  {/* ATS Stage Transition Actions (mutations require hrm.manage_employees) */}
                                  {canManageEmployees && (
                                  <div className="pt-2 border-t border-[#F4F4F5] space-y-1.5">
                                    {stage === "Applied" && (
                                      <button
                                        onClick={() => handleUpdateCandidateStage(cand.id, "Screening")}
                                        className="w-full py-1 px-2 rounded-lg bg-zinc-50 hover:bg-emerald-50 text-zinc-700 hover:text-emerald-700 border border-zinc-200 hover:border-emerald-300 text-[11px] font-semibold transition flex items-center justify-center gap-1"
                                      >
                                        Move to Screening →
                                      </button>
                                    )}

                                    {stage === "Screening" && (
                                      <div className="grid grid-cols-2 gap-1.5">
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Applied")}
                                          className="py-1 px-1.5 rounded-lg bg-zinc-50 hover:bg-zinc-100 text-zinc-600 border border-zinc-200 text-[10px] font-semibold transition"
                                        >
                                          ← Applied
                                        </button>
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Interview")}
                                          className="py-1 px-1.5 rounded-lg bg-zinc-50 hover:bg-emerald-50 text-zinc-700 hover:text-emerald-700 border border-zinc-200 hover:border-emerald-300 text-[10px] font-semibold transition"
                                        >
                                          Interview →
                                        </button>
                                      </div>
                                    )}

                                    {stage === "Interview" && (
                                      <div className="grid grid-cols-2 gap-1.5">
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Screening")}
                                          className="py-1 px-1.5 rounded-lg bg-zinc-50 hover:bg-zinc-100 text-zinc-600 border border-zinc-200 text-[10px] font-semibold transition"
                                        >
                                          ← Screening
                                        </button>
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Offer")}
                                          className="py-1 px-1.5 rounded-lg bg-zinc-50 hover:bg-emerald-50 text-zinc-700 hover:text-emerald-700 border border-zinc-200 hover:border-emerald-300 text-[10px] font-semibold transition"
                                        >
                                          Offer →
                                        </button>
                                      </div>
                                    )}

                                    {stage === "Offer" && (
                                      <div className="grid grid-cols-2 gap-1.5">
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Interview")}
                                          className="py-1 px-1.5 rounded-lg bg-zinc-50 hover:bg-zinc-100 text-zinc-600 border border-zinc-200 text-[10px] font-semibold transition"
                                        >
                                          ← Interview
                                        </button>
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Hired")}
                                          className="py-1 px-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-bold shadow-2xs transition"
                                        >
                                          ✓ Mark Hired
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
                                          className="w-full py-1.5 px-2 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-[11px] font-bold shadow-xs transition flex items-center justify-center gap-1.5"
                                        >
                                          <UserPlus className="w-3.5 h-3.5" />
                                          Onboard as Employee
                                        </button>
                                        <button
                                          onClick={() => handleUpdateCandidateStage(cand.id, "Offer")}
                                          className="w-full text-center text-[10px] text-zinc-400 hover:text-zinc-600 py-0.5 transition"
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

                        {/* Column footer */}
                        {canManageEmployees && (
                          <div className="pt-2 border-t border-[#E4E4E7]/60 text-center">
                            <button
                              onClick={() => {
                                setCandidateDefaultStage(stage);
                                setShowAddCandidateDrawer(true);
                              }}
                              className="text-[11px] text-[#71717A] hover:text-[#0D7A5F] font-medium transition inline-flex items-center gap-1"
                            >
                              <Plus className="w-3 h-3" />
                              Add candidate
                            </button>
                          </div>
                        )}
                      </div>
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
        <div className="space-y-6">
          {/* Sub-navigation for Attendance */}
          <div className="flex items-center gap-2 border-b border-zinc-200 pb-3 flex-wrap">
            <button
              type="button"
              onClick={() => setAttendanceViewMode("sheet")}
              className={`px-4 py-2 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                attendanceViewMode === "sheet"
                  ? "bg-[#0D7A5F] text-white shadow-xs"
                  : "bg-white text-zinc-600 border border-zinc-200 hover:bg-zinc-50"
              }`}
            >
              <Calendar className="w-3.5 h-3.5" />
              Detailed Attendance Sheet
            </button>

            <button
              type="button"
              onClick={() => setAttendanceViewMode("register")}
              className={`px-4 py-2 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                attendanceViewMode === "register"
                  ? "bg-[#0D7A5F] text-white shadow-xs"
                  : "bg-white text-zinc-600 border border-zinc-200 hover:bg-zinc-50"
              }`}
            >
              <CalendarDays className="w-3.5 h-3.5" />
              Monthly Register
            </button>

            <button
              type="button"
              onClick={() => setAttendanceRecordOpen(true)}
              className="px-4 py-2 rounded-lg text-xs font-bold transition flex items-center gap-1.5 bg-white text-zinc-600 border border-zinc-200 hover:bg-zinc-50"
            >
              <CalendarDays className="w-3.5 h-3.5" />
              Employee Record
            </button>

            <button
              type="button"
              onClick={() => setAttendanceViewMode("manual")}
              className={`px-4 py-2 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                attendanceViewMode === "manual"
                  ? "bg-[#0D7A5F] text-white shadow-xs"
                  : "bg-white text-zinc-600 border border-zinc-200 hover:bg-zinc-50"
              }`}
            >
              <Plus className="w-3.5 h-3.5" />
              Manual Attendance
            </button>

            <button
              type="button"
              onClick={() => setAttendanceViewMode("sites")}
              className={`px-4 py-2 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                attendanceViewMode === "sites"
                  ? "bg-[#0D7A5F] text-white shadow-xs"
                  : "bg-white text-zinc-600 border border-zinc-200 hover:bg-zinc-50"
              }`}
            >
              <MapPin className="w-3.5 h-3.5" />
              Geofence Sites ({zones.length})
            </button>

            <button
              type="button"
              onClick={() => setAttendanceViewMode("logs")}
              className={`px-4 py-2 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                attendanceViewMode === "logs"
                  ? "bg-[#0D7A5F] text-white shadow-xs"
                  : "bg-white text-zinc-600 border border-zinc-200 hover:bg-zinc-50"
              }`}
            >
              <Clock className="w-3.5 h-3.5" />
              Raw Audit Logs
            </button>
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
            /* Attendance Audit Log Table & Flagged Review Console */
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden flex flex-col w-full">
              <div className="p-4 border-b border-[#E4E4E7] flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setAttendanceSubTab("all")}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                      attendanceSubTab === "all"
                        ? "bg-[#0D7A5F] text-white shadow-xs"
                        : "bg-[#F4F4F5] text-[#71717A] hover:text-[#18181B]"
                    }`}
                  >
                    All Immutable Logs ({attendanceLogs.length})
                  </button>
                  <button
                    onClick={() => setAttendanceSubTab("flagged")}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                      attendanceSubTab === "flagged"
                        ? "bg-amber-600 text-white shadow-xs"
                        : "bg-[#F4F4F5] text-[#71717A] hover:text-[#18181B]"
                    }`}
                  >
                    <AlertCircle className="w-3.5 h-3.5" />
                    Flagged for Review
                    {flaggedCount > 0 && (
                      <span
                        className={`ml-1 px-1.5 py-0.2 rounded-full text-[10px] ${
                          attendanceSubTab === "flagged"
                            ? "bg-white text-amber-700"
                            : "bg-amber-100 text-amber-800"
                        }`}
                      >
                        {flaggedCount}
                      </span>
                    )}
                  </button>
                </div>
              </div>

              {attendanceSubTab === "flagged" && (
                <div className="bg-amber-50 border-b border-amber-100 px-4 py-2 text-[11px] text-amber-800 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>
                    The entries below were automatically flagged by server-side verification (outside geofence, implausible travel speed, or PIN override after face failure).
                  </span>
                </div>
              )}

              <div className="overflow-x-auto max-h-[480px]">
                <table className="w-full text-xs text-left">
                  <thead className="bg-[#F4F4F5] text-[#71717A] sticky top-0">
                    <tr>
                      <th className="p-3">Time</th>
                      <th className="p-3">Staff</th>
                      <th className="p-3">Zone / GPS</th>
                      {attendanceSubTab === "flagged" ? (
                        <>
                          <th className="p-3">Flag Reason</th>
                          <th className="p-3 text-right">Action</th>
                        </>
                      ) : (
                        <>
                          <th className="p-3">Face</th>
                          <th className="p-3">Liveness</th>
                          <th className="p-3">Geofence</th>
                          <th className="p-3">Outcome</th>
                          <th className="p-3 text-right">Review</th>
                        </>
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {attendanceLogs.length === 0 ? (
                      <tr>
                        <td
                          colSpan={attendanceSubTab === "flagged" ? 5 : 8}
                          className="p-8 text-center text-[#71717A]"
                        >
                          {attendanceSubTab === "flagged"
                            ? "No flagged entries requiring review. All punches are within authorized boundaries."
                            : "No attendance records found."}
                        </td>
                      </tr>
                    ) : (
                      attendanceLogs.map((lg) => (
                        <tr key={lg.id} className="hover:bg-[#F9FAFB]">
                          <td className="p-3 font-mono">{formatDateTime(lg.timestamp)}</td>
                          <td className="p-3">
                            <div className="font-semibold text-[#18181B]">{lg.employee?.name}</div>
                            <div className="text-[10px] text-[#71717A]">{lg.employee?.role || lg.employee?.designation}</div>
                            {lg.source === "manual" && (
                              <span className="inline-flex items-center px-1.5 py-0.5 mt-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[9px] font-bold">
                                MANUAL{lg.createdBy ? ` · ${lg.createdBy}` : ""}
                              </span>
                            )}
                            {lg.source === "machine" && (
                              <span className="inline-flex items-center px-1.5 py-0.5 mt-0.5 rounded bg-blue-50 border border-blue-200 text-blue-800 text-[9px] font-bold">
                                MACHINE
                              </span>
                            )}
                          </td>
                          <td className="p-3">
                            {lg.source === "manual" ? (
                              <div className="text-[11px] text-[#71717A]">HR-entered — no GPS</div>
                            ) : (
                              <>
                                <div className="font-semibold text-[#18181B]">{lg.geofenceZone?.name || "Nearest Zone"}</div>
                                <div className="text-[10px] text-[#71717A] font-mono">
                                  {lg.lat != null ? `${Number(lg.lat).toFixed(4)}, ${Number(lg.lng).toFixed(4)}` : "—"}
                                </div>
                              </>
                            )}
                          </td>
                          {attendanceSubTab === "flagged" ? (
                            <>
                              <td className="p-3 max-w-[280px]">
                                <div className="p-1.5 bg-amber-50 text-amber-900 border border-amber-200 rounded text-[11px] leading-tight">
                                  {lg.flagReason || "Flagged by security heuristics"}
                                </div>
                              </td>
                              <td className="p-3 text-right">
                                <button
                                  onClick={() => setResolveTargetLog(lg)}
                                  className="px-2.5 py-1 bg-[#18181B] hover:bg-[#27272A] text-white font-semibold rounded text-[11px] transition shadow-2xs"
                                >
                                  Resolve Flag
                                </button>
                              </td>
                            </>
                          ) : (
                            <>
                              <td className="p-3 font-mono font-bold">
                                {lg.source === "manual" || lg.faceMatchScore == null
                                  ? "—"
                                  : lg.faceMatchScore > 1
                                    ? `${Number(lg.faceMatchScore).toFixed(1)}%`
                                    : `${(Number(lg.faceMatchScore) * 100).toFixed(1)}%`}
                              </td>
                              <td className="p-3 font-mono">
                                {lg.livenessScore != null
                                  ? `${(Number(lg.livenessScore) * 100).toFixed(0)}%`
                                  : "—"}
                              </td>
                              <td className="p-3">
                                {lg.source === "manual" ? (
                                  <span className="px-2 py-0.5 rounded-full font-bold text-[10px] bg-amber-100 text-amber-800">
                                    MANUAL
                                  </span>
                                ) : (
                                  <span
                                    className={`px-2 py-0.5 rounded-full font-bold text-[10px] ${
                                      lg.withinGeofence
                                        ? "bg-emerald-100 text-emerald-800"
                                        : "bg-rose-100 text-rose-800"
                                    }`}
                                  >
                                    {lg.withinGeofence ? "INSIDE" : "OUTSIDE"}
                                  </span>
                                )}
                              </td>
                              <td className="p-3">
                                <span
                                  className={`px-2 py-0.5 rounded-full font-bold text-[10px] ${
                                    lg.flaggedForReview
                                      ? "bg-amber-100 text-amber-800"
                                      : lg.result === "pass"
                                      ? "bg-emerald-100 text-emerald-800"
                                      : "bg-rose-100 text-rose-800"
                                  }`}
                                >
                                  {lg.flaggedForReview ? "FLAGGED" : lg.result?.toUpperCase()}
                                </span>
                              </td>
                              <td className="p-3 text-right">
                                {lg.flaggedForReview ? (
                                  <button
                                    onClick={() => setResolveTargetLog(lg)}
                                    className="px-2 py-1 bg-amber-100 hover:bg-amber-200 text-amber-900 font-bold rounded text-[10px] transition"
                                  >
                                    Review
                                  </button>
                                ) : (
                                  <span className="text-[10px] text-[#A1A1AA]">Clean</span>
                                )}
                              </td>
                            </>
                          )}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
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
      {activeTab === "payroll" && (
        <div className="space-y-4">
          <div className="flex items-center gap-2 border-b border-zinc-200 pb-3 flex-wrap">
            <button
              type="button"
              onClick={() => setPayrollSubTab("cycles")}
              className={`px-4 py-2 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                payrollSubTab === "cycles"
                  ? "bg-[#0D7A5F] text-white shadow-xs"
                  : "bg-white text-zinc-600 border border-zinc-200 hover:bg-zinc-50"
              }`}
            >
              <CreditCard className="w-3.5 h-3.5" />
              Payroll Cycles
            </button>
            <button
              type="button"
              onClick={() => setPayrollSubTab("setup")}
              className={`px-4 py-2 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                payrollSubTab === "setup"
                  ? "bg-[#0D7A5F] text-white shadow-xs"
                  : "bg-white text-zinc-600 border border-zinc-200 hover:bg-zinc-50"
              }`}
            >
              <DollarSign className="w-3.5 h-3.5" />
              Payroll Setup (Salary, Tax &amp; EOBI)
            </button>
          </div>

          {payrollSubTab === "setup" ? (
            <PayrollSetupPanel
              employees={employees}
              onSaved={(updated) => setEmployees(updated)}
            />
          ) : (
          <>
          {/* Quick Metrics Header */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-2xs space-y-1">
              <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">Payroll Cycles</span>
              <p className="text-base font-bold text-[#18181B] font-mono">{payrollRuns.length}</p>
              <span className="text-[10px] text-[#71717A]">Draft & processed runs</span>
            </div>

            <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-2xs space-y-1">
              <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">Active Staff Enrolled</span>
              <p className="text-base font-bold text-[#18181B] font-mono">{employees.length}</p>
              <span className="text-[10px] text-[#71717A]">Eligible for salary payout</span>
            </div>

            <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-2xs space-y-1">
              <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">Pending Approval</span>
              <p className="text-base font-bold text-amber-700 font-mono">
                {payrollRuns.filter((r) => r.status === "Draft").length}
              </p>
              <span className="text-[10px] text-[#71717A]">Draft cycles awaiting signoff</span>
            </div>

            <div className="bg-emerald-50 p-3.5 rounded-xl border border-emerald-200 shadow-2xs space-y-1">
              <span className="text-[10px] uppercase font-bold text-emerald-800 tracking-wider">Total Disbursed (YTD)</span>
              <p className="text-base font-bold text-[#0D7A5F] font-mono">
                {formatCurrency(
                  payrollRuns
                    .filter((r) => r.status === "Paid")
                    .reduce((acc, curr) => acc + Number(curr.totalNet || 0), 0)
                )}
              </p>
              <span className="text-[10px] text-emerald-700">Processed via WPS transfers</span>
            </div>
          </div>

          {/* Cycles Table Card */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="p-4 border-b border-[#E4E4E7] flex items-center justify-between flex-wrap gap-2">
              <div>
                <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                  Monthly Payroll Cycles (Draft → Approved → Paid)
                </h3>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  Click on any cycle or &ldquo;View Breakdown&rdquo; to inspect individual employee compensation, attendance records, and payslips.
                </p>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-[#F4F4F5] text-[#71717A] border-b border-[#E4E4E7]">
                  <tr>
                    <th className="p-3 font-semibold">Payroll Period</th>
                    <th className="p-3 font-semibold">Staff Count</th>
                    <th className="p-3 font-semibold">Gross Salary</th>
                    <th className="p-3 font-semibold">Advances Recovered</th>
                    <th className="p-3 font-semibold">Net Payout</th>
                    <th className="p-3 font-semibold">Status</th>
                    <th className="p-3 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {payrollRuns.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="p-10 text-center space-y-3">
                        <div className="w-10 h-10 rounded-full bg-zinc-100 flex items-center justify-center mx-auto text-zinc-400">
                          <CreditCard className="w-5 h-5" />
                        </div>
                        <p className="text-xs font-semibold text-[#18181B]">No payroll cycles generated yet</p>
                        <p className="text-[11px] text-[#71717A] max-w-sm mx-auto">
                          {canPayroll
                            ? "Click below to preview employee attendance, advances, and generate your first monthly payroll draft."
                            : "Payroll cycles will appear here once they are generated and approved for disbursement."}
                        </p>
                        {canPayroll && (
                          <button
                            onClick={() => setShowCreatePayrollDrawer(true)}
                            className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs"
                          >
                            <Play className="w-3.5 h-3.5 fill-current" />
                            Generate First Payroll Draft
                          </button>
                        )}
                      </td>
                    </tr>
                  ) : (
                    payrollRuns.map((r) => {
                      const staffCount = r.payslips?.length || 0;
                      return (
                        <tr
                          key={r.id}
                          className="hover:bg-[#F9FAFB] transition cursor-pointer"
                          onClick={() => setSelectedPayrollRunForDetail(r)}
                        >
                          <td className="p-3">
                            <span className="font-bold text-[#18181B] text-xs hover:text-[#0D7A5F] transition">
                              {r.period}
                            </span>
                          </td>
                          <td className="p-3">
                            <span className="inline-flex items-center gap-1 font-mono font-semibold text-[#71717A] bg-zinc-100 px-2 py-0.5 rounded text-[11px]">
                              <Users className="w-3 h-3 text-[#71717A]" />
                              {staffCount} staff
                            </span>
                          </td>
                          <td className="p-3 font-mono">{formatCurrency(r.totalGross)}</td>
                          <td className="p-3 font-mono text-rose-600">
                            {r.totalDeductions > 0 ? `-${formatCurrency(r.totalDeductions)}` : "PKR 0"}
                          </td>
                          <td className="p-3 font-mono font-bold text-emerald-700">{formatCurrency(r.totalNet)}</td>
                          <td className="p-3">
                            <StatusBadge status={r.status} />
                          </td>
                          <td className="p-3 text-right" onClick={(e) => e.stopPropagation()}>
                            <div className="flex items-center justify-end gap-2">
                              <button
                                onClick={() => setSelectedPayrollRunForDetail(r)}
                                className="px-2.5 py-1 bg-white hover:bg-[#F4F4F5] border border-[#E4E4E7] text-[#18181B] rounded-lg text-xs font-semibold inline-flex items-center gap-1 transition shadow-2xs hover:border-[#0D7A5F]"
                              >
                                <Eye className="w-3 h-3 text-[#0D7A5F]" />
                                View Breakdown
                              </button>

                              {r.status === "Draft" && canPayroll ? (
                                <button
                                  onClick={() => handleApprovePayroll(r.id)}
                                  className="px-2.5 py-1 bg-[#18181B] hover:bg-black text-white rounded-lg text-xs font-bold transition shadow-2xs"
                                >
                                  Approve
                                </button>
                              ) : r.status === "Approved" && canDisbursePayroll ? (
                                <button
                                  onClick={() => handleDisbursePayroll(r.id)}
                                  className="px-2.5 py-1 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-2xs inline-flex items-center gap-1"
                                >
                                  <CreditCard className="w-3 h-3" />
                                  Disburse via WPS
                                </button>
                              ) : r.status === "Paid" ? (
                                <span className="text-emerald-800 font-bold text-[11px] inline-flex items-center gap-1">
                                  <CheckCircle2 className="w-3 h-3" />
                                  Disbursed
                                </span>
                              ) : (
                                <span className="text-[11px] text-[#71717A]">
                                  {r.status === "Draft" ? "Awaiting approval" : "Awaiting disbursement"}
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
          </>
          )}
        </div>
      )}

      {activeTab === "fines" && <FinesPanel />}

      {/* ========================================================================= */}
      {/* TAB 9: STAFF ADVANCES LEDGER & DISBURSEMENTS                              */}
      {/* ========================================================================= */}
      {activeTab === "advances" && (
        <div className="space-y-4">
          {/* Quick Metrics */}
          {(() => {
            const activeAdvances = advances.filter((a) => a.status === "approved");
            const recoveredAdvances = advances.filter((a) => a.status === "recovered");
            const totalOutstanding = activeAdvances.reduce((acc, curr) => acc + Number(curr.amount || 0), 0);
            const totalRecovered = recoveredAdvances.reduce((acc, curr) => acc + Number(curr.amount || 0), 0);
            const uniqueStaffCount = new Set(activeAdvances.map((a) => a.employeeId)).size;

            return (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-2xs space-y-1">
                  <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">
                    Outstanding Advances
                  </span>
                  <p className="text-base font-bold text-amber-700 font-mono">{formatCurrency(totalOutstanding)}</p>
                  <span className="text-[10px] text-[#71717A]">{uniqueStaffCount} staff with active balance</span>
                </div>

                <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-2xs space-y-1">
                  <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">
                    Total Advances Recovered
                  </span>
                  <p className="text-base font-bold text-[#0D7A5F] font-mono">{formatCurrency(totalRecovered)}</p>
                  <span className="text-[10px] text-[#71717A]">Recovered via payroll deductions</span>
                </div>

                <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-2xs space-y-1">
                  <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">
                    Total Advances Recorded
                  </span>
                  <p className="text-base font-bold text-[#18181B] font-mono">{advances.length}</p>
                  <span className="text-[10px] text-[#71717A]">Ledger entries on Account 11202 (Employee Advances)</span>
                </div>
              </div>
            );
          })()}

          {/* Advances Ledger Table */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="p-4 border-b border-[#E4E4E7] flex items-center justify-between flex-wrap gap-2">
              <div>
                <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                  Staff Salary Advance Ledger
                </h3>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  Staff advances are automatically debited to Account 11202 (Employee Advances Receivable) and recovered in monthly payroll runs.
                </p>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-[#F4F4F5] text-[#71717A] border-b border-[#E4E4E7]">
                  <tr>
                    <th className="p-3 font-semibold">Date</th>
                    <th className="p-3 font-semibold">Employee</th>
                    <th className="p-3 font-semibold">Department</th>
                    <th className="p-3 font-semibold">Advance Amount</th>
                    <th className="p-3 font-semibold">Reason / Purpose</th>
                    <th className="p-3 font-semibold">Status</th>
                    <th className="p-3 font-semibold text-right">Approved By</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {advances.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="p-10 text-center space-y-3">
                        <div className="w-10 h-10 rounded-full bg-zinc-100 flex items-center justify-center mx-auto text-zinc-400">
                          <CreditCard className="w-5 h-5" />
                        </div>
                        <p className="text-xs font-semibold text-[#18181B]">No salary advances recorded</p>
                        <p className="text-[11px] text-[#71717A] max-w-sm mx-auto">
                          Disburse staff advances safely with automated accounting entries and monthly payroll deduction tracking.
                        </p>
                        <button
                          onClick={() => {
                            if (employees.length > 0 && !advanceEmpId) setAdvanceEmpId(employees[0].id);
                            setShowAdvanceModal(true);
                          }}
                          className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          Issue First Advance
                        </button>
                      </td>
                    </tr>
                  ) : (
                    advances.map((adv) => (
                      <tr key={adv.id} className="hover:bg-[#F9FAFB] transition">
                        <td className="p-3 font-mono text-[#71717A]">{formatDateTime(adv.createdAt)}</td>
                        <td className="p-3">
                          <p className="font-bold text-[#18181B]">{adv.employee?.name || "Staff"}</p>
                          <p className="text-[10px] text-[#71717A]">{adv.employee?.designation || adv.employee?.role}</p>
                        </td>
                        <td className="p-3 text-[#71717A]">{adv.employee?.department || "Operations"}</td>
                        <td className="p-3 font-mono font-bold text-amber-700">{formatCurrency(adv.amount)}</td>
                        <td className="p-3 text-[#52525B] max-w-xs truncate">{adv.notes || "Salary advance"}</td>
                        <td className="p-3">
                          <StatusBadge status={adv.status} />
                        </td>
                        <td className="p-3 text-right">
                          <span className="text-[11px] font-semibold text-[#18181B]">
                            {adv.approvedBy || "Admin"}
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

