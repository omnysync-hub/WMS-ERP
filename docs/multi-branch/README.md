# Multi-Branch — Documentation

**Status: built on branch `feature/multi-branch` only. NOT merged to `main`,
NOT deployed, production database untouched.** Merge and deploy happen later,
only on Muhammad's explicit go-ahead, following
[04-merge-deploy-runbook.md](04-merge-deploy-runbook.md) step by step.

One software, one database, many branches inside it. The Super Admin switches
between branches (or views All Branches consolidated); each branch's team —
including its Branch Admin — sees and can touch only its own branch, enforced
by the server on every request, not just hidden on screen. All existing data
becomes the **Main Branch**; nothing is deleted or re-entered.

| Document | Who it is for |
|---|---|
| [01-architecture.md](01-architecture.md) | Developers: data model, branch scoping, roles, APIs, UI |
| [02-admin-guide.md](02-admin-guide.md) | Super Admin and Branch Admins: day-to-day use |
| [03-transfer-guide.md](03-transfer-guide.md) | Anyone sending/receiving/approving stock or cash transfers |
| [04-merge-deploy-runbook.md](04-merge-deploy-runbook.md) | Whoever merges + deploys later: exact steps, verification, rollback |
| [05-decisions-and-limitations.md](05-decisions-and-limitations.md) | Defaults chosen, decisions still owed by the client, known limitations |

Source of truth for the design: `CONTRACT.md` in the build folder and
`PLAN.md` (multi-branch plan, 15/12/2026). If code and these docs disagree at
merge time, the landed code wins and the docs must be corrected in the same
change — check the "verify at merge" notes in the runbook.

Standing rules preserved everywhere: Pakistan time (Asia/Karachi) for every
display, day boundary and generated serial; dates shown DD/MM/YYYY; PRs by
storekeepers, POs by purchasing, manager approves — now within each branch;
technician location tracking on shift only.
