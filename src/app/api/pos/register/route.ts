export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { posWriteGuard } from "@/lib/pos/posFlag";
import { prisma } from "@/lib/prisma";
import { AuditService } from "@/lib/services/AuditService";
import { requirePermission, actorHasPermission } from "@/lib/auth/erpActor";
import { AccountsPostingService } from "@/lib/services/AccountsPostingService";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { ensurePosAccounts, docNumber, r2 } from "@/lib/pos/posFlow";
import { withClientIdempotency, peekBodyAction } from "@/lib/idempotency";

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "accounts.cashier_register");
    if (gate.error) return gate.error;
    const activeSession = await (prisma as any).posRegisterSession.findFirst({
      where: { status: "open" },
      orderBy: { openedAt: "desc" },
    });

    let currentSessionData = null;
    if (activeSession) {
      const expectedCash = r2(
        activeSession.openingFloat +
        activeSession.cashSalesAmount +
        activeSession.cashInTotal -
        activeSession.cashOutTotal -
        (activeSession.refundsTotal || 0)
      );

      currentSessionData = {
        ...activeSession,
        expectedCash,
      };
    }

    const pastSessions = await (prisma as any).posRegisterSession.findMany({
      orderBy: { openedAt: "desc" },
      take: 15,
    });

    return NextResponse.json({
      success: true,
      activeSession: currentSessionData,
      pastSessions,
    });
  } catch (err: any) {
    console.error("GET /api/pos/register error:", err);
    return NextResponse.json({ error: err.message || "Failed to fetch register shift" }, { status: 500 });
  }
}

// Idempotency (audit C-5): register open/cash_drop/close honour
// Idempotency-Key like every other POS money action.
export async function POST(req: NextRequest) {
  const action = await peekBodyAction(req);
  return withClientIdempotency(req, `POST /api/pos/register:${action || "unknown"}`, null, () => postRegister(req));
}

async function postRegister(req: NextRequest) {
  try {
    const posGuard = await posWriteGuard();
    if (posGuard) return posGuard;
    const gate = requirePermission(req, "accounts.cashier_register");
    if (gate.error) return gate.error;
    const body = await req.json();
    const { action } = body;

    // 1. OPEN REGISTER SHIFT
    if (action === "open") {
      const { openingFloat = 0, notes } = body;

      const existingOpen = await (prisma as any).posRegisterSession.findFirst({
        where: { status: "open" },
      });

      if (existingOpen) {
        return NextResponse.json(
          { error: `Register session #${existingOpen.sessionNumber} is already open by ${existingOpen.cashierName}` },
          { status: 409 }
        );
      }
      const pendingVariance = await (prisma as any).posRegisterSession.findFirst({ where: { varianceStatus: "pending" }, orderBy: { closedAt: "desc" } });
      if (pendingVariance) {
        return NextResponse.json(
          { error: `Z variance on ${pendingVariance.sessionNumber} is awaiting Manager decision — decide it in AC Hub Approvals before opening the next shift` },
          { status: 409 }
        );
      }

      const sessionNumber = docNumber("REG"); // collision-safe (H-18)
      const numFloat = Number(openingFloat);
      if (!Number.isFinite(numFloat) || numFloat < 0) {
        return NextResponse.json({ error: "Opening float must be a non-negative amount" }, { status: 400 });
      }

      // Session + float journal in one tx; missing mappings fail loudly
      // instead of silently skipping the journal (audit H9). The partial
      // unique index on open sessions is the race backstop.
      await ensurePosAccounts(); // failure fails the money action (UI D-07)
      let session: any;
      try {
        session = await prisma.$transaction(async (tx) => {
          await (tx as any).$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `pos_open_register`);
          const alreadyOpen = await (tx as any).posRegisterSession.findFirst({ where: { status: "open" }, select: { sessionNumber: true, cashierName: true } });
          if (alreadyOpen) throw new Error(`Register session #${alreadyOpen.sessionNumber} is already open by ${alreadyOpen.cashierName}`);
          const created = await (tx as any).posRegisterSession.create({
            data: {
              sessionNumber,
              cashierName: gate.actor.name,
              cashierId: gate.actor.id,
              openingFloat: numFloat,
              status: "open",
              notes: typeof notes === "string" ? notes.trim() || null : null,
            },
          });
          if (numFloat > 0) {
            const counter = await AccountMappingService.resolveAccount({ transactionType: "pos_counter_cash", prismaClient: tx } as any);
            const main = await AccountMappingService.resolveAccount({ transactionType: "pos_sale_cash", prismaClient: tx } as any);
            await AccountsPostingService.post({ memo: `Shift opened with float ${sessionNumber}`, refType: "pos_shift_float", refId: created.id, postedBy: gate.actor.name, tx, lines: [{ accountId: counter.id, debit: numFloat, credit: 0 }, { accountId: main.id, debit: 0, credit: numFloat }] });
          }
          return created;
        });
      } catch (e: any) {
        if (e?.code === "P2002") return NextResponse.json({ error: "A register shift is already open" }, { status: 409 });
        throw e;
      }
      await AuditService.logActivity({
        actorName: gate.actor.name,
        actorRole: "cashier",
        category: "DATA_MUTATION",
        action: `Opened Register Shift #${sessionNumber} with PKR ${numFloat.toLocaleString()} Float`,
        target: `PosRegisterSession:${session.id}`,
      });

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

      const activeSession = await (prisma as any).posRegisterSession.findFirst({
        where: { status: "open" },
        orderBy: { openedAt: "desc" },
      });

      if (!activeSession) {
        return NextResponse.json({ error: "No active register session is currently open" }, { status: 400 });
      }

      if (!String(reason || "").trim()) {
        return NextResponse.json({ error: "Drawer movement needs a reason" }, { status: 400 });
      }
      // Shift-owner check (audit H-18), same as AC Hub flow.
      if (activeSession.cashierName !== gate.actor.name && !actorHasPermission(gate.actor, "pos.approve")) {
        return NextResponse.json({ error: `This shift belongs to ${activeSession.cashierName} — only they or a Manager can move drawer cash` }, { status: 403 });
      }
      const isCashIn = dropType === "cash_in";
      const drawerNow = activeSession.openingFloat + activeSession.cashSalesAmount + activeSession.cashInTotal - activeSession.cashOutTotal - (activeSession.refundsTotal || 0);
      if (!isCashIn && numAmount > drawerNow + 0.01) {
        return NextResponse.json({ error: `Cash-out PKR ${numAmount} exceeds drawer contents PKR ${Math.round(drawerNow * 100) / 100}` }, { status: 409 });
      }
      // GL posting + session totals together (audit H9: legacy cash_drop
      // previously posted no GL at all).
      await ensurePosAccounts(); // failure fails the money action (UI D-07)
      const updatedSession = await prisma.$transaction(async (tx) => {
        await (tx as any).$queryRawUnsafe(`SELECT id FROM "PosRegisterSession" WHERE id = $1 FOR UPDATE`, activeSession.id);
        const fresh = await (tx as any).posRegisterSession.findUnique({ where: { id: activeSession.id } });
        if (!fresh || fresh.status !== "open") throw new Error("Register was closed during the drawer movement");
        const drawerFresh = r2(fresh.openingFloat + fresh.cashSalesAmount + fresh.cashInTotal - fresh.cashOutTotal - (fresh.refundsTotal || 0));
        if (!isCashIn && numAmount > drawerFresh + 0.01) throw new Error(`Cash-out PKR ${numAmount} exceeds drawer contents PKR ${drawerFresh}`);
        const counter = await AccountMappingService.resolveAccount({ transactionType: "pos_counter_cash", prismaClient: tx } as any);
        const main = await AccountMappingService.resolveAccount({ transactionType: "pos_sale_cash", prismaClient: tx } as any);
        await AccountsPostingService.post({
          memo: `Cash drawer ${isCashIn ? "top-up from main cash" : "payout to main cash"} ${activeSession.sessionNumber}: ${reason}`,
          refType: "pos_cash_drop", refId: activeSession.id, postedBy: gate.actor.name, tx,
          lines: isCashIn
            ? [{ accountId: counter.id, debit: numAmount, credit: 0 }, { accountId: main.id, debit: 0, credit: numAmount }]
            : [{ accountId: main.id, debit: numAmount, credit: 0 }, { accountId: counter.id, debit: 0, credit: numAmount }],
        });
        const upd = await (tx as any).posRegisterSession.updateMany({
          where: { id: activeSession.id, status: "open" },
          data: isCashIn ? { cashInTotal: { increment: numAmount } } : { cashOutTotal: { increment: numAmount } },
        });
        if (upd.count !== 1) throw new Error("Register was closed during the drawer movement");
        return (tx as any).posRegisterSession.findUnique({ where: { id: activeSession.id } });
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

      const activeSession = await (prisma as any).posRegisterSession.findFirst({
        where: { status: "open" },
        orderBy: { openedAt: "desc" },
      });

      if (!activeSession) {
        return NextResponse.json({ error: "No open register session found to close" }, { status: 400 });
      }
      if (activeSession.cashierName !== gate.actor.name && !actorHasPermission(gate.actor, "pos.approve")) {
        return NextResponse.json({ error: `This shift belongs to ${activeSession.cashierName} — only they or a Manager can close it` }, { status: 403 });
      }

      // Expected/discrepancy computed INSIDE the tx under the session
      // lock from a fresh read, rounded to paisa (audit H-18): a sale
      // landing during close can no longer create a phantom variance.
      let expectedCash = 0;
      let discrepancy = 0;
      const closedSession = await prisma.$transaction(async (tx) => {
        await (tx as any).$queryRawUnsafe(`SELECT id FROM "PosRegisterSession" WHERE id = $1 FOR UPDATE`, activeSession.id);
        const fresh = await (tx as any).posRegisterSession.findUnique({ where: { id: activeSession.id } });
        if (!fresh || fresh.status !== "open") throw new Error("Register was already closed");
        expectedCash = r2(fresh.openingFloat + fresh.cashSalesAmount + fresh.cashInTotal - fresh.cashOutTotal - (fresh.refundsTotal || 0));
        discrepancy = r2(r2(numClosingCash) - expectedCash);
        const claim = await (tx as any).posRegisterSession.updateMany({
          where: { id: activeSession.id, status: "open" },
          data: {
            status: "closed",
            closedAt: new Date(),
            closingCash: r2(numClosingCash),
            expectedCash,
            discrepancy,
            varianceStatus: discrepancy === 0 ? "none" : "pending",
            varianceReason: discrepancy !== 0 ? (notes || "Z variance — Manager approval required") : null,
            notes: notes ? notes.trim() : activeSession.notes,
          },
        });
        if (claim.count !== 1) throw new Error("Register was already closed");
        if (discrepancy !== 0) {
          await (tx as any).posApproval.create({ data: { type: "cash_variance", refType: "register_session", refId: activeSession.id, refNumber: activeSession.sessionNumber, requestedBy: gate.actor.name, amount: discrepancy, expiresAt: new Date(Date.now() + 7 * 86400000), reason: notes || `Z variance PKR ${discrepancy}` } });
        }
        return (tx as any).posRegisterSession.findUnique({ where: { id: activeSession.id } });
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
    console.error("POST /api/pos/register error:", err);
    return NextResponse.json({ error: err.message || "Failed to process register action" }, { status: 500 });
  }
}
