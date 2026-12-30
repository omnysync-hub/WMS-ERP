export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/auth/erpActor";
import { ReturnsService, ReturnsError } from "@/lib/services/ReturnsService";
import { InventoryService } from "@/lib/services/InventoryService";

export async function GET(req: NextRequest) {
  try {
    const gate = await requirePermission(req, "accounts.general_ledger");
    if (gate.error) return gate.error;

    const { searchParams } = new URL(req.url);
    // Pick-lists for the credit / debit note forms.
    if (searchParams.get("view") === "options") {
      const [invoices, supplierBills, products, vendors] = await Promise.all([
        prisma.invoice.findMany({
          where: { status: { not: "cancelled" }, customerId: { not: null }, amount: { gt: 0 } },
          select: { id: true, invoiceNumber: true, customerName: true, amount: true, status: true, taxRate: true, taxInclusive: true, taxAmount: true, taxBreakdown: true, createdAt: true },
          orderBy: { createdAt: "desc" },
          take: 300,
        }),
        prisma.supplierInvoice.findMany({
          where: { matchStatus: { in: ["approved_for_payment", "paid"] } },
          select: { id: true, invoiceNumber: true, referenceNumber: true, vendorId: true, subtotal: true, taxAmount: true, totalAmount: true, paidAmount: true },
          orderBy: { createdAt: "desc" },
          take: 300,
        }),
        prisma.product.findMany({
          select: { id: true, name: true, sku: true, unit: true, costPrice: true, unitPrice: true, stockQuantity: true },
          orderBy: { name: "asc" },
        }),
        prisma.vendor.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
      ]);
      // Product stock in the pick-lists is LEDGER-DERIVED (FIX-ALL #1).
      const ledgerBalances = await InventoryService.ledgerBalances(prisma, products.map((p: any) => p.id));
      const productsWithLedgerStock = products.map((p: any) => ({
        ...p,
        counterStockQuantity: p.stockQuantity,
        stockQuantity: ledgerBalances.get(p.id) ?? 0,
      }));
      return NextResponse.json({ success: true, invoices, supplierBills, products: productsWithLedgerStock, vendors });
    }
    const type = searchParams.get("type"); // "sales" or "purchase"
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "50", 10)));

    if (type === "sales") {
      const creditNotes = await prisma.customerLedgerEntry.findMany({
        where: { entryType: "credit_note" },
        include: {
          customer: { select: { id: true, name: true, phone: true } },
        },
        orderBy: { createdAt: "desc" },
        take: limit,
      });
      return NextResponse.json({ success: true, creditNotes });
    }

    if (type === "purchase") {
      const debitNotes = await prisma.vendorLedgerEntry.findMany({
        where: { entryType: "debit_note" },
        include: {
          vendor: { select: { id: true, name: true, vendorCode: true } },
        },
        orderBy: { createdAt: "desc" },
        take: limit,
      });
      return NextResponse.json({ success: true, debitNotes });
    }

    // Both
    const [creditNotes, debitNotes] = await Promise.all([
      prisma.customerLedgerEntry.findMany({
        where: { entryType: "credit_note" },
        include: {
          customer: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: "desc" },
        take: limit,
      }),
      prisma.vendorLedgerEntry.findMany({
        where: { entryType: "debit_note" },
        include: {
          vendor: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: "desc" },
        take: limit,
      }),
    ]);

    return NextResponse.json({ success: true, creditNotes, debitNotes });
  } catch (error: any) {
    return NextResponse.json({ error: error.message || "Failed to fetch returns" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = await requirePermission(req, "accounts.post_entries");
    if (gate.error) return gate.error;

    const body = await req.json();
    const actorName = gate.actor.name || "Accounts Officer";

    if (body.type === "sales_return" || body.type === "credit_note") {
      const { invoiceId, lines, reason } = body;
      if (!invoiceId) {
        return NextResponse.json({ error: "invoiceId is required for a sales return" }, { status: 400 });
      }
      const result = await ReturnsService.createSalesReturn({
        invoiceId,
        lines: lines || [],
        reason: reason || "Customer sales return",
        actorName,
        idempotencyKey: req.headers.get("idempotency-key") || body.idempotencyKey || undefined,
      });
      return NextResponse.json({ success: true, ...result });
    }

    if (body.type === "purchase_return" || body.type === "debit_note") {
      const { vendorId, supplierInvoiceId, lines, reason } = body;
      if (!vendorId) {
        return NextResponse.json({ error: "vendorId is required for a purchase return" }, { status: 400 });
      }
      const result = await ReturnsService.createPurchaseReturn({
        vendorId,
        supplierInvoiceId: supplierInvoiceId || null,
        lines: lines || [],
        reason: reason || "Vendor purchase return",
        actorName,
        idempotencyKey: req.headers.get("idempotency-key") || body.idempotencyKey || undefined,
      });
      return NextResponse.json({ success: true, ...result });
    }

    return NextResponse.json(
      { error: "Invalid return type. Must be 'sales_return' or 'purchase_return'." },
      { status: 400 }
    );
  } catch (error: any) {
    // Validation/cap refusals are 4xx (pass3-05 D8), never 500.
    const status = error instanceof ReturnsError ? error.status
      : Number.isInteger(error?.status) && error.status >= 400 && error.status < 500 ? error.status : 500;
    return NextResponse.json(
      { error: error.message || "Failed to process return", ...(error?.code ? { code: error.code } : {}) },
      { status }
    );
  }
}
