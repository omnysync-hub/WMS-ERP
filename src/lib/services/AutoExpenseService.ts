import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import {
  pktDayFromString,
  pktStartOfDay,
  pktEndOfDay,
  pktDateString,
} from "@/lib/pktTime";
import { UnifiedAttendanceService } from "@/lib/services/UnifiedAttendanceService";
import {
  FOOD_EXPENSE_PER_DAY_KEY,
  PETROL_RATE_PER_KM_KEY,
  TECH_COMMISSION_RATES_KEY,
} from "@/lib/sharedSettings";
import {
  computeCommissionForJob,
  commissionClaimNote,
  parseCommissionRates,
  type CommissionRates,
} from "@/lib/services/CommissionCalculator";
import { isJobClearanceEligible, isJobCompleted } from "@/lib/jobStatus";
import { getMainBranchId } from "@/lib/branch/branchContext";

/**
 * AutoExpenseService — client batch 2026-11-30, items 2 & 3.
 *
 * Two automatic technician expenses, both posted through the EXISTING
 * expense mechanism (JobExpenseClaim rows, category "Food" → GL 52102 /
 * "Fuel" → GL 52101 at pay-out via expenseCategoryAccount; nothing posts
 * to the GL until the accountant pays the claim, exactly like a manual
 * claim filed from the mobile app):
 *
 *   FOOD   — every employee with a check-in on a Pakistan day gets that
 *            day's food amount (AppSetting `food_expense_per_day`, set by
 *            the client in Settings → Auto Expenses; unset/0 = off).
 *   PETROL — every bike+day with a starting and ending meter reading gets
 *            km × AppSetting `petrol_rate_per_km` for the rider. Starting
 *            reading = the day's morning reading, or — when no morning
 *            reading exists — yesterday's afternoon (ending) reading,
 *            which is the carry-forward rule the client asked for.
 *
 * A manual claim is split across every job the technician handled that
 * day (see POST /api/mobile/expenses); auto expenses follow the same
 * allocation so they land in the same clearance queue, hisaab and
 * reports as manual ones. When the technician has NO eligible job that
 * day, the auto expense is created as ONE UNALLOCATED claim (jobId
 * NULL, full day amount) instead — owner's instruction, 2026-12-01:
 * auto food/petrol exist for a present technician whether or not he
 * has a job that day. A later sync re-splits it across jobs if jobs
 * appear (and back to unallocated if they all disappear); the paid
 * lock below makes sure money that already moved never changes shape.
 *
 * Idempotency: every allocation row carries source + sourceKey
 * ("food:<employeeId>:<date>" / "petrol:<bikeRegNo>:<date>"). Sync is a
 * reconciliation, safe to run any number of times:
 *   - pending rows are created / amount-corrected / removed to match
 *     the current inputs (attendance, readings, settings, job set);
 *   - once ANY row of a key is paid (or accrued at hisaab), the key is
 *     locked — later input changes never silently rewrite paid money.
 *
 * COMMISSION (item 4, added later the same day) follows the same pattern
 * with sourceKey "commission:<jobId>": one claim per completed job,
 * category "Commission" (GL 52103 Technician Commission Expense at
 * pay-out), computed by CommissionCalculator from the job's line items
 * and the client-editable `tech_commission_rates` settings.
 *
 * MANUAL REPLACEMENT (Muhammad's decision, later on 2026-11-30):
 * "Technician enters actual amount — that replaces the auto amount."
 * If a technician files a MANUAL Food (resp. Fuel) claim for a PKT day,
 * that day's auto food (resp. auto petrol) for that technician is NOT
 * paid as well — the manual amount replaces it:
 *   - manual first → the syncs below never create the auto claim;
 *   - auto first (pending) → filing the manual claim removes the
 *     pending auto rows in the same request (applyManualReplacement);
 *   - auto already paid/accrued → the mobile route REFUSES the manual
 *     filing (manualReplacementBlock) so money is never paid twice;
 *     the accountant adjusts the paid auto claim instead.
 * Matching is per technician + PKT day + category. A claim's day is its
 * stamped `expenseDate` (the mobile flow's expense date); rows created
 * before that column existed fall back to the PKT day of `createdAt`.
 * A manual claim counts as a replacement while its row exists — claim
 * rows carry only pending/paid statuses (there is no rejected state),
 * and deletion removes the row, after which the next sync may restore
 * the pending auto amount. Commission is never affected.
 */

export const AUTO_FOOD_SOURCE = "auto_food";
export const AUTO_PETROL_SOURCE = "auto_petrol";
export const AUTO_COMMISSION_SOURCE = "auto_commission";
export const COMMISSION_CATEGORY = "Commission";

export interface AutoExpenseSettings {
  foodPerDay: number;
  petrolPerKm: number;
}

function parseAmount(value: unknown): number {
  const n =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Auto fuel amount for one bike+day: distance × per-km rate, rounded to
 * paisa. Returns 0 when the rate is unset (auto fuel OFF by design until
 * the client sets petrol_rate_per_km in Settings → Auto Expenses) or the
 * distance is missing/non-positive. Exported for the logic tests.
 */
export function computePetrolAmount(km: number | null | undefined, petrolPerKm: number): number {
  if (km == null || !Number.isFinite(km) || km <= 0) return 0;
  if (!Number.isFinite(petrolPerKm) || petrolPerKm <= 0) return 0;
  return Math.round(km * petrolPerKm * 100) / 100;
}

export async function getAutoExpenseSettings(): Promise<AutoExpenseSettings> {
  try {
    const rows = await prisma.appSetting.findMany({
      where: { key: { in: [FOOD_EXPENSE_PER_DAY_KEY, PETROL_RATE_PER_KM_KEY] } },
    });
    const byKey = new Map(rows.map((r) => [r.key, r.value]));
    return {
      foodPerDay: parseAmount(byKey.get(FOOD_EXPENSE_PER_DAY_KEY)),
      petrolPerKm: parseAmount(byKey.get(PETROL_RATE_PER_KM_KEY)),
    };
  } catch {
    return { foodPerDay: 0, petrolPerKm: 0 }; // settings table not migrated yet
  }
}

/** PKT day range + the UTC-midnight date BikeMeterReading stores for it. */
function dayBounds(dateStr: string) {
  const parts = pktDayFromString(dateStr);
  if (!parts) return null;
  return {
    start: pktStartOfDay(parts.year, parts.month, parts.day),
    end: pktEndOfDay(parts.year, parts.month, parts.day),
    readingDate: new Date(Date.UTC(parts.year, parts.month, parts.day)),
  };
}

/**
 * The jobs a technician's expense for a day is allocated across — the
 * exact eligibility rule POST /api/mobile/expenses applies to manual
 * claims, so auto and manual expenses for the same day split identically.
 */
async function eligibleJobsForDay(technicianId: string, dateStr: string) {
  const bounds = dayBounds(dateStr);
  if (!bounds) return [];
  const { start, end } = bounds;
  const assignedToTechnician = {
    OR: [
      { assignedTechnicianId: technicianId },
      { assignments: { some: { technicianId, status: { not: "Removed" } } } },
    ],
  };
  return prisma.job.findMany({
    where: {
      AND: [
        assignedToTechnician,
        { status: { notIn: ["Cancelled", "Canceled", "TechnicianReassigned"] } },
        {
          OR: [
            { createdAt: { gte: start, lte: end } },
            { finalizedAt: { gte: start, lte: end } },
            { statusHistory: { some: { changedAt: { gte: start, lte: end } } } },
            {
              assignments: {
                some: {
                  technicianId,
                  status: { not: "Removed" },
                  assignedAt: { gte: start, lte: end },
                },
              },
            },
          ],
        },
      ],
    },
    select: { id: true, jobNumber: true, status: true, finalizedAt: true, verifiedAt: true, branchId: true },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * Pure allocation plan for one auto food/petrol amount: split evenly
 * across the given job ids (extra cents to the earliest jobs), or one
 * unallocated entry (jobId null, full amount) when there are no jobs.
 * Returns [] when the amount cannot give every job at least one cent —
 * the caller then removes the pending rows rather than posting a
 * zero-value claim. Exported for the logic tests.
 */
export function planAutoAllocation(
  amountCents: number,
  jobIds: string[]
): Array<{ jobId: string | null; amount: number }> {
  if (amountCents <= 0) return [];
  if (jobIds.length === 0) return [{ jobId: null, amount: amountCents / 100 }];
  if (amountCents < jobIds.length) return [];
  const baseCents = Math.floor(amountCents / jobIds.length);
  const extraCents = amountCents % jobIds.length;
  return jobIds.map((jobId, index) => ({
    jobId,
    amount: (baseCents + (index < extraCents ? 1 : 0)) / 100,
  }));
}

/**
 * Reconcile the pending JobExpenseClaim rows of one auto expense
 * (identified by sourceKey) to `amount` for the technician's day:
 * split across the eligible jobs when he has any, or ONE unallocated
 * claim (jobId NULL, full amount) when he has none. amount <= 0
 * removes the pending rows. Paid/accrued rows lock the key: nothing
 * changes.
 */
async function reconcileAutoClaims(opts: {
  technicianId: string;
  dateStr: string;
  amount: number;
  category: string;
  note: string;
  source: string;
  sourceKey: string;
}): Promise<{ created: number; updated: number; removed: number; locked: boolean }> {
  const existing = await prisma.jobExpenseClaim.findMany({
    where: { sourceKey: opts.sourceKey },
  });
  const locked = existing.some((c) => c.status !== "pending" || c.accruedAt != null);
  if (locked) return { created: 0, updated: 0, removed: 0, locked: true };

  const amountCents = Math.round(opts.amount * 100);
  // Client rule 2026-12-12: only completed/closed jobs come for
  // clearance, so a DAILY auto expense (food/petrol) must never be
  // allocated onto a job still in progress — it would be stuck until
  // that job completes, defeating the daily-expense purpose. Allocate
  // across the day's completed jobs only; with none, the claim stays
  // unallocated (jobId NULL) and clearable the same day. (Manual claims
  // keep the mobile allocation rule — a manual job claim waiting for
  // job completion is exactly what the client asked for.)
  const jobs =
    amountCents > 0
      ? (await eligibleJobsForDay(opts.technicianId, opts.dateStr)).filter((j) =>
          isJobClearanceEligible(j)
        )
      : [];

  const plan = planAutoAllocation(amountCents, jobs.map((j) => j.id));
  // Branch stamp per allocation row: an allocated claim belongs to its
  // job's branch; the unallocated daily claim belongs to the technician's
  // own branch (Main fallback for legacy employees). Resolved once here
  // so creates AND pending-row corrections stamp identically.
  const jobBranchById = new Map(jobs.map((j) => [j.id, j.branchId ?? null]));
  let unallocatedBranchId: string | null = null;
  if (plan.some((row) => row.jobId === null)) {
    const employee = await prisma.employee
      .findUnique({ where: { id: opts.technicianId }, select: { branchId: true } })
      .catch(() => null);
    unallocatedBranchId =
      employee?.branchId ?? (await getMainBranchId().catch(() => null));
  }
  const branchForJob = (jobId: string | null): string | null =>
    jobId === null ? unallocatedBranchId : jobBranchById.get(jobId) ?? null;
  if (plan.length === 0) {
    if (existing.length > 0) {
      await prisma.jobExpenseClaim.deleteMany({
        where: { sourceKey: opts.sourceKey, status: "pending", accruedAt: null },
      });
    }
    return { created: 0, updated: 0, removed: existing.length, locked: false };
  }

  // The wanted allocation: jobId → amount. The NULL key is the
  // unallocated claim used when the day has no clearance-eligible job.
  const wanted = new Map<string | null, number>(plan.map((p) => [p.jobId, p.amount]));
  const allocationGroupId = existing[0]?.allocationGroupId || crypto.randomUUID();

  let created = 0;
  let updated = 0;
  let removed = 0;
  const ops: any[] = [];
  for (const claim of existing) {
    const target = wanted.get(claim.jobId);
    if (target === undefined || claim.technicianId !== opts.technicianId) {
      ops.push(prisma.jobExpenseClaim.delete({ where: { id: claim.id } }));
      removed++;
    } else if (
      Math.abs(claim.amount - target) > 1e-9 ||
      claim.category !== opts.category ||
      claim.note !== opts.note ||
      claim.expenseDate !== opts.dateStr ||
      (claim.branchId ?? null) !== branchForJob(claim.jobId)
    ) {
      ops.push(
        prisma.jobExpenseClaim.update({
          where: { id: claim.id },
          data: {
            amount: target,
            category: opts.category,
            note: opts.note,
            expenseDate: opts.dateStr,
            branchId: branchForJob(claim.jobId),
          },
        })
      );
      updated++;
    }
    wanted.delete(claim.jobId);
  }
  for (const [jobId, amount] of wanted) {
    ops.push(
      prisma.jobExpenseClaim.create({
        data: {
          jobId,
          branchId: branchForJob(jobId),
          technicianId: opts.technicianId,
          amount,
          category: opts.category,
          note: opts.note,
          allocationGroupId,
          status: "pending",
          source: opts.source,
          sourceKey: opts.sourceKey,
          expenseDate: opts.dateStr,
        },
      })
    );
    created++;
  }
  if (ops.length > 0) await prisma.$transaction(ops);
  return { created, updated, removed, locked: false };
}

/** Remove every pending claim of one auto expense key (paid rows stay). */
async function removeAutoClaims(sourceKey: string) {
  await prisma.jobExpenseClaim.deleteMany({
    where: { sourceKey, status: "pending", accruedAt: null },
  });
}

/**
 * A technician's MANUAL claims of one category ("Food" / "Fuel") that
 * belong to one PKT day. Manual = provenance `source` is NULL (auto
 * claims carry auto_food / auto_petrol / auto_commission). The day is
 * the claim's stamped expenseDate; legacy rows without one fall back to
 * the PKT day of createdAt (the app always filed for the current day,
 * so the fallback is exact for them). Category compares
 * case-insensitively: the mobile route stores "Food"/"Fuel", the desk
 * route stores the configured code ("FOOD"/"FUEL").
 */
async function manualClaimsForDay(technicianId: string, dateStr: string, category: string) {
  const bounds = dayBounds(dateStr);
  if (!bounds) return [];
  return prisma.jobExpenseClaim.findMany({
    where: {
      technicianId,
      source: null,
      category: { equals: category, mode: "insensitive" },
      OR: [
        { expenseDate: dateStr },
        { expenseDate: null, createdAt: { gte: bounds.start, lte: bounds.end } },
      ],
    },
  });
}

/**
 * The AUTO food/petrol rows of one technician + PKT day + category.
 * Food is keyed per employee, so its sourceKey names the technician;
 * petrol is keyed per bike, so its rows are matched by the technician
 * stamped on the claim plus the day suffix of the key.
 */
async function autoClaimsForTechDayCategory(
  technicianId: string,
  dateStr: string,
  category: string
) {
  if (category === "Food") {
    return prisma.jobExpenseClaim.findMany({
      where: { sourceKey: `food:${technicianId}:${dateStr}` },
    });
  }
  return prisma.jobExpenseClaim.findMany({
    where: {
      source: AUTO_PETROL_SOURCE,
      technicianId,
      sourceKey: { endsWith: `:${dateStr}` },
    },
  });
}

/** Locked = money already moved: paid out, or accrued at hisaab. */
function isLockedClaim(c: { status: string; accruedAt: Date | null }) {
  return c.status !== "pending" || c.accruedAt != null;
}

/** The client-editable Tech Commission List rates (seeded defaults fill gaps). */
export async function getCommissionRates(): Promise<CommissionRates> {
  try {
    const row = await prisma.appSetting.findUnique({
      where: { key: TECH_COMMISSION_RATES_KEY },
    });
    return parseCommissionRates(row?.value);
  } catch {
    return parseCommissionRates(null); // settings table not migrated yet
  }
}

/**
 * Reconcile the single commission claim of one job (sourceKey
 * "commission:<jobId>" — the claim is anchored to its own job, unlike the
 * day-split food/petrol allocations). Same semantics as reconcileAutoClaims:
 * pending rows are created / corrected / removed to match `amount`; once
 * the claim is paid or accrued at hisaab the key locks and nothing changes.
 */
async function reconcileCommissionClaim(opts: {
  jobId: string;
  technicianId: string;
  amount: number;
  note: string;
  branchId?: string | null;
}): Promise<{ created: number; updated: number; removed: number; locked: boolean }> {
  const sourceKey = `commission:${opts.jobId}`;
  const existing = await prisma.jobExpenseClaim.findMany({ where: { sourceKey } });
  const locked = existing.some((c) => c.status !== "pending" || c.accruedAt != null);
  if (locked) return { created: 0, updated: 0, removed: 0, locked: true };

  const amount = Math.round(opts.amount * 100) / 100;
  if (!(amount > 0)) {
    if (existing.length > 0) {
      await prisma.jobExpenseClaim.deleteMany({
        where: { sourceKey, status: "pending", accruedAt: null },
      });
    }
    return { created: 0, updated: 0, removed: existing.length, locked: false };
  }

  const current = existing[0];
  if (!current) {
    await prisma.jobExpenseClaim.create({
      data: {
        jobId: opts.jobId,
        branchId: opts.branchId ?? null,
        technicianId: opts.technicianId,
        amount,
        category: COMMISSION_CATEGORY,
        note: opts.note,
        allocationGroupId: crypto.randomUUID(),
        status: "pending",
        source: AUTO_COMMISSION_SOURCE,
        sourceKey,
      },
    });
    return { created: 1, updated: 0, removed: 0, locked: false };
  }
  let updated = 0;
  if (
    Math.abs(current.amount - amount) > 1e-9 ||
    current.category !== COMMISSION_CATEGORY ||
    current.note !== opts.note ||
    current.technicianId !== opts.technicianId ||
    (current.branchId ?? null) !== (opts.branchId ?? null)
  ) {
    await prisma.jobExpenseClaim.update({
      where: { id: current.id },
      data: {
        amount,
        category: COMMISSION_CATEGORY,
        note: opts.note,
        technicianId: opts.technicianId,
        branchId: opts.branchId ?? null,
      },
    });
    updated = 1;
  }
  // Defensive: the unique (sourceKey, jobId) constraint means there can be
  // only one row; drop any extras a pre-constraint build might have left.
  const extras = existing.slice(1);
  if (extras.length > 0) {
    await prisma.jobExpenseClaim.deleteMany({
      where: { id: { in: extras.map((c) => c.id) }, status: "pending", accruedAt: null },
    });
  }
  return { created: 0, updated, removed: extras.length, locked: false };
}

/**
 * Reconcile ONE employee's auto food for a day: the configured amount
 * when he is present and has no manual Food claim that day (a manual
 * claim replaces the auto amount), otherwise zero — which removes his
 * pending auto rows; paid/accrued rows stay locked and untouched.
 */
async function reconcileFoodForEmployee(
  employeeId: string,
  dateStr: string,
  foodPerDay: number,
  present: boolean
) {
  const sourceKey = `food:${employeeId}:${dateStr}`;
  if (!present || foodPerDay <= 0) {
    await reconcileAutoClaims({
      technicianId: employeeId,
      dateStr,
      amount: 0,
      category: "Food",
      note: "",
      source: AUTO_FOOD_SOURCE,
      sourceKey,
    });
    return;
  }
  // Manual replacement: a manual Food claim filed for this day replaces
  // the auto amount — reconcile to zero (which removes any pending auto
  // rows; paid rows stay locked and untouched).
  const manual = await manualClaimsForDay(employeeId, dateStr, "Food");
  await reconcileAutoClaims({
    technicianId: employeeId,
    dateStr,
    amount: manual.length > 0 ? 0 : foodPerDay,
    category: "Food",
    note: `Auto food expense — present on ${dateStr}`,
    source: AUTO_FOOD_SOURCE,
    sourceKey,
  });
}

export const AutoExpenseService = {
  /**
   * Food for one PKT day: every employee whose unified attendance shows
   * a check-in gets the configured amount; employees no longer present
   * (punch removed/corrected) lose their pending auto food claims.
   */
  async syncFoodForDay(dateStr: string) {
    const bounds = dayBounds(dateStr);
    if (!bounds) return;
    const { foodPerDay } = await getAutoExpenseSettings();

    const days = await UnifiedAttendanceService.getUnifiedDays({
      start: bounds.start,
      end: bounds.end,
    });
    const presentIds = new Set(
      days.filter((d) => d.date === dateStr && d.firstCheckIn != null).map((d) => d.employeeId)
    );

    // Pending auto-food keys already on file for this date — anyone no
    // longer present (or feature switched off) is reconciled away below.
    const existingKeys = await prisma.jobExpenseClaim.findMany({
      where: { source: AUTO_FOOD_SOURCE, sourceKey: { endsWith: `:${dateStr}` } },
      select: { sourceKey: true },
      distinct: ["sourceKey"],
    });

    for (const { sourceKey } of existingKeys) {
      if (!sourceKey) continue;
      const employeeId = sourceKey.slice("food:".length, -1 * (dateStr.length + 1));
      if (!presentIds.has(employeeId) || foodPerDay <= 0) {
        await reconcileFoodForEmployee(employeeId, dateStr, foodPerDay, false);
      }
    }

    if (foodPerDay <= 0) return;
    for (const employeeId of presentIds) {
      await reconcileFoodForEmployee(employeeId, dateStr, foodPerDay, true);
    }
  },

  /**
   * Food for ONE employee + day — the scoped variant of syncFoodForDay
   * used by read paths that serve a single technician (the app's jobs /
   * expenses fetch), so his auto food materialises in his own view
   * without reconciling the whole workforce on every read.
   */
  async syncFoodForEmployeeDay(employeeId: string, dateStr: string) {
    const bounds = dayBounds(dateStr);
    if (!bounds || !employeeId) return;
    const { foodPerDay } = await getAutoExpenseSettings();
    const days = await UnifiedAttendanceService.getUnifiedDays({
      start: bounds.start,
      end: bounds.end,
    });
    const present = days.some(
      (d) => d.employeeId === employeeId && d.date === dateStr && d.firstCheckIn != null
    );
    await reconcileFoodForEmployee(employeeId, dateStr, foodPerDay, present);
  },

  /** Petrol for every bike one employee rode (or has claims on) that day. */
  async syncPetrolForEmployeeDay(employeeId: string, dateStr: string) {
    const bounds = dayBounds(dateStr);
    if (!bounds || !employeeId) return;
    const dayEnd = new Date(bounds.readingDate.getTime() + 24 * 60 * 60 * 1000);
    const readings = await prisma.bikeMeterReading.findMany({
      where: {
        employeeId,
        readingDate: { gte: bounds.readingDate, lt: dayEnd },
      },
      select: { bikeRegNo: true },
      distinct: ["bikeRegNo"],
    });
    const bikes = new Set(readings.map((r) => r.bikeRegNo));
    const claimKeys = await prisma.jobExpenseClaim.findMany({
      where: {
        source: AUTO_PETROL_SOURCE,
        technicianId: employeeId,
        sourceKey: { endsWith: `:${dateStr}` },
      },
      select: { sourceKey: true },
      distinct: ["sourceKey"],
    });
    for (const { sourceKey } of claimKeys) {
      if (!sourceKey) continue;
      bikes.add(sourceKey.slice("petrol:".length, -1 * (dateStr.length + 1)));
    }
    for (const bikeRegNo of bikes) {
      await AutoExpenseService.syncPetrolForBikeDay(bikeRegNo, dateStr);
    }
  },

  /** Scoped food+petrol reconciliation for one employee + day. Never throws. */
  async syncAutoExpensesForEmployeeDay(employeeId: string, dateStr: string) {
    try {
      await AutoExpenseService.syncFoodForEmployeeDay(employeeId, dateStr);
    } catch (err) {
      console.error("AutoExpense employee food sync failed:", err);
    }
    try {
      await AutoExpenseService.syncPetrolForEmployeeDay(employeeId, dateStr);
    } catch (err) {
      console.error("AutoExpense employee petrol sync failed:", err);
    }
  },

  /**
   * The starting/ending picture of one bike+day. startKm is the morning
   * reading, falling back to yesterday's ending reading (the carry
   * rule); `carriedStart` says the fallback was used. km is null when
   * the day is incomplete or the ending is below the start (bad data —
   * no expense until a manager corrects the reading).
   */
  async bikeDayReadings(bikeRegNo: string, dateStr: string) {
    const bounds = dayBounds(dateStr);
    if (!bounds) return null;
    const dayStart = bounds.readingDate;
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    const prevStart = new Date(dayStart.getTime() - 24 * 60 * 60 * 1000);
    const rows = await prisma.bikeMeterReading.findMany({
      where: {
        bikeRegNo,
        readingDate: { gte: prevStart, lt: dayEnd },
      },
      orderBy: { createdAt: "asc" },
    });
    const inDay = (r: (typeof rows)[number]) =>
      r.readingDate.getTime() >= dayStart.getTime() && r.readingDate.getTime() < dayEnd.getTime();
    const morning = rows.find((r) => inDay(r) && r.period === "morning") ?? null;
    const afternoon = rows.find((r) => inDay(r) && r.period === "afternoon") ?? null;
    const prevAfternoon =
      rows.find((r) => !inDay(r) && r.period === "afternoon") ?? null;
    const startKm = morning?.odometerKm ?? prevAfternoon?.odometerKm ?? null;
    const endKm = afternoon?.odometerKm ?? null;
    const km =
      startKm != null && endKm != null && endKm >= startKm
        ? Math.round((endKm - startKm) * 10) / 10
        : null;
    return {
      morning,
      afternoon,
      prevAfternoon,
      startKm,
      endKm,
      carriedStart: morning == null && prevAfternoon != null,
      km,
      riderId: afternoon?.employeeId ?? morning?.employeeId ?? prevAfternoon?.employeeId ?? null,
    };
  },

  /** Yesterday's ending reading per bike — the pre-fill for today's start. */
  async suggestedStarts(dateStr: string, employeeId?: string | null) {
    const bounds = dayBounds(dateStr);
    if (!bounds) return {} as Record<string, number>;
    const prevStart = new Date(bounds.readingDate.getTime() - 24 * 60 * 60 * 1000);
    const rows = await prisma.bikeMeterReading.findMany({
      where: {
        period: "afternoon",
        readingDate: { gte: prevStart, lt: bounds.readingDate },
        ...(employeeId ? { employeeId } : {}),
      },
      select: { bikeRegNo: true, odometerKm: true },
    });
    return Object.fromEntries(rows.map((r) => [r.bikeRegNo, r.odometerKm]));
  },

  /** Petrol for one bike+day, reconciled from its current readings. */
  async syncPetrolForBikeDay(bikeRegNo: string, dateStr: string) {
    const { petrolPerKm } = await getAutoExpenseSettings();
    const sourceKey = `petrol:${bikeRegNo}:${dateStr}`;
    const day = await AutoExpenseService.bikeDayReadings(bikeRegNo, dateStr);
    // Manual replacement: a manual Fuel claim by this rider for this
    // day replaces the day's auto petrol (all bikes he rode that day —
    // this call reconciles this bike's key to zero, and syncPetrolForDay
    // visits every other bike key of the day the same way).
    if (day?.riderId) {
      const manual = await manualClaimsForDay(day.riderId, dateStr, "Fuel");
      if (manual.length > 0) {
        await reconcileAutoClaims({
          technicianId: day.riderId,
          dateStr,
          amount: 0,
          category: "Fuel",
          note: "",
          source: AUTO_PETROL_SOURCE,
          sourceKey,
        });
        return;
      }
    }
    if (!day || petrolPerKm <= 0 || day.km == null || day.km <= 0 || !day.riderId) {
      if (day?.riderId) {
        await reconcileAutoClaims({
          technicianId: day.riderId,
          dateStr,
          amount: 0,
          category: "Fuel",
          note: "",
          source: AUTO_PETROL_SOURCE,
          sourceKey,
        });
      } else {
        await removeAutoClaims(sourceKey);
      }
      return;
    }
    const amount = computePetrolAmount(day.km, petrolPerKm);
    await reconcileAutoClaims({
      technicianId: day.riderId,
      dateStr,
      amount,
      category: "Fuel",
      note: `Auto petrol — ${bikeRegNo} on ${dateStr}: ${day.km} km × Rs ${petrolPerKm}/km`,
      source: AUTO_PETROL_SOURCE,
      sourceKey,
    });
  },

  /** Petrol for every bike that has readings (or pending claims) that day. */
  async syncPetrolForDay(dateStr: string) {
    const bounds = dayBounds(dateStr);
    if (!bounds) return;
    const dayEnd = new Date(bounds.readingDate.getTime() + 24 * 60 * 60 * 1000);
    const readings = await prisma.bikeMeterReading.findMany({
      where: { readingDate: { gte: bounds.readingDate, lt: dayEnd } },
      select: { bikeRegNo: true },
      distinct: ["bikeRegNo"],
    });
    const bikes = new Set(readings.map((r) => r.bikeRegNo));
    const claimKeys = await prisma.jobExpenseClaim.findMany({
      where: { source: AUTO_PETROL_SOURCE, sourceKey: { endsWith: `:${dateStr}` } },
      select: { sourceKey: true },
      distinct: ["sourceKey"],
    });
    for (const { sourceKey } of claimKeys) {
      if (!sourceKey) continue;
      bikes.add(sourceKey.slice("petrol:".length, -1 * (dateStr.length + 1)));
    }
    for (const bikeRegNo of bikes) {
      await AutoExpenseService.syncPetrolForBikeDay(bikeRegNo, dateStr);
    }
  },

  /**
   * Paid-lock check for a manual Food/Fuel filing (mobile expense POST).
   * Returns the locked (paid or hisaab-accrued) auto total for the
   * technician + day + category when a manual replacement must be
   * REFUSED — the auto money already moved, so a second payable claim
   * would pay the same day twice; the accountant adjusts the paid auto
   * claim instead. Returns null when filing may proceed (no auto rows,
   * or only pending ones, which applyManualReplacement then removes).
   * Only "Food" and "Fuel" have auto counterparts; anything else → null.
   */
  async manualReplacementBlock(
    technicianId: string,
    dateStr: string,
    category: string
  ): Promise<{ amount: number } | null> {
    if (category !== "Food" && category !== "Fuel") return null;
    const rows = await autoClaimsForTechDayCategory(technicianId, dateStr, category);
    const locked = rows.filter(isLockedClaim);
    if (locked.length === 0) return null;
    const amount =
      Math.round(locked.reduce((sum, c) => sum + c.amount, 0) * 100) / 100;
    return { amount };
  },

  /**
   * Remove the PENDING auto rows a just-filed manual Food/Fuel claim
   * replaces (technician + day + category; petrol spans every bike key
   * of that rider's day). Paid/accrued rows are never touched — the
   * route refuses the filing in that case before this runs. Never
   * throws: the caller's generic day sync (which applies the same
   * suppression) runs right after as a backstop.
   */
  async applyManualReplacement(technicianId: string, dateStr: string, category: string) {
    try {
      if (category !== "Food" && category !== "Fuel") return;
      const rows = await autoClaimsForTechDayCategory(technicianId, dateStr, category);
      const pendingIds = rows.filter((c) => !isLockedClaim(c)).map((c) => c.id);
      if (pendingIds.length > 0) {
        await prisma.jobExpenseClaim.deleteMany({
          where: { id: { in: pendingIds }, status: "pending", accruedAt: null },
        });
      }
    } catch (err) {
      console.error("AutoExpense manual replacement failed:", err);
    }
  },

  /**
   * Commission for one job (client batch item 4 — Tech Commission List).
   * Computed by CommissionCalculator from the job's line items and the
   * client-editable rates, and reconciled as ONE claim on the job itself
   * for the job's primary technician (assignedTechnicianId, else the
   * primary non-removed assignment, else the first assignment). Only a
   * completed job earns commission; a job sent back / cancelled loses its
   * pending claim on the next sync. Never throws — callers are job
   * lifecycle paths (complete / finalize / verify / send-back / add-item)
   * and read paths that must not fail over an auto expense.
   */
  async syncCommissionForJob(jobId: string) {
    try {
      const job = await prisma.job.findUnique({
        where: { id: jobId },
        include: {
          items: true,
          assignments: {
            where: { status: { not: "Removed" } },
            orderBy: { assignedAt: "asc" },
          },
        },
      });
      if (!job) return;
      const technicianId =
        job.assignedTechnicianId ||
        job.assignments.find((a) => a.role === "primary")?.technicianId ||
        job.assignments[0]?.technicianId ||
        null;
      if (!isJobCompleted(job) || !technicianId) {
        await reconcileCommissionClaim({
          jobId,
          technicianId: technicianId || "",
          amount: 0,
          note: "",
          branchId: job.branchId ?? null,
        });
        return;
      }
      const rates = await getCommissionRates();
      const result = computeCommissionForJob(job.items, rates);
      await reconcileCommissionClaim({
        jobId,
        technicianId,
        amount: result.total,
        note: result.total > 0 ? commissionClaimNote(result) : "",
        branchId: job.branchId ?? null,
      });
    } catch (err) {
      console.error("AutoExpense commission sync failed:", err);
    }
  },

  /**
   * Safety net for the expense clearance queue: re-sync commission for
   * every job whose status changed today or yesterday (PKT) — catches
   * completions/edits whose lifecycle hook was missed for any reason.
   */
  async syncCommissionForRecentJobs() {
    try {
      const now = new Date();
      const today = pktDateString(now);
      const yesterday = pktDateString(new Date(now.getTime() - 24 * 60 * 60 * 1000));
      const startBounds = dayBounds(yesterday);
      const endBounds = dayBounds(today);
      if (!startBounds || !endBounds) return;
      const jobs = await prisma.job.findMany({
        where: {
          statusHistory: {
            some: { changedAt: { gte: startBounds.start, lte: endBounds.end } },
          },
        },
        select: { id: true },
      });
      for (const job of jobs) {
        await AutoExpenseService.syncCommissionForJob(job.id);
      }
    } catch (err) {
      console.error("AutoExpense commission sweep failed:", err);
    }
  },

  /**
   * Full reconciliation for one PKT day (food + petrol). Never throws —
   * callers are read paths (attendance sheet, expense queue) and write
   * paths (punches, meter submissions) that must not fail because an
   * auto expense could not be synced.
   */
  async syncAutoExpensesForDay(dateStr: string) {
    try {
      await AutoExpenseService.syncFoodForDay(dateStr);
    } catch (err) {
      console.error("AutoExpense food sync failed:", err);
    }
    try {
      await AutoExpenseService.syncPetrolForDay(dateStr);
    } catch (err) {
      console.error("AutoExpense petrol sync failed:", err);
    }
  },

  /** Convenience: sync today (PKT) — used by the expense clearance queue. */
  async syncAutoExpensesForTodayAndYesterday() {
    const now = new Date();
    await AutoExpenseService.syncAutoExpensesForDay(pktDateString(now));
    await AutoExpenseService.syncAutoExpensesForDay(
      pktDateString(new Date(now.getTime() - 24 * 60 * 60 * 1000))
    );
  },
};
