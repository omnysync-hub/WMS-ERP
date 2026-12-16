import { NextRequest, NextResponse } from "next/server";
import { ERP_SESSION_COOKIE, authenticateErpRequest, clearErpSessionCookie, setErpSessionCookie } from "@/lib/auth/webAuth";
import { stampActorHeaders, stripActorHeaders } from "@/lib/auth/actorHeaders";
import { signedOverridesFor } from "@/lib/auth/roleStore";
import { actorHasPermission } from "@/lib/auth/erpActor";
import {
  contentLengthTooLarge,
  MAX_JOB_JSON_BYTES,
  MAX_PHOTO_UPLOAD_BYTES,
} from "@/lib/requestBody";

export const runtime = "nodejs";

// CORS (app audit 2026-12-16): no more wildcard-with-Authorization.
// Same-origin and CORS_ALLOWED_ORIGINS origins only; native apps send no
// Origin and are unaffected. See src/lib/cors.ts. withCors is bound per
// request inside middleware() below.

const PUBLIC_PATHS = ["/login", "/api/auth/login"];

function isPublic(request: NextRequest) {
  const { pathname } = request.nextUrl;
  // Only the credential exchange is public. Every other mobile endpoint must
  // pass through the signed Bearer-token/session validation below.
  if (pathname === "/api/mobile/auth" && request.method === "POST") return true;
  // Version check must work before login / on a dead session so an
  // outdated build can be told to update (app audit 2026-12-16).
  if (pathname === "/api/mobile/version" && request.method === "GET") return true;
  // Session refresh must be reachable with an AGED token (the age check
  // below would reject exactly the tokens refresh exists for). The route
  // itself verifies the HMAC signature and requires the token's sessionId
  // to still match the employee's live server-side session, so revocation
  // still wins — same trust pattern as the ZKBio exemption below.
  if (pathname === "/api/mobile/auth/refresh" && request.method === "POST") return true;
  // ZKBio punch ingest is machine-to-machine: no user session exists on
  // the client PC. The route itself enforces the shared sync token
  // (x-zkbio-sync-token), so the session check is bypassed for it alone.
  if (pathname === "/api/integrations/zkbio/punches" && request.method === "POST") return true;
  return PUBLIC_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const { applyCors, corsHeadersFor } = await import("@/lib/cors");
  const withCors = <T extends NextResponse>(response: T): T => applyCors(response, request);

  // Clean JSON 413 for oversized job/photo bodies on every host (Jobs QA
  // 2026-12-14): the public edge used to 413 while a direct Next.js hit
  // returned 500 HTML. Declared-length check only — routes re-check the
  // actual bytes, so chunked bodies are covered there.
  if (request.method === "POST" || request.method === "PATCH" || request.method === "PUT") {
    const cap = pathname.startsWith("/api/mobile/photos")
      ? MAX_PHOTO_UPLOAD_BYTES
      : pathname.startsWith("/api/jobs")
        ? MAX_JOB_JSON_BYTES
        : null;
    if (cap) {
      const tooLarge = contentLengthTooLarge(request, cap);
      if (tooLarge) return withCors(tooLarge);
    }
  }

  // 1. Handle CORS Preflight across all API routes (workshop apps, mobile apps, web)
  if (pathname.startsWith("/api/") && request.method === "OPTIONS") {
    return new NextResponse(null, {
      status: 204,
      headers: corsHeadersFor(request),
    });
  }

  if (isPublic(request) && pathname !== "/login") {
    // Never forward client-supplied internal actor headers, even on public routes.
    const headers = new Headers(request.headers);
    stripActorHeaders(headers);
    const res = NextResponse.next({ request: { headers } });
    if (pathname.startsWith("/api/")) withCors(res);
    return res;
  }

  const authorization = request.headers.get("authorization") || "";

  if (pathname.startsWith("/api/") && authorization.startsWith("Bearer ")) {
    // Mirror the web branch's B2 hardening: ONE bounded retry on a
    // transient failure, then a 503 carrying the SESSION_CHECK_UNAVAILABLE
    // code + Retry-After. The mobile branch previously made a single
    // attempt and returned a bare 503 with no code — the app could not
    // distinguish "server busy, retry" from a dead session and logged
    // technicians out on a database blink.
    const attemptMobileAuth = async () => {
      const { resolveCaller } = await import("@/lib/auth/mobileAuth");
      const caller = await resolveCaller(request);
      if (!caller) return null;
      const headers = new Headers(request.headers);
      const mobileRole = String(caller.role || "technician").toLowerCase();
      stampActorHeaders(headers, {
        id: caller.id,
        role: mobileRole,
        name: caller.name || "Mobile user",
        // Role edits made in Settings > Users & Roles apply to mobile callers too.
        overrides: await signedOverridesFor(mobileRole, {}),
      });
      return headers;
    };
    try {
      let headers: Headers | null;
      try {
        headers = await attemptMobileAuth();
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
        headers = await attemptMobileAuth();
      }
      if (!headers) {
        return withCors(
          NextResponse.json({ error: "Invalid or expired mobile session." }, { status: 401 })
        );
      }
      // Min-version gate (app audit 2026-12-16): refuse builds below the
      // admin-set minimum. Only when the app identifies its version —
      // older builds that send no x-app-version cannot be told apart and
      // keep working until they update. The version endpoint itself is
      // public above, so a refused build can still learn where to update.
      const appVersion = request.headers.get("x-app-version");
      if (appVersion && pathname !== "/api/mobile/version") {
        try {
          const { getMobileVersionPolicy, isBelowMinVersion } = await import(
            "@/lib/mobileVersion"
          );
          const policy = await getMobileVersionPolicy();
          if (isBelowMinVersion(appVersion, policy)) {
            return withCors(
              NextResponse.json(
                {
                  error:
                    "This version of the app is no longer supported. Please update to continue.",
                  code: "APP_UPDATE_REQUIRED",
                  minVersion: policy.minVersion,
                  latestVersion: policy.latestVersion,
                  updateUrl: policy.updateUrl,
                },
                { status: 426 }
              )
            );
          }
        } catch {
          // Policy unreadable: never lock the fleet out on a settings read.
        }
      }
      const res = NextResponse.next({ request: { headers } });
      withCors(res);
      return res;
    } catch (err) {
      console.error("[middleware] mobile session check unavailable:", (err as Error)?.message);
      return withCors(
        NextResponse.json(
          { error: "The server is busy for a moment. Please retry.", code: "SESSION_CHECK_UNAVAILABLE" },
          { status: 503, headers: { "Retry-After": "3", "Cache-Control": "no-store" } }
        )
      );
    }
  }

  // Only clear the session cookie when this request actually carried one. A request sent without a
  // cookie (e.g. a background call the login page fired just before sign-in finished) must not
  // wipe the fresh cookie the login response has just set in the browser.
  const hadSessionCookie = Boolean(request.cookies.get(ERP_SESSION_COOKIE)?.value);

  let auth = null;
  // ONE bounded retry (2026-12-01, B2): a single transient DB/pool blip
  // (pool timeout, an app instance restarting) used to fail the user's click
  // outright with the 503 below — e.g. HR's "Reset Face Registration" on the
  // employee page. Retry the session check once after ~250ms and capture the
  // second failure for the 503 handler; semantics are unchanged if it throws
  // again: still 503 (never 401), and the session cookie is never cleared.
  let sessionCheckError: unknown = null;
  try {
    auth = await authenticateErpRequest(request);
  } catch (firstErr) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    try {
      auth = await authenticateErpRequest(request);
    } catch (secondErr) {
      sessionCheckError = secondErr ?? firstErr;
    }
  }
  if (sessionCheckError) {
    const err = sessionCheckError;
    // The session could not be CHECKED (database restarting, deploy in progress…). That is not
    // "signed out": never clear the cookie or redirect to /login; ask the client to retry.
    console.error("[middleware] session check unavailable:", (err as Error)?.message);
    if (pathname.startsWith("/api/")) {
      return withCors(
        NextResponse.json(
          { error: "The server is busy for a moment. Please retry.", code: "SESSION_CHECK_UNAVAILABLE" },
          { status: 503, headers: { "Retry-After": "3", "Cache-Control": "no-store" } }
        )
      );
    }
    return new NextResponse(
      '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="4"><title>Workman ERP</title><body style="font-family:system-ui;text-align:center;padding-top:15vh;color:#3f3f46"><h2>Updating…</h2><p>The ERP is restarting for a moment. This page will reload by itself.</p></body>',
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Retry-After": "4", "Cache-Control": "no-store" } }
    );
  }

  if (!auth) {
    if (pathname === "/login") {
      const headers = new Headers(request.headers);
      stripActorHeaders(headers);
      return NextResponse.next({ request: { headers } });
    }
    if (pathname.startsWith("/api/")) {
      const response = withCors(
        NextResponse.json({ error: "Your session has ended. Please sign in again.", code: "UNAUTHENTICATED" }, { status: 401 })
      );
      if (hadSessionCookie) clearErpSessionCookie(response, request);
      return response;
    }
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", `${pathname}${request.nextUrl.search}`);
    const response = NextResponse.redirect(loginUrl);
    if (hadSessionCookie) clearErpSessionCookie(response, request);
    return response;
  }

  const getRoleLandingPath = (role: string) => {
    const r = (role || "").toLowerCase();
    if (r === "admin") return "/dashboards";
    if (r === "hr") return "/hrm";
    if (r === "storekeeper") return "/inventory";
    return "/jobs";
  };

  if (pathname === "/login") {
    const landing = getRoleLandingPath(auth.user.role);
    return NextResponse.redirect(new URL(auth.user.mustChangePassword ? "/change-password" : landing, request.url));
  }

  if (pathname === "/") {
    const landing = getRoleLandingPath(auth.user.role);
    return NextResponse.redirect(new URL(landing, request.url));
  }

  const passwordChangeAllowed =
    pathname === "/change-password" ||
    pathname === "/api/auth/change-password" ||
    pathname === "/api/auth/logout" ||
    pathname === "/api/auth/session";
  if (auth.user.mustChangePassword && !passwordChangeAllowed) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "Change your temporary password before continuing.", code: "PASSWORD_CHANGE_REQUIRED" }, { status: 403 });
    }
    return NextResponse.redirect(new URL("/change-password", request.url));
  }

  // Effective permissions = role (built-in defaults + saved role edits) + this user's overrides.
  // Read fresh on every request, so role/override changes apply without signing in again.
  const effectiveOverrides = await signedOverridesFor(auth.user.role, auth.user.permissionOverrides);
  const can = (key: string) => actorHasPermission({ role: auth.user.role, overrides: effectiveOverrides }, key);

  if (
    pathname.startsWith("/settings/users-roles") &&
    !(can("settings.manage_users") || can("settings.manage_roles"))
  ) {
    const deniedUrl = new URL(getRoleLandingPath(auth.user.role), request.url);
    deniedUrl.searchParams.set("access", "denied");
    return NextResponse.redirect(deniedUrl);
  }

  // Dashboards are strictly restricted to Admin role
  if ((pathname === "/dashboards" || pathname.startsWith("/dashboards/")) && auth.user.role !== "admin") {
    const deniedUrl = new URL(getRoleLandingPath(auth.user.role), request.url);
    deniedUrl.searchParams.set("access", "denied");
    return NextResponse.redirect(deniedUrl);
  }

  if (pathname.startsWith("/api/dashboards") && auth.user.role !== "admin") {
    return NextResponse.json(
      { error: "Forbidden: Dashboards are restricted strictly to Administrators.", code: "FORBIDDEN" },
      { status: 403 }
    );
  }

  const headers = new Headers(request.headers);
  try {
    stampActorHeaders(headers, {
      id: auth.user.id,
      role: auth.user.role,
      name: auth.user.name,
      overrides: effectiveOverrides,
    });
  } catch (err) {
    // Missing MOBILE_AUTH_SECRET / ERP_HEADER_SECRET: fail loudly instead of a blank 500.
    console.error("[middleware] Cannot sign actor headers:", err);
    const message =
      "Server misconfiguration: set MOBILE_AUTH_SECRET (or ERP_HEADER_SECRET) in the server environment and restart.";
    if (pathname.startsWith("/api/")) {
      return withCors(
        NextResponse.json({ error: message, code: "SERVER_MISCONFIGURED" }, { status: 500 })
      );
    }
    return new NextResponse(message, { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const response = NextResponse.next({ request: { headers } });
  if (auth.renewedToken) setErpSessionCookie(response, auth.renewedToken, request);
  if (pathname.startsWith("/api/")) withCors(response);
  return response;
}

export const config = {
  // API routes are ALWAYS matched (even "/api/x/abc.png"), so handlers never run without
  // middleware stripping and re-signing the internal actor headers.
  matcher: [
    "/api/:path*",
    "/((?!api/|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
