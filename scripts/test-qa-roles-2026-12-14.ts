/**
 * QA 2026-12-14 roles/payroll fix — pure-logic tests (no DB, no server).
 * Run: npx tsx scripts/test-qa-roles-2026-12-14.ts
 * Covers: payroll absent OFF honoured, permission-default matrix for the
 * restored/aligned rights, exposure field rules, workshop gates.
 */
import {
  normalizePayrollSettings,
  effectivePayrollSettings,
  computeAbsentDeductions,
} from "../src/lib/payrollSettings";
import { DEFAULT_ROLE_PERMISSIONS } from "../src/lib/permissions";
import { actorHasPermission } from "../src/lib/auth/erpActor";
import {
  canSeeTechnicianLocation,
  canSeeTechnicianPhone,
  canSeeCustomerContact,
  canSeeJobFinancials,
  canSeeCosts,
  stripEmployeeSecrets,
  stripCustomerContact,
} from "../src/lib/auth/exposure";
import { workshopRoleFor, workshopReportsGate } from "../src/lib/auth/workshopGate";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean) {
  if (cond) passed++;
  else {
    failed++;
    console.error(`FAIL: ${name}`);
  }
}
const actor = (role: string) => ({ id: "t", role, name: role, overrides: {} });

// ---- P1 payroll: stored OFF must stay OFF (the live November defect) ----
const storedOff = normalizePayrollSettings({
  absentDeductionEnabled: false,
  absentDeductionMode: "full",
  absentRatioAbsentDays: 2,
  absentRatioDeductDays: 1,
  weeklyOffDay: 0,
});
check("enabled:false + mode:full => OFF", storedOff.absentDeductionEnabled === false);
check("mode preserved for re-enable", storedOff.absentDeductionMode === "full");
const offDeduction = computeAbsentDeductions({
  gross: 100_000,
  absentDays: 10,
  leaveDays: 0,
  daysInMonth: 30,
  settings: storedOff,
});
check("OFF => zero absent deduction", offDeduction.absentDeduction === 0 && offDeduction.working.mode === "off");

const storedOffCustom = normalizePayrollSettings({
  absentDeductionEnabled: false,
  absentDeductionMode: "custom",
});
check("enabled:false + mode:custom => OFF", storedOffCustom.absentDeductionEnabled === false);

const storedOnFull = normalizePayrollSettings({ absentDeductionEnabled: true, absentDeductionMode: "full" });
check("enabled:true + mode:full => ON full", storedOnFull.absentDeductionEnabled === true);
const fullDeduction = computeAbsentDeductions({
  gross: 90_000, absentDays: 3, leaveDays: 0, daysInMonth: 30, settings: storedOnFull,
});
check("full: 3 absent of 90k/30 = 9000", fullDeduction.absentDeduction === 9000);

const storedOnCustom = normalizePayrollSettings({
  absentDeductionEnabled: true,
  absentDeductionMode: "custom",
  absentRatioAbsentDays: 2,
  absentRatioDeductDays: 1,
  absentRounding: "whole",
});
const customDeduction = computeAbsentDeductions({
  gross: 90_000, absentDays: 5, leaveDays: 0, daysInMonth: 30, settings: storedOnCustom,
});
check("custom 2:1 whole: 5 absent => 2 days = 6000", customDeduction.absentDeduction === 6000);

check("mode:'off' spelling => OFF", normalizePayrollSettings({ absentDeductionMode: "off" }).absentDeductionEnabled === false);
check("mode-only 'full' (legacy) => ON", normalizePayrollSettings({ absentDeductionMode: "full" }).absentDeductionEnabled === true);
check("boolean-only false (legacy) => OFF", normalizePayrollSettings({ absentDeductionEnabled: false }).absentDeductionEnabled === false);
check("empty => OFF default", normalizePayrollSettings({}).absentDeductionEnabled === false);
check("null => OFF default", normalizePayrollSettings(null).absentDeductionEnabled === false);

// Per-run override must also be honoured both ways.
check(
  "run override OFF beats stored ON",
  effectivePayrollSettings(storedOnFull, { absentDeductionEnabled: false }).absentDeductionEnabled === false
);
check(
  "run override ON beats stored OFF",
  effectivePayrollSettings(storedOff, { absentDeductionEnabled: true }).absentDeductionEnabled === true
);

// ---- Permission defaults: vouchers, PR visibility, manager, statements ----
const has = (role: string, key: string) => actorHasPermission(actor(role), key);
check("cashier creates temporary vouchers", has("cashier", "accounts.vouchers"));
check("cashier cannot post vouchers", !has("cashier", "accounts.post_voucher"));
check("cashier no direct posting", !has("cashier", "accounts.post_entries"));
check("auditor posts vouchers", has("auditor", "accounts.post_voucher"));
check("auditor does not create vouchers", !has("auditor", "accounts.vouchers"));
check("auditor no direct posting", !has("auditor", "accounts.post_entries"));
check("accountant creates+posts vouchers", has("accountant", "accounts.vouchers") && has("accountant", "accounts.post_voucher"));
check("manager creates+posts vouchers", has("manager", "accounts.vouchers") && has("manager", "accounts.post_voucher"));
check("creator no vouchers", !has("creator", "accounts.vouchers") && !has("creator", "accounts.post_voucher"));

check("auditor sees PRs", has("auditor", "procurement.view_pr"));
check("accountant sees PRs", has("accountant", "procurement.view_pr"));
check("purchasing PR-blind (hard rule)", !has("purchasing", "procurement.view_pr") && !has("purchasing", "procurement.pr.create"));
check("auditor cannot approve PR", !has("auditor", "procurement.pr.approve"));
check("accountant cannot approve PR", !has("accountant", "procurement.pr.approve"));
check("manager approves PR", has("manager", "procurement.pr.approve"));
check("storekeeper creates PR", has("storekeeper", "procurement.pr.create"));

check("manager views employees", has("manager", "hrm.view_employees"));
check("manager views attendance", has("manager", "hrm.attendance"));
check("manager manages vendors", has("manager", "procurement.vendor.manage"));
check("manager no user admin", !has("manager", "settings.manage_users") && !has("manager", "settings.manage_roles"));
check("manager no employee enrolment", !has("manager", "hrm.manage_employees"));
check("HR still no payroll", !has("hr", "hrm.payroll"));

check("cashier no financial reports", !has("cashier", "accounts.financial_reports"));
check("accountant financial reports", has("accountant", "accounts.financial_reports"));
check("manager financial reports", has("manager", "accounts.financial_reports"));
check("auditor financial reports", has("auditor", "accounts.financial_reports"));

// ---- Exposure field rules ----
for (const role of ["admin", "manager", "dispatcher", "call_center", "auditor"]) {
  check(`${role} sees technician location`, canSeeTechnicianLocation(actor(role)));
}
for (const role of ["creator", "cashier", "purchasing", "storekeeper", "technician", "accountant", "hr"]) {
  check(`${role} does NOT see technician location`, !canSeeTechnicianLocation(actor(role)));
}
check("hr sees technician phone (roster)", canSeeTechnicianPhone(actor("hr")));
check("creator no technician phone", !canSeeTechnicianPhone(actor("creator")));
check("cashier no technician phone", !canSeeTechnicianPhone(actor("cashier")));

for (const role of ["creator", "call_center", "dispatcher", "cashier", "accountant", "manager", "admin", "auditor"]) {
  check(`${role} sees customer contact`, canSeeCustomerContact(actor(role)));
}
for (const role of ["technician", "storekeeper", "purchasing", "hr"]) {
  check(`${role} does NOT see customer contact`, !canSeeCustomerContact(actor(role)));
}
check("creator no job financials", !canSeeJobFinancials(actor("creator")));
check("storekeeper no job financials", !canSeeJobFinancials(actor("storekeeper")));
check("purchasing no job financials", !canSeeJobFinancials(actor("purchasing")));
check("cashier job financials (billing)", canSeeJobFinancials(actor("cashier")));
check("technician no costs", !canSeeCosts(actor("technician")));
check("creator no costs", !canSeeCosts(actor("creator")));
check("cashier no costs", !canSeeCosts(actor("cashier")));
check("call_center no costs", !canSeeCosts(actor("call_center")));
check("storekeeper no costs (masked)", !canSeeCosts(actor("storekeeper")));
check("purchasing sees costs", canSeeCosts(actor("purchasing")));
check("accountant sees costs", canSeeCosts(actor("accountant")));

const stripped = stripEmployeeSecrets({
  id: "1", name: "Tech", phone: "0300", salary: 50000, cnic: "35202",
  mobilePasswordHash: "hash", faceEmbedding: [0.1], lat: 31.5, lng: 74.3,
  bankIban: "PK00",
}) as Record<string, unknown>;
check(
  "employee secrets stripped",
  !("salary" in stripped) && !("cnic" in stripped) && !("mobilePasswordHash" in stripped) &&
    !("faceEmbedding" in stripped) && !("lat" in stripped) && !("bankIban" in stripped) &&
    stripped.name === "Tech"
);
const strippedCustomer = stripCustomerContact({
  id: "1", name: "Cust", phone: "0300", addressText: "Street", lat: 1, lng: 2, email: "a@b.c",
}) as Record<string, unknown>;
check(
  "customer contact stripped, name kept",
  strippedCustomer.phone === "" && strippedCustomer.addressText === "" &&
    strippedCustomer.lat === null && strippedCustomer.name === "Cust"
);

// ---- Workshop gates ----
check("ERP manager is workshop manager", workshopRoleFor("manager", null) === "manager");
check("supervisor designation", workshopRoleFor("technician", "Workshop Supervisor") === "supervisor");
check("plain technician is mechanic", workshopRoleFor("technician", "HVAC Technician") === "mechanic");
check("workshop reports: manager passes", workshopReportsGate(actor("manager")) === null);
check("workshop reports: auditor passes", workshopReportsGate(actor("auditor")) === null);
check("workshop reports: dispatcher passes", workshopReportsGate(actor("dispatcher")) === null);
check("workshop reports: cashier refused", workshopReportsGate(actor("cashier")) !== null);
check("workshop reports: accountant refused", workshopReportsGate(actor("accountant")) !== null);
check("workshop reports: call_center refused", workshopReportsGate(actor("call_center")) !== null);
check("workshop reports: technician refused (no grant)", workshopReportsGate(actor("technician")) !== null);
check("workshop reports: creator refused", workshopReportsGate(actor("creator")) !== null);

// Sanity: every default role map only uses known keys is covered by tsc;
// assert the two new keys exist in the catalogue via admin spread.
check("admin has voucher keys", has("admin", "accounts.vouchers") && has("admin", "accounts.post_voucher"));
check("role count unchanged", Object.keys(DEFAULT_ROLE_PERMISSIONS).length === 12);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
