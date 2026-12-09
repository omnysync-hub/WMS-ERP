"use client";

import React, { useState, useEffect, useCallback, useMemo } from "react";
import { CalendarDays, Printer, RefreshCw, Search, AlertCircle } from "lucide-react";
import { pktDateString } from "@/lib/pktTime";

/**
 * Monthly Attendance Register (item 14 rebuild, 2026-12-09).
 *
 * Matches the client's own format — the biometric software's monthly
 * register sheet they pasted as an image into their requirements doc:
 * one calendar month; a Branch line; per department a header band
 * (Dept / Desig / Attendance Month Of); per employee a summary row
 * (EmpCode, Name, Present, HL, WO, Absent, Leave, PaidDays, Early Going,
 * LateHrs., WorkHrs, OvTim) over a day grid of 31 day-columns × 6 rows
 * (Arrived Time, Dept.Time, Working Hrs., O.Times Hrs., Status, Shift);
 * footer with page number and the "Approved BY" signature line.
 *
 * Data comes from GET /api/hrm/attendance-sheet?month=YYYY-MM. Fields the
 * ERP has no source for (weekly-off rule, shift schedule) render exactly
 * as the client's sample renders missing data and are listed in the
 * API's `limitations`, shown as a screen-only note below the sheet.
 */

interface RegisterDay {
  day: number;
  date: string | null;
  inWindow: boolean;
  arrived: string;
  dept: string;
  workingHrs: string;
  otHrs: string;
  status: string;
  shift: string;
}

interface RegisterEmployee {
  employee: {
    id: string;
    name: string;
    department: string;
    designation: string;
    empCode: string | null;
  };
  summary: {
    present: number;
    hl: number;
    wo: number;
    absent: number;
    leave: number;
    paidDays: number;
    earlyGoing: string | null;
    lateHrs: string | null;
    workHrsMinutes: number;
    workHrs: string;
    ovTim: string;
  };
  days: RegisterDay[];
}

interface RegisterData {
  month: string;
  monthLabel: string;
  branchLabel: string;
  daysInMonth: number;
  countedThrough: string | null;
  employees: RegisterEmployee[];
  limitations: string[];
}

const GRID_ROWS: Array<{ label: string; key: "arrived" | "dept" | "workingHrs" | "otHrs" | "status" | "shift" }> = [
  { label: "Arrived Time", key: "arrived" },
  { label: "Dept.Time", key: "dept" },
  { label: "Working Hrs.", key: "workingHrs" },
  { label: "O.Times Hrs.", key: "otHrs" },
  { label: "Status", key: "status" },
  { label: "Shift", key: "shift" },
];

export default function MonthlyAttendanceRegister() {
  const [month, setMonth] = useState(() => pktDateString().slice(0, 7));
  const [departmentFilter, setDepartmentFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [data, setData] = useState<RegisterData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchRegister = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/hrm/attendance-sheet?month=${month}`);
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || "Failed to load monthly register");
      }
      const json = await res.json();
      setData(json);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [month]);

  useEffect(() => {
    fetchRegister();
  }, [fetchRegister]);

  const departments = useMemo(() => {
    if (!data) return [];
    return Array.from(new Set(data.employees.map((e) => e.employee.department))).sort();
  }, [data]);

  const groups = useMemo(() => {
    if (!data) return [];
    const q = searchQuery.trim().toLowerCase();
    const filtered = data.employees.filter((e) => {
      if (departmentFilter !== "all" && e.employee.department !== departmentFilter) return false;
      if (q && !e.employee.name.toLowerCase().includes(q)) return false;
      return true;
    });
    const byDept = new Map<string, RegisterEmployee[]>();
    for (const e of filtered) {
      const list = byDept.get(e.employee.department) || [];
      list.push(e);
      byDept.set(e.employee.department, list);
    }
    return Array.from(byDept.entries()).map(([department, employees]) => {
      const designations = Array.from(new Set(employees.map((e) => e.employee.designation)));
      return {
        department,
        desigLabel: designations.length === 1 ? designations[0] : "All",
        employees,
      };
    });
  }, [data, departmentFilter, searchQuery]);

  const cellCls = "border border-zinc-400 px-0.5 py-0.5 text-center text-[9px] leading-tight";
  const headCellCls = "border border-zinc-400 px-1 py-1 text-[10px] font-semibold text-left";

  return (
    <div className="space-y-4">
      {/* Print rules: print ONLY the register sheet, landscape. */}
      <style>{`
        @media print {
          @page { size: landscape; margin: 8mm; }
          body * { visibility: hidden !important; }
          #monthly-register-sheet, #monthly-register-sheet * { visibility: visible !important; }
          #monthly-register-sheet { position: absolute !important; inset: 0 auto auto 0 !important; width: 100% !important; box-shadow: none !important; border: none !important; }
        }
      `}</style>

      {/* Controls (screen only) */}
      <div className="flex items-center gap-3 flex-wrap bg-white rounded-xl border border-[#E4E4E7] p-4 print:hidden">
        <div className="flex items-center gap-2">
          <CalendarDays className="w-4 h-4 text-zinc-500" />
          <label className="text-xs font-bold text-zinc-600">Month</label>
          <input
            type="month"
            value={month}
            onChange={(e) => e.target.value && setMonth(e.target.value)}
            className="border border-zinc-300 rounded-lg px-2 py-1.5 text-sm"
          />
        </div>
        <select
          value={departmentFilter}
          onChange={(e) => setDepartmentFilter(e.target.value)}
          className="border border-zinc-300 rounded-lg px-2 py-1.5 text-sm"
        >
          <option value="all">All Departments</option>
          {departments.map((d) => (
            <option key={d} value={d}>{d}</option>
          ))}
        </select>
        <div className="flex items-center gap-2 border border-zinc-300 rounded-lg px-2 py-1.5">
          <Search className="w-3.5 h-3.5 text-zinc-400" />
          <input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search employee…"
            className="text-sm outline-none w-40"
          />
        </div>
        <button
          type="button"
          onClick={fetchRegister}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-white text-zinc-600 border border-zinc-300 hover:bg-zinc-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh
        </button>
        <button
          type="button"
          onClick={() => window.print()}
          disabled={!data || groups.length === 0}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-[#0D7A5F] text-white hover:bg-[#0B6A52] disabled:opacity-50"
        >
          <Printer className="w-3.5 h-3.5" /> Print Register
        </button>
        {data && (
          <span className="text-xs text-zinc-500">
            {groups.reduce((n, g) => n + g.employees.length, 0)} employees
            {data.countedThrough ? ` · counted through ${data.countedThrough}` : " · month has not started yet"}
          </span>
        )}
      </div>

      {error && (
        <div className="flex items-center gap-2 bg-red-50 border border-red-200 text-red-700 rounded-xl px-4 py-3 text-sm print:hidden">
          <AlertCircle className="w-4 h-4" /> {error}
        </div>
      )}

      {loading && !data ? (
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-10 text-center text-sm text-zinc-500 print:hidden">
          Loading register…
        </div>
      ) : data ? (
        <>
          <div id="monthly-register-sheet" className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 overflow-x-auto">
            <div className="min-w-[1100px]">
              <div className="text-[#1D4ED8] font-bold text-sm mb-2">Branch : {data.branchLabel}</div>

              {groups.length === 0 && (
                <div className="text-sm text-zinc-500 py-8 text-center">No employees match the filters.</div>
              )}

              {groups.map((group) => (
                <div key={group.department} className="mb-6">
                  <table className="w-full border-collapse mb-0">
                    <tbody>
                      <tr>
                        <td className={`${headCellCls} w-[38%] bg-zinc-100`}>Dept:-{group.department}</td>
                        <td className={`${headCellCls} w-[30%] bg-zinc-100`}>Desig : {group.desigLabel}</td>
                        <td className={`${headCellCls} bg-zinc-100`}>Attendance Month Of:-{data.monthLabel}</td>
                      </tr>
                    </tbody>
                  </table>

                  {group.employees.map((entry) => (
                    <div key={entry.employee.id} className="mb-4">
                      <table className="w-full border-collapse">
                        <thead>
                          <tr>
                            <th className={headCellCls}>EmpCode</th>
                            <th className={`${headCellCls} w-[26%]`}>Name</th>
                            <th className={headCellCls}>Present</th>
                            <th className={headCellCls}>HL</th>
                            <th className={headCellCls}>WO</th>
                            <th className={headCellCls}>Absent</th>
                            <th className={headCellCls}>Leave</th>
                            <th className={headCellCls}>PaidDays</th>
                            <th className={headCellCls}>Early Going</th>
                            <th className={headCellCls}>LateHrs.</th>
                            <th className={headCellCls}>WorkHrs</th>
                            <th className={headCellCls}>OvTim</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td className={cellCls}>{entry.employee.empCode ?? ""}</td>
                            <td className="border border-zinc-400 px-1 py-0.5 text-left text-[10px] font-medium">{entry.employee.name}</td>
                            <td className={cellCls}>{entry.summary.present}</td>
                            <td className={cellCls}>{entry.summary.hl}</td>
                            <td className={cellCls}>{entry.summary.wo}</td>
                            <td className={cellCls}>{entry.summary.absent}</td>
                            <td className={cellCls}>{entry.summary.leave}</td>
                            <td className={cellCls}>{entry.summary.paidDays}</td>
                            <td className={cellCls}>{entry.summary.earlyGoing ?? ""}</td>
                            <td className={cellCls}>{entry.summary.lateHrs ?? ""}</td>
                            <td className={cellCls}>{entry.summary.workHrs}</td>
                            <td className={cellCls}>{entry.summary.ovTim}</td>
                          </tr>
                        </tbody>
                      </table>

                      <table className="w-full border-collapse table-fixed">
                        <thead>
                          <tr>
                            <th className="border border-zinc-400 w-[9%] px-1 py-0.5 text-left text-[9px] font-semibold"></th>
                            {entry.days.map((d) => (
                              <th key={d.day} className="border border-zinc-400 px-0 py-0.5 text-center text-[9px] font-semibold">
                                {d.date ? d.day : ""}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {GRID_ROWS.map((row) => (
                            <tr key={row.key}>
                              <td className="border border-zinc-400 px-1 py-0.5 text-left text-[9px] font-medium whitespace-nowrap">{row.label}</td>
                              {entry.days.map((d) => (
                                <td key={d.day} className={cellCls}>{d[row.key]}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))}
                </div>
              ))}

              <div className="flex items-end justify-between mt-8 px-1">
                <div className="text-xs text-zinc-700">Page No 1 of 1</div>
                <div className="text-xs text-zinc-700">
                  Approved BY : <span className="inline-block border-b border-zinc-700 w-56 align-bottom">&nbsp;</span>
                </div>
              </div>
            </div>
          </div>

          {data.limitations.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 print:hidden">
              <div className="text-xs font-bold text-amber-800 mb-1">Register notes — fields with no ERP source yet</div>
              <ul className="list-disc ml-4 space-y-0.5">
                {data.limitations.map((l) => (
                  <li key={l} className="text-xs text-amber-700">{l}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
