export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { corsHeadersFor } from "@/lib/cors";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, resolveJobsActor } from "@/lib/auth/erpActor";
import { canSeeCustomerContactBulk, canSeeTechnicianPhone } from "@/lib/auth/exposure";
import { workshopParticipantGate } from "@/lib/auth/workshopGate";
import { InventoryService } from "@/lib/services/InventoryService";


export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(req) });
}

export async function GET(req: NextRequest) {
  try {
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const participantGate = await workshopParticipantGate(resolved.actor);
    if (participantGate) return participantGate;
    // Purchase costs stay masked unless the actor holds inventory.view_costs
    // (same masking policy as the rest of the ERP: storekeeper, technicians).
    const canViewCosts = actorHasPermission(resolved.actor, "inventory.view_costs");

    const [staff, products, customers] = await Promise.all([
      prisma.employee.findMany({
        where: {
          status: { equals: "Active", mode: "insensitive" },
        },
        select: {
          id: true,
          name: true,
          phone: true,
          designation: true,
          role: true,
          department: true,
        },
        orderBy: { name: "asc" },
      }),
      prisma.product.findMany({
        select: {
          id: true,
          sku: true,
          name: true,
          unit: true,
          stockQuantity: true,
          unitPrice: true,
          costPrice: true,
        },
        orderBy: { name: "asc" },
        take: 500,
      }),
      prisma.customer.findMany({
        select: {
          id: true,
          name: true,
          phone: true,
          addressText: true,
        },
        orderBy: { createdAt: "desc" },
        take: 300,
      }),
    ]);

    // Product stock in the pick-lists is LEDGER-DERIVED (FIX-ALL #1).
    const ledgerBalances = await InventoryService.ledgerBalances(prisma, products.map((p: any) => p.id));
    const productsWithLedgerStock = products.map((p: any) => ({
      ...p,
      counterStockQuantity: p.stockQuantity,
      stockQuantity: ledgerBalances.get(p.id) ?? 0,
    }));

    // H5: workshop pickers need names, not every staff/customer phone.
    const seeStaffPhone = canSeeTechnicianPhone(resolved.actor);
    const seeCustomerContact = canSeeCustomerContactBulk(resolved.actor);
    return NextResponse.json({
      success: true,
      data: {
        staff: seeStaffPhone ? staff : staff.map((s) => ({ ...s, phone: "" })),
        products: canViewCosts
          ? productsWithLedgerStock
          : productsWithLedgerStock.map(({ costPrice: _costPrice, ...rest }) => rest),
        customers: customers.map((c) => ({
          id: c.id,
          name: c.name,
          phone: seeCustomerContact ? c.phone : "",
          address: seeCustomerContact ? c.addressText : "",
        })),
      },
    });
  } catch (err: any) {
    console.error("GET /api/workshops/options error:", err);
    return NextResponse.json({ error: err.message || "Failed to load options" }, { status: 500 });
  }
}
