/**
 * Petty cash request chain — pure domain logic (module 07, 2026-12-24).
 *
 * Chain: request -> AM/PM approve -> accountant release -> daily entries /
 * slips -> statement submit -> AM/PM statement approve -> accountant clear
 * -> only then may the same person (or the same project) open a new request.
 *
 * This file has NO database / Next imports so it can be unit-tested with tsx
 * (scripts/test-petty-cash-logic.ts) and reused by the service, API and UI.
 * Money is PKR, rounded to paisa (2dp) at every boundary.
 */

export const PETTY_STATUSES = [
  "requested",
  "approved",
  "released",
  "statement_submitted",
  "statement_approved",
  "partially_cleared", // cleared except a shortfall the holder still owes
  "claim_payable", // spent more than released; accounts owes the holder
  "cleared",
  "rejected",
  "cancelled",
] as const;
export type PettyStatus = (typeof PETTY_STATUSES)[number];

/** Statuses that block a new request for the same requester / project. */
export const PETTY_OPEN_STATUSES: readonly PettyStatus[] = [
  "requested",
  "approved",
  "released",
  "statement_submitted",
  "statement_approved",
  "partially_cleared",
  "claim_payable",
];

export const PETTY_TERMINAL_STATUSES: readonly PettyStatus[] = ["cleared", "rejected", "cancelled"];

export function isOpenStatus(s: string): boolean {
  return (PETTY_OPEN_STATUSES as readonly string[]).includes(s);
}

/**
 * Legal transitions. Anything not listed is refused server-side (409) — this
 * is what makes "release before approve" and "clear before statement
 * approval" impossible even with a hand-crafted API call.
 */
export const PETTY_TRANSITIONS: Record<string, readonly PettyStatus[]> = {
  approve: ["requested"],
  reject: ["requested"],
  cancel: ["requested", "approved"],
  release: ["approved"],
  add_entry: ["released"],
  void_entry: ["released"],
  submit_statement: ["released"],
  reopen_statement: ["statement_submitted"], // AM/PM sends it back for fixes
  approve_statement: ["statement_submitted"],
  approve_excess: ["released", "statement_submitted", "statement_approved"],
  clear: ["statement_approved"],
  settle_shortfall: ["partially_cleared"],
  pay_excess: ["claim_payable"],
};

export function canTransition(action: string, from: string): boolean {
  return (PETTY_TRANSITIONS[action] || []).includes(from as PettyStatus);
}

/** Budget heads already used by ProjectPettyCashEntry / Track & Control. */
export const PETTY_HEADS = ["material", "labour", "petty_cash", "transport", "other"] as const;
export type PettyHead = (typeof PETTY_HEADS)[number];

/**
 * Expense category per head, resolved to a GL account by
 * loadExpenseCategoryAccounts (Settings > Expense categories, baseline
 * fallback). Food/Fuel categories are deliberately NOT heads: daily food and
 * petrol already flow through JobExpenseClaim auto-expenses, and letting the
 * same spend in here is exactly the double-count the client flagged. An
 * entry may still carry an explicit category (e.g. FOOD) — the service then
 * runs the cross-system duplicate check against JobExpenseClaim.
 */
export const HEAD_CATEGORY: Record<PettyHead, string> = {
  material: "MARKET_GOODS",
  labour: "JOB_OTHER",
  petty_cash: "OFFICE",
  transport: "TRAVEL",
  other: "JOB_OTHER",
};

/** GL codes (chartOfAccountsHierarchy). Resolved by code, never silently substituted. */
export const PETTY_GL = {
  /** Petty Cash – Expenses drawer (the float). */
  float: "11102",
  /** Employee & Technician Advances — holder owes the float until cleared. */
  advance: "11202",
  /** Technician Payable & Expense Claims — accounts owes holder for excess spend. */
  payable: "21103",
  /** Whitelist of drawers a float top-up may come from. 11102 itself excluded. */
  topupSources: ["11101", "11103", "11104"] as readonly string[],
} as const;

export const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const isNumericInput = (v: unknown) =>
  (typeof v === "number" && Number.isFinite(v)) ||
  (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)));
export const isPosAmount = (v: unknown) =>
  isNumericInput(v) && Number(v) > 0 && round2(Number(v)) > 0;
export const isNonNegAmount = (v: unknown) =>
  isNumericInput(v) && Number(v) >= 0;

/** Sanity cap so a typo'd extra zero cannot drain the float in one request. */
export const PETTY_MAX_REQUEST = 500_000;

export interface ClearanceMath {
  released: number;
  spent: number;
  returned: number;
  /** released - spent - returned, when positive: holder still owes this. */
  shortfall: number;
  /** spent - released, when positive: accounts owes the holder this. */
  excess: number;
  status: "cleared" | "partially_cleared" | "claim_payable";
}

/**
 * Clearance arithmetic. Invariant: released = spent + returned + shortfall
 * - excess, with at most one of shortfall/excess non-zero.
 * `returned` is cash physically handed back to the accountant at clearing;
 * it may not exceed released - spent when spent <= released (you cannot
 * return cash you already spent), and must be 0 when there is excess spend.
 */
export function clearanceMath(released: number, spent: number, returned: number): ClearanceMath {
  const r = round2(released);
  const s = round2(spent);
  const ret = round2(returned);
  if (s > r) {
    return { released: r, spent: s, returned: 0, shortfall: 0, excess: round2(s - r), status: "claim_payable" };
  }
  const shortfall = round2(r - s - ret);
  return {
    released: r,
    spent: s,
    returned: ret,
    shortfall: Math.max(0, shortfall),
    excess: 0,
    status: shortfall > 0.005 ? "partially_cleared" : "cleared",
  };
}

export function validateReturned(released: number, spent: number, returned: number): string | null {
  if (!isNonNegAmount(returned)) return "Returned cash must be zero or more.";
  const maxReturnable = round2(Math.max(0, round2(released) - round2(spent)));
  if (round2(returned) > maxReturnable + 0.005) {
    return `Returned cash PKR ${round2(returned).toLocaleString()} exceeds the unspent balance PKR ${maxReturnable.toLocaleString()} (released PKR ${round2(released).toLocaleString()}, spent PKR ${round2(spent).toLocaleString()}).`;
  }
  return null;
}

export interface DailyBalance {
  date: string; // PKT YYYY-MM-DD
  opening: number;
  topups: number;
  releases: number;
  returns: number; // cash returned at clearing + shortfall settlements
  excessPaid: number;
  otherNet: number; // any other 11102 movement that day (legacy claim payouts etc.)
  closing: number;
}

/**
 * Daily petty sheet from GL movements on 11102. Opening is the book balance
 * before the PKT day; closing = opening + every movement. `otherNet` keeps
 * the sheet honest when legacy flows (daily expense claims paid from 11102)
 * also move the drawer — the sheet must tie to the GL, not just to this
 * module.
 */
export function dailyBalance(input: {
  date: string;
  opening: number;
  topups: number;
  releases: number;
  returns: number;
  excessPaid: number;
  otherNet: number;
}): DailyBalance {
  const d: DailyBalance = {
    date: input.date,
    opening: round2(input.opening),
    topups: round2(input.topups),
    releases: round2(input.releases),
    returns: round2(input.returns),
    excessPaid: round2(input.excessPaid),
    otherNet: round2(input.otherNet),
    closing: 0,
  };
  d.closing = round2(d.opening + d.topups - d.releases + d.returns - d.excessPaid + d.otherNet);
  return d;
}

/** Slip number, e.g. PC-2026-0042. Allocated once per request, never reused. */
export function slipNumber(year: number, seq: number): string {
  return `PC-${year}-${String(seq).padStart(4, "0")}`;
}
export function dailySlipNumber(date: string): string {
  return `PC-DAY-${date.replace(/-/g, "")}`;
}

/** Normalised title for duplicate detection ("Food  (Lunch)" -> "food lunch"). */
export function normalizeTitle(title: string): string {
  return (title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Categories that already have a daily-claim route (auto food / petrol).
 * A petty entry in one of these categories is cross-checked against
 * JobExpenseClaim for the same person + PKT date + amount.
 */
export const CLAIM_ROUTED_CATEGORIES = ["FOOD", "FUEL"] as const;

export function isClaimRoutedCategory(category?: string | null): boolean {
  return (CLAIM_ROUTED_CATEGORIES as readonly string[]).includes((category || "").trim().toUpperCase());
}

export const STATUS_LABELS: Record<PettyStatus, string> = {
  requested: "Requested — waiting AM/PM approval",
  approved: "Approved — waiting accountant release",
  released: "Released — spending / daily entries",
  statement_submitted: "Statement submitted — waiting AM/PM approval",
  statement_approved: "Statement approved — waiting accountant clearing",
  partially_cleared: "Partially cleared — shortfall still owed",
  claim_payable: "Excess spent — accounts to pay holder",
  cleared: "Cleared",
  rejected: "Rejected",
  cancelled: "Cancelled",
};
