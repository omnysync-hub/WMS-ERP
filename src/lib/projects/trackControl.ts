/**
 * Track & Control (Projects module, 2026-12-16) — pure cost-control math.
 *
 * For every BOQ item, budget head and the project total this compares:
 *   quoted (BOQ sale + quoted cost) vs budget (approved heads)
 *   vs committed (approved/issued/purchased material + PR/PO amounts)
 *   vs actual (BOQ actualCost + delivered/installed material + petty
 *   entries + project expenses). No manual sheet: actuals feed from the
 *   flow records automatically.
 *
 * Conventions (read before rendering):
 * - exposure = actual + committed. Status and variance are judged on
 *   exposure, so a commitment that will bust the quote warns BEFORE the
 *   money is spent, not after.
 * - variance = basis - exposure. Positive = still under (favourable),
 *   negative = over. variancePercent = variance / basis * 100
 *   (basis 0: 0 when exposure is 0, -100 when anything is spent).
 * - Item basis = quoted cost (plannedQty * costRate). Head basis =
 *   approved budget when that head has one (> 0), else quoted cost;
 *   totals basis = sum of the per-head bases.
 * - status: exposure > basis -> "exceeding"; exposure >= warnPercent% of
 *   basis (default 90) -> "approaching"; otherwise "within". Spending
 *   against a zero basis is always "exceeding".
 * - marginPercent is markup ON COST: unitRate = costRate *
 *   (1 + marginPercent/100). When costRate is 0 it is derived back from
 *   unitRate + marginPercent; with neither, cost = sale (margin 0).
 * - forecast (final cost): with partial completion, actual unit cost is
 *   projected over the full quoted qty; never below exposure, and never
 *   below quoted cost while work remains. Completed items forecast at
 *   exposure, so a locked-in saving stays visible.
 * - ProjectExpense kind "petty_topup" is funding, not spend, and is
 *   excluded from actuals. "petty_spend" counts under petty_cash.
 *
 * Double-count rule (deep audit H4): BOQItem.actualCost is the manual
 * actual for that item and delivered-material / petty / expense feeds
 * linked to the same item are its detail, so an item's actual is
 * max(BOQ actualCost, linked feeds) — never the sum. Unlinked feeds
 * (no BOQ line) add on top. Only APPROVED budget heads form the budget
 * basis; draft/waiting heads do not move variance or the overrun gate.
 * Pending change-order lines (version 0 + changeOrderRef) are excluded.
 * Negative legacy amounts are clamped to 0, never reported as healthy.
 *
 * This file is pure (no Prisma import) so it unit-tests standalone.
 * Settings are read by trackControlSettings.ts.
 */

import { materialQuantities } from "./materialReconciliation";

export const PROJECT_OVERRUN_WARN_PERCENT_KEY = "project_overrun_warn_percent";
export const PROJECT_OVERRUN_MODE_KEY = "project_overrun_mode";
export const DEFAULT_OVERRUN_WARN_PERCENT = 90;

export type OverrunMode = "warn_approval" | "block";
export type TrackStatus = "within" | "approaching" | "exceeding";

export interface TrackControlSettings {
  warnPercent: number;
  overrunMode: OverrunMode;
}

export const DEFAULT_TRACK_CONTROL_SETTINGS: TrackControlSettings = {
  warnPercent: DEFAULT_OVERRUN_WARN_PERCENT,
  overrunMode: "warn_approval",
};

/**
 * Fail-safe settings normaliser: accepts whatever AppSetting JSON holds
 * (number, numeric string, mode string, garbage) and always returns a
 * usable setting. An invalid warn percent falls back to 90 rather than
 * silently disabling the warning.
 */
export function normalizeTrackControlSettings(
  rawWarnPercent: unknown,
  rawMode: unknown
): TrackControlSettings {
  const parsed =
    typeof rawWarnPercent === "number"
      ? rawWarnPercent
      : typeof rawWarnPercent === "string"
        ? Number(rawWarnPercent)
        : NaN;
  const warnPercent =
    Number.isFinite(parsed) && parsed > 0 && parsed <= 100
      ? parsed
      : DEFAULT_OVERRUN_WARN_PERCENT;
  return {
    warnPercent,
    overrunMode: rawMode === "block" ? "block" : "warn_approval",
  };
}

export const BUDGET_HEADS = [
  "material",
  "labour",
  "petty_cash",
  "transport",
  "other",
] as const;
export type BudgetHead = (typeof BUDGET_HEADS)[number];

/** BOQ category / expense category -> budget head. Unknown -> "other". */
export function headForCategory(category: string | null | undefined): BudgetHead {
  const c = (category ?? "").trim().toLowerCase();
  if (c.includes("material")) return "material";
  if (c.includes("labour") || c.includes("labor") || c.includes("subcontract")) return "labour";
  if (c.includes("petty")) return "petty_cash";
  if (c.includes("transport") || c.includes("fuel") || c.includes("vehicle")) return "transport";
  return "other";
}

function normalizeHead(head: string | null | undefined): BudgetHead {
  const h = (head ?? "").trim().toLowerCase();
  return (BUDGET_HEADS as readonly string[]).includes(h)
    ? (h as BudgetHead)
    : headForCategory(h);
}

// ---------------------------------------------------------------- inputs

export interface TrackBoqItemInput {
  id: string;
  itemCode?: string | null;
  description?: string | null;
  category?: string | null;
  plannedQty: number;
  unitRate: number;
  costRate?: number | null;
  marginPercent?: number | null;
  actualCost?: number | null;
  completedQty?: number | null;
  version?: number | null;
  changeOrderRef?: string | null;
}

export interface TrackBudgetHeadInput {
  head: string;
  amount: number;
  status?: string | null;
}

export interface TrackMaterialRequestInput {
  boqItemId?: string | null;
  qty: number;
  estimatedRate?: number | null;
  actualRate?: number | null;
  status: string;
  qtyIssued?: number | null;
  qtyDelivered?: number | null;
  qtyReturned?: number | null;
}

export interface TrackPettyEntryInput {
  boqItemId?: string | null;
  head?: string | null;
  amount: number;
}

export interface TrackExpenseInput {
  boqItemId?: string | null;
  kind?: string | null;
  category?: string | null;
  amount: number;
}

/** Generic committed amount: a PR, a PO, or any approved commitment. */
export interface TrackCommittedInput {
  boqItemId?: string | null;
  head?: string | null;
  amount?: number | null;
  totalAmount?: number | null;
  status?: string | null;
}

export interface TrackControlInput {
  boqItems?: TrackBoqItemInput[] | null;
  budgetHeads?: TrackBudgetHeadInput[] | null;
  materialRequests?: TrackMaterialRequestInput[] | null;
  pettyEntries?: TrackPettyEntryInput[] | null;
  expenses?: TrackExpenseInput[] | null;
  /** Committed amounts not already in materialRequests (PR/PO totals). */
  committed?: TrackCommittedInput[] | null;
  requisitions?: TrackCommittedInput[] | null;
  purchaseOrders?: TrackCommittedInput[] | null;
  settings?: Partial<TrackControlSettings> | null;
}

// ---------------------------------------------------------------- outputs

export interface TrackItemResult {
  boqItemId: string;
  itemCode: string;
  description: string;
  category: string;
  head: BudgetHead;
  quotedQty: number;
  quotedRate: number;
  quotedAmount: number;
  costRate: number;
  costQuoted: number;
  committed: number;
  actual: number;
  exposure: number;
  variance: number;
  variancePercent: number;
  status: TrackStatus;
  forecast: number;
  marginQuoted: number;
  marginForecast: number;
  marginErosion: number;
}

export interface TrackHeadResult {
  head: BudgetHead;
  budget: number;
  quoted: number;
  committed: number;
  actual: number;
  exposure: number;
  variance: number;
  variancePercent: number;
  status: TrackStatus;
}

export interface TrackTotals {
  quotedSale: number;
  quotedCost: number;
  budget: number;
  committed: number;
  actual: number;
  exposure: number;
  variance: number;
  variancePercent: number;
  status: TrackStatus;
  forecastFinalCost: number;
  marginQuoted: number;
  marginForecast: number;
  marginErosion: number;
  /** Exceeding items + exceeding heads. */
  overrunCount: number;
  /** Approaching items + approaching heads. */
  approachingCount: number;
  itemOverrunCount: number;
  itemApproachingCount: number;
  headOverrunCount: number;
  headApproachingCount: number;
}

export interface TrackControlResult {
  perItem: TrackItemResult[];
  perHead: TrackHeadResult[];
  totals: TrackTotals;
  settings: TrackControlSettings;
}

// ---------------------------------------------------------------- helpers

function num(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
/** Money/qty inputs are never negative in cost control. */
function nonNeg(value: number | null | undefined): number {
  return Math.max(0, num(value));
}

function round2(value: number): number {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  return rounded === 0 ? 0 : rounded; // never surface -0
}

/** Status for an exposure against a basis. Exported for the API overrun gate. */
export function statusForExposure(
  basis: number,
  exposure: number,
  warnPercent: number = DEFAULT_OVERRUN_WARN_PERCENT
): TrackStatus {
  if (exposure <= 0) return "within";
  if (basis <= 0) return "exceeding";
  if (exposure > basis) return "exceeding";
  if (exposure >= (basis * warnPercent) / 100) return "approaching";
  return "within";
}

function varianceOf(basis: number, exposure: number): {
  variance: number;
  variancePercent: number;
} {
  const variance = basis - exposure;
  const variancePercent =
    basis > 0 ? (variance / basis) * 100 : exposure > 0 ? -100 : 0;
  return { variance: round2(variance), variancePercent: round2(variancePercent) };
}

/** Accepted material is money promised or spent; pending, rejected and fully returned is neither. */
const MATERIAL_COUNTED_STATUSES = new Set([
  "am_accepted",
  "pm_approved",
  "awaiting_pr",
  "partially_issued",
  "issued",
  "purchased",
  "delivered",
  "installed",
]);
const COMMITTED_EXCLUDED_STATUSES = new Set([
  "draft",
  "rejected",
  "cancelled",
  "canceled",
  "void",
]);

function materialRate(req: TrackMaterialRequestInput): number {
  return nonNeg(num(req.actualRate) > 0 ? num(req.actualRate) : num(req.estimatedRate));
}

// ---------------------------------------------------------------- core

export function computeTrackControl(input: TrackControlInput): TrackControlResult {
  const settings = normalizeTrackControlSettings(
    input.settings?.warnPercent ?? DEFAULT_OVERRUN_WARN_PERCENT,
    input.settings?.overrunMode ?? "warn_approval"
  );
  const warn = settings.warnPercent;

  const boqItems = (input.boqItems ?? []).filter(
    (i) => !(Number(i.version) === 0 && i.changeOrderRef)
  );
  const itemById = new Map<string, TrackBoqItemInput>();
  for (const item of boqItems) itemById.set(item.id, item);

  // Per-item and per-head accumulators.
  const itemFeedActual = new Map<string, number>();
  const itemBoqActual = new Map<string, number>();
  const itemCommitted = new Map<string, number>();
  const headCommitted = new Map<BudgetHead, number>();
  const unlinkedHeadActual = new Map<BudgetHead, number>();
  let unlinkedActual = 0;
  let unlinkedCommitted = 0;

  const addActual = (boqItemId: string | null | undefined, head: BudgetHead, amount: number) => {
    const amt = Math.max(0, amount);
    if (boqItemId && itemById.has(boqItemId)) {
      itemFeedActual.set(boqItemId, (itemFeedActual.get(boqItemId) ?? 0) + amt);
    } else {
      unlinkedActual += amt;
      unlinkedHeadActual.set(head, (unlinkedHeadActual.get(head) ?? 0) + amt);
    }
  };
  const addCommitted = (
    boqItemId: string | null | undefined,
    head: BudgetHead,
    amount: number
  ) => {
    amount = Math.max(0, amount);
    headCommitted.set(head, (headCommitted.get(head) ?? 0) + amount);
    if (boqItemId && itemById.has(boqItemId)) {
      itemCommitted.set(boqItemId, (itemCommitted.get(boqItemId) ?? 0) + amount);
    } else {
      unlinkedCommitted += amount;
    }
  };
  const headForItem = (boqItemId: string | null | undefined, fallback: BudgetHead): BudgetHead => {
    const item = boqItemId ? itemById.get(boqItemId) : undefined;
    return item ? headForCategory(item.category) : fallback;
  };

  // BOQ actualCost is the manual item actual; linked feeds are its detail.
  for (const item of boqItems) {
    itemBoqActual.set(item.id, nonNeg(item.actualCost));
  }

  // Material requests, by quantity: signed for and kept on site = actual
  // (what went back to store is not a cost), still to come = committed.
  for (const req of input.materialRequests ?? []) {
    const status = (req.status ?? "").trim().toLowerCase();
    const rate = materialRate(req);
    if (rate === 0 || !MATERIAL_COUNTED_STATUSES.has(status)) continue;
    const head = headForItem(req.boqItemId, "material");
    const q = materialQuantities({ ...req, status });
    const kept = Math.max(0, q.qtyDelivered - q.qtyReturned);
    const toCome = Math.max(0, q.qtyRequested - q.qtyDelivered);
    if (kept > 0) addActual(req.boqItemId, head, kept * rate);
    if (toCome > 0) addCommitted(req.boqItemId, head, toCome * rate);
  }

  // Petty entries are actual spend under their head.
  for (const entry of input.pettyEntries ?? []) {
    const amount = nonNeg(entry.amount);
    if (amount === 0) continue;
    addActual(entry.boqItemId, normalizeHead(entry.head ?? "petty_cash"), amount);
  }

  // Project expenses: petty_topup is funding (excluded); petty_spend is
  // petty_cash; other expenses follow their category. Legacy petty_spend
  // rows are only a fallback: when petty entries exist they are the same
  // spend, so counting both would double it (M5, same rule as hisaab).
  const hasPettyEntries = (input.pettyEntries ?? []).some((e) => nonNeg(e.amount) > 0);
  for (const expense of input.expenses ?? []) {
    const kind = (expense.kind ?? "expense").trim().toLowerCase();
    if (kind === "petty_topup") continue;
    if (kind === "petty_spend" && hasPettyEntries) continue;
    const amount = nonNeg(expense.amount);
    if (amount === 0) continue;
    const head =
      kind === "petty_spend" ? "petty_cash" : headForCategory(expense.category);
    addActual(expense.boqItemId, head, amount);
  }

  // PR/PO committed amounts (draft/rejected/cancelled excluded).
  const committedInputs = [
    ...(input.committed ?? []),
    ...(input.requisitions ?? []),
    ...(input.purchaseOrders ?? []),
  ];
  for (const entry of committedInputs) {
    const status = (entry.status ?? "").trim().toLowerCase();
    if (COMMITTED_EXCLUDED_STATUSES.has(status)) continue;
    const amount = num(entry.amount) !== 0 ? nonNeg(entry.amount) : nonNeg(entry.totalAmount);
    if (amount === 0) continue;
    const head = entry.head
      ? normalizeHead(entry.head)
      : headForItem(entry.boqItemId, "material");
    addCommitted(entry.boqItemId, head, amount);
  }

  // ---- per item
  const perItem: TrackItemResult[] = boqItems.map((item) => {
    const quotedQty = nonNeg(item.plannedQty);
    const quotedRate = nonNeg(item.unitRate);
    const quotedAmount = quotedQty * quotedRate;
    const marginPercent = nonNeg(item.marginPercent);
    const costRate =
      num(item.costRate) > 0
        ? num(item.costRate)
        : marginPercent > 0
          ? quotedRate / (1 + marginPercent / 100)
          : quotedRate;
    const costQuoted = quotedQty * costRate;
    const actual = Math.max(itemBoqActual.get(item.id) ?? 0, itemFeedActual.get(item.id) ?? 0);
    const committed = itemCommitted.get(item.id) ?? 0;
    const exposure = actual + committed;
    const { variance, variancePercent } = varianceOf(costQuoted, exposure);

    const completedQty = Math.min(nonNeg(item.completedQty), quotedQty || nonNeg(item.completedQty));
    let forecast: number;
    if (quotedQty > 0 && completedQty >= quotedQty) {
      forecast = exposure; // work done: final cost is what was spent/committed
    } else if (completedQty > 0 && actual > 0 && quotedQty > 0) {
      // Project the achieved unit cost over the full quoted quantity.
      forecast = Math.max((actual / completedQty) * quotedQty, exposure, costQuoted);
    } else {
      forecast = Math.max(costQuoted, exposure);
    }

    const marginQuoted = quotedAmount - costQuoted;
    const marginForecast = quotedAmount - forecast;
    return {
      boqItemId: item.id,
      itemCode: item.itemCode ?? "",
      description: item.description ?? "",
      category: item.category ?? "material",
      head: headForCategory(item.category),
      quotedQty: round2(quotedQty),
      quotedRate: round2(quotedRate),
      quotedAmount: round2(quotedAmount),
      costRate: round2(costRate),
      costQuoted: round2(costQuoted),
      committed: round2(committed),
      actual: round2(actual),
      exposure: round2(exposure),
      variance,
      variancePercent,
      status: statusForExposure(costQuoted, exposure, warn),
      forecast: round2(forecast),
      marginQuoted: round2(marginQuoted),
      marginForecast: round2(marginForecast),
      marginErosion: round2(marginQuoted - marginForecast),
    };
  });

  // ---- per head (all five canonical heads always present)
  const headBudget = new Map<BudgetHead, number>();
  for (const head of input.budgetHeads ?? []) {
    // Only approved heads are a basis; draft/waiting heads must not move
    // reported variance or the overrun gate (audit H4/H9). Heads passed
    // without a status (legacy callers/tests) count as approved.
    if (head.status && String(head.status).toLowerCase() !== "approved") continue;
    const key = normalizeHead(head.head);
    headBudget.set(key, (headBudget.get(key) ?? 0) + nonNeg(head.amount));
  }
  const headActual = new Map<BudgetHead, number>();
  for (const item of perItem) {
    headActual.set(item.head, (headActual.get(item.head) ?? 0) + item.actual);
  }
  for (const [head, amt] of unlinkedHeadActual) {
    headActual.set(head, (headActual.get(head) ?? 0) + amt);
  }
  const headQuoted = new Map<BudgetHead, number>();
  for (const item of perItem) {
    headQuoted.set(item.head, (headQuoted.get(item.head) ?? 0) + item.costQuoted);
  }

  const perHead: TrackHeadResult[] = BUDGET_HEADS.map((head) => {
    const budget = headBudget.get(head) ?? 0;
    const quoted = headQuoted.get(head) ?? 0;
    const actual = headActual.get(head) ?? 0;
    const committed = headCommitted.get(head) ?? 0;
    const exposure = actual + committed;
    const basis = budget > 0 ? budget : quoted;
    const { variance, variancePercent } = varianceOf(basis, exposure);
    return {
      head,
      budget: round2(budget),
      quoted: round2(quoted),
      committed: round2(committed),
      actual: round2(actual),
      exposure: round2(exposure),
      variance,
      variancePercent,
      status: statusForExposure(basis, exposure, warn),
    };
  });

  // ---- totals
  const quotedSale = perItem.reduce((sum, i) => sum + i.quotedAmount, 0);
  const quotedCost = perItem.reduce((sum, i) => sum + i.costQuoted, 0);
  const budget = perHead.reduce((sum, h) => sum + h.budget, 0);
  const actual = perHead.reduce((sum, h) => sum + h.actual, 0);
  const committed = perHead.reduce((sum, h) => sum + h.committed, 0);
  const exposure = actual + committed;
  // Totals basis is the sum of per-head bases (approved budget where a
  // head has one, else that head's quoted cost) — one approved head must
  // not become the whole project's basis (M5).
  const basis = perHead.reduce((sum, h) => sum + (h.budget > 0 ? h.budget : h.quoted), 0);
  const { variance, variancePercent } = varianceOf(basis, exposure);
  // Item forecasts floor at quoted cost while work remains, so unlinked
  // actual that merely did part of the quoted work must not ride on top in
  // full (audit H4): only unlinked actual beyond the remaining quoted-cost
  // headroom, plus unlinked committed, adds to the forecast.
  const linkedExposure = perItem.reduce((sum, i) => sum + i.exposure, 0);
  const unlinkedBeyondQuoted = Math.max(0, unlinkedActual - Math.max(0, quotedCost - linkedExposure));
  const forecastFinalCost = Math.max(
    exposure,
    perItem.reduce((sum, i) => sum + i.forecast, 0) + unlinkedBeyondQuoted + unlinkedCommitted
  );
  const marginQuoted = quotedSale - quotedCost;
  const marginForecast = quotedSale - forecastFinalCost;

  const itemOverrunCount = perItem.filter((i) => i.status === "exceeding").length;
  const itemApproachingCount = perItem.filter((i) => i.status === "approaching").length;
  const headOverrunCount = perHead.filter((h) => h.status === "exceeding").length;
  const headApproachingCount = perHead.filter((h) => h.status === "approaching").length;

  return {
    perItem,
    perHead,
    totals: {
      quotedSale: round2(quotedSale),
      quotedCost: round2(quotedCost),
      budget: round2(budget),
      committed: round2(committed),
      actual: round2(actual),
      exposure: round2(exposure),
      variance,
      variancePercent,
      status: statusForExposure(basis, exposure, warn),
      forecastFinalCost: round2(forecastFinalCost),
      marginQuoted: round2(marginQuoted),
      marginForecast: round2(marginForecast),
      marginErosion: round2(marginQuoted - marginForecast),
      overrunCount: itemOverrunCount + headOverrunCount,
      approachingCount: itemApproachingCount + headApproachingCount,
      itemOverrunCount,
      itemApproachingCount,
      headOverrunCount,
      headApproachingCount,
    },
    settings,
  };
}
