# Admin Guide — Super Admin vs Branch Admin

For the people running the system day to day. Transfer steps are in
[03-transfer-guide.md](03-transfer-guide.md).

## The three levels

1. **Super Admin** (head office / owner) — all branches. Creates branches
   and Branch Admins, switches branches, sees All Branches consolidated
   figures and every branch's audit log.
2. **Branch Admin** — full control of **their own branch only**: its users
   and roles, branch settings, approvals, reports, its chart of accounts
   (core accounts locked). Cannot see, switch into, or touch another
   branch — the server blocks it on every request, including direct links
   and API calls, not just on screen.
3. **Branch roles** — manager, accountant, storekeeper, purchasing,
   technician, etc., exactly as before but inside their branch. Existing
   rules stay: PRs by storekeepers, POs by purchasing, manager approves,
   PRs hidden from procurement.

Nobody belongs to two branches unless the Super Admin explicitly grants it.

## Who can do what

| Action | Super Admin | Branch Admin | Branch roles |
|---|---|---|---|
| Create / close branches | ✅ | ❌ | ❌ |
| Create Branch Admins | ✅ | ❌ | ❌ |
| Switch branches / All Branches view | ✅ | ❌ own only | ❌ |
| Create/manage users | Any branch | Own branch only | ❌ |
| Branch settings | Any branch | Own branch only | ❌ |
| Jobs, expenses, attendance, stock | Any branch | Own branch | Own branch, per role |
| Own COA: add/rename accounts, opening balances | Any branch | Own branch (core locked) | Accountant, own branch |
| Approve PRs/POs/expenses | Any branch | Own branch | Manager, own branch |
| Send inter-branch transfer | Any branch | Own branch sends | Per role, own branch |
| Approve inter-branch transfer | ✅ always can | Per configuration | ❌ |
| Branch reports (P&L, trial balance, cashbook) | Any branch | Own branch | Per role |
| Consolidated / branch comparison reports | ✅ | ❌ | ❌ |
| Audit log | All branches | Own branch only | ❌ |

## Super Admin: everyday tasks

### Switching branches
Use the branch switcher at the top of every screen.
- Pick a branch → the whole software shows that branch only: jobs,
  technicians, stock, cash, accounts, reports — exactly as that branch's
  team sees it. Anything you create while a branch is selected belongs
  to that branch.
- Pick **All Branches** → consolidated view: combined jobs, cash and
  profit, plus the branch-by-branch comparison report. Use this for
  viewing/reporting; before creating records, switch into the branch
  they belong to (if you forget, new records default to Main Branch —
  check the switcher before saving).

### Creating a branch
Settings → Branches → Add Branch: code (short, unique, e.g. `LHR-2`),
name, address, phone, manager name. On creation the branch gets its own
copy of the chart of accounts; from then on its books are independent
(core cash/bank/receivables/payables/inter-branch accounts stay standard
and locked so head-office totals always add up). The new branch starts
empty — no jobs, stock or balances are copied. Set opening balances in
its COA before it starts trading.

### Creating a Branch Admin and branch users
Settings → User Accounts → Add User, choose the branch and role
(`branch_admin` for a branch's admin). The user is locked to that branch
from first login. Branch Admins can then create/manage the rest of their
own branch's users themselves. Employees/technicians are likewise tied
to a branch; a technician's mobile app shows only their branch's jobs,
and their attendance, expenses and location belong to that branch.

### Giving one person access to two branches
Only if truly needed: Settings → Branches → grants (UserBranchAccess).
Default is one branch per person; every extra grant widens what that
login can see, so keep the list short and review it in the audit log.

### Transfer approval settings
Settings → Branches → Transfer approval: choose separately for stock and
cash who approves — sending Branch Admin, receiving Branch Admin, Super
Admin only, or mixed with a limit (Branch Admins approve routine
transfers; above the limit needs Super Admin). Default: mixed with
limit. You can always approve or reject any transfer yourself.

### Reports
Per branch: P&L, trial balance, cashbook, jobs summary, expense summary,
stock, attendance/payroll — switch into the branch first. Consolidated
and branch-comparison reports are Super Admin only, under All Branches.

### Audit log
Every important action (login, user created, voucher posted, transfer
sent/approved/received, settings changed) is recorded with who, when
(PKT) and which branch. You see all branches; a Branch Admin sees only
their own. Entries cannot be edited or deleted by anyone.

### Closing a branch
Deactivate it in Settings → Branches; do not delete a branch that has
history. Deactivated branches stop appearing for new work while their
records remain for reporting and audit.

## Branch Admin: everyday tasks

You have full control of your branch and no access to any other. Your
branch name shows as a badge at the top of the screen; there is no
switcher for you, by design.

- **Users:** create/manage your branch's users and roles. You cannot
  create another Branch Admin or a Super Admin, and you cannot move a
  user to another branch — ask the Super Admin.
- **Settings:** your branch's settings only.
- **Approvals:** jobs, PRs/POs, expenses in your branch; transfers as
  configured by the Super Admin (see transfer guide).
- **Accounts:** your branch's own COA — add/rename accounts, set opening
  balances. Core accounts (cash, bank, receivables, payables,
  inter-branch) are locked and identical across branches; if one looks
  wrong, escalate to the Super Admin instead of working around it.
- **Reports:** P&L, trial balance, cashbook, jobs, expenses, stock,
  attendance/payroll for your branch. Consolidated/comparison reports
  are head-office only.
- **Audit log:** your branch's entries only.
- **Attendance machine:** your branch's biometric machine feeds your
  branch's attendance. Unmapped machine codes still need HR confirmation
  before they can touch payroll, same as today.

If a screen ever shows another branch's data, or a link from another
branch opens for you, stop and report it to the Super Admin immediately —
that is a security defect, not a feature.

## Shared vs separate (what confuses people)

- **Shared, one copy for the whole company:** products, service rates,
  company settings, customers and vendors (one customer served by two
  branches stays one record; each branch still sees only its own jobs
  for that customer).
- **Separate per branch:** jobs, stock quantities, cash/bank, expenses,
  employees/technicians, attendance, payroll, purchases, vouchers, and
  each branch's own chart of accounts and books.

All times are Pakistan time; dates display DD/MM/YYYY.
