-- Deep-audit 2026-12-16 fix batch: Accounts + Procurement.
-- Apply BEFORE deploying the code (scripts/deploy.sh never runs migrations).
-- Idempotent: safe to re-run. Does NOT touch opening balances 52103/62105.

-- 1. Idempotency payload binding (accounts D1)
ALTER TABLE "IdempotencyRecord" ADD COLUMN IF NOT EXISTS "requestHash" TEXT;

-- 2. Persistent voucher-number counter (accounts D9: no reissue after purge)
CREATE TABLE IF NOT EXISTS "DocumentSequence" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "lastValue" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DocumentSequence_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "DocumentSequence_key_key" ON "DocumentSequence"("key");

-- Seed counters from existing voucher numbers so the first post-deploy
-- voucher continues the series instead of restarting it.
INSERT INTO "DocumentSequence" ("id", "key", "lastValue", "updatedAt")
SELECT gen_random_uuid()::text,
       split_part("voucherNumber", '-', 1) || '-' || split_part("voucherNumber", '-', 2),
       MAX(split_part("voucherNumber", '-', 3)::int),
       CURRENT_TIMESTAMP
FROM "JournalEntry"
WHERE "voucherNumber" ~ '^[A-Z]+-[0-9]{4}-[0-9]+$'
GROUP BY 2
ON CONFLICT ("key") DO UPDATE
  SET "lastValue" = GREATEST("DocumentSequence"."lastValue", EXCLUDED."lastValue"),
      "updatedAt" = CURRENT_TIMESTAMP;

-- 3. Supplier-bill creator for maker-checker approval (procurement #4)
ALTER TABLE "SupplierInvoice" ADD COLUMN IF NOT EXISTS "createdBy" TEXT;
ALTER TABLE "SupplierInvoice" ADD COLUMN IF NOT EXISTS "createdById" TEXT;

-- 4. COA orphan cash leaves (accounts D6): 11106/11107/11108 are level-4
--    with parentId NULL; attach them to the 1110 Cash & Bank group so
--    parent-based reports cannot drop them. Shape-only, no balance change.
UPDATE "Account" child
SET "parentId" = parent."id"
FROM "Account" parent
WHERE parent."code" = '1110'
  AND child."code" IN ('11106', '11107', '11108')
  AND child."level" = 4
  AND child."parentId" IS NULL;

-- 5. COA classification (accounts D6): 5111 "Marketing Expense" sits under
--    5110 Materials Cost, so P&L reports it as COGS while 64104 Marketing
--    & Advertising is opex. Reparent to 6410 Other (opex). If it has no
--    journal lines and no mappings it is a duplicate of 64104: deactivate
--    it instead so it cannot be picked for new postings. History (if any)
--    is preserved either way; no balances move.
UPDATE "Account" child
SET "parentId" = parent."id"
FROM "Account" parent
WHERE parent."code" = '6410'
  AND child."code" = '5111'
  AND EXISTS (SELECT 1 FROM "JournalLine" jl WHERE jl."accountId" = child."id");

UPDATE "Account" child
SET "isActive" = false
WHERE child."code" = '5111'
  AND NOT EXISTS (SELECT 1 FROM "JournalLine" jl WHERE jl."accountId" = child."id")
  AND NOT EXISTS (SELECT 1 FROM "AccountMapping" am WHERE am."accountId" = child."id");
