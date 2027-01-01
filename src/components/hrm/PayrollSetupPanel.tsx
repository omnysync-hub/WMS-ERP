"use client";

import React, { useMemo, useState } from "react";
import { cn, formatCurrency } from "@/lib/utils";
import { look, SearchBox } from "@/components/ui/Look";
import { notify } from "@/lib/notify";
import { Save, Loader2, Info } from "lucide-react";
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
      <details className={cn(look.panel, "px-5 py-3 text-sm text-[#52525B]")}>
        <summary className="flex cursor-pointer items-center gap-2 font-medium text-[#18181B]"><Info className="h-4 w-4 text-[#0D7A5F]" /> Where each deduction comes from</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5 leading-6">
          <li>Advances: approved advances, up to the limit in Settings, Payroll.</li>
          <li>Fines: from HRM, Fines.</li>
          <li>Income tax and EOBI: the monthly amounts below, or the rule chosen in Settings, Payroll.</li>
          <li>Absent days: on or off in Settings, Payroll. Can be changed for each run.</li>
          <li>People with no salary are left out of payroll until one is set here.</li>
        </ul>
      </details>

      <div className="flex items-center justify-between gap-3 flex-wrap">
        <SearchBox value={search} onChange={setSearch} placeholder="Search employee" className="w-full sm:w-64" />
        <div className="flex items-center gap-3">
          <span className="text-[13px] text-[#63636B]">
            {employees.length} active, {noSalary} without salary, {zeroTax} with PKR 0 tax
          </span>
          <button
            type="button"
            disabled={saving || dirtyEmployees.length === 0}
            onClick={() => save(dirtyEmployees)}
            className={look.primary}
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            Save all changes ({dirtyEmployees.length})
          </button>
        </div>
      </div>

      <div className={cn(look.panel, "overflow-hidden")}>
        <div className="overflow-x-auto max-h-[560px]">
          <table className="w-full">
            <thead className="sticky top-0 z-10">
              <tr>
                <th className={look.th}>Employee</th>
                <th className={look.th}>Monthly Salary (PKR)</th>
                <th className={look.th}>Income Tax / Month</th>
                <th className={look.th}>EOBI Employee / Month</th>
                <th className={look.th}>EOBI Employer / Month</th>
                <th className={look.th}>Save</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#F0F1F4]">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={6} className="p-8 text-center text-[#71717A]">
                    No employees match.
                  </td>
                </tr>
              ) : (
                filtered.map((emp) => (
                  <tr key={emp.id} className={`hover:bg-[#F9FAFB] transition ${isDirty(emp) ? "bg-amber-50/60" : ""}`}>
                    <td className={look.td}>
                      <p className="font-medium text-[#18181B]">{emp.name}</p>
                      <p className="text-[13px] text-[#63636B]">
                        {emp.designation || emp.role}, {emp.department}
                        {!(Number(rowState(emp).salary) > 0) && (
                          <span className="ml-1 font-medium text-[#8A5200]">Not on payroll</span>
                        )}
                      </p>
                    </td>
                    <td className={look.td}>{field(emp, "salary")}</td>
                    <td className={look.td}>{field(emp, "monthlyIncomeTax")}</td>
                    <td className={look.td}>{field(emp, "eobiEmployeeShare")}</td>
                    <td className={look.td}>{field(emp, "eobiEmployerShare")}</td>
                    <td className={cn(look.td, "text-right")}>
                      <button
                        type="button"
                        disabled={saving || !isDirty(emp)}
                        onClick={() => save([emp])}
                        className={look.btn}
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
        <div className="p-3 border-t border-[#EDEDED] text-[13px] text-[#63636B]">
          Total salaries each month:{" "}
          <strong className="tabular-nums text-[#18181B]">
            {formatCurrency(
              employees.reduce((s, e) => s + Math.max(0, Number(rowState(e).salary) || 0), 0)
            )}
          </strong>
        </div>
      </div>
    </div>
  );
}
