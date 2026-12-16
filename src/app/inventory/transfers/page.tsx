"use client";

/**
 * Inter-branch stock transfers (multi-branch slice 10).
 * Draft -> submit -> approve -> dispatch (in transit) -> receive
 * full/partial with short/damage recorded -> close. All authorisation
 * comes from the API's per-transfer `actions` flags; this page only
 * renders what the server says the viewer may do.
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import PageHeader from "@/components/layout/PageHeader";
import { notify } from "@/lib/notify";
import {
  ArrowRight,
  Check,
  Package,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Truck,
  X,
} from "lucide-react";

const API = "/api/branch-transfers/stock";

const STATUS_LABEL: Record<string, string> = {
  draft: "Draft",
  pending_approval: "Pending approval",
  approved: "Approved",
  in_transit: "In transit",
  partially_received: "Partially received",
  received: "Received / closed",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

const STATUS_CLS: Record<string, string> = {
  draft: "bg-slate-100 text-slate-700",
  pending_approval: "bg-amber-100 text-amber-800",
  approved: "bg-sky-100 text-sky-800",
  in_transit: "bg-violet-100 text-violet-800",
  partially_received: "bg-orange-100 text-orange-800",
  received: "bg-emerald-100 text-emerald-800",
  rejected: "bg-rose-100 text-rose-800",
  cancelled: "bg-slate-200 text-slate-500",
};

const FILTERS = [
  "",
  "draft",
  "pending_approval",
  "approved",
  "in_transit",
  "partially_received",
  "received",
  "rejected",
  "cancelled",
];

/** DD/MM/YYYY in Pakistan time, per standing rule. */
function fmtDate(value: string | null | undefined): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Karachi",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(new Date(value));
}

function fmtMoney(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return `PKR ${Math.round(value).toLocaleString("en-PK")}`;
}

function fmtQty(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
}

interface BranchOption {
  id: string;
  code: string;
  name: string;
  isMain: boolean;
  canSendFrom: boolean;
}

interface ProductOption {
  id: string;
  sku: string;
  name: string;
  unit: string;
  costPrice: number | null;
  availableQty: number | null;
}

interface FormLine {
  productId: string;
  quantity: string;
}

async function apiGet(url: string) {
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Request failed.");
  return data;
}

async function apiPost(body: Record<string, unknown>) {
  const res = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Request failed.");
  return data;
}

const inputCls =
  "w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100";
const labelCls = "mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-500";
const btnPrimary =
  "inline-flex items-center gap-1.5 rounded-lg bg-[#0D7A5F] px-3.5 py-2 text-sm font-semibold text-white hover:bg-[#0a634d] disabled:cursor-not-allowed disabled:opacity-50";
const btnGhost =
  "inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50";
const btnDanger =
  "inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-white px-3.5 py-2 text-sm font-semibold text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-50";

export default function StockTransfersPage() {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [transfers, setTransfers] = useState<any[]>([]);
  const [branches, setBranches] = useState<BranchOption[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [viewer, setViewer] = useState<any>(null);
  const [approvalConfig, setApprovalConfig] = useState<any>(null);
  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<any>(null);

  // Create / edit form
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [fromBranchId, setFromBranchId] = useState("");
  const [toBranchId, setToBranchId] = useState("");
  const [formNotes, setFormNotes] = useState("");
  const [formLines, setFormLines] = useState<FormLine[]>([
    { productId: "", quantity: "" },
  ]);
  const [productSearch, setProductSearch] = useState("");

  // Detail actions
  const [reason, setReason] = useState("");
  const [receiveLines, setReceiveLines] = useState<
    Record<string, { receivedQty: string; shortQty: string }>
  >({});
  const [receiveClose, setReceiveClose] = useState(false);
  const [receiveNote, setReceiveNote] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (statusFilter) params.set("status", statusFilter);
      if (search.trim()) params.set("search", search.trim());
      const data = await apiGet(`${API}?${params.toString()}`);
      setTransfers(data.transfers || []);
      setBranches(data.branches || []);
      setProducts(data.products || []);
      setViewer(data.viewer || null);
      setApprovalConfig(data.approvalConfig || null);
      setSelected((prev: any) =>
        prev
          ? (data.transfers || []).find((t: any) => t.id === prev.id) || prev
          : prev
      );
    } catch (err: any) {
      notify.error(err.message || "Could not load stock transfers.");
    } finally {
      setLoading(false);
    }
  }, [statusFilter, search]);

  useEffect(() => {
    load();
  }, [load]);

  // Available quantities at the chosen sending branch, for the form.
  useEffect(() => {
    if (!formOpen || !fromBranchId) return;
    let cancelled = false;
    apiGet(`${API}?view=options&fromBranchId=${encodeURIComponent(fromBranchId)}`)
      .then((data) => {
        if (!cancelled && data.products) setProducts(data.products);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [formOpen, fromBranchId]);

  const sendableBranches = useMemo(
    () => branches.filter((b) => b.canSendFrom),
    [branches]
  );

  function openCreate() {
    setEditingId(null);
    setFromBranchId(sendableBranches[0]?.id || "");
    setToBranchId("");
    setFormNotes("");
    setFormLines([{ productId: "", quantity: "" }]);
    setFormOpen(true);
  }

  function openEdit(transfer: any) {
    setEditingId(transfer.id);
    setFromBranchId(transfer.fromBranch.id);
    setToBranchId(transfer.toBranch.id);
    setFormNotes(transfer.notes || "");
    setFormLines(
      transfer.items.map((i: any) => ({
        productId: i.productId,
        quantity: String(i.quantity),
      }))
    );
    setSelected(null);
    setFormOpen(true);
  }

  async function submitForm(submit: boolean) {
    const items = formLines
      .filter((l) => l.productId && Number(l.quantity) > 0)
      .map((l) => ({ productId: l.productId, quantity: Number(l.quantity) }));
    if (!fromBranchId || !toBranchId) {
      notify.error("Choose the sending and receiving branches.");
      return;
    }
    if (fromBranchId === toBranchId) {
      notify.error("Sending and receiving branches must be different.");
      return;
    }
    if (!items.length) {
      notify.error("Add at least one product line with a quantity.");
      return;
    }
    setBusy(true);
    try {
      const data = await apiPost({
        action: editingId ? "update" : "create",
        id: editingId || undefined,
        fromBranchId,
        toBranchId,
        notes: formNotes || null,
        items,
        submit: editingId ? undefined : submit,
      });
      notify.success(
        editingId
          ? `Draft ${data.transfer.transferNo} updated.`
          : submit
            ? `Transfer ${data.transfer.transferNo} submitted for approval.`
            : `Draft ${data.transfer.transferNo} saved.`
      );
      if (editingId && submit) {
        await apiPost({ action: "submit", id: editingId });
        notify.success(`Transfer ${data.transfer.transferNo} submitted for approval.`);
      }
      setFormOpen(false);
      await load();
    } catch (err: any) {
      notify.error(err.message || "Could not save the transfer.");
    } finally {
      setBusy(false);
    }
  }

  function resetReceiveLines(transfer: any) {
    const lines: Record<string, { receivedQty: string; shortQty: string }> = {};
    for (const item of transfer.items) {
      lines[item.id] = {
        receivedQty: item.outstandingQty > 0 ? String(item.outstandingQty) : "0",
        shortQty: "0",
      };
    }
    setReceiveLines(lines);
  }

  async function act(body: Record<string, unknown>, successMsg: string) {
    setBusy(true);
    try {
      const data = await apiPost(body);
      notify.success(successMsg.replace("{no}", data.transfer.transferNo));
      setSelected(data.transfer);
      resetReceiveLines(data.transfer);
      setReason("");
      setReceiveNote("");
      setReceiveClose(false);
      await load();
    } catch (err: any) {
      notify.error(err.message || "Action failed.");
    } finally {
      setBusy(false);
    }
  }

  function openDetail(transfer: any) {
    setSelected(transfer);
    setReason("");
    setReceiveClose(false);
    setReceiveNote("");
    resetReceiveLines(transfer);
  }

  async function submitReceive() {
    if (!selected) return;
    const lines = selected.items.map((item: any) => ({
      itemId: item.id,
      receivedQty: Number(receiveLines[item.id]?.receivedQty) || 0,
      shortQty: Number(receiveLines[item.id]?.shortQty) || 0,
    }));
    await act(
      {
        action: "receive",
        id: selected.id,
        lines,
        close: receiveClose,
        note: receiveNote || null,
      },
      receiveClose
        ? "Transfer {no} closed."
        : "Receipt recorded against transfer {no}."
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-6">
      <PageHeader
        moduleName="Inventory"
        breadcrumbs={[
          { label: "Inventory", href: "/inventory" },
          { label: "Branch Stock Transfers" },
        ]}
        title="Branch Stock Transfers"
        subtitle="Send stock between branches: draft, approval, dispatch, receipt with short/damage recorded."
        primaryAction={
          viewer?.canTransfer
            ? { label: "New transfer", onClick: openCreate, icon: <Plus size={16} /> }
            : undefined
        }
        secondaryActions={[
          { label: "Refresh", icon: <RefreshCw size={16} />, onClick: load },
        ]}
      />

      {approvalConfig && (
        <p className="mb-4 text-xs text-slate-500">
          Approval rule:{" "}
          <span className="font-semibold text-slate-700">
            {approvalConfig.mode.replace(/_/g, " ")}
          </span>
          {approvalConfig.mode === "mixed_limit" &&
            ` — sending branch admin up to ${fmtMoney(approvalConfig.limit)}, super admin above.`}
          {viewer?.isSuperAdmin
            ? " You are Super Admin and can act for every branch."
            : viewer?.branchId
              ? " You can only act for your own branch."
              : ""}
        </p>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-2">
        {FILTERS.map((s) => (
          <button
            key={s || "all"}
            onClick={() => setStatusFilter(s)}
            className={`rounded-full px-3 py-1.5 text-xs font-semibold ${
              statusFilter === s
                ? "bg-[#0D7A5F] text-white"
                : "bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"
            }`}
          >
            {s ? STATUS_LABEL[s] : "All"}
          </button>
        ))}
        <div className="relative ml-auto">
          <Search
            size={15}
            className="pointer-events-none absolute left-2.5 top-2.5 text-slate-400"
          />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search transfer no…"
            className="rounded-lg border border-slate-300 bg-white py-2 pl-8 pr-3 text-sm outline-none focus:border-emerald-600"
          />
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <th className="px-4 py-3">Transfer</th>
              <th className="px-4 py-3">From → To</th>
              <th className="px-4 py-3">Qty (sent / received / short)</th>
              <th className="px-4 py-3">Value</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Requested by</th>
              <th className="px-4 py-3">Date</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-slate-500">
                  Loading transfers…
                </td>
              </tr>
            )}
            {!loading && transfers.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-slate-500">
                  No stock transfers yet.
                  {viewer?.canTransfer && " Use “New transfer” to send stock to another branch."}
                </td>
              </tr>
            )}
            {transfers.map((t) => (
              <tr
                key={t.id}
                onClick={() => openDetail(t)}
                className="cursor-pointer border-b border-slate-100 hover:bg-emerald-50/50"
              >
                <td className="px-4 py-3 font-semibold text-slate-900">{t.transferNo}</td>
                <td className="px-4 py-3 text-slate-700">
                  <span className="inline-flex items-center gap-1.5">
                    {t.fromBranch.name}
                    <ArrowRight size={14} className="text-slate-400" />
                    {t.toBranch.name}
                  </span>
                </td>
                <td className="px-4 py-3 text-slate-700">
                  {fmtQty(t.totals.quantity)} / {fmtQty(t.totals.receivedQty)} /{" "}
                  {fmtQty(t.totals.shortQty)}
                  {t.totals.outstandingQty > 0 &&
                    ["in_transit", "partially_received"].includes(t.status) && (
                      <span className="text-slate-400">
                        {" "}
                        ({fmtQty(t.totals.outstandingQty)} outstanding)
                      </span>
                    )}
                </td>
                <td className="px-4 py-3 text-slate-700">{fmtMoney(t.amount)}</td>
                <td className="px-4 py-3">
                  <span
                    className={`rounded-full px-2.5 py-1 text-xs font-semibold ${STATUS_CLS[t.status] || "bg-slate-100 text-slate-700"}`}
                  >
                    {STATUS_LABEL[t.status] || t.status}
                  </span>
                </td>
                <td className="px-4 py-3 text-slate-700">{t.requestedBy?.name || "—"}</td>
                <td className="px-4 py-3 text-slate-500">{fmtDate(t.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {formOpen && (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4">
          <div className="w-full max-w-2xl rounded-2xl bg-white p-6 shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-bold text-slate-900">
                {editingId ? "Edit draft transfer" : "New stock transfer"}
              </h2>
              <button onClick={() => setFormOpen(false)} className="text-slate-400 hover:text-slate-700">
                <X size={20} />
              </button>
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className={labelCls}>Sending branch</label>
                <select
                  className={inputCls}
                  value={fromBranchId}
                  onChange={(e) => setFromBranchId(e.target.value)}
                >
                  <option value="">Select branch…</option>
                  {branches.map((b) => (
                    <option key={b.id} value={b.id} disabled={!b.canSendFrom}>
                      {b.name} ({b.code}){b.canSendFrom ? "" : " — not your branch"}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Receiving branch</label>
                <select
                  className={inputCls}
                  value={toBranchId}
                  onChange={(e) => setToBranchId(e.target.value)}
                >
                  <option value="">Select branch…</option>
                  {branches
                    .filter((b) => b.id !== fromBranchId)
                    .map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name} ({b.code})
                      </option>
                    ))}
                </select>
              </div>
            </div>

            <div className="mt-5">
              <label className={labelCls}>Products</label>
              <input
                className={`${inputCls} mb-2`}
                value={productSearch}
                onChange={(e) => setProductSearch(e.target.value)}
                placeholder="Filter products by name or SKU…"
              />
              <div className="space-y-2">
                {formLines.map((line, idx) => {
                  const product = products.find((p) => p.id === line.productId);
                  return (
                    <div key={idx} className="flex items-start gap-2">
                      <div className="flex-1">
                        <select
                          className={inputCls}
                          value={line.productId}
                          onChange={(e) => {
                            const next = [...formLines];
                            next[idx] = { ...next[idx], productId: e.target.value };
                            setFormLines(next);
                          }}
                        >
                          <option value="">Select product…</option>
                          {products
                            .filter(
                              (p) =>
                                p.id === line.productId ||
                                !productSearch.trim() ||
                                `${p.name} ${p.sku}`
                                  .toLowerCase()
                                  .includes(productSearch.trim().toLowerCase())
                            )
                            .map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name} ({p.sku})
                              {p.availableQty !== null
                                ? ` — ${fmtQty(p.availableQty)} ${p.unit} available`
                                : ""}
                            </option>
                          ))}
                        </select>
                        {product && product.availableQty !== null && (
                          <p className="mt-1 text-xs text-slate-500">
                            Available at sending branch: {fmtQty(product.availableQty)}{" "}
                            {product.unit}
                            {Number(line.quantity) > product.availableQty && (
                              <span className="font-semibold text-rose-600">
                                {" "}
                                — more than available; dispatch will be blocked.
                              </span>
                            )}
                          </p>
                        )}
                      </div>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        placeholder="Qty"
                        className="w-28 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-600"
                        value={line.quantity}
                        onChange={(e) => {
                          const next = [...formLines];
                          next[idx] = { ...next[idx], quantity: e.target.value };
                          setFormLines(next);
                        }}
                      />
                      <button
                        className="mt-2 text-slate-400 hover:text-rose-600"
                        onClick={() =>
                          setFormLines(formLines.filter((_, i) => i !== idx))
                        }
                        disabled={formLines.length === 1}
                        title="Remove line"
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  );
                })}
              </div>
              <button
                className="mt-2 inline-flex items-center gap-1 text-sm font-semibold text-[#0D7A5F] hover:underline"
                onClick={() =>
                  setFormLines([...formLines, { productId: "", quantity: "" }])
                }
              >
                <Plus size={15} /> Add product
              </button>
            </div>

            <div className="mt-4">
              <label className={labelCls}>Notes</label>
              <textarea
                className={inputCls}
                rows={2}
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                placeholder="Challan number, vehicle, instructions…"
              />
            </div>

            <div className="mt-6 flex flex-wrap justify-end gap-2">
              <button className={btnGhost} onClick={() => setFormOpen(false)} disabled={busy}>
                Close
              </button>
              <button className={btnGhost} onClick={() => submitForm(false)} disabled={busy}>
                {editingId ? "Save draft" : "Save as draft"}
              </button>
              <button className={btnPrimary} onClick={() => submitForm(true)} disabled={busy}>
                <Check size={15} /> Save &amp; submit for approval
              </button>
            </div>
          </div>
        </div>
      )}

      {selected && (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4">
          <div className="w-full max-w-3xl rounded-2xl bg-white p-6 shadow-xl">
            <div className="mb-1 flex items-center justify-between">
              <h2 className="text-lg font-bold text-slate-900">
                {selected.transferNo}
                <span
                  className={`ml-3 rounded-full px-2.5 py-1 align-middle text-xs font-semibold ${STATUS_CLS[selected.status] || ""}`}
                >
                  {STATUS_LABEL[selected.status] || selected.status}
                </span>
              </h2>
              <button onClick={() => setSelected(null)} className="text-slate-400 hover:text-slate-700">
                <X size={20} />
              </button>
            </div>
            <p className="mb-4 inline-flex items-center gap-1.5 text-sm text-slate-600">
              {selected.fromBranch.name} ({selected.fromBranch.code})
              <ArrowRight size={14} className="text-slate-400" />
              {selected.toBranch.name} ({selected.toBranch.code})
              <span className="text-slate-400">
                · requested by {selected.requestedBy?.name || "—"} on{" "}
                {fmtDate(selected.createdAt)}
                {selected.approvedBy &&
                  ` · approved by ${selected.approvedBy.name} on ${fmtDate(selected.approvedAt)}`}
                {selected.dispatchedAt &&
                  ` · dispatched ${fmtDate(selected.dispatchedAt)}`}
                {selected.receivedAt && ` · closed ${fmtDate(selected.receivedAt)}`}
              </span>
            </p>

            <div className="overflow-hidden rounded-lg border border-slate-200">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                    <th className="px-3 py-2">Product</th>
                    <th className="px-3 py-2 text-right">Sent</th>
                    <th className="px-3 py-2 text-right">Received</th>
                    <th className="px-3 py-2 text-right">Short / damaged</th>
                    <th className="px-3 py-2 text-right">Outstanding</th>
                    <th className="px-3 py-2 text-right">Value</th>
                  </tr>
                </thead>
                <tbody>
                  {selected.items.map((item: any) => (
                    <tr key={item.id} className="border-b border-slate-100">
                      <td className="px-3 py-2 text-slate-800">
                        {item.product?.name || item.productId}
                        <span className="text-slate-400"> ({item.product?.sku})</span>
                      </td>
                      <td className="px-3 py-2 text-right">{fmtQty(item.quantity)}</td>
                      <td className="px-3 py-2 text-right">{fmtQty(item.receivedQty)}</td>
                      <td className="px-3 py-2 text-right">{fmtQty(item.shortQty)}</td>
                      <td className="px-3 py-2 text-right">{fmtQty(item.outstandingQty)}</td>
                      <td className="px-3 py-2 text-right">{fmtMoney(item.value)}</td>
                    </tr>
                  ))}
                  <tr className="bg-slate-50 font-semibold text-slate-800">
                    <td className="px-3 py-2">Total</td>
                    <td className="px-3 py-2 text-right">{fmtQty(selected.totals.quantity)}</td>
                    <td className="px-3 py-2 text-right">{fmtQty(selected.totals.receivedQty)}</td>
                    <td className="px-3 py-2 text-right">{fmtQty(selected.totals.shortQty)}</td>
                    <td className="px-3 py-2 text-right">{fmtQty(selected.totals.outstandingQty)}</td>
                    <td className="px-3 py-2 text-right">{fmtMoney(selected.totals.value)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-slate-500">
              Sent = received + short
              {selected.totals.outstandingQty > 0
                ? ` + outstanding (${fmtQty(selected.totals.outstandingQty)} still to account for)`
                : " — fully accounted for."}
            </p>

            {selected.notes && (
              <pre className="mt-3 whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
                {selected.notes}
              </pre>
            )}

            {selected.status === "pending_approval" && (
              <p className="mt-3 text-xs text-slate-500">
                Approval: {selected.approval.reason} (rule:{" "}
                {selected.approval.mode.replace(/_/g, " ")}
                {selected.approval.mode === "mixed_limit" &&
                  `, limit ${fmtMoney(selected.approval.limit)}`}
                )
              </p>
            )}

            {selected.actions.canReceive && (
              <div className="mt-5 rounded-xl border border-emerald-200 bg-emerald-50/60 p-4">
                <h3 className="mb-3 flex items-center gap-2 text-sm font-bold text-slate-900">
                  <Package size={16} /> Receive at {selected.toBranch.name}
                </h3>
                <div className="space-y-2">
                  {selected.items.map((item: any) => (
                    <div key={item.id} className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="min-w-48 flex-1 text-slate-800">
                        {item.product?.name}
                        <span className="text-slate-400">
                          {" "}
                          — {fmtQty(item.outstandingQty)} {item.product?.unit} outstanding
                        </span>
                      </span>
                      <label className="text-xs text-slate-500">
                        Received now
                        <input
                          type="number"
                          min="0"
                          step="any"
                          className="ml-1 w-24 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm outline-none focus:border-emerald-600"
                          value={receiveLines[item.id]?.receivedQty ?? "0"}
                          onChange={(e) =>
                            setReceiveLines({
                              ...receiveLines,
                              [item.id]: {
                                receivedQty: e.target.value,
                                shortQty: receiveLines[item.id]?.shortQty ?? "0",
                              },
                            })
                          }
                        />
                      </label>
                      <label className="text-xs text-slate-500">
                        Short / damaged
                        <input
                          type="number"
                          min="0"
                          step="any"
                          className="ml-1 w-24 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm outline-none focus:border-emerald-600"
                          value={receiveLines[item.id]?.shortQty ?? "0"}
                          onChange={(e) =>
                            setReceiveLines({
                              ...receiveLines,
                              [item.id]: {
                                receivedQty: receiveLines[item.id]?.receivedQty ?? "0",
                                shortQty: e.target.value,
                              },
                            })
                          }
                        />
                      </label>
                    </div>
                  ))}
                </div>
                <label className="mt-3 flex items-center gap-2 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={receiveClose}
                    onChange={(e) => setReceiveClose(e.target.checked)}
                    className="h-4 w-4 accent-emerald-700"
                  />
                  Close this transfer — anything still outstanding after this
                  receipt is recorded as short.
                </label>
                <textarea
                  className={`${inputCls} mt-3`}
                  rows={2}
                  value={receiveNote}
                  onChange={(e) => setReceiveNote(e.target.value)}
                  placeholder="Short/damage note (required if anything is short or damaged)…"
                />
                <div className="mt-3 flex justify-end">
                  <button className={btnPrimary} onClick={submitReceive} disabled={busy}>
                    <Check size={15} /> {receiveClose ? "Receive & close" : "Record receipt"}
                  </button>
                </div>
              </div>
            )}

            {(selected.actions.canReject || selected.actions.canCancel) && (
              <input
                className={`${inputCls} mt-4`}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Reason (required to reject, optional to cancel)…"
              />
            )}

            <div className="mt-5 flex flex-wrap justify-end gap-2">
              {selected.actions.canEdit && (
                <button className={btnGhost} onClick={() => openEdit(selected)} disabled={busy}>
                  Edit draft
                </button>
              )}
              {selected.actions.canSubmit && (
                <button
                  className={btnPrimary}
                  disabled={busy}
                  onClick={() =>
                    act({ action: "submit", id: selected.id }, "Transfer {no} submitted for approval.")
                  }
                >
                  Submit for approval
                </button>
              )}
              {selected.actions.canApprove && (
                <button
                  className={btnPrimary}
                  disabled={busy}
                  onClick={() =>
                    act({ action: "approve", id: selected.id }, "Transfer {no} approved.")
                  }
                >
                  <Check size={15} /> Approve
                </button>
              )}
              {selected.actions.canReject && (
                <button
                  className={btnDanger}
                  disabled={busy}
                  onClick={() =>
                    act(
                      { action: "reject", id: selected.id, reason },
                      "Transfer {no} rejected."
                    )
                  }
                >
                  Reject
                </button>
              )}
              {selected.actions.canDispatch && (
                <button
                  className={btnPrimary}
                  disabled={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        `Dispatch ${selected.transferNo}? Stock leaves ${selected.fromBranch.name} now and sits in transit until ${selected.toBranch.name} receives it.`
                      )
                    ) {
                      act(
                        { action: "dispatch", id: selected.id },
                        "Transfer {no} dispatched — stock is in transit."
                      );
                    }
                  }}
                >
                  <Truck size={15} /> Dispatch
                </button>
              )}
              {selected.actions.canCancel && (
                <button
                  className={btnDanger}
                  disabled={busy}
                  onClick={() =>
                    act(
                      { action: "cancel", id: selected.id, reason: reason || undefined },
                      "Transfer {no} cancelled."
                    )
                  }
                >
                  Cancel transfer
                </button>
              )}
              <button className={btnGhost} onClick={() => setSelected(null)} disabled={busy}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
