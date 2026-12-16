/** Unit tests for Track & Control math. Run: npx tsx scripts/test-track-control-20261216.ts */
import {
  computeTrackControl,
  headForCategory,
  normalizeTrackControlSettings,
  statusForExposure,
} from "../src/lib/projects/trackControl";

let passed = 0;
let failed = 0;
function eq(actual: unknown, expected: unknown, label: string) {
  if (actual === expected) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

// Settings normaliser: fail-safe defaults
eq(normalizeTrackControlSettings(undefined, undefined).warnPercent, 90, "default warn 90");
eq(normalizeTrackControlSettings(undefined, undefined).overrunMode, "warn_approval", "default mode");
eq(normalizeTrackControlSettings(80, "block").warnPercent, 80, "warn 80 kept");
eq(normalizeTrackControlSettings("75", "block").overrunMode, "block", "string warn + block");
eq(normalizeTrackControlSettings(0, "nonsense").warnPercent, 90, "warn 0 -> default");
eq(normalizeTrackControlSettings(150, null).warnPercent, 90, "warn >100 -> default");
eq(normalizeTrackControlSettings("abc", null).warnPercent, 90, "warn garbage -> default");

// Thresholds
eq(statusForExposure(1000, 0), "within", "no spend within");
eq(statusForExposure(1000, 899), "within", "89.9% within");
eq(statusForExposure(1000, 900), "approaching", "90% approaching");
eq(statusForExposure(1000, 1000), "approaching", "100% approaching, not exceeding");
eq(statusForExposure(1000, 1000.01), "exceeding", "over basis exceeding");
eq(statusForExposure(0, 1), "exceeding", "spend on zero basis exceeding");
eq(statusForExposure(1000, 800, 75), "approaching", "custom warn 75%");

// Head mapping
eq(headForCategory("material"), "material", "material head");
eq(headForCategory("labor"), "labour", "labor -> labour");
eq(headForCategory("subcontract"), "other", "subcontract -> other");
eq(headForCategory(null), "other", "null -> other");

// Item math: quoted sale/cost, margin derived from costRate
const base = computeTrackControl({
  boqItems: [
    { id: "a", itemCode: "M-1", description: "Copper pipe", category: "material", plannedQty: 100, unitRate: 1200, costRate: 1000 },
    { id: "b", itemCode: "L-1", description: "Installation", category: "labor", plannedQty: 10, unitRate: 5500, marginPercent: 10 },
  ],
});
eq(base.perItem[0].quotedAmount, 120000, "item a quoted sale");
eq(base.perItem[0].costQuoted, 100000, "item a quoted cost");
eq(base.perItem[0].marginQuoted, 20000, "item a margin quoted");
eq(base.perItem[0].status, "within", "item a within with no spend");
eq(base.perItem[0].forecast, 100000, "item a forecast = quoted cost untouched");
eq(base.perItem[1].costRate, 5000, "costRate derived from 10% markup");
eq(base.perItem[1].costQuoted, 50000, "item b quoted cost");
eq(base.totals.quotedSale, 175000, "total quoted sale");
eq(base.totals.quotedCost, 150000, "total quoted cost");
eq(base.totals.marginQuoted, 25000, "total margin quoted");
eq(base.totals.forecastFinalCost, 150000, "forecast = quoted cost untouched");
eq(base.perHead.length, 5, "all five heads present");
eq(base.perHead.find((h) => h.head === "labour")?.quoted, 50000, "labour head quoted");
eq(base.perHead.find((h) => h.head === "material")?.quoted, 100000, "material head quoted");

// Actuals + committed feed: material statuses, petty, expenses, PR/PO
const fed = computeTrackControl({
  boqItems: [
    { id: "a", itemCode: "M-1", description: "Pipe", category: "material", plannedQty: 100, unitRate: 1200, costRate: 1000, actualCost: 10000 },
  ],
  budgetHeads: [
    { head: "material", amount: 110000, status: "approved" },
    { head: "petty_cash", amount: 5000, status: "approved" },
  ],
  materialRequests: [
    { boqItemId: "a", qty: 40, estimatedRate: 1000, actualRate: 1100, status: "delivered" }, // actual 44,000
    { boqItemId: "a", qty: 30, estimatedRate: 1000, actualRate: 0, status: "pm_approved" }, // committed 30,000
    { boqItemId: "a", qty: 999, estimatedRate: 1000, status: "pending_pm" }, // neither
    { boqItemId: "a", qty: 999, estimatedRate: 1000, status: "returned" }, // neither
  ],
  pettyEntries: [{ head: "petty_cash", amount: 2000 }],
  expenses: [
    { kind: "petty_topup", amount: 50000 }, // funding, excluded
    { kind: "petty_spend", amount: 1000 },
    { kind: "expense", category: "transport", amount: 3000 },
  ],
  purchaseOrders: [
    { boqItemId: "a", totalAmount: 5000, status: "approved" }, // committed
    { boqItemId: "a", totalAmount: 777777, status: "draft" }, // excluded
  ],
});
const fedItem = fed.perItem[0];
eq(fedItem.actual, 54000, "item actual = actualCost + delivered material");
eq(fedItem.committed, 35000, "item committed = approved material + PO");
eq(fedItem.exposure, 89000, "item exposure");
eq(fedItem.variance, 11000, "item variance under quoted cost");
eq(fedItem.variancePercent, 11, "item variance %");
eq(fedItem.status, "within", "89% exposure still within at warn 90");
eq(fed.totals.actual, 60000, "total actual incl petty/transport, topup excluded");
eq(fed.totals.committed, 35000, "total committed");
eq(fed.totals.budget, 115000, "total budget");
eq(fed.totals.variance, 20000, "total variance vs budget basis");
eq(fed.perHead.find((h) => h.head === "petty_cash")?.actual, 3000, "petty head actual");
eq(fed.perHead.find((h) => h.head === "transport")?.actual, 3000, "transport head actual");
eq(fed.perHead.find((h) => h.head === "material")?.budget, 110000, "material budget");

// Approaching + exceeding + overrun counts
const over = computeTrackControl({
  boqItems: [
    { id: "a", category: "material", plannedQty: 10, unitRate: 120, costRate: 100, actualCost: 950 }, // 95% approaching
    { id: "b", category: "material", plannedQty: 10, unitRate: 120, costRate: 100, actualCost: 1300 }, // exceeding
    { id: "c", category: "labor", plannedQty: 10, unitRate: 120, costRate: 100, actualCost: 100 }, // within
  ],
});
eq(over.perItem[0].status, "approaching", "95% approaching");
eq(over.perItem[1].status, "exceeding", "130% exceeding");
eq(over.perItem[1].variance, -300, "overrun variance negative");
eq(over.perItem[1].variancePercent, -30, "overrun variance % negative");
eq(over.totals.itemOverrunCount, 1, "one item overrun");
eq(over.totals.itemApproachingCount, 1, "one item approaching");
// material head: quoted 2000, exposure 2250 -> exceeding head too
eq(over.totals.headOverrunCount, 1, "material head exceeding");
eq(over.totals.overrunCount, 2, "overrunCount = items + heads");

// Forecast + margin erosion from partial completion
const fc = computeTrackControl({
  boqItems: [
    // half done, spent 60k of 100k quoted cost -> projects 120k final
    { id: "a", category: "material", plannedQty: 100, unitRate: 1200, costRate: 1000, actualCost: 60000, completedQty: 50 },
    // fully done under budget -> forecast locks at exposure
    { id: "b", category: "material", plannedQty: 10, unitRate: 1200, costRate: 1000, actualCost: 8000, completedQty: 10 },
  ],
});
eq(fc.perItem[0].forecast, 120000, "forecast projects unit cost");
eq(fc.perItem[0].marginQuoted, 20000, "margin quoted 20k");
eq(fc.perItem[0].marginForecast, 0, "margin forecast wiped out");
eq(fc.perItem[0].marginErosion, 20000, "margin erosion 20k");
eq(fc.perItem[1].forecast, 8000, "completed item forecast = exposure");
eq(fc.totals.forecastFinalCost, 128000, "total forecast");
eq(fc.totals.marginErosion, 18000, "total erosion net of saving");

// Zero basis + unlinked spend
const zero = computeTrackControl({
  boqItems: [{ id: "a", category: "material", plannedQty: 0, unitRate: 0, actualCost: 500 }],
  pettyEntries: [{ amount: 250 }],
});
eq(zero.perItem[0].status, "exceeding", "zero-quote spend exceeding");
eq(zero.perItem[0].variancePercent, -100, "zero basis variance % -100");
eq(zero.totals.actual, 750, "unlinked petty in total actual");
eq(zero.totals.forecastFinalCost, 750, "unlinked spend rides on forecast");

// Empty input is safe
const empty = computeTrackControl({});
eq(empty.totals.quotedSale, 0, "empty quoted sale");
eq(empty.totals.status, "within", "empty within");
eq(empty.perHead.length, 5, "empty still five heads");

console.log(`trackControl: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
