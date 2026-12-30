import type { Account, Prisma } from "@prisma/client";
import { AccountMappingService } from "./AccountMappingService";
import { AccountsPostingService } from "./AccountsPostingService";
import { SubLedgerService } from "./SubLedgerService";

type Tx = Prisma.TransactionClient;

/** How the customer paid. Each mode posts to its own cash/bank ledger. */
export type ReceiptMode = "cash" | "bank" | "wallet";

const MODE_ROLE: Record<ReceiptMode, string> = {
  cash: "customer_payment_receiving", // 11101 Cash on Hand
  bank: "customer_payment_bank", // 11103 Operating Bank
  wallet: "customer_payment_wallet", // 11104 JazzCash / Easypaisa
};

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Customer receipts, customer advances and advance adjustment ("Accounts Linking" items 2 and 4).
 *
 *   Receipt against an invoice : Dr Cash/Bank/Wallet         / Cr 11201 AR
 *   Receipt with NO invoice    : Dr Cash/Bank/Wallet         / Cr 21105 Customer Advances
 *   Invoice raised later       : Dr 21105 Customer Advances  / Cr 11201 AR   (refType customer_payment)
 *
 * Advance adjustments are posted with refType "customer_payment" against the invoice, so every
 * existing "paid to date / outstanding" calculation (and receipt reversal) already counts them.
 */
export class CustomerReceiptService {
  /** Receipt mode from a free-text payment method (cash, bank_transfer, cheque, card, jazzcash ...). */
  static modeFromPaymentMethod(method?: string | null): ReceiptMode {
    const m = String(method || "").toLowerCase();
    if (/wallet|jazz|easypaisa|easy\s*paisa|sadapay|nayapay|raast/.test(m)) return "wallet";
    if (/bank|transfer|cheque|check|card|online|ibft|pos_card|wire/.test(m)) return "bank";
    return "cash";
  }

  /**
   * The ledger a receipt is debited to: an explicitly chosen cash/bank account wins, otherwise the
   * account mapped for the receipt mode.
   */
  static async receivingAccount(
    tx: Tx,
    opts: { receivingAccountCode?: string | null; mode?: ReceiptMode | null; paymentMethod?: string | null }
  ): Promise<Account> {
    if (opts.receivingAccountCode) {
      const acc = await AccountsPostingService.getCashBankAccountByCode(String(opts.receivingAccountCode), tx);
      if (!acc) throw new Error(`Receiving account ${opts.receivingAccountCode} is not an active cash/bank account.`);
      return acc;
    }
    const mode = opts.mode || this.modeFromPaymentMethod(opts.paymentMethod);
    return AccountMappingService.resolveAccount({ transactionType: MODE_ROLE[mode], prismaClient: tx });
  }

  /** Advance balance the customer still has with us (credit balance of 21105 for this customer). */
  static async availableAdvance(tx: Tx, customerId: string): Promise<number> {
    const advAcc = await AccountMappingService.resolveAccountOptional({ transactionType: "customer_advance_liability", prismaClient: tx });
    if (!advAcc) return 0;
    const agg = await tx.journalLine.aggregate({
      where: {
        accountId: advAcc.id,
        partyType: "customer",
        partyId: customerId,
        journalEntry: { status: { in: ["posted", "reversed", "reversal"] } },
      },
      _sum: { debit: true, credit: true },
    });
    return Math.max(0, r2((agg._sum.credit || 0) - (agg._sum.debit || 0)));
  }

  /**
   * Advance money that is NOT the customer's to spend on an unrelated
   * invoice (module 17 R3): unadjusted advances on open POS bookings plus
   * recorded advances of the customer's other projects (only where the
   * advance was actually credited to 21105). The pool in 21105 is fungible
   * in the GL, so without this fence a job/estimate invoice auto-consumed a
   * booking advance and the POS sale then debited 21105 a second time,
   * driving the customer's advance liability negative.
   */
  static async ringFencedAdvance(
    tx: Tx,
    customerId: string,
    opts?: { exceptProjectId?: string | null; exceptJobId?: string | null }
  ): Promise<number> {
    const bookings = await tx.posBooking.findMany({
      where: { customerId, status: { in: ["reserved", "partially_sold"] } },
      select: { advancePaid: true, advanceAdjusted: true },
    });
    let ringFenced = bookings.reduce(
      (sum, b) => sum + Math.max(0, r2((b.advancePaid || 0) - (b.advanceAdjusted || 0))),
      0
    );
    const projects = await tx.project.findMany({
      where: { customerId, ...(opts?.exceptProjectId ? { id: { not: opts.exceptProjectId } } : {}) },
      select: { id: true, advanceAmount: true, advanceAdjustedAmount: true },
    });
    for (const pr of projects) {
      const remainder = Math.max(0, r2((pr.advanceAmount || 0) - (pr.advanceAdjustedAmount || 0)));
      if (remainder <= 0.005) continue;
      const credited = await tx.journalEntry.findFirst({
        where: {
          status: { in: ["posted", "reversed", "reversal"] },
          OR: [
            { idempotencyKey: `project_advance:${pr.id}` },
            { refType: "customer_advance", refId: pr.id },
          ],
        },
        select: { id: true },
      });
      if (credited) ringFenced = r2(ringFenced + remainder);
    }
    // Job ring-fence (pass5-02 P5-1): field-collection / office advances
    // credited to 21105 for a specific job belong to THAT job's invoice.
    // Pooled per customer, Job A's collection auto-paid Job B's invoice
    // (finalized first) and left A looking uncollected. Remaining per
    // job = advance credits tagged to the job (settlement_collection /
    // settlement_handover (field collection pre-invoice, pass5 integrator
    // settlement_adjustment via its settlements, customer_advance with
    // refId = job) minus advance already adjusted against that job's
    // invoices (21105 debits in customer_payment journals). Cancelled
    // jobs release their fence; the invoice's own job is excepted.
    const advAcc = await AccountMappingService.resolveAccountOptional({
      transactionType: "customer_advance_liability",
      prismaClient: tx,
    });
    if (advAcc) {
      const jobs = await tx.job.findMany({
        where: {
          customerId,
          status: { not: "Cancelled" },
          ...(opts?.exceptJobId ? { id: { not: opts.exceptJobId } } : {}),
        },
        select: { id: true },
      });
      if (jobs.length > 0) {
        const jobIds = jobs.map((j) => j.id);
        const [settlements, jobInvoices] = await Promise.all([
          tx.hisaabSettlement.findMany({
            where: { jobId: { in: jobIds } },
            select: { id: true, jobId: true },
          }),
          tx.invoice.findMany({
            where: { jobId: { in: jobIds } },
            select: { id: true, jobId: true },
          }),
        ]);
        const settlementJob = new Map(settlements.map((s) => [s.id, s.jobId]));
        const invoiceJob = new Map(jobInvoices.map((i) => [i.id, i.jobId]));
        const refIds = [...jobIds, ...settlements.map((s) => s.id), ...jobInvoices.map((i) => i.id)];
        const lines = await tx.journalLine.findMany({
          where: {
            accountId: advAcc.id,
            partyType: "customer",
            partyId: customerId,
            journalEntry: {
              status: { in: ["posted", "reversed", "reversal"] },
              refType: {
                in: ["settlement_collection", "settlement_handover", "settlement_adjustment", "customer_advance", "customer_payment"],
              },
              refId: { in: refIds },
            },
          },
          select: {
            debit: true,
            credit: true,
            journalEntry: { select: { refType: true, refId: true } },
          },
        });
        const creditedByJob = new Map<string, number>();
        const consumedByJob = new Map<string, number>();
        for (const line of lines) {
          const refType = line.journalEntry.refType;
          const refId = line.journalEntry.refId || "";
          if (refType === "customer_payment") {
            const jobId = invoiceJob.get(refId);
            if (jobId)
              consumedByJob.set(jobId, r2((consumedByJob.get(jobId) || 0) + line.debit - line.credit));
          } else {
            const jobId =
              refType === "customer_advance" ? (jobIds.includes(refId) ? refId : null) : settlementJob.get(refId);
            if (jobId)
              creditedByJob.set(jobId, r2((creditedByJob.get(jobId) || 0) + line.credit - line.debit));
          }
        }
        for (const jobId of jobIds) {
          const remaining = r2((creditedByJob.get(jobId) || 0) - (consumedByJob.get(jobId) || 0));
          if (remaining > 0.005) ringFenced = r2(ringFenced + remaining);
        }
      }
    }
    return r2(ringFenced);
  }

  /**
   * Advance that may settle an invoice: the 21105 balance above every
   * ring-fence except the invoice's own project's. For a non-project
   * invoice this is the unrestricted advance only.
   */
  static async availableAdvanceForInvoice(
    tx: Tx,
    customerId: string,
    projectId?: string | null,
    jobId?: string | null
  ): Promise<number> {
    const [total, ringFenced] = await Promise.all([
      this.availableAdvance(tx, customerId),
      this.ringFencedAdvance(tx, customerId, {
        exceptProjectId: projectId || null,
        exceptJobId: jobId || null,
      }),
    ]);
    return Math.max(0, r2(total - ringFenced));
  }

  /** Money received before any invoice: Dr Cash/Bank / Cr 21105 Customer Advances (party = customer). */
  static async recordAdvance(
    tx: Tx,
    params: {
      customerId: string;
      amount: number;
      receivingAccount: Account;
      memo: string;
      postedBy: string;
      postedByRole?: string;
      refId?: string | null;
      documentNumber?: string;
      date?: Date;
      idempotencyKey?: string | null;
    }
  ) {
    const amount = r2(params.amount);
    if (!(amount > 0)) throw new Error("Advance amount must be greater than zero.");
    if (params.idempotencyKey) {
      // Serialize same-key retries and return the original journal WITHOUT
      // writing a second sub-ledger credit (post() alone dedupes the
      // journal; the sub-ledger row below would still duplicate).
      await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", `record_advance:${params.idempotencyKey}`);
      const existing = await tx.journalEntry.findUnique({
        where: { idempotencyKey: params.idempotencyKey },
        include: { lines: { include: { account: true } } },
      });
      if (existing) return existing;
    }
    const advAcc = await AccountMappingService.resolveAccount({ transactionType: "customer_advance_liability", prismaClient: tx });
    const journal = await AccountsPostingService.post({
      ...(params.date ? { date: params.date } : {}),
      memo: params.memo,
      refType: "customer_advance",
      refId: params.refId || params.customerId,
      postedBy: params.postedBy,
      actorRole: params.postedByRole,
      idempotencyKey: params.idempotencyKey || null,
      lines: [
        { accountId: params.receivingAccount.id, debit: amount, credit: 0 },
        { accountId: advAcc.id, debit: 0, credit: amount, partyType: "customer", partyId: params.customerId },
      ],
      tx,
    });
    await SubLedgerService.recordCustomerEntry({
      customerId: params.customerId,
      entryType: "advance",
      documentNumber: params.documentNumber || `ADV-${journal.id.slice(0, 8).toUpperCase()}`,
      journalEntryId: journal.id,
      debit: 0,
      credit: amount,
      notes: params.memo,
      postingDate: params.date,
      tx,
    });
    return journal;
  }

  /**
   * A payment that names no invoice ("on account"):
   *   1. settles the customer's open invoices, oldest first (one customer_payment voucher per invoice),
   *   1b. then open POS credit balances, oldest first — PosSale.balanceDue is
   *       reduced in the same transaction (module 17 R4: previously the GL /
   *       sub-ledger settled but the POS balance stayed collectible at the
   *       counter, so the same receivable could be collected twice),
   *   2. then any other balance the customer owes on AR (opening balances, manual debits),
   *   3. and only what is left over becomes a customer advance (Cr 21105).
   * The customer's balance comes from the customer sub-ledger (kept for every invoice / payment).
   *
   * Idempotency: when the caller supplies a key, every leg journal carries a
   * derived key and a retry returns the original result without posting,
   * settling or crediting anything twice (the key was previously accepted
   * and ignored, so a double-submit double-receipted).
   */
  static async receiveOnAccount(
    tx: Tx,
    params: { customerId: string; amount: number; receivingAccount: Account; memo: string; postedBy: string; postedByRole?: string; documentNumber: string; date?: Date; idempotencyKey?: string | null }
  ) {
    const amount = r2(params.amount);
    if (!(amount > 0)) throw new Error("Payment amount must be greater than zero.");
    // Serialize on-account receipts per customer: allocation reads the
    // sub-ledger running balance and each open invoice's paid-to-date, so
    // two concurrent receipts for the same customer could both allocate
    // against the same invoices and over-settle them.
    await tx.$executeRawUnsafe(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      `customer_receipt:${params.customerId}`
    );
    const keyPrefix = params.idempotencyKey ? `onacct:${params.customerId}:${params.idempotencyKey}` : null;
    if (keyPrefix) {
      const existing = await tx.journalEntry.findFirst({
        where: { idempotencyKey: { startsWith: `${keyPrefix}:` } },
        orderBy: { createdAt: "asc" },
        include: { lines: { include: { account: true } } },
      });
      if (existing) {
        return {
          toAr: 0,
          toAdvance: 0,
          settled: [] as { invoiceNumber: string; amount: number; source: "invoice" | "pos_sale" }[],
          journalEntryId: existing.id,
          journal: existing,
          documentNumber: params.documentNumber,
          duplicate: true,
        };
      }
    }
    // Owed = sum of the entries, NOT the last row's stored runningBalance
    // (opening/reversal rows carry 0 and can sort last — the exact value
    // SubLedgerService warns is untrustworthy; a payment after such a row
    // was misrouted to advance). QA accounts-gl low list.
    const totals = await tx.customerLedgerEntry.aggregate({
      where: { customerId: params.customerId },
      _sum: { debit: true, credit: true },
    });
    const owed = Math.max(0, r2((totals._sum.debit || 0) - (totals._sum.credit || 0)));
    let toAr = r2(Math.min(amount, owed));
    const toAdvance = r2(amount - toAr);
    const arAcc = await AccountMappingService.resolveAccount({ transactionType: "customer_payment_receivable", prismaClient: tx });
    const party = { partyType: "customer", partyId: params.customerId };
    const settled: { invoiceNumber: string; amount: number; source: "invoice" | "pos_sale" }[] = [];
    let firstJournalId: string | null = null;

    // 1. Open invoices, oldest first.
    const open = await tx.invoice.findMany({
      where: { customerId: params.customerId, status: { in: ["unpaid", "partially_paid"] } },
      orderBy: { createdAt: "asc" },
    });
    for (const inv of open) {
      if (toAr <= 0.005) break;
      const paid = await this.paidToDate(tx, inv.id);
      const outstanding = r2(inv.amount - paid);
      if (outstanding <= 0.005) continue;
      const part = r2(Math.min(outstanding, toAr));
      const je = await AccountsPostingService.post({
        ...(params.date ? { date: params.date } : {}),
        memo: `${params.memo} (against ${inv.invoiceNumber})`,
        refType: "customer_payment",
        refId: inv.id,
        postedBy: params.postedBy,
        actorRole: params.postedByRole,
        idempotencyKey: keyPrefix ? `${keyPrefix}:inv:${inv.id}` : null,
        lines: [
          { accountId: params.receivingAccount.id, debit: part, credit: 0 },
          { accountId: arAcc.id, debit: 0, credit: part, ...party },
        ],
        tx,
      });
      firstJournalId = firstJournalId || je.id;
      await tx.invoice.update({
        where: { id: inv.id },
        data: {
          status: r2(paid + part) >= inv.amount - 0.01 ? "paid" : "partially_paid",
          amountPaid: r2(Math.min(inv.amount, paid + part)),
          balanceDue: r2(Math.max(0, inv.amount - paid - part)),
        },
      });
      if ((inv as any).projectId) {
        await (tx as any).project.update({
          where: { id: (inv as any).projectId },
          data: { paidAmount: { increment: part } },
        }).catch(() => null);
      }
      settled.push({ invoiceNumber: inv.invoiceNumber, amount: part, source: "invoice" });
      toAr = r2(toAr - part);
    }

    // 1b. Open POS credit balances, oldest first (R4). Collectible balance
    // excludes pending-clearance cheques: that part of balanceDue is not in
    // AR yet and settles through cheque clearing, never through here.
    if (toAr > 0.005) {
      const openSales = await tx.posSale.findMany({
        where: { customerId: params.customerId, status: "completed", balanceDue: { gt: 0.005 } },
        orderBy: { createdAt: "asc" },
      });
      let posSeq = 0;
      for (const sale of openSales) {
        if (toAr <= 0.005) break;
        // Re-read under a row lock: a counter recovery may be settling the
        // same sale concurrently (POS recovery locks the PosSale row too).
        await tx.$queryRawUnsafe('SELECT id FROM "PosSale" WHERE id = $1 FOR UPDATE', sale.id);
        const fresh = await tx.posSale.findUnique({ where: { id: sale.id } });
        if (!fresh || fresh.status !== "completed" || !(fresh.balanceDue > 0.005)) continue;
        const pendingCheques = await tx.posPayment.aggregate({
          where: { saleId: sale.id, method: "cheque", status: "pending_clearance" },
          _sum: { amount: true, whtAmount: true },
        });
        const pendingTotal = r2((pendingCheques._sum.amount || 0) + (pendingCheques._sum.whtAmount || 0));
        const collectible = r2(fresh.balanceDue - pendingTotal);
        if (collectible <= 0.005) continue;
        const part = r2(Math.min(collectible, toAr));
        const je = await AccountsPostingService.post({
          ...(params.date ? { date: params.date } : {}),
          memo: `${params.memo} (on-account against POS invoice ${fresh.saleNumber})`,
          refType: "pos_recovery",
          refId: fresh.id,
          postedBy: params.postedBy,
          actorRole: params.postedByRole,
          idempotencyKey: keyPrefix ? `${keyPrefix}:pos:${fresh.id}` : null,
          lines: [
            { accountId: params.receivingAccount.id, debit: part, credit: 0 },
            { accountId: arAcc.id, debit: 0, credit: part, ...party },
          ],
          tx,
        });
        firstJournalId = firstJournalId || je.id;
        posSeq += 1;
        await tx.posSale.update({
          where: { id: fresh.id },
          data: { amountPaid: { increment: part }, balanceDue: { decrement: part } },
        });
        // Recovery history on the sale, mirroring the counter recovery door
        // (no register session: this money was received in Accounts).
        await tx.posPayment.create({
          data: {
            paymentNumber: `${params.documentNumber}-POS${posSeq}`,
            saleId: fresh.id,
            customerId: params.customerId,
            customerName: fresh.customerName,
            salesmanName: fresh.salesmanName,
            branch: fresh.branch,
            kind: "recovery",
            method: params.receivingAccount.code === "11103" ? "bank" : params.receivingAccount.code === "11104" ? "wallet" : "cash",
            amount: part,
            reference: params.documentNumber,
            status: "received",
            receivedBy: params.postedBy,
            journalEntryId: je.id,
            isTestData: fresh.isTestData,
          },
        });
        settled.push({ invoiceNumber: fresh.saleNumber, amount: part, source: "pos_sale" });
        toAr = r2(toAr - part);
      }
    }

    // 2. Remaining balance owed that is not on an invoice or POS sale.
    if (toAr > 0.005) {
      const je = await AccountsPostingService.post({
        ...(params.date ? { date: params.date } : {}),
        memo: `${params.memo} (on account)`,
        refType: "customer_payment",
        refId: params.customerId,
        postedBy: params.postedBy,
        actorRole: params.postedByRole,
        idempotencyKey: keyPrefix ? `${keyPrefix}:ar` : null,
        lines: [
          { accountId: params.receivingAccount.id, debit: toAr, credit: 0 },
          { accountId: arAcc.id, debit: 0, credit: toAr, ...party },
        ],
        tx,
      });
      firstJournalId = firstJournalId || je.id;
    }
    const arTotal = r2(amount - toAdvance);
    if (arTotal > 0) {
      await SubLedgerService.recordCustomerEntry({
        customerId: params.customerId,
        entryType: "payment",
        documentNumber: params.documentNumber,
        journalEntryId: firstJournalId || undefined,
        debit: 0,
        credit: arTotal,
        notes: settled.length
          ? `${params.memo} - settles ${settled.map((s) => `${s.invoiceNumber} (${s.amount})`).join(", ")}`
          : params.memo,
        postingDate: params.date,
        tx,
      });
    }
    // 3. Excess -> customer advance.
    const advance = toAdvance > 0.005
      ? await this.recordAdvance(tx, {
          customerId: params.customerId,
          amount: toAdvance,
          receivingAccount: params.receivingAccount,
          memo: `${params.memo} (advance, nothing owed)`,
          postedBy: params.postedBy,
          postedByRole: params.postedByRole,
          date: params.date,
          documentNumber: `${params.documentNumber}-ADV`,
          idempotencyKey: keyPrefix ? `${keyPrefix}:adv` : null,
        })
      : null;
    return {
      toAr: arTotal,
      toAdvance,
      settled,
      journalEntryId: firstJournalId || advance?.id || null,
      journal: advance || (firstJournalId ? await tx.journalEntry.findUnique({ where: { id: firstJournalId }, include: { lines: { include: { account: true } } } }) : null),
      documentNumber: params.documentNumber,
      duplicate: false,
    };
  }

  /** Receipts (incl. advance adjustments and WHT) already settled against an invoice. */
  static async paidToDate(tx: Tx, invoiceId: string): Promise<number> {
    // Net movement on the AR account's own lines (credit − debit) across
    // every posted customer_payment journal for this invoice. The old
    // "first credit line of each journal" heuristic miscounted whenever a
    // journal's line order or shape differed (WHT splits put other credits
    // first; adjustments and credit notes carry AR debits/credits that a
    // first-line pick misses entirely).
    const arAcc = await AccountMappingService.resolveAccount({
      transactionType: "customer_payment_receivable",
      prismaClient: tx,
    });
    const prior = await tx.journalEntry.findMany({
      where: { refType: "customer_payment", refId: invoiceId, status: "posted" },
      include: { lines: true },
    });
    return r2(
      prior.reduce(
        (sum, je) =>
          sum +
          je.lines
            .filter((l) => l.accountId === arAcc.id)
            .reduce((s, l) => s + (l.credit - l.debit), 0),
        0
      )
    );
  }

  /**
   * Adjust the customer's open advance against an invoice: Dr 21105 / Cr AR (both party = customer).
   * The customer sub-ledger is NOT touched again: the advance was already credited there when received.
   * Returns the amount adjusted (0 when there is no advance or nothing outstanding).
   */
  static async applyAdvancesToInvoice(
    tx: Tx,
    params: { invoiceId: string; postedBy: string }
  ): Promise<number> {
    const invoice = await tx.invoice.findUnique({ where: { id: params.invoiceId } });
    if (!invoice || !invoice.customerId || invoice.status === "cancelled") return 0;
    // Serialize advance consumption per customer (same lock as
    // receiveOnAccount): two invoices raised concurrently for one customer
    // could both read the same advance balance and adjust it twice.
    await tx.$executeRawUnsafe(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      `customer_receipt:${invoice.customerId}`
    );
    // Ring-fence (R3): POS booking advances and other projects' advances are
    // never consumed here; this invoice's own project advance may be.
    const paid = await this.paidToDate(tx, invoice.id);
    const outstanding = r2(invoice.amount - paid);
    if (!(outstanding > 0.005)) {
      // Heal a stale cache (pass5-02 P5-1: status "paid" with
      // amountPaid 0 / balanceDue still full inverted the notebook).
      const healedPaid = r2(Math.min(invoice.amount, Math.max(0, paid)));
      if (
        Math.abs((invoice.amountPaid || 0) - healedPaid) > 0.005 ||
        Math.abs((invoice.balanceDue ?? invoice.amount) - r2(Math.max(0, invoice.amount - healedPaid))) > 0.005
      ) {
        await tx.invoice.update({
          where: { id: invoice.id },
          data: {
            amountPaid: healedPaid,
            balanceDue: r2(Math.max(0, invoice.amount - healedPaid)),
            status: healedPaid >= invoice.amount - 0.01 ? "paid" : healedPaid > 0.005 ? "partially_paid" : "unpaid",
          },
        });
      }
      return 0;
    }
    const available = await this.availableAdvanceForInvoice(
      tx,
      invoice.customerId,
      (invoice as any).projectId || null,
      (invoice as any).jobId || null
    );
    if (!(available > 0.005)) return 0;
    const amount = r2(Math.min(available, outstanding));
    if (!(amount > 0.005)) return 0;

    const advAcc = await AccountMappingService.resolveAccount({ transactionType: "customer_advance_liability", prismaClient: tx });
    const arAcc = await AccountMappingService.resolveAccount({ transactionType: "customer_payment_receivable", prismaClient: tx });
    await AccountsPostingService.post({
      memo: `Advance adjusted against invoice ${invoice.invoiceNumber} (${invoice.customerName})`,
      refType: "customer_payment",
      refId: invoice.id,
      postedBy: params.postedBy,
      lines: [
        { accountId: advAcc.id, debit: amount, credit: 0, partyType: "customer", partyId: invoice.customerId },
        { accountId: arAcc.id, debit: 0, credit: amount, partyType: "customer", partyId: invoice.customerId },
      ],
      tx,
    });
    const fullyPaid = r2(paid + amount) >= invoice.amount - 0.01;
    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        status: fullyPaid ? "paid" : "partially_paid",
        amountPaid: r2(Math.min(invoice.amount, paid + amount)),
        balanceDue: r2(Math.max(0, invoice.amount - paid - amount)),
      },
    });
    if ((invoice as any).projectId) {
      await (tx as any).project.update({
        where: { id: (invoice as any).projectId },
        data: { paidAmount: { increment: amount }, advanceAdjustedAmount: { increment: amount } },
      }).catch(() => null);
    }
    return amount;
  }
}
