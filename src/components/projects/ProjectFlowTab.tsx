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
import React, { useCallback, useEffect, useMemo, useState } from "react";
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
const isoDay = (v: unknown): string => {
  const s = str(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : "";
};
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
  switch (stage) {
    case "inquiry":
      return 1;
    case "boq":
      return revisions.length > 0 ? 3 : 2;
    case "drawings":
      return 4;
    case "assigned":
      return hasContract && (flowProject?.clientPoNumber || flowProject?.workOrderRef) ? 6 : 5;
    case "in_execution":
      return 10;
    case "work_completed":
      return 11;
    case "audit":
      return 12;
    case "billed":
      return 13;
    case "closed":
      return 14;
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
  const canCreateBill = canManage; // retention/progress billing is manage-only; auditor final bill lives in Completion & Audit
  const empId = activeUser?.linkedEmployee?.id;
  const canManagePmAm = canManage || (!!empId && (empId === (project as any)?.managerId || empId === (project as any)?.assistantManagerId));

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
  const [award, setAward] = useState({ clientPoNumber: "", workOrderRef: "", advanceAmount: "", advanceReceivedAt: "" });
  const [roles, setRoles] = useState({ pmId: "", assistantManagerId: "", supervisorId: "" });
  const [budget, setBudget] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState({ rating: 0, notes: "" });
  const [warranty, setWarranty] = useState({ title: "", description: "" });
  const [retention, setRetention] = useState({ retentionAmount: "", defectPeriodEnd: "", warrantyUntil: "" });

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/projects/flow?projectId=${encodeURIComponent(projectId)}`);
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error || raw?.message || "Failed to load project flow.");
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
      setAward({
        clientPoNumber: str(p.clientPoNumber),
        workOrderRef: str(p.workOrderRef),
        advanceAmount: p.advanceAmount ? String(p.advanceAmount) : "",
        advanceReceivedAt: isoDay(p.advanceReceivedAt),
      });
      setRoles({
        pmId: str(p.managerId ?? p.pmId),
        assistantManagerId: str(p.assistantManagerId),
        supervisorId: str(p.supervisorId),
      });
      const heads: AnyRecord[] = Array.isArray(data?.budgetHeads) ? data.budgetHeads : [];
      const next: Record<string, string> = {};
      BUDGET_HEADS.forEach(({ head }) => {
        const row = heads.find((h) => str(h?.head) === head);
        next[head] = row && num(row.amount) ? String(row.amount) : "";
      });
      setBudget(next);
      setFeedback({ rating: num(p.feedbackRating), notes: str(p.feedbackNotes) });
      setRetention({
        retentionAmount: p.retentionAmount ? String(p.retentionAmount) : "",
        defectPeriodEnd: isoDay(p.defectPeriodEnd),
        warrantyUntil: isoDay(p.warrantyUntil),
      });
    } catch (e: any) {
      setError(e?.message || "Failed to load project flow.");
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load]);

  // Staff list for role selects (same source as ProjectTeamTab).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/hrm/employees");
        if (!res.ok) throw new Error("unavailable");
        const data = await res.json();
        const list = Array.isArray(data) ? data : data?.employees;
        if (!Array.isArray(list) || list.length === 0) throw new Error("empty");
        if (!cancelled) {
          setEmployees(
            list
              .filter((e: any) => e && e.id)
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

  const post = useCallback(
    async (action: string, payload: AnyRecord, successMsg: string) => {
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
    [projectId, load, onRefresh, toast]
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

  const staffOptions = useMemo(() => {
    const map = new Map<string, { id: string; name: string; designation?: string }>();
    employees.forEach((e) => map.set(e.id, e));
    fallbackEmployees.forEach((e) => {
      if (!map.has(e.id)) map.set(e.id, e);
    });
    [roles.pmId, roles.assistantManagerId, roles.supervisorId].forEach((id) => {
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

  if (error && !flow) {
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

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start min-w-0 max-w-full">
        {/* ------------------------------------------------ inquiry + survey */}
        <section className={cardCls}>
          <h4 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <MapPin className="w-4 h-4 text-[#0D7A5F]" /> 1 · Inquiry &amp; Site Survey
          </h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Site address</label>
              <input className={inputCls} value={inquiry.siteAddress} disabled={!canManage}
                onChange={(e) => setInquiry({ ...inquiry, siteAddress: e.target.value })}
                placeholder="Site / building / area" />
            </div>
            <div>
              <label className={labelCls}>Contact person</label>
              <input className={inputCls} value={inquiry.contactName} disabled={!canManage}
                onChange={(e) => setInquiry({ ...inquiry, contactName: e.target.value })} placeholder="Client contact name" />
            </div>
            <div>
              <label className={labelCls}>Contact phone</label>
              <input className={inputCls} value={inquiry.contactPhone} disabled={!canManage}
                onChange={(e) => setInquiry({ ...inquiry, contactPhone: e.target.value })} placeholder="03xx-xxxxxxx" />
            </div>
            <div>
              <label className={labelCls}>Survey date (DD/MM/YYYY)</label>
              <DateField className={inputCls} value={inquiry.surveyDate} disabled={!canManage}
                onChange={(e) => setInquiry({ ...inquiry, surveyDate: e.target.value })} />
            </div>
            <div className="sm:col-span-2">
              <label className={labelCls}>Scope of work</label>
              <textarea rows={2} className={cn(inputCls, "h-auto py-2")} value={inquiry.scope} disabled={!canManage}
                onChange={(e) => setInquiry({ ...inquiry, scope: e.target.value })}
                placeholder="What the client asked for…" />
            </div>
            <div className="sm:col-span-2">
              <label className={labelCls}>Survey notes</label>
              <textarea rows={2} className={cn(inputCls, "h-auto py-2")} value={inquiry.surveyNotes} disabled={!canManage}
                onChange={(e) => setInquiry({ ...inquiry, surveyNotes: e.target.value })}
                placeholder="Measurements, power, access…" />
            </div>
          </div>
          {canManage && (
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy !== null} className={btnPrimary}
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
              disabled={!canManage || busy !== null}
              onChange={(e) =>
                post("set_drawings_required", { drawingsRequired: e.target.checked },
                  e.target.checked ? "Drawings step enabled for this project." : "Drawings step skipped for this project.")
              }
            />
            <span className="text-xs text-[#52525B]">
              <strong className="text-[#18181B]">Drawings required</strong> — shop drawings (layout, piping, ducting,
              drain, electrical) go for client approval before award. Off = go straight from BOQ approval to assignment.
            </span>
          </label>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1 border-t border-[#F4F4F5]">
            <div>
              <label className={labelCls}>Client PO number</label>
              <input className={inputCls} value={award.clientPoNumber} disabled={!canManage}
                onChange={(e) => setAward({ ...award, clientPoNumber: e.target.value })} placeholder="PO-…" />
            </div>
            <div>
              <label className={labelCls}>Work order ref</label>
              <input className={inputCls} value={award.workOrderRef} disabled={!canManage}
                onChange={(e) => setAward({ ...award, workOrderRef: e.target.value })} placeholder="WO-…" />
            </div>
            <div>
              <label className={labelCls}>Advance amount (PKR)</label>
              <input type="number" min="0" step="any" className={inputCls} value={award.advanceAmount} disabled={!canManage}
                onChange={(e) => setAward({ ...award, advanceAmount: e.target.value })} placeholder="0" />
            </div>
            <div>
              <label className={labelCls}>Advance received (DD/MM/YYYY)</label>
              <DateField className={inputCls} value={award.advanceReceivedAt} disabled={!canManage}
                onChange={(e) => setAward({ ...award, advanceReceivedAt: e.target.value })} />
            </div>
          </div>
          {!hasContract && (
            <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 flex gap-1.5">
              <Lock className="w-3.5 h-3.5 shrink-0 mt-px" />
              Award is gated: a client-approved contract BOQ revision must exist first (BOQ Revisions tab).
            </p>
          )}
          {canManage && (
            <button type="button" disabled={busy !== null || !hasContract} className={btnPrimary}
              title={!hasContract ? "Needs a contract BOQ revision first" : undefined}
              onClick={() =>
                post("award_project", {
                  clientPoNumber: award.clientPoNumber || null,
                  workOrderRef: award.workOrderRef || null,
                  advanceAmount: num(award.advanceAmount),
                  advanceReceivedAt: award.advanceReceivedAt || null,
                }, "Project awarded and assigned.")
              }>
              <FileSignature className="w-3.5 h-3.5" /> Record award (PO / work order + advance)
            </button>
          )}
        </section>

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
                    disabled={!canAssign}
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
            The team works under him (Team &amp; PM tab).
          </p>
          {canAssign && (
            <button type="button" disabled={busy !== null} className={btnPrimary}
              onClick={() =>
                post("assign_roles", {
                  pmId: roles.pmId || null,
                  managerId: roles.pmId || null,
                  assistantManagerId: roles.assistantManagerId || null,
                  supervisorId: roles.supervisorId || null,
                }, "Project roles assigned.")
              }>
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
                  disabled={!canManage} placeholder="0"
                  onChange={(e) => setBudget({ ...budget, [head]: e.target.value })} />
                <span className="w-28 shrink-0 text-right text-[11px] text-[#71717A]">
                  {contractValue > 0 ? `${((num(budget[head]) / contractValue) * 100).toFixed(1)}% of contract` : ""}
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
          </p>
          <div className="flex flex-wrap gap-2">
            {canManage && (
              <button type="button" disabled={busy !== null || budgetTotal <= 0} className={btnPrimary}
                onClick={() => {
                  const heads = BUDGET_HEADS.map(({ head }) => ({ head, amount: num(budget[head]) }));
                  post("save_budget", { heads, budgetHeads: heads }, "Budget heads saved.");
                }}>
                Save budget
              </button>
            )}
            {canApproveBudget && budgetStatus !== "approved" && (
              <button type="button" disabled={busy !== null || budgetStatus === "none"} className={btnGhost}
                title={budgetStatus === "none" ? "Save a budget first" : undefined}
                onClick={() => post("approve_budget", {}, "Budget approved.")}>
                <BadgeCheck className="w-3.5 h-3.5 text-[#0D7A5F]" /> Approve budget (Manager)
              </button>
            )}
          </div>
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
                <button key={n} type="button" disabled={!canManagePmAm} aria-label={`${n} star${n > 1 ? "s" : ""}`}
                  onClick={() => setFeedback({ ...feedback, rating: n })}
                  className="p-0.5 disabled:cursor-not-allowed">
                  <Star className={cn("w-5 h-5", n <= feedback.rating ? "fill-amber-400 text-amber-400" : "text-[#D4D4D8]")} />
                </button>
              ))}
              {flowProject.feedbackAt && (
                <span className="ml-2 text-[11px] text-[#71717A]">Recorded {formatDate(flowProject.feedbackAt)}</span>
              )}
            </div>
            <textarea rows={2} className={cn(inputCls, "h-auto py-2 mt-2")} value={feedback.notes} disabled={!canManagePmAm}
              onChange={(e) => setFeedback({ ...feedback, notes: e.target.value })}
              placeholder="What the client said at completion…" />
            {canManagePmAm && (
              <button type="button" disabled={busy !== null || feedback.rating === 0} className={cn(btnPrimary, "mt-2")}
                onClick={() => post("record_feedback", { rating: feedback.rating, feedbackRating: feedback.rating, notes: feedback.notes, feedbackNotes: feedback.notes }, "Client feedback recorded.")}>
                Record feedback
              </button>
            )}
          </div>

          <div className="pt-3 border-t border-[#F4F4F5] space-y-2">
            <label className={labelCls}>Warranty complaint (creates a linked Complain job)</label>
            <input className={inputCls} value={warranty.title} disabled={!canManagePmAm}
              onChange={(e) => setWarranty({ ...warranty, title: e.target.value })}
              placeholder="e.g. AC not cooling — warranty visit" />
            <textarea rows={2} className={cn(inputCls, "h-auto py-2")} value={warranty.description} disabled={!canManagePmAm}
              onChange={(e) => setWarranty({ ...warranty, description: e.target.value })}
              placeholder="Complaint details…" />
            {canManagePmAm && (
              <button type="button" disabled={busy !== null || !warranty.title.trim()} className={btnGhost}
                onClick={async () => {
                  const done = await post("create_warranty_job", { title: warranty.title.trim(), description: warranty.description }, "Warranty job created and linked to this project.");
                  if (done) setWarranty({ title: "", description: "" });
                }}>
                <Wrench className="w-3.5 h-3.5" /> Create warranty job
              </button>
            )}
          </div>

          <div className="pt-3 border-t border-[#F4F4F5] space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className={labelCls}>Retention held (PKR)</label>
                <input type="number" min="0" step="any" className={inputCls} value={retention.retentionAmount} disabled={!canManage}
                  onChange={(e) => setRetention({ ...retention, retentionAmount: e.target.value })} placeholder="0" />
              </div>
              <div>
                <label className={labelCls}>Defect period ends</label>
                <DateField className={inputCls} value={retention.defectPeriodEnd} disabled={!canManage}
                  onChange={(e) => setRetention({ ...retention, defectPeriodEnd: e.target.value })} />
              </div>
              <div>
                <label className={labelCls}>Warranty until</label>
                <DateField className={inputCls} value={retention.warrantyUntil} disabled={!canManage}
                  onChange={(e) => setRetention({ ...retention, warrantyUntil: e.target.value })} />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {canManage && (
                <button type="button" disabled={busy !== null} className={btnGhost}
                  onClick={() =>
                    post("update_inquiry", {
                      retentionAmount: num(retention.retentionAmount),
                      defectPeriodEnd: retention.defectPeriodEnd || null,
                      warrantyUntil: retention.warrantyUntil || null,
                    }, "Retention / warranty dates saved.")
                  }>
                  Save retention &amp; warranty
                </button>
              )}
              {canCreateBill && (
                <button type="button" disabled={busy !== null || num(retention.retentionAmount) <= 0} className={btnPrimary}
                  title={num(retention.retentionAmount) <= 0 ? "Enter the retention amount first" : undefined}
                  onClick={() => post("retention_bill", { amount: num(retention.retentionAmount), retentionAmount: num(retention.retentionAmount) }, "Retention bill created.")}>
                  <HandCoins className="w-3.5 h-3.5" /> Bill retention release
                </button>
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
