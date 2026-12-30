"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Wallet, Plus, Scale, CheckCircle2 } from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import DateField from "@/components/ui/DateField";

export interface ProjectExpense {
  id: string;
  kind?: string | null; // expense | petty_topup | petty_spend
  title: string;
  amount: number;
  category?: string | null;
  notes?: string | null;
  createdAt?: string;
}

interface ProjectExpensesTabProps {
  projectId: string;
  expenses: ProjectExpense[];
  pettyBalance?: number;
  expensesTotal?: number;
  hisaabStatus?: string | null;
  isProjectManager?: boolean;
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

const inputCls =
  "h-8 px-2.5 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

const KIND_CHIP: Record<string, { label: string; cls: string }> = {
  expense: { label: "Expense", cls: "bg-rose-50 text-rose-700 border-rose-200" },
  petty_topup: { label: "Petty In", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  petty_spend: { label: "Petty Out", cls: "bg-amber-50 text-amber-700 border-amber-200" },
};

const HISAAB_LABELS: Record<string, string> = {
  contractValue: "Contract Value",
  totalBudget: "Total Budget",
  invoicedAmount: "Invoiced",
  totalInvoiced: "Invoiced",
  paidAmount: "Received / Paid",
  totalPaid: "Received / Paid",
  expensesTotal: "Expenses",
  totalExpenses: "Expenses",
  pettyBalance: "Petty Cash Balance",
  pettyIn: "Petty Cash In",
  pettyOut: "Petty Cash Out",
  retentionPercent: "Retention %",
  retentionAmount: "Retention Held",
  balanceDue: "Balance Due",
  outstanding: "Outstanding",
  boqTotal: "BOQ Scheduled",
  actualCost: "Actual Cost",
};

export default function ProjectExpensesTab({
  projectId,
  expenses,
  pettyBalance,
  expensesTotal,
  hisaabStatus,
  isProjectManager = false,
  onRefresh,
  showToast,
}: ProjectExpensesTabProps) {
  const { hasPermission, activeRole } = useRole();
  const canExpense = isProjectManager || hasPermission("projects.expenses") || hasPermission("projects.manage");
  const canHisaab = hasPermission("projects.hisaab") && activeRole !== "cashier";

  const [busy, setBusy] = useState(false);
  const [hisaab, setHisaab] = useState<Record<string, any> | null>(null);
  const [hisaabLoading, setHisaabLoading] = useState(false);

  // Expense form
  const [expTitle, setExpTitle] = useState("");
  const [expAmount, setExpAmount] = useState("");
  const [expCategory, setExpCategory] = useState("Material");
  const [expNotes, setExpNotes] = useState("");
  const [expDate, setExpDate] = useState(() =>
    new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" })
  );
  const [hisaabError, setHisaabError] = useState(false);
  const [pettyDaily, setPettyDaily] = useState<{ balance: number; openDays: number } | null>(null);
  const [pettyError, setPettyError] = useState(false);

  // Petty cash form

  const computedExpensesTotal = useMemo(
    () =>
      expenses
        .filter((e) => (e.kind || "expense") === "expense")
        .reduce((s, e) => s + (Number(e.amount) || 0), 0),
    [expenses]
  );
  const computedPettyBalance = useMemo(
    () =>
      expenses.reduce((s, e) => {
        const amt = Number(e.amount) || 0;
        if (e.kind === "petty_topup") return s + amt;
        if (e.kind === "petty_spend") return s - amt;
        return s;
      }, 0),
    [expenses]
  );

  const displayExpensesTotal = expensesTotal !== undefined ? expensesTotal : computedExpensesTotal;
  const legacyPettyBalance = pettyBalance !== undefined ? pettyBalance : computedPettyBalance;
  // Live float lives in Petty Cash Daily; the legacy topup balance is only a
  // fallback label when daily data cannot load.
  const displayPettyBalance = pettyDaily ? pettyDaily.balance : legacyPettyBalance;
  const settled = (hisaabStatus || hisaab?.hisaabStatus || "open").toLowerCase() === "settled";

  const loadSeq = useRef(0);
  const loadHisaab = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      setHisaabLoading(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "project_hisaab", projectId }),
      });
      if (!res.ok) throw new Error("hisaab unavailable");
      const data = await res.json();
      if (seq !== loadSeq.current) return;
      const summary = data?.summary || data || null;
      if (!summary || typeof summary !== "object") throw new Error("hisaab unavailable");
      setHisaab(summary);
      setHisaabError(false);
    } catch {
      if (seq !== loadSeq.current) return;
      setHisaab(null);
      setHisaabError(true);
    } finally {
      if (seq === loadSeq.current) setHisaabLoading(false);
    }
    try {
      const res = await fetch(`/api/projects/flow?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" });
      if (!res.ok) throw new Error("petty unavailable");
      const raw = await res.json().catch(() => null);
      if (seq !== loadSeq.current) return;
      const root = raw?.flow ?? raw?.data ?? raw ?? {};
      const days: Record<string, any>[] = Array.isArray(root.pettyDays) ? root.pettyDays : [];
      const petty = days.filter((d) => (d.mode || "petty") !== "own_pocket");
      const remaining = (d: Record<string, any>) =>
        Number(d.remaining) || Number(d.opening || 0) + Number(d.issued || 0) - Number(d.spent || 0);
      const open = petty.find((d) => (d.status || "open") === "open");
      const latest = [...petty].sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))[0];
      setPettyDaily({
        balance: open ? remaining(open) : latest ? remaining(latest) : 0,
        openDays: days.filter((d) => (d.status || "open") === "open").length,
      });
      setPettyError(false);
    } catch {
      if (seq === loadSeq.current) { setPettyDaily(null); setPettyError(true); }
    }
  }, [projectId]);

  useEffect(() => {
    loadHisaab();
  }, [loadHisaab, expenses.length]);

  async function postAction(action: string, extra: Record<string, any>, successMsg: string) {
    if (busy) return false;
    try {
      setBusy(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, projectId, ...extra }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Action failed");
      }
      showToast(successMsg, "success");
      onRefresh();
      return true;
    } catch (e: any) {
      showToast(e.message || "Action failed", "error");
      return false;
    } finally {
      setBusy(false);
    }
  }

  const handleAddExpense = async () => {
    if (settled) {
      showToast("Hisaab is settled — expenses are locked for this project.", "error");
      return;
    }
    if (expDate && expDate > new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" })) {
      showToast("Expense date cannot be in the future.", "error");
      return;
    }
    if (!expTitle.trim() || !(Number(expAmount) > 0)) {
      showToast("Expense title and a positive amount are required.", "error");
      return;
    }
    const ok = await postAction(
      "add_expense",
      {
        title: expTitle.trim(),
        amount: Number(expAmount),
        category: expCategory.trim() || undefined,
        expenseDate: expDate || undefined,
        notes: expNotes.trim() || undefined,
      },
      "Expense recorded."
    );
    if (ok) {
      setExpTitle("");
      setExpAmount("");
      setExpCategory("Material");
      setExpNotes("");
    }
  };

  const handleSettle = async () => {
    if (!hisaab) {
      showToast("Hisaab summary has not loaded — settle is disabled until the figures are visible.", "error");
      return;
    }
    const totals =
      `Contract ${formatCurrency(Number(hisaab.contractValue || 0))} · Invoiced ${formatCurrency(Number(hisaab.invoicedAmount || 0))} · ` +
      `Received ${formatCurrency(Number(hisaab.paidAmount || 0))} · Expenses ${formatCurrency(Number(hisaab.expensesTotal || 0))} · ` +
      `Petty (daily) ${pettyDaily ? formatCurrency(pettyDaily.balance) : "unavailable"}` +
      (pettyDaily && pettyDaily.openDays > 0 ? ` · ${pettyDaily.openDays} petty day(s) still open` : "");
    if (!window.confirm(`Settle this project hisaab?\n${totals}`)) return;
    const note = window.prompt("Settlement note (optional):", "");
    if (note === null) return;
    await postAction(
      "settle_hisaab",
      { note: note.trim() || undefined },
      "Project hisaab settled."
    );
  };

  const hisaabEntries = useMemo(() => {
    if (!hisaab || typeof hisaab !== "object") return [];
    // Canonical ordered rows only — alias keys duplicated the same figure.
    const order = [
      "contractValue", "invoicedAmount", "paidAmount", "advanceAmount",
      "advanceAdjustedAmount", "retentionAmount", "boqPlannedTotal",
      "boqActualTotal", "expensesTotal", "deliveryOrderCount",
    ];
    const labels: Record<string, string> = {
      ...HISAAB_LABELS,
      advanceAmount: "Advance Received",
      advanceAdjustedAmount: "Advance Adjusted",
      boqPlannedTotal: "BOQ Planned",
      boqActualTotal: "BOQ Actual",
      deliveryOrderCount: "Delivery Orders",
    };
    return order
      .filter((k) => typeof hisaab[k] === "number")
      .map((k) => [k, hisaab[k], labels[k] || k] as [string, number, string]);
  }, [hisaab]);

  return (
    <div className="space-y-4">
      {/* Header figures */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Total Expenses
          </span>
          <span className="font-mono font-bold text-sm text-rose-700 mt-1 block [overflow-wrap:anywhere]">
            {formatCurrency(displayExpensesTotal)}
          </span>
        </div>
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Petty Cash (Daily){pettyError ? " — unavailable, legacy shown" : ""}
          </span>
          <span
            className={cn(
              "font-mono font-bold text-sm mt-1 block [overflow-wrap:anywhere]",
              displayPettyBalance < 0 ? "text-rose-700" : "text-[#0D7A5F]"
            )}
          >
            {formatCurrency(displayPettyBalance)}
          </span>
        </div>
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Hisaab Status
          </span>
          <span
            className={cn(
              "text-[11px] font-bold px-2 py-0.5 rounded-full capitalize inline-block mt-1.5",
              settled ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"
            )}
          >
            {settled ? "Settled" : "Open"}
          </span>
        </div>
      </div>

      {/* Ledger */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <Wallet className="w-4 h-4 text-[#0D7A5F]" />
            Project Expenses & Petty Cash
          </h3>
          <p className="text-[11px] text-[#71717A] mt-0.5">
            Miscellaneous site expenses and the project petty-cash float are managed inside the
            project.
          </p>
          {canExpense && !settled && (
            <button
              type="button"
              className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A634D] text-white text-xs font-bold transition"
              onClick={() => document.getElementById("project-expense-create")?.scrollIntoView({ behavior: "smooth", block: "center" })}
            >
              <Plus className="w-3.5 h-3.5" /> Add Expense
            </button>
          )}
        </div>
        <div className="p-4 space-y-4">
          {expenses.length === 0 ? (
            <p className="text-xs text-[#71717A] italic">No expenses or petty cash entries yet.</p>
          ) : (
            <div className="divide-y divide-[#E4E4E7] border border-[#E4E4E7] rounded-lg overflow-hidden">
              {expenses.map((e) => {
                const chip = KIND_CHIP[e.kind || "expense"] || KIND_CHIP.expense;
                return (
                  <div key={e.id} className="px-3 py-2.5 flex items-center gap-3">
                    <span
                      className={cn(
                        "text-[9px] font-bold px-1.5 py-0.5 rounded border uppercase tracking-wide shrink-0",
                        chip.cls
                      )}
                    >
                      {chip.label}
                    </span>
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-bold text-[#18181B] truncate">{e.title}</p>
                      <p className="text-[10px] text-[#71717A] break-words">
                        {e.category ? `${e.category} · ` : ""}
                        {e.notes ? `${e.notes} · ` : ""}
                        {e.createdAt ? formatDate(e.createdAt) : ""}
                      </p>
                    </div>
                    <span
                      className={cn(
                        "font-mono font-bold text-xs shrink-0 whitespace-nowrap",
                        e.kind === "petty_topup" ? "text-emerald-700" : "text-rose-700"
                      )}
                    >
                      {e.kind === "petty_topup" ? "+" : "−"} {formatCurrency(e.amount)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-3 border-t border-dashed border-[#E4E4E7]">
            {/* Add expense */}
            {settled ? (
              <p className="text-[11px] text-emerald-700 font-semibold">
                Hisaab settled — expenses are locked. Reopen settlement in accounts before recording more.
              </p>
            ) : canExpense ? (
              <div id="project-expense-create" className="scroll-mt-24">
                <h4 className="text-[11px] font-bold text-[#18181B] uppercase tracking-wider mb-2">
                  Record Expense
                </h4>
                <div className="space-y-2">
                  <input value={expTitle} onChange={(e) => setExpTitle(e.target.value)} placeholder="Expense title" className={inputCls} />
                  <div className="grid grid-cols-2 gap-2">
                    <input type="number" min="0.01" step="any" value={expAmount} onChange={(e) => setExpAmount(e.target.value)} placeholder="Amount" className={inputCls} />
                    <select value={expCategory} onChange={(e) => setExpCategory(e.target.value)} className={inputCls} aria-label="Expense category">
                      {["Material", "Labour", "Transport", "Petty Cash", "Equipment", "Other"].map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                  </div>
                  <DateField value={expDate} onChange={(e) => setExpDate(e.target.value)} className={inputCls} aria-label="Expense date" />
                  <input value={expNotes} onChange={(e) => setExpNotes(e.target.value)} placeholder="Notes (optional)" className={inputCls} />
                  <button type="button" onClick={handleAddExpense} disabled={busy} className={btnPrimary}>
                    <Plus className="w-3.5 h-3.5" /> Add Expense
                  </button>
                </div>
              </div>
            ) : (
              <p className="text-[11px] text-[#A1A1AA] italic">
                You need the &quot;Record Project Expenses&quot; permission to add expenses.
              </p>
            )}

            <div>
              <h4 className="text-[11px] font-bold text-[#18181B] uppercase tracking-wider mb-2">Petty Cash</h4>
              <p className="text-[11px] text-[#71717A]">
                Petty cash is managed in <strong>Petty Cash Daily</strong> (issue day, entries with receipts,
                close, PM approval, accounts clearing). Legacy top-up/spend here is disabled so the
                hisaab always ties to petty days.
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Hisaab */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <Scale className="w-4 h-4 text-[#0D7A5F]" />
            Project Hisaab (Settlement Summary)
          </h3>
          {canHisaab && !settled && (
            <button type="button" onClick={handleSettle} disabled={busy || !hisaab || hisaabLoading} title={!hisaab ? "Hisaab summary must load before settling" : undefined} className={btnPrimary}>
              <CheckCircle2 className="w-3.5 h-3.5" /> Settle Hisaab
            </button>
          )}
        </div>
        <div className="p-4">
          {hisaabLoading ? (
            <p className="text-xs text-[#71717A]">Loading hisaab…</p>
          ) : hisaabEntries.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
              {hisaabEntries.map(([key, value, label]) => (
                <div key={key} className="bg-[#FAFAFA] rounded-xl p-3 border border-[#E4E4E7]">
                  <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
                    {label}
                  </span>
                  <span className="font-mono font-bold text-sm text-[#18181B] mt-1 block [overflow-wrap:anywhere]">
                    {key === "deliveryOrderCount" ? String(value) : formatCurrency(value)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-rose-700 font-semibold">
              {hisaabError ? "Hisaab summary failed to load — settling is disabled until it loads." : "Hisaab summary is not available right now."}{" "}
              <button type="button" onClick={loadHisaab} className="underline font-bold">Retry</button>
            </p>
          )}
          {settled && (
            <p className="text-[11px] text-emerald-700 font-semibold mt-3 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5" /> This project&apos;s hisaab has been settled
              with accounts.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
