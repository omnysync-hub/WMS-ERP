-- Second machine codes (2026-12-10): one employee may hold multiple
-- biometric emp_codes (e.g. Hamza Ishfaq 52 + 87 Haroonabad, confirmed
-- by the client's November sheet). Drop the unique index on
-- ZkbioEmployeeMap.employeeId; empCode stays unique (one code -> one
-- employee). Apply BEFORE deploying the matching code; deploy.sh runs
-- no migrations. Idempotent.
DROP INDEX IF EXISTS "ZkbioEmployeeMap_employeeId_key";
CREATE INDEX IF NOT EXISTS "ZkbioEmployeeMap_employeeId_idx"
  ON "ZkbioEmployeeMap" ("employeeId");
