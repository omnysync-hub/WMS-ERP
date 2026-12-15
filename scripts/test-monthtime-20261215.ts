/** Unit tests for month/time/datetime input helpers. Run: npx tsx scripts/test-monthtime-20261215.ts */
import {
  dateTimeToDisplay,
  maskDateTimeDigits,
  maskMonthDigits,
  monthToDisplay,
  monthToEditText,
  parseDateTimeText,
  parseMonthText,
  parseTimeText,
  timeToDisplay,
} from "../src/lib/monthTimeInput";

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

// Month display / edit / parse round-trip
eq(monthToDisplay("2026-12"), "December 2026", "month displays name + year");
eq(monthToDisplay("2026-01"), "January 2026", "january displays");
eq(monthToDisplay(""), "", "empty month stays empty");
eq(monthToDisplay("2026-13"), "", "impossible month displays empty");
eq(monthToEditText("2026-12"), "12/2026", "month edit text MM/YYYY");
eq(parseMonthText("12/2026"), "2026-12", "12/2026 parses");
eq(parseMonthText("1/2026"), "2026-01", "single-digit month parses");
eq(parseMonthText("December 2026"), "2026-12", "month name parses");
eq(parseMonthText("Dec 2026"), "2026-12", "short month name parses");
eq(parseMonthText("13/2026"), null, "month 13 rejected");
eq(parseMonthText("00/2026"), null, "month 00 rejected");
eq(parseMonthText("2026-12"), null, "ISO typed month rejected (not swapped)");
eq(maskMonthDigits("122026"), "12/2026", "month mask");
eq(maskMonthDigits("12"), "12", "month mask partial");

// Time display / parse round-trip
eq(timeToDisplay("09:00"), "9:00 AM", "09:00 displays 9:00 AM");
eq(timeToDisplay("17:30"), "5:30 PM", "17:30 displays 5:30 PM");
eq(timeToDisplay("00:00"), "12:00 AM", "midnight displays 12:00 AM");
eq(timeToDisplay("12:00"), "12:00 PM", "noon displays 12:00 PM");
eq(timeToDisplay("23:59"), "11:59 PM", "23:59 displays");
eq(timeToDisplay(""), "", "empty time stays empty");
eq(parseTimeText("9:00 AM"), "09:00", "9 AM parses");
eq(parseTimeText("5:30 PM"), "17:30", "5:30 PM parses");
eq(parseTimeText("12:00 AM"), "00:00", "12 AM is midnight");
eq(parseTimeText("12:00 PM"), "12:00", "12 PM is noon");
eq(parseTimeText("17:30"), "17:30", "24h typed time parses");
eq(parseTimeText("09:00"), "09:00", "24h morning parses");
eq(parseTimeText("9pm"), "21:00", "9pm parses");
eq(parseTimeText("25:00"), null, "hour 25 rejected");
eq(parseTimeText("9:75 AM"), null, "minute 75 rejected");
eq(parseTimeText("13:00 PM"), null, "13 PM rejected");

// DateTime display / parse round-trip (PKT wall time, value unchanged)
eq(dateTimeToDisplay("2026-12-15T09:00"), "15/12/2026, 9:00 AM", "datetime displays DD/MM/YYYY + 12h");
eq(dateTimeToDisplay("2026-12-15T23:59"), "15/12/2026, 11:59 PM", "surveillance end displays");
eq(dateTimeToDisplay("2026-02-31T09:00"), "", "impossible date displays empty");
eq(parseDateTimeText("15/12/2026 9:00 AM"), "2026-12-15T09:00", "typed datetime parses day-first");
eq(parseDateTimeText("05/12/2026 5:30 PM"), "2026-12-05T17:30", "5 Dec not May 12");
eq(parseDateTimeText("15/12/2026 17:30"), "2026-12-15T17:30", "24h datetime parses");
eq(parseDateTimeText("31/02/2026 9:00 AM"), null, "31 Feb rejected");
eq(parseDateTimeText("15/12/2026 25:00"), null, "hour 25 rejected in datetime");
eq(maskDateTimeDigits("151220260900"), "15/12/2026 09:00", "datetime mask");
eq(maskDateTimeDigits("151220260900p"), "15/12/2026 09:00 PM", "datetime mask meridiem");

console.log(`monthtime tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
