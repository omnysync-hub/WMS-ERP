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
import { loadPosSettings, ensurePosAccounts, priceCart, docNumber, posAudit, tenderMapping, r2, PosSettings } from "@/lib/pos/posFlow";
import { pktDateString } from "@/lib/pktTime";

const db: any = prisma;
const err = (msg: string, status = 400, extra: any = {}) => NextResponse.json({ error: msg, ...extra }, { status });

async function accountFor(type: string, tx?: any) {
  return AccountMappingService.resolveAccount({ transactionType: type, prismaClient: tx || prisma } as any);
}
async function openSession() {
  return db.posRegisterSession.findFirst({ where: { status: "open" }, orderBy: { openedAt: "desc" } });
}
async function reservedQty(productId: string, excludeBookingId?: string) {
  const items = await db.posBookingItem.findMany({
    where: { productId, booking: { status: { in: ["reserved", "partially_sold"] }, ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}) } },
    select: { reservedQty: true, soldQty: true },
  });
  return items.reduce((s: number, i: any) => s + Math.max(0, i.reservedQty - i.soldQty), 0);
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
      const unitPrice = raw.unitPrice !== undefined && raw.unitPrice !== null && raw.unitPrice !== "" ? Number(raw.unitPrice) : Number(p.unitPrice);
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        throw new Error(`"${p.name}" has no selling price (PKR 0 items cannot be sold). Set it in Price List first.`);
      }
      lines.push({
        productId: p.id, description: p.name, quantity: qty, unitPrice: r2(unitPrice),
        discountAmount: r2(Math.max(0, Number(raw.discountAmount) || 0)),
        withInstallation: !!raw.withInstallation,
        installationCharge: r2(Math.max(0, Number(raw.installationCharge) || 0)),
        lineType: "product", minPrice: Number(p.minPrice) || 0, costPrice: Number(p.costPrice) || 0,
        isSerialized: !!p.isSerialized, forDirectSale: !!p.forDirectSale, unit: p.unit, sku: p.sku,
      });
    } else {
      const unitPrice = Number(raw.unitPrice);
      if (!String(raw.description || "").trim()) throw new Error("Service lines need a description");
      if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new Error("Service lines need a valid price");
      lines.push({
        productId: null, description: String(raw.description).trim(), quantity: qty, unitPrice: r2(unitPrice),
        discountAmount: r2(Math.max(0, Number(raw.discountAmount) || 0)),
        withInstallation: !!raw.withInstallation, installationCharge: r2(Math.max(0, Number(raw.installationCharge) || 0)),
        lineType: "service", minPrice: 0, costPrice: 0, isSerialized: false,
      });
    }
  }
  return lines;
}

function approvalNeeded(lines: any[], priced: any, settings: PosSettings) {
  const belowMin = lines.filter((l) => l.productId && l.minPrice > 0 && (l.unitPrice - (l.discountAmount || 0) / l.quantity) < l.minPrice - 0.001);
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

    if (action === "overview") {
      await ensurePosAccounts().catch(() => null);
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
      const daySales = await db.posSale.findMany({ where: { createdAt: { gte: new Date(`${today}T00:00:00+05:00`) } }, select: { totalAmount: true, discountAmount: true } });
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
      return NextResponse.json({
        success: true, settings, customers, serialCounts,
        products: products.map((p: any) => ({
          ...p, stockQuantity: ledger.get(p.id) ?? 0,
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
      return NextResponse.json({ success: true, serials: await db.posUnitSerial.findMany({ where, include: { product: { select: { name: true, sku: true } }, warranty: true }, orderBy: { createdAt: "desc" }, take: 200 }) });
    }
    if (action === "warranties") return NextResponse.json({ success: true, warranties: await db.posWarranty.findMany({ include: { serial: { include: { product: { select: { name: true, sku: true } } } }, claims: true }, orderBy: { endDate: "asc" }, take: 200 }) });
    if (action === "warranty_lookup") {
      const q = (sp.get("q") || "").trim();
      if (!q) return err("Enter an indoor or outdoor serial number");
      const serial = await db.posUnitSerial.findFirst({
        where: { OR: [{ indoorSerial: { equals: q, mode: "insensitive" } }, { outdoorSerial: { equals: q, mode: "insensitive" } }] },
        include: { product: { select: { name: true, sku: true } }, warranty: { include: { claims: true } } },
      });
      if (!serial) return NextResponse.json({ success: true, found: false });
      const inWarranty = serial.warranty && serial.warranty.status === "active" && new Date(serial.warranty.endDate) >= new Date();
      return NextResponse.json({ success: true, found: true, serial, inWarranty: !!inWarranty });
    }
    if (action === "returns") return NextResponse.json({ success: true, returns: await db.posReturn.findMany({ include: { items: true }, orderBy: { createdAt: "desc" }, take: 100 }) });
    if (action === "approvals") return NextResponse.json({ success: true, approvals: await db.posApproval.findMany({ orderBy: { createdAt: "desc" }, take: 100 }) });

    if (action === "recoveries") {
      const sales = await db.posSale.findMany({ where: { balanceDue: { gt: 0 } }, orderBy: { dueDate: "asc" }, take: 500 });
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
      return NextResponse.json({ success: true, rows, bySalesman: Object.values(bySalesman) });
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
      const installPending = sales.filter((s: any) => s.items.some((i: any) => i.withInstallation) && s.deliveryStatus !== "delivered");
      return NextResponse.json({
        success: true, from, to,
        dailyByBranch: sumBy(sales, (s: any) => `${pktDateString(new Date(s.createdAt))} · ${s.branch || "Counter"}`, (s: any) => s.totalAmount),
        bySalesman: sumBy(sales, (s: any) => s.salesmanName || "Unassigned", (s: any) => s.totalAmount),
        byPaymentMethod: sumBy(payments.filter((p: any) => ["sale", "advance", "recovery"].includes(p.kind) && p.method !== "advance"), (p: any) => p.method, (p: any) => p.amount),
        discounts: sales.filter((s: any) => s.discountAmount > 0).map((s: any) => ({ saleNumber: s.saleNumber, customer: s.customerName, salesman: s.salesmanName, discount: s.discountAmount, total: s.totalAmount, date: s.createdAt })),
        unitsByModel: sumBy(sales.flatMap((s: any) => s.items.filter((i: any) => i.productId)), (i: any) => i.product?.name || i.description || "Item", (i: any) => i.quantity),
        sales, payments, returns, sessions, bookings, serials, warranties, installPending,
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
};

export async function POST(req: NextRequest) {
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
    await ensurePosAccounts().catch(() => null);
    const isTest = !!body.isTestData;

    if (action === "save_settings") {
      const next = { ...settings, ...(body.settings || {}) };
      await db.appSetting.upsert({ where: { key: "pos_settings" }, create: { key: "pos_settings", value: next, updatedBy: actor.name }, update: { value: next, updatedBy: actor.name } });
      await posAudit(actor, "Updated POS AC Hub settings", "AppSetting:pos_settings", next);
      return NextResponse.json({ success: true, settings: next });
    }

    if (action === "upsert_customer") {
      const creditTouched = body.creditApproved !== undefined || body.creditLimit !== undefined || body.creditTermsDays !== undefined;
      if (creditTouched && !actorHasPermission(actor, "pos.price_list")) {
        return err("Credit approval and limits are set by Head of Accounts (pos.price_list)", 403);
      }
      const data: any = {
        name: String(body.name || "").trim(), phone: String(body.phone || "").trim(),
        addressText: String(body.addressText || "").trim() || "—",
        email: body.email || null, cnic: body.cnic || null, ntnNumber: body.ntnNumber || null, strnNumber: body.strnNumber || null,
        taxInclusive: !!body.taxInclusive, salesmanName: body.salesmanName || null,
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
      for (const f of ["unitPrice", "minPrice", "costPrice"]) if (body[f] !== undefined) data[f] = r2(Math.max(0, Number(body[f]) || 0));
      if (body.category !== undefined) data.category = body.category || null;
      if (body.isSerialized !== undefined) data.isSerialized = !!body.isSerialized;
      if (body.warrantyMonths !== undefined) data.warrantyMonths = Math.max(0, parseInt(body.warrantyMonths) || 0);
      if (data.minPrice !== undefined && data.unitPrice !== undefined && data.minPrice > data.unitPrice && data.unitPrice > 0) return err("Minimum price cannot be above sale price");
      const product = await db.product.update({ where: { id: p.id }, data });
      await posAudit(actor, `Price list: ${p.name} sale ${product.unitPrice} min ${product.minPrice} cost ${product.costPrice}`, `Product:${p.id}`, data);
      return NextResponse.json({ success: true, product });
    }

    if (action === "print_log") {
      await posAudit(actor, `Printed ${body.document || "document"} ${body.number || ""}`, `${body.document || "PosDocument"}:${body.refId || body.number || ""}`);
      return NextResponse.json({ success: true });
    }

    if (action === "create_quotation") {
      const customer = await db.customer.findUnique({ where: { id: String(body.customerId || "") } });
      if (!customer) return err("Select a customer for the quotation");
      const lines = await buildLines(body.items);
      const taxInclusive = body.taxInclusive !== undefined ? !!body.taxInclusive : !!customer.taxInclusive;
      const priced = priceCart(lines, settings, { taxInclusive, orderDiscountPercent: Number(body.orderDiscountPercent) || 0 });
      const need = approvalNeeded(lines, priced, settings);
      const canSelfApprove = actorHasPermission(actor, "pos.approve") && !need.discountOverManager;
      const needsApproval = (need.discountOverLimit || need.belowMin.length > 0) && !canSelfApprove;
      const quotation = await db.posQuotation.create({
        data: {
          quotationNumber: docNumber("QTN"), customerId: customer.id, customerName: customer.name,
          salesmanId: actor.id, salesmanName: body.salesmanName || actor.name, branch: body.branch || settings.locations[0],
          status: needsApproval ? "pending_approval" : "approved",
          subtotal: priced.goodsGross, discountAmount: priced.discountAmount, discountPercent: priced.discountPercent,
          taxAmount: customer.taxExempt ? 0 : priced.taxAmount, taxInclusive, installationTotal: priced.installationTotal,
          totalAmount: customer.taxExempt ? r2(priced.total - priced.taxAmount) : priced.total,
          validUntil: body.validUntil ? new Date(body.validUntil) : null, notes: body.notes || null, isTestData: isTest,
          approvedBy: needsApproval ? null : actor.name, approvedAt: needsApproval ? null : new Date(),
          items: { create: lines.map((l: any) => ({ productId: l.productId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, discountAmount: l.discountAmount, withInstallation: l.withInstallation, installationCharge: l.installationCharge, lineType: l.lineType })) },
        },
        include: { items: true },
      });
      if (needsApproval) {
        await db.posApproval.create({ data: { type: need.belowMin.length ? "below_min" : "discount", refType: "quotation", refId: quotation.id, refNumber: quotation.quotationNumber, requestedBy: actor.name, amount: priced.discountAmount, percent: priced.discountPercent, reason: need.belowMin.length ? `Below minimum price: ${need.belowMin.join(", ")}` : `Discount ${priced.discountPercent}% above salesman limit ${settings.salesmanDiscountLimitPercent}%` } });
      }
      await posAudit(actor, `Created quotation ${quotation.quotationNumber} PKR ${quotation.totalAmount} (${quotation.status})`, `PosQuotation:${quotation.id}`);
      return NextResponse.json({ success: true, quotation, needsApproval });
    }

    if (action === "request_approval") {
      const approval = await db.posApproval.create({
        data: { type: String(body.type || "discount"), refType: String(body.refType || "sale_draft"), refId: String(body.refId || docNumber("DRAFT")), refNumber: body.refNumber || null, requestedBy: actor.name, amount: r2(Number(body.amount) || 0), percent: r2(Number(body.percent) || 0), reason: body.reason || null },
      });
      await posAudit(actor, `Requested POS ${approval.type} approval ${approval.refNumber || ""}`, `PosApproval:${approval.id}`);
      return NextResponse.json({ success: true, approval });
    }

    if (action === "decide_approval") {
      const approval = await db.posApproval.findUnique({ where: { id: String(body.approvalId || "") } });
      if (!approval) return err("Approval not found", 404);
      if (approval.status !== "pending") return err("Approval already decided");
      const approve = !!body.approve;
      const updated = await db.posApproval.update({ where: { id: approval.id }, data: { status: approve ? "approved" : "rejected", decidedBy: actor.name, decidedAt: new Date(), decisionNote: body.note || null } });
      // Side effects per ref type
      if (approval.refType === "quotation") {
        await db.posQuotation.update({ where: { id: approval.refId }, data: { status: approve ? "approved" : "rejected", approvedBy: approve ? actor.name : null, approvedAt: approve ? new Date() : null } }).catch(() => null);
      }
      if (approval.refType === "return") {
        await db.posReturn.update({ where: { id: approval.refId }, data: { status: approve ? "approved" : "rejected", approvedBy: approve ? actor.name : null, approvedAt: approve ? new Date() : null } }).catch(() => null);
      }
      if (approval.refType === "register_session") {
        const session = await db.posRegisterSession.findUnique({ where: { id: approval.refId } });
        if (session && approve && session.discrepancy) {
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
          await db.posRegisterSession.update({ where: { id: session.id }, data: { varianceStatus: "approved", varianceApprovedBy: actor.name, varianceApprovedAt: new Date() } });
        } else if (session) {
          await db.posRegisterSession.update({ where: { id: session.id }, data: { varianceStatus: "rejected" } });
        }
      }
      await posAudit(actor, `${approve ? "Approved" : "Rejected"} POS ${approval.type} ${approval.refNumber || approval.refId}`, `PosApproval:${approval.id}`);
      return NextResponse.json({ success: true, approval: updated });
    }

    if (action === "create_booking") {
      const customer = await db.customer.findUnique({ where: { id: String(body.customerId || "") } });
      if (!customer) return err("Select a customer for the booking");
      let rawItems = body.items;
      let quotation: any = null;
      if (body.quotationId) {
        quotation = await db.posQuotation.findUnique({ where: { id: String(body.quotationId) }, include: { items: true } });
        if (!quotation) return err("Quotation not found", 404);
        if (quotation.status !== "approved") return err(`Quotation is ${quotation.status}; Manager approval is required before booking`);
        if (!rawItems?.length) rawItems = quotation.items.map((i: any) => ({ productId: i.productId, description: i.description, quantity: i.quantity, unitPrice: i.unitPrice, discountAmount: i.discountAmount, withInstallation: i.withInstallation, installationCharge: i.installationCharge }));
      }
      const lines = await buildLines(rawItems);
      const taxInclusive = body.taxInclusive !== undefined ? !!body.taxInclusive : !!customer.taxInclusive;
      const priced = priceCart(lines, settings, { taxInclusive, orderDiscountPercent: body.orderDiscountPercent !== undefined ? Number(body.orderDiscountPercent) || 0 : quotation?.discountPercent || 0 });
      const need = approvalNeeded(lines, priced, settings);
      if ((need.discountOverLimit || need.belowMin.length) && !quotation && !actorHasPermission(actor, "pos.approve")) {
        return err("Discount/below-minimum price needs Manager approval first (raise a quotation)", 409, { needsApproval: true, ...need });
      }
      // Reserve only what is available (ledger - already reserved) or flag shortfall
      for (const l of lines.filter((x: any) => x.productId)) {
        const bal = await InventoryService.ledgerBalance(prisma, l.productId);
        const res = await reservedQty(l.productId);
        if (bal - res < l.quantity - 1e-9 && !body.allowShortfall) {
          return err(`Only ${r2(bal - res)} available to reserve for "${l.description}" (stock ${bal}, reserved ${res}). Booking reserves only available stock or an open PO — tick allow shortfall only against an open purchase order.`, 409);
        }
      }
      const advances: any[] = Array.isArray(body.advances) ? body.advances.filter((a: any) => Number(a.amount) > 0) : [];
      const advanceTotal = r2(advances.reduce((s, a) => s + Number(a.amount), 0));
      if (advanceTotal > priced.total + 0.01) return err("Advance cannot exceed booking total");
      const session = await openSession();
      if (advances.length && settings.requireOpenRegister && !session) return err("No open register shift — Cashier must open the shift before taking an advance", 409);

      const booking = await db.$transaction(async (tx: any) => {
        const created = await tx.posBooking.create({
          data: {
            bookingNumber: docNumber("BKG"), quotationId: quotation?.id || null, customerId: customer.id, customerName: customer.name,
            salesmanId: actor.id, salesmanName: body.salesmanName || quotation?.salesmanName || actor.name,
            branch: body.branch || settings.locations[0], status: "reserved",
            subtotal: priced.goodsGross, discountAmount: priced.discountAmount, taxAmount: customer.taxExempt ? 0 : priced.taxAmount,
            taxInclusive, installationTotal: priced.installationTotal,
            totalAmount: customer.taxExempt ? r2(priced.total - priced.taxAmount) : priced.total,
            advancePaid: advanceTotal, deliveryDate: body.deliveryDate ? new Date(body.deliveryDate) : null,
            notes: body.notes || null, isTestData: isTest,
            items: { create: lines.map((l: any) => ({ productId: l.productId, description: l.description, quantity: l.quantity, reservedQty: l.productId ? l.quantity : 0, unitPrice: l.unitPrice, discountAmount: l.discountAmount, withInstallation: l.withInstallation, installationCharge: l.installationCharge, lineType: l.lineType })) },
          },
          include: { items: true },
        });
        // Reserve serialized units (available -> reserved) at the branch
        for (const l of lines.filter((x: any) => x.productId && x.isSerialized)) {
          const serials = await tx.posUnitSerial.findMany({ where: { productId: l.productId, status: "available" }, take: Math.floor(l.quantity), orderBy: { receivedAt: "asc" } });
          for (const s of serials) await tx.posUnitSerial.update({ where: { id: s.id }, data: { status: "reserved", bookingId: created.id, reservedAt: new Date(), customerId: customer.id, customerName: customer.name } });
        }
        if (advances.length) {
          const advAccount = await accountFor("pos_customer_advances", tx);
          const linesJ: any[] = [];
          for (const a of advances) {
            const acc = await accountFor(tenderMapping(String(a.method || "cash")), tx);
            linesJ.push({ accountId: acc.id, debit: r2(Number(a.amount)), credit: 0 });
          }
          linesJ.push({ accountId: advAccount.id, debit: 0, credit: advanceTotal, partyType: "customer", partyId: customer.id });
          const je = await AccountsPostingService.post({ memo: `Booking advance ${created.bookingNumber} — ${customer.name}`, refType: "pos_booking_advance", refId: created.id, postedBy: actor.name, lines: linesJ, tx });
          for (const a of advances) {
            await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), bookingId: created.id, sessionId: session?.id || null, customerId: customer.id, customerName: customer.name, salesmanName: created.salesmanName, branch: created.branch, kind: "advance", method: String(a.method || "cash"), amount: r2(Number(a.amount)), reference: a.reference || null, bankName: a.bankName || null, chequeDate: a.chequeDate ? new Date(a.chequeDate) : null, status: a.method === "cheque" ? "pending_clearance" : "received", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
          }
          if (session) {
            const cashAdv = r2(advances.filter((a) => a.method === "cash").reduce((s, a) => s + Number(a.amount), 0));
            await tx.posRegisterSession.update({ where: { id: session.id }, data: { cashInTotal: { increment: cashAdv } } });
          }
        }
        if (quotation) await tx.posQuotation.update({ where: { id: quotation.id }, data: { status: "converted" } });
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
      await db.$transaction(async (tx: any) => {
        await tx.posUnitSerial.updateMany({ where: { bookingId: booking.id, status: "reserved" }, data: { status: "available", bookingId: null, customerId: null, customerName: null } });
        if (refundable > 0) {
          const advAccount = await accountFor("pos_customer_advances", tx);
          const firstMethod = booking.payments.find((p: any) => p.kind === "advance")?.method || "cash";
          const refundAcc = await accountFor(tenderMapping(firstMethod), tx);
          await AccountsPostingService.post({ memo: `Booking cancel advance refund ${booking.bookingNumber} (original method ${firstMethod})`, refType: "pos_booking_refund", refId: booking.id, postedBy: actor.name, lines: [{ accountId: advAccount.id, debit: refundable, credit: 0, partyType: "customer", partyId: booking.customerId }, { accountId: refundAcc.id, debit: 0, credit: refundable }], tx });
        }
        await tx.posBooking.update({ where: { id: booking.id }, data: { status: "cancelled" } });
      });
      await posAudit(actor, `Cancelled booking ${booking.bookingNumber}, advance refunded PKR ${refundable}`, `PosBooking:${booking.id}`);
      return NextResponse.json({ success: true });
    }

    if (action === "create_sale") {
      const session = await openSession();
      if (settings.requireOpenRegister && !session) return err("No sale on a closed register — Cashier must open the shift with float first", 409);
      let booking: any = null;
      let rawItems = body.items;
      if (body.bookingId) {
        booking = await db.posBooking.findUnique({ where: { id: String(body.bookingId) }, include: { items: true } });
        if (!booking) return err("Booking not found", 404);
        if (!["reserved", "partially_sold"].includes(booking.status)) return err(`Booking is ${booking.status}`);
        if (!rawItems?.length) rawItems = booking.items.filter((i: any) => i.quantity > i.soldQty).map((i: any) => ({ productId: i.productId, description: i.description, quantity: i.quantity - i.soldQty, unitPrice: i.unitPrice, discountAmount: i.discountAmount, withInstallation: i.withInstallation, installationCharge: i.installationCharge }));
      }
      const customer = body.customerId ? await db.customer.findUnique({ where: { id: String(body.customerId) } }) : null;
      if (body.customerId && !customer) return err("Customer not found", 404);
      const lines = await buildLines(rawItems);
      const taxInclusive = body.taxInclusive !== undefined ? !!body.taxInclusive : !!(customer?.taxInclusive ?? settings.taxInclusiveDefault);
      let orderDiscountPercent = Number(body.orderDiscountPercent) || 0;
      if (booking && body.orderDiscountPercent === undefined && booking.subtotal > 0) {
        const lineDisc = lines.reduce((sum: number, l: any) => sum + (l.discountAmount || 0), 0);
        const gross = lines.reduce((sum: number, l: any) => sum + l.quantity * l.unitPrice, 0);
        const bookingOrderDisc = Math.max(0, booking.discountAmount - lineDisc);
        orderDiscountPercent = gross - lineDisc > 0 ? (bookingOrderDisc / (gross - lineDisc)) * 100 : 0;
      }
      const priced = priceCart(lines, settings, { taxInclusive, orderDiscountPercent });
      const taxExempt = !!customer?.taxExempt;
      const total = taxExempt ? r2(priced.total - priced.taxAmount) : priced.total;
      const goodsTax = taxExempt ? 0 : priced.goodsTax;
      const praTax = taxExempt ? 0 : priced.praTax;

      // Discount / below-minimum approval gate
      const need = approvalNeeded(lines, priced, settings);
      let approval: any = null;
      if (body.approvalId) approval = await db.posApproval.findUnique({ where: { id: String(body.approvalId) } });
      const managerOverride = !!body.managerOverride && actorHasPermission(actor, "pos.approve");
      if ((need.discountOverLimit || need.belowMin.length) && !managerOverride && approval?.status !== "approved" && !booking) {
        return err(`Manager approval required: ${need.belowMin.length ? `below minimum price (${need.belowMin.join(", ")})` : `discount ${priced.discountPercent}% above salesman limit ${settings.salesmanDiscountLimitPercent}%`}. Request approval, then sell with the approved request.`, 409, { needsApproval: true, ...need, discountPercent: priced.discountPercent });
      }

      // Payments: split across cash/card/bank/cheque + booking advance + credit balance
      const payments: any[] = Array.isArray(body.payments) ? body.payments.filter((p: any) => Number(p.amount) > 0) : [];
      for (const p of payments) if (!["cash", "card", "bank", "cheque"].includes(String(p.method))) return err(`Unsupported payment method ${p.method}`);
      const paidNow = r2(payments.reduce((s, p) => s + Number(p.amount), 0));
      const advanceAvailable = booking ? r2(booking.advancePaid - booking.advanceAdjusted) : 0;
      const advanceUsed = r2(Math.min(Number(body.advanceUsed ?? advanceAvailable) || 0, advanceAvailable, total));
      const balanceDue = r2(total - paidNow - advanceUsed);
      if (balanceDue < -0.01) return err("Payments exceed the invoice total");
      if (balanceDue > 0.01) {
        if (!customer) return err("Credit/balance sale needs a registered customer");
        const outstanding = await db.posSale.aggregate({ where: { customerId: customer.id, balanceDue: { gt: 0 } }, _sum: { balanceDue: true } });
        const exposure = r2((outstanding._sum.balanceDue || 0) + balanceDue);
        const creditOk = customer.creditApproved && customer.creditLimit > 0 && exposure <= customer.creditLimit + 0.01;
        const overdue = settings.blockOverdueCredit ? await db.posSale.count({ where: { customerId: customer.id, balanceDue: { gt: 0 }, dueDate: { lt: new Date(Date.now() - settings.overdueBlockDays * 86400000) } } }) : 0;
        if ((!creditOk || overdue > 0) && !managerOverride && approval?.status !== "approved") {
          return err(!customer.creditApproved ? "Customer is not an approved credit customer — Manager approval required for credit sale"
            : overdue > 0 ? "Customer has overdue credit invoices — blocked until paid or Manager approves"
            : `Credit exposure PKR ${exposure} exceeds limit PKR ${customer.creditLimit} — Manager approval required`, 409, { needsApproval: true, type: "credit" });
        }
      }
      // Stock availability: ledger minus other bookings' reservations (no negative stock)
      for (const l of lines.filter((x: any) => x.productId)) {
        const bal = await InventoryService.ledgerBalance(prisma, l.productId);
        const res = await reservedQty(l.productId, booking?.id);
        if (bal - res < l.quantity - 1e-9) return err(`Insufficient available stock for "${l.description}": available ${r2(bal - res)} (stock ${bal}, reserved for bookings ${res})`, 409);
      }
      const termsDays = customer?.creditTermsDays || settings.defaultCreditTermsDays;
      const fbrInvoiceNumber = body.fbrInvoiceNumber ? String(body.fbrInvoiceNumber) : settings.fbrMode === "manual" ? null : docNumber(settings.fbrPrefix || "FBR");

      const sale = await db.$transaction(async (tx: any) => {
        // Claim stock (ledger truth, row-locked) + stock ledger out
        for (const l of [...lines].filter((x: any) => x.productId).sort((a: any, b: any) => a.productId.localeCompare(b.productId))) {
          await InventoryService.claimStockOut(tx, l.productId, l.quantity, `POS AC Hub sale '${l.description}'`);
        }
        const created = await tx.posSale.create({
          data: {
            saleNumber: docNumber("INV"), totalAmount: total, subtotal: priced.goodsGross,
            discountAmount: priced.discountAmount, taxAmount: r2(goodsTax + praTax),
            amountTendered: paidNow, changeGiven: 0,
            paymentMethod: balanceDue > 0.01 && paidNow === 0 && advanceUsed === 0 ? "credit" : payments.length > 1 ? "split" : payments[0]?.method || (advanceUsed > 0 ? "advance" : "credit"),
            customerName: customer?.name || body.customerName || "Walk-in Customer",
            customerPhone: customer?.phone || body.customerPhone || null, customerId: customer?.id || null,
            cashierName: actor.name, salesmanId: actor.id, salesmanName: body.salesmanName || booking?.salesmanName || customer?.salesmanName || actor.name,
            branch: body.branch || booking?.branch || settings.locations[0],
            bookingId: booking?.id || null, quotationId: booking?.quotationId || body.quotationId || null,
            fbrInvoiceNumber, fbrStatus: body.fbrInvoiceNumber ? "manual" : settings.fbrMode === "integration" ? "pending_integration" : "local",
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
        for (const l of lines.filter((x: any) => x.productId)) {
          await tx.stockLedger.create({ data: { productId: l.productId, qty: l.quantity, direction: "out", refType: "pos_sale", refId: created.id, notes: `POS AC Hub invoice ${created.saleNumber}` } });
        }
        // Serials: booking-reserved first, then available -> sold
        for (const l of lines.filter((x: any) => x.productId && x.isSerialized)) {
          const reservedSerials = booking ? await tx.posUnitSerial.findMany({ where: { productId: l.productId, bookingId: booking.id, status: "reserved" }, take: Math.floor(l.quantity) }) : [];
          let assigned = reservedSerials;
          if (assigned.length < Math.floor(l.quantity)) {
            const extra = await tx.posUnitSerial.findMany({ where: { productId: l.productId, status: "available" }, take: Math.floor(l.quantity) - assigned.length, orderBy: { receivedAt: "asc" } });
            assigned = [...assigned, ...extra];
          }
          for (const s of assigned) await tx.posUnitSerial.update({ where: { id: s.id }, data: { status: "sold", saleId: created.id, soldAt: new Date(), customerId: customer?.id || null, customerName: created.customerName } });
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
        const goodsRevenueExTax = taxInclusive ? r2(priced.goodsNet - goodsTax) : priced.goodsNet;
        const installRevenueExTax = taxInclusive ? r2(priced.installationTotal - praTax) : priced.installationTotal;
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
        // Merge same-account lines so the posting engine sees one line per account/party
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
        // COGS now for counter lines; serialized/installation/booking lines post on delivery (PDF table)
        const counterLines = lines.filter((l: any) => l.productId && !l.isSerialized && !l.withInstallation && !booking);
        const cogsNow = r2(counterLines.reduce((s: number, l: any) => s + l.costPrice * l.quantity, 0));
        if (cogsNow > 0) {
          const cogsAcc = await accountFor("pos_cogs_expense", tx);
          const byStock = new Map<string, number>();
          for (const l of counterLines) {
            const acc = await InventoryService.stockAccountFor(tx, l, "inventory_cogs_asset");
            byStock.set(acc.id, r2((byStock.get(acc.id) || 0) + l.costPrice * l.quantity));
          }
          await AccountsPostingService.post({ memo: `POS COGS (counter) ${created.saleNumber}`, refType: "inventory_cogs", refId: created.id, postedBy: actor.name, lines: [{ accountId: cogsAcc.id, debit: cogsNow, credit: 0 }, ...[...byStock.entries()].filter(([, v]) => v > 0).map(([accountId, v]) => ({ accountId, debit: 0, credit: v }))], tx });
        }
        if (booking) {
          for (const item of booking.items) {
            const sold = lines.filter((l: any) => l.productId === item.productId && l.description === item.description).reduce((s: number, l: any) => s + l.quantity, 0);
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
        if (approval?.status === "approved") await tx.posApproval.update({ where: { id: approval.id }, data: { refId: created.id, refNumber: created.saleNumber } });
        return created;
      });
      await posAudit(actor, `POS AC Hub sale ${sale.saleNumber} PKR ${total} FBR ${fbrInvoiceNumber || "manual pending"} paid ${paidNow} advance ${advanceUsed} credit ${Math.max(0, balanceDue)}`, `PosSale:${sale.id}`);
      return NextResponse.json({ success: true, sale, priced: { ...priced, total, goodsTax, praTax } });
    }

    if (action === "record_recovery") {
      const sale = await db.posSale.findUnique({ where: { id: String(body.saleId || "") } });
      if (!sale) return err("Invoice not found", 404);
      const amount = r2(Number(body.amount) || 0);
      const wht = r2(Math.max(0, Number(body.whtAmount) || 0));
      if (amount <= 0) return err("Recovery amount must be above zero");
      if (amount + wht > sale.balanceDue + 0.01) return err(`Recovery exceeds balance due PKR ${sale.balanceDue}`);
      const method = String(body.method || "cash");
      const session = await openSession();
      if (method === "cash" && settings.requireOpenRegister && !session) return err("Cash recovery needs an open register shift", 409);
      const result = await db.$transaction(async (tx: any) => {
        const tenderAcc = await accountFor(tenderMapping(method), tx);
        const arAcc = await accountFor("pos_sale_receivable", tx);
        const jLines: any[] = [{ accountId: tenderAcc.id, debit: amount, credit: 0 }];
        if (wht > 0) { const whtAcc = await accountFor("wht_receivable", tx); jLines.push({ accountId: whtAcc.id, debit: wht, credit: 0 }); }
        jLines.push({ accountId: arAcc.id, debit: 0, credit: r2(amount + wht), partyType: "customer", partyId: sale.customerId });
        const je = await AccountsPostingService.post({ memo: `Recovery against ${sale.saleNumber} — ${sale.customerName} (${method})`, refType: "pos_recovery", refId: sale.id, postedBy: actor.name, lines: jLines, tx });
        const payment = await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), saleId: sale.id, sessionId: session?.id || null, customerId: sale.customerId, customerName: sale.customerName, salesmanName: sale.salesmanName, branch: sale.branch, kind: "recovery", method, amount, whtAmount: wht, reference: body.reference || null, bankName: body.bankName || null, chequeDate: body.chequeDate ? new Date(body.chequeDate) : null, status: method === "cheque" ? "pending_clearance" : "received", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
        const updated = await tx.posSale.update({ where: { id: sale.id }, data: { amountPaid: { increment: r2(amount + wht) }, balanceDue: { decrement: r2(amount + wht) } } });
        if (sale.customerId) await SubLedgerService.recordCustomerEntry({ customerId: sale.customerId, entryType: "receipt", documentNumber: payment.paymentNumber, journalEntryId: je.id, debit: 0, credit: r2(amount + wht), notes: `POS recovery ${sale.saleNumber}`, tx } as any);
        if (session && method === "cash") await tx.posRegisterSession.update({ where: { id: session.id }, data: { cashInTotal: { increment: amount } } });
        return { payment, sale: updated };
      });
      await posAudit(actor, `Recovery PKR ${amount} against ${sale.saleNumber} (${method})`, `PosSale:${sale.id}`);
      return NextResponse.json({ success: true, ...result });
    }

    if (action === "card_settlement") {
      const gross = r2(Number(body.grossAmount) || 0);
      const charges = r2(Math.max(0, Number(body.charges) || 0));
      if (gross <= 0 || charges >= gross) return err("Enter gross card amount and charges below it");
      const bank = await accountFor("pos_sale_bank");
      const clearing = await accountFor("pos_card_clearing");
      const chargesAcc = await accountFor("pos_card_charges");
      const je = await AccountsPostingService.post({
        memo: `Card settlement ${body.reference || ""}`.trim(), refType: "pos_card_settlement", refId: body.reference || null, postedBy: actor.name,
        lines: [
          { accountId: bank.id, debit: r2(gross - charges), credit: 0 },
          ...(charges > 0 ? [{ accountId: chargesAcc.id, debit: charges, credit: 0 }] : []),
          { accountId: clearing.id, debit: 0, credit: gross },
        ],
      });
      await posAudit(actor, `Card settlement gross PKR ${gross} charges PKR ${charges}`, `JournalEntry:${je.id}`);
      return NextResponse.json({ success: true, journalEntryId: je.id });
    }

    if (action === "register_serials") {
      const product = await db.product.findUnique({ where: { id: String(body.productId || "") } });
      if (!product) return err("Select the AC model/product", 404);
      const pairs: any[] = Array.isArray(body.pairs) ? body.pairs : [];
      if (!pairs.length) return err("Enter at least one indoor + outdoor serial pair");
      const created: any[] = [];
      for (const pair of pairs) {
        const indoor = String(pair.indoorSerial || "").trim();
        const outdoor = String(pair.outdoorSerial || "").trim();
        if (!indoor || !outdoor) return err("Every unit needs BOTH indoor and outdoor serials (pair = one unit)");
        const dup = await db.posUnitSerial.findFirst({ where: { OR: [{ indoorSerial: indoor }, { outdoorSerial: outdoor }] } });
        if (dup) return err(`Serial already registered: ${indoor} / ${outdoor}`, 409);
        created.push(await db.posUnitSerial.create({
          data: { productId: product.id, indoorSerial: indoor, outdoorSerial: outdoor, status: "available", location: body.location || settings.locations[0], grnId: body.grnId || null, grnItemId: body.grnItemId || null, costPrice: r2(Number(body.costPrice ?? product.costPrice) || 0), notes: body.notes || null, isTestData: isTest },
        }));
      }
      if (body.addToStock) {
        // Opening serials not yet in stock: ledger in + counter. GL: Dr stock
        // Cr GR/IR clearing when tied to a GRN, else opening balance equity.
        await db.$transaction(async (tx: any) => {
          await tx.product.update({ where: { id: product.id }, data: { stockQuantity: { increment: created.length }, isSerialized: true } });
          await tx.stockLedger.create({ data: { productId: product.id, qty: created.length, direction: "in", refType: body.grnId ? "grn" : "pos_opening_serials", refId: body.grnId || created[0].id, notes: `Serial units registered: ${created.map((c) => `${c.indoorSerial}/${c.outdoorSerial}`).join(", ")}` } });
          const cost = r2(created.reduce((s, c) => s + c.costPrice, 0));
          if (cost > 0) {
            const stockAcc = await InventoryService.stockAccountFor(tx, product, "inventory_cogs_asset");
            const creditAcc = await accountFor(body.grnId ? "grn_receipt_clearing" : "opening_balance_equity", tx);
            await AccountsPostingService.post({ memo: `Opening/GRN serial stock ${product.name} x${created.length}`, refType: "pos_serial_stock_in", refId: created[0].id, postedBy: actor.name, lines: [{ accountId: stockAcc.id, debit: cost, credit: 0 }, { accountId: creditAcc.id, debit: 0, credit: cost }], tx });
          }
        });
      } else if (!product.isSerialized) {
        await db.product.update({ where: { id: product.id }, data: { isSerialized: true } });
      }
      await posAudit(actor, `Registered ${created.length} serial unit(s) for ${product.name} at ${body.location || settings.locations[0]}${body.grnId ? ` against GRN ${body.grnId}` : ""}`, `Product:${product.id}`);
      return NextResponse.json({ success: true, serials: created });
    }

    if (action === "transfer_serial") {
      const serial = await db.posUnitSerial.findUnique({ where: { id: String(body.serialId || "") } });
      if (!serial) return err("Serial not found", 404);
      if (!["available", "reserved"].includes(serial.status)) return err(`Unit is ${serial.status}; only available/reserved units transfer between locations`);
      const updated = await db.posUnitSerial.update({ where: { id: serial.id }, data: { location: String(body.toLocation || serial.location) } });
      await posAudit(actor, `Transferred unit ${serial.indoorSerial}/${serial.outdoorSerial} ${serial.location} -> ${updated.location} (transfer, not sale)`, `PosUnitSerial:${serial.id}`);
      return NextResponse.json({ success: true, serial: updated });
    }

    if (action === "create_delivery") {
      const sale = await db.posSale.findUnique({ where: { id: String(body.saleId || "") }, include: { items: { include: { product: true } }, deliveryNotes: { include: { items: true } } } });
      if (!sale) return err("Invoice not found", 404);
      if (sale.status === "refunded") return err("Invoice was refunded");
      const deliveredQty = new Map<string, number>();
      for (const d of sale.deliveryNotes) for (const i of d.items) if (i.saleItemId) deliveredQty.set(i.saleItemId, (deliveredQty.get(i.saleItemId) || 0) + i.quantity);
      const rawItems: any[] = Array.isArray(body.items) && body.items.length ? body.items
        : sale.items.filter((i: any) => i.productId).map((i: any) => ({ saleItemId: i.id, quantity: i.quantity - (deliveredQty.get(i.id) || 0) })).filter((i: any) => i.quantity > 0);
      if (!rawItems.length) return err("Nothing left to deliver on this invoice");

      const result = await db.$transaction(async (tx: any) => {
        const delivery = await tx.posDeliveryNote.create({
          data: {
            deliveryNumber: docNumber("DLV"), gatePassNumber: docNumber("GP"), saleId: sale.id,
            customerId: sale.customerId, customerName: sale.customerName, branch: body.branch || sale.branch,
            status: "delivered", driverName: body.driverName || null, vehicleNumber: body.vehicleNumber || null,
            signatureName: body.signatureName || null, signedAt: body.signatureName ? new Date() : null,
            deliveredBy: actor.name, notes: body.notes || null, isTestData: isTest,
          },
        });
        let cogsTotal = 0;
        const cogsByStock = new Map<string, number>();
        const installLines: any[] = [];
        for (const raw of rawItems) {
          const item = sale.items.find((i: any) => i.id === raw.saleItemId);
          if (!item) throw new Error("Delivery line does not belong to this invoice");
          const qty = Number(raw.quantity);
          const remaining = item.quantity - (deliveredQty.get(item.id) || 0);
          if (!Number.isFinite(qty) || qty <= 0 || qty > remaining + 1e-9) throw new Error(`Delivery quantity for "${item.description}" exceeds remaining ${remaining}`);
          // Resolve serials: explicit pairs/ids, else serials already sold on this invoice
          let serials: any[] = [];
          const pairs: any[] = Array.isArray(raw.serialPairs) ? raw.serialPairs.filter((p: any) => p.indoorSerial || p.outdoorSerial) : [];
          if (pairs.length) {
            for (const pair of pairs) {
              const s = await tx.posUnitSerial.findFirst({ where: { OR: [{ indoorSerial: String(pair.indoorSerial || "") }, { outdoorSerial: String(pair.outdoorSerial || "") }] } });
              if (!s) throw new Error(`Serial not registered: ${pair.indoorSerial || ""}/${pair.outdoorSerial || ""} — register at GRN first, no unit leaves without serials`);
              if (s.productId !== item.productId) throw new Error(`Serial ${s.indoorSerial} belongs to a different model`);
              if (!["sold", "reserved", "available"].includes(s.status)) throw new Error(`Unit ${s.indoorSerial} is ${s.status}, cannot deliver`);
              if (s.saleId && s.saleId !== sale.id) throw new Error(`Unit ${s.indoorSerial} was sold on another invoice`);
              serials.push(s);
            }
          } else if (item.product?.isSerialized) {
            serials = await tx.posUnitSerial.findMany({ where: { saleId: sale.id, productId: item.productId, status: "sold" }, take: Math.floor(qty) });
            if (serials.length < Math.floor(qty)) throw new Error(`"${item.description}" needs ${Math.floor(qty)} indoor+outdoor serial pair(s) scanned on the delivery note (found ${serials.length} sold on this invoice)`);
          }
          if (serials.length) {
            for (const s of serials) {
              await tx.posDeliveryItem.create({ data: { deliveryId: delivery.id, saleItemId: item.id, productId: item.productId, description: item.description, quantity: 1, serialId: s.id, indoorSerial: s.indoorSerial, outdoorSerial: s.outdoorSerial } });
              await tx.posUnitSerial.update({ where: { id: s.id }, data: { status: "delivered", saleId: sale.id, deliveredAt: new Date(), customerId: sale.customerId, customerName: sale.customerName, location: body.branch || sale.branch || s.location } });
              // Warranty auto-registered from serial + customer + invoice date
              const months = item.product?.warrantyMonths || settings.defaultWarrantyMonths;
              const end = new Date(sale.createdAt); end.setMonth(end.getMonth() + months);
              await tx.posWarranty.upsert({
                where: { serialId: s.id },
                create: { serialId: s.id, productId: item.productId, customerId: sale.customerId, customerName: sale.customerName, saleId: sale.id, invoiceNumber: sale.saleNumber, startDate: sale.createdAt, endDate: end, warrantyMonths: months, status: "active", isTestData: isTest },
                update: { customerId: sale.customerId, customerName: sale.customerName, saleId: sale.id, invoiceNumber: sale.saleNumber, status: "active" },
              });
            }
          } else {
            await tx.posDeliveryItem.create({ data: { deliveryId: delivery.id, saleItemId: item.id, productId: item.productId, description: item.description, quantity: qty } });
          }
          if (item.withInstallation) installLines.push({ item, qty, serials });
          // COGS on delivery for warehouse/serialized/booking lines
          const deferred = item.product?.isSerialized || item.withInstallation || sale.bookingId;
          if (deferred && item.productId) {
            const unitCost = serials.length ? r2(serials.reduce((s: number, x: any) => s + (x.costPrice || item.product.costPrice || 0), 0) / serials.length) : Number(item.product?.costPrice) || 0;
            const lineCost = r2(unitCost * qty);
            if (lineCost > 0) {
              cogsTotal = r2(cogsTotal + lineCost);
              const acc = await InventoryService.stockAccountFor(tx, item.product, "inventory_cogs_asset");
              cogsByStock.set(acc.id, r2((cogsByStock.get(acc.id) || 0) + lineCost));
            }
          }
        }
        if (cogsTotal > 0) {
          const cogsAcc = await accountFor("pos_cogs_expense", tx);
          await AccountsPostingService.post({ memo: `POS COGS on delivery ${delivery.deliveryNumber} / ${sale.saleNumber}`, refType: "inventory_cogs", refId: sale.id, postedBy: actor.name, lines: [{ accountId: cogsAcc.id, debit: cogsTotal, credit: 0 }, ...[...cogsByStock.entries()].filter(([, v]) => v > 0).map(([accountId, v]) => ({ accountId, debit: 0, credit: v }))], tx });
        }
        // Installation job auto-created in Jobs module (Dispatcher assigns)
        let job: any = null;
        if (installLines.length && sale.customerId) {
          const existingWarrantyJob = await tx.posWarranty.findFirst({ where: { saleId: sale.id, installationJobId: { not: null } } });
          if (!existingWarrantyJob) {
            job = await tx.job.create({
              data: {
                jobNumber: await nextJobNumber(tx), customerId: sale.customerId, jobType: "installation", status: "Created",
                paymentCollectionMode: "office",
                remarks: `POS installation from invoice ${sale.saleNumber}. Units: ${installLines.map((l: any) => `${l.item.description} x${l.qty}${l.serials.length ? ` [${l.serials.map((s: any) => `${s.indoorSerial}/${s.outdoorSerial}`).join(", ")}]` : ""}`).join("; ")}. Dispatcher to assign technician. Feedback call after installation.`,
                items: { create: installLines.map((l: any) => ({ description: `Installation — ${l.item.description}`, quantityPlanned: l.qty, unitRate: l.item.installationCharge || 0 })) },
              },
            });
            await tx.jobStatusHistory.create({ data: { jobId: job.id, fromStatus: "Created", toStatus: "Created", changedBy: actor.name, metaJson: JSON.stringify({ source: "pos_ac_hub", saleNumber: sale.saleNumber }) } }).catch(() => null);
            await tx.posWarranty.updateMany({ where: { saleId: sale.id }, data: { installationJobId: job.id } });
          }
        }
        // Delivery status roll-up
        const allDeliveries = await tx.posDeliveryNote.findMany({ where: { saleId: sale.id }, include: { items: true } });
        const doneQty = new Map<string, number>();
        for (const d of allDeliveries) for (const i of d.items) if (i.saleItemId) doneQty.set(i.saleItemId, (doneQty.get(i.saleItemId) || 0) + i.quantity);
        const productItems = sale.items.filter((i: any) => i.productId);
        const fully = productItems.every((i: any) => (doneQty.get(i.id) || 0) >= i.quantity - 1e-9);
        await tx.posSale.update({ where: { id: sale.id }, data: { deliveryStatus: fully ? "delivered" : "partial" } });
        const full = await tx.posDeliveryNote.findUnique({ where: { id: delivery.id }, include: { items: true } });
        return { delivery: full, job };
      });
      await posAudit(actor, `Delivery ${result.delivery.deliveryNumber} gate pass ${result.delivery.gatePassNumber} for ${sale.saleNumber}${result.job ? `, installation job ${result.job.jobNumber} created` : ""}`, `PosDeliveryNote:${result.delivery.id}`);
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
      // Extra pipe / holes / brazing beyond package: added on the job, billed to same customer.
      const job = await db.job.findUnique({ where: { id: String(body.jobId || "") }, include: { customer: true } });
      if (!job) return err("Installation job not found", 404);
      const qty = Number(body.quantity) || 1;
      const rate = r2(Number(body.unitRate) || 0);
      if (qty <= 0 || rate < 0 || !String(body.description || "").trim()) return err("Extra needs description, quantity and rate");
      const amount = r2(qty * rate);
      const pra = r2((amount * settings.installationTaxRatePercent) / 100);
      const sale = body.saleId ? await db.posSale.findUnique({ where: { id: String(body.saleId) } }) : await db.posSale.findFirst({ where: { customerId: job.customerId, deliveryStatus: { in: ["pending", "partial", "delivered"] } }, orderBy: { createdAt: "desc" } });
      const result = await db.$transaction(async (tx: any) => {
        const item = await tx.jobItem.create({ data: { jobId: job.id, description: String(body.description).trim(), quantityPlanned: qty, quantityActual: qty, unitRate: rate } });
        const arAcc = await accountFor("pos_sale_receivable", tx);
        const revAcc = await accountFor("pos_installation_revenue", tx);
        const jLines: any[] = [{ accountId: arAcc.id, debit: r2(amount + pra), credit: 0, partyType: "customer", partyId: job.customerId }, { accountId: revAcc.id, debit: 0, credit: amount }];
        if (pra > 0) { const praAcc = await accountFor("pos_pra_tax", tx); jLines.push({ accountId: praAcc.id, debit: 0, credit: pra }); }
        const je = await AccountsPostingService.post({ memo: `Installation extra ${job.jobNumber}: ${body.description}`, refType: "pos_installation_extra", refId: job.id, postedBy: actor.name, lines: jLines, tx });
        if (sale) await tx.posSale.update({ where: { id: sale.id }, data: { balanceDue: { increment: r2(amount + pra) }, totalAmount: { increment: r2(amount + pra) } } });
        return { item, journalEntryId: je.id, saleId: sale?.id || null, billed: r2(amount + pra) };
      });
      await posAudit(actor, `Installation extra billed PKR ${result.billed} on ${job.jobNumber}`, `Job:${job.id}`);
      return NextResponse.json({ success: true, ...result });
    }

    if (action === "warranty_claim") {
      const warranty = await db.posWarranty.findUnique({ where: { id: String(body.warrantyId || "") } });
      if (!warranty) return err("Warranty not found", 404);
      const claim = await db.posWarrantyClaim.create({
        data: { warrantyId: warranty.id, jobId: body.jobId || null, partDescription: String(body.partDescription || "").trim(), quantity: Number(body.quantity) || 1, claimStatus: body.claimStatus || "logged", claimedAmount: r2(Number(body.claimedAmount) || 0), notes: body.notes || null, createdBy: actor.name },
      });
      if (!claim.partDescription) return err("Part description required for the brand claim log");
      await posAudit(actor, `Warranty parts claim logged: ${claim.partDescription}`, `PosWarranty:${warranty.id}`);
      return NextResponse.json({ success: true, claim });
    }

    if (action === "create_complaint_job") {
      const q = String(body.serial || "").trim();
      const serial = await db.posUnitSerial.findFirst({ where: { OR: [{ indoorSerial: { equals: q, mode: "insensitive" } }, { outdoorSerial: { equals: q, mode: "insensitive" } }] }, include: { product: true, warranty: true } });
      if (!serial) return err("Serial not found in warranty register", 404);
      if (!serial.customerId) return err("Unit has no customer on record yet");
      const inWarranty = serial.warranty && serial.warranty.status === "active" && new Date(serial.warranty.endDate) >= new Date();
      const job = await db.$transaction(async (tx: any) => tx.job.create({
        data: {
          jobNumber: await nextJobNumber(tx), customerId: serial.customerId, jobType: "repair", status: "Created",
          remarks: `Complaint on ${serial.product.name} serials ${serial.indoorSerial}/${serial.outdoorSerial}. Warranty: ${inWarranty ? `IN WARRANTY until ${serial.warranty.endDate.toISOString().slice(0, 10)}` : "OUT OF WARRANTY"}. ${body.notes || ""}`.trim(),
          items: { create: [{ description: `Complaint visit — ${serial.product.name} (${inWarranty ? "in warranty" : "out of warranty"})`, quantityPlanned: 1, unitRate: 0 }] },
        },
      }));
      await posAudit(actor, `Complaint job ${job.jobNumber} on serial ${serial.indoorSerial} (${inWarranty ? "in" : "out of"} warranty)`, `Job:${job.id}`);
      return NextResponse.json({ success: true, job, inWarranty: !!inWarranty });
    }

    if (action === "log_feedback") {
      const job = await db.job.findUnique({ where: { id: String(body.jobId || "") } });
      if (!job) return err("Job not found", 404);
      const call = await db.feedbackCall.create({ data: { jobId: job.id, calledBy: actor.name, outcome: String(body.outcome || "approved"), remarks: body.remarks || "POS delivery/installation feedback call", rating: body.rating ? parseInt(body.rating) : null } });
      await posAudit(actor, `Feedback call logged on ${job.jobNumber}: ${call.outcome}`, `Job:${job.id}`);
      return NextResponse.json({ success: true, call });
    }

    if (action === "create_return") {
      const sale = await db.posSale.findUnique({ where: { id: String(body.saleId || "") }, include: { items: { include: { product: true } }, returns: { include: { items: true } }, payments: true } });
      if (!sale) return err("Original invoice not found", 404);
      if (!String(body.reason || "").trim()) return err("Return reason is required");
      const alreadyReturned = new Map<string, number>();
      for (const r of sale.returns.filter((x: any) => ["approved", "received", "completed", "pending_approval"].includes(x.status))) {
        for (const i of r.items) if (i.saleItemId) alreadyReturned.set(i.saleItemId, (alreadyReturned.get(i.saleItemId) || 0) + i.quantity);
      }
      const rawItems: any[] = Array.isArray(body.items) ? body.items.filter((i: any) => Number(i.quantity) > 0) : [];
      if (!rawItems.length) return err("Select items to return against the invoice");
      let refund = 0;
      const itemsData: any[] = [];
      for (const raw of rawItems) {
        const item = sale.items.find((i: any) => i.id === raw.saleItemId);
        if (!item) return err("Return line does not belong to the original invoice");
        const qty = Number(raw.quantity);
        const maxQty = item.quantity - (alreadyReturned.get(item.id) || 0);
        if (qty > maxQty + 1e-9) return err(`Only ${maxQty} of "${item.description}" can still be returned`);
        const lineNet = r2((item.unitPrice * qty) - (item.discountAmount * qty) / item.quantity + (item.withInstallation ? item.installationCharge * qty : 0));
        refund = r2(refund + lineNet);
        itemsData.push({ saleItemId: item.id, productId: item.productId, description: item.description, quantity: qty, unitPrice: item.unitPrice, serialId: raw.serialId || null, indoorSerial: raw.indoorSerial || null, outdoorSerial: raw.outdoorSerial || null, condition: raw.condition || "available" });
      }
      // Refund includes the tax the customer paid: goods tax + PRA on the
      // installation part (backed out when the invoice was tax-inclusive).
      let goodsPart = 0, installPart = 0;
      for (const raw of rawItems) {
        const item = sale.items.find((i: any) => i.id === raw.saleItemId);
        const qty = Number(raw.quantity);
        goodsPart += item.unitPrice * qty - (item.discountAmount * qty) / item.quantity;
        if (item.withInstallation) installPart += item.installationCharge * qty;
      }
      const gRate = settings.goodsTaxRatePercent, pRate = settings.installationTaxRatePercent;
      const goodsTaxPart = sale.taxInclusive ? r2(goodsPart - goodsPart / (1 + gRate / 100)) : r2((goodsPart * gRate) / 100);
      const praTaxPart = sale.taxInclusive ? r2(installPart - installPart / (1 + pRate / 100)) : r2((installPart * pRate) / 100);
      const taxPortion = r2(goodsTaxPart + praTaxPart);
      if (!sale.taxInclusive) refund = r2(refund + taxPortion);
      const originalMethod = sale.payments.find((p: any) => p.kind === "sale")?.method || "cash";
      const ret = await db.posReturn.create({
        data: {
          returnNumber: docNumber("RTN"), saleId: sale.id, customerId: sale.customerId, customerName: sale.customerName,
          salesmanName: sale.salesmanName, branch: sale.branch, status: "pending_approval",
          reason: String(body.reason).trim(), returnType: body.returnType === "exchange" ? "exchange" : "return",
          totalRefund: refund, taxAmount: taxPortion, refundMethod: body.refundMethod || "original",
          isTestData: isTest, items: { create: itemsData },
        },
        include: { items: true },
      });
      await db.posApproval.create({ data: { type: "return", refType: "return", refId: ret.id, refNumber: ret.returnNumber, requestedBy: actor.name, amount: refund, reason: `${ret.returnType} vs ${sale.saleNumber}: ${ret.reason} (refund by original method: ${originalMethod})` } });
      await posAudit(actor, `Raised ${ret.returnType} ${ret.returnNumber} PKR ${refund} against ${sale.saleNumber} (pending Manager approval)`, `PosReturn:${ret.id}`);
      return NextResponse.json({ success: true, return: ret, originalMethod });
    }

    if (action === "receive_return") {
      const ret = await db.posReturn.findUnique({ where: { id: String(body.returnId || "") }, include: { items: true, sale: { include: { items: { include: { product: true } }, payments: true } } } });
      if (!ret) return err("Return not found", 404);
      if (ret.status !== "approved") return err(`Return is ${ret.status}; Manager must approve before warehouse receives it`);
      const sale = ret.sale;
      const session = await openSession();
      const result = await db.$transaction(async (tx: any) => {
        let cogsBack = 0;
        const cogsByStock = new Map<string, number>();
        for (const i of ret.items) {
          // Serial check: returned unit must be the one sold on this invoice
          let serial: any = null;
          if (i.indoorSerial || i.outdoorSerial || i.serialId) {
            serial = await tx.posUnitSerial.findFirst({ where: i.serialId ? { id: i.serialId } : { OR: [{ indoorSerial: i.indoorSerial || "" }, { outdoorSerial: i.outdoorSerial || "" }] } });
            if (!serial) throw new Error(`Serial ${i.indoorSerial || ""}/${i.outdoorSerial || ""} not in register`);
            if (serial.saleId && serial.saleId !== sale.id) throw new Error(`Unit ${serial.indoorSerial} was not sold on invoice ${sale.saleNumber}`);
          } else if (i.productId) {
            serial = await tx.posUnitSerial.findFirst({ where: { saleId: sale.id, productId: i.productId, status: { in: ["sold", "delivered", "installed"] } } });
          }
          if (serial) {
            await tx.posUnitSerial.update({ where: { id: serial.id }, data: { status: i.condition === "available" ? "available" : i.condition, saleId: i.condition === "available" ? null : serial.saleId, customerId: i.condition === "available" ? null : serial.customerId, customerName: i.condition === "available" ? null : serial.customerName, location: ret.branch || serial.location } });
            await tx.posWarranty.updateMany({ where: { serialId: serial.id }, data: { status: "void" } });
            await tx.posReturnItem.update({ where: { id: i.id }, data: { serialId: serial.id, indoorSerial: serial.indoorSerial, outdoorSerial: serial.outdoorSerial } });
          }
          if (i.productId && i.condition === "available") {
            await tx.product.update({ where: { id: i.productId }, data: { stockQuantity: { increment: i.quantity } } });
            await tx.stockLedger.create({ data: { productId: i.productId, qty: i.quantity, direction: "in", refType: "pos_return", refId: ret.id, notes: `Return ${ret.returnNumber} vs ${sale.saleNumber}` } });
            const saleItem = sale.items.find((x: any) => x.id === i.saleItemId);
            const unitCost = serial?.costPrice || saleItem?.product?.costPrice || 0;
            const lineCost = r2(unitCost * i.quantity);
            if (lineCost > 0) {
              cogsBack = r2(cogsBack + lineCost);
              const acc = await InventoryService.stockAccountFor(tx, saleItem?.product || {}, "inventory_cogs_asset");
              cogsByStock.set(acc.id, r2((cogsByStock.get(acc.id) || 0) + lineCost));
            }
          }
        }
        // Credit note journal: Dr Sales Returns + Dr Output Tax, Cr refund (original method) / AR
        const creditNoteNumber = docNumber("CN");
        const fbrCreditNoteNumber = settings.fbrMode === "manual" ? (body.fbrCreditNoteNumber || null) : docNumber(`${settings.fbrPrefix || "FBR"}-CN`);
        const originalMethod = sale.payments.find((p: any) => p.kind === "sale")?.method || "cash";
        const refundMethod = ret.refundMethod === "original" ? originalMethod : ret.refundMethod;
        const returnsAcc = await accountFor("pos_sales_returns", tx);
        let installExTax = 0;
        for (const i of ret.items) {
          const saleItem = sale.items.find((x: any) => x.id === i.saleItemId);
          if (saleItem?.withInstallation) {
            const gross = saleItem.installationCharge * i.quantity;
            installExTax += sale.taxInclusive ? gross / (1 + settings.installationTaxRatePercent / 100) : gross;
          }
        }
        installExTax = r2(installExTax);
        const goodsExTax = r2(ret.totalRefund - ret.taxAmount - installExTax);
        const jLines: any[] = [];
        if (goodsExTax > 0) jLines.push({ accountId: returnsAcc.id, debit: goodsExTax, credit: 0 });
        if (installExTax > 0) { const instAcc = await accountFor("pos_installation_revenue", tx); jLines.push({ accountId: instAcc.id, debit: installExTax, credit: 0 }); }
        if (ret.taxAmount > 0) {
          const praPart = r2(installExTax * settings.installationTaxRatePercent / 100);
          const goodsTaxPart = r2(ret.taxAmount - praPart);
          if (goodsTaxPart > 0) { const taxAcc = await accountFor("sales_tax_payable", tx); jLines.push({ accountId: taxAcc.id, debit: goodsTaxPart, credit: 0 }); }
          if (praPart > 0) { const praAcc = await accountFor("pos_pra_tax", tx); jLines.push({ accountId: praAcc.id, debit: praPart, credit: 0 }); }
        }
        // Refund first reduces any balance due (credit), remainder paid out by original method
        const againstBalance = r2(Math.min(ret.totalRefund, sale.balanceDue || 0));
        const payout = r2(ret.totalRefund - againstBalance);
        if (againstBalance > 0) { const arAcc = await accountFor("pos_sale_receivable", tx); jLines.push({ accountId: arAcc.id, debit: 0, credit: againstBalance, partyType: "customer", partyId: sale.customerId }); }
        if (payout > 0) { const payAcc = await accountFor(tenderMapping(refundMethod), tx); jLines.push({ accountId: payAcc.id, debit: 0, credit: payout }); }
        const je = await AccountsPostingService.post({ memo: `Sales return credit note ${creditNoteNumber} vs ${sale.saleNumber} (FBR ${fbrCreditNoteNumber || "manual pending"})`, refType: "pos_return", refId: ret.id, postedBy: actor.name, lines: jLines, tx });
        if (cogsBack > 0) {
          const cogsAcc = await accountFor("pos_cogs_expense", tx);
          await AccountsPostingService.post({ memo: `Stock back from return ${ret.returnNumber}`, refType: "inventory_cogs", refId: ret.id, postedBy: actor.name, lines: [...[...cogsByStock.entries()].filter(([, v]) => v > 0).map(([accountId, v]) => ({ accountId, debit: v, credit: 0 })), { accountId: cogsAcc.id, debit: 0, credit: cogsBack }], tx });
        }
        if (payout > 0) {
          await tx.posPayment.create({ data: { paymentNumber: docNumber("PAY"), saleId: sale.id, sessionId: session?.id || null, customerId: sale.customerId, customerName: sale.customerName, salesmanName: sale.salesmanName, branch: ret.branch, kind: "refund", method: refundMethod, amount: payout, status: "refunded", receivedBy: actor.name, journalEntryId: je.id, isTestData: isTest } });
          if (session && refundMethod === "cash") await tx.posRegisterSession.update({ where: { id: session.id }, data: { refundsTotal: { increment: payout } } });
        }
        if (againstBalance > 0) await tx.posSale.update({ where: { id: sale.id }, data: { balanceDue: { decrement: againstBalance } } });
        const updated = await tx.posReturn.update({ where: { id: ret.id }, data: { status: "completed", creditNoteNumber, fbrCreditNoteNumber, receivedBy: actor.name, receivedAt: new Date(), journalEntryId: je.id }, include: { items: true } });
        return { return: updated, payout, againstBalance, refundMethod };
      });
      await posAudit(actor, `Received return ${ret.returnNumber}, credit note ${result.return.creditNoteNumber}, refund PKR ${result.payout} by ${result.refundMethod}`, `PosReturn:${ret.id}`);
      return NextResponse.json({ success: true, ...result });
    }

    if (action === "open_register") {
      const existing = await openSession();
      if (existing) return err(`Register ${existing.sessionNumber} is already open by ${existing.cashierName} (one cashier per register per shift)`, 409);
      const float = r2(Number(body.openingFloat) || 0);
      if (float < 0) return err("Opening float cannot be negative");
      const session = await db.$transaction(async (tx: any) => {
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
      await posAudit(actor, `Opened register shift ${session.sessionNumber} float PKR ${float}`, `PosRegisterSession:${session.id}`);
      return NextResponse.json({ success: true, session });
    }

    if (action === "cash_drop") {
      const session = await openSession();
      if (!session) return err("No open register session", 409);
      const amount = r2(Number(body.amount) || 0);
      if (amount <= 0) return err("Amount must be above zero");
      const isIn = body.dropType === "cash_in";
      const updated = await db.$transaction(async (tx: any) => {
        const counter = await accountFor("pos_counter_cash", tx);
        const main = await accountFor("pos_sale_cash", tx);
        await AccountsPostingService.post({
          memo: `Cash drawer ${isIn ? "top-up from main cash" : "payout to main cash"} ${session.sessionNumber}: ${body.reason || ""}`.trim(),
          refType: "pos_cash_drop", refId: session.id, postedBy: actor.name,
          lines: isIn
            ? [{ accountId: counter.id, debit: amount, credit: 0 }, { accountId: main.id, debit: 0, credit: amount }]
            : [{ accountId: main.id, debit: amount, credit: 0 }, { accountId: counter.id, debit: 0, credit: amount }],
          tx,
        });
        return tx.posRegisterSession.update({ where: { id: session.id }, data: isIn ? { cashInTotal: { increment: amount } } : { cashOutTotal: { increment: amount } } });
      });
      await posAudit(actor, `Cash ${isIn ? "in" : "out (payout)"} PKR ${amount}: ${body.reason || ""}`, `PosRegisterSession:${session.id}`);
      return NextResponse.json({ success: true, session: updated });
    }

    if (action === "close_register") {
      const session = await openSession();
      if (!session) return err("No open register session to close", 409);
      // Counted cash by denomination when provided, else typed total
      let counted = r2(Number(body.closingCash) || 0);
      if (body.denominations && typeof body.denominations === "object") {
        counted = r2(Object.entries(body.denominations).reduce((s, [denom, count]) => s + Number(denom) * (Number(count) || 0), 0));
      }
      const expected = r2(session.openingFloat + session.cashSalesAmount + session.cashInTotal - session.cashOutTotal - (session.refundsTotal || 0));
      const discrepancy = r2(counted - expected);
      const needsApproval = Math.abs(discrepancy) > settings.varianceApprovalThreshold;
      const closed = await db.posRegisterSession.update({
        where: { id: session.id },
        data: {
          status: "closed", closedAt: new Date(), closingCash: counted, expectedCash: expected, discrepancy,
          denominationCount: body.denominations || null, varianceReason: body.varianceReason || null,
          varianceStatus: discrepancy === 0 ? "none" : needsApproval ? "pending" : "approved",
          notes: body.notes || session.notes,
        },
      });
      if (discrepancy !== 0 && needsApproval) {
        await db.posApproval.create({ data: { type: "cash_variance", refType: "register_session", refId: session.id, refNumber: session.sessionNumber, requestedBy: actor.name, amount: discrepancy, reason: body.varianceReason || `Z variance PKR ${discrepancy} (expected ${expected}, counted ${counted})` } });
      } else if (discrepancy !== 0) {
        const counter = await accountFor("pos_counter_cash");
        const shortOver = await accountFor("pos_cash_short_over");
        const amt = Math.abs(discrepancy);
        await AccountsPostingService.post({ memo: `Z close cash ${discrepancy < 0 ? "short" : "over"} ${session.sessionNumber}`, refType: "pos_cash_variance", refId: session.id, postedBy: actor.name, lines: discrepancy < 0 ? [{ accountId: shortOver.id, debit: amt, credit: 0 }, { accountId: counter.id, debit: 0, credit: amt }] : [{ accountId: counter.id, debit: amt, credit: 0 }, { accountId: shortOver.id, debit: 0, credit: amt }] });
      }
      await posAudit(actor, `Z close ${session.sessionNumber}: expected PKR ${expected}, counted PKR ${counted}, variance PKR ${discrepancy} (${closed.varianceStatus})`, `PosRegisterSession:${session.id}`);
      return NextResponse.json({ success: true, session: closed, zReport: { ...closed, expectedCash: expected, discrepancy } });
    }

    if (action === "deposit_cash") {
      const session = await db.posRegisterSession.findUnique({ where: { id: String(body.sessionId || "") } });
      if (!session) return err("Register session not found", 404);
      if (session.status !== "closed") return err("Deposit is made against a closed Z report");
      if (session.depositStatus === "deposited") return err("Cash already deposited for this Z report");
      const amount = r2(Number(body.amount ?? session.closingCash) || 0);
      if (amount <= 0) return err("Deposit amount must be above zero");
      const bank = await accountFor("pos_sale_bank");
      const counter = await accountFor("pos_counter_cash");
      const je = await AccountsPostingService.post({ memo: `Cash deposited to bank against Z ${session.sessionNumber} ${body.reference || ""}`.trim(), refType: "pos_cash_deposit", refId: session.id, postedBy: actor.name, lines: [{ accountId: bank.id, debit: amount, credit: 0 }, { accountId: counter.id, debit: 0, credit: amount }] });
      const updated = await db.posRegisterSession.update({ where: { id: session.id }, data: { depositStatus: "deposited", depositAmount: amount, depositDate: body.depositDate ? new Date(body.depositDate) : new Date(), depositReference: body.reference || null, depositedBy: actor.name } });
      await posAudit(actor, `Deposited PKR ${amount} to bank against Z ${session.sessionNumber}`, `PosRegisterSession:${session.id}`);
      return NextResponse.json({ success: true, session: updated, journalEntryId: je.id });
    }

    return err("Invalid action");
  } catch (e: any) {
    return apiErrorResponse(e, "POST /api/pos/flow");
  }
}
