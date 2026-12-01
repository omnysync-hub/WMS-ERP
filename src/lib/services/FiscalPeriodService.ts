import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "./AccountsPostingService";
import { AccountMappingService } from "./AccountMappingService";
import { pktEndOfDay, pktParts, pktStartOfDay } from "@/lib/pktTime";

export class FiscalPeriodService {
  /**
   * Seed 12 monthly fiscal periods for a given fiscal year.
   * startMonth: 1 = January, 7 = July (standard in Pakistan).
   */
  /** Fiscal year label (the year it ends in) that contains `date`, e.g. Oct 2026 with a July start → FY2027. */
  static fiscalYearFor(date: Date = new Date(), startMonth: number = 7) {
    // The containing month is the Pakistan calendar month of the instant —
    // fiscal periods are PKT months (see seedFiscalYear), so the lookup
    // must use the same basis, not UTC or server-local time.
    const { year: y, month } = pktParts(date);
    if (!startMonth || startMonth === 1) return y;
    return month + 1 >= startMonth ? y + 1 : y;
  }

  static async seedFiscalYear(fiscalYear: number, startMonth: number = 7) {
    const monthNames = [
      "January", "February", "March", "April", "May", "June",
      "July", "August", "September", "October", "November", "December"
    ];

    const periods = [];
    for (let p = 1; p <= 12; p++) {
      // Calculate month index (0-based)
      const currentMonthIndex = (startMonth - 1 + (p - 1)) % 12;
      // Year calculation: if startMonth is July (7) and period is 7 (January), year is fiscalYear
      const calYear = startMonth === 1 ? fiscalYear : (currentMonthIndex < startMonth - 1 ? fiscalYear : fiscalYear - 1);

      // Period bounds are Pakistan calendar month bounds: a journal entry
      // belongs to the month a Pakistan clock says it was posted in.
      const startDate = pktStartOfDay(calYear, currentMonthIndex, 1);
      // Last day of month
      const endDate = pktEndOfDay(calYear, currentMonthIndex + 1, 0);
      const name = `${monthNames[currentMonthIndex]} ${calYear} (FY${fiscalYear}-P${String(p).padStart(2, "0")})`;

      const existing = await prisma.fiscalPeriod.findFirst({
        where: {
          fiscalYear,
          periodNumber: p,
        },
      });

      if (!existing) {
        const created = await prisma.fiscalPeriod.create({
          data: {
            fiscalYear,
            periodNumber: p,
            name,
            startDate,
            endDate,
            status: "open",
          },
        });
        periods.push(created);
      } else {
        periods.push(existing);
      }
    }

    return periods;
  }

  /**
   * Look up the active fiscal period for a specific transaction date.
   */
  static async getPeriodForDate(date: Date) {
    // Same deterministic rule as AccountsPostingService.post: when seeded
    // periods overlap, the latest-starting (most specific) period wins.
    return await prisma.fiscalPeriod.findFirst({
      where: {
        startDate: { lte: date },
        endDate: { gte: date },
      },
      orderBy: { startDate: "desc" },
    });
  }

  /**
   * Close a monthly fiscal period.
   * Prevents standard posting into this month.
   */
  static async closeMonth(periodId: string, closedBy: string) {
    const period = await prisma.fiscalPeriod.findUnique({
      where: { id: periodId },
    });
    if (!period) throw new Error("Fiscal period not found");
    if (period.status === "locked") throw new Error("Period is already permanently locked.");
    if (period.status === "closed") throw new Error("Period is already closed.");

    // Claim the transition: only an OPEN period can be closed, so a
    // concurrent double-close cannot both stamp their own closedBy/At.
    const claimed = await prisma.fiscalPeriod.updateMany({
      where: { id: periodId, status: "open" },
      data: {
        status: "closed",
        closedBy,
        closedAt: new Date(),
      },
    });
    if (claimed.count === 0) {
      throw new Error("Period changed state while it was being closed. Refresh and retry.");
    }
    const updated = await prisma.fiscalPeriod.findUniqueOrThrow({ where: { id: periodId } });

    await prisma.financialAuditLog.create({
      data: {
        entity: "FiscalPeriod",
        entityId: period.id,
        action: "CLOSE_PERIOD",
        beforeValue: JSON.stringify({ status: period.status }),
        afterValue: JSON.stringify({ status: "closed", closedBy }),
        userName: closedBy,
        userRole: "accountant",
      },
    });

    return updated;
  }

  /**
   * Reopen a closed fiscal period (Requires Admin role).
   */
  static async reopenPeriod(periodId: string, reopenedBy: string) {
    const period = await prisma.fiscalPeriod.findUnique({
      where: { id: periodId },
    });
    if (!period) throw new Error("Fiscal period not found");
    if (period.status === "locked") throw new Error("Permanently locked periods cannot be reopened.");

    const updated = await prisma.fiscalPeriod.update({
      where: { id: periodId },
      data: {
        status: "open",
        closedBy: null,
        closedAt: null,
      },
    });

    await prisma.financialAuditLog.create({
      data: {
        entity: "FiscalPeriod",
        entityId: period.id,
        action: "REOPEN_PERIOD",
        beforeValue: JSON.stringify({ status: period.status }),
        afterValue: JSON.stringify({ status: "open", reopenedBy }),
        userName: reopenedBy,
        userRole: "admin",
      },
    });

    return updated;
  }

  /**
   * Year-End Close Routine (SAP-FICO / GAAP Standard):
   * 1. Computes total balances for all Revenue (type: "revenue", "contra_revenue") and Expense ("expense") accounts.
   * 2. Generates a balanced closing JournalEntry that zeroes all revenue and expense accounts into 3200 Retained Earnings.
   * 3. Permanently sets status = "locked" for all 12 periods of that fiscal year.
   */
  static async closeYear(fiscalYear: number, closedBy: string) {
    const periods = await prisma.fiscalPeriod.findMany({
      where: { fiscalYear },
      orderBy: { periodNumber: "asc" },
    });

    if (periods.length === 0) {
      throw new Error(`No fiscal periods found for fiscal year ${fiscalYear}.`);
    }
    if (periods.every((p) => p.status === "locked")) {
      throw new Error(`Fiscal year ${fiscalYear} is already closed and locked.`);
    }

    const startOfFY = periods[0].startDate;
    const endOfFY = periods[periods.length - 1].endDate;

    // Fetch all nominal accounts (Revenue & Expense) with their journal lines for this fiscal year
    const nominalAccounts = await prisma.account.findMany({
      where: {
        type: { in: ["revenue", "contra_revenue", "expense", "contra_expense"] },
        isActive: true,
      },
      include: {
        journalLines: {
          where: {
            journalEntry: {
              date: {
                gte: startOfFY,
                lte: endOfFY,
              },
              status: { in: ["posted", "reversed", "reversal"] },
            },
          },
        },
      },
    });

    // Calculate closing balance for each nominal account
    const closingLines: Array<{ accountId: string; debit: number; credit: number }> = [];
    let netIncome = 0; // Total Revenue - Total Expenses

    // Works for every P&L type (revenue, contra-revenue, expense, contra-expense) and for
    // balances on the "wrong" side: each account is closed by posting its net debit/credit back.
    for (const acc of nominalAccounts) {
      const netDebit = Math.round(acc.journalLines.reduce((s, l) => s + (l.debit - l.credit), 0) * 100) / 100;
      if (Math.abs(netDebit) > 0.01) {
        closingLines.push(
          netDebit > 0
            ? { accountId: acc.id, debit: 0, credit: netDebit }
            : { accountId: acc.id, debit: -netDebit, credit: 0 }
        );
        // Net income = credits - debits across all P&L accounts.
        netIncome -= netDebit;
      }
    }

    // Offset net income into Retained Earnings via AccountMappingService
    const retainedEarningsAcc = await AccountMappingService.resolveAccount({ transactionType: "retained_earnings_equity" });
    const roundedNetIncome = Math.round(netIncome * 100) / 100;

    if (roundedNetIncome > 0) {
      // Net Profit: Credit Retained Earnings
      closingLines.push({ accountId: retainedEarningsAcc.id, debit: 0, credit: roundedNetIncome });
    } else if (roundedNetIncome < 0) {
      // Net Loss: Debit Retained Earnings
      closingLines.push({ accountId: retainedEarningsAcc.id, debit: Math.abs(roundedNetIncome), credit: 0 });
    }

    let closingVoucher = null;
    if (closingLines.length > 0) {
      closingVoucher = await AccountsPostingService.post({
        date: endOfFY,
        memo: `[YEAR-END CLOSE] FY${fiscalYear} Zeroing Revenue & Expenses into Retained Earnings`,
        refType: "year_end_close",
        refId: `FY${fiscalYear}`,
        postedBy: closedBy,
        bypassPeriodLock: true, // Year-end close posts right on boundary
        // One closing voucher per fiscal year, ever: a re-run after a
        // partial failure returns this voucher instead of zeroing twice.
        idempotencyKey: `year_end_close:FY${fiscalYear}`,
        lines: closingLines,
      });
    }

    // Permanently lock all periods of this fiscal year
    await prisma.fiscalPeriod.updateMany({
      where: { fiscalYear },
      data: {
        status: "locked",
        closedBy,
        closedAt: new Date(),
      },
    });

    await prisma.financialAuditLog.create({
      data: {
        entity: "FiscalYear",
        entityId: `FY${fiscalYear}`,
        action: "CLOSE_YEAR",
        afterValue: JSON.stringify({
          fiscalYear,
          netIncome: roundedNetIncome,
          closingVoucherId: closingVoucher?.id,
          closedBy,
        }),
        userName: closedBy,
        userRole: "admin",
      },
    });

    return {
      success: true,
      fiscalYear,
      netIncome: roundedNetIncome,
      closingVoucher,
      lockedPeriodsCount: periods.length,
    };
  }

  static async listPeriods(fiscalYear: number) {
    return await prisma.fiscalPeriod.findMany({
      where: { fiscalYear },
      orderBy: { periodNumber: "asc" },
    });
  }

  static async lockPeriod(periodId: string, closedBy: string) {
    return await this.closeMonth(periodId, closedBy);
  }

  static async runYearEndClose(fiscalYear: number, closedBy: string) {
    return await this.closeYear(fiscalYear, closedBy);
  }
}
