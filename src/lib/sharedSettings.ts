/**
 * Shared settings lists that used to live only in each browser's localStorage.
 * The server (/api/app-settings) is now the source of truth; localStorage is kept as a local cache
 * so the pages that already read these keys keep working unchanged.
 */
export const SHARED_SETTING_PERMISSIONS: Record<string, string[]> = {
  custom_job_types: ["jobs.manage", "settings.accounting"],
  custom_equipment_types: ["jobs.manage", "inventory.restock"],
  custom_hvac_brands: ["jobs.manage", "inventory.restock"],
  custom_hvac_models: ["jobs.manage", "inventory.restock"],
  workman_stock_units: ["inventory.stock_units"],
  // Warehouse branch register (deep audit D-04): was localStorage-only with
  // invented default depots. Now server-backed; empty until the client
  // registers real branches. Writes need a stock-admin permission.
  workman_warehouse_branches: ["inventory.restock", "inventory.branch_transfers", "settings.accounting"],
};

export const SHARED_SETTING_KEYS = Object.keys(SHARED_SETTING_PERMISSIONS);

/**
 * Scalar (single-value) settings stored in the same AppSetting table.
 * Unlike the list settings above, these are NOT synced into localStorage —
 * they are read by the API routes that need them (e.g. the mobile auth
 * bootstrap hands `storekeeper_phone` to the technician app as appConfig).
 */
export const SCALAR_SETTING_PERMISSIONS: Record<string, string[]> = {
  storekeeper_phone: ["settings.accounting"],
  // Auto-expense rates (2026-11-30 client batch). Stored as numeric text;
  // empty / "0" = the feature is off. Read server-side by AutoExpenseService.
  food_expense_per_day: ["settings.accounting"],
  petrol_rate_per_km: ["settings.accounting"],
  // Auto-expense sanity caps (deep audit 2026-12-16, expenses M8): a
  // fat-fingered meter reading (100,000 km in a day) created a
  // PKR 890,000 petrol claim. Empty = the built-in defaults in
  // AutoExpenseService apply; a set value replaces the default cap.
  petrol_max_km_per_day: ["settings.accounting"],
  petrol_max_amount_per_day: ["settings.accounting"],
  food_max_per_day: ["settings.accounting"],
  // Technician commission rates (2026-11-30 client batch, item 4). One JSON
  // object holding the 13 Tech Commission List rates + thresholds; read
  // server-side by AutoExpenseService/CommissionCalculator. Seeded with the
  // Excel values by the deploy SQL; empty = the seeded defaults apply.
  tech_commission_rates: ["settings.accounting"],
  // Posting & Payments behaviour (decisions 2026-12-02). Each defaults to
  // the pre-setting behaviour; see src/lib/behaviourSettings.ts.
  deposit_into_posting: ["settings.accounting"],
  misplaced_on_finalized: ["settings.accounting"],
  misplaced_recovery_account: ["settings.accounting"],
  // Payroll policy (2026-12-10): one JSON object — absent-day deduction,
  // weekly off, tax mode + editable slabs, EOBI mode, advance/fine caps.
  // Read server-side by PayrollService; edited in Settings → Payroll.
  // Payroll staff (hrm.payroll) can edit it too — it is their tax settings.
  payroll_settings: ["settings.accounting", "hrm.payroll"],
  // Mobile app version gate (app audit 2026-12-16): min/latest version,
  // latest build, update URL. Read server-side by src/lib/mobileVersion.ts;
  // empty = no gate.
  mobile_min_version: ["settings.accounting"],
  mobile_latest_version: ["settings.accounting"],
  mobile_latest_build: ["settings.accounting"],
  mobile_update_url: ["settings.accounting"],
  // Time after which an arrival counts as late, "HH:MM", in the dashboard's
  // attendance picture only. Empty = nobody is marked late. Payroll never reads it.
  attendance_late_after: ["hrm.manage_employees", "hrm.attendance", "settings.accounting"],
};

export const SCALAR_SETTING_KEYS = Object.keys(SCALAR_SETTING_PERMISSIONS);

export const STOREKEEPER_PHONE_KEY = "storekeeper_phone";
export const FOOD_EXPENSE_PER_DAY_KEY = "food_expense_per_day";
export const PETROL_RATE_PER_KM_KEY = "petrol_rate_per_km";
export const PETROL_MAX_KM_PER_DAY_KEY = "petrol_max_km_per_day";
export const PETROL_MAX_AMOUNT_PER_DAY_KEY = "petrol_max_amount_per_day";
export const FOOD_MAX_PER_DAY_KEY = "food_max_per_day";
export const TECH_COMMISSION_RATES_KEY = "tech_commission_rates";
export const DEPOSIT_INTO_POSTING_KEY = "deposit_into_posting";
export const MISPLACED_ON_FINALIZED_KEY = "misplaced_on_finalized";
export const MISPLACED_RECOVERY_ACCOUNT_KEY = "misplaced_recovery_account";

function broadcast(key: string, value: unknown) {
  window.dispatchEvent(new Event("storage"));
  window.dispatchEvent(new CustomEvent(`${key}_updated`, { detail: value }));
}

/** Pull server values into localStorage (called once after sign-in, before pages render). */
export async function syncSharedSettingsFromServer(canWrite: (key: string) => boolean) {
  const response = await fetch("/api/app-settings", { cache: "no-store" });
  if (!response.ok) return;
  const data = await response.json().catch(() => ({}));
  const values = (data.settings || {}) as Record<string, unknown>;
  for (const key of SHARED_SETTING_KEYS) {
    if (values[key] !== undefined) {
      localStorage.setItem(key, JSON.stringify(values[key]));
      broadcast(key, values[key]);
    } else if (key === "workman_warehouse_branches") {
      // Never auto-upload legacy local branches: they may be the old invented
      // default depots. Real branches are registered explicitly in Warehouse.
      continue;
    } else {
      // One-time migration: upload a list that so far only existed in this browser.
      const local = localStorage.getItem(key);
      if (local && canWrite(key)) {
        try {
          await pushSharedSetting(key, JSON.parse(local));
        } catch {
          // ignore; the next save will retry
        }
      }
    }
  }
}

/** Save several settings atomically (one PUT, server validates all + writes in a transaction).
 * Throws with the server's message; nothing is saved when it throws. */
export async function pushSharedSettings(settings: Record<string, unknown>) {
  const response = await fetch("/api/app-settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Could not save these settings on the server.");
}

/** Save a list to the server. Throws with the server's message when not allowed / invalid. */
export async function pushSharedSetting(key: string, value: unknown) {
  const response = await fetch("/api/app-settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, value }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Could not save this setting on the server.");
}
