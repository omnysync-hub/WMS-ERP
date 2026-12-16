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
  branchWhere,
  canAccessBranchId,
  scopeFor,
  stampBranch,
} from "@/app/api/hrm/_branchScope";

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.view_employees");
    if (gate.error) return gate.error;
    const scoped = await scopeFor(req, gate.actor);
    if (scoped.error) return scoped.error;
    const { scope } = scoped;
    const { searchParams } = new URL(req.url);
    const tab = searchParams.get("tab") as any;
    const department = searchParams.get("department") || undefined;
    const search = searchParams.get("search") || undefined;
    const hierarchy = searchParams.get("hierarchy");

    // Branch ids + labels for every employee in scope (the service select
    // whitelist does not carry branchId yet).
    const scopedRows = await prisma.employee.findMany({
      where: branchWhere(scope),
      select: { id: true, branchId: true },
    });
    const branchById = new Map(scopedRows.map((r) => [r.id, r.branchId]));
    const labels = await branchLabelMap();
    const decorate = <T extends { id: string }>(row: T) => ({
      ...row,
      branchId: branchById.get(row.id) ?? null,
      branch: branchLabel(labels, branchById.get(row.id)),
    });

    if (hierarchy === "true") {
      const tree = await HrmService.getOrgHierarchy();
      // Keep only in-scope nodes; children of a removed node are promoted
      // only if they are themselves in scope (handled by recursion).
      const prune = (nodes: any[]): any[] =>
        (nodes || []).flatMap((node) => {
          const directReports = prune(node.directReports || []);
          if (!branchById.has(node.id)) return directReports;
          return [{ ...decorate(node), directReports }];
        });
      return NextResponse.json({ hierarchy: prune(Array.isArray(tree) ? tree : [tree]) });
    }

    const employees = await HrmService.listEmployees({ tab, department, search });
    const visible = employees.filter((e: any) => branchById.has(e.id)).map(decorate);
    return NextResponse.json({
      employees: visible,
      branchScope: { mode: scope.mode, branchId: scope.branchId, isSuperAdmin: scope.isSuperAdmin },
    });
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

    // Employee branch assignment: branch-locked creators are forced into
    // their own branch; a Super Admin picks (defaults to the switched
    // branch, else Main).
    const requestedBranchId =
      body.branchId === undefined || body.branchId === null || body.branchId === "" ? null : String(body.branchId);
    let branchId: string | null;
    try {
      branchId = await stampBranch(scope, requestedBranchId);
    } catch (err) {
      const denied = branchAccessResponse(err);
      if (denied) return denied;
      throw err;
    }
    const branchError = await branchExistsError(branchId);
    if (branchError) return branchError;

    if (body.reportingManagerId) {
      const manager = await prisma.employee.findUnique({
        where: { id: String(body.reportingManagerId) },
        select: { branchId: true },
      });
      if (!manager) return NextResponse.json({ error: "Reporting manager not found." }, { status: 400 });
      if (!(await canAccessBranchId(scope, manager.branchId))) {
        return NextResponse.json(
          { error: "The reporting manager belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
          { status: 403 }
        );
      }
    }

    const created = await HrmService.createEmployee(body);
    // HrmService does not stamp branchId yet; assign it here so the new
    // employee is never left branch-less outside Main.
    const employee = branchId
      ? await prisma.employee.update({ where: { id: created.id }, data: { branchId } })
      : created;
    const { mobilePasswordHash, ...safe } = employee as any;
    return NextResponse.json(
      { employee: { ...safe, branch: branchLabel(await branchLabelMap(), (employee as any).branchId) } },
      { status: 201 }
    );
  } catch (err: any) {
    return branchAccessResponse(err) || NextResponse.json({ error: err.message }, { status: 400 });
  }
}
