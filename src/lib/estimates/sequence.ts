import { pktParts } from "@/lib/pktTime";

/**
 * Persistent PREFIX-YYYY-NNNN numbering for the estimates flow
 * (EST / DC / REC), following the DocumentSequence advisory-lock
 * pattern in src/lib/sequenceUtils.ts (generateCodeMultiSource with
 * persistent=true): inside the caller's transaction we take a
 * transaction-level advisory lock for the prefix, scan every table
 * that can carry the number, and advance the DocumentSequence
 * counter (key "EST-2026") so a deleted/purged highest document can
 * never cause its number to be reissued. The year is the Pakistan
 * calendar year. A rolled-back transaction rolls the counter back
 * too, so a failed save does not burn a number.
 *
 * MUST be called with a transaction client.
 */
export async function nextDocumentNumber(
  tx: any,
  prefix: "EST" | "DC" | "REC" | "SO" | "SR",
  sources: { model: string; field: string }[],
  forDate: Date = new Date()
): Promise<string> {
  const year = pktParts(forDate).year;
  const yearPrefix = `${prefix}-${year}-`;
  await tx.$executeRawUnsafe(
    `SELECT pg_advisory_xact_lock(hashtext($1))`,
    `seq:${prefix}`
  );
  const re = new RegExp(`^${prefix}-${year}-(\\d+)$`);
  let seq = 1;
  for (const { model, field } of sources) {
    const rows: any[] = await tx[model].findMany({
      where: { [field]: { startsWith: yearPrefix } },
      select: { [field]: true },
    });
    for (const r of rows) {
      const m = String(r[field] || "").match(re);
      if (m) seq = Math.max(seq, parseInt(m[1], 10) + 1);
    }
  }
  const key = `${prefix}-${year}`;
  const storedRows: any[] = await tx.$queryRawUnsafe(
    `SELECT "lastValue" FROM "DocumentSequence" WHERE "key" = $1`,
    key
  );
  const stored = storedRows.length ? Number(storedRows[0].lastValue) || 0 : 0;
  seq = Math.max(seq, stored + 1);
  await tx.$executeRawUnsafe(
    `INSERT INTO "DocumentSequence" ("id", "key", "lastValue", "updatedAt")
     VALUES (gen_random_uuid()::text, $1, $2, CURRENT_TIMESTAMP)
     ON CONFLICT ("key") DO UPDATE
       SET "lastValue" = GREATEST("DocumentSequence"."lastValue", EXCLUDED."lastValue"),
           "updatedAt" = CURRENT_TIMESTAMP`,
    key,
    seq
  );
  return `${yearPrefix}${String(seq).padStart(4, "0")}`;
}

export function nextEstimateNumber(tx: any): Promise<string> {
  return nextDocumentNumber(tx, "EST", [
    { model: "estimate", field: "estimateNumber" },
  ]);
}

export function nextChallanNumber(tx: any): Promise<string> {
  return nextDocumentNumber(tx, "DC", [
    { model: "deliveryChallan", field: "challanNumber" },
  ]);
}

/**
 * REC numbers also live on CustomerLedgerEntry.documentNumber (the
 * older receipt paths), so scan both carriers — same multi-source
 * reasoning as generateCustomerReceiptNumber in sequenceUtils.ts.
 */
export function nextReceiptNumber(tx: any): Promise<string> {
  return nextDocumentNumber(tx, "REC", [
    { model: "customerPayment", field: "receiptNumber" },
    { model: "customerLedgerEntry", field: "documentNumber" },
  ]);
}

export function nextSaleOrderNumber(tx: any): Promise<string> {
  return nextDocumentNumber(tx, "SO", [
    { model: "saleOrder", field: "orderNumber" },
  ]);
}

export function nextSalesReturnNumber(tx: any): Promise<string> {
  return nextDocumentNumber(tx, "SR", [
    { model: "salesReturn", field: "returnNumber" },
  ]);
}
