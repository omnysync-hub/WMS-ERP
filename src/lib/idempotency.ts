import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { readSignedActor } from "@/lib/auth/actorHeaders";

/**
 * Client-supplied idempotency for money/stock POST endpoints (FIX-ALL #7).
 *
 * A client (app, ERP UI, API consumer) may send an `Idempotency-Key`
 * header with a money/stock POST. The first request executes normally and
 * its response is stored under (endpoint, key, actorScope); a replay with
 * the same key returns the STORED response without re-executing — so a
 * retried settle / clearance / sale / payment can never post twice, even
 * when the first response was lost in transit. A replay that arrives while
 * the first request is still running gets a 409 (retry shortly). Only 2xx
 * responses are stored: a failed request frees its key for a real retry.
 *
 * When no header is sent, behaviour is exactly as before — the
 * server-generated idempotency keys inside the posting engine and the
 * services keep working untouched.
 *
 * The claim is a unique-constraint insert (the same race shape as the
 * posting engine's P2002 handling), so two concurrent first-requests with
 * the same key cannot both execute.
 *
 * App-audit fixes 2026-12-16:
 *  - "Response body object should not be disturbed or locked" (33x in prod
 *    PM2 logs): the wrapper used to `await res.text()` on the handler's
 *    ONLY response object and rebuild a new response from the text. When
 *    that body stream was already disturbed/locked (handler-dependent:
 *    streamed or previously-read bodies), the read threw AFTER the handler
 *    had executed — the client got a 500 for a request that had posted,
 *    the claim row was deleted, and the offline retry re-executed and
 *    duplicated the posting. The wrapper now clones the response BEFORE
 *    reading, reads only the clone, and returns the handler's original
 *    response untouched (status, headers and stream preserved). If even
 *    the clone cannot be read, the original response is still returned
 *    as-is — a bookkeeping failure must never turn a posted request into
 *    a 500. The claim is freed in that case and the failure is logged.
 *  - Actor scope: keys are scoped to the acting user (explicit actorId,
 *    else the middleware-signed actor, else "anonymous"), so another
 *    actor reusing a key can neither replay the first actor's stored
 *    response nor be blocked by it.
 *  - Expiry: an in_progress claim older than 5 minutes is treated as a
 *    crashed request and reclaimed; a completed record older than 24 h
 *    no longer replays (the key may be reused for a genuinely new
 *    request). Previously a crash left a permanent 409.
 */

const IN_PROGRESS_TTL_MS = 5 * 60 * 1000;
const COMPLETED_TTL_MS = 24 * 60 * 60 * 1000;

function actorScopeFor(req: NextRequest, actorId: string | null): string {
  if (actorId) return actorId;
  try {
    const signed = readSignedActor(req.headers);
    if (signed?.id) return signed.id;
  } catch {
    // Secret not configured: fall through to the shared anonymous scope
    // rather than failing the request.
  }
  return "anonymous";
}

export async function withClientIdempotency(
  req: NextRequest,
  endpoint: string,
  actorId: string | null,
  run: () => Promise<NextResponse>,
  opts?: {
    /** SHA-256 of the canonical request payload. When supplied, a replay
     *  whose payload differs from the original is refused with 409
     *  instead of returning the original response (deep-audit
     *  2026-12-16 accounts D1: same key + PKR 999 payload returned the
     *  original voucher as a fake success). */
    requestHash?: string | null;
  }
): Promise<NextResponse> {
  const key = req.headers.get("idempotency-key")?.trim();
  if (!key) return run();
  if (key.length > 200) {
    return NextResponse.json(
      { error: "Idempotency-Key is too long (max 200 characters)." },
      { status: 400 }
    );
  }
  const actorScope = actorScopeFor(req, actorId);
  const where = { endpoint_key_actorScope: { endpoint, key, actorScope } };
  // Payload binding for EVERY caller (jobs J-05 merged 2026-12-16): when
  // the route does not supply a canonical hash, hash the exact body bytes
  // (clone; handler reads the original). Stored in the real requestHash
  // column (accounts migration) instead of the jobs batch's v2 actorId
  // encoding, which is superseded by actorScope + requestHash.
  let payloadHash = opts?.requestHash || null;
  if (!payloadHash) {
    try {
      const text = await req.clone().text();
      payloadHash = crypto.createHash("sha256").update(text).digest("hex");
    } catch {
      payloadHash = crypto.createHash("sha256").update("").digest("hex");
    }
  }

  // Claim the key, reclaiming it once if the existing record has expired.
  // Merged 2026-12-16: app batch actorScope+expiry, accounts batch payload
  // binding (requestHash) — same key + different payload is refused, never
  // replayed as a fake success.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await prisma.idempotencyRecord.create({
        data: { endpoint, key, actorId, actorScope, requestHash: payloadHash, status: "in_progress" },
      });
      break;
    } catch (err: any) {
      if (err?.code !== "P2002") throw err;
      const existing = await prisma.idempotencyRecord.findUnique({ where });
      const ageMs = existing ? Date.now() - existing.createdAt.getTime() : 0;
      const expired =
        existing &&
        ((existing.status === "in_progress" && ageMs > IN_PROGRESS_TTL_MS) ||
          (existing.status === "completed" && ageMs > COMPLETED_TTL_MS));
      if (expired && attempt === 0) {
        await prisma.idempotencyRecord.deleteMany({
          where: {
            endpoint,
            key,
            actorScope,
            createdAt: { lt: new Date(Date.now() - IN_PROGRESS_TTL_MS) },
          },
        });
        continue;
      }
      // Legacy rows without a hash cannot prove payload ownership and
      // never replay (jobs J-05); the caller retries with a fresh key.
      const payloadMismatch = Boolean(
        existing && (!existing.requestHash || existing.requestHash !== payloadHash)
      );
      if (payloadMismatch) {
        return NextResponse.json(
          {
            error:
              "This Idempotency-Key was already used for a different request. Use a new key for a new request.",
            code: "IDEMPOTENCY_KEY_REUSED",
          },
          { status: 409 }
        );
      }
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
  }

  let res: NextResponse;
  try {
    res = await run();
  } catch (err) {
    await prisma.idempotencyRecord.delete({ where }).catch(() => {});
    throw err;
  }

  // Read a CLONE for storage; the handler's response goes back untouched.
  let bodyText: string | null = null;
  try {
    bodyText = await res.clone().text();
  } catch (err) {
    console.error(
      `[idempotency] could not read response clone for ${endpoint} (status ${res.status}); ` +
        `returning the handler response as-is and freeing the key:`,
      (err as Error)?.message
    );
  }

  try {
    if (bodyText !== null && res.status >= 200 && res.status < 300) {
      await prisma.idempotencyRecord.update({
        where,
        data: {
          status: "completed",
          responseStatus: res.status,
          responseBody: bodyText,
          completedAt: new Date(),
        },
      });
    } else {
      // A failed request (or an unreadable body) must not burn the key —
      // the client may retry it. The handler already ran and its real
      // response is returned below either way.
      await prisma.idempotencyRecord.delete({ where }).catch(() => {});
    }
  } catch (err) {
    // Storage bookkeeping must never fail a request that already posted.
    console.error(
      `[idempotency] storing result for ${endpoint} failed:`,
      (err as Error)?.message
    );
  }
  return res;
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

/** Canonical JSON (sorted keys) so semantically identical payloads hash
 *  identically regardless of key order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}
