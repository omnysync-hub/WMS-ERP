import { prisma } from "@/lib/prisma";
import { pktParts } from "@/lib/pktTime";
import {
  EstimatesError,
  discountTaxOf,
  hasDiscountTaxFields,
  normalizeItems,
  totalsOf,
  parseOptionalDate,
  round2,
  str,
  type NormalizedItem,
} from "./items";
import { createInvoiceDirect, readDocMoney, writeDocMoney, type EstimatesActor } from "./service";
import { nextSalesDocNumber } from "./salesDocSequence";
import {
  advanceSchedule,
  isDue,
  isRecurringFrequency,
  periodKeyOf,
  pktDayStart,
  type RecurringFrequency,
} from "./recurringSchedule";

/**
 * Recurring invoices — minimum build (2026-12-24, VIDEO-REVIEW item 1:
 * handwritten flow Payments Received -> Recurring Invoices -> Sales
 * Return; LightCloud Sales nav has the same entry).
 *
 * A template (RIN-YYYY-NNNN) holds customer + lines + schedule
 * (weekly/monthly/quarterly/yearly x interval, PKT days). Generation
 * is an explicit "generate due" action — no cron is assumed; a cron
 * can call generateDueRecurringInvoices later with a system actor.
 * Each period produces a NORMAL invoice through the existing
 * createInvoiceDirect core (same INV series, GL Dr AR/Cr revenue,
 * sub-ledger, advance adjustment), so payments, returns and aging
 * work unchanged. The invoice description carries the marker
 * "Recurring RIN-… period YYYY-MM-DD".
 *
 * Idempotency: RecurringInvoiceRun is unique on (templateId,
 * periodKey) and is claimed BEFORE the invoice is created, under a
 * per-template advisory lock. A retry after a crash adopts the
 * already-created invoice by its marker instead of billing twice;
 * a failed run stays un-advanced and is retried on the next call.
 *
 * Schema: proposed in sql-23-recurring.sql (sales agent owns
 * prisma/schema.prisma). This file deliberately uses only the three
 * new tables + existing Invoice/Customer, so it works as soon as the
 * SQL lands, with no other schema change.
 */

const db: any = prisma;
const TEMPLATE_STATUSES = ["active", "paused", "ended"];
/** Catch-up cap per template per generate call; remainder stays due. */
const MAX_PERIODS_PER_CALL = 12;

function presentTemplate(t: any) {
  if (!t) return t;
  // Discount/tax ride in the notes doc-meta (same pattern as
  // estimate/SO/DC — no schema columns); surface them as fields.
  const money = readDocMoney(t.notes);
  return {
    ...t,
    ...money,
    subtotal: round2((Number(t.totalAmount) || 0) + money.discountAmount - money.taxAmount),
    due: t.status === "active" && isDue(t.nextRunDate),
  };
}

async function resolveCustomer(tx: any, customerIdRaw: unknown, customerNameRaw: unknown) {
  const customerId = str(customerIdRaw) || null;
  if (customerId) {
    const customer = await tx.customer.findUnique({
      where: { id: customerId },
      select: { id: true, name: true },
    });
    if (!customer) throw new EstimatesError(400, "Customer not found for customerId.");
    return { customerId: customer.id, customerName: str(customerNameRaw) || customer.name };
  }
  const customerName = str(customerNameRaw);
  if (!customerName) throw new EstimatesError(400, "customerId or customerName is required.");
  return { customerId: null, customerName };
}

function parseSchedule(body: any, existing?: any) {
  const frequency = str(body.frequency) || existing?.frequency || "monthly";
  if (!isRecurringFrequency(frequency))
    throw new EstimatesError(400, "frequency must be weekly, monthly, quarterly or yearly.");
  const intervalRaw = body.intervalCount ?? existing?.intervalCount ?? 1;
  const intervalCount = Math.floor(Number(intervalRaw));
  if (!Number.isFinite(intervalCount) || intervalCount < 1 || intervalCount > 36)
    throw new EstimatesError(400, "intervalCount must be between 1 and 36.");
  const dueDaysRaw = body.dueDays ?? existing?.dueDays ?? 0;
  const dueDays = Math.floor(Number(dueDaysRaw));
  if (!Number.isFinite(dueDays) || dueDays < 0 || dueDays > 365)
    throw new EstimatesError(400, "dueDays must be between 0 and 365.");
  return { frequency: frequency as RecurringFrequency, intervalCount, dueDays };
}

function itemRows(templateId: string | null, items: NormalizedItem[], rawItems: any) {
  return items.map((i, idx) => ({
    ...(templateId ? { templateId } : {}),
    // Product link: generation passes it to createInvoiceDirect so the
    // invoice deducts stock + COGS once (QA05 D2, fixed 2026-12-25).
    productId: str(rawItems?.[idx]?.productId) || null,
    description: i.description,
    unit: i.unit,
    quantity: i.quantity,
    unitRate: i.unitRate,
    amount: i.amount,
    category: i.category,
    section: i.section,
    sortOrder: i.sortOrder,
  }));
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listRecurringTemplates(params: URLSearchParams) {
  const where: any = {};
  const status = str(params.get("status"));
  const customerId = str(params.get("customerId"));
  const q = str(params.get("q") || params.get("search"));
  if (status) where.status = status;
  if (customerId) where.customerId = customerId;
  if (q)
    where.OR = [
      { templateNumber: { contains: q, mode: "insensitive" } },
      { customerName: { contains: q, mode: "insensitive" } },
      { title: { contains: q, mode: "insensitive" } },
    ];
  const templates = await db.recurringInvoiceTemplate.findMany({
    where,
    include: {
      items: { orderBy: { sortOrder: "asc" } },
      runs: { orderBy: { scheduledFor: "desc" }, take: 5 },
    },
    orderBy: [{ status: "asc" }, { nextRunDate: "asc" }],
    take: 200,
  });
  const presented = templates.map(presentTemplate);
  return {
    templates: presented,
    summary: {
      active: presented.filter((t: any) => t.status === "active").length,
      due: presented.filter((t: any) => t.due).length,
      paused: presented.filter((t: any) => t.status === "paused").length,
      ended: presented.filter((t: any) => t.status === "ended").length,
    },
  };
}

export async function recurringTemplateDetail(id: string) {
  if (!id) throw new EstimatesError(400, "id is required.");
  const template = await db.recurringInvoiceTemplate.findUnique({
    where: { id },
    include: {
      items: { orderBy: { sortOrder: "asc" } },
      runs: { orderBy: { scheduledFor: "desc" }, take: 100 },
    },
  });
  if (!template) throw new EstimatesError(404, "Recurring invoice template not found.");
  return { template: presentTemplate(template) };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export async function createRecurringTemplate(actor: EstimatesActor, body: any) {
  const { frequency, intervalCount, dueDays } = parseSchedule(body);
  const items = normalizeItems(body.items, { required: true });
  const { subtotal } = totalsOf(items);
  // Discount/tax implemented (pass3-05 D4): validated by the shared
  // discountTaxOf (conflicts/range 400), stored in notes doc-meta,
  // totalAmount is the NET total, generation bills the net.
  const dt = discountTaxOf(body, subtotal);
  if (dt.total <= 0)
    throw new EstimatesError(400, "Recurring invoice total must be greater than zero after discount.");
  const startRaw = parseOptionalDate(body.startDate, "startDate") || new Date();
  const startDate = pktDayStart(startRaw);
  const endRaw = parseOptionalDate(body.endDate, "endDate");
  const endDate = endRaw ? pktDayStart(endRaw) : null;
  if (endDate && endDate.getTime() < startDate.getTime())
    throw new EstimatesError(400, "endDate cannot be before startDate.");
  // First run defaults to the start date; an explicit nextRunDate lets
  // a migrated LightCloud schedule resume mid-cycle.
  const nextRaw = parseOptionalDate(body.nextRunDate, "nextRunDate");
  const nextRunDate = nextRaw ? pktDayStart(nextRaw) : startDate;

  const template = await db.$transaction(async (tx: any) => {
    const { customerId, customerName } = await resolveCustomer(tx, body.customerId, body.customerName);
    const templateNumber = await nextSalesDocNumber(
      tx,
      "RIN",
      "recurringInvoiceTemplate",
      "templateNumber"
    );
    return tx.recurringInvoiceTemplate.create({
      data: {
        templateNumber,
        customerId,
        customerName,
        title: str(body.title) || `Recurring invoice for ${customerName}`,
        status: "active",
        frequency,
        intervalCount,
        startDate,
        endDate,
        nextRunDate,
        dueDays,
        totalAmount: dt.total,
        notes: writeDocMoney(str(body.notes) || null, dt),
        createdById: actor.id || null,
        createdByName: actor.name || null,
        items: { create: itemRows(null, items, body.items) },
      },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
  });
  return { template: presentTemplate(template) };
}

/** Edit title/schedule/lines. Generated runs and invoices never change. */
export async function updateRecurringTemplate(actor: EstimatesActor, body: any) {
  const id = str(body.id || body.templateId);
  if (!id) throw new EstimatesError(400, "id is required.");
  const template = await db.$transaction(async (tx: any) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `recurring:${id}`);
    const existing = await tx.recurringInvoiceTemplate.findUnique({ where: { id } });
    if (!existing) throw new EstimatesError(404, "Recurring invoice template not found.");
    if (existing.status === "ended")
      throw new EstimatesError(409, `Template ${existing.templateNumber} has ended and cannot be edited.`);
    const { frequency, intervalCount, dueDays } = parseSchedule(body, existing);
    const data: any = { frequency, intervalCount, dueDays };
    if (body.title !== undefined) data.title = str(body.title) || existing.title;
    // Notes/discount-tax/items recompute together below so the stored
    // doc-money always matches the current lines.
    let nextNotes: string | null = body.notes !== undefined ? str(body.notes) || null : existing.notes;
    if (body.endDate !== undefined) {
      const endRaw = parseOptionalDate(body.endDate, "endDate");
      data.endDate = endRaw ? pktDayStart(endRaw) : null;
    }
    if (body.nextRunDate !== undefined) {
      const nextRaw = parseOptionalDate(body.nextRunDate, "nextRunDate");
      if (nextRaw) data.nextRunDate = pktDayStart(nextRaw);
    }
    if ((body.items !== undefined && body.items !== null) || hasDiscountTaxFields(body) || body.notes !== undefined) {
      let subtotal: number;
      if (body.items !== undefined && body.items !== null) {
        const items = normalizeItems(body.items, { required: true });
        subtotal = totalsOf(items).subtotal;
        await tx.recurringInvoiceItem.deleteMany({ where: { templateId: id } });
        await tx.recurringInvoiceItem.createMany({ data: itemRows(id, items, body.items) });
      } else {
        const current = await tx.recurringInvoiceItem.findMany({ where: { templateId: id } });
        subtotal = round2(current.reduce((a: number, i: any) => a + (Number(i.amount) || 0), 0));
      }
      const stored = readDocMoney(existing.notes);
      const dt = hasDiscountTaxFields(body)
        ? discountTaxOf(body, subtotal)
        : discountTaxOf(
            {
              ...(stored.discountPercent > 0 ? { discountPercent: stored.discountPercent } : {}),
              ...(stored.taxRate > 0 ? { taxRate: stored.taxRate, gstMode: stored.gstMode } : {}),
            },
            subtotal
          );
      if (dt.total <= 0)
        throw new EstimatesError(400, "Recurring invoice total must be greater than zero after discount.");
      data.totalAmount = dt.total;
      nextNotes = writeDocMoney(nextNotes, dt);
    }
    data.notes = nextNotes;
    return tx.recurringInvoiceTemplate.update({
      where: { id },
      data,
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
  });
  return { template: presentTemplate(template) };
}

export async function setRecurringTemplateStatus(actor: EstimatesActor, body: any) {
  const id = str(body.id || body.templateId);
  const status = str(body.status);
  if (!id) throw new EstimatesError(400, "id is required.");
  if (!TEMPLATE_STATUSES.includes(status))
    throw new EstimatesError(400, `status must be one of: ${TEMPLATE_STATUSES.join(", ")}.`);
  const template = await db.$transaction(async (tx: any) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `recurring:${id}`);
    const existing = await tx.recurringInvoiceTemplate.findUnique({ where: { id } });
    if (!existing) throw new EstimatesError(404, "Recurring invoice template not found.");
    if (existing.status === "ended" && status !== "ended")
      throw new EstimatesError(
        409,
        `Template ${existing.templateNumber} has ended; create a new template to resume billing.`
      );
    // Resuming a paused template does not back-bill the paused gap:
    // nextRunDate jumps to the first scheduled day >= today (PKT).
    let nextRunDate = existing.nextRunDate;
    if (status === "active" && existing.status === "paused" && body.catchUp !== true) {
      const anchorDay = pktParts(existing.startDate).day;
      let cursor = pktDayStart(new Date(existing.nextRunDate));
      const today = pktDayStart(new Date());
      let guard = 0;
      while (cursor.getTime() < today.getTime() && guard++ < 520) {
        cursor = advanceSchedule(cursor, existing.frequency, existing.intervalCount, anchorDay);
      }
      nextRunDate = cursor;
    }
    return tx.recurringInvoiceTemplate.update({
      where: { id },
      data: { status, nextRunDate },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
  });
  return { template: presentTemplate(template) };
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

interface GeneratedPeriod {
  templateId: string;
  templateNumber: string;
  periodKey: string;
  invoiceId: string;
  invoiceNumber: string;
  amount: number;
  adopted: boolean;
}

async function generateOnePeriod(
  actor: EstimatesActor,
  template: any,
  scheduledFor: Date
): Promise<GeneratedPeriod> {
  const periodKey = periodKeyOf(scheduledFor);
  const marker = `Recurring ${template.templateNumber} period ${periodKey}`;

  // Claim (or re-claim a failed/interrupted) run first.
  let run = await db.recurringInvoiceRun.findUnique({
    where: { templateId_periodKey: { templateId: template.id, periodKey } },
  });
  if (run?.status === "generated" && run.invoiceId) {
    return {
      templateId: template.id,
      templateNumber: template.templateNumber,
      periodKey,
      invoiceId: run.invoiceId,
      invoiceNumber: run.invoiceNumber,
      amount: Number(run.amount) || 0,
      adopted: true,
    };
  }
  if (!run) {
    run = await db.recurringInvoiceRun.create({
      data: {
        templateId: template.id,
        periodKey,
        scheduledFor,
        status: "generating",
        amount: round2(Number(template.totalAmount) || 0),
        generatedByName: actor.name || null,
      },
    });
  } else {
    run = await db.recurringInvoiceRun.update({
      where: { id: run.id },
      data: { status: "generating", error: null, generatedByName: actor.name || null },
    });
  }

  try {
    // Crash-after-invoice adoption: an invoice with this period's
    // marker already exists, so bill nothing new.
    let invoice = await db.invoice.findFirst({
      where: {
        description: { startsWith: marker },
        status: { not: "cancelled" },
        ...(template.customerId ? { customerId: template.customerId } : { customerName: template.customerName }),
      },
      orderBy: { createdAt: "desc" },
    });
    const adopted = Boolean(invoice);
    if (!invoice) {
      const dueDate = new Date(scheduledFor.getTime() + (Number(template.dueDays) || 0) * 86400000);
      const money = readDocMoney(template.notes);
      const result: any = await createInvoiceDirect(actor, {
        customerId: template.customerId,
        customerName: template.customerName,
        description: `${marker} — ${template.title}`,
        dueDate: dueDate.toISOString(),
        // Exact stored slices (items unchanged since template write).
        // Inclusive GST: stored discount/tax are excl-GST slices, so
        // re-derive from percent/rate instead of exact amounts.
        ...(money.gstMode === "inclusive"
          ? {
              ...(money.discountPercent > 0 ? { discountPercent: money.discountPercent } : {}),
              ...(money.taxRate > 0 ? { taxRate: money.taxRate, gstMode: money.gstMode } : {}),
            }
          : {
              ...(money.discountAmount > 0 ? { discountAmount: money.discountAmount } : {}),
              ...(money.taxAmount > 0 ? { taxAmount: money.taxAmount } : {}),
            }),
        items: (template.items || []).map((i: any) => ({
          productId: i.productId || undefined,
          description: i.description,
          unit: i.unit,
          quantity: Number(i.quantity),
          unitRate: Number(i.unitRate),
          category: i.category,
          section: i.section,
        })),
      });
      invoice = result.invoice;
    }
    await db.recurringInvoiceRun.update({
      where: { id: run.id },
      data: {
        status: "generated",
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        amount: round2(Number(invoice.amount) || 0),
        error: null,
      },
    });
    return {
      templateId: template.id,
      templateNumber: template.templateNumber,
      periodKey,
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      amount: round2(Number(invoice.amount) || 0),
      adopted,
    };
  } catch (e: any) {
    await db.recurringInvoiceRun
      .update({
        where: { id: run.id },
        data: { status: "failed", error: String(e?.message || e).slice(0, 500) },
      })
      .catch(() => undefined);
    throw e;
  }
}

/**
 * Generate every due period (one template, or all active templates).
 * Per template the whole catch-up runs under an advisory lock held in
 * an outer transaction while createInvoiceDirect runs its own — the
 * same door-lock pattern as src/app/api/estimates/route.ts.
 */
export async function generateDueRecurringInvoices(actor: EstimatesActor, body: any = {}) {
  const templateId = str(body.templateId || body.id) || null;
  const asOfRaw = parseOptionalDate(body.asOf, "asOf");
  // M-3: never generate future periods early — cap asOf at today (PKT).
  const today = pktDayStart(new Date());
  const asOf = asOfRaw && pktDayStart(asOfRaw) < today ? pktDayStart(asOfRaw) : today;

  const where: any = { status: "active", nextRunDate: { lte: asOf } };
  if (templateId) where.id = templateId;
  const due = await db.recurringInvoiceTemplate.findMany({
    where,
    include: { items: { orderBy: { sortOrder: "asc" } } },
    orderBy: { nextRunDate: "asc" },
    take: 200,
  });
  if (templateId && due.length === 0) {
    const exists = await db.recurringInvoiceTemplate.findUnique({
      where: { id: templateId },
      select: { id: true, templateNumber: true, status: true, nextRunDate: true },
    });
    if (!exists) throw new EstimatesError(404, "Recurring invoice template not found.");
    return {
      generated: [],
      failures: [],
      message: `Template ${exists.templateNumber} is ${exists.status} and not due (next run ${periodKeyOf(new Date(exists.nextRunDate))}).`,
    };
  }

  const generated: GeneratedPeriod[] = [];
  const failures: Array<{ templateNumber: string; periodKey: string; error: string }> = [];

  for (const stub of due) {
    await db.$transaction(
      async (tx: any) => {
        await tx.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtext($1))`,
          `recurring:${stub.id}`
        );
        // Re-read inside the lock: another generate may have advanced it.
        let template = await db.recurringInvoiceTemplate.findUnique({
          where: { id: stub.id },
          include: { items: { orderBy: { sortOrder: "asc" } } },
        });
        if (!template || template.status !== "active") return;
        const anchorDay = pktParts(template.startDate).day;
        let periods = 0;
        while (
          template.status === "active" &&
          pktDayStart(new Date(template.nextRunDate)).getTime() <= asOf.getTime() &&
          periods < MAX_PERIODS_PER_CALL
        ) {
          const scheduledFor = pktDayStart(new Date(template.nextRunDate));
          if (template.endDate && scheduledFor.getTime() > pktDayStart(new Date(template.endDate)).getTime()) {
            template = await db.recurringInvoiceTemplate.update({
              where: { id: template.id },
              data: { status: "ended" },
              include: { items: { orderBy: { sortOrder: "asc" } } },
            });
            break;
          }
          try {
            generated.push(await generateOnePeriod(actor, template, scheduledFor));
          } catch (e: any) {
            failures.push({
              templateNumber: template.templateNumber,
              periodKey: periodKeyOf(scheduledFor),
              error: String(e?.message || e),
            });
            break; // do not advance past a failed period
          }
          periods += 1;
          const next = advanceSchedule(
            scheduledFor,
            template.frequency,
            template.intervalCount,
            anchorDay
          );
          const ended =
            template.endDate && next.getTime() > pktDayStart(new Date(template.endDate)).getTime();
          template = await db.recurringInvoiceTemplate.update({
            where: { id: template.id },
            data: {
              nextRunDate: next,
              lastRunDate: scheduledFor,
              ...(ended ? { status: "ended" } : {}),
            },
            include: { items: { orderBy: { sortOrder: "asc" } } },
          });
        }
      },
      { maxWait: 10000, timeout: 60000 }
    );
  }

  return {
    generated,
    failures,
    generatedCount: generated.length,
    totalAmount: round2(generated.reduce((s, g) => s + g.amount, 0)),
  };
}
