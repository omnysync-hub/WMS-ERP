"use client";

import React, { useState, useEffect, useRef } from "react";
import PageHeader from "@/components/layout/PageHeader";
import { Check, CheckCircle2, Coins, Fuel, Loader2, Utensils } from "lucide-react";
import { cn } from "@/lib/utils";
import { look } from "@/components/ui/Look";
import Switch from "@/components/ui/Switch";
import { notify } from "@/lib/notify";
import { useRole } from "@/contexts/RoleContext";
import { pushSharedSettings } from "@/lib/sharedSettings";
import {
  DEFAULT_COMMISSION_RATES,
  COMMISSION_RATE_KEYS,
  type CommissionRates,
} from "@/lib/services/CommissionCalculator";

const COMMISSION_GROUPS: Array<{ title: string; note?: string; fields: Array<{ key: keyof CommissionRates; label: string; unit: string }> }> = [
  { title: "AC work", note: "Fitting is paid once per job, from this many ACs up.", fields: [
    { key: "acFittingFlat", label: "AC fitting", unit: "PKR per job" },
    { key: "acFittingThreshold", label: "Fitting starts at", unit: "ACs" },
    { key: "dismantlePerAc", label: "Dismantle", unit: "PKR per AC" },
    { key: "weldingPerAc", label: "Welding", unit: "PKR per AC" },
    { key: "outdoorStandPerAc", label: "Outdoor stand", unit: "PKR per AC" },
    { key: "customerBracketLabour", label: "Customer’s own bracket", unit: "PKR per piece" },
  ] },
  { title: "Pipe and wall", note: "Over the limit, the high rate counts for the whole job. Wall cutting counts when it is on the job.", fields: [
    { key: "copperPipePerFoot", label: "Copper pipe", unit: "PKR per foot" },
    { key: "copperPipeHighPerFoot", label: "Copper pipe, high rate", unit: "PKR per foot" },
    { key: "copperPipeTierFeet", label: "High rate is over", unit: "feet" },
    { key: "drainPipePerFoot", label: "Drain pipe", unit: "PKR per foot" },
    { key: "wallCuttingPerFoot", label: "Wall cutting", unit: "PKR per foot" },
    { key: "coreCutterEach", label: "Core cutter", unit: "PKR per hole" },
  ] },
  { title: "Appliances and complaints", note: "Appliances are paid once per job, from this many up. Complaints are claimed by the technician.", fields: [
    { key: "applianceInstallFlat", label: "Appliance install", unit: "PKR per job" },
    { key: "applianceThreshold", label: "Install starts at", unit: "installs" },
    { key: "inWarrantyComplaint", label: "Complaint in warranty", unit: "PKR" },
    { key: "outWarrantyComplaint", label: "Complaint out of warranty", unit: "PKR" },
  ] },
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
  const lastRate = useRef({ food: "", petrol: "" });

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

  const locked = loading || !!loadError;
  // Off is an empty rate. The last number is kept so a switch turned off by
  // mistake can be turned on again before leaving the page.
  const flip = (value: string, set: (v: string) => void, key: "food" | "petrol", inputId: string) => (on: boolean) => {
    setSaved(false);
    if (on) {
      if (lastRate.current[key]) set(lastRate.current[key]);
      document.getElementById(inputId)?.focus();
    } else {
      lastRate.current[key] = value;
      set("");
    }
  };
  const numberField = (id: string, label: string, value: string, set: (v: string) => void, placeholder: string, step = "0.01") => (
    <label className="block text-[13px] font-medium text-[#27272A]">
      {label}
      <input id={id} type="number" min="0" step={step} value={value} onChange={(e) => { set(e.target.value); setSaved(false); }} placeholder={placeholder} disabled={locked} className={cn(look.input, "mt-1.5 font-normal")} />
    </label>
  );

  if (!canWrite) {
    return (
      <div className="space-y-5">
        <PageHeader clean title="Food, Petrol & Commission" />
        <div className="rounded-[14px] bg-[#FDF0D5] px-4 py-3 text-sm text-[#8A5200]">Your role cannot change these settings.</div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <PageHeader
        clean
        breadcrumbs={[{ label: "Settings", href: "/settings" }, { label: "Food, Petrol & Commission" }]}
        title="Food, Petrol & Commission"
        subtitle="Added for technicians by itself, as claims. The accountant still pays them."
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
      <div className="grid items-start gap-4 md:grid-cols-2">
        <section className={cn(look.panel, "space-y-4 p-5")}>
          <div className="flex items-center justify-between gap-3">
            <h2 className={cn(look.title, "flex items-center gap-2")}><Utensils className="h-[18px] w-[18px] text-[#0D7A5F]" /> Food</h2>
            <Switch on={Number(food) > 0} onChange={flip(food, setFood, "food", "food-rate")} disabled={locked} label="Add food money" />
          </div>
          <div>
            {numberField("food-rate", "Per day (PKR)", food, setFood, "e.g. 500. Empty means off")}
            <p className={cn(look.sub, "mt-1.5")}>For everyone present that day.</p>
          </div>
          {numberField("food-max", "Most per day (PKR)", foodMax, setFoodMax, "Default 5,000")}
        </section>

        <section className={cn(look.panel, "space-y-4 p-5")}>
          <div className="flex items-center justify-between gap-3">
            <h2 className={cn(look.title, "flex items-center gap-2")}><Fuel className="h-[18px] w-[18px] text-[#0D7A5F]" /> Petrol</h2>
            <Switch on={Number(petrol) > 0} onChange={flip(petrol, setPetrol, "petrol", "petrol-rate")} disabled={locked} label="Add petrol money" />
          </div>
          <div>
            {numberField("petrol-rate", "Per kilometre (PKR)", petrol, setPetrol, "e.g. 15. Empty means off")}
            <p className={cn(look.sub, "mt-1.5")}>From the bike readings: evening minus morning. The limits below stop a wrong reading making a huge claim.</p>
          </div>
          <div className="grid grid-cols-2 gap-3">
            {numberField("petrol-km", "Most km per day", petrolMaxKm, setPetrolMaxKm, "Default 500", "1")}
            {numberField("petrol-max", "Most PKR per day", petrolMaxAmount, setPetrolMaxAmount, "Default 10,000")}
          </div>
        </section>
      </div>

      <section className={cn(look.panel, "p-5")}>
        <h2 className={cn(look.title, "flex items-center gap-2")}><Coins className="h-[18px] w-[18px] text-[#0D7A5F]" /> Commission</h2>
        <p className={cn(look.sub, "mt-0.5")}>Worked out when a job is finished. Put 0 to stop paying for one kind of work.</p>
        <div className="mt-4 grid gap-x-8 gap-y-6 lg:grid-cols-3">
          {COMMISSION_GROUPS.map((group) => (
            <div key={group.title} className="min-w-0">
              <h3 className="text-sm font-medium text-[#18181B]">{group.title}</h3>
              <div className="mt-1 divide-y divide-[#F0F1F4]">
                {group.fields.map((field) => (
                  <label key={field.key} className="flex items-center justify-between gap-3 py-2 text-sm text-[#27272A]">
                    <span className="min-w-0">{field.label}<span className="block text-[13px] text-[#63636B]">{field.unit}</span></span>
                    <input type="number" min="0" step="0.01" value={commission[field.key] ?? ""} onChange={(e) => { setCommission((prev) => ({ ...prev, [field.key]: e.target.value })); setSaved(false); }} disabled={locked} className={cn(look.input, "!w-24 shrink-0 text-right tabular-nums")} />
                  </label>
                ))}
              </div>
              {group.note && <p className={cn(look.sub, "mt-1.5")}>{group.note}</p>}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
