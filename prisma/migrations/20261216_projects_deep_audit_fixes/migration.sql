-- Projects deep-audit fixes 2026-12-16 (additive only, no data changes).
ALTER TABLE "Project" ADD COLUMN IF NOT EXISTS "advanceAdjustedAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Project" ADD COLUMN IF NOT EXISTS "budgetSubmittedBy" TEXT;
