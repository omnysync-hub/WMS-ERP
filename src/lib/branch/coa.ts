/**
 * Per-branch Chart of Accounts (multi-branch slice 05).
 *
 * Model (CONTRACT.md): `Account.branchId` (null = Main Branch legacy rows,
 * backfilled to MAIN by the migration) + `@@unique([branchId, code])`, so the
 * SAME code exists once per branch and consolidation is a group-by-code.
 * `Account.isCoreLocked` marks the core accounts that must stay identical in
 * every branch — cash/bank, receivables, payables and inter-branch — and may
 * not be renamed, recoded, reparented, deactivated or deleted.
 *
 * Core code patterns follow the standard COA
 * (src/lib/constants/chartOfAccountsHierarchy.ts):
 *   1110 / 111xx  Cash & Bank        (11101 cash, 11103 bank, 11105 field cash…)
 *   1120 / 112xx  Receivables        (11201 trade AR, 11202 advances…)
 *   2110 / 211xx  Payables           (21101 trade AP, 21103 technician payable…)
 *   11206         Inter-Branch Receivable – Due from Branches (new, under 1120)
 *   21108         Inter-Branch Payable – Due to Branches      (new, under 2110)
 *   11303         Inventory – Stock in Transit (inter-branch stock leg)
 * A custom account whose name says inter-branch / due from|to branch is core
 * too, whatever its code. Ancestor groups (11, 21…) are NOT locked.
 *
 * NOTE: a branch-specific cash/bank ledger a user adds under 1110 (e.g. 11106
 * "Branch Bank – Lahore") matches the cash/bank pattern and is therefore
 * core-locked (no rename/recode/delete; deactivate is blocked too). That is
 * the contract's "identical codes" rule; add such ledgers with their final
 * name/code.
 */
import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import { getMainBranchId } from "@/lib/branch/branchContext";
import { STANDARD_COA_DEFINITIONS } from "@/lib/constants/chartOfAccountsHierarchy";
import { isDebitNormal } from "@/lib/accountTypes";
import { AccountsPostingService, type DbClient } from "@/lib/services/AccountsPostingService";

/** Opening-balance balancing account (equity), present in every branch COA. */
export const OPENING_BALANCE_EQUITY_CODE = "31104";

/** Inter-branch ledgers seeded into every branch by copyCoaToBranch. */
export const INTER_BRANCH_ACCOUNTS = [
  {
    code: "11206",
    name: "Inter-Branch Receivable – Due from Branches",
    type: "asset",
    level: 4,
    parentCode: "1120",
    description:
      "Amounts this branch has sent to / is owed by other branches (cash and stock transfers). Eliminates against 21108 on consolidation.",
  },
  {
    code: "21108",
    name: "Inter-Branch Payable – Due to Branches",
    type: "liability",
    level: 4,
    parentCode: "2110",
    description:
      "Amounts this branch owes other branches (cash and stock transfers). Eliminates against 11206 on consolidation.",
  },
] as const;

export const INTER_BRANCH_RECEIVABLE_CODE = "11206";
export const INTER_BRANCH_PAYABLE_CODE = "21108";
export const STOCK_IN_TRANSIT_CODE = "11303";

/** Core-locked code patterns: cash/bank, receivables, payables, inter-branch. */
export const CORE_ACCOUNT_CODE_PATTERNS: readonly RegExp[] = [
  /^1110$/, // Cash & Bank group
  /^111\d{2}$/, // cash/bank ledgers (11101–11199)
  /^1120$/, // Receivables group
  /^112\d{2}$/, // receivable ledgers (incl. 11206 due from branches)
  /^2110$/, // Payables group
  /^211\d{2}$/, // payable ledgers (incl. 21108 due to branches)
  /^11303$/, // Inventory – Stock in Transit (inter-branch stock leg)
];

const CORE_NAME_PATTERN = /inter[-\s]?branch|due\s+(from|to)\s+branch/i;

/** True when a code (and optionally name) is a core account in every branch. */
export function isCoreAccountCode(code: string | null | undefined, name?: string | null): boolean {
  const c = String(code || "").trim();
  if (c && CORE_ACCOUNT_CODE_PATTERNS.some((re) => re.test(c))) return true;
  return !!name && CORE_NAME_PATTERN.test(name);
}

/**
 * True when this account row is core-locked. The stored flag wins, but the
 * code/name pattern is also honoured so rows created before the flag was
 * backfilled (legacy null-branch chart) are still protected.
 */
export function isCoreLockedAccount(account: {
  code: string;
  name?: string | null;
  isCoreLocked?: boolean | null;
}): boolean {
  return account.isCoreLocked === true || isCoreAccountCode(account.code, account.name);
}

/** Error message when `operation` is attempted on a core-locked account, else null. */
export function coreLockError(
  account: { code: string; name?: string | null; isCoreLocked?: boolean | null },
  operation: "rename" | "recode" | "delete" | "reparent" | "deactivate" | "change level"
): string | null {
  if (!isCoreLockedAccount(account)) return null;
  return `Account ${account.code} — ${account.name || ""} is a core account (cash/bank, receivables, payables or inter-branch) and is identical in every branch. It cannot be ${operation === "change level" ? "moved to another level" : operation + "d"}.`;
}

/**
 * Prisma where fragment for "accounts of this branch". The main branch also
 * owns legacy null-branch rows until the backfill has run everywhere.
 * `branchId: null` means the legacy/main chart itself.
 */
export function branchAccountWhere(
  branchId: string | null,
  opts: { isMain?: boolean } = {}
): Record<string, unknown> {
  if (!branchId) return { branchId: null };
  if (opts.isMain) return { OR: [{ branchId }, { branchId: null }] };
  return { branchId };
}

/** branchAccountWhere with the isMain lookup done for you. */
export async function accountWhereForBranch(
  branchId: string | null,
  db: DbClient = prisma
): Promise<Record<string, unknown>> {
  if (!branchId) return { branchId: null };
  const branch = await db.branch.findUnique({ where: { id: branchId }, select: { isMain: true } });
  return branchAccountWhere(branchId, { isMain: !!branch?.isMain });
}

/** The account with `code` in `branchId` (null = legacy/main chart), or null. */
export async function resolveAccountByCodeForBranch(
  code: string,
  branchId: string | null,
  db: DbClient = prisma
) {
  const where = await accountWhereForBranch(branchId, db);
  const rows = await db.account.findMany({ where: { code: String(code).trim(), ...where } });
  if (rows.length <= 1) return rows[0] ?? null;
  // Main branch pre/post-backfill duplicate: the stamped row wins over legacy null.
  return rows.find((r) => r.branchId === branchId) ?? rows[0];
}

/** Same-code account id in another branch (consolidation / transfer legs), or null. */
export async function mapAccountIdToBranch(
  accountId: string,
  targetBranchId: string | null,
  db: DbClient = prisma
): Promise<string | null> {
  const source = await db.account.findUnique({ where: { id: accountId }, select: { code: true } });
  if (!source) return null;
  const target = await resolveAccountByCodeForBranch(source.code, targetBranchId, db);
  return target?.id ?? null;
}

export interface CopyCoaResult {
  sourceBranchId: string | null;
  targetBranchId: string;
  /** Accounts newly created in the target branch. */
  created: number;
  /** Codes already present in the target (left untouched except core flag/parent repair). */
  skipped: number;
  /** Target accounts that are core-locked after the copy. */
  coreLocked: number;
  total: number;
  /** code -> target account id, for every account now in the target chart. */
  accountIdByCode: Record<string, string>;
  /** True when the source chart was empty and the standard COA template was used. */
  usedStandardTemplate: boolean;
}

type SourceAccount = {
  code: string;
  name: string;
  type: string;
  description: string | null;
  level: number;
  parentCode: string | null;
  currency: string;
  companyId: string | null;
  isSystem: boolean;
  isActive: boolean;
};

/**
 * Clone a chart of accounts into `targetBranchId`, preserving hierarchy
 * (parent links remapped by code), code, type, level, currency and flags,
 * and marking core accounts `isCoreLocked`. Idempotent: codes already in the
 * target are skipped (never overwritten), so re-running after a partial copy
 * or after new accounts were added to the source only fills the gaps. The
 * inter-branch ledgers (11206/21108) are ensured even if the source predates
 * them. Balances/journal lines are NOT copied — a new branch starts at zero;
 * use postBranchOpeningBalances for go-live balances.
 *
 * `sourceBranchId: null` = the main/legacy chart (null-branch rows plus the
 * MAIN branch's stamped rows, stamped winning on duplicate codes). If the
 * source chart is completely empty, the standard COA definitions are used as
 * the template so a branch can be provisioned before main is seeded.
 */
export async function copyCoaToBranch(
  sourceBranchId: string | null,
  targetBranchId: string,
  opts: { tx?: DbClient; includeInactive?: boolean } = {}
): Promise<CopyCoaResult> {
  if (!targetBranchId) throw new Error("copyCoaToBranch: targetBranchId is required.");
  const run = async (db: DbClient): Promise<CopyCoaResult> => {
    const target = await db.branch.findUnique({
      where: { id: targetBranchId },
      select: { id: true, isMain: true },
    });
    if (!target) throw new Error(`copyCoaToBranch: branch '${targetBranchId}' not found.`);

    // ---- Load source chart -------------------------------------------------
    let sourceWhere: Record<string, unknown>;
    if (sourceBranchId) {
      sourceWhere = await accountWhereForBranch(sourceBranchId, db);
    } else {
      const mainId = await getMainBranchId().catch(() => null);
      sourceWhere =
        mainId && mainId !== targetBranchId
          ? { OR: [{ branchId: null }, { branchId: mainId }] }
          : { branchId: null };
    }
    const sourceRows = await db.account.findMany({
      where: sourceWhere,
      include: { parent: { select: { code: true } } },
      orderBy: [{ level: "asc" }, { code: "asc" }],
    });
    // Dedupe by code (legacy null vs MAIN-stamped): stamped row wins.
    const byCode = new Map<string, (typeof sourceRows)[number]>();
    for (const row of sourceRows) {
      const prev = byCode.get(row.code);
      if (!prev || (prev.branchId === null && row.branchId !== null)) byCode.set(row.code, row);
    }

    let usedStandardTemplate = false;
    let source: SourceAccount[] = Array.from(byCode.values())
      .filter((r) => opts.includeInactive !== false || r.isActive)
      .map((r) => ({
        code: r.code,
        name: r.name,
        type: r.type,
        description: r.description,
        level: r.level,
        parentCode: r.parent?.code ?? null,
        currency: r.currency,
        companyId: r.companyId,
        isSystem: r.isSystem,
        isActive: r.isActive,
      }));
    if (source.length === 0) {
      usedStandardTemplate = true;
      source = STANDARD_COA_DEFINITIONS.map((d) => ({
        code: d.code,
        name: d.name,
        type: d.type,
        description: d.description ?? null,
        level: d.level,
        parentCode: d.parentCode ?? null,
        currency: "PKR",
        companyId: "DEFAULT",
        isSystem: true,
        isActive: true,
      }));
    }
    // Ensure inter-branch ledgers exist in the target even if source predates them.
    for (const ib of INTER_BRANCH_ACCOUNTS) {
      if (!source.some((s) => s.code === ib.code)) {
        source.push({
          code: ib.code,
          name: ib.name,
          type: ib.type,
          description: ib.description,
          level: ib.level,
          parentCode: ib.parentCode,
          currency: "PKR",
          companyId: "DEFAULT",
          isSystem: true,
          isActive: true,
        });
      }
    }
    const standardParentByCode = new Map(
      STANDARD_COA_DEFINITIONS.map((d) => [d.code, d.parentCode ?? null])
    );

    // ---- Existing target chart ---------------------------------------------
    const targetWhere = branchAccountWhere(targetBranchId, { isMain: target.isMain });
    const existingRows = await db.account.findMany({ where: targetWhere });
    const targetByCode = new Map<string, (typeof existingRows)[number]>();
    for (const row of existingRows) {
      const prev = targetByCode.get(row.code);
      if (!prev || (prev.branchId === null && row.branchId !== null)) targetByCode.set(row.code, row);
    }

    // ---- Create missing accounts, parents first ----------------------------
    let created = 0;
    let skipped = 0;
    const sorted = [...source].sort((a, b) => a.level - b.level || a.code.localeCompare(b.code));
    for (const src of sorted) {
      const existing = targetByCode.get(src.code);
      if (existing) {
        skipped++;
        // Repair only: core flag, and a parent link that is missing or points
        // at another branch's account. Name/type/level are never overwritten.
        const parentCode = src.parentCode ?? standardParentByCode.get(src.code) ?? null;
        const wantedParentId = parentCode ? targetByCode.get(parentCode)?.id ?? null : null;
        const parentBroken =
          wantedParentId !== null &&
          existing.parentId !== wantedParentId &&
          (existing.parentId === null ||
            !(await db.account.findFirst({
              where: { id: existing.parentId, ...targetWhere },
              select: { id: true },
            })));
        const core = isCoreAccountCode(src.code, src.name);
        if ((core && !existing.isCoreLocked) || parentBroken) {
          const updated = await db.account.update({
            where: { id: existing.id },
            data: {
              ...(core && !existing.isCoreLocked ? { isCoreLocked: true } : {}),
              ...(parentBroken ? { parentId: wantedParentId } : {}),
            },
          });
          targetByCode.set(src.code, updated);
        }
        continue;
      }
      const parentCode = src.parentCode ?? standardParentByCode.get(src.code) ?? null;
      const parentId = parentCode ? targetByCode.get(parentCode)?.id ?? null : null;
      const row = await db.account.create({
        data: {
          code: src.code,
          name: src.name,
          type: src.type,
          description: src.description,
          level: src.level,
          parentId,
          currency: src.currency || "PKR",
          companyId: src.companyId || "DEFAULT",
          isSystem: src.isSystem,
          isActive: src.isActive,
          branchId: targetBranchId,
          isCoreLocked: isCoreAccountCode(src.code, src.name),
        },
      });
      targetByCode.set(src.code, row);
      created++;
    }

    const accountIdByCode: Record<string, string> = {};
    let coreLocked = 0;
    for (const [code, row] of Array.from(targetByCode.entries())) {
      accountIdByCode[code] = row.id;
      if (isCoreLockedAccount(row)) coreLocked++;
    }
    return {
      sourceBranchId,
      targetBranchId,
      created,
      skipped,
      coreLocked,
      total: targetByCode.size,
      accountIdByCode,
      usedStandardTemplate,
    };
  };

  if (opts.tx) return run(opts.tx);
  return prisma.$transaction((tx) => run(tx));
}

/**
 * Backfill `isCoreLocked=true` on existing rows matching the core patterns
 * (one branch, or every branch when branchId is omitted). Returns rows updated.
 * For the migration/seed; copyCoaToBranch already stamps new rows.
 */
export async function ensureCoreLockFlags(
  branchId?: string | null,
  db: DbClient = prisma
): Promise<number> {
  const where = branchId === undefined ? {} : await accountWhereForBranch(branchId, db);
  const rows = await db.account.findMany({
    where: { ...where, isCoreLocked: false },
    select: { id: true, code: true, name: true },
  });
  const ids = rows.filter((r) => isCoreAccountCode(r.code, r.name)).map((r) => r.id);
  if (ids.length === 0) return 0;
  const res = await db.account.updateMany({ where: { id: { in: ids } }, data: { isCoreLocked: true } });
  return res.count;
}

// ---------------------------------------------------------------------------
// Consolidated mapping by code
// ---------------------------------------------------------------------------

export interface ConsolidatedAccountEntry {
  code: string;
  /** Name/type/level from the first branch that has the code (core codes are identical). */
  name: string;
  type: string;
  level: number;
  isCoreLocked: boolean;
  /** branchId (null = legacy/main) -> account id in that branch. */
  accountIdByBranch: Record<string, string>;
}

/**
 * code -> per-branch account ids, for consolidated reporting and for mapping
 * a posting from one branch's account to the same code in another branch.
 * Omit `branchIds` for every branch (plus legacy null rows under key "null").
 */
export async function consolidatedAccountMapping(
  branchIds?: (string | null)[],
  db: DbClient = prisma
): Promise<Record<string, ConsolidatedAccountEntry>> {
  const concreteIds = branchIds?.filter((b): b is string => !!b) ?? [];
  const rows = await db.account.findMany({
    where: !branchIds
      ? {}
      : branchIds.includes(null)
        ? { OR: [{ branchId: null }, ...(concreteIds.length ? [{ branchId: { in: concreteIds } }] : [])] }
        : { branchId: { in: concreteIds } },
    orderBy: [{ code: "asc" }, { branchId: "asc" }],
  });
  const out: Record<string, ConsolidatedAccountEntry> = {};
  for (const row of rows) {
    if (branchIds && row.branchId === null && !branchIds.includes(null)) continue;
    const entry =
      out[row.code] ??
      (out[row.code] = {
        code: row.code,
        name: row.name,
        type: row.type,
        level: row.level,
        isCoreLocked: false,
        accountIdByBranch: {},
      });
    entry.isCoreLocked = entry.isCoreLocked || isCoreLockedAccount(row);
    const key = row.branchId ?? "null";
    // Stamped MAIN row wins over a legacy null duplicate under its own key;
    // both keys are kept so callers can see the un-backfilled row.
    if (!entry.accountIdByBranch[key]) entry.accountIdByBranch[key] = row.id;
  }
  return out;
}

export interface BranchBalanceRow {
  code: string;
  branchId: string | null;
  /** Signed balance in the account's normal direction. */
  balance: number;
  entriesCount?: number;
}

export interface ConsolidatedBalanceRow {
  code: string;
  balance: number;
  entriesCount: number;
  byBranch: Record<string, { balance: number; entriesCount: number }>;
}

/** Pure: roll per-branch account balances up to one consolidated row per code. */
export function consolidateBalancesByCode(rows: BranchBalanceRow[]): ConsolidatedBalanceRow[] {
  const byCode = new Map<string, ConsolidatedBalanceRow>();
  for (const row of rows) {
    const entry =
      byCode.get(row.code) ??
      ({ code: row.code, balance: 0, entriesCount: 0, byBranch: {} } as ConsolidatedBalanceRow);
    const key = row.branchId ?? "null";
    const branch = entry.byBranch[key] ?? { balance: 0, entriesCount: 0 };
    branch.balance = Math.round((branch.balance + row.balance) * 100) / 100;
    branch.entriesCount += row.entriesCount ?? 0;
    entry.byBranch[key] = branch;
    entry.balance = Math.round((entry.balance + row.balance) * 100) / 100;
    entry.entriesCount += row.entriesCount ?? 0;
    byCode.set(row.code, entry);
  }
  return Array.from(byCode.values()).sort((a, b) => a.code.localeCompare(b.code));
}

// ---------------------------------------------------------------------------
// Opening balances per branch
// ---------------------------------------------------------------------------

export interface OpeningBalanceLine {
  /** Account code in the branch chart (preferred) or accountId. */
  code?: string;
  accountId?: string;
  debit?: number;
  credit?: number;
}

/**
 * Post a branch's go-live opening balances as one `opening_balance` journal
 * entry against that branch's own accounts. Lines are resolved by code
 * INSIDE the branch (another branch's account id is rejected). If the lines
 * do not balance, the difference is posted to the branch's 31104 Opening
 * Balance Equity — the standard go-live plug — unless `balanceToEquity` is
 * false, in which case unbalanced input is an error.
 *
 * Idempotent by default: the key derives from branch + date + lines, so a
 * retried submission returns the original entry instead of double-posting.
 * Pass an explicit `idempotencyKey`, or `allowRepeat: true` for a deliberate
 * second identical opening entry.
 */
export async function postBranchOpeningBalances(params: {
  branchId: string | null;
  lines: OpeningBalanceLine[];
  date?: Date;
  memo?: string;
  postedBy?: string;
  actorRole?: string;
  balanceToEquity?: boolean;
  idempotencyKey?: string;
  allowRepeat?: boolean;
  tx?: DbClient;
}) {
  const { branchId, lines } = params;
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new Error("Opening balances need at least one line.");
  }
  const db: DbClient = params.tx ?? prisma;
  const where = await accountWhereForBranch(branchId, db);

  const resolved: { accountId: string; code: string; debit: number; credit: number }[] = [];
  for (const [i, line] of lines.entries()) {
    const ref = String(line.code || line.accountId || "").trim();
    if (!ref) throw new Error(`Opening balance line ${i + 1}: choose an account.`);
    const account = line.code
      ? await resolveAccountByCodeForBranch(ref, branchId, db)
      : await db.account.findFirst({ where: { id: ref, ...where } });
    if (!account) {
      throw new Error(
        `Opening balance line ${i + 1}: account '${ref}' does not exist in this branch's chart.`
      );
    }
    if (!account.isActive || account.level < 4) {
      throw new Error(
        `Opening balance line ${i + 1}: account ${account.code} is inactive or a group account.`
      );
    }
    const debit = Number(line.debit ?? 0);
    const credit = Number(line.credit ?? 0);
    if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) {
      throw new Error(`Opening balance line ${i + 1}: debit/credit must be non-negative numbers.`);
    }
    if ((debit > 0) === (credit > 0)) {
      throw new Error(`Opening balance line ${i + 1}: enter either a debit or a credit (not both, not zero).`);
    }
    resolved.push({ accountId: account.id, code: account.code, debit, credit });
  }

  const totalDebit = resolved.reduce((s, l) => s + Math.round(l.debit * 100), 0);
  const totalCredit = resolved.reduce((s, l) => s + Math.round(l.credit * 100), 0);
  const diffCents = totalDebit - totalCredit;
  if (diffCents !== 0) {
    if (params.balanceToEquity === false) {
      throw new Error(
        `Opening balances do not balance: debit PKR ${(totalDebit / 100).toLocaleString()} vs credit PKR ${(totalCredit / 100).toLocaleString()}.`
      );
    }
    const equity = await resolveAccountByCodeForBranch(OPENING_BALANCE_EQUITY_CODE, branchId, db);
    if (!equity) {
      throw new Error(
        `Account ${OPENING_BALANCE_EQUITY_CODE} Opening Balance Equity is missing from this branch's chart; copy the COA to the branch first.`
      );
    }
    if (resolved.some((l) => l.accountId === equity.id)) {
      throw new Error(
        `Opening balances do not balance and already include ${OPENING_BALANCE_EQUITY_CODE}; fix the lines so debit equals credit.`
      );
    }
    resolved.push({
      accountId: equity.id,
      code: equity.code,
      debit: diffCents < 0 ? -diffCents / 100 : 0,
      credit: diffCents > 0 ? diffCents / 100 : 0,
    });
  }
  if (resolved.length < 2) {
    throw new Error("Opening balances need at least two lines (or one line balanced to Opening Balance Equity).");
  }

  const date = params.date ?? new Date();
  const derivedKey =
    "opening_balance:" +
    createHash("sha256")
      .update(
        JSON.stringify({
          branchId,
          date: date.toISOString().slice(0, 10),
          lines: resolved
            .map((l) => [l.code, l.debit, l.credit])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        })
      )
      .digest("hex")
      .slice(0, 40);
  const idempotencyKey = params.allowRepeat
    ? `${derivedKey}:${Date.now()}`
    : params.idempotencyKey || derivedKey;

  const entry = await AccountsPostingService.post({
    date,
    memo: params.memo || "Opening balances",
    refType: "opening_balance",
    refId: branchId ? `branch:${branchId}` : "branch:main",
    postedBy: params.postedBy || "System",
    actorRole: params.actorRole,
    bypassBalanceCheck: true,
    branchId,
    idempotencyKey,
    lines: resolved.map((l) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit })),
    ...(params.tx ? { tx: params.tx as never } : {}),
  });

  // Stamp the entry with its branch (posting service may already do this via
  // the accounts; the update is a no-op then). Legacy/main keeps null.
  if (branchId && (entry as { branchId?: string | null }).branchId !== branchId) {
    await db.journalEntry.update({ where: { id: entry.id }, data: { branchId } });
  }
  return entry;
}

/**
 * Convenience for create-account flows: a single account's opening balance
 * (signed, in the account's normal direction) against 31104.
 */
export function openingBalanceLineFor(
  account: { code: string; type: string },
  amount: number
): OpeningBalanceLine {
  const debitNormal = isDebitNormal(account.type);
  const debit = (amount >= 0) === debitNormal;
  return {
    code: account.code,
    debit: debit ? Math.abs(amount) : 0,
    credit: debit ? 0 : Math.abs(amount),
  };
}

/**
 * Adapter for branchService's COA-copy hook (slice 02): copies the
 * main/legacy chart into a freshly created branch inside the caller's
 * transaction. Wire via registerCopyChartOfAccountsHook() for the Next.js
 * bundle, or rely on branchService's dynamic-import fallback under tsx.
 */
export async function copyChartOfAccountsForBranch(
  tx: DbClient,
  branch: { id: string }
): Promise<{ copiedCount: number }> {
  const result = await copyCoaToBranch(null, branch.id, { tx });
  return { copiedCount: result.created };
}
