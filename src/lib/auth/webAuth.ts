import { createHash, randomBytes } from "crypto";
import bcrypt from "bcryptjs";
import type { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  DEVELOPMENT_DEMO_PASSWORD,
  DEVELOPMENT_DEMO_USERS,
  demoLoginEnabled,
} from "@/lib/auth/erpRoles";
import { formatPktTime } from "@/lib/pktTime";

export const ERP_SESSION_COOKIE = "workman_erp_session";
/**
 * Sliding session: a session stays valid while it is used at least once every 30 days.
 * Each authenticated request (at most hourly) pushes the expiry forward and the middleware
 * re-issues the cookie, so active users are never signed out.
 */
export const ERP_SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const ERP_SESSION_RENEW_AFTER_MS = 60 * 60 * 1000;
/** Concurrent browser sessions kept per account (shared logins, phone + PC). Oldest beyond this are revoked. */
const ERP_MAX_SESSIONS_PER_USER = 20;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

export type AuthenticatedErpUser = {
  id: string;
  phone?: string;
  name: string;
  email: string;
  username: string;
  role: string;
  designation: string;
  department: string;
  status: string;
  avatar: string;
  badgeColor: string;
  permissionOverrides: Record<string, boolean>;
  mustChangePassword: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  isDemo: boolean;
  /** Home branch (ErpUser.branchId); null = Super Admin / central / legacy Main Branch user. */
  branchId: string | null;
  /** True only for an `admin` with no home branch (multi-branch contract). */
  isSuperAdmin: boolean;
  linkedEmployee?: {
    id: string;
    name: string;
    designation: string | null;
    department: string;
    status: string;
    active: boolean;
  } | null;
};

function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function normalizeLogin(value: unknown) {
  return String(value || "").trim().toLowerCase();
}

export function validateErpPassword(password: string) {
  if (password.length < 10) return "Password must be at least 10 characters.";
  if (!/[A-Z]/.test(password)) return "Password must contain an uppercase letter.";
  if (!/[a-z]/.test(password)) return "Password must contain a lowercase letter.";
  if (!/\d/.test(password)) return "Password must contain a number.";
  if (!/[^A-Za-z0-9]/.test(password)) return "Password must contain a special character.";
  return null;
}

export async function ensureDevelopmentDemoUsers() {
  if (!demoLoginEnabled()) {
    const existingUsers = await prisma.erpUser.count({ where: { isDemo: false } });
    const bootstrapPassword = process.env.ERP_BOOTSTRAP_ADMIN_PASSWORD || "";
    if (existingUsers === 0 && bootstrapPassword) {
      const passwordError = validateErpPassword(bootstrapPassword);
      if (passwordError) throw new Error(`ERP_BOOTSTRAP_ADMIN_PASSWORD: ${passwordError}`);
      await prisma.erpUser.create({
        data: {
          name: process.env.ERP_BOOTSTRAP_ADMIN_NAME || "System Administrator",
          username: normalizeLogin(process.env.ERP_BOOTSTRAP_ADMIN_USERNAME || "admin"),
          email: normalizeLogin(process.env.ERP_BOOTSTRAP_ADMIN_EMAIL || "admin@workmanservices.pk"),
          passwordHash: await bcrypt.hash(bootstrapPassword, 12),
          role: "admin",
          designation: "System Administrator",
          department: "Management",
          avatar: "SA",
          badgeColor: "bg-purple-600 text-white",
          mustChangePassword: true,
        },
      });
    }
    return;
  }
  const passwordHash = await bcrypt.hash(DEVELOPMENT_DEMO_PASSWORD, 12);
  await Promise.all(
    DEVELOPMENT_DEMO_USERS.map((user) =>
      prisma.erpUser.upsert({
        where: { username: user.username },
        update: { isDemo: true },
        create: {
          ...user,
          passwordHash,
          mustChangePassword: false,
          isDemo: true,
        },
      })
    )
  );
}

export function publicErpUser(user: {
  id: string;
  name: string;
  email: string;
  username: string;
  role: string;
  designation: string;
  department: string;
  status: string;
  avatar: string;
  badgeColor: string;
  permissionOverrides: unknown;
  mustChangePassword: boolean;
  createdAt: Date;
  lastLoginAt: Date | null;
  isDemo: boolean;
  phone?: string | null;
  /** Present once the multi-branch schema lands; absent on legacy rows/queries. */
  branchId?: string | null;
  employee?: {
    id: string;
    name: string;
    designation: string | null;
    department: string;
    status: string;
    active: boolean;
  } | null;
}): AuthenticatedErpUser {
  const overrides =
    user.permissionOverrides && typeof user.permissionOverrides === "object" && !Array.isArray(user.permissionOverrides)
      ? (user.permissionOverrides as Record<string, boolean>)
      : {};
  const resolvedName = (user.name && user.name.trim()) || user.employee?.name || "";
  const resolvedDesignation = user.designation || user.employee?.designation || "";
  const resolvedDepartment = user.department || user.employee?.department || "";
  const autoAvatar = resolvedName
    ? resolvedName.split(/\s+/).map((n) => n[0]).join("").slice(0, 2).toUpperCase()
    : user.username.slice(0, 2).toUpperCase();

  return {
    id: user.id,
    name: resolvedName,
    email: user.email,
    username: user.username,
    role: user.role,
    designation: resolvedDesignation,
    department: resolvedDepartment,
    status: user.status,
    avatar: user.avatar && user.avatar !== "ERP" ? user.avatar : autoAvatar,
    badgeColor: user.badgeColor,
    permissionOverrides: overrides,
    mustChangePassword: user.mustChangePassword,
    createdAt: user.createdAt.toISOString(),
    lastLoginAt: user.lastLoginAt?.toISOString() || null,
    isDemo: user.isDemo,
    phone: user.phone || "",
    // Home branch comes from ErpUser.branchId only. The linked Employee's
    // branch is deliberately NOT a fallback: a central user (branchId null)
    // linked to a branch employee must not become branch-locked, and a
    // branch user must be assigned on the ErpUser record itself.
    branchId: typeof user.branchId === "string" && user.branchId ? user.branchId : null,
    isSuperAdmin:
      (user.role || "").toLowerCase() === "admin" &&
      !(typeof user.branchId === "string" && user.branchId),
    linkedEmployee: user.employee
      ? {
          id: user.employee.id,
          name: user.employee.name,
          designation: user.employee.designation,
          department: user.employee.department,
          status: user.employee.status,
          active: user.employee.active,
        }
      : null,
  };
}

export async function createErpSession(
  userId: string,
  meta: { ipAddress?: string; userAgent?: string; deviceLabel?: string }
) {
  const token = randomBytes(48).toString("base64url");
  const expiresAt = new Date(Date.now() + ERP_SESSION_MAX_AGE_SECONDS * 1000);

  // Several devices may stay signed in at once (a new login no longer signs out the others,
  // which logged people out whenever a shared account was used elsewhere). Only expired
  // sessions and the oldest beyond ERP_MAX_SESSIONS_PER_USER are revoked.
  const keep = await prisma.erpSession.findMany({
    where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    take: ERP_MAX_SESSIONS_PER_USER - 1,
    select: { id: true },
  });
  await prisma.$transaction([
    prisma.erpSession.updateMany({
      where: { userId, revokedAt: null, id: { notIn: keep.map((s) => s.id) } },
      data: { revokedAt: new Date() },
    }),
    prisma.erpSession.create({
      data: {
        userId,
        tokenHash: tokenHash(token),
        expiresAt,
        ipAddress: meta.ipAddress?.slice(0, 120),
        userAgent: meta.userAgent?.slice(0, 500),
        deviceLabel: meta.deviceLabel?.slice(0, 120),
      },
    }),
  ]);

  return { token, expiresAt };
}

/**
 * Should the session cookie carry the `Secure` flag?
 * Browsers silently DROP a Secure cookie set over plain http, so login "succeeds" but the
 * next request has no session and bounces back to /login. Follow the real request protocol:
 *  - COOKIE_SECURE=true|false env overrides everything;
 *  - otherwise Secure only when the request arrived over https (direct, or via a proxy that
 *    sends X-Forwarded-Proto: https, e.g. nginx `proxy_set_header X-Forwarded-Proto $scheme;`).
 * When the site moves to HTTPS the flag turns on automatically.
 */
export function shouldUseSecureCookie(request?: Pick<NextRequest, "headers" | "nextUrl"> | null) {
  const override = (process.env.COOKIE_SECURE || "").trim().toLowerCase();
  if (override === "true" || override === "1") return true;
  if (override === "false" || override === "0") return false;
  if (!request) return process.env.NODE_ENV === "production";
  const forwardedProto = (request.headers.get("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
  if (forwardedProto) return forwardedProto === "https";
  return request.nextUrl?.protocol === "https:";
}

export function setErpSessionCookie(response: NextResponse, token: string, request?: NextRequest) {
  response.cookies.set(ERP_SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: shouldUseSecureCookie(request),
    path: "/",
    maxAge: ERP_SESSION_MAX_AGE_SECONDS,
  });
}

export function clearErpSessionCookie(response: NextResponse, request?: NextRequest) {
  response.cookies.set(ERP_SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: shouldUseSecureCookie(request),
    path: "/",
    maxAge: 0,
  });
}

// In-flight coalescing (scaling fix 2026-12-14): a single page load fires
// many parallel API calls with the same session cookie, and middleware
// previously ran the full session+user+employee DB lookup for every one.
// Concurrent lookups for the same token now share one query. This is NOT
// a TTL cache: the entry is dropped the moment the query settles, so
// revocation / suspension / permission-override changes still apply on
// the very next request — the only sharing window is requests already
// in flight at the same instant, which would have read the same row.
const inFlightSessionChecks = new Map<
  string,
  ReturnType<typeof loadErpSession>
>();

export async function authenticateErpRequest(request: NextRequest) {
  const token = request.cookies.get(ERP_SESSION_COOKIE)?.value;
  if (!token) return null;
  const hash = tokenHash(token);
  const existing = inFlightSessionChecks.get(hash);
  if (existing) return existing;
  const promise = loadErpSession(token, hash);
  inFlightSessionChecks.set(hash, promise);
  try {
    return await promise;
  } finally {
    if (inFlightSessionChecks.get(hash) === promise) {
      inFlightSessionChecks.delete(hash);
    }
  }
}

/**
 * True when a Prisma error means the multi-branch column is not there yet
 * (schema/client or DB migration still rolling out). Only then may the
 * session lookup retry without branchId; every other error must propagate
 * so middleware answers its retryable 503 instead of signing people out.
 */
export function isMissingBranchColumnError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  if (!e) return false;
  if (e.code === "P2022" || e.code === "P2021") return true;
  return /branchId/.test(String(e.message || "")) &&
    /unknown|does not exist|column/i.test(String(e.message || ""));
}

async function loadErpSession(token: string, hash: string) {
  const querySession = (withBranch: boolean) =>
    prisma.erpSession.findUnique({
      where: { tokenHash: hash },
      select: {
        id: true,
        expiresAt: true,
        revokedAt: true,
        user: {
          // Only the fields publicErpUser + the checks below read; the old
          // include also loaded passwordHash and lockout bookkeeping on
          // every request.
          select: {
            id: true,
            name: true,
            email: true,
            username: true,
            role: true,
            designation: true,
            department: true,
            status: true,
            avatar: true,
            badgeColor: true,
            permissionOverrides: true,
            mustChangePassword: true,
            createdAt: true,
            lastLoginAt: true,
            isDemo: true,
            phone: true,
            // Home branch for the signed actor headers. Cast: compiles
            // before and after the multi-branch schema lands; the retry
            // below covers a DB where the column does not exist yet
            // (deploys run no migrations, so code can arrive first).
            ...(withBranch ? ({ branchId: true } as Record<string, boolean>) : {}),
            employee: {
              select: {
                id: true,
                name: true,
                designation: true,
                department: true,
                status: true,
                active: true,
              },
            },
          },
        },
      },
    } as any);
  let session: any;
  try {
    session = await querySession(true);
  } catch (err) {
    if (!isMissingBranchColumnError(err)) throw err;
    // Pre-migration database: everyone reads as branchId=null (legacy Main
    // Branch; admin = Super Admin), exactly the pre-multi-branch behaviour.
    session = await querySession(false);
  }
  // expiresAt is non-nullable in the Prisma schema, but the production table
  // was created by hand (deploys run no migrations): a NULL there would make
  // .getTime() throw on EVERY request for that session, surfacing as the
  // middleware's 503 SESSION_CHECK_UNAVAILABLE loop instead of a clean
  // re-login. Treat a missing expiry as expired (return null → 401/redirect).
  if (
    !session ||
    session.revokedAt ||
    !session.expiresAt ||
    session.expiresAt.getTime() <= Date.now() ||
    session.user.status !== "active"
  ) {
    return null;
  }
  // Sliding renewal (throttled): extend the expiry and tell the middleware to refresh the cookie.
  let renewedToken: string | null = null;
  const renewBefore = Date.now() + ERP_SESSION_MAX_AGE_SECONDS * 1000 - ERP_SESSION_RENEW_AFTER_MS;
  if (session.expiresAt.getTime() < renewBefore) {
    const expiresAt = new Date(Date.now() + ERP_SESSION_MAX_AGE_SECONDS * 1000);
    await prisma.erpSession.update({ where: { id: session.id }, data: { expiresAt } }).catch(() => null);
    renewedToken = token;
  }
  return { session, user: publicErpUser(session.user), renewedToken };
}

export async function revokeCurrentErpSession(request: NextRequest) {
  const token = request.cookies.get(ERP_SESSION_COOKIE)?.value;
  if (!token) return;
  await prisma.erpSession.updateMany({
    where: { tokenHash: tokenHash(token), revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function verifyErpLogin(login: string, password: string) {
  const normalized = normalizeLogin(login);
  await ensureDevelopmentDemoUsers();
  const user = await prisma.erpUser.findFirst({
    where: {
      OR: [
        { username: { equals: normalized, mode: "insensitive" } },
        { email: { equals: normalized, mode: "insensitive" } },
      ],
    },
  });

  if (!user) {
    await bcrypt.compare(password || "", "$2b$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalid");
    return { error: "Invalid username/email or password.", status: 401 as const };
  }
  if (user.isDemo && !demoLoginEnabled()) {
    return { error: "Invalid username/email or password.", status: 401 as const };
  }
  if (user.status !== "active") return { error: "This account is suspended. Contact an administrator.", status: 403 as const };
  if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
    return { error: `Too many attempts. Try again after ${formatPktTime(user.lockedUntil)}.`, status: 423 as const };
  }

  const valid = await bcrypt.compare(password || "", user.passwordHash);
  if (!valid) {
    const attempts = user.failedLoginAttempts + 1;
    await prisma.erpUser.update({
      where: { id: user.id },
      data: {
        failedLoginAttempts: attempts >= MAX_FAILED_ATTEMPTS ? 0 : attempts,
        lockedUntil: attempts >= MAX_FAILED_ATTEMPTS ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null,
      },
    });
    return {
      error: attempts >= MAX_FAILED_ATTEMPTS
        ? `Account locked for ${LOCK_MINUTES} minutes after repeated failed attempts.`
        : "Invalid username/email or password.",
      status: attempts >= MAX_FAILED_ATTEMPTS ? (423 as const) : (401 as const),
    };
  }

  const updated = await prisma.erpUser.update({
    where: { id: user.id },
    data: { failedLoginAttempts: 0, lockedUntil: null, lastLoginAt: new Date() },
    include: {
      employee: {
        select: {
          id: true,
          name: true,
          designation: true,
          department: true,
          status: true,
          active: true,
        },
      },
    },
  });
  // publicErpUser stamps branchId/isSuperAdmin from the user row, so the
  // login response and every later session check agree on the home branch.
  return { user: publicErpUser(updated) };
}

export function requestIp(request: NextRequest) {
  // Prefer X-Real-IP (set by nginx / Vercel to the actual peer, not client-spoofable).
  return (request.headers.get("x-real-ip") || request.headers.get("x-forwarded-for") || "")
    .split(",")[0]
    .trim();
}
