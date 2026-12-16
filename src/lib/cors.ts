/**
 * CORS policy (app audit 2026-12-16).
 *
 * Previously every API response carried `Access-Control-Allow-Origin: *`
 * with Authorization allowed, so any web page could spend a leaked mobile
 * token from a browser. The native apps do not need CORS at all, and the
 * ERP web UI is same-origin. Cross-origin browser access is now opt-in:
 * set CORS_ALLOWED_ORIGINS (comma-separated exact origins, e.g.
 * "https://erp.example.com,https://admin.example.com") for any separate
 * web frontend. Same-origin requests keep working (origin reflected),
 * requests with no Origin header (native apps, curl, server-to-server)
 * get no CORS headers and are unaffected.
 */

const ALLOWED_HEADERS =
  "Content-Type, Authorization, Idempotency-Key, x-app-version, x-app-build";
const ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";

function allowedOrigins(): string[] {
  return (process.env.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
}

/** CORS headers for this request, or {} when the origin is not allowed. */
export function corsHeadersFor(request: {
  headers: { get(name: string): string | null };
  nextUrl?: { origin: string };
  url?: string;
}): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!origin) return {};
  let selfOrigin: string | null = null;
  try {
    selfOrigin = request.nextUrl?.origin || (request.url ? new URL(request.url).origin : null);
  } catch {
    selfOrigin = null;
  }
  if (origin !== selfOrigin && !allowedOrigins().includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": ALLOWED_METHODS,
    "Access-Control-Allow-Headers": ALLOWED_HEADERS,
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

export function applyCors<T extends { headers: Headers }>(
  response: T,
  request: Parameters<typeof corsHeadersFor>[0]
): T {
  for (const [key, value] of Object.entries(corsHeadersFor(request))) {
    response.headers.set(key, value);
  }
  return response;
}
