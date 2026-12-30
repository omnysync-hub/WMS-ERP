"use client";

/**
 * Delivery Note Returns panel (2026-12-24, VIDEO-REVIEW item 2).
 * Standalone section body for the Sales nav — integrator mounts it
 * under /estimates/delivery-note-returns. API:
 * /api/estimates/delivery-note-returns. Physical return document:
 * receiving restocks only against proven stock-out; money/credit
 * note stays in Sales Return (Accounts).
 */

import React, { useCallback, useEffect, useState } from "react";
import { formatCurrency, formatDate, cn } from "@/lib/utils";
import toastNotify from "@/lib/toast";
import { Plus, RefreshCw, PackageCheck, Ban } from "lucide-react";

type Row = Record<string, any>;

const INPUT_CLS =
  "w-full h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white text-xs font-medium text-[#18181B] placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#0D7A5F] focus:ring-2 focus:ring-[#0D7A5F]/20 transition";
const LABEL_CLS = "block text-[11px] font-bold uppercase tracking-wide text-[#52525B] mb-1";
const PRIMARY_BTN =
  "h-9 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50 disabled:pointer-events-none";
const GHOST_BTN =
  "h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const TH_CLS =
  "px-3 py-2.5 text-left text-[10px] font-bold uppercase tracking-widest text-[#71717A] whitespace-nowrap";
const TD_CLS = "px-3 py-2.5 text-xs text-[#27272A] whitespace-nowrap";

const STATUS_TONE: Record<string, string> = {
  draft: "bg-amber-50 text-amber-800 border-amber-200",
  received: "bg-emerald-50 text-emerald-800 border-emerald-200",
  cancelled: "bg-zinc-100 text-zinc-600 border-zinc-200",
};

async function api(path: string, body?: any) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status}).`);
  return data;
}

export default function DeliveryNoteReturnsPanel() {
  const [returns, setReturns] = useState<Row[]>([]);
  const [summary, setSummary] = useState<Row>({});
  const [challans, setChallans] = useState<Row[]>([]);
  const [invoices, setInvoices] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState({ source: "challan", sourceId: "", reason: "" });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api("/api/estimates/delivery-note-returns");
      setReturns(Array.isArray(data.returns) ? data.returns : []);
      setSummary(data.summary || {});
    } catch (e: any) {
      toastNotify.error(e?.message || "Could not load delivery note returns.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    api("/api/estimates?view=challans")
      .then((d) => setChallans(Array.isArray(d.challans) ? d.challans : []))
      .catch(() => setChallans([]));
    api("/api/estimates?view=invoices")
      .then((d) => setInvoices(Array.isArray(d.invoices) ? d.invoices : []))
      .catch(() => setInvoices([]));
  }, [load]);

  const act = async (fn: () => Promise<any>, ok: string) => {
    setBusy(true);
    try {
      const data = await fn();
      toastNotify.success(ok);
      await load();
      return data;
    } catch (e: any) {
      toastNotify.error(e?.message || "Action failed.");
      return null;
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    if (!form.sourceId) return toastNotify.error("Select the source document.");
    if (form.reason.trim().length < 3) return toastNotify.error("A reason is required.");
    const data = await act(
      () =>
        api("/api/estimates/delivery-note-returns", {
          action: "create",
          ...(form.source === "challan" ? { challanId: form.sourceId } : { invoiceId: form.sourceId }),
          reason: form.reason.trim(),
        }),
      "Delivery note return created (draft). Receive it when the goods reach the store."
    );
    if (data) {
      setShowCreate(false);
      setForm({ source: "challan", sourceId: "", reason: "" });
    }
  };

  const sourceRows = form.source === "challan" ? challans : invoices;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-[#52525B]">
          {summary.draft || 0} draft · {summary.received || 0} received · {summary.cancelled || 0} cancelled
        </span>
        <div className="ml-auto flex gap-2">
          <button type="button" className={GHOST_BTN} onClick={() => void load()} disabled={loading || busy}>
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
          <button type="button" className={PRIMARY_BTN} onClick={() => setShowCreate((v) => !v)}>
            <Plus className="w-3.5 h-3.5" /> New Delivery Note Return
          </button>
        </div>
      </div>

      {showCreate && (
        <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs p-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={LABEL_CLS}>Return against</label>
              <select
                className={INPUT_CLS}
                value={form.source}
                onChange={(e) => setForm({ ...form, source: e.target.value, sourceId: "" })}
              >
                <option value="challan">Delivery Challan</option>
                <option value="invoice">Invoice</option>
              </select>
            </div>
            <div>
              <label className={LABEL_CLS}>{form.source === "challan" ? "Challan" : "Invoice"}</label>
              <select
                className={INPUT_CLS}
                value={form.sourceId}
                onChange={(e) => setForm({ ...form, sourceId: e.target.value })}
              >
                <option value="">Select document…</option>
                {sourceRows.map((r) => (
                  <option key={r.id} value={r.id}>
                    {(form.source === "challan" ? r.challanNumber : r.invoiceNumber) || r.id} — {r.customerName}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={LABEL_CLS}>Reason</label>
              <input
                className={INPUT_CLS}
                placeholder="e.g. excess material returned from site"
                value={form.reason}
                onChange={(e) => setForm({ ...form, reason: e.target.value })}
              />
            </div>
          </div>
          <p className="mt-2 text-[11px] text-[#71717A]">
            Lines are copied from the source document. Receiving restocks only quantities that were
            actually deducted for that document; credit notes stay in Accounts → Returns.
          </p>
          <div className="mt-3 flex justify-end">
            <button type="button" className={PRIMARY_BTN} onClick={() => void create()} disabled={busy}>
              Create draft return
            </button>
          </div>
        </div>
      )}

      <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px]">
            <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
              <tr>
                <th className={TH_CLS}>Return</th>
                <th className={TH_CLS}>Customer</th>
                <th className={TH_CLS}>Lines</th>
                <th className={cn(TH_CLS, "text-right")}>Value</th>
                <th className={TH_CLS}>Reason</th>
                <th className={TH_CLS}>Created</th>
                <th className={TH_CLS}>Status</th>
                <th className={cn(TH_CLS, "text-right")}>Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#F4F4F5]">
              {returns.map((r) => (
                <tr key={r.id} className="hover:bg-[#FAFAFA]">
                  <td className={cn(TD_CLS, "font-bold text-[#0D7A5F]")}>{r.returnNumber}</td>
                  <td className={cn(TD_CLS, "font-semibold")}>{r.customerName}</td>
                  <td className={cn(TD_CLS, "max-w-[260px] truncate")}>
                    {(r.items || [])
                      .map(
                        (i: Row) =>
                          `${Number(i.quantity)} ${i.unit} ${i.description}${
                            r.status === "received" ? ` (restocked ${Number(i.restockedQty) || 0})` : ""
                          }`
                      )
                      .join("; ")}
                  </td>
                  <td className={cn(TD_CLS, "text-right font-bold tabular-nums")}>
                    {formatCurrency(Number(r.totalAmount) || 0)}
                  </td>
                  <td className={cn(TD_CLS, "max-w-[200px] truncate")}>{r.reason}</td>
                  <td className={TD_CLS}>{formatDate(r.createdAt)}</td>
                  <td className={TD_CLS}>
                    <span
                      className={cn(
                        "inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border capitalize",
                        STATUS_TONE[r.status] || STATUS_TONE.cancelled
                      )}
                    >
                      {r.status}
                    </span>
                  </td>
                  <td className={cn(TD_CLS, "text-right")}>
                    {r.status === "draft" && (
                      <div className="inline-flex gap-1">
                        <button
                          type="button"
                          className={GHOST_BTN}
                          disabled={busy}
                          onClick={() =>
                            void act(
                              () => api("/api/estimates/delivery-note-returns", { action: "receive", id: r.id }),
                              `${r.returnNumber} received into store.`
                            )
                          }
                        >
                          <PackageCheck className="w-3.5 h-3.5" /> Receive
                        </button>
                        <button
                          type="button"
                          className={GHOST_BTN}
                          disabled={busy}
                          onClick={() =>
                            void act(
                              () => api("/api/estimates/delivery-note-returns", { action: "cancel", id: r.id }),
                              `${r.returnNumber} cancelled.`
                            )
                          }
                        >
                          <Ban className="w-3.5 h-3.5" /> Cancel
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
              {!loading && returns.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-3 py-10 text-center text-xs text-[#71717A]">
                    No delivery note returns yet. Raise one when delivered goods come back to the store.
                  </td>
                </tr>
              )}
              {loading && (
                <tr>
                  <td colSpan={8} className="px-3 py-10 text-center text-xs text-[#71717A]">
                    Loading…
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
