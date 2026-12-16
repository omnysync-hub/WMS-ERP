export const dynamic = "force-dynamic";
import { TaxSettingsService } from "@/lib/tax/TaxSettingsService";
import { computeTax, findRate } from "@/lib/tax/taxConfig";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { SubLedgerService } from "@/lib/services/SubLedgerService";
import { DocumentSequenceService } from "@/lib/services/DocumentSequenceService";
import { generateProjectCode, generateProjectPrNumber } from "@/lib/sequenceUtils";
import { actorHasPermission, requireJobsPermission, resolveJobsActor, type ErpActor } from "@/lib/auth/erpActor";
import { logProcurementActivity } from "@/lib/services/ProcurementService";
import { canViewPrs, isValidPrPriority } from "@/lib/procurement/prRules";
import { CustomerReceiptService } from "@/lib/services/CustomerReceiptService";

// --- Deep-audit 2026-12-16 validation helpers ---
const numOrNaN = (v: unknown) => (v === undefined || v === null || v === "" ? NaN : Number(v));
const isNonNeg = (v: unknown) => Number.isFinite(numOrNaN(v)) && numOrNaN(v) >= 0;
const isPos = (v: unknown) => Number.isFinite(numOrNaN(v)) && numOrNaN(v) > 0;
const isPct = (v: unknown) => isNonNeg(v) && numOrNaN(v) <= 100;
const round2 = (n: number) => Math.round(n * 100) / 100;
const bad = (msg: string) => NextResponse.json({ error: msg }, { status: 400 });
/** Pending change-order BOQ lines (version 0 + CO ref) are not contract BOQ yet. */
const isPendingCoItem = (i: any) => Number(i?.version) === 0 && !!i?.changeOrderRef;
const retentionOf = (project: any) =>
  Number(project?.retentionAmount) > 0
    ? round2(Number(project.retentionAmount))
    : round2(((Number(project?.contractValue) || 0) * (Number(project?.retentionPercent) || 0)) / 100);
const PROJECT_STATUSES = ["planning", "active", "completed", "on_hold"];
const BOQ_CATEGORIES = ["material", "labour", "labor", "subcontract", "equipment", "transport", "petty_cash", "other"];
const DOC_KINDS = ["drawing", "wcc", "mir", "dc", "report", "as_built", "other"];

/**
 * Paid-to-date against a project's invoices, derived from posted
 * customer_payment journals (receipts + advance adjustments). This is the
 * authoritative figure; Project.paidAmount is a maintained cache that
 * older receipt paths never updated (audit H10).
 */
async function projectPaidToDate(projectId: string): Promise<number> {
  const invoices = await prisma.invoice.findMany({ where: { projectId }, select: { id: true } });
  if (!invoices.length) return 0;
  let total = 0;
  for (const inv of invoices) {
    total += await CustomerReceiptService.paidToDate(prisma as any, inv.id).catch(() => 0);
  }
  return round2(Math.max(0, total));
}

/** Completion gate shared by legacy submit_completion and the flow action (audit C1/H8). */
async function completionGateMissing(projectId: string): Promise<string[]> {
  const db = prisma as any;
  const [documents, materials, assets, pettyDays] = await Promise.all([
    prisma.projectDocument.findMany({ where: { projectId } }),
    db.projectMaterialRequest.findMany({ where: { projectId } }),
    db.projectAssetCustody.findMany({ where: { projectId, status: "issued" } }),
    db.projectPettyCashDay.findMany({ where: { projectId, status: { notIn: ["cleared", "claim_paid"] } } }),
  ]);
  const missing: string[] = [];
  // Signed means approved AND signed — a payload signedByName on a pending
  // document is self-certification, not a signed WCC.
  const signedApproved = (kind: string) =>
    documents.some((d: any) => d.kind === kind && d.status === "approved" && (d.signedAt || d.signedByName));
  if (!signedApproved("wcc")) missing.push("Signed WCC (work completion certificate) document");
  const active = materials.filter((m: any) => !["rejected", "returned"].includes(m.status));
  for (const m of active) {
    if (m.status !== "installed" || m.mirStatus !== "approved" || !m.signedDcUrl) {
      missing.push(`Material '${m.title}' is not installed with signed DC + approved MIR (status: ${m.status}, MIR: ${m.mirStatus})`);
    }
  }
  if (assets.length) missing.push(`${assets.length} asset(s) not returned: ${assets.map((a: any) => a.assetName).join(", ")}`);
  if (pettyDays.length) missing.push(`Petty cash not fully closed: ${pettyDays.length} day(s) not cleared / claim paid — finish them in the Petty Cash tab first`);
  return missing;
}


function permissionDenied(actor: ErpActor, what: string) {
  return NextResponse.json(
    {
      error: `Forbidden: role '${actor.role}' lacks permission '${what}'`,
      code: "PERMISSION_DENIED",
      role: actor.role,
    },
    { status: 403 }
  );
}

/**
 * Employee id behind an actor. Mobile actors carry the Employee id directly;
 * web actors carry the ErpUser id, which Employee.erpUserId links back to.
 */
async function resolveActorEmployeeId(actor: ErpActor): Promise<string | null> {
  if (!actor || !actor.id || actor.role === "anonymous") return null;
  const byId = await prisma.employee.findUnique({ where: { id: actor.id }, select: { id: true } });
  if (byId) return byId.id;
  const byUser = await prisma.employee.findUnique({ where: { erpUserId: actor.id }, select: { id: true } });
  return byUser?.id ?? null;
}

/** True when the actor is the assigned Project Manager of this project. */
async function isProjectPM(actor: ErpActor, project: { managerId?: string | null } | null): Promise<boolean> {
  if (!project?.managerId) return false;
  const empId = await resolveActorEmployeeId(actor);
  return !!empId && empId === project.managerId;
}

/** Full single-project payload (existing shape + team/documents/expenses/DOs + money rollups). */
async function fetchProjectDetail(id: string) {
  const project = await prisma.project.findUnique({
    where: { id },
    include: {
      customer: true,
      boqItems: {
        include: { tasks: { include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } } } },
        orderBy: { itemCode: "asc" },
      },
      tasks: {
        include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
        orderBy: [{ startDate: "asc" }, { createdAt: "desc" }],
      },
      changeOrders: {
        orderBy: { createdAt: "desc" },
      },
      milestones: {
        orderBy: { targetDate: "asc" },
      },
      teamMembers: {
        include: { employee: { select: { id: true, name: true, designation: true } } },
        orderBy: { createdAt: "asc" },
      },
      documents: {
        orderBy: { createdAt: "desc" },
      },
      expenses: {
        orderBy: { createdAt: "desc" },
      },
      deliveryOrders: {
        orderBy: { createdAt: "desc" },
      },
    },
  });

  if (!project) return null;

  const [invoices, requisitions] = await Promise.all([
    prisma.invoice.findMany({
      where: { projectId: id },
      orderBy: { createdAt: "desc" },
    }),
    prisma.purchaseRequisition.findMany({
      where: { projectId: id },
      include: { items: true },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const expenses = (project as any).expenses as Array<{ kind: string; amount: number }>;
  const expensesTotal = expenses.filter((e) => e.kind === "expense").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
  const pettyTopups = expenses.filter((e) => e.kind === "petty_topup").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
  // Real petty spends live on petty days/entries (audit C3): legacy
  // petty_spend expense rows are only a fallback for pre-flow projects.
  const pettyEntries = await (prisma as any).projectPettyCashEntry.findMany({ where: { projectId: id }, select: { amount: true } }).catch(() => []);
  const entrySpends = pettyEntries.reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
  const legacySpends = expenses.filter((e) => e.kind === "petty_spend").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
  const pettySpends = entrySpends > 0 ? entrySpends : legacySpends;
  const paidAmount = await projectPaidToDate(id);

  return {
    ...project,
    paidAmount,
    invoices,
    requisitions,
    expensesTotal,
    pettyBalance: round2(pettyTopups - pettySpends),
  };
}

/**
 * Shared billing core for progress invoices and the auditor-approved final bill:
 * sales tax, contract cap, invoice + GL posting + customer sub-ledger, atomically.
 */
async function billProjectInvoice(opts: {
  project: any;
  invoiceAmount: number;
  milestoneId?: string | null;
  milestoneTitle?: string;
  percentage?: number;
  memoLabel: string;
  idempotencyKey?: string | null;
  /** progress/final bills may not consume the retention slice; retention bills may. */
  kind?: "progress" | "final" | "retention";
}): Promise<{ invoice: any } | { errorResponse: NextResponse }> {
  const { project, milestoneId, milestoneTitle, percentage, memoLabel } = opts;
  const projectId = project.id;
  const invoiceAmount = Number(opts.invoiceAmount) || 0;
  if (invoiceAmount <= 0) {
    return { errorResponse: NextResponse.json({ error: "Invoice amount must be greater than zero." }, { status: 400 }) };
  }

  if (!project.customerId) {
    return {
      errorResponse: NextResponse.json(
        { error: "Project billing requires a linked customer so AR and the customer sub-ledger remain synchronized." },
        { status: 400 }
      ),
    };
  }

  // Sales tax on progress bills (Settings > Taxes). The contract/progress figure stays tax-free.
  const { rates: taxRates, policy: taxPolicy } = await TaxSettingsService.load();
  const projectRate =
    taxPolicy.projects.enabled && !project.customer?.taxExempt ? findRate(taxRates, taxPolicy.projects.rateCode) : null;
  const projectTax = computeTax({
    gross: invoiceAmount,
    ratePercent: projectRate?.rate || 0,
    inclusive: taxPolicy.projects.pricesIncludeTax,
    applyAfterDiscount: true,
    rounding: taxPolicy.rounding,
  });
  const projectTaxAccount =
    projectTax.tax > 0 && projectRate ? await TaxSettingsService.accountFor(projectRate, "sales_tax_payable") : null;
  const billedTotal = projectTax.total;

  try {
    const invoice = await prisma.$transaction(async (tx) => {
      // Idempotency: a milestone can be billed only once (conditional claim inside the tx).
      if (milestoneId) {
        const claimedMilestone = await tx.projectMilestone.updateMany({
          where: { id: milestoneId, projectId, status: { not: "billed" } },
          data: { status: "billed", billedAt: new Date() },
        });
        if (claimedMilestone.count !== 1) {
          throw new BillingConflict("This milestone has already been billed (or does not belong to this project).");
        }
      }
      // Caps (re-read inside the tx): never beyond contract; progress/final
      // bills stop at contract minus retention so the retention slice stays
      // billable after the defect period (audit C2).
      const fresh = await tx.project.findUnique({ where: { id: projectId } });
      const contract = Number(fresh?.contractValue) || 0;
      const alreadyInvoiced = Number(fresh?.invoicedAmount) || 0;
      const retention = retentionOf(fresh);
      const kind = opts.kind || "progress";
      const cap = kind === "retention" ? contract : Math.max(0, contract - retention);
      if (contract > 0 && alreadyInvoiced + invoiceAmount > cap + 0.01) {
        throw new BillingConflict(
          kind === "retention"
            ? `Invoice would exceed the contract value: already invoiced PKR ${alreadyInvoiced.toLocaleString()} of PKR ${contract.toLocaleString()}.`
            : `Invoice would exceed the billable amount before retention: already invoiced PKR ${alreadyInvoiced.toLocaleString()} of PKR ${cap.toLocaleString()} (contract PKR ${contract.toLocaleString()} minus retention PKR ${retention.toLocaleString()}). Retention is billed separately after the defect period.`
        );
      }
      if (kind === "retention" && retention > 0) {
        const billedRetention = await tx.projectMilestone.aggregate({
          where: { projectId, title: "Retention release", status: "billed", ...(milestoneId ? { id: { not: milestoneId } } : {}) },
          _sum: { amount: true },
        });
        if ((Number(billedRetention._sum.amount) || 0) + invoiceAmount > retention + 0.01) {
          throw new BillingConflict(`Retention billed would exceed the retention held (PKR ${retention.toLocaleString()}).`);
        }
      }
      const [arAccount, revAccount] = await Promise.all([
        AccountMappingService.resolveAccount({
          transactionType: "job_revenue_receivable",
          prismaClient: tx,
        }),
        AccountMappingService.resolveAccount({
          transactionType: "job_revenue_sales",
          prismaClient: tx,
        }),
      ]);
      const invoiceNumber = await DocumentSequenceService.nextInvoiceNumber(tx);
      const createdInvoice = await tx.invoice.create({
        data: {
          invoiceNumber,
          projectId,
          customerId: project.customerId,
          customerName: project.customer?.name || "Client",
          amount: billedTotal,
          status: "unpaid",
          taxApplied: true,
          subtotal: invoiceAmount,
          taxAmount: projectTax.tax,
          taxRate: projectTax.tax > 0 ? projectTax.ratePercent : 0,
          taxCode: projectTax.tax > 0 ? projectRate?.code ?? null : null,
          taxName: projectTax.tax > 0 ? projectRate?.name ?? null : null,
          taxInclusive: projectTax.tax > 0 ? projectTax.inclusive : false,
        },
      });

      await tx.project.update({
        where: { id: projectId },
        data: { invoicedAmount: { increment: invoiceAmount } },
      });
      if (milestoneId) {
        await tx.projectMilestone.update({
          where: { id: milestoneId },
          data: { status: "billed", invoiceNumber, billedAt: new Date() },
        });
      } else if (milestoneTitle) {
        await tx.projectMilestone.create({
          data: {
            projectId,
            title: milestoneTitle,
            percentage: Number(percentage) || 0,
            amount: invoiceAmount,
            status: "billed",
            invoiceNumber,
            billedAt: new Date(),
          },
        });
      }

      const entry = await AccountsPostingService.post({
        memo: `${memoLabel} ${invoiceNumber} for Project: "${project.name}"`,
        refType: "project_revenue",
        refId: createdInvoice.id,
        idempotencyKey: opts.idempotencyKey ?? (milestoneId ? `project_milestone_bill:${milestoneId}` : null),
        postedBy: "Project Billing System",
        lines: [
          { accountId: arAccount.id, debit: billedTotal, credit: 0 },
          { accountId: revAccount.id, debit: 0, credit: Math.round((billedTotal - (projectTaxAccount ? projectTax.tax : 0)) * 100) / 100 },
          ...(projectTaxAccount ? [{ accountId: projectTaxAccount.id, debit: 0, credit: projectTax.tax }] : []),
        ],
        tx,
      });
      await SubLedgerService.recordCustomerEntry({
        customerId: project.customerId!,
        entryType: "invoice",
        documentNumber: invoiceNumber,
        journalEntryId: entry.id,
        debit: billedTotal,
        credit: 0,
        notes: `${memoLabel} invoice for Project: ${project.name}`,
        tx,
      });
      // Advance adjustment (audit C2/H10): any customer advance on the books
      // settles against this invoice now (Dr 21105 / Cr AR), and the project
      // paid/advance-adjusted caches move with it.
      await CustomerReceiptService.applyAdvancesToInvoice(tx as any, {
        invoiceId: createdInvoice.id,
        postedBy: "Project Billing System",
      });
      return createdInvoice;
    });

    return { invoice };
  } catch (e: any) {
    if (e instanceof BillingConflict) return { errorResponse: NextResponse.json({ error: e.message }, { status: 409 }) };
    throw e;
  }
}

async function projectDeleteGuard(projectId: string): Promise<NextResponse | null> {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { invoicedAmount: true, paidAmount: true, stage: true, completionStatus: true } as any });
  if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  const invoiceCount = await prisma.invoice.count({ where: { projectId } });
  if (invoiceCount > 0 || Number((project as any).invoicedAmount) > 0 || Number((project as any).paidAmount) > 0) {
    return bad("A project with invoices / receipts cannot be deleted (GL and customer ledger would orphan). Close it instead.");
  }
  if (["billed", "closed", "warranty"].includes(String((project as any).stage))) {
    return bad(`A project at stage '${(project as any).stage}' cannot be deleted.`);
  }
  return null;
}

export async function GET(req: NextRequest) {
  // Projects are their own module (client role spec): read access is
  // projects.view, NOT the jobs directory key. Actors without it fall back
  // to PM / team membership scoping below. (Battery finding 2026-11-17:
  // the jobs.view_directory fallback let the job-creation-only Creator role
  // read every project.)
  const gate = await requireJobsPermission(req, "projects.view");
  try {
    const { searchParams } = new URL(req.url);
    const search = searchParams.get("search");
    const status = searchParams.get("status");
    const id = searchParams.get("id");

    // Actors without projects.view fall back to PM / team membership scoping.
    const canViewAll = !gate.error;
    let memberEmployeeId: string | null = null;
    if (!canViewAll) {
      // Auth failures (401/503 from token verification) are not curable by membership.
      if (!gate.error || gate.error.status !== 403) return gate.error;
      memberEmployeeId = await resolveActorEmployeeId(gate.actor);
      if (!memberEmployeeId) return gate.error;
    }

    if (id) {
      const detail = await fetchProjectDetail(id);
      if (!detail) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
      if (!canViewAll) {
        const isMember =
          detail.managerId === memberEmployeeId ||
          ((detail as any).teamMembers || []).some((m: any) => m.employeeId === memberEmployeeId);
        if (!isMember) return gate.error;
      }
      // Rights model: PRs are invisible to purchasing/accountant etc. — the
      // project payload must not embed requisitions for them.
      if (!canViewPrs((k) => actorHasPermission(gate.actor, k))) {
        return NextResponse.json({ ...detail, requisitions: [] });
      }
      return NextResponse.json(detail);
    }

    const where: any = {};
    if (status && status !== "ALL") {
      where.status = status;
    }

    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { name: { contains: q, mode: "insensitive" } },
        { projectNumber: { contains: q, mode: "insensitive" } },
        { customer: { name: { contains: q, mode: "insensitive" } } },
      ];
    }

    if (!canViewAll) {
      const membership = {
        OR: [{ managerId: memberEmployeeId }, { teamMembers: { some: { employeeId: memberEmployeeId } } }],
      };
      if (where.OR) {
        where.AND = [{ OR: where.OR }, membership];
        delete where.OR;
      } else {
        where.AND = [membership];
      }
    }

    const projects = await prisma.project.findMany({
      where,
      include: {
        customer: true,
        boqItems: {
          include: { tasks: true },
          orderBy: { itemCode: "asc" },
        },
        tasks: {
          include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
          orderBy: { createdAt: "desc" },
        },
        changeOrders: {
          orderBy: { createdAt: "desc" },
        },
        milestones: {
          orderBy: { targetDate: "asc" },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return NextResponse.json(projects);
  } catch (err: any) {
    console.error("Error in GET /api/projects:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return resolved.error;
  const actor = resolved.actor;
  if (!actor.role || actor.role === "anonymous") {
    return NextResponse.json(
      {
        error:
          "Forbidden: missing actor role. Send x-actor-role (and optionally x-actor-name / x-user-id) or a mobile Bearer token.",
        code: "PERMISSION_DENIED",
      },
      { status: 403 }
    );
  }
  const has = (key: string) => actorHasPermission(actor, key);
  try {
    const body = await req.json();
    const { action, ...payload } = body;

    // ==========================================
    // 1. DIRECT PROCUREMENT LINKING
    // ==========================================
    if (action === "create_requisition_from_boq") {
      // This creates a purchase requisition, so it follows PR-create rights
      // (storekeeper only) — projects.manage must not bypass that model.
      if (!has("procurement.pr.create")) {
        return permissionDenied(actor, "procurement.pr.create");
      }
      const { projectId, boqItemIds, department, priority, dateRequired, notes } = payload;
      if (!projectId || !boqItemIds || !Array.isArray(boqItemIds) || boqItemIds.length === 0) {
        return NextResponse.json({ error: "Project ID and at least one BOQ item are required." }, { status: 400 });
      }
      if (new Set(boqItemIds).size !== boqItemIds.length) {
        return NextResponse.json({ error: "Duplicate BOQ items are not allowed." }, { status: 400 });
      }
      if (priority && !isValidPrPriority(priority)) {
        return NextResponse.json({ error: `Invalid priority '${priority}'. Use Low, Normal, High, or Urgent.` }, { status: 400 });
      }
      const parsedDateRequired = dateRequired ? new Date(dateRequired) : null;
      if (parsedDateRequired && Number.isNaN(parsedDateRequired.getTime())) {
        return NextResponse.json({ error: "Date required must be a valid date." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
      let requisition: any;
      try {
        requisition = await prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `proc-boq-pr:${projectId}`);
          const boqItems = await tx.bOQItem.findMany({ where: { id: { in: boqItemIds } } });
          if (boqItems.length !== boqItemIds.length) {
            throw Object.assign(new Error("BOQ item not found."), { status: 404 });
          }
          const foreign = boqItems.filter((b) => b.projectId !== projectId);
          if (foreign.length) {
            throw Object.assign(new Error("BOQ item does not belong to this project."), { status: 400 });
          }
          for (const b of boqItems) {
            if (!(b.plannedQty > 0) || !(b.unitRate >= 0)) {
              throw Object.assign(new Error(`BOQ item '${b.description}' has an invalid quantity or rate and cannot be requisitioned.`), { status: 400 });
            }
          }
          const already = await tx.purchaseRequisitionItem.findFirst({
            where: { boqItemId: { in: boqItemIds }, pr: { status: { notIn: ["void", "rejected"] } } },
            include: { pr: { select: { prNumber: true } } },
          });
          if (already) {
            throw Object.assign(new Error(`BOQ item is already requisitioned on ${already.pr.prNumber}. It cannot be requisitioned again.`), { status: 409 });
          }
          const prNumber = await generateProjectPrNumber(tx);
          const created = await tx.purchaseRequisition.create({
            data: {
              prNumber,
              // Requester is the signed actor, never a client-supplied name.
              requestedBy: actor.name,
              department: department || "HVAC Project Execution",
              site: `${project.name} (${project.projectNumber})`,
              dateRequired: parsedDateRequired,
              projectCode: project.projectNumber,
              projectId: project.id,
              priority: priority || "Normal",
              notes: notes || `Direct procurement requisition generated from BOQ items for project ${project.projectNumber}`,
              status: "draft",
              items: {
                create: boqItems.map((item) => ({
                  boqItemId: item.id,
                  itemCode: item.itemCode,
                  description: item.description,
                  quantity: item.plannedQty,
                  unit: item.unit,
                  estimatedPrice: item.unitRate,
                })),
              },
            },
            include: { items: true },
          });
          await tx.bOQItem.updateMany({
            where: { id: { in: boqItemIds }, projectId },
            data: { status: "procuring" },
          });
          return created;
        }, { maxWait: 10000, timeout: 30000 });
      } catch (err: any) {
        if (typeof err?.status === "number") {
          return NextResponse.json({ error: err.message }, { status: err.status });
        }
        if (err?.code === "P2002") {
          return NextResponse.json({ error: "This requisition already exists. Refresh and retry." }, { status: 409 });
        }
        throw err;
      }
      await logProcurementActivity({
        entityType: "PurchaseRequisition",
        entityId: requisition.id,
        entityNumber: requisition.prNumber,
        action: `Purchase requisition ${requisition.prNumber} saved as draft from project BOQ by ${actor.name}`,
        actorName: actor.name,
        actorRole: actor.role,
        actorId: actor.id,
      });
      return NextResponse.json(requisition, { status: 201 });
    }

    // ==========================================
    // 2. MILESTONE & PROGRESS BILLING
    // ==========================================
    if (action === "generate_progress_invoice") {
      // Progress billing is a manage action. projects.create_bill alone is
      // the auditor's final-bill key and must not progress-bill (audit C2).
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage' (progress billing; auditor create_bill covers the final bill only");
      const { projectId, milestoneId, amount } = payload;
      if (!projectId || !milestoneId) {
        return NextResponse.json({ error: "Project ID and milestoneId are required — progress invoices bill a defined milestone at its exact amount." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId }, include: { customer: true } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if ((project as any).boqStatus !== "approved") {
        return bad(`Progress billing needs an approved BOQ (current BOQ status: '${(project as any).boqStatus}').`);
      }
      const stage = String((project as any).stage || "");
      if (!["assigned", "in_execution", "work_completed", "audit"].includes(stage)) {
        return bad(`Progress billing is not allowed at stage '${stage}'. The project must be awarded / in execution first.`);
      }
      const milestone = await prisma.projectMilestone.findFirst({ where: { id: milestoneId, projectId } });
      if (!milestone) return NextResponse.json({ error: "Milestone not found on this project." }, { status: 404 });
      if (milestone.status === "billed" || milestone.status === "paid") {
        return NextResponse.json({ error: "This milestone has already been billed." }, { status: 409 });
      }
      const milestoneAmount = round2(Number(milestone.amount) || 0);
      if (!(milestoneAmount > 0)) return bad("Milestone amount must be greater than zero before billing.");
      if (amount !== undefined && amount !== null && Math.abs(round2(Number(amount)) - milestoneAmount) > 0.01) {
        return bad(`Invoice amount must equal the milestone amount (PKR ${milestoneAmount.toLocaleString()}). Edit the milestone first if the certified amount changed.`);
      }
      const isRetention = milestone.title === "Retention release";
      if (isRetention) {
        if (!["auditor_approved", "billed"].includes(String((project as any).completionStatus)) || (project as any).auditStatus !== "cleared") {
          return bad("Retention can only be billed after completion audit is cleared.");
        }
        const defectEnd = (project as any).defectPeriodEnd ? new Date((project as any).defectPeriodEnd) : null;
        if (defectEnd && defectEnd.getTime() > Date.now() && !payload.force) {
          return bad(`Defect period ends ${defectEnd.toISOString().slice(0, 10)} — retention is not due yet.`);
        }
        if (retentionOf(project) > 0 && Math.abs(milestoneAmount - retentionOf(project)) > 0.01) {
          return bad(`Retention milestone amount must equal retention held (PKR ${retentionOf(project).toLocaleString()}).`);
        }
      }
      const result = await billProjectInvoice({
        project,
        invoiceAmount: milestoneAmount,
        milestoneId,
        memoLabel: isRetention ? "Retention release" : "Progress billing",
        kind: isRetention ? "retention" : "progress",
      });
      if ("errorResponse" in result) return result.errorResponse;
      return NextResponse.json({ invoice: result.invoice, message: "Progress billing invoice generated successfully" }, { status: 201 });
    }

    // ==========================================
    // 3. CHANGE ORDERS & BOQ REVISIONS
    // ==========================================
    if (action === "create_change_order") {
      const { projectId, title, description, requestedBy, amountImpact, daysImpact, newBoqItems = [] } = payload;
      if (!projectId || !title || !String(title).trim()) {
        return NextResponse.json({ error: "Project ID and change order title are required." }, { status: 400 });
      }
      if (!Number.isFinite(numOrNaN(amountImpact)) || Math.abs(numOrNaN(amountImpact)) > 1_000_000_000) {
        return NextResponse.json({ error: "Invalid amount impact." }, { status: 400 });
      }
      const amount = round2(numOrNaN(amountImpact));
      if (daysImpact !== undefined && !Number.isFinite(numOrNaN(daysImpact))) return bad("Invalid days impact.");
      const days = Math.trunc(numOrNaN(daysImpact) || 0);
      const coItems: any[] = Array.isArray(newBoqItems) ? newBoqItems.filter((i: any) => i?.description?.trim()) : [];
      let itemsTotal = 0;
      for (const item of coItems) {
        if (!isPos(item.plannedQty) || !isNonNeg(item.unitRate)) {
          return bad(`Change order line '${item.description}' needs quantity > 0 and rate >= 0.`);
        }
        if (item.category && !BOQ_CATEGORIES.includes(String(item.category))) return bad(`Invalid BOQ category '${item.category}'.`);
        itemsTotal = round2(itemsTotal + Number(item.plannedQty) * Number(item.unitRate));
      }
      if (coItems.length && Math.abs(itemsTotal - amount) > 0.01) {
        return bad(`Change order lines sum to PKR ${itemsTotal.toLocaleString()} but amount impact is PKR ${amount.toLocaleString()}. They must match.`);
      }

      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, projectNumber: true, managerId: true } });
      if (!project) {
        return NextResponse.json({ error: "Project not found." }, { status: 404 });
      }
      if (!has("projects.manage") && !(await isProjectPM(actor, project))) {
        return permissionDenied(actor, "projects.manage' (or be the project manager");
      }

      // Change orders are created PENDING; budget/contract/BOQ change only on approval.
      // Numbering: per-project sequence, prefixed with the project number because changeNumber is
      // globally unique. A unique-constraint collision (concurrent create) retries with the next number.
      let changeOrder = null;
      for (let attempt = 0; attempt < 5 && !changeOrder; attempt++) {
        const coCount = await prisma.bOQChangeOrder.count({ where: { projectId } });
        const changeNumber = `${project.projectNumber}-CO-${String(coCount + 1 + attempt).padStart(2, "0")}`;
        try {
          changeOrder = await prisma.bOQChangeOrder.create({
            data: {
              projectId,
              changeNumber,
              title: String(title).trim().slice(0, 200),
              description: typeof description === "string" ? description.trim().slice(0, 4000) : "",
              requestedBy: typeof requestedBy === "string" && requestedBy.trim() ? requestedBy.trim().slice(0, 120) : "Client Representative",
              amountImpact: amount,
              daysImpact: days,
              status: "pending_client",
              approvedAt: null,
            },
          });
        } catch (e: any) {
          if (e?.code !== "P2002") throw e;
        }
      }
      if (!changeOrder) {
        return NextResponse.json({ error: "Could not allocate a change order number. Please retry." }, { status: 409 });
      }

      // Proposed BOQ lines are stored as pending, tagged with the CO, and only become part of the
      // revision when the CO is approved.
      if (coItems.length > 0) {
        for (let i = 0; i < coItems.length; i++) {
          const item = coItems[i];
          if (item?.description?.trim()) {
            await prisma.bOQItem.create({
              data: {
                projectId,
                itemCode: item.itemCode?.trim() || `${changeOrder.changeNumber}-${String(i + 1).padStart(2, "0")}`,
                description: item.description.trim(),
                unit: item.unit?.trim() || "unit",
                plannedQty: Number(item.plannedQty) || 1,
                unitRate: Number(item.unitRate) || 0,
                category: item.category || "material",
                version: 0, // set to the new revision on approval
                changeOrderRef: changeOrder.changeNumber,
                status: "pending",
              },
            });
          }
        }
      }

      return NextResponse.json(changeOrder, { status: 201 });
    }

    if (action === "approve_change_order" || action === "reject_change_order") {
      if (!actorHasPermission(actor, "projects.approve_change_order")) {
        return NextResponse.json(
          { error: "Forbidden: approving change orders requires a manager.", code: "PERMISSION_DENIED" },
          { status: 403 }
        );
      }
      const { changeOrderId } = payload;
      if (!changeOrderId) return NextResponse.json({ error: "changeOrderId is required." }, { status: 400 });
      const approve = action === "approve_change_order";

      try {
        const result = await prisma.$transaction(async (tx) => {
          const co = await tx.bOQChangeOrder.findUnique({ where: { id: changeOrderId } });
          if (!co) throw new BillingConflict("Change order not found.");
          const claimed = await tx.bOQChangeOrder.updateMany({
            where: { id: co.id, status: { in: ["draft", "pending_client"] } },
            data: approve ? { status: "approved", approvedAt: new Date() } : { status: "rejected" },
          });
          if (claimed.count !== 1) throw new BillingConflict(`Change order ${co.changeNumber} is already ${co.status}.`);
          if (!approve) {
            await tx.bOQItem.deleteMany({ where: { projectId: co.projectId, changeOrderRef: co.changeNumber, version: 0 } });
            return tx.bOQChangeOrder.findUnique({ where: { id: co.id } });
          }
          const before = await tx.project.findUnique({ where: { id: co.projectId }, select: { contractValue: true, invoicedAmount: true, totalBudget: true } });
          const newContract = round2((Number(before?.contractValue) || 0) + co.amountImpact);
          if (newContract < 0 || newContract + 0.01 < (Number(before?.invoicedAmount) || 0)) {
            throw new BillingConflict(`Approving this change order would take the contract to PKR ${newContract.toLocaleString()}, below the amount already invoiced (PKR ${(Number(before?.invoicedAmount) || 0).toLocaleString()}).`);
          }
          const project = await tx.project.update({
            where: { id: co.projectId },
            data: {
              revision: { increment: 1 },
              totalBudget: Math.max(0, round2((Number(before?.totalBudget) || 0) + co.amountImpact)),
              contractValue: newContract,
            },
            select: { revision: true },
          });
          await tx.bOQItem.updateMany({
            where: { projectId: co.projectId, changeOrderRef: co.changeNumber, version: 0 },
            data: { version: project.revision },
          });
          return tx.bOQChangeOrder.findUnique({ where: { id: co.id } });
        });
        return NextResponse.json(result);
      } catch (e: any) {
        if (e instanceof BillingConflict) return NextResponse.json({ error: e.message }, { status: 409 });
        throw e;
      }
    }

    // ==========================================
    // 4. BOQ PROGRESS & ACTUAL COST TRACKING
    // ==========================================
    if (action === "update_boq_progress") {
      const { boqItemId, completedQty, actualQty, actualCost, status, category } = payload;
      if (!boqItemId) {
        return NextResponse.json({ error: "BOQ Item ID is required." }, { status: 400 });
      }

      const item = await prisma.bOQItem.findUnique({
        where: { id: boqItemId },
        include: { project: { select: { id: true, managerId: true } } },
      });
      if (!item) {
        return NextResponse.json({ error: "BOQ item not found." }, { status: 404 });
      }
      const pm = await isProjectPM(actor, item.project);
      if (!has("projects.tasks") && !pm) return permissionDenied(actor, "projects.tasks' (or be the project manager");
      for (const [field, v] of [["completedQty", completedQty], ["actualQty", actualQty], ["actualCost", actualCost]] as const) {
        if (v !== undefined && !isNonNeg(v)) return bad(`${field} must be a number >= 0.`);
      }
      if (completedQty !== undefined && item.plannedQty > 0 && Number(completedQty) > item.plannedQty) {
        return bad(`completedQty cannot exceed planned quantity (${item.plannedQty}). Raise a change order / revision first.`);
      }
      if (category !== undefined && !BOQ_CATEGORIES.includes(String(category))) return bad(`Invalid BOQ category '${category}'.`);
      if (status !== undefined && !["pending", "procuring", "in_progress", "completed"].includes(String(status))) return bad(`Invalid BOQ item status '${status}'.`);

      // Overrun rule: actual usage above the BOQ norm (plannedQty) needs PM / approver
      // authority. Without it, the actuals are parked as pending until approved.
      if (actualQty !== undefined) {
        const requestedQty = Number(actualQty) || 0;
        const requestedCost = actualCost !== undefined ? Number(actualCost) || 0 : item.actualCost;
        const quotedCost = (Number((item as any).costRate) || 0) > 0 ? item.plannedQty * Number((item as any).costRate) : item.plannedQty * item.unitRate;
        const exceeds =
          (item.plannedQty > 0 && requestedQty > item.plannedQty) ||
          (quotedCost > 0 && requestedCost > quotedCost + 0.01);
        if (exceeds && !pm && !has("projects.approve_overrun")) {
          const parked = await prisma.bOQItem.update({
            where: { id: boqItemId },
            data: { pendingActualQty: requestedQty, pendingActualCost: requestedCost, overrunStatus: "pending" },
            include: { tasks: true },
          });
          return NextResponse.json({
            success: true,
            parked: true,
            message: `Actuals exceed the BOQ norm (qty ${requestedQty}/${item.plannedQty}, cost PKR ${requestedCost.toLocaleString()}); parked for PM/Manager overrun approval.`,
            boqItem: parked,
          });
        }
        if (exceeds) {
          const applied = await prisma.bOQItem.update({
            where: { id: boqItemId },
            data: {
              actualQty: requestedQty,
              actualCost: requestedCost,
              pendingActualQty: null,
              pendingActualCost: null,
              overrunStatus: "approved",
              ...(completedQty !== undefined ? { completedQty: Number(completedQty) } : {}),
              ...(status !== undefined ? { status } : {}),
              ...(category !== undefined ? { category } : {}),
            },
            include: { tasks: true },
          });
          return NextResponse.json(applied);
        }
      }

      if (actualCost !== undefined && actualQty === undefined) {
        const quotedCost = (Number((item as any).costRate) || 0) > 0 ? item.plannedQty * Number((item as any).costRate) : item.plannedQty * item.unitRate;
        if (quotedCost > 0 && Number(actualCost) > quotedCost + 0.01 && !pm && !has("projects.approve_overrun")) {
          const parked = await prisma.bOQItem.update({
            where: { id: boqItemId },
            data: { pendingActualQty: item.actualQty, pendingActualCost: Number(actualCost), overrunStatus: "pending" },
            include: { tasks: true },
          });
          return NextResponse.json({ success: true, parked: true, message: `Actual cost PKR ${Number(actualCost).toLocaleString()} exceeds quoted PKR ${quotedCost.toLocaleString()}; parked for PM/Manager overrun approval.`, boqItem: parked });
        }
      }
      const updateData: any = {};
      if (completedQty !== undefined) updateData.completedQty = Number(completedQty);
      if (actualQty !== undefined) updateData.actualQty = Number(actualQty);
      if (actualCost !== undefined) updateData.actualCost = Number(actualCost);
      if (status !== undefined) updateData.status = status;
      if (category !== undefined) updateData.category = category;

      const updated = await prisma.bOQItem.update({
        where: { id: boqItemId },
        data: updateData,
        include: { tasks: true },
      });

      return NextResponse.json(updated);
    }

    // ==========================================
    // 5. GANTT & TASK SCHEDULING
    // ==========================================
    if (action === "update_task_gantt") {
      const { taskId, id, startDate, dueDate, estimatedHours, actualHours, progressPercent, priority, dependencies, status } = payload;
      const targetId = taskId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Task ID is required." }, { status: 400 });
      }
      const ganttTask = await prisma.projectTask.findUnique({
        where: { id: targetId },
        select: { project: { select: { managerId: true } } },
      });
      if (!ganttTask) {
        return NextResponse.json({ error: "Task not found." }, { status: 404 });
      }
      if (!has("projects.tasks") && !(await isProjectPM(actor, ganttTask.project))) {
        return permissionDenied(actor, "projects.tasks' (or be the project manager");
      }

      const updateData: any = {};
      if (startDate !== undefined) updateData.startDate = startDate ? new Date(startDate) : null;
      if (dueDate !== undefined) updateData.dueDate = dueDate ? new Date(dueDate) : null;
      if (estimatedHours !== undefined && !isNonNeg(estimatedHours)) return bad("estimatedHours must be >= 0.");
      if (actualHours !== undefined && !isNonNeg(actualHours)) return bad("actualHours must be >= 0.");
      if (progressPercent !== undefined && !isPct(progressPercent)) return bad("progressPercent must be between 0 and 100.");
      if (estimatedHours !== undefined) updateData.estimatedHours = Number(estimatedHours) || 0;
      if (actualHours !== undefined) updateData.actualHours = Number(actualHours) || 0;
      if (progressPercent !== undefined) updateData.progressPercent = Math.min(100, Math.max(0, Number(progressPercent) || 0));
      if (priority !== undefined) updateData.priority = priority;
      if (dependencies !== undefined) updateData.dependencies = typeof dependencies === "string" ? dependencies : JSON.stringify(dependencies);
      if (status !== undefined) updateData.status = status;

      const task = await prisma.projectTask.update({
        where: { id: targetId },
        data: updateData,
        include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
      });

      return NextResponse.json(task);
    }

    // ==========================================
    // 6. MILESTONES CRUD
    // ==========================================
    if (action === "create_milestone") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { projectId, title, description, percentage, amount, targetDate } = payload;
      if (!projectId || !title || !String(title).trim()) {
        return NextResponse.json({ error: "Project ID and title are required." }, { status: 400 });
      }
      if (String(title).trim() === "Retention release") return bad("Retention milestone is created by the retention action, not manually.");
      if (!isPct(percentage ?? 0)) return bad("Milestone percentage must be between 0 and 100.");
      if (!isPos(amount)) return bad("Milestone amount must be greater than zero.");
      if (targetDate && Number.isNaN(new Date(targetDate).getTime())) return bad("targetDate must be a valid date.");
      const msProject = await prisma.project.findUnique({ where: { id: projectId }, select: { contractValue: true } });
      if (!msProject) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      const siblings = await prisma.projectMilestone.findMany({ where: { projectId, title: { not: "Retention release" } }, select: { percentage: true, amount: true } });
      const pctSum = siblings.reduce((a: number, m: any) => a + (Number(m.percentage) || 0), 0) + Number(percentage || 0);
      if (pctSum > 100.01) return bad(`Milestone percentages would sum to ${round2(pctSum)}% (max 100%).`);
      const amtSum = siblings.reduce((a: number, m: any) => a + (Number(m.amount) || 0), 0) + Number(amount);
      if (msProject.contractValue > 0 && amtSum > msProject.contractValue + 0.01) {
        return bad(`Milestone amounts would sum to PKR ${round2(amtSum).toLocaleString()}, above contract PKR ${msProject.contractValue.toLocaleString()}.`);
      }
      const milestone = await prisma.projectMilestone.create({
        data: {
          projectId,
          title: title.trim(),
          description: description?.trim() || "",
          percentage: Number(percentage) || 0,
          amount: Number(amount) || 0,
          targetDate: targetDate ? new Date(targetDate) : null,
          status: "pending",
        },
      });

      return NextResponse.json(milestone, { status: 201 });
    }

    if (action === "update_milestone") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { milestoneId, id, title, description, percentage, amount, targetDate, status } = payload;
      const targetId = milestoneId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Milestone ID is required." }, { status: 400 });
      }

      const existingMs = await prisma.projectMilestone.findUnique({ where: { id: targetId } });
      if (!existingMs) return NextResponse.json({ error: "Milestone not found." }, { status: 404 });
      if (existingMs.status === "billed" || existingMs.status === "paid") return bad("A billed milestone cannot be edited.");
      if (percentage !== undefined && !isPct(percentage)) return bad("Milestone percentage must be between 0 and 100.");
      if (amount !== undefined && !isPos(amount)) return bad("Milestone amount must be greater than zero.");
      if (targetDate && Number.isNaN(new Date(targetDate).getTime())) return bad("targetDate must be a valid date.");
      if (status !== undefined && !["pending", "ready_to_bill"].includes(String(status))) {
        return bad("Milestone status can only be set to pending/ready_to_bill here; billed/paid come from billing and receipts.");
      }
      if (title !== undefined && String(title).trim() === "Retention release" && existingMs.title !== "Retention release") return bad("Retention milestone is created by the retention action, not manually.");
      const msSiblings = await prisma.projectMilestone.findMany({ where: { projectId: existingMs.projectId, id: { not: targetId }, title: { not: "Retention release" } }, select: { percentage: true, amount: true } });
      const newPct = percentage !== undefined ? Number(percentage) : existingMs.percentage;
      const newAmt = amount !== undefined ? Number(amount) : existingMs.amount;
      if (existingMs.title !== "Retention release") {
        if (msSiblings.reduce((a: number, m: any) => a + (Number(m.percentage) || 0), 0) + newPct > 100.01) return bad("Milestone percentages would sum above 100%.");
        const proj = await prisma.project.findUnique({ where: { id: existingMs.projectId }, select: { contractValue: true } });
        if (proj && proj.contractValue > 0 && msSiblings.reduce((a: number, m: any) => a + (Number(m.amount) || 0), 0) + newAmt > proj.contractValue + 0.01) return bad("Milestone amounts would sum above the contract value.");
      }
      const updateData: any = {};
      if (title !== undefined) updateData.title = String(title).trim();
      if (description !== undefined) updateData.description = description?.trim() || "";
      if (percentage !== undefined) updateData.percentage = Number(percentage) || 0;
      if (amount !== undefined) updateData.amount = Number(amount) || 0;
      if (targetDate !== undefined) updateData.targetDate = targetDate ? new Date(targetDate) : null;
      if (status !== undefined) updateData.status = status;

      const milestone = await prisma.projectMilestone.update({
        where: { id: targetId },
        data: updateData,
      });

      return NextResponse.json(milestone);
    }

    if (action === "delete_milestone") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { milestoneId, id } = payload;
      const targetId = milestoneId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Milestone ID is required." }, { status: 400 });
      }

      const delMs = await prisma.projectMilestone.findUnique({ where: { id: targetId }, select: { status: true, invoiceNumber: true } });
      if (!delMs) return NextResponse.json({ error: "Milestone not found." }, { status: 404 });
      if (delMs.status === "billed" || delMs.status === "paid" || delMs.invoiceNumber) return bad("A billed milestone cannot be deleted.");
      await prisma.projectMilestone.delete({ where: { id: targetId } });
      return NextResponse.json({ success: true, deletedId: targetId });
    }

    // ==========================================
    // 7. TASK ACTIONS (Existing)
    // ==========================================
    if (action === "create_task") {
      const { projectId, boqItemId, title, description, assignedTechnicianId, status, startDate, dueDate, estimatedHours, priority } = payload;
      if (!projectId || !title) {
        return NextResponse.json({ error: "Project ID and task title are required." }, { status: 400 });
      }
      if (estimatedHours !== undefined && !isNonNeg(estimatedHours)) return bad("estimatedHours must be >= 0.");
      if (status !== undefined && !["Created", "Assigned", "InProgress", "Completed", "Verified"].includes(String(status))) return bad(`Invalid task status '${status}'.`);
      for (const d of [startDate, dueDate]) if (d && Number.isNaN(new Date(d).getTime())) return bad("Task dates must be valid.");
      const taskProject = await prisma.project.findUnique({ where: { id: projectId }, select: { managerId: true } });
      if (!taskProject) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (boqItemId) {
        const bi = await prisma.bOQItem.findFirst({ where: { id: boqItemId, projectId }, select: { id: true } });
        if (!bi) return bad("BOQ item does not belong to this project.");
      }
      if (!has("projects.tasks") && !(await isProjectPM(actor, taskProject))) {
        return permissionDenied(actor, "projects.tasks' (or be the project manager");
      }
      const task = await prisma.projectTask.create({
        data: {
          projectId,
          boqItemId: boqItemId || null,
          title: title.trim(),
          description: description?.trim() || "",
          assignedTechnicianId: assignedTechnicianId || null,
          status: status || "Created",
          startDate: startDate ? new Date(startDate) : null,
          dueDate: dueDate ? new Date(dueDate) : null,
          estimatedHours: Number(estimatedHours) || 0,
          priority: priority || "normal",
        },
        include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
      });
      return NextResponse.json(task, { status: 201 });
    }

    if (action === "update_task") {
      const { taskId, id, title, description, boqItemId, assignedTechnicianId, status, startDate, dueDate, estimatedHours, actualHours, progressPercent, priority } = payload;
      const targetId = taskId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Task ID is required." }, { status: 400 });
      }
      const existingTask = await prisma.projectTask.findUnique({
        where: { id: targetId },
        select: { project: { select: { managerId: true } } },
      });
      if (!existingTask) {
        return NextResponse.json({ error: "Task not found." }, { status: 404 });
      }
      if (!has("projects.tasks") && !(await isProjectPM(actor, existingTask.project))) {
        return permissionDenied(actor, "projects.tasks' (or be the project manager");
      }
      const updateData: any = {};
      if (title !== undefined) updateData.title = title.trim();
      if (description !== undefined) updateData.description = description?.trim() || "";
      if (boqItemId !== undefined) updateData.boqItemId = boqItemId || null;
      if (assignedTechnicianId !== undefined) updateData.assignedTechnicianId = assignedTechnicianId || null;
      if (status !== undefined) updateData.status = status;
      if (startDate !== undefined) updateData.startDate = startDate ? new Date(startDate) : null;
      if (dueDate !== undefined) updateData.dueDate = dueDate ? new Date(dueDate) : null;
      if (estimatedHours !== undefined && !isNonNeg(estimatedHours)) return bad("estimatedHours must be >= 0.");
      if (actualHours !== undefined && !isNonNeg(actualHours)) return bad("actualHours must be >= 0.");
      if (progressPercent !== undefined && !isPct(progressPercent)) return bad("progressPercent must be between 0 and 100.");
      if (status !== undefined && !["Created", "Assigned", "InProgress", "Completed", "Verified"].includes(String(status))) return bad(`Invalid task status '${status}'.`);
      if (estimatedHours !== undefined) updateData.estimatedHours = Number(estimatedHours) || 0;
      if (actualHours !== undefined) updateData.actualHours = Number(actualHours) || 0;
      if (progressPercent !== undefined) updateData.progressPercent = Number(progressPercent) || 0;
      if (priority !== undefined) updateData.priority = priority;

      const task = await prisma.projectTask.update({
        where: { id: targetId },
        data: updateData,
        include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
      });
      return NextResponse.json(task);
    }

    if (action === "update_task_status") {
      const { taskId, id, status } = payload;
      const targetId = taskId || id;
      if (!targetId || !status) {
        return NextResponse.json({ error: "Task ID and status are required." }, { status: 400 });
      }
      const existingTask = await prisma.projectTask.findUnique({
        where: { id: targetId },
        select: { project: { select: { managerId: true } } },
      });
      if (!existingTask) {
        return NextResponse.json({ error: "Task not found." }, { status: 404 });
      }
      if (!has("projects.tasks") && !(await isProjectPM(actor, existingTask.project))) {
        return permissionDenied(actor, "projects.tasks' (or be the project manager");
      }
      if (!["Created", "Assigned", "InProgress", "Completed", "Verified"].includes(String(status))) return bad(`Invalid task status '${status}'.`);
      const task = await prisma.projectTask.update({
        where: { id: targetId },
        data: { status },
        include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true },
      });
      return NextResponse.json(task);
    }

    if (action === "delete_task") {
      const { taskId, id } = payload;
      const targetId = taskId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Task ID is required." }, { status: 400 });
      }
      const existingTask = await prisma.projectTask.findUnique({
        where: { id: targetId },
        select: { project: { select: { managerId: true } } },
      });
      if (!existingTask) {
        return NextResponse.json({ error: "Task not found." }, { status: 404 });
      }
      if (!has("projects.tasks") && !(await isProjectPM(actor, existingTask.project))) {
        return permissionDenied(actor, "projects.tasks' (or be the project manager");
      }
      await prisma.projectTask.delete({
        where: { id: targetId },
      });
      return NextResponse.json({ success: true, deletedId: targetId });
    }

    // ==========================================
    // 8. BOQ ITEM ACTIONS (Existing & Extended)
    // ==========================================
    if (action === "add_boq_item") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { projectId, itemCode, description, unit, plannedQty, unitRate, category } = payload;
      if (!projectId || !description) {
        return NextResponse.json({ error: "Project ID and description are required." }, { status: 400 });
      }
      const boqProject = await prisma.project.findUnique({
        where: { id: projectId },
        select: { id: true, boqStatus: true, revision: true },
      });
      if (!boqProject) {
        return NextResponse.json({ error: "Project not found." }, { status: 404 });
      }
      if (boqProject.boqStatus === "approved") {
        return NextResponse.json({ error: "BOQ is approved — changes go through a change order." }, { status: 400 });
      }
      if (!isPos(plannedQty ?? 1) || !isNonNeg(unitRate ?? 0)) return bad("BOQ plannedQty must be > 0 and unitRate >= 0.");
      if (category && !BOQ_CATEGORIES.includes(String(category))) return bad(`Invalid BOQ category '${category}'.`);

      let finalCode = itemCode?.trim();
      if (!finalCode) {
        const count = await prisma.bOQItem.count({ where: { projectId } });
        finalCode = `BOQ-${String(count + 1).padStart(2, "0")}`;
      }

      const boqItem = await prisma.bOQItem.create({
        data: {
          projectId,
          itemCode: finalCode,
          description: description.trim(),
          unit: unit?.trim() || "unit",
          plannedQty: Number(plannedQty) || 1,
          unitRate: Number(unitRate) || 0,
          category: category || "material",
          version: boqProject.revision,
        },
        include: { tasks: true },
      });
      return NextResponse.json(boqItem, { status: 201 });
    }

    if (action === "update_boq_item") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { boqItemId, id, itemCode, description, unit, plannedQty, unitRate, category, actualQty, actualCost, completedQty, status } = payload;
      const targetId = boqItemId || id;
      if (!targetId) {
        return NextResponse.json({ error: "BOQ Item ID is required." }, { status: 400 });
      }
      const existingItem = await prisma.bOQItem.findUnique({
        where: { id: targetId },
        select: { project: { select: { boqStatus: true } } },
      });
      if (!existingItem) {
        return NextResponse.json({ error: "BOQ item not found." }, { status: 404 });
      }
      if (existingItem.project.boqStatus === "approved") {
        return NextResponse.json({ error: "BOQ is approved — changes go through a change order." }, { status: 400 });
      }
      if (plannedQty !== undefined && !isPos(plannedQty)) return bad("plannedQty must be > 0.");
      for (const [f, v] of [["unitRate", unitRate], ["actualQty", actualQty], ["actualCost", actualCost], ["completedQty", completedQty]] as const) {
        if (v !== undefined && !isNonNeg(v)) return bad(`${f} must be >= 0.`);
      }
      if (category !== undefined && !BOQ_CATEGORIES.includes(String(category))) return bad(`Invalid BOQ category '${category}'.`);
      const updateData: any = {};
      if (itemCode !== undefined) updateData.itemCode = itemCode.trim();
      if (description !== undefined) updateData.description = description.trim();
      if (unit !== undefined) updateData.unit = unit.trim();
      if (plannedQty !== undefined) updateData.plannedQty = Number(plannedQty) || 0;
      if (unitRate !== undefined) updateData.unitRate = Number(unitRate) || 0;
      if (category !== undefined) updateData.category = category;
      if (actualQty !== undefined) updateData.actualQty = Number(actualQty) || 0;
      if (actualCost !== undefined) updateData.actualCost = Number(actualCost) || 0;
      if (completedQty !== undefined) updateData.completedQty = Number(completedQty) || 0;
      if (status !== undefined) updateData.status = status;

      const boqItem = await prisma.bOQItem.update({
        where: { id: targetId },
        data: updateData,
        include: { tasks: true },
      });
      return NextResponse.json(boqItem);
    }

    if (action === "delete_boq_item") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { boqItemId, id } = payload;
      const targetId = boqItemId || id;
      if (!targetId) {
        return NextResponse.json({ error: "BOQ Item ID is required." }, { status: 400 });
      }
      const existingItem = await prisma.bOQItem.findUnique({
        where: { id: targetId },
        select: { project: { select: { boqStatus: true } } },
      });
      if (!existingItem) {
        return NextResponse.json({ error: "BOQ item not found." }, { status: 404 });
      }
      if (existingItem.project.boqStatus === "approved") {
        return NextResponse.json({ error: "BOQ is approved — changes go through a change order." }, { status: 400 });
      }
      await prisma.projectTask.updateMany({
        where: { boqItemId: targetId },
        data: { boqItemId: null },
      });
      await prisma.bOQItem.delete({
        where: { id: targetId },
      });
      return NextResponse.json({ success: true, deletedId: targetId });
    }

    // ==========================================
    // 9. PROJECT ACTIONS (Existing & Extended)
    // ==========================================
    if (action === "update_project") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { projectId, id, name, customerId, status, totalBudget, contractValue, retentionPercent, billingMethod, startDate, endDate } = payload;
      const targetId = projectId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      }
      const existingProj = await prisma.project.findUnique({ where: { id: targetId } });
      if (!existingProj) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (status !== undefined && !PROJECT_STATUSES.includes(String(status))) return bad(`Invalid project status '${status}'.`);
      if (status === "completed" && !["auditor_approved", "billed"].includes(String((existingProj as any).completionStatus))) {
        return bad("Project cannot be marked completed before completion audit approval / final bill.");
      }
      for (const [f, v] of [["totalBudget", totalBudget], ["contractValue", contractValue]] as const) {
        if (v !== undefined && !isNonNeg(v)) return bad(`${f} must be >= 0.`);
      }
      if (contractValue !== undefined && Number(contractValue) + 0.01 < (Number(existingProj.invoicedAmount) || 0)) {
        return bad("Contract value cannot be reduced below the amount already invoiced.");
      }
      if (retentionPercent !== undefined && !isPct(retentionPercent)) return bad("retentionPercent must be between 0 and 100.");
      for (const d of [startDate, endDate]) if (d && Number.isNaN(new Date(d).getTime())) return bad("Project dates must be valid.");
      if (customerId !== undefined && customerId !== existingProj.customerId && (Number(existingProj.invoicedAmount) || 0) > 0) {
        return bad("Customer cannot be changed after invoicing has started.");
      }
      const updateData: any = {};
      if (name !== undefined) updateData.name = String(name).trim();
      if (customerId !== undefined) updateData.customerId = customerId;
      if (status !== undefined) updateData.status = status;
      if (totalBudget !== undefined) updateData.totalBudget = Number(totalBudget) || 0;
      if (contractValue !== undefined) updateData.contractValue = Number(contractValue) || 0;
      if (retentionPercent !== undefined) updateData.retentionPercent = Number(retentionPercent) || 0;
      if (billingMethod !== undefined) updateData.billingMethod = billingMethod;
      if (startDate !== undefined) updateData.startDate = startDate ? new Date(startDate) : null;
      if (endDate !== undefined) updateData.endDate = endDate ? new Date(endDate) : null;

      const project = await prisma.project.update({
        where: { id: targetId },
        data: updateData,
        include: {
          customer: true,
          boqItems: { include: { tasks: true } },
          tasks: { include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } }, boqItem: true } },
          changeOrders: true,
          milestones: true,
        },
      });
      return NextResponse.json(project);
    }

    if (action === "delete_project") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const { projectId, id } = payload;
      const targetId = projectId || id;
      if (!targetId) {
        return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      }
      const guardErr = await projectDeleteGuard(targetId);
      if (guardErr) return guardErr;
      await prisma.project.delete({
        where: { id: targetId },
      });
      return NextResponse.json({ success: true, deletedId: targetId });
    }

    // ==========================================
    // 10. ROLE-SPEC WORKFLOWS (BOQ approval, PM/team, documents,
    //     expenses & petty cash, overruns, hisaab, completion, DO)
    // ==========================================
    if (action === "submit_boq" || action === "approve_boq" || action === "reject_boq") {
      const { projectId } = payload;
      if (!projectId) return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });

      if (action === "submit_boq") {
        if (!has("projects.manage") && !(await isProjectPM(actor, project))) {
          return permissionDenied(actor, "projects.manage' (or be the project manager");
        }
        if (project.boqStatus !== "draft") {
          return NextResponse.json({ error: `BOQ cannot be submitted from status '${project.boqStatus}'.` }, { status: 400 });
        }
        const updated = await prisma.project.update({ where: { id: projectId }, data: { boqStatus: "submitted" } });
        return NextResponse.json(updated);
      }

      // approve_boq / reject_boq
      if (!has("projects.boq_approve")) return permissionDenied(actor, "projects.boq_approve");
      if (project.boqStatus !== "submitted") {
        return NextResponse.json({ error: `BOQ cannot be ${action === "approve_boq" ? "approved" : "rejected"} from status '${project.boqStatus}'.` }, { status: 400 });
      }
      const updated = await prisma.project.update({
        where: { id: projectId },
        data: { boqStatus: action === "approve_boq" ? "approved" : "draft" },
      });
      return NextResponse.json(updated);
    }

    if (action === "assign_pm") {
      if (!has("projects.assign_team")) return permissionDenied(actor, "projects.assign_team");
      const { projectId, managerId } = payload;
      if (!projectId || !managerId) {
        return NextResponse.json({ error: "Project ID and managerId (Employee ID) are required." }, { status: 400 });
      }
      const employee = await prisma.employee.findUnique({ where: { id: managerId }, select: { id: true } });
      if (!employee) return NextResponse.json({ error: "Employee not found." }, { status: 404 });
      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });

      const updated = await prisma.$transaction(async (tx) => {
        await tx.projectTeamMember.updateMany({
          where: { projectId, projectRole: "pm", employeeId: { not: managerId } },
          data: { projectRole: "member" },
        });
        await tx.projectTeamMember.upsert({
          where: { projectId_employeeId: { projectId, employeeId: managerId } },
          create: { projectId, employeeId: managerId, projectRole: "pm" },
          update: { projectRole: "pm" },
        });
        return tx.project.update({ where: { id: projectId }, data: { managerId } });
      });
      return NextResponse.json(updated);
    }

    if (action === "set_team_member" || action === "remove_team_member") {
      const { projectId, employeeId, projectRole } = payload;
      if (!projectId || !employeeId) {
        return NextResponse.json({ error: "Project ID and employeeId are required." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (!has("projects.assign_team") && !(await isProjectPM(actor, project))) {
        return permissionDenied(actor, "projects.assign_team' (or be the project manager");
      }

      if (action === "set_team_member") {
        const employee = await prisma.employee.findUnique({ where: { id: employeeId }, select: { id: true } });
        if (!employee) return NextResponse.json({ error: "Employee not found." }, { status: 404 });
        const role = projectRole || "member";
        if (!["pm", "assistant_manager", "supervisor", "member"].includes(String(role))) return bad(`Invalid project role '${role}'.`);
        // Keep Project.managerId/supervisorId/assistantManagerId in sync with
        // the team list (audit M4): single holder per leadership role.
        const field = role === "pm" ? "managerId" : role === "supervisor" ? "supervisorId" : role === "assistant_manager" ? "assistantManagerId" : null;
        const member = await prisma.$transaction(async (tx: any) => {
          if (field) {
            await tx.projectTeamMember.updateMany({ where: { projectId, projectRole: role, employeeId: { not: employeeId } }, data: { projectRole: "member" } });
          }
          // If this member held a leadership field and is demoted, clear it.
          const clear: any = {};
          if ((project as any).managerId === employeeId && role !== "pm") clear.managerId = null;
          if ((project as any).supervisorId === employeeId && role !== "supervisor") clear.supervisorId = null;
          if ((project as any).assistantManagerId === employeeId && role !== "assistant_manager") clear.assistantManagerId = null;
          if (field) clear[field] = employeeId;
          if (Object.keys(clear).length) await tx.project.update({ where: { id: projectId }, data: clear });
          return tx.projectTeamMember.upsert({
            where: { projectId_employeeId: { projectId, employeeId } },
            create: { projectId, employeeId, projectRole: role },
            update: { projectRole: role },
            include: { employee: { select: { id: true, name: true, designation: true } } },
          });
        });
        return NextResponse.json(member, { status: 201 });
      }

      // remove_team_member — the PM row goes away only by assigning a different PM.
      if (project.managerId === employeeId) {
        return NextResponse.json(
          { error: "This member is the Project Manager. Assign a different PM before removing them from the team." },
          { status: 400 }
        );
      }
      await prisma.$transaction(async (tx: any) => {
        const clear: any = {};
        if ((project as any).supervisorId === employeeId) clear.supervisorId = null;
        if ((project as any).assistantManagerId === employeeId) clear.assistantManagerId = null;
        if (Object.keys(clear).length) await tx.project.update({ where: { id: projectId }, data: clear });
        await tx.projectTeamMember.deleteMany({ where: { projectId, employeeId } });
      });
      return NextResponse.json({ success: true, projectId, employeeId });
    }

    if (action === "add_document") {
      const { projectId, kind, title, url, notes, signedByName, signedAt } = payload;
      if (!projectId || !title || !String(title).trim()) {
        return NextResponse.json({ error: "Project ID and document title are required." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, managerId: true } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (!has("projects.manage") && !(await isProjectPM(actor, project))) {
        return permissionDenied(actor, "projects.manage' (or be the project manager");
      }
      if (kind && !DOC_KINDS.includes(String(kind))) return bad(`Invalid document kind '${kind}'. Use: ${DOC_KINDS.join(", ")}.`);
      if (signedAt && Number.isNaN(new Date(signedAt).getTime())) return bad("signedAt must be a valid date.");
      const doc = await prisma.projectDocument.create({
        data: {
          projectId,
          kind: kind || "drawing",
          title: String(title).trim(),
          url: url || null,
          notes: notes || null,
          status: "pending_approval",
          uploadedBy: actor.name,
          // Signing is the sign_document step (approver/PM), never a payload
          // field at upload — otherwise anyone with manage self-certifies a WCC.
          signedByName: null,
          signedAt: null,
        },
      });
      return NextResponse.json(doc, { status: 201 });
    }

    if (action === "approve_document" || action === "reject_document" || action === "sign_document") {
      const { projectId, documentId, signedByName, signedAt } = payload;
      if (!projectId || !documentId) {
        return NextResponse.json({ error: "Project ID and documentId are required." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, managerId: true } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (!has("projects.documents_approve") && !(await isProjectPM(actor, project))) {
        return permissionDenied(actor, "projects.documents_approve' (or be the project manager");
      }
      const doc = await prisma.projectDocument.findFirst({ where: { id: documentId, projectId } });
      if (!doc) return NextResponse.json({ error: "Document not found." }, { status: 404 });

      if (doc.status === "rejected") return bad("A rejected document cannot be approved or signed. Upload a corrected document.");
      if (action === "approve_document" && doc.status === "approved") return bad("Document is already approved.");
      if (action === "reject_document" && doc.status !== "pending_approval") return bad(`Document cannot be rejected from status '${doc.status}'.`);
      if (signedAt && Number.isNaN(new Date(signedAt).getTime())) return bad("signedAt must be a valid date.");
      if (action === "sign_document") {
        if (!signedByName || !String(signedByName).trim()) {
          return NextResponse.json({ error: "signedByName is required for sign-off." }, { status: 400 });
        }
        const updated = await prisma.projectDocument.update({
          where: { id: documentId },
          data: { signedByName: String(signedByName).trim(), signedAt: signedAt ? new Date(signedAt) : new Date(), status: "approved" },
        });
        return NextResponse.json(updated);
      }

      const updated = await prisma.projectDocument.update({
        where: { id: documentId },
        data: { status: action === "approve_document" ? "approved" : "rejected", approvedBy: actor.name },
      });
      return NextResponse.json(updated);
    }

    if (action === "petty_topup" || action === "petty_spend") {
      // Legacy petty bypass (audit C3): petty money only moves through petty
      // days in the flow API, where balance/approval gates live.
      return NextResponse.json(
        { error: "Petty cash is managed through Petty Cash Daily (issue day -> entries -> close -> PM approve -> accounts clear). Legacy petty_topup/petty_spend are disabled." },
        { status: 400 }
      );
    }
    if (action === "add_expense") {
      const { projectId, title, amount, category, notes, spentByName, spentById, expenseDate } = payload;
      if (!projectId || amount === undefined || amount === null) {
        return NextResponse.json({ error: "Project ID and amount are required." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, managerId: true } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (!isPos(amount)) return bad("Expense amount must be greater than zero.");
      if (expenseDate && Number.isNaN(new Date(expenseDate).getTime())) return bad("expenseDate must be a valid date.");
      const gateKey = "projects.expenses";
      if (!has(gateKey) && !(await isProjectPM(actor, project))) {
        return permissionDenied(actor, `${gateKey}' (or be the project manager`);
      }
      const kind = "expense";
      const fallbackTitle = "";
      if (kind === "expense" && (!title || !String(title).trim())) {
        return NextResponse.json({ error: "Expense title is required." }, { status: 400 });
      }
      const expense = await prisma.projectExpense.create({
        data: {
          projectId,
          kind,
          title: title && String(title).trim() ? String(title).trim() : fallbackTitle,
          category: category || null,
          amount: Number(amount) || 0,
          spentById: spentById || null,
          spentByName: spentByName || null,
          expenseDate: expenseDate ? new Date(expenseDate) : undefined,
          notes: notes || null,
          createdBy: actor.name,
        },
      });
      return NextResponse.json(expense, { status: 201 });
    }

    if (action === "approve_overrun" || action === "reject_overrun") {
      const { projectId, boqItemId } = payload;
      if (!projectId || !boqItemId) {
        return NextResponse.json({ error: "Project ID and boqItemId are required." }, { status: 400 });
      }
      const item = await prisma.bOQItem.findFirst({
        where: { id: boqItemId, projectId },
        include: { project: { select: { managerId: true } } },
      });
      if (!item) return NextResponse.json({ error: "BOQ item not found." }, { status: 404 });
      if (!has("projects.approve_overrun") && !(await isProjectPM(actor, item.project))) {
        return permissionDenied(actor, "projects.approve_overrun' (or be the project manager");
      }
      if (action === "approve_overrun") {
        if (item.pendingActualQty === null && item.pendingActualCost === null) {
          return NextResponse.json({ error: "No pending overrun for this BOQ item." }, { status: 400 });
        }
        const updated = await prisma.bOQItem.update({
          where: { id: boqItemId },
          data: {
            actualQty: item.pendingActualQty ?? item.actualQty,
            actualCost: item.pendingActualCost ?? item.actualCost,
            pendingActualQty: null,
            pendingActualCost: null,
            overrunStatus: "approved",
          },
          include: { tasks: true },
        });
        return NextResponse.json(updated);
      }
      const updated = await prisma.bOQItem.update({
        where: { id: boqItemId },
        data: { pendingActualQty: null, pendingActualCost: null, overrunStatus: "rejected" },
        include: { tasks: true },
      });
      return NextResponse.json(updated);
    }

    if (action === "project_hisaab") {
      if (!has("projects.hisaab") && !has("projects.view")) return permissionDenied(actor, "projects.hisaab' or 'projects.view");
      const { projectId } = payload;
      if (!projectId) return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        include: { boqItems: true, expenses: true, _count: { select: { deliveryOrders: true } } },
      });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      const currentBoq = project.boqItems.filter((i: any) => !isPendingCoItem(i));
      const boqPlannedTotal = currentBoq.reduce((s: number, i: any) => s + (Number(i.plannedQty) || 0) * (Number(i.unitRate) || 0), 0);
      const boqActualTotal = currentBoq.reduce((s: number, i: any) => s + (Number(i.actualCost) || 0), 0);
      const expensesTotal = project.expenses.filter((e: any) => e.kind === "expense").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
      const pettyTopups = project.expenses.filter((e: any) => e.kind === "petty_topup").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
      const legacyPettySpends = project.expenses.filter((e: any) => e.kind === "petty_spend").reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
      const pettyEntries = await (prisma as any).projectPettyCashEntry.findMany({ where: { projectId }, select: { amount: true } }).catch(() => []);
      const entrySpends = pettyEntries.reduce((s: number, e: any) => s + (Number(e.amount) || 0), 0);
      const pettySpends = entrySpends > 0 ? entrySpends : legacyPettySpends;
      const paidAmount = await projectPaidToDate(projectId);
      return NextResponse.json({
        projectId: project.id,
        projectNumber: project.projectNumber,
        contractValue: project.contractValue,
        invoicedAmount: project.invoicedAmount,
        paidAmount,
        advanceAmount: (project as any).advanceAmount || 0,
        advanceAdjustedAmount: (project as any).advanceAdjustedAmount || 0,
        retentionAmount: retentionOf(project),
        boqPlannedTotal,
        boqActualTotal,
        expensesTotal,
        pettyTopups,
        pettySpends,
        pettyBalance: round2(pettyTopups - pettySpends),
        deliveryOrderCount: project._count.deliveryOrders,
        hisaabStatus: project.hisaabStatus,
      });
    }

    if (action === "settle_hisaab") {
      // Cashier must not settle hisaab (audit H6) even if a stored role grant
      // still carries projects.hisaab; accountant/manager/admin settle.
      if (!has("projects.hisaab") || actor.role === "cashier") return permissionDenied(actor, "projects.hisaab' (accountant/manager; cashier cannot settle");
      const { projectId, note } = payload;
      if (!projectId) return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if ((project as any).hisaabStatus === "settled") return bad("Hisaab is already settled.");
      const openPetty = await (prisma as any).projectPettyCashDay.count({ where: { projectId, status: { notIn: ["cleared", "claim_paid"] } } }).catch(() => 0);
      if (openPetty > 0) return bad(`Hisaab cannot settle while ${openPetty} petty cash day(s) are not cleared / claim paid.`);
      if (!["auditor_approved", "billed"].includes(String((project as any).completionStatus))) {
        return bad("Hisaab can only settle after completion audit approval.");
      }
      const updated = await prisma.project.update({
        where: { id: projectId },
        data: {
          hisaabStatus: "settled",
          ...(note !== undefined ? { hisaabNote: note } : {}),
          hisaabSettledBy: actor.name,
          hisaabSettledAt: new Date(),
        },
      });
      return NextResponse.json(updated);
    }

    if (action === "submit_completion") {
      const { projectId } = payload;
      if (!projectId) return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (!has("projects.manage") && !(await isProjectPM(actor, project))) {
        return permissionDenied(actor, "projects.manage' (or be the project manager");
      }
      if (project.completionStatus !== "none" && project.completionStatus !== "auditor_rejected") {
        return NextResponse.json(
          { error: `Completion cannot be submitted from status '${project.completionStatus}'.` },
          { status: 400 }
        );
      }
      const missing = await completionGateMissing(projectId);
      if (missing.length) {
        return NextResponse.json({ error: "Work completion cannot be submitted yet. Missing items listed.", code: "COMPLETION_GATE", missing }, { status: 400 });
      }
      const updated = await prisma.project.update({
        where: { id: projectId },
        data: { completionStatus: "submitted", completionSubmittedBy: actor.name, completionSubmittedAt: new Date(), stage: "work_completed" } as any,
      });
      return NextResponse.json(updated);
    }

    if (action === "audit_completion") {
      if (!has("projects.audit_completion")) return permissionDenied(actor, "projects.audit_completion");
      const { projectId, decision } = payload;
      if (!projectId || (decision !== "approved" && decision !== "rejected")) {
        return NextResponse.json({ error: "Project ID and decision ('approved' | 'rejected') are required." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (project.completionStatus !== "submitted") {
        return NextResponse.json(
          { error: `Completion can only be audited from status 'submitted' (current: '${project.completionStatus}').` },
          { status: 400 }
        );
      }
      if (decision === "approved" && (project as any).auditStatus !== "cleared") {
        return bad("Completion approval needs the audit checklist cleared first (Completion & Audit tab). Legacy one-click approval is disabled.");
      }
      const updated = await prisma.project.update({
        where: { id: projectId },
        data: {
          completionStatus: decision === "approved" ? "auditor_approved" : "auditor_rejected",
          completionAuditedBy: actor.name,
          completionAuditedAt: new Date(),
        },
      });
      return NextResponse.json(updated);
    }

    if (action === "create_final_bill") {
      if (!has("projects.create_bill")) return permissionDenied(actor, "projects.create_bill");
      const { projectId } = payload;
      if (!projectId) return NextResponse.json({ error: "Project ID is required." }, { status: 400 });
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        include: { customer: true },
      });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (project.completionStatus !== "auditor_approved") {
        return NextResponse.json(
          { error: `Final bill requires an auditor-approved completion (current: '${project.completionStatus}').` },
          { status: 400 }
        );
      }
      const auditStatus = (project as any).auditStatus as string | undefined;
      if (auditStatus !== "cleared") {
        return NextResponse.json(
          { error: `Final bill requires a cleared project audit (current audit status: '${auditStatus || "none"}'). Clear the audit checklist first.` },
          { status: 400 }
        );
      }
      // Final bill stops at contract minus retention; retention is billed
      // separately after the defect period (audit C2).
      const retention = retentionOf(project);
      const retentionBilled = await prisma.projectMilestone.aggregate({
        where: { projectId, title: "Retention release", status: "billed" }, _sum: { amount: true },
      });
      const cap = (Number(retentionBilled._sum.amount) || 0) > 0
        ? (Number(project.contractValue) || 0)
        : Math.max(0, (Number(project.contractValue) || 0) - retention);
      const remaining = round2(cap - (Number(project.invoicedAmount) || 0));
      if (remaining <= 0) {
        return NextResponse.json({ error: retention > 0 ? "Nothing left to bill before retention: contract minus retention has already been invoiced. Bill retention after the defect period." : "Nothing left to bill: the full contract value has already been invoiced." }, { status: 400 });
      }
      const result = await billProjectInvoice({
        project,
        invoiceAmount: remaining,
        memoLabel: "Final billing",
        idempotencyKey: `project_final_bill:${projectId}`,
        kind: "final",
      });
      if ("errorResponse" in result) return result.errorResponse;
      const updated = await prisma.project.update({
        where: { id: projectId },
        // stage:"billed" is the Projects-flow field (2026-12-16); cast keeps
        // this compiling before/after that schema lands.
        data: { completionStatus: "billed", finalBillInvoiceId: result.invoice.id, status: "completed", stage: "billed" } as any,
      });
      // Stage event for the flow timeline (best-effort; model is flow schema).
      try {
        await (prisma as any).projectStageEvent?.create({
          data: { projectId, stage: "billed", action: "create_final_bill", actor: actor.name, notes: `Final bill ${result.invoice.invoiceNumber}` },
        });
      } catch {
        /* timeline must never break billing */
      }
      return NextResponse.json({ invoice: result.invoice, project: updated, message: "Final bill generated successfully" }, { status: 201 });
    }

    if (action === "create_delivery_order") {
      const { projectId, items, notes, doNumber } = payload;
      if (!projectId || !Array.isArray(items) || items.length === 0) {
        return NextResponse.json({ error: "Project ID and at least one delivery item are required." }, { status: 400 });
      }
      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, projectNumber: true, managerId: true } });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      if (!has("projects.delivery_order") && !(await isProjectPM(actor, project))) {
        return permissionDenied(actor, "projects.delivery_order' (or be the project manager");
      }
      const cleanItems = items.map((it: any) => ({
        description: String(it?.description || "").trim(),
        productId: it?.productId || null,
        qty: Number(it?.qty) || 0,
        unit: it?.unit || "unit",
      }));
      for (const it of cleanItems) {
        if (!it.description) return bad("Every delivery order item needs a description.");
        if (!(it.qty > 0)) return bad(`Delivery order item '${it.description}' needs quantity > 0.`);
      }
      let deliveryOrder = null;
      for (let attempt = 0; attempt < 5 && !deliveryOrder; attempt++) {
        const count = await prisma.projectDeliveryOrder.count({ where: { projectId } });
        const candidate = doNumber && String(doNumber).trim() ? String(doNumber).trim() : `DO-${project.projectNumber}-${count + 1 + attempt}`;
        try {
          deliveryOrder = await prisma.projectDeliveryOrder.create({
            data: { projectId, doNumber: candidate, items: cleanItems, status: "issued", issuedBy: actor.name, notes: notes || null },
          });
        } catch (e: any) {
          if (e?.code !== "P2002") throw e;
        }
      }
      if (!deliveryOrder) {
        return NextResponse.json({ error: "Could not allocate a delivery order number. Please retry." }, { status: 409 });
      }
      return NextResponse.json(deliveryOrder, { status: 201 });
    }

    // ==========================================
    // 11. DEFAULT: CREATE PROJECT
    // ==========================================
    if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
    const { name, customerId, totalBudget, contractValue, retentionPercent, billingMethod, startDate, endDate, status, projectNumber: customNumber, boqItems = [] } = payload;
    if (!name || !String(name).trim() || !customerId) {
      return NextResponse.json({ error: "Project name and customer are required." }, { status: 400 });
    }
    if (status !== undefined && status !== null && status !== "" && !["planning", "active", "on_hold"].includes(String(status))) {
      return bad(`New project status must be planning/active/on_hold (got '${status}'). Completed comes from the completion flow.`);
    }
    for (const [f, v] of [["totalBudget", totalBudget], ["contractValue", contractValue]] as const) {
      if (v !== undefined && v !== null && v !== "" && !isNonNeg(v)) return bad(`${f} must be >= 0.`);
    }
    if (retentionPercent !== undefined && retentionPercent !== null && retentionPercent !== "" && !isPct(retentionPercent)) {
      return bad("retentionPercent must be between 0 and 100.");
    }
    for (const d of [startDate, endDate]) if (d && Number.isNaN(new Date(d).getTime())) return bad("Project dates must be valid.");
    if (Array.isArray(boqItems)) {
      for (const item of boqItems) {
        if (!item?.description?.trim()) continue;
        if (!isPos(item.plannedQty ?? 1) || !isNonNeg(item.unitRate ?? 0)) {
          return bad(`BOQ item '${item.description}' needs plannedQty > 0 and unitRate >= 0.`);
        }
        if (item.category && !BOQ_CATEGORIES.includes(String(item.category))) return bad(`Invalid BOQ category '${item.category}'.`);
      }
    }
    const custExists = await prisma.customer.findUnique({ where: { id: customerId }, select: { id: true } });
    if (!custExists) return NextResponse.json({ error: "Customer not found." }, { status: 404 });

    let projectNumber = customNumber?.trim();
    if (!projectNumber) {
      projectNumber = await generateProjectCode();
    }

    const calculatedBudget = Number(totalBudget) || boqItems.reduce((acc: number, item: any) => acc + (Number(item.plannedQty) || 0) * (Number(item.unitRate) || 0), 0);
    const finalContractValue = Number(contractValue) || calculatedBudget;

    const project = await prisma.project.create({
      data: {
        projectNumber,
        name: name.trim(),
        customerId,
        status: status || "planning",
        totalBudget: calculatedBudget,
        contractValue: finalContractValue,
        retentionPercent: Number(retentionPercent) || 0,
        billingMethod: billingMethod || "milestone",
        startDate: startDate ? new Date(startDate) : null,
        endDate: endDate ? new Date(endDate) : null,
        boqItems: {
          create: boqItems
            .filter((item: any) => item.description?.trim())
            .map((item: any, idx: number) => ({
              itemCode: item.itemCode?.trim() || `BOQ-${String(idx + 1).padStart(2, "0")}`,
              description: item.description.trim(),
              unit: item.unit?.trim() || "unit",
              plannedQty: Number(item.plannedQty) || 1,
              unitRate: Number(item.unitRate) || 0,
              category: item.category || "material",
            })),
        },
      },
      include: {
        customer: true,
        boqItems: { include: { tasks: true } },
        tasks: { include: { assignedTechnician: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } } },
        changeOrders: true,
        milestones: true,
      },
    });

    return NextResponse.json(project, { status: 201 });
  } catch (err: any) {
    console.error("Error in POST /api/projects:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return resolved.error;
  const actor = resolved.actor;
  if (!actor.role || actor.role === "anonymous") {
    return NextResponse.json(
      {
        error:
          "Forbidden: missing actor role. Send x-actor-role (and optionally x-actor-name / x-user-id) or a mobile Bearer token.",
        code: "PERMISSION_DENIED",
      },
      { status: 403 }
    );
  }
  const has = (key: string) => actorHasPermission(actor, key);
  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    const entity = searchParams.get("entity") || "project";

    if (!id) {
      return NextResponse.json({ error: "ID parameter is required." }, { status: 400 });
    }

    if (entity === "boq_item") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const item = await prisma.bOQItem.findUnique({
        where: { id },
        select: { project: { select: { boqStatus: true } } },
      });
      if (!item) {
        return NextResponse.json({ error: "BOQ item not found." }, { status: 404 });
      }
      if (item.project.boqStatus === "approved") {
        return NextResponse.json({ error: "BOQ is approved — changes go through a change order." }, { status: 400 });
      }
      await prisma.projectTask.updateMany({
        where: { boqItemId: id },
        data: { boqItemId: null },
      });
      await prisma.bOQItem.delete({ where: { id } });
      return NextResponse.json({ success: true, deletedId: id });
    }

    if (entity === "task") {
      const task = await prisma.projectTask.findUnique({
        where: { id },
        select: { project: { select: { managerId: true } } },
      });
      if (!task) {
        return NextResponse.json({ error: "Task not found." }, { status: 404 });
      }
      if (!has("projects.tasks") && !(await isProjectPM(actor, task.project))) {
        return permissionDenied(actor, "projects.tasks' (or be the project manager");
      }
      await prisma.projectTask.delete({ where: { id } });
      return NextResponse.json({ success: true, deletedId: id });
    }

    if (entity === "milestone") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const ms = await prisma.projectMilestone.findUnique({ where: { id }, select: { status: true, invoiceNumber: true } });
      if (!ms) return NextResponse.json({ error: "Milestone not found." }, { status: 404 });
      if (ms.status === "billed" || ms.status === "paid" || ms.invoiceNumber) return bad("A billed milestone cannot be deleted.");
      await prisma.projectMilestone.delete({ where: { id } });
      return NextResponse.json({ success: true, deletedId: id });
    }

    if (entity === "change_order") {
      if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
      const co = await prisma.bOQChangeOrder.findUnique({ where: { id } });
      if (!co) return NextResponse.json({ error: "Change order not found." }, { status: 404 });
      if (co.status === "approved") return bad("An approved change order cannot be deleted — contract value and BOQ lines already include it. Raise a reversing change order.");
      await prisma.$transaction(async (tx: any) => {
        await tx.bOQItem.deleteMany({ where: { projectId: co.projectId, changeOrderRef: co.changeNumber, version: 0 } });
        await tx.bOQChangeOrder.delete({ where: { id } });
      });
      return NextResponse.json({ success: true, deletedId: id });
    }

    // Default: delete project
    if (!has("projects.manage")) return permissionDenied(actor, "projects.manage");
    const guardErr = await projectDeleteGuard(id);
    if (guardErr) return guardErr;
    await prisma.project.delete({ where: { id } });
    return NextResponse.json({ success: true, deletedId: id });
  } catch (err: any) {
    console.error("Error in DELETE /api/projects:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

class BillingConflict extends Error {}
