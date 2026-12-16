"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import PageHeader from "@/components/layout/PageHeader";
import { ArrowRightLeft, Check, Plus, RefreshCw, Send, X } from "lucide-react";
import { formatCurrency } from "@/lib/utils";
import { pktParts } from "@/lib/pktTime";

/**
 * Inter-branch cash transfers (multi-branch slice 11).
 * Request -> approve per the branch_transfer_approval config -> post.
 * The API decides which actions each row offers (transfer.actions); this
 * page never re-derives authorisation.
 */

interface BranchOption {
  id: string;
  code: string;
  name: string;
  isMain: boolean;
}
interface AccountOption {
  id: string;
  code: string;
  name: string;
  branchId: string | null;
  balance: number | null;
}
interface Transfer {
  id: string;
  transferNo: string;
  status: string;
  amount: number | null;
  fromBranch: BranchOption;
  toBranch: BranchOption;
  fromAccount: { id: string; code: string; name: string } | null;
  toAccount: { id: string; code: string; name: string } | null;
  requestedBy: { id: string; name: string } | null;
  approvedBy: { id: string; name: string } | null;
  notes: string | null;
  createdAt: string;
  approvalSide: "sending" | "receiving" | "super";
  actions: {
    submit: boolean;
    approve: boolean;
    reject: boolean;
    cancel: boolean;
    post: boolean;
  };
}

const STATUS_FILTERS: { key: string; label: string }[] = [
  { key: "", label: "All" },
  { key: "pending_approval", label: "Pending approval" },
  { key: "approved", label: "Approved" },
  { key: "received", label: "Posted" },
  { key: "draft", label: "Drafts" },
  { key: "rejected", label: "Rejected" },
  { key: "cancelled", label: "Cancelled" },
];

const STATUS_LABEL: Record<string, string> = {
  draft: "Draft",
  pending_approval: "Pending approval",
  approved: "Approved",
  in_transit: "In transit",
  partially_received: "Partially received",
  received: "Posted",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

const STATUS_CLASS: Record<string, string> = {
  draft: "bg-slate-100 text-slate-700",
  pending_approval: "bg-amber-100 text-amber-800",
  approved: "bg-sky-100 text-sky-800",
  received: "bg-emerald-100 text-emerald-800",
  rejected: "bg-rose-100 text-rose-800",
  cancelled: "bg-slate-100 text-slate-500",
};

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** DD/MM/YYYY in Pakistan time. */
function pktDate(iso: string) {
  const { year, month, day } = pktParts(new Date(iso));
  return `${String(day).padStart(2, "0")}/${String(month + 1).padStart(2, "0")}/${year}`;
}

function approvalText(config: { mode: string; limit: number } | null) {
  if (!config) return "";
  switch (config.mode) {
    case "sending_admin":
      return "Approval: sending branch admin approves every cash transfer.";
    case "receiving_admin":
      return "Approval: receiving branch admin approves every cash transfer.";
    case "super_admin":
      return "Approval: super admin approves every cash transfer.";
    default:
      return `Approval: sending branch admin up to ${formatCurrency(config.limit)}, super admin above that.`;
  }
}

export default function BranchCashTransfersPage() {
  const [status, setStatus] = useState("");
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [branches, setBranches] = useState<BranchOption[]>([]);
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [config, setConfig] = useState<{ mode: string; limit: number } | null>(null);
  const [actor, setActor] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showForm, setShowForm] = useState(false);

  const [fromBranchId, setFromBranchId] = useState("");
  const [toBranchId, setToBranchId] = useState("");
  const [fromAccountId, setFromAccountId] = useState("");
  const [toAccountId, setToAccountId] = useState("");
  const [amount, setAmount] = useState("");
  const [notes, setNotes] = useState("");
  // One idempotency key per form session: a double click or retry of the
  // same request replays instead of creating a second transfer.
  const createKey = useRef<string>(newKey());

  const load = useCallback(async (statusFilter: string) => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(
        `/api/branch-transfers/cash${statusFilter ? `?status=${statusFilter}` : ""}`,
        { cache: "no-store" }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to load cash transfers");
      setTransfers(json.transfers || []);
      setBranches(json.branches || []);
      setAccounts(json.accounts || []);
      setConfig(json.approvalConfig || null);
      setActor(json.actor || null);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(status);
  }, [load, status]);

  const fromBranches = useMemo(
    () =>
      actor?.isSuperAdmin
        ? branches
        : branches.filter((b) => (actor?.allowedBranchIds || []).includes(b.id)),
    [branches, actor]
  );
  const fromAccounts = accounts.filter((a) => a.branchId === fromBranchId);
  const toAccounts = accounts.filter((a) => a.branchId === toBranchId);
  const fromAccount = accounts.find((a) => a.id === fromAccountId);
  const amountNum = Number(amount);
  const overBalance =
    fromAccount?.balance != null &&
    Number.isFinite(amountNum) &&
    amountNum > fromAccount.balance;

  async function postAction(body: any, idempotencyKey: string) {
    const res = await fetch("/api/branch-transfers/cash", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || "Action failed");
    return json;
  }

  async function create(draft: boolean) {
    setBusy("create");
    setError("");
    setNotice("");
    try {
      const json = await postAction(
        {
          action: "create",
          fromBranchId,
          toBranchId,
          fromAccountId,
          toAccountId,
          amount: amountNum,
          notes,
          draft,
        },
        createKey.current
      );
      createKey.current = newKey();
      setNotice(
        draft
          ? `Draft ${json.transfer.transferNo} saved.`
          : `Transfer ${json.transfer.transferNo} requested and waiting for approval.`
      );
      setShowForm(false);
      setAmount("");
      setNotes("");
      await load(status);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }

  async function rowAction(t: Transfer, action: string) {
    let reason: string | undefined;
    if (action === "reject" || action === "cancel") {
      const entered = window.prompt(
        `Reason for ${action === "reject" ? "rejecting" : "cancelling"} ${t.transferNo} (optional):`
      );
      if (entered === null) return;
      reason = entered;
    }
    if (
      action === "post" &&
      !window.confirm(
        `Post ${t.transferNo}? ${formatCurrency(t.amount)} will move from ${t.fromBranch.name} to ${t.toBranch.name} immediately and cannot be undone here.`
      )
    ) {
      return;
    }
    setBusy(`${action}:${t.id}`);
    setError("");
    setNotice("");
    try {
      const json = await postAction(
        { action, id: t.id, reason },
        `${action}:${t.id}:${t.status}`
      );
      setNotice(
        action === "post"
          ? `${t.transferNo} posted. It now appears in both branches' cashbooks under ${t.transferNo}.`
          : `${t.transferNo} is now ${STATUS_LABEL[json.transfer.status] || json.transfer.status}.`
      );
      await load(status);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }

  const selectClass =
    "block w-full h-9 px-2 border border-[#E4E4E7] rounded-lg bg-white text-xs";
  const actionBtn =
    "h-7 px-2.5 rounded-lg border text-[11px] font-bold inline-flex items-center gap-1 disabled:opacity-50";

  return (
    <div className="space-y-5">
      <PageHeader moduleName="Accounts" currentView="Branch Cash Transfers" />
      <div className="bg-white border border-[#E4E4E7] rounded-xl p-4 flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2 mr-auto">
          <ArrowRightLeft className="w-5 h-5 text-[#0D7A5F]" />
          <div>
            <h1 className="text-sm font-bold">Branch cash transfers</h1>
            <p className="text-xs text-[#71717A]">
              Move cash or bank money between branches. {approvalText(config)}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => load(status)}
          disabled={loading}
          className="h-8 px-3 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh
        </button>
        {actor?.canPost && (
          <button
            type="button"
            onClick={() => setShowForm((v) => !v)}
            className="h-8 px-3 rounded-lg bg-[#0D7A5F] text-white text-xs font-bold inline-flex items-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" /> New transfer
          </button>
        )}
      </div>

      {error && (
        <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-900">
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-900">
          {notice}
        </div>
      )}

      {showForm && (
        <div className="bg-white border border-[#E4E4E7] rounded-xl p-4 space-y-3">
          <h2 className="text-xs font-bold uppercase text-[#71717A]">Request a cash transfer</h2>
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <label className="text-xs">
              From branch
              <select
                value={fromBranchId}
                onChange={(e) => {
                  setFromBranchId(e.target.value);
                  setFromAccountId("");
                  if (e.target.value === toBranchId) setToBranchId("");
                }}
                className={selectClass}
              >
                <option value="">Choose branch</option>
                {fromBranches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.code})
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs">
              From cash / bank account
              <select
                value={fromAccountId}
                onChange={(e) => setFromAccountId(e.target.value)}
                className={selectClass}
                disabled={!fromBranchId}
              >
                <option value="">Choose account</option>
                {fromAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} {a.name}
                    {a.balance != null ? ` (${formatCurrency(a.balance)})` : ""}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs">
              To branch
              <select
                value={toBranchId}
                onChange={(e) => {
                  setToBranchId(e.target.value);
                  setToAccountId("");
                }}
                className={selectClass}
              >
                <option value="">Choose branch</option>
                {branches
                  .filter((b) => b.id !== fromBranchId)
                  .map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.code})
                    </option>
                  ))}
              </select>
            </label>
            <label className="text-xs">
              To cash / bank account
              <select
                value={toAccountId}
                onChange={(e) => setToAccountId(e.target.value)}
                className={selectClass}
                disabled={!toBranchId}
              >
                <option value="">Choose account</option>
                {toAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs">
              Amount (PKR)
              <input
                type="number"
                min="0"
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className={selectClass}
                placeholder="0.00"
              />
            </label>
            <label className="text-xs sm:col-span-2 lg:col-span-3">
              Notes
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className={selectClass}
                placeholder="Why is this money moving?"
              />
            </label>
          </div>
          {overBalance && (
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2">
              This is more than the sending account balance (
              {formatCurrency(fromAccount?.balance)}). The request can still be
              approved, but posting will be blocked until the account has
              enough money.
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy === "create" || !fromAccountId || !toAccountId || !(amountNum > 0)}
              onClick={() => create(false)}
              className="h-8 px-3 rounded-lg bg-[#0D7A5F] text-white text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" /> Request approval
            </button>
            <button
              type="button"
              disabled={busy === "create" || !fromAccountId || !toAccountId || !(amountNum > 0)}
              onClick={() => create(true)}
              className="h-8 px-3 rounded-lg border text-xs font-semibold disabled:opacity-50"
            >
              Save draft
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap gap-1.5">
        {STATUS_FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            onClick={() => setStatus(f.key)}
            className={`h-7 px-3 rounded-full text-[11px] font-bold border ${
              status === f.key
                ? "bg-[#0D7A5F] text-white border-[#0D7A5F]"
                : "bg-white text-[#52525B]"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="bg-white border border-[#E4E4E7] rounded-xl overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-[#71717A] border-b">
              <th className="p-3 font-bold">Transfer</th>
              <th className="p-3 font-bold">From</th>
              <th className="p-3 font-bold">To</th>
              <th className="p-3 font-bold text-right">Amount</th>
              <th className="p-3 font-bold">Status</th>
              <th className="p-3 font-bold">Requested / approved by</th>
              <th className="p-3 font-bold text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {transfers.map((t) => (
              <tr key={t.id} className="border-b last:border-0 align-top">
                <td className="p-3">
                  <div className="font-bold font-mono">{t.transferNo}</div>
                  <div className="text-[#71717A]">{pktDate(t.createdAt)}</div>
                  {t.notes && (
                    <div className="text-[#71717A] whitespace-pre-line max-w-[220px]">
                      {t.notes}
                    </div>
                  )}
                </td>
                <td className="p-3">
                  <div className="font-semibold">
                    {t.fromBranch.name} ({t.fromBranch.code})
                  </div>
                  <div className="text-[#71717A]">
                    {t.fromAccount ? `${t.fromAccount.code} ${t.fromAccount.name}` : ""}
                  </div>
                </td>
                <td className="p-3">
                  <div className="font-semibold">
                    {t.toBranch.name} ({t.toBranch.code})
                  </div>
                  <div className="text-[#71717A]">
                    {t.toAccount ? `${t.toAccount.code} ${t.toAccount.name}` : ""}
                  </div>
                </td>
                <td className="p-3 text-right font-mono font-bold">
                  {formatCurrency(t.amount)}
                </td>
                <td className="p-3">
                  <span
                    className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                      STATUS_CLASS[t.status] || "bg-slate-100 text-slate-700"
                    }`}
                  >
                    {STATUS_LABEL[t.status] || t.status}
                  </span>
                  {t.status === "pending_approval" && (
                    <div className="text-[#71717A] mt-1">
                      {t.approvalSide === "super"
                        ? "Waiting for super admin"
                        : `Waiting for ${t.approvalSide} branch`}
                    </div>
                  )}
                </td>
                <td className="p-3">
                  <div>{t.requestedBy?.name || ""}</div>
                  {t.approvedBy && (
                    <div className="text-[#71717A]">
                      Approved by {t.approvedBy.name}
                    </div>
                  )}
                </td>
                <td className="p-3">
                  <div className="flex flex-wrap gap-1.5 justify-end">
                    {t.actions.submit && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => rowAction(t, "submit")}
                        className={actionBtn}
                      >
                        <Send className="w-3 h-3" /> Submit
                      </button>
                    )}
                    {t.actions.approve && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => rowAction(t, "approve")}
                        className={`${actionBtn} bg-emerald-600 text-white border-emerald-600`}
                      >
                        <Check className="w-3 h-3" /> Approve
                      </button>
                    )}
                    {t.actions.post && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => rowAction(t, "post")}
                        className={`${actionBtn} bg-[#0D7A5F] text-white border-[#0D7A5F]`}
                      >
                        Post transfer
                      </button>
                    )}
                    {t.actions.reject && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => rowAction(t, "reject")}
                        className={`${actionBtn} text-rose-700 border-rose-200`}
                      >
                        <X className="w-3 h-3" /> Reject
                      </button>
                    )}
                    {t.actions.cancel && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => rowAction(t, "cancel")}
                        className={actionBtn}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {!loading && transfers.length === 0 && (
              <tr>
                <td colSpan={7} className="p-6 text-center text-[#71717A]">
                  No cash transfers here yet.
                  {actor?.canPost
                    ? " Use New transfer to request one."
                    : ""}
                </td>
              </tr>
            )}
            {loading && (
              <tr>
                <td colSpan={7} className="p-6 text-center text-[#71717A]">
                  Loading...
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
