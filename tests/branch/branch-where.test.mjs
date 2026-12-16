/**
 * branchWhere() fragment + main-branch null-legacy matching.
 *
 * Assertions are semantic: the fragment is applied to fixture rows with the
 * mock's Prisma-where matcher, so any fragment shape that selects exactly
 * the right rows passes — and one that leaks another branch's rows fails.
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ACTORS, MAIN, LHR, KHI, SCOPED_ROWS, makeReq, resetMockPrisma, matchesWhere } from "./helpers/fixtures.mjs";
import { importFirst, skipMissing } from "./helpers/load.mjs";

const CANDIDATES = ["src/lib/branch/branchContext.ts"];
let ctx = null;

before(async () => {
  const { mod, missing } = await importFirst(CANDIDATES);
  if (!missing) ctx = mod;
});
beforeEach(() => { resetMockPrisma(); ctx?.clearMainBranchCache?.(); });

function need(t) {
  if (!ctx) { skipMissing(t, "branch core lib", CANDIDATES); return false; }
  return true;
}
const idsMatching = (where) => SCOPED_ROWS.filter((r) => matchesWhere(r, where)).map((r) => r.id).sort();

test("mode 'all' (super admin consolidated) adds no branch filter", async (t) => {
  if (!need(t)) return;
  const scope = await ctx.resolveBranchScope(makeReq(), ACTORS.superAdmin);
  const where = await ctx.branchWhere(scope);
  assert.deepEqual(idsMatching(where), ["row-khi", "row-legacy-null", "row-lhr", "row-main"]);
});

test("non-main branch scope matches only its own rows, never legacy null", async (t) => {
  if (!need(t)) return;
  const scope = await ctx.resolveBranchScope(makeReq(), ACTORS.managerLhr);
  const where = await ctx.branchWhere(scope);
  assert.deepEqual(idsMatching(where), ["row-lhr"]);
});

test("main branch scope matches main rows AND null-legacy rows, nothing else", async (t) => {
  if (!need(t)) return;
  const scope = await ctx.resolveBranchScope(makeReq(), ACTORS.branchAdminMain);
  assert.equal(scope.branchId, MAIN);
  const where = await ctx.branchWhere(scope);
  assert.deepEqual(idsMatching(where), ["row-legacy-null", "row-main"]);
});

test("super admin viewing main gets the null-legacy rows; viewing LHR does not", async (t) => {
  if (!need(t)) return;
  const mainScope = await ctx.resolveBranchScope(makeReq({ branchHeader: MAIN }), ACTORS.superAdmin);
  assert.deepEqual(idsMatching(await ctx.branchWhere(mainScope)), ["row-legacy-null", "row-main"]);

  const lhrScope = await ctx.resolveBranchScope(makeReq({ branchHeader: LHR }), ACTORS.superAdmin);
  assert.deepEqual(idsMatching(await ctx.branchWhere(lhrScope)), ["row-lhr"]);
});

test("branchWhere honours a custom field name", async (t) => {
  if (!need(t)) return;
  const rows = [
    { id: "a", employeeBranchId: LHR },
    { id: "b", employeeBranchId: KHI },
    { id: "c", employeeBranchId: null },
  ];
  const lhr = await ctx.resolveBranchScope(makeReq(), ACTORS.managerLhr);
  const where = await ctx.branchWhere(lhr, "employeeBranchId");
  assert.deepEqual(rows.filter((r) => matchesWhere(r, where)).map((r) => r.id), ["a"]);

  const main = await ctx.resolveBranchScope(makeReq(), ACTORS.branchAdminMain);
  const mainWhere = await ctx.branchWhere(main, "employeeBranchId");
  // Main scope on the custom field: legacy null row only (a=LHR, b=KHI are other branches).
  assert.deepEqual(rows.filter((r) => matchesWhere(r, mainWhere)).map((r) => r.id), ["c"]);
});

test("branchWhere composes with other filters (spread into a larger where)", async (t) => {
  if (!need(t)) return;
  const rows = [
    { id: "lhr-open", branchId: LHR, status: "open" },
    { id: "lhr-done", branchId: LHR, status: "done" },
    { id: "khi-open", branchId: KHI, status: "open" },
    { id: "legacy-open", branchId: null, status: "open" },
  ];
  const lhr = await ctx.resolveBranchScope(makeReq(), ACTORS.managerLhr);
  const where = { ...(await ctx.branchWhere(lhr)), status: "open" };
  assert.deepEqual(rows.filter((r) => matchesWhere(r, where)).map((r) => r.id), ["lhr-open"]);
});

test("hand-built scopes (contract shape only) still filter correctly", async (t) => {
  if (!need(t)) return;
  // Exactly the CONTRACT.md BranchScope fields, no extension fields.
  const lhrScope = { mode: "one", branchId: LHR, allowedBranchIds: [LHR], isSuperAdmin: false, isBranchAdmin: true, homeBranchId: LHR };
  assert.deepEqual(idsMatching(await ctx.branchWhere(lhrScope)), ["row-lhr"]);

  const allScope = { mode: "all", branchId: null, allowedBranchIds: "all", isSuperAdmin: true, isBranchAdmin: false, homeBranchId: null };
  assert.equal(idsMatching(await ctx.branchWhere(allScope)).length, SCOPED_ROWS.length);
});
