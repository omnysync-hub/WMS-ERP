export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { actorHasPermission, resolveErpActorFromRequest } from "@/lib/auth/erpActor";
import { estimatesErrorOf } from "@/lib/estimates/items";
import { listSalesDocs } from "@/lib/estimates/salesDocs";

/**
 * WCC / MIR sales-docs listing (2026-12-24, VIDEO-REVIEW item 4).
 *   GET /api/estimates/sales-docs?kind=wcc|mir&status=&projectId=&q=
 * Read-only register, own-project scoped unless projects.view_all /
 * projects.manage (H-8); signing/approval stays in Projects.
 * View permission: estimates.view | invoices.view | projects.view.
 */

const VIEW_PERMISSIONS = ["estimates.view", "invoices.view", "projects.view"];

export async function GET(req: NextRequest) {
  try {
    const actor = resolveErpActorFromRequest(req);
    if (!actor.role || actor.role === "anonymous") {
      return NextResponse.json(
        { error: "Forbidden: sign in to view sales documents.", code: "PERMISSION_DENIED" },
        { status: 403 }
      );
    }
    if (!VIEW_PERMISSIONS.some((k) => actorHasPermission(actor, k))) {
      return NextResponse.json(
        {
          error: `Forbidden: role '${actor.role}' lacks any of [${VIEW_PERMISSIONS.join(", ")}]`,
          permissions: VIEW_PERMISSIONS,
          role: actor.role,
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      );
    }
    const { searchParams } = new URL(req.url);
    return NextResponse.json(await listSalesDocs(searchParams, actor));
  } catch (e: any) {
    const known = estimatesErrorOf(e);
  if (known) {
      return NextResponse.json(
        { error: known.message, ...(known.code ? { code: known.code } : {}) },
        { status: known.status }
      );
    }
    console.error("[api/estimates/sales-docs]", e);
    return NextResponse.json({ error: e?.message || "Sales documents request failed." }, { status: 500 });
  }
}
