"use client";

import React, { useState } from "react";
import SideDrawer from "@/components/ui/SideDrawer";
import SearchableSelect from "@/components/ui/SearchableSelect";
import { pktDateString } from "@/lib/pktTime";
import { Calendar, AlertCircle } from "lucide-react";
import DateField from "@/components/ui/DateField";

interface LeaveRequestDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  employees?: any[];
  leaveTypes?: any[];
  defaultEmployeeId?: string;
  onLeaveRequested?: () => void;
  /**
   * HR mode (2026-12-10): "Add Leave for Employee" — HR records leave
   * directly, Approved by default (balance deducted), instead of the
   * employee applying and waiting for approval.
   */
  hrMode?: boolean;
}

export default function LeaveRequestDrawer({
  isOpen,
  onClose,
  employees = [],
  leaveTypes = [],
  defaultEmployeeId,
  onLeaveRequested,
  hrMode = false,
}: LeaveRequestDrawerProps) {
  const [employeeId, setEmployeeId] = useState(defaultEmployeeId || (employees[0]?.id || ""));
  const [leaveTypeId, setLeaveTypeId] = useState(leaveTypes[0]?.id || "");
  const [startDate, setStartDate] = useState(pktDateString());
  const [endDate, setEndDate] = useState(pktDateString(new Date(Date.now() + 86400000 * 2)));
  const [reason, setReason] = useState("");
  const [approved, setApproved] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const emp = employeeId || defaultEmployeeId || employees[0]?.id;
    const lType = leaveTypeId || leaveTypes[0]?.id;

    if (!emp || !lType) {
      setErrorMsg("Please select an employee and leave type.");
      return;
    }

    try {
      setIsSubmitting(true);
      setErrorMsg("");

      const res = await fetch("/api/hrm/leave", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          hrMode
            ? {
                action: "hr_add",
                employeeId: emp,
                leaveTypeId: lType,
                startDate,
                endDate,
                reason,
                approved,
              }
            : {
                action: "request",
                employeeId: emp,
                leaveTypeId: lType,
                startDate,
                endDate,
                reason,
              }
        ),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "Could not save leave.");
      }

      onLeaveRequested?.();
      // Over-entitlement flag (pass5-04 P3): leave saved, but days beyond
      // entitlement are unpaid — say so instead of closing silently.
      const unpaid = Number(data?.leaveRequest?.unpaidDays || 0);
      if (hrMode && unpaid > 0) {
        setErrorMsg(
          `Leave saved. ${unpaid} day(s) are beyond this employee's entitlement and count as unpaid (balance now ${data.leaveRequest.balanceAfter}).`
        );
        setReason("");
        return;
      }
      setReason("");
      onClose();
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <SideDrawer
      isOpen={isOpen}
      onClose={onClose}
      title={hrMode ? "Add Leave for Employee" : "Request Leave"}
      subtitle={
        hrMode
          ? "Record leave directly — approved immediately unless you switch it off"
          : "Submit formal leave application for manager approval"
      }
      footer={
        <div className="flex items-center justify-end gap-2 w-full">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] transition rounded-lg"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="leave-request-form"
            disabled={isSubmitting}
            className="h-9 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50"
          >
            <Calendar className="w-3.5 h-3.5" />
            {isSubmitting
              ? "Saving..."
              : hrMode
                ? approved
                  ? "Add Approved Leave"
                  : "Add Pending Leave"
                : "Submit Leave Application"}
          </button>
        </div>
      }
    >
      <form id="leave-request-form" onSubmit={handleSubmit} className="space-y-4">
        {errorMsg && (
          <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 text-xs rounded-lg flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {!defaultEmployeeId && employees.length > 0 && (
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">
              {hrMode ? "Employee *" : "Applying Employee *"}
            </label>
            <SearchableSelect
              value={employeeId || employees[0]?.id || ""}
              onChange={setEmployeeId}
              placeholder="Select Employee"
              searchPlaceholder="Search employee..."
              options={employees.map((e) => ({
                value: String(e.id),
                label: e.name,
                subLabel: `${e.designation || e.role} — ${e.department || ""}`,
              }))}
            />
          </div>
        )}

        <div>
          <label className="block text-xs font-semibold text-[#18181B] mb-1">
            Leave Category *
          </label>
          <SearchableSelect
            value={leaveTypeId || leaveTypes[0]?.id || ""}
            onChange={setLeaveTypeId}
            placeholder="Select Leave Type"
            searchPlaceholder="Search leave type..."
            options={leaveTypes.map((t) => ({
              value: String(t.id),
              label: t.name,
              subLabel: t.accrualRule,
            }))}
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">
              Start Date *
            </label>
            <DateField
              required
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="w-full h-9 px-3 text-xs bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-[#18181B] focus:bg-white focus:border-[#0D7A5F] focus:outline-none font-mono"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">
              End Date *
            </label>
            <DateField
              required
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="w-full h-9 px-3 text-xs bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-[#18181B] focus:bg-white focus:border-[#0D7A5F] focus:outline-none font-mono"
            />
          </div>
        </div>

        {hrMode && (
          <label className="flex items-start gap-2.5 p-3 rounded-lg border border-[#E4E4E7] bg-[#F9FAFB] cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5 accent-[#0D7A5F]"
              checked={approved}
              onChange={(e) => setApproved(e.target.checked)}
            />
            <span>
              <span className="block text-xs font-bold text-[#18181B]">Approved</span>
              <span className="block text-[11px] text-[#71717A] mt-0.5 leading-relaxed">
                Leave is recorded as approved right away and the balance is deducted —
                it counts in the register and payroll. Switch off to create a pending
                request instead.
              </span>
            </span>
          </label>
        )}

        <div>
          <label className="block text-xs font-semibold text-[#18181B] mb-1">
            Reason / Coverage Notes *
          </label>
          <textarea
            rows={3}
            required
            placeholder="e.g. Attending urgent family matter. Handed over pending chiller maintenance calls to Tariq Mahmood."
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="w-full p-2.5 text-xs bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-[#18181B] focus:bg-white focus:border-[#0D7A5F] focus:outline-none resize-none"
          />
        </div>
      </form>
    </SideDrawer>
  );
}
