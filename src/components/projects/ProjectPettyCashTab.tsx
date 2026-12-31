"use client";

/**
 * ProjectPettyCashTab — daily petty-cash float for a project (Projects flow).
 *
 * Flow: accounts/PM issue (top up) -> supervisor spends during the day, every
 * entry needs a receipt (photo upload or URL) -> close the day -> PM/AM
 * approves the statement -> accounts clear it. A new top-up is gated until
 * the previous day is closed (server enforces; this tab explains the gate).
 * Own-pocket path: supervisor spends from his own pocket and submits a claim
 * with receipts; accounts pay the claim.
 *
 * Data: GET /api/projects/flow?projectId=…  ({ pettyDays: [...] })
 * Actions (POST /api/projects/flow): petty_issue, petty_add_entry,
 * petty_close_day, petty_approve_statement, petty_clear,
 * petty_submit_claim, petty_pay_claim.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Plus,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Upload,
  ExternalLink,
  ShieldCheck,
  Scale,
  Banknote,
  Send,
  X,
  Fuel,
  Printer,
  Receipt,
} from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { Dot, IconChip, look, Meter, type Tone } from "@/components/ui/Look";
import { pktDateString } from "@/lib/pktTime";
import DateField from "@/components/ui/DateField";
import ProjectPettySlips from "@/components/projects/ProjectPettySlips";
import { useRole } from "@/contexts/RoleContext";
import { safeHref, isValidFileUrl, readUploadAsDataUrl, UPLOAD_ACCEPT, printDocument, escapeHtml } from "@/components/projects/projectUiUtils";
import { askConfirm } from "@/lib/dialog";
import SearchPick from "@/components/ui/SearchPick";

export interface PettyCashEntry {
  id: string;
  dayId?: string;
  boqItemId?: string | null;
  title: string;
  head?: string | null;
  amount: number;
  receiptUrl?: string | null;
  createdBy?: string | null;
  createdAt?: string;
}

export interface PettyCashDay {
  id: string;
  date?: string | null;
  mode?: string | null; // petty | own_pocket
  opening?: number | null;
  issued?: number | null;
  status?: string | null; // open | closed | pm_approved | cleared | claim_submitted | claim_paid
  submittedBy?: string | null;
  approvedBy?: string | null;
  clearedBy?: string | null;
  notes?: string | null;
  entries?: PettyCashEntry[];
  createdAt?: string;
}

export interface PettyBoqOption {
  id: string;
  itemCode?: string | null;
  description?: string | null;
}

interface ProjectPettyCashTabProps {
  stage?: string | null;
  projectId: string;
  boqItems?: PettyBoqOption[];
  /** Optional permission overrides; falls back to the signed-in role. */
  permissions?: Partial<Record<string, boolean>>;
  supervisorName?: string | null;
  /** True when the signed-in user is this project's supervisor. */
  isSupervisor?: boolean;
  /** True when the signed-in user is this project's PM/AM. */
  isProjectManager?: boolean;
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

const inputCls =
  "h-9 px-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const selectCls =
  "h-9 px-2 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-9 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-9 px-3 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-sm font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

// Receipt uploads (incl. HEIC + compression) go through projectUiUtils.

const HEADS: Array<{ value: string; label: string }> = [
  { value: "petty_cash", label: "Petty Cash" },
  { value: "transport", label: "Transport" },
  { value: "labour", label: "Labour" },
  { value: "material", label: "Material" },
  { value: "other", label: "Other" },
];

const STATUS_META: Record<string, { label: string; cls: string }> = {
  open: { label: "Open", cls: "bg-amber-100 text-amber-800" },
  closed: { label: "Closed — awaiting PM", cls: "bg-blue-100 text-blue-800" },
  pm_approved: { label: "PM Approved — awaiting Accounts", cls: "bg-purple-100 text-purple-800" },
  cleared: { label: "Cleared", cls: "bg-emerald-100 text-emerald-800" },
  claim_submitted: { label: "Claim Submitted", cls: "bg-blue-100 text-blue-800" },
  claim_paid: { label: "Claim Paid", cls: "bg-emerald-100 text-emerald-800" },
};

const DAY_TONE: Record<string, Tone> = { open: "amber", closed: "blue", pm_approved: "violet", cleared: "green", claim_submitted: "blue", claim_paid: "green" };

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function daySpent(day: PettyCashDay): number {
  return (day.entries || []).reduce((s, e) => s + num(e.amount), 0);
}

function dayRemaining(day: PettyCashDay): number {
  return num(day.opening) + num(day.issued) - daySpent(day);
}

export default function ProjectPettyCashTab({
  projectId,
  stage,
  boqItems = [],
  permissions,
  supervisorName,
  isSupervisor,
  isProjectManager,
  onRefresh,
  showToast,
}: ProjectPettyCashTabProps) {
  const { hasPermission } = useRole();
  const can = useCallback(
    (key: string) =>
      permissions && key in permissions ? Boolean(permissions[key]) : hasPermission(key),
    [permissions, hasPermission]
  );
  const canPetty = can("projects.petty_cash");
  const canManage = can("projects.manage");
  const canHisaab = can("projects.hisaab");
  const canManageOrPm = canManage || isProjectManager === true;
  // Server: entries/close/claim = petty_cash, PM/AM, or the supervisor.
  // App-only entry: supervisor/team enter petty + close day in Field
  // Companion; ERP web keeps PM/AM/accounts review (approve/clear/pay)
  // and accounts issue. Entry form in web is office-only.
  const canEnterInWeb = canManageOrPm;

  const [days, setDays] = useState<PettyCashDay[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Issue / top-up form

  // Entry form (targets the selected open day)
  const [entryDayId, setEntryDayId] = useState("");
  const [entryTitle, setEntryTitle] = useState("");
  const [entryAmount, setEntryAmount] = useState("");
  const [entryHead, setEntryHead] = useState("petty_cash");
  const [entryBoqId, setEntryBoqId] = useState("");
  const [receiptUrl, setReceiptUrl] = useState("");
  const [receiptName, setReceiptName] = useState("");
  const receiptInputRef = useRef<HTMLInputElement>(null);

  // Own-pocket day opener
  const [claimDate, setClaimDate] = useState(() => pktDateString());

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      setLoading(true);
      setLoadError(null);
      const res = await fetch(`/api/projects/flow?projectId=${encodeURIComponent(projectId)}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Could not load petty cash.");
      }
      const data = await res.json().catch(() => ({}));
      const root = data?.data || data?.flow || data || {};
      if (seq !== loadSeq.current) return;
      const list = root.pettyDays || root.pettyCashDays || root.petty || [];
      setDays(Array.isArray(list) ? list : []);
    } catch (e: any) {
      if (seq !== loadSeq.current) return;
      setLoadError(e.message || "Could not load petty cash.");
      setDays([]);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const sortedDays = useMemo(
    () =>
      [...days].sort((a, b) =>
        String(b.date || b.createdAt || "").localeCompare(String(a.date || a.createdAt || ""))
      ),
    [days]
  );
  const pettyDays = useMemo(
    () => sortedDays.filter((d) => (d.mode || "petty") !== "own_pocket"),
    [sortedDays]
  );
  const claimDays = useMemo(
    () => sortedDays.filter((d) => (d.mode || "petty") === "own_pocket"),
    [sortedDays]
  );
  const openDays = useMemo(
    () => sortedDays.filter((d) => (d.status || "open") === "open"),
    [sortedDays]
  );
  const openPettyDay = pettyDays.find((d) => (d.status || "open") === "open");
  const unclearedDay = pettyDays.find((d) =>
    ["closed", "pm_approved"].includes(d.status || "")
  );
  // Opening is carry-forward float: counting it every day double-counts.
  const totalIssued = pettyDays.reduce((s, d) => s + num(d.issued), 0);
  const totalSpent = pettyDays.reduce((s, d) => s + daySpent(d), 0);
  const remainingBalance = openPettyDay
    ? dayRemaining(openPettyDay)
    : pettyDays.length > 0
      ? dayRemaining(pettyDays[0])
      : 0;
  const pendingClaims = claimDays.filter((d) => d.status === "claim_submitted");
  const pendingClaimTotal = pendingClaims.reduce((s, d) => s + daySpent(d), 0);

  // Keep the entry form pointed at an open day.
  useEffect(() => {
    if (openDays.length > 0 && !openDays.some((d) => d.id === entryDayId)) {
      setEntryDayId(openDays[0].id);
    }
    if (openDays.length === 0 && entryDayId) setEntryDayId("");
  }, [openDays, entryDayId]);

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
        const message =
          data?.error || data?.message || "Action failed. Please try again.";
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

  async function readReceipt(
    file: File | undefined | null,
    setUrl: (v: string) => void,
    setName: (v: string) => void
  ) {
    if (!file) return;
    try {
      setUrl(await readUploadAsDataUrl(file));
      setName(file.name);
    } catch (e: any) {
      showToast(e.message || "Could not read the selected receipt file.", "error");
    }
  }

  const handleAddEntry = async () => {
    if (!entryDayId) {
      showToast("Open an own-pocket day first.", "error");
      return;
    }
    if (!entryTitle.trim() || !(Number(entryAmount) > 0)) {
      showToast("Entry title and a positive amount are required.", "error");
      return;
    }
    if (!receiptUrl.trim()) {
      showToast("A receipt is required for every petty-cash entry — upload the photo or paste its URL.", "error");
      return;
    }
    if (!isValidFileUrl(receiptUrl.trim())) {
      showToast("Receipt must be an uploaded photo or an http(s) URL.", "error");
      return;
    }
    const targetDay = openDays.find((d) => d.id === entryDayId);
    if (targetDay && (targetDay.mode || "petty") !== "own_pocket") {
      const remaining = dayRemaining(targetDay);
      if (Number(entryAmount) > remaining) {
        const ok = (await askConfirm(
          `This entry (${formatCurrency(Number(entryAmount))}) exceeds the day's remaining float (${formatCurrency(remaining)}). ` +
            "Record it anyway (day will close negative), or cancel and use an own-pocket claim for the excess?", { confirmLabel: "Record anyway" }));
        if (!ok) return;
      }
    }
    const ok = await postFlow(
      "petty_add_entry",
      {
        dayId: entryDayId,
        pettyDayId: entryDayId,
        title: entryTitle.trim(),
        amount: Number(entryAmount),
        head: entryHead,
        boqItemId: entryBoqId || undefined,
        receiptUrl: receiptUrl.trim(),
      },
      "Petty-cash entry recorded with receipt."
    );
    if (ok) {
      setEntryTitle("");
      setEntryAmount("");
      setEntryBoqId("");
      setReceiptUrl("");
      setReceiptName("");
      if (receiptInputRef.current) receiptInputRef.current.value = "";
    }
  };

  const handleOpenOwnPocketDay = async () => {
    const date = claimDate || pktDateString();
    if (date > pktDateString()) {
      showToast("Own-pocket date cannot be in the future.", "error");
      return;
    }
    if (claimDays.some((d) => String(d.date || "").slice(0, 10) === date && (d.status || "open") === "open")) {
      showToast("An open own-pocket day already exists for this date — add entries to that day.", "error");
      return;
    }
    const ok = await postFlow(
      "petty_issue",
      { mode: "own_pocket", amount: 0, date },
      "Own-pocket day opened. Add your spends with receipts above, close the day, then submit the claim."
    );
    if (ok) setClaimDate(pktDateString());
  };

  const boqLabel = (id?: string | null) => {
    if (!id) return null;
    const item = boqItems.find((b) => b.id === id);
    return item ? `${item.itemCode || "BOQ"} — ${item.description || ""}`.trim() : null;
  };

  const receiptField = (
    url: string,
    setUrl: (v: string) => void,
    name: string,
    setName: (v: string) => void,
    inputRef: React.RefObject<HTMLInputElement>
  ) => (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <label className={cn(btnGhost, "cursor-pointer")}>
          <Upload className="w-3.5 h-3.5" /> Upload receipt
          <input
            ref={inputRef}
            type="file"
            accept={UPLOAD_ACCEPT}
            className="hidden"
            onChange={(e) => readReceipt(e.target.files?.[0], setUrl, setName)}
          />
        </label>
        {name && (
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 min-w-0 max-w-full [overflow-wrap:anywhere]">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" /> {name}
            <button
              type="button"
              aria-label="Remove receipt"
              onClick={() => {
                setUrl("");
                setName("");
                if (inputRef.current) inputRef.current.value = "";
              }}
              className="text-[#A1A1AA] hover:text-rose-600 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </span>
        )}
      </div>
      <input
        value={url.startsWith("data:") ? "" : url}
        onChange={(e) => {
          setUrl(e.target.value);
          setName("");
        }}
        placeholder="…or paste receipt URL"
        className={inputCls}
      />
    </div>
  );

  const dayActions = (day: PettyCashDay) => {
    const status = day.status || "open";
    const isClaim = (day.mode || "petty") === "own_pocket";
    const payload = { dayId: day.id, pettyDayId: day.id };
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {status === "open" && canEnterInWeb && (
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              const spent = daySpent(day);
              const remaining = dayRemaining(day);
              if ((day.entries || []).length === 0 &&
                  !(await askConfirm("This day has no entries. Close it empty?", { confirmLabel: "Close day" }))) return;
              if (!isClaim && remaining < 0 &&
                  !(await askConfirm(`This day is negative by ${formatCurrency(Math.abs(remaining))} (spent ${formatCurrency(spent)} against the float). Close it anyway for PM approval?`, { confirmLabel: "Close day" }))) return;
              if ((await askConfirm("Close this day? Entries can no longer be added after closing.", { confirmLabel: "Close day" })))
                postFlow(
                  "petty_close_day",
                  payload,
                  isClaim
                    ? "Own-pocket day closed. Now submit the claim to Accounts."
                    : "Petty-cash day closed. Sent to PM for approval."
                );
            }}
            className={btnPrimary}
          >
            <CheckCircle2 className="w-3.5 h-3.5" /> Close Day
          </button>
        )}
        {isClaim && status === "closed" && canEnterInWeb && (
          <button
            type="button"
            disabled={busy}
            onClick={() => postFlow("petty_submit_claim", payload, "Own-pocket claim submitted to Accounts.")}
            className={btnPrimary}
          >
            <Send className="w-3.5 h-3.5" /> Submit Claim
          </button>
        )}
        {status === "closed" && !isClaim && canManageOrPm && (
          <button
            type="button"
            disabled={busy}
            onClick={() => postFlow("petty_approve_statement", payload, "Statement approved by PM. Sent to Accounts to clear.")}
            className={btnPrimary}
          >
            <ShieldCheck className="w-3.5 h-3.5" /> PM Approve Statement
          </button>
        )}
        {status === "pm_approved" && !isClaim && (canHisaab || canManage) && (
          <button
            type="button"
            disabled={busy}
            onClick={() => postFlow("petty_clear", payload, "Petty cash cleared by Accounts.")}
            className={btnPrimary}
          >
            <Scale className="w-3.5 h-3.5" /> Accounts Clear
          </button>
        )}
        {status === "claim_submitted" && (canHisaab || canManage) && (
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              if ((await askConfirm(`Pay this own-pocket claim of ${formatCurrency(daySpent(day))}?`, { confirmLabel: "Pay claim" })))
                postFlow("petty_pay_claim", payload, "Own-pocket claim paid.");
            }}
            className={btnPrimary}
          >
            <Banknote className="w-3.5 h-3.5" /> Pay Claim
          </button>
        )}
      </div>
    );
  };

  const renderDay = (day: PettyCashDay) => {
    const status = day.status || "open";
    const meta = STATUS_META[status] || { label: status.replace(/_/g, " "), cls: "bg-[#F4F4F5] text-[#52525B]" };
    const isClaim = (day.mode || "petty") === "own_pocket";
    const spent = daySpent(day);
    return (
      <div key={day.id} className="px-5 py-3.5">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
          <span>
            <span className="block text-sm font-medium text-[#18181B]">
              {day.date ? formatDate(day.date) : day.createdAt ? formatDate(day.createdAt) : "Petty day"}
            </span>
            <span className="block text-[13px] text-[#63636B]">{isClaim ? "Own pocket" : "Petty cash"}</span>
          </span>
          <span className="text-right">
            <Dot tone={DAY_TONE[status] || "grey"}>{meta.label}</Dot>
            <span className="block text-[13px] tabular-nums text-[#52525B]">
              {isClaim ? <>Claim <b className="font-semibold text-[#18181B]">{formatCurrency(spent)}</b></> : (
                <span className={cn(dayRemaining(day) < 0 && "text-rose-700")}>{formatCurrency(dayRemaining(day))} left</span>
              )}
            </span>
          </span>
        </div>
        {!isClaim && (
          <div className="mt-2 flex items-center gap-3">
            <Meter className="flex-1" label="Spent" value={(spent / Math.max(1, num(day.opening) + num(day.issued))) * 100} tone={dayRemaining(day) < 0 ? "red" : "green"} />
            <span className="text-[13px] tabular-nums text-[#52525B]">
              {formatCurrency(spent)} spent of {num(day.opening) > 0 ? `${num(day.opening).toLocaleString()} opening + ${num(day.issued).toLocaleString()} issued` : `${num(day.issued).toLocaleString()} issued`}
            </span>
          </div>
        )}
        {(day.entries || []).length === 0 ? (
          <p className="py-2 text-[13px] text-[#63636B]">No entries recorded for this day yet.</p>
        ) : (
          <div className="divide-y divide-[#F4F4F5]">
            {(day.entries || []).map((e) => (
              <div key={e.id} className="py-2.5 flex items-center gap-3">
                <IconChip>{e.head === "fuel" || /fuel|petrol/i.test(e.title) ? <Fuel /> : <Receipt />}</IconChip>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-[#18181B] break-words">{e.title}</p>
                  <p className="text-[13px] text-[#63636B] break-words">
                    {HEADS.find((h) => h.value === e.head)?.label || e.head || "Petty Cash"}
                    {boqLabel(e.boqItemId) ? ` · ${boqLabel(e.boqItemId)}` : ""}
                    {e.createdBy ? ` · ${e.createdBy}` : ""}
                  </p>
                </div>
                {safeHref(e.receiptUrl) ? (
                  <a
                    href={safeHref(e.receiptUrl) as string}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-[13px] font-medium text-[#0B6B53] hover:underline shrink-0"
                  >
                    <ExternalLink className="w-3 h-3" /> Receipt
                  </a>
                ) : (
                  <span className="text-[11px] font-bold text-rose-600 shrink-0">No receipt</span>
                )}
                <span className="tabular-nums font-semibold text-sm text-[#18181B] shrink-0">
                  {formatCurrency(e.amount)}
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-[13px] text-[#63636B] min-w-0 break-words">
            {day.submittedBy ? `Submitted by ${day.submittedBy} ` : ""}
            {day.approvedBy ? `· Approved by ${day.approvedBy} ` : ""}
            {day.clearedBy ? `· Cleared by ${day.clearedBy}` : ""}
            {day.notes ? ` ${day.notes}` : ""}
          </p>
          <span className="ml-auto max-w-full">{dayActions(day)}</span>
        </div>
      </div>
    );
  };

  if (loading) {
    return (
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-6 shadow-xs">
        <p className="text-xs text-[#71717A]">Loading petty cash…</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">

      {/* Header figures */}
      {/* Slips above carry their own figures; these boxes cover only old petty days and unpaid claims. */}
      {(pettyDays.length > 0 || pendingClaimTotal > 0) && (
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          ...(pettyDays.length > 0 ? [
          { label: "Issued (earlier days)", value: loadError ? "Unavailable" : formatCurrency(totalIssued), cls: "text-[#18181B]" },
          { label: "Spent (earlier days)", value: loadError ? "Unavailable" : formatCurrency(totalSpent), cls: "text-rose-700" },
          {
            label: openPettyDay ? "Remaining (open day)" : "Remaining (latest day)",
            value: loadError ? "Unavailable" : formatCurrency(remainingBalance),
            cls: remainingBalance < 0 ? "text-rose-700" : "text-[#0D7A5F]",
          },
          ] : []),
          {
            label: "Claims waiting for payment",
            value: loadError ? "Unavailable" : formatCurrency(pendingClaimTotal),
            cls: pendingClaimTotal > 0 ? "text-purple-700" : "text-[#18181B]",
          },
        ].map((f) => (
          <div key={f.label} className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs">
            <span className="text-[11px] font-bold text-[#71717A] block">
              {f.label}
            </span>
            <span className={cn("tabular-nums font-bold text-sm mt-1 block [overflow-wrap:anywhere]", f.cls)}>{f.value}</span>
          </div>
        ))}
      </div>
      )}

      {/* Gate message */}
      {openPettyDay ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 flex gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <p className="text-xs text-amber-900">
            <span className="font-bold">Still open:</span> the old petty cash day of{" "}
            {openPettyDay.date ? formatDate(openPettyDay.date) : "today"} is still open with{" "}
            {formatCurrency(dayRemaining(openPettyDay))} remaining. Close the day (with all
            receipts) before asking for more petty cash.
          </p>
        </div>
      ) : unclearedDay ? (
        <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 flex gap-2.5">
          <AlertTriangle className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
          <p className="text-xs text-blue-900">
            <span className="font-bold">Previous statement not cleared yet:</span> the day of{" "}
            {unclearedDay.date ? formatDate(unclearedDay.date) : ""} is{" "}
            {unclearedDay.status === "closed"
              ? "closed and waiting for PM approval"
              : "PM approved and waiting for Accounts to clear it"}
            . Please get it cleared promptly so the float stays reconciled.
          </p>
        </div>
      ) : null}

      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 flex flex-wrap items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          <p className="text-xs text-rose-800 flex-1 min-w-0 break-words">{loadError}</p>
          <button type="button" onClick={load} className={btnGhost}>
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
      )}

      {/* Receipts for a day that is open (own pocket, or an old petty day) */}
      {openDays.length > 0 && (
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4">
          <div id="project-petty-entry" className="scroll-mt-24">
            <h4 className="text-sm font-semibold text-[#18181B] mb-2">
              Add a receipt
            </h4>
            {canEnterInWeb ? (
              <div className="space-y-2">
                <select
                  value={entryDayId}
                  onChange={(e) => setEntryDayId(e.target.value)}
                  className={selectCls}
                  aria-label="Open day"
                >
                  {openDays.map((d) => (
                    <option key={d.id} value={d.id}>
                      {(d.mode || "petty") === "own_pocket"
                        ? `Own pocket — ${d.date ? formatDate(d.date) : "open day"} (claim so far ${formatCurrency(daySpent(d))})`
                        : `Petty — ${d.date ? formatDate(d.date) : "open day"} (remaining ${formatCurrency(dayRemaining(d))})`}
                    </option>
                  ))}
                </select>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    value={entryTitle}
                    onChange={(e) => setEntryTitle(e.target.value)}
                    placeholder="What was bought / paid"
                    className={inputCls}
                  />
                  <input
                    type="number"
                    min="0"
                    value={entryAmount}
                    onChange={(e) => setEntryAmount(e.target.value)}
                    placeholder="Amount"
                    className={inputCls}
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <select value={entryHead} onChange={(e) => setEntryHead(e.target.value)} className={selectCls} aria-label="Budget head">
                    {HEADS.map((h) => (
                      <option key={h.value} value={h.value}>{h.label}</option>
                    ))}
                  </select>
                  <SearchPick label="BOQ item" value={entryBoqId} onChange={setEntryBoqId} emptyLabel="No BOQ item" placeholder="No BOQ item"
                    options={boqItems.map((b) => ({ value: b.id, label: b.description || b.itemCode || "BOQ item", hint: b.itemCode || undefined }))} />
                </div>
                {receiptField(receiptUrl, setReceiptUrl, receiptName, setReceiptName, receiptInputRef)}
                <button type="button" onClick={handleAddEntry} disabled={busy || Boolean(loadError)} className={btnPrimary}>
                  <Plus className="w-3.5 h-3.5" /> Add Entry
                </button>
              </div>
            ) : (
              <p className="text-xs text-[#A1A1AA] italic">
                The site team adds entries and receipts from the mobile app.
              </p>
            )}
          </div>
        </div>
      </div>
      )}

      <div className={cn("grid items-start gap-4", sortedDays.length > 0 && "xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]")}>
      <div className="min-w-0 space-y-4">
      <ProjectPettySlips projectId={projectId} stage={stage} canAsk={isSupervisor === true || canManageOrPm || can("projects.petty_approve")} />
      {/* Own-pocket claim */}
      {canEnterInWeb && (
        <details className={look.panel}>
          <summary className="cursor-pointer px-5 py-3.5 text-sm font-medium text-[#18181B]">Spent your own money? Claim it back</summary>
          <div className="space-y-3 px-5 pb-5">
            <p className="text-sm text-[#71717A]">
              Pick the day and start the claim, add each receipt, then close and send it. Accounts pays you back.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-44 max-w-full">
                <DateField value={claimDate} onChange={(e) => setClaimDate(e.target.value)} className={inputCls} aria-label="Date you spent the money" />
              </div>
              <button type="button" onClick={handleOpenOwnPocketDay} disabled={busy || Boolean(loadError)} className={btnPrimary}>
                <Plus className="w-3.5 h-3.5" /> Start a claim
              </button>
            </div>
          </div>
        </details>
      )}
      </div>

      {/* Day statements */}
      {sortedDays.length > 0 && (
      <div className={look.panel}>
        <div className="px-5 py-3.5 border-b border-[#F0F1F4] flex items-center justify-between gap-3">
          <h3 className={look.title}>Own-pocket claims and earlier days</h3>
          <span className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={look.icon}
            aria-label="Print statement"
            title="Print statement"
            onClick={() => {
              const body = sortedDays.map((d) => {
                const rows = (d.entries || []).map((e) => `<tr><td>${escapeHtml(e.title)}</td><td>${escapeHtml(e.head || "")}</td><td class="r">${escapeHtml(formatCurrency(num(e.amount)))}</td></tr>`).join("");
                return `<h2>${escapeHtml(d.date ? formatDate(d.date) : "Petty day")} — ${escapeHtml((d.mode || "petty") === "own_pocket" ? "Own Pocket" : "Petty Cash")} (${escapeHtml(d.status || "open")})</h2>` +
                  `<div class="sub">Issued ${escapeHtml(formatCurrency(num(d.opening) + num(d.issued)))} · Spent ${escapeHtml(formatCurrency(daySpent(d)))} · Remaining ${escapeHtml(formatCurrency(dayRemaining(d)))}</div>` +
                  (rows ? `<table><tr><th>Entry</th><th>Head</th><th class="r">Amount</th></tr>${rows}</table>` : "<p>No entries.</p>");
              }).join("");
              if (!printDocument("Petty Cash Statement", `<h1>Petty Cash Statement</h1>${pettyDays.length > 0 ? `<div class="sub">Issued ${escapeHtml(formatCurrency(totalIssued))} · Spent ${escapeHtml(formatCurrency(totalSpent))} · Remaining ${escapeHtml(formatCurrency(remainingBalance))}</div>` : ""}${body}`))
                showToast("Allow pop-ups to print.", "error");
            }}
          >
            <Printer className="h-4 w-4" />
          </button>
          <button type="button" onClick={load} disabled={loading} className={look.icon} aria-label="Refresh" title="Refresh">
            <RefreshCw className="w-4 h-4" />
          </button>
          </span>
        </div>
        <div className="divide-y divide-[#F0F1F4]">
          {sortedDays.map(renderDay)}
        </div>
      </div>
      )}
      </div>
    </div>
  );
}

