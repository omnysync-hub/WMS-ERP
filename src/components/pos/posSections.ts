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
  /**
   * Any-of permission keys (pipe separated) needed to SEE this section.
   * Mirrors the read scoping in /api/pos/flow (READ_PERMISSIONS) so a
   * read-only holder (e.g. pos.reports) is not locked out of lists the API
   * already serves them; write buttons inside each tab are gated separately
   * on their exact pos.* key in PosHubWorkspace. Sidebar filtering (owned
   * elsewhere) should use this same field, like estimateSubItems.
   */
  perm: string;
  /** Primary write permission for the section's create/action buttons. */
  writePerm: string;
}

export const POS_SECTIONS: PosSection[] = [
  { slug: "overview", label: "Overview", group: "AC Hub", tab: "overview", perm: "accounts.pos|pos.quotation|pos.sale|pos.delivery|pos.approve|pos.returns|pos.recoveries|pos.price_list|pos.reports|pos.settings|pos.warranty", writePerm: "accounts.pos" },
  { slug: "quotation", label: "Quotation", group: "Sales", tab: "quotation", perm: "pos.quotation|pos.sale|pos.reports|pos.approve", writePerm: "pos.quotation" },
  { slug: "bookings", label: "Bookings", group: "Sales", tab: "bookings", perm: "pos.quotation|pos.sale|pos.delivery|pos.reports|pos.approve", writePerm: "pos.quotation" },
  { slug: "sale-payment", label: "Sale & Payment", group: "Sales", tab: "sale", perm: "pos.sale|pos.quotation", writePerm: "pos.sale" },
  { slug: "delivery-gate-pass", label: "Delivery & Gate Pass", group: "Fulfilment", tab: "deliveries", perm: "pos.delivery|pos.sale|pos.reports|pos.approve", writePerm: "pos.delivery" },
  { slug: "serials-stock", label: "Serials & Stock", group: "Fulfilment", tab: "serials", perm: "pos.delivery|pos.warranty|pos.sale|pos.reports|pos.approve", writePerm: "pos.delivery" },
  { slug: "warranty", label: "Warranty", group: "Fulfilment", tab: "warranty", perm: "pos.warranty|pos.delivery|pos.reports|pos.approve", writePerm: "pos.warranty" },
  { slug: "returns", label: "Returns", group: "Fulfilment", tab: "returns", perm: "pos.returns|pos.delivery|pos.reports|pos.approve", writePerm: "pos.returns" },
  { slug: "recoveries", label: "Recoveries", group: "Money", tab: "recoveries", perm: "pos.recoveries|pos.sale|pos.reports|pos.approve", writePerm: "pos.recoveries" },
  { slug: "shift-z-close", label: "Shift / Z Close", group: "Money", tab: "register", perm: "accounts.cashier_register|pos.sale|pos.reports|pos.approve", writePerm: "accounts.cashier_register" },
  { slug: "approvals", label: "Approvals", group: "Money", tab: "approvals", perm: "pos.approve|pos.quotation|pos.sale", writePerm: "pos.approve" },
  { slug: "price-list", label: "Price List", group: "Money", tab: "price", perm: "pos.price_list|pos.reports|pos.approve", writePerm: "pos.price_list" },
  { slug: "reports", label: "Reports", group: "Admin", tab: "reports", perm: "pos.reports|pos.approve", writePerm: "pos.reports" },
  { slug: "settings", label: "Settings", group: "Admin", tab: "settings", perm: "pos.settings|pos.reports|pos.approve", writePerm: "pos.settings" },
];

export const canSeePosSection = (
  section: PosSection,
  hasPermission: (key: string) => boolean
) =>
  // Every /api/pos/flow read is gated on accounts.pos first (M15): a
  // pos.*-only holder would see sections whose lists all 403. Require it
  // here so the workspace shows one honest no-access message instead.
  hasPermission("accounts.pos") &&
  section.perm.split("|").some((k) => hasPermission(k));

export const posSectionBySlug = (slug: string) =>
  POS_SECTIONS.find((s) => s.slug === slug) || null;

export const posSlugForTab = (tab: string) =>
  POS_SECTIONS.find((s) => s.tab === tab)?.slug || "overview";
