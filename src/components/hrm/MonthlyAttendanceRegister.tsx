"use client";

import { look } from "@/components/ui/Look";
import React, { useState, useEffect, useCallback, useMemo } from "react";
import MonthField from "@/components/ui/MonthField";
import { CalendarDays, Printer, RefreshCw, Search, AlertCircle, FileSpreadsheet, FileText } from "lucide-react";
import { pktDateString } from "@/lib/pktTime";
import RegisterSheet, {
  groupRegisterEmployees,
  REGISTER_SOURCE_LABELS,
  type RegisterData,
  type RegisterSourceView,
} from "./RegisterSheet";
import EmployeeAttendanceRecordDrawer from "./EmployeeAttendanceRecordDrawer";

/**
 * Monthly Attendance Register (item 14 rebuild, 2026-12-09) — controls +
 * data loading around the shared RegisterSheet. The sheet markup and
 * print stylesheet live in RegisterSheet.tsx so the print route renders
 * the identical sheet.
 *
 * Exports follow-up (2026-12-09): a source selector (Combined /
 * Geofence (App) / Machine) drives the register's ?source= API view;
 * Excel downloads from /api/hrm/attendance-sheet/export (same data
 * path, department/search filters mirrored); PDF opens the dedicated
 * print route with the fit-to-width print CSS.
 */

export default function MonthlyAttendanceRegister() {
  const [month, setMonth] = useState(() => pktDateString().slice(0, 7));
  const [source, setSource] = useState<RegisterSourceView>("combined");
  const [departmentFilter, setDepartmentFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [data, setData] = useState<RegisterData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [recordEmployeeId, setRecordEmployeeId] = useState<string | null>(null);

  const fetchRegister = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/hrm/attendance-sheet?month=${month}&source=${source}`);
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
  }, [month, source]);

  useEffect(() => {
    fetchRegister();
  }, [fetchRegister]);

  const departments = useMemo(() => {
    if (!data) return [];
    return Array.from(new Set(data.employees.map((e) => e.employee.department))).sort();
  }, [data]);

  const groups = useMemo(() => {
    if (!data) return [];
    return groupRegisterEmployees(data.employees, departmentFilter, searchQuery);
  }, [data, departmentFilter, searchQuery]);

  const exportParams = useMemo(() => {
    const p = new URLSearchParams({ month, source });
    if (departmentFilter !== "all") p.set("department", departmentFilter);
    if (searchQuery.trim()) p.set("search", searchQuery.trim());
    return p.toString();
  }, [month, source, departmentFilter, searchQuery]);

  return (
    <div className="space-y-4">
      {/* Controls (screen only) */}
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <div className="flex items-center gap-2">
          <CalendarDays className="w-4 h-4 text-zinc-500" />
          <label className="text-[13px] text-[#52525B]">Month</label>
          <MonthField
            value={month}
            onChange={(e) => e.target.value && setMonth(e.target.value)}
            className={`${look.input} !h-9 !w-auto`}
          />
        </div>
        <div className="flex items-center gap-2">
          <label className="text-[13px] text-[#52525B]">Source</label>
          <select
            value={source}
            onChange={(e) => setSource(e.target.value as RegisterSourceView)}
            className={`${look.input} !h-9 !w-auto`}
          >
            {(Object.keys(REGISTER_SOURCE_LABELS) as RegisterSourceView[]).map((s) => (
              <option key={s} value={s}>{REGISTER_SOURCE_LABELS[s]}</option>
            ))}
          </select>
        </div>
        <select
          value={departmentFilter}
          onChange={(e) => setDepartmentFilter(e.target.value)}
          className={`${look.input} !h-9 !w-auto`}
        >
          <option value="all">All Departments</option>
          {departments.map((d) => (
            <option key={d} value={d}>{d}</option>
          ))}
        </select>
        <div className="flex h-9 items-center gap-2 rounded-[10px] border border-[#DFE1E6] bg-white px-3">
          <Search className="h-4 w-4 text-zinc-400" />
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
          className={look.btn}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} /> Refresh
        </button>
        <button
          type="button"
          onClick={() => window.print()}
          disabled={!data || groups.length === 0}
          className={look.primary}
        >
          <Printer className="h-4 w-4" /> Print Register
        </button>
        <a
          href={`/api/hrm/attendance-sheet/export?kind=register&${exportParams}`}
          className={`${look.btn} ${!data ? "pointer-events-none opacity-50" : ""}`}
        >
          <FileSpreadsheet className="h-4 w-4" /> Excel
        </a>
        <a
          href={`/hrm/attendance-register/print?${exportParams}`}
          target="_blank"
          rel="noreferrer"
          className={`${look.btn} ${!data ? "pointer-events-none opacity-50" : ""}`}
        >
          <FileText className="h-4 w-4" /> PDF
        </a>
        {data && (
          <span className="text-[13px] text-[#63636B]">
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
          <RegisterSheet data={data} groups={groups} onEmployeeClick={setRecordEmployeeId} />

          {data.limitations.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 print:hidden">
              <div className="text-xs font-bold text-amber-800 mb-1">Register notes — what the ERP does not record yet</div>
              <ul className="list-disc ml-4 space-y-0.5">
                {data.limitations.map((l) => (
                  <li key={l} className="text-xs text-amber-700">{l}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : null}

      <EmployeeAttendanceRecordDrawer
        isOpen={recordEmployeeId !== null}
        onClose={() => setRecordEmployeeId(null)}
        initialEmployeeId={recordEmployeeId}
        initialMonth={month}
      />
    </div>
  );
}
