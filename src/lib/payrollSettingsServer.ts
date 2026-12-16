import { prisma } from "@/lib/prisma";
import {
  DEFAULT_PAYROLL_SETTINGS,
  PAYROLL_SETTINGS_KEY,
  PayrollSettings,
  branchPayrollSettings,
  hasBranchAbsentOverride,
  normalizePayrollSettings,
} from "@/lib/payrollSettings";

/**
 * Server reader for Settings → Payroll. Fail-safe toward the defaults
 * (pre-setter behaviour) on a missing row / unmigrated table / bad JSON,
 * exactly like behaviourSettings.
 */
export async function getPayrollSettings(): Promise<PayrollSettings> {
  try {
    const row = await prisma.appSetting.findUnique({
      where: { key: PAYROLL_SETTINGS_KEY },
    });
    if (!row) return { ...DEFAULT_PAYROLL_SETTINGS };
    const raw =
      typeof row.value === "string" ? JSON.parse(row.value) : row.value;
    return normalizePayrollSettings(raw);
  } catch {
    return { ...DEFAULT_PAYROLL_SETTINGS };
  }
}

/**
 * Payroll settings for one branch: company settings with the branch's
 * absent-deduction override (Branch.settings.payroll) applied.
 * Null branchId = legacy/Main with no override lookup beyond the main
 * branch row itself. Fail-safe toward company settings on any error
 * (missing Branch table pre-migration, bad JSON, ...).
 */
export async function getPayrollSettingsForBranch(
  branchId: string | null | undefined,
  company?: PayrollSettings
): Promise<PayrollSettings> {
  const base = company ?? (await getPayrollSettings());
  try {
    const branch = branchId
      ? await (prisma as any).branch.findUnique({
          where: { id: branchId },
          select: { settings: true },
        })
      : await (prisma as any).branch.findFirst({
          where: { isMain: true },
          select: { settings: true },
        });
    if (!branch) return base;
    return branchPayrollSettings(base, branch.settings);
  } catch {
    return base;
  }
}

/**
 * Absent-deduction settings per branch for a payroll computation that
 * may span branches (Super Admin central processing). Returns a map
 * keyed by branchId (null key = legacy/Main employees) containing ONLY
 * branches that actually override the company policy; callers fall
 * back to the company settings for any branch not in the map.
 */
export async function getBranchAbsentSettingsMap(
  company: PayrollSettings
): Promise<Map<string | null, PayrollSettings>> {
  const map = new Map<string | null, PayrollSettings>();
  try {
    const branches = await (prisma as any).branch.findMany({
      select: { id: true, isMain: true, settings: true },
    });
    for (const branch of branches as Array<{
      id: string;
      isMain: boolean;
      settings: unknown;
    }>) {
      if (!hasBranchAbsentOverride(branch.settings)) continue;
      const effective = branchPayrollSettings(company, branch.settings);
      map.set(branch.id, effective);
      // Legacy employees (branchId null) belong to Main.
      if (branch.isMain) map.set(null, effective);
    }
  } catch {
    // Pre-migration / no Branch table: company settings for everyone.
  }
  return map;
}
