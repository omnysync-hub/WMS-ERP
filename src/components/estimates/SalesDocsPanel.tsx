"use client";

/**
 * WCC / MIR sales-docs listing (2026-12-24, VIDEO-REVIEW item 4).
 * Standalone section body for the Sales nav — integrator mounts it
 * under /estimates/sales-docs (or separate wcc/mir slugs passing
 * initialKind). Read-only: signing/approval stays in Projects, so
 * the completion/final-bill gate cannot be bypassed from Sales.
 * API: /api/estimates/sales-docs.
 */

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { formatDate, cn } from "@/lib/utils";
import toastNotify from "@/lib/toast";
import { RefreshCw, Search, FileCheck2, ExternalLink } from "lucide-react";

type Row = Record<string, any>;

const INPUT_CLS =
  "h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white text-xs font-medium text-[#18181B] placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#0D7A5F] focus:ring-2 focus:ring-[#0D7A5F]/20 transition";
const GHOST_BTN =
  "h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const TH_CLS =
  "px-3 py-2.5 text-left text-[10px] font-bold uppercase tracking-widest text-[#71717A] whitespace-nowrap";
const TD_CLS = "px-3 py-2.5 text-xs text-[#27272A] whitespace-nowrap";

const STATUS_TONE: Record<string, string> = {
  approved: "bg-emerald-50 text-emerald-800 border-emerald-200",
  pending_approval: "bg-amber-50 text-amber-800 border-amber-200",
  rejected: "bg-red-50 text-red-700 border-red-200",
};

export default function SalesDocsPanel({ initialKind = "" }: { initialKind?: string }) {
  const [documents, setDocuments] = useState<Row[]>([]);
  const [summary, setSummary] = useState<Row>({});
  const [kind, setKind] = useState(initialKind);
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (kind) params.set("kind", kind);
      if (status) params.set("status", status);
      if (q.trim()) params.set("q", q.trim());
      const res = await fetch(`/api/estimates/sales-docs?${params.toString()}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `Request failed (${res.status}).`);
      setDocuments(Array.isArray(data.documents) ? data.documents : []);
      setSummary(data.summary || {});
    } catch (e: any) {
      toastNotify.error(e?.message || "Could not load WCC / MIR documents.");
    } finally {
      setLoading(false);
    }
  }, [kind, status, q]);

  useEffect(() => {
    const t = setTimeout(() => void load(), q ? 300 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-[#52525B]">
          {summary.wcc || 0} WCC · {summary.mir || 0} MIR · {summary.approvedSigned || 0} approved
          &amp; signed · {summary.pending || 0} pending · {summary.rejected || 0} rejected
        </span>
        <div className="ml-auto flex flex-wrap gap-2">
          <select className={INPUT_CLS} value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">WCC + MIR</option>
            <option value="wcc">WCC only</option>
            <option value="mir">MIR only</option>
          </select>
          <select className={INPUT_CLS} value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All statuses</option>
            <option value="approved">Approved</option>
            <option value="pending_approval">Pending approval</option>
            <option value="rejected">Rejected</option>
          </select>
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[#A1A1AA]" />
            <input
              className={cn(INPUT_CLS, "pl-8 w-56")}
              placeholder="Project, customer, title…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          <button type="button" className={GHOST_BTN} onClick={() => void load()} disabled={loading}>
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>
      </div>

      <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px]">
            <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
              <tr>
                <th className={TH_CLS}>Document</th>
                <th className={TH_CLS}>Project</th>
                <th className={TH_CLS}>Customer</th>
                <th className={TH_CLS}>Source</th>
                <th className={TH_CLS}>Signed</th>
                <th className={TH_CLS}>Approved by</th>
                <th className={TH_CLS}>Date</th>
                <th className={TH_CLS}>Status</th>
                <th className={cn(TH_CLS, "text-right")}>File</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#F4F4F5]">
              {documents.map((d) => (
                <tr key={`${d.source}-${d.id}`} className="hover:bg-[#FAFAFA]">
                  <td className={TD_CLS}>
                    <span
                      className={cn(
                        "inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border mr-1.5",
                        d.kind === "wcc"
                          ? "bg-violet-50 text-violet-800 border-violet-200"
                          : "bg-sky-50 text-sky-800 border-sky-200"
                      )}
                    >
                      {String(d.kind).toUpperCase()}
                    </span>
                    <span className="font-semibold">{d.title}</span>
                  </td>
                  <td className={TD_CLS}>
                    <Link href="/projects" className="font-bold text-[#0D7A5F] hover:underline">
                      {d.projectNumber}
                    </Link>
                    <span className="block text-[#71717A]">{d.projectName}</span>
                  </td>
                  <td className={cn(TD_CLS, "font-semibold")}>{d.customerName || "—"}</td>
                  <td className={TD_CLS}>{d.source === "material" ? "Material MIR" : "Document register"}</td>
                  <td className={TD_CLS}>
                    {d.signedByName || "—"}
                    {d.signedAt && <span className="block text-[#71717A]">{formatDate(d.signedAt)}</span>}
                  </td>
                  <td className={TD_CLS}>{d.approvedBy || "—"}</td>
                  <td className={TD_CLS}>{formatDate(d.createdAt)}</td>
                  <td className={TD_CLS}>
                    <span
                      className={cn(
                        "inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border capitalize",
                        STATUS_TONE[d.status] || "bg-zinc-100 text-zinc-600 border-zinc-200"
                      )}
                    >
                      {String(d.status).replace(/_/g, " ")}
                    </span>
                  </td>
                  <td className={cn(TD_CLS, "text-right")}>
                    {d.url ? (
                      <a
                        href={d.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-[#0D7A5F] hover:underline"
                      >
                        <FileCheck2 className="w-3.5 h-3.5" /> Open <ExternalLink className="w-3 h-3" />
                      </a>
                    ) : (
                      <span className="text-[#A1A1AA]">No file</span>
                    )}
                  </td>
                </tr>
              ))}
              {!loading && documents.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-3 py-10 text-center text-xs text-[#71717A]">
                    No WCC / MIR documents match. They appear here once uploaded or raised on a project —
                    signing and approval stay in Projects.
                  </td>
                </tr>
              )}
              {loading && (
                <tr>
                  <td colSpan={9} className="px-3 py-10 text-center text-xs text-[#71717A]">
                    Loading…
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
