"use client";

import React, { useState, useMemo, useEffect } from "react";
import SideDrawer from "@/components/ui/SideDrawer";
import EmployeeAttendanceRecordDrawer from "@/components/hrm/EmployeeAttendanceRecordDrawer";
import { parsePeriodLabel } from "@/lib/payrollAttendance";
import StatusBadge from "@/components/ui/StatusBadge";
import { formatCurrency, formatDateTime } from "@/lib/utils";
import { notify } from "@/lib/notify";
import { useRole } from "@/contexts/RoleContext";
import {
  DollarSign,
  Users,
  Calendar,
  CheckCircle2,
  Clock,
  Search,
  FileText,
  CreditCard,
  ShieldCheck,
  Trash2,
  Play,
  Printer,
  ChevronRight,
  TrendingDown,
  Building2,
  AlertCircle,
  Pencil,
  Lock,
  Loader2,
  X,
} from "lucide-react";

interface PayrollRunDetailDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  run: any;
  onApprove: (runId: string) => void;
  onDisburse: (runId: string) => void;
  onDeleteDraft: (runId: string) => void;
  onViewPayslip: (payslip: any, run: any) => void;
  /** Called with the refreshed run after a Draft line edit. */
  onRunUpdated?: (run: any) => void;
}

export default function PayrollRunDetailDrawer({
  isOpen,
  onClose,
  run,
  onApprove,
  onDisburse,
  onDeleteDraft,
  onViewPayslip,
  onRunUpdated,
}: PayrollRunDetailDrawerProps) {
  const { hasPermission } = useRole();
  const [searchTerm, setSearchTerm] = useState("");
  const [selectedDeptFilter, setSelectedDeptFilter] = useState("all");
  const [editingSlip, setEditingSlip] = useState<any>(null);
  const [editForm, setEditForm] = useState<Record<string, string>>({});
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [recordEmployeeId, setRecordEmployeeId] = useState<string | null>(null);

  const canEditLines = run?.status === "Draft" && hasPermission("hrm.payroll");
  // Attendance-record month for this cycle: stored periodStart wins,
  // legacy free-text label ("November 2026") parses as fallback.
  const runMonth: string | null = (() => {
    if (run?.periodStart) return String(run.periodStart).slice(0, 7);
    const parsed = run?.period ? parsePeriodLabel(run.period) : null;
    return parsed
      ? `${parsed.year}-${String(parsed.month + 1).padStart(2, "0")}`
      : null;
  })();

  // Escape closes the edit-slip modal only (capture + stopPropagation so
  // the surrounding SideDrawer's Escape handler doesn't close both).
  useEffect(() => {
    if (!editingSlip) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setEditingSlip(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [editingSlip]);

  const openEdit = (slip: any) => {
    setEditingSlip(slip);
    setEditForm({
      grossSalary: String(slip.grossSalary ?? 0),
      absentDeduction: String(slip.absentDeduction ?? 0),
      leaveDeduction: String(slip.leaveDeduction ?? 0),
      advanceDeduction: String(slip.advanceDeduction ?? 0),
      fineDeduction: String(slip.fineDeduction ?? 0),
      taxDeduction: String(slip.taxDeduction ?? 0),
      eobiDeduction: String(slip.eobiDeduction ?? 0),
      expenseAdjustment: String(slip.expenseAdjustment ?? 0),
      note: slip.note || "",
    });
  };

  const editNet = (() => {
    const n = (k: string) => Number(editForm[k]) || 0;
    return (
      n("grossSalary") -
      n("absentDeduction") -
      n("leaveDeduction") -
      n("advanceDeduction") -
      n("fineDeduction") -
      n("taxDeduction") -
      n("eobiDeduction") +
      n("expenseAdjustment")
    );
  })();

  const saveEdit = async () => {
    if (!editingSlip) return;
    setIsSavingEdit(true);
    try {
      const num = (k: string) => Number(editForm[k]) || 0;
      const res = await fetch("/api/hrm/payroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_payslip",
          payslipId: editingSlip.id,
          grossSalary: num("grossSalary"),
          absentDeduction: num("absentDeduction"),
          leaveDeduction: num("leaveDeduction"),
          advanceDeduction: num("advanceDeduction"),
          fineDeduction: num("fineDeduction"),
          taxDeduction: num("taxDeduction"),
          eobiDeduction: num("eobiDeduction"),
          expenseAdjustment: num("expenseAdjustment"),
          note: editForm.note || "",
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not save the slip edit.");
      notify.success("Payslip updated — run totals recalculated.");
      setEditingSlip(null);
      onRunUpdated?.(data);
    } catch (err: any) {
      notify.error(err.message || "Could not save the slip edit.");
    } finally {
      setIsSavingEdit(false);
    }
  };

  const payslips: any[] = run?.payslips || [];

  // Unique departments in this run
  const departments = useMemo(() => {
    const set = new Set<string>();
    payslips.forEach((p) => {
      if (p.employee?.department) set.add(p.employee.department);
    });
    return Array.from(set);
  }, [payslips]);

  // Filtered payslips
  const filteredPayslips = useMemo(() => {
    const q = searchTerm.toLowerCase().trim();
    return payslips.filter((p) => {
      const emp = p.employee || {};
      const matchesSearch =
        !q ||
        emp.name?.toLowerCase().includes(q) ||
        emp.role?.toLowerCase().includes(q) ||
        emp.designation?.toLowerCase().includes(q) ||
        emp.department?.toLowerCase().includes(q);

      const matchesDept = selectedDeptFilter === "all" || emp.department === selectedDeptFilter;
      return matchesSearch && matchesDept;
    });
  }, [payslips, searchTerm, selectedDeptFilter]);

  if (!run) return null;

  return (
    <>
    <SideDrawer
      isOpen={isOpen}
      onClose={onClose}
      title={`${run.period} — Detailed Payroll Breakdown`}
      subtitle={`Comprehensive compensation register, employee attendance verification, deductions, and WPS disbursement records`}
      width="max-w-4xl"
    >
      <div className="space-y-6 text-xs text-[#18181B]">
        {/* Status & Audit Header Banner */}
        <div className="bg-[#F9FAFB] p-4 rounded-xl border border-[#EDEDED] flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="font-extrabold text-sm text-[#18181B]">{run.period} Cycle</span>
              <StatusBadge status={run.status} />
            </div>
            <p className="text-[11px] text-[#71717A]">
              {run.status === "Draft"
                ? "Draft cycle — pending executive review and HR approval."
                : run.status === "Approved"
                ? `Approved by ${run.approvedBy || "Admin"}${run.approvedAt ? ` on ${formatDateTime(run.approvedAt)}` : ""}. Ready for WPS payment.`
                : `Disbursed and posted to General Ledger.`}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {run.status === "Draft" && hasPermission("hrm.payroll") && (
              <>
                <button
                  onClick={() => onDeleteDraft(run.id)}
                  className="px-3 py-1.5 rounded-lg border border-rose-200 text-rose-700 hover:bg-rose-50 text-xs font-semibold inline-flex items-center gap-1.5 transition"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Discard Draft
                </button>
                <button
                  onClick={() => onApprove(run.id)}
                  className="px-3.5 py-1.5 rounded-lg bg-[#18181B] hover:bg-black text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs"
                >
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                  Approve Payroll
                </button>
              </>
            )}

            {run.status === "Approved" && hasPermission("hrm.payroll_disburse") && (
              <button
                onClick={() => onDisburse(run.id)}
                className="px-4 py-2 rounded-xl bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs"
              >
                <CreditCard className="w-3.5 h-3.5" />
                Disburse via WPS
              </button>
            )}

            {run.status === "Paid" && (
              <span className="px-3 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-bold inline-flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                Disbursed & Posted to GL
              </span>
            )}
          </div>
        </div>

        {run.status !== "Draft" && (
          <div className="flex items-center gap-2 text-[11px] text-[#71717A] bg-zinc-50 border border-[#EDEDED] rounded-xl px-3 py-2">
            <Lock className="w-3.5 h-3.5" />
            This payroll is {run.status} — slips are locked because the ledger accrual
            is already posted. Corrections go in the next cycle.
          </div>
        )}

        {/* Financial Summary Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-2xs space-y-1">
            <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">Gross Salaries</span>
            <p className="text-base font-bold text-[#18181B] font-mono">{formatCurrency(run.totalGross)}</p>
            <span className="text-[10px] text-[#71717A]">{payslips.length} employees included</span>
          </div>

          <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-2xs space-y-1">
            <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">Total Deductions</span>
            <p className="text-base font-bold text-rose-600 font-mono">-{formatCurrency(run.totalDeductions)}</p>
            <span className="text-[10px] text-[#71717A]">Absent, advance, fine, tax &amp; EOBI</span>
          </div>

          <div className="bg-emerald-50 p-3.5 rounded-xl border border-emerald-200 shadow-2xs space-y-1">
            <span className="text-[10px] uppercase font-bold text-emerald-800 tracking-wider">Net Bank Payout</span>
            <p className="text-base font-bold text-[#0D7A5F] font-mono">{formatCurrency(run.totalNet)}</p>
            <span className="text-[10px] text-emerald-700">WPS disbursement total</span>
          </div>

          <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-2xs space-y-1">
            <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">Staff Count</span>
            <p className="text-base font-bold text-[#18181B] font-mono">{payslips.length}</p>
            <span className="text-[10px] text-[#71717A]">100% active staff</span>
          </div>
        </div>

        {/* Filter and Search Bar */}
        <div className="flex items-center justify-between gap-3 flex-wrap bg-[#F9FAFB] p-2.5 rounded-xl border border-[#EDEDED]">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                placeholder="Search staff by name or role..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="h-8 pl-8 pr-2.5 bg-white border border-[#E4E4E7] rounded-lg text-xs placeholder:text-[#71717A] text-[#18181B] focus:outline-hidden w-52"
              />
            </div>

            {departments.length > 0 && (
              <select
                value={selectedDeptFilter}
                onChange={(e) => setSelectedDeptFilter(e.target.value)}
                className="h-8 px-2.5 bg-white border border-[#E4E4E7] rounded-lg text-xs font-semibold text-[#18181B] focus:outline-hidden"
              >
                <option value="all">All Departments</option>
                {departments.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            )}
          </div>

          <span className="text-[11px] text-[#71717A] font-semibold">
            Showing {filteredPayslips.length} of {payslips.length} staff records
          </span>
        </div>

        {/* Itemized Employee Table */}
        <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-2xs overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#F4F4F5] text-[#71717A] border-b border-[#E4E4E7]">
                <tr>
                  <th className="p-3 font-semibold">Employee</th>
                  <th className="p-3 font-semibold">Attendance & Duty</th>
                  <th className="p-3 font-semibold">Gross Salary</th>
                  <th className="p-3 font-semibold">Deductions</th>
                  <th className="p-3 font-semibold">Expense Offsets</th>
                  <th className="p-3 font-semibold">Net Payout</th>
                  <th className="p-3 font-semibold text-right">Payslip</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7]">
                {filteredPayslips.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="p-8 text-center text-[#71717A]">
                      No employee payslip records found matching the filter.
                    </td>
                  </tr>
                ) : (
                  filteredPayslips.map((slip) => {
                    const emp = slip.employee || {};
                    // Attendance snapshot frozen at draft generation. Null on
                    // pre-snapshot runs — render "—", never a fake 0.
                    const hasSnapshot = slip.presentDays !== null && slip.presentDays !== undefined;

                    return (
                      <tr key={slip.id} className="hover:bg-[#F9FAFB] transition">
                        <td className="p-3">
                          <p className="font-bold text-[#18181B]">{emp.name}</p>
                          <p className="text-[10px] text-[#71717A]">
                            {emp.designation || emp.role || "Staff"} · {emp.department || "Operations"}
                          </p>
                        </td>

                        <td className="p-3">
                          {hasSnapshot ? (
                            <div className="space-y-0.5">
                              <span className="inline-flex items-center gap-1 font-mono font-semibold text-[#18181B] bg-zinc-100 px-2 py-0.5 rounded text-[11px]">
                                <Clock className="w-3 h-3 text-[#71717A]" />
                                {slip.presentDays} present · {slip.absentDays} absent
                                {slip.leaveDays > 0 ? ` · ${slip.leaveDays} leave` : ""}
                              </span>
                              <p className="text-[10px] text-[#71717A]">{slip.punchCount} punches in period</p>
                            </div>
                          ) : (
                            <span className="text-[#71717A]" title="Generated before attendance snapshots existed">—</span>
                          )}
                        </td>

                        <td className="p-3 font-mono font-semibold">{formatCurrency(slip.grossSalary)}</td>

                        <td className="p-3 font-mono">
                          {(() => {
                            const parts: Array<[string, number]> = [
                              ["Absent", Number(slip.absentDeduction || 0)],
                              ["Unpaid leave", Number(slip.leaveDeduction || 0)],
                              ["Advance", Number(slip.advanceDeduction || 0)],
                              ["Fine", Number(slip.fineDeduction || 0)],
                              ["Tax", Number(slip.taxDeduction || 0)],
                              ["EOBI", Number(slip.eobiDeduction || 0)],
                            ];
                            const ded = parts.reduce((a, [, v]) => a + v, 0);
                            return ded > 0 ? (
                              <span
                                className="text-rose-600 font-semibold"
                                title={parts
                                  .filter(([, v]) => v > 0)
                                  .map(([k, v]) => `${k} ${formatCurrency(v)}`)
                                  .join(" | ")}
                              >
                                -{formatCurrency(ded)}
                              </span>
                            ) : (
                              <span className="text-zinc-400">PKR 0</span>
                            );
                          })()}
                        </td>

                        <td className="p-3 font-mono">
                          {slip.expenseAdjustment > 0 ? (
                            <span className="text-emerald-700 font-semibold">
                              +{formatCurrency(slip.expenseAdjustment)}
                            </span>
                          ) : (
                            <span className="text-zinc-400">PKR 0</span>
                          )}
                        </td>

                        <td className="p-3 font-mono font-bold text-[#0D7A5F]">
                          {formatCurrency(slip.netSalary)}
                        </td>

                        <td className="p-3 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                          {canEditLines && (
                            <button
                              onClick={() => openEdit(slip)}
                              className="px-2.5 py-1 bg-white hover:bg-[#F4F4F5] border border-[#E4E4E7] text-[#18181B] rounded-lg text-xs font-semibold inline-flex items-center gap-1 transition shadow-2xs hover:border-[#0D7A5F]"
                              title="Edit this Draft slip"
                            >
                              <Pencil className="w-3 h-3 text-[#0D7A5F]" />
                              Edit
                            </button>
                          )}
                          <button
                            onClick={() => setRecordEmployeeId(slip.employeeId)}
                            className="px-2.5 py-1 bg-white hover:bg-[#F4F4F5] border border-[#E4E4E7] text-[#18181B] rounded-lg text-xs font-semibold inline-flex items-center gap-1 transition shadow-2xs hover:border-[#0D7A5F]"
                            title="View day-by-day attendance record for this period"
                          >
                            <Calendar className="w-3 h-3 text-[#0D7A5F]" />
                            Record
                          </button>
                          <button
                            onClick={() => onViewPayslip(slip, run)}
                            className="px-2.5 py-1 bg-white hover:bg-[#F4F4F5] border border-[#E4E4E7] text-[#18181B] rounded-lg text-xs font-semibold inline-flex items-center gap-1 transition shadow-2xs hover:border-[#0D7A5F]"
                          >
                            <FileText className="w-3 h-3 text-[#0D7A5F]" />
                            View Slip
                          </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>


        {/* Draft slip edit modal */}
        {editingSlip && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
            role="dialog"
            aria-modal="true"
            aria-label="Edit salary slip"
            onClick={(e) => {
              if (e.target === e.currentTarget) setEditingSlip(null);
            }}
          >
            <div className="bg-white rounded-2xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-5 shadow-2xl border border-[#EDEDED] space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-extrabold text-[#18181B]">
                    Edit slip — {editingSlip.employee?.name}
                  </h3>
                  <p className="text-[11px] text-[#71717A] mt-0.5">
                    Draft only. Net and run totals recalculate on save. Advance/fine
                    recovery at payment never exceeds what exists.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setEditingSlip(null)}
                  aria-label="Close edit slip"
                  title="Close"
                  className="w-8 h-8 shrink-0 rounded-lg bg-zinc-100 text-zinc-700 hover:text-zinc-900 hover:bg-zinc-200 flex items-center justify-center transition"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <div className="grid grid-cols-2 gap-3">
                {(
                  [
                    ["grossSalary", "Gross salary"],
                    ["absentDeduction", `Absent deduction (${editingSlip.absentDays ?? "—"} days)`],
                    ["leaveDeduction", `Unpaid leave deduction (${editingSlip.leaveDays ?? "—"} days)`],
                    ["advanceDeduction", "Advance recovery"],
                    ["fineDeduction", "Fine deduction"],
                    ["taxDeduction", "Income tax (Sec 149)"],
                    ["eobiDeduction", "EOBI (employee)"],
                    ["expenseAdjustment", "Expense offset (+)"],
                  ] as Array<[string, string]>
                ).map(([key, label]) => (
                  <div key={key} className="space-y-1">
                    <label className="text-[10px] font-bold uppercase tracking-wide text-[#71717A] block">
                      {label}
                    </label>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      value={editForm[key] ?? "0"}
                      onChange={(e) => setEditForm((f) => ({ ...f, [key]: e.target.value }))}
                      className="w-full h-9 px-3 bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-xs font-mono focus:bg-white focus:border-[#0D7A5F] focus:outline-none"
                    />
                  </div>
                ))}
              </div>
              {(Number(editForm.advanceDeduction) > Number(editingSlip.outstandingAdvance ?? Infinity) ||
                Number(editForm.fineDeduction) > Number(editingSlip.activeFinesTotal ?? Infinity)) && (
                <div className="p-2.5 bg-amber-50 border border-amber-200 text-amber-900 rounded-lg text-[11px]">
                  {Number(editForm.advanceDeduction) > Number(editingSlip.outstandingAdvance ?? Infinity) &&
                    `Advance recovery exceeds outstanding advances (${formatCurrency(editingSlip.outstandingAdvance || 0)}). `}
                  {Number(editForm.fineDeduction) > Number(editingSlip.activeFinesTotal ?? Infinity) &&
                    `Fine deduction exceeds active fines (${formatCurrency(editingSlip.activeFinesTotal || 0)}). `}
                  Only what exists will be marked recovered/applied at payment.
                </div>
              )}
              <div className="space-y-1">
                <label className="text-[10px] font-bold uppercase tracking-wide text-[#71717A] block">
                  Note on slip (optional)
                </label>
                <input
                  type="text"
                  value={editForm.note || ""}
                  onChange={(e) => setEditForm((f) => ({ ...f, note: e.target.value }))}
                  placeholder="e.g. Salary adjusted for overtime"
                  className="w-full h-9 px-3 bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-xs focus:bg-white focus:border-[#0D7A5F] focus:outline-none"
                />
              </div>
              <div className="flex items-center justify-between border-t border-[#EDEDED] pt-3">
                <span className={`font-mono font-bold ${editNet < 0 ? "text-rose-600" : "text-[#0D7A5F]"}`}>
                  Net: {formatCurrency(editNet)}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setEditingSlip(null)}
                    className="px-4 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={saveEdit}
                    disabled={isSavingEdit || editNet < 0}
                    className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-zinc-300 text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition"
                  >
                    {isSavingEdit ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                    Save slip
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Footer info & close */}
        <div className="flex items-center justify-between pt-3 border-t border-[#EDEDED]">
          <span className="text-[11px] text-[#71717A]">
            Direct deposit files conform with standard WPS payroll file structures.
          </span>
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-[#18181B] text-xs font-semibold transition"
          >
            Close
          </button>
        </div>
      </div>
    </SideDrawer>
    <EmployeeAttendanceRecordDrawer
      isOpen={recordEmployeeId !== null}
      onClose={() => setRecordEmployeeId(null)}
      initialEmployeeId={recordEmployeeId}
      initialMonth={runMonth}
    />
    </>
  );
}
