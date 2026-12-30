-- Sales flow 2026-12-24 (modules 01+02+21): sale orders, product-linked
-- estimate/challan/invoice lines, one-time invoice stock deduction markers,
-- DC-after-invoice, validated returns document, Mine/All creator ids.
-- Additive + idempotent. Apply BEFORE deploying code that reads these
-- columns, then `prisma generate`. No backfill: legacy invoices never
-- deducted stock (qtyDeducted=0) so returns against them cannot restock.
BEGIN;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "createdById" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "saleOrderId" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "stockDeductedAt" TIMESTAMP(3);
ALTER TABLE "Estimate" ADD COLUMN IF NOT EXISTS "sourceJobId" TEXT;
ALTER TABLE "EstimateItem" ADD COLUMN IF NOT EXISTS "productId" TEXT;
ALTER TABLE "EstimateItem" ADD COLUMN IF NOT EXISTS "qtyInvoiced" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "EstimateItem" ADD COLUMN IF NOT EXISTS "qtyDelivered" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "DeliveryChallan" ADD COLUMN IF NOT EXISTS "sourceInvoiceId" TEXT;
ALTER TABLE "DeliveryChallan" ADD COLUMN IF NOT EXISTS "saleOrderId" TEXT;
ALTER TABLE "DeliveryChallan" ADD COLUMN IF NOT EXISTS "stockDeducted" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "DeliveryChallan" ADD COLUMN IF NOT EXISTS "deliveryDate" TIMESTAMP(3);
ALTER TABLE "DeliveryChallanItem" ADD COLUMN IF NOT EXISTS "productId" TEXT;
ALTER TABLE "DeliveryChallanItem" ADD COLUMN IF NOT EXISTS "sourceItemId" TEXT;
ALTER TABLE "DeliveryChallanItem" ADD COLUMN IF NOT EXISTS "qtyInvoiced" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "InvoiceItem" ADD COLUMN IF NOT EXISTS "productId" TEXT;
ALTER TABLE "InvoiceItem" ADD COLUMN IF NOT EXISTS "sourceItemId" TEXT;
ALTER TABLE "InvoiceItem" ADD COLUMN IF NOT EXISTS "qtyDeducted" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "InvoiceItem" ADD COLUMN IF NOT EXISTS "qtyReturned" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "InvoiceItem" ADD COLUMN IF NOT EXISTS "qtyDelivered" DOUBLE PRECISION NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "SaleOrder" (
  "id" TEXT PRIMARY KEY, "orderNumber" TEXT NOT NULL UNIQUE,
  "estimateId" TEXT, "customerId" TEXT, "customerName" TEXT NOT NULL,
  "siteAddress" TEXT, "status" TEXT NOT NULL DEFAULT 'confirmed',
  "notes" TEXT, "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "costTotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "totalAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "createdById" TEXT, "createdByName" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS "SaleOrderItem" (
  "id" TEXT PRIMARY KEY, "saleOrderId" TEXT NOT NULL, "productId" TEXT,
  "sourceItemId" TEXT, "description" TEXT NOT NULL,
  "unit" TEXT NOT NULL DEFAULT 'job', "quantity" DOUBLE PRECISION NOT NULL DEFAULT 1,
  "unitRate" DOUBLE PRECISION NOT NULL DEFAULT 0, "costRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "amount" DOUBLE PRECISION NOT NULL DEFAULT 0, "costAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "category" TEXT, "section" TEXT,
  "qtyInvoiced" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "qtyDelivered" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS "SalesReturn" (
  "id" TEXT PRIMARY KEY, "returnNumber" TEXT NOT NULL UNIQUE,
  "invoiceId" TEXT NOT NULL, "customerId" TEXT, "customerName" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'posted', "reason" TEXT NOT NULL,
  "creditNoteNumber" TEXT, "journalEntryId" TEXT,
  "netAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "totalAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "createdById" TEXT, "createdByName" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS "SalesReturnItem" (
  "id" TEXT PRIMARY KEY, "salesReturnId" TEXT NOT NULL, "invoiceItemId" TEXT,
  "productId" TEXT, "description" TEXT NOT NULL,
  "quantity" DOUBLE PRECISION NOT NULL DEFAULT 1,
  "unitPrice" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "amount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "restocked" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DO $$ BEGIN
  ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_saleOrderId_fkey" FOREIGN KEY ("saleOrderId") REFERENCES "SaleOrder"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Estimate" ADD CONSTRAINT "Estimate_sourceJobId_fkey" FOREIGN KEY ("sourceJobId") REFERENCES "Job"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "EstimateItem" ADD CONSTRAINT "EstimateItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "DeliveryChallan" ADD CONSTRAINT "DeliveryChallan_sourceInvoiceId_fkey" FOREIGN KEY ("sourceInvoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "DeliveryChallan" ADD CONSTRAINT "DeliveryChallan_saleOrderId_fkey" FOREIGN KEY ("saleOrderId") REFERENCES "SaleOrder"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "DeliveryChallanItem" ADD CONSTRAINT "DeliveryChallanItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "InvoiceItem" ADD CONSTRAINT "InvoiceItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SaleOrder" ADD CONSTRAINT "SaleOrder_estimateId_fkey" FOREIGN KEY ("estimateId") REFERENCES "Estimate"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SaleOrder" ADD CONSTRAINT "SaleOrder_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SaleOrderItem" ADD CONSTRAINT "SaleOrderItem_saleOrderId_fkey" FOREIGN KEY ("saleOrderId") REFERENCES "SaleOrder"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SaleOrderItem" ADD CONSTRAINT "SaleOrderItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SalesReturn" ADD CONSTRAINT "SalesReturn_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SalesReturnItem" ADD CONSTRAINT "SalesReturnItem_salesReturnId_fkey" FOREIGN KEY ("salesReturnId") REFERENCES "SalesReturn"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "SalesReturnItem" ADD CONSTRAINT "SalesReturnItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "Invoice_saleOrderId_idx" ON "Invoice"("saleOrderId");
CREATE INDEX IF NOT EXISTS "Invoice_createdById_createdAt_idx" ON "Invoice"("createdById","createdAt" DESC);
CREATE INDEX IF NOT EXISTS "Estimate_createdById_createdAt_idx" ON "Estimate"("createdById","createdAt" DESC);
CREATE INDEX IF NOT EXISTS "Estimate_sourceJobId_idx" ON "Estimate"("sourceJobId");
CREATE INDEX IF NOT EXISTS "EstimateItem_productId_idx" ON "EstimateItem"("productId");
CREATE INDEX IF NOT EXISTS "DeliveryChallan_sourceInvoiceId_idx" ON "DeliveryChallan"("sourceInvoiceId");
CREATE INDEX IF NOT EXISTS "DeliveryChallan_saleOrderId_idx" ON "DeliveryChallan"("saleOrderId");
CREATE INDEX IF NOT EXISTS "DeliveryChallan_createdById_createdAt_idx" ON "DeliveryChallan"("createdById","createdAt" DESC);
CREATE INDEX IF NOT EXISTS "DeliveryChallanItem_productId_idx" ON "DeliveryChallanItem"("productId");
CREATE INDEX IF NOT EXISTS "InvoiceItem_productId_idx" ON "InvoiceItem"("productId");
CREATE INDEX IF NOT EXISTS "SaleOrder_status_createdAt_idx" ON "SaleOrder"("status","createdAt" DESC);
CREATE INDEX IF NOT EXISTS "SaleOrder_customerId_idx" ON "SaleOrder"("customerId");
CREATE INDEX IF NOT EXISTS "SaleOrder_estimateId_idx" ON "SaleOrder"("estimateId");
CREATE INDEX IF NOT EXISTS "SaleOrder_createdById_createdAt_idx" ON "SaleOrder"("createdById","createdAt" DESC);
CREATE INDEX IF NOT EXISTS "SaleOrderItem_saleOrderId_sortOrder_idx" ON "SaleOrderItem"("saleOrderId","sortOrder");
CREATE INDEX IF NOT EXISTS "SaleOrderItem_productId_idx" ON "SaleOrderItem"("productId");
CREATE INDEX IF NOT EXISTS "SalesReturn_invoiceId_createdAt_idx" ON "SalesReturn"("invoiceId","createdAt" DESC);
CREATE INDEX IF NOT EXISTS "SalesReturn_customerId_idx" ON "SalesReturn"("customerId");
CREATE INDEX IF NOT EXISTS "SalesReturnItem_salesReturnId_idx" ON "SalesReturnItem"("salesReturnId");
CREATE INDEX IF NOT EXISTS "SalesReturnItem_productId_idx" ON "SalesReturnItem"("productId");
CREATE INDEX IF NOT EXISTS "SalesReturnItem_invoiceItemId_idx" ON "SalesReturnItem"("invoiceItemId");
COMMIT;
