-- Multi-branch migration 2026-12-15. ADDITIVE + IDEMPOTENT. NOT YET RUN ANYWHERE.
-- Safe to re-run: every statement is IF NOT EXISTS / duplicate_object-guarded.
-- Run order (see scripts/multi-branch/README.md):
--   1. pg_dump backup.  2. this file.  3. scripts/multi-branch/backfill-main.sql.
--   4. deploy code that reads/writes branchId.
-- Null branchId means Main Branch, so old code keeps working between steps.
-- The one non-additive step is dropping the old global unique on
-- Account.code, replaced by @@unique([branchId, code]); existing codes are
-- already globally unique, so no data can violate the new constraint.
-- NOTE: Postgres treats NULLs as distinct in unique indexes, so the
-- (branchId, code) uniqueness only bites once rows are backfilled to MAIN
-- (step 3) — do not create a second branch's accounts before backfilling.

BEGIN;

-- ---------------------------------------------------------------- Branch
CREATE TABLE IF NOT EXISTS "Branch" (
    "id"          TEXT NOT NULL,
    "code"        TEXT NOT NULL,
    "name"        TEXT NOT NULL,
    "address"     TEXT,
    "phone"       TEXT,
    "managerName" TEXT,
    "isMain"      BOOLEAN NOT NULL DEFAULT false,
    "isActive"    BOOLEAN NOT NULL DEFAULT true,
    "settings"    JSONB,
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Branch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "Branch_code_key" ON "Branch" ("code");
CREATE INDEX IF NOT EXISTS "Branch_isActive_idx" ON "Branch" ("isActive");

-- Main Branch seed (fixed id so backfill + code can rely on it; the app
-- must still look MAIN up by code/isMain, never hard-code this id).
INSERT INTO "Branch" ("id", "code", "name", "isMain", "isActive")
VALUES ('branch-main', 'MAIN', 'Main Branch', true, true)
ON CONFLICT ("code") DO NOTHING;

-- ------------------------------------------------------- UserBranchAccess
CREATE TABLE IF NOT EXISTS "UserBranchAccess" (
    "id"          TEXT NOT NULL,
    "userId"      TEXT NOT NULL,
    "branchId"    TEXT NOT NULL,
    "grantedById" TEXT,
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "UserBranchAccess_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "UserBranchAccess_userId_branchId_key"
  ON "UserBranchAccess" ("userId", "branchId");
CREATE INDEX IF NOT EXISTS "UserBranchAccess_branchId_idx"
  ON "UserBranchAccess" ("branchId");
DO $$ BEGIN
  ALTER TABLE "UserBranchAccess" ADD CONSTRAINT "UserBranchAccess_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "ErpUser"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "UserBranchAccess" ADD CONSTRAINT "UserBranchAccess_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- --------------------------------------------------------- BranchTransfer
CREATE TABLE IF NOT EXISTS "BranchTransfer" (
    "id"            TEXT NOT NULL,
    "transferNo"    TEXT NOT NULL,
    "type"          TEXT NOT NULL,
    "fromBranchId"  TEXT NOT NULL,
    "toBranchId"    TEXT NOT NULL,
    "status"        TEXT NOT NULL DEFAULT 'draft',
    "amount"        DECIMAL(65,30),
    "fromAccountId" TEXT,
    "toAccountId"   TEXT,
    "requestedById" TEXT NOT NULL,
    "approvedById"  TEXT,
    "approvedAt"    TIMESTAMP(3),
    "dispatchedAt"  TIMESTAMP(3),
    "receivedAt"    TIMESTAMP(3),
    "notes"         TEXT,
    "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BranchTransfer_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "BranchTransfer_transferNo_key"
  ON "BranchTransfer" ("transferNo");
CREATE INDEX IF NOT EXISTS "BranchTransfer_fromBranchId_status_idx"
  ON "BranchTransfer" ("fromBranchId", "status");
CREATE INDEX IF NOT EXISTS "BranchTransfer_toBranchId_status_idx"
  ON "BranchTransfer" ("toBranchId", "status");
CREATE INDEX IF NOT EXISTS "BranchTransfer_type_status_idx"
  ON "BranchTransfer" ("type", "status");
CREATE INDEX IF NOT EXISTS "BranchTransfer_requestedById_idx"
  ON "BranchTransfer" ("requestedById");
DO $$ BEGIN
  ALTER TABLE "BranchTransfer" ADD CONSTRAINT "BranchTransfer_fromBranchId_fkey"
    FOREIGN KEY ("fromBranchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "BranchTransfer" ADD CONSTRAINT "BranchTransfer_toBranchId_fkey"
    FOREIGN KEY ("toBranchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "BranchTransfer" ADD CONSTRAINT "BranchTransfer_fromAccountId_fkey"
    FOREIGN KEY ("fromAccountId") REFERENCES "Account"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "BranchTransfer" ADD CONSTRAINT "BranchTransfer_toAccountId_fkey"
    FOREIGN KEY ("toAccountId") REFERENCES "Account"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "BranchTransfer" ADD CONSTRAINT "BranchTransfer_requestedById_fkey"
    FOREIGN KEY ("requestedById") REFERENCES "ErpUser"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "BranchTransfer" ADD CONSTRAINT "BranchTransfer_approvedById_fkey"
    FOREIGN KEY ("approvedById") REFERENCES "ErpUser"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ----------------------------------------------------- BranchTransferItem
CREATE TABLE IF NOT EXISTS "BranchTransferItem" (
    "id"          TEXT NOT NULL,
    "transferId"  TEXT NOT NULL,
    "productId"   TEXT NOT NULL,
    "quantity"    DOUBLE PRECISION NOT NULL,
    "receivedQty" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "shortQty"    DOUBLE PRECISION NOT NULL DEFAULT 0,
    "unitCost"    DECIMAL(65,30) NOT NULL DEFAULT 0,
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BranchTransferItem_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "BranchTransferItem_transferId_idx"
  ON "BranchTransferItem" ("transferId");
CREATE INDEX IF NOT EXISTS "BranchTransferItem_productId_idx"
  ON "BranchTransferItem" ("productId");
DO $$ BEGIN
  ALTER TABLE "BranchTransferItem" ADD CONSTRAINT "BranchTransferItem_transferId_fkey"
    FOREIGN KEY ("transferId") REFERENCES "BranchTransfer"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "BranchTransferItem" ADD CONSTRAINT "BranchTransferItem_productId_fkey"
    FOREIGN KEY ("productId") REFERENCES "Product"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ------------------------------------------- branchId on all scoped tables
ALTER TABLE "ErpUser" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "Employee" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "JobExpenseClaim" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "HisaabSettlement" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "StockLedger" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "StockTransfer" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "InventoryRequest" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "StockReturn" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "PurchaseRequisition" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "RequestForQuotation" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "PurchaseOrder" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "GoodsReceipt" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "SupplierInvoice" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "SupplierPayment" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "Account" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "JournalEntry" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "Quotation" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "FinancialAccount" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "BankStatementLine" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "AttendanceLog" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "DevicePunch" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "PayrollRun" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "Payslip" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "EmployeeAdvance" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "EmployeeFine" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "LeaveRequest" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "Project" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "ProjectExpense" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "FeedbackCall" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "PosSale" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "WorkshopJobCard" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "BikeMeterReading" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "Asset" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "Candidate" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "ActivityLog" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "TechnicianLocationPing" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "GeofenceZone" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "FiscalPeriod" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "FixedAsset" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "CustomerLedgerEntry" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "VendorLedgerEntry" ADD COLUMN IF NOT EXISTS "branchId" TEXT;

-- Account: core-account lock flag.
ALTER TABLE "Account" ADD COLUMN IF NOT EXISTS "isCoreLocked" BOOLEAN NOT NULL DEFAULT false;

-- Foreign keys to Branch (RESTRICT: a branch with data cannot be deleted).
DO $$ BEGIN
  ALTER TABLE "ErpUser" ADD CONSTRAINT "ErpUser_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Employee" ADD CONSTRAINT "Employee_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Job" ADD CONSTRAINT "Job_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "JobExpenseClaim" ADD CONSTRAINT "JobExpenseClaim_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "HisaabSettlement" ADD CONSTRAINT "HisaabSettlement_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "StockLedger" ADD CONSTRAINT "StockLedger_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "InventoryRequest" ADD CONSTRAINT "InventoryRequest_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "StockReturn" ADD CONSTRAINT "StockReturn_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "PurchaseRequisition" ADD CONSTRAINT "PurchaseRequisition_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "RequestForQuotation" ADD CONSTRAINT "RequestForQuotation_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "PurchaseOrder" ADD CONSTRAINT "PurchaseOrder_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "GoodsReceipt" ADD CONSTRAINT "GoodsReceipt_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SupplierInvoice" ADD CONSTRAINT "SupplierInvoice_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SupplierPayment" ADD CONSTRAINT "SupplierPayment_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Account" ADD CONSTRAINT "Account_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Quotation" ADD CONSTRAINT "Quotation_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "FinancialAccount" ADD CONSTRAINT "FinancialAccount_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "BankStatementLine" ADD CONSTRAINT "BankStatementLine_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "AttendanceLog" ADD CONSTRAINT "AttendanceLog_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "DevicePunch" ADD CONSTRAINT "DevicePunch_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "PayrollRun" ADD CONSTRAINT "PayrollRun_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Payslip" ADD CONSTRAINT "Payslip_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "EmployeeAdvance" ADD CONSTRAINT "EmployeeAdvance_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "EmployeeFine" ADD CONSTRAINT "EmployeeFine_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Project" ADD CONSTRAINT "Project_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "ProjectExpense" ADD CONSTRAINT "ProjectExpense_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "FeedbackCall" ADD CONSTRAINT "FeedbackCall_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "PosSale" ADD CONSTRAINT "PosSale_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "WorkshopJobCard" ADD CONSTRAINT "WorkshopJobCard_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "BikeMeterReading" ADD CONSTRAINT "BikeMeterReading_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Asset" ADD CONSTRAINT "Asset_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Candidate" ADD CONSTRAINT "Candidate_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "ActivityLog" ADD CONSTRAINT "ActivityLog_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "TechnicianLocationPing" ADD CONSTRAINT "TechnicianLocationPing_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "GeofenceZone" ADD CONSTRAINT "GeofenceZone_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "FiscalPeriod" ADD CONSTRAINT "FiscalPeriod_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "FixedAsset" ADD CONSTRAINT "FixedAsset_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "CustomerLedgerEntry" ADD CONSTRAINT "CustomerLedgerEntry_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "VendorLedgerEntry" ADD CONSTRAINT "VendorLedgerEntry_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Indexes (Prisma @@index([branchId]) naming).
CREATE INDEX IF NOT EXISTS "ErpUser_branchId_idx" ON "ErpUser" ("branchId");
CREATE INDEX IF NOT EXISTS "Employee_branchId_idx" ON "Employee" ("branchId");
CREATE INDEX IF NOT EXISTS "Job_branchId_idx" ON "Job" ("branchId");
CREATE INDEX IF NOT EXISTS "JobExpenseClaim_branchId_idx" ON "JobExpenseClaim" ("branchId");
CREATE INDEX IF NOT EXISTS "HisaabSettlement_branchId_idx" ON "HisaabSettlement" ("branchId");
CREATE INDEX IF NOT EXISTS "StockLedger_branchId_idx" ON "StockLedger" ("branchId");
CREATE INDEX IF NOT EXISTS "StockTransfer_branchId_idx" ON "StockTransfer" ("branchId");
CREATE INDEX IF NOT EXISTS "InventoryRequest_branchId_idx" ON "InventoryRequest" ("branchId");
CREATE INDEX IF NOT EXISTS "StockReturn_branchId_idx" ON "StockReturn" ("branchId");
CREATE INDEX IF NOT EXISTS "PurchaseRequisition_branchId_idx" ON "PurchaseRequisition" ("branchId");
CREATE INDEX IF NOT EXISTS "RequestForQuotation_branchId_idx" ON "RequestForQuotation" ("branchId");
CREATE INDEX IF NOT EXISTS "PurchaseOrder_branchId_idx" ON "PurchaseOrder" ("branchId");
CREATE INDEX IF NOT EXISTS "GoodsReceipt_branchId_idx" ON "GoodsReceipt" ("branchId");
CREATE INDEX IF NOT EXISTS "SupplierInvoice_branchId_idx" ON "SupplierInvoice" ("branchId");
CREATE INDEX IF NOT EXISTS "SupplierPayment_branchId_idx" ON "SupplierPayment" ("branchId");
CREATE INDEX IF NOT EXISTS "Account_branchId_idx" ON "Account" ("branchId");
CREATE INDEX IF NOT EXISTS "JournalEntry_branchId_idx" ON "JournalEntry" ("branchId");
CREATE INDEX IF NOT EXISTS "Invoice_branchId_idx" ON "Invoice" ("branchId");
CREATE INDEX IF NOT EXISTS "Quotation_branchId_idx" ON "Quotation" ("branchId");
CREATE INDEX IF NOT EXISTS "FinancialAccount_branchId_idx" ON "FinancialAccount" ("branchId");
CREATE INDEX IF NOT EXISTS "BankStatementLine_branchId_idx" ON "BankStatementLine" ("branchId");
CREATE INDEX IF NOT EXISTS "AttendanceLog_branchId_idx" ON "AttendanceLog" ("branchId");
CREATE INDEX IF NOT EXISTS "DevicePunch_branchId_idx" ON "DevicePunch" ("branchId");
CREATE INDEX IF NOT EXISTS "PayrollRun_branchId_idx" ON "PayrollRun" ("branchId");
CREATE INDEX IF NOT EXISTS "Payslip_branchId_idx" ON "Payslip" ("branchId");
CREATE INDEX IF NOT EXISTS "EmployeeAdvance_branchId_idx" ON "EmployeeAdvance" ("branchId");
CREATE INDEX IF NOT EXISTS "EmployeeFine_branchId_idx" ON "EmployeeFine" ("branchId");
CREATE INDEX IF NOT EXISTS "LeaveRequest_branchId_idx" ON "LeaveRequest" ("branchId");
CREATE INDEX IF NOT EXISTS "Project_branchId_idx" ON "Project" ("branchId");
CREATE INDEX IF NOT EXISTS "ProjectExpense_branchId_idx" ON "ProjectExpense" ("branchId");
CREATE INDEX IF NOT EXISTS "FeedbackCall_branchId_idx" ON "FeedbackCall" ("branchId");
CREATE INDEX IF NOT EXISTS "PosSale_branchId_idx" ON "PosSale" ("branchId");
CREATE INDEX IF NOT EXISTS "WorkshopJobCard_branchId_idx" ON "WorkshopJobCard" ("branchId");
CREATE INDEX IF NOT EXISTS "BikeMeterReading_branchId_idx" ON "BikeMeterReading" ("branchId");
CREATE INDEX IF NOT EXISTS "Asset_branchId_idx" ON "Asset" ("branchId");
CREATE INDEX IF NOT EXISTS "Candidate_branchId_idx" ON "Candidate" ("branchId");
CREATE INDEX IF NOT EXISTS "ActivityLog_branchId_idx" ON "ActivityLog" ("branchId");
CREATE INDEX IF NOT EXISTS "TechnicianLocationPing_branchId_idx" ON "TechnicianLocationPing" ("branchId");
CREATE INDEX IF NOT EXISTS "GeofenceZone_branchId_idx" ON "GeofenceZone" ("branchId");
CREATE INDEX IF NOT EXISTS "FiscalPeriod_branchId_idx" ON "FiscalPeriod" ("branchId");
CREATE INDEX IF NOT EXISTS "FixedAsset_branchId_idx" ON "FixedAsset" ("branchId");
CREATE INDEX IF NOT EXISTS "CustomerLedgerEntry_branchId_idx" ON "CustomerLedgerEntry" ("branchId");
CREATE INDEX IF NOT EXISTS "VendorLedgerEntry_branchId_idx" ON "VendorLedgerEntry" ("branchId");

-- Account.code: global unique -> per-branch unique.
DROP INDEX IF EXISTS "Account_code_key";
CREATE UNIQUE INDEX IF NOT EXISTS "Account_branchId_code_key"
  ON "Account" ("branchId", "code");

COMMIT;

-- =====================================================================
-- Integration A additions (2026-12-15): branchId on the seven models the
-- schema slice left branchId-less. ADDITIVE + IDEMPOTENT, same rules as
-- above; safe to re-run and safe to run on its own after the block above.
-- Null branchId means Main Branch. The backfill at the end stamps legacy
-- rows to MAIN (no-op if MAIN is absent, and no-op on re-run).
--
-- Audit-stamp fallback: slices that resolved these models' branch via
-- ActivityLog audit stamps (POS register sessions, workshop tools/counts,
-- dashboards) keep working unchanged -- the column is nullable/additive
-- and nothing reads it yet; the stamp stays authoritative until a slice
-- switches to the column. Rows created in a non-main branch before this
-- column existed keep their stamp, but this backfill stamps every NULL
-- row MAIN, so a slice switching to the column must reconcile against
-- audit stamps first (or run the backfill before any non-main branch
-- creates such rows).
-- =====================================================================

BEGIN;

-- branchId columns
ALTER TABLE "PosRegisterSession" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "WorkshopTool" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "WorkshopToolCount" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "JobRequisition" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "OfflineGapLog" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "TechnicianConsentRecord" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "MobileAppRequest" ADD COLUMN IF NOT EXISTS "branchId" TEXT;

-- Foreign keys to Branch (RESTRICT: a branch with data cannot be deleted).
DO $$ BEGIN
  ALTER TABLE "PosRegisterSession" ADD CONSTRAINT "PosRegisterSession_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "WorkshopTool" ADD CONSTRAINT "WorkshopTool_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "WorkshopToolCount" ADD CONSTRAINT "WorkshopToolCount_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "JobRequisition" ADD CONSTRAINT "JobRequisition_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "OfflineGapLog" ADD CONSTRAINT "OfflineGapLog_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "TechnicianConsentRecord" ADD CONSTRAINT "TechnicianConsentRecord_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "MobileAppRequest" ADD CONSTRAINT "MobileAppRequest_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Indexes (Prisma @@index([branchId]) naming).
CREATE INDEX IF NOT EXISTS "PosRegisterSession_branchId_idx" ON "PosRegisterSession" ("branchId");
CREATE INDEX IF NOT EXISTS "WorkshopTool_branchId_idx" ON "WorkshopTool" ("branchId");
CREATE INDEX IF NOT EXISTS "WorkshopToolCount_branchId_idx" ON "WorkshopToolCount" ("branchId");
CREATE INDEX IF NOT EXISTS "JobRequisition_branchId_idx" ON "JobRequisition" ("branchId");
CREATE INDEX IF NOT EXISTS "OfflineGapLog_branchId_idx" ON "OfflineGapLog" ("branchId");
CREATE INDEX IF NOT EXISTS "TechnicianConsentRecord_branchId_idx" ON "TechnicianConsentRecord" ("branchId");
CREATE INDEX IF NOT EXISTS "MobileAppRequest_branchId_idx" ON "MobileAppRequest" ("branchId");

-- Backfill legacy rows to Main Branch (idempotent; mirrors
-- scripts/multi-branch/backfill-main.sql, which carries the same updates
-- for the documented run order).
UPDATE "PosRegisterSession" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "WorkshopTool" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "WorkshopToolCount" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "JobRequisition" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "OfflineGapLog" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "TechnicianConsentRecord" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "MobileAppRequest" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;

COMMIT;
