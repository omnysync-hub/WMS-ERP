import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "./AccountsPostingService";
import { parseCsv, parseStatementDate, round2 } from "@/lib/voucherValidation";
import { resolveAccountByCodeForBranch } from "@/lib/branch/coa";

export interface ParsedStatementRow {
  statementDate: Date;
  valueDate?: Date;
  description: string;
  referenceNumber?: string;
  debit: number; // Deposit into bank
  credit: number; // Withdrawal from bank
  runningBalance?: number;
}

/**
 * Bank reconciliation (QA 2026-12-14 accounts-gl D1/D12).
 * Rules now enforced:
 * - The bank account must exist and be an active cash/bank posting ledger;
 *   no silent fallback to the mapped operating bank.
 * - Statement lines are stored under the canonical account id (legacy rows
 *   keyed by account code are still read).
 * - CSV is parsed RFC-4180 style (quoted commas), dates strictly, amounts
 *   cent-exact, both-sides and zero rows rejected with row errors, and
 *   re-importing the same file dedupes by content hash.
 * - Manual/automatic matches require the same account and the same amount
 *   on the same side; a journal line can be matched at most once
 *   (also a DB unique index).
 */
export class BankReconciliationService {
  /** Resolve + validate the bank account. Throws a 400-style message. */
  static async resolveBankAccount(bankAccountId: string) {
    const ref = String(bankAccountId || "").trim();
    if (!ref) throw new Error("Bank account is required.");
    const byId = await prisma.account.findUnique({
      where: { id: ref },
      include: { parent: { select: { code: true } }, financialAccount: { select: { id: true } } },
    });
    // Legacy code-keyed refs: code is only unique per branch now, and this
    // service has no branch context, so resolve in the main/legacy chart,
    // then re-fetch by id to keep the parent/financialAccount include that
    // isCashBankAccount needs.
    const byCode = byId ? null : await resolveAccountByCodeForBranch(ref, null);
    const account =
      byId ||
      (byCode
        ? await prisma.account.findUnique({
            where: { id: byCode.id },
            include: { parent: { select: { code: true } }, financialAccount: { select: { id: true } } },
          })
        : null);
    if (!account) {
      throw new Error(`Bank account '${ref}' not found. Choose a cash/bank account from the chart.`);
    }
    if (!AccountsPostingService.isCashBankAccount(account)) {
      throw new Error(
        `Account ${account.code} (${account.name}) is not an active cash or bank posting account, so it cannot be reconciled.`
      );
    }
    return account;
  }

  /** Statement-line keys for an account: canonical id + legacy code rows. */
  private static accountKeys(account: { id: string; code: string }): string[] {
    return account.id === account.code ? [account.id] : [account.id, account.code];
  }

  /**
   * Import CSV Bank Statement and create BankStatementLine records.
   * Format: Date, Description, Ref/Cheque#, Debit (Deposit), Credit (Withdrawal), Balance.
   * Invalid rows are reported, not silently skipped/shifted; valid rows in
   * the same file still import (atomically). Re-importing the same file
   * imports 0 new rows (duplicatesSkipped counts them).
   */
  static async importCsvStatement(bankAccountId: string, csvContent: string) {
    const account = await this.resolveBankAccount(bankAccountId);
    const rows = parseCsv(csvContent);
    if (rows.length <= 1) {
      throw new Error("CSV file contains no transaction rows.");
    }

    const batchImportId = `BATCH-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const parsedRows: (ParsedStatementRow & { importHash: string })[] = [];
    const rowErrors: string[] = [];
    const occurrence = new Map<string, number>();

    const parseAmount = (raw: string, label: string, rowNo: number): number | null => {
      const text = String(raw || "").trim();
      if (!text || text === "-" || text === "—") return 0;
      const negative = /^\(.*\)$/.test(text) || text.startsWith("-");
      const n = Number(text.replace(/[(),\s]/g, "").replace(/^(PKR|Rs\.?)/i, ""));
      if (!Number.isFinite(n)) {
        rowErrors.push(`Row ${rowNo}: ${label} '${raw}' is not a number.`);
        return null;
      }
      if (negative && n !== 0) {
        rowErrors.push(
          `Row ${rowNo}: ${label} is negative (${raw}). Put withdrawals in the Credit column and deposits in Debit, both positive.`
        );
        return null;
      }
      if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
        rowErrors.push(`Row ${rowNo}: ${label} '${raw}' has sub-cent precision.`);
        return null;
      }
      return round2(n);
    };

    // Skip header line (row 0)
    for (let i = 1; i < rows.length; i++) {
      const parts = rows[i];
      const rowNo = i + 1;
      if (parts.length < 4) {
        rowErrors.push(`Row ${rowNo}: expected at least 4 columns (Date, Description, Ref, Debit, Credit, Balance).`);
        continue;
      }
      const [dateStr, descRaw, ref, debitStr, creditStr, balStr] = parts;
      const parsedDate = parseStatementDate(dateStr);
      if (!parsedDate) {
        rowErrors.push(`Row ${rowNo}: date '${dateStr}' is not a valid calendar date (use YYYY-MM-DD or DD/MM/YYYY).`);
        continue;
      }
      const debit = parseAmount(debitStr, "Debit", rowNo);
      const credit = parseAmount(creditStr || "0", "Credit", rowNo);
      if (debit === null || credit === null) continue;
      if (debit > 0 && credit > 0) {
        rowErrors.push(`Row ${rowNo}: both Debit (${debit}) and Credit (${credit}) are filled. A statement line is either a deposit or a withdrawal.`);
        continue;
      }
      if (debit === 0 && credit === 0) {
        rowErrors.push(`Row ${rowNo}: both Debit and Credit are zero.`);
        continue;
      }
      let runningBalance: number | undefined;
      if (balStr && balStr.trim() !== "") {
        const balText = balStr.trim();
        const balNegative = /^\(.*\)$/.test(balText) || balText.startsWith("-");
        const bal = Number(balText.replace(/[(),\s]/g, "").replace(/^(PKR|Rs\.?)/i, ""));
        if (!Number.isFinite(bal)) {
          rowErrors.push(`Row ${rowNo}: balance '${balStr}' is not a number.`);
          continue;
        }
        runningBalance = round2(balNegative ? -bal : bal);
      }
      const description = (descRaw || "Bank Transaction").trim() || "Bank Transaction";
      const referenceNumber = ref?.trim() || undefined;
      // Dedupe identity: same account/date/description/ref/amounts/balance.
      // The occurrence counter keeps legitimately identical lines WITHIN one
      // file, while a re-import of the same file reproduces the same hashes.
      const identity = [
        account.id,
        parsedDate.toISOString(),
        description.toLowerCase(),
        referenceNumber || "",
        debit.toFixed(2),
        credit.toFixed(2),
        runningBalance === undefined ? "" : runningBalance.toFixed(2),
      ].join("|");
      const occ = occurrence.get(identity) || 0;
      occurrence.set(identity, occ + 1);
      const importHash = createHash("sha256").update(`${identity}|${occ}`).digest("hex");
      parsedRows.push({
        statementDate: parsedDate,
        description,
        referenceNumber,
        debit,
        credit,
        runningBalance,
        importHash,
      });
    }

    if (parsedRows.length === 0) {
      throw new Error(
        `No valid transaction rows could be parsed from the CSV file.${rowErrors.length ? ` ${rowErrors.slice(0, 5).join(" ")}` : ""}`
      );
    }

    const created = await prisma.$transaction(async (tx) => {
      const result = await tx.bankStatementLine.createMany({
        data: parsedRows.map((row) => ({
          bankAccountId: account.id,
          statementDate: row.statementDate,
          description: row.description,
          referenceNumber: row.referenceNumber || null,
          debit: row.debit,
          credit: row.credit,
          runningBalance: row.runningBalance ?? null,
          status: "unreconciled",
          batchImportId,
          importHash: row.importHash,
        })),
        skipDuplicates: true,
      });
      return result.count;
    });

    return {
      success: true,
      batchImportId,
      bankAccount: { id: account.id, code: account.code, name: account.name },
      importedCount: created,
      duplicatesSkipped: parsedRows.length - created,
      rowErrors,
    };
  }

  /**
   * Automatic Matching Engine: amount + side + account must agree, date
   * within +/- 3 days. A reference-number hit is a strong preference (the
   * old check returned true either way); among amount candidates the
   * reference match wins, then the closest date.
   */
  static async autoMatch(bankAccountId: string) {
    const account = await this.resolveBankAccount(bankAccountId);
    const keys = this.accountKeys(account);

    const unreconciledStatementLines = await prisma.bankStatementLine.findMany({
      where: { bankAccountId: { in: keys }, status: "unreconciled" },
      orderBy: [{ statementDate: "asc" }, { createdAt: "asc" }],
    });

    const alreadyMatchedIds = (
      await prisma.bankStatementLine.findMany({
        where: { matchedJournalLineId: { not: null } },
        select: { matchedJournalLineId: true },
      })
    )
      .map((l) => l.matchedJournalLineId)
      .filter(Boolean) as string[];

    const bookLines = await prisma.journalLine.findMany({
      where: {
        accountId: account.id,
        id: { notIn: alreadyMatchedIds },
        journalEntry: { status: { in: ["posted", "reversal"] } },
      },
      include: { journalEntry: true },
      orderBy: { journalEntry: { date: "asc" } },
    });

    let matchedCount = 0;
    const usedBookLineIds = new Set<string>();

    for (const stmtLine of unreconciledStatementLines) {
      // Both-sides / zero legacy lines can never match cleanly.
      if ((stmtLine.debit > 0) === (stmtLine.credit > 0)) continue;
      const stmtDate = new Date(stmtLine.statementDate).getTime();
      const candidates = bookLines
        .filter((b) => {
          if (usedBookLineIds.has(b.id)) return false;
          const isDebitMatch = stmtLine.debit > 0 && Math.abs(stmtLine.debit - b.debit) < 0.005 && b.credit === 0;
          const isCreditMatch = stmtLine.credit > 0 && Math.abs(stmtLine.credit - b.credit) < 0.005 && b.debit === 0;
          if (!isDebitMatch && !isCreditMatch) return false;
          const diffDays = Math.abs(stmtDate - new Date(b.journalEntry.date).getTime()) / 86_400_000;
          return diffDays <= 3;
        })
        .map((b) => {
          const ref = stmtLine.referenceNumber?.trim();
          const refHit =
            !!ref &&
            (b.journalEntry.memo.includes(ref) ||
              (b.journalEntry.refId || "").includes(ref) ||
              (b.journalEntry.voucherNumber || "") === ref);
          const diffDays = Math.abs(stmtDate - new Date(b.journalEntry.date).getTime()) / 86_400_000;
          return { b, refHit, diffDays };
        })
        .sort((x, y) => Number(y.refHit) - Number(x.refHit) || x.diffDays - y.diffDays);

      const candidate = candidates[0]?.b;
      if (candidate) {
        usedBookLineIds.add(candidate.id);
        await prisma.bankStatementLine.update({
          where: { id: stmtLine.id },
          data: {
            status: "matched",
            matchedJournalLineId: candidate.id,
            reconciledAt: new Date(),
            reconciledBy: "System Auto-Match",
          },
        });
        matchedCount++;
      }
    }

    return {
      success: true,
      totalProcessed: unreconciledStatementLines.length,
      matchedCount,
      remainingUnmatched: unreconciledStatementLines.length - matchedCount,
    };
  }

  /**
   * Manual matching: same account, same amount, same side, journal line
   * not already matched, statement line still unreconciled. Anything else
   * is rejected — reconciliation cannot be faked with an arbitrary pair.
   */
  static async manualMatch(statementLineId: string, journalLineId: string, matchedBy: string, matchedByRole = "accountant") {
    const stmt = await prisma.bankStatementLine.findUnique({ where: { id: statementLineId } });
    if (!stmt) throw new Error("Statement line not found.");
    if (stmt.status !== "unreconciled" || stmt.matchedJournalLineId) {
      throw new Error("This statement line is already reconciled. Unmatch it first if it was matched in error.");
    }
    if ((stmt.debit > 0) === (stmt.credit > 0)) {
      throw new Error("This statement line has both/neither debit and credit and cannot be matched. Correct the import first.");
    }
    const account = await this.resolveBankAccount(stmt.bankAccountId);

    const journalLine = await prisma.journalLine.findUnique({
      where: { id: journalLineId },
      include: { journalEntry: true, account: true },
    });
    if (!journalLine) throw new Error("Journal line not found.");
    if (journalLine.accountId !== account.id) {
      throw new Error(
        `Journal line is on account ${journalLine.account.code} (${journalLine.account.name}), but this statement is for ${account.code} (${account.name}). A statement line can only match a journal line on the same bank account.`
      );
    }
    if (!["posted", "reversal"].includes(journalLine.journalEntry.status)) {
      throw new Error(
        `Journal entry is '${journalLine.journalEntry.status}'; only posted entries can be reconciled.`
      );
    }
    const amountOk =
      stmt.debit > 0
        ? Math.abs(stmt.debit - journalLine.debit) < 0.005 && journalLine.credit === 0
        : Math.abs(stmt.credit - journalLine.credit) < 0.005 && journalLine.debit === 0;
    if (!amountOk) {
      throw new Error(
        `Amounts do not agree: statement line is ${stmt.debit > 0 ? `a deposit of PKR ${stmt.debit}` : `a withdrawal of PKR ${stmt.credit}`}, journal line is debit PKR ${journalLine.debit} / credit PKR ${journalLine.credit}. Match lines of the same amount and side, or post an adjusting journal first.`
      );
    }
    const already = await prisma.bankStatementLine.findFirst({
      where: { matchedJournalLineId: journalLineId, id: { not: statementLineId } },
      select: { id: true },
    });
    if (already) {
      throw new Error("This journal line is already matched to another statement line. Unmatch that line first.");
    }

    const updated = await prisma.bankStatementLine.update({
      where: { id: statementLineId },
      data: {
        status: "manually_reconciled",
        matchedJournalLineId: journalLineId,
        reconciledAt: new Date(),
        reconciledBy: matchedBy,
      },
    });

    await prisma.financialAuditLog.create({
      data: {
        entity: "BankStatementLine",
        entityId: statementLineId,
        action: "RECONCILE",
        afterValue: JSON.stringify({ journalLineId, matchedBy, accountCode: account.code }),
        userName: matchedBy,
        userRole: matchedByRole,
      },
    });

    return updated;
  }

  static async unmatch(statementLineId: string, unmatchedBy: string, unmatchedByRole = "accountant") {
    const stmt = await prisma.bankStatementLine.findUnique({ where: { id: statementLineId } });
    if (!stmt) throw new Error("Statement line not found.");
    const updated = await prisma.bankStatementLine.update({
      where: { id: statementLineId },
      data: {
        status: "unreconciled",
        matchedJournalLineId: null,
        reconciledAt: null,
        reconciledBy: null,
      },
    });

    await prisma.financialAuditLog.create({
      data: {
        entity: "BankStatementLine",
        entityId: statementLineId,
        action: "UNMATCH",
        afterValue: JSON.stringify({ status: "unreconciled", unmatchedBy }),
        userName: unmatchedBy,
        userRole: unmatchedByRole,
      },
    });

    return updated;
  }

  /**
   * Bank Reconciliation Statement (BRS).
   * Balance per Bank Statement + Deposits in Transit - Unpresented Cheques
   * = Reconciled Book Balance.
   * Latest statement balance: newest statementDate, tie-broken by import
   * order (createdAt/id) and ignoring lines without a running balance —
   * the old date-only pick could land on a same-date null-balance line and
   * report balancePerBank 0. Unmatched book lines exclude reversed
   * originals; a reversal counts only when its original was matched (so a
   * reversed-but-never-matched pair does not inflate both sides).
   */
  static async generateReconciliationStatement(bankAccountId: string) {
    const account = await this.resolveBankAccount(bankAccountId);
    const keys = this.accountKeys(account);

    const latestStatementLine = await prisma.bankStatementLine.findFirst({
      where: { bankAccountId: { in: keys }, runningBalance: { not: null } },
      orderBy: [{ statementDate: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    });
    const balancePerBank = latestStatementLine?.runningBalance ?? 0;

    const journalLines = await prisma.journalLine.findMany({
      where: {
        accountId: account.id,
        journalEntry: { status: { in: ["posted", "reversed", "reversal"] } },
      },
    });
    const balancePerBooks = round2(journalLines.reduce((sum, l) => sum + (l.debit - l.credit), 0));

    const matchedRows = await prisma.bankStatementLine.findMany({
      where: { bankAccountId: { in: keys }, matchedJournalLineId: { not: null } },
      select: { matchedJournalLineId: true },
    });
    const matchedLineIds = matchedRows.map((l) => l.matchedJournalLineId).filter(Boolean) as string[];
    const matchedSet = new Set(matchedLineIds);

    const candidateBookLines = await prisma.journalLine.findMany({
      where: {
        accountId: account.id,
        id: { notIn: matchedLineIds },
        journalEntry: { status: { in: ["posted", "reversal"] } },
      },
      include: { journalEntry: true },
      orderBy: [{ journalEntry: { date: "asc" } }, { id: "asc" }],
    });

    // A reversal line is a timing difference only if the original line it
    // reverses was already matched to the statement; otherwise original +
    // reversal cancel inside the books and neither belongs in the BRS.
    const reversalOriginalIds = candidateBookLines
      .filter((l) => l.journalEntry.status === "reversal" && l.journalEntry.reversalOfId)
      .map((l) => l.journalEntry.reversalOfId as string);
    const originalLines = reversalOriginalIds.length
      ? await prisma.journalLine.findMany({
          where: { journalEntryId: { in: reversalOriginalIds }, accountId: account.id },
          select: { id: true, journalEntryId: true },
        })
      : [];
    const matchedOriginalEntries = new Set(
      originalLines.filter((l) => matchedSet.has(l.id)).map((l) => l.journalEntryId)
    );
    const unmatchedBookLines = candidateBookLines.filter(
      (l) =>
        l.journalEntry.status === "posted" ||
        (l.journalEntry.reversalOfId && matchedOriginalEntries.has(l.journalEntry.reversalOfId))
    );

    const depositsInTransitLines = unmatchedBookLines.filter((l) => l.debit > 0);
    const depositsInTransit = round2(depositsInTransitLines.reduce((sum, l) => sum + l.debit, 0));
    const unpresentedChequesLines = unmatchedBookLines.filter((l) => l.credit > 0);
    const unpresentedCheques = round2(unpresentedChequesLines.reduce((sum, l) => sum + l.credit, 0));
    const adjustedBankBalance = round2(balancePerBank + depositsInTransit - unpresentedCheques);
    const discrepancy = round2(adjustedBankBalance - balancePerBooks);

    return {
      success: true,
      bankAccount: { id: account.id, code: account.code, name: account.name },
      asOfDate: new Date(),
      statement: {
        balancePerBank,
        depositsInTransit,
        depositsInTransitCount: depositsInTransitLines.length,
        unpresentedCheques,
        unpresentedChequesCount: unpresentedChequesLines.length,
        adjustedBankBalance,
        balancePerBooks,
        discrepancy,
        isReconciled: discrepancy === 0,
      },
      unmatchedDeposits: depositsInTransitLines.map((l) => ({
        id: l.id,
        date: l.journalEntry.date,
        memo: l.journalEntry.memo,
        refType: l.journalEntry.refType,
        refId: l.journalEntry.refId,
        voucherNumber: l.journalEntry.voucherNumber,
        amount: l.debit,
      })),
      unmatchedPayments: unpresentedChequesLines.map((l) => ({
        id: l.id,
        date: l.journalEntry.date,
        memo: l.journalEntry.memo,
        refType: l.journalEntry.refType,
        refId: l.journalEntry.refId,
        voucherNumber: l.journalEntry.voucherNumber,
        amount: l.credit,
      })),
    };
  }
}
