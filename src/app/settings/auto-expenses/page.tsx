"use client";

import React, { useState, useEffect } from "react";
import PageHeader from "@/components/layout/PageHeader";
import { Wallet, CheckCircle2, Loader2 } from "lucide-react";
import { notify } from "@/lib/notify";
import { useRole } from "@/contexts/RoleContext";
import { pushSharedSettings } from "@/lib/sharedSettings";
import {
  DEFAULT_COMMISSION_RATES,
  COMMISSION_RATE_KEYS,
  type CommissionRates,
} from "@/lib/services/CommissionCalculator";

const COMMISSION_FIELDS: Array<{
  key: keyof CommissionRates;
  label: string;
  hint?: string;
}> = [
  { key: "acFittingFlat", label: "AC fitting — flat commission (PKR)", hint: "Paid once per job at or above the AC fitting threshold. No commission below it." },
  { key: "acFittingThreshold", label: "AC fitting threshold (number of ACs)" },
  { key: "dismantlePerAc", label: "Dismantle commission (PKR per AC)" },
  { key: "weldingPerAc", label: "Welding commission (PKR per AC)" },
  { key: "outdoorStandPerAc", label: "Outdoor stand commission (PKR per AC)" },
  { key: "customerBracketLabour", label: "Customer's own bracket, labour (PKR per piece)" },
  { key: "applianceInstallFlat", label: "Washing machine / kitchen appliance installs — flat commission (PKR)", hint: "Paid once per job at or above the appliance threshold. No commission below it." },
  { key: "applianceThreshold", label: "Appliance install threshold (number of installs)" },
  { key: "copperPipePerFoot", label: "Copper pipe commission (PKR per foot)" },
  { key: "copperPipeHighPerFoot", label: "Copper pipe — high rate (PKR per foot)", hint: "Replaces the standard per-foot rate for the whole job when its copper pipe exceeds the tier below." },
  { key: "copperPipeTierFeet", label: "Copper pipe tier threshold (feet)" },
  { key: "drainPipePerFoot", label: "Drain pipe commission (PKR per foot)" },
  { key: "wallCuttingPerFoot", label: "Wall cutting commission (PKR per foot)", hint: "Applies when a wall-cutting line is added to the job." },
  { key: "coreCutterEach", label: "Core cutter commission (PKR per hole)" },
  { key: "inWarrantyComplaint", label: "In-warranty complaint commission (PKR)", hint: "Reference amount — claimed manually by the technician (category Commission), as complaints carry no warranty flag on the job." },
  { key: "outWarrantyComplaint", label: "Out-of-warranty complaint commission (PKR)", hint: "Reference amount — claimed manually by the technician (category Commission)." },
];

const FOOD_KEY = "food_expense_per_day";
const PETROL_KEY = "petrol_rate_per_km";
const PETROL_MAX_KM_KEY = "petrol_max_km_per_day";
const PETROL_MAX_AMOUNT_KEY = "petrol_max_amount_per_day";
const FOOD_MAX_KEY = "food_max_per_day";
const COMMISSION_KEY = "tech_commission_rates";

/**
 * Auto Expenses settings (client batch 2026-11-30).
 *
 * Client-owned rates that drive the automatic technician expenses:
 *  - Food: everyone marked present on a day automatically gets this
 *    amount as a food expense for that day.
 *  - Petrol: bike kilometres for a day (ending meter reading − starting
 *    reading; today's ending becomes tomorrow's starting) × this rate
 *    automatically becomes the rider's petrol expense.
 * Both are stored as AppSetting scalars and read by AutoExpenseService.
 * Empty / 0 turns the feature off. Expenses appear as pending claims in
 * the normal expense clearance queue — nothing is paid automatically.
 */
export default function AutoExpensesSettingsPage() {
  const { hasPermission } = useRole();
  const canWrite = hasPermission("settings.accounting") || hasPermission("jobs.manage");
  const [food, setFood] = useState("");
  const [petrol, setPetrol] = useState("");
  const [petrolMaxKm, setPetrolMaxKm] = useState("");
  const [petrolMaxAmount, setPetrolMaxAmount] = useState("");
  const [foodMax, setFoodMax] = useState("");
  const [commission, setCommission] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      COMMISSION_RATE_KEYS.map((k) => [k, String(DEFAULT_COMMISSION_RATES[k])])
    )
  );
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
        const foodValue = data?.settings?.[FOOD_KEY];
        const petrolValue = data?.settings?.[PETROL_KEY];
        if (typeof foodValue === "string") setFood(foodValue);
        if (typeof petrolValue === "string") setPetrol(petrolValue);
        const petrolMaxKmValue = data?.settings?.[PETROL_MAX_KM_KEY];
        const petrolMaxAmountValue = data?.settings?.[PETROL_MAX_AMOUNT_KEY];
        const foodMaxValue = data?.settings?.[FOOD_MAX_KEY];
        if (typeof petrolMaxKmValue === "string") setPetrolMaxKm(petrolMaxKmValue);
        if (typeof petrolMaxAmountValue === "string") setPetrolMaxAmount(petrolMaxAmountValue);
        if (typeof foodMaxValue === "string") setFoodMax(foodMaxValue);
        const rawCommission = data?.settings?.[COMMISSION_KEY];
        const parsed =
          typeof rawCommission === "string"
            ? (() => {
                try {
                  return JSON.parse(rawCommission);
                } catch {
                  return null;
                }
              })()
            : rawCommission;
        if (parsed && typeof parsed === "object") {
          setCommission((prev) => {
            const next = { ...prev };
            for (const k of COMMISSION_RATE_KEYS) {
              const v = (parsed as Record<string, unknown>)[k];
              if (typeof v === "number" && Number.isFinite(v)) next[k] = String(v);
            }
            return next;
          });
        }
      } catch (err: any) {
        setLoadError(err?.message || "network error");
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  async function handleSave() {
    if (loadError) return notify.error("Settings did not load — retry before saving.");
    // Validate EVERYTHING before any write (B4), then save all six keys in
    // one atomic batch — no partial state behind a generic error.
    const numeric: Array<[string, string, string]> = [
      [FOOD_KEY, food, "Food amount"],
      [PETROL_KEY, petrol, "Petrol rate"],
      [PETROL_MAX_KM_KEY, petrolMaxKm, "Petrol max km/day"],
      [PETROL_MAX_AMOUNT_KEY, petrolMaxAmount, "Petrol max amount/day"],
      [FOOD_MAX_KEY, foodMax, "Food max/day"],
    ];
    for (const [, value, label] of numeric) {
      const trimmed = value.trim();
      if (trimmed && (!Number.isFinite(Number(trimmed)) || Number(trimmed) < 0)) {
        return notify.error(`${label} must be a number of 0 or more. Nothing was saved.`);
      }
    }
    const rates: Record<string, number> = {};
    for (const k of COMMISSION_RATE_KEYS) {
      const n = Number(commission[k]);
      if (!Number.isFinite(n) || n < 0) {
        return notify.error("Every commission rate must be a number of 0 or more. Nothing was saved.");
      }
      rates[k] = n;
    }
    setSaving(true);
    setSaved(false);
    try {
      await pushSharedSettings({
        [FOOD_KEY]: food.trim(),
        [PETROL_KEY]: petrol.trim(),
        [PETROL_MAX_KM_KEY]: petrolMaxKm.trim(),
        [PETROL_MAX_AMOUNT_KEY]: petrolMaxAmount.trim(),
        [FOOD_MAX_KEY]: foodMax.trim(),
        [COMMISSION_KEY]: JSON.stringify(rates),
      });
      setSaved(true);
      notify.success(
        "Auto expense rates saved — new attendance, meter readings and completed jobs will use them right away."
      );
    } catch (err: any) {
      notify.error(err.message || "Could not save the rates. Nothing was saved.");
    } finally {
      setSaving(false);
    }
  }

  const inputCls =
    "w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] text-sm focus:bg-white focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none disabled:opacity-50";

  if (!canWrite) {
    return (
      <div className="space-y-6">
        <PageHeader title="Auto Expenses (Food, Petrol & Commission)" />
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-sm text-amber-900">
          You do not have permission to change these settings (needs settings.accounting or jobs.manage).
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Auto Expenses (Food, Petrol & Commission)"
        subtitle="Rates for the food, petrol and commission expenses the system adds automatically for technicians."
      />

      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-800 flex flex-wrap items-center justify-between gap-2" role="alert">
          <span>Could not load the saved settings ({loadError}). The values below are defaults, NOT your saved policy — saving is disabled so they cannot overwrite it.</span>
          <button type="button" onClick={() => window.location.reload()} className="rounded-lg bg-rose-700 px-3 py-1.5 text-xs font-bold text-white">Retry</button>
        </div>
      )}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-6 max-w-xl space-y-5">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-lg bg-[#0D7A5F]/10 flex items-center justify-center shrink-0">
            <Wallet className="w-5 h-5 text-[#0D7A5F]" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-[#18181B]">Automatic technician expenses</h3>
            <p className="text-xs text-[#71717A] mt-1 leading-relaxed">
              These expenses are created as pending claims in the normal expense
              clearance queue (split across the jobs the technician handled that
              day) — the accountant still pays them as usual. Leave a rate empty
              or 0 to switch that expense off.
            </p>
          </div>
        </div>

        <div>
          <label className="text-[11px] font-bold text-[#18181B] block mb-1.5 uppercase tracking-wide">
            Food expense per day (PKR)
          </label>
          <input
            type="number"
            min="0"
            step="0.01"
            value={food}
            onChange={(e) => setFood(e.target.value)}
            placeholder="e.g. 500 — blank / 0 = off"
            disabled={loading || !!loadError}
            className={inputCls}
          />
          <p className="text-[11px] text-[#71717A] mt-1.5 leading-relaxed">
            Added automatically for every employee marked present that day
            (attendance basis).
          </p>
        </div>

        <div>
          <label className="text-[11px] font-bold text-[#18181B] block mb-1.5 uppercase tracking-wide">
            Petrol rate per kilometre (PKR)
          </label>
          <input
            type="number"
            min="0"
            step="0.01"
            value={petrol}
            onChange={(e) => setPetrol(e.target.value)}
            placeholder="e.g. 15 — blank / 0 = off"
            disabled={loading || !!loadError}
            className={inputCls}
          />
          <p className="text-[11px] text-[#71717A] mt-1.5 leading-relaxed">
            Kilometres come from the bike meter readings: ending reading −
            starting reading for the day. Today&apos;s ending reading becomes
            tomorrow&apos;s starting reading automatically.
          </p>
        </div>

        <div className="border-t border-[#E4E4E7] pt-5 space-y-4">
          <div>
            <h4 className="text-sm font-bold text-[#18181B]">Daily safety caps</h4>
            <p className="text-[11px] text-[#71717A] mt-1 leading-relaxed">
              A wrong meter reading must not create a huge petrol claim. Auto
              petrol is capped at the kilometres and amount below per bike per
              day, and auto food at the food cap per employee per day. Leave a
              cap blank to use the built-in default shown in the field.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="text-[11px] font-bold text-[#18181B] block mb-1.5 uppercase tracking-wide">
                Max petrol km / day
              </label>
              <input
                type="number"
                min="0"
                step="1"
                value={petrolMaxKm}
                onChange={(e) => setPetrolMaxKm(e.target.value)}
                placeholder="Default 500"
                disabled={loading}
                className={inputCls}
              />
            </div>
            <div>
              <label className="text-[11px] font-bold text-[#18181B] block mb-1.5 uppercase tracking-wide">
                Max petrol amount / day (PKR)
              </label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={petrolMaxAmount}
                onChange={(e) => setPetrolMaxAmount(e.target.value)}
                placeholder="Default 10,000"
                disabled={loading}
                className={inputCls}
              />
            </div>
            <div>
              <label className="text-[11px] font-bold text-[#18181B] block mb-1.5 uppercase tracking-wide">
                Max food amount / day (PKR)
              </label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={foodMax}
                onChange={(e) => setFoodMax(e.target.value)}
                placeholder="Default 5,000"
                disabled={loading}
                className={inputCls}
              />
            </div>
          </div>
        </div>

        <div className="border-t border-[#E4E4E7] pt-5 space-y-4">
          <div>
            <h4 className="text-sm font-bold text-[#18181B]">Technician commission rates</h4>
            <p className="text-[11px] text-[#71717A] mt-1 leading-relaxed">
              From the Tech Commission List. When a job is completed, its
              commission is calculated from the job&apos;s services and
              quantities and added to the technician&apos;s expense list as a
              pending Commission claim — the accountant pays it from the same
              clearance queue. Threshold rules pay nothing below the
              threshold.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {COMMISSION_FIELDS.map((field) => (
              <div key={field.key}>
                <label className="text-[11px] font-bold text-[#18181B] block mb-1.5 uppercase tracking-wide">
                  {field.label}
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={commission[field.key] ?? ""}
                  onChange={(e) =>
                    setCommission((prev) => ({ ...prev, [field.key]: e.target.value }))
                  }
                  disabled={loading || !!loadError}
                  className={inputCls}
                />
                {field.hint && (
                  <p className="text-[11px] text-[#71717A] mt-1.5 leading-relaxed">{field.hint}</p>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleSave}
            disabled={loading || saving || !!loadError}
            className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-[#D4D4D8] text-white rounded-lg text-xs font-bold transition inline-flex items-center gap-1.5"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
            {saving ? "Saving…" : "Save rates"}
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
