export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/auth/erpActor";
import { AuditService } from "@/lib/services/AuditService";
import { isActorEmployee } from "@/lib/hr/actorEmployee";
import {
  pktDateString,
  pktDayFromString,
  pktEndOfDay,
  pktStartOfDay,
  PKT_OFFSET_MS,
} from "@/lib/pktTime";

/**
 * Manual attendance (client ask 2026-12-10: "How can I add attendance
 * manually"). HR records a check-in (and optional check-out) for an
 * employee who could not punch. Rows are AttendanceLogs marked
 * source="manual" with createdBy audit, result "pass", not flagged — so
 * presence, the monthly register and the payroll snapshot count them
 * exactly like app/machine punches, while screens can badge them as
 * HR-entered. Check-out uses the established "[CHECK_OUT]" notes prefix.
 */

function pktInstant(day: { year: number; month: number; day: number }, time: string) {
  const m = /^(\d{2}):(\d{2})$/.exec(time || "");
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return null;
  return new Date(
    Date.UTC(day.year, day.month, day.day, hh, mm) - PKT_OFFSET_MS
  );
}

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.attendance");
    if (gate.error) return gate.error;

    const [entries, employees] = await Promise.all([
      prisma.attendanceLog.findMany({
        where: { source: "manual" },
        include: {
          employee: {
            select: { id: true, name: true, role: true, designation: true, department: true },
          },
        },
        orderBy: { timestamp: "desc" },
        take: 200,
      }),
      prisma.employee.findMany({
        where: { active: true },
        select: { id: true, name: true, role: true, designation: true, department: true },
        orderBy: { name: "asc" },
      }),
    ]);

    return NextResponse.json({ entries, employees });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.attendance");
    if (gate.error) return gate.error;
    const body = await req.json();
    const employeeId = String(body.employeeId || "");
    const day = pktDayFromString(String(body.date || ""));
    const reason = String(body.reason || "").trim();
    const force = body.force === true;

    if (!employeeId) {
      return NextResponse.json({ error: "Select an employee." }, { status: 400 });
    }
    if (!day) {
      return NextResponse.json({ error: "A valid date is required." }, { status: 400 });
    }
    if (!reason) {
      return NextResponse.json(
        { error: "A reason is required for manual attendance (audit)." },
        { status: 400 }
      );
    }
    const checkIn = pktInstant(day, String(body.checkInTime || ""));
    if (!checkIn) {
      return NextResponse.json({ error: "A valid check-in time is required." }, { status: 400 });
    }
    let checkOut: Date | null = null;
    if (body.checkOutTime) {
      checkOut = pktInstant(day, String(body.checkOutTime));
      if (!checkOut) {
        return NextResponse.json({ error: "Check-out time is invalid." }, { status: 400 });
      }
      if (checkOut <= checkIn) {
        return NextResponse.json(
          { error: "Check-out must be after check-in." },
          { status: 400 }
        );
      }
    }

    if (checkIn.getTime() > Date.now() + 5 * 60_000) {
      return NextResponse.json({ error: "Manual attendance cannot be in the future." }, { status: 400 });
    }
    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      select: { id: true, name: true, active: true },
    });
    if (!employee) {
      return NextResponse.json({ error: "Employee not found." }, { status: 404 });
    }
    if (!employee.active) {
      return NextResponse.json({ error: "Cannot add manual attendance for an inactive employee." }, { status: 400 });
    }
    // Pass4-12 P2: manager/HR recorded manual attendance for themself.
    if (await isActorEmployee(gate.actor.id, employee.id)) {
      return NextResponse.json(
        { error: "You cannot add manual attendance for yourself. Another authorized person must record it." },
        { status: 403 }
      );
    }

    // Duplicate guard: a second manual entry for the same employee + day
    // must be deliberate (split shift etc.), never an accident.
    const dayStart = pktStartOfDay(day.year, day.month, day.day);
    const dayEnd = pktEndOfDay(day.year, day.month, day.day);
    const existingManual = await prisma.attendanceLog.findMany({
      where: {
        employeeId,
        source: "manual",
        timestamp: { gte: dayStart, lte: dayEnd },
      },
      select: { id: true, timestamp: true, notes: true },
      orderBy: { timestamp: "asc" },
    });
    // Also warn when app/machine already recorded presence that day.
    const [existingApp, existingMachine] = await Promise.all([
      prisma.attendanceLog.count({
        where: { employeeId, source: { not: "manual" }, result: { not: "superseded" }, timestamp: { gte: dayStart, lte: dayEnd } },
      }),
      prisma.devicePunch.count({
        where: { employeeId, punchTime: { gte: dayStart, lte: dayEnd } },
      }),
    ]);
    if ((existingApp > 0 || existingMachine > 0) && !force) {
      return NextResponse.json(
        {
          error: `${employee.name} already has ${existingApp} app and ${existingMachine} machine punch(es) on ${pktDateString(dayStart)}. Add manual attendance only if this is a deliberate correction.`,
          code: "ATTENDANCE_ALREADY_RECORDED",
        },
        { status: 409 }
      );
    }
    if (existingManual.length > 0 && !force) {
      return NextResponse.json(
        {
          error: `${employee.name} already has ${existingManual.length} manual entr${
            existingManual.length === 1 ? "y" : "ies"
          } on ${pktDateString(dayStart)}. Add another only if this is a deliberate second punch pair.`,
          code: "MANUAL_ATTENDANCE_EXISTS",
          existing: existingManual,
        },
        { status: 409 }
      );
    }

    let manualProjectId: string | null = null;
    if (body.projectId) {
      const project: any = await (prisma as any).project.findUnique({
        where: { id: String(body.projectId) },
        select: { id: true, supervisorId: true, managerId: true, assistantManagerId: true, engineerId: true },
      });
      if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      const onRoster =
        [project.supervisorId, project.managerId, project.assistantManagerId, project.engineerId].includes(employeeId) ||
        !!(await prisma.projectTeamMember.findUnique({
          where: { projectId_employeeId: { projectId: project.id, employeeId } }, select: { id: true },
        }));
      if (!onRoster) return NextResponse.json({ error: "Employee is not on this project's team." }, { status: 400 });
      manualProjectId = project.id;
    }
    const base = {
      employeeId,
      projectId: manualProjectId,
      punchDay: pktDateString(dayStart),
      faceMatchScore: 0,
      lat: 0,
      lng: 0,
      withinGeofence: false,
      flaggedForReview: false,
      result: "pass",
      source: "manual",
      createdBy: gate.actor.name,
    };
    const created = await prisma.$transaction(async (tx) => {
      const inLog = await tx.attendanceLog.create({
        data: { ...base, punchType: "CHECK_IN", timestamp: checkIn, notes: `[CHECK_IN] [MANUAL] ${reason}` } as any,
      });
      const outLog = checkOut
        ? await tx.attendanceLog.create({
            data: { ...base, punchType: "CHECK_OUT", timestamp: checkOut, notes: `[CHECK_OUT] [MANUAL] ${reason}` } as any,
          })
        : null;
      return { inLog, outLog };
    });

    await AuditService.logActivity({
      actorName: gate.actor.name, actorRole: gate.actor.role, actorId: gate.actor.id,
      category: "DATA_MUTATION", action: "MANUAL_ATTENDANCE_CREATED",
      target: `Employee: ${employee.name} (${employee.id})`,
      metadata: { date: pktDateString(dayStart), reason, forced: force },
    });
    return NextResponse.json(
      { success: true, entries: [created.inLog, created.outLog].filter(Boolean) },
      { status: 201 }
    );
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.attendance");
    if (gate.error) return gate.error;
    const id = new URL(req.url).searchParams.get("id") || "";
    if (!id) {
      return NextResponse.json({ error: "Entry id is required." }, { status: 400 });
    }
    const log = await prisma.attendanceLog.findUnique({ where: { id } });
    if (!log) {
      return NextResponse.json({ error: "Entry not found." }, { status: 404 });
    }
    if (log.source !== "manual") {
      return NextResponse.json(
        { error: "Only manual (HR-entered) attendance can be deleted here." },
        { status: 400 }
      );
    }
    await prisma.attendanceLog.delete({ where: { id } });
    await AuditService.logActivity({
      actorName: gate.actor.name, actorRole: gate.actor.role, actorId: gate.actor.id,
      category: "DATA_MUTATION", action: "MANUAL_ATTENDANCE_DELETED",
      target: `AttendanceLog: ${id}`,
      metadata: { employeeId: log.employeeId, timestamp: log.timestamp?.toISOString?.() || null, notes: log.notes || null },
    });
    return NextResponse.json({ success: true, deletedId: id });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
