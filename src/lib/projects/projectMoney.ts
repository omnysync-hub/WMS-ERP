/**
 * Shared project-money guards (deep audit 2026-12-23, Projects API batch).
 *
 * One place for: retention source-of-truth, PKT date parsing, the
 * Track & Control feed assembly (material vs PR/PO de-duplication and
 * per-item PR/PO commitment), the overrun warn/block gate used by every
 * money door, and GL posting for petty cash / project expenses.
 * Fail-closed: a tracking or GL failure blocks the money action with a
 * clear error instead of silently leaking.
 */
import { prisma } from "@/lib/prisma";
import { pktDayFromString, pktStartOfDay, pktTodayStart } from "@/lib/pktTime";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { loadExpenseCategoryAccounts } from "@/lib/expenseCategoryAccount";
import {
  computeTrackControl,
  headForCategory,
  type TrackControlResult,
} from "./trackControl";
import { getTrackControlSettings } from "./trackControlSettings";

const db: any = prisma;

/** Same ceiling as a single GL voucher; no project money field may exceed it. */
export const MAX_PROJECT_AMOUNT = 100_000_000;
export const MAX_PROJECT_QTY = 10_000_000;

export const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
export const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
// Numeric fields accept a JSON number or a numeric string only
// (pass4-01 P3): Number(true)=1 and Number([5])=5 used to coerce
// boolean/array payloads into stored money/quantities.
const isNumericInput = (v: unknown) =>
  (typeof v === "number" && Number.isFinite(v)) ||
  (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)));
export const isSaneAmount = (v: unknown) =>
  isNumericInput(v) && Number(v) >= 0 && Number(v) <= MAX_PROJECT_AMOUNT;
export const isSanePositiveAmount = (v: unknown) =>
  isSaneAmount(v) && Number(v) > 0 && round2(Number(v)) > 0;
export const isSaneQty = (v: unknown) =>
  isNumericInput(v) && Number(v) >= 0 && Number(v) <= MAX_PROJECT_QTY;

/**
 * Retention held. Percent is the agreement when set (amount is kept in
 * sync on every write); a fixed amount with percent 0 stays fixed even
 * when a change order moves the contract.
 */
export function retentionOf(project: any): number {
  const contract = num(project?.contractValue);
  const pct = num(project?.retentionPercent);
  if (pct > 0) return round2((contract * pct) / 100);
  return round2(Math.max(0, num(project?.retentionAmount)));
}

/** Retention fields to persist for a write that may carry percent and/or amount. */
export function retentionWrite(
  contractValue: number,
  input: { retentionPercent?: unknown; retentionAmount?: unknown }
): { retentionPercent?: number; retentionAmount?: number } {
  const out: { retentionPercent?: number; retentionAmount?: number } = {};
  if (input.retentionPercent !== undefined) {
    out.retentionPercent = num(input.retentionPercent);
    out.retentionAmount = round2((contractValue * out.retentionPercent) / 100);
  }
  if (input.retentionAmount !== undefined) {
    out.retentionAmount = round2(num(input.retentionAmount));
    // An explicit amount with no percent is a fixed retention: clear the
    // percent so a later contract change does not silently rescale it.
    if (input.retentionPercent === undefined) out.retentionPercent = 0;
  }
  return out;
}

/** Parse a payload date as an Asia/Karachi calendar day. undefined = absent, null = invalid. */
export function parsePktDate(v: unknown): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  const text = String(v).trim();
  if (/T.*(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
    const d = new Date(text);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const day = pktDayFromString(text);
  return day ? pktStartOfDay(day.year, day.month, day.day) : null;
}

/** True when the instant is after the end of PKT today. */
export function isFuturePkt(d: Date): boolean {
  return d.getTime() > pktTodayStart().getTime() + 24 * 3600 * 1000 - 1;
}

export async function advisoryLock(tx: any, key: string): Promise<void> {
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, key);
}

// ---------------------------------------------------------------------------
// Track & Control feed assembly
// ---------------------------------------------------------------------------

export interface TrackSettingsShape {
  warnPercent: number;
  mode: "warn_approval" | "block";
  overrunMode: "warn_approval" | "block";
}

export async function readTrackSettings(): Promise<TrackSettingsShape> {
  const s = await getTrackControlSettings();
  return { warnPercent: s.warnPercent, mode: s.overrunMode, overrunMode: s.overrunMode };
}

const PR_EXCLUDED = ["draft", "rejected", "void", "cancelled", "canceled"];
const PO_DEAD = ["cancelled", "canceled", "void", "rejected"];
const MATERIAL_LIVE = ["am_accepted", "pm_approved", "awaiting_pr", "partially_issued", "issued", "purchased", "delivered", "installed"];

/**
 * Gather every actual/committed feed for one project and run the lib.
 *
 * Commitment rules (H4/H5):
 * - A PR linked from a material request (prId) is the same commitment as
 *   that request — counted once, through the material feed.
 * - A PR line whose BOQ item already has a live material request is the
 *   same material through the second door — excluded (the material feed
 *   counts it). Link the PR from the request (prId) to make this explicit.
 * - Commitment is per PR line (boqItemId carried) so the per-item gate
 *   sees it: live PO lines at PO cost + the unconverted PR remainder
 *   (quantity - convertedQuantity) at BOQ cost rate. A cancelled PO does
 *   not resurrect the converted portion; a partial PO does not drop the
 *   unconverted remainder. Void/draft/rejected PRs never count.
 */
export async function buildTrackControl(
  projectId: string,
  settings: TrackSettingsShape
): Promise<TrackControlResult> {
  const [boqItemsRaw, budgetHeads, materialRequests, legacyPettyEntries, deskPettyEntries, latestRevision, expenses, requisitions] =
    await Promise.all([
      db.bOQItem.findMany({ where: { projectId }, orderBy: { itemCode: "asc" } }),
      db.projectBudgetHead.findMany({ where: { projectId } }),
      db.projectMaterialRequest.findMany({ where: { projectId } }),
      db.projectPettyCashEntry.findMany({ where: { projectId } }),
      // Petty-desk entries (fix D, QA 03 D2): cleared float spend lives in
      // PettyCashEntry, not the legacy ProjectPettyCashEntry — feeding only
      // legacy made Track & Control actual miss cleared petty entirely.
      // Active entries on a released-or-later request count as actual
      // (same rule as legacy day entries); void/rejected/cancelled never.
      (async () => {
        try {
          const rows = await db.pettyCashEntry.findMany({
            where: { projectId, status: "active" },
            include: { request: { select: { status: true } } },
          });
          return rows.filter((r: any) =>
            ["released", "statement_submitted", "statement_approved", "partially_cleared", "claim_payable", "claim_paid", "cleared"].includes(
              String(r.request?.status || "").toLowerCase()
            )
          );
        } catch {
          return [];
        }
      })(),
      // Latest live revision for pre-contract cost (QA 03 D3).
      db.projectBoqRevision
        .findFirst({
          where: { projectId, status: { in: ["draft", "waiting_approval", "manager_approved", "contract"] } },
          orderBy: { revisionNo: "desc" },
        })
        .catch(() => null),
      prisma.projectExpense.findMany({ where: { projectId } }),
      prisma.purchaseRequisition.findMany({
        where: { projectId },
        include: {
          items: true,
          purchaseOrders: { include: { items: true } },
        },
      }),
    ]);
  // Pre-contract quoted cost (fix D, QA 03 D3): BOQ rows carry no cost
  // until the contract lock rewrites them, so quotedCost fell back to the
  // sale rate (margin 0) during BOQ stage. Overlay the latest live
  // revision's cost/margin by item code where the BOQ row has none.
  const revisionCostByCode = new Map<string, any>();
  for (const it of Array.isArray(latestRevision?.items) ? latestRevision.items : []) {
    if (it?.itemCode) revisionCostByCode.set(String(it.itemCode), it);
  }
  const boqItems = boqItemsRaw.map((b: any) => {
    if (num(b.costRate) > 0 || num(b.marginPercent) > 0) return b;
    const rev = revisionCostByCode.get(String(b.itemCode));
    if (!rev || !(num(rev.costRate) > 0 || num(rev.marginPercent) > 0)) return b;
    return { ...b, costRate: num(rev.costRate), marginPercent: num(rev.marginPercent) };
  });
  const pettyEntries = [
    ...legacyPettyEntries,
    ...(deskPettyEntries as any[]).map((e: any) => ({
      boqItemId: null,
      head: e.head || "petty_cash",
      amount: num(e.amount),
    })),
  ];
  const linkedPrIds = new Set(materialRequests.map((m: any) => m.prId).filter(Boolean));
  const materialCoveredBoq = new Set(
    materialRequests
      .filter((m: any) => m.boqItemId && MATERIAL_LIVE.includes(String(m.status)))
      .map((m: any) => m.boqItemId)
  );
  const boqById = new Map<string, any>(boqItems.map((b: any) => [b.id, b]));

  const committed: Array<{ amount: number; head: string; status: string; boqItemId: string | null }> = [];
  for (const r of requisitions as any[]) {
    if (PR_EXCLUDED.includes(String(r.status).toLowerCase())) continue;
    if (linkedPrIds.has(r.id)) continue;
    const livePos = (r.purchaseOrders || []).filter(
      (po: any) => !PO_DEAD.includes(String(po.status).toLowerCase())
    );
    const prItemById = new Map<string, any>((r.items || []).map((it: any) => [it.id, it]));
    let poItemTotal = 0;
    for (const po of livePos) {
      for (const poi of po.items || []) {
        const prItem = poi.prItemId ? prItemById.get(poi.prItemId) : null;
        const boqItemId = prItem?.boqItemId || null;
        if (boqItemId && materialCoveredBoq.has(boqItemId)) continue;
        const amount = round2(
          num(poi.lineTotal) > 0 ? num(poi.lineTotal) : Math.max(0, num(poi.quantity)) * Math.max(0, num(poi.unitCost))
        );
        if (amount > 0) {
          committed.push({ amount, head: "material", status: r.status, boqItemId });
          poItemTotal = round2(poItemTotal + amount);
        }
      }
    }
    // POs with no item rows (legacy): count the header total once, unlinked,
    // only when no PO line was already counted for this PR.
    if (poItemTotal === 0 && livePos.length) {
      const poTotal = round2(livePos.reduce((a: number, po: any) => a + Math.max(0, num(po.totalAmount)), 0));
      if (poTotal > 0) committed.push({ amount: poTotal, head: "material", status: r.status, boqItemId: null });
    }
    // Unconverted remainder per PR line.
    for (const it of r.items || []) {
      if (it.boqItemId && materialCoveredBoq.has(it.boqItemId)) continue;
      const remainingQty = Math.max(0, num(it.quantity) - Math.max(0, num(it.convertedQuantity)));
      if (remainingQty <= 0) continue;
      const boq = it.boqItemId ? boqById.get(it.boqItemId) : null;
      const rate = boq && num(boq.costRate) > 0 ? num(boq.costRate) : num(it.estimatedPrice);
      const amount = round2(remainingQty * Math.max(0, rate));
      if (amount > 0) {
        committed.push({ amount, head: "material", status: r.status, boqItemId: it.boqItemId || null });
      }
    }
  }

  return computeTrackControl({
    boqItems,
    budgetHeads,
    materialRequests,
    pettyEntries,
    expenses,
    committed,
    settings: { warnPercent: settings.warnPercent, overrunMode: settings.mode },
  });
}

// ---------------------------------------------------------------------------
// Petty cash slips (petty desk)
// ---------------------------------------------------------------------------

const PETTY_SLIP_DONE = ["cleared", "rejected", "cancelled"];
const PETTY_SLIP_WAITING: Record<string, string> = {
  requested: "waiting for approval",
  approved: "waiting for Accounts to pay",
  released: "waiting for receipts",
  statement_submitted: "waiting for the statement to be approved",
  statement_approved: "waiting for Accounts to clear",
  partially_cleared: "waiting for the short amount",
  claim_payable: "waiting for Accounts to pay the extra",
};

/** One line per petty slip that still has to be finished before the project can close. */
export async function openPettySlips(projectId: string): Promise<string[]> {
  const rows = await db.pettyCashRequest.findMany({
    where: { projectId, status: { notIn: PETTY_SLIP_DONE } },
    select: { slipNumber: true, requesterName: true, status: true },
    orderBy: { createdAt: "asc" },
  });
  return rows.map(
    (r: any) => `Petty cash ${r.slipNumber} (${r.requesterName}) is ${PETTY_SLIP_WAITING[r.status] || "not cleared"}`
  );
}

/** Cash given and spent through petty slips. A cleared slip nets to zero. */
export async function pettySlipTotals(projectId: string): Promise<{ given: number; spent: number }> {
  const rows = await db.pettyCashRequest.findMany({
    where: { projectId, status: { notIn: ["requested", "approved", "rejected", "cancelled"] } },
    select: { status: true, releasedAmount: true, returnedAmount: true, entries: { where: { status: "active" }, select: { amount: true } } },
  });
  let given = 0;
  let spent = 0;
  for (const r of rows) {
    const slipSpent = r.entries.reduce((s: number, e: any) => s + num(Number(e.amount)), 0);
    spent += slipSpent;
    given += r.status === "cleared" ? slipSpent : num(Number(r.releasedAmount)) - num(Number(r.returnedAmount));
  }
  return { given: round2(given), spent: round2(spent) };
}

// ---------------------------------------------------------------------------
// Overrun gate (warn_approval / block setter, honoured by every money door)
// ---------------------------------------------------------------------------

export type OverrunGateResult =
  | { blocked: { message: string; status: number; detail: Record<string, unknown> } }
  | { issue: any | null };

/**
 * Gate an incremental spend against the quoted/budget basis.
 * `addAmount` is the NEW exposure this action adds (for a rate raise,
 * only the increase over what is already counted). Block mode refuses
 * unless an approved overrun issue covers the projected total;
 * warn_approval refuses until acknowledgeOverrun, then logs an open
 * issue. A tracking read failure fails closed (503).
 */
export async function overrunGate(opts: {
  project: any;
  actorName: string;
  payload: any;
  addAmount: number;
  boqItemId?: string | null;
  head?: string | null;
  title: string;
}): Promise<OverrunGateResult> {
  const { project, payload } = opts;
  const addAmount = round2(opts.addAmount);
  if (!(addAmount > 0)) return { issue: null };
  if (addAmount > MAX_PROJECT_AMOUNT) {
    return {
      blocked: {
        message: `Amount PKR ${addAmount.toLocaleString()} exceeds the maximum single amount of PKR ${MAX_PROJECT_AMOUNT.toLocaleString()}. Split it or ask an administrator to review it.`,
        status: 400,
        detail: { code: "AMOUNT_TOO_LARGE" },
      },
    };
  }
  const settings = await readTrackSettings();
  let tc: TrackControlResult;
  try {
    tc = await buildTrackControl(project.id, settings);
  } catch {
    return {
      blocked: {
        message:
          "Track & Control could not be read, so the overrun gate cannot verify this spend. Retry; if it persists, contact admin.",
        status: 503,
        detail: { code: "TRACK_UNAVAILABLE" },
      },
    };
  }
  let basis = 0;
  let spent = 0;
  let label = "";
  if (opts.boqItemId) {
    const item = (tc.perItem || []).find((i) => i.boqItemId === opts.boqItemId);
    if (item) {
      basis = num(item.costQuoted) > 0 ? num(item.costQuoted) : num(item.quotedAmount);
      spent = num(item.committed) + num(item.actual);
      label = `BOQ item ${item.itemCode} (${item.description})`;
    }
  }
  if (!basis && opts.head) {
    const head = (tc.perHead || []).find((h) => h.head === opts.head);
    if (head) {
      basis = num(head.budget) > 0 ? num(head.budget) : num(head.quoted);
      spent = num(head.committed) + num(head.actual);
      label = `budget head '${opts.head}'`;
    }
  }
  if (!basis) {
    basis = 0;
    spent = num(tc.totals?.exposure);
    label = label || "this project (no approved budget / quoted cost basis)";
  }
  const projected = round2(spent + addAmount);
  if (basis > 0 && projected <= basis + 0.01) return { issue: null };

  const approved = await db.projectOverrunIssue.findFirst({
    where: {
      projectId: project.id,
      status: "approved",
      ...(opts.boqItemId ? { boqItemId: opts.boqItemId } : {}),
      ...(opts.head && !opts.boqItemId ? { head: opts.head } : {}),
    },
    orderBy: { createdAt: "desc" },
  });
  if (approved && num(approved.actualAmount) >= projected - 0.01) return { issue: null };

  const detail: Record<string, unknown> = {
    code: "OVERRUN",
    label,
    basis: round2(basis),
    spent: round2(spent),
    addAmount,
    projected,
    overBy: round2(projected - basis),
    mode: settings.mode,
  };
  if (settings.mode === "block") {
    return {
      blocked: {
        message:
          `Blocked: this would exceed the quoted amount for ${label} by PKR ${round2(projected - basis).toLocaleString()}. ` +
          `Raise an overrun issue and get it approved first (Settings: project overrun mode = block).`,
        status: 409,
        detail,
      },
    };
  }
  if (!payload?.acknowledgeOverrun) {
    return {
      blocked: {
        message:
          `This puts ${label} PKR ${round2(projected - basis).toLocaleString()} over the quoted amount. ` +
          `If you go ahead, it is sent to the Project Manager for approval.`,
        status: 409,
        detail: { ...detail, code: "OVERRUN_WARNING", requiresAcknowledgement: true },
      },
    };
  }
  const issue = await db.projectOverrunIssue.create({
    data: {
      projectId: project.id,
      boqItemId: opts.boqItemId || null,
      head: opts.head || null,
      title: opts.title,
      reason:
        String(payload.overrunReason || "").trim() ||
        `Projected spend PKR ${projected.toLocaleString()} exceeds quoted PKR ${round2(basis).toLocaleString()} for ${label}.`,
      quotedAmount: round2(basis),
      actualAmount: projected,
      status: "open",
      requestedBy: opts.actorName,
    },
  });
  return { issue };
}

// ---------------------------------------------------------------------------
// GL posting for project cash movements (H7)
// ---------------------------------------------------------------------------

async function expenseAccountFor(tx: any, category?: string | null) {
  const byCategory = await loadExpenseCategoryAccounts(tx)
    .then((lookup) => lookup(category || undefined))
    .catch(() => null);
  if (byCategory) return byCategory;
  return AccountMappingService.resolveAccount({
    transactionType: "expense_reimbursement_expense",
    prismaClient: tx,
  });
}

async function disbursingAccount(tx: any) {
  return AccountMappingService.resolveAccount({
    transactionType: "expense_reimbursement_disbursing",
    prismaClient: tx,
  });
}

async function floatAccount(tx: any) {
  // Supervisor petty float receivable (11202 advance float).
  return AccountMappingService.resolveAccount({
    transactionType: "advance_granted_receivable",
    prismaClient: tx,
  });
}

/** Group amounts by expense account and return debit lines. */
async function expenseLines(
  tx: any,
  parts: Array<{ amount: number; category?: string | null }>
): Promise<Array<{ accountId: string; debit: number; credit: number }>> {
  const byAccount = new Map<string, number>();
  for (const part of parts) {
    const amount = round2(part.amount);
    if (!(amount > 0)) continue;
    const acc = await expenseAccountFor(tx, part.category);
    byAccount.set(acc.id, round2((byAccount.get(acc.id) || 0) + amount));
  }
  return [...byAccount.entries()].map(([accountId, debit]) => ({ accountId, debit, credit: 0 }));
}

/** Petty issue: Dr supervisor float / Cr cash drawer. */
export async function postPettyIssue(
  tx: any,
  opts: { project: any; dayId: string; amount: number; date: Date; postedBy: string }
) {
  const amount = round2(opts.amount);
  if (!(amount > 0)) return null;
  const [floatAcc, cashAcc] = await Promise.all([floatAccount(tx), disbursingAccount(tx)]);
  if (floatAcc.id === cashAcc.id) {
    throw new Error(
      "Petty cash GL accounts are mapped to the same account (advance float and disbursing drawer). Fix Accounts > Setup mappings before issuing petty cash."
    );
  }
  return AccountsPostingService.post({
    date: opts.date,
    memo: `Petty cash issued for project ${opts.project.projectNumber} (${opts.project.name})`,
    refType: "project_petty_issue",
    refId: opts.dayId,
    idempotencyKey: `project_petty_issue:${opts.dayId}`,
    postedBy: opts.postedBy,
    lines: [
      { accountId: floatAcc.id, debit: amount, credit: 0 },
      { accountId: cashAcc.id, debit: 0, credit: amount },
    ],
    tx,
  });
}

/**
 * Petty clear: Dr expense (per entry head) + Dr cash drawer (unspent
 * returned) / Cr supervisor float (opening + issued). The float leg is
 * the full funded amount so the float returns to zero for the day.
 */
export async function postPettyClear(
  tx: any,
  opts: {
    project: any;
    day: any;
    entries: Array<{ amount: number; head?: string | null }>;
    postedBy: string;
  }
) {
  const funded = round2(num(opts.day.opening) + num(opts.day.issued));
  const spent = round2(opts.entries.reduce((s, e) => s + num(e.amount), 0));
  const remaining = round2(funded - spent);
  if (remaining < -0.01) {
    throw new Error(
      `Petty day spent PKR ${spent.toLocaleString()} exceeds funded PKR ${funded.toLocaleString()}; accounts cannot clear it. Correct the entries first.`
    );
  }
  if (!(funded > 0)) return null;
  const [floatAcc, cashAcc] = await Promise.all([floatAccount(tx), disbursingAccount(tx)]);
  const lines = await expenseLines(
    tx,
    opts.entries.map((e) => ({ amount: num(e.amount), category: e.head || "petty_cash" }))
  );
  if (remaining > 0.005) lines.push({ accountId: cashAcc.id, debit: remaining, credit: 0 });
  // Balance exactly to the funded float (paisa rounding on grouped lines).
  const debitTotal = round2(lines.reduce((s, l) => s + l.debit, 0));
  if (Math.abs(debitTotal - funded) > 0.01) {
    throw new Error("Petty clear posting does not balance to the funded amount; accounts must review this day.");
  }
  lines.push({ accountId: floatAcc.id, debit: 0, credit: funded });
  return AccountsPostingService.post({
    memo: `Petty cash cleared for project ${opts.project.projectNumber} (${opts.project.name})`,
    refType: "project_petty_clear",
    refId: opts.day.id,
    idempotencyKey: `project_petty_clear:${opts.day.id}`,
    postedBy: opts.postedBy,
    lines,
    tx,
  });
}

/** Own-pocket claim payment / project expense: Dr expense / Cr cash drawer. */
export async function postProjectExpenseGl(
  tx: any,
  opts: {
    project: any;
    refId: string;
    idempotencyKey: string;
    memo: string;
    parts: Array<{ amount: number; category?: string | null }>;
    date?: Date;
    postedBy: string;
  }
) {
  const total = round2(opts.parts.reduce((s, p) => s + num(p.amount), 0));
  if (!(total > 0)) return null;
  const cashAcc = await disbursingAccount(tx);
  const lines = await expenseLines(tx, opts.parts);
  lines.push({ accountId: cashAcc.id, debit: 0, credit: total });
  return AccountsPostingService.post({
    ...(opts.date ? { date: opts.date } : {}),
    memo: opts.memo,
    refType: "project_expense",
    refId: opts.refId,
    idempotencyKey: opts.idempotencyKey,
    postedBy: opts.postedBy,
    lines,
    tx,
  });
}

export { headForCategory };
