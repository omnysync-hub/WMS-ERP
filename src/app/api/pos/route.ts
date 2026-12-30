export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { posCatalogGuard, posWriteGuard } from "@/lib/pos/posFlag";
import { apiErrorResponse } from "@/lib/apiError";
import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { AuditService } from "@/lib/services/AuditService";
import { SubLedgerService } from "@/lib/services/SubLedgerService";
import { TaxSettingsService } from "@/lib/tax/TaxSettingsService";
import { computeTax, findRate } from "@/lib/tax/taxConfig";
import { requirePermission } from "@/lib/auth/erpActor";
import { canSeeCosts } from "@/lib/auth/exposure";
import { InventoryService } from "@/lib/services/InventoryService";
import { withClientIdempotency, peekBodyAction } from "@/lib/idempotency";
import { pktDateString } from "@/lib/pktTime";
import { loadPosSettings, posCreditExposure, posOverdueCount, pktDueDate, r2 } from "@/lib/pos/posFlow";
import { actorHasPermission } from "@/lib/auth/erpActor";

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "accounts.pos");
    if (gate.error) return gate.error;
    const { searchParams } = new URL(req.url);
    const action = searchParams.get("action") || "catalog";

    if (action === "catalog") {
      // POS hidden = catalog closed (P1-3): no products/costPrice or
      // customer phones through the read door while the page is hidden.
      const catalogGuard = await posCatalogGuard();
      if (catalogGuard) return catalogGuard;
      // 1. Fetch live product inventory catalog
      const products = await prisma.product.findMany({
        orderBy: { name: "asc" },
        select: {
          id: true,
          sku: true,
          name: true,
          unit: true,
          unitPrice: true,
          costPrice: true,
          stockQuantity: true,
          reorderLevel: true,
        },
      });

      // Warehouse stock shown at the counter is LEDGER-DERIVED (FIX-ALL
      // #1): the counter is a cache, the ledger is the truth. The raw
      // counter rides along as counterStockQuantity.
      const ledgerBalances = await InventoryService.ledgerBalances(prisma, products.map((p) => p.id));
      const productsWithLedgerStock = products.map((p) => ({
        ...p,
        counterStockQuantity: p.stockQuantity,
        stockQuantity: ledgerBalances.get(p.id) ?? 0,
      }));

      // 2. Customer directory for the counter selector — only roles that
      // actually sell/quote/recover at the counter get phone/address;
      // delivery/reports/warranty-only holders get name-only rows (H4).
      const canSeeCounterCustomers = ["pos.sale", "pos.quotation", "pos.recoveries", "pos.refund", "pos.approve"].some((x) => actorHasPermission(gate.actor, x));
      const customersRaw = await prisma.customer.findMany({
        orderBy: { name: "asc" },
        select: {
          id: true,
          name: true,
          phone: true,
          addressText: true,
        },
      });
      const customers = canSeeCounterCustomers
        ? customersRaw
        : customersRaw.map((c) => ({ ...c, phone: "", addressText: "" }));

      // 3. Fetch active register session
      const activeSession = await (prisma as any).posRegisterSession.findFirst({
        where: { status: "open" },
        orderBy: { openedAt: "desc" },
      });

      // 4. Fetch recent POS sales
      const recentSales = await (prisma as any).posSale.findMany({
        include: {
          items: {
            include: {
              product: {
                select: { id: true, name: true, sku: true, unit: true },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 30,
      });

      const canSeeSales = ["pos.sale", "pos.reports", "pos.recoveries", "pos.refund", "pos.approve"].some((x) => actorHasPermission(gate.actor, x));
      return NextResponse.json({
        success: true,
        // Cost masking (QA 2026-12-14): POS holders without a costs
        // permission (cashier/call_center) sell at unitPrice; the
        // purchase cost is not counter data.
        products: canSeeCosts(gate.actor)
          ? productsWithLedgerStock
          : productsWithLedgerStock.map((p) => ({ ...p, costPrice: null })),
        customers,
        activeSession,
        recentSales: canSeeSales ? recentSales : [],
      });
    }

    if (action === "sales_history") {
      if (!["pos.sale", "pos.reports", "pos.recoveries", "pos.refund", "pos.approve"].some((x) => actorHasPermission(gate.actor, x))) {
        return NextResponse.json({ error: "Forbidden: sales history needs a POS sales/reports permission" }, { status: 403 });
      }
      const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(searchParams.get("limit") || "50", 10) || 50));
      const query = searchParams.get("q") || "";

      const where: any = {};
      if (query.trim()) {
        where.OR = [
          { saleNumber: { contains: query, mode: "insensitive" } },
          { customerName: { contains: query, mode: "insensitive" } },
          { customerPhone: { contains: query, mode: "insensitive" } },
        ];
      }

      const [sales, totalCount] = await Promise.all([
        (prisma as any).posSale.findMany({
          where,
          include: {
            items: {
              include: {
                product: {
                  select: { id: true, name: true, sku: true, unit: true },
                },
              },
            },
          },
          orderBy: { createdAt: "desc" },
          skip: (page - 1) * limit,
          take: limit,
        }),
        (prisma as any).posSale.count({ where }),
      ]);

      return NextResponse.json({
        success: true,
        sales,
        totalCount,
        page,
        totalPages: Math.ceil(totalCount / limit),
      });
    }

    return NextResponse.json({ error: "Invalid action parameter" }, { status: 400 });
  } catch (err: any) {
    return apiErrorResponse(err, "GET /api/pos");
  }
}

// Client-supplied idempotency (FIX-ALL #7): checkout and refund honour an
// Idempotency-Key header — a replayed request returns the original result
// instead of selling / refunding twice.
export async function POST(req: NextRequest) {
  const action = await peekBodyAction(req);
  return withClientIdempotency(req, `POST /api/pos:${action || "unknown"}`, null, () => postPos(req));
}

async function postPos(req: NextRequest) {
  try {
    const posGuard = await posWriteGuard();
    if (posGuard) return posGuard;
    const body = await req.json();
    const { action } = body;
    // Refunds need their own permission (admin/manager by default); other actions need POS access.
    // H4 (deep audit 2026-12-16): checkout is a sale — gate on pos.sale,
    // not the broader accounts.pos (feedback/storekeeper/warehouse_head
    // hold accounts.pos for delivery/reports/warranty only).
    const gate = requirePermission(req, action === "refund" ? "pos.refund" : action === "checkout" ? "pos.sale" : "accounts.pos");
    if (gate.error) return gate.error;

    if (action === "checkout") {
      const {
        items,
        paymentMethod = "cash",
        amountTendered,
        changeGiven = 0,
        subtotal,
        discountAmount = 0,
        taxAmount = 0,
        totalAmount,
        customerName = "Walk-in Customer",
        customerPhone,
        cashierName = "Counter Cashier",
        notes,
        splitDetails,
      } = body;

      if (!items || !Array.isArray(items) || items.length === 0) {
        return NextResponse.json({ error: "No items in cart for checkout" }, { status: 400 });
      }

      const allowedPaymentMethods = new Set(["cash", "card", "transfer", "credit", "split"]);
      if (!allowedPaymentMethods.has(paymentMethod)) {
        return NextResponse.json({ error: "Unsupported payment method" }, { status: 400 });
      }

      const parsedTotal = Number(totalAmount);
      if (!Number.isFinite(parsedTotal) || parsedTotal < 0) {
        return NextResponse.json({ error: "Invalid total sale amount" }, { status: 400 });
      }

      // Step 1: Validate quantities and price every line from the authoritative
      // product catalog. Client-provided prices are display data, not a trust boundary.
      const normalizedQuantities = new Map<string, number>();
      // Per-line discounts (FIX-ALL #6): a cart line may carry discountAmount
      // (PKR off that line) or discountPercent. Raw per-submitted-line values
      // are collected here and priced once the catalog prices are known.
      const rawLineDiscounts = new Map<string, Array<{ quantity: number; discountAmount?: any; discountPercent?: any }>>();
      let anyLineDiscount = false;
      for (const item of items) {
        if (typeof item?.productId !== "string" || !item.productId) {
          return NextResponse.json({ error: "Every cart item must reference a product" }, { status: 400 });
        }
        const quantity = Number(item.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 100000) {
          return NextResponse.json({ error: "Each item must have a valid quantity greater than zero" }, { status: 400 });
        }
        normalizedQuantities.set(item.productId, (normalizedQuantities.get(item.productId) || 0) + quantity);
        if (item.discountAmount !== undefined || item.discountPercent !== undefined) {
          anyLineDiscount = true;
          const list = rawLineDiscounts.get(item.productId) || [];
          list.push({ quantity, discountAmount: item.discountAmount, discountPercent: item.discountPercent });
          rawLineDiscounts.set(item.productId, list);
        }
      }

      const products = await prisma.product.findMany({
        where: { id: { in: [...normalizedQuantities.keys()] } },
        // forDirectSale decides which stock account the COGS credit hits
        // (1210 direct-sale vs 1200 materials) — omitting it credited the
        // wrong account for every direct-sale product.
        select: { id: true, name: true, unitPrice: true, costPrice: true, forDirectSale: true, minPrice: true, isSerialized: true } as any,
      });
      if (products.length !== normalizedQuantities.size) {
        return NextResponse.json({ error: "One or more cart products no longer exist" }, { status: 400 });
      }
      const productById = new Map<string, any>(products.map((product: any) => [product.id, product]));
      const normalizedItems = [...normalizedQuantities.entries()].map(([productId, quantity]) => ({
        productId,
        quantity,
        unitPrice: Number(productById.get(productId)!.unitPrice),
        discountAmount: 0,
      }));

      // POS AC Hub controls (2026-12-16): no sale on a closed register,
      // PKR 0 items are unsellable, below-minimum needs Manager (pos.approve).
      const openSession = await (prisma as any).posRegisterSession.findFirst({ where: { status: "open" } });
      if (!openSession) {
        return NextResponse.json({ error: "No sale on a closed register — open the shift with float first (AC Hub POS Flow / register)." }, { status: 409 });
      }
      for (const item of normalizedItems) {
        const prod: any = productById.get(item.productId);
        if (!(item.unitPrice > 0)) {
          return NextResponse.json({ error: `"${prod?.name}" has no selling price (PKR 0 items cannot be sold). Set it in AC Hub Price List.` }, { status: 409 });
        }
        if (prod?.isSerialized) {
          return NextResponse.json({ error: `"${prod.name}" is a serialized unit — sell it through the AC Hub POS Flow so indoor/outdoor serials are assigned.` }, { status: 409 });
        }
      }
      let calculatedSubtotal = 0;
      for (const item of normalizedItems) {
        if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
          return NextResponse.json({ error: "A cart product has an invalid catalog price" }, { status: 409 });
        }
        calculatedSubtotal += item.quantity * item.unitPrice;
      }
      calculatedSubtotal = Math.round(calculatedSubtotal * 100) / 100;

      // Price the per-line discounts from catalog prices (never trust a
      // client-computed line total): percent applies to the line gross,
      // amount is taken as-is; each is capped at its line gross.
      if (anyLineDiscount) {
        for (const item of normalizedItems) {
          const raws = rawLineDiscounts.get(item.productId);
          if (!raws) continue;
          let d = 0;
          for (const raw of raws) {
            const rawLineGross = raw.quantity * item.unitPrice;
            if (raw.discountPercent !== undefined && raw.discountPercent !== null && raw.discountPercent !== "") {
              const pct = Number(raw.discountPercent);
              if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
                return NextResponse.json({ error: "Line discount percent must be between 0 and 100" }, { status: 400 });
              }
              d += (rawLineGross * pct) / 100;
            } else {
              const amt = Number(raw.discountAmount) || 0;
              if (!Number.isFinite(amt) || amt < 0) {
                return NextResponse.json({ error: "Line discount amount cannot be negative" }, { status: 400 });
              }
              d += amt;
            }
          }
          item.discountAmount = Math.round(Math.min(d, item.quantity * item.unitPrice) * 100) / 100;
        }
      }

      const lineDiscountTotal = Math.round(normalizedItems.reduce((s, it) => s + it.discountAmount, 0) * 100) / 100;
      // Discount composition (FIX-ALL #6): the ERP POS cart sends per-line
      // discounts AND a sale-level total that additionally includes an
      // order-level discount. So: per-line discounts are authoritative for
      // their lines; any sale-level amount ABOVE the line sum is an
      // order-level discount, distributed pro-rata over the lines' NET
      // (gross − line discount) so no line's total discount exceeds its
      // gross. A client sending only the legacy sale-level field gets the
      // same distribution over gross. Every line row ends up carrying its
      // full share of the sale discount.
      const saleLevelDiscount = Math.max(0, Math.min(Number(discountAmount) || 0, calculatedSubtotal));
      let numDiscount: number;
      if (anyLineDiscount) {
        const orderLevel = Math.max(0, Math.round((saleLevelDiscount - lineDiscountTotal) * 100) / 100);
        numDiscount = Math.min(calculatedSubtotal, Math.round((lineDiscountTotal + orderLevel) * 100) / 100);
        if (orderLevel > 0) {
          const netBasis = normalizedItems.reduce((s, it) => s + (it.quantity * it.unitPrice - it.discountAmount), 0);
          if (netBasis > 0) {
            let allocated = 0;
            const eligible = normalizedItems.filter((it) => it.quantity * it.unitPrice - it.discountAmount > 0);
            eligible.forEach((item, idx) => {
              const net = item.quantity * item.unitPrice - item.discountAmount;
              if (idx === eligible.length - 1) {
                // Last eligible line absorbs the rounding remainder,
                // capped at its net so its discount never exceeds its gross.
                const absorb = Math.min(net, Math.round((orderLevel - allocated) * 100) / 100);
                item.discountAmount = Math.round((item.discountAmount + absorb) * 100) / 100;
              } else {
                const share = Math.round((net / netBasis) * orderLevel * 100) / 100;
                item.discountAmount = Math.round((item.discountAmount + share) * 100) / 100;
                allocated += share;
              }
            });
          }
        }
      } else {
        numDiscount = saleLevelDiscount;
        if (numDiscount > 0 && calculatedSubtotal > 0) {
          // Pro-rata with the remainder absorbed by the last line, capped
          // at its gross so no line discount goes negative or over gross
          // by rounding (audit L-33).
          let allocated = 0;
          normalizedItems.forEach((item, idx) => {
            const gross = item.quantity * item.unitPrice;
            if (idx === normalizedItems.length - 1) {
              item.discountAmount = Math.max(0, Math.min(gross, Math.round((numDiscount - allocated) * 100) / 100));
            } else {
              item.discountAmount = Math.min(gross, Math.round(((gross / calculatedSubtotal) * numDiscount) * 100) / 100);
              allocated += item.discountAmount;
            }
          });
        }
      }
      // Legacy checkout gates (audit C3): same discount/below-min/reserved
      // rules as the AC Hub. Discount above the salesman limit, or a net
      // price below minimum, needs a Manager (pos.approve) at the counter.
      const posSettings = await loadPosSettings();
      const discountPercentRaw = calculatedSubtotal > 0 ? (numDiscount / calculatedSubtotal) * 100 : 0;
      const discountPercent = Math.round(discountPercentRaw * 100) / 100;
      const isManager = actorHasPermission(gate.actor, "pos.approve");
      if (discountPercentRaw > posSettings.salesmanDiscountLimitPercent && !isManager) {
        return NextResponse.json({ error: `Discount ${discountPercent}% is above the salesman limit ${posSettings.salesmanDiscountLimitPercent}% — Manager approval required (sell via AC Hub with a bound approval).` }, { status: 409 });
      }
      if (discountPercentRaw > posSettings.managerDiscountLimitPercent) {
        return NextResponse.json({ error: `Discount ${discountPercent}% is above the manager limit ${posSettings.managerDiscountLimitPercent}% — raise it as an AC Hub quotation for approval.` }, { status: 409 });
      }
      for (const item of normalizedItems) {
        const prod: any = productById.get(item.productId);
        const netUnit = item.unitPrice - item.discountAmount / item.quantity;
        if (prod?.minPrice > 0 && netUnit < prod.minPrice - 0.001 && !isManager) {
          return NextResponse.json({ error: `"${prod.name}" net price PKR ${Math.round(netUnit * 100) / 100} is below its minimum price PKR ${prod.minPrice} — Manager approval required.` }, { status: 409 });
        }
        // Below COST needs a second approver via AC Hub quotation, even
        // for a manager at the counter (audit H-8).
        if ((Number(prod?.costPrice) || 0) > 0 && netUnit < Number(prod.costPrice) - 0.001) {
          return NextResponse.json({ error: `"${prod.name}" net price PKR ${Math.round(netUnit * 100) / 100} is below cost PKR ${prod.costPrice} — raise it as an AC Hub quotation for approval.` }, { status: 409 });
        }
        // Reserved booking stock is not counter stock (audit D5).
        const reservedItems = await (prisma as any).posBookingItem.findMany({
          where: { productId: item.productId, booking: { status: { in: ["reserved", "partially_sold"] } } },
          select: { reservedQty: true, soldQty: true },
        });
        const reserved = reservedItems.reduce((sum: number, i: any) => sum + Math.max(0, i.reservedQty - i.soldQty), 0);
        if (reserved > 0) {
          const bal = await InventoryService.ledgerBalance(prisma, item.productId);
          if (bal - reserved < item.quantity - 1e-9) {
            return NextResponse.json({ error: `Only ${Math.round((bal - reserved) * 100) / 100} of "${prod?.name}" is available at the counter (${reserved} reserved for bookings).` }, { status: 409 });
          }
        }
      }
      // Tax is worked out here from Settings > Taxes (the client's figure is only a preview).
      const { rates: taxRates, policy: taxPolicy } = await TaxSettingsService.load();
      const posRate = taxPolicy.pos.rateCode
        ? findRate(taxRates, taxPolicy.pos.rateCode)
        : (() => {
            const sales = taxRates.filter((r) => r.active && r.type !== "withholding" && ["sales", "both"].includes(r.appliesTo));
            return sales.find((r) => r.isDefault) || sales[0] || null;
          })();
      const wantsTax =
        taxPolicy.pos.mode === "always" ||
        (taxPolicy.pos.mode === "cashier" && (body.applyTax === true || (body.applyTax === undefined && Number(taxAmount) > 0)));
      const posTax = computeTax({
        gross: calculatedSubtotal,
        discount: numDiscount,
        ratePercent: wantsTax && posRate ? posRate.rate : 0,
        inclusive: taxPolicy.pos.pricesIncludeTax,
        applyAfterDiscount: taxPolicy.pos.applyAfterDiscount,
        rounding: taxPolicy.rounding,
      });
      const numTax = posTax.tax;
      const computedTotal = posTax.total;
      // A zero computed total is a legitimate sale when every line reprices
      // to zero (unpriced catalogue items, or a 100% discount): the stock
      // still moves and COGS still posts. Only a MISMATCH with the client's
      // total — or a negative total — is an error. The old `<= 0` check
      // rejected those carts outright.
      if (computedTotal < 0 || Math.abs(parsedTotal - computedTotal) > 0.01) {
        return NextResponse.json(
          { error: "The cart total changed. Refresh the cart and try checkout again.", totalAmount: computedTotal },
          { status: 409 }
        );
      }

      if (paymentMethod === "split") {
        const cashPortion = Number(splitDetails?.cashAmount) || 0;
        const cardPortion = Number(splitDetails?.cardAmount) || 0;
        if (cashPortion < 0 || cardPortion < 0 || Math.abs(cashPortion + cardPortion - computedTotal) > 0.01) {
          return NextResponse.json({ error: "Split payment amounts must equal the sale total" }, { status: 400 });
        }
      }

      if (paymentMethod === "cash") {
        const tendered = Number(amountTendered) || computedTotal;
        if (tendered < computedTotal - 0.01) {
          return NextResponse.json(
            { error: `Amount tendered ($${tendered}) is less than total amount due ($${computedTotal}).` },
            { status: 400 }
          );
        }
      }

      // Credit sales put the amount on a customer's account, so the customer must exist in the master.
      let creditCustomer: any = null;
      let legacyCreditOverride = false;
      if (paymentMethod === "credit") {
        const phone = typeof customerPhone === "string" ? customerPhone.trim() : "";
        if (body.customerId) {
          creditCustomer = await prisma.customer.findUnique({ where: { id: String(body.customerId) } });
        } else if (phone) {
          creditCustomer = await prisma.customer.findFirst({ where: { phone } });
        }
        if (!creditCustomer) {
          return NextResponse.json(
            { error: "Credit sale needs a registered customer (select the customer or enter their saved phone number)." },
            { status: 400 }
          );
        }
        // Credit-limit / overdue gates, same as AC Hub (audit C3).
        const { exposureBase } = await posCreditExposure(prisma as any, creditCustomer.id);
        const exposure = r2(exposureBase + computedTotal);
        const creditOk = creditCustomer.creditApproved && creditCustomer.creditLimit > 0 && exposure <= creditCustomer.creditLimit + 0.01;
        const overdue = await posOverdueCount(prisma as any, creditCustomer.id, posSettings);
        // Manager self-override capped like AC Hub (audit H-8).
        const overrideCap = Math.max(creditCustomer.creditApproved ? creditCustomer.creditLimit || 0 : 0, posSettings.managerCreditOverrideMaxAmount || 0);
        const managerOverrideOk = isManager && exposure <= overrideCap + 0.01;
        legacyCreditOverride = (!creditOk || overdue > 0) && managerOverrideOk;
        if ((!creditOk || overdue > 0) && !managerOverrideOk) {
          return NextResponse.json(
            { error: !creditCustomer.creditApproved ? "Customer is not an approved credit customer — Manager approval required." : overdue > 0 ? "Customer has overdue credit invoices — blocked until paid or Manager approves." : `Credit exposure PKR ${exposure} exceeds limit PKR ${creditCustomer.creditLimit} — Manager approval required.` },
            { status: 409 }
          );
        }
      }
      if (paymentMethod !== "credit" && body.customerId) {
        const exists = await prisma.customer.findUnique({ where: { id: String(body.customerId) }, select: { id: true } });
        if (!exists) return NextResponse.json({ error: "Customer not found" }, { status: 404 });
      }
      let taxAccount: { id: string } | null = null;
      if (numTax > 0) {
        try {
          taxAccount = await TaxSettingsService.accountFor(posRate!, "sales_tax_payable");
        } catch {
          return NextResponse.json(
            { error: `Sales tax was added but the account role "${posRate?.accountRole || "sales_tax_payable"}" is not mapped. Map it in Accounts > Account Mapping first.` },
            { status: 400 }
          );
        }
      }

      // Step 2: Generate Unique POS Receipt Number
      // The serial's date component is the Pakistan calendar day (a sale in
      // the first hours of a PKT day previously carried the UTC date). The
      // serial is never parsed back — lookups use the stored string and the
      // random part provides uniqueness — so only the day basis changes.
      const datePart = pktDateString().replace(/-/g, "");
      const randomPart = crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase();
      const saleNumber = `SALE-${datePart}-${randomPart}`; // one prefix for POS sales (M-29)

      const [cashAccount, bankAccount, arAccount, revenueAccount, cogsAccount, inventoryAccount] =
        await Promise.all([
          AccountMappingService.resolveAccountOptional({ transactionType: "pos_counter_cash" }).then((a) => a || AccountMappingService.resolveAccount({ transactionType: "pos_sale_cash" })),
          paymentMethod === "card" || paymentMethod === "split"
            ? AccountMappingService.resolveAccountOptional({ transactionType: "pos_card_clearing" }).then((a) => a || AccountMappingService.resolveAccount({ transactionType: "pos_sale_bank" }))
            : AccountMappingService.resolveAccount({ transactionType: "pos_sale_bank" }),
          AccountMappingService.resolveAccount({ transactionType: "pos_sale_receivable" }),
          AccountMappingService.resolveAccount({ transactionType: "pos_sale_revenue" }),
          AccountMappingService.resolveAccount({ transactionType: "pos_cogs_expense" }),
          AccountMappingService.resolveAccount({ transactionType: "pos_inventory_asset" }),
        ]);
      void inventoryAccount;
      // Discount is shown gross: revenue at list price, discount debited to
      // the POS discount account. FIX-ALL #6: the discount total posts
      // through the dedicated `pos_discount` mapping; when that is not
      // configured it falls back to the job discounts-allowed mapping, and
      // when neither is mapped the sale STILL completes — the discount is
      // recorded on the sale and revenue is posted net (no discount lines),
      // never a 500.
      const discountAccount =
        numDiscount > 0
          ? (await AccountMappingService.resolveAccountOptional({ transactionType: "pos_discount" })) ||
            (await AccountMappingService.resolveAccountOptional({ transactionType: "job_revenue_discount" }))
          : null;
      // COGS credits the stock account each product sits in (1210 direct-sale goods, else 1200).
      const stockAccountByProduct = new Map<string, string>();
      for (const item of normalizedItems) {
        const acc = await InventoryService.stockAccountFor(prisma, productById.get(item.productId) as any, "inventory_cogs_asset");
        stockAccountByProduct.set(item.productId, acc.id);
      }

      // Step 3: Atomic Stock Depletion and POS Sale Creation in a Single Transaction
      const { sale } = await prisma.$transaction(async (tx) => {
        let costSum = 0;
        const costByStockAccount = new Map<string, number>();

        // Reserved-booking check INSIDE the tx under product-row locks
        // (audit H-9): the pre-transaction check alone let concurrent
        // checkouts consume booking-reserved units.
        for (const item of [...normalizedItems].sort((a, b) => a.productId.localeCompare(b.productId))) {
          await (tx as any).$queryRawUnsafe(`SELECT id FROM "Product" WHERE id = $1 FOR UPDATE`, item.productId);
          const reservedItems = await (tx as any).posBookingItem.findMany({
            where: { productId: item.productId, booking: { status: { in: ["reserved", "partially_sold"] } } },
            select: { reservedQty: true, soldQty: true },
          });
          const reserved = reservedItems.reduce((sum: number, i: any) => sum + Math.max(0, i.reservedQty - i.soldQty), 0);
          if (reserved > 0) {
            const bal = await InventoryService.ledgerBalance(tx, item.productId);
            if (bal - reserved < item.quantity - 1e-9) {
              throw new Error(`Only ${r2(bal - reserved)} of "${productById.get(item.productId)?.name}" is available at the counter (${reserved} reserved for bookings).`);
            }
          }
        }
        // Credit re-check under the Customer lock (audit C-6).
        if (paymentMethod === "credit" && creditCustomer) {
          await (tx as any).$queryRawUnsafe(`SELECT id FROM "Customer" WHERE id = $1 FOR UPDATE`, creditCustomer.id);
          const freshCustomer = await tx.customer.findUnique({ where: { id: creditCustomer.id } });
          const { exposureBase } = await posCreditExposure(tx as any, creditCustomer.id);
          const exposureNow = r2(exposureBase + computedTotal);
          const overdueNow = await posOverdueCount(tx as any, creditCustomer.id, posSettings);
          const capNow = isManager
            ? Math.max(freshCustomer?.creditApproved ? freshCustomer.creditLimit || 0 : 0, posSettings.managerCreditOverrideMaxAmount || 0)
            : freshCustomer?.creditLimit || 0;
          if (exposureNow > capNow + 0.01 || (!isManager && (!freshCustomer?.creditApproved || overdueNow > 0))) {
            throw new Error(`Credit exposure PKR ${exposureNow} now exceeds the customer's approved limit PKR ${freshCustomer?.creditLimit || 0} — Manager approval required.`);
          }
        }
        // Claims run in productId order so concurrent checkouts lock
        // product rows in a deterministic order. Availability is decided
        // on the LEDGER balance (FIX-ALL #1) inside claimStockOut.
        for (const item of [...normalizedItems].sort((a, b) => a.productId.localeCompare(b.productId))) {
          const qty = Number(item.quantity);
          await InventoryService.claimStockOut(
            tx,
            item.productId,
            qty,
            `POS sale item '${productById.get(item.productId)?.name || item.productId}'`
          );
          const lineCost = (Number(productById.get(item.productId)?.costPrice) || 0) * qty;
          costSum += lineCost;
          const sa = stockAccountByProduct.get(item.productId)!;
          costByStockAccount.set(sa, (costByStockAccount.get(sa) || 0) + lineCost);
        }

        const createdSale = await (tx as any).posSale.create({
          data: {
            saleNumber,
            totalAmount: computedTotal,
            subtotal: calculatedSubtotal,
            discountAmount: numDiscount,
            taxAmount: numTax,
            amountTendered: paymentMethod === "cash" ? Math.max(computedTotal, Number(amountTendered) || computedTotal) : paymentMethod === "credit" ? 0 : computedTotal,
            cashAmount: paymentMethod === "cash" ? computedTotal : paymentMethod === "split" ? Number(splitDetails?.cashAmount) || 0 : 0,
            cardAmount:
              paymentMethod === "card"
                ? computedTotal
                : paymentMethod === "split"
                ? Number(splitDetails?.cardAmount) || 0
                : 0,
            changeGiven: paymentMethod === "cash" ? Math.max(0, (Number(amountTendered) || computedTotal) - computedTotal) : 0,
            paymentMethod,
            customerName: creditCustomer?.name || (typeof customerName === "string" ? customerName.trim() || "Walk-in Customer" : "Walk-in Customer"),
            customerPhone: creditCustomer?.phone || (typeof customerPhone === "string" ? customerPhone.trim() || null : null),
            customerId: creditCustomer?.id || (body.customerId ? String(body.customerId) : null),
            cashierName: gate.actor.name || "Counter Cashier",
            salesmanName: gate.actor.name || null,
            // Hub visibility (audit H7): balance/paid/due/delivery are set so
            // legacy credit sales appear in recoveries ageing and exposure.
            amountPaid: paymentMethod === "credit" ? 0 : computedTotal,
            balanceDue: paymentMethod === "credit" ? computedTotal : 0,
            dueDate: paymentMethod === "credit" ? pktDueDate(creditCustomer?.creditTermsDays || posSettings.defaultCreditTermsDays) : null,
            taxInclusive: wantsTax && taxPolicy.pos.pricesIncludeTax, // M-23: returns must not double-count tax
            deliveryStatus: "not_required",
            fbrInvoiceNumber: null,
            fbrStatus: posSettings.fbrMode === "integration" ? "pending_integration" : posSettings.fbrMode === "manual" ? "manual_pending" : "local",
            notes: typeof notes === "string" ? notes.trim() || null : null,
            status: "completed",
            items: {
              create: normalizedItems.map((it) => ({
                productId: it.productId,
                description: productById.get(it.productId)?.name || null,
                quantity: it.quantity,
                unitPrice: it.unitPrice,
                discountAmount: it.discountAmount,
                lineType: "product",
              })),
            },
          },
          include: {
            items: {
              include: {
                product: {
                  select: { id: true, name: true, sku: true, unit: true, unitPrice: true },
                },
              },
            },
          },
        });

        if (legacyCreditOverride) {
          await (tx as any).posApproval.create({ data: { type: "credit", refType: "sale", refId: createdSale.id, refNumber: saleNumber, requestedBy: gate.actor.name, decidedBy: gate.actor.name, decidedAt: new Date(), status: "consumed", consumedAt: new Date(), customerId: creditCustomer?.id || null, amount: computedTotal, reason: `Manager self-override at legacy counter by ${gate.actor.name}` } });
        }
        for (const item of normalizedItems) {
          await tx.stockLedger.create({
            data: {
              productId: item.productId,
              qty: Number(item.quantity),
              direction: "out",
              refType: "pos_sale",
              refId: createdSale.id,
              notes: `POS Receipt #${saleNumber} - Customer: ${customerName}`,
            },
          });
        }

        const revenueLines: Array<{ accountId: string; debit: number; credit: number; partyType?: string; partyId?: string }> = [];
        if (paymentMethod === "cash") {
          revenueLines.push({ accountId: cashAccount.id, debit: computedTotal, credit: 0 });
        } else if (paymentMethod === "card" || paymentMethod === "transfer") {
          revenueLines.push({ accountId: bankAccount.id, debit: computedTotal, credit: 0 });
        } else if (paymentMethod === "credit") {
          revenueLines.push({
            accountId: arAccount.id,
            debit: computedTotal,
            credit: 0,
            ...(creditCustomer ? { partyType: "customer", partyId: creditCustomer.id } : {}),
          });
        } else {
          const cashPortion = Number(splitDetails?.cashAmount) || 0;
          const cardPortion = Number(splitDetails?.cardAmount) || 0;
          if (cashPortion > 0) revenueLines.push({ accountId: cashAccount.id, debit: cashPortion, credit: 0 });
          if (cardPortion > 0) revenueLines.push({ accountId: bankAccount.id, debit: cardPortion, credit: 0 });
        }
        // Revenue = total less sales tax; the tax collected is a liability (sales_tax_payable).
        const revenueNet = Math.round((computedTotal - (taxAccount ? numTax : 0)) * 100) / 100;
        if (discountAccount && numDiscount > 0) {
          revenueLines.push({ accountId: discountAccount.id, debit: numDiscount, credit: 0 });
          revenueLines.push({ accountId: revenueAccount.id, debit: 0, credit: Math.round((revenueNet + numDiscount) * 100) / 100 });
        } else {
          revenueLines.push({ accountId: revenueAccount.id, debit: 0, credit: revenueNet });
        }
        if (taxAccount && numTax > 0) revenueLines.push({ accountId: taxAccount.id, debit: 0, credit: numTax });

        // Zero-value sale (all lines priced 0): no revenue journal exists
        // to post (every line would be zero, which the posting engine
        // rightly rejects) — the sale record, stock movement and COGS
        // below still stand. A 100%-discount sale DOES post: its discount
        // debit / revenue credit lines are non-zero.
        const saleJournal = revenueLines.some((l) => l.debit > 0 || l.credit > 0)
          ? await AccountsPostingService.post({
              memo: `POS Counter Sale #${saleNumber} (${paymentMethod.toUpperCase()}) - ${typeof customerName === "string" ? customerName : "Walk-in Customer"}`,
              refType: "pos_sale",
              refId: createdSale.id,
              lines: revenueLines,
              tx,
            })
          : null;

        if (creditCustomer && saleJournal) {
          await SubLedgerService.recordCustomerEntry({
            customerId: creditCustomer.id,
            entryType: "invoice",
            documentNumber: saleNumber,
            journalEntryId: saleJournal.id,
            debit: computedTotal,
            credit: 0,
            notes: `POS credit sale ${saleNumber}`,
            tx,
          });
        }

        const roundedCost = Math.round(costSum * 100) / 100;
        if (roundedCost > 0) {
          await AccountsPostingService.post({
            memo: `POS COGS for Receipt #${saleNumber} (${normalizedItems.length} items)`,
            refType: "inventory_cogs",
            refId: createdSale.id,
            lines: (() => {
              const credits = Array.from(costByStockAccount.entries())
                .map(([accountId, v]) => ({ accountId, debit: 0, credit: Math.round(v * 100) / 100 }))
                .filter((l) => l.credit > 0);
              const creditTotal = Math.round(credits.reduce((a, l) => a + l.credit, 0) * 100) / 100;
              return [{ accountId: cogsAccount.id, debit: creditTotal, credit: 0 }, ...credits];
            })(),
            tx,
          });
        }

        // Sequential FBR number in local mode (audit H2), advisory-locked.
        if (posSettings.fbrMode === "local") {
          await (tx as any).$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `posseq:posSale:fbrInvoiceNumber:${posSettings.fbrPrefix || "FBR"}`);
          const year = pktDateString().slice(0, 4);
          const head = `${posSettings.fbrPrefix || "FBR"}-${year}-`;
          const rows = await (tx as any).posSale.findMany({ where: { fbrInvoiceNumber: { startsWith: head } }, select: { fbrInvoiceNumber: true } });
          let max = 0;
          for (const r of rows) { const suffix = String(r.fbrInvoiceNumber).slice(head.length); if (!/^\d{6}$/.test(suffix)) continue; const n = parseInt(suffix, 10); if (Number.isFinite(n) && n > max) max = n; }
          await (tx as any).posSale.update({ where: { id: createdSale.id }, data: { fbrInvoiceNumber: `${head}${String(max + 1).padStart(6, "0")}` } });
        }
        const activeSession = await (tx as any).posRegisterSession.findFirst({
          where: { status: "open" },
          orderBy: { openedAt: "desc" },
        });
        if (!activeSession) throw new Error("Register was closed while selling — reopen the shift and retry");
        if (activeSession) {
          const splitCash = paymentMethod === "split" ? Number(splitDetails?.cashAmount) || 0 : 0;
          const splitCard = paymentMethod === "split" ? Number(splitDetails?.cardAmount) || 0 : 0;
          const cashAmount = paymentMethod === "cash" ? computedTotal : splitCash;
          const cardAmount = paymentMethod === "card" ? computedTotal : splitCard;
          const sessionUpd = await (tx as any).posRegisterSession.updateMany({
            where: { id: activeSession.id, status: "open" },
            data: {
              totalSalesCount: { increment: 1 },
              totalSalesAmount: { increment: computedTotal },
              cashSalesAmount: { increment: cashAmount },
              cardSalesAmount: { increment: cardAmount },
              cardTotal: { increment: paymentMethod === "card" ? computedTotal : splitCard },
              bankTotal: { increment: paymentMethod === "transfer" ? computedTotal : 0 },
              creditTotal: { increment: paymentMethod === "credit" ? computedTotal : 0 },
            },
          });
          if (sessionUpd.count !== 1) throw new Error("Register was closed while selling — reopen the shift and retry");
          await (tx as any).posSale.update({ where: { id: createdSale.id }, data: { sessionId: activeSession.id } });
          // Tender row so the hub/recoveries see this sale (audit H7).
          if (paymentMethod !== "credit" && computedTotal > 0) {
            const tenderRows = paymentMethod === "split"
              ? [{ method: "cash", amount: splitCash }, { method: "card", amount: splitCard }].filter((r) => r.amount > 0)
              : [{ method: paymentMethod === "transfer" ? "bank" : paymentMethod, amount: computedTotal }];
            for (const row of tenderRows) {
              await (tx as any).posPayment.create({
                data: {
                  paymentNumber: `PAY-${pktDateString().replace(/-/g, "")}-${crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`,
                  saleId: createdSale.id, sessionId: activeSession.id,
                  customerId: creditCustomer?.id || null, customerName: createdSale.customerName,
                  salesmanName: gate.actor.name || null, kind: "sale",
                  method: row.method, amount: row.amount, status: "received", receivedBy: gate.actor.name || null,
                  journalEntryId: saleJournal?.id || null,
                },
              });
            }
          }
        }

        return { sale: createdSale };
      });

      // Step 7: Log Audit Activity
      await AuditService.logActivity({
        actorName: gate.actor.name,
        actorRole: "cashier",
        category: "DATA_MUTATION",
        action: `Processed POS Sale #${saleNumber} for PKR ${computedTotal.toLocaleString()} (${paymentMethod})`,
        target: `PosSale:${sale.id}`,
        metadata: {
          saleNumber,
          totalAmount: computedTotal,
          itemsCount: normalizedItems.length,
          paymentMethod,
          customerName,
        },
      });

      return NextResponse.json({
        success: true,
        sale,
        message: `Sale #${saleNumber} completed successfully`,
      });
    }

    if (action === "refund") {
      // Full refund of a CLEAN counter sale only (audit C-1): reversing
      // just the sale+COGS journals is correct only when nothing else
      // has touched the invoice. Recoveries, advances, returns,
      // delivery/installation, card settlement and cheques each leave
      // journals this reversal cannot unwind — those go through the
      // AC Hub return flow instead of silently corrupting AR/cash.
      const saleId = String(body.saleId || "");
      const reason = String(body.reason || "").trim() || "Customer refund";
      if (!saleId) return NextResponse.json({ error: "saleId is required" }, { status: 400 });
      const actor = gate.actor.name || "Counter Cashier";
      const result = await prisma.$transaction(async (tx) => {
        await (tx as any).$queryRawUnsafe(`SELECT id FROM "PosSale" WHERE id = $1 FOR UPDATE`, saleId);
        const sale = await (tx as any).posSale.findUnique({ where: { id: saleId }, include: { items: true, payments: true, returns: true, deliveryNotes: true } });
        if (!sale || sale.status !== "completed") throw new Error("Sale not found or already refunded.");
        const blockers: string[] = [];
        if (sale.bookingId) blockers.push("it was sold against a booking/advance");
        if (sale.installationJobId) blockers.push("an installation job is linked");
        if ((sale.deliveryNotes || []).length) blockers.push("goods were already delivered (gate pass issued)");
        if ((sale.returns || []).some((r: any) => r.status !== "rejected")) blockers.push("a return/credit note already exists");
        if (sale.payments.some((x: any) => x.kind === "recovery")) blockers.push("recoveries were collected against it");
        if (sale.payments.some((x: any) => x.kind === "advance" || x.method === "advance")) blockers.push("a booking advance was adjusted against it");
        if (sale.payments.some((x: any) => x.method === "cheque")) blockers.push("it was paid by cheque (clearing/bounce must be settled first)");
        if (sale.payments.some((x: any) => x.method === "card") || sale.paymentMethod === "card" || (sale.paymentMethod === "split" && (Number(sale.cardAmount) || 0) > 0)) blockers.push("it was paid by card (settlement/charges cannot be unwound here)");
        const installedSerials = await (tx as any).posUnitSerial.count({ where: { saleId, status: "installed" } });
        if (installedSerials > 0) blockers.push("units are already installed");
        if (blockers.length) {
          throw new Error(`This invoice cannot be refunded at the counter because ${blockers.join("; ")}. Use the AC Hub return flow (credit note) so every journal unwinds correctly.`);
        }
        const claimed = await (tx as any).posSale.updateMany({
          where: { id: saleId, status: "completed" },
          data: { status: "refunded", balanceDue: 0, amountPaid: 0 },
        });
        if (claimed.count !== 1) throw new Error("Sale not found or already refunded.");
        const entries = await tx.journalEntry.findMany({
          where: { refId: saleId, refType: { in: ["pos_sale", "inventory_cogs"] }, status: "posted" },
        });
        let splitCashFromJournal = 0;
        if (sale.paymentMethod === "split" && sale.cashAmount == null) {
          const cashAcc = await AccountMappingService.resolveAccountOptional({ transactionType: "pos_sale_cash", prismaClient: tx });
          const saleJe = entries.find((e) => e.refType === "pos_sale");
          if (cashAcc && saleJe) {
            const lines = await tx.journalLine.findMany({ where: { journalEntryId: saleJe.id, accountId: cashAcc.id } });
            splitCashFromJournal = Math.round(lines.reduce((a, l) => a + (l.debit || 0), 0) * 100) / 100;
          }
        }
        const reversalIds: string[] = [];
        for (const je of entries) {
          const rev = await AccountsPostingService.reverseEntry({
            journalEntryId: je.id,
            reversedBy: actor,
            reason: `POS refund ${sale.saleNumber}: ${reason}`,
            tx,
          });
          reversalIds.push(rev.id);
        }
        for (const it of sale.items) {
          if (!it.productId) continue;
          await tx.product.update({ where: { id: it.productId }, data: { stockQuantity: { increment: it.quantity } } });
          await tx.stockLedger.create({
            data: {
              productId: it.productId,
              qty: it.quantity,
              direction: "in",
              refType: "pos_refund",
              refId: saleId,
              notes: `POS refund of Receipt #${sale.saleNumber}: ${reason}`,
            },
          });
        }
        const saleSerials = await (tx as any).posUnitSerial.findMany({ where: { saleId, status: { in: ["sold", "delivered"] } } });
        for (const serial of saleSerials) {
          await (tx as any).posUnitSerial.update({ where: { id: serial.id }, data: { status: "available", saleId: null, customerId: null, customerName: null } });
          await (tx as any).posWarranty.updateMany({ where: { serialId: serial.id }, data: { status: "void" } });
        }
        // No manual sub-ledger credit note: reverseEntry already mirrors
        // the customer-ledger invoice row (audit C-1 double credit).
        // Tender rows are marked refunded so card-settlement caps and
        // collection reports stop counting them (audit H-10/M-27).
        await (tx as any).posPayment.updateMany({
          where: { saleId, kind: "sale", status: { in: ["received", "cleared"] } },
          data: { status: "refunded" },
        });

        let session: any = null;
        let sessionIsSaleSession = false;
        if (sale.sessionId) {
          session = await (tx as any).posRegisterSession.findUnique({ where: { id: sale.sessionId } });
          if (session?.status === "open") sessionIsSaleSession = true;
          else session = null;
        }
        if (!session) {
          session = await (tx as any).posRegisterSession.findFirst({ where: { status: "open" }, orderBy: { openedAt: "desc" } });
        }
        const refundAmount = Number(sale.totalAmount) || 0;
        let cashPart = 0;
        let cardPart = 0;
        let bankPart = 0;
        const tenderRows = sale.payments.filter((x: any) => x.kind === "sale");
        if (tenderRows.length) {
          cashPart = r2(tenderRows.filter((x: any) => x.method === "cash").reduce((a: number, x: any) => a + Number(x.amount || 0), 0));
          cardPart = r2(tenderRows.filter((x: any) => x.method === "card").reduce((a: number, x: any) => a + Number(x.amount || 0), 0));
          bankPart = r2(tenderRows.filter((x: any) => x.method === "bank" || x.method === "transfer").reduce((a: number, x: any) => a + Number(x.amount || 0), 0));
        } else if (sale.cashAmount != null || sale.cardAmount != null) {
          cashPart = Number(sale.cashAmount) || 0;
          cardPart = Number(sale.cardAmount) || 0;
          bankPart = sale.paymentMethod === "transfer" ? refundAmount : 0;
        } else if (sale.paymentMethod === "cash") {
          cashPart = refundAmount;
        } else if (sale.paymentMethod === "transfer") {
          bankPart = refundAmount;
        } else if (sale.paymentMethod === "split") {
          cashPart = splitCashFromJournal;
          cardPart = Math.max(0, Math.round((refundAmount - cashPart) * 100) / 100);
        }
        if (cashPart > 0 && !session) throw new Error("Cash refund needs an open register shift");
        if (session) {
          await (tx as any).$queryRawUnsafe(`SELECT id FROM "PosRegisterSession" WHERE id = $1 FOR UPDATE`, session.id);
          const freshSession = await (tx as any).posRegisterSession.findUnique({ where: { id: session.id } });
          if (!freshSession || freshSession.status !== "open") throw new Error("Register was closed during the refund — reopen the shift and retry");
          // Drawer sufficiency (audit C-1): cash cannot leave a drawer
          // that does not hold it.
          if (cashPart > 0) {
            const drawer = r2(freshSession.openingFloat + freshSession.cashSalesAmount + freshSession.cashInTotal - freshSession.cashOutTotal - (freshSession.refundsTotal || 0));
            if (cashPart > drawer + 0.01) throw new Error(`Cash refund PKR ${cashPart} exceeds drawer contents PKR ${drawer} — top up the drawer first`);
          }
          if (sessionIsSaleSession) {
            await (tx as any).posRegisterSession.update({
              where: { id: session.id },
              data: {
                totalSalesCount: { decrement: 1 },
                totalSalesAmount: { decrement: refundAmount },
                cashSalesAmount: cashPart > 0 ? { decrement: cashPart } : undefined,
                cardSalesAmount: cardPart > 0 ? { decrement: cardPart } : undefined,
                cardTotal: cardPart > 0 ? { decrement: cardPart } : undefined,
                bankTotal: bankPart > 0 ? { decrement: bankPart } : undefined,
                creditTotal: sale.paymentMethod === "credit" ? { decrement: refundAmount } : undefined,
              },
            });
          } else {
            await (tx as any).posRegisterSession.update({
              where: { id: session.id },
              data: {
                refundsTotal: cashPart > 0 ? { increment: cashPart } : undefined,
                cardTotal: cardPart > 0 ? { decrement: cardPart } : undefined,
                bankTotal: bankPart > 0 ? { decrement: bankPart } : undefined,
              },
            });
          }
          const refundParts = [
            { method: "cash", amount: cashPart },
            { method: "card", amount: cardPart },
            { method: "bank", amount: bankPart },
          ].filter((x) => x.amount > 0);
          if (!refundParts.length && refundAmount > 0) refundParts.push({ method: sale.paymentMethod === "credit" ? "credit" : "cash", amount: refundAmount });
          for (const part of refundParts) {
            await (tx as any).posPayment.create({
              data: {
                paymentNumber: `PAY-${pktDateString().replace(/-/g, "")}-${crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`,
                saleId, sessionId: session.id, customerId: sale.customerId || null, customerName: sale.customerName,
                kind: "refund", method: part.method, amount: part.amount,
                status: "refunded", receivedBy: actor, journalEntryId: reversalIds[0] || null,
              },
            });
          }
        }
        return { sale: { ...sale, status: "refunded" }, reversalIds };
      }, { maxWait: 10000, timeout: 30000 });
      await AuditService.logActivity({
        actorName: actor,
        actorRole: "cashier",
        category: "DATA_MUTATION",
        action: `Refunded POS Sale #${result.sale.saleNumber} for PKR ${Number(result.sale.totalAmount).toLocaleString()}`,
        target: `PosSale:${saleId}`,
        metadata: { reason, reversalIds: result.reversalIds },
      });
      return NextResponse.json({ success: true, ...result, message: `Sale #${result.sale.saleNumber} refunded` });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return apiErrorResponse(err, "POST /api/pos");
  }
}
