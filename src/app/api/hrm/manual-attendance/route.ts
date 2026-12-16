export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/auth/erpActor";
import {
  pktDateString,
  pktDayFromString,
  pktEndOfDay,
  pktStartOfDay,
  PKT_OFFSET_MS,
} from "@/lib/pktTime";
import {
  branchAccessResponse,
  employeeInScope,
  scopeForActor,
  stampForEmployee,
  withBranch,
} from "@/lib/payrollBranchScope";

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
    const scoped = await scopeForActor(req, gate.actor as never);
    if (scoped.error) return scoped.error;
    const scope = scoped.scope;

    const [entries, employees] = await Promise.all([
      prisma.attendanceLog.findMany({
        where: withBranch({ source: "manual" }, scope),
        include: {
          employee: {
            select: { id: true, name: true, role: true, designation: true, department: true },
          },
        },
        orderBy: { timestamp: "desc" },
        take: 200,
      }),
      prisma.employee.findMany({
        where: withBranch({ active: true }, scope),
        select: { id: true, name: true, role: true, designation: true, department: true },
        orderBy: { name: "asc" },
      }),
    ]);

    return NextResponse.json({ entries, employees });
  } catch (err: any) {
    return branchAccessResponse(err) ?? NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.attendance");
    if (gate.error) return gate.error;
    const scoped = await scopeForActor(req, gate.actor as never);
    if (scoped.error) return scoped.error;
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

    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      select: { id: true, name: true, branchId: true },
    });
    if (!employee) {
      return NextResponse.json({ error: "Employee not found." }, { status: 404 });
    }
    const scopeError = await employeeInScope(scoped.scope, employee);
    if (scopeError) return scopeError;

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

    const base = {
      branchId: await stampForEmployee(employee!.branchId),
      employeeId,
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
        data: { ...base, timestamp: checkIn, notes: `[MANUAL] ${reason}` },
      });
      const outLog = checkOut
        ? await tx.attendanceLog.create({
            data: { ...base, timestamp: checkOut, notes: `[CHECK_OUT] [MANUAL] ${reason}` },
          })
        : null;
      return { inLog, outLog };
    });

    return NextResponse.json(
      { success: true, entries: [created.inLog, created.outLog].filter(Boolean) },
      { status: 201 }
    );
  } catch (err: any) {
    return branchAccessResponse(err) ?? NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.attendance");
    if (gate.error) return gate.error;
    const scoped = await scopeForActor(req, gate.actor as never);
    if (scoped.error) return scoped.error;
    const id = new URL(req.url).searchParams.get("id") || "";
    if (!id) {
      return NextResponse.json({ error: "Entry id is required." }, { status: 400 });
    }
    const log = await prisma.attendanceLog.findUnique({
      where: { id },
      include: { employee: { select: { branchId: true } } },
    });
    if (!log) {
      return NextResponse.json({ error: "Entry not found." }, { status: 404 });
    }
    const scopeError = await employeeInScope(scoped.scope, {
      id: log.employeeId,
      branchId: (log as any).branchId ?? log.employee?.branchId,
    });
    if (scopeError) return scopeError;
    if (log.source !== "manual") {
      return NextResponse.json(
        { error: "Only manual (HR-entered) attendance can be deleted here." },
        { status: 400 }
      );
    }
    await prisma.attendanceLog.delete({ where: { id } });
    return NextResponse.json({ success: true, deletedId: id });
  } catch (err: any) {
    return branchAccessResponse(err) ?? NextResponse.json({ error: err.message }, { status: 500 });
  }
}
