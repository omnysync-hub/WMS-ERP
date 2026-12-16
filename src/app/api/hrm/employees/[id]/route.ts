export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { HrmService } from "@/lib/services/HrmService";
import { requirePermission, resolveJobsActor, actorHasPermission } from "@/lib/auth/erpActor";
import {
  branchAccessResponse,
  branchExistsError,
  branchLabel,
  branchLabelMap,
  canAccessBranchId,
  scopeFor,
} from "@/app/api/hrm/_branchScope";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const params = await context.params;
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const canViewAll = actorHasPermission(resolved.actor, "hrm.view_employees");
    // Identity comes only from the authenticated session / mobile token, never from client-sent headers.
    const callerId = resolved.actor && resolved.actor.id !== "anonymous" ? resolved.actor.id : null;
    if (!callerId) return NextResponse.json({ error: "Unauthorized: login required" }, { status: 401 });
    if (!canViewAll && callerId !== params.id) {
      const emp = await prisma.employee.findUnique({
        where: { id: params.id },
        select: { erpUserId: true },
      });
      if (!emp || emp.erpUserId !== resolved.actor?.id) {
        return NextResponse.json({ error: "You can only view your own employee profile." }, { status: 403 });
      }
    }
    const employee = await HrmService.getEmployee(params.id);
    if (!employee) {
      return NextResponse.json({ error: "Employee not found" }, { status: 404 });
    }
    // Multi-branch: viewing another branch's employee is denied (your own
    // profile always stays visible). Nested payslips/assets/leave of an
    // in-scope employee are already that employee's own records.
    const isOwnProfile = callerId === params.id || (employee as any).erpUserId === resolved.actor.id;
    if (!isOwnProfile) {
      const scoped = await scopeFor(req, resolved.actor);
      if (scoped.error) return scoped.error;
      if (!(await canAccessBranchId(scoped.scope, (employee as any).branchId))) {
        return NextResponse.json(
          { error: "This employee belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
          { status: 403 }
        );
      }
    }
    return NextResponse.json({
      employee: { ...employee, branch: branchLabel(await branchLabelMap(), (employee as any).branchId) },
    });
  } catch (err: any) {
    return branchAccessResponse(err) || NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const gate = requirePermission(req, "hrm.manage_employees");
    if (gate.error) return gate.error;
    const params = await context.params;
    const body = await req.json();
    const scoped = await scopeFor(req, gate.actor);
    if (scoped.error) return scoped.error;
    const { scope } = scoped;
    const current = await prisma.employee.findUnique({
      where: { id: params.id },
      select: { branchId: true, erpUserId: true },
    });
    if (!current) return NextResponse.json({ error: "Employee not found" }, { status: 404 });
    if (!(await canAccessBranchId(scope, current.branchId))) {
      return NextResponse.json(
        { error: "This employee belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
        { status: 403 }
      );
    }
    // Moving an employee to another branch is a Super Admin action; a
    // Branch Admin keeps employees in their own branch.
    let nextBranchId: string | null | undefined;
    if (body.branchId !== undefined) {
      const requested = body.branchId === null || body.branchId === "" ? null : String(body.branchId);
      if (requested !== current.branchId) {
        if (!scope.isSuperAdmin) {
          return NextResponse.json(
            { error: "Only a Super Admin can move an employee to another branch.", code: "BRANCH_ACCESS_DENIED" },
            { status: 403 }
          );
        }
        const branchError = await branchExistsError(requested);
        if (branchError) return branchError;
        if (requested && current.erpUserId) {
          const linked = await prisma.erpUser.findUnique({
            where: { id: current.erpUserId },
            select: { role: true },
          });
          if (linked?.role === "admin") {
            return NextResponse.json(
              { error: "This employee's login is a Super Admin and cannot be locked to a branch. Change the login role first." },
              { status: 409 }
            );
          }
        }
        nextBranchId = requested;
      }
      delete body.branchId;
    }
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
    const updated = await HrmService.updateEmployee(params.id, body);
    let employee: any = updated;
    if (nextBranchId !== undefined) {
      employee = await prisma.$transaction(async (tx) => {
        const moved = await tx.employee.update({ where: { id: params.id }, data: { branchId: nextBranchId } });
        // Keep a linked ERP login in the same branch as the employee.
        if (current.erpUserId) {
          await tx.erpUser.update({ where: { id: current.erpUserId }, data: { branchId: nextBranchId } });
          await tx.erpSession.updateMany({
            where: { userId: current.erpUserId, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        }
        return moved;
      });
    }
    const { mobilePasswordHash, ...safe } = employee;
    return NextResponse.json({
      employee: { ...safe, branch: branchLabel(await branchLabelMap(), safe.branchId) },
    });
  } catch (err: any) {
    return branchAccessResponse(err) || NextResponse.json({ error: err.message }, { status: 400 });
  }
}
