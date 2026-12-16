export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { actorHasPermission, resolveJobsActor } from "@/lib/auth/erpActor";
import { prisma } from "@/lib/prisma";
import { normalizeAgingBuckets } from "@/lib/accountingConfig";
import { pktDayFromString, pktEndOfDay, pktStartOfDay } from "@/lib/pktTime";
import { fifoAging } from "@/lib/voucherValidation";
import {
  assertCanAccessBranch,
  branchWhere,
  resolveBranchScope,
  type BranchScope,
} from "@/lib/branch/branchContext";

type PartyType = "customer" | "vendor" | "employee" | "care_of";
type Aging = { current: number; days31To60: number; days61To90: number; days90Plus: number };
type LedgerLine = {
  id: string;
  date: Date;
  reference: string;
  type: string;
  description: string;
  debit: number;
  credit: number;
  status?: string;
  source?: string;
};

const ZERO_AGING: Aging = { current: 0, days31To60: 0, days61To90: 0, days90Plus: 0 };
const round = (value: number) => Math.round((Number(value) || 0) * 100) / 100;

function addToAging(aging: Aging, amount: number, date: Date | string | null | undefined, asOf: Date, buckets: [number, number, number]) {
  const value = Math.max(0, Number(amount) || 0);
  if (!value) return;
  const sourceDate = date ? new Date(date) : asOf;
  if (sourceDate > asOf) return;
  const ageDays = Math.max(0, Math.floor((asOf.getTime() - sourceDate.getTime()) / 86_400_000));
  if (ageDays <= buckets[0]) aging.current += value;
  else if (ageDays <= buckets[1]) aging.days31To60 += value;
  else if (ageDays <= buckets[2]) aging.days61To90 += value;
  else aging.days90Plus += value;
}

function finalizeAging(aging: Aging) {
  return {
    current: round(aging.current),
    days31To60: round(aging.days31To60),
    days61To90: round(aging.days61To90),
    days90Plus: round(aging.days90Plus),
  };
}

function agingForBalance(aging: Aging, balance: number) {
  // FIFO trim, NOT proportional scaling (QA accounts-gl D6): payments settle
  // the oldest charges first, so any excess of gross aged charges over the
  // outstanding balance is removed from the OLDEST bucket first. Customer /
  // vendor rows use exact per-charge fifoAging below; this covers the
  // employee / care-of aggregates.
  const raw = aging.current + aging.days31To60 + aging.days61To90 + aging.days90Plus;
  const outstanding = Math.max(0, balance);
  if (raw <= 0 || outstanding <= 0) return { ...ZERO_AGING };
  const result = { ...aging };
  let excess = round(raw - outstanding);
  for (const key of ["days90Plus", "days61To90", "days31To60", "current"] as const) {
    if (excess <= 0) break;
    const cut = Math.min(result[key], excess);
    result[key] = round(result[key] - cut);
    excess = round(excess - cut);
  }
  return finalizeAging(result);
}

function makeStatement(lines: LedgerLine[], partyType: PartyType, fromText: string | null, toText: string | null) {
  const payable = partyType === "vendor" || partyType === "employee";
  const effect = (line: LedgerLine) => payable ? line.credit - line.debit : line.debit - line.credit;
  const ordered = [...lines].sort((a, b) => a.date.getTime() - b.date.getTime());
  // The from/to filters are Pakistan calendar days (that's what the client
  // sends); parsing them with new Date("...T00:00:00") would interpret them
  // in the SERVER's timezone (Europe/Berlin), shifting the window by hours.
  const fromParts = fromText ? pktDayFromString(fromText) : null;
  const toParts = toText ? pktDayFromString(toText) : null;
  const from = fromParts ? pktStartOfDay(fromParts.year, fromParts.month, fromParts.day) : null;
  const to = toParts ? pktEndOfDay(toParts.year, toParts.month, toParts.day) : null;
  const openingBalance = round(ordered.filter((line) => from && line.date < from).reduce((sum, line) => sum + effect(line), 0));
  let runningBalance = openingBalance;
  const transactions = ordered
    .filter((line) => (!from || line.date >= from) && (!to || line.date <= to))
    .map((line) => {
      runningBalance = round(runningBalance + effect(line));
      return { ...line, debit: round(line.debit), credit: round(line.credit), balance: runningBalance };
    });
  return {
    openingBalance,
    transactions,
    summary: {
      openingBalance,
      totalDebit: round(transactions.reduce((sum, line) => sum + line.debit, 0)),
      totalCredit: round(transactions.reduce((sum, line) => sum + line.credit, 0)),
      closingBalance: runningBalance,
      transactionCount: transactions.length,
    },
  };
}

async function directory(asOf: Date, scope: BranchScope) {
  // Shared parties, branch transactions; employees are branch-owned.
  const bw: any = branchWhere(scope);
  const [customers, vendors, employees, careOfParties, technicianEntries, settings, employeeOpenings] = await Promise.all([
    prisma.customer.findMany({
      include: {
        customerLedgerEntries: { where: bw, orderBy: { postingDate: "asc" } },
      },
      orderBy: { name: "asc" },
    }),
    prisma.vendor.findMany({
      include: {
        vendorLedgerEntries: { where: bw, orderBy: { postingDate: "asc" } },
        supplierInvoices: { where: bw, orderBy: { invoiceDate: "asc" } },
      },
      orderBy: { name: "asc" },
    }),
    prisma.employee.findMany({
      where: bw,
      include: {
        advances: { where: bw, orderBy: { createdAt: "asc" } },
        payslips: { where: bw, include: { payrollRun: true }, orderBy: { createdAt: "asc" } },
      },
      orderBy: { name: "asc" },
    }),
    prisma.careOfParty.findMany({
      include: {
        jobs: {
          where: bw,
          include: { items: true, hisaabSettlements: { where: { status: { not: "superseded" } } } },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: { companyName: "asc" },
    }),
    prisma.technicianLedgerEntry.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.companySettings.findFirst(),
    prisma.partyOpeningBalance.findMany({ where: { partyType: "employee", postingDate: { lte: asOf } } }),
  ]);
  const agingBuckets = normalizeAgingBuckets(settings?.agingBuckets);

  const invoiceFallback = await prisma.invoice.findMany({ where: bw, orderBy: { createdAt: "asc" } });
  const invoicesByCustomer = new Map<string, typeof invoiceFallback>();
  for (const invoice of invoiceFallback) {
    if (!invoice.customerId) continue;
    const list = invoicesByCustomer.get(invoice.customerId) || [];
    list.push(invoice);
    invoicesByCustomer.set(invoice.customerId, list);
  }
  const branchEmployeeIds = new Set(employees.map((e) => e.id));
  const scopedTechnicianEntries = technicianEntries.filter((e) => branchEmployeeIds.has(e.technicianId));
  const techByEmployee = new Map<string, typeof technicianEntries>();
  for (const entry of scopedTechnicianEntries) {
    const list = techByEmployee.get(entry.technicianId) || [];
    list.push(entry);
    techByEmployee.set(entry.technicianId, list);
  }

  const customerRows = customers.map((customer) => {
    const aging = { ...ZERO_AGING };
    let balance = 0;
    let transactionCount = 0;
    if (customer.customerLedgerEntries.length) {
      const entries = customer.customerLedgerEntries.filter((entry) => entry.postingDate <= asOf);
      // Bug 13 (customer side): sum the entries (debits - credits, as in the party
      // ledgers view and makeStatement) instead of trusting the latest row's stored
      // runningBalance, which can be stale — the vendor branch below already did this,
      // so the two screens disagreed about what the same customer owes.
      balance = entries.reduce((sum, entry) => sum + entry.debit - entry.credit, 0);
      transactionCount = entries.length;
      Object.assign(
        aging,
        fifoAging(
          entries.filter((e) => e.debit > 0).map((e) => ({ amount: e.debit, date: e.postingDate, dueDate: e.dueDate })),
          entries.reduce((sum, e) => sum + e.credit, 0),
          asOf,
          agingBuckets
        )
      );
    } else {
      const invoices = (invoicesByCustomer.get(customer.id) || []).filter((invoice) => invoice.createdAt <= asOf);
      balance = invoices.filter((invoice) => invoice.status !== "paid" && invoice.status !== "cancelled").reduce((sum, invoice) => sum + invoice.amount, 0);
      transactionCount = invoices.length;
      for (const invoice of invoices) if (invoice.status !== "paid" && invoice.status !== "cancelled") addToAging(aging, invoice.amount, invoice.createdAt, asOf, agingBuckets);
    }
    return {
      id: customer.id, type: "customer" as const, name: customer.name, secondary: customer.phone,
      detail: customer.addressText, balance: round(balance), advanceBalance: round(Math.max(0, -balance)), transactionCount, aging: agingForBalance(aging, balance),
    };
  });

  const vendorRows = vendors.map((vendor) => {
    const aging = { ...ZERO_AGING };
    let balance = 0;
    let transactionCount = 0;
    if (vendor.vendorLedgerEntries.length) {
      const entries = vendor.vendorLedgerEntries.filter((entry) => entry.postingDate <= asOf);
      // Bug 13: sum the entries (AP convention: credits - debits, as in
      // makeStatement) instead of trusting the latest row's stored
      // runningBalance, which can be stale.
      balance = entries.reduce((sum, entry) => sum + entry.credit - entry.debit, 0);
      transactionCount = entries.length;
      Object.assign(
        aging,
        fifoAging(
          entries.filter((e) => e.credit > 0).map((e) => ({ amount: e.credit, date: e.postingDate, dueDate: e.dueDate })),
          entries.reduce((sum, e) => sum + e.debit, 0),
          asOf,
          agingBuckets
        )
      );
    } else {
      // Fallback only counts bills that were approved/posted to the GL
      // (ProcurementService approval sets matchStatus "approved_for_payment";
      // fully settled bills are "paid"). An unapproved bill is not a payable.
      const invoices = vendor.supplierInvoices.filter(
        (invoice) => invoice.invoiceDate <= asOf && (invoice.matchStatus === "approved_for_payment" || invoice.matchStatus === "paid")
      );
      balance = invoices.reduce((sum, invoice) => sum + Math.max(0, invoice.totalAmount - invoice.paidAmount), 0);
      transactionCount = invoices.length;
      for (const invoice of invoices) addToAging(aging, Math.max(0, invoice.totalAmount - invoice.paidAmount), invoice.dueDate || invoice.invoiceDate, asOf, agingBuckets);
    }
    return {
      id: vendor.id, type: "vendor" as const, name: vendor.name, secondary: vendor.phone || vendor.contactPerson,
      detail: vendor.category, balance: round(balance), advanceBalance: round(Math.max(0, -balance)), transactionCount, aging: agingForBalance(aging, balance),
    };
  });

  const employeeRows = employees.map((employee) => {
    const aging = { ...ZERO_AGING };
    let credits = 0;
    let debits = 0;
    const opening = employeeOpenings.find((entry) => entry.partyId === employee.id);
    if (opening) {
      debits += opening.debit;
      credits += opening.credit;
      if (opening.credit > 0) addToAging(aging, opening.credit, opening.dueDate || opening.postingDate, asOf, agingBuckets);
    }
    const payslips = employee.payslips.filter((payslip) => payslip.createdAt <= asOf);
    const advances = employee.advances.filter((advance) => advance.createdAt <= asOf);
    for (const payslip of payslips) {
      credits += payslip.netSalary;
      if (payslip.status === "paid" || payslip.payrollRun.status === "Paid") debits += payslip.netSalary;
      else addToAging(aging, payslip.netSalary, payslip.createdAt, asOf, agingBuckets);
    }
    for (const advance of advances) if (advance.status !== "recovered") debits += advance.amount;
    const techEntries = (techByEmployee.get(employee.id) || []).filter((entry) => entry.createdAt <= asOf).filter((entry) =>
      entry.type !== "advance" || !advances.some((advance) =>
        Math.abs(advance.amount - entry.amount) < 0.005 &&
        Math.abs(advance.createdAt.getTime() - entry.createdAt.getTime()) < 300_000
      )
    );
    for (const entry of techEntries) {
      if (entry.type === "expense_owed" || entry.type === "hisaab_received" || entry.type === "advance_recovered") credits += entry.amount;
      else debits += entry.amount;
      if (entry.type === "expense_owed") addToAging(aging, entry.amount, entry.createdAt, asOf, agingBuckets);
    }
    return {
      id: employee.id, type: "employee" as const, name: employee.name, secondary: employee.phone,
      detail: `${employee.department} · ${employee.designation || employee.role}`,
      balance: round(credits - debits), transactionCount: payslips.length + advances.length + techEntries.length + (opening ? 1 : 0),
      aging: agingForBalance(aging, credits - debits),
    };
  });

  const careOfRows = careOfParties.map((party) => {
    const aging = { ...ZERO_AGING };
    let charges = 0;
    let collections = 0;
    let transactionCount = 0;
    for (const job of party.jobs.filter((item) => item.createdAt <= asOf)) {
      const gross = job.items.reduce((sum, item) => sum + (item.quantityActual ?? item.quantityPlanned) * item.unitRate, 0);
      const net = Math.max(0, gross - (job.discountAmount || 0));
      // A charge exists only once the job is FINALIZED (that is when the
      // FOC/care-of revenue posts) — every job at any status used to be
      // charged here. Collections for FOC jobs use the canonical measure
      // (job.focAmountReceived + legacy posted settlements'
      // amountReceivedByAccountant) — the same one JobReportService and
      // the Accounts parties view use; settlement.amountCollected is the
      // TECHNICIAN's field collection and is not a company payment.
      const isBilled = Boolean(job.finalizedAt) || ["Finalized", "Verified"].includes(job.status);
      const charge = isBilled ? net : 0;
      charges += charge;
      const collected = job.isFoc
        ? (job.focAmountReceived || 0) +
          job.hisaabSettlements
            .filter((settlement) => settlement.status === "posted")
            .reduce((sum, settlement) => sum + (settlement.amountReceivedByAccountant || 0), 0)
        : job.hisaabSettlements
            .filter((settlement) => settlement.status === "posted" && settlement.settledAt <= asOf)
            .reduce((sum, settlement) => sum + settlement.amountCollected, 0);
      collections += collected;
      transactionCount += 1 + (collected > 0 ? 1 : 0);
      addToAging(aging, Math.max(0, charge - collected), job.finalizedAt || job.createdAt, asOf, agingBuckets);
    }
    return {
      id: party.id, type: "care_of" as const, name: party.companyName,
      secondary: party.personName || party.phone || "", detail: party.phone || "Care-of account",
      balance: round(charges - collections), transactionCount, aging: agingForBalance(aging, charges - collections),
    };
  });

  const parties = [...customerRows, ...vendorRows, ...employeeRows, ...careOfRows];
  return {
    company: { name: settings?.tradeName || settings?.legalName || "Company", currency: settings?.baseCurrency || "PKR" },
    agingBuckets,
    asOfDate: asOf,
    parties,
    totals: {
      customers: customerRows.length,
      vendors: vendorRows.length,
      employees: employeeRows.length,
      careOf: careOfRows.length,
      outstandingReceivables: round(customerRows.reduce((sum, row) => sum + Math.max(0, row.balance), 0) + careOfRows.reduce((sum, row) => sum + Math.max(0, row.balance), 0)),
      outstandingPayables: round(vendorRows.reduce((sum, row) => sum + Math.max(0, row.balance), 0) + employeeRows.reduce((sum, row) => sum + Math.max(0, row.balance), 0)),
    },
  };
}

async function statement(type: PartyType, id: string, from: string | null, to: string | null, asOf: Date, scope: BranchScope) {
  const bw: any = branchWhere(scope);
  const lines: LedgerLine[] = [];
  let party: Record<string, unknown> | null = null;
  const aging = { ...ZERO_AGING };
  const settings = await prisma.companySettings.findFirst();
  const agingBuckets = normalizeAgingBuckets(settings?.agingBuckets);

  if (type === "customer") {
    const customer = await prisma.customer.findUnique({ where: { id }, include: { customerLedgerEntries: { where: bw, orderBy: { postingDate: "asc" } } } });
    if (!customer) return null;
    party = { id, type, name: customer.name, phone: customer.phone, email: customer.email, address: customer.addressText };
    if (customer.customerLedgerEntries.length) {
      Object.assign(
        aging,
        fifoAging(
          customer.customerLedgerEntries.filter((e) => e.debit > 0).map((e) => ({ amount: e.debit, date: e.postingDate, dueDate: e.dueDate })),
          customer.customerLedgerEntries.reduce((sum, e) => sum + e.credit, 0),
          asOf,
          agingBuckets
        )
      );
      for (const entry of customer.customerLedgerEntries) {
        lines.push({ id: entry.id, date: entry.postingDate, reference: entry.documentNumber, type: entry.entryType, description: entry.notes || entry.entryType.replaceAll("_", " "), debit: entry.debit, credit: entry.credit, status: entry.isFullyCleared ? "cleared" : "open", source: "Customer sub-ledger" });
      }
    } else {
      const invoices = await prisma.invoice.findMany({ where: { customerId: id, ...bw }, orderBy: { createdAt: "asc" } });
      for (const invoice of invoices) {
        lines.push({ id: `inv-${invoice.id}`, date: invoice.createdAt, reference: invoice.invoiceNumber, type: "invoice", description: invoice.jobId ? `Job invoice · ${invoice.jobId}` : "Direct invoice", debit: invoice.amount, credit: 0, status: invoice.status, source: "Invoices" });
        if (invoice.status === "paid") lines.push({ id: `pay-${invoice.id}`, date: invoice.createdAt, reference: `REC-${invoice.invoiceNumber}`, type: "payment", description: "Payment received", debit: 0, credit: invoice.amount, status: "cleared", source: "Invoices" });
        else if (invoice.status !== "cancelled") addToAging(aging, invoice.amount, invoice.createdAt, asOf, agingBuckets);
      }
    }
  } else if (type === "vendor") {
    const vendor = await prisma.vendor.findUnique({ where: { id }, include: { vendorLedgerEntries: { where: bw, orderBy: { postingDate: "asc" } }, supplierInvoices: { where: bw, include: { payments: true }, orderBy: { invoiceDate: "asc" } } } });
    if (!vendor) return null;
    party = { id, type, name: vendor.name, phone: vendor.phone, email: vendor.email, address: vendor.addressText, contactPerson: vendor.contactPerson, ntnNumber: vendor.ntnNumber };
    if (vendor.vendorLedgerEntries.length) {
      Object.assign(
        aging,
        fifoAging(
          vendor.vendorLedgerEntries.filter((e) => e.credit > 0).map((e) => ({ amount: e.credit, date: e.postingDate, dueDate: e.dueDate })),
          vendor.vendorLedgerEntries.reduce((sum, e) => sum + e.debit, 0),
          asOf,
          agingBuckets
        )
      );
      for (const entry of vendor.vendorLedgerEntries) {
        lines.push({ id: entry.id, date: entry.postingDate, reference: entry.documentNumber, type: entry.entryType, description: entry.notes || entry.entryType.replaceAll("_", " "), debit: entry.debit, credit: entry.credit, status: entry.isFullyCleared ? "cleared" : "open", source: "Vendor sub-ledger" });
      }
    } else {
      // Bug 13: only approved/posted supplier bills appear as payables here —
      // an unapproved bill has no GL AP line and must not show as payable.
      const approvedInvoices = vendor.supplierInvoices.filter(
        (invoice) => invoice.matchStatus === "approved_for_payment" || invoice.matchStatus === "paid"
      );
      for (const invoice of approvedInvoices) {
        lines.push({ id: `bill-${invoice.id}`, date: invoice.invoiceDate, reference: invoice.referenceNumber, type: "supplier_bill", description: `Supplier invoice ${invoice.invoiceNumber}`, debit: 0, credit: invoice.totalAmount, status: invoice.paymentStatus, source: "Supplier invoices" });
        for (const payment of invoice.payments) lines.push({ id: `pay-${payment.id}`, date: payment.paymentDate, reference: payment.paymentNumber, type: "payment", description: payment.notes || `${payment.paymentMethod.replaceAll("_", " ")} payment`, debit: payment.amount + payment.whtAmount, credit: 0, status: "cleared", source: "Supplier payments" });
        addToAging(aging, Math.max(0, invoice.totalAmount - invoice.paidAmount), invoice.dueDate || invoice.invoiceDate, asOf, agingBuckets);
      }
    }
  } else if (type === "employee") {
    const employee = await prisma.employee.findUnique({ where: { id }, include: { advances: { where: bw, orderBy: { createdAt: "asc" } }, payslips: { where: bw, include: { payrollRun: true }, orderBy: { createdAt: "asc" } } } });
    if (!employee) return null;
    // Employees belong to a branch: another branch's employee statement
    // is not visible here (404, same as not found).
    try {
      assertCanAccessBranch(scope, employee.branchId ?? null);
    } catch {
      return null;
    }
    party = { id, type, name: employee.name, phone: employee.phone, email: employee.email, department: employee.department, designation: employee.designation || employee.role };
    const opening = await prisma.partyOpeningBalance.findUnique({ where: { partyType_partyId: { partyType: "employee", partyId: id } } });
    if (opening) {
      lines.push({ id: opening.id, date: opening.postingDate, reference: opening.documentNumber, type: "opening_balance", description: opening.notes || "Employee opening balance", debit: opening.debit, credit: opening.credit, status: "open", source: "Accounting onboarding" });
      if (opening.credit > 0) addToAging(aging, opening.credit, opening.dueDate || opening.postingDate, asOf, agingBuckets);
    }
    for (const payslip of employee.payslips) {
      lines.push({ id: `salary-${payslip.id}`, date: payslip.createdAt, reference: `PAYROLL-${payslip.payrollRun.period}`, type: "salary_accrual", description: `Net salary · ${payslip.payrollRun.period}`, debit: 0, credit: payslip.netSalary, status: payslip.status, source: "Payroll" });
      if (payslip.status === "paid" || payslip.payrollRun.status === "Paid") lines.push({ id: `salary-pay-${payslip.id}`, date: payslip.createdAt, reference: `SAL-${payslip.id.slice(-6).toUpperCase()}`, type: "salary_payment", description: `Salary paid · ${payslip.payrollRun.period}`, debit: payslip.netSalary, credit: 0, status: "cleared", source: "Payroll" });
      else addToAging(aging, payslip.netSalary, payslip.createdAt, asOf, agingBuckets);
    }
    for (const advance of employee.advances) lines.push({ id: `advance-${advance.id}`, date: advance.createdAt, reference: `ADV-${advance.id.slice(-6).toUpperCase()}`, type: "employee_advance", description: `Employee advance · ${advance.status}`, debit: advance.amount, credit: 0, status: advance.status, source: "HR advances" });
    const rawTechEntries = await prisma.technicianLedgerEntry.findMany({ where: { technicianId: id }, orderBy: { createdAt: "asc" } });
    const techEntries = rawTechEntries.filter((entry) =>
      entry.type !== "advance" || !employee.advances.some((advance) =>
        Math.abs(advance.amount - entry.amount) < 0.005 &&
        Math.abs(advance.createdAt.getTime() - entry.createdAt.getTime()) < 300_000
      )
    );
    for (const entry of techEntries) {
      const credit = ["expense_owed", "hisaab_received", "advance_recovered"].includes(entry.type);
      lines.push({ id: `tech-${entry.id}`, date: entry.createdAt, reference: entry.refJobId || `TECH-${entry.id.slice(-6).toUpperCase()}`, type: entry.type, description: entry.notes || entry.type.replaceAll("_", " "), debit: credit ? 0 : entry.amount, credit: credit ? entry.amount : 0, status: "posted", source: "Technician ledger" });
      if (entry.type === "expense_owed") addToAging(aging, entry.amount, entry.createdAt, asOf, agingBuckets);
    }
  } else {
    const careOf = await prisma.careOfParty.findUnique({ where: { id }, include: { jobs: { where: bw, include: { items: true, hisaabSettlements: { where: { status: { not: "superseded" } }, orderBy: { settledAt: "asc" } } }, orderBy: { createdAt: "asc" } } } });
    if (!careOf) return null;
    party = { id, type, name: careOf.companyName, contactPerson: careOf.personName, phone: careOf.phone };
    for (const job of careOf.jobs) {
      const gross = job.items.reduce((sum, item) => sum + (item.quantityActual ?? item.quantityPlanned) * item.unitRate, 0);
      const net = Math.max(0, gross - (job.discountAmount || 0));
      // Charge line only for finalized jobs (revenue posts at finalize);
      // FOC collections use the canonical measure (see summary rows above).
      const isBilled = Boolean(job.finalizedAt) || ["Finalized", "Verified"].includes(job.status);
      if (isBilled) {
        lines.push({ id: `job-${job.id}`, date: job.finalizedAt || job.createdAt, reference: job.jobNumber, type: "work_order", description: `${job.jobType} · ${job.remarks || "HVAC services"}`, debit: net, credit: 0, status: job.status, source: "Care-of jobs" });
      }
      if (job.isFoc) {
        let focCollected = 0;
        if ((job.focAmountReceived || 0) > 0) {
          focCollected += job.focAmountReceived || 0;
          lines.push({ id: `foc-${job.id}`, date: job.finalizedAt || job.createdAt, reference: `FOC-${job.jobNumber}`, type: "collection", description: `Company payment received against ${job.jobNumber}`, debit: 0, credit: job.focAmountReceived || 0, status: "posted", source: "FOC payments" });
        }
        for (const settlement of job.hisaabSettlements.filter((s) => s.status === "posted" && (s.amountReceivedByAccountant || 0) > 0)) {
          focCollected += settlement.amountReceivedByAccountant || 0;
          lines.push({ id: `settlement-${settlement.id}`, date: settlement.settledAt, reference: `SET-${job.jobNumber}`, type: "collection", description: settlement.accountantNotes || `Company payment against ${job.jobNumber}`, debit: 0, credit: settlement.amountReceivedByAccountant || 0, status: settlement.status, source: "Job settlements (legacy)" });
        }
        addToAging(aging, Math.max(0, (isBilled ? net : 0) - focCollected), job.finalizedAt || job.createdAt, asOf, agingBuckets);
      } else {
        const posted = job.hisaabSettlements.filter((settlement) => settlement.status === "posted");
        const effective = posted.length ? posted : job.hisaabSettlements.slice(-1);
        for (const settlement of effective) lines.push({ id: `settlement-${settlement.id}`, date: settlement.settledAt, reference: `SET-${job.jobNumber}`, type: "collection", description: settlement.accountantNotes || `Collection against ${job.jobNumber}`, debit: 0, credit: settlement.amountCollected, status: settlement.status, source: "Job settlements" });
        addToAging(aging, Math.max(0, (isBilled ? net : 0) - effective.reduce((sum, settlement) => sum + settlement.amountCollected, 0)), job.finalizedAt || job.createdAt, asOf, agingBuckets);
      }
    }
  }

  const prepared = makeStatement(lines.filter((line) => line.date <= asOf), type, from, to);
  return { party, ...prepared, aging: agingForBalance(aging, prepared.summary.closingBalance), agingBuckets, asOfDate: asOf };
}

export async function GET(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return resolved.error;
  if (!actorHasPermission(resolved.actor, "accounts.financial_reports")) {
    return NextResponse.json(
      { error: "You do not have permission to view statements of account.", permission: "accounts.financial_reports", code: "PERMISSION_DENIED" },
      { status: 403 }
    );
  }

  try {
    const params = new URL(req.url).searchParams;
    const mode = params.get("mode") || "directory";
    // The as-of date is a Pakistan calendar day. Parsing "YYYY-MM-DDT23:59:59"
    // with new Date() interprets it in the SERVER's timezone (Europe/Berlin):
    // end-of-day Nov 28 Berlin serialised back and rendered in PKT became
    // "Nov 29" on the printed statement (QA round 2). pktEndOfDay pins the
    // boundary to PKT, so the echoed asOfDate formats back to the same day.
    const asOfParam = params.get("asOf");
    const asOfParts = asOfParam ? pktDayFromString(asOfParam) : null;
    const asOf = asOfParam
      ? asOfParts
        ? pktEndOfDay(asOfParts.year, asOfParts.month, asOfParts.day)
        : new Date(NaN)
      : new Date();
    if (Number.isNaN(asOf.getTime())) return NextResponse.json({ error: "Invalid as-of date" }, { status: 400 });
    let scope: BranchScope;
    try {
      scope = await resolveBranchScope(req, resolved.actor as never);
    } catch (err: any) {
      if (err?.name === "BranchAccessError" || err?.status === 403) {
        return NextResponse.json(
          { error: String(err?.message || "You do not have access to this branch."), code: "BRANCH_ACCESS_DENIED" },
          { status: 403 }
        );
      }
      throw err;
    }
    if (mode === "directory")
      return NextResponse.json({ success: true, ...(await directory(asOf, scope)), branchId: scope.branchId, scopeMode: scope.mode });

    const type = params.get("type") as PartyType;
    const id = params.get("id");
    if (!id || !["customer", "vendor", "employee", "care_of"].includes(type)) {
      return NextResponse.json({ error: "A valid party type and id are required" }, { status: 400 });
    }
    const result = await statement(type, id, params.get("from"), params.get("to"), asOf, scope);
    if (!result) return NextResponse.json({ error: "Ledger party not found" }, { status: 404 });
    return NextResponse.json({ success: true, ...result, branchId: scope.branchId, scopeMode: scope.mode });
  } catch (error: unknown) {
    console.error("GET /api/accounts/statements failed:", error);
    return NextResponse.json({ error: "Could not load statements. Try again." }, { status: 500 });
  }
}
