export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { corsHeadersFor } from "@/lib/cors";
import { prisma } from "@/lib/prisma";
import { resolveJobsActor, type ErpActor } from "@/lib/auth/erpActor";
import {
  workshopActionGate,
  workshopParticipantGate,
  workshopReportsGate,
} from "@/lib/auth/workshopGate";
import { pktParts } from "@/lib/pktTime";
import {
  AutoExpenseService,
  getAutoExpenseSettings,
} from "@/lib/services/AutoExpenseService";
import { HrmService } from "@/lib/services/HrmService";
import { AuditService } from "@/lib/services/AuditService";
import {
  isVehicleAsset,
  registrationOf,
  resolveAssignedBike,
  type AssignedBike,
} from "@/lib/assignedBike";


export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(req) });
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
 *
 * Client rule (2026-12-30 voice notes): the evening (afternoon) reading
 * IS next morning's starting reading, so going forward the rider only
 * uploads the evening reading — the morning start auto-carries from
 * yesterday's evening (a morning submit is still accepted for old app
 * builds / a bike's first-ever day). When a reading is wrong (e.g.
 * morning 1100, evening typed 2100 = 1000 km instead of 1200 = 100 km)
 * the ACCOUNTANT (or manager/admin) reverses it here; the rider then
 * re-enters the corrected reading in the app. Reversal is audit-logged
 * and reconciles auto petrol for the day + next day; it is refused
 * once that petrol money is already paid/accrued.
 */

const PERIODS = ["morning", "afternoon"] as const;
type Period = (typeof PERIODS)[number];

/** Accountant reviews + reverses meter readings (client 2026-12-30);
 *  scoped to THIS endpoint only — workshops gates stay unchanged. */
function isAccountant(actor: ErpActor): boolean {
  return (actor?.role || "").toLowerCase() === "accountant";
}

/** Same per-photo cap JobsService.completeJob applies to proof photos. */
const MAX_PHOTO_CHARS = 2_700_000;

/** Parse a strict YYYY-MM-DD string to the UTC-midnight Date we store. */
function parseReadingDate(raw: unknown): Date | null {
  if (typeof raw !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  // Reject rolled-over calendar dates (2026-02-31 -> Mar 3).
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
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

const MAX_ODOMETER_KM = 2000000;

/** Odometer monotonicity (pass4 13 P2): a reading may not go below the
 *  bike's previous reading or above its next one (same-day morning /
 *  afternoon ordering included). Returns an error message or null. */
async function odometerRollbackError(
  bikeRegNo: string,
  readingDate: Date,
  period: string,
  odometerKm: number,
  excludeId?: string
): Promise<string | null> {
  const rows = await prisma.bikeMeterReading.findMany({
    where: { bikeRegNo, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { readingDate: true, period: true, odometerKm: true },
    orderBy: [{ readingDate: "asc" }, { createdAt: "asc" }],
  });
  const key = (d: Date, p: string) => d.getTime() * 2 + (p === "afternoon" ? 1 : 0);
  const mine = key(readingDate, period);
  let prev: (typeof rows)[number] | null = null;
  let next: (typeof rows)[number] | null = null;
  for (const r of rows) {
    const k = key(r.readingDate, r.period);
    if (k < mine && (!prev || k > key(prev.readingDate, prev.period))) prev = r;
    if (k > mine && (!next || k < key(next.readingDate, next.period))) next = r;
  }
  if (prev && odometerKm < prev.odometerKm) {
    return `Odometer ${odometerKm} km is below this bike's previous reading of ${prev.odometerKm} km (${prev.period}, ${dateKey(prev.readingDate)}). Check the meter photo and value — if the meter was replaced, ask a manager to record the correction.`;
  }
  if (next && odometerKm > next.odometerKm) {
    return `Odometer ${odometerKm} km is above this bike's next reading of ${next.odometerKm} km (${next.period}, ${dateKey(next.readingDate)}). Check the meter photo and value.`;
  }
  return null;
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

    const odometerKm = typeof body.odometerKm === "boolean" ? NaN : Number(body.odometerKm);
    if (!Number.isFinite(odometerKm) || odometerKm < 0 || odometerKm > MAX_ODOMETER_KM) {
      return NextResponse.json(
        { error: `Odometer reading (km) is required and must be between 0 and ${MAX_ODOMETER_KM.toLocaleString()}.` },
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
          error: `A ${period} reading for bike ${bikeRegNo} on ${dateKey(readingDate)} has already been submitted by ${existing.employee?.name || "another rider"}. If it is wrong, ask the accountant or a manager to reverse it so you can re-enter it.`,
          code: "DUPLICATE_READING",
        },
        { status: 409 }
      );
    }

    if (readingDate.getTime() > todayReadingDate().getTime()) {
      return NextResponse.json(
        { error: `Reading date ${dateKey(readingDate)} is in the future. Submit the reading on the day it was taken.` },
        { status: 400 }
      );
    }
    const rollback = await odometerRollbackError(bikeRegNo, readingDate, period, odometerKm);
    if (rollback) return NextResponse.json({ error: rollback, code: "ODOMETER_ROLLBACK" }, { status: 400 });

    try {
      const created = await prisma.bikeMeterReading.create({
        data: { bikeRegNo, employeeId, readingDate, period, odometerKm, photo },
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
            error: `A ${period} reading for bike ${bikeRegNo} on ${dateKey(readingDate)} has already been submitted. If it is wrong, ask the accountant or a manager to reverse it so you can re-enter it.`,
            code: "DUPLICATE_READING",
          },
          { status: 409 }
        );
      }
      throw err;
    }
  } catch (err: any) {
    console.error("POST /api/workshops/meter-readings error:", err);
    return NextResponse.json(
      { error: "Failed to save the meter reading" },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  try {
    const resolved = await resolveJobsActor(req);
    if (resolved.error) return resolved.error;
    const actor = resolved.actor;

    if (!isAccountant(actor)) {
      const participantGate = await workshopParticipantGate(actor);
      if (participantGate) return participantGate;
    }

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
    const isReviewer = isAccountant(actor) || workshopReportsGate(actor) === null;

    const where: any = { readingDate: dayRange(readingDate) };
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
        prisma.asset.findMany({ orderBy: { createdAt: "asc" } }),
        prisma.employee.findMany({
          where: { active: true },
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
      const carriedStartKm =
        !entry.morning && suggestedStarts[bikeRegNo] != null
          ? suggestedStarts[bikeRegNo]
          : null;
      // Evening-only going forward (2026-12-30): a carried start means
      // the morning is NOT missing — only the evening upload is owed.
      // Morning counts missing only on a bike's first-ever day (no
      // carried start and no explicit morning reading).
      const missing: string[] = [];
      if (!entry.morning && carriedStartKm == null) missing.push("morning");
      if (!entry.afternoon) missing.push("afternoon");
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
      suggestedStarts,
      petrolRatePerKm: petrolPerKm || null,
      assignedBike,
      // Reviewer-only: employees for the assign-rider picker on the
      // readings screen (assignment itself goes through the existing
      // POST /api/hrm/assets assign action).
      riders,
    });
  } catch (err: any) {
    console.error("GET /api/workshops/meter-readings error:", err);
    return NextResponse.json(
      { error: "Failed to load meter readings" },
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

    if (!isAccountant(actor)) {
      const gate = workshopReportsGate(actor);
      if (gate) return gate;
    }

    const body = await req.json().catch(() => ({} as any));

    // Workshop-scoped rider assignment (button sweep W-2): reviewers who
    // pass the reports gate may assign a rider to a BIKE asset here,
    // without needing hrm.manage_employees on the HRM assets API.
    // Non-vehicle assets are refused so this cannot become a general
    // asset-assignment bypass.
    if (body.action === "assign_rider") {
      const assetId = typeof body.assetId === "string" ? body.assetId : "";
      const employeeId = typeof body.employeeId === "string" ? body.employeeId : "";
      if (!assetId || !employeeId) {
        return NextResponse.json({ error: "assetId and employeeId are required." }, { status: 400 });
      }
      const asset = await prisma.asset.findUnique({ where: { id: assetId } });
      if (!asset) return NextResponse.json({ error: "Bike asset not found." }, { status: 404 });
      if (!isVehicleAsset(asset)) {
        return NextResponse.json({ error: "Only vehicle (bike) assets can be assigned from meter readings." }, { status: 400 });
      }
      const assigned = await HrmService.assignAsset({
        assetId,
        employeeId,
        conditionNotes: "Assigned from Bike Meter Readings",
        assignedBy: actor.name || "Bike Meter Readings",
      });
      await AuditService.logActivity({
        actorName: actor.name, actorRole: actor.role, actorId: actor.id,
        category: "DATA_MUTATION", action: "ASSET_ASSIGNED",
        target: `Asset: ${assigned.tag} (${assigned.id})`, metadata: { employeeId, via: "meter-readings" },
      });
      return NextResponse.json({ success: true, asset: assigned });
    }


    // Reverse a wrong reading (client 2026-12-30): accountant, manager
    // or admin deletes the entry (audit-logged with its full values) so
    // the technician can re-enter the corrected reading in the app.
    // Auto petrol for the day — and the next day, whose start this
    // evening reading feeds — is reconciled immediately, so the wrong
    // distance stops driving money even before the re-entry lands.
    if (body.action === "reverse") {
      const actorRole = (actor.role || "").toLowerCase();
      if (!["accountant", "manager", "admin"].includes(actorRole)) {
        return NextResponse.json(
          { error: "Forbidden: reversing a meter reading requires the accountant, a manager or admin.", code: "PERMISSION_DENIED" },
          { status: 403 }
        );
      }
      const id = typeof body.id === "string" ? body.id : "";
      if (!id) {
        return NextResponse.json({ error: "Reading id is required." }, { status: 400 });
      }
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      const existing = await prisma.bikeMeterReading.findUnique({
        where: { id },
        include: { employee: { select: { id: true, name: true } } },
      });
      if (!existing) {
        return NextResponse.json({ error: "Reading not found — it may already have been reversed." }, { status: 404 });
      }
      const day = dateKey(existing.readingDate);
      const nextDayDate = new Date(existing.readingDate.getTime() + 24 * 60 * 60 * 1000);
      const nextDay = dateKey(nextDayDate);
      // Paid-money guard: if the auto petrol this reading drives is
      // already paid or hisaab-accrued, reversing + re-entry cannot
      // move that money back — refuse and point at the claim instead.
      const affectedKeys = [
        `petrol:${existing.bikeRegNo}:${day}`,
        ...(existing.period === "afternoon" ? [`petrol:${existing.bikeRegNo}:${nextDay}`] : []),
      ];
      const paidClaims = await prisma.jobExpenseClaim.findMany({
        where: {
          source: "auto_petrol",
          sourceKey: { in: affectedKeys },
          OR: [{ paidAmount: { gt: 0 } }, { accruedAt: { not: null } }, { status: { in: ["paid", "partially_paid"] } }],
        },
        select: { id: true, amount: true, paidAmount: true, status: true, sourceKey: true },
      });
      if (paidClaims.length > 0) {
        return NextResponse.json(
          {
            error: `This reading's auto petrol expense is already paid/accrued (${paidClaims.map((c) => `${c.sourceKey} Rs ${c.amount}`).join(", ")}), so it cannot be reversed. Adjust the paid petrol claim in Expenses instead.`,
            code: "PETROL_ALREADY_PAID",
          },
          { status: 409 }
        );
      }
      await prisma.bikeMeterReading.delete({ where: { id } });
      await AuditService.logActivity({
        actorName: actor.name, actorRole: actor.role, actorId: actor.id,
        category: "DATA_MUTATION", action: "METER_READING_REVERSED",
        target: `BikeMeterReading: ${existing.bikeRegNo} ${existing.period} ${day} ${existing.odometerKm} km (${existing.id})`,
        metadata: {
          bikeRegNo: existing.bikeRegNo, period: existing.period, readingDate: day,
          odometerKm: existing.odometerKm, employeeId: existing.employeeId,
          employeeName: existing.employee?.name ?? null,
          submittedAt: existing.createdAt.toISOString(), reason: reason || null,
          via: "meter-readings",
        },
      });
      try {
        await AutoExpenseService.syncPetrolForBikeDay(existing.bikeRegNo, day);
        await AutoExpenseService.syncPetrolForBikeDay(existing.bikeRegNo, nextDay);
      } catch (syncErr) {
        console.error("Reading reversed but petrol sync failed:", syncErr);
      }
      return NextResponse.json({
        success: true,
        reversed: {
          id: existing.id, bikeRegNo: existing.bikeRegNo, period: existing.period,
          readingDate: day, odometerKm: existing.odometerKm,
          employeeName: existing.employee?.name ?? null,
        },
        message: "Reading reversed. The technician can now re-enter the corrected reading in the app.",
      });
    }

    // Reading correction is manager/admin only (W-3; the UI hides the
    // button for other reviewers and the API now enforces the same).
    const actorRole = (actor.role || "").toLowerCase();
    if (actorRole !== "admin" && actorRole !== "manager") {
      return NextResponse.json(
        { error: "Forbidden: correcting a meter reading requires a manager or admin. Ask a manager to correct it.", code: "PERMISSION_DENIED" },
        { status: 403 }
      );
    }

    const id = typeof body.id === "string" ? body.id : "";
    if (!id) {
      return NextResponse.json({ error: "Reading id is required." }, { status: 400 });
    }
    const odometerKm = typeof body.odometerKm === "boolean" ? NaN : Number(body.odometerKm);
    if (!Number.isFinite(odometerKm) || odometerKm < 0 || odometerKm > MAX_ODOMETER_KM) {
      return NextResponse.json(
        { error: `Odometer reading (km) must be between 0 and ${MAX_ODOMETER_KM.toLocaleString()}.` },
        { status: 400 }
      );
    }

    const existing = await prisma.bikeMeterReading.findUnique({ where: { id } });
    if (!existing) {
      return NextResponse.json({ error: "Reading not found." }, { status: 404 });
    }
    const rollback = await odometerRollbackError(existing.bikeRegNo, existing.readingDate, existing.period, odometerKm, id);
    if (rollback) return NextResponse.json({ error: rollback, code: "ODOMETER_ROLLBACK" }, { status: 400 });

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
    console.error("PATCH /api/workshops/meter-readings error:", err);
    return NextResponse.json(
      { error: "Failed to correct the meter reading" },
      { status: 500 }
    );
  }
}
