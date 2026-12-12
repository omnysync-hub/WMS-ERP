"use client";

import React, { useEffect, useState } from "react";
import { formatCurrency, formatDateTime, formatJobType } from "@/lib/utils";
import { jobStageLabel } from "@/lib/jobStatus";
import {
  AlertTriangle,
  Banknote,
  ClipboardList,
  Clock,
  Image as ImageIcon,
  MapPin,
  Package,
  Phone,
  Receipt,
  Wrench,
} from "lucide-react";
import ImageLightboxModal from "@/components/modals/ImageLightboxModal";

/**
 * Full read-only job detail (client complaint 2026-12-12): everything
 * the feedback caller / auditor needs in front of them — what work was
 * done, what the technician installed, how much money was taken.
 * Shared by the Call Center Feedback drawer and the Auditor
 * Verification modal; data from GET /api/feedback/job-detail (same
 * permission gate as the feedback queue).
 */
export default function JobDetailSection({ jobId }: { jobId: string }) {
  const [detail, setDetail] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setLoading(true);
        setError("");
        const res = await fetch(`/api/feedback/job-detail?jobId=${encodeURIComponent(jobId)}`);
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error || "Could not load the job detail.");
        if (!cancelled) setDetail(json);
      } catch (e: any) {
        if (!cancelled) setError(e?.message || "Could not load the job detail.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [jobId]);

  if (loading) {
    return (
      <div className="p-4 rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] text-xs text-[#71717A] flex items-center gap-2">
        <div className="w-4 h-4 border-2 border-[#0D7A5F] border-t-transparent rounded-full animate-spin" />
        Loading full job detail…
      </div>
    );
  }
  if (error || !detail) {
    return (
      <div className="p-3 rounded-xl border border-rose-200 bg-rose-50 text-xs text-rose-800 flex items-center gap-2">
        <AlertTriangle className="w-4 h-4 shrink-0" />
        {error || "Job detail unavailable."}
      </div>
    );
  }

  const { job, items, totals, settlements, stock, expenseClaims, timeline, feedbackCalls, photos } =
    detail;
  const services = items.filter((i: any) => i.isService);
  const materials = items.filter((i: any) => !i.isService);
  const expenseTotal = expenseClaims.reduce((s: number, c: any) => s + (c.amount || 0), 0);
  const commissionTotal = expenseClaims
    .filter((c: any) => c.category === "Commission" || c.source === "auto_commission")
    .reduce((s: number, c: any) => s + (c.amount || 0), 0);

  const sectionTitle = (icon: React.ReactNode, title: string) => (
    <h4 className="text-[11px] font-bold uppercase tracking-wider text-[#18181B] flex items-center gap-1.5">
      {icon}
      {title}
    </h4>
  );

  const itemRows = (rows: any[]) =>
    rows.length === 0 ? (
      <p className="text-[11px] text-[#71717A] italic">None recorded.</p>
    ) : (
      <div className="divide-y divide-[#F4F4F5]">
        {rows.map((it: any) => (
          <div key={it.id} className="py-1.5 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="font-medium text-zinc-900 leading-snug">{it.description}</p>
              <p className="text-[10px] text-[#71717A]">
                Qty {it.quantityActual ?? it.quantityPlanned}
                {it.quantityActual != null && it.quantityActual !== it.quantityPlanned
                  ? ` (planned ${it.quantityPlanned})`
                  : ""}{" "}
                × {formatCurrency(it.unitRate)}
              </p>
            </div>
            <span className="font-mono font-bold text-zinc-900 whitespace-nowrap">
              {formatCurrency(it.lineAmount)}
            </span>
          </div>
        ))}
      </div>
    );

  return (
    <div className="space-y-4 text-xs">
      {/* Customer, site, technician */}
      <div className="p-3 bg-[#F4F4F5] rounded-xl border border-[#E4E4E7] space-y-1">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <p className="font-bold text-[#1A1D1F]">{job.customer?.name}</p>
          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-white border border-[#E4E4E7] text-zinc-800">
            {jobStageLabel(job.status)}
          </span>
        </div>
        <p className="text-[11px] text-[#52525B] flex items-center gap-1">
          <Phone className="w-3 h-3 text-[#A1A1AA]" />
          Customer:{" "}
          <a href={`tel:${job.customer?.phone}`} className="font-semibold text-[#0D7A5F] underline">
            {job.customer?.phone}
          </a>
          {job.technician?.phone ? (
            <>
              {" "}· Technician {job.technician.name}:{" "}
              <a href={`tel:${job.technician.phone}`} className="font-semibold text-[#0D7A5F] underline">
                {job.technician.phone}
              </a>
            </>
          ) : (
            <> · Technician: {job.technician?.name || "Unassigned"}</>
          )}
        </p>
        {job.customer?.addressText && (
          <p className="text-[11px] text-[#52525B] flex items-start gap-1">
            <MapPin className="w-3 h-3 text-[#A1A1AA] mt-0.5 shrink-0" />
            {job.customer.addressText}
          </p>
        )}
        <p className="text-[11px] text-[#52525B]">
          Service booked: <strong>{formatJobType(job.jobType)}</strong> · Created{" "}
          {formatDateTime(job.createdAt)}
          {job.careOfPartyName ? <> · Care of: {job.careOfPartyName}</> : null}
          {job.isFoc ? (
            <>
              {" "}· <strong>FOC job</strong>
              {job.focReason ? ` (${job.focReason})` : ""} — customer pays nothing
            </>
          ) : job.paymentCollectionMode === "office" ? (
            <> · Office-collected payment</>
          ) : (
            <> · Technician collects payment</>
          )}
        </p>
        {job.remarks && (
          <p className="text-[11px] text-zinc-800 bg-white border border-[#E4E4E7] rounded px-2 py-1.5 mt-1">
            <span className="font-bold">Job remarks:</span> {job.remarks}
          </p>
        )}
      </div>

      {/* Work done: services + materials installed */}
      <div className="p-3 rounded-xl border border-[#E4E4E7] bg-white space-y-3">
        <div>
          {sectionTitle(<Wrench className="w-3.5 h-3.5 text-[#0D7A5F]" />, "Services done")}
          <div className="mt-1.5">{itemRows(services)}</div>
        </div>
        <div>
          {sectionTitle(<Package className="w-3.5 h-3.5 text-amber-700" />, "Materials / items installed")}
          <div className="mt-1.5">{itemRows(materials)}</div>
        </div>
      </div>

      {/* Money */}
      <div className="p-3 rounded-xl border border-emerald-200 bg-emerald-50/50 space-y-1.5">
        {sectionTitle(<Banknote className="w-3.5 h-3.5 text-[#0D7A5F]" />, "Charges & money taken")}
        <div className="space-y-0.5 text-[11px] text-zinc-800">
          <div className="flex justify-between">
            <span>Total charges</span>
            <span className="font-mono font-semibold">{formatCurrency(totals.gross)}</span>
          </div>
          {totals.discount > 0 && (
            <div className="flex justify-between">
              <span>Discount{job.discountReason ? ` (${job.discountReason})` : ""}</span>
              <span className="font-mono font-semibold">− {formatCurrency(totals.discount)}</span>
            </div>
          )}
          <div className="flex justify-between border-t border-emerald-200/70 pt-1">
            <span className="font-bold">Payable</span>
            <span className="font-mono font-black">{formatCurrency(totals.net)}</span>
          </div>
          <div className="flex justify-between">
            <span>Collected from customer (hisaab)</span>
            <span className="font-mono font-bold text-[#0D7A5F]">
              {formatCurrency(totals.amountCollected)}
            </span>
          </div>
          <div className="flex justify-between">
            <span>Balance due</span>
            <span className={`font-mono font-bold ${totals.balanceDue > 0 ? "text-rose-700" : "text-zinc-800"}`}>
              {formatCurrency(totals.balanceDue)}
            </span>
          </div>
          {job.isFoc && (
            <div className="flex justify-between">
              <span>Received from referring company</span>
              <span className="font-mono font-semibold">{formatCurrency(job.focAmountReceived || 0)}</span>
            </div>
          )}
        </div>
        {settlements.length > 0 ? (
          <div className="pt-1.5 border-t border-emerald-200/70 space-y-1">
            {settlements.map((s: any) => (
              <p key={s.id} className="text-[10px] text-[#52525B]">
                {formatDateTime(s.settledAt)} · {s.status === "field_reported" ? "Technician reported" : "Accountant confirmed"} by{" "}
                {s.settledBy}: collected {formatCurrency(s.amountCollected)} of{" "}
                {formatCurrency(s.amountExpected)}
                {s.balanceDue > 0 ? ` · short ${formatCurrency(s.balanceDue)}` : " · full"}
                {s.depositAccount ? ` · deposited to ${s.depositAccount}` : ""}
              </p>
            ))}
          </div>
        ) : (
          <p className="text-[10px] text-[#71717A] italic pt-1">
            No hisaab settlement recorded yet — collection not confirmed by accounts.
          </p>
        )}
      </div>

      {/* Stock issued / used / returned */}
      <div className="p-3 rounded-xl border border-[#E4E4E7] bg-white space-y-2">
        {sectionTitle(<Package className="w-3.5 h-3.5 text-amber-700" />, "Stock issued, used & returned")}
        {materials.length === 0 && stock.returns.length === 0 ? (
          <p className="text-[11px] text-[#71717A] italic">No stock lines on this job.</p>
        ) : (
          <>
            {materials.map((it: any) => (
              <p key={it.id} className="text-[11px] text-zinc-800">
                {it.description}: issued {it.quantityPlanned} · used{" "}
                {it.quantityActual ?? it.quantityPlanned}
              </p>
            ))}
            {stock.returns.map((r: any) => (
              <p key={r.id} className="text-[11px] text-zinc-800">
                Returned: {r.item} × {r.qtyReturned}
                {r.acknowledgedAt
                  ? ` · acknowledged by ${r.acknowledgedBy || "storekeeper"} ${formatDateTime(r.acknowledgedAt)}`
                  : " · awaiting storekeeper acknowledgement"}
              </p>
            ))}
            {stock.blocked ? (
              <p className="text-[11px] font-bold text-rose-800 bg-rose-50 border border-rose-200 rounded px-2 py-1.5 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                Stock not returned:{" "}
                {stock.outstanding.map((o: any) => `${o.description} (${o.qty})`).join(", ")} —
                expense clearance locked.
              </p>
            ) : (
              materials.length > 0 && (
                <p className="text-[11px] font-semibold text-emerald-800">
                  All leftover stock accounted for.
                </p>
              )
            )}
          </>
        )}
      </div>

      {/* Technician expenses & commission */}
      {expenseClaims.length > 0 && (
        <div className="p-3 rounded-xl border border-[#E4E4E7] bg-white space-y-1.5">
          {sectionTitle(<Receipt className="w-3.5 h-3.5 text-amber-700" />, "Technician expenses & commission")}
          {expenseClaims.map((c: any) => (
            <div key={c.id} className="flex items-start justify-between gap-3 text-[11px]">
              <span className="min-w-0">
                <span className="font-semibold text-zinc-900">{c.category || "General"}</span>{" "}
                <span className="text-[#52525B]">{c.note}</span>{" "}
                <span className="text-[10px] font-bold text-[#71717A] uppercase">{c.status}</span>
              </span>
              <span className="font-mono font-semibold whitespace-nowrap">{formatCurrency(c.amount)}</span>
            </div>
          ))}
          <p className="text-[10px] text-[#71717A] pt-1 border-t border-[#F4F4F5]">
            Total claims {formatCurrency(expenseTotal)}
            {commissionTotal > 0 ? ` · of which commission ${formatCurrency(commissionTotal)}` : ""}
          </p>
        </div>
      )}

      {/* Completion photos */}
      {photos.length > 0 && (
        <div className="p-3 rounded-xl border border-[#E4E4E7] bg-white space-y-2">
          {sectionTitle(
            <ImageIcon className="w-3.5 h-3.5 text-[#0D7A5F]" />,
            `Completion photos (${photos.length})`
          )}
          <div className="flex flex-wrap gap-2">
            {photos.map((src: string, i: number) => (
              <button
                key={i}
                type="button"
                onClick={() => {
                  setLightboxIndex(i);
                  setLightboxOpen(true);
                }}
                className="w-16 h-16 rounded-lg overflow-hidden border border-[#E4E4E7] hover:border-[#0D7A5F] transition"
                title={`View photo ${i + 1}`}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={src} alt={`Completion proof ${i + 1}`} className="w-full h-full object-cover" />
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Previous feedback calls */}
      {feedbackCalls.length > 0 && (
        <div className="p-3 rounded-xl border border-[#E4E4E7] bg-white space-y-1.5">
          {sectionTitle(<ClipboardList className="w-3.5 h-3.5 text-[#0D7A5F]" />, "Previous feedback calls")}
          {feedbackCalls.map((c: any) => (
            <p key={c.id} className="text-[11px] text-zinc-800">
              {formatDateTime(c.calledAt)} · {c.calledBy} · <strong>{c.outcome}</strong>
              {c.rating ? ` · ${"★".repeat(c.rating)}` : ""}
              {c.remarks ? <span className="block text-[#52525B]">“{c.remarks}”</span> : null}
            </p>
          ))}
        </div>
      )}

      {/* Timeline */}
      {timeline.length > 0 && (
        <div className="p-3 rounded-xl border border-[#E4E4E7] bg-white space-y-1.5">
          {sectionTitle(<Clock className="w-3.5 h-3.5 text-[#71717A]" />, "Job timeline")}
          <div className="space-y-1">
            {timeline.map((h: any) => (
              <p key={h.id} className="text-[11px] text-zinc-800">
                <span className="text-[#71717A]">{formatDateTime(h.changedAt)}</span> ·{" "}
                {jobStageLabel(h.fromStatus)} → <strong>{jobStageLabel(h.toStatus)}</strong> by{" "}
                {h.changedBy}
                {h.note ? <span className="block text-[#52525B] pl-2">{h.note}</span> : null}
              </p>
            ))}
          </div>
        </div>
      )}

      <ImageLightboxModal
        isOpen={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        images={photos}
        initialIndex={lightboxIndex}
        title={`Job ${job.jobNumber} — completion photos`}
        filePrefix="job-proof"
      />
    </div>
  );
}
