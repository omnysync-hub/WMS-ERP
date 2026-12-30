// Shared Estimates & Quotations / Sales section map: sidebar sub-items and
// /estimates/[section] routes both read this, so navigation and pages
// can never drift apart. Cloned from the Projects expandable pattern
// (src/components/projects/projectSections.ts): one page per section,
// reached from the expandable sidebar — never a wrapping tab bar.
export type EstimateSectionKey =
  | "overview"
  | "estimates"
  | "sale-orders"
  | "delivery-challans"
  | "invoices"
  | "payments-receipts"
  | "recurring-invoices"
  | "delivery-note-returns"
  | "sales-docs";

export interface EstimateSection {
  slug: EstimateSectionKey;
  label: string;
  group: string;
  /** Any-of permission keys (pipe separated) needed to see this section. */
  perm: string;
  subtitle: string;
}

export const ESTIMATE_SECTIONS: EstimateSection[] = [
  {
    slug: "overview",
    label: "Overview",
    group: "Estimates & Quotations",
    perm: "estimates.view",
    subtitle: "Estimates, BOQs and quotations through challans, invoices and receipts — one commercial pipeline",
  },
  {
    slug: "estimates",
    label: "Estimates, Quotations & BOQ",
    group: "Estimating",
    perm: "estimates.view",
    subtitle: "Estimates and Bills of Quantities together — filter by kind, approve, then convert to a project, job, challan or invoice",
  },
  {
    slug: "sale-orders",
    label: "Sale Orders",
    group: "Sales",
    perm: "estimates.view",
    subtitle: "Confirmed orders from approved estimates and quotations — deliver and invoice in parts, stock deducts on the invoice",
  },
  {
    slug: "delivery-challans",
    label: "Delivery Challans",
    group: "Sales",
    perm: "challans.view",
    subtitle: "Material / work delivery challans raised from estimates — invoice straight from the challan",
  },
  {
    slug: "invoices",
    label: "Invoices",
    group: "Sales",
    perm: "invoices.view",
    subtitle: "Every invoice in one series — direct, project, job, estimate and challan sources side by side",
  },
  {
    slug: "payments-receipts",
    label: "Payments & Receipts",
    group: "Sales",
    perm: "receipts.view",
    subtitle: "Receipts recorded against invoices — cash, bank, card and cheque collections in one register",
  },
  {
    slug: "recurring-invoices",
    label: "Recurring Invoices",
    group: "Sales",
    perm: "estimates.view|invoices.view",
    subtitle: "Monthly/quarterly invoice templates — Generate Due creates normal invoices in the same INV series, never double-bills a period",
  },
  {
    slug: "delivery-note-returns",
    label: "Delivery Note Returns",
    group: "Sales",
    perm: "estimates.view|challans.view|invoices.view",
    subtitle: "Physical goods returned against a challan or invoice — restock only against proven stock-out, money stays on Sales Return",
  },
  {
    slug: "sales-docs",
    label: "WCC / MIR Documents",
    group: "Sales",
    perm: "estimates.view|invoices.view|projects.view",
    subtitle: "Work completion certificates and material inspection reports across all projects — signing stays in Projects",
  },
];

export const estimateSectionBySlug = (slug: string): EstimateSection | null =>
  ESTIMATE_SECTIONS.find((s) => s.slug === slug) || null;

export const canSeeEstimateSection = (
  section: EstimateSection,
  hasPermission: (key: string) => boolean
) => section.perm.split("|").some((k) => hasPermission(k));

/** Canonical href for a section (overview lives at the module root). */
export const estimateSectionHref = (slug: string) =>
  slug === "overview" ? "/estimates" : `/estimates/${slug}`;
