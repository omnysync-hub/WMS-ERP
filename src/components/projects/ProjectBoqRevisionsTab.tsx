"use client";

/**
 * ProjectBoqRevisionsTab — BOQ R0/R1/R2… approval chain (flow steps 2–3).
 *
 * A revision never overwrites an earlier one: each is a read-only snapshot
 * with its approval history. The revision the client approves becomes the
 * locked contract BOQ. Consumes GET/POST /api/projects/flow; all reads are
 * defensive so partial payloads render instead of crashing.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BadgeCheck,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Lock,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import toastNotify from "@/lib/toast";
import { printDocument, escapeHtml } from "@/components/projects/projectUiUtils";
import { askConfirm, askText } from "@/lib/dialog";

export interface ProjectBoqRevisionsTabProps {
  projectId: string;
  project?: { id: string; projectNumber?: string; name?: string; contractValue?: number | null; boqItems?: AnyRecord[] } | null;
  /** Optional permission override; defaults to useRole().hasPermission. */
  can?: (permissionKey: string) => boolean;
  boqItemCount?: number;
  onRefresh?: () => void;
  showToast?: (msg: string, type: "success" | "error" | "info") => void;
}

type AnyRecord = Record<string, any>;

const inputCls =
  "h-9 px-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-9 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50 disabled:cursor-not-allowed";
const btnGhost =
  "h-9 px-3 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-sm font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50 disabled:cursor-not-allowed";
const btnDanger =
  "h-9 px-3 rounded-lg border border-red-300 bg-white hover:bg-red-50 text-sm font-semibold text-red-700 inline-flex items-center gap-1.5 transition disabled:opacity-50 disabled:cursor-not-allowed";

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

const STATUS_META: Record<string, { label: string; cls: string }> = {
  draft: { label: "Draft", cls: "bg-[#F4F4F5] text-[#52525B] border-[#E4E4E7]" },
  waiting_approval: { label: "Waiting for manager approval", cls: "bg-amber-50 text-amber-700 border-amber-200" },
  manager_approved: { label: "Manager approved — with client", cls: "bg-blue-50 text-blue-700 border-blue-200" },
  client_approved: { label: "Client approved", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  contract: { label: "Contract BOQ — locked", cls: "bg-emerald-100 text-emerald-800 border-emerald-300" },
  rejected: { label: "Rejected", cls: "bg-red-50 text-red-700 border-red-200" },
  superseded: { label: "Superseded", cls: "bg-[#F4F4F5] text-[#71717A] border-[#E4E4E7]" },
};

function revisionItems(rev: AnyRecord): AnyRecord[] {
  const raw = rev?.items;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function itemMarginPercent(item: AnyRecord): number {
  // Markup on cost. An explicit 0 is respected, not recomputed.
  if (item?.marginPercent !== null && item?.marginPercent !== undefined && item?.marginPercent !== "") {
    return num(item.marginPercent);
  }
  const cost = num(item?.costRate);
  const sale = num(item?.unitRate);
  if (cost <= 0) return 0;
  return ((sale - cost) / cost) * 100;
}

export default function ProjectBoqRevisionsTab({
  projectId,
  project,
  can,
  boqItemCount,
  onRefresh,
  showToast,
}: ProjectBoqRevisionsTabProps) {
  const { hasPermission } = useRole();
  const canDo = can ?? hasPermission;
  const canManage = canDo("projects.manage") || canDo("projects.boq_create"); // sales/estimator create+submit; approval separate
  const canApprove = canDo("projects.boq_approve");
  const canLock = canDo("projects.manage") || canApprove; // server: manage/PM/boq_approve, not boq_create

  const toast = useCallback(
    (msg: string, type: "success" | "error" | "info" = "success") => {
      if (showToast) showToast(msg, type);
      else if (type === "error") toastNotify.error(msg);
      else if (type === "info") toastNotify.info(msg);
      else toastNotify.success(msg);
    },
    [showToast]
  );

  const [revisions, setRevisions] = useState<AnyRecord[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [newNotes, setNewNotes] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  type DraftLine = { itemCode: string; description: string; unit: string; plannedQty: string; costRate: string; unitRate: string; marginPercent: string; category: string };
  const blankLine = (): DraftLine => ({ itemCode: "", description: "", unit: "unit", plannedQty: "1", costRate: "", unitRate: "", marginPercent: "", category: "material" });
  const [draftLines, setDraftLines] = useState<DraftLine[]>([blankLine()]);
  const seedEditor = (source: AnyRecord | undefined) => {
    // R0 seeds from the BOQ tab items (fix D, QA 01): with no earlier
    // revision the editor opened blank despite BOQ lines existing.
    const boqSeed = (project?.boqItems ?? []).filter(
      (it) => !(Number(it?.version) === 0 && it?.changeOrderRef) && str(it?.description)
    );
    const items = source ? revisionItems(source) : boqSeed;
    setDraftLines(
      items.length
        ? items.map((it) => ({
            itemCode: str(it.itemCode), description: str(it.description), unit: str(it.unit) || "unit",
            plannedQty: str(it.plannedQty ?? 1), costRate: num(it.costRate) > 0 ? str(it.costRate) : "", unitRate: str(it.unitRate ?? ""),
            marginPercent: "", category: str(it.category) || "material",
          }))
        : [blankLine()]
    );
  };

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/projects/flow?projectId=${encodeURIComponent(projectId)}`);
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error || raw?.message || "Failed to load BOQ revisions.");
      const data: AnyRecord = raw?.flow ?? raw?.data ?? raw ?? {};
      if (seq !== loadSeq.current) return;
      const list: AnyRecord[] = Array.isArray(data?.revisions) ? data.revisions : [];
      setRevisions([...list].sort((a, b) => num(b?.revisionNo) - num(a?.revisionNo)));
    } catch (e: any) {
      if (seq !== loadSeq.current) return;
      setError(e?.message || "Failed to load BOQ revisions.");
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
        setBusy(action + str(payload.revisionId));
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

  const contractRevision = useMemo(
    () => (revisions ?? []).find((r) => str(r?.status).toLowerCase() === "contract"),
    [revisions]
  );
  const openRevision = useMemo(
    () => (revisions ?? []).find((r) => ["draft", "waiting_approval", "manager_approved"].includes(str(r?.status).toLowerCase())),
    [revisions]
  );
  const nextRevisionNo = useMemo(
    () => (revisions && revisions.length > 0 ? Math.max(...revisions.map((r) => num(r?.revisionNo))) + 1 : 0),
    [revisions]
  );

  if (loading && revisions === null) {
    return (
      <div className="space-y-4" aria-busy="true">
        <div className="h-24 rounded-xl bg-[#F4F4F5] animate-pulse" />
        <div className="h-40 rounded-xl bg-[#F4F4F5] animate-pulse" />
      </div>
    );
  }

  if (error && revisions === null) {
    return (
      <div className="bg-white rounded-xl border border-red-200 shadow-xs p-8 text-center space-y-3">
        <AlertTriangle className="w-8 h-8 text-red-500 mx-auto" />
        <div className="text-sm font-bold text-[#18181B]">Could not load BOQ revisions</div>
        <p className="text-xs text-[#71717A] max-w-md mx-auto">{error}</p>
        <button type="button" onClick={load} className={btnPrimary}>
          <RefreshCw className="w-3.5 h-3.5" /> Retry
        </button>
      </div>
    );
  }

  const list = revisions ?? [];

  return (
    <div className="space-y-4">
      {/* ---------------------------------------------------------- header */}
      <div className="bg-white p-4 sm:p-5 rounded-xl border border-[#E4E4E7] shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <h3 className="text-sm font-bold text-[#18181B] flex flex-wrap items-center gap-2">
            <GitBranch className="w-4 h-4 text-[#0D7A5F]" />
            BOQ revisions
            {contractRevision && (
              <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300 inline-flex items-center gap-1">
                <Lock className="w-3 h-3" /> Contract: R{num(contractRevision.revisionNo)}
              </span>
            )}
          </h3>
          <p className="text-xs text-[#71717A] max-w-xl">
            The manager approves first, then the client. For any change, make a new revision. Old ones are kept.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button type="button" onClick={load} disabled={loading} className={btnGhost} aria-label="Refresh revisions">
            <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} />
          </button>
          {!canManage && (
            <span className="text-xs text-[#71717A] italic">
              View only
            </span>
          )}
          {canManage && (
            <button id="project-revision-create" type="button" onClick={() => { if (!showCreate) seedEditor(contractRevision ?? list[0]); setShowCreate((v) => !v); }} className={btnPrimary}>
              <Plus className="w-3.5 h-3.5" /> New revision R{nextRevisionNo}
            </button>
          )}
        </div>
      </div>

      {error && revisions !== null && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 flex flex-wrap items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
          <p className="text-xs text-amber-900 flex-1 min-w-0 break-words">Could not refresh — showing last loaded revisions. {error}</p>
          <button type="button" onClick={load} className={btnGhost}><RefreshCw className="w-3.5 h-3.5" /> Retry</button>
        </div>
      )}

      {contractRevision && (
        <p className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3 flex gap-2">
          <Lock className="w-4 h-4 shrink-0" />
          <span>
            <strong>R{num(contractRevision.revisionNo)} is the contract BOQ and is locked</strong> at{" "}
            {formatCurrency(num(contractRevision.totalSale) || num(project?.contractValue))}. Track &amp; Control
            measures actual cost against it. A further client change starts a new revision through the same
            manager → client approval chain.
          </span>
        </p>
      )}

      {showCreate && canManage && (
        <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 sm:p-5 space-y-3">
          <div className="text-xs font-bold text-[#18181B]">
            Create revision R{nextRevisionNo} — edit the lines here
          </div>
          <p className="text-xs text-[#71717A]">
            Lines are copied from {contractRevision ? `contract R${num(contractRevision.revisionNo)}` : list.length ? "the latest revision" : "the BOQ tab items"}.
            Change the quantity, cost or sale rate. Fill any two of cost, sale and markup % and the third is worked out.
          </p>
          {openRevision && (
            <p className="text-xs font-semibold text-amber-700">
              R{num(openRevision.revisionNo)} is still {str(openRevision.status).replace(/_/g, " ")} — decide that one first, then make a new one.
            </p>
          )}
          <div className="overflow-x-auto max-w-full">
            <table className="w-full min-w-[820px] text-xs">
              <thead>
                <tr className="text-left text-[11px] text-[#71717A]">
                  <th className="py-1 pr-2">Code</th><th className="py-1 pr-2">Description *</th>
                  <th className="py-1 pr-2">Unit</th><th className="py-1 pr-2">Qty *</th>
                  <th className="py-1 pr-2">Cost rate</th><th className="py-1 pr-2">Sale rate</th>
                  <th className="py-1 pr-2">Markup %</th><th className="py-1 pr-2">Category</th><th className="py-1" />
                </tr>
              </thead>
              <tbody>
                {draftLines.map((line, i) => {
                  const set = (patch: Partial<DraftLine>) =>
                    setDraftLines((prev) => prev.map((l, j) => (j === i ? { ...l, ...patch } : l)));
                  const cost = num(line.costRate); const sale = num(line.unitRate);
                  const derived = cost > 0 && line.unitRate !== "" ? ((sale - cost) / cost) * 100 : null;
                  return (
                    <tr key={i} className="align-top">
                      <td className="py-1 pr-2 w-24"><input className={inputCls} value={line.itemCode} onChange={(e) => set({ itemCode: e.target.value })} placeholder={`BOQ-${String(i + 1).padStart(2, "0")}`} /></td>
                      <td className="py-1 pr-2 min-w-[180px]"><input className={inputCls} value={line.description} onChange={(e) => set({ description: e.target.value })} placeholder="Description" /></td>
                      <td className="py-1 pr-2 w-20"><input className={inputCls} value={line.unit} onChange={(e) => set({ unit: e.target.value })} /></td>
                      <td className="py-1 pr-2 w-20"><input type="number" min="0" step="any" className={inputCls} value={line.plannedQty} onChange={(e) => set({ plannedQty: e.target.value })} /></td>
                      <td className="py-1 pr-2 w-28"><input type="number" min="0" step="any" className={inputCls} value={line.costRate} onChange={(e) => set({ costRate: e.target.value, marginPercent: "" })} placeholder="Cost" /></td>
                      <td className="py-1 pr-2 w-28"><input type="number" min="0" step="any" className={inputCls} value={line.unitRate} onChange={(e) => set({ unitRate: e.target.value })} placeholder="Sale" /></td>
                      <td className="py-1 pr-2 w-24">
                        <input type="number" step="any" className={inputCls} value={line.marginPercent}
                          onChange={(e) => set({ marginPercent: e.target.value, costRate: "" })}
                          placeholder={derived !== null ? derived.toFixed(1) : "25"} />
                      </td>
                      <td className="py-1 pr-2 w-28">
                        <select className={inputCls} value={line.category} onChange={(e) => set({ category: e.target.value })}>
                          {["material", "labour", "subcontract", "equipment", "transport", "petty_cash", "other"].map((c) => (
                            <option key={c} value={c}>{c}</option>
                          ))}
                        </select>
                      </td>
                      <td className="py-1">
                        <button type="button" className={btnGhost} disabled={draftLines.length === 1}
                          onClick={() => setDraftLines((prev) => prev.filter((_, j) => j !== i))} aria-label="Remove line">
                          <XCircle className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <button type="button" className={btnGhost} onClick={() => setDraftLines((prev) => [...prev, blankLine()])}>
              <Plus className="w-3.5 h-3.5" /> Add line
            </button>
            <span className="text-[#71717A]">
              Sale total <strong className="text-[#0D7A5F]">{formatCurrency(draftLines.reduce((sum, l) => sum + num(l.plannedQty) * num(l.unitRate), 0))}</strong>
              {" · "}Cost total <strong className="text-[#18181B]">{formatCurrency(draftLines.reduce((sum, l) => sum + num(l.plannedQty) * num(l.costRate), 0))}</strong>
            </span>
          </div>
          <input
            className={inputCls}
            value={newNotes}
            onChange={(e) => setNewNotes(e.target.value)}
            placeholder={nextRevisionNo > 0 ? "Reason for revision (required) — e.g. Client asked 5% discount on units" : "Revision note (optional for R0)"}
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy !== null || Boolean(openRevision)}
              className={btnPrimary}
              onClick={async () => {
                const items = draftLines
                  .filter((l) => l.description.trim())
                  .map((l) => ({
                    itemCode: l.itemCode.trim() || undefined,
                    description: l.description.trim(),
                    unit: l.unit.trim() || "unit",
                    plannedQty: num(l.plannedQty) || 1,
                    ...(l.costRate !== "" ? { costRate: num(l.costRate) } : {}),
                    ...(l.unitRate !== "" ? { unitRate: num(l.unitRate) } : {}),
                    ...(l.marginPercent !== "" ? { marginPercent: num(l.marginPercent) } : {}),
                    category: l.category,
                  }));
                if (!items.length) { toast("Add at least one BOQ line with a description.", "error"); return; }
                if (nextRevisionNo > 0 && !newNotes.trim()) { toast("A reason for this revision is required.", "error"); return; }
                const ok = await post("create_boq_revision", { items, notes: newNotes.trim() || null },
                  `Revision R${nextRevisionNo} created. Submit it for manager approval.`);
                if (ok) {
                  setNewNotes("");
                  setShowCreate(false);
                }
              }}
            >
              Create R{nextRevisionNo} draft
            </button>
            <button type="button" className={btnGhost} onClick={() => setShowCreate(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* ---------------------------------------------------------- list */}
      {list.length === 0 ? (
        <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-12 text-center space-y-2">
          <ShieldCheck className="w-8 h-8 text-[#A1A1AA] mx-auto" />
          <div className="text-xs font-bold text-[#18181B]">No BOQ revision yet</div>
          <p className="text-xs text-[#71717A] max-w-sm mx-auto">
            {canManage
              ? "Add the items on the BOQ page, then save them here as R0 and send it for approval."
              : "The project manager has not saved one yet."}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {list.map((rev) => {
            const status = str(rev?.status || "draft").toLowerCase();
            const meta = STATUS_META[status] ?? { label: status, cls: "bg-[#F4F4F5] text-[#52525B] border-[#E4E4E7]" };
            const items = revisionItems(rev);
            const totalCost = num(rev?.totalCost) || items.reduce((s, i) => s + num(i.plannedQty) * num(i.costRate), 0);
            const totalSale = num(rev?.totalSale) || items.reduce((s, i) => s + num(i.plannedQty) * num(i.unitRate), 0);
            const marginAmount = totalSale - totalCost;
            const marginPct = totalCost > 0 ? (marginAmount / totalCost) * 100 : 0;
            const lineCost = items.reduce((s, i) => s + num(i.plannedQty) * num(i.costRate), 0);
            const lineSale = items.reduce((s, i) => s + num(i.plannedQty) * num(i.unitRate), 0);
            const totalsDiffer = items.length > 0 && (Math.abs(lineCost - totalCost) > 0.01 || Math.abs(lineSale - totalSale) > 0.01);
            const isOpen = expanded === str(rev?.id);
            const immutable = status !== "draft";
            const revBusy = busy !== null && busy.endsWith(str(rev?.id));

            return (
              <article
                key={str(rev?.id) || `r${num(rev?.revisionNo)}`}
                className={cn(
                  "bg-white rounded-xl border shadow-xs overflow-hidden",
                  status === "contract" ? "border-emerald-300" : "border-[#E4E4E7]",
                  status === "superseded" && "opacity-75"
                )}
              >
                <div className="p-4 flex flex-col lg:flex-row lg:items-center gap-3">
                  <button
                    type="button"
                    className="flex items-center gap-3 text-left min-w-0 flex-1"
                    onClick={() => setExpanded(isOpen ? null : str(rev?.id))}
                    aria-expanded={isOpen}
                  >
                    {isOpen ? <ChevronDown className="w-4 h-4 text-[#71717A] shrink-0" /> : <ChevronRight className="w-4 h-4 text-[#71717A] shrink-0" />}
                    <span className="tabular-nums text-sm font-bold px-2.5 py-1 rounded-lg bg-purple-50 text-purple-700 border border-purple-200 shrink-0">
                      R{num(rev?.revisionNo)}
                    </span>
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className={cn("text-[11px] font-bold px-2 py-0.5 rounded-full border inline-flex items-center gap-1", meta.cls)}>
                          {status === "contract" && <Lock className="w-3 h-3" />}
                          {meta.label}
                        </span>
                        {status !== "contract" && (
                          <span className="text-[11px] font-semibold text-[#71717A] inline-flex items-center gap-1">
                            <Lock className="w-3 h-3" /> Read only{status === "draft" ? " (discard to redo)" : ""}
                          </span>
                        )}
                      </span>
                      <span className="block mt-1 text-xs text-[#71717A] truncate">
                        {items.length} items
                        {rev?.createdBy ? ` · by ${str(rev.createdBy)}` : ""}
                        {rev?.createdAt ? ` · ${formatDate(rev.createdAt)}` : ""}
                        {rev?.notes ? ` · ${str(rev.notes)}` : ""}
                      </span>
                    </span>
                  </button>

                  {(totalSale > 0 || totalCost > 0) && <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs shrink-0 max-w-full pl-7 lg:pl-0">
                    <span className="text-[#71717A]">
                      Cost <strong className="block text-sm text-[#18181B]">{totalCost > 0 ? formatCurrency(totalCost) : "Not entered"}</strong>
                    </span>
                    <span className="text-[#71717A]">
                      Sale <strong className="block text-sm text-[#0D7A5F]">{formatCurrency(totalSale)}</strong>
                    </span>
                    {totalCost > 0 && (
                      <span className="text-[#71717A]">
                        Profit{" "}
                        <strong className={cn("block text-sm", marginAmount >= 0 ? "text-emerald-700" : "text-red-700")}>
                          {formatCurrency(marginAmount)} ({marginPct.toFixed(1)}%)
                        </strong>
                      </span>
                    )}
                  </div>}
                </div>

                {/* approval history + actions */}
                <div className="px-4 pb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="text-xs text-[#71717A] space-y-0.5 pl-7 sm:pl-10 min-w-0 break-words">
                    <div>
                      Manager:{" "}
                      {rev?.managerApprovedBy
                        ? <strong className="text-[#18181B]">{str(rev.managerApprovedBy)}{rev?.managerApprovedAt ? ` · ${formatDate(rev.managerApprovedAt)}` : ""}</strong>
                        : status === "rejected" ? "not approved" : "pending"}
                    </div>
                    <div>
                      Client:{" "}
                      {rev?.clientApprovedBy
                        ? <strong className="text-[#18181B]">{str(rev.clientApprovedBy)}{rev?.clientApprovedAt ? ` · ${formatDate(rev.clientApprovedAt)}` : ""}</strong>
                        : status === "rejected" ? "not approved" : "pending"}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2 pl-7 sm:pl-0">
                    {status === "draft" && canManage && (
                      <>
                        <button type="button" disabled={busy !== null} className={btnPrimary}
                          onClick={() => post("submit_revision", { revisionId: rev.id }, `R${num(rev.revisionNo)} submitted for manager approval.`)}>
                          <Send className="w-3.5 h-3.5" /> Submit for approval
                        </button>
                        <button type="button" disabled={busy !== null} className={btnDanger}
                          onClick={async () => {
                            if (!(await askConfirm(`Discard draft R${num(rev.revisionNo)}? It was never submitted, so the R number is freed.`, { confirmLabel: "Discard draft", danger: true }))) return;
                            post("discard_draft_revision", { revisionId: rev.id }, `Draft R${num(rev.revisionNo)} discarded.`);
                          }}>
                          <XCircle className="w-3.5 h-3.5" /> Discard draft
                        </button>
                      </>
                    )}
                    <button type="button" className={btnGhost}
                      onClick={() => {
                        const rows = items.map((it) => `<tr><td>${escapeHtml(str(it.itemCode))}</td><td>${escapeHtml(str(it.description))}</td><td>${escapeHtml(str(it.unit))}</td><td class="r">${num(it.plannedQty).toLocaleString("en-PK")}</td><td class="r">${formatCurrency(num(it.unitRate))}</td><td class="r">${formatCurrency(num(it.plannedQty) * num(it.unitRate))}</td></tr>`).join("");
                        if (!printDocument(`BOQ Quotation R${num(rev.revisionNo)}`, `<h1>BOQ / Quotation — Revision R${num(rev.revisionNo)}</h1><div class="sub">${escapeHtml(str(project?.projectNumber))} ${escapeHtml(str(project?.name))} · ${escapeHtml(meta.label)}</div><table><tr><th>Code</th><th>Description</th><th>Unit</th><th class="r">Qty</th><th class="r">Rate</th><th class="r">Amount</th></tr>${rows}<tr><td colspan="5"><strong>Total</strong></td><td class="r"><strong>${formatCurrency(totalSale)}</strong></td></tr></table><p style="margin-top:24px">Terms as per contract. Client approval signature: ______________________</p>`))
                          toast("Allow pop-ups to print the quotation.", "error");
                      }}>
                      Print quotation (sale only)
                    </button>
                    {status === "waiting_approval" && canApprove && (
                      <>
                        <button type="button" disabled={busy !== null} className={btnPrimary}
                          onClick={() => post("manager_approve_revision", { revisionId: rev.id }, `R${num(rev.revisionNo)} manager-approved. It can now go to the client.`)}>
                          <BadgeCheck className="w-3.5 h-3.5" /> Manager approve
                        </button>
                        <button type="button" disabled={busy !== null} className={btnDanger}
                          onClick={async () => {
                            const reason = (await askText(`Why is R${num(rev.revisionNo)} being rejected?`, { confirmLabel: "Reject", danger: true, required: true }));
                            if (reason === null) return;
                            if (!reason.trim()) { toast("A reason is required to reject a revision.", "error"); return; }
                            post("reject_revision", { revisionId: rev.id, notes: reason.trim() }, `R${num(rev.revisionNo)} rejected.`);
                          }}>
                          <XCircle className="w-3.5 h-3.5" /> Reject
                        </button>
                      </>
                    )}
                    {status === "manager_approved" && canLock && (
                      <>
                        <button type="button" disabled={busy !== null} className={btnPrimary}
                          onClick={async () => {
                            const approver = (await askText(
                              `Who approved R${num(rev.revisionNo)} for the client?`, { confirmLabel: "Next", required: true, singleLine: true }));
                            if (approver === null) return;
                            if (!approver.trim()) {
                              toast("Client approver name is required to lock the contract BOQ.", "error");
                              return;
                            }
                            if (!(await askConfirm(
                              `${approver.trim()} approved R${num(rev.revisionNo)}? It becomes the locked contract BOQ and sets the contract value to ${formatCurrency(totalSale)}. Earlier revisions stay read-only.`, { confirmLabel: "Lock as contract" }))) return;
                            post("client_approve_revision", { revisionId: rev.id, clientApprovedBy: approver.trim() }, `R${num(rev.revisionNo)} is now the locked contract BOQ.`);
                          }}>
                          <Lock className="w-3.5 h-3.5" /> Client approved — lock as contract
                        </button>
                        <button type="button" disabled={busy !== null} className={btnDanger}
                          onClick={async () => {
                            const reason = (await askText(`Why did the client reject R${num(rev.revisionNo)}?`, { confirmLabel: "Reject", danger: true, required: true }));
                            if (reason === null) return;
                            if (!reason.trim()) { toast("A reason is required.", "error"); return; }
                            post("reject_revision", { revisionId: rev.id, notes: `Client rejected: ${reason.trim()}` }, `R${num(rev.revisionNo)} rejected by client. Create a new revision for the changes.`);
                          }}>
                          <XCircle className="w-3.5 h-3.5" /> Client rejected
                        </button>
                      </>
                    )}
                    {revBusy && <span className="text-xs text-[#71717A] self-center">Working…</span>}
                  </div>
                </div>

                {/* items snapshot */}
                {isOpen && (
                  <div className="border-t border-[#E4E4E7] overflow-x-auto max-w-full min-w-0">
                    {items.length === 0 ? (
                      <p className="p-4 text-xs text-[#71717A]">This revision has no item snapshot.</p>
                    ) : (
                      <table className="w-full min-w-[640px] text-sm">
                        <thead>
                          <tr className="bg-[#FAFAFA] text-left text-[11px] text-[#71717A]">
                            <th className="px-4 py-2 font-bold">Code</th>
                            <th className="px-3 py-2 font-bold">Description</th>
                            <th className="px-3 py-2 font-bold">Category</th>
                            <th className="px-3 py-2 font-bold text-right">Qty</th>
                            {totalCost > 0 && (<>
<th className="px-3 py-2 font-bold text-right">Cost rate</th>
                            </>)}
                            {totalSale > 0 && (<>
<th className="px-3 py-2 font-bold text-right">Sale rate</th>
                            </>)}
                            {totalCost > 0 && (<>
<th className="px-3 py-2 font-bold text-right">Profit %</th>
                            <th className="px-3 py-2 font-bold text-right">Cost total</th>
                            </>)}
                            {totalSale > 0 && (<>
<th className="px-4 py-2 font-bold text-right">Sale total</th>
                            </>)}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#F4F4F5]">
                          {items.map((item, i) => {
                            const qty = num(item?.plannedQty);
                            const margin = itemMarginPercent(item);
                            return (
                              <tr key={str(item?.itemCode) + i} className="hover:bg-[#FAFAFA]">
                                <td className="px-4 py-2 tabular-nums font-bold text-[#0D7A5F] whitespace-nowrap">{str(item?.itemCode) || "—"}</td>
                                <td className="px-3 py-2 text-[#18181B] min-w-[180px] break-words">{str(item?.description) || "—"}</td>
                                <td className="px-3 py-2 text-[#71717A]">{str(item?.category) || "—"}</td>
                                <td className="px-3 py-2 text-right whitespace-nowrap">{qty.toLocaleString("en-PK")} {str(item?.unit)}</td>
                                {totalCost > 0 && (<>
<td className="px-3 py-2 text-right whitespace-nowrap">{formatCurrency(num(item?.costRate))}</td>
                                </>)}
                                {totalSale > 0 && (<>
<td className="px-3 py-2 text-right whitespace-nowrap font-semibold">{formatCurrency(num(item?.unitRate))}</td>
                                </>)}
                                {totalCost > 0 && (<>
<td className={cn("px-3 py-2 text-right whitespace-nowrap font-semibold", margin >= 0 ? "text-emerald-700" : "text-red-700")}>
                                  {margin.toFixed(1)}%
                                </td>
                                <td className="px-3 py-2 text-right whitespace-nowrap">{formatCurrency(qty * num(item?.costRate))}</td>
                                </>)}
                                {totalSale > 0 && (<>
<td className="px-4 py-2 text-right whitespace-nowrap font-semibold">{formatCurrency(qty * num(item?.unitRate))}</td>
                                </>)}
                              </tr>
                            );
                          })}
                        </tbody>
                        {totalSale > 0 && <tfoot>
                          <tr className="bg-[#FAFAFA] border-t border-[#E4E4E7] font-bold text-[#18181B]">
                            <td className="px-4 py-2" colSpan={totalCost > 0 ? 7 : 5}>
                              R{num(rev?.revisionNo)} totals
                              {totalsDiffer && (
                                <span className="block text-[11px] font-semibold text-amber-700">
                                  Lines sum to cost {formatCurrency(lineCost)} / sale {formatCurrency(lineSale)}. The total includes an adjustment of {formatCurrency(totalSale - lineSale)}.
                                </span>
                              )}
                            </td>
                            {totalCost > 0 && <td className="px-3 py-2 text-right whitespace-nowrap">{formatCurrency(totalCost)}</td>}
                            <td className="px-4 py-2 text-right whitespace-nowrap text-[#0D7A5F]">{formatCurrency(totalSale)}</td>
                          </tr>
                        </tfoot>}
                      </table>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
