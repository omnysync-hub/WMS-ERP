import crypto from "crypto";

/**
 * Internal actor headers stamped by middleware after it has verified the caller
 * (ERP DB session cookie or signed mobile Bearer token).
 *
 * Route handlers must never trust these headers on their own: they are only valid when the
 * HMAC in `x-workman-actor-sig` matches, which only the middleware (holding the server secret)
 * can produce. Middleware also strips any copy of these headers sent by the client.
 *
 * Multi-branch (2026-12-15): the signed payload (v2) also carries the actor's
 * home `branchId` (null = no home branch: Super Admin / central user / legacy)
 * and `isSuperAdmin`. Both are inside the HMAC, so a client cannot forge a
 * branch or super-admin flag. NOTE: `x-branch-id` (the branch a Super Admin
 * asks to work in) is deliberately NOT an internal header — it is a client
 * selection that branchContext must validate against this signed actor.
 */
export const INTERNAL_ACTOR_HEADERS = [
  "x-workman-authenticated",
  "x-workman-actor-sig",
  "x-actor-role",
  "x-actor-name",
  "x-actor-overrides",
  "x-actor-branch-id",
  "x-actor-super-admin",
  "x-user-id",
  "x-user-role",
  "x-user-name",
  "x-employee-id",
] as const;

export type SignedActor = {
  id: string;
  role: string;
  name: string;
  overrides?: Record<string, boolean>;
  /** Home branch id, or null when the user has no home branch. */
  branchId: string | null;
  /** True only for an `admin` with no home branch (see erpActor.isSuperAdminActor). */
  isSuperAdmin: boolean;
};

function headerSecret(): string {
  const secret = process.env.ERP_HEADER_SECRET || process.env.MOBILE_AUTH_SECRET || process.env.AUTH_SECRET;
  if (!secret || !secret.trim()) {
    throw new Error("ERP_HEADER_SECRET / MOBILE_AUTH_SECRET is not configured; cannot sign actor headers.");
  }
  return secret.trim();
}

function encodeOverrides(overrides?: Record<string, boolean>): string {
  const clean: Record<string, boolean> = {};
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    for (const [k, v] of Object.entries(overrides)) if (typeof v === "boolean") clean[k] = v;
  }
  return Buffer.from(JSON.stringify(clean), "utf8").toString("base64url");
}

/**
 * Branch ids are database ids. Anything else (separators, whitespace, control
 * characters, absurd length) is treated as "no home branch" rather than being
 * signed into a header, so the payload fields can never be made ambiguous.
 */
export function sanitizeBranchId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!v || v.length > 128 || /[\s|]/.test(v)) return null;
  return v;
}

function payloadV1(id: string, role: string, name: string, overridesB64: string) {
  return `v1|${id}|${role}|${Buffer.from(name, "utf8").toString("base64url")}|${overridesB64}`;
}

function payloadV2(
  id: string,
  role: string,
  name: string,
  overridesB64: string,
  branchId: string | null,
  isSuperAdmin: boolean
) {
  return `v2|${id}|${role}|${Buffer.from(name, "utf8").toString("base64url")}|${overridesB64}|${branchId || ""}|${isSuperAdmin ? "1" : "0"}`;
}

function sign(data: string) {
  return crypto.createHmac("sha256", headerSecret()).update(data).digest("hex");
}

function signatureMatches(sig: string, data: string): boolean {
  let expected: string;
  try {
    expected = sign(data);
  } catch {
    return false;
  }
  const a = Buffer.from(sig, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Remove every internal actor header (call before forwarding any request). */
export function stripActorHeaders(headers: Headers) {
  for (const h of INTERNAL_ACTOR_HEADERS) headers.delete(h);
}

/** Stamp verified actor headers + HMAC. Header values must be ASCII-safe, so name is URI-encoded. */
export function stampActorHeaders(
  headers: Headers,
  actor: {
    id: string;
    role: string;
    name: string;
    overrides?: Record<string, boolean>;
    branchId?: string | null;
    isSuperAdmin?: boolean;
  }
) {
  stripActorHeaders(headers);
  const role = String(actor.role || "").toLowerCase();
  const name = actor.name || "ERP User";
  const overridesB64 = encodeOverrides(actor.overrides);
  const branchId = sanitizeBranchId(actor.branchId);
  // A super admin by definition is an admin with no home branch; never sign
  // a contradictory combination even if a caller passes it.
  const isSuperAdmin = actor.isSuperAdmin === true && !branchId && role === "admin";
  headers.set("x-workman-authenticated", "1");
  headers.set("x-actor-role", role);
  headers.set("x-actor-name", encodeURIComponent(name));
  headers.set("x-user-id", actor.id);
  headers.set("x-actor-overrides", overridesB64);
  if (branchId) headers.set("x-actor-branch-id", branchId);
  headers.set("x-actor-super-admin", isSuperAdmin ? "1" : "0");
  headers.set(
    "x-workman-actor-sig",
    sign(payloadV2(actor.id, role, name, overridesB64, branchId, isSuperAdmin))
  );
}

/** Returns the verified actor, or null when headers are missing or the signature is wrong. */
export function readSignedActor(headers: Headers): SignedActor | null {
  if (headers.get("x-workman-authenticated") !== "1") return null;
  const sig = headers.get("x-workman-actor-sig") || "";
  const id = headers.get("x-user-id") || "";
  const role = (headers.get("x-actor-role") || "").toLowerCase();
  const rawName = headers.get("x-actor-name") || "";
  const overridesB64 = headers.get("x-actor-overrides") || "";
  if (!sig || !id || !role) return null;
  let name = rawName;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    return null;
  }
  const branchId = sanitizeBranchId(headers.get("x-actor-branch-id"));
  const isSuperAdmin = headers.get("x-actor-super-admin") === "1" && !branchId && role === "admin";
  if (!signatureMatches(sig, payloadV2(id, role, name, overridesB64, branchId, isSuperAdmin))) {
    // Rolling-deploy tolerance: headers stamped by a pre-multi-branch
    // instance (v1 payload, no branch fields) still verify, with the legacy
    // meaning branchId=null and admin = super admin. A v2 stamp can never
    // verify as v1, so this cannot be used to strip branch scoping: the
    // client cannot produce either signature.
    if (branchId || headers.get("x-actor-super-admin")) return null;
    if (!signatureMatches(sig, payloadV1(id, role, name, overridesB64))) return null;
    return { id, role, name, overrides: parseOverrides(overridesB64), branchId: null, isSuperAdmin: role === "admin" };
  }
  return { id, role, name, overrides: parseOverrides(overridesB64), branchId, isSuperAdmin };
}

function parseOverrides(overridesB64: string): Record<string, boolean> {
  try {
    const parsed = JSON.parse(Buffer.from(overridesB64, "base64url").toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // fall through
  }
  return {};
}
