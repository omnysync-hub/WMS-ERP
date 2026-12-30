"use client";

import React, { useEffect, useState } from "react";
import { Download, X } from "lucide-react";
import { pktParts, pktDateString } from "@/lib/pktTime";
import { notify } from "@/lib/notify";
import DateField from "@/components/ui/DateField";

/**
 * Export-by-period/status dialog for the jobs list (module 11).
 * Downloads from GET /api/jobs/export (server CSV over the full period,
 * not the list's newest-500 window) and previews the matching count.
 */

export interface ExportStatusOption {
  label: string;
  value: string;
}

const PRESETS = [
  { id: "today", label: "Today" },
  { id: "yesterday", label: "Yesterday" },
  { id: "this_week", label: "This Week" },
  { id: "last_week", label: "Last Week" },
  { id: "this_month", label: "This Month" },
  { id: "last_month", label: "Last Month" },
  { id: "all", label: "All Time" },
  { id: "custom", label: "Custom" },
] as const;

function presetRange(preset: string): { from: string; to: string } {
  const { year, month, day, weekday } = pktParts(new Date());
  const dayStr = (y: number, m: number, d: number) =>
    pktDateString(new Date(Date.UTC(y, m, d, 12) - 5 * 60 * 60 * 1000));
  const today = dayStr(year, month, day);
  switch (preset) {
    case "today":
      return { from: today, to: today };
    case "yesterday": {
      const y = dayStr(year, month, day - 1);
      return { from: y, to: y };
    }
    case "this_week":
      return { from: dayStr(year, month, day - weekday), to: today };
    case "last_week":
      return {
        from: dayStr(year, month, day - weekday - 7),
        to: dayStr(year, month, day - weekday - 1),
      };
    case "this_month":
      return { from: dayStr(year, month, 1), to: today };
    case "last_month":
      return { from: dayStr(year, month - 1, 1), to: dayStr(year, month, 0) };
    default:
      return { from: "", to: "" };
  }
}

export default function JobsExportDialog({
  isOpen,
  onClose,
  statusOptions,
  initialPreset,
  initialStatuses,
}: {
  isOpen: boolean;
  onClose: () => void;
  statusOptions: ExportStatusOption[];
  initialPreset: string;
  initialStatuses: string[];
}) {
  const [preset, setPreset] = useState("this_month");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [statuses, setStatuses] = useState<string[]>([]);
  const [count, setCount] = useState<number | null>(null);
  const [countError, setCountError] = useState("");
  const [downloading, setDownloading] = useState(false);

  // Seed from the list's current timeframe/status each time it opens.
  useEffect(() => {
    if (!isOpen) return;
    const p = PRESETS.some((x) => x.id === initialPreset) ? initialPreset : "this_month";
    setPreset(p);
    const range = presetRange(p);
    setFrom(range.from);
    setTo(range.to);
    setStatuses(
      initialStatuses.filter((s) => statusOptions.some((o) => o.value === s))
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const applyPreset = (p: string) => {
    setPreset(p);
    if (p !== "custom") {
      const range = presetRange(p);
      setFrom(range.from);
      setTo(range.to);
    }
  };

  const query = React.useCallback(() => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (statuses.length) params.set("status", statuses.join(","));
    return params.toString();
  }, [from, to, statuses]);

  // Live count preview (debounced) so the user sees the export size first.
  useEffect(() => {
    if (!isOpen) return;
    setCount(null);
    setCountError("");
    const t = setTimeout(() => {
      fetch(`/api/jobs/export?${query()}&count=1`)
        .then(async (res) => {
          const data = await res.json().catch(() => null);
          if (!res.ok) throw new Error(data?.error || "Could not count matching jobs.");
          setCount(typeof data?.count === "number" ? data.count : null);
        })
        .catch((e) => setCountError(e?.message || "Could not count matching jobs."));
    }, 300);
    return () => clearTimeout(t);
  }, [isOpen, query]);

  if (!isOpen) return null;

  const toggleStatus = (value: string) =>
    setStatuses((prev) =>
      prev.includes(value) ? prev.filter((s) => s !== value) : [...prev, value]
    );

  const download = async () => {
    setDownloading(true);
    try {
      const res = await fetch(`/api/jobs/export?${query()}`);
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        notify.error(data?.error || "Export failed.");
        return;
      }
      const blob = await res.blob();
      const disposition = res.headers.get("Content-Disposition") || "";
      const match = /filename="([^"]+)"/.exec(disposition);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = match?.[1] || "jobs-export.csv";
      a.click();
      URL.revokeObjectURL(url);
      notify.success(
        `Exported ${res.headers.get("X-Export-Count") || ""} job(s) to CSV.`
      );
      onClose();
    } catch {
      notify.error("Export failed. Check your connection and retry.");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Export jobs"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-[#18181B]">Export Jobs (CSV)</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close export dialog"
            className="p-1.5 rounded-lg text-[#71717A] hover:bg-[#F4F4F5]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div>
          <p className="text-[11px] font-bold uppercase tracking-wider text-[#71717A] mb-1.5">
            Period (Pakistan dates)
          </p>
          <div className="flex flex-wrap gap-1.5">
            {PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => applyPreset(p.id)}
                className={
                  preset === p.id
                    ? "px-2.5 py-1.5 rounded-lg text-xs font-bold bg-[#0D7A5F] text-white"
                    : "px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-[#F4F4F5] text-[#52525B] hover:bg-[#E4E4E7]"
                }
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2 mt-2.5">
            <label className="flex-1 text-[11px] font-semibold text-[#71717A]">
              From
              <DateField
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value);
                  setPreset("custom");
                }}
                className="mt-1 w-full h-9 px-2 rounded-lg border border-[#D4D4D8] text-sm text-[#18181B] focus:border-[#0D7A5F] focus:outline-none"
              />
            </label>
            <label className="flex-1 text-[11px] font-semibold text-[#71717A]">
              To
              <DateField
                value={to}
                onChange={(e) => {
                  setTo(e.target.value);
                  setPreset("custom");
                }}
                className="mt-1 w-full h-9 px-2 rounded-lg border border-[#D4D4D8] text-sm text-[#18181B] focus:border-[#0D7A5F] focus:outline-none"
              />
            </label>
          </div>
        </div>

        <div>
          <p className="text-[11px] font-bold uppercase tracking-wider text-[#71717A] mb-1.5">
            Status {statuses.length === 0 && <span className="normal-case font-medium">(none ticked = all)</span>}
          </p>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 max-h-48 overflow-y-auto">
            {statusOptions.map((opt) => (
              <label
                key={opt.value}
                className="flex items-center gap-2 text-xs font-medium text-[#27272A] cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={statuses.includes(opt.value)}
                  onChange={() => toggleStatus(opt.value)}
                  className="w-4 h-4 rounded accent-[#0D7A5F]"
                />
                {opt.label}
              </label>
            ))}
          </div>
        </div>

        <p className="text-xs text-[#52525B]" aria-live="polite">
          {countError ? (
            <span className="text-rose-700 font-semibold">{countError}</span>
          ) : count === null ? (
            "Counting matching jobs…"
          ) : count === 0 ? (
            <span className="font-semibold">No jobs match this period and status.</span>
          ) : (
            <>
              Exports <strong>{count}</strong> job{count === 1 ? "" : "s"} — full period
              from the server, not just the jobs loaded on screen.
            </>
          )}
        </p>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-2 rounded-lg text-xs font-semibold bg-[#F4F4F5] text-[#52525B] hover:bg-[#E4E4E7]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={download}
            disabled={downloading || count === 0}
            className="px-3.5 py-2 rounded-lg text-xs font-bold bg-[#0D7A5F] hover:bg-[#0A624C] text-white inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            {downloading ? "Exporting…" : "Download CSV"}
          </button>
        </div>
      </div>
    </div>
  );
}
