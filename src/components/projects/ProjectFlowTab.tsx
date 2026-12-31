"use client";

/**
 * ProjectFlowTab — the 14-step Projects handling flow for one project.
 *
 * Consumes GET/POST /api/projects/flow (see projects-module CONTRACT.md).
 * Fetches its own flow data by projectId (the page detail payload does not
 * carry the new flow fields); every write goes through the flow action
 * dispatch and stage gates are enforced server-side — the UI only mirrors
 * them as hints/disabled states. All reads are defensive (optional
 * chaining) so a partial/legacy payload renders instead of crashing.
 */
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import WaitingForYou from "@/components/projects/WaitingForYou";
import SearchPick from "@/components/ui/SearchPick";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BadgeCheck,
  CalendarClock,
  Check,
  FileSignature,
  HandCoins,
  Lock,
  RefreshCw,
  Star,
  Wrench,
} from "lucide-react";
import { cn, formatCurrency, formatDate, formatDateTime } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import DateField from "@/components/ui/DateField";
import toastNotify from "@/lib/toast";
import { pktIsoDay, readUploadAsDataUrl, UPLOAD_ACCEPT } from "@/components/projects/projectUiUtils";
import { askConfirm, askText } from "@/lib/dialog";

/* ------------------------------------------------------------------ types */

export interface ProjectFlowSummary {
  id: string;
  projectNumber?: string;
  name?: string;
  stage?: string | null;
  contractValue?: number | null;
  totalBudget?: number | null;
  managerId?: string | null;
  [key: string]: unknown;
}

export interface ProjectFlowTabProps {
  projectId: string;
  /** Summary already loaded by the page (name/contract fallback only). */
  project?: ProjectFlowSummary | null;
  /** Staff fallback (page technicians) if /api/hrm/employees is unavailable. */
  fallbackEmployees?: Array<{ id: string; name: string; designation?: string }>;
  /** Optional permission override; defaults to useRole().hasPermission. */
  can?: (permissionKey: string) => boolean;
  onRefresh?: () => void;
  showToast?: (msg: string, type: "success" | "error" | "info") => void;
}

type AnyRecord = Record<string, any>;

/* --------------------------------------------------------------- constants */

interface FlowStep {
  n: number;
  label: string;
  /** What has to be done, in one sentence. */
  hint: string;
  who: string;
  optional?: boolean;
  /** Pages where the work of this step is done. */
  go?: Array<{ slug: string; label: string }>;
}

const STEPS: FlowStep[] = [
  { n: 1, label: "Inquiry", hint: "Write down the client, site, scope and contact. Book a survey if one is needed.", who: "Sales or manager" },
  { n: 2, label: "BOQ", hint: "List the items with quantity, cost and sale rate.", who: "Estimator", go: [{ slug: "boq", label: "Open BOQ" }] },
  { n: 3, label: "BOQ approval", hint: "The manager approves first, then the client. The approved revision becomes the contract.", who: "Manager, then client", go: [{ slug: "boq-revisions", label: "Open revisions" }] },
  { n: 4, label: "Drawings", hint: "Only if this job needs shop drawings.", who: "Draughtsman, PM approves", optional: true, go: [{ slug: "documents", label: "Upload drawings" }] },
  { n: 5, label: "Award", hint: "Record the client's PO or work order, the advance, and the project manager.", who: "Accounts or manager", go: [{ slug: "documents", label: "Upload client PO" }] },
  { n: 6, label: "Budget & team", hint: "Pick the people and split the budget. The project manager approves both.", who: "Assistant manager, PM approves", go: [{ slug: "team", label: "Open team" }] },
  { n: 7, label: "Assets & attendance", hint: "Hand tools to the supervisor and check who is on site.", who: "Store and supervisor", go: [{ slug: "tools", label: "Tools" }] },
  { n: 8, label: "Petty cash", hint: "The supervisor asks on the app, the assistant manager approves, accounts pays and clears.", who: "Supervisor", go: [{ slug: "petty-cash", label: "Open petty cash" }] },
  { n: 9, label: "Material", hint: "The supervisor asks for material. Store issues it, or purchase orders it.", who: "Supervisor and store", go: [{ slug: "material-requests", label: "Open material" }] },
  { n: 10, label: "Daily progress", hint: "Work done each day, with photos and problems.", who: "Supervisor", go: [{ slug: "daily-progress", label: "Open daily progress" }, { slug: "tasks", label: "Open tasks" }] },
  { n: 11, label: "Work completed", hint: "WCC, MIR and delivery challan signed. Tools returned and petty cash closed.", who: "Supervisor and PM", go: [{ slug: "completion-audit", label: "Open close-out" }] },
  { n: 12, label: "Audit", hint: "The auditor clears the project or sends it back with points.", who: "Auditor", go: [{ slug: "completion-audit", label: "Open close-out" }] },
  { n: 13, label: "Final bill", hint: "Accounts makes the final bill and collects the payment.", who: "Accounts", go: [{ slug: "completion-audit", label: "Final bill" }, { slug: "billing", label: "All bills" }] },
  { n: 14, label: "Warranty & retention", hint: "Client feedback, warranty visits, and releasing the retention.", who: "Manager and accounts" },
];

/** The 14 steps in four parts, so the page shows a few at a time. */
const PHASES = [
  { label: "Quote", from: 1, to: 5 },
  { label: "Set up", from: 6, to: 7 },
  { label: "Site work", from: 8, to: 10 },
  { label: "Close", from: 11, to: 14 },
];

const BUDGET_HEADS = [
  { head: "material", label: "Material" },
  { head: "labour", label: "Labour" },
  { head: "petty_cash", label: "Petty Cash" },
  { head: "transport", label: "Transport" },
  { head: "other", label: "Other" },
] as const;

const inputCls =
  "h-10 px-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full disabled:bg-[#F4F4F5] disabled:text-[#A1A1AA]";
const labelCls = "text-xs font-medium text-[#52525B] block mb-1.5";
const btnPrimary =
  "h-10 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50 disabled:cursor-not-allowed";
const btnGhost =
  "h-10 px-3.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-sm font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50 disabled:cursor-not-allowed";
const cardCls = "bg-white rounded-xl border border-[#E4E4E7] p-5 space-y-4 min-w-0 max-w-full";

/* ---------------------------------------------------------------- helpers */

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
// Pakistan-time calendar day (UTC slicing shifted PKT-midnight dates back a day).
const isoDay = (v: unknown): string => pktIsoDay(v);
const titleCase = (v: unknown): string =>
  str(v).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) || "—";

function statusChip(status: string): string {
  switch (status) {
    case "approved":
    case "cleared":
    case "contract":
    case "closed":
      return "bg-emerald-50 text-emerald-700 border-emerald-200";
    case "waiting_approval":
    case "in_progress":
    case "draft":
      return "bg-amber-50 text-amber-700 border-amber-200";
    case "returned":
    case "rejected":
      return "bg-red-50 text-red-700 border-red-200";
    default:
      return "bg-[#F4F4F5] text-[#52525B] border-[#E4E4E7]";
  }
}

/** Map the stored stage (+ sub-statuses) onto the 14 spec steps. */
function currentStep(flowProject: AnyRecord, revisions: AnyRecord[], missing: string[]): number {
  const stage = str(flowProject?.stage || "inquiry").toLowerCase();
  const hasContract = revisions.some((r) =>
    ["contract", "client_approved"].includes(str(r?.status).toLowerCase())
  );
  const awarded = Boolean(flowProject?.clientPoNumber || flowProject?.workOrderRef);
  const budgetApproved = str(flowProject?.budgetStatus).toLowerCase() === "approved";
  const teamSet = Boolean(flowProject?.managerId && flowProject?.supervisorId);
  switch (stage) {
    case "inquiry":
      return 1;
    case "boq":
      // Step 3 only once a revision is actually in the approval chain.
      return revisions.some((r) =>
        ["waiting_approval", "manager_approved", "client_approved", "contract"].includes(
          str(r?.status).toLowerCase()
        )
      )
        ? 3
        : 2;
    case "drawings":
      return 4;
    case "assigned":
      if (!hasContract || !awarded) return 5;
      // The server starts execution once nothing is missing (team members too).
      return budgetApproved && teamSet && missing.length === 0 ? 7 : 6;
    case "in_execution":
      // Execution spans steps 7-10; do not tick 7-9 done without records.
      // 7 is current until budget+team are in place, then daily work (10)
      // is the live step while petty/material run alongside.
      return budgetApproved && teamSet ? 10 : 7;
    case "work_completed":
      return 11;
    case "audit":
      return 12;
    case "billed":
      return 13;
    case "closed":
    case "warranty":
      return 14;
    default:
      return 1;
  }
}

/* -------------------------------------------------------------- component */

export default function ProjectFlowTab({
  projectId,
  project,
  fallbackEmployees = [],
  can,
  onRefresh,
  showToast,
}: ProjectFlowTabProps) {
  const { hasPermission, activeUser } = useRole();
  const canDo = can ?? hasPermission;
  const canManage = canDo("projects.manage");
  const canAssign = canDo("projects.assign_team") || canManage;
  const canApproveBudget = canDo("projects.boq_approve");
  const canCreateBill = canManage || canDo("projects.create_bill");
  const canInquiry = canManage || canDo("projects.inquiry");
  const canAward = canManage || canDo("projects.hisaab"); // accounts record advance
  const canDrawings = canManage || canDo("projects.drawings");
  const empId = activeUser?.linkedEmployee?.id;
  const canManagePmAm = canManage || (!!empId && (empId === (project as any)?.managerId || empId === (project as any)?.assistantManagerId));
  const canFeedback = canManagePmAm || canDo("projects.feedback_record");

  const toast = useCallback(
    (msg: string, type: "success" | "error" | "info" = "success") => {
      if (showToast) showToast(msg, type);
      else if (type === "error") toastNotify.error(msg);
      else if (type === "info") toastNotify.info(msg);
      else toastNotify.success(msg);
    },
    [showToast]
  );

  const [flow, setFlow] = useState<AnyRecord | null>(null);
  // Step the user clicked; null follows the project's current step.
  const wanted = Number(useSearchParams().get("step"));
  const [picked, setPicked] = useState<number | null>(wanted >= 1 && wanted <= 14 ? wanted : null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [employees, setEmployees] = useState<Array<{ id: string; name: string; designation?: string }>>([]);

  // Form state (seeded from the flow payload on every load)
  const [inquiry, setInquiry] = useState({ siteAddress: "", scope: "", contactName: "", contactPhone: "", surveyDate: "", surveyNotes: "" });
  const [award, setAward] = useState({ clientPoNumber: "", workOrderRef: "", advanceAmount: "", advanceReceivedAt: "", advanceMethod: "cash" });
  const [roles, setRoles] = useState({ pmId: "", assistantManagerId: "", supervisorId: "", engineerId: "" });
  const [requiredTypes, setRequiredTypes] = useState<string[]>([]);
  const [budget, setBudget] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState({ rating: 0, notes: "", clientRep: "", formUrl: "" });
  const [zones, setZones] = useState<Array<{ id: string; name: string }>>([]);
  const [allStuck, setAllStuck] = useState(false);
  const [zoneId, setZoneId] = useState("");
  const [warranty, setWarranty] = useState({ title: "", description: "" });
  const [retention, setRetention] = useState({ retentionAmount: "", defectPeriodEnd: "", warrantyUntil: "" });

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/projects/flow?projectId=${encodeURIComponent(projectId)}`);
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error || raw?.message || "Failed to load project flow.");
      if (seq !== loadSeq.current) return; // stale response for another project
      const data: AnyRecord = raw?.flow ?? raw?.data ?? raw ?? {};
      setFlow(data);
      const p: AnyRecord = data?.project ?? {};
      setInquiry({
        siteAddress: str(p.siteAddress),
        scope: str(p.scope),
        contactName: str(p.contactName),
        contactPhone: str(p.contactPhone),
        surveyDate: isoDay(p.surveyDate),
        surveyNotes: str(p.surveyNotes),
      });
      setAward((prev) => ({
        clientPoNumber: str(p.clientPoNumber),
        workOrderRef: str(p.workOrderRef),
        advanceAmount: p.advanceAmount ? String(p.advanceAmount) : "",
        advanceReceivedAt: isoDay(p.advanceReceivedAt),
        advanceMethod: prev.advanceMethod || "cash",
      }));
      setRoles({
        pmId: str(p.managerId ?? p.pmId),
        assistantManagerId: str(p.assistantManagerId),
        supervisorId: str(p.supervisorId),
        engineerId: str(p.engineerId),
      });
      try { setRequiredTypes(JSON.parse(str(p.requiredDrawingTypes || "[]"))); } catch { setRequiredTypes([]); }
      const heads: AnyRecord[] = Array.isArray(data?.budgetHeads) ? data.budgetHeads : [];
      const next: Record<string, string> = {};
      BUDGET_HEADS.forEach(({ head }) => {
        const row = heads.find((h) => str(h?.head) === head);
        next[head] = row && num(row.amount) ? String(row.amount) : "";
      });
      setBudget(next);
      setFeedback((prev) => ({ ...prev, rating: num(p.feedbackRating), notes: str(p.feedbackNotes) }));
      setZoneId(str(p.geofenceZoneId));
      setRetention({
        retentionAmount: p.retentionAmount ? String(p.retentionAmount) : "",
        defectPeriodEnd: isoDay(p.defectPeriodEnd),
        warrantyUntil: isoDay(p.warrantyUntil),
      });
    } catch (e: any) {
      if (seq !== loadSeq.current) return;
      setError(e?.message || "Failed to load project flow.");
      setFlow(null); // never render a previous project's forms on error
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load]);

  // Staff list for role selects (same source as ProjectTeamTab).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!hasPermission("hrm.view_employees")) {
        if (!cancelled) setEmployees(fallbackEmployees);
        return;
      }
      try {
        const res = await fetch("/api/hrm/employees");
        if (!res.ok) throw new Error("unavailable");
        const data = await res.json();
        const list = Array.isArray(data) ? data : data?.employees;
        if (!Array.isArray(list) || list.length === 0) throw new Error("empty");
        if (!cancelled) {
          setEmployees(
            list
              .filter((e: any) => e && e.id && e.active !== false && !["inactive", "left", "terminated"].includes(str(e.status).toLowerCase()))
              .map((e: any) => ({ id: e.id, name: e.name || "Unnamed", designation: e.designation || e.role || undefined }))
          );
        }
      } catch {
        if (!cancelled) setEmployees(fallbackEmployees);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    fetch("/api/geofence-zones")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const list = Array.isArray(d) ? d : d?.zones || d?.data || [];
        setZones(list.filter((z: any) => z && z.id && z.isActive !== false).map((z: any) => ({ id: z.id, name: z.name })));
      })
      .catch(() => setZones([]));
  }, []);

  const post = useCallback(
    async (action: string, payload: AnyRecord, successMsg: string) => {
      if (busy) return null;
      try {
        setBusy(action);
        const res = await fetch("/api/projects/flow", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, projectId, ...payload }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || data?.message || `Action failed (${action}).`);
        toast(data?.message || successMsg, "success");
        await load();
        onRefresh?.();
        return data;
      } catch (e: any) {
        toast(e?.message || "Action failed.", "error");
        return null;
      } finally {
        setBusy(null);
      }
    },
    [projectId, load, onRefresh, toast, busy]
  );

  const flowProject: AnyRecord = flow?.project ?? {};
  const revisions: AnyRecord[] = Array.isArray(flow?.revisions) ? flow.revisions : [];
  const stageEvents: AnyRecord[] = Array.isArray(flow?.stageEvents) ? flow.stageEvents : [];
  const missingExecution: string[] = Array.isArray(flow?.missingForExecution) ? flow.missingForExecution : [];
  const step = currentStep(flowProject, revisions, missingExecution);
  const stage = str(flowProject.stage || project?.stage || "inquiry").toLowerCase();
  const budgetStatus = str(flowProject.budgetStatus || "none").toLowerCase();
  const drawingsRequired = Boolean(flowProject.drawingsRequired);
  const contractRevision = revisions.find((r) => str(r?.status).toLowerCase() === "contract");
  const hasContract = Boolean(contractRevision) ||
    revisions.some((r) => str(r?.status).toLowerCase() === "client_approved");
  const contractValue = num(flowProject.contractValue ?? project?.contractValue ?? contractRevision?.totalSale);
  const budgetTotal = BUDGET_HEADS.reduce((sum, { head }) => sum + num(budget[head]), 0);
  const budgetOverContract = contractValue > 0 && budgetTotal > contractValue;
  const savedHeads: AnyRecord[] = Array.isArray(flow?.budgetHeads) ? flow.budgetHeads : [];
  const budgetDirty = BUDGET_HEADS.some(({ head }) => {
    const row = savedHeads.find((h) => str(h?.head) === head);
    return num(budget[head]) !== num(row?.amount);
  });
  const isPmIdentity = !!empId && empId === flowProject.managerId;
  const isAmIdentity = !!empId && empId === flowProject.assistantManagerId;
  const canBudget = canManage || isPmIdentity || isAmIdentity;
  const canAssignRoles = canAssign || isPmIdentity || isAmIdentity;
  const latestDrawings: AnyRecord[] = Array.isArray(flow?.latestDrawings) ? flow.latestDrawings : [];
  const pendingDrawings: AnyRecord[] = Array.isArray(flow?.pendingDrawingRevisions) ? flow.pendingDrawingRevisions : [];
  const quotedByHead: Record<string, number> = Object.fromEntries(
    (Array.isArray(flow?.trackControl?.perHead) ? flow.trackControl.perHead : []).map((h: AnyRecord) => [str(h.head), num(h.quoted)])
  );
  const stageRank = ["inquiry", "boq", "drawings", "assigned", "in_execution", "work_completed", "audit", "billed", "closed", "warranty"].indexOf(stage);
  const awardedStage = stageRank >= 3;
  const executionStage = stageRank >= 4;
  const completionStage = stageRank >= 5 || ["submitted", "auditor_approved", "billed"].includes(str(flowProject.completionStatus).toLowerCase());
  const billRetentionNow = async (force: boolean, reason: string) => {
    const prepared = await post("retention_bill", {
      force: force || undefined,
      notes: force ? `Early retention: ${reason}` : undefined,
    }, "Retention prepared.");
    const milestoneId = prepared?.milestone?.id;
    if (!milestoneId) return;
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "generate_progress_invoice", projectId, milestoneId,
          force: force || undefined,
          forceReason: force ? `Early retention: ${reason}` : undefined,
          notes: "Retention release",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || data?.message || "Retention invoicing failed");
      toast("Retention billed and posted to the party ledger.", "success");
      await load();
      onRefresh?.();
    } catch (e: any) {
      toast(`Retention milestone prepared, but invoicing failed: ${e?.message || e} — bill it from the Billing tab.`, "error");
    }
  };
  const poDocumentUploaded = (Array.isArray(flow?.documents) ? flow.documents : []).some(
    (d: AnyRecord) => str(d?.kind).toLowerCase() === "po" && str(d?.url).trim()
  );
  const savedRetention = num(flowProject.retentionAmount) > 0
    ? num(flowProject.retentionAmount)
    : contractValue > 0 && num(flowProject.retentionPercent) > 0
      ? (contractValue * num(flowProject.retentionPercent)) / 100
      : 0;
  const retentionBilledStage = Boolean(flowProject.finalBillInvoiceId) || str(flowProject.completionStatus).toLowerCase() === "billed";
  const retentionAlreadyBilled = num(flow?.partyLedger?.retentionBilled) > 0;
  const defectEnd = isoDay(flowProject.defectPeriodEnd);
  const todayPkt = pktIsoDay(new Date().toISOString());

  const staffOptions = useMemo(() => {
    const map = new Map<string, { id: string; name: string; designation?: string }>();
    employees.forEach((e) => map.set(e.id, e));
    fallbackEmployees.forEach((e) => {
      if (!map.has(e.id)) map.set(e.id, e);
    });
    [roles.pmId, roles.assistantManagerId, roles.supervisorId, roles.engineerId].forEach((id) => {
      if (id && !map.has(id)) map.set(id, { id, name: id });
    });
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [employees, fallbackEmployees, roles]);

  if (loading && !flow) {
    return (
      <div className="space-y-4" aria-busy="true">
        <div className="h-28 rounded-xl bg-[#F4F4F5] animate-pulse" />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="h-56 rounded-xl bg-[#F4F4F5] animate-pulse" />
          <div className="h-56 rounded-xl bg-[#F4F4F5] animate-pulse" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="bg-white rounded-xl border border-red-200 shadow-xs p-8 text-center space-y-3">
        <AlertTriangle className="w-8 h-8 text-red-500 mx-auto" />
        <div className="text-sm font-bold text-[#18181B]">Could not load the project flow</div>
        <p className="text-xs text-[#71717A] max-w-md mx-auto">{error}</p>
        <button type="button" onClick={load} className={btnPrimary}>
          <RefreshCw className="w-3.5 h-3.5" /> Retry
        </button>
      </div>
    );
  }

  const view = picked ?? step;
  const stepState = (n: number): "done" | "now" | "skipped" | "later" => {
    const s = STEPS[n - 1];
    if (s.optional && !drawingsRequired && step !== n) return "skipped";
    return n < step ? "done" : n === step ? "now" : "later";
  };
  const viewState = stepState(view);
  const href = (slug: string) => `/projects/${slug}?project=${encodeURIComponent(projectId)}`;
  const latestRevision = [...revisions].sort((a, b) => num(b.revisionNo) - num(a.revisionNo))[0];
  const boqRejected = str(latestRevision?.status).toLowerCase() === "rejected";
  const viewStep = view === 2 && boqRejected
    ? { ...STEPS[1], go: [{ slug: "boq-revisions", label: "Make a new revision" }, { slug: "boq", label: "Open BOQ" }] }
    : STEPS[view - 1];
  const phase = PHASES.find((p) => view >= p.from && view <= p.to) || PHASES[0];

  const listOf = (key: string): AnyRecord[] => (Array.isArray(flow?.[key]) ? flow[key] : []);
  const supervisorName =
    str(listOf("siteAttendance").length ? "" : (flow?.siteAttendance?.members || []).find((m: AnyRecord) => m.employeeId === flowProject.supervisorId)?.name) ||
    staffOptions.find((e) => e.id === flowProject.supervisorId)?.name || "The supervisor";
  const reportMissing = view === 10 && step === 10 && !listOf("dailyProgress").some((r) => isoDay(r.date || r.createdAt) === todayPkt);
  const canRemind = canManagePmAm && Boolean(flowProject.supervisorId);

  /** Open problems on this project: what it is, and who has it now. */
  const stuck: Array<{ key: string; title: string; text: string; slug: string }> = [];
  const rev = [...revisions].sort((a, b) => num(b.revisionNo) - num(a.revisionNo))[0];
  const revStatus = str(rev?.status).toLowerCase();
  if (revStatus === "waiting_approval") stuck.push({ key: "boq", title: `BOQ revision R${num(rev.revisionNo)}`, text: "With the manager for approval", slug: "boq-revisions" });
  if (revStatus === "manager_approved") stuck.push({ key: "boq", title: `BOQ revision R${num(rev.revisionNo)}`, text: "With the client for approval", slug: "boq-revisions" });
  if (budgetStatus === "waiting_approval") stuck.push({ key: "budget", title: "Budget", text: "With the Project Manager for approval", slug: "flow" });
  if (flow?.teamAllocation?.status === "pending_approval") stuck.push({ key: "team", title: "Site team", text: "With the Project Manager for approval", slug: "team" });
  pendingDrawings.forEach((d) => stuck.push({ key: `d-${str(d.id)}`, title: `Drawing ${str(d.drawingNo) || str(d.title)} R${num(d.revisionNo)}`, text: d.status === "pending_approval" ? "With the Assistant Manager" : d.status === "am_approved" ? "With the Project Manager" : "With the client", slug: "documents" }));
  listOf("materialRequests").forEach((m) => {
    const status = str(m.status);
    const text =
      ["pending_am", "pending_pm"].includes(status) ? "With the Assistant Manager to accept"
      : ["am_accepted", "pm_approved"].includes(status) ? "With the store to send"
      : status === "awaiting_pr" ? "With Purchasing"
      : status === "partially_issued" ? "The store has sent part of it"
      : ["issued", "purchased"].includes(status) ? "On the way. Needs the signed delivery challan"
      : status === "delivered" && m.mirStatus === "rejected" ? "Inspection was rejected. With the supervisor"
      : "";
    if (text) stuck.push({ key: `m-${str(m.id)}`, title: `${str(m.title)}, ${num(m.qty)} ${str(m.unit)}`.trim(), text, slug: "material-requests" });
  });
  listOf("dailyProgress").filter((r) => ["requested", "rejected"].includes(str(r.wirStatus))).forEach((r) =>
    stuck.push({ key: `w-${str(r.id)}`, title: `Inspection: ${str(r.workDone).slice(0, 60)}`, text: r.wirStatus === "requested" ? "With the Project Manager" : "Rejected. The site must fix it and ask again", slug: "daily-progress" }));
  listOf("assetRequests").filter((r) => ["requested", "approved"].includes(str(r.status))).forEach((r) =>
    stuck.push({ key: `t-${str(r.id)}`, title: `Tool: ${str(r.assetName)}`, text: r.status === "requested" ? "With the manager for approval" : "With the store to hand over", slug: "tools" }));
  if (listOf("openPettySlips").length > 0) stuck.push({ key: "petty", title: `Petty cash: ${listOf("openPettySlips").length} open`, text: "Must be cleared before the project can close", slug: "petty-cash" });
  const REVISION_TEXT: Record<string, string> = {
    draft: "is a draft. Submit it to the manager.",
    waiting_approval: "is waiting for the manager.",
    manager_approved: "is approved by the manager. Record the client's approval next.",
    client_approved: "is approved by the client.",
    contract: "is approved and locked as the contract.",
    rejected: "was rejected. Make a new revision.",
  };
  const MISSING_TEXT: Record<string, string> = {
    budget: "the budget is approved",
    award: "the project is awarded",
    pm: "a project manager is chosen",
    supervisor: "a supervisor is chosen",
    team: "at least one team member is added",
  };
  const countOf = (key: string) => (Array.isArray(flow?.[key]) ? flow[key].length : 0);
  /** One line of fact for steps whose work happens on another page. */
  const stepFact: Record<number, string> = {
    2: latestRevision
      ? boqRejected
        ? `R${num(latestRevision.revisionNo)} was rejected. Make a new revision with the changes.`
        : `Revision R${num(latestRevision.revisionNo)} is saved.`
      : "No BOQ revision made yet.",
    3: latestRevision
      ? `R${num(latestRevision.revisionNo)} ${REVISION_TEXT[str(latestRevision.status).toLowerCase()] || `is ${titleCase(latestRevision.status).toLowerCase()}.`}`
      : "Nothing sent for approval yet.",
    6: step === 6 && missingExecution.length > 0
      ? `Work can start once ${missingExecution.map((m) => MISSING_TEXT[m] || m).join(", ")}.`
      : "",
    7: `${countOf("assetCustody")} tools or assets handed over, ${countOf("assetRequests")} requests.`,
    9: `${countOf("materialRequests")} material requests on this project.`,
    10: `${countOf("dailyProgress")} daily ${countOf("dailyProgress") === 1 ? "report" : "reports"} so far.`,
    12: `Audit: ${titleCase(flowProject.auditStatus || "none")}.`,
    13: flowProject.finalBillInvoiceId ? "Final bill is issued." : "Final bill not issued yet.",
  };

  return (
    <div className="space-y-4 min-w-0 max-w-full">
      {/* ------------------------------------------------ phases and their steps */}
      <nav aria-label="Project steps" className="bg-white rounded-xl border border-[#E4E4E7] p-4 space-y-4">
        <ol className="grid grid-cols-4 gap-1.5 sm:gap-2">
          {PHASES.map((p) => {
            const state = step > p.to ? "done" : step >= p.from ? "now" : "later";
            const selected = view >= p.from && view <= p.to;
            return (
              <li key={p.label}>
                <button
                  type="button"
                  aria-current={state === "now" ? "step" : undefined}
                  onClick={() => setPicked(state === "now" ? step : p.from)}
                  className="w-full text-left rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#0D7A5F] group"
                >
                  <span className={cn("block h-1.5 rounded-full", state === "done" ? "bg-[#0D7A5F]" : state === "now" ? "bg-amber-400" : "bg-[#E4E4E7]")} />
                  <span className={cn("mt-2 flex items-center gap-1 text-sm group-hover:text-[#0D7A5F]", selected ? "font-semibold text-[#18181B]" : "text-[#52525B]")}>
                    {state === "done" && <Check className="w-3.5 h-3.5 text-[#0D7A5F] shrink-0" aria-label="Done" />}
                    {p.label}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
        <ol className="flex flex-wrap gap-1.5">
          {STEPS.filter((s) => s.n >= phase.from && s.n <= phase.to).map((s) => {
            const state = stepState(s.n);
            return (
              <li key={s.n}>
                <button
                  type="button"
                  aria-pressed={view === s.n}
                  onClick={() => setPicked(s.n)}
                  className={cn(
                    "h-9 px-3 rounded-lg text-sm inline-flex items-center gap-1.5 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]",
                    view === s.n ? "bg-[#18181B] text-white font-semibold" : "text-[#52525B] hover:bg-[#F4F4F5]"
                  )}
                >
                  {state === "done" && <Check className={cn("w-3.5 h-3.5", view === s.n ? "text-emerald-300" : "text-[#0D7A5F]")} aria-label="Done" />}
                  {s.label}
                  {state === "now" && <span className={cn("text-xs font-semibold", view === s.n ? "text-amber-300" : "text-amber-700")}>Now</span>}
                  {state === "skipped" && <span className={cn("text-xs", view === s.n ? "text-zinc-300" : "text-[#71717A]")}>Not needed</span>}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <div className="space-y-4 min-w-0">
        {/* ------------------------------------------------ this step */}
        <section className={cardCls}>
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
            <div className="min-w-0 flex-1 basis-72">
              <h2 className="text-lg font-bold text-[#18181B]">{reportMissing ? "Today's progress is missing" : viewStep.label}</h2>
              <p className="text-sm text-[#52525B] mt-1 max-w-prose">
                {reportMissing ? `${supervisorName} has not sent today's report yet.` : viewStep.hint}
              </p>
              <p className="text-sm text-[#71717A] mt-1">
                {stepFact[view] ? `${stepFact[view]} ` : ""}{reportMissing ? "" : `Done by: ${viewStep.who}`}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {reportMissing && canRemind && (
                <button type="button" className={btnPrimary} disabled={busy !== null}
                  onClick={() => post("remind_daily_progress", {}, "Reminder sent.")}>
                  Remind {supervisorName.split(" ")[0]}
                </button>
              )}
              {(viewStep.go || []).map((g, i) => (
                <Link key={g.slug} href={href(g.slug)} className={i === 0 && !(reportMissing && canRemind) && ![4, 5, 6, 7].includes(view) && viewState !== "later" ? btnPrimary : btnGhost}>
                  {g.label}
                </Link>
              ))}
            </div>
          </div>
          {view !== step && (
            <button type="button" className="text-sm font-semibold text-[#0D7A5F] hover:underline" onClick={() => setPicked(null)}>
              Go to the current step: {STEPS[step - 1].label}
            </button>
          )}
        </section>

        <WaitingForYou projectId={projectId} compact onChanged={() => { load(); onRefresh?.(); }} />

        {/* ------------------------------------------------ what is stuck, and with whom */}
        {view === step && (stuck.length > 0 ? (
          <section className="bg-white rounded-xl border border-[#E4E4E7]">
            <h3 className="px-5 pt-4 text-sm font-bold text-[#18181B]">Needs attention</h3>
            <ul className="divide-y divide-[#F4F4F5]">
              {(allStuck ? stuck : stuck.slice(0, 5)).map((x) => (
                <li key={x.key} className="px-5 py-3 flex items-center gap-4">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-[#18181B] break-words">{x.title}</p>
                    <p className="text-sm text-[#71717A] break-words">{x.text}</p>
                  </div>
                  <Link href={href(x.slug)} className={cn(btnGhost, "shrink-0")}>Open</Link>
                </li>
              ))}
            </ul>
            {stuck.length > 5 && (
              <button type="button" className="px-5 pb-4 text-sm font-semibold text-[#0D7A5F] hover:underline" onClick={() => setAllStuck(!allStuck)}>
                {allStuck ? "Show fewer" : `Show all ${stuck.length}`}
              </button>
            )}
          </section>
        ) : stage === "in_execution" && !reportMissing ? (
          <p className="bg-white rounded-xl border border-[#E4E4E7] px-5 py-4 text-sm font-medium text-[#0A624C] flex items-center gap-2">
            <Check className="w-4 h-4" aria-hidden /> All good. Nothing is stuck on this project.
          </p>
        ) : null)}

        {/* ------------------------------------------------ inquiry + survey */}
        {view === 1 && (
        <section className={cardCls}>
          <h4 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
            Inquiry details
          </h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Site address *</label>
              <input className={inputCls} value={inquiry.siteAddress} disabled={!canInquiry}
                onChange={(e) => setInquiry({ ...inquiry, siteAddress: e.target.value })}
                placeholder="Site / building / area" />
            </div>
            <div>
              <label className={labelCls}>Contact person *</label>
              <input className={inputCls} value={inquiry.contactName} disabled={!canInquiry}
                onChange={(e) => setInquiry({ ...inquiry, contactName: e.target.value })} placeholder="Client contact name" />
            </div>
            <div>
              <label className={labelCls}>Contact phone *</label>
              <input className={inputCls} value={inquiry.contactPhone} disabled={!canInquiry}
                onChange={(e) => setInquiry({ ...inquiry, contactPhone: e.target.value })} placeholder="03xx-xxxxxxx" />
            </div>
            <div>
              <label className={labelCls}>Survey date (DD/MM/YYYY)</label>
              <DateField className={inputCls} value={inquiry.surveyDate} disabled={!canInquiry}
                onChange={(e) => setInquiry({ ...inquiry, surveyDate: e.target.value })} />
            </div>
            <div className="sm:col-span-2">
              <label className={labelCls}>Scope of work *</label>
              <textarea rows={2} className={cn(inputCls, "h-auto py-2")} value={inquiry.scope} disabled={!canInquiry}
                onChange={(e) => setInquiry({ ...inquiry, scope: e.target.value })}
                placeholder="What the client asked for…" />
            </div>
            <div className="sm:col-span-2">
              <label className={labelCls}>Survey notes</label>
              <textarea rows={2} className={cn(inputCls, "h-auto py-2")} value={inquiry.surveyNotes} disabled={!canInquiry}
                onChange={(e) => setInquiry({ ...inquiry, surveyNotes: e.target.value })}
                placeholder="Measurements, power, access…" />
            </div>
          </div>
          {(() => {
            const surveyDoc = (Array.isArray(flow?.documents) ? flow.documents : []).find((d: any) => d.kind === "survey");
            if (surveyDoc) return <p className="text-xs font-semibold text-emerald-700">Survey report on file: {surveyDoc.title || "Survey"}</p>;
            if (inquiry.surveyDate) return <p className="text-xs font-semibold text-amber-700">Survey booked — report not uploaded yet (Documents tab → Survey). BOQ submit is blocked until it is filed.</p>;
            return null;
          })()}
          {canInquiry && (
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy !== null || !inquiry.siteAddress.trim() || !inquiry.scope.trim() || !inquiry.contactName.trim() || !inquiry.contactPhone.trim()} className={btnPrimary}
                title="Site, scope and contact are required (stage 1 record)"
                onClick={() => post("update_inquiry", { ...inquiry, surveyDate: inquiry.surveyDate || null }, "Inquiry details saved.")}>
                Save inquiry
              </button>
              <button type="button" disabled={busy !== null || !inquiry.surveyDate} className={btnGhost}
                title={!inquiry.surveyDate ? "Pick a survey date first" : undefined}
                onClick={() => post("book_survey", { surveyDate: inquiry.surveyDate, surveyNotes: inquiry.surveyNotes }, "Survey visit booked.")}>
                <CalendarClock className="w-3.5 h-3.5" /> Book survey
              </button>
            </div>
          )}
        </section>
        )}

        {/* ------------------------------------------------ drawings */}
        {view === 4 && (
        <section className={cardCls}>
          <h4 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
            Drawings for this project
          </h4>
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5 accent-[#0D7A5F]"
              checked={drawingsRequired}
              disabled={!(canManage || isPmIdentity) || busy !== null}
              onChange={async (e) => {
                if (e.target.checked && requiredTypes.length === 0) {
                  toast("Pick which drawing types this project needs first (layout, piping, ducting, drain, electrical).", "error");
                  return;
                }
                // Read before the dialog opens: React resets the box while we wait.
                const turnOn = e.target.checked;
                const answer = turnOn ? "" : (await askText("Why are drawings not needed?\nThe reason is kept on record.", { confirmLabel: "Turn drawings off" }));
                if (answer === null) return;
                const reason = answer.trim() || undefined;
                post("set_drawings_required", { drawingsRequired: turnOn, requiredDrawingTypes: requiredTypes, reason },
                  turnOn ? "Drawings step enabled for this project." : "Drawings step skipped for this project.");
              }}
            />
            <span className="text-xs text-[#52525B]">
              <strong className="text-[#18181B]">Drawings required</strong> — shop drawings go for client approval before award.
              Site team only ever sees the latest <strong>client-approved</strong> revision per sheet. Manager/PM sets this.
            </span>
          </label>
          <div className="flex flex-wrap gap-2">
            {["layout", "piping", "ducting", "drain", "electrical"].map((t) => {
              const checked = requiredTypes.includes(t);
              const approvedSheet = latestDrawings.find((d) => str(d.drawingType) === t);
              return (
                <label key={t} className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#52525B] border border-[#E4E4E7] rounded-lg px-2 py-1">
                  <input type="checkbox" className="accent-[#0D7A5F]" checked={checked}
                    disabled={!(canManage || isPmIdentity) || busy !== null}
                    onChange={(e) => {
                      const next = e.target.checked ? [...requiredTypes, t] : requiredTypes.filter((x) => x !== t);
                      setRequiredTypes(next);
                      if (drawingsRequired) {
                        if (next.length === 0) { toast("At least one required type must stay picked while drawings are required.", "error"); setRequiredTypes(requiredTypes); return; }
                        post("set_drawings_required", { drawingsRequired: true, requiredDrawingTypes: next }, "Required drawing types updated.");
                      }
                    }} />
                  {t}{approvedSheet ? <span className="text-emerald-700">· {str(approvedSheet.drawingNo)} R{num(approvedSheet.revisionNo)} client-approved</span> : drawingsRequired && checked ? <span className="text-amber-700">· missing</span> : null}
                </label>
              );
            })}
          </div>
          {pendingDrawings.length > 0 && (
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2">
              Awaiting client approval (site still on the previous client-approved revision):{" "}
              {pendingDrawings.map((d) => `${str(d.drawingType)} ${str(d.drawingNo) || str(d.title)} R${num(d.revisionNo)}`).join(", ")}.
              Manage in Documents tab. Award is blocked until these are client-approved or withdrawn.
            </p>
          )}
          {drawingsRequired && latestDrawings.length > 0 && pendingDrawings.length === 0 && (
            <p className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-2">
              Client-approved sheets on site: {latestDrawings.map((d) => `${str(d.drawingType)} ${str(d.drawingNo) || str(d.title)} R${num(d.revisionNo)}`).join(", ")}.
            </p>
          )}

        </section>
        )}
        {/* ------------------------------------------------ award */}
        {view === 5 && (
        <section className={cardCls}>
          <h3 className="text-sm font-bold text-[#18181B]">Award details</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Client PO number</label>
              <input className={inputCls} value={award.clientPoNumber} disabled={!canAward}
                onChange={(e) => setAward({ ...award, clientPoNumber: e.target.value })} placeholder="PO-…" />
            </div>
            <div>
              <label className={labelCls}>Work order ref</label>
              <input className={inputCls} value={award.workOrderRef} disabled={!canAward}
                onChange={(e) => setAward({ ...award, workOrderRef: e.target.value })} placeholder="WO-…" />
            </div>
            <div>
              <label className={labelCls}>Advance amount (PKR)</label>
              <input type="number" min="0" step="any" className={inputCls} value={award.advanceAmount} disabled={!canAward}
                onChange={(e) => setAward({ ...award, advanceAmount: e.target.value })} placeholder="0" />
            </div>
            <div>
              <label className={labelCls}>Advance received (DD/MM/YYYY)</label>
              <DateField className={inputCls} value={award.advanceReceivedAt} disabled={!canAward}
                onChange={(e) => setAward({ ...award, advanceReceivedAt: e.target.value })} />
            </div>
            <div>
              <label className={labelCls}>Advance received via</label>
              <select className={inputCls} value={award.advanceMethod} disabled={!canAward}
                onChange={(e) => setAward({ ...award, advanceMethod: e.target.value })}>
                <option value="cash">Cash</option>
                <option value="bank">Bank transfer</option>
                <option value="cheque">Cheque</option>
                <option value="online">Online</option>
                <option value="wallet">Wallet (JazzCash / Easypaisa / Raast)</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>Project Manager (required at award)</label>
              <SearchPick label="Project Manager" placeholder="Search by name or job" value={roles.pmId} disabled={!canAward && !canAssign}
                onChange={(v) => setRoles({ ...roles, pmId: v })}
                options={staffOptions.map((e) => ({ value: e.id, label: e.name, hint: e.designation || undefined }))} />
            </div>
          </div>
          {!poDocumentUploaded && !awardedStage && (
            <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 flex gap-1.5">
              <Lock className="w-3.5 h-3.5 shrink-0 mt-px" />
              Award needs the client PO / work order document on file first: Documents tab &gt; Client PO / Work Order, upload the file, then record the award here.
            </p>
          )}
          {!hasContract && (
            <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 flex gap-1.5">
              <Lock className="w-3.5 h-3.5 shrink-0 mt-px" />
              Award is gated: a client-approved contract BOQ revision must exist first (BOQ Revisions tab).
            </p>
          )}
          {executionStage && (
            <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2">
              Project is already in execution — re-recording the award would regress its stage and overwrite advance/retention. Use change orders for contract changes.
            </p>
          )}
          {canAward && (
            <button type="button" disabled={busy !== null || !hasContract || executionStage} className={btnPrimary}
              title={!hasContract ? "Needs a contract BOQ revision first" : executionStage ? "Award is locked once execution starts" : undefined}
              onClick={async () => {
                if (!award.clientPoNumber.trim() && !award.workOrderRef.trim()) {
                  toast("Enter the client PO number or the work order reference.", "error");
                  return;
                }
                if (!poDocumentUploaded) {
                  toast("Upload the client PO / work order document first (Documents tab > Client PO / Work Order).", "error");
                  return;
                }
                if (!roles.pmId) {
                  toast("Pick the Project Manager — award assigns the PM.", "error");
                  return;
                }
                if (num(award.advanceAmount) < 0) { toast("Advance cannot be negative.", "error"); return; }
                if (contractValue > 0 && num(award.advanceAmount) > contractValue) {
                  toast("Advance cannot exceed the contract value.", "error");
                  return;
                }
                if (award.advanceReceivedAt && !(num(award.advanceAmount) > 0)) {
                  toast("Advance date is set but the advance amount is empty.", "error");
                  return;
                }
                if (num(award.advanceAmount) > 0 && !award.advanceReceivedAt &&
                    !(await askConfirm("Advance amount entered with no received date. Record the award anyway?", { confirmLabel: "Record award" }))) return;
                post("award_project", {
                  clientPoNumber: award.clientPoNumber.trim() || null,
                  workOrderRef: award.workOrderRef.trim() || null,
                  advanceAmount: num(award.advanceAmount),
                  advanceReceivedAt: award.advanceReceivedAt || null,
                  advanceMethod: award.advanceMethod,
                  managerId: roles.pmId,
                }, "Project awarded, PM assigned.");
              }}>
              <FileSignature className="w-3.5 h-3.5" /> Record award (PO / work order + advance)
            </button>
          )}
        </section>
        )}

        {/* ------------------------------------------------ roles */}
        {view === 6 && (
        <section className={cardCls}>
          <h4 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
            People
          </h4>
          <div className="grid grid-cols-1 gap-3 min-w-0">
            {(
              [
                ["pmId", "Project Manager"],
                ["assistantManagerId", "Assistant Manager"],
                ["supervisorId", "Supervisor (one only)"],
                ["engineerId", "Draftsman / Project Engineer (drawings)"],
              ] as const
            ).map(([key, label]) => {
              const selected = staffOptions.find((e) => e.id === roles[key]);
              const selectedLabel = selected
                ? `${selected.name}${selected.designation ? ` (${selected.designation})` : ""}`
                : "Not assigned";
              return (
                <div key={key} className="min-w-0">
                  <label className={labelCls}>{label}</label>
                  <SearchPick
                    label={label}
                    placeholder="Not chosen"
                    emptyLabel="Not chosen"
                    value={roles[key]}
                    disabled={!canAssignRoles || ((isPmIdentity || isAmIdentity) && !canAssign && (key === "pmId" || key === "assistantManagerId"))}
                    onChange={(v) => setRoles({ ...roles, [key]: v })}
                    options={staffOptions.map((e) => ({ value: e.id, label: e.name, hint: e.designation || undefined }))}
                  />
                </div>
              );
            })}
          </div>
          <p className="text-xs text-[#71717A]">
            Only the supervisor holds petty cash, raises material requests and marks work completed.
            The Assistant Manager allocates supervisor, draftsman and team as a draft in the
            Team &amp; PM tab; the Project Manager approves it before it applies.
          </p>
          <div>
            <label className={labelCls}>Site attendance zone (geofence)</label>
            <SearchPick label="Site zone" value={zoneId} disabled={!canManagePmAm} onChange={setZoneId}
              emptyLabel="No site zone (each person's own zone applies)" placeholder="No site zone (each person's own zone applies)"
              options={zones.map((z) => ({ value: z.id, label: z.name }))} />
            <p className="text-xs text-[#71717A] mt-1">Team punches from the app link to this project and are checked against this zone.</p>
          </div>
          {canAssignRoles && (
            <button type="button" disabled={busy !== null} className={btnPrimary}
              onClick={async () => {
                const picked = [roles.pmId, roles.assistantManagerId, roles.supervisorId, roles.engineerId].filter(Boolean);
                if (new Set(picked).size !== picked.length &&
                    !(await askConfirm("The same person holds more than one of PM / Assistant Manager / Supervisor. Segregation of duties will be weak. Assign anyway?", { confirmLabel: "Assign anyway" }))) return;
                if (!roles.supervisorId && flowProject.supervisorId && executionStage &&
                    !(await askConfirm("Clearing the supervisor mid-execution blocks petty cash, material requests and daily completion. Continue?", { confirmLabel: "Clear supervisor", danger: true }))) return;
                if (!roles.pmId && flowProject.managerId &&
                    !(await askConfirm("Clearing the Project Manager removes PM approvals for this project. Continue?", { confirmLabel: "Clear manager", danger: true }))) return;
                // PM/AM identity sends only site roles (server refuses PM/AM keys from them).
                post("assign_roles", canAssign ? {
                  geofenceZoneId: zoneId || null,
                  managerId: roles.pmId || null,
                  assistantManagerId: roles.assistantManagerId || null,
                  supervisorId: roles.supervisorId || null,
                  engineerId: roles.engineerId || null,
                } : {
                  geofenceZoneId: zoneId || null,
                  supervisorId: roles.supervisorId || null,
                  engineerId: roles.engineerId || null,
                }, "Project roles assigned.");
              }}>
              Assign roles
            </button>
          )}
        </section>
        )}

        {/* ------------------------------------------------ budget heads */}
        {view === 6 && (
        <section className={cardCls}>
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
              Budget
            </h4>
            <span className={cn("text-[11px] font-bold px-2 py-0.5 rounded-full border", statusChip(budgetStatus))}>
              {budgetStatus === "none" ? "No budget yet" : titleCase(budgetStatus)}
            </span>
          </div>
          <div className="space-y-2">
            {BUDGET_HEADS.map(({ head, label }) => (
              <div key={head} className="flex items-center gap-3">
                <label className="w-24 shrink-0 text-xs font-semibold text-[#52525B]">{label}</label>
                <input type="number" min="0" step="any" className={inputCls} value={budget[head] ?? ""}
                  disabled={!canBudget} placeholder="0"
                  onChange={(e) => setBudget({ ...budget, [head]: e.target.value })} />
                <span className="w-40 shrink-0 text-right text-xs text-[#71717A]">
                  {contractValue > 0 ? `${((num(budget[head]) / contractValue) * 100).toFixed(1)}% of contract` : ""}
                  {quotedByHead[head] > 0 && (
                    <span className={num(budget[head]) < quotedByHead[head] ? "block font-semibold text-amber-700" : "block"}>
                      quoted cost {formatCurrency(quotedByHead[head])}
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
          <div className={cn(
            "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs",
            budgetOverContract ? "bg-red-50 border-red-200 text-red-700" : "bg-[#FAFAFA] border-[#E4E4E7] text-[#52525B]"
          )}>
            <span>
              Budget total <strong className="text-[#18181B]">{formatCurrency(budgetTotal)}</strong>
              {contractValue > 0 && <> of contract <strong className="text-[#18181B]">{formatCurrency(contractValue)}</strong></>}
            </span>
            {budgetOverContract && (
              <span className="font-bold inline-flex items-center gap-1">
                <AlertTriangle className="w-3.5 h-3.5" /> Over contract by {formatCurrency(budgetTotal - contractValue)}
              </span>
            )}
          </div>
          <p className="text-xs text-[#71717A]">
            Budget is allocated within the contract BOQ. Over-contract saving follows the Track &amp; Control
            warn/block setting. Execution starts once the budget is approved and supervisor + team are set.
            {budgetStatus === "approved" && budgetDirty && (
              <span className="block font-semibold text-amber-700 mt-1">Unsaved changes to an approved budget — saving sends it back for re-approval.</span>
            )}
            {budgetDirty && budgetStatus !== "approved" && (
              <span className="block font-semibold text-amber-700 mt-1">Unsaved budget changes — save before approving (approval applies to the saved figures).</span>
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            {canBudget && (
              <button type="button" disabled={busy !== null || budgetTotal <= 0} className={btnPrimary}
                onClick={async () => {
                  const negative = BUDGET_HEADS.find(({ head }) => budget[head] !== "" && num(budget[head]) < 0);
                  if (negative) { toast(`Budget head "${negative.label}" cannot be negative.`, "error"); return; }
                  const heads = BUDGET_HEADS.map(({ head }) => ({ head, amount: num(budget[head]) }));
                  const extra: AnyRecord = {};
                  if (budgetStatus === "approved") {
                    if (!(await askConfirm("This budget is approved. Saving reopens it and sends it back for re-approval. Continue?", { confirmLabel: "Reopen budget" }))) return;
                    extra.reopenBudget = true;
                    if (stage === "in_execution") {
                      const reason = (await askText("Why reopen the approved budget?", { confirmLabel: "Reopen budget", required: true }));
                      if (!reason?.trim()) { toast("A reopen reason is required during execution.", "error"); return; }
                      extra.reopenReason = reason.trim();
                    }
                  }
                  let res = await fetch("/api/projects/flow", {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ action: "save_budget", projectId, heads, ...extra }),
                  });
                  let data = await res.json().catch(() => ({}));
                  if (!res.ok && data?.code === "OVERRUN_WARNING") {
                    if (!(await askConfirm(`Over the contract value\n\n${data.error}`, { confirmLabel: "Go ahead" }))) return;
                    res = await fetch("/api/projects/flow", {
                      method: "POST", headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ action: "save_budget", projectId, heads, ...extra, acknowledgeOverrun: true }),
                    });
                    data = await res.json().catch(() => ({}));
                  }
                  if (!res.ok) { toast(data?.error || "Budget save failed.", "error"); return; }
                  toast(data?.warning || "Budget heads saved.", data?.warning ? "info" : "success");
                  await load(); onRefresh?.();
                }}>
                Save budget
              </button>
            )}
            {canBudget && ["none", "draft"].includes(budgetStatus) && (
              <button type="button" disabled={busy !== null || budgetDirty || savedHeads.length === 0} className={btnGhost}
                title={budgetDirty ? "Save your changes first" : savedHeads.length === 0 ? "Save budget heads first" : undefined}
                onClick={() => post("submit_budget", {}, "Budget submitted for PM approval.")}>
                Submit for PM approval
              </button>
            )}
            {budgetStatus === "waiting_approval" && (
              <span className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2">
                Budget submitted{flowProject.budgetSubmittedBy ? ` by ${str(flowProject.budgetSubmittedBy)}` : ""} — waiting for {flowProject.managerId ? "the Project Manager" : "a manager (no PM assigned yet)"} to approve or reject with a reason.
              </span>
            )}
            {(canApproveBudget || isPmIdentity) && budgetStatus === "waiting_approval" && (
              <>
                <button type="button" disabled={busy !== null || budgetDirty} className={btnGhost}
                  title={budgetDirty ? "Unsaved changes — approval applies to saved figures" : undefined}
                  onClick={() => post("approve_budget", {}, "Budget approved.")}>
                  <BadgeCheck className="w-3.5 h-3.5 text-[#0D7A5F]" /> Approve budget ({isPmIdentity ? "PM" : "Manager"})
                </button>
                <button type="button" disabled={busy !== null} className={btnGhost}
                  onClick={async () => {
                    const reason = (await askText("Why is this budget being rejected?", { confirmLabel: "Reject", danger: true, required: true }));
                    if (!reason?.trim()) return;
                    post("reject_budget", { reason: reason.trim() }, "Budget rejected back to draft.");
                  }}>
                  Reject budget
                </button>
              </>
            )}
          </div>
        </section>
        )}

        {/* ------------------------------------------------ site attendance */}
        {view === 7 && (
        <section className={cardCls}>
          <h4 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
            Site Attendance {flow?.siteAttendance?.date ? `· ${flow.siteAttendance.date}` : ""}
            {flow?.siteAttendance ? (
              <span className="text-[11px] tabular-nums px-1.5 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B]">
                {flow.siteAttendance.present}/{flow.siteAttendance.total} present
              </span>
            ) : null}
          </h4>
          {!flow?.siteAttendance?.members?.length ? (
            <p className="text-xs text-[#71717A]">No team on this project yet. Add people in Budget & team; their app check-ins show here.</p>
          ) : (
            <div className="divide-y divide-[#F4F4F5] border border-[#E4E4E7] rounded-lg overflow-hidden">
              {flow.siteAttendance.members.map((m: AnyRecord) => (
                <div key={str(m.employeeId)} className="px-3 py-2 flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-bold text-[#18181B]">{str(m.name)}</span>
                  <span className="text-[#71717A] capitalize">{str(m.projectRole).replace(/_/g, " ")}</span>
                  <span className={cn("ml-auto text-[11px] font-bold px-2 py-0.5 rounded-full capitalize",
                    m.attendanceToday === "present" ? "bg-emerald-100 text-emerald-800"
                    : m.attendanceToday === "flagged" ? "bg-amber-100 text-amber-800"
                    : m.attendanceToday === "checked_out" ? "bg-blue-100 text-blue-800"
                    : "bg-[#F4F4F5] text-[#52525B]")}>
                    {str(m.attendanceToday).replace(/_/g, " ")}
                  </span>
                  {m.checkInAt ? <span className="text-xs text-[#71717A]">In {formatDateTime(m.checkInAt)}</span> : null}
                  {m.checkOutAt ? <span className="text-xs text-[#71717A]">Out {formatDateTime(m.checkOutAt)}</span> : null}
                </div>
              ))}
            </div>
          )}
          <p className="text-xs text-[#71717A]">Machine (biometric) punches are office presence and never count as site attendance.</p>
        </section>
        )}

        {/* ------------------------------------------------ feedback / warranty / retention */}
        {view === 14 && (
        <section className={cardCls}>
          <h4 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
            Feedback, warranty and retention
          </h4>

          <div>
            <label className={labelCls}>Client feedback rating</label>
            <div className="flex items-center gap-1">
              {[1, 2, 3, 4, 5].map((n) => (
                <button key={n} type="button" disabled={!canFeedback} aria-label={`${n} star${n > 1 ? "s" : ""}`}
                  onClick={() => setFeedback({ ...feedback, rating: n })}
                  className="p-0.5 disabled:cursor-not-allowed">
                  <Star className={cn("w-5 h-5", n <= feedback.rating ? "fill-amber-400 text-amber-400" : "text-[#D4D4D8]")} />
                </button>
              ))}
              {flowProject.feedbackAt && (
                <span className="ml-2 text-xs text-[#71717A]">Recorded {formatDate(flowProject.feedbackAt)}</span>
              )}
            </div>
            <textarea rows={2} className={cn(inputCls, "h-auto py-2 mt-2")} value={feedback.notes} disabled={!canFeedback}
              onChange={(e) => setFeedback({ ...feedback, notes: e.target.value })}
              placeholder="What the client said at completion…" />
            {!completionStage && (
              <p className="text-xs text-amber-700 mt-2">Feedback, warranty and retention unlock after work completion is submitted.</p>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-2">
              <input className={inputCls} value={feedback.clientRep} disabled={!canFeedback}
                onChange={(e) => setFeedback({ ...feedback, clientRep: e.target.value })}
                placeholder="Client representative name (required)" />
              {canFeedback && (
                <label className={cn(btnGhost, "cursor-pointer justify-center", feedback.formUrl && "border-emerald-300 text-emerald-700")}>
                  {feedback.formUrl ? "Signed form chosen" : "Choose signed form"}
                  <input type="file" accept={UPLOAD_ACCEPT} className="sr-only"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (!file) return;
                      try {
                        const url = await readUploadAsDataUrl(file);
                        setFeedback((f) => ({ ...f, formUrl: url }));
                      } catch (err: any) {
                        toast(err?.message || "Could not read the file.", "error");
                      }
                    }} />
                </label>
              )}
            </div>
            {canFeedback && (
              <button type="button" disabled={busy !== null || feedback.rating === 0 || !completionStage} className={cn(btnPrimary, "mt-2")}
                title={!completionStage ? "Available after work completion" : undefined}
                onClick={() => post("record_feedback", {
                  rating: feedback.rating, feedbackRating: feedback.rating,
                  notes: feedback.notes, feedbackNotes: feedback.notes,
                  clientRep: feedback.clientRep.trim() || undefined,
                  feedbackFormUrl: feedback.formUrl.trim() || undefined,
                }, "Client feedback recorded.")}>
                Record feedback
              </button>
            )}
          </div>

          <div className="pt-3 border-t border-[#F4F4F5] space-y-2">
            <label className={labelCls}>Warranty complaint (opens a job)</label>
            <input className={inputCls} value={warranty.title} disabled={!canFeedback}
              onChange={(e) => setWarranty({ ...warranty, title: e.target.value })}
              placeholder="e.g. AC not cooling — warranty visit" />
            <textarea rows={2} className={cn(inputCls, "h-auto py-2")} value={warranty.description} disabled={!canFeedback}
              onChange={(e) => setWarranty({ ...warranty, description: e.target.value })}
              placeholder="Complaint details…" />
            {canFeedback && (
              <button type="button" disabled={busy !== null || !warranty.title.trim() || !completionStage} className={btnGhost}
                title={!completionStage ? "Warranty jobs start after work completion" : undefined}
                onClick={async () => {
                  const done = await post("create_warranty_job", { title: warranty.title.trim(), description: warranty.description }, "Warranty job created and linked to this project.");
                  if (done) setWarranty({ title: "", description: "" });
                }}>
                <Wrench className="w-3.5 h-3.5" /> Create warranty job
              </button>
            )}
          </div>

          {Array.isArray(flow?.warrantyJobs) && flow.warrantyJobs.length > 0 && (
            <div className="space-y-1.5">
              <label className={labelCls}>Warranty jobs on this project ({flow.warrantyJobs.length})</label>
              {flow.warrantyJobs.map((j: AnyRecord) => (
                <div key={str(j.id)} className="flex flex-wrap items-center gap-2 text-xs border border-[#E4E4E7] rounded-lg px-3 py-2">
                  <span className="tabular-nums font-bold">{str(j.jobNumber) || "Job"}</span>
                  <span className="min-w-0 break-words">{str(j.title)}</span>
                  <span className="ml-auto text-[11px] font-bold px-2 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B] capitalize">{str(j.status).replace(/_/g, " ")}</span>
                  {j.createdAt ? <span className="text-xs text-[#71717A]">{formatDate(j.createdAt)}</span> : null}
                </div>
              ))}
            </div>
          )}

          <div className="pt-3 border-t border-[#F4F4F5] space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className={labelCls}>Retention held (PKR)</label>
                <input type="number" min="0" step="any" className={inputCls} value={retention.retentionAmount} disabled={!canCreateBill}
                  onChange={(e) => setRetention({ ...retention, retentionAmount: e.target.value })} placeholder="0" />
              </div>
              <div>
                <label className={labelCls}>Defect period ends</label>
                <DateField className={inputCls} value={retention.defectPeriodEnd} disabled={!canCreateBill}
                  onChange={(e) => setRetention({ ...retention, defectPeriodEnd: e.target.value })} />
              </div>
              <div>
                <label className={labelCls}>Warranty until</label>
                <DateField className={inputCls} value={retention.warrantyUntil} disabled={!canCreateBill}
                  onChange={(e) => setRetention({ ...retention, warrantyUntil: e.target.value })} />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {canCreateBill && (
                <button type="button" disabled={busy !== null} className={btnGhost}
                  onClick={() =>
                    post("update_retention_terms", {
                      retentionAmount: num(retention.retentionAmount),
                      defectPeriodEnd: retention.defectPeriodEnd || null,
                      warrantyUntil: retention.warrantyUntil || null,
                    }, "Retention / warranty dates saved.")
                  }>
                  Save retention &amp; warranty
                </button>
              )}
              {retentionAlreadyBilled && (
                <p className="self-center text-sm font-medium text-emerald-700">
                  Retention billed: {formatCurrency(num(flow?.partyLedger?.retentionBilled))}
                </p>
              )}
              {canCreateBill && !retentionAlreadyBilled && (
                <button type="button" disabled={busy !== null || savedRetention <= 0 || !retentionBilledStage} className={btnPrimary}
                  title={savedRetention <= 0 ? "Save the retention amount first" : !retentionBilledStage ? "Retention is billed after the final bill (Completion & Audit)" : undefined}
                  onClick={async () => {
                    if (num(retention.retentionAmount) !== savedRetention) {
                      toast("Retention amount was edited but not saved — save it first so the billed amount matches the record.", "error");
                      return;
                    }
                    if (defectEnd && defectEnd > todayPkt) {
                      const reason = (await askText(`Defect period ends ${defectEnd}. Reason for billing retention early (required):`, { confirmLabel: "Bill early", required: true }));
                      if (reason === null) return;
                      if (!reason.trim()) { toast("A reason is required for early retention billing.", "error"); return; }
                      void billRetentionNow(true, reason.trim());
                      return;
                    }
                    if (!(await askConfirm(`Bill retention of ${formatCurrency(savedRetention)} now? This prepares and posts the retention invoice in one step. If retention was already billed, the server will refuse.`, { confirmLabel: "Bill retention" }))) return;
                    void billRetentionNow(false, "");
                  }}>
                  <HandCoins className="w-3.5 h-3.5" /> Bill retention
                </button>
              )}
              {!retentionBilledStage && savedRetention > 0 && (
                <p className="text-xs font-semibold text-amber-700">Retention ({formatCurrency(savedRetention)}) unlocks after the final bill{defectEnd ? `; defect period ends ${defectEnd}` : ""}.</p>
              )}
            </div>
          </div>
        </section>
        )}

        {/* ------------------------------------------------ stage history */}
        <details className="bg-white rounded-xl border border-[#E4E4E7] px-5 py-3.5">
          <summary className="cursor-pointer text-sm font-medium text-[#52525B]">History ({stageEvents.length})</summary>
          <div className="pt-4">
          
          {stageEvents.length === 0 ? (
            <p className="text-xs text-[#71717A]">No stage events yet. Every stage change is recorded here with who did it.</p>
          ) : (
            <ol className="space-y-0 max-h-80 overflow-y-auto pr-1">
              {[...stageEvents]
                .sort((a, b) => str(b?.createdAt).localeCompare(str(a?.createdAt)))
                .map((ev, i) => (
                  <li key={str(ev?.id) || i} className="flex gap-3 pb-3">
                    <span className="mt-1 w-2 h-2 shrink-0 rounded-full bg-[#0D7A5F]" />
                    <div className="min-w-0 text-xs">
                      <span className="font-bold text-[#18181B]">{titleCase(ev?.stage)}</span>
                      {ev?.action && <span className="text-[#52525B]"> · {titleCase(ev.action)}</span>}
                      <div className="text-xs text-[#71717A]">
                        {ev?.actor ? `${str(ev.actor)} · ` : ""}{ev?.createdAt ? formatDateTime(ev.createdAt) : ""}
                        {ev?.notes ? ` — ${str(ev.notes)}` : ""}
                      </div>
                    </div>
                  </li>
                ))}
            </ol>
          )}
          </div>
        </details>
      </div>
    </div>
  );
}
