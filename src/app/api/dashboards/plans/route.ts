export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, resolveErpActorFromRequest } from "@/lib/auth/erpActor";
import { AccountMappingService } from "@/lib/services/AccountMappingService";
import { MONTH_NAMES, parsePeriodLabel, weekdayOfDateStr } from "@/lib/payrollAttendance";
import { getPayrollSettings } from "@/lib/payrollSettingsServer";
import { pktDateString, pktDayFromString, pktEndOfDay, pktParts, pktStartOfDay } from "@/lib/pktTime";

/**
 * Read-only plans behind two dashboard tabs. Nothing here writes.
 *   ?view=cash              money due in and out over the next 28 days
 *   ?view=week&start=DATE   what each technician has on each day of a week
 */
const r2 = (n: number) => Math.round(n * 100) / 100;
/** The calendar day `add` days after a YYYY-MM-DD day. */
function dayPlus(ds: string, add: number): string {
  const [y, m, d] = ds.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + add)).toISOString().slice(0, 10);
}

interface CashItem { id: string; direction: "in" | "out"; name: string; note: string; amount: number; date: string | null; estimate?: boolean }

async function cashPlan(seesSalaries: boolean) {
  const today = pktDateString();
  const last = dayPlus(today, 27);
  const now = pktParts();

  const ar = await AccountMappingService.resolveAccount({ transactionType: "customer_payment_receivable" }).catch(() => null);
  const [invoices, sales, bills, runs, salaries] = await Promise.all([
    prisma.invoice.findMany({
      where: { status: { notIn: ["paid", "cancelled"] } },
      select: { id: true, invoiceNumber: true, customerName: true, amount: true, dueDate: true },
    }),
    prisma.posSale.findMany({
      where: { balanceDue: { gt: 0.005 }, status: "completed", isTestData: false },
      select: { id: true, customerName: true, balanceDue: true, dueDate: true },
    }),
    prisma.supplierInvoice.findMany({
      where: { matchStatus: { not: "cancelled" }, paymentStatus: { not: "paid" } },
      select: { id: true, invoiceNumber: true, totalAmount: true, paidAmount: true, dueDate: true, vendor: { select: { name: true } } },
    }),
    seesSalaries
      ? prisma.payrollRun.findMany({ select: { id: true, period: true, periodEnd: true, status: true, totalNet: true } })
      : [],
    seesSalaries ? prisma.employee.aggregate({ where: { active: true, salary: { gt: 0 } }, _sum: { salary: true } }) : null,
  ]);

  // Received so far, from the receivable account's own lines: the same
  // measure as "Still to collect" on this tab.
  const received = new Map<string, number>();
  if (ar && invoices.length) {
    const lines = await prisma.journalLine.findMany({
      where: { accountId: ar.id, journalEntry: { refType: "customer_payment", status: "posted" } },
      select: { debit: true, credit: true, journalEntry: { select: { refId: true } } },
    });
    for (const l of lines) {
      const id = l.journalEntry?.refId;
      if (id) received.set(id, r2((received.get(id) || 0) + l.credit - l.debit));
    }
  }

  const items: CashItem[] = [];
  const add = (item: CashItem) => { if (item.amount > 0.005) items.push(item); };
  const dayOf = (d: Date | null) => (d ? pktDateString(d) : null);
  for (const i of invoices) {
    const paid = Math.min(i.amount, Math.max(0, received.get(i.id) || 0));
    add({ id: `i-${i.id}`, direction: "in", name: i.customerName, note: `Invoice ${i.invoiceNumber}`, amount: r2(i.amount - paid), date: dayOf(i.dueDate) });
  }
  for (const s of sales) {
    add({ id: `s-${s.id}`, direction: "in", name: s.customerName || "Counter customer", note: "Counter sale on credit", amount: r2(s.balanceDue), date: dayOf(s.dueDate) });
  }
  for (const b of bills) {
    add({ id: `b-${b.id}`, direction: "out", name: b.vendor?.name || "Supplier", note: `Bill ${b.invoiceNumber}`, amount: r2(b.totalAmount - b.paidAmount), date: dayOf(b.dueDate) });
  }

  // Salaries: a run that is not paid goes out at the month end, or now when
  // that day has passed. A month with no run yet uses the salaries on file.
  if (seesSalaries) {
    const made = new Set<string>();
    for (const run of runs) {
      const p = parsePeriodLabel(run.period);
      if (p) made.add(`${p.year}-${p.month}`);
      if (run.status === "Paid") continue;
      const end = run.periodEnd ? pktDateString(run.periodEnd) : p ? pktDateString(pktStartOfDay(p.year, p.month + 1, 0)) : today;
      add({ id: `p-${run.id}`, direction: "out", name: "Salaries", note: `${run.period} payroll, ${run.status.toLowerCase()}`, amount: r2(run.totalNet), date: end < today ? today : end });
    }
    const onFile = r2(salaries?._sum.salary || 0);
    // Last month only when payroll is run here at all, this month and next always.
    for (let back = runs.length ? -1 : 0; back <= 1; back++) {
      const first = pktParts(pktStartOfDay(now.year, now.month + back, 1));
      if (made.has(`${first.year}-${first.month}`)) continue;
      const end = pktDateString(pktStartOfDay(first.year, first.month + 1, 0));
      if (end > last) continue;
      add({ id: `e-${end}`, direction: "out", name: "Salaries", note: `${MONTH_NAMES[first.month]}, from salaries on file`, amount: onFile, date: end < today ? today : end, estimate: true });
    }
  }

  const weeks = [0, 1, 2, 3].map((w) => {
    const from = dayPlus(today, w * 7);
    const to = dayPlus(from, 6);
    const mine = items.filter((i) => i.date && i.date >= from && i.date <= to);
    const sum = (d: string) => r2(mine.filter((i) => i.direction === d).reduce((s, i) => s + i.amount, 0));
    const topOut = mine.filter((i) => i.direction === "out").sort((a, b) => b.amount - a.amount)[0] || null;
    return { from, to, in: sum("in"), out: sum("out"), count: mine.length, topOut };
  });
  const group = (pick: (i: CashItem) => boolean) => {
    const of = (d: string) => {
      const rows = items.filter((i) => i.direction === d && pick(i));
      return { amount: r2(rows.reduce((s, i) => s + i.amount, 0)), count: rows.length };
    };
    return { in: of("in"), out: of("out") };
  };
  return {
    weeks,
    overdue: group((i) => !!i.date && i.date < today),
    noDate: group((i) => !i.date),
    biggest: items.filter((i) => i.date && i.date >= today && i.date <= last).sort((a, b) => b.amount - a.amount).slice(0, 6),
    salariesShown: seesSalaries,
  };
}

const OPEN = ["Assigned", "Accepted", "InProgress", "Paused"];
const DONE_TASK = ["Completed", "Verified"];
interface PlanItem { id: string; kind: "job" | "visit" | "task"; ref: string; name: string; status: string; href: string }

async function weekPlan(startParam: string | null) {
  const today = pktDateString();
  const asked = startParam ? pktDayFromString(startParam) : pktParts();
  if (!asked) return null;
  const askedStr = pktDateString(pktStartOfDay(asked.year, asked.month, asked.day));
  const monday = dayPlus(askedStr, -((weekdayOfDateStr(askedStr) + 6) % 7));
  const days = [0, 1, 2, 3, 4, 5, 6].map((i) => dayPlus(monday, i));
  const sunday = days[6];
  const at = (ds: string) => { const [y, m, d] = ds.split("-").map(Number); return { y, m: m - 1, d }; };
  const s = at(monday), e = at(sunday);
  const from = pktStartOfDay(s.y, s.m, s.d);
  const to = pktEndOfDay(e.y, e.m, e.d);

  const techs = await prisma.employee.findMany({
    where: { role: "technician", active: true },
    select: { id: true, name: true, designation: true },
    orderBy: { name: "asc" },
  });
  const ids = techs.map((t) => t.id);
  const job = { id: true, jobNumber: true, status: true, createdAt: true, customer: { select: { name: true } } } as const;
  const [given, leads, visits, leave, tasks, holidays, settings] = await Promise.all([
    prisma.jobAssignment.findMany({
      where: {
        technicianId: { in: ids },
        status: { notIn: ["Declined", "Removed"] },
        OR: [
          { assignedAt: { gte: from, lte: to }, job: { status: { notIn: ["Cancelled", "TechnicianReassigned"] } } },
          { job: { status: { in: OPEN } } },
        ],
      },
      select: { technicianId: true, assignedAt: true, job: { select: job } },
    }),
    // Older jobs carry only the lead technician, with no team row.
    prisma.job.findMany({
      where: {
        assignedTechnicianId: { in: ids },
        assignments: { none: {} },
        OR: [{ createdAt: { gte: from, lte: to }, status: { notIn: ["Cancelled", "TechnicianReassigned"] } }, { status: { in: OPEN } }],
      },
      select: { ...job, assignedTechnicianId: true },
    }),
    prisma.hisaabSettlement.findMany({
      where: { technicianId: { in: ids }, nextVisitDate: { gte: from, lte: to }, status: { not: "superseded" }, job: { status: { not: "Cancelled" } } },
      select: {
        id: true, technicianId: true, nextVisitDate: true,
        job: { select: { ...job, hisaabSettlements: { where: { status: { not: "superseded" } }, orderBy: { settledAt: "desc" }, take: 1, select: { id: true } } } },
      },
    }),
    prisma.leaveRequest.findMany({
      where: { employeeId: { in: ids }, status: "Approved", startDate: { lte: to }, endDate: { gte: from } },
      select: { employeeId: true, startDate: true, endDate: true },
    }),
    // Needs the project task tables; without them the plan shows jobs only.
    prisma.projectTask.findMany({
      where: {
        startDate: { lte: to },
        OR: [{ assignedTechnicianId: { in: ids } }, { assignments: { some: { employeeId: { in: ids } } } }],
      },
      select: {
        id: true, title: true, status: true, startDate: true, dueDate: true, completedAt: true, assignedTechnicianId: true, projectId: true,
        project: { select: { name: true } }, assignments: { select: { employeeId: true } },
      },
    }).catch(() => []),
    prisma.companyHoliday.findMany({ where: { date: { gte: from, lte: to } }, select: { date: true, name: true } }),
    getPayrollSettings(),
  ]);

  const cells = new Map<string, Map<string, PlanItem>>();
  const open = new Map<string, Set<string>>();
  const put = (tech: string, day: string, item: PlanItem) => {
    if (day < monday || day > sunday) return;
    const key = `${tech}|${day}`;
    const cell = cells.get(key) || new Map<string, PlanItem>();
    if (!cell.has(item.id)) cell.set(item.id, item);
    cells.set(key, cell);
  };
  const asItem = (j: any, kind: "job" | "visit"): PlanItem => ({
    id: j.id, kind, ref: j.jobNumber, name: j.customer?.name || "Customer", status: j.status, href: `/jobs/${j.id}`,
  });
  // A job has no planned day: it counts on the day it was given, and today
  // for as long as it is open.
  const putJob = (tech: string, givenAt: Date, j: any) => {
    put(tech, pktDateString(givenAt), asItem(j, "job"));
    if (!OPEN.includes(j.status)) return;
    put(tech, today, asItem(j, "job"));
    open.set(tech, (open.get(tech) || new Set<string>()).add(j.id));
  };
  for (const a of given) putJob(a.technicianId, a.assignedAt, a.job);
  for (const j of leads) putJob(j.assignedTechnicianId!, j.createdAt, j);
  for (const v of visits) {
    if (v.job.hisaabSettlements[0]?.id !== v.id) continue; // a later settlement replaced this visit
    put(v.technicianId, pktDateString(v.nextVisitDate!), asItem(v.job, "visit"));
  }
  const holidayName = new Map(holidays.map((h) => [pktDateString(h.date), h.name]));
  const isOff = (d: string) => settings.weeklyOffDay !== null && weekdayOfDateStr(d) === settings.weeklyOffDay;
  const mine = new Set(ids);
  for (const t of tasks) {
    const first = pktDateString(t.startDate!);
    const done = DONE_TASK.includes(t.status);
    const due = t.dueDate ? pktDateString(t.dueDate) : first;
    const end = done ? (t.completedAt ? pktDateString(t.completedAt) : due) : due < today && first <= today ? today : due;
    const people = new Set([t.assignedTechnicianId, ...t.assignments.map((a) => a.employeeId)].filter((x): x is string => !!x && mine.has(x)));
    if (!done && first <= today) for (const person of people) open.set(person, (open.get(person) || new Set<string>()).add(t.id));
    for (const day of days) {
      if (day < first || day > end || (done && day > today)) continue;
      if (first !== end && (isOff(day) || holidayName.has(day))) continue; // longer work pauses on days off
      for (const person of people) put(person, day, { id: t.id, kind: "task", ref: t.title, name: t.project?.name || "Project", status: t.status, href: `/projects/${t.projectId}` });
    }
  }

  const onLeave = (id: string, day: string) => leave.some((l) => l.employeeId === id && pktDateString(l.startDate) <= day && pktDateString(l.endDate) >= day);
  // Sunday stays out of the way unless somebody has work on it.
  const shown = days.filter((d, i) => i < 6 || ids.some((id) => cells.has(`${id}|${d}`)));
  return {
    today,
    start: monday,
    days: shown.map((d) => ({ date: d, holiday: holidayName.get(d) || null, off: isOff(d) })),
    technicians: techs.map((t) => {
      const seen = new Set<string>();
      const row = shown.map((d) => {
        const items = [...(cells.get(`${t.id}|${d}`)?.values() || [])];
        items.forEach((i) => seen.add(i.id));
        return { leave: onLeave(t.id, d), items };
      });
      return { id: t.id, name: t.name, designation: t.designation || "Technician", days: row, total: seen.size, open: open.get(t.id)?.size || 0 };
    }),
  };
}

export async function GET(req: NextRequest) {
  const actor = resolveErpActorFromRequest(req);
  if (!actor.role || actor.role === "anonymous") return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  const can = (k: string) => actorHasPermission(actor, k);
  const full = actor.role === "admin" || actor.role === "manager" || can("dashboards.view");
  const forbidden = () => NextResponse.json({ error: "Forbidden: your role cannot see this plan.", code: "FORBIDDEN" }, { status: 403 });
  const { searchParams } = new URL(req.url);
  const view = searchParams.get("view");
  try {
    if (view === "cash") {
      if (!full && !can("accounts.financial_reports") && !can("accounts.general_ledger")) return forbidden();
      return NextResponse.json(await cashPlan(full || can("hrm.payroll") || can("accounts.financial_reports")));
    }
    if (view === "week") {
      // Same people as the technician scorecard.
      if (!full && !can("jobs.reports") && !can("jobs.view_directory")) return forbidden();
      const plan = await weekPlan(searchParams.get("start"));
      return plan ? NextResponse.json(plan) : NextResponse.json({ error: "start must be a date, YYYY-MM-DD." }, { status: 400 });
    }
    return NextResponse.json({ error: "view must be cash or week." }, { status: 400 });
  } catch (err) {
    console.error("Dashboard plan failed", err);
    return NextResponse.json({ error: "Could not load this plan." }, { status: 500 });
  }
}
