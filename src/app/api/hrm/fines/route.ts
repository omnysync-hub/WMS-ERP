export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/auth/erpActor";
import { pktDayFromString, pktStartOfDay } from "@/lib/pktTime";
import { AuditService } from "@/lib/services/AuditService";
import { isActorEmployee } from "@/lib/hr/actorEmployee";
import { pktDateString } from "@/lib/pktTime";

/**
 * Staff fines (client ask 2026-12-10: "How to add fines").
 *
 * A fine is recorded here, then deducted automatically in the first
 * payroll draft whose period ends on/after the fine date (capped so net
 * pay never goes below 0; the remainder stays active). It flips to
 * "applied" only when that payroll is disbursed — discarding a draft
 * leaves fines untouched. Accrual credits 42103 Staff Fine Income.
 *
 * Gate mirrors advances (hrm.advances); payroll staff (hrm.payroll) may
 * also manage fines since they own the deduction.
 */
function gateFines(req: NextRequest) {
  const gate = requirePermission(req, "hrm.advances");
  if (!gate.error) return gate;
  const payrollGate = requirePermission(req, "hrm.payroll");
  return payrollGate.error ? gate : payrollGate;
}

export async function GET(req: NextRequest) {
  try {
    const gate = gateFines(req);
    if (gate.error) return gate.error;

    const [fines, employees] = await Promise.all([
      prisma.employeeFine.findMany({
        include: {
          employee: {
            select: { id: true, name: true, role: true, designation: true, department: true },
          },
        },
        orderBy: [{ status: "asc" }, { fineDate: "desc" }, { createdAt: "desc" }],
      }),
      prisma.employee.findMany({
        where: { active: true },
        select: { id: true, name: true, role: true, designation: true, department: true },
        orderBy: { name: "asc" },
      }),
    ]);

    return NextResponse.json({ fines, employees });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = gateFines(req);
    if (gate.error) return gate.error;
    const body = await req.json();
    const employeeId = String(body.employeeId || "");
    if (typeof body.amount !== "number" || !Number.isFinite(body.amount)) {
      return NextResponse.json({ error: "Fine amount must be a number." }, { status: 400 });
    }
    const amount = Math.round(body.amount * 100) / 100;
    const reason = String(body.reason || "").trim();
    const day = pktDayFromString(String(body.fineDate || ""));

    if (!employeeId) {
      return NextResponse.json({ error: "Select an employee." }, { status: 400 });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json({ error: "Fine amount must be greater than 0." }, { status: 400 });
    }
    if (!reason) {
      return NextResponse.json({ error: "A reason is required for the fine." }, { status: 400 });
    }
    if (!day) {
      return NextResponse.json({ error: "A valid fine date is required." }, { status: 400 });
    }

    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      select: { id: true, active: true, salary: true },
    });
    if (!employee) {
      return NextResponse.json({ error: "Employee not found." }, { status: 404 });
    }
    // Pass4-12 P2: self-fine, inactive employee and future-dated fines
    // were all accepted.
    if (await isActorEmployee(gate.actor.id, employee.id)) {
      return NextResponse.json(
        { error: "You cannot fine yourself. Another authorized person must record it." },
        { status: 403 }
      );
    }
    if (!employee.active) {
      return NextResponse.json({ error: "Cannot fine an inactive employee." }, { status: 400 });
    }
    const fineDay = `${day.year}-${String(day.month + 1).padStart(2, "0")}-${String(day.day).padStart(2, "0")}`;
    if (fineDay > pktDateString()) {
      return NextResponse.json({ error: "Fine date cannot be in the future." }, { status: 400 });
    }
    if (employee.salary > 0 && amount > employee.salary) {
      return NextResponse.json(
        { error: `Fine of PKR ${amount.toLocaleString()} exceeds one month of salary (PKR ${employee.salary.toLocaleString()}). Split it or correct the amount.` },
        { status: 400 }
      );
    }

    const fine = await prisma.employeeFine.create({
      data: {
        employeeId,
        amount,
        reason,
        fineDate: pktStartOfDay(day.year, day.month, day.day),
        status: "active",
        createdBy: gate.actor.name,
      },
      include: {
        employee: {
          select: { id: true, name: true, role: true, designation: true, department: true },
        },
      },
    });

    await AuditService.logActivity({
      actorName: gate.actor.name, actorRole: gate.actor.role, actorId: gate.actor.id,
      category: "DATA_MUTATION", action: "EMPLOYEE_FINE_CREATED",
      target: `Employee: ${employeeId}`, metadata: { fineId: fine.id, amount },
    });
    return NextResponse.json(fine, { status: 201 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const gate = gateFines(req);
    if (gate.error) return gate.error;
    const id = new URL(req.url).searchParams.get("id") || "";
    if (!id) {
      return NextResponse.json({ error: "Fine id is required." }, { status: 400 });
    }
    const fine = await prisma.employeeFine.findUnique({ where: { id } });
    if (!fine) {
      return NextResponse.json({ error: "Fine not found." }, { status: 404 });
    }
    if (fine.status !== "active") {
      return NextResponse.json(
        { error: "This fine was already deducted in payroll and cannot be deleted." },
        { status: 400 }
      );
    }
    await prisma.employeeFine.delete({ where: { id } });
    return NextResponse.json({ success: true, deletedId: id });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
