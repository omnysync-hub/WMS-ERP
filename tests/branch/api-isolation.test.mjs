/**
 * API-level branch isolation for /api/branches + /api/branches/switch.
 *
 * Route handlers run for real; only the session lookup and Prisma are
 * mocked (helpers/mock-hooks.mjs). The injected session user must exist in
 * the fixture ErpUser table — branch authority is re-read from the DB by
 * the route code, exactly as in production.
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ACTORS, MAIN, LHR, KHI, makeReq, resetMockPrisma } from "./helpers/fixtures.mjs";
import { importFirst, skipMissing } from "./helpers/load.mjs";

let branchesRoute = null;
let switchRoute = null;

before(async () => {
  branchesRoute = (await importFirst(["src/app/api/branches/route.ts"])).mod ?? null;
  switchRoute = (await importFirst(["src/app/api/branches/switch/route.ts"])).mod ?? null;
});
beforeEach(() => {
  resetMockPrisma();
  globalThis.__branchTestSession = null;
});

function signIn(actor) {
  globalThis.__branchTestSession = {
    user: { id: actor.id, name: actor.name, username: actor.id, role: actor.role },
  };
}
const bodyOf = async (res) => (typeof res.json === "function" ? res.json() : res._body);

test("anonymous cannot list branches, create a branch, or switch scope", async (t) => {
  if (!branchesRoute || !switchRoute) { skipMissing(t, "branches API", ["src/app/api/branches/route.ts", "src/app/api/branches/switch/route.ts"]); return; }
  assert.equal((await branchesRoute.GET(makeReq())).status, 401);
  const create = await branchesRoute.POST(makeReq({ method: "POST", body: { code: "XXX-01", name: "Sneaky" } }));
  assert.ok([401, 403].includes(create.status), `create as anonymous: ${create.status}`);
  const sw = await switchRoute.POST(makeReq({ method: "POST", body: { branchId: KHI } }));
  assert.ok([401, 403].includes(sw.status), `switch as anonymous: ${sw.status}`);
});

test("branch admin lists only own branch and is pinned to it", async (t) => {
  if (!branchesRoute) { skipMissing(t, "branches API", ["src/app/api/branches/route.ts"]); return; }
  signIn(ACTORS.branchAdminLhr);
  const res = await branchesRoute.GET(makeReq({ cookieBranch: KHI }));
  assert.equal(res.status, 200);
  const body = await bodyOf(res);
  assert.deepEqual(body.branches.map((b) => b.id), [LHR]);
  assert.equal(body.currentBranchId, LHR, "forged wms_branch cookie must not move a branch admin");
  assert.equal(body.isSuperAdmin, false);
});

test("super admin lists all branches", async (t) => {
  if (!branchesRoute) { skipMissing(t, "branches API", ["src/app/api/branches/route.ts"]); return; }
  signIn(ACTORS.superAdmin);
  const res = await branchesRoute.GET(makeReq());
  assert.equal(res.status, 200);
  const body = await bodyOf(res);
  assert.deepEqual(body.branches.map((b) => b.id).sort(), [KHI, LHR, MAIN].sort());
  assert.equal(body.isSuperAdmin, true);
});

test("branch admin cannot create a branch (super admin only)", async (t) => {
  if (!branchesRoute) { skipMissing(t, "branches API", ["src/app/api/branches/route.ts"]); return; }
  signIn(ACTORS.branchAdminLhr);
  const res = await branchesRoute.POST(makeReq({ method: "POST", body: { code: "XXX-01", name: "Sneaky Branch" } }));
  assert.equal(res.status, 403);
});

test("switch: branch user/admin cannot switch to another branch or 'all'", async (t) => {
  if (!switchRoute) { skipMissing(t, "switch API", ["src/app/api/branches/switch/route.ts"]); return; }
  for (const actor of [ACTORS.branchAdminLhr, ACTORS.managerLhr]) {
    signIn(actor);
    const other = await switchRoute.POST(makeReq({ method: "POST", body: { branchId: KHI } }));
    assert.equal(other.status, 403, `${actor.role} switching to KHI`);
    const all = await switchRoute.POST(makeReq({ method: "POST", body: { branchId: "all" } }));
    assert.equal(all.status, 403, `${actor.role} switching to all`);
    const own = await switchRoute.POST(makeReq({ method: "POST", body: { branchId: LHR } }));
    assert.equal(own.status, 200, `${actor.role} confirming own branch`);
  }
});

test("switch: explicit grant allows the granted branch only", async (t) => {
  if (!switchRoute) { skipMissing(t, "switch API", ["src/app/api/branches/switch/route.ts"]); return; }
  signIn(ACTORS.multiBranchUser); // home LHR + grant KHI
  assert.equal((await switchRoute.POST(makeReq({ method: "POST", body: { branchId: KHI } }))).status, 200);
  assert.equal((await switchRoute.POST(makeReq({ method: "POST", body: { branchId: MAIN } }))).status, 403);
  assert.equal((await switchRoute.POST(makeReq({ method: "POST", body: { branchId: "all" } }))).status, 403);
});

test("switch: super admin may pick any branch or 'all'; unknown branch rejected", async (t) => {
  if (!switchRoute) { skipMissing(t, "switch API", ["src/app/api/branches/switch/route.ts"]); return; }
  signIn(ACTORS.superAdmin);
  assert.equal((await switchRoute.POST(makeReq({ method: "POST", body: { branchId: KHI } }))).status, 200);
  assert.equal((await switchRoute.POST(makeReq({ method: "POST", body: { branchId: "all" } }))).status, 200);
  const unknown = await switchRoute.POST(makeReq({ method: "POST", body: { branchId: "branch-nope" } }));
  assert.ok([400, 404].includes(unknown.status), `unknown branch: ${unknown.status}`);
});

test("switch GET reports home scope for branch users regardless of cookie", async (t) => {
  if (!switchRoute) { skipMissing(t, "switch API", ["src/app/api/branches/switch/route.ts"]); return; }
  signIn(ACTORS.managerLhr);
  const res = await switchRoute.GET(makeReq({ cookieBranch: KHI }));
  assert.equal(res.status, 200);
  const body = await bodyOf(res);
  assert.equal(body.mode, "one");
  assert.equal(body.branchId, LHR);
  assert.equal(body.isSuperAdmin, false);
});
