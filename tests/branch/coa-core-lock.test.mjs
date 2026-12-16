/**
 * COA per-branch core-lock rules (CONTRACT.md, slice 05):
 * - Account.branchId + @@unique([branchId, code]): identical codes per branch.
 * - isCoreLocked core accounts (cash/bank, receivables, payables,
 *   inter-branch) cannot be renamed/recoded/reparented/deactivated/deleted.
 * - Branch account lookup never returns another branch's account; main also
 *   owns legacy null-branch rows until backfill.
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { MAIN, LHR, KHI, resetMockPrisma, matchesWhere } from "./helpers/fixtures.mjs";
import { importFirst, repoRoot, skipMissing } from "./helpers/load.mjs";

const CANDIDATES = ["src/lib/branch/coa.ts"];
let coa = null;

before(async () => {
  const { mod, missing } = await importFirst(CANDIDATES);
  if (!missing) coa = mod;
});
beforeEach(() => resetMockPrisma());

function need(t) {
  if (!coa) { skipMissing(t, "branch COA lib", CANDIDATES); return false; }
  return true;
}

test("core code patterns: cash/bank, receivables, payables, inter-branch are core", (t) => {
  if (!need(t)) return;
  for (const code of ["11101", "11102", "11103", "11201", "11206", "21101", "21108", "11303"]) {
    assert.equal(coa.isCoreAccountCode(code), true, `${code} should be core-locked`);
  }
  // Inter-branch by name, whatever the code.
  assert.equal(coa.isCoreAccountCode("11401", "Inter-Branch Clearing"), true);
  assert.equal(coa.isCoreAccountCode("99999", "Due from Branch – Lahore"), true);
});

test("non-core accounts are not locked (rent, utilities, ancestor groups)", (t) => {
  if (!need(t)) return;
  for (const [code, name] of [["52101", "Office Rent"], ["52201", "Utilities"], ["11", "Current Assets"], ["21", "Current Liabilities"], ["41101", "Service Revenue"]]) {
    assert.equal(coa.isCoreAccountCode(code, name), false, `${code} ${name} should not be core`);
    assert.equal(coa.isCoreLockedAccount({ code, name, isCoreLocked: false }), false);
  }
});

test("stored isCoreLocked flag locks even a non-pattern code; pattern locks pre-backfill rows", (t) => {
  if (!need(t)) return;
  assert.equal(coa.isCoreLockedAccount({ code: "52101", name: "Rent", isCoreLocked: true }), true);
  // Legacy row created before the flag existed: flag false/absent, code still core.
  assert.equal(coa.isCoreLockedAccount({ code: "11101", name: "Cash in Hand", isCoreLocked: false }), true);
  assert.equal(coa.isCoreLockedAccount({ code: "11101", name: "Cash in Hand" }), true);
});

test("coreLockError blocks rename/recode/delete/reparent/deactivate for core, allows free accounts", (t) => {
  if (!need(t)) return;
  const core = { code: "11101", name: "Cash in Hand", isCoreLocked: true };
  for (const op of ["rename", "recode", "delete", "reparent", "deactivate"]) {
    const err = coa.coreLockError(core, op);
    assert.ok(typeof err === "string" && err.length > 0, `${op} on core account must be blocked`);
    assert.match(err, /core/i);
  }
  const free = { code: "52101", name: "Lahore Office Rent", isCoreLocked: false };
  for (const op of ["rename", "recode", "delete", "reparent", "deactivate"]) {
    assert.equal(coa.coreLockError(free, op), null, `${op} on free account must be allowed`);
  }
});

test("branchAccountWhere isolates branches; main also owns legacy null rows", (t) => {
  if (!need(t)) return;
  const rows = [
    { id: "main-cash", branchId: MAIN }, { id: "legacy-cash", branchId: null },
    { id: "lhr-cash", branchId: LHR }, { id: "khi-cash", branchId: KHI },
  ];
  const pick = (where) => rows.filter((r) => matchesWhere(r, where)).map((r) => r.id).sort();
  assert.deepEqual(pick(coa.branchAccountWhere(LHR)), ["lhr-cash"]);
  assert.deepEqual(pick(coa.branchAccountWhere(KHI)), ["khi-cash"]);
  assert.deepEqual(pick(coa.branchAccountWhere(MAIN, { isMain: true })), ["legacy-cash", "main-cash"]);
  assert.deepEqual(pick(coa.branchAccountWhere(null)), ["legacy-cash"]);
});

test("resolveAccountByCodeForBranch returns that branch's identical-code account only", async (t) => {
  if (!need(t)) return;
  // Fixture: code 11101 exists in MAIN, LHR, KHI and as a legacy null row.
  assert.equal((await coa.resolveAccountByCodeForBranch("11101", LHR))?.id, "acc-lhr-cash");
  assert.equal((await coa.resolveAccountByCodeForBranch("11101", KHI))?.id, "acc-khi-cash");
  // Main: stamped MAIN row wins over the legacy null duplicate.
  assert.equal((await coa.resolveAccountByCodeForBranch("11101", MAIN))?.id, "acc-main-cash");
  // A code that exists only in LHR must not resolve for KHI.
  assert.equal(await coa.resolveAccountByCodeForBranch("52101", KHI), null);
  assert.equal((await coa.resolveAccountByCodeForBranch("52101", LHR))?.id, "acc-lhr-rent");
});

test("mapAccountIdToBranch maps by identical code, never across to a different code", async (t) => {
  if (!need(t)) return;
  assert.equal(await coa.mapAccountIdToBranch("acc-lhr-cash", KHI), "acc-khi-cash");
  assert.equal(await coa.mapAccountIdToBranch("acc-lhr-rent", KHI), null);
  assert.equal(await coa.mapAccountIdToBranch("acc-missing", KHI), null);
});

test("consolidatedAccountMapping groups identical codes across branches", async (t) => {
  if (!need(t)) return;
  const mapping = await coa.consolidatedAccountMapping();
  assert.equal(mapping["11101"].isCoreLocked, true);
  assert.equal(mapping["11101"].accountIdByBranch[LHR], "acc-lhr-cash");
  assert.equal(mapping["11101"].accountIdByBranch[KHI], "acc-khi-cash");
  assert.equal(mapping["52101"].accountIdByBranch[LHR], "acc-lhr-rent");
  assert.equal(mapping["52101"].accountIdByBranch[KHI], undefined);
});

test("schema contract: Account has branchId, isCoreLocked, @@unique([branchId, code]), code not globally unique", () => {
  const schemaPath = path.join(repoRoot, "prisma/schema.prisma");
  assert.ok(existsSync(schemaPath), "prisma/schema.prisma missing");
  const schema = readFileSync(schemaPath, "utf8");
  const accountModel = schema.match(/^model Account \{([\s\S]*?)^\}/m)?.[1] ?? "";
  assert.match(accountModel, /branchId\s+String\?/, "Account.branchId must be nullable (null = main legacy)");
  assert.match(accountModel, /isCoreLocked\s+Boolean\s+@default\(false\)/);
  assert.match(accountModel, /@@unique\(\[branchId,\s*code\]\)/, "identical codes per branch need @@unique([branchId, code])");
  assert.doesNotMatch(accountModel, /^\s*code\s+String\s+@unique/m, "code must not stay globally @unique");
  assert.match(schema, /^model Branch \{/m);
  assert.match(schema, /^model UserBranchAccess \{/m);
  assert.match(schema, /^model BranchTransfer \{/m);
  assert.match(schema, /^model BranchTransferItem \{/m);
});
