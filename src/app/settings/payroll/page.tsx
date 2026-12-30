"use client";

import React, { useState, useEffect } from "react";
import PageHeader from "@/components/layout/PageHeader";
import { Wallet, CheckCircle2, Loader2, Plus, Trash2, Info } from "lucide-react";
import { notify } from "@/lib/notify";
import { useRole } from "@/contexts/RoleContext";
import {
  DEFAULT_PAYROLL_SETTINGS,
  PAYROLL_SETTINGS_KEY,
  PayrollSettings,
  TaxSlab,
  normalizePayrollSettings,
} from "@/lib/payrollSettings";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Settings → Payroll (Muhammad, 2026-12-10: "there should be option and
 * also setters in settings" + "where is the tax settings").
 *
 * Every payroll policy lives here: absent-day deduction, weekly off,
 * income-tax mode + editable slabs, EOBI mode, advance/fine caps.
 * Defaults are the pre-setter behaviour, so nothing changes until an
 * admin flips a switch. The create-payroll drawer can override the
 * absent/tax/EOBI modes for a single run.
 */
export default function PayrollSettingsPage() {
  const { hasPermission } = useRole();
  const canWrite = hasPermission("settings.accounting") || hasPermission("hrm.payroll");
  const [settings, setSettings] = useState<PayrollSettings>({ ...DEFAULT_PAYROLL_SETTINGS });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/app-settings", { cache: "no-store" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Load failed (${res.status})`);
        const raw = data?.settings?.[PAYROLL_SETTINGS_KEY];
        if (raw) {
          setSettings(
            normalizePayrollSettings(typeof raw === "string" ? JSON.parse(raw) : raw)
          );
        }
      } catch (err: any) {
        // Defaults are shown but Save stays disabled (loadError) so a
        // transient load failure can never overwrite the saved policy.
        setLoadError(err?.message || "network error");
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const patch = (p: Partial<PayrollSettings>) => {
    setSettings((prev) => ({ ...prev, ...p }));
    setSaved(false);
  };

  const patchSlab = (index: number, p: Partial<TaxSlab>) => {
    setSettings((prev) => ({
      ...prev,
      taxSlabs: prev.taxSlabs.map((s, i) => (i === index ? { ...s, ...p } : s)),
    }));
    setSaved(false);
  };

  async function handleSave() {
    if (loadError) return notify.error("Settings did not load — retry before saving.");
    setSaving(true);
    setSaved(false);
    try {
      const res = await fetch("/api/app-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: PAYROLL_SETTINGS_KEY,
          value: JSON.stringify(normalizePayrollSettings(settings)),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save payroll settings.");
      setSaved(true);
      notify.success("Payroll settings saved — they apply to the next payroll draft.");
    } catch (err: any) {
      notify.error(err.message || "Could not save payroll settings.");
    } finally {
      setSaving(false);
    }
  }

  const labelCls = "text-[11px] font-bold text-[#18181B] block uppercase tracking-wide";
  const inputCls =
    "w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] text-sm focus:bg-white focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none disabled:opacity-50";
  const radioCls = (active: boolean) =>
    `flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer transition ${
      active ? "border-[#0D7A5F] bg-emerald-50/60" : "border-[#D4D4D8] bg-white hover:bg-[#FAFAFA]"
    }`;
  const numInput = (
    value: number,
    onChange: (n: number) => void,
    opts?: { min?: number; max?: number; step?: string }
  ) => (
    <input
      type="number"
      className={inputCls}
      value={Number.isFinite(value) ? value : 0}
      min={opts?.min ?? 0}
      max={opts?.max}
      step={opts?.step ?? "any"}
      disabled={loading || !!loadError}
      onChange={(e) => onChange(Number(e.target.value) || 0)}
    />
  );

  if (!canWrite) {
    return (
      <div className="space-y-6">
        <PageHeader title="Payroll Settings" />
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-sm text-amber-900">
          You do not have permission to change these settings (needs settings.accounting or hrm.payroll).
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Payroll Settings"
        subtitle="Absent-day deduction, weekly off, income tax slabs, EOBI, and deduction caps."
      />

      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-800 flex flex-wrap items-center justify-between gap-2" role="alert">
          <span>Could not load the saved settings ({loadError}). The values below are defaults, NOT your saved policy — saving is disabled so they cannot overwrite it.</span>
          <button type="button" onClick={() => window.location.reload()} className="rounded-lg bg-rose-700 px-3 py-1.5 text-xs font-bold text-white">Retry</button>
        </div>
      )}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-6 max-w-3xl space-y-7">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-lg bg-[#0D7A5F]/10 flex items-center justify-center shrink-0">
            <Wallet className="w-5 h-5 text-[#0D7A5F]" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-[#18181B]">Payroll policy</h3>
            <p className="text-xs text-[#71717A] mt-1 leading-relaxed">
              These are the defaults for every new payroll draft. When generating a
              payroll, HR can still override the absent deduction, tax mode and EOBI
              mode for that one run. Already-generated payrolls never change.
            </p>
          </div>
        </div>

        {/* Absent-day deduction */}
        <div className="space-y-3">
          <label className={labelCls}>Absent-day salary deduction</label>
          <div className="grid sm:grid-cols-3 gap-2">
            <label className={radioCls(!settings.absentDeductionEnabled)}>
              <input
                type="radio"
                name="absent-deduction"
                className="mt-0.5 accent-[#0D7A5F]"
                checked={!settings.absentDeductionEnabled}
                onChange={() => patch({ absentDeductionEnabled: false })}
                disabled={loading || !!loadError}
              />
              <span>
                <span className="block text-xs font-bold text-[#18181B]">Off (default)</span>
                <span className="block text-[11px] text-[#71717A] mt-0.5 leading-relaxed">
                  Full salary is paid regardless of absent days — how the system has
                  always worked. Attendance still shows on the slip.
                </span>
              </span>
            </label>
            <label
              className={radioCls(
                settings.absentDeductionEnabled && settings.absentDeductionMode === "full"
              )}
            >
              <input
                type="radio"
                name="absent-deduction"
                className="mt-0.5 accent-[#0D7A5F]"
                checked={settings.absentDeductionEnabled && settings.absentDeductionMode === "full"}
                onChange={() =>
                  patch({ absentDeductionEnabled: true, absentDeductionMode: "full" })
                }
                disabled={loading || !!loadError}
              />
              <span>
                <span className="block text-xs font-bold text-[#18181B]">Full — 1 absent = 1 day</span>
                <span className="block text-[11px] text-[#71717A] mt-0.5 leading-relaxed">
                  Each absent day deducts one day&apos;s salary (basis below). Weekly-off
                  days and company holidays are never counted absent.
                </span>
              </span>
            </label>
            <label
              className={radioCls(
                settings.absentDeductionEnabled && settings.absentDeductionMode === "custom"
              )}
            >
              <input
                type="radio"
                name="absent-deduction"
                className="mt-0.5 accent-[#0D7A5F]"
                checked={
                  settings.absentDeductionEnabled && settings.absentDeductionMode === "custom"
                }
                onChange={() =>
                  patch({ absentDeductionEnabled: true, absentDeductionMode: "custom" })
                }
                disabled={loading || !!loadError}
              />
              <span>
                <span className="block text-xs font-bold text-[#18181B]">Custom formula</span>
                <span className="block text-[11px] text-[#71717A] mt-0.5 leading-relaxed">
                  Set your own rule below — for example every 2 absent days deduct
                  only 1 day, with optional free grace days.
                </span>
              </span>
            </label>
          </div>
          {settings.absentDeductionEnabled && settings.absentDeductionMode === "custom" && (
            <div className="rounded-lg border border-[#0D7A5F]/30 bg-emerald-50/50 p-3 space-y-3">
              <div className="grid sm:grid-cols-4 gap-3">
                <div className="space-y-1.5">
                  <label className={labelCls}>Every … absent days</label>
                  {numInput(
                    settings.absentRatioAbsentDays,
                    (n) => patch({ absentRatioAbsentDays: n }),
                    { min: 0.01, max: 31, step: "any" }
                  )}
                </div>
                <div className="space-y-1.5">
                  <label className={labelCls}>Deduct … days</label>
                  {numInput(
                    settings.absentRatioDeductDays,
                    (n) => patch({ absentRatioDeductDays: n }),
                    { min: 0, max: 31, step: "any" }
                  )}
                </div>
                <div className="space-y-1.5">
                  <label className={labelCls}>Grace days free / month</label>
                  {numInput(settings.absentGraceDays, (n) => patch({ absentGraceDays: n }), {
                    min: 0,
                    max: 31,
                    step: "any",
                  })}
                </div>
                <div className="space-y-1.5">
                  <label className={labelCls}>Rounding</label>
                  <select
                    className={inputCls}
                    value={settings.absentRounding}
                    disabled={loading || !!loadError}
                    onChange={(e) =>
                      patch({ absentRounding: e.target.value as PayrollSettings["absentRounding"] })
                    }
                  >
                    <option value="whole">Whole days only</option>
                    <option value="exact">Exact proportion</option>
                  </select>
                </div>
              </div>
              <p className="text-[11px] text-[#3F6212] leading-relaxed">
                {(() => {
                  const x = settings.absentRatioAbsentDays || 0;
                  const y = settings.absentRatioDeductDays || 0;
                  const g = settings.absentGraceDays || 0;
                  const exampleAbsent = g + x + (x > 1 ? 1 : 0);
                  const chargeable = Math.max(0, exampleAbsent - g);
                  const deducted =
                    x > 0
                      ? settings.absentRounding === "exact"
                        ? Math.round(((chargeable / x) * y) * 100) / 100
                        : Math.floor(chargeable / x) * y
                      : 0;
                  return (
                    <>
                      Rule: every <strong>{x}</strong> absent day{x === 1 ? "" : "s"} deduct{" "}
                      <strong>{y}</strong> day{y === 1 ? "" : "s"}
                      {g > 0 ? (
                        <>
                          , first <strong>{g}</strong> absent day{g === 1 ? "" : "s"} free
                        </>
                      ) : null}{" "}
                      ({settings.absentRounding === "exact" ? "exact proportion" : "whole days only"}
                      ). Example: {exampleAbsent} absent → {deducted} day
                      {deducted === 1 ? "" : "s"} deducted. The working shows on the payroll
                      preview and the salary slip.
                    </>
                  );
                })()}
              </p>
            </div>
          )}
          <div className="grid sm:grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <label className={labelCls}>Per-day rate basis</label>
              <select
                className={inputCls}
                value={settings.absentBasis}
                disabled={loading || !!loadError}
                onChange={(e) => patch({ absentBasis: e.target.value as PayrollSettings["absentBasis"] })}
              >
                <option value="calendar">Salary ÷ calendar days in month</option>
                <option value="30">Salary ÷ 30</option>
                <option value="26">Salary ÷ 26</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <label className={labelCls}>Approved leave days</label>
              <select
                className={inputCls}
                value={settings.leavePaid ? "paid" : "unpaid"}
                disabled={loading || !!loadError}
                onChange={(e) => patch({ leavePaid: e.target.value === "paid" })}
              >
                <option value="paid">Paid (no deduction)</option>
                <option value="unpaid">Unpaid (deduct like absent)</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <label className={labelCls}>Weekly-off day</label>
              <select
                className={inputCls}
                value={settings.weeklyOffDay === null ? "" : String(settings.weeklyOffDay)}
                disabled={loading || !!loadError}
                onChange={(e) =>
                  patch({ weeklyOffDay: e.target.value === "" ? null : Number(e.target.value) })
                }
              >
                <option value="">None set</option>
                {WEEKDAYS.map((d, i) => (
                  <option key={d} value={i}>
                    {d}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-[#71717A]">
                Also drives the WO column in the Monthly Register.
              </p>
            </div>
          </div>
        </div>

        {/* Income tax */}
        <div className="space-y-3 border-t border-[#E4E4E7] pt-6">
          <label className={labelCls}>Income tax settings (Sec 149 withholding)</label>
          <div className="grid sm:grid-cols-2 gap-2">
            <label className={radioCls(settings.taxMode === "manual")}>
              <input
                type="radio"
                name="tax-mode"
                className="mt-0.5 accent-[#0D7A5F]"
                checked={settings.taxMode === "manual"}
                onChange={() => patch({ taxMode: "manual" })}
                disabled={loading || !!loadError}
              />
              <span>
                <span className="block text-xs font-bold text-[#18181B]">Manual per-employee amounts</span>
                <span className="block text-[11px] text-[#71717A] mt-0.5 leading-relaxed">
                  Each employee&apos;s monthly tax is typed in HRM → Payroll → Payroll
                  Setup. This is how the system has always worked.
                </span>
              </span>
            </label>
            <label className={radioCls(settings.taxMode === "slab")}>
              <input
                type="radio"
                name="tax-mode"
                className="mt-0.5 accent-[#0D7A5F]"
                checked={settings.taxMode === "slab"}
                onChange={() => patch({ taxMode: "slab" })}
                disabled={loading || !!loadError}
              />
              <span>
                <span className="block text-xs font-bold text-[#18181B]">Auto — calculate from slabs</span>
                <span className="block text-[11px] text-[#71717A] mt-0.5 leading-relaxed">
                  Monthly withholding = slab tax on (monthly gross × 12) ÷ 12,
                  rounded to the nearest rupee.
                </span>
              </span>
            </label>
          </div>

          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 flex items-start gap-2">
            <Info className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <p className="text-[11px] text-amber-900 leading-relaxed">
              The slab table below is seeded with Pakistan salaried slabs FY2025-26 as
              defaults — <strong>verify against current FBR slabs and edit as needed</strong>.
              Amounts are annual taxable income (PKR).
            </p>
          </div>

          <div className="overflow-x-auto rounded-lg border border-[#E4E4E7]">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#F4F4F5] text-[#71717A]">
                <tr>
                  <th className="p-2.5 font-semibold">Annual income from</th>
                  <th className="p-2.5 font-semibold">To (blank = no limit)</th>
                  <th className="p-2.5 font-semibold">Base tax (PKR/year)</th>
                  <th className="p-2.5 font-semibold">Rate % on excess</th>
                  <th className="p-2.5 font-semibold text-right"> </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7]">
                {settings.taxSlabs.map((slab, i) => (
                  <tr key={i}>
                    <td className="p-1.5">{numInput(slab.from, (n) => patchSlab(i, { from: n }))}</td>
                    <td className="p-1.5">
                      <input
                        type="number"
                        className={inputCls}
                        value={slab.to === null ? "" : slab.to}
                        min={0}
                        placeholder="No limit"
                        disabled={loading || !!loadError}
                        onChange={(e) =>
                          patchSlab(i, {
                            to: e.target.value === "" ? null : Number(e.target.value) || 0,
                          })
                        }
                      />
                    </td>
                    <td className="p-1.5">{numInput(slab.baseTax, (n) => patchSlab(i, { baseTax: n }))}</td>
                    <td className="p-1.5">
                      {numInput(slab.ratePercent, (n) => patchSlab(i, { ratePercent: n }), { max: 100 })}
                    </td>
                    <td className="p-1.5 text-right">
                      <button
                        type="button"
                        disabled={loading || !!loadError || settings.taxSlabs.length <= 1}
                        onClick={() =>
                          patch({ taxSlabs: settings.taxSlabs.filter((_, j) => j !== i) })
                        }
                        className="p-1.5 rounded-lg text-rose-600 hover:bg-rose-50 disabled:opacity-30"
                        title="Remove slab"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button
            type="button"
            disabled={loading || !!loadError}
            onClick={() =>
              patch({
                taxSlabs: [
                  ...settings.taxSlabs,
                  { from: 0, to: null, baseTax: 0, ratePercent: 0 },
                ],
              })
            }
            className="px-3 py-1.5 rounded-lg border border-[#D4D4D8] text-xs font-semibold inline-flex items-center gap-1.5 hover:bg-[#FAFAFA] disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" /> Add slab
          </button>
        </div>

        {/* EOBI */}
        <div className="space-y-3 border-t border-[#E4E4E7] pt-6">
          <label className={labelCls}>EOBI / PESSI settings</label>
          <div className="grid sm:grid-cols-3 gap-2">
            {(
              [
                ["manual", "Manual per-employee", "Amounts typed in Payroll Setup."],
                ["fixed", "Fixed amount for all", "Same PKR amount for every employee."],
                ["percent", "% of salary", "Percentage of gross, optional wage cap."],
              ] as const
            ).map(([mode, title, desc]) => (
              <label key={mode} className={radioCls(settings.eobiMode === mode)}>
                <input
                  type="radio"
                  name="eobi-mode"
                  className="mt-0.5 accent-[#0D7A5F]"
                  checked={settings.eobiMode === mode}
                  onChange={() => patch({ eobiMode: mode })}
                  disabled={loading || !!loadError}
                />
                <span>
                  <span className="block text-xs font-bold text-[#18181B]">{title}</span>
                  <span className="block text-[11px] text-[#71717A] mt-0.5 leading-relaxed">{desc}</span>
                </span>
              </label>
            ))}
          </div>
          {settings.eobiMode === "fixed" && (
            <div className="grid sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className={labelCls}>Employee share (PKR/month)</label>
                {numInput(settings.eobiFixedEmployee, (n) => patch({ eobiFixedEmployee: n }))}
              </div>
              <div className="space-y-1.5">
                <label className={labelCls}>Employer share (PKR/month)</label>
                {numInput(settings.eobiFixedEmployer, (n) => patch({ eobiFixedEmployer: n }))}
              </div>
            </div>
          )}
          {settings.eobiMode === "percent" && (
            <div className="grid sm:grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <label className={labelCls}>Employee % of salary</label>
                {numInput(settings.eobiPercentEmployee, (n) => patch({ eobiPercentEmployee: n }), { max: 100 })}
              </div>
              <div className="space-y-1.5">
                <label className={labelCls}>Employer % of salary</label>
                {numInput(settings.eobiPercentEmployer, (n) => patch({ eobiPercentEmployer: n }), { max: 100 })}
              </div>
              <div className="space-y-1.5">
                <label className={labelCls}>Wage cap (PKR, blank = none)</label>
                <input
                  type="number"
                  className={inputCls}
                  value={settings.eobiWageCap === null ? "" : settings.eobiWageCap}
                  min={0}
                  placeholder="No cap"
                  disabled={loading || !!loadError}
                  onChange={(e) =>
                    patch({ eobiWageCap: e.target.value === "" ? null : Number(e.target.value) || 0 })
                  }
                />
              </div>
            </div>
          )}
        </div>

        {/* Caps */}
        <div className="space-y-3 border-t border-[#E4E4E7] pt-6">
          <label className={labelCls}>Deduction caps</label>
          <div className="grid sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className={labelCls}>Advance recovery cap (% of gross)</label>
              {numInput(settings.advanceCapPercent, (n) => patch({ advanceCapPercent: n }), { max: 100 })}
              <p className="text-[11px] text-[#71717A]">
                At most this much of a salary is recovered against advances each cycle
                (default 40%). The rest carries forward.
              </p>
            </div>
            <div className="space-y-1.5">
              <label className={labelCls}>Advance grant cap (months of salary, 0 = none)</label>
              {numInput(settings.advanceGrantCapMonths, (n) => patch({ advanceGrantCapMonths: n }), { max: 24 })}
              <p className="text-[11px] text-[#71717A]">
                Total outstanding advances for one employee cannot exceed this
                many months of their salary when a new advance is granted
                (default 1). Set 0 to remove the grant cap.
              </p>
            </div>
            <div className="space-y-1.5">
              <label className={labelCls}>Fine deduction cap (% of gross, blank = none)</label>
              <input
                type="number"
                className={inputCls}
                value={settings.fineCapPercent === null ? "" : settings.fineCapPercent}
                min={0}
                max={100}
                placeholder="No cap"
                disabled={loading || !!loadError}
                onChange={(e) =>
                  patch({ fineCapPercent: e.target.value === "" ? null : Number(e.target.value) || 0 })
                }
              />
              <p className="text-[11px] text-[#71717A]">
                Fines are always capped so net pay never goes below zero; any
                remainder stays active for the next cycle.
              </p>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3 border-t border-[#E4E4E7] pt-5">
          <button
            type="button"
            onClick={handleSave}
            disabled={loading || saving || !!loadError}
            className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-[#D4D4D8] text-white rounded-lg text-xs font-bold transition inline-flex items-center gap-1.5"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
            {saving ? "Saving…" : "Save payroll settings"}
          </button>
          {saved && (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700">
              <CheckCircle2 className="w-4 h-4" /> Saved
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
