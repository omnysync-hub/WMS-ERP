/**
 * Branch-transfer approval modes + limit (CONTRACT.md):
 * AppSetting `branch_transfer_approval` = { stock:{mode,limit}, cash:{mode,limit} },
 * modes sending_admin | receiving_admin | super_admin | mixed_limit
 * (default mixed_limit: <= limit sending branch admin, > limit super admin).
 *
 * Cash leg is tested against the real pure helpers in
 * src/lib/branch/cashTransfer.ts. The stock leg is probed for an equivalent
 * helper and skipped with a reason until that slice exposes one.
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ACTORS, LHR, KHI, MAIN, resetMockPrisma } from "./helpers/fixtures.mjs";
import { importFirst, skipMissing } from "./helpers/load.mjs";

const CASH_CANDIDATES = ["src/lib/branch/cashTransfer.ts"];
let cash = null;

before(async () => {
  const { mod, missing } = await importFirst(CASH_CANDIDATES);
  if (!missing) cash = mod;
});
beforeEach(() => resetMockPrisma());

function needCash(t) {
  if (!cash) { skipMissing(t, "cash transfer lib", CASH_CANDIDATES); return false; }
  return true;
}

/** CashTransferActor-shaped actor (as loadCashTransferActor returns). */
function transferActor(base, extra = {}) {
  return {
    id: base.id, name: base.name, role: base.role,
    branchId: base.branchId,
    isSuperAdmin: base.role === "admin" && !base.branchId,
    isBranchAdmin: base.role === "branch_admin",
    allowedBranchIds: base.branchId ? [base.branchId] : [],
    canPost: true, canViewLedger: true, canApproveVouchers: false,
    ...extra,
  };
}

// LHR -> KHI cash transfer requested by an LHR manager (not the approver).
const TRANSFER = { fromBranchId: LHR, toBranchId: KHI, requestedById: ACTORS.managerLhr.id };
const LIMIT = 50_000;

test("approvalSide: each mode names the right approving side", (t) => {
  if (!needCash(t)) return;
  assert.equal(cash.approvalSide({ mode: "sending_admin", limit: LIMIT }, 1), "sending");
  assert.equal(cash.approvalSide({ mode: "sending_admin", limit: LIMIT }, 10_000_000), "sending");
  assert.equal(cash.approvalSide({ mode: "receiving_admin", limit: LIMIT }, 1), "receiving");
  assert.equal(cash.approvalSide({ mode: "super_admin", limit: LIMIT }, 1), "super");
});

test("approvalSide: mixed_limit boundary — at limit sending, above limit super", (t) => {
  if (!needCash(t)) return;
  const cfg = { mode: "mixed_limit", limit: LIMIT };
  assert.equal(cash.approvalSide(cfg, LIMIT - 1), "sending");
  assert.equal(cash.approvalSide(cfg, LIMIT), "sending");
  assert.equal(cash.approvalSide(cfg, LIMIT + 1), "super");
  assert.equal(cash.approvalSide(cfg, LIMIT * 100), "super");
});

test("mixed_limit: sending branch admin approves at/under limit, not above", (t) => {
  if (!needCash(t)) return;
  const cfg = { mode: "mixed_limit", limit: LIMIT };
  const sender = transferActor(ACTORS.branchAdminLhr);
  assert.equal(cash.canDecideTransfer(sender, TRANSFER, cfg, LIMIT).ok, true);
  assert.equal(cash.canDecideTransfer(sender, TRANSFER, cfg, LIMIT + 1).ok, false);
  // Super admin can decide above the limit.
  assert.equal(cash.canDecideTransfer(transferActor(ACTORS.superAdmin), TRANSFER, cfg, LIMIT + 1).ok, true);
});

test("sending_admin mode: only sending side approves; receiving admin and third branch cannot", (t) => {
  if (!needCash(t)) return;
  const cfg = { mode: "sending_admin", limit: LIMIT };
  assert.equal(cash.canDecideTransfer(transferActor(ACTORS.branchAdminLhr), TRANSFER, cfg, 999_999).ok, true);
  assert.equal(cash.canDecideTransfer(transferActor(ACTORS.branchAdminKhi), TRANSFER, cfg, 100).ok, false);
  assert.equal(cash.canDecideTransfer(transferActor(ACTORS.branchAdminMain), TRANSFER, cfg, 100).ok, false);
});

test("receiving_admin mode: only receiving side approves", (t) => {
  if (!needCash(t)) return;
  const cfg = { mode: "receiving_admin", limit: LIMIT };
  assert.equal(cash.canDecideTransfer(transferActor(ACTORS.branchAdminKhi), TRANSFER, cfg, 100).ok, true);
  assert.equal(cash.canDecideTransfer(transferActor(ACTORS.branchAdminLhr), TRANSFER, cfg, 100).ok, false);
});

test("super_admin mode: branch admins cannot approve at any amount", (t) => {
  if (!needCash(t)) return;
  const cfg = { mode: "super_admin", limit: LIMIT };
  assert.equal(cash.canDecideTransfer(transferActor(ACTORS.branchAdminLhr), TRANSFER, cfg, 1).ok, false);
  assert.equal(cash.canDecideTransfer(transferActor(ACTORS.branchAdminKhi), TRANSFER, cfg, 1).ok, false);
  assert.equal(cash.canDecideTransfer(transferActor(ACTORS.superAdmin), TRANSFER, cfg, 1).ok, true);
});

test("plain branch user (not branch admin, no approve-vouchers) cannot approve own branch's transfer", (t) => {
  if (!needCash(t)) return;
  const cfg = { mode: "sending_admin", limit: LIMIT };
  const plainUser = transferActor({ ...ACTORS.managerLhr, id: "user-other-lhr" });
  assert.equal(cash.canDecideTransfer(plainUser, TRANSFER, cfg, 100).ok, false);
  const voucherApprover = transferActor({ ...ACTORS.managerLhr, id: "user-other-lhr" }, { canApproveVouchers: true });
  assert.equal(cash.canDecideTransfer(voucherApprover, TRANSFER, cfg, 100).ok, true);
});

test("nobody approves their own request except super admin (flagged)", (t) => {
  if (!needCash(t)) return;
  const cfg = { mode: "sending_admin", limit: LIMIT };
  const selfRequest = { ...TRANSFER, requestedById: ACTORS.branchAdminLhr.id };
  const decision = cash.canDecideTransfer(transferActor(ACTORS.branchAdminLhr), selfRequest, cfg, 100);
  assert.equal(decision.ok, false);
  assert.equal(decision.selfApproval, true);

  const superSelf = { ...TRANSFER, requestedById: ACTORS.superAdmin.id };
  const superDecision = cash.canDecideTransfer(transferActor(ACTORS.superAdmin), superSelf, cfg, 100);
  assert.equal(superDecision.ok, true);
  assert.equal(superDecision.selfApproval, true);
});

test("explicit grant to the sending branch lets that admin decide; grant elsewhere does not", (t) => {
  if (!needCash(t)) return;
  const cfg = { mode: "sending_admin", limit: LIMIT };
  const granted = transferActor(ACTORS.branchAdminKhi, { allowedBranchIds: [KHI, LHR] });
  assert.equal(cash.canDecideTransfer(granted, TRANSFER, cfg, 100).ok, true);
  const wrongGrant = transferActor(ACTORS.branchAdminMain, { allowedBranchIds: [MAIN, KHI] });
  assert.equal(cash.canDecideTransfer(wrongGrant, TRANSFER, cfg, 100).ok, false);
});

test("parseCashApprovalConfig: defaults to mixed_limit, tolerates junk, keeps valid config", (t) => {
  if (!needCash(t)) return;
  for (const raw of [undefined, null, {}, { cash: {} }, { cash: { mode: "nonsense", limit: "x" } }, "junk"]) {
    const cfg = cash.parseCashApprovalConfig(raw);
    assert.equal(cfg.mode, "mixed_limit", `raw=${JSON.stringify(raw)}`);
    assert.ok(Number.isFinite(cfg.limit) && cfg.limit >= 0);
  }
  assert.deepEqual(
    cash.parseCashApprovalConfig({ stock: { mode: "super_admin", limit: 1 }, cash: { mode: "receiving_admin", limit: 12345 } }),
    { mode: "receiving_admin", limit: 12345 },
  );
});

test("getCashApprovalConfig reads branch_transfer_approval AppSetting (mocked prisma)", async (t) => {
  if (!needCash(t)) return;
  // Fixture setting: cash mixed_limit / 50,000.
  assert.deepEqual(await cash.getCashApprovalConfig(), { mode: "mixed_limit", limit: 50_000 });
  resetMockPrisma({ appSetting: [] });
  const fallback = await cash.getCashApprovalConfig();
  assert.equal(fallback.mode, "mixed_limit");
});

test("loadCashTransferActor derives branch home + grants from DB, not headers", async (t) => {
  if (!needCash(t)) return;
  const lhrAdmin = await cash.loadCashTransferActor({ ...ACTORS.branchAdminLhr });
  assert.equal(lhrAdmin.branchId, LHR);
  assert.equal(lhrAdmin.isBranchAdmin, true);
  assert.equal(lhrAdmin.isSuperAdmin, false);
  assert.deepEqual(lhrAdmin.allowedBranchIds, [LHR]);

  const multi = await cash.loadCashTransferActor({ ...ACTORS.multiBranchUser });
  assert.deepEqual([...multi.allowedBranchIds].sort(), [KHI, LHR].sort());

  const superAdmin = await cash.loadCashTransferActor({ ...ACTORS.superAdmin });
  assert.equal(superAdmin.isSuperAdmin, true);

  await assert.rejects(() => cash.loadCashTransferActor({ ...ACTORS.anonymous }), /forbidden|sign in/i);
  await assert.rejects(
    () => cash.loadCashTransferActor({ id: "user-ghost", role: "admin", name: "Ghost", branchId: null }),
    /forbidden|not active/i,
    "unknown user must not become super admin from headers alone",
  );
});

// --- Unified stock+cash approval (src/lib/branch/transferApproval.ts) ---
const UNIFIED_CANDIDATES = ["src/lib/branch/transferApproval.ts"];
let unified = null;
before(async () => {
  const { mod, missing } = await importFirst(UNIFIED_CANDIDATES);
  if (!missing) unified = mod;
});
function needUnified(t) {
  if (!unified) { skipMissing(t, "unified transfer approval lib", UNIFIED_CANDIDATES); return false; }
  return true;
}
const CFG = {
  stock: { mode: "mixed_limit", limit: 100_000 },
  cash: { mode: "mixed_limit", limit: 50_000 },
};
const stockTransfer = (value) => ({
  type: "stock", fromBranchId: LHR, toBranchId: KHI,
  requestedById: ACTORS.managerLhr.id,
  items: [{ quantity: 10, unitCost: value / 10 }],
});

test("stock mixed_limit: value is qty x unitCost; at limit sending admin, above super only", (t) => {
  if (!needUnified(t)) return;
  assert.equal(unified.computeTransferValue(stockTransfer(100_000)), 100_000);
  assert.equal(unified.canApproveTransfer(ACTORS.branchAdminLhr, stockTransfer(100_000), CFG), true);
  assert.equal(unified.canApproveTransfer(ACTORS.branchAdminLhr, stockTransfer(100_001), CFG), false);
  assert.equal(unified.canApproveTransfer(ACTORS.superAdmin, stockTransfer(100_001), CFG), true);
  const decision = unified.explainTransferApproval(ACTORS.branchAdminLhr, stockTransfer(100_001), CFG);
  assert.equal(decision.requiredApprover, "super_admin");
  assert.equal(decision.allowed, false);
});

test("stock modes: sending/receiving/super_admin route to the named admin only", (t) => {
  if (!needUnified(t)) return;
  const withMode = (mode) => ({ stock: { mode, limit: 100_000 }, cash: CFG.cash });
  const tr = stockTransfer(10_000);
  assert.equal(unified.canApproveTransfer(ACTORS.branchAdminLhr, tr, withMode("sending_admin")), true);
  assert.equal(unified.canApproveTransfer(ACTORS.branchAdminKhi, tr, withMode("sending_admin")), false);
  assert.equal(unified.canApproveTransfer(ACTORS.branchAdminKhi, tr, withMode("receiving_admin")), true);
  assert.equal(unified.canApproveTransfer(ACTORS.branchAdminLhr, tr, withMode("receiving_admin")), false);
  assert.equal(unified.canApproveTransfer(ACTORS.branchAdminLhr, tr, withMode("super_admin")), false);
  assert.equal(unified.canApproveTransfer(ACTORS.superAdmin, tr, withMode("super_admin")), true);
  // A plain branch user is not a branch admin, even in the sending branch.
  assert.equal(unified.canApproveTransfer(ACTORS.managerLhr, tr, withMode("sending_admin")), false);
  // Third-branch admin never approves.
  assert.equal(unified.canApproveTransfer(ACTORS.branchAdminMain, tr, withMode("sending_admin")), false);
});

test("stock and cash rules are independent (cash limit does not govern stock)", (t) => {
  if (!needUnified(t)) return;
  const cashTr = { type: "cash", fromBranchId: LHR, toBranchId: KHI, amount: 75_000, requestedById: ACTORS.managerLhr.id };
  // 75k: above cash limit (50k) -> super; below stock limit (100k) -> sending admin.
  assert.equal(unified.canApproveTransfer(ACTORS.branchAdminLhr, cashTr, CFG), false);
  assert.equal(unified.canApproveTransfer(ACTORS.branchAdminLhr, stockTransfer(75_000), CFG), true);
});

test("normalizeTransferApprovalConfig defaults to mixed_limit and rejects junk in strict mode", (t) => {
  if (!needUnified(t)) return;
  const fallback = unified.normalizeTransferApprovalConfig(null);
  assert.equal(fallback.stock.mode, "mixed_limit");
  assert.equal(fallback.cash.mode, "mixed_limit");
  assert.deepEqual(
    unified.normalizeTransferApprovalConfig({ stock: { mode: "super_admin", limit: 5 } }).stock,
    { mode: "super_admin", limit: 5 },
  );
  assert.throws(
    () => unified.normalizeTransferApprovalConfig({ stock: { mode: "anyone", limit: 5 } }, { strict: true }),
    /stock|mode|invalid/i,
  );
});

test("getTransferApprovalConfig reads the AppSetting row (mocked prisma)", async (t) => {
  if (!needUnified(t)) return;
  // Fixture: stock mixed_limit/100,000, cash mixed_limit/50,000.
  assert.deepEqual(await unified.getTransferApprovalConfig(), CFG);
  resetMockPrisma({ appSetting: [] });
  const fallback = await unified.getTransferApprovalConfig();
  assert.equal(fallback.stock.mode, "mixed_limit");
  assert.equal(fallback.cash.mode, "mixed_limit");
});
