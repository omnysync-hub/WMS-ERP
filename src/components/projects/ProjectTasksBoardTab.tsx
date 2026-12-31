"use client";

/**
 * ProjectTasksBoardTab — grouped BOQ tasks -> supervisor + team accept,
 * PM dashboard (module 05, 2026-12-24 client meeting).
 *
 * PM groups BOQ lines into a task (qty slice per line), dispatches it to
 * the project supervisor + team; each person accepts in Field Companion
 * (mobile task_accept). This board is the PM's control surface: grouped
 * lines with BOQ qty roll-up, acceptance roster with pending ageing,
 * overdue / awaiting-verification exceptions, plus a cross-project
 * dashboard (pending acceptance, supervisor workload).
 *
 * Data: GET/POST /api/projects/tasks (see that route for gates).
 * Integrator wiring: render inside the existing Tasks section of
 * ProjectsWorkspace (above the legacy milestone list) with
 * projectId + boqItems + onRefresh + showToast.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Clock,
  ListTodo,
  Plus,
  Send,
  ShieldCheck,
  Users,
  X,
} from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { Dot, Initials, look, Ring, Split, type Tone } from "@/components/ui/Look";
import RowMenu from "@/components/ui/RowMenu";
import DateField from "@/components/ui/DateField";
import { useRole } from "@/contexts/RoleContext";
import { askConfirm } from "@/lib/dialog";

export interface TasksBoardBoqItem {
  id: string;
  itemCode?: string | null;
  description?: string | null;
  unit?: string | null;
  category?: string | null;
  plannedQty?: number | null;
  completedQty?: number | null;
  version?: number | null;
  changeOrderRef?: string | null;
}

interface Props {
  projectId: string;
  boqItems?: TasksBoardBoqItem[];
  /** Site team of the project, to pick who works on a task. */
  team?: Array<{ employeeId: string; name: string }>;
  permissions?: Partial<Record<string, boolean>>;
  isProjectManager?: boolean;
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

const inputCls =
  "h-10 px-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-10 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-9 px-3 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-sm font-medium text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

const STATUS_META: Record<string, { label: string; cls: string }> = {
  Created: { label: "Not sent yet", cls: "bg-[#F4F4F5] text-[#52525B]" },
  Assigned: { label: "Waiting to be accepted", cls: "bg-amber-100 text-amber-800" },
  Accepted: { label: "Accepted", cls: "bg-sky-100 text-sky-800" },
  InProgress: { label: "In progress", cls: "bg-indigo-100 text-indigo-800" },
  Completed: { label: "Done, needs checking", cls: "bg-violet-100 text-violet-800" },
  Verified: { label: "Checked", cls: "bg-emerald-100 text-emerald-800" },
  Cancelled: { label: "Cancelled", cls: "bg-rose-100 text-rose-700" },
};

const TASK_TONE: Record<string, Tone> = { Assigned: "amber", Accepted: "blue", InProgress: "blue", Completed: "violet", Verified: "green", Cancelled: "red" };

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

const labelCls = "block text-xs font-medium text-[#52525B] mb-1.5";

/** Working span in calendar days, both ends counted. 0 when either date is missing. */
function daysBetween(start?: string | null, end?: string | null): number {
  if (!start || !end) return 0;
  const days = Math.round((new Date(end).getTime() - new Date(start).getTime()) / 86400000) + 1;
  return days > 0 ? days : 0;
}

function BudgetForm({ task, busy, onSave, onCancel }: {
  task: any;
  busy: boolean;
  onSave: (values: { labourBudget: string; materialBudget: string }) => void;
  onCancel: () => void;
}) {
  const [labourBudget, setLabour] = useState(String(num(task.labourBudget) || ""));
  const [materialBudget, setMaterial] = useState(String(num(task.materialBudget) || ""));
  return (
    <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); onSave({ labourBudget, materialBudget }); }}>
      <label><span className={labelCls}>Labour (PKR)</span><input autoFocus type="number" min="0" step="any" value={labourBudget} onChange={(e) => setLabour(e.target.value)} className={cn(inputCls, "w-36 text-right tabular-nums")} /></label>
      <label><span className={labelCls}>Material (PKR)</span><input type="number" min="0" step="any" value={materialBudget} onChange={(e) => setMaterial(e.target.value)} className={cn(inputCls, "w-36 text-right tabular-nums")} /></label>
      <button type="submit" disabled={busy} className={btnPrimary}>Save</button>
      <button type="button" onClick={onCancel} className={cn(btnGhost, "h-10")}>Cancel</button>
    </form>
  );
}

export default function ProjectTasksBoardTab({
  projectId,
  boqItems = [],
  team = [],
  permissions,
  isProjectManager,
  onRefresh,
  showToast,
}: Props) {
  const { hasPermission } = useRole();
  const can = useCallback(
    (key: string) =>
      permissions && key in permissions ? Boolean(permissions[key]) : hasPermission(key),
    [permissions, hasPermission]
  );

  const [board, setBoard] = useState<any>(null);
  const [dashboard, setDashboard] = useState<any>(null);
  const [showDashboard, setShowDashboard] = useState(false);
  const [suggestions, setSuggestions] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [teamQuery, setTeamQuery] = useState("");
  const [boqQuery, setBoqQuery] = useState("");
  const matches = (query: string, text: string) => query.toLowerCase().split(/\s+/).every((w) => text.toLowerCase().includes(w));

  // Create grouped task form
  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState("normal");
  const [startDate, setStartDate] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [labourBudget, setLabourBudget] = useState("");
  const [materialBudget, setMaterialBudget] = useState("");
  const [people, setPeople] = useState<string[] | null>(null); // null = whole site team
  const [budgetFor, setBudgetFor] = useState<string | null>(null);
  const [dispatchNow, setDispatchNow] = useState(true);
  const [selected, setSelected] = useState<Record<string, string>>({}); // boqItemId -> qtySlice text ("" = full balance)

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      setLoading(true);
      setLoadError(null);
      // Sequential on purpose (pass2-07 P3-1): fetching suggest in
      // parallel doubled the 403 console spam for approver-visible
      // projects the viewer cannot task-access. Board first; suggest
      // only when the board actually loaded with access.
      const boardRes = await fetch(`/api/projects/tasks?projectId=${encodeURIComponent(projectId)}`);
      const boardData = await boardRes.json().catch(() => ({}));
      if (!boardRes.ok) throw new Error(boardData.error || "Could not load project tasks.");
      if (seq !== loadSeq.current) return;
      setBoard(boardData);
      if (boardData.accessDenied) {
        setSuggestions([]);
        return;
      }
      const suggestRes = await fetch(`/api/projects/tasks?projectId=${encodeURIComponent(projectId)}&view=suggest`);
      const suggestData = await suggestRes.json().catch(() => ({}));
      if (seq !== loadSeq.current) return;
      setSuggestions(suggestRes.ok && Array.isArray(suggestData.suggestions) ? suggestData.suggestions : []);
    } catch (e: any) {
      if (seq !== loadSeq.current) return;
      setLoadError(e.message || "Could not load project tasks.");
      setBoard(null);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [projectId]);

  const loadDashboard = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/tasks?view=dashboard`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not load PM dashboard.");
      setDashboard(data);
    } catch (e: any) {
      showToast(e.message || "Could not load PM dashboard.", "error");
    }
  }, [showToast]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (showDashboard) loadDashboard();
  }, [showDashboard, loadDashboard]);

  const accessDenied = board?.accessDenied === true;
  const canWrite = !accessDenied && (board?.canWrite === true || can("projects.tasks") || isProjectManager === true);
  const canBudget = board?.canBudget === true;
  const tasks: any[] = Array.isArray(board?.tasks) ? board.tasks : [];
  const summary = board?.summary || {};
  const visibleTasks = useMemo(
    () => (statusFilter === "ALL" ? tasks : tasks.filter((t) => t.status === statusFilter)),
    [tasks, statusFilter]
  );

  // Ungrouped balance per BOQ line, from suggestions (server truth).
  const ungroupedByBoq = useMemo(() => {
    const map = new Map<string, number>();
    for (const group of suggestions) {
      for (const line of group.lines || []) map.set(line.boqItemId, num(line.ungroupedQty));
    }
    return map;
  }, [suggestions]);

  const contractBoq = useMemo(
    () => boqItems.filter((b) => !(Number(b.version) === 0 && b.changeOrderRef)),
    [boqItems]
  );

  async function postTask(action: string, extra: Record<string, any>, successMsg: string) {
    if (busy) return false;
    try {
      setBusy(true);
      const res = await fetch("/api/projects/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...extra }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Action failed.");
      showToast(successMsg, "success");
      await load();
      if (showDashboard) await loadDashboard();
      onRefresh();
      return true;
    } catch (e: any) {
      showToast(e.message || "Action failed.", "error");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function createGroupedTask() {
    const boqLines = Object.entries(selected).map(([boqItemId, qty]) => ({
      boqItemId,
      ...(qty.trim() ? { qtySlice: Number(qty) } : {}),
    }));
    if (!title.trim()) return showToast("Name the task first.", "error");
    if (!boqLines.length) return showToast("Tick at least one BOQ item for this task.", "error");
    const ok = await postTask(
      "create_grouped_task",
      {
        projectId,
        title: title.trim(),
        description: description.trim() || undefined,
        priority,
        startDate: startDate || undefined,
        dueDate: dueDate || undefined,
        ...(canBudget ? { labourBudget, materialBudget } : {}),
        ...(people && dispatchNow ? { teamEmployeeIds: people } : {}),
        boqLines,
        dispatch: dispatchNow,
      },
      dispatchNow
        ? "Task sent. The supervisor and team can accept it in the app."
        : "Task saved. Send it when the team should start."
    );
    if (ok) {
      setShowCreate(false);
      setTitle("");
      setDescription("");
      setSelected({});
      setStartDate("");
      setDueDate("");
      setLabourBudget("");
      setMaterialBudget("");
      setPeople(null);
    }
  }

  function applySuggestion(group: any) {
    setTitle(group.suggestedTitle || "");
    const next: Record<string, string> = {};
    for (const line of group.lines || []) next[line.boqItemId] = "";
    setSelected(next);
    setShowCreate(true);
  }

  // Only what needs someone's attention.
  const alerts = [
    [num(summary.supervisorPending), "waiting for the supervisor to accept"],
    [num(summary.overdue), "overdue"],
    [num(summary.awaitingVerification), "done and waiting to be checked"],
    [num(summary.issuesOpen), "with a problem reported from site"],
  ].filter(([n]) => Number(n) > 0);
  const budgeted = tasks.filter((t) => t.status !== "Cancelled");
  const budgetTotal = budgeted.reduce((s, t) => s + num(t.labourBudget) + num(t.materialBudget), 0);

  return (
    <div className="min-w-0 max-w-full space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-[#18181B]">Tasks</h2>
          <p className="text-sm text-[#63636B] mt-0.5">
            {canBudget && budgetTotal > 0 ? `Budgeted so far: ${formatCurrency(budgetTotal)}` : "Give BOQ items to the team with days and a budget."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 lg:shrink-0">
          {!accessDenied && tasks.length > 0 && (
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className={cn(inputCls, "w-44 h-10")}
            aria-label="Filter tasks by status"
          >
            <option value="ALL">All tasks</option>
            {Object.entries(STATUS_META).map(([key, meta]) => (
              <option key={key} value={key}>{meta.label}</option>
            ))}
          </select>
          )}
          {!accessDenied && (
            <button
              type="button"
              className={cn(btnGhost, showDashboard && "border-[#0D7A5F] text-[#0D7A5F]")}
              onClick={() => setShowDashboard((v) => !v)}
            >
              <Users className="w-3.5 h-3.5" /> All projects
            </button>
          )}
          {canWrite && !showCreate && (
            <button type="button" className={btnPrimary} onClick={() => setShowCreate((v) => !v)}>
              <Plus className="w-4 h-4" /> New task
            </button>
          )}
        </div>
      </div>

      {loadError && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 inline-flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {loadError}
        </div>
      )}

      {accessDenied && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex items-start gap-2" role="status">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{board?.message || "Grouped tasks are only visible to the project team (PM/AM/supervisor/team). Ask the PM to add you to the team if you need task access."}</span>
        </div>
      )}

      {!loadError && !accessDenied && (
        alerts.length > 0 && (
          <p className="text-sm text-amber-800">
            {alerts.map(([n, text]) => `${n} ${text}`).join(", ")}.
          </p>
        )
      )}

      {showDashboard && dashboard && (
        <div className="rounded-[14px] border border-[#E9EAEE] bg-white overflow-hidden">
          <div className="px-4 py-2.5 bg-[#FAFAFA] border-b border-[#E4E4E7] text-xs font-bold text-[#18181B]">
            PM Dashboard — all projects: {num(dashboard.summary?.openTasks)} open tasks,{" "}
            {num(dashboard.summary?.pendingAcceptance)} pending acceptance
            ({num(dashboard.summary?.pendingOver2Days)} waiting 2+ days),{" "}
            {num(dashboard.summary?.overdue)} overdue,{" "}
            {num(dashboard.summary?.awaitingVerification)} awaiting verification,{" "}
            {num(dashboard.summary?.notDispatched)} not dispatched
          </div>
          <div className="grid md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[#E4E4E7]">
            <div className="p-4">
              <h4 className="text-sm font-semibold text-[#52525B] mb-2">
                Pending acceptance (oldest first)
              </h4>
              {(dashboard.pendingAcceptance || []).length === 0 ? (
                <p className="text-xs text-[#71717A]">Everyone dispatched has accepted.</p>
              ) : (
                <ul className="space-y-1.5">
                  {dashboard.pendingAcceptance.slice(0, 15).map((p: any, i: number) => (
                    <li key={`${p.taskId}-${p.employeeId}-${i}`} className="text-xs text-[#3F3F46] flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate">
                        <span className="font-semibold">{p.name}</span> ({p.role}) — {p.taskTitle}
                        <span className="text-[#A1A1AA]"> · {p.projectNumber || p.projectName}</span>
                      </span>
                      <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold",
                        p.daysPending >= 2 ? "bg-rose-100 text-rose-800" : "bg-amber-100 text-amber-800")}>
                        {p.daysPending}d pending
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="p-4">
              <h4 className="text-sm font-semibold text-[#52525B] mb-2">
                Supervisor workload
              </h4>
              {(dashboard.supervisorWorkload || []).length === 0 ? (
                <p className="text-xs text-[#71717A]">No dispatched tasks yet.</p>
              ) : (
                <ul className="space-y-1.5">
                  {dashboard.supervisorWorkload.map((s: any) => (
                    <li key={s.employeeId} className="text-xs text-[#3F3F46] flex items-center justify-between gap-2">
                      <span className="font-semibold truncate">{s.name}</span>
                      <span className="text-[#71717A] shrink-0">
                        {s.openTasks} open · {s.inProgress} in progress · {s.pendingAcceptance} to accept · {s.overdue} overdue
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {canWrite && suggestions.length > 0 && !showCreate && (
        <div className="flex flex-wrap items-center gap-3 rounded-[14px] border border-[#F2E1B8] bg-[#FFF9EC] px-5 py-3">
          <ListTodo className="h-[18px] w-[18px] shrink-0 text-[#8A5200]" aria-hidden />
          <p className="min-w-0 flex-1 text-sm font-medium text-[#18181B]">
            {suggestions.reduce((n, g) => n + g.lines.length, 0)} BOQ {suggestions.reduce((n, g) => n + g.lines.length, 0) === 1 ? "item has" : "items have"} no task yet
          </p>
          {suggestions.map((group) => (
            <button key={group.category} type="button" className={look.btn} onClick={() => applySuggestion(group)}>
              {group.suggestedTitle} ({group.lines.length})
            </button>
          ))}
        </div>
      )}

      {canWrite && showCreate && (
        <div className={cn(look.panel, "p-5 space-y-4")}>
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <label className="sm:col-span-2">
              <span className={labelCls}>Task name</span>
              <input autoFocus className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <div>
              <span className={labelCls}>Start</span>
              <DateField value={startDate} onChange={(e: any) => setStartDate(e.target.value)} className={inputCls} aria-label="Start date" />
            </div>
            <div>
              <span className={labelCls}>Finish{daysBetween(startDate, dueDate) ? ` (${daysBetween(startDate, dueDate)} days)` : ""}</span>
              <DateField value={dueDate} onChange={(e: any) => setDueDate(e.target.value)} className={inputCls} aria-label="Finish date" />
            </div>
            {canBudget && (
              <>
                <label>
                  <span className={labelCls}>Labour budget (PKR)</span>
                  <input className={cn(inputCls, "text-right tabular-nums")} type="number" min="0" step="any" value={labourBudget} onChange={(e) => setLabourBudget(e.target.value)} />
                </label>
                <label>
                  <span className={labelCls}>Material budget (PKR)</span>
                  <input className={cn(inputCls, "text-right tabular-nums")} type="number" min="0" step="any" value={materialBudget} onChange={(e) => setMaterialBudget(e.target.value)} />
                </label>
                <div>
                  <span className={labelCls}>Total budget</span>
                  <p className="h-10 flex items-center text-sm font-bold tabular-nums">{formatCurrency(num(labourBudget) + num(materialBudget))}</p>
                </div>
              </>
            )}
            <label>
              <span className={labelCls}>Priority</span>
              <select className={inputCls} value={priority} onChange={(e) => setPriority(e.target.value)}>
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
                <option value="critical">Critical</option>
              </select>
            </label>
            <label className="sm:col-span-2 lg:col-span-4">
              <span className={labelCls}>Instructions for the site (optional)</span>
              <input className={inputCls} value={description} onChange={(e) => setDescription(e.target.value)} />
            </label>
          </div>
          {team.length > 0 && (
            <fieldset>
              <legend className={labelCls}>Team (the supervisor is always included)</legend>
              {team.length > 6 && (
                <input type="search" className={cn(inputCls, "sm:max-w-72 mb-2")} value={teamQuery} onChange={(e) => setTeamQuery(e.target.value)} placeholder="Search people" aria-label="Search people" />
              )}
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {team.filter((m) => matches(teamQuery, m.name)).map((m) => {
                  const chosen = people ?? team.map((x) => x.employeeId);
                  const on = chosen.includes(m.employeeId);
                  return (
                    <label key={m.employeeId} className="inline-flex items-center gap-2 text-sm cursor-pointer">
                      <input type="checkbox" checked={on} className="h-4 w-4 accent-[#0D7A5F]"
                        onChange={() => setPeople(on ? chosen.filter((id) => id !== m.employeeId) : [...chosen, m.employeeId])} />
                      {m.name}
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}
          <p className={cn(labelCls, "mb-0")}>BOQ items in this task{Object.keys(selected).length > 0 ? ` (${Object.keys(selected).length} chosen)` : ""}</p>
          {contractBoq.length > 5 && (
            <input type="search" className={cn(inputCls, "sm:max-w-72")} value={boqQuery} onChange={(e) => setBoqQuery(e.target.value)} placeholder="Search BOQ items" aria-label="Search BOQ items" />
          )}
          <div className="max-h-64 overflow-auto rounded-lg border border-[#E4E4E7] bg-white divide-y divide-[#F4F4F5]">
            {contractBoq.length === 0 && (
              <p className="p-3 text-xs text-[#71717A]">This project has no approved BOQ items yet. Approve the BOQ first.</p>
            )}
            {contractBoq.filter((b) => matches(boqQuery, `${b.itemCode || ""} ${b.description || ""}`)).map((b) => {
              const ungrouped = ungroupedByBoq.get(b.id);
              const checked = b.id in selected;
              return (
                <label key={b.id} className="flex items-center gap-3 px-3 py-2.5 text-sm hover:bg-[#FAFAFA] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={ungrouped !== undefined && ungrouped <= 0}
                    onChange={(e) =>
                      setSelected((prev) => {
                        const next = { ...prev };
                        if (e.target.checked) next[b.id] = "";
                        else delete next[b.id];
                        return next;
                      })
                    }
                    className="accent-[#0D7A5F]"
                  />
                  <span className="font-bold text-[#18181B] shrink-0">{b.itemCode || "BOQ"}</span>
                  <span className="min-w-0 flex-1 truncate text-[#3F3F46]">{b.description}</span>
                  <span className="shrink-0 text-[#71717A]">
                    {ungrouped === undefined ? num(b.plannedQty) : ungrouped > 0 ? ungrouped : "all given"} {ungrouped !== undefined && ungrouped <= 0 ? "" : b.unit || ""}
                  </span>
                  {checked && (
                    <input
                      className="h-8 w-24 px-2 text-sm border border-[#D4D4D8] rounded-md focus:outline-none focus:ring-2 focus:ring-[#0D7A5F]"
                      type="number"
                      min="0"
                      step="any"
                      placeholder="All"
                      value={selected[b.id]}
                      onClick={(e) => e.preventDefault()}
                      onChange={(e) => setSelected((prev) => ({ ...prev, [b.id]: e.target.value }))}
                      aria-label={`Quantity for ${b.itemCode || "BOQ line"}`}
                    />
                  )}
                </label>
              );
            })}
          </div>
          <label className="flex items-center gap-2 text-sm text-[#3F3F46] cursor-pointer">
            <input type="checkbox" checked={dispatchNow} onChange={(e) => setDispatchNow(e.target.checked)} className="accent-[#0D7A5F]" />
            Send it to the supervisor and team now
          </label>
          <div className="flex gap-2">
            <button type="button" className={btnPrimary} disabled={busy} onClick={createGroupedTask}>
              {busy ? "Saving…" : dispatchNow ? "Create and send" : "Create task"}
            </button>
            <button type="button" className={cn(btnGhost, "h-10")} onClick={() => setShowCreate(false)}>Cancel</button>
          </div>
        </div>
      )}

      {!accessDenied && (
      <div className="space-y-4">
        {loading && tasks.length === 0 ? (
          <p className="py-10 text-center text-xs text-[#71717A]">Loading tasks…</p>
        ) : visibleTasks.length === 0 ? (
          <div className={cn(look.panel, "py-10 text-center text-sm text-[#63636B]")}>
            <ListTodo className="w-8 h-8 text-[#A1A1AA] mx-auto mb-2 opacity-50" />
            <p className="font-semibold text-[#18181B]">No tasks{statusFilter !== "ALL" ? " with this status" : " yet"}</p>
            <p className="mt-0.5">
              {canWrite
                ? "Press New task to give BOQ items to the team."
                : "Tasks from the project manager appear here."}
            </p>
          </div>
        ) : (
          visibleTasks.map((task) => {
            const meta = STATUS_META[task.status] || STATUS_META.Created;
            const progress = task.derivedProgressPercent ?? task.progressPercent ?? 0;
            return (
              <div key={task.id} className={cn(look.panel, "px-5 py-4")}>
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="break-words text-[15px] font-semibold text-[#18181B]">{task.title}</span>
                      <Dot tone={TASK_TONE[task.status] || "grey"}>{meta.label}</Dot>
                      {task.overdue && <Dot tone="red">Overdue</Dot>}
                      {["high", "critical"].includes(task.priority) && <Dot tone="red" className="capitalize">{task.priority} priority</Dot>}
                    </p>
                    {task.description && <p className="mt-1 text-sm text-[#52525B]">{task.description}</p>}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {task.dueDate && (
                      <span className="text-[13px] text-[#63636B]">
                        {task.startDate ? `${formatDate(task.startDate)} to ${formatDate(task.dueDate)}, ${daysBetween(task.startDate, task.dueDate)} ${daysBetween(task.startDate, task.dueDate) === 1 ? "day" : "days"}` : `Finish by ${formatDate(task.dueDate)}`}
                      </span>
                    )}
                  {canWrite && (
                    <div className="flex items-start flex-wrap gap-2 shrink-0">
                      {task.status === "Created" && (
                        <button
                          type="button"
                          className={btnPrimary}
                          disabled={busy}
                          onClick={() => postTask("dispatch_task", { taskId: task.id }, "Task sent. The team can accept it in the app.")}
                        >
                          <Send className="w-3.5 h-3.5" /> Send to team
                        </button>
                      )}
                      {task.status === "Completed" && (
                        <button
                          type="button"
                          className={btnPrimary}
                          disabled={busy}
                          onClick={() => postTask("verify_task", { taskId: task.id }, "Task verified.")}
                        >
                          <ShieldCheck className="w-3.5 h-3.5" /> Checked, all good
                        </button>
                      )}
                      {!["Verified", "Cancelled"].includes(task.status) && (
                        <RowMenu
                          label={`More actions for ${task.title}`}
                          items={[
                            ["Assigned", "Accepted", "InProgress"].includes(task.status) && {
                              label: "Send to new team members",
                              hint: "For people added after it was sent",
                              disabled: busy,
                              onClick: () => { postTask("dispatch_task", { taskId: task.id }, "New team members were added to this task."); },
                            },
                            {
                              label: "Cancel task",
                              danger: true,
                              disabled: busy,
                              onClick: async () => {
                                if ((await askConfirm(`Cancel task "${task.title}"? Its BOQ items can then go into another task.`, { confirmLabel: "Cancel task", danger: true }))) {
                                  postTask("cancel_task", { taskId: task.id }, "Task cancelled.");
                                }
                              },
                            },
                          ]}
                        />
                      )}
                    </div>
                  )}
                  </div>
                </div>

                <div className={cn("mt-3 grid gap-x-8 gap-y-5 sm:grid-cols-[auto_minmax(0,1fr)]", canBudget ? "xl:grid-cols-[auto_minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,1fr)]" : "xl:grid-cols-[auto_minmax(0,1.3fr)_minmax(0,1fr)]")}>
                  <Ring value={Number(progress)} size={76} stroke={9} label="Work done" className={canBudget ? "" : "sm:row-span-2 xl:row-span-1"}>
                    <b className="block text-base font-semibold leading-5 tabular-nums">{progress}%</b>
                    <span className="block text-xs text-[#63636B]">done</span>
                  </Ring>

                  {canBudget && (
                    <div className="min-w-0">
                      <p className={look.sub}>Budget</p>
                      {budgetFor === task.id ? (
                        <BudgetForm
                          task={task}
                          busy={busy}
                          onCancel={() => setBudgetFor(null)}
                          onSave={async (values) => {
                            if (await postTask("set_task_budget", { taskId: task.id, ...values }, "Budget saved.")) setBudgetFor(null);
                          }}
                        />
                      ) : (
                        <>
                          <p className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-lg font-semibold tabular-nums text-[#18181B]">
                            {num(task.labourBudget) + num(task.materialBudget) > 0 ? formatCurrency(num(task.labourBudget) + num(task.materialBudget)) : <span className="text-sm font-normal text-[#63636B]">No budget set</span>}
                            {canWrite && !["Verified", "Cancelled"].includes(task.status) && (
                              <button type="button" onClick={() => setBudgetFor(task.id)} className="text-sm font-medium text-[#0B6B53] hover:underline">
                                {num(task.labourBudget) + num(task.materialBudget) > 0 ? "Change" : "Set budget"}
                              </button>
                            )}
                          </p>
                          {num(task.labourBudget) + num(task.materialBudget) > 0 && (
                            <>
                              <Split className="mt-2 max-w-64" label="Budget split into labour and material" parts={[{ value: num(task.labourBudget), tone: "blue" }, { value: num(task.materialBudget), tone: "green" }]} />
                              <p className="mt-2 flex flex-wrap gap-x-4 tabular-nums">
                                <Dot tone="blue">Labour {num(task.labourBudget).toLocaleString()}</Dot>
                                <Dot tone="green">Material {num(task.materialBudget).toLocaleString()}</Dot>
                              </p>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  <div className="min-w-0 sm:col-start-2 xl:col-start-auto">
                    <p className={look.sub}>BOQ items</p>
                    {task.boqLines.length > 0 ? (
                      <ul className="mt-1 divide-y divide-[#F0F1F4]">
                        {task.boqLines.map((line: any) => (
                          <li key={line.boqItemId} className="flex gap-2.5 py-1.5 text-sm text-[#27272A]">
                            <b className="shrink-0 font-semibold">{line.itemCode}</b>
                            <span className="min-w-0 flex-1 break-words">{line.description}</span>
                            <span className="shrink-0 tabular-nums text-[#52525B]">{line.qtySlice} {line.unit}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-1 text-sm text-[#63636B]">Not linked to the BOQ.</p>
                    )}
                  </div>

                  <div className="min-w-0 sm:col-start-2 xl:col-start-auto">
                    <p className={look.sub}>Team</p>
                    {task.assignments.length > 0 ? (
                      <ul className="mt-1 divide-y divide-[#F0F1F4]">
                        {task.assignments.map((a: any) => (
                          <li key={a.id} className="flex items-center gap-2.5 py-1.5">
                            <Initials name={a.name} size={28} />
                            <span className="min-w-0 flex-1 text-sm leading-[18px]">
                              <span className="block truncate font-medium text-[#18181B]">{a.name}</span>
                              <span className="block text-[13px] capitalize text-[#63636B]">{String(a.role || "").replace(/_/g, " ")}</span>
                            </span>
                            {a.status === "Accepted"
                              ? <span title={a.acceptedAt ? `Accepted ${formatDate(a.acceptedAt)}` : "Accepted"} className="text-[#0D9A75]"><Check className="h-4 w-4" aria-label="Accepted" /></span>
                              : <Dot tone="amber">{a.daysPending > 0 ? `Waiting ${a.daysPending}d` : "Waiting"}</Dot>}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-1 text-sm text-[#63636B]">Not sent to anyone yet.</p>
                    )}
                    {task.assignments.filter((a: any) => a.issueNote).map((a: any) => (
                      <p key={`issue-${a.id}`} className="mt-1 text-[13px] text-rose-700">Issue from {a.name}: {a.issueNote}</p>
                    ))}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
      )}
    </div>
  );
}
