"use client";

/**
 * Three pictures for the dashboard tabs: money in and out for the next four
 * weeks, what each technician has on each day, and attendance as coloured
 * days. Each one loads on its own and stays away when the role may not see it.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowDownLeft, ArrowUpRight, CalendarDays, ChevronLeft, ChevronRight, Clock, Users, Wallet, X } from "lucide-react";
import { Empty, IconChip, Initials, look, Meter } from "@/components/ui/Look";
import Popover from "@/components/ui/Popover";
import TimeField from "@/components/ui/TimeField";
import StatusBadge from "@/components/ui/StatusBadge";
import EmployeeAttendanceRecordDrawer from "@/components/hrm/EmployeeAttendanceRecordDrawer";
import type { RegisterData, RegisterDay, RegisterEmployee } from "@/components/hrm/RegisterSheet";
import { useRole } from "@/contexts/RoleContext";
import { pktDateString } from "@/lib/pktTime";
import { cn, formatCurrency } from "@/lib/utils";

const GREEN = "#0D9A75", AMBER = "#E59A1C", GREY = "#D9DCE3";

const asDate = (ds: string) => new Date(`${ds}T00:00:00Z`);
const say = (ds: string, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...opts }).format(asDate(ds));
const dayMonth = (ds: string) => say(ds, { day: "numeric", month: "short" });
const plusDays = (ds: string, n: number) => new Date(asDate(ds).getTime() + n * 86_400_000).toISOString().slice(0, 10);
/** "4 to 9 Jan", or "28 Dec to 2 Jan" across a month end. */
const span = (a: string, b: string) => `${a.slice(0, 7) === b.slice(0, 7) ? Number(a.slice(8)) : dayMonth(a)} to ${dayMonth(b)}`;
const short = (n: number) => {
  const v = Math.abs(n);
  const cut = (x: number) => String(Math.round(x * 10) / 10);
  return v >= 999_950 ? `${cut(v / 1_000_000)}m` : v >= 1_000 ? `${Math.round(v / 1_000)}k` : String(Math.round(v));
};
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Loads a url; "hidden" when the role may not see it. */
function useLoad<T>(url: string, again?: unknown) {
  const [data, setData] = useState<T | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed" | "hidden">("loading");
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    setState((s) => (s === "hidden" ? s : "loading"));
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (mine !== latest.current) return;
      if (res.status === 403) return setState("hidden");
      if (!res.ok) throw new Error(String(res.status));
      const json = await res.json();
      if (mine !== latest.current) return;
      setData(json);
      setState("ready");
    } catch {
      if (mine === latest.current) setState("failed");
    }
  }, [url]);
  useEffect(() => { load(); }, [load, again]);
  return { data, state, load };
}

/** What a picture shows before its numbers arrive, or when they do not. */
function Waiting({ state, retry, height }: { state: string; retry: () => void; height: string }) {
  return (
    <div className={cn("grid place-items-center px-5 text-center text-[13px] text-[#63636B]", height)} aria-busy={state === "loading"}>
      {state === "failed" ? <span>This could not be loaded. <button type="button" onClick={retry} className={look.link}>Try again</button></span> : "Loading\u2026"}
    </div>
  );
}

const Key = ({ color, children }: { color: string; children: React.ReactNode }) => (
  <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] text-[#52525B]"><span aria-hidden className="h-2.5 w-2.5 rounded-[3px]" style={{ background: color }} />{children}</span>
);

// ── Money in and out ────────────────────────────────────────────────────────
interface Side { amount: number; count: number }
interface CashData {
  weeks: Array<{ from: string; to: string; in: number; out: number; count: number; topOut: { name: string; note: string; amount: number; date: string } | null }>;
  overdue: { in: Side; out: Side };
  noDate: { in: Side; out: Side };
  biggest: Array<{ id: string; direction: "in" | "out"; name: string; note: string; amount: number; date: string }>;
  salariesShown: boolean;
}

export function CashPlan({ again }: { again?: unknown }) {
  const { data, state, load } = useLoad<CashData>("/api/dashboards/plans?view=cash", again);
  const [over, setOver] = useState<number | null>(null);
  if (state === "hidden") return null;
  const top = Math.max(1, ...(data?.weeks || []).flatMap((w) => [w.in, w.out]));
  const shorts = (data?.weeks || []).map((w, i) => ({ ...w, i })).filter((w) => w.out - w.in > 0.5);
  const worst = shorts.length ? shorts.reduce((a, b) => (b.out - b.in > a.out - a.in ? b : a)) : null;
  const weekName = (w: { from: string; to: string }, i: number) => (i === 0 ? "Next 7 days" : span(w.from, w.to));
  const apart = data ? ([
    ["Already late", data.overdue],
    ["No due date", data.noDate],
  ] as const).filter(([, g]) => g.in.count || g.out.count) : [];

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,8fr)_minmax(0,5fr)]">
      <section className={`${look.panel} px-5 py-4`}>
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div>
            <h3 className={look.title}>Money in and out, next 4 weeks</h3>
            <p className={look.sub}>From due dates of invoices and supplier bills{data?.salariesShown === false ? "" : ", and salaries"}</p>
          </div>
          <span className="flex gap-3"><Key color={GREEN}>Coming in</Key><Key color={AMBER}>Going out</Key></span>
        </div>
        {!data ? <Waiting state={state} retry={load} height="h-64" /> : (
          <>
            <div className={cn("mt-4 grid grid-cols-4 transition-opacity", state === "loading" && "opacity-60")} onPointerLeave={() => setOver(null)}>
              {data.weeks.map((w, i) => {
                const net = w.in - w.out;
                return (
                  <div
                    key={w.from}
                    tabIndex={0}
                    role="img"
                    aria-label={`${weekName(w, i)}: coming in ${formatCurrency(w.in)}, going out ${formatCurrency(w.out)}`}
                    onPointerEnter={() => setOver(i)} onFocus={() => setOver(i)} onBlur={() => setOver(null)}
                    className={cn("relative rounded-[10px] pt-1 text-center outline-none transition focus-visible:ring-2 focus-visible:ring-[#0D7A5F]", over === i && "bg-[#F6F7F8]")}
                  >
                    <div className="flex h-44 items-end justify-center gap-1 border-b border-[#E4E6EB] sm:gap-1.5">
                      {([[w.in, GREEN], [w.out, AMBER]] as const).map(([value, color]) => (
                        <span key={color} className="flex h-full w-[30px] flex-col items-center justify-end">
                          <span className="mb-1 whitespace-nowrap text-xs tabular-nums text-[#52525B]">{value > 0.5 ? short(value) : ""}</span>
                          <span className="w-6 rounded-t-[4px] sm:w-[26px]" style={{ height: value > 0.5 ? `${Math.max(2, (value / top) * 84)}%` : 0, background: color }} />
                        </span>
                      ))}
                    </div>
                    <b className={cn("mt-2 block text-sm font-semibold tabular-nums", net < -0.5 ? "text-[#B01E42]" : net > 0.5 ? "text-[#0A624C]" : "text-[#52525B]")}>
                      {Math.abs(net) <= 0.5 ? "0" : `${net > 0 ? "+" : "-"}${short(net)}`}
                    </b>
                    <span className="block px-1 pb-2 text-[13px] leading-tight text-[#63636B]">{weekName(w, i)}</span>
                    {over === i && (
                      <span className={cn("pointer-events-none absolute top-1 z-20 w-52 rounded-[10px] border border-[#E9EAEE] bg-white p-3 text-left text-[13px] shadow-lg", i < 2 ? "left-full max-sm:left-0" : "right-full max-sm:right-0", i > 1 && "max-sm:left-auto")}>
                        <span className="block text-[#63636B]">{span(w.from, w.to)}</span>
                        <span className="mt-1.5 flex justify-between gap-2"><Key color={GREEN}>In</Key><b className="font-semibold tabular-nums">{formatCurrency(w.in)}</b></span>
                        <span className="mt-1 flex justify-between gap-2"><Key color={AMBER}>Out</Key><b className="font-semibold tabular-nums">{formatCurrency(w.out)}</b></span>
                      </span>
                    )}
                  </div>
                );
              })}
            </div>

            {worst && (
              <div className="mt-3 flex items-start gap-3 rounded-[12px] border border-[#F3E2B8] bg-[#FFFAED] px-4 py-3">
                <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-[#8A5200]" />
                <span className="text-sm">
                  <b className="block font-semibold text-[#18181B]">{worst.i === 0 ? "The next 7 days are" : `${span(worst.from, worst.to)} is`} short by {formatCurrency(worst.out - worst.in)}</b>
                  <span className="text-[13px] text-[#52525B]">
                    {worst.topOut && `Largest payment: ${worst.topOut.name}, ${formatCurrency(worst.topOut.amount)}, ${dayMonth(worst.topOut.date)}.`}
                    {shorts.length > 1 && ` ${shorts.length} of the 4 weeks are short.`}
                  </span>
                </span>
              </div>
            )}

            {apart.length > 0 && (
              <div className="mt-3 border-t border-[#F0F1F4] pt-3">
                <p className={look.sub}>Not in the bars</p>
                <table className="mt-1 w-full text-sm">
                  <thead><tr className="text-right text-[13px] text-[#63636B]"><th /><th className="py-1 font-medium">Coming in</th><th className="py-1 font-medium">Going out</th></tr></thead>
                  <tbody>
                    {apart.map(([name, g]) => (
                      <tr key={name} className="align-top">
                        <td className="py-1.5 pr-2 font-medium text-[#18181B]">{name}</td>
                        {([["in", g.in, "invoice"], ["out", g.out, "bill"]] as const).map(([k, s, word]) => (
                          <td key={k} className="py-1.5 pl-2 text-right tabular-nums">
                            {s.count ? <><b className="whitespace-nowrap font-semibold">{formatCurrency(s.amount)}</b><span className="block text-[13px] text-[#63636B]">{plural(s.count, word)}</span></> : <span className="text-[#63636B]">None</span>}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </section>

      <section className={`${look.panel} overflow-hidden`}>
        <h3 className={`${look.title} px-5 pb-3 pt-4`}>Biggest in and out</h3>
        {!data ? <Waiting state={state} retry={load} height="h-40" /> : data.biggest.length === 0 ? (
          <Empty icon={<Wallet />} title="Nothing due in the next 4 weeks">Invoices and bills show here once they have a due date.</Empty>
        ) : data.biggest.map((b) => (
          <div key={b.id} className="flex items-center gap-3 border-t border-[#F0F1F4] px-5 py-3">
            <IconChip tone={b.direction === "in" ? "green" : "amber"}>{b.direction === "in" ? <ArrowDownLeft /> : <ArrowUpRight />}</IconChip>
            <span className="min-w-0 flex-1">
              <span className="block break-words text-sm font-medium text-[#18181B]">{b.name}</span>
              <span className="block break-words text-[13px] text-[#63636B]">{b.note}, {dayMonth(b.date)}</span>
            </span>
            <b className="whitespace-nowrap text-sm font-semibold tabular-nums" aria-label={`${b.direction === "in" ? "Coming in" : "Going out"} ${formatCurrency(b.amount)}`}>
              {b.direction === "in" ? "+" : "-"}{Math.round(b.amount).toLocaleString("en-PK")}
            </b>
          </div>
        ))}
      </section>
    </div>
  );
}

// ── Technician week plan ────────────────────────────────────────────────────
interface PlanItem { id: string; kind: "job" | "visit" | "task"; ref: string; name: string; status: string; href: string }
interface WeekData {
  today: string; start: string;
  days: Array<{ date: string; holiday: string | null; off: boolean }>;
  technicians: Array<{ id: string; name: string; designation: string; total: number; open: number; days: Array<{ leave: boolean; items: PlanItem[] }> }>;
}

/** `children` is the Scorecard / Week plan switch, kept on the same line. */
export function WeekPlan({ again, children }: { again?: unknown; children?: React.ReactNode }) {
  const [start, setStart] = useState(() => pktDateString());
  const { data, state, load } = useLoad<WeekData>(`/api/dashboards/plans?view=week&start=${start}`, again);
  const [pick, setPick] = useState<{ tech: string; date: string } | null>(null);
  const most = Math.max(1, ...(data?.technicians || []).map((t) => t.total));
  const move = (days: number) => { setPick(null); setStart(plusDays(data?.start || start, days)); };
  const thisWeek = !!data && data.today >= data.start && data.today <= plusDays(data.start, 6);

  const cell = (d: { leave: boolean; items: PlanItem[] }, day: WeekData["days"][number]) => {
    const n = d.items.length;
    if (d.leave) return { text: n ? `Leave (${n})` : "Leave", cls: "bg-[#FDF0D5] text-[#8A5200]" };
    if (n) return { text: plural(n, "job"), cls: n >= 3 ? "bg-[#0D7A5F] text-white" : "bg-[#C5E8DC] text-[#0A4F3E]" };
    if (day.holiday || day.off) return { text: day.holiday ? "Holiday" : "Off", cls: "bg-[#F6F7F8] text-[#63636B]" };
    if (data && day.date < data.today) return { text: "None", cls: "bg-[#F6F7F8] text-[#63636B]" };
    return { text: "Free", cls: "bg-[#F1F2F5] text-[#52525B]" };
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {children}
          <span className="flex items-center gap-2">
            <button type="button" aria-label="Week before" onClick={() => move(-7)} className={look.icon}><ChevronLeft className="h-4 w-4" /></button>
            <b className="min-w-[116px] text-center text-sm font-semibold tabular-nums text-[#18181B]" aria-live="polite">{data ? span(data.start, data.days[data.days.length - 1].date) : ""}</b>
            <button type="button" aria-label="Week after" onClick={() => move(7)} className={look.icon}><ChevronRight className="h-4 w-4" /></button>
            {data && !thisWeek && <button type="button" onClick={() => { setPick(null); setStart(data.today); }} className={look.btn}>This week</button>}
          </span>
        </div>
        <span className="flex flex-wrap gap-x-3 gap-y-1"><Key color={GREY}>Free</Key><Key color="#C5E8DC">1 or 2 jobs</Key><Key color="#0D7A5F">3 or more</Key><Key color="#F3CF85">Leave</Key></span>
      </div>

      <section className={`${look.panel} overflow-hidden`}>
        {!data ? <Waiting state={state} retry={load} height="h-64" /> : data.technicians.length === 0 ? (
          <Empty icon={<Users />} title="No technicians yet">Add them in Users and Roles.</Empty>
        ) : (
          <div className={cn("overflow-x-auto transition-opacity", state === "loading" && "opacity-60")}>
            <table className="w-full min-w-[900px] table-fixed">
              <thead>
                <tr>
                  <th className={`${look.th} sticky left-0 z-10 w-[170px] sm:w-[210px]`}>Technician</th>
                  {data.days.map((d) => (
                    <th key={d.date} className={cn(look.th, "!px-1.5 !text-center", d.date === data.today && "!font-semibold !text-[#0B6B53]")}>{d.date === data.today ? "Today" : say(d.date, { weekday: "short" })} {Number(d.date.slice(8))}</th>
                  ))}
                  <th className={`${look.th} w-[120px]`}>In the week</th>
                  <th className={`${look.th} w-[90px]`}>Open now</th>
                </tr>
              </thead>
              <tbody>
                {data.technicians.map((t) => {
                  const at = pick?.tech === t.id ? data.days.findIndex((d) => d.date === pick.date) : -1;
                  const open = at >= 0 ? t.days[at] : null;
                  return (
                    <React.Fragment key={t.id}>
                      <tr className="border-t border-[#F0F1F4]">
                        <td className={`${look.td} sticky left-0 z-10 bg-white`}>
                          <span className="flex items-center gap-2.5">
                            <Initials name={t.name} className="max-sm:hidden" />
                            <span className="min-w-0"><span className="block break-words font-medium text-[#18181B]">{t.name}</span><span className="block break-words text-[13px] text-[#63636B]">{t.designation}</span></span>
                          </span>
                        </td>
                        {t.days.map((d, i) => {
                          const day = data.days[i];
                          const c = cell(d, day);
                          const shape = cn("flex h-9 w-full items-center justify-center whitespace-nowrap rounded-lg px-1 text-[13px] font-medium", c.cls);
                          return (
                            <td key={day.date} className="px-1.5 py-2 align-middle">
                              {d.items.length ? (
                                <button
                                  type="button"
                                  aria-expanded={at === i}
                                  aria-label={`${t.name}, ${say(day.date, { weekday: "long", day: "numeric", month: "long" })}: ${d.leave ? "on leave, " : ""}${plural(d.items.length, "job")}`}
                                  title={d.items.map((x) => `${x.ref}, ${x.name}`).join("\n")}
                                  onClick={() => setPick(at === i ? null : { tech: t.id, date: day.date })}
                                  className={cn(shape, "transition hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F] focus-visible:ring-offset-1", at === i && "ring-2 ring-[#18181B] ring-offset-1")}
                                >{c.text}</button>
                              ) : <span className={shape} title={day.holiday || undefined}>{c.text}</span>}
                            </td>
                          );
                        })}
                        <td className={look.td}><span className="flex items-center gap-2.5"><b className="w-5 font-semibold tabular-nums">{t.total}</b><Meter className="!w-14" tone="blue" label="Share of the busiest technician's week" value={(t.total / most) * 100} /></span></td>
                        <td className={`${look.td} tabular-nums`}>{t.open}</td>
                      </tr>
                      {open && open.items.length > 0 && (
                        <tr className="bg-[#FAFBFB]">
                          <td colSpan={data.days.length + 3} className="px-5 py-3">
                            <div className="sticky left-5 max-w-[min(640px,calc(100vw-4.5rem))]">
                              <div className="flex items-center justify-between gap-3">
                                <b className="text-sm font-semibold text-[#18181B]">{t.name}, {say(data.days[at].date, { weekday: "long", day: "numeric", month: "long" })}</b>
                                <button type="button" aria-label="Close this day" onClick={() => setPick(null)} className={look.icon}><X className="h-4 w-4" /></button>
                              </div>
                              <ul className="mt-1 divide-y divide-[#ECEDF1]">
                                {open.items.map((x) => (
                                  <li key={`${x.kind}-${x.id}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2 text-sm">
                                    <span className="min-w-0"><Link href={x.href} className={look.link}>{x.ref}</Link><span className="block text-[13px] text-[#63636B]">{x.name}{x.kind === "visit" ? ", return visit" : x.kind === "task" ? ", project task" : ""}</span></span>
                                    <StatusBadge status={x.status} />
                                  </li>
                                ))}
                              </ul>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <p className={look.sub}>A job shows on the day it was given, and on today while it is open. Coming days show return visits, project tasks and leave, because a job has no planned day.</p>
    </div>
  );
}

// ── Attendance as a month picture ───────────────────────────────────────────
type DayKind = "on" | "late" | "absent" | "leave" | "off" | "wait" | "blank";
const DAY: Record<DayKind, { name: string; cls: string; mark?: string }> = {
  on: { name: "Came", cls: "bg-[#0D9A75]" },
  late: { name: "Late", cls: "bg-[#E59A1C] text-[#3F2A00]", mark: "\u2022" },
  absent: { name: "Absent", cls: "bg-[#E0476A] text-white", mark: "\u00d7" },
  leave: { name: "Leave", cls: "bg-[#4A80F0] text-white", mark: "L" },
  off: { name: "Off or holiday", cls: "bg-[#D9DCE3]" },
  wait: { name: "Not in yet", cls: "border border-dashed border-[#A1A7B3]" },
  blank: { name: "", cls: "border border-[#F0F1F4]" },
};
const clock = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

function kindOf(d: RegisterDay, lateAfter: string, today: string): DayKind {
  if (!d.date || !d.inWindow) return "blank";
  if (d.status === "P") return lateAfter && d.arrived > lateAfter ? "late" : "on";
  if (d.status === "L") return "leave";
  if (d.status === "A") return d.date === today ? "wait" : "absent";
  return "off";
}

function tellDay(name: string, d: RegisterDay, kind: DayKind) {
  const when = `${name}, ${say(d.date!, { weekday: "short", day: "numeric", month: "short" })}`;
  if (kind === "on" || kind === "late") {
    const left = d.dept && d.dept !== d.arrived ? `, left ${clock(d.dept)}` : "";
    return `${when}: came ${clock(d.arrived)}${left}${kind === "late" ? " (late)" : ""}`;
  }
  return `${when}: ${d.status === "H" ? "Holiday" : d.status === "WO" ? "Weekly off" : DAY[kind].name}`;
}

export function AttendanceMonth({ again }: { again?: unknown }) {
  const { activeRole, hasPermission } = useRole();
  const today = pktDateString();
  const [month, setMonth] = useState(() => today.slice(0, 7));
  const { data, state, load } = useLoad<RegisterData & { weeklyOffDay?: number | null }>(`/api/hrm/attendance-sheet?month=${month}&source=combined`, again);
  const settings = useLoad<{ settings: Record<string, string> }>("/api/app-settings");
  const [lateAfter, setLateAfter] = useState("");
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const [person, setPerson] = useState<string | null>(null);

  useEffect(() => {
    const saved = settings.data?.settings?.attendance_late_after || "";
    setLateAfter(saved);
    setDraft(saved);
  }, [settings.data]);

  if (state === "hidden") return null;
  const canSet = activeRole === "admin" || ["hrm.manage_employees", "hrm.attendance", "settings.accounting"].some((k) => hasPermission(k));
  const move = (by: number) => {
    const [y, m] = month.split("-").map(Number);
    setTip(null);
    setMonth(new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7));
  };
  async function save(value: string, close: () => void) {
    setSaving(true);
    setProblem("");
    try {
      const res = await fetch("/api/app-settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: "attendance_late_after", value }) });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || "This could not be saved.");
      setLateAfter(value);
      setDraft(value);
      close();
    } catch (e: any) {
      setProblem(e.message);
    } finally {
      setSaving(false);
    }
  }

  const fresh = !!data && data.month === month;
  const rows = (data?.employees || []).map((e: RegisterEmployee) => {
    const days = e.days.filter((d) => d.date).map((d) => ({ d, kind: kindOf(d, lateAfter, today) }));
    const count = (k: DayKind) => days.filter((x) => x.kind === k).length;
    const came = count("on") + count("late");
    const counted = came + count("absent") + count("leave");
    return { id: e.employee.id, name: e.employee.name, days, late: count("late"), absent: count("absent"), leave: count("leave"), came, share: counted ? Math.round((came / counted) * 100) : null };
  });
  const lateTotal = rows.reduce((s, r) => s + r.late, 0);
  const keys: DayKind[] = lateAfter ? ["on", "late", "absent", "leave", "off"] : ["on", "absent", "leave", "off"];
  const show = (e: React.PointerEvent, text: string) => {
    const box = e.currentTarget.getBoundingClientRect();
    setTip({ text, x: Math.min(Math.max(box.left + box.width / 2, 130), window.innerWidth - 130), y: box.top });
  };

  return (
    <section className={`${look.panel} overflow-hidden`}>
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
        <div>
          <h3 className={look.title}>Attendance by day</h3>
          <p className={look.sub}>One box is one day. Point at a box for the times, or open a person for the full record.</p>
        </div>
        <span className="flex flex-wrap items-center gap-2">
          <button type="button" aria-label="Month before" onClick={() => move(-1)} className={look.icon}><ChevronLeft className="h-4 w-4" /></button>
          <b className="min-w-[84px] text-center text-sm font-semibold text-[#18181B]" aria-live="polite">{say(`${month}-01`, { month: "short", year: "numeric" })}</b>
          <button type="button" aria-label="Month after" disabled={month >= today.slice(0, 7)} onClick={() => move(1)} className={look.icon}><ChevronRight className="h-4 w-4" /></button>
          {canSet && settings.state === "ready" && (
            <Popover button={<><Clock className="h-4 w-4" aria-hidden />{lateAfter ? `Late after ${clock(lateAfter)}` : "Set late time"}</>}>
              {(close) => (
                <span className="block p-2">
                  <label className="block text-[13px] font-medium text-[#27272A]" htmlFor="late-after">Late after</label>
                  <TimeField id="late-after" value={draft} onChange={(e) => setDraft(e.target.value)} className={`${look.input} mt-1`} />
                  <span className="mt-2 block text-[13px] text-[#63636B]">The same for everyone. It colours this picture only and does not change payroll.</span>
                  {problem && <span role="alert" className="mt-2 block text-[13px] text-[#B01E42]">{problem}</span>}
                  <span className="mt-3 flex gap-2">
                    <button type="button" disabled={saving || !draft} onClick={() => save(draft, close)} className={look.primary}>{saving ? "Saving\u2026" : "Save"}</button>
                    {lateAfter && <button type="button" disabled={saving} onClick={() => save("", close)} className={look.btn}>Turn off</button>}
                  </span>
                </span>
              )}
            </Popover>
          )}
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-t border-[#F0F1F4] px-5 py-2.5">
        <span className="flex flex-wrap gap-x-3.5 gap-y-1">
          {keys.map((k) => (
            <span key={k} className="inline-flex items-center gap-1.5 text-[13px] text-[#52525B]"><span aria-hidden className={cn("grid h-4 w-4 place-items-center rounded-[4px] text-[11px] font-semibold leading-none", DAY[k].cls)}>{DAY[k].mark}</span>{k === "on" && lateAfter ? "On time" : DAY[k].name}</span>
          ))}
        </span>
        {lateAfter && fresh && <span className="text-[13px] text-[#52525B]">{plural(lateTotal, "late arrival")} this month</span>}
      </div>
      {!fresh || !data ? <Waiting state={state} retry={load} height="h-64" /> : rows.length === 0 ? (
        <Empty icon={<CalendarDays />} title="No employees yet">Add them in HRM.</Empty>
      ) : (
        <div className={cn("max-h-[520px] overflow-auto transition-opacity", state === "loading" && "opacity-60")} onPointerLeave={() => setTip(null)} onScroll={() => setTip(null)}>
          <table className="w-full border-separate border-spacing-0">
            <thead>
              <tr>
                <th className="sticky left-0 top-0 z-20 bg-[#FBFBFC] py-2 pl-5 pr-3 text-left text-[13px] font-medium text-[#52525B]">Person</th>
                {rows[0].days.map(({ d }) => (
                  <th key={d.day} className={cn("sticky top-0 z-10 bg-[#FBFBFC] px-[1.5px] py-2 text-center text-xs font-medium tabular-nums text-[#63636B]", d.date === today && "!font-bold !text-[#0B6B53]")}>{d.day}</th>
                ))}
                <th className="sticky right-0 top-0 z-20 bg-[#FBFBFC] py-2 pl-2 pr-5 text-right text-[13px] font-medium text-[#52525B]">Came</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="sticky left-0 z-10 max-w-[120px] border-t border-[#F0F1F4] bg-white py-1.5 pl-5 pr-3 sm:max-w-none">
                    <button
                      type="button"
                      onClick={() => setPerson(r.id)}
                      aria-label={`${r.name}: came ${r.came}, late ${r.late}, absent ${r.absent}, leave ${r.leave}. Open the full record`}
                      className="flex items-center gap-2.5 rounded text-left text-sm font-medium text-[#18181B] hover:text-[#0B6B53] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                    ><Initials name={r.name} size={26} className="max-sm:hidden" /><span className="break-words sm:whitespace-nowrap">{r.name}</span></button>
                  </td>
                  {r.days.map(({ d, kind }) => (
                    <td
                      key={d.day}
                      className="border-t border-[#F0F1F4] px-[1.5px] py-1.5"
                      onPointerEnter={(e) => (kind === "blank" ? setTip(null) : show(e, tellDay(r.name, d, kind)))}
                      onPointerDown={(e) => { if (kind !== "blank") show(e, tellDay(r.name, d, kind)); }}
                    >
                      <span aria-hidden className={cn("mx-auto grid h-[22px] w-full min-w-[20px] max-w-[30px] place-items-center rounded-[6px] text-[13px] font-semibold leading-none", DAY[kind].cls)}>{DAY[kind].mark}</span>
                    </td>
                  ))}
                  <td className="sticky right-0 z-10 whitespace-nowrap border-t border-[#F0F1F4] bg-white py-1.5 pl-2 pr-5 text-right text-sm font-semibold tabular-nums">{r.share === null ? "\u2014" : `${r.share}%`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {fresh && data?.weeklyOffDay === null && (
        <p className="border-t border-[#F0F1F4] px-5 py-3 text-[13px] text-[#63636B]">No weekly off day is set, so a day off shows as absent. Set it in <Link href="/settings/payroll" className={look.link}>Payroll settings</Link>.</p>
      )}
      {tip && <span role="status" className="pointer-events-none fixed z-50 max-w-[260px] -translate-x-1/2 -translate-y-full rounded-lg bg-[#18181B] px-2.5 py-1.5 text-center text-[13px] text-white shadow-lg" style={{ left: tip.x, top: tip.y - 2 }}>{tip.text}</span>}
      <EmployeeAttendanceRecordDrawer isOpen={!!person} onClose={() => setPerson(null)} initialEmployeeId={person} initialMonth={month} />
    </section>
  );
}
