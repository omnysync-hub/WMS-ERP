/**
 * Offline-telemetry ingest rules — pure, no Prisma, no I/O, so the whole
 * capture-time policy is unit-verifiable in isolation (scripts/
 * test-telemetry-ingest.ts).
 *
 * Client complaint 2026-12-11: "Offline mapping nahi arhi — jab online
 * hoon accurate na sahi lakin coordinates tu dee — khaan gya?" (offline
 * mapping doesn't show; when back online give coordinates even if not
 * perfectly accurate; where did he go?).
 *
 * Root causes this module exists to fix, together with the ingest route:
 *  - Pings were stamped with server RECEIPT time, so a backlog replayed
 *    after reconnect collapsed to "now" — the offline route never
 *    appeared at its real times, which is why the app threw the backlog
 *    away and kept only the newest ping.
 *  - The on-shift gate was evaluated at receipt time, so pings captured
 *    on shift but synced after clock-out (or next morning) were
 *    discarded entirely.
 *
 * Policy now: a ping is judged at its CAPTURE time (device timestamp).
 * It is stored at capture time iff the technician was on shift at
 * capture. The live pin still never moves backwards in time and mocked
 * fixes still never move it (locationIntegrity). Off-shift captures are
 * still discarded — the on-shift-only rule (owner, 2026-11-28) is
 * unchanged, it is just applied to when the fix was taken, not when the
 * network happened to deliver it.
 */

import { FUTURE_TOLERANCE_MS, STALE_FIX_MS } from "@/lib/locationIntegrity";

/**
 * Oldest capture we will backfill. A phone offline for a whole shift
 * syncs the same evening or next morning; 7 days covers a long weekend
 * with a dead phone while still refusing ancient replays that would
 * rewrite old routes (retention is 90 days, so nothing here is near it).
 */
export const MAX_BACKFILL_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A check-in older than this cannot make a capture "on shift" — without
 * a bound, a forgotten check-out days ago would authorise tracking
 * forever. 24 h covers a cross-midnight shift.
 */
export const MAX_SHIFT_SPAN_MS = 24 * 60 * 60 * 1000;

/** Max pings accepted in one batch POST (app chunks below this). */
export const MAX_TELEMETRY_BATCH = 500;

/** A pin with no ping for longer than this reads as offline/last-known. */
export const LOCATION_OFFLINE_AFTER_MS = 5 * 60 * 1000;

export interface ParsedPing {
  lat: number;
  lng: number;
  accuracyM: number | null;
  mocked: boolean;
  speed: number | null;
  batteryLevel: number | null;
  isMoving: boolean;
  source: string;
  /** Device capture time (epoch ms); null when the client sent none. */
  deviceTimestampMs: number | null;
}

export type CaptureVerdict =
  | { kind: "live"; captureMs: number }
  | { kind: "backfill"; captureMs: number }
  | { kind: "too_old"; captureMs: number };

/**
 * Resolve a ping's capture time against receipt time.
 * - No device timestamp (legacy build): capture = receipt, live.
 * - Device clock slightly ahead (within tolerance): clamp to receipt.
 * - Device clock far ahead: untrustworthy — treat as receipt/live
 *   rather than storing a future-dated route point.
 * - Older than MAX_BACKFILL_AGE_MS: too_old, discard.
 * - Lag beyond the stale threshold: backfill (store at capture time,
 *   never let it move the pin backwards).
 * - Otherwise live.
 */
export function classifyCapture(
  deviceTimestampMs: number | null,
  receivedAtMs: number
): CaptureVerdict {
  if (deviceTimestampMs == null || !Number.isFinite(deviceTimestampMs)) {
    return { kind: "live", captureMs: receivedAtMs };
  }
  if (deviceTimestampMs > receivedAtMs + FUTURE_TOLERANCE_MS) {
    return { kind: "live", captureMs: receivedAtMs };
  }
  const captureMs = Math.min(deviceTimestampMs, receivedAtMs);
  if (receivedAtMs - captureMs > MAX_BACKFILL_AGE_MS) {
    return { kind: "too_old", captureMs };
  }
  if (receivedAtMs - captureMs > STALE_FIX_MS) {
    return { kind: "backfill", captureMs };
  }
  return { kind: "live", captureMs };
}

export interface ShiftPunch {
  /** Epoch ms of the attendance punch. */
  atMs: number;
  kind: "in" | "out";
}

/**
 * Was the technician on shift at captureMs? Shift state = the last
 * check-in/out punch at or before capture; on shift only when that
 * punch is a check-in no older than MAX_SHIFT_SPAN_MS. Punches after
 * capture (e.g. the clock-out that happened before the backlog synced)
 * must not retroactively close the shift the fix was taken in.
 */
export function wasOnShiftAt(punches: ShiftPunch[], captureMs: number): boolean {
  let last: ShiftPunch | null = null;
  for (const p of punches) {
    if (p.atMs <= captureMs && (last == null || p.atMs >= last.atMs)) {
      last = p;
    }
  }
  if (!last || last.kind !== "in") return false;
  return captureMs - last.atMs <= MAX_SHIFT_SPAN_MS;
}

/** Parse [CHECK_IN]/[CHECK_OUT] attendance notes into shift punches. */
export function shiftPunchesFromLogs(
  logs: Array<{ timestamp: Date | string | number; notes: string | null }>
): ShiftPunch[] {
  const out: ShiftPunch[] = [];
  for (const l of logs) {
    const atMs = new Date(l.timestamp).getTime();
    if (!Number.isFinite(atMs)) continue;
    if (l.notes?.startsWith("[CHECK_IN]")) out.push({ atMs, kind: "in" });
    else if (l.notes?.startsWith("[CHECK_OUT]")) out.push({ atMs, kind: "out" });
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

/**
 * Dedupe identity for a stored ping: same employee, same capture
 * instant, same coordinates. A drain retry replays the identical
 * payload, so this catches replays without suppressing genuine
 * same-second movement (coordinates differ).
 */
export function pingDedupeKey(
  employeeId: string,
  captureMs: number,
  lat: number,
  lng: number
): string {
  // Coordinates rounded to 6 dp (~0.1 m): float repr differs between the
  // payload double (31.560000000000002) and the DB round-trip (31.56),
  // which let one replayed ping duplicate in live verification.
  return `${employeeId}|${captureMs}|${lat.toFixed(6)}|${lng.toFixed(6)}`;
}

export type LocationState = "live" | "offline" | "none";

/**
 * Display state for a stored position: "live" while pings are fresh,
 * "offline" when the pin is a last-known position (technician checked
 * in but silent — show the pin greyed with its time, never hide it),
 * "none" when no position was ever recorded.
 */
export function locationStateFor(
  lat: number | null | undefined,
  lng: number | null | undefined,
  lastPingAtMs: number | null | undefined,
  nowMs: number
): LocationState {
  if (lat == null || lng == null || lastPingAtMs == null) return "none";
  return nowMs - lastPingAtMs <= LOCATION_OFFLINE_AFTER_MS ? "live" : "offline";
}
