"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRole } from "@/contexts/RoleContext";
import { formatCurrency, formatDateTime } from "@/lib/utils";
import { pktDateString } from "@/lib/pktTime";
import toast from "@/lib/toast";
import AccountSelect from "@/components/accounts/AccountSelect";

/**
 * Temporary Vouchers (client role spec, restored QA 2026-12-14):
 * the cashier creates a voucher that has NO effect on the books; an
 * auditor (or accountant/manager) reviews the queue and posts it into
 * the live journal, or rejects it with a reason. API: GET
 * /api/accounts?view=vouchers, POST actions create_voucher /
 * post_voucher / reject_voucher (accounts.vouchers /
 * accounts.post_voucher permissions enforced server-side).
 */
type VoucherLine = { accountCode: string; debit: string; credit: string };

export default function TemporaryVouchersTab() {
  const { hasPermission } = useRole();
  const canCreate = hasPermission("accounts.vouchers");
  const canPost = hasPermission("accounts.post_voucher");
  const [vouchers, setVouchers] = useState<any[]>([]);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [statusFilter, setStatusFilter] = useState("pending_approval");
  const [busy, setBusy] = useState(false);
  // One idempotency key per create-form / per voucher action: a double
  // click or lost-response retry replays instead of double-creating.
  const createKeyRef = useRef(crypto.randomUUID());
  const actionKeysRef = useRef<Record<string, string>>({});
  const [memo, setMemo] = useState("");
  const [date, setDate] = useState(pktDateString());
  const [lines, setLines] = useState<VoucherLine[]>([
    { accountCode: "", debit: "", credit: "" },
    { accountCode: "", debit: "", credit: "" },
  ]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const [vRes, cRes] = await Promise.all([
        fetch(`/api/accounts?view=vouchers&status=${statusFilter}`),
        fetch("/api/accounts?view=chart"),
      ]);
      const vJson = await vRes.json().catch(() => ({}));
      if (!vRes.ok) throw new Error(vJson.error || "Failed to load temporary vouchers");
      setVouchers(Array.isArray(vJson.vouchers) ? vJson.vouchers : []);
      const cJson = await cRes.json().catch(() => ({}));
      if (!cRes.ok) throw new Error(cJson.error || "Failed to load the chart of accounts");
      // view=chart returns an object {tree, flat, rawAccounts} — reading it
      // as an array left this dropdown permanently empty (P0, 2026-12-15).
      // Leaf + active + non-control only: group/control accounts are
      // rejected by the API on submit.
      const raw = Array.isArray(cJson.rawAccounts) ? cJson.rawAccounts : [];
      setAccounts(raw.filter((a: any) => a.level >= 4 && a.isActive !== false && !a.isControl));
    } catch (e: any) {
      setLoadError(e.message || "Failed to load temporary vouchers");
      toast.error(e.message || "Failed to load temporary vouchers");
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const totalDebit = lines.reduce((s, l) => s + (Number(l.debit) || 0), 0);
  const totalCredit = lines.reduce((s, l) => s + (Number(l.credit) || 0), 0);
  const balanced = totalDebit > 0 && Math.abs(totalDebit - totalCredit) < 0.005;

  async function act(body: Record<string, unknown>, success: string, idempotencyKey?: string) {
    setBusy(true);
    try {
      const res = await fetch("/api/accounts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Request failed");
      toast.success(success);
      await load();
      return true;
    } catch (e: any) {
      toast.error(e.message || "Request failed");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function createVoucher() {
    if (!memo.trim()) return toast.warning("Enter a memo for the voucher.");
    if (!balanced) return toast.warning("Voucher must balance: total debit must equal total credit.");
    const ok = await act(
      {
        action: "create_voucher",
        memo: memo.trim(),
        date,
        lines: lines
          .filter((l) => l.accountCode && (Number(l.debit) > 0 || Number(l.credit) > 0))
          .map((l) => ({
            accountCode: l.accountCode,
            debit: Number(l.debit) || 0,
            credit: Number(l.credit) || 0,
          })),
      },
      "Temporary voucher created — awaiting auditor post.",
      createKeyRef.current
    );
    if (ok) {
      createKeyRef.current = crypto.randomUUID();
      setMemo("");
      setLines([
        { accountCode: "", debit: "", credit: "" },
        { accountCode: "", debit: "", credit: "" },
      ]);
    }
  }

  const inputCls =
    "w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2 text-xs text-zinc-900 outline-none focus:border-emerald-600";

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-zinc-200 bg-white p-5">
        <h3 className="text-sm font-bold text-zinc-900">Temporary Vouchers</h3>
        <p className="mt-1 text-xs text-zinc-500">
          Cashier creates a temporary voucher (no effect on the books yet); an auditor,
          accountant or manager posts it into the live journal or rejects it with a reason.
        </p>
      </div>

      {loadError && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 flex items-center justify-between gap-3 flex-wrap">
          <p className="text-xs font-semibold text-rose-800">Could not load: {loadError}</p>
          <button type="button" onClick={() => void load()}
            className="rounded-lg bg-rose-700 px-3 py-1.5 text-xs font-bold text-white">
            Retry
          </button>
        </div>
      )}

      {canCreate && (
        <div className="rounded-2xl border border-zinc-200 bg-white p-5 space-y-3">
          <h4 className="text-xs font-bold uppercase tracking-wide text-zinc-700">New Temporary Voucher</h4>
          <div className="grid gap-3 md:grid-cols-[1fr_180px]">
            <input className={inputCls} placeholder="Memo (e.g. Office expense — stationery)" value={memo} onChange={(e) => setMemo(e.target.value)} />
            <input className={inputCls} type="date" lang="en-GB" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          {lines.map((line, i) => (
            <div key={i} className="grid gap-3 md:grid-cols-[1fr_160px_160px_36px]">
              <AccountSelect
                options={accounts.map((a) => ({ value: a.code, label: `${a.code} — ${a.name}` }))}
                value={line.accountCode}
                onChange={(v) => setLines(lines.map((l, j) => (j === i ? { ...l, accountCode: v } : l)))}
                placeholder={accounts.length ? "Select account…" : loading ? "Loading accounts…" : "No posting accounts available"}
                className={inputCls}
              />
              <input className={inputCls} type="number" min="0" step="0.01" placeholder="Debit" value={line.debit}
                onChange={(e) => setLines(lines.map((l, j) => (j === i ? { ...l, debit: e.target.value } : l)))} />
              <input className={inputCls} type="number" min="0" step="0.01" placeholder="Credit" value={line.credit}
                onChange={(e) => setLines(lines.map((l, j) => (j === i ? { ...l, credit: e.target.value } : l)))} />
              <button
                type="button"
                className="rounded-lg border border-zinc-300 text-xs font-bold text-zinc-600 disabled:opacity-40"
                disabled={lines.length <= 2}
                onClick={() => setLines(lines.filter((_, j) => j !== i))}
              >
                ✕
              </button>
            </div>
          ))}
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <button type="button" className="text-xs font-bold text-emerald-700"
              onClick={() => setLines([...lines, { accountCode: "", debit: "", credit: "" }])}>
              + Add line
            </button>
            <span className={`text-xs font-semibold ${balanced ? "text-emerald-700" : "text-rose-600"}`}>
              Debit {formatCurrency(totalDebit)} · Credit {formatCurrency(totalCredit)}
              {balanced ? " · Balanced — ready to create" : totalDebit === 0 && totalCredit === 0 ? " · Enter debit and credit lines" : " · Not balanced yet"}
            </span>
            <button type="button" disabled={busy || !balanced} onClick={createVoucher}
              className="rounded-xl bg-emerald-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-40">
              Create Temporary Voucher
            </button>
          </div>
        </div>
      )}

      <div className="rounded-2xl border border-zinc-200 bg-white p-5">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <h4 className="text-xs font-bold uppercase tracking-wide text-zinc-700">
            {statusFilter === "pending_approval" ? "Awaiting Post" : statusFilter === "posted" ? "Posted" : statusFilter === "rejected" ? "Rejected" : "All Temporary Vouchers"} ({vouchers.length})
          </h4>
          <select className={inputCls + " w-auto"} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="pending_approval">Awaiting post</option>
            <option value="posted">Posted</option>
            <option value="rejected">Rejected</option>
            <option value="all">All</option>
          </select>
        </div>
        {vouchers.length >= 200 && (
          <p className="mt-1 text-[11px] text-amber-700">Showing the latest 200 — narrow with the status filter above; older posted vouchers appear in the account ledger (Chart of Accounts → account).</p>
        )}
        {loading ? (
          <p className="mt-3 text-xs text-zinc-500">Loading…</p>
        ) : loadError ? (
          <p className="mt-3 text-xs text-rose-700">Loading failed — use Retry above. This is not an empty queue.</p>
        ) : vouchers.length === 0 ? (
          <p className="mt-3 text-xs text-zinc-500">No temporary vouchers in this view.</p>
        ) : (
          <div className="mt-3 space-y-3">
            {vouchers.map((v) => {
              const total = (v.lines || []).reduce((s: number, l: any) => s + (Number(l.debit) || 0), 0);
              return (
                <div key={v.id} className="rounded-xl border border-zinc-200 p-4">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div>
                      <p className="text-sm font-bold text-zinc-900">
                        {v.voucherNumber ? <span className="font-mono">{v.voucherNumber} · </span> : null}{v.memo}
                        <span className={`ml-2 px-2 py-0.5 rounded-full text-[10px] font-bold border ${v.status === "posted" ? "bg-emerald-50 text-emerald-800 border-emerald-200" : v.status === "rejected" ? "bg-rose-50 text-rose-800 border-rose-200" : "bg-amber-50 text-amber-800 border-amber-200"}`}>
                          {v.status === "pending_approval" ? "Awaiting post" : v.status}
                        </span>
                      </p>
                      <p className="text-[11px] text-zinc-500">
                        Voucher date {formatDateTime(v.date)} · Created by {v.postedBy} · {formatDateTime(v.createdAt)} · {formatCurrency(total)}
                        {v.approvedBy ? ` · ${v.status === "rejected" ? "Rejected" : "Posted"} by ${v.approvedBy}` : ""}
                      </p>
                    </div>
                    {canPost && v.status === "pending_approval" && (
                      <div className="flex gap-2">
                        <button type="button" disabled={busy}
                          className="rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40"
                          onClick={() => {
                            const k = (actionKeysRef.current[`post:${v.id}`] ||= crypto.randomUUID());
                            void act({ action: "post_voucher", voucherId: v.id }, "Voucher posted to the live journal.", k);
                          }}>
                          Post
                        </button>
                        <button type="button" disabled={busy}
                          className="rounded-lg border border-rose-300 px-3 py-1.5 text-xs font-bold text-rose-700 disabled:opacity-40"
                          onClick={() => {
                            const reason = window.prompt("Reason for rejecting this voucher?");
                            if (reason?.trim()) {
                              const k = (actionKeysRef.current[`reject:${v.id}`] ||= crypto.randomUUID());
                              void act({ action: "reject_voucher", voucherId: v.id, reason: reason.trim() }, "Voucher rejected.", k);
                            }
                          }}>
                          Reject
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="mt-2 space-y-1">
                    {(v.lines || []).map((l: any) => (
                      <div key={l.id} className="flex justify-between text-xs text-zinc-600">
                        <span>{l.account?.code} — {l.account?.name}{l.partyType ? ` · party: ${l.partyType}` : ""}</span>
                        <span className="font-mono">
                          {Number(l.debit) > 0 ? `Dr ${formatCurrency(Number(l.debit))}` : `Cr ${formatCurrency(Number(l.credit))}`}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
