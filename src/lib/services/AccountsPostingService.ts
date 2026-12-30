import { prisma } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { currentAccountCode } from "@/lib/constants/chartOfAccountsHierarchy";
import { pktParts, pktTodayStart } from "@/lib/pktTime";
import { MAX_VOUCHER_AMOUNT } from "@/lib/voucherValidation";
import { generateVoucherNumber, type VoucherPrefix } from "@/lib/sequenceUtils";

/** General-voucher series by refType (QA vouchers D3). Naming decision:
 *  cash/bank receipts share CRV and cash/bank payments share CPV (the money
 *  account on the voucher says which); vendor payments keep the existing
 *  SPAY series; transfers CV; reversals RV; manual journals JV. System
 *  postings (job revenue, payroll, GRN...) get no voucher number. */
const VOUCHER_PREFIX_BY_REF_TYPE: Record<string, VoucherPrefix> = {
  manual_journal: "JV",
  cashbook_receipt: "CRV",
  customer_payment: "CRV",
  customer_advance: "CRV",
  cashbook_payment: "CPV",
  expense_voucher: "CPV",
  tech_advance: "CPV",
  commission_payment: "CPV",
  cashbook_transfer: "CV",
  vendor_payment_wht: "SPAY",
  reversal: "RV",
};

/** Prisma client or interactive-transaction client. */
export type DbClient = Prisma.TransactionClient | typeof prisma;

export interface PostLineItem {
  accountId: string;
  debit: number;
  credit: number;
  /** Optional sub-ledger party (e.g. care_of / customer / technician / supplier) for control accounts like 1100 AR. */
  partyType?: string | null;
  partyId?: string | null;
}

export interface PostEntryParams {
  date?: Date;
  memo: string;
  refType: string;
  refId?: string | null;
  postedBy?: string;
  requiresApproval?: boolean;
  /**
   * How a requiresApproval entry behaves (client batch 2026-12-08, item 11):
   * - "hold" (default, legacy): the entry is written as pending_approval and
   *   has NO ledger effect until approved.
   * - "confirm": the entry is POSTED immediately (full ledger effect — the
   *   money has actually moved) but stays flagged requiresApproval with
   *   approvedBy empty until an auditor confirms it. Used for expense
   *   disbursement vouchers: the accountant pays, the voucher takes effect,
   *   and the auditor's confirmation is the final control step.
   */
  approvalMode?: "hold" | "confirm";
  approvedBy?: string;
  bypassPeriodLock?: boolean;
  bypassBalanceCheck?: boolean;
  lines: PostLineItem[];
  /**
   * Business idempotency key (unique in DB). A second post with the same key fails with a
   * unique-constraint error instead of double-posting. Use e.g. `expense_clear:<claimId>`.
   */
  idempotencyKey?: string | null;
  /** Real role of the actor, for the audit trail (was hardcoded "accountant"). */
  actorRole?: string;
  /** Explicit voucher series override; default derives from refType. */
  voucherPrefix?: VoucherPrefix | null;
  /** When provided, the entry is written inside the caller's interactive transaction. */
  tx?: Prisma.TransactionClient;
}

export interface ReverseEntryParams {
  journalEntryId: string;
  reversedBy: string;
  reversedByRole?: string;
  reason: string;
  /** When provided, the reversal is written inside the caller's interactive transaction. */
  tx?: Prisma.TransactionClient;
}

export class AccountsPostingService {
  /**
   * The spine of the financial system.
   * Enforces balanced double-entry accounting: sum(debit) == sum(credit).
   * Enforces append-only immutable ledger principles and period locking.
   * Throws an error if unbalanced, invalid, or inside a locked period.
   */
  static async post(params: PostEntryParams) {
    const {
      date = new Date(),
      memo,
      refType,
      refId,
      postedBy = "System",
      requiresApproval = false,
      approvalMode = "hold",
      approvedBy,
      bypassPeriodLock = false,
      bypassBalanceCheck = false,
      lines,
      idempotencyKey,
      actorRole,
      voucherPrefix,
      tx: outerTx,
    } = params;
    const db: DbClient = outerTx ?? prisma;

    if (!lines || lines.length < 2) {
      throw new Error("Posting rejected: A journal entry must have at least two line items.");
    }

    let totalDebitCents = 0;
    let totalCreditCents = 0;
    const normalizedLines = lines.map((line) => {
      if (!Number.isFinite(line.debit) || !Number.isFinite(line.credit)) {
        throw new Error("Posting rejected: Debit and Credit amounts must be valid finite numbers.");
      }
      if (line.debit < 0 || line.credit < 0) {
        throw new Error("Posting rejected: Debit and Credit amounts cannot be negative.");
      }
      // Sub-cent amounts are rejected explicitly, never silently rounded:
      // 10.005 used to store 10.01 and Dr 10.001 vs Cr 10.004 "balanced"
      // at 10.00 (QA vouchers 1.2). Callers that compute splits must round
      // to the paisa themselves (all internal services already do).
      if (
        Math.abs(line.debit * 100 - Math.round(line.debit * 100)) > 1e-6 ||
        Math.abs(line.credit * 100 - Math.round(line.credit * 100)) > 1e-6
      ) {
        throw new Error(
          "Posting rejected: amounts must be exact to the paisa (two decimal places); sub-cent amounts are not rounded."
        );
      }
      const debitCents = Math.round(line.debit * 100);
      const creditCents = Math.round(line.credit * 100);
      if (debitCents > 0 && creditCents > 0) {
        throw new Error("Posting rejected: A line item cannot have both debit and credit amounts.");
      }
      if (debitCents === 0 && creditCents === 0) {
        throw new Error("Posting rejected: Each line item must contain at least one cent of value.");
      }
      totalDebitCents += debitCents;
      totalCreditCents += creditCents;
      return {
        accountId: line.accountId,
        debit: debitCents / 100,
        credit: creditCents / 100,
        partyType: line.partyType || null,
        partyId: line.partyId || null,
      };
    });

    const roundedDebit = totalDebitCents / 100;
    const roundedCredit = totalCreditCents / 100;

    // Sane cap (QA accounts-gl D5): a PKR 1e12 manual journal posted by one
    // accountant, and Float money loses paisa long before that. Opening
    // balances and year-end close are system postings and exempt.
    if (
      refType !== "opening_balance" &&
      refType !== "year_end_close" &&
      totalDebitCents > MAX_VOUCHER_AMOUNT * 100
    ) {
      throw new Error(
        `Posting rejected: voucher total PKR ${(totalDebitCents / 100).toLocaleString()} exceeds the maximum single-voucher amount of PKR ${MAX_VOUCHER_AMOUNT.toLocaleString()}. Split the voucher or ask an administrator to review it.`
      );
    }

    if (totalDebitCents !== totalCreditCents) {
      throw new Error(
        `Posting rejected: Journal entry is unbalanced. Total Debit: ${roundedDebit}, Total Credit: ${roundedCredit}`
      );
    }

    // 0. Idempotency: the same key always returns the entry that was already posted.
    if (idempotencyKey) {
      const existing = await db.journalEntry.findUnique({
        where: { idempotencyKey },
        include: { lines: { include: { account: true } } },
      });
      if (existing) {
        // A key reused for a DIFFERENT document/amount is a caller bug, not a
        // retry: silently returning the first entry would make the second
        // posting vanish while the caller believes it posted (module 17,
        // idempotency). True retries carry the same refType/refId/total.
        const existingDebitCents = existing.lines.reduce((sum, l) => sum + Math.round((l.debit || 0) * 100), 0);
        if (
          existing.refType !== refType ||
          (existing.refId || null) !== (refId || null) ||
          existingDebitCents !== totalDebitCents
        ) {
          throw new Error(
            `Posting rejected: idempotency key '${idempotencyKey}' was already used for a different entry (${existing.refType}/${existing.refId || "-"}, PKR ${(existingDebitCents / 100).toLocaleString()}). Use a new key for a new posting.`
          );
        }
        return existing;
      }
    }

    // 0b. Accounting guards (module 17 R1/R3/R5): double-recognition doors
    // that a balanced journal alone cannot catch. Runs inside the caller's
    // transaction when one is supplied, so a rejection rolls the source
    // document back with the journal.
    await AccountsPostingService.assertAccountingGuards(db, { refType, refId: refId || null, lines: normalizedLines });

    // 1. Validate Fiscal Period Lock
    let targetFiscalPeriodId: string | null = null;
    if (!bypassPeriodLock) {
      // Deterministic period selection (2026-12-01): when seeded periods
      // overlap — e.g. the same calendar month seeded under two fiscal-year
      // labels after a setup re-run with a different fiscal-year start —
      // an unordered findFirst could return the CLOSED duplicate and reject
      // a valid posting (a way Journal Vouchers "would not add"). The
      // latest-starting period is the most specific match and wins.
      const activePeriod = await AccountsPostingService.findPeriodForDate(db, date);

      if (activePeriod) {
        if (activePeriod.status === "closed" || activePeriod.status === "locked") {
          throw new Error(
            `Posting rejected: Fiscal period '${activePeriod.name}' (FY${activePeriod.fiscalYear}-P${activePeriod.periodNumber}) is ${activePeriod.status.toUpperCase()} for posting.`
          );
        }
        targetFiscalPeriodId = activePeriod.id;
      } else {
        // No covering period at all: the entry used to post anyway with
        // fiscalPeriodId null — invisible to period reports and immune to
        // period locks. Refuse; the period must exist and be open.
        throw new Error(
          "Posting rejected: No fiscal period covers the entry date. Create or open the fiscal period for that date before posting."
        );
      }
    }

    // 2. Validate Account Existence
    for (const line of normalizedLines) {
      const account = await db.account.findUnique({
        where: { id: line.accountId },
      });
      if (!account) {
        throw new Error(`Posting rejected: Account ID '${line.accountId}' does not exist.`);
      }
      if (!account.isActive) {
        throw new Error(`Posting rejected: Account '${account.name}' (${account.code}) is inactive/disabled.`);
      }
      // Header/group accounts only roll up their children; postings must go to a leaf account.
      const childCount = await db.account.count({ where: { parentId: account.id } });
      if (childCount > 0) {
        throw new Error(
          `Posting rejected: '${account.name}' (${account.code}) is a group account with ${childCount} sub-account(s). Post to one of its sub-accounts.`
        );
      }
    }

    // 2b. No cash / bank account may go below zero (petty cash, vault, banks, wallets). Checked on
    // the voucher's NET effect per account against posted entries only; money accounts are the
    // Cash & Bank group (1110) or ledgers linked to a Financial Account. 11105 Cash with Technicians
    // is a clearing account and is not checked. Opening balances and reversals are exempt.
    if (!bypassBalanceCheck && refType !== "opening_balance" && refType !== "reversal" && refType !== "year_end_close") {
      const netByAccount = new Map<string, number>();
      for (const l of normalizedLines) {
        netByAccount.set(l.accountId, Math.round(((netByAccount.get(l.accountId) || 0) + l.debit - l.credit) * 100) / 100);
      }
      for (const [accountId, net] of Array.from(netByAccount.entries())) {
        if (net >= 0) continue;
        const account = await db.account.findUnique({
          where: { id: accountId },
          include: { parent: { select: { code: true } }, financialAccount: { select: { id: true } } },
        });
        if (!account || account.code === "11105" || !AccountsPostingService.isCashBankAccount(account)) continue;
        const bal = await db.journalLine.aggregate({
          where: { accountId, journalEntry: { status: { in: ["posted", "reversed", "reversal"] } } },
          _sum: { debit: true, credit: true },
        });
        const available = Math.round(((bal._sum.debit || 0) - (bal._sum.credit || 0)) * 100) / 100;
        if (available + net < -0.005) {
          throw new Error(
            `Insufficient funds in ${account.name} (${account.code}): available PKR ${available.toLocaleString()}, this entry needs PKR ${Math.abs(net).toLocaleString()}. A cash or bank account cannot go negative.`
          );
        }
      }
    }

    // 3. Determine Approval Status
    let status = "posted";
    if (requiresApproval && !approvedBy && approvalMode !== "confirm") {
      status = "pending_approval";
    }

    // 4. Atomically write journal entry and lines (Append-only)
    const write = async (tx: Prisma.TransactionClient) => {
      const prefix = voucherPrefix === undefined ? VOUCHER_PREFIX_BY_REF_TYPE[refType] : voucherPrefix;
      const voucherNumber = prefix ? await generateVoucherNumber(prefix, tx, date) : null;
      const entry = await tx.journalEntry.create({
        data: {
          voucherNumber,
          date,
          memo,
          refType,
          refId,
          postedBy,
          postedAt: new Date(),
          status,
          requiresApproval,
          approvedBy: approvedBy || null,
          approvedAt: approvedBy ? new Date() : null,
          fiscalPeriodId: targetFiscalPeriodId,
          idempotencyKey: idempotencyKey || null,
          lines: {
            create: normalizedLines.map((l) => ({
              accountId: l.accountId,
              debit: l.debit,
              credit: l.credit,
              partyType: l.partyType,
              partyId: l.partyId,
            })),
          },
        },
        include: {
          lines: {
            include: {
              account: true,
            },
          },
        },
      });

      // 5. Append-only Audit Trail
      await tx.financialAuditLog.create({
        data: {
          entity: "JournalEntry",
          entityId: entry.id,
          action: "POST",
          afterValue: JSON.stringify({
            memo,
            refType,
            totalAmount: roundedDebit,
            linesCount: lines.length,
            status,
          }),
          userName: postedBy,
          userRole: actorRole || "accountant",
        },
      });

      return entry;
    };
    try {
      return outerTx ? await write(outerTx) : await prisma.$transaction(write);
    } catch (err: any) {
      // Idempotency race: the key pre-check above runs before the write
      // transaction, so two concurrent posts with the same key could both
      // pass it — the loser then hits the unique index (P2002). That is a
      // successful dedupe, not an error: return the winner's entry.
      if (idempotencyKey && err?.code === "P2002") {
        const winner = await prisma.journalEntry.findUnique({
          where: { idempotencyKey },
          include: { lines: { include: { account: true } } },
        });
        if (winner) return winner;
      }
      throw err;
    }
  }

  /**
   * Module 17 accounting guards — enforced at the single posting spine so
   * every door (POS, estimates, projects, jobs, accounts) is covered without
   * each caller re-implementing them:
   *
   * R1 POS installation double revenue: installation is recognised in the
   *    POS sale (Cr 41101) and extras are supplementary-billed
   *    (pos_installation_extra). The installation JOB must therefore never
   *    post job_revenue/foc_payment — finalising it priced would recognise
   *    the same installation (and any extra) a second time.
   * R5 Delivery-challan / estimate caps: an invoice raised against a DC can
   *    never exceed the DC total, and estimate/challan invoices together can
   *    never exceed the estimate total (net of tax), however the amount was
   *    supplied. Project/job invoices stamped with an origin estimate are
   *    governed by contract/job totals, not the estimate cap.
   * R3 Advance ring-fence: a customer_payment advance adjustment (Dr 21105)
   *    may not consume money ring-fenced for an open POS booking or another
   *    project's recorded advance. The POS sale / booking refund / own
   *    project doors use their own refTypes and are unaffected.
   */
  private static async assertAccountingGuards(
    db: DbClient,
    params: {
      refType: string;
      refId: string | null;
      lines: { accountId: string; debit: number; credit: number; partyType: string | null; partyId: string | null }[];
    }
  ) {
    const { refType, refId, lines } = params;
    const r2 = (n: number) => Math.round(n * 100) / 100;

    // --- R1: POS installation job revenue ---------------------------------
    if ((refType === "job_revenue" || refType === "foc_payment") && refId) {
      // refId is the job (JobsService finalise) or an invoice for the job
      // (estimates job door).
      let jobId: string | null = refId;
      const directSale = await db.posSale.findFirst({
        where: { installationJobId: refId, status: "completed" },
        select: { saleNumber: true, installationTotal: true },
      });
      let sale = directSale;
      if (!sale) {
        const inv = await db.invoice.findUnique({ where: { id: refId }, select: { jobId: true } });
        jobId = inv?.jobId || null;
        if (jobId) {
          sale = await db.posSale.findFirst({
            where: { installationJobId: jobId, status: "completed" },
            select: { saleNumber: true, installationTotal: true },
          });
        }
      }
      if (!sale && jobId) {
        // Later-delivery installation jobs are linked through the warranty
        // register even when PosSale.installationJobId points at the first job.
        const warranty = await db.posWarranty.findFirst({
          where: { installationJobId: jobId, saleId: { not: null } },
          select: { saleId: true },
        });
        if (warranty?.saleId) {
          sale = await db.posSale.findFirst({
            where: { id: warranty.saleId, status: "completed" },
            select: { saleNumber: true, installationTotal: true },
          });
        }
      }
      if (sale) {
        throw new Error(
          `Posting rejected: this is the POS installation job for invoice ${sale.saleNumber}. Installation revenue (PKR ${r2(sale.installationTotal || 0).toLocaleString()}) was already recognised on that POS invoice, and any extra work must be billed as a POS installation extra — finalising this job priced would recognise the same revenue twice. Mark the job FOC (no care-of company) or zero its item rates, then finalise.`
        );
      }
    }

    // --- R5: delivery-challan and estimate caps ---------------------------
    if (refId && (refType === "estimate_invoice" || refType === "project_revenue" || refType === "job_revenue")) {
      const invoice = await db.invoice.findUnique({
        where: { id: refId },
        select: { id: true, invoiceNumber: true, amount: true, taxAmount: true, sourceType: true, estimateId: true, challanId: true, status: true },
      });
      if (invoice && invoice.status !== "cancelled") {
        if (invoice.challanId) {
          const challan = await db.deliveryChallan.findUnique({
            where: { id: invoice.challanId },
            select: { challanNumber: true, totalAmount: true, status: true },
          });
          if (challan) {
            if (challan.status === "cancelled") {
              throw new Error(`Posting rejected: delivery challan ${challan.challanNumber} is cancelled and cannot be invoiced.`);
            }
            // Cumulative live invoicing against the DC (this invoice is
            // already created in the caller's transaction, so it is included).
            const agg = await db.invoice.aggregate({
              where: { challanId: invoice.challanId, status: { not: "cancelled" } },
              _sum: { amount: true, taxAmount: true },
            });
            const invoicedNet = r2((agg._sum.amount || 0) - (agg._sum.taxAmount || 0));
            if (invoicedNet > r2(challan.totalAmount) + 0.01) {
              throw new Error(
                `Posting rejected: invoicing PKR ${invoicedNet.toLocaleString()} against delivery challan ${challan.challanNumber} exceeds the challan total of PKR ${r2(challan.totalAmount).toLocaleString()}. A challan can never be invoiced for more than was delivered on it.`
              );
            }
          }
        }
        if (invoice.estimateId && (invoice.sourceType === "estimate" || invoice.sourceType === "challan")) {
          const estimate = await db.estimate.findUnique({
            where: { id: invoice.estimateId },
            select: { estimateNumber: true, totalAmount: true },
          });
          if (estimate && estimate.totalAmount > 0) {
            const agg = await db.invoice.aggregate({
              where: {
                estimateId: invoice.estimateId,
                sourceType: { in: ["estimate", "challan"] },
                status: { not: "cancelled" },
              },
              _sum: { amount: true, taxAmount: true },
            });
            const invoicedNet = r2((agg._sum.amount || 0) - (agg._sum.taxAmount || 0));
            if (invoicedNet > r2(estimate.totalAmount) + 0.01) {
              throw new Error(
                `Posting rejected: estimate/challan invoices now total PKR ${invoicedNet.toLocaleString()} against estimate ${estimate.estimateNumber} (PKR ${r2(estimate.totalAmount).toLocaleString()}). Direct and challan invoicing together can never exceed the estimate.`
              );
            }
          }
        }
      }
    }

    // --- R3: customer-advance ring-fence ----------------------------------
    if (refType === "customer_payment") {
      const mappings = await db.accountMapping.findMany({
        where: { transactionType: { in: ["customer_advance_liability", "pos_customer_advances"] } },
        select: { accountId: true },
      });
      const advanceAccountIds = new Set(mappings.map((m) => m.accountId));
      if (advanceAccountIds.size > 0) {
        const byParty = new Map<string, { debit: number; credit: number }>();
        for (const l of lines) {
          if (!advanceAccountIds.has(l.accountId) || l.partyType !== "customer" || !l.partyId) continue;
          const cur = byParty.get(l.partyId) || { debit: 0, credit: 0 };
          cur.debit = r2(cur.debit + l.debit);
          cur.credit = r2(cur.credit + l.credit);
          byParty.set(l.partyId, cur);
        }
        for (const [customerId, movement] of Array.from(byParty.entries())) {
          const netDebit = r2(movement.debit - movement.credit);
          if (netDebit <= 0.005) continue;
          const agg = await db.journalLine.aggregate({
            where: {
              accountId: { in: Array.from(advanceAccountIds) },
              partyType: "customer",
              partyId: customerId,
              journalEntry: { status: { in: ["posted", "reversed", "reversal"] } },
            },
            _sum: { debit: true, credit: true },
          });
          const balanceBefore = r2((agg._sum.credit || 0) - (agg._sum.debit || 0));
          // The invoice being settled may legitimately consume its own
          // project's recorded advance; every other ring-fence stands.
          let ownProjectId: string | null = null;
          if (refId) {
            const inv = await db.invoice.findUnique({ where: { id: refId }, select: { projectId: true } });
            ownProjectId = inv?.projectId || null;
          }
          const bookings = await db.posBooking.findMany({
            where: { customerId, status: { in: ["reserved", "partially_sold"] } },
            select: { advancePaid: true, advanceAdjusted: true },
          });
          const bookingRingFence = r2(
            bookings.reduce((sum, b) => sum + Math.max(0, r2((b.advancePaid || 0) - (b.advanceAdjusted || 0))), 0)
          );
          const projects = await db.project.findMany({
            where: { customerId, ...(ownProjectId ? { id: { not: ownProjectId } } : {}) },
            select: { id: true, advanceAmount: true, advanceAdjustedAmount: true },
          });
          // Only advances actually credited to 21105 ring-fence the pool: a
          // legacy project whose recorded advance never reached the GL must
          // not block adjustment of genuinely unrestricted money.
          let projectRingFence = 0;
          for (const pr of projects) {
            const remainder = Math.max(0, r2((pr.advanceAmount || 0) - (pr.advanceAdjustedAmount || 0)));
            if (remainder <= 0.005) continue;
            const credited = await db.journalEntry.findFirst({
              where: {
                status: { in: ["posted", "reversed", "reversal"] },
                OR: [
                  { idempotencyKey: `project_advance:${pr.id}` },
                  { refType: "customer_advance", refId: pr.id },
                ],
              },
              select: { id: true },
            });
            if (credited) projectRingFence = r2(projectRingFence + remainder);
          }
          const ringFenced = r2(bookingRingFence + projectRingFence);
          // Never consume below the ring-fence; if legacy data is already
          // below it, this adjustment must at least not make the breach worse.
          const floor = Math.min(ringFenced, Math.max(0, balanceBefore));
          if (r2(balanceBefore - netDebit) < floor - 0.01) {
            throw new Error(
              `Posting rejected: adjusting PKR ${netDebit.toLocaleString()} of customer advance would consume money ring-fenced for open POS booking(s) (PKR ${bookingRingFence.toLocaleString()}) / other project advance(s) (PKR ${projectRingFence.toLocaleString()}). Only the unrestricted advance (PKR ${Math.max(0, r2(balanceBefore - ringFenced)).toLocaleString()}) can settle this invoice.`
            );
          }
        }
      }
    }
  }

  /**
   * Reverse an existing posted Journal Entry.
   * Strict GAAP/SAP compliance: Original entries are NEVER edited or deleted.
   * Instead, an exact equal-and-opposite entry is generated referencing the original.
   */
  static async reverseEntry(params: ReverseEntryParams) {
    const { journalEntryId, reversedBy, reversedByRole, reason, tx: outerTx } = params;
    const db: DbClient = outerTx ?? prisma;

    const originalEntry = await db.journalEntry.findUnique({
      where: { id: journalEntryId },
      include: {
        lines: true,
      },
    });

    if (!originalEntry) {
      throw new Error(`Reversal rejected: Journal Entry '${journalEntryId}' not found.`);
    }

    if (originalEntry.status === "reversed") {
      throw new Error(
        `Reversal rejected: Journal Entry '${originalEntry.memo}' is already reversed by entry '${originalEntry.reversedById}'.`
      );
    }

    if (originalEntry.status === "reversal") {
      throw new Error(`Reversal rejected: Cannot reverse an existing reversal entry.`);
    }

    // Only a POSTED entry can be reversed. Pending-approval and draft
    // entries were reversible before — reversing an entry that never hit
    // the ledger fabricates an opposite movement out of nothing.
    if (originalEntry.status !== "posted") {
      throw new Error(
        `Reversal rejected: Journal Entry '${originalEntry.memo}' is in status '${originalEntry.status}'; only posted entries can be reversed.`
      );
    }

    // Check period lock for today's reversal date. "Today" is the PKT
    // calendar day (the whole ERP runs on Pakistan time), and the period
    // pick is deterministic — latest start wins, exactly as in post(); the
    // unordered findFirst here could pick a closed overlapping duplicate.
    const today = pktTodayStart();
    const activePeriod = await AccountsPostingService.findPeriodForDate(db, today);

    if (activePeriod && (activePeriod.status === "closed" || activePeriod.status === "locked")) {
      throw new Error(
        `Reversal rejected: Current fiscal period '${activePeriod.name}' is ${activePeriod.status.toUpperCase()} for posting.`
      );
    }

    // Prepare equal-and-opposite lines (swap debits and credits)
    const reversedLines: PostLineItem[] = originalEntry.lines.map((l) => ({
      accountId: l.accountId,
      debit: l.credit,   // Swap: original credit becomes debit
      credit: l.debit,   // Swap: original debit becomes credit
      partyType: l.partyType,
      partyId: l.partyId,
    }));

    const write = async (tx: Prisma.TransactionClient) => {
      // 1. Create reversal journal voucher
      const reversalEntry = await tx.journalEntry.create({
        data: {
          voucherNumber: await generateVoucherNumber("RV", tx, today),
          date: today,
          memo: `[REVERSAL] ${originalEntry.memo} (Reason: ${reason})`,
          refType: "reversal",
          refId: originalEntry.id,
          postedBy: reversedBy,
          postedAt: new Date(),
          status: "reversal",
          reversalOfId: originalEntry.id,
          fiscalPeriodId: activePeriod?.id || null,
          lines: {
            create: reversedLines.map((l) => ({
              accountId: l.accountId,
              debit: l.debit,
              credit: l.credit,
              partyType: l.partyType || null,
              partyId: l.partyId || null,
            })),
          },
        },
        include: {
          lines: {
            include: { account: true },
          },
        },
      });

      // 2. Mark original entry as reversed — as a CLAIM: the status was
      // read before this transaction opened, so two concurrent reversals
      // both passed the checks and each created an opposite entry (the
      // movement was reversed twice). Only the claim winner proceeds.
      const claimed = await tx.journalEntry.updateMany({
        where: { id: originalEntry.id, status: "posted" },
        data: {
          status: "reversed",
          reversedById: reversalEntry.id,
        },
      });
      if (claimed.count === 0) {
        throw new Error(
          `Reversal rejected: Journal Entry '${originalEntry.memo}' was already reversed concurrently.`
        );
      }

      // 2b. Keep the party sub-ledgers and source documents in step with the GL, so AR/AP control
      //     accounts still reconcile and invoices/bills show the right status after a reversal.
      await AccountsPostingService.reverseDocumentEffects(tx, originalEntry, reversalEntry.id, reason, today);

      // 3. Log Financial Audit
      await tx.financialAuditLog.create({
        data: {
          entity: "JournalEntry",
          entityId: originalEntry.id,
          action: "REVERSE",
          beforeValue: JSON.stringify({ status: originalEntry.status }),
          afterValue: JSON.stringify({
            status: "reversed",
            reversalEntryId: reversalEntry.id,
            reason,
          }),
          userName: reversedBy,
          userRole: reversedByRole || "accountant",
        },
      });

      return reversalEntry;
    };
    return outerTx ? write(outerTx) : prisma.$transaction(write);
  }

  /** Mirror sub-ledger rows and update the source document when a journal entry is reversed. */
  private static async reverseDocumentEffects(
    tx: Prisma.TransactionClient,
    original: { id: string; refType: string; refId: string | null; createdAt?: Date; lines?: { debit: number; credit: number }[] },
    reversalId: string,
    reason: string,
    when: Date
  ) {
    const round = (n: number) => Math.round(n * 100) / 100;
    const note = `Reversal: ${reason}`.slice(0, 250);

    // Source documents first (these can refuse the reversal, which rolls everything back).
    if (original.refType === "job_revenue" && original.refId) {
      const invoices = await tx.invoice.findMany({ where: { jobId: original.refId, status: { not: "cancelled" } } });
      for (const inv of invoices) {
        const paid = await tx.journalEntry.count({ where: { refType: "customer_payment", refId: inv.id, status: "posted" } });
        if (paid > 0) {
          throw new Error(`Reversal rejected: invoice ${inv.invoiceNumber} has customer receipts. Reverse the receipts first.`);
        }
        await tx.invoice.update({ where: { id: inv.id }, data: { status: "cancelled" } });
      }
    }
    // A voided advance voucher cancels the advance in HRM too, so HRM and GL 11202 stay equal.
    if (original.refType === "advance_granted" && original.refId) {
      const adv = await tx.employeeAdvance.findUnique({ where: { id: original.refId } });
      if (adv && adv.status === "recovered") {
        throw new Error("Reversal rejected: this advance has already been recovered through payroll / settlement.");
      }
      if (adv && adv.status !== "cancelled") {
        await tx.employeeAdvance.update({
          where: { id: adv.id },
          data: { status: "cancelled", notes: `${adv.notes || ""} [${note}]`.trim() },
        });
      }
    }
    if (original.refType === "customer_payment" && original.refId) {
      const inv = await tx.invoice.findUnique({ where: { id: original.refId } });
      if (inv && inv.status !== "cancelled") {
        // What is still received on this invoice after dropping the reversed receipt?
        const others = await tx.journalEntry.findMany({
          where: { refType: "customer_payment", refId: inv.id, status: "posted", id: { not: original.id } },
          include: { lines: true },
        });
        // Count only what was actually allocated to the receivable: the account(s) the reversed receipt
        // credited (customer AR). Cash/bank, WHT and any extra credit lines (e.g. advance / misc income)
        // are ignored, and debits on AR net off.
        const origLines = await tx.journalLine.findMany({ where: { journalEntryId: original.id } });
        let arIds = new Set(origLines.filter((l) => (l.credit || 0) > 0).map((l) => l.accountId));
        if (arIds.size > 1) {
          const arMap = await tx.accountMapping.findFirst({ where: { transactionType: "customer_payment_receivable" } });
          if (arMap && arIds.has(arMap.accountId)) arIds = new Set([arMap.accountId]);
        }
        const stillReceived = round(
          others.reduce(
            (sum, je) =>
              sum + je.lines.filter((l) => arIds.has(l.accountId)).reduce((a, l) => a + (l.credit || 0) - (l.debit || 0), 0),
            0
          )
        );
        const status = stillReceived <= 0.005 ? "unpaid" : stillReceived + 0.005 >= inv.amount ? "paid" : "partially_paid";
        if (status !== inv.status) await tx.invoice.update({ where: { id: inv.id }, data: { status } });
      }
    }
    if (original.refType === "vendor_bill") {
      const bill = await tx.supplierInvoice.findFirst({ where: { journalEntryId: original.id } });
      if (bill) {
        if ((bill.paidAmount || 0) > 0.005) {
          throw new Error(`Reversal rejected: bill ${bill.invoiceNumber} has payments. Reverse the supplier payments first.`);
        }
        await tx.supplierInvoice.update({ where: { id: bill.id }, data: { matchStatus: "cancelled" } });
      }
    }
    if (original.refType === "vendor_payment" && original.refId) {
      const pay = await tx.supplierPayment.findUnique({ where: { paymentNumber: original.refId } });
      if (pay) {
        const bill = await tx.supplierInvoice.findUnique({ where: { id: pay.supplierInvoiceId } });
        if (bill) {
          const paidAmount = Math.max(0, round((bill.paidAmount || 0) - pay.amount));
          await tx.supplierInvoice.update({
            where: { id: bill.id },
            data: {
              paidAmount,
              paymentStatus: paidAmount <= 0.005 ? "unpaid" : "partially_paid",
              ...(bill.matchStatus === "paid" ? { matchStatus: "approved_for_payment" } : {}),
            },
          });
        }
      }
    }

    // Party sub-ledgers: post the mirror image of every row the original entry created.
    // Mirror rows must sort AFTER the rows they reverse: `when` is PKT
    // midnight, while an original receipt row's postingDate defaults to the
    // actual instant later that same PKT day — stamping the mirror at
    // midnight sorted it BEFORE the original, shifting every running
    // balance (advance receipt 60 + reversal read +60 / 0, not -60 / 0).
    const mirrorDate = (rows: { postingDate: Date }[]) =>
      new Date(Math.max(Date.now(), ...rows.map((r) => r.postingDate.getTime() + 1)));
    const custRows = await tx.customerLedgerEntry.findMany({ where: { journalEntryId: original.id } });
    const customers = new Set<string>();
    for (const r of custRows) {
      await tx.customerLedgerEntry.create({
        data: { customerId: r.customerId, postingDate: mirrorDate(custRows), entryType: "reversal", documentNumber: `REV-${r.documentNumber}`.slice(0, 80), journalEntryId: reversalId, debit: r.credit, credit: r.debit, runningBalance: 0, notes: note },
      });
      customers.add(r.customerId);
    }
    for (const customerId of customers) {
      const rows = await tx.customerLedgerEntry.findMany({ where: { customerId }, orderBy: [{ postingDate: "asc" }, { createdAt: "asc" }, { id: "asc" }] });
      let bal = 0;
      for (const row of rows) { bal = round(bal + row.debit - row.credit); await tx.customerLedgerEntry.update({ where: { id: row.id }, data: { runningBalance: bal } }); }
    }
    const vendRows = await tx.vendorLedgerEntry.findMany({ where: { journalEntryId: original.id } });
    const vendors = new Set<string>();
    for (const r of vendRows) {
      await tx.vendorLedgerEntry.create({
        data: { vendorId: r.vendorId, postingDate: mirrorDate(vendRows), entryType: "reversal", documentNumber: `REV-${r.documentNumber}`.slice(0, 80), journalEntryId: reversalId, debit: r.credit, credit: r.debit, runningBalance: 0, notes: note },
      });
      vendors.add(r.vendorId);
    }
    for (const vendorId of vendors) {
      const rows = await tx.vendorLedgerEntry.findMany({ where: { vendorId }, orderBy: [{ postingDate: "asc" }, { createdAt: "asc" }, { id: "asc" }] });
      let bal = 0;
      for (const row of rows) { bal = round(bal + row.credit - row.debit); await tx.vendorLedgerEntry.update({ where: { id: row.id }, data: { runningBalance: bal } }); }
    }

    // Technician sub-ledger (QA vouchers D5): reversing a tech advance /
    // technician expense voucher used to leave TechnicianLedger untouched,
    // so the technician hisaab stayed overstated forever. Mirror every row
    // the original entry created (linked by journalEntryId); legacy rows
    // without the link are matched conservatively — same technician (tech
    // advance refId), same amount, created within 5 minutes of the journal,
    // and only when exactly one candidate exists.
    let techRows = await tx.technicianLedgerEntry.findMany({
      where: { journalEntryId: original.id },
    });
    if (techRows.length === 0 && (original.refType === "tech_advance" || original.refType === "expense_voucher")) {
      const total = round((original.lines || []).reduce((sum, l) => sum + (l.debit || 0), 0));
      if (total > 0 && original.createdAt) {
        const from = new Date(original.createdAt.getTime() - 5 * 60_000);
        const to = new Date(original.createdAt.getTime() + 5 * 60_000);
        const candidates = await tx.technicianLedgerEntry.findMany({
          where: {
            type: original.refType === "tech_advance" ? "advance" : "expense_paid",
            amount: total,
            journalEntryId: null,
            createdAt: { gte: from, lte: to },
            ...(original.refType === "tech_advance" && original.refId
              ? { technicianId: original.refId }
              : {}),
          },
        });
        if (candidates.length === 1) techRows = candidates;
      }
    }
    const MIRROR_TYPE: Record<string, string> = {
      advance: "advance_recovered",
      hisaab_given: "hisaab_received",
      expense_paid: "expense_owed",
      expense_owed: "expense_paid",
      hisaab_received: "hisaab_given",
      advance_recovered: "advance",
    };
    for (const r of techRows) {
      const mirrorType = MIRROR_TYPE[r.type];
      if (!mirrorType) continue;
      await tx.technicianLedgerEntry.create({
        data: {
          technicianId: r.technicianId,
          type: mirrorType,
          amount: r.amount,
          refJobId: r.refJobId,
          journalEntryId: reversalId,
          notes: `${note} (mirrors ${r.type} ${r.id})`.slice(0, 250),
        },
      });
    }
  }

  /**
   * Fiscal period covering an instant, matched by PAKISTAN calendar month.
   * Period bounds in the DB may be PKT month bounds (current seeding) or
   * naive UTC month bounds (legacy seeding): a JV dated the 1st (PKT
   * midnight = previous day 19:00Z) fell into the PREVIOUS month's period
   * under instant comparison, 2026-07-01 found no period, and 2027-07-01
   * landed in June (QA vouchers D1). Matching the PKT year/month of the
   * entry date against the PKT year/month of each period's startDate is
   * correct under both seedings. Latest start wins among duplicates.
   */
  static async findPeriodForDate(db: DbClient, date: Date) {
    const { year, month } = pktParts(date);
    const periods = await db.fiscalPeriod.findMany({ orderBy: { startDate: "desc" } });
    const byMonth = periods.find((p) => {
      const start = pktParts(p.startDate);
      return start.year === year && start.month === month;
    });
    if (byMonth) return byMonth;
    // Non-monthly/custom periods: fall back to instant containment.
    return (
      periods.find((p) => p.startDate.getTime() <= date.getTime() && p.endDate.getTime() >= date.getTime()) ||
      null
    );
  }

  /**
   * Helper to look up accounts by code.
   * Throws an error if the account is not found in the Chart of Accounts.
   * Does NOT auto-provision or create accounts on the fly.
   *
   * By default the resolved account must be a valid POSTING account — active
   * and a level-4 leaf — the same rule the journal endpoint enforces per line
   * (inactive or group accounts can never receive postings). Callers that only
   * probe for existence (e.g. setup checks) may pass
   * { requirePostingAccount: false } to opt out explicitly.
   */
  static async getAccountByCode(
    code: string,
    db: DbClient = prisma,
    options?: { requirePostingAccount?: boolean }
  ) {
    const account =
      (await db.account.findUnique({ where: { code } })) ||
      (await db.account.findUnique({ where: { code: currentAccountCode(code) } }));
    if (!account) {
      throw new Error(`Account with code '${code}' not found in Chart of Accounts.`);
    }
    if (options?.requirePostingAccount !== false) {
      if (!account.isActive) {
        throw new Error(`Account '${account.name}' (${account.code}) is inactive/disabled.`);
      }
      if (account.level < 4) {
        throw new Error(
          `Account '${account.name}' (${account.code}) is a group account. Post to one of its sub-accounts.`
        );
      }
    }
    return account;
  }

  /**
   * Resolve a money account (cash / bank) by code. Rejects anything that is not an active
   * posting account under the "Cash & Bank" group (1110) or linked to a Financial Account,
   * so receipts / payments can never be booked against revenue, expense or AR by mistake.
   */
  static async getCashBankAccountByCode(code: string, db: DbClient = prisma) {
    // Old 4-digit codes (e.g. "1000", "1010") still sent by older clients resolve to the 5-digit ledger.
    const account =
      (await db.account.findUnique({
        where: { code },
        include: { parent: { select: { code: true } }, financialAccount: { select: { id: true } } },
      })) ||
      (await db.account.findUnique({
        where: { code: currentAccountCode(code) },
        include: { parent: { select: { code: true } }, financialAccount: { select: { id: true } } },
      }));
    if (!account) throw new Error(`Account with code '${code}' not found in Chart of Accounts.`);
    if (!AccountsPostingService.isCashBankAccount(account)) {
      throw new Error(`Account ${account.code} (${account.name}) is not a cash or bank account. Choose a Cash & Bank account.`);
    }
    return account;
  }

  static isCashBankAccount(account: {
    type: string;
    level: number;
    isActive: boolean;
    parent?: { code: string } | null;
    financialAccount?: { id: string } | null;
  }) {
    return (
      account.type === "asset" &&
      account.level === 4 &&
      account.isActive &&
      (account.parent?.code === "1110" || !!account.financialAccount)
    );
  }

  /** Posted balance of one account — the exact definition post() step 2b
   *  uses for its no-negative-cash/bank check (posted + reversed + reversal
   *  entries only). */
  static async getPostedAccountBalance(accountId: string, db: DbClient = prisma): Promise<number> {
    const bal = await db.journalLine.aggregate({
      where: { accountId, journalEntry: { status: { in: ["posted", "reversed", "reversal"] } } },
      _sum: { debit: true, credit: true },
    });
    return Math.round(((bal._sum.debit || 0) - (bal._sum.credit || 0)) * 100) / 100;
  }

  /**
   * FUNDS CHECK FIRST (OBS-1 fix, 2026-12-02): validate that paying
   * `amount` out of `account` will not drive it negative, using the same
   * definition as the check inside post() — BEFORE anything posts.
   * Exemptions mirror post() step 2b exactly: 11105 Cash with Technicians
   * is a clearing account and is never checked; non-cash/bank accounts are
   * not balance-checked. Throws a coded INSUFFICIENT_FUNDS error naming
   * the account, the available balance and the shortfall.
   */
  static async assertSufficientFunds(
    account: { id: string; code: string; name: string },
    amount: number,
    db: DbClient = prisma
  ): Promise<void> {
    if (!account || account.code === "11105" || !(amount > 0)) return;
    const full = await db.account.findUnique({
      where: { id: account.id },
      include: { parent: { select: { code: true } }, financialAccount: { select: { id: true } } },
    });
    if (!full || !AccountsPostingService.isCashBankAccount(full)) return;
    const available = await AccountsPostingService.getPostedAccountBalance(account.id, db);
    if (available - amount < -0.005) {
      const shortfall = Math.round((amount - available) * 100) / 100;
      const err: any = new Error(
        `Insufficient funds in ${full.name} (${full.code}): available PKR ${available.toLocaleString()}, this payment needs PKR ${amount.toLocaleString()} — short by PKR ${shortfall.toLocaleString()}. Lower the pay-now amounts or choose another disbursing account. Nothing has been posted.`
      );
      err.code = "INSUFFICIENT_FUNDS";
      throw err;
    }
  }
}
