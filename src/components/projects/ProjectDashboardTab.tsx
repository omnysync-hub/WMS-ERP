"use client";

// LightCloud project dashboard parity (checklist #59-#61): Income vs Cost,
// Profit & Loss + View Report, balance-sheet-style project position, Open /
// Overdue invoices, Dashboard / Sales / Purchase / Other transaction tabs,
// Record Sales / Record Purchase doors, and Create BOM from the BOQ.
//
// Read-only over the project detail payload the workspace already loaded
// (invoices, requisitions, expenses, boqItems, money rollups) plus the same
// Track & Control totals the Cost Analysis tab uses for actual cost. No new
// API, no schema. The section is permission-gated like Cost Analysis
// (projects.pnl_view family) so cost/margin never reach the site team.

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { formatCurrency, formatDate, cn } from "@/lib/utils";
import { printDocument, escapeHtml, retentionHeld, pktIsoDay } from "@/components/projects/projectUiUtils";
import {
  TrendingUp,
  TrendingDown,
  Scale,
  FileText,
  AlertCircle,
  Receipt,
  ShoppingCart,
  ArrowUpRight,
  Download,
  Printer,
  Layers,
  Landmark,
} from "lucide-react";

type Row = Record<string, any>;
const num = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const CARD = "bg-white rounded-2xl border border-[#E4E4E7] p-4 shadow-xs";
const CARD_LABEL = "text-[10px] font-bold uppercase tracking-widest text-[#71717A]";
const TH = "px-3 py-2 text-left text-[10px] font-bold uppercase tracking-widest text-[#71717A]";
const TD = "px-3 py-2.5 text-xs text-[#27272A] whitespace-nowrap";
const BTN =
  "h-9 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs";
const GHOST =
  "h-9 px-3.5 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition shadow-xs";

type DashTab = "dashboard" | "sales" | "purchase" | "other";

function invoiceBalance(inv: Row): number {
  if (inv.balanceDue !== null && inv.balanceDue !== undefined) return num(inv.balanceDue);
  return num(inv.amount) - num(inv.amountPaid);
}

function downloadCsv(filename: string, rows: (string | number)[][]) {
  const csv = rows
    .map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(","))
    .join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function ProjectDashboardTab({
  projectId,
  project,
}: {
  projectId: string;
  project: Row;
}) {
  const [tab, setTab] = useState<DashTab>("dashboard");
  const [showReport, setShowReport] = useState(false);
  const [showBom, setShowBom] = useState(false);
  const [track, setTrack] = useState<Row | null>(null);
  const [trackFailed, setTrackFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setTrack(null);
    setTrackFailed(false);
    fetch(`/api/projects/flow?projectId=${encodeURIComponent(projectId)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`flow ${res.status}`);
        return res.json();
      })
      .then((data) => {
        if (cancelled) return;
        const totals = data?.trackControl?.totals;
        if (!totals || typeof totals.actual !== "number") throw new Error("no totals");
        setTrack(totals);
      })
      .catch(() => {
        if (!cancelled) setTrackFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const invoices: Row[] = Array.isArray(project.invoices) ? project.invoices : [];
  const expenses: Row[] = Array.isArray(project.expenses) ? project.expenses : [];
  const requisitions: Row[] = Array.isArray(project.requisitions) ? project.requisitions : [];
  const boqItems: Row[] = Array.isArray(project.boqItems) ? project.boqItems : [];

  const money = useMemo(() => {
    const live = invoices.filter((i) => String(i.status || "").toLowerCase() !== "cancelled");
    const income = live.reduce((s, i) => s + num(i.amount), 0) || num(project.invoicedAmount);
    const collected =
      num(project.paidAmount) || live.reduce((s, i) => s + num(i.amountPaid), 0);
    const receivable = live.reduce((s, i) => s + Math.max(0, invoiceBalance(i)), 0);
    const boqActual = boqItems.reduce((s, i) => s + num(i.actualCost), 0);
    const expensesTotal = num(project.expensesTotal);
    // Track & Control actual is the authoritative cost (same figure as Cost
    // Analysis); fall back to expenses + BOQ actuals and say so.
    const cost = track ? num(track.actual) : expensesTotal + boqActual;
    const costSource = track
      ? "Track & Control actual cost"
      : trackFailed
        ? "Expenses + BOQ actuals (Track & Control unavailable)"
        : "Loading Track & Control…";
    const contract = num(project.contractValue);
    const retention = retentionHeld(contract, project.retentionPercent, project.retentionAmount);
    const advanceUnadjusted = Math.max(
      0,
      num(project.advanceAmount) - num(project.advanceAdjustedAmount)
    );
    const today = pktIsoDay(new Date().toISOString());
    const open = live
      .filter((i) => invoiceBalance(i) > 0)
      .sort((a, b) => String(a.dueDate || a.createdAt).localeCompare(String(b.dueDate || b.createdAt)));
    const overdue = open.filter((i) => {
      const due = pktIsoDay(i.dueDate);
      return due && due < today;
    });
    return {
      live,
      income,
      collected,
      receivable,
      cost,
      costSource,
      profit: income - cost,
      marginPct: income > 0 ? ((income - cost) / income) * 100 : null,
      contract,
      retention,
      advanceUnadjusted,
      pettyBalance: num(project.pettyBalance),
      remainingToBill: contract - income,
      open,
      overdue,
      openTotal: open.reduce((s, i) => s + invoiceBalance(i), 0),
      overdueTotal: overdue.reduce((s, i) => s + invoiceBalance(i), 0),
      forecastCost: track ? num(track.forecastFinalCost) : 0,
      committed: track ? num(track.committed) : 0,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, track, trackFailed]);

  const barMax = Math.max(money.income, money.cost, 1);
  const projectLabel = [project.projectNumber, project.name].filter(Boolean).join(" — ");

  const pnlRows: [string, number][] = [
    ["Contract value", money.contract],
    ["Income invoiced to date", money.income],
    ["Collected to date", money.collected],
    ["Receivable (open invoices)", money.receivable],
    ["Actual cost to date", -money.cost],
    ["Profit / (loss) to date", money.profit],
    ...(money.committed > 0 ? [["Committed cost (open POs/requests)", -money.committed] as [string, number]] : []),
    ...(money.forecastCost > 0
      ? [["Forecast final cost", -money.forecastCost] as [string, number],
         ["Forecast margin on contract", money.contract - money.forecastCost] as [string, number]]
      : []),
    ["Retention held", money.retention],
    ["Advance not yet adjusted", money.advanceUnadjusted],
  ];

  const bomRows = useMemo(
    () =>
      boqItems.map((i) => ({
        code: String(i.itemCode || ""),
        description: String(i.description || ""),
        category: String(i.category || "material"),
        unit: String(i.unit || "unit"),
        qty: num(i.plannedQty),
        costRate: num(i.costRate),
        saleRate: num(i.unitRate),
        amount: num(i.plannedQty) * num(i.unitRate),
        costAmount: num(i.plannedQty) * num(i.costRate),
      })),
    [boqItems]
  );
  const bomSaleTotal = bomRows.reduce((s, r) => s + r.amount, 0);
  const bomCostTotal = bomRows.reduce((s, r) => s + r.costAmount, 0);

  function printBom() {
    const body =
      `<h1>Bill of Materials — ${escapeHtml(projectLabel)}</h1>` +
      `<div class="sub">Created from BOQ revision ${escapeHtml(String(project.revision ?? 1))} · ${escapeHtml(formatDate(new Date().toISOString()))} · PKR</div>` +
      `<table><thead><tr><th>Code</th><th>Description</th><th>Category</th><th>Unit</th><th class="r">Qty</th><th class="r">Cost rate</th><th class="r">Sale rate</th><th class="r">Amount</th></tr></thead><tbody>` +
      bomRows
        .map(
          (r) =>
            `<tr><td>${escapeHtml(r.code)}</td><td>${escapeHtml(r.description)}</td><td>${escapeHtml(r.category)}</td><td>${escapeHtml(r.unit)}</td><td class="r">${r.qty}</td><td class="r">${formatCurrency(r.costRate)}</td><td class="r">${formatCurrency(r.saleRate)}</td><td class="r">${formatCurrency(r.amount)}</td></tr>`
        )
        .join("") +
      `<tr class="tot"><td colspan="7">Total (sale)</td><td class="r">${formatCurrency(bomSaleTotal)}</td></tr>` +
      `<tr class="tot"><td colspan="7">Total (cost)</td><td class="r">${formatCurrency(bomCostTotal)}</td></tr>` +
      `</tbody></table>`;
    printDocument(`BOM — ${projectLabel}`, body);
  }

  const invoiceTable = (rows: Row[], empty: string) => (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px]">
        <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <tr>
            <th className={TH}>Invoice</th>
            <th className={TH}>Date</th>
            <th className={TH}>Due</th>
            <th className={TH}>Status</th>
            <th className={cn(TH, "text-right")}>Amount</th>
            <th className={cn(TH, "text-right")}>Paid</th>
            <th className={cn(TH, "text-right")}>Balance</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[#F4F4F5]">
          {rows.map((inv) => {
            const balance = invoiceBalance(inv);
            const due = pktIsoDay(inv.dueDate);
            const isOverdue = balance > 0 && due && due < pktIsoDay(new Date().toISOString());
            return (
              <tr key={inv.id} className="hover:bg-emerald-50/40 transition">
                <td className={cn(TD, "font-bold text-[#0D7A5F]")}>
                  <Link href={`/estimates/invoices?invoice=${encodeURIComponent(inv.id)}`} className="hover:underline">
                    {inv.invoiceNumber || "Invoice"}
                  </Link>
                </td>
                <td className={cn(TD, "text-[#71717A]")}>{formatDate(inv.issuedAt || inv.createdAt)}</td>
                <td className={cn(TD, isOverdue ? "font-bold text-rose-600" : "text-[#71717A]")}>
                  {inv.dueDate ? formatDate(inv.dueDate) : "—"}{isOverdue ? " · overdue" : ""}
                </td>
                <td className={cn(TD, "capitalize")}>{String(inv.status || "unpaid").replace(/_/g, " ")}</td>
                <td className={cn(TD, "text-right tabular-nums")}>{formatCurrency(num(inv.amount))}</td>
                <td className={cn(TD, "text-right tabular-nums")}>{formatCurrency(num(inv.amountPaid))}</td>
                <td className={cn(TD, "text-right font-bold tabular-nums")}>{formatCurrency(balance)}</td>
              </tr>
            );
          })}
          {rows.length === 0 && (
            <tr><td colSpan={7} className="px-3 py-8 text-center text-xs text-[#71717A]">{empty}</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="space-y-4">
      {/* LightCloud tab strip + record doors (#60) */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1.5 p-1 rounded-xl bg-[#F4F4F5] border border-[#E4E4E7]">
          {(
            [
              ["dashboard", "Dashboard"],
              ["sales", "Sales Transactions"],
              ["purchase", "Purchase Transactions"],
              ["other", "Other Transactions"],
            ] as [DashTab, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={cn(
                "h-8 px-3 rounded-lg text-xs font-bold transition",
                tab === key ? "bg-[#0D7A5F] text-white shadow-xs" : "text-[#52525B] hover:text-[#18181B]"
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          <Link href={`/projects/billing?project=${encodeURIComponent(projectId)}`} className={BTN}>
            <Receipt className="w-3.5 h-3.5" /> Record Sales
          </Link>
          <Link href="/procurement" className={GHOST}>
            <ShoppingCart className="w-3.5 h-3.5" /> Record Purchase
          </Link>
          <button type="button" onClick={() => setShowBom((v) => !v)} className={GHOST}>
            <Layers className="w-3.5 h-3.5" /> Create BOM
          </button>
        </div>
      </div>

      {showBom && (
        <div className={CARD}>
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <div>
              <h3 className="text-sm font-extrabold text-[#18181B]">Bill of Materials from BOQ</h3>
              <p className="text-[11px] text-[#71717A]">
                {bomRows.length} BOQ line(s), planned quantities. Save it as CSV or print it for store / purchase.
              </p>
            </div>
            <div className="ml-auto flex gap-2">
              <button
                type="button"
                className={GHOST}
                onClick={() =>
                  downloadCsv(`BOM-${project.projectNumber || projectId}.csv`, [
                    ["Code", "Description", "Category", "Unit", "Qty", "Cost rate", "Sale rate", "Amount"],
                    ...bomRows.map((r) => [r.code, r.description, r.category, r.unit, r.qty, r.costRate, r.saleRate, r.amount]),
                    ["", "Total (sale)", "", "", "", "", "", bomSaleTotal],
                    ["", "Total (cost)", "", "", "", "", "", bomCostTotal],
                  ])
                }
              >
                <Download className="w-3.5 h-3.5" /> CSV
              </button>
              <button type="button" className={GHOST} onClick={printBom}>
                <Printer className="w-3.5 h-3.5" /> Print BOM
              </button>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px]">
              <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
                <tr>
                  <th className={TH}>Code</th><th className={TH}>Description</th><th className={TH}>Category</th>
                  <th className={TH}>Unit</th><th className={cn(TH, "text-right")}>Qty</th>
                  <th className={cn(TH, "text-right")}>Cost rate</th><th className={cn(TH, "text-right")}>Sale rate</th>
                  <th className={cn(TH, "text-right")}>Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F4F4F5]">
                {bomRows.map((r, i) => (
                  <tr key={i}>
                    <td className={TD}>{r.code || "—"}</td>
                    <td className={cn(TD, "whitespace-normal font-medium")}>{r.description}</td>
                    <td className={cn(TD, "capitalize text-[#71717A]")}>{r.category}</td>
                    <td className={cn(TD, "text-[#71717A]")}>{r.unit}</td>
                    <td className={cn(TD, "text-right tabular-nums")}>{r.qty.toLocaleString("en-PK")}</td>
                    <td className={cn(TD, "text-right tabular-nums")}>{formatCurrency(r.costRate)}</td>
                    <td className={cn(TD, "text-right tabular-nums")}>{formatCurrency(r.saleRate)}</td>
                    <td className={cn(TD, "text-right font-bold tabular-nums")}>{formatCurrency(r.amount)}</td>
                  </tr>
                ))}
                {bomRows.length === 0 && (
                  <tr><td colSpan={8} className="px-3 py-8 text-center text-xs text-[#71717A]">
                    No BOQ lines yet — add BOQ items first, then create the BOM from them.
                  </td></tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs font-bold text-[#18181B]">
            Total (sale) {formatCurrency(bomSaleTotal)} · Total (cost) {formatCurrency(bomCostTotal)}
          </p>
        </div>
      )}

      {tab === "dashboard" && (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Income vs Cost (#59) */}
            <div className={CARD}>
              <p className={CARD_LABEL}>Income vs Cost</p>
              <div className="mt-3 space-y-3">
                <div>
                  <div className="flex justify-between text-xs font-bold">
                    <span className="inline-flex items-center gap-1.5 text-emerald-700"><TrendingUp className="w-3.5 h-3.5" /> Income invoiced</span>
                    <span className="tabular-nums">{formatCurrency(money.income)}</span>
                  </div>
                  <div className="mt-1 h-2.5 rounded-full bg-[#F4F4F5] overflow-hidden">
                    <div className="h-full rounded-full bg-[#0D7A5F]" style={{ width: `${Math.min(100, (money.income / barMax) * 100)}%` }} />
                  </div>
                </div>
                <div>
                  <div className="flex justify-between text-xs font-bold">
                    <span className="inline-flex items-center gap-1.5 text-rose-700"><TrendingDown className="w-3.5 h-3.5" /> Actual cost</span>
                    <span className="tabular-nums">{formatCurrency(money.cost)}</span>
                  </div>
                  <div className="mt-1 h-2.5 rounded-full bg-[#F4F4F5] overflow-hidden">
                    <div className="h-full rounded-full bg-rose-500" style={{ width: `${Math.min(100, (money.cost / barMax) * 100)}%` }} />
                  </div>
                </div>
              </div>
              <p className="mt-3 text-[11px] text-[#71717A]">
                Collected {formatCurrency(money.collected)} of {formatCurrency(money.income)} invoiced.
                Cost: {money.costSource}.
                {money.contract > 0 && <> Contract {formatCurrency(money.contract)}, remaining to bill {formatCurrency(money.remainingToBill)}.</>}
              </p>
            </div>

            {/* Profit & Loss + View Report (#59) */}
            <div className={CARD}>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className={CARD_LABEL}>Profit &amp; Loss</p>
                  <p className={cn("mt-1.5 text-2xl font-extrabold tabular-nums", money.profit >= 0 ? "text-emerald-700" : "text-rose-600")}>
                    {formatCurrency(money.profit)}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#71717A]">
                    {money.marginPct === null
                      ? "No income invoiced yet — margin appears with the first invoice."
                      : `${money.marginPct.toFixed(1)}% margin on income invoiced to date.`}
                  </p>
                </div>
                <Scale className="w-5 h-5 text-[#0D7A5F]" />
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" onClick={() => setShowReport((v) => !v)} className={GHOST}>
                  <FileText className="w-3.5 h-3.5" /> {showReport ? "Hide Report" : "View Report"}
                </button>
                <button
                  type="button"
                  className={GHOST}
                  onClick={() =>
                    downloadCsv(`PnL-${project.projectNumber || projectId}.csv`, [
                      ["Project", projectLabel],
                      ["Line", "Amount (PKR)"],
                      ...pnlRows.map(([label, value]) => [label, value]),
                    ])
                  }
                >
                  <Download className="w-3.5 h-3.5" /> CSV
                </button>
                <Link href={`/projects/cost-analysis?project=${encodeURIComponent(projectId)}`} className={GHOST}>
                  Cost Analysis <ArrowUpRight className="w-3.5 h-3.5" />
                </Link>
              </div>
              {showReport && (
                <table className="mt-3 w-full">
                  <tbody className="divide-y divide-[#F4F4F5]">
                    {pnlRows.map(([label, value]) => (
                      <tr key={label} className={label.startsWith("Profit") ? "font-extrabold" : ""}>
                        <td className="py-2 text-xs text-[#27272A]">{label}</td>
                        <td className={cn("py-2 text-right text-xs tabular-nums", value < 0 && "text-rose-600")}>
                          {formatCurrency(value)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          {/* Project position — balance-sheet style (#59) */}
          <div className={CARD}>
            <div className="flex items-center justify-between gap-2">
              <p className={CARD_LABEL}>Project Position (Balance Sheet)</p>
              <Link href="/accounts" className="inline-flex items-center gap-1 text-[11px] font-bold text-[#0D7A5F] hover:underline">
                <Landmark className="w-3.5 h-3.5" /> Company balance sheet in Accounts <ArrowUpRight className="w-3 h-3" />
              </Link>
            </div>
            <div className="mt-3 grid grid-cols-2 lg:grid-cols-5 gap-3">
              {(
                [
                  ["Receivable from customer", money.receivable],
                  ["Retention held", money.retention],
                  ["Advance not adjusted", money.advanceUnadjusted],
                  ["Petty cash balance", money.pettyBalance],
                  ["Remaining to bill", money.remainingToBill],
                ] as [string, number][]
              ).map(([label, value]) => (
                <div key={label} className="rounded-xl bg-[#FAFAFA] border border-[#E4E4E7] p-3">
                  <p className={CARD_LABEL}>{label}</p>
                  <p className="mt-1 text-sm font-extrabold tabular-nums text-[#18181B]">{formatCurrency(value)}</p>
                </div>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className={cn(CARD, "p-0 overflow-hidden")}>
              <div className="flex items-center justify-between px-4 pt-4 pb-2">
                <p className={CARD_LABEL}>Open Invoices ({money.open.length})</p>
                <p className="text-xs font-extrabold tabular-nums">{formatCurrency(money.openTotal)}</p>
              </div>
              {invoiceTable(money.open, "No open invoices — everything invoiced is collected.")}
            </div>
            <div className={cn(CARD, "p-0 overflow-hidden", money.overdue.length > 0 && "border-rose-200")}>
              <div className="flex items-center justify-between px-4 pt-4 pb-2">
                <p className={cn(CARD_LABEL, money.overdue.length > 0 && "text-rose-600 inline-flex items-center gap-1")}>
                  {money.overdue.length > 0 && <AlertCircle className="w-3.5 h-3.5" />}
                  Overdue Invoices ({money.overdue.length})
                </p>
                <p className={cn("text-xs font-extrabold tabular-nums", money.overdue.length > 0 && "text-rose-600")}>
                  {formatCurrency(money.overdueTotal)}
                </p>
              </div>
              {invoiceTable(money.overdue, "Nothing overdue. Invoices without a due date never count as overdue.")}
            </div>
          </div>
        </>
      )}

      {tab === "sales" && (
        <div className={cn(CARD, "p-0 overflow-hidden")}>
          <div className="flex items-center justify-between px-4 pt-4 pb-2">
            <p className={CARD_LABEL}>Sales Transactions — project invoices</p>
            <Link href={`/projects/billing?project=${encodeURIComponent(projectId)}`} className="text-[11px] font-bold text-[#0D7A5F] hover:underline">
              Record Sales in Progress Billing
            </Link>
          </div>
          {invoiceTable(money.live, "No invoices raised on this project yet.")}
        </div>
      )}

      {tab === "purchase" && (
        <div className={cn(CARD, "p-0 overflow-hidden")}>
          <div className="flex items-center justify-between px-4 pt-4 pb-2">
            <p className={CARD_LABEL}>Purchase Transactions — requisitions on this project</p>
            <Link href="/procurement" className="text-[11px] font-bold text-[#0D7A5F] hover:underline">
              Record Purchase in Procurement
            </Link>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px]">
              <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
                <tr>
                  <th className={TH}>Requisition</th><th className={TH}>Requested by</th>
                  <th className={TH}>Priority</th><th className={TH}>Status</th>
                  <th className={cn(TH, "text-right")}>Lines</th><th className={TH}>Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F4F4F5]">
                {requisitions.map((pr) => (
                  <tr key={pr.id} className="hover:bg-emerald-50/40 transition">
                    <td className={cn(TD, "font-bold text-[#0D7A5F]")}>{pr.prNumber || "PR"}</td>
                    <td className={TD}>{pr.requestedBy || "—"}</td>
                    <td className={TD}>{pr.priority || "Normal"}</td>
                    <td className={cn(TD, "capitalize")}>{String(pr.status || "draft").replace(/_/g, " ")}</td>
                    <td className={cn(TD, "text-right tabular-nums")}>{Array.isArray(pr.items) ? pr.items.length : 0}</td>
                    <td className={cn(TD, "text-[#71717A]")}>{formatDate(pr.createdAt)}</td>
                  </tr>
                ))}
                {requisitions.length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-8 text-center text-xs text-[#71717A]">
                    No purchase requisitions linked to this project. (Requisitions are hidden from roles without PR rights.)
                  </td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "other" && (
        <div className={cn(CARD, "p-0 overflow-hidden")}>
          <div className="flex items-center justify-between px-4 pt-4 pb-2">
            <p className={CARD_LABEL}>Other Transactions — expenses &amp; petty</p>
            <Link href={`/projects/expenses?project=${encodeURIComponent(projectId)}`} className="text-[11px] font-bold text-[#0D7A5F] hover:underline">
              Open Expenses &amp; Hisaab
            </Link>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px]">
              <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
                <tr>
                  <th className={TH}>Title</th><th className={TH}>Kind</th><th className={TH}>Category</th>
                  <th className={TH}>By</th><th className={TH}>Date</th>
                  <th className={cn(TH, "text-right")}>Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F4F4F5]">
                {expenses.map((e) => (
                  <tr key={e.id} className="hover:bg-emerald-50/40 transition">
                    <td className={cn(TD, "whitespace-normal font-medium")}>{e.title || "—"}</td>
                    <td className={cn(TD, "capitalize text-[#71717A]")}>{String(e.kind || "expense").replace(/_/g, " ")}</td>
                    <td className={cn(TD, "text-[#71717A]")}>{e.category || "—"}</td>
                    <td className={TD}>{e.spentByName || e.createdBy || "—"}</td>
                    <td className={cn(TD, "text-[#71717A]")}>{formatDate(e.expenseDate || e.createdAt)}</td>
                    <td className={cn(TD, "text-right font-bold tabular-nums")}>{formatCurrency(num(e.amount))}</td>
                  </tr>
                ))}
                {expenses.length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-8 text-center text-xs text-[#71717A]">No expenses or petty entries on this project yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
