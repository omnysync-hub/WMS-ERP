"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import MonthField from "@/components/ui/MonthField";
import SideDrawer from "@/components/ui/SideDrawer";
import SearchableSelect from "@/components/ui/SearchableSelect";
import {
  AlertCircle,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Loader2,
  MapPin,
  Printer,
} from "lucide-react";
import { pktDateString } from "@/lib/pktTime";

/**
 * Employee attendance record (client ask 2026-12-10 evening: "konse
 * din absent, aur konse din iski kahaan attendance lagi — sites work,
 * working on other cities"). Day-by-day month view for one employee:
 * status per day, first-in/last-out, and every punch with its source
 * and stored location (site name, machine terminal, GPS + Maps link,
 * manual marker). Summary comes from the same computation as the
 * Monthly Register and the salary slip, so all three always agree.
 */

type SourceFilter = "all" | "machine" | "app" | "manual";

interface RecordPunchView {
  id: string;
  time: string;
  type: "CHECK_IN" | "CHECK_OUT" | "OTHER";
  source: string;
  sources: string[];
  locationLabel: string;
  locationDetail: string | null;
  mapsUrl: string | null;
  flaggedForReview: boolean;
  flagReason: string | null;
}

interface RecordDayView {
  date: string;
  dayOfMonth: number;
  weekday: number;
  status: string;
  holidayName: string | null;
  punchCount: number;
  firstIn: string | null;
  lastOut: string | null;
  sources: string[];
  punches: RecordPunchView[];
}

interface RecordData {
  employee: {
    id: string;
    name: string;
    designation: string;
    department: string;
    empCodes: string[];
  };
  period: { month: string; label: string; daysInMonth: number };
  summary: {
    punchCount: number;
    presentDays: number;
    absentDays: number;
    leaveDays: number;
    holidayDays: number;
    weeklyOffDays: number;
    paidDays: number;
  };
  days: RecordDayView[];
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const STATUS_META: Record<string, { label: string; cls: string }> = {
  present: { label: "Present", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  absent: { label: "Absent", cls: "bg-rose-50 text-rose-700 border-rose-200" },
  leave: { label: "Leave", cls: "bg-sky-50 text-sky-700 border-sky-200" },
  weekly_off: { label: "Weekly Off", cls: "bg-zinc-100 text-zinc-600 border-zinc-200" },
  holiday: { label: "Holiday", cls: "bg-violet-50 text-violet-700 border-violet-200" },
  not_joined: { label: "Not joined yet", cls: "bg-zinc-50 text-zinc-400 border-zinc-200" },
  upcoming: { label: "—", cls: "bg-zinc-50 text-zinc-400 border-zinc-200" },
};

const SOURCE_META: Record<string, { label: string; cls: string }> = {
  machine: { label: "Machine", cls: "bg-blue-50 text-blue-800 border-blue-200" },
  app: { label: "App GPS", cls: "bg-emerald-50 text-emerald-800 border-emerald-200" },
  manual: { label: "Manual HR", cls: "bg-amber-50 text-amber-800 border-amber-200" },
};

function SourceBadges({ sources }: { sources: string[] }) {
  return (
    <span className="inline-flex gap-1 flex-wrap">
      {sources.map((s) => {
        const meta = SOURCE_META[s] || SOURCE_META.app;
        return (
          <span
            key={s}
            className={`inline-flex px-1.5 py-0.5 rounded border text-[9px] font-bold ${meta.cls}`}
          >
            {meta.label}
          </span>
        );
      })}
    </span>
  );
}

export interface EmployeeAttendanceRecordDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  /** Prefill (payroll/register entry points); picker stays usable. */
  initialEmployeeId?: string | null;
  /** YYYY-MM prefill (payroll period / register month). */
  initialMonth?: string | null;
}

export default function EmployeeAttendanceRecordDrawer({
  isOpen,
  onClose,
  initialEmployeeId,
  initialMonth,
}: EmployeeAttendanceRecordDrawerProps) {
  const [employees, setEmployees] = useState<any[]>([]);
  const [employeeId, setEmployeeId] = useState("");
  const [month, setMonth] = useState(() => pktDateString().slice(0, 7));
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [data, setData] = useState<RecordData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const printRef = useRef<HTMLDivElement>(null);

  // Opening with a prefill (payroll slip / register row) retargets the
  // drawer; opening bare keeps the last selection.
  useEffect(() => {
    if (!isOpen) return;
    if (initialEmployeeId) setEmployeeId(initialEmployeeId);
    if (initialMonth) setMonth(initialMonth);
    setSourceFilter("all");
    setExpanded(new Set());
  }, [isOpen, initialEmployeeId, initialMonth]);

  // Escape closes ONLY this drawer when stacked over the payroll
  // detail drawer (capture + stopPropagation, same as edit-slip).
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen || employees.length > 0) return;
    fetch("/api/hrm/attendance-record", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setEmployees(d.employees || []))
      .catch(() => {});
  }, [isOpen, employees.length]);

  const load = useCallback(async () => {
    if (!employeeId || !/^\d{4}-\d{2}$/.test(month)) {
      setData(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/hrm/attendance-record?employeeId=${encodeURIComponent(employeeId)}&month=${month}`,
        { cache: "no-store" }
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Failed to load attendance record");
      setData(body);
    } catch (err: any) {
      setError(err.message);
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [employeeId, month]);

  useEffect(() => {
    if (isOpen) load();
  }, [isOpen, load]);

  const visibleDays = useMemo(() => {
    if (!data) return [];
    if (sourceFilter === "all") return data.days;
    return data.days.map((d) => ({
      ...d,
      punches: d.punches.filter((p) => p.sources.includes(sourceFilter)),
    }));
  }, [data, sourceFilter]);

  const toggleDay = (date: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(date)) next.delete(date);
      else next.add(date);
      return next;
    });

  const printRecord = () => {
    const node = printRef.current;
    if (!node || !data) return;
    const win = window.open("", "_blank", "width=900,height=700");
    if (!win) return;
    win.document.write(
      `<!doctype html><html><head><title>Attendance Record — ${data.employee.name} — ${data.period.label}</title>` +
        `<style>body{font-family:Arial,sans-serif;font-size:12px;color:#18181B;padding:24px}` +
        `table{width:100%;border-collapse:collapse}td,th{border:1px solid #D4D4D8;padding:4px 6px;text-align:left}` +
        `.no-print{display:none}</style></head><body>${node.innerHTML}</body></html>`
    );
    win.document.close();
    win.focus();
    win.print();
  };

  const summaryTiles: Array<[string, number]> = data
    ? [
        ["Present", data.summary.presentDays],
        ["Absent", data.summary.absentDays],
        ["Leave", data.summary.leaveDays],
        ["Weekly Off", data.summary.weeklyOffDays],
        ["Holiday", data.summary.holidayDays],
        ["Paid Days", data.summary.paidDays],
        ["Punches", data.summary.punchCount],
      ]
    : [];

  return (
    <SideDrawer
      isOpen={isOpen}
      onClose={onClose}
      width="max-w-3xl"
      title={
        <span className="flex items-center gap-2">
          <CalendarDays className="w-4 h-4 text-[#0D7A5F]" />
          Employee Attendance Record
        </span>
      }
      subtitle="Which days absent — and where each day's attendance was marked"
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="sm:col-span-1">
            <label className="block text-xs font-semibold text-[#18181B] mb-1">
              Employee
            </label>
            <SearchableSelect
              value={employeeId}
              onChange={setEmployeeId}
              placeholder="Select employee"
              searchPlaceholder="Search employee..."
              options={employees.map((e) => ({
                value: String(e.id),
                label: e.name,
                subLabel: `${e.designation || e.role} — ${e.department || ""}`,
              }))}
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">
              Month
            </label>
            <MonthField
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              className="w-full px-3 py-2 border border-[#E4E4E7] rounded-lg text-xs font-mono bg-white"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">
              Punch source
            </label>
            <select
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value as SourceFilter)}
              className="w-full px-3 py-2 border border-[#E4E4E7] rounded-lg text-xs bg-white"
            >
              <option value="all">All sources</option>
              <option value="machine">Machine only</option>
              <option value="app">App GPS only</option>
              <option value="manual">Manual HR only</option>
            </select>
          </div>
        </div>

        {error && (
          <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-lg flex items-center gap-2 text-xs">
            <AlertCircle className="w-4 h-4 shrink-0" /> {error}
          </div>
        )}

        {!employeeId && !loading && (
          <div className="p-8 text-center text-xs text-[#71717A] border border-dashed border-[#E4E4E7] rounded-xl">
            Select an employee to see their day-by-day record — absent days,
            and where each day&apos;s attendance was marked (site, machine,
            or GPS).
          </div>
        )}

        {loading && (
          <div className="p-8 flex items-center justify-center gap-2 text-xs text-[#71717A]">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading record…
          </div>
        )}

        {data && !loading && (
          <div ref={printRef} className="space-y-4">
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div>
                <div className="text-sm font-extrabold text-[#18181B]">
                  {data.employee.name}
                  <span className="font-semibold text-[#71717A]">
                    {" "}
                    · {data.employee.designation} · {data.employee.department}
                  </span>
                </div>
                <div className="text-[11px] text-[#71717A]">
                  {data.period.label}
                  {data.employee.empCodes.length > 0 &&
                    ` · Machine code${data.employee.empCodes.length > 1 ? "s" : ""} ${data.employee.empCodes.join(", ")}`}
                </div>
              </div>
              <button
                type="button"
                onClick={printRecord}
                className="no-print px-3 py-1.5 bg-white hover:bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <Printer className="w-3.5 h-3.5 text-[#0D7A5F]" /> Print
              </button>
            </div>

            <div className="grid grid-cols-4 sm:grid-cols-7 gap-2">
              {summaryTiles.map(([label, value]) => (
                <div
                  key={label}
                  className="border border-[#E4E4E7] rounded-lg px-2 py-2 text-center bg-[#FAFAFA]"
                >
                  <div className="text-base font-extrabold text-[#18181B]">{value}</div>
                  <div className="text-[9px] font-bold uppercase tracking-wide text-[#71717A]">
                    {label}
                  </div>
                </div>
              ))}
            </div>
            {sourceFilter !== "all" && (
              <p className="text-[11px] text-[#71717A]">
                Summary counts all sources (same as register &amp; slip); the
                source filter only narrows the punches listed below.
              </p>
            )}

            <div className="border border-[#E4E4E7] rounded-xl overflow-hidden">
              <table className="w-full text-xs text-left">
                <thead className="bg-[#F4F4F5] text-[#71717A]">
                  <tr>
                    <th className="p-2.5 w-24">Date</th>
                    <th className="p-2.5 w-28">Status</th>
                    <th className="p-2.5 w-32">In → Out</th>
                    <th className="p-2.5">Where attendance was marked</th>
                    <th className="p-2.5 w-8" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {visibleDays.map((day) => {
                    const meta = STATUS_META[day.status] || STATUS_META.absent;
                    const isOpen = expanded.has(day.date);
                    const firstPunch = day.punches[0];
                    return (
                      <React.Fragment key={day.date}>
                        <tr
                          className={
                            day.punches.length > 0
                              ? "hover:bg-[#F9FAFB] cursor-pointer"
                              : ""
                          }
                          onClick={() =>
                            day.punches.length > 0 && toggleDay(day.date)
                          }
                        >
                          <td className="p-2.5 font-mono whitespace-nowrap">
                            {day.dayOfMonth}{" "}
                            <span className="text-[#71717A]">
                              {WEEKDAYS[day.weekday]}
                            </span>
                          </td>
                          <td className="p-2.5">
                            <span
                              className={`inline-flex px-1.5 py-0.5 rounded border text-[10px] font-bold ${meta.cls}`}
                            >
                              {meta.label}
                            </span>
                            {day.holidayName && (
                              <span className="block text-[10px] text-[#71717A] mt-0.5">
                                {day.holidayName}
                              </span>
                            )}
                          </td>
                          <td className="p-2.5 font-mono whitespace-nowrap">
                            {day.firstIn
                              ? `${day.firstIn}${day.lastOut ? ` → ${day.lastOut}` : ""}`
                              : "—"}
                            {day.punchCount > 0 && (
                              <span className="block text-[10px] text-[#71717A]">
                                {day.punchCount} punch{day.punchCount === 1 ? "" : "es"}
                              </span>
                            )}
                          </td>
                          <td className="p-2.5">
                            {firstPunch ? (
                              <span className="flex items-center gap-2 flex-wrap">
                                <span className="inline-flex items-center gap-1 font-semibold text-[#18181B]">
                                  <MapPin className="w-3 h-3 text-[#0D7A5F]" />
                                  {firstPunch.locationLabel}
                                </span>
                                <SourceBadges sources={day.sources} />
                              </span>
                            ) : (
                              <span className="text-[#A1A1AA]">—</span>
                            )}
                          </td>
                          <td className="p-2.5 text-[#71717A]">
                            {day.punches.length > 0 &&
                              (isOpen ? (
                                <ChevronDown className="w-4 h-4" />
                              ) : (
                                <ChevronRight className="w-4 h-4" />
                              ))}
                          </td>
                        </tr>
                        {isOpen &&
                          day.punches.map((p) => (
                            <tr key={p.id} className="bg-[#FAFAFA]">
                              <td className="p-2.5 pl-6 font-mono whitespace-nowrap">
                                {p.time}
                              </td>
                              <td className="p-2.5">
                                <span className="text-[10px] font-bold text-[#52525B]">
                                  {p.type === "CHECK_IN"
                                    ? "Check in"
                                    : p.type === "CHECK_OUT"
                                      ? "Check out"
                                      : "Punch"}
                                </span>
                              </td>
                              <td className="p-2.5">
                                <SourceBadges sources={p.sources} />
                              </td>
                              <td className="p-2.5" colSpan={2}>
                                <span className="font-semibold text-[#18181B]">
                                  {p.locationLabel}
                                </span>
                                {p.locationDetail && (
                                  <span className="text-[#71717A]">
                                    {" "}
                                    · {p.locationDetail}
                                  </span>
                                )}
                                {p.mapsUrl && (
                                  <a
                                    href={p.mapsUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="ml-2 inline-flex items-center gap-0.5 text-[#0D7A5F] font-semibold hover:underline"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    Map <ExternalLink className="w-3 h-3" />
                                  </a>
                                )}
                                {p.flaggedForReview && (
                                  <span className="block text-[10px] text-amber-700 mt-0.5">
                                    Flagged for review
                                    {p.flagReason ? `: ${p.flagReason}` : ""}
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="text-[11px] text-[#71717A]">
              Machine punches under unmapped device codes cannot be shown
              against an employee until HR maps the code in Device Punches.
              GPS punches show the matched site name where one exists,
              otherwise the recorded coordinates with a map link.
            </p>
          </div>
        )}
      </div>
    </SideDrawer>
  );
}
