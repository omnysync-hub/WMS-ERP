import { prisma } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { AccountsPostingService } from "./AccountsPostingService";
import { AccountMappingService } from "./AccountMappingService";
import { generateGrnNumber } from "@/lib/sequenceUtils";
import { isServiceProduct } from "@/lib/inventory/physicalStock";
import { pktDateString } from "@/lib/pktTime";
import { currentAccountCode } from "@/lib/constants/chartOfAccountsHierarchy";
import { getMainBranchId } from "@/lib/branch/branchContext";

const RECEIVABLE_PO_STATUSES = ["approved", "sent_to_vendor", "sent", "partially_received"];

type Db = Prisma.TransactionClient | typeof prisma;

export class InventoryService {
  /**
   * Inventory asset account for a product: goods held for direct / POS sale (forDirectSale) sit in
   * 1210 (pos_inventory_asset); everything else in the mapped materials account (1200).
   */
  static async stockAccountFor(
    db: Db,
    product: { forDirectSale?: boolean | null } | null | undefined,
    role: string,
    branchId?: string | null
  ) {
    return AccountMappingService.resolveAccount({
      transactionType: product?.forDirectSale ? "pos_inventory_asset" : role,
      prismaClient: db,
      branchId,
    });
  }

  /**
   * StockLedger where-fragment for one branch's stock. Null-branch legacy
   * rows are Main Branch stock, so they count only when `branchId` IS
   * Main. No branchId = legacy company-wide balance (backward compatible:
   * callers that do not pass a branch keep the old behaviour exactly).
   */
  private static async branchLedgerWhere(branchId?: string | null) {
    if (!branchId) return {};
    const mainBranchId = await getMainBranchId().catch(() => null);
    return branchId === mainBranchId
      ? { OR: [{ branchId }, { branchId: null }] }
      : { branchId };
  }

  /**
   * LEDGER-DERIVED STOCK (FIX-ALL #1, 2026-12-01 — stock source of truth).
   *
   * The StockLedger is the physical record of every unit that moved, so
   * decision-grade stock figures (availability checks, warehouse stock,
   * low-stock, fulfilment) are derived from it: balance = Σ in − Σ out over
   * ALL ledger rows for the product, 3-dp rounded (quantities may be
   * decimal). Product.stockQuantity remains as a counter that every stock
   * transaction keeps writing in the same transaction as its ledger row —
   * it is a cache, no longer the authority. Any counter↔ledger difference
   * is exposed as `stockVariance` on the inventory API and must SURFACE,
   * never be masked.
   */
  static async ledgerBalance(db: Db, productId: string, branchId?: string | null): Promise<number> {
    const rows = await db.stockLedger.groupBy({
      by: ["direction"],
      where: { productId, ...(await InventoryService.branchLedgerWhere(branchId)) },
      _sum: { qty: true },
    });
    let balance = 0;
    for (const row of rows) {
      const signed = (Number(row._sum.qty) || 0) * (row.direction === "out" ? -1 : 1);
      balance += signed;
    }
    return Math.round(balance * 1000) / 1000;
  }

  /** Ledger balances for many products at once (one groupBy). */
  static async ledgerBalances(
    db: Db,
    productIds?: string[],
    branchId?: string | null
  ): Promise<Map<string, number>> {
    const branchWhere = await InventoryService.branchLedgerWhere(branchId);
    const rows = await db.stockLedger.groupBy({
      by: ["productId", "direction"],
      where: {
        ...(productIds && productIds.length ? { productId: { in: productIds } } : {}),
        ...branchWhere,
      },
      _sum: { qty: true },
    });
    const map = new Map<string, number>();
    for (const row of rows) {
      const signed = (Number(row._sum.qty) || 0) * (row.direction === "out" ? -1 : 1);
      map.set(row.productId, Math.round(((map.get(row.productId) || 0) + signed) * 1000) / 1000);
    }
    return map;
  }

  /**
   * Claim `qty` units OUT of stock inside a transaction, decided on the
   * LEDGER balance (the source of truth), not the counter:
   *   1. Lock the product row FOR UPDATE — serialises every stock movement
   *      for this product, so the ledger read below cannot race.
   *   2. Compute the ledger balance; refuse when it cannot cover the claim.
   *   3. Decrement the counter in the same transaction (the counter keeps
   *      being written exactly as before; a drifted counter surfaces as
   *      stockVariance instead of silently deciding availability).
   * Returns the locked product row and the ledger balance before the claim.
   */
  static async claimStockOut(
    tx: Prisma.TransactionClient,
    productId: string,
    qty: number,
    purpose: string,
    branchId?: string | null
  ): Promise<{ product: any; availableBefore: number }> {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Product" WHERE id = ${productId} FOR UPDATE
    `;
    if (!locked.length) throw new Error("Product not found");
    // Branch availability: when the caller names a branch, only that
    // branch's ledger stock can cover the claim — another branch's units
    // must never be issued here. No branchId = legacy company-wide check.
    const available = await InventoryService.ledgerBalance(tx, productId, branchId);
    if (available < qty - 1e-9) {
      const product = await tx.product.findUnique({ where: { id: productId } });
      throw new Error(
        `Insufficient stock for ${purpose}. Available: ${available}, Requested: ${qty}` +
          (branchId ? " in this branch" : "") +
          (product ? ` (product '${product.name}')` : "")
      );
    }
    await tx.product.update({
      where: { id: productId },
      data: { stockQuantity: { decrement: qty } },
    });
    const product = await tx.product.findUnique({ where: { id: productId } });
    return { product, availableBefore: available };
  }

  /** Moving-average unit cost after receiving `inQty` units at `inCost`. */
  static movingAverageCost(oldQty: number, oldCost: number, inQty: number, inCost: number) {
    const q = Math.max(0, Number(oldQty) || 0);
    const c = Number(oldCost) || 0;
    if (!(inQty > 0)) return c;
    if (q <= 0 || c <= 0) return Math.round(inCost * 10000) / 10000;
    return Math.round(((q * c + inQty * inCost) / (q + inQty)) * 10000) / 10000;
  }

  /**
   * Consume stock for a job or general usage.
   * Decrements product quantity, writes to stock_ledger, and posts to Accounts Posting Engine.
   */
  static async consumeStock(
    productId: string,
    quantity: number,
    refType: "job_consumption" | "pos_sale",
    refId?: string,
    notes?: string,
    outerTx?:
      | Prisma.TransactionClient
      | { tx?: Prisma.TransactionClient; branchId?: string | null }
  ) {
    // Backward compatible: the 6th argument is either the caller's
    // transaction (legacy) or { tx, branchId } for branch-scoped issue.
    const branchId =
      outerTx && typeof outerTx === "object" && "branchId" in outerTx
        ? (outerTx as { branchId?: string | null }).branchId ?? null
        : null;
    const callerTx =
      outerTx && typeof outerTx === "object" && ("tx" in outerTx || "branchId" in outerTx)
        ? (outerTx as { tx?: Prisma.TransactionClient }).tx
        : (outerTx as Prisma.TransactionClient | undefined);
    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error("Consumed stock quantity must be a positive number.");
    }

    const db = callerTx ?? prisma;
    const product = await db.product.findUnique({ where: { id: productId } });
    if (!product) throw new Error("Product not found");
    // Services are not physical stock: the only guard used to live at
    // inventory-request CREATION, so every other caller of this choke point
    // (direct issue, POS, workshop paths) could decrement a service
    // "product" and post COGS for it. Guard centrally here.
    if (isServiceProduct(product)) {
      throw new Error(`'${product.name}' is a service, not physical stock, and cannot be consumed from inventory.`);
    }

    const costAmount = Math.round(qty * product.costPrice * 100) / 100;
    const [cogsAccount, inventoryAccount] =
      costAmount > 0
        ? await Promise.all([
            AccountMappingService.resolveAccount({ transactionType: "inventory_cogs_expense", branchId }),
            InventoryService.stockAccountFor(db, product, "inventory_cogs_asset", branchId),
          ])
        : [null, null];

    const run = async (tx: Prisma.TransactionClient) => {
      // Availability is decided on the LEDGER balance (source of truth,
      // FIX-ALL #1) under a product-row lock; the counter is decremented in
      // the same transaction as before.
      await InventoryService.claimStockOut(tx, productId, qty, `product '${product.name}' (${refType})`, branchId);

      const ledger = await tx.stockLedger.create({
        data: { productId, qty, direction: "out", refType, refId, notes, branchId },
      });

      if (costAmount > 0 && cogsAccount && inventoryAccount) {
        await AccountsPostingService.post({
          memo: `COGS posting for ${qty}x ${product.name} (${refType})`,
          refType: "inventory_cogs",
          refId: ledger.id,
          lines: [
            { accountId: cogsAccount.id, debit: costAmount, credit: 0 },
            { accountId: inventoryAccount.id, debit: 0, credit: costAmount },
          ],
          tx,
        });
      }

      return ledger;
    };

    if (callerTx) return run(callerTx);
    return prisma.$transaction(run, { maxWait: 10000, timeout: 30000 });
  }

  /**
   * Resolve the warehouse Product for a stock return.
   * Order: explicit productId -> linked JobItem "(SKU)" -> "(SKU)" token in item text -> exact SKU -> exact name.
   * Never uses fuzzy `contains` matching (that silently restocked the wrong product).
   * Returns null when nothing resolves; callers decide whether that is an error.
   */
  static async resolveReturnProduct(
    db: Prisma.TransactionClient | typeof prisma,
    input: { productId?: string | null; item?: string | null; jobItemId?: string | null }
  ) {
    if (input.productId) {
      const byId = await db.product.findUnique({ where: { id: input.productId } });
      if (!byId) {
        throw new Error(`Stock return product '${input.productId}' was not found in warehouse inventory.`);
      }
      return byId;
    }

    const texts: string[] = [];
    if (input.jobItemId) {
      const ji = await db.jobItem.findUnique({ where: { id: input.jobItemId } });
      if (ji?.description) texts.push(ji.description);
    }
    if (input.item) texts.push(input.item);

    for (const text of texts) {
      // "(SKU)" tokens, e.g. "Copper Pipe 1/4 (CP-014) [Issued by Storekeeper]"
      const tokens = Array.from(text.matchAll(/\(([^()]+)\)/g)).map((m) => m[1].trim()).filter(Boolean);
      for (const tok of tokens) {
        const bySku = await db.product.findUnique({ where: { sku: tok } });
        if (bySku) return bySku;
      }
      const bare = text
        .replace(/\s*\[[^\]]*\]/g, "")
        .replace(/\s*\([^()]*\)/g, "")
        .trim();
      for (const candidate of Array.from(new Set([text.trim(), bare])).filter(Boolean)) {
        const bySku = await db.product.findUnique({ where: { sku: candidate } });
        if (bySku) return bySku;
        const byName = await db.product.findFirst({
          where: { name: { equals: candidate, mode: "insensitive" } },
        });
        if (byName) return byName;
      }
      // NO fuzzy fallbacks beyond this point. This function previously
      // continued into `contains` matching on the whole text and then on
      // split sub-tokens (e.g. "R410A" from "GAS-R410A") — despite its own
      // doc comment promising never to do that. A contains hit restocks
      // whichever product the database returns first, i.e. silently the
      // WRONG product. Unresolvable text returns null and the caller
      // surfaces a clear error instead.
    }
    return null;
  }

  /**
   * Acknowledge technician stock return (storekeeper check-in).
   * One transaction: claim acknowledgedAt + restock + stock ledger + GL (inventory asset / COGS reversal).
   * Idempotent: an already-acknowledged return is returned unchanged (no second movement).
   * Requires a resolvable product; unmatched items fail with a clear error instead of
   * being marked acknowledged with no stock movement.
   */
  /**
   * How many units of `productId` can still be returned from `jobId`:
   * issued to the job (stock ledger "job_consumption", keyed by job id or its inventory-request ids)
   * minus every return already filed for that job+product (pending or acknowledged).
   */
  static async getReturnableQty(
    db: Prisma.TransactionClient | typeof prisma,
    jobId: string,
    productId: string,
    excludeReturnId?: string
  ) {
    const requests = await db.inventoryRequest.findMany({ where: { jobId }, select: { id: true } });
    const refIds = [jobId, ...requests.map((r) => r.id)];
    const issued = await db.stockLedger.aggregate({
      where: { productId, refType: "job_consumption", direction: "out", refId: { in: refIds } },
      _sum: { qty: true },
    });
    const returned = await db.stockReturn.aggregate({
      where: { jobId, productId, ...(excludeReturnId ? { id: { not: excludeReturnId } } : {}) },
      _sum: { qtyReturned: true },
    });
    const issuedQty = Number(issued._sum.qty) || 0;
    const returnedQty = Number(returned._sum.qtyReturned) || 0;
    return { issuedQty, returnedQty, returnable: Math.max(0, Math.round((issuedQty - returnedQty) * 1000) / 1000) };
  }

  static async acknowledgeStockReturn(
    stockReturnId: string,
    storeKeeperName: string,
    opts?: { productId?: string | null; tx?: Prisma.TransactionClient; branchId?: string | null }
  ) {
    const run = async (tx: Prisma.TransactionClient) => {
      const stockReturn = await tx.stockReturn.findUnique({
        where: { id: stockReturnId },
        include: { job: true },
      });
      if (!stockReturn) throw new Error("Stock return record not found");
      // Restock lands in the return's branch (its own stamp, else the
      // job's, else the caller's); GL resolves inside that branch.
      const branchId =
        opts?.branchId ?? stockReturn.branchId ?? stockReturn.job.branchId ?? null;
      const cogsAccount = await AccountMappingService.resolveAccount({
        transactionType: "inventory_return_cogs",
        prismaClient: tx,
        branchId,
      });
      if (stockReturn.acknowledgedAt) {
        return stockReturn; // idempotent no-op
      }
      // Terminal-status guard (mirrors JobsService.recordStockReturn):
      // acknowledging a return restocks and reverses COGS — never against a
      // job whose billing is locked, or the customer stays billed for
      // material that came back.
      if (
        stockReturn.job.finalizedAt ||
        ["Finalized", "Verified", "Cancelled"].includes(stockReturn.job.status)
      ) {
        throw new Error(
          `Cannot acknowledge a stock return for Job ${stockReturn.job.jobNumber} in status '${stockReturn.job.status}': its billing is locked.`
        );
      }

      const product = await InventoryService.resolveReturnProduct(tx, {
        productId: opts?.productId || stockReturn.productId,
        item: stockReturn.item,
      });
      if (!product) {
        throw new Error(
          `Cannot acknowledge stock return: '${stockReturn.item}' does not match any warehouse product (by id, SKU or exact name). ` +
            `Select the product (productId) and retry — nothing was restocked.`
        );
      }

      const qty = Number(stockReturn.qtyReturned) || 0;
      if (qty <= 0) throw new Error("Stock return quantity must be greater than zero.");

      // Cap: cannot restock more than was issued to this job (minus other returns).
      const cap = await InventoryService.getReturnableQty(tx, stockReturn.jobId, product.id, stockReturn.id);
      if (qty > cap.returnable + 1e-9) {
        throw new Error(
          `Cannot acknowledge return of ${qty}x '${product.name}': only ${cap.returnable} unit(s) are returnable for this job ` +
            `(issued ${cap.issuedQty}, already returned/filed ${cap.returnedQty}).`
        );
      }

      // Claim the row first (guards concurrent double-acknowledge)
      const claimed = await tx.stockReturn.updateMany({
        where: { id: stockReturnId, acknowledgedAt: null },
        data: {
          acknowledgedBy: storeKeeperName,
          acknowledgedAt: new Date(),
          productId: product.id,
        },
      });
      if (claimed.count === 0) {
        return (await tx.stockReturn.findUnique({ where: { id: stockReturnId } }))!;
      }

      await tx.product.update({
        where: { id: product.id },
        data: { stockQuantity: { increment: qty } },
      });

      await tx.stockLedger.create({
        data: {
          productId: product.id,
          qty,
          direction: "in",
          refType: "stock_return",
          // refId stays jobId (field-allocation report in /api/inventory keys on it)
          refId: stockReturn.jobId,
          branchId,
          notes: `Returned from Job ${stockReturn.job.jobNumber} (return ${stockReturn.id}, ack by ${storeKeeperName})`,
        },
      });

      const value = Math.round(qty * product.costPrice * 100) / 100;
      if (value > 0) {
        const inventoryAccount = await InventoryService.stockAccountFor(tx, product, "inventory_return_asset", branchId);
        await AccountsPostingService.post({
          memo: `Stock return from Job ${stockReturn.job.jobNumber} (${qty}x ${product.name})`,
          refType: "inventory_return",
          refId: stockReturn.id,
          postedBy: storeKeeperName,
          lines: [
            { accountId: inventoryAccount.id, debit: value, credit: 0 },
            { accountId: cogsAccount.id, debit: 0, credit: value },
          ],
          tx,
        });
      }

      return (await tx.stockReturn.findUnique({ where: { id: stockReturnId } }))!;
    };

    if (opts?.tx) return run(opts.tx);
    return prisma.$transaction(run, { maxWait: 10000, timeout: 30000 });
  }

  /**
   * Process Goods Receipt (GRN) from Purchase Order.
   * Increments stock levels and posts Debit Inventory Asset / Credit Accounts Payable.
   */
  static async processGRN(
    poId: string,
    receivedBy: string,
    items: { productId: string; quantityReceived: number }[],
    branchId?: string | null
  ) {
    if (!receivedBy?.trim()) throw new Error("Received-by name is required.");
    if (!Array.isArray(items) || items.length === 0) throw new Error("At least one received item is required.");

    const normalized = items.map((item) => ({
      productId: item.productId,
      quantityReceived: Number(item.quantityReceived),
    }));
    if (normalized.some((item) => !item.productId || !Number.isFinite(item.quantityReceived) || item.quantityReceived <= 0)) {
      throw new Error("Every received item must have a product and a positive numeric quantity.");
    }
    if (new Set(normalized.map((item) => item.productId)).size !== normalized.length) {
      throw new Error("A product may appear only once in a goods receipt.");
    }

    const po = await prisma.purchaseOrder.findUnique({
      where: { id: poId },
      include: { items: true },
    });
    if (!po) throw new Error("Purchase Order not found");
    // Goods land in the PO's branch unless the caller names one explicitly.
    const grnBranchId = branchId ?? po.branchId ?? null;
    if (!RECEIVABLE_PO_STATUSES.includes(po.status)) {
      throw new Error(`Purchase Order ${po.poNumber} cannot receive goods in status '${po.status}'.`);
    }

    const products = await prisma.product.findMany({
      where: { id: { in: normalized.map((item) => item.productId) } },
    });
    const productById = new Map(products.map((product) => [product.id, product]));
    for (const item of normalized) {
      const product = productById.get(item.productId);
      if (!product) throw new Error(`Product '${item.productId}' was not found.`);
      const poItem = po.items.find((line) => line.productId === item.productId);
      if (!poItem) throw new Error(`Product '${product.name}' is not part of PO ${po.poNumber}.`);
      const remaining = Math.max(0, poItem.quantity - poItem.quantityReceived);
      if (item.quantityReceived > remaining + 1e-9) {
        throw new Error(`Cannot receive ${item.quantityReceived} of '${product.name}'; only ${remaining} remains on the PO.`);
      }
    }

    const totalReceiptValue = normalized.reduce(
      (sum, item) => sum + item.quantityReceived * productById.get(item.productId)!.costPrice,
      0
    );

    // Post to accounts: Debit Inventory Asset (1200, or 1210 for direct-sale goods), Credit GR/IR Clearing.
    // Valued at the PO unit cost (falls back to product cost) and the product cost moves to a moving average.
    const unitCostOf = (productId: string) => {
      const line = po.items.find((l) => l.productId === productId);
      return Number(line?.unitCost) > 0 ? Number(line!.unitCost) : productById.get(productId)!.costPrice;
    };
    const roundedValue = Math.round(normalized.reduce((s2, it) => s2 + it.quantityReceived * unitCostOf(it.productId), 0) * 100) / 100;
    void totalReceiptValue;
    const debitByAccount = new Map<string, number>();
    for (const it of normalized) {
      const acc = await InventoryService.stockAccountFor(prisma, productById.get(it.productId), "grn_receipt_asset", grnBranchId);
      debitByAccount.set(acc.id, Math.round(((debitByAccount.get(acc.id) || 0) + it.quantityReceived * unitCostOf(it.productId)) * 100) / 100);
    }
    const inventoryAccount = roundedValue > 0 ? true : null;
    const grirAccount = roundedValue > 0 ? await AccountMappingService.resolveAccount({ transactionType: "grn_receipt_clearing", branchId: grnBranchId }) : null;

    return prisma.$transaction(async (tx) => {
      const livePo = await tx.purchaseOrder.findUnique({ where: { id: poId }, include: { items: true } });
      if (!livePo || !RECEIVABLE_PO_STATUSES.includes(livePo.status)) {
        throw new Error(`Purchase Order ${po.poNumber} is no longer receivable.`);
      }
      for (const item of normalized) {
        const line = livePo.items.find((poItem) => poItem.productId === item.productId);
        const remaining = line ? Math.max(0, line.quantity - line.quantityReceived) : 0;
        if (!line || item.quantityReceived > remaining + 1e-9) {
          throw new Error("Purchase order quantities changed while the receipt was being prepared. Refresh and retry.");
        }
      }

      const grnNumber = await generateGrnNumber(tx);
      const grn = await tx.goodsReceipt.create({
        data: {
          grnNumber,
          poId,
          branchId: grnBranchId,
          receivedBy: receivedBy.trim(),
          items: {
            create: normalized.map((item) => {
              const poItem = livePo.items.find((line) => line.productId === item.productId)!;
              const product = productById.get(item.productId)!;
              return {
                poItemId: poItem.id,
                productId: item.productId,
                itemCode: product.sku,
                description: product.name,
                quantityReceived: item.quantityReceived,
                quantityAccepted: item.quantityReceived,
              };
            }),
          },
        },
        include: { items: true },
      });

      for (const item of normalized) {
        const poItem = livePo.items.find((line) => line.productId === item.productId)!;
        await tx.purchaseOrderItem.update({
          where: { id: poItem.id },
          data: { quantityReceived: { increment: item.quantityReceived } },
        });
        const liveProduct = await tx.product.findUnique({ where: { id: item.productId } });
        await tx.product.update({
          where: { id: item.productId },
          data: {
            stockQuantity: { increment: item.quantityReceived },
            costPrice: InventoryService.movingAverageCost(liveProduct?.stockQuantity || 0, liveProduct?.costPrice || 0, item.quantityReceived, unitCostOf(item.productId)),
          },
        });
        await tx.stockLedger.create({
          data: {
            productId: item.productId,
            qty: item.quantityReceived,
            direction: "in",
            refType: "grn",
            refId: grn.id,
            branchId: grnBranchId,
            notes: `Receipt under ${grnNumber} for PO ${po.poNumber}`,
          },
        });
      }

      if (roundedValue > 0 && inventoryAccount && grirAccount) {
        await AccountsPostingService.post({
          memo: `Goods receipt ${grnNumber} for PO ${po.poNumber} (${po.supplierName})`,
          refType: "grn_receipt",
          refId: grn.id,
          lines: [
            ...Array.from(debitByAccount.entries()).filter(([, v]) => v > 0).map(([accountId, v]) => ({ accountId, debit: v, credit: 0 })),
            { accountId: grirAccount.id, debit: 0, credit: Math.round(Array.from(debitByAccount.values()).reduce((a, b) => a + b, 0) * 100) / 100 },
          ],
          tx,
        });
      }

      const updatedItems = await tx.purchaseOrderItem.findMany({ where: { poId } });
      await tx.purchaseOrder.update({
        where: { id: poId },
        data: { status: updatedItems.every((line) => line.quantityReceived >= line.quantity) ? "fully_received" : "partially_received" },
      });
      return grn;
    }, { maxWait: 10000, timeout: 30000 });
  }

  /**
   * Alias for processGRN conforming to recordGrnStock naming
   */
  static async recordGrnStock(
    poId: string,
    items: { productId: string; quantityReceived: number }[],
    receivedBy: string = "Storekeeper",
    branchId?: string | null
  ) {
    return this.processGRN(poId, receivedBy, items, branchId);
  }

  /**
   * Add stock to an existing product (Direct Inward / Adjustment)
   */
  static async addStock(params: {
    productId: string;
    quantity: number;
    unitCost?: number;
    notes?: string;
    source?: string;
    /** Where the purchase was paid from: a cash/bank account code, or the AP account (2000) for credit purchases. */
    paidFromAccountCode?: string | null;
    /** Branch receiving the stock; ledger stamp + GL accounts resolve in it. */
    branchId?: string | null;
  }) {
    const { productId, quantity, unitCost, notes, source, paidFromAccountCode, branchId } = params;
    if (quantity <= 0) throw new Error("Quantity must be greater than 0");

    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new Error("Product not found");

    const effectiveCost = unitCost !== undefined && unitCost > 0 ? unitCost : product.costPrice;

    // Stock quantity, stock ledger and the GL entry are saved together: if the journal cannot be
    // posted (e.g. account not mapped) the stock is not changed either, so stock and GL never drift.
    return prisma.$transaction(async (tx) => {
      const live = await tx.product.findUnique({ where: { id: productId } });
      const updatedProduct = await tx.product.update({
        where: { id: productId },
        data: {
          stockQuantity: { increment: quantity },
          costPrice: InventoryService.movingAverageCost(live?.stockQuantity || 0, live?.costPrice || 0, quantity, effectiveCost),
        },
      });
      const ledger = await tx.stockLedger.create({
        data: {
          productId,
          qty: quantity,
          direction: "in",
          refType: "stock_in",
          branchId: branchId ?? null,
          notes: notes || `Direct stock added (${source || "Warehouse Restock"})`,
        },
      });
      // Debit Inventory Asset (stock_in_asset), Credit Cash / Bank (stock_in_disbursing)
      const totalVal = Math.round(quantity * effectiveCost * 100) / 100;
      if (totalVal > 0) {
        const inventoryAccount = await InventoryService.stockAccountFor(tx, product, "stock_in_asset", branchId);
        let cashAccount;
        if (paidFromAccountCode) {
          const ap = await AccountMappingService.resolveAccount({ transactionType: "ap_control", prismaClient: tx, branchId });
          cashAccount = currentAccountCode(String(paidFromAccountCode)) === ap.code || String(paidFromAccountCode) === ap.code
            ? ap
            : await AccountsPostingService.getCashBankAccountByCode(String(paidFromAccountCode), tx, branchId);
        } else {
          cashAccount = await AccountMappingService.resolveAccount({
            transactionType: "stock_in_disbursing",
            prismaClient: tx,
            branchId,
            branchStrict: true,
          });
        }
        await AccountsPostingService.post({
          memo: `Inventory stock inward for ${quantity}x ${product.name} (${source || "Direct Restock"})`,
          refType: "stock_in",
          refId: ledger.id,
          lines: [
            { accountId: inventoryAccount.id, debit: totalVal, credit: 0 },
            { accountId: cashAccount.id, debit: 0, credit: totalVal },
          ],
          tx,
        });
      }
      return { product: updatedProduct, ledger };
    });
  }

  /**
   * Create a new product with optional initial opening stock
   */
  static async createProduct(params: {
    sku: string;
    name: string;
    unit?: string;
    unitPrice: number;
    costPrice: number;
    stockQuantity: number;
    reorderLevel?: number;
    notes?: string;
    forDirectSale?: boolean;
    /** Branch the opening stock lands in (product itself stays shared). */
    branchId?: string | null;
  }) {
    const existing = await prisma.product.findUnique({ where: { sku: params.sku } });
    if (existing) throw new Error(`Product with SKU '${params.sku}' already exists.`);

    return prisma.$transaction(async (tx) => {
    const product = await tx.product.create({
      data: {
        sku: params.sku,
        name: params.name,
        unit: params.unit || "unit",
        unitPrice: Number(params.unitPrice) || 0,
        costPrice: Number(params.costPrice) || 0,
        stockQuantity: Number(params.stockQuantity) || 0,
        reorderLevel: Number(params.reorderLevel) || 5,
        forDirectSale: Boolean(params.forDirectSale),
      },
    });

    if (product.stockQuantity > 0) {
      await tx.stockLedger.create({
        data: {
          productId: product.id,
          qty: product.stockQuantity,
          direction: "in",
          refType: "opening_stock",
          branchId: params.branchId ?? null,
          notes: params.notes || "Initial opening stock upon product creation",
        },
      });

      // Debit Inventory Asset (opening_stock_asset), Credit Opening Equity (opening_stock_equity)
      const totalVal = Math.round(product.stockQuantity * product.costPrice * 100) / 100;
      if (totalVal > 0) {
        const inventoryAccount = await InventoryService.stockAccountFor(tx, product, "opening_stock_asset", params.branchId);
        const capitalAccount = await AccountMappingService.resolveAccount({ transactionType: "opening_stock_equity", prismaClient: tx, branchId: params.branchId });
        await AccountsPostingService.post({
          memo: `Initial opening inventory asset for ${product.name} (${product.sku})`,
          refType: "opening_stock",
          refId: product.id,
          lines: [
            { accountId: inventoryAccount.id, debit: totalVal, credit: 0 },
            { accountId: capitalAccount.id, debit: 0, credit: totalVal },
          ],
          tx,
        });
      }
    }

    return product;
    });
  }

  /**
   * Set or adjust Opening Stock balance for an inventory item.
   * Records opening_stock in StockLedger and posts balanced GAAP entry:
   * Debit 1200 (Inventory Asset; 1210 for direct-sale goods)
   * Credit 3900 (Opening Balance Equity)
   */
  static async setOpeningStock(params: {
    productId: string;
    quantity: number;
    unitCost?: number;
    notes?: string;
    openingDate?: string;
    /** Branch declaring the opening stock; one opening declaration per branch. */
    branchId?: string | null;
  }) {
    const { productId, quantity, unitCost, notes, openingDate, branchId } = params;
    if (quantity <= 0) throw new Error("Opening stock quantity must be greater than 0");

    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new Error("Product not found");

    const effectiveCost = unitCost !== undefined && unitCost > 0 ? unitCost : product.costPrice;

    return prisma.$transaction(async (tx) => {
    // Opening stock is a ONE-TIME declaration: this function ADDS the
    // quantity (and posts the equity entry) on every call, so a repeat
    // submission double-counted both stock and GL. Later corrections go
    // through stock adjustments, not a second opening balance.
    const priorOpening = await tx.stockLedger.findFirst({
      where: {
        productId,
        refType: "opening_stock",
        // One opening declaration per branch (legacy null rows are Main's);
        // no branchId keeps the old company-wide one-time rule.
        ...(await InventoryService.branchLedgerWhere(branchId)),
      },
      select: { id: true },
    });
    if (priorOpening) {
      throw new Error(
        `Opening stock has already been declared for '${product.name}'. Use a stock adjustment to correct it.`
      );
    }
    // 1. Increment product stockQuantity and update cost price
    const live = await tx.product.findUnique({ where: { id: productId } });
    const updatedProduct = await tx.product.update({
      where: { id: productId },
      data: {
        stockQuantity: { increment: quantity },
        costPrice: InventoryService.movingAverageCost(live?.stockQuantity || 0, live?.costPrice || 0, quantity, effectiveCost),
      },
    });

    // 2. Add Stock Ledger entry
    const entryDate = openingDate ? new Date(openingDate) : new Date();
    const ledger = await tx.stockLedger.create({
      data: {
        productId,
        qty: quantity,
        direction: "in",
        refType: "opening_stock",
        branchId: branchId ?? null,
        notes: notes || `Opening stock balance declared as of ${pktDateString(entryDate)}`,
        createdAt: entryDate,
      },
    });

    // 3. Post to Accounts: Debit 1200/1210 (Inventory Asset), Credit 3900 (Opening Balance Equity) via AccountMappingService
    {
      const inventoryAccount = await InventoryService.stockAccountFor(tx, product, "opening_stock_asset", branchId);
      const capitalAccount = await AccountMappingService.resolveAccount({ transactionType: "opening_stock_equity", prismaClient: tx, branchId });
      const totalVal = Math.round(quantity * effectiveCost * 100) / 100;
      if (totalVal > 0) {
        await AccountsPostingService.post({
          memo: `Opening inventory balance for ${quantity}x ${product.name} (${product.sku})`,
          refType: "opening_stock",
          refId: ledger.id,
          lines: [
            { accountId: inventoryAccount.id, debit: totalVal, credit: 0 },
            { accountId: capitalAccount.id, debit: 0, credit: totalVal },
          ],
          date: entryDate,
          tx,
        });
      }
    }

    return { product: updatedProduct, ledger };
    });
  }
}


