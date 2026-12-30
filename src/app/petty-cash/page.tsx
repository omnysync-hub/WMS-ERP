"use client";

/**
 * Petty Cash (module 07): request -> AM/PM approve -> accountant release ->
 * daily entries/slips -> statement -> AM/PM approve -> accountant clear.
 * A new request is blocked server-side until the previous one is cleared.
 * Buttons are shown by status/role for usability; every gate is re-checked
 * in PettyCashService.
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import PageHeader from "@/components/layout/PageHeader";
import DateField from "@/components/ui/DateField";
import { useRole } from "@/contexts/RoleContext";
import { formatCurrency } from "@/lib/utils";
import { STATUS_LABELS, PETTY_HEADS, type PettyStatus } from "@/lib/petty/pettyCash";
import { Banknote, CheckCircle2, Clock, Printer, RefreshCw, Wallet, XCircle } from "lucide-react";

type Req = any;

async function api(path: string, init?: RequestInit) {
  const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...init });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
const post = (body: any) => api("/api/petty-cash", { method: "POST", body: JSON.stringify(body) });
const idem = () => (crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

const inputCls = "w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500";
const btn = "rounded-lg px-3 py-1.5 text-sm font-medium disabled:opacity-50";
const btnPrimary = `${btn} bg-emerald-600 text-white hover:bg-emerald-700`;
const btnGhost = `${btn} border border-slate-300 hover:bg-slate-50`;
const btnDanger = `${btn} border border-red-300 text-red-700 hover:bg-red-50`;

export default function PettyCashPage() {
  const { activeRole } = useRole();
  const role = String(activeRole || "").toLowerCase();
  const isAccountant = ["accountant", "head_accounts", "admin"].includes(role);
  const isApproverRole = ["manager", "admin"].includes(role);

  const [scope, setScope] = useState<"mine" | "approvals" | "accounts" | "daily">("mine");
  const [requests, setRequests] = useState<Req[]>([]);
  const [projects, setProjects] = useState<any[]>([]);
  const [detail, setDetail] = useState<Req | null>(null);
  const [daily, setDaily] = useState<any | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const [purpose, setPurpose] = useState("");
  const [amount, setAmount] = useState("");
  const [projectId, setProjectId] = useState("");
  const [entry, setEntry] = useState({ title: "", amount: "", head: "petty_cash", category: "", expenseDate: "", receiptUrl: "" });
  const [returned, setReturned] = useState("");
  const [topup, setTopup] = useState({ amount: "", sourceAccountCode: "11101" });
  const [counted, setCounted] = useState("");
  const [varianceNote, setVarianceNote] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      if (scope === "daily") {
        setDaily(await api("/api/petty-cash?daily="));
      } else {
        const data = await api(`/api/petty-cash?scope=${scope}`);
        setRequests(data.requests || []);
      }
    } catch (e: any) {
      setError(e.message);
    }
  }, [scope]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    api("/api/projects")
      .then((d) => setProjects(Array.isArray(d) ? d : d.projects || []))
      .catch(() => setProjects([]));
  }, []);

  const openDetail = async (id: string) => {
    setError("");
    try {
      const d = await api(`/api/petty-cash?id=${id}`);
      setDetail(d);
      setReturned(String(Math.max(0, (d.releasedAmount || 0) - (d.spentAmount || 0))));
    } catch (e: any) { setError(e.message); }
  };

  const act = async (body: any, okMsg: string) => {
    setBusy(true); setError(""); setNotice("");
    try {
      const r = await post({ idempotencyKey: idem(), ...body });
      setNotice(okMsg);
      await load();
      if (r?.id) await openDetail(r.id);
      else if (detail?.id) await openDetail(detail.id);
      return r;
    } catch (e: any) {
      setError(e.message);
    } finally { setBusy(false); }
  };

  const printSlip = async (id: string) => {
    try {
      const s = await api(`/api/petty-cash?slip=${id}`);
      const rows = (s.entries || []).map((e: any) =>
        `<tr><td>${e.expenseDate}</td><td>${e.title}</td><td>${e.head}${e.category ? " / " + e.category : ""}</td><td style="text-align:right">PKR ${Number(e.amount).toLocaleString()}</td></tr>`).join("");
      const w = window.open("", "_blank");
      if (!w) return;
      w.document.write(`<html><head><title>Petty Cash Slip ${s.slipNumber}</title>
        <style>body{font-family:Arial,sans-serif;padding:32px;color:#111}table{width:100%;border-collapse:collapse;margin:16px 0}td,th{border:1px solid #ccc;padding:6px 8px;font-size:13px}.sig{display:flex;gap:24px;margin-top:48px}.sig div{flex:1;border-top:1px solid #111;padding-top:6px;font-size:12px}</style></head><body>
        <h2>Work Man Services — Petty Cash Slip ${s.slipNumber}</h2>
        <p>Status: <b>${s.status}</b> &nbsp; Date (PKT): ${s.businessDate}<br/>
        Project: ${s.project}<br/>Requested by: ${s.requester}<br/>Purpose: ${s.purpose}</p>
        <p>Requested: PKR ${Number(s.requestedAmount).toLocaleString()} &nbsp; Approved: ${s.approvedAmount ? "PKR " + Number(s.approvedAmount).toLocaleString() : "—"} ${s.approvedBy ? "by " + s.approvedBy : ""}<br/>
        Released: PKR ${Number(s.releasedAmount || 0).toLocaleString()} ${s.releasedBy ? "by " + s.releasedBy : ""} &nbsp;
        Spent: PKR ${Number(s.spentAmount || 0).toLocaleString()} &nbsp; Returned: PKR ${Number(s.returnedAmount || 0).toLocaleString()}
        ${s.shortfallAmount ? `<br/>Shortfall owed: PKR ${Number(s.shortfallAmount).toLocaleString()}` : ""}
        ${s.excessAmount ? `<br/>Excess payable to holder: PKR ${Number(s.excessAmount).toLocaleString()}` : ""}</p>
        ${rows ? `<table><tr><th>Date</th><th>Entry</th><th>Head</th><th>Amount</th></tr>${rows}</table>` : ""}
        <div class="sig">${s.signatories.map((x: string) => `<div>${x}</div>`).join("")}</div>
        <script>window.print()</script></body></html>`);
      w.document.close();
    } catch (e: any) { setError(e.message); }
  };

  const onReceipt = (f: File | null) => {
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => setEntry((s) => ({ ...s, receiptUrl: String(reader.result || "") }));
    reader.readAsDataURL(f);
  };

  const tabs = useMemo(() => [
    { id: "mine" as const, label: "My petty cash" },
    { id: "approvals" as const, label: "AM/PM approvals" },
    ...(isAccountant ? [{ id: "accounts" as const, label: "Accounts release / clear" }] : []),
    { id: "daily" as const, label: "Daily balance sheet" },
  ], [isAccountant]);

  const statusBadge = (s: string) => (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${
      s === "cleared" ? "bg-emerald-100 text-emerald-800" :
      ["rejected", "cancelled"].includes(s) ? "bg-red-100 text-red-800" :
      ["partially_cleared", "claim_payable"].includes(s) ? "bg-amber-100 text-amber-800" :
      "bg-sky-100 text-sky-800"}`}>
      {s === "cleared" ? <CheckCircle2 size={12} /> : ["rejected", "cancelled"].includes(s) ? <XCircle size={12} /> : <Clock size={12} />}
      {STATUS_LABELS[s as PettyStatus] || s}
    </span>
  );

  return (
    <div className="p-4 md:p-6 space-y-4">
      <PageHeader title="Petty Cash" subtitle="Request → AM/PM approve → accountant release → daily entries & slips → clear. New request only after the previous is cleared." />
      {error && <div className="rounded-lg bg-red-50 border border-red-200 text-red-800 px-4 py-3 text-sm">{error}</div>}
      {notice && <div className="rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 px-4 py-3 text-sm">{notice}</div>}

      <div className="flex flex-wrap gap-2">
        {tabs.map((t) => (
          <button key={t.id} onClick={() => setScope(t.id)} className={scope === t.id ? btnPrimary : btnGhost}>{t.label}</button>
        ))}
        <button onClick={load} className={btnGhost}><RefreshCw size={14} className="inline mr-1" />Refresh</button>
      </div>

      {scope === "mine" && (
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h3 className="font-semibold mb-3 flex items-center gap-2"><Wallet size={16} /> New petty cash request</h3>
          <div className="grid md:grid-cols-4 gap-3">
            <input className={inputCls} placeholder="Purpose (e.g. site material, transport)" value={purpose} onChange={(e) => setPurpose(e.target.value)} />
            <input className={inputCls} type="number" min="1" placeholder="Amount (PKR)" value={amount} onChange={(e) => setAmount(e.target.value)} />
            <select className={inputCls} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              <option value="">Office float (no project)</option>
              {projects.map((p: any) => <option key={p.id} value={p.id}>{p.projectNumber} — {p.name}</option>)}
            </select>
            <button disabled={busy} className={btnPrimary}
              onClick={async () => { const r = await act({ action: "create", purpose, amount: Number(amount), projectId: projectId || undefined }, "Request created. It now waits for AM/PM approval."); if (r) { setPurpose(""); setAmount(""); } }}>
              Request petty cash
            </button>
          </div>
          <p className="text-xs text-slate-500 mt-2">One open request per person and per project. If your previous slip is not cleared yet, this will be refused with its slip number.</p>
        </div>
      )}

      {scope !== "daily" && (
        <div className="rounded-xl border border-slate-200 bg-white overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-slate-500 border-b">
              <th className="p-3">Slip</th><th className="p-3">Requester</th><th className="p-3">Purpose</th>
              <th className="p-3 text-right">Requested</th><th className="p-3 text-right">Released</th>
              <th className="p-3 text-right">Spent</th><th className="p-3">Status</th><th className="p-3"></th>
            </tr></thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id} className="border-b hover:bg-slate-50">
                  <td className="p-3 font-medium">{r.slipNumber}</td>
                  <td className="p-3">{r.requesterName}</td>
                  <td className="p-3">{r.purpose}</td>
                  <td className="p-3 text-right">{formatCurrency(r.requestedAmount)}</td>
                  <td className="p-3 text-right">{formatCurrency(r.releasedAmount)}</td>
                  <td className="p-3 text-right">{formatCurrency(r.spentAmount)}</td>
                  <td className="p-3">{statusBadge(r.status)}</td>
                  <td className="p-3 whitespace-nowrap">
                    <button className={btnGhost} onClick={() => openDetail(r.id)}>Open</button>{" "}
                    <button className={btnGhost} onClick={() => printSlip(r.id)}><Printer size={14} className="inline" /></button>
                  </td>
                </tr>
              ))}
              {!requests.length && <tr><td colSpan={8} className="p-4 text-slate-500">Nothing here.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {scope === "daily" && daily && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-4">
          <h3 className="font-semibold flex items-center gap-2"><Banknote size={16} /> Daily petty balance — {daily.date} (PKT) · {daily.slipNumber}</h3>
          <div className="grid md:grid-cols-4 gap-3 text-sm">
            {[
              ["Opening (book)", daily.opening], ["Top-ups", daily.topups], ["Releases", -daily.releases],
              ["Returns / settlements", daily.returns], ["Excess claims paid", -daily.excessPaid],
              ["Other drawer movements", daily.otherNet], ["Closing (book)", daily.closing],
              ["Float balance now (GL 11102)", daily.floatBalanceNow],
            ].map(([label, v]: any) => (
              <div key={label} className="rounded-lg bg-slate-50 p-3">
                <div className="text-slate-500 text-xs">{label}</div>
                <div className="font-semibold">{formatCurrency(v)}</div>
              </div>
            ))}
          </div>
          {daily.close ? (
            <p className="text-sm">Closed by {daily.close.closedBy}. Counted {formatCurrency(daily.close.countedCash)}, variance {formatCurrency(daily.close.variance)}.{daily.close.notes ? ` Note: ${daily.close.notes}` : ""}</p>
          ) : isAccountant && (
            <div className="grid md:grid-cols-3 gap-3">
              <input className={inputCls} type="number" min="0" placeholder="Counted cash in drawer (PKR)" value={counted} onChange={(e) => setCounted(e.target.value)} />
              <input className={inputCls} placeholder="Variance note (required if counted ≠ book)" value={varianceNote} onChange={(e) => setVarianceNote(e.target.value)} />
              <button disabled={busy} className={btnPrimary}
                onClick={async () => { await act({ action: "close_daily", countedCash: Number(counted), notes: varianceNote }, "Daily petty sheet closed and locked."); setDaily(await api("/api/petty-cash?daily=").catch(() => daily)); }}>
                Close &amp; lock today&apos;s sheet
              </button>
            </div>
          )}
          {isAccountant && (
            <div className="border-t pt-4">
              <h4 className="font-medium mb-2">Top up float (11102)</h4>
              <div className="grid md:grid-cols-3 gap-3">
                <input className={inputCls} type="number" min="1" placeholder="Amount (PKR)" value={topup.amount} onChange={(e) => setTopup({ ...topup, amount: e.target.value })} />
                <select className={inputCls} value={topup.sourceAccountCode} onChange={(e) => setTopup({ ...topup, sourceAccountCode: e.target.value })}>
                  <option value="11101">11101 Cash on Hand / Main Drawer</option>
                  <option value="11103">11103 Operating Bank</option>
                  <option value="11104">11104 Mobile Wallet</option>
                </select>
                <button disabled={busy} className={btnPrimary}
                  onClick={async () => { await act({ action: "topup", amount: Number(topup.amount), sourceAccountCode: topup.sourceAccountCode }, "Float topped up."); setDaily(await api("/api/petty-cash?daily=").catch(() => daily)); }}>
                  Top up
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {detail && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="font-semibold">{detail.slipNumber}</h3>
            {statusBadge(detail.status)}
            <span className="text-sm text-slate-500">
              {detail.project ? `${detail.project.projectNumber} — ${detail.project.name}` : "Office float"} · {detail.requesterName} · {detail.purpose}
            </span>
            <button className={btnGhost} onClick={() => printSlip(detail.id)}><Printer size={14} className="inline mr-1" />Print slip</button>
          </div>
          <div className="grid md:grid-cols-5 gap-3 text-sm">
            {[["Requested", detail.requestedAmount], ["Approved", detail.approvedAmount], ["Released", detail.releasedAmount],
              ["Spent", detail.spentAmount], ["Balance with holder", detail.balance]].map(([l, v]: any) => (
              <div key={l} className="rounded-lg bg-slate-50 p-3"><div className="text-slate-500 text-xs">{l}</div><div className="font-semibold">{v == null ? "—" : formatCurrency(v)}</div></div>
            ))}
          </div>
          {detail.shortfallAmount > 0 && <p className="text-sm text-amber-700">Shortfall still owed by holder: {formatCurrency(detail.shortfallAmount)} — new requests stay blocked until settled.</p>}
          {detail.excessAmount > 0 && <p className="text-sm text-amber-700">Excess spent by holder, payable by accounts: {formatCurrency(detail.excessAmount)}.</p>}

          <div>
            <h4 className="font-medium mb-2">Daily entries (receipt required)</h4>
            <table className="w-full text-sm">
              <tbody>
                {(detail.entries || []).map((e: any) => (
                  <tr key={e.id} className={`border-b ${e.status === "void" ? "opacity-50 line-through" : ""}`}>
                    <td className="p-2">{e.expenseDate}</td><td className="p-2">{e.title}</td>
                    <td className="p-2">{e.head}{e.category ? ` / ${e.category}` : ""}</td>
                    <td className="p-2 text-right">{formatCurrency(e.amount)}</td>
                    <td className="p-2">{e.receiptUrl && <a className="text-emerald-700 underline" href={e.receiptUrl} target="_blank" rel="noreferrer">Receipt</a>}</td>
                    <td className="p-2">{detail.status === "released" && e.status === "active" && (
                      <button className={btnDanger} disabled={busy}
                        onClick={() => { const reason = prompt("Void reason?"); if (reason) act({ action: "void_entry", requestId: detail.id, entryId: e.id, reason }, "Entry voided."); }}>Void</button>)}
                    </td>
                  </tr>
                ))}
                {!(detail.entries || []).length && <tr><td className="p-2 text-slate-500">No entries yet.</td></tr>}
              </tbody>
            </table>
          </div>

          {detail.status === "released" && (
            <div className="grid md:grid-cols-6 gap-3">
              <input className={inputCls} placeholder="Entry title" value={entry.title} onChange={(e) => setEntry({ ...entry, title: e.target.value })} />
              <input className={inputCls} type="number" min="1" placeholder="Amount" value={entry.amount} onChange={(e) => setEntry({ ...entry, amount: e.target.value })} />
              <select className={inputCls} value={entry.head} onChange={(e) => setEntry({ ...entry, head: e.target.value })}>
                {PETTY_HEADS.map((h) => <option key={h} value={h}>{h}</option>)}
              </select>
              <DateField className={inputCls} aria-label="Expense date" value={entry.expenseDate} onChange={(e) => setEntry({ ...entry, expenseDate: e.target.value })} />
              <input className={inputCls} type="file" accept="image/*" onChange={(e) => onReceipt(e.target.files?.[0] || null)} />
              <button disabled={busy} className={btnPrimary}
                onClick={async () => { const r = await act({ action: "add_entry", requestId: detail.id, title: entry.title, amount: Number(entry.amount), head: entry.head, category: entry.category || undefined, expenseDate: entry.expenseDate || undefined, receiptUrl: entry.receiptUrl }, "Entry added."); if (r) setEntry({ title: "", amount: "", head: "petty_cash", category: "", expenseDate: "", receiptUrl: "" }); }}>
                Add entry
              </button>
            </div>
          )}

          <div className="flex flex-wrap gap-2 border-t pt-4">
            {detail.status === "requested" && (
              <>
                <button disabled={busy} className={btnPrimary} onClick={() => act({ action: "approve", requestId: detail.id }, "Approved. Accounts can now release.")}>Approve (AM/PM)</button>
                <button disabled={busy} className={btnDanger} onClick={() => { const reason = prompt("Rejection reason?"); if (reason) act({ action: "reject", requestId: detail.id, reason }, "Rejected."); }}>Reject</button>
                <button disabled={busy} className={btnGhost} onClick={() => act({ action: "cancel", requestId: detail.id }, "Cancelled.")}>Cancel request</button>
              </>
            )}
            {detail.status === "approved" && isAccountant && (
              <button disabled={busy} className={btnPrimary} onClick={() => act({ action: "release", requestId: detail.id }, "Released. Holder can now add daily entries.")}>Release cash (Accountant)</button>
            )}
            {detail.status === "released" && (
              <button disabled={busy} className={btnPrimary} onClick={() => act({ action: "submit_statement", requestId: detail.id }, "Statement submitted for AM/PM approval.")}>Submit statement</button>
            )}
            {detail.status === "statement_submitted" && (
              <>
                <button disabled={busy} className={btnPrimary} onClick={() => act({ action: "approve_statement", requestId: detail.id }, "Statement approved. Accounts can clear.")}>Approve statement (AM/PM)</button>
                <button disabled={busy} className={btnGhost} onClick={() => act({ action: "reopen_statement", requestId: detail.id, reason: prompt("What needs fixing?") || "" }, "Sent back to holder.")}>Send back</button>
              </>
            )}
            {detail.status === "statement_approved" && isAccountant && (
              <span className="flex items-center gap-2">
                <input className={`${inputCls} w-44`} type="number" min="0" placeholder="Cash returned" value={returned} onChange={(e) => setReturned(e.target.value)} />
                <button disabled={busy} className={btnPrimary} onClick={() => act({ action: "clear", requestId: detail.id, returnedAmount: Number(returned) }, "Cleared. Holder may now raise a new request.")}>Clear (Accountant)</button>
              </span>
            )}
            {detail.status === "partially_cleared" && isAccountant && (
              <button disabled={busy} className={btnPrimary} onClick={() => act({ action: "settle_shortfall", requestId: detail.id }, "Shortfall settled.")}>Record shortfall settlement</button>
            )}
            {detail.status === "claim_payable" && isAccountant && (
              <button disabled={busy} className={btnPrimary} onClick={() => act({ action: "pay_excess", requestId: detail.id }, "Excess claim paid. Slip cleared.")}>Pay excess claim</button>
            )}
            {(isApproverRole || isAccountant) && detail.status === "approved" && !isAccountant && (
              <span className="text-sm text-slate-500">Waiting for accountant release.</span>
            )}
          </div>

          <div>
            <h4 className="font-medium mb-2">History</h4>
            <ul className="text-sm text-slate-600 space-y-1">
              {(detail.events || []).map((e: any) => (
                <li key={e.id}>{new Date(e.createdAt).toLocaleString("en-PK", { timeZone: "Asia/Karachi" })} — <b>{e.action}</b> by {e.actorName} ({e.actorRole}){e.amount != null ? ` · ${formatCurrency(e.amount)}` : ""}{e.notes ? ` · ${e.notes}` : ""}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
