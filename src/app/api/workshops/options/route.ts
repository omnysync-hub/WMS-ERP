export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, resolveJobsActor } from "@/lib/auth/erpActor";
import { workshopParticipantGate } from "@/lib/auth/workshopGate";
import { InventoryService } from "@/lib/services/InventoryService";
import {
  branchErrorResponse,
  branchScopeOrError,
  branchWhere,
} from "@/app/api/dashboards/_branchScope";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-actor-role, x-actor-name, x-actor-id, *",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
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
    const { scope, error: branchError } = await branchScopeOrError(req, resolved.actor);
    if (branchError) return branchError;
    // Staff pick-list is branch-scoped; products + customers are SHARED
    // company-wide (chosen default), so they carry no branch filter.
    const bw = branchWhere(scope);

    const [staff, products, customers] = await Promise.all([
      prisma.employee.findMany({
        where: {
          status: { equals: "Active", mode: "insensitive" },
          ...bw,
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

    return NextResponse.json({
      success: true,
      data: {
        staff,
        products: canViewCosts
          ? productsWithLedgerStock
          : productsWithLedgerStock.map(({ costPrice: _costPrice, ...rest }) => rest),
        customers: customers.map((c) => ({
          id: c.id,
          name: c.name,
          phone: c.phone,
          address: c.addressText,
        })),
      },
    });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("GET /api/workshops/options error:", err);
    return NextResponse.json({ error: err.message || "Failed to load options" }, { status: 500 });
  }
}
