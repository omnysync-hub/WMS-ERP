-- POS + Inventory deep-audit fixes (2026-12-16). Additive only.
-- Apply BEFORE deploying the matching code. Safe to re-run (IF NOT EXISTS).
-- NOTE: the two UNIQUE indexes will fail if duplicate FBR numbers already
-- exist; check first:
--   SELECT "fbrInvoiceNumber", count(*) FROM "PosSale"
--    WHERE "fbrInvoiceNumber" IS NOT NULL GROUP BY 1 HAVING count(*) > 1;
--   SELECT "fbrCreditNoteNumber", count(*) FROM "PosReturn"
--    WHERE "fbrCreditNoteNumber" IS NOT NULL GROUP BY 1 HAVING count(*) > 1;

-- C1 approval binding / single-use
ALTER TABLE "PosApproval" ADD COLUMN IF NOT EXISTS "customerId" TEXT;
ALTER TABLE "PosApproval" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);
ALTER TABLE "PosApproval" ADD COLUMN IF NOT EXISTS "consumedAt" TIMESTAMP(3);

-- H4 installation-job dedupe anchor
ALTER TABLE "PosSale" ADD COLUMN IF NOT EXISTS "installationJobId" TEXT;

-- H2 FBR numbers unique (sequential generation is in code, advisory-locked)
CREATE UNIQUE INDEX IF NOT EXISTS "PosSale_fbrInvoiceNumber_key" ON "PosSale" ("fbrInvoiceNumber");
CREATE UNIQUE INDEX IF NOT EXISTS "PosReturn_fbrCreditNoteNumber_key" ON "PosReturn" ("fbrCreditNoteNumber");

-- C6 normalised serial uniqueness (backfill existing rows first)
ALTER TABLE "PosUnitSerial" ADD COLUMN IF NOT EXISTS "indoorNorm" TEXT;
ALTER TABLE "PosUnitSerial" ADD COLUMN IF NOT EXISTS "outdoorNorm" TEXT;
UPDATE "PosUnitSerial" SET "indoorNorm" = upper(btrim("indoorSerial")) WHERE "indoorNorm" IS NULL;
UPDATE "PosUnitSerial" SET "outdoorNorm" = upper(btrim("outdoorSerial")) WHERE "outdoorNorm" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "PosUnitSerial_indoorNorm_key" ON "PosUnitSerial" ("indoorNorm");
CREATE UNIQUE INDEX IF NOT EXISTS "PosUnitSerial_outdoorNorm_key" ON "PosUnitSerial" ("outdoorNorm");

-- C4: at most one open register session (partial unique index).
-- Fails if two sessions are currently open; close the extras first.
CREATE UNIQUE INDEX IF NOT EXISTS "PosRegisterSession_one_open" ON "PosRegisterSession" (("status")) WHERE "status" = 'open';
