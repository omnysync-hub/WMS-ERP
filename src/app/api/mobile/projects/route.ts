export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { resolveJobsActor, type ErpActor } from "@/lib/auth/erpActor";
import { POST as flowPost } from "@/app/api/projects/flow/route";
import { POST as projectsPost } from "@/app/api/projects/route";
import { latestApprovedDrawings, filterDocumentsForSite } from "@/lib/projects/projectDocs";
import { pktTodayStart, pktDateString } from "@/lib/pktTime";
import { isJobPhotoRef, jobPhotoRefExists, readJobPhotoMeta, JOB_PHOTO_URL_PREFIX } from "@/lib/jobPhotos";
import { validateReceiptUrl } from "@/lib/receiptUrl";
import {
  TaskError,
  acceptTask,
  completeTask,
  issueTask,
  myTasks,
  startTask,
} from "@/lib/projects/projectTasks";
import { listAvailableAssets } from "@/lib/projects/availableAssets";
import { materialQuantities } from "@/lib/projects/materialReconciliation";
import { siteFileLink } from "@/lib/projects/siteFileLink";
import { PettyError, createRequest as createPettyRequest, pettyActorCtx } from "@/lib/services/PettyCashService";

/**
 * Mobile Projects API for Field Companion (Projects handling flow PDF,
 * 2026-12-24). Same auth as every mobile endpoint: Authorization Bearer
 * mobile token (resolveJobsActor; employee DB role authoritative).
 * Supervisor/team app steps live here; money/stage gates are NOT
 * re-implemented — writes delegate to POST /api/projects/flow so the
 * app and ERP enforce identical rules.
 *
 * GET  /api/mobile/projects                 -> my projects (PM/AM/supervisor/engineer/team)
 * GET  /api/mobile/projects?projectId=ID    -> project detail (site-scoped)
 * POST { action, projectId, ... }
 *   petty_balance | petty_entry | petty_receipt | petty_day_close
 *   expense_claim | expense_claim_submit
 *   material_request (supervisor-only, enforced in flow)
 *   daily_progress | work_update | wir_request | wir_status
 *   completion_report | assets_custody | asset_list | asset_return
 *   mir_status | mir_submit | signed_dc | material_usage
 *   material_return_request | material_return | latest_drawing
 * Material chain (module 06): supervisor requests -> AM accepts in
 * ERP -> store issues product DC (partial ok, shortfall PR) ->
 * signed_dc -> supervisor material_usage daily -> MIR on used qty
 * -> material_return_request for the remainder, store confirms.
 */

const db = prisma as any;
const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
const err = (message: string, status = 400, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ error: message, ...extra }, { status });

async function employeeIdOf(actor: ErpActor): Promise<string | null> {
  if (!actor?.id || actor.role === "anonymous") return null;
  const byId = await prisma.employee.findUnique({ where: { id: actor.id }, select: { id: true } });
  if (byId) return byId.id;
  const byUser = await prisma.employee.findUnique({ where: { erpUserId: actor.id }, select: { id: true } });
  return byUser?.id ?? null;
}

function roleInProject(project: any, employeeId: string, _teamRoles?: Map<string, string>) {
  // Identity columns ONLY (slice23 P0-5): a team row carrying
  // projectRole pm/supervisor/engineer used to grant rates, unfiltered
  // documents and mir_submit here while flow identity checks denied the
  // same person. Team rows are members; their projectRole stays a
  // display label in the team list.
  if (project.managerId === employeeId) return "pm";
  if (project.assistantManagerId === employeeId) return "assistant_manager";
  if (project.supervisorId === employeeId) return "supervisor";
  if (project.engineerId === employeeId) return "engineer";
  return "member";
}

type NameMap = Map<string, { name: string | null; designation: string | null }>;
type AttendanceMap = Map<string, { checkInAt: string | null; checkOutAt: string | null; status: string }>;

/** Leadership names (supervisorName etc.) for a set of projects. */
async function leadershipNames(projects: any[]): Promise<NameMap> {
  const ids = new Set<string>();
  for (const p of projects) {
    for (const id of [p.managerId, p.assistantManagerId, p.supervisorId, p.engineerId]) {
      if (id) ids.add(id);
    }
  }
  const map: NameMap = new Map();
  if (!ids.size) return map;
  const rows = await prisma.employee.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, name: true, designation: true },
  });
  for (const r of rows) map.set(r.id, { name: r.name, designation: r.designation });
  return map;
}

/**
 * Today's SITE attendance (slice07): only AttendanceLog punches linked
 * to the project count. Machine/DevicePunch rows are office presence
 * and never count as site attendance. Flagged unresolved punches show
 * "flagged", never absent. Keyed `${projectId}:${employeeId}`.
 */
async function attendanceToday(projects: any[]): Promise<AttendanceMap> {
  const map: AttendanceMap = new Map();
  const projectIds = [...new Set(projects.map((p) => p.id).filter(Boolean))];
  if (!projectIds.length) return map;
  const start = pktTodayStart();
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  const logs = await (prisma as any).attendanceLog.findMany({
    where: {
      projectId: { in: projectIds },
      timestamp: { gte: start, lt: end },
      result: { not: "superseded" },
    },
    select: { projectId: true, employeeId: true, timestamp: true, punchType: true, notes: true, flaggedForReview: true, flagResolvedAt: true },
    orderBy: { timestamp: "asc" },
  }).catch(() => [] as any[]);
  for (const l of logs as any[]) {
    const key = `${l.projectId}:${l.employeeId}`;
    const cur = map.get(key) || { checkInAt: null, checkOutAt: null, status: "not_marked" };
    const iso = new Date(l.timestamp).toISOString();
    const isOut = l.punchType === "CHECK_OUT" || String(l.notes || "").startsWith("[CHECK_OUT]");
    if (isOut) cur.checkOutAt = iso;
    else if (!cur.checkInAt) cur.checkInAt = iso;
    if (l.flaggedForReview && !l.flagResolvedAt) cur.status = "flagged";
    map.set(key, cur);
  }
  for (const cur of map.values()) {
    if (cur.status !== "flagged") cur.status = cur.checkOutAt ? "checked_out" : "present";
  }
  return map;
}

function rosterIds(project: any): string[] {
  const ids = (project.teamMembers || []).map((m: any) => m.employeeId);
  for (const id of [project.managerId, project.assistantManagerId, project.supervisorId, project.engineerId]) {
    if (id) ids.push(id);
  }
  return ids;
}

/** Material row DTO: rates/stock/procurement ids are office data. */
function presentMaterial(m: any, seeRates: boolean, usageRows?: any[]) {
  const quantities = materialQuantities(m, usageRows);
  if (seeRates) return { ...m, quantities, ...(usageRows ? { usageRows } : {}) };
  const {
    estimatedRate: _er, actualRate: _ar, prId: _pr, productId: _pid,
    stockQty: _sq, stockLedgerId: _sl, returnLedgerId: _rl,
    stockUnitCost: _suc, ...rest
  } = m;
  // The phone only needs to know a signed paper is on file, not carry it.
  if (String(rest.signedDcUrl || "").startsWith("data:")) rest.signedDcUrl = "on-file";
  if (String(rest.mirSignedUrl || "").startsWith("data:")) rest.mirSignedUrl = "on-file";
  return { ...rest, quantities, ...(usageRows ? { usageRows } : {}) };
}

/** Evidence check for direct mobile writes (mir_submit); flow re-checks delegated ones. */
async function evidenceError(value: string, ownerIds: string[], officeOnBehalf: boolean): Promise<string | null> {
  const v = str(value);
  if (!v) return "Evidence file is required.";
  if (isJobPhotoRef(v as unknown)) {
    if (!(await jobPhotoRefExists(v))) return "Evidence photo was not found on the server — upload the photo again and retry.";
    const meta = await readJobPhotoMeta(v.slice(JOB_PHOTO_URL_PREFIX.length));
    if (meta?.ownerId && !ownerIds.includes(meta.ownerId) && !officeOnBehalf) {
      return "Evidence photo belongs to another user — upload your own photo of the document.";
    }
    return null;
  }
  if (/^data:application\/pdf;base64,[A-Za-z0-9+/]+={0,2}$/.test(v)) {
    return v.length > 2_700_000 ? "Evidence PDF is too large (max ~2 MB)." : null;
  }
  const checked = validateReceiptUrl(v);
  return checked.ok ? null : `Evidence must be an uploaded photo/document, not a typed link (${checked.error})`;
}

/** Uploaded files are stored inside the record; phones get "there is a file", not megabytes of it. */
function withoutInlineFile<T extends { url?: string | null }>(d: T) {
  const inline = String(d.url || "").startsWith("data:");
  return { ...d, url: inline ? null : d.url, hasFile: !!d.url };
}

/** Drop pictures stored inside a progress row (web uploads), keeping how many there are. */
function lightPhotos(row: any) {
  const photos = Array.isArray(row.photos) ? row.photos : [];
  return { ...row, photoCount: photos.length, photos: photos.filter((p: any) => !String(p).startsWith("data:")) };
}

function siteDocuments(documents: any[], role: string): any[] {
  if (role === "pm" || role === "assistant_manager") return documents;
  return filterDocumentsForSite(documents, role === "engineer" ? ["survey", "heat_load"] : []);
}

async function myProjects(employeeId: string) {
  const memberships = await prisma.projectTeamMember.findMany({
    where: { employeeId },
    select: { projectId: true, projectRole: true },
  });
  const teamRoles = new Map(memberships.map((m) => [m.projectId, m.projectRole]));
  // Direct task assignees (pass5 integrator): a task assigned via
  // assignedTechnicianId without a team/roster row must still reach
  // task_accept — the membership gate 404'd before the self-heal.
  const directTasks = await prisma.projectTask.findMany({
    where: { assignedTechnicianId: employeeId, status: { not: "Cancelled" } },
    select: { projectId: true },
  }).catch(() => [] as { projectId: string }[]);
  const directProjectIds = [...new Set(directTasks.map((t) => t.projectId))];
  // Task-roster members (QA 2027-01-01 P3): a dispatched supervisor/team
  // row must reach task_list/accept even without a team row.
  const rosterTasks = await prisma.projectTaskAssignment.findMany({
    where: { employeeId, task: { status: { not: "Cancelled" } } },
    select: { task: { select: { projectId: true } } },
  }).catch(() => [] as { task: { projectId: string } }[]);
  for (const r of rosterTasks) {
    if (!directProjectIds.includes(r.task.projectId)) directProjectIds.push(r.task.projectId);
  }
  const projects = await db.project.findMany({
    where: {
      OR: [
        { managerId: employeeId },
        { assistantManagerId: employeeId },
        { supervisorId: employeeId },
        { engineerId: employeeId },
        { id: { in: [...memberships.map((m) => m.projectId), ...directProjectIds] } },
      ],
    },
    include: {
      customer: { select: { id: true, name: true } },
      boqItems: { orderBy: { itemCode: "asc" } },
      teamMembers: { include: { employee: { select: { id: true, name: true, designation: true } } } },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return { projects, teamRoles };
}

function presentProject(
  project: any,
  employeeId: string,
  teamRoles: Map<string, string>,
  names: NameMap = new Map(),
  attendance: AttendanceMap = new Map()
) {
  const role = roleInProject(project, employeeId, teamRoles);
  const seeRates = role === "pm" || role === "assistant_manager";
  const seeContactPhone = seeRates || role === "supervisor";
  const nameOf = (id: string | null) =>
    (id && (names.get(id)?.name ||
      (project.teamMembers || []).find((m: any) => m.employeeId === id)?.employee?.name)) || null;
  const memberRow = (employeeId2: string, name: any, designation: any, projectRole: string) => {
    const att = attendance.get(`${project.id}:${employeeId2}`);
    return {
      employeeId: employeeId2, name, designation, projectRole,
      presentToday: att?.status === "present",
      attendanceToday: att?.status || "not_marked",
      checkInAt: att?.checkInAt || null,
      checkOutAt: att?.checkOutAt || null,
    };
  };
  const team = (project.teamMembers || []).map((m: any) =>
    memberRow(m.employeeId, m.employee?.name, m.employee?.designation, m.projectRole)
  );
  // Leadership belongs in the roster too (slice23 P1-11): PM/AM/
  // supervisor/engineer were missing unless a team row also existed.
  const leadership: Array<[string | null, string]> = [
    [project.managerId, "pm"],
    [project.assistantManagerId, "assistant_manager"],
    [project.supervisorId, "supervisor"],
    [project.engineerId, "engineer"],
  ];
  for (const [id, projectRole] of leadership) {
    if (id && !team.some((t: any) => t.employeeId === id)) {
      team.push(memberRow(id, nameOf(id), names.get(id)?.designation || null, projectRole));
    }
  }
  return {
    id: project.id,
    projectNumber: project.projectNumber,
    name: project.name,
    stage: project.stage,
    status: project.status,
    customer: project.customer,
    siteAddress: project.siteAddress,
    scope: project.scope,
    contactName: project.contactName,
    // Client phone is supervisor/PM/AM only (slice22 P0-1).
    ...(seeContactPhone ? { contactPhone: project.contactPhone } : {}),
    roleInProject: role,
    isSupervisor: role === "supervisor",
    supervisorId: project.supervisorId,
    supervisorName: nameOf(project.supervisorId),
    managerId: project.managerId,
    managerName: nameOf(project.managerId),
    assistantManagerId: project.assistantManagerId,
    assistantManagerName: nameOf(project.assistantManagerId),
    engineerId: project.engineerId,
    engineerName: nameOf(project.engineerId),
    attendanceDate: pktDateString(),
    attendancePresent: team.filter((t: any) => t.presentToday).length,
    attendanceTotal: team.length,
    myAttendanceToday: attendance.get(`${project.id}:${employeeId}`)?.status || "not_marked",
    drawingsRequired: project.drawingsRequired,
    completionStatus: project.completionStatus,
    completionReportedAt: project.completionReportedAt || null,
    // Which finishing papers this project needs (PM/AM may switch some off).
    papersNeeded: {
      tests: project.completionTestsRequired !== false,
      snag: project.completionSnagRequired !== false,
      warranty: project.completionWarrantyRequired !== false,
    },
    // Money figures are office data; site roles get no contract/rates.
    ...(seeRates
      ? { contractValue: project.contractValue, invoicedAmount: project.invoicedAmount }
      : {}),
    boqItems: (project.boqItems || [])
      .filter((i: any) => !(Number(i.version) === 0 && i.changeOrderRef))
      .map((i: any) => ({
        id: i.id, itemCode: i.itemCode, description: i.description, unit: i.unit,
        plannedQty: i.plannedQty, completedQty: i.completedQty, category: i.category,
        ...(seeRates ? { unitRate: i.unitRate, costRate: i.costRate } : {}),
      })),
    attendance: {
      date: pktDateString(pktTodayStart()),
      present: team.filter((t: any) => t.presentToday).length,
      total: team.length,
      myStatus: team.find((t: any) => t.employeeId === employeeId)?.attendanceToday || "not_marked",
    },
    team,
  };
}

async function pettySummary(projectId: string, employeeId: string, role: string) {
  // Payload masking (slice22 P0-1 / slice23 P0-4): PM/AM see every day;
  // the supervisor sees the petty float days + his own claim days; team
  // and engineer see ONLY their own own-pocket claim days — never the
  // float balance, issued amount, or a colleague's claim entries/receipts.
  const seeFloat = role === "pm" || role === "assistant_manager" || role === "supervisor";
  const where = role === "pm" || role === "assistant_manager"
    ? { projectId }
    : role === "supervisor"
      ? { projectId, OR: [{ mode: "petty" }, { supervisorId: employeeId }] }
      : { projectId, mode: "own_pocket", supervisorId: employeeId };
  const days = await db.projectPettyCashDay.findMany({
    where,
    include: { entries: { orderBy: { createdAt: "asc" } } },
    orderBy: { date: "desc" },
    take: 30,
  });
  const withBalance = days.map((d: any) => {
    const spent = round2((d.entries || []).reduce((s: number, e: any) => s + num(e.amount), 0));
    const entries = (d.entries || []).map((e: any) =>
      String(e.receiptUrl || "").startsWith("data:") ? { ...e, receiptUrl: "on-file" } : e);
    return { ...d, entries, spent, remaining: round2(num(d.opening) + num(d.issued) - spent) };
  });
  const open = withBalance.find((d: any) => d.mode === "petty" && d.status === "open") || null;
  const uncleared = withBalance.find((d: any) => d.mode === "petty" && ["open", "closed", "pm_approved"].includes(d.status)) || null;
  const myClaim = withBalance.find(
    (d: any) => d.mode === "own_pocket" && d.supervisorId === employeeId && ["open", "closed", "claim_submitted"].includes(d.status)
  ) || null;
  return {
    balance: seeFloat && open ? open.remaining : 0,
    // Explicit mode fields (slice08 P1-3): app must not infer issued
    // from days.length — a closed/cleared day is not spendable petty.
    issued: seeFloat ? !!open : false,
    issuedTotal: seeFloat && open ? round2(num(open.opening) + num(open.issued)) : 0,
    unclearedDay: seeFloat ? uncleared : null,
    unclearedRemaining: seeFloat && uncleared ? uncleared.remaining : 0,
    openDay: seeFloat ? open : null,
    myExpenseClaimDay: myClaim,
    // Role-correct "today" (slice22 P1-8): team claim day is not hidden
    // behind the supervisor's open petty day.
    today: seeFloat ? open || myClaim : myClaim,
    days: withBalance,
  };
}

async function requireMember(req: NextRequest, projectId?: string) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return { error: resolved.error };
  const actor = resolved.actor;
  if (!actor.role || actor.role === "anonymous") {
    return { error: err("Forbidden: sign in with the mobile app.", 403, { code: "PERMISSION_DENIED" }) };
  }
  const employeeId = await employeeIdOf(actor);
  if (!employeeId) return { error: err("Forbidden: no employee profile linked to this login.", 403) };
  if (!projectId) return { actor, employeeId };
  const { projects, teamRoles } = await myProjects(employeeId);
  const project = projects.find((p: any) => p.id === projectId);
  if (!project) return { error: err("Project not found or you are not on this project team.", 404) };
  return { actor, employeeId, project, teamRoles, role: roleInProject(project, employeeId, teamRoles) };
}

const OFFICE_FIGURES = new Set([
  "contractValue", "invoicedAmount", "totalBudget", "unitRate", "costRate", "estimatedRate", "actualRate",
  "stockUnitCost", "stockQty", "stockLedgerId", "returnLedgerId", "labourBudget", "materialBudget",
  "boqValue", "overrunIssue",
]);

function withoutOfficeFigures(value: any): any {
  if (Array.isArray(value)) return value.map(withoutOfficeFigures);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).filter(([k]) => !OFFICE_FIGURES.has(k)).map(([k, v]) => [k, withoutOfficeFigures(v)])
  );
}

/** Answers to site staff carry no rates or budgets, in the data or in the sentence. */
async function siteSafe(res: Response, role: string): Promise<Response> {
  if (role === "pm" || role === "assistant_manager") return res;
  const data = await res.clone().json().catch(() => null);
  if (!data || typeof data !== "object") return res;
  const code = str(data.code);
  if (!res.ok && code.startsWith("OVERRUN") && /PKR/.test(str(data.error))) {
    return NextResponse.json({
      error: code === "OVERRUN_WARNING"
        ? "This is more than planned for this work. If it is really needed, write why and send it again."
        : "This is more than planned for this work. Ask your manager to approve the extra first.",
      code,
      ...(data.requiresAcknowledgement ? { requiresAcknowledgement: true } : {}),
    }, { status: res.status });
  }
  return NextResponse.json(withoutOfficeFigures(data), { status: res.status });
}

/** Delegate a write to the flow API with the caller's auth headers. */
async function delegateFlow(req: NextRequest, role: string, body: Record<string, unknown>) {
  const headers = new Headers(req.headers);
  headers.set("content-type", "application/json");
  const inner = new NextRequest(req.url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return siteSafe(await flowPost(inner), role);
}

export async function GET(req: NextRequest) {
  try {
    const projectId = new URL(req.url).searchParams.get("projectId") || "";
    const noStore = { headers: { "Cache-Control": "no-store" } };
    if (!projectId) {
      const gate: any = await requireMember(req);
      if (gate.error) return gate.error;
      const { projects, teamRoles } = await myProjects(gate.employeeId);
      const [names, attendance] = await Promise.all([
        leadershipNames(projects),
        attendanceToday(projects),
      ]);
      const out = [];
      for (const p of projects) {
        const role = roleInProject(p, gate.employeeId, teamRoles);
        const seeFloat = ["pm", "assistant_manager", "supervisor"].includes(role);
        const myTaskRows = await myTasks(gate.employeeId, p.id).catch(() => [] as any[]);
        out.push({
          ...presentProject(p, gate.employeeId, teamRoles, names, attendance),
          pendingTaskAccepts: myTaskRows.filter((x: any) => x.needsMyAcceptance).length,
          // Float balance is supervisor/PM/AM data; team list rows carry
          // no petty figures at all (slice22 P0-1).
          petty: seeFloat
            ? await pettySummary(p.id, gate.employeeId, role).then((s) => ({
                balance: s.balance, issued: s.issued, openDayId: s.openDay?.id || null,
              }))
            : { issued: false, openDayId: null },
        });
      }
      return NextResponse.json({ projects: out }, noStore);
    }
    const gate: any = await requireMember(req, projectId);
    if (gate.error) return gate.error;
    const [documents, materials, progress, custody, petty, names, attendance, tasks] = await Promise.all([
      prisma.projectDocument.findMany({ where: { projectId }, orderBy: { createdAt: "desc" } }),
      db.projectMaterialRequest.findMany({ where: { projectId }, orderBy: { createdAt: "desc" } }),
      db.projectDailyProgress.findMany({ where: { projectId }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 100 }),
      db.projectAssetCustody.findMany({ where: { projectId }, orderBy: { issuedAt: "desc" } }),
      pettySummary(projectId, gate.employeeId, gate.role),
      leadershipNames([gate.project]),
      attendanceToday([gate.project]),
      // My dispatched grouped tasks (module 05). Empty until sql-05 is
      // applied / tasks are dispatched; never breaks project detail.
      myTasks(gate.employeeId, projectId).catch(() => [] as any[]),
    ]);
    const seeRates = ["pm", "assistant_manager"].includes(gate.role);
    const materialUsage = await db.projectMaterialUsage.findMany({
      where: { projectId }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 500,
    }).catch(() => []);
    const materialReturns = await db.projectMaterialReturn.findMany({
      where: { projectId }, orderBy: { createdAt: "desc" }, take: 200,
    }).catch(() => []);
    // Module 15 contract: my petty requests + asset requests for this project.
    const pettyRequests = await db.pettyCashRequest.findMany({
      where: { projectId, OR: [{ requesterEmployeeId: gate.employeeId }, ...(seeRates ? [{}] : [])] },
      orderBy: { createdAt: "desc" }, take: 50,
    }).catch(() => []);
    const assetRequests = await db.projectAssetRequest.findMany({
      where: { projectId }, orderBy: { createdAt: "desc" }, take: 100,
    }).catch(() => []);
    // Tools the site can ask for; members who only do tasks do not request assets.
    const availableAssets = gate.role === "member" ? [] : await listAvailableAssets();
    return NextResponse.json({
      availableAssets,
      project: presentProject(gate.project, gate.employeeId, gate.teamRoles, names, attendance),
      petty,
      materialRequests: materials.map((m: any) => ({
        ...presentMaterial(m, seeRates, materialUsage.filter((u: any) => u.materialRequestId === m.id)),
        returnRows: materialReturns.filter((r: any) => r.materialRequestId === m.id),
      })),
      dailyProgress: progress.map(lightPhotos),
      assetCustody: custody,
      // Documents allow-listed per role: PM/AM full register; engineer
      // site set + survey/heat-load (technical, no money kinds);
      // supervisor/team site set only, drawings latest-approved.
      documents: siteDocuments(documents, gate.role).map(withoutInlineFile),
      latestDrawings: latestApprovedDrawings(documents as any).map((d: any) => withoutInlineFile(d)),
      tasks,
      pendingTaskAcceptance: tasks.filter((t: any) => t.needsMyAcceptance).length,
      pendingTaskAccepts: tasks.filter((t: any) => t.needsMyAcceptance).length,
      pettyRequests: pettyRequests.map((r: any) => ({
        id: r.id, amount: Number(r.requestedAmount), purpose: r.purpose, status: r.status,
        slipNumber: r.slipNumber, session: r.businessDate, requestedByName: r.requesterName,
        requestedById: r.requesterEmployeeId, createdAt: r.createdAt,
        decisionNote: r.rejectReason || null,
      })),
      assetRequests: assetRequests.map((r: any) => ({
        id: r.id, assetName: r.assetName, quantity: r.quantity, purpose: r.purpose,
        neededByDate: r.neededByDate, status: r.status, requestedByName: r.requestedByName,
        requestedById: r.requestedById, createdAt: r.createdAt, decisionNote: r.decisionNote,
      })),
    }, noStore);
  } catch (e: any) {
    console.error("Error in GET /api/mobile/projects:", e);
    return err("Failed to load projects.", 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return err("JSON body is required.");
    const ACTION_ALIASES: Record<string, string> = {
      petty_add_entry: "petty_entry",
      petty_close_day: "petty_day_close",
      daily_progress_post: "daily_progress",
      work_update_post: "work_update",
    };
    const action = ACTION_ALIASES[str(body.action)] || str(body.action);
    let projectId = str(body.projectId);
    // App sends task actions as {taskId} only (OTA plan flag): derive
    // the project from the task; membership gate below still applies.
    if (!projectId && ["task_accept", "task_start", "task_complete", "task_issue"].includes(action)) {
      const taskId = str(body.taskId || body.id);
      if (taskId) {
        const task = await db.projectTask.findUnique({ where: { id: taskId }, select: { projectId: true } }).catch(() => null);
        if (task) projectId = task.projectId;
      }
    }
    // App payload aliases (slice08/14): category/note/receiptUrls map to
    // flow title/head/receiptUrl so older app builds cannot fail silently.
    if (!str(body.receiptUrl) && Array.isArray(body.receiptUrls) && body.receiptUrls.length) {
      body.receiptUrl = str(body.receiptUrls[0]);
    }
    if (!str(body.title) && (str(body.category) || str(body.note))) {
      body.title = [str(body.category), str(body.note)].filter(Boolean).join(": ");
    }
    if (!str(body.head) && str(body.category)) {
      const c = str(body.category).toLowerCase();
      body.head = c.includes("material") ? "material"
        : c.includes("labour") || c.includes("labor") ? "labour"
        : c.includes("transport") || c.includes("fuel") ? "transport"
        : "petty_cash";
    }
    if (!action) return err("action is required.");
    // Cross-project task list (supervisor/team "my jobs") needs no projectId.
    if (action === "task_list" && !projectId) {
      const gateAll: any = await requireMember(req);
      if (gateAll.error) return gateAll.error;
      try {
        const tasks = await myTasks(gateAll.employeeId);
        return NextResponse.json({
          tasks,
          pendingTaskAcceptance: tasks.filter((t: any) => t.needsMyAcceptance).length,
        });
      } catch (e: any) {
        if (e instanceof TaskError) return err(e.message, e.status, { code: e.code });
        throw e;
      }
    }
    if (!projectId) return err("projectId is required.");
    const gate: any = await requireMember(req, projectId);
    if (gate.error) return gate.error;
    const { employeeId, role } = gate;
    // Field allow-lists (slice23 P0-2): never spread the client body into
    // flow — a team phone must not set estimatedRate/productId/day owner
    // or any other field the action does not own.
    const pick = (fields: string[]) => {
      const out: Record<string, unknown> = {};
      for (const f of fields) if (body[f] !== undefined) out[f] = body[f];
      return out;
    };

    switch (action) {
      case "petty_balance":
        return NextResponse.json(await pettySummary(projectId, employeeId, role));

      case "petty_entry":
      case "petty_receipt": {
        // Receipt photo mandatory per entry (flow enforces a real
        // uploaded evidence file, not any string).
        if (!str(body.receiptUrl)) return err("Receipt photo is required for every petty entry (receiptUrl).");
        return delegateFlow(req, role, {
          ...pick(["dayId", "mode", "title", "amount", "receiptUrl", "head", "boqItemId", "acknowledgeOverrun", "overrunReason"]),
          action: "petty_add_entry", projectId,
        });
      }

      case "petty_day_close": {
        let dayId = str(body.dayId);
        if (!dayId) {
          const summary = await pettySummary(projectId, employeeId, role);
          dayId = summary.today?.id || "";
        }
        if (!dayId) return err("No open petty day to close.");
        return delegateFlow(req, role, { action: "petty_close_day", projectId, dayId });
      }

      case "expense_claim": {
        // Own-pocket claim (no petty issued): receipt mandatory, charged
        // to this project, own day per person.
        if (!str(body.receiptUrl)) return err("Receipt photo is required for every expense claim (receiptUrl).");
        if (!str(body.title)) return err("title is required.");
        if (!(num(body.amount) > 0)) return err("amount must be greater than zero.");
        let day = await db.projectPettyCashDay.findFirst({
          where: { projectId, mode: "own_pocket", status: "open", supervisorId: employeeId },
        });
        if (!day) {
          const opened = await delegateFlow(req, role, {
            action: "petty_issue", projectId, mode: "own_pocket", supervisorId: employeeId,
            date: body.date,
          });
          if (!opened.ok) return opened;
          day = await opened.clone().json().catch(() => null);
          if (!day?.id) return err("Could not open expense claim day.", 500);
        }
        return delegateFlow(req, role, {
          action: "petty_add_entry", projectId, dayId: day.id, mode: "own_pocket",
          title: body.title, amount: body.amount, receiptUrl: body.receiptUrl,
          head: body.head || "petty_cash", boqItemId: body.boqItemId,
          acknowledgeOverrun: body.acknowledgeOverrun, overrunReason: body.overrunReason,
        });
      }

      case "expense_claim_submit": {
        // Oldest closed-unsubmitted claim first, so it is never stranded
        // behind a newer open day (slice23 P1-11).
        const day =
          (await db.projectPettyCashDay.findFirst({
            where: { projectId, mode: "own_pocket", supervisorId: employeeId, status: "closed" },
            orderBy: { date: "asc" },
          })) ||
          (await db.projectPettyCashDay.findFirst({
            where: { projectId, mode: "own_pocket", supervisorId: employeeId, status: "open" },
            orderBy: { date: "desc" },
          }));
        if (!day) return err("No open expense claim day to submit.");
        if (day.status === "open") {
          const closed = await delegateFlow(req, role, { action: "petty_close_day", projectId, dayId: day.id });
          if (!closed.ok) return closed;
        }
        return delegateFlow(req, role, { action: "petty_submit_claim", projectId, dayId: day.id });
      }

      case "material_request":
        // Supervisor-only: enforced in flow (team gets SUPERVISOR_ONLY).
        // No client estimatedRate/productId: rate derives from the BOQ
        // line server-side, so the overrun gate cannot be low-balled.
        return delegateFlow(req, role, {
          ...pick(["title", "qty", "boqItemId", "acknowledgeOverrun", "overrunReason"]),
          action: "material_request_create", projectId,
        });

      case "daily_progress":
        return delegateFlow(req, role, {
          ...pick(["workDone", "note", "problems", "photos", "photoUrls", "date",
            "completionPercent", "boqItemId", "boqQuantities", "boqLines", "qtyDone",
            "teamPresent", "teamPresentIds", "hiddenWork", "requestWir", "wirRequested"]),
          action: "daily_progress_post", projectId,
        });

      case "work_update": {
        // Team work update: note/problems/photos/date ONLY. Completion %,
        // BOQ quantities, team-present and WIR fields are supervisor-only
        // and are stripped here (flow also refuses them), so a team phone
        // cannot request a WIR or set figures through this door.
        const payload = pick(["workDone", "note", "problems", "photos", "photoUrls", "date"]);
        // Photo-only update is a real site update (slice22 P1-6): default
        // the note instead of failing the allowed path with a raw 400.
        const hasPhotos = (Array.isArray(payload.photos) && payload.photos.length > 0) ||
          (Array.isArray(payload.photoUrls) && payload.photoUrls.length > 0);
        if (!str(payload.workDone) && !str(payload.note) && hasPhotos) {
          payload.workDone = "Photo update from site";
        }
        return delegateFlow(req, role, { ...payload, action: "daily_progress_post", projectId });
      }

      case "wir_request":
        return delegateFlow(req, role, {
          ...pick(["dailyProgressId", "progressId", "photo", "photoUrl", "wirNotes"]),
          action: "wir_request", projectId,
        });

      case "wir_status": {
        const rows = await db.projectDailyProgress.findMany({
          where: { projectId, wirStatus: { not: "none" } },
          orderBy: { createdAt: "desc" }, take: 50,
        });
        return NextResponse.json({ wir: rows });
      }

      case "completion_report":
        // Supervisor reports (PDF order); PM/AM submits after signatures.
        return delegateFlow(req, role, { ...pick(["notes", "note", "photoUrls", "photos"]), action: "report_work_completion", projectId });

      case "add_document": {
        // Site-produced completion documents (test/snag/as-built/warranty)
        // upload from the app; register rules live in /api/projects.
        const headers = new Headers(req.headers);
        headers.set("content-type", "application/json");
        const inner = new NextRequest(req.url, {
          method: "POST", headers,
          body: JSON.stringify({
            ...pick(["kind", "subtype", "result", "title", "url", "notes", "drawingType"]),
            // The office records the signature when it checks the paper; the
            // name the supervisor gives travels as a note for that person.
            ...(str(body.signedByName) ? { notes: [str(body.notes), `Signed for the client by ${str(body.signedByName).slice(0, 120)}`].filter(Boolean).join(". ") } : {}),
            action: "add_document", projectId,
          }),
        });
        return projectsPost(inner);
      }

      case "assets_custody": {
        const custody = await db.projectAssetCustody.findMany({
          where: { projectId }, orderBy: { issuedAt: "desc" },
        });
        return NextResponse.json({
          custody: custody.map((c: any) => ({ ...c, mine: c.issuedToId === employeeId })),
          mine: custody.filter((c: any) => c.issuedToId === employeeId && ["issued", "acknowledged", "return_requested"].includes(c.status)),
        });
      }

      case "asset_acknowledge":
        return delegateFlow(req, role, { ...pick(["custodyId", "assetId"]), action: "acknowledge_asset", projectId });

      case "asset_return":
        // Holder requests return; Store/Admin confirms take-back in ERP.
        return delegateFlow(req, role, {
          ...pick(["assetId", "custodyId", "conditionNotes", "note", "photoUrls", "photoUrl"]),
          action: "request_asset_return", projectId,
        });

      case "mir_status": {
        const materials = await db.projectMaterialRequest.findMany({
          where: { projectId }, orderBy: { createdAt: "desc" },
        });
        return NextResponse.json({
          materials: materials.map((m: any) => ({
            id: m.id, title: m.title, qty: m.qty, unit: m.unit, status: m.status,
            dcNumber: m.dcNumber, signedDcUrl: m.signedDcUrl,
            mirStatus: m.mirStatus, mirSignedUrl: m.mirSignedUrl,
            quantities: materialQuantities(m),
          })),
        });
      }

      case "mir_submit": {
        // Site uploads signed MIR; PM/AM approval (installed) stays in ERP.
        if (!["supervisor", "pm", "assistant_manager"].includes(role)) {
          return err("Only the supervisor (or PM/AM) can submit a signed MIR.", 403, { code: "SUPERVISOR_ONLY" });
        }
        const requestId = str(body.requestId || body.materialRequestId);
        const mirSignedUrl = str(body.mirSignedUrl);
        if (!requestId || !mirSignedUrl) return err("requestId and mirSignedUrl are required.");
        const request = await db.projectMaterialRequest.findFirst({ where: { id: requestId, projectId } });
        if (!request) return err("Material request not found.", 404);
        if (!["delivered", "partially_issued"].includes(request.status) || !request.signedDcUrl) {
          return err("MIR needs delivered material with a signed DC first.");
        }
        if (request.mirStatus === "approved") {
          return err("MIR is already approved and material installed.", 409);
        }
        // No swapping the signed file while PM/AM review is pending
        // (slice23 P2-15); a corrected MIR is only for after rejection
        // (rejected file was cleared at rejection time).
        if (request.mirStatus === "pending" && request.mirSignedUrl) {
          return err("Signed MIR is already submitted and awaiting PM/AM approval. It can only be replaced after a rejection.", 409, { code: "MIR_ALREADY_PENDING" });
        }
        const mirError = await evidenceError(mirSignedUrl, [employeeId, gate.actor.id].filter(Boolean), role !== "supervisor");
        if (mirError) return err(mirError, 400, { code: "EVIDENCE_INVALID" });
        const updated = await db.projectMaterialRequest.update({
          where: { id: requestId }, data: { mirSignedUrl, mirStatus: "pending" },
        });
        await db.projectStageEvent.create({
          data: {
            projectId, stage: gate.project.stage || "in_execution", action: "mir_submit",
            actor: gate.actor.name || gate.actor.role,
            notes: `Signed MIR submitted: ${request.title}`,
          },
        }).catch(() => null);
        return NextResponse.json({
          ...presentMaterial(updated, ["pm", "assistant_manager"].includes(role)),
          message: "Signed MIR submitted for PM/AM approval.",
        });
      }

      case "signed_dc":
        return delegateFlow(req, role, {
          ...pick(["requestId", "materialRequestId", "signedDcUrl", "deliveredQty", "signedByName"]),
          action: "material_signed_dc", projectId,
        });

      case "material_usage": {
        // Daily usage: supervisor posts what was used today (+ wastage);
        // flow caps cumulative used + returned at delivered qty.
        if (!["supervisor", "pm", "assistant_manager"].includes(role)) {
          return err("Only the supervisor (or PM/AM) can post daily material usage.", 403, { code: "SUPERVISOR_ONLY" });
        }
        return delegateFlow(req, role, {
          ...pick(["requestId", "materialRequestId", "qtyUsed", "usedQty", "wastageQty", "date", "note", "notes", "photoUrl", "idempotencyKey"]),
          action: "material_usage_post", projectId,
        });
      }

      case "material_return_request": {
        // Final return of the remaining (issued - used - returned):
        // supervisor requests with condition/photo; store confirms
        // receipt in ERP before anything restocks.
        if (!["supervisor", "pm", "assistant_manager"].includes(role)) {
          return err("Only the supervisor (or PM/AM) can request a material return.", 403, { code: "SUPERVISOR_ONLY" });
        }
        return delegateFlow(req, role, {
          ...pick(["requestId", "materialRequestId", "returnQty", "returnNote", "notes", "note", "photoUrl", "returnPhotoUrl", "idempotencyKey"]),
          action: "material_return_request", projectId,
        });
      }

      case "material_return": {
        // Legacy door: supervisor return now creates a return REQUEST
        // (store confirms receipt in ERP; no restock until then).
        if (!["supervisor", "pm", "assistant_manager"].includes(role)) {
          return err("Only the supervisor (or PM/AM) can record a material return.", 403, { code: "SUPERVISOR_ONLY" });
        }
        return delegateFlow(req, role, {
          ...pick(["requestId", "materialRequestId", "returnQty", "returnNote", "notes", "note", "surplus", "photoUrl", "returnPhotoUrl", "idempotencyKey"]),
          action: "material_return", projectId,
        });
      }

      case "latest_drawing": {
        const documents = await prisma.projectDocument.findMany({
          where: { projectId, kind: "drawing" }, orderBy: { createdAt: "desc" },
        });
        return NextResponse.json({ drawings: latestApprovedDrawings(documents as any).map((d: any) => withoutInlineFile(d)) });
      }

      case "document_link": {
        // Open one file in the phone's viewer. Same visibility as the
        // document list: anything the caller may not list is "not found".
        const documentId = str(body.documentId);
        const documents = await prisma.projectDocument.findMany({ where: { projectId } });
        const visible = [...siteDocuments(documents, role), ...latestApprovedDrawings(documents as any)];
        const doc = visible.find((d: any) => d.id === documentId && d.url);
        if (!doc) return err("That file is not available to you. Refresh the list.", 404);
        return NextResponse.json({ url: siteFileLink(documentId) });
      }

      // ---- Module 05: grouped BOQ tasks, supervisor + team accept ----
      // Roster-scoped in projectTasks.ts: only dispatched supervisor/team
      // rows can accept/start/complete; accept is idempotent (offline
      // retry safe); there is no decline — task_issue escalates to PM.
      case "task_list": {
        try {
          const tasks = await myTasks(employeeId, projectId);
          return NextResponse.json({
            tasks,
            pendingTaskAcceptance: tasks.filter((t: any) => t.needsMyAcceptance).length,
          });
        } catch (e: any) {
          if (e instanceof TaskError) return err(e.message, e.status, { code: e.code });
          throw e;
        }
      }

      case "task_accept":
      case "task_start":
      case "task_complete":
      case "task_issue": {
        const taskId = str(body.taskId || body.id);
        if (!taskId) return err("taskId is required.");
        // Task must belong to the project the caller is a member of.
        const taskProject = await db.projectTask.findUnique({
          where: { id: taskId },
          select: { projectId: true },
        });
        if (!taskProject || taskProject.projectId !== projectId) {
          return err("Task not found on this project.", 404);
        }
        const actorName = gate.actor.name || gate.actor.role;
        try {
          if (action === "task_accept") {
            const result = await acceptTask(taskId, employeeId, actorName);
            return NextResponse.json({
              ...result,
              message: result.alreadyAccepted ? "Task already accepted." : "Task accepted.",
            });
          }
          if (action === "task_start") {
            const result = await startTask(taskId, employeeId, actorName);
            return NextResponse.json({
              ...result,
              message: result.alreadyStarted ? "Task already started." : "Task started.",
            });
          }
          if (action === "task_complete") {
            const result = await completeTask(taskId, employeeId, actorName);
            return NextResponse.json({
              ...result,
              message: result.alreadyCompleted
                ? "Task already marked complete."
                : "Task marked complete — awaiting PM verification.",
            });
          }
          const task = await issueTask(taskId, employeeId, str(body.note || body.issueNote), actorName);
          return NextResponse.json({ task, message: "Issue sent to the project manager." });
        } catch (e: any) {
          if (e instanceof TaskError) return err(e.message, e.status, { code: e.code });
          throw e;
        }
      }

      case "petty_request": {
        // Module 07 chain front door from the app: AM/PM approve ->
        // accountant releases. One-open rule enforced in the service.
        try {
          const ctx = await pettyActorCtx(gate.actor);
          const created = await createPettyRequest(ctx, {
            projectId,
            amount: body.amount,
            purpose: str(body.purpose) || str(body.title),
            notes: str(body.notes) || undefined,
            idempotencyKey: str(body.idempotencyKey) || undefined,
          });
          return NextResponse.json({ pettyRequest: created, message: `Petty cash request ${created.slipNumber} sent for AM/PM approval.` }, { status: 201 });
        } catch (e: any) {
          if (e instanceof PettyError) return err(e.message, e.status, { code: e.code, ...e.extra });
          throw e;
        }
      }

      case "asset_list":
        return NextResponse.json({ assets: await listAvailableAssets(str(body.search)) });

      case "asset_request": {
        // Same rule as material: the supervisor asks, AM/PM approves.
        if (role !== "supervisor") {
          return err("Only the project supervisor can ask for tools. Tell your supervisor what you need.", 403, { code: "SUPERVISOR_ONLY" });
        }
        // Picked from the register (assetId), or typed when it is not listed.
        const picked = str(body.assetId)
          ? await prisma.asset.findUnique({ where: { id: str(body.assetId) }, select: { name: true, tag: true } })
          : null;
        if (str(body.assetId) && !picked) return err("That asset is no longer in the register. Refresh the list.", 404);
        const assetName = picked ? `${picked.name} (${picked.tag})` : str(body.assetName) || str(body.title);
        if (!assetName) return err("assetName is required.");
        const quantity = num(body.qty ?? body.quantity) || 1;
        if (!(quantity > 0)) return err("Quantity must be greater than zero.");
        const neededBy = str(body.neededByDate);
        const created = await db.projectAssetRequest.create({
          data: {
            projectId, assetName, quantity,
            purpose: str(body.purpose) || null,
            neededByDate: neededBy ? new Date(neededBy) : null,
            status: "requested",
            requestedById: employeeId,
            requestedByName: gate.actor.name || gate.actor.role,
          },
        });
        return NextResponse.json({ assetRequest: created, message: "Asset request sent — PM/AM will approve, then Store issues on custody." }, { status: 201 });
      }

      default:
        return err(
          "Unknown mobile project action. Use petty_balance, petty_entry, petty_day_close, expense_claim, expense_claim_submit, material_request, daily_progress, work_update, wir_request, wir_status, completion_report, add_document, assets_custody, asset_acknowledge, asset_return, mir_status, mir_submit, signed_dc, material_usage, material_return_request, material_return, latest_drawing, document_link, task_list, task_accept, task_start, task_complete, task_issue, petty_request, asset_list, asset_request."
        );
    }
  } catch (e: any) {
    console.error("Error in POST /api/mobile/projects:", e);
    return err("Mobile project action failed.", 500);
  }
}
