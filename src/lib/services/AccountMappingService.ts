import { prisma } from "../prisma";
import { Account, Prisma, PrismaClient } from "@prisma/client";
import { branchVariantOfAccount } from "@/lib/expenseCategoryAccount";

export class AccountMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountMappingError";
  }
}

export interface AccountResolutionParams {
  transactionType: string;
  companyId?: string;
  categoryScope?: string | null;
  prismaClient?: PrismaClient | Prisma.TransactionClient;
  /**
   * Multi-branch (2026-12-15): resolve the mapped account's row in this
   * branch (identical codes per branch, @@unique([branchId, code])).
   * Omitting it keeps the legacy single-chart behaviour exactly.
   */
  branchId?: string | null;
  /**
   * Cash/bank roles: the branch must have its OWN row of the mapped code
   * (a legacy null-branch row counts only for Main) — money must never
   * silently move through another branch's cash. Throws a coded
   * BRANCH_ACCOUNT_MISSING AccountMappingError when absent. Non-strict
   * (expense / payable / revenue roles, the hisaab pattern) prefers the
   * branch row, then a legacy null-branch row, and only then falls back
   * to the mapped account itself — never another named branch's row when
   * a branch row exists.
   */
  branchStrict?: boolean;
}

export interface TransactionTypeDefinition {
  transactionType: string;
  name: string;
  domain: "Sales & Invoicing" | "Inventory & COGS" | "Procurement & AP" | "Payroll & HRM" | "POS & Field Ops" | "Fixed Assets & Close";
  description: string;
  defaultDebitOrCredit: "debit" | "credit";
  allowedAccountTypes: string[];
}

export const TRANSACTION_TYPE_DEFINITIONS: TransactionTypeDefinition[] = [
  // Sales & Invoicing
  {
    transactionType: "job_revenue_receivable",
    name: "Job Invoicing — Customer Accounts Receivable",
    domain: "Sales & Invoicing",
    description: "Debited when a job or project invoice is raised to the customer",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "job_revenue_sales",
    name: "Job Invoicing — Installation Revenue",
    domain: "Sales & Invoicing",
    description: "Credited for the service/labour part of INSTALLATION, commissioning and piping job invoices (and project invoices)",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["revenue"],
  },
  {
    transactionType: "job_revenue_discount",
    name: "Job Invoicing — Discounts Allowed",
    domain: "Sales & Invoicing",
    description: "Debited when job discounts or concessions are authorized",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["contra_revenue", "expense"],
  },
  {
    transactionType: "customer_payment_receiving",
    name: "Customer Receipts — Receiving Bank / Cash",
    domain: "Sales & Invoicing",
    description: "Debited when customer settles an invoice via bank transfer or cash",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "customer_payment_receivable",
    name: "Customer Receipts — Accounts Receivable Offset",
    domain: "Sales & Invoicing",
    description: "Credited when customer invoice receivable balance is settled",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["asset"],
  },

  // Inventory & COGS
  {
    transactionType: "inventory_cogs_expense",
    name: "Job Inventory Issue — COGS Expense",
    domain: "Inventory & COGS",
    description: "Debited when parts or equipment are consumed on a customer job",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "inventory_in_transit",
    name: "Branch Stock Transfer — Stock in Transit",
    domain: "Inventory & COGS",
    description: "Debited when stock leaves the warehouse on a branch transfer (credit is the stock account it left)",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "inventory_cogs_asset",
    name: "Job Inventory Issue — Stock Asset Outflow",
    domain: "Inventory & COGS",
    description: "Credited when parts are issued out of warehouse stock",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "inventory_return_asset",
    name: "Job Inventory Return — Stock Asset Reinstated",
    domain: "Inventory & COGS",
    description: "Debited when unused parts from a paused/cancelled job are returned to stock",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "inventory_return_cogs",
    name: "Job Inventory Return — COGS Reversal",
    domain: "Inventory & COGS",
    description: "Credited to reverse previously booked COGS on returned stock",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "stock_in_asset",
    name: "Direct Stock Purchase — Inventory Asset",
    domain: "Inventory & COGS",
    description: "Debited on direct spot purchases of inventory",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "stock_in_disbursing",
    name: "Direct Stock Purchase — Disbursing Cash / Bank",
    domain: "Inventory & COGS",
    description: "Credited on cash purchases of inventory parts",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "inventory_adjustment_expense",
    name: "Stock Adjustment / Workshop Consumption — Expense",
    domain: "Inventory & COGS",
    description: "Debited when stock is written off in a count or used in the workshop (credited on a stock write-up)",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "opening_stock_asset",
    name: "Opening Stock Setup — Inventory Asset",
    domain: "Inventory & COGS",
    description: "Debited during initial product inventory setup",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "opening_stock_equity",
    name: "Opening Stock Setup — Owner Capital Offset",
    domain: "Inventory & COGS",
    description: "Credited as equity balancing entry for initial stock value (31104 Opening Balance Equity)",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["equity"],
  },

  // Procurement & AP
  {
    transactionType: "grn_receipt_asset",
    name: "Goods Receipt Note — Inventory Asset",
    domain: "Procurement & AP",
    description: "Debited upon receiving verified items into warehouse from PO",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "grn_receipt_clearing",
    name: "Goods Receipt Note — GR/IR Clearing",
    domain: "Procurement & AP",
    description: "Credited upon receipt awaiting matching vendor invoice",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "grn_receipt_payable",
    name: "Direct Inventory Receipt — Accounts Payable",
    domain: "Procurement & AP",
    description: "Direct AP credit if bypassing 3-way match clearing",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "vendor_bill_clearing",
    name: "Vendor Bill Match — GR/IR Clearing Clearance",
    domain: "Procurement & AP",
    description: "Debited to clear the unbilled receipts clearing account",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "vendor_bill_payable",
    name: "Vendor Bill Match — Accounts Payable",
    domain: "Procurement & AP",
    description: "Credited to establish legal vendor liability on invoice approval",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "vendor_bill_ppv",
    name: "Vendor Bill Match — Purchase Price Variance",
    domain: "Procurement & AP",
    description: "Debited or credited for the variance between PO price and supplier bill (51105). Supplier discounts go to 'vendor_bill_discount_received'",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "vendor_payment_payable",
    name: "Vendor Payment — Accounts Payable Liquidation",
    domain: "Procurement & AP",
    description: "Debited when paying approved vendor bill",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "vendor_payment_disbursing",
    name: "Vendor Payment — Disbursing Bank Account",
    domain: "Procurement & AP",
    description: "Credited for outgoing funds from company bank account",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "vendor_payment_wht",
    name: "Vendor Payment — Withholding Tax (WHT) Deducted",
    domain: "Procurement & AP",
    description: "Credited for statutory tax withheld at source under ITO Sec 153",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },

  // Payroll & HRM
  {
    transactionType: "payroll_salaries_expense",
    name: "Payroll Run — Office / Admin Salaries Expense",
    domain: "Payroll & HRM",
    description: "Debited with the gross salary of office and admin staff (61101). Technicians use 'payroll_technician_wages_expense'",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "payroll_net_disbursing",
    name: "Payroll Payment — Paying Bank / Cash",
    domain: "Payroll & HRM",
    description: "Credited when net salary is paid out (Step 2: Dr Salaries Payable / Cr Bank or Cash)",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "payroll_advance_deduction",
    name: "Monthly Payroll — Employee Advance Recovery",
    domain: "Payroll & HRM",
    description: "Credited to recover outstanding salary floats and staff advances",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "advance_granted_receivable",
    name: "Staff Advance Issuance — Advance Float Receivable",
    domain: "Payroll & HRM",
    description: "Debited when issuing an advance to an employee or technician",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "advance_granted_disbursing",
    name: "Staff Advance Issuance — Disbursing Vault / Cash",
    domain: "Payroll & HRM",
    description: "Credited when cash or bank disbursement is made for an advance",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["asset"],
  },

  // POS & Field Ops
  {
    transactionType: "pos_sale_cash",
    name: "POS Counter Checkout — Cash Drawer",
    domain: "POS & Field Ops",
    description: "Debited on cash payment at sales counter",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "pos_sale_bank",
    name: "POS Counter Checkout — Bank / Card Machine",
    domain: "POS & Field Ops",
    description: "Debited on credit/debit card swipe at sales counter",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "pos_sale_receivable",
    name: "POS Counter Checkout — Customer Credit",
    domain: "POS & Field Ops",
    description: "Debited when walk-in client buys on credit terms",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "pos_sale_revenue",
    name: "POS Counter Checkout — Sales Revenue",
    domain: "POS & Field Ops",
    description: "Credited for over-the-counter spare parts and service sales",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["revenue"],
  },
  {
    transactionType: "pos_discount",
    name: "POS Counter Checkout — Discounts Allowed",
    domain: "POS & Field Ops",
    description: "Debited with the total of per-line discounts on a POS sale (FIX-ALL #6). When unmapped, POS falls back to 'job_revenue_discount', then to posting revenue net — a sale never fails over this mapping",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["contra_revenue", "expense"],
  },
  {
    transactionType: "input_tax_receivable",
    name: "Input Tax — Claimable Sales Tax on Purchases",
    domain: "Procurement & AP",
    description: "Debited with sales tax on supplier bills when Settings > Taxes records it as recoverable input tax. Maps to 11204 Input Sales Tax Recoverable",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset", "liability"],
  },
  {
    transactionType: "wht_receivable",
    name: "WHT Receivable — Tax Deducted by Customers",
    domain: "Sales & Invoicing",
    description: "Debited when a customer withholds income tax from a payment to us (claimable against our tax). Maps to 11203 Advance Income Tax",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset", "liability"],
  },
  {
    transactionType: "sales_tax_payable",
    name: "Output Sales Tax (Goods) — Payable to FBR",
    domain: "POS & Field Ops",
    description: "Credited with GST charged on goods (21201). Services tax (PRA/SRB) uses 'services_tax_payable'",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "expense_reimbursement_expense",
    name: "Field Expense Reimbursement — Travel & Field Expense",
    domain: "POS & Field Ops",
    description: "Debited when reimbursing field technician expenses",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "expense_reimbursement_disbursing",
    name: "Field Expense Reimbursement — Disbursing Drawer / Float",
    domain: "POS & Field Ops",
    description: "Credited when paying technician expense claims in cash",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "settlement_collection_vault",
    name: "Technician Field Collection — Cash with Technician",
    domain: "POS & Field Ops",
    description: "Debited when a technician collects cash from the customer in the field (Dr 11105 Cash with Technician / Cr AR). Cleared when the cash is surrendered to the vault",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "settlement_collection_receivable",
    name: "Technician Daily Hisaab — AR Cleared",
    domain: "POS & Field Ops",
    description: "Credited to reduce customer balance from field cash collection",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "tech_expense_settlement_expense",
    name: "Technician Daily Hisaab — Field Expenses Recognized",
    domain: "POS & Field Ops",
    description: "Debited for approved job fuel, emergency parts, or transit",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "tech_expense_settlement_vault",
    name: "Technician Daily Hisaab — Paid Out of Field Collection",
    domain: "POS & Field Ops",
    description: "Credited when a technician spends from the cash he collected (Cr 11105 Cash with Technician), not from petty cash",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "tech_expense_settlement_payable",
    name: "Technician Daily Hisaab — Accrued Technician Payable",
    domain: "POS & Field Ops",
    description: "Credited when company owes technician balance for unpaid expenses",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "cashbook_contra_revenue",
    name: "Cashbook Receipt — Default Contra Revenue",
    domain: "POS & Field Ops",
    description: "Default revenue account for unclassified cashbook receipts",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["revenue"],
  },
  {
    transactionType: "cashbook_contra_expense",
    name: "Cashbook Payment — Default Contra Expense",
    domain: "POS & Field Ops",
    description: "Default overhead account for unclassified cashbook vouchers",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },

  // Fixed Assets & Period Close
  {
    transactionType: "fixed_asset_cost",
    name: "Fixed Asset Register — Asset Cost Basis",
    domain: "Fixed Assets & Close",
    description: "Debited (capitalized) when a fixed asset is acquired; default cost ledger for new assets",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "bank_operating",
    name: "Bank Operations — Default Operating Bank",
    domain: "Fixed Assets & Close",
    description: "Default operating bank account used for reconciliation fallbacks and bank-side cash reporting",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "ar_control",
    name: "Sub-Ledger — Accounts Receivable Control",
    domain: "Sales & Invoicing",
    description: "GL control account reconciled against customer AR sub-ledger balances",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "ap_control",
    name: "Sub-Ledger — Accounts Payable Control",
    domain: "Procurement & AP",
    description: "GL control account reconciled against vendor AP sub-ledger balances",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "depreciation_expense",
    name: "Asset Depreciation — Monthly Depreciation Expense",
    domain: "Fixed Assets & Close",
    description: "Debited on monthly straight-line depreciation amortization",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "accumulated_depreciation",
    name: "Asset Depreciation — Accumulated Depreciation Allowance",
    domain: "Fixed Assets & Close",
    description: "Credited to accumulate the contra-asset depreciation reserve (15190, type contra-asset)",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["contra_asset", "asset"],
  },
  {
    transactionType: "retained_earnings_equity",
    name: "Fiscal Period Close — Retained Earnings",
    domain: "Fixed Assets & Close",
    description: "Offset account receiving net profit or loss at year-end close",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["equity"],
  },
  {
    transactionType: "opening_balance_equity",
    name: "Setup Opening Balances — Balancing Offset Equity",
    domain: "Fixed Assets & Close",
    description: "Balances pre-existing trial balance imports during go-live",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["equity"],
  },

  // Revenue split, POS cost, commission and owner roles (added with the client's Updated Chart of Accounts)
  {
    transactionType: "job_revenue_repair",
    name: "Job Invoicing — Repair & Maintenance Revenue",
    domain: "Sales & Invoicing",
    description: "Credited for the service/labour part of REPAIR, breakdown, gas recharge and maintenance job invoices",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["revenue"],
  },
  {
    transactionType: "job_revenue_goods",
    name: "Job Invoicing — Goods / Parts Revenue",
    domain: "Sales & Invoicing",
    description: "Credited for the goods part of a job invoice: items issued by the storekeeper, market-purchased goods and parts sold to the customer",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["revenue"],
  },
  {
    transactionType: "other_income",
    name: "Other Income",
    domain: "Sales & Invoicing",
    description: "Credited for income not related to jobs or sales (for example a manual customer debit adjustment or an unclassified receipt)",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["revenue"],
  },
  {
    transactionType: "pos_cogs_expense",
    name: "POS Counter Checkout — Cost of Goods Sold",
    domain: "POS & Field Ops",
    description: "Debited with the cost of items sold over the counter (direct sales, not job materials)",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "pos_inventory_asset",
    name: "POS Counter Checkout — Inventory Relief",
    domain: "POS & Field Ops",
    description: "Credited when stock leaves the shelf through a counter sale",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "vendor_bill_tax_cost",
    name: "Vendor Bill Match — Non-Claimable Tax Cost",
    domain: "Procurement & AP",
    description: "Debited with sales tax on a supplier bill when it is NOT claimable as input tax (it becomes a cost)",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "technician_commission_expense",
    name: "Technician Commission — Expense",
    domain: "Payroll & HRM",
    description: "Debited when a technician earns commission on a job",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "technician_commission_payable",
    name: "Technician Commission — Payable",
    domain: "Payroll & HRM",
    description: "Credited with commission earned by technicians and not yet paid",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "owner_drawings",
    name: "Owner Drawings",
    domain: "Fixed Assets & Close",
    description: "Debited when the owners take money out of the business",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["equity"],
  },

  // ---- Accounts Linking (corrected COA): advances, receipt modes, returns, payroll liabilities, services tax ----
  {
    transactionType: "customer_payment_bank",
    name: "Customer Receipts — Bank Transfer / Cheque",
    domain: "Sales & Invoicing",
    description: "Debited when a customer pays by bank transfer or cheque (receipt mode: Bank)",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "customer_payment_wallet",
    name: "Customer Receipts — Mobile Wallet",
    domain: "Sales & Invoicing",
    description: "Debited when a customer pays through JazzCash / Easypaisa (receipt mode: Wallet)",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "customer_advance_liability",
    name: "Customer Advances — Unearned Revenue",
    domain: "Sales & Invoicing",
    description: "Credited when a customer pays before an invoice exists; debited (Dr Advances / Cr AR) when the invoice is raised and the advance is adjusted",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "sales_return_contra",
    name: "Sales Return / Credit Note — Returns",
    domain: "Sales & Invoicing",
    description: "Debited when a customer returns goods or a credit note is issued (Dr Returns + Dr Output Tax / Cr AR)",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["contra_revenue"],
  },
  {
    transactionType: "services_tax_payable",
    name: "Sales Tax on Services — Payable to PRA / SRB",
    domain: "POS & Field Ops",
    description: "Credited with provincial sales tax on services (21202); filed separately from FBR goods tax",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "settlement_cash_surrender",
    name: "Technician Daily Hisaab — Cash Surrendered to Vault",
    domain: "POS & Field Ops",
    description: "Debited when the technician hands the collected cash to the office (Dr 11101 Vault / Cr 11105 Cash with Technician)",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["asset"],
  },
  {
    transactionType: "vendor_bill_discount_received",
    name: "Vendor Bill — Discount Received from Supplier",
    domain: "Procurement & AP",
    description: "Credited with discounts given by suppliers on their bills (42102), kept apart from price variance",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["revenue", "contra_expense"],
  },
  {
    transactionType: "purchase_return_contra",
    name: "Purchase Return / Debit Note — Purchase Returns",
    domain: "Procurement & AP",
    description: "Credited when goods that were already expensed are returned to a supplier (stocked goods credit inventory instead)",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["contra_expense", "expense"],
  },
  {
    transactionType: "payroll_technician_wages_expense",
    name: "Payroll Run — Technician / Field Staff Wages",
    domain: "Payroll & HRM",
    description: "Debited with the gross salary of technicians and field staff (52104, cost of sales) so gross margin is correct",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "payroll_eobi_employer_expense",
    name: "Payroll Run — EOBI / PESSI Employer Share",
    domain: "Payroll & HRM",
    description: "Debited with the employer's EOBI / PESSI contribution (61102)",
    defaultDebitOrCredit: "debit",
    allowedAccountTypes: ["expense"],
  },
  {
    transactionType: "payroll_salaries_payable",
    name: "Payroll Run — Salaries Payable",
    domain: "Payroll & HRM",
    description: "Credited with net salary when the payroll run is approved (Step 1); debited when it is paid (Step 2)",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "payroll_wht_payable",
    name: "Payroll Run — WHT on Salaries (Sec 149)",
    domain: "Payroll & HRM",
    description: "Credited with income tax deducted from salaries (21204)",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "payroll_eobi_payable",
    name: "Payroll Run — EOBI / PESSI Payable",
    domain: "Payroll & HRM",
    description: "Credited with EOBI / PESSI deducted from staff plus the employer share (21205)",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["liability"],
  },
  {
    transactionType: "payroll_fine_income",
    name: "Payroll Run — Staff Fine Income",
    domain: "Payroll & HRM",
    description: "Credited with staff fines deducted from salaries (42103 Staff Fine Income)",
    defaultDebitOrCredit: "credit",
    allowedAccountTypes: ["revenue"],
  },
];

export class AccountMappingService {
  /**
   * Resolves the concrete Account for a given transaction type.
   * Accepts either an AccountResolutionParams object or a transactionType string.
   * Throws an explicit AccountMappingError if unmapped or inactive.
   * Never silently defaults or auto-creates accounts.
   */
  static async resolveAccount(
    paramsOrType: string | AccountResolutionParams,
    defaultCompanyId: string = "DEFAULT"
  ): Promise<Account> {
    const params: AccountResolutionParams =
      typeof paramsOrType === "string"
        ? { transactionType: paramsOrType, companyId: defaultCompanyId }
        : paramsOrType;

    const {
      transactionType,
      companyId = "DEFAULT",
      categoryScope = null,
      prismaClient = prisma,
      branchId = null,
      branchStrict = false,
    } = params;

    const db = (prismaClient as PrismaClient) || prisma;

    // 1. First check if a category-scoped mapping exists
    let mapping = null;
    if (categoryScope) {
      mapping = await db.accountMapping.findFirst({
        where: {
          companyId,
          transactionType,
          categoryScope,
        },
        include: { account: true },
      });
    }

    // 2. Fall back to the default unscoped mapping
    if (!mapping) {
      mapping = await db.accountMapping.findFirst({
        where: {
          companyId,
          transactionType,
          categoryScope: null,
        },
        include: { account: true },
      });
    }

    // 3. Strict Validation: Fail explicitly if unmapped
    if (!mapping || !mapping.account) {
      const scopeMsg = categoryScope ? ` with category scope "${categoryScope}"` : "";
      throw new AccountMappingError(
        `[AccountMappingError] Unmapped transaction type "${transactionType}"${scopeMsg} for company "${companyId}". Posting blocked.`
      );
    }

    // 4. Strict Validation: Fail if mapped account is inactive
    if (!mapping.account.isActive) {
      throw new AccountMappingError(
        `[AccountMappingError] Account "${mapping.account.code} — ${mapping.account.name}" mapped to transaction type "${transactionType}" is deactivated.`
      );
    }

    const definition = TRANSACTION_TYPE_DEFINITIONS.find(
      (item) => item.transactionType === transactionType
    );
    if (!definition) {
      throw new AccountMappingError(
        `[AccountMappingError] Unknown transaction type "${transactionType}". Posting blocked.`
      );
    }
    if (!definition.allowedAccountTypes.includes(mapping.account.type)) {
      throw new AccountMappingError(
        `[AccountMappingError] Account "${mapping.account.code} — ${mapping.account.name}" has type "${mapping.account.type}", but transaction type "${transactionType}" requires ${definition.allowedAccountTypes.join(" or ")}. Posting blocked.`
      );
    }
    if (mapping.account.level < 4) {
      throw new AccountMappingError(
        `[AccountMappingError] Account "${mapping.account.code} — ${mapping.account.name}" is a summary/group account. Transaction mappings must point to a level-4 posting account.`
      );
    }

    if (!branchId) return mapping.account;

    // Branch variant of the mapped account: same code, this branch's row.
    const variant = await branchVariantOfAccount(db, branchId, mapping.account, {
      strict: branchStrict,
    });
    if (!variant) {
      // Non-strict: branch has no row of this code yet (COA not copied) —
      // fall back to the mapped account, exactly like the hisaab route's
      // `branchVariantOfAccount(...) || mapped` pattern. Strict (cash)
      // refuses instead of paying from another branch.
      if (!branchStrict) return mapping.account;
      const err = new AccountMappingError(
        `This branch has no account ${mapping.account.code} (${mapping.account.name}) for "${transactionType}". Set up the branch chart of accounts first — money cannot move through another branch's account.`
      );
      (err as any).code = "BRANCH_ACCOUNT_MISSING";
      throw err;
    }
    if (variant.id !== mapping.account.id) {
      // The branch row must pass the same posting checks as the mapped row.
      if (!variant.isActive) {
        throw new AccountMappingError(
          `[AccountMappingError] Account "${variant.code} — ${variant.name}" in this branch (mapped to transaction type "${transactionType}") is deactivated.`
        );
      }
      if (!definition.allowedAccountTypes.includes(variant.type)) {
        throw new AccountMappingError(
          `[AccountMappingError] Account "${variant.code} — ${variant.name}" in this branch has type "${variant.type}", but transaction type "${transactionType}" requires ${definition.allowedAccountTypes.join(" or ")}. Posting blocked.`
        );
      }
      if (variant.level < 4) {
        throw new AccountMappingError(
          `[AccountMappingError] Account "${variant.code} — ${variant.name}" in this branch is a summary/group account. Transaction mappings must point to a level-4 posting account.`
        );
      }
    }
    return variant;
  }

  /**
   * Safe lookup that returns null rather than throwing if unmapped or inactive.
   * Useful for optional workflows and reporting reconciliation.
   */
  static async resolveAccountOptional(
    paramsOrType: string | AccountResolutionParams,
    defaultCompanyId: string = "DEFAULT"
  ): Promise<Account | null> {
    try {
      return await this.resolveAccount(paramsOrType, defaultCompanyId);
    } catch {
      return null;
    }
  }

  /**
   * Helper to retrieve only the account code for callers that operate with accountCode strings.
   * Accepts either an AccountResolutionParams object or a transactionType string.
   */
  static async resolveAccountCode(
    paramsOrType: string | AccountResolutionParams,
    defaultCompanyId: string = "DEFAULT"
  ): Promise<string> {
    const account = await this.resolveAccount(paramsOrType, defaultCompanyId);
    return account.code;
  }

  /**
   * Retrieves all current mappings for a company, merged with master definitions.
   */
  static async getAllMappings(companyId: string = "DEFAULT") {
    const activeMappings = await prisma.accountMapping.findMany({
      where: { companyId },
      include: {
        account: true,
      },
    });

    const mappingMap = new Map<string, typeof activeMappings[0]>();
    for (const m of activeMappings) {
      const key = `${m.transactionType}::${m.categoryScope || ""}`;
      mappingMap.set(key, m);
    }

    return TRANSACTION_TYPE_DEFINITIONS.map((def) => {
      const key = `${def.transactionType}::`;
      const current = mappingMap.get(key);
      return {
        ...def,
        mappingId: current?.id || null,
        accountId: current?.accountId || null,
        accountCode: current?.account?.code || null,
        accountName: current?.account?.name || null,
        accountType: current?.account?.type || null,
        isConfigured: !!current?.accountId,
        updatedAt: current?.updatedAt || null,
        updatedBy: current?.updatedBy || null,
      };
    });
  }

  /**
   * Updates or creates a mapping for a given transaction type.
   */
  static async setMapping(
    companyId: string = "DEFAULT",
    transactionType: string,
    accountId: string,
    categoryScope: string | null = null,
    updatedBy: string = "Admin",
    prismaClient: PrismaClient | Prisma.TransactionClient = prisma
  ) {
    const db = prismaClient;
    const targetAccount = await db.account.findUnique({
      where: { id: accountId },
    });

    if (!targetAccount) {
      throw new AccountMappingError(`Account with ID "${accountId}" does not exist.`);
    }

    if (!targetAccount.isActive) {
      throw new AccountMappingError(`Cannot map to deactivated account "${targetAccount.code}".`);
    }

    const definition = TRANSACTION_TYPE_DEFINITIONS.find(
      (item) => item.transactionType === transactionType
    );
    if (!definition) {
      throw new AccountMappingError(`Unknown transaction type "${transactionType}".`);
    }
    if (!definition.allowedAccountTypes.includes(targetAccount.type)) {
      throw new AccountMappingError(
        `Cannot map "${transactionType}" to ${targetAccount.code}: expected ${definition.allowedAccountTypes.join(" or ")}, received ${targetAccount.type}.`
      );
    }
    if (targetAccount.level < 4) {
      throw new AccountMappingError(
        `Cannot map "${transactionType}" to summary account "${targetAccount.code}". Select a level-4 posting account.`
      );
    }

    const existing = await db.accountMapping.findFirst({
      where: {
        companyId,
        transactionType,
        categoryScope,
      },
    });

    if (existing) {
      return await db.accountMapping.update({
        where: { id: existing.id },
        data: {
          accountId,
          updatedBy,
        },
        include: { account: true },
      });
    } else {
      return await db.accountMapping.create({
        data: {
          companyId,
          transactionType,
          categoryScope,
          accountId,
          updatedBy,
        },
        include: { account: true },
      });
    }
  }

  /**
   * Returns mapping completeness summary (mapped to active leaf accounts).
   */
  static async getCompleteness(companyId: string = "DEFAULT") {
    const mappings = await this.getAllMappings(companyId);
    const total = mappings.length;

    const accountIds = mappings.map((m) => m.accountId).filter((id): id is string => !!id);
    const accounts = accountIds.length
      ? await prisma.account.findMany({ where: { id: { in: accountIds } } })
      : [];
    const accountMap = new Map(accounts.map((a) => [a.id, a]));

    const fullyValid = mappings.filter((m) => {
      if (!m.accountId) return false;
      const acc = accountMap.get(m.accountId);
      if (!acc) return false;
      if (!acc.isActive) return false;
      if (acc.level < 4) return false;
      return true;
    });

    const configured = fullyValid.length;
    const percentage = total > 0 ? Math.round((configured / total) * 100) : 0;
    const missing = mappings
      .filter((m) => !fullyValid.some((v) => v.transactionType === m.transactionType))
      .map((m) => m.transactionType);

    const inactiveOrNonLeaf = mappings
      .filter((m) => {
        if (!m.accountId) return false;
        const acc = accountMap.get(m.accountId);
        return !!acc && (!acc.isActive || acc.level < 4);
      })
      .map((m) => m.transactionType);

    return {
      total,
      configured,
      percentage,
      isComplete: configured === total,
      missing,
      inactiveOrNonLeaf,
    };
  }

  /**
   * Apply one mapped account to many transaction types ("same as" quick-fill).
   */
  static async applySameAs(
    companyId: string = "DEFAULT",
    sourceTransactionType: string,
    targetTransactionTypes: string[],
    updatedBy: string = "Admin"
  ) {
    const source = await this.resolveAccount({ transactionType: sourceTransactionType, companyId });
    const results = [];
    for (const tt of targetTransactionTypes) {
      if (tt === sourceTransactionType) continue;
      results.push(await this.setMapping(companyId, tt, source.id, null, updatedBy));
    }
    return { accountId: source.id, accountCode: source.code, updated: results.length, results };
  }
}
