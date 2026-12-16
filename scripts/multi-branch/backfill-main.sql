-- Backfill legacy rows to the Main Branch (multi-branch, 2026-12-15).
-- NOT YET RUN ANYWHERE. Run AFTER prisma/migrations-manual/2026-12-15-multi-branch.sql.
-- Idempotent: only NULL branchId rows are touched, so re-running is a no-op.
--
-- ErpUser is deliberately EXCLUDED: role 'admin' with branchId NULL is the
-- Super Admin, and existing branch-less users must not be silently locked
-- to MAIN. Assign users to branches explicitly (Settings > Branches /
-- UserBranchAccess) after this backfill. Every other scoped table's
-- legacy rows belong to Main Branch by definition.

BEGIN;

-- Fail loudly if the migration seed did not run.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Branch" WHERE "code" = 'MAIN' AND "isMain") THEN
    RAISE EXCEPTION 'MAIN branch missing - run 2026-12-15-multi-branch.sql first';
  END IF;
END $$;

UPDATE "Employee" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "Job" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "JobExpenseClaim" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "HisaabSettlement" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "StockLedger" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "StockTransfer" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "InventoryRequest" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "StockReturn" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "PurchaseRequisition" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "RequestForQuotation" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "PurchaseOrder" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "GoodsReceipt" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "SupplierInvoice" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "SupplierPayment" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "Account" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "JournalEntry" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "Invoice" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "Quotation" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "FinancialAccount" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "BankStatementLine" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "AttendanceLog" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "DevicePunch" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "PayrollRun" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "Payslip" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "EmployeeAdvance" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "EmployeeFine" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "LeaveRequest" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "Project" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "ProjectExpense" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "FeedbackCall" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "PosSale" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "WorkshopJobCard" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "BikeMeterReading" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "Asset" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "Candidate" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "ActivityLog" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "TechnicianLocationPing" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "GeofenceZone" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "FiscalPeriod" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "FixedAsset" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "CustomerLedgerEntry" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
UPDATE "VendorLedgerEntry" SET "branchId" = (SELECT "id" FROM "Branch" WHERE "code" = 'MAIN')
 WHERE "branchId" IS NULL;
-- Integration A additions (2026-12-15): models that gained branchId late.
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

-- Verification (run manually; every count must be 0 except ErpUser, whose
-- NULLs are super admins / not-yet-assigned users):
-- SELECT 'ErpUser', COUNT(*) FROM "ErpUser" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'Employee', COUNT(*) FROM "Employee" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'Job', COUNT(*) FROM "Job" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'JobExpenseClaim', COUNT(*) FROM "JobExpenseClaim" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'HisaabSettlement', COUNT(*) FROM "HisaabSettlement" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'StockLedger', COUNT(*) FROM "StockLedger" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'StockTransfer', COUNT(*) FROM "StockTransfer" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'InventoryRequest', COUNT(*) FROM "InventoryRequest" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'StockReturn', COUNT(*) FROM "StockReturn" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'PurchaseRequisition', COUNT(*) FROM "PurchaseRequisition" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'RequestForQuotation', COUNT(*) FROM "RequestForQuotation" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'PurchaseOrder', COUNT(*) FROM "PurchaseOrder" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'GoodsReceipt', COUNT(*) FROM "GoodsReceipt" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'SupplierInvoice', COUNT(*) FROM "SupplierInvoice" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'SupplierPayment', COUNT(*) FROM "SupplierPayment" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'Account', COUNT(*) FROM "Account" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'JournalEntry', COUNT(*) FROM "JournalEntry" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'Invoice', COUNT(*) FROM "Invoice" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'Quotation', COUNT(*) FROM "Quotation" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'FinancialAccount', COUNT(*) FROM "FinancialAccount" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'BankStatementLine', COUNT(*) FROM "BankStatementLine" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'AttendanceLog', COUNT(*) FROM "AttendanceLog" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'DevicePunch', COUNT(*) FROM "DevicePunch" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'PayrollRun', COUNT(*) FROM "PayrollRun" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'Payslip', COUNT(*) FROM "Payslip" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'EmployeeAdvance', COUNT(*) FROM "EmployeeAdvance" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'EmployeeFine', COUNT(*) FROM "EmployeeFine" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'LeaveRequest', COUNT(*) FROM "LeaveRequest" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'Project', COUNT(*) FROM "Project" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'ProjectExpense', COUNT(*) FROM "ProjectExpense" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'FeedbackCall', COUNT(*) FROM "FeedbackCall" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'PosSale', COUNT(*) FROM "PosSale" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'WorkshopJobCard', COUNT(*) FROM "WorkshopJobCard" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'BikeMeterReading', COUNT(*) FROM "BikeMeterReading" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'Asset', COUNT(*) FROM "Asset" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'Candidate', COUNT(*) FROM "Candidate" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'ActivityLog', COUNT(*) FROM "ActivityLog" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'TechnicianLocationPing', COUNT(*) FROM "TechnicianLocationPing" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'GeofenceZone', COUNT(*) FROM "GeofenceZone" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'FiscalPeriod', COUNT(*) FROM "FiscalPeriod" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'FixedAsset', COUNT(*) FROM "FixedAsset" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'CustomerLedgerEntry', COUNT(*) FROM "CustomerLedgerEntry" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'VendorLedgerEntry', COUNT(*) FROM "VendorLedgerEntry" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'PosRegisterSession', COUNT(*) FROM "PosRegisterSession" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'WorkshopTool', COUNT(*) FROM "WorkshopTool" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'WorkshopToolCount', COUNT(*) FROM "WorkshopToolCount" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'JobRequisition', COUNT(*) FROM "JobRequisition" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'OfflineGapLog', COUNT(*) FROM "OfflineGapLog" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'TechnicianConsentRecord', COUNT(*) FROM "TechnicianConsentRecord" WHERE "branchId" IS NULL
-- UNION ALL
-- SELECT 'MobileAppRequest', COUNT(*) FROM "MobileAppRequest" WHERE "branchId" IS NULL;
