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

// Order follows the client's own flow: estimate, order, delivery, completion, invoice, payment.
export const ESTIMATE_SECTIONS: EstimateSection[] = [
  {
    slug: "overview",
    label: "Overview",
    group: "Estimates & Quotations",
    perm: "estimates.view",
    subtitle: "What is waiting at each step, from estimate to payment",
  },
  {
    slug: "estimates",
    label: "Estimates & BOQ",
    group: "Estimating",
    perm: "estimates.view",
    subtitle: "Write it, get it approved, then turn it into a project, sale order, challan or invoice",
  },
  {
    slug: "sale-orders",
    label: "Sale Orders",
    group: "Sales",
    perm: "estimates.view",
    subtitle: "Orders confirmed by the client. Deliver and invoice in parts",
  },
  {
    slug: "delivery-challans",
    label: "Delivery Challans",
    group: "Sales",
    perm: "challans.view",
    subtitle: "Material sent to site or client",
  },
  {
    slug: "delivery-note-returns",
    label: "Delivery Returns",
    group: "Sales",
    perm: "estimates.view|challans.view|invoices.view",
    subtitle: "Material that came back against a challan or invoice",
  },
  {
    slug: "sales-docs",
    label: "WCC & MIR",
    group: "Sales",
    perm: "estimates.view|invoices.view|projects.view",
    subtitle: "Completion certificates and material inspection reports. Signing happens inside the project",
  },
  {
    slug: "invoices",
    label: "Invoices",
    group: "Sales",
    perm: "invoices.view",
    subtitle: "Every invoice in one list. Stock is deducted here",
  },
  {
    slug: "payments-receipts",
    label: "Payments Received",
    group: "Sales",
    perm: "receipts.view",
    subtitle: "Money received against invoices",
  },
  {
    slug: "recurring-invoices",
    label: "Recurring Invoices",
    group: "Sales",
    perm: "estimates.view|invoices.view",
    subtitle: "Invoices that repeat every month or quarter",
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
