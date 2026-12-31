"use client";

/** All projects: one row each, click a row to open that project. */
import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ChevronRight, FolderKanban, Plus, Search } from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { projectStageInfo, ProjectStageGroup } from "@/components/projects/projectSections";

export interface ProjectListRow {
  id: string;
  projectNumber: string;
  name: string;
  status: string;
  stage?: string | null;
  customer?: { name: string } | null;
  contractValue?: number;
  totalBudget?: number;
  endDate?: string | null;
  tasks?: Array<{ status: string }>;
}

type Filter = "all" | ProjectStageGroup | "on_hold";

const FILTERS: Array<{ key: Filter; label: string }> = [
  { key: "all", label: "All" },
  { key: "quoting", label: "Quoting" },
  { key: "running", label: "Running" },
  { key: "finishing", label: "Finishing" },
  { key: "closed", label: "Closed" },
  { key: "on_hold", label: "On hold" },
];

const STAGE_TONE: Record<ProjectStageGroup, string> = {
  quoting: "bg-amber-50 text-amber-800",
  running: "bg-emerald-50 text-emerald-800",
  finishing: "bg-sky-50 text-sky-800",
  closed: "bg-[#F4F4F5] text-[#52525B]",
};

const isOnHold = (p: ProjectListRow) => (p.status || "").toLowerCase() === "on_hold";
const inFilter = (p: ProjectListRow, f: Filter) =>
  f === "all" || (f === "on_hold" ? isOnHold(p) : !isOnHold(p) && projectStageInfo(p.stage).group === f);

export default function ProjectsList({
  projects,
  loading,
  showMoney,
  createLabel,
  onCreate,
}: {
  projects: ProjectListRow[];
  loading: boolean;
  showMoney: boolean;
  createLabel: string;
  onCreate?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  const [waiting, setWaiting] = useState<Array<{ projectId: string; projectNumber: string; projectName: string; title: string; type: string }>>([]);

  // Budgets, BOQs, teams and drawings this user has to approve.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/projects/flow?queue=1")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        // Inquiries are already the "Quoting" filter; they are not approvals.
        if (!cancelled && Array.isArray(d?.queue)) setWaiting(d.queue.filter((q: any) => q.type !== "inquiry"));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const rows = useMemo(() => {
    const q = query.toLowerCase().trim();
    return projects.filter(
      (p) =>
        inFilter(p, filter) &&
        (!q || [p.name, p.projectNumber, p.customer?.name].some((v) => (v || "").toLowerCase().includes(q)))
    );
  }, [projects, query, filter]);

  if (loading && projects.length === 0) {
    return (
      <div className="bg-white rounded-xl border border-[#E4E4E7] divide-y divide-[#F4F4F5]" aria-busy="true" aria-label="Loading projects">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-16 px-5 flex items-center">
            <div className="h-3.5 w-64 rounded bg-[#F4F4F5] animate-pulse" />
          </div>
        ))}
      </div>
    );
  }

  if (projects.length === 0) {
    return (
      <div className="bg-white rounded-xl border border-[#E4E4E7] px-6 py-16 text-center">
        <FolderKanban className="w-9 h-9 text-[#A1A1AA] mx-auto mb-3" />
        <h2 className="text-sm font-bold text-[#18181B]">No projects yet</h2>
        <p className="text-sm text-[#71717A] mt-1 max-w-md mx-auto">
          {onCreate
            ? "Start a project here, or approve an estimate and convert it to a project."
            : "Projects you are assigned to will appear here."}
        </p>
        {onCreate && (
          <button type="button" onClick={onCreate} className="mt-4 h-10 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold inline-flex items-center gap-1.5">
            <Plus className="w-4 h-4" /> {createLabel}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {waiting.length > 0 && (
        <details open={waiting.length <= 3} className="bg-amber-50 border border-amber-200 rounded-xl px-5 py-3">
          <summary className="cursor-pointer text-sm font-semibold text-amber-900">
            {waiting.length} {waiting.length === 1 ? "approval is" : "approvals are"} waiting for you
          </summary>
          <ul className="mt-2 space-y-1.5">
            {waiting.map((q, i) => (
              <li key={`${q.projectId}-${q.type}-${i}`} className="text-sm">
                <Link href={`/projects/flow?project=${encodeURIComponent(q.projectId)}`} className="font-medium text-amber-900 hover:underline">
                  {q.projectNumber} {q.projectName}: {q.title}
                </Link>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="flex flex-col lg:flex-row lg:items-center gap-3">
        <div className="relative w-full lg:w-96">
          <Search className="w-4 h-4 text-[#A1A1AA] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search project, number or client"
            aria-label="Search projects"
            className="w-full h-10 pl-9 pr-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B]"
          />
        </div>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by stage">
          {FILTERS.map((f) => {
            const count = projects.filter((p) => inFilter(p, f.key)).length;
            if (f.key === "on_hold" && count === 0) return null;
            return (
              <button
                key={f.key}
                type="button"
                aria-pressed={filter === f.key}
                onClick={() => setFilter(f.key)}
                className={cn(
                  "h-9 px-3 rounded-lg text-sm font-medium transition",
                  filter === f.key ? "bg-[#18181B] text-white" : "text-[#52525B] hover:bg-[#F4F4F5]"
                )}
              >
                {f.label} <span className={cn("tabular-nums", filter === f.key ? "text-zinc-300" : "text-[#A1A1AA]")}>{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="bg-white rounded-xl border border-[#E4E4E7] overflow-hidden">
        <div className="hidden md:grid grid-cols-12 gap-4 px-5 py-2.5 border-b border-[#E4E4E7] text-xs font-semibold text-[#71717A]">
          <span className={showMoney ? "col-span-4" : "col-span-5"}>Project</span>
          <span className="col-span-2">Stage</span>
          <span className={showMoney ? "col-span-2" : "col-span-3"}>Next step</span>
          {showMoney && <span className="col-span-2 text-right">Contract value</span>}
          <span className="col-span-2 text-right">Due</span>
        </div>
        {rows.length === 0 ? (
          <div className="px-5 py-12 text-center text-sm text-[#71717A]">
            No project matches.{" "}
            <button type="button" className="font-semibold text-[#0D7A5F] hover:underline" onClick={() => { setQuery(""); setFilter("all"); }}>
              Show all
            </button>
          </div>
        ) : (
          <ul className="divide-y divide-[#F4F4F5]">
            {rows.map((p) => {
              const info = projectStageInfo(p.stage);
              const value = Number(p.contractValue) || 0;
              return (
                <li key={p.id}>
                  <Link
                    href={`/projects/flow?project=${encodeURIComponent(p.id)}`}
                    className="group grid grid-cols-2 md:grid-cols-12 gap-x-4 gap-y-2 px-5 py-3.5 items-center hover:bg-[#FAFAFA] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0D7A5F]"
                  >
                    <span className={cn("col-span-2 min-w-0", showMoney ? "md:col-span-4" : "md:col-span-5")}>
                      <span className="block text-sm font-semibold text-[#18181B] truncate group-hover:text-[#0D7A5F]">{p.name}</span>
                      <span className="block text-xs text-[#71717A] truncate mt-0.5">
                        {p.projectNumber} · {p.customer?.name || "No client"}
                      </span>
                    </span>
                    <span className="md:col-span-2">
                      <span className={cn("inline-block px-2.5 py-1 rounded-full text-xs font-semibold", isOnHold(p) ? "bg-[#F4F4F5] text-[#52525B]" : STAGE_TONE[info.group])}>
                        {isOnHold(p) ? "On hold" : info.label}
                      </span>
                    </span>
                    <span className={cn("order-last md:order-none col-span-2 text-sm text-[#52525B]", showMoney ? "md:col-span-2" : "md:col-span-3")}>
                      <span className="md:hidden text-[#71717A]">Next: </span>
                      {info.next}
                    </span>
                    {showMoney && (
                      <span className="order-last md:order-none col-span-2 text-sm md:text-right tabular-nums text-[#18181B]">
                        {value > 0 ? formatCurrency(value) : <span className="text-[#A1A1AA]">Not set</span>}
                      </span>
                    )}
                    <span className="md:col-span-2 text-sm text-[#71717A] flex items-center justify-end gap-1 whitespace-nowrap">
                      {p.endDate ? formatDate(p.endDate) : <span className="hidden md:inline">—</span>}
                      <ChevronRight className="w-4 h-4 text-[#A1A1AA] shrink-0" />
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
