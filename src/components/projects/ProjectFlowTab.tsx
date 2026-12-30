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
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BadgeCheck,
  CalendarClock,
  Check,
  ClipboardList,
  FileSignature,
  HandCoins,
  Lock,
  MapPin,
  PencilRuler,
  RefreshCw,
  ShieldCheck,
  Star,
  UserCog,
  Wallet,
  Wrench,
} from "lucide-react";
import { cn, formatCurrency, formatDate, formatDateTime } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import DateField from "@/components/ui/DateField";
import toastNotify from "@/lib/toast";
import { pktIsoDay } from "@/components/projects/projectUiUtils";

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

const STEPS: Array<{ n: number; label: string; hint: string; optional?: boolean }> = [
  { n: 1, label: "Inquiry", hint: "Log client, site, scope, contact; book survey" },
  { n: 2, label: "BOQ Creation", hint: "Estimator creates BOQ R0 (cost, sale, margin)" },
  { n: 3, label: "BOQ Approval", hint: "Manager, then client; approved revision locks as contract" },
  { n: 4, label: "Drawings", hint: "Shop drawings where needed", optional: true },
  { n: 5, label: "Award", hint: "Client PO / work order + advance recorded" },
  { n: 6, label: "Budget & Team", hint: "Budget by head approved; supervisor + team assigned" },
  { n: 7, label: "Assets & Attendance", hint: "Tools/assets on custody; site attendance" },
  { n: 8, label: "Petty Cash", hint: "Daily issue, receipts, close, approve, clear" },
  { n: 9, label: "Material", hint: "Supervisor requests vs BOQ; DC + MIR" },
  { n: 10, label: "Daily Progress", hint: "Work done, photos, problems, WIR" },
  { n: 11, label: "Work Completion", hint: "WCC/MIR/DC signed, assets + petty closed" },
  { n: 12, label: "Audit", hint: "Auditor clears or returns with points" },
  { n: 13, label: "Final Bill", hint: "Bill + party ledger; closed on balance" },
  { n: 14, label: "Warranty & Retention", hint: "Complain jobs linked; retention released" },
];

const BUDGET_HEADS = [
  { head: "material", label: "Material" },
  { head: "labour", label: "Labour" },
  { head: "petty_cash", label: "Petty Cash" },
  { head: "transport", label: "Transport" },
  { head: "other", label: "Other" },
] as const;

const inputCls =
  "h-8 px-2.5 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full disabled:bg-[#F4F4F5] disabled:text-[#A1A1AA]";
const labelCls = "text-[11px] font-semibold text-[#52525B] block mb-1";
const btnPrimary =
  "h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50 disabled:cursor-not-allowed";
const btnGhost =
  "h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50 disabled:cursor-not-allowed";
const cardCls = "bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 sm:p-5 space-y-4 min-w-0 max-w-full";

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
function currentStep(flowProject: AnyRecord, revisions: AnyRecord[]): number {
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
      return budgetApproved && teamSet ? 7 : 6;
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
  const [approvalQueue, setApprovalQueue] = useState<AnyRecord[]>([]);
  const [queueCounts, setQueueCounts] = useState<AnyRecord | null>(null);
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

  // Approval queue (module 04): budgets/team/drawings waiting on this
  // actor across projects (PM queue; manager override queue).
  useEffect(() => {
    let cancelled = false;
    fetch("/api/projects/flow?queue=1")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d) return;
        setApprovalQueue(Array.isArray(d.queue) ? d.queue : []);
        setQueueCounts(d.counts || null);
      })
      .catch(() => { if (!cancelled) { setApprovalQueue([]); setQueueCounts(null); } });
    return () => { cancelled = true; };
  }, [projectId, flow?.project?.budgetStatus]);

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
  const step = currentStep(flowProject, revisions);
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
  const missingExecution: string[] = Array.isArray(flow?.missingForExecution) ? flow.missingForExecution : [];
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

  return (
    <div className="space-y-4 min-w-0 max-w-full">
      {/* ------------------------------------------------ stage stepper */}
      <div className={cardCls}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
              <ClipboardList className="w-4 h-4 text-[#0D7A5F]" />
              Project Flow — 14 Steps
            </h3>
            <p className="text-xs text-[#71717A]">
              Each step ends with a record in the software; the next step cannot start until that record exists.
              {drawingsRequired ? "" : " Drawings (step 4) are skipped for this project."}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className={cn("text-[11px] font-bold px-2.5 py-1 rounded-full border", statusChip(stage))}>
              Stage: {titleCase(stage)}
            </span>
            <span className="text-[11px] font-bold px-2.5 py-1 rounded-full bg-[#0D7A5F]/10 text-[#0D7A5F] border border-[#0D7A5F]/20">
              Step {step} of 14
            </span>
            <button type="button" onClick={load} disabled={loading} className={btnGhost} aria-label="Refresh flow">
              <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} />
            </button>
          </div>
        </div>

        <div className="min-w-0 max-w-full">
          <ol className="grid grid-cols-2 gap-x-2 gap-y-4 min-[480px]:grid-cols-3 md:grid-cols-4 lg:grid-cols-7">
            {STEPS.map((s, idx) => {
              const skipped = s.optional && !drawingsRequired && step > s.n;
              const done = s.n < step || skipped;
              const current = s.n === step;
              return (
                <li key={s.n} className="min-w-0" title={`${s.n}. ${s.label} — ${s.hint}`}>
                  <div className="flex items-center">
                    <span
                      className={cn(
                        "w-7 h-7 shrink-0 rounded-full border-2 flex items-center justify-center text-[11px] font-bold transition",
                        done
                          ? "bg-[#0D7A5F] border-[#0D7A5F] text-white"
                          : current
                            ? "bg-white border-[#0D7A5F] text-[#0D7A5F] ring-4 ring-[#0D7A5F]/15"
                            : "bg-white border-[#D4D4D8] text-[#A1A1AA]"
                      )}
                      title={s.hint}
                    >
                      {done ? <Check className="w-3.5 h-3.5" /> : s.n}
                    </span>
                    {idx < STEPS.length - 1 && (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "h-0.5 flex-1 min-w-2 mx-1 rounded",
                          idx % 7 === 6 && "lg:hidden",
                          s.n < step ? "bg-[#0D7A5F]" : "bg-[#E4E4E7]"
                        )}
                      />
                    )}
                  </div>
                  <div
                    className={cn(
                      "mt-1.5 pr-1 text-[11px] leading-tight font-semibold break-words",
                      current ? "text-[#0D7A5F]" : done ? "text-[#18181B]" : "text-[#A1A1AA]"
                    )}
                  >
                    {s.label}
                    {s.optional && <span className="block font-normal text-[#A1A1AA]">optional{skipped ? " · skipped" : ""}</span>}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
        <p className="text-xs text-[#52525B]">
          <strong className="text-[#18181B]">Now:</strong> {STEPS[step - 1]?.label} — {STEPS[step - 1]?.hint}.
        </p>
      </div>

      {!canManage && !canAssign && (
        <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
          Your role can view the project flow but not change it — stage actions need the
          projects.manage permission (team assignment: projects.assign_team). Disabled fields
          below are read-only for you.
        </p>
      )}
      {canAssign && !canManage && (
        <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
          You can assign project roles here (projects.assign_team); the other stage actions need
          the projects.manage permission.
        </p>
      )}
      <div id="project-flow-create" className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start min-w-0 max-w-full scroll-mt-24">
        {/* ------------------------------------------------ inquiry + survey */}
        <section className={cardCls}>
          <h4 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <MapPin className="w-4 h-4 text-[#0D7A5F]" /> 1 · Inquiry &amp; Site Survey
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
            if (surveyDoc) return <p className="text-[11px] font-semibold text-emerald-700">Survey report on file: {surveyDoc.title || "Survey"}</p>;
            if (inquiry.surveyDate) return <p className="text-[11px] font-semibold text-amber-700">Survey booked — report not uploaded yet (Documents tab → Survey). BOQ submit is blocked until it is filed.</p>;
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

        {/* ------------------------------------------------ drawings + award */}
        <section className={cardCls}>
          <h4 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <PencilRuler className="w-4 h-4 text-[#0D7A5F]" /> 4–5 · Drawings &amp; Award
          </h4>
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5 accent-[#0D7A5F]"
              checked={drawingsRequired}
              disabled={!(canManage || isPmIdentity) || busy !== null}
              onChange={(e) => {
                if (e.target.checked && requiredTypes.length === 0) {
                  toast("Pick which drawing types this project needs first (layout, piping, ducting, drain, electrical).", "error");
                  return;
                }
                const reason = e.target.checked ? undefined : window.prompt("Reason for turning drawings off (recorded):", "") || undefined;
                post("set_drawings_required", { drawingsRequired: e.target.checked, requiredDrawingTypes: requiredTypes, reason },
                  e.target.checked ? "Drawings step enabled for this project." : "Drawings step skipped for this project.");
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
            <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2">
              Awaiting client approval (site still on the previous client-approved revision):{" "}
              {pendingDrawings.map((d) => `${str(d.drawingType)} ${str(d.drawingNo) || str(d.title)} R${num(d.revisionNo)}`).join(", ")}.
              Manage in Documents tab. Award is blocked until these are client-approved or withdrawn.
            </p>
          )}
          {drawingsRequired && latestDrawings.length > 0 && pendingDrawings.length === 0 && (
            <p className="text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-2">
              Client-approved sheets on site: {latestDrawings.map((d) => `${str(d.drawingType)} ${str(d.drawingNo) || str(d.title)} R${num(d.revisionNo)}`).join(", ")}.
            </p>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1 border-t border-[#F4F4F5]">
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
              <select className={inputCls} value={roles.pmId} disabled={!canAward && !canAssign}
                onChange={(e) => setRoles({ ...roles, pmId: e.target.value })}>
                <option value="">— Pick the Project Manager —</option>
                {staffOptions.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}{e.designation ? ` (${e.designation})` : ""}
                  </option>
                ))}
              </select>
            </div>
          </div>
          {!poDocumentUploaded && !awardedStage && (
            <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 flex gap-1.5">
              <Lock className="w-3.5 h-3.5 shrink-0 mt-px" />
              Award needs the client PO / work order document on file first: Documents tab &gt; Client PO / Work Order, upload the file, then record the award here.
            </p>
          )}
          {!hasContract && (
            <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 flex gap-1.5">
              <Lock className="w-3.5 h-3.5 shrink-0 mt-px" />
              Award is gated: a client-approved contract BOQ revision must exist first (BOQ Revisions tab).
            </p>
          )}
          {executionStage && (
            <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2">
              Project is already in execution — re-recording the award would regress its stage and overwrite advance/retention. Use change orders for contract changes.
            </p>
          )}
          {canAward && (
            <button type="button" disabled={busy !== null || !hasContract || executionStage} className={btnPrimary}
              title={!hasContract ? "Needs a contract BOQ revision first" : executionStage ? "Award is locked once execution starts" : undefined}
              onClick={() => {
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
                    !window.confirm("Advance amount entered with no received date. Record the award anyway?")) return;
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

        {/* ------------------------------------------------ approval queue */}
        {approvalQueue.length > 0 && (
          <section className={cn(cardCls, "lg:col-span-2")}>
            <h4 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
              <ClipboardList className="w-4 h-4 text-[#0D7A5F]" /> Waiting for your approval
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full border bg-amber-50 text-amber-700 border-amber-200">
                {num(queueCounts?.total)} pending
              </span>
            </h4>
            <div className="divide-y divide-[#F4F4F5] border border-[#E4E4E7] rounded-lg overflow-hidden">
              {approvalQueue.slice(0, 20).map((q: AnyRecord, i: number) => (
                <div key={`${str(q.type)}-${str(q.projectId)}-${str(q.documentId)}-${i}`} className="px-3 py-2 flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-[9px] font-bold px-1.5 py-0.5 rounded border uppercase tracking-wide bg-[#FAFAFA] text-[#52525B] border-[#E4E4E7]">
                    {str(q.type).replace(/_/g, " ")}
                  </span>
                  <span className="font-semibold text-[#18181B] min-w-0 break-words">{str(q.title)}</span>
                  <span className="text-[#71717A]">
                    {str(q.projectNumber)} {str(q.projectName)}
                    {q.submittedBy ? ` · by ${str(q.submittedBy)}` : ""}
                    {str(q.projectId) === projectId ? " · this project" : " · open that project to decide"}
                  </span>
                </div>
              ))}
            </div>
            <p className="text-[11px] text-[#71717A]">
              Budget and drawings are decided in this Flow / Documents tab; team allocation in the Team &amp; PM tab.
            </p>
          </section>
        )}

        {/* ------------------------------------------------ roles */}
        <section className={cardCls}>
          <h4 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <UserCog className="w-4 h-4 text-[#0D7A5F]" /> 5–6 · Project Roles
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
                  <select
                    className={cn(inputCls, "min-w-0 max-w-full")}
                    value={roles[key]}
                    disabled={!canAssignRoles || ((isPmIdentity || isAmIdentity) && !canAssign && (key === "pmId" || key === "assistantManagerId"))}
                    title={selectedLabel}
                    aria-label={`${label}: ${selectedLabel}`}
                    onChange={(e) => setRoles({ ...roles, [key]: e.target.value })}
                  >
                    <option value="">— Not assigned —</option>
                    {staffOptions.map((e) => (
                      <option
                        key={e.id}
                        value={e.id}
                        title={`${e.name}${e.designation ? ` (${e.designation})` : ""}`}
                      >
                        {e.name}{e.designation ? ` (${e.designation})` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
          </div>
          <p className="text-[11px] text-[#71717A]">
            Only the supervisor holds petty cash, raises material requests and marks work completed.
            The Assistant Manager allocates supervisor, draftsman and team as a draft in the
            Team &amp; PM tab; the Project Manager approves it before it applies.
          </p>
          <div>
            <label className={labelCls}>Site attendance zone (geofence)</label>
            <select className={inputCls} value={zoneId} disabled={!canManagePmAm}
              onChange={(e) => setZoneId(e.target.value)}>
              <option value="">No site zone (employee zones apply)</option>
              {zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
            </select>
            <p className="text-[11px] text-[#71717A] mt-1">Team punches from the app link to this project and are checked against this zone.</p>
          </div>
          {canAssignRoles && (
            <button type="button" disabled={busy !== null} className={btnPrimary}
              onClick={() => {
                const picked = [roles.pmId, roles.assistantManagerId, roles.supervisorId, roles.engineerId].filter(Boolean);
                if (new Set(picked).size !== picked.length &&
                    !window.confirm("The same person holds more than one of PM / Assistant Manager / Supervisor. Segregation of duties will be weak. Assign anyway?")) return;
                if (!roles.supervisorId && flowProject.supervisorId && executionStage &&
                    !window.confirm("Clearing the supervisor mid-execution blocks petty cash, material requests and daily completion. Continue?")) return;
                if (!roles.pmId && flowProject.managerId &&
                    !window.confirm("Clearing the Project Manager removes PM approvals for this project. Continue?")) return;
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

        {/* ------------------------------------------------ budget heads */}
        <section className={cardCls}>
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
              <Wallet className="w-4 h-4 text-[#0D7A5F]" /> 6 · Budget by Head
            </h4>
            <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full border", statusChip(budgetStatus))}>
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
                <span className="w-40 shrink-0 text-right text-[11px] text-[#71717A]">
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
          <p className="text-[11px] text-[#71717A]">
            Budget is allocated within the contract BOQ. Over-contract saving follows the Track &amp; Control
            warn/block setting. Execution starts once the budget is approved and supervisor + team are set.
            {budgetStatus === "approved" && budgetDirty && (
              <span className="block font-semibold text-amber-700 mt-1">Unsaved changes to an approved budget — saving sends it back for re-approval.</span>
            )}
            {budgetDirty && budgetStatus !== "approved" && (
              <span className="block font-semibold text-amber-700 mt-1">Unsaved budget changes — save before approving (approval applies to the saved figures).</span>
            )}
          </p>
          {missingExecution.length > 0 && stage !== "in_execution" && (
            <p className="text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2">
              Execution starts when: {missingExecution.map((m) => ({ budget: "budget approved", award: "awarded (PO/WO)", pm: "PM assigned", supervisor: "supervisor assigned", team: "at least one team member under the supervisor" } as Record<string, string>)[m] || m).join(" · ")}.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {canBudget && (
              <button type="button" disabled={busy !== null || budgetTotal <= 0} className={btnPrimary}
                onClick={async () => {
                  const negative = BUDGET_HEADS.find(({ head }) => budget[head] !== "" && num(budget[head]) < 0);
                  if (negative) { toast(`Budget head "${negative.label}" cannot be negative.`, "error"); return; }
                  const heads = BUDGET_HEADS.map(({ head }) => ({ head, amount: num(budget[head]) }));
                  const extra: AnyRecord = {};
                  if (budgetStatus === "approved") {
                    if (!window.confirm("This budget is approved. Saving reopens it and sends it back for re-approval. Continue?")) return;
                    extra.reopenBudget = true;
                    if (stage === "in_execution") {
                      const reason = window.prompt("Reason for reopening the approved budget during execution (required):", "");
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
                    if (!window.confirm(`${data.error}\n\nProceed and log the overrun issue?`)) return;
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
              <span className="text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2">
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
                  onClick={() => {
                    const reason = window.prompt("Reason for rejecting this budget (required):", "");
                    if (!reason?.trim()) return;
                    post("reject_budget", { reason: reason.trim() }, "Budget rejected back to draft.");
                  }}>
                  Reject budget
                </button>
              </>
            )}
          </div>
        </section>

        {/* ------------------------------------------------ site attendance */}
        <section className={cardCls}>
          <h4 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            Site Attendance {flow?.siteAttendance?.date ? `· ${flow.siteAttendance.date}` : ""}
            {flow?.siteAttendance ? (
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B]">
                {flow.siteAttendance.present}/{flow.siteAttendance.total} present
              </span>
            ) : null}
          </h4>
          {!flow?.siteAttendance?.team?.length ? (
            <p className="text-xs text-[#71717A]">No project team yet. Assign roles above; team punches from the app appear here.</p>
          ) : (
            <div className="divide-y divide-[#F4F4F5] border border-[#E4E4E7] rounded-lg overflow-hidden">
              {flow.siteAttendance.team.map((m: AnyRecord) => (
                <div key={str(m.employeeId)} className="px-3 py-2 flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-bold text-[#18181B]">{str(m.name)}</span>
                  <span className="text-[#71717A] capitalize">{str(m.projectRole).replace(/_/g, " ")}</span>
                  <span className={cn("ml-auto text-[10px] font-bold px-2 py-0.5 rounded-full capitalize",
                    m.status === "present" ? "bg-emerald-100 text-emerald-800"
                    : m.status === "flagged" ? "bg-amber-100 text-amber-800"
                    : m.status === "checked_out" ? "bg-blue-100 text-blue-800"
                    : "bg-[#F4F4F5] text-[#52525B]")}>
                    {str(m.status).replace(/_/g, " ")}
                  </span>
                  {m.checkInAt ? <span className="text-[11px] text-[#71717A]">In {formatDateTime(m.checkInAt)}</span> : null}
                  {m.checkOutAt ? <span className="text-[11px] text-[#71717A]">Out {formatDateTime(m.checkOutAt)}</span> : null}
                </div>
              ))}
            </div>
          )}
          <p className="text-[11px] text-[#71717A]">Machine (biometric) punches are office presence and never count as site attendance.</p>
        </section>

        {/* ------------------------------------------------ feedback / warranty / retention */}
        <section className={cardCls}>
          <h4 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#0D7A5F]" /> 14 · Feedback, Warranty &amp; Retention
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
                <span className="ml-2 text-[11px] text-[#71717A]">Recorded {formatDate(flowProject.feedbackAt)}</span>
              )}
            </div>
            <textarea rows={2} className={cn(inputCls, "h-auto py-2 mt-2")} value={feedback.notes} disabled={!canFeedback}
              onChange={(e) => setFeedback({ ...feedback, notes: e.target.value })}
              placeholder="What the client said at completion…" />
            {!completionStage && (
              <p className="text-[11px] text-amber-700 mt-2">Feedback, warranty and retention unlock after work completion is submitted.</p>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-2">
              <input className={inputCls} value={feedback.clientRep} disabled={!canFeedback}
                onChange={(e) => setFeedback({ ...feedback, clientRep: e.target.value })}
                placeholder="Client representative name (required)" />
              <input className={inputCls} value={feedback.formUrl} disabled={!canFeedback}
                onChange={(e) => setFeedback({ ...feedback, formUrl: e.target.value })}
                placeholder="Signed feedback form URL (or upload in Documents)" />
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
            <label className={labelCls}>Warranty complaint (creates a linked Complain job)</label>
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
                  <span className="font-mono font-bold">{str(j.jobNumber) || "Job"}</span>
                  <span className="min-w-0 break-words">{str(j.title)}</span>
                  <span className="ml-auto text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B] capitalize">{str(j.status).replace(/_/g, " ")}</span>
                  {j.createdAt ? <span className="text-[11px] text-[#71717A]">{formatDate(j.createdAt)}</span> : null}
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
              {canCreateBill && (
                <button type="button" disabled={busy !== null || savedRetention <= 0 || !retentionBilledStage} className={btnPrimary}
                  title={savedRetention <= 0 ? "Save the retention amount first" : !retentionBilledStage ? "Retention is billed after the final bill (Completion & Audit)" : undefined}
                  onClick={() => {
                    if (num(retention.retentionAmount) !== savedRetention) {
                      toast("Retention amount was edited but not saved — save it first so the billed amount matches the record.", "error");
                      return;
                    }
                    if (defectEnd && defectEnd > todayPkt) {
                      const reason = window.prompt(`Defect period ends ${defectEnd}. Reason for billing retention early (required):`, "");
                      if (reason === null) return;
                      if (!reason.trim()) { toast("A reason is required for early retention billing.", "error"); return; }
                      void billRetentionNow(true, reason.trim());
                      return;
                    }
                    if (!window.confirm(`Bill retention of ${formatCurrency(savedRetention)} now? This prepares and posts the retention invoice in one step. If retention was already billed, the server will refuse.`)) return;
                    void billRetentionNow(false, "");
                  }}>
                  <HandCoins className="w-3.5 h-3.5" /> Bill retention release
                </button>
              )}
              {!retentionBilledStage && savedRetention > 0 && (
                <p className="text-[11px] font-semibold text-amber-700">Retention ({formatCurrency(savedRetention)}) unlocks after the final bill{defectEnd ? `; defect period ends ${defectEnd}` : ""}.</p>
              )}
            </div>
          </div>
        </section>

        {/* ------------------------------------------------ stage history */}
        <section className={cardCls}>
          <h4 className="text-xs font-bold text-[#18181B]">Stage History</h4>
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
                      <div className="text-[11px] text-[#71717A]">
                        {ev?.actor ? `${str(ev.actor)} · ` : ""}{ev?.createdAt ? formatDateTime(ev.createdAt) : ""}
                        {ev?.notes ? ` — ${str(ev.notes)}` : ""}
                      </div>
                    </div>
                  </li>
                ))}
            </ol>
          )}
        </section>
      </div>
    </div>
  );
}
