import crypto from "crypto";
import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { readSignedActor } from "@/lib/auth/actorHeaders";
import { isMissingBranchColumnError } from "@/lib/auth/webAuth";

/**
 * Maximum failed attempts before brute-force account lockout.
 */
export const MOBILE_LOGIN_LOCKOUT_THRESHOLD = 5;

/**
 * Lockout cooldown duration in minutes after exceeding maximum failed attempts.
 */
export const MOBILE_LOGIN_LOCKOUT_MINUTES = 15;

/**
 * Minimum required characters for a mobile login password.
 */
export const MIN_PASSWORD_LENGTH = 8;

/**
 * Validates a NEW mobile password: at least 8 characters, no leading/trailing spaces
 * (passwords are no longer trimmed, so edge spaces would be a silent trap), max 128.
 * Existing (older, shorter) passwords keep working at login; this applies when one is set/changed.
 */
export function validatePasswordStrength(password: string): { valid: boolean; error?: string } {
  if (!password || typeof password !== "string") {
    return { valid: false, error: "Password is required." };
  }
  if (password !== password.trim()) {
    return { valid: false, error: "Password cannot start or end with a space." };
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { valid: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.` };
  }
  if (password.length > 128) {
    return { valid: false, error: "Password cannot be longer than 128 characters." };
  }
  return { valid: true };
}

/**
 * Securely hashes a password using bcrypt with 10 salt rounds.
 */
export async function hashPassword(password: string): Promise<string> {
  // Hash exactly what the user typed (no trimming).
  return await bcrypt.hash(password, 10);
}

/**
 * Compares a candidate password against a stored bcrypt hash.
 */
export async function comparePassword(password: string, hash: string): Promise<boolean> {
  if (!password || !hash) return false;
  if (await bcrypt.compare(password, hash)) return true;
  // Legacy fallback: hashes created before this change were made from the TRIMMED password.
  const trimmed = password.trim();
  return trimmed !== password && trimmed.length > 0 ? bcrypt.compare(trimmed, hash) : false;
}

/**
 * Generates a suggested strong alphanumeric password (e.g. "Wms#7xK92p") for admin convenience.
 */
export function generateSuggestedPassword(): string {
  const chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let randomPart = "";
  for (let i = 0; i < 6; i++) {
    randomPart += chars.charAt(crypto.randomInt(0, chars.length));
  }
  return `Wms#${randomPart}`;
}

// Backwards-compatible aliases
export const hashPin = hashPassword;
export const comparePin = comparePassword;
export const generateTempPin = generateSuggestedPassword;

/**
 * Reads the cryptographic secret key for signing/verifying mobile session tokens.
 * Strictly requires an environment variable; throws a fatal error if missing.
 * No hardcoded default string fallback.
 */
export function getMobileAuthSecret(): string {
  const secret = process.env.MOBILE_AUTH_SECRET || process.env.AUTH_SECRET;
  if (!secret || secret.trim().length === 0) {
    throw new Error(
      "FATAL SECURITY CONFIGURATION ERROR: MOBILE_AUTH_SECRET environment variable is missing. The server cannot safely sign or verify tokens without a configured secret."
    );
  }
  return secret.trim();
}

/**
 * Roles permitted to perform administrative operations across employees.
 */
export const ADMIN_HR_ROLES = ["admin", "hr", "management", "superadmin"];

/**
 * Expected facial embedding dimension for on-device MobileFaceNet and ArcFace ML models.
 */
export const EXPECTED_EMBEDDING_DIMENSION = 512;

/**
 * Enforced cooldown between successive biometric re-enrollments per employee to prevent rapid-fire vector churn.
 */
export const ENROLLMENT_COOLDOWN_SECONDS = 30;

export interface AuthenticatedCaller {
  id: string;
  role: string;
  name?: string;
  isAdminOrHr: boolean;
  /** App the current mobile session was opened from ("main" | "bikes" | "hvac"), when known. */
  app?: string;
  /** Home branch (Employee.branchId, or the signed web actor's); null = none/legacy Main. */
  branchId?: string | null;
  /** True only for an `admin` with no home branch. */
  isSuperAdmin?: boolean;
}

/**
 * Issues a cryptographically signed mobile session token using HMAC-SHA256.
 * Format: wms_mobile_<base64url(employeeId:timestamp:sessionId)>.<hmac_signature_hex>
 */
export function signMobileToken(
  employeeId: string,
  timestamp: number = Date.now(),
  sessionId?: string
): string {
  const secret = getMobileAuthSecret();
  const payload = Buffer.from(
    sessionId ? `${employeeId}:${timestamp}:${sessionId}` : `${employeeId}:${timestamp}`
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("hex");

  return `wms_mobile_${payload}.${signature}`;
}

/**
 * Cryptographically verifies an incoming mobile token against the HMAC secret.
 * Performs constant-time comparison to prevent side-channel timing attacks.
 *
 * @param rawToken - Full token string (e.g. "wms_mobile_<payload>.<sig>" or "Bearer wms_mobile_...")
 * @param maxAgeMs - Maximum token age in milliseconds (default: 30 days)
 * @returns Decoded employeeId and timestamp if valid; null if signature mismatch, malformed, or expired.
 */
export function verifyMobileToken(
  rawToken: string,
  maxAgeMs: number = 30 * 24 * 60 * 60 * 1000
): { employeeId: string; timestamp: number; sessionId?: string } | null {
  if (!rawToken) return null;

  let token = rawToken.trim();
  if (token.startsWith("Bearer ")) {
    token = token.slice("Bearer ".length).trim();
  }

  if (!token.startsWith("wms_mobile_")) {
    return null;
  }

  const tokenContent = token.slice("wms_mobile_".length);
  const parts = tokenContent.split(".");

  // Mandatory signature: tokens without cryptographic signature are rejected
  if (parts.length !== 2) {
    return null;
  }

  const [payload, signature] = parts;
  if (!payload || !signature) {
    return null;
  }

  const secret = getMobileAuthSecret();

  // Compute expected HMAC
  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("hex");

  try {
    const sigBuffer = Buffer.from(signature, "hex");
    const expectedBuffer = Buffer.from(expectedSignature, "hex");

    if (sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
      return null; // Tampered or forged signature
    }

    const decoded = Buffer.from(payload, "base64url").toString("utf-8");
    const [employeeId, timestampStr, sessionId] = decoded.split(":");
    if (!employeeId || !timestampStr) {
      return null;
    }

    const timestamp = parseInt(timestampStr, 10);
    if (isNaN(timestamp)) {
      return null;
    }

    // Reject expired tokens
    if (Date.now() - timestamp > maxAgeMs) {
      return null;
    }

    return { employeeId, timestamp, sessionId: sessionId || undefined };
  } catch {
    return null;
  }
}

/**
 * Shared identity resolution function for Next.js API routes.
 * 1. Checks and cryptographically validates Bearer wms_mobile_ tokens.
 * 2. Falls back to gateway-injected internal headers (x-employee-id / x-actor-role).
 * 3. Enforces database verification to ensure employee account is active and uses DB role as authoritative truth.
 */
const inFlightCallerLookups = new Map<string, Promise<any>>();

export async function resolveCaller(
  req: NextRequest,
  options?: { allowWebActor?: boolean }
): Promise<AuthenticatedCaller | null> {
  const authHeader = req.headers.get("authorization") || "";
  let callerId: string | null = null;
  let callerRole: string | null = null;
  let isMobileToken = false;
  let mobileSessionId: string | undefined;

  // 1. Mobile Bearer token with cryptographic HMAC-SHA256 signature verification
  if (authHeader.startsWith("Bearer wms_mobile_") || authHeader.startsWith("Bearer ")) {
    const verified = verifyMobileToken(authHeader);
    if (!verified) {
      return null; // Token is unsigned, forged, tampered, or expired
    }
    callerId = verified.employeeId;
    mobileSessionId = verified.sessionId;
    isMobileToken = true;
  }

  // 2. Headers are trusted only when this application's middleware has
  // authenticated the web session and stamped the request. Direct client
  // supplied identity/role headers must never become an authenticated actor.
  // Signature check: only middleware (holding the server secret) can produce these.
  const signedActor = readSignedActor(req.headers);
  if (!callerId && signedActor) {
    callerId = signedActor.id;
  }

  const headerRole = signedActor ? signedActor.role : null;
  if (headerRole) {
    callerRole = headerRole.toLowerCase();
  }

  if (!callerId) {
    return null;
  }

  // 3. Database lookup to confirm active status and resolve authoritative role.
  // In-flight coalescing (scaling fix 2026-12-14): middleware and the route
  // handler both resolve the same caller, and a phone's parallel polls hit
  // this lookup concurrently; identical in-flight lookups share one query.
  // Not a TTL cache — the entry drops on settle, so deactivation / session
  // rebinding still applies on the next request.
  const callerEmp = await loadCallerEmployee(callerId);
  async function loadCallerEmployee(id: string) {
    const existing = inFlightCallerLookups.get(id);
    if (existing) return existing;
    const query = (withBranch: boolean) =>
      prisma.employee.findUnique({
        where: { id },
        select: {
          id: true,
          name: true,
          role: true,
          active: true,
          mobileLoginActive: true,
          mobileSessionId: true,
          mobileSessionApp: true,
          // Home branch (multi-branch). Cast + fallback below: compiles
          // before/after the schema lands and survives a DB where the
          // column does not exist yet (branchId then reads as null).
          ...(withBranch ? ({ branchId: true } as Record<string, boolean>) : {}),
        },
      } as any);
    const promise = (async () => {
      try {
        return await query(true);
      } catch (err) {
        if (!isMissingBranchColumnError(err)) throw err;
        return query(false);
      }
    })();
    inFlightCallerLookups.set(id, promise);
    try {
      return await promise;
    } finally {
      if (inFlightCallerLookups.get(id) === promise) {
        inFlightCallerLookups.delete(id);
      }
    }
  }

  if (!callerEmp) {
    // Check if caller is an authorized ERP administrative persona by role
    const actorName = signedActor?.name || "Administrator";
    if (callerRole && ADMIN_HR_ROLES.includes(callerRole)) {
      return {
        id: callerId,
        role: callerRole,
        name: actorName,
        isAdminOrHr: true,
        branchId: signedActor?.branchId ?? null,
        isSuperAdmin: signedActor?.isSuperAdmin ?? false,
      };
    }
    // QA 2026-12-14 (P3): a signed-in WEB user whose ErpUser id has no
    // linked Employee row resolved to null here, so admin/HR gates
    // answered 401 ("sign in") to authenticated manager/technician/etc.
    // logins instead of 403. Callers whose next step is an isAdminOrHr /
    // self check opt in with allowWebActor: the middleware-signed web
    // actor is returned as-is (isAdminOrHr=false for non-admin/HR), and
    // the caller's authorization check produces the correct 403. Mobile
    // endpoints do not opt in and keep the strict employee resolution.
    if (options?.allowWebActor && signedActor && callerRole && callerRole !== "anonymous") {
      // A web login linked to an Employee record IS that employee for
      // self checks (e.g. own mobile-login status).
      const linked = await prisma.employee.findUnique({
        where: { erpUserId: callerId },
        select: { id: true, name: true, active: true },
      }).catch(() => null);
      if (linked?.active) {
        return {
          id: linked.id,
          role: callerRole,
          name: linked.name || actorName,
          isAdminOrHr: ADMIN_HR_ROLES.includes(callerRole),
          branchId: signedActor.branchId,
          isSuperAdmin: signedActor.isSuperAdmin,
        };
      }
      return {
        id: callerId,
        role: callerRole,
        name: actorName,
        isAdminOrHr: false,
        branchId: signedActor.branchId,
        isSuperAdmin: signedActor.isSuperAdmin,
      };
    }
    return null;
  }

  if (!callerEmp.active) {
    return null;
  }

  // If request authenticated via a mobile token, immediately reject if mobile login is deactivated
  if (isMobileToken && !callerEmp.mobileLoginActive) {
    return null;
  }

  // A bound account accepts only the token for its current device session.
  if (
    isMobileToken &&
    (callerEmp.mobileSessionId ?? undefined) !== mobileSessionId
  ) {
    return null;
  }

  // Authoritative role from database
  const authoritativeRole = (callerEmp.role || "").toLowerCase();

  const branchId =
    typeof callerEmp.branchId === "string" && callerEmp.branchId ? callerEmp.branchId : null;
  return {
    id: callerEmp.id,
    role: authoritativeRole,
    name: callerEmp.name,
    isAdminOrHr: ADMIN_HR_ROLES.includes(authoritativeRole),
    app: callerEmp.mobileSessionApp || undefined,
    branchId,
    isSuperAdmin: authoritativeRole === "admin" && !branchId,
  };
}
