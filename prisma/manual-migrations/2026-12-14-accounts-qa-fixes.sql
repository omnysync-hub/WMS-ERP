-- Accounts/GL + vouchers QA fixes 2026-12-14. ADDITIVE ONLY, idempotent.
-- Run BEFORE deploying the code (code reads/writes these columns).
-- Pre-check for the matchedJournalLineId unique index (must return 0 rows;
-- if duplicates exist from the old double-match defect, unmatch the extras
-- in Bank Reconciliation first, then re-run):
--   SELECT "matchedJournalLineId", COUNT(*) FROM "BankStatementLine"
--    WHERE "matchedJournalLineId" IS NOT NULL
--    GROUP BY 1 HAVING COUNT(*) > 1;

ALTER TABLE "JournalEntry" ADD COLUMN IF NOT EXISTS "voucherNumber" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "JournalEntry_voucherNumber_key"
  ON "JournalEntry" ("voucherNumber");

ALTER TABLE "TechnicianLedgerEntry" ADD COLUMN IF NOT EXISTS "journalEntryId" TEXT;
CREATE INDEX IF NOT EXISTS "TechnicianLedgerEntry_journalEntryId_idx"
  ON "TechnicianLedgerEntry" ("journalEntryId");
CREATE INDEX IF NOT EXISTS "TechnicianLedgerEntry_technicianId_idx"
  ON "TechnicianLedgerEntry" ("technicianId");

ALTER TABLE "BankStatementLine" ADD COLUMN IF NOT EXISTS "importHash" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "BankStatementLine_bankAccountId_importHash_key"
  ON "BankStatementLine" ("bankAccountId", "importHash");
CREATE UNIQUE INDEX IF NOT EXISTS "BankStatementLine_matchedJournalLineId_key"
  ON "BankStatementLine" ("matchedJournalLineId");
CREATE INDEX IF NOT EXISTS "BankStatementLine_bankAccountId_status_idx"
  ON "BankStatementLine" ("bankAccountId", "status");
