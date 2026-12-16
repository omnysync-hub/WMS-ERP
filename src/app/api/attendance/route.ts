export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { AttendanceService } from "@/lib/services/AttendanceService";
import { UnifiedAttendanceService } from "@/lib/services/UnifiedAttendanceService";
import { comparePassword, resolveCaller } from "@/lib/auth/mobileAuth";
import { requirePermission } from "@/lib/auth/erpActor";
import { AutoExpenseService } from "@/lib/services/AutoExpenseService";
import { pktDateString } from "@/lib/pktTime";
import {
  branchAccessResponse,
  scopeForActor,
  withBranch,
  type BranchScope,
} from "@/lib/payrollBranchScope";

const BACKUP_VERIFY_MAX_ATTEMPTS = 5;
const BACKUP_VERIFY_LOCK_MS = 15 * 60 * 1000;

/**
 * Attendance Verification & Audit API
 * Handles:
 * - GET: Fetch logs, flagged-for-review items, active geofence zones, and active employee roster
 * - POST: Submits biometric/geofenced punch with server-side validation & velocity jump detection
 * - PATCH: Administrator action to review, approve, or dismiss flagged attendance logs
 */

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    let employeeId = searchParams.get("employeeId") || undefined;
    const flaggedOnly = searchParams.get("flagged") === "true";
    const requestedLimit = Number(searchParams.get("limit") || "50");
    const limit = Number.isFinite(requestedLimit) ? Math.min(200, Math.max(1, Math.trunc(requestedLimit))) : 50;

    const auth = req.headers.get("authorization") || "";
    const isMobile = auth.startsWith("Bearer ");
    const caller = isMobile ? await resolveCaller(req) : null;
    if (isMobile && !caller) {
      return NextResponse.json({ error: "Valid session required." }, { status: 401 });
    }
    let scope: BranchScope | null = null;
    if (!isMobile) {
      const gate = requirePermission(req, "hrm.attendance");
      if (gate.error) return gate.error;
      const scoped = await scopeForActor(req, gate.actor as never);
      if (scoped.error) return scoped.error;
      scope = scoped.scope;
    } else if (caller?.isAdminOrHr && (caller as any).branchId) {
      // Mobile admin/HR locked to a branch sees only that branch.
      const scoped = await scopeForActor(req, caller as never);
      if (scoped.error) return scoped.error;
      scope = scoped.scope;
    }
    if (isMobile && caller && !caller.isAdminOrHr) {
      if (employeeId && employeeId !== caller.id) {
        return NextResponse.json({ error: "You can only view your own attendance." }, { status: 403 });
      }
      employeeId = caller.id;
    }

    const where: any = {};
    if (employeeId) where.employeeId = employeeId;
    if (flaggedOnly) where.flaggedForReview = true;
    const logWhere = scope ? withBranch(where, scope) : where;

    const [logs, flaggedCount, zones, employees] = await Promise.all([
      prisma.attendanceLog.findMany({
        where: logWhere,
        include: {
          employee: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
              department: true,
              designation: true,
            },
          },
          geofenceZone: true,
        },
        orderBy: { timestamp: "desc" },
        take: limit,
      }),
      prisma.attendanceLog.count({
        where: scope
          ? withBranch(
              { flaggedForReview: true, ...(employeeId ? { employeeId } : {}) },
              scope
            )
          : { flaggedForReview: true, ...(employeeId ? { employeeId } : {}) },
      }),
      prisma.geofenceZone.findMany({
        where: scope ? withBranch({}, scope) : undefined,
        orderBy: { name: "asc" },
      }),
      prisma.employee.findMany({
        where: scope
          ? withBranch(
              { active: true, ...(isMobile && caller && !caller.isAdminOrHr ? { id: caller.id } : {}) },
              scope
            )
          : { active: true, ...(isMobile && caller && !caller.isAdminOrHr ? { id: caller.id } : {}) },
        select: {
          id: true,
          name: true,
          role: true,
          department: true,
          designation: true,
          faceEnrolled: true,
        },
        orderBy: { name: "asc" },
      }),
    ]);

    // Merge mapped biometric device punches (DevicePunch) into the history
    // alongside the app logs, each entry carrying a `source` marker
    // ("app" | "machine"). The flagged-review queue stays app-logs-only:
    // device punches have no flag workflow.
    let historyLogs: any[] = logs;
    if (!flaggedOnly) {
      const devicePunches = await prisma.devicePunch.findMany({
        where: scope
          ? withBranch(
              { employeeId: employeeId ? employeeId : { not: null } },
              scope
            )
          : { employeeId: employeeId ? employeeId : { not: null } },
        orderBy: { punchTime: "desc" },
        take: limit,
      });
      historyLogs = UnifiedAttendanceService.mergeIntoHistoryLogs(
        logs,
        devicePunches
      ).slice(0, limit);
    }

    return NextResponse.json({
      logs: historyLogs,
      flaggedCount,
      zones,
      employees,
    });
  } catch (err: any) {
    return (
      branchAccessResponse(err) ??
      NextResponse.json({ error: err.message }, { status: 500 })
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    // QA 2026-12-14 (P3): flag approval is a WEB action (PATCH below,
    // hrm.attendance), but clients posting {action:"approve"} here hit
    // the mobile-punch auth and got 401 even when signed in with the
    // attendance permission. Route approve/dismiss to the same gate +
    // service as PATCH; punch submissions are unchanged.
    if (body?.action === "approve" || body?.action === "dismiss") {
      const gate = requirePermission(req, "hrm.attendance");
      if (gate.error) return gate.error;
      const scoped = await scopeForActor(req, gate.actor as never);
      if (scoped.error) return scoped.error;
      const logId = body.logId || body.id;
      if (!logId) {
        return NextResponse.json(
          { error: "logId is required to resolve attendance flag." },
          { status: 400 }
        );
      }
      const updated = await AttendanceService.resolveFlaggedLog({
        logId,
        resolvedBy: gate.actor.name,
        notes: body.notes,
        action: body.action === "dismiss" ? "dismiss" : "approve",
        scope: scoped.scope,
      });
      return NextResponse.json({
        success: true,
        message: `Attendance flag ${body.action === "approve" ? "approved" : "dismissed"} successfully.`,
        log: updated,
      });
    }
    const caller = await resolveCaller(req);
    if (!caller) {
      return NextResponse.json(
        {
          status: "rejected",
          code: "UNAUTHORIZED",
          message: "Authentication required. Missing or invalid authorization credentials.",
        },
        { status: 401 }
      );
    }

    const {
      employeeId,
      geofenceZoneId,
      lat,
      lng,
      timestamp,
      faceMatchScore,
      livenessScore,
      deviceId,
      notes,
      punchType,
      backupPassword,
    } = body;
    // GPS fix quality reported by the app (pinpoint capture): the fix's
    // true accuracy radius + the OS mock-location flag. Older builds send
    // neither — both stay undefined and no quality flag is raised.
    const gpsAccuracyM =
      body.accuracy === undefined || body.accuracy === null
        ? undefined
        : Number(body.accuracy);
    const gpsMocked = body.mocked === true;

    if (!employeeId || lat === undefined || lng === undefined) {
      return NextResponse.json(
        {
          status: "rejected",
          code: "MISSING_REQUIRED_FIELDS",
          message: "employeeId, lat, and lng are required fields.",
        },
        { status: 400 }
      );
    }

    if (caller.id !== employeeId && !caller.isAdminOrHr) {
      return NextResponse.json(
        {
          status: "rejected",
          code: "FORBIDDEN",
          message: "You are not authorized to submit attendance records for another employee.",
        },
        { status: 403 }
      );
    }

    let backupVerified = false;
    if (backupPassword !== undefined) {
      if (caller.id !== employeeId) {
        return NextResponse.json(
          {
            status: "rejected",
            code: "BACKUP_VERIFY_FORBIDDEN",
            message: "Backup verification can only be used for your own check-in.",
          },
          { status: 403 }
        );
      }

      const employee = await prisma.employee.findUnique({
        where: { id: employeeId },
        select: {
          mobilePasswordHash: true,
          failedLoginAttempts: true,
          lockedUntil: true,
        },
      });
      const now = new Date();
      if (employee?.lockedUntil && employee.lockedUntil > now) {
        return NextResponse.json(
          {
            status: "rejected",
            code: "BACKUP_VERIFY_LOCKED",
            message: "Too many incorrect attempts. Wait 15 minutes, then try again.",
          },
          { status: 429 }
        );
      }
      if (!employee?.mobilePasswordHash || typeof backupPassword !== "string") {
        return NextResponse.json(
          {
            status: "rejected",
            code: "BACKUP_VERIFY_UNAVAILABLE",
            message: "Backup verification is unavailable. Ask your administrator for help.",
          },
          { status: 400 }
        );
      }

      backupVerified = await comparePassword(backupPassword, employee.mobilePasswordHash);
      if (!backupVerified) {
        const attempts = (employee.failedLoginAttempts || 0) + 1;
        const shouldLock = attempts >= BACKUP_VERIFY_MAX_ATTEMPTS;
        await prisma.employee.update({
          where: { id: employeeId },
          data: {
            failedLoginAttempts: shouldLock ? 0 : attempts,
            lockedUntil: shouldLock ? new Date(now.getTime() + BACKUP_VERIFY_LOCK_MS) : null,
          },
        });
        return NextResponse.json(
          {
            status: "rejected",
            code: shouldLock ? "BACKUP_VERIFY_LOCKED" : "BACKUP_VERIFY_FAILED",
            message: shouldLock
              ? "Too many incorrect attempts. Wait 15 minutes, then try again."
              : "That work password is incorrect.",
          },
          { status: shouldLock ? 429 : 401 }
        );
      }

      await prisma.employee.update({
        where: { id: employeeId },
        data: { failedLoginAttempts: 0, lockedUntil: null },
      });
    }

    const result = await AttendanceService.validateAndRecordAttendance({
      employeeId,
      geofenceZoneId,
      lat: Number(lat),
      lng: Number(lng),
      timestamp,
      faceMatchScore: faceMatchScore !== undefined ? Number(faceMatchScore) : undefined,
      livenessScore: livenessScore !== undefined && livenessScore !== null ? Number(livenessScore) : undefined,
      deviceId,
      notes,
      punchType: punchType === "CHECK_OUT" ? "CHECK_OUT" : "CHECK_IN",
      backupVerified,
      gpsAccuracyM:
        gpsAccuracyM !== undefined && Number.isFinite(gpsAccuracyM) ? gpsAccuracyM : undefined,
      gpsMocked,
    });

    if (result.status === "rejected") {
      return NextResponse.json(result, { status: 400 });
    }

    // A recorded punch establishes (or confirms) this technician's
    // presence for today — reconcile today's auto food/petrol now, so
    // his auto expenses exist from the moment he is present instead of
    // appearing only when an office screen is opened later. The
    // service never throws, so a sync problem can't fail the punch.
    await AutoExpenseService.syncAutoExpensesForDay(pktDateString(new Date()));

    return NextResponse.json(result, { status: 200 });
  } catch (err: any) {
    return NextResponse.json(
      {
        status: "rejected",
        code: "SERVER_ERROR",
        message: err.message,
      },
      { status: 500 }
    );
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.attendance");
    if (gate.error) return gate.error;
    const scoped = await scopeForActor(req, gate.actor as never);
    if (scoped.error) return scoped.error;
    const body = await req.json();
    const { logId, notes, action = "approve" } = body;

    if (!logId) {
      return NextResponse.json(
        { error: "logId is required to resolve attendance flag." },
        { status: 400 }
      );
    }

    const updated = await AttendanceService.resolveFlaggedLog({
      logId,
      resolvedBy: gate.actor.name,
      notes,
      action: action === "dismiss" ? "dismiss" : "approve",
      scope: scoped.scope,
    });

    return NextResponse.json({
      success: true,
      message: `Attendance flag ${action === "approve" ? "approved" : "dismissed"} successfully.`,
      log: updated,
    });
  } catch (err: any) {
    return (
      branchAccessResponse(err) ??
      NextResponse.json({ error: err.message }, { status: 400 })
    );
  }
}
