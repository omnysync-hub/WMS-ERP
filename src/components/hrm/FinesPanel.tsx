"use client";
import DateInput from "@/components/ui/DateInput";

import React, { useEffect, useState, useCallback } from "react";
import SearchableSelect from "@/components/ui/SearchableSelect";
import StatusBadge from "@/components/ui/StatusBadge";
import { formatCurrency } from "@/lib/utils";
import { formatPktDate, pktDateString } from "@/lib/pktTime";
import { notify } from "@/lib/notify";
import { Plus, Trash2, AlertCircle, Loader2, Gavel } from "lucide-react";

/**
 * Staff fines (client ask 2026-12-10: "How to add fines").
 * Add a fine here; it is deducted automatically in the first payroll
 * whose period ends on/after the fine date (capped so net ≥ 0, any
 * remainder stays active). Applied fines are locked history.
 */
export default function FinesPanel() {
  const [fines, setFines] = useState<any[]>([]);
  const [employees, setEmployees] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [employeeId, setEmployeeId] = useState("");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [fineDate, setFineDate] = useState(pktDateString());
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/hrm/fines", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not load fines.");
      setFines(data.fines || []);
      setEmployees(data.employees || []);
    } catch (err: any) {
      setErrorMsg(err.message || "Could not load fines.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    if (!employeeId) return setErrorMsg("Select an employee.");
    if (!(Number(amount) > 0)) return setErrorMsg("Fine amount must be greater than 0.");
    if (!reason.trim()) return setErrorMsg("A reason is required for the fine.");
    setIsSubmitting(true);
    try {
      const res = await fetch("/api/hrm/fines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ employeeId, amount: Number(amount), reason, fineDate }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not add the fine.");
      notify.success("Fine recorded — it will be deducted in the next payroll covering its date.");
      setAmount("");
      setReason("");
      await load();
    } catch (err: any) {
      setErrorMsg(err.message || "Could not add the fine.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async (fine: any) => {
    if (!confirm(`Delete the PKR ${fine.amount} fine for ${fine.employee?.name}?`)) return;
    try {
      const res = await fetch(`/api/hrm/fines?id=${fine.id}`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not delete the fine.");
      notify.success("Fine deleted.");
      await load();
    } catch (err: any) {
      notify.error(err.message || "Could not delete the fine.");
    }
  };

  const active = fines.filter((f) => f.status === "active");
  const activeTotal = active.reduce((s, f) => s + Number(f.amount || 0), 0);
  const inputCls =
    "w-full h-9 px-3 text-xs bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-[#18181B] focus:bg-white focus:border-[#0D7A5F] focus:outline-none";

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-2xs space-y-1">
          <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">Active Fines</span>
          <p className="text-base font-bold text-amber-700 font-mono">{formatCurrency(activeTotal)}</p>
          <span className="text-[10px] text-[#71717A]">{active.length} fine(s) waiting for payroll</span>
        </div>
        <div className="bg-white p-3.5 rounded-xl border border-[#E4E4E7] shadow-2xs space-y-1 sm:col-span-2">
          <span className="text-[10px] uppercase font-bold text-[#71717A] tracking-wider">How fines work</span>
          <p className="text-[11px] text-[#52525B] leading-relaxed">
            Add the fine with its date and reason. It is deducted automatically in the
            first payroll whose month ends on or after that date, shown as a
            &ldquo;Fine&rdquo; line on the slip, and credited to Staff Fine Income
            (42103). If the salary cannot cover it, the remainder stays active for
            the next cycle. Caps live in Settings → Payroll.
          </p>
        </div>
      </div>

      <form
        onSubmit={handleAdd}
        className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 space-y-3"
      >
        <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-1.5">
          <Gavel className="w-3.5 h-3.5 text-[#0D7A5F]" /> Add Fine
        </h3>
        {errorMsg && (
          <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-lg flex items-center gap-2 text-xs">
            <AlertCircle className="w-4 h-4 shrink-0" /> {errorMsg}
          </div>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
          <div className="sm:col-span-1">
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
            <label className="block text-xs font-semibold text-[#18181B] mb-1">Amount (PKR) *</label>
            <input
              type="number"
              min={0}
              step="any"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="e.g. 500"
              className={inputCls}
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">Fine date *</label>
            <DateInput
              
              value={fineDate}
              onChange={(e) => setFineDate(e.target.value)}
              className={`${inputCls} font-mono`} />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">Reason *</label>
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Late arrival, uniform violation"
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
          Add Fine
        </button>
      </form>

      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 border-b border-[#E4E4E7]">
          <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">Fine Register</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-[#F4F4F5] text-[#71717A] border-b border-[#E4E4E7]">
              <tr>
                <th className="p-3 font-semibold">Fine Date</th>
                <th className="p-3 font-semibold">Employee</th>
                <th className="p-3 font-semibold">Amount</th>
                <th className="p-3 font-semibold">Reason</th>
                <th className="p-3 font-semibold">Status</th>
                <th className="p-3 font-semibold">Recorded By</th>
                <th className="p-3 font-semibold text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4E4E7]">
              {loading ? (
                <tr>
                  <td colSpan={7} className="p-8 text-center text-[#71717A]">Loading fines…</td>
                </tr>
              ) : fines.length === 0 ? (
                <tr>
                  <td colSpan={7} className="p-8 text-center text-[#71717A]">
                    No fines recorded yet.
                  </td>
                </tr>
              ) : (
                fines.map((fine) => (
                  <tr key={fine.id} className="hover:bg-[#F9FAFB] transition">
                    <td className="p-3 font-mono text-[#71717A]">{formatPktDate(fine.fineDate)}</td>
                    <td className="p-3">
                      <p className="font-bold text-[#18181B]">{fine.employee?.name || "Staff"}</p>
                      <p className="text-[10px] text-[#71717A]">
                        {fine.employee?.designation || fine.employee?.role} · {fine.employee?.department}
                      </p>
                    </td>
                    <td className="p-3 font-mono font-bold text-rose-600">{formatCurrency(fine.amount)}</td>
                    <td className="p-3 text-[#52525B] max-w-xs">
                      {fine.reason}
                      {fine.notes && <p className="text-[10px] text-[#71717A]">{fine.notes}</p>}
                    </td>
                    <td className="p-3">
                      <StatusBadge status={fine.status === "active" ? "Pending" : "Paid"} />
                      <span className="ml-1 text-[10px] font-semibold text-[#71717A]">
                        {fine.status === "active" ? "Active" : "Applied"}
                      </span>
                    </td>
                    <td className="p-3 text-[#71717A]">{fine.createdBy}</td>
                    <td className="p-3 text-right">
                      {fine.status === "active" && (
                        <button
                          onClick={() => handleDelete(fine)}
                          className="px-2.5 py-1 bg-white hover:bg-rose-50 border border-[#E4E4E7] text-rose-700 rounded-lg text-xs font-semibold inline-flex items-center gap-1 transition"
                        >
                          <Trash2 className="w-3 h-3" /> Delete
                        </button>
                      )}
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
