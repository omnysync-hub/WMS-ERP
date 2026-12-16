/**
 * Branch-scoped stock quantities (multi-branch slice 08).
 *
 * Products are SHARED across branches; quantities are not. The StockLedger
 * is the source of truth for how much of a product sits in each branch:
 * every ledger row carries `branchId` (null = Main Branch legacy rows from
 * before the multi-branch migration, per CONTRACT.md). A branch's quantity
 * for a product is SUM(in) - SUM(out) over that branch's ledger rows, with
 * null-branch rows counting toward the main branch only.
 *
 * These helpers are pure so the API route, reports and tests all derive
 * per-branch quantities the same way.
 */

export interface LedgerBalanceRow {
  productId: string;
  direction: string; // "in" | "out"
  branchId?: string | null;
  qty: number;
}

export interface BranchQuantity {
  /** Branch the quantity belongs to; null only for un-backfilled legacy rows. */
  branchId: string | null;
  quantity: number;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * productId -> (branchId -> quantity). Null-branch (legacy/main) rows are
 * kept under the `null` key here; callers that know the main branch id
 * should fold them in with `foldLegacyIntoMain`.
 */
export function aggregateBranchQuantities(
  rows: LedgerBalanceRow[]
): Map<string, Map<string | null, number>> {
  const byProduct = new Map<string, Map<string | null, number>>();
  for (const row of rows) {
    const signed = (Number(row.qty) || 0) * (row.direction === "out" ? -1 : 1);
    let byBranch = byProduct.get(row.productId);
    if (!byBranch) {
      byBranch = new Map();
      byProduct.set(row.productId, byBranch);
    }
    const key = row.branchId ?? null;
    byBranch.set(key, round3((byBranch.get(key) || 0) + signed));
  }
  return byProduct;
}

/**
 * Fold null-branch legacy quantities into the main branch entry (they are
 * main-branch stock by definition) and return a sorted breakdown. When the
 * main branch id is unknown, legacy rows stay as their own null entry so
 * the quantity is never silently dropped.
 */
export function branchQuantityBreakdown(
  byBranch: Map<string | null, number> | undefined,
  mainBranchId: string | null
): BranchQuantity[] {
  if (!byBranch) return [];
  const merged = new Map<string | null, number>();
  for (const [branchId, quantity] of byBranch) {
    const key = branchId === null && mainBranchId ? mainBranchId : branchId;
    merged.set(key, round3((merged.get(key) || 0) + quantity));
  }
  return [...merged.entries()]
    .map(([branchId, quantity]) => ({ branchId, quantity }))
    .sort((a, b) => String(a.branchId ?? "").localeCompare(String(b.branchId ?? "")));
}

/** Total quantity across every branch (super-admin "all branches" view). */
export function totalQuantity(byBranch: Map<string | null, number> | undefined): number {
  if (!byBranch) return 0;
  let total = 0;
  for (const quantity of byBranch.values()) total += quantity;
  return round3(total);
}

/**
 * Quantity visible under a branch scope: everything in "all" mode; only
 * the scoped branch in "one" mode, with null-branch legacy rows included
 * when (and only when) the scoped branch is the main branch.
 */
export function scopedQuantity(
  byBranch: Map<string | null, number> | undefined,
  scope: { mode: "all" | "one"; branchId: string | null },
  scopedBranchIsMain: boolean
): number {
  if (!byBranch) return 0;
  if (scope.mode === "all") return totalQuantity(byBranch);
  let quantity = byBranch.get(scope.branchId) || 0;
  if (scopedBranchIsMain) quantity += byBranch.get(null) || 0;
  return round3(quantity);
}

/**
 * Breakdown filtered to what the scope may see: a branch user never sees
 * other branches' quantities; super admin in "all" mode sees every branch.
 */
export function visibleBranchQuantities(
  byBranch: Map<string | null, number> | undefined,
  scope: { mode: "all" | "one"; branchId: string | null },
  mainBranchId: string | null,
  scopedBranchIsMain: boolean
): BranchQuantity[] {
  const breakdown = branchQuantityBreakdown(byBranch, mainBranchId);
  if (scope.mode === "all") return breakdown;
  return breakdown.filter(
    (entry) =>
      entry.branchId === scope.branchId ||
      (scopedBranchIsMain && entry.branchId === null)
  );
}
