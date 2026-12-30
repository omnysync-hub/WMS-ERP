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
  Layers,
  ListTodo,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Users,
  X,
} from "lucide-react";
import { cn, formatDate } from "@/lib/utils";
import DateField from "@/components/ui/DateField";
import { useRole } from "@/contexts/RoleContext";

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
  supervisorName?: string | null;
  permissions?: Partial<Record<string, boolean>>;
  isProjectManager?: boolean;
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

const inputCls =
  "h-8 px-2.5 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

const STATUS_META: Record<string, { label: string; cls: string }> = {
  Created: { label: "Created (not dispatched)", cls: "bg-[#F4F4F5] text-[#52525B]" },
  Assigned: { label: "Assigned — awaiting acceptance", cls: "bg-amber-100 text-amber-800" },
  Accepted: { label: "Accepted by supervisor", cls: "bg-sky-100 text-sky-800" },
  InProgress: { label: "In progress", cls: "bg-indigo-100 text-indigo-800" },
  Completed: { label: "Completed — verify", cls: "bg-violet-100 text-violet-800" },
  Verified: { label: "Verified", cls: "bg-emerald-100 text-emerald-800" },
  Cancelled: { label: "Cancelled", cls: "bg-rose-100 text-rose-700" },
};

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

export default function ProjectTasksBoardTab({
  projectId,
  boqItems = [],
  supervisorName,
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

  // Create grouped task form
  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState("normal");
  const [startDate, setStartDate] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [estimatedHours, setEstimatedHours] = useState("");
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
    if (!title.trim()) return showToast("Give the grouped task a title.", "error");
    if (!boqLines.length) return showToast("Select at least one BOQ line to group into this task.", "error");
    const ok = await postTask(
      "create_grouped_task",
      {
        projectId,
        title: title.trim(),
        description: description.trim() || undefined,
        priority,
        startDate: startDate || undefined,
        dueDate: dueDate || undefined,
        estimatedHours: estimatedHours ? Number(estimatedHours) : undefined,
        boqLines,
        dispatch: dispatchNow,
      },
      dispatchNow
        ? "Grouped task dispatched — supervisor and team can accept it in the app."
        : "Grouped task created. Dispatch it when the team should accept."
    );
    if (ok) {
      setShowCreate(false);
      setTitle("");
      setDescription("");
      setSelected({});
      setStartDate("");
      setDueDate("");
      setEstimatedHours("");
    }
  }

  function applySuggestion(group: any) {
    setTitle(group.suggestedTitle || "");
    const next: Record<string, string> = {};
    for (const line of group.lines || []) next[line.boqItemId] = "";
    setSelected(next);
    setShowCreate(true);
  }

  const kpi = (label: string, value: number, warn = false) => (
    <div
      className={cn(
        "rounded-lg border px-3 py-2 min-w-[110px]",
        warn && value > 0 ? "border-amber-300 bg-amber-50" : "border-[#E4E4E7] bg-[#FAFAFA]"
      )}
    >
      <div className="text-base font-bold text-[#18181B] leading-tight">{value}</div>
      <div className="text-[10px] font-semibold uppercase tracking-wide text-[#71717A]">{label}</div>
    </div>
  );

  return (
    <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden min-w-0 max-w-full">
      <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider inline-flex items-center gap-1.5">
            <Layers className="w-4 h-4 text-[#0D7A5F]" /> Grouped BOQ Tasks — Supervisor + Team Accept
          </h3>
          <p className="text-[11px] text-[#71717A] mt-0.5">
            Group BOQ lines into a task, dispatch to {supervisorName || "the supervisor"} + team.
            Each person accepts in Field Companion. Progress derives from BOQ quantities posted daily.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!accessDenied && (
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="bg-white text-xs py-1.5 px-2.5 rounded-lg border border-[#D4D4D8] font-medium text-[#18181B] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none"
            aria-label="Filter tasks by status"
          >
            <option value="ALL">All Statuses</option>
            {Object.entries(STATUS_META).map(([key, meta]) => (
              <option key={key} value={key}>{meta.label}</option>
            ))}
          </select>
          )}
          <button type="button" className={btnGhost} onClick={() => { load(); if (showDashboard) loadDashboard(); }} disabled={loading || busy}>
            <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} /> Refresh
          </button>
          {!accessDenied && (
            <button
              type="button"
              className={cn(btnGhost, showDashboard && "border-[#0D7A5F] text-[#0D7A5F]")}
              onClick={() => setShowDashboard((v) => !v)}
            >
              <Users className="w-3.5 h-3.5" /> PM Dashboard (all projects)
            </button>
          )}
          {canWrite && (
            <button type="button" className={btnPrimary} onClick={() => setShowCreate((v) => !v)}>
              <Plus className="w-3.5 h-3.5" /> Group BOQ into Task
            </button>
          )}
        </div>
      </div>

      {loadError && (
        <div className="m-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 inline-flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {loadError}
        </div>
      )}

      {accessDenied && (
        <div className="m-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex items-start gap-2" role="status">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{board?.message || "Grouped tasks are only visible to the project team (PM/AM/supervisor/team). Ask the PM to add you to the team if you need task access."}</span>
        </div>
      )}

      {!loadError && !accessDenied && (
        <div className="px-4 pt-4 flex flex-wrap gap-2">
          {kpi("Open tasks", num(summary.total) - num(summary.byStatus?.Verified))}
          {kpi("Pending acceptance", num(summary.pendingAcceptance), true)}
          {kpi("Supervisor not accepted", num(summary.supervisorPending), true)}
          {kpi("Overdue", num(summary.overdue), true)}
          {kpi("Awaiting verification", num(summary.awaitingVerification), true)}
          {kpi("Issues from site", num(summary.issuesOpen), true)}
        </div>
      )}

      {showDashboard && dashboard && (
        <div className="m-4 rounded-xl border border-[#E4E4E7] overflow-hidden">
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
              <h4 className="text-[11px] font-bold uppercase tracking-wide text-[#52525B] mb-2">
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
                      <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold",
                        p.daysPending >= 2 ? "bg-rose-100 text-rose-800" : "bg-amber-100 text-amber-800")}>
                        {p.daysPending}d pending
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="p-4">
              <h4 className="text-[11px] font-bold uppercase tracking-wide text-[#52525B] mb-2">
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
        <div className="px-4 pt-3 flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold text-[#71717A]">Suggested groups (ungrouped BOQ):</span>
          {suggestions.map((group) => (
            <button key={group.category} type="button" className={btnGhost} onClick={() => applySuggestion(group)}>
              <Layers className="w-3.5 h-3.5" /> {group.suggestedTitle} ({group.lines.length} lines)
            </button>
          ))}
        </div>
      )}

      {canWrite && showCreate && (
        <div className="m-4 rounded-xl border border-[#0D7A5F]/30 bg-[#F0FAF6] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-bold text-[#18181B]">Group BOQ lines into one task</h4>
            <button type="button" className={btnGhost} onClick={() => setShowCreate(false)}>
              <X className="w-3.5 h-3.5" /> Close
            </button>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2">
            <input className={inputCls} placeholder="Task title *" value={title} onChange={(e) => setTitle(e.target.value)} />
            <select className={inputCls} value={priority} onChange={(e) => setPriority(e.target.value)} aria-label="Priority">
              <option value="low">Low priority</option>
              <option value="normal">Normal priority</option>
              <option value="high">High priority</option>
              <option value="critical">Critical priority</option>
            </select>
            <DateField value={startDate} onChange={(e: any) => setStartDate(e.target.value)} className={inputCls} aria-label="Start date" />
            <DateField value={dueDate} onChange={(e: any) => setDueDate(e.target.value)} className={inputCls} aria-label="Due date" />
          </div>
          <div className="grid sm:grid-cols-2 gap-2">
            <input className={inputCls} placeholder="Description / site instructions" value={description} onChange={(e) => setDescription(e.target.value)} />
            <input className={inputCls} type="number" min="0" placeholder="Estimated hours" value={estimatedHours} onChange={(e) => setEstimatedHours(e.target.value)} />
          </div>
          <div className="max-h-64 overflow-auto rounded-lg border border-[#E4E4E7] bg-white divide-y divide-[#F4F4F5]">
            {contractBoq.length === 0 && (
              <p className="p-3 text-xs text-[#71717A]">No contract BOQ lines on this project yet — approve/lock the BOQ first.</p>
            )}
            {contractBoq.map((b) => {
              const ungrouped = ungroupedByBoq.get(b.id);
              const checked = b.id in selected;
              return (
                <label key={b.id} className="flex items-center gap-2.5 px-3 py-2 text-xs hover:bg-[#FAFAFA] cursor-pointer">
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
                    {num(b.completedQty)}/{num(b.plannedQty)} {b.unit || ""}
                    {ungrouped !== undefined && <> · ungrouped {ungrouped}</>}
                  </span>
                  {checked && (
                    <input
                      className="h-7 w-24 px-2 text-xs border border-[#D4D4D8] rounded-md focus:outline-none focus:ring-2 focus:ring-[#0D7A5F]"
                      type="number"
                      min="0"
                      step="any"
                      placeholder={ungrouped !== undefined ? `Qty (max ${ungrouped})` : "Qty slice"}
                      value={selected[b.id]}
                      onClick={(e) => e.preventDefault()}
                      onChange={(e) => setSelected((prev) => ({ ...prev, [b.id]: e.target.value }))}
                      aria-label={`Qty slice for ${b.itemCode || "BOQ line"}`}
                    />
                  )}
                </label>
              );
            })}
          </div>
          <p className="text-[11px] text-[#71717A]">
            Leave qty blank to group the full ungrouped balance. A line can split across tasks by qty slice;
            total slices can never exceed planned qty.
          </p>
          <label className="flex items-center gap-2 text-xs font-semibold text-[#3F3F46] cursor-pointer">
            <input type="checkbox" checked={dispatchNow} onChange={(e) => setDispatchNow(e.target.checked)} className="accent-[#0D7A5F]" />
            Dispatch immediately to supervisor + team for acceptance in the app
          </label>
          <button type="button" className={btnPrimary} disabled={busy} onClick={createGroupedTask}>
            <Send className="w-3.5 h-3.5" /> {dispatchNow ? "Create + Dispatch Task" : "Create Task"}
          </button>
        </div>
      )}

      {!accessDenied && (
      <div className="divide-y divide-[#E4E4E7] mt-2">
        {loading && tasks.length === 0 ? (
          <p className="py-10 text-center text-xs text-[#71717A]">Loading grouped tasks…</p>
        ) : visibleTasks.length === 0 ? (
          <div className="py-10 text-center text-xs text-[#71717A]">
            <ListTodo className="w-8 h-8 text-[#A1A1AA] mx-auto mb-2 opacity-50" />
            <p className="font-semibold text-[#18181B]">No grouped tasks{statusFilter !== "ALL" ? " with this status" : " yet"}</p>
            <p className="mt-0.5">
              {canWrite
                ? "Group BOQ lines into a task and dispatch it — supervisor and team accept in Field Companion."
                : "Grouped tasks dispatched by the PM will appear here with acceptance status."}
            </p>
          </div>
        ) : (
          visibleTasks.map((task) => {
            const meta = STATUS_META[task.status] || STATUS_META.Created;
            const progress = task.derivedProgressPercent ?? task.progressPercent ?? 0;
            return (
              <div key={task.id} className="p-4 hover:bg-[#FAFAFA] transition">
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-[#18181B]">{task.title}</span>
                      <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-bold", meta.cls)}>{meta.label}</span>
                      {task.overdue && (
                        <span className="rounded-full px-2 py-0.5 text-[10px] font-bold bg-rose-100 text-rose-800 inline-flex items-center gap-1">
                          <Clock className="w-3 h-3" /> Overdue
                        </span>
                      )}
                      <span className="text-[11px] text-[#A1A1AA] capitalize">{task.priority} priority</span>
                      {task.dueDate && <span className="text-[11px] text-[#71717A]">Due {formatDate(task.dueDate)}</span>}
                    </div>
                    {task.description && <p className="text-xs text-[#52525B]">{task.description}</p>}

                    {task.boqLines.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {task.boqLines.map((line: any) => (
                          <span key={line.boqItemId} className="rounded-md bg-[#F4F4F5] border border-[#E4E4E7] px-2 py-1 text-[11px] text-[#3F3F46]">
                            <span className="font-bold">{line.itemCode}</span> {line.description}
                            <span className="text-[#71717A]"> · slice {line.qtySlice} {line.unit} · done {line.completedQty}/{line.plannedQty}</span>
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-[11px] text-[#A1A1AA]">Legacy single-line task (no grouped BOQ lines).</p>
                    )}

                    <div className="flex items-center gap-2 max-w-md">
                      <div className="h-2 flex-1 rounded-full bg-[#E4E4E7] overflow-hidden">
                        <div className="h-full bg-[#0D7A5F] rounded-full transition-all" style={{ width: `${Math.min(100, Math.max(0, progress))}%` }} />
                      </div>
                      <span className="text-[11px] font-bold text-[#3F3F46]">{progress}%</span>
                      <span className="text-[10px] text-[#A1A1AA]">from BOQ qty</span>
                    </div>

                    {task.assignments.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {task.assignments.map((a: any) => (
                          <span
                            key={a.id}
                            title={a.issueNote ? `Issue: ${a.issueNote}` : a.acceptedAt ? `Accepted ${formatDate(a.acceptedAt)}` : "Not accepted yet"}
                            className={cn(
                              "rounded-full px-2 py-1 text-[11px] font-semibold inline-flex items-center gap-1 border",
                              a.status === "Accepted"
                                ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                                : "bg-amber-50 border-amber-200 text-amber-800"
                            )}
                          >
                            {a.status === "Accepted" ? <Check className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
                            {a.name} ({a.role})
                            {a.status !== "Accepted" && a.daysPending > 0 && <> · {a.daysPending}d</>}
                            {a.issueNote && <AlertTriangle className="w-3 h-3 text-rose-600" />}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-[11px] text-[#A1A1AA]">Not dispatched — no acceptance roster yet.</p>
                    )}
                    {task.assignments.filter((a: any) => a.issueNote).map((a: any) => (
                      <p key={`issue-${a.id}`} className="text-[11px] text-rose-700">
                        Issue from {a.name}: {a.issueNote}
                      </p>
                    ))}
                  </div>

                  {canWrite && (
                    <div className="flex lg:flex-col flex-wrap gap-2 shrink-0">
                      {["Created", "Assigned", "Accepted", "InProgress"].includes(task.status) && (
                        <button
                          type="button"
                          className={btnGhost}
                          disabled={busy}
                          onClick={() =>
                            postTask("dispatch_task", { taskId: task.id },
                              task.status === "Created"
                                ? "Task dispatched — supervisor and team can accept in the app."
                                : "Roster refreshed — new team members added for acceptance.")
                          }
                        >
                          <Send className="w-3.5 h-3.5" /> {task.status === "Created" ? "Dispatch" : "Re-dispatch / add team"}
                        </button>
                      )}
                      {task.status === "Completed" && (
                        <button
                          type="button"
                          className={btnPrimary}
                          disabled={busy}
                          onClick={() => postTask("verify_task", { taskId: task.id }, "Task verified.")}
                        >
                          <ShieldCheck className="w-3.5 h-3.5" /> Verify
                        </button>
                      )}
                      {!["Verified", "Cancelled"].includes(task.status) && (
                        <button
                          type="button"
                          className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
                          disabled={busy}
                          onClick={() => {
                            if (window.confirm(`Cancel task "${task.title}"? Its BOQ qty slices are freed for regrouping.`)) {
                              postTask("cancel_task", { taskId: task.id }, "Task cancelled; BOQ qty slices freed.");
                            }
                          }}
                        >
                          <X className="w-3.5 h-3.5" /> Cancel
                        </button>
                      )}
                    </div>
                  )}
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
