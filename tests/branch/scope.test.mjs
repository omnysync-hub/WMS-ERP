/**
 * Scope resolution isolation (CONTRACT.md, slice 02 core lib).
 * Run: node --import ./tests/branch/helpers/register.mjs --test tests/branch/
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ACTORS, MAIN, LHR, KHI, makeReq, resetMockPrisma, isAccessError, attempt } from "./helpers/fixtures.mjs";
import { importFirst, skipMissing } from "./helpers/load.mjs";

const CANDIDATES = ["src/lib/branch/branchContext.ts"];
let ctx = null;

before(async () => {
  const { mod, missing } = await importFirst(CANDIDATES);
  if (!missing) ctx = mod;
});
beforeEach(() => {
  resetMockPrisma();
  ctx?.clearMainBranchCache?.();
});

function need(t) {
  if (!ctx) { skipMissing(t, "branch core lib", CANDIDATES); return false; }
  return true;
}

test("branch user is forced to own branch with no selection", async (t) => {
  if (!need(t)) return;
  const scope = await ctx.resolveBranchScope(makeReq(), ACTORS.managerLhr);
  assert.equal(scope.mode, "one");
  assert.equal(scope.branchId, LHR);
  assert.equal(scope.homeBranchId, LHR);
  assert.equal(scope.isSuperAdmin, false);
  assert.equal(scope.isBranchAdmin, false);
  assert.deepEqual(scope.allowedBranchIds, [LHR]);
});

test("branch user cannot switch to another branch via x-branch-id header", async (t) => {
  if (!need(t)) return;
  const { value, error } = await attempt(() =>
    ctx.resolveBranchScope(makeReq({ branchHeader: KHI }), ACTORS.managerLhr));
  // Contract: forced own, with 403 semantics for an explicit tamper attempt.
  // Either outcome is safe; landing in KHI is not.
  if (error) assert.ok(isAccessError(error), `expected BranchAccessError/403, got: ${error}`);
  else assert.equal(value.branchId, LHR);
});

test("branch user cannot select 'all' via header", async (t) => {
  if (!need(t)) return;
  const { value, error } = await attempt(() =>
    ctx.resolveBranchScope(makeReq({ branchHeader: "all" }), ACTORS.storekeeperKhi));
  if (error) assert.ok(isAccessError(error));
  else { assert.equal(value.mode, "one"); assert.equal(value.branchId, KHI); }
});

test("branch_admin cannot switch branches (header to other branch)", async (t) => {
  if (!need(t)) return;
  const { value, error } = await attempt(() =>
    ctx.resolveBranchScope(makeReq({ branchHeader: KHI }), ACTORS.branchAdminLhr));
  if (error) assert.ok(isAccessError(error), `expected BranchAccessError/403, got: ${error}`);
  else assert.equal(value.branchId, LHR);
});

test("branch_admin cannot select 'all', and is flagged isBranchAdmin in own branch", async (t) => {
  if (!need(t)) return;
  const own = await ctx.resolveBranchScope(makeReq(), ACTORS.branchAdminLhr);
  assert.equal(own.mode, "one");
  assert.equal(own.branchId, LHR);
  assert.equal(own.isBranchAdmin, true);
  assert.equal(own.isSuperAdmin, false);

  const { value, error } = await attempt(() =>
    ctx.resolveBranchScope(makeReq({ branchHeader: "all" }), ACTORS.branchAdminLhr));
  if (error) assert.ok(isAccessError(error));
  else assert.notEqual(value.mode, "all");
});

test("stale wms_branch cookie does not move a branch user to another branch", async (t) => {
  if (!need(t)) return;
  // Cookie is a preference, not a tamper signal: silent fallback to home is
  // acceptable, throwing is acceptable, KHI scope is not.
  const { value, error } = await attempt(() =>
    ctx.resolveBranchScope(makeReq({ cookieBranch: KHI }), ACTORS.managerLhr));
  if (!error) assert.equal(value.branchId, LHR);
});

test("super admin defaults to consolidated 'all' scope", async (t) => {
  if (!need(t)) return;
  const scope = await ctx.resolveBranchScope(makeReq(), ACTORS.superAdmin);
  assert.equal(scope.mode, "all");
  assert.equal(scope.branchId, null);
  assert.equal(scope.allowedBranchIds, "all");
  assert.equal(scope.isSuperAdmin, true);
});

test("super admin may pick one branch, and may pick 'all' explicitly", async (t) => {
  if (!need(t)) return;
  const one = await ctx.resolveBranchScope(makeReq({ branchHeader: LHR }), ACTORS.superAdmin);
  assert.equal(one.mode, "one");
  assert.equal(one.branchId, LHR);
  assert.equal(one.isMainBranch, false);

  const main = await ctx.resolveBranchScope(makeReq({ branchHeader: MAIN }), ACTORS.superAdmin);
  assert.equal(main.mode, "one");
  assert.equal(main.branchId, MAIN);
  assert.equal(main.isMainBranch, true);

  const all = await ctx.resolveBranchScope(makeReq({ branchHeader: "all" }), ACTORS.superAdmin);
  assert.equal(all.mode, "all");
});

test("super admin selection via wms_branch cookie works", async (t) => {
  if (!need(t)) return;
  const scope = await ctx.resolveBranchScope(makeReq({ cookieBranch: KHI }), ACTORS.superAdmin);
  assert.equal(scope.mode, "one");
  assert.equal(scope.branchId, KHI);
});

test("admin with branchId=null is super admin even without the flag", async (t) => {
  if (!need(t)) return;
  const scope = await ctx.resolveBranchScope(makeReq({ branchHeader: "all" }), ACTORS.adminNoFlag);
  assert.equal(scope.isSuperAdmin, true);
  assert.equal(scope.mode, "all");
});

test("admin pinned to a branch is NOT super admin", async (t) => {
  if (!need(t)) return;
  const pinnedAdmin = { id: "user-admin-lhr", role: "admin", name: "Pinned Admin", branchId: LHR, overrides: {} };
  const { value, error } = await attempt(() =>
    ctx.resolveBranchScope(makeReq({ branchHeader: "all" }), pinnedAdmin));
  if (error) assert.ok(isAccessError(error));
  else { assert.equal(value.isSuperAdmin, false); assert.notEqual(value.mode, "all"); }
});

test("explicit UserBranchAccess grant allows that branch, nothing beyond it", async (t) => {
  if (!need(t)) return;
  const granted = await ctx.resolveBranchScope(makeReq({ branchHeader: KHI }), ACTORS.multiBranchUser);
  assert.equal(granted.mode, "one");
  assert.equal(granted.branchId, KHI);
  assert.deepEqual([...granted.allowedBranchIds].sort(), [KHI, LHR].sort());

  const { value, error } = await attempt(() =>
    ctx.resolveBranchScope(makeReq({ branchHeader: MAIN }), ACTORS.multiBranchUser));
  if (error) assert.ok(isAccessError(error));
  else assert.notEqual(value.branchId, MAIN);
});

test("unknown branch header is rejected for super admin (no silent widening)", async (t) => {
  if (!need(t)) return;
  const { value, error } = await attempt(() =>
    ctx.resolveBranchScope(makeReq({ branchHeader: "branch-does-not-exist" }), ACTORS.superAdmin));
  if (error) assert.ok(error.status === 400 || isAccessError(error), `got: ${error}`);
  else assert.notEqual(value.branchId, "branch-does-not-exist");
});

test("assertCanAccessBranch / canAccessBranch enforce the allowed set", async (t) => {
  if (!need(t)) return;
  const lhr = await ctx.resolveBranchScope(makeReq(), ACTORS.managerLhr);
  ctx.assertCanAccessBranch(lhr, LHR); // own: no throw
  assert.throws(() => ctx.assertCanAccessBranch(lhr, KHI), (e) => isAccessError(e));
  assert.throws(() => ctx.assertCanAccessBranch(lhr, MAIN), (e) => isAccessError(e));
  // Legacy null-branch rows belong to main: LHR user must not reach them.
  assert.throws(() => ctx.assertCanAccessBranch(lhr, null), (e) => isAccessError(e));

  const mainAdmin = await ctx.resolveBranchScope(makeReq(), ACTORS.branchAdminMain);
  ctx.assertCanAccessBranch(mainAdmin, MAIN);
  ctx.assertCanAccessBranch(mainAdmin, null); // legacy rows are main's

  const superAll = await ctx.resolveBranchScope(makeReq(), ACTORS.superAdmin);
  ctx.assertCanAccessBranch(superAll, KHI);
  ctx.assertCanAccessBranch(superAll, null);
});

test("stampBranchId forces branch users to own branch on create", async (t) => {
  if (!need(t)) return;
  const lhr = await ctx.resolveBranchScope(makeReq(), ACTORS.managerLhr);
  assert.equal(ctx.stampBranchId(lhr), LHR);
  assert.equal(ctx.stampBranchId(lhr, LHR), LHR);
  // Asking to create in another branch must never stamp that branch.
  const { value, error } = await attempt(() => ctx.stampBranchId(lhr, KHI));
  if (error) assert.ok(isAccessError(error));
  else assert.equal(value, LHR);
});

test("stampBranchId: super admin in 'all' defaults to main, explicit pick honoured", async (t) => {
  if (!need(t)) return;
  const superAll = await ctx.resolveBranchScope(makeReq(), ACTORS.superAdmin);
  assert.equal(ctx.stampBranchId(superAll), MAIN);
  assert.equal(ctx.stampBranchId(superAll, KHI), KHI);
  const superOne = await ctx.resolveBranchScope(makeReq({ branchHeader: LHR }), ACTORS.superAdmin);
  assert.equal(ctx.stampBranchId(superOne), LHR);
});

test("getMainBranchId and listBranchesForActor are actor-scoped", async (t) => {
  if (!need(t)) return;
  assert.equal(await ctx.getMainBranchId(), MAIN);

  const superList = await ctx.listBranchesForActor(ACTORS.superAdmin);
  assert.deepEqual(superList.map((b) => b.id).sort(), [KHI, LHR, MAIN].sort());

  const lhrList = await ctx.listBranchesForActor(ACTORS.branchAdminLhr);
  assert.deepEqual(lhrList.map((b) => b.id), [LHR]);

  const multiList = await ctx.listBranchesForActor(ACTORS.multiBranchUser);
  assert.deepEqual(multiList.map((b) => b.id).sort(), [KHI, LHR].sort());
});

test("pre-migration (no Branch table) falls back to legacy unscoped scope, not a crash", async (t) => {
  if (!need(t)) return;
  resetMockPrisma({ __errors: { branch: { code: "P2021", message: "table Branch does not exist" } } });
  ctx.clearMainBranchCache?.();
  const scope = await ctx.resolveBranchScope(makeReq(), ACTORS.superAdmin);
  assert.equal(scope.mode, "all");
  assert.equal(await ctx.getMainBranchId(), null);
});
