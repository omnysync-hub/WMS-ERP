export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextRequest, NextResponse } from "next/server";
import ExcelJS from "exceljs";
import { requirePermission } from "@/lib/auth/erpActor";
import {
  groupRegisterEmployees,
  REGISTER_SOURCE_LABELS,
  type RegisterData,
  type RegisterSourceView,
} from "@/components/hrm/RegisterSheet";

/**
 * GET /api/hrm/attendance-sheet/export?kind=register|range|daily&…
 *
 * Excel (.xlsx) downloads for the HRM attendance reports. Every export
 * is generated from the SAME payload the screens render: this route
 * calls the attendance-sheet JSON API (forwarding the caller's session)
 * and shapes that JSON into a workbook — there is no second attendance
 * computation to drift from the screen.
 *
 *   kind=register  ?month=YYYY-MM&source=&department=&search=
 *                  sheet-per-department monthly register (header band,
 *                  per-employee summary row + 6-row day grid, Approved BY
 *                  footer), landscape fit-to-width page setup.
 *   kind=range     ?from&to&source=&department=
 *                  the range report, same rows as the CSV export.
 *   kind=daily     ?date&department=&search=
 *                  the daily sheet, same columns as the CSV export.
 */

const SOURCE_LABELS = REGISTER_SOURCE_LABELS;

function sourceLabel(source: string): string {
  return SOURCE_LABELS[source as RegisterSourceView] || SOURCE_LABELS.combined;
}

const thinBorder: Partial<ExcelJS.Border> = {
  style: "thin",
  color: { argb: "FFA1A1AA" },
};
const allBorders: Partial<ExcelJS.Borders> = {
  top: thinBorder,
  left: thinBorder,
  bottom: thinBorder,
  right: thinBorder,
};
const headerFill: ExcelJS.Fill = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FFF4F4F5" },
};
const bandFill: ExcelJS.Fill = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FFE4E4E7" },
};

function styleCell(
  cell: ExcelJS.Cell,
  opts: { bold?: boolean; size?: number; align?: "left" | "center" | "right"; fill?: ExcelJS.Fill; wrap?: boolean } = {}
) {
  cell.font = { name: "Calibri", size: opts.size ?? 10, bold: !!opts.bold };
  cell.alignment = {
    horizontal: opts.align ?? "center",
    vertical: "middle",
    wrapText: !!opts.wrap,
  };
  cell.border = allBorders;
  if (opts.fill) cell.fill = opts.fill;
}

function fitLandscape(ws: ExcelJS.Worksheet, paperSize: number) {
  ws.pageSetup = {
    orientation: "landscape",
    paperSize,
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    margins: {
      left: 0.25, right: 0.25, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2,
    },
  };
}

function safeSheetName(raw: string, used: Set<string>): string {
  let name = (raw || "Department").replace(/[\\/*?:[\]]/g, "-").trim().slice(0, 31) || "Department";
  if (used.has(name)) {
    let i = 2;
    while (used.has(`${name.slice(0, 28)} ${i}`)) i++;
    name = `${name.slice(0, 28)} ${i}`;
  }
  used.add(name);
  return name;
}

async function fetchSheetJson(req: NextRequest, params: Record<string, string>): Promise<any> {
  const qs = new URLSearchParams(params).toString();
  const path = `/api/hrm/attendance-sheet?${qs}`;
  // Forward the branch selection too (cookie carries wms_branch; the
  // header wins in resolveBranchScope) so the export is scoped exactly
  // like the sheet the user is looking at.
  const headers: Record<string, string> = {
    cookie: req.headers.get("cookie") || "",
  };
  const branchHeader = req.headers.get("x-branch-id");
  if (branchHeader) headers["x-branch-id"] = branchHeader;
  // The request origin first; the app's own loopback port as fallback —
  // inside the PM2/Next runtime the public-origin self-call can fail at
  // the network layer ("fetch failed") even though the same URL answers
  // fine from outside, so the export must not depend on that one path.
  const bases = [new URL(req.url).origin, "http://127.0.0.1:3000"];
  let lastErr: any = null;
  for (const base of bases) {
    try {
      const res = await fetch(`${base}${path}`, { headers, cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(json?.error || `Attendance sheet request failed (${res.status})`);
      }
      return json;
    } catch (err: any) {
      lastErr = err;
    }
  }
  const cause = lastErr?.cause
    ? ` [cause: ${lastErr.cause.code || lastErr.cause.message || String(lastErr.cause)}]`
    : "";
  throw new Error(
    `${lastErr?.message || "fetch failed"}${cause} (bases tried: ${bases.join(", ")})`
  );
}

function xlsxResponse(wb: ExcelJS.Workbook, filename: string) {
  return wb.xlsx.writeBuffer().then((buf) => {
    const body = new Uint8Array(buf as unknown as ArrayBuffer);
    return new NextResponse(body, {
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  });
}

const SUMMARY_HEADERS = [
  "EmpCode", "Name", "Present", "HL", "WO", "Absent", "Leave", "PaidDays",
  "Early Going", "LateHrs.", "WorkHrs", "OvTim",
];
const GRID_ROW_LABELS = [
  "Arrived Time", "Dept.Time", "Working Hrs.", "O.Times Hrs.", "Status", "Shift",
] as const;
const GRID_ROW_KEYS = ["arrived", "dept", "workingHrs", "otHrs", "status", "shift"] as const;

async function buildRegisterWorkbook(
  data: RegisterData,
  departmentFilter: string,
  search: string
): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Workman Services ERP";
  const groups = groupRegisterEmployees(data.employees, departmentFilter, search);
  const usedNames = new Set<string>();

  if (groups.length === 0) {
    const ws = wb.addWorksheet("Register");
    ws.getCell("A1").value = "No employees match the filters.";
  }

  for (const group of groups) {
    const ws = wb.addWorksheet(safeSheetName(group.department, usedNames));
    fitLandscape(ws, 8); // A3 — the register is 32 columns wide
    ws.getColumn(1).width = 17;
    for (let c = 2; c <= 32; c++) ws.getColumn(c).width = 6;

    let row = 1;
    // Branch + source lines
    ws.mergeCells(row, 1, row, 32);
    const branchCell = ws.getCell(row, 1);
    branchCell.value = `Branch : ${data.branchLabel}`;
    branchCell.font = { name: "Calibri", size: 12, bold: true, color: { argb: "FF1D4ED8" } };
    row++;
    ws.mergeCells(row, 1, row, 32);
    const srcCell = ws.getCell(row, 1);
    srcCell.value = `Source : ${sourceLabel(data.source || "combined")}`;
    srcCell.font = { name: "Calibri", size: 10, color: { argb: "FF71717A" } };
    row++;
    // Header band: Dept / Desig / Attendance Month Of
    const band: Array<[number, number, string]> = [
      [1, 12, `Dept:-${group.department}`],
      [13, 22, `Desig : ${group.desigLabel}`],
      [23, 32, `Attendance Month Of:-${data.monthLabel}`],
    ];
    for (const [from, to, text] of band) {
      ws.mergeCells(row, from, row, to);
      const cell = ws.getCell(row, from);
      cell.value = text;
      styleCell(cell, { bold: true, align: "left", fill: bandFill });
      for (let c = from + 1; c <= to; c++) styleCell(ws.getCell(row, c), { fill: bandFill });
    }
    row++;

    for (const entry of group.employees) {
      // Summary header row — Name spans columns B..G so it stays readable.
      const headerCols: Array<{ from: number; to: number; label: string }> = [
        { from: 1, to: 1, label: SUMMARY_HEADERS[0] },
        { from: 2, to: 7, label: SUMMARY_HEADERS[1] },
        ...SUMMARY_HEADERS.slice(2).map((label, i) => ({ from: 8 + i, to: 8 + i, label })),
      ];
      for (const hc of headerCols) {
        if (hc.to > hc.from) ws.mergeCells(row, hc.from, row, hc.to);
        const cell = ws.getCell(row, hc.from);
        cell.value = hc.label;
        styleCell(cell, { bold: true, fill: headerFill, wrap: true, align: hc.from === 2 ? "left" : "center" });
        for (let c = hc.from + 1; c <= hc.to; c++) styleCell(ws.getCell(row, c), { fill: headerFill });
      }
      row++;
      // Summary values row
      const s = entry.summary;
      const values: Array<{ from: number; to: number; value: ExcelJS.CellValue; align: "left" | "center" }> = [
        { from: 1, to: 1, value: entry.employee.empCode ?? "", align: "center" },
        { from: 2, to: 7, value: entry.employee.name, align: "left" },
        { from: 8, to: 8, value: s.present, align: "center" },
        { from: 9, to: 9, value: s.hl, align: "center" },
        { from: 10, to: 10, value: s.wo, align: "center" },
        { from: 11, to: 11, value: s.absent, align: "center" },
        { from: 12, to: 12, value: s.leave, align: "center" },
        { from: 13, to: 13, value: s.paidDays, align: "center" },
        { from: 14, to: 14, value: s.earlyGoing ?? "", align: "center" },
        { from: 15, to: 15, value: s.lateHrs ?? "", align: "center" },
        { from: 16, to: 16, value: s.workHrs, align: "center" },
        { from: 17, to: 17, value: s.ovTim, align: "center" },
      ];
      for (const v of values) {
        if (v.to > v.from) ws.mergeCells(row, v.from, row, v.to);
        const cell = ws.getCell(row, v.from);
        cell.value = v.value;
        styleCell(cell, { align: v.align, bold: v.from === 2 });
        for (let c = v.from + 1; c <= v.to; c++) styleCell(ws.getCell(row, c), {});
      }
      row++;
      // Day-grid header row (day numerals)
      styleCell(ws.getCell(row, 1), { fill: headerFill });
      entry.days.forEach((d, i) => {
        const cell = ws.getCell(row, 2 + i);
        cell.value = d.date ? d.day : "";
        styleCell(cell, { bold: true, fill: headerFill });
      });
      row++;
      // Six metric rows
      GRID_ROW_KEYS.forEach((key, ri) => {
        const labelCell = ws.getCell(row, 1);
        labelCell.value = GRID_ROW_LABELS[ri];
        styleCell(labelCell, { bold: true, align: "left" });
        entry.days.forEach((d, i) => {
          const cell = ws.getCell(row, 2 + i);
          cell.value = d[key];
          styleCell(cell, { size: 9 });
        });
        row++;
      });
      row++; // blank separator between employees
    }

    // Footer: page number + Approved BY signature line
    const pageCell = ws.getCell(row, 1);
    pageCell.value = "Page No 1 of 1";
    pageCell.font = { name: "Calibri", size: 10 };
    ws.mergeCells(row, 20, row, 32);
    const apprCell = ws.getCell(row, 20);
    apprCell.value = "Approved BY : ____________________";
    apprCell.font = { name: "Calibri", size: 10 };
    apprCell.alignment = { horizontal: "right" };
  }

  return wb;
}

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.attendance");
    if (gate.error) return gate.error;

    const { searchParams } = new URL(req.url);
    const kind = searchParams.get("kind") || "register";
    const source = searchParams.get("source") || "combined";

    if (kind === "register") {
      const month = searchParams.get("month") || "";
      if (!/^\d{4}-\d{2}$/.test(month)) {
        return NextResponse.json({ error: "month=YYYY-MM is required" }, { status: 400 });
      }
      const data = (await fetchSheetJson(req, { month, source })) as RegisterData;
      const wb = await buildRegisterWorkbook(
        data,
        searchParams.get("department") || "all",
        searchParams.get("search") || ""
      );
      return xlsxResponse(wb, `Workman_Attendance_Register_${month}_${source}.xlsx`);
    }

    if (kind === "range") {
      const from = searchParams.get("from") || "";
      const to = searchParams.get("to") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        return NextResponse.json({ error: "from=YYYY-MM-DD and to=YYYY-MM-DD are required" }, { status: 400 });
      }
      const params: Record<string, string> = { from, to, source };
      const department = searchParams.get("department");
      if (department && department !== "all") params.department = department;
      const data = await fetchSheetJson(req, params);

      const wb = new ExcelJS.Workbook();
      wb.creator = "Workman Services ERP";
      const ws = wb.addWorksheet("Attendance Report");
      fitLandscape(ws, 9); // A4
      const widths = [12, 26, 18, 18, 10, 10, 10, 12, 8, 14];
      widths.forEach((w, i) => (ws.getColumn(i + 1).width = w));

      let row = 1;
      ws.mergeCells(row, 1, row, 10);
      const title = ws.getCell(row, 1);
      title.value = "Workman Services — Attendance Report";
      title.font = { name: "Calibri", size: 12, bold: true };
      row++;
      ws.mergeCells(row, 1, row, 10);
      ws.getCell(row, 1).value = `Range : ${from} → ${to}   ·   Source : ${sourceLabel(source)}`;
      row++;
      const headers = ["Date", "Employee Name", "Department", "Designation", "Status", "First In", "Last Out", "Hours Logged", "Punches", "Source"];
      headers.forEach((h, i) => {
        const cell = ws.getCell(row, i + 1);
        cell.value = h;
        styleCell(cell, { bold: true, fill: headerFill, align: "left" });
      });
      row++;
      for (const entry of data.employees || []) {
        const emp = entry.employee;
        for (const d of entry.days || []) {
          const vals: ExcelJS.CellValue[] = [
            d.date,
            emp.name,
            emp.department,
            emp.designation,
            d.present ? "Present" : "Absent",
            d.firstInTime || "—",
            d.lastOutTime || "—",
            d.hoursWorkedFormatted,
            d.punchesCount,
            (d.sources || []).join("+"),
          ];
          vals.forEach((v, i) => {
            const cell = ws.getCell(row, i + 1);
            cell.value = v;
            styleCell(cell, { align: "left" });
          });
          row++;
        }
        const totalVals: ExcelJS.CellValue[] = [
          `TOTAL ${from}..${to}`,
          emp.name,
          emp.department,
          emp.designation,
          `${entry.daysPresent} day(s) present`,
          "", "", "", "", "",
        ];
        totalVals.forEach((v, i) => {
          const cell = ws.getCell(row, i + 1);
          cell.value = v;
          styleCell(cell, { bold: true, fill: headerFill, align: "left" });
        });
        row++;
      }
      return xlsxResponse(wb, `Workman_Attendance_Report_${from}_to_${to}_${source}.xlsx`);
    }

    if (kind === "daily") {
      const date = searchParams.get("date") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return NextResponse.json({ error: "date=YYYY-MM-DD is required" }, { status: 400 });
      }
      const params: Record<string, string> = { date };
      const department = searchParams.get("department");
      if (department && department !== "all") params.department = department;
      const search = searchParams.get("search");
      if (search) params.search = search;
      const data = await fetchSheetJson(req, params);

      const wb = new ExcelJS.Workbook();
      wb.creator = "Workman Services ERP";
      const ws = wb.addWorksheet("Attendance Sheet");
      fitLandscape(ws, 9); // A4
      const headers = [
        "Employee ID", "Employee Name", "Department", "Designation", "Role", "Phone",
        "Date", "Duty Status", "First Check-In", "Check-In Site", "Last Check-Out",
        "Check-Out Site", "Hours Logged", "Total Punches", "Flagged",
      ];
      const widths = [36, 24, 16, 16, 12, 14, 12, 16, 12, 20, 12, 20, 11, 11, 9];
      widths.forEach((w, i) => (ws.getColumn(i + 1).width = w));

      let row = 1;
      ws.mergeCells(row, 1, row, headers.length);
      const title = ws.getCell(row, 1);
      title.value = "Workman Services — Daily Attendance Sheet";
      title.font = { name: "Calibri", size: 12, bold: true };
      row++;
      ws.mergeCells(row, 1, row, headers.length);
      ws.getCell(row, 1).value = `Date : ${date}   ·   Source : ${sourceLabel("combined")}`;
      row++;
      headers.forEach((h, i) => {
        const cell = ws.getCell(row, i + 1);
        cell.value = h;
        styleCell(cell, { bold: true, fill: headerFill, align: "left" });
      });
      row++;
      for (const r of data.records || []) {
        const vals: ExcelJS.CellValue[] = [
          r.employee.id,
          r.employee.name,
          r.employee.department,
          r.employee.designation,
          r.employee.role,
          r.employee.phone,
          date,
          r.dutyStatus,
          r.firstCheckIn ? r.firstCheckIn.timeStr : "N/A",
          r.firstCheckIn ? r.firstCheckIn.zoneName : "N/A",
          r.lastCheckOut ? r.lastCheckOut.timeStr : "N/A",
          r.lastCheckOut ? r.lastCheckOut.zoneName : "N/A",
          r.hoursWorkedFormatted,
          r.punchesCount,
          r.hasFlag ? "YES" : "NO",
        ];
        vals.forEach((v, i) => {
          const cell = ws.getCell(row, i + 1);
          cell.value = v;
          styleCell(cell, { align: "left" });
        });
        row++;
      }
      return xlsxResponse(wb, `Workman_Attendance_Sheet_${date}.xlsx`);
    }

    return NextResponse.json({ error: `Unknown export kind '${kind}'` }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
