import { prisma } from "@/lib/prisma";

/**
 * Server-side readers for the behaviour settings stored as AppSetting
 * scalars (Settings → Posting & Payments, decisions 2026-12-02).
 *
 * Every reader is fail-safe toward the DEFAULT, which is always the
 * pre-setting behaviour: a missing row, an unrecognised value or an
 * unmigrated settings table must never change how money posts.
 */

export const DEPOSIT_INTO_POSTING_KEY = "deposit_into_posting";
export const MISPLACED_ON_FINALIZED_KEY = "misplaced_on_finalized";
export const MISPLACED_RECOVERY_ACCOUNT_KEY = "misplaced_recovery_account";

async function readScalar(key: string): Promise<string> {
  try {
    const row = await prisma.appSetting.findUnique({ where: { key } });
    return typeof row?.value === "string" ? row.value.trim() : "";
  } catch {
    return ""; // settings table not migrated yet — defaults apply
  }
}

/** Phase 1 (DEC-1): does the technician cash handover post to the account
 *  staff selected in "Deposit Into", or always to Cash on Hand (11101)? */
export async function getDepositIntoPostingMode(): Promise<"cash_on_hand" | "selected_account"> {
  const value = await readScalar(DEPOSIT_INTO_POSTING_KEY);
  return value === "selected_account" ? "selected_account" : "cash_on_hand";
}

/** Phase 2 (DEC-2): may misplaced items be reported on finalized jobs? */
export async function getMisplacedOnFinalizedAllowed(): Promise<boolean> {
  const value = await readScalar(MISPLACED_ON_FINALIZED_KEY);
  return value !== "block"; // default: allow (pre-setting behaviour)
}

/** Phase 4 (C6 Q1): GL account CODE that misplaced-item cash recoveries
 *  credit, or null when unselected (recovery credits 11201 AR, as before). */
export async function getMisplacedRecoveryAccountCode(): Promise<string | null> {
  const value = await readScalar(MISPLACED_RECOVERY_ACCOUNT_KEY);
  return value ? value : null;
}
