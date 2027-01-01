/**
 * Grouped BOQ project tasks -> supervisor + team accept (module 05,
 * 2026-12-24 client meeting).
 *
 * Model (additive SQL: modules/sql-05.sql, applied by integrator):
 *   ProjectTaskBoqItem    task <-> many BOQ lines, qty slice per line
 *   ProjectTaskAssignment per-person acceptance roster (supervisor/team),
 *                         mirroring JobAssignment accept semantics.
 *                         No decline (standing rule): issueNote escalates.
 *   ProjectTask columns   groupTitle, dispatched/accepted/started/
 *                         completed/verified stamps. status is TEXT and
 *                         gains Accepted + Cancelled:
 *   Created -> Assigned -> Accepted -> InProgress -> Completed -> Verified
 *
 * These objects are intentionally NOT in prisma/schema.prisma yet
 * (parallel-build ownership), so this module accesses them with raw SQL
 * and existing models through Prisma. It keeps working unchanged once
 * the integrator adds the matching schema models.
 *
 * Progress truth: grouped-task % is DERIVED from BOQ completedQty
 * (supervisor daily-progress posts already roll up per BOQ line):
 * slice-weighted average of each line's completedQty/plannedQty.
 * progressPercent is synced from the derived value on read so the
 * Gantt / Overview agree; PM Verify stays manual.
 */
import { MobilePushService } from "@/lib/services/MobilePushService";
import { prisma } from "@/lib/prisma";
import { pktDayFromString, pktStartOfDay } from "@/lib/pktTime";

const db = prisma as any;
const EPS = 1e-9;
export const TASK_STATUSES = [
  "Created", "Assigned", "Accepted", "InProgress", "Completed", "Verified", "Cancelled",
] as const;
export const TASK_PRIORITIES = ["low", "normal", "high", "critical"] as const;

export class TaskError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = "TASK_ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
const round2 = (n: number) => Math.round(n * 100) / 100;
const iso = (v: unknown): string | null =>
  v ? new Date(v as any).toISOString() : null;
/** "($1,$2,...)" placeholders for IN lists (Prisma raw array binding is not relied on). */
const inPlaceholders = (values: string[], start = 1) =>
  `(${values.map((_, i) => `$${start + i}`).join(",")})`;

/** Parse a payload date as an Asia/Karachi calendar day (undefined=absent, null=invalid). */
export function parseTaskDate(v: unknown): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  const text = String(v).trim();
  if (/T.*(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
    const d = new Date(text);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const day = pktDayFromString(text);
  return day ? pktStartOfDay(day.year, day.month, day.day) : null;
}

let schemaChecked = false;
/** Fail with a clear, actionable error until the integrator applies sql-05. */
export async function ensureTaskSchema(): Promise<void> {
  if (schemaChecked) return;
  const rows = await db.$queryRawUnsafe(
    // ::text is load-bearing: Prisma cannot deserialize the regclass
    // type, so an uncast to_regclass throws on every call and this
    // check reported a false "migration not applied" 503 (QA D1).
    `SELECT to_regclass('"ProjectTaskBoqItem"')::text AS a, to_regclass('"ProjectTaskAssignment"')::text AS b`
  ).catch(() => null);
  if (!rows?.[0]?.a || !rows?.[0]?.b) {
    throw new TaskError(
      "Grouped project tasks are not enabled yet: database migration sql-05.sql has not been applied.",
      503,
      "TASKS_SCHEMA_MISSING"
    );
  }
  schemaChecked = true;
}

let budgetColumnsSeen = false;
/** Budget columns come from 2026-12-31-task-budgets.sql; without it, no budgets. */
async function hasBudgetColumns(): Promise<boolean> {
  if (budgetColumnsSeen) return true;
  const rows = await db.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'ProjectTask'
        AND column_name IN ('labourBudget', 'materialBudget')`
  ).catch(() => null);
  budgetColumnsSeen = rows?.[0]?.n === 2;
  return budgetColumnsSeen;
}

const MAX_TASK_BUDGET = 1_000_000_000;
function budgetAmount(v: unknown, label: string): number {
  if (v === undefined || v === null || v === "") return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > MAX_TASK_BUDGET) {
    throw new TaskError(`${label} must be an amount from 0 to ${MAX_TASK_BUDGET.toLocaleString("en-PK")}.`);
  }
  return round2(n);
}

export async function setTaskBudget(taskId: string, input: { labourBudget?: unknown; materialBudget?: unknown }, actorName: string) {
  await ensureTaskSchema();
  if (!(await hasBudgetColumns())) {
    throw new TaskError("Task budgets are not switched on in this database yet.", 503, "TASK_BUDGET_SCHEMA_MISSING");
  }
  const t = await taskRow(taskId);
  if (!t) throw new TaskError("Task not found.", 404);
  if (["Verified", "Cancelled"].includes(t.status)) {
    throw new TaskError(`This task is ${String(t.status).toLowerCase()}, so its budget cannot change.`, 409);
  }
  const labour = budgetAmount(input.labourBudget, "Labour budget");
  const material = budgetAmount(input.materialBudget, "Material budget");
  await db.$executeRawUnsafe(
    `UPDATE "ProjectTask" SET "labourBudget" = $2, "materialBudget" = $3 WHERE "id" = $1`,
    taskId, labour, material
  );
  await stageEvent(t.projectId, t.projectStage, "task_budget_set", actorName,
    `Budget for ${t.title}: labour PKR ${labour.toLocaleString("en-PK")}, material PKR ${material.toLocaleString("en-PK")}`);
  return getTask(taskId, true);
}

async function stageEvent(projectId: string, stage: string, action: string, actor: string, notes: string) {
  await db.projectStageEvent.create({
    data: { projectId, stage: stage || "in_execution", action, actor, notes },
  }).catch(() => null);
}

async function taskRow(taskId: string): Promise<any> {
  const rows = await db.$queryRawUnsafe(
    `SELECT t.*, p."stage" AS "projectStage", p."managerId", p."assistantManagerId",
            p."supervisorId" AS "projectSupervisorId", p."engineerId",
            p."name" AS "projectName", p."projectNumber"
       FROM "ProjectTask" t JOIN "Project" p ON p."id" = t."projectId"
      WHERE t."id" = $1`,
    taskId
  );
  return rows?.[0] || null;
}

async function taskLines(taskIds: string[]): Promise<Map<string, any[]>> {
  const map = new Map<string, any[]>();
  if (!taskIds.length) return map;
  const rows = await db.$queryRawUnsafe(
    `SELECT l."taskId", l."boqItemId", l."qtySlice",
            b."itemCode", b."description", b."unit", b."category",
            b."plannedQty", b."completedQty", b."unitRate", b."costRate", b."status" AS "boqStatus"
       FROM "ProjectTaskBoqItem" l JOIN "BOQItem" b ON b."id" = l."boqItemId"
      WHERE l."taskId" IN ${inPlaceholders(taskIds)}
      ORDER BY b."itemCode" ASC`,
    ...taskIds
  );
  for (const r of rows) {
    if (!map.has(r.taskId)) map.set(r.taskId, []);
    map.get(r.taskId)!.push(r);
  }
  return map;
}

async function taskAssignments(taskIds: string[]): Promise<Map<string, any[]>> {
  const map = new Map<string, any[]>();
  if (!taskIds.length) return map;
  const rows = await db.$queryRawUnsafe(
    `SELECT a.*, e."name" AS "employeeName", e."designation"
       FROM "ProjectTaskAssignment" a JOIN "Employee" e ON e."id" = a."employeeId"
      WHERE a."taskId" IN ${inPlaceholders(taskIds)}
      ORDER BY CASE a."role" WHEN 'supervisor' THEN 0 ELSE 1 END, e."name" ASC`,
    ...taskIds
  );
  for (const r of rows) {
    if (!map.has(r.taskId)) map.set(r.taskId, []);
    map.get(r.taskId)!.push(r);
  }
  return map;
}

/** Slice-weighted BOQ completion % for a grouped task (null = no lines). */
export function derivedProgress(lines: any[]): number | null {
  if (!lines.length) return null;
  let weight = 0;
  let done = 0;
  for (const l of lines) {
    const slice = num(l.qtySlice) > 0 ? num(l.qtySlice) : num(l.plannedQty);
    const planned = num(l.plannedQty);
    if (slice <= 0 || planned <= 0) continue;
    const linePct = Math.min(100, Math.max(0, (num(l.completedQty) / planned) * 100));
    weight += slice;
    done += slice * linePct;
  }
  return weight > 0 ? round2(done / weight) : null;
}

function presentLine(l: any, seeRates: boolean) {
  return {
    boqItemId: l.boqItemId,
    itemCode: l.itemCode,
    description: l.description,
    unit: l.unit,
    category: l.category,
    plannedQty: num(l.plannedQty),
    completedQty: num(l.completedQty),
    qtySlice: num(l.qtySlice),
    balanceQty: round2(Math.max(0, num(l.plannedQty) - num(l.completedQty))),
    boqStatus: l.boqStatus,
    ...(seeRates ? { unitRate: num(l.unitRate), costRate: num(l.costRate) } : {}),
  };
}

function presentAssignment(a: any, now: number) {
  const assignedAt = a.assignedAt ? new Date(a.assignedAt).getTime() : now;
  return {
    id: a.id,
    employeeId: a.employeeId,
    name: a.employeeName,
    designation: a.designation || null,
    role: a.role,
    status: a.status,
    assignedAt: iso(a.assignedAt),
    acceptedAt: iso(a.acceptedAt),
    daysPending: a.status === "Accepted" ? 0 : Math.max(0, Math.floor((now - assignedAt) / 86400000)),
    issueNote: a.issueNote || null,
    issueAt: iso(a.issueAt),
  };
}

function presentTask(t: any, lines: any[], assignments: any[], seeRates: boolean, now = Date.now()) {
  const derived = derivedProgress(lines);
  const roster = assignments.map((a) => presentAssignment(a, now));
  const supervisor = roster.find((a) => a.role === "supervisor") || null;
  // A task is late only once its due day is over, not the morning of it.
  const due = t.dueDate ? new Date(t.dueDate).getTime() + 86400000 : null;
  return {
    id: t.id,
    projectId: t.projectId,
    projectName: t.projectName || null,
    projectNumber: t.projectNumber || null,
    title: t.title,
    groupTitle: t.groupTitle || null,
    description: t.description || "",
    status: t.status,
    priority: t.priority || "normal",
    startDate: iso(t.startDate),
    dueDate: iso(t.dueDate),
    estimatedHours: num(t.estimatedHours),
    actualHours: num(t.actualHours),
    progressPercent: num(t.progressPercent),
    derivedProgressPercent: derived,
    overdue: !!due && due < now && !["Completed", "Verified", "Cancelled"].includes(t.status),
    dispatchedAt: iso(t.dispatchedAt),
    dispatchedBy: t.dispatchedBy || null,
    acceptedAt: iso(t.acceptedAt),
    startedAt: iso(t.startedAt),
    completedAt: iso(t.completedAt),
    verifiedAt: iso(t.verifiedAt),
    verifiedBy: t.verifiedBy || null,
    createdAt: iso(t.createdAt),
    boqLines: lines.map((l) => presentLine(l, seeRates)),
    ...(seeRates && t.labourBudget !== undefined
      ? {
          labourBudget: num(t.labourBudget),
          materialBudget: num(t.materialBudget),
          boqValue: round2(lines.reduce((s, l) => s + (num(l.qtySlice) || num(l.plannedQty)) * num(l.unitRate), 0)),
        }
      : {}),
    assignments: roster,
    supervisor,
    acceptance: {
      total: roster.length,
      accepted: roster.filter((a) => a.status === "Accepted").length,
      pending: roster.filter((a) => a.status !== "Accepted").length,
      supervisorAccepted: supervisor?.status === "Accepted",
      allAccepted: roster.length > 0 && roster.every((a) => a.status === "Accepted"),
      oldestPendingDays: roster.reduce((m, a) => Math.max(m, a.daysPending), 0),
    },
  };
}

/** Keep stored progressPercent = derived for grouped tasks (Gantt/Overview agree). */
async function syncDerived(tasks: any[], linesByTask: Map<string, any[]>) {
  for (const t of tasks) {
    if (["Verified", "Cancelled"].includes(t.status)) continue;
    const derived = derivedProgress(linesByTask.get(t.id) || []);
    if (derived === null || Math.abs(derived - num(t.progressPercent)) <= 0.01) continue;
    t.progressPercent = derived;
    await db.projectTask.update({ where: { id: t.id }, data: { progressPercent: derived } }).catch(() => null);
  }
}

export interface CreateGroupedTaskInput {
  projectId: string;
  title: string;
  groupTitle?: string;
  description?: string;
  priority?: string;
  startDate?: unknown;
  dueDate?: unknown;
  estimatedHours?: unknown;
  labourBudget?: unknown;
  materialBudget?: unknown;
  boqLines: Array<{ boqItemId: string; qtySlice?: unknown }>;
  dispatch?: boolean;
  supervisorId?: string;
  teamEmployeeIds?: string[];
  actorName: string;
}

export async function createGroupedTask(input: CreateGroupedTaskInput) {
  await ensureTaskSchema();
  const projectId = str(input.projectId);
  const title = str(input.title);
  if (!projectId || !title) throw new TaskError("projectId and task title are required.");
  const linesIn = Array.isArray(input.boqLines) ? input.boqLines : [];
  if (!linesIn.length) throw new TaskError("Select at least one BOQ line for the grouped task.");
  const ids = linesIn.map((l) => str(l.boqItemId)).filter(Boolean);
  if (ids.length !== linesIn.length || new Set(ids).size !== ids.length) {
    throw new TaskError("BOQ lines must be unique and non-empty.");
  }
  const priority = str(input.priority) || "normal";
  if (!(TASK_PRIORITIES as readonly string[]).includes(priority)) {
    throw new TaskError(`Invalid priority '${priority}'.`);
  }
  const startDate = parseTaskDate(input.startDate);
  const dueDate = parseTaskDate(input.dueDate);
  if (startDate === null && input.startDate) throw new TaskError("startDate must be a valid date.");
  if (dueDate === null && input.dueDate) throw new TaskError("dueDate must be a valid date.");
  if (startDate && dueDate && dueDate < startDate) throw new TaskError("dueDate cannot be before startDate.");
  const estimatedHours = input.estimatedHours === undefined ? 0 : num(input.estimatedHours);
  if (!(estimatedHours >= 0)) throw new TaskError("estimatedHours must be >= 0.");

  const labourBudget = budgetAmount(input.labourBudget, "Labour budget");
  const materialBudget = budgetAmount(input.materialBudget, "Material budget");
  const saveBudget = labourBudget + materialBudget > 0 && (await hasBudgetColumns());

  const project = await db.project.findUnique({ where: { id: projectId } });
  if (!project) throw new TaskError("Project not found.", 404);

  // Validate dispatch roster before creating anything (QA 2027-01-01 P3),
  // so a refused dispatch never leaves a half-created grouped task.
  if (input.dispatch && Array.isArray(input.teamEmployeeIds)) {
    const members = await db.projectTeamMember.findMany({
      where: { projectId },
      select: { employeeId: true },
    });
    const memberIds = new Set(members.map((m: any) => m.employeeId));
    const outsiders = input.teamEmployeeIds.map(str).filter(Boolean).filter((id) => !memberIds.has(id));
    if (outsiders.length) {
      throw new TaskError("Only project team members can be dispatched this task — add them to the project team first (Team & Tasks).", 400, "NOT_TEAM_MEMBER");
    }
  }

  const task = await db.$transaction(async (tx: any) => {
    // Serialize grouping per project so two PMs cannot over-slice a line.
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `project-tasks:${projectId}`);
    const boq = await tx.bOQItem.findMany({ where: { id: { in: ids }, projectId } });
    if (boq.length !== ids.length) throw new TaskError("One or more BOQ lines do not belong to this project.");
    for (const b of boq) {
      if (Number(b.version) === 0 && b.changeOrderRef) {
        throw new TaskError(`BOQ line ${b.itemCode} is a pending change-order line, not contract BOQ yet.`);
      }
    }
    const existing = await tx.$queryRawUnsafe(
      `SELECT l."boqItemId", COALESCE(SUM(l."qtySlice"),0) AS sliced
         FROM "ProjectTaskBoqItem" l JOIN "ProjectTask" t ON t."id" = l."taskId"
        WHERE l."boqItemId" IN ${inPlaceholders(ids)} AND t."status" <> 'Cancelled'
        GROUP BY l."boqItemId"`,
      ...ids
    );
    const slicedBy = new Map<string, number>(existing.map((r: any) => [r.boqItemId, num(r.sliced)]));
    const slices = linesIn.map((l) => {
      const b = boq.find((x: any) => x.id === str(l.boqItemId));
      const already = slicedBy.get(b.id) || 0;
      const remaining = round2(num(b.plannedQty) - already);
      const slice = l.qtySlice === undefined || l.qtySlice === null || l.qtySlice === ""
        ? remaining
        : num(l.qtySlice);
      if (!(slice > 0)) {
        throw new TaskError(
          remaining <= EPS
            ? `BOQ line ${b.itemCode} is already fully grouped into other tasks.`
            : `Qty slice for BOQ line ${b.itemCode} must be greater than zero.`
        );
      }
      if (slice > remaining + EPS) {
        throw new TaskError(
          `Qty slice for BOQ line ${b.itemCode} (${slice}) exceeds ungrouped balance ${remaining} of planned ${num(b.plannedQty)} ${b.unit}.`
        );
      }
      return { boqItemId: b.id, qtySlice: round2(slice) };
    });

    const created = await tx.projectTask.create({
      data: {
        projectId,
        // Back-compat: legacy single-line readers (Gantt chip, BOQ tab)
        // still see the first grouped line.
        boqItemId: slices[0].boqItemId,
        title,
        description: str(input.description),
        status: "Created",
        startDate: startDate || null,
        dueDate: dueDate || null,
        estimatedHours,
        priority,
      },
    });
    await tx.$executeRawUnsafe(
      `UPDATE "ProjectTask" SET "groupTitle" = $2 WHERE "id" = $1`,
      created.id,
      str(input.groupTitle) || title
    );
    if (saveBudget) {
      await tx.$executeRawUnsafe(
        `UPDATE "ProjectTask" SET "labourBudget" = $2, "materialBudget" = $3 WHERE "id" = $1`,
        created.id, labourBudget, materialBudget
      );
    }
    for (const s of slices) {
      await tx.$executeRawUnsafe(
        `INSERT INTO "ProjectTaskBoqItem" ("id", "taskId", "boqItemId", "qtySlice") VALUES (gen_random_uuid()::text, $1, $2, $3)`,
        created.id, s.boqItemId, s.qtySlice
      );
    }
    return created;
  });

  await stageEvent(projectId, project.stage, "task_grouped", input.actorName,
    `Grouped task created: ${title} (${ids.length} BOQ line${ids.length === 1 ? "" : "s"})`);
  if (input.dispatch) {
    await dispatchTask(task.id, {
      actorName: input.actorName,
      supervisorId: input.supervisorId,
      teamEmployeeIds: input.teamEmployeeIds,
    });
  }
  return getTask(task.id, true);
}

/** Auto-suggest groups by BOQ category over still-ungrouped qty (read-only). */
export async function suggestGroups(projectId: string) {
  await ensureTaskSchema();
  const rows = await db.$queryRawUnsafe(
    `SELECT b."id" AS "boqItemId", b."itemCode", b."description", b."unit", b."category",
            b."plannedQty", b."completedQty",
            COALESCE(SUM(CASE WHEN t."status" <> 'Cancelled' THEN l."qtySlice" ELSE 0 END),0) AS "slicedQty"
       FROM "BOQItem" b
       LEFT JOIN "ProjectTaskBoqItem" l ON l."boqItemId" = b."id"
       LEFT JOIN "ProjectTask" t ON t."id" = l."taskId"
      WHERE b."projectId" = $1 AND NOT (b."version" = 0 AND b."changeOrderRef" IS NOT NULL)
      GROUP BY b."id"
      ORDER BY b."category" ASC, b."itemCode" ASC`,
    projectId
  );
  const byCategory = new Map<string, any[]>();
  for (const r of rows) {
    const remaining = round2(num(r.plannedQty) - num(r.slicedQty));
    if (remaining <= EPS) continue;
    const cat = str(r.category) || "material";
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat)!.push({
      boqItemId: r.boqItemId, itemCode: r.itemCode, description: r.description,
      unit: r.unit, category: cat, plannedQty: num(r.plannedQty),
      completedQty: num(r.completedQty), ungroupedQty: remaining,
    });
  }
  return [...byCategory.entries()].map(([category, lines]) => ({
    category,
    suggestedTitle: `${category.charAt(0).toUpperCase()}${category.slice(1)} works`,
    lines,
  }));
}

export async function dispatchTask(
  taskId: string,
  opts: { actorName: string; supervisorId?: string; teamEmployeeIds?: string[] }
) {
  await ensureTaskSchema();
  const t = await taskRow(taskId);
  if (!t) throw new TaskError("Task not found.", 404);
  if (["Completed", "Verified", "Cancelled"].includes(t.status)) {
    throw new TaskError(`Task is ${t.status} and cannot be dispatched.`, 409);
  }
  const supervisorId = str(opts.supervisorId) || str(t.projectSupervisorId);
  if (!supervisorId) {
    throw new TaskError("No supervisor on this project yet — assign the supervisor (Team & PM / Project Flow) before dispatching tasks.");
  }
  let teamIds: string[];
  if (Array.isArray(opts.teamEmployeeIds)) {
    teamIds = opts.teamEmployeeIds.map(str).filter(Boolean);
    // QA 2027-01-01 P3: dispatching a non-team employee created a roster
    // row the phone membership gate then 404'd. Only project team
    // members can be dispatched (direct assignee self-heal below aside).
    const members = await db.projectTeamMember.findMany({
      where: { projectId: t.projectId },
      select: { employeeId: true },
    });
    const memberIds = new Set(members.map((m: any) => m.employeeId));
    const outsiders = teamIds.filter((id) => !memberIds.has(id));
    if (outsiders.length) {
      throw new TaskError("Only project team members can be dispatched this task — add them to the project team first (Team & Tasks).", 400, "NOT_TEAM_MEMBER");
    }
  } else {
    const members = await db.projectTeamMember.findMany({
      where: { projectId: t.projectId },
      select: { employeeId: true },
    });
    teamIds = members.map((m: any) => m.employeeId);
  }
  // Roster snapshot: supervisor + team. PM/AM/engineer are office roles,
  // never acceptance rows, even if a team row also exists for them.
  const office = new Set([t.managerId, t.assistantManagerId, t.engineerId].filter(Boolean));
  teamIds = [...new Set(teamIds)].filter((id) => id !== supervisorId && !office.has(id));
  // Pass5-05 P3: a task directly assigned via assignedTechnicianId (the
  // create_task/update_task doors) had no roster row, so that technician
  // could neither list nor accept it. Dispatch now snapshots the direct
  // assignee onto the roster too.
  const directAssignee = str(t.assignedTechnicianId);
  if (directAssignee && directAssignee !== supervisorId && !office.has(directAssignee) && !teamIds.includes(directAssignee)) {
    teamIds.push(directAssignee);
  }
  const roster = [
    { employeeId: supervisorId, role: "supervisor" },
    ...teamIds.map((employeeId) => ({ employeeId, role: "team" })),
  ];
  const employees = await db.employee.findMany({
    where: { id: { in: roster.map((r) => r.employeeId) } },
    select: { id: true, name: true, active: true },
  });
  if (employees.length !== roster.length) throw new TaskError("One or more roster employees were not found.");
  const inactive = employees.find((e: any) => e.active === false);
  if (inactive) throw new TaskError(`Employee ${inactive.name} is inactive and cannot be dispatched a task.`);

  await db.$transaction(async (tx: any) => {
    for (const r of roster) {
      // Re-dispatch only ADDS new members; accepted rows are never reset.
      await tx.$executeRawUnsafe(
        `INSERT INTO "ProjectTaskAssignment" ("id", "taskId", "employeeId", "role")
         VALUES (gen_random_uuid()::text, $1, $2, $3) ON CONFLICT ("taskId", "employeeId") DO NOTHING`,
        taskId, r.employeeId, r.role
      );
    }
    await tx.$executeRawUnsafe(
      `UPDATE "ProjectTask"
          SET "assignedTechnicianId" = $2,
              "status" = CASE WHEN "status" = 'Created' THEN 'Assigned' ELSE "status" END,
              "dispatchedAt" = COALESCE("dispatchedAt", CURRENT_TIMESTAMP),
              "dispatchedBy" = COALESCE("dispatchedBy", $3)
        WHERE "id" = $1`,
      taskId, supervisorId, opts.actorName
    );
  });
  await stageEvent(t.projectId, t.projectStage, "task_dispatched", opts.actorName,
    `Task dispatched to supervisor + ${teamIds.length} team member(s): ${t.title}`);
  await tellRoster(taskId, t);
  return getTask(taskId, true);
}

/** Phone alert for everyone who still has to accept. A failed alert never blocks the task. */
async function tellRoster(taskId: string, t: any) {
  try {
    const waiting = await db.$queryRawUnsafe(
      `SELECT "employeeId" FROM "ProjectTaskAssignment" WHERE "taskId" = $1 AND "status" <> 'Accepted'`,
      taskId
    );
    await Promise.all(waiting.map((r: any) =>
      MobilePushService.sendAppRequest({
        recipientId: r.employeeId,
        senderName: "Projects",
        senderRole: "manager",
        type: "GENERAL_MESSAGE",
        title: "Project work to accept",
        body: t.title,
        priority: "high",
        payload: { projectId: t.projectId, taskId },
      })
    ));
  } catch (e: any) {
    console.warn("[projectTasks] phone alert not sent:", e?.message);
  }
}

async function myAssignment(taskId: string, employeeId: string) {
  const rows = await db.$queryRawUnsafe(
    `SELECT * FROM "ProjectTaskAssignment" WHERE "taskId" = $1 AND "employeeId" = $2`,
    taskId, employeeId
  );
  return rows?.[0] || null;
}

/** Accept own roster row. Supervisor accept moves Assigned -> Accepted. Idempotent. */
export async function acceptTask(taskId: string, employeeId: string, actorName: string) {
  await ensureTaskSchema();
  const t = await taskRow(taskId);
  if (!t) throw new TaskError("Task not found.", 404);
  if (t.status === "Cancelled") throw new TaskError("This task was cancelled.", 409, "TASK_CANCELLED");
  let mine = await myAssignment(taskId, employeeId);
  if (!mine && str(t.assignedTechnicianId) === employeeId) {
    // Direct-assignment self-heal (pass5-05 P3): create_task set
    // assignedTechnicianId without a roster row. Materialise the row on
    // first accept (supervisor role only when they are the project
    // supervisor, matching dispatch semantics).
    const role = str(t.projectSupervisorId) === employeeId ? "supervisor" : "team";
    await db.$executeRawUnsafe(
      `INSERT INTO "ProjectTaskAssignment" ("id", "taskId", "employeeId", "role")
       VALUES (gen_random_uuid()::text, $1, $2, $3) ON CONFLICT ("taskId", "employeeId") DO NOTHING`,
      taskId, employeeId, role
    );
    mine = await myAssignment(taskId, employeeId);
  }
  if (!mine) {
    throw new TaskError("You are not on this task's roster — only the dispatched supervisor and team can accept it.", 403, "NOT_ASSIGNED");
  }
  if (mine.status === "Accepted") {
    return { task: await getTask(taskId, false), alreadyAccepted: true };
  }
  await db.$transaction(async (tx: any) => {
    const updated = await tx.$queryRawUnsafe(
      `UPDATE "ProjectTaskAssignment"
          SET "status" = 'Accepted', "acceptedAt" = CURRENT_TIMESTAMP
        WHERE "taskId" = $1 AND "employeeId" = $2 AND "status" <> 'Accepted'
        RETURNING "id"`,
      taskId, employeeId
    );
    if (updated.length && mine.role === "supervisor") {
      await tx.$executeRawUnsafe(
        `UPDATE "ProjectTask"
            SET "acceptedAt" = COALESCE("acceptedAt", CURRENT_TIMESTAMP),
                "status" = CASE WHEN "status" = 'Assigned' THEN 'Accepted' ELSE "status" END
          WHERE "id" = $1`,
        taskId
      );
    }
  });
  await stageEvent(t.projectId, t.projectStage, "task_accepted", actorName,
    `${mine.role === "supervisor" ? "Supervisor" : "Team member"} accepted task: ${t.title}`);
  return { task: await getTask(taskId, false), alreadyAccepted: false };
}

/** "Cannot start / problem" escalation to PM. There is no decline. */
export async function issueTask(taskId: string, employeeId: string, note: string, actorName: string) {
  await ensureTaskSchema();
  const clean = str(note).slice(0, 500);
  if (!clean) throw new TaskError("Describe the issue for the project manager.");
  const t = await taskRow(taskId);
  if (!t) throw new TaskError("Task not found.", 404);
  let mine = await myAssignment(taskId, employeeId);
  if (!mine && str(t.assignedTechnicianId) === employeeId) {
    const role = str(t.projectSupervisorId) === employeeId ? "supervisor" : "team";
    await db.$executeRawUnsafe(
      `INSERT INTO "ProjectTaskAssignment" ("id", "taskId", "employeeId", "role")
       VALUES (gen_random_uuid()::text, $1, $2, $3) ON CONFLICT ("taskId", "employeeId") DO NOTHING`,
      taskId, employeeId, role
    );
    mine = await myAssignment(taskId, employeeId);
  }
  if (!mine) throw new TaskError("You are not on this task's roster.", 403, "NOT_ASSIGNED");
  await db.$executeRawUnsafe(
    `UPDATE "ProjectTaskAssignment" SET "issueNote" = $3, "issueAt" = CURRENT_TIMESTAMP
      WHERE "taskId" = $1 AND "employeeId" = $2`,
    taskId, employeeId, clean
  );
  await stageEvent(t.projectId, t.projectStage, "task_issue", actorName,
    `Task issue reported (${t.title}): ${clean}`);
  return getTask(taskId, false);
}

export async function startTask(taskId: string, employeeId: string, actorName: string) {
  await ensureTaskSchema();
  const t = await taskRow(taskId);
  if (!t) throw new TaskError("Task not found.", 404);
  const mine = await myAssignment(taskId, employeeId);
  if (!mine || mine.role !== "supervisor") {
    throw new TaskError("Only the task supervisor can start this task.", 403, "SUPERVISOR_ONLY");
  }
  if (mine.status !== "Accepted") {
    throw new TaskError("Accept the task first, then start work.", 409, "NOT_ACCEPTED");
  }
  if (t.status === "InProgress") return { task: await getTask(taskId, false), alreadyStarted: true };
  if (t.status !== "Accepted") {
    throw new TaskError(`Task is ${t.status} and cannot be started.`, 409);
  }
  await db.$executeRawUnsafe(
    `UPDATE "ProjectTask" SET "status" = 'InProgress',
            "startedAt" = COALESCE("startedAt", CURRENT_TIMESTAMP)
      WHERE "id" = $1 AND "status" = 'Accepted'`,
    taskId
  );
  await stageEvent(t.projectId, t.projectStage, "task_started", actorName, `Task started: ${t.title}`);
  return { task: await getTask(taskId, false), alreadyStarted: false };
}

/** Supervisor marks work done; PM verifies in ERP (Completed -> Verified). */
export async function completeTask(taskId: string, employeeId: string, actorName: string) {
  await ensureTaskSchema();
  const t = await taskRow(taskId);
  if (!t) throw new TaskError("Task not found.", 404);
  const mine = await myAssignment(taskId, employeeId);
  if (!mine || mine.role !== "supervisor") {
    throw new TaskError("Only the task supervisor can mark this task complete.", 403, "SUPERVISOR_ONLY");
  }
  if (t.status === "Completed" || t.status === "Verified") {
    return { task: await getTask(taskId, false), alreadyCompleted: true };
  }
  if (!["Accepted", "InProgress"].includes(t.status)) {
    throw new TaskError(`Task is ${t.status} and cannot be completed. Accept and start it first.`, 409);
  }
  await db.$executeRawUnsafe(
    `UPDATE "ProjectTask" SET "status" = 'Completed',
            "completedAt" = COALESCE("completedAt", CURRENT_TIMESTAMP)
      WHERE "id" = $1 AND "status" IN ('Accepted','InProgress')`,
    taskId
  );
  await stageEvent(t.projectId, t.projectStage, "task_completed", actorName,
    `Supervisor marked task complete (awaiting PM verification): ${t.title}`);
  return { task: await getTask(taskId, false), alreadyCompleted: false };
}

export async function verifyTask(taskId: string, actorName: string) {
  await ensureTaskSchema();
  const t = await taskRow(taskId);
  if (!t) throw new TaskError("Task not found.", 404);
  if (t.status === "Verified") return getTask(taskId, true);
  if (t.status !== "Completed") {
    throw new TaskError(`Only a Completed task can be verified (current: ${t.status}). Supervisor must mark it complete first.`, 409);
  }
  await db.$executeRawUnsafe(
    `UPDATE "ProjectTask" SET "status" = 'Verified', "progressPercent" = 100,
            "verifiedAt" = CURRENT_TIMESTAMP, "verifiedBy" = $2
      WHERE "id" = $1 AND "status" = 'Completed'`,
    taskId, actorName
  );
  await stageEvent(t.projectId, t.projectStage, "task_verified", actorName, `Task verified: ${t.title}`);
  return getTask(taskId, true);
}

export async function cancelTask(taskId: string, actorName: string, reason?: string) {
  await ensureTaskSchema();
  const t = await taskRow(taskId);
  if (!t) throw new TaskError("Task not found.", 404);
  if (t.status === "Verified") throw new TaskError("A verified task cannot be cancelled.", 409);
  if (t.status === "Cancelled") return getTask(taskId, true);
  await db.$executeRawUnsafe(
    `UPDATE "ProjectTask" SET "status" = 'Cancelled' WHERE "id" = $1`, taskId
  );
  await stageEvent(t.projectId, t.projectStage, "task_cancelled", actorName,
    `Task cancelled (BOQ qty slices freed): ${t.title}${str(reason) ? ` — ${str(reason)}` : ""}`);
  return getTask(taskId, true);
}

export async function getTask(taskId: string, seeRates: boolean) {
  await ensureTaskSchema();
  const t = await taskRow(taskId);
  if (!t) throw new TaskError("Task not found.", 404);
  const [lines, assignments] = await Promise.all([
    taskLines([taskId]), taskAssignments([taskId]),
  ]);
  await syncDerived([t], lines);
  return presentTask(t, lines.get(taskId) || [], assignments.get(taskId) || [], seeRates);
}

/** PM board for one project: grouped tasks + acceptance roster + KPIs. */
export async function boardForProject(projectId: string, seeRates: boolean) {
  await ensureTaskSchema();
  const tasks = await db.$queryRawUnsafe(
    `SELECT t.*, p."name" AS "projectName", p."projectNumber"
       FROM "ProjectTask" t JOIN "Project" p ON p."id" = t."projectId"
      WHERE t."projectId" = $1
      ORDER BY CASE t."status"
                 WHEN 'Assigned' THEN 0 WHEN 'Accepted' THEN 1 WHEN 'InProgress' THEN 2
                 WHEN 'Created' THEN 3 WHEN 'Completed' THEN 4 WHEN 'Verified' THEN 5 ELSE 6 END,
               t."dueDate" ASC NULLS LAST, t."createdAt" DESC`,
    projectId
  );
  const ids = tasks.map((t: any) => t.id);
  const [lines, assignments] = await Promise.all([taskLines(ids), taskAssignments(ids)]);
  await syncDerived(tasks, lines);
  const now = Date.now();
  const presented = tasks.map((t: any) =>
    presentTask(t, lines.get(t.id) || [], assignments.get(t.id) || [], seeRates, now));
  const active = presented.filter((t: any) => t.status !== "Cancelled");
  return {
    tasks: presented,
    canBudget: seeRates && (await hasBudgetColumns()),
    summary: {
      total: active.length,
      grouped: active.filter((t: any) => t.boqLines.length > 0).length,
      byStatus: Object.fromEntries(
        TASK_STATUSES.map((s) => [s, presented.filter((t: any) => t.status === s).length])
      ),
      pendingAcceptance: active.reduce((n: number, t: any) => n + t.acceptance.pending, 0),
      supervisorPending: active.filter(
        (t: any) => t.supervisor && !t.acceptance.supervisorAccepted && t.status === "Assigned"
      ).length,
      overdue: active.filter((t: any) => t.overdue).length,
      awaitingVerification: active.filter((t: any) => t.status === "Completed").length,
      issuesOpen: active.reduce(
        (n: number, t: any) => n + t.assignments.filter((a: any) => a.issueNote).length, 0
      ),
    },
  };
}

/** Cross-project PM dashboard: pending acceptance ageing, overdue, supervisor load. */
export async function pmDashboard(projectIds?: string[]) {
  await ensureTaskSchema();
  const scoped = Array.isArray(projectIds) && projectIds.length > 0;
  const tasks = await db.$queryRawUnsafe(
    `SELECT t.*, p."name" AS "projectName", p."projectNumber"
       FROM "ProjectTask" t JOIN "Project" p ON p."id" = t."projectId"
      WHERE t."status" NOT IN ('Verified','Cancelled')
      ${scoped ? `AND t."projectId" IN ${inPlaceholders(projectIds!)}` : ""}
      ORDER BY t."dueDate" ASC NULLS LAST, t."createdAt" ASC
      LIMIT 500`,
    ...(scoped ? projectIds! : [])
  );
  const ids = tasks.map((t: any) => t.id);
  const [lines, assignments] = await Promise.all([taskLines(ids), taskAssignments(ids)]);
  await syncDerived(tasks, lines);
  const now = Date.now();
  const presented = tasks.map((t: any) =>
    presentTask(t, lines.get(t.id) || [], assignments.get(t.id) || [], false, now));
  const pending = presented
    .flatMap((t: any) =>
      t.assignments
        .filter((a: any) => a.status !== "Accepted")
        .map((a: any) => ({
          taskId: t.id, taskTitle: t.title, projectId: t.projectId,
          projectName: t.projectName, projectNumber: t.projectNumber,
          employeeId: a.employeeId, name: a.name, role: a.role,
          assignedAt: a.assignedAt, daysPending: a.daysPending,
        }))
    )
    .sort((a: any, b: any) => b.daysPending - a.daysPending);
  const bySupervisor = new Map<string, any>();
  for (const t of presented) {
    if (!t.supervisor) continue;
    const key = t.supervisor.employeeId;
    const row = bySupervisor.get(key) || {
      employeeId: key, name: t.supervisor.name,
      openTasks: 0, pendingAcceptance: 0, overdue: 0, inProgress: 0,
    };
    row.openTasks += 1;
    if (!t.acceptance.supervisorAccepted) row.pendingAcceptance += 1;
    if (t.overdue) row.overdue += 1;
    if (t.status === "InProgress") row.inProgress += 1;
    bySupervisor.set(key, row);
  }
  return {
    summary: {
      openTasks: presented.length,
      pendingAcceptance: pending.length,
      pendingOver2Days: pending.filter((p: any) => p.daysPending >= 2).length,
      overdue: presented.filter((t: any) => t.overdue).length,
      awaitingVerification: presented.filter((t: any) => t.status === "Completed").length,
      notDispatched: presented.filter((t: any) => t.status === "Created").length,
    },
    pendingAcceptance: pending,
    overdueTasks: presented.filter((t: any) => t.overdue),
    awaitingVerification: presented.filter((t: any) => t.status === "Completed"),
    supervisorWorkload: [...bySupervisor.values()].sort((a, b) => b.openTasks - a.openTasks),
    tasks: presented,
  };
}

/** Mobile: my dispatched tasks (rates never included). */
export async function myTasks(employeeId: string, projectId?: string) {
  await ensureTaskSchema();
  const tasks = await db.$queryRawUnsafe(
    `SELECT t.*, p."name" AS "projectName", p."projectNumber", p."siteAddress",
            p."supervisorId" AS "projectSupervisorId",
            mine."role" AS "myAssignmentRole", mine."status" AS "myAssignmentStatus"
       FROM "ProjectTask" t
       JOIN "Project" p ON p."id" = t."projectId"
       LEFT JOIN "ProjectTaskAssignment" mine ON mine."taskId" = t."id" AND mine."employeeId" = $1
      WHERE t."status" <> 'Cancelled'
        AND (mine."id" IS NOT NULL OR t."assignedTechnicianId" = $1)
      ${projectId ? `AND t."projectId" = $2` : ""}
      ORDER BY CASE WHEN COALESCE(mine."status", 'Assigned') <> 'Accepted' THEN 0 ELSE 1 END,
               t."dueDate" ASC NULLS LAST, t."createdAt" DESC
      LIMIT 200`,
    ...(projectId ? [employeeId, projectId] : [employeeId])
  );
  const ids = tasks.map((t: any) => t.id);
  const [lines, assignments] = await Promise.all([taskLines(ids), taskAssignments(ids)]);
  await syncDerived(tasks, lines);
  const now = Date.now();
  return tasks.map((t: any) => {
    const presented = presentTask(t, lines.get(t.id) || [], assignments.get(t.id) || [], false, now);
    const mine = presented.assignments.find((a: any) => a.employeeId === employeeId);
    // Direct assignee without a roster row yet (pass5-05 P3): present as
    // team (supervisor only if they supervise the project), unaccepted.
    const myRole = mine?.role || t.myAssignmentRole || (t.projectSupervisorId === employeeId ? "supervisor" : "team");
    const myStatus = mine?.status || t.myAssignmentStatus || "Assigned";
    return {
      ...presented,
      siteAddress: t.siteAddress || null,
      myRole,
      myStatus,
      needsMyAcceptance: myStatus !== "Accepted",
      canStart: myRole === "supervisor" && myStatus === "Accepted" && t.status === "Accepted",
      canComplete:
        myRole === "supervisor" && ["Accepted", "InProgress"].includes(t.status),
    };
  });
}
