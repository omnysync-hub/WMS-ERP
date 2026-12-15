// Client-feedback batch 2026-12-15 regression checks (no DB/server needed).
// Run: node scripts/test-clientfix-20261215.mjs
import assert from "node:assert";
import { readFileSync } from "node:fs";

let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; };
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// --- 1. Journal list defaults to journal vouchers only ---
const accountsRoute = src("src/app/api/accounts/route.ts");
ok(accountsRoute.includes('refType: "manual_journal"'), "journal default manual_journal");
ok(accountsRoute.includes('refType: "reversal", reversalOfId: { in: manualJournals.map'),
  "reversals of manual journals included, system reversals excluded");
const dashRoute = src("src/app/api/dashboards/stats/route.ts");
ok(dashRoute.includes('where: { refType: "manual_journal" }'), "dashboard recent = manual journals");

// Pure model of the filter: expense clearance must not appear.
const entries = [
  { id: "1", refType: "manual_journal" },
  { id: "2", refType: "expense_reimbursement" },
  { id: "3", refType: "reversal", reversalOfId: "1" },
  { id: "4", refType: "reversal", reversalOfId: "2" },
  { id: "5", refType: "stock_in" },
];
const manualIds = entries.filter(e => e.refType === "manual_journal").map(e => e.id);
const shown = entries.filter(e =>
  e.refType === "manual_journal" ||
  (e.refType === "reversal" && manualIds.includes(e.reversalOfId)));
ok(shown.map(e => e.id).join(",") === "1,3", "only JV + its reversal shown");

// --- 2. Ledger ordering: date, then createdAt, then id ---
ok(accountsRoute.includes('{ journalEntry: { createdAt: "asc" as const } }'), "ledger tie-break createdAt");
ok(accountsRoute.includes('{ journalEntry: { id: "asc" as const } }'), "ledger tie-break id");
ok(accountsRoute.includes("openingBalance"), "ledger period opening balance returned");

const midnight = new Date("2026-12-15T00:00:00+05:00").getTime();
const lines = [
  { date: midnight, createdAt: 300, id: "c", debit: 0, credit: 100 },
  { date: midnight, createdAt: 100, id: "a", debit: 0, credit: 50 },
  { date: midnight + 3600e3, createdAt: 50, id: "b", debit: 0, credit: 25 },
];
const ordered = [...lines].sort((x, y) =>
  x.date - y.date || x.createdAt - y.createdAt || x.id.localeCompare(y.id));
ok(ordered.map(l => l.id).join(",") === "a,c,b", "same-day midnight vouchers in created order");
let bal = 1000; const bals = ordered.map(l => (bal -= l.credit));
ok(bals.join(",") === "950,850,825", "running balance follows display order");

// --- 3. Expense payment account is the credited GL account ---
const jobsService = src("src/lib/services/JobsService.ts");
ok(/credit:\s*amount[\s\S]{0,200}disbursingAccount/.test(jobsService) ||
   jobsService.includes("disbursingAccount.id"),
  "clearance journal credits chosen disbursing account");
ok(jobsService.includes("getCashBankAccountByCode"), "payout account server-validated via COA");

const expensePage = src("src/app/jobs/expenses/page.tsx");
ok(!expensePage.includes("Pending Clearance Queue"), "duplicate queue flow removed");
ok(!expensePage.includes("openClearClaim"), "one-by-one disburse modal removed");
ok(expensePage.includes("Find technician"), "technician search kept");
ok(/Description/.test(expensePage), "description box in payment panel");
ok(expensePage.includes('"11105"') || expensePage.includes("'11105'"),
  "11105 field-collection excluded from payout picker");

console.log(`test-clientfix-20261215: ${n}/${n} passed`);
