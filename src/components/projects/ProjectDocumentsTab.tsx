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
import { useSearchParams } from "next/navigation";
import RowMenu from "@/components/ui/RowMenu";
import SearchPick from "@/components/ui/SearchPick";
import SideDrawer from "@/components/ui/SideDrawer";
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
  /** Stage and "needed on this project" switches, for the checklist. */
  project?: {
    stage?: string | null; drawingsRequired?: boolean; feedbackRecordedAt?: string | null;
    completionTestsRequired?: boolean; completionSnagRequired?: boolean; completionWarrantyRequired?: boolean; completionFeedbackRequired?: boolean;
  } | null;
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

/** The papers in the order the job needs them (client's 14-step document). */
const DOC_STEPS: Array<{ label: string; from: number; required?: boolean; kinds: string[] }> = [
  { label: "Quote and drawings", from: 1, kinds: ["survey", "heat_load", "boq_quotation", "drawing", "submittal"] },
  { label: "Award", from: 2, required: true, kinds: ["po", "budget_team"] },
  { label: "Site work", from: 4, kinds: ["asset_note", "attendance", "petty_statement", "inventory_request", "dc", "mir", "material_return", "wir", "daily_progress"] },
  { label: "Work completion", from: 5, required: true, kinds: ["wcc", "test_report", "snag", "as_built", "warranty", "feedback"] },
  { label: "Audit and billing", from: 6, kinds: ["audit", "final_bill", "party_ledger", "retention"] },
  { label: "Other", from: 0, kinds: ["other"] },
];
const STAGES = ["inquiry", "boq", "drawings", "assigned", "in_execution", "work_completed", "audit", "billed", "closed", "warranty"];
const stageRank = (stage?: string | null) => Math.max(0, STAGES.indexOf(String(stage || "inquiry").toLowerCase()));

const SUBTYPES: Record<string, Array<[string, string]>> = {
  test_report: [["pressure_vacuum_gas", "Pressure, vacuum and gas test"], ["tc", "Testing and commissioning report"]],
  snag: [["snag_list", "Snag list"], ["snag_closure", "Snag closure, signed"]],
  warranty: [["warranty_cert", "Warranty certificate"], ["om_manual", "O&M manual"]],
};
const subtypeLabel = (subtype?: string | null) => Object.values(SUBTYPES).flat().find(([v]) => v === subtype)?.[1];

/** What the project must have on file, with the same rules the close-out check uses. */
function requiredPapers(project: ProjectDocumentsTabProps["project"], documents: ProjectDocument[]) {
  const need = (label: string, kind: string, subtype?: string, signed?: boolean) => {
    const mine = documents.filter((d) => d.kind === kind && (!subtype || d.subtype === subtype) && !["rejected", "client_rejected", "withdrawn"].includes((d.status || "").toLowerCase()));
    const done = mine.some((d) => (d.status || "").toLowerCase() === "approved" && (!signed || d.signedByName));
    return { label, kind, subtype, has: done || mine.length > 0, waiting: "" };
  };
  const p = project || {};
  const drawings = Boolean(p.drawingsRequired) || documents.some((d) => d.kind === "drawing" && d.status === "approved");
  return [
    p.drawingsRequired && need("Shop drawings", "drawing"),
    need("Client PO or work order", "po"),
    need("Work completion certificate, signed", "wcc", undefined, true),
    ...(p.completionTestsRequired !== false ? [need("Pressure, vacuum and gas test", "test_report", "pressure_vacuum_gas"), need("Testing and commissioning report", "test_report", "tc")] : []),
    ...(p.completionSnagRequired !== false ? [need("Snag list", "snag", "snag_list"), need("Snag closure, signed", "snag", "snag_closure", true)] : []),
    ...(p.completionWarrantyRequired !== false ? [need("Warranty certificate", "warranty", "warranty_cert"), need("O&M manual", "warranty", "om_manual")] : []),
    drawings && need("As-built drawings", "as_built"),
    p.completionFeedbackRequired !== false && !p.feedbackRecordedAt && need("Client feedback", "feedback"),
  ].filter(Boolean) as Array<{ label: string; kind: string; subtype?: string; has: boolean; waiting: string }>;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium text-[#18181B]">{label}</p>
      {children}
      {hint && <p className="text-xs text-[#71717A]">{hint}</p>}
    </div>
  );
}

export default function ProjectDocumentsTab({
  projectId,
  documents,
  deliveryOrders,
  onRefresh,
  showToast,
  managerId,
  assistantManagerId,
  engineerId,
  project,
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
  // Delivery orders are read-only history (slice11): dispatch goes
  // through Material Requests -> Issue DC so stock + signed DC record.
  const canAddDocument =
    identity.isPM || identity.isAM || identity.isEngineer ||
    hasPermission("projects.manage") || hasPermission("projects.drawings") ||
    hasPermission("projects.inquiry") || hasPermission("projects.feedback_record") ||
    hasPermission("projects.delivery_order") || hasPermission("projects.hisaab") ||
    hasPermission("projects.tasks") || hasPermission("projects.asset_custody");

  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);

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
      window.dispatchEvent(new Event("projects-waiting-changed"));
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
      showToast("Choose the file first.", "error");
      return;
    }
    if (["test_report", "snag", "warranty"].includes(docKind) && !docSubtype) {
      showToast("Choose which one it is.", "error");
      return;
    }
    if ((docKind === "drawing" || docKind === "as_built") && !drawingNo.trim()) {
      showToast("Enter the sheet number, for example LAY-GF-01.", "error");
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
      setAdding(false);
    }
  };

  const openAdd = (kind: string, subtype = "") => {
    setDocKind(kind);
    setDocSubtype(subtype);
    setDocTitle(subtypeLabel(subtype) || (kind === "drawing" ? "" : KIND_META[kind]?.label || ""));
    setDocUrl("");
    setAdding(true);
  };
  // Other pages link straight to the right form: ?add=warranty:om_manual
  const addParam = useSearchParams().get("add");
  useEffect(() => {
    const [kind, subtype] = (addParam || "").split(":");
    if (canAddDocument && KIND_META[kind]) openAdd(kind, subtype);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addParam]);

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

  const docStatusChip = (status?: string | null, kind?: string | null) => {
    const s = (status || "pending").toLowerCase();
    const isDrawing = kind === "drawing" || kind === "as_built";
    const label =
      isDrawing && s === "pending_approval" ? "With Assistant Manager"
      : isDrawing && s === "am_approved" ? "With Project Manager"
      : s === "pending_approval" ? "To approve"
      : s === "client_rejected" ? "Client rejected"
      : s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, " ");
    const cls =
      s === "approved"
        ? "bg-emerald-100 text-emerald-800"
        : s === "rejected" || s === "client_rejected"
        ? "bg-rose-100 text-rose-800"
        : s === "am_approved"
        ? "bg-sky-100 text-sky-800"
        : "bg-amber-100 text-amber-800";
    return (
      <span className={cn("text-xs font-semibold px-2.5 py-1 rounded-full", cls)}>
        {label}
      </span>
    );
  };

  /** The approval history is kept on record; the row shows only what a person wrote. */
  const plainNote = (notes?: string | null) =>
    String(readableNote(notes || "") || "").split("\n").filter((line) => !/^(AM|PM|Client) (approved|rejected) by/i.test(line.trim())).join(" ").trim();

  const renderDoc = (doc: ProjectDocument) => {
                const kindLabel = subtypeLabel(doc.subtype) || KIND_META[doc.kind]?.label || "Other";
                const status = (doc.status || "pending").toLowerCase();
                const isSignable = ["wcc", "mir", "dc", "feedback"].includes(doc.kind) || (doc.kind === "snag" && doc.subtype === "snag_closure");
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
                  <div key={doc.id} className="px-5 py-3 flex flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-[#18181B] min-w-0 break-words">{kindLabel}{doc.title.trim().toLowerCase() !== kindLabel.toLowerCase() && <span className="font-normal text-[#52525B]">: {doc.title}</span>}</span>
                      {(doc.kind === "drawing" || doc.kind === "as_built") && (() => {
                        const sheetDocs = documents.filter((d) => d.kind === doc.kind && (d.drawingType || "other") === (doc.drawingType || "other") && (d.drawingNo || d.title) === (doc.drawingNo || doc.title));
                        const maxRev = Math.max(...sheetDocs.map((d) => d.revisionNo ?? 0));
                        const clientApproved = sheetDocs.filter((d) => d.clientApprovedBy && d.status === "approved");
                        const latestClientRev = clientApproved.length ? Math.max(...clientApproved.map((d) => d.revisionNo ?? 0)) : -1;
                        const chip = doc.status === "withdrawn" ? "Withdrawn"
                          : doc.status === "client_rejected" ? "Client rejected"
                          : (doc.revisionNo ?? 0) === latestClientRev ? "In use on site"
                          : (doc.revisionNo ?? 0) === maxRev && doc.status === "approved" ? "Waiting for the client"
                          : doc.status === "am_approved" ? "Checked once"
                          : doc.status === "pending_approval" ? "Not checked yet"
                          : (doc.revisionNo ?? 0) < maxRev ? "Old revision" : "Pending";
                        return (
                          <span className="text-sm text-[#71717A]">
                            {doc.drawingNo || "No sheet number"}, R{doc.revisionNo ?? 0}. {chip}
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
                              <Check className="w-3 h-3" /> {drawingStep === "am" ? "Approve" : drawingStep === "pm" ? "Approve" : "Approve"}
                            </button>
                          </>
                        )}
                        {status === "rejected" && (
                          <span className="text-xs font-semibold text-rose-700">Rejected. Add a corrected one.</span>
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
                            <PenLine className="w-3 h-3" /> Client approved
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
                        <RowMenu
                          label={`More actions for ${doc.title}`}
                          items={[
                            (doc.kind === "drawing" || doc.kind === "as_built") && canAddDocument && {
                              label: "Upload new revision",
                              disabled: busy,
                              onClick: () => {
                                setDocKind(doc.kind);
                                setDrawingType(doc.drawingType || "layout");
                                setDrawingNo(doc.drawingNo || "");
                                setDrawingSource(doc.source || "shop");
                                setDocTitle(doc.title);
                                setDocUrl("");
                                setAdding(true);
                              },
                            },
                            (doc.kind === "drawing" || doc.kind === "as_built") && (status === "pending_approval" || status === "am_approved") && {
                              label: "Withdraw",
                              hint: "Take it back before it is approved",
                              disabled: busy,
                              onClick: () => { postAction("withdraw_document", { documentId: doc.id }, "Document withdrawn."); },
                            },
                            !isTeamAllocation && canDecideDoc && (status === "pending_approval" || status === "am_approved") && {
                              label: "Reject",
                              danger: true,
                              disabled: busy,
                              onClick: async () => {
                                const reason = (await askText(`Reason for rejecting "${doc.title}"${drawingStep ? ` at ${drawingStep === "am" ? "AM step 1" : "PM step 2"}` : ""} (required — the draftsman sees it):`, { confirmLabel: "Reject", danger: true, required: true }));
                                if (!reason?.trim()) return;
                                postAction("reject_document", { documentId: doc.id, reason: reason.trim() }, "Document rejected with reason.");
                              },
                            },
                            doc.kind === "drawing" && status === "approved" && !doc.clientApprovedBy && (canApproveDocs || identity.isPM) && {
                              label: "Client rejected it",
                              danger: true,
                              disabled: busy,
                              onClick: async () => {
                                const name = (await askText("Who rejected this drawing for the client?", { confirmLabel: "Next", required: true, singleLine: true }));
                                if (!name?.trim()) return;
                                const reason = (await askText("Why did the client reject it?", { confirmLabel: "Record rejection", danger: true, required: true }));
                                if (!reason?.trim()) return;
                                postAction("client_reject_document", { documentId: doc.id, clientRejectedBy: name.trim(), reason: reason.trim() }, "Client rejection recorded — site stays on previous client-approved revision.");
                              },
                            },
                            !isTeamAllocation && status !== "approved" && !doc.signedByName && !doc.clientApprovedBy &&
                              (canApproveDocs || identity.isPM || identity.isAM || (!!doc.uploadedBy && doc.uploadedBy === activeUser?.name)) && {
                              label: "Delete",
                              danger: true,
                              disabled: busy,
                              onClick: () => { handleDeleteDocument(doc); },
                            },
                          ]}
                        />
                      </span>
                    </div>
                    {(doc.notes || doc.signedByName || doc.createdAt || doc.uploadedBy) && (
                      <p className="text-sm text-[#71717A] break-words">
                        {isTeamAllocation
                          ? <span>{allocSummary} </span>
                          : plainNote(doc.notes) && <span>{plainNote(doc.notes)} </span>}
                        {doc.uploadedBy && <span>Added by {doc.uploadedBy}{doc.createdAt ? `, ${formatDate(doc.createdAt)}` : ""}. </span>}
                        {doc.approvedBy && status === "approved" && <span>Approved by {doc.approvedBy}. </span>}
                        {doc.clientApprovedBy && <span>Client: {doc.clientApprovedBy}. </span>}
                        {doc.signedByName && <span className="text-[#0A624C] font-medium">Signed by {doc.signedByName}{doc.signedAt ? `, ${formatDate(doc.signedAt)}` : ""}.</span>}
                      </p>
                    )}
                  </div>
                );
  };

  const query = search.trim().toLowerCase();
  const groups = DOC_STEPS.map((g) => {
    const docs = documents.filter((d) => g.kinds.includes(KIND_META[d.kind] ? d.kind : "other"));
    const missing = requiredPapers(project, documents).filter((r) => g.kinds.includes(r.kind) && !r.has);
    const reached = stageRank(project?.stage) >= g.from;
    return { ...g, reached, docs, missing, shown: query ? docs.filter((d) => `${d.title} ${KIND_META[d.kind]?.label || ""} ${d.drawingNo || ""} ${d.uploadedBy || ""}`.toLowerCase().includes(query)) : docs };
  });
  const missingNow = groups.reduce((n, g) => n + (g.reached ? g.missing.length : 0), 0);
  const visibleGroups = groups.filter((g) => (query ? g.shown.length : g.docs.length || g.missing.length));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className={cn("text-sm font-medium", missingNow ? "text-amber-800" : "text-[#0A624C]")}>
          {missingNow ? `${missingNow} ${missingNow === 1 ? "paper is" : "papers are"} missing for this stage` : "All good. No paper is missing for this stage."}
        </p>
        <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
          {documents.length > 5 && (
            <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search documents" aria-label="Search documents" className={cn(inputCls, "h-10 sm:w-56")} />
          )}
          {canAddDocument && (
            <button type="button" className={cn(btnPrimary, "h-10 px-4")} onClick={() => openAdd("drawing")}><Plus className="w-4 h-4" /> Add document</button>
          )}
        </div>
      </div>

      {visibleGroups.map((g) => (
        <section key={g.label} className="bg-white rounded-xl border border-[#E4E4E7]">
          <header className="px-5 py-3.5 flex items-center justify-between gap-3 border-b border-[#F4F4F5]">
            <h3 className="text-sm font-bold text-[#18181B]">{g.label}</h3>
            {!query && (g.missing.length > 0
              ? <span className={cn("text-xs font-semibold px-2.5 py-1 rounded-full", g.reached ? "bg-amber-100 text-amber-900" : "bg-[#F4F4F5] text-[#52525B]")}>{g.missing.length} {g.reached ? "missing" : "needed later"}</span>
              : g.docs.some((d) => ["pending_approval", "am_approved"].includes(d.status || ""))
                ? <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-amber-100 text-amber-900">Waiting for approval</span>
                : g.required && g.docs.length > 0 && <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-emerald-50 text-[#0A624C]">Complete</span>)}
          </header>
          <div className="divide-y divide-[#F4F4F5]">
            {g.shown.map(renderDoc)}
            {!query && g.missing.map((r) => (
              <div key={r.label} className="px-5 py-3 flex items-center gap-3">
                <span className="h-5 w-5 shrink-0 rounded-full border-2 border-[#A1A1AA]" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-[#18181B]">{r.label}</p>
                  <p className="text-sm text-[#71717A]">{r.waiting || (g.reached ? "Not added" : "Not needed yet")}</p>
                </div>
                {canAddDocument && !r.waiting && <button type="button" className={cn(btnGhost, "h-10 px-4")} onClick={() => openAdd(r.kind, r.subtype)}>Upload</button>}
              </div>
            ))}
          </div>
        </section>
      ))}
      {visibleGroups.length === 0 && (
        <p className="bg-white rounded-xl border border-[#E4E4E7] px-5 py-10 text-center text-sm text-[#71717A]">{query ? "Nothing matches your search." : "No documents yet."}</p>
      )}

      <SideDrawer isOpen={adding} onClose={() => setAdding(false)} title="Add a document" width="max-w-md"
        footer={
          <div className="flex justify-end gap-2">
            <button type="button" className={cn(btnGhost, "h-10 px-4")} onClick={() => setAdding(false)}>Cancel</button>
            <button type="button" className={cn(btnPrimary, "h-10 px-4")} disabled={busy} onClick={handleAddDocument}>{busy ? "Saving" : "Save document"}</button>
          </div>
        }>
        <div className="space-y-4">
          <Field label="What is it?">
            <SearchPick label="Type of document" value={docKind} options={DOC_KIND_OPTIONS.map(([value, label]) => ({ value, label }))} onChange={(v) => { setDocKind(v); setDocSubtype(""); }} />
          </Field>
          {SUBTYPES[docKind] && (
            <Field label="Which one?">
              <div className="grid gap-2">
                {SUBTYPES[docKind].map(([value, label]) => (
                  <label key={value} className="flex items-center gap-2.5 min-h-11 px-3 rounded-lg border border-[#D4D4D8] text-sm cursor-pointer has-[:checked]:border-[#0D7A5F] has-[:checked]:bg-emerald-50">
                    <input type="radio" name="doc-subtype" className="accent-[#0D7A5F]" checked={docSubtype === value} onChange={() => setDocSubtype(value)} /> {label}
                  </label>
                ))}
              </div>
            </Field>
          )}
          {docKind === "test_report" && (
            <Field label="Result">
              <select value={docResult} onChange={(e) => setDocResult(e.target.value)} className={cn(selectCls, "w-full h-10")} aria-label="Test result">
                <option value="pass">Passed</option>
                <option value="fail">Failed</option>
              </select>
            </Field>
          )}
          {(docKind === "drawing" || docKind === "as_built") && (
            <>
              <Field label="Drawing type">
                <select value={drawingType} onChange={(e) => setDrawingType(e.target.value)} className={cn(selectCls, "w-full h-10")} aria-label="Drawing type">
                  <option value="layout">Layout</option>
                  <option value="piping">Piping</option>
                  <option value="ducting">Ducting</option>
                  <option value="drain">Drain</option>
                  <option value="electrical">Electrical</option>
                  <option value="client_consultant">Client / consultant design</option>
                  <option value="other">Other drawing</option>
                </select>
              </Field>
              <Field label="Sheet number" hint="The same number again is saved as the next revision.">
                <input value={drawingNo} onChange={(e) => setDrawingNo(e.target.value.toUpperCase())} placeholder="LAY-GF-01" className={cn(inputCls, "h-10")} aria-label="Sheet number" />
              </Field>
              <Field label="Who made it?">
                <select value={drawingSource} onChange={(e) => setDrawingSource(e.target.value)} className={cn(selectCls, "w-full h-10")} aria-label="Who made the drawing">
                  <option value="shop">We did (shop drawing)</option>
                  <option value="client">The client</option>
                  <option value="consultant">The consultant</option>
                </select>
              </Field>
            </>
          )}
          <Field label="File">
            <label className={cn("flex flex-col items-center justify-center gap-1 min-h-24 px-4 rounded-lg border border-dashed text-sm text-center cursor-pointer focus-within:ring-2 focus-within:ring-[#0D7A5F]", docUrl ? "border-[#0D7A5F] bg-emerald-50 text-[#0A624C]" : "border-[#A1A1AA] text-[#52525B] hover:bg-[#FAFAFA]")}>
              <span className="font-semibold">{docUrl ? "File added" : "Choose a file"}</span>
              <span>{docUrl ? "Click to change it" : "Photo or PDF"}</span>
              <input
                type="file"
                accept={UPLOAD_ACCEPT}
                className="sr-only"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (!f) return;
                  try {
                    setDocUrl(await readUploadAsDataUrl(f));
                    if (!docTitle.trim()) setDocTitle(f.name.replace(/\.[^.]+$/, ""));
                  } catch (err: any) {
                    showToast(err.message || "Could not read the file.", "error");
                  }
                }}
              />
            </label>
          </Field>
          <Field label="Title">
            <input value={docTitle} onChange={(e) => setDocTitle(e.target.value)} placeholder="Ground floor layout" className={cn(inputCls, "h-10")} aria-label="Title" />
          </Field>
          <Field label="Note (optional)">
            <input value={docNotes} onChange={(e) => setDocNotes(e.target.value)} className={cn(inputCls, "h-10")} aria-label="Note" />
          </Field>
        </div>
      </SideDrawer>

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
