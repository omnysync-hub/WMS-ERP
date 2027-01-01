export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, resolveJobsActor } from "@/lib/auth/erpActor";
import {
  SHARED_SETTING_KEYS,
  SHARED_SETTING_PERMISSIONS,
  SCALAR_SETTING_KEYS,
  SCALAR_SETTING_PERMISSIONS,
} from "@/lib/sharedSettings";
import { normalizePayrollSettings } from "@/lib/payrollSettings";

const MAX_ITEMS = 1000;
const MAX_BYTES = 100_000;

function validate(key: string, value: unknown): string | null {
  if (!Array.isArray(value)) return "Value must be a list.";
  if (value.length > MAX_ITEMS) return `A list can have at most ${MAX_ITEMS} entries.`;
  if (JSON.stringify(value).length > MAX_BYTES) return "This list is too large.";
  if (key === "workman_warehouse_branches") {
    if (value.length > 100) return "At most 100 warehouse branches can be registered.";
    const names: string[] = [];
    for (const b of value as any[]) {
      if (!b || typeof b !== "object") return "Each branch must be an object.";
      if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 120) return "Each branch needs a name (max 120 characters).";
      if (typeof b.city !== "string" || !b.city.trim() || b.city.length > 80) return `Branch '${b.name}' needs a city/region.`;
      for (const field of ["type", "badge", "address", "incharge", "contact"]) {
        if (b[field] !== undefined && (typeof b[field] !== "string" || b[field].length > 200)) {
          return `Branch '${b.name}': ${field} must be text (max 200 characters).`;
        }
      }
      if (b.locations !== undefined && (!Array.isArray(b.locations) || b.locations.length > 100 || b.locations.some((l: any) => typeof l !== "string" || l.length > 120))) {
        return `Branch '${b.name}': locations must be a list of bin names.`;
      }
      names.push(b.name.trim().toLowerCase());
    }
    if (new Set(names).size !== names.length) return "Branch names must be unique.";
    return null;
  }
  if (key === "workman_stock_units") {
    for (const u of value) {
      if (!u || typeof u !== "object" || typeof (u as any).name !== "string" || !(u as any).name.trim()) {
        return "Each stock unit needs a name.";
      }
    }
    const names = value.map((u: any) => String(u.name).trim().toLowerCase());
    if (new Set(names).size !== names.length) return "Stock unit names must be unique.";
    return null;
  }
  for (const item of value) {
    if (typeof item === "string") {
      if (!item.trim() || item.length > 120) return "Entries must be 1-120 characters.";
    } else if (!item || typeof item !== "object") {
      return "Invalid entry in list.";
    }
  }
  return null;
}

export async function GET(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return resolved.error;
  if (!resolved.actor.role || resolved.actor.role === "anonymous") {
    return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  }
  let rows: { key: string; value: unknown }[] = [];
  try {
    rows = await prisma.appSetting.findMany({
      where: { key: { in: [...SHARED_SETTING_KEYS, ...SCALAR_SETTING_KEYS] } },
    });
  } catch {
    rows = []; // table not migrated yet
  }
  // QA 2026-12-14 (P1): every signed-in role read every setting,
  // including payroll_settings (tax slabs/EOBI/absent policy),
  // tech_commission_rates and food/petrol rates. Money-policy scalars
  // are now returned only to roles that administer or audit them;
  // operational lists/toggles and the storekeeper work phone (handed
  // to field staff by design) stay readable. Server-side readers use
  // prisma directly and are unaffected.
  const SENSITIVE_READ_PERMISSIONS: Record<string, string[]> = {
    payroll_settings: ["settings.accounting", "hrm.payroll", "audit.view_logs"],
    tech_commission_rates: ["settings.accounting", "jobs.manage", "hrm.payroll", "audit.view_logs"],
    food_expense_per_day: ["settings.accounting", "jobs.manage", "hrm.payroll", "audit.view_logs"],
    petrol_rate_per_km: ["settings.accounting", "jobs.manage", "hrm.payroll", "audit.view_logs"],
    petrol_max_km_per_day: ["settings.accounting", "jobs.manage", "hrm.payroll", "audit.view_logs"],
    petrol_max_amount_per_day: ["settings.accounting", "jobs.manage", "hrm.payroll", "audit.view_logs"],
    food_max_per_day: ["settings.accounting", "jobs.manage", "hrm.payroll", "audit.view_logs"],
  };
  const visible = rows.filter((r) => {
    const needed = SENSITIVE_READ_PERMISSIONS[r.key];
    return !needed || needed.some((k) => actorHasPermission(resolved.actor, k));
  });
  return NextResponse.json(
    { settings: Object.fromEntries(visible.map((r) => [r.key, r.value])) },
    { headers: { "Cache-Control": "private, max-age=30, stale-while-revalidate=120" } }
  );
}

/** Scalar settings hold one short string (e.g. a phone number); empty clears. */
function validateScalar(key: string, value: unknown): string | null {
  if (typeof value !== "string") return "Value must be text.";
  const trimmed = value.trim();
  if (key === "storekeeper_phone") {
    if (trimmed.length > 24) return "That phone number is too long.";
    if (trimmed && !/^[+\d][\d\s-]*$/.test(trimmed)) {
      return "Enter a phone number (digits, spaces, dashes, leading + only).";
    }
  }
  if (
    key === "food_expense_per_day" ||
    key === "petrol_rate_per_km" ||
    key === "petrol_max_km_per_day" ||
    key === "petrol_max_amount_per_day" ||
    key === "food_max_per_day"
  ) {
    if (!trimmed) return null; // empty clears (feature off / default cap)
    const amount = Number(trimmed);
    if (!Number.isFinite(amount) || amount < 0) return "Enter an amount of 0 or more.";
    if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-8) {
      return "Amounts can have at most two decimal places.";
    }
    const max =
      key === "food_expense_per_day" || key === "food_max_per_day"
        ? 100_000
        : key === "petrol_max_amount_per_day"
          ? 1_000_000
          : key === "petrol_max_km_per_day"
            ? 100_000
            : 10_000;
    if (amount > max) return `That amount is too large (max ${max.toLocaleString()}).`;
  }
  if (key === "mobile_min_version" || key === "mobile_latest_version") {
    if (!trimmed) return null; // empty clears (no version gate)
    if (!/^\d+(\.\d+){0,3}$/.test(trimmed)) {
      return "Enter a version like 1.0.14.";
    }
  }
  if (key === "mobile_latest_build") {
    if (!trimmed) return null;
    if (!/^\d+$/.test(trimmed) || Number(trimmed) <= 0) {
      return "Enter a build number like 16.";
    }
  }
  if (key === "mobile_update_url") {
    if (!trimmed) return null; // empty = default APK path
    if (trimmed.length > 500 || !/^(https:\/\/|\/)/.test(trimmed)) {
      return "Enter an https URL or a site path like /download/workman-mobile.apk.";
    }
  }
  if (key === "attendance_late_after") {
    if (!trimmed) return null; // empty clears: nobody is marked late
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(trimmed)) return "Enter a time like 09:15.";
  }
  if (key === "deposit_into_posting") {
    if (!trimmed) return null; // empty clears back to the default
    if (trimmed !== "cash_on_hand" && trimmed !== "selected_account") {
      return "Deposit Into posting must be 'cash_on_hand' or 'selected_account'.";
    }
  }
  if (key === "misplaced_on_finalized") {
    if (!trimmed) return null; // empty clears back to the default (allow)
    if (trimmed !== "allow" && trimmed !== "block") {
      return "Misplaced-on-finalized must be 'allow' or 'block'.";
    }
  }
  if (key === "misplaced_recovery_account") {
    if (!trimmed) return null; // empty = unselected (pre-setting behaviour)
    if (trimmed.length > 20 || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(trimmed)) {
      return "Enter a valid chart-of-accounts code.";
    }
  }
  if (key === "payroll_settings") {
    if (!trimmed) return null; // empty clears back to the seeded defaults
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return "Payroll settings must be a valid settings object.";
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "Payroll settings must be a valid settings object.";
    }
    return null;
  }
  if (key === "tech_commission_rates") {
    if (!trimmed) return null; // empty clears back to the seeded defaults
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return "Commission rates must be a valid rates object.";
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "Commission rates must be a valid rates object.";
    }
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0 || n > 1_000_000) {
        return `Commission rate '${name}' must be a number between 0 and 1,000,000.`;
      }
    }
  }
  return null;
}

export async function PUT(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return resolved.error;
  const actor = resolved.actor;
  const rawBody = await req.json().catch(() => ({}));
  // Pass4-14 P3: body null / __proto__ key 500'd. Object check +
  // hasOwnProperty (prototype keys are not settings).
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return NextResponse.json({ error: "Send a settings object." }, { status: 400 });
  }
  const body = rawBody as Record<string, any>;
  // Atomic multi-key save (button sweep B4): validate permission + value for
  // EVERY key first, then write all in one transaction — a late failure can
  // no longer leave earlier keys changed behind a generic error toast.
  if (body.settings && typeof body.settings === "object" && !Array.isArray(body.settings)) {
    const entries = Object.entries(body.settings as Record<string, unknown>);
    if (!entries.length || entries.length > 20) {
      return NextResponse.json({ error: "Send between 1 and 20 settings." }, { status: 400 });
    }
    const prepared: { key: string; value: Prisma.InputJsonValue }[] = [];
    for (const [k, v] of entries) {
      const scalar = Object.prototype.hasOwnProperty.call(SCALAR_SETTING_PERMISSIONS, k);
      // hasOwnProperty on BOTH maps (pass5-04 P3): "__proto__"/"constructor"
      // resolved through Object.prototype and crashed .some() with a 500.
      const perms = scalar
        ? SCALAR_SETTING_PERMISSIONS[k]
        : Object.prototype.hasOwnProperty.call(SHARED_SETTING_PERMISSIONS, k)
          ? SHARED_SETTING_PERMISSIONS[k]
          : undefined;
      if (!perms) return NextResponse.json({ error: `Unknown setting '${k}'.` }, { status: 400 });
      // Pass5 fix-C: storekeeper_phone is an operations contact, not an
      // accounting setting — accountant (settings.accounting holder) is
      // excluded, mirroring the accountant Accounts exclusions.
      if (k === "storekeeper_phone" && actor.role === "accountant") {
        return NextResponse.json(
          { error: "The accountant role cannot change the storekeeper contact number. Nothing was saved.", code: "PERMISSION_DENIED" },
          { status: 403 }
        );
      }
      if (resolved.viaMobileToken || !perms.some((perm) => actorHasPermission(actor, perm))) {
        return NextResponse.json(
          { error: `You need '${perms.join("' or '")}' to change '${k}'. Nothing was saved.`, code: "PERMISSION_DENIED" },
          { status: 403 }
        );
      }
      if (scalar) {
        const problem = validateScalar(k, v);
        if (problem) return NextResponse.json({ error: `${k}: ${problem} Nothing was saved.` }, { status: 400 });
        let value = String(v).trim();
        if (k === "payroll_settings" && value) value = JSON.stringify(normalizePayrollSettings(JSON.parse(value)));
        prepared.push({ key: k, value });
      } else {
        const problem = validate(k, v);
        if (problem) return NextResponse.json({ error: `${k}: ${problem} Nothing was saved.` }, { status: 400 });
        prepared.push({ key: k, value: v as Prisma.InputJsonValue });
      }
    }
    await prisma.$transaction(
      prepared.map(({ key: k, value }) =>
        prisma.appSetting.upsert({
          where: { key: k },
          create: { key: k, value, updatedBy: actor.name },
          update: { value, updatedBy: actor.name },
        })
      )
    );
    return NextResponse.json({ ok: true, saved: prepared.map((x) => x.key) });
  }
  const key = String(body.key || "");
  const isScalar = Object.prototype.hasOwnProperty.call(SCALAR_SETTING_PERMISSIONS, key);
  // Single-key path had the same prototype hole the multi-key path fixed
  // in pass4 (pass5-04 P3: PUT {key:"__proto__"} still 500'd).
  const needed = isScalar
    ? SCALAR_SETTING_PERMISSIONS[key]
    : Object.prototype.hasOwnProperty.call(SHARED_SETTING_PERMISSIONS, key)
      ? SHARED_SETTING_PERMISSIONS[key]
      : undefined;
  if (!needed) return NextResponse.json({ error: "Unknown setting." }, { status: 400 });
  if (key === "storekeeper_phone" && actor.role === "accountant") {
    return NextResponse.json(
      { error: "The accountant role cannot change the storekeeper contact number.", code: "PERMISSION_DENIED" },
      { status: 403 }
    );
  }
  if (resolved.viaMobileToken || !needed.some((k) => actorHasPermission(actor, k))) {
    return NextResponse.json({ error: `You need '${needed.join("' or '")}' to change this setting.`, code: "PERMISSION_DENIED" }, { status: 403 });
  }
  if (isScalar) {
    const problem = validateScalar(key, body.value);
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    let value = String(body.value).trim();
    if (key === "payroll_settings" && value) {
      // Store the normalized shape so readers never see junk fields.
      value = JSON.stringify(normalizePayrollSettings(JSON.parse(value)));
    }
    await prisma.appSetting.upsert({
      where: { key },
      create: { key, value, updatedBy: actor.name },
      update: { value, updatedBy: actor.name },
    });
    return NextResponse.json({ ok: true });
  }
  const problem = validate(key, body.value);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  const value = body.value as Prisma.InputJsonValue;
  await prisma.appSetting.upsert({
    where: { key },
    create: { key, value, updatedBy: actor.name },
    update: { value, updatedBy: actor.name },
  });
  return NextResponse.json({ ok: true });
}
