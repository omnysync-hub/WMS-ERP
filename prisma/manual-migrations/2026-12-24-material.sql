-- Module 06 — Material: AM accept, partial store issue, shortfall PR,
-- daily usage, final return. SQL PROPOSAL ONLY (2026-12-24).
-- Additive + idempotent. Apply BEFORE deploying the module-06 code;
-- prisma/schema.prisma is NOT edited by this module (integrator adds the
-- matching models/fields there — see build-06-material.md for the exact
-- Prisma block). Code reads the new tables/columns via `db` (prisma as
-- any), so it typechecks before and after the schema lands, but the new
-- actions will 500 until this SQL is applied. Do not deploy code first.
BEGIN;

-- Cumulative quantity counters on the request. `qty` stays the original
-- requested/accepted qty and is never mutated by partial issue/return.
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "qtyIssued"    DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "qtyDelivered" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "qtyUsed"      DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "qtyReturned"  DOUBLE PRECISION NOT NULL DEFAULT 0;
-- Variance sign-off for issued <> used + returned (AM/PM, note mandatory
-- in the API) so completion is not blocked forever by genuine loss.
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "varianceNote"       TEXT;
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "varianceApprovedBy" TEXT;
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "varianceApprovedAt" TIMESTAMP(3);
-- Batch2b columns (re-stated idempotently: signed-DC/MIR signer evidence
-- and issue-time stock cost; harmless if batch2b already applied them).
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "stockUnitCost" DOUBLE PRECISION;
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "signedDcBy"    TEXT;
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "signedDcAt"    TIMESTAMP(3);
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "mirSignedBy"   TEXT;
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "mirSignedAt"   TIMESTAMP(3);
ALTER TABLE "ProjectMaterialRequest" ADD COLUMN IF NOT EXISTS "signedByName"  TEXT;

-- One row per DC issue: partial issues get their own DC number, product
-- and stock ledger row. Request.dcNumber/stockLedgerId keep the LATEST
-- issue for back-compat readers.
CREATE TABLE IF NOT EXISTS "ProjectMaterialIssue" (
  "id"                TEXT PRIMARY KEY,
  "projectId"         TEXT NOT NULL REFERENCES "Project"("id") ON DELETE CASCADE,
  "materialRequestId" TEXT NOT NULL REFERENCES "ProjectMaterialRequest"("id") ON DELETE CASCADE,
  "dcNumber"          TEXT NOT NULL,
  "qtyIssued"         DOUBLE PRECISION NOT NULL,
  "productId"         TEXT,
  "stockLedgerId"     TEXT,
  "stockUnitCost"     DOUBLE PRECISION,
  "purchased"         BOOLEAN NOT NULL DEFAULT false,
  "prId"              TEXT,
  "issuedBy"          TEXT,
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "ProjectMaterialIssue_project_dc_unique"
  ON "ProjectMaterialIssue"("projectId", "dcNumber");
CREATE INDEX IF NOT EXISTS "ProjectMaterialIssue_request_idx"
  ON "ProjectMaterialIssue"("materialRequestId");

-- Daily usage posted by the supervisor (app). qtyUsed + wastageQty both
-- draw down the on-site balance; wastage is kept separate for audit.
-- idempotencyKey makes offline-queue replays post exactly once.
CREATE TABLE IF NOT EXISTS "ProjectMaterialUsage" (
  "id"                TEXT PRIMARY KEY,
  "projectId"         TEXT NOT NULL REFERENCES "Project"("id") ON DELETE CASCADE,
  "materialRequestId" TEXT NOT NULL REFERENCES "ProjectMaterialRequest"("id") ON DELETE CASCADE,
  "boqItemId"         TEXT,
  "date"              TIMESTAMP(3) NOT NULL,
  "qtyUsed"           DOUBLE PRECISION NOT NULL DEFAULT 0,
  "wastageQty"        DOUBLE PRECISION NOT NULL DEFAULT 0,
  "note"              TEXT,
  "photoUrl"          TEXT,
  "postedBy"          TEXT,
  "idempotencyKey"    TEXT,
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "ProjectMaterialUsage_idempotency_unique"
  ON "ProjectMaterialUsage"("idempotencyKey") WHERE "idempotencyKey" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "ProjectMaterialUsage_request_date_idx"
  ON "ProjectMaterialUsage"("materialRequestId", "date");
CREATE INDEX IF NOT EXISTS "ProjectMaterialUsage_project_date_idx"
  ON "ProjectMaterialUsage"("projectId", "date");

-- Two-step final return: supervisor requests (photo/condition), store
-- confirms physical receipt -> only then restock + GL. Unconfirmed rows
-- never touch stock.
CREATE TABLE IF NOT EXISTS "ProjectMaterialReturn" (
  "id"                TEXT PRIMARY KEY,
  "projectId"         TEXT NOT NULL REFERENCES "Project"("id") ON DELETE CASCADE,
  "materialRequestId" TEXT NOT NULL REFERENCES "ProjectMaterialRequest"("id") ON DELETE CASCADE,
  "qty"               DOUBLE PRECISION NOT NULL,
  "status"            TEXT NOT NULL DEFAULT 'requested', -- requested | confirmed | rejected
  "note"              TEXT,
  "photoUrl"          TEXT,
  "requestedBy"       TEXT,
  "confirmedBy"       TEXT,
  "confirmedAt"       TIMESTAMP(3),
  "rejectReason"      TEXT,
  "returnLedgerId"    TEXT,
  "restockedQty"      DOUBLE PRECISION NOT NULL DEFAULT 0,
  "idempotencyKey"    TEXT,
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "ProjectMaterialReturn_idempotency_unique"
  ON "ProjectMaterialReturn"("idempotencyKey") WHERE "idempotencyKey" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "ProjectMaterialReturn_request_status_idx"
  ON "ProjectMaterialReturn"("materialRequestId", "status");

-- Shortfall PR linkage: a PR item raised for exactly one material
-- request's shortfall. Repeat shortfalls on the same BOQ line are
-- separate PRs (the BOQ->PR one-shot rule does not apply here).
ALTER TABLE "PurchaseRequisitionItem" ADD COLUMN IF NOT EXISTS "materialRequestId" TEXT;
CREATE INDEX IF NOT EXISTS "PurchaseRequisitionItem_materialRequest_idx"
  ON "PurchaseRequisitionItem"("materialRequestId");

-- Backfill counters for rows issued under the old all-or-nothing flow so
-- balances read correctly from day one. Only touches zero-counter rows.
UPDATE "ProjectMaterialRequest"
   SET "qtyIssued" = "qty"
 WHERE "qtyIssued" = 0 AND "status" IN ('issued','purchased','delivered','installed');
UPDATE "ProjectMaterialRequest"
   SET "qtyDelivered" = "qtyIssued"
 WHERE "qtyDelivered" = 0 AND "status" IN ('delivered','installed');
-- Old MIR approval meant the whole qty was installed/used.
UPDATE "ProjectMaterialRequest"
   SET "qtyUsed" = "qtyIssued"
 WHERE "qtyUsed" = 0 AND "status" = 'installed' AND "mirStatus" = 'approved';

COMMIT;
