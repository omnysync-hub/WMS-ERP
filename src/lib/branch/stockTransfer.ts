/**
 * Inter-branch STOCK transfers (multi-branch slice 10, 2026-12-15).
 *
 * Flow: draft -> submit (pending_approval) -> approve per the
 * `branch_transfer_approval` AppSetting ({stock:{mode,limit}}) -> dispatch
 * (in_transit, stock leaves the sending branch) -> receive full/partial at
 * the destination (partially_received, short/damaged quantities recorded)
 * -> close (received). Reject (pending_approval) and cancel (draft |
 * pending_approval | approved) are terminal and move no stock.
 *
 * Stock model (slice 08): products are SHARED across branches; quantities
 * are per branch in the StockLedger (branchId on every row, null = Main
 * Branch legacy). Dispatch checks the SENDING branch's ledger balance
 * under product-row locks, decrements the global Product.stockQuantity
 * counter (cache, as everywhere else) and writes ledger OUT rows stamped
 * with the sending branch. Receipt increments the counter and writes
 * ledger IN rows stamped with the receiving branch. Units in transit are
 * therefore in neither branch's balance and out of the global counter,
 * exactly like the legacy single-warehouse transfer flow.
 *
 * GL (both sides, via AccountsPostingService, refId = transferNo like the
 * cash slice; each entry stamped with its branchId in the same tx):
 *   dispatch, sending books:    Dr Stock-in-Transit (11303, sending)
 *                               Cr Stock (1200/1210 per product, sending)
 *   receipt, receiving books:   Dr Stock (receiving, received value)
 *                               Dr Stock Adjustment expense (receiving,
 *                                  short/damaged value)
 *                               Cr Inter-Branch Payable (21108, receiving)
 *   receipt, sending mirror:    Dr Inter-Branch Receivable (11206, sending)
 *                               Cr Stock-in-Transit (11303, sending)
 * The inter-branch ledgers are the same core accounts the cash slice
 * uses (11206 due-from / 21108 due-to), so a branch's balances are its
 * net position against other branches across cash AND stock, and on
 * consolidation they eliminate while in-transit nets to the value
 * physically on the road. Short stock is expensed at the receiving branch
 * and still owed to the sending branch through 21108 — recorded, never
 * silently absorbed. Accounts are resolved by CODE inside each branch's
 * chart (core accounts share codes across branches); the stock/transit/
 * adjustment codes come from the existing account mappings.
 *
 * Invariant: per item, receivedQty + shortQty <= quantity while open and
 * == quantity once closed (status received). Values use cumulative
 * rounding (see receiptLineValues) so partial receipts telescope exactly
 * to the dispatched value — no paisa drift in Stock-in-Transit.
 *
 * unitCost is snapshotted from Product.costPrice when the draft is
 * created/edited and is the valuation for approval, dispatch, receipt and
 * shortage alike, so the approved value is the posted value.
 *
 * Prisma delegates for the new multi-branch models are reached through
 * `any` casts (written in parallel with the schema slice, before the
 * client was regenerated — same convention as cashTransfer.ts).
 */
import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { InventoryService } from "@/lib/services/InventoryService";
import { actorHasPermission, type ErpActor } from "@/lib/auth/erpActor";
import { isServiceProduct } from "@/lib/inventory/physicalStock";
import { pktParts } from "@/lib/pktTime";
import { resolveInterBranchAccount } from "@/lib/branch/cashTransfer";
import {
  INTER_BRANCH_PAYABLE_CODE,
  INTER_BRANCH_RECEIVABLE_CODE,
} from "@/lib/branch/coa";

export type StockApprovalMode =
  | "sending_admin"
  | "receiving_admin"
  | "super_admin"
  | "mixed_limit";

export interface StockApprovalConfig {
  mode: StockApprovalMode;
  /** mixed_limit only: at or below this PKR value the sending branch
   *  admin approves; above it a super admin must. */
  limit: number;
}

/** Contract default: mixed_limit. The limit itself is a client decision;
 *  PKR 100,000 is the shipped default (same as cash) until Settings
 *  changes it. */
export const DEFAULT_STOCK_APPROVAL: StockApprovalConfig = {
  mode: "mixed_limit",
  limit: 100_000,
};

export const STOCK_TRANSFER_STATUSES = [
  "draft",
  "pending_approval",
  "approved",
  "in_transit",
  "partially_received",
  "received",
  "rejected",
  "cancelled",
] as const;

export class StockTransferError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = "STOCK_TRANSFER_ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Actor enriched from the DB: branch home + explicit grants are read from
 *  ErpUser/UserBranchAccess, never trusted from request headers. */
export interface StockTransferActor {
  id: string;
  name: string;
  role: string;
  branchId: string | null;
  isSuperAdmin: boolean;
  isBranchAdmin: boolean;
  /** Home branch + UserBranchAccess grants (empty for super admin = all). */
  allowedBranchIds: string[];
  canTransfer: boolean;
  canSeeCosts: boolean;
}

type Db = any;

function db(client?: unknown): Db {
  return (client ?? prisma) as Db;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const EPS = 1e-9;

export async function loadStockTransferActor(
  actor: ErpActor
): Promise<StockTransferActor> {
  if (!actor?.id || actor.id === "anonymous" || actor.role === "anonymous") {
    throw new StockTransferError(
      "Forbidden: sign in to work with branch stock transfers.",
      403,
      "PERMISSION_DENIED"
    );
  }
  const user = await db().erpUser.findUnique({
    where: { id: actor.id },
    select: {
      id: true,
      name: true,
      role: true,
      status: true,
      branchId: true,
      branchAccesses: { select: { branchId: true } },
    },
  });
  if (!user || user.status !== "active") {
    throw new StockTransferError(
      "Forbidden: your user account is not active.",
      403,
      "PERMISSION_DENIED"
    );
  }
  const role = String(user.role || actor.role || "").toLowerCase();
  const branchId: string | null = user.branchId ?? null;
  // Contract: existing `admin` with branchId=null is Super Admin. An admin
  // pinned to a branch is that branch's admin, not a super admin.
  const isSuperAdmin = role === "admin" && !branchId;
  const allowed = new Set<string>();
  if (branchId) allowed.add(branchId);
  for (const grant of user.branchAccesses ?? []) allowed.add(grant.branchId);
  const permActor = { role, overrides: actor.overrides };
  return {
    id: user.id,
    name: user.name || actor.name,
    role,
    branchId,
    isSuperAdmin,
    isBranchAdmin: role === "branch_admin" || (role === "admin" && !!branchId),
    allowedBranchIds: Array.from(allowed),
    canTransfer:
      isSuperAdmin ||
      actorHasPermission(permActor, "inventory.branch_transfers"),
    canSeeCosts:
      isSuperAdmin ||
      actorHasPermission(permActor, "inventory.view_costs") ||
      actorHasPermission(permActor, "procurement.costs.view"),
  };
}

export function stockActorCanAccessBranch(
  actor: StockTransferActor,
  branchId: string
): boolean {
  return actor.isSuperAdmin || actor.allowedBranchIds.includes(branchId);
}

/** Parse the stock leg of AppSetting `branch_transfer_approval`,
 *  tolerating a missing/partial value (defaults above). Pure. */
export function parseStockApprovalConfig(raw: unknown): StockApprovalConfig {
  const stock =
    raw && typeof raw === "object" ? (raw as any).stock ?? raw : null;
  const modes: StockApprovalMode[] = [
    "sending_admin",
    "receiving_admin",
    "super_admin",
    "mixed_limit",
  ];
  const mode = modes.includes(stock?.mode)
    ? (stock.mode as StockApprovalMode)
    : DEFAULT_STOCK_APPROVAL.mode;
  const limitRaw = Number(stock?.limit);
  const limit =
    Number.isFinite(limitRaw) && limitRaw >= 0
      ? limitRaw
      : DEFAULT_STOCK_APPROVAL.limit;
  return { mode, limit };
}

export async function getStockApprovalConfig(
  client?: unknown
): Promise<StockApprovalConfig> {
  const setting = await db(client).appSetting.findUnique({
    where: { key: "branch_transfer_approval" },
    select: { value: true },
  });
  return parseStockApprovalConfig(setting?.value);
}

/** Which side must approve, given config + transfer value. Pure. */
export function stockApprovalSide(
  config: StockApprovalConfig,
  value: number
): "sending" | "receiving" | "super" {
  switch (config.mode) {
    case "sending_admin":
      return "sending";
    case "receiving_admin":
      return "receiving";
    case "super_admin":
      return "super";
    case "mixed_limit":
    default:
      return value <= config.limit ? "sending" : "super";
  }
}

export interface StockApprovalDecision {
  ok: boolean;
  reason: string;
  side: "sending" | "receiving" | "super";
  selfApproval: boolean;
}

/**
 * May this actor approve/reject this transfer under the config?
 * Super admin may always approve. Otherwise the actor must be the branch
 * admin of the side the config names (home branch or explicit grant).
 * Nobody approves their own request except a super admin (flagged in the
 * audit metadata).
 */
export function canDecideStockTransfer(
  actor: StockTransferActor,
  transfer: { fromBranchId: string; toBranchId: string; requestedById: string },
  config: StockApprovalConfig,
  value: number
): StockApprovalDecision {
  const side = stockApprovalSide(config, value);
  const selfApproval = actor.id === transfer.requestedById;
  if (actor.isSuperAdmin) {
    return { ok: true, reason: "Super admin", side, selfApproval };
  }
  if (side === "super") {
    return {
      ok: false,
      reason:
        config.mode === "mixed_limit"
          ? `Stock transfers above PKR ${config.limit.toLocaleString()} need super admin approval.`
          : "This transfer needs super admin approval.",
      side,
      selfApproval,
    };
  }
  const sideBranchId =
    side === "sending" ? transfer.fromBranchId : transfer.toBranchId;
  if (!stockActorCanAccessBranch(actor, sideBranchId)) {
    return {
      ok: false,
      reason: `Only the ${side} branch's admin can approve this transfer.`,
      side,
      selfApproval,
    };
  }
  if (!actor.isBranchAdmin) {
    return {
      ok: false,
      reason: "Approving needs the branch admin role.",
      side,
      selfApproval,
    };
  }
  if (selfApproval) {
    return {
      ok: false,
      reason: "You cannot approve your own stock transfer request.",
      side,
      selfApproval,
    };
  }
  return { ok: true, reason: `${side} branch approver`, side, selfApproval };
}

/* ------------------------------------------------------------------ */
/* Quantities, values, invariant                                       */
/* ------------------------------------------------------------------ */

export interface StockTransferItemLike {
  quantity: number;
  receivedQty: number;
  shortQty: number;
  unitCost: number;
}

/**
 * Exact line value in paisa: quantities are 3dp and unit costs 2dp, so
 * value = round(qtyMilli * costPaisa / 1000) in integer arithmetic.
 * Float qty*cost drifts a paisa at .xx5 boundaries depending on how the
 * quantity was accumulated, which would leave Stock-in-Transit a paisa
 * out after partial receipts. Pure, for testability.
 */
export function lineValuePaisa(quantity: number, unitCost: number): bigint {
  const qtyMilli = BigInt(Math.round((Number(quantity) || 0) * 1000));
  const costPaisa = BigInt(Math.round((Number(unitCost) || 0) * 100));
  const prod = qtyMilli * costPaisa;
  return prod >= BigInt(0) ? (prod + BigInt(500)) / BigInt(1000) : -((-prod + BigInt(500)) / BigInt(1000));
}

export function lineValue(quantity: number, unitCost: number): number {
  return Number(lineValuePaisa(quantity, unitCost)) / 100;
}

export function transferTotals(items: StockTransferItemLike[]) {
  let quantity = 0;
  let receivedQty = 0;
  let shortQty = 0;
  let value = 0;
  let receivedValue = 0;
  let shortValue = 0;
  for (const item of items) {
    const qty = Number(item.quantity) || 0;
    const recv = Number(item.receivedQty) || 0;
    const short = Number(item.shortQty) || 0;
    const cost = Number(item.unitCost) || 0;
    quantity = round3(quantity + qty);
    receivedQty = round3(receivedQty + recv);
    shortQty = round3(shortQty + short);
    value = round2(value + lineValue(qty, cost));
    receivedValue = round2(receivedValue + lineValue(recv, cost));
    shortValue = round2(shortValue + lineValue(short, cost));
  }
  const outstandingQty = round3(quantity - receivedQty - shortQty);
  return {
    quantity,
    receivedQty,
    shortQty,
    outstandingQty,
    value,
    receivedValue,
    shortValue,
    outstandingValue: round2(value - receivedValue - shortValue),
    /** sent = received + short (+ outstanding while still open). */
    invariantOk: outstandingQty >= -EPS,
    closed: Math.abs(outstandingQty) <= EPS,
  };
}

/**
 * Value booked for one receipt increment on one item, using cumulative
 * rounding so the sum of partial receipts telescopes exactly to
 * round(quantity * unitCost) — the dispatched value — with no paisa
 * drift left in Stock-in-Transit. Pure, for testability.
 */
export function receiptLineValues(
  prevReceivedQty: number,
  prevShortQty: number,
  receivedIncrement: number,
  shortIncrement: number,
  unitCost: number
): { receivedValue: number; shortValue: number; totalValue: number } {
  const cost = Number(unitCost) || 0;
  const prevTotal = round3(prevReceivedQty + prevShortQty);
  const newTotal = round3(prevTotal + receivedIncrement + shortIncrement);
  const totalPaisa =
    lineValuePaisa(newTotal, cost) - lineValuePaisa(prevTotal, cost);
  const totalValue = Number(totalPaisa) / 100;
  if (shortIncrement <= EPS) {
    return { receivedValue: totalValue, shortValue: 0, totalValue };
  }
  if (receivedIncrement <= EPS) {
    return { receivedValue: 0, shortValue: totalValue, totalValue };
  }
  let receivedPaisa =
    lineValuePaisa(round3(prevReceivedQty + receivedIncrement), cost) -
    lineValuePaisa(prevReceivedQty, cost);
  let shortPaisa = totalPaisa - receivedPaisa;
  if (shortPaisa < BigInt(0)) {
    // Paisa-rounding edge when both legs move together: keep both legs
    // non-negative and the total exact.
    shortPaisa = BigInt(0);
    receivedPaisa = totalPaisa;
  }
  return {
    receivedValue: Number(receivedPaisa) / 100,
    shortValue: Number(shortPaisa) / 100,
    totalValue,
  };
}

/* ------------------------------------------------------------------ */
/* Branch stock balances + branch-chart accounts                       */
/* ------------------------------------------------------------------ */

function branchLedgerWhere(branch: { id: string; isMain?: boolean }) {
  // Null-branch legacy ledger rows belong to the Main Branch.
  return branch.isMain
    ? { OR: [{ branchId: branch.id }, { branchId: null }] }
    : { branchId: branch.id };
}

/** Ledger-derived quantity of one product in one branch. */
export async function branchStockBalance(
  client: Db,
  productId: string,
  branch: { id: string; isMain?: boolean }
): Promise<number> {
  const rows = await client.stockLedger.groupBy({
    by: ["direction"],
    where: { productId, ...branchLedgerWhere(branch) },
    _sum: { qty: true },
  });
  let balance = 0;
  for (const row of rows) {
    balance += (Number(row._sum.qty) || 0) * (row.direction === "out" ? -1 : 1);
  }
  return round3(balance);
}

/** Ledger-derived quantities for many products in one branch (one query). */
export async function branchStockBalances(
  client: Db,
  branch: { id: string; isMain?: boolean },
  productIds?: string[]
): Promise<Map<string, number>> {
  const rows = await client.stockLedger.groupBy({
    by: ["productId", "direction"],
    where: {
      ...branchLedgerWhere(branch),
      ...(productIds && productIds.length
        ? { productId: { in: productIds } }
        : {}),
    },
    _sum: { qty: true },
  });
  const map = new Map<string, number>();
  for (const row of rows) {
    const signed =
      (Number(row._sum.qty) || 0) * (row.direction === "out" ? -1 : 1);
    map.set(row.productId, round3((map.get(row.productId) || 0) + signed));
  }
  return map;
}

/** The account with `code` in this branch's chart, or a clear error. */
async function resolveBranchAccount(
  tx: Db,
  branch: any,
  code: string,
  label: string
) {
  const branchMatch = branch.isMain
    ? { OR: [{ branchId: branch.id }, { branchId: null }] }
    : { branchId: branch.id };
  const account = await tx.account.findFirst({
    where: { ...branchMatch, code },
    orderBy: { branchId: "desc" },
  });
  if (!account) {
    throw new StockTransferError(
      `Account ${code} (${label}) does not exist in the ${branch.name} chart of accounts. Seed the branch chart (core accounts share codes across branches) before transferring stock.`,
      409,
      "BRANCH_ACCOUNT_MISSING"
    );
  }
  if (!account.isActive) {
    throw new StockTransferError(
      `Account ${account.code} (${account.name}) for branch ${branch.name} is inactive. Reactivate it before transferring stock.`,
      409,
      "BRANCH_ACCOUNT_INACTIVE"
    );
  }
  return account;
}

/**
 * Resolve a mapped account (stock / in-transit / adjustment) inside a
 * branch's chart: the mapping names the account in the main chart, the
 * same CODE is then found in the target branch.
 */
async function resolveMappedBranchAccount(
  tx: Db,
  branch: any,
  transactionType: string,
  label: string,
  product?: { forDirectSale?: boolean | null } | null
) {
  const mapped =
    product !== undefined
      ? await InventoryService.stockAccountFor(tx, product, transactionType)
      : await AccountMappingService.resolveAccount({
          transactionType,
          prismaClient: tx,
        });
  return resolveBranchAccount(tx, branch, mapped.code, label);
}

/* ------------------------------------------------------------------ */
/* Numbering, audit, loading                                           */
/* ------------------------------------------------------------------ */

/** BTR-YYYY-NNNN (PKT year), serialised by a transaction advisory lock —
 *  same lock key as the cash slice, so numbers are unique across both
 *  transfer types. */
async function generateTransferNo(tx: Db): Promise<string> {
  const year = pktParts().year;
  const prefix = `BTR-${year}-`;
  await tx.$executeRawUnsafe(
    `SELECT pg_advisory_xact_lock(hashtext($1))`,
    `seq:BTR`
  );
  const rows = await tx.branchTransfer.findMany({
    where: { transferNo: { startsWith: prefix } },
    select: { transferNo: true },
  });
  let seq = 1;
  for (const row of rows) {
    const m = String(row.transferNo).match(/^BTR-\d+-(\d+)$/);
    if (m) seq = Math.max(seq, parseInt(m[1], 10) + 1);
  }
  return `${prefix}${String(seq).padStart(4, "0")}`;
}

/** Branch-scoped audit: one ActivityLog row per side (or one side when
 *  `sides` says so), inside the caller's transaction so the audit commits
 *  or rolls back with the mutation. Nobody edits these rows. */
async function auditTransfer(
  tx: Db,
  actor: StockTransferActor,
  transfer: any,
  actionKey: string,
  action: string,
  metadata: Record<string, unknown> = {},
  sides: "both" | "from" | "to" = "both"
) {
  const base = {
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    category: "DATA_MUTATION",
    action,
    target: `BranchTransfer:${transfer.id}`,
    metadata: JSON.stringify({
      actionKey,
      entityType: "BranchTransfer",
      entityId: transfer.id,
      entityNumber: transfer.transferNo,
      transferNo: transfer.transferNo,
      type: "stock",
      fromBranchId: transfer.fromBranchId,
      toBranchId: transfer.toBranchId,
      amount: transfer.amount != null ? Number(transfer.amount) : null,
      status: transfer.status,
      ...metadata,
    }),
  };
  if (sides === "both" || sides === "from") {
    await tx.activityLog.create({
      data: { ...base, branchId: transfer.fromBranchId },
    });
  }
  if (sides === "both" || sides === "to") {
    await tx.activityLog.create({
      data: { ...base, branchId: transfer.toBranchId },
    });
  }
}

const TRANSFER_INCLUDE = {
  fromBranch: { select: { id: true, code: true, name: true, isMain: true } },
  toBranch: { select: { id: true, code: true, name: true, isMain: true } },
  requestedBy: { select: { id: true, name: true, role: true } },
  approvedBy: { select: { id: true, name: true, role: true } },
  items: {
    include: {
      product: {
        select: { id: true, sku: true, name: true, unit: true, forDirectSale: true },
      },
    },
    orderBy: { createdAt: "asc" },
  },
};

export async function loadStockTransfer(client: Db, id: unknown) {
  if (!id || typeof id !== "string") {
    throw new StockTransferError("Missing transfer id.");
  }
  const transfer = await client.branchTransfer.findUnique({
    where: { id },
    include: TRANSFER_INCLUDE,
  });
  if (!transfer || transfer.type !== "stock") {
    throw new StockTransferError("Stock transfer not found.", 404);
  }
  return transfer;
}

async function lockTransfer(tx: Db, id: unknown) {
  if (typeof id === "string" && id) {
    await tx.$executeRawUnsafe(
      `SELECT pg_advisory_xact_lock(hashtext($1))`,
      `branch-stock-transfer:${id}`
    );
  }
}

async function loadBranch(client: Db, branchId: unknown, label: string) {
  if (!branchId || typeof branchId !== "string") {
    throw new StockTransferError(`Choose the ${label} branch.`);
  }
  const branch = await client.branch.findUnique({ where: { id: branchId } });
  if (!branch) {
    throw new StockTransferError(`The ${label} branch was not found.`, 404);
  }
  if (!branch.isActive) {
    throw new StockTransferError(
      `Branch ${branch.name} (${branch.code}) is inactive and cannot send or receive stock.`,
      409,
      "BRANCH_INACTIVE"
    );
  }
  return branch;
}

function requireCanTransfer(actor: StockTransferActor) {
  if (!actor.canTransfer) {
    throw new StockTransferError(
      "Forbidden: stock transfers need the branch-transfers permission.",
      403,
      "PERMISSION_DENIED"
    );
  }
}

function requireBranchAccess(
  actor: StockTransferActor,
  branchId: string,
  what: string
) {
  if (!stockActorCanAccessBranch(actor, branchId)) {
    throw new StockTransferError(
      `Forbidden: only the ${what} branch (or a super admin) can do this.`,
      403,
      "PERMISSION_DENIED"
    );
  }
}

export interface StockTransferItemInput {
  productId: string;
  quantity: number;
}

export interface StockTransferInput {
  fromBranchId: string;
  toBranchId: string;
  notes?: string | null;
  items: StockTransferItemInput[];
}

/** Validate + normalise create/edit input; snapshots unit costs. */
async function prepareItems(tx: Db, rawItems: unknown) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new StockTransferError("Add at least one product line to the transfer.");
  }
  const merged = new Map<string, number>();
  for (const raw of rawItems) {
    const productId = (raw as any)?.productId;
    const quantity = round3(Number((raw as any)?.quantity));
    if (!productId || typeof productId !== "string") {
      throw new StockTransferError("Every line needs a product.");
    }
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new StockTransferError("Every line quantity must be greater than zero.");
    }
    if (quantity > 1_000_000) {
      throw new StockTransferError("Line quantity is unreasonably large.");
    }
    merged.set(productId, round3((merged.get(productId) || 0) + quantity));
  }
  const products = await tx.product.findMany({
    where: { id: { in: Array.from(merged.keys()) } },
  });
  const byId = new Map<string, any>(products.map((p: any) => [p.id, p]));
  const items = [];
  for (const [productId, quantity] of Array.from(merged.entries())) {
    const product = byId.get(productId);
    if (!product) {
      throw new StockTransferError("One of the selected products was not found.", 404);
    }
    if (isServiceProduct(product)) {
      throw new StockTransferError(
        `'${product.name}' is a service, not physical stock, and cannot be transferred.`
      );
    }
    items.push({
      productId,
      quantity,
      unitCost: round2(Number(product.costPrice) || 0),
      productName: product.name as string,
    });
  }
  const value = round2(
    items.reduce((sum, i) => sum + lineValue(i.quantity, i.unitCost), 0)
  );
  return { items, value };
}

async function validateBranches(
  tx: Db,
  actor: StockTransferActor,
  input: StockTransferInput
) {
  const fromBranch = await loadBranch(tx, input.fromBranchId, "sending");
  const toBranch = await loadBranch(tx, input.toBranchId, "receiving");
  if (fromBranch.id === toBranch.id) {
    throw new StockTransferError(
      "Sending and receiving branches must be different."
    );
  }
  requireBranchAccess(actor, fromBranch.id, "sending");
  return { fromBranch, toBranch };
}

function cleanNotes(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 2000) : null;
}

function appendNote(existing: string | null | undefined, line: string): string {
  return existing ? `${existing}\n${line}` : line;
}

/* ------------------------------------------------------------------ */
/* Create / edit draft / submit / approve / reject / cancel            */
/* ------------------------------------------------------------------ */

export async function createStockTransfer(
  actor: StockTransferActor,
  input: StockTransferInput,
  opts: { submit?: boolean } = {}
) {
  requireCanTransfer(actor);
  return prisma.$transaction(async (txRaw: any) => {
    const tx = db(txRaw);
    const { fromBranch, toBranch } = await validateBranches(tx, actor, input);
    const { items, value } = await prepareItems(tx, input.items);
    const transferNo = await generateTransferNo(tx);
    const status = opts.submit ? "pending_approval" : "draft";
    const transfer = await tx.branchTransfer.create({
      data: {
        transferNo,
        type: "stock",
        fromBranchId: fromBranch.id,
        toBranchId: toBranch.id,
        status,
        amount: value,
        requestedById: actor.id,
        notes: cleanNotes(input.notes),
        items: {
          create: items.map((i) => ({
            productId: i.productId,
            quantity: i.quantity,
            unitCost: i.unitCost,
          })),
        },
      },
      include: TRANSFER_INCLUDE,
    });
    await auditTransfer(
      tx,
      actor,
      transfer,
      opts.submit
        ? "branch_transfer.submitted"
        : "branch_transfer.created",
      `${opts.submit ? "Created and submitted" : "Created draft"} stock transfer ${transferNo}: ${items.length} line(s), PKR ${value.toLocaleString()} from ${fromBranch.name} to ${toBranch.name}`,
      { itemCount: items.length },
      opts.submit ? "both" : "from"
    );
    return transfer;
  });
}

function requireDraftEditor(actor: StockTransferActor, transfer: any) {
  const isRequester = actor.id === transfer.requestedById;
  const isFromAdmin =
    actor.isBranchAdmin &&
    stockActorCanAccessBranch(actor, transfer.fromBranchId);
  if (!actor.isSuperAdmin && !isRequester && !isFromAdmin) {
    throw new StockTransferError(
      "Forbidden: only the requester, the sending branch admin or a super admin can change this transfer.",
      403,
      "PERMISSION_DENIED"
    );
  }
}

export async function updateStockTransferDraft(
  actor: StockTransferActor,
  id: unknown,
  input: StockTransferInput
) {
  requireCanTransfer(actor);
  return prisma.$transaction(async (txRaw: any) => {
    const tx = db(txRaw);
    await lockTransfer(tx, id);
    const transfer = await loadStockTransfer(tx, id);
    if (transfer.status !== "draft") {
      throw new StockTransferError(
        `Transfer ${transfer.transferNo} is '${transfer.status}' and can no longer be edited. Only drafts can be edited.`,
        409,
        "INVALID_STATUS"
      );
    }
    requireDraftEditor(actor, transfer);
    const { fromBranch, toBranch } = await validateBranches(tx, actor, input);
    const { items, value } = await prepareItems(tx, input.items);
    await tx.branchTransferItem.deleteMany({ where: { transferId: transfer.id } });
    const updated = await tx.branchTransfer.update({
      where: { id: transfer.id },
      data: {
        fromBranchId: fromBranch.id,
        toBranchId: toBranch.id,
        amount: value,
        notes: cleanNotes(input.notes),
        items: {
          create: items.map((i) => ({
            productId: i.productId,
            quantity: i.quantity,
            unitCost: i.unitCost,
          })),
        },
      },
      include: TRANSFER_INCLUDE,
    });
    await auditTransfer(
      tx,
      actor,
      updated,
      "branch_transfer.updated",
      `Edited draft stock transfer ${transfer.transferNo}: ${items.length} line(s), PKR ${value.toLocaleString()} from ${fromBranch.name} to ${toBranch.name}`,
      { itemCount: items.length },
      "from"
    );
    return updated;
  });
}

async function transition(
  _actor: StockTransferActor,
  id: unknown,
  run: (tx: Db, transfer: any) => Promise<any>
) {
  return prisma.$transaction(async (txRaw: any) => {
    const tx = db(txRaw);
    await lockTransfer(tx, id);
    const transfer = await loadStockTransfer(tx, id);
    return run(tx, transfer);
  });
}

async function claimStatus(
  tx: Db,
  transfer: any,
  fromStatus: string,
  data: Record<string, unknown>
) {
  const updated = await tx.branchTransfer.updateMany({
    where: { id: transfer.id, status: fromStatus },
    data,
  });
  if (updated.count !== 1) {
    throw new StockTransferError(
      `Transfer ${transfer.transferNo} changed while you were working on it. Refresh and try again.`,
      409,
      "INVALID_STATUS"
    );
  }
  return loadStockTransfer(tx, transfer.id);
}

export async function submitStockTransfer(
  actor: StockTransferActor,
  id: unknown
) {
  requireCanTransfer(actor);
  return transition(actor, id, async (tx, transfer) => {
    if (transfer.status !== "draft") {
      throw new StockTransferError(
        `Cannot submit transfer ${transfer.transferNo} while it is '${transfer.status}'.`,
        409,
        "INVALID_STATUS"
      );
    }
    requireDraftEditor(actor, transfer);
    const fresh = await claimStatus(tx, transfer, "draft", {
      status: "pending_approval",
    });
    await auditTransfer(
      tx,
      actor,
      fresh,
      "branch_transfer.submitted",
      `Submitted stock transfer ${transfer.transferNo} for approval (${transfer.fromBranch.name} to ${transfer.toBranch.name})`
    );
    return fresh;
  });
}

export async function approveStockTransfer(
  actor: StockTransferActor,
  id: unknown
) {
  return transition(actor, id, async (tx, transfer) => {
    if (transfer.status !== "pending_approval") {
      throw new StockTransferError(
        `Cannot approve transfer ${transfer.transferNo} while it is '${transfer.status}'; it must be pending approval.`,
        409,
        "INVALID_STATUS"
      );
    }
    const config = await getStockApprovalConfig(tx);
    const value = transferTotals(transfer.items).value;
    const decision = canDecideStockTransfer(actor, transfer, config, value);
    if (!decision.ok) {
      throw new StockTransferError(decision.reason, 403, "PERMISSION_DENIED");
    }
    const fresh = await claimStatus(tx, transfer, "pending_approval", {
      status: "approved",
      approvedById: actor.id,
      approvedAt: new Date(),
    });
    await auditTransfer(
      tx,
      actor,
      fresh,
      "branch_transfer.approved",
      `Approved stock transfer ${transfer.transferNo} (PKR ${value.toLocaleString()}, ${transfer.fromBranch.name} to ${transfer.toBranch.name})`,
      {
        approvalMode: config.mode,
        approvalLimit: config.limit,
        approvalSide: decision.side,
        selfApproval: decision.selfApproval,
      }
    );
    return fresh;
  });
}

export async function rejectStockTransfer(
  actor: StockTransferActor,
  id: unknown,
  reason: unknown
) {
  const cleanReason = cleanNotes(reason);
  if (!cleanReason) {
    throw new StockTransferError("Give a reason for rejecting this transfer.");
  }
  return transition(actor, id, async (tx, transfer) => {
    if (transfer.status !== "pending_approval") {
      throw new StockTransferError(
        `Cannot reject transfer ${transfer.transferNo} while it is '${transfer.status}'; only pending transfers can be rejected.`,
        409,
        "INVALID_STATUS"
      );
    }
    const config = await getStockApprovalConfig(tx);
    const value = transferTotals(transfer.items).value;
    const decision = canDecideStockTransfer(actor, transfer, config, value);
    if (!decision.ok) {
      throw new StockTransferError(decision.reason, 403, "PERMISSION_DENIED");
    }
    const fresh = await claimStatus(tx, transfer, "pending_approval", {
      status: "rejected",
      notes: appendNote(transfer.notes, `[Rejected by ${actor.name}] ${cleanReason}`),
    });
    await auditTransfer(
      tx,
      actor,
      fresh,
      "branch_transfer.rejected",
      `Rejected stock transfer ${transfer.transferNo}: ${cleanReason}`,
      {
        approvalMode: config.mode,
        approvalSide: decision.side,
        selfApproval: decision.selfApproval,
        reason: cleanReason,
      }
    );
    return fresh;
  });
}

export async function cancelStockTransfer(
  actor: StockTransferActor,
  id: unknown,
  reason?: unknown
) {
  requireCanTransfer(actor);
  const cleanReason = cleanNotes(reason);
  return transition(actor, id, async (tx, transfer) => {
    if (!["draft", "pending_approval", "approved"].includes(transfer.status)) {
      throw new StockTransferError(
        `Transfer ${transfer.transferNo} is '${transfer.status}' and cannot be cancelled. Stock already dispatched must be received or closed short at the destination.`,
        409,
        "INVALID_STATUS"
      );
    }
    requireDraftEditor(actor, transfer);
    const wasDraft = transfer.status === "draft";
    const fresh = await claimStatus(tx, transfer, transfer.status, {
      status: "cancelled",
      ...(cleanReason
        ? {
            notes: appendNote(
              transfer.notes,
              `[Cancelled by ${actor.name}] ${cleanReason}`
            ),
          }
        : {}),
    });
    await auditTransfer(
      tx,
      actor,
      fresh,
      "branch_transfer.cancelled",
      `Cancelled stock transfer ${transfer.transferNo}${cleanReason ? `: ${cleanReason}` : ""}`,
      { reason: cleanReason },
      wasDraft ? "from" : "both"
    );
    return fresh;
  });
}

/* ------------------------------------------------------------------ */
/* Dispatch (stock out of sending branch)                              */
/* ------------------------------------------------------------------ */

export async function dispatchStockTransfer(
  actor: StockTransferActor,
  id: unknown
) {
  requireCanTransfer(actor);
  return prisma.$transaction(
    async (txRaw: any) => {
      const tx = db(txRaw);
      await lockTransfer(tx, id);
      const transfer = await loadStockTransfer(tx, id);
      if (transfer.status !== "approved") {
        throw new StockTransferError(
          `Cannot dispatch transfer ${transfer.transferNo} while it is '${transfer.status}'; it must be approved first.`,
          409,
          "INVALID_STATUS"
        );
      }
      requireBranchAccess(actor, transfer.fromBranchId, "sending");
      const fromBranch = await loadBranch(tx, transfer.fromBranchId, "sending");
      const toBranch = await loadBranch(tx, transfer.toBranchId, "receiving");
      const items = transfer.items;
      if (!items.length) {
        throw new StockTransferError(
          `Transfer ${transfer.transferNo} has no product lines.`
        );
      }

      // Resolve every GL account BEFORE moving stock: if the journal
      // cannot post, no stock moves (same rule as the legacy flow).
      const transitAccount = await resolveMappedBranchAccount(
        tx,
        fromBranch,
        "inventory_in_transit",
        "Stock in Transit"
      );
      const stockAccountByProduct = new Map<string, any>();
      for (const item of items) {
        stockAccountByProduct.set(
          item.productId,
          await resolveMappedBranchAccount(
            tx,
            fromBranch,
            "inventory_cogs_asset",
            "Stock",
            item.product
          )
        );
      }
      for (const account of Array.from(stockAccountByProduct.values())) {
        if (account.id === transitAccount.id) {
          throw new StockTransferError(
            "Stock-in-transit account must differ from the stock account. Fix it in Accounts > Account Mapping.",
            409,
            "ACCOUNT_MAPPING"
          );
        }
      }

      // Lock product rows in a stable order, then decide availability on
      // the SENDING branch's ledger balance (never another branch's).
      const productIds = items.map((i: any) => i.productId).sort();
      for (const productId of productIds) {
        await tx.$queryRawUnsafe(
          `SELECT id FROM "Product" WHERE id = $1 FOR UPDATE`,
          productId
        );
      }
      for (const item of items) {
        const available = await branchStockBalance(tx, item.productId, fromBranch);
        if (available < Number(item.quantity) - EPS) {
          throw new StockTransferError(
            `Insufficient stock at ${fromBranch.name} for '${item.product.name}': available ${available} ${item.product.unit}, transfer needs ${item.quantity}.`,
            409,
            "INSUFFICIENT_STOCK"
          );
        }
      }

      const now = new Date();
      const claimed = await tx.branchTransfer.updateMany({
        where: { id: transfer.id, status: "approved" },
        data: { status: "in_transit", dispatchedAt: now },
      });
      if (claimed.count !== 1) {
        throw new StockTransferError(
          `Transfer ${transfer.transferNo} changed while dispatching. Nothing was moved; refresh and try again.`,
          409,
          "INVALID_STATUS"
        );
      }

      let totalValue = 0;
      const creditByAccount = new Map<string, number>();
      for (const item of items) {
        const qty = Number(item.quantity);
        await tx.product.update({
          where: { id: item.productId },
          data: { stockQuantity: { decrement: qty } },
        });
        await tx.stockLedger.create({
          data: {
            productId: item.productId,
            qty,
            direction: "out",
            refType: "branch_transfer",
            refId: transfer.id,
            branchId: fromBranch.id,
            notes: `[Transfer ${transfer.transferNo}: ${fromBranch.name} -> ${toBranch.name}] ${qty} ${item.product.unit} dispatched`,
          },
        });
        const value = lineValue(qty, Number(item.unitCost) || 0);
        totalValue = round2(totalValue + value);
        const account = stockAccountByProduct.get(item.productId);
        creditByAccount.set(
          account.id,
          round2((creditByAccount.get(account.id) || 0) + value)
        );
      }

      let journalEntryId: string | null = null;
      if (totalValue > 0) {
        const lines = [
          { accountId: transitAccount.id, debit: totalValue, credit: 0 },
          ...Array.from(creditByAccount.entries())
            .filter(([, amount]) => amount > 0)
            .map(([accountId, amount]) => ({
              accountId,
              debit: 0,
              credit: amount,
            })),
        ];
        const entry = await AccountsPostingService.post({
          tx: txRaw as any,
          date: now,
          memo: `Inter-branch stock transfer ${transfer.transferNo} dispatched: ${fromBranch.name} (${fromBranch.code}) to ${toBranch.name} (${toBranch.code}), ${items.length} line(s)`,
          refType: "branch_stock_transfer_out",
          refId: transfer.transferNo,
          postedBy: actor.name,
          actorRole: actor.role,
          approvedBy: transfer.approvedBy?.name || undefined,
          voucherPrefix: null,
          idempotencyKey: `branch_stock_dispatch:${transfer.id}`,
          lines,
        });
        journalEntryId = entry.id;
        await tx.journalEntry.update({
          where: { id: entry.id },
          data: { branchId: fromBranch.id },
        });
      }

      const fresh = await loadStockTransfer(tx, transfer.id);
      await auditTransfer(
        tx,
        actor,
        fresh,
        "branch_transfer.dispatched",
        `Dispatched stock transfer ${transfer.transferNo}: PKR ${totalValue.toLocaleString()} of stock from ${fromBranch.name} to ${toBranch.name} (in transit)`,
        {
          journalEntryId,
          transitAccountCode: transitAccount.code,
          itemCount: items.length,
        }
      );
      return { transfer: fresh, journalEntryId };
    },
    { maxWait: 10000, timeout: 30000 }
  );
}

/* ------------------------------------------------------------------ */
/* Receive (stock into receiving branch, short/damage, close)          */
/* ------------------------------------------------------------------ */

export interface StockReceiptLineInput {
  itemId: string;
  /** Quantity confirmed received in THIS receipt (increment). */
  receivedQty?: number;
  /** Quantity confirmed short/damaged in THIS receipt (increment). */
  shortQty?: number;
}

export interface StockReceiptInput {
  lines?: StockReceiptLineInput[];
  /** Close the transfer: everything still outstanding becomes short. */
  close?: boolean;
  /** Required when any short/damaged quantity is recorded. */
  note?: string | null;
}

export async function receiveStockTransfer(
  actor: StockTransferActor,
  id: unknown,
  input: StockReceiptInput
) {
  requireCanTransfer(actor);
  const close = Boolean(input?.close);
  const note = cleanNotes(input?.note);
  const rawLines = Array.isArray(input?.lines) ? input.lines : [];

  return prisma.$transaction(
    async (txRaw: any) => {
      const tx = db(txRaw);
      await lockTransfer(tx, id);
      const transfer = await loadStockTransfer(tx, id);
      if (!["in_transit", "partially_received"].includes(transfer.status)) {
        throw new StockTransferError(
          `Cannot receive transfer ${transfer.transferNo} while it is '${transfer.status}'; it must be in transit.`,
          409,
          "INVALID_STATUS"
        );
      }
      requireBranchAccess(actor, transfer.toBranchId, "receiving");
      const fromBranch = await loadBranch(tx, transfer.fromBranchId, "sending");
      const toBranch = await loadBranch(tx, transfer.toBranchId, "receiving");

      const itemById = new Map<string, any>(
        transfer.items.map((i: any) => [i.id, i])
      );
      const incrementByItem = new Map<
        string,
        { received: number; short: number }
      >();
      for (const line of rawLines) {
        const item = itemById.get(line?.itemId);
        if (!item) {
          throw new StockTransferError(
            "One of the receipt lines does not belong to this transfer."
          );
        }
        const received = round3(Number(line.receivedQty) || 0);
        const short = round3(Number(line.shortQty) || 0);
        if (
          !Number.isFinite(received) ||
          !Number.isFinite(short) ||
          received < 0 ||
          short < 0
        ) {
          throw new StockTransferError(
            "Received and short quantities cannot be negative."
          );
        }
        const prev = incrementByItem.get(item.id) || { received: 0, short: 0 };
        incrementByItem.set(item.id, {
          received: round3(prev.received + received),
          short: round3(prev.short + short),
        });
      }

      // Apply increments, enforce sent = received + short + outstanding,
      // and (on close) fold everything still outstanding into short.
      const plan = transfer.items.map((item: any) => {
        const inc = incrementByItem.get(item.id) || { received: 0, short: 0 };
        const quantity = Number(item.quantity);
        const prevReceived = Number(item.receivedQty) || 0;
        const prevShort = Number(item.shortQty) || 0;
        let receivedInc = inc.received;
        let shortInc = inc.short;
        const accounted = prevReceived + prevShort + receivedInc + shortInc;
        if (accounted > quantity + EPS) {
          throw new StockTransferError(
            `Cannot account ${round3(accounted)} of '${item.product.name}' against ${transfer.transferNo}: only ${quantity} ${item.product.unit} were sent (already received ${prevReceived}, already short ${prevShort}).`,
            409,
            "OVER_RECEIPT"
          );
        }
        if (close) {
          shortInc = round3(shortInc + (quantity - accounted));
        }
        const values = receiptLineValues(
          prevReceived,
          prevShort,
          receivedInc,
          shortInc,
          Number(item.unitCost) || 0
        );
        return {
          item,
          receivedInc,
          shortInc,
          newReceived: round3(prevReceived + receivedInc),
          newShort: round3(prevShort + shortInc),
          ...values,
        };
      });

      const totalReceivedInc = round3(
        plan.reduce((s: number, p: any) => s + p.receivedInc, 0)
      );
      const totalShortInc = round3(plan.reduce((s: number, p: any) => s + p.shortInc, 0));
      if (totalReceivedInc <= EPS && totalShortInc <= EPS) {
        throw new StockTransferError(
          close
            ? "Nothing is outstanding on this transfer to close."
            : "Enter the quantity received (or short/damaged) for at least one line, or close the transfer."
        );
      }
      if (totalShortInc > EPS && !note) {
        throw new StockTransferError(
          "A short/damage note is required when recording short or damaged stock, so the loss is explained, not absorbed."
        );
      }
      const isClosed = plan.every(
        (p: any) =>
          Math.abs(
            Number(p.item.quantity) - p.newReceived - p.newShort
          ) <= EPS
      );
      const now = new Date();
      const newStatus = isClosed ? "received" : "partially_received";

      // Resolve GL accounts before moving stock.
      const receivedValue = round2(
        plan.reduce((s: number, p: any) => s + p.receivedValue, 0)
      );
      const shortValue = round2(plan.reduce((s: number, p: any) => s + p.shortValue, 0));
      const settledValue = round2(receivedValue + shortValue);
      let payableTo: any = null;
      let receivableFrom: any = null;
      let transitFrom: any = null;
      let adjustmentAccount: any = null;
      const stockAccountByProduct = new Map<string, any>();
      if (settledValue > 0) {
        payableTo = await resolveInterBranchAccount(
          tx,
          toBranch,
          INTER_BRANCH_PAYABLE_CODE
        );
        receivableFrom = await resolveInterBranchAccount(
          tx,
          fromBranch,
          INTER_BRANCH_RECEIVABLE_CODE
        );
        transitFrom = await resolveMappedBranchAccount(
          tx,
          fromBranch,
          "inventory_in_transit",
          "Stock in Transit"
        );
        if (shortValue > 0) {
          adjustmentAccount = await resolveMappedBranchAccount(
            tx,
            toBranch,
            "inventory_adjustment_expense",
            "Stock Adjustment"
          );
        }
        for (const p of plan) {
          if (p.receivedValue > 0) {
            stockAccountByProduct.set(
              p.item.productId,
              await resolveMappedBranchAccount(
                tx,
                toBranch,
                "inventory_cogs_asset",
                "Stock",
                p.item.product
              )
            );
          }
        }
      }

      const claimed = await tx.branchTransfer.updateMany({
        where: { id: transfer.id, status: transfer.status },
        data: {
          status: newStatus,
          ...(isClosed ? { receivedAt: now } : {}),
          ...(note
            ? {
                notes: appendNote(
                  transfer.notes,
                  `[${isClosed ? "Closed" : "Receipt"} at ${toBranch.name} by ${actor.name}] ${note}`
                ),
              }
            : {}),
        },
      });
      if (claimed.count !== 1) {
        throw new StockTransferError(
          `Transfer ${transfer.transferNo} changed while receiving. Nothing was booked; refresh and try again.`,
          409,
          "INVALID_STATUS"
        );
      }

      for (const p of plan) {
        if (p.receivedInc <= EPS && p.shortInc <= EPS) continue;
        await tx.branchTransferItem.update({
          where: { id: p.item.id },
          data: { receivedQty: p.newReceived, shortQty: p.newShort },
        });
        if (p.receivedInc > EPS) {
          await tx.product.update({
            where: { id: p.item.productId },
            data: { stockQuantity: { increment: p.receivedInc } },
          });
          await tx.stockLedger.create({
            data: {
              productId: p.item.productId,
              qty: p.receivedInc,
              direction: "in",
              refType: "branch_transfer",
              refId: transfer.id,
              branchId: toBranch.id,
              notes: `[Transfer ${transfer.transferNo} received at ${toBranch.name}] ${p.receivedInc} of ${p.item.quantity} ${p.item.product.unit}${p.shortInc > EPS ? `, ${p.shortInc} short/damaged` : ""}`,
            },
          });
        }
      }

      let receivingJournalEntryId: string | null = null;
      let sendingJournalEntryId: string | null = null;
      if (settledValue > 0) {
        const cumReceived = round3(
          plan.reduce((s: number, p: any) => s + p.newReceived, 0)
        );
        const cumShort = round3(plan.reduce((s: number, p: any) => s + p.newShort, 0));
        const memoBase = `Inter-branch stock transfer ${transfer.transferNo}: ${fromBranch.name} (${fromBranch.code}) to ${toBranch.name} (${toBranch.code})`;

        // Receiving books: stock in (+ shortage expense), owed to sender.
        const debitByAccount = new Map<string, number>();
        for (const p of plan) {
          if (p.receivedValue > 0) {
            const account = stockAccountByProduct.get(p.item.productId);
            debitByAccount.set(
              account.id,
              round2((debitByAccount.get(account.id) || 0) + p.receivedValue)
            );
          }
        }
        const receivingLines = [
          ...Array.from(debitByAccount.entries())
            .filter(([, amount]) => amount > 0)
            .map(([accountId, amount]) => ({
              accountId,
              debit: amount,
              credit: 0,
            })),
          ...(shortValue > 0
            ? [
                {
                  accountId: adjustmentAccount.id,
                  debit: shortValue,
                  credit: 0,
                },
              ]
            : []),
          { accountId: payableTo.id, debit: 0, credit: settledValue },
        ];
        const receivingEntry = await AccountsPostingService.post({
          tx: txRaw as any,
          date: now,
          memo: `${memoBase} received at ${toBranch.name}: PKR ${receivedValue.toLocaleString()} stock in${shortValue > 0 ? `, PKR ${shortValue.toLocaleString()} short/damaged${note ? ` — ${note}` : ""}` : ""}`,
          refType: "branch_stock_transfer_in",
          refId: transfer.transferNo,
          postedBy: actor.name,
          actorRole: actor.role,
          voucherPrefix: null,
          idempotencyKey: `branch_stock_receive:${transfer.id}:in:${cumReceived}:${cumShort}`,
          lines: receivingLines,
        });
        receivingJournalEntryId = receivingEntry.id;
        await tx.journalEntry.update({
          where: { id: receivingEntry.id },
          data: { branchId: toBranch.id },
        });

        // Sending mirror: in-transit relieved, due-from receiving branch.
        const sendingEntry = await AccountsPostingService.post({
          tx: txRaw as any,
          date: now,
          memo: `${memoBase} settled by receipt at ${toBranch.name}: PKR ${settledValue.toLocaleString()} due from ${toBranch.name}`,
          refType: "branch_stock_transfer_settle",
          refId: transfer.transferNo,
          postedBy: actor.name,
          actorRole: actor.role,
          voucherPrefix: null,
          idempotencyKey: `branch_stock_receive:${transfer.id}:settle:${cumReceived}:${cumShort}`,
          lines: [
            { accountId: receivableFrom.id, debit: settledValue, credit: 0 },
            { accountId: transitFrom.id, debit: 0, credit: settledValue },
          ],
        });
        sendingJournalEntryId = sendingEntry.id;
        await tx.journalEntry.update({
          where: { id: sendingEntry.id },
          data: { branchId: fromBranch.id },
        });
      }

      const fresh = await loadStockTransfer(tx, transfer.id);
      const totals = transferTotals(fresh.items);
      await auditTransfer(
        tx,
        actor,
        fresh,
        isClosed ? "branch_transfer.received" : "branch_transfer.partially_received",
        `${isClosed ? "Closed" : "Partially received"} stock transfer ${transfer.transferNo} at ${toBranch.name}: received ${totalReceivedInc} unit(s)${totalShortInc > EPS ? `, short/damaged ${totalShortInc} unit(s)${note ? ` — ${note}` : ""}` : ""} (sent ${totals.quantity} = received ${totals.receivedQty} + short ${totals.shortQty} + outstanding ${totals.outstandingQty})`,
        {
          receivingJournalEntryId,
          sendingJournalEntryId,
          receivableAccountCode: INTER_BRANCH_RECEIVABLE_CODE,
          payableAccountCode: INTER_BRANCH_PAYABLE_CODE,
          receivedIncrement: totalReceivedInc,
          shortIncrement: totalShortInc,
          receivedValue,
          shortValue,
          closed: isClosed,
          note,
        }
      );
      return { transfer: fresh, receivingJournalEntryId, sendingJournalEntryId };
    },
    { maxWait: 10000, timeout: 30000 }
  );
}

/* ------------------------------------------------------------------ */
/* List / detail / form options / serialisation                        */
/* ------------------------------------------------------------------ */

export async function listStockTransfers(
  actor: StockTransferActor,
  filters: { status?: string | null; branchId?: string | null; search?: string | null } = {}
) {
  const where: Record<string, unknown> = { type: "stock" };
  if (!actor.isSuperAdmin) {
    where.OR = [
      { fromBranchId: { in: actor.allowedBranchIds } },
      { toBranchId: { in: actor.allowedBranchIds } },
    ];
  }
  if (
    filters.status &&
    (STOCK_TRANSFER_STATUSES as readonly string[]).includes(filters.status)
  ) {
    where.status = filters.status;
  }
  if (filters.branchId) {
    if (!stockActorCanAccessBranch(actor, filters.branchId)) {
      throw new StockTransferError(
        "Forbidden: you cannot view transfers for that branch.",
        403,
        "PERMISSION_DENIED"
      );
    }
    where.AND = [
      {
        OR: [
          { fromBranchId: filters.branchId },
          { toBranchId: filters.branchId },
        ],
      },
    ];
  }
  if (filters.search?.trim()) {
    where.transferNo = { contains: filters.search.trim(), mode: "insensitive" };
  }
  return db().branchTransfer.findMany({
    where,
    include: TRANSFER_INCLUDE,
    orderBy: { createdAt: "desc" },
    take: 200,
  });
}

export async function getStockTransfer(
  actor: StockTransferActor,
  id: unknown
) {
  const transfer = await loadStockTransfer(db(), id);
  if (
    !stockActorCanAccessBranch(actor, transfer.fromBranchId) &&
    !stockActorCanAccessBranch(actor, transfer.toBranchId)
  ) {
    // Do not leak transfers between branches the actor cannot see.
    throw new StockTransferError("Stock transfer not found.", 404);
  }
  return transfer;
}

/** Branches + physical products for the create form. When a sending
 *  branch is given (and accessible), each product carries that branch's
 *  ledger-derived available quantity. */
export async function stockTransferOptions(
  actor: StockTransferActor,
  opts: { fromBranchId?: string | null; search?: string | null } = {}
) {
  const client = db();
  const branches = await client.branch.findMany({
    where: { isActive: true },
    select: { id: true, code: true, name: true, isMain: true },
    orderBy: [{ isMain: "desc" }, { name: "asc" }],
  });
  const search = opts.search?.trim();
  const products = await client.product.findMany({
    where: search
      ? {
          OR: [
            { name: { contains: search, mode: "insensitive" } },
            { sku: { contains: search, mode: "insensitive" } },
          ],
        }
      : undefined,
    select: {
      id: true,
      sku: true,
      name: true,
      unit: true,
      costPrice: true,
      stockQuantity: true,
      forDirectSale: true,
    },
    orderBy: { name: "asc" },
    take: 500,
  });
  const physical = products.filter((p: any) => !isServiceProduct(p));

  let availableByProduct: Map<string, number> | null = null;
  let fromBranch: any = null;
  if (opts.fromBranchId) {
    fromBranch = branches.find((b: any) => b.id === opts.fromBranchId) || null;
    if (fromBranch && stockActorCanAccessBranch(actor, fromBranch.id)) {
      availableByProduct = await branchStockBalances(
        client,
        fromBranch,
        physical.map((p: any) => p.id)
      );
    } else {
      fromBranch = null;
    }
  }

  return {
    branches: branches.map((b: any) => ({
      ...b,
      canSendFrom: stockActorCanAccessBranch(actor, b.id),
    })),
    fromBranchId: fromBranch?.id ?? null,
    products: physical.map((p: any) => ({
      id: p.id,
      sku: p.sku,
      name: p.name,
      unit: p.unit,
      costPrice: actor.canSeeCosts ? p.costPrice : null,
      availableQty: availableByProduct
        ? availableByProduct.get(p.id) || 0
        : null,
    })),
  };
}

/** Row shape for the API/UI, with the actions this actor may take — the
 *  UI never re-derives authorisation. Costs masked without view-costs. */
export function serializeStockTransfer(
  transfer: any,
  actor: StockTransferActor,
  config: StockApprovalConfig
) {
  const items = (transfer.items || []).map((item: any) => {
    const quantity = Number(item.quantity) || 0;
    const receivedQty = Number(item.receivedQty) || 0;
    const shortQty = Number(item.shortQty) || 0;
    const unitCost = Number(item.unitCost) || 0;
    return {
      id: item.id,
      productId: item.productId,
      product: item.product
        ? {
            id: item.product.id,
            sku: item.product.sku,
            name: item.product.name,
            unit: item.product.unit,
          }
        : null,
      quantity,
      receivedQty,
      shortQty,
      outstandingQty: round3(quantity - receivedQty - shortQty),
      unitCost: actor.canSeeCosts ? unitCost : null,
      value: actor.canSeeCosts ? lineValue(quantity, unitCost) : null,
    };
  });
  const totals = transferTotals(
    (transfer.items || []).map((item: any) => ({
      quantity: Number(item.quantity) || 0,
      receivedQty: Number(item.receivedQty) || 0,
      shortQty: Number(item.shortQty) || 0,
      unitCost: Number(item.unitCost) || 0,
    }))
  );
  const decision = canDecideStockTransfer(actor, transfer, config, totals.value);
  const canAccessFrom = stockActorCanAccessBranch(actor, transfer.fromBranchId);
  const canAccessTo = stockActorCanAccessBranch(actor, transfer.toBranchId);
  const isRequester = actor.id === transfer.requestedById;
  const isFromAdmin = actor.isBranchAdmin && canAccessFrom;
  const canEditDraft =
    actor.canTransfer &&
    transfer.status === "draft" &&
    (actor.isSuperAdmin || isRequester || isFromAdmin);

  return {
    id: transfer.id,
    transferNo: transfer.transferNo,
    type: transfer.type,
    status: transfer.status,
    amount: actor.canSeeCosts
      ? transfer.amount != null
        ? Number(transfer.amount)
        : totals.value
      : null,
    fromBranch: transfer.fromBranch,
    toBranch: transfer.toBranch,
    requestedBy: transfer.requestedBy,
    approvedBy: transfer.approvedBy,
    approvedAt: transfer.approvedAt,
    dispatchedAt: transfer.dispatchedAt,
    receivedAt: transfer.receivedAt,
    notes: transfer.notes,
    createdAt: transfer.createdAt,
    updatedAt: transfer.updatedAt,
    items,
    totals: {
      quantity: totals.quantity,
      receivedQty: totals.receivedQty,
      shortQty: totals.shortQty,
      outstandingQty: totals.outstandingQty,
      value: actor.canSeeCosts ? totals.value : null,
      receivedValue: actor.canSeeCosts ? totals.receivedValue : null,
      shortValue: actor.canSeeCosts ? totals.shortValue : null,
      outstandingValue: actor.canSeeCosts ? totals.outstandingValue : null,
      invariantOk: totals.invariantOk,
      closed: totals.closed,
    },
    approval: {
      mode: config.mode,
      limit: config.limit,
      side: decision.side,
      reason: decision.reason,
    },
    actions: {
      canEdit: canEditDraft,
      canSubmit: canEditDraft,
      canApprove: transfer.status === "pending_approval" && decision.ok,
      canReject: transfer.status === "pending_approval" && decision.ok,
      canCancel:
        actor.canTransfer &&
        ["draft", "pending_approval", "approved"].includes(transfer.status) &&
        (actor.isSuperAdmin || isRequester || isFromAdmin),
      canDispatch:
        actor.canTransfer && transfer.status === "approved" && canAccessFrom,
      canReceive:
        actor.canTransfer &&
        ["in_transit", "partially_received"].includes(transfer.status) &&
        canAccessTo,
    },
  };
}
