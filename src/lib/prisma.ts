import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

/**
 * Pool sizing (scaling fix 2026-12-14, load test: 89-95 of Postgres's 100
 * connections held mostly idle).
 *
 * Production DATABASE_URL carried connection_limit=25. Next.js loads this
 * module in more than one bundle context per PM2 worker (middleware +
 * route handlers), so the effective ceiling was workers x contexts x 25 —
 * at 2 workers that already saturates max_connections=100, and raising
 * PM2 to 4 workers without a cap would start failing requests with pool /
 * "too many clients" errors.
 *
 * Cap each client at 10 connections (pool_timeout 10s: fail fast into the
 * middleware's bounded retry instead of queueing silently). Worst case
 * 4 workers x 2 contexts x 10 = 80 < 100, leaving headroom for the ZLink
 * sync, admin psql and Postgres's 3 reserved superuser connections.
 * Override without a code change via PRISMA_CONNECTION_LIMIT /
 * PRISMA_POOL_TIMEOUT if a future PgBouncer / max_connections change
 * alters the math. Only the two pool params are rewritten; credentials
 * and every other DATABASE_URL parameter pass through untouched.
 */
function pooledDatabaseUrl(): string | undefined {
  const raw = process.env.DATABASE_URL;
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    url.searchParams.set(
      "connection_limit",
      process.env.PRISMA_CONNECTION_LIMIT || "10"
    );
    url.searchParams.set("pool_timeout", process.env.PRISMA_POOL_TIMEOUT || "10");
    return url.toString();
  } catch {
    // Unparseable URL: let Prisma surface its own configuration error
    // against the original value rather than masking it here.
    return undefined;
  }
}

const pooledUrl = pooledDatabaseUrl();

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    ...(pooledUrl ? { datasources: { db: { url: pooledUrl } } } : {}),
  });

// Cache on globalThis in production too: module re-evaluation (separate
// Next.js bundle copies of this file inside one worker) must reuse the
// same client/pool instead of opening a second one. Previously this was
// dev-only, which multiplied pools per worker.
globalForPrisma.prisma = prisma;

export * from "@prisma/client";
