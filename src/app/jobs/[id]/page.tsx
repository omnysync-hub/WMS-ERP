"use client";

import React, { useState, useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import PageHeader from "@/components/layout/PageHeader";
import StatusBadge from "@/components/ui/StatusBadge";
import TimelineStepper, { TimelineStep } from "@/components/ui/TimelineStepper";
import DiscountDrawer from "@/components/drawers/DiscountDrawer";
import ReassignTechDrawer from "@/components/drawers/ReassignTechDrawer";
import IssueWarehouseStockDrawer from "@/components/drawers/IssueWarehouseStockDrawer";
import RecordStockReturnDrawer from "@/components/drawers/RecordStockReturnDrawer";
import ReportMisplacedItemDrawer from "@/components/drawers/ReportMisplacedItemDrawer";
import AddServiceDrawer from "@/components/drawers/AddServiceDrawer";
import TaxInvoiceDrawer from "@/components/drawers/TaxInvoiceDrawer";
import WorkOrderDrawer from "@/components/drawers/WorkOrderDrawer";
import ReceiveTechnicianCashDrawer from "@/components/drawers/ReceiveTechnicianCashDrawer";
import JobRemarksCard from "@/components/jobs/JobRemarksCard";
import JobBillingDiscountPanel from "@/components/jobs/JobBillingDiscountPanel";
import { cn, formatCurrency, formatDateTime, formatJobType, isServiceItem } from "@/lib/utils";
import { isJobCompleted as checkJobCompleted, isTerminalJobStatus } from "@/lib/jobStatus";
import {
  ArrowLeft,
  User,
  MapPin,
  Building,
  CheckCircle,
  CheckCircle2,
  Lock,
  Percent,
  AlertTriangle,
  Receipt,
  Package,
  Clock,
  Briefcase,
  Phone,
  FileCheck,
  Calendar,
  Layers,
  Check,
  X,
  Plus,
  RotateCcw,
  Wrench,
  Banknote,
  Undo2,
  Eye,
  Download,
  Camera,
  Maximize2,
  Printer,
  Sparkles,
} from "lucide-react";
import ImageLightboxModal, { downloadImageFile } from "@/components/modals/ImageLightboxModal";
import { realtimeSync } from "@/lib/realtimeSync";
import { notify } from "@/lib/notify";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { useRole } from "@/contexts/RoleContext";
import { procurementActorHeaders } from "@/lib/procurementClient";
import { canAddServiceOrItem, canChangeTechnician } from "@/lib/jobStatus";

export default function JobDetailPage() {
  const params = useParams();
  const router = useRouter();
  const jobId = params?.id as string;

  const { activeRole, currentPersona, hasPermission } = useRole();
  const isStorekeeper =
    activeRole === "storekeeper" ||
    currentPersona?.role === "storekeeper" ||
    (activeRole || "").toLowerCase().includes("store");
  const isAccountant =
    activeRole === "accountant" ||
    currentPersona?.role === "accountant" ||
    (activeRole || "").toLowerCase().includes("account");
  const isAdmin = activeRole === "admin";
  // Exact-role accountant for the notebook button rules (2026-12-27) —
  // the substring isAccountant above also matches e.g. head_accounts, who
  // keep the full top bar. Admin exempt. For the accountant the top bar
  // drops Tax Invoice / Create Estimate / Print Work Order / Sync & Lock
  // (finalize) / auditor actions; Add Service in Services REMAINs.
  const isAccountantExact =
    activeRole === "accountant" || currentPersona?.role === "accountant";
  const hideAccountantActions = isAccountantExact && !isAdmin;
  const isDispatcher = activeRole === "dispatcher";
  const isCallCenter = activeRole === "call_center";
  const isRestrictedRole = isDispatcher || isCallCenter;
  const canViewFinancials = hasPermission("jobs.view_financials");
  const canAddService = hasPermission("jobs.add_service");
  const canRemoveService = hasPermission("jobs.remove_service");
  // Client rule 2026-12-02: issuing stock is a store function. The gate is
  // the permission ONLY — the former `|| isAccountant || isAdmin` role
  // bypass made every accountant see Issue Warehouse Stock even without
  // the permission. Admin still passes: hasPermission is always true for
  // the admin role, and storekeepers hold jobs.issue_stock by default.
  const canIssueStock = hasPermission("jobs.issue_stock");
  const canStockReturn = hasPermission("jobs.stock_return");
  const canMisplacedItem = hasPermission("jobs.misplaced_item");
  const canGenerateInvoice = hasPermission("jobs.generate_invoice");
  const canCollectPayment = hasPermission("jobs.collect_payment");
  const canReassignTech = hasPermission("jobs.reassign_tech");
  const canEditJob = hasPermission("jobs.edit_job");
  const canVerify = hasPermission("jobs.verify");
  const canFeedbackOverride = hasPermission("jobs.feedback_override");
  const canApproveRateChange = hasPermission("jobs.approve_rate_change");
  const canApproveLateClaim = hasPermission("jobs.approve_late_claim");
  const canVoidExpenseClaim = hasPermission("jobs.void_expense_claim");
  const canFinalize = hasPermission("jobs.finalize");
  const canCancelJob = hasPermission("jobs.cancel_job");
  const canApproveFoc = hasPermission("jobs.approve_foc");

  const [job, setJob] = useState<any>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{ title: string; message: string; confirmLabel: string; danger?: boolean; action: () => void } | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState("");
  const [successMsg, setSuccessMsg] = useState("");

  // Drawers & Modals
  const [showDiscountDrawer, setShowDiscountDrawer] = useState(false);
  const [showReassignDrawer, setShowReassignDrawer] = useState(false);
  const [technicians, setTechnicians] = useState<any[]>([]);
  const [showVerifyModal, setShowVerifyModal] = useState(false);
  const [showSendBackModal, setShowSendBackModal] = useState(false);
  const [sendBackNote, setSendBackNote] = useState("");
  const [disapproveTarget, setDisapproveTarget] = useState<
    "InProgress" | "AwaitingFeedback" | "CompletedPendingVerification"
  >("InProgress");
  const [itemDiscountModalOpen, setItemDiscountModalOpen] = useState(false);
  const [selectedItemToDiscount, setSelectedItemToDiscount] = useState<any>(null);
  const [approvedDiscountAmount, setApprovedDiscountAmount] = useState("");
  const [verifyChecklist, setVerifyChecklist] = useState({
    workConfirmed: false,
    paymentReconciled: false,
    inventoryReturned: false,
  });


  // Action Side Drawers
  const [issueStockDrawerOpen, setIssueStockDrawerOpen] = useState(false);
  const [selectedReqItem, setSelectedReqItem] = useState<any>(null);
  const [stockReturnDrawerOpen, setStockReturnDrawerOpen] = useState(false);
  const [misplacedDrawerOpen, setMisplacedDrawerOpen] = useState(false);
  const [addServiceDrawerOpen, setAddServiceDrawerOpen] = useState(false);
  const [taxInvoiceDrawerOpen, setTaxInvoiceDrawerOpen] = useState(false);
  const [workOrderDrawerOpen, setWorkOrderDrawerOpen] = useState(false);
  const [receiveCashDrawerOpen, setReceiveCashDrawerOpen] = useState(false);
  const [selectedSettlementForHandover, setSelectedSettlementForHandover] = useState<any | null>(null);
  const [deliverableActiveTab, setDeliverableActiveTab] = useState<"all" | "services" | "inventory">("all");

  // Fullscreen Photo Lightbox State
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [lightboxImages, setLightboxImages] = useState<string[]>([]);

  const [isProcessing, setIsProcessing] = useState(false);
  const [feedbackOverrideReason, setFeedbackOverrideReason] = useState("");
  const [rateDecisionNotes, setRateDecisionNotes] = useState<Record<string, string>>({});
  // Edit Job (billing options via set_billing, jobs.edit_job) — button sweep J-10
  const [editJobOpen, setEditJobOpen] = useState(false);
  const [editPaymentMode, setEditPaymentMode] = useState("technician");
  const [editCareOfId, setEditCareOfId] = useState("");
  const [editIsFoc, setEditIsFoc] = useState(false);
  const [editFocReason, setEditFocReason] = useState("");
  const [careOfOptions, setCareOfOptions] = useState<any[]>([]);


  // Open Issue Inventory drawer
  const openIssueInventoryModal = (reqItem?: any) => {
    const target =
      reqItem ||
      job?.inventoryRequests?.find(
        (r: any) =>
          r.status !== "issued" &&
          (Number(r.qtyIssued || 0) < Number(r.qtyRequested || 0))
      ) ||
      (job?.inventoryRequests && job.inventoryRequests.length > 0 ? job.inventoryRequests[0] : null);
    setSelectedReqItem(target || null);
    setIssueStockDrawerOpen(true);
  };



  // Handle accountant giving / approving item discount
  const handleGiveItemDiscount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedItemToDiscount || !approvedDiscountAmount) return;
    try {
      setIsProcessing(true);
      const res = await fetch(`/api/jobs/${jobId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "give_item_discount",
          itemId: selectedItemToDiscount.id,
          discountAmount: Number(approvedDiscountAmount),
          actor: `${currentPersona.name} (${currentPersona.designation || "Finance"})`,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }
      setItemDiscountModalOpen(false);
      setSuccessMsg(`Discount of PKR ${approvedDiscountAmount} approved on item. Line item rate updated live.`);
      notify.success(`Discount of PKR ${approvedDiscountAmount} approved on item. Line item rate updated live.`);
      fetchJob();

      // Publish Real-time Sync Event
      realtimeSync.publish("DISCOUNT_GRANTED", {
        jobId: job.id,
        jobNumber: job.jobNumber,
        technicianId: job.assignedTechnicianId,
        actor: currentPersona.name,
        message: `${currentPersona.name} approved PKR ${approvedDiscountAmount} discount on ${selectedItemToDiscount.description}`,
      });
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setIsProcessing(false);
    }
  };

  async function fetchJob() {
    try {
      setLoading(true);
      const res = await fetch(`/api/jobs/${jobId}`);
      if (!res.ok) throw new Error("Failed to load job details");
      const data = await res.json();
      setJob(data);
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (jobId) fetchJob();
  }, [jobId]);

  // Module 10: discount deep-link — /jobs/{id}#discount (jobs-list badge /
  // amount chip, notification queue) or #discount-request-{id} lands with
  // the discount beside the job: scroll it into view and ring it briefly.
  useEffect(() => {
    if (!job?.id || typeof window === "undefined") return;
    const hash = window.location.hash.replace("#", "");
    if (hash !== "discount" && !hash.startsWith("discount-request-")) return;
    const t = setTimeout(() => {
      const el = document.getElementById(hash) || document.getElementById("discount");
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      const prev = el.style.boxShadow;
      el.style.boxShadow = "0 0 0 3px rgba(217,119,6,0.65)";
      setTimeout(() => {
        el.style.boxShadow = prev;
      }, 3000);
    }, 350);
    return () => clearTimeout(t);
  }, [job?.id]);

  const canLoadTechnicians = ["jobs.create_job", "jobs.reassign_tech", "jobs.manage", "jobs.verify", "dispatch.view_map", "dispatch.assign_job", "dispatch.surveillance", "hrm.view_employees", "inventory.storekeeper_queue", "projects.assign_team", "projects.tasks"].some((k) => hasPermission(k));
  useEffect(() => {
    // Fetch gate + silent best-effort (pass2-07 P3-2): the roster only
    // feeds reassign selects; roles without a roster key must not fire
    // a 403 fetch (console spam) on every job-row click.
    if (!canLoadTechnicians) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/technicians");
        const data = await res.json().catch(() => null);
        if (!cancelled && data?.technicians) setTechnicians(data.technicians);
      } catch {
        /* best-effort roster; reassign select stays empty */
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canLoadTechnicians]);

  // Real-time synchronization for active job
  useEffect(() => {
    const unsub = realtimeSync.subscribe((evt) => {
      if (evt.jobId === jobId) {
        fetchJob();
        setSuccessMsg(`Live Field Update: ${evt.message}`);
        setTimeout(() => setSuccessMsg(""), 5000);
      }
    });
    return () => unsub();
  }, [jobId]);

  if (loading) {
    return (
      <div className="p-12 text-center text-xs text-[#71717A] flex items-center justify-center gap-2">
        <div className="w-4 h-4 border-2 border-[#0D7A5F] border-t-transparent rounded-full animate-spin" />
        Loading HVAC work order details...
      </div>
    );
  }

  if (!job) {
    return (
      <div className="p-12 text-center text-xs text-rose-600">
        Job not found. <Link href="/jobs" className="underline ml-1">Return to list</Link>
      </div>
    );
  }

  // Calculate totals. The server billingSummary (same math as finalize,
  // tax-inclusive) is authoritative when present. The local fallback uses
  // the canonical PER-LINE rule (quantityActual ?? quantityPlanned): the
  // old code switched the WHOLE job to actuals when any single line had
  // one, silently dropping every not-yet-reported line from the total,
  // and its netPayable ignored sales tax entirely.
  let plannedTotal = 0;
  let actualTotal = 0;

  for (const item of job.items || []) {
    plannedTotal += item.quantityPlanned * item.unitRate;
    actualTotal += (item.quantityActual ?? item.quantityPlanned) * item.unitRate;
  }

  const effectiveBillAmount = job.billingSummary?.gross ?? actualTotal;
  const netPayable = job.billingSummary
    ? Math.max(0, Number(job.billingSummary.customerPays) || 0)
    : Math.max(0, actualTotal - (job.discountAmount || 0));

  const isJobCompleted = checkJobCompleted(job);
  // Module 10: hisaab stock block + collected-payment (FOC) state from API.
  const stockClearance = job.stockClearance || null;
  const stockBlocked = Boolean(stockClearance?.blocked);
  const collectedPayment = job.collectedPayment || { total: 0, fieldCollected: 0, officeCollected: 0 };
  const focBlockedByCollection = !job.isFoc && Number(collectedPayment.total) > 0;
  // Notebook: once the technician has collected payment, the billing
  // option cannot be changed (server enforces the same lock).
  const billingLockedByTechCollection = Number(collectedPayment.fieldCollected) > 0;
  // Client feedback 2026-12-02: "+ Issue Warehouse Stock" must not appear
  // on finished/completed/cancelled jobs — previously it was gated ONLY by
  // the jobs.issue_stock permission and rendered at every job status.
  const canIssueStockForJob =
    canIssueStock && !isJobCompleted && !isTerminalJobStatus(job.status);

  // Build state machine timeline steps
  const standardStatuses = [
    "Created",
    "Assigned",
    "Accepted",
    "InProgress",
    "Paused",
    "AwaitingFeedback",
    "CompletedPendingVerification",
    "Finalized",
    "Verified",
  ];

  const currentIdx = standardStatuses.indexOf(job.status);

  const timelineSteps: TimelineStep[] = standardStatuses.map((st, idx) => {
    if (st === "Created") {
      const createLog = job.statusHistory?.find(
        (h: any) => h.fromStatus === "None"
      ) || job.statusHistory?.find((h: any) => h.toStatus === "Created");
      return {
        status: st,
        label: st,
        isCompleted: currentIdx > 0,
        isCurrent: job.status === "Created",
        timestamp: job.createdAt || createLog?.changedAt || null,
        changedBy: createLog?.changedBy || "System Intake",
      };
    }

    const historyEntry = job.statusHistory?.find(
      (h: any) => h.toStatus === st && h.fromStatus !== st
    );

    let isCompleted = false;
    let isCurrent = false;

    if (job.status === st) {
      isCurrent = true;
    } else if (idx < currentIdx || (currentIdx === -1 && historyEntry)) {
      isCompleted = true;
    }

    let label = st;
    if (st === "Paused") label = "Paused";
    if (st === "AwaitingFeedback") label = "Awaiting Feedback (call center)";
    if (st === "CompletedPendingVerification")
      label = hideAccountantActions ? "Completed" : "Completed (Pending Verification)";

    return {
      status: st,
      label,
      isCompleted,
      isCurrent,
      timestamp: historyEntry?.changedAt || null,
      changedBy: historyEntry?.changedBy || null,
    };
  });

  // Handle accountant finalizing job
  const handleFinalizeJob = () => {
    setPendingConfirm({
      title: "Finalize this job?",
      message: "This locks the record as READ-ONLY, generates the invoice, and posts revenue through the Accounts Posting Engine.",
      confirmLabel: "Finalize job",
      danger: true,
      action: () => void executeFinalizeJob(),
    });
  };

  const executeFinalizeJob = async () => {
    try {
      setIsProcessing(true);
      const res = await fetch(`/api/jobs/${jobId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "finalize",
          actor: `${currentPersona.name} (${currentPersona.designation || "Finance"})`,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        // Surface the server message verbatim — incl. the FEEDBACK_REQUIRED
        // gate error — via notify in the catch below, never swallow it.
        throw new Error(err.error || "Failed to finalize job");
      }
      setSuccessMsg("Job successfully finalized and locked into read-only!");
      notify.success("Job successfully finalized and locked into read-only!");
      fetchJob();
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setIsProcessing(false);
    }
  };

  // Generic job-action PATCH helper (same shape as handleFinalizeJob):
  // shows the server error via notify and reloads the job on success.
  const patchJobAction = async (body: any, okMsg: string) => {
    try {
      setIsProcessing(true);
      const res = await fetch(`/api/jobs/${jobId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actor: `${currentPersona.name} (${currentPersona.designation || "Office"})`,
          ...body,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Request failed");
      }
      notify.success(okMsg);
      fetchJob();
      return true;
    } catch (e: any) {
      notify.error(e.message);
      return false;
    } finally {
      setIsProcessing(false);
    }
  };

  const handleOverrideFeedbackGate = async () => {
    if (!feedbackOverrideReason.trim()) {
      notify.warning("A reason is required to override the feedback gate.");
      return;
    }
    const ok = await patchJobAction(
      { action: "override_feedback_gate", reason: feedbackOverrideReason.trim() },
      "Feedback gate overridden — this job can now be finalized."
    );
    if (ok) setFeedbackOverrideReason("");
  };

  const handleDecideRateRequest = async (request: any, approve: boolean) => {
    await patchJobAction(
      {
        action: approve ? "approve_rate_request" : "reject_rate_request",
        requestId: request.id,
        note: (rateDecisionNotes[request.id] || "").trim() || undefined,
      },
      approve ? "Rate change approved — line rate updated." : "Rate change request rejected."
    );
  };

  const handleApproveLateClaim = async (claim: any) => {
    await patchJobAction(
      { action: "approve_late_claim", claimId: claim.id },
      "Late expense claim approved."
    );
  };

  const handleVoidExpenseClaim = (claim: any) => {
    setPendingConfirm({
      title: "Void this expense claim?",
      message: "The pending claim is voided and cannot be undone from here.",
      confirmLabel: "Void claim",
      danger: true,
      action: () => patchJobAction({ action: "void_expense_claim", claimId: claim.id }, "Expense claim voided."),
    });
  };

  const openEditJob = async () => {
    setEditPaymentMode(job.paymentCollectionMode || "technician");
    setEditCareOfId(job.careOfPartyId || job.careOfParty?.id || "");
    setEditIsFoc(Boolean(job.isFoc));
    setEditFocReason("");
    setEditJobOpen(true);
    try {
      const res = await fetch("/api/care-of-parties");
      const data = await res.json().catch(() => null);
      if (Array.isArray(data?.careOfParties)) setCareOfOptions(data.careOfParties);
    } catch { /* care-of select stays with current value only */ }
  };

  const handleSaveEditJob = async () => {
    if (editIsFoc && !editCareOfId) { notify.warning("An FOC job must be linked to a Care-Of party."); return; }
    if (editIsFoc && !job.isFoc && editFocReason.trim().length < 3) { notify.warning("A reason is required to mark a job as FOC."); return; }
    const ok = await patchJobAction(
      {
        action: "set_billing",
        paymentCollectionMode: editPaymentMode,
        careOfPartyId: editCareOfId || null,
        // Only send isFoc when it changes (changing it needs jobs.approve_foc;
        // the checkbox is hidden without that permission).
        ...(editIsFoc !== Boolean(job.isFoc) ? { isFoc: editIsFoc, focReason: editFocReason.trim() || undefined } : {}),
      },
      "Job billing options updated."
    );
    if (ok) setEditJobOpen(false);
  };

  const handleCancelJob = () => {
    setPendingConfirm({
      title: "Cancel this job?",
      message: "The job is cancelled, the technician is unassigned, pending material requests/discounts are closed and pending expense claims are voided. This cannot be undone from here.",
      confirmLabel: "Cancel job",
      danger: true,
      action: () => patchJobAction({ action: "cancel_job" }, "Job cancelled."),
    });
  };

  // Item 11: remove a service line that was added through Add Service.
  // The confirmation is deliberate (client rule: no accidental removals) —
  // the server independently enforces the permission, the finalization
  // boundary and the over-collection guard.
  const handleRemoveServiceItem = (item: any, title: string, lineTotal: number) => {
    setPendingConfirm({
      title: `Remove ${title}?`,
      message: `${formatCurrency(lineTotal)} comes off this job. This cannot be undone.`,
      confirmLabel: "Remove service",
      danger: true,
      action: () => patchJobAction({ action: "remove_service", itemId: item.id }, "Service removed from the job."),
    });
  };

  // Handle auditor / admin checklist verification
  const handleVerifyJob = async () => {
    if (
      !verifyChecklist.workConfirmed ||
      !verifyChecklist.paymentReconciled ||
      !verifyChecklist.inventoryReturned
    ) {
      notify.warning("All 3 checklist items must be ticked to verify the job.");
      return;
    }

    try {
      setIsProcessing(true);
      const res = await fetch(`/api/jobs/${jobId}`, {
        method: "PATCH",
        headers: procurementActorHeaders(
          activeRole || "anonymous",
          currentPersona?.name,
          currentPersona?.id
        ),
        body: JSON.stringify({
          action: "verify",
          checklist: verifyChecklist,
          actor: currentPersona?.name || "Auditor",
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }
      setShowVerifyModal(false);
      setSuccessMsg(
        "Job verified by auditor. Feedback was completed earlier in the call-center step."
      );
      notify.success("Job verified by auditor. Feedback was completed earlier in the call-center step.");
      fetchJob();

      // Publish Real-time Sync Event
      realtimeSync.publish("JOB_VERIFIED", {
        jobId: job?.id || jobId,
        jobNumber: job?.jobNumber,
        technicianId: job?.assignedTechnicianId,
        actor: currentPersona?.name || "Auditor",
        message: `Job #${job?.jobNumber || ""} verified and settled in accounting ledger.`,
      });
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleSendBackFromVerification = async () => {
    if (!sendBackNote.trim()) {
      notify.warning("A disapproval note / reason is required.");
      return;
    }
    try {
      setIsProcessing(true);
      const res = await fetch(`/api/jobs/${jobId}`, {
        method: "PATCH",
        headers: procurementActorHeaders(
          activeRole || "anonymous",
          currentPersona?.name,
          currentPersona?.id
        ),
        body: JSON.stringify({
          action: "send_back",
          note: sendBackNote.trim(),
          targetStatus: disapproveTarget,
          actor: currentPersona?.name || "Auditor",
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }
      setShowSendBackModal(false);
      setSendBackNote("");
      setSuccessMsg(
        `Job disapproved by auditor and routed to ${
          disapproveTarget === "InProgress"
            ? "Technician (In Progress for Rework)"
            : disapproveTarget === "AwaitingFeedback"
            ? "Call Center (Awaiting Feedback Re-Check)"
            : "Auditor / Accounting Hold (Disputed)"
        }.`
      );
      notify.success("Job disapproved by auditor and sent back for rework / re-check.");
      fetchJob();
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setIsProcessing(false);
    }
  };

  // Services & Inventory deliverables (extracted module 10 so the
  // accountant sees Services first; other roles keep original order).
  const deliverablesSection = (() => {
            const allItems = job.items || [];
            const serviceItems = allItems.filter((it: any) => isServiceItem(it));
            const inventoryItems = allItems.filter((it: any) => !isServiceItem(it));
            const storeIssuedItems = inventoryItems.filter(
              (it: any) =>
                it.description?.includes("[Issued by Storekeeper]") ||
                it.description?.toLowerCase().includes("issued by storekeeper")
            );
            const visibleInventoryItems = isStorekeeper ? storeIssuedItems : inventoryItems;

            const servicesPlannedTotal = serviceItems.reduce((s: number, it: any) => s + (it.quantityPlanned || 0) * (it.unitRate || 0), 0);
            const servicesActualTotal = serviceItems.reduce((s: number, it: any) => {
              const qty = it.quantityActual !== null && it.quantityActual !== undefined ? it.quantityActual : it.quantityPlanned;
              return s + (qty || 0) * (it.unitRate || 0);
            }, 0);

            const inventoryPlannedTotal = inventoryItems.reduce((s: number, it: any) => s + (it.quantityPlanned || 0) * (it.unitRate || 0), 0);
            const inventoryActualTotal = inventoryItems.reduce((s: number, it: any) => {
              const qty = it.quantityActual !== null && it.quantityActual !== undefined ? it.quantityActual : it.quantityPlanned;
              return s + (qty || 0) * (it.unitRate || 0);
            }, 0);

            const hasPendingItemDiscount = (allItems || []).some((it: any) =>
              Boolean(it.description?.match(/\[Discount Requested:\s*\$?([0-9.]+)/i))
            );
            const showDiscountColumn = !job.finalizedAt;            const parseItemPricing = (item: any) => {
              const desc = item.description || "";
              const matchApproved = desc.match(/\[Discount Approved:\s*-?\$?([0-9.]+),\s*Rate:\s*\$?([0-9.]+)\s*->\s*\$?([0-9.]+)\]/i);
              const matchRequested = desc.match(/\[Discount Requested:\s*\$?([0-9.]+)/i);
              const isIssuedByStore = desc.includes("[Issued by Storekeeper]") || desc.toLowerCase().includes("issued by storekeeper");

              const actualQty = item.quantityActual !== null && item.quantityActual !== undefined ? Number(item.quantityActual) : Number(item.quantityPlanned || 1);
              const issuedQty = Number(item.quantityPlanned !== null && item.quantityPlanned !== undefined ? item.quantityPlanned : actualQty);
              const currentRate = Number(item.unitRate || 0);

              if (matchApproved) {
                const discountAmt = parseFloat(matchApproved[1]);
                const originalRate = parseFloat(matchApproved[2]) || (currentRate + discountAmt);
                const discountedRate = parseFloat(matchApproved[3]) || currentRate;
                return {
                  originalRate,
                  discountAmt,
                  discountedRate,
                  hasDiscount: true,
                  isPendingDiscount: false,
                  issuedQty,
                  actualQty,
                  lineTotal: actualQty * discountedRate,
                  isIssuedByStore,
                };
              }

              if (matchRequested) {
                const requestedAmt = parseFloat(matchRequested[1]);
                return {
                  originalRate: currentRate,
                  discountAmt: requestedAmt,
                  discountedRate: currentRate,
                  hasDiscount: false,
                  isPendingDiscount: true,
                  issuedQty,
                  actualQty,
                  lineTotal: actualQty * currentRate,
                  isIssuedByStore,
                };
              }

              return {
                originalRate: currentRate,
                discountAmt: 0,
                discountedRate: currentRate,
                hasDiscount: false,
                isPendingDiscount: false,
                issuedQty,
                actualQty,
                lineTotal: actualQty * currentRate,
                isIssuedByStore,
              };
            };

            // Audit visibility for later-added lines (client feedback
            // 2026-12-02): JobsService.addJobServiceOrItem stamps the line
            // "[Service Added by <name>]" and logs a `service_added` history
            // entry (itemId, actor, timestamp). Surface both here: an
            // "Added by" chip on the line, flagged "after completion" when
            // the addition postdates the job's first completion transition
            // (the accountant's post-completion correction window).
            const serviceAddedByItemId = new Map<string, { by: string; at: number }>();
            let firstCompletionAt: number | null = null;
            for (const h of Array.isArray(job.statusHistory) ? job.statusHistory : []) {
              const at = h?.changedAt ? new Date(h.changedAt).getTime() : NaN;
              if (
                firstCompletionAt === null &&
                Number.isFinite(at) &&
                ["Completed", "AwaitingFeedback", "CompletedPendingVerification"].includes(String(h?.toStatus || ""))
              ) {
                firstCompletionAt = at;
              }
              if (!h?.metaJson || !String(h.metaJson).includes("service_added")) continue;
              try {
                const meta = JSON.parse(h.metaJson);
                if (meta.action === "service_added" && meta.itemId) {
                  serviceAddedByItemId.set(String(meta.itemId), {
                    by: String(h.changedBy || meta.addedBy || ""),
                    at: Number.isFinite(at) ? at : 0,
                  });
                }
              } catch { /* unparseable legacy meta — the description stamp still renders */ }
            }

            const renderItemRow = (item: any) => {
              const isService = isServiceItem(item);
              const pricing = parseItemPricing(item);
              const addedStamp = String(item.description || "").match(/\[Service Added by\s+([^\]]+)\]/i);
              const addedMeta = serviceAddedByItemId.get(String(item.id));
              const addedByName = addedMeta?.by || (addedStamp ? addedStamp[1].trim() : "");
              // Only the timestamped history entry can prove an addition
              // happened after completion; the description stamp alone
              // (older lines) renders the plain "Added by" chip.
              const addedAfterCompletion = Boolean(
                addedMeta && firstCompletionAt !== null && addedMeta.at >= firstCompletionAt
              );

              const cleanTitle = (item.description || "")
                .replace(/^\s*\[Service\]\s*/gi, "")
                .replace(/\s*\[Service\]/gi, "")
                .replace(/^\s*\[Product\]\s*/gi, "")
                .replace(/\s*\[Product\]/gi, "")
                .replace(/\s*\[Service Added by.*?\]/gi, "")
                .replace(/\s*\[Issued by Storekeeper\]/gi, "")
                .replace(/\s*Issued by Storekeeper/gi, "")
                .replace(/\s*\[Issued by.*?\]/gi, "")
                .replace(/\s*\[Discount.*?\]/gi, "")
                .replace(/\[\s*([^\]]+?)\s*\]/g, "$1")
                .replace(/\(\s*([^\)]+?)\s*\)/g, " - $1")
                .replace(/\s+-\s+-\s+/g, " - ")
                .replace(/\s{2,}/g, " ")
                .trim();

              const brandMatch = (job.remarks || "").match(/Brand:\s*([^|\]]+)/i);
              const extractedBrand = brandMatch ? brandMatch[1].trim() : null;

              return (
                <tr key={item.id} className="hover:bg-[#FAFAFA] transition">
                  {/* 1. Name */}
                  <td className="py-2.5 px-4 font-medium text-[#18181B]">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-zinc-900">{cleanTitle}</span>
                      {isService && (
                        <span className="text-[10px] font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 px-1.5 py-0.2 rounded">
                          Service Task
                        </span>
                      )}
                      {addedByName && (
                        <span
                          className="text-[10px] font-semibold text-indigo-800 bg-indigo-50 border border-indigo-200 px-1.5 py-0.2 rounded"
                          title={
                            addedAfterCompletion
                              ? "Added after the job was completed (office correction). The addition is audit-logged in the job history."
                              : "Added after the job was created. The addition is audit-logged in the job history."
                          }
                        >
                          Added by {addedByName}
                          {addedAfterCompletion ? " · after completion" : ""}
                        </span>
                      )}
                      {extractedBrand && !isService && (
                        <span className="text-[10px] font-semibold text-slate-700 bg-slate-100 border border-slate-200 px-1.5 py-0.2 rounded">
                          Brand: {extractedBrand}
                        </span>
                      )}
                    </div>
                  </td>

                  {!isStorekeeper && canViewFinancials && !isRestrictedRole ? (
                    <>
                      {/* 2. Unit Price */}
                      <td className="py-2.5 px-4 text-right font-mono text-[#52525B]">
                        {formatCurrency(pricing.originalRate)}
                      </td>

                      {/* 3. Issued Qty */}
                      <td className="py-2.5 px-4 text-center">
                        <span className="px-2 py-0.5 rounded-full bg-zinc-100 text-zinc-700 font-bold font-mono text-[11px]">
                          {pricing.issuedQty}
                        </span>
                      </td>

                      {/* 4. Used Qty */}
                      <td className="py-2.5 px-4 text-center">
                        <span className="px-2.5 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-900 font-bold font-mono text-xs shadow-2xs">
                          {pricing.actualQty}
                        </span>
                      </td>

                      {/* 5. Discounted Price (if any) */}
                      <td className="py-2.5 px-4 text-right font-mono">
                        {pricing.hasDiscount ? (
                          <div className="inline-flex flex-col items-end">
                            <span className="font-bold text-emerald-700">
                              {formatCurrency(pricing.discountedRate)}
                            </span>
                            <span className="text-[10px] font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 px-1.5 py-0.2 rounded mt-0.5">
                              -{formatCurrency(pricing.discountAmt)} off
                            </span>
                          </div>
                        ) : pricing.isPendingDiscount ? (
                          <div className="inline-flex flex-col items-end">
                            <span className="text-zinc-600 font-mono">{formatCurrency(pricing.originalRate)}</span>
                            <span className="text-[10px] font-bold text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.2 rounded mt-0.5">
                              Pending -{formatCurrency(pricing.discountAmt)}
                            </span>
                          </div>
                        ) : (
                          <span className="text-[#A1A1AA] font-mono">—</span>
                        )}
                      </td>

                      {/* 6. Total */}
                      <td className="py-2.5 px-4 text-right font-mono font-bold text-[#18181B]">
                        {formatCurrency(pricing.lineTotal)}
                      </td>

                      {/* 7. Discount Action (+ Remove for added service lines) */}
                      {showDiscountColumn && (
                        <td className="py-2.5 px-4 text-right">
                          <div className="flex flex-col items-end gap-1">
                            {pricing.isPendingDiscount ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedItemToDiscount(item);
                                  const match = item.description?.match(/\[Discount Requested: \$?([0-9.]+)/i);
                                  setApprovedDiscountAmount(match ? match[1] : "");
                                  setItemDiscountModalOpen(true);
                                }}
                                className="px-2.5 py-1 text-[11px] font-bold rounded-lg transition shadow-2xs bg-amber-600 hover:bg-amber-700 text-white"
                              >
                                Authorize Discount
                              </button>
                            ) : !job.finalizedAt && !hideAccountantActions ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedItemToDiscount(item);
                                  const match = item.description?.match(/\[Discount Requested: \$?([0-9.]+)/i);
                                  setApprovedDiscountAmount(match ? match[1] : "");
                                  setItemDiscountModalOpen(true);
                                }}
                                className="px-2.5 py-1 text-[11px] font-bold rounded-lg transition shadow-2xs bg-[#F4F4F5] hover:bg-[#E4E4E7] text-[#18181B]"
                              >
                                Give Discount
                              </button>
                            ) : (
                              <span className="text-[#A1A1AA] text-xs font-mono">—</span>
                            )}
                            {canRemoveService &&
                              !isRestrictedRole &&
                              canAddServiceOrItem(job) &&
                              (addedMeta || addedStamp) && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleRemoveServiceItem(item, cleanTitle, pricing.lineTotal)
                                  }
                                  className="px-2.5 py-1 text-[11px] font-bold rounded-lg transition shadow-2xs bg-white border border-rose-300 text-rose-700 hover:bg-rose-50"
                                  title="Remove this added service line (office correction). You will be asked to confirm."
                                >
                                  Remove
                                </button>
                              )}
                          </div>
                        </td>
                      )}
                    </>
                  ) : (
                    <>
                      <td className="py-2.5 px-4 text-center font-mono font-bold text-zinc-800">
                        {pricing.issuedQty}
                      </td>
                      <td className="py-2.5 px-4 text-center font-mono font-bold text-emerald-800">
                        {pricing.actualQty}
                      </td>
                      <td className="py-2.5 px-4 text-center">
                        {isService ? (
                          <span className="text-[10px] font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                            Service Line
                          </span>
                        ) : pricing.isIssuedByStore ? (
                          <span className="text-[10px] font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                            ✓ Warehouse Issued
                          </span>
                        ) : (
                          <span className="text-[10px] font-medium text-[#71717A] bg-[#F4F4F5] px-2 py-0.5 rounded-full">
                            Scope Item
                          </span>
                        )}
                      </td>
                    </>
                  )}
                </tr>
              );
            };

            return (
              <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden space-y-0">
                {/* Master Header with Tab Navigation */}
                <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h2 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                      {isStorekeeper
                        ? "Warehouse Stock Issued"
                        : "Planned vs Actual Deliverables · Services & Inventory"}
                    </h2>
                    <p className="text-[11px] text-[#71717A] mt-0.5">
                      {isStorekeeper
                        ? "Materials and spare parts dispatched from warehouse for this work order."
                        : "Services and warehouse inventory are tracked separately with dedicated subtotals and verification."}
                    </p>
                  </div>

                  {/* Section View Tabs & Actions */}
                  <div className="flex items-center gap-2 flex-wrap">
                    {!isStorekeeper && (
                      <div className="inline-flex rounded-lg bg-[#E4E4E7]/70 p-0.5 text-xs font-semibold">
                        <button
                          type="button"
                          onClick={() => setDeliverableActiveTab("all")}
                          className={cn(
                            "px-2.5 py-1 rounded-md transition text-[11px]",
                            deliverableActiveTab === "all"
                              ? "bg-white text-zinc-900 shadow-2xs font-bold"
                              : "text-zinc-600 hover:text-zinc-900"
                          )}
                        >
                          All ({allItems.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeliverableActiveTab("services")}
                          className={cn(
                            "px-2.5 py-1 rounded-md transition text-[11px] inline-flex items-center gap-1",
                            deliverableActiveTab === "services"
                              ? "bg-white text-emerald-800 shadow-2xs font-bold"
                              : "text-zinc-600 hover:text-zinc-900"
                          )}
                        >
                          <Wrench className="w-3 h-3 text-emerald-600" />
                          Services ({serviceItems.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeliverableActiveTab("inventory")}
                          className={cn(
                            "px-2.5 py-1 rounded-md transition text-[11px] inline-flex items-center gap-1",
                            deliverableActiveTab === "inventory"
                              ? "bg-white text-blue-800 shadow-2xs font-bold"
                              : "text-zinc-600 hover:text-zinc-900"
                          )}
                        >
                          <Package className="w-3 h-3 text-blue-600" />
                          Inventory ({inventoryItems.length})
                        </button>
                      </div>
                    )}


                  </div>
                </div>

                {/* 1. SECTION: SERVICES & TECHNICAL LABOR */}
                {!isStorekeeper && (deliverableActiveTab === "all" || deliverableActiveTab === "services") && (
                  <div className="border-b border-[#E4E4E7]">
                    <div className="px-5 py-2.5 bg-emerald-50/50 border-b border-emerald-100/80 flex items-center justify-between flex-wrap gap-2">
                      <div className="flex items-center gap-2">
                        <Wrench className="w-4 h-4 text-[#0D7A5F]" />
                        <span className="text-xs font-bold text-emerald-950 uppercase tracking-wider">
                          1. Services & Technical Labor ({serviceItems.length})
                        </span>
                        <span className="text-[10px] text-emerald-700 hidden sm:inline">
                          • Diagnostic inspections, maintenance tasks & service fees
                        </span>
                      </div>
                      <div className="flex items-center gap-2 flex-wrap">
                        {!isStorekeeper && canViewFinancials && !isRestrictedRole && (
                          <span className="text-xs font-mono font-bold text-emerald-900 bg-emerald-100/70 border border-emerald-200 px-2 py-0.5 rounded">
                            Subtotal: {formatCurrency(servicesActualTotal)}
                          </span>
                        )}
                        {canAddService && !isRestrictedRole && canAddServiceOrItem(job) && (
                          <button
                            type="button"
                            onClick={() => setAddServiceDrawerOpen(true)}
                            className="px-3 py-1.5 bg-[#0D7A5F] hover:bg-emerald-700 text-white rounded-lg text-xs font-bold flex items-center gap-1.5 transition shadow-2xs"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>Add Service</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F9FAFB]">
                            <th className="py-2 px-4">Service Description</th>
                            {!isStorekeeper && canViewFinancials && !isRestrictedRole ? (
                              <>
                                <th className="py-2 px-4 text-right">Unit Price</th>
                                <th className="py-2 px-4 text-center">Issued Qty</th>
                                <th className="py-2 px-4 text-center">Used Qty</th>
                                <th className="py-2 px-4 text-right">Discounted Price</th>
                                <th className="py-2 px-4 text-right">Total</th>
                                {showDiscountColumn && (
                                  <th className="py-2 px-4 text-right">Discount Action</th>
                                )}
                              </>
                            ) : (
                              <>
                                <th className="py-2 px-4 text-center">Issued Qty</th>
                                <th className="py-2 px-4 text-center">Used Qty</th>
                                <th className="py-2 px-4 text-center">Service Status</th>
                              </>
                            )}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E4E4E7]">
                          {serviceItems.length > 0 ? (
                            serviceItems.map(renderItemRow)
                          ) : (
                            <tr>
                              <td
                                colSpan={!isStorekeeper && canViewFinancials && !isRestrictedRole ? (showDiscountColumn ? 7 : 6) : 4}
                                className="py-8 text-center text-[#71717A] text-xs bg-white"
                              >
                                <p className="italic">No technical service or labor items recorded.</p>
                                {canAddService && !isRestrictedRole && canAddServiceOrItem(job) && (
                                  <button
                                    type="button"
                                    onClick={() => setAddServiceDrawerOpen(true)}
                                    className="mt-2.5 h-8 px-3 rounded-lg border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-xs font-bold text-emerald-900 inline-flex items-center gap-1.5 transition shadow-xs"
                                  >
                                    <Plus className="w-3.5 h-3.5 text-emerald-700" />
                                    Add Service
                                  </button>
                                )}
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* 2. SECTION: INVENTORY, SPARE PARTS & MATERIALS */}
                {(isStorekeeper || deliverableActiveTab === "all" || deliverableActiveTab === "inventory") && (
                  <div>
                    <div className="px-5 py-2.5 bg-blue-50/50 border-b border-blue-100/80 flex items-center justify-between flex-wrap gap-2">
                      <div className="flex items-center gap-2">
                        <Package className="w-4 h-4 text-blue-700" />
                        <span className="text-xs font-bold text-blue-950 uppercase tracking-wider">
                          {isStorekeeper
                            ? `Warehouse Stock Dispatched (${visibleInventoryItems.length})`
                            : `2. Inventory, Spare Parts & Warehouse Materials (${inventoryItems.length})`}
                        </span>
                        <span className="text-[10px] text-blue-700 hidden sm:inline">
                          {isStorekeeper
                            ? "• Physical spare parts and items issued by the storekeeper"
                            : "• Physical parts, consumables & appliances deducted from warehouse"}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 flex-wrap">
                        {!isStorekeeper && canViewFinancials && !isRestrictedRole && (
                          <span className="text-xs font-mono font-bold text-blue-900 bg-blue-100/70 border border-blue-200 px-2 py-0.5 rounded">
                            Subtotal: {formatCurrency(inventoryActualTotal)}
                          </span>
                        )}
                        {canIssueStockForJob && (
                          <button
                            type="button"
                            onClick={() => openIssueInventoryModal()}
                            className="h-8 px-3 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-xs font-bold text-amber-900 inline-flex items-center gap-1.5 transition shadow-xs"
                          >
                            <Package className="w-3.5 h-3.5 text-amber-700" />
                            + Issue Warehouse Stock
                          </button>
                        )}
                        {canStockReturn && (!isAccountant || isStorekeeper) && (
                          <button
                            type="button"
                            onClick={() => setStockReturnDrawerOpen(true)}
                            className="h-8 px-3 rounded-lg border border-blue-300 bg-blue-50 hover:bg-blue-100 text-xs font-bold text-blue-900 inline-flex items-center gap-1.5 transition shadow-xs"
                          >
                            <RotateCcw className="w-3.5 h-3.5 text-blue-700" />
                            Record Store Return
                          </button>
                        )}
                        {canMisplacedItem && (
                          <button
                            type="button"
                            onClick={() => setMisplacedDrawerOpen(true)}
                            className="h-8 px-3 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 text-xs font-bold text-rose-900 inline-flex items-center gap-1.5 transition shadow-xs"
                          >
                            <AlertTriangle className="w-3.5 h-3.5 text-rose-700" />
                            Report Misplaced Item
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F9FAFB]">
                            <th className="py-2 px-4">Item Description & Brand</th>
                            {!isStorekeeper && canViewFinancials && !isRestrictedRole ? (
                              <>
                                <th className="py-2 px-4 text-right">Unit Price</th>
                                <th className="py-2 px-4 text-center">Issued Qty</th>
                                <th className="py-2 px-4 text-center">Used Qty</th>
                                <th className="py-2 px-4 text-right">Discounted Price</th>
                                <th className="py-2 px-4 text-right">Total</th>
                                {showDiscountColumn && (
                                  <th className="py-2 px-4 text-right">Discount Action</th>
                                )}
                              </>
                            ) : (
                              <>
                                <th className="py-2 px-4 text-center">Qty Issued</th>
                                <th className="py-2 px-4 text-center">Qty (Used)</th>
                                <th className="py-2 px-4 text-center">Warehouse Status</th>
                              </>
                            )}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E4E4E7]">
                          {visibleInventoryItems.length > 0 ? (
                            visibleInventoryItems.map(renderItemRow)
                          ) : (
                            <tr>
                              <td
                                colSpan={!isStorekeeper && canViewFinancials && !isRestrictedRole ? (showDiscountColumn ? 7 : 6) : 4}
                                className="py-8 text-center text-[#71717A] text-xs bg-white"
                              >
                                <p className="italic">
                                  {isStorekeeper
                                    ? "No warehouse materials have been issued by the storekeeper yet."
                                    : "No physical spare parts or inventory items assigned to this work order."}
                                </p>
                                {canIssueStockForJob && (
                                  <button
                                    type="button"
                                    onClick={() => openIssueInventoryModal()}
                                    className="mt-2.5 h-8 px-3 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-xs font-bold text-amber-900 inline-flex items-center gap-1.5 transition shadow-xs"
                                  >
                                    <Package className="w-3.5 h-3.5 text-amber-700" />
                                    + Issue Warehouse Stock
                                  </button>
                                )}
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Module 10: misplaced-item history beside the job — what was
                    reported, what was recovered, what still blocks hisaab. */}
                {!isStorekeeper && canViewFinancials && !isRestrictedRole &&
                  ((job.misplacedReports?.reports || []).length > 0 ||
                    (job.misplacedReports?.payments || []).length > 0) && (
                  <div className="px-5 py-3 bg-rose-50/50 border-t border-rose-100 space-y-1.5">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-rose-900">
                      Misplaced items & recovery
                    </p>
                    {(job.misplacedReports.reports || []).map((r: any, i: number) => (
                      <div key={`mr-${i}`} className="flex items-center justify-between gap-2 text-xs flex-wrap">
                        <span className="font-semibold text-[#18181B]">
                          {r.qty}x {r.item}
                          {r.reason ? <span className="text-[#71717A] font-normal"> — {r.reason}</span> : null}
                        </span>
                        {r.paidAtReport ? (
                          <span className="text-emerald-800 font-semibold">
                            Payment collected{r.cashAmount > 0 ? ` (${formatCurrency(r.cashAmount)})` : " (batch)"}
                          </span>
                        ) : (
                          <span className="text-rose-800 font-bold">Payment pending — hisaab blocked</span>
                        )}
                      </div>
                    ))}
                    {(job.misplacedReports.payments || []).map((pay: any, i: number) => (
                      <div key={`mp-${i}`} className="flex items-center justify-between gap-2 text-xs flex-wrap">
                        <span className="font-semibold text-[#18181B]">{pay.qtyPaid}x {pay.item}</span>
                        <span className="text-emerald-800 font-semibold">
                          Misplaced payment collected ({formatCurrency(pay.amount)})
                        </span>
                      </div>
                    ))}
                    {(job.misplacedReports.unpaid || []).length > 0 && canMisplacedItem && (
                      <button
                        type="button"
                        onClick={() => setMisplacedDrawerOpen(true)}
                        className="mt-1 px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold transition shadow-2xs inline-flex items-center gap-1.5"
                      >
                        <Banknote className="w-3.5 h-3.5" />
                        Collect misplaced payment
                      </button>
                    )}
                  </div>
                )}

                {/* Combined Financial Reconciliation Footer */}
                {!isStorekeeper && canViewFinancials && !isRestrictedRole ? (
                  <div className="p-5 bg-[#FAFAFA] border-t border-[#E4E4E7] space-y-2 text-xs">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pb-3 border-b border-[#E4E4E7]/80">
                      <div className="p-2.5 bg-emerald-50/70 rounded-lg border border-emerald-200">
                        <span className="text-[10px] text-emerald-800 uppercase font-bold block">Services Subtotal</span>
                        <span className="font-mono font-bold text-emerald-950 text-sm mt-0.5 block">
                          {formatCurrency(servicesActualTotal)}
                        </span>
                      </div>
                      <div className="p-2.5 bg-blue-50/70 rounded-lg border border-blue-200">
                        <span className="text-[10px] text-blue-800 uppercase font-bold block">Inventory & Parts Subtotal</span>
                        <span className="font-mono font-bold text-blue-950 text-sm mt-0.5 block">
                          {formatCurrency(inventoryActualTotal)}
                        </span>
                      </div>
                      <div className="p-2.5 bg-zinc-50 rounded-lg border border-zinc-200">
                        <span className="text-[10px] text-zinc-600 uppercase font-bold block">Gross Deliverables Subtotal</span>
                        <span className="font-mono font-bold text-zinc-900 text-sm mt-0.5 block">
                          {formatCurrency(effectiveBillAmount)}
                        </span>
                      </div>
                    </div>

                    {job.discountAmount > 0 && (
                      <div className="flex items-center justify-between text-[#D97706] font-medium pt-1">
                        <span>
                          Approved Mid-Job Discount
                          {job.discountReason && ` (${job.discountReason})`}:
                        </span>
                        <span className="font-mono font-bold">
                          -{formatCurrency(job.discountAmount)}
                        </span>
                      </div>
                    )}
                    <div className="flex items-center justify-between text-sm font-bold text-[#18181B] pt-2 border-t border-[#E4E4E7]">
                      <span>Final Invoiced Amount:</span>
                      <span className="font-mono text-[#0D7A5F] text-base font-black">
                        {formatCurrency(netPayable)}
                      </span>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })();

  return (
    <div className="space-y-6 w-full max-w-[1600px] mx-auto">
      <ConfirmDialog
        open={!!pendingConfirm}
        title={pendingConfirm?.title || ""}
        message={pendingConfirm?.message || ""}
        confirmLabel={pendingConfirm?.confirmLabel || "Confirm"}
        danger={!!pendingConfirm?.danger}
        onCancel={() => setPendingConfirm(null)}
        onConfirm={() => { const a = pendingConfirm?.action; setPendingConfirm(null); void a?.(); }}
      />
      {editJobOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setEditJobOpen(false)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-bold text-[#18181B]">Edit Job — Billing Options</h3>
            {billingLockedByTechCollection && (
              <p className="text-[11px] font-semibold text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5">
                Technician has already collected {formatCurrency(collectedPayment.fieldCollected)} for
                this job — the billing option can no longer be changed.
              </p>
            )}
            <div>
              <label className="block text-xs font-semibold text-[#3F3F46] mb-1">Payment collection</label>
              <select value={editPaymentMode} disabled={billingLockedByTechCollection} onChange={(e) => setEditPaymentMode(e.target.value)} className="w-full border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs bg-white disabled:opacity-60">
                <option value="technician">Technician collects in field</option>
                <option value="office">Office collects</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-[#3F3F46] mb-1">Care-Of party</label>
              <select value={editCareOfId} disabled={billingLockedByTechCollection} onChange={(e) => setEditCareOfId(e.target.value)} className="w-full border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs bg-white disabled:opacity-60">
                <option value="">Direct customer (no Care-Of)</option>
                {job.careOfParty?.id && !careOfOptions.some((c: any) => c.id === job.careOfParty.id) && (
                  <option value={job.careOfParty.id}>{job.careOfParty.companyName || job.careOfParty.personName}</option>
                )}
                {careOfOptions.map((c: any) => (
                  <option key={c.id} value={c.id}>{c.companyName || c.personName}</option>
                ))}
              </select>
            </div>
            {canApproveFoc && (
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-xs font-semibold text-[#3F3F46]">
                  <input
                    type="checkbox"
                    checked={editIsFoc}
                    disabled={focBlockedByCollection || billingLockedByTechCollection}
                    onChange={(e) => setEditIsFoc(e.target.checked)}
                  />
                  FOC (company billed)
                </label>
                {focBlockedByCollection && (
                  <p className="text-[11px] font-semibold text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5">
                    {formatCurrency(collectedPayment.total)} already collected for this job — a job
                    whose payment is collected cannot be marked FOC.
                  </p>
                )}
                {editIsFoc && !job.isFoc && (
                  <input type="text" value={editFocReason} onChange={(e) => setEditFocReason(e.target.value)} placeholder="FOC reason (required)" className="w-full border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs" />
                )}
              </div>
            )}
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
              <button type="button" onClick={() => setEditJobOpen(false)} className="px-3.5 py-1.5 text-xs font-semibold text-[#71717A] hover:bg-[#F4F4F5] rounded-lg">Cancel</button>
              <button type="button" onClick={handleSaveEditJob} disabled={isProcessing || billingLockedByTechCollection} className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:opacity-50 text-white rounded-lg text-xs font-bold">Save changes</button>
            </div>
          </div>
        </div>
      )}
      {/* Enterprise Page Header */}
      <PageHeader
        breadcrumbs={[
          { label: "Jobs", href: "/jobs" },
          { label: job.jobNumber },
        ]}
        title={`Work Order ${job.jobNumber}`}
        subtitle={`${job.customer?.name} • ${formatJobType(job.jobType)}`}
        badge={
          !isStorekeeper ? (
            <div className="flex items-center gap-2">
              {job.isFoc && (
                <span className="inline-flex items-center gap-1 text-[11px] font-bold bg-purple-100 text-purple-900 px-2.5 py-0.5 rounded-full border border-purple-300 shadow-2xs">
                  <Sparkles className="w-3 h-3 text-purple-700" />
                  FOC Order (Company Billed)
                </span>
              )}
              {job.finalizedAt && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-[#F4F4F5] text-[#3F3F46] px-2.5 py-0.5 rounded-full border border-[#E4E4E7]">
                  <Lock className="w-3 h-3 text-[#71717A]" />
                  Locked / Read-Only
                </span>
              )}
              {/* Accountant notebook: completed-family jobs read "Completed"
                  (no pending-verification wording), as in the jobs list. */}
              <StatusBadge
                status={
                  hideAccountantActions && job.status === "CompletedPendingVerification"
                    ? "Completed"
                    : job.status
                }
              />
            </div>
          ) : null
        }
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            {!hideAccountantActions && canViewFinancials && (isJobCompleted || job.invoice) && (canGenerateInvoice || job.invoice) && !isRestrictedRole && (
                  <button
                    type="button"
                    onClick={() => setTaxInvoiceDrawerOpen(true)}
                    className="h-8 px-3 rounded-lg border border-purple-300 bg-purple-50 hover:bg-purple-100 text-xs font-bold text-purple-900 inline-flex items-center gap-1.5 transition shadow-xs"
                  >
                    <Receipt className="w-3.5 h-3.5 text-purple-700" />
                    {job.invoice ? `Tax Invoice (${job.invoice.invoiceNumber})` : "Create Invoice"}
                  </button>
                )}

                {!hideAccountantActions && !isRestrictedRole && (
                  <a
                    href={`/estimates/estimates?create=estimate&jobId=${job.id}`}
                    className="h-8 px-3 rounded-lg border border-[#0D7A5F]/40 bg-emerald-50 hover:bg-emerald-100 text-xs font-bold text-[#0D7A5F] inline-flex items-center gap-1.5 transition shadow-xs"
                  >
                    Create Estimate
                  </a>
                )}
                {!hideAccountantActions && canEditJob && !job.finalizedAt && !["Finalized", "Verified", "Cancelled", "TechnicianReassigned"].includes(job.status) && (
                  <button
                    type="button"
                    onClick={openEditJob}
                    className="h-8 px-3 rounded-lg border border-zinc-300 bg-white hover:bg-zinc-100 text-xs font-bold text-zinc-800 inline-flex items-center gap-1.5 transition shadow-xs"
                  >
                    Edit Job
                  </button>
                )}
                {canCancelJob && !job.finalizedAt && !["Finalized", "Verified", "Cancelled", "Closed", "TechnicianReassigned", "CompletedPendingVerification"].includes(job.status) && (
                  <button
                    type="button"
                    onClick={handleCancelJob}
                    disabled={isProcessing}
                    className="h-8 px-3 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 text-xs font-bold text-rose-900 inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50"
                  >
                    Cancel Job
                  </button>
                )}
                {!hideAccountantActions && (
                <button
                  type="button"
                  onClick={() => setWorkOrderDrawerOpen(true)}
                  className="h-8 px-3 rounded-lg border border-zinc-300 bg-white hover:bg-zinc-100 text-xs font-bold text-zinc-800 inline-flex items-center gap-1.5 transition shadow-xs"
                >
                  <Printer className="w-3.5 h-3.5 text-[#0D7A5F]" />
                  Print Work Order
                </button>
                )}

                {!hideAccountantActions && job.status === "CompletedPendingVerification" && !job.finalizedAt && job.feedbackGate && !job.feedbackGate.satisfied && (
                  <div className="basis-full p-3 rounded-lg border border-amber-300 bg-amber-50 text-xs text-amber-950 space-y-2">
                    <div className="flex items-start gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                      <span>
                        <strong>Finalize is blocked</strong> — customer feedback has not been recorded for this job yet.
                        Record the feedback call, or a manager can override below.
                      </span>
                    </div>
                    {canFeedbackOverride && (
                      <div className="flex items-center gap-2 flex-wrap">
                        <input
                          type="text"
                          value={feedbackOverrideReason}
                          onChange={(e) => setFeedbackOverrideReason(e.target.value)}
                          placeholder="Override reason (required)"
                          className="h-8 px-2 rounded border border-amber-300 bg-white text-xs flex-1 min-w-[200px]"
                        />
                        <button
                          type="button"
                          disabled={isProcessing}
                          onClick={handleOverrideFeedbackGate}
                          className="h-8 px-3 rounded-lg bg-amber-600 hover:bg-amber-700 text-xs font-bold text-white transition disabled:opacity-50"
                        >
                          Override feedback gate
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {job.status === "CompletedPendingVerification" && !job.finalizedAt && job.feedbackGate?.satisfied && job.feedbackGate.via === "override" && job.feedbackGate.override && (
                  <div className="basis-full px-3 py-2 rounded-lg border border-amber-200 bg-amber-50/60 text-[11px] text-amber-900">
                    Feedback gate overridden by {job.feedbackGate.override.by} — {job.feedbackGate.override.reason}
                  </div>
                )}

                {!hideAccountantActions && canFinalize && job.status === "CompletedPendingVerification" && !job.finalizedAt && (
                  <button
                    type="button"
                    onClick={handleFinalizeJob}
                    disabled={isProcessing || (job.feedbackGate ? !job.feedbackGate.satisfied : false)}
                    className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                  >
                    <Lock className="w-3.5 h-3.5 text-white" />
                    Sync & Lock Record
                  </button>
                )}

                {!hideAccountantActions && canVerify && (job.status === "Finalized" || job.status === "CompletedPendingVerification") && (
                  <>
                    <button
                      type="button"
                      onClick={() => setShowVerifyModal(true)}
                      className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                    >
                      <CheckCircle className="w-3.5 h-3.5" />
                      Auditor Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSendBackNote("");
                        setDisapproveTarget("InProgress");
                        setShowSendBackModal(true);
                      }}
                      className="h-8 px-3.5 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 text-xs font-semibold text-rose-950 inline-flex items-center gap-1.5 transition shadow-xs"
                    >
                      <Undo2 className="w-3.5 h-3.5" />
                      Auditor Disapprove
                    </button>
                  </>
                )}

                {job.status === "Verified" && (
                  <span className="inline-flex items-center gap-1 px-3 py-1 bg-emerald-50 text-emerald-800 border border-emerald-200 text-xs font-semibold rounded-lg">
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    Audited & Verified
                  </span>
                )}
          </div>
        }
      />



      {/* Notifications */}
      {successMsg && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium rounded-lg flex items-center justify-between">
          <span className="flex items-center gap-2">
            <CheckCircle className="w-4 h-4 text-emerald-600 shrink-0" />
            {successMsg}
          </span>
          <button
            onClick={() => setSuccessMsg("")}
            className="text-emerald-700 hover:text-emerald-900 font-bold"
            aria-label="Dismiss notification"
          >
            ✕
          </button>
        </div>
      )}

      {/* Disputed Alert Banner */}
      {!isStorekeeper && job.qualityFlag === "disputed" && (
        <div className="p-4 bg-rose-50 border border-rose-200 rounded-lg flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
          <div>
            <p className="text-xs font-bold text-rose-950">
              Disputed Quality Flag Registered
            </p>
            <p className="text-xs text-rose-800 mt-0.5">
              The customer expressed dissatisfaction during the outbound call center check. Review remarks in the Call Center queue. All accounting journal postings remain immutable.
            </p>
          </div>
        </div>
      )}

      {/* Read-Only Lock Banner */}
      {!isStorekeeper && job.finalizedAt && (
        <div className="p-3 bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg flex items-center gap-2.5 text-xs text-[#52525B]">
          <Lock className="w-4 h-4 text-[#71717A] shrink-0" />
          <span>
            This job was finalized on <strong>{formatDateTime(job.finalizedAt)}</strong>. Financial entries are locked into read-only mode in accordance with GAAP posting compliance.
          </span>
        </div>
      )}

      {/* Module 10: unreturned inventory blocks hisaab */}
      {canViewFinancials && !isRestrictedRole && stockBlocked && (
        <div className="p-4 bg-rose-50 border border-rose-300 rounded-lg flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="text-xs font-bold text-rose-950">Hisaab blocked — inventory not returned</p>
            <p className="text-xs text-rose-800">
              Outstanding:{" "}
              {(stockClearance.outstanding || [])
                .map((o: any) => `${o.description} (${o.qty})`)
                .join(", ")}
              . Return the stock to the warehouse, or report it misplaced and collect the
              misplaced payment, before hisaab / cash handover / expense clearance.
            </p>
            {(stockClearance.misplacedUnpaid || []).length > 0 && (
              <p className="text-xs text-rose-800">
                Misplaced payment pending:{" "}
                {stockClearance.misplacedUnpaid.map((u: any) => `${u.qty}x ${u.item}`).join(", ")}.
              </p>
            )}
            {canMisplacedItem && (
              <button
                type="button"
                onClick={() => setMisplacedDrawerOpen(true)}
                className="mt-1 px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold transition shadow-2xs inline-flex items-center gap-1.5"
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                Report Misplaced Item
              </button>
            )}
          </div>
        </div>
      )}

      {/* Module 10 services placement: for the accountant, Services &
          Inventory deliverables come first, directly under the header —
          customer/technician details follow. Other roles keep the
          original order (deliverables in the full-width sections below). */}
      {isAccountantExact && deliverablesSection}

      {/* TWO-COLUMN ENTERPRISE LAYOUT */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* LEFT COLUMN: Customer, Line Items, Financials */}
        <div className="lg:col-span-2 space-y-6">
          {/* Customer & Site Details Card */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <User className="w-4 h-4 text-[#0D7A5F]" />
                <h2 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                  Customer & Site Details
                </h2>
              </div>
              <a
                href={`https://maps.google.com/?q=${job.customer?.lat || 25.2048},${job.customer?.lng || 55.2708}`}
                target="_blank"
                rel="noreferrer"
                className="text-xs font-semibold text-[#0D7A5F] hover:underline flex items-center gap-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#0D7A5F] rounded"
              >
                <MapPin className="w-3.5 h-3.5" />
                Navigate GPS
              </a>
            </div>

            <div className="p-5 grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
              <div>
                <p className="text-[#71717A] text-[11px] uppercase font-semibold">Customer Name</p>
                <p className="text-sm font-bold text-[#18181B] mt-0.5">{job.customer?.name}</p>
                <p className="text-[#52525B] mt-1 flex items-center gap-1.5 font-mono">
                  <Phone className="w-3 h-3 text-[#71717A]" />
                  {job.customer?.phone}
                </p>
              </div>

              <div>
                <p className="text-[#71717A] text-[11px] uppercase font-semibold">Service Site Address</p>
                <p className="text-[#27272A] font-medium mt-0.5 leading-relaxed">{job.customer?.addressText}</p>
              </div>

              {job.isFoc && (
                <div className="sm:col-span-2 p-3 bg-purple-50/80 border border-purple-200 rounded-lg flex items-start gap-2.5">
                  <div className="w-7 h-7 rounded-md bg-purple-100 text-purple-700 flex items-center justify-center font-bold text-xs shrink-0 border border-purple-200">
                    FOC
                  </div>
                  <div>
                    <span className="font-bold text-xs text-purple-950 block">
                      Free of Charge (FOC) Work Order
                    </span>
                    <span className="text-[11px] text-purple-800 leading-relaxed block mt-0.5">
                      Customer pays <strong>PKR 0</strong> at completion. Services and parts are billed directly to <strong>{job.careOfParty?.companyName || "the principal company"}</strong> and settled in Accounts.
                    </span>
                  </div>
                </div>
              )}

              {!isStorekeeper && job.careOfParty && (
                <div className="sm:col-span-2 p-3 bg-emerald-50/60 border border-emerald-200/60 rounded-lg">
                  <div className="flex items-center gap-1.5 text-emerald-950 font-bold text-xs">
                    <Building className="w-3.5 h-3.5 text-emerald-700" />
                    Subcontracted Care-Of Party
                  </div>
                  <p className="text-xs text-[#27272A] mt-1">
                    Company: <span className="font-semibold">{job.careOfParty.companyName}</span>
                    {job.careOfParty.personName && ` (Contact: ${job.careOfParty.personName})`}
                  </p>
                  {job.manualJobNumber && (
                    <p className="text-[11px] text-[#71717A] font-mono mt-0.5">
                      External Manual Reference #: {job.manualJobNumber}
                    </p>
                  )}
                </div>
              )}

              {(job.remarks || isAccountantExact) && (
                <div className="sm:col-span-2 pt-2">
                  <JobRemarksCard
                    remarks={job.remarks}
                    showCustomerPayment={canViewFinancials && !isRestrictedRole}
                    showUnusedStockReason={!isRestrictedRole}
                    showFieldExecution={!isStorekeeper}
                    showPhotosCard={!isStorekeeper}
                    showWhenEmpty={isAccountantExact}
                    meta={
                      isAccountantExact
                        ? [
                            { label: "Technician", value: job.assignedTechnician?.name },
                            { label: "Created", value: job.createdAt ? formatDateTime(job.createdAt) : null },
                            {
                              label: "Completed",
                              value: (() => {
                                const done = (job.statusHistory || []).find(
                                  (h: any) => h.toStatus === "CompletedPendingVerification"
                                );
                                return done?.changedAt ? formatDateTime(done.changedAt) : null;
                              })(),
                            },
                            { label: "Finalized", value: job.finalizedAt ? formatDateTime(job.finalizedAt) : null },
                            { label: "Verified", value: job.verifiedAt ? formatDateTime(job.verifiedAt) : null },
                          ]
                        : undefined
                    }
                  />
                </div>
              )}
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: Assigned Tech, Warehouse Inventory & Lifecycle Stepper */}
        <div className="space-y-6">
          {/* Assigned Technician Card */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 space-y-3">
            <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider pb-2 border-b border-[#E4E4E7] flex items-center justify-between">
              <span>Assigned Technician</span>
              <Briefcase className="w-3.5 h-3.5 text-[#71717A]" />
            </h3>
            {job.assignedTechnician ? (
              <div className="space-y-3">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-full bg-emerald-50 border border-emerald-200 flex items-center justify-center text-xs font-bold text-emerald-800 shrink-0">
                    {job.assignedTechnician.name
                      .split(" ")
                      .map((n: string) => n[0])
                      .join("")
                      .slice(0, 2)}
                  </div>
                  <div>
                    <div className="flex items-center gap-1.5">
                      <p className="text-xs font-bold text-[#18181B]">{job.assignedTechnician.name}</p>
                      <span className="text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200 px-1.5 py-0.2 rounded-full inline-flex items-center gap-0.5">
                        ★ Lead Tech
                      </span>
                    </div>
                    <p className="text-[11px] text-[#71717A] font-mono">{job.assignedTechnician.phone}</p>
                  </div>
                </div>

                {job.assignments && job.assignments.length > 1 && (
                  <div className="pt-2 border-t border-[#F4F4F5] space-y-1.5">
                    <p className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider">
                      Crew Members ({job.assignments.length})
                    </p>
                    <div className="space-y-1">
                      {job.assignments.map((asgn: any) => {
                        const isLead = asgn.role === "primary" || asgn.technicianId === job.assignedTechnicianId;
                        return (
                          <div key={asgn.id} className="flex items-center justify-between text-xs py-0.5">
                            <span className="font-medium text-[#18181B] flex items-center gap-1">
                              {asgn.technician?.name || "Technician"}
                              {isLead ? (
                                <span className="text-[9px] font-bold bg-amber-50 text-amber-800 border border-amber-200 px-1 rounded">
                                  ★ Lead
                                </span>
                              ) : (
                                <span className="text-[9px] text-[#71717A] bg-[#F4F4F5] px-1 rounded">
                                  Crew
                                </span>
                              )}
                            </span>
                            <span className="text-[10px] text-[#71717A] font-mono">{asgn.technician?.phone}</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {canReassignTech && canChangeTechnician(job) && (
                  <button
                    type="button"
                    onClick={() => setShowReassignDrawer(true)}
                    className="w-full py-1.5 px-3 rounded-lg border border-[#EDEDED] hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] transition flex items-center justify-center gap-1 shadow-2xs"
                  >
                    Change Technician
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-2.5">
                <p className="text-xs text-[#A1A1AA] italic">No technician assigned to this work order.</p>
                {canReassignTech && canChangeTechnician(job) && (
                  <button
                    type="button"
                    onClick={() => setShowReassignDrawer(true)}
                    className="w-full py-2 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold transition flex items-center justify-center gap-1.5 shadow-xs"
                  >
                    + Assign Technician
                  </button>
                )}
              </div>
            )}
          </div>



          {/* Lifecycle State Machine Vertical Stepper (Hidden for Storekeeper) */}
          {!isStorekeeper && (
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 space-y-4">
              <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider pb-2 border-b border-[#E4E4E7] flex items-center justify-between">
                <span>Lifecycle State Machine</span>
                <Clock className="w-3.5 h-3.5 text-[#71717A]" />
              </h3>

              <TimelineStepper steps={timelineSteps} />
            </div>
          )}
        </div>
      </div>

      {/* FULL-WIDTH VIEWPORT SECTIONS: Warehouse Material Issuance, Reconciliation, Deliverables & Settlements */}
      <div className="space-y-6">
        {/* Central Warehouse Material & Inventory Issuance Card (Full Viewport Width for Storekeeper) */}
        {isStorekeeper && (
          <div className="bg-white rounded-xl border border-amber-200 shadow-xs p-5 sm:p-6 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-amber-100 flex-wrap gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-amber-50 text-amber-700 border border-amber-200 flex items-center justify-center shrink-0">
                  <Package className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                    Warehouse Inventory & Material Issuance
                  </h3>
                  <p className="text-[11px] text-[#71717A]">
                    Central store material dispatches, technician parts requests & returns
                  </p>
                </div>
              </div>
              {canIssueStockForJob && (
                <button
                  type="button"
                  onClick={() => openIssueInventoryModal()}
                  className="px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs inline-flex items-center gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>+ Issue Warehouse Stock</span>
                </button>
              )}
            </div>

            {/* Material Requests Table / List */}
            <div className="space-y-2">
              <p className="text-[11px] font-bold text-[#71717A] uppercase">
                Technician Material Requests ({job.inventoryRequests?.length || 0})
              </p>
              {!job.inventoryRequests || job.inventoryRequests.length === 0 ? (
                <div className="py-6 text-center bg-[#FAFAFA] rounded-lg border border-[#E4E4E7] space-y-2">
                  <p className="text-xs text-[#A1A1AA]">
                    No material requests logged for this work order.
                  </p>
                  {canIssueStockForJob && (
                    <button
                      type="button"
                      onClick={() => openIssueInventoryModal()}
                      className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-bold transition shadow-xs inline-flex items-center gap-1"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Issue Stock Directly
                    </button>
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  {job.inventoryRequests.map((req: any) => {
                    const reqQty = Number(req.qtyRequested || 0);
                    const issuedQty = Number(req.qtyIssued || 0);
                    const pendingQty = Math.max(0, reqQty - issuedQty);
                    const isFullyIssued =
                      req.status === "issued" || (reqQty > 0 && issuedQty >= reqQty);
                    const isPartial = !isFullyIssued && issuedQty > 0;

                    return (
                      <div
                        key={req.id}
                        className="p-3.5 bg-[#FAFAFA] hover:bg-amber-50/20 rounded-lg border border-[#E4E4E7] text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition shadow-2xs"
                      >
                        <div className="space-y-1">
                          <p className="font-bold text-[#18181B] text-sm">{req.item}</p>
                          <div className="flex items-center gap-3 text-xs text-[#71717A] flex-wrap">
                            <span>
                              Req Qty: <strong className="font-mono text-[#18181B]">{reqQty}</strong>
                            </span>
                            <span>•</span>
                            <span className={issuedQty > 0 ? "text-emerald-700 font-semibold" : ""}>
                              Issued: <strong className="font-mono">{issuedQty}</strong>
                            </span>
                            <span>•</span>
                            <span className={pendingQty > 0 ? "text-amber-800 font-semibold" : ""}>
                              Pending / Left: <strong className="font-mono">{pendingQty}</strong>
                            </span>
                            <span>•</span>
                            <span>{formatDateTime(req.createdAt)}</span>
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <StatusBadge
                            status={
                              isFullyIssued
                                ? "issued"
                                : isPartial
                                ? "partially_issued"
                                : "pending"
                            }
                          />
                          {!isFullyIssued && req.status !== "rejected" && canIssueStockForJob && (
                            <button
                              type="button"
                              onClick={() => openIssueInventoryModal(req)}
                              className="px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold rounded-lg shadow-2xs transition inline-flex items-center gap-1.5"
                            >
                              <Package className="w-3.5 h-3.5" />
                              <span>{isPartial ? "Issue Remaining Stock" : "Fulfill & Issue"}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Stock Returns from Technician */}
            {job.stockReturns && job.stockReturns.length > 0 && (
              <div className="pt-3 border-t border-[#E4E4E7] space-y-2">
                <p className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider">
                  Unused Parts Returned to Warehouse ({job.stockReturns.length})
                </p>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  {job.stockReturns.map((ret: any) => (
                    <div
                      key={ret.id}
                      className="p-3 bg-emerald-50/50 border border-emerald-200 rounded-lg text-xs flex items-center justify-between gap-2"
                    >
                      <div>
                        <span className="font-bold text-emerald-950 text-sm block">{ret.item}</span>
                        <span className="text-xs text-emerald-800 font-mono">
                          Qty Returned: <strong className="font-bold">{ret.qtyReturned}</strong>
                        </span>
                      </div>
                      <span className="text-[10px] font-medium text-emerald-800 bg-emerald-100/80 border border-emerald-200 px-2 py-0.5 rounded-full whitespace-nowrap">
                        {ret.acknowledgedAt ? `✓ Acknowledged` : "Awaiting Storekeeper Sign-off"}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}


        {/* Accountant end-to-end job: Services & Inventory (with Add
            Service in the Services header) already rendered above for the
            accountant; other roles keep it here. */}
          {!isAccountantExact && deliverablesSection}


          {canViewFinancials && !isRestrictedRole && (
            <JobBillingDiscountPanel job={job} onChanged={fetchJob} />
          )}

          {/* Rate change requests (technician-proposed line rates) */}
          {canViewFinancials && !isRestrictedRole && (job.rateChangeRequests || []).length > 0 && (
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
              <div className="px-5 py-2.5 bg-zinc-50 border-b border-[#E4E4E7] flex items-center gap-2">
                <Percent className="w-4 h-4 text-[#0D7A5F]" />
                <h3 className="text-sm font-bold text-[#18181B]">Rate change requests</h3>
              </div>
              <div className="divide-y divide-zinc-100 text-xs">
                {(job.rateChangeRequests || []).map((r: any) => (
                  <div key={r.id} className="px-5 py-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="font-semibold text-[#18181B]">
                        {r.itemDescription}{" "}
                        <span className="text-zinc-500 font-normal">
                          {formatCurrency(r.currentRate)} → {formatCurrency(r.proposedRate)}
                        </span>
                      </div>
                      {r.note && <div className="text-zinc-600">{r.note}</div>}
                      <div className="text-zinc-500">
                        Requested by {r.requestedByName}, {formatDateTime(r.createdAt)}
                      </div>
                      {r.status !== "pending" && (
                        <div className="text-zinc-500">
                          {r.status} by {r.decidedBy || "—"}
                          {r.decidedAt ? `, ${formatDateTime(r.decidedAt)}` : ""}
                          {r.decisionNote ? ` — ${r.decisionNote}` : ""}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                          r.status === "approved"
                            ? "bg-emerald-100 text-emerald-800"
                            : r.status === "rejected"
                              ? "bg-red-100 text-red-800"
                              : "bg-amber-100 text-amber-900"
                        }`}
                      >
                        {r.status}
                      </span>
                      {r.status === "pending" && canApproveRateChange && (
                        <>
                          <input
                            type="text"
                            value={rateDecisionNotes[r.id] ?? ""}
                            onChange={(e) =>
                              setRateDecisionNotes({ ...rateDecisionNotes, [r.id]: e.target.value })
                            }
                            placeholder="Decision note (optional)"
                            className="h-7 w-44 px-2 rounded border border-zinc-300 text-xs"
                          />
                          <button
                            type="button"
                            disabled={isProcessing}
                            onClick={() => handleDecideRateRequest(r, true)}
                            className="h-7 px-2 rounded bg-emerald-600 text-white font-bold inline-flex items-center gap-1 disabled:opacity-50"
                          >
                            <Check className="w-3 h-3" /> Approve
                          </button>
                          <button
                            type="button"
                            disabled={isProcessing}
                            onClick={() => handleDecideRateRequest(r, false)}
                            className="h-7 px-2 rounded bg-red-600 text-white font-bold inline-flex items-center gap-1 disabled:opacity-50"
                          >
                            <X className="w-3 h-3" /> Reject
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Expense claims on this job (late adjustments + voided).
              Commission claims render in their OWN card — never inside
              Expense Claims (client feedback 2026-12-02). */}
          {canViewFinancials && !isRestrictedRole && (job.expenseClaims || []).length > 0 && (
            <>
              {[
                {
                  key: "expenses",
                  title: "Expense Claims",
                  claims: (job.expenseClaims || []).filter(
                    (c: any) => !(c.category === "Commission" || c.source === "auto_commission")
                  ),
                },
                {
                  key: "commission",
                  title: "Commission",
                  claims: (job.expenseClaims || []).filter(
                    (c: any) => c.category === "Commission" || c.source === "auto_commission"
                  ),
                },
              ]
                .filter((group) => group.claims.length > 0)
                .map((group) => (
            <div key={group.key} className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
              <div className="px-5 py-2.5 bg-zinc-50 border-b border-[#E4E4E7] flex items-center gap-2">
                <Receipt className="w-4 h-4 text-[#0D7A5F]" />
                <h3 className="text-sm font-bold text-[#18181B]">
                  {group.title} ({group.claims.length})
                </h3>
              </div>
              <div className="divide-y divide-zinc-100 text-xs">
                {group.claims.map((claim: any) => {
                  const isVoided = claim.status === "voided";
                  const awaitingLateApproval =
                    claim.lateAdjustment && !claim.approvedAt && claim.status === "pending";
                  return (
                    <div
                      key={claim.id}
                      className={`px-5 py-3 flex flex-wrap items-center justify-between gap-2 ${
                        isVoided ? "opacity-50" : ""
                      }`}
                    >
                      <div className="space-y-0.5">
                        <div className="font-semibold text-[#18181B]">
                          {claim.category ? `${claim.category} · ` : ""}
                          {claim.note}{" "}
                          <span className="font-mono font-bold text-amber-900">
                            {formatCurrency(claim.amount)}
                          </span>
                          {claim.lateAdjustment && (
                            <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-purple-100 text-purple-800 border border-purple-200">
                              Late adjustment
                            </span>
                          )}
                        </div>
                        <div className="text-zinc-500">{formatDateTime(claim.createdAt)}</div>
                        {isVoided && (
                          <div className="text-zinc-600 font-semibold">Voided — {claim.voidReason || "no reason recorded"}</div>
                        )}
                        {!isVoided && awaitingLateApproval && (
                          <div className="text-amber-800 font-semibold">Awaiting manager approval</div>
                        )}
                        {!isVoided && claim.lateAdjustment && claim.approvedAt && (
                          <div className="text-zinc-500">Approved by {claim.approvedBy}</div>
                        )}
                        {!isVoided && claim.status === "partially_paid" && (
                          <div className="text-blue-700 font-semibold">
                            Paid {formatCurrency(claim.paidAmount || 0)} · Remaining{" "}
                            {formatCurrency(Math.max(0, claim.amount - (claim.paidAmount || 0)))}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                            claim.status === "paid"
                              ? "bg-emerald-100 text-emerald-800"
                              : isVoided
                                ? "bg-zinc-200 text-zinc-700"
                                : claim.status === "partially_paid"
                                  ? "bg-blue-100 text-blue-800"
                                  : "bg-amber-100 text-amber-900"
                          }`}
                        >
                          {claim.status === "partially_paid" ? "Partially Paid" : claim.status}
                        </span>
                        {awaitingLateApproval && canApproveLateClaim && (
                          <button
                            type="button"
                            disabled={isProcessing}
                            onClick={() => handleApproveLateClaim(claim)}
                            className="h-7 px-2 rounded bg-[#0D7A5F] text-white font-bold inline-flex items-center gap-1 disabled:opacity-50"
                          >
                            <Check className="w-3 h-3" /> Approve late claim
                          </button>
                        )}
                        {claim.status === "pending" && job.status === "Cancelled" && canVoidExpenseClaim && (
                          <button
                            type="button"
                            disabled={isProcessing}
                            onClick={() => handleVoidExpenseClaim(claim)}
                            className="h-7 px-2 rounded bg-zinc-700 text-white font-bold inline-flex items-center gap-1 disabled:opacity-50"
                          >
                            <X className="w-3 h-3" /> Void claim
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
                ))}
            </>
          )}

          {/* Field Settlements & Customer Collections (Hidden if Office Collection, FOC, lacks permission, or restricted role) */}
          {(canViewFinancials || canCollectPayment) && !isRestrictedRole && !job.isFoc && job.paymentCollectionMode !== "office" && (
            <div className="space-y-6">
              {/* 3. SECTION: FIELD SETTLEMENT & CUSTOMER COLLECTIONS */}
              {(() => {
                const activeSettlements = (job.hisaabSettlements || []).filter((s: any) => s.status !== "superseded");
                const totalSettled = activeSettlements.reduce((sum: number, s: any) => sum + (Number(s.amountCollected) || 0), 0);

                return (
                  <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
                    <div className="px-5 py-2.5 bg-emerald-50/50 border-b border-emerald-100/80 flex items-center justify-between flex-wrap gap-2">
                      <div className="flex items-center gap-2">
                        <Receipt className="w-4 h-4 text-[#0D7A5F]" />
                        <span className="text-xs font-bold text-emerald-950 uppercase tracking-wider">
                          3. Field Settlement & Customer Collections ({activeSettlements.length})
                        </span>
                        <span className="text-[10px] text-emerald-700 hidden sm:inline">
                          • Customer cash handovers, digital payments & safe verification
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        {totalSettled > 0 && (
                          <span className="text-xs font-mono font-bold text-emerald-900 bg-emerald-100/70 border border-emerald-200 px-2 py-0.5 rounded">
                            Collected: {formatCurrency(totalSettled)}
                          </span>
                        )}
                        {canCollectPayment && (
                          <button
                            type="button"
                            disabled={stockBlocked}
                            title={stockBlocked ? "Hisaab is blocked: inventory not returned (see banner above)" : undefined}
                            onClick={() => {
                              setSelectedSettlementForHandover(null);
                              setReceiveCashDrawerOpen(true);
                            }}
                            className="px-2.5 py-1 text-xs font-bold text-[#0D7A5F] bg-emerald-50 hover:bg-emerald-100 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg border border-emerald-200 transition flex items-center gap-1 shadow-2xs"
                          >
                            <Plus className="w-3 h-3" />
                            <span>Receive Cash</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {stockBlocked && (
                      <div className="px-5 py-2.5 bg-rose-50 border-b border-rose-200 text-xs text-rose-900">
                        <strong>Hisaab blocked:</strong> inventory not returned —{" "}
                        {(stockClearance.outstanding || [])
                          .map((o: any) => `${o.description} (${o.qty})`)
                          .join(", ")}
                        . Cash handover opens once the stock is returned or the misplaced payment
                        is collected.
                        {canMisplacedItem && (
                          <button
                            type="button"
                            onClick={() => setMisplacedDrawerOpen(true)}
                            className="ml-2 px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-[11px] font-bold transition shadow-2xs inline-flex items-center gap-1"
                          >
                            <AlertTriangle className="w-3 h-3" />
                            Report Misplaced Item
                          </button>
                        )}
                      </div>
                    )}
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F9FAFB]">
                            <th className="py-2.5 px-4">Date & Time</th>
                            <th className="py-2.5 px-4">Settled By</th>
                            <th className="py-2.5 px-4 text-right">Expected Amount</th>
                            <th className="py-2.5 px-4 text-right">Collected Amount</th>
                            <th className="py-2.5 px-4">Accounts Handover & Safe Status</th>
                            <th className="py-2.5 px-4 text-right">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E4E4E7]">
                          {activeSettlements.length > 0 ? (
                            activeSettlements.map((s: any) => {
                              const isFieldReported = s.status === "field_reported";
                              const hasHandover =
                                s.amountReceivedByAccountant !== null &&
                                s.amountReceivedByAccountant !== undefined;
                              const isFullyHandedOver =
                                hasHandover &&
                                Number(s.amountReceivedByAccountant) >= Number(s.amountCollected);
                              const pendingHandoverAmount = Math.max(
                                0,
                                Number(s.amountCollected) - (Number(s.amountReceivedByAccountant) || 0)
                              );

                              return (
                                <tr key={s.id} className="hover:bg-[#FAFAFA] transition">
                                  <td className="py-3 px-4 whitespace-nowrap">
                                    <div className="font-mono text-xs text-[#18181B]">
                                      {formatDateTime(s.settledAt)}
                                    </div>
                                    {isFieldReported && (
                                      <span className="inline-block mt-0.5 px-2 py-0.5 rounded-full text-[9px] font-bold bg-amber-100 text-amber-900 border border-amber-200">
                                        Field-reported (Pending GL)
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-3 px-4 text-[#52525B]">
                                    {s.settledBy || "Technician"}
                                  </td>
                                  <td className="py-3 px-4 text-right font-mono text-[#52525B]">
                                    <div>{formatCurrency(s.amountExpected)}</div>
                                    {s.balanceDue ? (
                                      <div className="text-[10px] text-[#A1A1AA]">
                                        Bal Due: {formatCurrency(s.balanceDue)}
                                      </div>
                                    ) : null}
                                  </td>
                                  <td className="py-3 px-4 text-right font-mono font-bold text-emerald-800 text-sm whitespace-nowrap">
                                    {formatCurrency(s.amountCollected)}
                                  </td>
                                  <td className="py-3 px-4">
                                    {hasHandover ? (
                                      <div className="space-y-1">
                                        <div className="flex items-center gap-1.5 flex-wrap">
                                          {isFullyHandedOver ? (
                                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                                              <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                                              Fully Handed Over ({formatCurrency(s.amountReceivedByAccountant)})
                                            </span>
                                          ) : (
                                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                                              <AlertTriangle className="w-3 h-3 text-amber-600" />
                                              Partial ({formatCurrency(s.amountReceivedByAccountant)}) • {formatCurrency(pendingHandoverAmount)} with Tech
                                            </span>
                                          )}
                                        </div>
                                        <div className="text-[11px] text-[#71717A]">
                                          Received by <strong>{s.accountantReceivedBy || "Accounts"}</strong>
                                          {s.accountantReceivedAt && ` on ${formatDateTime(s.accountantReceivedAt)}`}
                                          {s.accountantDepositAccount && (
                                            <span className="font-mono ml-1.5">• Safe: {s.accountantDepositAccount}</span>
                                          )}
                                          {s.accountantNotes && (
                                            <span className="italic block text-[10px] text-[#71717A] mt-0.5">
                                              &ldquo;{s.accountantNotes}&rdquo;
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                    ) : (
                                      <div className="flex items-center gap-1.5">
                                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-200">
                                          <Clock className="w-3 h-3 text-amber-600" />
                                          Pending Handover to Safe ({formatCurrency(s.amountCollected)} with Tech)
                                        </span>
                                      </div>
                                    )}
                                  </td>
                                  <td className="py-3 px-4 text-right whitespace-nowrap">
                                    {canCollectPayment && (
                                      hasHandover ? (
                                        <button
                                          type="button"
                                          disabled={stockBlocked}
                                          title={stockBlocked ? "Hisaab is blocked: inventory not returned" : undefined}
                                          onClick={() => {
                                            setSelectedSettlementForHandover(s);
                                            setReceiveCashDrawerOpen(true);
                                          }}
                                          className="text-[11px] font-semibold text-[#0D7A5F] hover:underline disabled:opacity-40 disabled:cursor-not-allowed"
                                        >
                                          Update Received →
                                        </button>
                                      ) : (
                                        <button
                                          type="button"
                                          disabled={stockBlocked}
                                          title={stockBlocked ? "Hisaab is blocked: inventory not returned" : undefined}
                                          onClick={() => {
                                            setSelectedSettlementForHandover(s);
                                            setReceiveCashDrawerOpen(true);
                                          }}
                                          className="px-2.5 py-1 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-lg text-xs font-bold transition shadow-xs inline-flex items-center gap-1"
                                        >
                                          <Banknote className="w-3 h-3" />
                                          <span>Receive from Tech</span>
                                        </button>
                                      )
                                    )}
                                  </td>
                                </tr>
                              );
                            })
                          ) : (
                            <tr>
                              <td
                                colSpan={6}
                                className="py-8 text-center text-[#71717A] text-xs bg-white space-y-2"
                              >
                                <p className="italic">No customer cash settlement recorded yet.</p>
                                {canCollectPayment && (
                                  <button
                                    type="button"
                                    disabled={stockBlocked}
                                    title={stockBlocked ? "Hisaab is blocked: inventory not returned" : undefined}
                                    onClick={() => {
                                      setSelectedSettlementForHandover(null);
                                      setReceiveCashDrawerOpen(true);
                                    }}
                                    className="text-xs font-semibold text-[#0D7A5F] hover:underline disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1"
                                  >
                                    <Plus className="w-3.5 h-3.5" />
                                    <span>Record Cash Received from Technician</span>
                                  </button>
                                )}
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              })()}

            </div>
          )}

        {/* FIELD COMPLETION PHOTOS SECTION */}
        {(() => {
          let photos: string[] = [];
          try {
            const raw = job.completionPhotos;
            if (typeof raw === "string" && raw.trim()) {
              const parsed = JSON.parse(raw);
              if (Array.isArray(parsed)) photos = parsed.filter((p: unknown) => typeof p === "string");
            }
          } catch {
            photos = [];
          }
          if (photos.length === 0 || isStorekeeper) return null;
          return (
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 space-y-3">
              <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
                <div className="flex items-center gap-2">
                  <Camera className="w-4 h-4 text-[#0D7A5F]" />
                  <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                    Completion Photos ({photos.length})
                  </h3>
                </div>
                {photos.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      photos.forEach((src, idx) => {
                        setTimeout(() => {
                          downloadImageFile(src, `job-${job.jobNumber}-photo-${idx + 1}.png`);
                        }, idx * 250);
                      });
                    }}
                    className="text-xs font-semibold text-[#0D7A5F] hover:text-[#0A624C] hover:underline inline-flex items-center gap-1 transition"
                    title="Download all completion photos"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download All ({photos.length})</span>
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-3 pt-1">
                {photos.map((src, i) => (
                  <div
                    key={i}
                    className="group relative w-24 h-24 sm:w-28 sm:h-28 rounded-xl overflow-hidden border-2 border-[#E4E4E7] hover:border-[#0D7A5F] bg-zinc-100 shadow-xs hover:shadow-md transition cursor-pointer"
                    onClick={() => {
                      setLightboxImages(photos);
                      setLightboxIndex(i);
                      setLightboxOpen(true);
                    }}
                    title={`Click to view Photo ${i + 1}`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={src}
                      alt={`Job completion ${i + 1}`}
                      className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
                    />

                    {/* Hover Action Overlay */}
                    <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-2 p-1">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setLightboxImages(photos);
                          setLightboxIndex(i);
                          setLightboxOpen(true);
                        }}
                        className="p-1.5 rounded-lg bg-white/90 hover:bg-white text-zinc-900 shadow-md transition"
                        title="Open full image viewer"
                      >
                        <Eye className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          downloadImageFile(src, `job-${job.jobNumber}-photo-${i + 1}.png`);
                        }}
                        className="p-1.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white shadow-md transition"
                        title="Download photo"
                      >
                        <Download className="w-4 h-4" />
                      </button>
                    </div>

                    {/* Index Badge */}
                    <div className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded bg-black/60 text-[9px] font-mono font-bold text-white group-hover:opacity-0 transition-opacity">
                      #{i + 1}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}
      </div>

      {/* MID-JOB DISCOUNT DRAWER */}
      <DiscountDrawer
        isOpen={showDiscountDrawer}
        onClose={() => setShowDiscountDrawer(false)}
        jobId={job.id}
        jobNumber={job.jobNumber}
        onDiscountApplied={() => {
          setSuccessMsg("Discount applied successfully to job ledger.");
          notify.success("Discount applied successfully to job ledger.");
          fetchJob();
        }}
      />

      {/* REASSIGN / ASSIGN TECHNICIAN DRAWER */}
      <ReassignTechDrawer
        isOpen={showReassignDrawer && canChangeTechnician(job)}
        onClose={() => setShowReassignDrawer(false)}
        job={job}
        technicians={technicians}
        onAssigned={(successor?: any) => {
          if (successor?.id && successor.id !== job?.id) {
            setSuccessMsg(`Work Order #${job?.jobNumber} ended & reassigned to Work Order #${successor.jobNumber || "new job"}. Loading new job...`);
            notify.success(`Work Order #${job?.jobNumber} ended & reassigned to Work Order #${successor.jobNumber || "new job"}. Loading new job...`);
            setTimeout(() => {
              router.push(`/jobs/${successor.id}`);
            }, 600);
          } else {
            setSuccessMsg("Technician assigned and dispatch alert sent successfully!");
            notify.success("Technician assigned and dispatch alert sent successfully!");
            fetchJob();
          }
        }}
      />

      {/* ADMIN CHECKLIST VERIFICATION MODAL */}
      {showVerifyModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
          aria-labelledby="verify-modal-title"
          onKeyDown={(e) => {
            if (e.key === "Escape") setShowVerifyModal(false);
          }}
        >
          <div className="bg-white rounded-xl max-w-md w-full p-6 space-y-4 shadow-xl border border-[#E4E4E7]">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <h3 id="verify-modal-title" className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                <FileCheck className="w-4 h-4 text-[#0D7A5F]" />
                Auditor Verification Checklist
              </h3>
              <button
                type="button"
                onClick={() => setShowVerifyModal(false)}
                className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md hover:bg-[#F4F4F5] transition"
                aria-label="Close dialog"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-[#52525B]">
              All 3 conditions must be physically verified before final audit sign-off. Feedback (customer + technician calls) already happened after complete. Call-center feedback (customer + technician) already ran after complete; this step is auditor sign-off.
            </p>

            <div className="space-y-3 bg-[#FAFAFA] p-4 rounded-lg border border-[#E4E4E7]">
              <label className="flex items-start gap-3 cursor-pointer text-xs font-semibold text-[#18181B]">
                <input
                  type="checkbox"
                  checked={verifyChecklist.workConfirmed}
                  onChange={(e) =>
                    setVerifyChecklist({
                      ...verifyChecklist,
                      workConfirmed: e.target.checked,
                    })
                  }
                  className="w-4 h-4 mt-0.5 rounded border-[#D4D4D8] text-[#0D7A5F] focus:ring-[#0D7A5F] accent-[#0D7A5F]"
                />
                <span>1. Work Confirmed Physically & Photos Inspected</span>
              </label>

              <label className="flex items-start gap-3 cursor-pointer text-xs font-semibold text-[#18181B]">
                <input
                  type="checkbox"
                  checked={verifyChecklist.paymentReconciled}
                  onChange={(e) =>
                    setVerifyChecklist({
                      ...verifyChecklist,
                      paymentReconciled: e.target.checked,
                    })
                  }
                  className="w-4 h-4 mt-0.5 rounded border-[#D4D4D8] text-[#0D7A5F] focus:ring-[#0D7A5F] accent-[#0D7A5F]"
                />
                <span>2. Customer Payment Reconciled by Accounts</span>
              </label>

              <label className="flex items-start gap-3 cursor-pointer text-xs font-semibold text-[#18181B]">
                <input
                  type="checkbox"
                  checked={verifyChecklist.inventoryReturned}
                  onChange={(e) =>
                    setVerifyChecklist({
                      ...verifyChecklist,
                      inventoryReturned: e.target.checked,
                    })
                  }
                  className="w-4 h-4 mt-0.5 rounded border-[#D4D4D8] text-[#0D7A5F] focus:ring-[#0D7A5F] accent-[#0D7A5F]"
                />
                <span>3. Unused Materials / Old Parts Returned to Warehouse</span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
              <button
                type="button"
                onClick={() => setShowVerifyModal(false)}
                className="px-3 py-1.5 text-xs text-[#71717A] hover:text-[#18181B] font-medium rounded-lg hover:bg-[#F4F4F5] transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleVerifyJob}
                disabled={isProcessing}
                className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
              >
                Approve & Mark Verified
              </button>
            </div>
          </div>
        </div>
      )}

      {/* AUDITOR DISAPPROVE MODAL */}
      {showSendBackModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white rounded-xl max-w-md w-full p-6 space-y-4 shadow-xl border border-[#E4E4E7]">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                <Undo2 className="w-4 h-4 text-rose-700" />
                Disapprove Work Order #{job.jobNumber}
              </h3>
              <button
                type="button"
                onClick={() => setShowSendBackModal(false)}
                className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md hover:bg-[#F4F4F5]"
              >
                <X className="w-4 h-4" />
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
                <label
                  className={cn(
                    "flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer text-xs transition",
                    disapproveTarget === "InProgress"
                      ? "border-amber-500 bg-amber-50/60 font-semibold"
                      : "border-[#E4E4E7] bg-white"
                  )}
                >
                  <input
                    type="radio"
                    name="jobDisapproveTarget"
                    checked={disapproveTarget === "InProgress"}
                    onChange={() => setDisapproveTarget("InProgress")}
                    className="mt-0.5 accent-amber-600"
                  />
                  <div>
                    <span className="text-[#18181B] block font-medium">Technician Rework (In Progress)</span>
                    <span className="text-[11px] text-[#71717A]">
                      Send back to assigned technician to re-do work or take required photos.
                    </span>
                  </div>
                </label>
                <label
                  className={cn(
                    "flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer text-xs transition",
                    disapproveTarget === "AwaitingFeedback"
                      ? "border-amber-500 bg-amber-50/60 font-semibold"
                      : "border-[#E4E4E7] bg-white"
                  )}
                >
                  <input
                    type="radio"
                    name="jobDisapproveTarget"
                    checked={disapproveTarget === "AwaitingFeedback"}
                    onChange={() => setDisapproveTarget("AwaitingFeedback")}
                    className="mt-0.5 accent-amber-600"
                  />
                  <div>
                    <span className="text-[#18181B] block font-medium">Call Center Re-Check (Awaiting Feedback)</span>
                    <span className="text-[11px] text-[#71717A]">
                      Return to call center queue for customer follow-up or re-clarification.
                    </span>
                  </div>
                </label>
                <label
                  className={cn(
                    "flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer text-xs transition",
                    disapproveTarget === "CompletedPendingVerification"
                      ? "border-amber-500 bg-amber-50/60 font-semibold"
                      : "border-[#E4E4E7] bg-white"
                  )}
                >
                  <input
                    type="radio"
                    name="jobDisapproveTarget"
                    checked={disapproveTarget === "CompletedPendingVerification"}
                    onChange={() => setDisapproveTarget("CompletedPendingVerification")}
                    className="mt-0.5 accent-amber-600"
                  />
                  <div>
                    <span className="text-[#18181B] block font-medium">Accounting / Audit Hold (Disputed Flag)</span>
                    <span className="text-[11px] text-[#71717A]">
                      Hold in verification queue with Disputed flag for management review.
                    </span>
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
              <button
                type="button"
                onClick={() => setShowSendBackModal(false)}
                className="px-3 py-1.5 text-xs text-[#71717A] rounded-lg hover:bg-[#F4F4F5]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isProcessing}
                onClick={handleSendBackFromVerification}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold"
              >
                Confirm Disapproval
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ACCOUNTANT ITEM-LEVEL DISCOUNT APPROVAL MODAL */}
      {itemDiscountModalOpen && selectedItemToDiscount && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
          aria-labelledby="item-discount-modal-title"
          onKeyDown={(e) => {
            if (e.key === "Escape") setItemDiscountModalOpen(false);
          }}
        >
          <div className="bg-white rounded-xl max-w-md w-full p-6 space-y-4 shadow-xl border border-[#E4E4E7] text-xs">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <h3 id="item-discount-modal-title" className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                <Percent className="w-4 h-4 text-[#0D7A5F]" />
                Accountant Item Discount Authorization
              </h3>
              <button
                type="button"
                onClick={() => setItemDiscountModalOpen(false)}
                className="text-[#71717A] hover:text-[#18181B] p-1 rounded-md hover:bg-[#F4F4F5] transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg space-y-1">
              <p className="font-bold text-amber-950">
                {selectedItemToDiscount.description.replace(/\s*\[Discount.*?\]/gi, "")}
              </p>
              <div className="flex items-center justify-between text-[11px] text-amber-900 pt-1">
                <span>Standard Unit Rate:</span>
                <span className="font-mono font-bold">PKR {selectedItemToDiscount.unitRate}</span>
              </div>
            </div>

            <form onSubmit={handleGiveItemDiscount} className="space-y-4">
              <div>
                <label className="font-semibold text-[#18181B] block mb-1">
                  Discount Amount to Deduct from Unit Rate (PKR) *
                </label>
                <input
                  type="number"
                  min="1"
                  max={selectedItemToDiscount.unitRate}
                  required
                  placeholder="e.g. 25"
                  value={approvedDiscountAmount}
                  onChange={(e) => setApprovedDiscountAmount(e.target.value)}
                  className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] font-mono font-bold text-sm focus:bg-white focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none"
                />
                {approvedDiscountAmount && Number(approvedDiscountAmount) > 0 && (
                  <p className="text-[11px] text-emerald-700 font-bold mt-1">
                    New Invoiced Unit Rate: PKR {Math.max(0, selectedItemToDiscount.unitRate - Number(approvedDiscountAmount))} (Saved & synchronized live to technician app)
                  </p>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
                <button
                  type="button"
                  onClick={() => setItemDiscountModalOpen(false)}
                  className="px-3.5 py-1.5 text-xs text-[#71717A] hover:text-[#18181B] font-medium rounded-lg hover:bg-[#F4F4F5] transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isProcessing}
                  className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                >
                  Authorize & Apply Discount
                </button>
              </div>
            </form>
          </div>
        </div>
      )}


      {/* ISSUE WAREHOUSE STOCK DRAWER */}
      <IssueWarehouseStockDrawer
        isOpen={issueStockDrawerOpen}
        onClose={() => {
          setIssueStockDrawerOpen(false);
          setSelectedReqItem(null);
        }}
        job={job}
        reqItem={selectedReqItem}
        actor={`${currentPersona.name} (${currentPersona.designation || "Storekeeper"})`}
        isStorekeeper={isStorekeeper}
        onSuccess={() => {
          setSuccessMsg(`Successfully issued warehouse stock to Job #${job?.jobNumber || ""}.`);
          notify.success(`Successfully issued warehouse stock to Job #${job?.jobNumber || ""}.`);
          fetchJob();
        }}
      />

      {/* RECORD STOCK RETURN DRAWER */}
      <RecordStockReturnDrawer
        isOpen={stockReturnDrawerOpen}
        onClose={() => setStockReturnDrawerOpen(false)}
        job={job}
        storekeeperName={`${currentPersona.name} (${currentPersona.designation || "Storekeeper"})`}
        onSuccess={() => {
          setSuccessMsg("Stock return recorded and restocked in warehouse ledger.");
          notify.success("Stock return recorded and restocked in warehouse ledger.");
          fetchJob();
        }}
      />

      {/* REPORT MISPLACED ITEM DRAWER */}
      <ReportMisplacedItemDrawer
        isOpen={misplacedDrawerOpen}
        onClose={() => setMisplacedDrawerOpen(false)}
        job={job}
        actor={`${currentPersona.name} (${currentPersona.designation || "Storekeeper"})`}
        onSuccess={() => {
          setSuccessMsg("Misplaced item recorded in audit log. Technician accountability flagged.");
          notify.success("Misplaced item recorded in audit log. Technician accountability flagged.");
          fetchJob();
        }}
      />

      {/* ADD SERVICE / LINE ITEM DRAWER */}
      <AddServiceDrawer
        isOpen={addServiceDrawerOpen && canAddServiceOrItem(job)}
        onClose={() => setAddServiceDrawerOpen(false)}
        job={job}
        actor={`${currentPersona.name} (${currentPersona.designation || "Accountant"})`}
        onSuccess={() => {
          setSuccessMsg(`Service item added to Job #${job?.jobNumber || ""} successfully.`);
          notify.success(`Service item added to Job #${job?.jobNumber || ""} successfully.`);
          fetchJob();
        }}
      />

      {/* TAX INVOICE DRAWER */}
      <TaxInvoiceDrawer
        isOpen={taxInvoiceDrawerOpen}
        onClose={() => setTaxInvoiceDrawerOpen(false)}
        job={job}
        actor={`${currentPersona.name} (${currentPersona.designation || "Accountant"})`}
        netPayable={netPayable}
        onSuccess={(invNumber) => {
          setSuccessMsg(`Tax Invoice ${invNumber} generated successfully!`);
          notify.success(`Tax Invoice ${invNumber} generated successfully!`);
          fetchJob();
        }}
      />

      {/* WORK ORDER TECHNICAL PRINT DRAWER */}
      <WorkOrderDrawer
        isOpen={workOrderDrawerOpen}
        onClose={() => setWorkOrderDrawerOpen(false)}
        job={job}
      />

      {/* RECEIVE TECHNICIAN CASH HANDOVER DRAWER */}
      <ReceiveTechnicianCashDrawer
        isOpen={receiveCashDrawerOpen}
        onClose={() => {
          setReceiveCashDrawerOpen(false);
          setSelectedSettlementForHandover(null);
        }}
        job={job}
        settlement={selectedSettlementForHandover}
        currentAccountantName={`${currentPersona.name} (${currentPersona.designation || "Accountant"})`}
        onSuccess={() => {
          setSuccessMsg(`Technician cash handover recorded and reconciled successfully!`);
          notify.success(`Technician cash handover recorded and reconciled successfully!`);
          fetchJob();
        }}
      />

      {/* FULLSCREEN IMAGE LIGHTBOX MODAL */}
      <ImageLightboxModal
        isOpen={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        images={lightboxImages}
        initialIndex={lightboxIndex}
        title={`Work Order #${job?.jobNumber || ""} — Completion Proof`}
        filePrefix={`job-${job?.jobNumber || "job"}-proof`}
      />
    </div>
  );
}
