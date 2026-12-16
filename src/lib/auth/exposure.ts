/**
 * Field-level exposure rules (QA 2026-12-14, P1): several list/detail
 * endpoints gated only on `jobs.view_directory` — held by almost every
 * role — and then shipped technician live location/phone, customer
 * phone/address/coordinates, job financials and product cost prices to
 * roles that never need them (Creator, cashier, purchasing, storekeeper,
 * technician). The gates stay broad enough for each role's real work
 * (assign pickers, job creation, stock queue); the SENSITIVE FIELDS are
 * stripped unless the actor holds the permission that represents the
 * need. Permission-based, so Settings → Roles overrides keep working:
 * granting the key grants the field, revoking it strips the field.
 */
import { actorHasPermission, type ErpActor } from "@/lib/auth/erpActor";

/**
 * Live technician position (lat/lng/ping) + phone: dispatch work only.
 * `dispatch.view_map` is the spec's "view technician location" right
 * (dispatcher + call_center); `dispatch.surveillance` is the stronger
 * tracking right (manager/admin/auditor). Supervisor-designation
 * technicians are handled by the caller via workshop identity, since
 * their ERP role is plain "technician".
 */
export function canSeeTechnicianLocation(actor: ErpActor): boolean {
  return (
    actorHasPermission(actor, "dispatch.surveillance") ||
    actorHasPermission(actor, "dispatch.view_map")
  );
}

/** Technician phone: dispatch (above) plus HR, who manage the roster. */
export function canSeeTechnicianPhone(actor: ErpActor): boolean {
  return canSeeTechnicianLocation(actor) || actorHasPermission(actor, "hrm.view_employees");
}

/**
 * Customer contact details (phone/address/coordinates): roles that talk
 * to or visit the customer, bill them, or create their jobs. Creator and
 * call_center/dispatcher create jobs; cashier/accountant bill and take
 * payment (jobs.view_financials / collect_payment); auditor reads all.
 * Storekeeper/purchasing/technician(web directory) get name-only.
 * A technician opening their OWN assigned job is handled by the caller
 * (they need the address to attend) — see jobs/[id].
 */
export function canSeeCustomerContact(actor: ErpActor): boolean {
  // H5 (deep audit 2026-12-16): jobs.create_customer alone (feedback,
  // salesman) no longer grants the whole customer directory's contact
  // details. Intake (create_job), dispatch, billing/financials and
  // collection roles keep detail-level contact; feedback reaches phone
  // numbers through its own scoped queue, salesman through POS.
  return (
    actorHasPermission(actor, "jobs.create_job") ||
    actorHasPermission(actor, "jobs.view_financials") ||
    actorHasPermission(actor, "jobs.collect_payment") ||
    actorHasPermission(actor, "dispatch.view_map")
  );
}

/**
 * Bulk-list variant: cashier/head_accounts (view_financials /
 * collect_payment) keep contact on a single customer/job they are
 * billing, but a one-request export of every customer's phone/address/
 * geo is intake/dispatch work only.
 */
export function canSeeCustomerContactBulk(actor: ErpActor): boolean {
  return (
    actorHasPermission(actor, "jobs.create_job") ||
    actorHasPermission(actor, "dispatch.view_map")
  );
}

/**
 * Proof-of-work photos (client-site images): auditor verification, the
 * money roles who finalize/collect against the job, and feedback staff
 * who discuss the finished work with the customer. A plain
 * view_directory role (storekeeper, purchasing, creator, dispatcher…)
 * does not get them (deep audit 2026-12-16, jobs J-06). An assigned
 * technician opening their OWN job is handled by the caller.
 */
export function canSeeJobProofPhotos(actor: ErpActor): boolean {
  return (
    actorHasPermission(actor, "jobs.verify") ||
    actorHasPermission(actor, "jobs.view_financials") ||
    actorHasPermission(actor, "jobs.finalize") ||
    actorHasPermission(actor, "jobs.feedback")
  );
}

/** Job money (invoice, discount, FOC amounts, billing summary). */
export function canSeeJobFinancials(actor: ErpActor): boolean {
  return actorHasPermission(actor, "jobs.view_financials");
}

/** Product cost price / stock value. */
export function canSeeCosts(actor: ErpActor): boolean {
  return (
    actorHasPermission(actor, "inventory.view_costs") ||
    actorHasPermission(actor, "procurement.costs.view")
  );
}

/**
 * Strip the never-ship employee fields from a full Employee row (or a
 * nested relation carrying one) before it leaves the API: credential
 * material, face template/embedding, salary/bank/CNIC, device/session
 * ids and live location. Several endpoints `include: { employee: true }`
 * / `assignedTechnician: true`, which shipped ALL of these — including
 * `mobilePasswordHash` — to any role passing a directory gate.
 * Returns a shallow copy; non-objects pass through.
 */
const EMPLOYEE_SECRET_FIELDS = [
  "mobilePasswordHash",
  "mobileSessionId",
  "mobileDeviceId",
  "mobileDeviceLabel",
  "faceEmbedding",
  "faceTemplateUrl",
  "salary",
  "monthlyIncomeTax",
  "eobiEmployeeShare",
  "eobiEmployerShare",
  "cnic",
  "bankName",
  "bankAccountTitle",
  "bankAccountNumber",
  "bankIban",
  "emergencyContactName",
  "emergencyContactPhone",
  "address",
  "lat",
  "lng",
  "lastPingAt",
  "lastPingAccuracy",
  "lastGoodFixAt",
  "failedLoginAttempts",
  "lockedUntil",
] as const;

export function stripEmployeeSecrets<T>(employee: T): T {
  if (!employee || typeof employee !== "object") return employee;
  const copy: Record<string, unknown> = { ...(employee as Record<string, unknown>) };
  for (const field of EMPLOYEE_SECRET_FIELDS) delete copy[field];
  return copy as T;
}

/**
 * Customer identity/tax/credit fields blanked, contact kept. CNIC,
 * NTN/STRN and credit terms are billing-office data: roles that may see
 * a customer's phone/address to visit or create jobs (creator,
 * call_center, dispatcher) must not receive them (deep audit
 * 2026-12-16, jobs J-06 — job detail shipped cnic + creditLimit to a
 * storekeeper). Callers with jobs.view_financials keep the full row.
 */
export function stripCustomerIdentity<T>(customer: T): T {
  if (!customer || typeof customer !== "object") return customer;
  return {
    ...(customer as Record<string, unknown>),
    cnic: null,
    ntnNumber: null,
    strnNumber: null,
    creditApproved: false,
    creditLimit: 0,
    creditTermsDays: 0,
  } as T;
}

/** Customer row with contact AND identity fields blanked (name/id kept). */
export function stripCustomerContact<T>(customer: T): T {
  if (!customer || typeof customer !== "object") return customer;
  return {
    ...(stripCustomerIdentity(customer) as Record<string, unknown>),
    phone: "",
    email: null,
    addressText: "",
    lat: null,
    lng: null,
  } as T;
}
