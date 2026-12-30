import { pktParts } from "@/lib/pktTime";

/**
 * PREFIX-YYYY-NNNN numbering for the sales documents added 2026-12-24
 * (RIN recurring-invoice templates, DNR delivery note returns).
 * Same DocumentSequence advisory-lock pattern as
 * src/lib/estimates/sequence.ts (EST/DC/REC) — duplicated here only
 * because that file's prefix union is owned by the sales-flow agent;
 * fold RIN/DNR into it when convenient and delete this file.
 * MUST be called with a transaction client.
 */
export async function nextSalesDocNumber(
  tx: any,
  prefix: "RIN" | "DNR",
  model: string,
  field: string,
  forDate: Date = new Date()
): Promise<string> {
  const year = pktParts(forDate).year;
  const yearPrefix = `${prefix}-${year}-`;
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `seq:${prefix}`);
  const re = new RegExp(`^${prefix}-${year}-(\\d+)$`);
  let seq = 1;
  const rows: any[] = await tx[model].findMany({
    where: { [field]: { startsWith: yearPrefix } },
    select: { [field]: true },
  });
  for (const r of rows) {
    const m = String(r[field] || "").match(re);
    if (m) seq = Math.max(seq, parseInt(m[1], 10) + 1);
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
