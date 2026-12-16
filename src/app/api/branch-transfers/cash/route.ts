export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { resolveErpActorFromRequest } from "@/lib/auth/erpActor";
import {
  isBranchAccessError,
  resolveBranchScope,
} from "@/lib/branch/branchContext";
import { withClientIdempotency } from "@/lib/idempotency";
import { logBranchAudit } from "@/lib/branch/audit";
import {
  approveCashTransfer,
  cancelCashTransfer,
  cashTransferOptions,
  CashTransferError,
  createCashTransfer,
  getCashApprovalConfig,
  listCashTransfers,
  loadCashTransferActor,
  postCashTransfer,
  rejectCashTransfer,
  serializeCashTransfer,
  submitCashTransfer,
  type CashTransferActor,
} from "@/lib/branch/cashTransfer";

/**
 * Inter-branch cash transfers (multi-branch slice 11).
 *
 * GET  ?status=pending_approval   list (branch-scoped) + form options
 * POST { action: "create", fromBranchId, toBranchId, fromAccountId,
 *        toAccountId, amount, notes?, draft? }
 * POST { action: "submit" | "approve" | "post", id }
 * POST { action: "reject" | "cancel", id, reason? }
 *
 * Approval follows AppSetting `branch_transfer_approval` (cash leg);
 * posting writes both journal legs atomically (see lib/branch/cashTransfer).
 */

const KNOWN_STATUSES = new Set([
  "draft",
  "pending_approval",
  "approved",
  "in_transit",
  "partially_received",
  "received",
  "rejected",
  "cancelled",
]);

function errorResponse(err: unknown, context: string) {
  if (err instanceof CashTransferError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.status }
    );
  }
  if (isBranchAccessError(err)) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.status }
    );
  }
  const msg = String((err as any)?.message || "");
  // Business-rule throws from AccountsPostingService (insufficient funds,
  // closed fiscal period, inactive account...) are the caller's to fix.
  if (
    /^(Posting|Insufficient|Fiscal|Period|Account|Journal|Reversal)/i.test(msg) &&
    !/prisma|invocation|unique constraint/i.test(msg)
  ) {
    return NextResponse.json({ error: msg }, { status: 400 });
  }
  console.error(`${context} failed:`, err);
  return NextResponse.json(
    {
      error:
        "The cash transfer action could not be completed. Refresh and try again.",
    },
    { status: 500 }
  );
}

async function actorOrError(req: NextRequest) {
  const erpActor = resolveErpActorFromRequest(req);
  const actor = await loadCashTransferActor(erpActor);
  return { erpActor, actor };
}

function assertCanView(actor: CashTransferActor) {
  if (!actor.canViewLedger && !actor.canPost && !actor.isBranchAdmin) {
    throw new CashTransferError(
      "Forbidden: you do not have permission to view branch cash transfers.",
      403,
      "PERMISSION_DENIED"
    );
  }
}

export async function GET(req: NextRequest) {
  try {
    const { erpActor, actor } = await actorOrError(req);
    assertCanView(actor);
    const status = req.nextUrl.searchParams.get("status");
    if (status && !KNOWN_STATUSES.has(status)) {
      return NextResponse.json(
        { error: `Unknown transfer status '${status}'.` },
        { status: 400 }
      );
    }
    // Branch scope from the switcher header/cookie; branch users are
    // forced to a branch they can access (403 on a tampered header).
    const scope = await resolveBranchScope(req, {
      ...erpActor,
      branchId: actor.branchId,
      isSuperAdmin: actor.isSuperAdmin,
    });
    const [{ config, transfers }, options] = await Promise.all([
      listCashTransfers(actor, {
        status,
        branchId: scope.branchId,
        allBranches: scope.mode === "all",
      }),
      cashTransferOptions(actor),
    ]);
    return NextResponse.json({
      success: true,
      scope: {
        mode: scope.mode,
        branchId: scope.branchId,
        isSuperAdmin: scope.isSuperAdmin,
      },
      approvalConfig: config,
      transfers,
      ...options,
    });
  } catch (err) {
    return errorResponse(err, "GET /api/branch-transfers/cash");
  }
}

export async function POST(req: NextRequest) {
  let actorId: string | null = null;
  try {
    const { actor } = await actorOrError(req);
    actorId = actor.id;
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
    }
    return await withClientIdempotency(
      req,
      "branch-transfers/cash",
      actorId,
      async () => {
        try {
          const config = await getCashApprovalConfig();
          let transfer: any;
          let extra: Record<string, unknown> = {};
          switch (body.action) {
            case "create":
              transfer = await createCashTransfer(actor, body);
              break;
            case "submit":
              transfer = await submitCashTransfer(actor, body.id);
              break;
            case "approve":
              transfer = await approveCashTransfer(actor, body.id);
              break;
            case "reject":
              transfer = await rejectCashTransfer(actor, body.id, body.reason);
              break;
            case "cancel":
              transfer = await cancelCashTransfer(actor, body.id, body.reason);
              break;
            case "post": {
              const posted = await postCashTransfer(actor, body.id);
              transfer = posted.transfer;
              extra = {
                outJournalEntryId: posted.outJournalEntryId,
                inJournalEntryId: posted.inJournalEntryId,
              };
              break;
            }
            default:
              return NextResponse.json(
                {
                  error: `Unknown action '${String(body.action)}'. Use create, submit, approve, reject, cancel or post.`,
                },
                { status: 400 }
              );
          }
          // Branch audit (slice 18): one immutable entry per side so each
          // branch admin sees the transfer in their own audit list.
          if (transfer?.id) {
            const auditAction = `branch_transfer.${body.action === "post" ? "received" : body.action === "create" ? "created" : body.action === "submit" ? "submitted" : body.action === "approve" ? "approved" : body.action === "reject" ? "rejected" : "cancelled"}`;
            const entity = { type: "BranchTransfer", id: transfer.id, number: transfer.transferNo };
            await Promise.all([
              logBranchAudit(actor, transfer.fromBranchId, auditAction, entity, {
                description: `Cash transfer ${transfer.transferNo} ${body.action} (sending branch)`,
                metadata: { toBranchId: transfer.toBranchId, amount: String(transfer.amount ?? ""), status: transfer.status },
              }),
              logBranchAudit(actor, transfer.toBranchId, auditAction, entity, {
                description: `Cash transfer ${transfer.transferNo} ${body.action} (receiving branch)`,
                metadata: { fromBranchId: transfer.fromBranchId, amount: String(transfer.amount ?? ""), status: transfer.status },
              }),
            ]);
          }
          return NextResponse.json({
            success: true,
            transfer: serializeCashTransfer(transfer, actor, config),
            ...extra,
          });
        } catch (err) {
          return errorResponse(err, "POST /api/branch-transfers/cash");
        }
      }
    );
  } catch (err) {
    return errorResponse(err, "POST /api/branch-transfers/cash");
  }
}
