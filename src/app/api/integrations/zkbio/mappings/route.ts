export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { AuditService } from "@/lib/services/AuditService";
import { requireJobsPermission } from "@/lib/auth/erpActor";

/**
 * /api/integrations/zkbio/mappings — hrm.attendance holders (manager, HR,
 * admin, custom roles granted attendance).
 *
 * GET  — every emp_code ↔ employee mapping, plus the list of emp_codes
 *        seen on imported punches that HR has not mapped yet.
 * POST — create or fix one mapping { empCode, employeeId, zkbioName? }.
 *        One employee may hold several codes (second enrolment at
 *        another site); a code still belongs to exactly one employee,
 *        so re-posting a code reassigns it. Saving a mapping backfills
 *        employeeId onto that code's previously imported, unmapped
 *        punches.
 */

export async function GET(req: NextRequest) {
  try {
    const gate = await requireJobsPermission(req, "hrm.attendance");
    if (gate.error) return gate.error;

    const [mappings, unmappedRows] = await Promise.all([
      prisma.zkbioEmployeeMap.findMany({
        orderBy: { empCode: "asc" },
        include: {
          employee: { select: { id: true, name: true, department: true } },
        },
      }),
      prisma.devicePunch.findMany({
        where: { employeeId: null },
        distinct: ["empCode"],
        select: { empCode: true, employeeName: true },
        orderBy: { empCode: "asc" },
      }),
    ]);
    const mappedCodes = new Set(mappings.map((m) => m.empCode));
    const unmapped = unmappedRows.filter((r) => !mappedCodes.has(r.empCode));

    return NextResponse.json({ success: true, mappings, unmapped });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || "Failed to load mappings." },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = await requireJobsPermission(req, "hrm.attendance");
    if (gate.error) return gate.error;
    const caller = gate.actor;

    const body = await req.json().catch(() => ({}));
    const empCode = String((body as any)?.empCode ?? "").trim();
    const employeeId = String((body as any)?.employeeId ?? "").trim();
    const zkbioName = String((body as any)?.zkbioName ?? "").trim() || null;
    if (!empCode || !employeeId) {
      return NextResponse.json(
        { error: "Body must be { empCode, employeeId }." },
        { status: 400 }
      );
    }

    if (empCode.length > 32 || !/^[A-Za-z0-9._-]+$/.test(empCode)) {
      return NextResponse.json({ error: "empCode format is invalid." }, { status: 400 });
    }
    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      select: { id: true, name: true, active: true },
    });
    if (!employee) {
      return NextResponse.json(
        { error: `Employee with ID "${employeeId}" not found.` },
        { status: 404 }
      );
    }
    if (!employee.active) {
      return NextResponse.json(
        { error: "Cannot map a device code to an inactive employee." },
        { status: 400 }
      );
    }

    // One transaction: mapping + punch relink together or not at all.
    // Relink covers ALL punches under the code — when a code is
    // reassigned from employee A to B, punches already linked to A move
    // to B (deep audit 2026-12-16: 99 punches stranded on empCode 36).
    const { mapping, backfill, previousEmployeeId } = await prisma.$transaction(async (tx) => {
      const byCode = await tx.zkbioEmployeeMap.findUnique({ where: { empCode } });
      const previousEmployeeId = byCode?.employeeId ?? null;
      const mapping = byCode
        ? await tx.zkbioEmployeeMap.update({
            where: { id: byCode.id },
            data: { employeeId, zkbioName },
          })
        : await tx.zkbioEmployeeMap.create({
            data: { empCode, employeeId, zkbioName },
          });
      const backfill = await tx.devicePunch.updateMany({
        where: { empCode, NOT: { employeeId } },
        data: { employeeId },
      });
      // updateMany NOT excludes nulls in SQL semantics via Prisma? Cover
      // unlinked rows explicitly as well.
      const unlinked = await tx.devicePunch.updateMany({
        where: { empCode, employeeId: null },
        data: { employeeId },
      });
      return {
        mapping,
        backfill: { count: backfill.count + unlinked.count },
        previousEmployeeId,
      };
    });

    await AuditService.logActivity({
      actorName: caller.name || "HR Administrator",
      actorRole: caller.role,
      actorId: caller.id,
      category: "DATA_MUTATION",
      action: "ZKBIO_EMPLOYEE_MAPPED",
      target: `Employee: ${employee.name} (${employee.id})`,
      metadata: {
        empCode,
        employeeId,
        callerId: caller.id,
        callerRole: caller.role,
        backfilledPunches: backfill.count,
        previousEmployeeId,
      },
    });

    return NextResponse.json({
      success: true,
      message: `ZKBio code ${empCode} mapped to ${employee.name}. ${backfill.count} earlier punch(es) linked.`,
      mapping,
      backfilled: backfill.count,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || "Failed to save mapping." },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const gate = await requireJobsPermission(req, "hrm.attendance");
    if (gate.error) return gate.error;
    const caller = gate.actor;
    const empCode = String(new URL(req.url).searchParams.get("empCode") || "").trim();
    if (!empCode) {
      return NextResponse.json({ error: "empCode query parameter is required." }, { status: 400 });
    }
    const existing = await prisma.zkbioEmployeeMap.findUnique({ where: { empCode } });
    if (!existing) {
      return NextResponse.json({ error: "Mapping not found." }, { status: 404 });
    }
    // Unmap: remove the mapping and unlink its punches (they return to
    // the unmapped review list) in one transaction.
    const unlinked = await prisma.$transaction(async (tx) => {
      await tx.zkbioEmployeeMap.delete({ where: { id: existing.id } });
      return tx.devicePunch.updateMany({
        where: { empCode },
        data: { employeeId: null },
      });
    });
    await AuditService.logActivity({
      actorName: caller.name || "HR Administrator",
      actorRole: caller.role,
      actorId: caller.id,
      category: "DATA_MUTATION",
      action: "ZKBIO_EMPLOYEE_UNMAPPED",
      target: `DeviceCode: ${empCode}`,
      metadata: { empCode, previousEmployeeId: existing.employeeId, unlinkedPunches: unlinked.count },
    });
    return NextResponse.json({
      success: true,
      message: `ZKBio code ${empCode} unmapped. ${unlinked.count} punch(es) returned to unmapped.`,
      unlinked: unlinked.count,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || "Failed to remove mapping." },
      { status: 500 }
    );
  }
}
