"use client";

import React, { useEffect, useState } from "react";
import { formatCurrency } from "@/lib/utils";
import { formatPktDate } from "@/lib/pktTime";
import { printDocument } from "@/lib/printUtils";
import {
  computeAbsentDeductions,
  describeAbsentWorking,
  normalizePayrollSettings,
} from "@/lib/payrollSettings";
import { X, Printer, CreditCard } from "lucide-react";

interface PayslipModalProps {
  isOpen: boolean;
  onClose: () => void;
  payslip: any;
  payrollRun: any;
}

/** PKR amount in words (Pakistani lakh/crore numbering). */
export function amountInWords(amount: number): string {
  const ones = [
    "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
    "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
    "Seventeen", "Eighteen", "Nineteen",
  ];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  const two = (n: number): string =>
    n < 20 ? ones[n] : `${tens[Math.floor(n / 10)]}${n % 10 ? ` ${ones[n % 10]}` : ""}`;
  const three = (n: number): string =>
    `${n >= 100 ? `${ones[Math.floor(n / 100)]} Hundred${n % 100 ? " " : ""}` : ""}${
      n % 100 ? two(n % 100) : ""
    }`;
  const whole = Math.floor(Math.abs(amount));
  if (whole === 0) return "Zero Rupees Only";
  const crore = Math.floor(whole / 10_000_000);
  const lakh = Math.floor((whole % 10_000_000) / 100_000);
  const thousand = Math.floor((whole % 100_000) / 1_000);
  const rest = whole % 1_000;
  const parts: string[] = [];
  if (crore) parts.push(`${two(crore)} Crore`);
  if (lakh) parts.push(`${two(lakh)} Lakh`);
  if (thousand) parts.push(`${two(thousand)} Thousand`);
  if (rest) parts.push(three(rest));
  return `${parts.join(" ")} Rupees Only`;
}

/**
 * Salary slip (rebuilt 2026-12-10 — client: "slip format not okay").
 * Every figure comes from the payslip line + its frozen attendance
 * snapshot; nothing is recomputed from live punch relations. Prints via
 * the isolated printDocument frame (A4, one slip per page).
 */
export default function PayslipModal({
  isOpen,
  onClose,
  payslip,
  payrollRun,
}: PayslipModalProps) {
  const [company, setCompany] = useState<any>(null);
  // Bulk payroll payloads no longer carry CNIC/bank (Pass4-12); the
  // printed slip fetches its own single record on open.
  const [fullSlip, setFullSlip] = useState<any>(null);
  useEffect(() => {
    if (!isOpen || !payslip?.id || payslip?.employee?.cnic) { setFullSlip(null); return; }
    let cancelled = false;
    fetch(`/api/hrm/payroll?payslipId=${encodeURIComponent(payslip.id)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled && d?.payslip) setFullSlip(d.payslip); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [isOpen, payslip?.id, payslip?.employee?.cnic]);

  useEffect(() => {
    if (!isOpen) return;
    fetch("/api/company-profile", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setCompany(d?.profile || d?.company || d || null))
      .catch(() => setCompany(null));
  }, [isOpen]);

  // Escape closes (client 2026-12-10: "Screen Close Nahi Hoo Rahi" — the
  // slip was taller than the viewport and the flex-centred panel clipped
  // its own header/close button off-screen with no way out).
  useEffect(() => {
    if (!isOpen) return;
    // Capture + stopPropagation: the slip opens over the payroll detail
    // drawer, whose own Escape handler must not also fire and close both.
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen || !payslip) return null;

  const emp = (fullSlip?.employee || payslip.employee) || {};
  const gross = Number(payslip.grossSalary || 0);
  const absentDeduction = Number(payslip.absentDeduction || 0);
  const leaveDeduction = Number(payslip.leaveDeduction || 0);
  const advanceDeduction = Number(payslip.advanceDeduction || 0);
  const fineDeduction = Number(payslip.fineDeduction || 0);
  const taxDeduction = Number(payslip.taxDeduction || 0);
  const eobiDeduction = Number(payslip.eobiDeduction || 0);
  const expenseAdj = Number(payslip.expenseAdjustment || 0);
  const totalDeductions =
    absentDeduction + leaveDeduction + advanceDeduction + fineDeduction + taxDeduction + eobiDeduction;
  const net = Number(payslip.netSalary || 0);
  const hasSnapshot =
    payslip.presentDays !== null && payslip.presentDays !== undefined;

  // Absent-formula working, re-derived from the settings snapshot frozen
  // on the run (options) + this slip's attendance snapshot — so the slip
  // explains itself even after Settings change. Custom mode only; Full
  // mode's "(X days)" label already says it all.
  const absentWorkingLine = (() => {
    if (!hasSnapshot || !payrollRun?.options) return null;
    const runSettings = normalizePayrollSettings(payrollRun.options);
    if (!runSettings.absentDeductionEnabled || runSettings.absentDeductionMode !== "custom") {
      return null;
    }
    const start = payrollRun.periodStart ? new Date(payrollRun.periodStart).getTime() : NaN;
    const end = payrollRun.periodEnd ? new Date(payrollRun.periodEnd).getTime() : NaN;
    const daysInMonth =
      Number.isFinite(start) && Number.isFinite(end) && end > start
        ? Math.max(1, Math.round((end - start) / 86_400_000))
        : 30;
    const { absentDeduction: recomputed, working } = computeAbsentDeductions({
      gross,
      absentDays: payslip.absentDays || 0,
      leaveDays: payslip.leaveDays || 0,
      daysInMonth,
      settings: runSettings,
    });
    const edited = Math.abs(recomputed - absentDeduction) > 0.01;
    return `${describeAbsentWorking(working)}${edited ? " · amount edited on draft" : ""}`;
  })();

  const companyName =
    company?.tradeName?.trim() || company?.legalName?.trim() || "Workman Services";
  const companyLine = [company?.addressText?.trim(), company?.phone?.trim()]
    .filter(Boolean)
    .join(" • ");

  const deductionRow = (label: string, value: number, alwaysShow = true) => {
    if (!alwaysShow && value <= 0) return null;
    return (
      <div className="flex justify-between items-center">
        <span className="text-[#71717A]">{label}</span>
        <span className="font-mono text-rose-600 font-semibold">
          {value > 0 ? `-${formatCurrency(value)}` : "PKR 0"}
        </span>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in"
      role="dialog"
      aria-modal="true"
      aria-label="Salary slip"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* max-h + internal scroll: the panel can never exceed the
          viewport, so the header (print + close) is always on screen
          and the slip body scrolls inside it on short screens. */}
      <div className="bg-white rounded-2xl max-w-2xl w-full max-h-[90vh] flex flex-col shadow-2xl border border-[#EDEDED] text-xs text-[#18181B]">
        {/* Header Action Bar (not printed, always visible) */}
        <div className="flex items-center justify-between border-b border-[#E4E4E7] px-6 py-3 no-print shrink-0">
          <span className="text-[11px] font-bold uppercase tracking-wider text-[#71717A]">
            Salary Slip — {payrollRun?.period || ""}
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() =>
                printDocument("payslip-print-area", `Salary Slip ${emp.name || ""} ${payrollRun?.period || ""}`)
              }
              className="px-3 py-1.5 rounded-lg bg-zinc-100 hover:bg-zinc-200 text-zinc-800 text-xs font-semibold inline-flex items-center gap-1.5 transition"
            >
              <Printer className="w-3.5 h-3.5" />
              Print / Save PDF
            </button>
            <button
              onClick={onClose}
              aria-label="Close salary slip"
              title="Close"
              className="w-8 h-8 rounded-lg bg-zinc-100 text-zinc-700 hover:text-zinc-900 hover:bg-zinc-200 flex items-center justify-center transition"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Scroll region wraps (never clips) the print area: printDocument
            clones #payslip-print-area alone, so print stays the clean slip. */}
        <div className="overflow-y-auto flex-1 min-h-0">
        <div id="payslip-print-area" className="p-6 space-y-5">
          {/* Company header */}
          <div className="flex items-start justify-between border-b-2 border-[#18181B] pb-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-[#0D7A5F] flex items-center justify-center text-white font-bold text-sm">
                  {companyName.charAt(0).toUpperCase()}
                </div>
                <span className="font-extrabold text-base text-[#18181B] tracking-tight uppercase">
                  {companyName}
                </span>
              </div>
              {companyLine && <p className="text-[11px] text-[#71717A]">{companyLine}</p>}
              <p className="text-[11px] text-[#71717A]">Human Resources &amp; Payroll Department</p>
            </div>
            <div className="text-right space-y-0.5">
              <p className="text-sm font-extrabold text-[#18181B]">
                Salary Slip — {payrollRun?.period || "Current Month"}
              </p>
              <span className="inline-block px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-emerald-50 border border-emerald-200 text-emerald-800">
                {payrollRun?.status || "Generated"}
              </span>
              <p className="text-[10px] text-[#71717A] font-mono">
                Slip ID: {String(payslip.id || "").slice(0, 8)}
              </p>
            </div>
          </div>

          {/* Employee details */}
          <div className="bg-[#F9FAFB] p-4 rounded-xl border border-[#EDEDED] grid grid-cols-2 sm:grid-cols-3 gap-3 text-[11px]">
            <div>
              <span className="text-[#71717A] block text-[10px] uppercase font-bold">Employee Name</span>
              <p className="font-bold text-[#18181B] text-xs mt-0.5">{emp.name}</p>
            </div>
            <div>
              <span className="text-[#71717A] block text-[10px] uppercase font-bold">Designation</span>
              <p className="font-semibold text-[#18181B] mt-0.5">{emp.designation || emp.role || "Staff"}</p>
            </div>
            <div>
              <span className="text-[#71717A] block text-[10px] uppercase font-bold">Department</span>
              <p className="font-semibold text-[#18181B] mt-0.5">{emp.department || "Operations"}</p>
            </div>
            <div>
              <span className="text-[#71717A] block text-[10px] uppercase font-bold">CNIC</span>
              <p className="font-semibold text-[#18181B] mt-0.5 font-mono">{emp.cnic || "—"}</p>
            </div>
            <div>
              <span className="text-[#71717A] block text-[10px] uppercase font-bold">Joining Date</span>
              <p className="font-semibold text-[#18181B] mt-0.5">
                {emp.joinDate ? formatPktDate(emp.joinDate) : "—"}
              </p>
            </div>
            <div>
              <span className="text-[#71717A] block text-[10px] uppercase font-bold">Payment Mode</span>
              <p className="font-semibold text-emerald-800 mt-0.5 flex items-center gap-1">
                <CreditCard className="w-3 h-3" />
                {emp.bankName
                  ? `${emp.bankName}${emp.bankAccountNumber ? ` · ${emp.bankAccountNumber}` : ""}`
                  : emp.bankIban
                    ? `Bank · ${emp.bankIban}`
                    : "Bank Transfer"}
              </p>
            </div>
          </div>

          {/* Attendance summary (frozen snapshot) */}
          <div className="border border-zinc-200 rounded-xl overflow-hidden">
            <div className="bg-[#F4F4F5] px-3 py-2 font-bold text-xs text-[#18181B] border-b border-[#E4E4E7]">
              Attendance Summary — {payrollRun?.period || ""}
            </div>
            {hasSnapshot ? (
              <div className="grid grid-cols-3 sm:grid-cols-6 divide-x divide-[#EDEDED] text-center">
                {(
                  [
                    ["Present", payslip.presentDays],
                    ["Absent", payslip.absentDays],
                    ["Leave", payslip.leaveDays],
                    ["Weekly Off", payslip.weeklyOffDays ?? "—"],
                    ["Paid Days", (payslip.presentDays || 0) + (payslip.leaveDays || 0) + (payslip.weeklyOffDays || 0)],
                    ["Punches", payslip.punchCount],
                  ] as Array<[string, any]>
                ).map(([label, value]) => (
                  <div key={label} className="py-2.5 px-1">
                    <p className="font-mono font-extrabold text-sm text-[#18181B]">{value}</p>
                    <p className="text-[9px] uppercase font-bold text-[#71717A] tracking-wide">{label}</p>
                  </div>
                ))}
              </div>
            ) : (
              <p className="px-3 py-2.5 text-[11px] text-[#71717A]">
                Attendance snapshot not recorded for this cycle (generated before
                attendance snapshots existed).
              </p>
            )}
          </div>

          {/* Earnings & deductions */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="border border-[#E4E4E7] rounded-xl overflow-hidden">
              <div className="bg-[#F4F4F5] p-2.5 font-bold text-xs text-[#18181B] border-b border-[#E4E4E7]">
                Earnings
              </div>
              <div className="p-3 space-y-2 text-xs">
                <div className="flex justify-between items-center">
                  <span className="text-[#71717A]">Basic / Gross Salary</span>
                  <span className="font-mono font-semibold">{formatCurrency(gross)}</span>
                </div>
                {expenseAdj > 0 && (
                  <div className="flex justify-between items-center text-emerald-800">
                    <span>Expense Reimbursement Offset</span>
                    <span className="font-mono font-semibold">+{formatCurrency(expenseAdj)}</span>
                  </div>
                )}
                <div className="border-t border-[#F4F4F5] pt-2 flex justify-between font-bold text-[#18181B]">
                  <span>Total Earnings</span>
                  <span className="font-mono">{formatCurrency(gross + expenseAdj)}</span>
                </div>
              </div>
            </div>

            <div className="border border-[#E4E4E7] rounded-xl overflow-hidden">
              <div className="bg-[#F4F4F5] p-2.5 font-bold text-xs text-[#18181B] border-b border-[#E4E4E7]">
                Deductions
              </div>
              <div className="p-3 space-y-2 text-xs">
                {deductionRow(
                  `Absent Deduction${hasSnapshot ? ` (${payslip.absentDays} days)` : ""}`,
                  absentDeduction,
                  absentDeduction > 0 || !!absentWorkingLine
                )}
                {absentWorkingLine && (
                  <p className="text-[10px] text-[#71717A] leading-snug -mt-1">
                    {absentWorkingLine}
                  </p>
                )}
                {deductionRow(
                  `Unpaid Leave Deduction${hasSnapshot ? ` (${payslip.leaveDays} days)` : ""}`,
                  leaveDeduction,
                  leaveDeduction > 0
                )}
                {deductionRow("Advance Recovery", advanceDeduction)}
                {deductionRow("Fine", fineDeduction, fineDeduction > 0)}
                {deductionRow("Income Tax Withheld (Sec 149)", taxDeduction)}
                {deductionRow("EOBI / PESSI (Employee Share)", eobiDeduction)}
                <div className="border-t border-[#F4F4F5] pt-2 flex justify-between font-bold text-rose-700">
                  <span>Total Deductions</span>
                  <span className="font-mono">-{formatCurrency(totalDeductions)}</span>
                </div>
              </div>
            </div>
          </div>

          {payslip.note && (
            <p className="text-[11px] text-[#52525B] bg-zinc-50 border border-[#EDEDED] rounded-lg px-3 py-2">
              <strong>Note:</strong> {payslip.note}
            </p>
          )}

          {/* Net pay */}
          <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl flex items-center justify-between gap-4">
            <div>
              <span className="text-[10px] uppercase font-bold text-emerald-900 tracking-wider">
                Net Payable Salary
              </span>
              <p className="text-[11px] text-emerald-800 mt-0.5 italic">{amountInWords(net)}</p>
            </div>
            <span className="text-xl font-bold font-mono text-[#0D7A5F] whitespace-nowrap">
              {formatCurrency(net)}
            </span>
          </div>

          {/* Signatures */}
          <div className="pt-8 grid grid-cols-2 gap-8 text-[11px] text-[#71717A]">
            <div className="space-y-4">
              <div className="h-10 border-b border-dashed border-zinc-300" />
              <p className="font-semibold text-center">Prepared / Authorized HR Officer</p>
            </div>
            <div className="space-y-4">
              <div className="h-10 border-b border-dashed border-zinc-300" />
              <p className="font-semibold text-center">Employee Acknowledgment</p>
            </div>
          </div>

          <p className="text-[9px] text-[#A1A1AA] text-center pt-2">
            This is a computer-generated salary slip from {companyName} ERP and does not
            require a physical signature for validity.
          </p>
        </div>
        </div>
      </div>
    </div>
  );
}
