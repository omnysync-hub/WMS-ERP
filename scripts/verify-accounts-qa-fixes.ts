/**
 * Pure-helper regression checks for the 2026-12-14 accounts/GL + vouchers QA
 * fixes. No database needed:  npx tsx scripts/verify-accounts-qa-fixes.ts
 * Exits non-zero on the first failed expectation group.
 */
import {
  parseMoneyAmount,
  parseMoneySide,
  parseVoucherDate,
  parsePktDay,
  parseCsv,
  parseStatementDate,
  fifoAging,
  MAX_VOUCHER_AMOUNT,
} from "../src/lib/voucherValidation";
import { pktDayFromString } from "../src/lib/pktTime";

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    console.log(`PASS ${name}`);
  } else {
    failures++;
    console.error(`FAIL ${name}`, detail ?? "");
  }
}

// --- amount coercion: boolean/array/sub-cent/cap rejected (vouchers D10) ---
check("bool amount rejected", "error" in parseMoneyAmount(true, "Amount"));
check("array amount rejected", "error" in parseMoneyAmount([5], "Amount"));
check("object amount rejected", "error" in parseMoneyAmount({ value: 5 }, "Amount"));
check("sub-cent 0.005 rejected", "error" in parseMoneyAmount(0.005, "Amount"));
check("sub-cent 10.005 rejected", "error" in parseMoneyAmount(10.005, "Amount"));
check("zero rejected", "error" in parseMoneyAmount(0, "Amount"));
check("negative rejected", "error" in parseMoneyAmount(-5, "Amount"));
check("over cap rejected", "error" in parseMoneyAmount(MAX_VOUCHER_AMOUNT + 1, "Amount"));
check("trillion rejected", "error" in parseMoneyAmount(1_000_000_000_000, "Amount"));
const okAmount = parseMoneyAmount("1,234.56", "Amount");
check("comma string amount ok", "amount" in okAmount && okAmount.amount === 1234.56, okAmount);
check("journal side zero ok", "amount" in parseMoneySide(0, "Debit") && (parseMoneySide(0, "Debit") as any).amount === 0);
check("journal side bool rejected", "error" in parseMoneySide(true, "Debit"));

// --- strict calendar dates: no rollover (vouchers D1) ---
check("2026-13-01 rejected", parsePktDay("2026-13-01") === null);
check("2026-12-32 rejected", parsePktDay("2026-12-32") === null);
check("2026-02-30 rejected", parsePktDay("2026-02-30") === null);
check("2026-02-29 rejected (not leap)", parsePktDay("2026-02-29") === null);
check("2028-02-29 ok (leap)", parsePktDay("2028-02-29") !== null);
check("pktDayFromString invalid -> null", pktDayFromString("2026-13-01") === null);
const dec1 = pktDayFromString("2026-12-01");
check(
  "pktDayFromString 2026-12-01 is PKT Dec 1",
  !!dec1 && dec1.month === 11 && dec1.day === 1,
  dec1
);

// --- voucher date policy: no future, max 92 days back (accounts-gl D10) ---
const now = new Date("2026-12-14T10:00:00+05:00");
check("today ok", "date" in parseVoucherDate("2026-12-14", now));
check("future rejected", "error" in parseVoucherDate("2027-05-01", now));
check("tomorrow rejected", "error" in parseVoucherDate("2026-12-15", now));
check("30 days back ok", "date" in parseVoucherDate("2026-11-14", now));
check("200 days back rejected", "error" in parseVoucherDate("2026-05-28", now));
check("invalid format rejected", "error" in parseVoucherDate("14/12/2026", now));
check("empty rejected at helper level", "error" in parseVoucherDate("", now));

// --- CSV quoting: quoted commas must not shift columns (accounts-gl D1) ---
const rows = parseCsv(
  'Date,Description,Reference,Debit,Credit,Balance\n' +
    '2026-12-10,"Payment, vendor ABC",REF1,500,,9500\n' +
    '2026-12-11,"He said ""paid""",REF2,,250,9750\n'
);
check("csv rows parsed", rows.length === 3, rows);
check("quoted comma kept in description", rows[1][1] === "Payment, vendor ABC", rows[1]);
check("debit column not shifted", rows[1][3] === "500", rows[1]);
check("escaped quotes unescaped", rows[2][1] === 'He said "paid"', rows[2]);

// --- statement dates strict ---
check("statement ISO ok", parseStatementDate("2026-12-10") !== null);
check("statement DD/MM/YYYY ok", parseStatementDate("10/12/2026") !== null);
check("statement 10 Dec 2026 ok", parseStatementDate("10 Dec 2026") !== null);
check("statement 2026-13-01 rejected", parseStatementDate("2026-13-01") === null);
check("statement garbage rejected", parseStatementDate("not-a-date") === null);

// --- FIFO ageing (accounts-gl D6): old 1000 (100d) + new 1000 (10d), paid 1500
//     => current 500, 90+ 0. Proportional would give 250/250. ---
const asOf = new Date("2026-12-14T00:00:00+05:00");
const aging = fifoAging(
  [
    { amount: 1000, date: new Date("2026-09-05T00:00:00+05:00") },
    { amount: 1000, date: new Date("2026-12-04T00:00:00+05:00") },
  ],
  1500,
  asOf
);
check("fifo current = 500", aging.current === 500, aging);
check("fifo 90+ = 0", aging.days90Plus === 0, aging);
// dueDate drives the bucket, not posting date
const dueAging = fifoAging(
  [{ amount: 800, date: new Date("2026-12-04T00:00:00+05:00"), dueDate: new Date("2026-09-01T00:00:00+05:00") }],
  0,
  asOf
);
check("dueDate ages into 90+", dueAging.days90Plus === 800, dueAging);

if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("\nAll accounts QA helper checks passed.");
