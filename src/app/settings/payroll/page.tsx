"use client";

import React, { useState, useEffect } from "react";
import PageHeader from "@/components/layout/PageHeader";
import { Check, CheckCircle2, ChevronDown, Info, Loader2, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { look } from "@/components/ui/Look";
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

  const locked = loading || !!loadError;
  const labelCls = "mb-1.5 block text-[13px] font-medium text-[#27272A]";
  const inputCls = look.input;
  const numInput = (
    value: number,
    onChange: (n: number) => void,
    opts?: { min?: number; max?: number; label?: string }
  ) => (
    <input
      type="number"
      aria-label={opts?.label}
      className={inputCls}
      value={Number.isFinite(value) ? value : 0}
      min={opts?.min ?? 0}
      max={opts?.max}
      step="any"
      disabled={locked}
      onChange={(e) => onChange(Number(e.target.value) || 0)}
    />
  );
  const choice = (name: string, on: boolean, pick: () => void, title: string, note: string) => (
    <label key={title} className={cn("flex cursor-pointer items-start gap-3 rounded-[10px] border px-3.5 py-3 transition focus-within:ring-2 focus-within:ring-[#0D7A5F]", on ? "border-[#0D7A5F] bg-[#F1F9F6]" : "border-[#DFE1E6] bg-white hover:bg-[#FAFBFB]")}>
      <input type="radio" name={name} className="mt-0.5 h-4 w-4 accent-[#0D7A5F]" checked={on} onChange={pick} disabled={locked} />
      <span>
        <span className="block text-sm font-medium text-[#18181B]">{title}</span>
        <span className={cn(look.sub, "block")}>{note}</span>
      </span>
    </label>
  );
  /** One line that shows today's choice and opens to change it. */
  const row = (title: string, now: string, body: React.ReactNode) => (
    <details className="group border-t border-[#F0F1F4] first:border-0">
      <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 text-sm text-[#27272A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F] [&::-webkit-details-marker]:hidden">
        <span>{title}</span>
        <span className="flex items-center gap-1.5 text-right text-[13px] text-[#63636B]">{now} <ChevronDown className="h-4 w-4 shrink-0 transition group-open:rotate-180" /></span>
      </summary>
      <div className="space-y-3 pb-4 pt-1">{body}</div>
    </details>
  );

  if (!canWrite) {
    return (
      <div className="space-y-5">
        <PageHeader clean title="Payroll Settings" />
        <div className="rounded-[14px] bg-[#FDF0D5] px-4 py-3 text-sm text-[#8A5200]">Your role cannot change these settings.</div>
      </div>
    );
  }

  const custom = settings.absentDeductionEnabled && settings.absentDeductionMode === "custom";
  const eobiNow = settings.eobiMode === "manual" ? "Set for each person" : settings.eobiMode === "fixed" ? `PKR ${settings.eobiFixedEmployee.toLocaleString()} from each person` : `${settings.eobiPercentEmployee}% of salary`;

  return (
    <div className="space-y-5">
      <PageHeader
        clean
        breadcrumbs={[{ label: "Settings", href: "/settings" }, { label: "Payroll" }]}
        title="Payroll Settings"
        subtitle="Used for each new payroll. HR can still change them for one run. Finished ones never change."
        actions={
          <>
            {saved && <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[#0A624C]" role="status"><CheckCircle2 className="h-4 w-4" /> Saved</span>}
            <button type="button" onClick={handleSave} disabled={loading || saving || !!loadError} className={look.primary}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {saving ? "Saving…" : "Save"}
            </button>
          </>
        }
      />

      {loadError && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] bg-[#FCE4EA] px-4 py-3 text-sm text-[#B01E42]" role="alert">
          <span>Could not load the saved settings ({loadError}). What you see below is not your saved choice, so saving is off.</span>
          <button type="button" onClick={() => window.location.reload()} className={look.btn}>Retry</button>
        </div>
      )}
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <section className={cn(look.panel, "p-5")}>
          <h2 className={look.title}>Absent days</h2>
          <div className="mt-3 space-y-2" role="radiogroup" aria-label="Absent days">
            {choice("absent-deduction", !settings.absentDeductionEnabled, () => patch({ absentDeductionEnabled: false }), "No deduction", "Full salary. Absence still shows on the slip.")}
            {choice("absent-deduction", settings.absentDeductionEnabled && settings.absentDeductionMode === "full", () => patch({ absentDeductionEnabled: true, absentDeductionMode: "full" }), "One day’s pay for each absence", "Weekly off and holidays never count.")}
            {choice("absent-deduction", custom, () => patch({ absentDeductionEnabled: true, absentDeductionMode: "custom" }), "My own rule", "For example every 2 absences deduct 1 day.")}
          </div>
          {custom && (
            <div className="mt-3 rounded-[10px] bg-[#F6F7F8] p-4">
              <div className="grid grid-cols-2 gap-3">
                <label><span className={labelCls}>Every so many absences</span>{numInput(settings.absentRatioAbsentDays, (n) => patch({ absentRatioAbsentDays: n }), { min: 0.01, max: 31 })}</label>
                <label><span className={labelCls}>Deduct days</span>{numInput(settings.absentRatioDeductDays, (n) => patch({ absentRatioDeductDays: n }), { max: 31 })}</label>
                <label><span className={labelCls}>Free days each month</span>{numInput(settings.absentGraceDays, (n) => patch({ absentGraceDays: n }), { max: 31 })}</label>
                <label><span className={labelCls}>Rounding</span>
                  <select className={inputCls} value={settings.absentRounding} disabled={locked} onChange={(e) => patch({ absentRounding: e.target.value as PayrollSettings["absentRounding"] })}>
                    <option value="whole">Whole days only</option>
                    <option value="exact">Exact share</option>
                  </select>
                </label>
              </div>
              <p className="mt-3 text-[13px] text-[#52525B]">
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
                      {deducted === 1 ? "" : "s"} deducted. 
                    </>
                  );
                })()}
              </p>
            </div>
          )}
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <label><span className={labelCls}>A day&apos;s pay is</span>
              <select className={inputCls} value={settings.absentBasis} disabled={locked} onChange={(e) => patch({ absentBasis: e.target.value as PayrollSettings["absentBasis"] })}>
                <option value="calendar">Salary ÷ calendar days</option>
                <option value="30">Salary ÷ 30</option>
                <option value="26">Salary ÷ 26</option>
              </select>
            </label>
            <label><span className={labelCls}>Approved leave</span>
              <select className={inputCls} value={settings.leavePaid ? "paid" : "unpaid"} disabled={locked} onChange={(e) => patch({ leavePaid: e.target.value === "paid" })}>
                <option value="paid">Paid</option>
                <option value="unpaid">Unpaid, like an absence</option>
              </select>
            </label>
            <label><span className={labelCls}>Weekly off</span>
              <select className={inputCls} value={settings.weeklyOffDay === null ? "" : String(settings.weeklyOffDay)} disabled={locked} onChange={(e) => patch({ weeklyOffDay: e.target.value === "" ? null : Number(e.target.value) })}>
                <option value="">None set</option>
                {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
              </select>
            </label>
            <p className={cn(look.sub, "self-end sm:pb-2")}>Also used in the monthly attendance register.</p>
          </div>
        </section>

        <section className={cn(look.panel, "p-5")}>
          <h2 className={look.title}>Income tax</h2>
          <div className="mt-3 space-y-2" role="radiogroup" aria-label="Income tax">
            {choice("tax-mode", settings.taxMode === "manual", () => patch({ taxMode: "manual" }), "Enter it for each person", "In HRM, Payroll, Payroll setup.")}
            {choice("tax-mode", settings.taxMode === "slab", () => patch({ taxMode: "slab" }), "Work it out from tax slabs", "Tax on monthly gross × 12, then ÷ 12.")}
          </div>
          <div className="mt-3">
            <details className="group" open={settings.taxMode === "slab" || undefined}>
              <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 text-sm text-[#27272A] [&::-webkit-details-marker]:hidden">
                <span>Tax slabs</span>
                <span className="flex items-center gap-1.5 text-[13px] text-[#63636B]">{settings.taxSlabs.length} slabs <ChevronDown className="h-4 w-4 transition group-open:rotate-180" /></span>
              </summary>
              <p className="flex items-start gap-2 rounded-[10px] bg-[#FDF0D5] px-3.5 py-2.5 text-[13px] text-[#8A5200]"><Info className="mt-0.5 h-4 w-4 shrink-0" /> These start from the FY2025-26 slabs. Check them with FBR first. Amounts are income in a year (PKR).</p>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full min-w-[480px]">
                  <thead><tr className="text-left text-[13px] text-[#52525B]"><th className="pb-1.5 font-medium">From</th><th className="pb-1.5 pl-2 font-medium">To</th><th className="pb-1.5 pl-2 font-medium">Fixed tax</th><th className="w-20 pb-1.5 pl-2 font-medium">Then %</th><th><span className="sr-only">Remove</span></th></tr></thead>
                  <tbody>
                    {settings.taxSlabs.map((slab, i) => (
                      <tr key={i}>
                        <td className="py-1">{numInput(slab.from, (n) => patchSlab(i, { from: n }), { label: `Slab ${i + 1}, from` })}</td>
                        <td className="py-1 pl-2"><input type="number" aria-label={`Slab ${i + 1}, to`} className={inputCls} value={slab.to === null ? "" : slab.to} min={0} placeholder="No limit" disabled={locked} onChange={(e) => patchSlab(i, { to: e.target.value === "" ? null : Number(e.target.value) || 0 })} /></td>
                        <td className="py-1 pl-2">{numInput(slab.baseTax, (n) => patchSlab(i, { baseTax: n }), { label: `Slab ${i + 1}, fixed tax` })}</td>
                        <td className="py-1 pl-2">{numInput(slab.ratePercent, (n) => patchSlab(i, { ratePercent: n }), { max: 100, label: `Slab ${i + 1}, percent` })}</td>
                        <td className="py-1 pl-2 text-right"><button type="button" disabled={locked || settings.taxSlabs.length <= 1} onClick={() => patch({ taxSlabs: settings.taxSlabs.filter((_, j) => j !== i) })} aria-label={`Remove slab ${i + 1}`} title="Remove slab" className={look.icon}><Trash2 className="h-4 w-4" /></button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <button type="button" disabled={locked} onClick={() => patch({ taxSlabs: [...settings.taxSlabs, { from: 0, to: null, baseTax: 0, ratePercent: 0 }] })} className={cn(look.btn, "mt-2")}><Plus className="h-4 w-4" /> Add slab</button>
            </details>
          </div>

          <h2 className={cn(look.title, "mt-5")}>EOBI and limits</h2>
          <div className="mt-1">
            {row("EOBI", eobiNow, (
              <>
                <div className="space-y-2" role="radiogroup" aria-label="EOBI">
                  {choice("eobi-mode", settings.eobiMode === "manual", () => patch({ eobiMode: "manual" }), "Enter it for each person", "In HRM, Payroll, Payroll setup.")}
                  {choice("eobi-mode", settings.eobiMode === "fixed", () => patch({ eobiMode: "fixed" }), "Same amount for everyone", "One PKR amount each month.")}
                  {choice("eobi-mode", settings.eobiMode === "percent", () => patch({ eobiMode: "percent" }), "Percent of salary", "With a salary limit if you want one.")}
                </div>
                {settings.eobiMode === "fixed" && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label><span className={labelCls}>Employee pays (PKR a month)</span>{numInput(settings.eobiFixedEmployee, (n) => patch({ eobiFixedEmployee: n }))}</label>
                    <label><span className={labelCls}>Company pays (PKR a month)</span>{numInput(settings.eobiFixedEmployer, (n) => patch({ eobiFixedEmployer: n }))}</label>
                  </div>
                )}
                {settings.eobiMode === "percent" && (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <label><span className={labelCls}>Employee pays %</span>{numInput(settings.eobiPercentEmployee, (n) => patch({ eobiPercentEmployee: n }), { max: 100 })}</label>
                    <label><span className={labelCls}>Company pays %</span>{numInput(settings.eobiPercentEmployer, (n) => patch({ eobiPercentEmployer: n }), { max: 100 })}</label>
                    <label><span className={labelCls}>Salary limit (PKR)</span><input type="number" className={inputCls} value={settings.eobiWageCap === null ? "" : settings.eobiWageCap} min={0} placeholder="No limit" disabled={locked} onChange={(e) => patch({ eobiWageCap: e.target.value === "" ? null : Number(e.target.value) || 0 })} /></label>
                  </div>
                )}
              </>
            ))}
            {row("Most deducted for advances", `${settings.advanceCapPercent}% of salary`, (
              <label className="block"><span className={labelCls}>Percent of gross salary</span>{numInput(settings.advanceCapPercent, (n) => patch({ advanceCapPercent: n }), { max: 100 })}<span className={cn(look.sub, "mt-1.5 block")}>The rest waits for the next month. Usual is 40%.</span></label>
            ))}
            {row("Biggest advance allowed", settings.advanceGrantCapMonths ? `${settings.advanceGrantCapMonths} month${settings.advanceGrantCapMonths === 1 ? "" : "s"} of salary` : "No limit", (
              <label className="block"><span className={labelCls}>Months of salary (0 means no limit)</span>{numInput(settings.advanceGrantCapMonths, (n) => patch({ advanceGrantCapMonths: n }), { max: 24 })}<span className={cn(look.sub, "mt-1.5 block")}>All open advances of one person together cannot go over this.</span></label>
            ))}
            {row("Most deducted for fines", settings.fineCapPercent === null ? "No limit" : `${settings.fineCapPercent}% of salary`, (
              <label className="block"><span className={labelCls}>Percent of gross salary</span><input type="number" className={inputCls} value={settings.fineCapPercent === null ? "" : settings.fineCapPercent} min={0} max={100} placeholder="No limit" disabled={locked} onChange={(e) => patch({ fineCapPercent: e.target.value === "" ? null : Number(e.target.value) || 0 })} /><span className={cn(look.sub, "mt-1.5 block")}>Net pay never goes below zero. The rest waits for the next month.</span></label>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
