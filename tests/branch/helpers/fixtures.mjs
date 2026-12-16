/**
 * Shared fixtures + in-memory Prisma mock for the branch-isolation suite.
 *
 * No prod DB, no node_modules: the mock is installed on
 * globalThis.__branchTestPrisma and handed to the code under test by the
 * module hooks in ./mock-hooks.mjs (which stub "@/lib/prisma",
 * "@prisma/client" and "next/server").
 *
 * The mock implements just enough Prisma delegate behaviour (findMany /
 * findFirst / findUnique / count / create / update / delete / upsert /
 * aggregate / groupBy, simple where matching incl. OR/AND/NOT/in/not) for
 * branch-scope, transfer-approval and COA helpers to run against.
 */

export const MAIN = "branch-main";
export const LHR = "branch-lhr";
export const KHI = "branch-khi";

export const BRANCHES = [
  { id: MAIN, code: "MAIN", name: "Main Branch", address: null, phone: null, managerName: null, isMain: true, isActive: true, settings: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01") },
  { id: LHR, code: "LHR-01", name: "Lahore Branch", address: null, phone: null, managerName: null, isMain: false, isActive: true, settings: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01") },
  { id: KHI, code: "KHI-01", name: "Karachi Branch", address: null, phone: null, managerName: null, isMain: false, isActive: true, settings: null, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01") },
];

/** Actors exactly as CONTRACT.md describes them (ErpActor + branchId/isSuperAdmin). */
export const ACTORS = {
  superAdmin: { id: "user-super", role: "admin", name: "Super Admin", branchId: null, isSuperAdmin: true, overrides: {} },
  // admin + branchId null is super even if the flag was not stamped
  adminNoFlag: { id: "user-super-2", role: "admin", name: "Admin", branchId: null, overrides: {} },
  branchAdminLhr: { id: "user-badmin-lhr", role: "branch_admin", name: "Lahore Admin", branchId: LHR, isSuperAdmin: false, overrides: {} },
  branchAdminKhi: { id: "user-badmin-khi", role: "branch_admin", name: "Karachi Admin", branchId: KHI, isSuperAdmin: false, overrides: {} },
  branchAdminMain: { id: "user-badmin-main", role: "branch_admin", name: "Main Admin", branchId: MAIN, isSuperAdmin: false, overrides: {} },
  managerLhr: { id: "user-mgr-lhr", role: "manager", name: "Lahore Manager", branchId: LHR, isSuperAdmin: false, overrides: {} },
  storekeeperKhi: { id: "user-store-khi", role: "storekeeper", name: "Karachi Storekeeper", branchId: KHI, isSuperAdmin: false, overrides: {} },
  // home LHR, explicit UserBranchAccess grant to KHI
  multiBranchUser: { id: "user-multi", role: "manager", name: "Multi Branch Manager", branchId: LHR, isSuperAdmin: false, overrides: {} },
  anonymous: { id: "anonymous", role: "anonymous", name: "Unauthenticated", branchId: null, overrides: {} },
};

export const USERS = Object.values(ACTORS)
  .filter((a) => a.role !== "anonymous")
  .map((a) => ({
    id: a.id, name: a.name, email: `${a.id}@example.test`, username: a.id,
    role: a.role, status: "active", branchId: a.branchId,
  }));

export const USER_BRANCH_ACCESS = [
  { id: "uba-1", userId: ACTORS.multiBranchUser.id, branchId: KHI, grantedById: ACTORS.superAdmin.id, createdAt: new Date("2026-01-01") },
];

/** Core-locked COA rows: identical codes in every branch, plus one free account. */
export const ACCOUNTS = [
  { id: "acc-main-cash", code: "11101", name: "Cash in Hand", type: "asset", branchId: MAIN, isCoreLocked: true, isActive: true, isSystem: true },
  { id: "acc-lhr-cash", code: "11101", name: "Cash in Hand", type: "asset", branchId: LHR, isCoreLocked: true, isActive: true, isSystem: true },
  { id: "acc-khi-cash", code: "11101", name: "Cash in Hand", type: "asset", branchId: KHI, isCoreLocked: true, isActive: true, isSystem: true },
  { id: "acc-lhr-bank", code: "11102", name: "Bank", type: "asset", branchId: LHR, isCoreLocked: true, isActive: true, isSystem: true },
  { id: "acc-lhr-rent", code: "52101", name: "Lahore Office Rent", type: "expense", branchId: LHR, isCoreLocked: false, isActive: true, isSystem: false },
  { id: "acc-legacy-cash", code: "11101", name: "Cash in Hand (legacy)", type: "asset", branchId: null, isCoreLocked: true, isActive: true, isSystem: true },
];

/** Scoped rows for branchWhere matching, incl. a pre-migration null-branch row. */
export const SCOPED_ROWS = [
  { id: "row-main", branchId: MAIN },
  { id: "row-legacy-null", branchId: null },
  { id: "row-lhr", branchId: LHR },
  { id: "row-khi", branchId: KHI },
];

export const TRANSFER_APPROVAL_SETTING = {
  key: "branch_transfer_approval",
  value: {
    stock: { mode: "mixed_limit", limit: 100000 },
    cash: { mode: "mixed_limit", limit: 50000 },
  },
};

/** Fresh deep-ish copy of the tables so tests cannot leak mutations. */
export function freshTables(overrides = {}) {
  return {
    branch: structuredClone(BRANCHES),
    erpUser: structuredClone(USERS),
    userBranchAccess: structuredClone(USER_BRANCH_ACCESS),
    account: structuredClone(ACCOUNTS),
    appSetting: [structuredClone(TRANSFER_APPROVAL_SETTING)],
    branchTransfer: [],
    branchTransferItem: [],
    activityLog: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Minimal Prisma `where` matcher (equality, in/notIn, not, OR/AND/NOT,
// gt/gte/lt/lte, contains, is/isNot for relations, compound unique keys).
// ---------------------------------------------------------------------------
export function matchesWhere(row, where) {
  if (!where || typeof where !== "object") return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (key === "OR") { if (!cond.some((w) => matchesWhere(row, w))) return false; continue; }
    if (key === "AND") { if (!cond.every((w) => matchesWhere(row, w))) return false; continue; }
    if (key === "NOT") { const list = Array.isArray(cond) ? cond : [cond]; if (list.some((w) => matchesWhere(row, w))) return false; continue; }
    // compound unique key, e.g. { branchId_code: { branchId, code } }
    if (cond && typeof cond === "object" && !(cond instanceof Date) && key.includes("_") && !(key in row)) {
      if (!matchesWhere(row, cond)) return false;
      continue;
    }
    const value = row?.[key];
    if (cond === null || typeof cond !== "object" || cond instanceof Date) {
      if (value !== cond && String(value) !== String(cond)) return false;
      continue;
    }
    if ("equals" in cond && value !== cond.equals) return false;
    if ("in" in cond && !cond.in.includes(value)) return false;
    if ("notIn" in cond && cond.notIn.includes(value)) return false;
    if ("not" in cond) {
      const n = cond.not;
      if (n === null ? value === null : value === n) return false;
    }
    if ("gt" in cond && !(value > cond.gt)) return false;
    if ("gte" in cond && !(value >= cond.gte)) return false;
    if ("lt" in cond && !(value < cond.lt)) return false;
    if ("lte" in cond && !(value <= cond.lte)) return false;
    if ("contains" in cond && !(typeof value === "string" && value.toLowerCase().includes(String(cond.contains).toLowerCase()))) return false;
    if ("is" in cond && cond.is !== null && !matchesWhere(value ?? {}, cond.is)) return false;
    if ("isNot" in cond && cond.isNot === null && value == null) return false;
  }
  return true;
}

function delegate(tables, name, calls) {
  const rows = () => (tables[name] ??= []);
  const pick = (row, args) => {
    if (!row) return row;
    let out = { ...row };
    // resolve the one relation helpers commonly include/select
    if (args?.include?.branch || args?.select?.branch) {
      out.branch = tables.branch?.find((b) => b.id === row.branchId) ?? null;
    }
    if (args?.include?.branchAccesses || args?.select?.branchAccesses) {
      out.branchAccesses = (tables.userBranchAccess ?? []).filter((g) => g.userId === row.id);
    }
    if (args?.include?.parent || args?.select?.parent) {
      out.parent = tables.account?.find((a) => a.id === row.parentId) ?? null;
    }
    if (args?.select) {
      const selected = {};
      for (const k of Object.keys(args.select)) if (args.select[k]) selected[k] = out[k];
      out = selected;
    }
    return out;
  };
  const record = (op, args) => {
    calls.push({ model: name, op, args });
    // Simulate pre-migration DB: resetMockPrisma({ __errors: { branch: { code: "P2021" } } })
    const failure = tables.__errors?.[name];
    if (failure) throw Object.assign(new Error(failure.message || `Table ${name} does not exist`), failure);
  };
  return {
    findMany: async (args = {}) => { record("findMany", args); return rows().filter((r) => matchesWhere(r, args.where)).map((r) => pick(r, args)); },
    findFirst: async (args = {}) => { record("findFirst", args); return pick(rows().find((r) => matchesWhere(r, args.where)) ?? null, args); },
    findUnique: async (args = {}) => { record("findUnique", args); return pick(rows().find((r) => matchesWhere(r, args.where)) ?? null, args); },
    findUniqueOrThrow: async (args = {}) => { const r = rows().find((x) => matchesWhere(x, args.where)); if (!r) throw new Error(`No ${name} found`); return pick(r, args); },
    count: async (args = {}) => { record("count", args); return rows().filter((r) => matchesWhere(r, args.where)).length; },
    create: async (args = {}) => { record("create", args); const row = { id: `${name}-${rows().length + 1}`, createdAt: new Date(), updatedAt: new Date(), ...args.data }; rows().push(row); return pick(row, args); },
    createMany: async (args = {}) => { record("createMany", args); const data = Array.isArray(args.data) ? args.data : [args.data]; data.forEach((d, i) => rows().push({ id: `${name}-cm-${i}`, ...d })); return { count: data.length }; },
    update: async (args = {}) => { record("update", args); const row = rows().find((r) => matchesWhere(r, args.where)); if (!row) throw new Error(`No ${name} to update`); Object.assign(row, args.data, { updatedAt: new Date() }); return pick(row, args); },
    updateMany: async (args = {}) => { record("updateMany", args); const hit = rows().filter((r) => matchesWhere(r, args.where)); hit.forEach((r) => Object.assign(r, args.data)); return { count: hit.length }; },
    delete: async (args = {}) => { record("delete", args); const i = rows().findIndex((r) => matchesWhere(r, args.where)); if (i < 0) throw new Error(`No ${name} to delete`); return rows().splice(i, 1)[0]; },
    deleteMany: async (args = {}) => { record("deleteMany", args); const before = rows().length; tables[name] = rows().filter((r) => !matchesWhere(r, args.where)); return { count: before - tables[name].length }; },
    upsert: async (args = {}) => {
      record("upsert", args);
      const row = rows().find((r) => matchesWhere(r, args.where));
      if (row) { Object.assign(row, args.update); return pick(row, args); }
      const created = { id: `${name}-up-${rows().length + 1}`, ...args.create };
      rows().push(created); return pick(created, args);
    },
    aggregate: async (args = {}) => { record("aggregate", args); return { _count: rows().filter((r) => matchesWhere(r, args.where)).length, _sum: {}, _avg: {}, _min: {}, _max: {} }; },
    groupBy: async (args = {}) => { record("groupBy", args); return []; },
  };
}

/**
 * Build the mock client and install it where the module hooks expect it.
 * Returns { prisma, tables, calls } — `calls` logs every delegate call so
 * tests can assert e.g. that a blocked COA rename never reached prisma.
 */
export function installMockPrisma(overrides = {}) {
  const tables = freshTables(overrides);
  const calls = [];
  const delegates = {};
  const prisma = new Proxy(
    {
      $transaction: async (arg) => (typeof arg === "function" ? arg(prisma) : Promise.all(arg)),
      $queryRaw: async () => [],
      $executeRaw: async () => 0,
      $disconnect: async () => {},
      $connect: async () => {},
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (typeof prop !== "string") return undefined;
        return (delegates[prop] ??= delegate(tables, prop, calls));
      },
    },
  );
  globalThis.__branchTestPrisma = prisma;
  globalThis.__branchTestTables = tables;
  globalThis.__branchTestCalls = calls;
  return { prisma, tables, calls };
}

// Install once at import time: code under test captures `prisma` at module
// load, and the Proxy delegates read the *current* tables object, so
// re-installing per test (fresh tables) is safe as long as we keep the same
// proxy identity. installMockPrisma() therefore swaps tables in place.
const initial = installMockPrisma();
export const mockPrisma = initial.prisma;

/** Reset tables/calls in place (keeps the prisma proxy identity stable). */
export function resetMockPrisma(overrides = {}) {
  const tables = freshTables(overrides);
  const current = globalThis.__branchTestTables;
  for (const key of Object.keys(current)) delete current[key];
  Object.assign(current, tables);
  globalThis.__branchTestCalls.length = 0;
  return { prisma: mockPrisma, tables: current, calls: globalThis.__branchTestCalls };
}

/** Fake NextRequest-ish object: headers, cookies, url, json(). */
export function makeReq({ branchHeader, cookieBranch, headers = {}, url = "http://localhost/api/test", method = "GET", body } = {}) {
  const h = new Headers(headers);
  if (branchHeader !== undefined) h.set("x-branch-id", branchHeader);
  const cookieParts = [];
  if (cookieBranch !== undefined) cookieParts.push(`wms_branch=${encodeURIComponent(cookieBranch)}`);
  if (h.get("cookie")) cookieParts.push(h.get("cookie"));
  if (cookieParts.length) h.set("cookie", cookieParts.join("; "));
  const req = {
    method,
    url,
    headers: h,
    nextUrl: new URL(url),
    cookies: {
      get: (name) => {
        const raw = h.get("cookie") || "";
        for (const part of raw.split(";")) {
          const [k, ...v] = part.trim().split("=");
          if (k === name) return { name, value: decodeURIComponent(v.join("=")) };
        }
        return undefined;
      },
      getAll: () => [],
      has: (name) => Boolean(req.cookies.get(name)),
    },
    json: async () => body ?? {},
    text: async () => JSON.stringify(body ?? {}),
  };
  return req;
}

/** True when an error carries 403 / BranchAccessError semantics. */
export function isAccessError(err) {
  if (!err) return false;
  return (
    err.name === "BranchAccessError" ||
    err.status === 403 || err.statusCode === 403 || err.code === "BRANCH_ACCESS_DENIED" ||
    /branch/i.test(String(err.message || "")) && /access|forbidden|not allowed|denied|switch/i.test(String(err.message || ""))
  );
}

/** Run fn, returning { value } or { error } — for forced-own-vs-throw contracts. */
export async function attempt(fn) {
  try { return { value: await fn() }; } catch (error) { return { error }; }
}
