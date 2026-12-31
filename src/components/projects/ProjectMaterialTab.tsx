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
import RowMenu, { type RowMenuItem } from "@/components/ui/RowMenu";
import SearchPick from "@/components/ui/SearchPick";
import DateField from "@/components/ui/DateField";
import { safeHref, isValidFileUrl, readUploadAsDataUrl, UPLOAD_ACCEPT } from "@/components/projects/projectUiUtils";
import { askConfirm, askText } from "@/lib/dialog";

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
  "h-9 px-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-9 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-9 px-3 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-sm font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

// Uploads (incl. HEIC + compression) go through projectUiUtils.

const STATUS_META: Record<string, { label: string; cls: string }> = {
  pending_am: { label: "To accept", cls: "bg-amber-100 text-amber-800" },
  pending_pm: { label: "To accept", cls: "bg-amber-100 text-amber-800" },
  am_accepted: { label: "Accepted, with the store", cls: "bg-blue-100 text-blue-800" },
  pm_approved: { label: "Accepted, with the store", cls: "bg-blue-100 text-blue-800" },
  rejected: { label: "Rejected", cls: "bg-rose-100 text-rose-800" },
  awaiting_pr: { label: "Being purchased", cls: "bg-orange-100 text-orange-800" },
  partially_issued: { label: "Partly sent", cls: "bg-indigo-100 text-indigo-800" },
  issued: { label: "On the way", cls: "bg-purple-100 text-purple-800" },
  purchased: { label: "Purchased, on the way", cls: "bg-purple-100 text-purple-800" },
  delivered: { label: "On site", cls: "bg-teal-100 text-teal-800" },
  installed: { label: "Installed", cls: "bg-emerald-100 text-emerald-800" },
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
  { value: "pending_am", label: "To accept" },
  { value: "am_accepted", label: "With the store" },
  { value: "awaiting_pr", label: "Being purchased" },
  { value: "partially_issued", label: "Partly sent" },
  { value: "issued", label: "On the way" },
  { value: "delivered", label: "On site" },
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
  const [query, setQuery] = useState("");
  /** Which form is open on each request; empty = only the next step shows. */
  const [openAct, setOpenAct] = useState<Record<string, string>>({});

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
        .filter((r) => !query.trim() || [r.title, r.requestedBy, r.dcNumber].some((v) => (v || "").toLowerCase().includes(query.trim().toLowerCase())))
        .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))),
    [requests, filter, query]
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
          const ok = (await askConfirm(
            `Over the quoted amount\n\n${message}`, { confirmLabel: "Go ahead" }));
          if (!ok) {
            showToast("Nothing was saved.", "info");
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
      window.dispatchEvent(new Event("projects-waiting-changed"));
      if (extra.requestId) setOpenAct((prev) => ({ ...prev, [extra.requestId]: "" }));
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
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 min-w-0 max-w-full [overflow-wrap:anywhere]">
              <Check className="w-3.5 h-3.5 shrink-0" /> {name}
            </span>
          )}
        </div>
      </div>
    );
  };

  const boqLabel = (id?: string | null) => {
    if (!id) return null;
    const item = boqItems.find((b) => b.id === id);
    return item ? `${item.itemCode || "BOQ"} — ${item.description || ""}`.trim() : null;
  };

  /** Where the material is now, and who has it. Null once it has ended. */
  const progressOf = (req: MaterialRequest) => {
    const status = normStatus(req.status);
    const q = quantitiesOf(req);
    if (["rejected", "returned"].includes(status)) return null;
    const names = ["Asked", "Accepted", status === "awaiting_pr" ? "Buying" : "Sent", "On site", "Used", "Checked"];
    const qty = `${q.qtyInTransit} ${req.unit || ""}`.trim();
    if (status === "pending_am") return { names, at: 1, text: "With the Assistant Manager to accept." };
    if (status === "am_accepted") return { names, at: 2, text: "With the store to send." };
    if (status === "awaiting_pr") return { names, at: 2, text: "Purchasing is buying it. The store sends it when it arrives." };
    if (status === "partially_issued") return { names, at: 2, text: `The store sent ${q.qtyIssued} of ${q.qtyRequested} ${req.unit || ""}.` };
    if (["issued", "purchased"].includes(status)) return { names, at: 3, text: `${qty} on the way. Needs the signed challan.` };
    if (status === "delivered") {
      if (req.mirStatus === "rejected") return { names, at: 5, text: "The inspection was rejected. Upload a corrected one.", bad: true };
      return q.qtyUsed > 0
        ? { names, at: 5, text: `${q.qtyUsed} used, ${q.qtyOnSite} left on site. Needs the signed inspection.` }
        : { names, at: 4, text: `${q.qtyOnSite} ${req.unit || ""} on site, ready to use.` };
    }
    return { names, at: 6, text: q.qtyOnSite > 0 ? `Done. ${q.qtyOnSite} ${req.unit || ""} left on site to return.` : "Done." };
  };

  /** Every action this person can take on a request, most urgent first. */
  const actionsFor = (req: MaterialRequest) => {
    const status = req.status || "pending_am";
    const q = quantitiesOf(req);
    const payload = { requestId: req.id, materialRequestId: req.id };
    const pendingReturns = (req.returnRows || []).filter((r) => r.status === "requested");
    const selectedProduct = products.find((p) => p.id === (rowInput(req.id, "productId") || req.productId));
    const available = selectedProduct ? num(selectedProduct.stockQuantity) : null;
    const acts: Array<{ key: string; label: string; form: React.ReactNode }> = [];
    const rejects: RowMenuItem[] = [];
    if (pendingReturns.length > 0 && (canDeliveryOrder || canManagePmAm)) {
      acts.push({ key: "returnConfirm", label: "Confirm return", form: (
<div className="space-y-2">
        {pendingReturns.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center gap-2 pt-1 border-t border-dashed border-amber-200 bg-amber-50 rounded-lg px-2 py-2">
            <span className="text-xs font-semibold text-amber-900">
              Coming back to the store: {num(r.qty)} {req.unit || ""} by {r.requestedBy || "supervisor"}{r.note ? ` — ${r.note}` : ""}
            </span>
            {(canDeliveryOrder || canManagePmAm) && (
              <>
                <button
                  type="button" disabled={busy}
                  onClick={() => postFlow("material_return_confirm", { ...payload, returnId: r.id }, "Store receipt confirmed — material restocked.")}
                  className={btnPrimary}
                >
                  <PackageCheck className="w-3.5 h-3.5" /> Confirm it is back
                </button>
                <button
                  type="button" disabled={busy}
                  onClick={async () => {
                    const reason = (await askText("Why is this return being rejected?\nFor example: wrong quantity or damaged.", { confirmLabel: "Reject", danger: true, required: true }));
                    if (reason === null) return;
                    if (!reason.trim()) { showToast("A reason is required.", "error"); return; }
                    postFlow("material_return_confirm", { ...payload, returnId: r.id, decision: "reject", reason: reason.trim() }, "Return rejected — material stays on site.");
                  }}
                  className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
                >
                  <X className="w-3.5 h-3.5" /> Reject return
                </button>
              </>
            )}
          </div>
        ))}
          </div>
      ) });
    }
    if (PENDING_DECISION.includes(status) && canAmDecide) {
      acts.push({ key: "accept", label: "Accept", form: (
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={rowInput(req.id, "decisionNote")}
              onChange={(e) => setRowInput(req.id, "decisionNote", e.target.value)}
              placeholder="Note (optional)"
              className={cn(inputCls, "min-w-0 sm:max-w-[240px]")}
            />
            <label className="flex items-center gap-2 text-sm text-[#52525B]">
              Rate
              <input
                type="number" min="0" step="any"
                value={rowInput(req.id, "acceptRate") || (num(req.actualRate) || num(req.estimatedRate) || "")}
                onChange={(e) => setRowInput(req.id, "acceptRate", e.target.value)}
                placeholder={`per ${req.unit || "unit"}`}
                className={cn(inputCls, "w-28")}
              />
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const typed = rowInput(req.id, "acceptRate");
                const rate = Number(typed) || num(req.actualRate) || num(req.estimatedRate);
                if (!(rate > 0)) { showToast("Enter the rate so the cost can be checked against the budget.", "error"); return; }
                postFlow(
                  "material_am_decide",
                  {
                    ...payload, decision: "approve", approve: true,
                    note: rowInput(req.id, "decisionNote") || undefined,
                    ...(Number(typed) > 0 ? { actualRate: Number(typed) } : {}),
                  },
                  "Accepted. The store can now issue it."
                );
              }}
              className={btnPrimary}
            >
              <Check className="w-3.5 h-3.5" /> Accept
            </button>
          </div>
      ) });
      rejects.push({
                label: "Reject request",
                danger: true,
                disabled: busy,
                onClick: async () => {
                  const reason = await askText(`Why is "${req.title}" being rejected?`, { confirmLabel: "Reject", danger: true, required: true, defaultValue: rowInput(req.id, "decisionNote") });
                  if (!reason?.trim()) return;
                  postFlow(
                    "material_am_decide",
                    { ...payload, decision: "reject", approve: false, note: reason.trim() },
                    "Material request rejected."
                  );
                },
              });
    }
    if (STORE_QUEUE.includes(status) && (canDeliveryOrder || canManagePmAm)) {
      acts.push({ key: "issue", label: "Send to site", form: (
          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
              <SearchPick
                label="Warehouse product"
                placeholder="Choose the warehouse product"
                value={rowInput(req.id, "productId") || req.productId || ""}
                onChange={(v) => setRowInput(req.id, "productId", v)}
                options={products.map((p) => ({ value: p.id, label: p.name, hint: `${p.sku ? `${p.sku}, ` : ""}${num(p.stockQuantity)} ${p.unit || ""} in stock` }))}
              />
              <input
                type="number" min="0" step="any"
                value={rowInput(req.id, "issueQty")}
                onChange={(e) => setRowInput(req.id, "issueQty", e.target.value)}
                placeholder={`Quantity (all ${q.qtyToIssue} ${req.unit || ""})`}
                className={inputCls}
              />
              <input
                value={rowInput(req.id, "dcNumber")}
                onChange={(e) => setRowInput(req.id, "dcNumber", e.target.value)}
                placeholder="Challan number (blank = automatic)"
                className={inputCls}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const productId = rowInput(req.id, "productId") || req.productId || "";
                  if (!productId) {
                    showToast("Select the warehouse product store is issuing. No stock? Use Ask to purchase instead.", "error");
                    return;
                  }
                  const issueQty = Number(rowInput(req.id, "issueQty")) || q.qtyToIssue;
                  if (!(issueQty > 0) || issueQty > q.qtyToIssue) {
                    showToast(`The quantity must be between 0 and the balance ${q.qtyToIssue} ${req.unit || ""}.`, "error");
                    return;
                  }
                  if (available !== null && issueQty > available) {
                    showToast(`Only ${available} ${req.unit || ""} in stock. Issue ${available} now and ask to purchase the rest.`, "error");
                    return;
                  }
                  postFlow(
                    "material_issue_dc",
                    { ...payload, productId, qtyIssued: issueQty, dcNumber: rowInput(req.id, "dcNumber").trim() || undefined },
                    issueQty < q.qtyToIssue
                      ? `Sent ${issueQty} of ${q.qtyToIssue} ${req.unit || ""}. The rest stays with the store.`
                      : "Sent. It is on its way to site."
                  );
                }}
                className={btnPrimary}
              >
                <Truck className="w-3.5 h-3.5" /> Send to site
              </button>
            </div>
            {productsError && <p className="text-xs text-rose-700">{productsError}</p>}
            {available !== null && (
              <p className="text-xs text-[#71717A]">
                Available in store: <span className="font-bold text-[#18181B]">{available} {req.unit || ""}</span>
                {available < q.qtyToIssue ? <>, {Math.round((q.qtyToIssue - Math.max(available, 0)) * 1000) / 1000} {req.unit || ""} must be purchased.</> : null}
              </p>
            )}
          </div>
      ) });
    }
    if (q.qtyInTransit > 0 && canSiteConfirm) {
      acts.push({ key: "deliver", label: "Mark delivered", form: (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-start">
            {uploadField(req, "signedDcUrl", "Upload signed challan")}
            <input
              type="number" min="0" step="any"
              value={rowInput(req.id, "deliveredQty")}
              onChange={(e) => setRowInput(req.id, "deliveredQty", e.target.value)}
              placeholder={`Quantity received (${q.qtyInTransit} on the way)`}
              className={inputCls}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const url = rowInput(req.id, "signedDcUrl").trim();
                if (!url) {
                  showToast("Upload the signed delivery challan first.", "error");
                  return;
                }
                if (!isValidFileUrl(url)) {
                  showToast("The signed challan must be an uploaded file or an http(s) URL.", "error");
                  return;
                }
                postFlow(
                  "material_signed_dc",
                  { ...payload, signedDcUrl: url, deliveredQty: Number(rowInput(req.id, "deliveredQty")) || undefined },
                  "Marked as delivered."
                );
              }}
              className={cn(btnPrimary, "justify-center")}
            >
              <PackageCheck className="w-3.5 h-3.5" /> Mark delivered
            </button>
          </div>
      ) });
    }
    if (q.qtyOnSite > 0 && status !== "returned" && status !== "rejected" && (isSupervisor || canManagePmAm)) {
      acts.push({ key: "use", label: "Record use", form: (
          <div className="flex flex-wrap items-center gap-2">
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
            <div className="w-full sm:w-40">
              <DateField
                value={rowInput(req.id, "usageDate")}
                onChange={(e) => setRowInput(req.id, "usageDate", e.target.value)}
                className={inputCls}
                aria-label="Used on"
              />
            </div>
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
              <Check className="w-3.5 h-3.5" /> Record use
            </button>
          </div>
      ) });
    }
    if (["delivered", "partially_issued"].includes(status) && req.mirStatus !== "approved" && (canDocsApprove || canManagePmAm)) {
      acts.push({ key: "inspect", label: "Approve inspection", form: (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-start">
            {uploadField(req, "mirSignedUrl", "Upload signed inspection")}
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="number" min="0" step="any"
                value={rowInput(req.id, "mirQty")}
                onChange={(e) => setRowInput(req.id, "mirQty", e.target.value)}
                placeholder={`Quantity checked (${q.qtyUsed} used)`}
                className={cn(inputCls, "min-w-0 sm:max-w-[170px]")}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const url = rowInput(req.id, "mirSignedUrl").trim();
                  if (url && !isValidFileUrl(url)) {
                    showToast("The signed inspection must be an uploaded file or an http(s) URL.", "error");
                    return;
                  }
                  if (!url && !req.mirSignedUrl) {
                    showToast("Upload the signed inspection first.", "error");
                    return;
                  }
                  const mirQty = Number(rowInput(req.id, "mirQty")) || q.qtyUsed;
                  if (!(mirQty > 0)) {
                    showToast("Record what was used first, or enter the quantity checked.", "error");
                    return;
                  }
                  postFlow(
                    "material_mir",
                    { ...payload, decision: "approve", approve: true, mirQty, mirSignedUrl: url || req.mirSignedUrl || "" },
                    "Inspection approved. Anything left can go back to the store."
                  );
                }}
                className={btnPrimary}
              >
                <ShieldCheck className="w-3.5 h-3.5" /> Approve inspection
              </button>
            </div>
          </div>
      ) });
      rejects.push({
                  label: "Reject inspection",
                  hint: "Material must not be installed",
                  danger: true,
                  disabled: busy,
                  onClick: async () => {
                  const reason = (await askText("Why is this inspection being rejected?", { confirmLabel: "Reject", danger: true, required: true }));
                  if (reason === null) return;
                  if (!reason.trim()) {
                    showToast("A reason is required.", "error");
                    return;
                  }
                  const ok = await postFlow(
                    "material_mir",
                    { ...payload, decision: "reject", approve: false, notes: reason.trim(), mirNotes: reason.trim() },
                    "Inspection rejected. Upload a corrected one, or return the material."
                  );
                  if (ok) {
                    setRowInput(req.id, "mirSignedUrl", "");
                    setRowInput(req.id, "mirSignedUrlName", "");
                  }
                },
                });
    }
    if (q.qtyIssued > 0 && q.qtyDelivered >= q.qtyIssued && !q.reconciled && q.qtyToIssue <= 0 && q.qtyOnSite <= 0 && !req.varianceApprovedBy && canManagePmAm) {
      acts.push({ key: "variance", label: "Approve the difference", form: (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-rose-800">
              Does not add up: issued {q.qtyIssued}, used {q.qtyUsed}, returned {q.qtyReturned} {req.unit || ""}.
            </span>
            <input
              value={rowInput(req.id, "varianceNote")}
              onChange={(e) => setRowInput(req.id, "varianceNote", e.target.value)}
              placeholder="Reason (lost, damaged…)"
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
              <AlertTriangle className="w-3.5 h-3.5" /> Approve the difference
            </button>
          </div>
      ) });
    }
    if (STORE_QUEUE.includes(status) && canRaisePr && (canDeliveryOrder || canManagePmAm)) {
      acts.push({ key: "buy", label: "Ask to purchase", form: (
              <div className="flex flex-wrap items-center gap-2 ">
                <input
                  type="number" min="0" step="any"
                  value={rowInput(req.id, "prQty")}
                  onChange={(e) => setRowInput(req.id, "prQty", e.target.value)}
                  placeholder={`Quantity (${q.qtyToIssue} ${req.unit || ""} needed)`}
                  className={cn(inputCls, "min-w-0 sm:max-w-[200px]")}
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    const prQty = Number(rowInput(req.id, "prQty")) || q.qtyToIssue;
                    if (!(prQty > 0) || prQty > q.qtyToIssue) {
                      showToast(`The quantity must be between 0 and ${q.qtyToIssue} ${req.unit || ""}.`, "error");
                      return;
                    }
                    if ((await askConfirm(`Ask to purchase ${prQty} ${req.unit || ""}?\nThe manager approves it, then Purchasing orders it.`, { confirmLabel: "Ask to purchase" })))
                      postFlow(
                        "material_shortfall_pr",
                        { ...payload, qty: prQty, productId: rowInput(req.id, "productId") || req.productId || undefined },
                        "Purchase request saved as a draft. Send it for approval in Procurement."
                      );
                  }}
                  className={btnGhost}
                >
                  <Package className="w-3.5 h-3.5" /> Ask to purchase
                </button>
                <span className="text-xs text-[#71717A]">The manager approves, Purchasing orders it, then you issue it.</span>
              </div>
      ) });
    }
    if (q.qtyOnSite > 0 && !["returned", "rejected"].includes(status) && (isSupervisor || canManagePmAm || canDeliveryOrder)) {
      acts.push({ key: "return", label: "Return the rest to store", form: (
          <div className="flex flex-wrap items-center gap-2">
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
              <RotateCcw className="w-3.5 h-3.5" /> Return the rest to store
            </button>
          </div>
      ) });
    }
    // Nothing can be checked before it is used, so using comes first until something is.
    if (status === "delivered" && q.qtyUsed > 0) {
      const at = acts.findIndex((x) => x.key === "inspect");
      if (at > 0) acts.unshift(...acts.splice(at, 1));
    }
    return { acts, rejects };
  };

  if (loading && requests.length === 0) {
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

      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 flex flex-wrap items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          <p className="text-xs text-rose-800 flex-1 min-w-0 break-words">{loadError}</p>
          <button type="button" onClick={load} className={btnGhost}>
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
      )}

      {/* List */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-[#18181B]">Material requests</h3>
            {requests.length > 3 && (
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search material or person" aria-label="Search material" className={cn(inputCls, "sm:w-64")} />
            )}
          </div>
          <p className="text-sm text-[#71717A]">
            {supervisorName || "The supervisor"} asks from the mobile app, the Assistant Manager accepts, then the store issues.
          </p>
          <div className="flex flex-wrap gap-1.5">
            {FILTERS.filter((f) => f.value === "all" || f.value === filter || counts[f.value]).map((f) => (
              <button
                key={f.value}
                type="button"
                onClick={() => setFilter(f.value)}
                className={cn(
                  "h-9 px-3 rounded-full text-sm font-medium border transition",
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
        <div className="divide-y divide-[#E4E4E7]">
          {visible.length === 0 ? (
            <p className="px-5 py-10 text-center text-sm text-[#71717A]">
              {requests.length === 0
                ? "No material asked for yet. The supervisor asks from the mobile app."
                : "Nothing matches."}
            </p>
          ) : (
            visible.map((req) => {
              const status = req.status || "pending_pm";
              const meta = STATUS_META[status] || {
                label: status.replace(/_/g, " "),
                cls: "bg-[#F4F4F5] text-[#52525B]",
              };
              const rate = num(req.actualRate) || num(req.estimatedRate);
              const { acts, rejects } = actionsFor(req);
              const next = acts[0];
              const openKey = openAct[req.id];
              const openForm = acts.find((x) => x.key === openKey);
              const step = progressOf(req);
              const show = (key: string) => setOpenAct((prev) => ({ ...prev, [req.id]: prev[req.id] === key ? "" : key }));
              return (
                <article key={req.id} className="px-5 py-4 space-y-3">
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <h4 className="text-sm font-semibold text-[#18181B] break-words">{req.title}</h4>
                      <p className="text-sm text-[#71717A] tabular-nums">
                        {num(req.qty)} {req.unit || ""}{rate > 0 ? `, ${formatCurrency(num(req.qty) * rate)}` : ""}
                        {req.requestedBy ? `. Asked by ${req.requestedBy}` : ""}
                      </p>
                    </div>
                    {!step && <span className={cn("text-xs font-semibold px-2.5 py-1 rounded-full", meta.cls)}>{meta.label}</span>}
                    {next && openKey !== next.key && (
                      <button type="button" className={cn(btnPrimary, "h-10 px-4 shrink-0 max-sm:hidden")} onClick={() => show(next.key)}>{next.label}</button>
                    )}
                    <RowMenu
                      label={`More actions for ${req.title}`}
                      items={[
                        ...acts.slice(1).map((x) => ({ label: x.label, onClick: () => setOpenAct((prev) => ({ ...prev, [req.id]: x.key })) })),
                        ...rejects,
                      ]}
                    />
                  </div>
                  {step && (
                    <ol className="grid grid-cols-6 gap-1" aria-label="Progress">
                      {step.names.map((name, i) => (
                        <li key={name} aria-current={i === step.at ? "step" : undefined} className="min-w-0">
                          <span className={cn("block h-1.5 rounded-full", i < step.at ? "bg-[#0D7A5F]" : i === step.at ? "bg-amber-400" : "bg-[#E4E4E7]")} />
                          <span className={cn("mt-1.5 text-xs block truncate max-sm:sr-only", i === step.at ? "font-semibold text-[#18181B]" : "text-[#71717A]")}>{name}</span>
                        </li>
                      ))}
                    </ol>
                  )}
                  {step?.text && <p className={cn("text-sm", step.bad ? "text-rose-700 font-medium" : "text-[#52525B]")}>{step.text}</p>}
                  {next && openKey !== next.key && (
                    <button type="button" className={cn(btnPrimary, "h-11 w-full justify-center sm:hidden")} onClick={() => show(next.key)}>{next.label}</button>
                  )}
                  {openForm && (
                    <div className="rounded-lg bg-[#FAFAFA] border border-[#E4E4E7] p-4 space-y-3">
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-sm font-semibold text-[#18181B]">{openForm.label}</p>
                        <button type="button" onClick={() => show(openForm.key)} aria-label="Close" className="h-9 w-9 grid place-items-center rounded-lg text-[#71717A] hover:bg-[#E4E4E7]"><X className="w-4 h-4" /></button>
                      </div>
                      {openForm.form}
                    </div>
                  )}
                  <details>
                    <summary className="cursor-pointer text-sm text-[#52525B] w-fit">Details and files</summary>
                  <div className="pt-2 space-y-1">
                    <p className="text-sm text-[#71717A] break-words">
                      {boqLabel(req.boqItemId) ? <>BOQ: {boqLabel(req.boqItemId)} · </> : null}
                      {req.requestedBy ? <>Requested by {req.requestedBy} · </> : null}
                      {req.approvedBy ? <>Accepted by {req.approvedBy} · </> : null}
                      {req.decisionNote ? <>Note: {req.decisionNote} · </> : null}
                      {req.createdAt ? formatDate(req.createdAt) : ""}
                      {req.dcNumber ? <> · Challan <span className="tabular-nums font-bold text-[#18181B]">{req.dcNumber}</span></> : null}
                      {req.returnNote ? <> · Return: {req.returnNote}</> : null}
                    </p>
                    {(() => {
                      const q = quantitiesOf(req);
                      return q.qtyIssued > 0 ? (
                        <p className="text-sm font-semibold text-[#3F3F46]">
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
                      <p className="text-sm text-[#71717A]">
                        Daily usage: {(req.usageRows || []).slice(0, 7).map((u) =>
                          `${u.date ? formatDate(u.date) : ""} used ${num(u.qtyUsed)}${num(u.wastageQty) ? ` + wastage ${num(u.wastageQty)}` : ""}${u.postedBy ? ` (${u.postedBy})` : ""}`
                        ).join(" · ")}
                      </p>
                    )}
                    {(req.returnRows || []).filter((r) => r.status !== "requested").length > 0 && (
                      <p className="text-sm text-[#71717A]">
                        Returns: {(req.returnRows || []).filter((r) => r.status !== "requested").map((r) =>
                          `${num(r.qty)} ${req.unit || ""} ${r.status}${r.confirmedBy ? ` by ${r.confirmedBy}` : ""}${r.rejectReason ? ` — ${r.rejectReason}` : ""}`
                        ).join(" · ")}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-3">
                      {req.signedByName ? <span className="text-sm text-[#71717A]">Signed by {req.signedByName}</span> : null}
                      {safeHref(req.signedDcUrl) && (
                        <a href={safeHref(req.signedDcUrl) as string} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm font-semibold text-[#0D7A5F] hover:underline">
                          <ExternalLink className="w-3 h-3" /> Signed challan
                        </a>
                      )}
                      {safeHref(req.mirSignedUrl) && (
                        <a href={safeHref(req.mirSignedUrl) as string} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm font-semibold text-[#0D7A5F] hover:underline">
                          <ExternalLink className="w-3 h-3" /> Signed inspection
                        </a>
                      )}
                    </div>
                  </div>
                  </details>
                </article>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
