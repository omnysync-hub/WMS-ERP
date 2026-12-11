/**
 * Logic tests for offline-telemetry ingest rules (src/lib/telemetryIngest).
 * Run: npx tsx scripts/test-telemetry-ingest.ts
 */
import {
  classifyCapture,
  wasOnShiftAt,
  shiftPunchesFromLogs,
  pingDedupeKey,
  locationStateFor,
  MAX_BACKFILL_AGE_MS,
} from "../src/lib/telemetryIngest";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${name}`);
  }
}

const H = 60 * 60 * 1000;
const M = 60 * 1000;
const now = Date.UTC(2026, 11, 11, 12, 0, 0); // receipt time

// --- classifyCapture ---
check("no device ts -> live at receipt", classifyCapture(null, now).kind === "live");
check(
  "fresh fix -> live",
  classifyCapture(now - 30 * 1000, now).kind === "live"
);
check(
  "4 min lag -> live (within stale threshold)",
  classifyCapture(now - 4 * M, now).kind === "live"
);
check(
  "2 h offline backlog -> backfill at capture time",
  (() => {
    const v = classifyCapture(now - 2 * H, now);
    return v.kind === "backfill" && v.captureMs === now - 2 * H;
  })()
);
check(
  "next-morning sync (18 h) -> backfill",
  classifyCapture(now - 18 * H, now).kind === "backfill"
);
check(
  "8 days old -> too_old",
  classifyCapture(now - MAX_BACKFILL_AGE_MS - M, now).kind === "too_old"
);
check(
  "device clock 1 min ahead -> live, clamped to receipt",
  (() => {
    const v = classifyCapture(now + M, now);
    return v.kind === "live" && v.captureMs === now;
  })()
);
check(
  "device clock 1 day ahead -> live at receipt, never future-dated",
  (() => {
    const v = classifyCapture(now + 24 * H, now);
    return v.kind === "live" && v.captureMs === now;
  })()
);

// --- wasOnShiftAt ---
const shift = [
  { atMs: now - 10 * H, kind: "in" as const }, // clock-in 02:00 UTC
  { atMs: now - 1 * H, kind: "out" as const }, // clock-out 11:00 UTC
];
check("capture mid-shift -> on shift", wasOnShiftAt(shift, now - 5 * H));
check(
  "capture on shift, synced after clock-out -> still on shift at capture",
  wasOnShiftAt(shift, now - 2 * H)
);
check("capture after clock-out -> off shift", !wasOnShiftAt(shift, now - 30 * M));
check("capture before clock-in -> off shift", !wasOnShiftAt(shift, now - 11 * H));
check("no punches -> off shift", !wasOnShiftAt([], now));
check(
  "second shift same day -> on shift again",
  wasOnShiftAt(
    [...shift, { atMs: now - 30 * M, kind: "in" as const }],
    now - 10 * M
  )
);
check(
  "forgotten check-out 3 days ago does not authorise capture",
  !wasOnShiftAt([{ atMs: now - 72 * H, kind: "in" as const }], now)
);
check(
  "cross-midnight shift (in 23:00, capture 00:30) -> on shift",
  wasOnShiftAt([{ atMs: now - 13 * H, kind: "in" as const }], now - 11.5 * H)
);

// --- shiftPunchesFromLogs ---
const punches = shiftPunchesFromLogs([
  { timestamp: new Date(now - H), notes: "[CHECK_OUT] done" },
  { timestamp: new Date(now - 9 * H), notes: "[CHECK_IN] geofence" },
  { timestamp: new Date(now - 5 * H), notes: "some other note" },
  { timestamp: new Date(now - 4 * H), notes: null },
]);
check(
  "logs parsed + sorted, non-punch notes ignored",
  punches.length === 2 && punches[0].kind === "in" && punches[1].kind === "out"
);

// --- dedupe key ---
check(
  "identical replay -> same key",
  pingDedupeKey("e1", now, 31.55, 74.316) === pingDedupeKey("e1", now, 31.55, 74.316)
);
check(
  "same second, moved -> different key",
  pingDedupeKey("e1", now, 31.55, 74.316) !== pingDedupeKey("e1", now, 31.551, 74.316)
);
check(
  "float repr drift (payload vs DB round-trip) -> same key",
  pingDedupeKey("e1", now, 31.560000000000002, 74.32600000000001) ===
    pingDedupeKey("e1", now, 31.56, 74.326)
);

// --- locationStateFor ---
check("fresh ping -> live", locationStateFor(31.5, 74.3, now - M, now) === "live");
check(
  "silent 30 min -> offline (last known)",
  locationStateFor(31.5, 74.3, now - 30 * M, now) === "offline"
);
check("no coords -> none", locationStateFor(null, null, now, now) === "none");
check("coords but no ping time -> none", locationStateFor(31.5, 74.3, null, now) === "none");

console.log(`telemetry-ingest logic tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
