/**
 * Slice 14 (attendance + payroll): per-branch absent-deduction settings
 * with company fallback, and machine-per-branch terminal resolution.
 * Pure helpers only — payroll maths itself is unchanged and covered by
 * the existing payroll rules.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { importFirst, skipMissing } from "./helpers/load.mjs";

let settings = null;
let zkbio = null;

before(async () => {
  const a = await importFirst(["src/lib/payrollSettings.ts"]);
  if (!a.missing) settings = a.mod;
  const b = await importFirst(["src/lib/integrations/zkbio.ts"]);
  if (!b.missing) zkbio = b.mod;
});

test("branch absent override applies, other policies stay company-wide", (t) => {
  if (!settings?.branchPayrollSettings) {
    skipMissing(t, "branchPayrollSettings", ["src/lib/payrollSettings.ts"]);
    return;
  }
  const company = settings.normalizePayrollSettings({
    absentDeductionEnabled: false,
    taxMode: "slab",
    advanceCapPercent: 40,
  });
  const branch = settings.branchPayrollSettings(company, {
    payroll: {
      absentDeductionEnabled: true,
      absentDeductionMode: "custom",
      absentRatioAbsentDays: 2,
      absentRatioDeductDays: 1,
      // Not an absent field: must be ignored (company policy wins).
      taxMode: "manual",
      advanceCapPercent: 90,
    },
  });
  assert.equal(branch.absentDeductionEnabled, true);
  assert.equal(branch.absentDeductionMode, "custom");
  assert.equal(branch.absentRatioAbsentDays, 2);
  assert.equal(branch.taxMode, "slab");
  assert.equal(branch.advanceCapPercent, 40);
});

test("no branch override falls back to company absent policy", (t) => {
  if (!settings?.branchPayrollSettings) {
    skipMissing(t, "branchPayrollSettings", ["src/lib/payrollSettings.ts"]);
    return;
  }
  const company = settings.normalizePayrollSettings({
    absentDeductionEnabled: true,
    absentDeductionMode: "full",
  });
  for (const raw of [null, undefined, {}, { payroll: {} }, { other: 1 }]) {
    const effective = settings.branchPayrollSettings(company, raw);
    assert.equal(effective.absentDeductionEnabled, true);
    assert.equal(effective.absentDeductionMode, "full");
  }
  assert.equal(settings.hasBranchAbsentOverride({ payroll: {} }), false);
  assert.equal(
    settings.hasBranchAbsentOverride({ payroll: { absentGraceDays: 1 } }),
    true
  );
});

test("branch can switch absent deduction off over a company-on default", (t) => {
  if (!settings?.branchPayrollSettings) {
    skipMissing(t, "branchPayrollSettings", ["src/lib/payrollSettings.ts"]);
    return;
  }
  const company = settings.normalizePayrollSettings({
    absentDeductionEnabled: true,
    absentDeductionMode: "custom",
  });
  const off = settings.branchPayrollSettings(company, {
    absentDeduction: { absentDeductionMode: "off" },
  });
  assert.equal(off.absentDeductionEnabled, false);
  const flat = settings.branchPayrollSettings(company, {
    absentDeductionEnabled: false,
  });
  assert.equal(flat.absentDeductionEnabled, false);
});

test("terminal serial/alias resolves to its registered branch", (t) => {
  if (!zkbio?.branchIdForTerminal) {
    skipMissing(t, "branchIdForTerminal", ["src/lib/integrations/zkbio.ts"]);
    return;
  }
  const branches = [
    { id: "main", code: "MAIN", isMain: true, settings: { zkbioTerminals: ["NYU111"] } },
    {
      id: "lhr",
      code: "LHR",
      isMain: false,
      settings: { zkbioTerminals: [{ serial: "NYU222", alias: "Gate 1" }] },
    },
    { id: "khi", code: "KHI", isMain: false, settings: null },
  ];
  assert.equal(zkbio.branchIdForTerminal(branches, "nyu111", null), "main");
  assert.equal(zkbio.branchIdForTerminal(branches, "NYU222", null), "lhr");
  assert.equal(zkbio.branchIdForTerminal(branches, null, "gate 1"), "lhr");
  assert.equal(zkbio.branchIdForTerminal(branches, "UNKNOWN", null), null);
  assert.equal(zkbio.branchIdForTerminal(branches, null, null), null);
});
