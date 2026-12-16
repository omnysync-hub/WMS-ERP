"use client";

/**
 * Branch Comparison (multi-branch slice 13).
 *
 * One row per branch the caller may see: jobs, GL revenue / expenses /
 * profit and the cashbook summary for a PKT date range. Selecting a row
 * (or "All Branches", Super Admin only) opens that branch's P&L, trial
 * balance and cashbook detail below. The API enforces scope — a branch
 * admin only ever receives their own branch and no consolidated view;
 * this page just renders what it is given.
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import PageHeader from "@/components/layout/PageHeader";
import DateField from "@/components/ui/DateField";
import { formatCurrency } from "@/lib/utils";
import { pktDateString, pktParts, pktStartOfDay } from "@/lib/pktTime";
import type {
  BranchComparisonRow,
  BranchFinancials,
  ReportAccountRow,
} from "@/lib/branch/reports";
import {
  Building2,
  Download,
  BarChart3,
  Landmark,
  RefreshCw,
  Scale,
  TrendingUp,
} from "lucide-react";

type DetailTab = "pnl" | "trial_balance" | "cashbook";

interface ComparisonResponse {
  range: { from: string; to: string };
  scope: { isSuperAdmin: boolean; isBranchAdmin: boolean; canViewConsolidated: boolean };
  branches: BranchComparisonRow[];
  totals: Omit<BranchComparisonRow, "branch">;
}

const money = (n: number) => formatCurrency(n);
const signedClass = (n: number) => (n < 0 ? "text-rose-600" : "text-[#18181B]");

function presetRange(preset: "this_month" | "last_month" | "this_year") {
  const now = pktParts();
  if (preset === "this_year") {
    return {
      from: pktDateString(pktStartOfDay(now.year, 0, 1)),
      to: pktDateString(new Date()),
    };
  }
  if (preset === "last_month") {
    const firstThisMonth = pktStartOfDay(now.year, now.month, 1);
    const lastMonthEnd = new Date(firstThisMonth.getTime() - 1);
    const lm = pktParts(lastMonthEnd);
    return {
      from: pktDateString(pktStartOfDay(lm.year, lm.month, 1)),
      to: pktDateString(lastMonthEnd),
    };
  }
  return {
    from: pktDateString(pktStartOfDay(now.year, now.month, 1)),
    to: pktDateString(new Date()),
  };
}

export default function BranchComparisonPage() {
  const initial = useMemo(() => presetRange("this_month"), []);
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [data, setData] = useState<ComparisonResponse | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const [selectedBranchId, setSelectedBranchId] = useState<string>("");
  const [detail, setDetail] = useState<BranchFinancials | null>(null);
  const [detailError, setDetailError] = useState("");
  const [detailLoading, setDetailLoading] = useState(false);
  const [tab, setTab] = useState<DetailTab>("pnl");

  const loadDetail = useCallback(
    async (branchId: string, rangeFrom: string, rangeTo: string) => {
      if (!branchId) return;
      setDetailLoading(true);
      setDetailError("");
      try {
        const res = await fetch(
          `/api/reports/branch?branchId=${encodeURIComponent(branchId)}&from=${rangeFrom}&to=${rangeTo}`,
          { cache: "no-store" }
        );
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || "Failed to load branch report");
        setDetail(json.report);
      } catch (e: any) {
        setDetail(null);
        setDetailError(e.message);
      } finally {
        setDetailLoading(false);
      }
    },
    []
  );

  const load = useCallback(
    async (rangeFrom: string, rangeTo: string, keepSelection?: string) => {
      setLoading(true);
      setError("");
      try {
        const res = await fetch(
          `/api/reports/branch-comparison?from=${rangeFrom}&to=${rangeTo}`,
          { cache: "no-store" }
        );
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || "Failed to load branch comparison");
        setData(json);
        const ids = (json.branches as BranchComparisonRow[]).map((b) => b.branch.id);
        const next =
          keepSelection && (keepSelection === "all" || ids.includes(keepSelection))
            ? keepSelection
            : ids[0] || "";
        setSelectedBranchId(next);
        if (next) await loadDetail(next, rangeFrom, rangeTo);
        else setDetail(null);
      } catch (e: any) {
        setData(null);
        setDetail(null);
        setError(e.message);
      } finally {
        setLoading(false);
      }
    },
    [loadDetail]
  );

  useEffect(() => {
    load(initial.from, initial.to);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyPreset = (preset: "this_month" | "last_month" | "this_year") => {
    const range = presetRange(preset);
    setFrom(range.from);
    setTo(range.to);
    load(range.from, range.to, selectedBranchId);
  };

  const selectBranch = (branchId: string) => {
    setSelectedBranchId(branchId);
    loadDetail(branchId, from, to);
  };

  const exportCsv = () => {
    if (!data) return;
    const header =
      "Branch code,Branch,Jobs created,Jobs completed,Revenue,Expenses,Profit,Margin %,Cash opening,Receipts,Payments,Cash closing";
    const lines = data.branches.map((r) =>
      [
        r.branch.code,
        `"${r.branch.name.replaceAll('"', '""')}"`,
        r.jobsCreated,
        r.jobsCompleted,
        r.revenue,
        r.expenses,
        r.profit,
        r.marginPercent,
        r.cashOpening,
        r.cashReceipts,
        r.cashPayments,
        r.cashClosing,
      ].join(",")
    );
    const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `branch-comparison-${data.range.from}-to-${data.range.to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const canConsolidated = Boolean(data?.scope.canViewConsolidated);

  return (
    <div className="space-y-5">
      <PageHeader moduleName="Dashboards" currentView="Branch Comparison" />

      <div className="bg-white border border-[#E4E4E7] rounded-xl p-4 flex flex-wrap items-end gap-3">
        <div className="flex items-center gap-2 mr-auto">
          <BarChart3 className="w-5 h-5 text-[#0D7A5F]" />
          <div>
            <h1 className="text-sm font-bold">Branch comparison</h1>
            <p className="text-xs text-[#71717A]">
              Jobs, revenue, expenses, profit and cash per branch for the period (from the general ledger).
              {data && !canConsolidated ? " You are viewing your own branch only." : ""}
            </p>
          </div>
        </div>
        <div className="flex gap-1.5">
          {(
            [
              ["this_month", "This month"],
              ["last_month", "Last month"],
              ["this_year", "This year"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => applyPreset(key)}
              className="h-8 px-2.5 rounded-lg border text-xs font-semibold hover:bg-[#F4F4F5]"
            >
              {label}
            </button>
          ))}
        </div>
        <label className="text-xs">
          From
          <DateField value={from} onChange={(e) => setFrom(e.target.value)} className="block h-8 px-2 border rounded-lg" />
        </label>
        <label className="text-xs">
          To
          <DateField value={to} onChange={(e) => setTo(e.target.value)} className="block h-8 px-2 border rounded-lg" />
        </label>
        <button
          type="button"
          onClick={() => load(from, to, selectedBranchId)}
          disabled={loading}
          className="h-8 px-3 rounded-lg bg-[#0D7A5F] text-white text-xs font-bold inline-flex items-center gap-1.5"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} /> Run
        </button>
        <button
          type="button"
          onClick={exportCsv}
          disabled={!data}
          className="h-8 px-3 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
        >
          <Download className="w-3.5 h-3.5" /> CSV
        </button>
      </div>

      {error && (
        <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-900">{error}</div>
      )}
      {loading && !data && <div className="text-xs text-[#71717A]">Loading branch comparison…</div>}

      {data && (
        <div className="bg-white border border-[#E4E4E7] rounded-xl p-4 overflow-x-auto">
          <table className="w-full text-xs min-w-[880px]">
            <thead>
              <tr className="text-left text-[11px] uppercase text-[#71717A] border-b">
                <th className="py-2">Branch</th>
                <th className="text-right">Jobs</th>
                <th className="text-right">Completed</th>
                <th className="text-right">Revenue</th>
                <th className="text-right">Expenses</th>
                <th className="text-right">Profit</th>
                <th className="text-right">Margin</th>
                <th className="text-right">Receipts</th>
                <th className="text-right">Payments</th>
                <th className="text-right">Cash closing</th>
              </tr>
            </thead>
            <tbody>
              {data.branches.map((row) => (
                <tr
                  key={row.branch.id}
                  onClick={() => selectBranch(row.branch.id)}
                  className={`border-b border-[#F4F4F5] cursor-pointer hover:bg-[#F0FDF9] ${
                    selectedBranchId === row.branch.id ? "bg-[#ECFDF5]" : ""
                  }`}
                >
                  <td className="py-2.5">
                    <span className="font-bold inline-flex items-center gap-1.5">
                      <Building2 className="w-3.5 h-3.5 text-[#0D7A5F]" />
                      {row.branch.name}
                    </span>
                    <span className="ml-2 text-[10px] font-mono text-[#71717A]">{row.branch.code}</span>
                    {row.branch.isMain && (
                      <span className="ml-1.5 text-[10px] font-bold text-[#0D7A5F]">MAIN</span>
                    )}
                    {!row.branch.isActive && (
                      <span className="ml-1.5 text-[10px] font-bold text-rose-600">INACTIVE</span>
                    )}
                  </td>
                  <td className="text-right font-mono">{row.jobsCreated}</td>
                  <td className="text-right font-mono">{row.jobsCompleted}</td>
                  <td className="text-right font-mono">{money(row.revenue)}</td>
                  <td className="text-right font-mono">{money(row.expenses)}</td>
                  <td className={`text-right font-mono font-bold ${signedClass(row.profit)}`}>
                    {money(row.profit)}
                  </td>
                  <td className="text-right font-mono">{row.marginPercent}%</td>
                  <td className="text-right font-mono">{money(row.cashReceipts)}</td>
                  <td className="text-right font-mono">{money(row.cashPayments)}</td>
                  <td className={`text-right font-mono font-bold ${signedClass(row.cashClosing)}`}>
                    {money(row.cashClosing)}
                  </td>
                </tr>
              ))}
              {data.branches.length === 0 && (
                <tr>
                  <td colSpan={10} className="py-6 text-center text-[#71717A]">
                    No branches are visible for your account.
                  </td>
                </tr>
              )}
            </tbody>
            {data.branches.length > 1 && (
              <tfoot>
                <tr className="border-t-2 border-[#E4E4E7] font-bold">
                  <td className="py-2.5">Total (branches shown)</td>
                  <td className="text-right font-mono">{data.totals.jobsCreated}</td>
                  <td className="text-right font-mono">{data.totals.jobsCompleted}</td>
                  <td className="text-right font-mono">{money(data.totals.revenue)}</td>
                  <td className="text-right font-mono">{money(data.totals.expenses)}</td>
                  <td className={`text-right font-mono ${signedClass(data.totals.profit)}`}>
                    {money(data.totals.profit)}
                  </td>
                  <td className="text-right font-mono">{data.totals.marginPercent}%</td>
                  <td className="text-right font-mono">{money(data.totals.cashReceipts)}</td>
                  <td className="text-right font-mono">{money(data.totals.cashPayments)}</td>
                  <td className="text-right font-mono">{money(data.totals.cashClosing)}</td>
                </tr>
              </tfoot>
            )}
          </table>
          <p className="mt-2 text-[11px] text-[#71717A]">
            Jobs are those created in the period; completed counts that cohort now in a completed status.
            Cash closing is the cash &amp; bank balance at the period end. Select a branch for its statements.
          </p>
        </div>
      )}

      {data && (
        <div className="bg-white border border-[#E4E4E7] rounded-xl p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-bold mr-auto inline-flex items-center gap-1.5">
              <Landmark className="w-4 h-4 text-[#0D7A5F]" />
              {detail ? detail.branch.name : "Branch statements"}
              {detail?.branch.consolidated && (
                <span className="text-[10px] font-bold text-[#0D7A5F]">CONSOLIDATED BY ACCOUNT CODE</span>
              )}
            </h2>
            {canConsolidated && (
              <button
                type="button"
                onClick={() => selectBranch("all")}
                className={`h-8 px-3 rounded-lg text-xs font-bold border ${
                  selectedBranchId === "all"
                    ? "bg-[#0D7A5F] text-white border-[#0D7A5F]"
                    : "hover:bg-[#F4F4F5]"
                }`}
              >
                All Branches (Consolidated)
              </button>
            )}
            <div className="flex gap-1.5">
              {(
                [
                  ["pnl", "Profit & Loss", TrendingUp],
                  ["trial_balance", "Trial Balance", Scale],
                  ["cashbook", "Cashbook", Landmark],
                ] as const
              ).map(([key, label, Icon]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className={`h-8 px-2.5 rounded-lg text-xs font-semibold border inline-flex items-center gap-1.5 ${
                    tab === key ? "bg-[#18181B] text-white border-[#18181B]" : "hover:bg-[#F4F4F5]"
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" /> {label}
                </button>
              ))}
            </div>
          </div>

          {detailError && (
            <div className="mt-3 p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-900">
              {detailError}
            </div>
          )}
          {detailLoading && <div className="mt-3 text-xs text-[#71717A]">Loading statements…</div>}

          {detail && !detailLoading && tab === "pnl" && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-xs min-w-[560px]">
                <tbody>
                  <SectionRows title="Revenue" accounts={detail.profitAndLoss.revenue.accounts} total={detail.profitAndLoss.revenue.total} />
                  <SectionRows title="Cost of sales" accounts={detail.profitAndLoss.costOfGoodsSold.accounts} total={detail.profitAndLoss.costOfGoodsSold.total} />
                  <tr className="border-y border-[#E4E4E7] font-bold">
                    <td className="py-2">Gross profit ({detail.profitAndLoss.grossMarginPercent}%)</td>
                    <td className={`text-right font-mono ${signedClass(detail.profitAndLoss.grossProfit)}`}>
                      {money(detail.profitAndLoss.grossProfit)}
                    </td>
                  </tr>
                  <SectionRows title="Operating expenses" accounts={detail.profitAndLoss.operatingExpenses.accounts} total={detail.profitAndLoss.operatingExpenses.total} />
                  <tr className="border-t-2 border-[#E4E4E7] font-black">
                    <td className="py-2.5">
                      Net {detail.profitAndLoss.isProfitable ? "profit" : "loss"} ({detail.profitAndLoss.netMarginPercent}%)
                    </td>
                    <td className={`text-right font-mono ${signedClass(detail.profitAndLoss.netProfit)}`}>
                      {money(detail.profitAndLoss.netProfit)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {detail && !detailLoading && tab === "trial_balance" && (
            <div className="mt-3 overflow-x-auto">
              <p className="text-[11px] text-[#71717A] mb-2">
                As of {detail.trialBalance.asOf.split("-").reverse().join("/")} ·{" "}
                {detail.trialBalance.isBalanced ? (
                  <span className="font-bold text-[#0D7A5F]">In balance</span>
                ) : (
                  <span className="font-bold text-rose-600">
                    Variance {money(detail.trialBalance.variance)}
                  </span>
                )}
              </p>
              <table className="w-full text-xs min-w-[760px]">
                <thead>
                  <tr className="text-left text-[11px] uppercase text-[#71717A] border-b">
                    <th className="py-2">Code</th>
                    <th>Account</th>
                    <th>Type</th>
                    <th className="text-right">Period debit</th>
                    <th className="text-right">Period credit</th>
                    <th className="text-right">Total debit</th>
                    <th className="text-right">Total credit</th>
                    <th className="text-right">Balance</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.trialBalance.accounts.map((a) => (
                    <tr key={a.code} className="border-b border-[#F4F4F5]">
                      <td className="py-1.5 font-mono">{a.code}</td>
                      <td>
                        {a.name}
                        {a.branchCount > 1 && (
                          <span className="ml-1.5 text-[10px] text-[#71717A]">({a.branchCount} branches)</span>
                        )}
                      </td>
                      <td className="capitalize text-[#71717A]">{a.type.replaceAll("_", " ")}</td>
                      <td className="text-right font-mono">{a.periodDebit ? money(a.periodDebit) : "—"}</td>
                      <td className="text-right font-mono">{a.periodCredit ? money(a.periodCredit) : "—"}</td>
                      <td className="text-right font-mono">{a.debitTotal ? money(a.debitTotal) : "—"}</td>
                      <td className="text-right font-mono">{a.creditTotal ? money(a.creditTotal) : "—"}</td>
                      <td className={`text-right font-mono font-semibold ${signedClass(a.balance)}`}>
                        {money(a.balance)}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-[#E4E4E7] font-bold">
                    <td className="py-2" colSpan={3}>Totals</td>
                    <td className="text-right font-mono">{money(detail.trialBalance.totalPeriodDebits)}</td>
                    <td className="text-right font-mono">{money(detail.trialBalance.totalPeriodCredits)}</td>
                    <td className="text-right font-mono">{money(detail.trialBalance.totalDebits)}</td>
                    <td className="text-right font-mono">{money(detail.trialBalance.totalCredits)}</td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
          )}

          {detail && !detailLoading && tab === "cashbook" && (
            <div className="mt-3">
              <div className="grid sm:grid-cols-4 gap-3">
                {(
                  [
                    ["Opening balance", detail.cashbook.openingBalance],
                    ["Receipts", detail.cashbook.totalReceipts],
                    ["Payments", detail.cashbook.totalPayments],
                    ["Closing balance", detail.cashbook.closingBalance],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label} className="border border-[#E4E4E7] rounded-xl p-3">
                    <span className="text-[11px] uppercase text-[#71717A] font-bold">{label}</span>
                    <div className={`text-lg font-black font-mono ${signedClass(value)}`}>{money(value)}</div>
                  </div>
                ))}
              </div>
              <div className="overflow-x-auto mt-3">
                <table className="w-full text-xs min-w-[680px]">
                  <thead>
                    <tr className="text-left text-[11px] uppercase text-[#71717A] border-b">
                      <th className="py-2">Code</th>
                      <th>Cash / bank account</th>
                      <th className="text-right">Opening</th>
                      <th className="text-right">Receipts</th>
                      <th className="text-right">Payments</th>
                      <th className="text-right">Closing</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.cashbook.accounts.map((a) => (
                      <tr key={a.code} className="border-b border-[#F4F4F5]">
                        <td className="py-1.5 font-mono">{a.code}</td>
                        <td>
                          {a.name}
                          {a.branchCount > 1 && (
                            <span className="ml-1.5 text-[10px] text-[#71717A]">({a.branchCount} branches)</span>
                          )}
                        </td>
                        <td className="text-right font-mono">{money(a.openingBalance)}</td>
                        <td className="text-right font-mono">{money(a.receipts)}</td>
                        <td className="text-right font-mono">{money(a.payments)}</td>
                        <td className={`text-right font-mono font-semibold ${signedClass(a.closingBalance)}`}>
                          {money(a.closingBalance)}
                        </td>
                      </tr>
                    ))}
                    {detail.cashbook.accounts.length === 0 && (
                      <tr>
                        <td colSpan={6} className="py-6 text-center text-[#71717A]">
                          No cash or bank accounts in this branch chart.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SectionRows({
  title,
  accounts,
  total,
}: {
  title: string;
  accounts: ReportAccountRow[];
  total: number;
}) {
  return (
    <>
      <tr>
        <td className="pt-3 pb-1 text-[11px] uppercase font-bold text-[#71717A]">{title}</td>
        <td />
      </tr>
      {accounts.map((a) => (
        <tr key={a.code} className="border-b border-[#F4F4F5]">
          <td className="py-1.5 pl-3">
            <span className="font-mono text-[#71717A] mr-2">{a.code}</span>
            {a.name}
            {a.branchCount > 1 && (
              <span className="ml-1.5 text-[10px] text-[#71717A]">({a.branchCount} branches)</span>
            )}
          </td>
          <td className={`text-right font-mono ${signedClass(a.amount)}`}>{money(a.amount)}</td>
        </tr>
      ))}
      {accounts.length === 0 && (
        <tr>
          <td className="py-1.5 pl-3 text-[#71717A]">No movement in this period.</td>
          <td className="text-right font-mono">{money(0)}</td>
        </tr>
      )}
      <tr className="font-bold">
        <td className="py-2">Total {title.toLowerCase()}</td>
        <td className={`text-right font-mono ${signedClass(total)}`}>{money(total)}</td>
      </tr>
    </>
  );
}
