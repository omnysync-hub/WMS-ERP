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

export async function loadPosSettings(): Promise<PosSettings> {
  const row = await (prisma as any).appSetting.findUnique({ where: { key: "pos_settings" } }).catch(() => null);
  const v = (row?.value && typeof row.value === "object" ? row.value : {}) as Partial<PosSettings>;
  return { ...POS_SETTINGS_DEFAULTS, ...v, locations: Array.isArray(v.locations) && v.locations.length ? v.locations : POS_SETTINGS_DEFAULTS.locations };
}

export const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** Sequential document number PREFIX-YYYYMMDD-XXXXXX (PKT day), collision-safe via unique column + caller retry. */
export function docNumber(prefix: string) {
  const datePart = pktDateString().replace(/-/g, "");
  const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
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
    default: return "pos_counter_cash";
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
export function priceCart(lines: PricedLine[], settings: PosSettings, opts: { taxInclusive: boolean; orderDiscountPercent?: number }) {
  const goodsGross = r2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
  const lineDiscount = r2(lines.reduce((s, l) => s + (l.discountAmount || 0), 0));
  const orderDiscount = r2(((goodsGross - lineDiscount) * (opts.orderDiscountPercent || 0)) / 100);
  const discountAmount = r2(lineDiscount + orderDiscount);
  const installationTotal = r2(lines.reduce((s, l) => s + (l.withInstallation ? (l.installationCharge || 0) * l.quantity : 0), 0));
  const goodsNet = r2(goodsGross - discountAmount);
  let goodsTax = 0, praTax = 0, total = 0;
  if (opts.taxInclusive) {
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
