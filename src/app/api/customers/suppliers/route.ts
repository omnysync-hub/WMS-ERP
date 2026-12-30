export const dynamic = "force-dynamic";
import { apiErrorResponse } from "@/lib/apiError";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, requireAnyProcurementPermission } from "@/lib/auth/erpActor";

/**
 * Supplier 360 list (Customer 360 page, Suppliers tab — 2026-12-24).
 *
 * Gate mirrors the Procurement "Vendors" tab exactly
 * (procurement.vendor.manage | procurement.po.create | procurement.rfq.manage)
 * so widening Customer 360 to suppliers does not widen who can see supplier
 * master data. Money fields additionally need procurement.costs.view (same
 * cost-masking rule as /api/procurement?view=vendors), and bank details are
 * only returned to vendor-master managers.
 */
const SUPPLIER_VIEW_PERMS = [
  "procurement.vendor.manage",
  "procurement.po.create",
  "procurement.rfq.manage",
];

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function GET(req: NextRequest) {
  try {
    const gate = requireAnyProcurementPermission(req, SUPPLIER_VIEW_PERMS);
    if (gate.error) return gate.error;
    const canViewCosts = actorHasPermission(gate.actor, "procurement.costs.view");
    const canManageVendors = actorHasPermission(gate.actor, "procurement.vendor.manage");

    const { searchParams } = new URL(req.url);
    const search = (searchParams.get("search") || "").trim();
    const rawLimit = parseInt(searchParams.get("limit") || "500", 10);
    const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 500, 1), 1000);

    const where: any = search
      ? {
          OR: [
            { name: { contains: search, mode: "insensitive" } },
            { contactPerson: { contains: search, mode: "insensitive" } },
            { phone: { contains: search } },
            { email: { contains: search, mode: "insensitive" } },
            { vendorCode: { contains: search, mode: "insensitive" } },
            { category: { contains: search, mode: "insensitive" } },
          ],
        }
      : {};

    const vendors = await prisma.vendor.findMany({
      where,
      select: {
        id: true,
        vendorCode: true,
        name: true,
        contactPerson: true,
        phone: true,
        email: true,
        addressText: true,
        category: true,
        status: true,
        paymentTerms: true,
        paymentTermsDays: true,
        currency: true,
        createdAt: true,
        ...(canManageVendors
          ? { bankName: true, bankAccountTitle: true, bankAccountNumber: true }
          : {}),
        _count: { select: { purchaseOrders: true, supplierInvoices: true } },
      },
      orderBy: { name: "asc" },
      take: limit,
    });

    // AP ledger balance per supplier: credit (bills) - debit (payments),
    // same sign convention as SubLedgerService vendor entries.
    const balances = canViewCosts && vendors.length > 0
      ? await prisma.vendorLedgerEntry.groupBy({
          by: ["vendorId"],
          where: { vendorId: { in: vendors.map((v) => v.id) } },
          _sum: { debit: true, credit: true },
        })
      : [];
    const balanceByVendor = new Map(
      balances.map((b) => [
        b.vendorId,
        round2((b._sum.credit || 0) - (b._sum.debit || 0)),
      ])
    );

    return NextResponse.json({
      costsMasked: !canViewCosts,
      suppliers: vendors.map((v) => ({
        ...v,
        ledgerBalance: canViewCosts ? balanceByVendor.get(v.id) ?? 0 : null,
      })),
    });
  } catch (err: any) {
    return apiErrorResponse(err, "[api/suppliers]");
  }
}
