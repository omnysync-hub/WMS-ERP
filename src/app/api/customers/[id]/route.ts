export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, requireJobsPermission, requireOfficePermission, requirePermission } from "@/lib/auth/erpActor";
import {
  canSeeCustomerContact,
  canSeeJobFinancials,
  canSeeTechnicianPhone,
  stripCustomerContact,
} from "@/lib/auth/exposure";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { SubLedgerService } from "@/lib/services/SubLedgerService";
import { CustomerReceiptService, type ReceiptMode } from "@/lib/services/CustomerReceiptService";
import { AuditService } from "@/lib/services/AuditService";
import {
  branchErrorResponse,
  branchScopeOrError,
  branchWhere,
  safeStampBranchId,
} from "@/app/api/dashboards/_branchScope";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // QA 2026-12-14 (P1): any technician could read ANY customer by id
    // (phone/address/coordinates, ledger, invoices, projects) — an IDOR
    // past the correctly-scoped job list. Customer 360 is office-only;
    // contact + money fields are stripped below per permission.
    const gate = await requireOfficePermission(req, "jobs.view_directory");
    if (gate.error) return gate.error;
    // Customer record is SHARED across branches; its jobs / projects /
    // ledger / invoices below are restricted to the selected branch.
    const { scope, error: branchError } = await branchScopeOrError(req, gate.actor);
    if (branchError) return branchError;
    const bw = branchWhere(scope);

    const { id } = await params;
    if (!id) {
      return NextResponse.json({ error: "Customer ID is required" }, { status: 400 });
    }

    const customer = await prisma.customer.findUnique({
      where: { id },
      include: {
        jobs: {
          where: bw,
          include: {
            assignedTechnician: {
              select: { id: true, name: true, phone: true },
            },
            items: true,
            feedbackCalls: {
              orderBy: { createdAt: "desc" },
            },
          },
          orderBy: { createdAt: "desc" },
        },
        projects: {
          where: bw,
          orderBy: { createdAt: "desc" },
        },
        customerLedgerEntries: {
          where: bw,
          orderBy: { postingDate: "desc" },
        },
      },
    });

    if (!customer) {
      return NextResponse.json({ error: "Customer not found" }, { status: 404 });
    }

    // Aggregate Customer 360 KPIs
    const totalJobs = customer.jobs.length;
    const completedJobs = customer.jobs.filter((j) =>
      ["CompletedPendingVerification", "Verified", "Closed"].includes(j.status)
    ).length;
    const activeJobs = customer.jobs.filter((j) =>
      ["PendingAssignment", "Assigned", "InProgress", "AwaitingFeedback"].includes(j.status)
    ).length;

    // Financial ledger calculations
    const customerInvoices = await prisma.invoice.findMany({
      where: { customerId: customer.id, ...bw },
      orderBy: { createdAt: "desc" },
    });

    // Same rule as Accounts > Statements: the customer sub-ledger when it has entries, otherwise the
    // invoices that are still open (cancelled invoices never count).
    let totalInvoiced = 0;
    let totalInvoicePaid = 0;
    for (const inv of customerInvoices) {
      if (inv.status === "cancelled") continue;
      totalInvoiced += inv.amount;
      if (inv.status === "paid") totalInvoicePaid += inv.amount;
    }

    const subledgerDebits = customer.customerLedgerEntries.reduce((sum, e) => sum + (e.debit || 0), 0);
    const subledgerCredits = customer.customerLedgerEntries.reduce((sum, e) => sum + (e.credit || 0), 0);
    const subledgerBalance = subledgerDebits - subledgerCredits;

    const invoiceDue = Math.round((totalInvoiced - totalInvoicePaid) * 100) / 100;
    const ledgerBalance = customer.customerLedgerEntries.length > 0 ? subledgerBalance : invoiceDue;
    // Bug 13: when ledger entries exist, debit/credit totals are the sub-ledger
    // sums themselves (so totalDebits - totalCredits === ledgerBalance). The old
    // Math.max(subledger, invoice) hybrid could pair debits from one source with
    // credits from the other and reconcile with neither. Invoice totals remain
    // the fallback for customers with no ledger entries.
    const totalDebits = customer.customerLedgerEntries.length > 0 ? subledgerDebits : totalInvoiced;
    const totalCredits = customer.customerLedgerEntries.length > 0 ? subledgerCredits : totalInvoicePaid;

    // Collect all complaints / feedback calls across all jobs
    const allFeedbackCalls = customer.jobs.flatMap((j) =>
      (j.feedbackCalls || []).map((call) => ({
        ...call,
        jobNumber: j.jobNumber,
        jobType: j.jobType,
        jobStatus: j.status,
      }))
    ).sort((a, b) => new Date(b.calledAt).getTime() - new Date(a.calledAt).getTime());

    // Extract all serviced equipment history across all jobs
    const equipmentHistory: any[] = [];
    customer.jobs.forEach((job) => {
      if (job.remarks) {
        try {
          const parsed = JSON.parse(job.remarks);
          if (Array.isArray(parsed.equipments)) {
            parsed.equipments.forEach((eq: any) => {
              equipmentHistory.push({
                ...eq,
                jobId: job.id,
                jobNumber: job.jobNumber,
                serviceDate: job.createdAt,
                technicianName: job.assignedTechnician?.name,
              });
            });
          } else if (parsed.equipment) {
            equipmentHistory.push({
              ...parsed.equipment,
              jobId: job.id,
              jobNumber: job.jobNumber,
              serviceDate: job.createdAt,
              technicianName: job.assignedTechnician?.name,
            });
          }
        } catch {
          // remarks wasn't json, skip
        }
      }
    });

    const seeContact = canSeeCustomerContact(gate.actor);
    const seeMoney = canSeeJobFinancials(gate.actor);
    const seeTechPhone = canSeeTechnicianPhone(gate.actor);
    const safeCustomer = seeContact ? customer : stripCustomerContact(customer);
    return NextResponse.json({
      ...safeCustomer,
      jobs: customer.jobs.map((j: any) => ({
        ...j,
        ...(seeMoney ? {} : { discountAmount: null, focAmountReceived: null }),
        assignedTechnician: j.assignedTechnician
          ? { ...j.assignedTechnician, phone: seeTechPhone ? j.assignedTechnician.phone : "" }
          : j.assignedTechnician,
        items: seeMoney
          ? j.items
          : (j.items || []).map((it: any) => ({ ...it, unitRate: null })),
      })),
      projects:
        seeMoney || actorHasPermission(gate.actor, "projects.view")
          ? customer.projects
          : customer.projects.map((pr: any) => ({
              ...pr,
              totalBudget: null,
              contractValue: null,
              invoicedAmount: null,
              paidAmount: null,
            })),
      // Ledger + invoices are billing data: view_financials only.
      customerLedgerEntries: seeMoney ? customer.customerLedgerEntries : [],
      stats: {
        totalJobs,
        completedJobs,
        activeJobs,
        totalProjects: customer.projects.length,
        totalDebits: seeMoney ? totalDebits : null,
        totalCredits: seeMoney ? totalCredits : null,
        ledgerBalance: seeMoney ? ledgerBalance : null,
        totalFeedbackCalls: allFeedbackCalls.length,
      },
      invoices: seeMoney ? customerInvoices : [],
      allFeedbackCalls,
      equipmentHistory,
    });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

// POST: Add a Customer Ledger Entry (payment receipt, manual debit/credit adjustment).
// Always posts a balanced GL journal and the customer sub-ledger row in ONE transaction,
// so the AR control account and the customer sub-ledger cannot drift apart.
const CUSTOMER_ENTRY_TYPES = new Set(["payment", "invoice", "debit_note", "credit_note"]);

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Financial write: accounts permission (was jobs.create_job).
    const gate = requirePermission(req, "accounts.general_ledger");
    if (gate.error) return gate.error;

    // accounts.general_ledger is a view-level key; posting a ledger entry additionally
    // requires the direct journal posting right.
    if (!actorHasPermission(gate.actor, "accounts.post_entries")) {
      return NextResponse.json(
        {
          error: `Forbidden: role '${gate.actor.role}' lacks permission 'accounts.post_entries'`,
          permission: "accounts.post_entries",
          role: gate.actor.role,
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      );
    }

    const { scope, error: branchError } = await branchScopeOrError(req, gate.actor);
    if (branchError) return branchError;
    const branchId = safeStampBranchId(scope);

    const { id } = await params;
    const body = await req.json();
    const { entryType, documentNumber, notes, receivingAccountCode } = body;
    const receiptMode = ["cash", "bank", "wallet"].includes(String(body.receiptMode)) ? (body.receiptMode as ReceiptMode) : null;
    const actorName = gate.actor.name || "Accounts Officer";
    const amount = Math.round(Number(body.amount) * 100) / 100;

    if (!CUSTOMER_ENTRY_TYPES.has(entryType)) {
      return NextResponse.json(
        { error: "Entry type must be payment, invoice, debit_note or credit_note. Opening balances are entered in Setup." },
        { status: 400 }
      );
    }
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) {
      return NextResponse.json({ error: "A positive amount is required." }, { status: 400 });
    }

    const customer = await prisma.customer.findUnique({ where: { id }, select: { id: true, name: true } });
    if (!customer) {
      return NextResponse.json({ error: "Customer not found" }, { status: 404 });
    }

    const isCredit = entryType === "payment" || entryType === "credit_note";
    const debit = isCredit ? 0 : amount;
    const credit = isCredit ? amount : 0;
    const docNo =
      (typeof documentNumber === "string" && documentNumber.trim().slice(0, 64)) ||
      `${entryType === "payment" ? "REC" : "ADJ"}-${Date.now().toString().slice(-8)}`;

    const entry = await prisma.$transaction(async (tx) => {
      const arAccount = await AccountMappingService.resolveAccount({
        transactionType: "customer_payment_receivable",
        prismaClient: tx,
      });
      let contraAccountId: string;
      if (entryType === "payment") {
        // Money can only be received into a cash or bank account; the receipt mode picks it
        // (Cash -> 11101, Bank -> 11103, Wallet -> 11104) unless an account is chosen explicitly.
        const receiving = await CustomerReceiptService.receivingAccount(tx, {
          receivingAccountCode: typeof receivingAccountCode === "string" ? receivingAccountCode.trim() : null,
          mode: receiptMode,
          paymentMethod: body.paymentMethod,
        });
        // On-account payment: settles open invoices (oldest first) and any other AR the customer owes;
        // only the excess becomes an advance (Cr 21105), so AR is never pushed negative.
        await CustomerReceiptService.receiveOnAccount(tx, {
          customerId: customer.id,
          amount,
          receivingAccount: receiving,
          memo: (typeof notes === "string" && notes.trim().slice(0, 300)) || `Customer payment ${docNo} - ${customer.name}`,
          postedBy: actorName,
          documentNumber: docNo,
        });
        return tx.customerLedgerEntry.findFirst({
          where: { customerId: customer.id },
          orderBy: [{ postingDate: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        });
      } else {
        // Credit note = sales return (41201 Sales Returns & Credit Notes); a manual invoice is service
        // revenue; any other debit adjustment is Other Income.
        const revenue = await AccountMappingService.resolveAccount({
          transactionType:
            entryType === "credit_note" ? "sales_return_contra" : entryType === "invoice" ? "job_revenue_repair" : "other_income",
          prismaClient: tx,
        });
        contraAccountId = revenue.id;
      }

      const journal = await AccountsPostingService.post({
        memo: `Customer ${entryType.replace("_", " ")} ${docNo} - ${customer.name}`,
        refType: entryType === "payment" ? "customer_payment" : "customer_adjustment",
        refId: customer.id,
        postedBy: actorName,
        branchId,
        lines: isCredit
          ? [
              { accountId: contraAccountId, debit: amount, credit: 0 },
              { accountId: arAccount.id, debit: 0, credit: amount, partyType: "customer", partyId: customer.id },
            ]
          : [
              { accountId: arAccount.id, debit: amount, credit: 0, partyType: "customer", partyId: customer.id },
              { accountId: contraAccountId, debit: 0, credit: amount },
            ],
        tx,
      });

      return SubLedgerService.recordCustomerEntry({
        customerId: customer.id,
        entryType,
        documentNumber: docNo,
        journalEntryId: journal.id,
        debit,
        credit,
        notes: (typeof notes === "string" && notes.trim().slice(0, 500)) || `Direct customer ${entryType} recorded by ${actorName}`,
        tx,
      });
    });

    if (entry?.id && branchId && (entry as any).branchId !== branchId) {
      await prisma.customerLedgerEntry.update({
        where: { id: entry.id },
        data: { branchId },
      });
      (entry as any).branchId = branchId;
    }

    await AuditService.recordCrudAction({
      actorName,
      actorRole: gate.actor.role,
      actionType: "FINANCIAL",
      entityType: "CustomerLedgerEntry",
      entityId: entry.id,
      entityNumber: docNo,
      description: `Customer Ledger Entry ${docNo} (${entryType}: PKR ${amount}) for customer ${customer.name}`,
      stateAfter: entry,
    });

    return NextResponse.json(entry, { status: 201 });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
