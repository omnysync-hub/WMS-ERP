import { pktParts } from "@/lib/pktTime";

type SequenceClient = {
  // Present on a Prisma transaction client; used for the advisory lock below.
  $executeRawUnsafe?: (query: string, ...values: any[]) => Promise<any>;
  companySettings: {
    findFirst: (args?: any) => Promise<any>;
    update: (args: any) => Promise<any>;
  };
  invoice?: {
    findMany?: (args?: any) => Promise<any>;
    findFirst?: (args?: any) => Promise<any>;
    findUnique?: (args?: any) => Promise<any>;
  };
};

/**
 * The ONE customer-invoice series for the whole ERP (2026-12-18 numbering
 * unification): direct, estimate-converted, project (progress/final/
 * retention) and job (finalize / manual tax invoice) invoices all draw
 * `INV-YYYY-NNNN` from here — prefix/padding from CompanySettings (INV / 4
 * in production), serial from the CompanySettings counter
 * (`invoiceNextNumber`, next = 8 in production at unification; never reset
 * or renumbered here, existing invoices keep their numbers forever).
 *
 * Callers MUST pass their transaction client (`tx`): the advisory lock and
 * the counter bump then commit/roll back with the invoice row itself, so a
 * failed invoice never burns a serial and two concurrent invoices can
 * never draw the same one. Passing the bare Prisma client still returns a
 * number, but the lock is released immediately (autocommit) and the
 * read-modify-write below is no longer serialised.
 */
export class DocumentSequenceService {
  static async nextInvoiceNumber(db: SequenceClient, issuedAt: Date = new Date()): Promise<string> {
    // Serialise every invoice allocation in the ERP for the rest of the
    // caller's transaction. Without this, two concurrent transactions read
    // the same invoiceNextNumber, both skip the same used numbers, and one
    // dies on the invoiceNumber unique constraint (or worse, both update
    // the counter to the same value). Same lock pattern as the BOQ->PR
    // claim in /api/projects.
    if (db.$executeRawUnsafe) {
      await db.$executeRawUnsafe(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        "wms:invoice-sequence"
      );
    }
    const current = await db.companySettings.findFirst();
    if (!current) throw new Error("Company accounting setup is incomplete: invoice numbering is not configured.");

    const prefix = String(current.invoicePrefix || "INV").trim().toUpperCase();
    const padding = Math.min(10, Math.max(3, Number(current.invoiceNumberPadding) || 4));
    // The serial's year is the Pakistan calendar year of issue — a serial
    // generated in the first hours of Jan 1 PKT must carry the new year.
    const year = pktParts(issuedAt).year;

    let seq = Math.max(1, Number(current.invoiceNextNumber) || 1);

    if (db.invoice?.findMany) {
      const existing = await db.invoice.findMany({
        where: { invoiceNumber: { startsWith: `${prefix}-${year}-` } },
        select: { invoiceNumber: true },
      });
      const usedNumbers = new Set((existing || []).map((e: any) => e.invoiceNumber));
      let candidate = `${prefix}-${year}-${String(seq).padStart(padding, "0")}`;
      while (usedNumbers.has(candidate)) {
        seq++;
        candidate = `${prefix}-${year}-${String(seq).padStart(padding, "0")}`;
      }
      await db.companySettings.update({
        where: { id: current.id },
        data: { invoiceNextNumber: seq + 1 },
      });
      return candidate;
    }

    const updated = await db.companySettings.update({
      where: { id: current.id },
      data: { invoiceNextNumber: { increment: 1 } },
    });
    const sequence = Math.max(1, Number(updated.invoiceNextNumber) - 1);
    return `${prefix}-${year}-${String(sequence).padStart(padding, "0")}`;
  }
}
