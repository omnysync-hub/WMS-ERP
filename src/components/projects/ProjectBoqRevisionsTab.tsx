"use client";

/**
 * ProjectBoqRevisionsTab — BOQ R0/R1/R2… approval chain (flow steps 2–3).
 *
 * A revision never overwrites an earlier one: each is a read-only snapshot
 * with its approval history. The revision the client approves becomes the
 * locked contract BOQ. Consumes GET/POST /api/projects/flow; all reads are
 * defensive so partial payloads render instead of crashing.
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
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

export interface ProjectBoqRevisionsTabProps {
  projectId: string;
  project?: { id: string; projectNumber?: string; name?: string; contractValue?: number | null } | null;
  /** Optional permission override; defaults to useRole().hasPermission. */
  can?: (permissionKey: string) => boolean;
  onRefresh?: () => void;
  showToast?: (msg: string, type: "success" | "error" | "info") => void;
}

type AnyRecord = Record<string, any>;

const inputCls =
  "h-8 px-2.5 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50 disabled:cursor-not-allowed";
const btnGhost =
  "h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50 disabled:cursor-not-allowed";
const btnDanger =
  "h-8 px-2.5 rounded-lg border border-red-300 bg-white hover:bg-red-50 text-xs font-semibold text-red-700 inline-flex items-center gap-1.5 transition disabled:opacity-50 disabled:cursor-not-allowed";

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
  if (item?.marginPercent !== null && item?.marginPercent !== undefined && num(item.marginPercent) !== 0) {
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
  onRefresh,
  showToast,
}: ProjectBoqRevisionsTabProps) {
  const { hasPermission } = useRole();
  const canDo = can ?? hasPermission;
  const canManage = canDo("projects.manage");
  const canApprove = canDo("projects.boq_approve") || canManage;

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

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/projects/flow?projectId=${encodeURIComponent(projectId)}`);
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error || raw?.message || "Failed to load BOQ revisions.");
      const data: AnyRecord = raw?.flow ?? raw?.data ?? raw ?? {};
      const list: AnyRecord[] = Array.isArray(data?.revisions) ? data.revisions : [];
      setRevisions([...list].sort((a, b) => num(b?.revisionNo) - num(a?.revisionNo)));
    } catch (e: any) {
      setError(e?.message || "Failed to load BOQ revisions.");
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const post = useCallback(
    async (action: string, payload: AnyRecord, successMsg: string) => {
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
    [projectId, load, onRefresh, toast]
  );

  const contractRevision = useMemo(
    () => (revisions ?? []).find((r) => str(r?.status).toLowerCase() === "contract"),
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
            BOQ Revisions R0 · R1 · R2…
            {contractRevision && (
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300 inline-flex items-center gap-1">
                <Lock className="w-3 h-3" /> Contract: R{num(contractRevision.revisionNo)}
              </span>
            )}
          </h3>
          <p className="text-xs text-[#71717A] max-w-xl">
            Estimator creates R0, Manager approves, then it goes to the client. Any discount or change
            creates a new revision — earlier revisions stay saved and read-only, never edited.
            The client-approved revision becomes the locked contract BOQ.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button type="button" onClick={load} disabled={loading} className={btnGhost} aria-label="Refresh revisions">
            <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} />
          </button>
          {canManage && (
            <button type="button" onClick={() => setShowCreate((v) => !v)} className={btnPrimary}>
              <Plus className="w-3.5 h-3.5" /> New revision R{nextRevisionNo}
            </button>
          )}
        </div>
      </div>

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
            Create revision R{nextRevisionNo} from the current BOQ
          </div>
          <p className="text-xs text-[#71717A]">
            This snapshots the current BOQ items (qty, cost rate, sale rate, margin) into R{nextRevisionNo}.
            Edit rates on the BOQ tab first if the client asked for a discount or change, then snapshot.
          </p>
          <input
            className={inputCls}
            value={newNotes}
            onChange={(e) => setNewNotes(e.target.value)}
            placeholder="Revision note — e.g. Client asked 5% discount on units"
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy !== null}
              className={btnPrimary}
              onClick={async () => {
                const ok = await post("create_boq_revision", { notes: newNotes || null },
                  `Revision R${nextRevisionNo} created as a snapshot of the current BOQ.`);
                if (ok) {
                  setNewNotes("");
                  setShowCreate(false);
                }
              }}
            >
              Snapshot current BOQ as R{nextRevisionNo}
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
            Add BOQ items with cost and sale rates on the BOQ tab, then snapshot them as R0 here and
            send R0 for manager approval.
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
                    <span className="font-mono text-sm font-bold px-2.5 py-1 rounded-lg bg-purple-50 text-purple-700 border border-purple-200 shrink-0">
                      R{num(rev?.revisionNo)}
                    </span>
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full border inline-flex items-center gap-1", meta.cls)}>
                          {status === "contract" && <Lock className="w-3 h-3" />}
                          {meta.label}
                        </span>
                        {immutable && status !== "contract" && (
                          <span className="text-[10px] font-semibold text-[#71717A] inline-flex items-center gap-1">
                            <Lock className="w-3 h-3" /> Read-only snapshot
                          </span>
                        )}
                      </span>
                      <span className="block mt-1 text-[11px] text-[#71717A] truncate">
                        {items.length} items
                        {rev?.createdBy ? ` · by ${str(rev.createdBy)}` : ""}
                        {rev?.createdAt ? ` · ${formatDate(rev.createdAt)}` : ""}
                        {rev?.notes ? ` · ${str(rev.notes)}` : ""}
                      </span>
                    </span>
                  </button>

                  <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs shrink-0 max-w-full pl-7 lg:pl-0">
                    <span className="text-[#71717A]">
                      Cost <strong className="block text-sm text-[#18181B]">{formatCurrency(totalCost)}</strong>
                    </span>
                    <span className="text-[#71717A]">
                      Sale <strong className="block text-sm text-[#0D7A5F]">{formatCurrency(totalSale)}</strong>
                    </span>
                    <span className="text-[#71717A]">
                      Margin{" "}
                      <strong className={cn("block text-sm", marginAmount >= 0 ? "text-emerald-700" : "text-red-700")}>
                        {formatCurrency(marginAmount)} ({marginPct.toFixed(1)}%)
                      </strong>
                    </span>
                  </div>
                </div>

                {/* approval history + actions */}
                <div className="px-4 pb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="text-[11px] text-[#71717A] space-y-0.5 pl-7 sm:pl-10 min-w-0 break-words">
                    <div>
                      Manager:{" "}
                      {rev?.managerApprovedBy
                        ? <strong className="text-[#18181B]">{str(rev.managerApprovedBy)}{rev?.managerApprovedAt ? ` · ${formatDate(rev.managerApprovedAt)}` : ""}</strong>
                        : "pending"}
                    </div>
                    <div>
                      Client:{" "}
                      {rev?.clientApprovedBy
                        ? <strong className="text-[#18181B]">{str(rev.clientApprovedBy)}{rev?.clientApprovedAt ? ` · ${formatDate(rev.clientApprovedAt)}` : ""}</strong>
                        : "pending"}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2 pl-7 sm:pl-0">
                    {status === "draft" && canManage && (
                      <button type="button" disabled={busy !== null} className={btnPrimary}
                        onClick={() => post("submit_revision", { revisionId: rev.id }, `R${num(rev.revisionNo)} submitted for manager approval.`)}>
                        <Send className="w-3.5 h-3.5" /> Submit for approval
                      </button>
                    )}
                    {status === "waiting_approval" && canApprove && (
                      <>
                        <button type="button" disabled={busy !== null} className={btnPrimary}
                          onClick={() => post("manager_approve_revision", { revisionId: rev.id }, `R${num(rev.revisionNo)} manager-approved. It can now go to the client.`)}>
                          <BadgeCheck className="w-3.5 h-3.5" /> Manager approve
                        </button>
                        <button type="button" disabled={busy !== null} className={btnDanger}
                          onClick={() => post("reject_revision", { revisionId: rev.id }, `R${num(rev.revisionNo)} rejected.`)}>
                          <XCircle className="w-3.5 h-3.5" /> Reject
                        </button>
                      </>
                    )}
                    {status === "manager_approved" && canManage && (
                      <>
                        <button type="button" disabled={busy !== null} className={btnPrimary}
                          onClick={() => {
                            if (!window.confirm(
                              `Client approved R${num(rev.revisionNo)}? It becomes the locked contract BOQ and sets the contract value to ${formatCurrency(totalSale)}. Earlier revisions stay read-only.`
                            )) return;
                            post("client_approve_revision", { revisionId: rev.id }, `R${num(rev.revisionNo)} is now the locked contract BOQ.`);
                          }}>
                          <Lock className="w-3.5 h-3.5" /> Client approved — lock as contract
                        </button>
                        <button type="button" disabled={busy !== null} className={btnDanger}
                          onClick={() => post("reject_revision", { revisionId: rev.id }, `R${num(rev.revisionNo)} rejected by client. Create a new revision for the changes.`)}>
                          <XCircle className="w-3.5 h-3.5" /> Client rejected
                        </button>
                      </>
                    )}
                    {revBusy && <span className="text-[11px] text-[#71717A] self-center">Working…</span>}
                  </div>
                </div>

                {/* items snapshot */}
                {isOpen && (
                  <div className="border-t border-[#E4E4E7] overflow-x-auto max-w-full min-w-0">
                    {items.length === 0 ? (
                      <p className="p-4 text-xs text-[#71717A]">This revision has no item snapshot.</p>
                    ) : (
                      <table className="w-full min-w-[860px] text-xs">
                        <thead>
                          <tr className="bg-[#FAFAFA] text-left text-[10px] uppercase tracking-wide text-[#71717A]">
                            <th className="px-4 py-2 font-bold">Code</th>
                            <th className="px-3 py-2 font-bold">Description</th>
                            <th className="px-3 py-2 font-bold">Category</th>
                            <th className="px-3 py-2 font-bold text-right">Qty</th>
                            <th className="px-3 py-2 font-bold text-right">Cost rate</th>
                            <th className="px-3 py-2 font-bold text-right">Sale rate</th>
                            <th className="px-3 py-2 font-bold text-right">Margin %</th>
                            <th className="px-3 py-2 font-bold text-right">Line cost</th>
                            <th className="px-4 py-2 font-bold text-right">Line sale</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#F4F4F5]">
                          {items.map((item, i) => {
                            const qty = num(item?.plannedQty);
                            const margin = itemMarginPercent(item);
                            return (
                              <tr key={str(item?.itemCode) + i} className="hover:bg-[#FAFAFA]">
                                <td className="px-4 py-2 font-mono font-bold text-[#0D7A5F] whitespace-nowrap">{str(item?.itemCode) || "—"}</td>
                                <td className="px-3 py-2 text-[#18181B] min-w-[180px] break-words">{str(item?.description) || "—"}</td>
                                <td className="px-3 py-2 text-[#71717A]">{str(item?.category) || "—"}</td>
                                <td className="px-3 py-2 text-right whitespace-nowrap">{qty.toLocaleString("en-PK")} {str(item?.unit)}</td>
                                <td className="px-3 py-2 text-right whitespace-nowrap">{formatCurrency(num(item?.costRate))}</td>
                                <td className="px-3 py-2 text-right whitespace-nowrap font-semibold">{formatCurrency(num(item?.unitRate))}</td>
                                <td className={cn("px-3 py-2 text-right whitespace-nowrap font-semibold", margin >= 0 ? "text-emerald-700" : "text-red-700")}>
                                  {margin.toFixed(1)}%
                                </td>
                                <td className="px-3 py-2 text-right whitespace-nowrap">{formatCurrency(qty * num(item?.costRate))}</td>
                                <td className="px-4 py-2 text-right whitespace-nowrap font-semibold">{formatCurrency(qty * num(item?.unitRate))}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                        <tfoot>
                          <tr className="bg-[#FAFAFA] border-t border-[#E4E4E7] font-bold text-[#18181B]">
                            <td className="px-4 py-2" colSpan={7}>R{num(rev?.revisionNo)} totals</td>
                            <td className="px-3 py-2 text-right whitespace-nowrap">{formatCurrency(totalCost)}</td>
                            <td className="px-4 py-2 text-right whitespace-nowrap text-[#0D7A5F]">{formatCurrency(totalSale)}</td>
                          </tr>
                        </tfoot>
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
