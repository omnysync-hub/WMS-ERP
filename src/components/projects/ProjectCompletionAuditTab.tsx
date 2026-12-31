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
  Wrench,
} from "lucide-react";
import { cn, formatCurrency, formatDate, readableNote } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import { finalBillRemaining, retentionHeld, safeHref, isValidFileUrl, readUploadAsDataUrl, UPLOAD_ACCEPT, printDocument, escapeHtml } from "@/components/projects/projectUiUtils";
import { askChoice, askConfirm, askText } from "@/lib/dialog";
import Link from "next/link";
import { Dot, IconChip, look, Meter, StepLine, toneOf, type Step } from "@/components/ui/Look";
import SearchPick from "@/components/ui/SearchPick";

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
  /** Show only the tool requests and handover (the Tools page). */
  toolsOnly?: boolean;
  /** True when the signed-in user is this project's PM (document upload/sign). */
  isProjectManager?: boolean;
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

const inputCls =
  "h-9 px-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const selectCls =
  "h-9 px-2 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-9 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-9 px-3 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-sm font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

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
  toolsOnly = false,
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

  const [assetName, setAssetName] = useState("");
  const [assetIssuedTo, setAssetIssuedTo] = useState("");
  const [assetRegisterId, setAssetRegisterId] = useState("");
  const [registerAssets, setRegisterAssets] = useState<any[]>([]);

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
  const openSlips: string[] = useMemo(
    () => (Array.isArray(flow?.openPettySlips) ? flow.openPettySlips.map(String) : []),
    [flow]
  );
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
        label: "Work completion certificate, signed",
        ok: signedOfKind("wcc"),
        hint: anyOfKind("wcc")
          ? "It is uploaded. It still needs approval and the client's signature."
          : "Upload it, then record who signed.",
      },
      {
        key: "mir",
        label: "Material inspections approved",
        ok: incompleteMaterials.length === 0,
        hint:
          activeMaterials.length === 0
            ? "No material requests on this project — not required."
            : incompleteMaterials.length === 0
              ? "Every material request is installed with signed DC + approved MIR."
              : `Still to do: ${incompleteNames}${incompleteMaterials.length > 4 ? " and more" : ""}`,
      },
      {
        key: "dc",
        label: "Delivery challans signed",
        ok: activeMaterials.every((r) => Boolean(r.signedDcUrl)),
        hint:
          activeMaterials.length === 0
            ? "No material requests on this project — not required."
            : activeMaterials.every((r) => Boolean(r.signedDcUrl))
              ? "Every material request has its signed DC recorded."
              : "Some material has no signed challan yet.",
      },
      {
        key: "material_pending",
        label: "All material installed",
        ok: pendingMaterials.length === 0,
        hint:
          pendingMaterials.length === 0
            ? "No material request is still waiting, in transit or only delivered."
            : `${pendingMaterials.length} still to finish`,
      },
      {
        key: "assets",
        label: "All tools returned",
        ok: assetsOut.length === 0,
        hint:
          assetsOut.length === 0
            ? assetCustody.length === 0
              ? "No tools were given to this project."
              : "Every tool is back."
            : `Still out: ${assetsOut
                .map((a) => a.assetName || "asset")
                .slice(0, 4)
                .join(", ")}${assetsOut.length > 4 ? "…" : ""}`,
      },
      {
        key: "tests",
        label: "Test reports passed",
        ok:
          project.completionTestsRequired === false ||
          (approvedDoc("test_report", "pressure_vacuum_gas", "pass") &&
            approvedDoc("test_report", "tc", "pass")),
        hint:
          project.completionTestsRequired === false
            ? "Not needed on this project."
            : "Two files: the pressure, vacuum and gas test, and the testing and commissioning report.",
      },
      {
        key: "snag",
        label: "Snag list closed and signed",
        ok:
          project.completionSnagRequired === false ||
          (approvedDoc("snag", "snag_list") && signedDoc("snag", "snag_closure")),
        hint:
          project.completionSnagRequired === false
            ? "Not needed on this project."
            : "The snag list, then the closure signed by the client.",
      },
      {
        key: "warranty_docs",
        label: "Warranty certificate + O&M manual",
        ok:
          project.completionWarrantyRequired === false ||
          (approvedDoc("warranty", "warranty_cert") && approvedDoc("warranty", "om_manual")),
        hint:
          project.completionWarrantyRequired === false
            ? "Not needed on this project."
            : "Two files: the warranty certificate and the O&M manual.",
      },
      {
        key: "as_built",
        label: "As-built drawings",
        ok:
          !(
            project.drawingsRequired ||
            documents.some((d) => canonicalKind(d.kind) === "drawing" && (d.status || "").toLowerCase() === "approved")
          ) || approvedDoc("as_built"),
        hint: "Needed because this project has drawings.",
      },
      {
        key: "feedback",
        label: "Client feedback",
        ok:
          project.completionFeedbackRequired === false ||
          Boolean(project.feedbackRecordedAt) ||
          approvedDoc("feedback"),
        hint:
          project.completionFeedbackRequired === false
            ? "Not needed on this project."
            : "Record what the client said.",
      },
      {
        key: "petty",
        label: "Petty cash closed",
        ok: openSlips.length === 0 && pettyOpen.length === 0 && pettyUncleared.length === 0 && pettyOtherUnfinished.length === 0,
        hint:
          openSlips.length + pettyHintParts.length > 0
            ? `${[...openSlips, ...pettyHintParts].join("; ")}. Finish them on the Petty cash page.`
            : "Nothing is open.",
      },
    ];
    return { items, missing: items.filter((i) => !i.ok), pettyUncleared };
  }, [documents, materialRequests, assetCustody, pettyDays, openSlips, project]);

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
      !(await askConfirm(
        `Bill retention of ${formatCurrency(ledger.retention)} now? This prepares and posts the retention invoice to the party ledger in one step.` +
          (defectPeriodEnd ? ` Defect period ends ${formatDate(defectPeriodEnd)}.` : ""), { confirmLabel: "Bill retention" }))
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
        const reason = (await askText(
          `${data.error || "Defect period is not over yet."}\n\nReason for billing retention early (required):`, { confirmLabel: "Bill early", required: true }));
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

  /** Where each unfinished check is fixed. */
  const fixFor = (key: string): { label: string; href: string } | null => {
    const to = (slug: string, extra = "") => `/projects/${slug}?project=${encodeURIComponent(projectId)}${extra}`;
    const paper = (kind: string, subtype?: string) => {
      const has = documents.some((d) => canonicalKind(d.kind) === kind && (!subtype || d.subtype === subtype) && !["rejected", "withdrawn"].includes((d.status || "").toLowerCase()));
      return has || !canAddDocument ? { label: "Open", href: to("documents") } : { label: "Upload", href: to("documents", `&add=${kind}${subtype ? `:${subtype}` : ""}`) };
    };
    const firstOpen = (kind: string, a: string, b: string) => (paper(kind, a).label === "Upload" ? paper(kind, a) : paper(kind, b));
    switch (key) {
      case "wcc": return paper("wcc");
      case "mir": case "dc": case "material_pending": return { label: "Open", href: to("material-requests") };
      case "assets": return { label: "Open", href: to("tools") };
      case "tests": return firstOpen("test_report", "pressure_vacuum_gas", "tc");
      case "snag": return firstOpen("snag", "snag_list", "snag_closure");
      case "warranty_docs": return firstOpen("warranty", "warranty_cert", "om_manual");
      case "as_built": return paper("as_built");
      case "feedback": return { label: "Open", href: to("flow", "&step=14") };
      case "petty": return { label: "Open", href: to("petty-cash") };
      default: return null;
    }
  };

  const statusChip = (label: string, cls: string) => (
    <span className={cn("text-[11px] font-bold px-2 py-0.5 rounded-full capitalize", cls)}>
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

  if (loading && !flow) {
    return (
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-6 shadow-xs">
        <p className="text-xs text-[#71717A]">Loading…</p>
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

      {/* Completion checklist */}
      {!toolsOnly && (
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-sm font-semibold text-[#18181B] flex flex-wrap items-center gap-2">
            <ClipboardCheck className="w-4 h-4 text-[#0D7A5F]" />
            Work completion
            {statusChip(
              (completionMeta[completionStatus] || completionMeta.none).label,
              (completionMeta[completionStatus] || completionMeta.none).cls
            )}
          </h3>
          <div className="mt-3">
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span className="text-[#18181B]"><span className="font-semibold">{gate.items.length - gate.missing.length} of {gate.items.length}</span> done</span>
              <span className={gate.missing.length ? "text-[#71717A]" : "font-semibold text-[#0A624C]"}>{gate.missing.length ? `${gate.missing.length} left` : canSubmitCompletion ? "All good, send for audit" : "All good"}</span>
            </div>
            <div className="h-2 rounded-full bg-[#E4E4E7] mt-1.5 overflow-hidden" role="progressbar" aria-label="Checks done" aria-valuemin={0} aria-valuemax={gate.items.length} aria-valuenow={gate.items.length - gate.missing.length}>
              <div className="h-full rounded-full bg-[#0D7A5F]" style={{ width: `${(100 * (gate.items.length - gate.missing.length)) / Math.max(1, gate.items.length)}%` }} />
            </div>
          </div>
        </div>
        <div className="p-4 space-y-4">
          {gate.missing.length > 0 && (
            <ul className="divide-y divide-[#F4F4F5]">
              {gate.missing.map((item) => {
                const fix = fixFor(item.key);
                return (
                  <li key={item.key} className="py-3 first:pt-0 flex items-center gap-3">
                    <span className="h-5 w-5 shrink-0 rounded-full border-2 border-[#A1A1AA]" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-[#18181B]">{item.label}</p>
                      <p className="text-sm text-[#71717A] break-words">{item.hint}</p>
                    </div>
                    {fix && <Link href={fix.href} className={cn(btnGhost, "h-10 px-4 text-sm font-semibold shrink-0")}>{fix.label}</Link>}
                  </li>
                );
              })}
            </ul>
          )}
          {gate.items.length > gate.missing.length && (
            <details>
              <summary className="cursor-pointer text-sm font-medium text-[#52525B]">
                {gate.items.length - gate.missing.length} done
              </summary>
              <ul className="mt-2 space-y-1.5">
                {gate.items.filter((i) => i.ok).map((item) => (
                  <li key={item.key} className="flex items-start gap-2 text-sm text-[#52525B]">
                    <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                    <span className="min-w-0 break-words">{item.label}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {(canManage || isProjectManager === true) && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-[#52525B]">
              <span className="font-medium">Needed on this project:</span>
              {([
                ["testsRequired", "Tests", project.completionTestsRequired !== false],
                ["snagRequired", "Snag", project.completionSnagRequired !== false],
                ["warrantyRequired", "Warranty/O&M", project.completionWarrantyRequired !== false],
                ["feedbackRequired", "Feedback", project.completionFeedbackRequired !== false],
              ] as Array<[string, string, boolean]>).map(([key, label, on]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={on}
                  disabled={busy}
                  className={cn(btnGhost, on ? "text-emerald-700 border-emerald-300 bg-emerald-50" : "text-[#71717A]")}
                  onClick={async () => {
                    const reason = on
                      ? (await askText(`Why is ${label} not needed on this project?\nThe reason is kept on record.`, { confirmLabel: "Mark not needed", required: true }))
                      : "";
                    if (on && !reason?.trim()) return;
                    postFlow(
                      "update_completion_requirements",
                      { [key]: !on, reason: reason?.trim() || undefined },
                      `${label} ${on ? "marked not applicable" : "required again"}.`
                    );
                  }}
                >
                  {on && <Check className="w-3.5 h-3.5" />} {label}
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
                <Send className="w-3.5 h-3.5" /> Send for audit
              </button>
            )}
            {!canSubmitCompletion && completionStatus !== "billed" && (
              <p className="text-xs text-[#A1A1AA] italic">
                The supervisor reports completion from the mobile app, then the Project Manager submits it here.
                {project.completionReportedAt
                  ? ` Reported ${formatDate(project.completionReportedAt)}${project.completionReportedBy ? ` by ${project.completionReportedBy}` : ""}.`
                  : ""}
              </p>
            )}
            {completionStatus === "submitted" && (
              <p className="text-xs text-amber-700 font-semibold">
                Submitted — waiting for the auditor below.
              </p>
            )}
          </div>
        </div>
      </div>

      )}

      {/* Tool requests from the app, and handover and return */}
      {toolsOnly && (
      <div className={cn("grid items-start gap-4", (flow?.assetRequests || []).length > 0 && "xl:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]")}>
      {(flow?.assetRequests || []).length > 0 && (
        <div className={look.panel}>
          <div className="px-5 py-4">
            <h3 className={look.title}>Tool requests</h3>
            <p className={look.sub}>Approve, then the store hands the tool over.</p>
          </div>
          <div>
            {(flow?.assetRequests || []).map((r: any) => (
              <div key={r.id} className="flex flex-wrap items-center gap-3 border-t border-[#F0F1F4] px-5 py-3">
                <IconChip><Wrench /></IconChip>
                <span className="min-w-0 flex-1 text-sm">
                  <span className="block break-words font-medium text-[#18181B]">{r.assetName} ×{r.quantity}</span>
                  <span className="block break-words text-[13px] text-[#63636B]">{[r.requestedByName, r.purpose, r.decisionNote].filter(Boolean).join(", ")}</span>
                </span>
                <Dot tone={toneOf(r.status)} className="capitalize">{String(r.status || "").replace(/_/g, " ")}</Dot>
                {r.status === "requested" && (canManage || isProjectManager === true) && (
                  <span className="ml-auto flex gap-1.5">
                    <button type="button" disabled={busy} className={btnPrimary}
                      onClick={() => postFlow("asset_request_decide", { requestId: r.id, decision: "approve" }, "Asset request approved — Store can issue it below.")}>
                      Approve
                    </button>
                    <button type="button" disabled={busy} className={btnGhost}
                      onClick={async () => {
                        const note = (await askText("Why is this tool request being rejected?", { confirmLabel: "Reject", danger: true, required: true }));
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

      <div className={look.panel}>
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2 px-5 py-4">
          <div className="min-w-0">
            <h3 className={look.title}>Tools on this project</h3>
            <p className={look.sub}>Every tool must come back before the work can be marked complete.</p>
          </div>
          {assetCustody.length > 0 && (
            <span className="flex items-center gap-3 pt-0.5 text-[13px] text-[#52525B]">
              {assetCustody.filter((a: any) => a.status === "returned").length} of {assetCustody.length} returned
              <Meter className="w-24" label="Tools returned" value={(assetCustody.filter((a: any) => a.status === "returned").length / assetCustody.length) * 100} />
            </span>
          )}
        </div>
        {assetCustody.length === 0 ? (
          <p className="border-t border-[#F0F1F4] px-5 py-4 text-sm text-[#63636B]">No tools given out on this project yet.</p>
        ) : assetCustody.map((a: any) => {
          const open = ["issued", "acknowledged", "return_requested"].includes(a.status || "issued");
          const bad = ["lost", "damaged"].includes(a.status);
          const statusLabel =
            a.status === "return_requested" ? "Return requested, confirm take-back"
            : a.status === "acknowledged" ? "Still out"
            : a.status === "lost" ? "Lost"
            : a.status === "damaged" ? "Damaged"
            : open ? "Handed over, not acknowledged" : "Returned";
          const on = (d: any) => (d ? ` ${formatDate(d)}` : "");
          const steps: Step[] = [
            { label: a.issuedBy ? `Handed over by ${a.issuedBy}` : "Handed over", state: "done" },
            { label: `Acknowledged${on(a.acknowledgedAt)}`, state: a.acknowledgedAt || a.status !== "issued" && a.status ? "done" : "now" },
            { label: `Returned${on(a.returnedAt)}`, state: !open || a.status === "return_requested" ? "done" : a.status === "acknowledged" ? "now" : "todo" },
            { label: a.returnedBy ? `Taken back by ${a.returnedBy}` : "Taken back", state: !open ? "done" : a.status === "return_requested" ? "now" : "todo" },
          ];
          return (
            <div key={a.id} className="border-t border-[#F0F1F4] px-5 py-4">
              <div className="flex flex-wrap items-center gap-3">
                <IconChip><Wrench /></IconChip>
                <span className="min-w-0 flex-1 text-sm">
                  <span className="block break-words font-medium text-[#18181B]">{a.assetName || "Tool"}{a.assetTag ? `, ${a.assetTag}` : a.assetId ? "" : ", not in the register"}</span>
                  <span className="block text-[13px] text-[#63636B]">{a.issuedToName || ""}</span>
                </span>
                <Dot tone={open ? "amber" : bad ? "red" : "green"}>{statusLabel}</Dot>
                    {open && canCustody && (
                      <button
                        type="button"
                        disabled={busy}
                        className={cn(btnGhost, "ml-auto")}
                        onClick={async () => {
                          const answer = await askChoice(`Take back "${a.assetName || "this tool"}"\nWhat condition is it in?`, {
                            choices: [
                              { value: "ok", label: "Good" },
                              { value: "damaged", label: "Damaged" },
                              { value: "lost", label: "Lost" },
                            ],
                            noteLabel: "Condition note",
                            noteRequired: (c) => c !== "ok" || a.status === "return_requested",
                            confirmLabel: "Confirm take-back",
                          });
                          if (!answer) return;
                          const { choice: verdict, note } = answer;
                          postFlow(
                            "return_asset",
                            { custodyId: a.id, returnCondition: verdict, conditionNotes: note || undefined },
                            verdict === "ok" ? "Take-back confirmed." : `Asset confirmed ${verdict}.`
                          );
                        }}
                      >
                        <Check className="w-3.5 h-3.5" /> Confirm Take-Back
                      </button>
                    )}
              </div>
              {!bad && <StepLine className="mt-4" steps={steps} />}
              {a.conditionNotes && <p className="mt-3 break-words text-[13px] text-[#63636B]">{a.conditionNotes}</p>}
            </div>
          );
        })}
      </div>
      </div>
      )}
      {toolsOnly && canCustody && (
        <div className={cn(look.panel, "px-5 py-4")}>
          <h3 className={look.title}>Hand over a tool</h3>
          <div className="mt-3 grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-[1.2fr_1fr_1fr_auto]">
            <div className="min-w-0">
              <span className="mb-1.5 block text-[13px] text-[#3F3F46]">Tool</span>
              <SearchPick
                label="Tool from the register"
                className="w-full"
                value={assetRegisterId}
                onChange={setAssetRegisterId}
                emptyLabel="Not in the register (type its name)"
                placeholder="Not in the register (type its name)"
                options={registerAssets.filter((a: any) => a.status !== "Under Repair").map((a: any) => ({ value: a.id, label: a.name, hint: `${a.tag}, ${a.status}` }))}
              />
            </div>
            {!assetRegisterId && (
              <label className="min-w-0">
                <span className="mb-1.5 block text-[13px] text-[#3F3F46]">Tool name</span>
                <input value={assetName} onChange={(e) => setAssetName(e.target.value)} placeholder="Type a name" className={cn(inputCls, "h-10")} />
              </label>
            )}
            <div className="min-w-0">
              <span className="mb-1.5 block text-[13px] text-[#3F3F46]">Give to</span>
              <SearchPick
                label="Give to"
                className="w-full"
                value={assetIssuedTo}
                onChange={setAssetIssuedTo}
                placeholder="Choose a person"
                options={(flow?.siteAttendance?.members || []).map((m: any) => ({ value: m.employeeId, label: m.name, hint: String(m.projectRole || "").replace(/_/g, " ") }))}
              />
            </div>
              <button
                type="button"
                disabled={busy || !assetIssuedTo || (!assetRegisterId && !assetName.trim())}
                className={cn(btnPrimary, "h-10 justify-center")}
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
                <Plus className="w-3.5 h-3.5" /> Hand over
              </button>
          </div>
        </div>
      )}

      {!toolsOnly && (
      <>
      {/* Audit checklist */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold text-[#18181B] flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#0D7A5F]" />
            Audit
            {auditChecks.length > 0 && (
              <span className="text-[11px] tabular-nums px-1.5 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B]">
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
                      ? "Restart audit (returned checks go back to pending)"
                      : "Start audit and create the checklist"
                    : "Audit starts after work completion is submitted"
                }
                onClick={async () => {
                  if (auditChecks.length > 0) {
                    const reason = (await askText(
                      "Why restart the audit?\nReturned checks go back to pending. Cleared checks stay cleared.", { confirmLabel: "Restart audit", required: true }));
                    if (reason === null) return;
                    if (!reason.trim()) {
                      showToast("A reason is required to restart the audit.", "error");
                      return;
                    }
                    postFlow("audit_start", { notes: reason.trim(), reason: reason.trim() }, "Audit restarted.");
                    return;
                  }
                  postFlow("audit_start", {}, "Audit started — checklist created.");
                }}
                className={btnPrimary}
              >
                <ShieldCheck className="w-3.5 h-3.5" />{" "}
                {auditChecks.length > 0 ? "Restart audit" : "Start audit"}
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
                  <Check className="w-3.5 h-3.5" /> Clear audit
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    const note = (await askText("What needs to be corrected?\nThe audit goes back to the project team with this note.", { confirmLabel: "Return audit", danger: true, required: true }));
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
                  : "The audit can start once work completion is submitted."
                : "The auditor starts it after work completion is submitted."}
            </p>
          ) : (
            [...auditChecks].sort((a, b) => Number(a.status === "cleared") - Number(b.status === "cleared")).map((check) => {
              const status = (check.status || "pending").toLowerCase();
              const payload = {
                checkId: check.id,
                auditCheckId: check.id,
                checkKey: check.checkKey || undefined,
              };
              return (
                <div
                  key={check.id}
                  className={cn("border border-[#E4E4E7] rounded-lg px-3 space-y-2", status === "cleared" ? "py-2" : "py-2.5")}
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
                        "text-[11px] font-bold px-2 py-0.5 rounded-full capitalize",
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
                      <span className="text-[11px] text-[#A1A1AA]">
                        {check.checkedBy ? `by ${check.checkedBy}` : ""}
                        {check.updatedAt ? ` · ${formatDate(check.updatedAt)}` : ""}
                      </span>
                    )}
                  </div>
                  {check.notes && <p className="text-xs text-[#71717A] break-words">{check.notes}</p>}
                  {canAudit && auditStatus !== "cleared" && status !== "cleared" && (
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        value={checkNotes[check.id] || ""}
                        onChange={(e) =>
                          setCheckNotes((prev) => ({ ...prev, [check.id]: e.target.value }))
                        }
                        placeholder="Note (needed to return)"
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
            <p className="text-xs text-emerald-700 font-semibold flex items-center gap-1.5">
              <Check className="w-3.5 h-3.5" /> Audit cleared — the final bill can be created
              below.
            </p>
          )}
          {auditStatus === "returned" && (
            <p className="text-xs text-rose-700 font-semibold">
              Audit returned — fix the returned checks and resubmit work completion.
            </p>
          )}
        </div>
      </div>

      {/* Final bill + party ledger */}
      <div id="project-completion-create" className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden scroll-mt-24">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold text-[#18181B] flex items-center gap-2">
            <Scale className="w-4 h-4 text-[#0D7A5F]" />
            Final bill
          </h3>
          <span className="ml-auto flex flex-wrap items-center gap-2">
            {retentionAlreadyBilled && statusChip("Retention billed", "bg-blue-100 text-blue-800")}
            {(canManage || canBill) && ledger.retention > 0 && !retentionAlreadyBilled && (
              <span className="flex flex-col items-end gap-1">
                <button
                  type="button"
                  disabled={busy || !retentionReady}
                  title={retentionReady ? "Bill retention (posts the invoice)" : "Retention is billed after the final bill"}
                  onClick={handleRetentionBill}
                  className={btnGhost}
                >
                  <Receipt className="w-3.5 h-3.5" /> Bill retention
                </button>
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
                onClick={async () => {
                  if (
                    (await askConfirm(
                      `Create the final bill of ${formatCurrency(ledger.remainingToBill)} (contract ${formatCurrency(ledger.contract)} - retention ${formatCurrency(ledger.retention)} - invoiced ${formatCurrency(ledger.invoiced)})? Retention is billed separately.`, { confirmLabel: "Create final bill" }))
                  )
                    postProjects("create_final_bill", {}, "Final bill created — sent to Head of Accounts for approval.");
                }}
                className={btnPrimary}
              >
                <Receipt className="w-3.5 h-3.5" /> Make final bill
              </button>
              </span>
            )}
            {finalBillPending && statusChip(`Final Bill Pending Head Approval${project.finalBillRequestedBy ? ` (${project.finalBillRequestedBy})` : ""}`, "bg-amber-100 text-amber-800")}
            {finalBillPending && canApproveFinalBill && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if ((await askConfirm(`Approve and post the final bill of ${formatCurrency(ledger.remainingToBill)}?`, { confirmLabel: "Approve and post" })))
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
            {finalBillInvoiceId && statusChip("Final bill made", "bg-blue-100 text-blue-800")}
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
              { label: "Contract value", value: ledger.contract, bold: true },
              { label: "Billed so far", value: ledger.invoiced },
              ...(!finalBillInvoiceId || ledger.remainingToBill !== 0
                ? [{
                    label: ledger.remainingToBill < 0 ? "Billed more than the contract allows" : "Left for the final bill",
                    value: Math.abs(ledger.remainingToBill),
                    cls: ledger.remainingToBill < 0 ? "text-rose-700" : undefined,
                  }]
                : []),
              {
                label: `Retention still held${ledger.retentionPercent > 0 ? ` (${ledger.retentionPercent}%)` : ""}`,
                value: (ledger as any).retentionHeldNow ?? ledger.retention,
              },
              ...(ledger.advance > 0 ? [{ label: "Advance received", value: ledger.advance }] : []),
              { label: "Received from client", value: ledger.received },
              { label: "Client still owes (with tax)", value: ledger.balanceReceivable, bold: true },
              ...(ledger.excessAdvance > 0
                ? [{ label: "Advance not yet used against a bill", value: ledger.excessAdvance, cls: "text-rose-700" }]
                : []),
              ...(ledger.overReceived > 0
                ? [{ label: "Received more than the contract", value: ledger.overReceived, cls: "text-rose-700" }]
                : []),
            ].map((row) => (
              <div key={row.label} className="px-3 py-2.5 flex items-center gap-3">
                <span
                  className={cn(
                    "text-sm flex-1 min-w-0",
                    row.bold ? "font-bold text-[#18181B]" : "font-semibold text-[#52525B]"
                  )}
                >
                  {row.label}
                </span>
                <span
                  className={cn(
                    "tabular-nums text-sm shrink-0 whitespace-nowrap",
                    row.bold ? "font-bold" : "font-semibold",
                    row.cls || "text-[#18181B]"
                  )}
                >
                  {formatCurrency(row.value)}
                </span>
              </div>
            ))}
          </div>
          {!finalBillInvoiceId && auditStatus !== "cleared" && completionStatus !== "auditor_approved" && (
            <p className="text-sm text-[#71717A] mt-3">The final bill can be made once the audit is cleared.</p>
          )}
        </div>
      </div>

      </>
      )}
    </div>
  );
}
