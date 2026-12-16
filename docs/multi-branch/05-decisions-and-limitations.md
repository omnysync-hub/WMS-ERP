# Decisions, Defaults & Known Limitations

## Defaults chosen for the build (configurable — changeable without rebuild)

These were open client decisions in the plan (§7); the build proceeds on
these defaults so work is not blocked. Each is a setting or a data
choice, not hard-coded behaviour, and each should be confirmed with the
client before/at rollout.

| # | Decision | Default built | How to change |
|---|---|---|---|
| 1 | Customers / vendors shared or per branch | **Shared** — one record company-wide; each branch sees only its own jobs/transactions for them | Schema change (add `branchId` + scoping) — the one default that is not a mere setting; decide before branches multiply |
| 2 | Transfer approval | **`mixed_limit`** for both stock and cash: Branch Admins approve routine transfers, above the limit needs Super Admin; Super Admin can always approve/reject | Settings → Branches (`AppSetting` `branch_transfer_approval`); modes `sending_admin` / `receiving_admin` / `super_admin` / `mixed_limit`, stock and cash independently, limit values set at deploy |
| 3 | Cash handling | **Each branch holds its own cash/bank accounts** in its own COA | Central-cash model would be a policy + account-setup change; transfers already support either |
| 4 | Payroll | **Per-branch data** (attendance, employees, payslips scoped); **central processing allowed** for Super Admin | Process choice; no code change either way |
| 5 | COA per branch | **Own COA per branch**, copied on creation, then independent; core accounts (cash, bank, receivables, payables, inter-branch) locked + identical codes | Core set is data (`isCoreLocked`); unlocking core accounts is possible but breaks consolidation guarantees — do not |
| 6 | Existing data | Everything becomes **Main Branch** (`code='MAIN'`, `isMain`) by tagging/backfill; `branchId=null` also reads as Main permanently | n/a — foundational |
| 7 | Who is Super Admin | Existing `admin` users with `branchId=null` | Assign a branch to anyone who should not be Super Admin during deploy (runbook step 4/5.6) |
| 8 | Multi-branch access | Nobody, unless Super Admin adds a `UserBranchAccess` grant | Settings → Branches grants |

## Still owed by the client / Muhammad

- Branch list: names/codes to start with, who manages each branch.
- Who is Branch Admin for each branch; any person needing >1 branch.
- Transfer approval confirmation + the actual limit values (stock
  quantity/value, cash amount) — placeholders must not go live.
- Confirm defaults 1, 3, 4 above (shared customers/vendors, branch
  cash, payroll) and the core-account safeguard in 5.
- Pricing (per-branch or one-time) — Muhammad to quote; not in code.
- Pre-existing open items that branch payroll/books inherit: November
  payroll finalisation, unmapped biometric machine codes, duplicate
  customer/employee records, two opening balances at −100,000 awaiting
  the client accountant. Branching does not fix data quality; it makes
  it visible per branch.

## Known limitations

**By design (scope of this build):**

- No branch-specific pricing/service rates, no separate tax
  registration per branch, no branch-level user-defined reports —
  extra phases if the client wants them.
- Products, service rates/tariffs and company settings are shared;
  a branch cannot have its own price list.
- Customers/vendors shared (default 1): a branch can see that a
  customer exists even if another branch serves them; job history and
  balances stay branch-scoped.
- Comparison/consolidated reports are Super Admin only; Branch Admins
  cannot benchmark against other branches.
- Deleting a branch with history is not supported — deactivate only.
- Transfers cannot be edited after dispatch; corrections are a return
  transfer. There is no automatic reversal of a received transfer.
- One biometric machine maps to one branch; a shared machine serving
  two branches at one site is not modelled.

**Transition / operational:**

- Technicians need the branch-aware app build for correct branch
  behaviour; older app versions keep working against Main Branch, so
  a technician moved to a new branch must update before their first
  shift there.
- `branchId=null` meaning Main is permanent legacy handling: any
  future code that creates scoped records must stamp a branch
  (`stampBranchId`), or the record silently lands in Main.
- Account-code uniqueness is per branch only after the deploy-time
  constraint swap; until then codes remain globally unique and no
  second COA may be created (runbook step 5 warning).
- Rollback gets harder once a second branch trades on its own COA —
  after that, fix-forward is the realistic path (runbook §9).

**To verify at merge (docs written against the contract while slices
landed in parallel — confirm against final code, fix docs in the same
change if different):**

- Exact scoped-model list: every module (jobs, expenses/hisaab, stock,
  procurement, accounts/GL, attendance/payroll, HRM, projects,
  workshops, POS, dashboards, mobile API) actually applies
  `branchWhere`/`assertCanAccessBranch`/`stampBranchId` — isolation
  tests are the proof, not this list.
- Final location/name of the comparison report API and Transfers page.
- Legacy `StockTransfer` rows: display/migration behaviour.
- Whether FK constraints on `branchId` were added in the migration or
  left as indexed columns only.
- Seed/demo data and `tests/branch/` coverage actually present.
