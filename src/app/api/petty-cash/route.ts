export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { actorHasPermission, resolveJobsActor } from "@/lib/auth/erpActor";
import { pktDateString } from "@/lib/pktTime";
import {
  PettyError,
  addEntry,
  approveExcess,
  approveRequest,
  approveStatement,
  cancelRequest,
  clearRequest,
  getPettyOverspendMode,
  updatePettyOverspendMode,
  closeDailySheet,
  createRequest,
  getDailyBalance,
  getDetail,
  getSlip,
  listProjectRequests,
  listRequests,
  payExcess,
  pettyActorCtx,
  rejectRequest,
  releaseRequest,
  reopenStatement,
  settleShortfall,
  submitStatement,
  topupFloat,
  voidEntry,
} from "@/lib/services/PettyCashService";

/**
 * Petty cash request chain API (module 07).
 * GET  ?scope=mine|approvals|accounts|all[&status=]  list
 * GET  ?id=<requestId>                              detail (+entries/events)
 * GET  ?slip=<requestId>                            printable slip payload
 * GET  ?daily=YYYY-MM-DD                            daily balance sheet (PKT)
 * POST { action, ... } create | approve | reject | cancel | release |
 *   add_entry | void_entry | submit_statement | reopen_statement |
 *   approve_statement | clear | settle_shortfall | pay_excess |
 *   topup | close_daily
 * All gates (AM/PM identity, accountant-only release/clear, SoD, one-open
 * rule, double-count) are enforced in PettyCashService, not here.
 */

function fail(e: unknown) {
  if (e instanceof PettyError) {
    return NextResponse.json({ error: e.message, code: e.code, ...e.extra }, { status: e.status });
  }
  const msg = String((e as any)?.message || e);
  if (/relation "PettyCash|does not exist/i.test(msg) && /PettyCash/.test(msg)) {
    return NextResponse.json(
      { error: "Petty cash tables are not installed yet. Apply prisma/sql/2026-12-24-petty-cash.sql first.", code: "PETTY_NOT_INSTALLED" },
      { status: 503 }
    );
  }
  console.error("petty-cash API error:", e);
  return NextResponse.json({ error: "Petty cash request failed. Please retry; if it persists, contact accounts." }, { status: 500 });
}

async function ctxOrError(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return { error: resolved.error };
  if (!resolved.actor.role || resolved.actor.role === "anonymous") {
    return {
      error: NextResponse.json(
        { error: "Forbidden: sign in to use petty cash.", code: "PERMISSION_DENIED" },
        { status: 403 }
      ),
    };
  }
  return { ctx: await pettyActorCtx(resolved.actor) };
}

export async function GET(req: NextRequest) {
  try {
    const { ctx, error } = await ctxOrError(req);
    if (error || !ctx) return error;
    const q = req.nextUrl.searchParams;
    if (q.has("settings")) return NextResponse.json({ pettyOverspendMode: await getPettyOverspendMode() });
    if (q.get("slip")) return NextResponse.json(await getSlip(ctx, q.get("slip")!));
    if (q.get("id")) return NextResponse.json(await getDetail(ctx, q.get("id")!));
    if (q.has("daily")) {
      // Daily float balance sheet is accounts data (H-8): any signed-in
      // actor could read it. Gate to petty/accounts keys.
      const dailyKeys = ["petty.clear", "petty.release", "projects.petty_clear", "projects.hisaab", "accounts.general_ledger"];
      if (!dailyKeys.some((k) => actorHasPermission(ctx.actor, k))) {
        return NextResponse.json(
          { error: "Forbidden: the petty daily balance sheet needs an accounts/petty-clear permission.", code: "PERMISSION_DENIED" },
          { status: 403 }
        );
      }
      return NextResponse.json(await getDailyBalance(q.get("daily") || pktDateString()));
    }
    if (q.get("projectId")) return NextResponse.json({ requests: await listProjectRequests(ctx, q.get("projectId")!) });
    const scope = q.get("scope") || "mine";
    return NextResponse.json({ requests: await listRequests(ctx, scope, q.get("status") || undefined) });
  } catch (e) {
    return fail(e);
  }
}

const ACTIONS: Record<string, (ctx: any, payload: any) => Promise<any>> = {
  create: createRequest,
  approve: approveRequest,
  reject: rejectRequest,
  cancel: cancelRequest,
  release: releaseRequest,
  add_entry: addEntry,
  void_entry: voidEntry,
  submit_statement: submitStatement,
  reopen_statement: reopenStatement,
  approve_statement: approveStatement,
  approve_excess: approveExcess,
  update_overspend_setting: updatePettyOverspendMode,
  clear: clearRequest,
  settle_shortfall: settleShortfall,
  pay_excess: payExcess,
  topup: topupFloat,
  close_daily: closeDailySheet,
};

export async function POST(req: NextRequest) {
  try {
    const { ctx, error } = await ctxOrError(req);
    if (error || !ctx) return error;
    let payload: any;
    try {
      payload = await req.json();
    } catch {
      return NextResponse.json({ error: "Request body must be valid JSON.", code: "INVALID_JSON" }, { status: 400 });
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return NextResponse.json({ error: "Request body must be a JSON object.", code: "INVALID_JSON" }, { status: 400 });
    }
    const action = String(payload.action || "").trim();
    const fn = ACTIONS[action];
    if (!fn) {
      return NextResponse.json(
        { error: `Unknown petty cash action '${action}'.`, code: "PETTY_BAD_ACTION", actions: Object.keys(ACTIONS) },
        { status: 400 }
      );
    }
    if (!payload.idempotencyKey && req.headers.get("idempotency-key")) {
      payload.idempotencyKey = req.headers.get("idempotency-key");
    }
    const result = await fn(ctx, payload);
    return NextResponse.json(result, { status: action === "create" ? 201 : 200 });
  } catch (e) {
    return fail(e);
  }
}
