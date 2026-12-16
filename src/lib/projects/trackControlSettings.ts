import { prisma } from "@/lib/prisma";
import {
  DEFAULT_TRACK_CONTROL_SETTINGS,
  PROJECT_OVERRUN_MODE_KEY,
  PROJECT_OVERRUN_WARN_PERCENT_KEY,
  normalizeTrackControlSettings,
  type TrackControlSettings,
} from "@/lib/projects/trackControl";

/**
 * Server-side reader for the Track & Control AppSetting keys
 * (project_overrun_warn_percent, project_overrun_mode).
 *
 * Fail-safe like behaviourSettings.ts: a missing row, an unrecognised
 * value or an unmigrated settings table returns the defaults
 * (warn at 90%, warn_approval mode) instead of breaking the flow.
 * Kept apart from trackControl.ts so the pure math stays testable
 * without a Prisma client.
 */
export async function getTrackControlSettings(): Promise<TrackControlSettings> {
  try {
    const rows = await prisma.appSetting.findMany({
      where: {
        key: { in: [PROJECT_OVERRUN_WARN_PERCENT_KEY, PROJECT_OVERRUN_MODE_KEY] },
      },
    });
    const byKey = new Map(rows.map((row) => [row.key, row.value]));
    return normalizeTrackControlSettings(
      byKey.get(PROJECT_OVERRUN_WARN_PERCENT_KEY),
      byKey.get(PROJECT_OVERRUN_MODE_KEY)
    );
  } catch {
    return { ...DEFAULT_TRACK_CONTROL_SETTINGS };
  }
}
