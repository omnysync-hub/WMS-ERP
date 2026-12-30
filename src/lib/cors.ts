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

export function allowedOrigins(): string[] {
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

/**
 * CSRF defence-in-depth (pass5-08 L-6): a cookie-authenticated mutation
 * carrying a foreign Origin is refused. Browsers always send Origin on
 * cross-site POST/PUT/PATCH/DELETE (and SameSite=Lax already withholds
 * the cookie there); this closes the same-site-subdomain / future
 * cookie-policy gap. Requests with NO Origin (native apps, curl,
 * server-to-server) and Bearer-token calls are not cookie CSRF and pass.
 * Same-origin is judged by the Host header so the check works behind
 * the nginx proxy (nextUrl.origin is the internal upstream there).
 * Returns true when the request must be refused.
 */
export function isForeignOriginMutation(request: {
  method: string;
  headers: { get(name: string): string | null };
}): boolean {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return false;
  const origin = request.headers.get("origin");
  if (!origin) {
    // No Origin but the browser says cross-site: refuse (fetch metadata).
    return request.headers.get("sec-fetch-site") === "cross-site";
  }
  if (allowedOrigins().includes(origin)) return false;
  let originHost = "";
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return true; // unparseable Origin on a mutation
  }
  const host = (request.headers.get("host") || "").toLowerCase();
  return !host || originHost !== host;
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
