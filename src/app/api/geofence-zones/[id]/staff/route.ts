export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/auth/erpActor";
import {
  branchAccessError,
  branchErrorResponse,
  branchScopeOrError,
  branchWhere,
} from "@/app/api/dashboards/_branchScope";

type Ctx = { params: Promise<{ id: string }> };

/**
 * PUT /api/geofence-zones/[id]/staff
 * Body: { employeeIds: string[] } — replaces the site roster.
 */
export async function PUT(req: NextRequest, context: Ctx) {
  try {
    const params = await context.params;
    const gate = requirePermission(req, "hrm.attendance");
    if (gate.error) return gate.error;

    const { scope, error: branchError } = await branchScopeOrError(req, gate.actor);
    if (branchError) return branchError;
    const zone = await prisma.geofenceZone.findUnique({ where: { id: params.id } });
    if (!zone) {
      return NextResponse.json({ error: "Zone not found" }, { status: 404 });
    }
    const denied = branchAccessError(scope, (zone as any).branchId);
    if (denied) return denied;

    const body = await req.json();
    let employeeIds: string[] = Array.isArray(body.employeeIds)
      ? Array.from(new Set(body.employeeIds.map(String)))
      : [];
    // Roster can only contain staff of the zone's branch.
    if (scope.mode === "one" && employeeIds.length) {
      const branchStaff = await prisma.employee.findMany({
        where: { id: { in: employeeIds }, ...branchWhere(scope) },
        select: { id: true },
      });
      const allowed = new Set(branchStaff.map((e) => e.id));
      employeeIds = employeeIds.filter((id) => allowed.has(id));
    }

    await prisma.$transaction(async (tx) => {
      await tx.employeeGeofenceAssignment.deleteMany({ where: { zoneId: params.id } });
      if (employeeIds.length) {
        await tx.employeeGeofenceAssignment.createMany({
          data: employeeIds.map((employeeId) => ({
            id: crypto.randomUUID(),
            employeeId,
            zoneId: params.id,
          })),
          skipDuplicates: true,
        });
      }
    });

    const updated = await prisma.geofenceZone.findUnique({
      where: { id: params.id },
      include: {
        assignments: {
          include: {
            employee: {
              select: {
                id: true,
                name: true,
                role: true,
                department: true,
                designation: true,
                faceEnrolled: true,
                active: true,
              },
            },
          },
        },
        _count: { select: { assignments: true } },
      },
    });

    return NextResponse.json({ success: true, zone: updated });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
