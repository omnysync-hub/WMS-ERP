import type { Account, Prisma, PrismaClient } from "@prisma/client";
import { BASELINE_EXPENSE_CATEGORIES } from "@/lib/constants/baselineMappings";

type Db = PrismaClient | Prisma.TransactionClient;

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
 */
export async function loadExpenseCategoryAccounts(db: Db): Promise<(category?: string | null) => Account | null> {
  const settings = await (db as PrismaClient).companySettings.findFirst({ select: { expenseCategories: true } });
  const rows: Array<{ id?: string; code?: string; name?: string; accountId?: string; active?: boolean }> = Array.isArray(
    settings?.expenseCategories
  )
    ? (settings!.expenseCategories as any[])
    : [];
  const ids = Array.from(new Set(rows.map((r) => r.accountId).filter((v): v is string => !!v)));
  const baselineCodes = Array.from(new Set(BASELINE_EXPENSE_CATEGORIES.map((c) => c.accountCode)));
  const accounts = await (db as PrismaClient).account.findMany({
    where: {
      OR: [
        ...(ids.length ? [{ id: { in: ids } }] : []),
        ...(baselineCodes.length ? [{ code: { in: baselineCodes } }] : []),
      ],
    },
  });
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const byCode = new Map(accounts.map((a) => [a.code, a]));
  const usable = (acc?: Account) =>
    acc && acc.isActive && acc.level >= 4 && acc.type === "expense" ? acc : null;
  return (category?: string | null) => {
    const key = (category || "").trim().toLowerCase();
    if (!key) return null;
    const row = rows.find(
      (r) => (r.code || "").toLowerCase() === key || (r.id || "").toLowerCase() === key || (r.name || "").toLowerCase() === key
    );
    const configured = usable(row?.accountId ? byId.get(row.accountId) : undefined);
    if (configured) return configured;
    const baseline = BASELINE_EXPENSE_CATEGORIES.find(
      (c) => c.code.toLowerCase() === key || c.name.toLowerCase() === key
    );
    return baseline ? usable(byCode.get(baseline.accountCode)) : null;
  };
}
