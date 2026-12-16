/**
 * Inter-branch CASH transfers (multi-branch slice 11, 2026-12-15).
 *
 * Flow: request (draft | pending_approval) -> approve per the
 * `branch_transfer_approval` AppSetting ({cash:{mode,limit}}) -> post.
 * Reject (pending_approval) and cancel (draft | pending_approval |
 * approved) are terminal and move no money.
 *
 * Posting is ONE atomic transaction with two journal entries, one per
 * branch, through the core inter-branch ledgers seeded in every branch
 * (src/lib/branch/coa.ts):
 *   sending branch:   Dr 11206 Inter-Branch Receivable  Cr cash/bank (down)
 *   receiving branch: Dr cash/bank (up)                 Cr 21108 Inter-Branch Payable
 * The sending branch is owed the amount, the receiving branch owes it;
 * 11206 and 21108 eliminate against each other on consolidation. Both entries carry
 * refType branch_cash_transfer_out/_in and refId = transferNo with no
 * voucher number, so the shared transferNo is the voucher reference shown
 * in BOTH branches' cashbooks (see the cashbook view in /api/accounts:
 * voucherRef falls back to a non-UUID refId). Each entry is stamped with
 * its branchId by AccountsPostingService, and the transfer + both audit rows commit or roll back
 * together with the journals.
 *
 * Prisma delegates for the new multi-branch models are reached through
 * `any` casts: this slice was written in parallel with the schema slice,
 * before the client was regenerated. The casts are type-level only; the
 * runtime delegates are the real ones once the schema lands.
 */
import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { actorHasPermission, type ErpActor } from "@/lib/auth/erpActor";
import { MAX_VOUCHER_AMOUNT } from "@/lib/voucherValidation";
import { pktParts } from "@/lib/pktTime";
import {
  INTER_BRANCH_ACCOUNTS,
  INTER_BRANCH_PAYABLE_CODE,
  INTER_BRANCH_RECEIVABLE_CODE,
  resolveAccountByCodeForBranch,
} from "@/lib/branch/coa";
import { BRANCH_AUDIT_ACTIONS } from "@/lib/branch/audit";

/** Cash with Technicians is a field-collection clearing account, never a
 *  branch cash/bank account a transfer may draw on or pay into. */
const EXCLUDED_CASH_CODE = "11105";

export type CashApprovalMode =
  | "sending_admin"
  | "receiving_admin"
  | "super_admin"
  | "mixed_limit";

export interface CashApprovalConfig {
  mode: CashApprovalMode;
  /** mixed_limit only: at or below this PKR amount the sending branch
   *  admin approves; above it a super admin must. */
  limit: number;
}

/** Contract default: mixed_limit. The limit itself is a client decision;
 *  PKR 100,000 is the shipped default until Settings changes it. */
export const DEFAULT_CASH_APPROVAL: CashApprovalConfig = {
  mode: "mixed_limit",
  limit: 100_000,
};

export class CashTransferError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = "CASH_TRANSFER_ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Actor enriched from the DB: branch home + explicit grants are read from
 *  ErpUser/UserBranchAccess, never trusted from request headers. */
export interface CashTransferActor {
  id: string;
  name: string;
  role: string;
  branchId: string | null;
  isSuperAdmin: boolean;
  isBranchAdmin: boolean;
  /** Home branch + UserBranchAccess grants (empty for super admin = all). */
  allowedBranchIds: string[];
  canPost: boolean;
  canViewLedger: boolean;
  canApproveVouchers: boolean;
}

type Db = any;

function db(client?: unknown): Db {
  return (client ?? prisma) as Db;
}

export async function loadCashTransferActor(
  actor: ErpActor
): Promise<CashTransferActor> {
  if (!actor?.id || actor.id === "anonymous" || actor.role === "anonymous") {
    throw new CashTransferError(
      "Forbidden: sign in to work with branch cash transfers.",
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
    throw new CashTransferError(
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
    canPost: isSuperAdmin || actorHasPermission(permActor, "accounts.post_entries"),
    canViewLedger:
      isSuperAdmin || actorHasPermission(permActor, "accounts.general_ledger"),
    canApproveVouchers:
      isSuperAdmin || actorHasPermission(permActor, "accounts.approve_vouchers"),
  };
}

export function actorCanAccessBranch(
  actor: CashTransferActor,
  branchId: string
): boolean {
  return actor.isSuperAdmin || actor.allowedBranchIds.includes(branchId);
}

/** Parse the cash leg of AppSetting `branch_transfer_approval`, tolerating
 *  a missing/partial value (defaults above). Pure, for testability. */
export function parseCashApprovalConfig(raw: unknown): CashApprovalConfig {
  const cash =
    raw && typeof raw === "object" ? (raw as any).cash ?? raw : null;
  const modes: CashApprovalMode[] = [
    "sending_admin",
    "receiving_admin",
    "super_admin",
    "mixed_limit",
  ];
  const mode = modes.includes(cash?.mode)
    ? (cash.mode as CashApprovalMode)
    : DEFAULT_CASH_APPROVAL.mode;
  const limitRaw = Number(cash?.limit);
  const limit =
    Number.isFinite(limitRaw) && limitRaw >= 0
      ? limitRaw
      : DEFAULT_CASH_APPROVAL.limit;
  return { mode, limit };
}

export async function getCashApprovalConfig(
  client?: unknown
): Promise<CashApprovalConfig> {
  const setting = await db(client).appSetting.findUnique({
    where: { key: "branch_transfer_approval" },
    select: { value: true },
  });
  return parseCashApprovalConfig(setting?.value);
}

/** Which side must approve, given config + amount. Pure. */
export function approvalSide(
  config: CashApprovalConfig,
  amount: number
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
      return amount <= config.limit ? "sending" : "super";
  }
}

export interface ApprovalDecision {
  ok: boolean;
  reason: string;
  side: "sending" | "receiving" | "super";
  selfApproval: boolean;
}

/**
 * May this actor approve/reject this transfer under the config?
 * Super admin may always approve. Otherwise the actor must belong to the
 * side the config names (home branch or explicit grant) AND be that
 * branch's admin or hold accounts.approve_vouchers. Nobody approves their
 * own request except a super admin (flagged in the audit metadata).
 */
export function canDecideTransfer(
  actor: CashTransferActor,
  transfer: { fromBranchId: string; toBranchId: string; requestedById: string },
  config: CashApprovalConfig,
  amount: number
): ApprovalDecision {
  const side = approvalSide(config, amount);
  const selfApproval = actor.id === transfer.requestedById;
  if (actor.isSuperAdmin) {
    return { ok: true, reason: "Super admin", side, selfApproval };
  }
  if (side === "super") {
    return {
      ok: false,
      reason:
        config.mode === "mixed_limit"
          ? `Amounts above PKR ${config.limit.toLocaleString()} need super admin approval.`
          : "This transfer needs super admin approval.",
      side,
      selfApproval,
    };
  }
  const sideBranchId =
    side === "sending" ? transfer.fromBranchId : transfer.toBranchId;
  if (!actorCanAccessBranch(actor, sideBranchId)) {
    return {
      ok: false,
      reason: `Only the ${side} branch's admin can approve this transfer.`,
      side,
      selfApproval,
    };
  }
  if (!actor.isBranchAdmin && !actor.canApproveVouchers) {
    return {
      ok: false,
      reason:
        "Approving needs the branch admin role or the approve-vouchers permission.",
      side,
      selfApproval,
    };
  }
  if (selfApproval) {
    return {
      ok: false,
      reason: "You cannot approve your own cash transfer request.",
      side,
      selfApproval,
    };
  }
  return { ok: true, reason: `${side} branch approver`, side, selfApproval };
}

export function parseTransferAmount(raw: unknown): number {
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new CashTransferError("Enter a transfer amount greater than zero.");
  }
  if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
    throw new CashTransferError(
      "Amount must be exact to the paisa (two decimal places)."
    );
  }
  if (amount > MAX_VOUCHER_AMOUNT) {
    throw new CashTransferError(
      `Amount of PKR ${amount.toLocaleString()} exceeds the maximum single-voucher amount of PKR ${MAX_VOUCHER_AMOUNT.toLocaleString()}. Split the transfer.`
    );
  }
  return Math.round(amount * 100) / 100;
}

function accountBelongsToBranch(
  account: { branchId?: string | null },
  branch: { id: string; isMain?: boolean }
): boolean {
  // Null branchId = Main Branch legacy row (contract).
  return (
    account.branchId === branch.id ||
    (account.branchId == null && !!branch.isMain)
  );
}

async function loadBranch(client: Db, branchId: unknown, label: string) {
  if (!branchId || typeof branchId !== "string") {
    throw new CashTransferError(`Choose the ${label} branch.`);
  }
  const branch = await client.branch.findUnique({ where: { id: branchId } });
  if (!branch) throw new CashTransferError(`The ${label} branch was not found.`, 404);
  if (!branch.isActive) {
    throw new CashTransferError(
      `Branch ${branch.name} (${branch.code}) is inactive.`
    );
  }
  return branch;
}

/** A transfer may only draw on / pay into an active cash-or-bank posting
 *  account that belongs to the named branch. */
async function loadCashAccount(
  client: Db,
  accountId: unknown,
  branch: any,
  label: string
) {
  if (!accountId || typeof accountId !== "string") {
    throw new CashTransferError(`Choose the ${label} cash/bank account.`);
  }
  const account = await client.account.findUnique({
    where: { id: accountId },
    include: {
      parent: { select: { code: true } },
      financialAccount: { select: { id: true } },
    },
  });
  if (!account) {
    throw new CashTransferError(`The ${label} account was not found.`, 404);
  }
  if (!accountBelongsToBranch(account, branch)) {
    throw new CashTransferError(
      `Account ${account.code} (${account.name}) does not belong to branch ${branch.name} (${branch.code}).`
    );
  }
  if (account.code === EXCLUDED_CASH_CODE) {
    throw new CashTransferError(
      "Cash with Technicians is a field-collection clearing account and cannot be used for a branch cash transfer. Choose a cash or bank account."
    );
  }
  if (!AccountsPostingService.isCashBankAccount(account)) {
    throw new CashTransferError(
      `Account ${account.code} (${account.name}) is not an active cash or bank account. Choose a Cash & Bank account.`
    );
  }
  return account;
}

/**
 * The branch's core inter-branch ledger (11206 receivable for the sending
 * leg, 21108 payable for the receiving leg), resolved through coa.ts so
 * the main branch's legacy null-branch rows count. Created core-locked
 * from the INTER_BRANCH_ACCOUNTS definition if the branch chart was never
 * seeded with it, so posting cannot fail on a missing clearing account.
 */
export async function resolveInterBranchAccount(
  client: Db,
  branch: any,
  code: string
) {
  const existing = await resolveAccountByCodeForBranch(
    code,
    branch.id,
    client as any
  );
  if (existing) {
    if (!existing.isActive) {
      throw new CashTransferError(
        `Inter-branch account ${existing.code} (${existing.name}) for branch ${branch.name} is inactive. Reactivate it before posting.`
      );
    }
    return existing;
  }
  const def = INTER_BRANCH_ACCOUNTS.find((a) => a.code === code);
  if (!def) throw new CashTransferError(`Unknown inter-branch account code ${code}.`);
  const parent = await resolveAccountByCodeForBranch(
    def.parentCode,
    branch.id,
    client as any
  );
  return client.account.create({
    data: {
      code: def.code,
      name: def.name,
      type: def.type,
      level: def.level,
      parentId: parent?.id ?? null,
      branchId: branch.id,
      isCoreLocked: true,
      description: def.description,
    },
  });
}

/** BTR-YYYY-NNNN (PKT year), serialised by a transaction advisory lock —
 *  same pattern as sequenceUtils.generateCode. Shared series with stock
 *  transfers so transfer numbers are unique across both types. */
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

/** Branch-scoped audit: one ActivityLog row per side, so each branch's
 *  audit view shows the transfer. Written inside the caller's transaction. */
async function auditTransfer(
  tx: Db,
  actor: CashTransferActor,
  transfer: any,
  actionKey: string,
  action: string,
  metadata: Record<string, unknown> = {}
) {
  // Same row shape as logBranchAudit (src/lib/branch/audit.ts) — branchId
  // first in metadata, actionKey, entity refs — but written through the
  // caller's transaction: logBranchAudit uses the global client, so its
  // row would survive a rollback of the posting it describes.
  for (const branchId of [transfer.fromBranchId, transfer.toBranchId]) {
    await tx.activityLog.create({
      data: {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        category: "DATA_MUTATION",
        action,
        target: `BranchTransfer:${transfer.transferNo}`,
        branchId,
        metadata: JSON.stringify({
          branchId,
          actionKey,
          entityType: "BranchTransfer",
          entityId: transfer.id,
          entityNumber: transfer.transferNo,
          transferNo: transfer.transferNo,
          type: "cash",
          fromBranchId: transfer.fromBranchId,
          toBranchId: transfer.toBranchId,
          amount: transfer.amount != null ? Number(transfer.amount) : null,
          status: transfer.status,
          ...metadata,
        }),
      },
    });
  }
}

const TRANSFER_INCLUDE = {
  fromBranch: { select: { id: true, code: true, name: true, isMain: true } },
  toBranch: { select: { id: true, code: true, name: true, isMain: true } },
  fromAccount: { select: { id: true, code: true, name: true, branchId: true } },
  toAccount: { select: { id: true, code: true, name: true, branchId: true } },
  requestedBy: { select: { id: true, name: true, role: true } },
  approvedBy: { select: { id: true, name: true, role: true } },
};

export async function loadCashTransfer(client: Db, id: unknown) {
  if (!id || typeof id !== "string") {
    throw new CashTransferError("Missing transfer id.");
  }
  const transfer = await client.branchTransfer.findUnique({
    where: { id },
    include: TRANSFER_INCLUDE,
  });
  if (!transfer || transfer.type !== "cash") {
    throw new CashTransferError("Cash transfer not found.", 404);
  }
  return transfer;
}

export interface CreateCashTransferInput {
  fromBranchId?: unknown;
  toBranchId?: unknown;
  fromAccountId?: unknown;
  toAccountId?: unknown;
  amount?: unknown;
  notes?: unknown;
  draft?: unknown;
}

export async function createCashTransfer(
  actor: CashTransferActor,
  input: CreateCashTransferInput
) {
  if (!actor.canPost) {
    throw new CashTransferError(
      "Forbidden: requesting a cash transfer needs the post-entries permission.",
      403,
      "PERMISSION_DENIED"
    );
  }
  const amount = parseTransferAmount(input.amount);
  const notes =
    typeof input.notes === "string" && input.notes.trim()
      ? input.notes.trim().slice(0, 1000)
      : null;
  const status = input.draft === true ? "draft" : "pending_approval";

  return prisma.$transaction(async (txRaw: any) => {
    const tx = db(txRaw);
    const fromBranch = await loadBranch(tx, input.fromBranchId, "sending");
    const toBranch = await loadBranch(tx, input.toBranchId, "receiving");
    if (fromBranch.id === toBranch.id) {
      throw new CashTransferError(
        "Sending and receiving branches must be different."
      );
    }
    // Money leaves the sending branch: the requester must belong to it
    // (super admin excepted). The receiving branch need not be theirs.
    if (!actorCanAccessBranch(actor, fromBranch.id)) {
      throw new CashTransferError(
        `Forbidden: you can only request cash out of your own branch, not ${fromBranch.name}.`,
        403,
        "PERMISSION_DENIED"
      );
    }
    const fromAccount = await loadCashAccount(
      tx,
      input.fromAccountId,
      fromBranch,
      "sending"
    );
    const toAccount = await loadCashAccount(
      tx,
      input.toAccountId,
      toBranch,
      "receiving"
    );
    if (fromAccount.id === toAccount.id) {
      throw new CashTransferError(
        "Sending and receiving accounts must be different."
      );
    }
    const config = await getCashApprovalConfig(tx);
    const transferNo = await generateTransferNo(tx);
    const transfer = await tx.branchTransfer.create({
      data: {
        transferNo,
        type: "cash",
        fromBranchId: fromBranch.id,
        toBranchId: toBranch.id,
        status,
        amount,
        fromAccountId: fromAccount.id,
        toAccountId: toAccount.id,
        requestedById: actor.id,
        notes,
      },
      include: TRANSFER_INCLUDE,
    });
    await auditTransfer(
      tx,
      actor,
      transfer,
      BRANCH_AUDIT_ACTIONS.transferCreated,
      status === "draft"
        ? `Drafted inter-branch cash transfer ${transferNo}: PKR ${amount.toLocaleString()} from ${fromBranch.name} to ${toBranch.name}`
        : `Requested inter-branch cash transfer ${transferNo}: PKR ${amount.toLocaleString()} from ${fromBranch.name} to ${toBranch.name}`,
      {
        approvalMode: config.mode,
        approvalLimit: config.limit,
        approvalSide: approvalSide(config, amount),
        fromAccountCode: fromAccount.code,
        toAccountCode: toAccount.code,
      }
    );
    return transfer;
  });
}

/** Shared guarded transition: advisory-lock the transfer row, re-check
 *  status inside the transaction, conditional update, audit — all atomic. */
async function transition(
  actor: CashTransferActor,
  id: unknown,
  allowedFrom: string[],
  verb: string,
  apply: (tx: Db, transfer: any) => Promise<{
    data: Record<string, unknown>;
    auditKey: string;
    auditAction: string;
    auditMetadata?: Record<string, unknown>;
  }>
) {
  return prisma.$transaction(async (txRaw: any) => {
    const tx = db(txRaw);
    if (typeof id === "string") {
      await tx.$executeRawUnsafe(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        `branch-cash-transfer:${id}`
      );
    }
    const transfer = await loadCashTransfer(tx, id);
    if (!allowedFrom.includes(transfer.status)) {
      throw new CashTransferError(
        `Cannot ${verb} transfer ${transfer.transferNo} while it is '${transfer.status}'.`,
        409,
        "INVALID_STATUS"
      );
    }
    const { data, auditKey, auditAction, auditMetadata } = await apply(tx, transfer);
    const updated = await tx.branchTransfer.updateMany({
      where: { id: transfer.id, status: transfer.status },
      data,
    });
    if (updated.count !== 1) {
      throw new CashTransferError(
        `Transfer ${transfer.transferNo} changed while you were working. Refresh and try again.`,
        409,
        "INVALID_STATUS"
      );
    }
    const fresh = await loadCashTransfer(tx, transfer.id);
    await auditTransfer(tx, actor, fresh, auditKey, auditAction, auditMetadata);
    return fresh;
  });
}

function appendNote(existing: string | null, label: string, reason?: unknown) {
  const text =
    typeof reason === "string" && reason.trim()
      ? `${label}: ${reason.trim().slice(0, 500)}`
      : label;
  return existing ? `${existing}\n${text}` : text;
}

export async function submitCashTransfer(actor: CashTransferActor, id: unknown) {
  return transition(actor, id, ["draft"], "submit", async (_tx, transfer) => {
    if (
      actor.id !== transfer.requestedById &&
      !actorCanAccessBranch(actor, transfer.fromBranchId)
    ) {
      throw new CashTransferError(
        "Forbidden: only the requester or the sending branch can submit this draft.",
        403,
        "PERMISSION_DENIED"
      );
    }
    return {
      data: { status: "pending_approval" },
      auditKey: BRANCH_AUDIT_ACTIONS.transferSubmitted,
      auditAction: `Submitted inter-branch cash transfer ${transfer.transferNo} for approval`,
    };
  });
}

export async function approveCashTransfer(actor: CashTransferActor, id: unknown) {
  return transition(
    actor,
    id,
    ["pending_approval"],
    "approve",
    async (tx, transfer) => {
      const config = await getCashApprovalConfig(tx);
      const decision = canDecideTransfer(
        actor,
        transfer,
        config,
        Number(transfer.amount)
      );
      if (!decision.ok) {
        throw new CashTransferError(
          `Forbidden: ${decision.reason}`,
          403,
          "PERMISSION_DENIED"
        );
      }
      return {
        data: {
          status: "approved",
          approvedById: actor.id,
          approvedAt: new Date(),
        },
        auditKey: BRANCH_AUDIT_ACTIONS.transferApproved,
        auditAction: `Approved inter-branch cash transfer ${transfer.transferNo} (PKR ${Number(transfer.amount).toLocaleString()})`,
        auditMetadata: {
          approvalMode: config.mode,
          approvalLimit: config.limit,
          approvalSide: decision.side,
          selfApproval: decision.selfApproval,
        },
      };
    }
  );
}

export async function rejectCashTransfer(
  actor: CashTransferActor,
  id: unknown,
  reason?: unknown
) {
  return transition(
    actor,
    id,
    ["pending_approval"],
    "reject",
    async (tx, transfer) => {
      const config = await getCashApprovalConfig(tx);
      const decision = canDecideTransfer(
        actor,
        transfer,
        config,
        Number(transfer.amount)
      );
      if (!decision.ok) {
        throw new CashTransferError(
          `Forbidden: ${decision.reason}`,
          403,
          "PERMISSION_DENIED"
        );
      }
      return {
        data: {
          status: "rejected",
          notes: appendNote(transfer.notes, "Rejected", reason),
        },
        auditKey: BRANCH_AUDIT_ACTIONS.transferRejected,
        auditAction: `Rejected inter-branch cash transfer ${transfer.transferNo}`,
        auditMetadata: {
          approvalMode: config.mode,
          approvalSide: decision.side,
          reason: typeof reason === "string" ? reason.slice(0, 500) : null,
        },
      };
    }
  );
}

export async function cancelCashTransfer(
  actor: CashTransferActor,
  id: unknown,
  reason?: unknown
) {
  return transition(
    actor,
    id,
    ["draft", "pending_approval", "approved"],
    "cancel",
    async (_tx, transfer) => {
      const mayCancel =
        actor.isSuperAdmin ||
        actor.id === transfer.requestedById ||
        (actor.isBranchAdmin &&
          actorCanAccessBranch(actor, transfer.fromBranchId));
      if (!mayCancel) {
        throw new CashTransferError(
          "Forbidden: only the requester, the sending branch admin, or a super admin can cancel this transfer.",
          403,
          "PERMISSION_DENIED"
        );
      }
      return {
        data: {
          status: "cancelled",
          notes: appendNote(transfer.notes, "Cancelled", reason),
        },
        auditKey: BRANCH_AUDIT_ACTIONS.transferCancelled,
        auditAction: `Cancelled inter-branch cash transfer ${transfer.transferNo}`,
        auditMetadata: {
          reason: typeof reason === "string" ? reason.slice(0, 500) : null,
        },
      };
    }
  );
}

/**
 * Post an approved transfer: both journal legs, the status change and the
 * audit rows in ONE transaction. Insufficient funds in the sending
 * cash/bank account (enforced by AccountsPostingService.post), a closed
 * fiscal period, or any validation failure rolls everything back and the
 * transfer stays 'approved' for a later retry.
 */
export async function postCashTransfer(actor: CashTransferActor, id: unknown) {
  if (!actor.canPost) {
    throw new CashTransferError(
      "Forbidden: posting a cash transfer needs the post-entries permission.",
      403,
      "PERMISSION_DENIED"
    );
  }
  return prisma.$transaction(async (txRaw: any) => {
    const tx = db(txRaw);
    if (typeof id === "string") {
      await tx.$executeRawUnsafe(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        `branch-cash-transfer:${id}`
      );
    }
    const transfer = await loadCashTransfer(tx, id);
    if (transfer.status !== "approved") {
      throw new CashTransferError(
        `Cannot post transfer ${transfer.transferNo} while it is '${transfer.status}'; it must be approved first.`,
        409,
        "INVALID_STATUS"
      );
    }
    if (!actorCanAccessBranch(actor, transfer.fromBranchId)) {
      throw new CashTransferError(
        "Forbidden: only the sending branch (or a super admin) can post this transfer.",
        403,
        "PERMISSION_DENIED"
      );
    }
    const amount = parseTransferAmount(Number(transfer.amount));
    const fromBranch = await loadBranch(tx, transfer.fromBranchId, "sending");
    const toBranch = await loadBranch(tx, transfer.toBranchId, "receiving");
    // Re-validate at posting time: accounts may have been deactivated or
    // moved since the request was approved.
    const fromAccount = await loadCashAccount(
      tx,
      transfer.fromAccountId,
      fromBranch,
      "sending"
    );
    const toAccount = await loadCashAccount(
      tx,
      transfer.toAccountId,
      toBranch,
      "receiving"
    );
    const fromClearing = await resolveInterBranchAccount(
      tx,
      fromBranch,
      INTER_BRANCH_RECEIVABLE_CODE
    );
    const toClearing = await resolveInterBranchAccount(
      tx,
      toBranch,
      INTER_BRANCH_PAYABLE_CODE
    );

    const now = new Date();
    const memoBase = `Inter-branch cash transfer ${transfer.transferNo}: ${fromBranch.name} (${fromBranch.code}) to ${toBranch.name} (${toBranch.code})${transfer.notes ? ` — ${transfer.notes.split("\n")[0]}` : ""}`;
    const approvedByName = transfer.approvedBy?.name || actor.name;

    // Sending leg: cash/bank down, clearing (due from receiving branch) up.
    const outEntry = await AccountsPostingService.post({
      tx: txRaw as any,
      date: now,
      memo: memoBase,
      refType: "branch_cash_transfer_out",
      refId: transfer.transferNo,
      postedBy: actor.name,
      actorRole: actor.role,
      approvedBy: approvedByName,
      voucherPrefix: null,
      branchId: fromBranch.id,
      idempotencyKey: `branch_cash_transfer:${transfer.id}:out`,
      lines: [
        { accountId: fromClearing.id, debit: amount, credit: 0 },
        { accountId: fromAccount.id, debit: 0, credit: amount },
      ],
    });
    // Receiving leg: cash/bank up, clearing (due to sending branch) down.
    const inEntry = await AccountsPostingService.post({
      tx: txRaw as any,
      date: now,
      memo: memoBase,
      refType: "branch_cash_transfer_in",
      refId: transfer.transferNo,
      postedBy: actor.name,
      actorRole: actor.role,
      approvedBy: approvedByName,
      voucherPrefix: null,
      branchId: toBranch.id,
      idempotencyKey: `branch_cash_transfer:${transfer.id}:in`,
      lines: [
        { accountId: toAccount.id, debit: amount, credit: 0 },
        { accountId: toClearing.id, debit: 0, credit: amount },
      ],
    });
    const updated = await tx.branchTransfer.updateMany({
      where: { id: transfer.id, status: "approved" },
      data: { status: "received", dispatchedAt: now, receivedAt: now },
    });
    if (updated.count !== 1) {
      throw new CashTransferError(
        `Transfer ${transfer.transferNo} changed while posting. Nothing was posted; refresh and try again.`,
        409,
        "INVALID_STATUS"
      );
    }
    const fresh = await loadCashTransfer(tx, transfer.id);
    await auditTransfer(
      tx,
      actor,
      fresh,
      BRANCH_AUDIT_ACTIONS.transferReceived,
      `Posted inter-branch cash transfer ${transfer.transferNo}: PKR ${amount.toLocaleString()} from ${fromBranch.name} ${fromAccount.code} to ${toBranch.name} ${toAccount.code}`,
      {
        outJournalEntryId: outEntry.id,
        inJournalEntryId: inEntry.id,
        fromAccountCode: fromAccount.code,
        toAccountCode: toAccount.code,
        receivableAccountCode: INTER_BRANCH_RECEIVABLE_CODE,
        payableAccountCode: INTER_BRANCH_PAYABLE_CODE,
      }
    );
    return {
      transfer: fresh,
      outJournalEntryId: outEntry.id,
      inJournalEntryId: inEntry.id,
    };
  });
}

/** Row shape for the API/UI, with the actions this actor may take — the UI
 *  never re-derives authorisation. */
export function serializeCashTransfer(
  transfer: any,
  actor: CashTransferActor,
  config: CashApprovalConfig
) {
  const amount = transfer.amount != null ? Number(transfer.amount) : null;
  const decision =
    amount != null
      ? canDecideTransfer(actor, transfer, config, amount)
      : { ok: false, reason: "", side: approvalSide(config, 0) };
  const canAccessFrom = actorCanAccessBranch(actor, transfer.fromBranchId);
  return {
    id: transfer.id,
    transferNo: transfer.transferNo,
    type: transfer.type,
    status: transfer.status,
    amount,
    fromBranch: transfer.fromBranch,
    toBranch: transfer.toBranch,
    fromAccount: transfer.fromAccount,
    toAccount: transfer.toAccount,
    requestedBy: transfer.requestedBy,
    approvedBy: transfer.approvedBy,
    approvedAt: transfer.approvedAt,
    dispatchedAt: transfer.dispatchedAt,
    receivedAt: transfer.receivedAt,
    notes: transfer.notes,
    createdAt: transfer.createdAt,
    updatedAt: transfer.updatedAt,
    approvalSide: decision.side,
    actions: {
      submit:
        transfer.status === "draft" &&
        (actor.id === transfer.requestedById || canAccessFrom),
      approve: transfer.status === "pending_approval" && decision.ok,
      reject: transfer.status === "pending_approval" && decision.ok,
      cancel:
        ["draft", "pending_approval", "approved"].includes(transfer.status) &&
        (actor.isSuperAdmin ||
          actor.id === transfer.requestedById ||
          (actor.isBranchAdmin && canAccessFrom)),
      post: transfer.status === "approved" && actor.canPost && canAccessFrom,
    },
  };
}

export async function listCashTransfers(
  actor: CashTransferActor,
  opts: { status?: string | null; branchId?: string | null; allBranches: boolean }
) {
  const where: any = { type: "cash" };
  if (opts.status) where.status = opts.status;
  if (!opts.allBranches) {
    // A branch sees transfers it sends AND transfers sent to it. With no
    // branch picked, a branch user sees every branch they can access.
    const visible = opts.branchId ? [opts.branchId] : actor.allowedBranchIds;
    where.OR = [
      { fromBranchId: { in: visible } },
      { toBranchId: { in: visible } },
    ];
  } else if (opts.branchId) {
    where.OR = [
      { fromBranchId: opts.branchId },
      { toBranchId: opts.branchId },
    ];
  }
  const config = await getCashApprovalConfig();
  const rows = await db().branchTransfer.findMany({
    where,
    include: TRANSFER_INCLUDE,
    orderBy: [{ createdAt: "desc" }],
    take: 200,
  });
  return {
    config,
    transfers: rows.map((row: any) => serializeCashTransfer(row, actor, config)),
  };
}

/** Form options: active branches + each branch's cash/bank accounts.
 *  Balances are only exposed for branches the actor can access. */
export async function cashTransferOptions(actor: CashTransferActor) {
  const branches = await db().branch.findMany({
    where: { isActive: true },
    orderBy: [{ isMain: "desc" }, { name: "asc" }],
    select: { id: true, code: true, name: true, isMain: true },
  });
  const accounts = await db().account.findMany({
    where: { isActive: true, level: 4, type: "asset" },
    include: {
      parent: { select: { code: true } },
      financialAccount: { select: { id: true } },
    },
    orderBy: { code: "asc" },
  });
  const cashAccounts = accounts.filter(
    (a: any) =>
      a.code !== EXCLUDED_CASH_CODE &&
      AccountsPostingService.isCashBankAccount(a)
  );
  const mainBranch = branches.find((b: any) => b.isMain);
  const branchIdOf = (a: any) => a.branchId ?? mainBranch?.id ?? null;
  const visibleIds = cashAccounts
    .filter((a: any) => {
      const bid = branchIdOf(a);
      return bid && actorCanAccessBranch(actor, bid);
    })
    .map((a: any) => a.id);
  const balances = new Map<string, number>();
  if (visibleIds.length) {
    const grouped = await db().journalLine.groupBy({
      by: ["accountId"],
      where: {
        accountId: { in: visibleIds },
        journalEntry: { status: { in: ["posted", "reversed", "reversal"] } },
      },
      _sum: { debit: true, credit: true },
    });
    for (const row of grouped) {
      balances.set(
        row.accountId,
        Math.round(((row._sum.debit || 0) - (row._sum.credit || 0)) * 100) / 100
      );
    }
  }
  return {
    branches,
    accounts: cashAccounts.map((a: any) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      branchId: branchIdOf(a),
      balance: balances.has(a.id) ? balances.get(a.id)! : null,
    })),
    actor: {
      id: actor.id,
      name: actor.name,
      role: actor.role,
      branchId: actor.branchId,
      isSuperAdmin: actor.isSuperAdmin,
      allowedBranchIds: actor.allowedBranchIds,
      canPost: actor.canPost,
    },
  };
}
