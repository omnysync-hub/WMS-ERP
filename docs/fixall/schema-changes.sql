-- =====================================================================
-- FIX-ALL batch (2026-12-01) — schema changes for the FOLLOW-UP deploy.
-- Companion to ERP main after 582f61b7. deploy.sh runs NO migrations:
-- apply this file manually against the production database BEFORE
-- deploying the code, in one transaction, after the usual pg_dump backup.
--
-- If the SQL runs as the postgres superuser, the GRANT block at the end
-- is REQUIRED (the app connects as workman_admin; tables it cannot read
-- fail with Postgres 42501). If it runs AS workman_admin, skip the grants.
-- =====================================================================

BEGIN;

-- ---- #3 Feedback finalize gate: manager override stored on the job ----
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "feedbackOverrideBy" TEXT;
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "feedbackOverrideAt" TIMESTAMP(3);
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "feedbackOverrideReason" TEXT;

-- ---- #4 Late / voided expense claims ----
ALTER TABLE "JobExpenseClaim" ADD COLUMN IF NOT EXISTS "lateAdjustment" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "JobExpenseClaim" ADD COLUMN IF NOT EXISTS "approvedBy" TEXT;
ALTER TABLE "JobExpenseClaim" ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMP(3);
ALTER TABLE "JobExpenseClaim" ADD COLUMN IF NOT EXISTS "voidedBy" TEXT;
ALTER TABLE "JobExpenseClaim" ADD COLUMN IF NOT EXISTS "voidedAt" TIMESTAMP(3);
ALTER TABLE "JobExpenseClaim" ADD COLUMN IF NOT EXISTS "voidReason" TEXT;

-- ---- #6 POS per-line discounts ----
ALTER TABLE "PosSaleItem" ADD COLUMN IF NOT EXISTS "discountAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- ---- #9 Real customer ratings on feedback calls ----
ALTER TABLE "FeedbackCall" ADD COLUMN IF NOT EXISTS "rating" INTEGER;

-- ---- #2 Branch transfers with a receiving leg ----
CREATE TABLE IF NOT EXISTS "StockTransfer" (
    "id" TEXT NOT NULL,
    "transferNumber" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantitySent" DOUBLE PRECISION NOT NULL,
    "quantityReceived" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "fromBranch" TEXT NOT NULL DEFAULT 'Central Warehouse',
    "toBranch" TEXT NOT NULL DEFAULT 'Branch Depot',
    "challanNumber" TEXT,
    "status" TEXT NOT NULL DEFAULT 'in_transit',
    "sentBy" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "receivedBy" TEXT,
    "lastReceivedAt" TIMESTAMP(3),
    "discrepancyQty" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "discrepancyNote" TEXT,
    "closedShortBy" TEXT,
    "closedShortAt" TIMESTAMP(3),
    "notes" TEXT,
    "dispatchLedgerId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StockTransfer_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "StockTransfer_transferNumber_key" ON "StockTransfer"("transferNumber");
CREATE INDEX IF NOT EXISTS "StockTransfer_status_idx" ON "StockTransfer"("status");
CREATE INDEX IF NOT EXISTS "StockTransfer_productId_idx" ON "StockTransfer"("productId");
-- FK to Product (matches the Prisma relation; add only if not present)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'StockTransfer_productId_fkey') THEN
        ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_productId_fkey"
            FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

-- ---- #8 Technician rate-change requests ----
CREATE TABLE IF NOT EXISTS "JobRateChangeRequest" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "jobItemId" TEXT NOT NULL,
    "itemDescription" TEXT NOT NULL,
    "currentRate" DOUBLE PRECISION NOT NULL,
    "proposedRate" DOUBLE PRECISION NOT NULL,
    "note" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "requestedById" TEXT,
    "requestedByName" TEXT NOT NULL,
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "JobRateChangeRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "JobRateChangeRequest_jobId_status_idx" ON "JobRateChangeRequest"("jobId", "status");
CREATE INDEX IF NOT EXISTS "JobRateChangeRequest_status_idx" ON "JobRateChangeRequest"("status");
CREATE INDEX IF NOT EXISTS "JobRateChangeRequest_jobItemId_idx" ON "JobRateChangeRequest"("jobItemId");
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'JobRateChangeRequest_jobId_fkey') THEN
        ALTER TABLE "JobRateChangeRequest" ADD CONSTRAINT "JobRateChangeRequest_jobId_fkey"
            FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'JobRateChangeRequest_jobItemId_fkey') THEN
        ALTER TABLE "JobRateChangeRequest" ADD CONSTRAINT "JobRateChangeRequest_jobItemId_fkey"
            FOREIGN KEY ("jobItemId") REFERENCES "JobItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- ---- #7 Client-supplied idempotency records ----
CREATE TABLE IF NOT EXISTS "IdempotencyRecord" (
    "id" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "actorId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'in_progress',
    "responseStatus" INTEGER,
    "responseBody" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    CONSTRAINT "IdempotencyRecord_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "IdempotencyRecord_endpoint_key_key" ON "IdempotencyRecord"("endpoint", "key");
CREATE INDEX IF NOT EXISTS "IdempotencyRecord_createdAt_idx" ON "IdempotencyRecord"("createdAt");

-- ---- #6 pos_discount baseline mapping (41202 Discounts Allowed) ----
-- Same default the baseline seed uses for job_revenue_discount. Safe to
-- re-run: inserts only when no unscoped pos_discount mapping exists.
INSERT INTO "AccountMapping" ("id", "companyId", "transactionType", "categoryScope", "accountId", "updatedBy", "updatedAt", "createdAt")
SELECT gen_random_uuid()::text, 'DEFAULT', 'pos_discount', NULL, a."id", 'FIX-ALL deploy', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Account" a
WHERE a."code" = '41202'
  AND NOT EXISTS (
      SELECT 1 FROM "AccountMapping" m
      WHERE m."companyId" = 'DEFAULT' AND m."transactionType" = 'pos_discount' AND m."categoryScope" IS NULL
  );

COMMIT;

-- ---- Grants (ONLY when the SQL above ran as postgres, not workman_admin) ----
-- GRANT SELECT, INSERT, UPDATE, DELETE ON "StockTransfer", "JobRateChangeRequest", "IdempotencyRecord" TO workman_admin;
