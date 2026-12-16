export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { AuditService } from "@/lib/services/AuditService";
import { requirePermission } from "@/lib/auth/erpActor";
import {
  auditStampedBranchIds,
  branchErrorResponse,
  branchScopeOrError,
  rowInSelectedBranch,
  safeStampBranchId,
  stampRowBranchViaAudit,
  type BranchScope,
} from "@/app/api/dashboards/_branchScope";

/**
 * PosRegisterSession has no branchId column in the schema slice, so a
 * session's owning branch is recorded as a branch-scoped audit stamp at
 * open (legacy unstamped = Main Branch) and enforced from it here: each
 * branch sees and operates only its own register session, so two
 * branches can run shifts at the same time. If the schema later gains
 * PosRegisterSession.branchId, replace this with plain branchWhere.
 */
async function sessionsInScope(scope: BranchScope, sessions: any[]): Promise<any[]> {
  if (scope.mode === "all") return sessions;
  const stamps = await auditStampedBranchIds(
    "PosRegisterSession",
    sessions.map((x) => x.id)
  );
  // Sessions opened before stamping existed but with sales: derive the
  // branch from their sales instead of assuming Main.
  const unstamped = sessions.filter((x) => !stamps.has(x.id));
  if (unstamped.length) {
    try {
      const sales = await (prisma as any).posSale.findMany({
        where: { sessionId: { in: unstamped.map((x) => x.id) } },
        select: { sessionId: true, branchId: true },
        orderBy: { createdAt: "asc" },
      });
      for (const sale of sales || []) {
        if (sale.branchId && !stamps.has(sale.sessionId)) {
          stamps.set(sale.sessionId, sale.branchId);
        }
      }
    } catch {
      // PosSale.branchId not migrated yet — legacy Main assumption stands.
    }
  }
  return sessions.filter((x) =>
    rowInSelectedBranch(scope, stamps.has(x.id) ? stamps.get(x.id) : null)
  );
}

async function openSessionInScope(scope: BranchScope): Promise<any | null> {
  const open = await (prisma as any).posRegisterSession.findMany({
    where: { status: "open" },
    orderBy: { openedAt: "desc" },
  });
  const scoped = await sessionsInScope(scope, open);
  return scoped[0] ?? null;
}

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "accounts.cashier_register");
    if (gate.error) return gate.error;
    const { scope, error: branchError } = await branchScopeOrError(req, gate.actor);
    if (branchError) return branchError;
    const activeSession = await openSessionInScope(scope);

    let currentSessionData = null;
    if (activeSession) {
      const expectedCash =
        activeSession.openingFloat +
        activeSession.cashSalesAmount +
        activeSession.cashInTotal -
        activeSession.cashOutTotal;

      currentSessionData = {
        ...activeSession,
        expectedCash,
      };
    }

    const recentSessions = await (prisma as any).posRegisterSession.findMany({
      orderBy: { openedAt: "desc" },
      take: scope.mode === "all" ? 15 : 100,
    });
    const pastSessions = (await sessionsInScope(scope, recentSessions)).slice(0, 15);

    return NextResponse.json({
      success: true,
      activeSession: currentSessionData,
      pastSessions,
    });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("GET /api/pos/register error:", err);
    return NextResponse.json({ error: err.message || "Failed to fetch register shift" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = requirePermission(req, "accounts.cashier_register");
    if (gate.error) return gate.error;
    const { scope, error: branchError } = await branchScopeOrError(req, gate.actor);
    if (branchError) return branchError;
    const body = await req.json();
    const { action } = body;

    // 1. OPEN REGISTER SHIFT
    if (action === "open") {
      const { openingFloat = 0, notes } = body;

      const existingOpen = await openSessionInScope(scope);

      if (existingOpen) {
        return NextResponse.json(
          { error: `Register session #${existingOpen.sessionNumber} is already open by ${existingOpen.cashierName}` },
          { status: 400 }
        );
      }

      const sessionNumber = `REG-${Date.now().toString().slice(-6)}`;
      const numFloat = Number(openingFloat);
      if (!Number.isFinite(numFloat) || numFloat < 0) {
        return NextResponse.json({ error: "Opening float must be a non-negative amount" }, { status: 400 });
      }

      const session = await (prisma as any).posRegisterSession.create({
        data: {
          sessionNumber,
          cashierName: gate.actor.name,
          openingFloat: numFloat,
          status: "open",
          notes: typeof notes === "string" ? notes.trim() || null : null,
        },
      });

      await AuditService.logActivity({
        actorName: gate.actor.name,
        actorRole: "cashier",
        category: "DATA_MUTATION",
        action: `Opened Register Shift #${sessionNumber} with PKR ${numFloat.toLocaleString()} Float`,
        target: `PosRegisterSession:${session.id}`,
      });
      await stampRowBranchViaAudit(
        gate.actor,
        safeStampBranchId(scope, body.branchId),
        "PosRegisterSession",
        session.id,
        `Register shift #${sessionNumber} opened for branch`
      );

      return NextResponse.json({
        success: true,
        session,
        message: `Register Shift #${sessionNumber} opened successfully`,
      });
    }

    // 2. CASH IN / CASH OUT (DRAWER DROPS & PETTY DRAWER PAYMENTS)
    if (action === "cash_drop") {
      const { dropType, amount, reason } = body; // dropType: "cash_in" | "cash_out"
      const numAmount = Number(amount);

      if (!Number.isFinite(numAmount) || numAmount <= 0) {
        return NextResponse.json({ error: "A valid positive amount is required" }, { status: 400 });
      }
      if (dropType !== "cash_in" && dropType !== "cash_out") {
        return NextResponse.json({ error: "dropType must be cash_in or cash_out" }, { status: 400 });
      }

      const activeSession = await openSessionInScope(scope);

      if (!activeSession) {
        return NextResponse.json({ error: "No active register session is currently open" }, { status: 400 });
      }

      const isCashIn = dropType === "cash_in";
      const updatedSession = await (prisma as any).posRegisterSession.update({
        where: { id: activeSession.id },
        data: isCashIn
          ? { cashInTotal: { increment: numAmount } }
          : { cashOutTotal: { increment: numAmount } },
      });

      await AuditService.logActivity({
        actorName: gate.actor.name,
        actorRole: "cashier",
        category: "DATA_MUTATION",
        action: `Cash Drawer ${isCashIn ? "Cash-In Deposit" : "Payout Drop"}: PKR ${numAmount.toLocaleString()} (${reason || "No reason given"})`,
        target: `PosRegisterSession:${activeSession.id}`,
      });

      return NextResponse.json({
        success: true,
        session: updatedSession,
        message: `Recorded ${isCashIn ? "Cash In" : "Cash Out"} of PKR ${numAmount.toLocaleString()}`,
      });
    }

    // 3. CLOSE REGISTER SHIFT (END OF DAY / Z-REPORT)
    if (action === "close") {
      const { closingCash, notes } = body;
      const numClosingCash = Number(closingCash);

      if (isNaN(numClosingCash) || numClosingCash < 0) {
        return NextResponse.json({ error: "A valid closing cash count is required" }, { status: 400 });
      }

      const activeSession = await openSessionInScope(scope);

      if (!activeSession) {
        return NextResponse.json({ error: "No open register session found to close" }, { status: 400 });
      }

      const expectedCash =
        activeSession.openingFloat +
        activeSession.cashSalesAmount +
        activeSession.cashInTotal -
        activeSession.cashOutTotal;

      const discrepancy = numClosingCash - expectedCash;

      const closedSession = await (prisma as any).posRegisterSession.update({
        where: { id: activeSession.id },
        data: {
          status: "closed",
          closedAt: new Date(),
          closingCash: numClosingCash,
          expectedCash,
          discrepancy,
          notes: notes ? notes.trim() : activeSession.notes,
        },
      });

      await AuditService.logActivity({
        actorName: gate.actor.name,
        actorRole: "cashier",
        category: "DATA_MUTATION",
        action: `Closed Register Shift #${activeSession.sessionNumber}: Counted PKR ${numClosingCash.toLocaleString()} (Discrepancy: PKR ${discrepancy.toLocaleString()})`,
        target: `PosRegisterSession:${activeSession.id}`,
      });

      return NextResponse.json({
        success: true,
        session: closedSession,
        zReport: {
          sessionNumber: closedSession.sessionNumber,
          openedAt: closedSession.openedAt,
          closedAt: closedSession.closedAt,
          cashierName: closedSession.cashierName,
          openingFloat: closedSession.openingFloat,
          totalSalesCount: closedSession.totalSalesCount,
          totalSalesAmount: closedSession.totalSalesAmount,
          cashSalesAmount: closedSession.cashSalesAmount,
          cardSalesAmount: closedSession.cardSalesAmount,
          cashInTotal: closedSession.cashInTotal,
          cashOutTotal: closedSession.cashOutTotal,
          expectedCash,
          closingCash: numClosingCash,
          discrepancy,
        },
        message: `Shift #${closedSession.sessionNumber} closed successfully.`,
      });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("POST /api/pos/register error:", err);
    return NextResponse.json({ error: err.message || "Failed to process register action" }, { status: 500 });
  }
}
