"use client";
import DateInput from "@/components/ui/DateInput";

import React, { useEffect, useState } from "react";
import { Loader2, Scale, AlertTriangle, CheckCircle2 } from "lucide-react";
import { formatCurrency, formatDateTime } from "@/lib/utils";

/**
 * Per-technician ledger (khata) — C6 Q2, decisions 2026-12-02.
 * Shared by the HRM employee detail page (roster) and the detailed
 * Technician Report. Read-only; data from
 * GET /api/technicians/[id]/ledger (TechnicianLedgerService).
 * Positive balance = the company owes the technician.
 */
export default function TechnicianLedgerView({ technicianId }: { technicianId: string }) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError("");
      try {
        const qs = new URLSearchParams();
        if (from) qs.set("from", from);
        if (to) qs.set("to", to);
        const res = await fetch(`/api/technicians/${technicianId}/ledger?${qs.toString()}`, {
          cache: "no-store",
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || "Could not load the ledger.");
        if (!cancelled) setData(body);
      } catch (err: any) {
        if (!cancelled) setError(err.message || "Could not load the ledger.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [technicianId, from, to]);

  const kindLabel: Record<string, string> = {
    claim: "Claim",
    instalment: "Instalment paid",
    cash_collected: "Cash collected",
    advance: "Advance",
    advance_recovered: "Advance recovered",
    hisaab_given: "Hisaab given",
    misplaced_report: "Misplaced report",
  };

  const t = data?.totals;
  const r = data?.reconciliation;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className="text-[11px] font-bold text-[#52525B] block mb-1 uppercase tracking-wide">From</label>
          <DateInput
            
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs focus:border-[#0D7A5F] focus:outline-none" />
        </div>
        <div>
          <label className="text-[11px] font-bold text-[#52525B] block mb-1 uppercase tracking-wide">To</label>
          <DateInput
            
            value={to}
            onChange={(e) => setTo(e.target.value)}
            className="bg-white p-2 rounded-lg border border-[#D4D4D8] text-xs focus:border-[#0D7A5F] focus:outline-none" />
        </div>
        {(from || to) && (
          <button
            type="button"
            onClick={() => {
              setFrom("");
              setTo("");
            }}
            className="text-xs font-semibold text-[#0D7A5F] hover:text-[#0A624C] pb-2"
          >
            Clear range (opening balance is carried into the range)
          </button>
        )}
      </div>

      {loading && (
        <div className="flex items-center gap-2 text-xs text-[#71717A] py-6">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading ledger…
        </div>
      )}
      {error && (
        <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-lg text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}

      {data && !loading && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="bg-[#F9FAFB] border border-[#E4E4E7] rounded-xl p-3">
              <p className="text-[11px] font-bold text-[#71717A] uppercase tracking-wide">Opening balance</p>
              <p className="font-mono font-bold text-sm mt-1">{formatCurrency(data.openingBalance)}</p>
            </div>
            <div className="bg-[#F9FAFB] border border-[#E4E4E7] rounded-xl p-3">
              <p className="text-[11px] font-bold text-[#71717A] uppercase tracking-wide">Closing balance</p>
              <p className="font-mono font-bold text-sm mt-1">{formatCurrency(data.closingBalance)}</p>
              <p className="text-[10px] text-[#71717A] mt-0.5">Positive = company owes the technician</p>
            </div>
            <div className="bg-[#F9FAFB] border border-[#E4E4E7] rounded-xl p-3">
              <p className="text-[11px] font-bold text-[#71717A] uppercase tracking-wide">Expenses — claimed / paid / remaining</p>
              <p className="font-mono font-bold text-[13px] mt-1">
                {formatCurrency(t.expenseClaimed)} / {formatCurrency(t.expensePaid)} / {formatCurrency(t.expenseRemaining)}
              </p>
            </div>
            <div className="bg-[#F9FAFB] border border-[#E4E4E7] rounded-xl p-3">
              <p className="text-[11px] font-bold text-[#71717A] uppercase tracking-wide">Commission — claimed / paid / remaining</p>
              <p className="font-mono font-bold text-[13px] mt-1">
                {formatCurrency(t.commissionClaimed)} / {formatCurrency(t.commissionPaid)} / {formatCurrency(t.commissionRemaining)}
              </p>
            </div>
          </div>

          <div className="overflow-x-auto border border-[#E4E4E7] rounded-xl">
            <table className="w-full text-xs text-left">
              <thead>
                <tr className="bg-[#F9FAFB] text-[#71717A] uppercase tracking-wide text-[10px]">
                  <th className="px-3 py-2 font-bold">Date</th>
                  <th className="px-3 py-2 font-bold">Entry</th>
                  <th className="px-3 py-2 font-bold">Job</th>
                  <th className="px-3 py-2 font-bold text-right">Amount</th>
                  <th className="px-3 py-2 font-bold text-right">Balance</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-t border-[#F4F4F5] text-[#71717A]">
                  <td className="px-3 py-2" colSpan={3}>Opening balance</td>
                  <td className="px-3 py-2"></td>
                  <td className="px-3 py-2 text-right font-mono">{formatCurrency(data.openingBalance)}</td>
                </tr>
                {data.lines.map((line: any) => (
                  <tr key={line.id} className="border-t border-[#F4F4F5]">
                    <td className="px-3 py-2 whitespace-nowrap">{formatDateTime(line.date)}</td>
                    <td className="px-3 py-2">
                      <span className="font-semibold">{kindLabel[line.kind] || line.kind}</span>
                      {line.isCommission && (
                        <span className="ml-1.5 text-[10px] font-bold bg-violet-50 text-violet-700 border border-violet-200 px-1.5 py-0.5 rounded">Commission</span>
                      )}
                      {line.category && <span className="text-[#71717A]"> · {line.category}</span>}
                      <span className="block text-[#71717A] mt-0.5">{line.description}</span>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">{line.jobNumber || "—"}</td>
                    <td className={`px-3 py-2 text-right font-mono ${line.amount > 0 ? "text-emerald-700" : line.amount < 0 ? "text-rose-700" : "text-[#71717A]"}`}>
                      {line.amount === 0 ? "—" : formatCurrency(line.amount)}
                    </td>
                    <td className="px-3 py-2 text-right font-mono font-semibold">{formatCurrency(line.runningBalance)}</td>
                  </tr>
                ))}
                {data.lines.length === 0 && (
                  <tr className="border-t border-[#F4F4F5]">
                    <td className="px-3 py-4 text-center text-[#71717A]" colSpan={5}>No ledger entries in this range.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* Reconciliation — the basis is stated, not hidden. */}
          <div className="bg-[#F9FAFB] border border-[#E4E4E7] rounded-xl p-4 text-xs space-y-1.5">
            <p className="font-bold flex items-center gap-1.5">
              <Scale className="w-4 h-4 text-[#0D7A5F]" /> Reconciliation
            </p>
            <p>
              Claims reconcile: total claimed {formatCurrency(t.totalClaimed)} = paid {formatCurrency(t.totalPaid)} +
              remaining {formatCurrency(t.totalRemaining)}.
            </p>
            <p>
              Carried-forward (accrued) claims still unpaid: {formatCurrency(r.accruedRemaining)} — this is the
              technician&apos;s balance on GL {r.payableAccountCode} (Technician Payable):{" "}
              {r.glPayableBalance === null ? "account not mapped" : formatCurrency(r.glPayableBalance)}{" "}
              {r.accruedTiesToGl === true && (
                <span className="inline-flex items-center gap-1 font-semibold text-emerald-700">
                  <CheckCircle2 className="w-3.5 h-3.5" /> ties to the GL
                </span>
              )}
              {r.accruedTiesToGl === false && (
                <span className="inline-flex items-center gap-1 font-semibold text-amber-700">
                  <AlertTriangle className="w-3.5 h-3.5" /> differs — see the audit note
                </span>
              )}
            </p>
            <p className="text-[#71717A]">
              Claims not yet carried forward ({formatCurrency(r.nonAccruedRemaining)} remaining) are not in the GL
              yet — they post when paid or when carried forward at hisaab. Cash the technician collected and
              sub-ledger entries move the khata balance by {formatCurrency(r.subLedgerCashNet)}.
            </p>
          </div>
        </>
      )}
    </div>
  );
}
