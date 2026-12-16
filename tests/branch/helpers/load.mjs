/**
 * Discovery + loading helpers.
 *
 * The multi-branch slices land in parallel, so tests probe for the module
 * under test and SKIP (with a loud reason) when it is not there yet, rather
 * than failing the whole suite. Once a slice lands, the same tests exercise
 * the real implementation with the mocked Prisma — no test edits needed.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// Side effect: installs the mock prisma on globalThis before src/ loads.
import "./fixtures.mjs";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const srcRoot = path.join(repoRoot, "src");

export function firstExisting(relPaths) {
  for (const rel of relPaths) {
    const abs = path.join(repoRoot, rel);
    if (existsSync(abs)) return abs;
  }
  return null;
}

/** Import a repo file if it exists; returns { mod, path } or { missing: relPaths }. */
export async function importFirst(relPaths) {
  const abs = firstExisting(relPaths);
  if (!abs) return { missing: relPaths };
  const mod = await import(pathToFileURL(abs).href);
  return { mod, path: path.relative(repoRoot, abs) };
}

/** Recursively list .ts files under a src-relative dir (empty if absent). */
export function listTsFiles(relDir, maxDepth = 3) {
  const abs = path.join(srcRoot, relDir);
  if (!existsSync(abs)) return [];
  const out = [];
  const walk = (dir, depth) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) { if (depth < maxDepth) walk(full, depth + 1); }
      else if (/\.tsx?$/.test(entry)) out.push(full);
    }
  };
  walk(abs, 0);
  return out;
}

/**
 * Find an exported function matching `namePattern` across candidate files.
 * Returns { fn, name, file } or null. Import errors are collected, not thrown,
 * so one un-loadable sibling module does not sink discovery.
 */
export async function findExport(candidateFiles, namePattern) {
  const errors = [];
  for (const file of candidateFiles) {
    let mod;
    try {
      mod = await import(pathToFileURL(file).href);
    } catch (err) {
      errors.push(`${path.relative(repoRoot, file)}: ${err.message}`);
      continue;
    }
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value === "function" && namePattern.test(name)) {
        return { fn: value, name, file: path.relative(repoRoot, file), errors };
      }
    }
  }
  return { fn: null, errors };
}

/** node:test skip helper with a consistent, greppable reason. */
export function skipMissing(t, what, lookedFor) {
  t.skip(`SKIP: ${what} not landed yet (looked for: ${lookedFor.join(", ")}) — re-run after that slice merges`);
}
