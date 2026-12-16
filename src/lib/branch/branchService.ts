/**
 * Branch lifecycle service (multi-branch build, slice 02).
 *
 * - createBranch: validates + creates a branch and, in the same
 *   transaction, copies the chart of accounts into it via a hook.
 * - closeBranch: soft-close (isActive = false) behind guards. Branches
 *   are never hard-deleted here — history, vouchers and audit rows keep
 *   pointing at them.
 *
 * COA copy hook: the accounts slice owns the real chart-of-accounts copy
 * (core accounts cash/bank/receivables/payables/inter-branch with
 * identical codes, Account.isCoreLocked). Until that module exists this
 * service stays import-safe:
 *   1. an explicitly injected hook (opts.copyChartOfAccounts), else
 *   2. a hook registered via registerCopyChartOfAccountsHook(), else
 *   3. a best-effort dynamic import of "./coa" calling its exported
 *      `copyCoaToBranch(mainBranchId, branchId, { tx })` (the accounts
 *      slice's module; works under tsx/tests — under the Next.js server
 *      bundle a relative dynamic import may not resolve, so production
 *      wiring should use 1 or 2; /api/branches injects the hook), else
 *   4. TODO stub: branch is created with chartOfAccounts.status
 *      "skipped" so the caller can surface "COA not copied yet" instead
 *      of silently pretending accounts exist.
 * If a hook runs and throws, the whole transaction rolls back — a branch
 * without its chart of accounts must not half-exist.
 */
import {
  BranchAccessError,
  BranchActor,
  BranchDb,
  BranchRecord,
  BranchScope,
  clearMainBranchCache,
  getMainBranchId,
  findBranchByIdOrCode,
  getBranchDb,
  isMissingTableError,
  isSuperAdminActor,
} from "./branchContext";

export class BranchServiceError extends Error {
  readonly status: number;
  readonly code: string;
  /** Populated on close-guard failures (409). */
  readonly blockers?: CloseBranchBlocker[];

  constructor(
    message: string,
    status = 400,
    code = "BRANCH_SERVICE_ERROR",
    blockers?: CloseBranchBlocker[]
  ) {
    super(message);
    this.name = "BranchServiceError";
    this.status = status;
    this.code = code;
    this.blockers = blockers;
  }
}

export interface CreateBranchInput {
  /** Short unique code, e.g. "MAIN", "LHR-01". Stored upper-case. */
  code: string;
  name: string;
  address?: string | null;
  phone?: string | null;
  managerName?: string | null;
  /** Only honoured when no main branch exists yet (first branch / seed).
   *  Promoting a different branch to main later is a deliberate separate
   *  operation, not a create flag. */
  isMain?: boolean;
  settings?: unknown;
}

/**
 * Copies the chart of accounts into a freshly created branch. Runs inside
 * the create transaction; `tx` is the Prisma transaction client (cast to
 * Prisma.TransactionClient in the accounts module). Return the number of
 * accounts copied, or { copiedCount }, or nothing.
 */
export type CopyChartOfAccountsHook = (
  tx: BranchDb,
  branch: BranchRecord
) => Promise<number | { copiedCount?: number } | void>;

export interface ChartOfAccountsCopyResult {
  status: "copied" | "skipped" | "disabled";
  copiedCount?: number;
  reason?: string;
}

export interface CreateBranchResult {
  branch: BranchRecord;
  chartOfAccounts: ChartOfAccountsCopyResult;
}

let registeredCoaHook: CopyChartOfAccountsHook | null = null;

/** Wire the accounts slice's COA copy in at startup (see header note). */
export function registerCopyChartOfAccountsHook(
  hook: CopyChartOfAccountsHook | null
): void {
  registeredCoaHook = hook;
}

async function runCoaHook(
  tx: BranchDb,
  branch: BranchRecord,
  injected?: CopyChartOfAccountsHook | false
): Promise<ChartOfAccountsCopyResult> {
  if (injected === false) {
    return { status: "disabled", reason: "COA copy disabled by caller." };
  }
  const hook = injected ?? registeredCoaHook;
  if (hook) {
    const result = await hook(tx, branch);
    const copiedCount =
      typeof result === "number" ? result : result?.copiedCount;
    return { status: "copied", copiedCount };
  }

  // Best-effort: pick up src/lib/branch/coa.ts if the accounts slice
  // lands it there. Import-safe — absence is not an error.
  try {
    const specifier = "./coa";
    const mod = (await import(/* webpackIgnore: true */ specifier)) as Record<
      string,
      unknown
    >;
    if (typeof mod.copyChartOfAccountsForBranch === "function") {
      const result = (await (
        mod.copyChartOfAccountsForBranch as CopyChartOfAccountsHook
      )(tx, branch)) as number | { copiedCount?: number } | void;
      const copiedCount =
        typeof result === "number" ? result : result?.copiedCount;
      return { status: "copied", copiedCount };
    }
    if (typeof mod.copyCoaToBranch === "function" && !branch.isMain) {
      // Accounts slice signature: copyCoaToBranch(sourceId, targetId, {tx})
      // resolving to { created, skipped, coreLocked, ... }.
      const copyCoaToBranch = mod.copyCoaToBranch as (
        sourceBranchId: string | null,
        targetBranchId: string,
        opts: { tx: BranchDb }
      ) => Promise<{ created?: number }>;
      const result = await copyCoaToBranch(await getMainBranchId(), branch.id, {
        tx,
      });
      return { status: "copied", copiedCount: result?.created };
    }
  } catch {
    // Module not present (or not resolvable in this bundle): fall through
    // to the TODO stub below.
  }

  // TODO: if this branch is reached in production, the COA copy was not
  // wired — inject copyChartOfAccounts (as /api/branches does) or call
  // registerCopyChartOfAccountsHook() at startup.
  return {
    status: "skipped",
    reason:
      "Chart of accounts copy is not wired yet; branch created without accounts.",
  };
}

function assertSuperAdmin(
  actor: BranchActor | BranchScope | undefined,
  action: string
): void {
  if (!actor) return; // trusted internal caller (seed / migration script)
  const ok =
    "mode" in actor ? actor.isSuperAdmin : isSuperAdminActor(actor);
  if (!ok) {
    throw new BranchAccessError(`Only the Super Admin can ${action}.`);
  }
}

const BRANCH_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,19}$/;

export async function createBranch(
  input: CreateBranchInput,
  opts?: {
    actor?: BranchActor | BranchScope;
    copyChartOfAccounts?: CopyChartOfAccountsHook | false;
  }
): Promise<CreateBranchResult> {
  assertSuperAdmin(opts?.actor, "create branches");

  const code = (input.code || "").trim().toUpperCase();
  const name = (input.name || "").trim();
  if (!BRANCH_CODE_PATTERN.test(code)) {
    throw new BranchServiceError(
      "Branch code must be 2-20 characters: letters, digits, hyphen or underscore, starting with a letter or digit.",
      400,
      "BRANCH_CODE_INVALID"
    );
  }
  if (!name) {
    throw new BranchServiceError(
      "Branch name is required.",
      400,
      "BRANCH_NAME_REQUIRED"
    );
  }

  const db = getBranchDb();
  const result = await db.$transaction(async (tx) => {
    const existing = await tx.branch.findFirst({ where: { code } });
    if (existing) {
      throw new BranchServiceError(
        `A branch with code ${code} already exists.`,
        409,
        "BRANCH_CODE_TAKEN"
      );
    }
    if (input.isMain) {
      const main = await tx.branch.findFirst({ where: { isMain: true } });
      if (main) {
        throw new BranchServiceError(
          `Branch ${main.code} is already the main branch; a second main branch cannot be created.`,
          409,
          "BRANCH_MAIN_EXISTS"
        );
      }
    }

    const branch = await tx.branch.create({
      data: {
        code,
        name,
        address: input.address?.trim() || null,
        phone: input.phone?.trim() || null,
        managerName: input.managerName?.trim() || null,
        isMain: input.isMain === true,
        isActive: true,
        ...(input.settings !== undefined
          ? { settings: input.settings }
          : {}),
      },
    });

    const chartOfAccounts = await runCoaHook(
      tx,
      branch,
      opts?.copyChartOfAccounts
    );
    return { branch, chartOfAccounts };
  });

  if (result.branch.isMain) clearMainBranchCache();
  return result;
}

/* ------------------------------------------------------------------ */
/* Close (soft)                                                        */
/* ------------------------------------------------------------------ */

export interface CloseBranchBlocker {
  kind: "open_transfers" | "active_users";
  count: number;
  message: string;
}

export interface CloseBranchResult {
  branch: BranchRecord;
  alreadyClosed: boolean;
  blockers: CloseBranchBlocker[];
}

/** Transfer statuses that must settle before a branch can close. */
const OPEN_TRANSFER_STATUSES = [
  "draft",
  "pending_approval",
  "approved",
  "in_transit",
  "partially_received",
];

/**
 * Soft-close a branch (isActive = false). Guards:
 * - the main branch can never be closed;
 * - open branch transfers (either direction) block closing;
 * - active ERP users still assigned to the branch block closing
 *   (reassign them first so nobody is locked out silently).
 * `force: true` bypasses the transfer/user guards (never the main guard)
 * for Super Admin cleanup. Closing an already-closed branch is a no-op
 * success. Employees/stock on hand are not counted here: historical
 * employee rows would block forever, and stock balances belong to the
 * inventory slice — the API layer can add those checks before calling.
 */
export async function closeBranch(
  branchId: string,
  opts?: { actor?: BranchActor | BranchScope; force?: boolean }
): Promise<CloseBranchResult> {
  assertSuperAdmin(opts?.actor, "close branches");

  const db = getBranchDb();
  const branch = await findBranchByIdOrCode(branchId);
  if (!branch) {
    throw new BranchServiceError(
      "Branch not found.",
      404,
      "BRANCH_NOT_FOUND"
    );
  }
  if (branch.isMain) {
    throw new BranchServiceError(
      "The main branch cannot be closed.",
      409,
      "BRANCH_MAIN_CANNOT_CLOSE"
    );
  }
  if (!branch.isActive) {
    return { branch, alreadyClosed: true, blockers: [] };
  }

  const blockers: CloseBranchBlocker[] = [];
  if (!opts?.force) {
    try {
      const openTransfers = await db.branchTransfer.count({
        where: {
          status: { in: OPEN_TRANSFER_STATUSES },
          OR: [{ fromBranchId: branch.id }, { toBranchId: branch.id }],
        },
      });
      if (openTransfers > 0) {
        blockers.push({
          kind: "open_transfers",
          count: openTransfers,
          message: `${openTransfers} branch transfer(s) are still open. Complete, reject or cancel them before closing this branch.`,
        });
      }
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
    }
    try {
      const activeUsers = await db.erpUser.count({
        where: { branchId: branch.id, status: "active" },
      });
      if (activeUsers > 0) {
        blockers.push({
          kind: "active_users",
          count: activeUsers,
          message: `${activeUsers} active user(s) are still assigned to this branch. Reassign them before closing it.`,
        });
      }
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
    }
  }

  if (blockers.length > 0) {
    throw new BranchServiceError(
      "This branch cannot be closed yet.",
      409,
      "BRANCH_CLOSE_BLOCKED",
      blockers
    );
  }

  const updated = await db.branch.update({
    where: { id: branch.id },
    data: { isActive: false },
  });
  clearMainBranchCache();
  return { branch: updated, alreadyClosed: false, blockers: [] };
}
