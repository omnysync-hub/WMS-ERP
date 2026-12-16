import { NextRequest, NextResponse } from "next/server";
import { authenticateErpRequest } from "@/lib/auth/webAuth";
import { effectivePermissionMap, signedOverridesFor } from "@/lib/auth/roleStore";
import { AuditService } from "@/lib/services/AuditService";
import { resolveCaller } from "@/lib/auth/mobileAuth";

export type UserAdminContext = {
  auth: NonNullable<Awaited<ReturnType<typeof authenticateErpRequest>>>;
  isAdmin: boolean;
  /** True only for an admin with no home branch. Branch-scoped admins and
   *  branch_admins must have their user/role administration scoped to
   *  `branchId` by the calling route — this gate only checks permission. */
  isSuperAdmin: boolean;
  /** Caller's home branch; null for Super Admin / central users. */
  branchId: string | null;
  /** The caller's own effective permissions (role + overrides). */
  actorMap: Record<string, boolean>;
};

/**
 * Gate for user / role administration. Admin always passes; others need one of `keys`.
 * Uses the live DB session (not cached headers) so a revoked permission stops working at once.
 */
export async function requireUserAdmin(
  request: NextRequest,
  keys: string[]
): Promise<{ ctx: UserAdminContext; error?: undefined } | { ctx?: undefined; error: NextResponse }> {
  // Session-check infrastructure failures answer 503
  // SESSION_CHECK_UNAVAILABLE (retryable), never an unhandled 500.
  let auth, overrides;
  try {
    auth = await authenticateErpRequest(request);
    if (!auth) {
      // QA 2026-12-14 (P3): a valid MOBILE session is authenticated but
      // never authorised for user administration — 403, not 401.
      if ((request.headers.get("authorization") || "").startsWith("Bearer ")) {
        const caller = await resolveCaller(request).catch(() => null);
        if (caller) {
          return {
            error: NextResponse.json(
              { error: "User administration requires a web sign-in with the manage-users permission.", code: "PERMISSION_DENIED" },
              { status: 403 }
            ),
          };
        }
      }
      return { error: NextResponse.json({ error: "Sign in required." }, { status: 401 }) };
    }
    overrides = await signedOverridesFor(
      (auth.user.role || "").toLowerCase(),
      auth.user.permissionOverrides
    );
  } catch {
    return {
      error: NextResponse.json(
        { error: "Session check unavailable. Retry.", code: "SESSION_CHECK_UNAVAILABLE" },
        { status: 503, headers: { "Retry-After": "3" } }
      ),
    };
  }
  const role = (auth.user.role || "").toLowerCase();
  const actorMap = effectivePermissionMap({
    role,
    overrides,
    branchId: auth.user.branchId,
    isSuperAdmin: auth.user.isSuperAdmin,
  });
  const isAdmin = role === "admin";
  if (!isAdmin && !keys.some((k) => actorMap[k])) {
    return {
      error: NextResponse.json(
        { error: `You need the '${keys.join("' or '")}' permission for this.`, code: "PERMISSION_DENIED" },
        { status: 403 }
      ),
    };
  }
  return {
    ctx: { auth, isAdmin, isSuperAdmin: auth.user.isSuperAdmin, branchId: auth.user.branchId, actorMap },
  };
}

export async function logAdminChange(ctx: UserAdminContext, action: string, target: string, metadata?: unknown) {
  await AuditService.logActivity({
    actorId: ctx.auth.user.id,
    actorName: ctx.auth.user.name || ctx.auth.user.username,
    actorRole: ctx.auth.user.role,
    category: "DATA_MUTATION",
    action,
    target,
    metadata,
  });
}
