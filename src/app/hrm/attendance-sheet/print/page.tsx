"use client";

import React, { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Printer } from "lucide-react";

/**
 * Daily attendance sheet print route (PDF via Save-as-PDF).
 * The daily sheet keeps its merged (app + machine) semantics — this
 * prints the same records payload as the on-screen sheet / CSV /
 * Excel exports. Params: ?date=YYYY-MM-DD&department=&search=
 */

interface DailyRecord {
  employee: {
    id: string;
    name: string;
    department: string;
    designation: string;
    role: string;
    phone: string;
  };
  dutyStatus: string;
  firstCheckIn: { timeStr: string; zoneName: string } | null;
  lastCheckOut: { timeStr: string; zoneName: string } | null;
  hoursWorkedFormatted: string;
  punchesCount: number;
  hasFlag: boolean;
}

function DailyPrintInner() {
  const sp = useSearchParams();
  const date = sp.get("date") || "";
  const department = sp.get("department") || "all";
  const search = sp.get("search") || "";
  const [records, setRecords] = useState<DailyRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const params = new URLSearchParams({ date });
        if (department !== "all") params.set("department", department);
        if (search) params.set("search", search);
        const res = await fetch(`/api/hrm/attendance-sheet?${params.toString()}`);
        if (!res.ok) {
          const errData = await res.json().catch(() => null);
          throw new Error(errData?.error || "Failed to load attendance sheet");
        }
        const json = await res.json();
        if (!cancelled) setRecords(json.records || []);
      } catch (err: any) {
        if (!cancelled) setError(err.message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [date, department, search]);

  useEffect(() => {
    if (!records) return;
    const t = setTimeout(() => window.print(), 700);
    return () => clearTimeout(t);
  }, [records]);

  if (error) return <div className="p-8 text-sm text-red-700">{error}</div>;
  if (!records) return <div className="p-8 text-sm text-zinc-500">Preparing sheet…</div>;

  const cell = "border border-zinc-400 px-1.5 py-1 text-[10px]";
  const headers = [
    "Employee Name", "Department", "Designation", "Role", "Phone", "Duty Status",
    "First Check-In", "Check-In Site", "Last Check-Out", "Check-Out Site",
    "Hours Logged", "Total Punches", "Flagged",
  ];
  return (
    <div className="p-4 bg-white min-h-screen">
      <style>{`
        @media print {
          @page { size: landscape; margin: 8mm; }
          table { width: 100% !important; }
          thead { display: table-header-group; }
        }
      `}</style>
      <div className="print:hidden flex items-center gap-3 mb-4">
        <span className="text-sm text-zinc-600">
          Print preview — use <strong>Save as PDF</strong> (landscape) to download the sheet.
        </span>
        <button
          type="button"
          onClick={() => window.print()}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-[#0D7A5F] text-white hover:bg-[#0B6A52]"
        >
          <Printer className="w-3.5 h-3.5" /> Print / Save as PDF
        </button>
      </div>

      <div className="font-bold text-sm mb-1">Workman Services — Daily Attendance Sheet</div>
      <div className="text-xs text-zinc-600 mb-3">Date : {date} · Source : Combined (App + Machine)</div>

      <table className="w-full border-collapse">
        <thead>
          <tr>
            {headers.map((h) => (
              <th key={h} className={`${cell} bg-zinc-100 text-left font-semibold`}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {records.map((r) => (
            <tr key={r.employee.id}>
              <td className={cell}>{r.employee.name}</td>
              <td className={cell}>{r.employee.department}</td>
              <td className={cell}>{r.employee.designation}</td>
              <td className={cell}>{r.employee.role}</td>
              <td className={cell}>{r.employee.phone}</td>
              <td className={cell}>{r.dutyStatus}</td>
              <td className={cell}>{r.firstCheckIn ? r.firstCheckIn.timeStr : "N/A"}</td>
              <td className={cell}>{r.firstCheckIn ? r.firstCheckIn.zoneName : "N/A"}</td>
              <td className={cell}>{r.lastCheckOut ? r.lastCheckOut.timeStr : "N/A"}</td>
              <td className={cell}>{r.lastCheckOut ? r.lastCheckOut.zoneName : "N/A"}</td>
              <td className={cell}>{r.hoursWorkedFormatted}</td>
              <td className={cell}>{r.punchesCount}</td>
              <td className={cell}>{r.hasFlag ? "YES" : "NO"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function DailySheetPrintPage() {
  return (
    <Suspense fallback={<div className="p-8 text-sm text-zinc-500">Preparing sheet…</div>}>
      <DailyPrintInner />
    </Suspense>
  );
}
