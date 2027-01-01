"use client";

/** Petty cash slips of one project, and the form to ask for a new one. */
import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { siteWorkStarted, SITE_WORK_NOT_STARTED } from "@/lib/projects/stageRules";
import { isOpenStatus, STATUS_LABELS, PettyStatus } from "@/lib/petty/pettyCash";
import toastNotify from "@/lib/toast";

interface Slip {
  id: string;
  slipNumber: string;
  requesterName: string;
  purpose: string;
  requestedAmount: number;
  approvedAmount: number | null;
  releasedAmount: number | null;
  spentAmount: number | null;
  status: PettyStatus;
  businessDate: string;
}

const inputCls =
  "h-10 px-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";

export default function ProjectPettySlips({ projectId, stage, canAsk }: { projectId: string; stage?: string | null; canAsk: boolean }) {
  const [slips, setSlips] = useState<Slip[] | null>(null);
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  const [purpose, setPurpose] = useState("");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError("");
    try {
      const res = await fetch(`/api/petty-cash?projectId=${encodeURIComponent(projectId)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "Petty cash did not load.");
      setSlips(data.requests || []);
    } catch (e: any) {
      setError(e.message);
    }
  }, [projectId]);

  useEffect(() => { load(); }, [load]);

  const openSlip = slips?.find((s) => isOpenStatus(s.status));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const res = await fetch("/api/petty-cash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", projectId, purpose: purpose.trim(), amount: Number(amount) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "Request not sent.");
      toastNotify.success("Request sent for approval.");
      setAsking(false);
      setPurpose("");
      setAmount("");
      await load();
    } catch (err: any) {
      toastNotify.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="bg-white rounded-xl border border-[#E4E4E7]">
      <div className="px-5 py-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-bold text-[#18181B]">Petty cash slips</h2>
        <div className="flex items-center gap-4">
          <Link href="/petty-cash" className="text-sm font-semibold text-[#0D7A5F] hover:underline">Open petty cash</Link>
          {canAsk && !asking && slips && !openSlip && siteWorkStarted(stage) && (
            <button type="button" onClick={() => setAsking(true)} className="h-10 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold">
              Ask for petty cash
            </button>
          )}
        </div>
      </div>

      {!siteWorkStarted(stage) && (!slips || slips.length === 0) && <p className="px-5 pb-4 text-sm text-[#71717A]">{SITE_WORK_NOT_STARTED}</p>}

      {asking && (
        <form onSubmit={submit} className="px-5 pb-5 grid grid-cols-1 sm:grid-cols-[1fr_12rem_auto_auto] gap-3 items-end">
          <label className="text-xs font-medium text-[#52525B]">
            What is it for?
            <input required className={cn(inputCls, "mt-1.5")} value={purpose} onChange={(e) => setPurpose(e.target.value)} />
          </label>
          <label className="text-xs font-medium text-[#52525B]">
            Amount (PKR)
            <input required type="number" min="1" step="any" className={cn(inputCls, "mt-1.5")} value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <button type="submit" disabled={busy} className="h-10 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold disabled:opacity-50">
            {busy ? "Sending…" : "Send"}
          </button>
          <button type="button" onClick={() => setAsking(false)} className="h-10 px-3 rounded-lg text-sm font-medium text-[#52525B] hover:bg-[#F4F4F5]">Cancel</button>
        </form>
      )}

      {error ? (
        <p className="px-5 pb-5 text-sm text-rose-700">
          {error} <button type="button" className="font-semibold underline" onClick={load}>Try again</button>
        </p>
      ) : !slips ? (
        <p className="px-5 pb-5 text-sm text-[#71717A]">Loading…</p>
      ) : slips.length === 0 ? (
        <p className="px-5 pb-5 text-sm text-[#71717A]">No petty cash asked for on this project yet.</p>
      ) : (
        <ul className="border-t border-[#E4E4E7] divide-y divide-[#F4F4F5]">
          {slips.map((s) => (
            <li key={s.id} className="px-5 py-3 grid grid-cols-2 md:grid-cols-[1fr_9rem_9rem] gap-x-4 gap-y-1 items-center text-sm">
              <span className="min-w-0 col-span-2 md:col-span-1">
                <span className="block font-medium text-[#18181B] break-words">{s.purpose}</span>
                <span className="block text-xs text-[#71717A] mt-0.5">{s.slipNumber} · {s.requesterName} · {formatDate(s.businessDate)}</span>
                <span className={cn("block text-xs mt-0.5 font-medium", isOpenStatus(s.status) ? "text-amber-700" : s.status === "cleared" ? "text-emerald-700" : "text-[#71717A]")}>
                  {STATUS_LABELS[s.status] || s.status}
                </span>
              </span>
              <span className="md:text-right tabular-nums">
                {formatCurrency(Number(s.releasedAmount || s.approvedAmount || s.requestedAmount))}
                <span className="block text-xs text-[#71717A]">{s.releasedAmount ? "paid" : s.approvedAmount ? "approved" : "asked"}</span>
              </span>
              <span className="text-right tabular-nums">
                {formatCurrency(Number(s.spentAmount || 0))}
                <span className="block text-xs text-[#71717A]">spent</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
