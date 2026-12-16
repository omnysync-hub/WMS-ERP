/**
 * Branch scoping core (multi-branch build, slice 02).
 *
 * Contract: ~/workspace/audits/wms-erp/multi-branch-build-2026-12-15/CONTRACT.md
 *
 * Model recap (schema owned by slice 01, assumed here):
 * - `Branch` { id, code (unique, e.g. MAIN), name, address, phone,
 *   managerName, isMain, isActive, settings Json?, createdAt, updatedAt }
 * - `UserBranchAccess` { userId, branchId } — explicit multi-branch grants.
 * - `ErpUser.branchId` — home branch; null + role `admin` = Super Admin.
 * - Scoped rows carry `branchId String?`; null = Main Branch legacy row
 *   (pre-migration). New rows must always be stamped with a real branch id
 *   (see stampBranchId) — null is read-compatibility only.
 *
 * The Prisma delegates are accessed through the narrow structural
 * `BranchDb` type below instead of the generated client types. That keeps
 * this module compiling before the branch schema lands / `prisma generate`
 * runs, and confines every schema assumption to one place. Once the schema
 * is final the cast in getBranchDb() can be dropped.
 *
 * Rollout safety (same fail-safe philosophy as behaviourSettings): if the
 * Branch table does not exist yet (Prisma P2021), resolveBranchScope
 * returns the legacy unscoped scope (mode "all") so routes adopting branch
 * scoping keep working until the migration + MAIN seed have run. A missing
 * UserBranchAccess table simply means "no extra grants".
 */
import { prisma } from "@/lib/prisma";

export const BRANCH_HEADER = "x-branch-id";
export const BRANCH_COOKIE = "wms_branch";
/** Selection value meaning "all branches" (Super Admin only). */
export const ALL_BRANCHES = "all";

/**
 * Structural actor shape. Compatible with ErpActor once slice 03 adds
 * `branchId?` / `isSuperAdmin?` to it; also accepts a bare
 * { id, role } before that lands.
 */
export interface BranchActor {
  id: string;
  role: string;
  name?: string;
  /** Home branch (ErpUser.branchId). Null/absent for Super Admin and for
   *  legacy users not yet assigned to a branch. */
  branchId?: string | null;
  /** Authoritative when set (signed headers, slice 03). When undefined it
   *  is derived: role "admin" with no home branch = Super Admin. */
  isSuperAdmin?: boolean;
}

export interface BranchRecord {
  id: string;
  code: string;
  name: string;
  address: string | null;
  phone: string | null;
  managerName: string | null;
  isMain: boolean;
  isActive: boolean;
  settings: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface BranchScope {
  mode: "all" | "one";
  /** Selected branch id; null only in mode "all". */
  branchId: string | null;
  /** "all" for Super Admin, otherwise every branch the actor may access
   *  (home branch + UserBranchAccess grants). Note the selected branch
   *  (branchId) is what list queries filter on via branchWhere; the full
   *  allowed list is what assertCanAccessBranch checks, so a multi-grant
   *  user can open a granted branch's record / approve its transfer
   *  without switching the whole UI to it. */
  allowedBranchIds: string[] | "all";
  isSuperAdmin: boolean;
  isBranchAdmin: boolean;
  /** ErpUser.branchId as assigned; null for Super Admin / unassigned. */
  homeBranchId: string | null;
  /**
   * Extension beyond the contract fields, needed so the synchronous
   * branchWhere() can apply the main-branch null-legacy rule without a
   * DB lookup. resolveBranchScope always sets both; hand-built scopes
   * (tests) may omit them and pass { isMainBranch } to branchWhere.
   */
  isMainBranch?: boolean;
  mainBranchId?: string | null;
}

/** Minimal request shape; NextRequest satisfies it, tests can fake it. */
export interface BranchRequestLike {
  headers: { get(name: string): string | null };
  cookies?: { get(name: string): { value: string } | undefined };
}

/** 403-semantics error. API routes should map it to `status` + `code`. */
export class BranchAccessError extends Error {
  readonly status: number;
  readonly code = "BRANCH_ACCESS_DENIED";

  constructor(message: string, status = 403) {
    super(message);
    this.name = "BranchAccessError";
    this.status = status;
  }
}

export function isBranchAccessError(err: unknown): err is BranchAccessError {
  return err instanceof BranchAccessError;
}

/* ------------------------------------------------------------------ */
/* Structural DB access (see header note)                              */
/* ------------------------------------------------------------------ */

export interface BranchDb {
  branch: {
    findFirst(args?: unknown): Promise<BranchRecord | null>;
    findUnique(args: unknown): Promise<BranchRecord | null>;
    findMany(args?: unknown): Promise<BranchRecord[]>;
    create(args: unknown): Promise<BranchRecord>;
    update(args: unknown): Promise<BranchRecord>;
    count(args?: unknown): Promise<number>;
  };
  userBranchAccess: {
    findMany(args?: unknown): Promise<Array<{ userId: string; branchId: string }>>;
  };
  appSetting: {
    findUnique(args: unknown): Promise<{ key: string; value: unknown } | null>;
    upsert(args: unknown): Promise<{ key: string; value: unknown }>;
  };
  branchTransfer: {
    count(args?: unknown): Promise<number>;
  };
  erpUser: {
    count(args?: unknown): Promise<number>;
  };
  $transaction<T>(fn: (tx: BranchDb) => Promise<T>): Promise<T>;
}

/** Prisma client (or a transaction client passed by a caller) as BranchDb. */
export function getBranchDb(tx?: unknown): BranchDb {
  return (tx ?? prisma) as BranchDb;
}

/** True when the error is Prisma "table does not exist" (pre-migration). */
export function isMissingTableError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "P2021"
  );
}

/* ------------------------------------------------------------------ */
/* Actor classification                                                */
/* ------------------------------------------------------------------ */

export function isSuperAdminActor(actor: BranchActor): boolean {
  // Mirrors src/lib/auth/erpActor.ts exactly: an actor with a home branch
  // is never a Super Admin, whatever the flag says.
  if (actor.branchId) return false;
  if (typeof actor.isSuperAdmin === "boolean") return actor.isSuperAdmin;
  return (actor.role || "").toLowerCase() === "admin";
}

export function isBranchAdminActor(actor: BranchActor): boolean {
  return (actor.role || "").toLowerCase() === "branch_admin";
}

/* ------------------------------------------------------------------ */
/* Branch lookups                                                      */
/* ------------------------------------------------------------------ */

const BRANCH_ORDER = [{ isMain: "desc" }, { name: "asc" }];

let mainBranchCache: { value: BranchRecord | null; expiresAt: number } | null =
  null;
const MAIN_BRANCH_CACHE_MS = 60_000;

/** Drop the cached main branch (call after create/close/promote). */
export function clearMainBranchCache(): void {
  mainBranchCache = null;
}

/**
 * The main branch row, or null when the table is not migrated yet or MAIN
 * has not been seeded. Cached for 60s (main branch changes are rare).
 */
export async function getMainBranch(): Promise<BranchRecord | null> {
  const now = Date.now();
  if (mainBranchCache && mainBranchCache.expiresAt > now) {
    return mainBranchCache.value;
  }
  let value: BranchRecord | null;
  try {
    value = await getBranchDb().branch.findFirst({
      where: { isMain: true },
      orderBy: BRANCH_ORDER,
    });
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    value = null; // pre-migration: legacy unscoped behaviour
  }
  mainBranchCache = { value, expiresAt: now + MAIN_BRANCH_CACHE_MS };
  return value;
}

export async function getMainBranchId(): Promise<string | null> {
  return (await getMainBranch())?.id ?? null;
}

/** Branch by id, or by code (case-insensitive) as a convenience. */
export async function findBranchByIdOrCode(
  idOrCode: string
): Promise<BranchRecord | null> {
  const db = getBranchDb();
  const byId = await db.branch.findUnique({ where: { id: idOrCode } });
  if (byId) return byId;
  return db.branch.findFirst({
    where: { code: idOrCode.trim().toUpperCase() },
  });
}

/**
 * Branch ids a non-super-admin actor may access: home branch plus
 * UserBranchAccess grants. Legacy unassigned users (no home, no grants)
 * default to the main branch so existing logins keep working until HR
 * assigns them — flagged in the slice report as a client decision.
 */
async function resolveAllowedBranches(
  actor: BranchActor,
  main: BranchRecord | null
): Promise<BranchRecord[]> {
  const ids = new Set<string>();
  if (actor.branchId) ids.add(actor.branchId);
  try {
    const grants = await getBranchDb().userBranchAccess.findMany({
      where: { userId: actor.id },
      select: { branchId: true },
    });
    for (const grant of grants) ids.add(grant.branchId);
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    // Grants table not migrated yet: home branch only.
  }

  if (ids.size === 0) {
    return main && main.isActive ? [main] : [];
  }
  const branches = await getBranchDb().branch.findMany({
    where: { id: { in: [...ids] }, isActive: true },
    orderBy: BRANCH_ORDER,
  });
  return branches;
}

/**
 * Branches the actor may see in a switcher / picker. Super Admin gets all
 * branches (including inactive, so closed branches stay auditable — check
 * isActive before offering them as a create target). Everyone else gets
 * their active allowed branches, main first.
 */
export async function listBranchesForActor(
  actor: BranchActor
): Promise<BranchRecord[]> {
  try {
    if (isSuperAdminActor(actor)) {
      return await getBranchDb().branch.findMany({ orderBy: BRANCH_ORDER });
    }
    const main = await getMainBranch();
    return await resolveAllowedBranches(actor, main);
  } catch (err) {
    if (isMissingTableError(err)) return [];
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Scope resolution                                                    */
/* ------------------------------------------------------------------ */

function readSelection(req: BranchRequestLike): {
  value: string | null;
  explicit: boolean;
} {
  const header = req.headers.get(BRANCH_HEADER)?.trim();
  if (header) return { value: header, explicit: true };

  const fromCookies = req.cookies?.get(BRANCH_COOKIE)?.value?.trim();
  if (fromCookies) return { value: fromCookies, explicit: false };

  // Fallback for callers that only carry the raw Cookie header.
  const cookieHeader = req.headers.get("cookie");
  if (cookieHeader) {
    for (const part of cookieHeader.split(";")) {
      const [name, ...rest] = part.trim().split("=");
      if (name === BRANCH_COOKIE) {
        const value = decodeURIComponent(rest.join("=")).trim();
        if (value) return { value, explicit: false };
      }
    }
  }
  return { value: null, explicit: false };
}

function isAllSelection(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v === ALL_BRANCHES || v === "*";
}

/**
 * Resolve the branch scope for a request.
 *
 * Selection comes from the `x-branch-id` header, else the `wms_branch`
 * cookie; the value is a branch id (code also accepted) or "all".
 *
 * - Super Admin: may pick any branch or "all"; no selection = "all"
 *   (consolidated view; stampBranchId still defaults creates to main).
 *   An unknown explicit selection is a 400.
 * - Branch user / branch_admin: forced to an allowed branch. An explicit
 *   header asking for a branch outside their grants (or "all") throws
 *   BranchAccessError 403 — that is a tamper signal, not a preference.
 *   A stale cookie (grant revoked, branch closed) silently falls back to
 *   the home branch instead of locking the user out of every request.
 * - Legacy unassigned non-admin: scoped to the main branch (see
 *   resolveAllowedBranches).
 * - Pre-migration (no Branch table): legacy unscoped scope, mode "all".
 */
export async function resolveBranchScope(
  req: BranchRequestLike,
  actor: BranchActor
): Promise<BranchScope> {
  const isSuperAdmin = isSuperAdminActor(actor);
  const isBranchAdmin = isBranchAdminActor(actor);
  const homeBranchId = actor.branchId ?? null;
  const base = { isSuperAdmin, isBranchAdmin, homeBranchId };

  let main: BranchRecord | null;
  try {
    main = await getMainBranch();
    // Probe the table even when no main is seeded, so a missing table is
    // detected here rather than surfacing as a confusing empty scope.
    if (!main) await getBranchDb().branch.findFirst({ select: { id: true } });
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    return {
      ...base,
      mode: "all",
      branchId: null,
      allowedBranchIds: isSuperAdmin ? "all" : homeBranchId ? [homeBranchId] : [],
      isMainBranch: false,
      mainBranchId: null,
    };
  }
  const mainBranchId = main?.id ?? null;
  const { value: selection, explicit } = readSelection(req);

  if (isSuperAdmin) {
    if (!selection || isAllSelection(selection)) {
      return {
        ...base,
        mode: "all",
        branchId: null,
        allowedBranchIds: "all",
        isMainBranch: false,
        mainBranchId,
      };
    }
    const branch = await findBranchByIdOrCode(selection);
    if (!branch) {
      if (explicit) {
        throw new BranchAccessError(`Unknown branch: ${selection}`, 400);
      }
      // Stale cookie pointing at a deleted branch: consolidated view.
      return {
        ...base,
        mode: "all",
        branchId: null,
        allowedBranchIds: "all",
        isMainBranch: false,
        mainBranchId,
      };
    }
    // Super Admin may view an inactive branch (audit / closing checks).
    return {
      ...base,
      mode: "one",
      branchId: branch.id,
      allowedBranchIds: "all",
      isMainBranch: branch.isMain,
      mainBranchId,
    };
  }

  const allowed = await resolveAllowedBranches(actor, main);
  if (allowed.length === 0) {
    throw new BranchAccessError(
      homeBranchId
        ? "Your assigned branch is inactive or no longer exists. Contact the administrator."
        : "No branch is assigned to your account and no main branch is set up yet. Contact the administrator."
    );
  }
  const allowedBranchIds = allowed.map((b) => b.id);

  let selected: BranchRecord | undefined;
  if (selection) {
    if (isAllSelection(selection)) {
      if (explicit) {
        throw new BranchAccessError(
          "Only the Super Admin can view all branches."
        );
      }
    } else {
      selected = allowed.find(
        (b) => b.id === selection || b.code === selection.trim().toUpperCase()
      );
      if (!selected && explicit) {
        throw new BranchAccessError(
          "You do not have access to the requested branch."
        );
      }
      // Stale cookie: fall through to the default selection below.
    }
  }
  if (!selected) {
    selected =
      allowed.find((b) => b.id === homeBranchId) ?? allowed[0];
  }

  return {
    ...base,
    mode: "one",
    branchId: selected.id,
    allowedBranchIds,
    isMainBranch: selected.isMain,
    mainBranchId,
  };
}

/* ------------------------------------------------------------------ */
/* Where fragment / access checks / create stamping                    */
/* ------------------------------------------------------------------ */

/**
 * Prisma where fragment for branch-scoped list queries.
 *
 * - mode "all"        → {} (no filter; Super Admin consolidated view)
 * - mode "one", other → { [field]: branchId }
 * - mode "one", main  → { OR: [{ [field]: mainId }, { [field]: null }] }
 *   because pre-migration rows carry branchId null and belong to main.
 *
 * Usage: `where: { ...branchWhere(scope), status: "open" }`. When the
 * target where type rejects the generic record, pass it explicitly:
 * `branchWhere<Prisma.JobWhereInput>(scope)`. For relation filters pass
 * the field name, e.g. branchWhere(scope, "employeeBranchId") — nested
 * relation fragments are the caller's composition.
 */
export function branchWhere<T extends Record<string, unknown> = Record<string, unknown>>(
  scope: BranchScope,
  field = "branchId",
  opts?: { isMainBranch?: boolean }
): T {
  if (scope.mode === "all") return {} as unknown as T;

  const branchId = scope.branchId ?? scope.mainBranchId ?? null;
  const isMain =
    opts?.isMainBranch ??
    scope.isMainBranch ??
    (branchId !== null && branchId === scope.mainBranchId);

  if (isMain) {
    if (!branchId) return { [field]: null } as unknown as T;
    return { OR: [{ [field]: branchId }, { [field]: null }] } as unknown as T;
  }
  return { [field]: branchId } as unknown as T;
}

/**
 * Non-throwing access check. `branchId` null means a legacy main-branch
 * row. Access is granted against the actor's full allowed set, not just
 * the currently selected branch (see BranchScope.allowedBranchIds).
 */
export function canAccessBranch(
  scope: BranchScope,
  branchId: string | null | undefined
): boolean {
  if (scope.mode === "all" || scope.allowedBranchIds === "all") return true;
  if (branchId == null) {
    // Legacy row = main branch.
    if (scope.isMainBranch) return true;
    return (
      scope.mainBranchId != null &&
      scope.allowedBranchIds.includes(scope.mainBranchId)
    );
  }
  return scope.allowedBranchIds.includes(branchId);
}

/** Throwing variant of canAccessBranch (BranchAccessError, 403). */
export function assertCanAccessBranch(
  scope: BranchScope,
  branchId: string | null | undefined
): void {
  if (!canAccessBranch(scope, branchId)) {
    throw new BranchAccessError(
      "You do not have access to this branch's data."
    );
  }
}

/**
 * Branch id to stamp on a newly created scoped row. Always a real id —
 * new rows never get the legacy null.
 *
 * - Explicit `requested` (a branch id): honoured after an access check;
 *   a branch user asking for another branch gets BranchAccessError.
 *   Super Admin ids are not existence-checked here (the FK will reject a
 *   bogus id); validate via findBranchByIdOrCode first if a clean 400 is
 *   needed.
 * - No request: the selected branch; Super Admin in "all" mode defaults
 *   to the main branch (contract: pick a branch or default to main).
 * - `requested` of "all"/null/"" counts as no request.
 */
export function stampBranchId(
  scope: BranchScope,
  requested?: string | null
): string {
  const wanted = requested?.trim();
  if (wanted && !isAllSelection(wanted)) {
    assertCanAccessBranch(scope, wanted);
    return wanted;
  }
  if (scope.mode === "one") {
    const id = scope.branchId ?? scope.mainBranchId;
    if (id) return id;
  }
  if (scope.mainBranchId) return scope.mainBranchId;
  throw new BranchAccessError(
    "Select a branch before creating this record (no main branch is set up to default to).",
    400
  );
}
