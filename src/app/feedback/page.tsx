"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { Dot, Empty, look, Meter, Status } from "@/components/ui/Look";
import PageHeader from "@/components/layout/PageHeader";
import FeedbackCallDrawer from "@/components/drawers/FeedbackCallDrawer";
import { formatDateTime } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import { CheckCircle2, PhoneCall, PhoneMissed, RefreshCw, Search, Star } from "lucide-react";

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

  const calledToday = allCalls.filter((c) => new Date(c.calledAt).toDateString() === new Date().toDateString()).length;

  return (
    <div className="space-y-5 max-w-7xl mx-auto">
      {/* Enterprise Page Header */}
      <PageHeader
        clean
        title="Call Center & Quality Feedback"
        subtitle="Call the customer and technician, write remarks, then the job goes to the Auditor."
        badge={<Dot tone="green">Active queue</Dot>}
      />

      {notification && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 text-[13px] font-medium rounded-lg flex items-center justify-between">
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
        <div className="p-3.5 bg-rose-50 border border-rose-200 text-rose-900 text-[13px] font-medium rounded-lg flex items-center justify-between" role="alert">
          <span>Feedback queue could not load: {loadError}</span>
          <button onClick={() => loadFeedback()} className="px-3 py-1.5 rounded-lg bg-rose-700 text-white font-bold">Retry</button>
        </div>
      )}
      {!canCall && (
        <div className="p-3.5 bg-amber-50 border border-amber-200 text-amber-900 text-[13px] font-semibold rounded-lg">
          You can see the queue but not log calls. Ask an admin for the feedback permission.
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-md">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#71717A]" />
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search the queue" placeholder="Search customer, phone, work order or technician" className={`${look.input} !h-9 !pl-9`} />
        </div>
        <button type="button" onClick={() => loadFeedback()} disabled={loading} className={look.btn}>
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} /> Refresh
        </button>
      </div>

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_300px]">
        <section className={`${look.panel} overflow-hidden`}>
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
            <h2 className={look.title}>Quality check queue</h2>
            <span className="flex items-center gap-3 text-[13px] text-[#52525B]">
              {calledToday} called today, {queue.length} left
              <Meter className="!w-28" label="Called today" value={(calledToday / Math.max(1, calledToday + queue.length)) * 100} />
            </span>
          </div>
          {loading ? (
            <Empty title="Loading the queue..." />
          ) : loadError ? (
            <Empty title="The queue did not load">Use Retry above.</Empty>
          ) : visibleQueue.length === 0 ? (
            <Empty icon={<CheckCircle2 />} title={search.trim() ? "No queued jobs match your search" : "No jobs waiting for feedback right now"} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr>
                    <th className={look.th}>Customer</th>
                    <th className={look.th}>Work order</th>
                    <th className={look.th}>Technician</th>
                    <th className={look.th}>Status</th>
                    <th className={look.th}><span className="sr-only">Action</span></th>
                  </tr>
                </thead>
                <tbody>
                  {visibleQueue.map((job) => (
                    <tr key={job.id} className={look.row}>
                      <td className={look.td}>
                        <span className="block font-medium text-[#18181B]">{job.customer?.name}</span>
                        <span className="block text-[13px] tabular-nums text-[#63636B]">{job.customer?.phone}</span>
                      </td>
                      <td className={look.td}><Link href={`/jobs/${job.id}`} className={look.link}>{job.jobNumber}</Link></td>
                      <td className={look.td}>{job.assignedTechnician?.name || "\u2014"}</td>
                      <td className={look.td}><Status status={job.status} /></td>
                      <td className={`${look.td} text-right`}>
                        <button type="button" disabled={!canCall} title={!canCall ? "You need permission to log feedback calls" : undefined} onClick={() => handleOpenCallDrawer(job)} className={look.primary}>
                          <PhoneCall className="h-4 w-4" /> Start Call
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className={look.panel}>
          <h2 className={`${look.title} px-5 py-4`}>Recent call log</h2>
          {allCalls.length === 0 ? (
            <Empty icon={<PhoneMissed />} title="No calls recorded yet" className="pb-12 pt-6">Finished calls and their results show here.</Empty>
          ) : (
            <div className="max-h-[560px] overflow-y-auto">
              {allCalls.map((call) => (
                <div key={call.id} className="border-t border-[#F0F1F4] px-5 py-3">
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-sm font-medium text-[#18181B]">{call.job?.customer?.name || "Customer"}</span>
                    <Status status={call.outcome} />
                  </div>
                  <p className="text-[13px] text-[#63636B]">{call.job?.jobNumber}, {formatDateTime(call.calledAt)}</p>
                  {typeof call.rating === "number" && call.rating >= 1 && call.rating <= 5 && (
                    <span className="mt-1 flex gap-0.5" role="img" aria-label={`Customer rating: ${call.rating} of 5`}>
                      {[1, 2, 3, 4, 5].map((n) => <Star key={n} aria-hidden className={`h-3.5 w-3.5 ${n <= call.rating ? "fill-[#E59A1C] text-[#E59A1C]" : "text-[#C9CCD4]"}`} />)}
                    </span>
                  )}
                  {call.remarks && <p className="mt-1 text-sm text-[#27272A]">{call.remarks}</p>}
                  <p className="mt-0.5 text-[13px] text-[#63636B]">Called by {call.calledBy}</p>
                </div>
              ))}
            </div>
          )}
        </section>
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
