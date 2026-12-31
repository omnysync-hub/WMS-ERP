export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, resolveJobsActor, type ErpActor } from "@/lib/auth/erpActor";
import {
  TaskError,
  boardForProject,
  cancelTask,
  createGroupedTask,
  dispatchTask,
  pmDashboard,
  setTaskBudget,
  suggestGroups,
  verifyTask,
} from "@/lib/projects/projectTasks";

/**
 * Grouped BOQ project tasks + PM acceptance dashboard (module 05,
 * 2026-12-24). Dedicated route so the shared /api/projects file stays
 * untouched in the parallel build; legacy single-line task CRUD there
 * keeps working.
 *
 * GET  ?projectId=ID            -> board (tasks, BOQ lines, roster, KPIs)
 * GET  ?projectId=ID&view=suggest -> auto-suggest groups by BOQ category
 * GET  ?view=dashboard          -> cross-project pending-acceptance ageing,
 *                                  overdue, awaiting verification, supervisor load
 * POST { action, ... }
 *   create_grouped_task { projectId, title, groupTitle?, description?,
 *     priority?, startDate?, dueDate?, estimatedHours?,
 *     boqLines: [{ boqItemId, qtySlice? }], dispatch?, supervisorId?,
 *     teamEmployeeIds? }
 *   dispatch_task { taskId, supervisorId?, teamEmployeeIds? }
 *   verify_task   { taskId }   (Completed -> Verified, PM)
 *   set_task_budget { taskId, labourBudget, materialBudget } (PM/AM)
 *   cancel_task   { taskId, reason? } (frees BOQ qty slices)
 *
 * Gates mirror legacy tasks: write = projects.tasks permission OR the
 * project's PM; read = projects.view OR PM/AM identity on the project.
 * Rates only with projects.manage / projects.hisaab / projects.pnl_view
 * or PM/AM identity.
 */

const db = prisma as any;
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
const err = (message: string, status = 400, code?: string) =>
  NextResponse.json({ error: message, ...(code ? { code } : {}) }, { status });

async function actorEmployeeId(actor: ErpActor): Promise<string | null> {
  if (!actor?.id || actor.role === "anonymous") return null;
  const byId = await prisma.employee.findUnique({ where: { id: actor.id }, select: { id: true } });
  if (byId) return byId.id;
  const byUser = await prisma.employee.findUnique({ where: { erpUserId: actor.id }, select: { id: true } });
  return byUser?.id ?? null;
}

async function gate(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return { error: resolved.error as NextResponse };
  const actor = resolved.actor;
  if (!actor.role || actor.role === "anonymous") {
    return { error: err("Forbidden: sign in to the ERP first.", 403, "PERMISSION_DENIED") };
  }
  return { actor, employeeId: await actorEmployeeId(actor) };
}

const has = (actor: ErpActor, key: string) => actorHasPermission(actor, key);
const canSeeRates = (actor: ErpActor, project: any, employeeId: string | null) =>
  has(actor, "projects.manage") || has(actor, "projects.hisaab") || has(actor, "projects.pnl_view") ||
  (!!employeeId && (project?.managerId === employeeId || project?.assistantManagerId === employeeId));

async function projectOr404(projectId: string) {
  if (!projectId) return { error: err("projectId is required.") };
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: {
      id: true, name: true, projectNumber: true, stage: true, estimateId: true,
      managerId: true, assistantManagerId: true, supervisorId: true, engineerId: true,
      teamMembers: { select: { employeeId: true } },
    },
  });
  if (!project) return { error: err("Project not found.", 404) };
  return { project };
}

/**
 * Membership scoping (QA D5, grouped door): broad projects.view/tasks
 * alone must not open a project the actor's list hides. Member =
 * PM/AM/supervisor/engineer/team, the inquiry logger, or the source
 * estimate creator; explicit view-all (admin) bypasses.
 */
async function isMember(actor: ErpActor, project: any, employeeId: string | null) {
  if (has(actor, "projects.view_all") || has(actor, "estimates.view_all")) return true;
  if (employeeId && [project.managerId, project.assistantManagerId, project.supervisorId, project.engineerId].includes(employeeId)) return true;
  if (employeeId && (project.teamMembers || []).some((m: any) => m.employeeId === employeeId)) return true;
  if (actor.id && project.estimateId) {
    const est = await prisma.estimate.findUnique({ where: { id: project.estimateId }, select: { createdById: true } }).catch(() => null);
    if (est?.createdById === actor.id) return true;
  }
  if (actor.name) {
    const ev = await (prisma as any).projectStageEvent.findFirst({
      where: { projectId: project.id, action: "create_project", actor: actor.name },
      select: { id: true },
    }).catch(() => null);
    if (ev) return true;
  }
  return false;
}
async function canRead(actor: ErpActor, project: any, employeeId: string | null) {
  const permitted = has(actor, "projects.view") ||
    (!!employeeId && [project.managerId, project.assistantManagerId].includes(employeeId));
  return permitted && (await isMember(actor, project, employeeId));
}
async function canWrite(actor: ErpActor, project: any, employeeId: string | null) {
  const permitted = has(actor, "projects.tasks") ||
    (!!employeeId && project.managerId === employeeId);
  return permitted && (await isMember(actor, project, employeeId));
}

export async function GET(req: NextRequest) {
  try {
    const g: any = await gate(req);
    if (g.error) return g.error;
    const params = new URL(req.url).searchParams;
    const view = str(params.get("view"));
    const noStore = { headers: { "Cache-Control": "no-store" } };

    if (view === "dashboard") {
      if (!has(g.actor, "projects.view") && !has(g.actor, "projects.tasks") && !has(g.actor, "projects.manage")) {
        return err("Forbidden: project task dashboard needs projects.view.", 403, "PERMISSION_DENIED");
      }
      // Cross-project dashboard is member-scoped unless explicit
      // view-all (QA D5): projects.view/manage alone no longer opens
      // every project's acceptance queue.
      const broad = has(g.actor, "projects.view_all") || has(g.actor, "estimates.view_all");
      let projectIds: string[] | undefined;
      if (!broad) {
        if (!g.employeeId) return err("Forbidden.", 403, "PERMISSION_DENIED");
        const mine = await db.project.findMany({
          where: { OR: [
            { managerId: g.employeeId }, { assistantManagerId: g.employeeId },
            { supervisorId: g.employeeId }, { engineerId: g.employeeId },
            { teamMembers: { some: { employeeId: g.employeeId } } },
          ] },
          select: { id: true },
        });
        projectIds = mine.map((p: any) => p.id) as string[];
        if (!projectIds || !projectIds.length) {
          return NextResponse.json(
            { summary: { openTasks: 0, pendingAcceptance: 0, pendingOver2Days: 0, overdue: 0, awaitingVerification: 0, notDispatched: 0 }, pendingAcceptance: [], overdueTasks: [], awaitingVerification: [], supervisorWorkload: [], tasks: [] },
            noStore
          );
        }
      }
      return NextResponse.json(await pmDashboard(projectIds), noStore);
    }

    const p: any = await projectOr404(str(params.get("projectId")));
    if (p.error) return p.error;
    if (!(await canRead(g.actor, p.project, g.employeeId))) {
      // Approver-visible project (pass2-07 P3-1): a BOQ approver can see
      // this project in their list (revision waiting for their approval)
      // but is not a task member. Answering 403 made the panel silently
      // empty + console network spam on every open. Return an explicit
      // no-access state (200, no task data) so the UI shows a clear
      // message; everyone else still gets a hard 403.
      const approverVisible =
        has(g.actor, "projects.boq_approve") &&
        !!(await (prisma as any).projectBoqRevision
          .findFirst({
            where: {
              projectId: p.project.id,
              status: { in: ["waiting_approval", "manager_approved"] },
              ...(g.actor.name ? { createdBy: { not: g.actor.name } } : {}),
            },
            select: { id: true },
          })
          .catch(() => null));
      // Inquiry-visible (pass3-07 P3-1): managers/approvers see every
      // stage=inquiry project in their list and it auto-selects, but
      // grouped tasks only exist after award/team assignment. Same
      // explicit no-access state instead of 403 + silent panel.
      const inquiryVisible =
        String(p.project.stage || "").toLowerCase() === "inquiry" &&
        (has(g.actor, "projects.manage") || has(g.actor, "projects.boq_approve") ||
          has(g.actor, "projects.view") || has(g.actor, "projects.inquiry"));
      if (approverVisible || inquiryVisible) {
        const message = inquiryVisible && !approverVisible
          ? "This project is still an inquiry — grouped tasks start after it is awarded and a team (PM/AM/supervisor) is assigned. Pick an awarded project from the selector above to see its tasks."
          : "You can see this project because a BOQ revision is waiting for your approval, but grouped tasks are only visible to the project team (PM/AM/supervisor/team). Approve the revision from BOQ Revisions; ask the PM to add you to the team if you need task access.";
        if (view === "suggest") {
          return NextResponse.json({ suggestions: [], accessDenied: true, message }, noStore);
        }
        return NextResponse.json(
          {
            accessDenied: true,
            message,
            canWrite: false,
            project: {
              id: p.project.id, name: p.project.name, projectNumber: p.project.projectNumber,
              stage: p.project.stage, supervisorId: p.project.supervisorId,
            },
            tasks: [],
            summary: { total: 0, grouped: 0, pendingAcceptance: 0, supervisorPending: 0, overdue: 0, awaitingVerification: 0, issuesOpen: 0, byStatus: {} },
          },
          noStore
        );
      }
      return err("Forbidden: project tasks need projects.view (or be the project manager).", 403, "PERMISSION_DENIED");
    }
    if (view === "suggest") {
      return NextResponse.json({ suggestions: await suggestGroups(p.project.id) }, noStore);
    }
    const board = await boardForProject(p.project.id, canSeeRates(g.actor, p.project, g.employeeId));
    return NextResponse.json(
      {
        project: {
          id: p.project.id, name: p.project.name, projectNumber: p.project.projectNumber,
          stage: p.project.stage, supervisorId: p.project.supervisorId,
        },
        canWrite: await canWrite(g.actor, p.project, g.employeeId),
        ...board,
      },
      noStore
    );
  } catch (e: any) {
    if (e instanceof TaskError) return err(e.message, e.status, e.code);
    console.error("Error in GET /api/projects/tasks:", e);
    return err("Failed to load project tasks.", 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const g: any = await gate(req);
    if (g.error) return g.error;
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return err("JSON body is required.");
    const action = str(body.action);
    const actorName = g.actor.name || g.actor.role;

    if (action === "create_grouped_task") {
      const p: any = await projectOr404(str(body.projectId));
      if (p.error) return p.error;
      if (!(await canWrite(g.actor, p.project, g.employeeId))) {
        return err("Forbidden: creating project tasks needs projects.tasks on a project you are a member of (or be the project manager).", 403, "PERMISSION_DENIED");
      }
      const task = await createGroupedTask({
        projectId: p.project.id,
        title: str(body.title),
        groupTitle: str(body.groupTitle) || undefined,
        description: str(body.description) || undefined,
        priority: str(body.priority) || undefined,
        startDate: body.startDate,
        dueDate: body.dueDate,
        estimatedHours: body.estimatedHours,
        ...(canSeeRates(g.actor, p.project, g.employeeId)
          ? { labourBudget: body.labourBudget, materialBudget: body.materialBudget }
          : {}),
        boqLines: Array.isArray(body.boqLines) ? body.boqLines : [],
        dispatch: body.dispatch === true,
        supervisorId: str(body.supervisorId) || undefined,
        teamEmployeeIds: Array.isArray(body.teamEmployeeIds) ? body.teamEmployeeIds : undefined,
        actorName,
      });
      return NextResponse.json({ task }, { status: 201 });
    }

    if (["dispatch_task", "verify_task", "cancel_task", "set_task_budget"].includes(action)) {
      const taskId = str(body.taskId || body.id);
      if (!taskId) return err("taskId is required.");
      const existing = await db.projectTask.findUnique({
        where: { id: taskId },
        select: { projectId: true },
      });
      if (!existing) return err("Task not found.", 404);
      const p: any = await projectOr404(existing.projectId);
      if (p.error) return p.error;
      if (!(await canWrite(g.actor, p.project, g.employeeId))) {
        return err("Forbidden: project task actions need projects.tasks on a project you are a member of (or be the project manager).", 403, "PERMISSION_DENIED");
      }
      if (action === "dispatch_task") {
        const task = await dispatchTask(taskId, {
          actorName,
          supervisorId: str(body.supervisorId) || undefined,
          teamEmployeeIds: Array.isArray(body.teamEmployeeIds) ? body.teamEmployeeIds : undefined,
        });
        return NextResponse.json({ task });
      }
      if (action === "set_task_budget") {
        if (!canSeeRates(g.actor, p.project, g.employeeId)) {
          return err("Forbidden: only the project or assistant manager can set a task budget.", 403, "PERMISSION_DENIED");
        }
        return NextResponse.json({ task: await setTaskBudget(taskId, body, actorName) });
      }
      if (action === "verify_task") {
        return NextResponse.json({ task: await verifyTask(taskId, actorName) });
      }
      return NextResponse.json({ task: await cancelTask(taskId, actorName, str(body.reason) || undefined) });
    }

    return err("Unknown action. Use create_grouped_task, dispatch_task, verify_task, cancel_task, set_task_budget.");
  } catch (e: any) {
    if (e instanceof TaskError) return err(e.message, e.status, e.code);
    console.error("Error in POST /api/projects/tasks:", e);
    return err("Project task action failed.", 500);
  }
}
