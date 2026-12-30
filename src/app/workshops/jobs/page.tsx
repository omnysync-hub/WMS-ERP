"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import PageHeader from "@/components/layout/PageHeader";
import { ClipboardList, RefreshCw, Search, Check, X, Package, Lock } from "lucide-react";

/**
 * Workshop Job Cards — web surface for the Bikes/HVAC SOP (module 16).
 *
 * Until now the manager/storekeeper steps (approve/reject, assign,
 * issue/return material, close) had API actions but no button anywhere,
 * so a diagnosed job sat in Pending Approval with material and
 * completion hard-blocked. This page lists every job card and exposes
 * those actions by status; the server (/api/workshops/jobs) enforces
 * the role gates and its refusal message is shown verbatim.
 */

interface Requisition {
  id: string;
  description: string;
  unit: string;
  requestedQty: number;
  issuedQty: number;
  returnedQty: number;
  status: string;
  productId?: string | null;
  totalCost?: number;
}

interface Job {
  id: string;
  jobNumber: string;
  workshopType: string;
  status: string;
  bikeRegNo?: string | null;
  bikeMakeModel?: string | null;
  brandModel?: string | null;
  unitType?: string | null;
  serialNumber?: string | null;
  customerName?: string | null;
  complaint: string;
  assignedStaffName?: string | null;
  inspectionFindings?: string | null;
  workRequired?: string | null;
  estimatedHours?: number | null;
  estimatedCost?: number | null;
  approvalStatus?: string | null;
  rejectionReason?: string | null;
  workDoneSummary?: string | null;
  totalJobCost?: number | null;
  deliveryStatus?: string | null;
  deliveredTo?: string | null;
  requisitions?: Requisition[];
  toolIssues?: Array<{ id: string; status: string }>;
  statusLogs?: Array<{ id: string; fromStatus?: string; toStatus: string; changedBy: string; notes?: string; changedAt: string }>;
}

const STATUSES = [
  "ALL",
  "Open",
  "Assigned",
  "Pending Approval",
  "Approved",
  "Rejected",
  "In Progress",
  "On Hold",
  "Completed",
  "Closed",
];

const inputCls =
  "w-full border border-zinc-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:border-[#0D7A5F]";
const labelCls = "text-[11px] font-bold uppercase tracking-wide text-zinc-500";

async function postAction(body: Record<string, unknown>) {
  const res = await fetch("/api/workshops/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.success === false) {
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data;
}

export default function WorkshopJobsPage() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [selected, setSelected] = useState<Job | null>(null);
  const [staff, setStaff] = useState<Array<{ id: string; name: string; designation?: string; role?: string }>>([]);
  const [products, setProducts] = useState<Array<{ id: string; name: string; sku?: string; unit: string; stockQuantity: number }>>([]);
  const [typeFilter, setTypeFilter] = useState("ALL");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [assignStaffId, setAssignStaffId] = useState("");
  const [decisionReason, setDecisionReason] = useState("");
  const [productId, setProductId] = useState("");
  const [requestQty, setRequestQty] = useState("1");
  const [reqQty, setReqQty] = useState<Record<string, string>>({});
  const [returnReason, setReturnReason] = useState<Record<string, string>>({});
  const [deliveredTo, setDeliveredTo] = useState("");
  const [deliveryStatus, setDeliveryStatus] = useState("Delivered");
  const [closeNotes, setCloseNotes] = useState("");

  const loadJobs = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetch("/api/workshops/jobs");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "Could not load workshop job cards.");
      setJobs(data.data || []);
      setError("");
    } catch (e: any) {
      setError(e?.message || "Could not load workshop job cards.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    const res = await fetch(`/api/workshops/jobs?id=${encodeURIComponent(id)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || "Could not load this job card.");
    setSelected(data.data);
  }, []);

  useEffect(() => {
    loadJobs();
    fetch("/api/workshops/options")
      .then((r) => r.json())
      .then((d) => {
        if (d?.success) {
          setStaff(d.data?.staff || []);
          setProducts(d.data?.products || []);
        }
      })
      .catch(() => {});
  }, [loadJobs]);

  const filtered = useMemo(
    () =>
      jobs.filter((j) => {
        if (typeFilter !== "ALL" && j.workshopType !== typeFilter) return false;
        if (statusFilter !== "ALL" && j.status !== statusFilter) return false;
        const q = search.trim().toLowerCase();
        if (!q) return true;
        return `${j.jobNumber} ${j.bikeRegNo || ""} ${j.brandModel || ""} ${j.customerName || ""} ${j.complaint}`
          .toLowerCase()
          .includes(q);
      }),
    [jobs, typeFilter, statusFilter, search]
  );

  const pendingCount = jobs.filter((j) => j.status === "Pending Approval").length;

  async function act(body: Record<string, unknown>, success: string) {
    if (!selected) return;
    try {
      setBusy(true);
      setError("");
      setNotice("");
      const data = await postAction(body);
      setNotice(data?.message || success);
      await Promise.all([loadJobs(), loadDetail(selected.id)]);
    } catch (e: any) {
      setError(e?.message || "Action failed.");
    } finally {
      setBusy(false);
    }
  }

  const job = selected;
  const requisitions = job?.requisitions || [];
  const toolsOut = (job?.toolIssues || []).filter((t) => t.status === "issued").length;
  const pendingReqs = requisitions.filter((r) => r.status === "requested").length;
  const selectedStaff = staff.find((s) => s.id === assignStaffId);
  const selectedProduct = products.find((p) => p.id === productId);

  return (
    <div className="p-6 space-y-5 max-w-7xl mx-auto">
      <PageHeader
        moduleName="Workshops"
        title="Workshop Job Cards"
        subtitle="Bikes and HVAC job cards — assign, manager approve/reject, material issue/return and close. Role gates are enforced by the server."
      />

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl px-4 py-3">{error}</div>
      )}
      {notice && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-700 text-sm rounded-xl px-4 py-3">{notice}</div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-4 h-4 absolute left-3 top-2.5 text-zinc-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search job no, reg no, unit, customer, complaint"
            className={`${inputCls} pl-9`}
          />
        </div>
        <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="border border-zinc-300 rounded-lg px-3 py-2 text-sm bg-white">
          <option value="ALL">All workshops</option>
          <option value="bike">Bikes</option>
          <option value="hvac">HVAC</option>
        </select>
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="border border-zinc-300 rounded-lg px-3 py-2 text-sm bg-white">
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {s === "ALL" ? "All statuses" : s}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => {
            loadJobs();
            if (job) loadDetail(job.id).catch((e) => setError(e.message));
          }}
          className="inline-flex items-center gap-1.5 border border-zinc-300 bg-white rounded-lg px-3 py-2 text-sm font-semibold hover:border-[#0D7A5F]"
        >
          <RefreshCw className="w-4 h-4" /> Refresh
        </button>
        {pendingCount > 0 && (
          <span className="text-xs font-bold bg-amber-100 text-amber-800 border border-amber-200 rounded-full px-2.5 py-1">
            {pendingCount} pending manager approval
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-4 items-start">
        {/* List */}
        <div className="lg:col-span-2 bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-100 flex items-center gap-2">
            <ClipboardList className="w-4 h-4 text-[#0D7A5F]" />
            <span className="text-sm font-bold text-zinc-800">
              {loading ? "Loading…" : `${filtered.length} job card(s)`}
            </span>
          </div>
          <div className="max-h-[70vh] overflow-y-auto divide-y divide-zinc-100">
            {filtered.map((j) => (
              <button
                key={j.id}
                type="button"
                onClick={() => loadDetail(j.id).catch((e) => setError(e.message))}
                className={`w-full text-left px-4 py-3 hover:bg-zinc-50 ${job?.id === j.id ? "bg-emerald-50/60" : ""}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-bold text-[#0D7A5F]">{j.jobNumber}</span>
                  <span
                    className={`text-[10px] font-bold uppercase rounded-full px-2 py-0.5 border ${
                      j.status === "Pending Approval"
                        ? "bg-amber-100 text-amber-800 border-amber-200"
                        : j.status === "Closed"
                          ? "bg-zinc-100 text-zinc-600 border-zinc-200"
                          : j.status === "Rejected"
                            ? "bg-red-50 text-red-700 border-red-200"
                            : "bg-emerald-50 text-emerald-700 border-emerald-200"
                    }`}
                  >
                    {j.status}
                  </span>
                </div>
                <div className="text-sm font-semibold text-zinc-800 mt-0.5">
                  {j.workshopType === "bike"
                    ? `${j.bikeRegNo || "Bike"} ${j.bikeMakeModel ? `• ${j.bikeMakeModel}` : ""}`
                    : `${j.brandModel || "HVAC unit"} ${j.unitType ? `• ${j.unitType}` : ""}`}
                </div>
                <div className="text-xs text-zinc-500 truncate">
                  {j.customerName || "Walk-in"} • {j.complaint}
                </div>
                <div className="text-[11px] text-zinc-400">
                  {j.assignedStaffName ? `Assigned: ${j.assignedStaffName}` : "Unassigned"}
                </div>
              </button>
            ))}
            {!loading && filtered.length === 0 && (
              <div className="px-4 py-8 text-center text-sm text-zinc-500">
                No job cards match. New cards are created from the Bikes / HVAC workshop apps.
              </div>
            )}
          </div>
        </div>

        {/* Detail + actions */}
        <div className="lg:col-span-3 space-y-4">
          {!job ? (
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs px-5 py-10 text-center text-sm text-zinc-500">
              Select a job card to assign staff, approve or reject the diagnosis, issue or
              return material, and close the job.
            </div>
          ) : (
            <>
              <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-sm font-bold text-[#0D7A5F]">{job.jobNumber}</span>
                  <span className="text-sm font-bold text-zinc-700">
                    {job.status}
                    {job.totalJobCost ? ` • PKR ${Number(job.totalJobCost).toLocaleString()}` : ""}
                  </span>
                </div>
                <div className="text-base font-bold text-zinc-900">
                  {job.workshopType === "bike"
                    ? `${job.bikeRegNo || ""} ${job.bikeMakeModel || ""}`
                    : `${job.brandModel || ""} ${job.unitType || ""} ${job.serialNumber ? `• S/N ${job.serialNumber}` : ""}`}
                </div>
                <p className="text-sm text-zinc-600">{job.complaint}</p>
                <p className="text-xs text-zinc-500">
                  Customer: {job.customerName || "Walk-in"} • Assigned:{" "}
                  {job.assignedStaffName || "nobody yet"}
                </p>
                {job.inspectionFindings && (
                  <div className="bg-zinc-50 border border-zinc-100 rounded-lg px-3 py-2 text-sm text-zinc-700">
                    <div>
                      <span className="font-semibold">Findings:</span> {job.inspectionFindings}
                    </div>
                    <div>
                      <span className="font-semibold">Work required:</span> {job.workRequired || "—"}
                    </div>
                    <div className="text-xs text-zinc-500">
                      Est. {job.estimatedHours ?? "—"} hrs • PKR{" "}
                      {Number(job.estimatedCost || 0).toLocaleString()} • Approval:{" "}
                      {job.approvalStatus || "pending"}
                    </div>
                  </div>
                )}
                {job.status === "Rejected" && (
                  <p className="text-sm text-red-700">
                    Rejected: {job.rejectionReason || "by manager"}. The mechanic updates the
                    diagnosis in the app and resubmits.
                  </p>
                )}
                {job.workDoneSummary && (
                  <p className="text-sm text-zinc-700">
                    <span className="font-semibold">Work done:</span> {job.workDoneSummary}
                  </p>
                )}
                {job.status === "Closed" && (
                  <p className="text-sm text-emerald-700">
                    {job.deliveryStatus || "Closed"}
                    {job.deliveredTo ? ` • Delivered to ${job.deliveredTo}` : ""}
                  </p>
                )}
              </div>

              {job.status !== "Closed" && (
                <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 space-y-2">
                  <div className={labelCls}>Step 2 — Assign staff (supervisor / manager)</div>
                  <div className="flex gap-2">
                    <select value={assignStaffId} onChange={(e) => setAssignStaffId(e.target.value)} className={inputCls}>
                      <option value="">Select staff…</option>
                      {staff.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                          {s.designation ? ` — ${s.designation}` : s.role ? ` — ${s.role}` : ""}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={busy || !selectedStaff}
                      onClick={() =>
                        act(
                          { action: "assign", jobCardId: job.id, staffId: selectedStaff!.id, staffName: selectedStaff!.name },
                          "Staff assigned."
                        )
                      }
                      className="shrink-0 bg-sky-700 text-white text-sm font-bold rounded-lg px-4 py-2 disabled:opacity-40"
                    >
                      Assign
                    </button>
                  </div>
                </div>
              )}

              {(job.status === "Pending Approval" || job.status === "Under Inspection") && (
                <div className="bg-white rounded-xl border border-amber-200 shadow-xs p-5 space-y-2">
                  <div className={labelCls}>Step 4 — Manager approval</div>
                  <p className="text-xs text-zinc-500">
                    Material requests and completion stay blocked until this diagnosis is approved.
                  </p>
                  <input
                    value={decisionReason}
                    onChange={(e) => setDecisionReason(e.target.value)}
                    placeholder="Reason (required to reject, optional to approve)"
                    className={inputCls}
                  />
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        act(
                          { action: "approve", jobCardId: job.id, reason: decisionReason.trim() || undefined },
                          "Diagnosis approved."
                        )
                      }
                      className="flex-1 inline-flex items-center justify-center gap-1.5 bg-emerald-600 text-white text-sm font-bold rounded-lg px-4 py-2.5 disabled:opacity-40"
                    >
                      <Check className="w-4 h-4" /> Approve Diagnosis
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        if (!decisionReason.trim()) {
                          setError("Write why the diagnosis is being rejected first.");
                          return;
                        }
                        act(
                          { action: "reject", jobCardId: job.id, reason: decisionReason.trim() },
                          "Diagnosis rejected."
                        );
                      }}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 bg-red-700 text-white text-sm font-bold rounded-lg px-4 py-2.5 disabled:opacity-40"
                    >
                      <X className="w-4 h-4" /> Reject
                    </button>
                  </div>
                </div>
              )}

              {["Approved", "In Progress", "On Hold"].includes(job.status) && (
                <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 space-y-2">
                  <div className={labelCls}>Step 5 — Request store product</div>
                  <div className="flex gap-2">
                    <select value={productId} onChange={(e) => setProductId(e.target.value)} className={inputCls}>
                      <option value="">Select store product…</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.sku ? ` (${p.sku})` : ""} — stock {p.stockQuantity} {p.unit}
                        </option>
                      ))}
                    </select>
                    <input
                      value={requestQty}
                      onChange={(e) => setRequestQty(e.target.value)}
                      type="number"
                      min="0"
                      step="any"
                      className="w-24 border border-zinc-300 rounded-lg px-3 py-2 text-sm bg-white"
                      aria-label="Request quantity"
                    />
                    <button
                      type="button"
                      disabled={busy || !selectedProduct || !(Number(requestQty) > 0)}
                      onClick={() =>
                        act(
                          {
                            action: "request_material",
                            jobCardId: job.id,
                            items: [
                              {
                                productId: selectedProduct!.id,
                                itemCode: selectedProduct!.sku || undefined,
                                description: selectedProduct!.name,
                                requestedQty: Number(requestQty),
                                unit: selectedProduct!.unit,
                              },
                            ],
                          },
                          "Material requested."
                        )
                      }
                      className="shrink-0 inline-flex items-center gap-1.5 bg-[#0D7A5F] text-white text-sm font-bold rounded-lg px-4 py-2 disabled:opacity-40"
                    >
                      <Package className="w-4 h-4" /> Request
                    </button>
                  </div>
                </div>
              )}

              {requisitions.length > 0 && job.status !== "Closed" && (
                <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 space-y-3">
                  <div className={labelCls}>Step 6 — Issue / return material (storekeeper)</div>
                  {requisitions.map((req) => {
                    const remaining = Math.max(0, req.requestedQty - (req.issuedQty || 0));
                    const returnable = Math.max(0, (req.issuedQty || 0) - (req.returnedQty || 0));
                    return (
                      <div key={req.id} className="border border-zinc-100 bg-zinc-50 rounded-lg px-3 py-2.5 space-y-2">
                        <div className="flex flex-wrap justify-between gap-2 text-sm">
                          <span className="font-semibold text-zinc-800">{req.description}</span>
                          <span className="text-xs text-zinc-500">
                            Requested {req.requestedQty} {req.unit} • Issued {req.issuedQty || 0} •
                            Returned {req.returnedQty || 0} • {req.status}
                            {req.productId ? " • store product" : " • free text"}
                          </span>
                        </div>
                        {(remaining > 0 || returnable > 0) && (
                          <div className="flex flex-wrap gap-2">
                            <input
                              value={reqQty[req.id] || ""}
                              onChange={(e) => setReqQty((m) => ({ ...m, [req.id]: e.target.value }))}
                              type="number"
                              min="0"
                              step="any"
                              placeholder={`Qty (issue ≤ ${remaining}, return ≤ ${returnable})`}
                              className="w-52 border border-zinc-300 rounded-lg px-3 py-2 text-sm bg-white"
                            />
                            {remaining > 0 && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  const qty = Number(reqQty[req.id]);
                                  if (!(qty > 0) || qty > remaining) {
                                    setError(`Enter an issue quantity between 0 and ${remaining}.`);
                                    return;
                                  }
                                  act({ action: "issue_material", requisitionId: req.id, issuedQty: qty }, "Material issued.");
                                }}
                                className="bg-teal-700 text-white text-sm font-bold rounded-lg px-4 py-2 disabled:opacity-40"
                              >
                                Issue Material
                              </button>
                            )}
                            {returnable > 0 && (
                              <>
                                <input
                                  value={returnReason[req.id] || ""}
                                  onChange={(e) => setReturnReason((m) => ({ ...m, [req.id]: e.target.value }))}
                                  placeholder="Return reason (required)"
                                  className="flex-1 min-w-[180px] border border-zinc-300 rounded-lg px-3 py-2 text-sm bg-white"
                                />
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => {
                                    const qty = Number(reqQty[req.id]);
                                    const reason = (returnReason[req.id] || "").trim();
                                    if (!(qty > 0) || qty > returnable) {
                                      setError(`Enter a return quantity between 0 and ${returnable}.`);
                                      return;
                                    }
                                    if (!reason) {
                                      setError("Write why this material is being returned.");
                                      return;
                                    }
                                    act(
                                      { action: "return_material", requisitionId: req.id, returnedQty: qty, returnReason: reason },
                                      "Material returned."
                                    );
                                  }}
                                  className="bg-zinc-700 text-white text-sm font-bold rounded-lg px-4 py-2 disabled:opacity-40"
                                >
                                  Return Material
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {job.status === "Completed" && (
                <div className="bg-white rounded-xl border border-emerald-200 shadow-xs p-5 space-y-2">
                  <div className={labelCls}>Step 10 — Close job card (manager)</div>
                  {(toolsOut > 0 || pendingReqs > 0) && (
                    <p className="text-sm text-amber-700">
                      Close is blocked until
                      {toolsOut > 0 ? ` ${toolsOut} tool(s) still checked out are returned` : ""}
                      {toolsOut > 0 && pendingReqs > 0 ? " and" : ""}
                      {pendingReqs > 0 ? ` ${pendingReqs} requested requisition(s) are settled` : ""}.
                    </p>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      value={deliveredTo}
                      onChange={(e) => setDeliveredTo(e.target.value)}
                      placeholder="Delivered to (customer name)"
                      className={inputCls}
                    />
                    <select value={deliveryStatus} onChange={(e) => setDeliveryStatus(e.target.value)} className={inputCls}>
                      <option>Delivered</option>
                      <option>Ready for Delivery</option>
                    </select>
                  </div>
                  <input
                    value={closeNotes}
                    onChange={(e) => setCloseNotes(e.target.value)}
                    placeholder="Close notes (optional)"
                    className={inputCls}
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      act(
                        {
                          action: "close",
                          jobCardId: job.id,
                          deliveredTo: deliveredTo.trim() || undefined,
                          deliveryStatus,
                          closeNotes: closeNotes.trim() || undefined,
                        },
                        "Job card closed."
                      )
                    }
                    className="w-full inline-flex items-center justify-center gap-1.5 bg-emerald-600 text-white text-sm font-bold rounded-lg px-4 py-2.5 disabled:opacity-40"
                  >
                    <Lock className="w-4 h-4" /> Close Job Card
                  </button>
                </div>
              )}

              {(job.statusLogs?.length || 0) > 0 && (
                <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 space-y-1.5">
                  <div className={labelCls}>Status history</div>
                  {job.statusLogs!.map((log) => (
                    <div key={log.id} className="text-xs text-zinc-600">
                      <span className="font-semibold text-zinc-800">
                        {log.fromStatus ? `${log.fromStatus} → ` : ""}
                        {log.toStatus}
                      </span>{" "}
                      by {log.changedBy}
                      {log.notes ? ` — ${log.notes}` : ""}{" "}
                      <span className="text-zinc-400">
                        {new Date(log.changedAt).toLocaleString("en-PK", { timeZone: "Asia/Karachi" })}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
