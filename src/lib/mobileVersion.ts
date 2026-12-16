import { prisma } from "@/lib/prisma";

/**
 * Mobile app version gate (app audit 2026-12-16).
 *
 * Previously the server had no min/latest version anywhere, so a broken
 * build (e.g. build 15 with the unregistered face engine) could never be
 * told to update or refused. Policy now lives in AppSetting scalars,
 * editable via Settings (app-settings API, settings.accounting/jobs.manage):
 *   mobile_min_version     e.g. "1.0.14" — builds below are refused (426)
 *   mobile_latest_version  e.g. "1.0.14" — newest published version
 *   mobile_latest_build    e.g. "16"     — newest build number
 *   mobile_update_url      APK/store URL handed to the app
 * Empty/unset = no gate (previous behaviour), so deploying this code
 * changes nothing until an admin sets a minimum.
 *
 * Enforcement: the app sends `x-app-version` (and optionally
 * `x-app-build`) on API calls; middleware refuses mobile-token requests
 * below the minimum with 426 APP_UPDATE_REQUIRED. Builds too old to send
 * the header cannot be identified and are not refused — GET
 * /api/mobile/version is public so any build that checks can self-update.
 * Settings are cached 60 s per worker; a settings change applies within
 * a minute without a restart.
 */

export const MOBILE_MIN_VERSION_KEY = "mobile_min_version";
export const MOBILE_LATEST_VERSION_KEY = "mobile_latest_version";
export const MOBILE_LATEST_BUILD_KEY = "mobile_latest_build";
export const MOBILE_UPDATE_URL_KEY = "mobile_update_url";
export const DEFAULT_UPDATE_URL = "/download/workman-mobile.apk";

export interface MobileVersionPolicy {
  minVersion: string | null;
  latestVersion: string | null;
  latestBuild: number | null;
  updateUrl: string;
}

const CACHE_MS = 60 * 1000;
let cache: { at: number; policy: MobileVersionPolicy } | null = null;

function asString(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text : null;
}

export async function getMobileVersionPolicy(): Promise<MobileVersionPolicy> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.policy;
  let policy: MobileVersionPolicy = {
    minVersion: null,
    latestVersion: null,
    latestBuild: null,
    updateUrl: DEFAULT_UPDATE_URL,
  };
  try {
    const rows = await prisma.appSetting.findMany({
      where: {
        key: {
          in: [
            MOBILE_MIN_VERSION_KEY,
            MOBILE_LATEST_VERSION_KEY,
            MOBILE_LATEST_BUILD_KEY,
            MOBILE_UPDATE_URL_KEY,
          ],
        },
      },
      select: { key: true, value: true },
    });
    const byKey = Object.fromEntries(rows.map((r: { key: string; value: unknown }) => [r.key, r.value]));
    const build = Number(asString(byKey[MOBILE_LATEST_BUILD_KEY]));
    policy = {
      minVersion: asString(byKey[MOBILE_MIN_VERSION_KEY]),
      latestVersion: asString(byKey[MOBILE_LATEST_VERSION_KEY]),
      latestBuild: Number.isFinite(build) && build > 0 ? Math.trunc(build) : null,
      updateUrl: asString(byKey[MOBILE_UPDATE_URL_KEY]) || DEFAULT_UPDATE_URL,
    };
  } catch {
    // Table/setting unavailable: no gate rather than locking the fleet out.
  }
  cache = { at: Date.now(), policy };
  return policy;
}

/** Numeric dotted-version compare: -1 / 0 / 1. Non-numeric parts = 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export function isBelowMinVersion(
  appVersion: string | null | undefined,
  policy: MobileVersionPolicy
): boolean {
  if (!policy.minVersion || !appVersion) return false;
  return compareVersions(appVersion.trim(), policy.minVersion) < 0;
}
