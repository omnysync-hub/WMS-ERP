"use client";

/**
 * ProjectCompletionAuditTab — work completion gate, audit checklist, final
 * bill / party ledger and the full document register grouped by kind
 * (Projects flow).
 *
 * Gate before submit_work_completion: signed WCC + signed MIR + signed DC
 * documents, all issued assets returned, petty cash fully closed (every
 * day cleared / claim paid). Then audit:
 * audit_start seeds the checklist, each check is cleared/returned
 * (audit_check_update), audit_clear / audit_return finish it. Final bill
 * uses the existing create_final_bill action (audit must be cleared);
 * retention bill uses the flow retention_bill action. Documents are added
 * through the existing add_document action with the extended kind list.
 *
 * Data: GET /api/projects/flow?projectId=… ({ project, auditChecks,
 * assetCustody, pettyDays, materialRequests, documents? }) plus documents /
 * money figures passed as props from the project detail.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ClipboardCheck,
  Check,
  X,
  Send,
  Receipt,
  FileText,
  Plus,
  Upload,
  ExternalLink,
  AlertTriangle,
  RefreshCw,
  ShieldCheck,
  Scale,
  PenLine,
} from "lucide-react";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import { finalBillRemaining, retentionHeld, safeHref, isValidFileUrl, readUploadAsDataUrl, UPLOAD_ACCEPT, printDocument, escapeHtml } from "@/components/projects/projectUiUtils";

export interface CompletionDocument {
  id: string;
  kind: string;
  title: string;
  url?: string | null;
  notes?: string | null;
  status?: string | null;
  subtype?: string | null;
  result?: string | null;
  signedByName?: string | null;
  signedAt?: string | null;
  uploadedBy?: string | null;
  revisionNo?: number | null;
  createdAt?: string;
}

export interface AuditCheck {
  id: string;
  checkKey?: string | null;
  label: string;
  status?: string | null; // pending | cleared | returned
  notes?: string | null;
  checkedBy?: string | null;
  updatedAt?: string;
}

interface ProjectCompletionAuditTabProps {
  projectId: string;
  documents?: CompletionDocument[];
  projectStatus?: string | null;
  stage?: string | null;
  completionStatus?: string | null; // none | submitted | auditor_approved | auditor_rejected | billed
  auditStatus?: string | null; // none | in_progress | cleared | returned
  finalBillInvoiceId?: string | null;
  contractValue?: number | null;
  invoicedAmount?: number | null;
  paidAmount?: number | null;
  advanceAmount?: number | null;
  retentionPercent?: number | null;
  retentionAmount?: number | null;
  defectPeriodEnd?: string | null;
  /** Status of the "Retention release" milestone, if one exists. */
  retentionMilestoneStatus?: string | null;
  /** Optional permission overrides; falls back to the signed-in role. */
  permissions?: Partial<Record<string, boolean>>;
  /** True when the signed-in user is this project's PM (document upload/sign). */
  isProjectManager?: boolean;
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

const inputCls =
  "h-8 px-2.5 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const selectCls =
  "h-8 px-2 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

// Uploads (incl. HEIC phone photos + compression) go through projectUiUtils.

/** Canonical document kinds for the project register (contract list). */
// Mirror of PROJECT_DOC_KINDS in src/lib/projects/projectDocs.ts (slice20).
const DOC_KINDS: Array<{ kind: string; label: string }> = [
  { kind: "survey", label: "Survey" },
  { kind: "heat_load", label: "Heat Load" },
  { kind: "boq_quotation", label: "BOQ / Quotation" },
  { kind: "drawing", label: "Drawings" },
  { kind: "submittal", label: "Submittals" },
  { kind: "po", label: "Client PO / Work Order" },
  { kind: "budget_team", label: "Budget + Team" },
  { kind: "asset_note", label: "Asset Issue / Return" },
  { kind: "attendance", label: "Attendance Sheet" },
  { kind: "petty_statement", label: "Petty Cash Statement" },
  { kind: "inventory_request", label: "Inventory Request" },
  { kind: "dc", label: "Delivery Challans (DC)" },
  { kind: "mir", label: "MIR" },
  { kind: "material_return", label: "Material Return" },
  { kind: "wir", label: "WIR" },
  { kind: "daily_progress", label: "Daily Progress" },
  { kind: "test_report", label: "Test Reports" },
  { kind: "snag", label: "Snag List" },
  { kind: "as_built", label: "As-Built Drawings" },
  { kind: "warranty", label: "Warranty" },
  { kind: "wcc", label: "WCC" },
  { kind: "feedback", label: "Client Feedback" },
  { kind: "audit", label: "Audit" },
  { kind: "final_bill", label: "Final Bill" },
  { kind: "party_ledger", label: "Party Ledger" },
  { kind: "retention", label: "Retention" },
  { kind: "other", label: "Other" },
];

const KIND_ALIASES: Record<string, string> = {
  heatload: "heat_load",
  heat_load_calc: "heat_load",
  drawings: "drawing",
  client_po: "po",
  purchase_order: "po",
  work_order: "po",
  delivery_challan: "dc",
  challan: "dc",
  test_reports: "test_report",
  testing: "test_report",
  snag_list: "snag",
  asbuilt: "as_built",
  as_built_drawing: "as_built",
  finalbill: "final_bill",
  survey_report: "survey",
  boq: "boq_quotation",
  quotation: "boq_quotation",
  design_drawing: "drawing",
  shop_drawing: "drawing",
  letter_of_award: "po",
  budget: "budget_team",
  team_list: "budget_team",
  asset_issue: "asset_note",
  asset_return: "asset_note",
  attendance_sheet: "attendance",
  petty_cash_statement: "petty_statement",
  material_request: "inventory_request",
  return_note: "material_return",
  material_return_note: "material_return",
  daily_progress_report: "daily_progress",
  pressure_test: "test_report",
  commissioning: "test_report",
  warranty_certificate: "warranty",
  feedback_form: "feedback",
  audit_report: "audit",
  material_reconciliation: "final_bill",
  party_ledger_statement: "party_ledger",
  retention_release: "retention",
  retention_request: "retention",
  report: "other",
};

function canonicalKind(kind?: string | null): string {
  const k = String(kind || "other").toLowerCase().trim().replace(/[\s-]+/g, "_");
  const aliased = KIND_ALIASES[k] || k;
  return DOC_KINDS.some((d) => d.kind === aliased) ? aliased : "other";
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function isSigned(doc: CompletionDocument): boolean {
  // Mirrors the server gate: approved AND signed (name/date), with the file
  // attached — a signed record with no document proves nothing.
  return (
    Boolean(doc.signedByName || doc.signedAt) &&
    (doc.status || "").toLowerCase() === "approved" &&
    Boolean(safeHref(doc.url))
  );
}

/** First present numeric value; a genuine 0 is kept, not treated as missing. */
function pickNum(...values: unknown[]): number {
  for (const v of values) {
    if (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return 0;
}

export default function ProjectCompletionAuditTab({
  projectId,
  documents: documentsProp = [],
  projectStatus,
  stage: stageProp,
  completionStatus: completionStatusProp,
  auditStatus: auditStatusProp,
  finalBillInvoiceId: finalBillInvoiceIdProp,
  contractValue: contractValueProp,
  invoicedAmount: invoicedAmountProp,
  paidAmount: paidAmountProp,
  advanceAmount: advanceAmountProp,
  retentionPercent: retentionPercentProp,
  retentionAmount: retentionAmountProp,
  defectPeriodEnd: defectPeriodEndProp,
  retentionMilestoneStatus,
  permissions,
  isProjectManager,
  onRefresh,
  showToast,
}: ProjectCompletionAuditTabProps) {
  const { hasPermission } = useRole();
  const can = useCallback(
    (key: string) =>
      permissions && key in permissions ? Boolean(permissions[key]) : hasPermission(key),
    [permissions, hasPermission]
  );
  const canManage = can("projects.manage");
  const canAudit = can("projects.audit_completion");
  const canBill = can("projects.create_bill");
  const canApproveFinalBill = can("projects.final_bill_approve");
  const canDocsApprove = can("projects.documents_approve");
  const canCustody = canManage || isProjectManager === true || can("projects.asset_custody") || can("projects.delivery_order");
  const canAddDocument =
    canManage || isProjectManager === true || can("projects.tasks") ||
    can("projects.feedback_record") || can("projects.asset_custody") || can("projects.delivery_order");

  const [flow, setFlow] = useState<Record<string, any> | null>(null);
  const [hisaab, setHisaab] = useState<Record<string, any> | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkNotes, setCheckNotes] = useState<Record<string, string>>({});

  // Add-document form
  const [docKind, setDocKind] = useState("survey");
  const [docTitle, setDocTitle] = useState("");
  const [docUrl, setDocUrl] = useState("");
  const [docFileName, setDocFileName] = useState("");
  const [docNotes, setDocNotes] = useState("");
  const docFileInputRef = useRef<HTMLInputElement>(null);
  const docTitleInputRef = useRef<HTMLInputElement>(null);
  const [assetName, setAssetName] = useState("");
  const [assetIssuedTo, setAssetIssuedTo] = useState("");
  const [assetRegisterId, setAssetRegisterId] = useState("");
  const [registerAssets, setRegisterAssets] = useState<any[]>([]);
  const [docSubtype, setDocSubtype] = useState("");
  const [docResult, setDocResult] = useState("pass");

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current;
    try {
      setLoading(true);
      setLoadError(null);
      const res = await fetch(`/api/projects/flow?projectId=${encodeURIComponent(projectId)}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Could not load completion / audit data.");
      }
      const data = await res.json().catch(() => ({}));
      if (stale()) return;
      setFlow(data?.data || data?.flow || data || {});
    } catch (e: any) {
      if (stale()) return;
      setLoadError(e.message || "Could not load completion / audit data.");
      setFlow(null);
      setHisaab(null);
    } finally {
      if (!stale()) setLoading(false);
    }
    // Party-ledger fallback figures from the existing hisaab action.
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "project_hisaab", projectId }),
      });
      if (stale()) return;
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (!stale()) setHisaab(data?.summary || data || null);
      } else if (!stale()) setHisaab(null);
    } catch {
      /* hisaab is a fallback only */
    }
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!canCustody) return;
    fetch("/api/hrm/assets")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setRegisterAssets(Array.isArray(d?.assets) ? d.assets : []))
      .catch(() => setRegisterAssets([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const project: Record<string, any> = flow?.project || {};
  const stage = stageProp || project.stage || null;
  const completionStatus = (completionStatusProp || project.completionStatus || "none").toLowerCase();
  const auditStatus = (auditStatusProp || project.auditStatus || "none").toLowerCase();
  const finalBillInvoiceId = finalBillInvoiceIdProp || project.finalBillInvoiceId || null;

  const documents: CompletionDocument[] = useMemo(() => {
    // One source: once the flow payload has loaded it is authoritative,
    // even when empty (deleted documents must not reappear from props).
    if (flow) {
      const fromFlow = flow.documents || project.documents;
      return Array.isArray(fromFlow) ? fromFlow : [];
    }
    return documentsProp;
  }, [flow, project.documents, documentsProp]);

  const auditChecks: AuditCheck[] = useMemo(() => {
    const list = flow?.auditChecks || flow?.auditChecklist || [];
    return Array.isArray(list) ? list : [];
  }, [flow]);
  const assetCustody: any[] = Array.isArray(flow?.assetCustody) ? flow.assetCustody : [];
  const pettyDays: any[] = Array.isArray(flow?.pettyDays) ? flow.pettyDays : [];
  const materialRequests: any[] = Array.isArray(flow?.materialRequests)
    ? flow.materialRequests
    : [];

  // ---- Completion gate (mirrors the server gate; server stays authority) ----
  const gate = useMemo(() => {
    const signedOfKind = (kind: string) =>
      documents.some((d) => canonicalKind(d.kind) === kind && isSigned(d));
    const anyOfKind = (kind: string) => documents.some((d) => canonicalKind(d.kind) === kind);
    const activeMaterials = materialRequests.filter(
      (r) => !["rejected", "returned"].includes(r.status || "")
    );
    const pendingMaterials = activeMaterials.filter((r) =>
      ["pending_pm", "pm_approved", "issued", "purchased", "delivered"].includes(r.status || "")
    );
    // Per-request completeness (mirrors server): EVERY active material must
    // be installed with a signed DC and an approved MIR — one good request
    // does not cover the rest, and "delivered" is not "installed".
    const incompleteMaterials = activeMaterials.filter(
      (r) => r.status !== "installed" || r.mirStatus !== "approved" || !r.signedDcUrl
    );
    const incompleteNames = incompleteMaterials
      .map((r) => r.title || "material")
      .slice(0, 4)
      .join(", ");
    const assetsOut = assetCustody.filter((a) =>
      ["issued", "acknowledged", "return_requested"].includes(a.status || "issued")
    );
    const approvedDoc = (kind: string, subtype?: string, result?: string) =>
      documents.some(
        (d) =>
          canonicalKind(d.kind) === kind &&
          (d.status || "").toLowerCase() === "approved" &&
          Boolean(safeHref(d.url)) &&
          (!subtype || (d as any).subtype === subtype) &&
          (!result || (d as any).result === result)
      );
    const signedDoc = (kind: string, subtype?: string) =>
      documents.some(
        (d) =>
          canonicalKind(d.kind) === kind &&
          isSigned(d) &&
          (!subtype || (d as any).subtype === subtype)
      );
    // Petty cash must be FULLY closed before completion: a day only stops
    // blocking once it is cleared (petty float) or claim_paid (own pocket).
    // open / closed / pm_approved / claim_submitted all block — mirrors the
    // server submit_work_completion gate exactly.
    const pettyByStatus = (status: string) =>
      pettyDays.filter((d) => (d.status || "open") === status);
    const pettyOpen = pettyByStatus("open");
    const pettyAwaitingPm = pettyByStatus("closed");
    const pettyAwaitingAccounts = pettyByStatus("pm_approved");
    const pettyAwaitingClaimPayment = pettyByStatus("claim_submitted");
    const pettyUncleared = [
      ...pettyAwaitingPm,
      ...pettyAwaitingAccounts,
      ...pettyAwaitingClaimPayment,
    ];
    const pettyOtherUnfinished = pettyDays.filter(
      (d) =>
        !["open", "closed", "pm_approved", "claim_submitted", "cleared", "claim_paid"].includes(
          d.status || "open"
        )
    );
    const pettyHintParts: string[] = [];
    if (pettyOpen.length > 0)
      pettyHintParts.push(`${pettyOpen.length} petty-cash day(s) still open`);
    if (pettyAwaitingPm.length > 0)
      pettyHintParts.push(`${pettyAwaitingPm.length} closed day(s) awaiting PM approval`);
    if (pettyAwaitingAccounts.length > 0)
      pettyHintParts.push(
        `${pettyAwaitingAccounts.length} PM-approved day(s) awaiting accounts clearing`
      );
    if (pettyAwaitingClaimPayment.length > 0)
      pettyHintParts.push(
        `${pettyAwaitingClaimPayment.length} own-pocket claim(s) awaiting claim payment`
      );
    if (pettyOtherUnfinished.length > 0)
      pettyHintParts.push(`${pettyOtherUnfinished.length} day(s) not yet cleared / claim paid`);
    const items = [
      {
        key: "wcc",
        label: "Signed WCC (Work Completion Certificate)",
        ok: signedOfKind("wcc"),
        hint: anyOfKind("wcc")
          ? "WCC must be approved, signed, and have its file attached (approval alone is not enough — use Sign)."
          : "Upload the WCC file below and get it signed.",
      },
      {
        key: "mir",
        label: "Approved MIR for every material request",
        ok: incompleteMaterials.length === 0,
        hint:
          activeMaterials.length === 0
            ? "No material requests on this project — not required."
            : incompleteMaterials.length === 0
              ? "Every material request is installed with signed DC + approved MIR."
              : `Not installed / MIR not approved / no signed DC: ${incompleteNames}${incompleteMaterials.length > 4 ? "…" : ""} — finish each one in the Material tab.`,
      },
      {
        key: "dc",
        label: "Signed DC for every material request",
        ok: activeMaterials.every((r) => Boolean(r.signedDcUrl)),
        hint:
          activeMaterials.length === 0
            ? "No material requests on this project — not required."
            : activeMaterials.every((r) => Boolean(r.signedDcUrl))
              ? "Every material request has its signed DC recorded."
              : "Record the signed DC for each request in the Material tab (one signed DC does not cover all material).",
      },
      {
        key: "material_pending",
        label: "All material requests installed (delivered is not enough)",
        ok: pendingMaterials.length === 0,
        hint:
          pendingMaterials.length === 0
            ? "No material request is still waiting, in transit or only delivered."
            : `${pendingMaterials.length} request(s) not yet installed — finish them in the Material tab.`,
      },
      {
        key: "assets",
        label: "All issued assets returned",
        ok: assetsOut.length === 0,
        hint:
          assetsOut.length === 0
            ? assetCustody.length === 0
              ? "No assets were issued on this project."
              : "Every issued asset is back."
            : `Still out: ${assetsOut
                .map((a) => a.assetName || "asset")
                .slice(0, 4)
                .join(", ")}${assetsOut.length > 4 ? "…" : ""}`,
      },
      {
        key: "tests",
        label: "Test reports passed (pressure/vacuum/gas + T&C)",
        ok:
          project.completionTestsRequired === false ||
          (approvedDoc("test_report", "pressure_vacuum_gas", "pass") &&
            approvedDoc("test_report", "tc", "pass")),
        hint:
          project.completionTestsRequired === false
            ? "Marked not applicable for this project (PM setting, logged)."
            : "Upload each test as its own approved pass report with its subtype below — one file does not cover both.",
      },
      {
        key: "snag",
        label: "Snag list closed and signed",
        ok:
          project.completionSnagRequired === false ||
          (approvedDoc("snag", "snag_list") && signedDoc("snag", "snag_closure")),
        hint:
          project.completionSnagRequired === false
            ? "Marked not applicable for this project (PM setting, logged)."
            : "Approved snag list plus a signed snag-closure document dated on/after the list.",
      },
      {
        key: "warranty_docs",
        label: "Warranty certificate + O&M manual",
        ok:
          project.completionWarrantyRequired === false ||
          (approvedDoc("warranty", "warranty_cert") && approvedDoc("warranty", "om_manual")),
        hint:
          project.completionWarrantyRequired === false
            ? "Marked not applicable for this project (PM setting, logged)."
            : "Two separate approved documents: warranty certificate and O&M manual.",
      },
      {
        key: "as_built",
        label: "As-built drawings",
        ok:
          !(
            project.drawingsRequired ||
            documents.some((d) => canonicalKind(d.kind) === "drawing" && (d.status || "").toLowerCase() === "approved")
          ) || approvedDoc("as_built"),
        hint: "Required when drawings were required or any approved drawing exists.",
      },
      {
        key: "feedback",
        label: "Client feedback (before audit clearance)",
        ok:
          project.completionFeedbackRequired === false ||
          Boolean(project.feedbackRecordedAt) ||
          approvedDoc("feedback"),
        hint:
          project.completionFeedbackRequired === false
            ? "Marked not applicable for this project (PM setting, logged)."
            : "Record feedback in the Flow tab (client rep + signed form) — audit cannot clear without it.",
      },
      {
        key: "petty",
        label: "Petty cash fully closed (cleared / claim paid)",
        ok: pettyOpen.length === 0 && pettyUncleared.length === 0 && pettyOtherUnfinished.length === 0,
        hint:
          pettyHintParts.length > 0
            ? `${pettyHintParts.join("; ")} — finish them in the Petty Cash tab.`
            : pettyDays.length > 0
              ? "All petty-cash days are cleared / claims paid."
              : "No petty-cash days on this project.",
      },
    ];
    return { items, missing: items.filter((i) => !i.ok), pettyUncleared };
  }, [documents, materialRequests, assetCustody, pettyDays, project]);

  // ---- Party ledger ----
  const ledger = useMemo(() => {
    const server = flow?.partyLedger;
    if (server && typeof server.contract === "number") {
      return {
        contract: server.contract,
        invoiced: server.invoiced,
        paid: server.paid,
        advance: server.advance,
        retention: server.retention,
        retentionPercent: server.retentionPercent || 0,
        retentionBilled: server.retentionBilled || 0,
        retentionHeldNow: server.retentionHeld ?? server.retention,
        tax: server.tax || 0,
        invoicedTotal: server.invoicedTotal ?? server.invoiced,
        remainingToBill: server.finalBillRemaining,
        excessAdvance: server.excessAdvanceLiability || 0,
        received: server.paid + Math.max(0, server.advance - (server.advanceAdjusted || 0)),
        balanceReceivable: server.balanceReceivable,
        overReceived: server.overReceived || 0,
      };
    }
    const contract = pickNum(contractValueProp, project.contractValue, hisaab?.contractValue);
    const invoiced = pickNum(invoicedAmountProp, project.invoicedAmount, hisaab?.invoicedAmount);
    const paid = pickNum(paidAmountProp, project.paidAmount, hisaab?.paidAmount);
    const advance = pickNum(advanceAmountProp, project.advanceAmount, hisaab?.advanceAmount);
    const retentionPercent = pickNum(retentionPercentProp, project.retentionPercent);
    const retention = retentionHeld(
      contract,
      retentionPercent,
      pickNum(retentionAmountProp, project.retentionAmount, hisaab?.retentionAmount) || null
    );
    // Single final-bill definition, signed (negative = over-billed).
    const remainingToBill = finalBillRemaining(contract, retention, invoiced);
    const advanceAdjusted = pickNum(project.advanceAdjustedAmount, hisaab?.advanceAdjustedAmount);
    const unadjustedAdvance = Math.max(0, advance - advanceAdjusted);
    const excessAdvance = Math.max(0, unadjustedAdvance - Math.max(0, invoiced - paid));
    // Paid = receipts against invoices (incl. advance adjustments);
    // unadjusted advance is additional money received.
    const received = paid + unadjustedAdvance;
    const balanceReceivable = Math.max(0, contract - retention - received);
    const overReceived = Math.max(0, received + retention - contract);
    return {
      contract,
      invoiced,
      paid,
      advance,
      retention,
      retentionPercent,
      retentionBilled: 0,
      retentionHeldNow: retention,
      tax: 0,
      invoicedTotal: invoiced,
      remainingToBill,
      excessAdvance,
      received,
      balanceReceivable,
      overReceived,
    };
  }, [
    flow,
    contractValueProp,
    invoicedAmountProp,
    paidAmountProp,
    advanceAmountProp,
    retentionPercentProp,
    retentionAmountProp,
    project,
    hisaab,
  ]);

  const groupedDocs = useMemo(() => {
    const map = new Map<string, CompletionDocument[]>();
    for (const kind of DOC_KINDS) map.set(kind.kind, []);
    for (const doc of documents) map.get(canonicalKind(doc.kind))!.push(doc);
    return DOC_KINDS.map((k) => ({ ...k, docs: map.get(k.kind) || [] }));
  }, [documents]);

  const checksCleared = auditChecks.filter((c) => c.status === "cleared").length;
  const auditReadyToClear =
    auditChecks.length > 0 && auditChecks.every((c) => c.status === "cleared");

  async function postFlow(
    action: string,
    extra: Record<string, any>,
    successMsg: string
  ): Promise<boolean> {
    if (busy) return false;
    try {
      setBusy(true);
      const res = await fetch("/api/projects/flow", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, projectId, ...extra }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const missing = Array.isArray(data?.missing) ? `: ${data.missing.join(", ")}` : "";
        throw new Error(`${data?.error || data?.message || "Action failed"}${missing}`);
      }
      showToast(successMsg, "success");
      await load();
      onRefresh();
      return true;
    } catch (e: any) {
      showToast(e.message || "Action failed", "error");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function postProjects(
    action: string,
    extra: Record<string, any>,
    successMsg: string
  ): Promise<boolean> {
    if (busy) return false;
    try {
      setBusy(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, projectId, ...extra }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || data?.message || "Action failed");
      }
      showToast(successMsg, "success");
      await load();
      onRefresh();
      return true;
    } catch (e: any) {
      showToast(e.message || "Action failed", "error");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function readDocFile(file: File | undefined | null) {
    if (!file) return;
    try {
      const dataUrl = await readUploadAsDataUrl(file);
      setDocUrl(dataUrl);
      setDocFileName(file.name);
      if (!docTitle.trim()) setDocTitle(file.name.replace(/\.[^.]+$/, ""));
    } catch (e: any) {
      showToast(e.message || "Could not read the selected file.", "error");
    }
  }

  const handleAddDocument = async () => {
    if (!docTitle.trim()) {
      showToast("Document title is required.", "error");
      return;
    }
    if (docUrl.trim() && !isValidFileUrl(docUrl.trim())) {
      showToast("Document URL must be an http(s) link or an uploaded file.", "error");
      return;
    }
    if (["wcc", "mir", "dc", "test_report", "snag", "warranty", "as_built", "feedback"].includes(docKind) && !docUrl.trim()) {
      showToast("This document needs the actual file attached (upload or URL) — it feeds the completion gate.", "error");
      return;
    }
    if (["test_report", "snag", "warranty"].includes(docKind) && !docSubtype) {
      showToast("Select the document subtype — the completion gate checks each subtype separately.", "error");
      return;
    }
    const ok = await postProjects(
      "add_document",
      {
        kind: docKind,
        subtype: docSubtype || undefined,
        result: docKind === "test_report" ? docResult : undefined,
        title: docTitle.trim(),
        url: docUrl.trim() || undefined,
        notes: docNotes.trim() || undefined,
      },
      "Document added to the project register."
    );
    if (ok) {
      setDocTitle("");
      setDocUrl("");
      setDocFileName("");
      setDocNotes("");
      if (docFileInputRef.current) docFileInputRef.current.value = "";
    }
  };

  const defectPeriodEnd = defectPeriodEndProp || project.defectPeriodEnd || null;
  const retentionAlreadyBilled = ["billed", "paid"].includes((retentionMilestoneStatus || "").toLowerCase()) || (ledger as any).retentionBilled > 0;
  const retentionReady = Boolean(finalBillInvoiceId) && !retentionAlreadyBilled;
  const handleRetentionBill = async () => {
    if (busy) return;
    if (!finalBillInvoiceId) {
      showToast("Retention is billed after the final bill. Create the final bill first.", "error");
      return;
    }
    if (retentionAlreadyBilled) {
      showToast("Retention has already been billed.", "error");
      return;
    }
    if (
      !window.confirm(
        `Bill retention of ${formatCurrency(ledger.retention)} now? This prepares and posts the retention invoice to the party ledger in one step.` +
          (defectPeriodEnd ? ` Defect period ends ${formatDate(defectPeriodEnd)}.` : "")
      )
    )
      return;
    try {
      setBusy(true);
      const send = async (extra: Record<string, any>) => {
        const res = await fetch("/api/projects/flow", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "retention_bill", projectId, ...extra }),
        });
        const data = await res.json().catch(() => ({}));
        return { res, data };
      };
      let { res, data } = await send({});
      if (!res.ok && data?.code === "RETENTION_NOT_DUE") {
        const reason = window.prompt(
          `${data.error || "Defect period is not over yet."}\n\nReason for billing retention early (required):`,
          ""
        );
        if (reason === null) return;
        if (!reason.trim()) {
          showToast("A reason is required to bill retention before the defect period ends.", "error");
          return;
        }
        ({ res, data } = await send({ force: true, notes: `Early retention: ${reason.trim()}` }));
      }
      if (!res.ok) throw new Error(data?.error || data?.message || "Retention bill failed");
      const warnings: string[] = Array.isArray(data?.warnings) ? data.warnings : [];
      // One click: immediately post the invoice for the prepared milestone.
      const milestoneId = data?.milestone?.id;
      if (milestoneId) {
        const billRes = await fetch("/api/projects", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "generate_progress_invoice",
            projectId,
            milestoneId,
            force: Boolean(data?.earlyRelease),
            forceReason: data?.earlyRelease ? "Early retention approved in retention step" : undefined,
            notes: "Retention release",
          }),
        });
        const billData = await billRes.json().catch(() => ({}));
        if (!billRes.ok) {
          throw new Error(
            `Retention milestone prepared, but invoicing failed: ${billData?.error || billData?.message || "unknown error"} — bill it from the Billing tab.`
          );
        }
      }
      showToast(
        `Retention billed.${warnings.length ? ` Note: ${warnings.join("; ")}` : ""}`,
        "success"
      );
      await load();
      onRefresh();
    } catch (e: any) {
      showToast(e.message || "Retention bill failed", "error");
    } finally {
      setBusy(false);
    }
  };

  const handleSign = async (doc: CompletionDocument) => {
    if ((doc.status || "").toLowerCase() === "rejected") {
      showToast("A rejected document cannot be signed. Upload a corrected document.", "error");
      return;
    }
    if (!safeHref(doc.url)) {
      showToast("Attach the document file before signing it off.", "error");
      return;
    }
    const name = window.prompt(`Sign-off name for "${doc.title}" (site owner / client rep):`, "");
    if (name === null) return;
    if (!name.trim()) {
      showToast("Signer name is required.", "error");
      return;
    }
    await postProjects(
      "sign_document",
      { documentId: doc.id, signedByName: name.trim() },
      "Document signed."
    );
  };

  const statusChip = (label: string, cls: string) => (
    <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full capitalize", cls)}>
      {label}
    </span>
  );

  const completionMeta: Record<string, { label: string; cls: string }> = {
    none: { label: "Not Submitted", cls: "bg-[#F4F4F5] text-[#52525B]" },
    submitted: { label: "Awaiting Auditor", cls: "bg-amber-100 text-amber-800" },
    auditor_approved: { label: "Auditor Approved", cls: "bg-emerald-100 text-emerald-800" },
    auditor_rejected: { label: "Auditor Rejected", cls: "bg-rose-100 text-rose-800" },
    billed: { label: "Final Bill Created", cls: "bg-blue-100 text-blue-800" },
  };
  const auditMeta: Record<string, { label: string; cls: string }> = {
    none: { label: "Audit Not Started", cls: "bg-[#F4F4F5] text-[#52525B]" },
    in_progress: { label: "Audit In Progress", cls: "bg-amber-100 text-amber-800" },
    cleared: { label: "Audit Cleared", cls: "bg-emerald-100 text-emerald-800" },
    returned: { label: "Returned by Auditor", cls: "bg-rose-100 text-rose-800" },
  };

  const canSubmitCompletion =
    (canManage || isProjectManager === true) &&
    !["submitted", "auditor_approved", "billed"].includes(completionStatus) &&
    auditStatus !== "cleared";
  const auditStartAllowed =
    completionStatus === "submitted" || stage === "work_completed" || stage === "audit" || auditChecks.length > 0;
  const finalBillStatus = String(project.finalBillStatus || "none").toLowerCase();
  const finalBillPending = finalBillStatus === "pending_approval" && !finalBillInvoiceId;
  const canCreateFinalBill =
    canBill &&
    !finalBillInvoiceId &&
    !finalBillPending &&
    auditStatus === "cleared" &&
    completionStatus === "auditor_approved" &&
    ledger.remainingToBill > 0;

  if (loading) {
    return (
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-6 shadow-xs">
        <p className="text-xs text-[#71717A]">Loading completion & audit…</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 flex flex-wrap items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          <p className="text-xs text-rose-800 flex-1 min-w-0 break-words">{loadError}</p>
          <button type="button" onClick={load} className={btnGhost}>
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
      )}

      {/* Completion gate */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-xs font-bold text-[#18181B] flex flex-wrap items-center gap-2">
            <ClipboardCheck className="w-4 h-4 text-[#0D7A5F]" />
            Work Completion Gate
            {statusChip(
              (completionMeta[completionStatus] || completionMeta.none).label,
              (completionMeta[completionStatus] || completionMeta.none).cls
            )}
            {statusChip(
              (auditMeta[auditStatus] || auditMeta.none).label,
              (auditMeta[auditStatus] || auditMeta.none).cls
            )}
            {stage && statusChip(`Stage: ${String(stage).replace(/_/g, " ")}`, "bg-blue-100 text-blue-800")}
            {projectStatus && statusChip(String(projectStatus).replace(/_/g, " "), "bg-[#F4F4F5] text-[#52525B]")}
          </h3>
          <p className="text-[11px] text-[#71717A] mt-0.5 break-words">
            Work completion can only be submitted when every item below is green. The server
            re-checks the same gate and lists anything missing.
          </p>
        </div>
        <div className="p-4 space-y-3">
          <div className="divide-y divide-[#F4F4F5] border border-[#E4E4E7] rounded-lg overflow-hidden">
            {gate.items.map((item) => (
              <div key={item.key} className="px-3 py-2.5 flex items-start gap-2.5">
                {item.ok ? (
                  <Check className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                ) : (
                  <X className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0 flex-1">
                  <p
                    className={cn(
                      "text-xs font-bold break-words",
                      item.ok ? "text-[#18181B]" : "text-rose-700"
                    )}
                  >
                    {item.label}
                  </p>
                  <p className="text-[11px] text-[#71717A] break-words">{item.hint}</p>
                </div>
                <span
                  className={cn(
                    "ml-auto text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0",
                    item.ok ? "bg-emerald-100 text-emerald-800" : "bg-rose-100 text-rose-800"
                  )}
                >
                  {item.ok ? "Ready" : "Missing"}
                </span>
              </div>
            ))}
          </div>
          {gate.missing.length > 0 && (
            <p className="text-[11px] text-rose-700 font-semibold">
              Still missing: {gate.missing.map((m) => m.label).join(" · ")}
            </p>
          )}
          {(canManage || isProjectManager === true) && (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#52525B]">
              <span className="font-bold">Gate applicability:</span>
              {([
                ["testsRequired", "Tests", project.completionTestsRequired !== false],
                ["snagRequired", "Snag", project.completionSnagRequired !== false],
                ["warrantyRequired", "Warranty/O&M", project.completionWarrantyRequired !== false],
                ["feedbackRequired", "Feedback", project.completionFeedbackRequired !== false],
              ] as Array<[string, string, boolean]>).map(([key, label, on]) => (
                <button
                  key={key}
                  type="button"
                  disabled={busy}
                  className={cn(btnGhost, "h-7 px-2 text-[11px]", on ? "text-emerald-700 border-emerald-200" : "text-rose-700 border-rose-200")}
                  onClick={() => {
                    const reason = on
                      ? window.prompt(`Mark ${label} not applicable for this project — reason (required, logged):`, "")
                      : "";
                    if (on && !reason?.trim()) return;
                    postFlow(
                      "update_completion_requirements",
                      { [key]: !on, reason: reason?.trim() || undefined },
                      `${label} ${on ? "marked not applicable" : "required again"}.`
                    );
                  }}
                >
                  {label}: {on ? "Required" : "N/A"}
                </button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {canSubmitCompletion && (
              <button
                type="button"
                disabled={busy || gate.missing.length > 0}
                title={
                  gate.missing.length > 0
                    ? "Complete the gate checklist first"
                    : "Submit work completion for audit"
                }
                onClick={() =>
                  postFlow(
                    "submit_work_completion",
                    {},
                    "Work completion submitted. The project moves to audit."
                  )
                }
                className={btnPrimary}
              >
                <Send className="w-3.5 h-3.5" /> Submit Work Completion
              </button>
            )}
            {!canSubmitCompletion && completionStatus !== "billed" && (
              <p className="text-[11px] text-[#A1A1AA] italic">
                Supervisor reports completion from the app; PM/AM then gets signatures and submits here.
                {project.completionReportedAt
                  ? ` Reported ${formatDate(project.completionReportedAt)}${project.completionReportedBy ? ` by ${project.completionReportedBy}` : ""}.`
                  : ""}
              </p>
            )}
            {completionStatus === "submitted" && (
              <p className="text-[11px] text-amber-700 font-semibold">
                Submitted — waiting for the auditor below.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Site asset/tool requests from the app (module 15) */}
      {(flow?.assetRequests || []).length > 0 && (
        <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
          <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
            <h3 className="text-xs font-bold text-[#18181B]">Asset / Tool Requests (from site app)</h3>
            <p className="text-[11px] text-[#71717A] mt-0.5">PM/AM approves, then Store issues on custody below.</p>
          </div>
          <div className="divide-y divide-[#F4F4F5]">
            {(flow?.assetRequests || []).map((r: any) => (
              <div key={r.id} className="px-4 py-2.5 flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold text-[#18181B]">{r.assetName} ×{r.quantity}</span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-zinc-100 text-zinc-700">{r.status}</span>
                <span className="text-[11px] text-[#71717A]">{r.requestedByName || ""}{r.purpose ? ` · ${r.purpose}` : ""}{r.decisionNote ? ` · ${r.decisionNote}` : ""}</span>
                {r.status === "requested" && (canManage || isProjectManager === true) && (
                  <span className="ml-auto flex gap-1.5">
                    <button type="button" disabled={busy} className={btnPrimary}
                      onClick={() => postFlow("asset_request_decide", { requestId: r.id, decision: "approve" }, "Asset request approved — Store can issue it below.")}>
                      Approve
                    </button>
                    <button type="button" disabled={busy} className={btnGhost}
                      onClick={() => {
                        const note = window.prompt("Reason for rejecting this asset request:");
                        if (!note?.trim()) return;
                        postFlow("asset_request_decide", { requestId: r.id, decision: "reject", note: note.trim() }, "Asset request rejected.");
                      }}>
                      Reject
                    </button>
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Asset custody — issue/return here so the gate is never a dead-end */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-xs font-bold text-[#18181B]">Asset Custody</h3>
          <p className="text-[11px] text-[#71717A] mt-0.5">Tools/assets issued to site must be returned before work completion can be submitted.</p>
        </div>
        <div className="p-4 space-y-3">
          {assetCustody.length === 0 ? (
            <p className="text-xs text-[#71717A] italic">No assets issued on this project.</p>
          ) : (
            <div className="divide-y divide-[#F4F4F5] border border-[#E4E4E7] rounded-lg overflow-hidden">
              {assetCustody.map((a: any) => {
                const open = ["issued", "acknowledged", "return_requested"].includes(a.status || "issued");
                const statusLabel =
                  a.status === "return_requested" ? "Return requested — confirm take-back"
                  : a.status === "acknowledged" ? "Acknowledged — still out"
                  : a.status === "lost" ? "Lost (confirmed)"
                  : a.status === "damaged" ? "Damaged (confirmed)"
                  : open ? "Issued — still out" : "Returned";
                return (
                  <div key={a.id} className="px-3 py-2.5 flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-[#18181B] min-w-0 break-words">
                      {a.assetName || "Asset"}{a.assetTag ? ` (${a.assetTag})` : a.assetId ? "" : " · unregistered"}
                    </span>
                    <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full", open ? "bg-amber-100 text-amber-800" : "bg-emerald-100 text-emerald-800")}>
                      {statusLabel}
                    </span>
                    <span className="text-[11px] text-[#71717A] break-words">
                      {a.issuedToName ? `To ${a.issuedToName}` : ""}{a.issuedBy ? ` · by ${a.issuedBy}` : ""}
                      {a.acknowledgedAt ? ` · acknowledged ${formatDate(a.acknowledgedAt)}` : ""}
                      {a.returnedAt ? ` · returned ${formatDate(a.returnedAt)}` : ""}
                      {a.returnedBy ? ` · take-back by ${a.returnedBy}` : ""}
                      {a.conditionNotes ? ` · ${a.conditionNotes}` : ""}
                    </span>
                    {open && canCustody && (
                      <button
                        type="button"
                        disabled={busy}
                        className={cn(btnGhost, "ml-auto")}
                        onClick={() => {
                          const verdict = (window.prompt(
                            `Confirm take-back of "${a.assetName || "asset"}". Type ok, damaged or lost:`,
                            "ok"
                          ) || "").trim().toLowerCase();
                          if (!verdict) return;
                          if (!["ok", "damaged", "lost"].includes(verdict)) {
                            showToast("Type ok, damaged or lost.", "error");
                            return;
                          }
                          const note = window.prompt("Condition note on take-back:", "");
                          if (note === null) return;
                          postFlow(
                            "return_asset",
                            { custodyId: a.id, verdict, conditionNotes: note.trim() || undefined },
                            verdict === "ok" ? "Take-back confirmed." : `Asset confirmed ${verdict}.`
                          );
                        }}
                      >
                        <Check className="w-3.5 h-3.5" /> Confirm Take-Back
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {canCustody && (
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={assetRegisterId}
                onChange={(e) => setAssetRegisterId(e.target.value)}
                className={cn(selectCls, "min-w-0 sm:max-w-[260px]")}
                aria-label="Registered asset"
              >
                <option value="">Unregistered tool / PPE (type name)</option>
                {registerAssets
                  .filter((a: any) => a.status !== "Under Repair")
                  .map((a: any) => (
                    <option key={a.id} value={a.id}>
                      {a.tag} — {a.name} ({a.status})
                    </option>
                  ))}
              </select>
              {!assetRegisterId && (
                <input value={assetName} onChange={(e) => setAssetName(e.target.value)} placeholder="Asset / tool name (unregistered)" className={cn(inputCls, "min-w-0 sm:max-w-[240px]")} />
              )}
              <select
                value={assetIssuedTo}
                onChange={(e) => setAssetIssuedTo(e.target.value)}
                className={cn(selectCls, "min-w-0 sm:max-w-[220px]")}
                aria-label="Issued to"
              >
                <option value="">Issued to (project team)…</option>
                {(flow?.siteAttendance?.team || []).map((m: any) => (
                  <option key={m.employeeId} value={m.employeeId}>
                    {m.name} ({String(m.projectRole || "").replace(/_/g, " ")})
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={busy || !assetIssuedTo || (!assetRegisterId && !assetName.trim())}
                className={btnPrimary}
                onClick={async () => {
                  const ok = await postFlow(
                    "issue_asset",
                    assetRegisterId
                      ? { assetId: assetRegisterId, issuedToId: assetIssuedTo }
                      : { assetName: assetName.trim(), issuedToId: assetIssuedTo },
                    "Asset issued — holder acknowledges in the app."
                  );
                  if (ok) { setAssetName(""); setAssetRegisterId(""); }
                }}
              >
                <Plus className="w-3.5 h-3.5" /> Issue Asset
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Audit checklist */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#0D7A5F]" />
            Audit Checklist
            {auditChecks.length > 0 && (
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B]">
                {checksCleared}/{auditChecks.length} cleared
              </span>
            )}
          </h3>
          <span className="ml-auto flex flex-wrap items-center gap-2">
            {canAudit && auditStatus !== "cleared" && (
              <button
                type="button"
                disabled={busy || !auditStartAllowed}
                title={
                  auditStartAllowed
                    ? auditChecks.length > 0
                      ? "Restart audit (cleared checks are wiped back to pending)"
                      : "Start audit and create the checklist"
                    : "Audit starts after work completion is submitted"
                }
                onClick={() => {
                  if (auditChecks.length > 0) {
                    const reason = window.prompt(
                      "Restarting the audit wipes every cleared/returned check back to pending. Reason for restart (required):",
                      ""
                    );
                    if (reason === null) return;
                    if (!reason.trim()) {
                      showToast("A reason is required to restart the audit.", "error");
                      return;
                    }
                    postFlow("audit_start", { notes: reason.trim(), reason: reason.trim() }, "Audit restarted — checklist reset.");
                    return;
                  }
                  postFlow("audit_start", {}, "Audit started — checklist created.");
                }}
                className={btnPrimary}
              >
                <ShieldCheck className="w-3.5 h-3.5" />{" "}
                {auditChecks.length > 0 ? "Restart Audit" : "Start Audit"}
              </button>
            )}
            {canAudit && auditChecks.length > 0 && auditStatus !== "cleared" && (
              <>
                <button
                  type="button"
                  disabled={busy || !auditReadyToClear}
                  title={auditReadyToClear ? "Clear the audit" : "Every check must be cleared first"}
                  onClick={() =>
                    postFlow("audit_clear", {}, "Audit cleared. Final bill can now be created.")
                  }
                  className={btnPrimary}
                >
                  <Check className="w-3.5 h-3.5" /> Clear Audit
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    const note = window.prompt("Reason for returning the audit (required):", "");
                    if (note === null) return;
                    if (!note.trim()) {
                      showToast("A reason is required when returning the audit.", "error");
                      return;
                    }
                    postFlow(
                      "audit_return",
                      { notes: note.trim() || undefined, note: note.trim() || undefined },
                      "Audit returned for correction."
                    );
                  }}
                  className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
                >
                  <X className="w-3.5 h-3.5" /> Return Audit
                </button>
              </>
            )}
          </span>
        </div>
        <div className="p-4 space-y-2">
          {auditChecks.length === 0 ? (
            <p className="text-xs text-[#71717A] italic">
              {canAudit
                ? auditStartAllowed
                  ? "No audit checklist yet. Start the audit to create the standard checklist."
                  : "Audit can start once work completion is submitted (gate above)."
                : "No audit checklist yet — the auditor starts it after work completion is submitted."}
            </p>
          ) : (
            auditChecks.map((check) => {
              const status = (check.status || "pending").toLowerCase();
              const payload = {
                checkId: check.id,
                auditCheckId: check.id,
                checkKey: check.checkKey || undefined,
              };
              return (
                <div
                  key={check.id}
                  className="border border-[#E4E4E7] rounded-lg px-3 py-2.5 space-y-2"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {status === "cleared" ? (
                      <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                    ) : status === "returned" ? (
                      <X className="w-4 h-4 text-rose-600 shrink-0" />
                    ) : (
                      <span className="w-4 h-4 rounded-full border-2 border-[#D4D4D8] shrink-0" />
                    )}
                    <span className="text-xs font-bold text-[#18181B] min-w-0 break-words">{check.label}</span>
                    <span
                      className={cn(
                        "text-[10px] font-bold px-2 py-0.5 rounded-full capitalize",
                        status === "cleared"
                          ? "bg-emerald-100 text-emerald-800"
                          : status === "returned"
                            ? "bg-rose-100 text-rose-800"
                            : "bg-amber-100 text-amber-800"
                      )}
                    >
                      {status}
                    </span>
                    {(check.checkedBy || check.updatedAt) && (
                      <span className="text-[10px] text-[#A1A1AA]">
                        {check.checkedBy ? `by ${check.checkedBy}` : ""}
                        {check.updatedAt ? ` · ${formatDate(check.updatedAt)}` : ""}
                      </span>
                    )}
                  </div>
                  {check.notes && <p className="text-[11px] text-[#71717A] break-words">{check.notes}</p>}
                  {canAudit && auditStatus !== "cleared" && (
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        value={checkNotes[check.id] || ""}
                        onChange={(e) =>
                          setCheckNotes((prev) => ({ ...prev, [check.id]: e.target.value }))
                        }
                        placeholder="Auditor note (optional)"
                        className={cn(inputCls, "min-w-0 sm:max-w-[260px]")}
                      />
                      <button
                        type="button"
                        disabled={busy || status === "cleared"}
                        onClick={() =>
                          postFlow(
                            "audit_check_update",
                            {
                              ...payload,
                              status: "cleared",
                              decision: "cleared",
                              notes: checkNotes[check.id]?.trim() || undefined,
                            },
                            `Check cleared: ${check.label}`
                          )
                        }
                        className={btnPrimary}
                      >
                        <Check className="w-3.5 h-3.5" /> Clear
                      </button>
                      <button
                        type="button"
                        disabled={busy || status === "returned"}
                        onClick={() => {
                          if (!checkNotes[check.id]?.trim()) {
                            showToast("Add a note explaining why this check is returned.", "error");
                            return;
                          }
                          postFlow(
                            "audit_check_update",
                            {
                              ...payload,
                              status: "returned",
                              decision: "returned",
                              notes: checkNotes[check.id].trim(),
                            },
                            `Check returned: ${check.label}`
                          );
                        }}
                        className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
                      >
                        <X className="w-3.5 h-3.5" /> Return
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
          {auditStatus === "cleared" && (
            <p className="text-[11px] text-emerald-700 font-semibold flex items-center gap-1.5">
              <Check className="w-3.5 h-3.5" /> Audit cleared — the final bill can be created
              below.
            </p>
          )}
          {auditStatus === "returned" && (
            <p className="text-[11px] text-rose-700 font-semibold">
              Audit returned — fix the returned checks and resubmit work completion.
            </p>
          )}
        </div>
      </div>

      {/* Final bill + party ledger */}
      <div id="project-completion-create" className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden scroll-mt-24">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <Scale className="w-4 h-4 text-[#0D7A5F]" />
            Final Bill & Party Ledger
          </h3>
          <span className="ml-auto flex flex-wrap items-center gap-2">
            {retentionAlreadyBilled && statusChip("Retention Billed", "bg-blue-100 text-blue-800")}
            {(canManage || canBill) && ledger.retention > 0 && !retentionAlreadyBilled && (
              <span className="flex flex-col items-end gap-1">
                <button
                  type="button"
                  disabled={busy || !retentionReady}
                  title={retentionReady ? "Bill retention (posts the invoice)" : "Retention is billed after the final bill"}
                  onClick={handleRetentionBill}
                  className={btnGhost}
                >
                  <Receipt className="w-3.5 h-3.5" /> Retention Bill
                </button>
                {!finalBillInvoiceId && (
                  <span className="max-w-[260px] text-right text-[11px] font-semibold text-amber-700">
                    Blocked: retention is billed after the final bill{defectPeriodEnd ? ` (defect period ends ${formatDate(defectPeriodEnd)})` : ""}.
                  </span>
                )}
              </span>
            )}
            {canBill && !finalBillInvoiceId && (
              <span className="flex flex-col items-end gap-1">
              <button
                type="button"
                disabled={busy || !canCreateFinalBill}
                title={
                  canCreateFinalBill
                    ? "Create the final bill for the remaining contract value"
                    : auditStatus !== "cleared" && completionStatus !== "auditor_approved"
                      ? "Audit must be cleared before the final bill"
                      : "Nothing left to bill"
                }
                onClick={() => {
                  if (
                    window.confirm(
                      `Create the final bill of ${formatCurrency(ledger.remainingToBill)} (contract ${formatCurrency(ledger.contract)} - retention ${formatCurrency(ledger.retention)} - invoiced ${formatCurrency(ledger.invoiced)})? Retention is billed separately.`
                    )
                  )
                    postProjects("create_final_bill", {}, "Final bill created — sent to Head of Accounts for approval.");
                }}
                className={btnPrimary}
              >
                <Receipt className="w-3.5 h-3.5" /> Create Final Bill
              </button>
              {!canCreateFinalBill && (
                <span className="max-w-[260px] text-right text-[11px] font-semibold text-amber-700">
                  {auditStatus !== "cleared" && completionStatus !== "auditor_approved"
                    ? "Blocked: audit must be cleared (or completion auditor-approved) before the final bill."
                    : "Nothing left to bill."}
                </span>
              )}
              </span>
            )}
            {finalBillPending && statusChip(`Final Bill Pending Head Approval${project.finalBillRequestedBy ? ` (${project.finalBillRequestedBy})` : ""}`, "bg-amber-100 text-amber-800")}
            {finalBillPending && canApproveFinalBill && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Approve and post the final bill of ${formatCurrency(ledger.remainingToBill)}?`))
                      postProjects("approve_final_bill", {}, "Final bill approved and posted.");
                  }}
                  className={btnPrimary}
                >
                  <Receipt className="w-3.5 h-3.5" /> Approve Final Bill (Head)
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => postProjects("reject_final_bill", {}, "Final bill request rejected.")}
                  className={btnGhost}
                >
                  Reject
                </button>
              </>
            )}
            {finalBillInvoiceId && statusChip("Final Bill Created", "bg-blue-100 text-blue-800")}
            <button
              type="button"
              className={btnGhost}
              onClick={() => {
                const rows = [
                  ["Contract Value", ledger.contract],
                  ["Advance Received", ledger.advance],
                  ["Invoiced So Far", ledger.invoiced],
                  ["Final Bill (contract - retention - invoiced)", ledger.remainingToBill],
                  ["Retention Held", (ledger as any).retentionHeldNow ?? ledger.retention],
                  ["Retention Billed", (ledger as any).retentionBilled || 0],
                  ["Total Received from Party", ledger.received],
                  ["Balance Receivable", ledger.balanceReceivable],
                  ["Excess Advance — Liability", ledger.excessAdvance],
                  ["Over-Received vs Contract", ledger.overReceived],
                ]
                  .map(([l, v]) => `<tr><td>${escapeHtml(l)}</td><td class="r">${escapeHtml(formatCurrency(Number(v)))}</td></tr>`)
                  .join("");
                const gateRows = gate.items
                  .map((i) => `<tr><td>${escapeHtml(i.label)}</td><td>${i.ok ? "Ready" : "Missing"}</td></tr>`)
                  .join("");
                if (!printDocument("Completion Gate & Party Ledger", `<h1>Completion Gate & Party Ledger</h1><div class="sub">Completion: ${escapeHtml(completionStatus)} · Audit: ${escapeHtml(auditStatus)}</div><h2>Gate</h2><table>${gateRows}</table><h2>Party Ledger</h2><table>${rows}</table>`))
                  showToast("Allow pop-ups to print.", "error");
              }}
            >
              Print
            </button>
          </span>
        </div>
        <div className="p-4">
          <div className="divide-y divide-[#F4F4F5] border border-[#E4E4E7] rounded-lg overflow-hidden">
            {[
              { label: "Contract Value", value: ledger.contract, bold: true },
              { label: "Advance Received", value: ledger.advance },
              { label: "Invoiced So Far (progress bills)", value: ledger.invoiced },
              {
                label: finalBillInvoiceId
                  ? "Final Bill"
                  : ledger.remainingToBill < 0
                    ? "Final Bill (OVER-BILLED — invoiced exceeds contract minus retention)"
                    : "Final Bill (contract - retention - invoiced)",
                value: ledger.remainingToBill,
                cls: ledger.remainingToBill < 0 ? "text-rose-700" : undefined,
              },
              {
                label: `Retention Held${ledger.retentionPercent > 0 ? ` (${ledger.retentionPercent}%)` : ""}${(ledger as any).retentionBilled > 0 ? ` · billed ${formatCurrency((ledger as any).retentionBilled)}` : ""}`,
                value: (ledger as any).retentionHeldNow ?? ledger.retention,
              },
              { label: "Total Received from Party", value: ledger.received },
              {
                label: "Balance Receivable (invoiced incl. tax − paid)",
                value: ledger.balanceReceivable,
                bold: true,
                cls: ledger.balanceReceivable > 0 ? "text-[#0D7A5F]" : "text-[#18181B]",
              },
              {
                label: "Excess Advance — Liability (advance not yet adjusted against bills)",
                value: ledger.excessAdvance,
                cls: ledger.excessAdvance > 0 ? "text-rose-700" : "text-[#18181B]",
              },
              ...(ledger.overReceived > 0
                ? [
                    {
                      label: "Over-Received vs Contract (refund / adjust)",
                      value: ledger.overReceived,
                      cls: "text-rose-700",
                    },
                  ]
                : []),
            ].map((row) => (
              <div key={row.label} className="px-3 py-2.5 flex items-center gap-3">
                <span
                  className={cn(
                    "text-xs flex-1 min-w-0",
                    row.bold ? "font-bold text-[#18181B]" : "font-semibold text-[#52525B]"
                  )}
                >
                  {row.label}
                </span>
                <span
                  className={cn(
                    "font-mono text-xs shrink-0 whitespace-nowrap",
                    row.bold ? "font-bold" : "font-semibold",
                    row.cls || "text-[#18181B]"
                  )}
                >
                  {formatCurrency(row.value)}
                </span>
              </div>
            ))}
          </div>
          <p className="text-[11px] text-[#A1A1AA] mt-2">
            {canBill
              ? auditStatus === "cleared" || completionStatus === "auditor_approved"
                ? "Audit is cleared — the final bill covers the remaining contract value; retention is billed separately when the defect period ends."
                : "The final bill unlocks once the audit is cleared."
              : "Final bill is created by Accounts (create-bill permission) after audit clearance."}
          </p>
        </div>
      </div>

      {/* Documents grouped by kind */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <FileText className="w-4 h-4 text-[#0D7A5F]" />
            Project Document Register
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B]">
              {documents.length}
            </span>
          </h3>
          <p className="text-[11px] text-[#71717A] mt-0.5 break-words">
            Every project document in one place — survey to retention. Signed WCC, MIR and DC
            feed the completion gate above.
          </p>
        </div>
        <div className="p-4 space-y-4">
          {groupedDocs.map((group) => (
            <div key={group.kind}>
              <h4 className="text-[11px] font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                {group.label}
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B]">
                  {group.docs.length}
                </span>
                {canAddDocument && (
                  <button
                    type="button"
                    onClick={() => {
                      setDocKind(group.kind);
                      document.getElementById("project-completion-doc-create")?.scrollIntoView({ behavior: "smooth", block: "center" });
                      window.setTimeout(() => docTitleInputRef.current?.focus({ preventScroll: true }), 350);
                    }}
                    className="text-[10px] font-bold text-[#0D7A5F] hover:underline normal-case tracking-normal"
                  >
                    Add here
                  </button>
                )}
              </h4>
              {group.docs.length === 0 ? (
                <p className="text-[11px] text-[#A1A1AA] italic mt-1">No documents yet.</p>
              ) : (
                <div className="divide-y divide-[#F4F4F5] border border-[#E4E4E7] rounded-lg overflow-hidden mt-1.5">
                  {group.docs.map((doc) => {
                    const status = (doc.status || "pending").toLowerCase();
                    return (
                      <div key={doc.id} className="px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-bold text-[#18181B] min-w-0 break-words">{doc.title}</span>
                          {doc.revisionNo ? (
                            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#F4F4F5] text-[#52525B]">
                              Rev {doc.revisionNo}
                            </span>
                          ) : null}
                          <span
                            className={cn(
                              "text-[10px] font-bold px-2 py-0.5 rounded-full capitalize",
                              status === "approved"
                                ? "bg-emerald-100 text-emerald-800"
                                : status === "rejected"
                                  ? "bg-rose-100 text-rose-800"
                                  : "bg-amber-100 text-amber-800"
                            )}
                          >
                            {status === "am_approved" ? "AM approved — awaiting PM" : status.replace(/_/g, " ")}
                          </span>
                          {safeHref(doc.url) && (
                            <a
                              href={safeHref(doc.url) as string}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#0D7A5F] hover:underline"
                            >
                              <ExternalLink className="w-3 h-3" /> Open file
                            </a>
                          )}
                          <span className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
                            {canDocsApprove &&
                              (status === "pending_approval" || status === "am_approved") && (
                                <>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => {
                                      if (!safeHref(doc.url)) {
                                        showToast("Attach the document file before approving it.", "error");
                                        return;
                                      }
                                      postProjects(
                                        "approve_document",
                                        { documentId: doc.id },
                                        status === "am_approved"
                                          ? "PM approval recorded (step 2 of 2) — drawing approved."
                                          : doc.kind === "drawing" || doc.kind === "as_built"
                                            ? "AM approval recorded (step 1 of 2) — now awaiting PM approval."
                                            : "Document approved."
                                      );
                                    }}
                                    className={cn(btnGhost, "h-7 px-2 text-[11px] text-emerald-700 border-emerald-200 hover:bg-emerald-50")}
                                  >
                                    <Check className="w-3 h-3" /> {status === "am_approved" ? "Approve (PM step 2)" : doc.kind === "drawing" || doc.kind === "as_built" ? "Approve (AM step 1)" : "Approve"}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => {
                                      // Drawing rejects need a reason at
                                      // either step (draftsman loop).
                                      const isDrawing = doc.kind === "drawing" || doc.kind === "as_built";
                                      const reason = isDrawing
                                        ? window.prompt(`Reason for rejecting "${doc.title}" at ${status === "am_approved" ? "PM step 2" : "AM step 1"} (required — the draftsman sees it):`, "")
                                        : null;
                                      if (isDrawing && !reason?.trim()) return;
                                      postProjects(
                                        "reject_document",
                                        { documentId: doc.id, ...(reason?.trim() ? { reason: reason.trim() } : {}) },
                                        "Document rejected with reason."
                                      );
                                    }}
                                    className={cn(btnGhost, "h-7 px-2 text-[11px] text-rose-700 border-rose-200 hover:bg-rose-50")}
                                  >
                                    <X className="w-3 h-3" /> Reject
                                  </button>
                                </>
                              )}
                            {status === "rejected" && (
                              <span className="text-[11px] font-semibold text-rose-700">Rejected — upload a corrected document below.</span>
                            )}
                            {canDocsApprove && status !== "rejected" && !doc.signedByName && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleSign(doc)}
                                className={cn(btnGhost, "h-7 px-2 text-[11px]")}
                              >
                                <PenLine className="w-3 h-3" /> Sign
                              </button>
                            )}
                          </span>
                        </div>
                        {(doc.notes || doc.signedByName || doc.uploadedBy || doc.createdAt) && (
                          <p className="text-[11px] text-[#71717A] mt-0.5 break-words">
                            {doc.notes && <span>{doc.notes} </span>}
                            {doc.signedByName && (
                              <span className="text-emerald-700 font-semibold">
                                Signed by {doc.signedByName}
                                {doc.signedAt ? ` on ${formatDate(doc.signedAt)}` : ""}
                              </span>
                            )}
                            {doc.uploadedBy && <span> · Uploaded by {doc.uploadedBy}</span>}
                            {doc.createdAt && <span> · {formatDate(doc.createdAt)}</span>}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ))}

          {/* Add document */}
          <div id="project-completion-doc-create" className="pt-3 border-t border-dashed border-[#E4E4E7] scroll-mt-24">
            <h4 className="text-[11px] font-bold text-[#18181B] uppercase tracking-wider mb-2">
              Add Document
            </h4>
            {canAddDocument ? (
              <div className="space-y-2">
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                  <select
                    value={docKind}
                    onChange={(e) => { setDocKind(e.target.value); setDocSubtype(""); }}
                    className={cn(selectCls, "sm:col-span-3")}
                    aria-label="Document kind"
                  >
                    {DOC_KINDS.map((k) => (
                      <option key={k.kind} value={k.kind}>
                        {k.label}
                      </option>
                    ))}
                  </select>
                  {["test_report", "snag", "warranty"].includes(docKind) && (
                    <select
                      value={docSubtype}
                      onChange={(e) => setDocSubtype(e.target.value)}
                      className={cn(selectCls, "sm:col-span-3")}
                      aria-label="Document subtype"
                    >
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
                    <select
                      value={docResult}
                      onChange={(e) => setDocResult(e.target.value)}
                      className={cn(selectCls, "sm:col-span-2")}
                      aria-label="Test result"
                    >
                      <option value="pass">Result: Pass</option>
                      <option value="fail">Result: Fail</option>
                    </select>
                  )}
                  <input
                    ref={docTitleInputRef}
                    value={docTitle}
                    onChange={(e) => setDocTitle(e.target.value)}
                    placeholder="Title e.g. Signed WCC — ground floor"
                    className={cn(inputCls, "sm:col-span-4")}
                  />
                  <input
                    value={docNotes}
                    onChange={(e) => setDocNotes(e.target.value)}
                    placeholder="Notes (optional)"
                    className={cn(inputCls, "sm:col-span-3")}
                  />
                  <label className={cn(btnGhost, "cursor-pointer justify-center sm:col-span-2")}>
                    <Upload className="w-3.5 h-3.5" /> Upload file
                    <input
                      ref={docFileInputRef}
                      type="file"
                      accept={UPLOAD_ACCEPT}
                      className="hidden"
                      onChange={(e) => readDocFile(e.target.files?.[0])}
                    />
                  </label>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={docUrl.startsWith("data:") ? "" : docUrl}
                    onChange={(e) => {
                      setDocUrl(e.target.value);
                      setDocFileName("");
                    }}
                    placeholder="…or paste file URL"
                    className={cn(inputCls, "min-w-0 sm:max-w-[320px]")}
                  />
                  {docFileName && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 min-w-0 max-w-full [overflow-wrap:anywhere]">
                      <Check className="w-3.5 h-3.5 shrink-0" /> {docFileName}
                      <button
                        type="button"
                        aria-label="Remove file"
                        onClick={() => {
                          setDocUrl("");
                          setDocFileName("");
                          if (docFileInputRef.current) docFileInputRef.current.value = "";
                        }}
                        className="text-[#A1A1AA] hover:text-rose-600 shrink-0"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </span>
                  )}
                  <button type="button" onClick={handleAddDocument} disabled={busy} className={btnPrimary}>
                    <Plus className="w-3.5 h-3.5" /> Add Document
                  </button>
                </div>
              </div>
            ) : (
              <p className="text-[11px] text-[#A1A1AA] italic">
                Documents are added by the PM/AM, supervisor (site records), store (asset/DC/MIR) or feedback team.
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
