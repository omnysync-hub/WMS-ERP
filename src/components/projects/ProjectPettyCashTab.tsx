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
  Wallet,
  Plus,
  ArrowDownCircle,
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
} from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { pktDateString } from "@/lib/pktTime";
import DateField from "@/components/ui/DateField";
import { useRole } from "@/contexts/RoleContext";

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
  "h-8 px-2.5 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const selectCls =
  "h-8 px-2 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

/** Mirrors the receipt data-URL ceiling used by QuickExpenseDrawer. */
const RECEIPT_DATA_URL_MAX_LENGTH = 2_700_000;
const RECEIPT_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"];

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
  const canSpend = canPetty || canManageOrPm || isSupervisor === true;

  const [days, setDays] = useState<PettyCashDay[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Issue / top-up form
  const [issueDate, setIssueDate] = useState(() => pktDateString());
  const [issueAmount, setIssueAmount] = useState("");
  const [issueNotes, setIssueNotes] = useState("");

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

  const load = useCallback(async () => {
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
      const list = root.pettyDays || root.pettyCashDays || root.petty || [];
      setDays(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setLoadError(e.message || "Could not load petty cash.");
      setDays([]);
    } finally {
      setLoading(false);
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
  const totalIssued = pettyDays.reduce((s, d) => s + num(d.opening) + num(d.issued), 0);
  const totalSpent = pettyDays.reduce((s, d) => s + daySpent(d), 0);
  const remainingBalance = openPettyDay
    ? dayRemaining(openPettyDay)
    : totalIssued - totalSpent;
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

  function readReceipt(
    file: File | undefined | null,
    setUrl: (v: string) => void,
    setName: (v: string) => void
  ) {
    if (!file) return;
    if (!RECEIPT_TYPES.includes(file.type)) {
      showToast("Receipt must be a JPEG, PNG, WebP image or a PDF.", "error");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      if (!dataUrl) {
        showToast("Could not read the selected receipt file.", "error");
        return;
      }
      if (dataUrl.length > RECEIPT_DATA_URL_MAX_LENGTH) {
        showToast("Receipt file is too large. Please choose a smaller photo (under ~2 MB).", "error");
        return;
      }
      setUrl(dataUrl);
      setName(file.name);
    };
    reader.onerror = () => showToast("Could not read the selected receipt file.", "error");
    reader.readAsDataURL(file);
  }

  const handleIssue = async () => {
    if (!(Number(issueAmount) > 0)) {
      showToast("Enter a positive amount to issue / top up.", "error");
      return;
    }
    if (!issueDate) {
      showToast("Pick the issue date (DD/MM/YYYY).", "error");
      return;
    }
    const ok = await postFlow(
      "petty_issue",
      {
        amount: Number(issueAmount),
        issued: Number(issueAmount),
        date: issueDate,
        mode: "petty",
        notes: issueNotes.trim() || undefined,
      },
      "Petty cash issued for the day."
    );
    if (ok) {
      setIssueAmount("");
      setIssueNotes("");
    }
  };

  const handleAddEntry = async () => {
    if (!entryDayId) {
      showToast("No open petty-cash day. Issue petty cash first, or use an own-pocket claim.", "error");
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
    const ok = await postFlow(
      "petty_issue",
      { mode: "own_pocket", amount: 0, date: claimDate || pktDateString() },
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
            accept="image/jpeg,image/png,image/webp,application/pdf"
            className="hidden"
            onChange={(e) => readReceipt(e.target.files?.[0], setUrl, setName)}
          />
        </label>
        {name && (
          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 min-w-0 max-w-full [overflow-wrap:anywhere]">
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
        {status === "open" && canSpend && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (window.confirm("Close this day? Entries can no longer be added after closing."))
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
        {isClaim && ["closed", "pm_approved"].includes(status) && canSpend && (
          <button
            type="button"
            disabled={busy}
            onClick={() => postFlow("petty_submit_claim", payload, "Own-pocket claim submitted to Accounts.")}
            className={btnPrimary}
          >
            <Send className="w-3.5 h-3.5" /> Submit Claim
          </button>
        )}
        {status === "closed" && canManageOrPm && (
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
            onClick={() => postFlow("petty_pay_claim", payload, "Own-pocket claim paid.")}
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
      <div key={day.id} className="border border-[#E4E4E7] rounded-lg overflow-hidden">
        <div className="px-3 py-2.5 bg-[#FAFAFA] flex flex-wrap items-center gap-2">
          <span className="text-xs font-bold text-[#18181B]">
            {day.date ? formatDate(day.date) : day.createdAt ? formatDate(day.createdAt) : "Petty day"}
          </span>
          <span
            className={cn(
              "text-[9px] font-bold px-1.5 py-0.5 rounded border uppercase tracking-wide",
              isClaim
                ? "bg-purple-50 text-purple-700 border-purple-200"
                : "bg-emerald-50 text-emerald-700 border-emerald-200"
            )}
          >
            {isClaim ? "Own Pocket" : "Petty Cash"}
          </span>
          <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full max-w-full break-words", meta.cls)}>
            {meta.label}
          </span>
          <span className="ml-auto font-mono text-[11px] text-[#52525B] min-w-0 break-words">
            {isClaim ? (
              <>Claim <span className="font-bold text-[#18181B]">{formatCurrency(spent)}</span></>
            ) : (
              <>
                Issued {formatCurrency(num(day.opening) + num(day.issued))} · Spent{" "}
                {formatCurrency(spent)} ·{" "}
                <span className={cn("font-bold", dayRemaining(day) < 0 ? "text-rose-700" : "text-[#0D7A5F]")}>
                  Remaining {formatCurrency(dayRemaining(day))}
                </span>
              </>
            )}
          </span>
        </div>
        {(day.entries || []).length === 0 ? (
          <p className="px-3 py-2 text-[11px] text-[#A1A1AA] italic">No entries recorded for this day yet.</p>
        ) : (
          <div className="divide-y divide-[#F4F4F5]">
            {(day.entries || []).map((e) => (
              <div key={e.id} className="px-3 py-2 flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-semibold text-[#18181B] truncate">{e.title}</p>
                  <p className="text-[10px] text-[#71717A] break-words">
                    {HEADS.find((h) => h.value === e.head)?.label || e.head || "Petty Cash"}
                    {boqLabel(e.boqItemId) ? ` · ${boqLabel(e.boqItemId)}` : ""}
                    {e.createdBy ? ` · ${e.createdBy}` : ""}
                  </p>
                </div>
                {e.receiptUrl ? (
                  <a
                    href={e.receiptUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#0D7A5F] hover:underline shrink-0"
                  >
                    <ExternalLink className="w-3 h-3" /> Receipt
                  </a>
                ) : (
                  <span className="text-[10px] font-bold text-rose-600 shrink-0">No receipt</span>
                )}
                <span className="font-mono font-bold text-xs text-rose-700 shrink-0">
                  − {formatCurrency(e.amount)}
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="px-3 py-2 flex flex-wrap items-center gap-2 border-t border-[#F4F4F5]">
          <p className="text-[10px] text-[#A1A1AA] min-w-0 break-words">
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
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          { label: "Total Issued", value: formatCurrency(totalIssued), cls: "text-[#18181B]" },
          { label: "Total Spent", value: formatCurrency(totalSpent), cls: "text-rose-700" },
          {
            label: openPettyDay ? "Remaining (open day)" : "Remaining Balance",
            value: formatCurrency(remainingBalance),
            cls: remainingBalance < 0 ? "text-rose-700" : "text-[#0D7A5F]",
          },
          {
            label: "Claims Awaiting Payment",
            value: formatCurrency(pendingClaimTotal),
            cls: pendingClaimTotal > 0 ? "text-purple-700" : "text-[#18181B]",
          },
        ].map((f) => (
          <div key={f.label} className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs">
            <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
              {f.label}
            </span>
            <span className={cn("font-mono font-bold text-sm mt-1 block [overflow-wrap:anywhere]", f.cls)}>{f.value}</span>
          </div>
        ))}
      </div>

      {/* Gate message */}
      {openPettyDay ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 flex gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <p className="text-xs text-amber-900">
            <span className="font-bold">Top-up gate:</span> the petty-cash day of{" "}
            {openPettyDay.date ? formatDate(openPettyDay.date) : "today"} is still open with{" "}
            {formatCurrency(dayRemaining(openPettyDay))} remaining. Close the day (with all
            receipts) before a new top-up can be issued.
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

      {/* Issue + entry */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-xs font-bold text-[#18181B] flex flex-wrap items-center gap-2">
            <Wallet className="w-4 h-4 text-[#0D7A5F] shrink-0" />
            Daily Petty Cash{supervisorName ? ` — Supervisor: ${supervisorName}` : ""}
          </h3>
          <p className="text-[11px] text-[#71717A] mt-0.5">
            Issue the day&apos;s float, record every spend with its receipt, close the day, PM
            approves the statement and Accounts clear it. No receipt, no entry.
          </p>
        </div>
        <div className="p-4 grid grid-cols-1 lg:grid-cols-2 gap-5">
          <div>
            <h4 className="text-[11px] font-bold text-[#18181B] uppercase tracking-wider mb-2">
              Issue / Top Up
            </h4>
            {canPetty || canManageOrPm ? (
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <DateField
                    value={issueDate}
                    onChange={(e) => setIssueDate(e.target.value)}
                    className={inputCls}
                    aria-label="Issue date"
                  />
                  <input
                    type="number"
                    min="0"
                    value={issueAmount}
                    onChange={(e) => setIssueAmount(e.target.value)}
                    placeholder="Amount to issue"
                    className={inputCls}
                  />
                </div>
                <input
                  value={issueNotes}
                  onChange={(e) => setIssueNotes(e.target.value)}
                  placeholder="Notes (optional)"
                  className={inputCls}
                />
                <button
                  type="button"
                  onClick={handleIssue}
                  disabled={busy || Boolean(openPettyDay)}
                  className={btnPrimary}
                  title={openPettyDay ? "Close the open petty-cash day before issuing a top-up" : undefined}
                >
                  <ArrowDownCircle className="w-3.5 h-3.5" /> Issue Petty Cash
                </button>
                {openPettyDay && (
                  <p className="text-[11px] text-amber-700 font-semibold">
                    Blocked: close the open day first (see gate message above).
                  </p>
                )}
              </div>
            ) : (
              <p className="text-[11px] text-[#A1A1AA] italic">
                You need the &quot;Manage Project Petty Cash&quot; permission to issue petty cash.
              </p>
            )}
          </div>

          <div>
            <h4 className="text-[11px] font-bold text-[#18181B] uppercase tracking-wider mb-2">
              Record Daily Entry (receipt required)
            </h4>
            {openDays.length === 0 ? (
              <p className="text-[11px] text-[#A1A1AA] italic">
                No open day right now. Issue petty cash above — or if you spent from your own
                pocket, submit a claim below.
              </p>
            ) : canSpend ? (
              <div className="space-y-2">
                <select
                  value={entryDayId}
                  onChange={(e) => setEntryDayId(e.target.value)}
                  className={selectCls}
                  aria-label="Open day"
                >
                  {openDays.map((d) => (
                    <option key={d.id} value={d.id}>
                      {(d.mode || "petty") === "own_pocket" ? "Own pocket" : "Petty"} —{" "}
                      {d.date ? formatDate(d.date) : "open day"} (remaining{" "}
                      {formatCurrency(dayRemaining(d))})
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
                  <select value={entryBoqId} onChange={(e) => setEntryBoqId(e.target.value)} className={selectCls} aria-label="BOQ line">
                    <option value="">No BOQ line</option>
                    {boqItems.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.itemCode || "BOQ"} — {b.description || ""}
                      </option>
                    ))}
                  </select>
                </div>
                {receiptField(receiptUrl, setReceiptUrl, receiptName, setReceiptName, receiptInputRef)}
                <button type="button" onClick={handleAddEntry} disabled={busy} className={btnPrimary}>
                  <Plus className="w-3.5 h-3.5" /> Add Entry
                </button>
              </div>
            ) : (
              <p className="text-[11px] text-[#A1A1AA] italic">
                You need the &quot;Manage Project Petty Cash&quot; permission to record entries.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Own-pocket claim */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <Banknote className="w-4 h-4 text-purple-600" />
            Own-Pocket Claim
          </h3>
          <p className="text-[11px] text-[#71717A] mt-0.5">
            Spent your own money on site? Open an own-pocket day, add each spend with its receipt
            in the entry form above, close the day, then submit the claim — Accounts verify and
            pay it back to you.
          </p>
        </div>
        <div className="p-4">
          {canPetty || canManageOrPm ? (
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-40 max-w-full">
                <DateField
                  value={claimDate}
                  onChange={(e) => setClaimDate(e.target.value)}
                  className={inputCls}
                  aria-label="Own-pocket day date"
                />
              </div>
              <button type="button" onClick={handleOpenOwnPocketDay} disabled={busy} className={btnPrimary}>
                <Plus className="w-3.5 h-3.5" /> Open Own-Pocket Day
              </button>
              <span className="text-[11px] text-[#71717A]">
                Steps: open day → add entries with receipts → close day → submit claim → Accounts pay.
              </span>
            </div>
          ) : (
            <p className="text-[11px] text-[#A1A1AA] italic">
              You need the &quot;Manage Project Petty Cash&quot; permission to open an own-pocket day.
            </p>
          )}
        </div>
      </div>

      {/* Day statements */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-xs font-bold text-[#18181B]">Daily Statements & Claims</h3>
          <button type="button" onClick={load} disabled={loading} className={btnGhost}>
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>
        <div className="p-4 space-y-3">
          {sortedDays.length === 0 ? (
            <p className="text-xs text-[#71717A] italic">
              No petty-cash days yet. Issue the first day&apos;s float above.
            </p>
          ) : (
            sortedDays.map(renderDay)
          )}
        </div>
      </div>
    </div>
  );
}

