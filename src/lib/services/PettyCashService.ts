/**
 * PettyCashService — module 07 petty cash request chain (2026-12-24).
 *
 * Request -> AM/PM approve -> accountant release -> daily entries/slips ->
 * statement submit -> AM/PM statement approve -> accountant clear -> new
 * request only after cleared.
 *
 * Storage: new tables from prisma/sql/2026-12-24-petty-cash.sql, accessed by
 * raw SQL so this module typechecks and runs WITHOUT a schema.prisma change
 * (parallel-build ownership rule). If the integrator later adds Prisma
 * models with the same names, this service keeps working unchanged.
 *
 * Money / GL (AccountsPostingService, inside the same transaction):
 *   top-up   Dr 11102 Petty Cash          Cr 11101/11103/11104 (whitelist)
 *   release  Dr 11202 Employee Advances   Cr 11102   (party = holder)
 *   clear    Dr expense accounts (per entry category) + Dr 11102 (returned)
 *            Cr 11202 (spent + returned); excess spend Cr 21103 payable
 *   settle   Dr 11102                     Cr 11202   (shortfall repaid)
 *   pay      Dr 21103                     Cr 11102   (excess claim paid)
 * No silent drawer fallback: a missing/inactive/group account is an error
 * naming the code, never a substitution (audit G8).
 *
 * Guards: partial unique indexes (one open per requester + per project),
 * row locks + conditional transitions, idempotency keys on create and every
 * money action, GL idempotency keys, entry fingerprint + receipt-hash
 * uniques, cross-check against JobExpenseClaim (food/fuel) and legacy
 * ProjectExpense petty_spend, legacy ProjectPettyCashDay open-day block,
 * daily-close lock, segregation of duties (requester never approves,
 * releases or clears own float; cashier never releases/clears).
 */
import { siteWorkStarted, SITE_WORK_NOT_STARTED } from "@/lib/projects/stageRules";
import { createHash, randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, type ErpActor } from "@/lib/auth/erpActor";
import { pktDateString, pktDayFromString, pktStartOfDay, pktParts } from "@/lib/pktTime";
import { validateReceiptPhotos } from "@/lib/receiptUrl";
import { isJobPhotoRef, readJobPhoto, readJobPhotoMeta, JOB_PHOTO_URL_PREFIX } from "@/lib/jobPhotos";
import { loadExpenseCategoryAccounts } from "@/lib/expenseCategoryAccount";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import {
  PETTY_GL,
  PETTY_HEADS,
  PETTY_MAX_REQUEST,
  HEAD_CATEGORY,
  canTransition,
  clearanceMath,
  dailyBalance,
  dailySlipNumber,
  isClaimRoutedCategory,
  isNonNegAmount,
  isOpenStatus,
  isPosAmount,
  normalizeTitle,
  round2,
  slipNumber,
  validateReturned,
  type DailyBalance,
  type PettyHead,
} from "@/lib/petty/pettyCash";

export class PettyError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
const bad = (msg: string, code = "PETTY_BAD_REQUEST") => new PettyError(400, code, msg);
const conflict = (msg: string, code: string, extra: Record<string, unknown> = {}) =>
  new PettyError(409, code, msg, extra);
const forbidden = (msg: string) => new PettyError(403, "PERMISSION_DENIED", msg);

export interface PettyActorCtx {
  actor: ErpActor;
  employeeId: string | null;
  has: (key: string) => boolean;
}

export async function pettyActorCtx(actor: ErpActor): Promise<PettyActorCtx> {
  let employeeId: string | null = null;
  if (actor.id && actor.role !== "anonymous") {
    const byId = await prisma.employee.findUnique({ where: { id: actor.id }, select: { id: true } });
    if (byId) employeeId = byId.id;
    else {
      const byUser = await prisma.employee.findUnique({ where: { erpUserId: actor.id }, select: { id: true } });
      employeeId = byUser?.id ?? null;
    }
  }
  return { actor, employeeId, has: (k) => actorHasPermission(actor, k) };
}

const role = (ctx: PettyActorCtx) => (ctx.actor.role || "").toLowerCase();
/** Identity that owns a float: employee id when linked, else the ERP user id. */
const requesterKeyOf = (ctx: PettyActorCtx) => ctx.employeeId || ctx.actor.id;

/**
 * AM/PM approver: the project's Assistant Manager / Project Manager by
 * assignment, a manager/admin, or a holder of the proposed petty.approve key
 * (integrator adds it to permissions.ts; unknown keys simply never match).
 */
function approverLabel(ctx: PettyActorCtx, project: any | null): string | null {
  if (ctx.employeeId && project?.assistantManagerId && ctx.employeeId === project.assistantManagerId) return "AM";
  if (ctx.employeeId && project?.managerId && ctx.employeeId === project.managerId) return "PM";
  if (["manager", "admin"].includes(role(ctx))) return role(ctx);
  if (ctx.has("petty.approve") || ctx.has("projects.petty_approve")) return role(ctx) || "approver";
  return null;
}

/** Accountant release/clear: accountant, head of accounts or admin. Never cashier. */
function isAccountant(ctx: PettyActorCtx): boolean {
  if (role(ctx) === "cashier") return false;
  if (["accountant", "head_accounts", "admin"].includes(role(ctx))) return true;
  return ctx.has("petty.release") || ctx.has("projects.petty_clear");
}

function assertNotRequester(ctx: PettyActorCtx, req: any, what: string) {
  if (requesterKeyOf(ctx) === req.requesterKey || (ctx.employeeId && ctx.employeeId === req.requesterEmployeeId)) {
    throw forbidden(`Segregation of duties: the requester cannot ${what} their own petty cash.`);
  }
}

// ---------------------------------------------------------------------------
// Raw row access
// ---------------------------------------------------------------------------
const REQ_COLS = Prisma.sql`
  "id","slipNumber","projectId","requesterKey","requesterEmployeeId","requesterName","purpose",
  "requestedAmount"::float8 AS "requestedAmount","approvedAmount"::float8 AS "approvedAmount",
  "releasedAmount"::float8 AS "releasedAmount","spentAmount"::float8 AS "spentAmount",
  "returnedAmount"::float8 AS "returnedAmount","shortfallAmount"::float8 AS "shortfallAmount",
  "excessAmount"::float8 AS "excessAmount","status","businessDate",
  "approvedBy","approvedByRole","approvedAt","rejectedBy","rejectedAt","rejectReason",
  "releasedBy","releasedAt","releaseJournalId","statementSubmittedAt",
  "statementApprovedBy","statementApprovedAt","clearedBy","clearedAt",
  "clearJournalId","settleJournalId","payJournalId","notes","createdAt","updatedAt"`;

type Tx = Prisma.TransactionClient;

async function getRequest(db: Tx | typeof prisma, id: string, lock = false): Promise<any | null> {
  const rows = await (db as any).$queryRaw(
    Prisma.sql`SELECT ${REQ_COLS} FROM "PettyCashRequest" WHERE "id" = ${id} ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`
  );
  return rows[0] ?? null;
}

async function getEntries(db: Tx | typeof prisma, requestId: string): Promise<any[]> {
  return (db as any).$queryRaw(Prisma.sql`
    SELECT "id","requestId","projectId","title","head","category","amount"::float8 AS "amount",
           "expenseDate","receiptUrl","status","voidReason","createdBy","createdAt"
    FROM "PettyCashEntry" WHERE "requestId" = ${requestId} ORDER BY "createdAt" ASC`);
}

async function getEvents(db: Tx | typeof prisma, requestId: string): Promise<any[]> {
  return (db as any).$queryRaw(Prisma.sql`
    SELECT "id","action","actorName","actorRole","amount"::float8 AS "amount","journalId","notes","createdAt"
    FROM "PettyCashEvent" WHERE "requestId" = ${requestId} ORDER BY "createdAt" ASC`);
}

/** Project via to_jsonb so assistantManagerId/supervisorId work on trees that have them and trees that do not. */
async function getProject(db: Tx | typeof prisma, projectId: string | null): Promise<any | null> {
  if (!projectId) return null;
  const rows = await (db as any).$queryRaw(
    Prisma.sql`SELECT to_jsonb(p) AS j FROM "Project" p WHERE p."id" = ${projectId}`
  );
  return rows[0]?.j ?? null;
}

async function addEvent(
  tx: Tx,
  e: {
    requestId: string | null;
    action: string;
    ctx: PettyActorCtx;
    amount?: number | null;
    journalId?: string | null;
    notes?: string | null;
    idempotencyKey?: string | null;
  }
): Promise<string> {
  const id = randomUUID();
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "PettyCashEvent" ("id","requestId","action","actorId","actorName","actorRole","amount","journalId","notes","idempotencyKey")
    VALUES (${id}, ${e.requestId}, ${e.action}, ${e.ctx.actor.id}, ${e.ctx.actor.name || e.ctx.actor.role},
            ${e.ctx.actor.role}, ${e.amount ?? null}, ${e.journalId ?? null}, ${e.notes ?? null}, ${e.idempotencyKey ?? null})`);
  return id;
}

/** Replay guard: same idempotency key + action + request returns the current state instead of re-posting. */
async function replayIfSeen(tx: Tx, action: string, requestId: string, key?: string | null): Promise<any | null> {
  if (!key) return null;
  const rows = await tx.$queryRaw<any[]>(Prisma.sql`
    SELECT "id" FROM "PettyCashEvent" WHERE "idempotencyKey" = ${key} AND "action" = ${action} AND "requestId" = ${requestId}`);
  if (!rows.length) return null;
  const req = await getRequest(tx, requestId);
  return { ...req, entries: await getEntries(tx, requestId), replayed: true };
}

async function assertDayNotLocked(tx: Tx, date = pktDateString()) {
  const rows = await tx.$queryRaw<any[]>(
    Prisma.sql`SELECT "date" FROM "PettyCashDailyClose" WHERE "date" = ${date}`
  );
  if (rows.length) {
    throw conflict(
      `Petty cash for ${date} (PKT) is already closed and locked. Money actions post from the next PKT day.`,
      "PETTY_DAY_LOCKED",
      { date }
    );
  }
}

async function accountByCode(tx: Tx, code: string) {
  const acc = await tx.account.findUnique({ where: { code } });
  if (!acc) throw new PettyError(422, "PETTY_ACCOUNT_MISSING", `GL account ${code} does not exist. Create it in the chart of accounts; petty cash will not substitute another drawer.`);
  if (!acc.isActive) throw new PettyError(422, "PETTY_ACCOUNT_INACTIVE", `GL account ${code} (${acc.name}) is inactive.`);
  const children = await tx.account.count({ where: { parentId: acc.id } });
  if (children > 0) throw new PettyError(422, "PETTY_ACCOUNT_GROUP", `GL account ${code} (${acc.name}) is a group account; post to a leaf account.`);
  return acc;
}

async function glBalance(tx: Tx, accountId: string, before?: Date): Promise<number> {
  const agg = await tx.journalLine.aggregate({
    where: {
      accountId,
      journalEntry: {
        status: { in: ["posted", "reversed", "reversal"] },
        ...(before ? { date: { lt: before } } : {}),
      },
    },
    _sum: { debit: true, credit: true },
  });
  return round2((agg._sum.debit || 0) - (agg._sum.credit || 0));
}

function isUniqueViolation(e: any): boolean {
  return e?.code === "P2002" || String(e?.message || "").includes("23505") || String(e?.message || "").includes("unique");
}

const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());

/**
 * Petty overspend policy (fix3-A, pass3-03 observation; client-policy
 * option, never hardcoded): AppSetting `petty_overspend_mode`.
 *  - "cap_released_pm_excess" (DEFAULT): entries are capped at
 *    released + explicitly PM/AM-approved excess (approve_excess event).
 *    Excess beyond that is refused at entry time; statement approval of
 *    an already-over statement needs explicit approveExcess=true, which
 *    records the approved excess. Clear then posts claim_payable only
 *    for the approved excess.
 *  - "allow_excess": legacy behaviour (entries may exceed released;
 *    excess becomes claim_payable after statement approval).
 * Setter: POST /api/petty-cash {action:"update_overspend_setting", mode}
 * (settings.accounting/admin); read: GET /api/petty-cash?settings=1.
 */
export type PettyOverspendMode = "cap_released_pm_excess" | "allow_excess";
export async function getPettyOverspendMode(db: Tx | typeof prisma = prisma): Promise<PettyOverspendMode> {
  const row = await (db as any).appSetting?.findUnique({ where: { key: "petty_overspend_mode" } }).catch(() => null);
  return row?.value === "allow_excess" ? "allow_excess" : "cap_released_pm_excess";
}
export async function updatePettyOverspendMode(ctx: PettyActorCtx, payload: any) {
  if (!ctx.has("settings.accounting") && role(ctx) !== "admin") {
    throw forbidden("Only settings.accounting (or admin) can change the petty overspend policy.");
  }
  const mode = str(payload.mode || payload.pettyOverspendMode);
  if (!["cap_released_pm_excess", "allow_excess"].includes(mode)) {
    throw bad("mode must be 'cap_released_pm_excess' (default: cap at released + PM-approved excess) or 'allow_excess' (legacy).");
  }
  await prisma.appSetting.upsert({
    where: { key: "petty_overspend_mode" },
    create: { key: "petty_overspend_mode", value: mode, updatedBy: ctx.actor.name },
    update: { value: mode, updatedBy: ctx.actor.name },
  });
  return { pettyOverspendMode: mode };
}
async function approvedExcessTotal(tx: Tx, requestId: string): Promise<number> {
  const rows = await tx.$queryRaw<any[]>(Prisma.sql`
    SELECT COALESCE(SUM("amount"),0)::float8 AS total FROM "PettyCashEvent"
    WHERE "requestId" = ${requestId} AND "action" = 'approve_excess'`);
  return round2(rows[0]?.total || 0);
}

// ---------------------------------------------------------------------------
// Create / approve / reject / cancel
// ---------------------------------------------------------------------------
/** What has to happen to an open slip before its holder can ask again. */
const OPEN_REQUEST_NEXT_STEP: Record<string, string> = {
  requested: "It is waiting for approval. Cancel it if you need a different amount.",
  approved: "It is approved and waiting for accounts to pay it.",
  released: "Submit its statement with receipts first.",
  statement_submitted: "Its statement is waiting for approval.",
  statement_approved: "Its statement is waiting for accounts to clear it.",
  partially_cleared: "Accounts has cleared part of it. The rest must be cleared first.",
  claim_payable: "Accounts still has to pay back the extra amount spent.",
};

export async function createRequest(ctx: PettyActorCtx, payload: any) {
  const purpose = str(payload.purpose);
  const amount = round2(Number(payload.amount));
  const projectId = str(payload.projectId) || null;
  const idempotencyKey = str(payload.idempotencyKey) || null;
  if (!purpose) throw bad("Purpose is required for a petty cash request.");
  if (!isPosAmount(amount)) throw bad("Requested amount must be greater than zero.");
  if (amount > PETTY_MAX_REQUEST) throw bad(`Requested amount exceeds the petty limit of PKR ${PETTY_MAX_REQUEST.toLocaleString()}. Split it or route it as a voucher/PO.`);
  const key = requesterKeyOf(ctx);

  return prisma.$transaction(async (tx) => {
    if (idempotencyKey) {
      const seen = await tx.$queryRaw<any[]>(
        Prisma.sql`SELECT ${REQ_COLS} FROM "PettyCashRequest" WHERE "idempotencyKey" = ${idempotencyKey}`
      );
      if (seen.length) return { ...seen[0], replayed: true };
    }
    const project = await getProject(tx, projectId);
    if (projectId && !project) throw new PettyError(404, "PETTY_PROJECT_NOT_FOUND", "Project not found.");
    if (project && !siteWorkStarted(project.stage)) throw conflict(SITE_WORK_NOT_STARTED, "PETTY_WRONG_STAGE");
    // Project petty cash is held by its supervisor (PM/AM may ask too). A
    // team member asking also used to lock the supervisor out, because one
    // project has one open petty cash at a time.
    if (project && !(ctx.employeeId && ctx.employeeId === project.supervisorId) && !approverLabel(ctx, project)) {
      throw new PettyError(403, "SUPERVISOR_ONLY", "Only the project supervisor can ask for this project's petty cash. If you paid from your own pocket, send an expense claim with the receipt.");
    }

    // Serialise creators per requester/project; partial unique indexes backstop.
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`petty:requester:${key}`}))`);
    if (projectId) await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`petty:project:${projectId}`}))`);

    const open = await tx.$queryRaw<any[]>(Prisma.sql`
      SELECT ${REQ_COLS} FROM "PettyCashRequest"
      WHERE "status" IN ('requested','approved','released','statement_submitted','statement_approved','partially_cleared','claim_payable')
        AND ("requesterKey" = ${key} OR (${projectId}::text IS NOT NULL AND "projectId" = ${projectId}))
      ORDER BY "createdAt" DESC LIMIT 1`);
    if (open.length) {
      const o = open[0];
      const mine = o.requesterKey === key;
      const heldFor = await getProject(tx, o.projectId);
      const slip = `${o.slipNumber} (PKR ${Number(o.releasedAmount || o.approvedAmount || o.requestedAmount).toLocaleString()}${heldFor ? `, ${heldFor.projectNumber} ${heldFor.name}` : ""})`;
      const waitingFor = OPEN_REQUEST_NEXT_STEP[o.status] || "It must be cleared first.";
      throw conflict(
        mine
          ? `You already have petty cash ${slip}. ${waitingFor}`
          : `${o.requesterName} already has petty cash for this project: ${slip}. ${waitingFor}`,
        "PETTY_OPEN_EXISTS",
        { openRequestId: o.id, slipNumber: o.slipNumber, status: o.status, projectId: o.projectId }
      );
    }

    // Legacy project petty day still holding company cash -> do not run two
    // floats for one project. Own-pocket days are a person's own money and
    // days with no cash issued hold nothing, so neither blocks a request.
    if (projectId) {
      const reg = await tx.$queryRaw<any[]>(
        Prisma.sql`SELECT to_regclass('"ProjectPettyCashDay"')::text AS t`
      );
      if (reg[0]?.t) {
        const legacy = await tx.$queryRaw<any[]>(Prisma.sql`
          SELECT "id","status" FROM "ProjectPettyCashDay"
          WHERE "projectId" = ${projectId} AND "status" NOT IN ('cleared','claim_paid')
            AND "mode" = 'petty' AND ("issued" + "opening") > 0 LIMIT 1`);
        if (legacy.length) {
          throw conflict(
            "This project still has an old petty cash day that is not cleared. Clear it in the project's Petty cash tab, then ask again.",
            "PETTY_LEGACY_DAY_OPEN",
            { openDayId: legacy[0].id }
          );
        }
      }
    }

    const year = pktParts().year;
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "PettyCashSequence" ("kind","year","nextSeq") VALUES ('request', ${year}, 1)
      ON CONFLICT ("kind","year") DO NOTHING`);
    const seqRows = await tx.$queryRaw<any[]>(Prisma.sql`
      UPDATE "PettyCashSequence" SET "nextSeq" = "nextSeq" + 1
      WHERE "kind" = 'request' AND "year" = ${year} RETURNING "nextSeq" - 1 AS seq`);
    const slip = slipNumber(year, Number(seqRows[0].seq));

    const id = randomUUID();
    try {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "PettyCashRequest"
          ("id","slipNumber","projectId","requesterKey","requesterEmployeeId","requesterName",
           "purpose","requestedAmount","status","businessDate","notes","idempotencyKey")
        VALUES (${id}, ${slip}, ${projectId}, ${key}, ${ctx.employeeId}, ${ctx.actor.name || ctx.actor.role},
                ${purpose}, ${amount}, 'requested', ${pktDateString()}, ${str(payload.notes) || null}, ${idempotencyKey})`);
    } catch (e: any) {
      if (isUniqueViolation(e)) throw conflict("An open petty cash request already exists for you or this project. Clear it before requesting again.", "PETTY_OPEN_EXISTS");
      throw e;
    }
    await addEvent(tx, { requestId: id, action: "create", ctx, amount, notes: purpose });
    const req = await getRequest(tx, id);
    return { ...req, project: project ? { id: project.id, name: project.name, projectNumber: project.projectNumber } : null };
  });
}

async function transition(
  ctx: PettyActorCtx,
  payload: any,
  action: string,
  fn: (tx: Tx, req: any, project: any | null) => Promise<any>
) {
  const id = str(payload.requestId || payload.id);
  if (!id) throw bad("requestId is required.");
  return prisma.$transaction(async (tx) => {
    const replay = await replayIfSeen(tx, action, id, str(payload.idempotencyKey) || null);
    if (replay) return replay;
    const req = await getRequest(tx, id, true);
    if (!req) throw new PettyError(404, "PETTY_NOT_FOUND", "Petty cash request not found.");
    if (!canTransition(action, req.status)) {
      throw conflict(`Petty cash ${req.slipNumber} is '${req.status}'; '${action}' is not allowed from this status.`, "PETTY_BAD_TRANSITION", { status: req.status });
    }
    const project = await getProject(tx, req.projectId);
    return fn(tx, req, project);
  });
}

export async function approveRequest(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "approve", async (tx, req, project) => {
    const label = approverLabel(ctx, project);
    if (!label) throw forbidden("Only the project AM/PM (or a manager) can approve a petty cash request.");
    assertNotRequester(ctx, req, "approve");
    const approvedAmount = payload.approvedAmount === undefined ? req.requestedAmount : round2(Number(payload.approvedAmount));
    if (!isPosAmount(approvedAmount)) throw bad("Approved amount must be greater than zero.");
    if (approvedAmount > req.requestedAmount + 0.005) throw bad("Approved amount cannot exceed the requested amount. Ask the requester to raise a fresh request for the higher amount.");
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "status"='approved', "approvedAmount"=${approvedAmount},
        "approvedBy"=${ctx.actor.name || ctx.actor.role}, "approvedByRole"=${label},
        "approvedAt"=now(), "updatedAt"=now() WHERE "id"=${req.id} AND "status"='requested'`);
    await addEvent(tx, { requestId: req.id, action: "approve", ctx, amount: approvedAmount, notes: `Approved by ${label}`, idempotencyKey: str(payload.idempotencyKey) || null });
    return getRequest(tx, req.id);
  });
}

export async function rejectRequest(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "reject", async (tx, req, project) => {
    const label = approverLabel(ctx, project);
    if (!label) throw forbidden("Only the project AM/PM (or a manager) can reject a petty cash request.");
    assertNotRequester(ctx, req, "reject");
    const reason = str(payload.reason);
    if (!reason) throw bad("A rejection reason is required.");
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "status"='rejected', "rejectedBy"=${ctx.actor.name || ctx.actor.role},
        "rejectedAt"=now(), "rejectReason"=${reason}, "updatedAt"=now()
      WHERE "id"=${req.id} AND "status"='requested'`);
    await addEvent(tx, { requestId: req.id, action: "reject", ctx, notes: reason, idempotencyKey: str(payload.idempotencyKey) || null });
    return getRequest(tx, req.id);
  });
}

export async function cancelRequest(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "cancel", async (tx, req, project) => {
    const mine = requesterKeyOf(ctx) === req.requesterKey;
    if (!mine && !approverLabel(ctx, project) && !isAccountant(ctx)) {
      throw forbidden("Only the requester, AM/PM or accounts can cancel this request before release.");
    }
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "status"='cancelled', "updatedAt"=now()
      WHERE "id"=${req.id} AND "status" IN ('requested','approved')`);
    await addEvent(tx, { requestId: req.id, action: "cancel", ctx, notes: str(payload.reason) || null, idempotencyKey: str(payload.idempotencyKey) || null });
    return getRequest(tx, req.id);
  });
}

// ---------------------------------------------------------------------------
// Release / top-up (accountant, GL)
// ---------------------------------------------------------------------------
export async function releaseRequest(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "release", async (tx, req) => {
    if (!isAccountant(ctx)) throw forbidden("Only an accountant (or head of accounts) can release petty cash. AM/PM approve; accounts release.");
    assertNotRequester(ctx, req, "release");
    await assertDayNotLocked(tx);
    const amount = payload.amount === undefined ? round2(req.approvedAmount ?? req.requestedAmount) : round2(Number(payload.amount));
    if (!isPosAmount(amount)) throw bad("Release amount must be greater than zero.");
    if (amount > round2(req.approvedAmount ?? req.requestedAmount) + 0.005) {
      throw bad(`Release PKR ${amount.toLocaleString()} exceeds the approved PKR ${round2(req.approvedAmount ?? req.requestedAmount).toLocaleString()}.`);
    }
    const floatAcc = await accountByCode(tx, PETTY_GL.float);
    const advanceAcc = await accountByCode(tx, PETTY_GL.advance);
    const available = await glBalance(tx, floatAcc.id);
    if (available + 0.005 < amount) {
      throw conflict(
        `Petty cash float (${PETTY_GL.float}) holds PKR ${available.toLocaleString()}; release needs PKR ${amount.toLocaleString()}. Top up the float first.`,
        "PETTY_FLOAT_INSUFFICIENT",
        { available, needed: amount }
      );
    }
    const journal = await AccountsPostingService.post({
      tx,
      memo: `Petty cash released ${req.slipNumber} to ${req.requesterName}: ${req.purpose}`,
      refType: "petty_release",
      refId: req.id,
      postedBy: ctx.actor.name || ctx.actor.role,
      idempotencyKey: `petty_release:${req.id}`,
      lines: [
        { accountId: advanceAcc.id, debit: amount, credit: 0, partyType: "employee", partyId: req.requesterEmployeeId || req.requesterKey },
        { accountId: floatAcc.id, debit: 0, credit: amount },
      ],
    });
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "status"='released', "releasedAmount"=${amount},
        "releasedBy"=${ctx.actor.name || ctx.actor.role}, "releasedAt"=now(),
        "releaseJournalId"=${journal.id}, "updatedAt"=now()
      WHERE "id"=${req.id} AND "status"='approved'`);
    await addEvent(tx, { requestId: req.id, action: "release", ctx, amount, journalId: journal.id, idempotencyKey: str(payload.idempotencyKey) || null });
    return { ...(await getRequest(tx, req.id)), journalId: journal.id };
  });
}

export async function topupFloat(ctx: PettyActorCtx, payload: any) {
  if (!isAccountant(ctx)) throw forbidden("Only an accountant (or head of accounts) can top up the petty cash float.");
  const amount = round2(Number(payload.amount));
  const sourceCode = str(payload.sourceAccountCode) || "11101";
  if (!isPosAmount(amount)) throw bad("Top-up amount must be greater than zero.");
  if (!PETTY_GL.topupSources.includes(sourceCode)) {
    throw bad(`Top-up source must be one of ${PETTY_GL.topupSources.join(", ")} (main drawer / bank / wallet). '${sourceCode}' is not allowed and will not be substituted.`);
  }
  const key = str(payload.idempotencyKey) || null;
  return prisma.$transaction(async (tx) => {
    if (key) {
      const seen = await tx.$queryRaw<any[]>(
        Prisma.sql`SELECT "journalId","amount"::float8 AS "amount" FROM "PettyCashEvent" WHERE "idempotencyKey"=${key} AND "action"='topup'`
      );
      if (seen.length) return { amount: seen[0].amount, journalId: seen[0].journalId, replayed: true };
    }
    await assertDayNotLocked(tx);
    const floatAcc = await accountByCode(tx, PETTY_GL.float);
    const sourceAcc = await accountByCode(tx, sourceCode);
    const available = await glBalance(tx, sourceAcc.id);
    if (available + 0.005 < amount) {
      throw conflict(`Source ${sourceCode} (${sourceAcc.name}) holds PKR ${available.toLocaleString()}; top-up needs PKR ${amount.toLocaleString()}.`, "PETTY_SOURCE_INSUFFICIENT", { available });
    }
    const eventId = randomUUID();
    const journal = await AccountsPostingService.post({
      tx,
      memo: `Petty cash float top-up from ${sourceCode} ${sourceAcc.name}`,
      refType: "petty_topup",
      refId: eventId,
      postedBy: ctx.actor.name || ctx.actor.role,
      idempotencyKey: `petty_topup:${key || eventId}`,
      lines: [
        { accountId: floatAcc.id, debit: amount, credit: 0 },
        { accountId: sourceAcc.id, debit: 0, credit: amount },
      ],
    });
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "PettyCashEvent" ("id","requestId","action","actorId","actorName","actorRole","amount","journalId","notes","idempotencyKey")
      VALUES (${eventId}, NULL, 'topup', ${ctx.actor.id}, ${ctx.actor.name || ctx.actor.role}, ${ctx.actor.role},
              ${amount}, ${journal.id}, ${`From ${sourceCode}`}, ${key})`);
    return { amount, sourceAccountCode: sourceCode, journalId: journal.id, floatBalance: await glBalance(tx, floatAcc.id) };
  });
}

// ---------------------------------------------------------------------------
// Daily entries (holder, receipt mandatory, double-count guards)
// ---------------------------------------------------------------------------
export async function addEntry(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "add_entry", async (tx, req) => {
    if (requesterKeyOf(ctx) !== req.requesterKey) throw forbidden("Only the petty cash holder can add entries to their float.");
    const title = str(payload.title);
    const amount = round2(Number(payload.amount));
    const head = (str(payload.head) || "petty_cash") as PettyHead;
    const category = str(payload.category).toUpperCase() || null;
    const expenseDate = str(payload.expenseDate) || pktDateString();
    if (!title) throw bad("Entry title is required.");
    if (!isPosAmount(amount)) throw bad("Entry amount must be greater than zero.");
    if (!(PETTY_HEADS as readonly string[]).includes(head)) throw bad(`Head must be one of ${PETTY_HEADS.join(", ")}.`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expenseDate) || !pktDayFromString(expenseDate)) throw bad("expenseDate must be a valid YYYY-MM-DD (PKT) date.");
    if (expenseDate > pktDateString()) throw bad("Entry date cannot be in the future (PKT).");
    let receiptUrl: string;
    let receiptContent: string | Buffer;
    if (isJobPhotoRef(payload.receiptUrl)) {
      // Phone app: the photo is uploaded first and the entry carries its reference.
      const photoId = String(payload.receiptUrl).slice(JOB_PHOTO_URL_PREFIX.length);
      const [photo, meta] = await Promise.all([readJobPhoto(photoId), readJobPhotoMeta(photoId)]);
      if (!photo) throw bad("The receipt photo did not reach the server. Take it again and retry.");
      if (meta?.ownerId && ![ctx.actor.id, req.requesterEmployeeId].includes(meta.ownerId)) {
        throw bad("That receipt photo was uploaded by someone else. Take your own photo of the receipt.");
      }
      receiptUrl = String(payload.receiptUrl);
      receiptContent = photo.buf;
    } else {
      const receipt = validateReceiptPhotos(payload.receiptUrl);
      if (!receipt.ok) throw bad(receipt.error);
      if (!receipt.values.length) throw bad("A receipt photo is required for every petty cash entry.");
      receiptUrl = receipt.values[0];
      receiptContent = receiptUrl;
    }

    // Cross-system double count: food/fuel already claimed (or auto-claimed)
    // on the daily expense route for the same person/day/amount.
    if (isClaimRoutedCategory(category) && req.requesterEmployeeId) {
      const claims = await tx.$queryRaw<any[]>(Prisma.sql`
        SELECT "id","status","source" FROM "JobExpenseClaim"
        WHERE "technicianId" = ${req.requesterEmployeeId}
          AND COALESCE("expenseDate", to_char("createdAt" AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD')) = ${expenseDate}
          AND ABS("amount" - ${amount}) < 0.005
          AND (UPPER(COALESCE("category",'')) = ${category} OR "source" = ${category === "FOOD" ? "auto_food" : "auto_petrol"})
        LIMIT 1`);
      if (claims.length) {
        throw conflict(
          `This ${category} spend (PKR ${amount.toLocaleString()} on ${expenseDate}) already exists as a daily expense claim (${claims[0].status}). Claim it once — either through daily expenses or petty cash, not both.`,
          "PETTY_DOUBLE_COUNT_CLAIM",
          { claimId: claims[0].id }
        );
      }
    }
    // Legacy project petty spend with the same shape.
    if (req.projectId) {
      const legacy = await tx.$queryRaw<any[]>(Prisma.sql`
        SELECT "id" FROM "ProjectExpense"
        WHERE "projectId" = ${req.projectId} AND "kind" = 'petty_spend'
          AND ABS("amount" - ${amount}) < 0.005
          AND to_char("expenseDate" AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD') = ${expenseDate}
          AND lower(regexp_replace("title", '[^a-zA-Z0-9]+', ' ', 'g')) LIKE ${`%${normalizeTitle(title)}%`}
        LIMIT 1`);
      if (legacy.length) {
        throw conflict("A legacy project petty spend with the same title, amount and date already exists. Do not enter the same spend twice.", "PETTY_DOUBLE_COUNT_LEGACY", { projectExpenseId: legacy[0].id });
      }
    }

    // Overspend cap (fix3-A): default policy caps total spend at
    // released + PM/AM-approved excess. The holder cannot self-approve
    // excess by a payload flag — an approve_excess event by the
    // project PM/AM (or manager) must exist first.
    if ((await getPettyOverspendMode(tx)) === "cap_released_pm_excess") {
      const prior = await getEntries(tx, req.id);
      const spentBefore = round2(prior.filter((e) => e.status === "active").reduce((s, e) => s + e.amount, 0));
      const approvedExcess = await approvedExcessTotal(tx, req.id);
      const cap = round2(round2(req.releasedAmount) + approvedExcess);
      if (round2(spentBefore + amount) > cap + 0.01) {
        throw conflict(
          `Petty entry PKR ${amount.toLocaleString()} would take spend to PKR ${round2(spentBefore + amount).toLocaleString()}, over the cap PKR ${cap.toLocaleString()} (released PKR ${round2(req.releasedAmount).toLocaleString()} + PM-approved excess PKR ${approvedExcess.toLocaleString()}). Ask the project PM/AM to approve the excess first (approve_excess), or clear this float and raise a new request.`,
          "PETTY_OVERSPEND_CAP",
          { released: round2(req.releasedAmount), approvedExcess, cap, spentBefore, excessNeeded: round2(spentBefore + amount - cap) }
        );
      }
    }
    const receiptHash = createHash("sha256").update(receiptContent).digest("hex");
    const fingerprint = createHash("sha256")
      .update(`${req.requesterKey}|${expenseDate}|${amount.toFixed(2)}|${normalizeTitle(title)}`)
      .digest("hex");
    const id = randomUUID();
    try {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "PettyCashEntry"
          ("id","requestId","projectId","title","head","category","amount","expenseDate",
           "receiptUrl","receiptHash","fingerprint","createdBy")
        VALUES (${id}, ${req.id}, ${req.projectId}, ${title}, ${head}, ${category}, ${amount},
                ${expenseDate}, ${receiptUrl}, ${receiptHash}, ${fingerprint}, ${ctx.actor.name || ctx.actor.role})`);
    } catch (e: any) {
      if (isUniqueViolation(e)) {
        throw conflict("Duplicate petty entry: the same spend (or the same receipt photo for the same amount) is already recorded. Void the earlier entry first if this is a correction; if it is a genuinely separate purchase, give it a distinct title (e.g. add the shop name).", "PETTY_DUPLICATE_ENTRY");
      }
      throw e;
    }
    const entries = await getEntries(tx, req.id);
    const spent = round2(entries.filter((e) => e.status === "active").reduce((s, e) => s + e.amount, 0));
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "spentAmount"=${spent}, "updatedAt"=now() WHERE "id"=${req.id}`);
    await addEvent(tx, { requestId: req.id, action: "add_entry", ctx, amount, notes: title, idempotencyKey: str(payload.idempotencyKey) || null });
    return { ...(await getRequest(tx, req.id)), entries, balance: round2(req.releasedAmount - spent) };
  });
}

export async function voidEntry(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "void_entry", async (tx, req) => {
    if (requesterKeyOf(ctx) !== req.requesterKey) throw forbidden("Only the petty cash holder can void entries on their float.");
    const entryId = str(payload.entryId);
    const reason = str(payload.reason);
    if (!entryId) throw bad("entryId is required.");
    if (!reason) throw bad("A void reason is required.");
    const updated = await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashEntry" SET "status"='void', "voidReason"=${reason}
      WHERE "id"=${entryId} AND "requestId"=${req.id} AND "status"='active'`);
    if (!updated) throw new PettyError(404, "PETTY_ENTRY_NOT_FOUND", "Active entry not found on this request.");
    const entries = await getEntries(tx, req.id);
    const spent = round2(entries.filter((e) => e.status === "active").reduce((s, e) => s + e.amount, 0));
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "spentAmount"=${spent}, "updatedAt"=now() WHERE "id"=${req.id}`);
    await addEvent(tx, { requestId: req.id, action: "void_entry", ctx, notes: reason, idempotencyKey: str(payload.idempotencyKey) || null });
    return { ...(await getRequest(tx, req.id)), entries, balance: round2(req.releasedAmount - spent) };
  });
}

// ---------------------------------------------------------------------------
// Statement submit / approve / clear / settle / pay excess
// ---------------------------------------------------------------------------
export async function submitStatement(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "submit_statement", async (tx, req) => {
    if (requesterKeyOf(ctx) !== req.requesterKey) throw forbidden("Only the petty cash holder can submit the statement.");
    const entries = await getEntries(tx, req.id);
    const spent = round2(entries.filter((e) => e.status === "active").reduce((s, e) => s + e.amount, 0));
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "status"='statement_submitted', "spentAmount"=${spent},
        "statementSubmittedAt"=now(), "updatedAt"=now() WHERE "id"=${req.id} AND "status"='released'`);
    await addEvent(tx, { requestId: req.id, action: "submit_statement", ctx, amount: spent, notes: `Spent PKR ${spent.toLocaleString()} of PKR ${round2(req.releasedAmount).toLocaleString()}`, idempotencyKey: str(payload.idempotencyKey) || null });
    return { ...(await getRequest(tx, req.id)), entries };
  });
}

export async function reopenStatement(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "reopen_statement", async (tx, req, project) => {
    if (!approverLabel(ctx, project)) throw forbidden("Only the project AM/PM (or a manager) can send a statement back.");
    assertNotRequester(ctx, req, "reopen");
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "status"='released', "updatedAt"=now()
      WHERE "id"=${req.id} AND "status"='statement_submitted'`);
    await addEvent(tx, { requestId: req.id, action: "reopen_statement", ctx, notes: str(payload.reason) || null, idempotencyKey: str(payload.idempotencyKey) || null });
    return getRequest(tx, req.id);
  });
}

export async function approveExcess(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "approve_excess", async (tx, req, project) => {
    const label = approverLabel(ctx, project);
    if (!label) throw forbidden("Only the project AM/PM (or a manager) can approve petty excess spend.");
    assertNotRequester(ctx, req, "approve excess for");
    // JSON number only (pass4-03 obs): a string "600" used to coerce.
    if (typeof payload.amount !== "number" || !isPosAmount(payload.amount))
      throw bad("Excess amount to approve must be a number greater than zero.");
    const amount = round2(payload.amount);
    // Ceiling + double-submit guard (pass4-08 L-7): cumulative approved
    // excess may not exceed the float itself (released, or requested
    // when larger) nor the single-request sanity cap — beyond that the
    // holder clears and raises a fresh request instead of one approval
    // silently raising the spend cap without limit. transition() holds
    // the request row lock, so concurrent approvals serialize here.
    const alreadyApproved = await approvedExcessTotal(tx, req.id);
    const ceiling = round2(Math.min(PETTY_MAX_REQUEST, Math.max(round2(req.releasedAmount), round2(req.requestedAmount))));
    if (round2(alreadyApproved + amount) > ceiling + 0.005) {
      throw conflict(
        `Approved excess would total PKR ${round2(alreadyApproved + amount).toLocaleString()} (already approved PKR ${alreadyApproved.toLocaleString()} + PKR ${amount.toLocaleString()}), above the excess ceiling PKR ${ceiling.toLocaleString()} for this float (released PKR ${round2(req.releasedAmount).toLocaleString()}). Approve at most PKR ${round2(Math.max(0, ceiling - alreadyApproved)).toLocaleString()} more, or clear this float and raise a new request.`,
        "PETTY_EXCESS_CEILING",
        { alreadyApproved, ceiling, released: round2(req.releasedAmount) }
      );
    }
    // No idempotency key: an identical approval by the same approver
    // moments later is a double-click/retry, not a second approval.
    // A genuinely separate same-amount approval sends an
    // idempotencyKey (replay-guarded in transition()).
    if (!str(payload.idempotencyKey)) {
      const dup = await tx.$queryRaw<any[]>(Prisma.sql`
        SELECT "id" FROM "PettyCashEvent"
        WHERE "requestId" = ${req.id} AND "action" = 'approve_excess'
          AND "actorId" = ${ctx.actor.id} AND ABS("amount" - ${amount}) < 0.005
          AND "createdAt" > now() - interval '2 minutes'
        LIMIT 1`);
      if (dup.length) {
        return { ...(await getRequest(tx, req.id)), approvedExcess: alreadyApproved, cap: round2(round2(req.releasedAmount) + alreadyApproved), replayed: true };
      }
    }
    await addEvent(tx, { requestId: req.id, action: "approve_excess", ctx, amount, notes: str(payload.notes) || `Excess approved by ${label}`, idempotencyKey: str(payload.idempotencyKey) || null });
    const approvedExcess = await approvedExcessTotal(tx, req.id);
    return { ...(await getRequest(tx, req.id)), approvedExcess, cap: round2(round2(req.releasedAmount) + approvedExcess), excessCeiling: ceiling };
  });
}

export async function approveStatement(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "approve_statement", async (tx, req, project) => {
    const label = approverLabel(ctx, project);
    if (!label) throw forbidden("Only the project AM/PM (or a manager) can approve the petty statement.");
    assertNotRequester(ctx, req, "approve the statement of");
    // Explicit excess approval (fix3-A): under the default cap policy a
    // statement spent over released+approved-excess (legacy entries)
    // cannot be approved silently — the PM/AM must send
    // approveExcess=true, which records the approved excess amount.
    if ((await getPettyOverspendMode(tx)) === "cap_released_pm_excess") {
      const entries = await getEntries(tx, req.id);
      const spent = round2(entries.filter((e) => e.status === "active").reduce((s, e) => s + e.amount, 0));
      const approvedExcess = await approvedExcessTotal(tx, req.id);
      const unapprovedExcess = round2(spent - round2(req.releasedAmount) - approvedExcess);
      if (unapprovedExcess > 0.01) {
        if (payload.approveExcess !== true) {
          throw conflict(
            `Statement spent PKR ${spent.toLocaleString()} against released PKR ${round2(req.releasedAmount).toLocaleString()} (unapproved excess PKR ${unapprovedExcess.toLocaleString()}). Approve the excess explicitly (approveExcess=true) or send the statement back.`,
            "PETTY_EXCESS_APPROVAL_REQUIRED",
            { spent, released: round2(req.releasedAmount), approvedExcess, unapprovedExcess }
          );
        }
        await addEvent(tx, { requestId: req.id, action: "approve_excess", ctx, amount: unapprovedExcess, notes: `Excess approved explicitly at statement approval by ${label}` });
      }
    }
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "status"='statement_approved',
        "statementApprovedBy"=${ctx.actor.name || ctx.actor.role}, "statementApprovedAt"=now(), "updatedAt"=now()
      WHERE "id"=${req.id} AND "status"='statement_submitted'`);
    await addEvent(tx, { requestId: req.id, action: "approve_statement", ctx, amount: req.spentAmount, notes: `Statement approved by ${label}`, idempotencyKey: str(payload.idempotencyKey) || null });
    return getRequest(tx, req.id);
  });
}

export async function clearRequest(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "clear", async (tx, req) => {
    if (!isAccountant(ctx)) throw forbidden("Only an accountant (or head of accounts) can clear petty cash.");
    assertNotRequester(ctx, req, "clear");
    await assertDayNotLocked(tx);
    const entries = (await getEntries(tx, req.id)).filter((e) => e.status === "active");
    const spent = round2(entries.reduce((s, e) => s + e.amount, 0));
    const returned = payload.returnedAmount === undefined ? round2(Math.max(0, req.releasedAmount - spent)) : round2(Number(payload.returnedAmount));
    const retErr = validateReturned(req.releasedAmount, spent, returned);
    if (retErr) throw bad(retErr);
    const math = clearanceMath(req.releasedAmount, spent, returned);
    if (math.excess > 0.01 && (await getPettyOverspendMode(tx)) === "cap_released_pm_excess") {
      const approvedExcess = await approvedExcessTotal(tx, req.id);
      if (math.excess > approvedExcess + 0.01) {
        throw conflict(
          `Excess spend PKR ${math.excess.toLocaleString()} exceeds PM-approved excess PKR ${approvedExcess.toLocaleString()}. The project PM/AM must approve the excess (approve_excess) before accounts can clear it as claim payable.`,
          "PETTY_EXCESS_APPROVAL_REQUIRED",
          { excess: math.excess, approvedExcess }
        );
      }
    }

    // Expense lines grouped by category account. Missing account = loud
    // error naming the category, never a silent fallback account.
    const categoryAccount = await loadExpenseCategoryAccounts(tx as any);
    const byAccount = new Map<string, { accountId: string; amount: number }>();
    for (const e of entries) {
      const cat = (e.category || HEAD_CATEGORY[e.head as PettyHead] || "JOB_OTHER").toUpperCase();
      const acc = categoryAccount(cat);
      if (!acc) {
        throw new PettyError(422, "PETTY_CATEGORY_ACCOUNT_MISSING",
          `No GL account is mapped for expense category '${cat}' (entry '${e.title}'). Map it in Accounts > Setup > Expense categories, then clear again. Nothing was posted.`);
      }
      const cur = byAccount.get(acc.id) || { accountId: acc.id, amount: 0 };
      cur.amount = round2(cur.amount + e.amount);
      byAccount.set(acc.id, cur);
    }

    const floatAcc = await accountByCode(tx, PETTY_GL.float);
    const advanceAcc = await accountByCode(tx, PETTY_GL.advance);
    const lines: any[] = Array.from(byAccount.values())
      .filter((l) => l.amount > 0)
      .map((l) => ({ accountId: l.accountId, debit: l.amount, credit: 0 }));
    if (math.returned > 0) lines.push({ accountId: floatAcc.id, debit: math.returned, credit: 0 });
    const advanceCredit = round2(Math.min(math.released, math.spent + math.returned));
    if (advanceCredit > 0) {
      lines.push({ accountId: advanceAcc.id, debit: 0, credit: advanceCredit, partyType: "employee", partyId: req.requesterEmployeeId || req.requesterKey });
    }
    if (math.excess > 0) {
      const payableAcc = await accountByCode(tx, PETTY_GL.payable);
      lines.push({ accountId: payableAcc.id, debit: 0, credit: math.excess, partyType: "employee", partyId: req.requesterEmployeeId || req.requesterKey });
    }
    // Nothing spent and nothing returned (full shortfall): no journal yet,
    // the advance stays open until settled.
    let journalId: string | null = null;
    if (lines.length >= 2) {
      const journal = await AccountsPostingService.post({
        tx,
        memo: `Petty cash cleared ${req.slipNumber} (${req.requesterName}): spent PKR ${math.spent.toLocaleString()}, returned PKR ${math.returned.toLocaleString()}${math.shortfall ? `, shortfall PKR ${math.shortfall.toLocaleString()}` : ""}${math.excess ? `, excess PKR ${math.excess.toLocaleString()}` : ""}`,
        refType: "petty_clear",
        refId: req.id,
        postedBy: ctx.actor.name || ctx.actor.role,
        idempotencyKey: `petty_clear:${req.id}`,
        lines,
      });
      journalId = journal.id;
    }
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "status"=${math.status}, "spentAmount"=${math.spent},
        "returnedAmount"=${math.returned}, "shortfallAmount"=${math.shortfall}, "excessAmount"=${math.excess},
        "clearedBy"=${ctx.actor.name || ctx.actor.role},
        "clearedAt"=${math.status === "cleared" ? new Date() : null},
        "clearJournalId"=${journalId}, "updatedAt"=now()
      WHERE "id"=${req.id} AND "status"='statement_approved'`);
    await addEvent(tx, { requestId: req.id, action: "clear", ctx, amount: math.spent, journalId, notes: `Returned PKR ${math.returned.toLocaleString()}; status ${math.status}`, idempotencyKey: str(payload.idempotencyKey) || null });
    return { ...(await getRequest(tx, req.id)), entries, clearance: math, journalId };
  });
}

export async function settleShortfall(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "settle_shortfall", async (tx, req) => {
    if (!isAccountant(ctx)) throw forbidden("Only an accountant (or head of accounts) can record a shortfall settlement.");
    assertNotRequester(ctx, req, "settle the shortfall of");
    await assertDayNotLocked(tx);
    const amount = payload.amount === undefined ? round2(req.shortfallAmount) : round2(Number(payload.amount));
    if (!isPosAmount(amount)) throw bad("Settlement amount must be greater than zero.");
    if (amount > round2(req.shortfallAmount) + 0.005) throw bad(`Settlement PKR ${amount.toLocaleString()} exceeds the shortfall PKR ${round2(req.shortfallAmount).toLocaleString()}.`);
    const floatAcc = await accountByCode(tx, PETTY_GL.float);
    const advanceAcc = await accountByCode(tx, PETTY_GL.advance);
    const eventKey = str(payload.idempotencyKey) || randomUUID();
    const journal = await AccountsPostingService.post({
      tx,
      memo: `Petty cash shortfall settled ${req.slipNumber} by ${req.requesterName}`,
      refType: "petty_settle",
      refId: req.id,
      postedBy: ctx.actor.name || ctx.actor.role,
      idempotencyKey: `petty_settle:${req.id}:${eventKey}`,
      lines: [
        { accountId: floatAcc.id, debit: amount, credit: 0 },
        { accountId: advanceAcc.id, debit: 0, credit: amount, partyType: "employee", partyId: req.requesterEmployeeId || req.requesterKey },
      ],
    });
    const remaining = round2(req.shortfallAmount - amount);
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "shortfallAmount"=${remaining},
        "returnedAmount"=${round2(req.returnedAmount + amount)},
        "status"=${remaining > 0.005 ? "partially_cleared" : "cleared"},
        "clearedAt"=${remaining > 0.005 ? null : new Date()},
        "settleJournalId"=${journal.id}, "updatedAt"=now()
      WHERE "id"=${req.id} AND "status"='partially_cleared'`);
    await addEvent(tx, { requestId: req.id, action: "settle_shortfall", ctx, amount, journalId: journal.id, idempotencyKey: str(payload.idempotencyKey) || null });
    return { ...(await getRequest(tx, req.id)), journalId: journal.id };
  });
}

export async function payExcess(ctx: PettyActorCtx, payload: any) {
  return transition(ctx, payload, "pay_excess", async (tx, req) => {
    if (!isAccountant(ctx)) throw forbidden("Only an accountant (or head of accounts) can pay an excess petty claim.");
    assertNotRequester(ctx, req, "pay the excess claim of");
    await assertDayNotLocked(tx);
    const amount = round2(req.excessAmount);
    if (!isPosAmount(amount)) throw bad("No excess amount is payable on this request.");
    const floatAcc = await accountByCode(tx, PETTY_GL.float);
    const payableAcc = await accountByCode(tx, PETTY_GL.payable);
    const available = await glBalance(tx, floatAcc.id);
    if (available + 0.005 < amount) {
      throw conflict(`Petty cash float (${PETTY_GL.float}) holds PKR ${available.toLocaleString()}; excess claim needs PKR ${amount.toLocaleString()}. Top up the float first.`, "PETTY_FLOAT_INSUFFICIENT", { available, needed: amount });
    }
    const journal = await AccountsPostingService.post({
      tx,
      memo: `Petty cash excess claim paid ${req.slipNumber} to ${req.requesterName}`,
      refType: "petty_pay_excess",
      refId: req.id,
      postedBy: ctx.actor.name || ctx.actor.role,
      idempotencyKey: `petty_pay_excess:${req.id}`,
      lines: [
        { accountId: payableAcc.id, debit: amount, credit: 0, partyType: "employee", partyId: req.requesterEmployeeId || req.requesterKey },
        { accountId: floatAcc.id, debit: 0, credit: amount },
      ],
    });
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PettyCashRequest" SET "status"='cleared', "excessAmount"=0, "clearedAt"=now(),
        "payJournalId"=${journal.id}, "updatedAt"=now()
      WHERE "id"=${req.id} AND "status"='claim_payable'`);
    await addEvent(tx, { requestId: req.id, action: "pay_excess", ctx, amount, journalId: journal.id, idempotencyKey: str(payload.idempotencyKey) || null });
    return { ...(await getRequest(tx, req.id)), journalId: journal.id };
  });
}

// ---------------------------------------------------------------------------
// Reads: list / detail / slip / daily balance
// ---------------------------------------------------------------------------
/** Slips of one project: approvers and accounts see all, others their own. */
export async function listProjectRequests(ctx: PettyActorCtx, projectId: string) {
  const project = await getProject(prisma, projectId);
  if (!project) throw new PettyError(404, "PETTY_PROJECT_NOT_FOUND", "Project not found.");
  const seesAll = !!approverLabel(ctx, project) || isAccountant(ctx) || role(ctx) === "auditor";
  return prisma.$queryRaw<any[]>(Prisma.sql`
    SELECT ${REQ_COLS} FROM "PettyCashRequest" WHERE "projectId" = ${projectId}
    ${seesAll ? Prisma.empty : Prisma.sql`AND "requesterKey" = ${requesterKeyOf(ctx)}`}
    ORDER BY "createdAt" DESC LIMIT 200`);
}

export async function listRequests(ctx: PettyActorCtx, scope: string, status?: string) {
  const privileged = ["admin", "manager", "accountant", "head_accounts", "auditor"].includes(role(ctx));
  const key = requesterKeyOf(ctx);
  let where = Prisma.sql`"requesterKey" = ${key}`;
  if (scope === "approvals") {
    // AM/PM see their projects' queue; manager/admin see all. Identity match
    // is done in JS below for project-scoped rows.
    where = Prisma.sql`"status" IN ('requested','statement_submitted')`;
  } else if (scope === "accounts" && isAccountant(ctx)) {
    where = Prisma.sql`"status" IN ('approved','statement_approved','partially_cleared','claim_payable','released')`;
  } else if (scope === "all" && privileged) {
    where = Prisma.sql`TRUE`;
  }
  const rows = await prisma.$queryRaw<any[]>(Prisma.sql`
    SELECT ${REQ_COLS} FROM "PettyCashRequest" WHERE ${where}
    ${status ? Prisma.sql`AND "status" = ${status}` : Prisma.empty}
    ORDER BY "createdAt" DESC LIMIT 200`);
  if (scope === "approvals" && !["manager", "admin"].includes(role(ctx))) {
    const out: any[] = [];
    for (const r of rows) {
      const project = await getProject(prisma, r.projectId);
      if (approverLabel(ctx, project) && r.requesterKey !== key) out.push(r);
    }
    return out;
  }
  return rows;
}

export async function getDetail(ctx: PettyActorCtx, id: string) {
  const req = await getRequest(prisma, id);
  if (!req) throw new PettyError(404, "PETTY_NOT_FOUND", "Petty cash request not found.");
  const project = await getProject(prisma, req.projectId);
  const mine = requesterKeyOf(ctx) === req.requesterKey;
  const canSee = mine || !!approverLabel(ctx, project) || isAccountant(ctx) || role(ctx) === "auditor";
  if (!canSee) throw forbidden("You cannot view this petty cash request.");
  return {
    ...req,
    project: project ? { id: project.id, name: project.name, projectNumber: project.projectNumber, managerId: project.managerId ?? null, assistantManagerId: project.assistantManagerId ?? null, supervisorId: project.supervisorId ?? null } : null,
    entries: await getEntries(prisma, id),
    events: await getEvents(prisma, id),
    balance: round2((req.releasedAmount || 0) - (req.spentAmount || 0)),
    open: isOpenStatus(req.status),
  };
}

/** Printable slip payload (request / release / clearance views share the slip number). */
export async function getSlip(ctx: PettyActorCtx, id: string) {
  const d = await getDetail(ctx, id);
  return {
    slipNumber: d.slipNumber,
    status: d.status,
    businessDate: d.businessDate,
    project: d.project ? `${d.project.projectNumber} — ${d.project.name}` : "Office float",
    requester: d.requesterName,
    purpose: d.purpose,
    requestedAmount: d.requestedAmount,
    approvedAmount: d.approvedAmount,
    approvedBy: d.approvedBy ? `${d.approvedBy} (${d.approvedByRole})` : null,
    releasedAmount: d.releasedAmount,
    releasedBy: d.releasedBy,
    spentAmount: d.spentAmount,
    returnedAmount: d.returnedAmount,
    shortfallAmount: d.shortfallAmount,
    excessAmount: d.excessAmount,
    clearedBy: d.clearedBy,
    entries: d.entries.filter((e: any) => e.status === "active").map((e: any) => ({
      title: e.title, head: e.head, category: e.category, amount: e.amount, expenseDate: e.expenseDate,
    })),
    signatories: ["Requested by", "Approved by (AM/PM)", "Released by (Accountant)", "Received by", "Cleared by (Accountant)"],
  };
}

export async function getDailyBalance(date = pktDateString()): Promise<DailyBalance & { slipNumber: string; close: any | null; floatBalanceNow: number }> {
  const parts = pktDayFromString(date);
  if (!parts) throw bad("date must be YYYY-MM-DD (PKT).");
  const dayStart = pktStartOfDay(parts.year, parts.month, parts.day);
  const dayEnd = pktStartOfDay(parts.year, parts.month, parts.day + 1);
  const floatAcc = await prisma.account.findUnique({ where: { code: PETTY_GL.float } });
  if (!floatAcc) throw new PettyError(422, "PETTY_ACCOUNT_MISSING", `GL account ${PETTY_GL.float} (Petty Cash) does not exist.`);
  const opening = await glBalance(prisma as any, floatAcc.id, dayStart);
  const rows = await prisma.$queryRaw<any[]>(Prisma.sql`
    SELECT je."refType" AS "refType", SUM(jl."debit")::float8 AS debit, SUM(jl."credit")::float8 AS credit
    FROM "JournalLine" jl JOIN "JournalEntry" je ON je."id" = jl."journalEntryId"
    WHERE jl."accountId" = ${floatAcc.id}
      AND je."status" IN ('posted','reversed','reversal')
      AND je."date" >= ${dayStart} AND je."date" < ${dayEnd}
    GROUP BY je."refType"`);
  const net = (ref: string) => {
    const r = rows.find((x) => x.refType === ref);
    return r ? round2((r.debit || 0) - (r.credit || 0)) : 0;
  };
  const topups = net("petty_topup");
  const releases = round2(-net("petty_release"));
  const returns = round2(net("petty_clear") + net("petty_settle"));
  const excessPaid = round2(-net("petty_pay_excess"));
  const totalNet = round2(rows.reduce((s, r) => s + (r.debit || 0) - (r.credit || 0), 0));
  const otherNet = round2(totalNet - (topups - releases + returns - excessPaid));
  const sheet = dailyBalance({ date, opening, topups, releases, returns, excessPaid, otherNet });
  const closeRows = await prisma.$queryRaw<any[]>(Prisma.sql`
    SELECT "date","opening"::float8 AS "opening","closingBook"::float8 AS "closingBook",
           "countedCash"::float8 AS "countedCash","variance"::float8 AS "variance","closedBy","closedAt","notes"
    FROM "PettyCashDailyClose" WHERE "date" = ${date}`);
  return { ...sheet, slipNumber: dailySlipNumber(date), close: closeRows[0] ?? null, floatBalanceNow: await glBalance(prisma as any, floatAcc.id) };
}

export async function closeDailySheet(ctx: PettyActorCtx, payload: any) {
  if (!isAccountant(ctx)) throw forbidden("Only an accountant (or head of accounts) can close the daily petty sheet.");
  const date = str(payload.date) || pktDateString();
  if (date > pktDateString()) throw bad("Cannot close a future PKT day.");
  if (!isNonNegAmount(payload.countedCash)) throw bad("Counted cash must be zero or more.");
  const counted = round2(Number(payload.countedCash));
  const sheet = await getDailyBalance(date);
  if (sheet.close) throw conflict(`Petty sheet for ${date} is already closed by ${sheet.close.closedBy}.`, "PETTY_DAY_LOCKED", { date });
  const variance = round2(counted - sheet.closing);
  if (Math.abs(variance) > 0.005 && !str(payload.notes)) {
    throw bad(`Counted cash differs from book by PKR ${variance.toLocaleString()}. A variance note is required to close the sheet.`);
  }
  return prisma.$transaction(async (tx) => {
    try {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "PettyCashDailyClose"
          ("date","opening","topups","releases","returns","excessPaid","otherNet","closingBook","countedCash","variance","closedBy","notes")
        VALUES (${date}, ${sheet.opening}, ${sheet.topups}, ${sheet.releases}, ${sheet.returns},
                ${sheet.excessPaid}, ${sheet.otherNet}, ${sheet.closing}, ${counted}, ${variance},
                ${ctx.actor.name || ctx.actor.role}, ${str(payload.notes) || null})`);
    } catch (e: any) {
      if (isUniqueViolation(e)) throw conflict(`Petty sheet for ${date} is already closed.`, "PETTY_DAY_LOCKED", { date });
      throw e;
    }
    await addEvent(tx, { requestId: null, action: "daily_close", ctx, amount: sheet.closing, notes: `${date} counted PKR ${counted.toLocaleString()}, variance PKR ${variance.toLocaleString()}` });
    return { ...sheet, countedCash: counted, variance, closedBy: ctx.actor.name || ctx.actor.role };
  });
}
