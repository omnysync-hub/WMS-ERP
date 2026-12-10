import React from "react";

/**
 * Monthly Attendance Register — the sheet itself (item 14 rebuild +
 * exports follow-up, 2026-12-09).
 *
 * Extracted from MonthlyAttendanceRegister so the HRM tab and the
 * dedicated print route (/hrm/attendance-register/print) render the
 * EXACT same sheet from the same payload — one layout, one print
 * stylesheet, no divergence between screen, print and PDF.
 *
 * Layout: one calendar month; a Branch line; per department a header
 * band (Dept / Desig / Attendance Month Of); per employee a summary row
 * (EmpCode, Name, Present, HL, WO, Absent, Leave, PaidDays, Early Going,
 * LateHrs., WorkHrs, OvTim) over a day grid of 31 day-columns × 6 rows
 * (Arrived Time, Dept.Time, Working Hrs., O.Times Hrs., Status, Shift);
 * footer with page number and the "Approved BY" signature line.
 */

export interface RegisterDay {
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

export interface RegisterEmployee {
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

export interface RegisterData {
  month: string;
  monthLabel: string;
  branchLabel: string;
  source?: string;
  daysInMonth: number;
  countedThrough: string | null;
  employees: RegisterEmployee[];
  limitations: string[];
}

export interface RegisterGroup {
  department: string;
  desigLabel: string;
  employees: RegisterEmployee[];
}

export type RegisterSourceView = "combined" | "geofence" | "machine";

export const REGISTER_SOURCE_LABELS: Record<RegisterSourceView, string> = {
  combined: "Combined (App + Machine)",
  geofence: "Geofence (App)",
  machine: "Machine",
};

/**
 * The screen's grouping/filtering, shared verbatim with the print route
 * and mirrored by the Excel export: department is an exact match against
 * the payload's department values, search is a name substring match.
 */
export function groupRegisterEmployees(
  employees: RegisterEmployee[],
  departmentFilter: string,
  searchQuery: string
): RegisterGroup[] {
  const q = searchQuery.trim().toLowerCase();
  const filtered = employees.filter((e) => {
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
  return Array.from(byDept.entries()).map(([department, emps]) => {
    const designations = Array.from(new Set(emps.map((e) => e.employee.designation)));
    return {
      department,
      desigLabel: designations.length === 1 ? designations[0] : "All",
      employees: emps,
    };
  });
}

const GRID_ROWS: Array<{ label: string; key: "arrived" | "dept" | "workingHrs" | "otHrs" | "status" | "shift" }> = [
  { label: "Arrived Time", key: "arrived" },
  { label: "Dept.Time", key: "dept" },
  { label: "Working Hrs.", key: "workingHrs" },
  { label: "O.Times Hrs.", key: "otHrs" },
  { label: "Status", key: "status" },
  { label: "Shift", key: "shift" },
];

const cellCls = "border border-zinc-400 px-0.5 py-0.5 text-center text-[9px] leading-tight";
const headCellCls = "border border-zinc-400 px-1 py-1 text-[10px] font-semibold text-left";

export default function RegisterSheet({
  data,
  groups,
  onEmployeeClick,
}: {
  data: RegisterData;
  groups: RegisterGroup[];
  /** Screen-only: open the employee's day-by-day record. The print
   *  route omits it, so print/PDF output is byte-identical. */
  onEmployeeClick?: (employeeId: string) => void;
}) {
  const sourceLabel =
    REGISTER_SOURCE_LABELS[(data.source as RegisterSourceView) || "combined"] ||
    REGISTER_SOURCE_LABELS.combined;
  return (
    <>
      {/* Print rules: print ONLY the register sheet, landscape, FIT TO
          PAGE WIDTH. The fit rules below are the cutoff fix: on screen
          the sheet lives in a min-w-[1100px] box inside a horizontal
          scroller; the old print CSS never removed that min-width and
          applied no fit, so the sheet printed at natural width and the
          right-hand day columns + WorkHrs / OvTim columns were sliced
          off the page. Print now drops the min-width, forces both
          tables to the printable width under fixed layout (columns
          compress — they can never overflow), and shrinks the grid
          type so all 31 day columns stay legible. Employee blocks may
          break across pages vertically; columns never break. */}
      <style>{`
        @media print {
          @page { size: landscape; margin: 8mm; }
          body * { visibility: hidden !important; }
          #monthly-register-sheet, #monthly-register-sheet * { visibility: visible !important; }
          #monthly-register-sheet {
            position: absolute !important; inset: 0 auto auto 0 !important;
            width: 100% !important; max-width: 100% !important;
            margin: 0 !important; padding: 0 !important;
            border: none !important; box-shadow: none !important; border-radius: 0 !important;
            overflow: visible !important;
          }
          #monthly-register-sheet .register-sheet-inner { min-width: 0 !important; width: 100% !important; }
          #monthly-register-sheet table { width: 100% !important; table-layout: fixed !important; }
          #monthly-register-sheet th, #monthly-register-sheet td {
            font-size: 7pt !important; line-height: 1.2 !important;
            padding: 1px !important; overflow: hidden !important;
          }
          #monthly-register-sheet .register-emp-block { break-inside: avoid !important; page-break-inside: avoid !important; }
        }
      `}</style>

      <div id="monthly-register-sheet" className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 overflow-x-auto">
        <div className="register-sheet-inner min-w-[1100px]">
          <div className="text-[#1D4ED8] font-bold text-sm mb-2">Branch : {data.branchLabel}</div>
          <div className="text-xs text-zinc-500 mb-2">Source : {sourceLabel}</div>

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
                <div key={entry.employee.id} className="register-emp-block mb-4">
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
                        <td className="border border-zinc-400 px-1 py-0.5 text-left text-[10px] font-medium">
                          {onEmployeeClick ? (
                            <button
                              type="button"
                              onClick={() => onEmployeeClick(entry.employee.id)}
                              className="text-[#0D7A5F] font-semibold hover:underline text-left"
                              title="View day-by-day attendance record"
                            >
                              {entry.employee.name}
                            </button>
                          ) : (
                            entry.employee.name
                          )}
                        </td>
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
    </>
  );
}
