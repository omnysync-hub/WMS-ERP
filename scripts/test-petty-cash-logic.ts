/**
 * Pure-logic tests for module 07 petty cash (no DB).
 * Run: npx tsx scripts/test-petty-cash-logic.ts
 */
import {
  canTransition,
  clearanceMath,
  dailyBalance,
  dailySlipNumber,
  isClaimRoutedCategory,
  isOpenStatus,
  normalizeTitle,
  slipNumber,
  validateReturned,
} from "../src/lib/petty/pettyCash";

let pass = 0;
let fail = 0;
function eq(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++;
  else {
    fail++;
    console.error(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
  }
}

// Chain order: no release before approve, no clear before statement approval.
eq("approve from requested", canTransition("approve", "requested"), true);
eq("release from requested blocked", canTransition("release", "requested"), false);
eq("release from approved", canTransition("release", "approved"), true);
eq("entry before release blocked", canTransition("add_entry", "approved"), false);
eq("clear from released blocked", canTransition("clear", "released"), false);
eq("clear from statement_submitted blocked", canTransition("clear", "statement_submitted"), false);
eq("clear from statement_approved", canTransition("clear", "statement_approved"), true);
eq("settle only partially_cleared", canTransition("settle_shortfall", "cleared"), false);
eq("pay only claim_payable", canTransition("pay_excess", "claim_payable"), true);

// One-open rule statuses.
for (const s of ["requested", "approved", "released", "statement_submitted", "statement_approved", "partially_cleared", "claim_payable"]) {
  eq(`open blocks new: ${s}`, isOpenStatus(s), true);
}
for (const s of ["cleared", "rejected", "cancelled"]) eq(`terminal frees new: ${s}`, isOpenStatus(s), false);

// Clearance math.
eq("exact clear", clearanceMath(10000, 7000, 3000), { released: 10000, spent: 7000, returned: 3000, shortfall: 0, excess: 0, status: "cleared" });
eq("shortfall", clearanceMath(10000, 7000, 2000).status, "partially_cleared");
eq("shortfall amount", clearanceMath(10000, 7000, 2000).shortfall, 1000);
eq("excess", clearanceMath(10000, 11500, 0), { released: 10000, spent: 11500, returned: 0, shortfall: 0, excess: 1500, status: "claim_payable" });
eq("nothing spent, all returned", clearanceMath(5000, 0, 5000).status, "cleared");
eq("nothing spent, nothing returned = full shortfall", clearanceMath(5000, 0, 0).shortfall, 5000);
eq("paisa rounding", clearanceMath(100.1, 33.33, 66.77).status, "cleared");

// Returned validation.
eq("return more than unspent blocked", validateReturned(10000, 7000, 3001) !== null, true);
eq("return exact unspent ok", validateReturned(10000, 7000, 3000), null);
eq("negative return blocked", validateReturned(10000, 7000, -1) !== null, true);
eq("return with excess spend blocked", validateReturned(10000, 11000, 1) !== null, true);

// Daily sheet ties to GL movements.
const sheet = dailyBalance({ date: "2026-12-24", opening: 20000, topups: 30000, releases: 10000, returns: 3000, excessPaid: 1500, otherNet: -2000 });
eq("daily closing", sheet.closing, 39500);
eq("daily slip", dailySlipNumber("2026-12-24"), "PC-DAY-20261224");
eq("slip number", slipNumber(2026, 42), "PC-2026-0042");

// Double-count helpers.
eq("normalize title", normalizeTitle("  Food   (Lunch)!! "), "food lunch");
eq("food claim-routed", isClaimRoutedCategory("food"), true);
eq("fuel claim-routed", isClaimRoutedCategory("FUEL"), true);
eq("office not claim-routed", isClaimRoutedCategory("OFFICE"), false);

console.log(`petty-cash logic: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
