/**
 * ERP actor resolution for authenticated web and mobile sessions.
 *
 * Approach (matches mobileAuth header conventions):
 * - Prefer Authorization Bearer mobile token via resolveCaller when present.
 * - Web actor headers are accepted only after middleware validates the database session and
 *   stamps x-workman-authenticated. Browser-supplied role headers are never trusted directly.
 * - Permission matrix comes from DEFAULT_ROLE_PERMISSIONS (+ legacy key aliases).
 * - UI must send the same headers on every /api/procurement call; server still enforces.
 */
import { NextRequest, NextResponse } from "next/server";
import { readSignedActor } from "@/lib/auth/actorHeaders";
import {
  DEFAULT_ROLE_PERMISSIONS,
  isSuperAdminOnlyPermissionKey,
  resolveProcurementPermissionKeys,
} from "@/lib/permissions";

export interface ErpActor {
  id: string;
  role: string;
  name: string;
  /** App the mobile session was opened from ("main" | "bikes" | "hvac"), when known. */
  app?: string;
  /** Per-user permission overrides from ErpUser.permissionOverrides (web sessions only). */
  overrides?: Record<string, boolean>;
  /**
   * Home branch (ErpUser.branchId / Employee.branchId), stamped by middleware
   * inside the signed actor headers. null/undefined = no home branch:
   * Super Admin (admin), a central user, or a pre-multi-branch legacy user
   * (treated as Main Branch by branchContext). A branch user is locked to
   * this branch server-side regardless of any client-sent branch selection.
   */
  branchId?: string | null;
  /**
   * True only for an `admin` with no home branch. Stamped by middleware;
   * see isSuperAdminActor for the legacy-actor fallback.
   */
  isSuperAdmin?: boolean;
}

const ANONYMOUS: ErpActor = {
  id: "anonymous",
  role: "anonymous",
  name: "Unauthenticated",
  overrides: {},
  branchId: null,
  isSuperAdmin: false,
};

/**
 * Actor from middleware-stamped headers. Only accepted when the HMAC signature verifies,
 * so a request that somehow skipped middleware cannot forge a role, a home
 * branch, or the super-admin flag.
 */
export function resolveErpActorFromRequest(req: NextRequest): ErpActor {
  const signed = readSignedActor(req.headers);
  if (!signed) return { ...ANONYMOUS };
  return {
    id: signed.id,
    role: signed.role || "anonymous",
    name: signed.name || "ERP User",
    overrides: signed.overrides || {},
    branchId: signed.branchId,
    isSuperAdmin: signed.isSuperAdmin,
  };
}

/**
 * Super Admin = `admin` role with no home branch (multi-branch contract).
 * Middleware always stamps isSuperAdmin explicitly, so real requests are
 * exact. The fallback (flag absent + admin + no branchId) only covers
 * hand-built legacy actors such as `{ role: "admin", overrides }` in older
 * call sites; an actor carrying a branchId is never a Super Admin, and a
 * branch_admin never is either.
 */
export function isSuperAdminActor(
  actor: Pick<ErpActor, "role" | "branchId" | "isSuperAdmin">
): boolean {
  if ((actor.role || "").toLowerCase() !== "admin") return false;
  if (actor.branchId) return false;
  if (typeof actor.isSuperAdmin === "boolean") return actor.isSuperAdmin;
  return true;
}

/** Branch Administrator: admin-level permissions, own branch only. */
export function isBranchAdminActor(actor: Pick<ErpActor, "role">): boolean {
  return (actor.role || "").toLowerCase() === "branch_admin";
}

/**
 * Role-level permission check (no actor/branch context).
 * - admin: everything (whether a given admin is a Super Admin depends on
 *   their home branch — actorHasPermission enforces that distinction).
 * - branch_admin: everything except the super-admin-only keys
 *   (branches.create / branches.switch_all / reports.consolidated).
 * - everyone else: the built-in default map; super-admin-only keys are
 *   never granted by a role map.
 */
export function roleHasPermission(role: string, permissionKey: string): boolean {
  const r = (role || "").toLowerCase();
  if (r === "admin") return true;
  if (isSuperAdminOnlyPermissionKey(permissionKey)) return false;
  if (r === "branch_admin") return true;

  const roleMap = DEFAULT_ROLE_PERMISSIONS[r] || {};
  const keys = resolveProcurementPermissionKeys(permissionKey);

  for (const key of keys) {
    if (roleMap[key] === true) return true;
  }

  // Explicit false on any resolved key means denied when none were true
  for (const key of keys) {
    if (roleMap[key] === false) return false;
  }

  return false;
}

/**
 * Role defaults + per-user overrides. An explicit override on the key (or one of its aliases)
 * wins: false revokes, true grants. Admin always passes (the last-admin guard protects lockout).
 *
 * Multi-branch rules, checked before overrides so they cannot be bypassed by
 * a role edit or a per-user override:
 * - Super-admin-only keys pass ONLY for a Super Admin (admin, no home
 *   branch). A branch-scoped admin, a branch_admin, and every other role
 *   are hard-denied even if an override grants the key.
 * - branch_admin passes every other key unless an override revokes it
 *   (Settings role edits are folded into overrides by signedOverridesFor).
 * Permission alone never grants cross-branch data access: routes must also
 * apply the branch scope (see the enforcement note at requireSuperAdmin).
 */
export function actorHasPermission(
  actor: Pick<ErpActor, "role" | "overrides" | "branchId" | "isSuperAdmin">,
  permissionKey: string
): boolean {
  const r = (actor.role || "").toLowerCase();
  if (isSuperAdminOnlyPermissionKey(permissionKey)) return isSuperAdminActor(actor);
  if (r === "admin") return true;
  const overrides = actor.overrides || {};
  const keys = resolveProcurementPermissionKeys(permissionKey);
  if (keys.some((k) => overrides[k] === false)) return false;
  if (keys.some((k) => overrides[k] === true)) return true;
  return roleHasPermission(r, permissionKey);
}

/**
 * Gate a procurement API action. Returns NextResponse 403 on deny, or null when allowed.
 */
export function requireProcurementPermission(
  req: NextRequest,
  permissionKey: string
): { actor: ErpActor; error?: undefined } | { actor: ErpActor; error: NextResponse } {
  const actor = resolveErpActorFromRequest(req);

  if (!actor.role || actor.role === "anonymous") {
    return {
      actor,
      error: NextResponse.json(
        {
          error:
            "Forbidden: missing actor role. Send x-actor-role (and optionally x-actor-name / x-user-id) on procurement API calls.",
        },
        { status: 403 }
      ),
    };
  }

  if (!actorHasPermission(actor, permissionKey)) {
    return {
      actor,
      error: NextResponse.json(
        {
          error: `Forbidden: role '${actor.role}' lacks permission '${permissionKey}'`,
          permission: permissionKey,
          role: actor.role,
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      ),
    };
  }

  return { actor };
}

/** Any of the listed permissions grants access. */
export function requireAnyProcurementPermission(
  req: NextRequest,
  permissionKeys: string[]
): { actor: ErpActor; error?: undefined } | { actor: ErpActor; error: NextResponse } {
  const actor = resolveErpActorFromRequest(req);
  if (!actor.role || actor.role === "anonymous") {
    return {
      actor,
      error: NextResponse.json(
        {
          error:
            "Forbidden: missing actor role. Send x-actor-role on procurement API calls.",
        },
        { status: 403 }
      ),
    };
  }

  const allowed = permissionKeys.some((k) => actorHasPermission(actor, k));
  if (!allowed) {
    return {
      actor,
      error: NextResponse.json(
        {
          error: `Forbidden: role '${actor.role}' lacks any of [${permissionKeys.join(", ")}]`,
          permissions: permissionKeys,
          role: actor.role,
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      ),
    };
  }

  return { actor };
}

/**
 * Generic ERP permission gate (jobs, audit, etc.). Same actor headers as procurement.
 */
export function requirePermission(
  req: NextRequest,
  permissionKey: string
): { actor: ErpActor; error?: undefined } | { actor: ErpActor; error: NextResponse } {
  const actor = resolveErpActorFromRequest(req);

  if (!actor.role || actor.role === "anonymous") {
    return {
      actor,
      error: NextResponse.json(
        {
          error:
            "Forbidden: missing actor role. Send x-actor-role (and optionally x-actor-name / x-user-id) on API calls.",
        },
        { status: 403 }
      ),
    };
  }

  if (!actorHasPermission(actor, permissionKey)) {
    return {
      actor,
      error: NextResponse.json(
        {
          error: `Forbidden: role '${actor.role}' lacks permission '${permissionKey}'`,
          permission: permissionKey,
          role: actor.role,
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      ),
    };
  }

  return { actor };
}

type GateResult =
  | { actor: ErpActor; error?: undefined }
  | { actor: ErpActor; error: NextResponse };

/**
 * Super-Admin-only gate (branch creation, switch-to-all, consolidated
 * reports). Prefer requirePermission(req, "branches.create") etc. when a
 * named key exists — actorHasPermission hard-denies those keys for
 * non-super-admins — and use this for endpoints with no single key.
 *
 * SERVER ENFORCEMENT — how every branch-scoped route must combine the
 * pieces (multi-branch contract; branchContext lives in lib/branch/):
 *
 *   const gate = requirePermission(req, "jobs.view_directory"); // 1. permission
 *   if (gate.error) return gate.error;
 *   const scope = await resolveBranchScope(req, gate.actor);    // 2. branch scope
 *   // reads/lists:  where: { ...branchWhere(scope), ... }
 *   // by-id access: assertCanAccessBranch(scope, row.branchId) before
 *   //               returning or mutating the row (404/403, never leak)
 *   // creates:      branchId: stampBranchId(scope, body.branchId)
 *
 * Rules that keep isolation real:
 * - The actor's home branch + super-admin flag come ONLY from the signed
 *   headers (resolveErpActorFromRequest / the gates above). Never read a
 *   branch or role from the request body, query, or unsigned headers.
 * - `x-branch-id` / the `wms_branch` cookie is only a Super Admin's
 *   *selection*; resolveBranchScope validates it and forces branch users
 *   (branch_admin included) to their home branch.
 * - A permission check alone is NOT branch isolation: branch_admin holds
 *   admin-level keys, so an unscoped query hands them every branch's data.
 * - Super-admin-only actions use the super keys above or this gate; do
 *   not re-implement `role === "admin"` checks (a branch-scoped admin
 *   would pass them).
 */
export function requireSuperAdmin(req: NextRequest): GateResult {
  const actor = resolveErpActorFromRequest(req);
  if (!isSuperAdminActor(actor)) {
    return {
      actor,
      error: NextResponse.json(
        {
          error: "Forbidden: this action is restricted to the Super Admin.",
          code: "SUPER_ADMIN_REQUIRED",
          role: actor.role,
        },
        { status: 403 }
      ),
    };
  }
  return { actor };
}

/**
 * Workshop SOP gates for the /api/workshops POST routes.
 * workshopAuthGate: the caller must be a resolved, signed-in actor (mobile
 * Bearer token or middleware-signed web actor). Anonymous callers are refused
 * so workshop actions are always recorded against a real person.
 */
export function workshopAuthGate(resolved: {
  actor: ErpActor;
  error?: NextResponse;
}): NextResponse | null {
  if (resolved.error) return resolved.error;
  if (!resolved.actor || !resolved.actor.role || resolved.actor.role === "anonymous") {
    return NextResponse.json(
      {
        error: "Forbidden: sign in to perform workshop actions.",
        code: "PERMISSION_DENIED",
      },
      { status: 403 }
    );
  }
  return null;
}

/** Workshop SOP role gate: 403 unless the actor's ERP role is in `allowed`. */
export function workshopRoleGate(actor: ErpActor, allowed: string[]): NextResponse | null {
  const r = (actor.role || "").toLowerCase();
  if (allowed.some((a) => a.toLowerCase() === r)) return null;
  return NextResponse.json(
    {
      error: `Forbidden: this workshop action requires role ${allowed.join(
        " or "
      )}; your role is '${actor.role}'.`,
      code: "PERMISSION_DENIED",
      role: actor.role,
    },
    { status: 403 }
  );
}

/**
 * Resolve the calling actor for jobs APIs.
 * - Mobile app: `Authorization: Bearer wms_mobile_...` is verified (HMAC) and the employee's
 *   DB role is authoritative (headers cannot escalate a mobile session).
 * - ERP web: uses the actor headers stamped by authenticated middleware.
 * Returns `{ error }` (401) when a Bearer token is present but invalid/expired/deactivated.
 */
export async function resolveJobsActor(
  req: NextRequest
): Promise<{ actor: ErpActor; viaMobileToken: boolean; error?: NextResponse }> {
  const auth = req.headers.get("authorization") || "";
  if (auth.startsWith("Bearer ")) {
    try {
      // Lazy import keeps erpActor free of prisma for pure-header callers
      const { resolveCaller } = await import("@/lib/auth/mobileAuth");
      const caller = await resolveCaller(req);
      if (!caller) {
        return {
          actor: resolveErpActorFromRequest(req),
          viaMobileToken: true,
          error: NextResponse.json(
            { error: "Unauthorized: invalid, expired or deactivated mobile session. Sign in again." },
            { status: 401 }
          ),
        };
      }
      // Middleware already verified this token and signed the role's effective overrides
      // (including role edits from Settings); reuse them when they belong to this caller.
      const signed = readSignedActor(req.headers);
      const role = (caller.role || "anonymous").toLowerCase();
      const signedMatches = Boolean(signed && signed.id === caller.id && signed.role === role);
      return {
        actor: {
          id: caller.id,
          role,
          app: caller.app,
          name: caller.name || "Mobile User",
          overrides: signedMatches ? signed!.overrides || {} : {},
          // Home branch from the employee record (resolveCaller); the
          // middleware stamp of the same caller carries the same value.
          branchId: caller.branchId ?? (signedMatches ? signed!.branchId : null),
          isSuperAdmin: caller.isSuperAdmin ?? (signedMatches ? signed!.isSuperAdmin : false),
        },
        viaMobileToken: true,
      };
    } catch (e: any) {
      return {
        actor: resolveErpActorFromRequest(req),
        viaMobileToken: true,
        error: NextResponse.json(
          // 503 (not 401): a transient DB/verify failure must not force-logout the mobile app
          { error: `Could not verify mobile session right now (${e?.message || "unknown error"}). Try again.` },
          { status: 503 }
        ),
      };
    }
  }
  return { actor: resolveErpActorFromRequest(req), viaMobileToken: false };
}

/**
 * Jobs permission gate (jobs.*, care-of, feedback, hisaab).
 * Same header contract as procurement, plus verified mobile Bearer tokens.
 * Async: callers MUST `await` it.
 */
export async function requireJobsPermission(
  req: NextRequest,
  permissionKey: string | string[]
): Promise<GateResult> {
  const resolved = await resolveJobsActor(req);
  const actor = resolved.actor;
  if (resolved.error) return { actor, error: resolved.error };

  if (!actor.role || actor.role === "anonymous") {
    return {
      actor,
      error: NextResponse.json(
        {
          error:
            "Forbidden: missing actor role. Send x-actor-role (and optionally x-actor-name / x-user-id) or a mobile Bearer token.",
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      ),
    };
  }

  const keys = Array.isArray(permissionKey) ? permissionKey : [permissionKey];
  if (!keys.some((k) => actorHasPermission(actor, k))) {
    return {
      actor,
      error: NextResponse.json(
        {
          error: `Forbidden: role '${actor.role}' lacks permission '${keys.join("' or '")}'`,
          permission: keys.length === 1 ? keys[0] : keys,
          role: actor.role,
          code: "PERMISSION_DENIED",
        },
        { status: 403 }
      ),
    };
  }

  return { actor };
}

/**
 * Office-staff gate: the permission(s) AND not a field technician. Used for directory/list
 * endpoints that expose all customers/technicians and must not be readable from the mobile app.
 */
export async function requireOfficePermission(
  req: NextRequest,
  permissionKey: string | string[]
): Promise<GateResult> {
  const gate = await requireJobsPermission(req, permissionKey);
  if (gate.error) return gate;
  if ((gate.actor.role || "").toLowerCase() === "technician") {
    return {
      actor: gate.actor,
      error: NextResponse.json(
        { error: "Forbidden: this list is not available to technicians.", code: "PERMISSION_DENIED" },
        { status: 403 }
      ),
    };
  }
  return gate;
}
