/**
 * CommissionCalculator — client batch 2026-11-30, item 4 (Tech Commission List).
 *
 * Pure calculation (no DB access) of a technician's commission for ONE job,
 * from the job's line items. A job line's description is composed at creation
 * as "[product - brand -] <Type Of Work> - remarks" (see jobs/new page) or
 * "<description> [Service Added by …]" for lines added later, and its quantity
 * is the count / feet entered for that line (quantityActual once the job is
 * completed, else quantityPlanned). The 13 rules from
 * Workman_Services_Tech_Commission_List.xlsx map onto those lines:
 *
 *   1  AC fitting            — flat, only when the job has >= threshold AC
 *                              installation lines' quantities (0 below).
 *   2  Dismantle             — per AC dismantled.
 *   3  Welding               — per AC welded/brazed.
 *   4  Outdoor stand         — per outdoor frame/stand/bracket installed.
 *   5  Customer's own bracket— per piece, labour-only line ("…provided by
 *                              customer" outdoor stand labour item).
 *   6  Appliance installs    — flat, only at >= threshold installs (0 below).
 *   7  Copper pipe           — per foot.
 *   8  Copper pipe > tier ft — the higher per-foot rate REPLACES rule 7's
 *                              rate for the whole job when total copper
 *                              feet exceed the tier threshold.
 *   9  Drain pipe            — per foot.
 *  10  Wall cutting          — per foot (no catalog item exists; fires only
 *                              when a wall-cutting line is added to the job).
 *  11  Core cutter           — per hole (catalog SRV-T218).
 *  12/13 Complaint (in/out of warranty) — NO structured source exists on a
 *                              main-ERP job (no warranty/complaint field), so
 *                              these are NOT auto-derived; technicians claim
 *                              them manually with category "Commission" (the
 *                              rates below are the reference amounts, shown
 *                              on the settings page).
 *
 * Rates are client-editable settings (AppSetting `tech_commission_rates`,
 * Settings → Auto Expenses). DEFAULT_COMMISSION_RATES mirrors the deploy-SQL
 * seed of that setting and is only a fallback for when the setting row does
 * not exist yet — the calculation always receives its rates from settings.
 */

export interface CommissionRates {
  /** Rule 1: flat amount when AC fittings on the job reach the threshold. */
  acFittingFlat: number;
  acFittingThreshold: number;
  /** Rule 2: per AC. */
  dismantlePerAc: number;
  /** Rule 3: per AC. */
  weldingPerAc: number;
  /** Rule 4: per AC / piece. */
  outdoorStandPerAc: number;
  /** Rule 5: per piece (customer's own bracket, labour only). */
  customerBracketLabour: number;
  /** Rule 6: flat amount when appliance installs reach the threshold. */
  applianceInstallFlat: number;
  applianceThreshold: number;
  /** Rule 7: per foot. */
  copperPipePerFoot: number;
  /** Rule 8: per foot, replaces rule 7's rate above the tier threshold. */
  copperPipeHighPerFoot: number;
  copperPipeTierFeet: number;
  /** Rule 9: per foot. */
  drainPipePerFoot: number;
  /** Rule 10: per foot. */
  wallCuttingPerFoot: number;
  /** Rule 11: per hole. */
  coreCutterEach: number;
  /** Rules 12/13: reference amounts for manual claims (not auto-derived). */
  inWarrantyComplaint: number;
  outWarrantyComplaint: number;
}

export const DEFAULT_COMMISSION_RATES: CommissionRates = {
  acFittingFlat: 800,
  acFittingThreshold: 4,
  dismantlePerAc: 200,
  weldingPerAc: 100,
  outdoorStandPerAc: 100,
  customerBracketLabour: 100,
  applianceInstallFlat: 600,
  applianceThreshold: 4,
  copperPipePerFoot: 15,
  copperPipeHighPerFoot: 20,
  copperPipeTierFeet: 300,
  drainPipePerFoot: 10,
  wallCuttingPerFoot: 10,
  coreCutterEach: 300,
  inWarrantyComplaint: 50,
  outWarrantyComplaint: 100,
};

export const COMMISSION_RATE_KEYS = Object.keys(
  DEFAULT_COMMISSION_RATES
) as Array<keyof CommissionRates>;

/** Coerce an unknown settings value into a full rates object (defaults fill gaps). */
export function parseCommissionRates(raw: unknown): CommissionRates {
  let obj: Record<string, unknown> = {};
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") obj = parsed as Record<string, unknown>;
    } catch {
      obj = {};
    }
  } else if (raw && typeof raw === "object") {
    obj = raw as Record<string, unknown>;
  }
  const out = { ...DEFAULT_COMMISSION_RATES };
  for (const key of COMMISSION_RATE_KEYS) {
    const v = Number(obj[key]);
    if (Number.isFinite(v) && v >= 0) out[key] = v;
  }
  return out;
}

export interface CommissionJobItem {
  description: string;
  quantityPlanned: number;
  quantityActual?: number | null;
}

export interface CommissionLine {
  rule: string;
  label: string;
  amount: number;
}

export interface CommissionCounts {
  acFittings: number;
  dismantles: number;
  weldings: number;
  outdoorStands: number;
  customerBrackets: number;
  applianceInstalls: number;
  copperFeet: number;
  drainFeet: number;
  wallCuttingFeet: number;
  coreCutters: number;
}

export interface CommissionResult {
  total: number;
  lines: CommissionLine[];
  counts: CommissionCounts;
}

function qtyOf(item: CommissionJobItem): number {
  const q = Number(item.quantityActual ?? item.quantityPlanned);
  return Number.isFinite(q) && q > 0 ? q : 0;
}

/**
 * Classify one job line into exactly one commission bucket (or none).
 * Order matters: exclusions and the more specific services are tested
 * before the generic copper-pipe / installation matches (e.g. the
 * "Copper Pipe Welding" service is welding, not copper feet).
 */
export function classifyCommissionItem(
  description: string
): keyof CommissionCounts | null {
  const desc = (description || "").toLowerCase();
  if (!desc.trim()) return null;
  // Not commissionable work: gas charging for extra piping, flashing/cleaning
  // of existing pipe, copper control wire (wire is not pipe).
  if (desc.includes("gas charging") || desc.includes("gas charge")) return null;
  if (desc.includes("flashing")) return null;
  if (desc.includes("copper control wire") || desc.includes("control wire")) return null;
  // Welding/brazing before copper pipe ("Copper Pipe Welding" service).
  if (desc.includes("welding") || desc.includes("brazing")) return "weldings";
  // Copper pipework per foot (incl. the labour-only extra-pipe item).
  if (
    desc.includes("copper pipe") ||
    desc.includes("extra pipe if provided by customer") ||
    desc.includes("labour charges of extra pipe")
  ) {
    return "copperFeet";
  }
  if (desc.includes("drainpipe") || desc.includes("drain pipe")) return "drainFeet";
  if (desc.includes("wall cutting") || desc.includes("wall cut")) return "wallCuttingFeet";
  if (
    desc.includes("core cutter") ||
    desc.includes("core cutting") ||
    desc.includes("hole saw")
  ) {
    return "coreCutters";
  }
  // Customer's own outdoor stand/bracket fitted by the technician (labour).
  if (
    (desc.includes("outdoor stand") || desc.includes("bracket")) &&
    desc.includes("provided by customer")
  ) {
    return "customerBrackets";
  }
  if (desc.includes("dismantle") || desc.includes("dismantling")) return "dismantles";
  // Outdoor frame / stand / bracket supplied & installed (per AC / piece).
  if (
    desc.includes("outdoor") &&
    (desc.includes("stand") || desc.includes("frame") || desc.includes("bracket"))
  ) {
    return "outdoorStands";
  }
  // Washing machine / dishwasher / geyser / hood / hob INSTALLATION only
  // (a general service of the same appliance earns no install commission).
  if (
    (desc.includes("washing machine") ||
      desc.includes("dishwasher") ||
      desc.includes("geyser") ||
      desc.includes("hood") ||
      desc.includes("hob")) &&
    (desc.includes("install") || desc.includes("fitting"))
  ) {
    return "applianceInstalls";
  }
  // AC installation & commissioning lines.
  if (desc.includes("installation") || desc.includes("commissioning")) {
    return "acFittings";
  }
  return null;
}

export function computeCommissionForJob(
  items: CommissionJobItem[],
  rates: CommissionRates
): CommissionResult {
  const counts: CommissionCounts = {
    acFittings: 0,
    dismantles: 0,
    weldings: 0,
    outdoorStands: 0,
    customerBrackets: 0,
    applianceInstalls: 0,
    copperFeet: 0,
    drainFeet: 0,
    wallCuttingFeet: 0,
    coreCutters: 0,
  };
  for (const item of items || []) {
    const bucket = classifyCommissionItem(item.description);
    if (bucket) counts[bucket] += qtyOf(item);
  }

  const lines: CommissionLine[] = [];
  const add = (rule: string, label: string, amount: number) => {
    const rounded = Math.round(amount * 100) / 100;
    if (rounded > 0) lines.push({ rule, label, amount: rounded });
  };

  // Rule 1 — flat at/above the threshold, zero below it.
  if (counts.acFittings > 0 && counts.acFittings >= rates.acFittingThreshold) {
    add("ac_fitting_flat", `AC fitting ×${counts.acFittings}`, rates.acFittingFlat);
  }
  // Rule 6 — flat at/above the threshold, zero below it.
  if (
    counts.applianceInstalls > 0 &&
    counts.applianceInstalls >= rates.applianceThreshold
  ) {
    add(
      "appliance_install_flat",
      `Appliance install ×${counts.applianceInstalls}`,
      rates.applianceInstallFlat
    );
  }
  add("dismantle", `Dismantle ×${counts.dismantles}`, counts.dismantles * rates.dismantlePerAc);
  add("welding", `Welding ×${counts.weldings}`, counts.weldings * rates.weldingPerAc);
  add(
    "outdoor_stand",
    `Outdoor stand ×${counts.outdoorStands}`,
    counts.outdoorStands * rates.outdoorStandPerAc
  );
  add(
    "customer_bracket",
    `Customer bracket ×${counts.customerBrackets}`,
    counts.customerBrackets * rates.customerBracketLabour
  );
  // Rules 7/8 — the high rate replaces the standard rate for the whole job
  // once total copper feet exceed the tier threshold.
  const copperRate =
    counts.copperFeet > rates.copperPipeTierFeet
      ? rates.copperPipeHighPerFoot
      : rates.copperPipePerFoot;
  add(
    "copper_pipe",
    `Copper pipe ${counts.copperFeet} ft @ Rs ${copperRate}`,
    counts.copperFeet * copperRate
  );
  add(
    "drain_pipe",
    `Drain pipe ${counts.drainFeet} ft @ Rs ${rates.drainPipePerFoot}`,
    counts.drainFeet * rates.drainPipePerFoot
  );
  add(
    "wall_cutting",
    `Wall cutting ${counts.wallCuttingFeet} ft @ Rs ${rates.wallCuttingPerFoot}`,
    counts.wallCuttingFeet * rates.wallCuttingPerFoot
  );
  add("core_cutter", `Core cutter ×${counts.coreCutters}`, counts.coreCutters * rates.coreCutterEach);

  const total = Math.round(lines.reduce((sum, l) => sum + l.amount, 0) * 100) / 100;
  return { total, lines, counts };
}

/** One-line claim note, e.g. "Auto commission — AC fitting ×5 = Rs 800; Copper pipe 120 ft @ Rs 15 = Rs 1,800". */
export function commissionClaimNote(result: CommissionResult): string {
  const parts = result.lines.map((l) => `${l.label} = Rs ${l.amount.toLocaleString()}`);
  return `Auto commission — ${parts.join("; ")}`;
}
