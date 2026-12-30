"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import PageHeader from "@/components/layout/PageHeader";
import StatusBadge from "@/components/ui/StatusBadge";
import { formatCurrency, formatDateTime, formatJobType, cn } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import { procurementActorHeaders } from "@/lib/procurementClient";
import {
  ShieldCheck,
  CheckCircle2,
  Search,
  RefreshCw,
  FileCheck,
  Undo2,
  User,
  Lock,
  AlertTriangle,
  X,
  ChevronRight,
  Eye,
  Download,
  Image as ImageIcon,
} from "lucide-react";
import ImageLightboxModal, { downloadImageFile } from "@/components/modals/ImageLightboxModal";
import JobDetailSection from "@/components/jobs/JobDetailSection";

type Checklist = {
  workConfirmed: boolean;
  paymentReconciled: boolean;
  inventoryReturned: boolean;
};

export default function AuditorVerificationPage() {
  const router = useRouter();
  const { activeRole, currentPersona, hasPermission } = useRole();
  const canVerify = hasPermission("jobs.verify");

  const [queue, setQueue] = useState<any[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  // Paginated light queue (pass5-02 P5-3): 50 rows/page, photos lazy.
  const PAGE_SIZE = 50;
  const [pageOffset, setPageOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [notification, setNotification] = useState("");

  // Photo Lightbox State
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [lightboxImages, setLightboxImages] = useState<string[]>([]);
  const [lightboxTitle, setLightboxTitle] = useState("");
  const [error, setError] = useState("");

  const [selectedJob, setSelectedJob] = useState<any>(null);
  const [showVerifyModal, setShowVerifyModal] = useState(false);
  const [showSendBackModal, setShowSendBackModal] = useState(false);
  const [sendBackNote, setSendBackNote] = useState("");
  const [disapproveTarget, setDisapproveTarget] = useState<
    "InProgress" | "AwaitingFeedback" | "CompletedPendingVerification"
  >("InProgress");
  const [isProcessing, setIsProcessing] = useState(false);
  const [checklist, setChecklist] = useState<Checklist>({
    workConfirmed: false,
    paymentReconciled: false,
    inventoryReturned: false,
  });

  const actorHeaders = useCallback(() => {
    return procurementActorHeaders(
      activeRole || "anonymous",
      currentPersona?.name,
      currentPersona?.id
    );
  }, [activeRole, currentPersona]);

  const loadSeq = useRef(0);
  const loadQueue = useCallback(async () => {
    if (!canVerify) {
      setLoading(false);
      return;
    }
    const seq = ++loadSeq.current;
    try {
      setLoading(true);
      setError("");
      const params = new URLSearchParams();
      params.set("limit", String(PAGE_SIZE));
      params.set("offset", String(pageOffset));
      if (search.trim()) params.set("search", search.trim());
      const res = await fetch(`/api/jobs/verification?${params.toString()}`, {
        headers: actorHeaders(),
      });
      const data = await res.json();
      if (seq !== loadSeq.current) return; // stale response, a newer load owns the screen
      if (!res.ok) throw new Error(data.error || "Failed to load verification queue");
      setQueue(Array.isArray(data.queue) ? data.queue : []);
      setPendingCount(Number(data.pendingCount) || 0);
      setTotal(Number(data.total ?? data.pendingCount) || 0);
    } catch (e: any) {
      if (seq !== loadSeq.current) return;
      setError(e.message || "Failed to load queue");
      setQueue([]);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [actorHeaders, canVerify, search, pageOffset]);

  // Debounced: typing in search must not fire a heavy queue load per
  // keystroke (pass4 D-19 loading/badge mismatch).
  useEffect(() => {
    const t = setTimeout(() => loadQueue(), search ? 350 : 0);
    return () => clearTimeout(t);
  }, [loadQueue, search]);

  const jobTotal = (job: any) => {
    const items = job.items || [];
    let total = 0;
    for (const it of items) {
      const qty = it.quantityActual ?? it.quantityPlanned ?? 0;
      total += qty * (it.unitRate || 0);
    }
    return Math.max(0, total - (job.discountAmount || 0));
  };

  const openVerify = (job: any) => {
    setSelectedJob(job);
    // Queue rows are light (no base64 photos, pass5-02 P5-3): fetch this
    // job's completion photos only, then merge into the modal state.
    if (!job.completionPhotos) {
      fetch(`/api/jobs/verification?photosFor=${encodeURIComponent(job.id)}`, {
        headers: actorHeaders(),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d?.completionPhotos) {
            setSelectedJob((prev: any) =>
              prev && prev.id === job.id ? { ...prev, completionPhotos: d.completionPhotos } : prev
            );
          }
        })
        .catch(() => undefined);
    }
    setChecklist({
      workConfirmed: false,
      paymentReconciled: false,
      inventoryReturned: false,
    });
    setShowVerifyModal(true);
  };

  const openSendBack = (job: any) => {
    setSelectedJob(job);
    setSendBackNote("");
    setDisapproveTarget("InProgress");
    setShowSendBackModal(true);
  };

  const handleVerify = async () => {
    if (!selectedJob) return;
    if (
      !checklist.workConfirmed ||
      !checklist.paymentReconciled ||
      !checklist.inventoryReturned
    ) {
      alert("All 3 checklist items must be confirmed to verify the job.");
      return;
    }
    try {
      setIsProcessing(true);
      const res = await fetch(`/api/jobs/${selectedJob.id}`, {
        method: "PATCH",
        headers: actorHeaders(),
        body: JSON.stringify({
          action: "verify",
          checklist,
          actor: currentPersona?.name || "Auditor",
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Verify failed");
      setShowVerifyModal(false);
      setNotification(
        `Job ${selectedJob.jobNumber} audited and approved successfully (Marked Verified).`
      );
      await loadQueue();
    } catch (e: any) {
      alert(e.message);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleSendBack = async () => {
    if (!selectedJob) return;
    if (!sendBackNote.trim()) {
      alert("A disapproval note / reason is required.");
      return;
    }
    try {
      setIsProcessing(true);
      const res = await fetch(`/api/jobs/${selectedJob.id}`, {
        method: "PATCH",
        headers: actorHeaders(),
        body: JSON.stringify({
          action: "send_back",
          note: sendBackNote.trim(),
          targetStatus: disapproveTarget,
          actor: currentPersona?.name || "Auditor",
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Disapproval failed");
      setShowSendBackModal(false);
      setNotification(
        `Job ${selectedJob.jobNumber} disapproved by auditor and routed to ${
          disapproveTarget === "InProgress"
            ? "Technician (In Progress for Rework)"
            : disapproveTarget === "AwaitingFeedback"
            ? "Call Center (Awaiting Feedback Re-Check)"
            : "Accounting Hold (Disputed)"
        }.`
      );
      await loadQueue();
    } catch (e: any) {
      alert(e.message);
    } finally {
      setIsProcessing(false);
    }
  };

  if (!canVerify) {
    return (
      <div className="max-w-3xl mx-auto p-8">
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-6 text-sm text-amber-950">
          <p className="font-bold flex items-center gap-2">
            <AlertTriangle className="w-4 h-4" />
            Access restricted
          </p>
          <p className="mt-2 text-xs">
            Auditor Verification requires the <code className="font-mono">jobs.verify</code>{" "}
            permission (auditor / admin).
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      <PageHeader
        breadcrumbs={[
          { label: "Jobs", href: "/jobs" },
          { label: "Auditor Verification" },
        ]}
        title="Auditor Verification Queue"
        subtitle="Completed jobs awaiting auditor checklist approval (verification finalizes first when needed)."
        badge={
          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200">
            <ShieldCheck className="w-3.5 h-3.5 text-[#0D7A5F]" />
            {pendingCount} Pending
          </span>
        }
        actions={
          <button
            type="button"
            onClick={() => loadQueue()}
            className="h-8 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#FAFAFA] text-xs font-semibold text-[#3F3F46] inline-flex items-center gap-1.5"
          >
            <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} />
            Refresh
          </button>
        }
      />

      {notification && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium rounded-lg flex items-center justify-between">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            {notification}
          </span>
          <button
            type="button"
            onClick={() => setNotification("")}
            className="text-emerald-700 hover:text-emerald-900 font-bold"
            aria-label="Dismiss"
          >
            ×
          </button>
        </div>
      )}

      {error && (
        <div className="p-3.5 bg-rose-50 border border-rose-200 text-rose-900 text-xs font-medium rounded-lg">
          {error}
        </div>
      )}

      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
              Awaiting Auditor Action
            </h3>
            <p className="text-[11px] text-[#71717A] mt-0.5">
              Work orders with completed Call Center feedback awaiting audit inspection.
              Auditor verifies workmanship, customer remarks, and line items to Approve or Disapprove.
            </p>
          </div>
          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[#A1A1AA] pointer-events-none" />
            <input
              type="search"
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPageOffset(0); }}
              placeholder="Search job / customer…"
              className="w-full h-8 pl-9 pr-3 rounded-lg border border-[#E4E4E7] bg-white text-xs focus:outline-none focus:ring-2 focus:ring-[#0D7A5F]"
            />
          </div>
        </div>

        {loading ? (
          <div className="p-12 text-center text-xs text-[#71717A]">Loading verification queue…</div>
        ) : queue.length === 0 ? (
          <div className="p-12 text-center text-xs text-[#71717A]">
            <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto mb-2" />
            No jobs awaiting verification.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                  <th className="py-2.5 px-4">Work Order</th>
                  <th className="py-2.5 px-4">Customer</th>
                  <th className="py-2.5 px-4">Technician</th>
                  <th className="py-2.5 px-4">Type</th>
                  <th className="py-2.5 px-4">Call Center Feedback</th>
                  <th className="py-2.5 px-4 text-right">Amount</th>
                  <th className="py-2.5 px-4 text-center">Status</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7]">
                {queue.map((job) => {
                  const latestCall = job.feedbackCalls?.[0];
                  return (
                    <tr key={job.id} className="hover:bg-[#FAFAFA] transition">
                      <td className="py-3 px-4">
                        <Link
                          href={`/jobs/${job.id}`}
                          className="font-mono font-semibold text-[#0D7A5F] hover:underline inline-flex items-center gap-1"
                        >
                          {job.jobNumber}
                          <ChevronRight className="w-3 h-3" />
                        </Link>
                        {job.manualJobNumber && (
                          <p className="text-[10px] text-[#71717A] mt-0.5">Manual: {job.manualJobNumber}</p>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <p className="font-bold text-[#18181B]">{job.customer?.name}</p>
                        <p className="text-[11px] text-[#71717A] font-mono">{job.customer?.phone}</p>
                      </td>
                      <td className="py-3 px-4 text-[#52525B]">
                        <span className="inline-flex items-center gap-1">
                          <User className="w-3 h-3 text-[#A1A1AA]" />
                          {job.assignedTechnician?.name || "—"}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-[#52525B]">{formatJobType(job.jobType) || job.jobType}</td>
                      <td className="py-3 px-4 text-[#52525B]">
                        {latestCall ? (
                          <div className="space-y-1">
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold",
                                latestCall.customerSatisfaction === "Dissatisfied" ||
                                  latestCall.customerSatisfaction === "Poor"
                                  ? "bg-rose-50 text-rose-800 border border-rose-200"
                                  : "bg-emerald-50 text-emerald-800 border border-emerald-200"
                              )}
                            >
                              ✓ {latestCall.customerSatisfaction || latestCall.outcome || "Feedback Logged"}{latestCall.rating ? ` · ${latestCall.rating}/5` : ""}
                            </span>
                            {(latestCall.customerRemarks || latestCall.remarks) && (
                              <p
                                className="text-[10px] text-[#71717A] line-clamp-1 italic max-w-xs"
                                title={latestCall.customerRemarks || latestCall.remarks}
                              >
                                &ldquo;{latestCall.customerRemarks || latestCall.remarks}&rdquo;
                              </p>
                            )}
                          </div>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[10px] text-[#71717A]">
                            <Lock className="w-3 h-3 text-[#A1A1AA]" />
                            {job.finalizedAt ? formatDateTime(job.finalizedAt) : "Awaiting Call"}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-semibold text-[#18181B]">
                        {formatCurrency(jobTotal(job))}
                      </td>
                      <td className="py-3 px-4 text-center">
                        <StatusBadge status={job.status} />
                      </td>
                      <td className="py-3 px-4 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => openVerify(job)}
                            className="h-8 px-2.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-[11px] font-semibold inline-flex items-center gap-1 transition shadow-xs"
                          >
                            <FileCheck className="w-3.5 h-3.5" />
                            Approve
                          </button>
                          <button
                            type="button"
                            onClick={() => openSendBack(job)}
                            className="h-8 px-2.5 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 text-rose-950 text-[11px] font-semibold inline-flex items-center gap-1 transition"
                          >
                            <Undo2 className="w-3.5 h-3.5" />
                            Disapprove
                          </button>
                          <button
                            type="button"
                            onClick={() => router.push(`/jobs/${job.id}`)}
                            className="h-8 px-2.5 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#FAFAFA] text-[#3F3F46] text-[11px] font-semibold"
                          >
                            Audit Detail
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {total > PAGE_SIZE && (
        <div className="flex items-center justify-between text-xs text-[#52525B]">
          <span>
            Showing {queue.length ? pageOffset + 1 : 0}–{pageOffset + queue.length} of {total} awaiting verification
          </span>
          <span className="inline-flex gap-2">
            <button
              type="button"
              disabled={loading || pageOffset === 0}
              onClick={() => setPageOffset(Math.max(0, pageOffset - PAGE_SIZE))}
              className="h-8 px-3 rounded-lg border border-[#E4E4E7] bg-white font-semibold disabled:opacity-50"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={loading || pageOffset + queue.length >= total}
              onClick={() => setPageOffset(pageOffset + PAGE_SIZE)}
              className="h-8 px-3 rounded-lg border border-[#E4E4E7] bg-white font-semibold disabled:opacity-50"
            >
              Next
            </button>
          </span>
        </div>
      )}

      {/* VERIFY MODAL */}
      {showVerifyModal && selectedJob && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white rounded-xl max-w-2xl w-full p-6 space-y-4 shadow-xl border border-[#E4E4E7] max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                <FileCheck className="w-4 h-4 text-[#0D7A5F]" />
                Auditor Approve — {selectedJob.jobNumber}
              </h3>
              <button type="button" onClick={() => setShowVerifyModal(false)} className="p-1 rounded-md hover:bg-[#F4F4F5]">
                <X className="w-4 h-4 text-[#71717A]" />
              </button>
            </div>
            <p className="text-xs text-[#52525B]">
              Verify that the call center feedback was satisfactory, photos are verified, and ledger items match.
              Upon approval, the work order is marked <strong>Verified</strong> with audit sign-off.
            </p>

            {/* Full job detail (client batch 2026-12-12): the auditor sees
                the same complete picture as the feedback caller — work
                done, items installed, money taken, stock, timeline. */}
            <JobDetailSection jobId={selectedJob.id} />

            {/* Completion Photos Inspection Card */}
            {(() => {
              let photos: string[] = [];
              try {
                if (typeof selectedJob.completionPhotos === "string" && selectedJob.completionPhotos.trim()) {
                  const p = JSON.parse(selectedJob.completionPhotos);
                  if (Array.isArray(p)) photos = p.filter((x) => typeof x === "string");
                }
              } catch {
                photos = [];
              }
              if (photos.length === 0) return null;
              return (
                <div className="p-3 bg-[#FAFAFA] rounded-xl border border-[#E4E4E7] space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-1.5">
                      <ImageIcon className="w-3.5 h-3.5 text-[#0D7A5F]" />
                      Completion Photos ({photos.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        photos.forEach((src, idx) => {
                          setTimeout(() => {
                            downloadImageFile(src, `job-${selectedJob.jobNumber}-proof-${idx + 1}.png`);
                          }, idx * 250);
                        });
                      }}
                      className="text-[11px] font-semibold text-[#0D7A5F] hover:underline inline-flex items-center gap-1 transition"
                      title="Download all proof photos"
                    >
                      <Download className="w-3 h-3" />
                      Download All
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {photos.map((src, i) => (
                      <div
                        key={i}
                        className="group relative w-16 h-16 rounded-lg overflow-hidden border border-[#E4E4E7] hover:border-[#0D7A5F] cursor-pointer shadow-2xs"
                        onClick={() => {
                          setLightboxImages(photos);
                          setLightboxIndex(i);
                          setLightboxTitle(`Job #${selectedJob.jobNumber} — Inspection Photos`);
                          setLightboxOpen(true);
                        }}
                        title={`Click to view Photo #${i + 1}`}
                      >
                        <img src={src} alt={`Proof ${i + 1}`} className="w-full h-full object-cover group-hover:scale-105 transition" />
                        <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 flex items-center justify-center gap-1 transition">
                          <Eye className="w-3.5 h-3.5 text-white" />
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              downloadImageFile(src, `job-${selectedJob.jobNumber}-proof-${i + 1}.png`);
                            }}
                            className="p-0.5 rounded bg-[#0D7A5F] text-white hover:bg-[#0A624C]"
                            title="Download photo"
                          >
                            <Download className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            <div className="space-y-3 bg-[#FAFAFA] p-4 rounded-lg border border-[#E4E4E7]">
              {(
                [
                  ["workConfirmed", "1. Work Confirmed Physically & Photos Inspected"],
                  ["paymentReconciled", "2. Customer Payment Reconciled by Accounts"],
                  ["inventoryReturned", "3. Unused Materials / Old Parts Returned to Warehouse"],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex items-start gap-3 cursor-pointer text-xs font-semibold text-[#18181B]">
                  <input
                    type="checkbox"
                    checked={checklist[key]}
                    onChange={(e) => setChecklist({ ...checklist, [key]: e.target.checked })}
                    className="w-4 h-4 mt-0.5 rounded border-[#D4D4D8] accent-[#0D7A5F]"
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
              <button type="button" onClick={() => setShowVerifyModal(false)} className="px-3 py-1.5 text-xs text-[#71717A] rounded-lg hover:bg-[#F4F4F5]">
                Cancel
              </button>
              <button
                type="button"
                disabled={isProcessing}
                onClick={handleVerify}
                className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold"
              >
                Approve & Mark Verified
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DISAPPROVE / SEND BACK MODAL */}
      {showSendBackModal && selectedJob && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white rounded-xl max-w-md w-full p-6 space-y-4 shadow-xl border border-[#E4E4E7]">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                <Undo2 className="w-4 h-4 text-rose-700" />
                Disapprove Work Order #{selectedJob.jobNumber}
              </h3>
              <button type="button" onClick={() => setShowSendBackModal(false)} className="p-1 rounded-md hover:bg-[#F4F4F5]">
                <X className="w-4 h-4 text-[#71717A]" />
              </button>
            </div>
            <p className="text-xs text-[#52525B]">
              Audit objection: Disapproving this job marks its quality flag as disputed and routes it back
              for correction. Select the remediation destination:
            </p>
            <div className="space-y-2">
              <label className="text-xs font-semibold text-[#18181B] block">
                Routing Destination *
              </label>
              <div className="grid grid-cols-1 gap-2">
                <label className={cn(
                  "flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer text-xs transition",
                  disapproveTarget === "InProgress" ? "border-amber-500 bg-amber-50/60 font-semibold" : "border-[#E4E4E7] bg-white"
                )}>
                  <input
                    type="radio"
                    name="disapproveTarget"
                    checked={disapproveTarget === "InProgress"}
                    onChange={() => setDisapproveTarget("InProgress")}
                    className="mt-0.5 accent-amber-600"
                  />
                  <div>
                    <span className="text-[#18181B] block font-medium">Technician Rework (In Progress)</span>
                    <span className="text-[11px] text-[#71717A]">Send back to assigned technician to re-do work or take required photos.</span>
                  </div>
                </label>
                <label className={cn(
                  "flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer text-xs transition",
                  disapproveTarget === "AwaitingFeedback" ? "border-amber-500 bg-amber-50/60 font-semibold" : "border-[#E4E4E7] bg-white"
                )}>
                  <input
                    type="radio"
                    name="disapproveTarget"
                    checked={disapproveTarget === "AwaitingFeedback"}
                    onChange={() => setDisapproveTarget("AwaitingFeedback")}
                    className="mt-0.5 accent-amber-600"
                  />
                  <div>
                    <span className="text-[#18181B] block font-medium">Call Center Re-Check (Awaiting Feedback)</span>
                    <span className="text-[11px] text-[#71717A]">Return to call center queue for customer follow-up or re-clarification.</span>
                  </div>
                </label>
                <label className={cn(
                  "flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer text-xs transition",
                  disapproveTarget === "CompletedPendingVerification" ? "border-amber-500 bg-amber-50/60 font-semibold" : "border-[#E4E4E7] bg-white"
                )}>
                  <input
                    type="radio"
                    name="disapproveTarget"
                    checked={disapproveTarget === "CompletedPendingVerification"}
                    onChange={() => setDisapproveTarget("CompletedPendingVerification")}
                    className="mt-0.5 accent-amber-600"
                  />
                  <div>
                    <span className="text-[#18181B] block font-medium">Accounting / Audit Hold (Disputed Flag)</span>
                    <span className="text-[11px] text-[#71717A]">Hold in verification queue with Disputed flag for management review.</span>
                  </div>
                </label>
              </div>
            </div>
            <div>
              <label className="text-xs font-semibold text-[#18181B] block mb-1">
                Disapproval Reason / Auditor Notes *
              </label>
              <textarea
                value={sendBackNote}
                onChange={(e) => setSendBackNote(e.target.value)}
                rows={3}
                required
                placeholder="Explain what failed audit check (e.g., photo mismatch, complaint unresolved, billing discrepancy)..."
                className="w-full p-2.5 rounded-lg border border-[#D4D4D8] bg-[#F4F4F5] text-xs focus:bg-white focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
              <button type="button" onClick={() => setShowSendBackModal(false)} className="px-3 py-1.5 text-xs text-[#71717A] rounded-lg hover:bg-[#F4F4F5]">
                Cancel
              </button>
              <button
                type="button"
                disabled={isProcessing}
                onClick={handleSendBack}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold"
              >
                Confirm Disapproval
              </button>
            </div>
          </div>
        </div>
      )}

      {/* FULLSCREEN AUDITOR PHOTO LIGHTBOX */}
      <ImageLightboxModal
        isOpen={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        images={lightboxImages}
        initialIndex={lightboxIndex}
        title={lightboxTitle || "Job Inspection Photos"}
        filePrefix="audit-proof"
      />
    </div>
  );
}