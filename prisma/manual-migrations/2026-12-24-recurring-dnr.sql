-- =====================================================================
-- Build 23 — Recurring Invoices + Delivery Note Return (2026-12-24)
-- VIDEO-REVIEW items 1, 2, 4. PROPOSED SQL ONLY: the sales agent owns
-- prisma/schema.prisma; nothing here has been applied anywhere.
-- Idempotent + additive: safe to re-run, no existing table is altered
-- (Invoice / DeliveryChallan links are scalar ids + FKs declared on
-- the NEW tables only, so no back-relation churn on sales models;
-- the Prisma snippet in build-23-recurring.md mirrors this).
-- Apply BEFORE deploying the build-23 code, then `prisma generate`
-- in the deploy environment (same caveat as 2026-12-18 estimates).
-- =====================================================================

BEGIN;

-- ---------------------------------------------------------------------
-- Recurring invoice templates (RIN-YYYY-NNNN)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "RecurringInvoiceTemplate" (
  "id"             TEXT PRIMARY KEY,
  "templateNumber" TEXT NOT NULL UNIQUE,          -- RIN-YYYY-NNNN
  "customerId"     TEXT REFERENCES "Customer"("id") ON DELETE SET NULL,
  "customerName"   TEXT NOT NULL,
  "title"          TEXT NOT NULL,
  "status"         TEXT NOT NULL DEFAULT 'active', -- active | paused | ended
  "frequency"      TEXT NOT NULL DEFAULT 'monthly',-- weekly | monthly | quarterly | yearly
  "intervalCount"  INTEGER NOT NULL DEFAULT 1,     -- every N periods
  "startDate"      TIMESTAMP(3) NOT NULL,          -- 00:00 PKT of first period day
  "endDate"        TIMESTAMP(3),                   -- last period day (PKT), null = open-ended
  "nextRunDate"    TIMESTAMP(3) NOT NULL,          -- next period day (00:00 PKT)
  "lastRunDate"    TIMESTAMP(3),
  "dueDays"        INTEGER NOT NULL DEFAULT 0,     -- invoice dueDate = period + dueDays
  "totalAmount"    DOUBLE PRECISION NOT NULL DEFAULT 0, -- server-recomputed from items
  "notes"          TEXT,
  "createdById"    TEXT,
  "createdByName"  TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "RecurringInvoiceTemplate_status_nextRunDate_idx"
  ON "RecurringInvoiceTemplate" ("status", "nextRunDate");
CREATE INDEX IF NOT EXISTS "RecurringInvoiceTemplate_customerId_idx"
  ON "RecurringInvoiceTemplate" ("customerId");

CREATE TABLE IF NOT EXISTS "RecurringInvoiceItem" (
  "id"          TEXT PRIMARY KEY,
  "templateId"  TEXT NOT NULL REFERENCES "RecurringInvoiceTemplate"("id") ON DELETE CASCADE,
  -- Carried for when sales adds productId to InvoiceItem lines;
  -- generation is free-text until then. No FK: product may be merged/
  -- deleted without breaking the template (validated at write time).
  "productId"   TEXT,
  "description" TEXT NOT NULL,
  "unit"        TEXT NOT NULL DEFAULT 'job',
  "quantity"    DOUBLE PRECISION NOT NULL DEFAULT 1,
  "unitRate"    DOUBLE PRECISION NOT NULL DEFAULT 0,
  "amount"      DOUBLE PRECISION NOT NULL DEFAULT 0,
  "category"    TEXT,
  "section"     TEXT,
  "sortOrder"   INTEGER NOT NULL DEFAULT 0,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "RecurringInvoiceItem_templateId_sortOrder_idx"
  ON "RecurringInvoiceItem" ("templateId", "sortOrder");

-- One row per generated period. UNIQUE(templateId, periodKey) is the
-- idempotency key: a period can never bill twice, whatever retries.
CREATE TABLE IF NOT EXISTS "RecurringInvoiceRun" (
  "id"              TEXT PRIMARY KEY,
  "templateId"      TEXT NOT NULL REFERENCES "RecurringInvoiceTemplate"("id") ON DELETE CASCADE,
  "periodKey"       TEXT NOT NULL,               -- PKT period day YYYY-MM-DD
  "scheduledFor"    TIMESTAMP(3) NOT NULL,       -- 00:00 PKT of periodKey
  "status"          TEXT NOT NULL DEFAULT 'generating', -- generating | generated | failed
  "invoiceId"       TEXT UNIQUE REFERENCES "Invoice"("id") ON DELETE SET NULL,
  "invoiceNumber"   TEXT,
  "amount"          DOUBLE PRECISION NOT NULL DEFAULT 0,
  "error"           TEXT,
  "generatedByName" TEXT,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RecurringInvoiceRun_templateId_periodKey_key"
    UNIQUE ("templateId", "periodKey")
);
CREATE INDEX IF NOT EXISTS "RecurringInvoiceRun_templateId_scheduledFor_idx"
  ON "RecurringInvoiceRun" ("templateId", "scheduledFor" DESC);

-- ---------------------------------------------------------------------
-- Delivery Note Returns (DNR-YYYY-NNNN) — physical return document.
-- No money columns beyond line value snapshot: credit note / AR stay
-- in Sales Return (ReturnsService), by design.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "DeliveryNoteReturn" (
  "id"             TEXT PRIMARY KEY,
  "returnNumber"   TEXT NOT NULL UNIQUE,          -- DNR-YYYY-NNNN
  "customerId"     TEXT REFERENCES "Customer"("id") ON DELETE SET NULL,
  "customerName"   TEXT NOT NULL,
  "challanId"      TEXT REFERENCES "DeliveryChallan"("id") ON DELETE SET NULL,
  "invoiceId"      TEXT REFERENCES "Invoice"("id") ON DELETE SET NULL,
  "siteAddress"    TEXT,
  "status"         TEXT NOT NULL DEFAULT 'draft', -- draft | received | cancelled
  "reason"         TEXT NOT NULL,
  "notes"          TEXT,
  "totalAmount"    DOUBLE PRECISION NOT NULL DEFAULT 0,
  "receivedAt"     TIMESTAMP(3),
  "receivedByName" TEXT,
  "createdById"    TEXT,
  "createdByName"  TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "DeliveryNoteReturn_status_createdAt_idx"
  ON "DeliveryNoteReturn" ("status", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "DeliveryNoteReturn_customerId_idx"
  ON "DeliveryNoteReturn" ("customerId");
CREATE INDEX IF NOT EXISTS "DeliveryNoteReturn_challanId_idx"
  ON "DeliveryNoteReturn" ("challanId");
CREATE INDEX IF NOT EXISTS "DeliveryNoteReturn_invoiceId_idx"
  ON "DeliveryNoteReturn" ("invoiceId");

CREATE TABLE IF NOT EXISTS "DeliveryNoteReturnItem" (
  "id"             TEXT PRIMARY KEY,
  "returnId"       TEXT NOT NULL REFERENCES "DeliveryNoteReturn"("id") ON DELETE CASCADE,
  "productId"      TEXT,                          -- no FK, see RecurringInvoiceItem note
  "description"    TEXT NOT NULL,
  "unit"           TEXT NOT NULL DEFAULT 'job',
  "quantity"       DOUBLE PRECISION NOT NULL DEFAULT 1,
  "unitRate"       DOUBLE PRECISION NOT NULL DEFAULT 0,
  "amount"         DOUBLE PRECISION NOT NULL DEFAULT 0,
  "condition"      TEXT NOT NULL DEFAULT 'restockable', -- restockable | damaged
  -- Filled at receive: qty actually put back into stock (capped at
  -- proven stock-out for the source; 0 = received, no stock moved).
  "restockedQty"   DOUBLE PRECISION NOT NULL DEFAULT 0,
  "stockTrailNote" TEXT,
  "sortOrder"      INTEGER NOT NULL DEFAULT 0,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "DeliveryNoteReturnItem_returnId_sortOrder_idx"
  ON "DeliveryNoteReturnItem" ("returnId", "sortOrder");
CREATE INDEX IF NOT EXISTS "DeliveryNoteReturnItem_productId_idx"
  ON "DeliveryNoteReturnItem" ("productId");

-- WCC / MIR sales listing needs NO schema change (reads ProjectDocument
-- kind wcc|mir + ProjectMaterialRequest MIR fields).

COMMIT;
