// Shared POS section map: sidebar sub-items and /pos/hub/[section] routes
// both read this, so navigation and pages can never drift apart.
// tab = the original AC Hub tab key the workspace renders for the slug.
export type PosTabKey =
  | "overview" | "quotation" | "bookings" | "sale" | "deliveries"
  | "serials" | "warranty" | "returns" | "recoveries" | "register"
  | "approvals" | "price" | "reports" | "settings";

export interface PosSection {
  slug: string;
  label: string;
  group: string;
  tab: PosTabKey;
}

export const POS_SECTIONS: PosSection[] = [
  { slug: "overview", label: "Overview", group: "AC Hub", tab: "overview" },
  { slug: "quotation", label: "Quotation", group: "Sales", tab: "quotation" },
  { slug: "bookings", label: "Bookings", group: "Sales", tab: "bookings" },
  { slug: "sale-payment", label: "Sale & Payment", group: "Sales", tab: "sale" },
  { slug: "delivery-gate-pass", label: "Delivery & Gate Pass", group: "Fulfilment", tab: "deliveries" },
  { slug: "serials-stock", label: "Serials & Stock", group: "Fulfilment", tab: "serials" },
  { slug: "warranty", label: "Warranty", group: "Fulfilment", tab: "warranty" },
  { slug: "returns", label: "Returns", group: "Fulfilment", tab: "returns" },
  { slug: "recoveries", label: "Recoveries", group: "Money", tab: "recoveries" },
  { slug: "shift-z-close", label: "Shift / Z Close", group: "Money", tab: "register" },
  { slug: "approvals", label: "Approvals", group: "Money", tab: "approvals" },
  { slug: "price-list", label: "Price List", group: "Money", tab: "price" },
  { slug: "reports", label: "Reports", group: "Admin", tab: "reports" },
  { slug: "settings", label: "Settings", group: "Admin", tab: "settings" },
];

export const posSectionBySlug = (slug: string) =>
  POS_SECTIONS.find((s) => s.slug === slug) || null;

export const posSlugForTab = (tab: string) =>
  POS_SECTIONS.find((s) => s.tab === tab)?.slug || "overview";
