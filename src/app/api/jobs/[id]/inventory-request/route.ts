export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission } from "@/lib/auth/erpActor";
import { prisma } from "@/lib/prisma";
import { isServiceProduct, skuFromItemLabel } from "@/lib/inventory/physicalStock";
import { withClientIdempotency } from "@/lib/idempotency";
import {
  assertJobBranchAccess,
  branchErrorResponse,
  branchScopeOrError,
} from "../../_branch";

// Client-supplied idempotency (app audit E1, 2026-12-08): the field app
// sends a stable Idempotency-Key per request line and re-sends the
// stored key when its offline queue drains — a replay returns the
// original result instead of filing the request twice.
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return withClientIdempotency(req, `POST /api/jobs/${id}/inventory-request`, null, () =>
    postInventoryRequest(req, context)
  );
}

async function postInventoryRequest(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const params = await context.params;
  const gate = await requireJobsPermission(req, "jobs.inventory_request");
  if (gate.error) return gate.error;
  // Multi-branch: requests only against own-branch jobs; the request
  // inherits the job's branch stamp.
  const branch = await branchScopeOrError(req, gate.actor);
  if (branch.error) return branch.error;
  const branchAccess = await assertJobBranchAccess(branch.scope, params.id);
  if (branchAccess.error) return branchAccess.error;
  try {
    const body = await req.json();
    const { technicianId, item, qtyRequested, productId } = body;
    // Verified mobile technician: file strictly as self
    const techId =
      (req.headers.get("authorization") || "").startsWith("Bearer ") && gate.actor.role === "technician"
        ? gate.actor.id
        : technicianId;
    if (!techId || !item || !String(item).trim()) {
      return NextResponse.json({ error: "technicianId and item are required" }, { status: 400 });
    }

    // Store/material requests open only once the job has started.
    const job = await prisma.job.findUnique({
      where: { id: params.id },
      select: { status: true },
    });
    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }
    if (!["InProgress", "Paused"].includes(job.status)) {
      return NextResponse.json(
        {
          error: `Materials can only be requested once the job is in progress. This job is '${job.status}'.`,
          code: "JOB_NOT_STARTED",
        },
        { status: 400 }
      );
    }

    // Only physical stock can be requested from the warehouse; services are added to the job instead.
    const label = String(item).trim();
    const sku = skuFromItemLabel(label);
    const product = productId
      ? await prisma.product.findUnique({ where: { id: String(productId) } })
      : sku
        ? await prisma.product.findUnique({ where: { sku } })
        : await prisma.product.findFirst({ where: { name: { equals: label, mode: "insensitive" } } });
    // A supplied productId that resolves to nothing is a client error —
    // it used to be stored raw on the request, leaving a dangling product
    // link the store queue could not fulfil against.
    if (productId && !product) {
      return NextResponse.json(
        { error: "The requested product was not found in warehouse inventory.", code: "PRODUCT_NOT_FOUND" },
        { status: 400 }
      );
    }
    if (product && isServiceProduct(product)) {
      return NextResponse.json(
        { error: `${product.name} is a service, not physical stock. Add it from Services instead.`, code: "NOT_PHYSICAL_STOCK" },
        { status: 400 }
      );
    }

    const numQty = parseFloat(String(qtyRequested));
    if (!Number.isFinite(numQty) || numQty <= 0) {
      return NextResponse.json(
        { error: "Quantity requested must be a positive number", code: "INVALID_QTY" },
        { status: 400 }
      );
    }

    const request = await prisma.inventoryRequest.create({
      data: {
        branchId: branchAccess.branchId,
        jobId: params.id,
        technicianId: techId,
        item,
        // Store the RESOLVED product (from id, SKU or exact name), never
        // the raw caller value.
        productId: product?.id || null,
        qtyRequested: numQty,
        qtyIssued: 0,
        status: "pending",
      },
    });

    return NextResponse.json(request, { status: 201 });
  } catch (err: any) {
    const branchError = branchErrorResponse(err);
    if (branchError) return branchError;
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
