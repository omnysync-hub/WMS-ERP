"use client";

import React, { useState, useEffect, useCallback } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Calendar,
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  Download,
  FileSpreadsheet,
  FileText,
  MapPin,
  RefreshCw,
} from "lucide-react";
import { cn, formatDateTime } from "@/lib/utils";
import { Dot, Empty, Initials, look, Meter, Ring, SearchBox, Two, type Tone } from "@/components/ui/Look";
import Popover, { popItem } from "@/components/ui/Popover";
import { pktDateString } from "@/lib/pktTime";
import DateField from "@/components/ui/DateField";

interface AttendanceRecord {
  employee: {
    id: string;
    name: string;
    phone: string;
    email: string | null;
    role: string;
    department: string;
    designation: string;
    faceEnrolled: boolean;
  };
  dutyStatus: "Available & Ready" | "On Job" | "Checked Out" | "Absent" | "On Leave";
  isCheckedIn: boolean;
  firstCheckIn: {
    id: string;
    timestamp: string;
    timeStr: string;
    type: "CHECK_IN";
    zoneName: string;
    withinGeofence: boolean;
    faceMatchScore: number | null;
    verifyType?: string | null;
    source?: string;
    livenessScore: number | null;
    flaggedForReview: boolean;
    flagReason: string | null;
    notes: string | null;
  } | null;
  lastCheckOut: {
    id: string;
    timestamp: string;
    timeStr: string;
    type: "CHECK_OUT";
    zoneName: string;
    withinGeofence: boolean;
    faceMatchScore: number | null;
    verifyType?: string | null;
    source?: string;
    livenessScore: number | null;
    flaggedForReview: boolean;
    flagReason: string | null;
    notes: string | null;
  } | null;
  hoursWorkedMinutes: number;
  hoursWorkedFormatted: string;
  punchesCount: number;
  punches: Array<{
    id: string;
    timestamp: string;
    timeStr: string;
    type: "CHECK_IN" | "CHECK_OUT";
    zoneName: string;
    withinGeofence: boolean;
    faceMatchScore: number | null;
    verifyType?: string | null;
    source?: string;
    flaggedForReview: boolean;
    flagReason: string | null;
    notes: string | null;
  }>;
  hasFlag: boolean;
  activeJob: {
    id: string;
    jobNumber: string;
    title: string;
  } | null;
}

interface SummaryData {
  date: string;
  isToday: boolean;
  totalEmployees: number;
  availableAndReady: number;
  onJob: number;
  checkedOut: number;
  absent: number;
  flaggedCount: number;
}

export default function DetailedAttendanceSheet() {
  const getTodayStr = () => pktDateString();

  const [selectedDate, setSelectedDate] = useState(getTodayStr());
  const [departmentFilter, setDepartmentFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [records, setRecords] = useState<AttendanceRecord[]>([]);
  const [summary, setSummary] = useState<SummaryData | null>(null);
  // Item 13 (2026-12-08 batch): biometric sync freshness + present-now.
  const [machineSync, setMachineSync] = useState<{
    lastIngestAt: string | null;
    lastPunchAt: string | null;
    unmappedPunchesForDay: number;
    presentNow: number;
  } | null>(null);
  // Item 14: range attendance report export (per employee, per day).
  const [rangeFrom, setRangeFrom] = useState(() => {
    const t = pktDateString();
    return `${t.slice(0, 8)}01`;
  });
  const [rangeTo, setRangeTo] = useState(() => pktDateString());
  // Exports follow-up (2026-12-09): source view for the range report —
  // combined (default) / geofence (app punches) / machine (device).
  const [rangeSource, setRangeSource] = useState<"combined" | "geofence" | "machine">("combined");
  const [rangeExporting, setRangeExporting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [inspectRecord, setInspectRecord] = useState<AttendanceRecord | null>(null);

  // Escape closes the punch-inspection modal.
  useEffect(() => {
    if (!inspectRecord) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setInspectRecord(null);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [inspectRecord]);

  const fetchSheet = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const params = new URLSearchParams({
        date: selectedDate,
        ...(departmentFilter !== "all" ? { department: departmentFilter } : {}),
        ...(searchQuery ? { search: searchQuery } : {}),
      });

      const res = await fetch(`/api/hrm/attendance-sheet?${params.toString()}`);
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || "Failed to load attendance sheet");
      }
      const data = await res.json();
      setRecords(data.records || []);
      setSummary(data.summary || null);
      setMachineSync(data.machineSync || null);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [selectedDate, departmentFilter, searchQuery]);

  useEffect(() => {
    fetchSheet();
  }, [fetchSheet]);

  // Date stepper handlers
  // Calendar-day stepping on the YYYY-MM-DD parts (UTC arithmetic only as a
  // calculator) — viewer timezone must never shift the sheet's day.
  const stepDay = (delta: number) => {
    const [y, m, d] = selectedDate.split("-").map(Number);
    if (!y || !m || !d) return;
    setSelectedDate(new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10));
  };
  const handlePrevDay = () => stepDay(-1);
  const handleNextDay = () => stepDay(1);

  const handleToday = () => {
    setSelectedDate(getTodayStr());
  };

  // Filter records by status locally for instantaneous filtering
  const filteredRecords = records.filter((rec) => {
    if (statusFilter === "all") return true;
    if (statusFilter === "available") return rec.dutyStatus === "Available & Ready";
    if (statusFilter === "on_job") return rec.dutyStatus === "On Job";
    if (statusFilter === "checked_out") return rec.dutyStatus === "Checked Out";
    if (statusFilter === "absent") return rec.dutyStatus === "Absent";
    if (statusFilter === "flagged") return rec.hasFlag;
    return true;
  });

  // Export to CSV
  const handleExportCSV = () => {
    if (records.length === 0) return;
    const headers = [
      "Employee ID",
      "Employee Name",
      "Department",
      "Designation",
      "Role",
      "Phone",
      "Date",
      "Duty Status",
      "First Check-In",
      "Check-In Site",
      "Last Check-Out",
      "Check-Out Site",
      "Hours Logged",
      "Total Punches",
      "Flagged",
    ];

    const rows = records.map((r) => [
      r.employee.id,
      `"${r.employee.name}"`,
      r.employee.department,
      `"${r.employee.designation}"`,
      r.employee.role,
      r.employee.phone,
      selectedDate,
      `"${r.dutyStatus}"`,
      r.firstCheckIn ? r.firstCheckIn.timeStr : "N/A",
      r.firstCheckIn ? `"${r.firstCheckIn.zoneName}"` : "N/A",
      r.lastCheckOut ? r.lastCheckOut.timeStr : "N/A",
      r.lastCheckOut ? `"${r.lastCheckOut.zoneName}"` : "N/A",
      r.hoursWorkedFormatted,
      r.punchesCount,
      r.hasFlag ? "YES" : "NO",
    ]);

    const csvContent =
      "data:text/csv;charset=utf-8," +
      [headers.join(","), ...rows.map((e) => e.join(","))].join("\n");

    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", `Workman_Attendance_Sheet_${selectedDate}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Item 14 (2026-12-08 batch): range attendance report — one row per
  // employee per day (first in, last out, hours, source), plus a totals
  // line per employee. The client asked for "the attendance report"
  // without supplying a format; this is the standard layout — if they
  // share a sample format, the columns can be matched to it.
  const handleExportRangeCSV = async () => {
    if (!rangeFrom || !rangeTo || rangeExporting) return;
    try {
      setRangeExporting(true);
      const params = new URLSearchParams({ from: rangeFrom, to: rangeTo });
      if (departmentFilter !== "all") params.set("department", departmentFilter);
      if (rangeSource !== "combined") params.set("source", rangeSource);
      const res = await fetch(`/api/hrm/attendance-sheet?${params.toString()}`);
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || "Failed to load range report");
      }
      const data = await res.json();
      const headers = [
        "Date",
        "Employee Name",
        "Department",
        "Designation",
        "Status",
        "First In",
        "Last Out",
        "Hours Logged",
        "Punches",
        "Source",
      ];
      const esc = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const lines: string[] = [headers.join(",")];
      for (const entry of data.employees || []) {
        const emp = entry.employee;
        for (const d of entry.days || []) {
          lines.push(
            [
              d.date,
              esc(emp.name),
              esc(emp.department),
              esc(emp.designation),
              d.present ? "Present" : "Absent",
              d.firstInTime || "—",
              d.lastOutTime || "—",
              d.hoursWorkedFormatted,
              d.punchesCount,
              esc((d.sources || []).join("+")),
            ].join(",")
          );
        }
        lines.push(
          [
            `TOTAL ${rangeFrom}..${rangeTo}`,
            esc(emp.name),
            esc(emp.department),
            esc(emp.designation),
            `${entry.daysPresent} day(s) present`,
            "",
            "",
            "",
            "",
            "",
          ].join(",")
        );
      }
      const csvContent = "data:text/csv;charset=utf-8," + lines.join("\n");
      const link = document.createElement("a");
      link.setAttribute("href", encodeURI(csvContent));
      link.setAttribute("download", `Workman_Attendance_Report_${rangeFrom}_to_${rangeTo}.csv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setRangeExporting(false);
    }
  };

  const departments = [
    "all",
    "Operations",
    "Accounts",
    "HR",
    "Maintenance",
    "Sales",
    "Management",
  ];

  // Exports follow-up (2026-12-09): Excel (server endpoint fed by the
  // same JSON payload as the screen) + PDF (print routes) hrefs for the
  // daily sheet and the range report.
  const dailyHrefParams = new URLSearchParams({ date: selectedDate });
  if (departmentFilter !== "all") dailyHrefParams.set("department", departmentFilter);
  if (searchQuery) dailyHrefParams.set("search", searchQuery);
  const dailyExcelHref = `/api/hrm/attendance-sheet/export?kind=daily&${dailyHrefParams.toString()}`;
  const dailyPdfHref = `/hrm/attendance-sheet/print?${dailyHrefParams.toString()}`;
  const rangeHrefParams = new URLSearchParams({ from: rangeFrom, to: rangeTo });
  if (departmentFilter !== "all") rangeHrefParams.set("department", departmentFilter);
  if (rangeSource !== "combined") rangeHrefParams.set("source", rangeSource);
  const rangeExcelHref = `/api/hrm/attendance-sheet/export?kind=range&${rangeHrefParams.toString()}`;
  const rangePdfHref = `/hrm/attendance-report/print?${rangeHrefParams.toString()}`;

  const present = summary ? summary.totalEmployees - summary.absent : 0;
  const groups: Array<{ key: string; label: string; value: number; tone: Tone }> = summary ? [
    { key: "available", label: "Ready", value: summary.availableAndReady, tone: "green" },
    { key: "on_job", label: "On a job", value: summary.onJob, tone: "blue" },
    { key: "checked_out", label: "Checked out", value: summary.checkedOut, tone: "amber" },
    { key: "absent", label: "Not checked in", value: summary.absent, tone: "grey" },
    { key: "flagged", label: "To check", value: summary.flaggedCount, tone: "red" },
  ] : [];
  const duty = (r: AttendanceRecord): [string, Tone] =>
    r.dutyStatus === "Available & Ready" ? ["Ready", "green"]
    : r.dutyStatus === "On Job" ? [`On a job${r.activeJob?.jobNumber ? `, ${r.activeJob.jobNumber}` : ""}`, "blue"]
    : r.dutyStatus === "Checked Out" ? ["Checked out", "amber"]
    : r.dutyStatus === "On Leave" ? ["On leave", "violet"]
    : ["Not checked in", "grey"];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={handlePrevDay} aria-label="Previous day" className={look.icon}><ChevronLeft className="h-4 w-4" /></button>
          <span className="block w-36 shrink-0"><DateField value={selectedDate} onChange={(e) => setSelectedDate(e.target.value)} aria-label="Day" className={cn(look.input, "!h-9")} /></span>
          <button type="button" onClick={handleNextDay} aria-label="Next day" className={look.icon}><ChevronRight className="h-4 w-4" /></button>
          <button type="button" onClick={handleToday} aria-pressed={selectedDate === getTodayStr()} className={cn(look.btn, selectedDate === getTodayStr() && "border-[#0D7A5F] text-[#0B6B53]")}>Today</button>
          <Popover align="left" className="w-72 p-3" button={<><CalendarRange className="h-4 w-4" /> Date range</>}>
            <span className="block text-sm font-medium text-[#18181B]">Report for a range of days</span>
            <span className="mt-2.5 grid grid-cols-2 gap-2">
              <span className="block"><span className="mb-1 block text-[13px] text-[#52525B]">From</span><DateField value={rangeFrom} onChange={(e) => setRangeFrom(e.target.value)} aria-label="Report from" className={cn(look.input, "!h-9")} /></span>
              <span className="block"><span className="mb-1 block text-[13px] text-[#52525B]">To</span><DateField value={rangeTo} onChange={(e) => setRangeTo(e.target.value)} aria-label="Report to" className={cn(look.input, "!h-9")} /></span>
            </span>
            <select aria-label="Report source" value={rangeSource} onChange={(e) => setRangeSource(e.target.value as "combined" | "geofence" | "machine")} className={cn(look.input, "mt-2 !h-9")}>
              <option value="combined">App and machine</option>
              <option value="geofence">App only (site zone)</option>
              <option value="machine">Machine only</option>
            </select>
            <span className="mt-2 block border-t border-[#F0F1F4] pt-2">
              <button type="button" onClick={handleExportRangeCSV} disabled={rangeExporting || !rangeFrom || !rangeTo} className={popItem}><Download className="h-4 w-4" /> {rangeExporting ? "Preparing…" : "Range report (CSV)"}</button>
              <a href={rangeExcelHref} className={popItem}><FileSpreadsheet className="h-4 w-4" /> Range Excel</a>
              <a href={rangePdfHref} target="_blank" rel="noreferrer" className={popItem}><FileText className="h-4 w-4" /> Range PDF</a>
            </span>
          </Popover>
          <Popover align="left" button={<><Download className="h-4 w-4" /> Export</>}>
            {(close) => (
              <>
                <button type="button" onClick={() => { handleExportCSV(); close(); }} disabled={records.length === 0} className={popItem}><Download className="h-4 w-4" /> This day as CSV</button>
                <a href={dailyExcelHref} onClick={close} className={popItem}><FileSpreadsheet className="h-4 w-4" /> This day as Excel</a>
                <a href={dailyPdfHref} onClick={close} target="_blank" rel="noreferrer" className={popItem}><FileText className="h-4 w-4" /> This day as PDF</a>
              </>
            )}
          </Popover>
          <button type="button" onClick={fetchSheet} disabled={loading} aria-label="Refresh" title="Refresh" className={look.icon}><RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} /></button>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <select aria-label="Department" value={departmentFilter} onChange={(e) => setDepartmentFilter(e.target.value)} className={cn(look.input, "!h-9 !w-auto flex-1 sm:flex-none")}>
            {departments.map((d) => <option key={d} value={d}>{d === "all" ? "All departments" : d}</option>)}
          </select>
          <select aria-label="Status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className={cn(look.input, "!h-9 !w-auto flex-1 sm:flex-none")}>
            <option value="all">All statuses</option>
            {[["available", "Ready"], ["on_job", "On a job"], ["checked_out", "Checked out"], ["absent", "Not checked in"], ["flagged", "To check"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <SearchBox value={searchQuery} onChange={setSearchQuery} placeholder="Name or phone" className="w-full sm:w-44" />
        </div>
      </div>

      {summary && (
        <div className="grid gap-3 md:grid-cols-[150px_minmax(0,1fr)]">
          <div className={cn(look.panel, "grid place-items-center py-3")}>
            <Ring value={summary.totalEmployees ? (present / summary.totalEmployees) * 100 : 0} size={92} stroke={9} label="Present">
              <span className="block text-[17px] font-semibold leading-5 tabular-nums text-[#18181B]">{present} / {summary.totalEmployees}</span>
              <span className="text-xs text-[#63636B]">present</span>
            </Ring>
          </div>
          <div className={cn(look.panel, "grid grid-cols-2 gap-x-2 gap-y-1 p-2 sm:grid-cols-5")}>
            {groups.map((g) => (
              <button key={g.key} type="button" aria-pressed={statusFilter === g.key} onClick={() => setStatusFilter(statusFilter === g.key ? "all" : g.key)} className={cn("flex flex-col justify-center rounded-[10px] px-3 py-2 text-left transition hover:bg-[#F6F7F8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]", statusFilter === g.key && "bg-[#EEF6F3]")}>
                <span className="block text-[13px] text-[#52525B]">{g.label}</span>
                <span className={cn("mb-1.5 mt-0.5 block text-lg font-semibold tabular-nums", g.value ? "text-[#18181B]" : "text-[#71717A]")}>{g.value}</span>
                <Meter value={summary.totalEmployees ? (g.value / summary.totalEmployees) * 100 : 0} tone={g.tone} label={g.label} />
              </button>
            ))}
          </div>
        </div>
      )}

      {summary?.isToday && (
        <p className={look.sub}>
          Here now: {machineSync?.presentNow ?? summary.availableAndReady + summary.onJob}. {machineSync?.lastIngestAt ? `Last punch from the machine: ${formatDateTime(machineSync.lastIngestAt)}.` : "No punches from the machine yet."}
          {machineSync && machineSync.unmappedPunchesForDay > 0 && (
            <span className="font-medium text-[#8A5200]"> {machineSync.unmappedPunchesForDay} machine punch{machineSync.unmappedPunchesForDay === 1 ? " is" : "es are"} not linked to an employee. Link the codes in Device Punches.</span>
          )}
        </p>
      )}

      {error && (
        <p role="alert" className="flex items-center gap-2 rounded-[10px] bg-[#FCE4EA] px-4 py-3 text-sm text-[#B01E42]"><AlertCircle className="h-4 w-4 shrink-0" /> {error}</p>
      )}

      <div className={cn(look.panel, "overflow-hidden")}>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className={look.th}>Employee</th><th className={look.th}>In</th><th className={look.th}>Out</th><th className={look.th}>Hours</th><th className={look.th}>Site</th><th className={look.th}>Checked by</th><th className={look.th}>Status</th><th className={look.th}><span className="sr-only">Punches</span></th></tr></thead>
            <tbody>
              {!loading && filteredRecords.map((r) => {
                const [word, tone] = duty(r);
                return (
                  <tr key={r.employee.id} className={cn(look.row, r.hasFlag && "bg-[#FFFBF2]")}>
                    <td className={look.td}><span className="flex items-center gap-3"><Initials name={r.employee.name} /><Two title={r.employee.phone} main={r.employee.name} sub={[r.employee.designation || r.employee.role, r.employee.department].filter(Boolean).join(", ")} /></span></td>
                    <td className={cn(look.td, "whitespace-nowrap tabular-nums")}>{r.firstCheckIn ? r.firstCheckIn.timeStr : "—"}</td>
                    <td className={cn(look.td, "whitespace-nowrap tabular-nums")}>{r.lastCheckOut ? <Two main={r.lastCheckOut.timeStr} sub={r.lastCheckOut.zoneName !== r.firstCheckIn?.zoneName ? r.lastCheckOut.zoneName : undefined} /> : r.isCheckedIn ? <span className="text-[#0A624C]">Still here</span> : "—"}</td>
                    <td className={look.td}><span className="flex min-w-32 items-center gap-2"><Meter value={(r.hoursWorkedMinutes / 480) * 100} label="Of an 8 hour day" className="max-w-20" /><span className="whitespace-nowrap text-[13px] tabular-nums">{r.hoursWorkedFormatted}</span></span></td>
                    <td className={look.td}>{r.firstCheckIn ? <span className={r.firstCheckIn.withinGeofence ? undefined : "font-medium text-[#8A5200]"} title={r.firstCheckIn.withinGeofence ? undefined : "Outside the site zone"}>{r.firstCheckIn.zoneName}</span> : <span className="text-[#63636B]">No punch</span>}</td>
                    <td className={cn(look.td, "whitespace-nowrap")}>
                      {r.firstCheckIn ? (
                        // Machine punches carry a verify method, not an app face
                        // score: show it as it came ("Face", "Fingerprint").
                        r.firstCheckIn.source === "machine" ? r.firstCheckIn.verifyType || "Machine"
                        : (r.firstCheckIn.faceMatchScore ?? 0) >= 50 ? `Face, ${Math.round(r.firstCheckIn.faceMatchScore ?? 0)}%`
                        : <span className="inline-flex items-center gap-1 text-[#8A5200]"><AlertTriangle className="h-3.5 w-3.5" /> Backup PIN</span>
                      ) : <span className="text-[#63636B]">{r.employee.faceEnrolled ? "Face ready" : "Face not added"}</span>}
                    </td>
                    <td className={look.td}><Dot tone={tone} className="whitespace-nowrap">{word}</Dot></td>
                    <td className={cn(look.td, "text-right")}><button type="button" onClick={() => setInspectRecord(r)} aria-label={`Punches of ${r.employee.name}`} className={look.btn}>{r.punchesCount} punch{r.punchesCount === 1 ? "" : "es"}</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {loading ? <p className="py-12 text-center text-sm text-[#63636B]">Loading attendance…</p> : filteredRecords.length === 0 && (
          <Empty icon={<Calendar />} title="Nobody here">
            <p>No staff match these choices on this day.</p>
            {statusFilter !== "all" && <button type="button" onClick={() => setStatusFilter("all")} className={cn(look.btn, "mt-3")}>Show everyone</button>}
          </Empty>
        )}
      </div>

      {/* Detailed Punches Inspection Modal */}
      {inspectRecord && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setInspectRecord(null);
          }}
        >
          <div className="bg-white rounded-xl max-w-xl w-full max-h-[90vh] overflow-y-auto p-6 space-y-4 shadow-xl border border-zinc-200">
            <div className="flex items-center justify-between pb-3 border-b border-zinc-200">
              <div>
                <h4 className="font-bold text-zinc-900 text-sm">
                  Attendance Punches — {inspectRecord.employee.name}
                </h4>
                <p className="text-xs text-zinc-500 mt-0.5">
                  {[inspectRecord.employee.designation, inspectRecord.employee.department, inspectRecord.employee.phone, selectedDate].filter(Boolean).join(", ")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectRecord(null)}
                className="text-zinc-400 hover:text-zinc-700 font-bold text-lg p-1"
              >
                ✕
              </button>
            </div>

            <div className="space-y-2 max-h-80 overflow-y-auto">
              {inspectRecord.punches.length === 0 ? (
                <p className="text-xs text-zinc-500 text-center py-6">
                  No punch records logged for this employee on this date.
                </p>
              ) : (
                inspectRecord.punches.map((p, idx) => (
                  <div
                    key={p.id || idx}
                    className="p-3 bg-zinc-50 rounded-lg border border-zinc-200 flex items-center justify-between text-xs"
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        {p.type === "CHECK_OUT" ? (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800">
                            CHECK-OUT
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800">
                            CHECK-IN
                          </span>
                        )}
                        <span className="font-mono font-bold text-zinc-900">{p.timeStr}</span>
                      </div>
                      <div className="text-[11px] text-zinc-600 mt-1 flex items-center gap-1">
                        <MapPin className="w-3 h-3 text-zinc-400" />
                        <span>{p.zoneName}</span>
                        <span className="text-zinc-400">
                          ({p.withinGeofence ? "Within site" : "Outside site"})
                        </span>
                      </div>
                      {p.flagReason && (
                        <div className="text-[11px] text-amber-800 font-semibold mt-1">
                          Flag: {p.flagReason}
                        </div>
                      )}
                    </div>

                    <div className="text-right">
                      <div className="text-[11px] font-mono text-zinc-500">
                        {p.source === "machine"
                          ? p.verifyType || "Machine"
                          : p.faceMatchScore != null
                            ? `Face: ${Math.round(p.faceMatchScore)}%`
                            : "—"}
                      </div>
                      {p.flaggedForReview ? (
                        <span className="text-[10px] text-rose-700 font-bold">Flagged</span>
                      ) : (
                        <span className="text-[10px] text-emerald-700 font-semibold">Pass</span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="pt-3 border-t border-zinc-200 flex justify-end">
              <button
                type="button"
                onClick={() => setInspectRecord(null)}
                className="px-4 py-2 bg-zinc-800 hover:bg-zinc-900 text-white rounded-lg text-xs font-bold transition"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
