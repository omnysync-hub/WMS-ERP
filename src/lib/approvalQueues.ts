import { prisma } from "@/lib/prisma";
import { actorHasPermission, type ErpActor } from "@/lib/auth/erpActor";
import { InventoryService } from "@/lib/services/InventoryService";

/**
 * Single source of truth for every approvals / pending-work queue
 * (module 22, 2026-12-24). Powers, from one permission-scoped definition:
 *   - GET /api/approvals/counts  (role-home cards, sidebar badges)
 *   - GET /api/notifications     (bell notices)
 *
 * Rules:
 *  - Visibility is decided HERE by the caller's effective permissions
 *    (role defaults + per-user overrides; admin passes everything).
 *    A queue the caller cannot act on is absent, never zero-filled.
 *  - Counts are CURRENT BACKLOG. They are never filtered by a dashboard
 *    date range (bug B5: "today" used to hide older still-pending items).
 *  - Status strings are the values the writing code actually stores
 *    (B1: unassigned jobs are status "Created", not "Pending";
 *     B2: leave requests are status "Pending", not "pending").
 *  - Technicians get no office queues.
 *  - Project queues are additionally scoped for a Project Manager /
 *    project supervisor by assignment (Project.managerId /
 *    ProjectTeamMember), mirroring isProjectPM in /api/projects: a PM
 *    sees pending items on THEIR projects even when their ERP role
 *    lacks the manager-default project permissions.
 */

export interface QueueCount {
  key: string;
  label: string;
  /** Deep link into the existing queue surface (pre-filtered where supported). */
  href: string;
  count: number;
  /** Age in hours of the oldest pending item; null when queue is empty/unknown. */
  oldestAgeHours: number | null;
  /** PKR total where the queue is money (discounts, expenses, bills…). */
  amountPkr?: number;
  /** True when this count is scoped to the caller's own projects (PM/supervisor). */
  mineOnly?: boolean;
  /** Informational backlog (e.g. low stock), not an approval decision. */
  informational?: boolean;
}

interface QueueResult {
  count: number;
  oldestAt?: Date | null;
  amountPkr?: number;
}

interface QueueDef {
  key: string;
  label: string;
  href: string;
  /** Any one of these permissions unlocks the queue (admin always). */
  permissions: string[];
  /** Roles that unlock the queue where no permission key exists for the decider. */
  roles?: string[];
  informational?: boolean;
  run: (actor: ErpActor) => Promise<QueueResult>;
  /** Project queues: also visible (scoped to own projects) to an assigned PM/supervisor. */
  projectScoped?: (myProjectIds: string[]) => Promise<QueueResult>;
}

const ageHours = (oldestAt?: Date | null): number | null =>
  oldestAt ? Math.max(0, Math.round(((Date.now() - oldestAt.getTime()) / 3_600_000) * 10) / 10) : null;

/** count + oldest createdAt (+ optional amount sum) in one aggregate. */
async function agg(model: any, where: any, sumField?: string): Promise<QueueResult> {
  const r = await model.aggregate({
    where,
    _count: { _all: true },
    _min: { createdAt: true },
    ...(sumField ? { _sum: { [sumField]: true } } : {}),
  });
  return {
    count: r._count?._all ?? 0,
    oldestAt: r._min?.createdAt ?? null,
    ...(sumField ? { amountPkr: Math.round(r._sum?.[sumField] ?? 0) } : {}),
  };
}

const QUEUES: QueueDef[] = [
  {
    key: "discounts",
    label: "Discount requests",
    href: "/jobs?tab=discount_requests",
    permissions: ["jobs.approve_discount"],
    run: () => agg(prisma.jobDiscountRequest, { status: "pending", job: { finalizedAt: null } }, "requestedAmount"),
  },
  {
    key: "expense-claims",
    label: "Field expense claims",
    href: "/jobs/expenses",
    permissions: ["accounts.general_ledger"],
    run: () => agg(prisma.jobExpenseClaim, { status: "pending" }, "amount"),
  },
  {
    // Same definition as GET /api/hisaab (the Field Settlements queue).
    key: "hisaab",
    label: "Field settlements awaiting hisaab",
    href: "/accounts?tab=ledgers",
    permissions: ["jobs.collect_payment", "jobs.view_financials"],
    run: () =>
      agg(prisma.job, { status: { in: ["CompletedPendingVerification", "AwaitingFeedback"] } }),
  },
  {
    key: "finalization",
    label: "Jobs awaiting finalization",
    // /jobs has no status deep-link param yet (jobs module follow-up:
    // ?tab=pending_clearance); link to the list, count still exact.
    href: "/jobs",
    permissions: ["jobs.finalize"],
    run: () => agg(prisma.job, { status: "CompletedPendingVerification" }),
  },
  {
    key: "verification",
    label: "Auditor verification",
    href: "/jobs/verification",
    permissions: ["jobs.verify"],
    run: () => agg(prisma.job, { status: "Finalized" }),
  },
  {
    key: "feedback",
    label: "Feedback calls",
    href: "/feedback",
    permissions: ["jobs.feedback"],
    run: () => agg(prisma.job, { status: "AwaitingFeedback" }),
  },
  {
    // Finalized FOC jobs with nothing received from the referring company yet
    // (mirrors /api/accounts?view=foc_payments pending side).
    key: "foc",
    label: "FOC awaiting company payment",
    href: "/accounts?tab=foc",
    permissions: ["jobs.approve_foc"],
    run: () =>
      agg(prisma.job, { isFoc: true, status: { in: ["Finalized", "Verified"] }, focAmountReceived: 0 }),
  },
  {
    key: "pr-approvals",
    label: "Purchase requisitions to approve",
    href: "/procurement?tab=approvals",
    permissions: ["procurement.pr.approve"],
    run: () => agg(prisma.purchaseRequisition, { status: "submitted" }),
  },
  {
    key: "po-approvals",
    label: "Purchase orders to approve",
    href: "/procurement?tab=approvals",
    permissions: ["procurement.po.approve"],
    run: () => agg(prisma.purchaseOrder, { status: "draft" }),
  },
  {
    key: "bill-approvals",
    label: "Supplier bills to approve / match",
    href: "/procurement?tab=approvals",
    permissions: ["procurement.invoice.approve"],
    run: () =>
      agg(
        prisma.supplierInvoice,
        { matchStatus: { in: ["pending_match", "matched", "discrepancy"] } },
        "totalAmount"
      ),
  },
  {
    key: "stock-requests",
    label: "Stock requests to issue",
    href: "/inventory",
    permissions: ["inventory.storekeeper_queue", "jobs.issue_stock"],
    run: () => agg(prisma.inventoryRequest, { status: { in: ["pending", "partially_issued"] } }),
  },
  {
    key: "stock-returns",
    label: "Stock returns to acknowledge",
    href: "/inventory",
    permissions: ["inventory.storekeeper_queue", "jobs.stock_return"],
    run: () => agg(prisma.stockReturn, { acknowledgedAt: null }),
  },
  {
    key: "leave",
    label: "Leave requests",
    href: "/hrm?tab=leave",
    permissions: ["hrm.manage_employees"],
    roles: ["manager"], // reporting-manager leave approvals
    run: () => agg(prisma.leaveRequest, { status: "Pending" }),
  },
  {
    key: "payroll-approve",
    label: "Payroll runs to approve",
    href: "/hrm?tab=payroll",
    permissions: ["hrm.payroll"],
    run: () => agg(prisma.payrollRun, { status: "Draft" }, "totalNet"),
  },
  {
    key: "payroll-disburse",
    label: "Payroll approved, awaiting disbursement",
    href: "/hrm?tab=payroll",
    permissions: ["hrm.payroll_disburse"],
    run: () => agg(prisma.payrollRun, { status: "Approved" }, "totalNet"),
  },
  {
    key: "advances",
    label: "Employee advances to approve",
    href: "/hrm?tab=advances",
    permissions: ["hrm.advances"],
    run: () => agg(prisma.employeeAdvance, { status: "pending" }, "amount"),
  },
  {
    key: "project-inquiries",
    label: "Sales inquiries awaiting pricing",
    href: "/projects",
    permissions: ["projects.manage", "projects.boq_approve"],
    // Inquiry handoff (fix2-A): salesman inquiries were invisible to
    // every manager; they now queue for pricing/award.
    run: () => agg(prisma.project, { stage: "inquiry" }),
  },
  {
    key: "project-boq",
    label: "BOQ revisions awaiting approval",
    href: "/projects/boq-revisions",
    permissions: ["projects.boq_approve"],
    // Fix D (QA 01): the revision flow never sets boqStatus="submitted"
    // (legacy door closed), so this queue was permanently 0. Count
    // revisions actually waiting, excluding the caller's own (they
    // cannot approve those — segregation).
    run: (actor) =>
      agg(
        (prisma as any).projectBoqRevision,
        {
          status: "waiting_approval",
          ...(actor.name ? { createdBy: { not: actor.name } } : {}),
        },
        "totalSale"
      ),
    projectScoped: (ids) =>
      agg((prisma as any).projectBoqRevision, { status: "waiting_approval", projectId: { in: ids } }, "totalSale"),
  },
  {
    key: "project-documents",
    label: "Project documents awaiting approval",
    href: "/projects",
    permissions: ["projects.documents_approve"],
    run: () => agg(prisma.projectDocument, { status: "pending_approval" }),
    projectScoped: (ids) =>
      agg(prisma.projectDocument, { status: "pending_approval", projectId: { in: ids } }),
  },
  {
    key: "project-overruns",
    label: "BOQ overruns awaiting approval",
    href: "/projects",
    permissions: ["projects.approve_overrun"],
    run: () => agg(prisma.bOQItem, { overrunStatus: "pending" }),
    projectScoped: (ids) => agg(prisma.bOQItem, { overrunStatus: "pending", projectId: { in: ids } }),
  },
  {
    key: "project-change-orders",
    label: "BOQ change orders pending",
    href: "/projects",
    permissions: ["projects.approve_change_order"],
    run: () => agg(prisma.bOQChangeOrder, { status: { in: ["draft", "pending_client"] } }, "amountImpact"),
    projectScoped: (ids) =>
      agg(prisma.bOQChangeOrder, { status: { in: ["draft", "pending_client"] }, projectId: { in: ids } }, "amountImpact"),
  },
  {
    key: "project-completion",
    label: "Project completions awaiting audit",
    href: "/projects",
    permissions: ["projects.audit_completion"],
    run: () => agg(prisma.project, { completionStatus: "submitted" }),
    projectScoped: (ids) => agg(prisma.project, { completionStatus: "submitted", id: { in: ids } }),
  },
  {
    key: "workshop-approvals",
    label: "Workshop job cards pending approval",
    href: "/workshops",
    // No workshop-approval permission key exists; decider is workshop
    // manager/supervisor (mobile) — web count goes to admin/manager only.
    permissions: [],
    roles: ["manager"],
    run: () => agg(prisma.workshopJobCard, { status: "Pending Approval" }),
  },
  {
    // B1 fix: unassigned = Created + no technician (there is no "Pending" job status).
    key: "unassigned-jobs",
    label: "Unassigned jobs",
    href: "/dispatch",
    permissions: ["dispatch.assign_job", "jobs.reassign_tech"],
    run: () => agg(prisma.job, { status: "Created", assignedTechnicianId: null }),
  },
  {
    key: "low-stock",
    // Pass4-14 P3: ~197 low-stock items inflated My Approvals totals
    // for salesman/storekeeper. It is stock information, not approval.
    informational: true,
    label: "Low stock items",
    href: "/inventory",
    permissions: ["inventory.view_stock"],
    run: async () => {
      // Ledger-derived stock (StockLedger is source of truth, FIX-ALL #1),
      // same definition as the notification bell.
      const [products, balances] = await Promise.all([
        prisma.product.findMany({ where: { reorderLevel: { gt: 0 } }, select: { id: true, reorderLevel: true } }),
        InventoryService.ledgerBalances(prisma as any),
      ]);
      return { count: products.filter((x) => (balances.get(x.id) ?? 0) <= x.reorderLevel).length, oldestAt: null };
    },
  },
];

/** Employee record linked to this login (same resolution as /api/projects). */
export async function resolveActorEmployeeId(actor: ErpActor): Promise<string | null> {
  const byId = await prisma.employee.findUnique({ where: { id: actor.id }, select: { id: true } });
  if (byId) return byId.id;
  const byUser = await prisma.employee.findUnique({
    where: { erpUserId: actor.id },
    select: { id: true },
  });
  return byUser?.id ?? null;
}

/** Projects where the actor is PM (managerId / team pm) or project supervisor. */
export async function myProjectIds(actor: ErpActor): Promise<{ ids: string[]; employeeId: string | null }> {
  const employeeId = await resolveActorEmployeeId(actor);
  if (!employeeId) return { ids: [], employeeId: null };
  const rows = await prisma.project.findMany({
    where: {
      OR: [
        { managerId: employeeId },
        { teamMembers: { some: { employeeId, projectRole: { in: ["pm", "supervisor"] } } } },
      ],
    },
    select: { id: true },
  });
  return { ids: rows.map((r) => r.id), employeeId };
}

export interface MyProjectSummary {
  id: string;
  projectNumber: string;
  name: string;
  status: string;
  boqStatus: string;
  completionStatus: string;
  contractValue: number;
  pendingDocuments: number;
  pendingOverruns: number;
  overdueTasks: number;
  openTasks: number;
}

/** PM / project-supervisor home data: only their own projects, real counts. */
export async function myProjectsSummary(actor: ErpActor): Promise<MyProjectSummary[]> {
  const { ids } = await myProjectIds(actor);
  if (ids.length === 0) return [];
  const now = new Date();
  const projects = await prisma.project.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      projectNumber: true,
      name: true,
      status: true,
      boqStatus: true,
      completionStatus: true,
      contractValue: true,
      documents: { where: { status: "pending_approval" }, select: { id: true } },
      boqItems: { where: { overrunStatus: "pending" }, select: { id: true } },
      tasks: {
        where: { status: { notIn: ["Completed", "Verified"] } },
        select: { id: true, dueDate: true },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return projects.map((p) => ({
    id: p.id,
    projectNumber: p.projectNumber,
    name: p.name,
    status: p.status,
    boqStatus: p.boqStatus,
    completionStatus: p.completionStatus,
    contractValue: p.contractValue,
    pendingDocuments: p.documents.length,
    pendingOverruns: p.boqItems.length,
    overdueTasks: p.tasks.filter((t) => t.dueDate && t.dueDate < now).length,
    openTasks: p.tasks.length,
  }));
}

/**
 * Every queue the caller may act on, with current-backlog counts.
 * Project queues fall back to own-projects scope for an assigned
 * PM/supervisor who lacks the manager-default permission.
 */
export async function visibleQueueCounts(actor: ErpActor): Promise<QueueCount[]> {
  const role = (actor.role || "").toLowerCase();
  if (role === "technician" || role === "anonymous" || !role) return [];

  const can = (key: string) => actorHasPermission(actor, key);
  const unlocked = (q: QueueDef) =>
    q.permissions.some(can) || (q.roles?.includes(role) ?? false);
  const needsProjectScope = QUEUES.some((q) => q.projectScoped && !unlocked(q));
  const mine = needsProjectScope ? (await myProjectIds(actor)).ids : [];

  const visible = QUEUES.filter(
    (q) => unlocked(q) || (q.projectScoped && mine.length > 0)
  );

  const results = await Promise.all(
    visible.map(async (q): Promise<QueueCount> => {
      const scoped = !unlocked(q) && q.projectScoped;
      const r = scoped ? await q.projectScoped!(mine) : await q.run(actor);
      return {
        key: q.key,
        label: q.label,
        href: q.href,
        count: r.count,
        oldestAgeHours: ageHours(r.oldestAt),
        ...(r.amountPkr !== undefined ? { amountPkr: r.amountPkr } : {}),
        ...(scoped ? { mineOnly: true } : {}),
        ...(q.informational ? { informational: true } : {}),
      };
    })
  );
  return results;
}
