"use client";

import React, { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Printer } from "lucide-react";
import RegisterSheet, {
  groupRegisterEmployees,
  type RegisterData,
} from "@/components/hrm/RegisterSheet";

/**
 * Monthly register print route (PDF via the browser's Save-as-PDF).
 *
 * Renders ONLY the shared RegisterSheet — the identical markup and
 * fit-to-width print stylesheet as the HRM Monthly Register tab — and
 * opens the print dialog once the data has loaded. Params mirror the
 * tab's controls: ?month=YYYY-MM&source=&department=&search=
 */
function RegisterPrintInner() {
  const sp = useSearchParams();
  const month = sp.get("month") || "";
  const source = sp.get("source") || "combined";
  const department = sp.get("department") || "all";
  const search = sp.get("search") || "";
  const [data, setData] = useState<RegisterData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/hrm/attendance-sheet?month=${month}&source=${source}`);
        if (!res.ok) {
          const errData = await res.json().catch(() => null);
          throw new Error(errData?.error || "Failed to load monthly register");
        }
        const json = await res.json();
        if (!cancelled) setData(json);
      } catch (err: any) {
        if (!cancelled) setError(err.message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [month, source]);

  useEffect(() => {
    if (!data) return;
    const t = setTimeout(() => window.print(), 700);
    return () => clearTimeout(t);
  }, [data]);

  if (error) {
    return <div className="p-8 text-sm text-red-700">{error}</div>;
  }
  if (!data) {
    return <div className="p-8 text-sm text-zinc-500">Preparing register…</div>;
  }

  const groups = groupRegisterEmployees(data.employees, department, search);
  return (
    <div className="p-4 bg-white min-h-screen">
      <div className="print:hidden flex items-center gap-3 mb-4">
        <span className="text-sm text-zinc-600">
          Print preview — use <strong>Save as PDF</strong> (landscape) to download the register.
        </span>
        <button
          type="button"
          onClick={() => window.print()}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-[#0D7A5F] text-white hover:bg-[#0B6A52]"
        >
          <Printer className="w-3.5 h-3.5" /> Print / Save as PDF
        </button>
      </div>
      <RegisterSheet data={data} groups={groups} />
    </div>
  );
}

export default function MonthlyRegisterPrintPage() {
  return (
    <Suspense fallback={<div className="p-8 text-sm text-zinc-500">Preparing register…</div>}>
      <RegisterPrintInner />
    </Suspense>
  );
}
