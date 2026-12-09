"use client";

import React, { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Printer } from "lucide-react";
import { REGISTER_SOURCE_LABELS, type RegisterSourceView } from "@/components/hrm/RegisterSheet";

/**
 * Range attendance report print route (PDF via Save-as-PDF).
 * Same rows as the range CSV / Excel exports — the payload of
 * /api/hrm/attendance-sheet?from&to&source — rendered as a plain
 * landscape table. Params: ?from&to&source=&department=
 */

interface RangeDay {
  date: string;
  present: boolean;
  firstInTime: string;
  lastOutTime: string;
  hoursWorkedFormatted: string;
  punchesCount: number;
  sources: string[];
}
interface RangeEntry {
  employee: { id: string; name: string; department: string; designation: string };
  daysPresent: number;
  days: RangeDay[];
}

function RangePrintInner() {
  const sp = useSearchParams();
  const from = sp.get("from") || "";
  const to = sp.get("to") || "";
  const source = sp.get("source") || "combined";
  const department = sp.get("department") || "all";
  const [entries, setEntries] = useState<RangeEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const params = new URLSearchParams({ from, to, source });
        if (department !== "all") params.set("department", department);
        const res = await fetch(`/api/hrm/attendance-sheet?${params.toString()}`);
        if (!res.ok) {
          const errData = await res.json().catch(() => null);
          throw new Error(errData?.error || "Failed to load range report");
        }
        const json = await res.json();
        if (!cancelled) setEntries(json.employees || []);
      } catch (err: any) {
        if (!cancelled) setError(err.message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [from, to, source, department]);

  useEffect(() => {
    if (!entries) return;
    const t = setTimeout(() => window.print(), 700);
    return () => clearTimeout(t);
  }, [entries]);

  if (error) return <div className="p-8 text-sm text-red-700">{error}</div>;
  if (!entries) return <div className="p-8 text-sm text-zinc-500">Preparing report…</div>;

  const cell = "border border-zinc-400 px-1.5 py-1 text-[10px]";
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
          Print preview — use <strong>Save as PDF</strong> (landscape) to download the report.
        </span>
        <button
          type="button"
          onClick={() => window.print()}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-[#0D7A5F] text-white hover:bg-[#0B6A52]"
        >
          <Printer className="w-3.5 h-3.5" /> Print / Save as PDF
        </button>
      </div>

      <div className="font-bold text-sm mb-1">Workman Services — Attendance Report</div>
      <div className="text-xs text-zinc-600 mb-3">
        Range : {from} → {to} · Source : {REGISTER_SOURCE_LABELS[source as RegisterSourceView] || source}
      </div>

      <table className="w-full border-collapse">
        <thead>
          <tr>
            {["Date", "Employee Name", "Department", "Designation", "Status", "First In", "Last Out", "Hours Logged", "Punches", "Source"].map((h) => (
              <th key={h} className={`${cell} bg-zinc-100 text-left font-semibold`}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <React.Fragment key={entry.employee.id}>
              {entry.days.map((d) => (
                <tr key={d.date}>
                  <td className={cell}>{d.date}</td>
                  <td className={cell}>{entry.employee.name}</td>
                  <td className={cell}>{entry.employee.department}</td>
                  <td className={cell}>{entry.employee.designation}</td>
                  <td className={cell}>{d.present ? "Present" : "Absent"}</td>
                  <td className={cell}>{d.firstInTime || "—"}</td>
                  <td className={cell}>{d.lastOutTime || "—"}</td>
                  <td className={cell}>{d.hoursWorkedFormatted}</td>
                  <td className={cell}>{d.punchesCount}</td>
                  <td className={cell}>{(d.sources || []).join("+")}</td>
                </tr>
              ))}
              <tr>
                <td className={`${cell} bg-zinc-100 font-semibold`}>TOTAL {from}..{to}</td>
                <td className={`${cell} bg-zinc-100 font-semibold`}>{entry.employee.name}</td>
                <td className={`${cell} bg-zinc-100`}>{entry.employee.department}</td>
                <td className={`${cell} bg-zinc-100`}>{entry.employee.designation}</td>
                <td className={`${cell} bg-zinc-100 font-semibold`}>{entry.daysPresent} day(s) present</td>
                <td className={`${cell} bg-zinc-100`} colSpan={5}></td>
              </tr>
            </React.Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function RangeReportPrintPage() {
  return (
    <Suspense fallback={<div className="p-8 text-sm text-zinc-500">Preparing report…</div>}>
      <RangePrintInner />
    </Suspense>
  );
}
