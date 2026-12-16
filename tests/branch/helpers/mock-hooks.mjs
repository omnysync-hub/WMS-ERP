/**
 * Node module-customization hooks for the branch-isolation suite.
 *
 * Lets the real TypeScript sources under src/ load under plain
 * `node --test` (Node >= 22 type-stripping) with zero installed deps:
 *   - "@/..."            -> src/... (.ts/.tsx/.js/index.* resolution)
 *   - "@/lib/prisma" and relative ".../lib/prisma" -> in-memory mock
 *   - "@prisma/client"   -> stub (PrismaClient returns the same mock)
 *   - "next/server"      -> NextRequest/NextResponse stub
 *   - "next/headers"     -> cookies()/headers() stub
 * Anything else falls through to Node's default resolution, so an import
 * of a genuinely missing package fails loudly instead of being faked.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const srcRoot = path.join(repoRoot, "src");

const PRISMA_MOCK = `
const prisma = globalThis.__branchTestPrisma;
if (!prisma) throw new Error("branch tests: mock prisma not installed (import helpers/fixtures.mjs first)");
export { prisma };
export default prisma;
export class PrismaClient { constructor() { return prisma; } }
export class Decimal {
  constructor(v) { this.value = Number(v); }
  toNumber() { return this.value; }
  toString() { return String(this.value); }
  valueOf() { return this.value; }
}
export const Prisma = { Decimal, PrismaClientKnownRequestError: class extends Error {} };
`;

const NEXT_SERVER_STUB = `
export class NextResponse {
  constructor(body, init = {}) {
    this._body = body;
    this.status = init.status ?? 200;
    this.headers = new Headers(init.headers || {});
    this.cookies = { set: (name, value, opts) => this.headers.append("set-cookie", name + "=" + value), get: () => undefined, delete: () => {} };
  }
  static json(body, init = {}) { return new NextResponse(body, init); }
  static redirect(url, status = 307) { const r = new NextResponse(null, { status }); r.headers.set("location", String(url)); return r; }
  static next(init = {}) { return new NextResponse(null, init); }
  async json() { return this._body; }
  async text() { return typeof this._body === "string" ? this._body : JSON.stringify(this._body ?? ""); }
}
export class NextRequest {
  constructor(url, init = {}) {
    this.url = String(url);
    this.method = init.method || "GET";
    this.headers = new Headers(init.headers || {});
    this.nextUrl = new URL(this.url);
    const cookieHeader = this.headers.get("cookie") || "";
    this.cookies = {
      get: (name) => {
        for (const part of cookieHeader.split(";")) {
          const [k, ...v] = part.trim().split("=");
          if (k === name) return { name, value: decodeURIComponent(v.join("=")) };
        }
        return undefined;
      },
      getAll: () => [], has: (name) => Boolean(this.cookies.get(name)),
    };
    this._body = init.body;
  }
  async json() { return typeof this._body === "string" ? JSON.parse(this._body) : (this._body ?? {}); }
  async text() { return typeof this._body === "string" ? this._body : JSON.stringify(this._body ?? ""); }
}
`;

const NEXT_HEADERS_STUB = `
export function headers() { return globalThis.__branchTestHeaders || new Headers(); }
export function cookies() {
  const store = globalThis.__branchTestCookies || new Map();
  return {
    get: (name) => (store.has(name) ? { name, value: store.get(name) } : undefined),
    getAll: () => [...store].map(([name, value]) => ({ name, value })),
    has: (name) => store.has(name),
    set: (name, value) => store.set(name, value),
    delete: (name) => store.delete(name),
  };
}
`;

// Session lookup only: tests inject globalThis.__branchTestSession =
// { user: { id, name, username, role } } (or null for anonymous). Branch
// authority itself (resolveBranchActor etc.) runs for real against the
// mocked DB, so a branch user still cannot widen their scope.
const WEB_AUTH_STUB = `
export const ERP_SESSION_COOKIE = "workman_erp_session";
export async function authenticateErpRequest() {
  return globalThis.__branchTestSession ?? null;
}
export function publicErpUser(user) { return user; }
export function normalizeLogin(v) { return String(v || "").trim().toLowerCase(); }
export function validateErpPassword() { return null; }
export async function ensureDevelopmentDemoUsers() {}
export async function createErpSession() { throw new Error("not available in branch tests"); }
export function shouldUseSecureCookie() { return false; }
export function setErpSessionCookie() {}
export function clearErpSessionCookie() {}
export async function destroyErpSession() {}
export function hashErpPassword() { throw new Error("not available in branch tests"); }
export function verifyErpPassword() { return false; }
`;

const STUBS = new Map([
  ["mock:prisma", PRISMA_MOCK],
  ["mock:next-server", NEXT_SERVER_STUB],
  ["mock:next-headers", NEXT_HEADERS_STUB],
  ["mock:web-auth", WEB_AUTH_STUB],
]);

function isPrismaSpecifier(specifier) {
  return (
    specifier === "@prisma/client" ||
    specifier === "@/lib/prisma" ||
    /(^|\/)lib\/prisma(\.ts)?$/.test(specifier)
  );
}

function resolveAlias(specifier) {
  const base = path.join(srcRoot, specifier.slice(2));
  const candidates = [
    base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`,
    path.join(base, "index.ts"), path.join(base, "index.tsx"), path.join(base, "index.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && !candidate.endsWith(path.sep)) {
      return pathToFileURL(candidate).href;
    }
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (isPrismaSpecifier(specifier)) {
    return { url: "mock:prisma", shortCircuit: true };
  }
  if (specifier === "next/server") return { url: "mock:next-server", shortCircuit: true };
  if (specifier === "next/headers") return { url: "mock:next-headers", shortCircuit: true };
  if (specifier === "@/lib/auth/webAuth" || /(^|\/)auth\/webAuth(\.ts)?$/.test(specifier)) {
    return { url: "mock:web-auth", shortCircuit: true };
  }
  if (specifier.startsWith("@/")) {
    const url = resolveAlias(specifier);
    if (url) return { url, shortCircuit: true };
  }
  // Extensionless relative imports of TS sources (common in this codebase).
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const base = path.resolve(parentDir, specifier);
    for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
      if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
    }
  }
  return nextResolve(specifier, context);
}

/**
 * Node's type-stripping cannot tell that `import { BranchActor }` (no `type`
 * keyword) is type-only, and the target module has no such runtime export.
 * Prune named imports that are never used as values in the file body
 * (only in type positions). Value use = called, constructed, member access,
 * instanceof/typeof, JSX tag, re-export, or bare value position.
 */
const fileCache = new Map();
function readCached(file) {
  if (!fileCache.has(file)) {
    try { fileCache.set(file, readFileSync(file, "utf8")); } catch { fileCache.set(file, null); }
  }
  return fileCache.get(file);
}

/** "type" | "value" | "unknown" for a named export of a local TS module. */
function exportKind(fromFile, specifier, name) {
  let base = null;
  if (specifier.startsWith("@/")) base = path.join(srcRoot, specifier.slice(2));
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier);
  if (!base) return "unknown";
  const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")];
  const file = candidates.find((c) => existsSync(c) && /\.tsx?$/.test(c));
  if (!file) return "unknown";
  const src = readCached(file);
  if (!src) return "unknown";
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`export\\s+(?:interface|type)\\s+${n}\\b`).test(src)) return "type";
  if (new RegExp(`export\\s+(?:declare\\s+)?(?:const|let|var|function|class|enum|abstract\\s+class|async\\s+function)\\s+${n}\\b`).test(src)) return "value";
  // export { X } / export { X as Y } — look at the local declaration.
  const reExport = src.match(new RegExp(`export\\s*\\{[^}]*\\b${n}\\b[^}]*\\}`));
  if (reExport) {
    if (new RegExp(`(?:interface|type)\\s+${n}\\b`).test(src)) return "type";
    return "value";
  }
  if (/export\s*\*\s+from/.test(src)) return "unknown";
  return "unknown";
}

function pruneTypeOnlyImports(source, fromFile) {
  const importRe = /import\s+(type\s+)?(?:([\w$]+)\s*,\s*)?\{([^}]*)\}\s+from\s+(["']([^"']+)["']);?/g;
  const body = source.replace(importRe, "");
  const usedAsValue = (alias) => {
    const a = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(
      `(?:new\\s+${a}\\b|instanceof\\s+${a}\\b|typeof\\s+${a}\\b|<${a}[\\s/>]|\\b${a}\\s*(?:\\(|\\.|\\[|as\\b)|(?:=|return|throw|case|\\(|,|\\[|!|&&|\\|\\||\\?)\\s*${a}\\b|export\\s*\\{[^}]*\\b${a}\\b)`,
    ).test(body);
  };
  return source.replace(importRe, (whole, typeKw, defaultName, names, specifier, specRaw) => {
    if (typeKw) return whole;
    const kept = names
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean)
      .filter((n) => {
        if (n.startsWith("type ")) return false;
        const [original, alias] = n.split(/\s+as\s+/).map((s) => s.trim());
        const kind = exportKind(fromFile, specRaw, original);
        if (kind === "type") return false;
        if (kind === "value") return true;
        return usedAsValue(alias || original);
      });
    const parts = [];
    if (defaultName) parts.push(defaultName);
    if (kept.length) parts.push(`{ ${kept.join(", ")} }`);
    if (!parts.length) return `import ${specifier};`;
    return `import ${parts.join(", ")} from ${specifier};`;
  });
}

export async function load(url, context, nextLoad) {
  if (STUBS.has(url)) {
    return { format: "module", source: STUBS.get(url), shortCircuit: true };
  }
  if (url.startsWith("file:") && /\.tsx?$/.test(url) && url.includes("/src/")) {
    const source = readFileSync(fileURLToPath(url), "utf8");
    return { format: "module-typescript", source: pruneTypeOnlyImports(source, fileURLToPath(url)), shortCircuit: true };
  }
  return nextLoad(url, context);
}
