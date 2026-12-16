export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/apiError";
import { prisma } from "@/lib/prisma";
import { resolveCaller } from "@/lib/auth/mobileAuth";
import { requirePermission } from "@/lib/auth/erpActor";
import { isSloppyAccuracy } from "@/lib/locationIntegrity";
import { AutoExpenseService } from "@/lib/services/AutoExpenseService";
import { pktDateString } from "@/lib/pktTime";
import {
  assertBranchAccess,
  branchAccessResponse,
  scopeForActor,
  stampForEmployee,
  withEmployeeBranch,
} from "@/lib/payrollBranchScope";

/**
 * Attendance correction requests (2026-12-01, B3).
 *
 * POST  — mobile (Bearer) employee files a correction against ONE of their
 *         own punches. The original AttendanceLog is NEVER mutated by a
 *         request; the request lands as status "pending" and
 *         flaggedForReview = true for office/HR review.
 * GET   — HR/office list (hrm.attendance), pending by default.
 * PATCH — HR/office decision (hrm.attendance), mirroring the flagged-log
 *         resolution in PATCH /api/attendance: approve creates the corrected
 *         punch as its OWN AttendanceLog row (notes carry the [CHECK_IN] /
 *         [CHECK_OUT] prefix convention) referencing this request, and marks
 *         the original superseded through its flag-resolution fields
 *         (flagResolvedAt / flagResolvedBy / flagResolutionNotes, result
 *         "superseded") — the original punch data itself is untouched.
 *         Dismiss leaves the original completely untouched.
 */

export async function POST(req: NextRequest) {
  try {
    const caller = await resolveCaller(req);
    if (!caller) {
      return NextResponse.json({ error: "Valid session required." }, { status: 401 });
    }

    const body = await req.json();
    const { employeeId, originalLogId, requestedPunchType, reason } = body || {};

    // Self only: a correction can only be filed by the employee it belongs to.
    if (!employeeId || employeeId !== caller.id) {
      return NextResponse.json(
        { error: "You can only request a correction for your own attendance." },
        { status: 403 }
      );
    }
    if (!originalLogId) {
      return NextResponse.json({ error: "originalLogId is required." }, { status: 400 });
    }
    if (requestedPunchType !== "CHECK_IN" && requestedPunchType !== "CHECK_OUT") {
      return NextResponse.json(
        { error: "requestedPunchType must be CHECK_IN or CHECK_OUT." },
        { status: 400 }
      );
    }
    const cleanReason = typeof reason === "string" ? reason.trim() : "";
    if (!cleanReason) {
      return NextResponse.json({ error: "A reason for the correction is required." }, { status: 400 });
    }

    const original = await prisma.attendanceLog.findUnique({
      where: { id: originalLogId },
      select: { id: true, employeeId: true },
    });
    if (!original) {
      return NextResponse.json({ error: "Original attendance log not found." }, { status: 404 });
    }
    if (original.employeeId !== caller.id) {
      return NextResponse.json(
        { error: "That punch does not belong to you." },
        { status: 403 }
      );
    }

    // One open request per punch: a second pending request for the same log
    // would double-book the HR queue and could double-apply on approval.
    const existingPending = await prisma.attendanceCorrectionRequest.findFirst({
      where: { originalLogId, status: "pending" },
      select: { id: true },
    });
    if (existingPending) {
      return NextResponse.json(
        { error: "A correction for this punch is already pending review." },
        { status: 409 }
      );
    }

    // Same GPS-integrity rules as a normal punch (AttendanceService punch
    // path + locationIntegrity): a mocked fix is not trusted, and a fix
    // sloppier than the good-fix bar cannot prove presence. On a punch these
    // raise flag reasons; the correction request carries them the same way.
    const accuracy =
      body.accuracy === undefined || body.accuracy === null ? null : Number(body.accuracy);
    const mocked = body.mocked === true;
    const flagReasons: string[] = [];
    if (mocked) {
      flagReasons.push("Device reported a MOCKED (fake) GPS location for this punch — position not trusted.");
    } else if (isSloppyAccuracy(accuracy)) {
      flagReasons.push(
        `GPS fix for this punch was imprecise (±${Math.round(accuracy as number)} m) — presence at the exact site is not proven.`
      );
    }

    const requestedTimestamp = body.timestamp ? new Date(body.timestamp) : new Date();
    if (Number.isNaN(requestedTimestamp.getTime())) {
      return NextResponse.json({ error: "Invalid timestamp." }, { status: 400 });
    }

    const created = await prisma.attendanceCorrectionRequest.create({
      data: {
        employeeId: caller.id,
        originalLogId,
        requestedPunchType,
        reason: cleanReason,
        requestedTimestamp,
        lat: body.lat === undefined || body.lat === null ? null : Number(body.lat),
        lng: body.lng === undefined || body.lng === null ? null : Number(body.lng),
        accuracy: accuracy !== null && Number.isFinite(accuracy) ? accuracy : null,
        mocked,
        deviceId: body.deviceId || null,
        status: "pending",
        flaggedForReview: true,
        flagReason: flagReasons.length > 0 ? flagReasons.join(" | ") : null,
      },
    });

    return NextResponse.json(created, { status: 201 });
  } catch (err: any) {
    return branchAccessResponse(err) ?? apiErrorResponse(err, "/api/attendance/corrections");
  }
}

export async function GET(req: NextRequest) {
  const gate = requirePermission(req, "hrm.attendance");
  if (gate.error) return gate.error;
  try {
    const scoped = await scopeForActor(req, gate.actor as never);
    if (scoped.error) return scoped.error;
    const { searchParams } = new URL(req.url);
    const status = searchParams.get("status") || "pending";
    const requestedLimit = Number(searchParams.get("limit") || "50");
    const limit = Number.isFinite(requestedLimit) ? Math.min(200, Math.max(1, Math.trunc(requestedLimit))) : 50;

    const requests = await prisma.attendanceCorrectionRequest.findMany({
      // No branchId column on corrections: scope through the employee.
      where: withEmployeeBranch(status === "all" ? {} : { status }, scoped.scope),
      include: {
        employee: { select: { id: true, name: true, role: true, department: true, designation: true } },
        originalLog: true,
        correctedLog: { select: { id: true, timestamp: true, result: true, notes: true } },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });

    return NextResponse.json({ requests, count: requests.length });
  } catch (err: any) {
    return branchAccessResponse(err) ?? apiErrorResponse(err, "/api/attendance/corrections");
  }
}

export async function PATCH(req: NextRequest) {
  const gate = requirePermission(req, "hrm.attendance");
  if (gate.error) return gate.error;
  try {
    const scoped = await scopeForActor(req, gate.actor as never);
    if (scoped.error) return scoped.error;
    const scope = scoped.scope;
    const body = await req.json();
    const requestId = body.id || body.requestId;
    const action = body.action === "dismiss" ? "dismiss" : body.action === "approve" ? "approve" : null;
    if (!requestId) {
      return NextResponse.json({ error: "id (correction request id) is required." }, { status: 400 });
    }
    if (!action) {
      return NextResponse.json({ error: "action must be 'approve' or 'dismiss'." }, { status: 400 });
    }
    const note = typeof body.notes === "string" ? body.notes : typeof body.note === "string" ? body.note : "";
    const decidedBy = gate.actor.name || "HR";

    const result = await prisma.$transaction(async (tx) => {
      const request = await tx.attendanceCorrectionRequest.findUnique({
        where: { id: requestId },
        include: {
          originalLog: true,
          employee: { select: { branchId: true } },
        },
      });
      if (!request) throw new Error("Correction request not found.");
      assertBranchAccess(
        scope,
        (request.originalLog as any).branchId ?? request.employee?.branchId,
        "This correction request"
      );
      if (request.status !== "pending") {
        throw new Error(`Correction request is already ${request.status}.`);
      }

      if (action === "dismiss") {
        const dismissed = await tx.attendanceCorrectionRequest.update({
          where: { id: requestId },
          data: {
            status: "dismissed",
            flaggedForReview: false,
            decidedBy,
            decidedAt: new Date(),
            decisionNote: note || "Dismissed by administrator",
          },
        });
        return { request: dismissed, correctedLog: null };
      }

      // Approve: record the corrected punch as its OWN row (same conventions
      // as a normal punch: [CHECK_IN]/[CHECK_OUT] notes prefix, resolution
      // fields filled), referencing this correction request. The original
      // row's punch data is never edited — it is only marked superseded.
      const original = request.originalLog;
      const punchPrefix = request.requestedPunchType === "CHECK_OUT" ? "[CHECK_OUT]" : "[CHECK_IN]";
      const correctedLog = await tx.attendanceLog.create({
        data: {
          branchId:
            (original as any).branchId ??
            (await stampForEmployee(request.employee?.branchId)),
          employeeId: request.employeeId,
          timestamp: request.requestedTimestamp,
          faceMatchScore: original.faceMatchScore,
          livenessScore: original.livenessScore,
          lat: request.lat ?? original.lat,
          lng: request.lng ?? original.lng,
          geofenceZoneId: original.geofenceZoneId,
          deviceId: request.deviceId || original.deviceId,
          withinGeofence: original.withinGeofence,
          flaggedForReview: false,
          flagResolvedAt: new Date(),
          flagResolvedBy: decidedBy,
          flagResolutionNotes: `[APPROVE] Correction of log ${original.id} (request ${request.id}): ${note || request.reason}`,
          result: "pass",
          notes: `${punchPrefix} [Correction of log ${original.id} via request ${request.id}] ${request.reason}`,
          correctionOfRequestId: request.id,
        },
      });

      await tx.attendanceLog.update({
        where: { id: original.id },
        data: {
          flaggedForReview: false,
          flagResolvedAt: new Date(),
          flagResolvedBy: decidedBy,
          flagResolutionNotes: `[SUPERSEDED] Replaced by corrected punch ${correctedLog.id} (correction request ${request.id})`,
          result: "superseded",
        },
      });

      const approved = await tx.attendanceCorrectionRequest.update({
        where: { id: requestId },
        data: {
          status: "approved",
          flaggedForReview: false,
          decidedBy,
          decidedAt: new Date(),
          decisionNote: note || "Approved by administrator",
        },
        include: { correctedLog: { select: { id: true, timestamp: true, result: true, notes: true } } },
      });
      return { request: approved, correctedLog };
    });

    // An approved correction changes that day's presence picture (a
    // check-in created or superseded) — reconcile the corrected day's
    // auto food/petrol so the claims match the corrected record. The
    // service never throws.
    if (action === "approve" && result.correctedLog?.timestamp) {
      await AutoExpenseService.syncAutoExpensesForDay(
        pktDateString(new Date(result.correctedLog.timestamp))
      );
    }

    return NextResponse.json({
      success: true,
      message: `Correction request ${action === "approve" ? "approved" : "dismissed"} successfully.`,
      ...result,
    });
  } catch (err: any) {
    return branchAccessResponse(err) ?? apiErrorResponse(err, "PATCH /api/attendance/corrections");
  }
}
