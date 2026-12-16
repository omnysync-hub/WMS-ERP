export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/apiError";
import { requireJobsPermission } from "@/lib/auth/erpActor";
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
import {
  resolveBranchScope,
  branchWhere,
  stampBranchId,
  assertCanAccessBranch,
  getMainBranchId,
  BranchAccessError,
  type BranchScope,
} from "@/lib/branch/branchContext";
import {
  aggregateBranchQuantities,
  scopedQuantity,
  totalQuantity,
  visibleBranchQuantities,
} from "@/lib/inventory/branchStock";

/**
 * Multi-branch stock scoping (slice 08). Products are shared; quantities,
 * ledger rows, store issues/returns and inventory requests are per branch.
 * `branchId: null` on a stock row means Main Branch (pre-migration legacy),
 * which `branchWhere` already encodes. The `as any` casts on branchId
 * fragments are deliberate: this slice was written against CONTRACT.md
 * while the schema slice adding the columns lands in parallel, so the
 * route must typecheck before and after that schema change.
 */
const bw = (scope: BranchScope, field = "branchId"): any => branchWhere(scope, field) as any;
const branchIdSelect = { branchId: true } as const;
const branchIdData = (branchId: string | null | undefined): any =>
  branchId ? { branchId } : {};

async function scopeFor(
  req: NextRequest,
  actor: any
): Promise<{ scope: BranchScope; error?: undefined } | { scope?: undefined; error: NextResponse }> {
  try {
    return { scope: await resolveBranchScope(req, actor) };
  } catch (err: any) {
    if (err instanceof BranchAccessError || err?.name === "BranchAccessError") {
      return {
        error: NextResponse.json(
          { error: err.message || "You do not have access to this branch.", code: "BRANCH_ACCESS_DENIED" },
          { status: 403 }
        ),
      };
    }
    throw err;
  }
}

/** stampBranchId, tolerating a not-yet-seeded Branch table (legacy null). */
function stampOrNull(scope: BranchScope, requested?: string | null): string | null {
  try {
    return stampBranchId(scope, requested);
  } catch (err: any) {
    if (err instanceof BranchAccessError && err.status === 400 && !scope.mainBranchId) {
      return null;
    }
    throw err;
  }
}

async function mainBranchIdSafe(): Promise<string | null> {
  try {
    return (await getMainBranchId()) || null;
  } catch {
    return null;
  }
}

async function isMainBranch(branchId: string | null | undefined): Promise<boolean> {
  if (!branchId) return false;
  if ((await mainBranchIdSafe()) === branchId) return true;
  try {
    const branch: any = await (prisma as any).branch.findUnique({
      where: { id: branchId },
      select: { isMain: true },
    });
    return Boolean(branch?.isMain);
  } catch {
    return false;
  }
}

/** Ledger balance of one product in one branch (legacy null rows = main). */
async function branchLedgerBalance(
  db: Prisma.TransactionClient | typeof prisma,
  productId: string,
  branchId: string
): Promise<number> {
  const branchIsMain = await isMainBranch(branchId);
  const rows: any[] = await (db.stockLedger.groupBy as any)({
    by: ["direction"],
    where: {
      productId,
      OR: [{ branchId }, ...(branchIsMain ? [{ branchId: null }] : [])],
    },
    _sum: { qty: true },
  });
  let balance = 0;
  for (const row of rows) {
    balance += (Number(row._sum?.qty) || 0) * (row.direction === "out" ? -1 : 1);
  }
  return Math.round(balance * 1000) / 1000;
}

/**
 * Refuse an outflow the acting branch cannot cover, even when another
 * branch holds the stock. The global claimStockOut lock still guards the
 * company-wide total; this guards the branch's own quantity.
 */
async function assertBranchStock(
  db: Prisma.TransactionClient | typeof prisma,
  productId: string,
  qty: number,
  branchId: string | null | undefined,
  purpose: string
): Promise<void> {
  if (!branchId) return;
  const available = await branchLedgerBalance(db, productId, branchId);
  if (available < qty - 1e-9) {
    const err: any = new Error(
      `Insufficient stock in your branch for ${purpose}. Available in branch: ${available}, Requested: ${qty}. Transfer stock from another branch first.`
    );
    err.code = "INSUFFICIENT_BRANCH_STOCK";
    throw err;
  }
}

/**
 * Stamp branchId on a row a shared service created without one (services
 * are outside this slice). Only ever fills a null branchId, never moves a
 * row between branches; a stamp failure must not fail a stock move that
 * already committed, so it is logged, not thrown.
 */
async function stampRowBranch(delegate: any, id: string | null | undefined, branchId: string | null | undefined) {
  if (!id || !branchId) return;
  try {
    await delegate.updateMany({ where: { id, branchId: null }, data: { branchId } });
  } catch (err) {
    console.error("inventory branch stamp failed", err);
  }
}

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
    branchId?: string | null;
  }
) {
  const value = Math.round(params.value * 100) / 100;
  if (value <= 0) return;
  const adjAcc = await AccountMappingService.resolveAccount({ transactionType: "inventory_adjustment_expense", prismaClient: tx, branchId: params.branchId });
  const stockAcc = await InventoryService.stockAccountFor(tx, params.product, "inventory_cogs_asset", params.branchId);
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

/**
 * StockTransfer carries one branchId (the sending branch); the receiving
 * branch is on the linked BranchTransfer (same transfer number). A branch
 * sees transfers it sent plus transfers addressed to it.
 */
async function transferVisibilityWhere(scope: BranchScope): Promise<any> {
  if (scope.mode === "all" || !scope.branchId) return undefined;
  let addressedNos: string[] = [];
  try {
    const addressed: any[] = await (prisma as any).branchTransfer.findMany({
      where: { type: "stock", toBranchId: scope.branchId },
      select: { transferNo: true },
      take: 500,
    });
    addressedNos = addressed.map((t) => t.transferNo);
  } catch {
    addressedNos = [];
  }
  return {
    OR: [bw(scope), ...(addressedNos.length ? [{ transferNumber: { in: addressedNos } }] : [])],
  };
}

export async function GET(req: NextRequest) {
  const gate = await requireJobsPermission(req, [
    "inventory.view_stock",
    "inventory.storekeeper_queue",
    "jobs.issue_stock",
    "jobs.create_job",
    "jobs.view_directory",
  ]);
  if (gate.error) return gate.error;
  // QA 2026-12-14 (P1): costPrice shipped to technician/creator/cashier/
  // call_center despite inventory.view_costs=false. Mask on every view
  // below (list, single, transfers, movements) unless the actor holds a
  // costs permission — same policy workshops/options already applied.
  const scoped = await scopeFor(req, gate.actor);
  if (scoped.error) return scoped.error;
  const scope = scoped.scope;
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
        where: bw(scope),
        select: {
          ...branchIdSelect,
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
        where: bw(scope),
        select: {
          ...branchIdSelect,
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
      let assets = await prisma.asset.findMany({
        where: {
          category: { in: ["HVAC Gauges", "Hand Tools", "Vacuum Pump", "Equipment", "Recovery Unit", "Brazing Kit"] },
          ...bw(scope),
        },
        include: {
          assignments: {
            include: { employee: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } },
            orderBy: { assignedAt: "desc" },
          },
        },
        orderBy: { createdAt: "desc" },
      });

      // Auto-seed default HVAC field equipment if none found anywhere
      // (a branch with no equipment must not re-seed the global defaults).
      if (assets.length === 0 && (await prisma.asset.count()) === 0) {
        const seedItems = [
          { tag: "EQ-VP-01", name: "Value 2-Stage Vacuum Pump 1/2 HP", category: "Vacuum Pump", status: "In Storage" },
          { tag: "EQ-VP-02", name: "Yellow Jacket SuperEvac Vacuum Pump", category: "Vacuum Pump", status: "In Storage" },
          { tag: "EQ-RU-01", name: "Appion G5Twin Refrigerant Recovery Unit", category: "Recovery Unit", status: "In Storage" },
          { tag: "EQ-MN-01", name: "Testo 550s Digital Manifold Gauge Set", category: "HVAC Gauges", status: "In Storage" },
          { tag: "EQ-BZ-01", name: "Oxygen/Acetylene Portable Brazing Torch Kit", category: "Brazing Kit", status: "In Storage" },
        ];
        for (const item of seedItems) {
          await prisma.asset.create({ data: { ...item, ...branchIdData(scope.branchId) } as any });
        }
        assets = await prisma.asset.findMany({
          where: {
            category: { in: ["HVAC Gauges", "Hand Tools", "Vacuum Pump", "Equipment", "Recovery Unit", "Brazing Kit"] },
            ...bw(scope),
          },
          include: {
            assignments: {
              include: { employee: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } },
              orderBy: { assignedAt: "desc" },
            },
          },
          orderBy: { createdAt: "desc" },
        });
      }

      return NextResponse.json(assets);
    }

    if (view === "transfers") {
      // Branch transfers with their receiving state (FIX-ALL #2): the
      // dispatch leg has always existed; this list is what the receiving
      // flow works from — open transfers first, newest first.
      const transfers = await prisma.stockTransfer.findMany({
        where: await transferVisibilityWhere(scope),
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
          ...bw(scope),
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
        ...bw(scope),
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
        where: { refType: "job_consumption", direction: "out", ...bw(scope) },
        select: { productId: true, qty: true, refId: true },
      }),
      prisma.stockLedger.findMany({
        where: { refType: "stock_return", direction: "in", ...bw(scope) },
        select: { productId: true, qty: true, refId: true },
      }),
      // Per-branch balances: grouped by branch as well as direction so the
      // response can carry each branch's quantity. Filtered to the scope
      // below — a branch user never receives other branches' quantities.
      (prisma.stockLedger.groupBy as any)({
        by: ["productId", "direction", "branchId"],
        _sum: { qty: true },
      }),
    ]);

    const branchQuantitiesByProduct = aggregateBranchQuantities(
      (ledgerBalances as any[]).map((row) => ({
        productId: row.productId,
        direction: row.direction,
        branchId: row.branchId ?? null,
        qty: Number(row._sum?.qty) || 0,
      }))
    );
    const mainBranchId = scope.mainBranchId ?? (await mainBranchIdSafe());
    const scopedBranchIsMain =
      scope.mode === "one" &&
      (scope.isMainBranch ?? scope.branchId === mainBranchId);
    // Scoped ledger quantity: all branches for super admin "all", the one
    // branch otherwise (legacy null rows count toward main only).
    const ledgerBalanceByProduct = new Map<string, number>();
    for (const [productIdKey, byBranch] of branchQuantitiesByProduct) {
      ledgerBalanceByProduct.set(
        productIdKey,
        scopedQuantity(byBranch, scope, scopedBranchIsMain)
      );
    }
    const ledgerFieldsFor = (product: any) => {
      const byBranch = branchQuantitiesByProduct.get(product.id);
      const ledgerStockQuantity = ledgerBalanceByProduct.get(product.id) ?? 0;
      const allBranchesQuantity = totalQuantity(byBranch);
      const counterStockQuantity = Number(product.stockQuantity) || 0;
      return {
        // Decision-grade branch stock = ledger-derived (FIX-ALL #1),
        // scoped to the acting branch. Products stay shared.
        stockQuantity: ledgerStockQuantity,
        // Product.stockQuantity is a company-wide counter, so it (and the
        // drift variance against it) is only meaningful in "all" mode; in
        // one-branch mode the branch ledger quantity stands on its own.
        counterStockQuantity:
          scope.mode === "all" ? counterStockQuantity : ledgerStockQuantity,
        ledgerStockQuantity,
        stockVariance:
          scope.mode === "all"
            ? Math.round((counterStockQuantity - allBranchesQuantity) * 1000) / 1000
            : 0,
        branchQuantities: visibleBranchQuantities(
          byBranch,
          scope,
          mainBranchId,
          scopedBranchIsMain
        ),
        branchId: scope.branchId,
        branchScopeMode: scope.mode,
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
            where: bw(scope),
            orderBy: { createdAt: "desc" },
          } as any,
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
const IDEMPOTENT_INVENTORY_ACTIONS = new Set(["fulfill_request", "branch_transfer", "receive_transfer"]);

export async function POST(req: NextRequest) {
  const action = await peekBodyAction(req);
  if (action && IDEMPOTENT_INVENTORY_ACTIONS.has(action)) {
    return withClientIdempotency(req, `POST /api/inventory:${action}`, null, () => postInventory(req));
  }
  return postInventory(req);
}

async function postInventory(req: NextRequest) {
  try {
    const body = await req.json();
    const { action, ...payload } = body;

    const required = INVENTORY_ACTION_PERMISSIONS[String(action)];
    if (!required) return NextResponse.json({ error: `Unknown inventory action: ${action}` }, { status: 400 });
    const actionGate = await requireJobsPermission(req, required);
    if (actionGate.error) return actionGate.error;
    const scoped = await scopeFor(req, actionGate.actor);
    if (scoped.error) return scoped.error;
    const scope = scoped.scope;

    switch (action) {
      case "acknowledge_return": {
        const gate = await requireJobsPermission(req, ["jobs.stock_return", "inventory.storekeeper_queue"]);
        if (gate.error) return gate.error;
        // Only the branch the return belongs to (legacy null = main) may
        // acknowledge it; another branch's return is invisible here.
        const scopedReturn: any = payload.stockReturnId
          ? await prisma.stockReturn.findFirst({
              where: { id: payload.stockReturnId, ...bw(scope) },
              select: { id: true, jobId: true, ...branchIdSelect },
            } as any)
          : null;
        if (!scopedReturn) {
          return NextResponse.json(
            { error: "Stock return not found in your branch.", code: "BRANCH_ACCESS_DENIED" },
            { status: 404 }
          );
        }
        const result: any = await InventoryService.acknowledgeStockReturn(
          payload.stockReturnId,
          payload.storeKeeperName || gate.actor.name || "Storekeeper",
          {
            productId: payload.productId || null,
            branchId: (scopedReturn as any).branchId ?? scope.branchId ?? null,
          }
        );
        // Restock lands in the return's own branch (scope branch when the
        // return is a legacy null row): stamp the return + its ledger row.
        const returnBranchId = scopedReturn.branchId ?? scope.branchId ?? null;
        await stampRowBranch(prisma.stockReturn, scopedReturn.id, returnBranchId);
        const returnLedger = await prisma.stockLedger.findFirst({
          where: { refType: "stock_return", refId: scopedReturn.jobId },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        await stampRowBranch(prisma.stockLedger, returnLedger?.id, returnBranchId);
        return NextResponse.json({ ...result, branchId: returnBranchId });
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
        // Store issues are branch-scoped: a request raised in another
        // branch cannot be fulfilled from this branch's stock.
        const scopedRequest = await prisma.inventoryRequest.findFirst({
          where: { id: requestId, ...bw(scope) },
          select: { id: true, ...branchIdSelect },
        } as any);
        if (!scopedRequest) {
          return NextResponse.json(
            { error: "This inventory request belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
            { status: 403 }
          );
        }
        const issueBranchId: string | null =
          (scopedRequest as any).branchId ?? scope.branchId ?? null;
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
              const claimed = await tx.inventoryRequest.updateMany({
                where: { id: requestId, status: { in: ["pending", "partially_issued"] } },
                data: { status: "issued" },
              });
              if (claimed.count === 0) {
                throw new Error(
                  "Inventory request changed state before it could be fulfilled. Refresh and retry."
                );
              }

              await assertBranchStock(tx, productId, qty, issueBranchId, "store issue");
              const stockLedger = await InventoryService.consumeStock(
                productId,
                qty,
                "job_consumption",
                requestId,
                `Fulfilled tech request`,
                { tx, branchId: issueBranchId }
              );

              // Record how much has now been issued and settle the status:
              // fully covered -> issued, otherwise it stays partially_issued
              // with an accurate qtyIssued (previously qtyIssued was never
              // updated on this path, so a partial issue looked untouched).
              await stampRowBranch(tx.stockLedger, stockLedger?.id, issueBranchId);
              const newQtyIssued =
                Math.round((Number(existingRequest.qtyIssued) + qty) * 1000) / 1000;
              await tx.inventoryRequest.update({
                where: { id: requestId },
                data: {
                  ...branchIdData(issueBranchId),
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
          metadata: { branchId: issueBranchId },
        });

        return NextResponse.json({ success: true, request: invReq, branchId: issueBranchId });
      }



      case "add_stock": {
        const { productId, quantity, unitCost, notes, source, paidFromAccountCode } = payload;
        const branchId = stampOrNull(scope, payload.branchId);
        if (branchId) await assertCanAccessBranch(scope, branchId);
        const result: any = await InventoryService.addStock({
          productId,
          quantity: Number(quantity),
          unitCost: unitCost !== undefined ? Number(unitCost) : undefined,
          notes,
          source,
          paidFromAccountCode: paidFromAccountCode || null,
          branchId,
        });
        await stampRowBranch(prisma.stockLedger, result?.ledger?.id, branchId);
        return NextResponse.json({ ...result, branchId }, { status: 200 });
      }

      case "set_opening_stock": {
        const { productId, quantity, unitCost, notes, openingDate } = payload;
        const branchId = stampOrNull(scope, payload.branchId);
        if (branchId) await assertCanAccessBranch(scope, branchId);
        const result: any = await InventoryService.setOpeningStock({
          productId,
          quantity: Number(quantity),
          unitCost: Number(unitCost),
          notes,
          openingDate,
          branchId,
        });
        await stampRowBranch(prisma.stockLedger, result?.ledger?.id, branchId);
        return NextResponse.json({ ...result, branchId }, { status: 200 });
      }

      case "create_product": {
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
          if (payload[field] !== undefined && (!Number.isFinite(Number(payload[field])) || Number(payload[field]) < 0)) {
            return NextResponse.json(
              { error: `${field} must be a number of 0 or more.` },
              { status: 400 }
            );
          }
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

        const branchId = stampOrNull(scope, payload.branchId);
        if (branchId) await assertCanAccessBranch(scope, branchId);
        const product: any = await InventoryService.createProduct({
          sku,
          name,
          unit: payload.unit || (isService ? "service" : "unit"),
          unitPrice: Number(payload.unitPrice) || 0,
          costPrice: Number(payload.costPrice) || 0,
          stockQuantity: isService ? 0 : Number(payload.stockQuantity) || 0,
          reorderLevel: isService ? 0 : Number(payload.reorderLevel) || 5,
          notes: payload.notes || (isService ? "Predefined billable service" : "Inventory product setup"),
          forDirectSale: !isService && Boolean(payload.forDirectSale),
          branchId,
        });
        // Product is shared; only its opening-stock ledger row is branched.
        if (!isService && Number(payload.stockQuantity) > 0) {
          const openingLedger = await prisma.stockLedger.findFirst({
            where: { productId: product.id, refType: "opening_stock" },
            orderBy: { createdAt: "desc" },
            select: { id: true },
          });
          await stampRowBranch(prisma.stockLedger, openingLedger?.id, branchId);
        }
        return NextResponse.json({ ...product, branchId }, { status: 201 });
      }

      case "update_product": {
        const { id, unitPrice, costPrice, name, unit, forDirectSale } = payload;
        if (!id || typeof id !== "string") {
          return NextResponse.json({ error: "Product id is required." }, { status: 400 });
        }
        for (const [field, value] of [["unitPrice", unitPrice], ["costPrice", costPrice]] as const) {
          if (value !== undefined && (!Number.isFinite(Number(value)) || Number(value) < 0)) {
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
        const { productId, quantity, challanNumber, notes } = payload;
        const qtyNum = Number(quantity);
        if (!qtyNum || qtyNum <= 0) {
          return NextResponse.json({ error: "Transfer quantity must be greater than zero." }, { status: 400 });
        }
        // Branch-aware transfer: ids are authoritative when supplied (the
        // legacy free-text names are kept for display/back-compat). A
        // branch user can only dispatch from their own branch; super admin
        // picks the source or defaults to main via stampBranchId.
        const fromBranchId: string | null =
          payload.fromBranchId || (stampOrNull(scope, payload.fromBranchId)) || null;
        const toBranchId: string | null = payload.toBranchId || null;
        if (fromBranchId) await assertCanAccessBranch(scope, fromBranchId);
        if (fromBranchId && toBranchId && fromBranchId === toBranchId) {
          return NextResponse.json(
            { error: "Source and destination branch cannot be the same." },
            { status: 400 }
          );
        }
        let fromBranch = payload.fromBranch || "Central Warehouse";
        let toBranch = payload.toBranch || "Branch Depot";
        const branchIds = [fromBranchId, toBranchId].filter(Boolean) as string[];
        if (branchIds.length) {
          const branches: any[] = await (prisma as any).branch.findMany({
            where: { id: { in: branchIds } },
            select: { id: true, name: true, isActive: true },
          });
          const byId = new Map(branches.map((b) => [b.id, b]));
          for (const id of branchIds) {
            if (!byId.has(id)) {
              return NextResponse.json({ error: `Branch '${id}' not found.` }, { status: 400 });
            }
            if (byId.get(id).isActive === false) {
              return NextResponse.json(
                { error: `Branch '${byId.get(id).name}' is inactive.` },
                { status: 400 }
              );
            }
          }
          if (fromBranchId) fromBranch = byId.get(fromBranchId).name;
          if (toBranchId) toBranch = byId.get(toBranchId).name;
        }
        if (fromBranch === toBranch && !toBranchId) {
          return NextResponse.json(
            { error: "Source and destination branch cannot be the same." },
            { status: 400 }
          );
        }

        const result = await prisma.$transaction(async (tx) => {
          const product = await tx.product.findUnique({ where: { id: productId } });
          if (!product) throw new Error("Product not found");

          // Resolve accounts first: if the GL entry cannot be posted, no stock is moved.
          const transferVal = Math.round(qtyNum * (product.costPrice || 0) * 100) / 100;
          const invAssetAcc = await InventoryService.stockAccountFor(tx, product, "inventory_cogs_asset", fromBranchId); // 1200 or 1210
          const transitAcc = await AccountMappingService.resolveAccount({
            transactionType: "inventory_in_transit",
            prismaClient: tx,
            branchId: fromBranchId,
          });
          if (invAssetAcc.id === transitAcc.id) {
            throw new Error("Stock-in-transit account must differ from the stock account. Fix it in Accounts > Account Mapping.");
          }

          // Availability decided on the LEDGER balance under a row lock
          // (FIX-ALL #1); the counter is decremented in the same tx.
          await assertBranchStock(tx, productId, qtyNum, fromBranchId, "branch transfer");
          await InventoryService.claimStockOut(tx, productId, qtyNum, "branch transfer", fromBranchId);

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
              ...branchIdData(fromBranchId),
              fromBranch,
              toBranch,
              challanNumber: challanNumber || null,
              status: "in_transit",
              sentBy: actionGate.actor.name || "Storekeeper",
              notes: notes || null,
            } as any,
          });

          const ledger = await tx.stockLedger.create({
            data: {
              productId,
              qty: qtyNum,
              direction: "out",
              refType: "branch_transfer",
              refId: transfer.id,
              ...branchIdData(fromBranchId),
              notes: `[Transfer ${transferNumber}: ${fromBranch} ➔ ${toBranch}] Challan #${challanNumber || transferNumber}: ${notes || ""}`.trim(),
            } as any,
          });
          await tx.stockTransfer.update({
            where: { id: transfer.id },
            data: { dispatchLedgerId: ledger.id },
          });

          // Dr Stock in Transit / Cr Inventory (1200 or 1210). Failure rolls back the stock move.
          if (transferVal > 0) {
            await AccountsPostingService.post({
              memo: `Branch Stock Transfer ${transferNumber}: ${product.name} (${qtyNum} units) [${fromBranch} -> ${toBranch}]`,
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
        // Only the receiving branch (or super admin) may receive: stock
        // must land in the branch it was sent to, not wherever the
        // receiver happens to be scoped.
        const scopedTransfer: any = await prisma.stockTransfer.findUnique({
          where: { id: transferId },
        });
        if (!scopedTransfer) {
          return NextResponse.json({ error: "Transfer not found" }, { status: 404 });
        }
        const linkedTransfer: any = await (prisma as any).branchTransfer
          .findUnique({
            where: { transferNo: scopedTransfer.transferNumber },
            select: { id: true, fromBranchId: true, toBranchId: true },
          })
          .catch(() => null);
        if (scope.mode === "one") {
          const destId = linkedTransfer?.toBranchId ?? null;
          const mayReceive = destId
            ? destId === scope.branchId
            : scopedTransfer.branchId === scope.branchId ||
              Boolean(scope.isMainBranch);
          if (!mayReceive) {
            return NextResponse.json(
              { error: "This transfer is addressed to another branch.", code: "BRANCH_ACCESS_DENIED" },
              { status: 403 }
            );
          }
        }
        const receiveBranchId: string | null =
          linkedTransfer?.toBranchId ?? scope.branchId ?? null;

        const updated = await prisma.$transaction(async (tx) => {
          const transfer = await tx.stockTransfer.findUnique({
            where: { id: transferId },
            include: { product: true },
          });
          if (!transfer) throw new Error("Transfer not found");
          if (transfer.status === "received" || transfer.closedShortAt) {
            throw new Error(`Transfer ${transfer.transferNumber} is already closed.`);
          }
          const alreadyReceived = Number(transfer.quantityReceived) || 0;
          const outstanding = Math.round((Number(transfer.quantitySent) - alreadyReceived) * 1000) / 1000;
          if (recvQty > outstanding + 1e-9) {
            throw new Error(
              `Cannot receive ${recvQty} against ${transfer.transferNumber}: only ${outstanding} unit(s) are outstanding.`
            );
          }

          const product = transfer.product;
          const costPrice = Number(product.costPrice) || 0;
          const invAssetAcc = await InventoryService.stockAccountFor(tx, product, "inventory_cogs_asset", receiveBranchId);
          const transitAcc = await AccountMappingService.resolveAccount({
            transactionType: "inventory_in_transit",
            prismaClient: tx,
            branchId: receiveBranchId,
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
            } as any,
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
                ...branchIdData(receiveBranchId),
                notes: `[Transfer ${transfer.transferNumber} received at ${transfer.toBranch}] ${recvQty} of ${transfer.quantitySent} units`.trim(),
              } as any,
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
          metadata: { branchId: receiveBranchId },
        });

        return NextResponse.json({ success: true, transfer: updated });
      }

      case "stock_adjustment": {
        const { productId, quantity, type, reason, notes } = payload;
        const branchId = stampOrNull(scope, payload.branchId);
        if (branchId) await assertCanAccessBranch(scope, branchId);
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
        const direction = type === "increase" ? "in" : "out";
        // Quantity, stock ledger and the inventory value in the GL change together.
        const ledger = await prisma.$transaction(async (tx) => {
          if (direction === "out") {
            await assertBranchStock(tx, productId, qtyNum, branchId, "stock adjustment");
            // Ledger-decided availability under a row lock (FIX-ALL #1).
            await InventoryService.claimStockOut(tx, productId, qtyNum, "stock adjustment (reduce below zero is not allowed)", branchId);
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
              ...branchIdData(branchId),
              notes: `[Audit Adjustment (${type === "increase" ? "+" : "-"}${qtyNum}): ${reason || "Variance"}] ${notes || ""}`.trim(),
            } as any,
          });
          await postStockValueChange(tx, {
            direction,
            value: qtyNum * (Number(product.costPrice) || 0),
            memo: `Stock count adjustment ${direction === "in" ? "+" : "-"}${qtyNum} ${product.name} (${reason || "Variance"})`,
            refType: "stock_adjustment",
            refId: row.id,
            postedBy: actionGate.actor.name || "Storekeeper",
            product,
            branchId,
          });
          return row;
        });
        return NextResponse.json({ success: true, ledger });
      }

      case "workshop_consumption": {
        const { productId, quantity, workshopUnit, technicianName, notes } = payload;
        const branchId = stampOrNull(scope, payload.branchId);
        if (branchId) await assertCanAccessBranch(scope, branchId);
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
          await assertBranchStock(tx, productId, qtyNum, branchId, "workshop consumption");
          await InventoryService.claimStockOut(tx, productId, qtyNum, "workshop consumption", branchId);
          const row = await tx.stockLedger.create({
            data: {
              productId,
              qty: qtyNum,
              direction: "out",
              refType: "workshop_consumption",
              ...branchIdData(branchId),
              notes: `[Workshop Internal: ${workshopUnit || "Fabrication Bench"}] Tech: ${technicianName || "Shop Tech"}. ${notes || ""}`.trim(),
            } as any,
          });
          await postStockValueChange(tx, {
            direction: "out",
            value: qtyNum * (Number(product.costPrice) || 0),
            memo: `Workshop consumption ${qtyNum} x ${product.name}`,
            refType: "workshop_consumption",
            refId: row.id,
            postedBy: actionGate.actor.name || "Storekeeper",
            product,
            branchId,
          });
          return row;
        });
        return NextResponse.json({ success: true, ledger });
      }

      case "checkout_equipment": {
        const { assetId, employeeId, assignedBy, conditionNotes } = payload;
        const scopedAsset = await prisma.asset.findFirst({
          where: { id: assetId, ...bw(scope) },
          select: { id: true },
        });
        if (!scopedAsset) {
          return NextResponse.json(
            { error: "Equipment not found in your branch.", code: "BRANCH_ACCESS_DENIED" },
            { status: 404 }
          );
        }
        const assignment = await prisma.assetAssignment.create({
          data: {
            assetId,
            employeeId,
            assignedBy: assignedBy || "Storekeeper",
            conditionNotes: conditionNotes || "Normal functional check pass / calibrated",
          },
        });
        await prisma.asset.update({
          where: { id: assetId },
          data: {
            status: "Assigned",
            currentEmployeeId: employeeId,
          },
        });
        return NextResponse.json(assignment);
      }

      case "return_equipment": {
        const { assetId, assignmentId, conditionNotes } = payload;
        const scopedAsset = await prisma.asset.findFirst({
          where: { id: assetId, ...bw(scope) },
          select: { id: true },
        });
        if (!scopedAsset) {
          return NextResponse.json(
            { error: "Equipment not found in your branch.", code: "BRANCH_ACCESS_DENIED" },
            { status: 404 }
          );
        }
        if (assignmentId) {
          await prisma.assetAssignment.update({
            where: { id: assignmentId },
            data: {
              returnedAt: new Date(),
              conditionNotes: conditionNotes ? `Returned: ${conditionNotes}` : undefined,
            },
          });
        }
        await prisma.asset.update({
          where: { id: assetId },
          data: {
            status: "In Storage",
            currentEmployeeId: null,
          },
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
