-- ============================================================================
-- WMS ERP — Payroll programme migration (2026-12-10)
-- Client complaints: attendance not showing at payroll, fines, tax/EOBI
-- procedure, slip format, manual leave, manual attendance, edit slips
-- + configurable absent deduction / tax slabs / EOBI modes.
--
-- Idempotent: safe to run more than once. Server deploy runs NO migrations —
-- apply manually BEFORE deploying the code (new code reads these columns).
-- Take a pg_dump backup first.
-- ============================================================================

BEGIN;

-- 1. PayrollRun: real period bounds + effective options snapshot -------------
ALTER TABLE "PayrollRun" ADD COLUMN IF NOT EXISTS "periodStart" TIMESTAMP(3);
ALTER TABLE "PayrollRun" ADD COLUMN IF NOT EXISTS "periodEnd"   TIMESTAMP(3);
ALTER TABLE "PayrollRun" ADD COLUMN IF NOT EXISTS "options"     JSONB;

-- 2. Payslip: fine / absent / leave deductions + attendance snapshot + note --
ALTER TABLE "Payslip" ADD COLUMN IF NOT EXISTS "fineDeduction"   DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Payslip" ADD COLUMN IF NOT EXISTS "absentDeduction" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Payslip" ADD COLUMN IF NOT EXISTS "leaveDeduction"  DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Payslip" ADD COLUMN IF NOT EXISTS "presentDays"     INTEGER;
ALTER TABLE "Payslip" ADD COLUMN IF NOT EXISTS "absentDays"      INTEGER;
ALTER TABLE "Payslip" ADD COLUMN IF NOT EXISTS "leaveDays"       INTEGER;
ALTER TABLE "Payslip" ADD COLUMN IF NOT EXISTS "weeklyOffDays"   INTEGER;
ALTER TABLE "Payslip" ADD COLUMN IF NOT EXISTS "punchCount"      INTEGER;
ALTER TABLE "Payslip" ADD COLUMN IF NOT EXISTS "note"            TEXT;

-- 3. AttendanceLog: provenance for HR-entered (manual) punches ----------------
ALTER TABLE "AttendanceLog" ADD COLUMN IF NOT EXISTS "source"    TEXT NOT NULL DEFAULT 'app';
ALTER TABLE "AttendanceLog" ADD COLUMN IF NOT EXISTS "createdBy" TEXT;

-- 4. EmployeeFine (mirrors EmployeeAdvance) ------------------------------------
CREATE TABLE IF NOT EXISTS "EmployeeFine" (
    "id"           TEXT NOT NULL,
    "employeeId"   TEXT NOT NULL,
    "amount"       DOUBLE PRECISION NOT NULL,
    "reason"       TEXT NOT NULL,
    "fineDate"     TIMESTAMP(3) NOT NULL,
    "status"       TEXT NOT NULL DEFAULT 'active',
    "appliedRunId" TEXT,
    "createdBy"    TEXT NOT NULL DEFAULT 'HR',
    "notes"        TEXT,
    "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EmployeeFine_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "EmployeeFine_employeeId_status_idx"
    ON "EmployeeFine" ("employeeId", "status");
CREATE INDEX IF NOT EXISTS "EmployeeFine_status_fineDate_idx"
    ON "EmployeeFine" ("status", "fineDate");
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'EmployeeFine_employeeId_fkey'
    ) THEN
        ALTER TABLE "EmployeeFine"
            ADD CONSTRAINT "EmployeeFine_employeeId_fkey"
            FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

-- 5. Fine income GL account 42103 Staff Fine Income (under 4210 Other Income) -
INSERT INTO "Account" ("id", "code", "name", "type", "description",
                       "isActive", "isSystem", "level", "parentId",
                       "currency", "companyId", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, '42103', 'Staff Fine Income', 'revenue',
       'Staff fines deducted through payroll',
       true, true, 4,
       (SELECT "id" FROM "Account" WHERE "code" = '4210'),
       'PKR', 'DEFAULT', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "Account" WHERE "code" = '42103');

-- 6. Account mapping: payroll_fine_income -> 42103 ----------------------------
INSERT INTO "AccountMapping" ("id", "companyId", "transactionType",
                              "categoryScope", "accountId", "updatedBy",
                              "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, 'DEFAULT', 'payroll_fine_income', NULL,
       (SELECT "id" FROM "Account" WHERE "code" = '42103'),
       'payroll-programme-2026-12-10', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (
    SELECT 1 FROM "AccountMapping"
    WHERE "companyId" = 'DEFAULT'
      AND "transactionType" = 'payroll_fine_income'
      AND "categoryScope" IS NULL
);

COMMIT;

-- Verify (run after, expect: fine account 1 row, mapping 1 row, new columns):
-- SELECT code, name FROM "Account" WHERE code = '42103';
-- SELECT "transactionType", "accountId" FROM "AccountMapping"
--   WHERE "transactionType" = 'payroll_fine_income';
-- SELECT column_name FROM information_schema.columns
--   WHERE table_name = 'Payslip' AND column_name IN
--   ('fineDeduction','absentDeduction','leaveDeduction','presentDays','punchCount','note');
