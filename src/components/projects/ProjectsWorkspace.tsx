"use client";

import React, { useEffect, useRef, useState, useMemo } from "react";
import PageHeader from "@/components/layout/PageHeader";
import StatusBadge from "@/components/ui/StatusBadge";
import { pktDateString } from "@/lib/pktTime";
import ProgressRing from "@/components/ui/ProgressRing";
import SideDrawer from "@/components/ui/SideDrawer";
import SearchableSelect from "@/components/ui/SearchableSelect";
import ProjectProcurementDrawer from "@/components/projects/ProjectProcurementDrawer";
import BoqProgressModal from "@/components/projects/BoqProgressModal";
import ProjectBillingTab from "@/components/projects/ProjectBillingTab";
import ProjectGanttTab from "@/components/projects/ProjectGanttTab";
import ProjectChangeOrdersTab from "@/components/projects/ProjectChangeOrdersTab";
import ProjectTeamTab, { ProjectTeamMember } from "@/components/projects/ProjectTeamTab";
import ProjectDocumentsTab, {
  ProjectDocument,
  ProjectDeliveryOrder,
} from "@/components/projects/ProjectDocumentsTab";
import ProjectExpensesTab, { ProjectExpense } from "@/components/projects/ProjectExpensesTab";
import ProjectFlowTab from "@/components/projects/ProjectFlowTab";
import ProjectBoqRevisionsTab from "@/components/projects/ProjectBoqRevisionsTab";
import ProjectTrackControlTab from "@/components/projects/ProjectTrackControlTab";
import ProjectsOverrunList from "@/components/projects/ProjectsOverrunList";
import ProjectPettyCashTab from "@/components/projects/ProjectPettyCashTab";
import ProjectMaterialTab from "@/components/projects/ProjectMaterialTab";
import ProjectDailyProgressTab from "@/components/projects/ProjectDailyProgressTab";
import ProjectTasksBoardTab from "@/components/projects/ProjectTasksBoardTab";
import ProjectCompletionAuditTab from "@/components/projects/ProjectCompletionAuditTab";
import ProjectDashboardTab from "@/components/projects/ProjectDashboardTab";
import { useRole } from "@/contexts/RoleContext";
import { useRouter } from "next/navigation";
import { PROJECT_SECTIONS, projectSectionBySlug, projectSlugForTab, canSeeProjectSection, ProjectTabKey } from "@/components/projects/projectSections";
import { formatCurrency, formatDate, formatDateTime, cn } from "@/lib/utils";
import toastNotify from "@/lib/toast";
import { printDocument, escapeHtml } from "@/components/projects/projectUiUtils";
import {
  FolderKanban,
  CheckCircle2,
  ListTodo,
  Plus,
  User,
  ChevronRight,
  Briefcase,
  Layers,
  Calendar,
  X,
  Search,
  Edit3,
  Trash2,
  Download,
  TrendingUp,
  AlertCircle,
  Filter,
  Sparkles,
  Calculator,
  PieChart,
  ArrowRight,
  Clock,
  Building,
  Check,
  FileSpreadsheet,
  RefreshCw,
  AlertTriangle,
  ArrowUpRight,
  Users,
  ShoppingCart,
  Receipt,
  GitBranch,
  DollarSign,
  Percent,
  FileText,
  Wallet,
  Send,
} from "lucide-react";
import DateField from "@/components/ui/DateField";

interface Customer {
  id: string;
  name: string;
  phone?: string;
  email?: string;
  addressText?: string;
}

interface Technician {
  id: string;
  name: string;
  phone?: string;
  currentStatus?: string;
}

interface BOQItem {
  id: string;
  projectId: string;
  itemCode: string;
  description: string;
  unit: string;
  plannedQty: number;
  unitRate: number;
  costRate?: number;
  marginPercent?: number;
  category?: string;
  actualQty?: number;
  actualCost?: number;
  completedQty?: number;
  version?: number;
  changeOrderRef?: string | null;
  status?: string;
  overrunStatus?: string | null;
  pendingActualQty?: number | null;
  pendingActualCost?: number | null;
  tasks?: ProjectTask[];
  createdAt?: string;
}

interface ProjectTask {
  id: string;
  projectId: string;
  boqItemId?: string | null;
  boqItem?: BOQItem | null;
  title: string;
  description?: string | null;
  status: string;
  assignedTechnicianId?: string | null;
  assignedTechnician?: Technician | null;
  startDate?: string | null;
  dueDate?: string | null;
  estimatedHours?: number;
  actualHours?: number;
  progressPercent?: number;
  priority?: string;
  dependencies?: string | null;
  createdAt: string;
}

interface BOQChangeOrder {
  id: string;
  projectId: string;
  changeNumber: string;
  title: string;
  description?: string | null;
  requestedBy?: string | null;
  amountImpact: number;
  daysImpact: number;
  status: string;
  approvedAt?: string | null;
  createdAt: string;
}

interface ProjectMilestone {
  id: string;
  projectId: string;
  title: string;
  description?: string | null;
  percentage: number;
  amount: number;
  targetDate?: string | null;
  status: string;
  invoiceNumber?: string | null;
  billedAt?: string | null;
  createdAt: string;
}

interface ProjectInvoice {
  id: string;
  invoiceNumber: string;
  amount: number;
  status: string;
  createdAt: string;
}

interface ProjectRequisition {
  id: string;
  prNumber: string;
  status: string;
  priority: string;
  createdAt: string;
  items?: any[];
}

interface Project {
  id: string;
  projectNumber: string;
  name: string;
  customerId: string;
  customer?: Customer;
  status: string; // planning, active, completed, on_hold
  totalBudget: number;
  contractValue?: number;
  invoicedAmount?: number;
  paidAmount?: number;
  retentionPercent?: number;
  retentionAmount?: number;
  defectPeriodEnd?: string | null;
  revision?: number;
  billingMethod?: string;
  startDate?: string | null;
  endDate?: string | null;
  boqItems: BOQItem[];
  tasks: ProjectTask[];
  changeOrders?: BOQChangeOrder[];
  milestones?: ProjectMilestone[];
  invoices?: ProjectInvoice[];
  requisitions?: ProjectRequisition[];
  // Role-spec workflow fields
  boqStatus?: string | null; // draft | submitted | approved
  managerId?: string | null;
  supervisorId?: string | null;
  assistantManagerId?: string | null;
  hisaabStatus?: string | null; // open | settled
  completionStatus?: string | null; // none | submitted | auditor_approved | auditor_rejected | billed
  finalBillInvoiceId?: string | null;
  teamMembers?: ProjectTeamMember[];
  documents?: ProjectDocument[];
  expenses?: ProjectExpense[];
  deliveryOrders?: ProjectDeliveryOrder[];
  pettyBalance?: number;
  expensesTotal?: number;
  createdAt: string;
}

const COMMON_UNITS = [
  "sq.m",
  "sq.ft",
  "lm",
  "pcs",
  "unit",
  "ton",
  "kg",
  "bags",
  "hours",
  "set",
  "lot",
  "lump_sum",
  "rolls",
  "meters",
];

const SAMPLE_MEP_TEMPLATES = [
  { itemCode: "HVAC-01", description: "Supply & install 24-gauge GI sheet rectangular ducting with insulation", unit: "sq.m", plannedQty: 180, unitRate: 145 },
  { itemCode: "HVAC-02", description: "Ceiling Concealed Fan Coil Units (FCU 2.5 TR) mounting & piping", unit: "pcs", plannedQty: 8, unitRate: 850 },
  { itemCode: "HVAC-03", description: "Aluminum linear bar slot supply and return air diffusers", unit: "lm", plannedQty: 42, unitRate: 120 },
  { itemCode: "PLMB-01", description: "Schedule 40 seamless chilled water copper piping with thermal cladding", unit: "lm", plannedQty: 95, unitRate: 210 },
  { itemCode: "ELEC-01", description: "Dedicated 3-phase isolators and cabling from main distribution board", unit: "set", plannedQty: 4, unitRate: 650 },
  { itemCode: "TEST-01", description: "Air balancing, duct pressure leakage test and commissioning sign-off", unit: "lump_sum", plannedQty: 1, unitRate: 2500 },
];

export default function ProjectsWorkspace({ section = "overview" }: { section?: string }) {
  const { hasPermission, activeUser } = useRole();
  const canManageProjects = hasPermission("projects.manage");
  const canInquiry = hasPermission("projects.inquiry");
  const inquiryOnlyUi = canInquiry && !canManageProjects;
  const canTasks = hasPermission("projects.tasks") || canManageProjects;
  const sectionAllowed = canSeeProjectSection(projectSectionBySlug(section) || PROJECT_SECTIONS[0], hasPermission);
  const selectionKey = `wms_selected_project:${activeUser?.id || activeUser?.username || "anon"}`;
  const router = useRouter();
  const sectionMeta = projectSectionBySlug(section) || PROJECT_SECTIONS[0];
  const isOverview = sectionMeta.tab === null;

  // State
  const [projects, setProjects] = useState<Project[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [technicians, setTechnicians] = useState<Technician[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Filters & Tabs
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const activeTab: ProjectTabKey = (sectionMeta.tab || "flow") as ProjectTabKey;
  const goToTab = (tab: ProjectTabKey, projectId?: string) => {
    const pid = projectId || selectedProjectId;
    const slug = projectSlugForTab(tab) || "overview";
    router.push(`/projects/${slug}${pid ? `?project=${encodeURIComponent(pid)}` : ""}`);
  };
  const [boqSearch, setBoqSearch] = useState("");
  // Track & Control totals for the selected project (GET /api/projects/flow),
  // so the header strip matches the Track & Control tab instead of showing
  // BOQ-actualCost-only figures. Null until loaded / on fetch failure.
  const [trackTotals, setTrackTotals] = useState<{
    projectId: string;
    actual: number;
    committed: number;
    exposure: number;
    forecastFinalCost: number;
    quotedCost: number;
    variance: number;
    budget: number;
    budgetHeadsApproved: boolean;
    hasBudgetHeads: boolean;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [trackFetchFailed, setTrackFetchFailed] = useState(false);
  const [taskStatusFilter, setTaskStatusFilter] = useState<string>("ALL");

  // Procurement & BOQ Multi-select states
  const [selectedBoqIds, setSelectedBoqIds] = useState<string[]>([]);
  const [showProcurementDrawer, setShowProcurementDrawer] = useState(false);

  // BOQ Progress & Cost Variance Modal
  const [selectedBoqForProgress, setSelectedBoqForProgress] = useState<BOQItem | null>(null);
  const [showBoqProgressModal, setShowBoqProgressModal] = useState(false);

  // Toast notification
  const showToast = (message: string, type: "success" | "error" | "info" = "success") => {
    if (type === "error") {
      toastNotify.error(message);
    } else if (type === "info") {
      toastNotify.info(message);
    } else {
      toastNotify.success(message);
    }
  };

  // Modals & Drawers State
  // 1. Create Project
  const [showNewProjectModal, setShowNewProjectModal] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectCustomerId, setNewProjectCustomerId] = useState("");
  const [newProjectBudget, setNewProjectBudget] = useState<number | string>("");
  const [newProjectStatus, setNewProjectStatus] = useState("planning");
  const [newProjectStartDate, setNewProjectStartDate] = useState("");
  const [newProjectEndDate, setNewProjectEndDate] = useState("");
  const [newProjectBoqRows, setNewProjectBoqRows] = useState<Array<{ itemCode: string; description: string; unit: string; plannedQty: number; unitRate: number }>>([
    { itemCode: "BOQ-01", description: "", unit: "unit", plannedQty: 1, unitRate: 0 },
  ]);
  const [createMode, setCreateMode] = useState<"inquiry" | "project">("project");
  const [newInquiry, setNewInquiry] = useState({ siteAddress: "", scope: "", contactName: "", contactPhone: "", surveyDate: "", surveyNotes: "" });

  // 2. Edit Project
  const [showEditProjectModal, setShowEditProjectModal] = useState(false);
  const [editProjectId, setEditProjectId] = useState("");
  const [editProjectName, setEditProjectName] = useState("");
  const [editProjectCustomerId, setEditProjectCustomerId] = useState("");
  const [editProjectBudget, setEditProjectBudget] = useState<number | string>("");
  const [editProjectStatus, setEditProjectStatus] = useState("planning");
  const [editProjectStartDate, setEditProjectStartDate] = useState("");
  const [editProjectEndDate, setEditProjectEndDate] = useState("");

  // 3. Delete Project
  const [showDeleteProjectModal, setShowDeleteProjectModal] = useState(false);
  const [projectToDelete, setProjectToDelete] = useState<Project | null>(null);

  // 4. Add BOQ Item
  const [showNewBoqModal, setShowNewBoqModal] = useState(false);
  const [boqItemCode, setBoqItemCode] = useState("");
  const [boqDescription, setBoqDescription] = useState("");
  const [boqUnit, setBoqUnit] = useState("unit");
  const [boqPlannedQty, setBoqPlannedQty] = useState<number | string>(1);
  const [boqUnitRate, setBoqUnitRate] = useState<number | string>("");
  const [boqCostRate, setBoqCostRate] = useState<number | string>("");
  const [boqMarginPercent, setBoqMarginPercent] = useState<number | string>("");
  const [boqCategory, setBoqCategory] = useState("material");

  // 5. Edit BOQ Item
  const [showEditBoqModal, setShowEditBoqModal] = useState(false);
  const [editingBoqItem, setEditingBoqItem] = useState<BOQItem | null>(null);
  const [editBoqItemCode, setEditBoqItemCode] = useState("");
  const [editBoqDescription, setEditBoqDescription] = useState("");
  const [editBoqUnit, setEditBoqUnit] = useState("unit");
  const [editBoqPlannedQty, setEditBoqPlannedQty] = useState<number | string>(1);
  const [editBoqUnitRate, setEditBoqUnitRate] = useState<number | string>(0);
  const [editBoqCostRate, setEditBoqCostRate] = useState<number | string>("");
  const [editBoqMarginPercent, setEditBoqMarginPercent] = useState<number | string>("");
  const [editBoqCategory, setEditBoqCategory] = useState("material");

  // 6. Delete BOQ Item
  const [showDeleteBoqModal, setShowDeleteBoqModal] = useState(false);
  const [boqToDelete, setBoqToDelete] = useState<BOQItem | null>(null);

  // 7. Add Milestone Task
  const [showNewTaskModal, setShowNewTaskModal] = useState(false);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskDescription, setTaskDescription] = useState("");
  const [taskBoqItemId, setTaskBoqItemId] = useState("");
  const [taskTechnicianId, setTaskTechnicianId] = useState("");
  const [taskStatus, setTaskStatus] = useState("Created");
  const [taskStartDate, setTaskStartDate] = useState("");
  const [taskDueDate, setTaskDueDate] = useState("");
  const [taskHours, setTaskHours] = useState<number | string>("");
  const [taskPriority, setTaskPriority] = useState("normal");
  const [submitting, setSubmitting] = useState(false);

  // 8. Edit Milestone Task
  const [showEditTaskModal, setShowEditTaskModal] = useState(false);
  const [editingTask, setEditingTask] = useState<ProjectTask | null>(null);
  const [editTaskTitle, setEditTaskTitle] = useState("");
  const [editTaskDescription, setEditTaskDescription] = useState("");
  const [editTaskBoqItemId, setEditTaskBoqItemId] = useState("");
  const [editTaskTechnicianId, setEditTaskTechnicianId] = useState("");
  const [editTaskStatus, setEditTaskStatus] = useState("Created");
  const [editTaskStartDate, setEditTaskStartDate] = useState("");
  const [editTaskDueDate, setEditTaskDueDate] = useState("");
  const [editTaskHours, setEditTaskHours] = useState<number | string>("");
  const [editTaskPriority, setEditTaskPriority] = useState("normal");

  // 9. Delete Task
  const [showDeleteTaskModal, setShowDeleteTaskModal] = useState(false);
  const [taskToDelete, setTaskToDelete] = useState<ProjectTask | null>(null);

  // Data Loading
  const loadSeq = useRef(0);
  async function loadData(preserveSelectionId?: string) {
    // Pass5 fix-C: no projects.view + no section access (purchasing/hr)
    // renders the restricted panel — skip the /api/projects fetch that
    // only 403s into the console.
    if (!hasPermission("projects.view") && !sectionAllowed) {
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const seq = ++loadSeq.current;
    try {
      setRefreshing(true);
      // Only call the directory/roster APIs this role may read, else
      // every Projects open logs 403 console noise (QA D9: engineer).
      const canLoadCustomers = hasPermission("jobs.view_directory");
      const canLoadTechnicians = [
        "jobs.create_job", "jobs.reassign_tech", "jobs.manage", "jobs.verify",
        "dispatch.view_map", "dispatch.assign_job", "dispatch.surveillance",
        "hrm.view_employees", "inventory.storekeeper_queue",
        "projects.assign_team", "projects.tasks",
      ].some((k) => hasPermission(k));
      const [projRes, custRes, techRes] = await Promise.all([
        fetch("/api/projects", { cache: "no-store" }),
        canLoadCustomers ? fetch("/api/customers") : Promise.resolve(null),
        canLoadTechnicians ? fetch("/api/technicians") : Promise.resolve(null),
      ]);

      const [projData, custData, techData] = await Promise.all([
        projRes.json().catch(() => null),
        custRes ? custRes.json().catch(() => null) : Promise.resolve(null),
        techRes ? techRes.json().catch(() => null) : Promise.resolve(null),
      ]);
      if (seq !== loadSeq.current) return;
      if (!projRes.ok || !Array.isArray(projData)) {
        setLoadError(projData?.error || `Projects failed to load (${projRes.status}). You may not have access, or the server errored.`);
        return;
      }
      setLoadError(null);
      if (custRes && (!custRes.ok || !Array.isArray(custData))) {
        showToast("Customers failed to load — client selects may be empty.", "error");
      }
      const techList = Array.isArray(techData) ? techData : techData?.technicians;
      if (techRes && (!techRes.ok || !Array.isArray(techList))) {
        showToast("Technicians failed to load — assignment selects may be empty.", "error");
      }

      if (Array.isArray(projData)) {
        setProjects(projData);
        const urlProjectId = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("project") : null;
        const storedProjectId = typeof window !== "undefined" ? window.localStorage.getItem(selectionKey) : null;
        const valid = (id: string | null | undefined) => !!id && projData.some((p) => p.id === id);
        // Default selection (fix3-A, pass3-01 P3): own active project
        // first — a fresh load used to land on the newest visible
        // project, often another manager's/salesman's inquiry from the
        // handoff door. Explicit preserve/URL selection still wins; a
        // stored selection that is not mine (read-door inquiry) yields
        // to an own active project.
        const isMine = (p: any) => p?.visibility?.isMine === true;
        const ownActive = projData.find((p: any) => isMine(p) && p.stage !== "inquiry" && (p.status || "").toLowerCase() === "active")
          || projData.find((p: any) => isMine(p) && p.stage !== "inquiry")
          || projData.find((p: any) => isMine(p));
        const storedProj = projData.find((p: any) => p.id === storedProjectId);
        const storedUsable = valid(storedProjectId) && !(storedProj && !isMine(storedProj) && ownActive);
        const targetId = [preserveSelectionId, urlProjectId].find(valid)
          || (storedUsable ? storedProjectId : null)
          || (valid(selectedProjectId) && isMine(projData.find((p: any) => p.id === selectedProjectId)) ? selectedProjectId : null)
          || ownActive?.id
          || projData.find((p: any) => p.stage !== "inquiry")?.id
          || (projData.length > 0 ? projData[0].id : null);
        if (targetId && projData.some((p) => p.id === targetId)) {
          setSelectedProjectId(targetId);
          try {
            window.localStorage.setItem(selectionKey, targetId);
            // Invalid/deleted ?project= is corrected in the URL, not silently kept.
            if (urlProjectId && urlProjectId !== targetId) {
              const url = new URL(window.location.href);
              url.searchParams.set("project", targetId);
              window.history.replaceState(null, "", url.toString());
            }
          } catch {}
          try {
            const detailRes = await fetch(`/api/projects?id=${targetId}`, { cache: "no-store" });
            const detail = await detailRes.json().catch(() => null);
            if (seq === loadSeq.current && detailRes.ok && detail && !detail.error) {
              setProjects((prev) => prev.map((p) => (p.id === targetId ? { ...p, ...detail } : p)));
            } else if (seq === loadSeq.current && !detailRes.ok) {
              showToast("Project details failed to load — showing list data only.", "error");
            }
          } catch {
            if (seq === loadSeq.current) showToast("Project details failed to load — showing list data only.", "error");
          }
        } else if (projData.length > 0) {
          setSelectedProjectId(projData[0].id);
          try { window.localStorage.setItem(selectionKey, projData[0].id); } catch {}
        } else {
          setSelectedProjectId(null);
        }
      }

      if (Array.isArray(custData)) {
        setCustomers(custData);
      }
      if (Array.isArray(techList)) {
        setTechnicians(techList);
      }
    } catch (e: any) {
      if (seq !== loadSeq.current) return;
      // Toast is the user-facing signal; no console.error spam for a
      // handled load failure / navigation abort (pass2-07 P3-2).
      if (e?.name !== "AbortError") showToast("Error loading project information: " + e.message, "error");
    } finally {
      if (seq === loadSeq.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }

  async function handleSelectProject(id: string) {
    setSelectedProjectId(id);
    try {
      window.localStorage.setItem(selectionKey, id);
      const url = new URL(window.location.href);
      url.searchParams.set("project", id);
      router.push(`${url.pathname}?${url.searchParams.toString()}`, { scroll: false });
    } catch {}
    // Per-project UI state never leaks across a switch.
    setSelectedBoqIds([]);
    setBoqSearch("");
    setTaskStatusFilter("ALL");
    setShowProcurementDrawer(false);
    setShowBoqProgressModal(false);
    setSelectedBoqForProgress(null);
    const seq = ++loadSeq.current;
    try {
      const res = await fetch(`/api/projects?id=${id}`);
      if (seq !== loadSeq.current) return;
      if (res.ok) {
        const detail = await res.json();
        if (seq !== loadSeq.current) return;
        setProjects((prev) => prev.map((p) => (p.id === id ? { ...p, ...detail } : p)));
      } else {
        showToast("Project details failed to load — showing list data only.", "error");
      }
    } catch (e) {
      if (seq === loadSeq.current) showToast("Project details failed to load — showing list data only.", "error");
    }
  }

  useEffect(() => {
    // Legacy consolidated-page links: /projects?tab=boq -> /projects/boq
    try {
      const params = new URLSearchParams(window.location.search);
      const legacyTab = params.get("tab");
      if (legacyTab) {
        const pid = params.get("project");
        const slug = projectSlugForTab(legacyTab);
        if (!slug) {
          showToast(`Unknown projects tab '${legacyTab}' — showing Overview.`, "error");
          router.replace(`/projects${pid ? `?project=${encodeURIComponent(pid)}` : ""}`);
          return;
        }
        if (slug !== section) {
          router.replace(`/projects/${slug}${pid ? `?project=${encodeURIComponent(pid)}` : ""}`);
          return;
        }
      }
    } catch {}
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sectionAllowed, hasPermission("projects.view")]);

  // Selected project object
  const selectedProject = useMemo(() => {
    return projects.find((p) => p.id === selectedProjectId) || null;
  }, [projects, selectedProjectId]);

  const canSeeFinance =
    canManageProjects || hasPermission("projects.hisaab") || hasPermission("projects.create_bill");
  const boqStatus = (selectedProject?.boqStatus || "draft").toLowerCase();
  const boqLocked = boqStatus === "submitted" || boqStatus === "approved";
  const canEditBoq = (canManageProjects || hasPermission("projects.boq_create")) && !boqLocked; // estimator builds lines
  const scheduledBoqItems = useMemo(
    () =>
      (selectedProject?.boqItems || []).filter(
        (item: any) => !(Number(item.version) === 0 && item.changeOrderRef)
      ),
    [selectedProject]
  );

  // Fetch Track & Control totals whenever the selected project (or its data,
  // e.g. after a tab mutation calls loadData) changes.
  useEffect(() => {
    if (!selectedProjectId) {
      setTrackTotals(null);
      setTrackFetchFailed(false);
      return;
    }
    let cancelled = false;
    setTrackFetchFailed(false);
    fetch(`/api/projects/flow?projectId=${encodeURIComponent(selectedProjectId)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`flow fetch ${res.status}`);
        return res.json();
      })
      .then((data) => {
        if (cancelled) return;
        const totals = data?.trackControl?.totals;
        if (!totals || typeof totals.actual !== "number") {
          throw new Error("flow response missing trackControl.totals");
        }
        const heads: any[] = Array.isArray(data?.budgetHeads) ? data.budgetHeads : [];
        setTrackTotals({
          projectId: selectedProjectId,
          actual: Number(totals.actual) || 0,
          committed: Number(totals.committed) || 0,
          exposure: Number(totals.exposure) || 0,
          forecastFinalCost: Number(totals.forecastFinalCost) || 0,
          quotedCost: Number(totals.quotedCost) || 0,
          variance: Number(totals.variance) || 0,
          budget: Number(totals.budget) || 0,
          hasBudgetHeads: heads.length > 0,
          budgetHeadsApproved:
            heads.length > 0 && heads.every((h) => String(h?.status || "").toLowerCase() === "approved"),
        });
        setTrackFetchFailed(false);
      })
      .catch(() => {
        if (cancelled) return;
        // Honest fallback: clear stale totals, header labels BOQ-only figures.
        setTrackTotals(null);
        setTrackFetchFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedProjectId, projects]);

  // Derived Calculations for Selected Project
  const scheduledBOQTotal = useMemo(() => {
    if (!selectedProject?.boqItems) return 0;
    return selectedProject.boqItems
      .filter((item: any) => !(Number(item.version) === 0 && item.changeOrderRef))
      .reduce((sum, item) => sum + Math.max(0, Number(item.plannedQty) || 0) * (Number(item.unitRate) || 0), 0);
  }, [selectedProject]);

  // BOQ actualCost only — used ONLY as the labelled fallback when the
  // Track & Control flow fetch is unavailable.
  const boqActualCostTotal = useMemo(() => {
    if (!selectedProject?.boqItems) return 0;
    return selectedProject.boqItems.reduce(
      (sum, item) => sum + (Number(item.actualCost) || 0),
      0
    );
  }, [selectedProject]);

  const hasTrackTotals = !!trackTotals && trackTotals.projectId === selectedProjectId;
  // Reconciled actual: Track & Control total (BOQ actual + delivered
  // material + petty + expenses) when available, else BOQ-only fallback.
  const actualCostTotal = hasTrackTotals ? trackTotals!.actual : boqActualCostTotal;
  const budgetHeadsTotal = hasTrackTotals ? trackTotals!.budget : 0;
  // Same basis + exposure as Track & Control (audit H5): approved budget
  // heads when they exist, otherwise quoted COST (never BOQ sale value),
  // judged on exposure = actual + committed.
  const varianceBasis = hasTrackTotals
    ? budgetHeadsTotal > 0 ? budgetHeadsTotal : trackTotals!.quotedCost
    : scheduledBOQTotal;
  const varianceBasisLabel = hasTrackTotals
    ? budgetHeadsTotal > 0 ? "approved budget heads" : "quoted cost"
    : "planned BOQ (fallback)";

  const costVariance = useMemo(() => {
    if (hasTrackTotals) return trackTotals!.variance;
    return varianceBasis - actualCostTotal;
  }, [hasTrackTotals, trackTotals, varianceBasis, actualCostTotal]);

  const effectiveContract = useMemo(() => {
    return selectedProject?.contractValue || selectedProject?.totalBudget || scheduledBOQTotal;
  }, [selectedProject, scheduledBOQTotal]);

  const hasForecastMargin = hasTrackTotals && trackTotals!.forecastFinalCost > 0;
  const projectedMargin = useMemo(() => {
    // Contract minus forecast final cost when a forecast exists; otherwise
    // contract minus actual-so-far (labelled as such — never BOQ sale value,
    // which overstated early margin).
    if (hasForecastMargin) {
      return effectiveContract - trackTotals!.forecastFinalCost;
    }
    return effectiveContract - actualCostTotal;
  }, [effectiveContract, hasForecastMargin, trackTotals, actualCostTotal]);

  const marginPercent = useMemo(() => {
    return effectiveContract > 0 ? Math.round((projectedMargin / effectiveContract) * 100) : 0;
  }, [projectedMargin, effectiveContract]);

  const budgetVariance = useMemo(() => {
    if (!selectedProject) return 0;
    return (selectedProject.totalBudget || 0) - scheduledBOQTotal;
  }, [selectedProject, scheduledBOQTotal]);

  const completedTasksCount = useMemo(() => {
    if (!selectedProject?.tasks) return 0;
    return selectedProject.tasks.filter(
      (t) => t.status === "Verified" || t.status === "Completed"
    ).length;
  }, [selectedProject]);

  const totalTasksCount = useMemo(() => {
    return selectedProject?.tasks?.length || 0;
  }, [selectedProject]);

  const milestoneProgress = useMemo(() => {
    if (totalTasksCount === 0) return 0;
    return Math.round((completedTasksCount / totalTasksCount) * 100);
  }, [completedTasksCount, totalTasksCount]);

  // Global Aggregate KPI Metrics
  const globalKpis = useMemo(() => {
    const totalProjects = projects.length;
    const activeProjects = projects.filter((p) => (p.status || "").toLowerCase() === "active").length;
    const planningProjects = projects.filter((p) => (p.status || "").toLowerCase() === "planning").length;
    const totalBudgetSum = projects.reduce((sum, p) => sum + (Number(p.totalBudget) || 0), 0);
    const totalBOQSum = projects.reduce((sum, p) => {
      const pSum = (p.boqItems || [])
        .filter((it: any) => !(Number(it.version) === 0 && it.changeOrderRef))
        .reduce((s, it) => s + Math.max(0, Number(it.plannedQty) || 0) * (Number(it.unitRate) || 0), 0);
      return sum + pSum;
    }, 0);

    const allTasks = projects.flatMap((p) => p.tasks || []);
    const completedAllTasks = allTasks.filter(
      (t) => t.status === "Verified" || t.status === "Completed"
    ).length;
    const overallVelocity = allTasks.length > 0 ? Math.round((completedAllTasks / allTasks.length) * 100) : 0;

    return {
      totalProjects,
      activeProjects,
      planningProjects,
      totalBudgetSum,
      totalBOQSum,
      totalTasksCount: allTasks.length,
      overallVelocity,
    };
  }, [projects]);

  // Filtered Projects for directory
  const filteredProjects = useMemo(() => {
    return projects.filter((proj) => {
      const matchesStatus =
        statusFilter === "all" ||
        proj.status?.toLowerCase() === statusFilter.toLowerCase();
      const q = searchQuery.toLowerCase().trim();
      const matchesSearch =
        !q ||
        (proj.name || "").toLowerCase().includes(q) ||
        (proj.projectNumber || "").toLowerCase().includes(q) ||
        (proj.customer?.name || "").toLowerCase().includes(q);
      return matchesStatus && matchesSearch;
    });
  }, [projects, statusFilter, searchQuery]);

  // Filtered BOQ items
  const filteredBOQItems = useMemo(() => {
    if (!selectedProject?.boqItems) return [];
    const q = boqSearch.toLowerCase().trim();
    if (!q) return selectedProject.boqItems;
    return selectedProject.boqItems.filter(
      (item) =>
        (item.itemCode || "").toLowerCase().includes(q) ||
        (item.description || "").toLowerCase().includes(q) ||
        (item.unit || "").toLowerCase().includes(q)
    );
  }, [selectedProject, boqSearch]);

  // Filtered Tasks
  const filteredTasks = useMemo(() => {
    if (!selectedProject?.tasks) return [];
    if (taskStatusFilter === "ALL") return selectedProject.tasks;
    return selectedProject.tasks.filter((t) => t.status === taskStatusFilter);
  }, [selectedProject, taskStatusFilter]);

  // Customer options for SearchableSelect
  const customerOptions = useMemo(() => {
    return customers.map((c) => ({
      value: c.id,
      label: c.name,
      subLabel: `${c.phone || "No phone"} • ${c.addressText ? c.addressText.slice(0, 30) + "..." : "No address"}`,
    }));
  }, [customers]);

  // Technician options for SearchableSelect
  const technicianOptions = useMemo(() => {
    return [
      { value: "", label: "Unassigned (None)" },
      ...technicians.map((t) => ({
        value: t.id,
        label: t.name,
        subLabel: `${t.phone || "No phone"} • ${t.currentStatus || "Available"}`,
        badge: t.currentStatus,
        badgeTone: (t.currentStatus === "Available" ? "green" : t.currentStatus === "On Job" ? "blue" : "zinc") as any,
      })),
    ];
  }, [technicians]);

  // BOQ item options for Task SearchableSelect
  const boqItemOptions = useMemo(() => {
    if (!selectedProject?.boqItems) return [{ value: "", label: "None (Independent Task)" }];
    return [
      { value: "", label: "None (Independent Task)" },
      ...selectedProject.boqItems.map((it) => ({
        value: it.id,
        label: `${it.itemCode} — ${it.description.slice(0, 45)}...`,
        subLabel: `Qty: ${it.plannedQty} ${it.unit} @ ${formatCurrency(it.unitRate)}`,
      })),
    ];
  }, [selectedProject]);

  // ---------------------------------------------------------------------------
  // HANDLERS: PROJECT CRUD
  // ---------------------------------------------------------------------------
  // Customer 360 "Log Project Inquiry" deep link (slice01 A2/A3).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("newInquiry") !== "1") return;
    const cid = params.get("customerId") || "";
    setCreateMode("inquiry");
    if (cid) setNewProjectCustomerId(cid);
    setShowNewProjectModal(true);
    params.delete("newInquiry"); params.delete("customerId");
    const qs = params.toString();
    window.history.replaceState(null, "", window.location.pathname + (qs ? `?${qs}` : ""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleOpenCreateProject = () => {
    setCreateMode(inquiryOnlyUi ? "inquiry" : "project");
    setNewInquiry({ siteAddress: "", scope: "", contactName: "", contactPhone: "", surveyDate: "", surveyNotes: "" });
    setNewProjectName("");
    setNewProjectCustomerId(customers[0]?.id || "");
    setNewProjectBudget("");
    setNewProjectStatus("planning");
    setNewProjectStartDate(pktDateString());
    const nextMonth = new Date();
    nextMonth.setMonth(nextMonth.getMonth() + 1);
    setNewProjectEndDate(pktDateString(nextMonth));
    setNewProjectBoqRows([
      { itemCode: "BOQ-01", description: "", unit: "unit", plannedQty: 1, unitRate: 0 },
    ]);
    setShowNewProjectModal(true);
  };

  const handleAddBoqRowInNewProject = () => {
    const used = new Set(newProjectBoqRows.map((r) => r.itemCode.toUpperCase()));
    let nextIndex = 1;
    while (used.has(`BOQ-${String(nextIndex).padStart(2, "0")}`)) nextIndex += 1;
    setNewProjectBoqRows([
      ...newProjectBoqRows,
      {
        itemCode: `BOQ-${String(nextIndex).padStart(2, "0")}`,
        description: "",
        unit: "unit",
        plannedQty: 1,
        unitRate: 0,
      },
    ]);
  };

  const handleRemoveBoqRowInNewProject = (idx: number) => {
    if (newProjectBoqRows.length <= 1) return;
    setNewProjectBoqRows(newProjectBoqRows.filter((_, i) => i !== idx));
  };

  const handleCreateProjectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!newProjectName.trim() || !newProjectCustomerId) {
      showToast("Please provide project name and select a customer.", "error");
      return;
    }
    const inquiryMode = createMode === "inquiry" || inquiryOnlyUi;
    if (inquiryMode) {
      const missing = (["siteAddress", "scope", "contactName", "contactPhone"] as const).filter((f) => !newInquiry[f].trim());
      if (missing.length) {
        showToast(`Inquiry needs site, scope and contact (missing: ${missing.join(", ")}).`, "error");
        return;
      }
    } else if (!(Number(newProjectBudget) > 0)) {
      showToast("Contract budget must be greater than 0.", "error");
      return;
    }
    if (newProjectStartDate && newProjectEndDate && newProjectEndDate < newProjectStartDate) {
      showToast("Target completion date cannot be before the start date.", "error");
      return;
    }
    const boqRows: typeof newProjectBoqRows = [];
    const seenCodes = new Set<string>();
    for (const r of newProjectBoqRows) {
      const touched = r.description.trim() || Number(r.unitRate) !== 0;
      if (!touched) continue;
      if (!r.description.trim() || !r.itemCode.trim()) {
        showToast("Every BOQ row needs a code and a description (code-only rows are not dropped silently).", "error");
        return;
      }
      if (!(Number(r.plannedQty) > 0) || Number(r.unitRate) < 0) {
        showToast(`BOQ row ${r.itemCode}: qty must be > 0 and rate cannot be negative.`, "error");
        return;
      }
      const code = r.itemCode.trim().toUpperCase();
      if (seenCodes.has(code)) {
        showToast(`Duplicate BOQ code ${r.itemCode} in the initial schedule.`, "error");
        return;
      }
      seenCodes.add(code);
      boqRows.push({ ...r, plannedQty: Number(r.plannedQty), unitRate: Number(r.unitRate) });
    }

    try {
      setSubmitting(true);
      const payload = inquiryMode
        ? {
            action: "create_project",
            name: newProjectName.trim(),
            customerId: newProjectCustomerId,
            siteAddress: newInquiry.siteAddress.trim(),
            scope: newInquiry.scope.trim(),
            contactName: newInquiry.contactName.trim(),
            contactPhone: newInquiry.contactPhone.trim(),
            surveyDate: newInquiry.surveyDate || null,
            surveyNotes: newInquiry.surveyNotes.trim() || null,
          }
        : {
            name: newProjectName.trim(),
            customerId: newProjectCustomerId,
            status: newProjectStatus,
            totalBudget: Number(newProjectBudget),
            startDate: newProjectStartDate || null,
            endDate: newProjectEndDate || null,
            boqItems: boqRows,
          };

      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to create project");
      }

      const created = await res.json();
      setShowNewProjectModal(false);
      showToast(inquiryMode ? `Inquiry ${created.projectNumber} logged.` : `Commercial project ${created.projectNumber} created successfully!`, "success");
      await loadData(created.id);
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenEditProject = (proj: Project) => {
    setEditProjectId(proj.id);
    setEditProjectName(proj.name);
    setEditProjectCustomerId(proj.customerId);
    setEditProjectBudget(proj.totalBudget);
    setEditProjectStatus(proj.status);
    setEditProjectStartDate(proj.startDate ? pktDateString(new Date(proj.startDate)) : "");
    setEditProjectEndDate(proj.endDate ? pktDateString(new Date(proj.endDate)) : "");
    setShowEditProjectModal(true);
  };

  const handleEditProjectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!editProjectName.trim() || !editProjectCustomerId) {
      showToast("Project name and customer are required.", "error");
      return;
    }
    if (editProjectBudget === "" || !(Number(editProjectBudget) > 0)) {
      showToast("Contract budget must be greater than 0 — clearing it would wipe the budget to 0.", "error");
      return;
    }
    if (editProjectStartDate && editProjectEndDate && editProjectEndDate < editProjectStartDate) {
      showToast("Completion date cannot be before the start date.", "error");
      return;
    }
    const current = projects.find((p) => p.id === editProjectId);
    if (current && (current.status || "").toLowerCase() === "completed" && editProjectStatus !== "completed" &&
        !window.confirm(`Move this project back from Completed to ${editProjectStatus}?`)) return;

    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_project",
          id: editProjectId,
          name: editProjectName.trim(),
          customerId: editProjectCustomerId,
          status: editProjectStatus,
          totalBudget: Number(editProjectBudget),
          startDate: editProjectStartDate || null,
          endDate: editProjectEndDate || null,
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to update project");
      }

      setShowEditProjectModal(false);
      showToast("Project details updated successfully!", "success");
      await loadData(editProjectId);
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickStatusChange = async (newStatus: string) => {
    if (!selectedProject || submitting) return;
    if ((selectedProject.status || "").toLowerCase() === "completed" && newStatus !== "completed" &&
        !window.confirm(`Move this project back from Completed to ${newStatus}?`)) return;
    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_project",
          id: selectedProject.id,
          status: newStatus,
        }),
      });
      if (!res.ok) throw new Error("Failed to change project status");
      showToast(`Project status set to "${newStatus}"`, "info");
      await loadData(selectedProject.id);
    } catch (e: any) {
      showToast(e.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  // Generic helper for the role-spec workflow actions (BOQ approval, overruns, completion…)
  const projectAction = async (
    action: string,
    extra: Record<string, any> = {},
    successMsg?: string
  ) => {
    if (!selectedProject || submitting) return;
    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, projectId: selectedProject.id, ...extra }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Action failed");
      }
      if (successMsg) showToast(successMsg, "success");
      await loadData(selectedProject.id);
    } catch (e: any) {
      showToast(e.message || "Action failed", "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDeleteProject = async () => {
    if (!projectToDelete || submitting) return;
    try {
      setSubmitting(true);
      const res = await fetch(`/api/projects?id=${projectToDelete.id}&entity=project`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to delete project");
      }
      setShowDeleteProjectModal(false);
      showToast(`Project ${projectToDelete.projectNumber} and linked records deleted.`, "success");
      setProjectToDelete(null);
      await loadData();
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  // ---------------------------------------------------------------------------
  // HANDLERS: BOQ ITEMS CRUD
  // ---------------------------------------------------------------------------
  const handleOpenAddBOQ = () => {
    if (!selectedProject || !(canManageProjects || hasPermission("projects.boq_create"))) return;
    if (boqLocked) {
      showToast(`BOQ is ${boqStatus} and read-only — changes go through BOQ Revisions & Variations.`, "error");
      return;
    }
    const used = new Set((selectedProject.boqItems || []).map((i) => (i.itemCode || "").toUpperCase()));
    let n = 1;
    while (used.has(`BOQ-${String(n).padStart(2, "0")}`)) n += 1;
    setBoqItemCode(`BOQ-${String(n).padStart(2, "0")}`);
    setBoqDescription("");
    setBoqUnit("unit");
    setBoqPlannedQty(1);
    setBoqUnitRate("");
    setBoqCostRate("");
    setBoqMarginPercent("");
    setBoqCategory("material");
    setShowNewBoqModal(true);
  };

  const handleCreateBOQSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!selectedProject || !boqDescription.trim()) {
      showToast("Please enter an item description.", "error");
      return;
    }
    if (boqLocked) {
      showToast(`BOQ is ${boqStatus} and read-only — changes go through BOQ Revisions & Variations.`, "error");
      return;
    }
    if (!boqItemCode.trim() || !boqUnit.trim()) {
      showToast("Item code and unit are required.", "error");
      return;
    }
    if (!(Number(boqPlannedQty) > 0) || boqUnitRate === "" || Number(boqUnitRate) < 0) {
      showToast("Planned qty must be greater than 0 and unit rate cannot be negative.", "error");
      return;
    }
    if ((selectedProject.boqItems || []).some((i) => (i.itemCode || "").toUpperCase() === boqItemCode.trim().toUpperCase())) {
      showToast(`BOQ code ${boqItemCode.trim()} already exists on this project.`, "error");
      return;
    }

    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_boq_item",
          projectId: selectedProject.id,
          itemCode: boqItemCode.trim(),
          description: boqDescription.trim(),
          unit: boqUnit.trim(),
          plannedQty: Number(boqPlannedQty),
          unitRate: Number(boqUnitRate),
          ...(boqCostRate !== "" ? { costRate: Number(boqCostRate) } : {}),
          ...(boqMarginPercent !== "" ? { marginPercent: Number(boqMarginPercent) } : {}),
          category: boqCategory,
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to add BOQ item");
      }

      setShowNewBoqModal(false);
      showToast("BOQ item added successfully!", "success");
      await loadData(selectedProject.id);
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenEditBOQ = (item: BOQItem) => {
    if (boqLocked) {
      showToast(`BOQ is ${boqStatus} and read-only — changes go through BOQ Revisions & Variations. Progress updates stay available.`, "error");
      return;
    }
    setEditingBoqItem(item);
    setEditBoqItemCode(item.itemCode);
    setEditBoqDescription(item.description);
    setEditBoqUnit(item.unit);
    setEditBoqPlannedQty(item.plannedQty);
    setEditBoqUnitRate(item.unitRate);
    setEditBoqCostRate(item.costRate ?? "");
    setEditBoqMarginPercent("");
    setEditBoqCategory(item.category || "material");
    setShowEditBoqModal(true);
  };

  const handleEditBOQSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!editingBoqItem || !editBoqDescription.trim()) return;
    if (boqLocked) {
      showToast(`BOQ is ${boqStatus} and read-only — changes go through BOQ Revisions & Variations.`, "error");
      return;
    }
    if (!editBoqItemCode.trim() || !editBoqUnit.trim()) {
      showToast("Item code and unit are required.", "error");
      return;
    }
    if (!(Number(editBoqPlannedQty) > 0) || editBoqUnitRate === "" || Number(editBoqUnitRate) < 0) {
      showToast("Planned qty must be greater than 0 and unit rate cannot be negative.", "error");
      return;
    }
    if ((selectedProject?.boqItems || []).some((i) => i.id !== editingBoqItem.id && (i.itemCode || "").toUpperCase() === editBoqItemCode.trim().toUpperCase())) {
      showToast(`BOQ code ${editBoqItemCode.trim()} already exists on this project.`, "error");
      return;
    }

    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_boq_item",
          id: editingBoqItem.id,
          itemCode: editBoqItemCode.trim(),
          description: editBoqDescription.trim(),
          unit: editBoqUnit.trim(),
          plannedQty: Number(editBoqPlannedQty),
          unitRate: Number(editBoqUnitRate),
          ...(editBoqCostRate !== "" ? { costRate: Number(editBoqCostRate) } : {}),
          ...(editBoqMarginPercent !== "" ? { marginPercent: Number(editBoqMarginPercent) } : {}),
          category: editBoqCategory,
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to update BOQ item");
      }

      setShowEditBoqModal(false);
      showToast("BOQ item updated successfully!", "success");
      await loadData(selectedProject?.id);
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDeleteBOQ = async () => {
    if (!boqToDelete || submitting) return;
    if (boqLocked) {
      showToast(`BOQ is ${boqStatus} and read-only — changes go through BOQ Revisions & Variations.`, "error");
      return;
    }
    try {
      setSubmitting(true);
      const res = await fetch(`/api/projects?id=${boqToDelete.id}&entity=boq_item`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to delete BOQ item");
      }
      setShowDeleteBoqModal(false);
      showToast(`BOQ item ${boqToDelete.itemCode} removed.`, "success");
      setBoqToDelete(null);
      await loadData(selectedProject?.id);
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleLoadSampleBOQPackage = async () => {
    if (!selectedProject || submitting) return;
    if (boqLocked) {
      showToast(`BOQ is ${boqStatus} and read-only — template cannot be loaded.`, "error");
      return;
    }
    const existing = new Set((selectedProject.boqItems || []).map((i) => (i.itemCode || "").toUpperCase()));
    const toLoad = SAMPLE_MEP_TEMPLATES.filter((t) => !existing.has(t.itemCode.toUpperCase()));
    const skipped = SAMPLE_MEP_TEMPLATES.length - toLoad.length;
    if (toLoad.length === 0) {
      showToast("Template items already exist on this project — nothing loaded (no duplicates).", "info");
      return;
    }
    if (
      !confirm(
        `Load standard MEP & HVAC BOQ package (${toLoad.length} items${skipped ? `, ${skipped} already present and skipped` : ""}) into ${selectedProject.name}?`
      )
    ) {
      return;
    }
    // Template cost trap (fix2-A): template lines carry sale rates
    // only; loading them with costRate 0 blocked revision submit with
    // COST_MISSING on every line. Seed cost from a markup the user
    // confirms here, and tell them to edit real costs before submit.
    const markupInput = window.prompt(
      "Template lines have sale rates only. Enter markup % on cost to seed placeholder cost rates (edit each line's real cost before submitting the BOQ revision):",
      "25"
    );
    if (markupInput === null) return;
    const markupPercent = Number(markupInput);
    if (!Number.isFinite(markupPercent) || markupPercent <= 0 || markupPercent > 500) {
      showToast("Markup must be a number greater than 0 (e.g. 25 for 25% markup on cost). Template not loaded.", "error");
      return;
    }

    try {
      setSubmitting(true);
      let added = 0;
      const addedItems: any[] = [];
      const failures: string[] = [];
      for (const item of toLoad) {
        const res = await fetch("/api/projects", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "add_boq_item",
            projectId: selectedProject.id,
            ...item,
            costRate: Math.round((item.unitRate / (1 + markupPercent / 100)) * 100) / 100,
            marginPercent: markupPercent,
          }),
        });
        if (res.ok) {
          added += 1;
          const created = await res.json().catch(() => null);
          if (created?.id) addedItems.push(created);
        } else {
          const err = await res.json().catch(() => ({}));
          failures.push(`${item.itemCode}: ${err.error || res.status}`);
        }
      }
      if (failures.length > 0) {
        showToast(`Template partially loaded: ${added} added, ${failures.length} failed (${failures.join("; ")}).`, "error");
      } else {
        showToast(`Standard MEP BOQ package loaded (${added} items${skipped ? `, ${skipped} skipped as duplicates` : ""}). Cost rates are placeholders at ${markupPercent}% markup — edit real costs before submitting the BOQ revision.`, "success");
      }
      // Refresh immediately (fix3-A, pass3-01 P3): BOQ list + Planned
      // BOQ Value stayed "No BOQ items / PKR 0" until navigation.
      // Merge the created lines into state first, then reload no-store.
      if (addedItems.length) {
        setProjects((prev) => prev.map((p) => p.id === selectedProject.id
          ? { ...p, boqItems: [...(p.boqItems || []).filter((i: any) => !addedItems.some((a) => a.id === i.id)), ...addedItems] }
          : p));
      }
      await loadData(selectedProject.id);
    } catch (err: any) {
      showToast("Error loading template items: " + err.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleExportBOQToCSV = () => {
    if (!selectedProject) return;
    // Same basis as the header total: scheduled rows only (version-0
    // change-order rows excluded), respecting the active search.
    const q = boqSearch.trim().toLowerCase();
    const items = scheduledBoqItems.filter(
      (it) =>
        !q ||
        (it.itemCode || "").toLowerCase().includes(q) ||
        (it.description || "").toLowerCase().includes(q) ||
        (it.unit || "").toLowerCase().includes(q)
    );
    if (items.length === 0) {
      showToast(q ? "No scheduled BOQ items match the current search." : "No BOQ items to export.", "info");
      return;
    }
    const cell = (v: unknown) => {
      let text = v === null || v === undefined ? "" : String(v);
      if (/^[=+\-@]/.test(text)) text = `'${text}`; // formula-injection guard
      return `"${text.replace(/"/g, '""')}"`;
    };
    const headers = [
      "BOQ Item Code", "Description", "Unit", "Planned Qty", "Unit Rate (PKR)",
      "Scheduled Amount (PKR)", "Completed Qty", "Progress %", "Actual Qty",
      "Actual Cost (PKR)", "Status", "Linked Tasks",
    ];
    const rows = items.map((it) => {
      const amount = (Number(it.plannedQty) || 0) * (Number(it.unitRate) || 0);
      const progress = Number(it.plannedQty) > 0
        ? Math.round(((Number(it.completedQty) || 0) / Number(it.plannedQty)) * 100)
        : 0;
      return [
        it.itemCode, it.description, it.unit, it.plannedQty, it.unitRate, amount,
        it.completedQty ?? 0, progress, it.actualQty ?? 0, it.actualCost ?? 0,
        it.status || "pending", it.tasks?.length || 0,
      ].map(cell).join(",");
    });
    const total = items.reduce((sum, it) => sum + (Number(it.plannedQty) || 0) * (Number(it.unitRate) || 0), 0);
    rows.push(["", q ? "TOTAL (filtered)" : "TOTAL (scheduled)", "", "", "", total, "", "", "", "", "", ""].map(cell).join(","));
    const blob = new Blob(["\uFEFF" + [headers.map(cell).join(","), ...rows].join("\r\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `BOQ_${selectedProject.projectNumber}${q ? "_filtered" : ""}_${Date.now()}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showToast(
      `BOQ exported for ${selectedProject.projectNumber} (${items.length} scheduled items${q ? ", current search filter applied" : ""}).`,
      "success"
    );
  };

  const handlePrintBOQ = () => {
    if (!selectedProject) return;
    const rows = scheduledBoqItems
      .map((it) => {
        const amount = (Number(it.plannedQty) || 0) * (Number(it.unitRate) || 0);
        const progress = Number(it.plannedQty) > 0
          ? Math.round(((Number(it.completedQty) || 0) / Number(it.plannedQty)) * 100)
          : 0;
        return `<tr><td>${escapeHtml(it.itemCode)}</td><td>${escapeHtml(it.description)}</td><td>${escapeHtml(it.unit)}</td><td class="r">${escapeHtml(it.plannedQty)}</td><td class="r">${escapeHtml(formatCurrency(it.unitRate))}</td><td class="r">${escapeHtml(formatCurrency(amount))}</td><td class="r">${progress}%</td></tr>`;
      })
      .join("");
    const ok = printDocument(
      `BOQ Schedule ${selectedProject.projectNumber}`,
      `<h1>BOQ Schedule — ${escapeHtml(selectedProject.projectNumber)} ${escapeHtml(selectedProject.name)}</h1>` +
        `<div class="sub">${scheduledBoqItems.length} scheduled items · Total ${escapeHtml(formatCurrency(scheduledBOQTotal))}</div>` +
        `<table><tr><th>Code</th><th>Description</th><th>Unit</th><th class="r">Qty</th><th class="r">Rate</th><th class="r">Amount</th><th class="r">Progress</th></tr>${rows}</table>`
    );
    if (!ok) showToast("Allow pop-ups to print the BOQ.", "error");
  };

  // ---------------------------------------------------------------------------
  // HANDLERS: MILESTONE TASKS CRUD
  // ---------------------------------------------------------------------------
  const TASK_TRANSITIONS: Record<string, string[]> = {
    Created: ["Created", "Assigned", "InProgress", "Cancelled"],
    Assigned: ["Assigned", "Created", "Accepted", "InProgress", "Cancelled"],
    Accepted: ["Accepted", "InProgress", "Cancelled"],
    InProgress: ["InProgress", "Assigned", "Completed", "Cancelled"],
    Completed: ["Completed", "InProgress", "Verified"],
    Verified: ["Verified", "Completed"],
    Cancelled: ["Cancelled"],
  };
  const validateTaskFields = (
    status: string, technicianId: string, start: string, due: string, hours: number | string
  ): boolean => {
    if (status === "Assigned" && !technicianId) {
      showToast("Assigned status needs a technician — pick one or use Created.", "error");
      return false;
    }
    if (start && due && due < start) {
      showToast("Due date cannot be before the start date.", "error");
      return false;
    }
    if (hours !== "" && (Number.isNaN(Number(hours)) || Number(hours) < 0)) {
      showToast("Estimated hours cannot be negative.", "error");
      return false;
    }
    return true;
  };

  const handleOpenAddTask = (preselectedBoqItemId?: string) => {
    if (!selectedProject || !canTasks) return;
    setTaskTitle("");
    setTaskDescription("");
    setTaskBoqItemId(preselectedBoqItemId || "");
    setTaskTechnicianId("");
    setTaskStatus("Created");
    setTaskStartDate(pktDateString());
    setTaskDueDate("");
    setTaskHours("");
    setTaskPriority("normal");
    setShowNewTaskModal(true);
  };

  const handleCreateTaskSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!selectedProject || !taskTitle.trim()) {
      showToast("Task title is required.", "error");
      return;
    }
    if (!validateTaskFields(taskStatus, taskTechnicianId, taskStartDate, taskDueDate, taskHours)) return;

    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_task",
          projectId: selectedProject.id,
          boqItemId: taskBoqItemId || null,
          title: taskTitle.trim(),
          description: taskDescription.trim(),
          assignedTechnicianId: taskTechnicianId || null,
          status: taskStatus,
          startDate: taskStartDate || null,
          dueDate: taskDueDate || null,
          estimatedHours: taskHours === "" ? undefined : Number(taskHours),
          priority: taskPriority,
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to create task");
      }

      setShowNewTaskModal(false);
      showToast("Milestone task created successfully!", "success");
      await loadData(selectedProject.id);
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenEditTask = (task: ProjectTask) => {
    setEditingTask(task);
    setEditTaskTitle(task.title);
    setEditTaskDescription(task.description || "");
    setEditTaskBoqItemId(task.boqItemId || "");
    setEditTaskTechnicianId(task.assignedTechnicianId || "");
    setEditTaskStatus(task.status);
    setEditTaskStartDate(task.startDate ? String(task.startDate).slice(0, 10) : "");
    setEditTaskDueDate(task.dueDate ? String(task.dueDate).slice(0, 10) : "");
    setEditTaskHours(task.estimatedHours ?? "");
    setEditTaskPriority(task.priority || "normal");
    setShowEditTaskModal(true);
  };

  const handleEditTaskSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!editingTask || !editTaskTitle.trim()) return;
    if (!validateTaskFields(editTaskStatus, editTaskTechnicianId, editTaskStartDate, editTaskDueDate, editTaskHours)) return;
    if (editingTask.status === "Verified" && editTaskStatus !== "Verified" &&
        !window.confirm("This task is Verified — changing its status removes verification. Continue?")) return;

    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_task",
          id: editingTask.id,
          title: editTaskTitle.trim(),
          description: editTaskDescription.trim(),
          boqItemId: editTaskBoqItemId || null,
          assignedTechnicianId: editTaskTechnicianId || null,
          status: editTaskStatus,
          startDate: editTaskStartDate || null,
          dueDate: editTaskDueDate || null,
          estimatedHours: editTaskHours === "" ? undefined : Number(editTaskHours),
          priority: editTaskPriority,
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to update milestone task");
      }

      setShowEditTaskModal(false);
      showToast("Milestone task updated successfully!", "success");
      await loadData(selectedProject?.id);
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateTaskStatus = async (taskId: string, newStatus: string) => {
    if (submitting) return;
    const task = selectedProject?.tasks?.find((t) => t.id === taskId);
    if (task) {
      const allowed = TASK_TRANSITIONS[task.status] || [task.status];
      if (!allowed.includes(newStatus)) {
        showToast(`Task cannot move from ${task.status} to ${newStatus} directly.`, "error");
        return;
      }
      if (newStatus === "Assigned" && !task.assignedTechnicianId) {
        showToast("Assign a technician first (Edit Task), then set Assigned.", "error");
        return;
      }
      if (task.status === "Verified" && newStatus !== "Verified" &&
          !window.confirm("This task is Verified — changing its status removes verification. Continue?")) return;
    }
    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_task_status",
          id: taskId,
          status: newStatus,
        }),
      });

      if (!res.ok) throw new Error("Failed to advance task status");
      showToast(`Task status updated to ${newStatus}`, "info");
      await loadData(selectedProject?.id);
    } catch (e: any) {
      showToast(e.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDeleteTask = async () => {
    if (!taskToDelete || submitting) return;
    try {
      setSubmitting(true);
      const res = await fetch(`/api/projects?id=${taskToDelete.id}&entity=task`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to delete task");
      }
      setShowDeleteTaskModal(false);
      showToast("Task deleted.", "success");
      setTaskToDelete(null);
      await loadData(selectedProject?.id);
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  // Section-aware header primary (F-07): the section's own create sits at the
  // top of the page, not buried below selector + summary + financial strip.
  // BOQ/Tasks open their modal directly; other sections scroll to (and focus)
  // their create form/button, which carries the matching anchor id.
  const isSupervisorOfSelected = !!activeUser?.linkedEmployee?.id && !!selectedProject && activeUser.linkedEmployee.id === selectedProject.supervisorId;
  const isPmOfSelected = !!activeUser?.linkedEmployee?.id && !!selectedProject && activeUser.linkedEmployee.id === selectedProject.managerId;
  // PM can open Petty Cash Daily for review even without a
  // petty/manage/hisaab permission. Supervisor petty is app-only
  // (slice24 #16) — no web exception.
  const effectiveSectionAllowed =
    sectionAllowed || (activeTab === "pettyCash" && isPmOfSelected);
  const scrollToCreate = (id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    const focusable = el.querySelector<HTMLElement>(
      "input:not([type='hidden']):not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)"
    );
    window.setTimeout(() => focusable?.focus({ preventScroll: true }), 350);
  };
  const sectionPrimaryAction: { label: string; onClick: () => void } | null = (() => {
    if (isOverview || !selectedProject || !effectiveSectionAllowed) return null;
    switch (activeTab) {
      case "boq":
        return canEditBoq ? { label: "Add BOQ Item", onClick: handleOpenAddBOQ } : null;
      case "tasks":
      case "gantt":
        return canTasks ? { label: "Add Task", onClick: () => handleOpenAddTask() } : null;
      case "flow":
        return canManageProjects || hasPermission("projects.assign_team")
          ? { label: "Project Flow Actions", onClick: () => scrollToCreate("project-flow-create") }
          : null;
      case "revisions":
        return canManageProjects || hasPermission("projects.boq_create") ? { label: "New BOQ Revision", onClick: () => scrollToCreate("project-revision-create") } : null;
      case "changeOrders":
        return canManageProjects ? { label: "Create Change Order", onClick: () => scrollToCreate("project-change-order-create") } : null;
      case "dailyProgress":
        // Supervisor/team post in Field Companion; web is PM/AM review.
        return canTasks
          ? { label: "Post Daily Progress", onClick: () => scrollToCreate("project-daily-progress-create") }
          : null;
      case "material":
        // Supervisor raises material requests in Field Companion only;
        // a web header button here was a dead end for PM/manage (QA D10).
        return null;
      case "pettyCash":
        return hasPermission("projects.petty_cash") || canManageProjects || isPmOfSelected
          ? { label: "Issue Petty Cash", onClick: () => scrollToCreate("project-petty-create") }
          : null; // supervisor petty entry is app-only
      case "expenses":
        return hasPermission("projects.expenses") || canManageProjects || isPmOfSelected
          ? { label: "Add Expense", onClick: () => scrollToCreate("project-expense-create") }
          : null;
      case "billing":
        return canManageProjects
          ? {
              label: "Add Milestone",
              // Open the form, not just scroll to the section — scroll-only
              // read as a dead button (pass5-07 P2). ProjectBillingTab
              // listens for this event.
              onClick: () => {
                scrollToCreate("project-billing-create");
                window.dispatchEvent(
                  new CustomEvent("wms:open-add-milestone", {
                    detail: { projectId: selectedProject.id },
                  })
                );
              },
            }
          : hasPermission("projects.create_bill")
            ? { label: "Create Final Invoice", onClick: () => scrollToCreate("project-billing-final") }
            : null;
      case "team":
        return hasPermission("projects.assign_team")
          ? { label: "Add Team Member", onClick: () => scrollToCreate("project-team-create") }
          : null;
      case "documents":
        return canManageProjects
          ? { label: "Add Document", onClick: () => scrollToCreate("project-document-create") }
          : hasPermission("projects.delivery_order")
            ? { label: "Create Delivery Order", onClick: () => scrollToCreate("project-do-create") }
            : null;
      case "trackControl":
        return canManageProjects ? { label: "Log Overrun Issue", onClick: () => scrollToCreate("project-track-create") } : null;
      case "completionAudit":
        return hasPermission("projects.create_bill")
          ? { label: "Create Final Bill", onClick: () => scrollToCreate("project-completion-create") }
          : canManageProjects || isPmOfSelected
            ? { label: "Add Document", onClick: () => scrollToCreate("project-completion-doc-create") }
            : null;
      default:
        return null;
    }
  })();

  // Direct-URL shell (QA 2026-12-25 P2-5): a role with no projects.view
  // and no section permission (e.g. purchasing) gets a clean denied
  // panel, not the projects shell/header/KPIs.
  if (!hasPermission("projects.view") && !sectionAllowed) {
    return (
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-12 text-center text-xs text-[#71717A] shadow-xs max-w-3xl mx-auto mt-10">
        <h3 className="text-sm font-bold text-[#18181B]">Projects are not available for your role</h3>
        <p className="mt-1">Your role does not hold projects.view. Ask admin if you need access.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6 w-full min-w-0 max-w-7xl mx-auto pb-16">
      {/* Enterprise Page Header */}
      <PageHeader
        breadcrumbs={[{ label: "Commercial Operations" }, { label: "Projects & BOQ" }, ...(isOverview ? [] : [{ label: sectionMeta.label }])]}
        title={isOverview ? "Project Management & BOQ Schedules" : sectionMeta.label}
        subtitle={isOverview ? "Commercial contracts, Bill of Quantities (BOQ) item schedules, cost variance tracking, and milestone task state-machines" : "Projects & BOQ — pick a project below, it stays selected across every section"}
        badge={
          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200">
            <FolderKanban className="w-3.5 h-3.5 text-[#0D7A5F]" />
            Enterprise Commercial Hub
          </span>
        }
        actions={
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => loadData(selectedProjectId || undefined)}
              disabled={refreshing}
              className="h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50"
              title="Refresh projects data"
            >
              <RefreshCw className={cn("w-3.5 h-3.5", refreshing && "animate-spin text-[#0D7A5F]")} />
              <span>Refresh</span>
            </button>
            {effectiveSectionAllowed && sectionPrimaryAction && (
            <button
              type="button"
              onClick={sectionPrimaryAction.onClick}
              className="h-9 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              <Plus className="w-4 h-4" />
              <span>{sectionPrimaryAction.label}</span>
            </button>
            )}
            {isOverview && effectiveSectionAllowed && (canManageProjects || hasPermission("projects.inquiry")) && (
            <button
              type="button"
              onClick={handleOpenCreateProject}
              className={isOverview
                ? "h-9 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                : "h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition shadow-xs"}
            >
              <Plus className="w-4 h-4" />
              <span>{inquiryOnlyUi ? "Log Project Inquiry" : "New Commercial Project"}</span>
            </button>
            )}
          </div>
        }
      />

      {loadError && (
        <div className="bg-rose-50 border border-rose-200 text-rose-800 rounded-xl p-4 text-xs font-semibold">
          {loadError}
        </div>
      )}
      {!effectiveSectionAllowed ? (
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-12 text-center text-xs text-[#71717A] shadow-xs">
          <h3 className="text-sm font-bold text-[#18181B]">Not available for your role</h3>
          <p className="mt-1">The {sectionMeta.label} section needs a permission your role does not hold. Ask admin if you need access.</p>
        </div>
      ) : (
      <>
      {isOverview && <ProjectsOverrunList hideWhenEmpty showToast={showToast} onSelectProject={(id) => { setSelectedProjectId(id); goToTab("trackControl", id); }} />}

      {/* High-Level Executive KPI Stat Cards */}
      {isOverview && (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-4.5 shadow-xs flex items-center justify-between min-w-0">
          <div>
            <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider block">
              Active Contracts
            </span>
            <div className="text-2xl font-black text-[#18181B] mt-1 tracking-tight">
              {globalKpis.activeProjects}
              <span className="text-xs font-medium text-[#71717A] ml-1.5">
                / {globalKpis.totalProjects} total
              </span>
            </div>
            <span className="text-[11px] text-[#0D7A5F] font-semibold mt-0.5 block">
              {globalKpis.planningProjects} in planning phase
            </span>
          </div>
          <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-100 flex items-center justify-center text-[#0D7A5F]">
            <FolderKanban className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white rounded-xl border border-[#E4E4E7] p-4.5 shadow-xs flex items-center justify-between min-w-0">
          <div>
            <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider block">
              Total Project Budget
            </span>
            <div className="text-2xl font-black text-[#18181B] mt-1 tracking-tight">
              {canSeeFinance ? formatCurrency(globalKpis.totalBudgetSum) : "—"}
            </div>
            <span className="text-[11px] text-[#71717A] font-medium mt-0.5 block">
              Sum of project budgets (not contract value)
            </span>
          </div>
          <div className="w-10 h-10 rounded-xl bg-sky-50 border border-sky-100 flex items-center justify-center text-sky-600">
            <Calculator className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white rounded-xl border border-[#E4E4E7] p-4.5 shadow-xs flex items-center justify-between min-w-0">
          <div>
            <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider block">
              Scheduled BOQ Value
            </span>
            <div className="text-2xl font-black text-[#0D7A5F] mt-1 tracking-tight">
              {canSeeFinance ? formatCurrency(globalKpis.totalBOQSum) : "—"}
            </div>
            <span className="text-[11px] text-[#52525B] font-semibold mt-0.5 block">
              {!canSeeFinance ? (
                <span className="text-[#71717A]">Finance figures need a finance permission</span>
              ) : globalKpis.totalBudgetSum >= globalKpis.totalBOQSum ? (
                <span className="text-emerald-700">Under overall budget headroom</span>
              ) : (
                <span className="text-rose-600">BOQ exceeds total project budgets</span>
              )}
            </span>
          </div>
          <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-100 flex items-center justify-center text-[#0D7A5F]">
            <Layers className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white rounded-xl border border-[#E4E4E7] p-4.5 shadow-xs flex items-center justify-between min-w-0">
          <div>
            <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider block">
              Task Completion
            </span>
            <div className="text-2xl font-black text-[#18181B] mt-1 tracking-tight">
              {globalKpis.overallVelocity}%
            </div>
            <span className="text-[11px] text-[#71717A] font-medium mt-0.5 block">
              {globalKpis.totalTasksCount} total milestone tasks
            </span>
          </div>
          <div className="w-10 h-10 rounded-xl bg-violet-50 border border-violet-100 flex items-center justify-center text-violet-600">
            <TrendingUp className="w-5 h-5" />
          </div>
        </div>
      </div>

      )}

      {/* Project selector — section pages only; selection persists via
          ?project= + localStorage across every Projects page. */}
      {!isOverview && (
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs flex flex-col sm:flex-row sm:items-center gap-3 min-w-0">
          <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider shrink-0">Project</span>
          <div className="flex-1 min-w-0">
            <SearchableSelect
              value={selectedProjectId || ""}
              onChange={(val) => { if (val) handleSelectProject(val); }}
              placeholder="Select project..."
              searchPlaceholder="Search contract, PRJ#, client..."
              options={projects.map((p) => ({ value: p.id, label: `${p.projectNumber} — ${p.name}${p.customer?.name ? ` (${p.customer.name})` : ""}` }))}
            />
          </div>
          {selectedProject && <StatusBadge status={selectedProject.status} />}
        </div>
      )}

      {/* Main workspace: directory + summary on Overview, full-width section page otherwise */}
      <div className={cn("grid grid-cols-1 gap-6 min-w-0", isOverview && "lg:grid-cols-12")}>
        {/* ================================================================= */}
        {/* LEFT COLUMN: COMMERCIAL CONTRACTS DIRECTORY                       */}
        {/* ================================================================= */}
        {isOverview && (
        <div className="lg:col-span-4 space-y-4 min-w-0">
          <div className="bg-white rounded-xl border border-[#E4E4E7] p-4 shadow-xs space-y-3.5 min-w-0 max-w-full">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                <Briefcase className="w-4 h-4 text-[#0D7A5F]" />
                Commercial Directory
              </h3>
              <span className="text-xs font-mono font-bold text-[#71717A] bg-[#F4F4F5] px-2 py-0.5 rounded-full">
                {filteredProjects.length}
              </span>
            </div>

            {/* Search Input */}
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#A1A1AA] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search contract, PRJ#, client..."
                className="w-full pl-9 pr-8 py-1.5 text-xs bg-[#FAFAFA] border border-[#E4E4E7] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B]"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#A1A1AA] hover:text-[#18181B]"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            {/* Status Filter Tabs */}
            <div className="flex flex-wrap items-center gap-1 pb-1 text-[11px] border-b border-[#E4E4E7]">
              {[
                { key: "all", label: "All" },
                { key: "planning", label: "Planning" },
                { key: "active", label: "Active" },
                { key: "completed", label: "Completed" },
                { key: "on_hold", label: "On Hold" },
              ].map((tab) => (
                <button
                  type="button"
                  key={tab.key}
                  onClick={() => setStatusFilter(tab.key)}
                  className={cn(
                    "px-2.5 py-1 rounded-md font-semibold transition whitespace-nowrap",
                    statusFilter === tab.key
                      ? "bg-[#18181B] text-white"
                      : "text-[#71717A] hover:text-[#18181B] hover:bg-[#F4F4F5]"
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Projects List */}
            <div className="space-y-2.5 max-h-[640px] overflow-y-auto pr-1">
              {loading ? (
                <div className="py-12 text-center text-xs text-[#71717A]">
                  <RefreshCw className="w-5 h-5 animate-spin mx-auto text-[#0D7A5F] mb-2" />
                  Loading commercial projects...
                </div>
              ) : filteredProjects.length === 0 ? (
                <div className="py-10 text-center text-xs text-[#71717A] border border-dashed border-[#E4E4E7] rounded-xl p-4">
                  <p className="font-semibold text-[#18181B]">No matching contracts found</p>
                  <p className="text-[11px] mt-1 text-[#71717A]">
                    {searchQuery || statusFilter !== "all"
                      ? "No projects match the current search/filter."
                      : canManageProjects
                        ? "Click '+ New Commercial Project' to start"
                        : canInquiry
                          ? "Click '+ Log Project Inquiry' to log the first inquiry. Projects are membership-scoped: you see projects you created, are assigned to, or must approve."
                          : "No projects visible to you. Projects are membership-scoped — you see projects you created, are assigned to (PM/AM/supervisor/team), or have a BOQ revision waiting for your approval. Ask the project manager to add you to the team if you expect to see one."}
                  </p>
                  {(searchQuery || statusFilter !== "all") && (
                    <button
                      type="button"
                      onClick={() => { setSearchQuery(""); setStatusFilter("all"); }}
                      className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#D4D4D8] bg-white text-xs font-semibold hover:bg-[#F4F4F5] transition"
                    >
                      Clear search & filter
                    </button>
                  )}
                  {(canManageProjects || canInquiry) && !searchQuery && statusFilter === "all" && projects.length === 0 && (<button
                    type="button"
                    onClick={handleOpenCreateProject}
                    className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D7A5F] text-white text-xs font-semibold hover:bg-[#0A624C] transition"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Create First Project
                  </button>)}
                </div>
              ) : (
                filteredProjects.map((proj) => {
                  const isSelected = selectedProjectId === proj.id;
                  const boqSum = (proj.boqItems || [])
                    .filter((it: any) => !(Number(it.version) === 0 && it.changeOrderRef))
                    .reduce((s, it) => s + Math.max(0, Number(it.plannedQty) || 0) * (Number(it.unitRate) || 0), 0);
                  const tasksDone = (proj.tasks || []).filter(
                    (t) => t.status === "Verified" || t.status === "Completed"
                  ).length;
                  const tasksTotal = (proj.tasks || []).length;
                  const pct = tasksTotal > 0 ? Math.round((tasksDone / tasksTotal) * 100) : 0;

                  return (
                    <div
                      key={proj.id}
                      onClick={() => handleSelectProject(proj.id)}
                      className={cn(
                        "w-full text-left rounded-xl border p-3.5 transition shadow-xs cursor-pointer relative group",
                        isSelected
                          ? "bg-white border-[#0D7A5F] ring-1.5 ring-[#0D7A5F]"
                          : "bg-white border-[#E4E4E7] hover:border-[#D4D4D8] hover:bg-[#FAFAFA]"
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="font-mono font-bold text-xs text-[#0D7A5F] bg-emerald-50 px-2 py-0.5 rounded border border-emerald-100">
                          {proj.projectNumber}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <StatusBadge status={proj.status} />
                          {/* Quick Card Action Buttons */}
                          {canManageProjects && (<>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleOpenEditProject(proj);
                            }}
                            className="opacity-100 lg:opacity-0 lg:group-hover:opacity-100 focus-visible:opacity-100 p-1 hover:bg-[#F4F4F5] rounded text-[#71717A] hover:text-[#18181B] transition"
                            title="Edit Project"
                            aria-label="Edit Project"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setProjectToDelete(proj);
                              setShowDeleteProjectModal(true);
                            }}
                            className="opacity-100 lg:opacity-0 lg:group-hover:opacity-100 focus-visible:opacity-100 p-1 hover:bg-rose-50 rounded text-[#71717A] hover:text-rose-600 transition"
                            title="Delete Project"
                            aria-label="Delete Project"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button></>)}
                        </div>
                      </div>

                      <h4 className="text-xs font-bold text-[#18181B] mt-2 leading-snug break-words">
                        {proj.name}
                      </h4>
                      <p className="text-[11px] text-[#71717A] mt-0.5 flex items-center gap-1 truncate">
                        <Building className="w-3 h-3 text-[#A1A1AA] shrink-0" />
                        <span>Client: {proj.customer?.name || "Unassigned"}</span>
                      </p>

                      {/* Mini Progress & Budget Bar */}
                      <div className="mt-3 pt-2.5 border-t border-[#E4E4E7] space-y-1.5 text-xs">
                        {canSeeFinance && (<>
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-[#71717A]">Budget:</span>
                          <span className="font-mono font-bold text-[#18181B]">
                            {formatCurrency(proj.totalBudget)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-[#71717A]">BOQ Scheduled:</span>
                          <span className="font-mono font-semibold text-[#0D7A5F]">
                            {formatCurrency(boqSum)}
                          </span>
                        </div>
                        </>)}

                        {/* Visual Task Velocity Micro Bar */}
                        <div className="pt-1 flex items-center justify-between text-[10px] text-[#71717A]">
                          <span>{tasksDone}/{tasksTotal} Tasks Done</span>
                          <span className="font-mono font-bold text-[#18181B]">{pct}%</span>
                        </div>
                        <div className="w-full bg-[#F4F4F5] rounded-full h-1.5 overflow-hidden">
                          <div
                            className="bg-[#0D7A5F] h-full rounded-full transition-all duration-300"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        )}

        {/* Selected project summary + this section's page content */}
        <div className={cn("space-y-6 min-w-0 max-w-full", isOverview && "lg:col-span-8")}>
          {selectedProject ? (
            <>
              {/* Project Overview Master Card */}
              <div className="bg-white rounded-xl border border-[#E4E4E7] p-5 shadow-xs min-w-0 max-w-full">
                <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-5 pb-5 border-b border-[#E4E4E7]">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono font-bold text-xs text-[#0D7A5F] bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200">
                        {selectedProject.projectNumber}
                      </span>
                      {/* Interactive Status Changer (manage only) */}
                      {!canManageProjects ? <StatusBadge status={selectedProject.status} /> : (
                      <select
                        value={selectedProject.status}
                        onChange={(e) => handleQuickStatusChange(e.target.value)}
                        className="bg-white text-xs py-0.5 px-2 rounded-lg border border-[#D4D4D8] font-semibold text-[#18181B] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none"
                      >
                        <option value="planning">Status: Planning</option>
                        <option value="active">Status: Active</option>
                        <option value="completed">Status: Completed</option>
                        <option value="on_hold">Status: On Hold</option>
                      </select>
                      )}
                    </div>

                    <h2 className="text-lg font-bold text-[#18181B] mt-2 break-words">
                      {selectedProject.name}
                    </h2>

                    <div className="flex items-center gap-4 text-xs text-[#52525B] mt-1.5 flex-wrap">
                      <span className="flex items-center gap-1.5">
                        <Building className="w-3.5 h-3.5 text-[#0D7A5F]" />
                        <span>Client: </span>
                        <strong className="text-[#18181B]">{selectedProject.customer?.name}</strong>
                      </span>
                      {selectedProject.customer?.phone && (
                        <span className="text-[#71717A] text-[11px]">
                          ({selectedProject.customer.phone})
                        </span>
                      )}
                      <span className="flex items-center gap-1.5 text-[11px] text-[#71717A]">
                        <Calendar className="w-3.5 h-3.5 text-[#A1A1AA]" />
                        <span>
                          {formatDate(selectedProject.startDate)} → {formatDate(selectedProject.endDate)}
                        </span>
                      </span>
                    </div>
                  </div>

                  {/* Actions & Progress */}
                  <div className="flex flex-wrap items-center gap-4 shrink-0 min-w-0">
                    <div className="text-center">
                      <ProgressRing
                        percentage={milestoneProgress}
                        label="Task Rate"
                        sublabel={`${completedTasksCount} of ${totalTasksCount} tasks verified`}
                        size={100}
                      />
                    </div>

                    <div className="flex flex-col gap-1.5">
                      {(isOverview || activeTab === "boq" || activeTab === "revisions") && hasPermission("estimates.create") && (
                      <button
                        type="button"
                        onClick={() => router.push("/estimates/estimates?create=boq")}
                        className="px-3 py-1.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs"
                        title="Create a new BOQ document in Estimates & Billing, then convert it to a project"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Create New BOQ
                      </button>
                      )}
                      {(isOverview || activeTab === "boq") && canEditBoq && (
                      <button
                        type="button"
                        onClick={handleOpenAddBOQ}
                        className="px-3 py-1.5 rounded-lg border border-[#0D7A5F]/40 bg-emerald-50 hover:bg-emerald-100 text-xs font-semibold text-[#0D7A5F] inline-flex items-center gap-1.5 transition shadow-xs"
                        title="Add one BOQ line item to this selected project"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Add BOQ Item
                      </button>
                      )}
                      {isOverview && canManageProjects && (
                      <button
                        type="button"
                        onClick={() => handleOpenEditProject(selectedProject)}
                        className="px-3 py-1.5 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-xs"
                      >
                        <Edit3 className="w-3.5 h-3.5 text-[#71717A]" />
                        Edit Project
                      </button>
                      )}
                      {(isOverview || activeTab === "boq" || activeTab === "revisions") && (<>
                      <button
                        type="button"
                        onClick={handleExportBOQToCSV}
                        className="px-3 py-1.5 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-xs"
                      >
                        <Download className="w-3.5 h-3.5 text-[#0D7A5F]" />
                        Export BOQ CSV
                      </button>
                      <button
                        type="button"
                        onClick={handlePrintBOQ}
                        className="px-3 py-1.5 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-xs"
                      >
                        Print BOQ
                      </button>
                      </>)}
                      {isOverview && canManageProjects && (
                      <button
                        type="button"
                        onClick={() => {
                          setProjectToDelete(selectedProject);
                          setShowDeleteProjectModal(true);
                        }}
                        className="px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-xs font-semibold text-rose-700 inline-flex items-center gap-1.5 transition"
                      >
                        <Trash2 className="w-3.5 h-3.5 text-rose-600" />
                        Delete
                      </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Financial Headroom & Variance Strip (finance roles only) */}
                {canSeeFinance && (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 gap-3 pt-4 text-xs min-w-0">
                  <div className="bg-[#FAFAFA] rounded-xl p-3 border border-[#E4E4E7] min-w-0">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider">
                        Contract Value
                      </span>
                      <span className="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-purple-50 text-purple-700 border border-purple-200">
                        R{Math.max(0, (selectedProject.revision || 1) - 1)}
                      </span>
                    </div>
                    <span className="font-mono font-bold text-sm text-[#18181B] mt-1 block">
                      {formatCurrency(effectiveContract)}
                    </span>
                    <span className="text-[10px] text-[#71717A] mt-0.5 block">
                      {selectedProject.contractValue
                        ? `Retention: ${selectedProject.retentionPercent || 0}%`
                        : "Contract not set — budget/BOQ fallback shown"}
                    </span>
                  </div>

                  <div className="bg-[#FAFAFA] rounded-xl p-3 border border-[#E4E4E7] min-w-0">
                    <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
                      {hasTrackTotals
                        ? trackTotals!.budgetHeadsApproved
                          ? "Approved Budget Heads"
                          : "Budget Heads (Track & Control)"
                        : "Project Budget"}
                    </span>
                    <span className="font-mono font-bold text-sm text-[#18181B] mt-1 block break-words">
                      {formatCurrency(hasTrackTotals ? budgetHeadsTotal : selectedProject.totalBudget || 0)}
                    </span>
                    <span className="text-[10px] text-[#71717A] mt-0.5 block">
                      {hasTrackTotals
                        ? trackTotals!.hasBudgetHeads
                          ? "Material + labour + petty + transport + other"
                          : "No budget heads set yet"
                        : trackFetchFailed
                        ? "Budget heads unavailable — project budget shown"
                        : "Loading budget heads…"}
                    </span>
                  </div>

                  <div className="bg-[#FAFAFA] rounded-xl p-3 border border-[#E4E4E7] min-w-0">
                    <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
                      Planned BOQ Value
                    </span>
                    <span className="font-mono font-bold text-sm text-[#0D7A5F] mt-1 block break-words">
                      {formatCurrency(scheduledBOQTotal)}
                    </span>
                    <span className="text-[10px] text-[#71717A] mt-0.5 block">
                      {scheduledBoqItems.length} scheduled items at sale rates
                    </span>
                  </div>

                  <div className="bg-[#FAFAFA] rounded-xl p-3 border border-[#E4E4E7] min-w-0">
                    <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
                      {hasTrackTotals ? "Actual Cost (Track & Control)" : "Actual Cost (BOQ only)"}
                    </span>
                    <span className="font-mono font-bold text-sm text-[#18181B] mt-1 block break-words">
                      {formatCurrency(actualCostTotal)}
                    </span>
                    <span className="text-[10px] text-[#71717A] mt-0.5 block">
                      {hasTrackTotals
                        ? `Exposure (actual + committed) ${formatCurrency(trackTotals!.exposure)} · forecast ${formatCurrency(trackTotals!.forecastFinalCost)}`
                        : trackFetchFailed
                        ? "Track & Control unavailable — BOQ actual only"
                        : "Loading Track & Control…"}
                    </span>
                  </div>

                  <div
                    className={cn(
                      "rounded-xl p-3 border min-w-0",
                      costVariance >= 0
                        ? "bg-emerald-50/70 border-emerald-200 text-emerald-900"
                        : "bg-rose-50 border-rose-200 text-rose-900"
                    )}
                  >
                    <span className="text-[10px] font-bold uppercase tracking-wider block">
                      {costVariance >= 0 ? (hasTrackTotals && budgetHeadsTotal > 0 ? "Budget Headroom" : "Cost Savings Margin") : "Cost Overrun"}
                    </span>
                    <div className="flex items-center gap-1.5 mt-1">
                      <span className="font-mono font-bold text-sm">
                        {costVariance >= 0 ? `+${formatCurrency(costVariance)}` : `-${formatCurrency(Math.abs(costVariance))}`}
                      </span>
                    </div>
                    <span className="text-[10px] font-medium opacity-80 mt-0.5 block">
                      {varianceBasis > 0
                        ? `${Math.abs(Math.round((costVariance / varianceBasis) * 100))}% vs ${varianceBasisLabel}`
                        : "0%"}
                    </span>
                  </div>

                  <div className="bg-[#FAFAFA] rounded-xl p-3 border border-[#E4E4E7] min-w-0">
                    <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
                      Projected Margin % of Contract
                    </span>
                    <span className="font-mono font-bold text-sm text-teal-800 mt-1 block">
                      {formatCurrency(projectedMargin)}
                    </span>
                    <span className="text-[10px] font-bold text-emerald-700 mt-0.5 block">
                      {hasForecastMargin
                        ? `${marginPercent}% of contract vs forecast final cost`
                        : `${marginPercent}% of contract vs actual cost so far (no forecast yet)`}
                    </span>
                  </div>
                </div>
                )}
              </div>

              {!isOverview && (
                <div className="flex items-center gap-2 min-w-0">
                  <h3 className="text-sm font-bold text-[#18181B] truncate">{sectionMeta.label}</h3>
                  <span className="text-[10px] font-bold uppercase tracking-wider text-[#71717A] bg-[#F4F4F5] px-2 py-0.5 rounded-full shrink-0">{sectionMeta.group}</span>
                </div>
              )}

              {/* ============================================================= */}
              {/* TAB 1: BILL OF QUANTITIES (BOQ)                               */}
              {/* ============================================================= */}
              {!isOverview && activeTab === "boq" && (
                <div key={selectedProject.id} className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden space-y-0 min-w-0 max-w-full">
                  {/* BOQ Approval Banner */}
                  {(() => {
                    const boqStatus = (selectedProject.boqStatus || "draft").toLowerCase();
                    const chipCls =
                      boqStatus === "approved"
                        ? "bg-emerald-100 text-emerald-800"
                        : boqStatus === "submitted"
                        ? "bg-amber-100 text-amber-800"
                        : boqStatus === "rejected"
                        ? "bg-rose-100 text-rose-800"
                        : "bg-[#F4F4F5] text-[#52525B]";
                    return (
                      <div className="px-4 py-3 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center gap-2">
                        <span className="text-[11px] font-bold text-[#18181B] uppercase tracking-wider">
                          BOQ Approval
                        </span>
                        <span
                          className={cn(
                            "text-[10px] font-bold px-2 py-0.5 rounded-full capitalize",
                            chipCls
                          )}
                        >
                          {boqStatus}
                        </span>
                        <span className="text-[11px] text-[#71717A]">
                          {boqStatus === "approved"
                            ? "This BOQ is approved and read-only — changes go through BOQ Revisions & Variations. Progress updates stay available."
                            : boqStatus === "submitted"
                            ? "Revision submitted / manager-approved — read-only until client lock."
                            : "Draft BOQ — snapshot it as R0 in BOQ Revisions and send for Manager approval."}
                        </span>
                        <span className="ml-auto text-[11px] font-semibold text-[#0D7A5F]">
                          Approval runs through BOQ Revisions (R0 → Manager → Client lock)
                        </span>
                      </div>
                    );
                  })()}

                  {/* BOQ Toolbar */}
                  <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                    <div className="flex items-center gap-2 w-full sm:w-auto">
                      <div className="relative w-full sm:w-64">
                        <Search className="w-3.5 h-3.5 text-[#A1A1AA] absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={boqSearch}
                          onChange={(e) => setBoqSearch(e.target.value)}
                          placeholder="Search BOQ code, description..."
                          className="w-full pl-9 pr-7 py-1.5 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B]"
                        />
                        {boqSearch && (
                          <button
                            type="button"
                            onClick={() => setBoqSearch("")}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-[#A1A1AA] hover:text-[#18181B]"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </div>

                      {canEditBoq && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={handleLoadSampleBOQPackage}
                        className="h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition shrink-0"
                        title="Load standard MEP templates"
                      >
                        <Sparkles className="w-3.5 h-3.5 text-[#0D7A5F]" />
                        <span>Load Template</span>
                      </button>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto justify-end">
                      {selectedBoqIds.length > 0 && hasPermission("procurement.pr.create") && (
                        <button
                          type="button"
                          onClick={() => setShowProcurementDrawer(true)}
                          className="h-8 px-3 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs animate-in fade-in"
                        >
                          <ShoppingCart className="w-3.5 h-3.5" />
                          <span>Raise Requisition ({selectedBoqIds.length})</span>
                        </button>
                      )}

                      {canEditBoq && (
                      <button
                        type="button"
                        onClick={handleOpenAddBOQ}
                        className="h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add BOQ Item</span>
                      </button>
                      )}
                    </div>
                  </div>

                  {/* BOQ Dense Table */}
                  <div className="max-w-full overflow-x-auto">
                    <table className="w-full min-w-[900px] text-left text-xs border-collapse">
                      <thead>
                        <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                          <th className="py-2.5 px-3 text-center w-10">
                            <input
                              type="checkbox"
                              aria-label="Select all filtered BOQ items"
                              ref={(el) => {
                                if (el) {
                                  const sel = filteredBOQItems.filter((i) => selectedBoqIds.includes(i.id)).length;
                                  el.indeterminate = sel > 0 && sel < filteredBOQItems.length;
                                }
                              }}
                              checked={
                                filteredBOQItems.length > 0 &&
                                filteredBOQItems.every((i) => selectedBoqIds.includes(i.id))
                              }
                              onChange={(e) => {
                                const filteredIds = filteredBOQItems.map((i) => i.id);
                                if (e.target.checked) {
                                  setSelectedBoqIds(Array.from(new Set([...selectedBoqIds, ...filteredIds])));
                                } else {
                                  setSelectedBoqIds(selectedBoqIds.filter((id) => !filteredIds.includes(id)));
                                }
                              }}
                              className="rounded border-[#D4D4D8] text-[#0D7A5F] focus:ring-[#0D7A5F]"
                            />
                          </th>
                          <th className="py-2.5 px-2.5">Item Code</th>
                          <th className="py-2.5 px-2.5 min-w-[160px]">Description & Scope</th>
                          <th className="py-2.5 px-2.5 text-center">Unit</th>
                          <th className="py-2.5 px-2.5 text-center">Planned Qty</th>
                          <th className="py-2.5 px-2.5 text-right">Unit Rate</th>
                          <th className="py-2.5 px-2.5 text-right">Planned Total</th>
                          <th className="py-2.5 px-2.5 text-right">Actual Incurred</th>
                          <th className="py-2.5 px-2.5 text-center">Status</th>
                          <th className="py-2.5 px-2.5 text-center">Tasks</th>
                          <th className="py-2.5 px-2.5 text-right sticky right-0 bg-[#F4F4F5]">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E4E4E7]">
                        {filteredBOQItems.length === 0 ? (
                          <tr>
                            <td colSpan={11} className="py-12 text-center text-xs text-[#71717A]">
                              <p className="font-semibold text-[#18181B]">No BOQ items found</p>
                              <p className="text-[11px] mt-0.5">
                                {boqSearch.trim() && (selectedProject.boqItems?.length || 0) > 0
                                  ? <>No items match &quot;{boqSearch.trim()}&quot;.</>
                                  : boqLocked
                                    ? <>BOQ is {boqStatus} and read-only.</>
                                    : canManageProjects
                                      ? <>Add items manually or use &quot;Load Template&quot; to populate standard MEP scopes.</>
                                      : <>Your role can view the BOQ but not add items — that needs the projects.manage permission.</>}
                              </p>
                              {boqSearch.trim() && (selectedProject.boqItems?.length || 0) > 0 && (
                                <button
                                  type="button"
                                  onClick={() => setBoqSearch("")}
                                  className="mt-3 px-3 py-1.5 rounded-lg border border-[#D4D4D8] bg-white text-xs font-semibold hover:bg-[#F4F4F5] transition"
                                >
                                  Clear Search
                                </button>
                              )}
                              {canEditBoq && !boqSearch.trim() && (
                              <div className="mt-3 flex items-center justify-center gap-2">
                                <button
                                  type="button"
                                  onClick={handleOpenAddBOQ}
                                  className="px-3 py-1.5 rounded-lg bg-[#0D7A5F] text-white text-xs font-semibold hover:bg-[#0A624C] transition"
                                >
                                  + Add Item
                                </button>
                                <button
                                  type="button"
                                  onClick={handleLoadSampleBOQPackage}
                                  className="px-3 py-1.5 rounded-lg border border-[#D4D4D8] bg-white text-xs font-semibold text-[#18181B] hover:bg-[#F4F4F5] transition"
                                >
                                  Load Sample MEP
                                </button>
                              </div>
                              )}
                            </td>
                          </tr>
                        ) : (
                          filteredBOQItems.map((item) => {
                            const rowTotal = (Number(item.plannedQty) || 0) * (Number(item.unitRate) || 0);
                            const tasksCount = item.tasks?.length || 0;
                            const isSelected = selectedBoqIds.includes(item.id);

                            return (
                              <tr
                                key={item.id}
                                className={cn(
                                  "hover:bg-[#FAFAFA] transition group",
                                  isSelected && "bg-emerald-50/40"
                                )}
                              >
                                <td className="py-3 px-3 text-center">
                                  <input
                                    type="checkbox"
                                    checked={isSelected}
                                    onChange={(e) => {
                                      if (e.target.checked) {
                                        setSelectedBoqIds([...selectedBoqIds, item.id]);
                                      } else {
                                        setSelectedBoqIds(selectedBoqIds.filter((id) => id !== item.id));
                                      }
                                    }}
                                    className="rounded border-[#D4D4D8] text-[#0D7A5F] focus:ring-[#0D7A5F]"
                                  />
                                </td>
                                <td className="py-3 px-2.5 font-mono font-bold text-[#18181B]">
                                  <div className="flex items-center gap-1.5">
                                    <span>{item.itemCode}</span>
                                    {item.version && item.version > 1 && (
                                      <span className="text-[9px] font-mono px-1 py-0.2 rounded bg-purple-50 text-purple-700 border border-purple-200">
                                        v{item.version}
                                      </span>
                                    )}
                                  </div>
                                  <div className="text-[10px] uppercase font-semibold text-[#71717A] mt-0.5">
                                    {item.category || "material"}
                                  </div>
                                </td>
                                <td className="py-3 px-2.5">
                                  <p className="font-medium text-[#18181B]">{item.description}</p>
                                  {item.changeOrderRef && (
                                    <span className="text-[10px] text-purple-700 font-mono">
                                      Variation: {item.changeOrderRef}
                                    </span>
                                  )}
                                </td>
                                <td className="py-3 px-2.5 text-center">
                                  <span className="font-mono text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-[#F4F4F5] text-[#52525B] border border-[#E4E4E7]">
                                    {item.unit}
                                  </span>
                                </td>
                                <td className="py-3 px-2.5 text-center font-mono font-bold text-[#18181B]">
                                  {item.plannedQty}
                                </td>
                                <td className="py-3 px-2.5 text-right font-mono text-[#52525B]">
                                  {formatCurrency(item.unitRate)}
                                </td>
                                <td className="py-3 px-2.5 text-right font-mono font-bold text-[#0D7A5F]">
                                  {formatCurrency(rowTotal)}
                                </td>
                                <td className="py-3 px-2.5 text-right font-mono">
                                  {item.actualCost !== undefined && item.actualCost > 0 ? (
                                    <div>
                                      <span
                                        className={cn(
                                          "font-bold",
                                          item.actualCost > rowTotal ? "text-rose-600" : "text-emerald-700"
                                        )}
                                      >
                                        {formatCurrency(item.actualCost)}
                                      </span>
                                      <div className="text-[10px] text-[#71717A]">
                                        Qty: {item.actualQty ?? 0}
                                      </div>
                                    </div>
                                  ) : (
                                    <span className="text-[#A1A1AA] italic text-[11px]">-</span>
                                  )}
                                </td>
                                <td className="py-3 px-2.5 text-center">
                                  <span
                                    className={cn(
                                      "text-[10px] font-bold px-2 py-0.5 rounded-full capitalize inline-block",
                                      item.status === "completed"
                                        ? "bg-emerald-100 text-emerald-800"
                                        : item.status === "procuring"
                                        ? "bg-amber-100 text-amber-800"
                                        : item.status === "in_progress"
                                        ? "bg-blue-100 text-blue-800"
                                        : "bg-[#F4F4F5] text-[#52525B]"
                                    )}
                                  >
                                    {item.status || "pending"}
                                  </span>
                                  {item.completedQty !== undefined && item.completedQty > 0 && (
                                    <div className="text-[10px] text-[#71717A] mt-0.5 font-mono">
                                      {item.completedQty}/{item.plannedQty} {item.unit}
                                    </div>
                                  )}
                                  {item.overrunStatus === "pending" && (
                                    <div className="mt-1.5 space-y-1">
                                      <span className="inline-block text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">
                                        Overrun pending: qty {item.pendingActualQty ?? "—"}
                                        {item.pendingActualCost !== undefined &&
                                        item.pendingActualCost !== null
                                          ? ` · ${formatCurrency(item.pendingActualCost)}`
                                          : ""}
                                      </span>
                                      {hasPermission("projects.approve_overrun") && (
                                        <div className="flex items-center justify-center gap-1.5">
                                          <button
                                            type="button"
                                            onClick={() =>
                                              projectAction(
                                                "approve_overrun",
                                                { boqItemId: item.id },
                                                "Overrun approved."
                                              )
                                            }
                                            className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-600 text-white hover:bg-emerald-700 transition"
                                          >
                                            Approve
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              projectAction(
                                                "reject_overrun",
                                                { boqItemId: item.id },
                                                "Overrun rejected."
                                              )
                                            }
                                            className="text-[10px] font-bold px-2 py-0.5 rounded bg-white border border-rose-200 text-rose-700 hover:bg-rose-50 transition"
                                          >
                                            Reject
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </td>
                                <td className="py-3 px-2.5 text-center">
                                  {tasksCount > 0 ? (
                                    <span className="inline-flex items-center gap-1 font-mono text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200">
                                      <CheckCircle2 className="w-3 h-3 text-[#0D7A5F]" />
                                      {tasksCount}
                                    </span>
                                  ) : canTasks ? (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenAddTask(item.id)}
                                      className="text-[10px] text-[#71717A] hover:text-[#0D7A5F] underline"
                                      title="Create task for this item"
                                    >
                                      + Task
                                    </button>
                                  ) : (
                                    <span className="text-[10px] text-[#A1A1AA]">0</span>
                                  )}
                                </td>
                                <td className="py-3 px-2.5 text-right sticky right-0 bg-white">
                                  <div className="flex items-center justify-end gap-1.5">
                                    {canManageProjects && (<>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setSelectedBoqForProgress(item);
                                        setShowBoqProgressModal(true);
                                      }}
                                      className="p-1 hover:bg-teal-50 rounded text-teal-600 hover:text-teal-800 transition"
                                      title="Update Actuals & Consumption"
                                      aria-label="Update Actuals & Consumption"
                                    >
                                      <Calculator className="w-3.5 h-3.5" />
                                    </button>
                                    </>)}
                                    {canTasks && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenAddTask(item.id)}
                                      className="p-1 hover:bg-[#F4F4F5] rounded text-[#71717A] hover:text-[#0D7A5F] transition"
                                      title="Add Task for this BOQ Item"
                                      aria-label="Add Task for this BOQ Item"
                                    >
                                      <Plus className="w-3.5 h-3.5" />
                                    </button>
                                    )}
                                    {canEditBoq && (<>
                                    <button
                                      type="button"
                                      onClick={() => handleOpenEditBOQ(item)}
                                      className="p-1 hover:bg-[#F4F4F5] rounded text-[#71717A] hover:text-[#18181B] transition"
                                      title="Edit BOQ Item"
                                      aria-label="Edit BOQ Item"
                                    >
                                      <Edit3 className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setBoqToDelete(item);
                                        setShowDeleteBoqModal(true);
                                      }}
                                      className="p-1 hover:bg-rose-50 rounded text-[#71717A] hover:text-rose-600 transition"
                                      title="Delete BOQ Item"
                                      aria-label="Delete BOQ Item"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                    </>)}
                                    {!canManageProjects && !canTasks && <span className="text-[10px] text-[#A1A1AA]">View only</span>}
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                      {filteredBOQItems.length > 0 && (
                        <tfoot>
                          <tr className="border-t-2 border-[#E4E4E7] bg-[#FAFAFA] font-bold text-xs text-[#18181B]">
                            <td className="py-3 px-2.5 uppercase text-[11px]" colSpan={4}>
                              {boqSearch.trim()
                                ? `Filtered Items (${filteredBOQItems.length} of ${scheduledBoqItems.length} scheduled)`
                                : `Total Scheduled Items (${scheduledBoqItems.length})`}
                            </td>
                            <td className="py-3 px-2.5 text-center font-mono text-[#71717A]" title="Quantities use mixed units and are not summed">
                              —
                            </td>
                            <td className="py-3 px-2.5 text-right text-[11px] text-[#71717A]">
                              {boqSearch.trim() ? "Filtered Sum:" : "Scheduled Sum:"}
                            </td>
                            <td className="py-3 px-2.5 text-right font-mono text-[#0D7A5F] text-sm font-black">
                              {formatCurrency(
                                (boqSearch.trim() ? filteredBOQItems : scheduledBoqItems).reduce(
                                  (s, it) => s + (Number(it.plannedQty) || 0) * (Number(it.unitRate) || 0),
                                  0
                                )
                              )}
                              {boqSearch.trim() && (
                                <span className="block text-[10px] font-semibold text-[#71717A]">
                                  Scheduled total {formatCurrency(scheduledBOQTotal)}
                                </span>
                              )}
                            </td>
                            <td colSpan={4} />
                          </tr>
                        </tfoot>
                      )}
                    </table>
                  </div>
                </div>
              )}

              {/* ============================================================= */}
              {/* TAB 2: MILESTONE TASKS EXECUTION                             */}
              {/* ============================================================= */}
              {!isOverview && activeTab === "tasks" && (
                <>
                <div className="mb-4"><ProjectTasksBoardTab key={selectedProject.id} projectId={selectedProject.id} boqItems={selectedProject.boqItems || []} isProjectManager={isPmOfSelected} onRefresh={() => loadData(selectedProject.id)} showToast={showToast} /></div>
                <div key={selectedProject.id} className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden min-w-0 max-w-full">
                  <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                    <div>
                      <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                        Milestone Task Execution
                      </h3>
                      <p className="text-[11px] text-[#71717A] mt-0.5">
                        State machine: Created → Assigned → InProgress → Completed → Verified.
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto justify-end">
                      {/* Filter by Status */}
                      <select
                        value={taskStatusFilter}
                        onChange={(e) => setTaskStatusFilter(e.target.value)}
                        className="bg-white text-xs py-1.5 px-2.5 rounded-lg border border-[#D4D4D8] font-medium text-[#18181B] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none"
                      >
                        <option value="ALL">All Statuses</option>
                        <option value="Created">Created</option>
                        <option value="Assigned">Assigned</option>
                        <option value="Accepted">Accepted</option>
                        <option value="InProgress">InProgress</option>
                        <option value="Completed">Completed</option>
                        <option value="Verified">Verified</option>
                        <option value="Cancelled">Cancelled</option>
                      </select>

                      {canTasks && (
                      <button
                        type="button"
                        onClick={() => handleOpenAddTask()}
                        className="h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add Task</span>
                      </button>
                      )}
                    </div>
                  </div>

                  <div className="divide-y divide-[#E4E4E7]">
                    {filteredTasks.length === 0 ? (
                      <div className="py-12 text-center text-xs text-[#71717A]">
                        <ListTodo className="w-8 h-8 text-[#A1A1AA] mx-auto mb-2 opacity-50" />
                        <p className="font-semibold text-[#18181B]">No milestone tasks found</p>
                        <p className="text-[11px] mt-0.5">
                          {taskStatusFilter !== "ALL"
                            ? `No tasks currently with status "${taskStatusFilter}"`
                            : canTasks
                              ? "Create execution tasks linked to your BOQ schedule to track job milestones."
                              : "Your role can view tasks but not create them — that needs the projects.tasks (or projects.manage) permission."}
                        </p>
                        {canTasks && taskStatusFilter === "ALL" && (
                        <button
                          type="button"
                          onClick={() => handleOpenAddTask()}
                          className="mt-3 px-3 py-1.5 rounded-lg bg-[#0D7A5F] text-white text-xs font-semibold hover:bg-[#0A624C] transition inline-flex items-center gap-1.5"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          Add First Task
                        </button>
                        )}
                      </div>
                    ) : (
                      filteredTasks.map((task) => (
                        <div
                          key={task.id}
                          className="p-4 hover:bg-[#FAFAFA] transition flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4"
                        >
                          <div className="space-y-1 min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap min-w-0">
                              <h4 className="text-xs font-bold text-[#18181B] break-words min-w-0">{task.title}</h4>
                              {task.boqItem && (
                                <span className="font-mono text-[10px] font-bold text-[#0D7A5F] bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">
                                  Linked: {task.boqItem.itemCode}
                                </span>
                              )}
                            </div>

                            {task.description && (
                              <p className="text-[11px] text-[#52525B] max-w-xl break-words">
                                {task.description}
                              </p>
                            )}

                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#71717A] pt-0.5">
                              <span className="flex items-center gap-1">
                                <User className="w-3 h-3 text-[#A1A1AA]" />
                                <span>
                                  Assigned:{" "}
                                  <strong className="text-[#18181B]">
                                    {task.assignedTechnician?.name || "Unassigned"}
                                  </strong>
                                </span>
                              </span>
                              <span>•</span>
                              <span>Created: {formatDate(task.createdAt)}</span>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2.5 shrink-0 self-end sm:self-auto justify-end">
                            <StatusBadge status={task.status} />

                            {/* State Machine Transition Dropdown */}
                            <select
                              value={task.status}
                              disabled={!canTasks || submitting}
                              title={canTasks ? undefined : "Changing task status needs the projects.tasks (or projects.manage) permission"}
                              onChange={(e) => handleUpdateTaskStatus(task.id, e.target.value)}
                              className="bg-white text-xs py-1 px-2 rounded-lg border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] font-semibold"
                              aria-label={`Status for ${task.title}`}
                            >
                              {(TASK_TRANSITIONS[task.status] || [task.status]).map((st) => (
                                <option key={st} value={st}>{st}</option>
                              ))}
                            </select>

                            {canTasks && (<>
                            <button
                              type="button"
                              onClick={() => handleOpenEditTask(task)}
                              className="p-1.5 hover:bg-[#F4F4F5] rounded-lg text-[#71717A] hover:text-[#18181B] transition"
                              title="Edit Task"
                              aria-label="Edit Task"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setTaskToDelete(task);
                                setShowDeleteTaskModal(true);
                              }}
                              className="p-1.5 hover:bg-rose-50 rounded-lg text-[#71717A] hover:text-rose-600 transition"
                              title="Delete Task"
                              aria-label="Delete Task"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                            </>)}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </>)}

              {/* ============================================================= */}
              {/* TAB 3: FINANCIAL & BUDGET ANALYSIS                           */}
              {/* ============================================================= */}
              {!isOverview && activeTab === "analytics" && (
                <div key={selectedProject.id} className="space-y-6 min-w-0 max-w-full">
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                    {[
                      { label: "Quoted Cost", value: hasTrackTotals ? trackTotals!.quotedCost : null },
                      { label: hasTrackTotals ? "Actual Cost" : "Actual Cost (BOQ only)", value: actualCostTotal },
                      { label: "Committed", value: hasTrackTotals ? trackTotals!.committed : null },
                      { label: "Forecast Final Cost", value: hasForecastMargin ? trackTotals!.forecastFinalCost : null },
                      { label: "Exposure (Actual + Committed)", value: hasTrackTotals ? trackTotals!.exposure : null },
                      { label: "Variance vs Basis", value: hasTrackTotals ? costVariance : null },
                      { label: hasForecastMargin ? "Projected Margin (Contract - Forecast)" : "Margin vs Actual So Far", value: projectedMargin },
                      { label: "Approved Budget Heads", value: hasTrackTotals ? budgetHeadsTotal : null },
                    ].map((k) => (
                      <div key={k.label} className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs">
                        <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">{k.label}</span>
                        <span className="font-mono font-bold text-sm text-[#18181B] mt-1 block">
                          {k.value === null ? (trackFetchFailed ? "Unavailable" : "Loading…") : formatCurrency(k.value)}
                        </span>
                      </div>
                    ))}
                  </div>
                  <p className="text-[11px] text-[#71717A]">
                    {hasTrackTotals
                      ? "Figures from Track & Control. Full per-item / per-head breakdown is in the Track & Control section."
                      : trackFetchFailed
                        ? "Track & Control figures unavailable — only BOQ actual cost is shown; other cards are not zero, they are missing."
                        : "Loading Track & Control figures…"}
                  </p>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6 min-w-0">
                    {/* Top 5 High Value BOQ Items */}
                    <div className="bg-white rounded-xl border border-[#E4E4E7] p-5 shadow-xs space-y-4 min-w-0 max-w-full">
                      <div className="flex items-center justify-between">
                        <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                          <PieChart className="w-4 h-4 text-[#0D7A5F]" />
                          Highest Value BOQ Items
                        </h3>
                        <span className="text-[11px] text-[#71717A]">By scheduled total</span>
                      </div>

                      <div className="space-y-3">
                        {scheduledBoqItems.length === 0 && (
                          <p className="text-xs text-[#71717A] italic">No BOQ items yet.</p>
                        )}
                        {[...(selectedProject.boqItems || [])]
                          .filter((item: any) => !(Number(item.version) === 0 && item.changeOrderRef))
                          .sort(
                            (a, b) =>
                              (Number(b.plannedQty) || 0) * (Number(b.unitRate) || 0) -
                              (Number(a.plannedQty) || 0) * (Number(a.unitRate) || 0)
                          )
                          .slice(0, 5)
                          .map((item, idx) => {
                            const val = Math.max(0, Number(item.plannedQty) || 0) * (Number(item.unitRate) || 0);
                            const share = scheduledBOQTotal > 0 ? Math.min(100, Math.max(0, Math.round((val / scheduledBOQTotal) * 100))) : 0;

                            return (
                              <div key={item.id} className="space-y-1 text-xs">
                                <div className="flex items-center justify-between gap-2 min-w-0">
                                  <span className="font-semibold text-[#18181B] truncate min-w-0 flex-1">
                                    {idx + 1}. {item.itemCode} - {item.description}
                                  </span>
                                  <span className="font-mono font-bold text-[#0D7A5F] shrink-0 whitespace-nowrap">
                                    {formatCurrency(val)} ({share}%)
                                  </span>
                                </div>
                                <div className="w-full bg-[#F4F4F5] rounded-full h-1.5 overflow-hidden">
                                  <div
                                    className="bg-[#0D7A5F] h-full rounded-full transition-all"
                                    style={{ width: `${share}%` }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                      </div>
                    </div>

                    {/* Milestone State Machine Distribution */}
                    <div className="bg-white rounded-xl border border-[#E4E4E7] p-5 shadow-xs space-y-4 min-w-0 max-w-full">
                      <div className="flex items-center justify-between">
                        <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                          <CheckCircle2 className="w-4 h-4 text-[#0D7A5F]" />
                          Milestone Task Breakdown
                        </h3>
                        <span className="text-[11px] text-[#71717A]">Workflow lifecycle</span>
                      </div>

                      <div className="space-y-3 text-xs">
                        {totalTasksCount === 0 && (
                          <p className="text-xs text-[#71717A] italic">No tasks yet.</p>
                        )}
                        {["Created", "Assigned", "InProgress", "Completed", "Verified"].map((st) => {
                          const count = (selectedProject.tasks || []).filter((t) => t.status === st).length;
                          const pct = totalTasksCount > 0 ? Math.round((count / totalTasksCount) * 100) : 0;

                          return (
                            <div key={st} className="space-y-1">
                              <div className="flex items-center justify-between gap-2 min-w-0">
                                <div className="flex items-center gap-2 min-w-0">
                                  <StatusBadge status={st} />
                                  <span className="text-[#52525B] font-medium">{st}</span>
                                </div>
                                <span className="font-mono font-bold text-[#18181B] shrink-0 whitespace-nowrap">
                                  {count} tasks ({pct}%)
                                </span>
                              </div>
                              <div className="w-full bg-[#F4F4F5] rounded-full h-1.5 overflow-hidden">
                                <div
                                  className={cn(
                                    "h-full rounded-full transition-all",
                                    st === "Verified" || st === "Completed"
                                      ? "bg-emerald-600"
                                      : st === "InProgress"
                                      ? "bg-sky-500"
                                      : "bg-slate-400"
                                  )}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* ============================================================= */}
              {/* TAB 4: INTERACTIVE GANTT & SCHEDULE                           */}
              {/* ============================================================= */}
              {!isOverview && activeTab === "gantt" && (
                <ProjectGanttTab
                  key={selectedProject.id}
                  projectId={selectedProject.id}
                  tasks={selectedProject.tasks || []}
                  technicians={technicians}
                  onRefresh={() => loadData(selectedProject.id)}
                  showToast={showToast}
                  canAddTask={canTasks}
                  onOpenAddTask={() => handleOpenAddTask()}
                />
              )}

              {/* ============================================================= */}
              {/* TAB 5: PROGRESS BILLING & INVOICES                            */}
              {/* ============================================================= */}
              {!isOverview && activeTab === "billing" && (
                <div key={selectedProject.id} className="space-y-4 min-w-0 max-w-full">
                  {/* Legacy completion panel removed (audit C1): completion
                      runs through Completion & Audit only. */}
                  <ProjectBillingTab
                    key={selectedProject.id}
                    projectId={selectedProject.id}
                  projectNumber={selectedProject.projectNumber}
                  projectName={selectedProject.name}
                  contractValue={selectedProject.contractValue || selectedProject.totalBudget}
                  totalBudget={selectedProject.totalBudget}
                  invoicedAmount={selectedProject.invoicedAmount || 0}
                  retentionPercent={selectedProject.retentionPercent || 0}
                  retentionAmount={selectedProject.retentionAmount}
                    completionStatus={(selectedProject as any).completionStatus}
                    auditStatus={(selectedProject as any).auditStatus}
                    finalBillInvoiceId={(selectedProject as any).finalBillInvoiceId}
                    milestones={selectedProject.milestones || []}
                    invoices={selectedProject.invoices || []}
                    onRefresh={() => loadData(selectedProject.id)}
                    showToast={showToast}
                  />
                </div>
              )}

              {/* ============================================================= */}
              {/* TAB 6: BOQ REVISIONS & CHANGE ORDERS                          */}
              {/* ============================================================= */}
              {!isOverview && activeTab === "changeOrders" && (
                <ProjectChangeOrdersTab
                  key={selectedProject.id}
                  projectId={selectedProject.id}
                  projectNumber={selectedProject.projectNumber}
                  projectName={selectedProject.name}
                  currentRevision={selectedProject.revision || 1}
                  changeOrders={selectedProject.changeOrders || []}
                  boqItems={selectedProject.boqItems || []}
                  onRefresh={() => loadData(selectedProject.id)}
                  showToast={showToast}
                />
              )}

              {/* ============================================================= */}
              {/* TAB 7: TEAM & PROJECT MANAGER                                 */}
              {/* ============================================================= */}
              {!isOverview && activeTab === "team" && (
                <ProjectTeamTab
                  key={selectedProject.id}
                  projectId={selectedProject.id}
                  managerId={selectedProject.managerId}
                  supervisorId={selectedProject.supervisorId}
                  assistantManagerId={selectedProject.assistantManagerId}
                  teamMembers={selectedProject.teamMembers || []}
                  fallbackEmployees={technicians}
                  onRefresh={() => loadData(selectedProject.id)}
                  showToast={showToast}
                />
              )}

              {/* ============================================================= */}
              {/* TAB 8: DOCUMENTS & DELIVERY ORDERS                            */}
              {/* ============================================================= */}
              {!isOverview && activeTab === "documents" && (
                <ProjectDocumentsTab
                  key={selectedProject.id}
                  projectId={selectedProject.id}
                  documents={selectedProject.documents || []}
                  deliveryOrders={selectedProject.deliveryOrders || []}
                  onRefresh={() => loadData(selectedProject.id)}
                  showToast={showToast}
                />
              )}

              {/* ============================================================= */}
              {/* TAB 9: EXPENSES, PETTY CASH & HISAAB                          */}
              {/* ============================================================= */}
              {!isOverview && activeTab === "expenses" && (
                <ProjectExpensesTab
                  key={selectedProject.id}
                  projectId={selectedProject.id}
                  isProjectManager={isPmOfSelected}
                  expenses={selectedProject.expenses || []}
                  pettyBalance={selectedProject.pettyBalance}
                  expensesTotal={selectedProject.expensesTotal}
                  hisaabStatus={selectedProject.hisaabStatus}
                  onRefresh={() => loadData(selectedProject.id)}
                  showToast={showToast}
                />
              )}
              {!isOverview && activeTab === "dashboard" && (<div key={selectedProject.id} className="min-w-0 max-w-full"><ProjectDashboardTab key={selectedProject.id} projectId={selectedProject.id} project={selectedProject as any} /></div>)}
              {!isOverview && activeTab === "flow" && (<div key={selectedProject.id} className="min-w-0 max-w-full"><ProjectFlowTab key={selectedProject.id} projectId={selectedProject.id} project={selectedProject as any} fallbackEmployees={technicians as any} onRefresh={() => loadData(selectedProject.id)} showToast={showToast} /></div>)}
              {!isOverview && activeTab === "revisions" && (<div key={selectedProject.id} className="min-w-0 max-w-full"><ProjectBoqRevisionsTab key={selectedProject.id} projectId={selectedProject.id} project={selectedProject as any} boqItemCount={scheduledBoqItems.length} onRefresh={() => loadData(selectedProject.id)} showToast={showToast} /></div>)}
              {!isOverview && activeTab === "trackControl" && (<div key={selectedProject.id} className="min-w-0 max-w-full"><ProjectTrackControlTab key={selectedProject.id} projectId={selectedProject.id} project={selectedProject as any} onRefresh={() => loadData(selectedProject.id)} showToast={showToast} /></div>)}
              {!isOverview && activeTab === "pettyCash" && (<div key={selectedProject.id} className="min-w-0 max-w-full"><ProjectPettyCashTab key={selectedProject.id} projectId={selectedProject.id} boqItems={selectedProject.boqItems || []} isSupervisor={isSupervisorOfSelected} isProjectManager={isPmOfSelected} onRefresh={() => loadData(selectedProject.id)} showToast={showToast} /></div>)}
              {!isOverview && activeTab === "material" && (<div key={selectedProject.id} className="min-w-0 max-w-full"><ProjectMaterialTab key={selectedProject.id} projectId={selectedProject.id} boqItems={selectedProject.boqItems || []} isSupervisor={isSupervisorOfSelected} isProjectManager={isPmOfSelected} onRefresh={() => loadData(selectedProject.id)} showToast={showToast} /></div>)}
              {!isOverview && activeTab === "dailyProgress" && (<div key={selectedProject.id} className="min-w-0 max-w-full"><ProjectDailyProgressTab key={selectedProject.id} projectId={selectedProject.id} boqItems={selectedProject.boqItems || []} isSupervisor={isSupervisorOfSelected} isProjectManager={isPmOfSelected} onRefresh={() => loadData(selectedProject.id)} showToast={showToast} /></div>)}
              {!isOverview && activeTab === "completionAudit" && (<div key={selectedProject.id} className="min-w-0 max-w-full"><ProjectCompletionAuditTab key={selectedProject.id} projectId={selectedProject.id} defectPeriodEnd={selectedProject.defectPeriodEnd} retentionMilestoneStatus={selectedProject.milestones?.find((m) => m.title === "Retention release")?.status} documents={selectedProject.documents || []} projectStatus={selectedProject.status} stage={(selectedProject as any).stage} completionStatus={(selectedProject as any).completionStatus} auditStatus={(selectedProject as any).auditStatus} finalBillInvoiceId={(selectedProject as any).finalBillInvoiceId} contractValue={selectedProject.contractValue} invoicedAmount={selectedProject.invoicedAmount} paidAmount={selectedProject.paidAmount} advanceAmount={(selectedProject as any).advanceAmount} retentionPercent={selectedProject.retentionPercent} retentionAmount={(selectedProject as any).retentionAmount} isProjectManager={isPmOfSelected} onRefresh={() => loadData(selectedProject.id)} showToast={showToast} /></div>)}
            </>
          ) : loading ? (
            <div className="bg-white rounded-xl border border-[#E4E4E7] p-12 text-center text-xs text-[#71717A] shadow-xs" aria-busy="true">
              <RefreshCw className="w-6 h-6 animate-spin mx-auto text-[#0D7A5F] mb-3" />
              <h3 className="text-sm font-bold text-[#18181B]">Loading projects…</h3>
            </div>
          ) : (
            <div className="bg-white rounded-xl border border-[#E4E4E7] p-12 text-center text-xs text-[#71717A] shadow-xs">
              <FolderKanban className="w-10 h-10 text-[#A1A1AA] mx-auto mb-3 opacity-60" />
              <h3 className="text-sm font-bold text-[#18181B]">No Project Selected</h3>
              <p className="text-xs text-[#71717A] mt-1 max-w-sm mx-auto">
                {canManageProjects
                  ? "Select a commercial project above or from the Overview directory, or create a new project contract to begin."
                  : "Select a commercial project above or from the Overview directory. Creating a new project needs the projects.manage permission."}
              </p>
              {canManageProjects && (<button
                type="button"
                onClick={handleOpenCreateProject}
                className="mt-4 px-4 py-2 rounded-lg bg-[#0D7A5F] text-white text-xs font-bold hover:bg-[#0A624C] transition inline-flex items-center gap-1.5"
              >
                <Plus className="w-4 h-4" />
                Create New Project
              </button>)}
            </div>
          )}
        </div>
      </div>

      {/* =================================================================== */}
      {/* DRAWER: CREATE PROJECT                                              */}
      {/* =================================================================== */}
      <SideDrawer
        isOpen={showNewProjectModal}
        onClose={() => setShowNewProjectModal(false)}
        title={
          <div className="flex items-center gap-2">
            <FolderKanban className="w-4 h-4 text-[#0D7A5F]" />
            <span>{createMode === "inquiry" || inquiryOnlyUi ? "Log Project Inquiry" : "Create Commercial Project"}</span>
          </div>
        }
        subtitle={createMode === "inquiry" || inquiryOnlyUi ? "Stage 1 inquiry: client, site, scope, contact. A PRJ code is created; BOQ comes next." : "Initialize commercial contract scope, client details, and optional initial BOQ schedule"}
        width="max-w-2xl"
        footer={
          <div className="flex items-center justify-end gap-2.5 w-full">
            <button
              type="button"
              onClick={() => setShowNewProjectModal(false)}
              className="px-3.5 py-2 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded-lg hover:bg-[#F4F4F5] transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="create-project-form"
              disabled={submitting}
              className="px-5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              {createMode === "inquiry" || inquiryOnlyUi ? "Log Inquiry — creates PRJ code" : "Create Project"}
            </button>
          </div>
        }
      >
        <form id="create-project-form" onSubmit={handleCreateProjectSubmit} className="space-y-4">
          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Project Name / Contract Scope *
            </label>
            <input
              type="text"
              placeholder="e.g. Al-Barsha Commercial Complex HVAC Fitout"
              value={newProjectName}
              onChange={(e) => setNewProjectName(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              required
            />
          </div>

          {canManageProjects && canInquiry && (
            <div className="flex gap-2">
              {(["inquiry", "project"] as const).map((m) => (
                <button key={m} type="button" onClick={() => setCreateMode(m)}
                  className={createMode === m ? "px-3 py-1.5 rounded-lg bg-[#0D7A5F] text-white text-xs font-bold" : "px-3 py-1.5 rounded-lg border border-[#D4D4D8] text-xs font-semibold text-[#52525B]"}>
                  {m === "inquiry" ? "Log Inquiry (stage 1)" : "New Project (contract)"}
                </button>
              ))}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Client / Customer *
              </label>
              <SearchableSelect
                value={newProjectCustomerId}
                onChange={(val) => setNewProjectCustomerId(val)}
                placeholder="Select commercial customer..."
                searchPlaceholder="Search client by name/phone..."
                options={customerOptions}
              />
            </div>

            {!(createMode === "inquiry" || inquiryOnlyUi) && (
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Project Status
              </label>
              <select
                value={newProjectStatus}
                onChange={(e) => setNewProjectStatus(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
              >
                <option value="planning">Planning</option>
                <option value="active">Active Execution</option>
                <option value="on_hold">On Hold</option>
              </select>
            </div>
            )}
          </div>

          {(createMode === "inquiry" || inquiryOnlyUi) ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label className="text-xs font-semibold text-[#52525B] block mb-1">Site address *</label>
                <input type="text" value={newInquiry.siteAddress} onChange={(e) => setNewInquiry({ ...newInquiry, siteAddress: e.target.value })} placeholder="Site / building / area" className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" required />
              </div>
              <div className="sm:col-span-2">
                <label className="text-xs font-semibold text-[#52525B] block mb-1">Scope of work *</label>
                <textarea rows={2} value={newInquiry.scope} onChange={(e) => setNewInquiry({ ...newInquiry, scope: e.target.value })} placeholder="What the client asked for…" className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" required />
              </div>
              <div>
                <label className="text-xs font-semibold text-[#52525B] block mb-1">Contact person *</label>
                <input type="text" value={newInquiry.contactName} onChange={(e) => setNewInquiry({ ...newInquiry, contactName: e.target.value })} className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" required />
              </div>
              <div>
                <label className="text-xs font-semibold text-[#52525B] block mb-1">Contact phone *</label>
                <input type="text" value={newInquiry.contactPhone} onChange={(e) => setNewInquiry({ ...newInquiry, contactPhone: e.target.value })} placeholder="03xx-xxxxxxx" className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" required />
              </div>
              <div>
                <label className="text-xs font-semibold text-[#52525B] block mb-1">Survey date</label>
                <DateField value={newInquiry.surveyDate} onChange={(e) => setNewInquiry({ ...newInquiry, surveyDate: e.target.value })} className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" />
              </div>
              <div>
                <label className="text-xs font-semibold text-[#52525B] block mb-1">Survey notes</label>
                <input type="text" value={newInquiry.surveyNotes} onChange={(e) => setNewInquiry({ ...newInquiry, surveyNotes: e.target.value })} placeholder="Measurements, power, access…" className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" />
              </div>
            </div>
          ) : (
          <>
          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Contract Budget (PKR) *
            </label>
            <input
              type="number"
              step="any"
              min="0.01"
              placeholder="e.g. 150000"
              value={newProjectBudget}
              onChange={(e) => setNewProjectBudget(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold"
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Start Date
              </label>
              <DateField
                value={newProjectStartDate}
                onChange={(e) => setNewProjectStartDate(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Target Completion Date
              </label>
              <DateField
                value={newProjectEndDate}
                onChange={(e) => setNewProjectEndDate(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>
          </div>

          {/* Initial BOQ Schedule Rows Builder */}
          <div className="pt-3 border-t border-[#E4E4E7] space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-[#0D7A5F]" />
                Initial BOQ Items (Optional)
              </span>
              <button
                type="button"
                onClick={handleAddBoqRowInNewProject}
                className="text-[11px] font-semibold text-[#0D7A5F] hover:underline inline-flex items-center gap-1"
              >
                <Plus className="w-3 h-3" />
                Add Row
              </button>
            </div>

            <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
              {newProjectBoqRows.map((row, idx) => (
                <div
                  key={idx}
                  className="grid grid-cols-2 sm:grid-cols-12 gap-2 p-2 bg-[#FAFAFA] rounded-lg border border-[#E4E4E7] items-center text-xs"
                >
                  <div className="col-span-1 sm:col-span-2">
                    <input
                      type="text"
                      placeholder="Code"
                      value={row.itemCode}
                      onChange={(e) => {
                        const next = [...newProjectBoqRows];
                        next[idx].itemCode = e.target.value;
                        setNewProjectBoqRows(next);
                      }}
                      className="w-full bg-white p-1.5 rounded border border-[#D4D4D8] text-[11px] font-mono font-bold"
                    />
                  </div>
                  <div className="col-span-2 sm:col-span-4">
                    <input
                      type="text"
                      placeholder="Description / Scope"
                      value={row.description}
                      onChange={(e) => {
                        const next = [...newProjectBoqRows];
                        next[idx].description = e.target.value;
                        setNewProjectBoqRows(next);
                      }}
                      className="w-full bg-white p-1.5 rounded border border-[#D4D4D8] text-[11px]"
                    />
                  </div>
                  <div className="col-span-1 sm:col-span-2">
                    <select
                      value={row.unit}
                      onChange={(e) => {
                        const next = [...newProjectBoqRows];
                        next[idx].unit = e.target.value;
                        setNewProjectBoqRows(next);
                      }}
                      className="w-full bg-white p-1.5 rounded border border-[#D4D4D8] text-[11px]"
                    >
                      {COMMON_UNITS.map((u) => (
                        <option key={u} value={u}>
                          {u}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="col-span-1">
                    <input
                      type="number"
                      min="0.01"
                      step="any"
                      placeholder="Qty"
                      value={row.plannedQty}
                      onChange={(e) => {
                        const next = [...newProjectBoqRows];
                        next[idx].plannedQty = e.target.value as unknown as number;
                        setNewProjectBoqRows(next);
                      }}
                      className="w-full bg-white p-1.5 rounded border border-[#D4D4D8] text-[11px] font-mono text-center"
                    />
                  </div>
                  <div className="col-span-1 sm:col-span-2">
                    <input
                      type="number"
                      step="any"
                      min="0"
                      placeholder="Rate"
                      value={row.unitRate}
                      onChange={(e) => {
                        const next = [...newProjectBoqRows];
                        next[idx].unitRate = e.target.value as unknown as number;
                        setNewProjectBoqRows(next);
                      }}
                      className="w-full bg-white p-1.5 rounded border border-[#D4D4D8] text-[11px] font-mono text-right"
                    />
                  </div>
                  <div className="col-span-1 text-center">
                    <button
                      type="button"
                      aria-label="Remove BOQ row"
                      onClick={() => handleRemoveBoqRowInNewProject(idx)}
                      disabled={newProjectBoqRows.length <= 1}
                      className="text-zinc-400 hover:text-rose-600 disabled:opacity-20"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
          </>
          )}
        </form>
      </SideDrawer>

      {/* =================================================================== */}
      {/* DRAWER: EDIT PROJECT                                                */}
      {/* =================================================================== */}
      <SideDrawer
        isOpen={showEditProjectModal}
        onClose={() => setShowEditProjectModal(false)}
        title={
          <div className="flex items-center gap-2">
            <Edit3 className="w-4 h-4 text-[#0D7A5F]" />
            <span>Edit Project Details</span>
          </div>
        }
        subtitle="Update project scope, client allocation, status, and contract dates"
        width="max-w-lg"
        footer={
          <div className="flex items-center justify-end gap-2.5 w-full">
            <button
              type="button"
              onClick={() => setShowEditProjectModal(false)}
              className="px-3.5 py-2 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded-lg hover:bg-[#F4F4F5] transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="edit-project-form"
              disabled={submitting}
              className="px-5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              Save Changes
            </button>
          </div>
        }
      >
        <form id="edit-project-form" onSubmit={handleEditProjectSubmit} className="space-y-4">
          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Project Name *
            </label>
            <input
              type="text"
              value={editProjectName}
              onChange={(e) => setEditProjectName(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              required
            />
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Customer / Client *
            </label>
            <SearchableSelect
              value={editProjectCustomerId}
              onChange={(val) => setEditProjectCustomerId(val)}
              options={customerOptions}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Contract Budget (PKR)
              </label>
              <input
                type="number"
                step="any"
                min="0.01"
                required
                value={editProjectBudget}
                onChange={(e) => setEditProjectBudget(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold"
              />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Lifecycle Status
              </label>
              <select
                value={editProjectStatus}
                onChange={(e) => setEditProjectStatus(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
              >
                <option value="planning">Planning</option>
                <option value="active">Active Execution</option>
                <option value="completed">Completed</option>
                <option value="on_hold">On Hold</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Start Date
              </label>
              <DateField
                value={editProjectStartDate}
                onChange={(e) => setEditProjectStartDate(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Completion Date
              </label>
              <DateField
                value={editProjectEndDate}
                onChange={(e) => setEditProjectEndDate(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>
          </div>
        </form>
      </SideDrawer>

      {/* =================================================================== */}
      {/* DRAWER: ADD BOQ ITEM                                                */}
      {/* =================================================================== */}
      <SideDrawer
        isOpen={showNewBoqModal}
        onClose={() => setShowNewBoqModal(false)}
        title={
          <div className="flex items-center gap-2">
            <Plus className="w-4 h-4 text-[#0D7A5F]" />
            <span>Add Bill of Quantities (BOQ) Item</span>
          </div>
        }
        subtitle={selectedProject ? `Project: ${selectedProject.name}` : undefined}
        width="max-w-md"
        footer={
          <div className="flex items-center justify-end gap-2.5 w-full">
            <button
              type="button"
              onClick={() => setShowNewBoqModal(false)}
              className="px-3.5 py-2 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded-lg hover:bg-[#F4F4F5] transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="create-boq-form"
              disabled={submitting}
              className="px-5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              Add to Schedule
            </button>
          </div>
        }
      >
        <form id="create-boq-form" onSubmit={handleCreateBOQSubmit} className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                BOQ Item Code *
              </label>
              <input
                type="text"
                value={boqItemCode}
                onChange={(e) => setBoqItemCode(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold"
                required
              />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Unit of Measure *
              </label>
              <select
                value={boqUnit}
                onChange={(e) => setBoqUnit(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
              >
                {COMMON_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Description & Scope of Work *
            </label>
            <textarea
              rows={3}
              placeholder="e.g. Supply and install 24-gauge GI sheet rectangular ducting with 25mm fiberglass insulation"
              value={boqDescription}
              onChange={(e) => setBoqDescription(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              required
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Planned Quantity *
              </label>
              <input
                type="number"
                step="any"
                min="0.01"
                placeholder="1"
                value={boqPlannedQty}
                onChange={(e) => setBoqPlannedQty(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold"
                required
              />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Sale Rate (PKR) *
              </label>
              <input
                type="number"
                step="any"
                min="0"
                placeholder="0"
                value={boqUnitRate}
                onChange={(e) => setBoqUnitRate(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold"
                required
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-4">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Cost Rate (PKR)</label>
              <input type="number" step="any" min="0" placeholder="800" value={boqCostRate}
                onChange={(e) => { setBoqCostRate(e.target.value); setBoqMarginPercent(""); }}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold" />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Markup % on Cost</label>
              <input type="number" step="any" placeholder={Number(boqCostRate) > 0 && Number(boqUnitRate) > 0 ? (((Number(boqUnitRate) - Number(boqCostRate)) / Number(boqCostRate)) * 100).toFixed(1) : "25"}
                value={boqMarginPercent}
                onChange={(e) => { setBoqMarginPercent(e.target.value); setBoqCostRate(""); }}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold" />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Category</label>
              <select value={boqCategory} onChange={(e) => setBoqCategory(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium">
                {["material", "labour", "subcontract", "equipment", "transport", "petty_cash", "other"].map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
          </div>
          <p className="text-[11px] text-[#71717A]">Enter cost or markup % — the other is derived from the sale rate. Cost is required before a revision can be submitted.</p>

          {/* Live Calculated Amount */}
          <div className="p-3 bg-emerald-50 rounded-lg border border-emerald-200 flex items-center justify-between text-xs">
            <span className="font-semibold text-emerald-900">Total Scheduled Amount:</span>
            <span className="font-mono font-black text-sm text-[#0D7A5F]">
              {formatCurrency((Number(boqPlannedQty) || 0) * (Number(boqUnitRate) || 0))}
            </span>
          </div>
        </form>
      </SideDrawer>

      {/* =================================================================== */}
      {/* DRAWER: EDIT BOQ ITEM                                               */}
      {/* =================================================================== */}
      <SideDrawer
        isOpen={showEditBoqModal}
        onClose={() => setShowEditBoqModal(false)}
        title={
          <div className="flex items-center gap-2">
            <Edit3 className="w-4 h-4 text-[#0D7A5F]" />
            <span>Edit BOQ Schedule Item</span>
          </div>
        }
        subtitle={editingBoqItem ? `Item: ${editingBoqItem.itemCode}` : undefined}
        width="max-w-md"
        footer={
          <div className="flex items-center justify-end gap-2.5 w-full">
            <button
              type="button"
              onClick={() => setShowEditBoqModal(false)}
              className="px-3.5 py-2 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded-lg hover:bg-[#F4F4F5] transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="edit-boq-form"
              disabled={submitting}
              className="px-5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              Save Changes
            </button>
          </div>
        }
      >
        <form id="edit-boq-form" onSubmit={handleEditBOQSubmit} className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                BOQ Item Code *
              </label>
              <input
                type="text"
                value={editBoqItemCode}
                onChange={(e) => setEditBoqItemCode(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold"
                required
              />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Unit of Measure *
              </label>
              <select
                value={editBoqUnit}
                onChange={(e) => setEditBoqUnit(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
              >
                {!COMMON_UNITS.includes(editBoqUnit) && editBoqUnit && (
                  <option value={editBoqUnit}>{editBoqUnit} (current)</option>
                )}
                {COMMON_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Description & Scope *
            </label>
            <textarea
              rows={3}
              value={editBoqDescription}
              onChange={(e) => setEditBoqDescription(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              required
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Planned Quantity *
              </label>
              <input
                type="number"
                step="any"
                min="0.01"
                value={editBoqPlannedQty}
                onChange={(e) => setEditBoqPlannedQty(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold"
                required
              />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Sale Rate (PKR) *
              </label>
              <input
                type="number"
                step="any"
                min="0"
                value={editBoqUnitRate}
                onChange={(e) => setEditBoqUnitRate(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold"
                required
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-4">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Cost Rate (PKR)</label>
              <input type="number" step="any" min="0" placeholder="800" value={editBoqCostRate}
                onChange={(e) => { setEditBoqCostRate(e.target.value); setEditBoqMarginPercent(""); }}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold" />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Markup % on Cost</label>
              <input type="number" step="any" placeholder={Number(editBoqCostRate) > 0 && Number(editBoqUnitRate) > 0 ? (((Number(editBoqUnitRate) - Number(editBoqCostRate)) / Number(editBoqCostRate)) * 100).toFixed(1) : "25"}
                value={editBoqMarginPercent}
                onChange={(e) => { setEditBoqMarginPercent(e.target.value); setEditBoqCostRate(""); }}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-mono font-bold" />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Category</label>
              <select value={editBoqCategory} onChange={(e) => setEditBoqCategory(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium">
                {["material", "labour", "subcontract", "equipment", "transport", "petty_cash", "other"].map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
          </div>
          <p className="text-[11px] text-[#71717A]">Enter cost or markup % — the other is derived from the sale rate. Cost is required before a revision can be submitted.</p>

          <div className="p-3 bg-emerald-50 rounded-lg border border-emerald-200 flex items-center justify-between text-xs">
            <span className="font-semibold text-emerald-900">Total Scheduled Amount:</span>
            <span className="font-mono font-black text-sm text-[#0D7A5F]">
              {formatCurrency((Number(editBoqPlannedQty) || 0) * (Number(editBoqUnitRate) || 0))}
            </span>
          </div>
        </form>
      </SideDrawer>

      {/* =================================================================== */}
      {/* DRAWER: ADD MILESTONE TASK                                          */}
      {/* =================================================================== */}
      <SideDrawer
        isOpen={showNewTaskModal}
        onClose={() => setShowNewTaskModal(false)}
        title={
          <div className="flex items-center gap-2">
            <ListTodo className="w-4 h-4 text-[#0D7A5F]" />
            <span>Add Milestone Task</span>
          </div>
        }
        subtitle={selectedProject ? `Project: ${selectedProject.name}` : undefined}
        width="max-w-md"
        footer={
          <div className="flex items-center justify-end gap-2.5 w-full">
            <button
              type="button"
              onClick={() => setShowNewTaskModal(false)}
              className="px-3.5 py-2 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded-lg hover:bg-[#F4F4F5] transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="create-task-form"
              disabled={submitting}
              className="px-5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              Create Milestone
            </button>
          </div>
        }
      >
        <form id="create-task-form" onSubmit={handleCreateTaskSubmit} className="space-y-4">
          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Task Title / Milestone *
            </label>
            <input
              type="text"
              placeholder="e.g. Rough-in duct pressure test and seal joints"
              value={taskTitle}
              onChange={(e) => setTaskTitle(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              required
            />
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Link to BOQ Item (Optional)
            </label>
            <SearchableSelect
              value={taskBoqItemId}
              onChange={(val) => setTaskBoqItemId(val)}
              placeholder="None (Independent Task)"
              searchPlaceholder="Search BOQ item..."
              clearable
              options={boqItemOptions}
            />
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Assign Field Technician
            </label>
            <SearchableSelect
              value={taskTechnicianId}
              onChange={(val) => setTaskTechnicianId(val)}
              placeholder="Select technician to assign..."
              searchPlaceholder="Search technicians by name/status..."
              clearable
              options={technicianOptions}
            />
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Initial Workflow State
            </label>
            <select
              value={taskStatus}
              onChange={(e) => setTaskStatus(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
            >
              <option value="Created">Created</option>
              <option value="Assigned">Assigned (needs technician)</option>
              <option value="InProgress">InProgress</option>
            </select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Start Date</label>
              <DateField value={taskStartDate} onChange={(e) => setTaskStartDate(e.target.value)} className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Due Date</label>
              <DateField value={taskDueDate} onChange={(e) => setTaskDueDate(e.target.value)} className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Estimated Hours</label>
              <input type="number" min="0" step="any" value={taskHours} onChange={(e) => setTaskHours(e.target.value)} placeholder="e.g. 16" className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Priority</label>
              <select value={taskPriority} onChange={(e) => setTaskPriority(e.target.value)} className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium">
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
                <option value="critical">Critical</option>
              </select>
            </div>
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Task Notes / Instructions
            </label>
            <textarea
              rows={3}
              placeholder="Enter technical instructions, specs, or acceptance criteria..."
              value={taskDescription}
              onChange={(e) => setTaskDescription(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
            />
          </div>
        </form>
      </SideDrawer>

      {/* =================================================================== */}
      {/* DRAWER: EDIT MILESTONE TASK                                         */}
      {/* =================================================================== */}
      <SideDrawer
        isOpen={showEditTaskModal}
        onClose={() => setShowEditTaskModal(false)}
        title={
          <div className="flex items-center gap-2">
            <Edit3 className="w-4 h-4 text-[#0D7A5F]" />
            <span>Edit Milestone Task</span>
          </div>
        }
        subtitle={editingTask ? `Task: ${editingTask.title}` : undefined}
        width="max-w-md"
        footer={
          <div className="flex items-center justify-end gap-2.5 w-full">
            <button
              type="button"
              onClick={() => setShowEditTaskModal(false)}
              className="px-3.5 py-2 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded-lg hover:bg-[#F4F4F5] transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="edit-task-form"
              disabled={submitting}
              className="px-5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              Save Changes
            </button>
          </div>
        }
      >
        <form id="edit-task-form" onSubmit={handleEditTaskSubmit} className="space-y-4">
          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Task Title *
            </label>
            <input
              type="text"
              value={editTaskTitle}
              onChange={(e) => setEditTaskTitle(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              required
            />
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Linked BOQ Item
            </label>
            <SearchableSelect
              value={editTaskBoqItemId}
              onChange={(val) => setEditTaskBoqItemId(val)}
              clearable
              options={boqItemOptions}
            />
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Assigned Field Technician
            </label>
            <SearchableSelect
              value={editTaskTechnicianId}
              onChange={(val) => setEditTaskTechnicianId(val)}
              clearable
              options={technicianOptions}
            />
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Workflow Status
            </label>
            <select
              value={editTaskStatus}
              onChange={(e) => setEditTaskStatus(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
            >
              {(TASK_TRANSITIONS[editingTask?.status || editTaskStatus] || [editTaskStatus]).map((st) => (
                <option key={st} value={st}>{st}</option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Start Date</label>
              <DateField value={editTaskStartDate} onChange={(e) => setEditTaskStartDate(e.target.value)} className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Due Date</label>
              <DateField value={editTaskDueDate} onChange={(e) => setEditTaskDueDate(e.target.value)} className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Estimated Hours</label>
              <input type="number" min="0" step="any" value={editTaskHours} onChange={(e) => setEditTaskHours(e.target.value)} placeholder="e.g. 16" className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]" />
            </div>
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">Priority</label>
              <select value={editTaskPriority} onChange={(e) => setEditTaskPriority(e.target.value)} className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium">
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
                <option value="critical">Critical</option>
              </select>
            </div>
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Task Notes / Instructions
            </label>
            <textarea
              rows={3}
              value={editTaskDescription}
              onChange={(e) => setEditTaskDescription(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
            />
          </div>
        </form>
      </SideDrawer>

      {/* =================================================================== */}
      {/* CONFIRMATION MODAL: DELETE PROJECT                                  */}
      {/* =================================================================== */}
      {showDeleteProjectModal && projectToDelete && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl max-w-md w-full p-6 shadow-xl border border-[#E4E4E7] space-y-4 animate-in fade-in zoom-in-95">
            <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-base font-bold text-[#18181B]">Delete Commercial Project?</h3>
              <p className="text-xs text-[#52525B] mt-1.5 leading-relaxed">
                Are you sure you want to delete{" "}
                <strong className="text-[#18181B]">{projectToDelete.projectNumber} — {projectToDelete.name}</strong>?
                This will permanently delete all associated BOQ items, planned rates, and milestone task progress.
              </p>
            </div>
            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[#E4E4E7]">
              <button
                type="button"
                onClick={() => {
                  setShowDeleteProjectModal(false);
                  setProjectToDelete(null);
                }}
                className="px-4 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] rounded-lg hover:bg-[#F4F4F5] transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteProject}
                disabled={submitting}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold transition shadow-xs"
              >
                Yes, Delete Project
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* CONFIRMATION MODAL: DELETE BOQ ITEM                                 */}
      {/* =================================================================== */}
      {showDeleteBoqModal && boqToDelete && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl max-w-md w-full p-6 shadow-xl border border-[#E4E4E7] space-y-4 animate-in fade-in zoom-in-95">
            <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-base font-bold text-[#18181B]">Delete BOQ Schedule Item?</h3>
              <p className="text-xs text-[#52525B] mt-1.5 leading-relaxed">
                Remove item <strong className="text-[#18181B]">{boqToDelete.itemCode}</strong> (
                {boqToDelete.description})? Any linked tasks will be decoupled from this schedule item.
              </p>
            </div>
            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[#E4E4E7]">
              <button
                type="button"
                onClick={() => {
                  setShowDeleteBoqModal(false);
                  setBoqToDelete(null);
                }}
                className="px-4 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] rounded-lg hover:bg-[#F4F4F5] transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteBOQ}
                disabled={submitting}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold transition shadow-xs"
              >
                Delete BOQ Item
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* CONFIRMATION MODAL: DELETE TASK                                     */}
      {/* =================================================================== */}
      {showDeleteTaskModal && taskToDelete && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl max-w-md w-full p-6 shadow-xl border border-[#E4E4E7] space-y-4 animate-in fade-in zoom-in-95">
            <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-base font-bold text-[#18181B]">Delete Milestone Task?</h3>
              <p className="text-xs text-[#52525B] mt-1.5 leading-relaxed">
                Are you sure you want to remove task: <strong className="text-[#18181B]">{taskToDelete.title}</strong>?
              </p>
            </div>
            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[#E4E4E7]">
              <button
                type="button"
                onClick={() => {
                  setShowDeleteTaskModal(false);
                  setTaskToDelete(null);
                }}
                className="px-4 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] rounded-lg hover:bg-[#F4F4F5] transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteTask}
                disabled={submitting}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold transition shadow-xs"
              >
                Delete Task
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* DRAWER: DIRECT PROCUREMENT FROM BOQ                                 */}
      {/* =================================================================== */}
      {selectedProject && (
        <ProjectProcurementDrawer
          key={selectedProject.id}
          isOpen={showProcurementDrawer}
          onClose={() => setShowProcurementDrawer(false)}
          projectId={selectedProject.id}
          projectNumber={selectedProject.projectNumber}
          projectName={selectedProject.name}
          selectedItems={(selectedProject.boqItems || []).filter((i) => selectedBoqIds.includes(i.id))}
          onSuccess={() => {
            setSelectedBoqIds([]);
            loadData(selectedProject.id);
          }}
          showToast={showToast}
        />
      )}

      {/* =================================================================== */}
      {/* MODAL: BOQ PROGRESS & ACTUAL COST VARIANCE                          */}
      {/* =================================================================== */}
      <BoqProgressModal
        key={selectedBoqForProgress?.id || "none"}
        isOpen={showBoqProgressModal}
        onClose={() => {
          setShowBoqProgressModal(false);
          setSelectedBoqForProgress(null);
        }}
        boqItem={selectedBoqForProgress}
        onSuccess={() => {
          if (selectedProject) loadData(selectedProject.id);
        }}
        showToast={showToast}
      />
      </>
      )}
    </div>
  );
}
