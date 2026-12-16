# Multi-Branch Architecture

Design fixed by `CONTRACT.md` (build folder). Base: `main` 5554157, branch
`feature/multi-branch`. 110 Prisma models / 100 API routes at base; branch
separation is added through every module in the single existing system —
no clone per branch, no second database.

## 1. Core idea

- **One DB.** A `Branch` row per branch; scoped records carry `branchId`.
- **Super Admin** = existing `admin` role with `ErpUser.branchId = null`.
  Sees/switches all branches, plus an All Branches consolidated view.
- **Branch Admin** = new role `branch_admin`, `branchId` set: full
  permissions inside own branch only.
- **Branch users** = existing roles with `branchId` set, locked to that
  branch. Existing rights rules unchanged, applied within the branch
  (PR storekeeper-only, PO purchasing-only, manager approves, PRs hidden
  from procurement).
- **Multi-branch grants** only when Super Admin explicitly adds a
  `UserBranchAccess` row. Default: exactly one branch per person.

## 2. Data model

### Branch
`id, code (unique, e.g. MAIN), name, address, phone, managerName, isMain,
isActive, settings Json?, createdAt, updatedAt`. Exactly one `isMain` row.
Deactivate (`isActive=false`) instead of deleting a branch that has data.

### Scoped models
Every branch-owned model gets `branchId String?` + relation +
`@@index([branchId])`. **Nullable on purpose:** `null` means Main Branch
(pre-migration legacy rows). The migration backfills everything to MAIN,
but read paths must keep treating `null` as Main forever (see §3), so a
missed backfill or a legacy writer can never hide Main Branch data.

Scoped in principle: jobs and everything hanging off them, expenses/hisaab,
stock quantities and ledger, procurement (PR/RFQ/PO/GRN/invoice/payment),
accounts/GL/vouchers, employees, attendance, payroll, projects, workshops,
POS, audit log. Shared (no `branchId`, one copy company-wide): products,
service rates/tariffs, company settings, and — by chosen default —
customers and vendors (see 05-decisions-and-limitations.md).

### People
- `ErpUser.branchId` — null only for Super Admin.
- `Employee.branchId` — technicians included; mobile-app identity follows
  the employee record.
- `UserBranchAccess (userId, branchId)` — explicit extra-branch grants.

### Chart of accounts per branch
- `Account.branchId` + `@@unique([branchId, code])`; the old global
  `code @unique` is dropped. Same code may exist once per branch.
- `Account.isCoreLocked Boolean @default(false)` — core accounts (cash,
  bank, receivables, payables, inter-branch transfer accounts) are locked
  against rename/delete and keep identical codes in every branch, so
  transfers and consolidation always add up.
- Creating a branch copies the current COA into it; after that the branch
  accountant adds/renames accounts and sets opening balances independently.
  Each branch's P&L, trial balance and cashbook come from its own COA.
- Postgres caveat: `NULL`s are distinct in a unique index, so
  `@@unique([branchId, code])` does **not** stop duplicate codes while
  `branchId` is still null. The runbook therefore backfills `Account`
  to MAIN **before** swapping the unique constraint.

### Transfers
- `BranchTransfer`: `id, transferNo (unique), type stock|cash,
  fromBranchId, toBranchId, status, amount Decimal?, fromAccountId?,
  toAccountId?, requestedById, approvedById?, approvedAt?, dispatchedAt?,
  receivedAt?, notes, createdAt, updatedAt`.
- Statuses: `draft → pending_approval → approved → in_transit →
  partially_received → received`, plus `rejected` / `cancelled`.
- `BranchTransferItem`: `transferId, productId, quantity, receivedQty,
  shortQty, unitCost`. Invariant on close: sent = received + short.
- Approval policy in `AppSetting` key `branch_transfer_approval`:
  `{ stock: {mode, limit}, cash: {mode, limit} }`, modes
  `sending_admin | receiving_admin | super_admin | mixed_limit`
  (default `mixed_limit`). Stock and cash may differ.
- The legacy `StockTransfer` model (string `fromBranch`/`toBranch`,
  challan numbers, in-transit/partial/received) is the predecessor; the
  new model replaces it for branch-to-branch movement. How legacy rows
  are displayed/migrated is a merge-time verification item (runbook §2).

### Audit
`ActivityLog.branchId` added; a helper writes branch-scoped entries
(login, user created, voucher posted, transfer sent/approved/received,
settings changed — who, when, which branch). Branch Admin reads own
branch's log, Super Admin reads all. Nobody edits or deletes entries.

## 3. Branch context (server enforcement)

Core library `src/lib/branch/branchContext.ts`:

```ts
interface BranchScope {
  mode: 'all' | 'one';
  branchId: string | null;
  allowedBranchIds: string[] | 'all';
  isSuperAdmin: boolean;
  isBranchAdmin: boolean;
  homeBranchId: string | null;
}
```

- `resolveBranchScope(req, actor)` — reads `x-branch-id` header or
  `wms_branch` cookie. Super Admin may pick any branch or `'all'`;
  a branch user is forced to their own branch whatever they send.
  Violations raise `BranchAccessError` → HTTP 403.
- `branchWhere(scope, field='branchId')` — Prisma where fragment:
  `all → {}`, `one → { branchId: id }`, **except** the main branch also
  matches legacy nulls: `{ OR: [{ branchId: id }, { branchId: null }] }`.
- `assertCanAccessBranch(scope, branchId)` — guard for by-id reads/writes
  (guessing another branch's record id must 403/404, never leak).
- `stampBranchId(scope, requested?)` — for creates: branch user forced to
  own branch; Super Admin must have a branch selected or it defaults to
  Main (creating records in "All Branches" mode must never produce
  branch-less rows outside the legacy-null meaning).
- `getMainBranchId()`, `listBranchesForActor(actor)`.

Actor: `ErpActor` gains `branchId?: string|null` and
`isSuperAdmin?: boolean`; signed actor headers carry them, so API routes
never trust a client-supplied branch claim on its own — the cookie/header
only selects among branches the actor is already allowed.

**Rule for every route:** resolve scope first, apply `branchWhere` to
lists/aggregates, `assertCanAccessBranch` on single-record access,
`stampBranchId` on creates. Hiding UI is never the enforcement.

## 4. APIs

- `/api/branches` — CRUD, Super Admin only (create also copies COA).
- `/api/branches/switch` — validates a switch request, sets `wms_branch`.
- `/api/branch-transfers` — create/approve/dispatch/receive/reject/cancel
  for stock and cash, per approval config.
- `/api/reports/branch-comparison` — Super Admin only.
- All existing APIs become branch-scoped via §3; response shapes otherwise
  unchanged so the mobile app keeps working (old app versions land in
  Main Branch during transition).

## 5. UI

- `src/components/branch/BranchSwitcher.tsx` in the layout header:
  Super Admin gets the switcher (each branch + All Branches); branch
  users see a read-only badge (`BranchBadge.tsx`) with their branch name.
- Settings → Branches page (Super Admin): create/edit/deactivate branches,
  branch admins, multi-branch grants, transfer-approval config.
- Transfers page at `src/app/accounts/transfers`: send, approve,
  receive, short-close.
- Branch comparison report page at `src/app/dashboards/branch-comparison`
  (Super Admin): branches side by side — jobs, revenue, expenses,
  profit — for a date range.
- Existing screens unchanged in layout; they simply show the selected
  branch's data. Dates DD/MM/YYYY, PKT everywhere.

## 6. What does not change

Single deployment (PM2 cluster `workman-erp`, nginx), single Postgres,
`scripts/deploy.sh` zero-downtime flow (it never runs migrations —
schema changes are applied manually first, see runbook). Payroll rules,
commission/auto-expense logic, face attendance, Zlink `DevicePunch`
separation, location-on-shift-only: all preserved, now per branch.
Each branch's biometric machine maps to that branch so punches land in
the right attendance.
