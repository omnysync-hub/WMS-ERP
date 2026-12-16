export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import {
  compareVersions,
  getMobileVersionPolicy,
  isBelowMinVersion,
} from "@/lib/mobileVersion";

/**
 * GET /api/mobile/version — public (middleware exempts it) so the app can
 * check before login, including a build whose session is dead.
 * Optional ?version=1.0.14&build=16 (or x-app-version header) returns
 * updateRequired / updateAvailable verdicts for that build.
 */
export async function GET(req: NextRequest) {
  const policy = await getMobileVersionPolicy();
  const { searchParams } = new URL(req.url);
  const clientVersion =
    searchParams.get("version") || req.headers.get("x-app-version") || null;
  const clientBuildRaw = searchParams.get("build") || req.headers.get("x-app-build");
  const clientBuild = clientBuildRaw ? Number(clientBuildRaw) : null;

  const updateRequired = isBelowMinVersion(clientVersion, policy);
  const updateAvailable =
    !updateRequired &&
    Boolean(
      (policy.latestVersion &&
        clientVersion &&
        compareVersions(clientVersion, policy.latestVersion) < 0) ||
        (policy.latestBuild &&
          clientBuild !== null &&
          Number.isFinite(clientBuild) &&
          clientBuild < policy.latestBuild)
    );

  return NextResponse.json(
    {
      minVersion: policy.minVersion,
      latestVersion: policy.latestVersion,
      latestBuild: policy.latestBuild,
      updateUrl: policy.updateUrl,
      clientVersion,
      updateRequired,
      updateAvailable,
      message: updateRequired
        ? "This version of the app is no longer supported. Please update to continue."
        : updateAvailable
          ? "A newer version of the app is available."
          : null,
    },
    { headers: { "Cache-Control": "public, max-age=60" } }
  );
}
