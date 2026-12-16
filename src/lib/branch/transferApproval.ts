/**
 * Branch transfer approval policy (multi-branch build, slice 02).
 *
 * Config lives in AppSetting key `branch_transfer_approval`:
 *   { stock: { mode, limit }, cash: { mode, limit } }
 * Modes:
 * - sending_admin   — branch_admin of the sending branch approves.
 * - receiving_admin — branch_admin of the receiving branch approves.
 * - super_admin     — only the Super Admin approves.
 * - mixed_limit     — the sending branch_admin approves up to `limit`
 *                     (PKR value of the transfer); above the limit only
 *                     the Super Admin approves. (Same semantics as
 *                     approvalSide in cashTransfer.ts / stockTransfer.ts,
 *                     which read the same AppSetting key.)
 * The Super Admin can approve in every mode (override).
 *
 * Defaults (contract): mixed_limit for both stock and cash, with a
 * shipped default limit of PKR 100,000 (matching the transfer slices)
 * until the client sets their own in Settings. The limit value is an
 * open client decision — flagged in the slice report.
 *
 * Only role `branch_admin` counts as a branch approver (plus Super
 * Admin). The existing manager-approves rule covers PRs/POs within a
 * branch; transfer modes are named *_admin in the contract, so managers
 * do not approve transfers unless a future mode adds them.
 *
 * Reads are fail-safe toward the default config (missing row, bad JSON or
 * unmigrated AppSetting table), matching behaviourSettings. Writes throw
 * on invalid input / DB failure — a settings save must never silently
 * not-save.
 */
import {
  BranchActor,
  BranchScope,
  getBranchDb,
  isBranchAdminActor,
  isSuperAdminActor,
} from "./branchContext";

export const TRANSFER_APPROVAL_SETTING_KEY = "branch_transfer_approval";

export type TransferType = "stock" | "cash";
export type TransferApprovalMode =
  | "sending_admin"
  | "receiving_admin"
  | "super_admin"
  | "mixed_limit";

export interface TransferApprovalRule {
  mode: TransferApprovalMode;
  /** PKR ceiling for sending-branch-admin approval in mixed_limit mode.
   *  Ignored by the other modes. */
  limit: number;
}

export interface TransferApprovalConfig {
  stock: TransferApprovalRule;
  cash: TransferApprovalRule;
}

/** Shipped default ceiling; client sets the real one in Settings. */
export const DEFAULT_TRANSFER_APPROVAL_LIMIT = 100_000;

export const DEFAULT_TRANSFER_APPROVAL_CONFIG: TransferApprovalConfig = {
  stock: { mode: "mixed_limit", limit: DEFAULT_TRANSFER_APPROVAL_LIMIT },
  cash: { mode: "mixed_limit", limit: DEFAULT_TRANSFER_APPROVAL_LIMIT },
};

export class TransferApprovalConfigError extends Error {
  readonly status = 400;
  readonly code = "TRANSFER_APPROVAL_CONFIG_INVALID";

  constructor(message: string) {
    super(message);
    this.name = "TransferApprovalConfigError";
  }
}

const APPROVAL_MODES: readonly TransferApprovalMode[] = [
  "sending_admin",
  "receiving_admin",
  "super_admin",
  "mixed_limit",
];

function normalizeRule(
  raw: unknown,
  fallback: TransferApprovalRule,
  label: string,
  strict: boolean
): TransferApprovalRule {
  if (raw == null) return { ...fallback };
  if (typeof raw !== "object") {
    if (strict) {
      throw new TransferApprovalConfigError(
        `${label} approval rule must be an object with mode and limit.`
      );
    }
    return { ...fallback };
  }
  const obj = raw as Record<string, unknown>;

  let mode = fallback.mode;
  if (obj.mode !== undefined) {
    if (
      typeof obj.mode === "string" &&
      (APPROVAL_MODES as readonly string[]).includes(obj.mode)
    ) {
      mode = obj.mode as TransferApprovalMode;
    } else if (strict) {
      throw new TransferApprovalConfigError(
        `${label} approval mode must be one of: ${APPROVAL_MODES.join(", ")}.`
      );
    }
  }

  let limit = fallback.limit;
  if (obj.limit !== undefined) {
    if (obj.limit === null || obj.limit === "") {
      // Clearing the limit resets to the shipped default, matching how
      // the transfer slices parse a missing/null limit.
      limit = DEFAULT_TRANSFER_APPROVAL_LIMIT;
    } else {
      const parsed =
        typeof obj.limit === "number" ? obj.limit : Number(obj.limit);
      if (Number.isFinite(parsed) && parsed >= 0) {
        limit = parsed;
      } else if (strict) {
        throw new TransferApprovalConfigError(
          `${label} approval limit must be a non-negative number.`
        );
      }
    }
  }
  return { mode, limit };
}

/**
 * Coerce arbitrary stored/input JSON into a valid config. Lenient by
 * default (unknown values fall back to defaults) for reads; pass
 * { strict: true } on writes so bad input is rejected, not stored.
 * Partial input merges over `base` (defaults unless given).
 */
export function normalizeTransferApprovalConfig(
  raw: unknown,
  opts?: { strict?: boolean; base?: TransferApprovalConfig }
): TransferApprovalConfig {
  const base = opts?.base ?? DEFAULT_TRANSFER_APPROVAL_CONFIG;
  const strict = opts?.strict === true;
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      if (strict) {
        throw new TransferApprovalConfigError(
          "Transfer approval config is not valid JSON."
        );
      }
      return {
        stock: { ...base.stock },
        cash: { ...base.cash },
      };
    }
  }
  if (value == null || typeof value !== "object") {
    if (strict && value != null) {
      throw new TransferApprovalConfigError(
        "Transfer approval config must be an object with stock and cash rules."
      );
    }
    return { stock: { ...base.stock }, cash: { ...base.cash } };
  }
  const obj = value as Record<string, unknown>;
  return {
    stock: normalizeRule(obj.stock, base.stock, "Stock", strict),
    cash: normalizeRule(obj.cash, base.cash, "Cash", strict),
  };
}

/** Current config; fail-safe toward defaults on any read problem. */
export async function getTransferApprovalConfig(): Promise<TransferApprovalConfig> {
  try {
    const row = await getBranchDb().appSetting.findUnique({
      where: { key: TRANSFER_APPROVAL_SETTING_KEY },
    });
    if (!row) return normalizeTransferApprovalConfig(null);
    return normalizeTransferApprovalConfig(row.value);
  } catch {
    return normalizeTransferApprovalConfig(null);
  }
}

/**
 * Save config (partial input merges over the current config). Returns the
 * stored config. Throws TransferApprovalConfigError on invalid input.
 */
export async function setTransferApprovalConfig(
  input: unknown,
  updatedBy?: string | null
): Promise<TransferApprovalConfig> {
  const current = await getTransferApprovalConfig();
  const next = normalizeTransferApprovalConfig(input, {
    strict: true,
    base: current,
  });
  await getBranchDb().appSetting.upsert({
    where: { key: TRANSFER_APPROVAL_SETTING_KEY },
    create: {
      key: TRANSFER_APPROVAL_SETTING_KEY,
      value: next,
      updatedBy: updatedBy ?? null,
    },
    update: { value: next, updatedBy: updatedBy ?? null },
  });
  return next;
}

/* ------------------------------------------------------------------ */
/* Approval decision                                                   */
/* ------------------------------------------------------------------ */

/** Decimal-like: number, numeric string, or Prisma Decimal. */
export type DecimalLike =
  | number
  | string
  | { toString(): string }
  | null
  | undefined;

export interface TransferLike {
  type: TransferType | string;
  fromBranchId: string;
  toBranchId: string;
  amount?: DecimalLike;
  items?: Array<{ quantity: DecimalLike; unitCost: DecimalLike }> | null;
  requestedById?: string | null;
}

function toNumber(value: DecimalLike): number {
  if (value == null) return 0;
  const n = typeof value === "number" ? value : Number(value.toString());
  return n;
}

/**
 * PKR value used for the mixed_limit comparison: cash transfers use
 * `amount`; stock transfers sum quantity x unitCost over items (falling
 * back to `amount` when items are not loaded). A non-numeric value yields
 * NaN, which never passes a <= limit check, so it routes to Super Admin.
 */
export function computeTransferValue(transfer: TransferLike): number {
  if (transfer.type === "stock" && transfer.items && transfer.items.length > 0) {
    return transfer.items.reduce(
      (sum, item) => sum + toNumber(item.quantity) * toNumber(item.unitCost),
      0
    );
  }
  return toNumber(transfer.amount);
}

export type RequiredApprover =
  | "sending_admin"
  | "receiving_admin"
  | "super_admin";

export interface TransferApprovalDecision {
  allowed: boolean;
  requiredApprover: RequiredApprover;
  /** Transfer value the decision was based on (PKR). */
  value: number;
  rule: TransferApprovalRule;
  reason: string;
}

interface ApproverIdentity {
  id: string | null;
  isSuperAdmin: boolean;
  isBranchAdmin: boolean;
  /** Branch ids this person is branch_admin over (home + grants), or
   *  "all" for Super Admin. */
  adminBranchIds: string[] | "all";
}

function identityFrom(
  actorOrScope: BranchActor | BranchScope
): ApproverIdentity {
  if ("mode" in actorOrScope) {
    // BranchScope: grants already resolved. Note the scope carries no
    // user id, so the self-approval option needs a BranchActor instead.
    return {
      id: null,
      isSuperAdmin: actorOrScope.isSuperAdmin,
      isBranchAdmin: actorOrScope.isBranchAdmin,
      adminBranchIds: actorOrScope.allowedBranchIds,
    };
  }
  const isSuperAdmin = isSuperAdminActor(actorOrScope);
  return {
    id: actorOrScope.id,
    isSuperAdmin,
    isBranchAdmin: isBranchAdminActor(actorOrScope),
    // A bare actor only proves its home branch; pass a resolved
    // BranchScope when UserBranchAccess grants should count.
    adminBranchIds: isSuperAdmin
      ? "all"
      : actorOrScope.branchId
        ? [actorOrScope.branchId]
        : [],
  };
}

function isAdminOf(identity: ApproverIdentity, branchId: string): boolean {
  if (identity.isSuperAdmin) return true;
  if (!identity.isBranchAdmin) return false;
  return (
    identity.adminBranchIds === "all" ||
    identity.adminBranchIds.includes(branchId)
  );
}

/**
 * Full approval decision with a human-readable reason (for API errors /
 * UI hints). Pass a resolved BranchScope so multi-branch grants count,
 * or a BranchActor for a home-branch-only check. When `config` is
 * omitted the default config applies (mixed_limit, PKR 100,000) — load
 * the real config with getTransferApprovalConfig()
 * or use resolveTransferApproval() in request handlers.
 *
 * opts.forbidSelfApproval: when true, the requester cannot approve their
 * own transfer (Super Admin exempt). Default false — the contract does
 * not mandate separation of duties, and small branches often have a
 * single branch_admin who both raises and approves routine transfers.
 */
export function explainTransferApproval(
  actorOrScope: BranchActor | BranchScope,
  transfer: TransferLike,
  config: TransferApprovalConfig = DEFAULT_TRANSFER_APPROVAL_CONFIG,
  opts?: { forbidSelfApproval?: boolean }
): TransferApprovalDecision {
  const rule = transfer.type === "cash" ? config.cash : config.stock;
  const value = computeTransferValue(transfer);
  const identity = identityFrom(actorOrScope);

  let requiredApprover: RequiredApprover;
  switch (rule.mode) {
    case "sending_admin":
      requiredApprover = "sending_admin";
      break;
    case "receiving_admin":
      requiredApprover = "receiving_admin";
      break;
    case "super_admin":
      requiredApprover = "super_admin";
      break;
    case "mixed_limit":
      requiredApprover =
        value <= rule.limit ? "sending_admin" : "super_admin";
      break;
  }

  const decide = (allowed: boolean, reason: string): TransferApprovalDecision => ({
    allowed,
    requiredApprover,
    value,
    rule,
    reason,
  });

  if (
    opts?.forbidSelfApproval &&
    !identity.isSuperAdmin &&
    identity.id &&
    transfer.requestedById &&
    identity.id === transfer.requestedById
  ) {
    return decide(false, "You cannot approve a transfer you requested.");
  }

  if (identity.isSuperAdmin) {
    return decide(true, "Super Admin can approve any branch transfer.");
  }

  switch (requiredApprover) {
    case "sending_admin":
      return isAdminOf(identity, transfer.fromBranchId)
        ? decide(
            true,
            rule.mode === "mixed_limit"
              ? "Within the approval limit: sending branch admin can approve."
              : "Sending branch admin can approve this transfer."
          )
        : decide(
            false,
            "This transfer must be approved by the sending branch admin."
          );
    case "receiving_admin":
      return isAdminOf(identity, transfer.toBranchId)
        ? decide(true, "Receiving branch admin can approve this transfer.")
        : decide(
            false,
            "This transfer must be approved by the receiving branch admin."
          );
    case "super_admin":
      return decide(
        false,
        rule.mode === "mixed_limit"
          ? "This transfer is above the branch-admin approval limit and needs Super Admin approval."
          : "This transfer needs Super Admin approval."
      );
  }
}

/** Boolean shortcut over explainTransferApproval. */
export function canApproveTransfer(
  actorOrScope: BranchActor | BranchScope,
  transfer: TransferLike,
  config: TransferApprovalConfig = DEFAULT_TRANSFER_APPROVAL_CONFIG,
  opts?: { forbidSelfApproval?: boolean }
): boolean {
  return explainTransferApproval(actorOrScope, transfer, config, opts)
    .allowed;
}

/** Load the stored config, then decide. Preferred in request handlers. */
export async function resolveTransferApproval(
  actorOrScope: BranchActor | BranchScope,
  transfer: TransferLike,
  opts?: { forbidSelfApproval?: boolean }
): Promise<TransferApprovalDecision> {
  const config = await getTransferApprovalConfig();
  return explainTransferApproval(actorOrScope, transfer, config, opts);
}
