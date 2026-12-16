# Merge + Deploy Runbook — Multi-Branch

> **NOT EXECUTED.** Nothing in this document has been run against
> production. It is the exact sequence for later, only on Muhammad's
> explicit go-ahead for merge and again for deploy. Until then:
> no merge to `main`, no deploy, no production DB/server writes.

Context that shapes every step below:

- `scripts/deploy.sh` pulls `main`, builds to `.next-build`, swaps
  atomically, `pm2 reload` (cluster ×4, zero downtime) — and **never
  runs migrations**. Schema changes are applied manually, before the
  code deploy, as additive idempotent SQL in
  `prisma/manual-migrations/` (established pattern, e.g.
  `2026-12-14-accounts-qa-fixes.sql`).
- Branch tagging is **additive**: new nullable columns, `null` = Main
  Branch. Old code ignores the new columns, so DB-first then code is
  safe, and code rollback does not lose business data.
- Known traps from previous rounds: work is sometimes committed
  directly on the server and never reaches the local clone; snapshot
  pushes of shared files (`prisma/schema.prisma`, `src/lib/*`) from a
  stale base silently revert server-side changes; concurrent batches
  editing the same file overwrite each other. Steps 1–2 exist because
  of exactly those incidents.

## 0. Preconditions (all must be true)

- [ ] Muhammad's explicit approval to merge, and separately to deploy.
- [ ] Client decisions in 05-decisions-and-limitations.md either answered
      or defaults consciously accepted (shared customers/vendors,
      `mixed_limit` approval + limit values, branch own cash/bank,
      payroll per branch).
- [ ] Branch list ready: codes, names, managers, who is Branch Admin
      per branch, any multi-branch grants.
- [ ] Maintenance window agreed (deploy itself is zero-downtime, but
      migration + backfill + verification want a quiet period; avoid
      payroll finalisation and month-end days).
- [ ] SSH key access to the VPS verified working before starting
      (see `SSH-KEY-ACCESS.md` in the audits folder). Do not start a
      deploy that depends on a password card mid-flight.

## 1. Reconcile drift before touching anything

1. Fetch remote `main` history; compare against local
   `feature/multi-branch` base (5554157) and against the server tree.
   List every commit on `main` since the base and every server-only
   change (especially `prisma/schema.prisma`, `src/lib/*`, shared
   components).
2. Rebase/merge `main` into `feature/multi-branch` locally and resolve
   conflicts by hand. For any file edited by multiple slices, diff
   against **both** parents.
3. Verify every new file's relative imports against its directory depth
   (a wrong-depth import once blocked three queued deploys).
4. Confirm the schema in the branch matches the manual-migration SQL
   that will be applied in step 5 — column by column, including
   indexes named to match production `idx_*` conventions where the
   schema declares `map:` names. Verify columns the code references
   actually exist in the migration; code-only columns break the build
   or runtime on the server while local checks pass.

## 2. Local gates (all green, or stop)

- [ ] `npx tsc --noEmit` full tree — zero errors. (Stub-overlay delta
      checks are not enough for shared-function signature changes:
      diff the full error set, and repro caller assignments with real
      types where a return shape changed.)
- [ ] Branch isolation tests under `tests/branch/` pass, plus existing
      test suites (`scripts/test-qa-roles-2026-12-14.ts` pattern).
      Isolation tests must include: branch user reading another
      branch's record by direct id, Branch Admin hitting Super-Admin
      APIs, forged `x-branch-id`/`wms_branch` values, `stampBranchId`
      on creates in All Branches mode.
- [ ] `npm run build` succeeds locally.
- [ ] Local DB seeded demo: Main + one extra branch, Branch Admin login,
      stock + cash transfer end to end, comparison report — screenshots
      captured and eyeballed (nothing cut/clipped, switcher vs badge
      correct per role).
- [ ] Grep the branch for each slice's signature symbols (e.g.
      `resolveBranchScope`, `BranchTransfer`, `branch_admin`,
      `BranchSwitcher`) to prove no slice was clobbered by another.
- [ ] Legacy `StockTransfer` behaviour decided and verified: existing
      rows still display; new transfers use `BranchTransfer` only.
- [ ] Mobile API checked: old app build still works and lands in Main
      Branch; new build is branch-aware.

## 3. Merge

1. Push `feature/multi-branch` (GitHub connector from Muse's VM; the
   server has no GitHub credentials).
2. Merge to `main` only after step 0 approval. No force-push, ever.
3. Re-run `tsc` + build on the merged `main` result before deploying —
   the merge itself is a change.

## 4. Backup + baseline capture (production, before any write)

1. Fresh `pg_dump` to `/root/backup-<YYYYMMDD>-pre-multibranch.sql`
   on the VPS. Verify the file exists and is non-trivial in size;
   note its exact name in the deploy log. (Offsite copy if Muhammad
   has approved one by then.)
2. Capture baselines to a file kept with the deploy log:
   - Row counts: jobs, employees, ERP users, accounts, journal entries,
     journal lines, products, stock ledger, PRs, POs, expenses,
     attendance logs, payslips (adjust to the final scoped-model list).
   - GL: total debits, total credits, difference (must be 0 / balanced
     as before), trial-balance total.
   - Account count and list of account codes (pre-COA-copy state).
   - Count of `admin` users (these become Super Admins — confirm the
     list with Muhammad; anyone who should not be Super Admin gets a
     branch assigned in step 6).
3. Abort if the backup fails or baselines cannot be captured. No
   exceptions for hurry.

## 5. Database migration — exact order

Apply the branch's manual-migration SQL (additive, idempotent,
`IF NOT EXISTS` throughout) in this order. Do not reorder 5.3/5.4.

1. **Create `Branch`** table; insert Main Branch row
   (`code='MAIN'`, `isMain=true`, `isActive=true`, name/address/phone/
   manager as agreed). Exactly one `isMain` row — verify.
2. **Add nullable `branchId`** columns + indexes to every scoped model;
   create `UserBranchAccess`, `BranchTransfer`, `BranchTransferItem`;
   add `Account.isCoreLocked`, `ActivityLog.branchId`,
   `ErpUser.branchId`, `Employee.branchId`. Foreign keys may be added
   now (columns are nullable) or after backfill — either is safe;
   record which was done.
3. **Backfill:** set `branchId = <MAIN id>` on every scoped table where
   `branchId IS NULL`, **except** `ErpUser` rows that are intended
   Super Admins (role `admin`, stays `null` by design) and genuinely
   shared models (products, service rates, company settings, customers,
   vendors per default). Mark core accounts `isCoreLocked=true`
   (cash, bank, receivables, payables, inter-branch) on the Main COA.
4. **Swap the Account unique constraint — only after backfill:**
   drop global unique on `Account.code`, add
   `@@unique([branchId, code])`. (Postgres treats NULLs as distinct,
   so doing this before backfill would silently allow duplicate codes
   in Main.) Pre-check first: duplicate `(branchId, code)` pairs must
   return 0 rows.
5. **Seed config:** `branch_admin` role with full own-branch
   permissions; `AppSetting` key `branch_transfer_approval` =
   `{stock:{mode:'mixed_limit',limit:<agreed>},cash:{mode:'mixed_limit',limit:<agreed>}}`.
6. **Assign people:** every non-Super-Admin `ErpUser` and every
   `Employee` gets `branchId = MAIN` (until real branches are created);
   add `UserBranchAccess` rows only for approved grants.

The old code keeps running correctly throughout step 5: new columns are
nullable/additive and it does not read them. The one exception to watch:
after 5.4, account-code lookups in old code assume global uniqueness —
still true while only Main's COA exists. **Do not create branch 2 or
copy any COA until the new code is deployed (step 6).**

## 6. Deploy code

1. On the VPS, run `scripts/deploy.sh` (pulls `main`, builds beside the
   live build, atomic swap, `pm2 reload`). If it reports
   `package-lock.json` changed, stop and run `npm ci` manually in the
   maintenance window first, per the script's own guard.
2. Watch the deploy log; on build failure the live site is untouched —
   fix forward on the branch, do not improvise on the server.
3. Confirm PM2 cluster healthy (4 instances), nginx serving, login page
   loads, no error spike in logs.

## 7. Verification (counts + GL + behaviour)

Compare against step 4 baselines — every line must match or be
explained in writing before proceeding:

- [ ] Row counts per scoped table identical to baseline.
- [ ] GL debits = credits, same totals as baseline; trial balance
      unchanged for Main Branch; P&L and cashbook for Main match
      pre-deploy figures for the same date range.
- [ ] `branchId IS NULL` count = 0 on every scoped table except
      intended Super Admin `ErpUser` rows (and shared models).
- [ ] Exactly one `isMain` branch; Main COA account count/codes match
      baseline; core accounts locked; no duplicate `(branchId, code)`.
- [ ] Super Admin login: switcher shows Main + All Branches; Main view
      shows the full existing data; All Branches totals equal Main
      (only one branch exists yet).
- [ ] Branch Admin test login (Main): badge instead of switcher, no
      branch creation, no comparison report, audit log shows Main only.
- [ ] Branch user test login: own-branch data only; direct URL/API call
      for a record with a forged branch header is refused (403).
- [ ] Create throwaway Branch 2 in the UI: COA copied, core accounts
      locked with identical codes, starts empty; stock transfer
      Main → Branch 2 and cash transfer end to end incl. partial
      receipt + short-close; both cashbooks show the shared reference;
      comparison report shows both branches. Then deactivate the
      throwaway branch if it was only a test (or keep it if it is the
      real first branch — decide before creating it).
- [ ] Mobile app: technician login sees Main Branch jobs; attendance,
      expense claim, location-on-shift still work.
- [ ] Screenshots of switcher, Branches settings, transfers, comparison
      report sent to Muhammad; Roman Urdu client update drafted,
      sent only on his approval of the exact text.

## 8. Rollout after deploy

- Create real branches one at a time (COA copy, opening balances,
  Branch Admin, users, attendance machine mapping).
- Run the first new branch in parallel for one week — real work, Super
  Admin watching both views — before rolling out further branches.
- Technicians get the branch-aware app build; older builds keep working
  against Main Branch during transition.

## 9. Rollback

Decide by failure type; do not reach for the DB restore first.

- **Code defect, data fine:** revert the merge commit on `main` (or
  redeploy previous build: `.next-prev` is retained by `deploy.sh`),
  `pm2 reload`. New branch columns/tables stay in place harmlessly;
  old code ignores them. Business data entered meanwhile is preserved.
  This is the expected rollback path.
- **Migration partially applied:** SQL is idempotent — fix the failing
  statement and re-run from the top of step 5; verify with step 7
  checks before deploying code. If the Account unique swap (5.4) has
  not happened, nothing user-visible has changed.
- **Data corruption / wrong backfill:** stop writes (maintenance page),
  restore `/root/backup-<YYYYMMDD>-pre-multibranch.sql`. Understand
  the cost first: **everything entered after the backup is lost** —
  Muhammad decides, with the exact backup timestamp in front of him.
  Re-capture baselines after restore and compare to step 4.
- **Branch 2+ already trading:** code rollback alone is no longer
  clean (old code cannot see per-branch COAs/transfers). Freeze new
  branches, keep Super Admin on All Branches, fix forward. Escalate
  to Muhammad before any restore.

Abort criteria at any point: backup unverifiable, baseline GL not
balanced before starting, duplicate `(branchId, code)` pre-check
non-zero, isolation test failure, build failure on merged `main`.
Stopping is always cheaper than explaining corrupted books.
