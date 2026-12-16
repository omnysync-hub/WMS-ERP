// Shared Projects section map: sidebar sub-items and /projects/[section]
// routes both read this, so navigation and pages can never drift apart.
export type ProjectTabKey =
  | "boq" | "gantt" | "tasks" | "billing" | "changeOrders" | "analytics"
  | "team" | "documents" | "expenses" | "flow" | "revisions"
  | "trackControl" | "pettyCash" | "material" | "dailyProgress" | "completionAudit";

export interface ProjectSection {
  slug: string;
  label: string;
  group: string;
  tab: ProjectTabKey | null; // null = overview / directory
}

export const PROJECT_SECTIONS: ProjectSection[] = [
  { slug: "overview", label: "Overview & Directory", group: "Projects", tab: null },
  { slug: "flow", label: "Project Flow", group: "Planning", tab: "flow" },
  { slug: "boq", label: "Bill of Quantities (BOQ)", group: "Planning", tab: "boq" },
  { slug: "boq-revisions", label: "BOQ Revisions R0/R1", group: "Planning", tab: "revisions" },
  { slug: "variations", label: "Revisions & Variations", group: "Planning", tab: "changeOrders" },
  { slug: "timeline", label: "Gantt / Timeline", group: "Planning", tab: "gantt" },
  { slug: "tasks", label: "Tasks Execution", group: "Execution", tab: "tasks" },
  { slug: "daily-progress", label: "Daily Progress", group: "Execution", tab: "dailyProgress" },
  { slug: "material-requests", label: "Material Requests", group: "Execution", tab: "material" },
  { slug: "petty-cash", label: "Petty Cash Daily", group: "Execution", tab: "pettyCash" },
  { slug: "expenses", label: "Expenses & Hisaab", group: "Execution", tab: "expenses" },
  { slug: "billing", label: "Progress Billing & Invoices", group: "Commercial", tab: "billing" },
  { slug: "team", label: "Team & PM", group: "Commercial", tab: "team" },
  { slug: "documents", label: "Documents & DO", group: "Commercial", tab: "documents" },
  { slug: "track-control", label: "Track & Control", group: "Control", tab: "trackControl" },
  { slug: "cost-analysis", label: "Cost Analysis", group: "Control", tab: "analytics" },
  { slug: "completion-audit", label: "Completion & Audit", group: "Control", tab: "completionAudit" },
];

export const projectSectionBySlug = (slug: string) =>
  PROJECT_SECTIONS.find((s) => s.slug === slug) || null;

export const projectSlugForTab = (tab: string) =>
  PROJECT_SECTIONS.find((s) => s.tab === tab)?.slug || "overview";
