"use client";

/**
 * ProjectMaterialTab — material requests against BOQ lines (Projects flow).
 *
 * Flow: ONLY the project supervisor raises a request (team members cannot) ->
 * PM approves/rejects -> store issues a Delivery Challan (DC) -> signed DC
 * uploaded = delivered -> MIR approved (signed MIR uploaded) = installed.
 * Unused material is returned with a note.
 *
 * Data: GET /api/projects/flow?projectId=…  ({ materialRequests: [...] })
 * Actions (POST /api/projects/flow): material_request_create,
 * material_pm_decide, material_issue_dc, material_signed_dc, material_mir,
 * material_return.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Package,
  Plus,
  Check,
  X,
  Truck,
  Upload,
  ExternalLink,
  AlertTriangle,
  RefreshCw,
  ShieldCheck,
  RotateCcw,
  PackageCheck,
} from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";

export interface MaterialRequest {
  id: string;
  boqItemId?: string | null;
  title: string;
  qty: number;
  unit?: string | null;
  estimatedRate?: number | null;
  actualRate?: number | null;
  status?: string | null; // pending_pm | pm_approved | rejected | issued | purchased | delivered | installed | returned
  requestedBy?: string | null;
  approvedBy?: string | null;
  dcNumber?: string | null;
  signedDcUrl?: string | null;
  mirStatus?: string | null; // pending | approved | rejected
  mirSignedUrl?: string | null;
  returnNote?: string | null;
  prId?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface MaterialBoqOption {
  id: string;
  itemCode?: string | null;
  description?: string | null;
  unit?: string | null;
  plannedQty?: number | null;
  unitRate?: number | null;
  costRate?: number | null;
}

interface ProjectMaterialTabProps {
  projectId: string;
  boqItems?: MaterialBoqOption[];
  /** Optional permission overrides; falls back to the signed-in role. */
  permissions?: Partial<Record<string, boolean>>;
  /** True when the signed-in user is this project's supervisor. */
  isSupervisor?: boolean;
  /** True when the signed-in user is this project's PM/AM. */
  isProjectManager?: boolean;
  supervisorName?: string | null;
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

const inputCls =
  "h-8 px-2.5 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const selectCls =
  "h-8 px-2 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

const FILE_DATA_URL_MAX_LENGTH = 2_700_000;
const FILE_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"];

const STATUS_META: Record<string, { label: string; cls: string }> = {
  pending_pm: { label: "Waiting for PM", cls: "bg-amber-100 text-amber-800" },
  pm_approved: { label: "PM Approved", cls: "bg-blue-100 text-blue-800" },
  rejected: { label: "Rejected", cls: "bg-rose-100 text-rose-800" },
  issued: { label: "DC Issued — in transit", cls: "bg-purple-100 text-purple-800" },
  purchased: { label: "Purchased", cls: "bg-purple-100 text-purple-800" },
  delivered: { label: "Delivered (signed DC)", cls: "bg-teal-100 text-teal-800" },
  installed: { label: "Installed (MIR approved)", cls: "bg-emerald-100 text-emerald-800" },
  returned: { label: "Returned", cls: "bg-[#F4F4F5] text-[#52525B]" },
};

const FILTERS: Array<{ value: string; label: string }> = [
  { value: "all", label: "All" },
  { value: "pending_pm", label: "Waiting for PM" },
  { value: "pm_approved", label: "PM Approved" },
  { value: "issued", label: "DC Issued" },
  { value: "delivered", label: "Delivered" },
  { value: "installed", label: "Installed" },
  { value: "rejected", label: "Rejected" },
  { value: "returned", label: "Returned" },
];

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export default function ProjectMaterialTab({
  projectId,
  boqItems = [],
  permissions,
  isSupervisor,
  isProjectManager,
  supervisorName,
  onRefresh,
  showToast,
}: ProjectMaterialTabProps) {
  const { hasPermission } = useRole();
  const can = useCallback(
    (key: string) =>
      permissions && key in permissions ? Boolean(permissions[key]) : hasPermission(key),
    [permissions, hasPermission]
  );
  const canManage = can("projects.manage");
  const canManageOrPm = canManage || isProjectManager === true;
  // Signed-DC / return: PM/AM or supervisor (unknown supervisor state shows
  // the button and the server enforces).
  const canSiteConfirm = canManageOrPm || isSupervisor !== false;
  const canDeliveryOrder = can("projects.delivery_order");
  const canDocsApprove = can("projects.documents_approve");
  // Supervisor raises requests; PM/manage may also raise on his behalf.
  const canRequest = isSupervisor === true || canManage;
  const requestBlocked = isSupervisor === false && !canManage;

  const [requests, setRequests] = useState<MaterialRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("all");

  // New request form
  const [boqItemId, setBoqItemId] = useState("");
  const [title, setTitle] = useState("");
  const [qty, setQty] = useState("");
  const [unit, setUnit] = useState("pcs");
  const [estimatedRate, setEstimatedRate] = useState("");

  // Per-request inline inputs (dc number, signed DC, MIR, return note…)
  const [rowInputs, setRowInputs] = useState<Record<string, Record<string, string>>>({});
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [fileTarget, setFileTarget] = useState<{ id: string; field: string } | null>(null);

  const setRowInput = (id: string, field: string, value: string) =>
    setRowInputs((prev) => ({ ...prev, [id]: { ...(prev[id] || {}), [field]: value } }));
  const rowInput = (id: string, field: string) => rowInputs[id]?.[field] || "";

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const res = await fetch(`/api/projects/flow?projectId=${encodeURIComponent(projectId)}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Could not load material requests.");
      }
      const data = await res.json().catch(() => ({}));
      const root = data?.data || data?.flow || data || {};
      const list = root.materialRequests || root.materials || [];
      setRequests(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setLoadError(e.message || "Could not load material requests.");
      setRequests([]);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const selectedBoq = boqItems.find((b) => b.id === boqItemId);
  const alreadyRequestedQty = useMemo(
    () =>
      requests
        .filter(
          (r) =>
            r.boqItemId === boqItemId &&
            !["rejected", "returned"].includes(r.status || "")
        )
        .reduce((s, r) => s + num(r.qty), 0),
    [requests, boqItemId]
  );

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: requests.length };
    for (const r of requests) c[r.status || "pending_pm"] = (c[r.status || "pending_pm"] || 0) + 1;
    return c;
  }, [requests]);

  const visible = useMemo(
    () =>
      [...requests]
        .filter((r) => filter === "all" || (r.status || "pending_pm") === filter)
        .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))),
    [requests, filter]
  );

  async function postFlow(
    action: string,
    extra: Record<string, any>,
    successMsg: string
  ): Promise<boolean> {
    try {
      setBusy(true);
      const send = async (payload: Record<string, any>) => {
        const res = await fetch("/api/projects/flow", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, projectId, ...payload }),
        });
        const data = await res.json().catch(() => ({}));
        return { res, data };
      };
      let { res, data } = await send(extra);
      if (!res.ok) {
        const message = data?.error || data?.message || "Action failed. Please try again.";
        // Track & Control overrun gate: warn-approval mode returns
        // 409 OVERRUN_WARNING; acknowledging proceeds and logs an overrun
        // issue for PM/manager approval. Block mode (code OVERRUN) is final.
        if (data?.code === "OVERRUN_WARNING" || data?.requiresAcknowledgement) {
          const ok = window.confirm(
            `${message}\n\nProceed anyway? An overrun issue will be logged for PM / manager approval.`
          );
          if (!ok) {
            showToast("Not recorded — overrun not acknowledged.", "info");
            return false;
          }
          ({ res, data } = await send({ ...extra, acknowledgeOverrun: true }));
        }
      }
      if (!res.ok) {
        const missing = Array.isArray(data?.missing) ? `: ${data.missing.join(", ")}` : "";
        throw new Error(`${data?.error || data?.message || "Action failed"}${missing}`);
      }
      showToast(successMsg, "success");
      await load();
      onRefresh();
      return true;
    } catch (e: any) {
      showToast(e.message || "Action failed", "error");
      return false;
    } finally {
      setBusy(false);
    }
  }

  const pickBoq = (id: string) => {
    setBoqItemId(id);
    const item = boqItems.find((b) => b.id === id);
    if (item) {
      if (!title.trim()) setTitle(item.description || "");
      if (item.unit) setUnit(item.unit);
      const rate = num(item.costRate) || num(item.unitRate);
      if (rate > 0) setEstimatedRate(String(rate));
    }
  };

  const handleCreate = async () => {
    if (boqItems.length > 0 && !boqItemId) {
      showToast("Select the BOQ line this material is requested against.", "error");
      return;
    }
    if (!title.trim() || !(Number(qty) > 0)) {
      showToast("Material title and a positive quantity are required.", "error");
      return;
    }
    const ok = await postFlow(
      "material_request_create",
      {
        boqItemId: boqItemId || undefined,
        title: title.trim(),
        qty: Number(qty),
        unit: unit.trim() || "pcs",
        estimatedRate: Number(estimatedRate) || 0,
      },
      "Material request sent to the PM for approval."
    );
    if (ok) {
      setTitle("");
      setQty("");
      setEstimatedRate("");
      setBoqItemId("");
    }
  };

  function readFile(file: File | undefined | null) {
    if (!file || !fileTarget) return;
    if (!FILE_TYPES.includes(file.type)) {
      showToast("File must be a JPEG, PNG, WebP image or a PDF.", "error");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      if (!dataUrl) {
        showToast("Could not read the selected file.", "error");
        return;
      }
      if (dataUrl.length > FILE_DATA_URL_MAX_LENGTH) {
        showToast("File is too large. Please choose a smaller photo (under ~2 MB).", "error");
        return;
      }
      setRowInput(fileTarget.id, fileTarget.field, dataUrl);
      setRowInput(fileTarget.id, `${fileTarget.field}Name`, file.name);
    };
    reader.onerror = () => showToast("Could not read the selected file.", "error");
    reader.readAsDataURL(file);
  }

  const uploadField = (req: MaterialRequest, field: string, label: string) => {
    const value = rowInput(req.id, field);
    const name = rowInput(req.id, `${field}Name`);
    return (
      <div className="space-y-1.5 min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={btnGhost}
            onClick={() => {
              setFileTarget({ id: req.id, field });
              fileInputRef.current?.click();
            }}
          >
            <Upload className="w-3.5 h-3.5" /> {label}
          </button>
          {name && (
            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 min-w-0 max-w-full [overflow-wrap:anywhere]">
              <Check className="w-3.5 h-3.5 shrink-0" /> {name}
            </span>
          )}
        </div>
        <input
          value={value.startsWith("data:") ? "" : value}
          onChange={(e) => {
            setRowInput(req.id, field, e.target.value);
            setRowInput(req.id, `${field}Name`, "");
          }}
          placeholder="…or paste file URL"
          className={inputCls}
        />
      </div>
    );
  };

  const boqLabel = (id?: string | null) => {
    if (!id) return null;
    const item = boqItems.find((b) => b.id === id);
    return item ? `${item.itemCode || "BOQ"} — ${item.description || ""}`.trim() : null;
  };

  const renderActions = (req: MaterialRequest) => {
    const status = req.status || "pending_pm";
    const payload = { requestId: req.id, materialRequestId: req.id };
    return (
      <div className="space-y-2">
        {status === "pending_pm" && canManageOrPm && (
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={rowInput(req.id, "decisionNote")}
              onChange={(e) => setRowInput(req.id, "decisionNote", e.target.value)}
              placeholder="PM note (optional)"
              className={cn(inputCls, "min-w-0 sm:max-w-[240px]")}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                postFlow(
                  "material_pm_decide",
                  { ...payload, decision: "approve", approve: true, note: rowInput(req.id, "decisionNote") || undefined },
                  "Material request approved by PM. Store can now issue the DC."
                )
              }
              className={btnPrimary}
            >
              <Check className="w-3.5 h-3.5" /> PM Approve
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                postFlow(
                  "material_pm_decide",
                  { ...payload, decision: "reject", approve: false, note: rowInput(req.id, "decisionNote") || undefined },
                  "Material request rejected by PM."
                )
              }
              className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
            >
              <X className="w-3.5 h-3.5" /> Reject
            </button>
          </div>
        )}

        {status === "pm_approved" && (canDeliveryOrder || canManageOrPm) && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input
              value={rowInput(req.id, "dcNumber")}
              onChange={(e) => setRowInput(req.id, "dcNumber", e.target.value)}
              placeholder="DC number (blank = auto)"
              className={inputCls}
            />
            <input
              type="number"
              min="0"
              value={rowInput(req.id, "actualRate")}
              onChange={(e) => setRowInput(req.id, "actualRate", e.target.value)}
              placeholder="Actual rate (optional)"
              className={inputCls}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                postFlow(
                  "material_issue_dc",
                  {
                    ...payload,
                    dcNumber: rowInput(req.id, "dcNumber").trim() || undefined,
                    actualRate: Number(rowInput(req.id, "actualRate")) || undefined,
                  },
                  "Delivery Challan issued — material is on its way to site."
                )
              }
              className={btnPrimary}
            >
              <Truck className="w-3.5 h-3.5" /> Issue DC
            </button>
          </div>
        )}

        {(status === "issued" || status === "purchased") && canSiteConfirm && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-start">
            {uploadField(req, "signedDcUrl", "Upload signed DC")}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const url = rowInput(req.id, "signedDcUrl").trim();
                if (!url) {
                  showToast("Upload the signed DC (or paste its URL) — delivery is only recorded against a signed DC.", "error");
                  return;
                }
                postFlow(
                  "material_signed_dc",
                  { ...payload, signedDcUrl: url, url },
                  "Signed DC recorded — material marked delivered."
                );
              }}
              className={cn(btnPrimary, "justify-center")}
            >
              <PackageCheck className="w-3.5 h-3.5" /> Mark Delivered (signed DC)
            </button>
          </div>
        )}

        {status === "delivered" && (canDocsApprove || canManageOrPm) && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-start">
            {uploadField(req, "mirSignedUrl", "Upload signed MIR")}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const url = rowInput(req.id, "mirSignedUrl").trim();
                  if (!url) {
                    showToast("Upload the signed MIR (or paste its URL) before approving installation.", "error");
                    return;
                  }
                  postFlow(
                    "material_mir",
                    {
                      ...payload,
                      decision: "approve",
                      approve: true,
                      mirSignedUrl: url,
                      url,
                    },
                    "MIR approved — material marked installed."
                  );
                }}
                className={btnPrimary}
              >
                <ShieldCheck className="w-3.5 h-3.5" /> Approve MIR → Installed
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  postFlow(
                    "material_mir",
                    { ...payload, decision: "reject", approve: false },
                    "MIR rejected — material stays delivered, not installed."
                  )
                }
                className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
              >
                <X className="w-3.5 h-3.5" /> Reject MIR
              </button>
            </div>
          </div>
        )}

        {["issued", "purchased", "delivered", "installed"].includes(status) &&
          canSiteConfirm && (
            <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-dashed border-[#E4E4E7]">
              <input
                value={rowInput(req.id, "returnNote")}
                onChange={(e) => setRowInput(req.id, "returnNote", e.target.value)}
                placeholder="Return note (qty / condition)"
                className={cn(inputCls, "min-w-0 sm:max-w-[280px]")}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const note = rowInput(req.id, "returnNote").trim();
                  if (!note) {
                    showToast("Add a return note (quantity and condition) before recording the return.", "error");
                    return;
                  }
                  if (window.confirm("Record this material as returned to store?"))
                    postFlow("material_return", { ...payload, returnNote: note, note }, "Material return recorded.");
                }}
                className={btnGhost}
              >
                <RotateCcw className="w-3.5 h-3.5" /> Return Material
              </button>
            </div>
          )}
      </div>
    );
  };

  if (loading) {
    return (
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-6 shadow-xs">
        <p className="text-xs text-[#71717A]">Loading material requests…</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,application/pdf"
        className="hidden"
        onChange={(e) => {
          readFile(e.target.files?.[0]);
          e.target.value = "";
        }}
      />

      {/* Summary */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          { label: "Waiting for PM", value: counts.pending_pm || 0 },
          { label: "DC Issued / In Transit", value: (counts.issued || 0) + (counts.purchased || 0) },
          { label: "Delivered", value: counts.delivered || 0 },
          { label: "Installed", value: counts.installed || 0 },
        ].map((f) => (
          <div key={f.label} className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs">
            <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
              {f.label}
            </span>
            <span className="font-mono font-bold text-sm text-[#18181B] mt-1 block">{f.value}</span>
          </div>
        ))}
      </div>

      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 flex flex-wrap items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          <p className="text-xs text-rose-800 flex-1 min-w-0 break-words">{loadError}</p>
          <button type="button" onClick={load} className={btnGhost}>
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
      )}

      {/* New request */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <Package className="w-4 h-4 text-[#0D7A5F]" />
            Material Requests — against BOQ lines
          </h3>
          <p className="text-[11px] text-[#71717A] mt-0.5">
            Only the project supervisor{supervisorName ? ` (${supervisorName})` : ""} can raise a
            material request — team members cannot. PM approves, store issues the DC, signed DC =
            delivered, approved MIR = installed.
          </p>
        </div>
        <div className="p-4">
          {requestBlocked ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 flex gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <p className="text-xs text-amber-900">
                Material requests are raised by the project supervisor only. Please ask{" "}
                {supervisorName || "the supervisor"} to raise this request — it keeps one person
                accountable for site material.
              </p>
            </div>
          ) : canRequest || isSupervisor === undefined ? (
            <div className="space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
                <select
                  value={boqItemId}
                  onChange={(e) => pickBoq(e.target.value)}
                  className={cn(selectCls, "lg:col-span-2")}
                  aria-label="BOQ line"
                >
                  <option value="">Select BOQ line…</option>
                  {boqItems.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.itemCode || "BOQ"} — {b.description || ""}
                      {b.plannedQty ? ` (quoted ${b.plannedQty} ${b.unit || ""})` : ""}
                    </option>
                  ))}
                </select>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Material title"
                  className={inputCls}
                />
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="number"
                    min="0"
                    value={qty}
                    onChange={(e) => setQty(e.target.value)}
                    placeholder="Qty"
                    className={inputCls}
                  />
                  <input
                    value={unit}
                    onChange={(e) => setUnit(e.target.value)}
                    placeholder="Unit"
                    className={inputCls}
                  />
                </div>
                <input
                  type="number"
                  min="0"
                  value={estimatedRate}
                  onChange={(e) => setEstimatedRate(e.target.value)}
                  placeholder="Estimated rate"
                  className={inputCls}
                />
              </div>
              {selectedBoq && (
                <p className="text-[11px] text-[#71717A] break-words">
                  Quoted on this BOQ line:{" "}
                  <span className="font-bold text-[#18181B]">
                    {num(selectedBoq.plannedQty)} {selectedBoq.unit || ""}
                  </span>{" "}
                  · already requested:{" "}
                  <span className="font-bold text-[#18181B]">{alreadyRequestedQty}</span>
                  {Number(qty) > 0 && num(selectedBoq.plannedQty) > 0 &&
                  alreadyRequestedQty + Number(qty) > num(selectedBoq.plannedQty) ? (
                    <span className="text-amber-700 font-semibold">
                      {" "}
                      — this request takes the line over its quoted quantity, so overrun approval
                      will be needed.
                    </span>
                  ) : null}
                  {Number(qty) > 0 && Number(estimatedRate) > 0 ? (
                    <> · estimated value {formatCurrency(Number(qty) * Number(estimatedRate))}</>
                  ) : null}
                </p>
              )}
              <button type="button" onClick={handleCreate} disabled={busy} className={btnPrimary}>
                <Plus className="w-3.5 h-3.5" /> Raise Material Request
              </button>
              {isSupervisor === undefined && !canManage && (
                <p className="text-[11px] text-[#A1A1AA] italic">
                  Note: the server only accepts requests from the project supervisor (or PM).
                </p>
              )}
            </div>
          ) : (
            <p className="text-[11px] text-[#A1A1AA] italic">
              Material requests are raised by the project supervisor only.
            </p>
          )}
        </div>
      </div>

      {/* List */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-xs font-bold text-[#18181B]">Requests & Delivery Trail</h3>
            <button type="button" onClick={load} disabled={loading} className={btnGhost}>
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {FILTERS.map((f) => (
              <button
                key={f.value}
                type="button"
                onClick={() => setFilter(f.value)}
                className={cn(
                  "h-7 px-2.5 rounded-full text-[11px] font-bold border transition",
                  filter === f.value
                    ? "bg-[#0D7A5F] text-white border-[#0D7A5F]"
                    : "bg-white text-[#52525B] border-[#D4D4D8] hover:bg-[#F4F4F5]"
                )}
              >
                {f.label}
                {counts[f.value] ? ` (${counts[f.value]})` : ""}
              </button>
            ))}
          </div>
        </div>
        <div className="p-4 space-y-3">
          {visible.length === 0 ? (
            <p className="text-xs text-[#71717A] italic">
              {requests.length === 0
                ? "No material requests yet. The supervisor raises the first request above."
                : "No requests in this status."}
            </p>
          ) : (
            visible.map((req) => {
              const status = req.status || "pending_pm";
              const meta = STATUS_META[status] || {
                label: status.replace(/_/g, " "),
                cls: "bg-[#F4F4F5] text-[#52525B]",
              };
              const rate = num(req.actualRate) || num(req.estimatedRate);
              return (
                <div key={req.id} className="border border-[#E4E4E7] rounded-lg overflow-hidden">
                  <div className="px-3 py-2.5 flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-[#18181B] min-w-0 break-words">{req.title}</span>
                    <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full", meta.cls)}>
                      {meta.label}
                    </span>
                    {req.mirStatus && req.mirStatus !== "pending" && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B] capitalize">
                        MIR {req.mirStatus}
                      </span>
                    )}
                    <span className="ml-auto font-mono text-[11px] text-[#52525B] min-w-0 break-words">
                      <span className="font-bold text-[#18181B]">
                        {num(req.qty)} {req.unit || ""}
                      </span>
                      {rate > 0 ? <> × {formatCurrency(rate)} = {formatCurrency(num(req.qty) * rate)}</> : null}
                    </span>
                  </div>
                  <div className="px-3 pb-2 space-y-1">
                    <p className="text-[11px] text-[#71717A] break-words">
                      {boqLabel(req.boqItemId) ? <>BOQ: {boqLabel(req.boqItemId)} · </> : null}
                      {req.requestedBy ? <>Requested by {req.requestedBy} · </> : null}
                      {req.approvedBy ? <>Approved by {req.approvedBy} · </> : null}
                      {req.createdAt ? formatDate(req.createdAt) : ""}
                      {req.dcNumber ? <> · DC <span className="font-mono font-bold text-[#18181B]">{req.dcNumber}</span></> : null}
                      {req.returnNote ? <> · Return: {req.returnNote}</> : null}
                    </p>
                    <div className="flex flex-wrap gap-3">
                      {req.signedDcUrl && (
                        <a href={req.signedDcUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#0D7A5F] hover:underline">
                          <ExternalLink className="w-3 h-3" /> Signed DC
                        </a>
                      )}
                      {req.mirSignedUrl && (
                        <a href={req.mirSignedUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#0D7A5F] hover:underline">
                          <ExternalLink className="w-3 h-3" /> Signed MIR
                        </a>
                      )}
                    </div>
                  </div>
                  <div className="px-3 py-2.5 border-t border-[#F4F4F5] bg-[#FAFAFA]">
                    {renderActions(req)}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
