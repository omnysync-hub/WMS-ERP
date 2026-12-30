"use client";

import React, { useEffect, useState } from "react";
import { formatCurrency, formatDate } from "@/lib/utils";
import {
  Receipt,
  Plus,
  Send,
  CheckCircle2,
  Clock,
  AlertCircle,
  FileText,
  DollarSign,
  TrendingUp,
  Percent,
  Calendar,
  Sparkles,
  ExternalLink,
  Trash2,
  Edit2,
} from "lucide-react";
import DateField from "@/components/ui/DateField";
import { useRole } from "@/contexts/RoleContext";
import { finalBillRemaining, retentionHeld } from "@/components/projects/projectUiUtils";

interface ProjectMilestone {
  id: string;
  projectId: string;
  title: string;
  description?: string | null;
  percentage: number;
  amount: number;
  targetDate?: string | null;
  status: string; // pending, ready_to_bill, billed, paid
  invoiceNumber?: string | null;
  billedAt?: string | null;
  createdAt: string;
}

interface ProjectInvoice {
  id: string;
  invoiceNumber: string;
  amount: number;
  status: string;
  createdAt: string;
}

/** WCC/MIR final-bill gate from GET /api/projects?id= (module 03). */
interface BillingGate {
  wccSigned: boolean;
  materialsTotal: number;
  materialsInstalledWithMir: number;
  registerMirSigned: boolean;
  registerDcSigned: boolean;
  materialDocsRequired: boolean;
  missing: string[];
  ready: boolean;
}

/** Quotation / BOQ / estimate the project came from — never billed directly. */
interface SourceDocument {
  kind: string;
  label: string;
  number: string | null;
  status: string | null;
  createdByName: string | null;
  note: string;
}

/** Client-locked contract BOQ revision — the actual billing basis. */
interface ContractBoq {
  locked: boolean;
  revisionNo: number | null;
  status: string;
  totalSale: number | null;
  note: string;
}

interface ProjectBillingTabProps {
  projectId: string;
  projectNumber: string;
  projectName: string;
  contractValue: number;
  totalBudget: number;
  invoicedAmount: number;
  retentionPercent: number;
  retentionAmount?: number | null;
  milestones: ProjectMilestone[];
  invoices: ProjectInvoice[];
  // Optional completion state (caller may pass selectedProject's fields).
  // When absent the final-bill action still shows for create_bill holders
  // and the server enforces auditor-approved + audit-cleared.
  completionStatus?: string | null;
  auditStatus?: string | null;
  finalBillInvoiceId?: string | null;
  // Optional: when the caller does not pass these, the tab loads them
  // from the project detail API itself.
  billingGate?: BillingGate | null;
  sourceDocument?: SourceDocument | null;
  contractBoq?: ContractBoq | null;
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

export default function ProjectBillingTab({
  projectId,
  projectNumber,
  projectName,
  contractValue,
  totalBudget,
  invoicedAmount,
  retentionPercent,
  retentionAmount,
  milestones,
  invoices,
  completionStatus,
  auditStatus,
  finalBillInvoiceId,
  billingGate: billingGateProp,
  sourceDocument: sourceDocumentProp,
  contractBoq: contractBoqProp,
  onRefresh,
  showToast,
}: ProjectBillingTabProps) {
  // Modal states
  const [showAddMilestone, setShowAddMilestone] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [percentage, setPercentage] = useState<number | string>(20);
  const [amount, setAmount] = useState<number | string>("");
  const [targetDate, setTargetDate] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [editingMilestone, setEditingMilestone] = useState<ProjectMilestone | null>(null);
  const { hasPermission } = useRole();
  const canManage = hasPermission("projects.manage");
  // Final/completion bill is the auditor's key (server: projects.create_bill
  // on create_final_bill); progress billing above stays projects.manage.
  const canCreateFinalBill = hasPermission("projects.create_bill");
  const [creatingFinalBill, setCreatingFinalBill] = useState(false);
  const finalBillDone = Boolean(finalBillInvoiceId) || completionStatus === "billed";
  // BOQ-vs-quotation + WCC/MIR gate (module 03): props when the caller
  // passes them, otherwise loaded from the detail API. A failed load
  // never blocks the button by itself — the server re-checks WCC/MIR at
  // create/approve/post and returns the missing list.
  const [fetchedGate, setFetchedGate] = useState<{
    billingGate: BillingGate | null;
    sourceDocument: SourceDocument | null;
    contractBoq: ContractBoq | null;
  } | null>(null);
  useEffect(() => {
    if (billingGateProp !== undefined && sourceDocumentProp !== undefined && contractBoqProp !== undefined) return;
    let cancelled = false;
    fetch(`/api/projects?id=${encodeURIComponent(projectId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d) {
          setFetchedGate({
            billingGate: d.billingGate || null,
            sourceDocument: d.sourceDocument || null,
            contractBoq: d.contractBoq || null,
          });
        }
      })
      .catch(() => null);
    return () => {
      cancelled = true;
    };
  }, [projectId, billingGateProp, sourceDocumentProp, contractBoqProp]);
  const billingGate = billingGateProp !== undefined ? billingGateProp : fetchedGate?.billingGate;
  const sourceDocument = sourceDocumentProp !== undefined ? sourceDocumentProp : fetchedGate?.sourceDocument;
  const contractBoq = contractBoqProp !== undefined ? contractBoqProp : fetchedGate?.contractBoq;
  const wccMirBlocked = Boolean(billingGate && !billingGate.ready);
  const finalBillReady =
    !wccMirBlocked &&
    (completionStatus === undefined ||
      (completionStatus === "auditor_approved" && (auditStatus === undefined || auditStatus === "cleared")));

  // Quick invoice generation modal
  const [billingMilestone, setBillingMilestone] = useState<ProjectMilestone | null>(null);
  const [billingAmount, setBillingAmount] = useState<number | string>("");
  const [generatingInvoice, setGeneratingInvoice] = useState(false);

  const effectiveContract = contractValue > 0 ? contractValue : totalBudget;
  // True percent (can exceed 100 when over-billed — never capped/hidden).
  const invoicedPercent = effectiveContract > 0 ? (invoicedAmount / effectiveContract) * 100 : 0;
  const retentionDeduction = retentionHeld(effectiveContract, retentionPercent, retentionAmount);
  // Retention already invoiced (fix D, QA 03 D1): once the retention
  // milestone is billed, invoicedAmount includes the retention slice, so
  // contract - retention - invoiced double-subtracts it and showed
  // "Remaining -10,000 / Over-billed" on a fully billed contract.
  const retentionBilledAmount = milestones
    .filter((m) => m.title === "Retention release" && ["billed", "paid"].includes(String(m.status).toLowerCase()))
    .reduce((s, m) => s + (Number(m.amount) || 0), 0);
  const retentionOutstanding = Math.max(0, retentionDeduction - retentionBilledAmount);
  // Single final-bill definition (same as Completion & Audit + server):
  // contract - retention still held - invoiced. Signed: negative = over-billed.
  const remainingToBill = finalBillRemaining(effectiveContract, retentionOutstanding, invoicedAmount);
  // Headline remaining includes the retention slice until it is billed.
  const totalRemainingToBill = effectiveContract - invoicedAmount;
  const activeInvoices = invoices.filter(
    (i) => !["cancelled", "canceled", "void", "voided"].includes((i.status || "").toLowerCase())
  );
  const billableMilestones = milestones.filter((m) => m.title !== "Retention release");
  const milestonePctTotal = billableMilestones.reduce((s, m) => s + (Number(m.percentage) || 0), 0);
  const milestoneAmtTotal = billableMilestones.reduce((s, m) => s + (Number(m.amount) || 0), 0);

  // Auto calculate amount from percentage
  function handlePercentageChange(val: string) {
    setPercentage(val);
    const num = Number(val) || 0;
    if (effectiveContract > 0) {
      setAmount(Math.round((num / 100) * effectiveContract));
    }
  }

  function handleAmountChange(val: string) {
    setAmount(val);
    const num = Number(val) || 0;
    if (effectiveContract > 0) {
      setPercentage(Math.round((num / effectiveContract) * 10000) / 100);
    }
  }

  // Create / edit milestone (unbilled only; server re-checks the caps).
  async function handleCreateMilestone(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    if (!title.trim()) {
      showToast("Milestone title is required.", "error");
      return;
    }
    const pct = Number(percentage) || 0;
    const amt = Number(amount) || 0;
    if (!(amt > 0)) {
      showToast("Milestone amount must be greater than zero.", "error");
      return;
    }
    if (pct < 0 || pct > 100) {
      showToast("Milestone percentage must be between 0 and 100.", "error");
      return;
    }
    if (effectiveContract > 0) {
      const expected = (pct / 100) * effectiveContract;
      if (pct > 0 && Math.abs(expected - amt) > Math.max(1, effectiveContract * 0.005)) {
        showToast(
          `Percentage and amount disagree: ${pct}% of contract is ${formatCurrency(expected)}, not ${formatCurrency(amt)}. Fix one of them.`,
          "error"
        );
        return;
      }
      const others = billableMilestones.filter((m) => m.id !== editingMilestone?.id);
      const pctSum = others.reduce((s, m) => s + (Number(m.percentage) || 0), 0) + pct;
      const amtSum = others.reduce((s, m) => s + (Number(m.amount) || 0), 0) + amt;
      // Progress milestones bill against contract minus retention.
      const billableCap = effectiveContract - retentionDeduction;
      if (pctSum > 100.01) {
        showToast(`Milestone percentages would total ${pctSum.toFixed(1)}% (max 100%).`, "error");
        return;
      }
      if (amtSum > billableCap + 0.01) {
        showToast(
          `Milestones would total ${formatCurrency(amtSum)}, above the billable contract value ${formatCurrency(billableCap)} (contract minus retention).`,
          "error"
        );
        return;
      }
    }

    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: editingMilestone ? "update_milestone" : "create_milestone",
          projectId,
          milestoneId: editingMilestone?.id,
          title: title.trim(),
          description,
          percentage: pct,
          amount: amt,
          targetDate: targetDate || null,
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to save milestone.");

      showToast(editingMilestone ? "Milestone updated." : "Milestone created successfully!", "success");
      setShowAddMilestone(false);
      setEditingMilestone(null);
      setTitle("");
      setDescription("");
      setPercentage(20);
      setAmount("");
      setTargetDate("");
      onRefresh();
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  }

  function openAddMilestone() {
    setEditingMilestone(null);
    setTitle("");
    setDescription("");
    setPercentage(20);
    setTargetDate("");
    if (effectiveContract > 0) setAmount(Math.round(0.2 * effectiveContract));
    else setAmount("");
    setShowAddMilestone(true);
  }

  function openEditMilestone(ms: ProjectMilestone) {
    setEditingMilestone(ms);
    setTitle(ms.title);
    setDescription(ms.description || "");
    setPercentage(ms.percentage);
    setAmount(ms.amount);
    setTargetDate(ms.targetDate ? String(ms.targetDate).slice(0, 10) : "");
    setShowAddMilestone(true);
  }

  // Header quick-action "Add Milestone" (ProjectsWorkspace) opens this
  // form directly instead of only scrolling to the section, which read
  // as a dead button (pass5-07 P2).
  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.projectId && detail.projectId !== projectId) return;
      if (canManage) openAddMilestone();
    };
    window.addEventListener("wms:open-add-milestone", onOpen);
    return () => window.removeEventListener("wms:open-add-milestone", onOpen);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, canManage, effectiveContract]);

  async function handleDeleteMilestone(ms: ProjectMilestone) {
    if (submitting) return;
    if (!window.confirm(`Delete unbilled milestone "${ms.title}" (${formatCurrency(ms.amount)})?`)) return;
    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete_milestone", projectId, milestoneId: ms.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to delete milestone.");
      showToast("Milestone deleted.", "success");
      onRefresh();
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  }

  // Generate Progress Billing Invoice
  async function handleGenerateInvoice() {
    if (!billingMilestone || generatingInvoice) return;
    const billAmt = Number(billingAmount) || billingMilestone.amount;
    if (!(billAmt > 0)) {
      showToast("Invoice amount must be greater than zero.", "error");
      return;
    }
    if (billingMilestone.title !== "Retention release" && billAmt > remainingToBill + 0.01) {
      const ok = window.confirm(
        remainingToBill <= 0
          ? `Nothing is left to bill (contract - retention - invoiced = ${formatCurrency(remainingToBill)}). ` +
              `Issuing ${formatCurrency(billAmt)} would over-bill this contract. Continue anyway?`
          : `This invoice (${formatCurrency(billAmt)}) exceeds the remaining billable value ` +
              `${formatCurrency(remainingToBill)} (contract - retention - invoiced). Continue anyway?`
      );
      if (!ok) return;
    }

    try {
      setGeneratingInvoice(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "generate_progress_invoice",
          projectId,
          milestoneId: billingMilestone.id,
          amount: billAmt,
          milestoneTitle: billingMilestone.title,
          percentage: billingMilestone.percentage,
        }),
      });

      let data = await res.json();
      if (!res.ok && data?.code === "RETENTION_NOT_DUE") {
        const reason = window.prompt(
          `${data.error || "Defect period is not over yet."}\n\nEarly release needs Head of Accounts / overrun approver. Reason (required):`,
          ""
        );
        if (!reason?.trim()) throw new Error("A reason is required for early retention billing.");
        const retry = await fetch("/api/projects", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "generate_progress_invoice",
            projectId,
            milestoneId: billingMilestone.id,
            amount: billAmt,
            force: true,
            forceReason: reason.trim(),
          }),
        });
        data = await retry.json();
        if (!retry.ok) throw new Error(data.error || "Failed to generate invoice.");
      } else if (!res.ok) {
        throw new Error(data.error || "Failed to generate invoice.");
      }

      showToast(
        `Tax Invoice ${data.invoice?.invoiceNumber} generated! Find it under Estimates > Invoices.`,
        "success"
      );
      setBillingMilestone(null);
      onRefresh();
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setGeneratingInvoice(false);
    }
  }

  // Completion / final invoice: bills the remaining contract value (before
  // retention, which is billed separately after the defect period) through
  // the existing create_final_bill action. Same INV-YYYY-NNNN series as
  // every other invoice; it lands in Estimates > Invoices like the rest.
  async function handleCreateFinalBill() {
    if (creatingFinalBill) return;
    if (
      !window.confirm(
        `Create the completion / final invoice of ${formatCurrency(remainingToBill)} ` +
          `(contract ${formatCurrency(effectiveContract)} - retention ${formatCurrency(retentionDeduction)} - invoiced ${formatCurrency(invoicedAmount)})? ` +
          "Retention is billed separately after the defect period. " +
          "It goes to Head of Accounts for approval; after approval it draws the next INV-YYYY-NNNN number."
      )
    ) {
      return;
    }
    try {
      setCreatingFinalBill(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create_final_bill", projectId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to create the final invoice.");
      showToast(
        data.invoice?.invoiceNumber
          ? `Final invoice ${data.invoice.invoiceNumber} created! Find it under Estimates > Invoices.`
          : "Final bill created — sent to Head of Accounts for approval (Completion & Audit tab).",
        "success"
      );
      onRefresh();
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setCreatingFinalBill(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Billing Overview KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white p-4.5 rounded-xl border border-[#E4E4E7] shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#71717A]">Contract Value</span>
            <DollarSign className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="text-xl font-bold text-[#18181B] mt-2">
            {formatCurrency(effectiveContract)}
          </div>
          <div className="text-[11px] text-[#71717A] mt-1 flex flex-wrap items-center gap-1.5">
            <span>Retention: {retentionPercent}%</span>
            <span>({formatCurrency(retentionDeduction)})</span>
          </div>
        </div>

        <div className="bg-white p-4.5 rounded-xl border border-[#E4E4E7] shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#71717A]">Total Invoiced</span>
            <Receipt className="w-4 h-4 text-blue-600" />
          </div>
          <div className="text-xl font-bold text-blue-700 mt-2">
            {formatCurrency(invoicedAmount)}
          </div>
          <div className="w-full bg-[#E4E4E7] h-1.5 rounded-full mt-2 overflow-hidden">
            <div
              className="bg-blue-600 h-full rounded-full transition-all"
              style={{ width: `${Math.min(100, invoicedPercent)}%` }}
            />
          </div>
          <div className="text-[11px] text-[#71717A] mt-1">
            {invoicedPercent.toFixed(1)}% of total contract billed{invoicedPercent > 100 ? " — over contract!" : ""}
          </div>
        </div>

        <div className="bg-white p-4.5 rounded-xl border border-[#E4E4E7] shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#71717A]">Remaining to Bill (incl. retention)</span>
            <Clock className="w-4 h-4 text-amber-600" />
          </div>
          <div className={`text-xl font-bold mt-2 ${totalRemainingToBill < 0 ? "text-rose-700" : "text-amber-700"}`}>
            {formatCurrency(totalRemainingToBill)}
          </div>
          <div className="text-[11px] text-[#71717A] mt-1">
            {totalRemainingToBill < 0
              ? "Over-billed: invoiced exceeds the contract value"
              : retentionBilledAmount > 0
                ? "Retention already billed — contract fully accounted for above"
                : `Final-bill slice ${formatCurrency(Math.max(0, remainingToBill))} + retention ${formatCurrency(retentionOutstanding)} billed separately after the final bill`}
          </div>
        </div>

        <div className="bg-white p-4.5 rounded-xl border border-[#E4E4E7] shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#71717A]">Invoices Issued</span>
            <FileText className="w-4 h-4 text-purple-600" />
          </div>
          <div className="text-xl font-bold text-[#18181B] mt-2">
            {activeInvoices.length} Invoices
          </div>
          <div className="text-[11px] text-[#71717A] mt-1">
            Integrated with General Ledger
          </div>
        </div>
      </div>

      {/* BOQ vs quotation + WCC/MIR gate (module 03): the quotation/BOQ
          from Estimates is the pre-contract offer and is never billed;
          billing runs against the client-locked contract BOQ, and the
          final bill re-checks signed WCC + approved MIR at billing time. */}
      {(sourceDocument !== undefined || contractBoq || billingGate) && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4">
            <h3 className="text-sm font-bold text-[#18181B] flex flex-wrap items-center gap-2">
              <FileText className="w-4 h-4 text-[#0D7A5F]" />
              <span>Source Document</span>
              {sourceDocument && (
                <span
                  className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
                    sourceDocument.kind === "quotation"
                      ? "bg-amber-50 text-amber-700 border-amber-200"
                      : sourceDocument.kind === "boq"
                        ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                        : "bg-blue-50 text-blue-700 border-blue-200"
                  }`}
                >
                  {sourceDocument.label}
                  {sourceDocument.number ? ` ${sourceDocument.number}` : ""}
                </span>
              )}
            </h3>
            <p className="text-xs text-[#71717A] mt-1.5">
              {sourceDocument
                ? sourceDocument.note
                : "This project was created directly, with no quotation / BOQ / estimate source document."}
              {sourceDocument?.createdByName ? ` Created by ${sourceDocument.createdByName}.` : ""}
            </p>
          </div>

          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4">
            <h3 className="text-sm font-bold text-[#18181B] flex flex-wrap items-center gap-2">
              <Receipt className="w-4 h-4 text-[#0D7A5F]" />
              <span>Contract BOQ (Billing Basis)</span>
              {contractBoq && (
                <span
                  className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
                    contractBoq.locked
                      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                      : "bg-rose-50 text-rose-700 border-rose-200"
                  }`}
                >
                  {contractBoq.locked
                    ? `Client-locked${contractBoq.revisionNo ? ` R${contractBoq.revisionNo}` : ""}`
                    : "Not locked yet"}
                </span>
              )}
            </h3>
            <p className="text-xs text-[#71717A] mt-1.5">
              {contractBoq
                ? contractBoq.note
                : "Loading contract BOQ status..."}
              {contractBoq?.locked && contractBoq.totalSale ? ` Locked value ${formatCurrency(contractBoq.totalSale)}.` : ""}
            </p>
          </div>

          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4">
            <h3 className="text-sm font-bold text-[#18181B] flex flex-wrap items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-[#0D7A5F]" />
              <span>Final Bill Gate: WCC + MIR</span>
              {billingGate && (
                <span
                  className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
                    billingGate.ready
                      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                      : "bg-amber-50 text-amber-700 border-amber-200"
                  }`}
                >
                  {billingGate.ready ? "Ready" : "Not ready"}
                </span>
              )}
            </h3>
            {billingGate ? (
              <ul className="text-xs text-[#52525B] mt-1.5 space-y-1">
                <li className="flex items-center gap-1.5">
                  {billingGate.wccSigned ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  ) : (
                    <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                  )}
                  <span>Signed WCC (work completion certificate)</span>
                </li>
                <li className="flex items-center gap-1.5">
                  {billingGate.materialDocsRequired
                    ? billingGate.registerMirSigned && billingGate.registerDcSigned
                      ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      : <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    : billingGate.materialsInstalledWithMir >= billingGate.materialsTotal
                      ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      : <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />}
                  <span>
                    {billingGate.materialDocsRequired
                      ? "Signed MIR + DC documents (no material requests on this project)"
                      : `Material installed with signed DC + approved MIR (${billingGate.materialsInstalledWithMir}/${billingGate.materialsTotal})`}
                  </span>
                </li>
                {billingGate.missing.length > 0 && (
                  <li className="text-amber-700 font-semibold">
                    Missing: {billingGate.missing.join("; ")}
                  </li>
                )}
              </ul>
            ) : (
              <p className="text-xs text-[#71717A] mt-1.5">
                Signed WCC and approved MIR are re-checked when the final bill is created, approved and posted.
              </p>
            )}
          </div>
        </div>
      )}

      {/* Completion / final invoice entry point. Progress invoices are
          raised per milestone below; on completion the remaining billable
          value is invoiced here (auditor-approved completion + cleared
          audit required — enforced by the server). Every invoice from
          this tab uses the single INV-YYYY-NNNN series and lands in
          Estimates > Invoices. */}
      <div id="project-billing-final" className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 scroll-mt-24">
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-[#18181B] flex flex-wrap items-center gap-2">
            <Receipt className="w-4 h-4 text-[#0D7A5F]" />
            <span>Create Invoice — Completion / Final</span>
            {finalBillDone && (
              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
                Final Bill Created
              </span>
            )}
          </h3>
          <p className="text-xs text-[#71717A] mt-0.5">
            {finalBillDone
              ? "The final invoice for this project has been issued. It is listed below and under Estimates > Invoices."
              : `On project completion, invoice the final bill of ${formatCurrency(Math.max(0, remainingToBill))} (contract - retention - invoiced; retention billed separately). Needs auditor-approved completion with a cleared audit, and signed WCC + approved MIR are re-checked at billing time; the invoice draws the next INV-YYYY-NNNN number and appears under Estimates > Invoices.`}
          </p>
        </div>
        {canCreateFinalBill && !finalBillDone ? (
          <div className="shrink-0 self-end sm:self-center text-right">
          <button
            type="button"
            onClick={handleCreateFinalBill}
            disabled={creatingFinalBill || remainingToBill <= 0 || !finalBillReady}
            title={
              remainingToBill <= 0
                ? "Nothing left to bill on this contract"
                : finalBillReady
                  ? "Create the completion / final invoice"
                  : wccMirBlocked ? "Signed WCC + approved MIR are missing (see Final Bill Gate above)" : "Completion must be auditor-approved with a cleared audit first (Completion & Audit tab)"
            }
            className="flex items-center gap-1.5 px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A634D] disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg text-xs font-bold transition shadow-xs shrink-0 self-end sm:self-center"
          >
            <Receipt className="w-3.5 h-3.5" />
            <span>{creatingFinalBill ? "Creating..." : "Create Final Invoice"}</span>
          </button>
          {(!finalBillReady || remainingToBill <= 0) && (
            <p className="mt-1.5 max-w-[260px] text-[11px] font-semibold text-amber-700">
              {remainingToBill < 0
                ? `Over-billed by ${formatCurrency(Math.abs(remainingToBill))} — no final bill can be created.`
                : remainingToBill <= 0
                  ? "Nothing left to bill on this contract."
                  : wccMirBlocked ? `Blocked: signed WCC + approved MIR required. Missing: ${(billingGate?.missing || []).join("; ")}` : "Blocked: completion must be auditor-approved with a cleared audit first (Completion & Audit section)."}
            </p>
          )}
          </div>
        ) : !finalBillDone ? (
          <p className="text-[11px] text-[#71717A] italic shrink-0">
            Creating the final invoice needs the projects.create_bill permission.
          </p>
        ) : null}
      </div>

      {/* Milestones Section */}
      <div id="project-billing-create" className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden scroll-mt-24">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-[#18181B] flex flex-wrap items-center gap-2">
              <span>Progress Billing Milestones</span>
              <span className="text-xs font-normal text-[#71717A]">
                ({milestones.length} defined)
              </span>
            </h3>
            <p className="text-xs text-[#71717A] mt-0.5">
              Certify physical work completion and trigger client tax invoices directly into Accounts.
              {billableMilestones.length > 0 && (
                <> Milestones total {milestonePctTotal.toFixed(1)}% / {formatCurrency(milestoneAmtTotal)} of {formatCurrency(Math.max(0, effectiveContract - retentionDeduction))} billable (contract minus retention).</>
              )}
            </p>
          </div>
          {!canManage && (
            <span className="text-[11px] text-[#71717A] italic">
              Progress invoices need projects.manage; retention invoicing is open to Accounts (create-bill).
            </span>
          )}
          {canManage && (
          <button
            type="button"
            onClick={openAddMilestone}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A634D] text-white rounded-lg text-xs font-bold transition shadow-xs shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Milestone</span>
          </button>
          )}
        </div>

        <div className="divide-y divide-[#E4E4E7]">
          {milestones.length === 0 ? (
            <div className="p-8 text-center space-y-2">
              <Receipt className="w-8 h-8 text-[#A1A1AA] mx-auto" />
              <div className="text-xs font-bold text-[#18181B]">No Billing Milestones Defined</div>
              <p className="text-xs text-[#71717A] max-w-sm mx-auto">
                {canManage
                  ? "Break this commercial project into milestone stages (e.g. Mobilization 15%, First Fix 35%, Handover 20%) to automate progress billing."
                  : "No milestones yet. Adding one needs the projects.manage permission."}
              </p>
            </div>
          ) : (
            milestones.map((ms, index) => {
              const isBilled = ms.status === "billed" || ms.status === "paid";
              return (
                <div
                  key={ms.id}
                  className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-[#FAFAFA] transition"
                >
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <div className="w-8 h-8 rounded-full bg-[#F4F4F5] border border-[#E4E4E7] flex items-center justify-center text-xs font-bold text-[#52525B] shrink-0 mt-0.5">
                      {index + 1}
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold text-[#18181B] min-w-0 break-words">{ms.title}</span>
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200 shrink-0">
                          {ms.percentage}% of Contract
                        </span>
                        {isBilled ? (
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1 max-w-full">
                            <CheckCircle2 className="w-3 h-3" />
                            <span>Billed ({ms.invoiceNumber || "Invoice Created"})</span>
                          </span>
                        ) : (
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                            Pending Certification
                          </span>
                        )}
                      </div>
                      {ms.description && (
                        <p className="text-xs text-[#71717A] mt-1 break-words">{ms.description}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#71717A] mt-1.5 font-medium">
                        <span className="flex items-center gap-1">
                          <Calendar className="w-3.5 h-3.5 text-[#A1A1AA]" />
                          <span>{ms.targetDate ? formatDate(ms.targetDate) : "Flexible date"}</span>
                        </span>
                        <span>•</span>
                        <span className="text-[#18181B] font-bold">
                          Amount: {formatCurrency(ms.amount)}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 self-end sm:self-center">
                    {!isBilled && canManage && ms.title !== "Retention release" && (
                      <>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => openEditMilestone(ms)}
                          aria-label={`Edit milestone ${ms.title}`}
                          title="Edit milestone"
                          className="p-1.5 hover:bg-[#F4F4F5] rounded-lg text-[#71717A] hover:text-[#18181B] transition disabled:opacity-50"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => handleDeleteMilestone(ms)}
                          aria-label={`Delete milestone ${ms.title}`}
                          title="Delete milestone"
                          className="p-1.5 hover:bg-rose-50 rounded-lg text-[#71717A] hover:text-rose-600 transition disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                    {!isBilled && (canManage || (ms.title === "Retention release" && canCreateFinalBill)) && (
                      <button
                        type="button"
                        onClick={() => {
                          setBillingMilestone(ms);
                          setBillingAmount(ms.amount);
                        }}
                        className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold transition shadow-xs"
                      >
                        <Receipt className="w-3.5 h-3.5" />
                        <span>Generate Invoice</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Generated Invoices List */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-[#18181B] flex flex-wrap items-center gap-2">
            <span>Project Invoices & Tax Billings</span>
            <span className="text-xs font-normal text-[#71717A]">
              ({activeInvoices.length} posted{invoices.length !== activeInvoices.length ? `, ${invoices.length - activeInvoices.length} void/cancelled` : ""})
            </span>
          </h3>
        </div>

        <div className="overflow-x-auto max-w-full min-w-0">
          <table className="w-full min-w-[560px] text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[#F4F4F5] text-[#71717A] font-bold border-b border-[#E4E4E7]">
                <th className="py-2.5 px-4 whitespace-nowrap">Invoice #</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Created Date</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Invoice Amount</th>
                <th className="py-2.5 px-4 text-center whitespace-nowrap">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4E4E7]">
              {invoices.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-6 text-center text-[#71717A]">
                    No invoices generated yet for this project.
                  </td>
                </tr>
              ) : (
                invoices.map((inv) => (
                  <tr key={inv.id} className="hover:bg-[#FAFAFA]">
                    <td className="py-3 px-4 font-mono font-bold text-[#0D7A5F] whitespace-nowrap">
                      {inv.invoiceNumber}
                    </td>
                    <td className="py-3 px-4 text-[#52525B] whitespace-nowrap">
                      {formatDate(inv.createdAt)}
                    </td>
                    <td className="py-3 px-4 text-right font-bold text-[#18181B] whitespace-nowrap">
                      {formatCurrency(inv.amount)}
                    </td>
                    <td className="py-3 px-4 text-center whitespace-nowrap">
                      <span
                        className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${
                          inv.status === "paid"
                            ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                            : ["cancelled", "canceled", "void", "voided"].includes((inv.status || "").toLowerCase())
                              ? "bg-rose-50 text-rose-700 border border-rose-200 line-through"
                              : "bg-amber-50 text-amber-700 border border-amber-200"
                        }`}
                      >
                        {inv.status.toUpperCase()}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal: Add Milestone */}
      {showAddMilestone && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full max-h-[calc(100vh-2rem)] overflow-y-auto p-6 shadow-2xl border border-[#E4E4E7] space-y-4 animate-in fade-in zoom-in-95">
            <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
              <Receipt className="w-4 h-4 text-[#0D7A5F]" />
              <span>{editingMilestone ? "Edit Billing Milestone" : "Define Billing Milestone"}</span>
            </h3>

            <form onSubmit={handleCreateMilestone} className="space-y-3.5">
              <div>
                <label className="text-xs font-semibold text-[#52525B] block mb-1">
                  Milestone Title
                </label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. 50% First Fix Chilled Water Piping"
                  className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-semibold text-[#52525B] block mb-1">
                    Contract Percentage (%)
                  </label>
                  <input
                    type="number"
                    step="any"
                    min="1"
                    max="100"
                    required
                    value={percentage}
                    onChange={(e) => handlePercentageChange(e.target.value)}
                    className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
                  />
                </div>

                <div>
                  <label className="text-xs font-semibold text-[#52525B] block mb-1">
                    Billing Amount (PKR)
                  </label>
                  <input
                    type="number"
                    step="any"
                    min="0.01"
                    required
                    value={amount}
                    onChange={(e) => handleAmountChange(e.target.value)}
                    className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
                  />
                </div>
              </div>

              <div>
                <label className="text-xs font-semibold text-[#52525B] block mb-1">
                  Target Certification Date
                </label>
                <DateField
                  value={targetDate}
                  onChange={(e) => setTargetDate(e.target.value)}
                  className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-[#52525B] block mb-1">
                  Milestone Deliverables / Scope Description
                </label>
                <textarea
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Verification checklist required before billing..."
                  className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
                />
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
                <button
                  type="button"
                  onClick={() => { setShowAddMilestone(false); setEditingMilestone(null); }}
                  className="px-3.5 py-1.5 text-xs text-[#71717A] hover:text-[#18181B]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A634D] text-white rounded-lg text-xs font-bold transition shadow-xs"
                >
                  {submitting ? "Saving..." : editingMilestone ? "Save Milestone" : "Create Milestone"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Confirm Invoice Generation */}
      {billingMilestone && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full max-h-[calc(100vh-2rem)] overflow-y-auto p-6 shadow-2xl border border-[#E4E4E7] space-y-4 animate-in fade-in zoom-in-95">
            <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
              <Receipt className="w-5 h-5 text-blue-600" />
              <span>Generate Customer Tax Invoice</span>
            </h3>

            <p className="text-xs text-[#52525B] leading-relaxed">
              Generate an official commercial tax invoice for milestone:{" "}
              <strong className="text-[#18181B]">{billingMilestone.title}</strong>. This invoice will be registered in the customer ledger and accounts receivable, draws the next INV-YYYY-NNNN number, and appears under Estimates &gt; Invoices.
            </p>

            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Milestone Amount (PKR) — billed exactly
              </label>
              <input
                type="number"
                step="any"
                value={billingAmount}
                readOnly
                title="Invoice amount equals the milestone amount. Edit the milestone to change it."
                className="w-full bg-[#FAFAFA] p-2.5 rounded-lg text-sm font-bold border border-[#D4D4D8] focus:ring-2 focus:ring-blue-600 focus:outline-none text-[#18181B]"
              />
            </div>

            {(Number(billingAmount) || billingMilestone.amount) > remainingToBill + 0.01 && (
              <p className="text-xs font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                Warning: this exceeds the remaining billable value {formatCurrency(remainingToBill)} (contract - retention - invoiced) and would over-bill the contract.
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
              <button
                type="button"
                onClick={() => setBillingMilestone(null)}
                className="px-3.5 py-1.5 text-xs text-[#71717A] hover:text-[#18181B]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleGenerateInvoice}
                disabled={generatingInvoice}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold transition shadow-xs"
              >
                {generatingInvoice ? "Issuing..." : "Confirm & Issue Invoice"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
