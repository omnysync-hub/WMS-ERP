export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { resolveCaller } from "@/lib/auth/mobileAuth";
import { pktParts, pktStartOfDay, pktEndOfDay } from "@/lib/pktTime";
import { assessIncomingFix } from "@/lib/locationIntegrity";
import {
  classifyCapture,
  pingDedupeKey,
  shiftPunchesFromLogs,
  wasOnShiftAt,
  MAX_TELEMETRY_BATCH,
  type ParsedPing,
} from "@/lib/telemetryIngest";
import {
  actorBranchId,
  branchForEmployee,
  branchStamp,
  branchWhere,
  callerCanAccessEmployee,
} from "../_branch";

/**
 * Telemetry ingest — single ping (legacy/foreground) or batch
 * ({ employeeId, pings: [...] }, background batches + offline backlog).
 *
 * Offline-mapping fix (client complaint 2026-12-11): pings are judged
 * and stored at their CAPTURE time (device timestamp), not receipt
 * time. A backlog recorded offline and synced on reconnect fills the
 * route at its real times; pings captured on shift are accepted even
 * when they arrive after clock-out. The on-shift-only rule is applied
 * at capture: off-shift captures are still discarded and store
 * nothing. The live pin never moves backwards in time and mocked
 * fixes never move it (locationIntegrity).
 */

function parsePing(raw: any, fallbackSource: unknown): ParsedPing | null {
  if (!raw || typeof raw !== "object") return null;
  const lat = Number(raw.lat);
  const lng = Number(raw.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  const rawAccuracy = raw.accuracy;
  const parsedAccuracy =
    rawAccuracy === undefined || rawAccuracy === null ? null : Number(rawAccuracy);
  const accuracyM =
    parsedAccuracy != null && Number.isFinite(parsedAccuracy) ? parsedAccuracy : null;
  const rawDeviceTs = raw.timestamp;
  const deviceTsMs =
    typeof rawDeviceTs === "string" || typeof rawDeviceTs === "number"
      ? new Date(rawDeviceTs).getTime()
      : NaN;
  return {
    lat,
    lng,
    accuracyM,
    mocked: raw.mocked === true,
    speed: raw.speed !== undefined && Number.isFinite(Number(raw.speed)) ? Number(raw.speed) : null,
    batteryLevel:
      raw.batteryLevel !== undefined && Number.isFinite(Number(raw.batteryLevel))
        ? Number(raw.batteryLevel)
        : null,
    isMoving: Boolean(raw.isMoving),
    source:
      typeof raw.source === "string" && raw.source
        ? raw.source
        : typeof fallbackSource === "string" && fallbackSource
          ? fallbackSource
          : "mobile_gps",
    deviceTimestampMs: Number.isFinite(deviceTsMs) ? deviceTsMs : null,
  };
}

export async function POST(req: NextRequest) {
  try {
    const caller = await resolveCaller(req);
    if (!caller) {
      return NextResponse.json(
        { error: "Unauthorized: Missing or invalid authentication credentials." },
        { status: 401 }
      );
    }

    const body = await req.json();
    const employeeId = body?.employeeId;
    const isBatch = Array.isArray(body?.pings);
    const rawPings: any[] = isBatch ? body.pings : [body];

    if (!employeeId || rawPings.length === 0) {
      return NextResponse.json(
        { error: "employeeId, lat, and lng are required." },
        { status: 400 }
      );
    }
    if (rawPings.length > MAX_TELEMETRY_BATCH) {
      return NextResponse.json(
        { error: `Too many pings in one batch (max ${MAX_TELEMETRY_BATCH}).` },
        { status: 400 }
      );
    }

    const pings: ParsedPing[] = [];
    let invalidCount = 0;
    for (const raw of rawPings) {
      const parsed = parsePing(raw, body?.source);
      if (parsed) pings.push(parsed);
      else invalidCount++;
    }
    if (pings.length === 0) {
      return NextResponse.json(
        { error: "employeeId, lat, and lng are required." },
        { status: 400 }
      );
    }

    if (caller.id !== employeeId && !caller.isAdminOrHr) {
      return NextResponse.json(
        { error: "Forbidden: You are not authorized to update telemetry for another employee." },
        { status: 403 }
      );
    }
    if (!(await callerCanAccessEmployee(caller, employeeId))) {
      return NextResponse.json(
        { error: "Forbidden: This employee belongs to another branch." },
        { status: 403 }
      );
    }
    // Location rows are stamped with the technician's own branch
    // (cached lookup; main-branch default for legacy/old apps).
    const branch = await branchForEmployee(
      employeeId,
      caller.id === employeeId ? actorBranchId(caller) : null
    );

    const now = new Date();
    const nowMs = now.getTime();

    const currentEmployee = await prisma.employee.findUnique({
      where: { id: employeeId },
      select: {
        id: true,
        name: true,
        lat: true,
        lng: true,
        lastPingAt: true,
        lastPingAccuracy: true,
        lastGoodFixAt: true,
        active: true,
      },
    });

    if (!currentEmployee) {
      return NextResponse.json({ error: "Employee not found." }, { status: 404 });
    }

    // Classify every ping by capture time first; process chronologically
    // so position evolution replays the route in the order it happened.
    const classified = pings
      .map((ping) => ({ ping, verdict: classifyCapture(ping.deviceTimestampMs, nowMs) }))
      .sort((a, b) => a.verdict.captureMs - b.verdict.captureMs);
    const minCaptureMs = classified[0].verdict.captureMs;
    const maxCaptureMs = classified[classified.length - 1].verdict.captureMs;

    // Attendance punches covering every capture (backfill reaches 7 days
    // back, and its authorising check-in can precede capture by 24 h)
    // plus today's punches for the current-shift verdict in the response.
    const { year, month, day } = pktParts(now);
    const dayStart = pktStartOfDay(year, month, day);
    const dayEnd = pktEndOfDay(year, month, day);
    const logsFrom = new Date(Math.min(dayStart.getTime(), minCaptureMs - 25 * 60 * 60 * 1000));

    const [attendanceLogs, activeJob, existingPings] = await Promise.all([
      prisma.attendanceLog.findMany({
        where: { employeeId, timestamp: { gte: logsFrom, lte: dayEnd } },
        orderBy: { timestamp: "asc" },
        select: { timestamp: true, notes: true },
      }),
      prisma.job.findFirst({
        where: {
          assignedTechnicianId: employeeId,
          status: { in: ["InProgress", "Accepted"] },
          ...branchWhere(branch),
        } as any,
        select: { id: true, jobNumber: true, status: true },
      }),
      // Dedupe window: a drain retry replays identical payloads, so any
      // already-stored ping at the same capture instant + coordinates is
      // the same fix arriving twice.
      prisma.technicianLocationPing.findMany({
        where: {
          employeeId,
          timestamp: { gte: new Date(minCaptureMs), lte: new Date(maxCaptureMs) },
        },
        select: { timestamp: true, lat: true, lng: true },
      }),
    ]);

    const shiftPunches = shiftPunchesFromLogs(attendanceLogs);
    // Current shift = today's last punch is a check-in (unchanged rule;
    // this drives the app's stop-tracking response, not storage).
    const todaysPunches = shiftPunches.filter(
      (p) => p.atMs >= dayStart.getTime() && p.atMs <= dayEnd.getTime()
    );
    const isShiftActive =
      todaysPunches.length > 0 && todaysPunches[todaysPunches.length - 1].kind === "in";
    const activeJobId = activeJob?.id || null;

    const seen = new Set(
      existingPings.map((p) =>
        pingDedupeKey(employeeId, new Date(p.timestamp).getTime(), p.lat, p.lng)
      )
    );

    // Evolving stored-position state, replayed chronologically.
    const stored = {
      lat: currentEmployee.lat,
      lng: currentEmployee.lng,
      goodFixAtMs: currentEmployee.lastGoodFixAt
        ? new Date(currentEmployee.lastGoodFixAt).getTime()
        : null,
      accuracyM: currentEmployee.lastPingAccuracy ?? null,
    };
    let lastPingAtMs = currentEmployee.lastPingAt
      ? new Date(currentEmployee.lastPingAt).getTime()
      : null;
    const prevLastPingAtMs = lastPingAtMs;
    const prevLat = currentEmployee.lat;
    const prevLng = currentEmployee.lng;

    const rowsToCreate: Array<{
      branchId?: string;
      employeeId: string;
      lat: number;
      lng: number;
      accuracy: number | null;
      mocked: boolean;
      speed: number | null;
      batteryLevel: number | null;
      isMoving: boolean;
      isShiftActive: boolean;
      activeJobId: string | null;
      source: string;
      timestamp: Date;
    }> = [];
    let storedCount = 0;
    let dedupedCount = 0;
    let discardedOffShift = 0;
    let discardedTooOld = 0;
    let throttledCount = 0;
    let positionUpdated = false;
    let positionReason: string | null = null;
    let firstLiveAccepted: { ping: ParsedPing; captureMs: number } | null = null;
    const backfillCaptureMs: number[] = [];

    for (const { ping, verdict } of classified) {
      const { captureMs } = verdict;
      if (verdict.kind === "too_old") {
        discardedTooOld++;
        continue;
      }
      // On-shift-only, judged at capture: a fix taken on shift is kept
      // even when it syncs after clock-out; a fix taken off shift is
      // discarded and stores nothing (privacy rule unchanged).
      if (!wasOnShiftAt(shiftPunches, captureMs)) {
        discardedOffShift++;
        continue;
      }
      const key = pingDedupeKey(employeeId, captureMs, ping.lat, ping.lng);
      if (seen.has(key)) {
        dedupedCount++;
        continue;
      }
      seen.add(key);

      // Stationary throttle applies to LIVE pings only (DB conservation);
      // backfill points are the offline route itself and are all kept.
      if (verdict.kind === "live") {
        const latDiff = Math.abs((stored.lat ?? 0) - ping.lat);
        const lngDiff = Math.abs((stored.lng ?? 0) - ping.lng);
        const isStationary = latDiff < 0.0001 && lngDiff < 0.0001;
        const isRecent = lastPingAtMs != null && nowMs - lastPingAtMs < 60000;
        if (isStationary && isRecent && stored.lat != null) {
          throttledCount++;
          // Still contact: refresh lastPingAt below via accepted path.
        } else {
          rowsToCreate.push({
            ...branchStamp(branch),
            employeeId,
            lat: ping.lat,
            lng: ping.lng,
            accuracy: ping.accuracyM,
            mocked: ping.mocked,
            speed: ping.speed,
            batteryLevel: ping.batteryLevel,
            isMoving: ping.isMoving,
            isShiftActive: true,
            activeJobId,
            source: ping.source,
            timestamp: new Date(captureMs),
          });
          storedCount++;
        }
      } else {
        rowsToCreate.push({
          ...branchStamp(branch),
          employeeId,
          lat: ping.lat,
          lng: ping.lng,
          accuracy: ping.accuracyM,
          mocked: ping.mocked,
          speed: ping.speed,
          batteryLevel: ping.batteryLevel,
          isMoving: ping.isMoving,
          isShiftActive: true,
          // Backfill only reaches here; the job active at receipt is
          // not evidence for a past capture.
          activeJobId: null,
          source: ping.source,
          timestamp: new Date(captureMs),
        });
        storedCount++;
      }
      if (verdict.kind === "backfill") backfillCaptureMs.push(captureMs);
      if (verdict.kind === "live" && !ping.mocked && !firstLiveAccepted) {
        firstLiveAccepted = { ping, captureMs };
      }

      if (ping.mocked) {
        // Mocked fixes are audit trail only: no Employee field moves.
        positionReason = "mocked";
        continue;
      }
      // Contact time tracks the newest honest capture, so "last seen"
      // age reflects position freshness even after a backlog sync.
      if (lastPingAtMs == null || captureMs > lastPingAtMs) {
        lastPingAtMs = captureMs;
      }
      // Position: never backwards in time; integrity rules assessed in
      // capture order (backfill receivedAt = capture, so a rough fix
      // only loses to a recent better pinpoint, exactly as live).
      if (stored.goodFixAtMs != null && captureMs < stored.goodFixAtMs) {
        positionReason = "stale";
        continue;
      }
      const decision = assessIncomingFix(
        {
          accuracyM: ping.accuracyM,
          mocked: ping.mocked,
          deviceTimestampMs: captureMs,
          receivedAtMs: verdict.kind === "live" ? nowMs : captureMs,
        },
        stored
      );
      positionReason = decision.reason;
      if (decision.updatePosition) {
        stored.lat = ping.lat;
        stored.lng = ping.lng;
        stored.accuracyM = ping.accuracyM;
        stored.goodFixAtMs = captureMs;
        positionUpdated = true;
      }
    }

    let singlePingId: string | null = null;
    if (rowsToCreate.length === 1 && !isBatch) {
      const created = await prisma.technicianLocationPing.create({
        data: rowsToCreate[0] as any,
        select: { id: true },
      });
      singlePingId = created.id;
    } else if (rowsToCreate.length > 0) {
      await prisma.technicianLocationPing.createMany({ data: rowsToCreate as any });
    }

    // Offline-gap log: a live resume after >=10 min silence. Skipped
    // when this same request's backfill already filled the silence —
    // the route points are the evidence, not a gap.
    if (
      firstLiveAccepted &&
      prevLastPingAtMs != null &&
      prevLat != null &&
      prevLng != null &&
      backfillCaptureMs.length === 0
    ) {
      const elapsedMinutes = (nowMs - prevLastPingAtMs) / (1000 * 60);
      if (elapsedMinutes >= 10) {
        await prisma.offlineGapLog.create({
          data: {
            employeeId,
            gapStartAt: new Date(prevLastPingAtMs),
            gapEndAt: now,
            durationMinutes: Math.round(elapsedMinutes * 10) / 10,
            lastKnownLat: prevLat,
            lastKnownLng: prevLng,
            resumeLat: firstLiveAccepted.ping.lat,
            resumeLng: firstLiveAccepted.ping.lng,
            lastBatteryLevel: firstLiveAccepted.ping.batteryLevel,
            reason: "HEARTBEAT_TIMEOUT",
          },
        });
      }
    }

    // A gap logged at an earlier live resume stops being a gap once
    // backfill proves the phone was recording through it: delete gap
    // logs whose edges are covered by stored points (within 10 min of
    // both gap start and gap end).
    if (backfillCaptureMs.length > 0) {
      const minBackfill = Math.min(...backfillCaptureMs);
      const maxBackfill = Math.max(...backfillCaptureMs);
      const overlappingGaps = await prisma.offlineGapLog.findMany({
        where: {
          employeeId,
          gapStartAt: { lte: new Date(maxBackfill) },
          gapEndAt: { gte: new Date(minBackfill) },
        },
        select: { id: true, gapStartAt: true, gapEndAt: true },
      });
      if (overlappingGaps.length > 0) {
        const coverPings = await prisma.technicianLocationPing.findMany({
          where: {
            employeeId,
            mocked: false,
            timestamp: {
              gte: new Date(minBackfill - 10 * 60 * 1000),
              lte: new Date(maxBackfill + 10 * 60 * 1000),
            },
          },
          select: { timestamp: true },
        });
        const coverMs = coverPings.map((p) => new Date(p.timestamp).getTime());
        const coveredGapIds = overlappingGaps
          .filter((gap) => {
            const startMs = new Date(gap.gapStartAt).getTime();
            const endMs = gap.gapEndAt ? new Date(gap.gapEndAt).getTime() : null;
            if (endMs == null) return false;
            const nearStart = coverMs.some(
              (t) => t > startMs && t <= startMs + 10 * 60 * 1000
            );
            const nearEnd = coverMs.some(
              (t) => t < endMs && t >= endMs - 10 * 60 * 1000
            );
            return nearStart && nearEnd;
          })
          .map((gap) => gap.id);
        if (coveredGapIds.length > 0) {
          await prisma.offlineGapLog.deleteMany({
            where: { id: { in: coveredGapIds } },
          });
        }
      }
    }

    // Persist evolved position/contact state once.
    let employee = {
      id: currentEmployee.id,
      name: currentEmployee.name,
      lat: currentEmployee.lat,
      lng: currentEmployee.lng,
      lastPingAt: currentEmployee.lastPingAt,
    };
    const positionChanged =
      stored.lat !== currentEmployee.lat || stored.lng !== currentEmployee.lng;
    const contactChanged =
      lastPingAtMs != null &&
      (prevLastPingAtMs == null || lastPingAtMs > prevLastPingAtMs);
    // The position persist and the urgent-request read are independent —
    // run them in one parallel batch instead of two sequential round-trips
    // on every ping (500 technicians pinging every 15-45s). Ordering and
    // stored values are unchanged; neither reads the other's result.
    const persistPosition = async () => {
      if (!(positionChanged || contactChanged)) return employee;
      return prisma.employee.update({
        where: { id: employeeId },
        data: {
          ...(contactChanged ? { lastPingAt: new Date(lastPingAtMs as number) } : {}),
          ...(positionChanged
            ? {
                lat: stored.lat,
                lng: stored.lng,
                lastPingAccuracy: stored.accuracyM,
                lastGoodFixAt:
                  stored.goodFixAtMs != null ? new Date(stored.goodFixAtMs) : null,
              }
            : {}),
        },
        select: { id: true, name: true, lat: true, lng: true, lastPingAt: true },
      });
    };
    const [persistedEmployee, urgentRequests] = await Promise.all([
      persistPosition(),
      prisma.mobileAppRequest.findMany({
        where: {
          recipientId: employeeId,
          actionStatus: "pending",
          priority: { in: ["urgent", "high"] },
        },
        take: 5,
      }),
    ]);
    employee = persistedEmployee;

    return NextResponse.json({
      success: true,
      technician: employee,
      pingId: singlePingId,
      isShiftActive,
      activeJobId,
      positionUpdated,
      positionReason,
      mockedRejected: pings.some((p) => p.mocked),
      // Backfill accounting (additive; older builds ignore these).
      storedCount,
      dedupedCount,
      discardedOffShift,
      discardedTooOld,
      throttledCount,
      invalidCount,
      pendingUrgentCount: urgentRequests.length,
      urgentRequests,
      serverTime: now.toISOString(),
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
