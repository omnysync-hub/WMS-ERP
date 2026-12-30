"use client";

/**
 * ProjectsOverrunList — cross-project Track & Control exceptions for the
 * projects list view: every project with exceeding/approaching BOQ items
 * or budget heads, plus open overrun issues waiting on approval.
 *
 * Consumes GET /api/projects/flow?overruns=1. Response shape is read
 * defensively (array, or {projects|overruns|items: [...]}, per-entry
 * totals either flat or under trackControl.totals).
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Gauge,
  RefreshCw,
} from "lucide-react";
import { cn, formatCurrency } from "@/lib/utils";

export interface ProjectsOverrunListProps {
  /** Called with the project id when a row is clicked (select + open Track & Control). */
  onSelectProject?: (projectId: string) => void;
  /** Optional permission override; defaults to allowing the read. */
  can?: (permissionKey: string) => boolean;
  showToast?: (msg: string, type: "success" | "error" | "info") => void;
  /** Hide the card entirely when nothing is overrunning (list-view use). */
  hideWhenEmpty?: boolean;
}

type AnyRecord = Record<string, any>;

const btnGhost =
  "h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const titleCase = (v: unknown): string =>
  str(v).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) || "—";
const signedCurrency = (v: unknown): string => {
  const n = num(v);
  return `${n > 0 ? "+" : n < 0 ? "−" : ""}${formatCurrency(Math.abs(n))}`;
};

interface OverrunRow {
  projectId: string;
  projectNumber: string;
  name: string;
  stage: string;
  status: string;
  exceedingCount: number;
  approachingCount: number;
  openIssueCount: number;
  variance: number;
  variancePercent: number;
  actual: number;
  forecastFinalCost: number;
  marginQuoted: number;
  marginForecast: number;
  worstItems: Array<{ itemCode: string; description: string; status: string; variance: number }>;
}

function normalize(entry: AnyRecord): OverrunRow | null {
  const project: AnyRecord = entry?.project ?? entry ?? {};
  const totals: AnyRecord =
    entry?.trackControl?.totals ?? entry?.totals ?? project?.trackControl?.totals ?? entry ?? {};
  const projectId = str(entry?.projectId ?? project?.id ?? entry?.id);
  if (!projectId) return null;

  const perItem: AnyRecord[] = Array.isArray(entry?.trackControl?.perItem)
    ? entry.trackControl.perItem
    : Array.isArray(entry?.perItem)
      ? entry.perItem
      : Array.isArray(entry?.items)
        ? entry.items
        : [];
  const flagged = perItem.filter((i) =>
    ["exceeding", "approaching"].includes(str(i?.status).toLowerCase())
  );
  const openIssues: AnyRecord[] = Array.isArray(entry?.overrunIssues)
    ? entry.overrunIssues.filter((i: AnyRecord) => str(i?.status).toLowerCase() === "open")
    : Array.isArray(entry?.openIssues)
      ? entry.openIssues
      : [];

  return {
    projectId,
    projectNumber: str(project?.projectNumber ?? entry?.projectNumber),
    name: str(project?.name ?? entry?.projectName ?? entry?.name) || "Unnamed project",
    stage: str(project?.stage ?? entry?.stage),
    status: str(totals?.status ?? entry?.status).toLowerCase(),
    // Server counts win even when 0; flagged-row counts are only a fallback
    // when the server sent no count at all (bases were being mixed).
    exceedingCount:
      (totals?.exceedingCount ?? totals?.overrunCount ?? entry?.exceedingCount) != null
        ? num(totals?.exceedingCount ?? totals?.overrunCount ?? entry?.exceedingCount)
        : flagged.filter((i) => str(i?.status).toLowerCase() === "exceeding").length,
    approachingCount:
      (totals?.approachingCount ?? entry?.approachingCount) != null
        ? num(totals?.approachingCount ?? entry?.approachingCount)
        : flagged.filter((i) => str(i?.status).toLowerCase() === "approaching").length,
    openIssueCount:
      (entry?.openIssueCount ?? entry?.openIssuesCount) != null
        ? num(entry?.openIssueCount ?? entry?.openIssuesCount)
        : openIssues.length,
    variance: num(totals?.variance ?? entry?.variance),
    variancePercent: num(totals?.variancePercent ?? entry?.variancePercent),
    actual: num(totals?.actual ?? entry?.actual),
    forecastFinalCost: num(totals?.forecastFinalCost ?? totals?.forecast ?? entry?.forecastFinalCost),
    marginQuoted: num(totals?.marginQuoted ?? entry?.marginQuoted),
    marginForecast: num(totals?.marginForecast ?? entry?.marginForecast),
    worstItems: [...flagged]
      .sort((a, b) => num(a?.variance) - num(b?.variance))
      .slice(0, 3)
      .map((i) => ({
        itemCode: str(i?.itemCode),
        description: str(i?.description),
        status: str(i?.status).toLowerCase(),
        variance: num(i?.variance),
      })),
  };
}

export default function ProjectsOverrunList({
  onSelectProject,
  can,
  showToast,
  hideWhenEmpty = false,
}: ProjectsOverrunListProps) {
  const [rows, setRows] = useState<OverrunRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const allowed = can ? can("projects.view") : true;

  const load = useCallback(async () => {
    if (!allowed) {
      setRows([]);
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      setError(null);
      const res = await fetch("/api/projects/flow?overruns=1");
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error || raw?.message || "Failed to load project overruns.");
      const list: AnyRecord[] = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.projects)
          ? raw.projects
          : Array.isArray(raw?.overruns)
            ? raw.overruns
            : Array.isArray(raw?.items)
              ? raw.items
              : [];
      const normalized = list
        .map(normalize)
        .filter((r): r is OverrunRow => r !== null)
        .filter((r) => r.exceedingCount > 0 || r.approachingCount > 0 || r.openIssueCount > 0)
        .sort(
          (a, b) =>
            b.exceedingCount - a.exceedingCount ||
            b.openIssueCount - a.openIssueCount ||
            a.variance - b.variance
        );
      setRows(normalized);
    } catch (e: any) {
      // Inline error only — a toast on every Overview visit is noise.
      setError(e?.message || "Failed to load project overruns.");
    } finally {
      setLoading(false);
    }
  }, [allowed]);

  useEffect(() => {
    load();
  }, [load]);

  const summary = useMemo(() => {
    const list = rows ?? [];
    return {
      projects: list.length,
      exceeding: list.reduce((s, r) => s + r.exceedingCount, 0),
      approaching: list.reduce((s, r) => s + r.approachingCount, 0),
      openIssues: list.reduce((s, r) => s + r.openIssueCount, 0),
    };
  }, [rows]);

  if (!allowed) return null;
  if (loading && rows === null) {
    return <div className="h-28 rounded-xl bg-[#F4F4F5] animate-pulse" aria-busy="true" />;
  }
  if (hideWhenEmpty && !error && (rows?.length ?? 0) === 0) return null;

  return (
    <section className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
      <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
          <Gauge className="w-4 h-4 text-[#0D7A5F]" /> Track &amp; Control — Projects Needing Attention
        </h3>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {summary.exceeding > 0 && (
            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200 inline-flex items-center gap-1">
              <AlertOctagon className="w-3 h-3" /> {summary.exceeding} exceeding
            </span>
          )}
          {summary.approaching > 0 && (
            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200 inline-flex items-center gap-1">
              <AlertTriangle className="w-3 h-3" /> {summary.approaching} approaching
            </span>
          )}
          {summary.openIssues > 0 && (
            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B] border border-[#E4E4E7]">
              {summary.openIssues} open issue{summary.openIssues === 1 ? "" : "s"}
            </span>
          )}
          <button type="button" onClick={load} disabled={loading} className={btnGhost} aria-label="Refresh overruns">
            <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {error && rows !== null && rows.length > 0 && (
        <div className="px-4 py-2.5 bg-amber-50 border-b border-amber-200 flex flex-wrap items-center gap-2">
          <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
          <p className="text-[11px] text-amber-900 flex-1 min-w-0 break-words">Could not refresh — showing last loaded data. {error}</p>
          <button type="button" onClick={load} className={btnGhost}><RefreshCw className="w-3.5 h-3.5" /> Retry</button>
        </div>
      )}
      {error && rows === null ? (
        <div className="p-6 text-center space-y-2">
          <AlertTriangle className="w-6 h-6 text-red-500 mx-auto" />
          <p className="text-xs text-[#71717A]">{error}</p>
          <button type="button" onClick={load} className={btnGhost}>
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
      ) : (rows?.length ?? 0) === 0 ? (
        <div className="p-8 text-center space-y-2">
          <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto" />
          <div className="text-xs font-bold text-[#18181B]">All projects within quoted cost</div>
          <p className="text-xs text-[#71717A]">
            No BOQ item or budget head is approaching or exceeding its quoted amount, and no overrun
            issue is waiting on approval.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-[#F4F4F5]">
          {(rows ?? []).map((row) => {
            const erosion = row.marginQuoted - row.marginForecast;
            const content = (
              <>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {row.projectNumber && (
                      <span className="font-mono text-[11px] font-bold px-2 py-0.5 rounded-md bg-[#F4F4F5] text-[#52525B] border border-[#E4E4E7]">
                        {row.projectNumber}
                      </span>
                    )}
                    <span className="text-xs font-bold text-[#18181B] truncate min-w-0 max-w-full">{row.name}</span>
                    {row.stage && (
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#0D7A5F]/10 text-[#0D7A5F] border border-[#0D7A5F]/20">
                        {titleCase(row.stage)}
                      </span>
                    )}
                    {row.exceedingCount > 0 && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200">
                        {row.exceedingCount} exceeding
                      </span>
                    )}
                    {row.approachingCount > 0 && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                        {row.approachingCount} approaching
                      </span>
                    )}
                    {row.openIssueCount > 0 && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B] border border-[#E4E4E7]">
                        {row.openIssueCount} open issue{row.openIssueCount === 1 ? "" : "s"}
                      </span>
                    )}
                  </div>
                  {row.worstItems.length > 0 && (
                    <p className="mt-1 text-[11px] text-[#71717A] truncate max-w-full">
                      Worst:{" "}
                      {row.worstItems
                        .map((i) => `${i.itemCode || i.description} (${signedCurrency(i.variance)})`)
                        .join(" · ")}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-5 shrink-0 text-xs">
                  <span className="text-right">
                    <span className="block text-[10px] uppercase font-bold text-[#71717A]">Variance</span>
                    <strong className={row.variance < 0 ? "text-red-700" : "text-emerald-700"}>
                      {signedCurrency(row.variance)}
                      <span className="font-semibold text-[10px]"> ({row.variancePercent > 0 ? "+" : row.variancePercent < 0 ? "−" : ""}{Math.abs(row.variancePercent).toFixed(1)}%)</span>
                    </strong>
                  </span>
                  <span className="text-right hidden sm:block">
                    <span className="block text-[10px] uppercase font-bold text-[#71717A]">Forecast cost</span>
                    <strong className="text-[#18181B]">{formatCurrency(row.forecastFinalCost)}</strong>
                  </span>
                  <span className="text-right hidden md:block">
                    <span className="block text-[10px] uppercase font-bold text-[#71717A]">Margin erosion</span>
                    <strong className={erosion > 0 ? "text-red-700" : erosion < 0 ? "text-emerald-700" : "text-[#18181B]"}>
                      {erosion > 0 ? "−" : erosion < 0 ? "+" : ""}{formatCurrency(Math.abs(erosion))}
                    </strong>
                  </span>
                  {onSelectProject && <ChevronRight className="w-4 h-4 text-[#A1A1AA]" />}
                </div>
              </>
            );
            return onSelectProject ? (
              <button
                key={row.projectId}
                type="button"
                onClick={() => onSelectProject(row.projectId)}
                className="w-full p-4 flex items-center gap-3 text-left hover:bg-[#FAFAFA] transition"
              >
                {content}
              </button>
            ) : (
              <div key={row.projectId} className="p-4 flex items-center gap-3">
                {content}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
