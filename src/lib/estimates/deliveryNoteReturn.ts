import { prisma } from "@/lib/prisma";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { InventoryService } from "@/lib/services/InventoryService";
import { EstimatesError, normalizeItems, totalsOf, round2, str } from "./items";
import type { EstimatesActor } from "./service";
import { nextSalesDocNumber } from "./salesDocSequence";

/**
 * Delivery Note Return (DNR-YYYY-NNNN) — 2026-12-24, VIDEO-REVIEW
 * item 2: a named Sales document (handwritten flow under Delivery
 * Challan; LightCloud Sales nav; invoice row menu "Convert to
 * delivery note return"), distinct from Sales Return / credit note.
 *
 * What it is: the PHYSICAL return document — goods that were delivered
 * (against a delivery challan and/or an invoice) come back to the
 * store, are received, and restock. What it is NOT: money. No credit
 * note, no AR movement — that stays Sales Return
 * (ReturnsService.createSalesReturn), so the two can never double-
 * credit a customer. Raise the credit note separately if money is due.
 *
 * Stock safety (the phantom-stock trap, modules 01/02): today the
 * estimates DC/invoice path deducts nothing, and the sales agent is
 * adding invoice deduction. Either way this document restocks ONLY
 * against proven stock-out ledger rows for its source invoice/challan
 * (refType sales_invoice / delivery_challan / job_consumption),
 * capped net of quantities already restocked by credit notes
 * (sales_return) and earlier DNRs. No proven out-movement = received
 * with restockedQty 0 and an explicit note, never invented stock.
 * Damaged lines never restock. Coordination: ReturnsService must
 * likewise count delivery_note_return restocks in its cap (flagged
 * in build-23-recurring.md) or a credit note after a DNR could
 * restock the same goods twice on non-job invoices.
 *
 * Lifecycle: draft -> received (restock + GL Dr Inventory/Cr COGS at
 * cost, mirroring ReturnsService) ; draft -> cancelled. A received
 * DNR cannot be cancelled (that would need a stock/GL reversal —
 * raise an adjustment instead). Receive is idempotent.
 */

const db: any = prisma;
const CONDITIONS = ["restockable", "damaged"];
const OUT_REF_TYPES = ["sales_invoice", "delivery_challan", "job_consumption"];

interface DnrLine {
  productId: string | null;
  description: string;
  unit: string;
  quantity: number;
  unitRate: number;
  amount: number;
  condition: string;
  sortOrder: number;
}

function parseLines(raw: unknown): DnrLine[] {
  const items = normalizeItems(raw, { required: true });
  const rawArr = Array.isArray(raw) ? raw : [];
  return items.map((i, idx) => {
    const condition = str(rawArr[idx]?.condition) || "restockable";
    if (!CONDITIONS.includes(condition))
      throw new EstimatesError(400, `Item ${idx + 1}: condition must be restockable or damaged.`);
    return {
      productId: str(rawArr[idx]?.productId) || null,
      description: i.description,
      unit: i.unit,
      quantity: i.quantity,
      unitRate: i.unitRate,
      amount: i.amount,
      condition,
      sortOrder: i.sortOrder,
    };
  });
}

function snapshotLines(rows: any[]): DnrLine[] {
  return (rows || []).map((r: any, i: number) => ({
    productId: r.productId || null,
    description: r.description,
    unit: r.unit || "job",
    quantity: Number(r.quantity) || 0,
    unitRate: Number(r.unitRate) || 0,
    amount: round2(Number(r.amount) || 0),
    condition: "restockable",
    sortOrder: r.sortOrder ?? i,
  }));
}

/**
 * Cumulative cap against the source document, per description+unit:
 * goods returned on live (draft/received) DNRs for the same challan
 * or invoice can never exceed what that document delivered/billed.
 */
async function assertWithinSource(
  tx: any,
  source: { challanId: string | null; invoiceId: string | null },
  sourceItems: any[],
  lines: DnrLine[]
) {
  if (!source.challanId && !source.invoiceId) return;
  const prior = await tx.deliveryNoteReturn.findMany({
    where: {
      status: { not: "cancelled" },
      OR: [
        ...(source.challanId ? [{ challanId: source.challanId }] : []),
        ...(source.invoiceId ? [{ invoiceId: source.invoiceId }] : []),
      ],
    },
    include: { items: true },
  });
  const key = (description: string, unit: string) =>
    `${description.trim().toLowerCase()}|${unit.trim().toLowerCase()}`;
  const delivered = new Map<string, number>();
  for (const it of sourceItems)
    delivered.set(key(it.description, it.unit || "job"), (delivered.get(key(it.description, it.unit || "job")) || 0) + (Number(it.quantity) || 0));
  const already = new Map<string, number>();
  for (const doc of prior)
    for (const it of doc.items || [])
      already.set(key(it.description, it.unit || "job"), (already.get(key(it.description, it.unit || "job")) || 0) + (Number(it.quantity) || 0));
  for (const line of lines) {
    const k = key(line.description, line.unit);
    const cap = delivered.get(k);
    if (cap === undefined)
      throw new EstimatesError(
        400,
        `"${line.description}" (${line.unit}) is not on the source document — a delivery note return can only return what was delivered/billed.`
      );
    const used = already.get(k) || 0;
    if (used + line.quantity > cap + 1e-9)
      throw new EstimatesError(
        409,
        `Cannot return ${line.quantity} x ${line.description}: ${cap} delivered/billed, ${used} already on earlier delivery note returns.`,
        "RETURN_EXCEEDS_SOURCE"
      );
    already.set(k, used + line.quantity);
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listDeliveryNoteReturns(params: URLSearchParams) {
  const where: any = {};
  const status = str(params.get("status"));
  const customerId = str(params.get("customerId"));
  const challanId = str(params.get("challanId"));
  const invoiceId = str(params.get("invoiceId"));
  const q = str(params.get("q") || params.get("search"));
  if (status) where.status = status;
  if (customerId) where.customerId = customerId;
  if (challanId) where.challanId = challanId;
  if (invoiceId) where.invoiceId = invoiceId;
  if (q)
    where.OR = [
      { returnNumber: { contains: q, mode: "insensitive" } },
      { customerName: { contains: q, mode: "insensitive" } },
    ];
  const returns = await db.deliveryNoteReturn.findMany({
    where,
    include: { items: { orderBy: { sortOrder: "asc" } } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return {
    returns,
    summary: {
      draft: returns.filter((r: any) => r.status === "draft").length,
      received: returns.filter((r: any) => r.status === "received").length,
      cancelled: returns.filter((r: any) => r.status === "cancelled").length,
    },
  };
}

export async function deliveryNoteReturnDetail(id: string) {
  if (!id) throw new EstimatesError(400, "id is required.");
  const doc = await db.deliveryNoteReturn.findUnique({
    where: { id },
    include: { items: { orderBy: { sortOrder: "asc" } } },
  });
  if (!doc) throw new EstimatesError(404, "Delivery note return not found.");
  return { deliveryNoteReturn: doc };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Create a DNR from a challan, an invoice (LightCloud "convert to
 * delivery note return"), both, or standalone customer + lines.
 * Lines default to a full snapshot of the source; pass items[] for a
 * partial return.
 */
export async function createDeliveryNoteReturn(actor: EstimatesActor, body: any) {
  const reason = str(body.reason);
  if (reason.length < 3)
    throw new EstimatesError(400, "A reason is required for a delivery note return.");
  const challanId = str(body.challanId) || null;
  const invoiceId = str(body.invoiceId) || null;

  const doc = await db.$transaction(async (tx: any) => {
    let challan: any = null;
    let invoice: any = null;
    if (challanId) {
      challan = await tx.deliveryChallan.findUnique({
        where: { id: challanId },
        include: { items: { orderBy: { sortOrder: "asc" } } },
      });
      if (!challan) throw new EstimatesError(404, "Delivery challan not found.");
      if (challan.status === "cancelled")
        throw new EstimatesError(409, `Challan ${challan.challanNumber} is cancelled.`);
    }
    if (invoiceId) {
      invoice = await tx.invoice.findUnique({
        where: { id: invoiceId },
        include: { items: { orderBy: { sortOrder: "asc" } } },
      });
      if (!invoice) throw new EstimatesError(404, "Invoice not found.");
      if (invoice.status === "cancelled")
        throw new EstimatesError(409, `Invoice ${invoice.invoiceNumber} is cancelled.`);
    }
    if (challan && invoice && challan.customerId && invoice.customerId && challan.customerId !== invoice.customerId)
      throw new EstimatesError(400, "Challan and invoice belong to different customers.");

    const sourceItems = challan?.items?.length ? challan.items : invoice?.items || [];
    const lines: DnrLine[] =
      body.items !== undefined && body.items !== null
        ? parseLines(body.items)
        : snapshotLines(sourceItems);
    if (lines.length === 0)
      throw new EstimatesError(400, "At least one returned item is required.");
    await assertWithinSource(tx, { challanId, invoiceId }, sourceItems, lines);

    let customerId: string | null = str(body.customerId) || challan?.customerId || invoice?.customerId || null;
    let customerName = str(body.customerName) || challan?.customerName || invoice?.customerName || "";
    if (customerId) {
      const customer = await tx.customer.findUnique({
        where: { id: customerId },
        select: { id: true, name: true },
      });
      if (!customer) throw new EstimatesError(400, "Customer not found for customerId.");
      customerId = customer.id;
      customerName = customerName || customer.name;
    }
    if (!customerName)
      throw new EstimatesError(400, "customerId or customerName is required (or a challan/invoice source).");

    // Validate product links up front so receive never half-posts.
    for (const line of lines) {
      if (!line.productId) continue;
      const product = await tx.product.findUnique({
        where: { id: line.productId },
        select: { id: true },
      });
      if (!product) throw new EstimatesError(400, `Product not found for "${line.description}".`);
    }

    const returnNumber = await nextSalesDocNumber(tx, "DNR", "deliveryNoteReturn", "returnNumber");
    const { subtotal } = totalsOf(
      lines.map((l) => ({ ...l, sourceItemId: (l as any).sourceItemId ?? null, costRate: 0, costAmount: 0, category: null, section: null }))
    );
    return tx.deliveryNoteReturn.create({
      data: {
        returnNumber,
        customerId,
        customerName,
        challanId,
        invoiceId,
        siteAddress: str(body.siteAddress) || challan?.siteAddress || null,
        status: "draft",
        reason,
        notes: str(body.notes) || null,
        totalAmount: subtotal,
        createdById: actor.id || null,
        createdByName: actor.name || null,
        items: { create: lines },
      },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
  });
  return { deliveryNoteReturn: doc };
}

/**
 * Receive the goods into the store: restock capped at proven
 * stock-out for the source (see header), GL Dr Inventory / Cr COGS
 * at cost for what actually restocks. Idempotent on re-receive.
 */
export async function receiveDeliveryNoteReturn(actor: EstimatesActor, body: any) {
  const id = str(body.id || body.deliveryNoteReturnId);
  if (!id) throw new EstimatesError(400, "id is required.");

  // Snapshot only to choose canonical lock keys (H-2): two DNRs against
  // one invoice/challan, or DNR vs sales-return credit note, must
  // serialize on the SOURCE document, not just this DNR row.
  const pre = await db.deliveryNoteReturn.findUnique({
    where: { id },
    select: { invoiceId: true, challanId: true },
  }).catch(() => null);
  const result = await db.$transaction(
    async (tx: any) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '20s'`);
      if (pre?.invoiceId)
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `invoice_money:${pre.invoiceId}`);
      if (pre?.challanId)
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `challan_return:${pre.challanId}`);
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `dnr_receive:${id}`);
      const doc = await tx.deliveryNoteReturn.findUnique({
        where: { id },
        include: { items: { orderBy: { sortOrder: "asc" } } },
      });
      if (!doc) throw new EstimatesError(404, "Delivery note return not found.");
      if (doc.status === "received") return { deliveryNoteReturn: doc, alreadyReceived: true };
      if (doc.status === "cancelled")
        throw new EstimatesError(409, `${doc.returnNumber} is cancelled and cannot be received.`);

      const invoice = doc.invoiceId
        ? await tx.invoice.findUnique({ where: { id: doc.invoiceId }, select: { id: true, jobId: true } })
        : null;
      const outRefIds = [doc.invoiceId, doc.challanId, invoice?.jobId].filter(Boolean) as string[];

      const restocked: Array<{ productId: string; qty: number; cost: number }> = [];
      for (const item of doc.items) {
        let restockQty = 0;
        let note: string;
        if (item.condition === "damaged") {
          note = "Damaged — received, not restocked.";
        } else if (!item.productId) {
          note = "No product linked — received, stock unchanged.";
        } else if (outRefIds.length === 0) {
          note = "No challan/invoice source — no stock-out trail, not restocked.";
        } else {
          const out = await tx.stockLedger.aggregate({
            where: {
              productId: item.productId,
              direction: "out",
              refType: { in: OUT_REF_TYPES },
              refId: { in: outRefIds },
            },
            _sum: { qty: true },
          });
          const outQty = out._sum.qty || 0;
          const cnIn = doc.invoiceId
            ? await tx.stockLedger.aggregate({
                where: {
                  productId: item.productId,
                  direction: "in",
                  refType: "sales_return",
                  refId: doc.invoiceId,
                },
                _sum: { qty: true },
              })
            : { _sum: { qty: 0 } };
          const priorDnrs = await tx.deliveryNoteReturn.findMany({
            where: {
              id: { not: doc.id },
              status: "received",
              OR: [
                ...(doc.challanId ? [{ challanId: doc.challanId }] : []),
                ...(doc.invoiceId ? [{ invoiceId: doc.invoiceId }] : []),
              ],
            },
            include: { items: { where: { productId: item.productId } } },
          });
          const priorRestocked = priorDnrs.reduce(
            (s: number, d: any) =>
              s + (d.items || []).reduce((a: number, i: any) => a + (Number(i.restockedQty) || 0), 0),
            0
          );
          const inThisDoc = restocked
            .filter((r) => r.productId === item.productId)
            .reduce((s, r) => s + r.qty, 0);
          const returnable = Math.max(0, outQty - (cnIn._sum.qty || 0) - priorRestocked - inThisDoc);
          restockQty = Math.min(Number(item.quantity) || 0, returnable);
          note =
            outQty <= 0
              ? doc.challanId
                ? "Received before invoicing — stock unchanged (nothing was deducted yet); this quantity nets out of the challan/estimate/sale-order invoice so returned goods are not billed or deducted."
                : "No stock was deducted for the source document — received, stock unchanged (no phantom restock)."
              : restockQty >= (Number(item.quantity) || 0)
                ? "Restocked in full against the source stock-out."
                : `Restocked ${restockQty} of ${item.quantity} — capped at the source stock-out net of earlier returns.`;
        }

        if (restockQty > 0 && item.productId) {
          const product = await tx.product.findUnique({ where: { id: item.productId } });
          if (!product) throw new EstimatesError(400, `Product not found for "${item.description}".`);
          const cost = round2(restockQty * (Number(product.costPrice) || 0));
          await tx.product.update({
            where: { id: product.id },
            data: { stockQuantity: { increment: restockQty } },
          });
          await tx.stockLedger.create({
            data: {
              productId: product.id,
              qty: restockQty,
              direction: "in",
              refType: "delivery_note_return",
              refId: doc.id,
              notes: `${doc.returnNumber}: ${doc.reason}`,
            },
          });
          if (cost > 0) {
            const invAcc = await InventoryService.stockAccountFor(tx, product, "inventory_return_asset");
            const cogsAcc = await AccountMappingService.resolveAccount({
              transactionType: product.forDirectSale ? "pos_cogs_expense" : "inventory_return_cogs",
              prismaClient: tx,
            });
            await AccountsPostingService.post({
              memo: `${doc.returnNumber}: ${restockQty} x ${product.name} returned to stock`,
              refType: "delivery_note_return_stock",
              refId: doc.id,
              postedBy: actor.name || "Delivery Note Return",
              actorRole: actor.role,
              lines: [
                { accountId: invAcc.id, debit: cost, credit: 0 },
                { accountId: cogsAcc.id, debit: 0, credit: cost },
              ],
              tx,
            });
          }
          restocked.push({ productId: item.productId, qty: restockQty, cost });
        }
        await tx.deliveryNoteReturnItem.update({
          where: { id: item.id },
          data: { restockedQty: restockQty, stockTrailNote: note },
        });
      }

      const updated = await tx.deliveryNoteReturn.update({
        where: { id: doc.id },
        data: {
          status: "received",
          receivedAt: new Date(),
          receivedByName: actor.name || null,
        },
        include: { items: { orderBy: { sortOrder: "asc" } } },
      });
      return { deliveryNoteReturn: updated, restocked, alreadyReceived: false };
    },
    { maxWait: 10000, timeout: 30000 }
  );
  return result;
}

export async function cancelDeliveryNoteReturn(actor: EstimatesActor, body: any) {
  const id = str(body.id || body.deliveryNoteReturnId);
  if (!id) throw new EstimatesError(400, "id is required.");
  const doc = await db.$transaction(async (tx: any) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `dnr_receive:${id}`);
    const existing = await tx.deliveryNoteReturn.findUnique({ where: { id } });
    if (!existing) throw new EstimatesError(404, "Delivery note return not found.");
    if (existing.status === "received")
      throw new EstimatesError(
        409,
        `${existing.returnNumber} is already received into stock and cannot be cancelled; correct stock with an inventory adjustment.`
      );
    if (existing.status === "cancelled") return existing;
    return tx.deliveryNoteReturn.update({
      where: { id },
      data: { status: "cancelled" },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
  });
  return { deliveryNoteReturn: doc };
}
