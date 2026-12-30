import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { pktParts } from "@/lib/pktTime";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Sequential code generator (PREFIX-YYYY-0001).
 *
 * Race safety: when called with a transaction client, it takes a Postgres transaction-level
 * advisory lock for this prefix, so two saves running at the same moment are serialised and
 * cannot pick the same number (the lock is held until that transaction commits). The unique
 * index on the field is the final guard. Callers outside a transaction should use
 * withSequenceLock() (or retry on P2002).
 */
async function generateCode(
  prefix: string,
  model: string,
  field: string,
  padLength: number = 4,
  db: Db = prisma
): Promise<string> {
  const delegate: any = (db as any)[model];
  const currentYear = pktParts().year; // Pakistan calendar year (server clock is UTC)
  const yearPrefix = `${prefix}-${currentYear}-`;

  if (db !== prisma) {
    await (db as any).$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `seq:${prefix}`);
  }

  // Highest number already used this year (not "latest created", which can be out of order).
  const rows: any[] = await delegate.findMany({
    where: { [field]: { startsWith: yearPrefix } },
    select: { [field]: true },
  });
  let seq = 1;
  const re = new RegExp(`^${prefix.replace(/[-]/g, "\\-")}-\\d+-(\\d+)$`);
  for (const r of rows) {
    const m = String(r[field] || "").match(re);
    if (m) {
      const n = parseInt(m[1], 10);
      if (!isNaN(n) && n >= seq) seq = n + 1;
    }
  }

  let code = `${yearPrefix}${String(seq).padStart(padLength, "0")}`;
  while (await delegate.findFirst({ where: { [field]: code }, select: { id: true } })) {
    seq++;
    code = `${yearPrefix}${String(seq).padStart(padLength, "0")}`;
  }
  return code;
}

/** True when a Prisma error is a unique-constraint clash. */
export function isUniqueViolation(err: any): boolean {
  return err?.code === "P2002";
}

export async function generateJobNumber(db: Db = prisma): Promise<string> {
  return generateCode("JOB", "job", "jobNumber", 4, db);
}

export async function generatePoNumber(db: Db = prisma): Promise<string> {
  return generateCode("PO", "purchaseOrder", "poNumber", 4, db);
}

export async function generatePrNumber(db: Db = prisma): Promise<string> {
  return generateCode("PR", "purchaseRequisition", "prNumber", 4, db);
}

/** Purchase requisitions raised from a project BOQ keep their own PR-PRJ- series. */
export async function generateProjectPrNumber(db: Db = prisma): Promise<string> {
  return generateCode("PR-PRJ", "purchaseRequisition", "prNumber", 4, db);
}

export async function generateRfqNumber(db: Db = prisma): Promise<string> {
  return generateCode("RFQ", "requestForQuotation", "rfqNumber", 4, db);
}

export async function generateGrnNumber(db: Db = prisma): Promise<string> {
  return generateCode("GRN", "goodsReceipt", "grnNumber", 4, db);
}

/** Supplier bill reference (stored in the unique SupplierInvoice.referenceNumber field). */
export async function generateSupplierInvoiceNumber(db: Db = prisma): Promise<string> {
  return generateCode("VINV", "supplierInvoice", "referenceNumber", 4, db);
}

export async function generateSupplierPaymentNumber(db: Db = prisma): Promise<string> {
  // Multi-source: accounts-path payments carry SPAY on the vendor ledger /
  // journal voucherNumber without a SupplierPayment row (QA vouchers D3).
  return generateSupplierPaymentNumberMulti(db);
}

/** Branch stock transfer number (StockTransfer.transferNumber, TRF-YYYY-NNNN). */
export async function generateTransferNumber(db: Db = prisma): Promise<string> {
  return generateCode("TRF", "stockTransfer", "transferNumber", 4, db);
}

export async function generateProjectCode(): Promise<string> {
  // The Project model's code field is `projectNumber` (unique). Passing
  // "projectCode" here made every project creation fail with a Prisma
  // validation error (found by the 2026-11-17 role-check battery).
  return generateCode("PRJ", "project", "projectNumber", 4);
}

/**
 * Multi-source sequence: the next PREFIX-YYYY-NNNN considering EVERY table
 * that can carry the number. SPAY is the cautionary tale (QA vouchers D3):
 * the accounts vendor-payment path generated SPAY from SupplierPayment but
 * never created a SupplierPayment row, so every payment reused
 * SPAY-2026-0001. Scanning all carriers + the advisory lock fixes it
 * whichever path posts next.
 */
async function generateCodeMultiSource(
  prefix: string,
  sources: { model: string; field: string }[],
  db: Db,
  forDate: Date = new Date(),
  persistent = false
): Promise<string> {
  const year = pktParts(forDate).year; // PKT calendar year of the voucher
  const yearPrefix = `${prefix}-${year}-`;
  if (db !== prisma) {
    await (db as any).$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `seq:${prefix}`);
  }
  const re = new RegExp(`^${prefix.replace(/[-]/g, "\\-")}-${year}-(\\d+)$`);
  let seq = 1;
  for (const { model, field } of sources) {
    const rows: any[] = await (db as any)[model].findMany({
      where: { [field]: { startsWith: yearPrefix } },
      select: { [field]: true },
    });
    for (const r of rows) {
      const m = String(r[field] || "").match(re);
      if (m) seq = Math.max(seq, parseInt(m[1], 10) + 1);
    }
  }
  if (persistent) {
    // Deep-audit 2026-12-16 accounts D9: max(existing)+1 reissues a
    // voucher number after the highest voucher is purged/restored away.
    // A persistent counter (DocumentSequence) only moves forward: the
    // next number is max(scanned max, counter) + 1, and the counter is
    // advanced inside the same transaction (advisory lock above
    // serialises concurrent issuers of this prefix). A rolled-back
    // transaction also rolls the counter back, so a failed posting does
    // not burn a number.
    const key = `${prefix}-${year}`;
    const rows: any[] = await (db as any).$queryRawUnsafe(
      `SELECT "lastValue" FROM "DocumentSequence" WHERE "key" = $1`,
      key
    );
    const stored = rows.length ? Number(rows[0].lastValue) || 0 : 0;
    seq = Math.max(seq, stored + 1);
    await (db as any).$executeRawUnsafe(
      `INSERT INTO "DocumentSequence" ("id", "key", "lastValue", "updatedAt")
       VALUES (gen_random_uuid()::text, $1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT ("key") DO UPDATE
         SET "lastValue" = GREATEST("DocumentSequence"."lastValue", EXCLUDED."lastValue"),
             "updatedAt" = CURRENT_TIMESTAMP`,
      key,
      seq
    );
  }
  return `${yearPrefix}${String(seq).padStart(4, "0")}`;
}

/** Supplier payment number, unique across procurement + accounts paths. */
export async function generateSupplierPaymentNumberMulti(db: Db, forDate: Date = new Date()): Promise<string> {
  return generateCodeMultiSource(
    "SPAY",
    [
      { model: "supplierPayment", field: "paymentNumber" },
      { model: "vendorLedgerEntry", field: "documentNumber" },
      { model: "journalEntry", field: "voucherNumber" },
    ],
    db,
    forDate,
    true
  );
}

/** General-voucher series stored on JournalEntry.voucherNumber. */
export type VoucherPrefix = "JV" | "CRV" | "CPV" | "CV" | "RV" | "SPAY" | "TV";

export async function generateVoucherNumber(
  prefix: VoucherPrefix,
  db: Db,
  forDate: Date = new Date()
): Promise<string> {
  if (prefix === "SPAY") return generateSupplierPaymentNumberMulti(db, forDate);
  return generateCodeMultiSource(prefix, [{ model: "journalEntry", field: "voucherNumber" }], db, forDate, true);
}

/** Customer receipt document number (REC-YYYY-NNNN), replacing REC-<epoch>. */
export async function generateCustomerReceiptNumber(db: Db, forDate: Date = new Date()): Promise<string> {
  return generateCodeMultiSource(
    "REC",
    [{ model: "customerLedgerEntry", field: "documentNumber" }],
    db,
    forDate,
    true
  );
}
