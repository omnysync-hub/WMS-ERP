"use client";

import React, { useMemo, useState } from "react";
import { formatCurrency } from "@/lib/utils";
import { notify } from "@/lib/notify";
import { Search, Save, Loader2, Info } from "lucide-react";
import { useRole } from "@/contexts/RoleContext";

interface PayrollSetupPanelProps {
  employees: any[];
  onSaved: (employees: any[]) => void;
}

type RowState = {
  salary: string;
  monthlyIncomeTax: string;
  eobiEmployeeShare: string;
  eobiEmployerShare: string;
};

/**
 * Payroll Setup (2026-12-10): every active employee's salary + monthly
 * tax/EOBI figures in ONE editable table. These were previously buried
 * one-by-one in Edit Employee, so tax/EOBI showed PKR 0 on every slip.
 * Zeros stay visible here so HR can see exactly who is unset.
 */
export default function PayrollSetupPanel({ employees, onSaved }: PayrollSetupPanelProps) {
  const { hasPermission } = useRole();
  const [search, setSearch] = useState("");
  const [edits, setEdits] = useState<Record<string, RowState>>({});
  const [saving, setSaving] = useState(false);

  const rowState = (emp: any): RowState =>
    edits[emp.id] || {
      salary: String(emp.salary ?? 0),
      monthlyIncomeTax: String(emp.monthlyIncomeTax ?? 0),
      eobiEmployeeShare: String(emp.eobiEmployeeShare ?? 0),
      eobiEmployerShare: String(emp.eobiEmployerShare ?? 0),
    };

  const isDirty = (emp: any) => {
    const e = edits[emp.id];
    if (!e) return false;
    return (
      Number(e.salary) !== Number(emp.salary ?? 0) ||
      Number(e.monthlyIncomeTax) !== Number(emp.monthlyIncomeTax ?? 0) ||
      Number(e.eobiEmployeeShare) !== Number(emp.eobiEmployeeShare ?? 0) ||
      Number(e.eobiEmployerShare) !== Number(emp.eobiEmployerShare ?? 0)
    );
  };

  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim();
    if (!q) return employees;
    return employees.filter(
      (e) =>
        e.name?.toLowerCase().includes(q) ||
        e.department?.toLowerCase().includes(q) ||
        e.designation?.toLowerCase().includes(q)
    );
  }, [employees, search]);

  const dirtyEmployees = employees.filter(isDirty);
  const noSalary = employees.filter((e) => !(Number(rowState(e).salary) > 0)).length;
  const zeroTax = employees.filter(
    (e) => Number(rowState(e).salary) > 0 && !(Number(rowState(e).monthlyIncomeTax) > 0)
  ).length;

  const save = async (targets: any[]) => {
    if (targets.length === 0) return;
    setSaving(true);
    try {
      const res = await fetch("/api/hrm/payroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_payroll_setup",
          rows: targets.map((emp) => {
            const e = rowState(emp);
            return {
              employeeId: emp.id,
              salary: Number(e.salary) || 0,
              monthlyIncomeTax: Number(e.monthlyIncomeTax) || 0,
              eobiEmployeeShare: Number(e.eobiEmployeeShare) || 0,
              eobiEmployerShare: Number(e.eobiEmployerShare) || 0,
            };
          }),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not save payroll setup.");
      notify.success(`Payroll setup saved for ${targets.length} employee(s).`);
      setEdits((prev) => {
        const next = { ...prev };
        for (const t of targets) delete next[t.id];
        return next;
      });
      onSaved(data.employees || []);
    } catch (err: any) {
      notify.error(err.message || "Could not save payroll setup.");
    } finally {
      setSaving(false);
    }
  };

  const inputCls =
    "w-28 h-8 px-2 bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-xs font-mono focus:bg-white focus:border-[#0D7A5F] focus:outline-none";
  const field = (emp: any, key: keyof RowState) => (
    <input
      type="number"
      min={0}
      step="any"
      value={rowState(emp)[key]}
      onChange={(e) =>
        setEdits((prev) => ({
          ...prev,
          [emp.id]: { ...rowState(emp), [key]: e.target.value },
        }))
      }
      className={`${inputCls} ${Number(rowState(emp)[key]) > 0 ? "" : "text-zinc-400"}`}
    />
  );

  // Salary setup is hrm.payroll only — disburse-only roles never see it.
  if (!hasPermission("hrm.payroll")) return null;
  return (
    <div className="space-y-4">
      <div className="bg-blue-50 border border-blue-200 rounded-xl p-3.5 flex items-start gap-2 text-[11px] text-blue-900 leading-relaxed">
        <Info className="w-4 h-4 shrink-0 mt-0.5" />
        <div>
          <p className="font-bold">Where each deduction comes from</p>
          <p>
            <strong>Advance recovery</strong> — approved advances, capped per Settings → Payroll.
            <strong> Fines</strong> — HRM → Fines. <strong>Income tax &amp; EOBI</strong> — the
            monthly amounts below (manual mode), or auto slabs / fixed / % modes in
            <strong> Settings → Payroll</strong>. <strong>Absent deduction</strong> — on/off +
            basis in Settings → Payroll, overridable when generating. Employees with no
            salary are excluded from payroll until a salary is set here.
          </p>
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            placeholder="Search employee..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-9 pl-8 pr-3 bg-white border border-[#E4E4E7] rounded-lg text-xs w-64 focus:outline-none focus:border-[#0D7A5F]"
          />
        </div>
        <div className="flex items-center gap-3">
          <span className="text-[11px] text-[#71717A] font-semibold">
            {employees.length} active · {noSalary} without salary · {zeroTax} with PKR 0 tax
          </span>
          <button
            type="button"
            disabled={saving || dirtyEmployees.length === 0}
            onClick={() => save(dirtyEmployees)}
            className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-zinc-300 text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            Save all changes ({dirtyEmployees.length})
          </button>
        </div>
      </div>

      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="overflow-x-auto max-h-[560px]">
          <table className="w-full text-xs text-left">
            <thead className="bg-[#F4F4F5] text-[#71717A] border-b border-[#E4E4E7] sticky top-0">
              <tr>
                <th className="p-3 font-semibold">Employee</th>
                <th className="p-3 font-semibold">Monthly Salary (PKR)</th>
                <th className="p-3 font-semibold">Income Tax / Month</th>
                <th className="p-3 font-semibold">EOBI Employee / Month</th>
                <th className="p-3 font-semibold">EOBI Employer / Month</th>
                <th className="p-3 font-semibold text-right">Save</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4E4E7]">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={6} className="p-8 text-center text-[#71717A]">
                    No employees match.
                  </td>
                </tr>
              ) : (
                filtered.map((emp) => (
                  <tr key={emp.id} className={`hover:bg-[#F9FAFB] transition ${isDirty(emp) ? "bg-amber-50/60" : ""}`}>
                    <td className="p-3">
                      <p className="font-bold text-[#18181B]">{emp.name}</p>
                      <p className="text-[10px] text-[#71717A]">
                        {emp.designation || emp.role} · {emp.department}
                        {!(Number(rowState(emp).salary) > 0) && (
                          <span className="ml-1 text-amber-700 font-bold">· excluded from payroll</span>
                        )}
                      </p>
                    </td>
                    <td className="p-3">{field(emp, "salary")}</td>
                    <td className="p-3">{field(emp, "monthlyIncomeTax")}</td>
                    <td className="p-3">{field(emp, "eobiEmployeeShare")}</td>
                    <td className="p-3">{field(emp, "eobiEmployerShare")}</td>
                    <td className="p-3 text-right">
                      <button
                        type="button"
                        disabled={saving || !isDirty(emp)}
                        onClick={() => save([emp])}
                        className="px-2.5 py-1 bg-white hover:bg-[#F4F4F5] border border-[#E4E4E7] disabled:opacity-40 text-[#18181B] rounded-lg text-xs font-semibold transition"
                      >
                        Save
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <div className="p-3 border-t border-[#EDEDED] text-[11px] text-[#71717A]">
          Total monthly gross (salaried staff):{" "}
          <strong className="font-mono text-[#18181B]">
            {formatCurrency(
              employees.reduce((s, e) => s + Math.max(0, Number(rowState(e).salary) || 0), 0)
            )}
          </strong>
        </div>
      </div>
    </div>
  );
}
