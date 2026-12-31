import { prisma } from "@/lib/prisma";
import { pktParts, pktStartOfDay, pktEndOfDay } from "@/lib/pktTime";
import { syncUserFromEmployee } from "@/lib/hr/userEmployeeLink";
import { AccountsPostingService } from "./AccountsPostingService";
import { AccountMappingService } from "./AccountMappingService";

// --- Employee validation + payload hygiene (deep audit 2026-12-16) ---
export const EMPLOYEE_ROLES = [
  "technician", "dispatcher", "storekeeper", "accountant", "call_center",
  "hr", "admin", "manager", "auditor", "purchasing", "cashier", "salesman",
  "feedback", "warehouse_head", "head_accounts", "creator", "supervisor",
  // Pass4-12 P3: project roles exist as logins but HR could not create
  // their employee records.
  "project_manager", "assistant_manager", "engineer", "draftsman", "sales_estimator",
] as const;
export const EMPLOYEE_STATUSES = ["Active", "Inactive", "On Leave", "Terminated", "Resigning"] as const;
export const EMPLOYMENT_TYPES = ["Full-time", "Part-time", "Contract", "Probation", "Intern"] as const;
export const PROBATION_STATUSES = ["Confirmed", "On Probation"] as const;

/** Fields that must never leave the API on an employee payload, any role. */
const EMPLOYEE_NEVER_SHIP = [
  "mobilePasswordHash", "faceEmbedding", "faceTemplateUrl", "mobileSessionId",
  "mobileDeviceId", "mobileDeviceLabel", "failedLoginAttempts", "lockedUntil",
  "lat", "lng", "lastPingAt", "lastPingAccuracy", "lastGoodFixAt",
] as const;
/** HR-record PII: only HR managers (or the employee themself) receive these. */
const EMPLOYEE_HR_ONLY = [
  "salary", "monthlyIncomeTax", "eobiEmployeeShare", "eobiEmployerShare",
  "cnic", "bankName", "bankAccountTitle", "bankAccountNumber", "bankIban",
  "emergencyContactName", "emergencyContactPhone", "address",
] as const;

export function stripEmployeePayload<T extends Record<string, any>>(emp: T, fullPii: boolean): T {
  if (!emp || typeof emp !== "object") return emp;
  const copy: Record<string, any> = { ...emp };
  for (const k of EMPLOYEE_NEVER_SHIP) delete copy[k];
  if (!fullPii) for (const k of EMPLOYEE_HR_ONLY) delete copy[k];
  return copy as T;
}

function cleanStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
}
function digitsOf(v: unknown): string {
  return cleanStr(v).replace(/\D/g, "");
}
function validateEmployeeFields(d: Record<string, any>, partial: boolean) {
  const has = (k: string) => d[k] !== undefined;
  if (!partial || has("name")) {
    if (typeof d.name !== "string" || !cleanStr(d.name)) throw new Error("Employee name is required.");
    if (cleanStr(d.name).length > 120) throw new Error("Employee name is too long.");
  }
  if (!partial || has("phone")) {
    const phone = cleanStr(d.phone);
    if (!phone) throw new Error("Employee phone is required.");
    const digs = digitsOf(phone);
    if (digs.length < 10 || digs.length > 15) throw new Error("Enter a valid phone number (10-15 digits).");
  }
  if (!partial || has("role")) {
    if (!(EMPLOYEE_ROLES as readonly string[]).includes(cleanStr(d.role).toLowerCase()))
      throw new Error(`Role must be one of: ${EMPLOYEE_ROLES.join(", ")}.`);
  }
  if (!partial || has("department")) {
    if (!cleanStr(d.department)) throw new Error("Department is required.");
  }
  if (has("email") && cleanStr(d.email) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanStr(d.email)))
    throw new Error("Enter a valid email address.");
  if (has("cnic") && cleanStr(d.cnic) && digitsOf(d.cnic).length !== 13)
    throw new Error("CNIC must be 13 digits.");
  if (has("emergencyContactPhone") && cleanStr(d.emergencyContactPhone)) {
    const digs = digitsOf(d.emergencyContactPhone);
    if (digs.length < 10 || digs.length > 15) throw new Error("Emergency contact phone must be 10-15 digits.");
  }
  for (const k of ["salary", "monthlyIncomeTax", "eobiEmployeeShare", "eobiEmployerShare"]) {
    // Pass4-12 P2: PATCH salary:null silently zeroed salary. Null/bool/
    // text money is a client bug, never a silent 0.
    if (has(k) && (d[k] === null || typeof d[k] === "boolean" || (typeof d[k] === "string" && d[k].trim() !== "" && !Number.isFinite(Number(d[k]))))) {
      throw new Error(`${k} must be a number. Send 0 explicitly to clear it.`);
    }
    if (has(k) && d[k] !== null && d[k] !== "") {
      const n = Number(d[k]);
      if (!Number.isFinite(n) || n < 0) throw new Error(`${k} cannot be negative.`);
      if (n > 100_000_000) throw new Error(`${k} looks too large — check the amount.`);
    }
  }
  if (has("status") && cleanStr(d.status)) {
    const norm = EMPLOYEE_STATUSES.find((x) => x.toLowerCase() === cleanStr(d.status).toLowerCase());
    if (!norm) throw new Error(`Status must be one of: ${EMPLOYEE_STATUSES.join(", ")}.`);
    d.status = norm;
  }
  if (has("employmentType") && cleanStr(d.employmentType) &&
      !(EMPLOYMENT_TYPES as readonly string[]).includes(cleanStr(d.employmentType)))
    throw new Error(`Employment type must be one of: ${EMPLOYMENT_TYPES.join(", ")}.`);
  if (has("probationStatus") && cleanStr(d.probationStatus) &&
      !(PROBATION_STATUSES as readonly string[]).includes(cleanStr(d.probationStatus)))
    throw new Error(`Probation status must be one of: ${PROBATION_STATUSES.join(", ")}.`);
}

/** Duplicate CNIC (block) / phone (block unless explicitly allowed). */
async function assertNoEmployeeDuplicates(
  data: Record<string, any>,
  excludeId: string | null,
  allowDuplicatePhone: boolean
) {
  const notSelf = excludeId ? { NOT: { id: excludeId } } : {};
  if (cleanStr(data.cnic)) {
    const key = digitsOf(data.cnic);
    const rows = await prisma.employee.findMany({
      where: { cnic: { not: null }, ...notSelf },
      select: { id: true, name: true, cnic: true },
    });
    const clash = rows.find((r) => digitsOf(r.cnic) === key);
    if (clash) throw new Error(`CNIC already registered to ${clash.name}. Duplicate CNICs are not allowed.`);
  }
  if (cleanStr(data.phone) && !allowDuplicatePhone) {
    const key = digitsOf(data.phone).slice(-10);
    const rows = await prisma.employee.findMany({
      where: { active: true, ...notSelf },
      select: { id: true, name: true, phone: true },
    });
    const clash = rows.find((r) => digitsOf(r.phone).slice(-10) === key && key.length === 10);
    if (clash)
      throw new Error(
        `Phone number already registered to ${clash.name}. If this is genuinely shared, resubmit with allowDuplicatePhone.`
      );
  }
}

/** Inclusive calendar-day count on PKT dates (time-of-day must not inflate). */
export function leaveDaysCount(start: Date, end: Date): number {
  const s = pktParts(start); const e = pktParts(end);
  const sDay = Date.UTC(s.year, s.month, s.day);
  const eDay = Date.UTC(e.year, e.month, e.day);
  return Math.max(1, Math.round((eDay - sDay) / 86400000) + 1);
}

export class HrmService {
  // ==========================================
  // 1. CORE HR: EMPLOYEES & ORG CHART
  // ==========================================

  static async listEmployees(filter?: {
    tab?: "all" | "technicians" | "office" | "on_leave";
    department?: string;
    search?: string;
    /** HR managers get the full HR record; accountant/auditor directory
     *  views are trimmed (no address/emergency/device/live location). */
    fullPii?: boolean;
  }) {
    const where: any = {};

    if (filter?.tab === "technicians") {
      where.role = "technician";
    } else if (filter?.tab === "office") {
      where.role = { not: "technician" };
    } else if (filter?.tab === "on_leave") {
      where.status = "On Leave";
    }

    if (filter?.department) {
      where.department = filter.department;
    }

    if (filter?.search) {
      // Pass4-12 P2: query was lowercased but Prisma contains is
      // case-sensitive on Postgres, so name search returned 0 rows.
      const q = filter.search.trim();
      const insensitive = { contains: q, mode: "insensitive" as const };
      where.OR = [
        { name: insensitive },
        { phone: { contains: q } },
        { email: insensitive },
        { designation: insensitive },
        { department: insensitive },
        { cnic: { contains: q } },
      ];
      // Pass5-04 P3: CNICs are stored formatted (99999-8888888-8) but the
      // old search stripped the query's dashes and contains-matched the
      // 13 digits against the dashed value — a full CNIC (the natural HR
      // input) found nobody. Match digit-normalised in code over the
      // small employee table (same pattern as the duplicate-CNIC check),
      // so full, dashed, and cross-dash fragments all find the person.
      const digits = q.replace(/\D/g, "");
      if (digits.length >= 4) {
        const cnicRows = await prisma.employee.findMany({
          where: { cnic: { not: null } },
          select: { id: true, cnic: true },
        });
        const ids = cnicRows
          .filter((r) => digitsOf(r.cnic).includes(digits))
          .map((r) => r.id);
        if (ids.length) where.OR.push({ id: { in: ids } });
      }
    }

    // Select whitelist: the full Employee row carries faceEmbedding (a
    // 512-float vector per person — ~81% of this payload in production:
    // 331 KB of 407 KB for 58 employees) plus credential material
    // (mobilePasswordHash, mobileSessionId) that no list consumer reads and
    // a directory endpoint should never ship. The single-employee record
    // (getEmployee) still returns the full row where enrolment needs it.
    const rows = await prisma.employee.findMany({
      where,
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        role: true,
        department: true,
        designation: true,
        employmentType: true,
        joinDate: true,
        salary: true,
        monthlyIncomeTax: true,
        eobiEmployeeShare: true,
        eobiEmployerShare: true,
        status: true,
        probationEndDate: true,
        probationStatus: true,
        cnic: true,
        emergencyContactName: true,
        emergencyContactPhone: true,
        address: true,
        bankName: true,
        bankAccountTitle: true,
        bankAccountNumber: true,
        bankIban: true,
        reportingManagerId: true,
        erpUserId: true,
        faceEnrolled: true,
        faceTemplateUrl: true,
        faceEnrolledAt: true,
        faceEnrollmentCount: true,
        allowFaceReenrollment: true,
        active: true,
        mobileLoginActive: true,
        appAccessMain: true,
        appAccessBikes: true,
        appAccessHvac: true,
        mobileSessionApp: true,
        mobileUsername: true,
        mobilePasswordSetAt: true,
        failedLoginAttempts: true,
        lockedUntil: true,
        mobileDeviceId: true,
        mobileDeviceLabel: true,
        mobileSessionStartedAt: true,
        lastMobileSessionAt: true,
        lat: true,
        lng: true,
        lastPingAt: true,
        createdAt: true,
        reportingManager: {
          select: { id: true, name: true, designation: true, role: true },
        },
        leaveBalances: {
          include: { leaveType: true },
        },
      },
      orderBy: { name: "asc" },
    });
    // Pass4-12 P1: the list shipped salary/CNIC/bank/IBAN/tax to
    // manager/accountant/auditor while detail masked them. Same rule
    // as detail now: HR managers (fullPii) only.
    return rows.map((r: any) => {
      const copy = stripEmployeePayload(r, Boolean(filter?.fullPii));
      if (!filter?.fullPii) {
        for (const k of ["address", "emergencyContactName", "emergencyContactPhone",
          "mobileSessionApp", "mobileSessionStartedAt", "lastMobileSessionAt",
          "mobilePasswordSetAt", "faceEnrolledAt", "faceEnrollmentCount", "allowFaceReenrollment"])
          delete (copy as any)[k];
      }
      return copy;
    });
  }

  static async getEmployee(id: string, opts?: { fullPii?: boolean }) {
    const employee = await prisma.employee.findUnique({
      where: { id },
      include: {
        reportingManager: {
          select: { id: true, name: true, designation: true, role: true, phone: true, email: true },
        },
        directReports: {
          select: { id: true, name: true, designation: true, department: true, status: true },
        },
        leaveBalances: {
          include: { leaveType: true },
        },
        leaveRequests: {
          include: { leaveType: true },
          orderBy: { createdAt: "desc" },
          take: 10,
        },
        assetAssignments: {
          include: { asset: true },
          orderBy: { assignedAt: "desc" },
        },
        payslips: {
          include: { payrollRun: true },
          orderBy: { createdAt: "desc" },
          take: 12,
        },
        onboardingChecklists: {
          orderBy: { createdAt: "asc" },
        },
        offboardingChecklists: {
          orderBy: { createdAt: "asc" },
        },
        exitInterview: true,
        erpUser: {
          select: { id: true, username: true, role: true, status: true, email: true, lastLoginAt: true },
        },
        finalSettlements: {
          orderBy: { createdAt: "desc" },
        },
        grievanceTickets: {
          orderBy: { createdAt: "desc" },
          take: 5,
        },
      },
    });

    if (!employee) return null;
    // Face embedding/session/device/location never ship; salary/CNIC/bank/
    // address/emergency only for HR managers or the employee themself.
    return stripEmployeePayload(employee as any, Boolean(opts?.fullPii));
  }

  static async createEmployee(data: {
    name: string;
    phone: string;
    email?: string;
    role: string;
    department: string;
    designation?: string;
    employmentType?: string;
    salary?: number;
    reportingManagerId?: string;
    probationEndDate?: Date | string;
    cnic?: string;
    emergencyContactName?: string;
    emergencyContactPhone?: string;
    address?: string;
    bankName?: string;
    bankAccountTitle?: string;
    bankAccountNumber?: string;
    bankIban?: string;
    joinDate?: Date | string;
    monthlyIncomeTax?: number;
    eobiEmployeeShare?: number;
    eobiEmployerShare?: number;
    status?: string;
    allowDuplicatePhone?: boolean;
  }) {
    validateEmployeeFields(data as any, false);
    await assertNoEmployeeDuplicates(data as any, null, Boolean(data.allowDuplicatePhone));
    if (data.reportingManagerId) {
      const mgr = await prisma.employee.findUnique({
        where: { id: data.reportingManagerId },
        select: { id: true, active: true },
      });
      if (!mgr) throw new Error("The selected reporting manager was not found.");
      if (!mgr.active) throw new Error("The selected reporting manager is inactive.");
    }
    const joinDate = data.joinDate ? new Date(data.joinDate) : null;
    if (joinDate && isNaN(joinDate.getTime())) throw new Error("Join date is invalid.");
    if (joinDate && joinDate.getTime() > Date.now() + 86400000) throw new Error("Join date cannot be in the future.");
    const employee = await prisma.employee.create({
      data: {
        name: cleanStr(data.name),
        phone: cleanStr(data.phone),
        email: cleanStr(data.email) || null,
        role: cleanStr(data.role).toLowerCase(),
        department: cleanStr(data.department),
        designation: cleanStr(data.designation) || cleanStr(data.role),
        employmentType: data.employmentType || "Full-time",
        salary: Math.max(0, Number(data.salary) || 0),
        monthlyIncomeTax: Math.max(0, Number(data.monthlyIncomeTax) || 0),
        eobiEmployeeShare: Math.max(0, Number(data.eobiEmployeeShare) || 0),
        eobiEmployerShare: Math.max(0, Number(data.eobiEmployerShare) || 0),
        ...(joinDate ? { joinDate } : {}),
        reportingManagerId: data.reportingManagerId || null,
        status: "Active",
        probationStatus: data.probationEndDate ? "On Probation" : "Confirmed",
        probationEndDate: data.probationEndDate ? new Date(data.probationEndDate) : null,
        cnic: data.cnic || null,
        emergencyContactName: data.emergencyContactName || null,
        emergencyContactPhone: data.emergencyContactPhone || null,
        address: data.address || null,
        bankName: data.bankName || null,
        bankAccountTitle: data.bankAccountTitle || null,
        bankAccountNumber: data.bankAccountNumber || null,
        bankIban: data.bankIban || null,
      },
    });

    // Auto-seed default leave balances
    await this.initEmployeeLeaveBalances(employee.id);

    return stripEmployeePayload(employee as any, true);
  }

  static async updateEmployee(id: string, data: any) {
    validateEmployeeFields(data, true);
    const existing = await prisma.employee.findUnique({
      where: { id },
      select: { id: true, phone: true, cnic: true },
    });
    if (!existing) throw new Error("Employee not found.");
    // Duplicate checks only when the identity fields actually change, so
    // legacy duplicate rows do not block unrelated edits.
    const dupCheck: Record<string, any> = {};
    if (data.cnic !== undefined && digitsOf(data.cnic) !== digitsOf(existing.cnic)) dupCheck.cnic = data.cnic;
    if (data.phone !== undefined && digitsOf(data.phone) !== digitsOf(existing.phone)) dupCheck.phone = data.phone;
    if (Object.keys(dupCheck).length)
      await assertNoEmployeeDuplicates(dupCheck, id, Boolean(data.allowDuplicatePhone));
    const {
      name,
      phone,
      email,
      role,
      department,
      designation,
      employmentType,
      salary,
      monthlyIncomeTax,
      eobiEmployeeShare,
      eobiEmployerShare,
      reportingManagerId,
      status,
      probationStatus,
      probationEndDate,
      cnic,
      emergencyContactName,
      emergencyContactPhone,
      address,
      bankName,
      bankAccountTitle,
      bankAccountNumber,
      bankIban,
    } = data;

    const updatePayload: any = {};
    if (name !== undefined) updatePayload.name = cleanStr(name);
    if (phone !== undefined) updatePayload.phone = cleanStr(phone);
    if (email !== undefined) updatePayload.email = cleanStr(email) || null;
    if (role !== undefined) updatePayload.role = cleanStr(role).toLowerCase();
    if (department !== undefined) updatePayload.department = cleanStr(department);
    if (designation !== undefined) updatePayload.designation = designation;
    if (employmentType !== undefined) updatePayload.employmentType = employmentType;
    if (salary !== undefined) updatePayload.salary = Math.max(0, Number(salary) || 0);
    if (data.joinDate !== undefined) {
      const jd = data.joinDate ? new Date(data.joinDate) : null;
      if (jd && isNaN(jd.getTime())) throw new Error("Join date is invalid.");
      if (jd && jd.getTime() > Date.now() + 86400000) throw new Error("Join date cannot be in the future.");
      if (jd) updatePayload.joinDate = jd;
    }
    // Payroll statutory deductions (WHT Sec 149, EOBI / PESSI) used by every payroll run.
    if (monthlyIncomeTax !== undefined) updatePayload.monthlyIncomeTax = Math.max(0, Number(monthlyIncomeTax) || 0);
    if (eobiEmployeeShare !== undefined) updatePayload.eobiEmployeeShare = Math.max(0, Number(eobiEmployeeShare) || 0);
    if (eobiEmployerShare !== undefined) updatePayload.eobiEmployerShare = Math.max(0, Number(eobiEmployerShare) || 0);
    if (reportingManagerId !== undefined) updatePayload.reportingManagerId = reportingManagerId || null;
    if (status !== undefined) updatePayload.status = status;
    if (probationStatus !== undefined) updatePayload.probationStatus = probationStatus;
    if (probationEndDate !== undefined) {
      updatePayload.probationEndDate = probationEndDate ? new Date(probationEndDate) : null;
    }
    if (cnic !== undefined) updatePayload.cnic = cnic;
    if (emergencyContactName !== undefined) updatePayload.emergencyContactName = emergencyContactName;
    if (emergencyContactPhone !== undefined) updatePayload.emergencyContactPhone = emergencyContactPhone;
    if (address !== undefined) updatePayload.address = address;
    if (bankName !== undefined) updatePayload.bankName = bankName;
    if (bankAccountTitle !== undefined) updatePayload.bankAccountTitle = bankAccountTitle;
    if (bankAccountNumber !== undefined) updatePayload.bankAccountNumber = bankAccountNumber;
    if (bankIban !== undefined) updatePayload.bankIban = bankIban;
    if (data.active !== undefined) updatePayload.active = Boolean(data.active);
    if (status !== undefined) {
      // Pass4-12 P2: status Terminated + active:true was stored as-is,
      // keeping a terminated employee in payroll/attendance. Status wins.
      const s = String(status).toLowerCase();
      if (s === "inactive" || s === "terminated") updatePayload.active = false;
      else if (s === "active" && updatePayload.active === undefined) updatePayload.active = true;
    }
    if (updatePayload.reportingManagerId) {
      if (updatePayload.reportingManagerId === id) throw new Error("An employee cannot report to themselves.");
      // Walk up the chain to block reporting loops.
      let cursor: string | null = updatePayload.reportingManagerId;
      for (let i = 0; cursor && i < 50; i++) {
        const mgr: { id: string; reportingManagerId: string | null } | null = await prisma.employee.findUnique({ where: { id: cursor }, select: { id: true, reportingManagerId: true } });
        if (!mgr) throw new Error("The selected reporting manager was not found.");
        if (mgr.reportingManagerId === id) throw new Error("That reporting manager already reports to this employee (circular chain).");
        cursor = mgr.reportingManagerId;
      }
    }

    // Update the employee and its linked ERP login together (name/email/phone/active status).
    const updated = await prisma.$transaction(async (tx) => {
      const emp = await tx.employee.update({ where: { id }, data: updatePayload });
      await syncUserFromEmployee(tx, emp);
      return emp;
    });
    return stripEmployeePayload(updated as any, true);
  }

  static async getOrgHierarchy() {
    const employees = await prisma.employee.findMany({
      where: { active: true },
      select: {
        id: true,
        name: true,
        role: true,
        department: true,
        designation: true,
        status: true,
        reportingManagerId: true,
      },
    });

    const empMap = new Map<string, any>();
    employees.forEach((emp: any) => empMap.set(emp.id, { ...emp, directReports: [] }));

    const roots: any[] = [];

    employees.forEach((emp: any) => {
      const node = empMap.get(emp.id);
      if (emp.reportingManagerId && empMap.has(emp.reportingManagerId)) {
        empMap.get(emp.reportingManagerId).directReports.push(node);
      } else {
        roots.push(node);
      }
    });

    return roots;
  }

  // ==========================================
  // 2. LEAVE MANAGEMENT
  // ==========================================

  static async initEmployeeLeaveBalances(employeeId: string) {
    const leaveTypes = await prisma.leaveType.findMany();

    for (const lt of leaveTypes) {
      const existing = await prisma.leaveBalance.findFirst({
        where: { employeeId, leaveTypeId: lt.id },
      });
      if (!existing) {
        await prisma.leaveBalance.create({
          data: {
            employeeId,
            leaveTypeId: lt.id,
            accrued: lt.maxDays,
            taken: 0,
            balance: lt.maxDays,
          },
        });
      }
    }
  }

  static async listLeaveRequests(filter?: {
    employeeId?: string;
    status?: string;
    reportingManagerId?: string;
  }) {
    const where: any = {};
    if (filter?.employeeId) where.employeeId = filter.employeeId;
    if (filter?.status) where.status = filter.status;
    if (filter?.reportingManagerId) {
      where.employee = { reportingManagerId: filter.reportingManagerId };
    }

    const requests = await prisma.leaveRequest.findMany({
      where,
      include: {
        employee: {
          select: {
            id: true,
            name: true,
            designation: true,
            department: true,
            role: true,
            reportingManagerId: true,
            reportingManager: {
              select: { id: true, name: true, designation: true, role: true, department: true },
            },
          },
        },
        leaveType: true,
      },
      orderBy: { createdAt: "desc" },
    });
    // Pass5 fix-C: flag over-entitlement (unpaid) days on listed approved
    // leave too, not only in the hr_add response. Attribution is
    // chronological per employee+type against accrued entitlement, so
    // only the request(s) that pushed taken past accrued carry the flag.
    const approved = requests.filter((r: any) => r.status === "Approved");
    if (!approved.length) return requests.map((r: any) => ({ ...r, unpaidDays: 0, overEntitlementDays: 0 }));
    const employeeIds = [...new Set(approved.map((r: any) => r.employeeId))];
    const [balances, history] = await Promise.all([
      prisma.leaveBalance.findMany({ where: { employeeId: { in: employeeIds } }, select: { employeeId: true, leaveTypeId: true, accrued: true } }),
      prisma.leaveRequest.findMany({
        where: { employeeId: { in: employeeIds }, status: "Approved" },
        select: { id: true, employeeId: true, leaveTypeId: true, daysCount: true },
        orderBy: { createdAt: "asc" },
      }),
    ]);
    const accruedByPair = new Map(balances.map((b: any) => [`${b.employeeId}:${b.leaveTypeId}`, b.accrued]));
    const takenByPair = new Map<string, number>();
    const unpaidById = new Map<string, number>();
    for (const h of history as any[]) {
      const pair = `${h.employeeId}:${h.leaveTypeId}`;
      const accrued = accruedByPair.get(pair);
      const before = takenByPair.get(pair) || 0;
      const after = before + (h.daysCount || 0);
      takenByPair.set(pair, after);
      if (accrued !== undefined) {
        unpaidById.set(h.id, Math.max(0, after - accrued) - Math.max(0, before - accrued));
      }
    }
    return requests.map((r: any) => {
      const unpaidDays = unpaidById.get(r.id) || 0;
      return { ...r, unpaidDays, overEntitlementDays: unpaidDays };
    });
  }

  static async requestLeave(data: {
    employeeId: string;
    leaveTypeId: string;
    startDate: string;
    endDate: string;
    reason: string;
  }) {
    const start = new Date(data.startDate);
    const end = new Date(data.endDate);

    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new Error("Invalid start or end date.");
    }
    if (end < start) {
      throw new Error("Leave end date cannot be before start date.");
    }

    if (!cleanStr(data.reason)) throw new Error("A reason is required.");
    // Self-service requests are for upcoming leave; HR records past
    // leave via hr_add. Compare PKT calendar days.
    const startParts = pktParts(start); const todayParts = pktParts();
    if (Date.UTC(startParts.year, startParts.month, startParts.day) < Date.UTC(todayParts.year, todayParts.month, todayParts.day)) {
      throw new Error("Leave start date cannot be in the past. Ask HR to record leave already taken.");
    }
    const daysCount = leaveDaysCount(start, end);
    await this.initEmployeeLeaveBalances(data.employeeId);

    // Balance check + overlap check + create in ONE transaction with the
    // balance row locked, so parallel submissions cannot overdraw or
    // double-book the same dates (deep audit 2026-12-16).
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "LeaveBalance" WHERE "employeeId" = ${data.employeeId} AND "leaveTypeId" = ${data.leaveTypeId} FOR UPDATE`;
      const overlap = await tx.leaveRequest.findFirst({
        where: {
          employeeId: data.employeeId,
          status: { in: ["Pending", "Approved"] },
          startDate: { lte: end },
          endDate: { gte: start },
        },
        select: { id: true, status: true },
      });
      if (overlap)
        throw new Error(`Leave overlaps an existing ${overlap.status.toLowerCase()} leave request for these dates.`);
      const balanceRecord = await tx.leaveBalance.findFirst({
        where: { employeeId: data.employeeId, leaveTypeId: data.leaveTypeId },
      });
      const pendingRequests = await tx.leaveRequest.findMany({
        where: { employeeId: data.employeeId, leaveTypeId: data.leaveTypeId, status: "Pending" },
        select: { daysCount: true },
      });
      const pendingDays = pendingRequests.reduce((sum, r) => sum + (r.daysCount || 0), 0);
      const availableBalance = Math.max(0, (balanceRecord?.balance || 0) - pendingDays);
      if (daysCount > availableBalance) {
        throw new Error(
          `Insufficient leave balance. Total entitlement: ${balanceRecord?.balance || 0} days (${pendingDays} days pending approval), Available: ${availableBalance} days, Requested: ${daysCount} days.`
        );
      }
      return tx.leaveRequest.create({
        data: {
          employeeId: data.employeeId,
          leaveTypeId: data.leaveTypeId,
          startDate: start,
          endDate: end,
          daysCount,
          reason: cleanStr(data.reason),
          status: "Pending",
        },
        include: { leaveType: true, employee: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } },
      });
    });
  }

  /**
   * Approve a pending leave request. One transaction; the Pending -> Approved flip is a
   * conditional update, so two concurrent approvals cannot deduct the balance twice.
   */
  static async approveLeave(requestId: string, approverName: string) {
    return prisma.$transaction(async (tx) => {
      const req = await tx.leaveRequest.findUnique({ where: { id: requestId } });
      if (!req) throw new Error("Leave request not found");
      if (req.status !== "Pending") throw new Error(`Request is already ${req.status}`);

      const claimed = await tx.leaveRequest.updateMany({
        where: { id: requestId, status: "Pending" },
        data: { status: "Approved", approvedBy: approverName, approvedAt: new Date() },
      });
      if (claimed.count !== 1) throw new Error("Request was already processed by someone else. Refresh.");

      const balance = await tx.leaveBalance.findFirst({
        where: { employeeId: req.employeeId, leaveTypeId: req.leaveTypeId },
      });
      if (balance) {
        const newTaken = balance.taken + req.daysCount;
        await tx.leaveBalance.update({
          where: { id: balance.id },
          // Keep balance = accrued - taken exact (may go negative for
          // HR-recorded over-entitlement leave instead of silently
          // clamping and breaking the invariant).
          data: { taken: newTaken, balance: balance.accrued - newTaken },
        });
      }

      const now = new Date();
      if (now >= req.startDate && now <= req.endDate) {
        await tx.employee.update({ where: { id: req.employeeId }, data: { status: "On Leave" } });
      }

      return tx.leaveRequest.findUniqueOrThrow({
        where: { id: requestId },
        include: { leaveType: true, employee: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } },
      });
    });
  }

  /**
   * HR adds leave directly for an employee (client ask 2026-12-10: "if any
   * person on leave how I can add manually"). With approved=true the leave
   * is created already Approved and the balance is deducted exactly like
   * the approve path; with approved=false it lands as a Pending request.
   * Unlike the self-service request path, the balance cap does not block
   * HR entry (HR may be recording leave already taken, incl. unpaid) —
   * the balance still deducts and clamps at 0, same as approveLeave.
   */
  static async hrAddLeave(data: {
    employeeId: string;
    leaveTypeId: string;
    startDate: string;
    endDate: string;
    reason: string;
    approved: boolean;
    actorName: string;
  }) {
    const start = new Date(data.startDate);
    const end = new Date(data.endDate);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new Error("Invalid start or end date.");
    }
    if (end < start) {
      throw new Error("Leave end date cannot be before start date.");
    }
    if (!data.reason?.trim()) {
      throw new Error("A reason is required.");
    }
    const employee = await prisma.employee.findUnique({
      where: { id: data.employeeId },
      select: { id: true },
    });
    if (!employee) throw new Error("Employee not found.");
    const leaveType = await prisma.leaveType.findUnique({
      where: { id: data.leaveTypeId },
      select: { id: true },
    });
    if (!leaveType) throw new Error("Leave type not found.");

    const daysCount = leaveDaysCount(start, end);

    return prisma.$transaction(async (tx) => {
      const overlap = await tx.leaveRequest.findFirst({
        where: {
          employeeId: data.employeeId,
          status: { in: ["Pending", "Approved"] },
          startDate: { lte: end },
          endDate: { gte: start },
        },
        select: { id: true, status: true },
      });
      if (overlap)
        throw new Error(`Leave overlaps an existing ${overlap.status.toLowerCase()} leave request for these dates.`);
      const created = await tx.leaveRequest.create({
        data: {
          employeeId: data.employeeId,
          leaveTypeId: data.leaveTypeId,
          startDate: start,
          endDate: end,
          daysCount,
          reason: data.reason.trim(),
          status: data.approved ? "Approved" : "Pending",
          approvedBy: data.approved ? `${data.actorName} (HR Admin)` : null,
          approvedAt: data.approved ? new Date() : null,
        },
        include: { leaveType: true, employee: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } },
      });

      // Over-entitlement flag (pass5-04 P3): HR entry stays unblocked
      // (recording leave already taken, incl. unpaid, is the point), but
      // the days beyond entitlement are now named in the response
      // instead of silently driving the balance negative.
      let unpaidDays = 0;
      let balanceAfter: number | null = null;
      if (data.approved) {
        let balance = await tx.leaveBalance.findFirst({
          where: { employeeId: data.employeeId, leaveTypeId: data.leaveTypeId },
        });
        if (!balance) {
          await this.initEmployeeLeaveBalances(data.employeeId);
          balance = await tx.leaveBalance.findFirst({
            where: { employeeId: data.employeeId, leaveTypeId: data.leaveTypeId },
          });
        }
        if (balance) {
          const newTaken = balance.taken + daysCount;
          balanceAfter = balance.accrued - newTaken;
          unpaidDays = Math.max(0, newTaken - balance.accrued) - Math.max(0, balance.taken - balance.accrued);
          await tx.leaveBalance.update({
            where: { id: balance.id },
            data: { taken: newTaken, balance: balanceAfter },
          });
        }
        const now = new Date();
        if (now >= start && now <= end) {
          await tx.employee.update({
            where: { id: data.employeeId },
            data: { status: "On Leave" },
          });
        }
      }

      return { ...created, unpaidDays, overEntitlementDays: unpaidDays, balanceAfter };
    });
  }

  static async rejectLeave(requestId: string, approverName: string, reason?: string) {
    const claimed = await prisma.leaveRequest.updateMany({
      where: { id: requestId, status: "Pending" },
      data: {
        status: "Rejected",
        approvedBy: approverName,
        approvedAt: new Date(),
        ...(reason ? { reason: `[Rejected: ${reason}]` } : {}),
      },
    });
    if (claimed.count !== 1) throw new Error("Only pending leave requests can be rejected.");
    return prisma.leaveRequest.findUniqueOrThrow({
      where: { id: requestId },
      include: { leaveType: true, employee: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } },
    });
  }

  /** Employees whose approved leave has ended go back to Active. Called
   *  from the leave list + directory reads (no cron in this stack). */
  static async revertExpiredOnLeave() {
    const now = new Date();
    const stale = await prisma.employee.findMany({
      where: { status: "On Leave", active: true },
      select: { id: true },
    });
    for (const emp of stale) {
      const current = await prisma.leaveRequest.findFirst({
        where: { employeeId: emp.id, status: "Approved", startDate: { lte: now }, endDate: { gte: now } },
        select: { id: true },
      });
      if (!current)
        await prisma.employee.update({ where: { id: emp.id }, data: { status: "Active" } });
    }
  }

  static async getCompanyHolidays() {
    return prisma.companyHoliday.findMany({
      orderBy: { date: "asc" },
    });
  }

  // ==========================================
  // 3. ASSET MANAGEMENT
  // ==========================================

  static async listAssets(filter?: {
    status?: "All" | "Assigned" | "In Storage" | "Under Repair";
    category?: string;
    search?: string;
  }) {
    const where: any = {};
    if (filter?.status && filter.status !== "All") {
      where.status = filter.status;
    }
    if (filter?.category) {
      where.category = filter.category;
    }
    if (filter?.search) {
      const q = filter.search;
      where.OR = [
        { tag: { contains: q, mode: "insensitive" } },
        { name: { contains: q, mode: "insensitive" } },
        { category: { contains: q, mode: "insensitive" } },
      ];
    }

    const assets = await prisma.asset.findMany({
      where,
      include: {
        assignments: {
          include: {
            employee: {
              select: { id: true, name: true, designation: true, department: true },
            },
          },
          orderBy: { assignedAt: "desc" },
          take: 1,
        },
      },
      orderBy: { tag: "asc" },
    });

    return assets;
  }

  static async createAsset(data: {
    tag: string;
    name: string;
    category: string;
    purchaseDate?: string;
    registrationNo?: string;
  }) {
    const tag = cleanStr(data.tag);
    const name = cleanStr(data.name);
    const category = cleanStr(data.category);
    if (!tag || !name || !category) throw new Error("Asset tag, name and category are required.");
    const registrationNo = cleanStr(data.registrationNo)
      ? cleanStr(data.registrationNo).toUpperCase().replace(/\s+/g, " ")
      : null;
    const tagClash = await prisma.asset.findFirst({ where: { tag }, select: { id: true } });
    if (tagClash) throw new Error(`An asset with tag ${tag} already exists.`);
    if (registrationNo) {
      const plateClash = await prisma.asset.findFirst({
        where: { registrationNo },
        select: { id: true, tag: true },
      });
      if (plateClash) throw new Error(`Registration ${registrationNo} is already on asset ${plateClash.tag}.`);
    }
    const purchaseDate = data.purchaseDate ? new Date(data.purchaseDate) : new Date();
    if (isNaN(purchaseDate.getTime())) throw new Error("Purchase date is invalid.");
    return await prisma.asset.create({
      data: { tag, name, category, status: "In Storage", registrationNo, purchaseDate },
    });
  }

  static async assignAsset(data: {
    assetId: string;
    employeeId: string;
    conditionNotes?: string;
    assignedBy: string;
  }) {
    // Atomic assign (deep audit 2026-12-16): validate employee + asset
    // state, close old, create new and flip status in one transaction.
    return prisma.$transaction(async (tx) => {
      const asset = await tx.asset.findUnique({ where: { id: data.assetId } });
      if (!asset) throw new Error("Asset not found");
      if (asset.status === "Under Repair")
        throw new Error("This asset is Under Repair and cannot be assigned.");
      const employee = await tx.employee.findUnique({
        where: { id: data.employeeId },
        select: { id: true, active: true },
      });
      if (!employee) throw new Error("Employee not found");
      if (!employee.active) throw new Error("Cannot assign an asset to an inactive employee.");
      // Custody chain (module 08 / G7): never silently auto-return the
      // previous holder's open assignment — tool-crib checkout and project
      // custody both block instead, and HR assign was the odd path out,
      // erasing who last held the asset without a confirmed return. The
      // asset must be returned first, then assigned. (A register row left
      // "Assigned" with NO open assignment — e.g. a project lost verdict —
      // may be re-assigned here, which repairs the register.)
      const openAssignment = await tx.assetAssignment.findFirst({
        where: { assetId: data.assetId, returnedAt: null },
        include: { employee: { select: { name: true } } },
      });
      if (openAssignment) {
        throw new Error(
          `Asset ${asset.tag} is still assigned to ${openAssignment.employee?.name || "another employee"}. ` +
            `Record its return first, then assign it — assignments are never auto-closed.`
        );
      }
      await tx.assetAssignment.create({
        data: {
          assetId: data.assetId,
          employeeId: data.employeeId,
          conditionNotes: data.conditionNotes || "Issued in working condition",
          assignedBy: data.assignedBy,
        },
      });
      return tx.asset.update({
        where: { id: data.assetId },
        data: { status: "Assigned", currentEmployeeId: data.employeeId },
        include: {
          assignments: {
            include: { employee: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } },
            take: 1,
            orderBy: { assignedAt: "desc" },
          },
        },
      });
    });
  }

  static async returnAsset(data: {
    assetId: string;
    conditionNotes?: string;
  }) {
    return prisma.$transaction(async (tx) => {
      const open = await tx.assetAssignment.findFirst({
        where: { assetId: data.assetId, returnedAt: null },
      });
      if (!open) {
        // Register inconsistency escape (module 08 / G7): a project
        // custody "lost" verdict (or legacy data) can leave the register
        // "Assigned" to a holder with no open assignment — returnAsset
        // used to refuse, leaving no way to clear the register. Allow an
        // explicit, note-mandatory reset to In Storage for that row only.
        const asset = await tx.asset.findUnique({ where: { id: data.assetId } });
        if (!asset) throw new Error("Asset not found");
        if (asset.status === "Assigned" || asset.currentEmployeeId) {
          if (!String(data.conditionNotes || "").trim()) {
            throw new Error(
              `Asset ${asset.tag} shows Assigned with no open assignment (lost/inconsistent register). ` +
                `Add a condition note explaining the reset to return it to storage.`
            );
          }
          return tx.asset.update({
            where: { id: data.assetId },
            data: { status: "In Storage", currentEmployeeId: null },
          });
        }
        throw new Error("This asset is not currently assigned.");
      }
      await tx.assetAssignment.update({
        where: { id: open.id },
        data: {
          returnedAt: new Date(),
          // Append the return note; never overwrite the issue condition.
          conditionNotes: `${open.conditionNotes || ""} [Return condition: ${data.conditionNotes || "Returned in good condition"}]`.trim(),
        },
      });
      return tx.asset.update({
        where: { id: data.assetId },
        data: { status: "In Storage", currentEmployeeId: null },
      });
    });
  }

  // ==========================================
  // 4. ONBOARDING & OFFBOARDING
  // ==========================================

  static async seedOnboardingChecklist(employeeId: string) {
    const items = [
      { item: "National ID / Passport / Visa Copies Collected", owner: "HR Operations" },
      { item: "Work Email & ERP User Account Provisioned", owner: "IT Support" },
      { item: "Company ID Badge & Access Card Issued", owner: "Facilities" },
      { item: "PPE & Standard Toolset Issued & Acknowledged", owner: "Warehouse Store" },
      { item: "Company Policy & Health & Safety Induction Completed", owner: "HR Director" },
    ];

    for (const it of items) {
      const existing = await prisma.onboardingChecklist.findFirst({
        where: { employeeId, item: it.item },
      });
      if (!existing) {
        await prisma.onboardingChecklist.create({
          data: {
            employeeId,
            item: it.item,
            owner: it.owner,
            isDone: false,
          },
        });
      }
    }
  }

  static async seedOffboardingChecklist(employeeId: string) {
    const items = [
      { item: "Return all assigned company tools & equipment to Store", owner: "Warehouse Storekeeper" },
      { item: "Return company vehicle & fuel card (if applicable)", owner: "Fleet Coordinator" },
      { item: "Revoke ERP, email, and facility access permissions", owner: "IT Administrator" },
      { item: "Conduct Exit Interview Form & Feedback Submission", owner: "HR Manager" },
      { item: "Calculate & Post Final Settlement via Accounts Engine", owner: "Finance & Accounts" },
    ];

    for (const it of items) {
      const existing = await prisma.offboardingChecklist.findFirst({
        where: { employeeId, item: it.item },
      });
      if (!existing) {
        await prisma.offboardingChecklist.create({
          data: {
            employeeId,
            item: it.item,
            owner: it.owner,
            isDone: false,
          },
        });
      }
    }
  }

  static async toggleChecklistItem(type: "onboarding" | "offboarding", itemId: string, isDone: boolean) {
    if (type === "onboarding") {
      return await prisma.onboardingChecklist.update({
        where: { id: itemId },
        data: {
          isDone,
          completedAt: isDone ? new Date() : null,
        },
      });
    } else {
      return await prisma.offboardingChecklist.update({
        where: { id: itemId },
        data: {
          isDone,
          completedAt: isDone ? new Date() : null,
        },
      });
    }
  }

  static async recordExitInterview(data: {
    employeeId: string;
    reason: string;
    feedback: string;
    rehireEligible: boolean;
  }) {
    return await prisma.exitInterview.upsert({
      where: { employeeId: data.employeeId },
      update: {
        reason: data.reason,
        feedback: data.feedback,
        rehireEligible: data.rehireEligible,
        completedAt: new Date(),
      },
      create: {
        employeeId: data.employeeId,
        reason: data.reason,
        feedback: data.feedback,
        rehireEligible: data.rehireEligible,
      },
    });
  }

  static async calculateAndPostFinalSettlement(data: {
    employeeId: string;
    proRatedSalary: number;
    leaveEncashmentDays: number;
    dailyRate: number;
    advanceDeduction: number;
    expenseAdjustment?: number;
    disbursingAccountCode?: string; // 11101 cash or 11103 bank
    settledBy: string;
  }) {
    const employee = await prisma.employee.findUnique({
      where: { id: data.employeeId },
    });
    if (!employee) throw new Error("Employee not found");

    const leaveEncashmentAmount = data.leaveEncashmentDays * data.dailyRate;
    const grossAmount = data.proRatedSalary + leaveEncashmentAmount;
    const deductions = data.advanceDeduction;
    const netAmount = Math.max(0, grossAmount - deductions + (data.expenseAdjustment || 0));

    // Get accounts via central AccountMappingService. Technician pay is cost of sales (52104),
    // office staff pay is admin payroll (61101).
    const salaryExpenseAcc = await AccountMappingService.resolveAccount({
      transactionType:
        (employee.role || "").toLowerCase() === "technician" ? "payroll_technician_wages_expense" : "payroll_salaries_expense",
    });
    const disbursingAcc = data.disbursingAccountCode
      ? await AccountsPostingService.getCashBankAccountByCode(data.disbursingAccountCode)
      : await AccountMappingService.resolveAccount({
          transactionType: "payroll_net_disbursing",
        });
    const advanceAcc = await AccountMappingService.resolveAccount({
      transactionType: "payroll_advance_deduction",
    });

    const lines: any[] = [];

    // Debit Gross Salary & Exit Settlement Cost
    lines.push({
      accountId: salaryExpenseAcc.id,
      debit: grossAmount,
      credit: 0,
    });

    // Debit Expense Claims / Reimbursements if any
    const expAdj = data.expenseAdjustment || 0;
    if (expAdj > 0) {
      // Carried-forward claims were already expensed at hisaab (Dr category / Cr 2100), so paying
      // them out here must clear the 2100 Technician Settlement Payable liability, not expense again.
      const claimsAcc = await AccountMappingService.resolveAccount({
        transactionType: "tech_expense_settlement_payable",
      });

      lines.push({
        accountId: claimsAcc.id,
        debit: expAdj,
        credit: 0,
        partyType: "technician",
        partyId: employee.id,
      });
    } else if (expAdj < 0) {
      lines.push({
        accountId: salaryExpenseAcc.id,
        debit: 0,
        credit: Math.abs(expAdj),
      });
    }

    // Credit Advance Recovery if any
    if (deductions > 0) {
      lines.push({
        accountId: advanceAcc.id,
        debit: 0,
        credit: deductions,
        partyType: "employee",
        partyId: employee.id,
      });
    }

    // Credit Cash / Bank Disbursal
    if (netAmount > 0) {
      lines.push({
        accountId: disbursingAcc.id,
        debit: 0,
        credit: netAmount,
      });
    }

    // Journal, settlement record, claim/ledger clearing and deactivation succeed or fail together.
    const { settlement, deactivated } = await prisma.$transaction(async (tx) => {
      // --- Server-side validation of the caller-supplied amounts --------
      // Every figure in `data` used to be trusted: the advance deduction
      // could exceed the advances the employee actually owes (crediting
      // the advance account for money never advanced), the expense
      // adjustment could exceed the accrued claims it claims to settle,
      // and NOTHING stopped a second settlement for an already-settled
      // employee (no existence check, no idempotency key — a double
      // submission paid the exit package twice).
      const existingSettlement = await tx.finalSettlement.findFirst({
        where: { employeeId: employee.id },
        select: { id: true },
      });
      if (existingSettlement) {
        throw new Error(`Employee ${employee.name} already has a final settlement (${existingSettlement.id}). A second settlement is refused.`);
      }
      const openAdvances = await tx.employeeAdvance.findMany({
        where: { employeeId: employee.id, status: "approved" },
        orderBy: { createdAt: "asc" },
      });
      const openAdvanceTotal = Math.round(openAdvances.reduce((s, a) => s + a.amount, 0) * 100) / 100;
      if (deductions > openAdvanceTotal + 0.01) {
        throw new Error(
          `Advance deduction (PKR ${deductions}) exceeds the employee's open advances (PKR ${openAdvanceTotal}).`
        );
      }
      const accruedClaims = expAdj > 0
        ? await tx.jobExpenseClaim.findMany({
            where: { technicianId: employee.id, status: { in: ["pending", "partially_paid"] }, accruedAt: { not: null } },
            orderBy: { createdAt: "asc" },
          })
        : [];
      const accruedTotal = Math.round(
        accruedClaims.reduce((s, c) => s + Math.max(0, c.amount - (c.paidAmount || 0)), 0) * 100
      ) / 100;
      if (expAdj > accruedTotal + 0.01) {
        throw new Error(
          `Expense adjustment (PKR ${expAdj}) exceeds the employee's accrued unpaid expense claims (PKR ${accruedTotal}).`
        );
      }

      const journal = await AccountsPostingService.post({
        memo: `Final Exit Settlement — ${employee.name} (${employee.designation || employee.role})`,
        refType: "final_settlement",
        refId: employee.id,
        idempotencyKey: `final_settlement:${employee.id}`,
        postedBy: data.settledBy,
        lines,
        tx,
      });

      const settlement = await tx.finalSettlement.create({
        data: {
          employeeId: employee.id,
          grossAmount,
          advanceDeduction: deductions,
          expenseAdjustment: data.expenseAdjustment || 0,
          leaveEncashment: leaveEncashmentAmount,
          netAmount,
          status: "Paid",
          journalEntryId: journal.id,
        },
      });

      // The advance deducted here is recovered in the GL (Cr 11202), so the employee's advance records
      // must be marked recovered too (oldest first), or HRM keeps showing them as outstanding.
      if (deductions > 0) {
        let remaining = Math.round(deductions * 100) / 100;
        const open = await tx.employeeAdvance.findMany({
          where: { employeeId: employee.id, status: "approved" },
          orderBy: { createdAt: "asc" },
        });
        for (const adv of open) {
          if (remaining <= 0.005) break;
          if (remaining >= adv.amount - 0.005) {
            await tx.employeeAdvance.update({
              where: { id: adv.id },
              data: { status: "recovered", notes: `[Recovered in final settlement] ${adv.notes || ""}`.trim() },
            });
            remaining = Math.round((remaining - adv.amount) * 100) / 100;
          } else {
            await tx.employeeAdvance.update({
              where: { id: adv.id },
              data: { amount: remaining, status: "recovered", notes: `[Partly recovered PKR ${remaining} in final settlement] ${adv.notes || ""}`.trim() },
            });
            await tx.employeeAdvance.create({
              data: {
                employeeId: adv.employeeId,
                amount: Math.round((adv.amount - remaining) * 100) / 100,
                status: "approved",
                approvedBy: adv.approvedBy,
                notes: `Unrecovered balance after final settlement (original PKR ${adv.amount})`,
              },
            });
            remaining = 0;
          }
        }
      }

      if (expAdj > 0) {
        // Same clearing as payroll: the owed expenses are now paid out.
        if ((employee.role || "").toLowerCase() === "technician") {
          await tx.technicianLedgerEntry.create({
            data: {
              technicianId: employee.id,
              type: "expense_paid",
              amount: expAdj,
              notes: `Settled via final settlement (${settlement.id})`,
            },
          });
        }
        // Flip ONLY the claims the disbursed amount covers (oldest first,
        // splitting the boundary claim). The old bulk updateMany marked
        // EVERY accrued claim paid regardless of the amount actually
        // disbursed — claims vanished from the payable queue while the
        // 2100 liability they belonged to stayed open in the GL.
        let remainingToPay = Math.round(expAdj * 100) / 100;
        for (const claim of accruedClaims) {
          if (remainingToPay <= 0.005) break;
          // Instalment model (OBS-1, 2026-12-02): pay against the
          // claim's remaining balance on the SAME row — no split rows.
          const claimRemaining = Math.round((claim.amount - (claim.paidAmount || 0)) * 100) / 100;
          if (claimRemaining <= 0.005) continue;
          const payNow = Math.min(remainingToPay, claimRemaining);
          const newPaid = Math.round(((claim.paidAmount || 0) + payNow) * 100) / 100;
          const fullyPaid = newPaid >= claim.amount - 0.005;
          const flipped = await tx.jobExpenseClaim.updateMany({
            where: { id: claim.id, status: { in: ["pending", "partially_paid"] }, accruedAt: { not: null }, paidAmount: claim.paidAmount },
            data: fullyPaid
              ? { paidAmount: claim.amount, status: "paid", paidAt: new Date() }
              : {
                  paidAmount: newPaid,
                  status: "partially_paid",
                  note: `${claim.note || ""} [Instalment: PKR ${payNow} via final settlement — PKR ${Math.round((claim.amount - newPaid) * 100) / 100} remaining]`.trim(),
                },
          });
          if (flipped.count === 1) {
            remainingToPay = Math.round((remainingToPay - payNow) * 100) / 100;
          }
        }
      }

      // Set employee status to Inactive (soft deletion) — as a CLAIM on
      // the still-active row, so a concurrent settlement cannot also pass.
      const deactivatedClaim = await tx.employee.updateMany({
        where: { id: employee.id, active: true },
        data: {
          status: "Inactive",
          active: false,
        },
      });
      if (deactivatedClaim.count === 0) {
        throw new Error(`Employee ${employee.name} is already inactive. Final settlement refused.`);
      }
      const deactivated = await tx.employee.findUniqueOrThrow({ where: { id: employee.id } });
      return { settlement, deactivated };
    }, { maxWait: 10000, timeout: 30000 });
    await syncUserFromEmployee(prisma, deactivated).catch((e) => console.error("Linked ERP login not suspended:", e?.message));

    return settlement;
  }

  // ==========================================
  // 5. RECRUITMENT / ATS
  // ==========================================

  static async listRequisitions(filter?: { status?: string }) {
    const where: any = {};
    if (filter?.status) where.status = filter.status;
    return await prisma.jobRequisition.findMany({
      where,
      include: {
        candidates: true,
      },
      orderBy: { createdAt: "desc" },
    });
  }

  static async createRequisition(data: {
    role: string;
    department: string;
    headcount: number;
    reason: string;
  }) {
    const count = await prisma.jobRequisition.count();
    const requisitionNumber = `REQ-${pktParts().year}-${String(count + 1).padStart(3, "0")}`;

    return await prisma.jobRequisition.create({
      data: {
        requisitionNumber,
        role: data.role,
        department: data.department,
        headcount: Number(data.headcount) || 1,
        reason: data.reason,
        status: "Draft",
      },
    });
  }

  static async approveRequisition(id: string, approverName: string) {
    return await prisma.jobRequisition.update({
      where: { id },
      data: {
        status: "Approved",
        approvedBy: approverName,
      },
    });
  }

  static async listCandidates(filter?: { stage?: string; requisitionId?: string }) {
    const where: any = {};
    if (filter?.stage) where.stage = filter.stage;
    if (filter?.requisitionId) where.requisitionId = filter.requisitionId;

    return await prisma.candidate.findMany({
      where,
      include: {
        requisition: true,
        interviews: { orderBy: { scheduledAt: "desc" } },
        offers: { orderBy: { createdAt: "desc" } },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  static async createCandidate(data: {
    requisitionId?: string;
    name: string;
    email?: string;
    phone: string;
    stage?: string;
    resumeUrl?: string;
    notes?: string;
  }) {
    return await prisma.candidate.create({
      data: {
        requisitionId: data.requisitionId || null,
        name: data.name,
        email: data.email,
        phone: data.phone,
        stage: data.stage || "Applied",
        resumeUrl: data.resumeUrl,
        notes: data.notes,
      },
      include: { requisition: true },
    });
  }

  static async updateCandidateStage(candidateId: string, newStage: string) {
    return await prisma.candidate.update({
      where: { id: candidateId },
      data: { stage: newStage },
    });
  }

  static async scheduleInterview(data: {
    candidateId: string;
    scheduledAt: string | Date;
    interviewer: string;
    notes?: string;
  }) {
    return await prisma.candidateInterview.create({
      data: {
        candidateId: data.candidateId,
        scheduledAt: new Date(data.scheduledAt),
        interviewer: data.interviewer,
        notes: data.notes,
      },
    });
  }

  static async createOffer(data: {
    candidateId: string;
    role: string;
    salary: number;
    startDate: string | Date;
  }) {
    return await prisma.offer.create({
      data: {
        candidateId: data.candidateId,
        role: data.role,
        salary: Number(data.salary),
        startDate: new Date(data.startDate),
        status: "Sent",
      },
    });
  }

  static async acceptOffer(offerId: string) {
    const offer = await prisma.offer.findUnique({
      where: { id: offerId },
      include: {
        candidate: {
          include: { requisition: true },
        },
      },
    });

    if (!offer) throw new Error("Offer not found");

    // 1. Mark Offer Accepted & Candidate Hired
    const updatedOffer = await prisma.offer.update({
      where: { id: offerId },
      data: { status: "Accepted" },
    });

    await prisma.candidate.update({
      where: { id: offer.candidateId },
      data: { stage: "Hired" },
    });

    // 2. Convert Candidate into new Employee Record
    const dept = offer.candidate.requisition?.department || "Operations";
    const roleSlug = offer.role.toLowerCase().includes("tech")
      ? "technician"
      : offer.role.toLowerCase().includes("dispatch")
      ? "dispatcher"
      : offer.role.toLowerCase().includes("account")
      ? "accountant"
      : "office_staff";

    const newEmployee = await this.createEmployee({
      name: offer.candidate.name,
      phone: offer.candidate.phone,
      email: offer.candidate.email || undefined,
      role: roleSlug,
      department: dept,
      designation: offer.role,
      employmentType: "Full-time",
      salary: offer.salary,
      probationEndDate: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000), // 3-month probation
    });

    return { offer: updatedOffer, newEmployee };
  }

  // ==========================================
  // 6. GRIEVANCE / HR HELPDESK
  // ==========================================

  static async listGrievanceTickets(filter?: {
    employeeId?: string;
    status?: string;
    category?: string;
  }) {
    const where: any = {};
    if (filter?.employeeId) where.employeeId = filter.employeeId;
    if (filter?.status) where.status = filter.status;
    if (filter?.category) where.category = filter.category;

    return await prisma.grievanceTicket.findMany({
      where,
      include: {
        employee: {
          select: { id: true, name: true, designation: true, department: true, role: true },
        },
        comments: { orderBy: { createdAt: "asc" } },
        statusHistory: { orderBy: { changedAt: "desc" } },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  static async getGrievanceTicket(id: string) {
    return await prisma.grievanceTicket.findUnique({
      where: { id },
      include: {
        employee: {
          select: { id: true, name: true, designation: true, department: true, role: true, phone: true, email: true },
        },
        comments: { orderBy: { createdAt: "asc" } },
        statusHistory: { orderBy: { changedAt: "asc" } },
      },
    });
  }

  static async raiseGrievanceTicket(data: {
    employeeId: string;
    category: string;
    description: string;
  }) {
    const count = await prisma.grievanceTicket.count();
    const ticketNumber = `GRV-${pktParts().year}-${String(count + 1).padStart(3, "0")}`;

    const ticket = await prisma.grievanceTicket.create({
      data: {
        ticketNumber,
        employeeId: data.employeeId,
        category: data.category,
        description: data.description,
        status: "Open",
      },
      include: { employee: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } },
    });

    // Record initial status history
    await prisma.grievanceStatusHistory.create({
      data: {
        ticketId: ticket.id,
        fromStatus: "None",
        toStatus: "Open",
        changedBy: ticket.employee.name,
      },
    });

    return ticket;
  }

  static async addGrievanceComment(data: {
    ticketId: string;
    authorId: string;
    authorName: string;
    comment: string;
  }) {
    return await prisma.grievanceComment.create({
      data: {
        ticketId: data.ticketId,
        authorId: data.authorId,
        authorName: data.authorName,
        comment: data.comment,
      },
    });
  }

  static async updateGrievanceStatus(data: {
    ticketId: string;
    newStatus: string;
    changedBy: string;
  }) {
    const ticket = await prisma.grievanceTicket.findUnique({ where: { id: data.ticketId } });
    if (!ticket) throw new Error("Ticket not found");

    const updated = await prisma.grievanceTicket.update({
      where: { id: data.ticketId },
      data: { status: data.newStatus },
    });

    await prisma.grievanceStatusHistory.create({
      data: {
        ticketId: data.ticketId,
        fromStatus: ticket.status,
        toStatus: data.newStatus,
        changedBy: data.changedBy,
      },
    });

    return updated;
  }

  // ==========================================
  // 7. HR ANALYTICS & REPORTING
  // ==========================================

  static async getHrAnalytics() {
    // PKT calendar day — server-local setHours() bounds drift from the
    // business day because the VPS clock is not PKT.
    const { year, month, day } = pktParts(new Date());
    const startOfToday = pktStartOfDay(year, month, day);
    const endOfToday = pktEndOfDay(year, month, day);

    const [
      totalEmployees,
      activeEmployees,
      onLeaveEmployees,
      deptBreakdown,
      openRequisitions,
      pendingGrievances,
      allOffboarded,
      allLeaveThisMonth,
      probationEndingSoon,
      todayLogs,
      pendingLeaves,
      pendingLeavesCount,
      pendingAdvances,
      pendingAdvancesCount,
      activeAdvancesSum,
      latestPayroll,
      totalAssets,
      assignedAssets,
      inStorageAssets,
      activeSalarySum,
      recentJoiners,
      upcomingHolidays,
    ] = await Promise.all([
      // Headcount = current (active) employees, the same set Attendance lists; exited staff
      // (Inactive / Terminated) are counted separately below.
      prisma.employee.count({ where: { active: true } }),
      prisma.employee.count({ where: { active: true, status: "Active" } }),
      prisma.employee.count({ where: { active: true, status: "On Leave" } }),
      prisma.employee.groupBy({
        by: ["department"],
        where: { active: true },
        _count: { id: true },
      }),
      prisma.jobRequisition.count({ where: { status: { in: ["Approved", "Open"] } } }),
      prisma.grievanceTicket.count({ where: { status: { in: ["Open", "In Progress"] } } }),
      prisma.employee.count({ where: { status: { in: ["Terminated", "Inactive"] } } }),
      prisma.leaveRequest.aggregate({
        where: { status: "Approved" },
        _sum: { daysCount: true },
      }),
      prisma.employee.findMany({
        where: {
          probationStatus: "On Probation",
          probationEndDate: {
            lte: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // Within 30 days
          },
        },
        select: {
          id: true,
          name: true,
          designation: true,
          department: true,
          probationEndDate: true,
        },
      }),
      prisma.attendanceLog.findMany({
        where: { timestamp: { gte: startOfToday, lte: endOfToday } },
        select: { employeeId: true, withinGeofence: true, result: true },
      }),
      prisma.leaveRequest.findMany({
        where: { status: "Pending" },
        include: {
          employee: { select: { id: true, name: true, department: true } },
          leaveType: true,
        },
        orderBy: { createdAt: "desc" },
        take: 5,
      }),
      prisma.leaveRequest.count({ where: { status: "Pending" } }),
      prisma.employeeAdvance.findMany({
        where: { status: "pending" },
        include: {
          employee: { select: { id: true, name: true, department: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 5,
      }),
      prisma.employeeAdvance.count({ where: { status: "pending" } }),
      prisma.employeeAdvance.aggregate({
        where: { status: "approved" },
        _sum: { amount: true },
      }),
      prisma.payrollRun.findFirst({
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          period: true,
          status: true,
          totalNet: true,
          totalGross: true,
          createdAt: true,
        },
      }),
      prisma.asset.count(),
      prisma.asset.count({ where: { status: "Assigned" } }),
      prisma.asset.count({ where: { status: "In Storage" } }),
      prisma.employee.aggregate({
        where: { active: true, status: "Active" },
        _sum: { salary: true },
      }),
      prisma.employee.findMany({
        where: { active: true },
        orderBy: { joinDate: "desc" },
        take: 5,
        select: {
          id: true,
          name: true,
          department: true,
          designation: true,
          joinDate: true,
        },
      }),
      prisma.companyHoliday.findMany({
        where: { date: { gte: startOfToday } },
        orderBy: { date: "asc" },
        take: 3,
      }),
    ]);

    const turnoverRate = totalEmployees > 0
      ? Number(((allOffboarded / totalEmployees) * 100).toFixed(1))
      : 0;

    const uniquePresentIds = new Set(
      todayLogs.filter((l) => l.result === "pass").map((l) => l.employeeId)
    );
    const presentTodayCount = uniquePresentIds.size;
    const absentTodayCount = Math.max(0, activeEmployees - presentTodayCount - onLeaveEmployees);
    const attendanceRate = activeEmployees > 0 ? Math.round((presentTodayCount / activeEmployees) * 100) : 0;
    const geofenceVerifiedCount = todayLogs.filter((l) => l.withinGeofence).length;

    return {
      headcount: {
        total: totalEmployees,
        active: activeEmployees,
        onLeave: onLeaveEmployees,
        byDepartment: deptBreakdown.map((d: any) => ({
          department: d.department,
          count: d._count.id,
        })),
      },
      turnoverRate,
      openRequisitions,
      leaveTakenThisMonth: allLeaveThisMonth._sum.daysCount || 0,
      pendingGrievances,
      probationEndingSoon,
      attendance: {
        present: presentTodayCount,
        absent: absentTodayCount,
        onLeave: onLeaveEmployees,
        rate: attendanceRate,
        geofenceVerifiedCount,
        totalPunchesToday: todayLogs.length,
      },
      pendingActions: {
        pendingLeavesCount,
        pendingLeaves,
        pendingAdvancesCount,
        pendingAdvances,
        probationEndingSoonCount: probationEndingSoon.length,
      },
      payroll: {
        latest: latestPayroll,
        monthlyWageLiability: activeSalarySum._sum.salary || 0,
        activeAdvancesTotal: activeAdvancesSum._sum.amount || 0,
      },
      assets: {
        total: totalAssets,
        assigned: assignedAssets,
        inStorage: inStorageAssets,
      },
      recentJoiners,
      upcomingHolidays,
    };
  }
}
