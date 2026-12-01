export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/apiError";
import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { AuditService } from "@/lib/services/AuditService";
import { SubLedgerService } from "@/lib/services/SubLedgerService";
import { TaxSettingsService } from "@/lib/tax/TaxSettingsService";
import { computeTax, findRate } from "@/lib/tax/taxConfig";
import { requirePermission } from "@/lib/auth/erpActor";
import { InventoryService } from "@/lib/services/InventoryService";
import { pktDateString } from "@/lib/pktTime";

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "accounts.pos");
    if (gate.error) return gate.error;
    const { searchParams } = new URL(req.url);
    const action = searchParams.get("action") || "catalog";

    if (action === "catalog") {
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

      // 2. Fetch customer directory for counter selector
      const customers = await prisma.customer.findMany({
        orderBy: { name: "asc" },
        select: {
          id: true,
          name: true,
          phone: true,
          addressText: true,
        },
      });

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

      return NextResponse.json({
        success: true,
        products,
        customers,
        activeSession,
        recentSales,
      });
    }

    if (action === "sales_history") {
      const page = parseInt(searchParams.get("page") || "1", 10);
      const limit = parseInt(searchParams.get("limit") || "50", 10);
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

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { action } = body;
    // Refunds need their own permission (admin/manager by default); other actions need POS access.
    const gate = requirePermission(req, action === "refund" ? "pos.refund" : "accounts.pos");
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
      for (const item of items) {
        if (typeof item?.productId !== "string" || !item.productId) {
          return NextResponse.json({ error: "Every cart item must reference a product" }, { status: 400 });
        }
        const quantity = Number(item.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0) {
          return NextResponse.json({ error: "Each item must have a valid quantity greater than zero" }, { status: 400 });
        }
        normalizedQuantities.set(item.productId, (normalizedQuantities.get(item.productId) || 0) + quantity);
      }

      const products = await prisma.product.findMany({
        where: { id: { in: [...normalizedQuantities.keys()] } },
        // forDirectSale decides which stock account the COGS credit hits
        // (1210 direct-sale vs 1200 materials) — omitting it credited the
        // wrong account for every direct-sale product.
        select: { id: true, name: true, unitPrice: true, costPrice: true, forDirectSale: true },
      });
      if (products.length !== normalizedQuantities.size) {
        return NextResponse.json({ error: "One or more cart products no longer exist" }, { status: 400 });
      }
      const productById = new Map(products.map((product) => [product.id, product]));
      const normalizedItems = [...normalizedQuantities.entries()].map(([productId, quantity]) => ({
        productId,
        quantity,
        unitPrice: Number(productById.get(productId)!.unitPrice),
      }));

      let calculatedSubtotal = 0;
      for (const item of normalizedItems) {
        if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
          return NextResponse.json({ error: "A cart product has an invalid catalog price" }, { status: 409 });
        }
        calculatedSubtotal += item.quantity * item.unitPrice;
      }
      calculatedSubtotal = Math.round(calculatedSubtotal * 100) / 100;

      const numDiscount = Math.max(0, Math.min(Number(discountAmount) || 0, calculatedSubtotal));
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
      let creditCustomer: { id: string; name: string } | null = null;
      if (paymentMethod === "credit") {
        const phone = typeof customerPhone === "string" ? customerPhone.trim() : "";
        if (body.customerId) {
          creditCustomer = await prisma.customer.findUnique({ where: { id: String(body.customerId) }, select: { id: true, name: true } });
        } else if (phone) {
          creditCustomer = await prisma.customer.findFirst({ where: { phone }, select: { id: true, name: true } });
        }
        if (!creditCustomer) {
          return NextResponse.json(
            { error: "Credit sale needs a registered customer (select the customer or enter their saved phone number)." },
            { status: 400 }
          );
        }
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
      const saleNumber = `POS-${datePart}-${randomPart}`;

      const [cashAccount, bankAccount, arAccount, revenueAccount, cogsAccount, inventoryAccount] =
        await Promise.all([
          AccountMappingService.resolveAccount({ transactionType: "pos_sale_cash" }),
          AccountMappingService.resolveAccount({ transactionType: "pos_sale_bank" }),
          AccountMappingService.resolveAccount({ transactionType: "pos_sale_receivable" }),
          AccountMappingService.resolveAccount({ transactionType: "pos_sale_revenue" }),
          AccountMappingService.resolveAccount({ transactionType: "pos_cogs_expense" }),
          AccountMappingService.resolveAccount({ transactionType: "pos_inventory_asset" }),
        ]);
      void inventoryAccount;
      // Discount is shown gross: revenue at list price, discount debited to 4100 Discounts Allowed.
      const discountAccount = numDiscount > 0 ? await AccountMappingService.resolveAccount({ transactionType: "job_revenue_discount" }) : null;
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

        for (const item of normalizedItems) {
          const qty = Number(item.quantity);
          const decremented = await tx.product.updateMany({
            where: { id: item.productId, stockQuantity: { gte: qty } },
            data: { stockQuantity: { decrement: qty } },
          });
          if (decremented.count === 0) {
            const current = await tx.product.findUnique({ where: { id: item.productId } });
            throw new Error(
              `Insufficient stock for '${current?.name || item.productId}'. Available: ${current?.stockQuantity ?? 0}, Requested: ${qty}`
            );
          }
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
            amountTendered: Number(amountTendered) || computedTotal,
            cashAmount: paymentMethod === "cash" ? computedTotal : paymentMethod === "split" ? Number(splitDetails?.cashAmount) || 0 : 0,
            cardAmount:
              paymentMethod === "card" || paymentMethod === "transfer"
                ? computedTotal
                : paymentMethod === "split"
                ? Number(splitDetails?.cardAmount) || 0
                : 0,
            changeGiven: paymentMethod === "cash" ? Math.max(0, (Number(amountTendered) || computedTotal) - computedTotal) : 0,
            paymentMethod,
            customerName: typeof customerName === "string" ? customerName.trim() || "Walk-in Customer" : "Walk-in Customer",
            customerPhone: typeof customerPhone === "string" ? customerPhone.trim() || null : null,
            cashierName: gate.actor.name || "Counter Cashier",
            notes: typeof notes === "string" ? notes.trim() || null : null,
            status: "completed",
            items: {
              create: normalizedItems.map((it) => ({
                productId: it.productId,
                quantity: it.quantity,
                unitPrice: it.unitPrice,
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

        const activeSession = await (tx as any).posRegisterSession.findFirst({
          where: { status: "open" },
          orderBy: { openedAt: "desc" },
        });
        if (activeSession) {
          const splitCash = paymentMethod === "split" ? Number(splitDetails?.cashAmount) || 0 : 0;
          const splitCard = paymentMethod === "split" ? Number(splitDetails?.cardAmount) || 0 : 0;
          const cashAmount = paymentMethod === "cash" ? computedTotal : splitCash;
          const cardAmount = paymentMethod === "card" || paymentMethod === "transfer" ? computedTotal : splitCard;
          await (tx as any).posRegisterSession.update({
            where: { id: activeSession.id },
            data: {
              totalSalesCount: { increment: 1 },
              totalSalesAmount: { increment: computedTotal },
              cashSalesAmount: cashAmount > 0 ? { increment: cashAmount } : undefined,
              cardSalesAmount: cardAmount > 0 ? { increment: cardAmount } : undefined,
            },
          });
          await (tx as any).posSale.update({ where: { id: createdSale.id }, data: { sessionId: activeSession.id } });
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
      // Full refund of a POS sale: reverse the sale + COGS journals, put the goods back in stock,
      // credit the customer's sub-ledger for credit sales, and mark the sale refunded.
      const saleId = String(body.saleId || "");
      const reason = String(body.reason || "").trim() || "Customer refund";
      if (!saleId) return NextResponse.json({ error: "saleId is required" }, { status: 400 });
      const actor = gate.actor.name || "Counter Cashier";
      const result = await prisma.$transaction(async (tx) => {
        const claimed = await (tx as any).posSale.updateMany({
          where: { id: saleId, status: { not: "refunded" } },
          data: { status: "refunded", notes: undefined },
        });
        if (claimed.count !== 1) throw new Error("Sale not found or already refunded.");
        const sale = await (tx as any).posSale.findUnique({ where: { id: saleId }, include: { items: true } });
        const entries = await tx.journalEntry.findMany({
          where: { refId: saleId, refType: { in: ["pos_sale", "inventory_cogs"] }, status: "posted" },
        });
        // Legacy split sales (no stored tender split): read the cash part from the sale journal.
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
        if (sale.paymentMethod === "credit") {
          const inv = await tx.customerLedgerEntry.findFirst({ where: { documentNumber: sale.saleNumber, entryType: "invoice" } });
          if (inv) {
            await SubLedgerService.recordCustomerEntry({
              customerId: inv.customerId,
              entryType: "credit_note",
              documentNumber: `${sale.saleNumber}-RF`,
              journalEntryId: reversalIds[0],
              debit: 0,
              credit: sale.totalAmount,
              notes: `POS refund ${sale.saleNumber}: ${reason}`,
              tx,
            });
          }
        }

        // Adjust the register session the sale was rung up in (not whichever is open now),
        // taking off the exact cash / card split that was tendered.
        let session: any = null;
        if (sale.sessionId) {
          session = await (tx as any).posRegisterSession.findUnique({ where: { id: sale.sessionId } });
        }
        if (!session) {
          session = await (tx as any).posRegisterSession.findFirst({
            where: {
              openedAt: { lte: sale.createdAt },
              OR: [{ closedAt: null }, { closedAt: { gte: sale.createdAt } }],
            },
            orderBy: { openedAt: "desc" },
          });
        }
        if (session) {
          const refundAmount = Number(sale.totalAmount) || 0;
          let cashPart = 0;
          let cardPart = 0;
          if (sale.cashAmount != null || sale.cardAmount != null) {
            cashPart = Number(sale.cashAmount) || 0;
            cardPart = Number(sale.cardAmount) || 0;
          } else if (sale.paymentMethod === "cash") {
            cashPart = refundAmount;
          } else if (sale.paymentMethod === "card" || sale.paymentMethod === "transfer") {
            cardPart = refundAmount;
          } else if (sale.paymentMethod === "split") {
            cashPart = splitCashFromJournal;
            cardPart = Math.max(0, Math.round((refundAmount - cashPart) * 100) / 100);
          }
          await (tx as any).posRegisterSession.update({
            where: { id: session.id },
            data: {
              totalSalesAmount: { decrement: refundAmount },
              cashSalesAmount: cashPart > 0 ? { decrement: cashPart } : undefined,
              cardSalesAmount: cardPart > 0 ? { decrement: cardPart } : undefined,
            },
          });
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
