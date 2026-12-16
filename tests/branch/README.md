# Branch isolation tests

Zero-dependency suite (the repo has no test framework and no `node_modules`
in this worktree): Node's built-in test runner + type-stripping loads the
real TypeScript sources, with Prisma, `next/server`, `next/headers` and the
session lookup stubbed by module hooks. **No prod DB, no network, no
install step.** Requires Node >= 22 (developed on Node 24).

## Run

```bash
node --import ./tests/branch/helpers/register.mjs --test "tests/branch/*.test.mjs"
```

## What is covered

| File | Covers |
| --- | --- |
| `scope.test.mjs` | `resolveBranchScope`: branch user forced own, branch_admin cannot switch / cannot pick `all`, super admin all/one, cookie vs header, pinned-admin is not super, `UserBranchAccess` grants, `assertCanAccessBranch`, `stampBranchId`, `listBranchesForActor`, pre-migration P2021 fallback |
| `branch-where.test.mjs` | `branchWhere`: `all` = no filter, non-main = own rows only, main = main + null-legacy rows (semantic row matching, not fragment shape) |
| `transfer-approval.test.mjs` | Transfer approval, cash + stock: all four modes, `mixed_limit` boundary (at limit = sending admin, above = super admin; stock value = qty × unitCost), self-approval ban, grant handling, independent stock/cash rules, `branch_transfer_approval` config parsing/defaults/strict validation, DB-derived actor |
| `coa-core-lock.test.mjs` | Core-lock code patterns + flag, rename/recode/delete/reparent/deactivate blocks, per-branch identical-code resolution, consolidation mapping, schema contract (`@@unique([branchId, code])`, nullable `branchId`) |
| `api-isolation.test.mjs` | `/api/branches` + `/api/branches/switch` handlers for real: anonymous 401, branch admin lists/pinned to own branch, create is super-only, switch validation incl. grants |

## How the harness works

- `helpers/register.mjs` registers `helpers/mock-hooks.mjs`
  (`module.register`): resolves `@/` to `src/`, stubs `@/lib/prisma`,
  `@prisma/client`, `next/server`, `next/headers`, and
  `@/lib/auth/webAuth` (session lookup only — tests inject
  `globalThis.__branchTestSession`; branch authority still runs for real).
- `helpers/fixtures.mjs` is the in-memory Prisma mock + fixtures
  (MAIN/LHR/KHI branches, super/branch admins, granted user, core-locked
  COA rows incl. a legacy null-branch row). `resetMockPrisma()` reseeds
  between tests; `resetMockPrisma({ __errors: { branch: { code: "P2021" } } })`
  simulates a pre-migration database.
- Tests probe for the module under test and **skip with a reason** if that
  slice has not landed yet, so the suite stays green during parallel
  development and starts exercising real code automatically once it lands.

## Notes / gaps

- API tests cover branches/switch only. Jobs/expenses/stock/procurement
  route-level isolation needs those routes' auth shapes; the scope +
  `branchWhere` unit tests are the shared enforcement point they all use.
