-- App API deep-audit fixes 2026-12-16. Additive only, EXCEPT step 4 which
-- deletes exact-duplicate telemetry pings (same employee/instant/coords,
-- keeping one copy) because the new unique index cannot be built
-- over the 80 duplicate groups already in production. Take a DB backup
-- before applying. Apply BEFORE deploying the matching code: the code
-- selects Job.updatedAt and writes the new columns/constraints.

-- 1. Job.updatedAt: mobile updatedSince must filter on last modification,
--    not createdAt. Backfill from createdAt, then keep it fresh for raw-SQL
--    writes too (Prisma @updatedAt only covers Prisma-client writes).
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
UPDATE "Job" SET "updatedAt" = "createdAt" WHERE "updatedAt" > "createdAt";
CREATE INDEX IF NOT EXISTS "idx_job_updated_at" ON "Job" ("updatedAt" DESC);

CREATE OR REPLACE FUNCTION wms_touch_job_updated_at() RETURNS trigger AS $$
BEGIN
  -- Only auto-touch when the writer did not set updatedAt itself
  -- (Prisma sets it explicitly; raw SQL usually does not).
  IF NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt" THEN
    NEW."updatedAt" := CURRENT_TIMESTAMP;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_job_touch_updated_at ON "Job";
CREATE TRIGGER trg_job_touch_updated_at
  BEFORE UPDATE ON "Job"
  FOR EACH ROW EXECUTE FUNCTION wms_touch_job_updated_at();

-- 2. Idempotency actor scope: (endpoint, key) -> (endpoint, key, actorScope)
--    so one actor can never replay or be blocked by another actor's key.
ALTER TABLE "IdempotencyRecord" ADD COLUMN IF NOT EXISTS "actorScope" TEXT NOT NULL DEFAULT 'anonymous';
UPDATE "IdempotencyRecord" SET "actorScope" = COALESCE(NULLIF("actorId", ''), 'anonymous')
  WHERE "actorScope" = 'anonymous' AND "actorId" IS NOT NULL;
ALTER TABLE "IdempotencyRecord" DROP CONSTRAINT IF EXISTS "IdempotencyRecord_endpoint_key_key";
DROP INDEX IF EXISTS "IdempotencyRecord_endpoint_key_key";
CREATE UNIQUE INDEX IF NOT EXISTS "IdempotencyRecord_endpoint_key_actorScope_key"
  ON "IdempotencyRecord" ("endpoint", "key", "actorScope");

-- 3. Attendance structured punch identity + one-pair-per-day constraint.
--    Backfill from the notes prefix + PKT capture day, earliest row per
--    (employee, day, type) only: later duplicates/corrections stay NULL
--    (NULLs never collide in a Postgres unique index), so no row is lost
--    and the index builds even over historical double punches.
ALTER TABLE "AttendanceLog" ADD COLUMN IF NOT EXISTS "punchType" TEXT;
ALTER TABLE "AttendanceLog" ADD COLUMN IF NOT EXISTS "punchDay" TEXT;
WITH typed AS (
  SELECT id,
         CASE WHEN notes LIKE '[CHECK_OUT]%' THEN 'CHECK_OUT' ELSE 'CHECK_IN' END AS ptype,
         to_char(("timestamp" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD') AS pday,
         ROW_NUMBER() OVER (
           PARTITION BY "employeeId",
             to_char(("timestamp" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD'),
             CASE WHEN notes LIKE '[CHECK_OUT]%' THEN 'CHECK_OUT' ELSE 'CHECK_IN' END
           ORDER BY "timestamp" ASC, id ASC
         ) AS rn
  FROM "AttendanceLog"
  WHERE notes LIKE '[CHECK_IN]%' OR notes LIKE '[CHECK_OUT]%'
)
UPDATE "AttendanceLog" a SET "punchType" = t.ptype, "punchDay" = t.pday
FROM typed t WHERE a.id = t.id AND t.rn = 1 AND a."punchType" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "uq_attendance_emp_day_type"
  ON "AttendanceLog" ("employeeId", "punchDay", "punchType");

-- 4. Telemetry dedupe: remove exact duplicates (keep one copy), then the
--    unique index makes concurrent drain retries safe with skipDuplicates.
DELETE FROM "TechnicianLocationPing" p
USING "TechnicianLocationPing" q
WHERE p."employeeId" = q."employeeId"
  AND p."timestamp" = q."timestamp"
  AND p.lat = q.lat
  AND p.lng = q.lng
  AND (p.id > q.id);
CREATE UNIQUE INDEX IF NOT EXISTS "uq_ping_emp_ts_lat_lng"
  ON "TechnicianLocationPing" ("employeeId", "timestamp", lat, lng);
