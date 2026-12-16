export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { HrmService } from "@/lib/services/HrmService";
import { requirePermission } from "@/lib/auth/erpActor";
import {
  branchAccessResponse,
  branchExistsError,
  branchLabel,
  branchLabelMap,
  canAccessBranchId,
  employeeScopeError,
  filterByBranch,
  scopeFor,
  stampBranch,
  type BranchScope,
} from "@/app/api/hrm/_branchScope";

async function assetScopeError(scope: BranchScope, assetId: string) {
  const asset = await prisma.asset.findUnique({
    where: { id: assetId },
    select: { id: true, branchId: true },
  });
  if (!asset) return NextResponse.json({ error: "Asset not found." }, { status: 404 });
  if (!(await canAccessBranchId(scope, asset.branchId))) {
    return NextResponse.json(
      { error: "This asset belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
      { status: 403 }
    );
  }
  return null;
}

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.view_employees");
    if (gate.error) return gate.error;
    const scoped = await scopeFor(req, gate.actor);
    if (scoped.error) return scoped.error;
    const { scope } = scoped;
    const { searchParams } = new URL(req.url);
    const status = (searchParams.get("status") as any) || undefined;
    const category = searchParams.get("category") || undefined;
    const search = searchParams.get("search") || undefined;

    const all = await HrmService.listAssets({ status, category, search });
    const labels = await branchLabelMap();
    const assets = (await filterByBranch(scope, all)).map((a: any) => ({
      ...a,
      branch: branchLabel(labels, a.branchId),
    }));
    return NextResponse.json({ assets });
  } catch (err: any) {
    return branchAccessResponse(err) || NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.manage_employees");
    if (gate.error) return gate.error;
    const scoped = await scopeFor(req, gate.actor);
    if (scoped.error) return scoped.error;
    const { scope } = scoped;
    const body = await req.json();
    const action = body.action || "create";

    if (action === "create") {
      const requestedBranchId =
        body.branchId === undefined || body.branchId === null || body.branchId === "" ? null : String(body.branchId);
      const branchId = await stampBranch(scope, requestedBranchId);
      const branchError = await branchExistsError(branchId);
      if (branchError) return branchError;
      const created = await HrmService.createAsset({
        tag: body.tag,
        name: body.name,
        category: body.category,
        purchaseDate: body.purchaseDate,
        registrationNo: body.registrationNo,
      });
      const asset = branchId
        ? await prisma.asset.update({ where: { id: created.id }, data: { branchId } })
        : created;
      return NextResponse.json(
        { asset: { ...asset, branch: branchLabel(await branchLabelMap(), (asset as any).branchId) } },
        { status: 201 }
      );
    } else if (action === "assign") {
      // Both the asset and the employee must be in the caller's branch:
      // no cross-branch asset assignment.
      const assetGuard = await assetScopeError(scope, String(body.assetId || ""));
      if (assetGuard) return assetGuard;
      const employeeGuard = await employeeScopeError(scope, String(body.employeeId || ""));
      if (employeeGuard.error) return employeeGuard.error;
      const asset = await HrmService.assignAsset({
        assetId: body.assetId,
        employeeId: body.employeeId,
        conditionNotes: body.conditionNotes,
        assignedBy: body.assignedBy || "Operations Asset Manager",
      });
      return NextResponse.json({ asset });
    } else if (action === "return") {
      const assetGuard = await assetScopeError(scope, String(body.assetId || ""));
      if (assetGuard) return assetGuard;
      const asset = await HrmService.returnAsset({
        assetId: body.assetId,
        conditionNotes: body.conditionNotes,
      });
      return NextResponse.json({ asset });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return branchAccessResponse(err) || NextResponse.json({ error: err.message }, { status: 400 });
  }
}
