/**
 * POS AC Hub shared helpers (2026-12-16, client PDF "POS flow — Workman
 * Services AC Hub"). Policy values live in AppSetting `pos_settings` and are
 * edited from the AC Hub Settings tab — never hardcoded at point of use.
 * FBR/PRA: documents + number field + print only. No fake integration:
 * `fbrMode` local = sequential local number, manual = typed FBR number,
 * integration = reserved clean point awaiting client FBR credentials.
 */
import { prisma } from "@/lib/prisma";
import { AuditService } from "@/lib/services/AuditService";
import { pktDateString } from "@/lib/pktTime";

export interface PosSettings {
  salesmanDiscountLimitPercent: number;
  managerDiscountLimitPercent: number;
  defaultCreditTermsDays: number;
  defaultWarrantyMonths: number;
  goodsTaxRatePercent: number;
  installationTaxRatePercent: number; // PRA services tax
  taxInclusiveDefault: boolean;
  varianceApprovalThreshold: number; // PKR; any variance above needs Manager
  locations: string[];
  fbrMode: "local" | "manual" | "integration";
  fbrPrefix: string;
  requireOpenRegister: boolean;
  blockOverdueCredit: boolean;
  overdueBlockDays: number;
}

export const POS_SETTINGS_DEFAULTS: PosSettings = {
  salesmanDiscountLimitPercent: 5,
  managerDiscountLimitPercent: 15,
  defaultCreditTermsDays: 30,
  defaultWarrantyMonths: 12,
  goodsTaxRatePercent: 18,
  installationTaxRatePercent: 5,
  taxInclusiveDefault: false,
  varianceApprovalThreshold: 0,
  locations: ["Head Office Warehouse", "Counter", "Islamabad", "Faisalabad", "Karachi", "Dubai"],
  fbrMode: "local",
  fbrPrefix: "FBR",
  requireOpenRegister: true,
  blockOverdueCredit: true,
  overdueBlockDays: 0,
};

const clampNum = (v: any, lo: number, hi: number, dflt: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/** Validate/sanitise a settings payload (audit H10): unknown keys dropped,
 *  every numeric range-clamped, enums whitelisted. Used on save AND load so a
 *  previously stored bad value can never widen a gate at runtime. */
export function sanitizePosSettings(input: any, base: PosSettings = POS_SETTINGS_DEFAULTS): PosSettings {
  const v = input && typeof input === "object" ? input : {};
  const out: PosSettings = {
    salesmanDiscountLimitPercent: clampNum(v.salesmanDiscountLimitPercent, 0, 100, base.salesmanDiscountLimitPercent),
    managerDiscountLimitPercent: clampNum(v.managerDiscountLimitPercent, 0, 100, base.managerDiscountLimitPercent),
    defaultCreditTermsDays: Math.round(clampNum(v.defaultCreditTermsDays, 0, 365, base.defaultCreditTermsDays)),
    defaultWarrantyMonths: Math.round(clampNum(v.defaultWarrantyMonths, 0, 120, base.defaultWarrantyMonths)),
    goodsTaxRatePercent: clampNum(v.goodsTaxRatePercent, 0, 100, base.goodsTaxRatePercent),
    installationTaxRatePercent: clampNum(v.installationTaxRatePercent, 0, 100, base.installationTaxRatePercent),
    taxInclusiveDefault: typeof v.taxInclusiveDefault === "boolean" ? v.taxInclusiveDefault : base.taxInclusiveDefault,
    varianceApprovalThreshold: clampNum(v.varianceApprovalThreshold, 0, 1e9, base.varianceApprovalThreshold),
    locations: Array.isArray(v.locations) && v.locations.length
      ? v.locations.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 50)
      : base.locations,
    fbrMode: ["local", "manual", "integration"].includes(v.fbrMode) ? v.fbrMode : base.fbrMode,
    fbrPrefix: String(v.fbrPrefix || base.fbrPrefix).replace(/[^A-Za-z0-9-]/g, "").slice(0, 20) || base.fbrPrefix,
    requireOpenRegister: typeof v.requireOpenRegister === "boolean" ? v.requireOpenRegister : base.requireOpenRegister,
    blockOverdueCredit: typeof v.blockOverdueCredit === "boolean" ? v.blockOverdueCredit : base.blockOverdueCredit,
    overdueBlockDays: Math.round(clampNum(v.overdueBlockDays, 0, 3650, base.overdueBlockDays)),
  };
  if (!out.locations.length) out.locations = base.locations;
  if (out.managerDiscountLimitPercent < out.salesmanDiscountLimitPercent) out.managerDiscountLimitPercent = out.salesmanDiscountLimitPercent;
  return out;
}

export async function loadPosSettings(): Promise<PosSettings> {
  const row = await (prisma as any).appSetting.findUnique({ where: { key: "pos_settings" } }).catch(() => null);
  return sanitizePosSettings(row?.value);
}

export const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** Sequential document number PREFIX-YYYYMMDD-XXXXXX (PKT day), collision-safe via unique column + caller retry. */
export function docNumber(prefix: string) {
  const datePart = pktDateString().replace(/-/g, "");
  // 10 hex chars from crypto (audit H2): collision odds negligible; the
  // unique column remains the final guard. FBR numbers are sequential and
  // generated separately inside the sale transaction.
  const rand = globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase();
  return `${prefix}-${datePart}-${rand}`;
}

export async function posAudit(actor: { id?: string; name: string; role: string }, action: string, target: string, metadata?: any) {
  await AuditService.logActivity({
    actorName: actor.name, actorRole: actor.role, actorId: actor.id,
    category: "DATA_MUTATION", action, target, metadata,
  });
}

/**
 * Ensure the AC Hub accounts + mappings exist (idempotent). Existing
 * equivalents are reused: Customer Advances 21105, Installation Revenue
 * 41101, PRA 21202, Sales Returns 41201. New: Counter 11109, Card Clearing
 * 11206, Card Charges 64106, Cash Short & Over 64107 (11106/11107/11108 are
 * already taken by client accounts on prod).
 */
const POS_ACCOUNTS = [
  { code: "11109", name: "Cash in Hand – Counter", type: "asset", parentCode: "1110" },
  { code: "11206", name: "Card Clearing", type: "asset", parentCode: "1120" },
  { code: "64106", name: "Card Charges", type: "expense", parentCode: "6410" },
  { code: "64107", name: "Cash Short & Over", type: "expense", parentCode: "6410" },
];
const POS_MAPPINGS: Array<[string, string]> = [
  ["pos_counter_cash", "11109"], ["pos_card_clearing", "11206"],
  ["pos_card_charges", "64106"], ["pos_cash_short_over", "64107"],
  ["pos_installation_revenue", "41101"], ["pos_customer_advances", "21105"],
  ["pos_sales_returns", "41201"], ["pos_pra_tax", "21202"],
];

export async function ensurePosAccounts(db: any = prisma) {
  for (const a of POS_ACCOUNTS) {
    const existing = await db.account.findUnique({ where: { code: a.code } });
    if (!existing) {
      const parent = await db.account.findUnique({ where: { code: a.parentCode } });
      await db.account.create({
        data: { code: a.code, name: a.name, type: a.type, level: 4, parentId: parent?.id || null, isSystem: true, description: "POS AC Hub (2026-12-16)" },
      });
    }
  }
  for (const [transactionType, code] of POS_MAPPINGS) {
    const account = await db.account.findUnique({ where: { code } });
    if (!account) continue;
    const existing = await db.accountMapping.findFirst({ where: { companyId: "DEFAULT", transactionType, categoryScope: null } });
    if (!existing) {
      await db.accountMapping.create({ data: { companyId: "DEFAULT", transactionType, accountId: account.id, updatedBy: "POS AC Hub setup" } });
    }
  }
}

/** Tender method -> mapping transaction type for the debit side. */
export function tenderMapping(method: string): string {
  switch (method) {
    case "cash": return "pos_counter_cash";
    case "card": return "pos_card_clearing";
    case "bank": case "cheque": case "transfer": return "pos_sale_bank";
    case "credit": return "pos_sale_receivable";
    case "advance": return "pos_customer_advances";
    default: throw new Error(`Unsupported tender method: ${method}`);
  }
}

export interface PricedLine {
  productId?: string | null; description: string; quantity: number; unitPrice: number;
  discountAmount: number; withInstallation: boolean; installationCharge: number; lineType: string;
  minPrice?: number; costPrice?: number; isSerialized?: boolean;
}

/**
 * Price a cart the same way for quotation, booking and sale.
 * Goods tax on (goods - discount); installation is a separate service line
 * taxed at the PRA rate. Tax-inclusive backs tax out of the quoted price.
 */
export function priceCart(lines: PricedLine[], settings: PosSettings, opts: { taxInclusive: boolean; orderDiscountPercent?: number; taxExempt?: boolean }) {
  const goodsGross = r2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
  // Clamp every discount input (audit H11): a line discount can never exceed
  // its line gross and the order percent is pinned to 0..100, so totals can
  // never go negative or be inflated by a negative percent.
  const lineDiscount = r2(lines.reduce((s, l) => s + Math.min(Math.max(0, l.discountAmount || 0), l.quantity * l.unitPrice), 0));
  const orderPct = Math.min(100, Math.max(0, Number(opts.orderDiscountPercent) || 0));
  const orderDiscount = r2(((goodsGross - lineDiscount) * orderPct) / 100);
  const discountAmount = r2(lineDiscount + orderDiscount);
  const installationTotal = r2(lines.reduce((s, l) => s + (l.withInstallation ? (l.installationCharge || 0) * l.quantity : 0), 0));
  const goodsNet = r2(goodsGross - discountAmount);
  let goodsTax = 0, praTax = 0, total = 0;
  if (opts.taxExempt) {
    // Tax-exempt (audit H12): no tax is charged and none is backed out —
    // inclusive or not, the customer pays goodsNet + installation. The old
    // code subtracted backed-out tax from an inclusive total, understating
    // quotations and unbalancing the sale journal.
    total = r2(goodsNet + installationTotal);
  } else if (opts.taxInclusive) {
    goodsTax = settings.goodsTaxRatePercent > 0 ? r2(goodsNet - goodsNet / (1 + settings.goodsTaxRatePercent / 100)) : 0;
    praTax = settings.installationTaxRatePercent > 0 ? r2(installationTotal - installationTotal / (1 + settings.installationTaxRatePercent / 100)) : 0;
    total = r2(goodsNet + installationTotal);
  } else {
    goodsTax = r2((goodsNet * settings.goodsTaxRatePercent) / 100);
    praTax = r2((installationTotal * settings.installationTaxRatePercent) / 100);
    total = r2(goodsNet + goodsTax + installationTotal + praTax);
  }
  return {
    goodsGross, discountAmount, orderDiscount,
    discountPercent: goodsGross > 0 ? r2((discountAmount / goodsGross) * 100) : 0,
    installationTotal, goodsNet, goodsTax, praTax,
    taxAmount: r2(goodsTax + praTax), total,
  };
}
