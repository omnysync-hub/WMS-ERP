import type { Account, Prisma, PrismaClient } from "@prisma/client";
import { BASELINE_EXPENSE_CATEGORIES } from "@/lib/constants/baselineMappings";
import { getMainBranchId } from "@/lib/branch/branchContext";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Multi-branch account resolution for expense clearance / hisaab.
 *
 * Accounts are per-branch rows with identical codes (@@unique([branchId,
 * code])); a legacy row with branchId NULL is the Main Branch's row from
 * before the migration backfill. Resolution therefore prefers the exact
 * branch row, treats NULL as Main, and never returns another named
 * branch's account.
 */
async function effectiveBranchId(branchId?: string | null): Promise<string | null> {
  if (branchId) return branchId;
  try {
    return await getMainBranchId();
  } catch {
    return null;
  }
}

function accountBelongsToBranch(
  account: { branchId?: string | null },
  branchId: string | null,
  mainBranchId: string | null
): boolean {
  if (!branchId) return true; // no branch context: legacy single-branch behaviour
  if (account.branchId === branchId) return true;
  // Legacy NULL rows are Main Branch rows.
  return account.branchId == null && branchId === mainBranchId;
}

/**
 * Resolve the account with `code` that belongs to `branchId`.
 *
 * strict (cash/bank disbursing accounts): only the branch's own row (or a
 * legacy NULL row when the branch is Main) qualifies — clearance must pay
 * from the branch's cash, never silently from Main's. Returns null when
 * the branch has no such account so the caller can refuse with a setup
 * message.
 *
 * non-strict (expense/payable postings): prefer the branch row, then a
 * legacy NULL (pre-branch shared) row, never another named branch's row.
 */
export async function resolveBranchAccountByCode(
  db: Db,
  branchId: string | null | undefined,
  code: string,
  opts: { strict?: boolean } = {}
): Promise<Account | null> {
  const rows = await (db as PrismaClient).account.findMany({ where: { code } });
  if (rows.length === 0) return null;
  if (!branchId) {
    // No branch context (legacy callers): keep the old single-row behaviour,
    // preferring a NULL-branch (Main legacy) row when several exist.
    return rows.find((r) => r.branchId == null) || rows[0];
  }
  const mainBranchId = await effectiveBranchId(null);
  const exact = rows.find((r) => r.branchId === branchId);
  if (exact) return exact;
  const legacyNull = rows.find((r) => r.branchId == null);
  if (legacyNull && (branchId === mainBranchId || !opts.strict)) return legacyNull;
  return null;
}

/**
 * Branch variant of an already-resolved (e.g. account-mapped) account:
 * the same code's row in `branchId`. Falls back to the mapped account
 * itself only when it already belongs to the branch (or is a legacy NULL
 * row and the branch is Main / resolution is non-strict); otherwise null.
 */
export async function branchVariantOfAccount(
  db: Db,
  branchId: string | null | undefined,
  account: Account,
  opts: { strict?: boolean } = {}
): Promise<Account | null> {
  if (!branchId) return account;
  const variant = await resolveBranchAccountByCode(db, branchId, account.code, opts);
  if (variant) return variant;
  const mainBranchId = await effectiveBranchId(null);
  return accountBelongsToBranch(account, branchId, mainBranchId) ? account : null;
}

/**
 * Technician / office expense categories (Accounts > Setup > Expense categories) each point to a
 * ledger account, e.g. Fuel -> 5100 Job Fuel & Conveyance, Office supplies -> 6210.
 * Returns a lookup so payouts can post each claim to the account of ITS category.
 * A claim with no (or an unknown / retired) category falls back to the mapped default account.
 *
 * CompanySettings configuration wins. When a category is NOT configured
 * there, the documented baseline defaults (BASELINE_EXPENSE_CATEGORIES)
 * apply — this keeps the auto expenses deterministic: Food -> 52102,
 * Fuel -> 52101 and Commission -> 52103 post to their own accounts even
 * before the client adds those categories in Accounts Setup.
 *
 * Multi-branch: pass the claim/job `branchId` so the category expense is
 * posted to that branch's row of the category account (identical codes
 * per branch). A configured accountId pointing at another branch's row is
 * re-resolved by code inside the branch; a legacy NULL-branch row is the
 * Main/shared fallback. Omitting branchId keeps legacy behaviour.
 */
export async function loadExpenseCategoryAccounts(
  db: Db,
  branchId?: string | null
): Promise<(category?: string | null) => Account | null> {
  const settings = await (db as PrismaClient).companySettings.findFirst({ select: { expenseCategories: true } });
  const rows: Array<{ id?: string; code?: string; name?: string; accountId?: string; active?: boolean }> = Array.isArray(
    settings?.expenseCategories
  )
    ? (settings!.expenseCategories as any[])
    : [];
  const ids = Array.from(new Set(rows.map((r) => r.accountId).filter((v): v is string => !!v)));
  const baselineCodes = Array.from(new Set(BASELINE_EXPENSE_CATEGORIES.map((c) => c.accountCode)));
  const configuredAccounts = ids.length
    ? await (db as PrismaClient).account.findMany({ where: { id: { in: ids } } })
    : [];
  // Every row (all branches) of the codes we may post to: configured codes
  // plus baseline codes, so the branch variant can be picked by code.
  const codes = Array.from(
    new Set([...configuredAccounts.map((a) => a.code), ...baselineCodes])
  );
  const accounts = codes.length
    ? await (db as PrismaClient).account.findMany({ where: { code: { in: codes } } })
    : [];
  const mainBranchId = branchId ? await effectiveBranchId(null) : null;
  const usable = (acc?: Account | null) =>
    acc && acc.isActive && acc.level >= 4 && acc.type === "expense" ? acc : null;
  const pickForBranch = (candidates: Account[]): Account | null => {
    const usableRows = candidates.filter((a) => usable(a));
    if (!branchId) {
      return usableRows.find((a) => a.branchId == null) || usableRows[0] || null;
    }
    return (
      usableRows.find((a) => a.branchId === branchId) ||
      // Legacy NULL rows are Main's; for a non-Main branch they are the
      // pre-branch shared fallback (never another named branch's row).
      usableRows.find((a) => a.branchId == null) ||
      null
    );
  };
  const byCode = (code: string) => pickForBranch(accounts.filter((a) => a.code === code));
  return (category?: string | null) => {
    const key = (category || "").trim().toLowerCase();
    if (!key) return null;
    const row = rows.find(
      (r) => (r.code || "").toLowerCase() === key || (r.id || "").toLowerCase() === key || (r.name || "").toLowerCase() === key
    );
    const configured = row?.accountId
      ? configuredAccounts.find((a) => a.id === row.accountId)
      : undefined;
    if (configured) {
      const branchRow = byCode(configured.code);
      if (branchRow) return branchRow;
      // Configured row belongs to another branch and this branch has no
      // row of that code: do not post into the other branch's P&L.
      if (!branchId || accountBelongsToBranch(configured, branchId, mainBranchId)) {
        const direct = usable(configured);
        if (direct) return direct;
      }
    }
    const baseline = BASELINE_EXPENSE_CATEGORIES.find(
      (c) => c.code.toLowerCase() === key || c.name.toLowerCase() === key
    );
    return baseline ? byCode(baseline.accountCode) : null;
  };
}
