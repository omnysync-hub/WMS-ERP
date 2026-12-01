import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

/**
 * Client-supplied idempotency for money/stock POST endpoints (FIX-ALL #7).
 *
 * A client (app, ERP UI, API consumer) may send an `Idempotency-Key`
 * header with a money/stock POST. The first request executes normally and
 * its response is stored under (endpoint, key); a replay with the same
 * key returns the STORED response without re-executing — so a retried
 * settle / clearance / sale / payment can never post twice, even when the
 * first response was lost in transit. A replay that arrives while the
 * first request is still running gets a 409 (retry shortly). Only 2xx
 * responses are stored: a failed request frees its key for a real retry.
 *
 * When no header is sent, behaviour is exactly as before — the
 * server-generated idempotency keys inside the posting engine and the
 * services keep working untouched.
 *
 * The claim is a unique-constraint insert (the same race shape as the
 * posting engine's P2002 handling), so two concurrent first-requests with
 * the same key cannot both execute.
 */
export async function withClientIdempotency(
  req: NextRequest,
  endpoint: string,
  actorId: string | null,
  run: () => Promise<NextResponse>
): Promise<NextResponse> {
  const key = req.headers.get("idempotency-key")?.trim();
  if (!key) return run();
  if (key.length > 200) {
    return NextResponse.json(
      { error: "Idempotency-Key is too long (max 200 characters)." },
      { status: 400 }
    );
  }

  try {
    await prisma.idempotencyRecord.create({
      data: { endpoint, key, actorId, status: "in_progress" },
    });
  } catch (err: any) {
    if (err?.code === "P2002") {
      const existing = await prisma.idempotencyRecord.findUnique({
        where: { endpoint_key: { endpoint, key } },
      });
      if (existing?.status === "completed" && existing.responseBody) {
        return new NextResponse(existing.responseBody, {
          status: existing.responseStatus || 200,
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Replayed": "true",
          },
        });
      }
      return NextResponse.json(
        {
          error:
            "A request with this Idempotency-Key is already in progress. Retry shortly to receive its result.",
          code: "IDEMPOTENCY_IN_PROGRESS",
        },
        { status: 409 }
      );
    }
    throw err;
  }

  try {
    const res = await run();
    const bodyText = await res.text();
    if (res.status >= 200 && res.status < 300) {
      await prisma.idempotencyRecord.update({
        where: { endpoint_key: { endpoint, key } },
        data: {
          status: "completed",
          responseStatus: res.status,
          responseBody: bodyText,
          completedAt: new Date(),
        },
      });
    } else {
      // A failed request must not burn the key — the client may retry it.
      await prisma.idempotencyRecord
        .delete({ where: { endpoint_key: { endpoint, key } } })
        .catch(() => {});
    }
    return new NextResponse(bodyText, {
      status: res.status,
      headers: { "Content-Type": res.headers.get("Content-Type") || "application/json" },
    });
  } catch (err) {
    await prisma.idempotencyRecord
      .delete({ where: { endpoint_key: { endpoint, key } } })
      .catch(() => {});
    throw err;
  }
}

/**
 * Peek at a JSON body's `action` field (on a clone, so the real handler
 * can still read the body) to build the endpoint label for action-routed
 * endpoints. Returns null when the body is not readable JSON.
 */
export async function peekBodyAction(req: NextRequest): Promise<string | null> {
  try {
    const body = await req.clone().json();
    return typeof body?.action === "string" ? body.action : null;
  } catch {
    return null;
  }
}
