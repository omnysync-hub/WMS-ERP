export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import {
  actorHasPermission,
  resolveErpActorFromRequest,
  type ErpActor,
} from "@/lib/auth/erpActor";
import { estimatesErrorOf } from "@/lib/estimates/items";
import * as svc from "@/lib/estimates/service";
import {
  buildBoqWorkbook,
  parseBoqFile,
  templateDocFromSettings,
  type BoqExcelLine,
} from "@/lib/estimates/boqExcel";
import { normalizeGstMode } from "@/lib/estimates/boqTemplate";

/**
 * BOQ / Estimate / Quotation Excel (2026-12-27):
 *   GET  ?action=template&kind=boq|quotation|estimate  -> .xlsx template
 *   GET  ?action=export&id=<estimateId>                -> .xlsx export
 *   POST multipart file (.xlsx/.csv)                   -> import preview
 * Import is preview-only; saving goes through create_estimate so all
 * existing validation, numbering and GST rules apply unchanged.
 */

const MAX_FILE_BYTES = 5 * 1024 * 1024;

function gate(
  req: NextRequest,
  permissionKeys: string[]
): { actor: ErpActor; error?: undefined } | { actor: ErpActor; error: NextResponse } {
  const actor = resolveErpActorFromRequest(req);
  if (!actor.role || actor.role === "anonymous") {
    return {
      actor,
      error: NextResponse.json(
        { error: "Forbidden: sign in to use estimates.", code: "PERMISSION_DENIED" },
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

function xlsxResponse(buffer: Buffer, filename: string) {
  return new NextResponse(new Uint8Array(buffer), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}

function handleError(e: any) {
  const known = estimatesErrorOf(e);
  if (known) {
    return NextResponse.json(
      { error: known.message, ...(known.code ? { code: known.code } : {}) },
      { status: known.status }
    );
  }
  console.error("[api/estimates/excel]", e);
  return NextResponse.json({ error: e?.message || "Excel request failed." }, { status: 500 });
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const action = searchParams.get("action") || "template";
    if (action === "template") {
      const { error } = gate(req, ["estimates.view", "estimates.create"]);
      if (error) return error;
      const kind = (searchParams.get("kind") || "boq").toLowerCase();
      if (!["boq", "quotation", "estimate"].includes(kind)) {
        return NextResponse.json(
          { error: `Unknown template kind '${kind}'. Use boq, quotation or estimate.` },
          { status: 400 }
        );
      }
      const { boqTemplate } = await svc.getBoqTemplateSettings();
      const buffer = await buildBoqWorkbook(templateDocFromSettings(boqTemplate, kind));
      return xlsxResponse(buffer, `${kind}-template.xlsx`);
    }
    if (action === "export") {
      const { actor, error } = gate(req, ["estimates.view"]);
      if (error) return error;
      const id = searchParams.get("id") || "";
      if (!id) return NextResponse.json({ error: "id is required for export." }, { status: 400 });
      const result: any = await svc.detail(id, actor as any);
      const estimate = result?.estimate;
      if (!estimate) {
        return NextResponse.json(
          { error: "Excel export is for estimates, BOQs and quotations." },
          { status: 400 }
        );
      }
      const lines: BoqExcelLine[] = (estimate.items || []).map((i: any) => ({
        section: i.section || "",
        itemNo: i.itemNo || "",
        description: i.description || "",
        unit: i.unit || "unit",
        qty: Number(i.quantity) || 0,
        materialRate: i.materialRate ?? null,
        labourRate: i.labourRate ?? null,
        saleRate: Number(i.unitRate) || 0,
        model: i.model || "",
        capacity: i.capacity || "",
        taxPercent: i.taxPercent ?? null,
        lineNotes: i.lineNotes || "",
      }));
      const gstMode = normalizeGstMode(estimate.gstMode, "none");
      const buffer = await buildBoqWorkbook({
        kind: estimate.kind || "estimate",
        number: estimate.estimateNumber,
        customerName: estimate.customerName,
        siteAddress: estimate.siteAddress || "",
        validUntil: estimate.validUntil ? String(estimate.validUntil).slice(0, 10) : "",
        gstMode,
        taxRate: Number(estimate.taxRate) || 0,
        taxLabel: estimate.taxLabel || "GST",
        discountPercent: Number(estimate.discountPercent) || 0,
        terms: estimate.terms || "",
        showMaterialLabour: estimate.showMaterialLabour !== false,
        showModelTr: estimate.showModelTr !== false,
        preparedBy: estimate.preparedBy || "",
        checkedBy: estimate.checkedBy || "",
        verifiedBy: estimate.verifiedBy || "",
        lines,
      });
      const safe = String(estimate.estimateNumber || "estimate").replace(/[^A-Za-z0-9._-]/g, "-");
      return xlsxResponse(buffer, `${safe}.xlsx`);
    }
    return NextResponse.json({ error: `Unknown action '${action}'. Use template or export.` }, { status: 400 });
  } catch (e: any) {
    return handleError(e);
  }
}

export async function POST(req: NextRequest) {
  try {
    const { error } = gate(req, ["estimates.create"]);
    if (error) return error;
    // Declared-length guard before multipart parsing: an oversize body
    // used to die in the framework as a 500 HTML page before this
    // handler's own 5 MB check could run (pass5-01 D4). Middleware
    // carries the same cap; this covers chunked/direct hits.
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_FILE_BYTES + 64 * 1024) {
      return NextResponse.json({ error: "File is too large (max 5 MB).", code: "PAYLOAD_TOO_LARGE" }, { status: 413 });
    }
    const form = await req.formData().catch(() => null);
    const file = form?.get("file");
    if (!file || typeof file === "string") {
      return NextResponse.json({ error: "Attach an .xlsx or .csv file to preview the import." }, { status: 400 });
    }
    if (file.size > MAX_FILE_BYTES) {
      return NextResponse.json({ error: "File is too large (max 5 MB).", code: "PAYLOAD_TOO_LARGE" }, { status: 413 });
    }
    if (!file.size) {
      return NextResponse.json({ error: "That file is empty. Attach a filled .xlsx or .csv template." }, { status: 400 });
    }
    if (!/\.(xlsx|csv)$/i.test(file.name || "")) {
      return NextResponse.json({ error: "Only .xlsx or .csv files can be imported." }, { status: 400 });
    }
    const buffer = Buffer.from(await file.arrayBuffer());
    try {
      const parsed = await parseBoqFile(buffer, file.name || "import.xlsx");
      const usable = parsed.sheets.filter((s) => s.lines.length > 0);
      if (!usable.length) {
        return NextResponse.json(
          {
            error: "No BOQ lines could be read from that file. Check the header row (Description + Qty/Rate) and try again.",
            sheets: parsed.sheets,
          },
          { status: 422 }
        );
      }
      return NextResponse.json({ sheets: parsed.sheets });
    } catch (e: any) {
      return NextResponse.json({ error: e?.message || "Could not read that file." }, { status: 400 });
    }
  } catch (e: any) {
    return handleError(e);
  }
}
