/**
 * BOQ cost/sale/margin normalisation (slice02 P0-5, 2026-12-24).
 * One rule everywhere (BOQ item door, revision snapshot, change orders):
 * marginPercent is markup ON COST: sale = cost x (1 + margin/100).
 * Exactly one value is derived; an inconsistent triple is refused, never
 * stored as-is. Explicit margin 0 is respected. Negative margin (sale
 * below cost) is allowed down to -100. Cost 0 with a sale price means
 * "cost not entered" (costMissing) — margin % is then 0, never faked.
 */
export interface BoqMarginResult {
  costRate: number;
  unitRate: number;
  marginPercent: number;
  costMissing: boolean;
}
const present = (v: unknown) => v !== undefined && v !== null && v !== "";
const round2 = (n: number) => Math.round(n * 100) / 100;

export function normalizeBoqMargin(input: {
  costRate?: unknown;
  unitRate?: unknown;
  marginPercent?: unknown;
}): BoqMarginResult | { error: string } {
  const hasCost = present(input.costRate);
  const hasSale = present(input.unitRate);
  const hasMargin = present(input.marginPercent);
  const cost = hasCost ? Number(input.costRate) : 0;
  const sale = hasSale ? Number(input.unitRate) : 0;
  const margin = hasMargin ? Number(input.marginPercent) : 0;
  if (hasCost && (!Number.isFinite(cost) || cost < 0)) return { error: "costRate must be a number >= 0." };
  if (hasSale && (!Number.isFinite(sale) || sale < 0)) return { error: "unitRate (sale rate) must be a number >= 0." };
  if (hasMargin && (!Number.isFinite(margin) || margin < -100 || margin > 10000))
    return { error: "marginPercent (markup on cost) must be between -100 and 10000." };

  if (hasCost && hasSale) {
    if (hasMargin) {
      const expectedSale = cost * (1 + margin / 100);
      if (Math.abs(sale - expectedSale) > 0.01)
        return {
          error: `Cost ${cost}, sale ${sale} and markup ${margin}% do not agree (sale should be ${round2(expectedSale)}). Enter any two of cost / sale / markup and the third is derived.`,
        };
    }
    if (cost > 0)
      return { costRate: round2(cost), unitRate: round2(sale), marginPercent: round2(((sale - cost) / cost) * 100), costMissing: false };
    // cost 0: no markup can be derived from a zero base.
    return { costRate: 0, unitRate: round2(sale), marginPercent: 0, costMissing: sale > 0 };
  }
  if (hasSale && hasMargin) {
    if (margin <= -100) {
      if (sale > 0) return { error: "markup -100% cannot produce a positive sale rate." };
      return { costRate: 0, unitRate: 0, marginPercent: -100, costMissing: false };
    }
    const derivedCost = round2(sale / (1 + margin / 100));
    return { costRate: derivedCost, unitRate: round2(sale), marginPercent: round2(margin), costMissing: derivedCost <= 0 && sale > 0 };
  }
  if (hasCost && hasMargin) {
    const derivedSale = round2(cost * (1 + margin / 100));
    return { costRate: round2(cost), unitRate: derivedSale, marginPercent: round2(margin), costMissing: cost <= 0 && derivedSale > 0 };
  }
  if (hasCost) return { costRate: round2(cost), unitRate: 0, marginPercent: cost > 0 ? -100 : 0, costMissing: false };
  if (hasSale) return { costRate: 0, unitRate: round2(sale), marginPercent: 0, costMissing: sale > 0 };
  return { costRate: 0, unitRate: 0, marginPercent: 0, costMissing: false };
}
