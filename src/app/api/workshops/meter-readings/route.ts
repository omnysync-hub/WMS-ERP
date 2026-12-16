export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { resolveJobsActor, type ErpActor } from "@/lib/auth/erpActor";
import {
  workshopActionGate,
  workshopParticipantGate,
  workshopReportsGate,
} from "@/lib/auth/workshopGate";
import { pktParts } from "@/lib/pktTime";
import {
  applyBranchWhere,
  branchAccessError,
  branchErrorResponse,
  branchScopeOrError,
  branchWhere,
  safeStampBranchId,
} from "@/app/api/dashboards/_branchScope";
import {
  AutoExpenseService,
  getAutoExpenseSettings,
} from "@/lib/services/AutoExpenseService";
import {
  isVehicleAsset,
  registrationOf,
  resolveAssignedBike,
  type AssignedBike,
} from "@/lib/assignedBike";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-actor-role, x-actor-name, x-actor-id, *",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

/**
 * Bike fuel-meter readings (fleet bikes, Bikes workshop app).
 *
 * Riders submit two readings per bike per day — "morning" (start) and
 * "afternoon" (return) — each with a meter photo (data URL, the same
 * storage pattern as Job.completionPhotos) and a typed odometer value.
 *
 * `readingDate` carries date-only semantics: it is stored at UTC midnight
 * of the Pakistan calendar day the reading belongs to.
 *
 * Duplicate policy: one reading per bike + day + period. A second submit
 * is REJECTED (409) — readings are the fuel-audit record, so corrections
 * go through a manager rather than silently replacing the original.
 */

const PERIODS = ["morning", "afternoon"] as const;
type Period = (typeof PERIODS)[number];

/** Same per-photo cap JobsService.completeJob applies to proof photos. */
const MAX_PHOTO_CHARS = 2_700_000;

/** Parse a strict YYYY-MM-DD string to the UTC-midnight Date we store. */
function parseReadingDate(raw: unknown): Date | null {
  if (typeof raw !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(d.getTime()) ? null : d;
}

function dateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** UTC midnight of today's Pakistan calendar day. */
function todayReadingDate(): Date {
  const { year, month, day } = pktParts(new Date());
  return new Date(Date.UTC(year, month, day));
}

function dayRange(date: Date): { gte: Date; lt: Date } {
  return { gte: date, lt: new Date(date.getTime() + 24 * 60 * 60 * 1000) };
}

/**
 * The Employee id behind an actor: the actor id IS the Employee id for
 * mobile sessions; web sessions resolve through the `erpUserId` link.
 */
async function resolveEmployeeId(actor: ErpActor): Promise<string | null> {
  if (!actor?.id || actor.id === "anonymous") return null;
  const byId = await prisma.employee.findUnique({ where: { id: actor.id }, select: { id: true } });
  if (byId) return byId.id;
  const byUser = await prisma.employee.findUnique({
    where: { erpUserId: actor.id },
    select: { id: true },
  });
  return byUser?.id ?? null;
}

export async function POST(req: NextRequest) {
  try {
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const actor = resolved.actor;

    // Any workshop staff member can submit a reading — the submitter is the
    // rider, and their identity is recorded from the session, never the body.
    const gate = await workshopActionGate(actor, {
      workshopRoles: ["mechanic", "storekeeper", "supervisor", "manager"],
    });
    if (gate) return gate;

    const { scope, error: branchError } = await branchScopeOrError(req, actor);
    if (branchError) return branchError;

    const employeeId = await resolveEmployeeId(actor);
    if (!employeeId) {
      return NextResponse.json(
        { error: "Your account is not linked to an employee record, so a reading cannot be recorded under your name." },
        { status: 400 }
      );
    }

    const body = await req.json().catch(() => ({} as any));

    // Assigned-bike enforcement (owner's instruction, 2026-12-01): when
    // HR has assigned this rider a bike with a recorded registration,
    // that registration is the truth — the reading is stamped with it
    // whatever the client sent, so neither the current app (where the
    // field is locked) nor an old build can submit a different plate.
    // The lookup is best-effort: a failure falls back to the submitted
    // value, exactly as before this rule existed.
    let assignedRegistration: string | null = null;
    try {
      const assigned = await resolveAssignedBike(employeeId);
      assignedRegistration = assigned?.registration ?? null;
    } catch (bikeErr) {
      console.error("Assigned-bike lookup failed:", bikeErr);
      assignedRegistration = null;
    }

    const submittedRegNo =
      typeof body.bikeRegNo === "string" ? body.bikeRegNo.trim().toUpperCase() : "";
    const bikeRegNo = assignedRegistration ?? submittedRegNo;
    if (!bikeRegNo) {
      return NextResponse.json({ error: "Bike registration number is required." }, { status: 400 });
    }

    const period = typeof body.period === "string" ? body.period.trim().toLowerCase() : "";
    if (!PERIODS.includes(period as Period)) {
      return NextResponse.json(
        { error: "Period must be 'morning' or 'afternoon'." },
        { status: 400 }
      );
    }

    const odometerKm = Number(body.odometerKm);
    if (!Number.isFinite(odometerKm) || odometerKm < 0) {
      return NextResponse.json(
        { error: "Odometer reading (km) is required and must be a number of 0 or more." },
        { status: 400 }
      );
    }

    const photo = typeof body.photo === "string" ? body.photo : "";
    if (!/^(data:image\/|https?:\/\/)/i.test(photo)) {
      return NextResponse.json(
        { error: "A photo of the meter is required with every reading." },
        { status: 400 }
      );
    }
    if (photo.startsWith("data:image/") && photo.length > MAX_PHOTO_CHARS) {
      return NextResponse.json(
        { error: "The meter photo is too large (must be smaller than 2 MB). Retake it and retry." },
        { status: 400 }
      );
    }

    let readingDate = todayReadingDate();
    if (body.readingDate != null && body.readingDate !== "") {
      const parsed = parseReadingDate(body.readingDate);
      if (!parsed) {
        return NextResponse.json(
          { error: "readingDate must be in YYYY-MM-DD format." },
          { status: 400 }
        );
      }
      readingDate = parsed;
    }

    const range = dayRange(readingDate);
    const existing = await prisma.bikeMeterReading.findFirst({
      where: {
        bikeRegNo,
        period,
        readingDate: { gte: range.gte, lt: range.lt },
      },
      include: { employee: { select: { name: true } } },
    });
    if (existing) {
      return NextResponse.json(
        {
          error: `A ${period} reading for bike ${bikeRegNo} on ${dateKey(readingDate)} has already been submitted by ${existing.employee?.name || "another rider"}. If it is wrong, ask a manager to correct it.`,
          code: "DUPLICATE_READING",
        },
        { status: 409 }
      );
    }

    try {
      const created = await prisma.bikeMeterReading.create({
        data: {
          bikeRegNo,
          employeeId,
          readingDate,
          period,
          odometerKm,
          photo,
          branchId: safeStampBranchId(scope),
        },
        include: { employee: { select: { id: true, name: true } } },
      });
      // Auto petrol expense (2026-11-30): a new/changed reading reconciles
      // this bike+day's petrol claim, and — because today's ending reading
      // is tomorrow's starting reading — tomorrow's as well. A sync failure
      // must never fail the reading submission itself.
      try {
        await AutoExpenseService.syncPetrolForBikeDay(bikeRegNo, dateKey(readingDate));
        const nextDay = new Date(readingDate.getTime() + 24 * 60 * 60 * 1000);
        await AutoExpenseService.syncPetrolForBikeDay(bikeRegNo, dateKey(nextDay));
      } catch (syncErr) {
        console.error("Meter reading saved but petrol sync failed:", syncErr);
      }
      return NextResponse.json(
        { success: true, data: created, assignedRegistration },
        { status: 201 }
      );
    } catch (err: any) {
      if (err?.code === "P2002") {
        return NextResponse.json(
          {
            error: `A ${period} reading for bike ${bikeRegNo} on ${dateKey(readingDate)} has already been submitted. If it is wrong, ask a manager to correct it.`,
            code: "DUPLICATE_READING",
          },
          { status: 409 }
        );
      }
      throw err;
    }
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("POST /api/workshops/meter-readings error:", err);
    return NextResponse.json(
      { error: err.message || "Failed to save the meter reading" },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  try {
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const actor = resolved.actor;

    const participantGate = await workshopParticipantGate(actor);
    if (participantGate) return participantGate;

    const { scope, error: branchError } = await branchScopeOrError(req, actor);
    if (branchError) return branchError;
    const bw = branchWhere(scope);

    const { searchParams } = new URL(req.url);

    let readingDate = todayReadingDate();
    const rawDate = searchParams.get("date");
    if (rawDate) {
      const parsed = parseReadingDate(rawDate);
      if (!parsed) {
        return NextResponse.json(
          { error: "date must be in YYYY-MM-DD format." },
          { status: 400 }
        );
      }
      readingDate = parsed;
    }

    const bikeFilter = (searchParams.get("bikeRegNo") || "").trim().toUpperCase();

    // Reviewers (ERP admin / manager, or jobs.reports holders) see every
    // bike; everyone else sees only their own submissions.
    const isReviewer = workshopReportsGate(actor) === null;

    const where: any = { readingDate: dayRange(readingDate) };
    applyBranchWhere(where, scope);
    if (bikeFilter) where.bikeRegNo = bikeFilter;
    if (!isReviewer) {
      const employeeId = await resolveEmployeeId(actor);
      where.employeeId = employeeId ?? "__none__";
    }

    const readings = await prisma.bikeMeterReading.findMany({
      where,
      include: { employee: { select: { id: true, name: true } } },
      orderBy: [{ bikeRegNo: "asc" }, { createdAt: "asc" }],
    });

    // Per-bike day summary from submitted readings; the registered-fleet
    // merge below adds bikes with no readings at all for reviewers.
    const byBike = new Map<string, { morning: any | null; afternoon: any | null }>();
    for (const r of readings) {
      const entry = byBike.get(r.bikeRegNo) ?? { morning: null, afternoon: null };
      if (r.period === "morning") entry.morning = r;
      else if (r.period === "afternoon") entry.afternoon = r;
      byBike.set(r.bikeRegNo, entry);
    }

    // Carry-forward (2026-11-30): when a bike has no morning reading, its
    // starting reading is yesterday's afternoon (ending) reading. The
    // rider can still submit an explicit morning reading to override it —
    // the morning record always wins when present.
    const { petrolPerKm } = await getAutoExpenseSettings();
    const suggestedStarts = await AutoExpenseService.suggestedStarts(
      dateKey(readingDate),
      isReviewer ? null : await resolveEmployeeId(actor)
    );

    // Fleet register (client batch 2026-12-12): registered bikes are the
    // vehicle assets in HRM → Assets (registration recorded there since
    // 2026-12-01, rider assigned there). Reviewers see EVERY registered
    // bike for the day — including one with no readings at all, flagged
    // missing morning + afternoon — with its assigned rider, instead of
    // only the bikes that happened to submit. A reading submitted under
    // a plate with no registered asset still shows (registered: false).
    interface RegisteredBike {
      assetId: string;
      assetName: string;
      assetTag: string;
      registration: string | null;
      assignedRider: { id: string; name: string } | null;
    }
    const registeredByReg = new Map<string, RegisteredBike>();
    const registeredWithoutReg: RegisteredBike[] = [];
    let riders: Array<{ id: string; name: string; role: string }> = [];
    if (isReviewer) {
      const [assets, employees] = await Promise.all([
        prisma.asset.findMany({ where: bw, orderBy: { createdAt: "asc" } }),
        prisma.employee.findMany({
          where: { active: true, ...bw },
          select: { id: true, name: true, role: true },
          orderBy: { name: "asc" },
          take: 500,
        }),
      ]);
      riders = employees;
      const riderNameById = new Map(employees.map((e) => [e.id, e.name]));
      // Open assignment rows are the current holder; currentEmployeeId
      // mirrors it. Prefer the open row, fall back to the mirror.
      const openAssignments = await prisma.assetAssignment.findMany({
        where: { returnedAt: null },
        select: { assetId: true, employeeId: true },
        orderBy: { assignedAt: "desc" },
      });
      const holderByAsset = new Map<string, string>();
      for (const a of openAssignments) {
        if (!holderByAsset.has(a.assetId)) holderByAsset.set(a.assetId, a.employeeId);
      }
      for (const asset of assets.filter(isVehicleAsset)) {
        const registration = registrationOf(asset);
        const holderId = holderByAsset.get(asset.id) || asset.currentEmployeeId || null;
        const entry: RegisteredBike = {
          assetId: asset.id,
          assetName: asset.name,
          assetTag: asset.tag,
          registration,
          assignedRider: holderId
            ? { id: holderId, name: riderNameById.get(holderId) || "Employee" }
            : null,
        };
        if (registration) {
          if (!registeredByReg.has(registration)) registeredByReg.set(registration, entry);
        } else {
          registeredWithoutReg.push(entry);
        }
      }
    }

    const bikeDay = (
      bikeRegNo: string,
      entry: { morning: any | null; afternoon: any | null },
      registered: RegisteredBike | null
    ) => {
      const missing = PERIODS.filter((p) => !entry[p]);
      const carriedStartKm =
        !entry.morning && suggestedStarts[bikeRegNo] != null
          ? suggestedStarts[bikeRegNo]
          : null;
      const startKm = entry.morning?.odometerKm ?? carriedStartKm;
      const distanceKm =
        entry.afternoon && startKm != null && entry.afternoon.odometerKm >= startKm
          ? Math.round((entry.afternoon.odometerKm - startKm) * 10) / 10
          : null;
      const petrolAmount =
        distanceKm != null && distanceKm > 0 && petrolPerKm > 0
          ? Math.round(distanceKm * petrolPerKm * 100) / 100
          : null;
      return {
        bikeRegNo,
        morning: entry.morning,
        afternoon: entry.afternoon,
        startKm,
        carriedStartKm,
        distanceKm,
        petrolRatePerKm: petrolPerKm || null,
        petrolAmount,
        missing,
        registered: Boolean(registered),
        assetId: registered?.assetId ?? null,
        assetName: registered?.assetName ?? null,
        assetTag: registered?.assetTag ?? null,
        assignedRider: registered?.assignedRider ?? null,
      };
    };

    const bikes = Array.from(byBike.entries()).map(([bikeRegNo, entry]) =>
      bikeDay(bikeRegNo, entry, registeredByReg.get(bikeRegNo) ?? null)
    );
    if (isReviewer) {
      // Registered bikes with no readings today still appear, flagged
      // missing both readings (respecting the plate filter when given).
      for (const [registration, registered] of registeredByReg) {
        if (byBike.has(registration)) continue;
        if (bikeFilter && registration !== bikeFilter) continue;
        bikes.push(bikeDay(registration, { morning: null, afternoon: null }, registered));
      }
      // Registered vehicles whose registration was never recorded: shown
      // honestly so HR can record it — readings cannot match them yet.
      if (!bikeFilter) {
        for (const registered of registeredWithoutReg) {
          bikes.push({
            ...bikeDay(registered.assetTag, { morning: null, afternoon: null }, registered),
            bikeRegNo: registered.assetTag,
            registrationMissing: true,
          } as any);
        }
      }
      bikes.sort((a, b) => a.bikeRegNo.localeCompare(b.bikeRegNo));
    }

    // Carry-forward starts are computed company-wide by plate; in a
    // single-branch view only expose plates visible in this branch.
    const visibleSuggestedStarts =
      scope.mode === "all"
        ? suggestedStarts
        : Object.fromEntries(
            Object.entries(suggestedStarts).filter(([reg]) =>
              bikes.some((b) => b.bikeRegNo === reg)
            )
          );

    const missing = bikes
      .filter((b) => b.missing.length > 0)
      .map((b) => ({ bikeRegNo: b.bikeRegNo, missing: b.missing }));

    // The caller's own HR-assigned bike (HRM → Assets), so the app can
    // pre-fill the registration instead of the rider typing it. Purely
    // additive and best-effort: any failure leaves it null and the
    // readings payload is served exactly as before.
    let assignedBike: AssignedBike | null = null;
    try {
      const callerEmployeeId = await resolveEmployeeId(actor);
      if (callerEmployeeId) {
        assignedBike = await resolveAssignedBike(callerEmployeeId);
      }
    } catch (bikeErr) {
      console.error("Assigned-bike lookup failed:", bikeErr);
      assignedBike = null;
    }

    return NextResponse.json({
      success: true,
      date: dateKey(readingDate),
      count: readings.length,
      data: readings,
      bikes,
      missing,
      suggestedStarts: visibleSuggestedStarts,
      petrolRatePerKm: petrolPerKm || null,
      assignedBike,
      // Reviewer-only: employees for the assign-rider picker on the
      // readings screen (assignment itself goes through the existing
      // POST /api/hrm/assets assign action).
      riders,
    });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("GET /api/workshops/meter-readings error:", err);
    return NextResponse.json(
      { error: err.message || "Failed to load meter readings" },
      { status: 500 }
    );
  }
}

/**
 * Manager correction of a submitted reading (2026-11-30). Readings stay
 * immutable for riders (duplicates are rejected at POST); reviewers
 * (admin / manager / jobs.reports — the same gate as the review page)
 * may correct a wrong odometer value here. Correcting a reading
 * reconciles the auto petrol expense for that bike+day — and the next
 * day, whose starting reading this one may feed — unless the expense
 * is already paid, in which case AutoExpenseService leaves it locked.
 */
export async function PATCH(req: NextRequest) {
  try {
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const actor = resolved.actor;

    const gate = workshopReportsGate(actor);
    if (gate) return gate;

    const { scope, error: branchError } = await branchScopeOrError(req, actor);
    if (branchError) return branchError;

    const body = await req.json().catch(() => ({} as any));
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) {
      return NextResponse.json({ error: "Reading id is required." }, { status: 400 });
    }
    const odometerKm = Number(body.odometerKm);
    if (!Number.isFinite(odometerKm) || odometerKm < 0) {
      return NextResponse.json(
        { error: "Odometer reading (km) must be a number of 0 or more." },
        { status: 400 }
      );
    }

    const existing = await prisma.bikeMeterReading.findUnique({ where: { id } });
    if (!existing) {
      return NextResponse.json({ error: "Reading not found." }, { status: 404 });
    }
    const branchDenied = branchAccessError(scope, (existing as any).branchId);
    if (branchDenied) return branchDenied;

    const updated = await prisma.bikeMeterReading.update({
      where: { id },
      data: { odometerKm },
      include: { employee: { select: { id: true, name: true } } },
    });

    try {
      const day = dateKey(existing.readingDate);
      await AutoExpenseService.syncPetrolForBikeDay(existing.bikeRegNo, day);
      const nextDay = new Date(existing.readingDate.getTime() + 24 * 60 * 60 * 1000);
      await AutoExpenseService.syncPetrolForBikeDay(existing.bikeRegNo, dateKey(nextDay));
    } catch (syncErr) {
      console.error("Reading corrected but petrol sync failed:", syncErr);
    }

    return NextResponse.json({ success: true, data: updated });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    console.error("PATCH /api/workshops/meter-readings error:", err);
    return NextResponse.json(
      { error: err.message || "Failed to correct the meter reading" },
      { status: 500 }
    );
  }
}
