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
      { key: "jobs.expense_claim_on_behalf", label: "Add Field Expense For Technician (Head Accounts)", description: "Allow adding a field expense on behalf of a technician (Head of Accounts only)", module: "jobs" },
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
        key: "projects.view_all",
        label: "View All Projects",
        description: "Allow viewing every project, not only own/assigned/created ones (billing and audit oversight)",
        module: "projects",
      },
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
        description: "Allow viewing the project hisaab summary and settling it (Accountant / Manager step; cashier excluded)",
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
        key: "projects.asset_custody",
        label: "Issue / Take Back Project Assets (Store / Admin)",
        description: "Allow issuing tools/assets to the site supervisor on custody and confirming their return (PDF stages 7 and 11)",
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
      {
        key: "projects.inquiry",
        label: "Log Project Inquiry (Sales)",
        description: "Allow Sales/Estimator to create a project inquiry, update inquiry details and book the survey",
        module: "projects",
      },
      {
        key: "projects.boq_create",
        label: "Create BOQ Revisions (Sales/Estimator)",
        description: "Allow creating and submitting BOQ revisions R0/R1/R2 (approval stays with Manager)",
        module: "projects",
      },
      {
        key: "projects.drawings",
        label: "Project Drawings (Engineer)",
        description: "Allow the Project Engineer to upload drawing revisions and record client drawing approval",
        module: "projects",
      },
      {
        key: "projects.feedback_record",
        label: "Record Project Client Feedback",
        description: "Allow the Feedback role to record client feedback/rating at project completion",
        module: "projects",
      },
      {
        key: "projects.final_bill_approve",
        label: "Approve Project Final Bill (Head of Accounts)",
        description: "Allow approving an accountant-created final bill before it posts (maker cannot approve own)",
        module: "projects",
      },
      {
        key: "projects.pnl_view",
        label: "View Project P&L / Track & Control",
        description: "Allow viewing project profit & loss, Track & Control and cost analysis (Head of Accounts / Auditor)",
        module: "projects",
      },
      { key: "petty.clear", label: "Clear Petty Cash", description: "Allow Accounts to clear petty cash statements", module: "projects" },
      { key: "petty.release", label: "Release Petty Cash", description: "Allow Accounts to release/topup petty cash float", module: "projects" },
      { key: "petty.approve", label: "Approve Petty Cash", description: "Allow AM/PM approval of petty cash requests and statements", module: "projects" },
      { key: "petty.request", label: "Request Petty Cash", description: "Allow requesting a petty cash float (AM/PM approves, Accounts releases)", module: "projects" },
      { key: "assets.return", label: "Receive Asset Returns (Admin Custody)", description: "Receive and verify returned assets/tools before project closure", module: "projects" },
      { key: "assets.issue", label: "Issue Assets / Tools (Admin Custody)", description: "Issue company assets/tools to a project or person with custody record", module: "projects" },
      { key: "projects.final_bill_create", label: "Create Final Bill Draft (Accountant)", description: "Accountant creates the final bill after auditor clearance; no approval of own bill", module: "projects" },
      { key: "projects.completion_report", label: "Report Project Completion (Supervisor)", description: "Supervisor reports completion to PM; PM confirms before auditor audit", module: "projects" },
      { key: "projects.progress_post", label: "Post Daily Progress (Supervisor)", description: "Assigned supervisor posts daily progress and completion percentage", module: "projects" },
      { key: "projects.material_issue", label: "Issue Project Material / DC (Store)", description: "Storekeeper issues material against an approved request with delivery challan", module: "projects" },
      { key: "projects.material_decide", label: "Decide Material Requests (PM/AM)", description: "PM/AM approves or rejects supervisor material requests", module: "projects" },
      { key: "projects.material_request", label: "Request Project Material (Supervisor)", description: "Assigned supervisor requests material for the site", module: "projects" },
      { key: "projects.petty_clear", label: "Issue & Clear Petty Cash (Accounts)", description: "Accounts issues petty cash and clears approved statements; cashier/AM/PM cannot clear", module: "projects" },
      { key: "projects.petty_approve", label: "Approve Petty Cash Statement", description: "PM/AM approves the supervisor petty statement; issuing and clearing stay with Accounts", module: "projects" },
      { key: "projects.budget_approve", label: "Approve Project Budget", description: "Manager approves PM-allocated budget; approver must not be the project PM", module: "projects" },
      { key: "projects.drawings_approve", label: "Approve Drawings", description: "Approve/reject drawing revisions (PM / Manager); creator of a revision cannot approve it", module: "projects" },
      { key: "projects.drawings_upload", label: "Upload / Revise Drawings (Draftsman)", description: "Project Engineer / Draughtsman uploads drawing revisions on assigned projects; no approval, no financials", module: "projects" },
    ],
  },
  {
    id: "estimates",
    name: "Estimates & Billing",
    iconName: "Calculator",
    description: "Estimates, BOQs and quotations, delivery challans, the single invoice series and payment receipts",
    permissions: [
      {
        key: "estimates.view",
        label: "View Estimates, BOQs & Quotations",
        description: "Allow viewing estimates, BOQs, quotations and the Estimates & Billing overview",
        module: "estimates",
      },
      {
        key: "estimates.view_all",
        label: "View All Estimates & BOQs",
        description: "On: sees everyone's estimates, BOQs and their projects. Off: sees only the ones they made",
        module: "estimates",
      },
      {
        key: "estimates.create",
        label: "Create Estimates, BOQs & Quotations",
        description: "Allow creating estimates, BOQs and quotations with line items, and sending / reopening them",
        module: "estimates",
      },
      {
        key: "estimates.approve",
        label: "Approve / Reject Estimates",
        description: "Allow approving or rejecting a submitted estimate, BOQ or quotation (Manager step)",
        module: "estimates",
      },
      {
        key: "estimates.convert",
        label: "Convert Estimates (Project / Job / Invoice / Challan)",
        description: "Allow converting an estimate, BOQ or quotation into a project, job, invoice or delivery challan",
        module: "estimates",
      },
      {
        key: "invoices.view",
        label: "View Invoices (One Series)",
        description: "Allow viewing every invoice in the single series — direct, project, job, estimate and challan sources",
        module: "estimates",
      },
      {
        key: "invoices.create",
        label: "Create Invoices",
        description: "Allow creating direct invoices and invoices from estimates / delivery challans",
        module: "estimates",
      },
      {
        key: "receipts.view",
        label: "View Payments & Receipts",
        description: "Allow viewing payment receipts recorded against invoices",
        module: "estimates",
      },
      {
        key: "receipts.create",
        label: "Record Payments & Receipts",
        description: "Allow recording customer payments against invoices and issuing receipts",
        module: "estimates",
      },
      {
        key: "challans.view",
        label: "View Delivery Challans",
        description: "Allow viewing delivery challans raised from estimates, BOQs and quotations",
        module: "estimates",
      },
      {
        key: "challans.create",
        label: "Create Delivery Challans",
        description: "Allow creating delivery challans from estimates, BOQs and quotations",
        module: "estimates",
      },
      { key: "recurring.view", label: "View Recurring Invoices", description: "Allow viewing recurring invoice templates", module: "estimates" },
      { key: "recurring.create", label: "Manage Recurring Invoices", description: "Allow creating/pausing recurring templates and generating due invoices", module: "estimates" },
      { key: "delivery_returns.view", label: "View Delivery Note Returns", description: "Allow viewing delivery note return documents", module: "estimates" },
      { key: "delivery_returns.create", label: "Create Delivery Note Returns", description: "Allow creating/receiving delivery note returns", module: "estimates" },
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
      { key: "pos.quotation", label: "POS Quotations & Bookings", description: "Create quotations and bookings with advance and reserved units (Salesman)", module: "accounts" },
      { key: "pos.sale", label: "POS AC Hub Sale & Payment", description: "Create AC Hub sales, take split/cheque/card/bank payment, print FBR invoice (Cashier/Salesman)", module: "accounts" },
      { key: "pos.delivery", label: "POS Delivery, Serials & Gate Pass", description: "Delivery notes with indoor/outdoor serials and gate pass; serial register at GRN (AC Warehouse Head)", module: "accounts" },
      { key: "pos.approve", label: "POS Manager Approvals", description: "Approve discounts above limit, below-minimum price, credit above limit, returns and cash variance (Manager)", module: "accounts" },
      { key: "pos.returns", label: "POS Returns & Credit Notes", description: "Raise returns/exchanges against an invoice and receive returned units", module: "accounts" },
      { key: "pos.recoveries", label: "POS Recoveries & Ageing", description: "Credit ageing by customer/salesman and recovery receipts (Accountants)", module: "accounts" },
      { key: "pos.price_list", label: "POS Price List & Credit Limits", description: "Sale/minimum/cost price list, discount and credit limits (Head of Accounts)", module: "accounts" },
      { key: "pos.reports", label: "POS Reports", description: "Daily sales, X/Z, variance, discounts, units/serials, bookings, ageing, returns, installation pending, warranty register", module: "accounts" },
      { key: "pos.settings", label: "POS Settings", description: "POS policy settings: discount/credit/tax defaults, locations, FBR mode", module: "accounts" },
      { key: "pos.warranty", label: "POS Warranty Register & Claims", description: "Warranty lookup by serial and parts claim log for brand claim", module: "accounts" },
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
        key: "dashboards.view",
        label: "View Executive Dashboards",
        description: "Allow opening the Dashboards command center (executive overview, finance, HRM and customer-care analytics)",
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
 * Auditor is read-only by construction (QA 2026-12-25 P1-1): the old
 * auditor defaults spread ALL keys true and then listed falses, so every
 * new write key added before the spread (final_bill_create, material_*,
 * petty_*, drawings_*, assets.*, recurring.create, ...) silently became
 * granted. The auditor map below now spreads all keys FALSE and grants
 * only this read/audit allowlist, so a future key defaults to denied.
 * The three non-read exceptions are the role's own checker function:
 * jobs.verify, projects.audit_completion, accounts.approve_vouchers.
 * actorHasPermission also hard-denies auditor keys outside this set, so
 * a stored role edit / per-user override cannot re-open a write door.
 */
export const AUDITOR_READ_ONLY_KEYS: ReadonlySet<string> = new Set([
  "jobs.view_directory", "jobs.view_financials", "jobs.reports", "jobs.verify",
  "dispatch.view_map", "dispatch.surveillance",
  "inventory.view_stock", "inventory.view_costs",
  "projects.view", "projects.view_all", "projects.pnl_view", "projects.audit_completion",
  "estimates.view", "estimates.view_all", "invoices.view", "receipts.view",
  "challans.view", "recurring.view", "delivery_returns.view",
  // Pass5 fix-C: auditor is PR-blind (view=prs/all must not carry
  // requisitions); procurement reports/costs oversight stays.
  "procurement.costs.view", "procurement.reports.view",
  "accounts.general_ledger", "accounts.financial_reports", "accounts.approve_vouchers",
  "pos.reports",
  "hrm.view_employees",
  "audit.view_logs", "dashboards.view",
]);

// Built-in Default Permission Maps for Core Personas
export const DEFAULT_ROLE_PERMISSIONS: Record<string, Record<string, boolean>> = {
  admin: ALL_PERMISSION_KEYS.reduce((acc, key) => ({ ...acc, [key]: true }), {}),

  accountant: {
    "projects.final_bill_create": true,
    "projects.final_bill_approve": false,
    "projects.audit_completion": false,
    "projects.boq_approve": false,
    "projects.petty_clear": true,
    "projects.petty_approve": false,
    "estimates.approve": false,
    "petty.release": true,
    "petty.clear": true,
    "petty.request": true,
    "recurring.view": true,
    "recurring.create": true,
    "delivery_returns.view": true,
    "delivery_returns.create": true,
    "pos.quotation": true,
    "pos.sale": true,
    "pos.returns": true,
    "pos.recoveries": true,
    "pos.price_list": true,
    "pos.reports": true,
    "pos.settings": true,
    "pos.warranty": true,
    "projects.hisaab": true,
    "projects.view": true,
    "projects.petty_cash": true, // Accounts issue petty cash (PDF stage 8)
    "projects.create_bill": true, // Accountants make the final bill (Head approves)
    "projects.expenses": true,
    "projects.pnl_view": true,
    "projects.view_all": true, // final-bill oversight: sees all projects to bill
    "estimates.view": true,
    "estimates.convert": true,
    "invoices.view": true,
    "invoices.create": true,
    "receipts.view": true,
    "receipts.create": true,
    "challans.view": true,
    "challans.create": true,
    "hrm.payroll_disburse": true,
    // Jobs
    "jobs.view_directory": true,
    "jobs.view_financials": true,
    "jobs.create_job": false, // QA P1 2026-12-24: accountant must not create jobs (checklist A-04)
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

    
    // Procurement
    // PR visibility restored (QA 2026-12-14): accountant/manager hold
    // view_pr directly; purchasing and (pass5 fix-C) auditor are PR-blind.
    // View only — create/submit/approve stay off.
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
    "projects.material_issue": true,
    "assets.issue": true,
    "assets.return": true,
    "projects.final_bill_create": false,
    "projects.final_bill_approve": false,
    "projects.audit_completion": false,
    "projects.view": true, // view projects to issue material / make DC
    "projects.delivery_order": true, // storekeeper makes the DC (PDF stage 9)
    "projects.asset_custody": true, // storekeeper issues tools on custody (PDF stage 7)
    "pos.delivery": true,
    "pos.warranty": true,
    "pos.reports": true,
    "accounts.pos": true,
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
    // Call center receives complaints: project warranty jobs + feedback
    // recording (slice18 A3). No money permissions.
    "projects.view": true,
    "projects.feedback_record": true,
    "pos.quotation": true,
    "pos.warranty": true,
    "pos.reports": true,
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
    "pos.sale": true,
    "pos.quotation": true,
    "pos.reports": true,
    "pos.warranty": true,
    // Deep audit H6: cashier must not settle project hisaab / clear petty.
    "projects.hisaab": false,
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
    "jobs.generate_invoice": false, // pass4 D-10: cashier collects, accounts issue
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
    "pos.reports": true,
    "pos.warranty": true,
    "accounts.pos": true,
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
    "projects.final_bill_create": false,
    "projects.budget_approve": true,
    "projects.drawings_approve": true,
    "projects.petty_approve": true,
    "projects.material_decide": true,
    "petty.approve": true,
    "petty.request": true,
    "recurring.view": true,
    "delivery_returns.view": true,
    "accounts.pos": true,
    "accounts.cashier_register": true,
    "pos.quotation": true,
    "pos.sale": true,
    "pos.delivery": true,
    "pos.approve": true,
    "pos.returns": true,
    "pos.recoveries": true,
    "pos.price_list": true,
    "pos.reports": true,
    "pos.settings": true,
    "pos.warranty": true,
    "projects.create_bill": false,
    "estimates.view": true,
    "estimates.create": true,
    "estimates.approve": true,
    "estimates.convert": true,
    "invoices.view": true,
    "invoices.create": true,
    "receipts.view": true,
    "receipts.create": true,
    "challans.view": true,
    "challans.create": true,
    "projects.audit_completion": false, // auditor-only: manager cannot clear own audit (2026-12-24)
    "projects.inquiry": true,
    "projects.boq_create": true,
    "projects.drawings": true,
    "projects.feedback_record": true,
    "projects.final_bill_approve": false,
    "projects.pnl_view": true,
    "projects.delivery_order": true,
    "projects.asset_custody": true,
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
    // Manager: full jobs control incl. reassign / finalize / verify,
    // EXCEPT the segregated doors (pass4 D-10): adding a field expense
    // on behalf is Head Accounts only, and field execution
    // (accept/start/pause/complete, discount/rate requests, own expense
    // claim) belongs to the assigned technician — a manager accepting
    // on a technician's behalf collapsed maker/checker.
    ...JOBS_PERMISSION_KEYS.reduce((acc, key) => ({ ...acc, [key]: true }), {} as Record<string, boolean>),
    "jobs.expense_claim_on_behalf": false,
    "jobs.accept": false,
    "jobs.start": false,
    "jobs.pause": false,
    "jobs.complete": false,
    "jobs.request_discount": false,
    "jobs.request_rate_change": false,
    "jobs.expense_claim": false,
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
    "dashboards.view": true,
    "pos.refund": true,
  },

  auditor: {
    // Read-only by construction: every key false, then the allowlist.
    // (Previously spread-all-true overwrote the read-only falses listed
    // before it — QA 2026-12-25 P1-1.)
    ...ALL_PERMISSION_KEYS.reduce((acc, key) => ({ ...acc, [key]: false }), {} as Record<string, boolean>),
    ...[...AUDITOR_READ_ONLY_KEYS].reduce((acc, key) => ({ ...acc, [key]: true }), {} as Record<string, boolean>),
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

  salesman: {
    "estimates.approve": false,
    "challans.create": false,
    "recurring.view": true,
    "accounts.pos": true, "pos.quotation": true, "pos.sale": true, "pos.returns": true,
    "pos.recoveries": true, "pos.reports": true, "pos.warranty": true,
    "jobs.view_directory": true, "jobs.create_customer": true, "inventory.view_stock": true,
    "estimates.view": true, "estimates.create": true,
    "invoices.view": true, "receipts.view": true, "challans.view": true,
    "projects.view": true, "projects.inquiry": true, "projects.boq_create": true,
  },
  warehouse_head: {
    "projects.view": true, "projects.delivery_order": true, "projects.asset_custody": true,
    "accounts.pos": true, "pos.delivery": true, "pos.returns": true, "pos.reports": true, "pos.warranty": true,
    "inventory.view_stock": true, "inventory.restock": true, "inventory.branch_transfers": true,
    "inventory.adjustments": true, "inventory.storekeeper_queue": true, "inventory.stock_units": true, "procurement.grn": true, "procurement.grn.create": true,
    "jobs.view_directory": true,
  },
  head_accounts: {
    "projects.final_bill_create": false,
    "projects.audit_completion": false,
    "projects.boq_approve": false,
    "accounts.approve_vouchers": false,
    "estimates.create": false,
    "estimates.approve": true,
    "estimates.convert": true,
    "jobs.expense_claim_on_behalf": true,
    "petty.release": true,
    "petty.clear": true,
    "recurring.view": true,
    "recurring.create": true,
    "delivery_returns.view": true,
    "accounts.pos": true, "accounts.cashier_register": true, "accounts.general_ledger": true,
    "accounts.post_entries": true, "accounts.chart_of_accounts": true, "accounts.financial_reports": true,
    "pos.quotation": true, "pos.sale": true, "pos.approve": true, "pos.returns": true, "pos.recoveries": true,
    "pos.price_list": true, "pos.reports": true, "pos.settings": true, "pos.warranty": true, "pos.refund": true,
    "settings.accounting": true, "settings.taxes": true, "audit.view_logs": true, "jobs.view_directory": true, "jobs.view_financials": true,
    "estimates.view": true,
    "invoices.view": true, "invoices.create": true, "receipts.view": true, "receipts.create": true,
    "challans.view": true, "challans.create": true,
    "projects.view": true, "projects.hisaab": true, "projects.pnl_view": true, "projects.view_all": true,
    "projects.final_bill_approve": true, "projects.create_bill": false,
  },
  feedback: {
    "accounts.pos": true, "pos.warranty": true, "pos.reports": true,
    "jobs.view_directory": true, "jobs.create_customer": true, "jobs.feedback": true, "jobs.reports": true,
    "projects.view": true, "projects.feedback_record": true,
  },
  engineer: {
    "jobs.view_directory": true, "jobs.view_financials": false,
    "projects.view": true, "projects.drawings": true, "projects.tasks": true,
    "inventory.view_stock": true, "inventory.view_costs": false,
  },
  creator: {
    // Spec role 'Creator': job creation only.
    "jobs.view_directory": true,
    "jobs.create_job": true,
    "jobs.create_customer": true,
  },
  project_manager: {
    "projects.view": true, "projects.tasks": true, "projects.assign_team": true,
    "projects.documents_approve": true, "projects.drawings_approve": true,
    "projects.approve_overrun": true, "projects.petty_approve": true,
    "projects.material_decide": true, "projects.expenses": true,
    "projects.boq_approve": false, "projects.budget_approve": false,
    "projects.audit_completion": false, "projects.create_bill": false,
    "projects.final_bill_create": false, "projects.final_bill_approve": false,
    "projects.petty_clear": false, "projects.drawings_upload": false,
    "estimates.view": true, "jobs.view_directory": true, "jobs.view_financials": false,
    "inventory.view_stock": true, "inventory.view_costs": false,
    "petty.approve": true, "petty.request": true,
  },
  assistant_manager: {
    "projects.view": true, "projects.tasks": true, "projects.assign_team": true,
    "projects.petty_approve": true, "projects.material_decide": true,
    "projects.expenses": true,
    "projects.boq_approve": false, "projects.budget_approve": false,
    "projects.documents_approve": false, "projects.drawings_approve": false,
    "projects.audit_completion": false, "projects.create_bill": false,
    "projects.final_bill_create": false, "projects.final_bill_approve": false,
    "projects.petty_clear": false, "projects.petty_cash": false,
    "assets.issue": false, "assets.return": false,
    "estimates.view": true, "jobs.view_directory": true, "jobs.view_financials": false,
    "inventory.view_stock": true, "inventory.view_costs": false,
    "petty.approve": true, "petty.request": true,
  },
  supervisor: {
    "projects.view": true, "projects.tasks": true,
    "projects.material_request": true, "projects.progress_post": true,
    "projects.completion_report": true, "projects.petty_cash": true,
    "projects.material_decide": false, "projects.petty_approve": false,
    "projects.petty_clear": false, "projects.boq_approve": false,
    "projects.audit_completion": false, "projects.create_bill": false,
    "projects.final_bill_create": false, "projects.final_bill_approve": false,
    "jobs.view_directory": true, "jobs.view_financials": false,
    "jobs.expense_claim": true, "inventory.view_stock": true, "inventory.view_costs": false,
    "procurement.pr.create": false, "procurement.pr.submit": false,
    "petty.request": true,
  },
  draftsman: {
    // Project Engineer / Draughtsman: drawings only, assigned projects
    // (identity-scoped in flow API). No financials, BOQ, or approvals.
    "projects.view": true, "projects.drawings_upload": true,
    "projects.drawings_approve": false, "projects.documents_approve": false,
    "projects.manage": false, "projects.boq_create": false, "projects.boq_approve": false,
    "projects.audit_completion": false, "projects.create_bill": false,
    "projects.final_bill_create": false, "projects.final_bill_approve": false,
    "jobs.view_directory": false, "jobs.view_financials": false,
    "inventory.view_stock": false, "inventory.view_costs": false,
    "estimates.view": false, "estimates.create": false, "estimates.approve": false,
  },
  sales_estimator: {
    "estimates.view": true, "estimates.create": true, "estimates.approve": false,
    "estimates.convert": false, "challans.view": true, "challans.create": false,
    "invoices.view": true, "receipts.view": true,
    "projects.view": true, "projects.boq_create": true, "projects.boq_approve": false,
    "projects.audit_completion": false, "projects.final_bill_create": false,
    "projects.final_bill_approve": false,
    "jobs.view_directory": true, "jobs.create_customer": true, "jobs.view_financials": false,
    "inventory.view_stock": true, "inventory.view_costs": false,
    "pos.quotation": true,
    "recurring.view": true, "delivery_returns.view": true,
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

/** True when role map grants the key or any of its aliases. */
export function roleMapHasPermission(
  roleMap: Record<string, boolean> | undefined,
  permissionKey: string,
  isAdmin = false
): boolean {
  if (isAdmin) return true;
  if (!roleMap) return false;
  for (const key of resolveProcurementPermissionKeys(permissionKey)) {
    if (roleMap[key] === true) return true;
  }
  return false;
}

/**
 * Module 14 segregation-of-duties helpers. Pure functions so every route
 * (projects flow, estimates, accounts, jobs) applies the same rule:
 * the creator/maker of a document can never be its approver/checker.
 * Admin is NOT exempted here — callers decide; default policy in the
 * client flow is that even admin self-approval is blocked/logged.
 */
export function isSelfApproval(
  actor: { id?: string | null; name?: string | null },
  creator: { id?: string | null; name?: string | null }
): boolean {
  if (actor.id && creator.id) return actor.id === creator.id;
  if (actor.name && creator.name) return actor.name.trim().toLowerCase() === creator.name.trim().toLowerCase();
  return false;
}

/** Toxic permission combinations that break SoD if granted to one role/user. */
export const TOXIC_PERMISSION_COMBINATIONS: { keys: [string, string]; reason: string }[] = [
  { keys: ["projects.boq_create", "projects.boq_approve"], reason: "BOQ creator must not approve own BOQ" },
  { keys: ["estimates.create", "estimates.approve"], reason: "Estimate creator must not approve own estimate" },
  { keys: ["projects.audit_completion", "projects.final_bill_create"], reason: "Auditor must not create the final bill they cleared" },
  { keys: ["projects.audit_completion", "projects.final_bill_approve"], reason: "Auditor must not approve the final bill" },
  { keys: ["projects.final_bill_create", "projects.final_bill_approve"], reason: "Final bill maker must not approve own bill" },
  { keys: ["accounts.post_entries", "accounts.approve_vouchers"], reason: "Voucher maker/payer must not confirm own vouchers" },
  { keys: ["procurement.pr.create", "procurement.pr.approve"], reason: "PR raiser must not approve own PR" },
  { keys: ["pos.sale", "pos.approve"], reason: "POS seller must not approve own discount/credit override" },
  { keys: ["jobs.finalize", "jobs.verify"], reason: "Job finalizer must not verify own finalized job" },
];

/** Warnings for a permission map (Settings role editor / per-user overrides). */
export function toxicPermissionWarnings(map: Record<string, boolean> | undefined): string[] {
  if (!map) return [];
  return TOXIC_PERMISSION_COMBINATIONS.filter(
    (c) => map[c.keys[0]] === true && map[c.keys[1]] === true
  ).map((c) => `${c.keys[0]} + ${c.keys[1]}: ${c.reason}`);
}
