// Shared Projects section map: sidebar sub-items and /projects/[section]
// routes both read this, so navigation and pages can never drift apart.
export type ProjectTabKey =
  | "boq" | "gantt" | "tasks" | "billing" | "changeOrders" | "analytics"
  | "team" | "documents" | "expenses" | "flow" | "revisions"
  | "trackControl" | "pettyCash" | "material" | "dailyProgress" | "completionAudit"
  | "dashboard";

export interface ProjectSection {
  slug: string;
  label: string;
  group: string;
  tab: ProjectTabKey | null; // null = overview / directory
  /** Any-of permission keys (pipe separated) needed to see this section. */
  perm: string;
}

export const PROJECT_SECTIONS: ProjectSection[] = [
  { slug: "overview", label: "Overview & Directory", group: "Projects", tab: null, perm: "projects.view" },
  // LightCloud project dashboard (#59-#61): P&L-gated like Cost Analysis so
  // income/cost/margin never reach the site team.
  { slug: "dashboard", label: "Project Dashboard", group: "Projects", tab: "dashboard", perm: "projects.manage|projects.hisaab|projects.create_bill|projects.pnl_view" },
  { slug: "flow", label: "Project Flow", group: "Planning", tab: "flow", perm: "projects.view" },
  { slug: "boq", label: "Bill of Quantities (BOQ)", group: "Planning", tab: "boq", perm: "projects.view" },
  { slug: "boq-revisions", label: "BOQ Revisions R0/R1", group: "Planning", tab: "revisions", perm: "projects.view" },
  { slug: "variations", label: "Revisions & Variations", group: "Planning", tab: "changeOrders", perm: "projects.view" },
  { slug: "timeline", label: "Gantt / Timeline", group: "Planning", tab: "gantt", perm: "projects.view" },
  { slug: "tasks", label: "Tasks Execution", group: "Execution", tab: "tasks", perm: "projects.view" },
  { slug: "daily-progress", label: "Daily Progress", group: "Execution", tab: "dailyProgress", perm: "projects.view" },
  { slug: "material-requests", label: "Material Requests", group: "Execution", tab: "material", perm: "projects.view" },
  { slug: "petty-cash", label: "Petty Cash Daily", group: "Execution", tab: "pettyCash", perm: "projects.petty_cash|projects.manage|projects.hisaab" },
  { slug: "expenses", label: "Expenses & Hisaab", group: "Execution", tab: "expenses", perm: "projects.expenses|projects.hisaab|projects.manage|projects.petty_cash" },
  { slug: "billing", label: "Progress Billing & Invoices", group: "Commercial", tab: "billing", perm: "projects.manage|projects.create_bill|projects.hisaab" },
  { slug: "team", label: "Team & PM", group: "Commercial", tab: "team", perm: "projects.view" },
  { slug: "documents", label: "Documents & DO", group: "Commercial", tab: "documents", perm: "projects.view" },
  { slug: "track-control", label: "Track & Control", group: "Control", tab: "trackControl", perm: "projects.manage|projects.hisaab|projects.create_bill|projects.pnl_view" },
  { slug: "cost-analysis", label: "Cost Analysis", group: "Control", tab: "analytics", perm: "projects.manage|projects.hisaab|projects.create_bill|projects.pnl_view" },
  { slug: "completion-audit", label: "Completion & Audit", group: "Control", tab: "completionAudit", perm: "projects.audit_completion|projects.manage|projects.create_bill|projects.final_bill_approve|projects.feedback_record|projects.hisaab|projects.asset_custody|projects.delivery_order" },
];

export const projectSectionBySlug = (slug: string) =>
  PROJECT_SECTIONS.find((s) => s.slug === slug) || null;

/** Resolve a legacy ?tab= value (tab key OR slug) to a slug; null if unknown. */
export const projectSlugForTab = (tab: string): string | null => {
  const byTab = PROJECT_SECTIONS.find((s) => s.tab === tab);
  if (byTab) return byTab.slug;
  const bySlug = PROJECT_SECTIONS.find((s) => s.slug === tab);
  return bySlug ? bySlug.slug : null;
};

export const canSeeProjectSection = (
  section: ProjectSection,
  hasPermission: (key: string) => boolean
) => section.perm.split("|").some((k) => hasPermission(k));
