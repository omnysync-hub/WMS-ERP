export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import {
  actorHasPermission,
  resolveErpActorFromRequest,
  type ErpActor,
} from "@/lib/auth/erpActor";
import { estimatesErrorOf } from "@/lib/estimates/items";
import * as dnr from "@/lib/estimates/deliveryNoteReturn";

/**
 * Delivery Note Return API (2026-12-24, VIDEO-REVIEW item 2).
 *   GET  /api/estimates/delivery-note-returns   list + summary
 *        (?status=&customerId=&challanId=&invoiceId=&q=)
 *   GET  ...?id=                                detail
 *   POST { action: "create", challanId?|invoiceId?|
 *          customerId|customerName, reason, items?[] }
 *          items default to the full source snapshot (partial =
 *          pass lines); each line may carry productId + condition
 *          restockable|damaged.
 *   POST { action: "receive", id }  restock capped at proven
 *          stock-out; idempotent. No credit note / AR movement.
 *   POST { action: "cancel", id }   draft only.
 * Permissions reuse existing keys: view = estimates.view|
 * challans.view|invoices.view; create = challans.create|
 * invoices.create; receive/cancel = challans.create (store side).
 */

const VIEW_PERMISSIONS = ["estimates.view", "challans.view", "invoices.view", "delivery_returns.view"];
const ACTION_PERMISSIONS: Record<string, string[]> = {
  create: ["challans.create", "invoices.create", "delivery_returns.create"],
  receive: ["challans.create", "delivery_returns.create"],
  cancel: ["challans.create", "invoices.create", "delivery_returns.create"],
};

function gate(
  req: NextRequest,
  permissionKeys: string[]
): { actor: ErpActor; error?: undefined } | { actor: ErpActor; error: NextResponse } {
  const actor = resolveErpActorFromRequest(req);
  if (!actor.role || actor.role === "anonymous") {
    return {
      actor,
      error: NextResponse.json(
        { error: "Forbidden: sign in to use delivery note returns.", code: "PERMISSION_DENIED" },
        { status: 403 }
      ),
    };
  }
  if (!permissionKeys.some((k) => actorHasPermission(actor, k))) {
    return {
      actor,
      error: NextResponse.json(
        {
          error: `Forbidden: role '${actor.role}' lacks any of [${permissionKeys.join(", ")}]`,
          permissions: permissionKeys,
          role: actor.role,
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      ),
    };
  }
  return { actor };
}

function handleError(e: any) {
  const known = estimatesErrorOf(e);
  if (known) {
    return NextResponse.json(
      { error: known.message, ...(known.code ? { code: known.code } : {}), ...(known.extra || {}) },
      { status: known.status }
    );
  }
  if (e?.code === "P2002") {
    return NextResponse.json(
      { error: "That document already exists. Refresh and retry.", code: "DUPLICATE" },
      { status: 409 }
    );
  }
  console.error("[api/estimates/delivery-note-returns]", e);
  return NextResponse.json({ error: e?.message || "Delivery note return request failed." }, { status: 500 });
}

export async function GET(req: NextRequest) {
  try {
    const { error } = gate(req, VIEW_PERMISSIONS);
    if (error) return error;
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    if (id) return NextResponse.json(await dnr.deliveryNoteReturnDetail(id));
    return NextResponse.json(await dnr.listDeliveryNoteReturns(searchParams));
  } catch (e: any) {
    return handleError(e);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object")
      return NextResponse.json({ error: "JSON body is required." }, { status: 400 });
    const action = String(body.action || "");
    const permissions = ACTION_PERMISSIONS[action];
    if (!permissions)
      return NextResponse.json(
        { error: `Unknown action '${action}'.`, actions: Object.keys(ACTION_PERMISSIONS) },
        { status: 400 }
      );
    const { actor, error } = gate(req, permissions);
    if (error) return error;
    switch (action) {
      case "create":
        return NextResponse.json(await dnr.createDeliveryNoteReturn(actor, body), { status: 201 });
      case "receive":
        return NextResponse.json(await dnr.receiveDeliveryNoteReturn(actor, body));
      case "cancel":
        return NextResponse.json(await dnr.cancelDeliveryNoteReturn(actor, body));
      default:
        return NextResponse.json({ error: "Unknown action." }, { status: 400 });
    }
  } catch (e: any) {
    return handleError(e);
  }
}
