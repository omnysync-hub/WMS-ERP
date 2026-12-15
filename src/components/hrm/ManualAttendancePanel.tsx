"use client";

import React, { useEffect, useState, useCallback } from "react";
import SearchableSelect from "@/components/ui/SearchableSelect";
import { formatPktDateTime, pktDateString } from "@/lib/pktTime";
import { notify } from "@/lib/notify";
import { Plus, Trash2, AlertCircle, Loader2, Clock } from "lucide-react";
import DateField from "@/components/ui/DateField";
import TimeField from "@/components/ui/TimeField";

/**
 * Manual attendance (client ask 2026-12-10). HR records check-in/out for
 * an employee who could not punch. Entries count in presence, the
 * Monthly Register and payroll exactly like app/machine punches, and are
 * badged "Manual" everywhere they appear.
 */
export default function ManualAttendancePanel() {
  const [entries, setEntries] = useState<any[]>([]);
  const [employees, setEmployees] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [employeeId, setEmployeeId] = useState("");
  const [date, setDate] = useState(pktDateString());
  const [checkInTime, setCheckInTime] = useState("09:00");
  const [checkOutTime, setCheckOutTime] = useState("");
  const [reason, setReason] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/hrm/manual-attendance", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not load manual attendance.");
      setEntries(data.entries || []);
      setEmployees(data.employees || []);
    } catch (err: any) {
      setErrorMsg(err.message || "Could not load manual attendance.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const submit = async (force: boolean) => {
    const res = await fetch("/api/hrm/manual-attendance", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        employeeId,
        date,
        checkInTime,
        checkOutTime: checkOutTime || undefined,
        reason,
        force,
      }),
    });
    const data = await res.json();
    return { res, data };
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    if (!employeeId) return setErrorMsg("Select an employee.");
    if (!reason.trim()) return setErrorMsg("A reason is required (audit).");
    setIsSubmitting(true);
    try {
      let { res, data } = await submit(false);
      if (res.status === 409 && data.code === "MANUAL_ATTENDANCE_EXISTS") {
        if (!confirm(`${data.error}\n\nAdd another manual entry anyway?`)) {
          setIsSubmitting(false);
          return;
        }
        ({ res, data } = await submit(true));
      }
      if (!res.ok) throw new Error(data.error || "Could not add manual attendance.");
      notify.success("Manual attendance recorded — it now counts in the register and payroll.");
      setReason("");
      setCheckOutTime("");
      await load();
    } catch (err: any) {
      setErrorMsg(err.message || "Could not add manual attendance.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async (entry: any) => {
    if (!confirm(`Delete this manual entry for ${entry.employee?.name}?`)) return;
    try {
      const res = await fetch(`/api/hrm/manual-attendance?id=${entry.id}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not delete the entry.");
      notify.success("Manual entry deleted.");
      await load();
    } catch (err: any) {
      notify.error(err.message || "Could not delete the entry.");
    }
  };

  const inputCls =
    "w-full h-9 px-3 text-xs bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-[#18181B] focus:bg-white focus:border-[#0D7A5F] focus:outline-none";

  return (
    <div className="space-y-4">
      <form
        onSubmit={handleAdd}
        className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 space-y-3"
      >
        <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-1.5">
          <Clock className="w-3.5 h-3.5 text-[#0D7A5F]" /> Add Manual Attendance
        </h3>
        <p className="text-[11px] text-[#71717A] leading-relaxed">
          For an employee who was present but could not punch (machine/app issue).
          Times are Pakistan time. The entry counts as Present in the sheet, Monthly
          Register and payroll, and is marked &ldquo;Manual&rdquo; with your name.
        </p>
        {errorMsg && (
          <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-lg flex items-center gap-2 text-xs">
            <AlertCircle className="w-4 h-4 shrink-0" /> {errorMsg}
          </div>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-5 gap-3">
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">Employee *</label>
            <SearchableSelect
              value={employeeId}
              onChange={setEmployeeId}
              placeholder="Select employee"
              searchPlaceholder="Search employee..."
              options={employees.map((e) => ({
                value: String(e.id),
                label: e.name,
                subLabel: `${e.designation || e.role} — ${e.department || ""}`,
              }))}
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">Date *</label>
            <DateField
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className={`${inputCls} font-mono`}
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">Check-in *</label>
            <TimeField
              value={checkInTime}
              onChange={(e) => setCheckInTime(e.target.value)}
              className={`${inputCls} font-mono`}
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">Check-out (optional)</label>
            <TimeField
              value={checkOutTime}
              onChange={(e) => setCheckOutTime(e.target.value)}
              className={`${inputCls} font-mono`}
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">Reason *</label>
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Machine was offline"
              className={inputCls}
            />
          </div>
        </div>
        <button
          type="submit"
          disabled={isSubmitting}
          className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-zinc-300 text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition"
        >
          {isSubmitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
          Add Attendance
        </button>
      </form>

      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 border-b border-[#E4E4E7]">
          <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
            Manual Entries ({entries.length})
          </h3>
        </div>
        <div className="overflow-x-auto max-h-[420px]">
          <table className="w-full text-xs text-left">
            <thead className="bg-[#F4F4F5] text-[#71717A] border-b border-[#E4E4E7] sticky top-0">
              <tr>
                <th className="p-3 font-semibold">Date &amp; Time (PKT)</th>
                <th className="p-3 font-semibold">Employee</th>
                <th className="p-3 font-semibold">Type</th>
                <th className="p-3 font-semibold">Reason</th>
                <th className="p-3 font-semibold">Entered By</th>
                <th className="p-3 font-semibold text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4E4E7]">
              {loading ? (
                <tr>
                  <td colSpan={6} className="p-8 text-center text-[#71717A]">Loading…</td>
                </tr>
              ) : entries.length === 0 ? (
                <tr>
                  <td colSpan={6} className="p-8 text-center text-[#71717A]">
                    No manual attendance entries yet.
                  </td>
                </tr>
              ) : (
                entries.map((entry) => (
                  <tr key={entry.id} className="hover:bg-[#F9FAFB] transition">
                    <td className="p-3 font-mono text-[#52525B]">{formatPktDateTime(entry.timestamp)}</td>
                    <td className="p-3">
                      <p className="font-bold text-[#18181B]">{entry.employee?.name || "Staff"}</p>
                      <p className="text-[10px] text-[#71717A]">
                        {entry.employee?.designation || entry.employee?.role} · {entry.employee?.department}
                      </p>
                    </td>
                    <td className="p-3">
                      <span className="inline-flex items-center px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-bold">
                        Manual {String(entry.notes || "").includes("[CHECK_OUT]") ? "Check-out" : "Check-in"}
                      </span>
                    </td>
                    <td className="p-3 text-[#52525B] max-w-xs">
                      {String(entry.notes || "").replace("[CHECK_OUT]", "").replace("[MANUAL]", "").trim()}
                    </td>
                    <td className="p-3 text-[#71717A]">{entry.createdBy || "—"}</td>
                    <td className="p-3 text-right">
                      <button
                        onClick={() => handleDelete(entry)}
                        className="px-2.5 py-1 bg-white hover:bg-rose-50 border border-[#E4E4E7] text-rose-700 rounded-lg text-xs font-semibold inline-flex items-center gap-1 transition"
                      >
                        <Trash2 className="w-3 h-3" /> Delete
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
