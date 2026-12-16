# Multi-Branch — schema migration & backfill (2026-12-15)

Status: **written, NOT run anywhere** (no prod, no staging, no local DB).
Coordinator runs these only on Muhammad's explicit go-ahead, after a backup.

## Files

| File | What |
|---|---|
| `prisma/schema.prisma` | `Branch`, `UserBranchAccess`, `BranchTransfer`, `BranchTransferItem` models; nullable `branchId` + relation + `@@index([branchId])` on 43 scoped models; `Account.code` unique moved to `@@unique([branchId, code])`, `Account.isCoreLocked` added |
| `prisma/migrations-manual/2026-12-15-multi-branch.sql` | Additive, idempotent DDL: 4 new tables, `branchId` columns + FKs + indexes, MAIN branch seed, Account unique swap |
| `scripts/multi-branch/backfill-main.sql` | Stamps legacy NULL `branchId` rows with the MAIN branch id (all scoped tables except `ErpUser`) |

Note: this repo's older hand-written SQL lives in `prisma/manual-migrations/`;
the multi-branch build contract placed this one in `prisma/migrations-manual/`.
Coordinator may consolidate the two folders later — do not run anything twice
just because it moved (both files are idempotent anyway).

## Semantics

- `branchId = NULL` means **Main Branch** (pre-migration legacy). Query code
  must treat MAIN as `branchId = <main> OR branchId IS NULL` until backfill
  has run and been verified.
- `ErpUser.branchId = NULL` + role `admin` = **Super Admin**. Backfill
  deliberately skips `ErpUser` so nobody gets silently locked to MAIN;
  assign branch users / `branch_admin`s explicitly afterwards.
- Customers and vendors are **shared** across branches (no `branchId`).
- `Account` codes are unique **per branch**; core accounts
  (`isCoreLocked = true`: cash/bank/receivables/payables/inter-branch) keep
  identical codes in every branch and are locked against rename/delete.
  Postgres treats NULLs as distinct in unique indexes, so per-branch code
  uniqueness only fully bites after backfill — **backfill before creating
  a second branch's chart of accounts**.
- MAIN is seeded with fixed id `branch-main`, code `MAIN`, `isMain = true`.
  App code must look it up by code/`isMain`, never hard-code the id.

## Run order (when authorised)

1. `pg_dump` backup of the target DB; verify the dump file exists and is non-trivial.
2. `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/migrations-manual/2026-12-15-multi-branch.sql`
3. `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/multi-branch/backfill-main.sql`
4. Run the verification counts at the bottom of `backfill-main.sql`
   (all zero except `ErpUser`).
5. Deploy the multi-branch code. Old code keeps working between steps 2–5
   because every new column is nullable/defaulted — **except** anything
   relying on the old global `Account.code` unique (see rollback note).

Both SQL files are idempotent and safe to re-run after a partial failure;
each runs in a single transaction.

## Rollback

Schema rollback is only clean **before** a second branch has data. Once
other branches hold rows, rolling back means merging that data into MAIN
first — a data decision for Muhammad, not a script.

Pre-second-branch rollback (reverse order):

```sql
BEGIN;
-- 1. Restore the global Account.code unique (fails if duplicate codes
--    across branches already exist — resolve those first).
DROP INDEX IF EXISTS "Account_branchId_code_key";
CREATE UNIQUE INDEX "Account_code_key" ON "Account" ("code");
ALTER TABLE "Account" DROP COLUMN IF EXISTS "isCoreLocked";

-- 2. Drop branchId from the 43 scoped tables (FKs/indexes go with the
--    column). Generate the list from the migration file, e.g.:
--    grep 'ADD COLUMN IF NOT EXISTS "branchId"' \
--      prisma/migrations-manual/2026-12-15-multi-branch.sql
--    and rewrite each line as:
--    ALTER TABLE "<Table>" DROP COLUMN IF EXISTS "branchId";

-- 3. Drop the new tables (items/access first for FK order).
DROP TABLE IF EXISTS "BranchTransferItem";
DROP TABLE IF EXISTS "BranchTransfer";
DROP TABLE IF EXISTS "UserBranchAccess";
DROP TABLE IF EXISTS "Branch";
COMMIT;
```

Then revert `prisma/schema.prisma` to the pre-multi-branch commit and
redeploy the old code. The pre-migration `pg_dump` from step 1 is the
fallback if anything above fails midway.

## Validation done at write time

- `prisma validate` against the edited schema (dummy `DATABASE_URL`): valid.
- Cross-checked against `prisma migrate diff` (old schema → new schema):
  all 113 generated index/FK/constraint names, column types
  (`DECIMAL(65,30)`, `JSONB`, `DOUBLE PRECISION`) and ON DELETE actions in
  the hand-written SQL match Prisma's generated DDL exactly, so a future
  `prisma migrate` sees no drift. The hand-written version only adds
  idempotency guards, the MAIN seed, and transaction wrapping.
- Not validated against a live database — first run should be on a
  restored copy of prod, checking row counts before/after.
