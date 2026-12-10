import { prisma } from "@/lib/prisma";
import {
  DEFAULT_PAYROLL_SETTINGS,
  PAYROLL_SETTINGS_KEY,
  PayrollSettings,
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
