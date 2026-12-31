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
  "h-9 px-3 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-sm font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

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
        .filter((r) => !["warranty", "closed"].includes(r.stage.toLowerCase()))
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

  if (!allowed) return null;
  // Nothing on screen until there is something to act on: the project list is what people came for.
  if (!error && (rows?.length ?? 0) === 0) {
    if (hideWhenEmpty || rows === null) return null;
    return <p className="text-sm text-[#71717A]">Every project is within its budget.</p>;
  }
  if (error && !rows?.length) {
    return (
      <p className="text-sm text-[#71717A]">
        Budget warnings could not be loaded.{" "}
        <button type="button" onClick={load} className="font-semibold text-[#0D7A5F] hover:underline">Try again</button>
      </p>
    );
  }

  const list = rows ?? [];
  const over = list.filter((r) => r.exceedingCount > 0).length;
  const near = list.length - over;
  const heading = [
    over > 0 ? `${over} project${over === 1 ? " is" : "s are"} over budget` : "",
    near > 0 ? `${near} ${over > 0 ? "" : near === 1 ? "project is " : "projects are "}close to the budget limit` : "",
  ].filter(Boolean).join(", ");

  return (
    <details className={cn("group rounded-xl border bg-white", over > 0 ? "border-rose-200" : "border-amber-200")}>
      <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2.5 px-4 py-2.5 text-sm font-medium text-[#18181B] [&::-webkit-details-marker]:hidden">
        <AlertTriangle className={cn("h-4 w-4 shrink-0", over > 0 ? "text-rose-600" : "text-amber-600")} />
        <span className="min-w-0 flex-1">{heading}</span>
        <ChevronRight className="h-4 w-4 shrink-0 text-[#71717A] transition-transform group-open:rotate-90" />
      </summary>
      <ul className="divide-y divide-[#F4F4F5] border-t border-[#E4E4E7]">
        {list.map((row) => (
          <li key={row.projectId}>
            <button
              type="button"
              onClick={() => onSelectProject?.(row.projectId)}
              className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-[#FAFAFA]"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-[#18181B]">{row.name}</span>
                <span className="block truncate text-xs text-[#71717A]">
                  {row.projectNumber}
                  {row.worstItems.length > 0 ? ` · ${row.worstItems.map((i) => i.description || i.itemCode).join(", ")}` : ""}
                </span>
              </span>
              <span className={cn("shrink-0 text-right text-sm font-semibold tabular-nums", row.variance < 0 ? "text-rose-700" : "text-[#18181B]")}>
                {formatCurrency(Math.abs(row.variance))}
                <span className="block text-xs font-normal text-[#71717A]">{row.variance < 0 ? "over budget" : "left in budget"}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}
