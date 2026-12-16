/**
 * Branch core lib barrel (multi-branch build, slice 02).
 * Import from "@/lib/branch" or the individual modules.
 *
 * Side effect: registers the chart-of-accounts copy hook with
 * branchService, so any server path importing this barrel gets COA
 * copying on createBranch without injecting the hook itself. The
 * /api/branches route registers the same hook explicitly (it imports
 * branchService directly, not this barrel), so branch creation is wired
 * whichever entry point loads first. Registration is idempotent.
 */
import { registerCopyChartOfAccountsHook } from "./branchService";
import { copyChartOfAccountsForBranch } from "./coa";

registerCopyChartOfAccountsHook((tx, branch) =>
  copyChartOfAccountsForBranch(tx as never, branch)
);

export * from "./branchContext";
export * from "./branchService";
export * from "./transferApproval";
