"use client";

/**
 * ProjectTrackControlTab — quoted vs committed vs actual, per BOQ item,
 * per budget head and in total, with forecast final cost and margin
 * erosion. Actuals feed automatically from material requests, petty cash,
 * expenses and PR/PO commitments (server-side, src/lib/projects/
 * trackControl.ts) — there is no manual sheet to maintain.
 *
 * Consumes GET/POST /api/projects/flow (trackControl + settings +
 * overrunIssues). All reads are defensive (optional chaining, alternate
 * key spellings) so a partial payload renders instead of crashing.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  Gauge,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  TrendingDown,
  XCircle,
} from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import toastNotify from "@/lib/toast";

export interface ProjectTrackControlTabProps {
  projectId: string;
  project?: { id: string; projectNumber?: string; name?: string; contractValue?: number | null } | null;
  /** Optional permission override; defaults to useRole().hasPermission. */
  can?: (permissionKey: string) => boolean;
  onRefresh?: () => void;
  showToast?: (msg: string, type: "success" | "error" | "info") => void;
}

type AnyRecord = Record<string, any>;
type TrackStatus = "within" | "approaching" | "exceeding";

const inputCls =
  "h-8 px-2.5 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const labelCls = "text-[11px] font-semibold text-[#52525B] block mb-1";
const btnPrimary =
  "h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50 disabled:cursor-not-allowed";
const btnGhost =
  "h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50 disabled:cursor-not-allowed";
const cardCls = "bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden min-w-0 max-w-full";

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const titleCase = (v: unknown): string =>
  str(v).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) || "—";
const pct = (v: unknown): string => `${num(v).toFixed(1)}%`;
const signedCurrency = (v: unknown): string => {
  const n = num(v);
  return `${n > 0 ? "+" : n < 0 ? "−" : ""}${formatCurrency(Math.abs(n))}`;
};

const HEAD_LABELS: Record<string, string> = {
  material: "Material",
  labour: "Labour",
  petty_cash: "Petty Cash",
  transport: "Transport",
  other: "Other",
};

function trackStatus(v: unknown): TrackStatus {
  const s = str(v).toLowerCase();
  return s === "exceeding" || s === "approaching" ? s : "within";
}

function StatusChip({ status }: { status: unknown }) {
  const s = trackStatus(status);
  const meta =
    s === "exceeding"
      ? { label: "Exceeding", cls: "bg-red-50 text-red-700 border-red-200", Icon: AlertOctagon }
      : s === "approaching"
        ? { label: "Approaching", cls: "bg-amber-50 text-amber-700 border-amber-200", Icon: AlertTriangle }
        : { label: "Within", cls: "bg-emerald-50 text-emerald-700 border-emerald-200", Icon: CheckCircle2 };
  const { Icon } = meta;
  return (
    <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full border inline-flex items-center gap-1 whitespace-nowrap", meta.cls)}>
      <Icon className="w-3 h-3" /> {meta.label}
    </span>
  );
}

/** Actual+committed usage against a base (quoted/budget), capped for display. */
function UsageBar({ used, base, status, baseLabel }: { used: number; base: number; status: unknown; baseLabel?: string }) {
  const ratio = base > 0 ? used / base : used > 0 ? 1 : 0;
  const s = trackStatus(status);
  return (
    <div className="min-w-[72px]">
      <div className="h-1.5 rounded-full bg-[#F4F4F5] overflow-hidden">
        <div
          className={cn(
            "h-full rounded-full transition-all",
            s === "exceeding" ? "bg-red-500" : s === "approaching" ? "bg-amber-500" : "bg-[#0D7A5F]"
          )}
          style={{ width: `${Math.min(100, Math.max(0, ratio * 100))}%` }}
        />
      </div>
      <div className="mt-0.5 text-[10px] text-[#71717A]">{base > 0 ? `${pct(ratio * 100)} of ${baseLabel || "base"}` : "No base set"}</div>
    </div>
  );
}

/**
 * Lib convention: variance = basis − exposure, so positive = under budget
 * (favourable, green) and negative = overrun (red). Zero is neutral.
 */
function varianceCls(v: unknown): string {
  const n = num(v);
  return n < 0 ? "text-red-700" : n > 0 ? "text-emerald-700" : "text-[#52525B]";
}

export default function ProjectTrackControlTab({
  projectId,
  project,
  can,
  onRefresh,
  showToast,
}: ProjectTrackControlTabProps) {
  const { hasPermission, activeRole } = useRole();
  const canDo = can ?? hasPermission;
  const canManage = canDo("projects.manage");
  // Global overrun settings: server gate is admin/manager or
  // settings.accounting — plain projects.manage must not edit them here.
  const canEditSettings =
    activeRole === "admin" || activeRole === "manager" || canDo("settings.accounting");
  const canDecideOverrun = canDo("projects.approve_overrun") || canManage;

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
  const [filter, setFilter] = useState<"all" | "approaching" | "exceeding">("all");
  const [search, setSearch] = useState("");
  const [settingsForm, setSettingsForm] = useState({ warnPercent: "90", mode: "warn_approval" });
  const [issueForm, setIssueForm] = useState({ title: "", reason: "", head: "material", quotedAmount: "", actualAmount: "", boqItemId: "" });
  const [showIssueForm, setShowIssueForm] = useState(false);

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/projects/flow?projectId=${encodeURIComponent(projectId)}`);
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error || raw?.message || "Failed to load Track & Control.");
      if (seq !== loadSeq.current) return;
      const data: AnyRecord = raw?.flow ?? raw?.data ?? raw ?? {};
      setFlow(data);
      const s: AnyRecord = data?.settings ?? data?.trackControl?.settings ?? {};
      setSettingsForm({
        warnPercent: String(num(s.warnPercent ?? s.project_overrun_warn_percent ?? s.overrunWarnPercent) || 90),
        mode: str(s.mode ?? s.project_overrun_mode ?? s.overrunMode) === "block" ? "block" : "warn_approval",
      });
    } catch (e: any) {
      if (seq !== loadSeq.current) return;
      setError(e?.message || "Failed to load Track & Control.");
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const post = useCallback(
    async (action: string, payload: AnyRecord, successMsg: string) => {
      if (busy) return false;
      try {
        setBusy(action + str(payload.issueId ?? payload.overrunIssueId));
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
        return true;
      } catch (e: any) {
        toast(e?.message || "Action failed.", "error");
        return false;
      } finally {
        setBusy(null);
      }
    },
    [projectId, load, onRefresh, toast, busy]
  );

  const tc: AnyRecord = flow?.trackControl ?? {};
  const totals: AnyRecord = tc?.totals ?? {};
  const perItem: AnyRecord[] = Array.isArray(tc?.perItem) ? tc.perItem : [];
  const perHead: AnyRecord[] = Array.isArray(tc?.perHead) ? tc.perHead : [];
  const issues: AnyRecord[] = Array.isArray(flow?.overrunIssues) ? flow.overrunIssues : [];
  const openIssues = issues.filter((i) => str(i?.status).toLowerCase() === "open");

  const quotedSale = num(totals.quotedSale) || num(project?.contractValue);
  const quotedCost = num(totals.quotedCost);
  const marginQuoted =
    totals.marginQuoted !== null && totals.marginQuoted !== undefined
      ? num(totals.marginQuoted)
      : quotedSale - quotedCost;
  const hasForecast = totals.marginForecast !== null && totals.marginForecast !== undefined;
  const marginForecast = num(totals.marginForecast);
  const marginErosion = marginQuoted - marginForecast;
  const forecastCost = num(totals.forecastFinalCost ?? totals.forecast);
  const warnPercentRaw = settingsForm.warnPercent.trim() === "" ? NaN : num(settingsForm.warnPercent);
  const warnPercent = Number.isFinite(warnPercentRaw) ? warnPercentRaw : 90;
  const signedPct = (v: unknown) => {
    const n = num(v);
    return `${n > 0 ? "+" : n < 0 ? "−" : ""}${pct(Math.abs(n))}`;
  };

  const visibleItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    const rank = (s: TrackStatus) => (s === "exceeding" ? 0 : s === "approaching" ? 1 : 2);
    return perItem
      .filter((i) => filter === "all" || trackStatus(i?.status) === filter)
      .filter(
        (i) =>
          !q ||
          str(i?.itemCode).toLowerCase().includes(q) ||
          str(i?.description).toLowerCase().includes(q) ||
          str(i?.category).toLowerCase().includes(q)
      )
      .sort((a, b) => rank(trackStatus(a?.status)) - rank(trackStatus(b?.status)));
  }, [perItem, filter, search]);

  if (loading && !flow) {
    return (
      <div className="space-y-4" aria-busy="true">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-24 rounded-xl bg-[#F4F4F5] animate-pulse" />
          ))}
        </div>
        <div className="h-64 rounded-xl bg-[#F4F4F5] animate-pulse" />
      </div>
    );
  }

  if (error && !flow) {
    return (
      <div className="bg-white rounded-xl border border-red-200 shadow-xs p-8 text-center space-y-3">
        <AlertTriangle className="w-8 h-8 text-red-500 mx-auto" />
        <div className="text-sm font-bold text-[#18181B]">Could not load Track &amp; Control</div>
        <p className="text-xs text-[#71717A] max-w-md mx-auto">{error}</p>
        <button type="button" onClick={load} className={btnPrimary}>
          <RefreshCw className="w-3.5 h-3.5" /> Retry
        </button>
      </div>
    );
  }

  const kpis: Array<{ label: string; value: string; sub?: string; cls?: string; subCls?: string }> = [
    { label: "Quoted sale (contract)", value: formatCurrency(quotedSale), sub: `Quoted cost ${formatCurrency(quotedCost)}` },
    { label: "Budget (all heads)", value: formatCurrency(num(totals.budget)), sub: `Committed ${formatCurrency(num(totals.committed))}` },
    {
      label: "Actual cost so far",
      value: formatCurrency(num(totals.actual)),
      sub: `Variance ${signedCurrency(totals.variance)} (${signedPct(totals.variancePercent)} of basis)`,
      subCls: cn("font-semibold", varianceCls(totals.variance)),
    },
    {
      label: "Forecast final cost",
      value: formatCurrency(forecastCost),
      sub: quotedCost <= 0
        ? "No quoted cost set"
        : forecastCost > quotedCost
          ? `${signedCurrency(forecastCost - quotedCost)} vs quoted cost`
          : "Within quoted cost",
      cls:
        quotedCost > 0 && forecastCost > quotedCost
          ? "text-red-700"
          : quotedCost > 0 && forecastCost < quotedCost
            ? "text-emerald-700"
            : "text-[#18181B]",
    },
  ];

  return (
    <div className="space-y-4 min-w-0 max-w-full">
      {/* ------------------------------------------------------------ header */}
      <div className="bg-white p-4 sm:p-5 rounded-xl border border-[#E4E4E7] shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
            <Gauge className="w-4 h-4 text-[#0D7A5F]" /> Track &amp; Control
            <StatusChip status={totals.status} />
          </h3>
          <p className="text-xs text-[#71717A] max-w-xl">
            Quoted vs committed vs actual, fed automatically from material requests, petty cash,
            expenses and PR/PO commitments. Warning at {warnPercent}% of quoted; overruns follow the
            setting below. No manual sheet.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {num(totals.exceedingCount ?? totals.overrunCount) > 0 && (
            <span className="text-[11px] font-bold px-2.5 py-1 rounded-full bg-red-50 text-red-700 border border-red-200">
              {num(totals.exceedingCount ?? totals.overrunCount)} exceeding
            </span>
          )}
          {num(totals.approachingCount) > 0 && (
            <span className="text-[11px] font-bold px-2.5 py-1 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
              {num(totals.approachingCount)} approaching
            </span>
          )}
          <button type="button" onClick={load} disabled={loading} className={btnGhost} aria-label="Refresh Track & Control">
            <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {error && flow && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 flex flex-wrap items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
          <p className="text-xs text-amber-900 flex-1 min-w-0 break-words">Could not refresh — showing last loaded figures. {error}</p>
          <button type="button" onClick={load} className={btnGhost}><RefreshCw className="w-3.5 h-3.5" /> Retry</button>
        </div>
      )}

      {perItem.length === 0 && perHead.length === 0 ? (
        <div className={cn(cardCls, "p-12 text-center space-y-2")}>
          <Gauge className="w-8 h-8 text-[#A1A1AA] mx-auto" />
          <div className="text-xs font-bold text-[#18181B]">Nothing to track yet</div>
          <p className="text-xs text-[#71717A] max-w-md mx-auto">
            Once the contract BOQ is locked and budget heads are saved, every material request,
            petty-cash entry, expense and purchase commitment lands here against its quoted line.
          </p>
        </div>
      ) : (
        <>
          {/* ---------------------------------------------------------- KPIs */}
          <div className="grid grid-cols-1 min-[480px]:grid-cols-2 lg:grid-cols-4 gap-3 min-w-0">
            {kpis.map((k) => (
              <div key={k.label} className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 min-w-0">
                <div className="text-[10px] uppercase font-bold tracking-wide text-[#71717A]">{k.label}</div>
                <div className={cn("mt-1 text-base sm:text-lg font-bold text-[#18181B] break-words", k.cls)}>{k.value}</div>
                {k.sub && <div className={cn("mt-0.5 text-[11px] text-[#71717A] break-words", k.subCls)}>{k.sub}</div>}
              </div>
            ))}
          </div>

          {/* ------------------------------------------------- margin erosion */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 sm:p-5 space-y-3">
            <h4 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
              <TrendingDown className="w-4 h-4 text-[#0D7A5F]" /> Margin — Quoted vs Forecast
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs min-w-0">
              <div>
                <div className="text-[10px] uppercase font-bold text-[#71717A]">Quoted margin</div>
                <div className="text-base font-bold text-[#18181B]">{formatCurrency(marginQuoted)}</div>
                <div className="text-[11px] text-[#71717A]">
                  {quotedSale > 0 ? pct((marginQuoted / quotedSale) * 100) : "—"} of contract sale
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase font-bold text-[#71717A]">Forecast margin</div>
                <div className={cn("text-base font-bold break-words", hasForecast && marginForecast > 0 ? "text-emerald-700" : hasForecast && marginForecast < 0 ? "text-red-700" : "text-[#18181B]")}>
                  {hasForecast ? formatCurrency(marginForecast) : "Unavailable"}
                </div>
                <div className="text-[11px] text-[#71717A]">
                  {hasForecast && quotedSale > 0 ? `${pct((marginForecast / quotedSale) * 100)} of contract sale` : "Forecast not computed yet"}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase font-bold text-[#71717A]">Margin erosion</div>
                <div className={cn("text-base font-bold break-words", hasForecast && marginErosion > 0 ? "text-red-700" : hasForecast && marginErosion < 0 ? "text-emerald-700" : "text-[#18181B]")}>
                  {hasForecast ? `${marginErosion > 0 ? "−" : marginErosion < 0 ? "+" : ""}${formatCurrency(Math.abs(marginErosion))}` : "Unavailable"}
                </div>
                <div className="text-[11px] text-[#71717A]">
                  {!hasForecast ? "Needs a forecast margin first" : marginErosion > 0 ? "Forecast cost is eating the quoted margin" : "Margin holding or improving"}
                </div>
              </div>
            </div>
            {marginQuoted > 0 && hasForecast && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 text-[10px] text-[#71717A]">
                  <span className="w-16 shrink-0 font-semibold">Quoted</span>
                  <div className="h-2 flex-1 rounded-full bg-[#F4F4F5] overflow-hidden">
                    <div className="h-full bg-[#0D7A5F] rounded-full" style={{ width: "100%" }} />
                  </div>
                </div>
                <div className="flex items-center gap-2 text-[10px] text-[#71717A]">
                  <span className="w-16 shrink-0 font-semibold">Forecast</span>
                  <div className="h-2 flex-1 rounded-full bg-[#F4F4F5] overflow-hidden">
                    <div
                      className={cn("h-full rounded-full", marginForecast >= marginQuoted ? "bg-[#0D7A5F]" : marginForecast >= 0 ? "bg-amber-500" : "bg-red-500")}
                      style={{ width: `${Math.min(100, Math.max(0, (marginForecast / marginQuoted) * 100))}%` }}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* ------------------------------------------------------ per head */}
          <div className={cardCls}>
            <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex items-center justify-between">
              <h4 className="text-xs font-bold text-[#52525B]">Variance by Budget Head</h4>
              <span className="text-xs text-[#71717A]">{perHead.length} heads</span>
            </div>
            <div className="overflow-x-auto max-w-full min-w-0">
              <table className="w-full min-w-[640px] text-xs">
                <thead>
                  <tr className="text-left text-[10px] uppercase tracking-wide text-[#71717A] border-b border-[#F4F4F5]">
                    <th className="px-3 py-2 font-bold whitespace-nowrap">Head</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Budget</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Quoted</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Committed</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Actual</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Variance</th>
                    <th className="px-2 py-2 font-bold whitespace-nowrap">Usage</th>
                    <th className="px-3 py-2 font-bold whitespace-nowrap">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F4F4F5]">
                  {perHead.map((h, i) => (
                    <tr key={str(h?.head) || i} className="hover:bg-[#FAFAFA]">
                      <td className="px-3 py-2.5 font-bold text-[#18181B] whitespace-nowrap">
                        {HEAD_LABELS[str(h?.head)] ?? titleCase(h?.head)}
                      </td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap">{formatCurrency(num(h?.budget))}</td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap">{formatCurrency(num(h?.quoted))}</td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap">{formatCurrency(num(h?.committed))}</td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap font-semibold">{formatCurrency(num(h?.actual))}</td>
                      <td className={cn("px-2 py-2.5 text-right whitespace-nowrap font-bold", varianceCls(h?.variance))}>
                        {signedCurrency(h?.variance)}
                        <span className="block text-[10px] font-semibold">{signedPct(h?.variancePercent)}</span>
                      </td>
                      <td className="px-2 py-2.5">
                        <UsageBar used={num(h?.actual) + num(h?.committed)} base={num(h?.budget) || num(h?.quoted)} baseLabel={num(h?.budget) > 0 ? "budget" : "quoted"} status={h?.status} />
                      </td>
                      <td className="px-3 py-2.5"><StatusChip status={h?.status} /></td>
                    </tr>
                  ))}
                  <tr className="bg-[#FAFAFA] border-t border-[#E4E4E7] font-bold text-[#18181B]">
                    <td className="px-3 py-2.5">Total</td>
                    <td className="px-2 py-2.5 text-right whitespace-nowrap">{formatCurrency(num(totals.budget))}</td>
                    <td className="px-2 py-2.5 text-right whitespace-nowrap">{formatCurrency(quotedCost)}</td>
                    <td className="px-2 py-2.5 text-right whitespace-nowrap">{formatCurrency(num(totals.committed))}</td>
                    <td className="px-2 py-2.5 text-right whitespace-nowrap">{formatCurrency(num(totals.actual))}</td>
                    <td className={cn("px-2 py-2.5 text-right whitespace-nowrap", varianceCls(totals.variance))}>
                      {signedCurrency(totals.variance)}
                      <span className="block text-[10px]">{signedPct(totals.variancePercent)}</span>
                    </td>
                    <td className="px-2 py-2.5">
                      <UsageBar used={num(totals.actual) + num(totals.committed)} base={num(totals.budget) || quotedCost} baseLabel={num(totals.budget) > 0 ? "budget" : "quoted cost"} status={totals.status} />
                    </td>
                    <td className="px-3 py-2.5"><StatusChip status={totals.status} /></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* ------------------------------------------------------ per item */}
          <div className={cardCls}>
            <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-col sm:flex-row sm:items-center gap-3 justify-between">
              <h4 className="text-xs font-bold text-[#52525B]">
                Variance by BOQ Item <span className="font-normal text-[#71717A]">({visibleItems.length} of {perItem.length})</span>
              </h4>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-0 flex-1 sm:flex-none">
                  <Search className="w-3.5 h-3.5 text-[#A1A1AA] absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    className={cn(inputCls, "pl-8 w-full sm:w-44 min-w-0")}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search code / item…"
                  />
                </div>
                {(["all", "approaching", "exceeding"] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setFilter(f)}
                    className={cn(
                      "h-8 px-2.5 rounded-lg border text-xs font-semibold transition",
                      filter === f
                        ? "bg-[#0D7A5F] border-[#0D7A5F] text-white"
                        : "bg-white border-[#D4D4D8] text-[#52525B] hover:bg-[#F4F4F5]"
                    )}
                  >
                    {titleCase(f)}
                  </button>
                ))}
              </div>
            </div>
            <div className="overflow-x-auto max-w-full min-w-0">
              <table className="w-full min-w-[920px] text-xs">
                <thead>
                  <tr className="text-left text-[10px] uppercase tracking-wide text-[#71717A] border-b border-[#F4F4F5]">
                    <th className="px-3 py-2 font-bold whitespace-nowrap">BOQ Item</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Quoted</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Quoted cost</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Committed</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Actual</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Variance</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Forecast</th>
                    <th className="px-2 py-2 font-bold text-right whitespace-nowrap">Margin Q → F</th>
                    <th className="px-2 py-2 font-bold whitespace-nowrap">Usage</th>
                    <th className="px-3 py-2 font-bold whitespace-nowrap">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F4F4F5]">
                  {visibleItems.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="px-4 py-8 text-center text-[#71717A]">
                        No items match this filter.
                      </td>
                    </tr>
                  ) : (
                    visibleItems.map((item, i) => (
                      <tr key={str(item?.boqItemId) || str(item?.itemCode) || i} className="hover:bg-[#FAFAFA]">
                        <td className="px-3 py-2.5 min-w-[160px] max-w-[220px] break-words">
                          <span className="font-mono font-bold text-[#0D7A5F]">{str(item?.itemCode) || "—"}</span>
                          <span className="block text-[#18181B] font-medium">{str(item?.description) || "—"}</span>
                          <span className="block text-[10px] text-[#71717A]">
                            {[str(item?.category), item?.quotedQty ? `${num(item.quotedQty).toLocaleString("en-PK")} × ${formatCurrency(num(item.quotedRate))}` : ""]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </td>
                        <td className="px-2 py-2.5 text-right whitespace-nowrap">{formatCurrency(num(item?.quotedAmount))}</td>
                        <td className="px-2 py-2.5 text-right whitespace-nowrap">{formatCurrency(num(item?.costQuoted))}</td>
                        <td className="px-2 py-2.5 text-right whitespace-nowrap">{formatCurrency(num(item?.committed))}</td>
                        <td className="px-2 py-2.5 text-right whitespace-nowrap font-semibold">{formatCurrency(num(item?.actual))}</td>
                        <td className={cn("px-2 py-2.5 text-right whitespace-nowrap font-bold", varianceCls(item?.variance))}>
                          {signedCurrency(item?.variance)}
                          <span className="block text-[10px] font-semibold">{pct(item?.variancePercent)}</span>
                        </td>
                        <td className="px-2 py-2.5 text-right whitespace-nowrap">{formatCurrency(num(item?.forecast))}</td>
                        <td className="px-2 py-2.5 text-right whitespace-nowrap">
                          {formatCurrency(num(item?.marginQuoted))}
                          <span className={cn("block font-bold", num(item?.marginForecast) < num(item?.marginQuoted) ? "text-red-700" : num(item?.marginForecast) > num(item?.marginQuoted) ? "text-emerald-700" : "text-[#52525B]")}>
                            → {formatCurrency(num(item?.marginForecast))}
                          </span>
                        </td>
                        <td className="px-2 py-2.5">
                          <UsageBar used={num(item?.actual) + num(item?.committed)} base={num(item?.costQuoted) || num(item?.quotedAmount)} baseLabel="quoted cost" status={item?.status} />
                        </td>
                        <td className="px-3 py-2.5"><StatusChip status={item?.status} /></td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* ------------------------------------------------------ overrun log */}
      <div className={cardCls}>
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-xs font-bold text-[#52525B] flex items-center gap-2">
            <AlertOctagon className="w-4 h-4 text-red-500" /> Overrun Issues
            {openIssues.length > 0 && (
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200">
                {openIssues.length} open
              </span>
            )}
          </h4>
          {canManage ? (
            <button id="project-track-create" type="button" className={btnGhost} onClick={() => setShowIssueForm((v) => !v)}>
              <Plus className="w-3.5 h-3.5" /> Log overrun issue
            </button>
          ) : (
            <span className="text-[11px] text-[#71717A] italic">
              View only — logging an overrun issue needs the projects.manage permission.
            </span>
          )}
        </div>

        {showIssueForm && canManage && (
          <div className="p-4 border-b border-[#F4F4F5] grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div>
              <label className={labelCls}>Title</label>
              <input className={inputCls} value={issueForm.title}
                onChange={(e) => setIssueForm({ ...issueForm, title: e.target.value })}
                placeholder="e.g. Copper pipe rate increased" />
            </div>
            <div>
              <label className={labelCls}>Budget head</label>
              <select className={inputCls} value={issueForm.head}
                onChange={(e) => setIssueForm({ ...issueForm, head: e.target.value })}>
                {Object.entries(HEAD_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>BOQ item (optional)</label>
              <select className={inputCls} value={issueForm.boqItemId}
                onChange={(e) => setIssueForm({ ...issueForm, boqItemId: e.target.value })}>
                <option value="">— Whole project / head —</option>
                {perItem.map((item, i) => (
                  <option key={str(item?.boqItemId || item?.id) || i} value={str(item?.boqItemId || item?.id)}>
                    {str(item?.itemCode) || "BOQ"} — {str(item?.description)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>Reason</label>
              <input className={inputCls} value={issueForm.reason}
                onChange={(e) => setIssueForm({ ...issueForm, reason: e.target.value })}
                placeholder="Why cost is going over quoted…" />
            </div>
            <div>
              <label className={labelCls}>Quoted amount (PKR)</label>
              <input type="number" min="0" step="any" className={inputCls} value={issueForm.quotedAmount}
                onChange={(e) => setIssueForm({ ...issueForm, quotedAmount: e.target.value })} placeholder="0" />
            </div>
            <div>
              <label className={labelCls}>Actual / expected amount (PKR)</label>
              <input type="number" min="0" step="any" className={inputCls} value={issueForm.actualAmount}
                onChange={(e) => setIssueForm({ ...issueForm, actualAmount: e.target.value })} placeholder="0" />
            </div>
            <div className="flex items-end gap-2">
              <button type="button" disabled={busy !== null || !issueForm.title.trim() || !issueForm.reason.trim()}
                className={btnPrimary}
                onClick={async () => {
                  if (num(issueForm.quotedAmount) < 0 || num(issueForm.actualAmount) < 0) {
                    toast("Quoted/actual amounts cannot be negative.", "error");
                    return;
                  }
                  if (num(issueForm.actualAmount) <= num(issueForm.quotedAmount)) {
                    toast("Actual amount must exceed the quoted amount for an overrun issue.", "error");
                    return;
                  }
                  const ok = await post("overrun_issue_create", {
                    title: issueForm.title.trim(),
                    reason: issueForm.reason.trim(),
                    head: issueForm.head,
                    boqItemId: issueForm.boqItemId || undefined,
                    quotedAmount: num(issueForm.quotedAmount),
                    actualAmount: num(issueForm.actualAmount),
                  }, "Overrun issue logged for approval.");
                  if (ok) {
                    setIssueForm({ title: "", reason: "", head: "material", quotedAmount: "", actualAmount: "", boqItemId: "" });
                    setShowIssueForm(false);
                  }
                }}>
                Submit for approval
              </button>
              <button type="button" className={btnGhost} onClick={() => setShowIssueForm(false)}>Cancel</button>
            </div>
          </div>
        )}

        {issues.length === 0 ? (
          <p className="p-8 text-center text-xs text-[#71717A]">
            No overrun issues. When a material request or petty entry pushes an item/head over its
            quoted amount, an issue is raised here for PM/manager approval to proceed.
            {!canManage && " Logging one manually needs the projects.manage permission."}
          </p>
        ) : (
          <div className="divide-y divide-[#F4F4F5]">
            {issues.map((issue, i) => {
              const status = str(issue?.status || "open").toLowerCase();
              const over = num(issue?.actualAmount) - num(issue?.quotedAmount);
              return (
                <div key={str(issue?.id) || i} className="p-4 flex flex-col sm:flex-row sm:items-center gap-3 hover:bg-[#FAFAFA]">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-bold text-[#18181B]">{str(issue?.title) || "Overrun"}</span>
                      <span className={cn(
                        "text-[10px] font-bold px-2 py-0.5 rounded-full border",
                        status === "approved" || status === "resolved"
                          ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                          : status === "rejected"
                            ? "bg-red-50 text-red-700 border-red-200"
                            : "bg-amber-50 text-amber-700 border-amber-200"
                      )}>
                        {titleCase(status)}
                      </span>
                      {issue?.head && (
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B] border border-[#E4E4E7]">
                          {HEAD_LABELS[str(issue.head)] ?? titleCase(issue.head)}
                        </span>
                      )}
                    </div>
                    {issue?.reason && <p className="mt-1 text-xs text-[#52525B]">{str(issue.reason)}</p>}
                    <p className="mt-1 text-[11px] text-[#71717A]">
                      Quoted {formatCurrency(num(issue?.quotedAmount))} → actual {formatCurrency(num(issue?.actualAmount))}
                      {over !== 0 && <strong className={over > 0 ? " text-red-700" : " text-emerald-700"}> ({signedCurrency(over)})</strong>}
                      {issue?.requestedBy ? ` · raised by ${str(issue.requestedBy)}` : ""}
                      {issue?.createdAt ? ` · ${formatDate(issue.createdAt)}` : ""}
                      {issue?.approvedBy ? ` · decided by ${str(issue.approvedBy)}` : ""}
                    </p>
                  </div>
                  {status === "open" && canDecideOverrun && (
                    <div className="flex flex-wrap gap-2 min-w-0">
                      <button type="button" disabled={busy !== null} className={btnPrimary}
                        onClick={() => post("overrun_issue_decide",
                          { issueId: issue.id, overrunIssueId: issue.id, decision: "approve", approve: true },
                          "Overrun approved — work can proceed.")}>
                        <CheckCircle2 className="w-3.5 h-3.5" /> Approve to proceed
                      </button>
                      <button type="button" disabled={busy !== null}
                        className="h-8 px-2.5 rounded-lg border border-red-300 bg-white hover:bg-red-50 text-xs font-semibold text-red-700 inline-flex items-center gap-1.5 transition disabled:opacity-50"
                        onClick={() => post("overrun_issue_decide",
                          { issueId: issue.id, overrunIssueId: issue.id, decision: "reject", approve: false },
                          "Overrun rejected.")}>
                        <XCircle className="w-3.5 h-3.5" /> Reject
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ---------------------------------------------------------- settings */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 sm:p-5 space-y-4">
        <h4 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
          <Settings2 className="w-4 h-4 text-[#0D7A5F]" /> Overrun Control Settings
          <span className="text-[10px] font-semibold text-[#71717A]">applies to all projects</span>
        </h4>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className={labelCls}>Warning threshold (% of quoted)</label>
            <div className="flex items-center gap-3">
              <input
                type="number" min="1" max="100" step="1"
                className={cn(inputCls, "w-24 shrink-0")}
                value={settingsForm.warnPercent}
                disabled={!canEditSettings}
                onChange={(e) => setSettingsForm({ ...settingsForm, warnPercent: e.target.value })}
              />
              <input
                type="range" min="50" max="100" step="1"
                className="flex-1 min-w-0 accent-[#0D7A5F]"
                value={Math.min(100, Math.max(50, warnPercent))}
                disabled={!canEditSettings}
                onChange={(e) => setSettingsForm({ ...settingsForm, warnPercent: e.target.value })}
                aria-label="Warning threshold percent"
              />
            </div>
            <p className="mt-1 text-[11px] text-[#71717A]">
              Items/heads turn <strong className="text-amber-700">Approaching</strong> at {warnPercent}% of quoted
              and <strong className="text-red-700">Exceeding</strong> past 100%.
            </p>
          </div>
          <div>
            <label className={labelCls}>When a request would go over quoted</label>
            <div className="space-y-2">
              {(
                [
                  ["warn_approval", "Warn + approval", "Raise an overrun issue; PM/manager approves to proceed."],
                  ["block", "Block", "Stop the request until an approved overrun issue exists."],
                ] as const
              ).map(([value, label, desc]) => (
                <label
                  key={value}
                  className={cn(
                    "flex items-start gap-2.5 rounded-lg border px-3 py-2 cursor-pointer transition",
                    settingsForm.mode === value ? "border-[#0D7A5F] bg-[#0D7A5F]/5" : "border-[#E4E4E7] hover:bg-[#FAFAFA]",
                    !canEditSettings && "cursor-not-allowed opacity-70"
                  )}
                >
                  <input
                    type="radio" name="overrun-mode" className="mt-0.5 accent-[#0D7A5F]"
                    checked={settingsForm.mode === value}
                    disabled={!canEditSettings}
                    onChange={() => setSettingsForm({ ...settingsForm, mode: value })}
                  />
                  <span className="text-xs text-[#52525B]">
                    <strong className="text-[#18181B]">{label}</strong> — {desc}
                  </span>
                </label>
              ))}
            </div>
          </div>
        </div>
        {canEditSettings ? (
          <button
            type="button"
            disabled={busy !== null || !Number.isFinite(warnPercentRaw) || warnPercentRaw < 1 || warnPercentRaw > 100}
            className={btnPrimary}
            onClick={() => {
              if (!window.confirm(
                `Save overrun settings for ALL projects? Warning at ${warnPercentRaw}% of quoted, mode: ${settingsForm.mode === "block" ? "Block (requests stop)" : "Warn + approval"}.`
              )) return;
              post("update_track_settings", {
                warnPercent: warnPercentRaw,
                mode: settingsForm.mode,
                project_overrun_warn_percent: warnPercentRaw,
                project_overrun_mode: settingsForm.mode,
              }, "Track & Control settings saved.");
            }}
          >
            Save settings (all projects)
          </button>
        ) : (
          <p className="text-[11px] text-[#71717A]">View only — these are global settings; changing them needs an admin/manager role or the settings.accounting permission.</p>
        )}
      </div>
    </div>
  );
}
