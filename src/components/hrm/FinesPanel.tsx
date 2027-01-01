"use client";

import React, { useEffect, useState, useCallback } from "react";
import SearchableSelect from "@/components/ui/SearchableSelect";
import { Dot, Empty, look, Two } from "@/components/ui/Look";
import { cn, formatCurrency } from "@/lib/utils";
import { formatPktDate, pktDateString } from "@/lib/pktTime";
import { notify } from "@/lib/notify";
import { Plus, Trash2, AlertCircle, Loader2, Receipt } from "lucide-react";
import DateField from "@/components/ui/DateField";

/**
 * Staff fines (client ask 2026-12-10: "How to add fines").
 * Add a fine here; it is deducted automatically in the first payroll
 * whose period ends on/after the fine date (capped so net ≥ 0, any
 * remainder stays active). Applied fines are locked history.
 */
export default function FinesPanel({ showHelp }: { showHelp?: boolean }) {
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
  const need = <span className="text-[#B01E42]" aria-hidden>*</span>;
  const labelCls = "mb-1 block text-[13px] font-medium text-[#27272A]";

  return (
    <div className="space-y-4">
      {showHelp && (
        <div className={cn(look.panel, "px-5 py-4 text-sm leading-6 text-[#52525B]")}>
          <p>A fine is taken from the first payroll whose month ends on or after its date, and shows as a &ldquo;Fine&rdquo; line on the slip. If the salary cannot cover it, the rest waits for the next month.</p>
          <p className="mt-1">It is credited to Staff Fine Income (42103). The most that can be deducted is set in Settings, Payroll.</p>
        </div>
      )}
      <div className="grid items-start gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
        <form onSubmit={handleAdd} className={cn(look.panel, "space-y-4 p-5")}>
          <h2 className={look.title}>Add a fine</h2>
          {errorMsg && (
            <p role="alert" className="flex items-center gap-2 rounded-[10px] bg-[#FCE4EA] px-3 py-2 text-[13px] text-[#B01E42]"><AlertCircle className="h-4 w-4 shrink-0" /> {errorMsg}</p>
          )}
          <div>
            <span className={labelCls}>Employee {need}</span>
            <SearchableSelect
              value={employeeId}
              onChange={setEmployeeId}
              placeholder="Select employee"
              searchPlaceholder="Search employee..."
              options={employees.map((e) => ({
                value: String(e.id),
                label: e.name,
                subLabel: [e.designation || e.role, e.department].filter(Boolean).join(", "),
              }))}
            />
          </div>
          <label className="block"><span className={labelCls}>Amount (PKR) {need}</span>
            <input type="number" min={0} step="any" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="e.g. 500" className={look.input} />
          </label>
          <label className="block"><span className={labelCls}>Fine date {need}</span>
            <DateField value={fineDate} onChange={(e) => setFineDate(e.target.value)} className={look.input} />
          </label>
          <label className="block"><span className={labelCls}>Reason {need}</span>
            <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Late arrival" className={look.input} />
          </label>
          <button type="submit" disabled={isSubmitting} className={cn(look.primary, "h-10 w-full")}>
            {isSubmitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Add Fine
          </button>
        </form>

        <div className={cn(look.panel, "overflow-hidden")}>
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-4">
            <h2 className={look.title}>Fine register</h2>
            <p className={look.sub}>Waiting for payroll <strong className="ml-1 font-semibold tabular-nums text-[#18181B]">{formatCurrency(activeTotal)}</strong>{active.length > 0 && ` in ${active.length} fine${active.length === 1 ? "" : "s"}`}</p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead><tr><th className={look.th}>Employee</th><th className={look.th}>Date</th><th className={look.th}>Reason</th><th className={cn(look.th, "!text-right")}>Amount</th><th className={look.th}>Status</th><th className={look.th}>Recorded by</th><th className={look.th}><span className="sr-only">Delete</span></th></tr></thead>
              <tbody>
                {fines.map((fine) => (
                  <tr key={fine.id} className={look.row}>
                    <td className={look.td}><Two main={fine.employee?.name || "Staff"} sub={[fine.employee?.designation || fine.employee?.role, fine.employee?.department].filter(Boolean).join(", ")} /></td>
                    <td className={cn(look.td, "whitespace-nowrap")}>{formatPktDate(fine.fineDate)}</td>
                    <td className={cn(look.td, "min-w-36 max-w-xs")}>{fine.reason}{fine.notes && <span className="block text-[13px] text-[#63636B]">{fine.notes}</span>}</td>
                    <td className={cn(look.td, "whitespace-nowrap text-right font-semibold tabular-nums")}>{formatCurrency(fine.amount)}</td>
                    <td className={look.td}><Dot tone={fine.status === "active" ? "amber" : "green"} className="whitespace-nowrap">{fine.status === "active" ? "Waiting" : "Deducted"}</Dot></td>
                    <td className={look.td}>{fine.createdBy}</td>
                    <td className={cn(look.td, "text-right")}>{fine.status === "active" && <button type="button" onClick={() => handleDelete(fine)} aria-label={`Delete the fine for ${fine.employee?.name || "staff"}`} title="Delete" className={cn(look.icon, "hover:text-[#B01E42]")}><Trash2 className="h-4 w-4" /></button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {loading ? <p className="py-10 text-center text-sm text-[#63636B]">Loading fines…</p> : fines.length === 0 && <Empty icon={<Receipt />} title="No fines recorded" />}
        </div>
      </div>
    </div>
  );
}
