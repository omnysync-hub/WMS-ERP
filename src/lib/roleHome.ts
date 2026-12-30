/**
 * Single source of truth for post-login landing (Pass4-14 P2: draftsman
 * landed on /jobs via the login page's own map and hit a restricted
 * dead-end, while the root page already knew draftsman -> /projects).
 * Every role lands on a surface its sidebar actually shows.
 */
export const ROLE_HOME: Record<string, string> = {
  admin: "/dashboards",
  manager: "/dashboards?tab=approvals",
  accountant: "/dashboards?tab=approvals",
  auditor: "/dashboards?tab=approvals",
  head_accounts: "/dashboards?tab=approvals",
  project_manager: "/dashboards?tab=approvals",
  assistant_manager: "/dashboards?tab=approvals",
  supervisor: "/dashboards?tab=approvals",
  engineer: "/dashboards?tab=approvals",
  draftsman: "/projects",
  hr: "/hrm",
  storekeeper: "/inventory",
  warehouse_head: "/inventory",
  purchasing: "/procurement",
  cashier: "/accounts",
  salesman: "/estimates",
  sales_estimator: "/estimates",
  dispatcher: "/dispatch",
  call_center: "/feedback",
  feedback: "/feedback",
  creator: "/dashboards?tab=approvals",
  technician: "/jobs",
};

export function roleHome(role: string | null | undefined): string {
  return ROLE_HOME[String(role || "").toLowerCase()] || "/jobs";
}
