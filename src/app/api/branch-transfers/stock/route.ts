export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { resolveErpActorFromRequest } from "@/lib/auth/erpActor";
import {
  isBranchAccessError,
  resolveBranchScope,
} from "@/lib/branch/branchContext";
import { withClientIdempotency } from "@/lib/idempotency";
import {
  approveStockTransfer,
  cancelStockTransfer,
  createStockTransfer,
  dispatchStockTransfer,
  getStockApprovalConfig,
  getStockTransfer,
  listStockTransfers,
  loadStockTransferActor,
  receiveStockTransfer,
  rejectStockTransfer,
  serializeStockTransfer,
  stockTransferOptions,
  StockTransferError,
  submitStockTransfer,
  updateStockTransferDraft,
  type StockTransferActor,
} from "@/lib/branch/stockTransfer";

/**
 * Inter-branch stock transfers (multi-branch slice 10).
 *
 * GET  ?status=&branchId=&search=   list (branch-scoped) + form options
 * GET  ?id=                         one transfer
 * GET  ?view=options&fromBranchId=&q=  branches + products (with the
 *                                   sending branch's available quantities)
 * POST { action: "create", fromBranchId, toBranchId, notes?, submit?,
 *        items: [{ productId, quantity }] }
 * POST { action: "update", id, ...same as create }   (drafts only)
 * POST { action: "submit" | "approve" | "dispatch", id }
 * POST { action: "reject" | "cancel", id, reason? }
 * POST { action: "receive", id, close?, note?,
 *        lines: [{ itemId, receivedQty?, shortQty? }] }
 *
 * Approval follows AppSetting `branch_transfer_approval` (stock leg);
 * dispatch/receipt move per-branch ledger stock and post both GL legs
 * atomically (see lib/branch/stockTransfer).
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
  if (err instanceof StockTransferError) {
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
  // Business-rule throws from AccountsPostingService / account mapping
  // (closed fiscal period, inactive account, unmapped account...) are
  // the caller's to fix, not a 500.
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
        "The stock transfer action could not be completed. Refresh and try again.",
    },
    { status: 500 }
  );
}

async function actorOrError(req: NextRequest) {
  const erpActor = resolveErpActorFromRequest(req);
  const actor = await loadStockTransferActor(erpActor);
  return { erpActor, actor };
}

function assertCanView(actor: StockTransferActor) {
  if (!actor.canTransfer && !actor.isBranchAdmin) {
    throw new StockTransferError(
      "Forbidden: you do not have permission to view branch stock transfers.",
      403,
      "PERMISSION_DENIED"
    );
  }
}

function viewerOf(actor: StockTransferActor) {
  return {
    id: actor.id,
    name: actor.name,
    role: actor.role,
    branchId: actor.branchId,
    isSuperAdmin: actor.isSuperAdmin,
    isBranchAdmin: actor.isBranchAdmin,
    allowedBranchIds: actor.allowedBranchIds,
    canTransfer: actor.canTransfer,
    canSeeCosts: actor.canSeeCosts,
  };
}

export async function GET(req: NextRequest) {
  try {
    const { erpActor, actor } = await actorOrError(req);
    assertCanView(actor);
    const params = req.nextUrl.searchParams;
    const config = await getStockApprovalConfig();

    if (params.get("view") === "options") {
      const options = await stockTransferOptions(actor, {
        fromBranchId: params.get("fromBranchId"),
        search: params.get("q"),
      });
      return NextResponse.json({
        success: true,
        approvalConfig: config,
        viewer: viewerOf(actor),
        ...options,
      });
    }

    const id = params.get("id");
    if (id) {
      const transfer = await getStockTransfer(actor, id);
      return NextResponse.json({
        success: true,
        approvalConfig: config,
        viewer: viewerOf(actor),
        transfer: serializeStockTransfer(transfer, actor, config),
      });
    }

    const status = params.get("status");
    if (status && !KNOWN_STATUSES.has(status)) {
      return NextResponse.json(
        { error: `Unknown transfer status '${status}'.` },
        { status: 400 }
      );
    }
    // Branch scope from the switcher header/cookie; branch users are
    // forced to a branch they can access (403 on a tampered header). An
    // explicit branchId param (validated in the lib) wins over scope.
    const scope = await resolveBranchScope(req, {
      ...erpActor,
      branchId: actor.branchId,
      isSuperAdmin: actor.isSuperAdmin,
    } as any);
    const branchId =
      params.get("branchId") ||
      (scope.mode === "one" ? scope.branchId : null);
    const [transfers, options] = await Promise.all([
      listStockTransfers(actor, {
        status,
        branchId,
        search: params.get("search"),
      }),
      stockTransferOptions(actor, {}),
    ]);
    return NextResponse.json({
      success: true,
      scope: {
        mode: scope.mode,
        branchId: scope.branchId,
        isSuperAdmin: scope.isSuperAdmin,
      },
      approvalConfig: config,
      viewer: viewerOf(actor),
      transfers: transfers.map((t: any) =>
        serializeStockTransfer(t, actor, config)
      ),
      ...options,
    });
  } catch (err) {
    return errorResponse(err, "GET /api/branch-transfers/stock");
  }
}

export async function POST(req: NextRequest) {
  let actorId: string | null = null;
  try {
    const { actor } = await actorOrError(req);
    actorId = actor.id;
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json(
        { error: "Invalid request body." },
        { status: 400 }
      );
    }
    return await withClientIdempotency(
      req,
      "branch-transfers/stock",
      actorId,
      async () => {
        try {
          const config = await getStockApprovalConfig();
          let transfer: any;
          let extra: Record<string, unknown> = {};
          switch (body.action) {
            case "create":
              transfer = await createStockTransfer(actor, body, {
                submit: Boolean(body.submit),
              });
              break;
            case "update":
              transfer = await updateStockTransferDraft(actor, body.id, body);
              break;
            case "submit":
              transfer = await submitStockTransfer(actor, body.id);
              break;
            case "approve":
              transfer = await approveStockTransfer(actor, body.id);
              break;
            case "reject":
              transfer = await rejectStockTransfer(actor, body.id, body.reason);
              break;
            case "cancel":
              transfer = await cancelStockTransfer(actor, body.id, body.reason);
              break;
            case "dispatch": {
              const dispatched = await dispatchStockTransfer(actor, body.id);
              transfer = dispatched.transfer;
              extra = { journalEntryId: dispatched.journalEntryId };
              break;
            }
            case "receive": {
              const received = await receiveStockTransfer(actor, body.id, {
                lines: body.lines ?? body.items,
                close: Boolean(body.close),
                note: body.note,
              });
              transfer = received.transfer;
              extra = {
                receivingJournalEntryId: received.receivingJournalEntryId,
                sendingJournalEntryId: received.sendingJournalEntryId,
              };
              break;
            }
            default:
              return NextResponse.json(
                {
                  error: `Unknown action '${String(body.action)}'. Use create, update, submit, approve, reject, cancel, dispatch or receive.`,
                },
                { status: 400 }
              );
          }
          // Audit rows are written inside each lib transaction (one per
          // branch side), so they commit/roll back with the mutation.
          return NextResponse.json({
            success: true,
            transfer: serializeStockTransfer(transfer, actor, config),
            ...extra,
          });
        } catch (err) {
          return errorResponse(err, "POST /api/branch-transfers/stock");
        }
      }
    );
  } catch (err) {
    return errorResponse(err, "POST /api/branch-transfers/stock");
  }
}
