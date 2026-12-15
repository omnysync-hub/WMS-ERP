/** Unit tests for DD/MM/YYYY date-input helpers. Run: npx tsx scripts/test-dateinput-20261215.ts */
import {
  isoInRange,
  isoToDisplay,
  maskDateDigits,
  parseDisplayToIso,
} from "../src/lib/dateInput";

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

// Display is always DD/MM/YYYY
eq(isoToDisplay("2026-12-05"), "05/12/2026", "5 Dec displays 05/12/2026");
eq(isoToDisplay("2026-01-31"), "31/01/2026", "31 Jan displays 31/01/2026");
eq(isoToDisplay(""), "", "empty stays empty");
eq(isoToDisplay(null), "", "null stays empty");
eq(isoToDisplay("2026-02-31"), "", "impossible ISO displays empty");

// Typed entry: day first, never swapped
eq(parseDisplayToIso("05/12/2026"), "2026-12-05", "05/12/2026 = 5 Dec");
eq(parseDisplayToIso("12/05/2026"), "2026-05-12", "12/05/2026 = 12 May");
eq(parseDisplayToIso("5/12/2026"), "2026-12-05", "single-digit day accepted");
eq(parseDisplayToIso("05-12-2026"), "2026-12-05", "dash separator accepted");
eq(parseDisplayToIso("29/02/2028"), "2028-02-29", "leap day accepted");

// Impossible dates rejected
eq(parseDisplayToIso("31/02/2026"), null, "31 Feb rejected");
eq(parseDisplayToIso("29/02/2026"), null, "29 Feb non-leap rejected");
eq(parseDisplayToIso("05/13/2026"), null, "month 13 rejected (no MM/DD swap)");
eq(parseDisplayToIso("00/12/2026"), null, "day 0 rejected");
eq(parseDisplayToIso("2026-12-05"), null, "ISO text not accepted as typed entry");
eq(parseDisplayToIso(""), null, "empty rejected");
eq(parseDisplayToIso("abc"), null, "garbage rejected");

// Round-trip
for (const iso of ["2026-12-05", "2027-01-01", "2028-02-29", "1999-06-15"]) {
  eq(parseDisplayToIso(isoToDisplay(iso)), iso, `round-trip ${iso}`);
}

// Typing mask
eq(maskDateDigits("05122026"), "05/12/2026", "mask full");
eq(maskDateDigits("0512"), "05/12", "mask partial");
eq(maskDateDigits("05"), "05", "mask day only");
eq(maskDateDigits("05/12/2026"), "05/12/2026", "mask idempotent");
eq(maskDateDigits("05122026999"), "05/12/2026", "mask caps at 8 digits");

// Range checks
eq(isoInRange("2026-12-05", "2026-12-01", "2026-12-31"), true, "in range");
eq(isoInRange("2026-11-30", "2026-12-01"), false, "before min");
eq(isoInRange("2027-01-01", undefined, "2026-12-31"), false, "after max");
eq(isoInRange("2026-12-05"), true, "no bounds");

console.log(`dateinput tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
