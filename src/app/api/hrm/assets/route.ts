export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { listAvailableAssets } from "@/lib/projects/availableAssets";
import { HrmService } from "@/lib/services/HrmService";
import { actorHasPermission, requirePermission } from "@/lib/auth/erpActor";
import { AuditService } from "@/lib/services/AuditService";

async function leadsAnyProject(actorId?: string | null): Promise<boolean> {
  if (!actorId) return false;
  const employee = await prisma.employee.findFirst({
    where: { OR: [{ id: actorId }, { erpUserId: actorId }] },
    select: { id: true },
  });
  if (!employee) return false;
  const id = employee.id;
  const project = await prisma.project.findFirst({
    where: { OR: [{ supervisorId: id }, { managerId: id }, { assistantManagerId: id }, { engineerId: id }] },
    select: { id: true },
  });
  return !!project;
}

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.view_employees");
    if (
      gate.error &&
      !["projects.asset_custody", "projects.delivery_order", "projects.manage"].some((k) =>
        actorHasPermission(gate.actor, k)
      )
    ) {
      // A project's supervisor, PM, assistant manager or engineer asks for
      // tools from the site app: they get the free assets only, no holders.
      if (gate.error.status === 403 && (await leadsAnyProject(gate.actor?.id))) {
        const search = new URL(req.url).searchParams.get("search") || undefined;
        return NextResponse.json({ assets: await listAvailableAssets(search) });
      }
      return gate.error;
    }
    const { searchParams } = new URL(req.url);
    const status = (searchParams.get("status") as any) || undefined;
    const category = searchParams.get("category") || undefined;
    const search = searchParams.get("search") || undefined;

    const assets = await HrmService.listAssets({ status, category, search });
    return NextResponse.json({ assets });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.manage_employees");
    if (gate.error) return gate.error;
    const body = await req.json();
    const action = body.action || "create";

    if (action === "create") {
      const asset = await HrmService.createAsset({
        tag: body.tag,
        name: body.name,
        category: body.category,
        purchaseDate: body.purchaseDate,
        registrationNo: body.registrationNo,
      });
      await AuditService.logActivity({
        actorName: gate.actor.name, actorRole: gate.actor.role, actorId: gate.actor.id,
        category: "DATA_MUTATION", action: "ASSET_CREATED",
        target: `Asset: ${asset.tag} (${asset.id})`, metadata: { category: asset.category },
      });
      return NextResponse.json({ asset }, { status: 201 });
    } else if (action === "assign") {
      const asset = await HrmService.assignAsset({
        assetId: body.assetId,
        employeeId: body.employeeId,
        conditionNotes: body.conditionNotes,
        // assignedBy comes from the authenticated actor, never the body.
        assignedBy: gate.actor.name,
      });
      await AuditService.logActivity({
        actorName: gate.actor.name, actorRole: gate.actor.role, actorId: gate.actor.id,
        category: "DATA_MUTATION", action: "ASSET_ASSIGNED",
        target: `Asset: ${asset.tag} (${asset.id})`, metadata: { employeeId: body.employeeId },
      });
      return NextResponse.json({ asset });
    } else if (action === "return") {
      const asset = await HrmService.returnAsset({
        assetId: body.assetId,
        conditionNotes: body.conditionNotes,
      });
      await AuditService.logActivity({
        actorName: gate.actor.name, actorRole: gate.actor.role, actorId: gate.actor.id,
        category: "DATA_MUTATION", action: "ASSET_RETURNED",
        target: `Asset: ${asset.tag} (${asset.id})`, metadata: {},
      });
      return NextResponse.json({ asset });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
