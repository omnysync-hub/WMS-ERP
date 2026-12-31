-- Budget per project task (2026-12-31 client meeting): labour + material.
-- ADDITIVE + IDEMPOTENT. Until it is applied the Tasks screen simply has no
-- budget fields; nothing else depends on these columns. They are read with raw
-- SQL (src/lib/projects/projectTasks.ts) and kept out of schema.prisma so an
-- unmigrated database keeps working. Add them to the ProjectTask model once
-- every environment has this file applied.
BEGIN;
ALTER TABLE "ProjectTask" ADD COLUMN IF NOT EXISTS "labourBudget" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "ProjectTask" ADD COLUMN IF NOT EXISTS "materialBudget" DOUBLE PRECISION NOT NULL DEFAULT 0;
COMMIT;
