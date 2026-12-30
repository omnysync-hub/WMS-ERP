export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/apiError";
import { requireJobsPermission, actorHasPermission } from "@/lib/auth/erpActor";
import { canSeeCosts } from "@/lib/auth/exposure";
import { prisma } from "@/lib/prisma";
import { InventoryService } from "@/lib/services/InventoryService";
import { JobsService } from "@/lib/services/JobsService";
import { generateTransferNumber } from "@/lib/sequenceUtils";
import { withClientIdempotency, peekBodyAction } from "@/lib/idempotency";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AuditService } from "@/lib/services/AuditService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import type { Prisma } from "@prisma/client";

/**
 * Post the GL side of a stock count adjustment / workshop use valued at the product's cost price.
 * These are NOT job costs, so they go to 5040 Stock Adjustments & Workshop Consumption
 * (inventory_adjustment_expense), never to job COGS (5000).
 * Stock going out (shrinkage, workshop use): Dr inventory_adjustment_expense / Cr inventory asset.
 * Stock coming back in (count gain):        Dr inventory asset / Cr inventory_adjustment_expense.
 */
async function postStockValueChange(
  tx: Prisma.TransactionClient,
  params: {
    direction: "in" | "out";
    value: number;
    memo: string;
    refType: string;
    refId: string;
    postedBy: string;
    product?: { forDirectSale?: boolean | null } | null;
  }
) {
  const value = Math.round(params.value * 100) / 100;
  if (value <= 0) return;
  const adjAcc = await AccountMappingService.resolveAccount({ transactionType: "inventory_adjustment_expense", prismaClient: tx });
  const stockAcc = await InventoryService.stockAccountFor(tx, params.product, "inventory_cogs_asset");
  const [debitAcc, creditAcc] = params.direction === "out" ? [adjAcc, stockAcc] : [stockAcc, adjAcc];
  await AccountsPostingService.post({
    memo: params.memo,
    refType: params.refType,
    refId: params.refId,
    postedBy: params.postedBy,
    lines: [
      { accountId: debitAcc.id, debit: value, credit: 0 },
      { accountId: creditAcc.id, debit: 0, credit: value },
    ],
    tx,
  });
}

export async function GET(req: NextRequest) {
  const gate = await requireJobsPermission(req, [
    "inventory.view_stock",
    "inventory.storekeeper_queue",
    "jobs.issue_stock",
    "jobs.create_job",
    "jobs.view_directory",
    "projects.delivery_order",
    "projects.manage",
  ]);
  if (gate.error) return gate.error;
  // QA 2026-12-14 (P1): costPrice shipped to technician/creator/cashier/
  // call_center despite inventory.view_costs=false. Mask on every view
  // below (list, single, transfers, movements) unless the actor holds a
  // costs permission — same policy workshops/options already applied.
  const seeCosts = canSeeCosts(gate.actor);
  const maskCost = <T extends { costPrice?: unknown }>(row: T): T =>
    seeCosts ? row : { ...row, costPrice: null };
  try {
    const { searchParams } = new URL(req.url);
    const view = searchParams.get("view"); // "products", "requests", "returns", "purchasing", "pos"
    const productId = searchParams.get("productId");

    if (view === "requests") {
      // Select-whitelist (perf round 2): the only consumers — the inventory
      // page's Storekeeper Queue and the RealtimeRequestWatcher — read the
      // request scalars plus job.jobNumber and job.customer.name. The old
      // full include shipped the whole job row (incl. completionPhotos
      // base64, ~99% of the payload) and the whole customer row.
      const requests = await prisma.inventoryRequest.findMany({
        select: {
          id: true,
          jobId: true,
          technicianId: true,
          item: true,
          productId: true,
          qtyRequested: true,
          qtyIssued: true,
          status: true,
          createdAt: true,
          job: {
            select: {
              id: true,
              jobNumber: true,
              assignedTechnicianId: true,
              assignedTechnician: { select: { id: true, name: true } },
              assignments: {
                where: { status: { not: "Removed" } },
                select: { id: true },
                take: 1,
              },
              customer: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      });
      // InventoryRequest carries only a technicianId string (no relation),
      // so the Storekeeper Queue's technician column needs the name resolved
      // here — one batch lookup for the page of requests, attached additively
      // as `technician: { id, name }` (null when the employee is gone).
      const technicianIds = [...new Set(requests.map((r) => r.technicianId).filter(Boolean))];
      const technicians = technicianIds.length
        ? await prisma.employee.findMany({
            where: { id: { in: technicianIds } },
            select: { id: true, name: true },
          })
        : [];
      const nameById = new Map(technicians.map((t) => [t.id, t.name]));
      return NextResponse.json(
        requests.map((r) => {
          const { job, ...rest } = r;
          // Stock may only be issued to a job with a technician (the
          // fulfill gate enforces it server-side); the queue needs the same
          // fact up front to disable the Issue action and to name the
          // assignee in its confirmation dialog. Derived here from the
          // job's lead technician or any live JobAssignment — the raw
          // assignments array itself is not shipped.
          const hasAssignedTechnician =
            Boolean(job.assignedTechnicianId) || (job.assignments?.length ?? 0) > 0;
          return {
            ...rest,
            job: {
              id: job.id,
              jobNumber: job.jobNumber,
              customer: job.customer,
              assignedTechnicianId: job.assignedTechnicianId,
              assignedTechnicianName: job.assignedTechnician?.name ?? null,
              hasAssignedTechnician,
            },
            technician: nameById.has(r.technicianId)
              ? { id: r.technicianId, name: nameById.get(r.technicianId) }
              : null,
          };
        })
      );
    }

    if (view === "returns") {
      // Same select-whitelist treatment as requests: consumers (the
      // inventory page's returns tab) read the return scalars plus
      // job.jobNumber / job.customer.name — not the whole job + customer rows.
      const returns = await prisma.stockReturn.findMany({
        select: {
          id: true,
          jobId: true,
          technicianId: true,
          item: true,
          productId: true,
          qtyReturned: true,
          acknowledgedBy: true,
          acknowledgedAt: true,
          createdAt: true,
          job: {
            select: {
              id: true,
              jobNumber: true,
              customer: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      });
      // StockReturn has no status column and no technician relation, but the
      // returns tab renders both: derive `status` from the acknowledgement
      // (the tab's exact contract: "Pending" until acknowledged) and resolve
      // the technician name in one batch lookup, same as the requests view.
      const technicianIds = [...new Set(returns.map((r) => r.technicianId).filter(Boolean))];
      const technicians = technicianIds.length
        ? await prisma.employee.findMany({
            where: { id: { in: technicianIds } },
            select: { id: true, name: true },
          })
        : [];
      const nameById = new Map(technicians.map((t) => [t.id, t.name]));
      return NextResponse.json(
        returns.map((r) => ({
          ...r,
          status: r.acknowledgedAt ? "Acknowledged" : "Pending",
          technician: nameById.has(r.technicianId)
            ? { id: r.technicianId, name: nameById.get(r.technicianId) }
            : null,
        }))
      );
    }



    if (view === "equipment") {
      const assets = await prisma.asset.findMany({
        where: {
          category: { in: ["HVAC Gauges", "Hand Tools", "Vacuum Pump", "Equipment", "Recovery Unit", "Brazing Kit"] },
        },
        include: {
          assignments: {
            // Pass4-10 D7: employee phones only for tool-crib/cost roles;
            // salesman etc. get name/designation for custody display.
            include: { employee: { select: { id: true, name: true, phone: seeCosts || actorHasPermission(gate.actor, "inventory.tool_crib"), designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } },
            orderBy: { assignedAt: "desc" },
          },
        },
        orderBy: { createdAt: "desc" },
      });

      // No seeding on read: an empty equipment register is returned empty
      // (deep audit 2026-12-16 D-03). Real kit is added via Tool-Crib.

      return NextResponse.json(assets);
    }

    if (view === "transfers") {
      // Branch transfers with their receiving state (FIX-ALL #2): the
      // dispatch leg has always existed; this list is what the receiving
      // flow works from — open transfers first, newest first.
      const transfers = await prisma.stockTransfer.findMany({
        include: {
          product: { select: { id: true, name: true, sku: true, unit: true, costPrice: true } },
        },
        orderBy: [{ sentAt: "desc" }],
        take: 200,
      });
      const order = (s: string) => (s === "in_transit" ? 0 : s === "partially_received" ? 1 : 2);
      transfers.sort((a, b) => order(a.status) - order(b.status));
      return NextResponse.json(
        transfers.map((t) => ({ ...t, product: t.product ? maskCost(t.product) : t.product }))
      );
    }

    if (view === "movements") {
      const movements = await prisma.stockLedger.findMany({
        where: {
          refType: { in: ["branch_transfer", "stock_adjustment", "workshop_consumption"] },
        },
        include: { product: true },
        orderBy: { createdAt: "desc" },
        take: 60,
      });
      return NextResponse.json(
        movements.map((m) => ({ ...m, product: m.product ? maskCost(m.product) : m.product }))
      );
    }

    // Field-stock ("stock on job") derivation — LEDGER-EXACT (client batch
    // 2026-12-01, item C1). Before this fix the allocation was reconstructed
    // from InventoryRequest/StockReturn display rows: it summed qtyRequested
    // (not qtyIssued, so partial issues overstated), matched products by
    // fuzzy substring on the free-text `item` string (so one issue could be
    // counted toward several products, and an empty name/SKU matched every
    // request), and attributed EVERY return on a job to a product whenever
    // any return ledger existed for that job+product. The StockLedger is the
    // real record of what physically moved, so allocations are now summed
    // from it alone:
    //   issued(product, job)   = Σ StockLedger qty, direction "out",
    //                            refType "job_consumption", productId = product,
    //                            refId ∈ { jobId } ∪ { ids of the job's
    //                            inventory requests } (both fulfil paths key
    //                            the ledger row by request id; the direct
    //                            issue path may key it by job id)
    //   returned(product, job) = Σ StockLedger qty, direction "in",
    //                            refType "stock_return", productId = product,
    //                            refId = jobId (acknowledgeStockReturn keys
    //                            return rows by job id, and only acknowledged
    //                            returns ever write a ledger row)
    //   stockOnJob(product, job) = max(0, issued − returned), 3-dp rounded
    //                            (quantities may be decimal since 2026-11-30)
    // Warehouse stock (FIX-ALL #1, 2026-12-01): the StockLedger is the
    // SOURCE OF TRUTH. The `stockQuantity` this API returns is the
    // LEDGER-DERIVED quantity (Σ in − Σ out over ALL ledger rows), because
    // every decision-grade reader (warehouse stock, low-stock, the
    // inventory page) reads this field. Product.stockQuantity remains a
    // counter that every stock mutation (GRN, consume, return ack, POS,
    // adjustment, transfer, workshop, opening/add-stock) keeps updating in
    // the SAME transaction as its ledger row; it is returned separately as
    // `counterStockQuantity`, and `stockVariance` (counter − ledger) is
    // surfaced on every row so drift is visible instead of hidden.
    const activeJobs = await prisma.job.findMany({
      where: {
        status: {
          notIn: ["Finalized", "Verified"],
        },
      },
      select: {
        id: true,
        jobNumber: true,
        status: true,
        customer: { select: { name: true } },
        assignedTechnician: { select: { id: true, name: true } },
        inventoryRequests: {
          select: { id: true },
        },
      },
    });

    const [consumptionLedgers, returnLedgers, ledgerBalances] = await Promise.all([
      prisma.stockLedger.findMany({
        where: { refType: "job_consumption", direction: "out" },
        select: { productId: true, qty: true, refId: true },
      }),
      prisma.stockLedger.findMany({
        where: { refType: "stock_return", direction: "in" },
        select: { productId: true, qty: true, refId: true },
      }),
      prisma.stockLedger.groupBy({
        by: ["productId", "direction"],
        _sum: { qty: true },
      }),
    ]);

    const ledgerBalanceByProduct = new Map<string, number>();
    for (const row of ledgerBalances) {
      const signed = (Number(row._sum.qty) || 0) * (row.direction === "out" ? -1 : 1);
      ledgerBalanceByProduct.set(
        row.productId,
        Math.round(((ledgerBalanceByProduct.get(row.productId) || 0) + signed) * 1000) / 1000
      );
    }
    const ledgerFieldsFor = (product: any) => {
      const ledgerStockQuantity = ledgerBalanceByProduct.get(product.id) ?? 0;
      const counterStockQuantity = Number(product.stockQuantity) || 0;
      return {
        // Decision-grade warehouse stock = ledger-derived (FIX-ALL #1).
        stockQuantity: ledgerStockQuantity,
        counterStockQuantity,
        ledgerStockQuantity,
        stockVariance:
          Math.round((counterStockQuantity - ledgerStockQuantity) * 1000) / 1000,
      };
    };

    // requestId -> jobId, for consumption rows keyed by request id
    const jobIdByRequestId = new Map<string, string>();
    for (const job of activeJobs) {
      for (const req of job.inventoryRequests) jobIdByRequestId.set(req.id, job.id);
    }
    const activeJobIds = new Set(activeJobs.map((j: any) => j.id));
    // `${productId}|${jobId}` -> net qty moved
    const movedByProductJob = new Map<string, number>();
    const addMoved = (productId: string, jobId: string, delta: number) => {
      const key = `${productId}|${jobId}`;
      movedByProductJob.set(key, (movedByProductJob.get(key) || 0) + delta);
    };
    for (const cl of consumptionLedgers) {
      if (!cl.refId) continue;
      const jobId = activeJobIds.has(cl.refId) ? cl.refId : jobIdByRequestId.get(cl.refId);
      if (jobId) addMoved(cl.productId, jobId, Number(cl.qty) || 0);
    }
    for (const rl of returnLedgers) {
      if (!rl.refId || !activeJobIds.has(rl.refId)) continue;
      addMoved(rl.productId, rl.refId, -(Number(rl.qty) || 0));
    }

    const calculateAllocations = (product: any) => {
      const allocations: Array<{
        jobId: string;
        jobNumber: string;
        customerName: string;
        technicianName: string;
        jobStatus: string;
        quantity: number;
      }> = [];

      for (const job of activeJobs) {
        const netOnJob =
          Math.round((movedByProductJob.get(`${product.id}|${job.id}`) || 0) * 1000) / 1000;
        if (netOnJob > 0) {
          allocations.push({
            jobId: job.id,
            jobNumber: job.jobNumber,
            customerName: job.customer?.name || "Unassigned Customer",
            technicianName: job.assignedTechnician?.name || "Field Technician",
            jobStatus: job.status,
            quantity: netOnJob,
          });
        }
      }

      return allocations;
    };

    if (productId) {
      // Return single product with its full movement timeline and field allocations
      const product = await prisma.product.findUnique({
        where: { id: productId },
        include: {
          stockEntries: {
            orderBy: { createdAt: "desc" },
          },
        },
      });
      if (!product) {
        return NextResponse.json({ error: "Product not found" }, { status: 404 });
      }

      const allocations = calculateAllocations(product);
      const stockOnJob = allocations.reduce((sum, a) => sum + a.quantity, 0);

      return NextResponse.json({
        ...maskCost(product),
        ...ledgerFieldsFor(product),
        stockOnJob,
        totalStock: (ledgerBalanceByProduct.get(product.id) ?? 0) + stockOnJob,
        jobAllocations: allocations,
      });
    }

    // Default: products list with low-stock alerts, warehouse stock, and stock on jobs
    const products = await prisma.product.findMany({
      orderBy: { name: "asc" },
    });

    // No sample services are seeded: the product list contains only the client's own items.

    const enrichedProducts = products.map((p) => {
      const isService =
        (p.sku && (p.sku.startsWith("SRV-") || p.sku.startsWith("SVC-"))) ||
        ["service", "visit", "job", "hr", "hour"].includes((p.unit || "").toLowerCase());

      const allocations = isService ? [] : calculateAllocations(p);
      const stockOnJob = allocations.reduce((sum, a) => sum + a.quantity, 0);

      return {
        ...maskCost(p),
        ...ledgerFieldsFor(p),
        isService,
        stockOnJob,
        totalStock: isService ? 0 : (ledgerBalanceByProduct.get(p.id) ?? 0) + stockOnJob,
        jobAllocations: allocations,
      };
    });

    return NextResponse.json(enrichedProducts);
  } catch (err: any) {
    return apiErrorResponse(err, "GET /api/inventory");
  }
}

/** Server-side permission per inventory action (any one of the listed keys). */
const INVENTORY_ACTION_PERMISSIONS: Record<string, string[]> = {
  acknowledge_return: ["jobs.stock_return", "inventory.storekeeper_queue"],
  fulfill_request: ["inventory.storekeeper_queue", "jobs.issue_stock"],
  reject_request: ["inventory.storekeeper_queue", "jobs.issue_stock"],
  add_stock: ["inventory.restock"],
  set_opening_stock: ["inventory.opening_stock"],
  create_product: ["inventory.restock", "inventory.stock_units"],
  update_product: ["inventory.restock", "inventory.stock_units"],
  branch_transfer: ["inventory.branch_transfers"],
  receive_transfer: ["inventory.branch_transfers"],
  stock_adjustment: ["inventory.adjustments"],
  workshop_consumption: ["inventory.workshop_consumption"],
  checkout_equipment: ["inventory.tool_crib"],
  return_equipment: ["inventory.tool_crib"],
};

// Client-supplied idempotency (FIX-ALL #7): the stock-moving actions
// honour an Idempotency-Key header — a replay returns the original result
// instead of moving stock twice.
const IDEMPOTENT_INVENTORY_ACTIONS = new Set(["fulfill_request", "branch_transfer", "receive_transfer", "stock_adjustment", "add_stock", "set_opening_stock", "workshop_consumption", "acknowledge_return"]);

export async function POST(req: NextRequest) {
  const action = await peekBodyAction(req);
  if (action && IDEMPOTENT_INVENTORY_ACTIONS.has(action)) {
    return withClientIdempotency(req, `POST /api/inventory:${action}`, null, () => postInventory(req));
  }
  return postInventory(req);
}

async function postInventory(req: NextRequest) {
  try {
    let body: any;
    try { body = await req.json(); } catch {
      return NextResponse.json({ error: "Request body must be valid JSON.", code: "INVALID_JSON" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Request body must be a JSON object with an action.", code: "INVALID_JSON" }, { status: 400 });
    }
    const { action, ...payload } = body;

    const required = INVENTORY_ACTION_PERMISSIONS[String(action)];
    if (!required) return NextResponse.json({ error: `Unknown inventory action: ${action}` }, { status: 400 });
    const actionGate = await requireJobsPermission(req, required);
    if (actionGate.error) return actionGate.error;

    switch (action) {
      case "acknowledge_return": {
        const gate = await requireJobsPermission(req, ["jobs.stock_return", "inventory.storekeeper_queue"]);
        if (gate.error) return gate.error;
        const result = await InventoryService.acknowledgeStockReturn(
          payload.stockReturnId,
          payload.storeKeeperName || gate.actor.name || "Storekeeper",
          { productId: payload.productId || null }
        );
        return NextResponse.json(result);
      }

      case "reject_request": {
        // Storekeeper approve/reject decision for job material requests
        // (module 08 / G5): issue used to be the only decision, so a
        // request that would not be issued sat pending forever and
        // stranded once the job completed (issue requires InProgress/
        // Paused). Reject closes a pending request — or the unissued
        // remainder of a partially issued one — with a mandatory note.
        // No decision columns exist (no schema change in this wave), so
        // the note/decider are recorded in the job status history, which
        // is also the audit trail; the queue reads status "rejected".
        const { requestId, note } = payload;
        if (!requestId || typeof requestId !== "string") {
          return NextResponse.json({ error: "requestId is required." }, { status: 400 });
        }
        const reason = String(note || payload.reason || "").trim();
        if (!reason) {
          return NextResponse.json(
            { error: "A rejection note is required so the technician knows why the material was not issued." },
            { status: 400 }
          );
        }
        const rejected = await prisma.$transaction(async (tx) => {
          const existing = await tx.inventoryRequest.findUnique({ where: { id: requestId } });
          if (!existing) throw new Error(`Inventory request '${requestId}' not found.`);
          if (existing.status === "rejected") return existing; // idempotent replay
          if (existing.status !== "pending" && existing.status !== "partially_issued") {
            throw new Error(
              `Inventory request cannot be rejected from status '${existing.status}'.`
            );
          }
          const claimed = await tx.inventoryRequest.updateMany({
            where: { id: requestId, status: existing.status, qtyIssued: existing.qtyIssued },
            data: { status: "rejected" },
          });
          if (claimed.count === 0) {
            throw new Error("Inventory request changed state before it could be rejected. Refresh and retry.");
          }
          const job = await tx.job.findUnique({
            where: { id: existing.jobId },
            select: { status: true, jobNumber: true },
          });
          await tx.jobStatusHistory.create({
            data: {
              jobId: existing.jobId,
              fromStatus: job?.status || "unknown",
              toStatus: job?.status || "unknown",
              changedBy: actionGate.actor.name || "Storekeeper",
              metaJson: JSON.stringify({
                action: "inventory_request_rejected",
                requestId,
                item: existing.item,
                qtyRequested: existing.qtyRequested,
                qtyIssued: existing.qtyIssued,
                note: reason,
              }),
            },
          });
          return tx.inventoryRequest.findUnique({ where: { id: requestId } });
        });
        return NextResponse.json({ success: true, request: rejected });
      }

      case "fulfill_request": {
        const { requestId, productId, quantity } = payload;
        const qty = Number(quantity);

        // Validate EVERYTHING before any stock or GL mutation. Previously the
        // stock consume ran first and a bad requestId only failed afterwards at
        // the request update — leaving stock decremented and a COGS journal
        // posted for a request that does not exist.
        if (!requestId || typeof requestId !== "string") {
          return NextResponse.json({ error: "requestId is required." }, { status: 400 });
        }
        if (!productId || typeof productId !== "string") {
          return NextResponse.json({ error: "productId is required." }, { status: 400 });
        }
        if (!Number.isFinite(qty) || qty <= 0) {
          return NextResponse.json({ error: "quantity must be a positive number." }, { status: 400 });
        }
        const existingRequest = await prisma.inventoryRequest.findUnique({
          where: { id: requestId },
        });
        if (!existingRequest) {
          return NextResponse.json(
            { error: `Inventory request '${requestId}' not found.` },
            { status: 400 }
          );
        }
        if (existingRequest.status === "issued") {
          return NextResponse.json(
            { error: "This inventory request has already been fulfilled." },
            { status: 400 }
          );
        }
        if (existingRequest.status === "rejected") {
          return NextResponse.json(
            { error: "This inventory request was rejected and cannot be fulfilled." },
            { status: 400 }
          );
        }
        if (existingRequest.status !== "pending" && existingRequest.status !== "partially_issued") {
          return NextResponse.json(
            { error: `Inventory request cannot be fulfilled from status '${existingRequest.status}'.` },
            { status: 400 }
          );
        }
        // The product being issued must be the product the request names.
        // The queue row, its confirmation dialog and this deduction all key
        // off the request's own productId — a client that re-derives the
        // product from the display string (or guesses) is rejected here
        // instead of silently deducting a different item.
        if (existingRequest.productId && existingRequest.productId !== productId) {
          return NextResponse.json(
            {
              error: "The selected product does not match the product on this inventory request. Refresh the queue and retry.",
              code: "REQUEST_PRODUCT_MISMATCH",
            },
            { status: 400 }
          );
        }
        // Never issue more than the request still needs.
        const remainingQty =
          Math.round((Number(existingRequest.qtyRequested) - Number(existingRequest.qtyIssued)) * 1000) / 1000;
        if (qty > remainingQty) {
          return NextResponse.json(
            {
              error: `Only ${remainingQty} unit(s) remain on this request (${existingRequest.qtyIssued} of ${existingRequest.qtyRequested} already issued).`,
              code: "REQUEST_QTY_EXCEEDS_REMAINING",
            },
            { status: 400 }
          );
        }
        const productCheck = await prisma.product.findUnique({ where: { id: productId } });
        if (!productCheck) {
          return NextResponse.json({ error: "Product not found" }, { status: 400 });
        }

        // Consume + COGS posting + request status + job line item commit or
        // roll back together in a single transaction.
        let txResult: { invReq: any; product: any; createdJobItem: any; stockLedger: any; linkedJobItem: any };
        try {
          txResult = await prisma.$transaction(
            async (tx) => {
              // Assignment gate, inside the transaction before any stock
              // moves: stock is never issued to a job with no technician —
              // neither a lead assignedTechnicianId nor a live JobAssignment.
              const jobForGate = await tx.job.findUnique({
                where: { id: existingRequest.jobId },
                select: {
                  status: true,
                  finalizedAt: true,
                  assignedTechnicianId: true,
                  assignments: {
                    where: { status: { not: "Removed" } },
                    select: { id: true },
                    take: 1,
                  },
                },
              });
              if (!jobForGate?.assignedTechnicianId && !(jobForGate?.assignments.length)) {
                const gateError: any = new Error(
                  "Assign a technician before issuing stock to this job"
                );
                gateError.code = "JOB_NOT_ASSIGNED";
                throw gateError;
              }
              // Job-status gate (same rule as JobsService.issueInventory):
              // stock only moves while the work is live — never into a
              // Created / Cancelled / Finalized job.
              if (jobForGate.finalizedAt || !["InProgress", "Paused"].includes(jobForGate.status)) {
                const statusError: any = new Error(
                  `Stock cannot be issued to a job in status '${jobForGate.status}'. The job must be in progress.`
                );
                statusError.code = "JOB_NOT_IN_PROGRESS";
                throw statusError;
              }

              // Claim the request first (status-guarded) so a concurrent fulfill
              // of the same request cannot double-issue stock.
              // Guarded on qtyIssued too (audit D1 proven race): concurrent
              // partial fulfils cannot both pass; loser matches 0 rows.
              const claimed = await tx.inventoryRequest.updateMany({
                where: { id: requestId, status: { in: ["pending", "partially_issued"] }, qtyIssued: existingRequest.qtyIssued },
                data: { status: "issued" },
              });
              if (claimed.count === 0) {
                throw new Error(
                  "Inventory request changed state before it could be fulfilled. Refresh and retry."
                );
              }

              const stockLedger = await InventoryService.consumeStock(
                productId,
                qty,
                "job_consumption",
                requestId,
                `Fulfilled tech request`,
                tx
              );

              // Record how much has now been issued and settle the status:
              // fully covered -> issued, otherwise it stays partially_issued
              // with an accurate qtyIssued (previously qtyIssued was never
              // updated on this path, so a partial issue looked untouched).
              const newQtyIssued =
                Math.round((Number(existingRequest.qtyIssued) + qty) * 1000) / 1000;
              await tx.inventoryRequest.update({
                where: { id: requestId },
                data: {
                  qtyIssued: newQtyIssued,
                  status:
                    newQtyIssued >= Number(existingRequest.qtyRequested)
                      ? "issued"
                      : "partially_issued",
                },
              });

              const updatedReq = await tx.inventoryRequest.findUnique({
                where: { id: requestId },
                include: { job: true },
              });

              // Attach the issued physical inventory item to the job's line
              // items — WITHOUT duplicating a planned line (DEFECT-A1): when
              // the job already carries a planned line for this product (job
              // created with a product-linked item, which is also where this
              // request came from), the issue links to it and no second
              // billable line is created. Only when no planned line exists
              // (technician-request flow) does the issue create the line,
              // exactly as before.
              const prod = await tx.product.findUnique({ where: { id: productId } });
              let jobItem = null;
              let linkedJobItem: { id: string; previousDescription: string } | null = null;
              if (prod && updatedReq?.jobId) {
                const link = await JobsService.linkIssueToPlannedLine(
                  tx,
                  updatedReq.jobId,
                  prod,
                  updatedReq.item
                );
                if (link) {
                  jobItem = await tx.jobItem.findUnique({ where: { id: link.line.id } });
                  linkedJobItem = {
                    id: link.line.id,
                    previousDescription: link.previousDescription,
                  };
                } else {
                  jobItem = await tx.jobItem.create({
                    data: {
                      jobId: updatedReq.jobId,
                      description: `${prod.name}${prod.sku ? ` - ${prod.sku}` : ""} - Issued by Storekeeper`,
                      quantityPlanned: qty,
                      quantityActual: qty,
                      unitRate: prod.unitPrice,
                    },
                  });
                }
              }

              return { invReq: updatedReq, product: prod, createdJobItem: jobItem, stockLedger, linkedJobItem };
            },
            { maxWait: 10000, timeout: 30000 }
          );
        } catch (txError: any) {
          if (txError?.code === "JOB_NOT_ASSIGNED") {
            return NextResponse.json(
              { error: txError.message, code: "JOB_NOT_ASSIGNED" },
              { status: 400 }
            );
          }
          throw txError;
        }
        const { invReq, product, createdJobItem, linkedJobItem } = txResult;

        // The COGS journal consumeStock posted against this issue's ledger
        // row (absent when the issued stock had zero cost). Its id is recorded
        // in the rollback snapshot so an audit rollback can reverse exactly
        // this entry instead of hunting for it — or guessing — later.
        const cogsJournal = txResult.stockLedger
          ? await prisma.journalEntry.findFirst({
              where: { refType: "inventory_cogs", refId: txResult.stockLedger.id },
              select: { id: true },
            })
          : null;

        await AuditService.recordCrudAction({
          actorName: payload.storeKeeperName || "Storekeeper",
          actorRole: "storekeeper",
          entityType: "InventoryRequest",
          entityId: requestId,
          entityNumber: invReq?.job?.jobNumber || `REQ-${requestId.slice(0, 8)}`,
          actionType: "INVENTORY",
          description: `Storekeeper issued ${qty}x ${product?.name || "item"} for Job #${invReq?.job?.jobNumber || ""}`,
          // Rollback snapshot: everything the exact inverse needs — the
          // request's pre/post qtyIssued and status, the product and quantity
          // THIS fulfil moved, and the ids of the rows it created (job item,
          // stock-ledger OUT row, COGS journal).
          stateBefore: {
            status: existingRequest.status,
            qtyIssued: Number(existingRequest.qtyIssued) || 0,
            productId,
            quantity: qty,
            // DEFECT-A1: a linked issue created no line — the rollback
            // inverse restores this recorded pre-issue description instead
            // of deleting anything.
            ...(linkedJobItem
              ? { jobItemDescription: linkedJobItem.previousDescription }
              : {}),
          },
          stateAfter: {
            status: invReq?.status || "issued",
            qtyIssued: Number(invReq?.qtyIssued) || 0,
            productId,
            quantity: qty,
            jobItemId: linkedJobItem ? undefined : createdJobItem?.id,
            ...(linkedJobItem
              ? { linkedJobItemId: linkedJobItem.id, jobItemDescription: createdJobItem?.description }
              : {}),
            stockLedgerId: txResult.stockLedger?.id || null,
            journalEntryId: cogsJournal?.id || null,
          },
          canRollback: true,
        });

        return NextResponse.json({ success: true, request: invReq });
      }



      case "add_stock": {
        const { productId, quantity, unitCost, notes, source, paidFromAccountCode } = payload;
        if (!productId || typeof productId !== "string") return NextResponse.json({ error: "productId is required." }, { status: 400 });
        if ((notes !== undefined && typeof notes !== "string") || (source !== undefined && typeof source !== "string")) return NextResponse.json({ error: "Notes/source must be text." }, { status: 400 });
        if (!String(notes || source || "").trim()) return NextResponse.json({ error: "Direct stock-in needs a reason/source note (purchase document reference)." }, { status: 400 });
        if (typeof quantity === "boolean" || !Number.isFinite(Number(quantity)) || Number(quantity) <= 0) return NextResponse.json({ error: "Quantity must be a positive number." }, { status: 400 });
        if (unitCost !== undefined && (typeof unitCost === "boolean" || !Number.isFinite(Number(unitCost)) || Number(unitCost) < 0)) return NextResponse.json({ error: "Unit cost must be a number of 0 or more." }, { status: 400 });
        {
          const prod = await prisma.product.findUnique({ where: { id: productId }, select: { costPrice: true } });
          if (!prod) return NextResponse.json({ error: "Product not found." }, { status: 404 });
          const currentCost = Number(prod.costPrice) || 0;
          const suppliedCost = unitCost !== undefined && Number(unitCost) > 0 ? Number(unitCost) : null;
          const privileged = canSeeCosts(actionGate.actor) || actorHasPermission(actionGate.actor, "pos.approve");
          // Pass4-10 D1 (P1): the 50k gate valued at the CLIENT unitCost,
          // so 600 @ 0.01 on a cost-100 product sailed through and
          // destroyed the moving-average cost (100 -> 2.45). Value the
          // gate at max(supplied, current cost), and a non-privileged
          // actor may not move the average with a unit cost outside
          // 0.5x-2x of current cost at all — that needs a Manager/Head
          // or a GRN against a PO (real purchase price evidence).
          if (!privileged && suppliedCost !== null && currentCost > 0 &&
              (suppliedCost < currentCost * 0.5 || suppliedCost > currentCost * 2)) {
            return NextResponse.json({ error: `Unit cost PKR ${suppliedCost} is far from the current cost PKR ${currentCost}. A Manager/Head of Accounts must record this stock-in, or receive it via GRN against a purchase order.` }, { status: 403 });
          }
          const value = Number(quantity) * Math.max(suppliedCost ?? 0, currentCost);
          if (value > 50000 && !privileged) {
            return NextResponse.json({ error: `Direct stock-in of PKR ${Math.round(value).toLocaleString()} needs a Manager/Head of Accounts (above PKR 50,000). Use a GRN against a purchase order instead.` }, { status: 403 });
          }
        }
        const result = await InventoryService.addStock({
          productId,
          quantity: Number(quantity),
          unitCost: unitCost !== undefined ? Number(unitCost) : undefined,
          notes,
          source,
          paidFromAccountCode: paidFromAccountCode || null,
        });
        return NextResponse.json(result, { status: 200 });
      }

      case "set_opening_stock": {
        const { productId, quantity, unitCost, notes, openingDate } = payload;
        if (typeof quantity === "boolean" || !Number.isFinite(Number(quantity)) || Number(quantity) <= 0) return NextResponse.json({ error: "Opening stock quantity must be a positive number." }, { status: 400 });
        if (unitCost !== undefined && (typeof unitCost === "boolean" || !Number.isFinite(Number(unitCost)) || Number(unitCost) < 0)) return NextResponse.json({ error: "Unit cost must be a number of 0 or more." }, { status: 400 });
        const result = await InventoryService.setOpeningStock({
          productId,
          quantity: Number(quantity),
          unitCost: unitCost === undefined ? undefined : Number(unitCost),
          notes,
          openingDate,
        });
        return NextResponse.json(result, { status: 200 });
      }

      case "create_product": {
        // Pass5 fix-C: product master creation is a store function. The
        // accountant holds inventory.restock/stock_units for stock-value
        // work, but must not create products (purchasing/auditor already
        // 403); role-keyed like the accountant Accounts exclusions.
        if (actionGate.actor.role === "accountant") {
          return NextResponse.json(
            { error: "Forbidden: the accountant role cannot create products. Ask the storekeeper or warehouse head to add the item.", code: "PERMISSION_DENIED" },
            { status: 403 }
          );
        }
        // QA 2026-12-14 (P3): an invalid payload reached Prisma and
        // returned 500. Validate the required fields up front.
        const sku = typeof payload.sku === "string" ? payload.sku.trim() : "";
        const name = typeof payload.name === "string" ? payload.name.trim() : "";
        if (!sku || !name) {
          return NextResponse.json(
            { error: "Product SKU and name are required." },
            { status: 400 }
          );
        }
        for (const field of ["unitPrice", "costPrice", "stockQuantity", "reorderLevel"] as const) {
          if (payload[field] !== undefined && (typeof payload[field] === "boolean" || !Number.isFinite(Number(payload[field])) || Number(payload[field]) < 0)) {
            return NextResponse.json(
              { error: `${field} must be a number of 0 or more.` },
              { status: 400 }
            );
          }
        }
        // Initial stock on create is opening stock (button sweep I-5):
        // it must not bypass inventory.opening_stock via create_product.
        if ((Number(payload.stockQuantity) || 0) > 0 && !actorHasPermission(actionGate.actor, "inventory.opening_stock")) {
          return NextResponse.json(
            { error: "Forbidden: initial opening stock requires inventory.opening_stock. Create the item with zero stock, or ask an opening-stock holder to record it.", code: "PERMISSION_DENIED" },
            { status: 403 }
          );
        }
        const existingSku = await prisma.product.findUnique({ where: { sku }, select: { id: true } });
        if (existingSku) {
          return NextResponse.json(
            { error: `Product with SKU '${sku}' already exists.` },
            { status: 409 }
          );
        }
        const isService =
          payload.itemType === "service" ||
          (payload.sku && (payload.sku.startsWith("SRV-") || payload.sku.startsWith("SVC-"))) ||
          ["service", "visit", "job", "hr", "hour"].includes((payload.unit || "").toLowerCase());

        const product = await InventoryService.createProduct({
          sku,
          name,
          unit: payload.unit || (isService ? "service" : "unit"),
          unitPrice: Number(payload.unitPrice) || 0,
          costPrice: Number(payload.costPrice) || 0,
          stockQuantity: isService ? 0 : Number(payload.stockQuantity) || 0,
          reorderLevel: isService ? 0 : payload.reorderLevel !== undefined ? Number(payload.reorderLevel) : 5,
          notes: payload.notes || (isService ? "Predefined billable service" : "Inventory product setup"),
          forDirectSale: !isService && Boolean(payload.forDirectSale),
        });
        return NextResponse.json(product, { status: 201 });
      }

      case "update_product": {
        const { id, unitPrice, costPrice, name, unit, forDirectSale } = payload;
        if (!id || typeof id !== "string") {
          return NextResponse.json({ error: "Product id is required." }, { status: 400 });
        }
        for (const [field, value] of [["unitPrice", unitPrice], ["costPrice", costPrice]] as const) {
          if (value !== undefined && (typeof value === "boolean" || !Number.isFinite(Number(value)) || Number(value) < 0)) {
            return NextResponse.json(
              { error: `${field} must be a number of 0 or more.` },
              { status: 400 }
            );
          }
        }
        const current = await prisma.product.findUnique({ where: { id } });
        if (!current) {
          return NextResponse.json({ error: "Product not found" }, { status: 404 });
        }
        // "Stock on hand" is decided on the LEDGER (FIX-ALL #1); the
        // counter is checked too, so a drift in EITHER record blocks these
        // edits rather than being masked by the other.
        const ledgerOnHand = await InventoryService.ledgerBalance(prisma, id);
        const stockOnHand = Math.max(Math.abs(ledgerOnHand), Math.abs(Number(current.stockQuantity) || 0));
        // Stock value sits in 1200 or 1210 depending on this flag, so it can only flip while no stock is on hand.
        if (forDirectSale !== undefined && Boolean(forDirectSale) !== current.forDirectSale && stockOnHand > 1e-9) {
          return NextResponse.json(
            { error: "Direct-sale flag can only be changed when the product has no stock on hand (its value would sit in the wrong inventory account)." },
            { status: 400 }
          );
        }
        // Cost changes with stock on hand would make the GL inventory value drift from qty x cost.
        if (costPrice !== undefined && Math.abs(Number(costPrice) - current.costPrice) > 1e-9 && stockOnHand > 1e-9) {
          return NextResponse.json(
            { error: "Cost price is a moving average of purchases and cannot be edited while stock is on hand. Use a stock adjustment instead." },
            { status: 400 }
          );
        }
        // Unit changes with stock on hand silently re-denominate every
        // quantity the ledger already recorded (10 pcs become 10 kg).
        if (unit !== undefined && String(unit).trim() !== current.unit && stockOnHand > 1e-9) {
          return NextResponse.json(
            { error: "Unit can only be changed when the product has no stock on hand (existing stock and ledger history are denominated in the current unit)." },
            { status: 400 }
          );
        }
        const updated = await prisma.product.update({
          where: { id },
          data: {
            ...(name && { name }),
            ...(unit && { unit }),
            ...(unitPrice !== undefined && { unitPrice: Number(unitPrice) }),
            ...(costPrice !== undefined && { costPrice: Number(costPrice) }),
            ...(forDirectSale !== undefined && { forDirectSale: Boolean(forDirectSale) }),
          },
        });
        return NextResponse.json(updated, { status: 200 });
      }

      case "branch_transfer": {
        const { productId, quantity, fromBranch, toBranch, challanNumber, notes } = payload;
        const qtyNum = Number(quantity);
        if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
          return NextResponse.json({ error: "Transfer quantity must be greater than zero." }, { status: 400 });
        }
        if (String(fromBranch || "Central Warehouse").trim().toLowerCase() === String(toBranch || "Branch Depot").trim().toLowerCase()) {
          return NextResponse.json({ error: "Transfer source and destination branches must differ." }, { status: 400 });
        }

        const result = await prisma.$transaction(async (tx) => {
          const product = await tx.product.findUnique({ where: { id: productId } });
          if (!product) throw new Error("Product not found");

          // Resolve accounts first: if the GL entry cannot be posted, no stock is moved.
          const transferVal = Math.round(qtyNum * (product.costPrice || 0) * 100) / 100;
          const invAssetAcc = await InventoryService.stockAccountFor(tx, product, "inventory_cogs_asset"); // 1200 or 1210
          const transitAcc = await AccountMappingService.resolveAccount({
            transactionType: "inventory_in_transit",
            prismaClient: tx,
          });
          if (invAssetAcc.id === transitAcc.id) {
            throw new Error("Stock-in-transit account must differ from the stock account. Fix it in Accounts > Account Mapping.");
          }

          // Availability decided on the LEDGER balance under a row lock
          // (FIX-ALL #1); the counter is decremented in the same tx.
          await InventoryService.claimStockOut(tx, productId, qtyNum, "branch transfer");

          // The transfer record the RECEIVING leg works against (FIX-ALL
          // #2): until it is received, the units sit in the in-transit
          // account and out of warehouse stock — nothing credits the
          // destination before an actual receipt is confirmed.
          const transferNumber = await generateTransferNumber(tx);
          const transfer = await tx.stockTransfer.create({
            data: {
              transferNumber,
              productId,
              quantitySent: qtyNum,
              fromBranch: fromBranch || "Central Warehouse",
              toBranch: toBranch || "Branch Depot",
              challanNumber: challanNumber || null,
              status: "in_transit",
              sentBy: actionGate.actor.name || "Storekeeper",
              notes: notes || null,
            },
          });

          const ledger = await tx.stockLedger.create({
            data: {
              productId,
              qty: qtyNum,
              direction: "out",
              refType: "branch_transfer",
              refId: transfer.id,
              notes: `[Transfer ${transferNumber}: ${fromBranch || "Central Warehouse"} ➔ ${toBranch || "Branch Depot"}] Challan #${challanNumber || transferNumber}: ${notes || ""}`.trim(),
            },
          });
          await tx.stockTransfer.update({
            where: { id: transfer.id },
            data: { dispatchLedgerId: ledger.id },
          });

          // Dr Stock in Transit / Cr Inventory (1200 or 1210). Failure rolls back the stock move.
          if (transferVal > 0) {
            await AccountsPostingService.post({
              memo: `Branch Stock Transfer ${transferNumber}: ${product.name} (${qtyNum} units) [${fromBranch || "Central"} -> ${toBranch || "Branch"}]`,
              refType: "branch_transfer",
              refId: transfer.id,
              lines: [
                { accountId: transitAcc.id, debit: transferVal, credit: 0 },
                { accountId: invAssetAcc.id, debit: 0, credit: transferVal },
              ],
              tx,
            });
          }

          return { ledger, transfer };
        }, { maxWait: 10000, timeout: 30000 });

        return NextResponse.json({ success: true, ledger: result.ledger, transfer: result.transfer });
      }

      case "receive_transfer": {
        // Receiving leg of a branch transfer (FIX-ALL #2). Confirms the
        // ACTUAL quantity that arrived: only now is the destination stock
        // credited (counter + ledger IN) and the in-transit GL relieved,
        // valued at the product's cost for the received quantity. A short
        // delivery stays open as partially_received until the receiver
        // either records the rest or closes it short — closing short books
        // the missing value to the stock-adjustment expense and records
        // the discrepancy on the transfer. Nothing is silently absorbed.
        const { transferId, quantityReceived, closeShort, discrepancyNote } = payload;
        const recvQty = Number(quantityReceived);
        if (!transferId || typeof transferId !== "string") {
          return NextResponse.json({ error: "transferId is required." }, { status: 400 });
        }
        if (!Number.isFinite(recvQty) || recvQty < 0) {
          return NextResponse.json({ error: "quantityReceived must be zero or greater." }, { status: 400 });
        }
        if (recvQty <= 0 && !closeShort) {
          return NextResponse.json(
            { error: "Enter the quantity received, or close the transfer short with a discrepancy note." },
            { status: 400 }
          );
        }
        if (closeShort && !(typeof discrepancyNote === "string" && discrepancyNote.trim())) {
          return NextResponse.json(
            { error: "A discrepancy note is required to close a transfer short." },
            { status: 400 }
          );
        }

        const updated = await prisma.$transaction(async (tx) => {
          const transfer = await tx.stockTransfer.findUnique({
            where: { id: transferId },
            include: { product: true },
          });
          if (!transfer) throw new Error("Transfer not found");
          if (transfer.status === "received" || transfer.closedShortAt) {
            throw new Error(`Transfer ${transfer.transferNumber} is already closed.`);
          }
          // Pass5 fix-C SoD: sender cannot confirm own receipt — the old
          // canSeeCosts/pos.approve exemption let the manager self-receive.
          // Admin (owner superuser) is the only exemption.
          if (transfer.sentBy && transfer.sentBy === actionGate.actor.name && actionGate.actor.role !== "admin") {
            throw new Error(`Segregation of duties: transfer ${transfer.transferNumber} was sent by you — a second person must confirm receipt.`);
          }
          const alreadyReceived = Number(transfer.quantityReceived) || 0;
          const outstanding = Math.round((Number(transfer.quantitySent) - alreadyReceived) * 1000) / 1000;
          if (recvQty > outstanding + 1e-9) {
            throw new Error(
              `Receiving ${recvQty} against ${transfer.transferNumber} cannot exceed the ${outstanding} unit(s) outstanding.`
            );
          }

          const product = transfer.product;
          const costPrice = Number(product.costPrice) || 0;
          const invAssetAcc = await InventoryService.stockAccountFor(tx, product, "inventory_cogs_asset");
          const transitAcc = await AccountMappingService.resolveAccount({
            transactionType: "inventory_in_transit",
            prismaClient: tx,
          });

          const newReceived = Math.round((alreadyReceived + recvQty) * 1000) / 1000;
          const fullyReceived = newReceived >= Number(transfer.quantitySent) - 1e-9;
          const closingShort = Boolean(closeShort) && !fullyReceived;
          const discrepancyQty = closingShort
            ? Math.round((Number(transfer.quantitySent) - newReceived) * 1000) / 1000
            : Number(transfer.discrepancyQty) || 0;

          // Claim the transfer row in its current state so two concurrent
          // receipts cannot both credit the same units.
          const claimed = await tx.stockTransfer.updateMany({
            where: { id: transferId, quantityReceived: transfer.quantityReceived, closedShortAt: null },
            data: {
              quantityReceived: newReceived,
              receivedBy: actionGate.actor.name || "Storekeeper",
              lastReceivedAt: new Date(),
              status: fullyReceived ? "received" : "partially_received",
              ...(closingShort
                ? {
                    discrepancyQty,
                    discrepancyNote: discrepancyNote.trim(),
                    closedShortBy: actionGate.actor.name || "Storekeeper",
                    closedShortAt: new Date(),
                  }
                : {}),
            },
          });
          if (claimed.count === 0) {
            throw new Error("Transfer changed while it was being received. Refresh and retry.");
          }

          if (recvQty > 0) {
            await tx.product.update({
              where: { id: product.id },
              data: { stockQuantity: { increment: recvQty } },
            });
            await tx.stockLedger.create({
              data: {
                productId: product.id,
                qty: recvQty,
                direction: "in",
                refType: "branch_transfer",
                refId: transfer.id,
                notes: `[Transfer ${transfer.transferNumber} received at ${transfer.toBranch}] ${recvQty} of ${transfer.quantitySent} units`.trim(),
              },
            });
            // Dr Inventory / Cr Stock in Transit for the received value.
            const receivedVal = Math.round(recvQty * costPrice * 100) / 100;
            if (receivedVal > 0) {
              await AccountsPostingService.post({
                memo: `Branch transfer ${transfer.transferNumber} received: ${product.name} (${recvQty} units) at ${transfer.toBranch}`,
                refType: "branch_transfer_receipt",
                refId: transfer.id,
                idempotencyKey: `branch_transfer_receipt:${transfer.id}:${newReceived}`,
                lines: [
                  { accountId: invAssetAcc.id, debit: receivedVal, credit: 0 },
                  { accountId: transitAcc.id, debit: 0, credit: receivedVal },
                ],
                tx,
              });
            }
          }

          if (closingShort && discrepancyQty > 0) {
            // The missing units are a recorded loss, not an absorbed one:
            // Dr stock-adjustment expense / Cr Stock in Transit.
            const lostVal = Math.round(discrepancyQty * costPrice * 100) / 100;
            if (lostVal > 0) {
              const adjAcc = await AccountMappingService.resolveAccount({
                transactionType: "inventory_adjustment_expense",
                prismaClient: tx,
              });
              await AccountsPostingService.post({
                memo: `Branch transfer ${transfer.transferNumber} closed short: ${discrepancyQty} x ${product.name} lost in transit — ${discrepancyNote.trim()}`,
                refType: "branch_transfer_discrepancy",
                refId: transfer.id,
                idempotencyKey: `branch_transfer_discrepancy:${transfer.id}`,
                lines: [
                  { accountId: adjAcc.id, debit: lostVal, credit: 0 },
                  { accountId: transitAcc.id, debit: 0, credit: lostVal },
                ],
                tx,
              });
            }
          }

          return tx.stockTransfer.findUnique({
            where: { id: transferId },
            include: { product: { select: { id: true, name: true, sku: true, unit: true } } },
          });
        }, { maxWait: 10000, timeout: 30000 });

        await AuditService.recordCrudAction({
          actorName: actionGate.actor.name || "Storekeeper",
          actorRole: "storekeeper",
          entityType: "StockTransfer",
          entityId: transferId,
          entityNumber: updated?.transferNumber || transferId,
          actionType: "UPDATE",
          description: `Received ${recvQty} unit(s) against transfer ${updated?.transferNumber || transferId} (status: ${updated?.status})${closeShort ? ` — closed short, discrepancy ${updated?.discrepancyQty} unit(s): ${discrepancyNote}` : ""}`,
          stateBefore: null,
          stateAfter: {
            quantityReceived: updated?.quantityReceived,
            status: updated?.status,
            discrepancyQty: updated?.discrepancyQty,
          },
          canRollback: false,
        });

        return NextResponse.json({ success: true, transfer: updated });
      }

      case "stock_adjustment": {
        const { productId, quantity, type, reason, notes } = payload;
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) throw new Error("Product not found");
        // Validate strictly: type must be explicit (anything else used to
        // fall through to "decrease"), and the quantity must be a positive
        // number as sent — Math.abs silently flipped a negative quantity's
        // sign, and the stock check ran OUTSIDE the transaction against an
        // unconditional decrement, so concurrent adjustments could drive
        // stock negative.
        if (type !== "increase" && type !== "decrease") {
          return NextResponse.json({ error: "Adjustment type must be 'increase' or 'decrease'." }, { status: 400 });
        }
        const qtyNum = Number(quantity);
        if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
          return NextResponse.json({ error: "Quantity must be greater than zero" }, { status: 400 });
        }
        if (!String(reason || "").trim()) return NextResponse.json({ error: "Stock adjustment needs a reason." }, { status: 400 });
        const adjustmentValue = qtyNum * (Number(product.costPrice) || 0);
        if (adjustmentValue > 50000 && !canSeeCosts(actionGate.actor) && !actorHasPermission(actionGate.actor, "pos.approve")) {
          return NextResponse.json({ error: `Adjustment worth PKR ${Math.round(adjustmentValue).toLocaleString()} needs a Manager/Head of Accounts (above PKR 50,000).` }, { status: 403 });
        }
        const direction = type === "increase" ? "in" : "out";
        // Quantity, stock ledger and the inventory value in the GL change together.
        const ledger = await prisma.$transaction(async (tx) => {
          if (direction === "out") {
            // Ledger-decided availability under a row lock (FIX-ALL #1).
            await InventoryService.claimStockOut(tx, productId, qtyNum, "stock adjustment (reduce below zero is not allowed)");
          } else {
            await tx.product.update({
              where: { id: productId },
              data: { stockQuantity: { increment: qtyNum } },
            });
          }
          const row = await tx.stockLedger.create({
            data: {
              productId,
              qty: qtyNum,
              direction,
              refType: "stock_adjustment",
              notes: `[Audit Adjustment (${type === "increase" ? "+" : "-"}${qtyNum}): ${reason || "Variance"}] ${notes || ""}`.trim(),
            },
          });
          await postStockValueChange(tx, {
            direction,
            value: qtyNum * (Number(product.costPrice) || 0),
            memo: `Stock count adjustment ${direction === "in" ? "+" : "-"}${qtyNum} ${product.name} (${reason || "Variance"})`,
            refType: "stock_adjustment",
            refId: row.id,
            postedBy: actionGate.actor.name || "Storekeeper",
            product,
          });
          return row;
        });
        return NextResponse.json({ success: true, ledger });
      }

      case "workshop_consumption": {
        const { productId, quantity, workshopUnit, technicianName, notes } = payload;
        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) throw new Error("Product not found");
        // A negative quantity passed the old check (stock < negative is
        // false) and the "decrement" then INCREASED stock — phantom
        // inventory from a sign error. Validate + claim inside the tx.
        const qtyNum = Number(quantity);
        if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
          return NextResponse.json({ error: "Quantity must be greater than zero" }, { status: 400 });
        }
        const ledger = await prisma.$transaction(async (tx) => {
          // Ledger-decided availability under a row lock (FIX-ALL #1).
          await InventoryService.claimStockOut(tx, productId, qtyNum, "workshop consumption");
          const row = await tx.stockLedger.create({
            data: {
              productId,
              qty: qtyNum,
              direction: "out",
              refType: "workshop_consumption",
              notes: `[Workshop Internal: ${workshopUnit || "Fabrication Bench"}] Tech: ${technicianName || "Shop Tech"}. ${notes || ""}`.trim(),
            },
          });
          await postStockValueChange(tx, {
            direction: "out",
            value: qtyNum * (Number(product.costPrice) || 0),
            memo: `Workshop consumption ${qtyNum} x ${product.name}`,
            refType: "workshop_consumption",
            refId: row.id,
            postedBy: actionGate.actor.name || "Storekeeper",
            product,
          });
          return row;
        });
        return NextResponse.json({ success: true, ledger });
      }

      case "checkout_equipment": {
        const { assetId, employeeId, assignedBy, conditionNotes } = payload;
        if (!assetId || !employeeId) return NextResponse.json({ error: "assetId and employeeId are required." }, { status: 400 });
        const assignment = await prisma.$transaction(async (tx) => {
          const asset = await tx.asset.findUnique({ where: { id: assetId } });
          if (!asset) throw new Error("Asset not found");
          const employee = await tx.employee.findUnique({ where: { id: employeeId }, select: { id: true, active: true } });
          if (!employee) throw new Error("Employee not found");
          if (!employee.active) throw new Error("Cannot check out equipment to an inactive employee.");
          // Same custody guards as HR assign / project issue (module 08 /
          // G7): tool-crib checkout used to allow Under Repair assets.
          if (asset.status === "Under Repair") throw new Error("This asset is Under Repair and cannot be checked out.");
          const openAssignment = await tx.assetAssignment.findFirst({ where: { assetId, returnedAt: null } });
          if (openAssignment || asset.status === "Assigned") throw new Error(`Asset is already checked out (${asset.status})`);
          const claim = await tx.asset.updateMany({
            where: { id: assetId, status: asset.status, currentEmployeeId: asset.currentEmployeeId },
            data: { status: "Assigned", currentEmployeeId: employeeId },
          });
          if (claim.count !== 1) throw new Error("Asset changed while checking out — refresh and retry");
          return tx.assetAssignment.create({
            data: { assetId, employeeId, assignedBy: assignedBy || actionGate.actor.name || "Storekeeper", conditionNotes: conditionNotes || "Normal functional check pass / calibrated" },
          });
        });
        return NextResponse.json(assignment);
      }

      case "return_equipment": {
        const { assetId, assignmentId, conditionNotes } = payload;
        if (!assetId) return NextResponse.json({ error: "assetId is required." }, { status: 400 });
        await prisma.$transaction(async (tx) => {
          const asset = await tx.asset.findUnique({ where: { id: assetId } });
          if (!asset) throw new Error("Asset not found");
          const openAssignment = assignmentId
            ? await tx.assetAssignment.findUnique({ where: { id: assignmentId } })
            : await tx.assetAssignment.findFirst({ where: { assetId, returnedAt: null } });
          if (!openAssignment || openAssignment.assetId !== assetId) throw new Error("No open assignment for this asset — it was already returned or never checked out.");
          if (openAssignment.returnedAt) throw new Error("Assignment was already returned");
          const claim = await tx.assetAssignment.updateMany({
            where: { id: openAssignment.id, returnedAt: null },
            // Append the return note; never overwrite the issue condition
            // (same rule as HrmService.returnAsset).
            data: {
              returnedAt: new Date(),
              conditionNotes: conditionNotes
                ? `${openAssignment.conditionNotes || ""} [Return condition: ${conditionNotes}]`.trim()
                : undefined,
            },
          });
          if (claim.count !== 1) throw new Error("Assignment was already returned");
          await tx.asset.update({ where: { id: assetId }, data: { status: "In Storage", currentEmployeeId: null } });
        });
        return NextResponse.json({ success: true });
      }

      default:
        return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
    }
  } catch (err: any) {
    return apiErrorResponse(err, "POST /api/inventory");
  }
}
