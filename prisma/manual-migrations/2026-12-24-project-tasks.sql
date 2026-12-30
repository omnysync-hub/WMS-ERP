-- Module 05 (2026-12-24): grouped BOQ project tasks -> supervisor + team
-- accept + PM dashboard. ADDITIVE + IDEMPOTENT. Integrator applies this
-- (module agent did NOT apply, did NOT edit prisma/schema.prisma).
-- After applying, add the matching models/fields to schema.prisma (exact
-- snippet in modules/build-05-tasks.md) so a future db push/migrate does
-- not drop these objects. Code reads/writes them via raw SQL
-- (src/lib/projects/projectTasks.ts), so it works before/after that edit.
BEGIN;

-- Grouped BOQ lines per task (many-to-many with an optional qty slice).
CREATE TABLE IF NOT EXISTS "ProjectTaskBoqItem" (
  "id"        TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "taskId"    TEXT NOT NULL,
  "boqItemId" TEXT NOT NULL,
  "qtySlice"  DOUBLE PRECISION NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
DO $$ BEGIN
  ALTER TABLE "ProjectTaskBoqItem" ADD CONSTRAINT "ProjectTaskBoqItem_taskId_fkey"
    FOREIGN KEY ("taskId") REFERENCES "ProjectTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "ProjectTaskBoqItem" ADD CONSTRAINT "ProjectTaskBoqItem_boqItemId_fkey"
    FOREIGN KEY ("boqItemId") REFERENCES "BOQItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "ProjectTaskBoqItem_task_boq_unique"
  ON "ProjectTaskBoqItem"("taskId", "boqItemId");
CREATE INDEX IF NOT EXISTS "ProjectTaskBoqItem_boqItemId_idx"
  ON "ProjectTaskBoqItem"("boqItemId");

-- Per-person acceptance roster (mirrors JobAssignment semantics).
-- role: supervisor | team. status: Assigned | Accepted. No Declined:
-- standing rule is technicians may not decline; issueNote is the
-- "cannot start / problem" escalation to the PM instead.
CREATE TABLE IF NOT EXISTS "ProjectTaskAssignment" (
  "id"         TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "taskId"     TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "role"       TEXT NOT NULL DEFAULT 'team',
  "status"     TEXT NOT NULL DEFAULT 'Assigned',
  "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "acceptedAt" TIMESTAMP(3),
  "issueNote"  TEXT,
  "issueAt"    TIMESTAMP(3)
);
DO $$ BEGIN
  ALTER TABLE "ProjectTaskAssignment" ADD CONSTRAINT "ProjectTaskAssignment_taskId_fkey"
    FOREIGN KEY ("taskId") REFERENCES "ProjectTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "ProjectTaskAssignment" ADD CONSTRAINT "ProjectTaskAssignment_employeeId_fkey"
    FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "ProjectTaskAssignment_task_employee_unique"
  ON "ProjectTaskAssignment"("taskId", "employeeId");
CREATE INDEX IF NOT EXISTS "ProjectTaskAssignment_employee_status_idx"
  ON "ProjectTaskAssignment"("employeeId", "status");
CREATE INDEX IF NOT EXISTS "ProjectTaskAssignment_taskId_idx"
  ON "ProjectTaskAssignment"("taskId");

-- Dispatch / acceptance lifecycle stamps on the existing task row.
-- status gains two values (plain TEXT, no enum migration):
--   Created -> Assigned -> Accepted -> InProgress -> Completed -> Verified
--   (+ Cancelled from any non-Verified state; frees BOQ qty slices)
ALTER TABLE "ProjectTask" ADD COLUMN IF NOT EXISTS "groupTitle"   TEXT;
ALTER TABLE "ProjectTask" ADD COLUMN IF NOT EXISTS "dispatchedAt" TIMESTAMP(3);
ALTER TABLE "ProjectTask" ADD COLUMN IF NOT EXISTS "dispatchedBy" TEXT;
ALTER TABLE "ProjectTask" ADD COLUMN IF NOT EXISTS "acceptedAt"   TIMESTAMP(3);
ALTER TABLE "ProjectTask" ADD COLUMN IF NOT EXISTS "startedAt"    TIMESTAMP(3);
ALTER TABLE "ProjectTask" ADD COLUMN IF NOT EXISTS "completedAt"  TIMESTAMP(3);
ALTER TABLE "ProjectTask" ADD COLUMN IF NOT EXISTS "verifiedAt"   TIMESTAMP(3);
ALTER TABLE "ProjectTask" ADD COLUMN IF NOT EXISTS "verifiedBy"   TEXT;

CREATE INDEX IF NOT EXISTS "ProjectTask_project_status_idx"
  ON "ProjectTask"("projectId", "status");

COMMIT;
