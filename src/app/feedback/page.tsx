"use client";

import React, { useEffect, useState } from "react";
import PageHeader from "@/components/layout/PageHeader";
import StatusBadge from "@/components/ui/StatusBadge";
import FeedbackCallDrawer from "@/components/drawers/FeedbackCallDrawer";
import { formatDateTime } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import {
  Headphones,
  PhoneCall,
  CheckCircle2,
  AlertTriangle,
  Clock,
  PhoneMissed,
  User,
  Calendar,
  Phone,
  Search,
} from "lucide-react";

export default function FeedbackCallCenterPage() {
  const { hasPermission } = useRole();
  const canViewQueue =
    hasPermission("jobs.feedback") || hasPermission("jobs.reports") || hasPermission("jobs.verify");
  const canCall = hasPermission("jobs.feedback");
  const [loadError, setLoadError] = useState("");
  const [search, setSearch] = useState("");
  const [queue, setQueue] = useState<any[]>([]);
  const [allCalls, setAllCalls] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  // Drawer state
  const [selectedJob, setSelectedJob] = useState<any>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [notification, setNotification] = useState("");

  async function loadFeedback() {
    try {
      setLoading(true);
      const res = await fetch("/api/feedback");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Failed to load feedback queue (${res.status})`);
      setQueue(Array.isArray(data.queue) ? data.queue : []);
      setAllCalls(Array.isArray(data.calls) ? data.calls : []);
      setLoadError("");
    } catch (e: any) {
      console.error("Failed loading feedback queue", e);
      setLoadError(e?.message || "Failed to load feedback queue.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadFeedback();
  }, []);

  const handleOpenCallDrawer = (job: any) => {
    setSelectedJob(job);
    setIsDrawerOpen(true);
  };

  const visibleQueue = queue.filter((job) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return [job.customer?.name, job.customer?.phone, job.jobNumber, job.assignedTechnician?.name]
      .some((v) => String(v || "").toLowerCase().includes(q));
  });

  if (!canViewQueue) {
    return (
      <div className="space-y-6 max-w-7xl mx-auto">
        <PageHeader breadcrumbs={[{ label: "Call Center Feedback" }]} title="Call Center & Quality Feedback" />
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-sm text-amber-900">
          You do not have permission to view the feedback queue (needs jobs.feedback, jobs.reports or jobs.verify).
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      {/* Enterprise Page Header */}
      <PageHeader
        breadcrumbs={[{ label: "Call Center Feedback" }]}
        title="Call Center & Quality Feedback"
        subtitle="After job complete: call customer and technician, write remarks — then the job is sent directly to the Auditor to audit and approve or disapprove"
        badge={
          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200">
            <Headphones className="w-3.5 h-3.5 text-[#0D7A5F]" />
            Active Queue
          </span>
        }
      />

      {notification && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium rounded-lg flex items-center justify-between">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            {notification}
          </span>
          <button
            onClick={() => setNotification("")}
            className="text-emerald-700 hover:text-emerald-900 font-bold cursor-pointer"
            aria-label="Dismiss message"
          >
            ✕
          </button>
        </div>
      )}

      {loadError && (
        <div className="p-3.5 bg-rose-50 border border-rose-200 text-rose-900 text-xs font-medium rounded-lg flex items-center justify-between" role="alert">
          <span>Feedback queue could not load: {loadError}</span>
          <button onClick={() => loadFeedback()} className="px-3 py-1.5 rounded-lg bg-rose-700 text-white font-bold">Retry</button>
        </div>
      )}
      {!canCall && (
        <div className="p-3.5 bg-amber-50 border border-amber-200 text-amber-900 text-xs font-semibold rounded-lg">
          Read-only: logging feedback calls needs the jobs.feedback permission, so Start Call is disabled.
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[220px] max-w-md">
          <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search customer, phone, work order or technician..."
            className="w-full pl-9 pr-3 py-2 rounded-lg border border-[#D4D4D8] text-xs bg-white focus:outline-none focus:ring-1 focus:ring-[#0D7A5F]"
          />
        </div>
        <button
          type="button"
          onClick={() => loadFeedback()}
          disabled={loading}
          className="h-8 px-3 rounded-lg border border-[#D4D4D8] bg-white text-xs font-semibold disabled:opacity-50"
        >
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {/* TWO-COLUMN ENTERPRISE LAYOUT */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* LEFT: Outbound Call Center Queue */}
        <div className="lg:col-span-2 space-y-6">
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7] flex items-center justify-between">
              <div>
                <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                  Outbound Quality Check Queue
                </h3>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  Completed jobs awaiting feedback populate here. After you log the calls, the job is sent directly to the Auditor Verification Queue for audit and approval/disapproval.
                </p>
              </div>
              <span className="text-xs font-bold text-[#0D7A5F] bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200 font-mono">
                {visibleQueue.length} Pending
              </span>
            </div>

            {loading ? (
              <div className="p-12 text-center text-xs text-[#71717A]">Loading feedback queue…</div>
            ) : loadError ? (
              <div className="p-12 text-center text-xs text-rose-700">Queue failed to load — use Retry above.</div>
            ) : visibleQueue.length === 0 ? (
              <div className="p-12 text-center text-xs text-[#71717A]">
                <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto mb-2" />
                {search.trim() ? "No queued jobs match your search." : "No jobs waiting for feedback right now."}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                      <th className="py-2.5 px-4">Customer & Phone</th>
                      <th className="py-2.5 px-4">Work Order</th>
                      <th className="py-2.5 px-4">Technician</th>
                      <th className="py-2.5 px-4 text-center">Status</th>
                      <th className="py-2.5 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {visibleQueue.map((job) => (
                      <tr key={job.id} className="hover:bg-[#FAFAFA] transition">
                        <td className="py-3 px-4">
                          <p className="font-bold text-[#18181B]">{job.customer?.name}</p>
                          <p className="text-[11px] text-[#71717A] font-mono flex items-center gap-1 mt-0.5">
                            <Phone className="w-2.5 h-2.5" />
                            {job.customer?.phone}
                          </p>
                        </td>
                        <td className="py-3 px-4 font-mono font-semibold text-[#0D7A5F]">
                          {job.jobNumber}
                        </td>
                        <td className="py-3 px-4 text-[#52525B]">
                          {job.assignedTechnician?.name || "—"}
                        </td>
                        <td className="py-3 px-4 text-center">
                          <StatusBadge status={job.status} />
                        </td>
                        <td className="py-3 px-4 text-right">
                          <button
                            type="button"
                            disabled={!canCall}
                            title={!canCall ? "Needs jobs.feedback" : undefined}
                            onClick={() => handleOpenCallDrawer(job)}
                            className="h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-semibold inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                          >
                            <PhoneCall className="w-3.5 h-3.5" />
                            Start Call
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* RIGHT: Recent Call History & Disputed Flags */}
        <div className="space-y-6">
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7]">
              <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                Recent Quality Call Log
              </h3>
              <p className="text-[11px] text-[#71717A] mt-0.5">
                Archived customer satisfaction results.
              </p>
            </div>

            <div className="divide-y divide-[#E4E4E7] max-h-[560px] overflow-y-auto">
              {allCalls.length === 0 ? (
                <p className="p-8 text-center text-xs text-[#71717A]">
                  No call logs recorded yet.
                </p>
              ) : (
                allCalls.map((call) => (
                  <div key={call.id} className="p-4 space-y-1.5 hover:bg-[#FAFAFA] transition text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-[#18181B]">
                        {call.job?.customer?.name || "Customer"}
                      </span>
                      <span className="flex items-center gap-1.5">
                        {typeof call.rating === "number" && call.rating >= 1 && call.rating <= 5 && (
                          <span
                            className="text-amber-500 text-xs tracking-tight"
                            title={`Customer rating: ${call.rating} of 5`}
                          >
                            {"★".repeat(call.rating)}
                            {"☆".repeat(5 - call.rating)}
                          </span>
                        )}
                        <StatusBadge status={call.outcome} />
                      </span>
                    </div>
                    <p className="text-[11px] text-[#71717A] font-mono">
                      WO #{call.job?.jobNumber} • {formatDateTime(call.calledAt)}
                    </p>
                    {call.remarks && (
                      <p className="text-xs text-[#27272A] bg-[#FAFAFA] p-2 rounded border border-[#E4E4E7] mt-1">
                        "{call.remarks}"
                      </p>
                    )}
                    <p className="text-[10px] text-[#71717A]">Agent: {call.calledBy}</p>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>

      {/* FEEDBACK CALL SIDE DRAWER */}
      <FeedbackCallDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        job={selectedJob}
        onFeedbackSaved={() => {
          setNotification("Feedback saved. Job moved to the Auditor queue (Pending Verification / finalize).");
          loadFeedback();
        }}
      />
    </div>
  );
}
