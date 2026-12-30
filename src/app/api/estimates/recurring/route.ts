export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import {
  actorHasPermission,
  resolveErpActorFromRequest,
  type ErpActor,
} from "@/lib/auth/erpActor";
import { estimatesErrorOf } from "@/lib/estimates/items";
import * as recurring from "@/lib/estimates/recurring";

/**
 * Recurring invoices API (2026-12-24, VIDEO-REVIEW item 1).
 *   GET  /api/estimates/recurring            list + summary
 *   GET  /api/estimates/recurring?id=        detail incl. runs
 *   POST { action: "create", customerId|customerName, title,
 *          frequency, intervalCount, startDate, endDate, dueDays,
 *          items[] }
 *   POST { action: "update", id, ... }       edit schedule/lines
 *   POST { action: "set_status", id, status: active|paused|ended,
 *          catchUp? }
 *   POST { action: "generate_due", templateId?, asOf? }
 *          -> one normal INV invoice per due period, idempotent
 * Permissions reuse existing keys (no new keys until roles agent
 * adds recurring.*): view = estimates.view|invoices.view,
 * write = invoices.create (generation posts GL like an invoice).
 */

const VIEW_PERMISSIONS = ["estimates.view", "invoices.view", "recurring.view"];
const WRITE_PERMISSIONS = ["invoices.create", "recurring.create"];

function gate(
  req: NextRequest,
  permissionKeys: string[]
): { actor: ErpActor; error?: undefined } | { actor: ErpActor; error: NextResponse } {
  const actor = resolveErpActorFromRequest(req);
  if (!actor.role || actor.role === "anonymous") {
    return {
      actor,
      error: NextResponse.json(
        { error: "Forbidden: sign in to use recurring invoices.", code: "PERMISSION_DENIED" },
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
      { error: "That recurring period already exists. Refresh and retry.", code: "DUPLICATE" },
      { status: 409 }
    );
  }
  console.error("[api/estimates/recurring]", e);
  return NextResponse.json({ error: e?.message || "Recurring invoice request failed." }, { status: 500 });
}

export async function GET(req: NextRequest) {
  try {
    const { error } = gate(req, VIEW_PERMISSIONS);
    if (error) return error;
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    if (id) return NextResponse.json(await recurring.recurringTemplateDetail(id));
    return NextResponse.json(await recurring.listRecurringTemplates(searchParams));
  } catch (e: any) {
    return handleError(e);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object")
      return NextResponse.json({ error: "JSON body is required." }, { status: 400 });
    const { actor, error } = gate(req, WRITE_PERMISSIONS);
    if (error) return error;
    switch (String(body.action || "")) {
      case "create":
        return NextResponse.json(await recurring.createRecurringTemplate(actor, body), { status: 201 });
      case "update":
        return NextResponse.json(await recurring.updateRecurringTemplate(actor, body));
      case "set_status":
        return NextResponse.json(await recurring.setRecurringTemplateStatus(actor, body));
      case "generate_due":
        return NextResponse.json(await recurring.generateDueRecurringInvoices(actor, body), { status: 201 });
      default:
        return NextResponse.json(
          { error: `Unknown action '${body.action}'.`, actions: ["create", "update", "set_status", "generate_due"] },
          { status: 400 }
        );
    }
  } catch (e: any) {
    return handleError(e);
  }
}
