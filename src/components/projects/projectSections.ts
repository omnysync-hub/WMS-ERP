// Shared Projects section map: the project page tabs and /projects/[section]
// routes both read this, so navigation and pages can never drift apart.
export type ProjectTabKey =
  | "boq" | "gantt" | "tasks" | "billing" | "changeOrders" | "analytics"
  | "team" | "documents" | "expenses" | "flow" | "revisions"
  | "trackControl" | "pettyCash" | "material" | "dailyProgress" | "completionAudit"
  | "dashboard" | "tools";

export interface ProjectSection {
  slug: string;
  label: string;
  group: string;
  tab: ProjectTabKey | null; // null = overview / directory
  /** Any-of permission keys (pipe separated) needed to see this section. */
  perm: string;
}

export const PROJECT_SECTIONS: ProjectSection[] = [
  { slug: "overview", label: "All projects", group: "Projects", tab: null, perm: "projects.view" },
  // LightCloud project dashboard (#59-#61): P&L-gated like Cost Analysis so
  // income/cost/margin never reach the site team.
  { slug: "dashboard", label: "Profit summary", group: "Projects", tab: "dashboard", perm: "projects.manage|projects.hisaab|projects.create_bill|projects.pnl_view" },
  { slug: "flow", label: "Overview", group: "Planning", tab: "flow", perm: "projects.view" },
  { slug: "boq", label: "Current BOQ", group: "Planning", tab: "boq", perm: "projects.view" },
  { slug: "boq-revisions", label: "Revisions & approval", group: "Planning", tab: "revisions", perm: "projects.view" },
  { slug: "variations", label: "Change orders", group: "Planning", tab: "changeOrders", perm: "projects.view" },
  { slug: "timeline", label: "Timeline", group: "Planning", tab: "gantt", perm: "projects.view" },
  { slug: "tasks", label: "Tasks", group: "Execution", tab: "tasks", perm: "projects.view" },
  { slug: "daily-progress", label: "Daily progress", group: "Execution", tab: "dailyProgress", perm: "projects.view" },
  { slug: "material-requests", label: "Material", group: "Execution", tab: "material", perm: "projects.view" },
  { slug: "tools", label: "Tools", group: "Execution", tab: "tools", perm: "projects.view" },
  { slug: "petty-cash", label: "Petty cash", group: "Execution", tab: "pettyCash", perm: "projects.petty_cash|projects.petty_approve|projects.manage|projects.hisaab" },
  { slug: "expenses", label: "Expenses", group: "Execution", tab: "expenses", perm: "projects.expenses|projects.hisaab|projects.manage|projects.petty_cash" },
  { slug: "billing", label: "Bills", group: "Commercial", tab: "billing", perm: "projects.manage|projects.create_bill|projects.hisaab" },
  { slug: "team", label: "Team", group: "Commercial", tab: "team", perm: "projects.view" },
  { slug: "documents", label: "Documents", group: "Commercial", tab: "documents", perm: "projects.view" },
  { slug: "track-control", label: "Budget control", group: "Control", tab: "trackControl", perm: "projects.manage|projects.hisaab|projects.create_bill|projects.pnl_view" },
  { slug: "cost-analysis", label: "Cost breakdown", group: "Control", tab: "analytics", perm: "projects.manage|projects.hisaab|projects.create_bill|projects.pnl_view" },
  { slug: "completion-audit", label: "Close-out", group: "Control", tab: "completionAudit", perm: "projects.audit_completion|projects.manage|projects.create_bill|projects.final_bill_approve|projects.feedback_record|projects.hisaab" },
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

/**
 * Tabs across the top of one project. Each holds one or more sections;
 * a tab with several sections shows them as a second, smaller row.
 */
export const PROJECT_PAGE_TABS: Array<{ key: string; label: string; slugs: string[] }> = [
  { key: "overview", label: "Overview", slugs: ["flow"] },
  { key: "boq", label: "BOQ", slugs: ["boq", "boq-revisions", "variations"] },
  { key: "plan", label: "Team & Tasks", slugs: ["team", "tasks", "timeline"] },
  { key: "site", label: "Site Work", slugs: ["daily-progress", "material-requests", "tools", "petty-cash", "expenses"] },
  { key: "money", label: "Money", slugs: ["billing", "dashboard", "track-control"] },
  { key: "documents", label: "Documents", slugs: ["documents"] },
  { key: "closeout", label: "Close-out", slugs: ["completion-audit"] },
];

/** Plain-language stage name and what has to happen next. */
export const PROJECT_STAGE_INFO: Record<string, { label: string; next: string; group: ProjectStageGroup }> = {
  inquiry: { label: "Inquiry", next: "Prepare the BOQ", group: "quoting" },
  boq: { label: "BOQ", next: "Get the BOQ approved", group: "quoting" },
  drawings: { label: "Drawings", next: "Get drawings approved, then award", group: "quoting" },
  assigned: { label: "Awarded", next: "Set budget and team", group: "running" },
  in_execution: { label: "In progress", next: "Daily site work", group: "running" },
  work_completed: { label: "Work completed", next: "Send for audit", group: "finishing" },
  audit: { label: "In audit", next: "Auditor to clear", group: "finishing" },
  billed: { label: "Billed", next: "Collect payment", group: "finishing" },
  warranty: { label: "Warranty", next: "Warranty and retention", group: "closed" },
  closed: { label: "Closed", next: "—", group: "closed" },
};

export type ProjectStageGroup = "quoting" | "running" | "finishing" | "closed";

export const projectStageInfo = (stage?: string | null) =>
  PROJECT_STAGE_INFO[String(stage || "inquiry").toLowerCase()] || PROJECT_STAGE_INFO.inquiry;
