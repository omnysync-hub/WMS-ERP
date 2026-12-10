"use client";

import React, { useState, useMemo, useEffect, useCallback } from "react";
import SideDrawer from "@/components/ui/SideDrawer";
import { formatCurrency } from "@/lib/utils";
import { MONTH_NAMES, currentPktMonth } from "@/lib/payrollAttendance";
import type { EobiMode, PayrollRunOptions, TaxMode } from "@/lib/payrollSettings";
import { describeAbsentWorking } from "@/lib/payrollSettings";
import {
  Users,
  AlertCircle,
  CheckCircle2,
  Play,
  Clock,
  ShieldCheck,
  Info,
  Loader2,
} from "lucide-react";

interface CreatePayrollDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  existingRuns: any[];
  onRunCreated: (run: any) => void;
}

/**
 * Create payroll draft (2026-12-10 rebuild).
 *
 * The preview is computed by the SERVER with the exact same code that
 * generates the draft (POST /api/hrm/payroll action=preview), for the
 * exact calendar month picked — attendance counts are period-bounded
 * snapshot numbers, not "latest punches ever". Generation-time options
 * (absent deduction, tax mode, EOBI mode) initialise from
 * Settings → Payroll and can be overridden for this one run; changing
 * them recomputes the preview live.
 */
export default function CreatePayrollDrawer({
  isOpen,
  onClose,
  existingRuns = [],
  onRunCreated,
}: CreatePayrollDrawerProps) {
  const now = useMemo(() => currentPktMonth(), []);
  const [year, setYear] = useState(now.year);
  const [month, setMonth] = useState(now.month);
  const [options, setOptions] = useState<PayrollRunOptions>({});
  const [preview, setPreview] = useState<any>(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const periodLabel = `${MONTH_NAMES[month]} ${year}`;
  const existingRunForPeriod = useMemo(
    () => existingRuns.find((r) => r.period?.toLowerCase() === periodLabel.toLowerCase()),
    [existingRuns, periodLabel]
  );

  const loadPreview = useCallback(async () => {
    if (!isOpen) return;
    setIsLoadingPreview(true);
    setErrorMsg("");
    try {
      const res = await fetch("/api/hrm/payroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "preview", year, month, options }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not load the payroll preview.");
      setPreview(data);
    } catch (err: any) {
      setErrorMsg(err.message || "Could not load the payroll preview.");
      setPreview(null);
    } finally {
      setIsLoadingPreview(false);
    }
  }, [isOpen, year, month, options]);

  useEffect(() => {
    loadPreview();
  }, [loadPreview]);

  // Effective options = settings defaults (from preview) merged with the
  // per-run overrides chosen here.
  const effective = preview?.effectiveOptions || {};
  const absentOn =
    options.absentDeductionEnabled ?? effective.absentDeductionEnabled ?? false;
  const taxMode: TaxMode = options.taxMode ?? effective.taxMode ?? "manual";
  const eobiMode: EobiMode = options.eobiMode ?? effective.eobiMode ?? "manual";

  const rows: any[] = preview?.rows || [];
  const excluded: any[] = preview?.excluded || [];
  const totals = preview?.totals || { totalGross: 0, totalDeductions: 0, totalNet: 0 };
  const erroredRows = rows.filter((r) => r.error);

  const handleGenerate = async () => {
    try {
      setIsSubmitting(true);
      setErrorMsg("");
      const res = await fetch("/api/hrm/payroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "calculate_draft",
          year,
          month,
          overwrite: existingRunForPeriod?.status === "Draft",
          options,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to generate payroll draft");
      onRunCreated(data);
      onClose();
    } catch (err: any) {
      setErrorMsg(err.message || "An unexpected error occurred");
    } finally {
      setIsSubmitting(false);
    }
  };

  const selectCls =
    "w-full h-9 px-3 bg-white border border-[#E4E4E7] rounded-lg font-semibold text-xs text-[#18181B] focus:outline-hidden disabled:opacity-50";
  const money = (n: number) =>
    n > 0 ? (
      <span className="text-rose-600 font-semibold">-{formatCurrency(n)}</span>
    ) : (
      <span className="text-zinc-400">PKR 0</span>
    );

  return (
    <SideDrawer
      isOpen={isOpen}
      onClose={onClose}
      title="Create Monthly Payroll Draft"
      subtitle="Preview is calculated by the server for the exact month — attendance, fines, tax and EOBI included"
      width="max-w-4xl"
    >
      <div className="space-y-5 text-xs text-[#18181B]">
        {errorMsg && (
          <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {existingRunForPeriod && (
          <div
            className={`p-3 rounded-xl border flex items-start gap-2.5 ${
              existingRunForPeriod.status === "Draft"
                ? "bg-amber-50 border-amber-200 text-amber-900"
                : "bg-rose-50 border-rose-200 text-rose-900"
            }`}
          >
            <Info className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">
                Payroll cycle for &apos;{periodLabel}&apos; already exists ({existingRunForPeriod.status})
              </p>
              <p className="text-[11px] text-zinc-600 mt-0.5">
                {existingRunForPeriod.status === "Draft"
                  ? "Proceeding will recalculate and refresh the existing Draft cycle with the latest attendance, fines and advances."
                  : "This cycle is already finalized or disbursed. Generating a new run for this period is blocked."}
              </p>
            </div>
          </div>
        )}

        {/* Period + generation-time options */}
        <div className="bg-[#F9FAFB] p-4 rounded-xl border border-[#EDEDED] space-y-3">
          <label className="font-bold text-[#18181B] block">Payroll month</label>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            <select
              value={month}
              onChange={(e) => setMonth(Number(e.target.value))}
              className={selectCls}
              aria-label="Payroll month"
            >
              {MONTH_NAMES.map((name, i) => (
                <option key={name} value={i}>
                  {name}
                </option>
              ))}
            </select>
            <select
              value={year}
              onChange={(e) => setYear(Number(e.target.value))}
              className={selectCls}
              aria-label="Payroll year"
            >
              {[now.year - 1, now.year, now.year + 1].map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
            <label className="flex items-center gap-2 h-9 px-3 bg-white border border-[#E4E4E7] rounded-lg font-semibold cursor-pointer">
              <input
                type="checkbox"
                className="accent-[#0D7A5F]"
                checked={absentOn}
                onChange={(e) =>
                  setOptions((o) => ({ ...o, absentDeductionEnabled: e.target.checked }))
                }
              />
              Deduct absent days
            </label>
            <select
              value={taxMode}
              onChange={(e) => setOptions((o) => ({ ...o, taxMode: e.target.value as TaxMode }))}
              className={selectCls}
              aria-label="Tax mode for this run"
              title="Income tax mode for this run"
            >
              <option value="manual">Tax: manual amounts</option>
              <option value="slab">Tax: auto slabs</option>
            </select>
            <select
              value={eobiMode}
              onChange={(e) => setOptions((o) => ({ ...o, eobiMode: e.target.value as EobiMode }))}
              className={selectCls}
              aria-label="EOBI mode for this run"
              title="EOBI mode for this run"
            >
              <option value="manual">EOBI: manual amounts</option>
              <option value="fixed">EOBI: fixed for all</option>
              <option value="percent">EOBI: % of salary</option>
            </select>
          </div>
          <p className="text-[11px] text-[#71717A] leading-relaxed">
            Defaults come from <strong>Settings → Payroll</strong> (absent basis, weekly
            off, tax slabs, EOBI values, caps). Changing the options above applies to
            this run only and recomputes the preview. Deductions: advance recovery
            (capped), staff fines due by month-end, income tax, EOBI — set manual
            amounts in Payroll Setup.
          </p>
        </div>

        {/* Aggregate KPIs */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <div className="bg-[#F9FAFB] p-3 rounded-xl border border-[#EDEDED] space-y-1">
            <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">Eligible Staff</span>
            <p className="text-base font-bold text-[#18181B] font-mono">{rows.length}</p>
            {excluded.length > 0 && (
              <span className="text-[10px] text-amber-700 font-semibold">
                {excluded.length} excluded (no salary)
              </span>
            )}
          </div>
          <div className="bg-[#F9FAFB] p-3 rounded-xl border border-[#EDEDED] space-y-1">
            <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">Total Gross</span>
            <p className="text-base font-bold text-[#18181B] font-mono">{formatCurrency(totals.totalGross)}</p>
          </div>
          <div className="bg-[#F9FAFB] p-3 rounded-xl border border-[#EDEDED] space-y-1">
            <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">Total Deductions</span>
            <p className="text-base font-bold text-rose-600 font-mono">-{formatCurrency(totals.totalDeductions)}</p>
          </div>
          <div className="bg-emerald-50 p-3 rounded-xl border border-emerald-200 space-y-1">
            <span className="text-[10px] uppercase font-bold text-emerald-800 tracking-wider">Estimated Net</span>
            <p className="text-base font-bold text-[#0D7A5F] font-mono">{formatCurrency(totals.totalNet)}</p>
          </div>
        </div>

        {erroredRows.length > 0 && (
          <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl space-y-1">
            {erroredRows.map((r) => (
              <p key={r.employee.id} className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" /> {r.error}
              </p>
            ))}
          </div>
        )}

        {/* Preview table */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h4 className="font-bold text-xs text-[#18181B] uppercase tracking-wider">
              {periodLabel} — Salary &amp; Attendance Preview ({rows.length})
            </h4>
            {isLoadingPreview && (
              <span className="inline-flex items-center gap-1 text-[11px] text-[#71717A]">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Calculating…
              </span>
            )}
          </div>

          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-2xs overflow-hidden">
            <div className="overflow-x-auto max-h-[340px]">
              <table className="w-full text-xs text-left">
                <thead className="bg-[#F4F4F5] text-[#71717A] border-b border-[#E4E4E7] sticky top-0">
                  <tr>
                    <th className="p-2.5 font-semibold">Employee</th>
                    <th className="p-2.5 font-semibold">Attendance ({periodLabel})</th>
                    <th className="p-2.5 font-semibold">Gross</th>
                    <th className="p-2.5 font-semibold">Absent / Leave Ded.</th>
                    <th className="p-2.5 font-semibold">Advance</th>
                    <th className="p-2.5 font-semibold">Fine</th>
                    <th className="p-2.5 font-semibold">Tax</th>
                    <th className="p-2.5 font-semibold">EOBI</th>
                    <th className="p-2.5 font-semibold text-right">Net Payable</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {rows.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="p-6 text-center text-[#71717A]">
                        {isLoadingPreview
                          ? "Calculating preview…"
                          : "No salaried active employees found. Set salaries in Payroll Setup first."}
                      </td>
                    </tr>
                  ) : (
                    rows.map((row) => (
                      <tr key={row.employee.id} className="hover:bg-[#F9FAFB] transition">
                        <td className="p-2.5">
                          <p className="font-bold text-[#18181B]">{row.employee.name}</p>
                          <p className="text-[10px] text-[#71717A]">
                            {row.employee.designation || row.employee.role} · {row.employee.department}
                          </p>
                        </td>
                        <td className="p-2.5">
                          <span className="inline-flex items-center gap-1 font-mono font-semibold text-[#18181B] bg-zinc-100 px-2 py-0.5 rounded text-[11px]">
                            <Clock className="w-3 h-3 text-[#71717A]" />
                            {row.presentDays} present · {row.absentDays} absent
                            {row.leaveDays > 0 ? ` · ${row.leaveDays} leave` : ""}
                          </span>
                          <p className="text-[10px] text-[#71717A] mt-0.5">{row.punchCount} punches in month</p>
                        </td>
                        <td className="p-2.5 font-mono font-semibold">{formatCurrency(row.grossSalary)}</td>
                        <td className="p-2.5 font-mono">
                          {money((row.absentDeduction || 0) + (row.leaveDeduction || 0))}
                          {row.absentWorking && row.absentWorking.mode !== "off" && (
                            <p className="text-[10px] text-[#71717A] mt-0.5 font-sans leading-snug">
                              {describeAbsentWorking(row.absentWorking)}
                            </p>
                          )}
                        </td>
                        <td className="p-2.5 font-mono">{money(row.advanceDeduction)}</td>
                        <td className="p-2.5 font-mono">{money(row.fineDeduction)}</td>
                        <td className="p-2.5 font-mono">{money(row.taxDeduction)}</td>
                        <td className="p-2.5 font-mono">{money(row.eobiDeduction)}</td>
                        <td className="p-2.5 font-mono font-bold text-right text-[#0D7A5F]">
                          {formatCurrency(row.netSalary)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {excluded.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 space-y-1">
              <p className="font-bold text-amber-900 flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5" /> Excluded from this payroll ({excluded.length})
              </p>
              <p className="text-[11px] text-amber-800 leading-relaxed">
                {excluded.map((e) => e.name).join(", ")} — no salary set. Set salaries in
                Payroll Setup to include them.
              </p>
            </div>
          )}
        </div>

        <div className="bg-emerald-50 border border-emerald-200 p-3.5 rounded-xl text-emerald-950 text-[11px] space-y-1">
          <p className="font-bold flex items-center gap-1.5 text-emerald-900">
            <ShieldCheck className="w-4 h-4 text-emerald-700" />
            Safe Draft Creation Workflow
          </p>
          <p className="text-emerald-800 leading-relaxed">
            Generating creates a Draft only — attendance counts, fines and deductions
            are frozen on each slip, lines stay editable while Draft, and nothing
            posts to the ledger or bank until the cycle is approved and disbursed.
          </p>
        </div>

        <div className="flex items-center justify-end gap-2 pt-3 border-t border-[#EDEDED]">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] transition"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleGenerate}
            disabled={
              isSubmitting ||
              isLoadingPreview ||
              rows.length === 0 ||
              erroredRows.length > 0 ||
              (existingRunForPeriod && existingRunForPeriod.status !== "Draft")
            }
            className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-zinc-300 text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs cursor-pointer"
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            {isSubmitting
              ? "Calculating Payroll..."
              : existingRunForPeriod?.status === "Draft"
                ? "Recalculate & Update Draft"
                : "Confirm & Generate Draft"}
          </button>
        </div>
      </div>
    </SideDrawer>
  );
}
