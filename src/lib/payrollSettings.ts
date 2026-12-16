/**
 * Payroll settings (Muhammad, 2026-12-10): every payroll policy that used
 * to be hard-coded or missing is a setter in Settings → Payroll, and the
 * key ones can be overridden per run at generation time.
 *
 * Stored as one JSON object in AppSetting `payroll_settings` (same
 * mechanism as tech_commission_rates). Every default below is the
 * behaviour the system had before these setters existed — absent days
 * not deducted, manual per-employee tax/EOBI amounts, 40% advance cap,
 * no weekly-off rule — so nothing changes until an admin flips a switch.
 *
 * This module is pure (no prisma) so the settings page, the preview
 * drawer and the server all share one definition + the money maths.
 */

export const PAYROLL_SETTINGS_KEY = "payroll_settings";

export interface TaxSlab {
  /** Annual taxable income from (PKR, inclusive lower bound of the band) */
  from: number;
  /** Annual taxable income to (PKR); null = no upper limit */
  to: number | null;
  /** Fixed tax for the band (PKR/year) */
  baseTax: number;
  /** % charged on income above `from` */
  ratePercent: number;
}

export type AbsentBasis = "calendar" | "26" | "30";
export type TaxMode = "manual" | "slab";
export type EobiMode = "manual" | "fixed" | "percent";
/**
 * Absent-deduction formula (Muhammad, 2026-12-10 evening: "there should
 * be custom option for the client to set this — like 2 days absent so
 * 1 day deduct"). "full" = 1 absent day deducts 1 day's pay (the
 * behaviour since the toggle existed); "custom" = client-set ratio
 * "every X absent days deduct Y day(s)", with optional grace days.
 * Off is still absentDeductionEnabled=false.
 */
export type AbsentDeductionMode = "full" | "custom";
/** Custom-ratio rounding: whole deducted days only, or exact proportion. */
export type AbsentRounding = "whole" | "exact";

export interface PayrollSettings {
  /** Deduct salary for absent days (default off = pre-setter behaviour). */
  absentDeductionEnabled: boolean;
  /** full = 1 absent deducts 1 day; custom = ratio below. Default full. */
  absentDeductionMode: AbsentDeductionMode;
  /** Custom ratio: every this many absent days… (default 2). */
  absentRatioAbsentDays: number;
  /** …deduct this many days of pay (default 1). */
  absentRatioDeductDays: number;
  /** Custom mode: first N absent days each month are free (default 0). */
  absentGraceDays: number;
  /** Custom mode rounding: whole days (default) or exact proportion. */
  absentRounding: AbsentRounding;
  /** Per-day rate basis: salary ÷ calendar days in month | ÷ 26 | ÷ 30. */
  absentBasis: AbsentBasis;
  /** Approved leave days are paid (default) or deducted like absences. */
  leavePaid: boolean;
  /** Weekly-off weekday 0=Sunday..6=Saturday, or null = no weekly-off rule. */
  weeklyOffDay: number | null;
  /** manual = per-employee amounts (Payroll Setup); slab = auto from slabs. */
  taxMode: TaxMode;
  taxSlabs: TaxSlab[];
  /** manual = per-employee; fixed = same amount for all; percent = % of salary. */
  eobiMode: EobiMode;
  eobiFixedEmployee: number;
  eobiFixedEmployer: number;
  eobiPercentEmployee: number;
  eobiPercentEmployer: number;
  /** Wage cap for percent mode (PKR/month); null = no cap. */
  eobiWageCap: number | null;
  /** Advance recovery cap, % of gross per cycle (was hard-coded 40). */
  advanceCapPercent: number;
  /** Fine deduction cap, % of gross per cycle; null = no cap (net ≥ 0 still applies). */
  fineCapPercent: number | null;
}

/**
 * Pakistan salaried slabs FY2025-26, seeded as EDITABLE defaults.
 * The settings UI shows "seeded defaults — verify against current FBR
 * slabs and edit as needed" next to the table.
 */
export const DEFAULT_TAX_SLABS: TaxSlab[] = [
  { from: 0, to: 600_000, baseTax: 0, ratePercent: 0 },
  { from: 600_000, to: 1_200_000, baseTax: 0, ratePercent: 1 },
  { from: 1_200_000, to: 2_200_000, baseTax: 6_000, ratePercent: 11 },
  { from: 2_200_000, to: 3_200_000, baseTax: 116_000, ratePercent: 23 },
  { from: 3_200_000, to: 4_100_000, baseTax: 346_000, ratePercent: 30 },
  { from: 4_100_000, to: null, baseTax: 616_000, ratePercent: 35 },
];

export const DEFAULT_PAYROLL_SETTINGS: PayrollSettings = {
  absentDeductionEnabled: false,
  absentDeductionMode: "full",
  absentRatioAbsentDays: 2,
  absentRatioDeductDays: 1,
  absentGraceDays: 0,
  absentRounding: "whole",
  absentBasis: "calendar",
  leavePaid: true,
  weeklyOffDay: null,
  taxMode: "manual",
  taxSlabs: DEFAULT_TAX_SLABS,
  eobiMode: "manual",
  eobiFixedEmployee: 0,
  eobiFixedEmployer: 0,
  eobiPercentEmployee: 0,
  eobiPercentEmployer: 0,
  eobiWageCap: null,
  advanceCapPercent: 40,
  fineCapPercent: null,
};

const num = (v: unknown, fallback: number, min = 0, max = 100_000_000): number => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

function normalizeSlabs(raw: unknown): TaxSlab[] {
  if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_TAX_SLABS;
  const slabs: TaxSlab[] = [];
  for (const entry of raw.slice(0, 20)) {
    if (!entry || typeof entry !== "object") return DEFAULT_TAX_SLABS;
    const e = entry as Record<string, unknown>;
    const from = num(e.from, NaN);
    const baseTax = num(e.baseTax, NaN);
    const ratePercent = num(e.ratePercent, NaN, 0, 100);
    const to =
      e.to === null || e.to === undefined || e.to === ""
        ? null
        : num(e.to, NaN);
    if (!Number.isFinite(from) || !Number.isFinite(baseTax) || !Number.isFinite(ratePercent)) {
      return DEFAULT_TAX_SLABS;
    }
    if (to !== null && (!Number.isFinite(to) || to <= from)) return DEFAULT_TAX_SLABS;
    slabs.push({ from, to, baseTax, ratePercent });
  }
  slabs.sort((a, b) => a.from - b.from);
  return slabs;
}

/**
 * Merge a stored/overridden value over the defaults, fail-safe: anything
 * unrecognised falls back to the pre-setter behaviour for that field.
 */
export function normalizePayrollSettings(raw: unknown): PayrollSettings {
  const d = DEFAULT_PAYROLL_SETTINGS;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...d };
  const r = raw as Record<string, unknown>;
  // Absent mode: accept the explicit "off" | "full" | "custom" spelling
  // as well as the original boolean toggle. Stored objects from before
  // the formula existed carry only the boolean — off stays off, on
  // becomes Full (today's behaviour), never silently Custom.
  //
  // QA 2026-12-14 (P1): the Settings page stores BOTH fields — selecting
  // Off patches only `absentDeductionEnabled: false` and leaves the last
  // mode ("full"/"custom") in place so re-enabling restores the formula.
  // The explicit boolean is therefore authoritative whenever present:
  // enabled:false + mode:"full" is OFF (zero absent deduction), never
  // silently ON. The mode spelling only implies enabled when no boolean
  // was stored at all; mode:"off" always means off.
  const absentModeRaw = r.absentDeductionMode;
  const absentDeductionEnabled =
    absentModeRaw === "off"
      ? false
      : typeof r.absentDeductionEnabled === "boolean"
        ? r.absentDeductionEnabled
        : absentModeRaw === "full" || absentModeRaw === "custom"
          ? true
          : d.absentDeductionEnabled;
  return {
    absentDeductionEnabled,
    absentDeductionMode: absentModeRaw === "custom" ? "custom" : "full",
    absentRatioAbsentDays: num(r.absentRatioAbsentDays, d.absentRatioAbsentDays, 0.01, 31),
    absentRatioDeductDays: num(r.absentRatioDeductDays, d.absentRatioDeductDays, 0, 31),
    absentGraceDays: num(r.absentGraceDays, d.absentGraceDays, 0, 31),
    absentRounding: r.absentRounding === "exact" ? "exact" : "whole",
    absentBasis:
      r.absentBasis === "26" || r.absentBasis === "30" || r.absentBasis === "calendar"
        ? r.absentBasis
        : d.absentBasis,
    leavePaid: typeof r.leavePaid === "boolean" ? r.leavePaid : d.leavePaid,
    weeklyOffDay:
      r.weeklyOffDay === null
        ? null
        : Number.isInteger(r.weeklyOffDay) &&
            (r.weeklyOffDay as number) >= 0 &&
            (r.weeklyOffDay as number) <= 6
          ? (r.weeklyOffDay as number)
          : d.weeklyOffDay,
    taxMode: r.taxMode === "slab" || r.taxMode === "manual" ? r.taxMode : d.taxMode,
    taxSlabs: normalizeSlabs(r.taxSlabs),
    eobiMode:
      r.eobiMode === "fixed" || r.eobiMode === "percent" || r.eobiMode === "manual"
        ? r.eobiMode
        : d.eobiMode,
    eobiFixedEmployee: num(r.eobiFixedEmployee, d.eobiFixedEmployee),
    eobiFixedEmployer: num(r.eobiFixedEmployer, d.eobiFixedEmployer),
    eobiPercentEmployee: num(r.eobiPercentEmployee, d.eobiPercentEmployee, 0, 100),
    eobiPercentEmployer: num(r.eobiPercentEmployer, d.eobiPercentEmployer, 0, 100),
    eobiWageCap:
      r.eobiWageCap === null || r.eobiWageCap === undefined
        ? null
        : num(r.eobiWageCap, NaN) || null,
    advanceCapPercent: num(r.advanceCapPercent, d.advanceCapPercent, 0, 100),
    fineCapPercent:
      r.fineCapPercent === null || r.fineCapPercent === undefined
        ? null
        : (() => {
            const n = num(r.fineCapPercent, NaN, 0, 100);
            return Number.isFinite(n) ? n : null;
          })(),
  };
}

/**
 * Per-branch absent-deduction settings (multi-branch 2026-12-15).
 *
 * A branch may override ONLY the absent-deduction policy (and whether
 * approved leave is paid, which is computed with it) in
 * `Branch.settings.payroll` — e.g.
 * `{ "payroll": { "absentDeductionEnabled": true,
 *                 "absentDeductionMode": "custom",
 *                 "absentRatioAbsentDays": 2, "absentRatioDeductDays": 1 } }`.
 * The flat spellings `Branch.settings.absentDeduction = {...}` and
 * absent* keys directly on Branch.settings are also accepted.
 * Every other payroll policy (tax, EOBI, caps, weekly-off) stays
 * company-wide, and any absent field the branch does not set falls
 * back to the company default — a branch with no override behaves
 * exactly as before multi-branch.
 */
export const ABSENT_SETTING_KEYS = [
  "absentDeductionEnabled",
  "absentDeductionMode",
  "absentRatioAbsentDays",
  "absentRatioDeductDays",
  "absentGraceDays",
  "absentRounding",
  "absentBasis",
  "leavePaid",
] as const;

function branchAbsentRaw(branchSettings: unknown): Record<string, unknown> | null {
  if (!branchSettings || typeof branchSettings !== "object" || Array.isArray(branchSettings)) {
    return null;
  }
  const root = branchSettings as Record<string, unknown>;
  for (const key of ["payroll", "absentDeduction"]) {
    const nested = root[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      return nested as Record<string, unknown>;
    }
  }
  return root;
}

export function hasBranchAbsentOverride(branchSettings: unknown): boolean {
  const raw = branchAbsentRaw(branchSettings);
  return !!raw && ABSENT_SETTING_KEYS.some((k) => raw[k] !== undefined);
}

export function branchPayrollSettings(
  company: PayrollSettings,
  branchSettings: unknown
): PayrollSettings {
  const raw = branchAbsentRaw(branchSettings);
  if (!raw) return company;
  const picked: Record<string, unknown> = {};
  for (const key of ABSENT_SETTING_KEYS) {
    if (raw[key] !== undefined) picked[key] = raw[key];
  }
  if (Object.keys(picked).length === 0) return company;
  return normalizePayrollSettings({ ...company, ...picked });
}

/** Generation-time overrides (subset HR can flip for one run). */
export interface PayrollRunOptions {
  absentDeductionEnabled?: boolean;
  taxMode?: TaxMode;
  eobiMode?: EobiMode;
}

export function effectivePayrollSettings(
  settings: PayrollSettings,
  options?: PayrollRunOptions | null
): PayrollSettings {
  if (!options) return settings;
  return normalizePayrollSettings({
    ...settings,
    ...(typeof options.absentDeductionEnabled === "boolean"
      ? { absentDeductionEnabled: options.absentDeductionEnabled }
      : {}),
    ...(options.taxMode ? { taxMode: options.taxMode } : {}),
    ...(options.eobiMode ? { eobiMode: options.eobiMode } : {}),
  });
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Monthly income-tax withholding under slab mode: annual tax on
 * (monthly gross × 12) ÷ 12, rounded to the nearest rupee.
 */
export function computeMonthlyTax(monthlyGross: number, slabs: TaxSlab[]): number {
  const annual = Math.max(0, monthlyGross) * 12;
  const sorted = [...slabs].sort((a, b) => a.from - b.from);
  let slab = sorted[0];
  for (const s of sorted) {
    if (annual > s.from) slab = s;
  }
  if (!slab) return 0;
  const annualTax = slab.baseTax + ((annual - slab.from) * slab.ratePercent) / 100;
  return Math.max(0, Math.round(annualTax / 12));
}

/** EOBI employee/employer amounts for one employee under the effective mode. */
export function computeEobi(
  monthlyGross: number,
  settings: PayrollSettings,
  manual: { employee: number; employer: number }
): { employee: number; employer: number } {
  if (settings.eobiMode === "fixed") {
    return {
      employee: r2(Math.max(0, settings.eobiFixedEmployee)),
      employer: r2(Math.max(0, settings.eobiFixedEmployer)),
    };
  }
  if (settings.eobiMode === "percent") {
    const base =
      settings.eobiWageCap !== null
        ? Math.min(Math.max(0, monthlyGross), settings.eobiWageCap)
        : Math.max(0, monthlyGross);
    return {
      employee: r2((base * settings.eobiPercentEmployee) / 100),
      employer: r2((base * settings.eobiPercentEmployer) / 100),
    };
  }
  return {
    employee: r2(Math.max(0, manual.employee || 0)),
    employer: r2(Math.max(0, manual.employer || 0)),
  };
}

/** How an absent deduction was worked out — shown on preview + slip. */
export interface AbsentDeductionWorking {
  mode: "off" | AbsentDeductionMode;
  absentDays: number;
  /** Grace days actually applied (custom mode; min(grace, absent)). */
  graceApplied: number;
  /** Absent days that entered the formula (absent − grace). */
  chargeableAbsentDays: number;
  /** Custom ratio "every X absent deduct Y" (1:1 in full mode). */
  ratioAbsentDays: number;
  ratioDeductDays: number;
  rounding: AbsentRounding;
  /** Days of pay deducted (after cap; fractional in exact mode). */
  deductedDays: number;
  perDayRate: number;
}

/**
 * Absent / unpaid-leave deduction amounts. Per-day rate = gross ÷ basis
 * days. Absent days convert to deducted days by the client-set formula:
 * Full = 1:1 (pre-formula behaviour); Custom = every X absent days
 * deduct Y days after N grace days, rounded whole or exact per
 * settings. Deducted days are capped at the month's counted days and
 * the combined deduction at gross (basis 26 in a 31-day month could
 * otherwise deduct more than the salary); the leave part is trimmed
 * first so the absent line stays exact.
 */
export function computeAbsentDeductions(input: {
  gross: number;
  absentDays: number;
  leaveDays: number;
  daysInMonth: number;
  settings: PayrollSettings;
}): {
  absentDeduction: number;
  leaveDeduction: number;
  perDayRate: number;
  working: AbsentDeductionWorking;
} {
  const { gross, leaveDays, daysInMonth, settings } = input;
  const absentDays = Math.max(0, input.absentDays || 0);
  const offWorking: AbsentDeductionWorking = {
    mode: "off",
    absentDays,
    graceApplied: 0,
    chargeableAbsentDays: 0,
    ratioAbsentDays: 1,
    ratioDeductDays: 1,
    rounding: settings.absentRounding,
    deductedDays: 0,
    perDayRate: 0,
  };
  if (!settings.absentDeductionEnabled || gross <= 0) {
    return { absentDeduction: 0, leaveDeduction: 0, perDayRate: 0, working: offWorking };
  }
  const basisDays =
    settings.absentBasis === "26" ? 26 : settings.absentBasis === "30" ? 30 : daysInMonth;
  const perDayRate = gross / basisDays;

  let graceApplied = 0;
  let chargeableAbsentDays = absentDays;
  let ratioAbsentDays = 1;
  let ratioDeductDays = 1;
  let deductedDays = absentDays;
  if (settings.absentDeductionMode === "custom") {
    ratioAbsentDays = Math.max(0.01, settings.absentRatioAbsentDays || 0.01);
    ratioDeductDays = Math.max(0, settings.absentRatioDeductDays || 0);
    graceApplied = Math.min(Math.max(0, settings.absentGraceDays || 0), absentDays);
    chargeableAbsentDays = Math.max(0, absentDays - graceApplied);
    deductedDays =
      settings.absentRounding === "exact"
        ? (chargeableAbsentDays / ratioAbsentDays) * ratioDeductDays
        : Math.floor(chargeableAbsentDays / ratioAbsentDays) * ratioDeductDays;
  }
  // Never deduct more days than the month contains (a Y > X ratio in a
  // fully-absent month), and never more than the salary itself.
  deductedDays = r2(Math.min(deductedDays, Math.max(0, daysInMonth)));

  let absentDeduction = r2(deductedDays * perDayRate);
  let leaveDeduction = settings.leavePaid
    ? 0
    : r2(Math.max(0, leaveDays) * perDayRate);
  if (absentDeduction > gross) absentDeduction = r2(gross);
  if (absentDeduction + leaveDeduction > gross) {
    leaveDeduction = r2(Math.max(0, gross - absentDeduction));
  }
  return {
    absentDeduction,
    leaveDeduction,
    perDayRate: r2(perDayRate),
    working: {
      mode: settings.absentDeductionMode,
      absentDays,
      graceApplied: r2(graceApplied),
      chargeableAbsentDays: r2(chargeableAbsentDays),
      ratioAbsentDays,
      ratioDeductDays,
      rounding: settings.absentRounding,
      deductedDays,
      perDayRate: r2(perDayRate),
    },
  };
}

/** One-line explanation of the absent working, e.g. for preview + slip. */
export function describeAbsentWorking(w: AbsentDeductionWorking): string {
  const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
  if (w.mode === "off") return `${days(w.absentDays)} absent · deduction off`;
  if (w.mode === "full") {
    return `${days(w.absentDays)} absent → ${days(w.deductedDays)} deducted`;
  }
  const grace =
    w.graceApplied > 0
      ? `${days(w.absentDays)} absent − ${days(w.graceApplied)} grace = ${days(w.chargeableAbsentDays)} chargeable · `
      : `${days(w.absentDays)} absent · `;
  return (
    `${grace}every ${days(w.ratioAbsentDays)} absent deduct ${days(w.ratioDeductDays)} ` +
    `(${w.rounding === "exact" ? "exact proportion" : "whole days"}) → ${days(w.deductedDays)} deducted`
  );
}
