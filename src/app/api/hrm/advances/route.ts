export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { requirePermission } from "@/lib/auth/erpActor";
import { AuditService } from "@/lib/services/AuditService";

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.advances");
    if (gate.error) return gate.error;

    const advances = await prisma.employeeAdvance.findMany({
      include: { employee: { select: { id: true, name: true, phone: true, designation: true, department: true, role: true, status: true, active: true, reportingManagerId: true } } },
      orderBy: { createdAt: "desc" },
    });

    // C1 (deep audit 2026-12-16): select whitelist — the old include shipped
    // full Employee rows (mobilePasswordHash, faceEmbedding, session/device
    // ids, CNIC, bank, address, live lat/lng) to every hrm.advances holder.
    const employees = await prisma.employee.findMany({
      where: { active: true },
      select: {
        id: true, name: true, phone: true, designation: true, department: true,
        role: true, status: true, active: true, reportingManagerId: true,
        advances: true,
      },
      orderBy: { name: "asc" },
    });

    return NextResponse.json({ advances, employees });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.advances");
    if (gate.error) return gate.error;
    const body = await req.json();
    const { employeeId, amount, disbursingAccountCode } = body;
    const reason = String(body.reason || "").trim();

    const advAmount = Math.round(Number(amount) * 100) / 100;
    if (!Number.isFinite(advAmount) || advAmount <= 0) {
      return NextResponse.json({ error: "Advance amount must be greater than 0" }, { status: 400 });
    }
    if (!reason) {
      return NextResponse.json({ error: "A reason is required for the salary advance." }, { status: 400 });
    }

    const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee) {
      return NextResponse.json({ error: "Employee not found" }, { status: 404 });
    }

    const advance = await prisma.$transaction(async (tx) => {
      const advAccount = await AccountMappingService.resolveAccount({
        transactionType: "advance_granted_receivable",
        prismaClient: tx,
      });

      // The chosen account must be a real cash / bank ledger (old 4-digit codes are accepted).
      let disbursingAccount: { id: string; code: string; name: string } | null = disbursingAccountCode
        ? await AccountsPostingService.getCashBankAccountByCode(String(disbursingAccountCode), tx)
        : null;
      if (!disbursingAccount) {
        disbursingAccount = await AccountMappingService.resolveAccount({
          transactionType: "advance_granted_disbursing",
          prismaClient: tx,
        });
      }

      const created = await tx.employeeAdvance.create({
        data: { employeeId, amount: advAmount, status: "approved", approvedBy: gate.actor.name, notes: reason },
      });
      if (employee.role === "technician") {
        await tx.technicianLedgerEntry.create({
          data: {
            technicianId: employee.id,
            type: "advance",
            amount: advAmount,
            notes: `${reason} — approved by ${gate.actor.name}`,
          },
        });
      }
      await AccountsPostingService.post({
        memo: `Salary/Field Advance granted to ${employee.name} (${employee.role}): ${reason}`,
        refType: "advance_granted",
        refId: created.id,
        lines: [
          { accountId: advAccount.id, debit: advAmount, credit: 0, partyType: "employee", partyId: employee.id },
          { accountId: disbursingAccount.id, debit: 0, credit: advAmount },
        ],
        tx,
      });
      return created;
    });

    await AuditService.logActivity({
      actorName: gate.actor.name, actorRole: gate.actor.role, actorId: gate.actor.id,
      category: "DATA_MUTATION", action: "EMPLOYEE_ADVANCE_GRANTED",
      target: `Employee: ${employee.name} (${employee.id})`,
      metadata: { advanceId: advance.id, amount: advAmount },
    });
    return NextResponse.json(advance, { status: 201 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
