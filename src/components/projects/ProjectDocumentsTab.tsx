"use client";

import React, { useEffect, useState } from "react";
import {
  FileText,
  Plus,
  Check,
  X,
  PenLine,
  ExternalLink,
  Truck,
  ClipboardList,
  Trash2,
} from "lucide-react";
import { cn, formatDate, readableNote } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import DateField from "@/components/ui/DateField";
import { safeHref, isValidFileUrl, readUploadAsDataUrl, UPLOAD_ACCEPT, printDocument, escapeHtml } from "@/components/projects/projectUiUtils";
import { askConfirm, askText } from "@/lib/dialog";

export interface ProjectDocument {
  id: string;
  kind: string; // drawing | wcc | mir | other
  title: string;
  url?: string | null;
  notes?: string | null;
  status?: string | null;
  signedByName?: string | null;
  signedAt?: string | null;
  drawingType?: string | null;
  drawingNo?: string | null;
  source?: string | null;
  revisionNo?: number | null;
  clientApprovedBy?: string | null;
  clientApprovedAt?: string | null;
  uploadedBy?: string | null;
  approvedBy?: string | null;
  subtype?: string | null;
  createdAt?: string;
}

export interface ProjectDeliveryOrder {
  id: string;
  doNumber?: string | null;
  items: Array<{ description: string; qty: number; unit: string }>;
  status?: string | null;
  notes?: string | null;
  createdAt?: string;
}

interface ProjectDocumentsTabProps {
  projectId: string;
  documents: ProjectDocument[];
  deliveryOrders: ProjectDeliveryOrder[];
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
  /** Optional seat identity (fast path); fetched from the flow queue API when absent. */
  managerId?: string | null;
  assistantManagerId?: string | null;
  engineerId?: string | null;
}

// Mirror of PROJECT_DOC_KINDS in src/lib/projects/projectDocs.ts (slice20):
// 26 register kinds covering all 28 PDF document rows, plus "other".
const DOC_KIND_OPTIONS: Array<[string, string]> = [
  ["survey", "Survey"], ["heat_load", "Heat Load"], ["boq_quotation", "BOQ / Quotation"],
  ["drawing", "Drawing"], ["submittal", "Submittal"], ["po", "Client PO / Work Order"],
  ["budget_team", "Budget + Team"], ["asset_note", "Asset Issue / Return"],
  ["attendance", "Attendance Sheet"], ["petty_statement", "Petty Cash Statement"],
  ["inventory_request", "Inventory Request"], ["dc", "Delivery Challan (DC)"],
  ["mir", "MIR"], ["material_return", "Material Return"], ["wir", "WIR"],
  ["daily_progress", "Daily Progress"], ["test_report", "Test Report"], ["snag", "Snag List"],
  ["as_built", "As-Built"], ["warranty", "Warranty"], ["wcc", "WCC"],
  ["feedback", "Client Feedback"], ["audit", "Audit"], ["final_bill", "Final Bill"],
  ["party_ledger", "Party Ledger"], ["retention", "Retention"], ["other", "Other"],
];
const KIND_META: Record<string, { label: string; cls: string }> = Object.fromEntries(
  DOC_KIND_OPTIONS.map(([kind, label]) => [
    kind,
    { label, cls: kind === "drawing" ? "bg-blue-50 text-blue-700 border-blue-200"
      : kind === "wcc" ? "bg-emerald-50 text-emerald-700 border-emerald-200"
      : kind === "mir" ? "bg-purple-50 text-purple-700 border-purple-200"
      : "bg-[#F4F4F5] text-[#52525B] border-[#E4E4E7]" },
  ])
);

const selectCls =
  "h-9 px-2 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B]";
const inputCls =
  "h-9 px-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-9 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-9 px-3 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-sm font-semibold text-[#52525B] inline-flex items-center gap-1 transition disabled:opacity-50";

export default function ProjectDocumentsTab({
  projectId,
  documents,
  deliveryOrders,
  onRefresh,
  showToast,
  managerId,
  assistantManagerId,
  engineerId,
}: ProjectDocumentsTabProps) {
  const { hasPermission, activeUser } = useRole();
  const canApproveDocs = hasPermission("projects.documents_approve") || hasPermission("projects.manage");
  // Seat identity (module 04; drawings two-step build-25): draftsman
  // (engineer seat) uploads, assigned AM approves step 1, assigned PM
  // approves step 2 — each even without documents_approve. Props are
  // the fast path; otherwise ask the queue API.
  const empId = activeUser?.linkedEmployee?.id;
  const [identity, setIdentity] = useState<{ isPM: boolean; isAM: boolean; isEngineer: boolean }>({
    isPM: !!empId && empId === managerId,
    isAM: !!empId && empId === assistantManagerId,
    isEngineer: !!empId && empId === engineerId,
  });
  useEffect(() => {
    if (managerId !== undefined && assistantManagerId !== undefined && engineerId !== undefined) {
      setIdentity({
        isPM: !!empId && empId === managerId,
        isAM: !!empId && empId === assistantManagerId,
        isEngineer: !!empId && empId === engineerId,
      });
      return;
    }
    let cancelled = false;
    fetch(`/api/projects/flow?queue=1&projectId=${encodeURIComponent(projectId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d?.identity) return;
        setIdentity({
          isPM: !!d.identity.isPM, isAM: !!d.identity.isAM, isEngineer: !!d.identity.isEngineer,
        });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [projectId, managerId, assistantManagerId, engineerId, empId]);
  const pendingDrawingsAm = documents.filter(
    (d) => ["drawing", "as_built"].includes(d.kind) && (d.status || "") === "pending_approval"
  );
  const pendingDrawingsPm = documents.filter(
    (d) => ["drawing", "as_built"].includes(d.kind) && (d.status || "") === "am_approved"
  );
  // Delivery orders are read-only history (slice11): dispatch goes
  // through Material Requests -> Issue DC so stock + signed DC record.
  const canCreateDo = false;
  const canAddDocument =
    identity.isPM || identity.isAM || identity.isEngineer ||
    hasPermission("projects.manage") || hasPermission("projects.drawings") ||
    hasPermission("projects.inquiry") || hasPermission("projects.feedback_record") ||
    hasPermission("projects.delivery_order") || hasPermission("projects.hisaab") ||
    hasPermission("projects.tasks") || hasPermission("projects.asset_custody");

  const [busy, setBusy] = useState(false);

  // Add-document form
  const [docKind, setDocKind] = useState("drawing");
  const [docTitle, setDocTitle] = useState("");
  const [docUrl, setDocUrl] = useState("");
  const [docNotes, setDocNotes] = useState("");
  const [drawingType, setDrawingType] = useState("layout");
  const [docSubtype, setDocSubtype] = useState("");
  const [docResult, setDocResult] = useState("pass");
  const [drawingNo, setDrawingNo] = useState("");
  const [drawingSource, setDrawingSource] = useState("shop");

  // Delivery order form
  const [doRows, setDoRows] = useState<Array<{ description: string; qty: string; unit: string }>>([
    { description: "", qty: "1", unit: "pcs" },
  ]);
  const [doReceiver, setDoReceiver] = useState("");
  const [doDate, setDoDate] = useState("");
  const [doNotes, setDoNotes] = useState("");

  async function postAction(action: string, extra: Record<string, any>, successMsg: string) {
    if (busy) return false;
    try {
      setBusy(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, projectId, ...extra }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Action failed");
      }
      showToast(successMsg, "success");
      onRefresh();
      return true;
    } catch (e: any) {
      showToast(e.message || "Action failed", "error");
      return false;
    } finally {
      setBusy(false);
    }
  }

  const handleDeleteDocument = async (doc: ProjectDocument) => {
    if (busy) return;
    if (!(await askConfirm(`Delete "${doc.title}"? This removes the mistaken upload permanently. Approved/signed documents cannot be deleted.`, { confirmLabel: "Delete", danger: true }))) return;
    try {
      setBusy(true);
      const res = await fetch(`/api/projects?id=${encodeURIComponent(doc.id)}&entity=document`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Delete failed");
      }
      showToast("Document deleted.", "success");
      onRefresh();
    } catch (e: any) {
      showToast(e.message || "Delete failed", "error");
    } finally {
      setBusy(false);
    }
  };

  const handleAddDocument = async () => {
    if (!docTitle.trim()) {
      showToast("Document title is required.", "error");
      return;
    }
    if (docUrl.trim() && !isValidFileUrl(docUrl.trim())) {
      showToast("File must be an uploaded file or an http(s) URL.", "error");
      return;
    }
    if (["wcc", "mir", "dc", "test_report", "snag", "warranty", "as_built", "feedback", "drawing"].includes(docKind) && !docUrl.trim()) {
      showToast("This document needs the actual file attached (upload or URL) — it feeds the completion gate.", "error");
      return;
    }
    if (["test_report", "snag", "warranty"].includes(docKind) && !docSubtype) {
      showToast("Select the document subtype — the completion gate checks each subtype separately.", "error");
      return;
    }
    if ((docKind === "drawing" || docKind === "as_built") && !drawingNo.trim()) {
      showToast("Drawing number (sheet) is required, e.g. LAY-GF-01 — revisions run per sheet.", "error");
      return;
    }
    const ok = await postAction(
      "add_document",
      {
        kind: docKind,
        subtype: docSubtype || undefined,
        result: docKind === "test_report" ? docResult : undefined,
        drawingType: docKind === "drawing" || docKind === "as_built" ? drawingType : undefined,
        drawingNo: docKind === "drawing" || docKind === "as_built" ? drawingNo.trim().toUpperCase() : undefined,
        source: docKind === "drawing" || docKind === "as_built" ? drawingSource : undefined,
        title: docTitle.trim(),
        url: docUrl.trim() || undefined,
        notes: docNotes.trim() || undefined,
      },
      "Document added."
    );
    if (ok) {
      setDocTitle("");
      setDocUrl("");
      setDocNotes("");
      setDrawingNo("");
      setDocKind("drawing");
    }
  };

  const handleSign = async (doc: ProjectDocument) => {
    if ((doc.status || "").toLowerCase() === "rejected") {
      showToast("Rejected documents cannot be signed — upload a corrected document.", "error");
      return;
    }
    if (!safeHref(doc.url)) {
      showToast("Attach the document file before signing it.", "error");
      return;
    }
    const name = (await askText(`Who signed "${doc.title}"?\nName of the site owner or client representative.`, { confirmLabel: "Sign", required: true, singleLine: true }));
    if (name === null) return;
    if (!name.trim()) {
      showToast("Signer name is required.", "error");
      return;
    }
    await postAction(
      "sign_document",
      { documentId: doc.id, signedByName: name.trim() },
      "Document signed."
    );
  };

  const handleCreateDo = async () => {
    for (const r of doRows) {
      const touched = r.description.trim() || r.qty.trim() !== "1" || r.unit.trim() !== "pcs";
      if (!touched) continue;
      if (!r.description.trim()) {
        showToast("Every delivery row needs a material description.", "error");
        return;
      }
      if (!(Number(r.qty) > 0)) {
        showToast(`Qty for "${r.description.trim()}" must be greater than 0.`, "error");
        return;
      }
      if (!r.unit.trim()) {
        showToast(`Unit for "${r.description.trim()}" is required.`, "error");
        return;
      }
    }
    const items = doRows
      .filter((r) => r.description.trim())
      .map((r) => ({
        description: r.description.trim(),
        qty: Number(r.qty),
        unit: r.unit.trim(),
      }));
    if (items.length === 0) {
      showToast("Add at least one delivery item.", "error");
      return;
    }
    const noteParts = [
      doReceiver.trim() ? `Receiver: ${doReceiver.trim()}` : "",
      doDate ? `Delivery date: ${doDate}` : "",
      doNotes.trim(),
    ].filter(Boolean);
    const ok = await postAction(
      "create_delivery_order",
      { items, notes: noteParts.join(" · ") || undefined },
      "Delivery order created."
    );
    if (ok) {
      setDoRows([{ description: "", qty: "1", unit: "pcs" }]);
      setDoReceiver("");
      setDoDate("");
      setDoNotes("");
    }
  };

  const docStatusChip = (status?: string | null, kind?: string | null) => {
    const s = (status || "pending").toLowerCase();
    const isDrawing = kind === "drawing" || kind === "as_built";
    const label =
      isDrawing && s === "pending_approval" ? "Awaiting AM approval"
      : isDrawing && s === "am_approved" ? "AM approved — awaiting PM"
      : isDrawing && s === "approved" ? "PM approved"
      : s.replace(/_/g, " ");
    const cls =
      s === "approved"
        ? "bg-emerald-100 text-emerald-800"
        : s === "rejected" || s === "client_rejected"
        ? "bg-rose-100 text-rose-800"
        : s === "am_approved"
        ? "bg-sky-100 text-sky-800"
        : "bg-amber-100 text-amber-800";
    return (
      <span className={cn("text-[11px] font-bold px-2 py-0.5 rounded-full capitalize", cls)}>
        {label}
      </span>
    );
  };

  return (
    <div className="space-y-4">
      {/* ============================ DOCUMENTS ============================ */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-sm font-semibold text-[#18181B] flex items-center gap-2">
            <FileText className="w-4 h-4 text-[#0D7A5F]" />
            Documents
          </h3>
          <p className="text-sm text-[#71717A] mt-0.5">
            Drawings go to the Assistant Manager, then the Project Manager, then the client.
          </p>
          {(pendingDrawingsAm.length > 0 || pendingDrawingsPm.length > 0) && (
            <p className="mt-2 text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2">
              {pendingDrawingsAm.length > 0 && `${pendingDrawingsAm.length} drawing${pendingDrawingsAm.length === 1 ? "" : "s"} waiting for the Assistant Manager. `}
              {pendingDrawingsPm.length > 0 && `${pendingDrawingsPm.length} drawing${pendingDrawingsPm.length === 1 ? "" : "s"} waiting for the Project Manager.`}
            </p>
          )}
        </div>

        <div className="p-4 space-y-4">
          {documents.length === 0 ? (
            <p className="text-xs text-[#71717A] italic">
              No documents yet.
            </p>
          ) : (
            <div className="divide-y divide-[#E4E4E7] border border-[#E4E4E7] rounded-lg overflow-hidden">
              {documents.map((doc) => {
                const meta = KIND_META[doc.kind] || KIND_META.other;
                const status = (doc.status || "pending").toLowerCase();
                const isSignable = doc.kind === "wcc" || doc.kind === "mir";
                const isTeamAllocation = doc.kind === "budget_team" && doc.subtype === "team_allocation";
                const isDrawingDoc = doc.kind === "drawing" || doc.kind === "as_built";
                // Drawings: AM decides step 1 (pending_approval), PM
                // decides step 2 (am_approved); manager/documents
                // approver is the step-bound override. Other documents
                // keep the single-step AM/PM/approver rule.
                const drawingStep = isDrawingDoc
                  ? status === "pending_approval" ? "am" : status === "am_approved" ? "pm" : null
                  : null;
                // Seat order (QA D7): the PM seat cannot take the AM
                // step even with documents_approve, and the AM seat
                // cannot take the PM step; a non-seat approver is the
                // override. Server enforces the same rule.
                const canDecideDoc = isDrawingDoc
                  ? drawingStep === "am"
                    ? identity.isAM || (canApproveDocs && !identity.isPM)
                    : drawingStep === "pm"
                      ? identity.isPM || (canApproveDocs && !identity.isAM)
                      : false
                  : canApproveDocs || identity.isPM || identity.isAM;
                let allocSummary = "";
                if (isTeamAllocation) {
                  try {
                    const parsed = JSON.parse(doc.notes || "{}");
                    const members = Array.isArray(parsed.members) ? parsed.members : [];
                    allocSummary = `${members.length} proposed member${members.length === 1 ? "" : "s"}: ${members.map((m: any) => `${m.name || m.employeeId} (${String(m.projectRole || "member").replace(/_/g, " ")})`).join(", ")}${parsed.decision?.reason ? ` · Decision: ${parsed.decision.reason}` : ""} — decided in Team & PM tab.`;
                  } catch { allocSummary = "Team allocation record — decided in Team & PM tab."; }
                }
                return (
                  <div key={doc.id} className="px-3 py-2.5 flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={cn(
                          "text-[11px] font-bold px-1.5 py-0.5 rounded border",
                          meta.cls
                        )}
                      >
                        {meta.label}
                      </span>
                      <span className="text-xs font-bold text-[#18181B] min-w-0 break-words">{doc.title}</span>
                      {(doc.kind === "drawing" || doc.kind === "as_built") && (() => {
                        const sheetDocs = documents.filter((d) => d.kind === doc.kind && (d.drawingType || "other") === (doc.drawingType || "other") && (d.drawingNo || d.title) === (doc.drawingNo || doc.title));
                        const maxRev = Math.max(...sheetDocs.map((d) => d.revisionNo ?? 0));
                        const clientApproved = sheetDocs.filter((d) => d.clientApprovedBy && d.status === "approved");
                        const latestClientRev = clientApproved.length ? Math.max(...clientApproved.map((d) => d.revisionNo ?? 0)) : -1;
                        const chip = doc.status === "withdrawn" ? "Withdrawn"
                          : doc.status === "client_rejected" ? "Client rejected"
                          : (doc.revisionNo ?? 0) === latestClientRev ? "Latest client-approved — on site"
                          : (doc.revisionNo ?? 0) === maxRev && doc.status === "approved" ? "Awaiting client — site on previous"
                          : doc.status === "am_approved" ? "AM approved — awaiting PM"
                          : doc.status === "pending_approval" ? "Awaiting AM approval"
                          : (doc.revisionNo ?? 0) < maxRev ? "Superseded" : "Pending";
                        return (
                          <span className="text-[11px] font-semibold text-[#52525B]">
                            {doc.drawingType || "other"} · {doc.drawingNo || "no sheet no."} · R{doc.revisionNo ?? 0}
                            {doc.source && doc.source !== "shop" ? ` · ${doc.source}` : ""}
                            {doc.clientApprovedBy ? ` · Client approved: ${doc.clientApprovedBy}` : ""}
                            <span className="ml-1 px-1.5 py-0.5 rounded border border-[#E4E4E7] bg-[#FAFAFA]">{chip}</span>
                          </span>
                        );
                      })()}
                      {docStatusChip(doc.status, doc.kind)}
                      {safeHref(doc.url) && (
                        <a
                          href={safeHref(doc.url) as string}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-xs font-semibold text-[#0D7A5F] hover:underline"
                        >
                          <ExternalLink className="w-3 h-3" /> Open file
                        </a>
                      )}
                      <span className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
                        {!isTeamAllocation && canDecideDoc && (status === "pending_approval" || status === "am_approved") && (
                          <>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                if (!safeHref(doc.url)) {
                                  showToast("Attach the document file before approving it.", "error");
                                  return;
                                }
                                postAction("approve_document", { documentId: doc.id },
                                  drawingStep === "am" ? "AM approval recorded (step 1 of 2) — now awaiting PM approval."
                                  : drawingStep === "pm" ? "PM approval recorded (step 2 of 2) — drawing approved."
                                  : "Document approved.");
                              }}
                              className={cn(btnGhost, "text-emerald-700 border-emerald-200 hover:bg-emerald-50")}
                            >
                              <Check className="w-3 h-3" /> {drawingStep === "am" ? "Approve (AM step 1)" : drawingStep === "pm" ? "Approve (PM step 2)" : "Approve"}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={async () => {
                                const reason = (await askText(`Reason for rejecting "${doc.title}"${drawingStep ? ` at ${drawingStep === "am" ? "AM step 1" : "PM step 2"}` : ""} (required — the draftsman sees it):`, { confirmLabel: "Reject", danger: true, required: true }));
                                if (!reason?.trim()) return;
                                postAction("reject_document", { documentId: doc.id, reason: reason.trim() }, "Document rejected with reason.");
                              }}
                              className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
                            >
                              <X className="w-3 h-3" /> Reject
                            </button>
                          </>
                        )}
                        {status === "rejected" && (
                          <span className="text-xs font-semibold text-rose-700">Rejected — upload a corrected document below.</span>
                        )}
                        {doc.kind === "drawing" && status === "approved" && !doc.clientApprovedBy && (canApproveDocs || identity.isPM) && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={async () => {
                              const name = (await askText("Who approved this drawing for the client?", { confirmLabel: "Record approval", required: true, singleLine: true }));
                              if (!name?.trim()) return;
                              postAction("client_approve_document", { documentId: doc.id, clientApprovedBy: name.trim() }, "Client drawing approval recorded.");
                            }}
                            className={btnGhost}
                          >
                            <PenLine className="w-3 h-3" /> Client approval
                          </button>
                        )}
                        {doc.kind === "drawing" && status === "approved" && !doc.clientApprovedBy && (canApproveDocs || identity.isPM) && (
                          <button type="button" disabled={busy} className={btnGhost}
                            onClick={async () => {
                              const name = (await askText("Who rejected this drawing for the client?", { confirmLabel: "Next", required: true, singleLine: true }));
                              if (!name?.trim()) return;
                              const reason = (await askText("Why did the client reject it?", { confirmLabel: "Record rejection", danger: true, required: true }));
                              if (!reason?.trim()) return;
                              postAction("client_reject_document", { documentId: doc.id, clientRejectedBy: name.trim(), reason: reason.trim() }, "Client rejection recorded — site stays on previous client-approved revision.");
                            }}>
                            <X className="w-3 h-3" /> Client rejected
                          </button>
                        )}
                        {(doc.kind === "drawing" || doc.kind === "as_built") && (status === "pending_approval" || status === "am_approved") && (
                          <button type="button" disabled={busy} className={btnGhost}
                            onClick={() => postAction("withdraw_document", { documentId: doc.id }, "Document withdrawn.")}>
                            Withdraw
                          </button>
                        )}
                        {!isTeamAllocation && status !== "approved" && !doc.signedByName && !doc.clientApprovedBy &&
                          (canApproveDocs || identity.isPM || identity.isAM || (!!doc.uploadedBy && doc.uploadedBy === activeUser?.name)) && (
                          <button type="button" disabled={busy}
                            className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
                            onClick={() => handleDeleteDocument(doc)}>
                            <Trash2 className="w-3 h-3" /> Delete
                          </button>
                        )}
                        {(doc.kind === "drawing" || doc.kind === "as_built") && canAddDocument && (
                          <button type="button" disabled={busy} className={btnGhost}
                            onClick={() => {
                              setDocKind(doc.kind);
                              setDrawingType(doc.drawingType || "layout");
                              setDrawingNo(doc.drawingNo || "");
                              setDrawingSource(doc.source || "shop");
                              setDocTitle(doc.title);
                              document.getElementById("project-document-create")?.scrollIntoView({ behavior: "smooth" });
                              showToast(`Upload the file for ${doc.drawingNo || doc.title} — it will be saved as the next revision of this sheet.`, "info");
                            }}>
                            <Plus className="w-3 h-3" /> New revision
                          </button>
                        )}
                        {canApproveDocs && isSignable && status !== "rejected" && !doc.signedByName && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleSign(doc)}
                            className={btnGhost}
                          >
                            <PenLine className="w-3 h-3" /> Sign
                          </button>
                        )}
                      </span>
                    </div>
                    {(doc.notes || doc.signedByName || doc.createdAt || doc.uploadedBy) && (
                      <p className="text-xs text-[#71717A] break-words">
                        {isTeamAllocation
                          ? <span>{allocSummary} </span>
                          : doc.notes && <span>{readableNote(doc.notes)} </span>}
                        {doc.uploadedBy && <span>Uploaded by {doc.uploadedBy}. </span>}
                        {doc.approvedBy && status === "approved" && <span>PM approved by {doc.approvedBy}. </span>}
                        {doc.signedByName && (
                          <span className="text-emerald-700 font-semibold">
                            Signed by {doc.signedByName}
                            {doc.signedAt ? ` on ${formatDate(doc.signedAt)}` : ""}
                          </span>
                        )}
                        {doc.createdAt && <span> · Added {formatDate(doc.createdAt)}</span>}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Add document */}
          <div id="project-document-create" className="pt-3 border-t border-dashed border-[#E4E4E7] scroll-mt-24">
            {canAddDocument && (
            <>
            <h4 className="text-sm font-semibold text-[#18181B] mb-2">
              Add a document
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
              <select value={docKind} onChange={(e) => { setDocKind(e.target.value); setDocSubtype(""); }} className={cn(selectCls, "w-full min-w-0 sm:col-span-2")}>
                {DOC_KIND_OPTIONS.map(([kind, label]) => (
                  <option key={kind} value={kind}>{label}</option>
                ))}
              </select>
              {["test_report", "snag", "warranty"].includes(docKind) && (
                <select value={docSubtype} onChange={(e) => setDocSubtype(e.target.value)} className={cn(selectCls, "w-full min-w-0 sm:col-span-2")} aria-label="Document subtype">
                  <option value="">Subtype (required)…</option>
                  {docKind === "test_report" && (<>
                    <option value="pressure_vacuum_gas">Pressure / Vacuum / Gas test</option>
                    <option value="tc">T&C (testing & commissioning)</option>
                  </>)}
                  {docKind === "snag" && (<>
                    <option value="snag_list">Snag list</option>
                    <option value="snag_closure">Snag closure (signed)</option>
                  </>)}
                  {docKind === "warranty" && (<>
                    <option value="warranty_cert">Warranty certificate</option>
                    <option value="om_manual">O&M manual</option>
                  </>)}
                </select>
              )}
              {docKind === "test_report" && (
                <select value={docResult} onChange={(e) => setDocResult(e.target.value)} className={cn(selectCls, "w-full min-w-0 sm:col-span-2")} aria-label="Test result">
                  <option value="pass">Result: Pass</option>
                  <option value="fail">Result: Fail</option>
                </select>
              )}
              {(docKind === "drawing" || docKind === "as_built") && (
                <>
                  <select value={drawingType} onChange={(e) => setDrawingType(e.target.value)} className={cn(selectCls, "w-full min-w-0 sm:col-span-2")} aria-label="Drawing type">
                    <option value="layout">Layout</option>
                    <option value="piping">Piping</option>
                    <option value="ducting">Ducting</option>
                    <option value="drain">Drain</option>
                    <option value="electrical">Electrical</option>
                    <option value="client_consultant">Client / consultant design</option>
                    <option value="other">Other drawing</option>
                  </select>
                  <input value={drawingNo} onChange={(e) => setDrawingNo(e.target.value.toUpperCase())}
                    placeholder="Sheet no. *" className={cn(inputCls, "sm:col-span-2")} aria-label="Drawing number (sheet)" />
                  <select value={drawingSource} onChange={(e) => setDrawingSource(e.target.value)} className={cn(selectCls, "w-full min-w-0 sm:col-span-2")} aria-label="Drawing source">
                    <option value="shop">Shop drawing (ours)</option>
                    <option value="client">From client</option>
                    <option value="consultant">From consultant</option>
                  </select>
                </>
              )}
              <input
                value={docTitle}
                onChange={(e) => setDocTitle(e.target.value)}
                placeholder="Title e.g. Ground floor HVAC layout rev 2"
                className={cn(inputCls, "sm:col-span-4")}
              />
              <span className="sm:col-span-3 flex items-center gap-1.5 min-w-0">
                <label className={cn(btnGhost, "w-full justify-center cursor-pointer", docUrl && "border-emerald-300 text-emerald-700")}>
                  {docUrl ? "File chosen" : ["wcc", "mir", "drawing", "as_built"].includes(docKind) ? "Choose file (required)" : "Choose file"}
                  <input
                    type="file"
                    accept={UPLOAD_ACCEPT}
                    className="hidden"
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      try {
                        setDocUrl(await readUploadAsDataUrl(f));
                        if (!docTitle.trim()) setDocTitle(f.name.replace(/\.[^.]+$/, ""));
                      } catch (err: any) {
                        showToast(err.message || "Could not read the file.", "error");
                      }
                      e.target.value = "";
                    }}
                  />
                </label>
              </span>
              <input
                value={docNotes}
                onChange={(e) => setDocNotes(e.target.value)}
                placeholder="Notes (optional)"
                className={cn(inputCls, "sm:col-span-2")}
              />
              <button type="button" onClick={handleAddDocument} disabled={busy} className={btnPrimary}>
                <Plus className="w-3.5 h-3.5" /> Add
              </button>
            </div>
            </>
            )}
          </div>
        </div>
      </div>

      {/* ========================= DELIVERY ORDERS ========================= */}
      {deliveryOrders.length > 0 && (
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-sm font-semibold text-[#18181B] flex items-center gap-2">
            <Truck className="w-4 h-4 text-[#0D7A5F]" />
            Earlier delivery orders
          </h3>
        </div>
        <div className="p-4 space-y-4">
            <div className="space-y-2">
              {deliveryOrders.map((d) => (
                <div key={d.id} className="border border-[#E4E4E7] rounded-lg px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="tabular-nums text-xs font-bold text-[#18181B]">
                      {d.doNumber || "DO"}
                    </span>
                    {d.status && (
                      <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B] capitalize">
                        {d.status.replace(/_/g, " ")}
                      </span>
                    )}
                    {d.createdAt && (
                      <span className="text-xs text-[#71717A]">{formatDate(d.createdAt)}</span>
                    )}
                    <button
                      type="button"
                      className={cn(btnGhost, "ml-auto")}
                      onClick={() => {
                        const rows = (d.items || []).map((it) => `<tr><td>${escapeHtml(it.description)}</td><td class="r">${escapeHtml(it.qty)}</td><td>${escapeHtml(it.unit)}</td></tr>`).join("");
                        if (!printDocument(`Delivery Order ${d.doNumber || ""}`, `<h1>Delivery Order ${escapeHtml(d.doNumber || "")}</h1><div class="sub">${escapeHtml(d.status || "issued")}${d.createdAt ? ` · ${escapeHtml(formatDate(d.createdAt))}` : ""}${d.notes ? ` · ${escapeHtml(d.notes)}` : ""}</div><table><tr><th>Material</th><th class="r">Qty</th><th>Unit</th></tr>${rows}</table><p style="margin-top:32px">Received by: ______________________ &nbsp; Signature: ______________________</p>`))
                          showToast("Allow pop-ups to print.", "error");
                      }}
                    >
                      Print DO
                    </button>
                  </div>
                  <ul className="mt-1.5 space-y-0.5">
                    {(d.items || []).map((it, idx) => (
                      <li key={idx} className="text-xs text-[#52525B] flex flex-wrap items-center gap-1.5">
                        <ClipboardList className="w-3 h-3 text-[#A1A1AA] shrink-0" />
                        <span className="min-w-0 break-words">{it.description}</span> — <span className="tabular-nums font-bold shrink-0">{it.qty} {it.unit}</span>
                      </li>
                    ))}
                  </ul>
                  {d.notes && <p className="text-xs text-[#71717A] mt-1">{d.notes}</p>}
                </div>
              ))}
            </div>
        </div>
      </div>
      )}
    </div>
  );
}
