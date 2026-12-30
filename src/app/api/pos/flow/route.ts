export const dynamic = "force-dynamic";
/**
 * POS AC Hub flow API (2026-12-16). One action endpoint for the 12-step flow:
 * shift -> quotation -> booking/advance/reserve -> sale -> split payment ->
 * FBR invoice -> delivery/serials/gate pass -> installation job -> warranty
 * -> returns/credit note -> recoveries ageing -> Z close/variance/deposit.
 * Server role gates per action; every create/edit/approve/print audit-logged;
 * posted invoices are never edited (correction only by return/credit note).
 */
import { NextRequest, NextResponse } from "next/server";
import { posCatalogGuard, posWriteGuard } from "@/lib/pos/posFlag";
import { prisma } from "@/lib/prisma";
import { apiErrorResponse } from "@/lib/apiError";
import { requirePermission, actorHasPermission } from "@/lib/auth/erpActor";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { InventoryService } from "@/lib/services/InventoryService";
import { SubLedgerService } from "@/lib/services/SubLedgerService";
import { loadPosSettings, ensurePosAccounts, priceCart, docNumber, posAudit, tenderMapping, r2, PosSettings, sanitizePosSettings, parsePosDate, pktDueDate, posCreditExposure, posOverdueCount } from "@/lib/pos/posFlow";
import { canSeeCosts } from "@/lib/auth/exposure";
import { withClientIdempotency, peekBodyAction } from "@/lib/idempotency";
import { pktDateString } from "@/lib/pktTime";

const db: any = prisma;
const err = (msg: string, status = 400, extra: any = {}) => NextResponse.json({ error: msg, ...extra }, { status });

async function accountFor(type: string, tx?: any) {
  return AccountMappingService.resolveAccount({ transactionType: type, prismaClient: tx || prisma } as any);
}
async function openSession() {
  return db.posRegisterSession.findFirst({ where: { status: "open" }, orderBy: { openedAt: "desc" } });
}
async function reservedQty(productId: string, excludeBookingId?: string, client: any = db) {
  const items = await client.posBookingItem.findMany({
    where: { productId, booking: { status: { in: ["reserved", "partially_sold"] }, ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}) } },
    select: { reservedQty: true, soldQty: true },
  });
  return items.reduce((s: number, i: any) => s + Math.max(0, i.reservedQty - i.soldQty), 0);
}

const TENDER_METHODS = ["cash", "card", "bank", "cheque"];
const hasAny = (actor: any, perms: string[]) => perms.some((x) => actorHasPermission(actor, x));

/** Row lock inside a transaction (audit C4): serialises concurrent
 *  sale/booking/return/delivery/session mutations on the same document so
 *  the in-transaction re-reads below cannot race. Table names are internal
 *  literals only. */
async function lockRow(tx: any, table: string, id: string) {
  await tx.$queryRawUnsafe(`SELECT id FROM "${table}" WHERE id = $1 FOR UPDATE`, id);
}
async function lockProducts(tx: any, productIds: string[]) {
  for (const id of [...new Set(productIds)].sort()) await lockRow(tx, "Product", id);
}

/** Aggregate duplicate product lines (audit D2): stock claims, reservation
 *  checks and serial counts must see the summed quantity, not each line
 *  against the full balance. */
function aggregateQty(lines: any[]) {
  const m = new Map<string, number>();
  for (const l of lines) if (l.productId) m.set(l.productId, r2((m.get(l.productId) || 0) + l.quantity));
  return m;
}

/** Validate tender rows (audit H1): known methods only; card/bank need a
 *  reference, cheques need number + bank + date. Returns an error string. */
function tenderError(rows: any[]): string | null {
  for (const p of rows) {
    const m = String(p.method || "");
    if (!TENDER_METHODS.includes(m)) return `Unsupported payment method ${m || "(blank)"}`;
    if (!Number.isFinite(Number(p.amount)) || Number(p.amount) <= 0) return "Every payment amount must be above zero";
    if ((m === "card" || m === "bank") && !String(p.reference || "").trim()) return `${m === "card" ? "Card" : "Bank transfer"} payment needs a reference`;
    if (m === "cheque" && (!String(p.reference || "").trim() || !String(p.bankName || "").trim() || !p.chequeDate)) return "Cheque payment needs cheque number, bank name and cheque date";
    if (m === "cheque" && !parsePosDate(p.chequeDate)) return "Cheque date is not a valid date";
  }
  return null;
}

/** Sequential FBR-style number PREFIX-YYYY-000001 (audit H2), generated
 *  inside the caller's transaction under an advisory lock so concurrent
 *  sales cannot pick the same number; the unique column is the backstop. */
async function nextSequential(tx: any, model: string, field: string, prefix: string) {
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `posseq:${model}:${field}:${prefix}`);
  const year = pktDateString().slice(0, 4);
  const head = `${prefix}-${year}-`;
  const rows = await tx[model].findMany({ where: { [field]: { startsWith: head } }, select: { [field]: true } });
  let max = 0;
  for (const r of rows) {
    const suffix = String(r[field]).slice(head.length);
    // A manually typed FBR-YYYY-9999999 must not permanently inflate the
    // local sequence (audit M-29): local numbers are exactly 6 digits.
    if (!/^\d{6}$/.test(suffix)) continue;
    const n = parseInt(suffix, 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${head}${String(max + 1).padStart(6, "0")}`;
}

/** Does a bound approval cover a gate? (audit C1) Type, customer, ceilings
 *  and expiry must all match; consumption is claimed in the sale tx. */
function approvalCovers(approval: any, gate: "discount" | "credit", ctx: { customerId?: string | null; percent?: number; amount?: number; requestedBy?: string }) {
  if (!approval || approval.status !== "approved" || approval.consumedAt) return false;
  if (approval.expiresAt && new Date(approval.expiresAt) < new Date()) return false;
  // Audit H-7: a credit approval NEVER waives the discount gate, and one
  // approval waives one gate only.
  if (gate === "discount" && !["discount", "below_min"].includes(approval.type)) return false;
  if (gate === "credit" && approval.type !== "credit") return false;
  if ((approval.customerId || null) !== (ctx.customerId || null)) return false;
  // Audit M-25: only the salesman who requested it may spend it.
  if (ctx.requestedBy && approval.requestedBy && approval.requestedBy !== ctx.requestedBy) return false;
  if (gate === "credit") {
    return ctx.amount === undefined || Number(approval.amount || 0) + 0.01 >= ctx.amount;
  }
  // Discount: check the ceiling(s) actually requested — percent-only and
  // amount-only approvals both work; if both were requested both must cover.
  const pct = Number(approval.percent || 0);
  const amt = Number(approval.amount || 0);
  if (pct <= 0 && amt <= 0) return false;
  if (pct > 0 && ctx.percent !== undefined && pct + 0.01 < ctx.percent) return false;
  if (amt > 0 && ctx.amount !== undefined && amt + 0.01 < ctx.amount) return false;
  return true;
}

/** Payout (refund) tender -> mapping. A refund BY cheque credits bank
 *  (we issue the cheque), never Cheques in Clearing; an advance share
 *  re-credits Customer Advances; a WHT share credits WHT receivable. */
function payoutMapping(method: string): string {
  switch (method) {
    case "cash": return "pos_counter_cash";
    case "card": return "pos_card_clearing";
    case "bank": case "cheque": case "transfer": return "pos_sale_bank";
    case "advance": return "pos_customer_advances";
    case "wht": return "wht_receivable";
    default: throw new Error(`Unsupported refund method: ${method}`);
  }
}

/** Allocate a payout pro-rata across money actually received (audit C-4):
 *  sale + advance + recovery tenders that are received/cleared, plus WHT
 *  withheld, net of prior refund payouts per method. Pending/bounced
 *  cheques are not received money and never fund a cash payout. Any
 *  remainder (received < payout) falls to cash only up to the cash cap
 *  already applied — callers must surface it; here it is returned so the
 *  caller can fail closed instead of inventing money. */
function allocatePayout(payments: any[], payout: number) {
  const received = new Map<string, number>();
  for (const p of payments) {
    if (["sale", "advance", "recovery"].includes(p.kind) && ["received", "cleared"].includes(p.status)) {
      const m = p.method === "advance" ? "advance" : p.method;
      received.set(m, r2((received.get(m) || 0) + Number(p.amount || 0)));
      if (Number(p.whtAmount || 0) > 0) received.set("wht", r2((received.get("wht") || 0) + Number(p.whtAmount)));
    }
    if (p.kind === "refund" && p.status === "refunded") {
      const m = p.method === "advance" ? "advance" : p.method;
      received.set(m, r2((received.get(m) || 0) - Number(p.amount || 0)));
    }
  }
  for (const [k, v] of received) if (v <= 0) received.delete(k);
  const totalReceived = r2([...received.values()].reduce((a, b) => a + b, 0));
  const parts: Array<{ method: string; amount: number }> = [];
  if (payout <= 0) return { parts, remainder: 0, totalReceived };
  let allocated = 0;
  const entries = [...received.entries()];
  entries.forEach(([method, cap], idx) => {
    const share = idx === entries.length - 1
      ? r2(Math.min(cap, payout - allocated))
      : r2(Math.min(cap, totalReceived > 0 ? (payout * cap) / totalReceived : 0));
    if (share > 0) { parts.push({ method, amount: share }); allocated = r2(allocated + share); }
  });
  // Rounding/cap remainder: top up methods that still have headroom.
  let remainder = r2(payout - allocated);
  if (remainder > 0) {
    for (const part of parts) {
      const headroom = r2((received.get(part.method) || 0) - part.amount);
      const add = Math.min(headroom, remainder);
      if (add > 0) { part.amount = r2(part.amount + add); remainder = r2(remainder - add); }
      if (remainder <= 0) break;
    }
  }
  return { parts, remainder: Math.max(0, remainder), totalReceived };
}

/** Increment register tender totals for non-sale money (audit M-21):
 *  booking advances and recoveries count toward card/bank/cheque totals,
 *  cash toward cashInTotal. Guarded on the session still being open. */
async function sessionTenderTotals(tx: any, sessionId: string | null, rows: Array<{ method: string; amount: number }>, sign: 1 | -1) {
  if (!sessionId || !rows.length) return;
  const sum = (m: string) => r2(rows.filter((r) => r.method === m).reduce((a, r) => a + Number(r.amount || 0), 0)) * sign;
  const data: any = {};
  if (sum("card")) data.cardTotal = { increment: sum("card") };
  if (sum("bank")) data.bankTotal = { increment: sum("bank") };
  if (sum("cheque")) data.chequeTotal = { increment: sum("cheque") };
  if (sign > 0 && sum("cash")) data.cashInTotal = { increment: sum("cash") };
  if (sign < 0 && sum("cash")) data.refundsTotal = { increment: -sum("cash") };
  if (!Object.keys(data).length) return;
  const upd = await tx.posRegisterSession.updateMany({ where: { id: sessionId, status: "open" }, data });
  if (upd.count !== 1) throw new Error("Register was closed during this transaction — reopen the shift and retry");
}

/** Validate a branch label against Settings locations (audit M-24). */
function branchError(branch: any, settings: PosSettings): string | null {
  if (branch === undefined || branch === null || branch === "") return null;
  return settings.locations.includes(String(branch)) ? null : `Branch/location must be one of: ${settings.locations.join(", ")}`;
}

/** Normalise + price cart lines from the client against the price list. */
async function buildLines(rawItems: any[], opts: { allowCustomPrice?: boolean } = {}) {
  if (!Array.isArray(rawItems) || !rawItems.length) throw new Error("Add at least one line");
  const productIds = rawItems.filter((i) => i.productId).map((i) => String(i.productId));
  const products = productIds.length ? await db.product.findMany({ where: { id: { in: productIds } } }) : [];
  const byId = new Map<string, any>(products.map((p: any) => [p.id, p]));
  const lines: any[] = [];
  for (const raw of rawItems) {
    const qty = Number(raw.quantity);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 100000) throw new Error("Every line needs a quantity above zero (max 100,000)");
    if (raw.productId) {
      const p = byId.get(String(raw.productId));
      if (!p) throw new Error("A cart product no longer exists");
      // Server-side pricing (audit C3): the catalog price is authoritative.
      // A custom price is honoured ONLY for lines derived server-side from
      // an approved quotation/booking (allowCustomPrice), never from the
      // client's cart — otherwise the discount gate measures against a
      // price the salesman chose himself.
      const unitPrice = opts.allowCustomPrice && raw.unitPrice !== undefined && raw.unitPrice !== null && raw.unitPrice !== "" ? Number(raw.unitPrice) : Number(p.unitPrice);
      if (p.isSerialized && !Number.isInteger(qty)) throw new Error(`"${p.name}" is a serialized unit — quantity must be a whole number`);
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        throw new Error(`"${p.name}" has no selling price (PKR 0 items cannot be sold). Set it in Price List first.`);
      }
      lines.push({
        productId: p.id, description: p.name, quantity: qty, unitPrice: r2(unitPrice),
        discountAmount: r2(Math.min(Math.max(0, Number(raw.discountAmount) || 0), qty * unitPrice)),
        withInstallation: !!raw.withInstallation,
        // Installation charge sanity cap (audit M-26): never above the
        // unit's own price — tax-base shifting via inflated installation
        // charges is blocked; a genuine higher charge needs the price list.
        installationCharge: r2(Math.min(unitPrice, Math.max(0, Number(raw.installationCharge) || 0))),
        lineType: "product", minPrice: Number(p.minPrice) || 0, costPrice: Number(p.costPrice) || 0,
        isSerialized: !!p.isSerialized, forDirectSale: !!p.forDirectSale, unit: p.unit, sku: p.sku,
      });
    } else {
      const unitPrice = Number(raw.unitPrice);
      if (!String(raw.description || "").trim()) throw new Error("Service lines need a description");
      if (!Number.isFinite(unitPrice) || unitPrice <= 0 || unitPrice > 10000000) throw new Error("Service lines need a price above zero (use a discount for a free service)");
      lines.push({
        productId: null, description: String(raw.description).trim(), quantity: qty, unitPrice: r2(unitPrice),
        discountAmount: r2(Math.min(Math.max(0, Number(raw.discountAmount) || 0), qty * unitPrice)),
        withInstallation: !!raw.withInstallation, installationCharge: r2(Math.max(0, Number(raw.installationCharge) || 0)),
        lineType: "service", minPrice: 0, costPrice: 0, isSerialized: false,
      });
    }
  }
  return lines;
}

function approvalNeeded(lines: any[], priced: any, settings: PosSettings) {
  // Below-min is judged on the NET unit price after line AND order-level
  // discount (audit C3) — an order discount cannot smuggle a line under min.
  const belowMin = lines.filter((l) => {
    if (!l.productId || !(l.minPrice > 0)) return false;
    const orderShare = priced.goodsGross > 0 ? (priced.orderDiscount * l.quantity * l.unitPrice) / priced.goodsGross : 0;
    return l.unitPrice - ((l.discountAmount || 0) + orderShare) / l.quantity < l.minPrice - 0.001;
  });
  return {
    belowMin: belowMin.map((l) => l.description),
    discountOverLimit: priced.discountPercent > settings.salesmanDiscountLimitPercent,
    discountOverManager: priced.discountPercent > settings.managerDiscountLimitPercent,
  };
}

async function nextJobNumber(tx: any) {
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `pos_job_number`);
  const year = pktDateString().slice(0, 4);
  const head = `JOB-${year}-`;
  const rows = await tx.job.findMany({ where: { jobNumber: { startsWith: head } }, select: { jobNumber: true } });
  let max = 0;
  for (const r of rows) {
    const n = parseInt(String(r.jobNumber).slice(head.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${head}${String(max + 1).padStart(4, "0")}`;
}

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "accounts.pos");
    if (gate.error) return gate.error;
    const sp = new URL(req.url).searchParams;
    const action = sp.get("action") || "overview";
    const settings = await loadPosSettings();
    // Per-action read scoping (audit C5/D3): accounts.pos alone no longer
    // opens every list. Reports/recoveries/approvals need their own
    // permissions; operational lists need a POS working permission.
    const READ_PERMISSIONS: Record<string, string[]> = {
      overview: ["accounts.pos"],
      catalog: ["accounts.pos"],
      quotations: ["pos.quotation", "pos.sale", "pos.reports", "pos.approve"],
      bookings: ["pos.quotation", "pos.sale", "pos.delivery", "pos.reports", "pos.approve"],
      sales: ["pos.sale", "pos.quotation", "pos.delivery", "pos.returns", "pos.recoveries", "pos.reports", "pos.approve"],
      deliveries: ["pos.delivery", "pos.sale", "pos.reports", "pos.approve"],
      serials: ["pos.delivery", "pos.warranty", "pos.sale", "pos.reports", "pos.approve"],
      warranties: ["pos.warranty", "pos.delivery", "pos.reports", "pos.approve"],
      warranty_lookup: ["pos.warranty", "pos.delivery", "pos.sale", "pos.reports", "pos.approve"],
      returns: ["pos.returns", "pos.reports", "pos.approve"],
      approvals: ["pos.approve", "pos.quotation", "pos.sale"],
      recoveries: ["pos.recoveries", "pos.reports", "pos.approve"],
      reports: ["pos.reports", "pos.approve"],
      register_sessions: ["accounts.cashier_register", "pos.sale", "pos.reports", "pos.approve"],
    };
    const readPerms = READ_PERMISSIONS[action];
    if (!readPerms) return err("Invalid action", 400);
    if (!hasAny(gate.actor, readPerms)) return err(`Forbidden: '${action}' needs one of ${readPerms.join(", ")}`, 403);
    const seeCosts = canSeeCosts(gate.actor);
    const stripSerialCost = (row: any) => (seeCosts || !row ? row : { ...row, costPrice: null });

    if (action === "overview") {
      // POS hidden = overview closed too (pass4 13 P3): settings,
      // discount limits, tax rates, open session and credit totals
      // stayed readable while the module was hidden. History/report
      // reads below remain permission-gated for audit.
      const overviewGuard = await posCatalogGuard();
      if (overviewGuard) return overviewGuard;
      await ensurePosAccounts(); // L-35: never swallow setup failure
      const [session, pendingApprovals, quotations, bookings, deliveriesPending, warranties, returnsPending, creditSales] = await Promise.all([
        openSession(),
        db.posApproval.count({ where: { status: "pending" } }),
        db.posQuotation.count({ where: { status: { in: ["draft", "pending_approval", "approved"] } } }),
        db.posBooking.count({ where: { status: { in: ["reserved", "partially_sold"] } } }),
        db.posSale.count({ where: { deliveryStatus: { in: ["pending", "partial"] }, status: "completed" } }),
        db.posWarranty.count({ where: { status: "active" } }),
        db.posReturn.count({ where: { status: "pending_approval" } }),
        db.posSale.aggregate({ where: { balanceDue: { gt: 0 }, status: "completed", isTestData: false }, _sum: { balanceDue: true }, _count: true }),
      ]);
      const today = pktDateString();
      const daySales = await db.posSale.findMany({ where: { createdAt: { gte: new Date(`${today}T00:00:00+05:00`), lte: new Date(`${today}T23:59:59.999+05:00`) }, status: "completed", isTestData: false }, select: { totalAmount: true, discountAmount: true } });
      return NextResponse.json({
        success: true, settings, session, actor: gate.actor,
        counts: {
          pendingApprovals, quotations, bookings, deliveriesPending, warranties, returnsPending,
          creditOutstanding: r2(creditSales._sum.balanceDue || 0), creditInvoices: creditSales._count,
          todaySales: r2(daySales.reduce((s: number, x: any) => s + x.totalAmount, 0)), todayCount: daySales.length,
        },
      });
    }

    if (action === "catalog") {
      // POS hidden = catalog closed (QA 2026-12-25 P1-3), same as the
      // legacy /api/pos catalog: no costPrice/customer directory.
      const catalogGuard = await posCatalogGuard();
      if (catalogGuard) return catalogGuard;
      const [products, customers, serialCounts] = await Promise.all([
        db.product.findMany({ orderBy: { name: "asc" } }),
        db.customer.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, phone: true, addressText: true, cnic: true, ntnNumber: true, strnNumber: true, creditApproved: true, creditLimit: true, creditTermsDays: true, taxInclusive: true, taxExempt: true, salesmanName: true } }),
        db.posUnitSerial.groupBy({ by: ["productId", "status", "location"], _count: true }),
      ]);
      const ledger = await InventoryService.ledgerBalances(prisma, products.map((p: any) => p.id));
      const reserved = new Map<string, number>();
      const bookingItems = await db.posBookingItem.findMany({ where: { booking: { status: { in: ["reserved", "partially_sold"] } } }, select: { productId: true, reservedQty: true, soldQty: true } });
      for (const i of bookingItems) if (i.productId) reserved.set(i.productId, (reserved.get(i.productId) || 0) + Math.max(0, i.reservedQty - i.soldQty));
      // Cost + CNIC masking (audit C5/D3): purchase cost only with a costs
      // permission; CNIC only for approvers/reports/price-list; credit
      // limits only for roles that sell or recover on credit.
      const seeCnic = hasAny(gate.actor, ["pos.approve", "pos.reports", "pos.price_list"]);
      const seeCredit = hasAny(gate.actor, ["pos.sale", "pos.quotation", "pos.recoveries", "pos.approve", "pos.reports", "pos.price_list"]);
      return NextResponse.json({
        success: true, settings, serialCounts,
        customers: customers.map((c: any) => ({
          ...c,
          // Phone/address only for roles that sell/quote/recover (M-27,
          // same masking as the legacy route).
          phone: seeCredit ? c.phone : "",
          addressText: seeCredit ? c.addressText : "",
          cnic: seeCnic ? c.cnic : null,
          ntnNumber: seeCredit ? c.ntnNumber : null,
          strnNumber: seeCredit ? c.strnNumber : null,
          creditLimit: seeCredit ? c.creditLimit : null,
          creditApproved: seeCredit ? c.creditApproved : false,
        })),
        products: products.map((p: any) => ({
          ...p, costPrice: seeCosts ? p.costPrice : null,
          stockQuantity: ledger.get(p.id) ?? 0,
          reservedQty: reserved.get(p.id) || 0,
          availableQty: r2((ledger.get(p.id) ?? 0) - (reserved.get(p.id) || 0)),
        })),
      });
    }

    if (action === "quotations") return NextResponse.json({ success: true, quotations: await db.posQuotation.findMany({ include: { items: true }, orderBy: { createdAt: "desc" }, take: 100 }) });
    if (action === "bookings") return NextResponse.json({ success: true, bookings: await db.posBooking.findMany({ include: { items: true, payments: true }, orderBy: { createdAt: "desc" }, take: 100 }) });
    if (action === "sales") return NextResponse.json({ success: true, sales: await db.posSale.findMany({ include: { items: { include: { product: { select: { name: true, sku: true, unit: true, isSerialized: true } } } }, payments: true, deliveryNotes: { include: { items: true } } }, orderBy: { createdAt: "desc" }, take: 100 }) });
    if (action === "deliveries") return NextResponse.json({ success: true, deliveries: await db.posDeliveryNote.findMany({ include: { items: true }, orderBy: { createdAt: "desc" }, take: 100 }) });
    if (action === "serials") {
      const q = sp.get("q") || "";
      const where = q ? { OR: [{ indoorSerial: { contains: q, mode: "insensitive" } }, { outdoorSerial: { contains: q, mode: "insensitive" } }, { customerName: { contains: q, mode: "insensitive" } }] } : {};
      const serialRows = await db.posUnitSerial.findMany({ where, include: { product: { select: { name: true, sku: true } }, warranty: true }, orderBy: { createdAt: "desc" }, take: 200 });
      return NextResponse.json({ success: true, serials: serialRows.map(stripSerialCost) });
    }
    if (action === "warranties") {
      const rows = await db.posWarranty.findMany({ include: { serial: { include: { product: { select: { name: true, sku: true } } } }, claims: true }, orderBy: { endDate: "asc" }, take: 200 });
      return NextResponse.json({ success: true, warranties: rows.map((w: any) => ({ ...w, serial: stripSerialCost(w.serial) })) });
    }
    if (action === "warranty_lookup") {
      const q = (sp.get("q") || "").trim();
      if (!q) return err("Enter an indoor or outdoor serial number");
      const serial = await db.posUnitSerial.findFirst({
        where: { OR: [{ indoorSerial: { equals: q, mode: "insensitive" } }, { outdoorSerial: { equals: q, mode: "insensitive" } }] },
        include: { product: { select: { name: true, sku: true } }, warranty: { include: { claims: true } } },
      });
      if (!serial) return NextResponse.json({ success: true, found: false });
      const inWarranty = serial.warranty && serial.warranty.status === "active" && new Date(serial.warranty.endDate) >= new Date();
      return NextResponse.json({ success: true, found: true, serial: stripSerialCost(serial), inWarranty: !!inWarranty });
    }
    if (action === "returns") return NextResponse.json({ success: true, returns: await db.posReturn.findMany({ include: { items: true }, orderBy: { createdAt: "desc" }, take: 100 }) });
    if (action === "approvals") {
      // Approvers see the queue; requesters see only their own requests.
      const where = actorHasPermission(gate.actor, "pos.approve") ? {} : { requestedBy: gate.actor.name };
      return NextResponse.json({ success: true, approvals: await db.posApproval.findMany({ where, orderBy: { createdAt: "desc" }, take: 100 }) });
    }

    if (action === "recoveries") {
      const sales = await db.posSale.findMany({ where: { balanceDue: { gt: 0 }, status: "completed", isTestData: false }, orderBy: { dueDate: "asc" }, take: 500 });
      const recoveriesTotal = await db.posSale.count({ where: { balanceDue: { gt: 0 }, status: "completed", isTestData: false } });
      // Ageing by PKT calendar days (audit L-34), not 24h ms windows.
      const pktDayNum = (d: Date) => Math.floor((d.getTime() + 5 * 3600000) / 86400000);
      const todayNum = pktDayNum(new Date());
      const ageOf = (s: any) => todayNum - pktDayNum(new Date(s.dueDate || s.createdAt));
      const bucket = (s: any) => {
        const days = ageOf(s);
        return days <= 0 ? "current" : days <= 30 ? "1-30" : days <= 60 ? "31-60" : "over60";
      };
      const rows = sales.map((s: any) => ({ ...s, bucket: bucket(s), ageDays: Math.max(0, ageOf(s)) }));
      const bySalesman: Record<string, any> = {};
      for (const r of rows) {
        const k = r.salesmanName || "Unassigned";
        bySalesman[k] = bySalesman[k] || { salesman: k, current: 0, "1-30": 0, "31-60": 0, over60: 0, total: 0 };
        bySalesman[k][r.bucket] = r2(bySalesman[k][r.bucket] + r.balanceDue);
        bySalesman[k].total = r2(bySalesman[k].total + r.balanceDue);
      }
      const pendingCheques = await db.posPayment.findMany({ where: { method: "cheque", status: "pending_clearance" }, orderBy: { chequeDate: "asc" }, take: 200 });
      return NextResponse.json({ success: true, rows, bySalesman: Object.values(bySalesman), truncated: recoveriesTotal > rows.length, totalOpen: recoveriesTotal, pendingCheques });
    }

    if (action === "register_sessions") return NextResponse.json({ success: true, sessions: await db.posRegisterSession.findMany({ orderBy: { openedAt: "desc" }, take: 30 }) });
    if (action === "reports") {
      const from = sp.get("from") ? new Date(`${sp.get("from")}T00:00:00+05:00`) : new Date(Date.now() - 30 * 86400000);
      const to = sp.get("to") ? new Date(`${sp.get("to")}T23:59:59+05:00`) : new Date();
      const REPORT_CAP = 1000;
      const [sales, payments, returns, sessions, bookings, serials, warranties] = await Promise.all([
        db.posSale.findMany({ where: { createdAt: { gte: from, lte: to }, isTestData: false }, include: { items: { include: { product: { select: { name: true, sku: true } } } } }, orderBy: { createdAt: "desc" }, take: REPORT_CAP }),
        db.posPayment.findMany({ where: { createdAt: { gte: from, lte: to }, isTestData: false }, orderBy: { createdAt: "desc" }, take: REPORT_CAP }),
        db.posReturn.findMany({ where: { createdAt: { gte: from, lte: to }, isTestData: false }, include: { items: true }, orderBy: { createdAt: "desc" }, take: REPORT_CAP }),
        db.posRegisterSession.findMany({ orderBy: { openedAt: "desc" }, take: 30 }),
        db.posBooking.findMany({ where: { status: { in: ["reserved", "partially_sold"] } }, include: { items: true } }),
        db.posUnitSerial.findMany({ include: { product: { select: { name: true, sku: true } } }, orderBy: { updatedAt: "desc" }, take: 500 }),
        db.posWarranty.findMany({ include: { serial: { include: { product: { select: { name: true } } } } }, orderBy: { endDate: "asc" } }),
      ]);
      const sumBy = (rows: any[], key: (r: any) => string, val: (r: any) => number) => {
        const m: Record<string, number> = {};
        for (const r of rows) m[key(r)] = r2((m[key(r)] || 0) + val(r));
        return Object.entries(m).map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total);
      };
      const liveSales = sales.filter((s: any) => s.status === "completed");
      const installPending = liveSales.filter((s: any) => s.items.some((i: any) => i.withInstallation) && s.deliveryStatus !== "delivered");
      return NextResponse.json({
        success: true, from, to,
        dailyByBranch: sumBy(liveSales, (s: any) => `${pktDateString(new Date(s.createdAt))} · ${s.branch || "Counter"}`, (s: any) => s.totalAmount),
        bySalesman: sumBy(liveSales, (s: any) => s.salesmanName || "Unassigned", (s: any) => s.totalAmount),
        // Collected money only: pending/bounced cheques and refunded
        // tenders are not collections (audit M-27).
        byPaymentMethod: sumBy(payments.filter((p: any) => ["sale", "advance", "recovery"].includes(p.kind) && p.method !== "advance" && ["received", "cleared"].includes(p.status)), (p: any) => p.method, (p: any) => p.amount),
        truncated: sales.length >= REPORT_CAP || payments.length >= REPORT_CAP || returns.length >= REPORT_CAP,
        discounts: liveSales.filter((s: any) => s.discountAmount > 0).map((s: any) => ({ saleNumber: s.saleNumber, customer: s.customerName, salesman: s.salesmanName, discount: s.discountAmount, total: s.totalAmount, date: s.createdAt })),
        unitsByModel: sumBy(liveSales.flatMap((s: any) => s.items.filter((i: any) => i.productId)), (i: any) => i.product?.name || i.description || "Item", (i: any) => i.quantity),
        sales, payments, returns, sessions, bookings, serials: serials.map(stripSerialCost),
        warranties: warranties.map((w: any) => ({ ...w, serial: stripSerialCost(w.serial) })), installPending,
        variance: sessions.filter((s: any) => s.discrepancy).map((s: any) => ({ session: s.sessionNumber, cashier: s.cashierName, expected: s.expectedCash, counted: s.closingCash, discrepancy: s.discrepancy, status: s.varianceStatus, reason: s.varianceReason })),
      });
    }

    return err("Invalid action", 400);
  } catch (e: any) {
    return apiErrorResponse(e, "GET /api/pos/flow");
  }
}

const ACTION_PERMISSIONS: Record<string, string[]> = {
  save_settings: ["pos.settings"],
  upsert_customer: ["pos.quotation", "pos.sale", "jobs.create_customer"],
  update_price: ["pos.price_list"],
  create_quotation: ["pos.quotation"],
  request_approval: ["pos.quotation", "pos.sale"],
  decide_approval: ["pos.approve"],
  create_booking: ["pos.quotation"],
  cancel_booking: ["pos.quotation", "pos.approve"],
  create_sale: ["pos.sale"],
  record_recovery: ["pos.recoveries", "pos.sale"],
  card_settlement: ["pos.recoveries"],
  create_delivery: ["pos.delivery"],
  register_serials: ["pos.delivery"],
  transfer_serial: ["pos.delivery"],
  sync_installation: ["pos.delivery", "pos.reports"],
  installation_extra: ["pos.sale", "pos.delivery"],
  create_return: ["pos.returns"],
  receive_return: ["pos.delivery", "pos.returns"],
  open_register: ["accounts.cashier_register"],
  close_register: ["accounts.cashier_register"],
  cash_drop: ["accounts.cashier_register"],
  deposit_cash: ["accounts.cashier_register", "pos.recoveries"],
  set_fbr_number: ["pos.sale", "pos.approve"],
  warranty_claim: ["pos.warranty"],
  create_complaint_job: ["pos.warranty"],
  log_feedback: ["pos.warranty"],
  print_log: ["accounts.pos"],
  clear_cheque: ["pos.recoveries", "pos.approve"],
  bounce_cheque: ["pos.recoveries", "pos.approve"],
};

// Idempotency (audit H14): every flow POST honours Idempotency-Key, scoped
// per action, exactly like legacy checkout. A replay returns the stored
// response instead of duplicating the sale/booking/recovery/delivery.
export async function POST(req: NextRequest) {
  const action = await peekBodyAction(req);
  return withClientIdempotency(req, `POST /api/pos/flow:${action || "unknown"}`, null, () => postFlow(req));
}

async function postFlow(req: NextRequest) {
  try {
    const posGuard = await posWriteGuard();
    if (posGuard) return posGuard;
    const body = await req.json();
    const action = String(body.action || "");
    const perms = ACTION_PERMISSIONS[action];
    if (!perms) return err("Invalid action");
    let gate: any = null;
    for (const p of perms) {
      const g = requirePermission(req, p);
      if (!g.error) { gate = g; break; }
      gate = g;
    }
    if (!gate || gate.error) return gate.error;
    const actor = gate.actor;
    const settings = await loadPosSettings();
    await ensurePosAccounts(); // money actions must not proceed against missing POS accounts/mappings
    // Audit H-17: only an approver may flag documents as test data; a
    // salesman flagging a real sale "test" to hide it is ignored.
    const isTest = !!body.isTestData && actorHasPermission(actor, "pos.approve");

    if (action === "save_settings") {
      const next = sanitizePosSettings({ ...settings, ...(body.settings || {}) }, settings);
      // SoD (audit H10): widening discount limits, switching FBR mode or
      // dropping the open-register requirement needs an approver, not just
      // the settings holder who also sells.
      const sensitiveChanged =
        next.salesmanDiscountLimitPercent > settings.salesmanDiscountLimitPercent ||
        next.managerDiscountLimitPercent > settings.managerDiscountLimitPercent ||
        next.fbrMode !== settings.fbrMode ||
        next.fbrPrefix !== settings.fbrPrefix ||
        (settings.requireOpenRegister && !next.requireOpenRegister) ||
        (settings.blockOverdueCredit && !next.blockOverdueCredit) ||
        // Audit H-14: tax cuts, variance-threshold raises and credit-term
        // widening are just as sensitive as discount limits.
        next.goodsTaxRatePercent < settings.goodsTaxRatePercent ||
        next.installationTaxRatePercent < settings.installationTaxRatePercent ||
        next.varianceApprovalThreshold > settings.varianceApprovalThreshold ||
        next.defaultCreditTermsDays > settings.defaultCreditTermsDays ||
        next.overdueBlockDays > settings.overdueBlockDays ||
        next.cardChargesMaxPercent > settings.cardChargesMaxPercent ||
        next.whtMaxPercent > settings.whtMaxPercent ||
        next.managerCreditOverrideMaxAmount > settings.managerCreditOverrideMaxAmount ||
        next.taxInclusiveDefault !== settings.taxInclusiveDefault ||
        JSON.stringify(next.locations) !== JSON.stringify(settings.locations);
      if (sensitiveChanged && !actorHasPermission(actor, "pos.approve")) {
        return err("Raising discount/variance/card-charge/WHT/override limits, cutting tax rates, widening credit terms, changing FBR mode/prefix, locations or tax-inclusive default, or disabling register/overdue controls needs Manager approval (pos.approve)", 403);
      }
      await db.appSetting.upsert({ where: { key: "pos_settings" }, create: { key: "pos_settings", value: next, updatedBy: actor.name }, update: { value: next, updatedBy: actor.name } });
      await posAudit(actor, "Updated POS AC Hub settings", "AppSetting:pos_settings", next);
      return NextResponse.json({ success: true, settings: next });
    }

    if (action === "upsert_customer") {
      const creditTouched = body.creditApproved !== undefined || body.creditLimit !== undefined || body.creditTermsDays !== undefined;
      if (creditTouched && !actorHasPermission(actor, "pos.price_list")) {
        return err("Credit approval and limits are set by Head of Accounts (pos.price_list)", 403);
      }
      const privilegedCustomer = hasAny(actor, ["pos.price_list", "pos.approve"]);
      if (body.taxExempt !== undefined && !privilegedCustomer) return err("Tax-exempt status is set by Head of Accounts", 403);
      if (body.cnic && !/^\d{5}-?\d{7}-?\d$/.test(String(body.cnic).trim())) return err("CNIC must be 13 digits (#####-#######-#)");
      // Patch semantics (audit H-13): only fields actually sent are
      // written — omitting CNIC/NTN/STRN/email/tax-inclusive can no
      // longer wipe them, and a salesman editing a customer can no
      // longer steal salesman attribution or rewrite name/phone.
      let existing: any = null;
      if (body.id) {
        existing = await db.customer.findUnique({ where: { id: String(body.id) } });
        if (!existing) return err("Customer not found", 404);
        if (!privilegedCustomer) {
          const identityChanged =
            (body.cnic !== undefined && (body.cnic || null) !== (existing.cnic || null)) ||
            (body.ntnNumber !== undefined && (body.ntnNumber || null) !== (existing.ntnNumber || null)) ||
            (body.strnNumber !== undefined && (body.strnNumber || null) !== (existing.strnNumber || null)) ||
            (body.taxInclusive !== undefined && !!body.taxInclusive !== !!existing.taxInclusive);
          if (identityChanged) return err("CNIC / tax IDs / tax-inclusive flag on an existing customer are edited by Head of Accounts", 403);
          if (body.name !== undefined && String(body.name).trim() !== existing.name) return err("Customer name on an existing customer is edited by Head of Accounts", 403);
          if (body.phone !== undefined && String(body.phone).trim() !== existing.phone) return err("Customer phone on an existing customer is edited by Head of Accounts (credit/recovery lookup depends on it)", 403);
          if (body.salesmanName !== undefined && (body.salesmanName || null) !== (existing.salesmanName || null)) return err("Salesman attribution is set by Head of Accounts", 403);
        }
      }
      const data: any = {};
      if (!existing || body.name !== undefined) data.name = String(body.name || "").trim();
      if (!existing || body.phone !== undefined) data.phone = String(body.phone || "").trim();
      if (body.addressText !== undefined) data.addressText = String(body.addressText || "").trim() || "—";
      else if (!existing) data.addressText = "—";
      for (const f of ["email", "cnic", "ntnNumber", "strnNumber"]) {
        if (body[f] !== undefined) data[f] = body[f] ? String(body[f]).trim() : null;
      }
      if (body.taxInclusive !== undefined) data.taxInclusive = !!body.taxInclusive;
      if (body.taxExempt !== undefined) data.taxExempt = !!body.taxExempt;
      if (!existing) data.salesmanName = privilegedCustomer ? (body.salesmanName || null) : actor.name;
      else if (privilegedCustomer && body.salesmanName !== undefined) data.salesmanName = body.salesmanName || null;
      if (!existing && (!data.name || !data.phone)) return err("Customer name and phone are required");
      if (existing && ((data.name !== undefined && !data.name) || (data.phone !== undefined && !data.phone))) return err("Customer name and phone cannot be blanked");
      // Duplicate phone guard (H-13): credit-by-phone must stay unambiguous.
      const phoneToCheck = data.phone !== undefined ? data.phone : existing?.phone;
      if (phoneToCheck) {
        const dup = await db.customer.findFirst({ where: { phone: phoneToCheck, ...(existing ? { id: { not: existing.id } } : {}) }, select: { id: true, name: true } });
        if (dup) return err(`Phone ${phoneToCheck} already belongs to customer "${dup.name}" — use that customer instead of creating a duplicate`, 409);
      }
      if (body.creditApproved !== undefined) data.creditApproved = !!body.creditApproved;
      if (body.creditLimit !== undefined) data.creditLimit = r2(Math.max(0, Number(body.creditLimit) || 0));
      if (body.creditTermsDays !== undefined) { const d = parseInt(body.creditTermsDays); data.creditTermsDays = Number.isFinite(d) ? Math.max(0, d) : settings.defaultCreditTermsDays; }
      const customer = existing
        ? await db.customer.update({ where: { id: existing.id }, data })
        : await db.customer.create({ data });
      await posAudit(actor, `${existing ? "Edited" : "Created"} POS customer ${customer.name}`, `Customer:${customer.id}`);
      return NextResponse.json({ success: true, customer });
    }

    if (action === "update_price") {
      const p = await db.product.findUnique({ where: { id: String(body.productId) } });
      if (!p) return err("Product not found", 404);
      const data: any = {};
      for (const f of ["unitPrice", "minPrice", "costPrice"]) {
        if (body[f] === undefined) continue;
        const v = Number(body[f]);
        if (!Number.isFinite(v) || v < 0) return err(`${f} must be a number of 0 or more`);
        data[f] = r2(v);
      }
      if (body.category !== undefined) data.category = body.category || null;
      if (body.isSerialized !== undefined) data.isSerialized = !!body.isSerialized;
      if (body.warrantyMonths !== undefined) { const m = parseInt(body.warrantyMonths); data.warrantyMonths = Number.isFinite(m) ? Math.max(0, m) : 0; }
      // Min-vs-sale judged on the MERGED values (audit H10), not only when
      // both fields arrive together.
      const mergedUnit = data.unitPrice !== undefined ? data.unitPrice : p.unitPrice;
      const mergedMin = data.minPrice !== undefined ? data.minPrice : (p.minPrice || 0);
      if (mergedMin > mergedUnit && mergedUnit > 0) return err("Minimum price cannot be above sale price");
      // Cost / serialized guards (audit D6): same rule as inventory
      // update_product — cost is a moving average and cannot be edited
      // while stock (ledger or counter) or registered serials exist, or
      // valuation instantly diverges from GL inventory.
      const costChanging = data.costPrice !== undefined && Math.abs(data.costPrice - p.costPrice) > 1e-9;
      const serialChanging = data.isSerialized !== undefined && data.isSerialized !== p.isSerialized;
      if (costChanging || serialChanging) {
        const [ledgerOnHand, serialCount] = await Promise.all([
          InventoryService.ledgerBalance(prisma, p.id),
          db.posUnitSerial.count({ where: { productId: p.id } }),
        ]);
        const stockOnHand = Math.max(Math.abs(ledgerOnHand), Math.abs(Number(p.stockQuantity) || 0));
        if (costChanging && stockOnHand > 1e-9) return err("Cost price cannot be edited while stock is on hand (valuation would diverge from GL). Use a stock adjustment / GRN instead.");
        if (serialChanging && (stockOnHand > 1e-9 || serialCount > 0)) return err("Serialized flag cannot change while stock or registered serials exist for this product.");
      }
      const product = await db.product.update({ where: { id: p.id }, data });
      await posAudit(actor, `Price list: ${p.name} sale ${product.unitPrice} min ${product.minPrice} cost ${product.costPrice}`, `Product:${p.id}`, data);
      return NextResponse.json({ success: true, product: canSeeCosts(actor) ? product : { ...product, costPrice: null } });
    }

    if (action === "print_log") {
      // Audit trail cannot be polluted with fake document refs (audit M8).
      const docModels: Record<string, string> = { PosSale: "posSale", sale: "posSale", invoice: "posSale", PosQuotation: "posQuotation", quotation: "posQuotation", PosBooking: "posBooking", booking: "posBooking", PosReturn: "posReturn", return: "posReturn", PosDeliveryNote: "posDeliveryNote", delivery: "posDeliveryNote", "Delivery Note / Gate Pass": "posDeliveryNote", "FBR Invoice": "posSale", Quotation: "posQuotation", "Credit Note": "posReturn", "Z Report": "posRegisterSession", PosRegisterSession: "posRegisterSession" };
      const model = docModels[String(body.document || "")];
      if (!model || !body.refId) return err("Print log needs a known document type and its id");
      const exists = await db[model].findUnique({ where: { id: String(body.refId) }, select: { id: true } });
      if (!exists) return err("Document not found", 404);
      await posAudit(actor, `Printed ${body.document} ${body.number || ""}`, `${body.document}:${body.refId}`);
      return NextResponse.json({ success: true });
    }

    if (action === "create_quotation") {
      const customer = await db.customer.findUnique({ where: { id: String(body.customerId || "") } });
      if (!customer) return err("Select a customer for the quotation");
      const lines = await buildLines(body.items);
      const taxInclusive = body.taxInclusive !== undefined ? !!body.taxInclusive : !!customer.taxInclusive;
      const orderPct = Number(body.orderDiscountPercent) || 0;
      if (orderPct < 0 || orderPct > 100) return err("Order discount percent must be between 0 and 100");
      const priced = priceCart(lines, settings, { taxInclusive, orderDiscountPercent: orderPct, taxExempt: !!customer.taxExempt });
      const need = approvalNeeded(lines, priced, settings);
      const qBranchErr = branchError(body.branch, settings);
      if (qBranchErr) return err(qBranchErr);
      const validUntil = body.validUntil ? parsePosDate(body.validUntil, true) : null;
      if (body.validUntil && !validUntil) return err("Quotation validity date is not a valid date");
      if (validUntil && validUntil < new Date()) return err("Quotation validity date cannot be in the past");
      // A manager may self-approve only within the manager limit and never
      // below minimum price (audit C1) — those need a second approver.
      const canSelfApprove = actorHasPermission(actor, "pos.approve") && !need.discountOverManager && need.belowMin.length === 0;
      const needsApproval = (need.discountOverLimit || need.belowMin.length > 0) && !canSelfApprove;
      const quotation = await db.posQuotation.create({
        data: {
          quotationNumber: docNumber("QTN"), customerId: customer.id, customerName: customer.name,
          salesmanId: actor.id, salesmanName: actor.name, branch: body.branch || settings.locations[0],
          status: needsApproval ? "pending_approval" : "approved",
          subtotal: priced.goodsGross, discountAmount: priced.discountAmount, discountPercent: priced.discountPercent,
          taxAmount: priced.taxAmount, taxInclusive, installationTotal: priced.installationTotal,
          totalAmount: priced.total,
          validUntil: validUntil || pktDueDate(30), notes: body.notes || null, isTestData: isTest,
          approvedBy: needsApproval ? null : actor.name, approvedAt: needsApproval ? null : new Date(),
          items: { create: lines.map((l: any) => ({ productId: l.productId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, discountAmount: l.discountAmount, withInstallation: l.withInstallation, installationCharge: l.installationCharge, lineType: l.lineType })) },
        },
        include: { items: true },
      });
      if (needsApproval) {
        await db.posApproval.create({ data: { type: need.belowMin.length ? "below_min" : "discount", refType: "quotation", refId: quotation.id, refNumber: quotation.quotationNumber, requestedBy: actor.name, customerId: customer.id, amount: priced.discountAmount, percent: priced.discountPercent, expiresAt: new Date(Date.now() + 7 * 86400000), reason: need.belowMin.length ? `Below minimum price: ${need.belowMin.join(", ")}` : `Discount ${priced.discountPercent}% above salesman limit ${settings.salesmanDiscountLimitPercent}%` } });
      }
      await posAudit(actor, `Created quotation ${quotation.quotationNumber} PKR ${quotation.totalAmount} (${quotation.status})`, `PosQuotation:${quotation.id}`);
      return NextResponse.json({ success: true, quotation, needsApproval });
    }

    if (action === "request_approval") {
      // Bound approval (audit C1/M8): type whitelisted, customer + ceilings
      // recorded, ref forced to a sale draft (a client cannot mint an
      // approval against a quotation/return/session), 7-day expiry.
      const type = String(body.type || "discount");
      if (!["discount", "below_min", "credit"].includes(type)) return err("Approval type must be discount, below_min or credit");
      const amount = r2(Number(body.amount) || 0);
      // A credit approval carries no discount percent (audit H-7).
      const percent = type === "credit" ? 0 : r2(Number(body.percent) || 0);
      if (amount < 0 || percent < 0 || percent > 100) return err("Approval amount/percent out of range");
      if (type === "credit" && amount <= 0) return err("Credit approval needs the credit amount being requested");
      if (type !== "credit" && percent <= 0 && amount <= 0) return err("Discount approval needs the discount percent/amount being requested");
      let customerId: string | null = null;
      if (body.customerId) {
        const c = await db.customer.findUnique({ where: { id: String(body.customerId) }, select: { id: true } });
        if (!c) return err("Customer not found", 404);
        customerId = c.id;
      }
      const approval = await db.posApproval.create({
        data: { type, refType: "sale_draft", refId: docNumber("DRAFT"), refNumber: body.refNumber || null, requestedBy: actor.name, customerId, amount, percent, expiresAt: new Date(Date.now() + 7 * 86400000), reason: body.reason || null },
      });
      await posAudit(actor, `Requested POS ${approval.type} approval ${approval.refNumber || ""}`, `PosApproval:${approval.id}`);
      return NextResponse.json({ success: true, approval });
    }

    if (action === "decide_approval") {
      const approval = await db.posApproval.findUnique({ where: { id: String(body.approvalId || "") } });
      if (!approval) return err("Approval not found", 404);
      if (approval.status !== "pending") return err("Approval already decided");
      // Expired requests cannot be revived by deciding them (audit M-25);
      // expiry is never reset on approve.
      if (approval.expiresAt && new Date(approval.expiresAt) < new Date()) return err("Approval request has expired — raise a fresh request", 409);
      if (approval.requestedBy && approval.requestedBy === actor.name) return err("You cannot decide your own approval request — another Manager must decide it", 403);
      const approve = !!body.approve;
      // ONE transaction for claim + linked document + Z-variance GL
      // (audit H-12): a posting failure rolls the decision back instead
      // of leaving an approved variance with no journal.
      let updated: any;
      try {
        updated = await db.$transaction(async (tx: any) => {
          const claimed = await tx.posApproval.updateMany({
            where: { id: approval.id, status: "pending" },
            data: { status: approve ? "approved" : "rejected", decidedBy: actor.name, decidedAt: new Date(), decisionNote: body.note || null },
          });
          if (claimed.count !== 1) throw new Error("APPROVAL_ALREADY_DECIDED");
          if (approval.refType === "quotation") {
            const q = await tx.posQuotation.updateMany({ where: { id: approval.refId, status: "pending_approval" }, data: { status: approve ? "approved" : "rejected", approvedBy: approve ? actor.name : null, approvedAt: approve ? new Date() : null } });
            if (q.count !== 1) throw new Error("APPROVAL_DOC_NOT_PENDING");
          }
          if (approval.refType === "return") {
            const r = await tx.posReturn.updateMany({ where: { id: approval.refId, status: "pending_approval" }, data: { status: approve ? "approved" : "rejected", approvedBy: approve ? actor.name : null, approvedAt: approve ? new Date() : null } });
            if (r.count !== 1) throw new Error("APPROVAL_DOC_NOT_PENDING");
          }
          if (approval.refType === "register_session") {
            await lockRow(tx, "PosRegisterSession", approval.refId);
            const session = await tx.posRegisterSession.findUnique({ where: { id: approval.refId } });
            if (!session || session.varianceStatus !== "pending") throw new Error("APPROVAL_DOC_NOT_PENDING");
            const varianceClaim = await tx.posRegisterSession.updateMany({ where: { id: session.id, varianceStatus: "pending" }, data: { varianceStatus: approve ? "approved" : "rejected", varianceApprovedBy: actor.name, varianceApprovedAt: new Date() } });
            if (varianceClaim.count !== 1) throw new Error("APPROVAL_DOC_NOT_PENDING");
            const discrepancy = r2(session.discrepancy || 0);
            if (discrepancy !== 0) {
              const counter = await accountFor("pos_counter_cash", tx);
              const amt = r2(Math.abs(discrepancy));
              if (approve) {
                const shortOver = await accountFor("pos_cash_short_over", tx);
                await AccountsPostingService.post({
                  memo: `Z close cash ${discrepancy < 0 ? "short" : "over"} ${session.sessionNumber} (Manager approved)`,
                  refType: "pos_cash_variance", refId: session.id, postedBy: actor.name, tx,
                  lines: discrepancy < 0
                    ? [{ accountId: shortOver.id, debit: amt, credit: 0 }, { accountId: counter.id, debit: 0, credit: amt }]
                    : [{ accountId: counter.id, debit: amt, credit: 0 }, { accountId: shortOver.id, debit: 0, credit: amt }],
                });
              } else if (discrepancy < 0) {
                // Rejected shortage: the cashier owes it (H-12) — counter
                // GL still moves to the counted amount.
                const receivable = await accountFor("pos_cashier_receivable", tx);
                await AccountsPostingService.post({
                  memo: `Z close cash short ${session.sessionNumber} (variance REJECTED — cashier ${session.cashierName} owes PKR ${amt})`,
                  refType: "pos_cash_variance", refId: session.id, postedBy: actor.name, tx,
                  lines: [{ accountId: receivable.id, debit: amt, credit: 0 }, { accountId: counter.id, debit: 0, credit: amt }],
                });
              } else {
                const shortOver = await accountFor("pos_cash_short_over", tx);
                await AccountsPostingService.post({
                  memo: `Z close cash over ${session.sessionNumber} (variance rejected — overage taken to Cash Short & Over)`,
                  refType: "pos_cash_variance", refId: session.id, postedBy: actor.name, tx,
                  lines: [{ accountId: counter.id, debit: amt, credit: 0 }, { accountId: shortOver.id, debit: 0, credit: amt }],
                });
              }
            }
          }
          return tx.posApproval.findUnique({ where: { id: approval.id } });
        });
      } catch (e: any) {
        if (e?.message === "APPROVAL_ALREADY_DECIDED") return err("Approval already decided", 409);
        if (e?.message === "APPROVAL_DOC_NOT_PENDING") return err("Linked document is no longer pending approval", 409);
        throw e;
      }
      await posAudit(actor, `${approve ? "Approved" : "Rejected"} POS ${approval.type} ${approval.refNumber || approval.refId}`, `PosApproval:${approval.id}`);
      return NextResponse.json({ success: true, approval: updated });
    }

    if (action === "create_booking") {
      let quotation: any = null;
      let customer: any = null;
      let rawItems = body.items;
      let orderDiscountPercent = Number(body.orderDiscountPercent) || 0;
      let taxInclusive = !!body.taxInclusive;
      if (body.quotationId) {
        quotation = await db.posQuotation.findUnique({ where: { id: String(body.quotationId) }, include: { items: true } });
        if (!quotation) return err("Quotation not found", 404);
        if (quotation.status !== "approved") return err(`Quotation is ${quotation.status}; Manager approval is required before booking`);
        if (quotation.validUntil && new Date(quotation.validUntil) < new Date()) return err("Quotation has expired — raise a fresh quotation", 409);
        // Conversion binding (audit C2): customer and lines come from the
        // approved quotation, never from the client cart. Any change needs
        // a new quotation/approval.
        if (body.customerId && String(body.customerId) !== quotation.customerId) return err("Booking customer must match the quotation customer", 409);
        customer = await db.customer.findUnique({ where: { id: quotation.customerId } });
        rawItems = quotation.items.map((i: any) => ({ productId: i.productId, description: i.description, quantity: i.quantity, unitPrice: i.unitPrice, discountAmount: i.discountAmount, withInstallation: i.withInstallation, installationCharge: i.installationCharge }));
        taxInclusive = !!quotation.taxInclusive;
        const lineDisc = rawItems.reduce((sum: number, i: any) => sum + (i.discountAmount || 0), 0);
        const gross = rawItems.reduce((sum: number, i: any) => sum + i.quantity * i.unitPrice, 0);
        const orderDisc = Math.max(0, quotation.discountAmount - lineDisc);
        orderDiscountPercent = gross - lineDisc > 0 ? (orderDisc / (gross - lineDisc)) * 100 : 0;
      } else {
        customer = await db.customer.findUnique({ where: { id: String(body.customerId || "") } });
        taxInclusive = body.taxInclusive !== undefined ? !!body.taxInclusive : !!customer?.taxInclusive;
      }
      if (!customer) return err("Select a customer for the booking");
      if (orderDiscountPercent < 0 || orderDiscountPercent > 100) return err("Order discount percent must be between 0 and 100");
      const lines = await buildLines(rawItems, { allowCustomPrice: !!quotation });
      const priced = priceCart(lines, settings, { taxInclusive, orderDiscountPercent, taxExempt: !!customer.taxExempt });
      const need = approvalNeeded(lines, priced, settings);
      const managerWithinLimit = actorHasPermission(actor, "pos.approve") && !need.discountOverManager && need.belowMin.length === 0;
      if ((need.discountOverLimit || need.belowMin.length) && !quotation && !managerWithinLimit) {
        return err("Discount/below-minimum price needs Manager approval first (raise a quotation)", 409, { needsApproval: true, ...need });
      }
      const advances: any[] = Array.isArray(body.advances) ? body.advances.filter((a: any) => Number(a.amount) > 0) : [];
      const tenderErr = tenderError(advances);
      if (tenderErr) return err(tenderErr);
      const advanceTotal = r2(advances.reduce((s, a) => s + Number(a.amount), 0));
      if (advanceTotal > priced.total + 0.01) return err("Advance cannot exceed booking total");
      const bBranchErr = branchError(body.branch, settings);
      if (bBranchErr) return err(bBranchErr);
      const deliveryDate = body.deliveryDate ? parsePosDate(body.deliveryDate) : null;
      if (body.deliveryDate && !deliveryDate) return err("Delivery date is not a valid date");
      // Conversion honours the approved quotation total (audit H-20):
      // tax-rate / tax-exempt changes since approval must not silently
      // reprice the customer's signed total.
      if (quotation && Math.abs(priced.total - quotation.totalAmount) > 1) {
        return err(`Booking total PKR ${priced.total} no longer matches the approved quotation total PKR ${quotation.totalAmount} (tax settings or customer tax status changed since approval) — raise a fresh quotation at current rates`, 409);
      }
      // Uncleared cheques are not advance money yet (audit C-3).
      const advanceReceived = r2(advances.filter((a) => a.method !== "cheque").reduce((sum, a) => sum + Number(a.amount), 0));
      const session = await openSession();
      if (advances.length && settings.requireOpenRegister && !session) return err("No open register shift — Cashier must open the shift before taking an advance", 409);
      const allowShortfall = !!body.allowShortfall;

      const booking = await db.$transaction(async (tx: any) => {
        // Claim the quotation first: one approved quotation = one booking.
        if (quotation) {
          const claimed = await tx.posQuotation.updateMany({ where: { id: quotation.id, status: "approved" }, data: { status: "converted" } });
          if (claimed.count !== 1) throw new Error("Quotation was already converted or changed — refresh and retry");
          await tx.posApproval.updateMany({ where: { refType: "quotation", refId: quotation.id, status: "approved" }, data: { status: "consumed", consumedAt: new Date() } });
        }
        // Reservation check INSIDE the tx under product-row locks, on
        // aggregated quantities (audit C4/D2): two bookings for the last
        // unit can no longer both pass.
        const wanted = aggregateQty(lines);
        await lockProducts(tx, [...wanted.keys()]);
        for (const [productId, qty] of wanted) {
          const bal = await InventoryService.ledgerBalance(tx, productId);
          const res = await reservedQty(productId, undefined, tx);
          if (bal - res < qty - 1e-9) {
            const desc = lines.find((l: any) => l.productId === productId)?.description || "item";
            if (!allowShortfall) throw new Error(`Only ${r2(bal - res)} available to reserve for "${desc}" (stock ${bal}, reserved ${res}). Booking reserves only available stock or an open PO.`);
            // Shortfall is only against a real open PO line (audit M4),
            // not a salesman's tick-box.
            const poLines = await tx.purchaseOrderItem.findMany({
              where: { productId, po: { status: { in: ["approved", "sent_to_vendor", "sent", "partially_received"] } } },
              select: { quantity: true, quantityReceived: true },
            }); // L-35: a DB error here must fail, not read as "no PO"
            const openPoQty = poLines.reduce((sum: number, i: any) => sum + Math.max(0, (i.quantity || 0) - (i.quantityReceived || 0)), 0);
            if (openPoQty < qty - (bal - res) - 1e-9) throw new Error(`Shortfall for "${desc}" needs an open purchase order covering ${r2(qty - (bal - res))} more unit(s) (open PO qty ${r2(openPoQty)})`);
          }
        }
        const created = await tx.posBooking.create({
          data: {
            bookingNumber: docNumber("BKG"), quotationId: quotation?.id || null, customerId: customer.id, customerName: customer.name,
            salesmanId: actor.id, salesmanName: quotation?.salesmanName || actor.name,
            branch: body.branch || settings.locations[0], status: "reserved",
            subtotal: priced.goodsGross, discountAmount: priced.discountAmount, taxAmount: priced.taxAmount,
            taxInclusive, installationTotal: priced.installationTotal,
            totalAmount: priced.total,
            advancePaid: advanceReceived, deliveryDate,
            notes: body.notes || null, isTestData: isTest,
            items: { create: lines.map((l: any) => ({ productId: l.productId, description: l.description, quantity: l.quantity, reservedQty: l.productId ? l.quantity : 0, unitPrice: l.unitPrice, discountAmount: l.discountAmount, withInstallation: l.withInstallation, installationCharge: l.installationCharge, lineType: l.lineType })) },
          },
          include: { items: true },
        });
        // Reserve serialized units with guarded claims; a serialized line
        // must actually get its units unless booked against an open PO.
        for (const [productId, qty] of wanted) {
          const line = lines.find((l: any) => l.productId === productId);
          if (!line?.isSerialized) continue;
          const serials = await tx.posUnitSerial.findMany({ where: { productId, status: "available" }, take: Math.floor(qty), orderBy: { receivedAt: "asc" } });
          let assigned = 0;
          for (const serial of serials) {
            const claim = await tx.posUnitSerial.updateMany({ where: { id: serial.id, status: "available" }, data: { status: "reserved", bookingId: created.id, reservedAt: new Date(), customerId: customer.id, customerName: customer.name } });
            assigned += claim.count;
          }
          if (assigned < Math.floor(qty) && !allowShortfall) throw new Error(`"${line.description}" needs ${Math.floor(qty)} registered serial unit(s) to reserve (only ${assigned} available)`);
        }
        if (advances.length) {
          const advAccount = await accountFor("pos_customer_advances", tx);
          const linesJ: any[] = [];
          for (const a of advances) {
            const acc = await accountFor(tenderMapping(String(a.method)), tx);
            linesJ.push({ accountId: acc.id, debit: r2(Number(a.amount)), credit: 0 });
          }
          linesJ.push({ accountId: advAccount.id, debit: 0, credit: advanceTotal, partyType: "customer", partyId: customer.id });
          const je = await AccountsPostingService.post({ memo: `Booking advance ${created.bookingNumber} — ${customer.name}`, refType: "pos_booking_advance", refId: created.id, postedBy: actor.name, lines: linesJ, tx });
          for (const a of advances) {
            await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), bookingId: created.id, sessionId: session?.id || null, customerId: customer.id, customerName: customer.name, salesmanName: created.salesmanName, branch: created.branch, kind: "advance", method: String(a.method), amount: r2(Number(a.amount)), reference: a.reference || null, bankName: a.bankName || null, chequeDate: a.chequeDate ? parsePosDate(a.chequeDate) : null, status: a.method === "cheque" ? "pending_clearance" : "received", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
          }
          // Sub-ledger carries the advance (audit M-30), received part only;
          // a cheque share credits the sub-ledger when it clears.
          if (advanceReceived > 0) {
            await SubLedgerService.recordCustomerEntry({ customerId: customer.id, entryType: "advance", documentNumber: created.bookingNumber, journalEntryId: je.id, debit: 0, credit: advanceReceived, notes: `Booking advance ${created.bookingNumber}`, tx } as any);
          }
          if (session) await sessionTenderTotals(tx, session.id, advances.map((a) => ({ method: String(a.method), amount: Number(a.amount) })), 1);
        }
        return created;
      });
      await posAudit(actor, `Created booking ${booking.bookingNumber} PKR ${booking.totalAmount}, advance PKR ${advanceTotal}, units reserved`, `PosBooking:${booking.id}`);
      return NextResponse.json({ success: true, booking });
    }

    if (action === "cancel_booking") {
      const booking = await db.posBooking.findUnique({ where: { id: String(body.bookingId || "") }, include: { payments: true } });
      if (!booking) return err("Booking not found", 404);
      if (booking.status === "cancelled" || booking.status === "completed") return err(`Booking is already ${booking.status}`);
      // Ownership (audit H-11): only the booking's salesman or an approver
      // may cancel it and free its reservations.
      if (booking.salesmanId && actor.id && booking.salesmanId !== actor.id && !actorHasPermission(actor, "pos.approve")) {
        return err(`Booking belongs to ${booking.salesmanName || "another salesman"} — only they or a Manager can cancel it`, 403);
      }
      const refundable = r2(booking.advancePaid - booking.advanceAdjusted);
      if (refundable > 0 && !actorHasPermission(actor, "pos.approve")) return err("Cancelling a booking with an advance needs Manager approval", 403);
      const session = await openSession();
      await db.$transaction(async (tx: any) => {
        await lockRow(tx, "PosBooking", booking.id);
        const fresh = await tx.posBooking.findUnique({ where: { id: booking.id }, include: { payments: true } });
        if (!fresh || ["cancelled", "completed"].includes(fresh.status)) throw new Error(`Booking is already ${fresh?.status || "missing"}`);
        const refundNow = r2(fresh.advancePaid - fresh.advanceAdjusted);
        // Per-tender refund (audit H-11): allocate across advance tenders
        // actually received, never 100% by the first method. Pending
        // cheques pay out nothing — they are cancelled against clearing
        // (or bank for pre-clearing-account legacy cheques).
        const clearingAcc = await accountFor("pos_cheque_clearing", tx);
        const pendingCheques = fresh.payments.filter((x: any) => x.kind === "advance" && x.method === "cheque" && x.status === "pending_clearance");
        let legacyPendingTotal = 0;
        for (const pc of pendingCheques) {
          let debitedClearing = false;
          if (pc.journalEntryId) {
            const lines = await tx.journalLine.findMany({ where: { journalEntryId: pc.journalEntryId, accountId: clearingAcc.id } });
            debitedClearing = lines.some((l: any) => (l.debit || 0) > 0);
          }
          if (!debitedClearing) legacyPendingTotal = r2(legacyPendingTotal + Number(pc.amount || 0));
          const advAccount = await accountFor("pos_customer_advances", tx);
          const creditAcc = debitedClearing ? clearingAcc : await accountFor("pos_sale_bank", tx);
          await AccountsPostingService.post({ memo: `Booking cancel — pending cheque ${pc.reference || ""} cancelled ${booking.bookingNumber}`, refType: "pos_booking_refund", refId: booking.id, postedBy: actor.name, tx, lines: [{ accountId: advAccount.id, debit: r2(pc.amount), credit: 0, partyType: "customer", partyId: booking.customerId }, { accountId: creditAcc.id, debit: 0, credit: r2(pc.amount) }] });
          await tx.posPayment.update({ where: { id: pc.id }, data: { status: "cancelled" } });
        }
        const payoutTotal = r2(refundNow - legacyPendingTotal);
        const { parts, remainder } = allocatePayout(fresh.payments, Math.max(0, payoutTotal));
        if (payoutTotal > 0.01 && remainder > 0.01) throw new Error(`Advance refund PKR ${payoutTotal} exceeds advance tenders actually received — reconcile the booking payments with Head of Accounts before cancelling`);
        const cashPart = r2(parts.filter((x) => x.method === "cash").reduce((a, x) => a + x.amount, 0));
        if (cashPart > 0) {
          if (settings.requireOpenRegister && !session) throw new Error("Cash advance refund needs an open register shift");
          if (session) {
            await lockRow(tx, "PosRegisterSession", session.id);
            const freshSession = await tx.posRegisterSession.findUnique({ where: { id: session.id } });
            if (!freshSession || freshSession.status !== "open") throw new Error("Register was closed during the refund — reopen the shift and retry");
            const drawer = r2(freshSession.openingFloat + freshSession.cashSalesAmount + freshSession.cashInTotal - freshSession.cashOutTotal - (freshSession.refundsTotal || 0));
            if (cashPart > drawer + 0.01) throw new Error(`Cash refund PKR ${cashPart} exceeds drawer contents PKR ${drawer} — top up the drawer or refund after deposit`);
          }
        }
        const claimed = await tx.posBooking.updateMany({ where: { id: booking.id, status: fresh.status }, data: { status: "cancelled" } });
        if (claimed.count !== 1) throw new Error("Booking changed while cancelling — refresh and retry");
        await tx.posUnitSerial.updateMany({ where: { bookingId: booking.id, status: "reserved" }, data: { status: "available", bookingId: null, customerId: null, customerName: null } });
        if (parts.length) {
          const advAccount = await accountFor("pos_customer_advances", tx);
          const jLines: any[] = [{ accountId: advAccount.id, debit: payoutTotal, credit: 0, partyType: "customer", partyId: booking.customerId }];
          for (const part of parts) {
            const acc = await accountFor(payoutMapping(part.method), tx);
            jLines.push({ accountId: acc.id, debit: 0, credit: part.amount });
          }
          const je = await AccountsPostingService.post({ memo: `Booking cancel advance refund ${booking.bookingNumber} (${parts.map((x) => `${x.method} ${x.amount}`).join(", ")})`, refType: "pos_booking_refund", refId: booking.id, postedBy: actor.name, lines: jLines, tx });
          for (const part of parts) {
            await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), bookingId: booking.id, sessionId: session?.id || null, customerId: booking.customerId, customerName: booking.customerName, kind: "refund", method: part.method, amount: part.amount, status: "refunded", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
          }
          if (session) await sessionTenderTotals(tx, session.id, parts, -1);
        }
        // Sub-ledger: advance credit is reversed for everything that was
        // credited (received tenders + legacy pending cheques) (M-30).
        const subLedgerDebit = r2(payoutTotal + legacyPendingTotal);
        if (subLedgerDebit > 0 && booking.customerId) {
          await SubLedgerService.recordCustomerEntry({ customerId: booking.customerId, entryType: "advance", documentNumber: `${booking.bookingNumber}-RF`, debit: subLedgerDebit, credit: 0, notes: `Booking cancelled, advance refunded ${booking.bookingNumber}`, tx } as any);
        }
      });
      await posAudit(actor, `Cancelled booking ${booking.bookingNumber}, advance refunded PKR ${refundable}`, `PosBooking:${booking.id}`);
      return NextResponse.json({ success: true });
    }

    if (action === "create_sale") {
      const session = await openSession();
      if (settings.requireOpenRegister && !session) return err("No sale on a closed register — Cashier must open the shift with float first", 409);
      let booking: any = null;
      let quotation: any = null;
      let rawItems = body.items;
      let sourceCustomerId: string | null = null;
      let allowCustomPrice = false;
      // Conversion binding (audit C2): when selling against a booking or
      // quotation, the client only selects quantities; customer, prices,
      // discounts and installation come from the source document, capped
      // at its remaining quantity. Nothing else can ride the conversion.
      const bindSourceLines = (sourceItems: any[], remainingOf: (i: any) => number) => {
        const requested = new Map<string, number>();
        const clientItems: any[] = Array.isArray(body.items) && body.items.length ? body.items : null as any;
        if (clientItems) {
          for (const ci of clientItems) {
            const key = ci.productId ? `p:${ci.productId}` : `s:${String(ci.description || "").trim().toLowerCase()}`;
            requested.set(key, (requested.get(key) || 0) + Number(ci.quantity || 0));
          }
        }
        const mergedSource = new Map<string, any>();
        for (const i of sourceItems) {
          const k = i.productId ? `p:${i.productId}` : `s:${String(i.description || "").trim().toLowerCase()}`;
          const cur = mergedSource.get(k);
          if (cur) { cur.quantity += i.quantity; cur.discountAmount += i.discountAmount || 0; cur._remaining += remainingOf(i); }
          else mergedSource.set(k, { ...i, _remaining: remainingOf(i) });
        }
        const out: any[] = [];
        const seen = new Set<string>();
        for (const i of mergedSource.values()) {
          const key = i.productId ? `p:${i.productId}` : `s:${String(i.description || "").trim().toLowerCase()}`;
          const remaining = i._remaining;
          if (remaining <= 0) continue;
          const qty = clientItems ? Math.min(requested.get(key) || 0, remaining) : remaining;
          if (clientItems && (requested.get(key) || 0) > remaining + 1e-9) throw new Error(`Quantity for "${i.description}" exceeds the source document remaining ${remaining}`);
          if (qty <= 0 || seen.has(key)) continue;
          seen.add(key);
          out.push({
            productId: i.productId, description: i.description, quantity: qty, unitPrice: i.unitPrice,
            discountAmount: r2((i.discountAmount || 0) * (qty / i.quantity)),
            withInstallation: i.withInstallation, installationCharge: i.installationCharge,
          });
        }
        if (clientItems) {
          for (const key of requested.keys()) if (!seen.has(key)) throw new Error("Sale lines must match the booking/quotation lines — extra items need a separate sale");
        }
        return out;
      };
      try {
        if (body.bookingId) {
          booking = await db.posBooking.findUnique({ where: { id: String(body.bookingId) }, include: { items: true } });
          if (!booking) return err("Booking not found", 404);
          if (!["reserved", "partially_sold"].includes(booking.status)) return err(`Booking is ${booking.status}`);
          sourceCustomerId = booking.customerId;
          rawItems = bindSourceLines(booking.items, (i: any) => i.quantity - i.soldQty);
          allowCustomPrice = true;
        } else if (body.quotationId) {
          quotation = await db.posQuotation.findUnique({ where: { id: String(body.quotationId) }, include: { items: true } });
          if (!quotation) return err("Quotation not found", 404);
          if (quotation.status !== "approved") return err(`Quotation is ${quotation.status}; Manager approval is required before sale`);
          if (quotation.validUntil && new Date(quotation.validUntil) < new Date()) return err("Quotation has expired — raise a fresh quotation", 409);
          sourceCustomerId = quotation.customerId;
          rawItems = bindSourceLines(quotation.items, (i: any) => i.quantity);
          allowCustomPrice = true;
        }
      } catch (e: any) {
        return err(e.message, 409);
      }
      if (sourceCustomerId && body.customerId && String(body.customerId) !== sourceCustomerId) return err("Sale customer must match the booking/quotation customer", 409);
      const customerId = sourceCustomerId || body.customerId || null;
      const customer = customerId ? await db.customer.findUnique({ where: { id: String(customerId) } }) : null;
      if (customerId && !customer) return err("Customer not found", 404);
      const lines = await buildLines(rawItems, { allowCustomPrice });
      const taxInclusive = booking ? !!booking.taxInclusive : quotation ? !!quotation.taxInclusive
        : body.taxInclusive !== undefined ? !!body.taxInclusive : !!(customer?.taxInclusive ?? settings.taxInclusiveDefault);
      let orderDiscountPercent = Number(body.orderDiscountPercent) || 0;
      const sourceDoc = booking || quotation;
      if (sourceDoc && sourceDoc.subtotal > 0) {
        // Order discount also comes from the source document on conversion.
        const lineDisc = lines.reduce((sum: number, l: any) => sum + (l.discountAmount || 0), 0);
        const gross = lines.reduce((sum: number, l: any) => sum + l.quantity * l.unitPrice, 0);
        const sourceLineDiscTotal = sourceDoc.items.reduce((sum: number, i: any) => sum + (i.discountAmount || 0), 0);
        const sourceOrderDisc = Math.max(0, sourceDoc.discountAmount - sourceLineDiscTotal);
        const soldFraction = sourceDoc.subtotal > 0 ? gross / sourceDoc.subtotal : 1;
        const orderDisc = sourceOrderDisc * Math.min(1, soldFraction);
        orderDiscountPercent = gross - lineDisc > 0 ? (orderDisc / (gross - lineDisc)) * 100 : 0;
      }
      if (orderDiscountPercent < 0 || orderDiscountPercent > 100) return err("Order discount percent must be between 0 and 100");
      const taxExempt = !!customer?.taxExempt;
      const priced = priceCart(lines, settings, { taxInclusive, orderDiscountPercent, taxExempt });
      const total = priced.total;
      const goodsTax = priced.goodsTax;
      const praTax = priced.praTax;

      // Payments first so the credit gate knows the balance being approved.
      const payments: any[] = Array.isArray(body.payments) ? body.payments.filter((p: any) => Number(p.amount) > 0) : [];
      const tenderErr = tenderError(payments);
      if (tenderErr) return err(tenderErr);
      const saleBranchErr = branchError(body.branch, settings);
      if (saleBranchErr) return err(saleBranchErr);
      // Conversion honours the approved source total (audit H-20): the
      // tax implied by today's settings must match the tax baked into
      // the approved document for the same net value. (Tax-inclusive
      // documents keep the same customer total either way.)
      if (sourceDoc && !taxInclusive) {
        const netSource = r2((sourceDoc.subtotal || 0) - (sourceDoc.discountAmount || 0) + (sourceDoc.installationTotal || 0));
        const netNow = r2(priced.goodsNet + priced.installationTotal);
        if (netSource > 0 && netNow > 0) {
          const expectedTax = r2(((sourceDoc.taxAmount || 0) * netNow) / netSource);
          if (Math.abs(priced.taxAmount - expectedTax) > Math.max(1, expectedTax * 0.001)) {
            return err(`Tax on this sale PKR ${priced.taxAmount} no longer matches the approved ${booking ? "booking" : "quotation"} (expected PKR ${expectedTax} for this portion; tax settings or customer tax status changed since approval) — raise a fresh quotation at current rates`, 409);
          }
        }
      }
      const paidNow = r2(payments.reduce((s, p) => s + Number(p.amount), 0));
      // Uncleared cheques do not reduce the balance (audit C-3): the
      // cheque portion stays in balanceDue (credit gate + recoveries see
      // it) until clear_cheque; the AR journal line excludes it because
      // Cheques in Clearing already carries that debit.
      const chequePending = r2(payments.filter((x) => x.method === "cheque").reduce((sum, x) => sum + Number(x.amount), 0));
      const advanceAvailable = booking ? r2(booking.advancePaid - booking.advanceAdjusted) : 0;
      const advanceUsed = r2(Math.min(Math.max(0, Number(body.advanceUsed ?? advanceAvailable) || 0), advanceAvailable, total));
      if (paidNow + advanceUsed > total + 0.01) return err("Payments exceed the invoice total");
      const balanceDue = r2(total - (paidNow - chequePending) - advanceUsed);

      // Discount / below-minimum / credit gates (audit C1/C2/C3). A bound,
      // single-use approval or a within-limit manager override can waive
      // them; a booking/quotation conversion already carries its approval
      // in its bound prices, so the discount gate is satisfied by source.
      const need = approvalNeeded(lines, priced, settings);
      let approval: any = null;
      if (body.approvalId) approval = await db.posApproval.findUnique({ where: { id: String(body.approvalId) } });
      const managerOverride = !!body.managerOverride && actorHasPermission(actor, "pos.approve") && !need.discountOverManager && need.belowMin.length === 0;
      const discountGateNeeded = (need.discountOverLimit || need.belowMin.length > 0) && !sourceDoc;
      const discountWaived = managerOverride || approvalCovers(approval, "discount", { customerId: customer?.id || null, percent: priced.discountPercent, amount: priced.discountAmount, requestedBy: actor.name });
      if (discountGateNeeded && !discountWaived) {
        return err(`Manager approval required: ${need.belowMin.length ? `below minimum price (${need.belowMin.join(", ")})` : `discount ${priced.discountPercent}% above salesman limit ${settings.salesmanDiscountLimitPercent}%`}. Request a bound approval for this customer/discount, then sell with it.`, 409, { needsApproval: true, ...need, discountPercent: priced.discountPercent });
      }
      let creditGateNeeded = false;
      let managerCreditOverride = false;
      if (balanceDue > 0.01) {
        if (!customer) return err("Credit/balance sale needs a registered customer");
        // Exposure includes non-POS debt via the sub-ledger (audit C-6).
        const { exposureBase } = await posCreditExposure(db, customer.id);
        const exposure = r2(exposureBase + balanceDue);
        const creditOk = customer.creditApproved && customer.creditLimit > 0 && exposure <= customer.creditLimit + 0.01;
        const overdue = await posOverdueCount(db, customer.id, settings);
        creditGateNeeded = !creditOk || overdue > 0;
        // Manager self-override is capped (audit H-8): exposure may not
        // exceed max(approved limit, Settings override cap). Beyond that
        // a bound approval from another manager is required.
        const overrideCap = Math.max(customer.creditApproved ? customer.creditLimit || 0 : 0, settings.managerCreditOverrideMaxAmount || 0);
        managerCreditOverride = !!body.managerOverride && actorHasPermission(actor, "pos.approve") && exposure <= overrideCap + 0.01;
        const creditWaived = managerCreditOverride || approvalCovers(approval, "credit", { customerId: customer.id, amount: balanceDue, requestedBy: actor.name });
        if (creditGateNeeded && !creditWaived) {
          return err(!customer.creditApproved ? "Customer is not an approved credit customer — Manager credit approval required for this customer and amount"
            : overdue > 0 ? "Customer has overdue credit invoices — blocked until paid or Manager approves this credit amount"
            : `Credit exposure PKR ${exposure} exceeds limit PKR ${customer.creditLimit} — Manager credit approval required for this amount`, 409, { needsApproval: true, type: "credit", balanceDue });
        }
      }
      const approvalRelied = !!approval && (
        (discountGateNeeded && !managerOverride && approvalCovers(approval, "discount", { customerId: customer?.id || null, percent: priced.discountPercent, amount: priced.discountAmount, requestedBy: actor.name })) ||
        (creditGateNeeded && !managerCreditOverride && approvalCovers(approval, "credit", { customerId: customer?.id || null, amount: balanceDue, requestedBy: actor.name }))
      );
      const overrideRelied = (discountGateNeeded && managerOverride) || (creditGateNeeded && managerCreditOverride);
      // creditTermsDays 0 = unset in the schema, so it falls back to Settings.
      const termsDays = customer?.creditTermsDays || settings.defaultCreditTermsDays;
      // FBR number (audit H2): manual typed numbers are duplicate-checked;
      // local mode is sequential inside the tx; integration mode stamps NO
      // number until real FBR integration exists (no fake FBR number).
      let manualFbr: string | null = null;
      if (body.fbrInvoiceNumber) {
        if (settings.fbrMode !== "manual") return err("FBR invoice number is system-generated in the current FBR mode — do not type one");
        manualFbr = String(body.fbrInvoiceNumber).trim();
        const dup = await db.posSale.findFirst({ where: { fbrInvoiceNumber: manualFbr }, select: { saleNumber: true } });
        if (dup) return err(`FBR invoice number ${manualFbr} is already used on ${dup.saleNumber}`, 409);
      }

      const sale = await db.$transaction(async (tx: any) => {
        // Serialize on booking/customer/session/approval rows (audit C4).
        if (booking) await lockRow(tx, "PosBooking", booking.id);
        if (quotation) await lockRow(tx, "PosQuotation", quotation.id);
        if (customer) await lockRow(tx, "Customer", customer.id);
        if (session) await lockRow(tx, "PosRegisterSession", session.id);
        if (approvalRelied && approval) {
          const claim = await tx.posApproval.updateMany({
            where: { id: approval.id, status: "approved", consumedAt: null },
            data: { status: "consumed", consumedAt: new Date() },
          });
          if (claim.count !== 1) throw new Error("Approval was already used or changed — request a fresh approval");
        }
        let freshBooking: any = null;
        if (booking) {
          freshBooking = await tx.posBooking.findUnique({ where: { id: booking.id }, include: { items: true } });
          if (!freshBooking || !["reserved", "partially_sold"].includes(freshBooking.status)) throw new Error(`Booking is ${freshBooking?.status || "missing"}`);
          const advAvailNow = r2(freshBooking.advancePaid - freshBooking.advanceAdjusted);
          if (advanceUsed > advAvailNow + 0.01) throw new Error(`Booking advance already adjusted — only PKR ${advAvailNow} remains`);
          for (const item of freshBooking.items) {
            const sold = lines.filter((l: any) => (item.productId ? l.productId === item.productId : !l.productId && l.description === item.description)).reduce((sum: number, l: any) => sum + l.quantity, 0);
            if (sold > item.quantity - item.soldQty + 1e-9) throw new Error(`Quantity for "${item.description}" exceeds booking remaining ${r2(item.quantity - item.soldQty)}`);
          }
        }
        if (quotation) {
          const claim = await tx.posQuotation.updateMany({ where: { id: quotation.id, status: "approved" }, data: { status: "converted" } });
          if (claim.count !== 1) throw new Error("Quotation was already converted or changed — refresh and retry");
          await tx.posApproval.updateMany({ where: { refType: "quotation", refId: quotation.id, status: "approved" }, data: { status: "consumed", consumedAt: new Date() } });
        }
        if (session) {
          const freshSession = await tx.posRegisterSession.findUnique({ where: { id: session.id }, select: { status: true } });
          if (freshSession?.status !== "open") throw new Error("Register was closed while selling — reopen the shift and retry");
        }
        // Credit re-check INSIDE the tx under the Customer row lock
        // (audit C-6): concurrent credit sales can no longer both pass
        // against the same pre-transaction exposure.
        if (customer && balanceDue > 0.01 && (!creditGateNeeded || managerCreditOverride)) {
          const freshCustomer = await tx.customer.findUnique({ where: { id: customer.id } });
          const { exposureBase } = await posCreditExposure(tx, customer.id);
          const exposureNow = r2(exposureBase + balanceDue);
          const overdueNow = await posOverdueCount(tx, customer.id, settings);
          const capNow = managerCreditOverride
            ? Math.max(freshCustomer?.creditApproved ? freshCustomer.creditLimit || 0 : 0, settings.managerCreditOverrideMaxAmount || 0)
            : freshCustomer?.creditLimit || 0;
          if (exposureNow > capNow + 0.01 || (!managerCreditOverride && (!freshCustomer?.creditApproved || overdueNow > 0))) {
            throw new Error(`Credit exposure PKR ${exposureNow} now exceeds the customer's approved limit PKR ${freshCustomer?.creditLimit || 0} (another sale may have just posted) — Manager credit approval required`);
          }
        }
        if (manualFbr) {
          const dupNow = await tx.posSale.findFirst({ where: { fbrInvoiceNumber: manualFbr }, select: { saleNumber: true } });
          if (dupNow) throw new Error(`FBR invoice number ${manualFbr} is already used on ${dupNow.saleNumber}`);
        }
        // Stock: aggregated claims under product locks, availability net of
        // other bookings' reservations, decided inside the tx (C4/D2).
        const wanted = aggregateQty(lines);
        await lockProducts(tx, [...wanted.keys()]);
        for (const [productId, qty] of wanted) {
          const bal = await InventoryService.ledgerBalance(tx, productId);
          const res = await reservedQty(productId, booking?.id, tx);
          if (bal - res < qty - 1e-9) {
            const desc = lines.find((l: any) => l.productId === productId)?.description || "item";
            throw new Error(`Insufficient available stock for "${desc}": available ${r2(bal - res)} (stock ${bal}, reserved for bookings ${res})`);
          }
        }
        for (const [productId, qty] of [...wanted.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          await InventoryService.claimStockOut(tx, productId, qty, `POS AC Hub sale`);
        }
        const fbrInvoiceNumber = manualFbr || (settings.fbrMode === "local" ? await nextSequential(tx, "posSale", "fbrInvoiceNumber", settings.fbrPrefix || "FBR") : null);
        const created = await tx.posSale.create({
          data: {
            saleNumber: docNumber("INV"), totalAmount: total, subtotal: priced.goodsGross,
            discountAmount: priced.discountAmount, taxAmount: r2(goodsTax + praTax),
            amountTendered: paidNow, changeGiven: 0,
            paymentMethod: balanceDue > 0.01 && paidNow === 0 && advanceUsed === 0 ? "credit" : payments.length > 1 ? "split" : payments[0]?.method || (advanceUsed > 0 ? "advance" : "credit"),
            customerName: customer?.name || body.customerName || "Walk-in Customer",
            customerPhone: customer?.phone || body.customerPhone || null, customerId: customer?.id || null,
            cashierName: actor.name, salesmanId: actor.id, salesmanName: booking?.salesmanName || quotation?.salesmanName || actor.name,
            branch: body.branch || booking?.branch || quotation?.branch || settings.locations[0],
            bookingId: booking?.id || null, quotationId: booking?.quotationId || quotation?.id || null,
            fbrInvoiceNumber, fbrStatus: manualFbr ? "manual" : settings.fbrMode === "integration" ? "pending_integration" : settings.fbrMode === "manual" ? "manual_pending" : "local",
            taxInclusive, installationTotal: priced.installationTotal,
            amountPaid: r2(paidNow - chequePending + advanceUsed), balanceDue: Math.max(0, balanceDue),
            dueDate: balanceDue > 0.01 ? pktDueDate(termsDays) : null,
            deliveryStatus: lines.some((l: any) => l.isSerialized || l.withInstallation) || booking ? "pending" : "not_required",
            sessionId: session?.id || null, notes: body.notes || null, status: "completed", isTestData: isTest,
            cashAmount: r2(payments.filter((p) => p.method === "cash").reduce((s, p) => s + Number(p.amount), 0)),
            // Card part only (audit M-21): bank/cheque are not card sales.
            cardAmount: r2(payments.filter((p) => p.method === "card").reduce((s, p) => s + Number(p.amount), 0)),
            items: { create: lines.map((l: any) => ({ productId: l.productId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, discountAmount: r2(l.discountAmount + (priced.goodsGross > 0 ? (priced.orderDiscount * l.quantity * l.unitPrice) / priced.goodsGross : 0)), withInstallation: l.withInstallation, installationCharge: l.installationCharge, lineType: l.lineType })) },
          },
          include: { items: true },
        });
        for (const [productId, qty] of wanted) {
          await tx.stockLedger.create({ data: { productId, qty, direction: "out", refType: "pos_sale", refId: created.id, notes: `POS AC Hub invoice ${created.saleNumber}` } });
        }
        // Serials: exactly qty units, guarded claims (audit D5). A
        // serialized sale that cannot assign every unit rolls back.
        const serialCostByProduct = new Map<string, number>();
        for (const [productId, qty] of wanted) {
          const line = lines.find((l: any) => l.productId === productId);
          if (!line?.isSerialized) continue;
          const needCount = Math.floor(qty);
          const reservedSerials = booking ? await tx.posUnitSerial.findMany({ where: { productId, bookingId: booking.id, status: "reserved" }, take: needCount }) : [];
          let candidates = reservedSerials;
          if (candidates.length < needCount) {
            const extra = await tx.posUnitSerial.findMany({ where: { productId, status: "available" }, take: needCount - candidates.length, orderBy: { receivedAt: "asc" } });
            candidates = [...candidates, ...extra];
          }
          let assigned = 0, costSum = 0;
          for (const serial of candidates) {
            const claim = await tx.posUnitSerial.updateMany({
              where: { id: serial.id, status: serial.status, ...(serial.status === "reserved" ? { bookingId: booking.id } : {}) },
              data: { status: "sold", saleId: created.id, soldAt: new Date(), customerId: customer?.id || null, customerName: created.customerName },
            });
            if (claim.count === 1) { assigned++; costSum = r2(costSum + (serial.costPrice || line.costPrice || 0)); }
          }
          if (assigned < needCount) throw new Error(`"${line.description}" needs ${needCount} registered serial unit(s) to sell (only ${assigned} available) — register serials at GRN first`);
          serialCostByProduct.set(productId, costSum);
        }
        // Revenue journal per PDF accounting table
        const jLines: any[] = [];
        for (const p of payments) {
          const acc = await accountFor(tenderMapping(String(p.method)), tx);
          jLines.push({ accountId: acc.id, debit: r2(Number(p.amount)), credit: 0 });
        }
        if (advanceUsed > 0) {
          const acc = await accountFor("pos_customer_advances", tx);
          jLines.push({ accountId: acc.id, debit: advanceUsed, credit: 0, partyType: "customer", partyId: customer?.id });
        }
        const arDebit = r2(balanceDue - chequePending);
        if (arDebit > 0.01) {
          const acc = await accountFor("pos_sale_receivable", tx);
          jLines.push({ accountId: acc.id, debit: arDebit, credit: 0, partyType: "customer", partyId: customer?.id });
        }
        const goodsRevenueExTax = taxInclusive && !taxExempt ? r2(priced.goodsNet - goodsTax) : priced.goodsNet;
        const installRevenueExTax = taxInclusive && !taxExempt ? r2(priced.installationTotal - praTax) : priced.installationTotal;
        const revenueAcc = await accountFor("pos_sale_revenue", tx);
        if (priced.discountAmount > 0) {
          const discAcc = (await AccountMappingService.resolveAccountOptional({ transactionType: "pos_discount", prismaClient: tx } as any)) || revenueAcc;
          if (discAcc.id !== revenueAcc.id) {
            jLines.push({ accountId: discAcc.id, debit: priced.discountAmount, credit: 0 });
            jLines.push({ accountId: revenueAcc.id, debit: 0, credit: r2(goodsRevenueExTax + priced.discountAmount) });
          } else {
            jLines.push({ accountId: revenueAcc.id, debit: 0, credit: goodsRevenueExTax });
          }
        } else if (goodsRevenueExTax > 0) {
          jLines.push({ accountId: revenueAcc.id, debit: 0, credit: goodsRevenueExTax });
        }
        if (installRevenueExTax > 0) {
          const acc = await accountFor("pos_installation_revenue", tx);
          jLines.push({ accountId: acc.id, debit: 0, credit: installRevenueExTax });
        }
        if (goodsTax > 0) { const acc = await accountFor("sales_tax_payable", tx); jLines.push({ accountId: acc.id, debit: 0, credit: goodsTax }); }
        if (praTax > 0) { const acc = await accountFor("pos_pra_tax", tx); jLines.push({ accountId: acc.id, debit: 0, credit: praTax }); }
        const cleanLines = jLines.filter((l) => l.debit > 0 || l.credit > 0);
        const merged = new Map<string, any>();
        for (const l of cleanLines) {
          const k = `${l.accountId}|${l.partyId || ""}|${l.debit > 0 ? "d" : "c"}`;
          if (merged.has(k)) { merged.get(k).debit = r2(merged.get(k).debit + l.debit); merged.get(k).credit = r2(merged.get(k).credit + l.credit); }
          else merged.set(k, { ...l });
        }
        const je = await AccountsPostingService.post({ memo: `POS AC Hub invoice ${created.saleNumber} — ${created.customerName} (salesman ${created.salesmanName}, ${created.branch})`, refType: "pos_sale", refId: created.id, postedBy: actor.name, lines: [...merged.values()], tx });
        for (const p of payments) {
          await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), saleId: created.id, sessionId: session?.id || null, customerId: customer?.id || null, customerName: created.customerName, salesmanName: created.salesmanName, branch: created.branch, kind: "sale", method: String(p.method), amount: r2(Number(p.amount)), reference: p.reference || null, bankName: p.bankName || null, chequeDate: p.chequeDate ? parsePosDate(p.chequeDate) : null, status: p.method === "cheque" ? "pending_clearance" : "received", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
        }
        if (advanceUsed > 0) {
          await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), saleId: created.id, bookingId: booking.id, customerId: customer?.id || null, customerName: created.customerName, salesmanName: created.salesmanName, branch: created.branch, kind: "advance", method: "advance", amount: advanceUsed, status: "received", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
        }
        if (customer && arDebit > 0.01) {
          await SubLedgerService.recordCustomerEntry({ customerId: customer.id, entryType: "invoice", documentNumber: created.saleNumber, journalEntryId: je.id, debit: arDebit, credit: 0, notes: `POS AC Hub credit balance ${created.saleNumber}`, tx } as any);
        }
        // Advance adjustment in the sub-ledger (audit M-30): the advance
        // credit is consumed against this invoice.
        if (customer && advanceUsed > 0) {
          await SubLedgerService.recordCustomerEntry({ customerId: customer.id, entryType: "advance", documentNumber: created.saleNumber, journalEntryId: je.id, debit: advanceUsed, credit: 0, notes: `Booking advance adjusted on ${created.saleNumber}`, tx } as any);
        }
        // COGS posts at SALE for every product line (audit H5/D11): stock
        // leaves the ledger at sale, so GL inventory and COGS move with it.
        // Delivery no longer posts COGS (that double-counted timing and let
        // pre-delivery returns credit COGS never debited).
        const cogsByStock = new Map<string, number>();
        let cogsTotal = 0;
        for (const [productId, qty] of wanted) {
          const line = lines.find((l: any) => l.productId === productId);
          const lineCost = serialCostByProduct.has(productId) ? serialCostByProduct.get(productId)! : r2((line?.costPrice || 0) * qty);
          if (lineCost <= 0) continue;
          const acc = await InventoryService.stockAccountFor(tx, line, "inventory_cogs_asset");
          cogsByStock.set(acc.id, r2((cogsByStock.get(acc.id) || 0) + lineCost));
          cogsTotal = r2(cogsTotal + lineCost);
        }
        if (cogsTotal > 0) {
          const cogsAcc = await accountFor("pos_cogs_expense", tx);
          await AccountsPostingService.post({ memo: `POS COGS ${created.saleNumber}`, refType: "inventory_cogs", refId: created.id, postedBy: actor.name, lines: [{ accountId: cogsAcc.id, debit: cogsTotal, credit: 0 }, ...[...cogsByStock.entries()].filter(([, v]) => v > 0).map(([accountId, v]) => ({ accountId, debit: 0, credit: v }))], tx });
        }
        if (freshBooking) {
          for (const item of freshBooking.items) {
            const sold = lines.filter((l: any) => (item.productId ? l.productId === item.productId : !l.productId && l.description === item.description)).reduce((sum: number, l: any) => sum + l.quantity, 0);
            if (sold > 0) await tx.posBookingItem.update({ where: { id: item.id }, data: { soldQty: { increment: sold } } });
          }
          const fresh = await tx.posBooking.findUnique({ where: { id: booking.id }, include: { items: true } });
          const done = fresh.items.every((i: any) => i.soldQty >= i.quantity - 1e-9);
          await tx.posBooking.update({ where: { id: booking.id }, data: { advanceAdjusted: { increment: advanceUsed }, status: done ? "completed" : "partially_sold" } });
        }
        if (session) {
          await tx.posRegisterSession.update({
            where: { id: session.id },
            data: {
              totalSalesCount: { increment: 1 }, totalSalesAmount: { increment: total },
              cashSalesAmount: { increment: created.cashAmount || 0 },
              cardSalesAmount: { increment: r2(payments.filter((p) => p.method === "card").reduce((s, p) => s + Number(p.amount), 0)) },
              cardTotal: { increment: r2(payments.filter((p) => p.method === "card").reduce((s, p) => s + Number(p.amount), 0)) },
              bankTotal: { increment: r2(payments.filter((p) => p.method === "bank").reduce((s, p) => s + Number(p.amount), 0)) },
              chequeTotal: { increment: r2(payments.filter((p) => p.method === "cheque").reduce((s, p) => s + Number(p.amount), 0)) },
              creditTotal: { increment: Math.max(0, r2(balanceDue - chequePending)) },
            },
          });
        }
        if (approvalRelied && approval) {
          await tx.posApproval.update({ where: { id: approval.id }, data: { refId: created.id, refNumber: created.saleNumber } });
        }
        if (overrideRelied) {
          // Every manager self-override leaves a consumed approval record
          // (audit H-8), not just an audit line.
          await tx.posApproval.create({ data: { type: creditGateNeeded && managerCreditOverride ? "credit" : "discount", refType: "sale", refId: created.id, refNumber: created.saleNumber, requestedBy: actor.name, decidedBy: actor.name, decidedAt: new Date(), status: "consumed", consumedAt: new Date(), customerId: customer?.id || null, amount: creditGateNeeded ? balanceDue : priced.discountAmount, percent: priced.discountPercent, reason: `Manager self-override at counter by ${actor.name} (${discountGateNeeded ? "discount" : ""}${discountGateNeeded && creditGateNeeded ? "+" : ""}${creditGateNeeded ? "credit" : ""})` } });
        }
        return created;
      });
      await posAudit(actor, `POS AC Hub sale ${sale.saleNumber} PKR ${total} FBR ${sale.fbrInvoiceNumber || "pending"} paid ${paidNow} advance ${advanceUsed} credit ${Math.max(0, balanceDue)}${chequePending > 0 ? ` (cheque pending clearance ${chequePending})` : ""}${overrideRelied ? " [MANAGER OVERRIDE]" : ""}`, `PosSale:${sale.id}`);
      return NextResponse.json({ success: true, sale, priced: { ...priced, total, goodsTax, praTax } });
    }

    if (action === "record_recovery") {
      const sale = await db.posSale.findUnique({ where: { id: String(body.saleId || "") } });
      if (!sale) return err("Invoice not found", 404);
      if (sale.status !== "completed") return err(`Invoice is ${sale.status}; recovery cannot be recorded against it`);
      const amount = r2(Number(body.amount) || 0);
      const wht = r2(Math.max(0, Number(body.whtAmount) || 0));
      if (amount <= 0) return err("Recovery amount must be above zero");
      // WHT is not an uncapped write-off (audit H-16): certificate
      // reference required, and above the Settings % of the invoice a
      // Manager (pos.approve) must record it.
      if (wht > 0) {
        if (!String(body.whtReference || body.reference || "").trim()) return err("WHT deduction needs the WHT certificate/reference number");
        const whtCap = r2(((sale.totalAmount || 0) * settings.whtMaxPercent) / 100);
        if (wht > whtCap + 0.01 && !actorHasPermission(actor, "pos.approve")) {
          return err(`WHT PKR ${wht} exceeds ${settings.whtMaxPercent}% of invoice PKR ${sale.totalAmount} (cap PKR ${whtCap}) — Manager approval required`, 403);
        }
      }
      const method = String(body.method || "cash");
      const tenderErr = tenderError([{ method, amount, reference: body.reference, bankName: body.bankName, chequeDate: body.chequeDate }]);
      if (tenderErr) return err(tenderErr);
      const session = await openSession();
      if (method === "cash" && settings.requireOpenRegister && !session) return err("Cash recovery needs an open register shift", 409);
      const result = await db.$transaction(async (tx: any) => {
        await lockRow(tx, "PosSale", sale.id);
        const fresh = await tx.posSale.findUnique({ where: { id: sale.id } });
        if (!fresh || fresh.status !== "completed") throw new Error("Invoice changed — refresh and retry");
        // Pending recovery cheques already earmark part of the balance;
        // they cannot be collected twice (audit C-3).
        const pendingAgg = await tx.posPayment.aggregate({ where: { saleId: sale.id, kind: "recovery", method: "cheque", status: "pending_clearance" }, _sum: { amount: true, whtAmount: true } });
        const pendingTotal = r2((pendingAgg._sum.amount || 0) + (pendingAgg._sum.whtAmount || 0));
        if (amount + wht + pendingTotal > fresh.balanceDue + 0.01) throw new Error(`Recovery exceeds balance due PKR ${fresh.balanceDue}${pendingTotal > 0 ? ` (PKR ${pendingTotal} already pending cheque clearance)` : ""}`);
        let je: any;
        if (method === "cheque") {
          // Not collected until cleared (C-3): Dr Cheques in Clearing,
          // Cr Customer Advances (pending bucket). Balance, sub-ledger
          // and WHT move only on clear_cheque.
          const clearingAcc = await accountFor("pos_cheque_clearing", tx);
          const advAcc = await accountFor("pos_customer_advances", tx);
          je = await AccountsPostingService.post({ memo: `Recovery cheque pending clearance against ${sale.saleNumber} — ${sale.customerName}`, refType: "pos_recovery", refId: sale.id, postedBy: actor.name, tx, lines: [{ accountId: clearingAcc.id, debit: amount, credit: 0 }, { accountId: advAcc.id, debit: 0, credit: amount, partyType: "customer", partyId: sale.customerId }] });
        } else {
          const tenderAcc = await accountFor(tenderMapping(method), tx);
          const arAcc = await accountFor("pos_sale_receivable", tx);
          const jLines: any[] = [{ accountId: tenderAcc.id, debit: amount, credit: 0 }];
          if (wht > 0) { const whtAcc = await accountFor("wht_receivable", tx); jLines.push({ accountId: whtAcc.id, debit: wht, credit: 0 }); }
          jLines.push({ accountId: arAcc.id, debit: 0, credit: r2(amount + wht), partyType: "customer", partyId: sale.customerId });
          je = await AccountsPostingService.post({ memo: `Recovery against ${sale.saleNumber} — ${sale.customerName} (${method})${wht > 0 ? ` WHT ${wht} ref ${body.whtReference || body.reference}` : ""}`, refType: "pos_recovery", refId: sale.id, postedBy: actor.name, lines: jLines, tx });
        }
        const payment = await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), saleId: sale.id, sessionId: session?.id || null, customerId: sale.customerId, customerName: sale.customerName, salesmanName: sale.salesmanName, branch: sale.branch, kind: "recovery", method, amount, whtAmount: wht, reference: body.reference || null, bankName: body.bankName || null, chequeDate: body.chequeDate ? parsePosDate(body.chequeDate) : null, status: method === "cheque" ? "pending_clearance" : "received", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
        let updated = fresh;
        if (method !== "cheque") {
          updated = await tx.posSale.update({ where: { id: sale.id }, data: { amountPaid: { increment: r2(amount + wht) }, balanceDue: { decrement: r2(amount + wht) } } });
          if (sale.customerId) await SubLedgerService.recordCustomerEntry({ customerId: sale.customerId, entryType: "receipt", documentNumber: payment.paymentNumber, journalEntryId: je.id, debit: 0, credit: r2(amount + wht), notes: `POS recovery ${sale.saleNumber}`, tx } as any);
        }
        if (session) await sessionTenderTotals(tx, session.id, [{ method, amount }], 1);
        return { payment, sale: updated };
      });
      await posAudit(actor, `Recovery PKR ${amount} against ${sale.saleNumber} (${method})${method === "cheque" ? " — pending clearance, balance unchanged until cleared" : ""}`, `PosSale:${sale.id}`);
      return NextResponse.json({ success: true, ...result });
    }

    if (action === "card_settlement") {
      const gross = r2(Number(body.grossAmount) || 0);
      const charges = r2(Math.max(0, Number(body.charges) || 0));
      if (gross <= 0 || charges >= gross) return err("Enter gross card amount and charges below it");
      if (!String(body.reference || "").trim()) return err("Card settlement needs the bank settlement reference");
      // Charges cap (audit H-10): above the Settings % needs pos.approve.
      const chargesCap = r2((gross * settings.cardChargesMaxPercent) / 100);
      if (charges > chargesCap + 0.01 && !actorHasPermission(actor, "pos.approve")) {
        return err(`Card charges PKR ${charges} exceed ${settings.cardChargesMaxPercent}% of gross PKR ${gross} (cap PKR ${chargesCap}) — Manager approval required`, 403);
      }
      const result = await db.$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `pos_card_settlement`);
        // Unsettled = card tenders actually received on live documents,
        // net of card refunds and prior settlements (audit H-10).
        // Refunded sales / cancelled bookings / test data never count.
        const [tenders, priorSettlements, cardRefunds, dupRef] = await Promise.all([
          tx.posPayment.findMany({ where: { method: "card", kind: { in: ["sale", "advance", "recovery"] }, status: { in: ["received", "cleared"] }, isTestData: false }, select: { amount: true, saleId: true, bookingId: true } }),
          tx.posPayment.aggregate({ where: { kind: "card_settlement" }, _sum: { amount: true } }),
          tx.posPayment.aggregate({ where: { kind: "refund", method: "card", status: "refunded", isTestData: false }, _sum: { amount: true } }),
          tx.posPayment.findFirst({ where: { kind: "card_settlement", reference: String(body.reference).trim() }, select: { id: true } }),
        ]);
        if (dupRef) throw new Error(`Settlement reference ${body.reference} is already recorded`);
        const saleIds = [...new Set(tenders.map((t: any) => t.saleId).filter(Boolean))];
        const bookingIds = [...new Set(tenders.map((t: any) => t.bookingId).filter(Boolean))];
        const [sales, bookings] = await Promise.all([
          saleIds.length ? tx.posSale.findMany({ where: { id: { in: saleIds } }, select: { id: true, status: true } }) : [],
          bookingIds.length ? tx.posBooking.findMany({ where: { id: { in: bookingIds } }, select: { id: true, status: true } }) : [],
        ]);
        const deadSales = new Set(sales.filter((x: any) => x.status !== "completed").map((x: any) => x.id));
        const deadBookings = new Set(bookings.filter((x: any) => x.status === "cancelled").map((x: any) => x.id));
        const liveTenders = r2(tenders.filter((t: any) => !(t.saleId && deadSales.has(t.saleId)) && !(t.bookingId && deadBookings.has(t.bookingId))).reduce((a: number, t: any) => a + Number(t.amount || 0), 0));
        const unsettled = r2(liveTenders - (cardRefunds._sum.amount || 0) - (priorSettlements._sum.amount || 0));
        if (gross > unsettled + 0.01) throw new Error(`Gross settlement PKR ${gross} exceeds unsettled card payments PKR ${unsettled}`);
        const bank = await accountFor("pos_sale_bank", tx);
        const clearing = await accountFor("pos_card_clearing", tx);
        const chargesAcc = await accountFor("pos_card_charges", tx);
        const je = await AccountsPostingService.post({
          memo: `Card settlement ${body.reference}`.trim(), refType: "pos_card_settlement", refId: String(body.reference).trim(), postedBy: actor.name, tx,
          lines: [
            { accountId: bank.id, debit: r2(gross - charges), credit: 0 },
            ...(charges > 0 ? [{ accountId: chargesAcc.id, debit: charges, credit: 0 }] : []),
            { accountId: clearing.id, debit: 0, credit: gross },
          ],
        });
        await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), kind: "card_settlement", method: "card", amount: gross, reference: String(body.reference).trim(), status: "settled", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
        return je;
      });
      await posAudit(actor, `Card settlement gross PKR ${gross} charges PKR ${charges}`, `JournalEntry:${result.id}`);
      return NextResponse.json({ success: true, journalEntryId: result.id });
    }

    if (action === "clear_cheque" || action === "bounce_cheque") {
      // Cheque lifecycle (audit C-3/H-19): pending_clearance -> cleared
      // (money moves clearing -> bank and only NOW reduces balances /
      // becomes usable advance) or bounced (put back where it came
      // from). Legacy cheques tendered before the clearing account
      // existed debited bank directly and already reduced balances —
      // detected from their original journal so they are never
      // double-counted.
      const payment = await db.posPayment.findUnique({ where: { id: String(body.paymentId || "") } });
      if (!payment) return err("Payment not found", 404);
      if (payment.method !== "cheque") return err("Only cheque payments clear/bounce here");
      if (payment.status !== "pending_clearance") return err(`Cheque is ${payment.status}; only pending-clearance cheques can be decided`, 409);
      const bounce = action === "bounce_cheque";
      const result = await db.$transaction(async (tx: any) => {
        const claim = await tx.posPayment.updateMany({
          where: { id: payment.id, status: "pending_clearance" },
          data: { status: bounce ? "bounced" : "cleared" },
        });
        if (claim.count !== 1) throw new Error("Cheque was already decided — refresh and retry");
        const amount = r2(payment.amount);
        const wht = r2(payment.whtAmount || 0);
        const clearingAcc = await accountFor("pos_cheque_clearing", tx);
        const bankAcc = await accountFor("pos_sale_bank", tx);
        let debitedClearing = false;
        if (payment.journalEntryId) {
          const lines = await tx.journalLine.findMany({ where: { journalEntryId: payment.journalEntryId, accountId: clearingAcc.id } });
          debitedClearing = lines.some((l: any) => (l.debit || 0) > 0);
        }
        if (!bounce) {
          if (!debitedClearing) return { paymentId: payment.id, status: "cleared", legacy: true };
          await AccountsPostingService.post({ memo: `Cheque cleared ${payment.reference || ""} PKR ${amount}`, refType: "pos_cheque_clear", refId: payment.id, postedBy: actor.name, tx, lines: [{ accountId: bankAcc.id, debit: amount, credit: 0 }, { accountId: clearingAcc.id, debit: 0, credit: amount }] });
          if (payment.kind === "advance" && payment.bookingId) {
            await lockRow(tx, "PosBooking", payment.bookingId);
            const booking = await tx.posBooking.findUnique({ where: { id: payment.bookingId } });
            if (!booking) throw new Error("Booking not found");
            if (booking.status === "cancelled") throw new Error("Booking was cancelled — this cleared cheque is a customer credit; record it manually with Head of Accounts");
            await tx.posBooking.update({ where: { id: booking.id }, data: { advancePaid: { increment: amount } } });
            if (payment.customerId) await SubLedgerService.recordCustomerEntry({ customerId: payment.customerId, entryType: "advance", documentNumber: booking.bookingNumber, debit: 0, credit: amount, notes: `Booking advance cheque cleared ${payment.reference || ""}`, tx } as any);
          } else if (payment.saleId && payment.kind === "recovery") {
            await lockRow(tx, "PosSale", payment.saleId);
            const sale = await tx.posSale.findUnique({ where: { id: payment.saleId } });
            if (!sale || sale.status !== "completed") throw new Error(`Invoice is ${sale?.status || "missing"} — cleared recovery cheque needs manual posting with Head of Accounts`);
            if (amount + wht > sale.balanceDue + 0.01) throw new Error(`Cleared cheque PKR ${amount + wht} exceeds invoice balance PKR ${sale.balanceDue} — reconcile manually with Head of Accounts`);
            const advAcc = await accountFor("pos_customer_advances", tx);
            const arAcc = await accountFor("pos_sale_receivable", tx);
            const jLines: any[] = [{ accountId: advAcc.id, debit: amount, credit: 0, partyType: "customer", partyId: payment.customerId }];
            if (wht > 0) { const whtAcc = await accountFor("wht_receivable", tx); jLines.push({ accountId: whtAcc.id, debit: wht, credit: 0 }); }
            jLines.push({ accountId: arAcc.id, debit: 0, credit: r2(amount + wht), partyType: "customer", partyId: payment.customerId });
            const je = await AccountsPostingService.post({ memo: `Recovery cheque cleared ${payment.reference || ""} — invoice ${sale.saleNumber}`, refType: "pos_recovery", refId: sale.id, postedBy: actor.name, tx, lines: jLines });
            await tx.posSale.update({ where: { id: sale.id }, data: { amountPaid: { increment: r2(amount + wht) }, balanceDue: { decrement: r2(amount + wht) } } });
            if (payment.customerId) await SubLedgerService.recordCustomerEntry({ customerId: payment.customerId, entryType: "receipt", documentNumber: payment.paymentNumber, journalEntryId: je.id, debit: 0, credit: r2(amount + wht), notes: `POS recovery cheque cleared ${sale.saleNumber}`, tx } as any);
          } else if (payment.saleId) {
            await lockRow(tx, "PosSale", payment.saleId);
            const sale = await tx.posSale.findUnique({ where: { id: payment.saleId } });
            if (!sale || sale.status !== "completed") throw new Error(`Invoice is ${sale?.status || "missing"} — cleared cheque needs manual posting with Head of Accounts`);
            if (amount > sale.balanceDue + 0.01) throw new Error(`Cleared cheque PKR ${amount} exceeds invoice balance PKR ${sale.balanceDue} — reconcile manually with Head of Accounts`);
            await tx.posSale.update({ where: { id: sale.id }, data: { amountPaid: { increment: amount }, balanceDue: { decrement: amount } } });
          } else {
            throw new Error("Cheque payment is not linked to a booking or invoice");
          }
          return { paymentId: payment.id, status: "cleared" };
        }
        // Bounce.
        if (payment.kind === "advance" && payment.bookingId) {
          await lockRow(tx, "PosBooking", payment.bookingId);
          const booking = await tx.posBooking.findUnique({ where: { id: payment.bookingId } });
          if (!booking) throw new Error("Booking not found");
          const advAcc = await accountFor("pos_customer_advances", tx);
          if (debitedClearing) {
            // Advance was never usable, so nothing to claw back (C-3/H-19):
            // cancel the pending liability against clearing.
            await AccountsPostingService.post({ memo: `Cheque bounced ${payment.reference || ""} — booking advance ${booking.bookingNumber}`, refType: "pos_cheque_bounce", refId: payment.id, postedBy: actor.name, tx, lines: [{ accountId: advAcc.id, debit: amount, credit: 0, partyType: "customer", partyId: payment.customerId }, { accountId: clearingAcc.id, debit: 0, credit: amount }] });
          } else {
            if (booking.advanceAdjusted > 0) throw new Error("Advance cheque already adjusted against a sale — bounce it against that invoice manually with Head of Accounts");
            await AccountsPostingService.post({ memo: `Cheque bounced ${payment.reference || ""} — booking advance ${booking.bookingNumber}`, refType: "pos_cheque_bounce", refId: payment.id, postedBy: actor.name, tx, lines: [{ accountId: advAcc.id, debit: amount, credit: 0, partyType: "customer", partyId: payment.customerId }, { accountId: bankAcc.id, debit: 0, credit: amount }] });
            await tx.posBooking.update({ where: { id: booking.id }, data: { advancePaid: { decrement: amount } } });
            if (payment.customerId) await SubLedgerService.recordCustomerEntry({ customerId: payment.customerId, entryType: "advance", documentNumber: `${booking.bookingNumber}-CHQ`, debit: amount, credit: 0, notes: `Advance cheque bounced ${payment.reference || ""}`, tx } as any);
          }
        } else if (payment.saleId) {
          await lockRow(tx, "PosSale", payment.saleId);
          const sale = await tx.posSale.findUnique({ where: { id: payment.saleId }, include: { returns: true } });
          if (!sale) throw new Error("Invoice not found");
          // Never resurrect a refunded/returned invoice (audit H-19).
          if (sale.status !== "completed") throw new Error(`Invoice is ${sale.status} — bounced cheque must be recorded as a customer receivable manually with Head of Accounts, not against this invoice`);
          if (sale.returns.some((r: any) => ["received", "completed"].includes(r.status))) throw new Error("Goods were already returned/refunded on this invoice — bounced cheque must be recorded manually with Head of Accounts");
          const arAcc = await accountFor("pos_sale_receivable", tx);
          if (payment.kind === "recovery" && debitedClearing) {
            const advAcc = await accountFor("pos_customer_advances", tx);
            await AccountsPostingService.post({ memo: `Recovery cheque bounced ${payment.reference || ""} — invoice ${sale.saleNumber} (balance was never reduced)`, refType: "pos_cheque_bounce", refId: payment.id, postedBy: actor.name, tx, lines: [{ accountId: advAcc.id, debit: amount, credit: 0, partyType: "customer", partyId: payment.customerId }, { accountId: clearingAcc.id, debit: 0, credit: amount }] });
          } else if (debitedClearing) {
            // Sale cheque: balanceDue already includes it; AR now becomes real.
            const je = await AccountsPostingService.post({ memo: `Cheque bounced ${payment.reference || ""} — invoice ${sale.saleNumber}`, refType: "pos_cheque_bounce", refId: payment.id, postedBy: actor.name, tx, lines: [{ accountId: arAcc.id, debit: amount, credit: 0, partyType: "customer", partyId: payment.customerId }, { accountId: clearingAcc.id, debit: 0, credit: amount }] });
            if (!sale.dueDate) await tx.posSale.update({ where: { id: sale.id }, data: { dueDate: pktDueDate(settings.defaultCreditTermsDays) } });
            if (payment.customerId) await SubLedgerService.recordCustomerEntry({ customerId: payment.customerId, entryType: "invoice", documentNumber: `${sale.saleNumber}-CHQ`, journalEntryId: je.id, debit: amount, credit: 0, notes: `Cheque bounced ${payment.reference || ""} vs ${sale.saleNumber}`, tx } as any);
          } else {
            // Legacy: bank was debited and balance reduced at tender.
            const totalBack = payment.kind === "recovery" ? r2(amount + wht) : amount;
            const jLines: any[] = [{ accountId: arAcc.id, debit: totalBack, credit: 0, partyType: "customer", partyId: payment.customerId }, { accountId: bankAcc.id, debit: 0, credit: amount }];
            if (payment.kind === "recovery" && wht > 0) { const whtAcc = await accountFor("wht_receivable", tx); jLines.push({ accountId: whtAcc.id, debit: 0, credit: wht }); }
            const je = await AccountsPostingService.post({ memo: `Cheque bounced ${payment.reference || ""} — invoice ${sale.saleNumber}`, refType: "pos_cheque_bounce", refId: payment.id, postedBy: actor.name, tx, lines: jLines });
            await tx.posSale.update({ where: { id: sale.id }, data: { amountPaid: { decrement: totalBack }, balanceDue: { increment: totalBack }, dueDate: sale.dueDate || pktDueDate(settings.defaultCreditTermsDays) } });
            if (payment.customerId) await SubLedgerService.recordCustomerEntry({ customerId: payment.customerId, entryType: "invoice", documentNumber: `${sale.saleNumber}-CHQ`, journalEntryId: je.id, debit: totalBack, credit: 0, notes: `Cheque bounced ${payment.reference || ""} vs ${sale.saleNumber}`, tx } as any);
          }
        } else {
          throw new Error("Cheque payment is not linked to a booking or invoice");
        }
        return { paymentId: payment.id, status: "bounced", amount: payment.amount };
      });
      await posAudit(actor, `${bounce ? "Cheque bounced" : "Cheque cleared"} ${payment.reference || payment.paymentNumber} PKR ${payment.amount}`, `PosPayment:${payment.id}`);
      return NextResponse.json({ success: true, ...result });
    }

    if (action === "register_serials") {
      const product = await db.product.findUnique({ where: { id: String(body.productId || "") } });
      if (!product) return err("Select the AC model/product", 404);
      const serialLocErr = branchError(body.location, settings);
      if (serialLocErr) return err(serialLocErr);
      // Flipping a stocked non-serialized product to serialized would
      // strand its existing stock (audit M-32, same guard as update_price).
      if (!product.isSerialized) {
        const onHand = await InventoryService.ledgerBalance(prisma, product.id);
        if (Math.abs(onHand) > 1e-9 && !body.addToStock) return err(`"${product.name}" has ${onHand} non-serialized stock on hand — it cannot become serialized until that stock is cleared (existing stock would become unsellable)`, 409);
      }
      const pairs: any[] = Array.isArray(body.pairs) ? body.pairs : [];
      if (!pairs.length) return err("Enter at least one indoor + outdoor serial pair");
      const norm = (v: any) => String(v || "").trim().toUpperCase();
      const cleaned = pairs.map((pair) => ({ indoor: String(pair.indoorSerial || "").trim(), outdoor: String(pair.outdoorSerial || "").trim() }));
      for (const c of cleaned) if (!c.indoor || !c.outdoor) return err("Every unit needs BOTH indoor and outdoor serials (pair = one unit)");
      if (norm(cleaned[0].indoor) === norm(cleaned[0].outdoor)) return err("Indoor and outdoor serials of a unit cannot be identical");
      // Cross-field, case-insensitive uniqueness within the batch (audit C6).
      const seenNorm = new Set<string>();
      for (const c of cleaned) {
        for (const v of [norm(c.indoor), norm(c.outdoor)]) {
          if (seenNorm.has(v)) return err(`Serial ${v} appears twice in this batch (indoor/outdoor)`, 409);
          seenNorm.add(v);
        }
      }
      // Stock-in verification (audit C6): addToStock is only against a real
      // GRN line for THIS product with unregistered accepted qty, at the
      // GRN/PO cost — never a client-supplied cost or free-string GRN.
      // Opening serials without a GRN register the serials only; the stock
      // itself must come through opening-stock/adjustment with its own
      // approval trail.
      let grnItem: any = null;
      let unitCost = Number(product.costPrice) || 0;
      if (body.addToStock) {
        if (!body.grnItemId && !body.grnId) return err("Adding serials to stock needs the GRN they arrived on (select the GRN line). Without a GRN, register serials only and bring stock in via opening stock/adjustment.", 409);
        grnItem = body.grnItemId
          ? await db.goodsReceiptItem.findUnique({ where: { id: String(body.grnItemId) }, include: { grn: true, poItem: true } })
          : await db.goodsReceiptItem.findFirst({ where: { grnId: String(body.grnId), productId: product.id }, include: { grn: true, poItem: true } });
        if (!grnItem) return err("GRN line not found for this product", 404);
        if (grnItem.productId !== product.id) return err("GRN line is for a different product", 409);
        if (body.grnId && grnItem.grnId !== String(body.grnId)) return err("GRN line does not belong to that GRN", 409);
        unitCost = Number(grnItem.poItem?.unitCost ?? product.costPrice) || 0;
      }
      if (!body.addToStock && body.grnId) {
        const grn = await db.goodsReceipt.findUnique({ where: { id: String(body.grnId) }, select: { id: true } });
        if (!grn) return err("GRN not found — serials cannot be tagged to an unverified GRN", 404);
      }
      const created = await db.$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `pos_serial_register`);
        // Re-check duplicates across BOTH serial fields, normalised.
        const norms = [...seenNorm];
        const dup = await tx.posUnitSerial.findFirst({
          where: { OR: [{ indoorNorm: { in: norms } }, { outdoorNorm: { in: norms } }, { indoorSerial: { in: cleaned.flatMap((c) => [c.indoor, c.outdoor]) } }, { outdoorSerial: { in: cleaned.flatMap((c) => [c.indoor, c.outdoor]) } }] },
        });
        if (dup) throw new Error(`Serial already registered: ${dup.indoorSerial} / ${dup.outdoorSerial}`);
        if (body.addToStock && grnItem) {
          const already = await tx.posUnitSerial.count({ where: { grnItemId: grnItem.id } });
          const accepted = Number(grnItem.quantityAccepted || grnItem.quantityReceived) || 0;
          if (already + cleaned.length > accepted + 1e-9) {
            throw new Error(`GRN line accepted ${accepted} unit(s), ${already} serial(s) already registered — cannot register ${cleaned.length} more against it`);
          }
          // GRN procurement already stocked these units (ledger + GL). The
          // serial registration must not stock them a second time: only
          // stock in when no GRN stock ledger exists for this GRN/product.
          const grnLedger = await tx.stockLedger.findFirst({ where: { productId: product.id, direction: "in", refId: { in: [grnItem.grnId, grnItem.grn?.grnNumber || ""] } }, select: { id: true } }); // any prior stock-in path, not just refType grn (M-32)
          if (grnLedger) throw new Error("This GRN already added the units to stock via procurement — register the serials WITHOUT 'add to stock' to avoid double stocking");
        }
        const rows: any[] = [];
        for (const c of cleaned) {
          rows.push(await tx.posUnitSerial.create({
            data: {
              productId: product.id, indoorSerial: c.indoor, outdoorSerial: c.outdoor,
              indoorNorm: norm(c.indoor), outdoorNorm: norm(c.outdoor),
              status: "available", location: body.location || settings.locations[0],
              grnId: grnItem?.grnId || body.grnId || null, grnItemId: grnItem?.id || null,
              costPrice: r2(unitCost), notes: body.notes || null, isTestData: isTest,
            },
          }));
        }
        if (body.addToStock) {
          await tx.product.update({ where: { id: product.id }, data: { stockQuantity: { increment: rows.length }, isSerialized: true } });
          await tx.stockLedger.create({ data: { productId: product.id, qty: rows.length, direction: "in", refType: "grn", refId: grnItem.grnId, notes: `Serial units registered against GRN ${grnItem.grn?.grnNumber || grnItem.grnId}: ${rows.map((c) => `${c.indoorSerial}/${c.outdoorSerial}`).join(", ")}` } });
          const cost = r2(unitCost * rows.length);
          if (cost > 0) {
            const stockAcc = await InventoryService.stockAccountFor(tx, product, "inventory_cogs_asset");
            const creditAcc = await accountFor("grn_receipt_clearing", tx);
            await AccountsPostingService.post({ memo: `GRN serial stock ${product.name} x${rows.length}`, refType: "pos_serial_stock_in", refId: rows[0].id, postedBy: actor.name, lines: [{ accountId: stockAcc.id, debit: cost, credit: 0 }, { accountId: creditAcc.id, debit: 0, credit: cost }], tx });
          }
        } else if (!product.isSerialized) {
          await tx.product.update({ where: { id: product.id }, data: { isSerialized: true } });
        }
        return rows;
      });
      await posAudit(actor, `Registered ${created.length} serial unit(s) for ${product.name} at ${body.location || settings.locations[0]}${grnItem ? ` against GRN ${grnItem.grn?.grnNumber || grnItem.grnId}` : ""}`, `Product:${product.id}`);
      return NextResponse.json({ success: true, serials: created.map((c: any) => (canSeeCosts(actor) ? c : { ...c, costPrice: null })) });
    }

    if (action === "transfer_serial") {
      const serial = await db.posUnitSerial.findUnique({ where: { id: String(body.serialId || "") } });
      if (!serial) return err("Serial not found", 404);
      if (!["available", "reserved"].includes(serial.status)) return err(`Unit is ${serial.status}; only available/reserved units transfer between locations`);
      const toLocation = String(body.toLocation || "").trim();
      if (!toLocation || !settings.locations.includes(toLocation)) return err(`Transfer location must be one of: ${settings.locations.join(", ")}`);
      const claim = await db.posUnitSerial.updateMany({ where: { id: serial.id, status: serial.status }, data: { location: toLocation } });
      if (claim.count !== 1) return err("Unit changed while transferring — refresh and retry", 409);
      const updated = await db.posUnitSerial.findUnique({ where: { id: serial.id } });
      await posAudit(actor, `Transferred unit ${serial.indoorSerial}/${serial.outdoorSerial} ${serial.location} -> ${toLocation} (transfer, not sale)`, `PosUnitSerial:${serial.id}`);
      return NextResponse.json({ success: true, serial: canSeeCosts(actor) ? updated : { ...updated, costPrice: null } });
    }

    if (action === "create_delivery") {
      const sale = await db.posSale.findUnique({ where: { id: String(body.saleId || "") }, include: { items: { include: { product: true } }, deliveryNotes: { include: { items: true } } } });
      if (!sale) return err("Invoice not found", 404);
      if (sale.status !== "completed") return err(`Invoice is ${sale.status}`);
      if (!String(body.driverName || "").trim() || !String(body.vehicleNumber || "").trim()) return err("Gate pass needs driver name and vehicle number");
      const dBranchErr = branchError(body.branch, settings);
      if (dBranchErr) return err(dBranchErr);
      // Unsigned gate pass needs a Manager (audit M-31).
      if (!String(body.signatureName || "").trim() && !actorHasPermission(actor, "pos.approve")) return err("Gate pass needs the receiver's signature name — a Manager (pos.approve) may override for an unsigned delivery", 403);
      // Goods do not leave on an uncleared cheque (audit C-3) unless a
      // Manager releases them.
      const pendingCheque = await db.posPayment.findFirst({ where: { saleId: sale.id, method: "cheque", status: "pending_clearance" }, select: { reference: true, amount: true } });
      if (pendingCheque && !actorHasPermission(actor, "pos.approve")) return err(`Cheque ${pendingCheque.reference || ""} PKR ${pendingCheque.amount} is pending clearance — delivery is blocked until it clears or a Manager releases it`, 409);
      const alreadyDelivered = new Map<string, number>();
      for (const d of sale.deliveryNotes) for (const i of d.items) if (i.saleItemId) alreadyDelivered.set(i.saleItemId, (alreadyDelivered.get(i.saleItemId) || 0) + i.quantity);
      // Returned units are no longer deliverable (audit C-2).
      const saleReturns = await db.posReturn.findMany({ where: { saleId: sale.id, status: { in: ["pending_approval", "approved", "received", "completed"] } }, include: { items: true } });
      const alreadyReturned = new Map<string, number>();
      for (const r of saleReturns) for (const i of r.items) if (i.saleItemId) alreadyReturned.set(i.saleItemId, (alreadyReturned.get(i.saleItemId) || 0) + i.quantity);
      const rawInput: any[] = Array.isArray(body.items) && body.items.length ? body.items : sale.items.filter((i: any) => i.productId).map((i: any) => ({ saleItemId: i.id, quantity: i.quantity - (alreadyDelivered.get(i.id) || 0) - (alreadyReturned.get(i.id) || 0) })).filter((i: any) => i.quantity > 0);
      if (!rawInput.length) return err("Nothing to deliver on this invoice");
      // Aggregate duplicate delivery lines per sale item (audit H3/C4).
      const byItem = new Map<string, { saleItemId: string; quantity: number; serialPairs: any[] }>();
      for (const raw of rawInput) {
        const cur = byItem.get(String(raw.saleItemId)) || { saleItemId: String(raw.saleItemId), quantity: 0, serialPairs: [] };
        cur.quantity = r2(cur.quantity + Number(raw.quantity || 0));
        if (Array.isArray(raw.serialPairs)) cur.serialPairs.push(...raw.serialPairs.filter((x: any) => x.indoorSerial || x.outdoorSerial));
        byItem.set(String(raw.saleItemId), cur);
      }
      const rawItems = [...byItem.values()].filter((i) => i.quantity > 0);
      if (!rawItems.length) return err("Enter a delivery quantity above zero");

      const result = await db.$transaction(async (tx: any) => {
        await lockRow(tx, "PosSale", sale.id);
        const freshSale = await tx.posSale.findUnique({ where: { id: sale.id }, include: { items: { include: { product: true } }, deliveryNotes: { include: { items: true } } } });
        if (!freshSale || freshSale.status !== "completed") throw new Error(`Invoice is ${freshSale?.status || "missing"}`);
        const deliveredQty = new Map<string, number>();
        for (const d of freshSale.deliveryNotes) for (const i of d.items) if (i.saleItemId) deliveredQty.set(i.saleItemId, (deliveredQty.get(i.saleItemId) || 0) + i.quantity);
        const freshReturns = await tx.posReturn.findMany({ where: { saleId: sale.id, status: { in: ["pending_approval", "approved", "received", "completed"] } }, include: { items: true } });
        const returnedQty = new Map<string, number>();
        for (const r of freshReturns) for (const i of r.items) if (i.saleItemId) returnedQty.set(i.saleItemId, (returnedQty.get(i.saleItemId) || 0) + i.quantity);
        const delivery = await tx.posDeliveryNote.create({
          data: {
            deliveryNumber: docNumber("DLV"), gatePassNumber: docNumber("GP"), saleId: sale.id,
            customerId: sale.customerId, customerName: sale.customerName, branch: body.branch || sale.branch,
            status: "delivered", driverName: String(body.driverName).trim(), vehicleNumber: String(body.vehicleNumber).trim(),
            signatureName: body.signatureName || null, signedAt: body.signatureName ? new Date() : null,
            deliveredBy: actor.name, notes: body.notes || null, isTestData: isTest,
          },
        });
        const installLines: any[] = [];
        const usedSerialIds = new Set<string>();
        for (const raw of rawItems) {
          const item = freshSale.items.find((i: any) => i.id === raw.saleItemId);
          if (!item) throw new Error("Delivery line does not belong to this invoice");
          if (!item.productId) throw new Error(`"${item.description}" is a service line and is not delivered`);
          const qty = Number(raw.quantity);
          const remaining = item.quantity - (deliveredQty.get(item.id) || 0) - (returnedQty.get(item.id) || 0); // C-2
          if (!Number.isFinite(qty) || qty <= 0 || qty > remaining + 1e-9) throw new Error(`Delivery quantity for "${item.description}" exceeds remaining ${remaining}`);
          const isSerialized = !!item.product?.isSerialized;
          if (isSerialized && !Number.isInteger(qty)) throw new Error(`"${item.description}" is serialized — delivery quantity must be a whole number`);
          // Serial resolution (audit H3): explicit pairs must match BOTH
          // serials of the same unit, count must equal qty, no duplicates,
          // and the unit must be sold on THIS invoice.
          let serials: any[] = [];
          const pairs: any[] = raw.serialPairs;
          if (pairs.length) {
            if (pairs.length !== qty) throw new Error(`"${item.description}": ${pairs.length} serial pair(s) scanned for delivery qty ${qty} — they must match exactly`);
            for (const pair of pairs) {
              const indoor = String(pair.indoorSerial || "").trim();
              const outdoor = String(pair.outdoorSerial || "").trim();
              if (!indoor || !outdoor) throw new Error("Every delivered unit needs BOTH indoor and outdoor serials scanned");
              const serial = await tx.posUnitSerial.findFirst({
                where: { indoorSerial: { equals: indoor, mode: "insensitive" }, outdoorSerial: { equals: outdoor, mode: "insensitive" } },
              });
              if (!serial) throw new Error(`Serial pair ${indoor}/${outdoor} is not a registered unit (indoor and outdoor must belong to the same unit)`);
              if (usedSerialIds.has(serial.id)) throw new Error(`Unit ${serial.indoorSerial} is scanned twice on this delivery`);
              usedSerialIds.add(serial.id);
              if (serial.productId !== item.productId) throw new Error(`Serial ${serial.indoorSerial} belongs to a different model`);
              if (serial.saleId !== sale.id || serial.status !== "sold") throw new Error(`Unit ${serial.indoorSerial} is not sold-and-awaiting-delivery on invoice ${sale.saleNumber} (status ${serial.status})`);
              serials.push(serial);
            }
          } else if (isSerialized) {
            serials = await tx.posUnitSerial.findMany({ where: { saleId: sale.id, productId: item.productId, status: "sold" }, take: Math.floor(qty), orderBy: { soldAt: "asc" } });
            if (serials.length < Math.floor(qty)) throw new Error(`"${item.description}" needs ${Math.floor(qty)} indoor+outdoor serial pair(s) on the delivery note (found ${serials.length} sold on this invoice)`);
            for (const serial of serials) {
              if (usedSerialIds.has(serial.id)) throw new Error(`Unit ${serial.indoorSerial} is scanned twice on this delivery`);
              usedSerialIds.add(serial.id);
            }
          }
          if (serials.length) {
            for (const serial of serials) {
              const claim = await tx.posUnitSerial.updateMany({
                where: { id: serial.id, status: "sold", saleId: sale.id },
                data: { status: "delivered", deliveredAt: new Date(), customerId: sale.customerId, customerName: sale.customerName, location: body.branch || sale.branch || serial.location },
              });
              if (claim.count !== 1) throw new Error(`Unit ${serial.indoorSerial} changed while delivering — refresh and retry`);
              await tx.posDeliveryItem.create({ data: { deliveryId: delivery.id, saleItemId: item.id, productId: item.productId, description: item.description, quantity: 1, serialId: serial.id, indoorSerial: serial.indoorSerial, outdoorSerial: serial.outdoorSerial } });
              // Warranty runs from DELIVERY (audit M2), with dates refreshed
              // on a genuine re-delivery after return/resale.
              const months = item.product?.warrantyMonths || settings.defaultWarrantyMonths;
              const startDate = new Date();
              const end = new Date(startDate); end.setMonth(end.getMonth() + months);
              await tx.posWarranty.upsert({
                where: { serialId: serial.id },
                create: { serialId: serial.id, productId: item.productId, customerId: sale.customerId, customerName: sale.customerName, saleId: sale.id, invoiceNumber: sale.saleNumber, startDate, endDate: end, warrantyMonths: months, status: "active", isTestData: isTest },
                update: { customerId: sale.customerId, customerName: sale.customerName, saleId: sale.id, invoiceNumber: sale.saleNumber, startDate, endDate: end, warrantyMonths: months, status: "active" },
              });
            }
          } else {
            await tx.posDeliveryItem.create({ data: { deliveryId: delivery.id, saleItemId: item.id, productId: item.productId, description: item.description, quantity: qty } });
          }
          if (item.withInstallation) installLines.push({ item, qty, serials });
          // No COGS here: it posted at sale with the stock movement (H5).
        }
        // Installation job: exactly one per sale (audit H4), anchored on
        // PosSale.installationJobId under the sale-row lock — partial
        // deliveries and non-serialized lines included. Later partial
        // deliveries append their units to the same job.
        let job: any = null;
        let installJobSkipped: string | null = null;
        if (installLines.length) {
          if (!sale.customerId) {
            installJobSkipped = "Walk-in sale has no customer record — create the installation job manually once the customer is registered";
          } else if (!freshSale.installationJobId) {
            job = await tx.job.create({
              data: {
                jobNumber: await nextJobNumber(tx), customerId: sale.customerId, jobType: "installation", status: "Created",
                paymentCollectionMode: "office",
                remarks: `POS installation from invoice ${sale.saleNumber}. Units: ${installLines.map((l: any) => `${l.item.description} x${l.qty}${l.serials.length ? ` [${l.serials.map((x: any) => `${x.indoorSerial}/${x.outdoorSerial}`).join(", ")}]` : ""}`).join("; ")}. Dispatcher to assign technician. Feedback call after installation.`,
                items: { create: installLines.map((l: any) => ({ description: `Installation — ${l.item.description}`, quantityPlanned: l.qty, unitRate: l.item.installationCharge || 0 })) },
              },
            });
            await tx.jobStatusHistory.create({ data: { jobId: job.id, fromStatus: "Created", toStatus: "Created", changedBy: actor.name, metaJson: JSON.stringify({ source: "pos_ac_hub", saleNumber: sale.saleNumber }) } }).catch(() => null);
            const claim = await tx.posSale.updateMany({ where: { id: sale.id, installationJobId: null }, data: { installationJobId: job.id } });
            if (claim.count !== 1) throw new Error("Installation job was already created for this sale — refresh and retry");
            await tx.posWarranty.updateMany({ where: { saleId: sale.id }, data: { installationJobId: job.id } });
          } else {
            job = await tx.job.findUnique({ where: { id: freshSale.installationJobId } });
            if (job && !["Completed", "Finalized", "Cancelled"].includes(job.status)) {
              for (const l of installLines) {
                await tx.jobItem.create({ data: { jobId: job.id, description: `Installation — ${l.item.description} (later delivery ${delivery.deliveryNumber})`, quantityPlanned: l.qty, unitRate: l.item.installationCharge || 0 } });
              }
              await tx.posWarranty.updateMany({ where: { saleId: sale.id, installationJobId: null }, data: { installationJobId: job.id } });
            }
          }
        }
        const allDeliveries = await tx.posDeliveryNote.findMany({ where: { saleId: sale.id }, include: { items: true } });
        const doneQty = new Map<string, number>();
        for (const d of allDeliveries) for (const i of d.items) if (i.saleItemId) doneQty.set(i.saleItemId, (doneQty.get(i.saleItemId) || 0) + i.quantity);
        const productItems = freshSale.items.filter((i: any) => i.productId);
        const fully = productItems.every((i: any) => (doneQty.get(i.id) || 0) + (returnedQty.get(i.id) || 0) >= i.quantity - 1e-9);
        await tx.posSale.update({ where: { id: sale.id }, data: { deliveryStatus: fully ? "delivered" : "partial" } });
        const full = await tx.posDeliveryNote.findUnique({ where: { id: delivery.id }, include: { items: true } });
        return { delivery: full, job, installJobSkipped };
      });
      await posAudit(actor, `Delivery ${result.delivery.deliveryNumber} gate pass ${result.delivery.gatePassNumber} for ${sale.saleNumber}${result.job ? `, installation job ${result.job.jobNumber}` : ""}`, `PosDeliveryNote:${result.delivery.id}`);
      return NextResponse.json({ success: true, ...result });
    }

    if (action === "sync_installation") {
      // A unit sold with installation closes only when its job completes:
      // sync job completion -> serial Installed + warranty installation date.
      const warranties = await db.posWarranty.findMany({ where: { installationJobId: { not: null } }, include: { serial: true } });
      let updated = 0;
      for (const w of warranties) {
        const job = await db.job.findUnique({ where: { id: w.installationJobId }, select: { status: true, finalizedAt: true } });
        if (job && ["Completed", "CompletedPendingVerification", "Finalized", "Verified"].includes(job.status) && w.serial.status === "delivered") {
          await db.posUnitSerial.update({ where: { id: w.serialId }, data: { status: "installed", installedAt: job.finalizedAt || new Date() } });
          updated++;
        }
      }
      await posAudit(actor, `Synced installation completion to ${updated} serial unit(s)`, "PosUnitSerial:sync");
      return NextResponse.json({ success: true, updated });
    }

    if (action === "installation_extra") {
      // Extra pipe / holes / brazing beyond package (audit H6): billed as a
      // SUPPLEMENTARY invoice — the posted invoice is never edited. The job
      // must be the POS installation job of the named sale.
      const job = await db.job.findUnique({ where: { id: String(body.jobId || "") }, include: { customer: true } });
      if (!job) return err("Installation job not found", 404);
      if (!body.saleId) return err("Select the original invoice for this extra — it is never attached to the customer's latest sale automatically");
      const sale = await db.posSale.findUnique({ where: { id: String(body.saleId) } });
      if (!sale) return err("Original invoice not found", 404);
      if (sale.status !== "completed") return err(`Invoice is ${sale.status}`);
      const linked = sale.installationJobId === job.id || (await db.posWarranty.count({ where: { saleId: sale.id, installationJobId: job.id } })) > 0;
      if (!linked) return err("This job is not the installation job for that invoice", 409);
      if (job.customerId !== sale.customerId) return err("Job customer does not match the invoice customer", 409);
      // Job must still be open (audit H-15): extras cannot be billed
      // against a completed/cancelled installation forever.
      if (["Completed", "Finalized", "Cancelled", "Verified"].includes(job.status)) return err(`Installation job is ${job.status} — extras can no longer be billed against it`, 409);
      const qty = Number(body.quantity) || 1;
      const rate = r2(Number(body.unitRate) || 0);
      if (!Number.isFinite(qty) || qty <= 0 || rate <= 0 || !String(body.description || "").trim()) return err("Extra needs description, quantity above zero and a rate above zero");
      const amount = r2(qty * rate);
      const pra = r2((amount * settings.installationTaxRatePercent) / 100);
      const billed = r2(amount + pra);
      // Credit gate like create_sale (audit H-15): this is a credit
      // invoice and counts against the customer's limit/overdue block.
      const extraCustomer = sale.customerId ? await db.customer.findUnique({ where: { id: sale.customerId } }) : null;
      let extraApproval: any = null;
      if (body.approvalId) extraApproval = await db.posApproval.findUnique({ where: { id: String(body.approvalId) } });
      let extraOverride = false;
      if (extraCustomer) {
        const { exposureBase } = await posCreditExposure(db, extraCustomer.id);
        const exposure = r2(exposureBase + billed);
        const creditOk = extraCustomer.creditApproved && extraCustomer.creditLimit > 0 && exposure <= extraCustomer.creditLimit + 0.01;
        const overdue = await posOverdueCount(db, extraCustomer.id, settings);
        if (!creditOk || overdue > 0) {
          const overrideCap = Math.max(extraCustomer.creditApproved ? extraCustomer.creditLimit || 0 : 0, settings.managerCreditOverrideMaxAmount || 0);
          extraOverride = !!body.managerOverride && actorHasPermission(actor, "pos.approve") && exposure <= overrideCap + 0.01;
          const approved = approvalCovers(extraApproval, "credit", { customerId: extraCustomer.id, amount: billed, requestedBy: actor.name });
          if (!extraOverride && !approved) {
            return err(`Installation extra PKR ${billed} on credit exceeds the customer's approved credit (exposure PKR ${exposure}, limit PKR ${extraCustomer.creditLimit || 0}${overdue > 0 ? ", overdue invoices exist" : ""}) — Manager credit approval required`, 409, { needsApproval: true, type: "credit", balanceDue: billed });
          }
          if (!approved) extraApproval = null;
        } else {
          extraApproval = null;
        }
      }
      let manualFbrExtra: string | null = null;
      if (body.fbrInvoiceNumber) {
        if (settings.fbrMode !== "manual") return err("FBR invoice number is system-generated in the current FBR mode — do not type one");
        manualFbrExtra = String(body.fbrInvoiceNumber).trim();
      }
      const result = await db.$transaction(async (tx: any) => {
        if (extraCustomer) await lockRow(tx, "Customer", extraCustomer.id);
        if (extraApproval) {
          const claim = await tx.posApproval.updateMany({ where: { id: extraApproval.id, status: "approved", consumedAt: null }, data: { status: "consumed", consumedAt: new Date() } });
          if (claim.count !== 1) throw new Error("Approval was already used or changed — request a fresh approval");
        }
        if (manualFbrExtra) {
          const dup = await tx.posSale.findFirst({ where: { fbrInvoiceNumber: manualFbrExtra }, select: { saleNumber: true } });
          if (dup) throw new Error(`FBR invoice number ${manualFbrExtra} is already used on ${dup.saleNumber}`);
        }
        const item = await tx.jobItem.create({ data: { jobId: job.id, description: String(body.description).trim(), quantityPlanned: qty, quantityActual: qty, unitRate: rate } });
        const fbrInvoiceNumber = manualFbrExtra || (settings.fbrMode === "local" ? await nextSequential(tx, "posSale", "fbrInvoiceNumber", settings.fbrPrefix || "FBR") : null);
        const supplementary = await tx.posSale.create({
          data: {
            saleNumber: docNumber("INV"), totalAmount: billed, subtotal: 0, discountAmount: 0, taxAmount: pra,
            amountTendered: 0, changeGiven: 0, paymentMethod: "credit",
            customerName: sale.customerName, customerPhone: sale.customerPhone, customerId: sale.customerId,
            cashierName: actor.name, salesmanId: actor.id, salesmanName: sale.salesmanName, branch: sale.branch,
            quotationId: sale.quotationId, bookingId: sale.bookingId,
            fbrInvoiceNumber, fbrStatus: manualFbrExtra ? "manual" : settings.fbrMode === "integration" ? "pending_integration" : settings.fbrMode === "manual" ? "manual_pending" : "local",
            taxInclusive: false, installationTotal: amount, amountPaid: 0, balanceDue: billed,
            dueDate: pktDueDate(settings.defaultCreditTermsDays),
            deliveryStatus: "not_required", status: "completed", isTestData: isTest,
            notes: `Installation extra on ${job.jobNumber} against ${sale.saleNumber}: ${String(body.description).trim()}`,
            items: { create: [{ productId: null, description: `Installation extra — ${String(body.description).trim()}`, quantity: qty, unitPrice: rate, discountAmount: 0, withInstallation: false, installationCharge: 0, lineType: "service" }] },
          },
        });
        const arAcc = await accountFor("pos_sale_receivable", tx);
        const revAcc = await accountFor("pos_installation_revenue", tx);
        const jLines: any[] = [{ accountId: arAcc.id, debit: billed, credit: 0, partyType: "customer", partyId: job.customerId }, { accountId: revAcc.id, debit: 0, credit: amount }];
        if (pra > 0) { const praAcc = await accountFor("pos_pra_tax", tx); jLines.push({ accountId: praAcc.id, debit: 0, credit: pra }); }
        const je = await AccountsPostingService.post({ memo: `Installation extra ${job.jobNumber} (${supplementary.saleNumber}): ${body.description}`, refType: "pos_installation_extra", refId: supplementary.id, postedBy: actor.name, lines: jLines, tx });
        if (sale.customerId) {
          await SubLedgerService.recordCustomerEntry({ customerId: sale.customerId, entryType: "invoice", documentNumber: supplementary.saleNumber, journalEntryId: je.id, debit: billed, credit: 0, notes: `Installation extra ${job.jobNumber} vs ${sale.saleNumber}`, tx } as any);
        }
        return { item, journalEntryId: je.id, saleId: sale.id, supplementarySaleId: supplementary.id, supplementarySaleNumber: supplementary.saleNumber, billed };
      });
      await posAudit(actor, `Installation extra billed PKR ${result.billed} on ${job.jobNumber} as ${result.supplementarySaleNumber}`, `Job:${job.id}`);
      return NextResponse.json({ success: true, ...result });
    }

    if (action === "warranty_claim") {
      const warranty = await db.posWarranty.findUnique({ where: { id: String(body.warrantyId || "") } });
      if (!warranty) return err("Warranty not found", 404);
      // Validate BEFORE creating (audit M1): no empty/invalid claim persists.
      const partDescription = String(body.partDescription || "").trim();
      if (!partDescription) return err("Part description required for the brand claim log");
      const qty = Number(body.quantity) || 1;
      if (!Number.isFinite(qty) || qty <= 0) return err("Claim quantity must be above zero");
      const claimedAmount = r2(Number(body.claimedAmount) || 0);
      if (claimedAmount < 0) return err("Claimed amount cannot be negative");
      const claimStatus = String(body.claimStatus || "logged");
      if (!["logged", "submitted", "approved", "rejected", "replaced"].includes(claimStatus)) return err("Invalid claim status");
      if (warranty.status !== "active" || new Date(warranty.endDate) < new Date()) return err("Unit is out of warranty — a brand parts claim cannot be logged against it", 409);
      if (body.jobId) {
        const job = await db.job.findUnique({ where: { id: String(body.jobId) }, select: { id: true } });
        if (!job) return err("Linked job not found", 404);
      }
      const claim = await db.posWarrantyClaim.create({
        data: { warrantyId: warranty.id, jobId: body.jobId || null, partDescription, quantity: qty, claimStatus, claimedAmount, notes: body.notes || null, createdBy: actor.name },
      });
      await posAudit(actor, `Warranty parts claim logged: ${claim.partDescription}`, `PosWarranty:${warranty.id}`);
      return NextResponse.json({ success: true, claim });
    }

    if (action === "create_complaint_job") {
      const q = String(body.serial || "").trim();
      if (!q) return err("Enter the indoor or outdoor serial number");
      const serial = await db.posUnitSerial.findFirst({ where: { OR: [{ indoorSerial: { equals: q, mode: "insensitive" } }, { outdoorSerial: { equals: q, mode: "insensitive" } }] }, include: { product: true, warranty: true } });
      if (!serial) return err("Serial not found in warranty register", 404);
      if (!serial.customerId) return err("Unit has no customer on record yet");
      const inWarranty = serial.warranty && serial.warranty.status === "active" && new Date(serial.warranty.endDate) >= new Date();
      // Dedupe (audit M2): an open complaint for the same unit is returned,
      // not duplicated.
      const openComplaint = await db.job.findFirst({
        where: { customerId: serial.customerId, jobType: "repair", status: { in: ["Created", "InProgress", "Paused"] }, remarks: { contains: serial.indoorSerial } },
        orderBy: { createdAt: "desc" },
      });
      if (openComplaint) return NextResponse.json({ success: true, job: openComplaint, inWarranty: !!inWarranty, duplicate: true });
      const job = await db.$transaction(async (tx: any) => tx.job.create({
        data: {
          jobNumber: await nextJobNumber(tx), customerId: serial.customerId, jobType: "repair", status: "Created",
          remarks: `Complaint on ${serial.product.name} serials ${serial.indoorSerial}/${serial.outdoorSerial}. Warranty: ${inWarranty ? `IN WARRANTY until ${pktDateString(serial.warranty.endDate)}` : "OUT OF WARRANTY"}. ${body.notes || ""}`.trim(),
          items: { create: [{ description: `Complaint visit — ${serial.product.name} (${inWarranty ? "in warranty" : "out of warranty"})`, quantityPlanned: 1, unitRate: 0 }] },
        },
      }));
      await posAudit(actor, `Complaint job ${job.jobNumber} on serial ${serial.indoorSerial} (${inWarranty ? "in" : "out of"} warranty)`, `Job:${job.id}`);
      return NextResponse.json({ success: true, job, inWarranty: !!inWarranty });
    }

    if (action === "log_feedback") {
      const job = await db.job.findUnique({ where: { id: String(body.jobId || "") } });
      if (!job) return err("Job not found", 404);
      const outcome = String(body.outcome || "approved");
      if (!["approved", "satisfied", "complaint", "no_answer", "callback"].includes(outcome)) return err("Invalid feedback outcome");
      const rating = body.rating ? parseInt(body.rating) : null;
      if (rating !== null && (rating < 1 || rating > 5)) return err("Rating must be 1-5");
      const call = await db.feedbackCall.create({ data: { jobId: job.id, calledBy: actor.name, outcome, remarks: body.remarks || "POS delivery/installation feedback call", rating } });
      await posAudit(actor, `Feedback call logged on ${job.jobNumber}: ${call.outcome}`, `Job:${job.id}`);
      return NextResponse.json({ success: true, call });
    }

    if (action === "create_return") {
      const sale = await db.posSale.findUnique({ where: { id: String(body.saleId || "") }, include: { items: { include: { product: true } }, returns: { include: { items: true } }, payments: true } });
      if (!sale) return err("Original invoice not found", 404);
      // Return guards (audit H8): a refunded/cancelled invoice cannot be
      // returned again for a second payout.
      if (sale.status !== "completed") return err(`Invoice is ${sale.status}; it cannot be returned`, 409);
      if (!String(body.reason || "").trim()) return err("Return reason is required");
      // Exchange is not implemented as a replacement sale (audit M-22):
      // fail closed instead of recording a fake exchange.
      if (body.returnType === "exchange") return err("Exchange is not available — process a return (credit note) and raise a new sale for the replacement unit", 409);
      const returnType = "return";
      // Refund is by the ORIGINAL method only; a different method needs an
      // approver choosing it explicitly.
      let refundMethod = "original";
      if (body.refundMethod && body.refundMethod !== "original") {
        if (!TENDER_METHODS.includes(String(body.refundMethod))) return err("Invalid refund method");
        if (!actorHasPermission(actor, "pos.approve")) return err("Refund by a method other than the original needs Manager approval", 403);
        refundMethod = String(body.refundMethod);
      }
      const alreadyReturned = new Map<string, number>();
      for (const r of sale.returns.filter((x: any) => ["approved", "received", "completed", "pending_approval"].includes(x.status))) {
        for (const i of r.items) if (i.saleItemId) alreadyReturned.set(i.saleItemId, (alreadyReturned.get(i.saleItemId) || 0) + i.quantity);
      }
      // Aggregate duplicate return lines before the cap check (audit D5).
      const aggregated = new Map<string, any>();
      for (const raw of Array.isArray(body.items) ? body.items : []) {
        if (!(Number(raw.quantity) > 0)) continue;
        const cur = aggregated.get(String(raw.saleItemId)) || { ...raw, quantity: 0 };
        cur.quantity = r2(cur.quantity + Number(raw.quantity));
        aggregated.set(String(raw.saleItemId), cur);
      }
      const rawItems = [...aggregated.values()];
      if (!rawItems.length) return err("Select items to return against the invoice");
      // Consumed installation is not refundable (audit M-22).
      let installationConsumed = false;
      if (sale.installationJobId) {
        const installJob = await db.job.findUnique({ where: { id: sale.installationJobId }, select: { status: true } });
        if (installJob && ["Completed", "CompletedPendingVerification", "Finalized", "Verified"].includes(installJob.status)) installationConsumed = true;
      }
      if (!installationConsumed) {
        const installedSerials = await db.posUnitSerial.count({ where: { saleId: sale.id, status: "installed" } });
        if (installedSerials > 0) installationConsumed = true;
      }
      let refundNet = 0; // goods + installation net of discount, before tax handling
      let installGross = 0;
      const itemsData: any[] = [];
      for (const raw of rawItems) {
        const item = sale.items.find((i: any) => i.id === raw.saleItemId);
        if (!item) return err("Return line does not belong to the original invoice");
        const qty = Number(raw.quantity);
        const condition = String(raw.condition || "available");
        if (!["available", "damaged", "brand_claim"].includes(condition)) return err("Return condition must be available, damaged or brand_claim");
        if (item.product?.isSerialized && !Number.isInteger(qty)) return err(`"${item.description}" is serialized — return quantity must be a whole number`);
        const maxQty = item.quantity - (alreadyReturned.get(item.id) || 0);
        if (qty > maxQty + 1e-9) return err(`Only ${maxQty} of "${item.description}" can still be returned`);
        if (!item.productId && !actorHasPermission(actor, "pos.approve")) return err(`Service line "${item.description}" can only be returned with Manager approval (pos.approve)`, 403);
        const installRefundable = item.withInstallation && !installationConsumed;
        const lineNet = r2((item.unitPrice * qty) - (item.discountAmount * qty) / item.quantity + (installRefundable ? item.installationCharge * qty : 0));
        refundNet = r2(refundNet + lineNet);
        if (installRefundable) installGross = r2(installGross + item.installationCharge * qty);
        itemsData.push({ saleItemId: item.id, productId: item.productId, description: item.description, quantity: qty, unitPrice: item.unitPrice, serialId: raw.serialId || null, indoorSerial: raw.indoorSerial || null, outdoorSerial: raw.outdoorSerial || null, condition });
      }
      // Tax portion from the INVOICE's own tax (audit H8), pro-rated by the
      // returned share of the invoice net — never today's settings rates.
      const invoiceNet = r2((sale.subtotal || 0) - (sale.discountAmount || 0) + (installationConsumed ? 0 : sale.installationTotal || 0));
      const share = invoiceNet > 0 ? Math.min(1, refundNet / invoiceNet) : 0;
      const taxPortion = r2((sale.taxAmount || 0) * share);
      const refund = sale.taxInclusive ? refundNet : r2(refundNet + taxPortion);
      // Approver sees the actual payout split (audit C-4), estimated
      // against today's balance; receive_return recomputes it live.
      const estAgainst = r2(Math.min(refund, sale.balanceDue || 0));
      const estPayout = r2(refund - estAgainst);
      const estAlloc = allocatePayout(sale.payments, estPayout);
      const splitText = estPayout > 0
        ? estAlloc.parts.map((x) => `${x.method} PKR ${x.amount}`).join(", ") + (estAlloc.remainder > 0.01 ? `, UNFUNDED PKR ${estAlloc.remainder}` : "")
        : "against balance only";
      const originalMethod = estAlloc.parts[0]?.method || "original";
      const ret = await db.$transaction(async (tx: any) => {
        await lockRow(tx, "PosSale", sale.id);
        const fresh = await tx.posSale.findUnique({ where: { id: sale.id }, include: { returns: { include: { items: true } } } });
        if (!fresh || fresh.status !== "completed") throw new Error(`Invoice is ${fresh?.status || "missing"}; it cannot be returned`);
        // Re-check remaining qty under the sale lock (concurrent returns).
        const returnedNow = new Map<string, number>();
        for (const r of fresh.returns.filter((x: any) => ["approved", "received", "completed", "pending_approval"].includes(x.status))) {
          for (const i of r.items) if (i.saleItemId) returnedNow.set(i.saleItemId, (returnedNow.get(i.saleItemId) || 0) + i.quantity);
        }
        for (const d of itemsData) {
          const item = sale.items.find((i: any) => i.id === d.saleItemId);
          if (d.quantity > item.quantity - (returnedNow.get(item.id) || 0) + 1e-9) throw new Error(`Only ${r2(item.quantity - (returnedNow.get(item.id) || 0))} of "${item.description}" can still be returned`);
        }
        const created = await tx.posReturn.create({
          data: {
            returnNumber: docNumber("RTN"), saleId: sale.id, customerId: sale.customerId, customerName: sale.customerName,
            salesmanName: sale.salesmanName, branch: sale.branch, status: "pending_approval",
            reason: String(body.reason).trim(), returnType,
            totalRefund: refund, taxAmount: taxPortion, refundMethod,
            isTestData: isTest, items: { create: itemsData },
          },
          include: { items: true },
        });
        await tx.posApproval.create({ data: { type: "return", refType: "return", refId: created.id, refNumber: created.returnNumber, requestedBy: actor.name, customerId: sale.customerId, amount: refund, expiresAt: new Date(Date.now() + 7 * 86400000), reason: `${returnType} vs ${sale.saleNumber}: ${created.reason} (refund split: ${refundMethod === "original" ? splitText : refundMethod}${installationConsumed ? "; installation already consumed, not refunded" : ""})` } });
        return created;
      });
      await posAudit(actor, `Raised ${returnType} ${ret.returnNumber} PKR ${refund} against ${sale.saleNumber} (pending Manager approval)`, `PosReturn:${ret.id}`);
      return NextResponse.json({ success: true, return: ret, originalMethod });
    }

    if (action === "receive_return") {
      const ret = await db.posReturn.findUnique({ where: { id: String(body.returnId || "") }, include: { items: true, sale: { include: { items: { include: { product: true } }, payments: true } } } });
      if (!ret) return err("Return not found", 404);
      if (ret.status !== "approved") return err(`Return is ${ret.status}; Manager must approve before warehouse receives it`);
      const sale = ret.sale;
      if (sale.status !== "completed") return err(`Invoice is ${sale.status}; return cannot be received against it`, 409);
      // Decide pending cheques first (audit C-3/H-19): receiving a return
      // while a cheque is uncleared would double-count the balance.
      const pendingCheque = sale.payments.find((x: any) => x.method === "cheque" && x.status === "pending_clearance");
      if (pendingCheque) return err(`Cheque ${pendingCheque.reference || ""} PKR ${pendingCheque.amount} on this invoice is pending clearance — clear or bounce it before receiving the return`, 409);
      const refundMethod = ret.refundMethod; // "original" = pro-rata split (C-4)
      if (refundMethod !== "original" && !TENDER_METHODS.includes(refundMethod)) return err(`Refund method ${refundMethod} is not supported`);
      const session = await openSession();
      const payoutEstimate = r2(ret.totalRefund - Math.min(ret.totalRefund, sale.balanceDue || 0));
      const estParts = refundMethod === "original" ? allocatePayout(sale.payments, payoutEstimate).parts : [{ method: refundMethod, amount: payoutEstimate }];
      const estCash = r2(estParts.filter((x) => x.method === "cash").reduce((a, x) => a + x.amount, 0));
      if (estCash > 0 && settings.requireOpenRegister && !session) return err("Cash refund payout needs an open register shift", 409);
      let installationConsumed = false;
      if (sale.installationJobId) {
        const installJob = await db.job.findUnique({ where: { id: sale.installationJobId }, select: { status: true } });
        if (installJob && ["Completed", "CompletedPendingVerification", "Finalized", "Verified"].includes(installJob.status)) installationConsumed = true;
      }
      if (!installationConsumed && (await db.posUnitSerial.count({ where: { saleId: sale.id, status: "installed" } })) > 0) installationConsumed = true;
      // Manual FBR credit-note duplicate check (audit H2).
      let manualFbrCn: string | null = null;
      if (body.fbrCreditNoteNumber) {
        if (settings.fbrMode !== "manual") return err("FBR credit-note number is system-generated in the current FBR mode");
        manualFbrCn = String(body.fbrCreditNoteNumber).trim();
        const dup = await db.posReturn.findFirst({ where: { fbrCreditNoteNumber: manualFbrCn }, select: { returnNumber: true } });
        if (dup) return err(`FBR credit-note number ${manualFbrCn} is already used on ${dup.returnNumber}`, 409);
      }
      const result = await db.$transaction(async (tx: any) => {
        await lockRow(tx, "PosReturn", ret.id);
        await lockRow(tx, "PosSale", sale.id);
        const freshSale = await tx.posSale.findUnique({ where: { id: sale.id } });
        if (!freshSale || freshSale.status !== "completed") throw new Error(`Invoice is ${freshSale?.status || "missing"}`);
        // Claim the return exactly once (audit C4 double payout).
        const claim = await tx.posReturn.updateMany({ where: { id: ret.id, status: "approved" }, data: { status: "received", receivedBy: actor.name, receivedAt: new Date() } });
        if (claim.count !== 1) throw new Error("Return was already received or changed — refresh and retry");
        let cogsBack = 0;
        const cogsByStock = new Map<string, number>();
        for (const i of ret.items) {
          const saleItem = sale.items.find((x: any) => x.id === i.saleItemId);
          const isSerialized = !!saleItem?.product?.isSerialized;
          // Serialized returns: one identified unit per quantity, exact
          // pair match, sold on this invoice (audit D5/H8).
          const serials: any[] = [];
          if (isSerialized) {
            if (i.indoorSerial || i.outdoorSerial || i.serialId) {
              if (i.quantity !== 1) throw new Error(`"${i.description}": return serialized units one pair at a time (qty ${i.quantity} with a single serial)`);
              const serial = i.serialId
                ? await tx.posUnitSerial.findUnique({ where: { id: i.serialId } })
                : await tx.posUnitSerial.findFirst({ where: { indoorSerial: { equals: String(i.indoorSerial || ""), mode: "insensitive" }, outdoorSerial: { equals: String(i.outdoorSerial || ""), mode: "insensitive" } } });
              if (!serial) throw new Error(`Serial pair ${i.indoorSerial || ""}/${i.outdoorSerial || ""} is not a registered unit`);
              serials.push(serial);
            } else {
              const found = await tx.posUnitSerial.findMany({ where: { saleId: sale.id, productId: i.productId, status: { in: ["sold", "delivered", "installed"] } }, take: Math.floor(i.quantity) });
              if (found.length < Math.floor(i.quantity)) throw new Error(`"${i.description}": ${Math.floor(i.quantity)} returned unit(s) but only ${found.length} serial(s) from this invoice are still out`);
              serials.push(...found);
            }
            for (const serial of serials) {
              if (serial.saleId !== sale.id) throw new Error(`Unit ${serial.indoorSerial} was not sold on invoice ${sale.saleNumber}`);
              const nextStatus = i.condition === "available" ? "available" : i.condition;
              const upd = await tx.posUnitSerial.updateMany({
                where: { id: serial.id, saleId: sale.id, status: { in: ["sold", "delivered", "installed"] } },
                data: { status: nextStatus, saleId: i.condition === "available" ? null : serial.saleId, customerId: i.condition === "available" ? null : serial.customerId, customerName: i.condition === "available" ? null : serial.customerName, location: ret.branch || serial.location },
              });
              if (upd.count !== 1) throw new Error(`Unit ${serial.indoorSerial} changed while receiving — refresh and retry`);
              await tx.posWarranty.updateMany({ where: { serialId: serial.id }, data: { status: "void" } });
            }
            if (serials.length === 1) {
              await tx.posReturnItem.update({ where: { id: i.id }, data: { serialId: serials[0].id, indoorSerial: serials[0].indoorSerial, outdoorSerial: serials[0].outdoorSerial } });
            }
          }
          if (i.productId && i.condition === "available") {
            await tx.product.update({ where: { id: i.productId }, data: { stockQuantity: { increment: i.quantity } } });
            await tx.stockLedger.create({ data: { productId: i.productId, qty: i.quantity, direction: "in", refType: "pos_return", refId: ret.id, notes: `Return ${ret.returnNumber} vs ${sale.saleNumber}` } });
            const unitCost = serials.length ? r2(serials.reduce((sum: number, x: any) => sum + (x.costPrice || saleItem?.product?.costPrice || 0), 0) / serials.length) : Number(saleItem?.product?.costPrice) || 0;
            const lineCost = r2(unitCost * i.quantity);
            if (lineCost > 0) {
              cogsBack = r2(cogsBack + lineCost);
              const acc = await InventoryService.stockAccountFor(tx, saleItem?.product || {}, "inventory_cogs_asset");
              cogsByStock.set(acc.id, r2((cogsByStock.get(acc.id) || 0) + lineCost));
            }
          }
        }
        if (manualFbrCn) {
          const dupCn = await tx.posReturn.findFirst({ where: { fbrCreditNoteNumber: manualFbrCn }, select: { returnNumber: true } });
          if (dupCn) throw new Error(`FBR credit-note number ${manualFbrCn} is already used on ${dupCn.returnNumber}`);
        }
        const creditNoteNumber = docNumber("CN");
        const fbrCreditNoteNumber = manualFbrCn || (settings.fbrMode === "local" ? await nextSequential(tx, "posReturn", "fbrCreditNoteNumber", `${settings.fbrPrefix || "FBR"}-CN`) : null);
        const returnsAcc = await accountFor("pos_sales_returns", tx);
        // Split ex-tax refund between goods/installation pro-rata so the
        // journal balances to totalRefund exactly.
        let installGross = 0, goodsGrossNet = 0;
        for (const i of ret.items) {
          const saleItem = sale.items.find((x: any) => x.id === i.saleItemId);
          if (!saleItem) continue;
          goodsGrossNet = r2(goodsGrossNet + saleItem.unitPrice * i.quantity - (saleItem.discountAmount * i.quantity) / saleItem.quantity);
          if (saleItem.withInstallation && !installationConsumed) installGross = r2(installGross + saleItem.installationCharge * i.quantity);
        }
        const exTaxTotal = r2(ret.totalRefund - ret.taxAmount);
        const installExTax = goodsGrossNet + installGross > 0 ? r2((exTaxTotal * installGross) / (goodsGrossNet + installGross)) : 0;
        const goodsExTax = r2(exTaxTotal - installExTax);
        const jLines: any[] = [];
        if (goodsExTax > 0) jLines.push({ accountId: returnsAcc.id, debit: goodsExTax, credit: 0 });
        if (installExTax > 0) { const instAcc = await accountFor("pos_installation_revenue", tx); jLines.push({ accountId: instAcc.id, debit: installExTax, credit: 0 }); }
        if (ret.taxAmount > 0) {
          const praPart = goodsGrossNet + installGross > 0 ? r2((ret.taxAmount * installGross) / (goodsGrossNet + installGross)) : 0;
          const goodsTaxPart = r2(ret.taxAmount - praPart);
          if (goodsTaxPart > 0) { const taxAcc = await accountFor("sales_tax_payable", tx); jLines.push({ accountId: taxAcc.id, debit: goodsTaxPart, credit: 0 }); }
          if (praPart > 0) { const praAcc = await accountFor("pos_pra_tax", tx); jLines.push({ accountId: praAcc.id, debit: praPart, credit: 0 }); }
        }
        const againstBalance = r2(Math.min(ret.totalRefund, freshSale.balanceDue || 0));
        const payout = r2(ret.totalRefund - againstBalance);
        // Pro-rata across tenders actually received (audit C-4). A
        // manager-chosen single method is honoured as recorded.
        const freshPayments = await tx.posPayment.findMany({ where: { saleId: sale.id } });
        let payoutParts: Array<{ method: string; amount: number }> = [];
        if (payout > 0) {
          if (refundMethod === "original") {
            const alloc = allocatePayout(freshPayments, payout);
            if (alloc.remainder > 0.01) throw new Error(`Refund payout PKR ${payout} exceeds money actually received on this invoice by PKR ${alloc.remainder} — reconcile with Head of Accounts before paying out`);
            payoutParts = alloc.parts;
          } else {
            payoutParts = [{ method: refundMethod, amount: payout }];
          }
          const cashPart = r2(payoutParts.filter((x) => x.method === "cash").reduce((a, x) => a + x.amount, 0));
          if (cashPart > 0) {
            if (!session) throw new Error("Cash refund payout needs an open register shift");
            await lockRow(tx, "PosRegisterSession", session.id);
            const freshSession = await tx.posRegisterSession.findUnique({ where: { id: session.id } });
            if (!freshSession || freshSession.status !== "open") throw new Error("Register was closed during the refund payout — reopen the shift and retry");
            const drawer = r2(freshSession.openingFloat + freshSession.cashSalesAmount + freshSession.cashInTotal - freshSession.cashOutTotal - (freshSession.refundsTotal || 0));
            if (cashPart > drawer + 0.01) throw new Error(`Cash refund PKR ${cashPart} exceeds drawer contents PKR ${drawer} — top up the drawer first`);
          }
        }
        if (againstBalance > 0) { const arAcc = await accountFor("pos_sale_receivable", tx); jLines.push({ accountId: arAcc.id, debit: 0, credit: againstBalance, partyType: "customer", partyId: sale.customerId }); }
        for (const part of payoutParts) {
          const payAcc = await accountFor(payoutMapping(part.method), tx);
          jLines.push({ accountId: payAcc.id, debit: 0, credit: part.amount, ...(part.method === "advance" ? { partyType: "customer", partyId: sale.customerId } : {}) });
        }
        const je = await AccountsPostingService.post({ memo: `Sales return credit note ${creditNoteNumber} vs ${sale.saleNumber} (FBR ${fbrCreditNoteNumber || "pending"})`, refType: "pos_return", refId: ret.id, postedBy: actor.name, lines: jLines, tx });
        if (cogsBack > 0) {
          const cogsAcc = await accountFor("pos_cogs_expense", tx);
          await AccountsPostingService.post({ memo: `Stock back from return ${ret.returnNumber}`, refType: "inventory_cogs", refId: ret.id, postedBy: actor.name, lines: [...[...cogsByStock.entries()].filter(([, v]) => v > 0).map(([accountId, v]) => ({ accountId, debit: v, credit: 0 })), { accountId: cogsAcc.id, debit: 0, credit: cogsBack }], tx });
        }
        for (const part of payoutParts) {
          await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), saleId: sale.id, sessionId: session?.id || null, customerId: sale.customerId, customerName: sale.customerName, salesmanName: sale.salesmanName, branch: ret.branch, kind: "refund", method: part.method, amount: part.amount, status: "refunded", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
        }
        if (session && payoutParts.length) await sessionTenderTotals(tx, session.id, payoutParts.filter((x) => x.method !== "advance" && x.method !== "wht"), -1);
        // Balance/paid + customer sub-ledger move with the credit note.
        // The advance share re-credits the customer's advance balance in
        // the sub-ledger too (audit M-30); cash/card shares leave the
        // sub-ledger untouched.
        const advanceShare = r2(payoutParts.filter((x) => x.method === "advance").reduce((a, x) => a + x.amount, 0));
        await tx.posSale.update({ where: { id: sale.id }, data: { balanceDue: { decrement: againstBalance }, amountPaid: { decrement: payout } } });
        if (sale.customerId && againstBalance + advanceShare > 0) {
          await SubLedgerService.recordCustomerEntry({ customerId: sale.customerId, entryType: "credit_note", documentNumber: creditNoteNumber, journalEntryId: je.id, debit: 0, credit: r2(againstBalance + advanceShare), notes: `POS return ${ret.returnNumber} vs ${sale.saleNumber}`, tx } as any);
        }
        // Delivery status reflects returns (audit C-2).
        {
          const [deliveries, allReturns, saleItems] = await Promise.all([
            tx.posDeliveryNote.findMany({ where: { saleId: sale.id }, include: { items: true } }),
            tx.posReturn.findMany({ where: { saleId: sale.id, status: { in: ["approved", "received", "completed"] } }, include: { items: true } }),
            tx.posSaleItem.findMany({ where: { saleId: sale.id } }),
          ]);
          const delivered = new Map<string, number>();
          for (const d of deliveries) for (const i of d.items) if (i.saleItemId) delivered.set(i.saleItemId, (delivered.get(i.saleItemId) || 0) + i.quantity);
          const returned = new Map<string, number>();
          for (const r of allReturns) for (const i of r.items) if (i.saleItemId) returned.set(i.saleItemId, (returned.get(i.saleItemId) || 0) + i.quantity);
          const productItems = saleItems.filter((i: any) => i.productId);
          if (productItems.length) {
            const allCovered = productItems.every((i: any) => (delivered.get(i.id) || 0) + (returned.get(i.id) || 0) >= i.quantity - 1e-9);
            const anyDelivered = productItems.some((i: any) => (delivered.get(i.id) || 0) > 0);
            await tx.posSale.update({ where: { id: sale.id }, data: { deliveryStatus: allCovered ? (anyDelivered ? "delivered" : "not_required") : anyDelivered ? "partial" : "pending" } });
          }
        }
        const updated = await tx.posReturn.update({ where: { id: ret.id }, data: { status: "completed", creditNoteNumber, fbrCreditNoteNumber, journalEntryId: je.id }, include: { items: true } });
        return { return: updated, payout, againstBalance, refundMethod, payoutParts };
      });
      await posAudit(actor, `Received return ${ret.returnNumber}, credit note ${result.return.creditNoteNumber}, refund PKR ${result.payout} (${result.payoutParts.map((x: any) => `${x.method} ${x.amount}`).join(", ") || "against balance"})`, `PosReturn:${ret.id}`);
      return NextResponse.json({ success: true, ...result });
    }

    if (action === "set_fbr_number") {
      // Complete a manual-mode document that was posted without its typed
      // FBR number (audit M-29). Print-only: no FBR submission happens.
      if (settings.fbrMode !== "manual") return err("FBR numbers are system-generated in the current FBR mode");
      const number = String(body.fbrInvoiceNumber || body.fbrCreditNoteNumber || "").trim();
      if (!number) return err("Enter the FBR number from the FBR portal/print");
      if (body.saleId) {
        const sale = await db.posSale.findUnique({ where: { id: String(body.saleId) } });
        if (!sale) return err("Invoice not found", 404);
        if (sale.fbrInvoiceNumber) return err(`Invoice already has FBR number ${sale.fbrInvoiceNumber}`, 409);
        const dup = await db.posSale.findFirst({ where: { fbrInvoiceNumber: number }, select: { saleNumber: true } });
        if (dup) return err(`FBR invoice number ${number} is already used on ${dup.saleNumber}`, 409);
        const updated = await db.posSale.updateMany({ where: { id: sale.id, fbrInvoiceNumber: null }, data: { fbrInvoiceNumber: number, fbrStatus: "manual" } });
        if (updated.count !== 1) return err("Invoice changed — refresh and retry", 409);
        await posAudit(actor, `Recorded manual FBR number ${number} on ${sale.saleNumber}`, `PosSale:${sale.id}`);
        return NextResponse.json({ success: true });
      }
      if (body.returnId) {
        const ret = await db.posReturn.findUnique({ where: { id: String(body.returnId) } });
        if (!ret) return err("Return not found", 404);
        if (ret.fbrCreditNoteNumber) return err(`Return already has FBR credit-note number ${ret.fbrCreditNoteNumber}`, 409);
        const dup = await db.posReturn.findFirst({ where: { fbrCreditNoteNumber: number }, select: { returnNumber: true } });
        if (dup) return err(`FBR credit-note number ${number} is already used on ${dup.returnNumber}`, 409);
        const updated = await db.posReturn.updateMany({ where: { id: ret.id, fbrCreditNoteNumber: null }, data: { fbrCreditNoteNumber: number } });
        if (updated.count !== 1) return err("Return changed — refresh and retry", 409);
        await posAudit(actor, `Recorded manual FBR credit-note number ${number} on ${ret.returnNumber}`, `PosReturn:${ret.id}`);
        return NextResponse.json({ success: true });
      }
      return err("Select the invoice or return for this FBR number");
    }

    if (action === "open_register") {
      const existing = await openSession();
      if (existing) return err(`Register ${existing.sessionNumber} is already open by ${existing.cashierName} (one cashier per register per shift)`, 409);
      // A pending Z variance must be decided before the next shift opens
      // (audit H9) — otherwise variances pile up undecided forever.
      const pendingVariance = await db.posRegisterSession.findFirst({ where: { varianceStatus: "pending" }, orderBy: { closedAt: "desc" } });
      if (pendingVariance) return err(`Z variance on ${pendingVariance.sessionNumber} (PKR ${pendingVariance.discrepancy}) is awaiting Manager decision — decide it in Approvals before opening the next shift`, 409);
      const float = r2(Number(body.openingFloat) || 0);
      if (!Number.isFinite(float) || float < 0) return err("Opening float cannot be negative");
      const regBranchErr = branchError(body.branch, settings);
      if (regBranchErr) return err(regBranchErr);
      let session: any;
      try {
        session = await db.$transaction(async (tx: any) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `pos_open_register`);
          const alreadyOpen = await tx.posRegisterSession.findFirst({ where: { status: "open" }, select: { sessionNumber: true, cashierName: true } });
          if (alreadyOpen) throw new Error(`Register ${alreadyOpen.sessionNumber} is already open by ${alreadyOpen.cashierName} (one cashier per register per shift)`);
          const created = await tx.posRegisterSession.create({
            data: { sessionNumber: docNumber("REG"), cashierName: actor.name, cashierId: actor.id, openingFloat: float, status: "open", branch: body.branch || settings.locations[1] || "Counter", notes: body.notes || null },
          });
          if (float > 0) {
            const counter = await accountFor("pos_counter_cash", tx);
            const main = await accountFor("pos_sale_cash", tx);
            await AccountsPostingService.post({ memo: `Shift opened with float ${created.sessionNumber} (${actor.name})`, refType: "pos_shift_float", refId: created.id, postedBy: actor.name, lines: [{ accountId: counter.id, debit: float, credit: 0 }, { accountId: main.id, debit: 0, credit: float }], tx });
          }
          return created;
        });
      } catch (e: any) {
        if (e?.code === "P2002") return err("A register shift is already open (one cashier per register per shift)", 409);
        throw e;
      }
      await posAudit(actor, `Opened register shift ${session.sessionNumber} float PKR ${float}`, `PosRegisterSession:${session.id}`);
      return NextResponse.json({ success: true, session });
    }

    if (action === "cash_drop") {
      const session = await openSession();
      if (!session) return err("No open register session", 409);
      const amount = r2(Number(body.amount) || 0);
      if (!Number.isFinite(amount) || amount <= 0) return err("Amount must be above zero");
      if (!["cash_in", "cash_out"].includes(String(body.dropType))) return err("dropType must be cash_in or cash_out");
      if (!String(body.reason || "").trim()) return err("Drawer movement needs a reason");
      const isIn = body.dropType === "cash_in";
      // Only the shift cashier (or an approver) moves drawer cash (H13).
      if (session.cashierName !== actor.name && !actorHasPermission(actor, "pos.approve")) return err(`This shift belongs to ${session.cashierName} — only they or a Manager can move drawer cash`, 403);
      const drawerNow = r2(session.openingFloat + session.cashSalesAmount + session.cashInTotal - session.cashOutTotal - (session.refundsTotal || 0));
      if (!isIn && amount > drawerNow + 0.01) return err(`Cash-out PKR ${amount} exceeds drawer contents PKR ${drawerNow}`, 409);
      const updated = await db.$transaction(async (tx: any) => {
        await lockRow(tx, "PosRegisterSession", session.id);
        const fresh = await tx.posRegisterSession.findUnique({ where: { id: session.id } });
        if (!fresh || fresh.status !== "open") throw new Error("Register was closed — refresh and retry");
        const drawerFresh = r2(fresh.openingFloat + fresh.cashSalesAmount + fresh.cashInTotal - fresh.cashOutTotal - (fresh.refundsTotal || 0));
        if (!isIn && amount > drawerFresh + 0.01) throw new Error(`Cash-out PKR ${amount} exceeds drawer contents PKR ${drawerFresh}`);
        const counter = await accountFor("pos_counter_cash", tx);
        const main = await accountFor("pos_sale_cash", tx);
        await AccountsPostingService.post({
          memo: `Cash drawer ${isIn ? "top-up from main cash" : "payout to main cash"} ${session.sessionNumber}: ${body.reason}`.trim(),
          refType: "pos_cash_drop", refId: session.id, postedBy: actor.name,
          lines: isIn
            ? [{ accountId: counter.id, debit: amount, credit: 0 }, { accountId: main.id, debit: 0, credit: amount }]
            : [{ accountId: main.id, debit: amount, credit: 0 }, { accountId: counter.id, debit: 0, credit: amount }],
          tx,
        });
        return tx.posRegisterSession.update({ where: { id: session.id }, data: isIn ? { cashInTotal: { increment: amount } } : { cashOutTotal: { increment: amount } } });
      });
      await posAudit(actor, `Cash ${isIn ? "in" : "out (payout)"} PKR ${amount}: ${body.reason}`, `PosRegisterSession:${session.id}`);
      return NextResponse.json({ success: true, session: updated });
    }

    if (action === "close_register") {
      const session = await openSession();
      if (!session) return err("No open register session to close", 409);
      if (session.cashierName !== actor.name && !actorHasPermission(actor, "pos.approve")) return err(`This shift belongs to ${session.cashierName} — only they or a Manager can close it`, 403);
      // Counted cash is required (audit H9): missing closingCash no longer
      // closes the shift at counted 0; denominations must be sane.
      let counted: number;
      if (body.denominations && typeof body.denominations === "object" && Object.keys(body.denominations).length) {
        counted = 0;
        const PKR_DENOMS = new Set([5000, 1000, 500, 100, 50, 20, 10, 5, 2, 1]);
        for (const [denom, count] of Object.entries(body.denominations)) {
          const d = Number(denom), c = Number(count);
          if (!PKR_DENOMS.has(d)) return err(`Denomination PKR ${denom} is not a PKR note/coin denomination`);
          if (!Number.isInteger(c) || c < 0 || c > 100000) return err("Denomination counts must be whole numbers of 0 or more");
          counted = r2(counted + d * c);
        }
      } else if (body.closingCash !== undefined && body.closingCash !== null && body.closingCash !== "") {
        counted = r2(Number(body.closingCash));
        if (!Number.isFinite(counted) || counted < 0) return err("Closing cash count must be 0 or more");
      } else {
        return err("Enter the counted closing cash (denominations or total) to close the shift");
      }
      const closed = await db.$transaction(async (tx: any) => {
        await lockRow(tx, "PosRegisterSession", session.id);
        const fresh = await tx.posRegisterSession.findUnique({ where: { id: session.id } });
        if (!fresh || fresh.status !== "open") throw new Error("Register was already closed — refresh and retry");
        const expected = r2(fresh.openingFloat + fresh.cashSalesAmount + fresh.cashInTotal - fresh.cashOutTotal - (fresh.refundsTotal || 0));
        const discrepancy = r2(counted - expected);
        const needsApproval = Math.abs(discrepancy) > settings.varianceApprovalThreshold;
        const claim = await tx.posRegisterSession.updateMany({
          where: { id: session.id, status: "open" },
          data: {
            status: "closed", closedAt: new Date(), closingCash: counted, expectedCash: expected, discrepancy,
            denominationCount: body.denominations || null, varianceReason: body.varianceReason || null,
            varianceStatus: discrepancy === 0 ? "none" : needsApproval ? "pending" : "approved",
            notes: body.notes || fresh.notes,
          },
        });
        if (claim.count !== 1) throw new Error("Register was already closed — refresh and retry");
        if (discrepancy !== 0 && needsApproval) {
          await tx.posApproval.create({ data: { type: "cash_variance", refType: "register_session", refId: session.id, refNumber: session.sessionNumber, requestedBy: actor.name, amount: discrepancy, expiresAt: new Date(Date.now() + 7 * 86400000), reason: body.varianceReason || `Z variance PKR ${discrepancy} (expected ${expected}, counted ${counted})` } });
        } else if (discrepancy !== 0) {
          const counter = await accountFor("pos_counter_cash", tx);
          const shortOver = await accountFor("pos_cash_short_over", tx);
          const amt = Math.abs(discrepancy);
          await AccountsPostingService.post({ memo: `Z close cash ${discrepancy < 0 ? "short" : "over"} ${session.sessionNumber}`, refType: "pos_cash_variance", refId: session.id, postedBy: actor.name, tx, lines: discrepancy < 0 ? [{ accountId: shortOver.id, debit: amt, credit: 0 }, { accountId: counter.id, debit: 0, credit: amt }] : [{ accountId: counter.id, debit: amt, credit: 0 }, { accountId: shortOver.id, debit: 0, credit: amt }] });
        }
        return tx.posRegisterSession.findUnique({ where: { id: session.id } });
      });
      await posAudit(actor, `Z close ${session.sessionNumber}: expected PKR ${closed.expectedCash}, counted PKR ${counted}, variance PKR ${closed.discrepancy} (${closed.varianceStatus})`, `PosRegisterSession:${session.id}`);
      return NextResponse.json({ success: true, session: closed, zReport: closed });
    }

    if (action === "deposit_cash") {
      const session = await db.posRegisterSession.findUnique({ where: { id: String(body.sessionId || "") } });
      if (!session) return err("Register session not found", 404);
      if (session.status !== "closed") return err("Deposit is made against a closed Z report");
      if (session.depositStatus === "deposited") return err("Cash already deposited for this Z report");
      if (session.varianceStatus === "pending") return err("Z variance is awaiting Manager decision — deposit is blocked until it is decided (Approvals)", 409);
      const depositDate = body.depositDate ? parsePosDate(body.depositDate) : null;
      if (body.depositDate && !depositDate) return err("Deposit date is not a valid date");
      if (!String(body.reference || "").trim()) return err("Bank deposit needs the deposit reference/slip number");
      const amount = r2(Number(body.amount ?? session.closingCash) || 0);
      if (amount <= 0) return err("Deposit amount must be above zero");
      // Deposit equals the counted Z cash (audit H9) — no arbitrary amounts.
      if (Math.abs(amount - (session.closingCash || 0)) > 0.01) return err(`Deposit PKR ${amount} must equal counted Z cash PKR ${session.closingCash}`, 409);
      const result = await db.$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `pos_cash_deposit`);
        const dupRef = await tx.posRegisterSession.findFirst({ where: { depositReference: String(body.reference).trim(), id: { not: session.id } }, select: { sessionNumber: true } });
        if (dupRef) throw new Error(`Deposit reference ${String(body.reference).trim()} is already recorded against Z ${dupRef.sessionNumber}`);
        const claim = await tx.posRegisterSession.updateMany({
          where: { id: session.id, status: "closed", depositStatus: { not: "deposited" }, varianceStatus: { not: "pending" } },
          data: { depositStatus: "deposited", depositAmount: amount, depositDate: depositDate || new Date(), depositReference: String(body.reference).trim(), depositedBy: actor.name },
        });
        if (claim.count !== 1) throw new Error("Cash was already deposited for this Z report");
        const bank = await accountFor("pos_sale_bank", tx);
        const counter = await accountFor("pos_counter_cash", tx);
        const je = await AccountsPostingService.post({ memo: `Cash deposited to bank against Z ${session.sessionNumber} ${body.reference}`.trim(), refType: "pos_cash_deposit", refId: session.id, postedBy: actor.name, tx, lines: [{ accountId: bank.id, debit: amount, credit: 0 }, { accountId: counter.id, debit: 0, credit: amount }] });
        const updated = await tx.posRegisterSession.findUnique({ where: { id: session.id } });
        return { session: updated, journalEntryId: je.id };
      });
      await posAudit(actor, `Deposited PKR ${amount} to bank against Z ${session.sessionNumber}`, `PosRegisterSession:${session.id}`);
      return NextResponse.json({ success: true, ...result });
    }

    return err("Invalid action");
  } catch (e: any) {
    return apiErrorResponse(e, "POST /api/pos/flow");
  }
}
