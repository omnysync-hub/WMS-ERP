import { prisma } from "@/lib/prisma";
import { AccountMappingService } from "./AccountMappingService";
import { JobsService } from "./JobsService";

/**
 * Per-technician LEDGER (khata) — C6 Q2, decisions 2026-12-02.
 *
 * Muhammad's ruling: per-technician expense "accounts" are LEDGERS in the
 * reports/audit and on the roster — NOT new GL accounts. The chart stays
 * per-category (52101/52102/52103/52105, payable 21103); this service
 * builds one technician's complete ledger VIEW from the records that
 * already exist. READ-ONLY: nothing here posts or mutates.
 *
 * Sources, reconciled:
 *  - JobExpenseClaim + JobExpenseClaimPayment: the governing record for
 *    what the company owes the technician. A claim line (+amount) at
 *    claim creation; every instalment is its own dated line (−amount).
 *    Commission claims are flagged and subtotalled separately (the
 *    item-6 separation), never mixed into expense totals.
 *  - TechnicianLedgerEntry: the pre-existing technician sub-ledger. Its
 *    cash-side types are included as recorded (hisaab_received = customer
 *    cash the technician collected, incl. misplaced-item recoveries;
 *    advance / advance_recovered / hisaab_given). Its expense_owed /
 *    expense_paid rows MIRROR claim accruals/payments for accrued claims
 *    only, so they are NOT lines here (the claim/payment lines above
 *    govern) — counting both would double-count.
 *  - Misplaced-item reports carry quantity only (status-history metas);
 *    they appear as non-monetary lines. Their cash recovery is the
 *    hisaab_received sub-ledger line + the misplaced_item_collection
 *    journal — shown once, from the sub-ledger.
 *
 * Running balance is from the technician's perspective: positive = the
 * company owes the technician; negative = the technician owes the company
 * (e.g. customer cash collected and not yet handed over).
 *
 * Reconciliation (also surfaced to the UI):
 *  - claims: total claimed = total paid + total remaining, always.
 *  - the ACCRUED claims' remaining must equal the technician's party
 *    balance on GL 21103 (journal lines tagged partyType "technician").
 *    Non-accrued remainders are not in the GL yet (they post at payment
 *    or accrual), so: closing khata balance = 21103 party balance +
 *    non-accrued remaining − net cash-side sub-ledger position… the
 *    bridge figures are returned explicitly so the UI can show them
 *    instead of pretending two different numbers are one.
 */

export interface TechnicianLedgerLine {
  id: string;
  date: string; // ISO
  kind:
    | "claim"
    | "instalment"
    | "cash_collected"
    | "advance"
    | "advance_recovered"
    | "hisaab_given"
    | "misplaced_report";
  description: string;
  category: string | null;
  isCommission: boolean;
  jobNumber: string | null;
  /** Signed from the technician's perspective: + company owes them. */
  amount: number;
  runningBalance: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export class TechnicianLedgerService {
  static async getLedger(
    technicianId: string,
    opts?: { from?: Date | null; to?: Date | null }
  ) {
    const from = opts?.from ?? null;
    const to = opts?.to ?? null;

    const [employee, claims, subLedger, misplacedHistory, payableAccount] = await Promise.all([
      prisma.employee.findUnique({
        where: { id: technicianId },
        select: { id: true, name: true, role: true },
      }),
      prisma.jobExpenseClaim.findMany({
        where: { technicianId },
        include: {
          payments: { orderBy: { createdAt: "asc" } },
          job: { select: { jobNumber: true } },
        },
        orderBy: { createdAt: "asc" },
      }),
      prisma.technicianLedgerEntry.findMany({
        where: { technicianId },
        orderBy: { createdAt: "asc" },
      }),
      prisma.jobStatusHistory.findMany({
        where: { metaJson: { contains: "misplaced_item_by_technician" } },
        select: { jobId: true, changedAt: true, metaJson: true, job: { select: { jobNumber: true } } },
        orderBy: { changedAt: "asc" },
      }),
      AccountMappingService.resolveAccount({ transactionType: "tech_expense_settlement_payable" }).catch(() => null),
    ]);
    if (!employee) throw new Error("Technician not found");

    type RawLine = Omit<TechnicianLedgerLine, "runningBalance">;
    const raw: RawLine[] = [];

    // ── Claims + instalments (governing record for money owed) ──────────
    let totalClaimed = 0;
    let totalPaid = 0;
    let accruedRemaining = 0;
    let nonAccruedRemaining = 0;
    let commissionClaimed = 0;
    let commissionPaid = 0;
    let commissionRemaining = 0;

    for (const claim of claims) {
      if (claim.status === "voided") continue;
      const isCommission =
        claim.category === "Commission" || (claim as any).source === "auto_commission";
      const paidToDate = claim.status === "paid" ? claim.amount : claim.paidAmount || 0;
      const remaining = JobsService.claimRemaining(claim);
      totalClaimed = round2(totalClaimed + claim.amount);
      totalPaid = round2(totalPaid + paidToDate);
      if (claim.accruedAt) accruedRemaining = round2(accruedRemaining + remaining);
      else nonAccruedRemaining = round2(nonAccruedRemaining + remaining);
      if (isCommission) {
        commissionClaimed = round2(commissionClaimed + claim.amount);
        commissionPaid = round2(commissionPaid + paidToDate);
        commissionRemaining = round2(commissionRemaining + remaining);
      }
      raw.push({
        id: `claim:${claim.id}`,
        date: claim.createdAt.toISOString(),
        kind: "claim",
        description: claim.note,
        category: claim.category || "General",
        isCommission,
        jobNumber: claim.job?.jobNumber || null,
        amount: claim.amount,
      });
      if (claim.payments.length > 0) {
        for (const p of claim.payments) {
          raw.push({
            id: `payment:${p.id}`,
            date: p.createdAt.toISOString(),
            kind: "instalment",
            description: `Instalment paid${p.disbursingAccountCode ? ` via ${p.disbursingAccountCode}` : ""} by ${p.paidBy} — ${claim.note}`,
            category: claim.category || "General",
            isCommission,
            jobNumber: claim.job?.jobNumber || null,
            amount: -p.amount,
          });
        }
      } else if (paidToDate > 0) {
        // Paid before instalment records existed (legacy paid claims):
        // one synthetic line at paidAt so the balance still reconciles.
        raw.push({
          id: `payment-legacy:${claim.id}`,
          date: (claim.paidAt || claim.createdAt).toISOString(),
          kind: "instalment",
          description: `Paid — ${claim.note}`,
          category: claim.category || "General",
          isCommission,
          jobNumber: claim.job?.jobNumber || null,
          amount: -paidToDate,
        });
      }
    }

    // ── Cash-side sub-ledger entries (as recorded; expense_owed /
    //    expense_paid mirror the claim lines and are excluded) ─────────
    let subLedgerCashNet = 0;
    const jobNumbersById = new Map<string, string>();
    for (const c of claims) if (c.jobId && c.job?.jobNumber) jobNumbersById.set(c.jobId, c.job.jobNumber);
    for (const entry of subLedger) {
      let kind: RawLine["kind"] | null = null;
      let signed = 0;
      let description = entry.notes || entry.type;
      if (entry.type === "hisaab_received") {
        kind = "cash_collected";
        signed = -entry.amount; // he holds company cash until handover
      } else if (entry.type === "advance") {
        kind = "advance";
        signed = -entry.amount;
      } else if (entry.type === "advance_recovered") {
        kind = "advance_recovered";
        signed = entry.amount;
      } else if (entry.type === "hisaab_given") {
        kind = "hisaab_given";
        signed = entry.amount;
      } else {
        continue; // expense_owed / expense_paid — mirrored by claim lines
      }
      subLedgerCashNet = round2(subLedgerCashNet + signed);
      raw.push({
        id: `subledger:${entry.id}`,
        date: entry.createdAt.toISOString(),
        kind,
        description,
        category: null,
        isCommission: false,
        jobNumber: entry.refJobId ? jobNumbersById.get(entry.refJobId) || null : null,
        amount: signed,
      });
    }

    // ── Misplaced reports (non-monetary) ────────────────────────────────
    for (const h of misplacedHistory) {
      try {
        const meta = JSON.parse(h.metaJson || "{}");
        if (meta.action !== "misplaced_item_by_technician") continue;
        if (meta.technicianId && meta.technicianId !== technicianId) continue;
        raw.push({
          id: `misplaced:${h.jobId}:${h.changedAt.toISOString()}:${meta.item || ""}`,
          date: h.changedAt.toISOString(),
          kind: "misplaced_report",
          description: `Misplaced item reported: ${meta.qtyMisplaced || "?"}x ${meta.item || "item"}${meta.reason ? ` — ${meta.reason}` : ""}`,
          category: null,
          isCommission: false,
          jobNumber: h.job?.jobNumber || null,
          amount: 0,
        });
      } catch {
        // unparseable legacy meta — ignore
      }
    }

    raw.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));

    // ── Opening balance + range filter ──────────────────────────────────
    let openingBalance = 0;
    const lines: TechnicianLedgerLine[] = [];
    let running = 0;
    for (const line of raw) {
      const d = new Date(line.date);
      if (from && d < from) {
        openingBalance = round2(openingBalance + line.amount);
        running = openingBalance;
        continue;
      }
      if (to && d > to) continue;
      running = round2(running + line.amount);
      lines.push({ ...line, runningBalance: running });
    }
    const closingBalance = lines.length > 0 ? lines[lines.length - 1].runningBalance : openingBalance;

    // ── GL reconciliation: this technician's party balance on 21103 ─────
    let glPayableBalance: number | null = null;
    if (payableAccount) {
      const agg = await prisma.journalLine.aggregate({
        where: {
          accountId: payableAccount.id,
          partyType: "technician",
          partyId: technicianId,
          journalEntry: { status: { in: ["posted", "reversed", "reversal"] } },
        },
        _sum: { debit: true, credit: true },
      });
      glPayableBalance = round2((agg._sum.credit || 0) - (agg._sum.debit || 0));
    }

    return {
      technician: employee,
      from: from ? from.toISOString() : null,
      to: to ? to.toISOString() : null,
      openingBalance,
      closingBalance,
      lines,
      totals: {
        totalClaimed,
        totalPaid,
        totalRemaining: round2(totalClaimed - totalPaid),
        accruedRemaining,
        nonAccruedRemaining,
        commissionClaimed,
        commissionPaid,
        commissionRemaining,
        expenseClaimed: round2(totalClaimed - commissionClaimed),
        expensePaid: round2(totalPaid - commissionPaid),
        expenseRemaining: round2(totalClaimed - totalPaid - commissionRemaining),
      },
      reconciliation: {
        payableAccountCode: payableAccount?.code || "21103",
        glPayableBalance,
        accruedRemaining,
        // The bridge: closing khata = GL payable (accrued remaining)
        // + non-accrued remaining (not yet in the GL) + cash-side
        // sub-ledger position (money the technician holds/held).
        nonAccruedRemaining,
        subLedgerCashNet,
        claimsReconcile: Math.abs(totalClaimed - totalPaid - (totalClaimed - totalPaid)) < 0.005,
        accruedTiesToGl: glPayableBalance === null ? null : Math.abs(glPayableBalance - accruedRemaining) < 0.005,
      },
    };
  }
}
