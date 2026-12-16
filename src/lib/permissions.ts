export interface PermissionDefinition {
  key: string;
  label: string;
  description: string;
  module: string;
}

export interface PermissionModuleGroup {
  id: string;
  name: string;
  iconName: string;
  description: string;
  permissions: PermissionDefinition[];
}

export const PERMISSION_GROUPS: PermissionModuleGroup[] = [
  {
    id: "jobs",
    name: "Jobs & Work Orders",
    iconName: "Briefcase",
    description: "Job intake, directory, technician assignment, materials, returns, and billing sub-parts",
    permissions: [
      {
        key: "jobs.view_directory",
        label: "View Jobs Directory",
        description: "Allow viewing and searching the jobs directory list",
        module: "jobs",
      },
      {
        key: "jobs.view_financials",
        label: "View Financial Rates & Values",
        description: "Allow viewing billable rates, invoices, profits, and job collection figures (strictly masked for storekeeper when off)",
        module: "jobs",
      },
      {
        key: "jobs.create_job",
        label: "Create New Job Work Order",
        description: "Allow creating new service tickets and taking customer job intakes",
        module: "jobs",
      },
      {
        key: "jobs.create_customer",
        label: "Create Customer Records",
        description: "Allow creating customer master records (decoupled from job creation so front-desk / accounts roles can register customers without job intake rights)",
        module: "jobs",
      },
      {
        key: "jobs.edit_job",
        label: "Edit Job & Appliance Details",
        description: "Allow editing customer contact, address, unit brand, model number, and Care-Of party",
        module: "jobs",
      },
      {
        key: "jobs.reassign_tech",
        label: "Assign / Reassign Technician",
        description: "Allow assigning or changing assigned field technicians on active jobs",
        module: "jobs",
      },
      {
        key: "jobs.add_service",
        label: "Add Billable Services Post-Creation",
        description: "Allow accountants to add billable services or items with custom rates",
        module: "jobs",
      },
      {
        key: "jobs.remove_service",
        label: "Remove Added Services from a Job",
        description: "Allow accountants to remove a service line that was added through Add Service (office correction, incl. after completion). Separate from jobs.add_service on purpose: technicians hold add_service for the mobile on-site add flow and must not be able to remove lines",
        module: "jobs",
      },
      {
        key: "jobs.issue_stock",
        label: "Issue Warehouse Inventory to Job",
        description: "Allow storekeeper to issue physical parts from warehouse directly to job",
        module: "jobs",
      },
      {
        key: "jobs.stock_return",
        label: "Record Stock Return from Field",
        description: "Allow recording and accepting unused warehouse materials returned by technicians",
        module: "jobs",
      },
      {
        key: "jobs.misplaced_item",
        label: "Report Misplaced / Lost Material",
        description: "Allow recording lost or misplaced on-site items by technician without false restock",
        module: "jobs",
      },
      {
        key: "jobs.generate_invoice",
        label: "Generate Tax Invoice (INV-JOB)",
        description: "Allow generating formal customer tax invoices with custom numbering",
        module: "jobs",
      },
      {
        key: "jobs.collect_payment",
        label: "Collect Payment & Hissab",
        description: "Allow recording cash collections, card receipts, and reconciliation against job",
        module: "jobs",
      },
      {
        key: "jobs.cancel_job",
        label: "Cancel / Void Job Work Order",
        description: "Allow voiding or cancelling work orders and releasing assigned resources",
        module: "jobs",
      },
      {
        key: "jobs.verify",
        label: "Auditor Job Verification",
        description: "Allow verifying finalized jobs (checklist approval) and sending them back with a note from the Auditor queue",
        module: "jobs",
      },
      {
        key: "jobs.reports",
        label: "Access Job & Care-Of Reports",
        description: "Allow viewing detailed analytics, completion metrics, and Care-Of party aggregations",
        module: "jobs",
      },
      {
        key: "jobs.accept",
        label: "Accept Assigned Job (Field)",
        description: "Allow a technician to accept jobs assigned to them (single or batch)",
        module: "jobs",
      },
      {
        key: "jobs.start",
        label: "Start / Resume Job (Field)",
        description: "Allow starting an accepted job or resuming a paused job on site",
        module: "jobs",
      },
      {
        key: "jobs.pause",
        label: "Pause Job (Field)",
        description: "Allow pausing an in-progress job (stock stays with technician; no hisaab gate)",
        module: "jobs",
      },
      {
        key: "jobs.complete",
        label: "Complete Job (Field)",
        description: "Allow submitting job completion with actual quantities, proof photos and field collection",
        module: "jobs",
      },
      {
        key: "jobs.request_discount",
        label: "Request Item Discount (Field)",
        description: "Allow technicians to request an item-level discount for accountant approval",
        module: "jobs",
      },
      {
        key: "jobs.discount",
        label: "Approve / Apply Discounts",
        description: "Allow approving, rejecting, or applying item-level and job-level discounts",
        module: "jobs",
      },
      {
        key: "jobs.approve_discount",
        label: "Approve Technician Discount Requests",
        description: "Approve or reject percent / fixed discount requests raised by technicians from the app",
        module: "jobs",
      },
      {
        key: "jobs.approve_foc",
        label: "Mark FOC Jobs & Record Company Payments",
        description: "Mark/unmark a job as FOC (referred by an external company; customer pays 0) and record the company's payment when received",
        module: "jobs",
      },
      {
        key: "jobs.finalize",
        label: "Finalize & Lock Job (Accountant)",
        description: "Allow finalizing a job: invoice, revenue GL posting and read-only lock",
        module: "jobs",
      },
      {
        key: "jobs.feedback",
        label: "Record Customer / Technician Feedback",
        description: "Allow call center to record post-completion feedback calls",
        module: "jobs",
      },
      {
        key: "jobs.feedback_override",
        label: "Override Feedback Gate (Manager)",
        description: "Allow a manager/admin to let a job finalize without recorded customer feedback — a reason is mandatory and the override is audit-logged and shown on the job",
        module: "jobs",
      },
      {
        key: "jobs.request_rate_change",
        label: "Request Rate Change (Field)",
        description: "Allow a technician to PROPOSE a different rate for a job service line from the finish screen (office decides; billing is unchanged until approval)",
        module: "jobs",
      },
      {
        key: "jobs.approve_rate_change",
        label: "Approve Technician Rate Change Requests",
        description: "Approve or reject rate-change proposals raised by technicians; approval applies the proposed rate to the job's billing",
        module: "jobs",
      },
      {
        key: "jobs.approve_late_claim",
        label: "Approve Late Expense Claims (Manager)",
        description: "Approve expense claims filed after a job was finalized (late adjustments) so they can be cleared",
        module: "jobs",
      },
      {
        key: "jobs.void_expense_claim",
        label: "Void Pending Expense Claims",
        description: "Void a pending expense claim (e.g. a dangling claim on a cancelled job). Paid or hisaab-accrued claims cannot be voided",
        module: "jobs",
      },
      {
        key: "jobs.stock_return_request",
        label: "File Stock Return Request (Field)",
        description: "Allow technicians to file unused-stock return requests (storekeeper acknowledges separately)",
        module: "jobs",
      },
      {
        key: "jobs.inventory_request",
        label: "Request Materials for Job (Field)",
        description: "Allow technicians to request warehouse materials against a job",
        module: "jobs",
      },
      {
        key: "jobs.expense_claim",
        label: "Submit Job Expense Claim",
        description: "Allow submitting field expense claims against a job",
        module: "jobs",
      },
      {
        key: "jobs.manage",
        label: "Manage Job Master Data (Care-Of Parties)",
        description: "Allow creating, editing and deleting Care-Of parties used on jobs",
        module: "jobs",
      },
    ],
  },
  {
    id: "dispatch",
    name: "Live Dispatch & Surveillance",
    iconName: "MapPin",
    description: "Real-time fleet dispatch, interactive maps, and technician GPS tracking",
    permissions: [
      {
        key: "dispatch.view_map",
        label: "View Live Dispatch Map",
        description: "Allow viewing the interactive city map with technician and job locations",
        module: "dispatch",
      },
      {
        key: "dispatch.assign_job",
        label: "Interactive Scheduling & Routing",
        description: "Allow routing jobs, dragging appointments, and auto-dispatching technicians",
        module: "dispatch",
      },
      {
        key: "dispatch.surveillance",
        label: "GPS Surveillance & Breadcrumbs",
        description: "Allow viewing live location pings, route replay, speed, and geofence tracking",
        module: "dispatch",
      },
    ],
  },
  {
    id: "inventory",
    name: "Warehouse & Multi-Branch Stock",
    iconName: "Package",
    description: "Warehouse stock levels, purchasing costs, storekeeper queue, branch transfers, and tool-crib",
    permissions: [
      {
        key: "inventory.view_stock",
        label: "View Stock Quantities",
        description: "Allow viewing on-hand warehouse inventory and field-allocated quantities",
        module: "inventory",
      },
      {
        key: "inventory.view_costs",
        label: "View Purchasing Costs & Valuations",
        description: "Allow viewing purchase costs, valuation averages, and total stock asset values (strictly masked when off)",
        module: "inventory",
      },
      {
        key: "inventory.restock",
        label: "Restock & Declare Opening Stock",
        description: "Allow creating new inventory items, restock inwards, and opening balance postings",
        module: "inventory",
      },
      {
        key: "inventory.storekeeper_queue",
        label: "Storekeeper Queue & Fulfillment",
        description: "Allow fulfilling technician material requests and inspecting physical returns",
        module: "inventory",
      },
      {
        key: "inventory.branch_transfers",
        label: "Inter-Branch Stock Transfers",
        description: "Allow dispatching and receiving stock transfers between regional branches with challans",
        module: "inventory",
      },
      {
        key: "inventory.adjustments",
        label: "Record Discrepancy Adjustments",
        description: "Allow logging periodic physical audit variances, damaged parts, and gas leakage write-offs",
        module: "inventory",
      },
      {
        key: "inventory.workshop_consumption",
        label: "Internal Workshop Consumption",
        description: "Allow logging in-house parts consumption for test benches and appliance refurbishing",
        module: "inventory",
      },
      {
        key: "inventory.tool_crib",
        label: "Heavy Equipment & Tool-Crib",
        description: "Allow checking out and returning vacuum pumps, recovery units, and manifolds to technicians",
        module: "inventory",
      },
      {
        key: "inventory.stock_units",
        label: "Manage Stock Units (UOM)",
        description: "Allow configuring measurement units (pcs, cyl, kg, mtr) and decimal precision",
        module: "inventory",
      },
      {
        key: "inventory.opening_stock",
        label: "Set Opening Stock (posts to GL)",
        description: "Allow declaring opening stock quantities and costs, which posts an opening-balance journal",
        module: "inventory",
      },
    ],
  },
  {
    id: "projects",
    name: "Projects",
    iconName: "Briefcase",
    description: "Project contracts, BOQ, teams, documents, expenses, hisaab and completion billing",
    permissions: [
      {
        key: "projects.view",
        label: "View Projects",
        description: "Allow viewing projects, their BOQ, budget dashboard, documents and progress",
        module: "projects",
      },
      {
        key: "projects.manage",
        label: "Create & Manage Projects",
        description: "Allow creating, editing and deleting projects and their BOQ lines (BOQ locks once approved)",
        module: "projects",
      },
      {
        key: "projects.boq_approve",
        label: "Approve Project BOQ",
        description: "Allow approving or rejecting a submitted project BOQ / quotation (Manager step)",
        module: "projects",
      },
      {
        key: "projects.assign_team",
        label: "Assign Project Team & Manager",
        description: "Allow selecting the Project Manager and assigning team members with in-project roles",
        module: "projects",
      },
      {
        key: "projects.tasks",
        label: "Manage Project Tasks & Progress Steps",
        description: "Allow creating progress steps/tasks and recording progress on a project",
        module: "projects",
      },
      {
        key: "projects.documents_approve",
        label: "Approve Project Drawings & Documents",
        description: "Allow approving drawings, WCC and MIR documents on a project (Project Manager step)",
        module: "projects",
      },
      {
        key: "projects.expenses",
        label: "Record Project Expenses",
        description: "Allow recording miscellaneous expenses against a project",
        module: "projects",
      },
      {
        key: "projects.petty_cash",
        label: "Manage Project Petty Cash",
        description: "Allow petty-cash top-ups and spends managed inside the project",
        module: "projects",
      },
      {
        key: "projects.hisaab",
        label: "Project Hisaab & Settlement",
        description: "Allow viewing the project hisaab summary and settling it (Cashier / Accountant step)",
        module: "projects",
      },
      {
        key: "projects.approve_overrun",
        label: "Approve BOQ Overruns",
        description: "Allow approving actual usage that exceeds the BOQ norm quantity (PM / Manager step)",
        module: "projects",
      },
      {
        key: "projects.approve_change_order",
        label: "Approve Project Change Orders",
        description: "Allow approving or rejecting change orders that alter a project's contract value",
        module: "projects",
      },
      {
        key: "projects.delivery_order",
        label: "Create Delivery Orders (DO)",
        description: "Allow creating delivery orders for material sent to a project site",
        module: "projects",
      },
      {
        key: "projects.audit_completion",
        label: "Audit Project Completion (Auditor)",
        description: "Allow the Auditor to approve or reject a submitted project completion",
        module: "projects",
      },
      {
        key: "projects.create_bill",
        label: "Create Project Bills & Progress Invoices",
        description: "Allow generating progress invoices and the final bill after auditor-approved completion",
        module: "projects",
      },
    ],
  },
    {
    id: "procurement",
    name: "Procurement & Sourcing",
    iconName: "ShoppingCart",
    description: "PR to RFQ to PO to GRN to 3-way match to payment with role-gated multi-party controls",
    permissions: [
      {
        key: "procurement.view_pr",
        label: "View Purchase Requisitions (legacy)",
        description: "Legacy view key — prefer fine-grained procurement.* keys",
        module: "procurement",
      },
      {
        key: "procurement.create_pr",
        label: "Raise PR (legacy)",
        description: "Legacy alias of procurement.pr.create",
        module: "procurement",
      },
      {
        key: "procurement.approve_po",
        label: "Approve PO (legacy)",
        description: "Legacy alias of procurement.po.approve",
        module: "procurement",
      },
      {
        key: "procurement.grn",
        label: "GRN (legacy)",
        description: "Legacy alias of grn.create + grn.quality",
        module: "procurement",
      },
      {
        key: "procurement.bills",
        label: "Supplier Bills (legacy)",
        description: "Legacy alias of invoice.create / match",
        module: "procurement",
      },
      {
        key: "procurement.payments",
        label: "Supplier Payments (legacy)",
        description: "Legacy alias of payment.record",
        module: "procurement",
      },
      {
        key: "procurement.pr.create",
        label: "Create Purchase Requisition",
        description: "Allow drafting new PRs for store / job / project needs",
        module: "procurement",
      },
      {
        key: "procurement.pr.submit",
        label: "Submit Purchase Requisition",
        description: "Allow submitting draft PRs into the approval queue",
        module: "procurement",
      },
      {
        key: "procurement.pr.approve",
        label: "Approve / Reject Purchase Requisition",
        description: "Allow managers to approve or reject submitted PRs",
        module: "procurement",
      },
      {
        key: "procurement.rfq.manage",
        label: "Manage RFQs and Quotes",
        description: "Allow creating RFQs and recording vendor quotations",
        module: "procurement",
      },
      {
        key: "procurement.rfq.award",
        label: "Award RFQ Winner",
        description: "Allow awarding an RFQ to a vendor (creates draft PO)",
        module: "procurement",
      },
      {
        key: "procurement.po.create",
        label: "Create Purchase Order",
        description: "Allow creating POs from PR conversion or direct entry",
        module: "procurement",
      },
      {
        key: "procurement.po.approve",
        label: "Approve Purchase Order",
        description: "Allow managers to approve draft POs before send",
        module: "procurement",
      },
      {
        key: "procurement.po.send",
        label: "Send PO to Vendor",
        description: "Allow purchasing to mark approved POs as sent",
        module: "procurement",
      },
      {
        key: "procurement.grn.create",
        label: "Create Goods Receipt (GRN)",
        description: "Allow storekeeper to record inward deliveries against PO",
        module: "procurement",
      },
      {
        key: "procurement.grn.quality",
        label: "GRN Quality Inspection",
        description: "Allow accepting/rejecting received quantities on GRN",
        module: "procurement",
      },
      {
        key: "procurement.invoice.create",
        label: "Create Supplier Invoice",
        description: "Allow recording vendor bills against PO/GRN",
        module: "procurement",
      },
      {
        key: "procurement.invoice.match",
        label: "Run 3-Way Match",
        description: "Allow matching supplier invoices to PO and GRN",
        module: "procurement",
      },
      {
        key: "procurement.invoice.approve",
        label: "Approve Supplier Invoice for Payment",
        description: "Allow approving matched/discrepancy invoices for AP disbursement",
        module: "procurement",
      },
      {
        key: "procurement.payment.record",
        label: "Record Supplier Payment",
        description: "Allow disbursing payment against approved-for-payment invoices only",
        module: "procurement",
      },
      {
        key: "procurement.vendor.manage",
        label: "Manage Vendor Master",
        description: "Allow creating and updating vendor records",
        module: "procurement",
      },
      {
        key: "procurement.costs.view",
        label: "View Procurement Costs and Pricing",
        description: "Allow viewing unit costs, PO totals, invoice amounts, and spend KPIs",
        module: "procurement",
      },
      {
        key: "procurement.reports.view",
        label: "View Procurement Reports",
        description: "Allow viewing procurement analytics and cycle-time reports",
        module: "procurement",
      },
    ],
  },
  {
    id: "accounts",
    name: "Accounts & Financials",
    iconName: "CreditCard",
    description: "General ledger, Chart of Accounts, cashier POS terminal, and financial reporting",
    permissions: [
      {
        key: "accounts.general_ledger",
        label: "View General Ledger & Journals",
        description: "Allow viewing double-entry accounting journals and balance sheet postings",
        module: "accounts",
      },
      {
        key: "accounts.post_entries",
        label: "Post Journals, Payments & Expenses",
        description: "Allow posting manual journals, receipts, payments, expenses, transfers, reversals and other ledger-changing entries",
        module: "accounts",
      },
      {
        key: "accounts.chart_of_accounts",
        label: "Manage Chart of Accounts (COA)",
        description: "Allow viewing and configuring 4-level account hierarchies and system mappings",
        module: "accounts",
      },
      {
        key: "accounts.pos",
        label: "Counter POS Terminal Access",
        description: "Allow processing over-the-counter spare parts cash sales and immediate invoicing",
        module: "accounts",
      },
      {
        key: "pos.refund",
        label: "Refund POS Sales",
        description: "Allow refunding a completed counter sale (reverses its journals, returns stock and adjusts the original register session)",
        module: "accounts",
      },
      {
        key: "accounts.cashier_register",
        label: "Cashier Register Sessions & Hissab",
        description: "Allow cashier opening cash float, daily drawer close, and hissab verification",
        module: "accounts",
      },
      {
        key: "accounts.financial_reports",
        label: "Access Financial Statements & P&L",
        description: "Allow viewing Trial Balance, Income Statement (P&L), and Balance Sheet",
        module: "accounts",
      },
      {
        key: "accounts.approve_vouchers",
        label: "Confirm Expense Vouchers (Auditor)",
        description: "Allow the final auditor confirmation of technician expense disbursement vouchers after the accountant has paid them, including sending a voucher back (reverses the payment)",
        module: "accounts",
      },
    ],
  },
  {
    id: "hrm",
    name: "HRM & Workforce Management",
    iconName: "UserCheck",
    description: "Employee records, face biometric attendance, payroll runs, and asset assignments",
    permissions: [
      {
        key: "hrm.view_employees",
        label: "View Employee Directory",
        description: "Allow viewing employee listings, designations, phone numbers, and departments",
        module: "hrm",
      },
      {
        key: "hrm.manage_employees",
        label: "Create & Edit Employees",
        description: "Allow onboarding new staff, modifying contracts, salaries, and reporting managers",
        module: "hrm",
      },
      {
        key: "hrm.attendance",
        label: "Biometric Attendance & Geofence Logs",
        description: "Allow reviewing daily check-in logs, face recognition scores, and geofence flags",
        module: "hrm",
      },
      {
        key: "hrm.payroll",
        label: "Payroll Runs & Salary Slips",
        description: "Allow creating and approving monthly payroll runs and generating payslips",
        module: "hrm",
      },
      {
        key: "hrm.payroll_disburse",
        label: "Pay / Disburse Salaries",
        description: "Allow receiving an approved payroll run and paying out the salaries (Cashier step)",
        module: "hrm",
      },
      {
        key: "hrm.advances",
        label: "Employee Advances & Settlements",
        description: "Allow issuing salary advances and calculating final settlement encashments",
        module: "hrm",
      },
    ],
  },
  {
    id: "branches",
    name: "Branches & Inter-Branch Transfers",
    iconName: "Building2",
    description: "Branch administration, branch switching, stock/cash transfers between branches, and consolidated reporting",
    permissions: [
      {
        key: "branches.view",
        label: "View Branches",
        description: "Allow viewing branch records (a branch user only ever sees their own branch; listing every branch is enforced server-side)",
        module: "branches",
      },
      {
        key: "branches.create",
        label: "Create Branches (Super Admin only)",
        description: "Allow creating new branches. Super Admin only: this key can never be granted to a branch admin, a custom role, or a per-user override",
        module: "branches",
      },
      {
        key: "branches.edit",
        label: "Edit Branch Details",
        description: "Allow editing branch details/settings (a branch admin may edit only their own branch; enforced server-side)",
        module: "branches",
      },
      {
        key: "branches.switch_all",
        label: "Switch Between All Branches (Super Admin only)",
        description: "Allow switching the working branch / viewing all branches combined. Super Admin only: branch users stay locked to their own branch",
        module: "branches",
      },
      {
        key: "branches.transfers.view",
        label: "View Inter-Branch Transfers",
        description: "Allow viewing stock/cash transfers involving the actor's branch",
        module: "branches",
      },
      {
        key: "branches.transfers.create",
        label: "Create Inter-Branch Transfers",
        description: "Allow requesting a stock or cash transfer from the actor's branch to another branch",
        module: "branches",
      },
      {
        key: "branches.transfers.approve",
        label: "Approve Inter-Branch Transfers",
        description: "Allow approving/rejecting inter-branch transfers (which side may approve follows the branch_transfer_approval setting)",
        module: "branches",
      },
      {
        key: "branches.transfers.receive",
        label: "Receive Inter-Branch Transfers",
        description: "Allow confirming receipt (including partial/short receipt) of a transfer arriving at the actor's branch",
        module: "branches",
      },
      {
        key: "reports.consolidated",
        label: "Consolidated Cross-Branch Reports (Super Admin only)",
        description: "Allow branch-comparison and consolidated all-branch reporting. Super Admin only: branch admins see their own branch's reports",
        module: "branches",
      },
    ],
  },
  {
    id: "settings",
    name: "Settings, Users & Role Control",
    iconName: "ShieldCheck",
    description: "User management, role creation, granular toggle controls, and audit trails",
    permissions: [
      {
        key: "settings.manage_users",
        label: "Create & Manage System Users",
        description: "Allow creating new users, editing details, and toggling account access on/off",
        module: "settings",
      },
      {
        key: "settings.manage_roles",
        label: "Create Roles & Configure Permissions",
        description: "Allow creating custom roles and toggling every sub-part permission on/off",
        module: "settings",
      },
      {
        key: "settings.accounting",
        label: "Configure Accounting Engine",
        description: "Allow managing automatic transaction debit/credit rules and ledger mappings",
        module: "settings",
      },
      {
        key: "settings.taxes",
        label: "Configure Taxes",
        description: "Allow managing tax rates (GST, PST/PRA, WHT) and the tax rules for jobs, POS, bills and projects",
        module: "settings",
      },
      {
        key: "audit.view_logs",
        label: "View Audit Trail & Rollback History",
        description: "Allow inspecting comprehensive action logs and user audit history",
        module: "settings",
      },
      {
        key: "audit.rollback",
        label: "Execute Audit Rollbacks",
        description: "Allow executing state rollbacks from the audit trail (admin only by default)",
        module: "settings",
      },
      {
        key: "audit.clear",
        label: "Clear Audit Trail",
        description: "Allow permanently deleting the entire activity log (admin only by default)",
        module: "settings",
      },
    ],
  },
];

// Helper: all jobs.* permission keys
export const JOBS_PERMISSION_KEYS = (PERMISSION_GROUPS.find((g) => g.id === "jobs")?.permissions || []).map(
  (p) => p.key
);

// Helper: All permission keys flat array
export const ALL_PERMISSION_KEYS = PERMISSION_GROUPS.flatMap((g) =>
  g.permissions.map((p) => p.key)
);

/**
 * Permission keys only a Super Admin may ever hold (multi-branch contract
 * 2026-12-15). A Super Admin is an `admin` user with no home branch
 * (ErpUser.branchId = null); see isSuperAdminActor in lib/auth/erpActor.
 * These keys are hard-denied for every other actor in actorHasPermission —
 * a branch_admin role edit, a custom role, or a per-user override granting
 * one of them has no effect. Keep this list as the single source of truth.
 */
export const SUPER_ADMIN_ONLY_PERMISSION_KEYS = [
  "branches.create",
  "branches.switch_all",
  "reports.consolidated",
] as const;

export function isSuperAdminOnlyPermissionKey(permissionKey: string): boolean {
  return (SUPER_ADMIN_ONLY_PERMISSION_KEYS as readonly string[]).includes(permissionKey);
}

// Built-in Default Permission Maps for Core Personas
export const DEFAULT_ROLE_PERMISSIONS: Record<string, Record<string, boolean>> = {
  admin: ALL_PERMISSION_KEYS.reduce((acc, key) => ({ ...acc, [key]: true }), {}),

  // Branch Administrator: admin-level permissions, but every server gate
  // additionally scopes data to the actor's home branch (branchContext),
  // and the super-admin-only keys above are never granted. Role edits in
  // Settings may revoke keys from this map; they cannot add the super keys.
  branch_admin: ALL_PERMISSION_KEYS.reduce(
    (acc, key) => ({ ...acc, [key]: !isSuperAdminOnlyPermissionKey(key) }),
    {} as Record<string, boolean>
  ),

  accountant: {
    "projects.hisaab": true,
    "projects.view": true,
    "hrm.payroll_disburse": true,
    // Jobs
    "jobs.view_directory": true,
    "jobs.view_financials": true,
    "jobs.create_job": true,
    "jobs.create_customer": true,
    "jobs.edit_job": true,
    "jobs.reassign_tech": false,
    "jobs.add_service": true,
    "jobs.remove_service": true,
    // Client rule 2026-12-02: issuing warehouse stock is a STORE function —
    // the accountant must not hold this permission (and must not even see
    // the Issue Warehouse Stock action). Storekeeper keeps it.
    "jobs.issue_stock": false,
    "jobs.stock_return": false,
    "jobs.misplaced_item": true,
    "jobs.generate_invoice": true,
    "jobs.collect_payment": true,
    "jobs.cancel_job": false,
    "jobs.reports": true,
    "jobs.accept": false,
    "jobs.start": false,
    "jobs.pause": false,
    "jobs.complete": false,
    "jobs.request_discount": false,
    "jobs.discount": true,
    "jobs.approve_discount": true,
    "jobs.approve_rate_change": true,
    "jobs.void_expense_claim": true,
    "jobs.approve_foc": true,
    "jobs.finalize": true,
    "jobs.feedback": false,
    "jobs.stock_return_request": false,
    "jobs.inventory_request": false,
    "jobs.expense_claim": true,
    "jobs.manage": true,
    // Dispatch
    "dispatch.view_map": false,
    "dispatch.assign_job": false,
    "dispatch.surveillance": false,
    // Inventory
    "inventory.view_stock": true,
    "inventory.view_costs": true,
    "inventory.restock": true,
    "inventory.opening_stock": true,
    "inventory.storekeeper_queue": false,
    "inventory.branch_transfers": true,
    "inventory.adjustments": true,
    "inventory.workshop_consumption": true,
    "inventory.tool_crib": false,
    "inventory.stock_units": true,
    // Branches: accountant raises/views inter-branch (cash) transfers.
    "branches.view": true,
    "branches.transfers.view": true,
    "branches.transfers.create": true,

    
    // Procurement
    // PR visibility restored (QA 2026-12-14): the 2026-11-24 spec addendum
    // records accountant/auditor/manager holding view_pr directly; only
    // purchasing is PR-blind. View only — create/submit/approve stay off.
    "procurement.view_pr": true,
    "procurement.create_pr": false,
    "procurement.approve_po": false,
    "procurement.grn": false,
    "procurement.bills": true,
    "procurement.payments": true,
    "procurement.pr.create": false,
    "procurement.pr.submit": false,
    "procurement.pr.approve": false,
    "procurement.rfq.manage": false,
    "procurement.rfq.award": false,
    "procurement.po.create": false,
    "procurement.po.approve": false,
    "procurement.po.send": false,
    "procurement.grn.create": false,
    "procurement.grn.quality": false,
    "procurement.invoice.create": true,
    "procurement.invoice.match": true,
    "procurement.invoice.approve": true,
    "procurement.payment.record": true,
    "procurement.vendor.manage": false,
    "procurement.costs.view": true,
    "procurement.reports.view": true,
// Accounts
    "accounts.general_ledger": true,
    "accounts.post_entries": true,
    "accounts.chart_of_accounts": true,
    "accounts.pos": true,
    "accounts.cashier_register": true,
    "accounts.financial_reports": true,
    // Item 11 segregation of duties: the accountant PAYS expense vouchers;
    // confirming them is the auditor's step, never the payer's own.
    "accounts.approve_vouchers": false,
    // HRM
    "hrm.view_employees": true,
    "hrm.manage_employees": false,
    "hrm.attendance": false,
    "hrm.payroll": true,
    "hrm.advances": true,
    // Settings
    "settings.manage_users": false,
    "settings.manage_roles": false,
    "settings.accounting": true,
    "settings.taxes": true,
    "audit.view_logs": true,
  },

  storekeeper: {
    // Jobs (STRICT PRICE MASKING)
    "jobs.view_directory": true,
    "jobs.view_financials": false, // STRICTLY MASKED
    "jobs.create_job": false,
    "jobs.create_customer": false,
    "jobs.edit_job": false,
    "jobs.reassign_tech": false,
    "jobs.add_service": false,
    "jobs.remove_service": false,
    "jobs.issue_stock": true,
    "jobs.stock_return": true, // Storekeeper records unused/returnable stock check-in from technicians
    "jobs.misplaced_item": false,
    "jobs.generate_invoice": false,
    "jobs.collect_payment": false,
    "jobs.cancel_job": false,
    "jobs.reports": false,
    "jobs.inventory_request": false,
    "jobs.stock_return_request": false,
    // Dispatch
    "dispatch.view_map": false,
    "dispatch.assign_job": false,
    "dispatch.surveillance": false,
    // Inventory
    "inventory.view_stock": true,
    "inventory.view_costs": false, // STRICTLY MASKED
    "inventory.restock": true,
    "inventory.opening_stock": false,
    "inventory.storekeeper_queue": true,
    "inventory.branch_transfers": true,
    "inventory.adjustments": true,
    "inventory.workshop_consumption": true,
    "inventory.tool_crib": true,
    "inventory.stock_units": true,
    // Branches: storekeeper raises/views/receives inter-branch stock transfers.
    "branches.view": true,
    "branches.transfers.view": true,
    "branches.transfers.create": true,
    "branches.transfers.receive": true,

    
    // Procurement
    "procurement.view_pr": true,
    "procurement.create_pr": true,
    "procurement.approve_po": false,
    "procurement.grn": true,
    "procurement.bills": false,
    "procurement.payments": false,
    "procurement.pr.create": true,
    "procurement.pr.submit": true,
    "procurement.pr.approve": false,
    "procurement.rfq.manage": false,
    "procurement.rfq.award": false,
    "procurement.po.create": false,
    "procurement.po.approve": false,
    "procurement.po.send": false,
    "procurement.grn.create": true,
    "procurement.grn.quality": true,
    "procurement.invoice.create": false,
    "procurement.invoice.match": false,
    "procurement.invoice.approve": false,
    "procurement.payment.record": false,
    "procurement.vendor.manage": false,
    "procurement.costs.view": false,
    "procurement.reports.view": false,
// Accounts
    "accounts.general_ledger": false,
    "accounts.chart_of_accounts": false,
    "accounts.pos": false,
    "accounts.cashier_register": false,
    "accounts.financial_reports": false,
    // HRM
    "hrm.view_employees": false,
    "hrm.manage_employees": false,
    "hrm.attendance": false,
    "hrm.payroll": false,
    "hrm.advances": false,
    // Settings
    "settings.manage_users": false,
    "settings.manage_roles": false,
    "settings.accounting": false,
    "settings.taxes": false,
    "audit.view_logs": false,
  },

  call_center: {
    // Jobs
    "jobs.view_directory": true,
    "jobs.view_financials": false,
    "jobs.create_job": true,
    "jobs.create_customer": true,
    "jobs.edit_job": true,
    "jobs.reassign_tech": true,
    "jobs.add_service": false,
    "jobs.remove_service": false,
    "jobs.issue_stock": false,
    "jobs.stock_return": false,
    "jobs.misplaced_item": false,
    "jobs.generate_invoice": false,
    "jobs.collect_payment": false,
    "jobs.cancel_job": false,
    "jobs.reports": true,
    "jobs.feedback": true,
    "jobs.manage": true,
    // Dispatch
    "dispatch.view_map": true,
    "dispatch.assign_job": true,
    "dispatch.surveillance": false,
    // Inventory
    "inventory.view_stock": true,
    "inventory.view_costs": false,
    "inventory.restock": false,
    "inventory.opening_stock": false,
    "inventory.storekeeper_queue": false,
    "inventory.branch_transfers": false,
    "inventory.adjustments": false,
    "inventory.workshop_consumption": false,
    "inventory.tool_crib": false,
    "inventory.stock_units": false,

    
    // Procurement
    "procurement.view_pr": false,
    "procurement.create_pr": false,
    "procurement.approve_po": false,
    "procurement.grn": false,
    "procurement.bills": false,
    "procurement.payments": false,
    "procurement.pr.create": false,
    "procurement.pr.submit": false,
    "procurement.pr.approve": false,
    "procurement.rfq.manage": false,
    "procurement.rfq.award": false,
    "procurement.po.create": false,
    "procurement.po.approve": false,
    "procurement.po.send": false,
    "procurement.grn.create": false,
    "procurement.grn.quality": false,
    "procurement.invoice.create": false,
    "procurement.invoice.match": false,
    "procurement.invoice.approve": false,
    "procurement.payment.record": false,
    "procurement.vendor.manage": false,
    "procurement.costs.view": false,
    "procurement.reports.view": false,
// Accounts
    "accounts.general_ledger": false,
    "accounts.chart_of_accounts": false,
    "accounts.pos": true,
    "accounts.cashier_register": false,
    "accounts.financial_reports": false,
    // HRM
    "hrm.view_employees": false,
    "hrm.manage_employees": false,
    "hrm.attendance": false,
    "hrm.payroll": false,
    "hrm.advances": false,
    // Settings
    "settings.manage_users": false,
    "settings.manage_roles": false,
    "settings.accounting": false,
    "settings.taxes": false,
    "audit.view_logs": false,
  },

  cashier: {
    "projects.hisaab": true,
    "projects.view": true,
    "hrm.payroll_disburse": true,
    // Jobs
    "jobs.view_directory": true,
    "jobs.view_financials": true,
    "jobs.create_job": false,
    "jobs.create_customer": false,
    "jobs.edit_job": false,
    "jobs.reassign_tech": false,
    "jobs.add_service": false,
    "jobs.remove_service": false,
    "jobs.issue_stock": false,
    "jobs.stock_return": false,
    "jobs.misplaced_item": false,
    "jobs.generate_invoice": true,
    "jobs.collect_payment": true,
    "jobs.cancel_job": false,
    "jobs.reports": true,
    // Dispatch
    "dispatch.view_map": false,
    "dispatch.assign_job": false,
    "dispatch.surveillance": false,
    // Inventory
    "inventory.view_stock": true,
    "inventory.view_costs": false,
    "inventory.restock": false,
    "inventory.opening_stock": false,
    "inventory.storekeeper_queue": false,
    "inventory.branch_transfers": false,
    "inventory.adjustments": false,
    "inventory.workshop_consumption": false,
    "inventory.tool_crib": false,
    "inventory.stock_units": false,

    
    // Procurement
    "procurement.view_pr": false,
    "procurement.create_pr": false,
    "procurement.approve_po": false,
    "procurement.grn": false,
    "procurement.bills": false,
    "procurement.payments": false,
    "procurement.pr.create": false,
    "procurement.pr.submit": false,
    "procurement.pr.approve": false,
    "procurement.rfq.manage": false,
    "procurement.rfq.award": false,
    "procurement.po.create": false,
    "procurement.po.approve": false,
    "procurement.po.send": false,
    "procurement.grn.create": false,
    "procurement.grn.quality": false,
    "procurement.invoice.create": false,
    "procurement.invoice.match": false,
    "procurement.invoice.approve": false,
    "procurement.payment.record": false,
    "procurement.vendor.manage": false,
    "procurement.costs.view": false,
    "procurement.reports.view": false,
// Accounts
    "accounts.general_ledger": true,
    "accounts.chart_of_accounts": false,
    "accounts.pos": true,
    "accounts.cashier_register": true,
    "accounts.financial_reports": false,
    // HRM
    "hrm.view_employees": false,
    "hrm.manage_employees": false,
    "hrm.attendance": false,
    "hrm.payroll": false,
    "hrm.advances": false,
    // Settings
    "settings.manage_users": false,
    "settings.manage_roles": false,
    "settings.accounting": false,
    "settings.taxes": false,
    "audit.view_logs": false,
  },

  dispatcher: {
    // Jobs
    "jobs.view_directory": true,
    "jobs.view_financials": false,
    "jobs.create_job": true,
    "jobs.create_customer": true,
    "jobs.edit_job": true,
    "jobs.reassign_tech": true,
    "jobs.add_service": false,
    "jobs.remove_service": false,
    "jobs.issue_stock": false,
    "jobs.stock_return": false,
    "jobs.misplaced_item": false,
    "jobs.generate_invoice": false,
    "jobs.collect_payment": false,
    "jobs.cancel_job": true,
    "jobs.reports": true,
    "jobs.manage": true,
    // Dispatch
    "dispatch.view_map": true,
    "dispatch.assign_job": true,
    "dispatch.surveillance": false,
    // Inventory
    "inventory.view_stock": false,
    "inventory.view_costs": false,
    "inventory.restock": false,
    "inventory.opening_stock": false,
    "inventory.storekeeper_queue": false,
    "inventory.branch_transfers": false,
    "inventory.adjustments": false,
    "inventory.workshop_consumption": false,
    "inventory.tool_crib": false,
    "inventory.stock_units": false,

    
    // Procurement
    "procurement.view_pr": false,
    "procurement.create_pr": false,
    "procurement.approve_po": false,
    "procurement.grn": false,
    "procurement.bills": false,
    "procurement.payments": false,
    "procurement.pr.create": false,
    "procurement.pr.submit": false,
    "procurement.pr.approve": false,
    "procurement.rfq.manage": false,
    "procurement.rfq.award": false,
    "procurement.po.create": false,
    "procurement.po.approve": false,
    "procurement.po.send": false,
    "procurement.grn.create": false,
    "procurement.grn.quality": false,
    "procurement.invoice.create": false,
    "procurement.invoice.match": false,
    "procurement.invoice.approve": false,
    "procurement.payment.record": false,
    "procurement.vendor.manage": false,
    "procurement.costs.view": false,
    "procurement.reports.view": false,
// Accounts
    "accounts.general_ledger": false,
    "accounts.chart_of_accounts": false,
    "accounts.pos": false,
    "accounts.cashier_register": false,
    "accounts.financial_reports": false,
    // HRM
    "hrm.view_employees": false,
    "hrm.manage_employees": false,
    "hrm.attendance": false,
    "hrm.payroll": false,
    "hrm.advances": false,
    // Settings
    "settings.manage_users": false,
    "settings.manage_roles": false,
    "settings.accounting": false,
    "settings.taxes": false,
    "audit.view_logs": false,
  },


  purchasing: {
    "inventory.opening_stock": true,
    "jobs.view_directory": true,
    "jobs.view_financials": false,
    "inventory.view_stock": true,
    "inventory.view_costs": true,
    // Procurement — PR create/submit (Muhammad, 2026-11-23), RFQ/PO/vendor; no PR approve, payment, or GRN mutate
    "procurement.view_pr": false,
    "procurement.create_pr": false,
    "procurement.approve_po": false,
    "procurement.grn": false,
    "procurement.bills": false,
    "procurement.payments": false,
    "procurement.pr.create": false,
    "procurement.pr.submit": false,
    "procurement.pr.approve": false,
    "procurement.rfq.manage": true,
    "procurement.rfq.award": true,
    "procurement.po.create": true,
    "procurement.po.approve": false,
    "procurement.po.send": true,
    "procurement.grn.create": false,
    "procurement.grn.quality": false,
    "procurement.invoice.create": true,
    "procurement.invoice.match": false,
    "procurement.invoice.approve": false,
    "procurement.payment.record": false,
    "procurement.vendor.manage": true,
    "procurement.costs.view": true,
    "procurement.reports.view": true,
    "accounts.general_ledger": false,
    "audit.view_logs": false,
  },

  manager: {
    "projects.create_bill": true,
    "projects.audit_completion": true,
    "projects.delivery_order": true,
    "projects.approve_overrun": true,
    "projects.hisaab": true,
    "projects.petty_cash": true,
    "projects.expenses": true,
    "projects.documents_approve": true,
    "projects.tasks": true,
    "projects.assign_team": true,
    "projects.boq_approve": true,
    "projects.manage": true,
    "projects.view": true,
    "settings.taxes": true,
    "settings.accounting": true,
    "dispatch.surveillance": true,
    "dispatch.assign_job": true,
    "dispatch.view_map": true,
    "inventory.stock_units": true,
    "inventory.tool_crib": true,
    "inventory.workshop_consumption": true,
    "inventory.adjustments": true,
    "inventory.branch_transfers": true,
    "inventory.storekeeper_queue": true,
    "inventory.opening_stock": true,
    "inventory.restock": true,
    "hrm.advances": true,
    "hrm.payroll_disburse": true,
    "hrm.payroll": true,
    "projects.approve_change_order": true,
    "jobs.view_directory": true,
    "jobs.view_financials": true,
    "jobs.reports": true,
    // Manager: full jobs control incl. reassign / finalize / verify
    ...JOBS_PERMISSION_KEYS.reduce((acc, key) => ({ ...acc, [key]: true }), {} as Record<string, boolean>),
    "inventory.view_stock": true,
    "inventory.view_costs": true,
    // Procurement — approvals + reports; limited create
    "procurement.view_pr": true,
    "procurement.create_pr": false,
    "procurement.approve_po": true,
    "procurement.grn": false,
    "procurement.bills": false,
    "procurement.payments": false,
    "procurement.pr.create": false,
    "procurement.pr.submit": false,
    "procurement.pr.approve": true,
    "procurement.rfq.manage": false,
    "procurement.rfq.award": false,
    "procurement.po.create": false,
    "procurement.po.approve": true,
    "procurement.po.send": false,
    "procurement.grn.create": false,
    "procurement.grn.quality": false,
    "procurement.invoice.create": false,
    "procurement.invoice.match": false,
    "procurement.invoice.approve": true,
    "procurement.payment.record": false,
    // Manager = all operational rights (role spec interpretation #4;
    // QA 2026-12-14 blind spots): vendors, employee directory and
    // attendance were 403 for the role that approves PR/PO/payroll.
    // User/role administration and employee enrolment stay admin/HR.
    "procurement.vendor.manage": true,
    "procurement.costs.view": true,
    "procurement.reports.view": true,
    "hrm.view_employees": true,
    "hrm.attendance": true,
    "accounts.general_ledger": true,
    "accounts.post_entries": true,
    "accounts.financial_reports": true,
    "audit.view_logs": true,
    "pos.refund": true,
    // Branches: manager sees branches and approves transfers within their
    // branch scope; creating branches / switching all / consolidated
    // reports stay super-admin-only.
    "branches.view": true,
    "branches.transfers.view": true,
    "branches.transfers.approve": true,
  },

  auditor: {
    // Full Audit visibility across everything
    ...ALL_PERMISSION_KEYS.reduce((acc, key) => ({ ...acc, [key]: true }), {}),
    // Can view all, but cannot create financial changes / procurement mutates
    "jobs.create_job": false,
    "jobs.create_customer": false,
    "jobs.cancel_job": false,
    "jobs.verify": true,
    "jobs.accept": false,
    "jobs.start": false,
    "jobs.pause": false,
    "jobs.complete": false,
    "jobs.request_discount": false,
    "jobs.discount": false,
    "jobs.finalize": false,
    "jobs.feedback": false,
    "jobs.stock_return_request": false,
    "jobs.inventory_request": false,
    "jobs.expense_claim": false,
    "jobs.manage": false,
    "procurement.create_pr": false,
    "procurement.approve_po": false,
    "procurement.grn": false,
    "procurement.bills": false,
    "procurement.payments": false,
    "procurement.pr.create": false,
    "procurement.pr.submit": false,
    "procurement.pr.approve": false,
    "procurement.rfq.manage": false,
    "procurement.rfq.award": false,
    "procurement.po.create": false,
    "procurement.po.approve": false,
    "procurement.po.send": false,
    "procurement.grn.create": false,
    "procurement.grn.quality": false,
    "procurement.invoice.create": false,
    "procurement.invoice.match": false,
    "procurement.invoice.approve": false,
    "procurement.payment.record": false,
    "procurement.vendor.manage": false,
    "procurement.costs.view": true,
    "procurement.reports.view": true,
    "procurement.view_pr": true,
    "settings.manage_users": false,
    "settings.manage_roles": false,
    // Destructive audit actions stay admin-only even though the auditor spreads all keys.
    "audit.rollback": false,
    "audit.clear": false,
    // Super-admin-only branch keys + transfer mutations stay off for the
    // read-only auditor even though it spreads all keys (view stays on).
    "branches.create": false,
    "branches.edit": false,
    "branches.switch_all": false,
    "branches.transfers.create": false,
    "branches.transfers.approve": false,
    "branches.transfers.receive": false,
    "reports.consolidated": false,
    // Auditor is read-only: no ledger/stock/HR/config mutations.
    "jobs.edit_job": false,
    "jobs.reassign_tech": false,
    "jobs.add_service": false,
    "jobs.remove_service": false,
    "jobs.issue_stock": false,
    "jobs.stock_return": false,
    "jobs.misplaced_item": false,
    "jobs.generate_invoice": false,
    "jobs.collect_payment": false,
    "jobs.approve_discount": false,
    "jobs.approve_foc": false,
    "dispatch.assign_job": false,
    "inventory.restock": false,
    "inventory.storekeeper_queue": false,
    "inventory.branch_transfers": false,
    "inventory.adjustments": false,
    "inventory.workshop_consumption": false,
    "inventory.tool_crib": false,
    "inventory.stock_units": false,
    "inventory.opening_stock": false,
    "projects.approve_change_order": false,
    "accounts.post_entries": false,
    "accounts.chart_of_accounts": false,
    "accounts.pos": false,
    "accounts.cashier_register": false,
    "hrm.manage_employees": false,
    "hrm.payroll": false,
    "hrm.advances": false,
    "settings.accounting": false,
    "settings.taxes": false,
    // Role-spec: auditor audits completion and creates the final bill — nothing else mutates.
    "hrm.payroll_disburse": false,
    "projects.tasks": false,
    "projects.delivery_order": false,
    "projects.approve_overrun": false,
    "projects.hisaab": false,
    "projects.petty_cash": false,
    "projects.expenses": false,
    "projects.documents_approve": false,
    "projects.assign_team": false,
    "projects.boq_approve": false,
    "projects.manage": false,
  },

  hr: {
    "hrm.view_employees": true,
    "hrm.manage_employees": true,
    "hrm.attendance": true,
    "hrm.payroll": false,
    "hrm.advances": true,
    "jobs.view_directory": false,
    "jobs.view_financials": false,
    "dispatch.view_map": false,
    "inventory.view_stock": false,
    "accounts.general_ledger": false,
    "audit.view_logs": false,
  },

  technician: {
    "jobs.view_directory": true,
    "jobs.view_financials": false,
    "jobs.issue_stock": false,
    // Storekeeper-side acknowledge (restock + GL) is NOT a technician action
    "jobs.stock_return": false,
    "jobs.misplaced_item": true,
    // Field execution (mobile app)
    "jobs.accept": true,
    "jobs.start": true,
    "jobs.pause": true,
    "jobs.complete": true,
    "jobs.request_discount": true,
    "jobs.request_rate_change": true,
    "jobs.stock_return_request": true,
    "jobs.inventory_request": true,
    "jobs.expense_claim": true,
    // Mobile "Add services" screen adds catalog service lines while on site
    "jobs.add_service": true,
    // Removing lines is an office correction (accountant/admin) — never a field action
    "jobs.remove_service": false,
    "dispatch.view_map": false,
    "inventory.view_stock": true,
    "inventory.view_costs": false,
    // PRs are Store-only to raise and Manager-only to approve (client rule, Nov 2026):
    // technicians neither see nor raise PRs; no RFQ/PO/GRN/pay either.
    "procurement.view_pr": false,
    "procurement.pr.create": false,
    "procurement.pr.submit": false,
    "procurement.pr.approve": false,
    "procurement.create_pr": false,
  },

  creator: {
    // Spec role 'Creator': job creation only.
    "jobs.view_directory": true,
    "jobs.create_job": true,
    "jobs.create_customer": true,
  },
};

/**
 * Legacy <-> fine-grained procurement permission aliases (bidirectional).
 * NOTE: procurement.pr.approve is deliberately NOT aliased to the legacy
 * procurement.approve_po key — PR approval (manager) and PO approval
 * (manager) are separate rights in the owner's model and must stay
 * independently grantable/revocable; approve_po maps to po.approve only.
 */
export const PROCUREMENT_PERMISSION_ALIASES: Record<string, string[]> = {
  "procurement.pr.create": ["procurement.create_pr"],
  "procurement.create_pr": ["procurement.pr.create"],
  "procurement.pr.submit": ["procurement.create_pr", "procurement.pr.create"],
  "procurement.po.approve": ["procurement.approve_po"],
  "procurement.approve_po": ["procurement.po.approve"],
  "procurement.grn.create": ["procurement.grn"],
  "procurement.grn.quality": ["procurement.grn"],
  "procurement.grn": ["procurement.grn.create", "procurement.grn.quality"],
  "procurement.invoice.create": ["procurement.bills"],
  "procurement.invoice.match": ["procurement.bills"],
  "procurement.bills": ["procurement.invoice.create", "procurement.invoice.match"],
  "procurement.payment.record": ["procurement.payments"],
  "procurement.payments": ["procurement.payment.record"],
  "procurement.view_pr": ["procurement.pr.create"],
};

/** Resolve a permission key plus any legacy/fine-grained aliases. */
export function resolveProcurementPermissionKeys(permissionKey: string): string[] {
  const aliases = PROCUREMENT_PERMISSION_ALIASES[permissionKey] || [];
  return [permissionKey, ...aliases];
}

/**
 * True when role map grants the key or any of its aliases.
 * Super-admin-only keys additionally require `isAdmin` (the caller passes
 * true only for a Super Admin): a stored role map granting one of them to
 * a branch/custom role must never take effect, in the UI or on the server.
 */
export function roleMapHasPermission(
  roleMap: Record<string, boolean> | undefined,
  permissionKey: string,
  isAdmin = false
): boolean {
  if (isAdmin) return true;
  if (isSuperAdminOnlyPermissionKey(permissionKey)) return false;
  if (!roleMap) return false;
  for (const key of resolveProcurementPermissionKeys(permissionKey)) {
    if (roleMap[key] === true) return true;
  }
  return false;
}

