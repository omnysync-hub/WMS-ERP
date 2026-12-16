export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { MobilePushService } from "@/lib/services/MobilePushService";
import { resolveCaller } from "@/lib/auth/mobileAuth";
import { prisma } from "@/lib/prisma";

/**
 * Realtime channel (Server-Sent Events), cross-worker safe.
 *
 * PM2 runs 4 cluster workers, so the old in-memory-only fan-out silently
 * dropped roughly 3 of 4 events: a publish handled by another worker
 * never reached the subscriber (app audit 2026-12-16). There is no pg
 * driver / Redis in this deployment for LISTEN/NOTIFY pub/sub, so the
 * shared source of truth is the MobileAppRequest table every publish
 * already writes: each stream polls it (indexed recipient+createdAt)
 * every few seconds for rows newer than its cursor and emits them.
 * The in-memory subscription stays as a zero-latency fast path for
 * same-worker publishes; events are deduped by request id so a phone
 * never sees the same event twice. The app's 8 s poll remains the
 * correctness floor if a stream dies.
 */
const DB_POLL_MS = 3000;
const HEARTBEAT_MS = 25000;

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const employeeId = searchParams.get("employeeId");

  if (!employeeId) {
    return new Response(JSON.stringify({ error: "employeeId parameter is required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const caller = await resolveCaller(req);
  if (!caller) {
    return new Response(JSON.stringify({ error: "Valid session required" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (caller.id !== employeeId && !caller.isAdminOrHr) {
    return new Response(JSON.stringify({ error: "You can only subscribe to your own events" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  const encoder = new TextEncoder();
  const isDispatcherFeed = employeeId === "dispatchers";
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let poller: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;
  let cleanupFn: (() => void) | null = null;

  const stream = new ReadableStream({
    start(controller) {
      const seen = new Set<string>();
      // Cursor starts at connect time: history is the app's poll/requests
      // fetch, the stream only carries what happens while connected.
      let cursor = new Date();

      const send = (type: string, data: unknown, dedupeId?: string) => {
        if (closed) return;
        if (dedupeId) {
          if (seen.has(dedupeId)) return;
          seen.add(dedupeId);
          // Bound memory on a long-lived stream.
          if (seen.size > 500) seen.clear();
        }
        try {
          controller.enqueue(
            encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
          );
        } catch {
          cleanup();
        }
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        if (poller) clearInterval(poller);
        if (unsubscribe) unsubscribe();
        heartbeat = poller = null;
        unsubscribe = null;
      };
      // cancel() (client disconnect) and abort share the same teardown,
      // including the heartbeat interval the old code leaked.
      cleanupFn = cleanup;

      send("connected", { status: "connected", employeeId, time: new Date().toISOString() });

      // Fast path: same-worker publish, zero latency.
      unsubscribe = MobilePushService.subscribeSse(employeeId, (event) => {
        const id = (event.data as any)?.id;
        send(event.type, event.data, id ? `${event.type}:${id}` : undefined);
      });

      // Shared path: DB poll catches publishes from every other worker.
      const poll = async () => {
        if (closed) return;
        try {
          if (isDispatcherFeed) {
            const rows = await prisma.mobileAppRequest.findMany({
              where: { respondedAt: { gt: cursor } },
              orderBy: { respondedAt: "asc" },
              take: 50,
              select: {
                id: true,
                recipientId: true,
                actionStatus: true,
                actionResponseJson: true,
                respondedAt: true,
              },
            });
            for (const row of rows) {
              if (row.respondedAt && row.respondedAt > cursor) cursor = row.respondedAt;
              send(
                "REQUEST_RESPONDED",
                {
                  requestId: row.id,
                  employeeId: row.recipientId,
                  actionStatus: row.actionStatus,
                  responseDetails: row.actionResponseJson
                    ? JSON.parse(row.actionResponseJson)
                    : null,
                },
                `REQUEST_RESPONDED:${row.id}`
              );
            }
          } else {
            const rows = await prisma.mobileAppRequest.findMany({
              where: { recipientId: employeeId, createdAt: { gt: cursor } },
              orderBy: { createdAt: "asc" },
              take: 50,
              select: {
                id: true,
                title: true,
                body: true,
                type: true,
                priority: true,
                actionRequired: true,
                payloadJson: true,
                createdAt: true,
              },
            });
            for (const row of rows) {
              if (row.createdAt > cursor) cursor = row.createdAt;
              send(
                "NEW_APP_REQUEST",
                {
                  id: row.id,
                  title: row.title,
                  body: row.body,
                  type: row.type,
                  priority: row.priority,
                  actionRequired: row.actionRequired,
                  payload: row.payloadJson ? JSON.parse(row.payloadJson) : {},
                  createdAt: row.createdAt,
                },
                `NEW_APP_REQUEST:${row.id}`
              );
            }
          }
        } catch (err) {
          // A DB blink must not kill the stream; next poll retries.
          console.warn("[mobile/stream] DB poll failed:", (err as Error)?.message);
        }
      };
      poller = setInterval(poll, DB_POLL_MS);

      heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: ping\n\n`));
        } catch {
          cleanup();
        }
      }, HEARTBEAT_MS);

      req.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      if (cleanupFn) cleanupFn();
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      if (poller) clearInterval(poller);
      if (unsubscribe) unsubscribe();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
