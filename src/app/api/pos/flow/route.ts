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
import { prisma } from "@/lib/prisma";
import { apiErrorResponse } from "@/lib/apiError";
import { requirePermission, actorHasPermission } from "@/lib/auth/erpActor";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { InventoryService } from "@/lib/services/InventoryService";
import { SubLedgerService } from "@/lib/services/SubLedgerService";
import { loadPosSettings, ensurePosAccounts, priceCart, docNumber, posAudit, tenderMapping, r2, PosSettings, sanitizePosSettings } from "@/lib/pos/posFlow";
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
    const n = parseInt(String(r[field]).slice(head.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${head}${String(max + 1).padStart(6, "0")}`;
}

/** Does a bound approval cover a gate? (audit C1) Type, customer, ceilings
 *  and expiry must all match; consumption is claimed in the sale tx. */
function approvalCovers(approval: any, gate: "discount" | "credit", ctx: { customerId?: string | null; percent?: number; amount?: number }) {
  if (!approval || approval.status !== "approved" || approval.consumedAt) return false;
  if (approval.expiresAt && new Date(approval.expiresAt) < new Date()) return false;
  if (gate === "discount" && !["discount", "below_min", "credit"].includes(approval.type)) return false;
  if (gate === "credit" && approval.type !== "credit") return false;
  if ((approval.customerId || null) !== (ctx.customerId || null)) return false;
  if (ctx.percent !== undefined && Number(approval.percent || 0) + 0.01 < ctx.percent) return false;
  if (ctx.amount !== undefined && Number(approval.amount || 0) + 0.01 < ctx.amount) return false;
  return true;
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
    if (!Number.isFinite(qty) || qty <= 0) throw new Error("Every line needs a quantity above zero");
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
        installationCharge: r2(Math.max(0, Number(raw.installationCharge) || 0)),
        lineType: "product", minPrice: Number(p.minPrice) || 0, costPrice: Number(p.costPrice) || 0,
        isSerialized: !!p.isSerialized, forDirectSale: !!p.forDirectSale, unit: p.unit, sku: p.sku,
      });
    } else {
      const unitPrice = Number(raw.unitPrice);
      if (!String(raw.description || "").trim()) throw new Error("Service lines need a description");
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw new Error("Service lines need a price above zero (use a discount for a free service)");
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
  const count = await tx.job.count();
  let n = count + 1;
  // eslint-disable-next-line no-await-in-loop
  while (await tx.job.findUnique({ where: { jobNumber: `JOB-2026-${String(n).padStart(4, "0")}` } })) n++;
  return `JOB-2026-${String(n).padStart(4, "0")}`;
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
    };
    const readPerms = READ_PERMISSIONS[action];
    if (!readPerms) return err("Invalid action", 400);
    if (!hasAny(gate.actor, readPerms)) return err(`Forbidden: '${action}' needs one of ${readPerms.join(", ")}`, 403);
    const seeCosts = canSeeCosts(gate.actor);
    const stripSerialCost = (row: any) => (seeCosts || !row ? row : { ...row, costPrice: null });

    if (action === "overview") {
      await ensurePosAccounts().catch((e) => console.error("[pos] ensurePosAccounts failed:", e));
      const [session, pendingApprovals, quotations, bookings, deliveriesPending, warranties, returnsPending, creditSales] = await Promise.all([
        openSession(),
        db.posApproval.count({ where: { status: "pending" } }),
        db.posQuotation.count({ where: { status: { in: ["draft", "pending_approval", "approved"] } } }),
        db.posBooking.count({ where: { status: { in: ["reserved", "partially_sold"] } } }),
        db.posSale.count({ where: { deliveryStatus: { in: ["pending", "partial"] }, status: "completed" } }),
        db.posWarranty.count({ where: { status: "active" } }),
        db.posReturn.count({ where: { status: "pending_approval" } }),
        db.posSale.aggregate({ where: { balanceDue: { gt: 0 } }, _sum: { balanceDue: true }, _count: true }),
      ]);
      const today = pktDateString();
      const daySales = await db.posSale.findMany({ where: { createdAt: { gte: new Date(`${today}T00:00:00+05:00`) }, status: "completed" }, select: { totalAmount: true, discountAmount: true } });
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
      const sales = await db.posSale.findMany({ where: { balanceDue: { gt: 0 }, status: "completed" }, orderBy: { dueDate: "asc" }, take: 500 });
      const recoveriesTotal = await db.posSale.count({ where: { balanceDue: { gt: 0 }, status: "completed" } });
      const now = Date.now();
      const bucket = (s: any) => {
        const base = new Date(s.dueDate || s.createdAt).getTime();
        const days = Math.floor((now - base) / 86400000);
        return days <= 0 ? "current" : days <= 30 ? "1-30" : days <= 60 ? "31-60" : "over60";
      };
      const rows = sales.map((s: any) => ({ ...s, bucket: bucket(s), ageDays: Math.max(0, Math.floor((now - new Date(s.dueDate || s.createdAt).getTime()) / 86400000)) }));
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

    if (action === "reports") {
      const from = sp.get("from") ? new Date(`${sp.get("from")}T00:00:00+05:00`) : new Date(Date.now() - 30 * 86400000);
      const to = sp.get("to") ? new Date(`${sp.get("to")}T23:59:59+05:00`) : new Date();
      const [sales, payments, returns, sessions, bookings, serials, warranties] = await Promise.all([
        db.posSale.findMany({ where: { createdAt: { gte: from, lte: to } }, include: { items: { include: { product: { select: { name: true, sku: true } } } } }, orderBy: { createdAt: "desc" } }),
        db.posPayment.findMany({ where: { createdAt: { gte: from, lte: to } }, orderBy: { createdAt: "desc" } }),
        db.posReturn.findMany({ where: { createdAt: { gte: from, lte: to } }, include: { items: true }, orderBy: { createdAt: "desc" } }),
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
        byPaymentMethod: sumBy(payments.filter((p: any) => ["sale", "advance", "recovery"].includes(p.kind) && p.method !== "advance"), (p: any) => p.method, (p: any) => p.amount),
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
    const isTest = !!body.isTestData;

    if (action === "save_settings") {
      const next = sanitizePosSettings({ ...settings, ...(body.settings || {}) }, settings);
      // SoD (audit H10): widening discount limits, switching FBR mode or
      // dropping the open-register requirement needs an approver, not just
      // the settings holder who also sells.
      const sensitiveChanged =
        next.salesmanDiscountLimitPercent > settings.salesmanDiscountLimitPercent ||
        next.managerDiscountLimitPercent > settings.managerDiscountLimitPercent ||
        next.fbrMode !== settings.fbrMode ||
        (settings.requireOpenRegister && !next.requireOpenRegister) ||
        (settings.blockOverdueCredit && !next.blockOverdueCredit);
      if (sensitiveChanged && !actorHasPermission(actor, "pos.approve")) {
        return err("Raising discount limits, changing FBR mode, or disabling register/overdue controls needs Manager approval (pos.approve)", 403);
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
      // Tax-exempt status and identity fields on an EXISTING customer are
      // Head-of-Accounts data (audit H10) — a salesman creating a customer
      // may capture them, but may not rewrite them afterwards.
      const privilegedCustomer = hasAny(actor, ["pos.price_list", "pos.approve"]);
      if (body.taxExempt !== undefined && !privilegedCustomer) return err("Tax-exempt status is set by Head of Accounts", 403);
      if (body.id && !privilegedCustomer) {
        const existing = await db.customer.findUnique({ where: { id: String(body.id) } });
        if (!existing) return err("Customer not found", 404);
        const identityChanged =
          (body.cnic !== undefined && (body.cnic || null) !== (existing.cnic || null)) ||
          (body.ntnNumber !== undefined && (body.ntnNumber || null) !== (existing.ntnNumber || null)) ||
          (body.strnNumber !== undefined && (body.strnNumber || null) !== (existing.strnNumber || null)) ||
          (body.taxInclusive !== undefined && !!body.taxInclusive !== !!existing.taxInclusive);
        if (identityChanged) return err("CNIC / tax IDs / tax-inclusive flag on an existing customer are edited by Head of Accounts", 403);
      }
      if (body.cnic && !/^\d{5}-?\d{7}-?\d$/.test(String(body.cnic).trim())) return err("CNIC must be 13 digits (#####-#######-#)");
      const data: any = {
        name: String(body.name || "").trim(), phone: String(body.phone || "").trim(),
        addressText: String(body.addressText || "").trim() || "—",
        email: body.email || null, cnic: body.cnic || null, ntnNumber: body.ntnNumber || null, strnNumber: body.strnNumber || null,
        taxInclusive: !!body.taxInclusive,
        // Salesman attribution is the actor, not client-spoofable (audit M3);
        // only privileged roles may assign a different salesman.
        salesmanName: privilegedCustomer ? (body.salesmanName || null) : actor.name,
        ...(body.taxExempt !== undefined ? { taxExempt: !!body.taxExempt } : {}),
      };
      if (!data.name || !data.phone) return err("Customer name and phone are required");
      if (creditTouched) {
        data.creditApproved = !!body.creditApproved;
        data.creditLimit = r2(Math.max(0, Number(body.creditLimit) || 0));
        data.creditTermsDays = Math.max(0, parseInt(body.creditTermsDays) || settings.defaultCreditTermsDays);
      }
      const customer = body.id
        ? await db.customer.update({ where: { id: String(body.id) }, data })
        : await db.customer.create({ data });
      await posAudit(actor, `${body.id ? "Edited" : "Created"} POS customer ${customer.name}`, `Customer:${customer.id}`);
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
      if (body.warrantyMonths !== undefined) data.warrantyMonths = Math.max(0, parseInt(body.warrantyMonths) || 0);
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
      if (body.validUntil && new Date(body.validUntil) < new Date()) return err("Quotation validity date cannot be in the past");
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
          validUntil: body.validUntil ? new Date(body.validUntil) : new Date(Date.now() + 30 * 86400000), notes: body.notes || null, isTestData: isTest,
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
      const percent = r2(Number(body.percent) || 0);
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
      // No self-decision (audit C1): the requester can never approve their
      // own discount/credit/return/variance, manager or not.
      if (approval.requestedBy && approval.requestedBy === actor.name) return err("You cannot decide your own approval request — another Manager must decide it", 403);
      const approve = !!body.approve;
      // Merged 2026-12-16: POS atomic pending claim + 7-day expiry +
      // no self-decision, inside UI batch's single transaction so the
      // quotation/return side-effect can never silently fail (D-07).
      let updated: any;
      try {
        updated = await db.$transaction(async (tx: any) => {
          const claimed = await tx.posApproval.updateMany({
            where: { id: approval.id, status: "pending" },
            data: { status: approve ? "approved" : "rejected", decidedBy: actor.name, decidedAt: new Date(), decisionNote: body.note || null, ...(approve ? { expiresAt: new Date(Date.now() + 7 * 86400000) } : {}) },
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
          return tx.posApproval.findUnique({ where: { id: approval.id } });
        });
      } catch (e: any) {
        if (e?.message === "APPROVAL_ALREADY_DECIDED") return err("Approval already decided", 409);
        if (e?.message === "APPROVAL_DOC_NOT_PENDING") return err("Linked document is no longer pending approval", 409);
        throw e;
      }
      if (approval.refType === "register_session") {
        const session = await db.posRegisterSession.findUnique({ where: { id: approval.refId } });
        const varianceClaim = session ? await db.posRegisterSession.updateMany({ where: { id: session.id, varianceStatus: "pending" }, data: { varianceStatus: approve ? "approved" : "rejected", varianceApprovedBy: approve ? actor.name : null, varianceApprovedAt: approve ? new Date() : null } }) : { count: 0 };
        if (session && approve && session.discrepancy && varianceClaim.count === 1) {
          const counter = await accountFor("pos_counter_cash");
          const shortOver = await accountFor("pos_cash_short_over");
          const amt = r2(Math.abs(session.discrepancy));
          await AccountsPostingService.post({
            memo: `Z close cash ${session.discrepancy < 0 ? "short" : "over"} ${session.sessionNumber} (Manager approved)`,
            refType: "pos_cash_variance", refId: session.id, postedBy: actor.name,
            lines: session.discrepancy < 0
              ? [{ accountId: shortOver.id, debit: amt, credit: 0 }, { accountId: counter.id, debit: 0, credit: amt }]
              : [{ accountId: counter.id, debit: amt, credit: 0 }, { accountId: shortOver.id, debit: 0, credit: amt }],
          });
        }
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
            }).catch(() => []);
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
            advancePaid: advanceTotal, deliveryDate: body.deliveryDate ? new Date(body.deliveryDate) : null,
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
            await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), bookingId: created.id, sessionId: session?.id || null, customerId: customer.id, customerName: customer.name, salesmanName: created.salesmanName, branch: created.branch, kind: "advance", method: String(a.method), amount: r2(Number(a.amount)), reference: a.reference || null, bankName: a.bankName || null, chequeDate: a.chequeDate ? new Date(a.chequeDate) : null, status: a.method === "cheque" ? "pending_clearance" : "received", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
          }
          if (session) {
            const cashAdv = r2(advances.filter((a) => a.method === "cash").reduce((s, a) => s + Number(a.amount), 0));
            if (cashAdv > 0) {
              const upd = await tx.posRegisterSession.updateMany({ where: { id: session.id, status: "open" }, data: { cashInTotal: { increment: cashAdv } } });
              if (upd.count !== 1) throw new Error("Register was closed while taking the advance — reopen the shift and retry");
            }
          }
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
      const refundable = r2(booking.advancePaid - booking.advanceAdjusted);
      if (refundable > 0 && !actorHasPermission(actor, "pos.approve")) return err("Cancelling a booking with an advance needs Manager approval", 403);
      // Cash refund goes through today's drawer (audit H13).
      const session = await openSession();
      const firstMethod = booking.payments.find((p: any) => p.kind === "advance")?.method || "cash";
      if (refundable > 0 && firstMethod === "cash" && settings.requireOpenRegister && !session) return err("Cash advance refund needs an open register shift", 409);
      await db.$transaction(async (tx: any) => {
        await lockRow(tx, "PosBooking", booking.id);
        const fresh = await tx.posBooking.findUnique({ where: { id: booking.id } });
        if (!fresh || ["cancelled", "completed"].includes(fresh.status)) throw new Error(`Booking is already ${fresh?.status || "missing"}`);
        const refundNow = r2(fresh.advancePaid - fresh.advanceAdjusted);
        const claimed = await tx.posBooking.updateMany({ where: { id: booking.id, status: fresh.status }, data: { status: "cancelled" } });
        if (claimed.count !== 1) throw new Error("Booking changed while cancelling — refresh and retry");
        await tx.posUnitSerial.updateMany({ where: { bookingId: booking.id, status: "reserved" }, data: { status: "available", bookingId: null, customerId: null, customerName: null } });
        if (refundNow > 0) {
          const advAccount = await accountFor("pos_customer_advances", tx);
          const refundAcc = await accountFor(tenderMapping(firstMethod), tx);
          await AccountsPostingService.post({ memo: `Booking cancel advance refund ${booking.bookingNumber} (original method ${firstMethod})`, refType: "pos_booking_refund", refId: booking.id, postedBy: actor.name, lines: [{ accountId: advAccount.id, debit: refundNow, credit: 0, partyType: "customer", partyId: booking.customerId }, { accountId: refundAcc.id, debit: 0, credit: refundNow }], tx });
          await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), bookingId: booking.id, sessionId: session?.id || null, customerId: booking.customerId, customerName: booking.customerName, kind: "refund", method: firstMethod, amount: refundNow, status: "refunded", receivedBy: actor.name, isTestData: isTest } });
          if (session && firstMethod === "cash") {
            const upd = await tx.posRegisterSession.updateMany({ where: { id: session.id, status: "open" }, data: { refundsTotal: { increment: refundNow } } });
            if (upd.count !== 1) throw new Error("Register was closed during the refund — reopen the shift and retry");
          }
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
      const paidNow = r2(payments.reduce((s, p) => s + Number(p.amount), 0));
      const advanceAvailable = booking ? r2(booking.advancePaid - booking.advanceAdjusted) : 0;
      const advanceUsed = r2(Math.min(Math.max(0, Number(body.advanceUsed ?? advanceAvailable) || 0), advanceAvailable, total));
      const balanceDue = r2(total - paidNow - advanceUsed);
      if (balanceDue < -0.01) return err("Payments exceed the invoice total");

      // Discount / below-minimum / credit gates (audit C1/C2/C3). A bound,
      // single-use approval or a within-limit manager override can waive
      // them; a booking/quotation conversion already carries its approval
      // in its bound prices, so the discount gate is satisfied by source.
      const need = approvalNeeded(lines, priced, settings);
      let approval: any = null;
      if (body.approvalId) approval = await db.posApproval.findUnique({ where: { id: String(body.approvalId) } });
      const managerOverride = !!body.managerOverride && actorHasPermission(actor, "pos.approve") && !need.discountOverManager && need.belowMin.length === 0;
      const discountGateNeeded = (need.discountOverLimit || need.belowMin.length > 0) && !sourceDoc;
      const discountWaived = managerOverride || approvalCovers(approval, "discount", { customerId: customer?.id || null, percent: priced.discountPercent, amount: priced.discountAmount });
      if (discountGateNeeded && !discountWaived) {
        return err(`Manager approval required: ${need.belowMin.length ? `below minimum price (${need.belowMin.join(", ")})` : `discount ${priced.discountPercent}% above salesman limit ${settings.salesmanDiscountLimitPercent}%`}. Request a bound approval for this customer/discount, then sell with it.`, 409, { needsApproval: true, ...need, discountPercent: priced.discountPercent });
      }
      let creditGateNeeded = false;
      if (balanceDue > 0.01) {
        if (!customer) return err("Credit/balance sale needs a registered customer");
        const outstanding = await db.posSale.aggregate({ where: { customerId: customer.id, balanceDue: { gt: 0 }, status: "completed" }, _sum: { balanceDue: true } });
        const exposure = r2((outstanding._sum.balanceDue || 0) + balanceDue);
        const creditOk = customer.creditApproved && customer.creditLimit > 0 && exposure <= customer.creditLimit + 0.01;
        const overdue = settings.blockOverdueCredit ? await db.posSale.count({ where: { customerId: customer.id, balanceDue: { gt: 0 }, status: "completed", dueDate: { lt: new Date(Date.now() - settings.overdueBlockDays * 86400000) } } }) : 0;
        creditGateNeeded = !creditOk || overdue > 0;
        const creditWaived = (!!body.managerOverride && actorHasPermission(actor, "pos.approve")) || approvalCovers(approval, "credit", { customerId: customer.id, amount: balanceDue });
        if (creditGateNeeded && !creditWaived) {
          return err(!customer.creditApproved ? "Customer is not an approved credit customer — Manager credit approval required for this customer and amount"
            : overdue > 0 ? "Customer has overdue credit invoices — blocked until paid or Manager approves this credit amount"
            : `Credit exposure PKR ${exposure} exceeds limit PKR ${customer.creditLimit} — Manager credit approval required for this amount`, 409, { needsApproval: true, type: "credit", balanceDue });
        }
      }
      const approvalNeededForSale = discountGateNeeded || creditGateNeeded;
      const managerCreditOverride = !!body.managerOverride && actorHasPermission(actor, "pos.approve");
      const approvalRelied = !!approval && (
        (discountGateNeeded && !managerOverride && approvalCovers(approval, "discount", { customerId: customer?.id || null, percent: priced.discountPercent, amount: priced.discountAmount })) ||
        (creditGateNeeded && !managerCreditOverride && approvalCovers(approval, "credit", { customerId: customer?.id || null, amount: balanceDue }))
      );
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
            amountPaid: r2(paidNow + advanceUsed), balanceDue: Math.max(0, balanceDue),
            dueDate: balanceDue > 0.01 ? new Date(Date.now() + termsDays * 86400000) : null,
            deliveryStatus: lines.some((l: any) => l.isSerialized || l.withInstallation) || booking ? "pending" : "not_required",
            sessionId: session?.id || null, notes: body.notes || null, status: "completed", isTestData: isTest,
            cashAmount: r2(payments.filter((p) => p.method === "cash").reduce((s, p) => s + Number(p.amount), 0)),
            cardAmount: r2(payments.filter((p) => p.method !== "cash").reduce((s, p) => s + Number(p.amount), 0)),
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
        if (balanceDue > 0.01) {
          const acc = await accountFor("pos_sale_receivable", tx);
          jLines.push({ accountId: acc.id, debit: r2(balanceDue), credit: 0, partyType: "customer", partyId: customer?.id });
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
          await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), saleId: created.id, sessionId: session?.id || null, customerId: customer?.id || null, customerName: created.customerName, salesmanName: created.salesmanName, branch: created.branch, kind: "sale", method: String(p.method), amount: r2(Number(p.amount)), reference: p.reference || null, bankName: p.bankName || null, chequeDate: p.chequeDate ? new Date(p.chequeDate) : null, status: p.method === "cheque" ? "pending_clearance" : "received", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
        }
        if (advanceUsed > 0) {
          await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), saleId: created.id, bookingId: booking.id, customerId: customer?.id || null, customerName: created.customerName, salesmanName: created.salesmanName, branch: created.branch, kind: "advance", method: "advance", amount: advanceUsed, status: "received", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
        }
        if (customer && balanceDue > 0.01) {
          await SubLedgerService.recordCustomerEntry({ customerId: customer.id, entryType: "invoice", documentNumber: created.saleNumber, journalEntryId: je.id, debit: r2(balanceDue), credit: 0, notes: `POS AC Hub credit balance ${created.saleNumber}`, tx } as any);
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
              creditTotal: { increment: Math.max(0, r2(balanceDue)) },
            },
          });
        }
        if (approvalRelied && approval) {
          await tx.posApproval.update({ where: { id: approval.id }, data: { refId: created.id, refNumber: created.saleNumber } });
        }
        return created;
      });
      await posAudit(actor, `POS AC Hub sale ${sale.saleNumber} PKR ${total} FBR ${sale.fbrInvoiceNumber || "pending"} paid ${paidNow} advance ${advanceUsed} credit ${Math.max(0, balanceDue)}`, `PosSale:${sale.id}`);
      return NextResponse.json({ success: true, sale, priced: { ...priced, total, goodsTax, praTax } });
    }

    if (action === "record_recovery") {
      const sale = await db.posSale.findUnique({ where: { id: String(body.saleId || "") } });
      if (!sale) return err("Invoice not found", 404);
      if (sale.status !== "completed") return err(`Invoice is ${sale.status}; recovery cannot be recorded against it`);
      const amount = r2(Number(body.amount) || 0);
      const wht = r2(Math.max(0, Number(body.whtAmount) || 0));
      if (amount <= 0) return err("Recovery amount must be above zero");
      const method = String(body.method || "cash");
      const tenderErr = tenderError([{ method, amount, reference: body.reference, bankName: body.bankName, chequeDate: body.chequeDate }]);
      if (tenderErr) return err(tenderErr);
      const session = await openSession();
      if (method === "cash" && settings.requireOpenRegister && !session) return err("Cash recovery needs an open register shift", 409);
      const result = await db.$transaction(async (tx: any) => {
        await lockRow(tx, "PosSale", sale.id);
        const fresh = await tx.posSale.findUnique({ where: { id: sale.id } });
        if (!fresh || fresh.status !== "completed") throw new Error("Invoice changed — refresh and retry");
        if (amount + wht > fresh.balanceDue + 0.01) throw new Error(`Recovery exceeds balance due PKR ${fresh.balanceDue}`);
        const tenderAcc = await accountFor(tenderMapping(method), tx);
        const arAcc = await accountFor("pos_sale_receivable", tx);
        const jLines: any[] = [{ accountId: tenderAcc.id, debit: amount, credit: 0 }];
        if (wht > 0) { const whtAcc = await accountFor("wht_receivable", tx); jLines.push({ accountId: whtAcc.id, debit: wht, credit: 0 }); }
        jLines.push({ accountId: arAcc.id, debit: 0, credit: r2(amount + wht), partyType: "customer", partyId: sale.customerId });
        const je = await AccountsPostingService.post({ memo: `Recovery against ${sale.saleNumber} — ${sale.customerName} (${method})`, refType: "pos_recovery", refId: sale.id, postedBy: actor.name, lines: jLines, tx });
        const payment = await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), saleId: sale.id, sessionId: session?.id || null, customerId: sale.customerId, customerName: sale.customerName, salesmanName: sale.salesmanName, branch: sale.branch, kind: "recovery", method, amount, whtAmount: wht, reference: body.reference || null, bankName: body.bankName || null, chequeDate: body.chequeDate ? new Date(body.chequeDate) : null, status: method === "cheque" ? "pending_clearance" : "received", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
        const updated = await tx.posSale.update({ where: { id: sale.id }, data: { amountPaid: { increment: r2(amount + wht) }, balanceDue: { decrement: r2(amount + wht) } } });
        if (sale.customerId) await SubLedgerService.recordCustomerEntry({ customerId: sale.customerId, entryType: "receipt", documentNumber: payment.paymentNumber, journalEntryId: je.id, debit: 0, credit: r2(amount + wht), notes: `POS recovery ${sale.saleNumber}`, tx } as any);
        if (session && method === "cash") {
          const upd = await tx.posRegisterSession.updateMany({ where: { id: session.id, status: "open" }, data: { cashInTotal: { increment: amount } } });
          if (upd.count !== 1) throw new Error("Register was closed during recovery — reopen the shift and retry");
        }
        return { payment, sale: updated };
      });
      await posAudit(actor, `Recovery PKR ${amount} against ${sale.saleNumber} (${method})`, `PosSale:${sale.id}`);
      return NextResponse.json({ success: true, ...result });
    }

    if (action === "card_settlement") {
      const gross = r2(Number(body.grossAmount) || 0);
      const charges = r2(Math.max(0, Number(body.charges) || 0));
      if (gross <= 0 || charges >= gross) return err("Enter gross card amount and charges below it");
      if (!String(body.reference || "").trim()) return err("Card settlement needs the bank settlement reference");
      const result = await db.$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `pos_card_settlement`);
        // Cap at unsettled card tenders (audit M6): clearing can never be
        // driven negative by repeat/unlimited settlements.
        const [cardTenders, priorSettlements, dupRef] = await Promise.all([
          tx.posPayment.aggregate({ where: { method: "card", kind: { in: ["sale", "advance", "recovery"] }, status: "received" }, _sum: { amount: true } }),
          tx.posPayment.aggregate({ where: { kind: "card_settlement" }, _sum: { amount: true } }),
          tx.posPayment.findFirst({ where: { kind: "card_settlement", reference: String(body.reference).trim() }, select: { id: true } }),
        ]);
        if (dupRef) throw new Error(`Settlement reference ${body.reference} is already recorded`);
        const unsettled = r2((cardTenders._sum.amount || 0) - (priorSettlements._sum.amount || 0));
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
      // Cheque lifecycle (audit H1): pending_clearance -> cleared, or
      // bounced with the money put back where it came from. Guarded claim
      // so a cheque can only be decided once.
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
        if (!bounce) return { paymentId: payment.id, status: "cleared" };
        const amount = r2(payment.amount);
        const bankAcc = await accountFor("pos_sale_bank", tx);
        if (payment.kind === "advance" && payment.bookingId) {
          await lockRow(tx, "PosBooking", payment.bookingId);
          const booking = await tx.posBooking.findUnique({ where: { id: payment.bookingId } });
          if (!booking) throw new Error("Booking not found");
          if (booking.advanceAdjusted > 0) throw new Error("Advance cheque already adjusted against a sale — bounce it against that invoice manually with Head of Accounts");
          const advAcc = await accountFor("pos_customer_advances", tx);
          await AccountsPostingService.post({ memo: `Cheque bounced ${payment.reference || ""} — booking advance ${booking.bookingNumber}`, refType: "pos_cheque_bounce", refId: payment.id, postedBy: actor.name, tx, lines: [{ accountId: advAcc.id, debit: amount, credit: 0, partyType: "customer", partyId: payment.customerId }, { accountId: bankAcc.id, debit: 0, credit: amount }] });
          await tx.posBooking.update({ where: { id: booking.id }, data: { advancePaid: { decrement: amount } } });
        } else if (payment.saleId) {
          await lockRow(tx, "PosSale", payment.saleId);
          const sale = await tx.posSale.findUnique({ where: { id: payment.saleId } });
          if (!sale) throw new Error("Invoice not found");
          const arAcc = await accountFor("pos_sale_receivable", tx);
          const je = await AccountsPostingService.post({ memo: `Cheque bounced ${payment.reference || ""} — invoice ${sale.saleNumber}`, refType: "pos_cheque_bounce", refId: payment.id, postedBy: actor.name, tx, lines: [{ accountId: arAcc.id, debit: amount, credit: 0, partyType: "customer", partyId: payment.customerId }, { accountId: bankAcc.id, debit: 0, credit: amount }] });
          await tx.posSale.update({ where: { id: sale.id }, data: { amountPaid: { decrement: amount }, balanceDue: { increment: amount }, dueDate: sale.dueDate || new Date(Date.now() + settings.defaultCreditTermsDays * 86400000) } });
          if (payment.customerId) await SubLedgerService.recordCustomerEntry({ customerId: payment.customerId, entryType: "invoice", documentNumber: `${sale.saleNumber}-CHQ`, journalEntryId: je.id, debit: amount, credit: 0, notes: `Cheque bounced ${payment.reference || ""} vs ${sale.saleNumber}`, tx } as any);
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
          const grnLedger = await tx.stockLedger.findFirst({ where: { productId: product.id, refType: "grn", refId: { in: [grnItem.grnId, grnItem.grn?.grnNumber || ""] } }, select: { id: true } });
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
      const alreadyDelivered = new Map<string, number>();
      for (const d of sale.deliveryNotes) for (const i of d.items) if (i.saleItemId) alreadyDelivered.set(i.saleItemId, (alreadyDelivered.get(i.saleItemId) || 0) + i.quantity);
      const rawInput: any[] = Array.isArray(body.items) && body.items.length ? body.items : sale.items.filter((i: any) => i.productId).map((i: any) => ({ saleItemId: i.id, quantity: i.quantity - (alreadyDelivered.get(i.id) || 0) })).filter((i: any) => i.quantity > 0);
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
          const remaining = item.quantity - (deliveredQty.get(item.id) || 0);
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
        const fully = productItems.every((i: any) => (doneQty.get(i.id) || 0) >= i.quantity - 1e-9);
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
      const qty = Number(body.quantity) || 1;
      const rate = r2(Number(body.unitRate) || 0);
      if (!Number.isFinite(qty) || qty <= 0 || rate <= 0 || !String(body.description || "").trim()) return err("Extra needs description, quantity above zero and a rate above zero");
      const amount = r2(qty * rate);
      const pra = r2((amount * settings.installationTaxRatePercent) / 100);
      const billed = r2(amount + pra);
      const result = await db.$transaction(async (tx: any) => {
        const item = await tx.jobItem.create({ data: { jobId: job.id, description: String(body.description).trim(), quantityPlanned: qty, quantityActual: qty, unitRate: rate } });
        const fbrInvoiceNumber = settings.fbrMode === "local" ? await nextSequential(tx, "posSale", "fbrInvoiceNumber", settings.fbrPrefix || "FBR") : null;
        const supplementary = await tx.posSale.create({
          data: {
            saleNumber: docNumber("INV"), totalAmount: billed, subtotal: 0, discountAmount: 0, taxAmount: pra,
            amountTendered: 0, changeGiven: 0, paymentMethod: "credit",
            customerName: sale.customerName, customerPhone: sale.customerPhone, customerId: sale.customerId,
            cashierName: actor.name, salesmanId: actor.id, salesmanName: sale.salesmanName, branch: sale.branch,
            quotationId: sale.quotationId, bookingId: sale.bookingId,
            fbrInvoiceNumber, fbrStatus: settings.fbrMode === "integration" ? "pending_integration" : settings.fbrMode === "manual" ? "manual_pending" : "local",
            taxInclusive: false, installationTotal: amount, amountPaid: 0, balanceDue: billed,
            dueDate: new Date(Date.now() + settings.defaultCreditTermsDays * 86400000),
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
      const returnType = body.returnType === "exchange" ? "exchange" : "return";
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
        const lineNet = r2((item.unitPrice * qty) - (item.discountAmount * qty) / item.quantity + (item.withInstallation ? item.installationCharge * qty : 0));
        refundNet = r2(refundNet + lineNet);
        if (item.withInstallation) installGross = r2(installGross + item.installationCharge * qty);
        itemsData.push({ saleItemId: item.id, productId: item.productId, description: item.description, quantity: qty, unitPrice: item.unitPrice, serialId: raw.serialId || null, indoorSerial: raw.indoorSerial || null, outdoorSerial: raw.outdoorSerial || null, condition });
      }
      // Tax portion from the INVOICE's own tax (audit H8), pro-rated by the
      // returned share of the invoice net — never today's settings rates.
      const invoiceNet = r2((sale.subtotal || 0) - (sale.discountAmount || 0) + (sale.installationTotal || 0));
      const share = invoiceNet > 0 ? Math.min(1, refundNet / invoiceNet) : 0;
      const taxPortion = r2((sale.taxAmount || 0) * share);
      const refund = sale.taxInclusive ? refundNet : r2(refundNet + taxPortion);
      const originalMethod = sale.payments.find((p: any) => p.kind === "sale")?.method || "cash";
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
        await tx.posApproval.create({ data: { type: "return", refType: "return", refId: created.id, refNumber: created.returnNumber, requestedBy: actor.name, customerId: sale.customerId, amount: refund, expiresAt: new Date(Date.now() + 7 * 86400000), reason: `${returnType} vs ${sale.saleNumber}: ${created.reason} (refund by ${refundMethod === "original" ? `original method: ${originalMethod}` : refundMethod})` } });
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
      const originalMethod = sale.payments.find((p: any) => p.kind === "sale")?.method || "cash";
      const refundMethod = ret.refundMethod === "original" ? originalMethod : ret.refundMethod;
      if (!TENDER_METHODS.includes(refundMethod)) return err(`Refund method ${refundMethod} is not supported`);
      const session = await openSession();
      const payoutEstimate = r2(ret.totalRefund - Math.min(ret.totalRefund, sale.balanceDue || 0));
      if (payoutEstimate > 0 && refundMethod === "cash" && settings.requireOpenRegister && !session) return err("Cash refund payout needs an open register shift", 409);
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
          if (saleItem.withInstallation) installGross = r2(installGross + saleItem.installationCharge * i.quantity);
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
        if (againstBalance > 0) { const arAcc = await accountFor("pos_sale_receivable", tx); jLines.push({ accountId: arAcc.id, debit: 0, credit: againstBalance, partyType: "customer", partyId: sale.customerId }); }
        if (payout > 0) { const payAcc = await accountFor(tenderMapping(refundMethod), tx); jLines.push({ accountId: payAcc.id, debit: 0, credit: payout }); }
        const je = await AccountsPostingService.post({ memo: `Sales return credit note ${creditNoteNumber} vs ${sale.saleNumber} (FBR ${fbrCreditNoteNumber || "pending"})`, refType: "pos_return", refId: ret.id, postedBy: actor.name, lines: jLines, tx });
        if (cogsBack > 0) {
          const cogsAcc = await accountFor("pos_cogs_expense", tx);
          await AccountsPostingService.post({ memo: `Stock back from return ${ret.returnNumber}`, refType: "inventory_cogs", refId: ret.id, postedBy: actor.name, lines: [...[...cogsByStock.entries()].filter(([, v]) => v > 0).map(([accountId, v]) => ({ accountId, debit: v, credit: 0 })), { accountId: cogsAcc.id, debit: 0, credit: cogsBack }], tx });
        }
        if (payout > 0) {
          await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), saleId: sale.id, sessionId: session?.id || null, customerId: sale.customerId, customerName: sale.customerName, salesmanName: sale.salesmanName, branch: ret.branch, kind: "refund", method: refundMethod, amount: payout, status: "refunded", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
          if (session && refundMethod === "cash") {
            const upd = await tx.posRegisterSession.updateMany({ where: { id: session.id, status: "open" }, data: { refundsTotal: { increment: payout } } });
            if (upd.count !== 1) throw new Error("Register was closed during the refund payout — reopen the shift and retry");
          }
        }
        // Balance/paid + customer sub-ledger move with the credit note (H8).
        await tx.posSale.update({ where: { id: sale.id }, data: { balanceDue: { decrement: againstBalance }, amountPaid: { decrement: payout } } });
        if (againstBalance > 0 && sale.customerId) {
          await SubLedgerService.recordCustomerEntry({ customerId: sale.customerId, entryType: "credit_note", documentNumber: creditNoteNumber, journalEntryId: je.id, debit: 0, credit: againstBalance, notes: `POS return ${ret.returnNumber} vs ${sale.saleNumber}`, tx } as any);
        }
        const updated = await tx.posReturn.update({ where: { id: ret.id }, data: { status: "completed", creditNoteNumber, fbrCreditNoteNumber, journalEntryId: je.id }, include: { items: true } });
        return { return: updated, payout, againstBalance, refundMethod };
      });
      await posAudit(actor, `Received return ${ret.returnNumber}, credit note ${result.return.creditNoteNumber}, refund PKR ${result.payout} by ${result.refundMethod}`, `PosReturn:${ret.id}`);
      return NextResponse.json({ success: true, ...result });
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
      let session: any;
      try {
        session = await db.$transaction(async (tx: any) => {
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
        for (const [denom, count] of Object.entries(body.denominations)) {
          const d = Number(denom), c = Number(count);
          if (!Number.isFinite(d) || d <= 0 || !Number.isInteger(c) || c < 0) return err("Denomination counts must be whole numbers of 0 or more");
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
      if (!String(body.reference || "").trim()) return err("Bank deposit needs the deposit reference/slip number");
      const amount = r2(Number(body.amount ?? session.closingCash) || 0);
      if (amount <= 0) return err("Deposit amount must be above zero");
      // Deposit equals the counted Z cash (audit H9) — no arbitrary amounts.
      if (Math.abs(amount - (session.closingCash || 0)) > 0.01) return err(`Deposit PKR ${amount} must equal counted Z cash PKR ${session.closingCash}`, 409);
      const result = await db.$transaction(async (tx: any) => {
        const claim = await tx.posRegisterSession.updateMany({
          where: { id: session.id, status: "closed", depositStatus: { not: "deposited" } },
          data: { depositStatus: "deposited", depositAmount: amount, depositDate: body.depositDate ? new Date(body.depositDate) : new Date(), depositReference: String(body.reference).trim(), depositedBy: actor.name },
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
