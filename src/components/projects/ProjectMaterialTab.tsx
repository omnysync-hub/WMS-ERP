"use client";

/**
 * ProjectMaterialTab — material requests against BOQ lines (Projects flow).
 *
 * Flow (module 06): ONLY the project supervisor raises a request in the
 * app -> AM accepts/rejects here -> store issues a named warehouse
 * product on a DC (partial allowed; shortfall = storekeeper PR, manager
 * approves PR, purchaser PO) -> signed DC = delivered -> supervisor
 * posts daily usage in the app -> MIR approves the USED qty -> remaining
 * (issued - used - returned) return is requested by supervisor and
 * confirmed by store here before restock.
 *
 * Data: GET /api/projects/flow?projectId=…  ({ materialRequests: [...] }
 * with quantities/usageRows/returnRows/issueRows per request)
 * Actions (POST /api/projects/flow): material_am_decide,
 * material_issue_dc, material_shortfall_pr, material_signed_dc,
 * material_usage_post, material_mir, material_return_request,
 * material_return_confirm, material_variance_approve.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Package,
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
import DateField from "@/components/ui/DateField";
import { safeHref, isValidFileUrl, readUploadAsDataUrl, UPLOAD_ACCEPT } from "@/components/projects/projectUiUtils";

export interface MaterialRequest {
  id: string;
  boqItemId?: string | null;
  title: string;
  qty: number;
  unit?: string | null;
  estimatedRate?: number | null;
  actualRate?: number | null;
  status?: string | null; // pending_am | pending_pm(legacy) | am_accepted | pm_approved(legacy) | rejected | awaiting_pr | partially_issued | issued | purchased | delivered | installed | returned
  qtyIssued?: number | null;
  qtyDelivered?: number | null;
  qtyUsed?: number | null;
  qtyReturned?: number | null;
  productId?: string | null;
  varianceNote?: string | null;
  varianceApprovedBy?: string | null;
  quantities?: {
    qtyRequested: number; qtyIssued: number; qtyDelivered: number;
    qtyUsed: number; qtyWastage: number; qtyReturned: number;
    qtyToIssue: number; qtyOnSite: number; qtyInTransit: number;
    reconciled: boolean;
  } | null;
  usageRows?: Array<{ id: string; date?: string; qtyUsed?: number; wastageQty?: number; note?: string | null; postedBy?: string | null }>;
  returnRows?: Array<{ id: string; qty?: number; status?: string; note?: string | null; requestedBy?: string | null; confirmedBy?: string | null; rejectReason?: string | null }>;
  issueRows?: Array<{ id: string; dcNumber?: string; qtyIssued?: number; purchased?: boolean; issuedBy?: string | null }>;
  requestedBy?: string | null;
  approvedBy?: string | null;
  decisionNote?: string | null;
  dcNumber?: string | null;
  signedDcUrl?: string | null;
  signedByName?: string | null;
  signedDcBy?: string | null;
  mirSignedBy?: string | null;
  stockQtyOut?: number | null;
  stockQtyReturned?: number | null;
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
  /** True when the signed-in user is this project's PM. */
  isProjectManager?: boolean;
  /** True when the signed-in user is this project's AM (material accept).
   *  Optional: the tab also self-derives it from the flow payload. */
  isAssistantManager?: boolean;
  supervisorName?: string | null;
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

const inputCls =
  "h-8 px-2.5 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

// Uploads (incl. HEIC + compression) go through projectUiUtils.

const STATUS_META: Record<string, { label: string; cls: string }> = {
  pending_am: { label: "Waiting for AM", cls: "bg-amber-100 text-amber-800" },
  pending_pm: { label: "Waiting for AM", cls: "bg-amber-100 text-amber-800" },
  am_accepted: { label: "AM Accepted — store queue", cls: "bg-blue-100 text-blue-800" },
  pm_approved: { label: "Accepted — store queue", cls: "bg-blue-100 text-blue-800" },
  rejected: { label: "Rejected", cls: "bg-rose-100 text-rose-800" },
  awaiting_pr: { label: "Shortfall PR raised", cls: "bg-orange-100 text-orange-800" },
  partially_issued: { label: "Partially Issued", cls: "bg-indigo-100 text-indigo-800" },
  issued: { label: "DC Issued — in transit", cls: "bg-purple-100 text-purple-800" },
  purchased: { label: "Purchased — in transit", cls: "bg-purple-100 text-purple-800" },
  delivered: { label: "Delivered (signed DC)", cls: "bg-teal-100 text-teal-800" },
  installed: { label: "Installed (MIR approved)", cls: "bg-emerald-100 text-emerald-800" },
  returned: { label: "Returned to Store", cls: "bg-[#F4F4F5] text-[#52525B]" },
};

const STORE_QUEUE = ["am_accepted", "pm_approved", "awaiting_pr", "partially_issued"];
const PENDING_DECISION = ["pending_am", "pending_pm"];

interface StoreProduct {
  id: string;
  sku?: string | null;
  name: string;
  unit?: string | null;
  stockQuantity?: number | null; // ledger-derived available (inventory API)
  isService?: boolean;
}

function quantitiesOf(req: MaterialRequest) {
  const q = req.quantities;
  if (q) return q;
  const issued = num(req.qtyIssued);
  const delivered = num(req.qtyDelivered);
  const used = num(req.qtyUsed);
  const returned = num(req.qtyReturned);
  return {
    qtyRequested: num(req.qty), qtyIssued: issued, qtyDelivered: delivered,
    qtyUsed: used, qtyWastage: 0, qtyReturned: returned,
    qtyToIssue: Math.max(0, num(req.qty) - issued),
    qtyOnSite: Math.max(0, delivered - used - returned),
    qtyInTransit: Math.max(0, issued - delivered),
    reconciled: issued > 0 && Math.abs(issued - used - returned) <= 0.001,
  };
}

const FILTERS: Array<{ value: string; label: string }> = [
  { value: "all", label: "All" },
  { value: "pending_am", label: "Waiting for AM" },
  { value: "am_accepted", label: "Store Queue" },
  { value: "awaiting_pr", label: "Shortfall PR" },
  { value: "partially_issued", label: "Partially Issued" },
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
  isAssistantManager,
  supervisorName,
  onRefresh,
  showToast,
}: ProjectMaterialTabProps) {
  const { hasPermission, activeUser } = useRole();
  const can = useCallback(
    (key: string) =>
      permissions && key in permissions ? Boolean(permissions[key]) : hasPermission(key),
    [permissions, hasPermission]
  );
  const canManage = can("projects.manage");
  const canManageOrPm = canManage || isProjectManager === true;
  // AM identity: prop when workspace passes it, else self-derived from
  // the flow payload's assistantManagerId + signed-in linked employee.
  const [projectAmId, setProjectAmId] = useState<string | null>(null);
  const [amSeatKnown, setAmSeatKnown] = useState(false);
  const myEmployeeId = activeUser?.linkedEmployee?.id || null;
  const isAm = isAssistantManager === true || (!!myEmployeeId && !!projectAmId && myEmployeeId === projectAmId);
  // AM accepts. When an AM is assigned the decision is the AM seat's
  // alone; PM/manage are only the no-AM fallback (server enforces).
  // projectAmId is null until the flow payload lands, so PM/manage
  // decide buttons wait until the AM seat is known (no flash).
  const canAmDecide = isAm || (amSeatKnown && !projectAmId && (isProjectManager === true || canManage));
  const canManagePmAm = canManageOrPm || isAm;
  const canSiteConfirm = canManagePmAm;
  const canDeliveryOrder = can("projects.delivery_order");
  const canDocsApprove = can("projects.documents_approve");
  // Shortfall PR: storekeeper only (procurement.pr.create). No manage
  // bypass in UI either — the button simply does not exist for others.
  const canRaisePr = can("procurement.pr.create");
  // App-only entry: ONLY the project supervisor raises material
  // requests, in Field Companion. ERP web has no create form.

  const [requests, setRequests] = useState<MaterialRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("all");

  // Per-request inline inputs (dc number, signed DC, MIR, return note…)
  const [rowInputs, setRowInputs] = useState<Record<string, Record<string, string>>>({});
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [fileTarget, setFileTarget] = useState<{ id: string; field: string } | null>(null);

  const setRowInput = (id: string, field: string, value: string) =>
    setRowInputs((prev) => ({ ...prev, [id]: { ...(prev[id] || {}), [field]: value } }));
  const rowInput = (id: string, field: string) => rowInputs[id]?.[field] || "";

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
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
      if (seq !== loadSeq.current) return;
      setProjectAmId(root.project?.assistantManagerId || null);
      setAmSeatKnown(true);
      const list = root.materialRequests || root.materials || [];
      setRequests(Array.isArray(list) ? list : []);
    } catch (e: any) {
      if (seq !== loadSeq.current) return;
      setLoadError(e.message || "Could not load material requests.");
      setRequests([]);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const [products, setProducts] = useState<StoreProduct[]>([]);
  const [productsError, setProductsError] = useState<string | null>(null);
  const needsProducts = requests.some((r) => STORE_QUEUE.includes(r.status || ""));
  useEffect(() => {
    if (!needsProducts || products.length) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/inventory");
        const data = await res.json().catch(() => []);
        if (!res.ok) throw new Error(data?.error || "Could not load warehouse products.");
        const list = Array.isArray(data) ? data : data?.products || [];
        if (!cancelled) {
          setProducts(list.filter((p: StoreProduct) => !p.isService));
          setProductsError(null);
        }
      } catch (e: any) {
        if (!cancelled) setProductsError(e.message || "Could not load warehouse products.");
      }
    })();
    return () => { cancelled = true; };
  }, [needsProducts, products.length]);

  const normStatus = (s?: string | null) =>
    s === "pending_pm" ? "pending_am" : s === "pm_approved" ? "am_accepted" : s || "pending_am";
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: requests.length };
    for (const r of requests) c[normStatus(r.status)] = (c[normStatus(r.status)] || 0) + 1;
    return c;
  }, [requests]);

  const visible = useMemo(
    () =>
      [...requests]
        .filter((r) => filter === "all" || normStatus(r.status) === filter)
        .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))),
    [requests, filter]
  );

  async function postFlow(
    action: string,
    extra: Record<string, any>,
    successMsg: string
  ): Promise<boolean> {
    if (busy) return false;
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

  async function readFile(file: File | undefined | null) {
    if (!file || !fileTarget) return;
    try {
      setRowInput(fileTarget.id, fileTarget.field, await readUploadAsDataUrl(file));
      setRowInput(fileTarget.id, `${fileTarget.field}Name`, file.name);
    } catch (e: any) {
      showToast(e.message || "Could not read the selected file.", "error");
    }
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
    const status = req.status || "pending_am";
    const q = quantitiesOf(req);
    const payload = { requestId: req.id, materialRequestId: req.id };
    const pendingReturns = (req.returnRows || []).filter((r) => r.status === "requested");
    const selectedProduct = products.find((p) => p.id === (rowInput(req.id, "productId") || req.productId));
    const available = selectedProduct ? num(selectedProduct.stockQuantity) : null;
    return (
      <div className="space-y-2">
        {PENDING_DECISION.includes(status) && canAmDecide && (
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={rowInput(req.id, "decisionNote")}
              onChange={(e) => setRowInput(req.id, "decisionNote", e.target.value)}
              placeholder="AM note (optional)"
              className={cn(inputCls, "min-w-0 sm:max-w-[240px]")}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                postFlow(
                  "material_am_decide",
                  { ...payload, decision: "approve", approve: true, note: rowInput(req.id, "decisionNote") || undefined },
                  "Material accepted by AM. Store can now issue from stock."
                )
              }
              className={btnPrimary}
            >
              <Check className="w-3.5 h-3.5" /> AM Accept
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!rowInput(req.id, "decisionNote").trim()) {
                  showToast("Add an AM note explaining the rejection.", "error");
                  return;
                }
                postFlow(
                  "material_am_decide",
                  { ...payload, decision: "reject", approve: false, note: rowInput(req.id, "decisionNote").trim() },
                  "Material request rejected by AM."
                );
              }}
              className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
            >
              <X className="w-3.5 h-3.5" /> Reject
            </button>
          </div>
        )}
        {PENDING_DECISION.includes(status) && !canAmDecide && (
          <p className="text-[11px] text-[#71717A]">Waiting for the Assistant Manager to accept. Store issue opens after AM acceptance.</p>
        )}

        {STORE_QUEUE.includes(status) && (canDeliveryOrder || canManagePmAm) && (
          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
              <select
                value={rowInput(req.id, "productId") || req.productId || ""}
                onChange={(e) => setRowInput(req.id, "productId", e.target.value)}
                className={inputCls}
                aria-label="Warehouse product"
              >
                <option value="">Select warehouse product…</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}{p.sku ? ` (${p.sku})` : ""} — {num(p.stockQuantity)} {p.unit || ""} in stock
                  </option>
                ))}
              </select>
              <input
                type="number" min="0" step="any"
                value={rowInput(req.id, "issueQty")}
                onChange={(e) => setRowInput(req.id, "issueQty", e.target.value)}
                placeholder={`Issue qty (balance ${q.qtyToIssue} ${req.unit || ""})`}
                className={inputCls}
              />
              <input
                value={rowInput(req.id, "dcNumber")}
                onChange={(e) => setRowInput(req.id, "dcNumber", e.target.value)}
                placeholder="DC number (blank = auto)"
                className={inputCls}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const productId = rowInput(req.id, "productId") || req.productId || "";
                  if (!productId) {
                    showToast("Select the warehouse product store is issuing. No stock? Raise a shortfall PR instead.", "error");
                    return;
                  }
                  const issueQty = Number(rowInput(req.id, "issueQty")) || q.qtyToIssue;
                  if (!(issueQty > 0) || issueQty > q.qtyToIssue) {
                    showToast(`Issue qty must be between 0 and the balance ${q.qtyToIssue} ${req.unit || ""}.`, "error");
                    return;
                  }
                  if (available !== null && issueQty > available) {
                    showToast(`Only ${available} ${req.unit || ""} in stock. Issue ${available} now (partial) and raise a shortfall PR for the rest.`, "error");
                    return;
                  }
                  postFlow(
                    "material_issue_dc",
                    { ...payload, productId, qtyIssued: issueQty, dcNumber: rowInput(req.id, "dcNumber").trim() || undefined },
                    issueQty < q.qtyToIssue
                      ? `Partial DC issued (${issueQty} of ${q.qtyToIssue} ${req.unit || ""}). Balance stays in store queue.`
                      : "Delivery Challan issued — material is on its way to site."
                  );
                }}
                className={btnPrimary}
              >
                <Truck className="w-3.5 h-3.5" /> Issue DC
              </button>
            </div>
            {productsError && <p className="text-[11px] text-rose-700">{productsError}</p>}
            {available !== null && (
              <p className="text-[11px] text-[#71717A]">
                Available in store: <span className="font-bold text-[#18181B]">{available} {req.unit || ""}</span>
                {available < q.qtyToIssue ? <> — shortfall {Math.round((q.qtyToIssue - Math.max(available, 0)) * 1000) / 1000} {req.unit || ""} needs a PR.</> : null}
              </p>
            )}
            {canRaisePr ? (
              <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-dashed border-[#E4E4E7]">
                <input
                  type="number" min="0" step="any"
                  value={rowInput(req.id, "prQty")}
                  onChange={(e) => setRowInput(req.id, "prQty", e.target.value)}
                  placeholder={`PR qty (shortfall ${q.qtyToIssue} ${req.unit || ""})`}
                  className={cn(inputCls, "min-w-0 sm:max-w-[200px]")}
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    const prQty = Number(rowInput(req.id, "prQty")) || q.qtyToIssue;
                    if (!(prQty > 0) || prQty > q.qtyToIssue) {
                      showToast(`PR qty must be between 0 and the shortfall ${q.qtyToIssue} ${req.unit || ""}.`, "error");
                      return;
                    }
                    if (window.confirm(`Raise a draft PR for ${prQty} ${req.unit || ""} shortfall? You submit it, manager approves, purchaser raises the PO.`))
                      postFlow(
                        "material_shortfall_pr",
                        { ...payload, qty: prQty, productId: rowInput(req.id, "productId") || req.productId || undefined },
                        "Shortfall PR raised as draft. Submit it for manager approval."
                      );
                  }}
                  className={btnGhost}
                >
                  <Package className="w-3.5 h-3.5" /> Raise Shortfall PR
                </button>
                <span className="text-[11px] text-[#71717A]">Storekeeper PR → manager approves → purchaser PO → GRN → issue balance.</span>
              </div>
            ) : (
              <p className="text-[11px] text-[#71717A]">No stock? The storekeeper raises the shortfall PR (PR create is storekeeper-only).</p>
            )}
          </div>
        )}

        {q.qtyInTransit > 0 && canSiteConfirm && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-start">
            {uploadField(req, "signedDcUrl", "Upload signed DC")}
            <input
              type="number" min="0" step="any"
              value={rowInput(req.id, "deliveredQty")}
              onChange={(e) => setRowInput(req.id, "deliveredQty", e.target.value)}
              placeholder={`Delivered qty (in transit ${q.qtyInTransit})`}
              className={inputCls}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const url = rowInput(req.id, "signedDcUrl").trim();
                if (!url) {
                  showToast("Upload the signed DC (or paste its URL) — delivery is only recorded against a signed DC.", "error");
                  return;
                }
                if (!isValidFileUrl(url)) {
                  showToast("Signed DC must be an uploaded file or an http(s) URL.", "error");
                  return;
                }
                postFlow(
                  "material_signed_dc",
                  { ...payload, signedDcUrl: url, deliveredQty: Number(rowInput(req.id, "deliveredQty")) || undefined },
                  "Signed DC recorded — material marked delivered."
                );
              }}
              className={cn(btnPrimary, "justify-center")}
            >
              <PackageCheck className="w-3.5 h-3.5" /> Mark Delivered (signed DC)
            </button>
          </div>
        )}

        {q.qtyDelivered > 0 && status !== "returned" && status !== "rejected" && (isSupervisor || canManagePmAm) && (
          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-dashed border-[#E4E4E7]">
            <input
              type="number" min="0" step="any"
              value={rowInput(req.id, "usageQty")}
              onChange={(e) => setRowInput(req.id, "usageQty", e.target.value)}
              placeholder={`Used today (on site ${q.qtyOnSite})`}
              className={cn(inputCls, "min-w-0 sm:max-w-[170px]")}
            />
            <input
              type="number" min="0" step="any"
              value={rowInput(req.id, "wastageQty")}
              onChange={(e) => setRowInput(req.id, "wastageQty", e.target.value)}
              placeholder="Wastage"
              className={cn(inputCls, "min-w-0 sm:max-w-[110px]")}
            />
            <DateField
              value={rowInput(req.id, "usageDate")}
              onChange={(e) => setRowInput(req.id, "usageDate", e.target.value)}
              className={cn(inputCls, "min-w-0 sm:max-w-[150px]")}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const used = Number(rowInput(req.id, "usageQty")) || 0;
                const wastage = Number(rowInput(req.id, "wastageQty")) || 0;
                if (!(used + wastage > 0) || used + wastage > q.qtyOnSite) {
                  showToast(`Usage must be greater than 0 and no more than on-site ${q.qtyOnSite} ${req.unit || ""}.`, "error");
                  return;
                }
                postFlow(
                  "material_usage_post",
                  { ...payload, qtyUsed: used, wastageQty: wastage, date: rowInput(req.id, "usageDate") || undefined },
                  "Daily usage recorded."
                );
              }}
              className={btnGhost}
            >
              <Check className="w-3.5 h-3.5" /> Record Daily Usage
            </button>
            <span className="text-[11px] text-[#71717A]">Supervisor normally posts usage daily in the app.</span>
          </div>
        )}

        {["delivered", "partially_issued"].includes(status) && req.mirStatus !== "approved" && (canDocsApprove || canManagePmAm) && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-start">
            {uploadField(req, "mirSignedUrl", "Upload signed MIR")}
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="number" min="0" step="any"
                value={rowInput(req.id, "mirQty")}
                onChange={(e) => setRowInput(req.id, "mirQty", e.target.value)}
                placeholder={`MIR used qty (used ${q.qtyUsed})`}
                className={cn(inputCls, "min-w-0 sm:max-w-[170px]")}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const url = rowInput(req.id, "mirSignedUrl").trim();
                  if (url && !isValidFileUrl(url)) {
                    showToast("Signed MIR must be an uploaded file or an http(s) URL.", "error");
                    return;
                  }
                  if (!url && !req.mirSignedUrl) {
                    showToast("Upload the signed MIR (or paste its URL) before approving installation.", "error");
                    return;
                  }
                  const mirQty = Number(rowInput(req.id, "mirQty")) || q.qtyUsed;
                  if (!(mirQty > 0)) {
                    showToast("MIR certifies the used qty — record daily usage first or enter the MIR used qty.", "error");
                    return;
                  }
                  postFlow(
                    "material_mir",
                    { ...payload, decision: "approve", approve: true, mirQty, mirSignedUrl: url || req.mirSignedUrl || "" },
                    "MIR approved for the used qty. Remaining material stays returnable to store."
                  );
                }}
                className={btnPrimary}
              >
                <ShieldCheck className="w-3.5 h-3.5" /> Approve MIR (used qty)
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  const reason = window.prompt("Reason for rejecting the MIR (required):", "");
                  if (reason === null) return;
                  if (!reason.trim()) {
                    showToast("A reason is required to reject the MIR.", "error");
                    return;
                  }
                  const ok = await postFlow(
                    "material_mir",
                    { ...payload, decision: "reject", approve: false, notes: reason.trim(), mirNotes: reason.trim() },
                    "MIR rejected — not installed. Return it to store below, or upload a corrected signed MIR."
                  );
                  if (ok) {
                    setRowInput(req.id, "mirSignedUrl", "");
                    setRowInput(req.id, "mirSignedUrlName", "");
                  }
                }}
                className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
              >
                <X className="w-3.5 h-3.5" /> Reject MIR
              </button>
            </div>
          </div>
        )}

        {pendingReturns.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center gap-2 pt-1 border-t border-dashed border-amber-200 bg-amber-50 rounded-lg px-2 py-2">
            <span className="text-[11px] font-semibold text-amber-900">
              Return awaiting store receipt: {num(r.qty)} {req.unit || ""} by {r.requestedBy || "supervisor"}{r.note ? ` — ${r.note}` : ""}
            </span>
            {(canDeliveryOrder || canManagePmAm) && (
              <>
                <button
                  type="button" disabled={busy}
                  onClick={() => postFlow("material_return_confirm", { ...payload, returnId: r.id }, "Store receipt confirmed — material restocked.")}
                  className={btnPrimary}
                >
                  <PackageCheck className="w-3.5 h-3.5" /> Confirm Store Receipt
                </button>
                <button
                  type="button" disabled={busy}
                  onClick={() => {
                    const reason = window.prompt("Reason for rejecting this return (condition / qty mismatch):", "");
                    if (reason === null) return;
                    if (!reason.trim()) { showToast("A reason is required.", "error"); return; }
                    postFlow("material_return_confirm", { ...payload, returnId: r.id, decision: "reject", reason: reason.trim() }, "Return rejected — material stays on site.");
                  }}
                  className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
                >
                  <X className="w-3.5 h-3.5" /> Reject Return
                </button>
              </>
            )}
          </div>
        ))}

        {q.qtyOnSite > 0 && !["returned", "rejected"].includes(status) && (isSupervisor || canManagePmAm || canDeliveryOrder) && (
          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-dashed border-[#E4E4E7]">
            <input
              type="number" min="0" step="any"
              value={rowInput(req.id, "returnQty")}
              onChange={(e) => setRowInput(req.id, "returnQty", e.target.value)}
              placeholder={`Return remaining (${q.qtyOnSite} ${req.unit || ""})`}
              className={cn(inputCls, "min-w-0 sm:max-w-[190px]")}
            />
            <input
              value={rowInput(req.id, "returnNote")}
              onChange={(e) => setRowInput(req.id, "returnNote", e.target.value)}
              placeholder="Return note (condition)"
              className={cn(inputCls, "min-w-0 sm:max-w-[220px]")}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const note = rowInput(req.id, "returnNote").trim();
                const rQty = Number(rowInput(req.id, "returnQty")) || q.qtyOnSite;
                if (!(rQty > 0) || rQty > q.qtyOnSite) {
                  showToast(`Return qty must be between 0 and remaining on site ${q.qtyOnSite} ${req.unit || ""}.`, "error");
                  return;
                }
                if (!note) {
                  showToast("Add a return note (condition) before requesting the return.", "error");
                  return;
                }
                postFlow(
                  "material_return_request",
                  { ...payload, returnQty: rQty, returnNote: note, note },
                  "Return requested. Store confirms receipt before restock."
                );
              }}
              className={btnGhost}
            >
              <RotateCcw className="w-3.5 h-3.5" /> Return Remaining to Store
            </button>
          </div>
        )}

        {q.qtyIssued > 0 && !q.reconciled && q.qtyToIssue <= 0 && q.qtyOnSite <= 0 && !req.varianceApprovedBy && canManagePmAm && (
          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-dashed border-rose-200">
            <span className="text-[11px] font-semibold text-rose-800">
              Variance: issued {q.qtyIssued}, used {q.qtyUsed}, returned {q.qtyReturned} {req.unit || ""}.
            </span>
            <input
              value={rowInput(req.id, "varianceNote")}
              onChange={(e) => setRowInput(req.id, "varianceNote", e.target.value)}
              placeholder="Variance reason (loss/damage)"
              className={cn(inputCls, "min-w-0 sm:max-w-[220px]")}
            />
            <button
              type="button" disabled={busy}
              onClick={() => {
                const note = rowInput(req.id, "varianceNote").trim();
                if (!note) { showToast("Add the variance reason first.", "error"); return; }
                postFlow("material_variance_approve", { ...payload, note }, "Variance approved — material reconciled for completion.");
              }}
              className={btnGhost}
            >
              <AlertTriangle className="w-3.5 h-3.5" /> Approve Variance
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
        accept={UPLOAD_ACCEPT}
        className="hidden"
        onChange={(e) => {
          readFile(e.target.files?.[0]);
          e.target.value = "";
        }}
      />

      {/* Summary */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          { label: "Waiting for AM", value: counts.pending_am || 0 },
          { label: "Store Queue / Shortfall PR", value: (counts.am_accepted || 0) + (counts.awaiting_pr || 0) + (counts.partially_issued || 0) },
          { label: "Delivered / On Site", value: counts.delivered || 0 },
          { label: "Installed (MIR)", value: counts.installed || 0 },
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
      <div id="project-material-create" className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden scroll-mt-24">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <Package className="w-4 h-4 text-[#0D7A5F]" />
            Material Requests — against BOQ lines
          </h3>
          <p className="text-[11px] text-[#71717A] mt-0.5">
            Only the project supervisor{supervisorName ? ` (${supervisorName})` : ""} raises
            material requests, against a BOQ line, in the Field Companion app. The AM accepts
            here, store issues a warehouse product on DC (partial allowed, shortfall via
            storekeeper PR), signed DC = delivered, supervisor posts daily usage, MIR approves
            the used qty, and the remaining material returns to store.
          </p>
        </div>
        <div className="p-4">
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 flex gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <p className="text-xs text-amber-900">
              Material requests are raised by the project supervisor only, against a BOQ line,
              in the Field Companion app. Please ask {supervisorName || "the supervisor"} to
              raise it there — it keeps one person accountable for site material. AM acceptance
              happens in the list below.
            </p>
          </div>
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
                ? "No material requests yet. The supervisor raises the first request in the Field Companion app."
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
                      {req.approvedBy ? <>Accepted by {req.approvedBy} · </> : null}
                      {req.decisionNote ? <>AM note: {req.decisionNote} · </> : null}
                      {req.createdAt ? formatDate(req.createdAt) : ""}
                      {req.dcNumber ? <> · DC <span className="font-mono font-bold text-[#18181B]">{req.dcNumber}</span></> : null}
                      {req.returnNote ? <> · Return: {req.returnNote}</> : null}
                    </p>
                    {(() => {
                      const q = quantitiesOf(req);
                      return q.qtyIssued > 0 || q.qtyToIssue > 0 ? (
                        <p className="text-[11px] font-semibold text-[#3F3F46]">
                          Issued {q.qtyIssued} · Delivered {q.qtyDelivered} · Used {q.qtyUsed}
                          {q.qtyWastage ? ` (wastage ${q.qtyWastage})` : ""} · Returned {q.qtyReturned} ·{" "}
                          <span className={q.qtyOnSite > 0 ? "text-amber-700" : "text-emerald-700"}>
                            On site {q.qtyOnSite} {req.unit || ""}
                          </span>
                          {q.qtyToIssue > 0 ? <> · Still to issue {q.qtyToIssue} {req.unit || ""}</> : null}
                          {q.reconciled ? <> · <span className="text-emerald-700">Reconciled</span></> : null}
                          {req.varianceApprovedBy ? <> · Variance approved by {req.varianceApprovedBy}</> : null}
                        </p>
                      ) : null;
                    })()}
                    {(req.usageRows || []).length > 0 && (
                      <p className="text-[11px] text-[#71717A]">
                        Daily usage: {(req.usageRows || []).slice(0, 7).map((u) =>
                          `${u.date ? formatDate(u.date) : ""} used ${num(u.qtyUsed)}${num(u.wastageQty) ? ` + wastage ${num(u.wastageQty)}` : ""}${u.postedBy ? ` (${u.postedBy})` : ""}`
                        ).join(" · ")}
                      </p>
                    )}
                    {(req.returnRows || []).filter((r) => r.status !== "requested").length > 0 && (
                      <p className="text-[11px] text-[#71717A]">
                        Returns: {(req.returnRows || []).filter((r) => r.status !== "requested").map((r) =>
                          `${num(r.qty)} ${req.unit || ""} ${r.status}${r.confirmedBy ? ` by ${r.confirmedBy}` : ""}${r.rejectReason ? ` — ${r.rejectReason}` : ""}`
                        ).join(" · ")}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-3">
                      {req.signedByName ? <span className="text-[11px] text-[#71717A]">Signed by {req.signedByName}</span> : null}
                      {safeHref(req.signedDcUrl) && (
                        <a href={safeHref(req.signedDcUrl) as string} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#0D7A5F] hover:underline">
                          <ExternalLink className="w-3 h-3" /> Signed DC
                        </a>
                      )}
                      {safeHref(req.mirSignedUrl) && (
                        <a href={safeHref(req.mirSignedUrl) as string} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#0D7A5F] hover:underline">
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
