"use client";

import React, { useState } from "react";
import { formatDate } from "@/lib/utils";
import {
  Calendar,
  Clock,
  CheckCircle2,
  AlertCircle,
  User,
  Sliders,
  Sparkles,
  ChevronRight,
  Plus,
  Layers,
  ArrowRight,
} from "lucide-react";

interface Technician {
  id: string;
  name: string;
}

interface ProjectTask {
  id: string;
  projectId: string;
  boqItemId?: string | null;
  boqItem?: { itemCode: string; description: string } | null;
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

interface ProjectGanttTabProps {
  projectId: string;
  tasks: ProjectTask[];
  technicians: Technician[];
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
  onOpenAddTask: () => void;
  /** projects.tasks || projects.manage — hides Add Task + progress slider. */
  canAddTask?: boolean;
}

export default function ProjectGanttTab({
  projectId,
  tasks,
  technicians,
  onRefresh,
  showToast,
  onOpenAddTask,
  canAddTask = false,
}: ProjectGanttTabProps) {
  const [editingTask, setEditingTask] = useState<ProjectTask | null>(null);
  const [progressVal, setProgressVal] = useState<number>(0);
  const [savingProgress, setSavingProgress] = useState(false);

  // Quick update task progress
  async function handleUpdateTaskGantt(task: ProjectTask, newProgress: number) {
    if (savingProgress) return;
    const current = task.progressPercent ?? (["Completed", "Verified"].includes(task.status) ? 100 : 0);
    if (newProgress === current) { setEditingTask(null); return; }
    if (task.status === "Verified" && newProgress < 100 &&
        !window.confirm(`"${task.title}" is Verified. Lowering progress to ${newProgress}% removes its verified status. Continue?`)) {
      setEditingTask(null);
      return;
    }
    const nextStatus =
      task.status === "Verified" && newProgress === 100
        ? "Verified"
        : newProgress === 100
          ? "Completed"
          : newProgress > 0
            ? "InProgress"
            : task.assignedTechnicianId
              ? "Assigned"
              : "Created";
    try {
      setSavingProgress(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_task_gantt",
          taskId: task.id,
          progressPercent: newProgress,
          status: nextStatus,
        }),
      });

      if (!res.ok) throw new Error("Failed to update schedule progress.");
      showToast(`Task "${task.title}" progress set to ${newProgress}%`, "success");
      onRefresh();
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSavingProgress(false);
      setEditingTask(null);
    }
  }

  // Calculate project overall completion based on task progresses
  const taskProgress = (t: ProjectTask) =>
    ["Completed", "Verified"].includes(t.status) ? 100 : Math.min(100, Math.max(0, t.progressPercent || 0));
  const avgProgress = tasks.length > 0
    ? Math.round(tasks.reduce((sum, t) => sum + taskProgress(t), 0) / tasks.length)
    : 0;
  const todayPkt = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" });
  const sortedTasks = [...tasks].sort((a, b) => {
    const da = a.dueDate ? String(a.dueDate).slice(0, 10) : "9999-12-31";
    const db = b.dueDate ? String(b.dueDate).slice(0, 10) : "9999-12-31";
    if (da !== db) return da.localeCompare(db);
    return String(a.startDate || "9999-12-31").localeCompare(String(b.startDate || "9999-12-31"));
  });
  const dated = sortedTasks.filter((t) => t.startDate || t.dueDate);
  const rangeStart = dated.length ? Math.min(...dated.map((t) => Date.parse(String(t.startDate || t.dueDate)))) : 0;
  const rangeEnd = dated.length ? Math.max(...dated.map((t) => Date.parse(String(t.dueDate || t.startDate)))) : 0;
  const rangeSpan = Math.max(rangeEnd - rangeStart, 1);

  return (
    <div className="space-y-6">
      {/* Schedule Header & Overall Progress */}
      <div className="bg-white p-5 rounded-xl border border-[#E4E4E7] shadow-xs flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-bold text-[#18181B] min-w-0">Interactive Timeline & Gantt Schedule</h3>
            <span className="text-xs font-mono font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 shrink-0">
              {avgProgress}% Average Task Progress
            </span>
          </div>
          <p className="text-xs text-[#71717A]">
            Average of task progress (Completed/Verified count as 100) — different from the header Task Rate and BOQ qty progress. Tasks sorted by due date.
          </p>
        </div>

        {canAddTask ? (
          <button
            type="button"
            onClick={onOpenAddTask}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A634D] text-white rounded-lg text-xs font-bold transition shadow-xs self-end md:self-auto"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Task to Timeline</span>
          </button>
        ) : (
          <span className="text-[11px] text-[#71717A] italic self-end md:self-auto">
            View only — adding tasks needs the projects.tasks (or projects.manage) permission.
          </span>
        )}
      </div>

      {/* Task Gantt Matrix */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-bold text-[#52525B]">Work Breakdown Structure & Progress Matrix</span>
          <span className="text-xs text-[#71717A]">{tasks.length} Scheduled Tasks</span>
        </div>

        {tasks.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <Clock className="w-8 h-8 text-[#A1A1AA] mx-auto" />
            <div className="text-xs font-bold text-[#18181B]">No Schedule Tasks Added Yet</div>
            <p className="text-xs text-[#71717A]">
              {canAddTask
                ? "Add execution tasks linked to BOQ items to map your project gantt timeline."
                : "No tasks yet. Adding them needs the projects.tasks (or projects.manage) permission."}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#E4E4E7]">
            {sortedTasks.map((task) => {
              const currentProgress = taskProgress(task);
              const overdue = Boolean(task.dueDate) && String(task.dueDate).slice(0, 10) < todayPkt && !["Completed", "Verified"].includes(task.status);
              const barLeft = task.startDate || task.dueDate ? ((Date.parse(String(task.startDate || task.dueDate)) - rangeStart) / rangeSpan) * 100 : 0;
              const barWidth = task.startDate || task.dueDate ? Math.max(3, ((Date.parse(String(task.dueDate || task.startDate)) - Date.parse(String(task.startDate || task.dueDate))) / rangeSpan) * 100) : 100;
              const priorityColor =
                task.priority === "critical"
                  ? "bg-rose-100 text-rose-800 border-rose-200"
                  : task.priority === "high"
                  ? "bg-amber-100 text-amber-800 border-amber-200"
                  : "bg-blue-100 text-blue-800 border-blue-200";

              return (
                <div key={task.id} className="p-4.5 hover:bg-[#FAFAFA] transition space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold text-[#18181B] min-w-0 break-words">{task.title}</span>
                        {task.boqItem && (
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded-md bg-[#F4F4F5] text-[#0D7A5F] border border-[#E4E4E7] shrink-0">
                            {task.boqItem.itemCode}
                          </span>
                        )}
                        <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full border shrink-0 ${priorityColor}`}>
                          {task.priority || "Normal"} Priority
                        </span>
                      </div>
                      {task.description && (
                        <p className="text-xs text-[#71717A] break-words">{task.description}</p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      {task.assignedTechnician ? (
                        <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-teal-50 text-teal-800 border border-teal-200 font-medium max-w-full">
                          <User className="w-3.5 h-3.5 shrink-0" />
                          <span className="min-w-0 break-words">{task.assignedTechnician.name}</span>
                        </span>
                      ) : (
                        <span className="text-[11px] text-[#A1A1AA] italic">Unassigned</span>
                      )}

                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                          task.status === "Verified"
                            ? "bg-purple-100 text-purple-800"
                            : task.status === "Completed"
                            ? "bg-emerald-100 text-emerald-800"
                            : task.status === "InProgress"
                            ? "bg-blue-100 text-blue-800"
                            : "bg-[#F4F4F5] text-[#52525B]"
                        }`}
                      >
                        {task.status}
                      </span>
                    </div>
                  </div>

                  {/* Dates & Hours Bar */}
                  <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-[#71717A]">
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 min-w-0">
                      <span className="flex items-center gap-1">
                        <Calendar className="w-3.5 h-3.5 text-[#A1A1AA]" />
                        <span>Start: {task.startDate ? formatDate(task.startDate) : "Not set"}</span>
                      </span>
                      <span>→</span>
                      <span className="flex items-center gap-1">
                        <Clock className="w-3.5 h-3.5 text-[#A1A1AA]" />
                        <span>Due: {task.dueDate ? formatDate(task.dueDate) : "Not set"}</span>
                      </span>
                      {overdue && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">Overdue</span>}
                      {task.estimatedHours ? (
                        <span>• Est: {task.estimatedHours} hrs</span>
                      ) : null}
                    </div>

                    {/* Interactive Progress Slider */}
                    <div className="flex items-center gap-2.5 w-full sm:w-64">
                      <span className="text-[11px] font-bold text-[#18181B] w-8">
                        {currentProgress}%
                      </span>
                      <div className="grow min-w-0 relative">
                        <input
                          type="range"
                          disabled={!canAddTask || savingProgress}
                          title={canAddTask ? undefined : "Updating progress needs the projects.tasks (or projects.manage) permission"}
                          min="0"
                          max="100"
                          step="5"
                          value={editingTask?.id === task.id ? progressVal : currentProgress}
                          onChange={(e) => {
                            setEditingTask(task);
                            setProgressVal(Number(e.target.value));
                          }}
                          onMouseUp={() => {
                            if (editingTask?.id === task.id) {
                              handleUpdateTaskGantt(task, progressVal);
                            }
                          }}
                          onTouchEnd={() => {
                            if (editingTask?.id === task.id) {
                              handleUpdateTaskGantt(task, progressVal);
                            }
                          }}
                          onKeyUp={(e) => {
                            if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(e.key) && editingTask?.id === task.id) {
                              handleUpdateTaskGantt(task, progressVal);
                            }
                          }}
                          onBlur={() => {
                            if (editingTask?.id === task.id) {
                              handleUpdateTaskGantt(task, progressVal);
                            }
                          }}
                          aria-label={`Progress for ${task.title}`}
                          className="w-full accent-[#0D7A5F] cursor-pointer"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Timeline Bar Visualizer */}
                  <div className="relative w-full bg-[#E4E4E7] h-2 rounded-full overflow-hidden" title={task.startDate || task.dueDate ? "Bar positioned by start/due dates across the project range; fill is progress" : "No dates set — bar shows progress only"}>
                    <div
                      className="absolute top-0 h-full bg-[#D4D4D8] rounded-full"
                      style={{ left: `${barLeft}%`, width: `${Math.min(100 - barLeft, barWidth)}%` }}
                    />
                    <div
                      className={`absolute top-0 h-full rounded-full transition-all duration-300 ${
                        currentProgress === 100
                          ? "bg-emerald-600"
                          : currentProgress > 50
                          ? "bg-[#0D7A5F]"
                          : "bg-blue-600"
                      }`}
                      style={{ left: `${barLeft}%`, width: `${Math.min(100 - barLeft, barWidth) * (Math.min(100, currentProgress) / 100)}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
