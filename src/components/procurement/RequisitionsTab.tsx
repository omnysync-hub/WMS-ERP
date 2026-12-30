"use client";

import { notify } from "@/lib/notify";

import React, { useState, useEffect } from "react";
import {
  FileText,
  Plus,
  Search,
  CheckCircle2,
  XCircle,
  Clock,
  ArrowRight,
  AlertTriangle,
  Building,
  Paperclip,
  Trash2,
  Eye,
  Send,
  Sparkles,
  CheckSquare,
  Square,
  ShoppingCart,
  Boxes,
  MapPin,
  Briefcase,
  Printer,
  Edit3,
  Mail,
  Download,
  Copy,
  Ban,
  ChevronDown,
  History,
  Link2,
  X,
} from "lucide-react";
import { formatCurrency, formatDateTime, formatJobType, cn } from "@/lib/utils";
import { pktDateString, pktParts } from "@/lib/pktTime";
import {
  canDuplicatePr,
  canEditPr,
  canVoidPr,
  nextPrNumberPreview,
  parsePrAttachments,
  PR_ATTACHMENT_MAX_DATA_URL_LENGTH,
  PR_ATTACHMENT_MAX_FILES,
  PR_ATTACHMENT_TYPES,
  type PrAttachment,
} from "@/lib/procurement/prRules";
import SideDrawer from "@/components/ui/SideDrawer";
import { FieldErrorText, INVALID_FIELD_CLS } from "@/components/ui/form";
import SearchableSelect from "@/components/ui/SearchableSelect";
import PurchaseRequisitionDocument from "@/components/documents/PurchaseRequisitionDocument";
import { printDocument } from "@/lib/printUtils";
import {
  ProcurementStatusBadge,
  ProcurementEmptyState,
  CTA_PRIMARY,
  CTA_GHOST,
} from "@/components/procurement/procurementUi";
import { useRole } from "@/contexts/RoleContext";
import { procurementActorHeaders } from "@/lib/procurementClient";
import toast from "@/lib/toast";
import DateField from "@/components/ui/DateField";

interface RequisitionsTabProps {
  prs: any[];
  vendors: any[];
  products: any[];
  employees?: any[];
  jobs?: any[];
  projects?: any[];
  onRefresh: () => void;
  onNavigateToRfq?: (pr: any) => void;
  onNavigateToPo?: () => void;
  queueFilter?: string | null;
  initialAction?: string | null;
}

export default function RequisitionsTab({
  prs,
  vendors,
  products,
  employees = [],
  jobs = [],
  projects = [],
  onRefresh,
  onNavigateToRfq,
  onNavigateToPo,
  queueFilter = null,
  initialAction = null,
}: RequisitionsTabProps) {
  const { currentRole, activeRole, hasPermission, currentPersona, activeUser } = useRole();
  const canCreatePr = hasPermission("procurement.pr.create");
  const canSubmitPr = hasPermission("procurement.pr.submit");
  const canApprovePr = hasPermission("procurement.pr.approve");
  const canCreatePo = hasPermission("procurement.po.create");
  const canManageRfq = hasPermission("procurement.rfq.manage");

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState(queueFilter || "all");

  // queueFilter sync from role metric chips
  useEffect(() => {
    if (queueFilter) setStatusFilter(queueFilter);
  }, [queueFilter]);

  // initialAction sync (e.g. ?action=new opens creation drawer)
  useEffect(() => {
    if (initialAction === "new" && canCreatePr) {
      setShowCreateModal(true);
    }
  }, [initialAction, canCreatePr]);

  const [priorityFilter, setPriorityFilter] = useState("all");

  const autoRequisitionerName = activeUser?.name || currentPersona?.name || currentRole;

  // Create / Edit PR Modal State
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingPr, setEditingPr] = useState<any | null>(null);
  const [targetType, setTargetType] = useState<"store" | "job" | "site">("store");
  const [selectedStore, setSelectedStore] = useState("Central Warehouse");
  const [customStore, setCustomStore] = useState("");
  const [selectedJobNumber, setSelectedJobNumber] = useState("");
  const [customJobNumber, setCustomJobNumber] = useState("");
  const [selectedSite, setSelectedSite] = useState("");
  const [customSite, setCustomSite] = useState("");

  const [department, setDepartment] = useState("Central Warehouse");
  const [customDepartment, setCustomDepartment] = useState("");
  const [dateRequired, setDateRequired] = useState(() =>
    pktDateString(new Date(Date.now() + 7 * 86400000))
  );
  const [priority, setPriority] = useState<string>("Normal");
  const [reference, setReference] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [formAttachments, setFormAttachments] = useState<PrAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState("");
  const [notes, setNotes] = useState("");

  // Line items without pricing (strictly items, description, quantity, unit)
  const [items, setItems] = useState<
    {
      productId: string;
      itemCode: string;
      description: string;
      quantity: number;
      unit: string;
    }[]
  >([
    {
      productId: "",
      itemCode: "",
      description: "",
      quantity: 10,
      unit: "pcs",
    },
  ]);

  // Selected PR Details Drawer
  const [selectedPr, setSelectedPr] = useState<any | null>(null);
  const [detailTab, setDetailTab] = useState<"details" | "activity" | "references" | "attachments">("details");
  const [activityLogs, setActivityLogs] = useState<any[]>([]);
  const [activityLoading, setActivityLoading] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [saveMenuOpen, setSaveMenuOpen] = useState<"draft" | "submit" | null>(null);
  const [showVoidConfirm, setShowVoidConfirm] = useState(false);

  // Load the activity trail when the Activity Logs tab opens.
  useEffect(() => {
    if (!selectedPr || detailTab !== "activity") return;
    let cancelled = false;
    setActivityLoading(true);
    fetch(
      `/api/procurement?view=activity&entityType=PurchaseRequisition&entityId=${selectedPr.id}`,
      {
        headers: procurementActorHeaders(
          activeRole || currentRole,
          currentPersona?.name || activeUser?.name,
          activeUser?.id
        ),
      }
    )
      .then(async (res) => {
        const data = await res.json().catch(() => []);
        if (!cancelled) setActivityLogs(Array.isArray(data) ? data : []);
      })
      .catch(() => {
        if (!cancelled) setActivityLogs([]);
      })
      .finally(() => {
        if (!cancelled) setActivityLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPr?.id, detailTab]);

  // Selected PR for Printable Document View
  const [printablePr, setPrintablePr] = useState<any | null>(null);

  // Rejection Reason Modal
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [rejectReason, setRejectReason] = useState("");

  // Multi-Selection State for PO generation
  const [selectedPrIds, setSelectedPrIds] = useState<string[]>([]);

  // Convert / Generate PO from PR Modal State
  const [showConvertModal, setShowConvertModal] = useState(false);
  const [prsToConvert, setPrsToConvert] = useState<any[]>([]);
  const [convertVendorId, setConvertVendorId] = useState("");
  const [convertPoType, setConvertPoType] = useState<"standard" | "blanket" | "service">("standard");
  const [convertDeliveryDate, setConvertDeliveryDate] = useState(() =>
    pktDateString(new Date(Date.now() + 7 * 86400000))
  );
  const [poPricingItems, setPoPricingItems] = useState<
    {
      prId: string;
      prNumber: string;
      prItemId: string;
      productId?: string;
      itemCode?: string;
      description: string;
      quantity: number;
      unit: string;
      unitCost: number;
      selected?: boolean;
    }[]
  >([]);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState("");
  // Inline per-item validation for the create/edit PR form; formError is
  // reserved for server errors.
  const [prSubmitAttempted, setPrSubmitAttempted] = useState(false);
  useEffect(() => {
    if (showCreateModal) setPrSubmitAttempted(false);
  }, [showCreateModal]);
  const itemNeedsDetail = (i: { description: string; productId: string }) =>
    !i.description.trim() && !i.productId;

  // Handlers for Items in PR Form
  const handleAddItem = () => {
    setItems([
      ...items,
      {
        productId: "",
        itemCode: "",
        description: "",
        quantity: 5,
        unit: "unit",
      },
    ]);
  };

  const handleRemoveItem = (index: number) => {
    if (items.length > 1) {
      setItems(items.filter((_, i) => i !== index));
    }
  };

  const handleProductSelect = (index: number, pId: string) => {
    const product = products.find((p) => p.id === pId);
    const updated = [...items];
    if (product) {
      updated[index] = {
        productId: product.id,
        itemCode: product.sku,
        description: product.name,
        quantity: updated[index].quantity || 1,
        unit: product.unit || "unit",
      };
    } else {
      updated[index].productId = "";
    }
    setItems(updated);
  };

  const handleItemChange = (index: number, field: string, val: any) => {
    const updated = [...items];
    (updated[index] as any)[field] = val;
    setItems(updated);
  };

  const handleOpenEditModal = (pr: any) => {
    setEditingPr(pr);
    setFormError("");
    setDepartment(pr.department || "Central Warehouse");
    setDateRequired(
      pr.dateRequired
        ? pktDateString(new Date(pr.dateRequired))
        : pktDateString(new Date(Date.now() + 7 * 86400000))
    );
    setPriority(pr.priority || "Normal");
    setFormAttachments(parsePrAttachments(pr.attachments));
    setAttachmentError("");
    setSelectedProjectId(pr.projectId || "");

    // Clean notes and restore targetType. The [Target: ...] prefix decides;
    // projectCode alone only implies a job for legacy rows without a prefix
    // (it now also carries the optional Reference for store/site targets).
    let rawNotes = pr.notes || "";
    if (rawNotes.includes("[Target: STORE")) {
      setTargetType("store");
      const match = rawNotes.match(/\[Target: STORE - ([^\]]+)\]/);
      if (match) setSelectedStore(match[1]);
      rawNotes = rawNotes.replace(/\[Target: STORE - [^\]]+\]\s*/, "");
      setReference(pr.projectCode || "");
    } else if (rawNotes.includes("[Target: JOB")) {
      setTargetType("job");
      setSelectedJobNumber(pr.projectCode || "");
      rawNotes = rawNotes.replace(/\[Target: JOB - [^\]]+\]\s*/, "");
      setReference("");
    } else if (rawNotes.includes("[Target: SITE")) {
      setTargetType("site");
      setSelectedSite(pr.projectId ? "" : pr.site || "");
      rawNotes = rawNotes.replace(/\[Target: SITE - [^\]]+\]\s*/, "");
      setReference(pr.projectId ? "" : pr.projectCode || "");
    } else if (pr.projectCode && /^JOB-/.test(pr.projectCode)) {
      setTargetType("job");
      setSelectedJobNumber(pr.projectCode);
      setReference("");
    } else {
      setTargetType("store");
      setSelectedStore(pr.site || "Central Warehouse");
      setReference(pr.projectCode || "");
    }
    setNotes(rawNotes);

    if (pr.items && pr.items.length > 0) {
      setItems(
        pr.items.map((it: any) => ({
          productId: it.productId || "",
          itemCode: it.itemCode || (it.product?.sku || ""),
          description: it.description || (it.product?.name || ""),
          quantity: Number(it.quantity) || 1,
          unit: it.unit || (it.product?.unit || "unit"),
        }))
      );
    } else {
      setItems([{ productId: "", itemCode: "", description: "", quantity: 1, unit: "unit" }]);
    }

    setSelectedPr(null);
    setShowCreateModal(true);
  };

  type SaveAfter = "close" | "new" | "print" | "view";

  const resetPrForm = () => {
    setItems([{ productId: "", itemCode: "", description: "", quantity: 10, unit: "pcs" }]);
    setNotes("");
    setReference("");
    setSelectedProjectId("");
    setFormAttachments([]);
    setAttachmentError("");
    setPriority("Normal");
  };

  const savePr = async (submit: boolean, after: SaveAfter) => {
    if (!canCreatePr) { notify.warning("Missing permission: procurement.pr.create", { title: "Permission Denied" }); return; }
    if (submit && !canSubmitPr) { notify.warning("Missing permission: procurement.pr.submit", { title: "Permission Denied" }); return; }
    setPrSubmitAttempted(true);
    // Blank spare lines (e.g. from "Add 5 lines") are dropped, not errors.
    const filledItems = items.filter((i) => i.description.trim() || i.productId);
    if (filledItems.length === 0) {
      setFormError("Add at least one item line with a description or catalog product.");
      return;
    }

    setIsSubmitting(true);
    setFormError("");

    try {
      // Determine target destination name
      const selectedProject = projects.find((p) => p.id === selectedProjectId);
      let resolvedTargetName = "";
      if (targetType === "store") {
        resolvedTargetName = selectedStore === "CUSTOM" ? customStore : selectedStore;
      } else if (targetType === "job") {
        resolvedTargetName = selectedJobNumber === "CUSTOM" ? customJobNumber : selectedJobNumber;
      } else if (selectedProject) {
        resolvedTargetName = `${selectedProject.projectNumber} — ${selectedProject.name}`;
      } else {
        resolvedTargetName = selectedSite === "CUSTOM" ? customSite : selectedSite;
      }

      const resolvedDepartment =
        department === "CUSTOM" ? customDepartment : department || "Central Warehouse";
      // Reference rides in projectCode for store targets; a project target
      // carries its project number, a job target its job number.
      const resolvedProjectCode =
        targetType === "job"
          ? resolvedTargetName || undefined
          : targetType === "site" && selectedProject
            ? selectedProject.projectNumber
            : reference.trim() || undefined;

      const payload = {
        targetType,
        targetName: resolvedTargetName || undefined,
        department: resolvedDepartment,
        site: resolvedTargetName || "General Store",
        dateRequired,
        priority,
        projectCode: resolvedProjectCode,
        projectId: targetType === "site" && selectedProject ? selectedProject.id : null,
        notes,
        attachments: formAttachments,
        submit,
        items: filledItems, // Note: no pricing included
      };

      const res = await fetch("/api/procurement", {
        method: "POST",
        headers: procurementActorHeaders(activeRole || currentRole, currentPersona?.name || activeUser?.name, activeUser?.id),
        body: JSON.stringify(
          editingPr
            ? { action: "update_pr", id: editingPr.id, ...payload }
            : { action: "create_pr", requestedBy: autoRequisitionerName, ...payload }
        ),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to save PR");
      }
      const savedPr = await res.json();

      toast.success(
        submit
          ? `Purchase Requisition ${savedPr.prNumber} submitted for approval.`
          : `Purchase Requisition ${savedPr.prNumber} saved as draft.`,
        { title: submit ? "PR Submitted" : "PR Saved" }
      );
      onRefresh();

      if (after === "new") {
        setEditingPr(null);
        resetPrForm();
        setPrSubmitAttempted(false);
      } else {
        setShowCreateModal(false);
        setEditingPr(null);
        resetPrForm();
        if (after === "print") setPrintablePr(savedPr);
        if (after === "view") setSelectedPr(savedPr);
      }
    } catch (err: any) {
      setFormError(err.message || "Failed to save PR");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCreatePr = async (e: React.FormEvent) => {
    e.preventDefault();
    await savePr(false, "close");
  };

  const handleAttachmentFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setAttachmentError("");
    const incoming = Array.from(files);
    if (formAttachments.length + incoming.length > PR_ATTACHMENT_MAX_FILES) {
      setAttachmentError(`At most ${PR_ATTACHMENT_MAX_FILES} attachments per requisition.`);
      return;
    }
    for (const file of incoming) {
      if (!(PR_ATTACHMENT_TYPES as readonly string[]).includes(file.type)) {
        setAttachmentError(`'${file.name}' must be a JPG, PNG, WebP, or PDF file.`);
        return;
      }
      if (file.size > 1_500_000) {
        setAttachmentError(`'${file.name}' is too large (max about 1.5 MB per file).`);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || "");
        if (dataUrl.length > PR_ATTACHMENT_MAX_DATA_URL_LENGTH) {
          setAttachmentError(`'${file.name}' is too large (max about 1.5 MB per file).`);
          return;
        }
        setFormAttachments((prev) => [
          ...prev,
          {
            name: file.name,
            type: file.type,
            size: file.size,
            dataUrl,
            uploadedBy: autoRequisitionerName,
            uploadedAt: new Date().toISOString(),
          },
        ]);
      };
      reader.onerror = () => setAttachmentError(`Could not read '${file.name}'.`);
      reader.readAsDataURL(file);
    }
  };

  const handleUpdateStatus = async (
    status: "submitted" | "approved" | "rejected" | "void",
    reason?: string,
    prOverride?: any
  ) => {
    if (status === "submitted" && !canSubmitPr) {
      toast.warning("Missing permission: procurement.pr.submit", { title: "Permission Denied" });
      return;
    }
    if (status === "void" && !canCreatePr) {
      toast.warning("Missing permission: procurement.pr.create", { title: "Permission Denied" });
      return;
    }
    if ((status === "approved" || status === "rejected") && !canApprovePr) {
      toast.warning("Missing permission: procurement.pr.approve", { title: "Permission Denied" });
      return;
    }
    const targetPr = prOverride || selectedPr;
    if (!targetPr) return;
    setIsSubmitting(true);

    try {
      const actionMap: Record<string, string> = {
        submitted: "submit_pr",
        approved: "approve_pr",
        rejected: "reject_pr",
        void: "void_pr",
      };
      const action = actionMap[status] || `${status}_pr`;

      const res = await fetch("/api/procurement", {
        method: "POST",
        headers: procurementActorHeaders(activeRole || currentRole, currentPersona?.name || activeUser?.name, activeUser?.id),

        body: JSON.stringify({
          action,
          id: targetPr.id,
          actorName: autoRequisitionerName,
          reason,
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to update status");
      }

      toast.success(
        status === "void"
          ? `Purchase Requisition ${targetPr.prNumber || ""} has been made void.`
          : `Purchase Requisition ${targetPr.prNumber || ""} has been ${status} successfully.`,
        { title: `PR ${status.toUpperCase()}` }
      );

      setShowRejectModal(false);
      setSelectedPr(null);
      onRefresh();
    } catch (err: any) {
      toast.error(err.message || "Error updating status", { title: "Update Failed" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const openPrDetail = (pr: any) => {
    setDetailTab("details");
    setMoreMenuOpen(false);
    setActivityLogs([]);
    setSelectedPr(pr);
  };

  const handleDuplicatePr = async (pr: any) => {
    if (!canCreatePr) {
      toast.warning("Missing permission: procurement.pr.create", { title: "Permission Denied" });
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await fetch("/api/procurement", {
        method: "POST",
        headers: procurementActorHeaders(activeRole || currentRole, currentPersona?.name || activeUser?.name, activeUser?.id),
        body: JSON.stringify({ action: "duplicate_pr", id: pr.id }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to duplicate PR");
      }
      const copy = await res.json();
      toast.success(`Duplicated as draft ${copy.prNumber}.`, { title: "PR Duplicated" });
      setSelectedPr(copy);
      onRefresh();
    } catch (err: any) {
      toast.error(err.message || "Error duplicating PR", { title: "Duplicate Failed" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSaveAttachments = async (pr: any, attachments: PrAttachment[]) => {
    setIsSubmitting(true);
    try {
      const res = await fetch("/api/procurement", {
        method: "POST",
        headers: procurementActorHeaders(activeRole || currentRole, currentPersona?.name || activeUser?.name, activeUser?.id),
        body: JSON.stringify({ action: "update_pr_attachments", id: pr.id, attachments }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to update attachments");
      }
      const updated = await res.json();
      setSelectedPr((prev: any) => (prev ? { ...prev, attachments: updated.attachments } : prev));
      toast.success("Attachments updated.", { title: "Attachments" });
      onRefresh();
    } catch (err: any) {
      toast.error(err.message || "Error updating attachments", { title: "Attachments Failed" });
    } finally {
      setIsSubmitting(false);
    }
  };

  // Open PO Conversion Modal (supports single PR or multiple selected PRs)
  const openPoGenerationModal = (targetPrs: any[]) => {
    setPrsToConvert(targetPrs);
    setConvertVendorId(vendors[0]?.id || "");

    // Flatten all items across selected PRs and initialize with unitCost (0 or product costPrice)
    const aggregatedItems: any[] = [];
    for (const pr of targetPrs) {
      for (const it of pr.items || []) {
        const remainingQty = Math.max(0, it.quantity - (it.convertedQuantity || 0));
        if (remainingQty > 0) {
          aggregatedItems.push({
            prId: pr.id,
            prNumber: pr.prNumber,
            prItemId: it.id,
            productId: it.productId || undefined,
            itemCode: it.itemCode || it.product?.sku || undefined,
            description: it.description || it.product?.name || "Material Item",
            quantity: remainingQty,
            unit: it.unit || "unit",
            unitCost: it.product?.costPrice || 0,
            selected: true,
          });
        }
      }
    }

    setPoPricingItems(aggregatedItems);
    setShowConvertModal(true);
  };

  const handlePoItemPriceChange = (index: number, cost: number) => {
    const updated = [...poPricingItems];
    updated[index].unitCost = cost;
    setPoPricingItems(updated);
  };

  const togglePoPricingItem = (index: number) => {
    const updated = [...poPricingItems];
    const cur = updated[index].selected !== false;
    updated[index] = { ...updated[index], selected: !cur };
    setPoPricingItems(updated);
  };

  const handlePoItemQtyChange = (index: number, qty: number) => {
    const updated = [...poPricingItems];
    updated[index] = { ...updated[index], quantity: Math.max(0, qty) };
    setPoPricingItems(updated);
  };

  const handleGeneratePoSubmit = async (e: React.FormEvent) => {
    if (!canCreatePo) { notify.warning("Missing permission: procurement.po.create", { title: "Permission Denied" }); return; }
    e.preventDefault();
    if (prsToConvert.length === 0 || !convertVendorId) return;

    setIsSubmitting(true);
    try {
      const res = await fetch("/api/procurement", {
        method: "POST",
        headers: procurementActorHeaders(activeRole || currentRole, currentPersona?.name || activeUser?.name, activeUser?.id),

        body: JSON.stringify({
          action: "convert_pr_to_po",
          prIds: prsToConvert.map((p) => p.id),
          vendorId: convertVendorId,
          poType: convertPoType,
          expectedDeliveryDate: convertDeliveryDate,
          items: poPricingItems
            .filter((pi) => pi.selected !== false)
            .map((pi) => ({
            productId: pi.productId,
            itemCode: pi.itemCode,
            description: pi.description,
            quantity: pi.quantity,
            unit: pi.unit,
            unitCost: Number(pi.unitCost) || 0,
            prItemId: pi.prItemId,
          })),
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to convert PR to PO");
      }

      setShowConvertModal(false);
      setSelectedPr(null);
      setSelectedPrIds([]);
      onRefresh();
      if (onNavigateToPo) onNavigateToPo();
    } catch (err: any) {
      notify.error(err.message || "Error generating Purchase Order");
    } finally {
      setIsSubmitting(false);
    }
  };

  // Toggle selection for multiple PRs
  const togglePrSelection = (prId: string) => {
    setSelectedPrIds((prev) =>
      prev.includes(prId) ? prev.filter((id) => id !== prId) : [...prev, prId]
    );
  };

  // Filter PRs
  const filteredPrs = prs.filter((p) => {
    const matchStatus = statusFilter === "all" || p.status === statusFilter;
    const matchPriority = priorityFilter === "all" || p.priority === priorityFilter;
    const q = search.toLowerCase();
    const matchSearch =
      !q ||
      p.prNumber?.toLowerCase().includes(q) ||
      p.requestedBy?.toLowerCase().includes(q) ||
      p.site?.toLowerCase().includes(q) ||
      p.department?.toLowerCase().includes(q) ||
      p.notes?.toLowerCase().includes(q);
    return matchStatus && matchPriority && matchSearch;
  });

  const approvedPrs = filteredPrs.filter((p) => p.status === "approved");
  const selectedApprovedPrs = prs.filter(
    (p) => selectedPrIds.includes(p.id) && p.status === "approved"
  );

  const calculatedPoSubtotal = poPricingItems
    .filter((it) => it.selected !== false)
    .reduce(
    (sum, it) => sum + (Number(it.quantity) || 0) * (Number(it.unitCost) || 0),
    0
  );

  return (
    <div className="space-y-4">
      {/* Controls Bar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 bg-white border border-[#EDEDED] p-3.5 rounded-xl shadow-2xs">
        <div className="flex flex-wrap items-center gap-2.5 flex-1">
          <div className="relative min-w-[240px] flex-1 max-w-sm">
            <Search className="w-4 h-4 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              placeholder="Search PR number, site, target, requester..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full pl-9 pr-3 py-1.5 bg-white border border-[#D4D4D8] rounded-lg text-xs text-[#18181B] placeholder-[#A1A1AA] focus:outline-none focus:ring-1 focus:ring-[#0D7A5F]"
            />
          </div>

          <div className="w-48">
            <SearchableSelect
              value={statusFilter}
              onChange={(val) => setStatusFilter(val)}
              options={[
                { value: "all", label: "All PR Statuses" },
                { value: "draft", label: "Draft" },
                { value: "submitted", label: "Submitted (Pending Approval)" },
                { value: "approved", label: "Approved" },
                { value: "rejected", label: "Rejected" },
                { value: "partially_converted", label: "Partially Converted" },
                { value: "converted_to_po", label: "Converted to PO" },
                { value: "void", label: "Void" },
              ]}
              placeholder="Status..."
            />
          </div>

          <div className="w-36">
            <SearchableSelect
              value={priorityFilter}
              onChange={(val) => setPriorityFilter(val)}
              options={[
                { value: "all", label: "All Priorities" },
                { value: "Low", label: "Low" },
                { value: "Normal", label: "Normal" },
                { value: "High", label: "High" },
                { value: "Urgent", label: "Urgent" },
              ]}
              placeholder="Priority..."
            />
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Multiple PR Selection to PO Action */}
          {selectedApprovedPrs.length > 0 && canCreatePo && (
            <button
              onClick={() => openPoGenerationModal(selectedApprovedPrs)}
              className="inline-flex items-center gap-1.5 bg-purple-600 hover:bg-purple-700 text-white px-3.5 py-1.5 rounded-lg text-xs font-bold shadow-2xs transition animate-pulse"
            >
              <ShoppingCart className="w-3.5 h-3.5" />
              Generate PO from Selected ({selectedApprovedPrs.length} PRs)
            </button>
          )}

          {canCreatePr && (
            <button
              onClick={() => {
                setShowCreateModal(true);
                setFormError("");
              }}
              className="inline-flex items-center gap-1.5 bg-[#0D7A5F] hover:bg-[#0B6851] text-white px-3.5 py-1.5 rounded-lg text-xs font-semibold shadow-2xs transition shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              Create Purchase Requisition
            </button>
          )}
        </div>
      </div>

      {/* PR Table without Pricing */}
      <div className="bg-white border border-[#EDEDED] rounded-xl overflow-hidden shadow-2xs">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-[#EDEDED] bg-[#F8FAFC] text-[#71717A] font-mono text-[11px] uppercase tracking-wider">
                <th className="py-3 px-3 w-8 text-center">
                  <input
                    type="checkbox"
                    checked={
                      approvedPrs.length > 0 &&
                      approvedPrs.every((p) => selectedPrIds.includes(p.id))
                    }
                    onChange={(e) => {
                      if (e.target.checked) {
                        setSelectedPrIds(approvedPrs.map((p) => p.id));
                      } else {
                        setSelectedPrIds([]);
                      }
                    }}
                    title="Select all approved PRs to generate a combined PO"
                    className="rounded border-[#D4D4D8] text-[#0D7A5F] focus:ring-[#0D7A5F]"
                  />
                </th>
                <th className="py-3 px-3">PR Number & Date</th>
                <th className="py-3 px-3">Target (Site / Store / Job)</th>
                <th className="py-3 px-3">Requisitioner & Tech</th>
                <th className="py-3 px-3 text-center">Priority</th>
                <th className="py-3 px-3">Required By</th>
                <th className="py-3 px-3">Requested Items</th>
                <th className="py-3 px-3 text-center">Status</th>
                <th className="py-3 px-4 text-right sticky right-0 bg-[#F8FAFC]">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EDEDED] text-[#18181B]">
              {filteredPrs.length === 0 ? (
                <tr>
                  <td colSpan={9} className="p-0">
                    <ProcurementEmptyState
                      title="No requisitions in this view"
                      description="Create a purchase requisition to request materials for a site, store, or job."
                      action={
                        canCreatePr ? (
                          <button
                            type="button"
                            onClick={() => {
                              setFormError("");
                              setShowCreateModal(true);
                            }}
                            className={CTA_PRIMARY}
                          >
                            Create PR
                          </button>
                        ) : undefined
                      }
                    />
                  </td>
                </tr>
              ) : (
                filteredPrs.map((pr) => {
                  const isSelected = selectedPrIds.includes(pr.id);
                  const isApproved = pr.status === "approved";

                  return (
                    <tr
                      key={pr.id}
                      className={cn(
                        "hover:bg-[#F8FAFC] transition-colors group cursor-pointer",
                        isSelected && "bg-purple-50/50"
                      )}
                      onClick={() => openPrDetail(pr)}
                    >
                      <td
                        className="py-3 px-3 text-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {isApproved ? (
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => togglePrSelection(pr.id)}
                            className="rounded border-[#D4D4D8] text-purple-600 focus:ring-purple-600 cursor-pointer"
                          />
                        ) : (
                          <span className="text-[#D4D4D8]">—</span>
                        )}
                      </td>

                      <td className="py-3 px-3">
                        <div className="font-mono font-bold text-[#18181B] group-hover:text-[#0D7A5F] transition-colors">
                          {pr.prNumber}
                        </div>
                        <div className="text-[10px] text-[#A1A1AA] font-mono">
                          {formatDateTime(pr.createdAt)}
                        </div>
                      </td>

                      <td className="py-3 px-3">
                        <div className="font-semibold text-[#18181B] flex items-center gap-1.5">
                          {pr.site?.toLowerCase().includes("job") ? (
                            <span className="text-[9px] px-1.5 py-0.2 rounded bg-blue-50 text-blue-700 border border-blue-200 font-mono">
                              JOB
                            </span>
                          ) : pr.site?.toLowerCase().includes("site") ? (
                            <span className="text-[9px] px-1.5 py-0.2 rounded bg-amber-50 text-amber-700 border border-amber-200 font-mono">
                              SITE
                            </span>
                          ) : (
                            <span className="text-[9px] px-1.5 py-0.2 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-mono">
                              STORE
                            </span>
                          )}
                          <span className="truncate max-w-[170px]">
                            {pr.site || pr.department || "Central Store"}
                          </span>
                        </div>
                        {pr.projectCode && (
                          <div className="text-[10px] text-[#71717A] font-mono truncate max-w-[170px]">
                            Ref: {pr.projectCode}
                          </div>
                        )}
                      </td>

                      <td className="py-3 px-3">
                        <div className="text-[#18181B] font-medium truncate max-w-[150px]">
                          {pr.requestedBy}
                        </div>
                        {pr.notes && pr.notes.includes("[Tech:") && (
                          <div className="text-[10px] text-[#0D7A5F] font-mono truncate max-w-[150px]">
                            {pr.notes.split("[Supervisor:")[0].replace("[", "").replace("]", "")}
                          </div>
                        )}
                      </td>

                      <td className="py-3 px-3 text-center">
                        <span
                          className={cn(
                            "inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold border uppercase tracking-wider font-mono",
                            pr.priority === "Urgent" || pr.priority === "High"
                              ? "bg-amber-50 text-amber-800 border-amber-200"
                              : pr.priority === "Low"
                                ? "bg-slate-50 text-slate-400 border-slate-200"
                                : "bg-slate-100 text-slate-600 border-slate-200"
                          )}
                        >
                          {pr.priority || "Normal"}
                        </span>
                      </td>

                      <td className="py-3 px-3 font-mono text-[11px] text-[#71717A]">
                        {pr.dateRequired ? new Date(pr.dateRequired).toLocaleDateString("en-GB", { timeZone: "Asia/Karachi" }) : "Flexible"}
                      </td>

                      <td className="py-3 px-3">
                        <div className="font-semibold text-[#18181B]">
                          {pr.items?.length || 0} requested item(s)
                        </div>
                        <div className="text-[10px] text-[#71717A] truncate max-w-[150px]">
                          {pr.items?.[0]?.description || "—"}
                        </div>
                      </td>

                      <td className="py-2 px-3 text-center">
                        <ProcurementStatusBadge
                          status={pr.status}
                          label={
                            pr.status === "converted_to_po"
                              ? "Converted to PO"
                              : undefined
                          }
                        />
                      </td>

                      <td className="py-2 px-4 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex items-center gap-1 justify-end">
                          {pr.status === "draft" && canCreatePr && (
                            <button
                              type="button"
                              onClick={() => handleOpenEditModal(pr)}
                              className="p-1.5 rounded bg-white hover:bg-[#F4F4F5] text-slate-700 hover:text-[#18181B] border border-[#D4D4D8] transition shadow-2xs"
                              title="Edit Draft Requisition"
                            >
                              <Edit3 className="w-3.5 h-3.5 text-slate-600" />
                            </button>
                          )}
                          {pr.status === "draft" && canSubmitPr && (
                            <button
                              type="button"
                              className={CTA_PRIMARY}
                              disabled={isSubmitting}
                              onClick={() => handleUpdateStatus("submitted", undefined, pr)}
                            >
                              Submit
                            </button>
                          )}
                          {pr.status === "submitted" && canApprovePr && (
                            <button
                              type="button"
                              className={CTA_PRIMARY}
                              disabled={isSubmitting}
                              onClick={() => handleUpdateStatus("approved", undefined, pr)}
                            >
                              Approve
                            </button>
                          )}
                          {pr.status === "approved" && canCreatePo && (
                            <button
                              type="button"
                              className={CTA_PRIMARY}
                              onClick={() => openPoGenerationModal([pr])}
                            >
                              Create PO
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setPrintablePr(pr)}
                            className="p-1.5 rounded bg-white hover:bg-[#F4F4F5] text-[#71717A] hover:text-[#18181B] border border-[#D4D4D8] transition"
                            title="Print Requisition / PDF Preview"
                          >
                            <Printer className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => openPrDetail(pr)}
                            className={CTA_GHOST}
                            title="View details"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* CREATE PR MODAL (NO PRICING + AUTO USER + TECH / SUPERVISOR / TARGET)     */}
      {/* ========================================================================= */}
      <SideDrawer
        isOpen={showCreateModal}
        onClose={() => {
          setShowCreateModal(false);
          setEditingPr(null);
        }}
        title={
          <div className="flex items-center gap-2">
            {editingPr ? (
              <Edit3 className="w-4 h-4 text-[#0D7A5F]" />
            ) : (
              <FileText className="w-4 h-4 text-[#0D7A5F]" />
            )}
            <span className="font-bold text-[#18181B] text-sm">
              {editingPr
                ? `Edit Draft Purchase Requisition (${editingPr.prNumber})`
                : "Raise Purchase Requisition (PR)"}
            </span>
          </div>
        }
        subtitle={
          editingPr
            ? "Update material demand specifications, requested quantities, or delivery schedule"
            : "Material demand specification for Site, Store, or Job Order (Pricing is assigned at PO stage)"
        }
        width="max-w-3xl"
        footer={
          <div className="flex flex-wrap items-center justify-between gap-3 w-full">
            <span className="text-[11px] text-[#71717A]">
              Lines: <strong className="text-[#18181B]">{items.length}</strong>
              {" · "}Items specified:{" "}
              <strong className="text-[#18181B]">
                {items.filter((i) => i.description.trim() || i.productId).length}
              </strong>
              {" · "}Catalog {items.filter((i) => i.productId).length} / Custom{" "}
              {items.filter((i) => !i.productId).length}
              {" · "}Total quantity:{" "}
              <strong className="text-[#18181B]">
                {items.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0)}
              </strong>
            </span>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setShowCreateModal(false);
                  setEditingPr(null);
                  setSaveMenuOpen(null);
                }}
                className="px-4 py-2 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-[#F4F4F5] transition"
              >
                Cancel
              </button>
              {([
                { key: "draft" as const, submit: false, label: "Save as Draft", primary: false },
                { key: "submit" as const, submit: true, label: "Save & Submit", primary: true },
              ])
                .filter((b) => !b.submit || canSubmitPr)
                .map((b) => (
                  <div key={b.key} className="relative flex">
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => savePr(b.submit, "close")}
                      className={
                        b.primary
                          ? "px-4 py-2 rounded-l-lg bg-[#0D7A5F] hover:bg-[#0B6851] text-xs font-bold text-white shadow-2xs transition disabled:opacity-50"
                          : "px-4 py-2 rounded-l-lg border border-r-0 border-[#D4D4D8] text-xs font-semibold text-[#3F3F46] hover:bg-[#F4F4F5] transition disabled:opacity-50"
                      }
                    >
                      {isSubmitting ? "Saving..." : b.label}
                    </button>
                    <button
                      type="button"
                      disabled={isSubmitting}
                      aria-label={`${b.label} options`}
                      onClick={() => setSaveMenuOpen(saveMenuOpen === b.key ? null : b.key)}
                      className={
                        b.primary
                          ? "px-1.5 py-2 rounded-r-lg bg-[#0B6851] hover:bg-[#09573F] text-white transition disabled:opacity-50"
                          : "px-1.5 py-2 rounded-r-lg border border-[#D4D4D8] text-[#71717A] hover:bg-[#F4F4F5] transition disabled:opacity-50"
                      }
                    >
                      <ChevronDown className="w-3.5 h-3.5" />
                    </button>
                    {saveMenuOpen === b.key && (
                      <div className="absolute bottom-full right-0 mb-1.5 w-44 bg-white border border-[#E4E4E7] rounded-lg shadow-lg py-1 z-20">
                        {([
                          ["close", "Save & Close"],
                          ["new", "Save & New"],
                          ["print", "Save & Print"],
                          ["view", "Save & View"],
                        ] as [SaveAfter, string][]).map(([after, label]) => (
                          <button
                            key={after}
                            type="button"
                            className="w-full text-left px-3 py-1.5 text-xs text-[#3F3F46] hover:bg-[#F4F4F5]"
                            onClick={() => {
                              setSaveMenuOpen(null);
                              savePr(b.submit, after);
                            }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
            </div>
          </div>
        }
      >
        <form id="create-pr-form" onSubmit={handleCreatePr} className="space-y-4 pb-8 text-[#18181B]">
          {formError && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-lg text-xs text-rose-700">
              {formError}
            </div>
          )}

          {/* 0. Document header: number preview, date, reference, requester */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3.5 bg-white border border-[#EDEDED] rounded-xl">
            <div>
              <label className="block text-[10px] font-mono text-[#71717A] mb-1">PR Number</label>
              <div className="font-mono font-bold text-xs text-[#18181B] py-1.5">
                {editingPr
                  ? editingPr.prNumber
                  : nextPrNumberPreview(prs.map((p) => p.prNumber), pktParts().year)}
              </div>
              {!editingPr && (
                <div className="text-[10px] text-[#A1A1AA]">Auto-generated on save</div>
              )}
            </div>
            <div>
              <label className="block text-[10px] font-mono text-[#71717A] mb-1">Date</label>
              <div className="font-mono text-xs text-[#18181B] py-1.5">
                {editingPr
                  ? new Date(editingPr.createdAt).toLocaleDateString("en-GB", { timeZone: "Asia/Karachi" })
                  : new Date().toLocaleDateString("en-GB", { timeZone: "Asia/Karachi" })}
              </div>
            </div>
            <div>
              <label className="block text-[10px] font-mono text-[#71717A] mb-1">
                Reference (optional)
              </label>
              <input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                disabled={targetType === "job" || (targetType === "site" && Boolean(selectedProjectId))}
                placeholder={
                  targetType === "job"
                    ? "Job number is the reference"
                    : "e.g. site request / BOQ ref"
                }
                className="w-full bg-white border border-[#D4D4D8] rounded-lg px-2.5 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none disabled:bg-slate-50 disabled:text-[#A1A1AA]"
              />
            </div>
            <div>
              <label className="block text-[10px] font-mono text-[#71717A] mb-1">Requested By</label>
              <div className="text-xs font-semibold text-[#18181B] py-1.5 truncate">
                {editingPr ? editingPr.requestedBy : autoRequisitionerName}
              </div>
            </div>
          </div>

          {/* 1. Requisition Target Selection (Site / Store / Job) */}
          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
            <label className="block text-[11px] font-mono font-semibold uppercase tracking-wider text-[#3F3F46]">
              Requisition Target Destination (Site / Store / Job Selection) *
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => setTargetType("store")}
                className={`flex items-start gap-2.5 p-2.5 rounded-lg border text-left transition-all ${
                  targetType === "store"
                    ? "bg-[#0D7A5F]/10 border-[#0D7A5F] text-[#0D7A5F] shadow-xs"
                    : "bg-white border-[#E4E4E7] text-[#71717A] hover:border-slate-300"
                }`}
              >
                <Boxes className="w-4 h-4 mt-0.5 text-[#0D7A5F]" />
                <div>
                  <div className="text-xs font-semibold text-[#18181B]">Store / Warehouse</div>
                  <div className="text-[10px] text-[#71717A]">General inventory & restocking</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setTargetType("job")}
                className={`flex items-start gap-2.5 p-2.5 rounded-lg border text-left transition-all ${
                  targetType === "job"
                    ? "bg-[#0D7A5F]/10 border-[#0D7A5F] text-[#0D7A5F] shadow-xs"
                    : "bg-white border-[#E4E4E7] text-[#71717A] hover:border-slate-300"
                }`}
              >
                <Briefcase className="w-4 h-4 mt-0.5 text-[#0D7A5F]" />
                <div>
                  <div className="text-xs font-semibold text-[#18181B]">Job Order</div>
                  <div className="text-[10px] text-[#71717A]">Direct maintenance / repair job</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setTargetType("site")}
                className={`flex items-start gap-2.5 p-2.5 rounded-lg border text-left transition-all ${
                  targetType === "site"
                    ? "bg-[#0D7A5F]/10 border-[#0D7A5F] text-[#0D7A5F] shadow-xs"
                    : "bg-white border-[#E4E4E7] text-[#71717A] hover:border-slate-300"
                }`}
              >
                <MapPin className="w-4 h-4 mt-0.5 text-[#0D7A5F]" />
                <div>
                  <div className="text-xs font-semibold text-[#18181B]">Project / Client Site</div>
                  <div className="text-[10px] text-[#71717A]">Specific field installation site</div>
                </div>
              </button>
            </div>

            {/* Sub-selectors depending on targetType */}
            {targetType === "store" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-slate-200">
                <div>
                  <label className="block text-[10px] font-mono text-[#71717A] mb-1">
                    Select Warehouse / Store *
                  </label>
                  <SearchableSelect
                    value={selectedStore}
                    onChange={(val) => setSelectedStore(val)}
                    options={[
                      { value: "Central Warehouse", label: "Central Warehouse (Workshop St, Gulberg)" },
                      { value: "Workshop Spares Store", label: "Workshop Spares Store" },
                      { value: "Regional Spares Depot", label: "Regional Spares Depot" },
                      { value: "Mobile Van Inventory", label: "Mobile Van Inventory" },
                      { value: "CUSTOM", label: "+ Enter Custom Store Name..." },
                    ]}
                    placeholder="Select Warehouse / Store"
                  />
                </div>
                {selectedStore === "CUSTOM" && (
                  <div>
                    <label className="block text-[10px] font-mono text-[#71717A] mb-1">
                      Custom Store Name *
                    </label>
                    <input
                      type="text"
                      required
                      value={customStore}
                      onChange={(e) => setCustomStore(e.target.value)}
                      placeholder="e.g. Faisalabad Spares Branch"
                      className="w-full bg-white border border-[#0D7A5F] rounded-lg px-2.5 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                    />
                  </div>
                )}
              </div>
            )}

            {targetType === "job" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-slate-200">
                <div>
                  <label className="block text-[10px] font-mono text-[#71717A] mb-1">
                    Select Active Job *
                  </label>
                  <SearchableSelect
                    value={selectedJobNumber}
                    onChange={(val) => setSelectedJobNumber(val)}
                    options={[
                      ...jobs.map((j) => ({
                        value: j.jobNumber,
                        label: `${j.jobNumber} — ${j.customer?.name || "Job"}`,
                        subLabel: formatJobType(j.jobType),
                      })),
                      { value: "CUSTOM", label: "+ Enter Custom Job Number..." },
                    ]}
                    placeholder="-- Choose Job --"
                  />
                </div>
                {selectedJobNumber === "CUSTOM" && (
                  <div>
                    <label className="block text-[10px] font-mono text-[#71717A] mb-1">
                      Manual Job Number *
                    </label>
                    <input
                      type="text"
                      required
                      value={customJobNumber}
                      onChange={(e) => setCustomJobNumber(e.target.value)}
                      placeholder="e.g. JOB-2026-9999"
                      className="w-full bg-white border border-[#0D7A5F] rounded-lg px-2.5 py-1.5 text-xs text-[#18181B] font-mono focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                    />
                  </div>
                )}
              </div>
            )}

            {targetType === "site" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-slate-200">
                <div>
                  <label className="block text-[10px] font-mono text-[#71717A] mb-1">
                    Select Project / Client Site
                  </label>
                  <SearchableSelect
                    value={selectedProjectId || selectedSite}
                    onChange={(val) => {
                      if (val === "CUSTOM") {
                        setSelectedProjectId("");
                        setSelectedSite("CUSTOM");
                      } else {
                        setSelectedProjectId(val);
                        setSelectedSite("");
                      }
                    }}
                    options={[
                      ...projects.map((proj) => ({
                        value: proj.id,
                        label: `${proj.projectNumber} — ${proj.name}`,
                        subLabel: proj.customer?.name || proj.status,
                      })),
                      { value: "CUSTOM", label: "+ Enter Custom Site..." },
                    ]}
                    placeholder="-- Choose Project --"
                  />
                </div>
                {selectedSite === "CUSTOM" && (
                  <div>
                    <label className="block text-[10px] font-mono text-[#71717A] mb-1">
                      Custom Site Name / Address *
                    </label>
                    <input
                      type="text"
                      required
                      value={customSite}
                      onChange={(e) => setCustomSite(e.target.value)}
                      placeholder="Site name / address"
                      className="w-full bg-white border border-[#0D7A5F] rounded-lg px-2.5 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 2. Dates, Priority & Issue-From Warehouse */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                Date Required *
              </label>
              <DateField
                required
                value={dateRequired}
                onChange={(e) => setDateRequired(e.target.value)}
                className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                Priority
              </label>
              <SearchableSelect
                value={priority}
                onChange={(val) => setPriority(val)}
                options={[
                  { value: "Low", label: "Low" },
                  { value: "Normal", label: "Normal" },
                  { value: "High", label: "High" },
                  { value: "Urgent", label: "🚨 Urgent (Field Blocker)", badge: "High Priority" },
                ]}
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                Issue From Warehouse / Store
              </label>
              <SearchableSelect
                value={department}
                onChange={(val) => setDepartment(val)}
                options={[
                  { value: "Central Warehouse", label: "Central Warehouse" },
                  { value: "Workshop Spares Store", label: "Workshop Spares Store" },
                  { value: "Regional Spares Depot", label: "Regional Spares Depot" },
                  { value: "Mobile Van Inventory", label: "Mobile Van Inventory" },
                  { value: "CUSTOM", label: "+ Enter Custom Store..." },
                ]}
                placeholder="Select warehouse / store"
              />
              {department === "CUSTOM" && (
                <input
                  type="text"
                  required
                  value={customDepartment}
                  onChange={(e) => setCustomDepartment(e.target.value)}
                  placeholder="Custom store name"
                  className="mt-1.5 w-full bg-white border border-[#0D7A5F] rounded-lg px-2.5 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                />
              )}
            </div>
          </div>

          {/* 4. Line Items Builder (NO PRICING) */}
          <div className="space-y-2 pt-1">
            <div className="flex items-center justify-between">
              <div>
                <span className="text-xs font-bold text-[#18181B] flex items-center gap-1.5">
                  Requisition Material Items ({items.length})
                </span>
                <span className="text-[10px] text-[#71717A]">
                  Specification only — pricing will be assigned during PO issuance
                </span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={handleAddItem}
                  className="inline-flex items-center gap-1 text-[11px] text-[#0D7A5F] hover:text-[#0A624C] font-semibold"
                >
                  <Plus className="w-3.5 h-3.5" /> Add line
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setItems([
                      ...items,
                      ...Array.from({ length: 5 }, () => ({
                        productId: "",
                        itemCode: "",
                        description: "",
                        quantity: 1,
                        unit: "unit",
                      })),
                    ])
                  }
                  className="inline-flex items-center gap-1 text-[11px] text-[#0D7A5F] hover:text-[#0A624C] font-semibold"
                >
                  <Plus className="w-3.5 h-3.5" /> Add 5 lines
                </button>
              </div>
            </div>

            <div className="space-y-2.5">
              {items.map((it, idx) => (
                <div
                  key={idx}
                  className="p-3 bg-[#F8FAFC] border border-[#EDEDED] rounded-xl space-y-2 relative"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
                    {/* Catalog Product Link */}
                    <div className="sm:col-span-5">
                      <label className="block text-[10px] font-mono text-[#71717A] mb-0.5">
                        Catalog Product (Optional)
                      </label>
                      <SearchableSelect
                        value={it.productId}
                        onChange={(val) => handleProductSelect(idx, val)}
                        options={[
                          { value: "", label: "-- Custom Non-Catalog Item --" },
                          ...products.map((p) => ({
                            value: p.id,
                            label: p.name,
                            subLabel: p.sku,
                            badge: p.unit,
                          })),
                        ]}
                        placeholder="Search product..."
                        clearable
                      />
                    </div>

                    {/* Description */}
                    <div
                      className="sm:col-span-5"
                      data-field-invalid={
                        prSubmitAttempted && itemNeedsDetail(it) ? "true" : undefined
                      }
                    >
                      <label className="block text-[10px] font-mono text-[#71717A] mb-0.5">
                        Item Description & Specs *
                      </label>
                      <input
                        type="text"
                        value={it.description}
                        onChange={(e) =>
                          handleItemChange(idx, "description", e.target.value)
                        }
                        className={cn(
                          "w-full bg-white border border-[#D4D4D8] rounded-lg px-2.5 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none",
                          prSubmitAttempted && itemNeedsDetail(it) && INVALID_FIELD_CLS
                        )}
                        placeholder="Specification / model / brand"
                      />
                      {prSubmitAttempted && itemNeedsDetail(it) && (
                        <FieldErrorText>
                          Provide a description or select a product for this item.
                        </FieldErrorText>
                      )}
                    </div>

                    {/* Quantity */}
                    <div className="sm:col-span-1">
                      <label className="block text-[10px] font-mono text-[#71717A] mb-0.5">
                        Qty *
                      </label>
                      <input
                        type="number"
                        min="0.1"
                        step="any"
                        required
                        value={it.quantity}
                        onChange={(e) =>
                          handleItemChange(idx, "quantity", Number(e.target.value))
                        }
                        className="w-full bg-white border border-[#D4D4D8] rounded-lg px-2 py-1.5 text-xs text-[#18181B] font-mono font-bold focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                      />
                    </div>

                    {/* Unit */}
                    <div className="sm:col-span-1">
                      <label className="block text-[10px] font-mono text-[#71717A] mb-0.5">
                        Unit
                      </label>
                      <input
                        type="text"
                        value={it.unit}
                        onChange={(e) =>
                          handleItemChange(idx, "unit", e.target.value)
                        }
                        className="w-full bg-white border border-[#D4D4D8] rounded-lg px-2 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                        placeholder="pcs"
                      />
                    </div>
                  </div>

                  {items.length > 1 && (
                    <div className="flex items-center justify-end pt-1 border-t border-[#EDEDED]">
                      <button
                        type="button"
                        onClick={() => handleRemoveItem(idx)}
                        className="text-rose-600 hover:text-rose-700 text-[10px] flex items-center gap-1 font-semibold"
                      >
                        <Trash2 className="w-3 h-3" /> Remove Item
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* 4. Notes */}
          <div className="pt-1">
            <label className="block text-[11px] font-mono text-[#71717A] mb-1">
              Notes
            </label>
            <textarea
              rows={3}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="w-full bg-white border border-[#D4D4D8] rounded-lg p-2.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
              placeholder="Justification, site contact, delivery instructions..."
            />
          </div>

          {/* 5. Attachments */}
          <div className="pt-1">
            <label className="block text-[11px] font-mono text-[#71717A] mb-1">
              Attachments (JPG / PNG / WebP / PDF, max about 1.5 MB each)
            </label>
            <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-dashed border-[#D4D4D8] text-xs font-semibold text-[#3F3F46] hover:bg-[#F4F4F5] cursor-pointer transition">
              <Paperclip className="w-3.5 h-3.5 text-[#0D7A5F]" />
              Upload files
              <input
                type="file"
                multiple
                accept="image/jpeg,image/png,image/webp,application/pdf"
                className="hidden"
                onChange={(e) => {
                  handleAttachmentFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
            {attachmentError && (
              <div className="mt-1.5 text-[11px] text-rose-700">{attachmentError}</div>
            )}
            {formAttachments.length > 0 && (
              <ul className="mt-2 space-y-1">
                {formAttachments.map((a, idx) => (
                  <li
                    key={`${a.name}-${idx}`}
                    className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-[#F8FAFC] border border-[#EDEDED] rounded-lg text-xs"
                  >
                    <span className="truncate text-[#18181B]">
                      {a.name}
                      <span className="text-[#A1A1AA] font-mono text-[10px] ml-2">
                        {Math.max(1, Math.round(a.size / 1024))} KB
                      </span>
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove ${a.name}`}
                      onClick={() =>
                        setFormAttachments(formAttachments.filter((_, i) => i !== idx))
                      }
                      className="text-rose-600 hover:text-rose-700 shrink-0"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </form>
      </SideDrawer>

      {/* ========================================================================= */}
      {/* CONVERT MULTIPLE OR SINGLE PRs TO PO MODAL (WHERE PRICES ARE ENTERED)     */}
      {/* ========================================================================= */}
      <SideDrawer
        isOpen={showConvertModal && prsToConvert.length > 0}
        onClose={() => setShowConvertModal(false)}
        title={
          <div className="flex items-center gap-2">
            <ShoppingCart className="w-4 h-4 text-[#0D7A5F]" />
            <span className="font-bold text-[#18181B] text-sm">
              Generate Purchase Order from {prsToConvert.length} Requisition(s)
            </span>
          </div>
        }
        subtitle="Consolidated PO creation: Assign supplier and agree commercial unit prices for requested items."
        width="max-w-3xl"
        footer={
          <div className="flex items-center justify-between w-full">
            <div className="text-xs">
              <span className="text-[#71717A]">Net Order Value: </span>
              <span className="font-bold font-mono text-emerald-800 text-sm">
                {formatCurrency(calculatedPoSubtotal)}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowConvertModal(false)}
                className="px-4 py-2 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-[#F4F4F5]"
              >
                Cancel
              </button>
              <button
                type="submit"
                form="convert-po-form"
                disabled={isSubmitting || poPricingItems.length === 0}
                className="px-5 py-2 rounded-lg bg-[#0D7A5F] hover:bg-[#0B6851] text-xs font-bold text-white shadow-2xs transition disabled:opacity-50"
              >
                {isSubmitting ? "Generating PO..." : `Issue Purchase Order (${formatCurrency(calculatedPoSubtotal)})`}
              </button>
            </div>
          </div>
        }
      >
        <form id="convert-po-form" onSubmit={handleGeneratePoSubmit} className="space-y-4 pb-8 text-[#18181B]">
          {/* Linked PRs Badges */}
          <div className="p-3 bg-purple-50/70 border border-purple-200 rounded-xl space-y-1.5">
            <span className="text-[10px] font-mono uppercase tracking-wider text-purple-800 font-bold block">
              Consolidated Requisitions:
            </span>
            <div className="flex flex-wrap gap-1.5">
              {prsToConvert.map((pr) => (
                <span
                  key={pr.id}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-mono font-bold bg-white text-purple-700 border border-purple-300"
                >
                  {pr.prNumber}
                  <span className="text-[10px] text-[#71717A]">
                    ({pr.site || pr.department})
                  </span>
                </span>
              ))}
            </div>
          </div>

          {/* Vendor & Delivery Date */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                Select Supplier / Vendor *
              </label>
              <SearchableSelect
                value={convertVendorId}
                onChange={(val) => setConvertVendorId(val)}
                options={vendors
                  .filter((v) => v.status === "Active")
                  .map((v) => ({
                    value: v.id,
                    label: v.name,
                    subLabel: `${v.vendorCode || ""} · Terms: ${v.paymentTerms || "Net 30"}`,
                  }))}
                placeholder="-- Choose Vendor --"
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                PO Contract Type
              </label>
              <SearchableSelect
                value={convertPoType}
                onChange={(val) => setConvertPoType(val as any)}
                options={[
                  { value: "standard", label: "Standard PO" },
                  { value: "blanket", label: "Blanket / Framework PO" },
                  { value: "service", label: "Service PO" },
                ]}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                Agreed Delivery Date
              </label>
              <DateField
                value={convertDeliveryDate}
                onChange={(e) => setConvertDeliveryDate(e.target.value)}
                className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
              />
            </div>
          </div>

          {/* Pricing Table */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[#18181B]">
                Price Assignment & Qty Confirmation ({poPricingItems.length} items)
              </span>
              <span className="text-[10px] text-[#71717A]">
                Uncheck items you do not wish to include in this specific PO
              </span>
            </div>

            <div className="border border-[#EDEDED] rounded-xl overflow-hidden shadow-2xs">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#F8FAFC] text-[#71717A] font-mono text-[10px] uppercase border-b border-[#EDEDED]">
                  <tr>
                    <th className="py-2.5 px-2 text-center w-8">Inc</th>
                    <th className="py-2.5 px-3">Item Description</th>
                    <th className="py-2.5 px-3">Source PR</th>
                    <th className="py-2.5 px-3 text-right">Quantity</th>
                    <th className="py-2.5 px-3 text-right w-44">Agreed Unit Rate (PKR) *</th>
                    <th className="py-2.5 px-3 text-right">Line Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EDEDED] text-[#18181B]">
                  {poPricingItems.map((it, idx) => {
                    const included = it.selected !== false;
                    return (
                    <tr key={idx} className={included ? "hover:bg-[#F8FAFC]" : "opacity-50 bg-slate-50"}>
                      <td className="py-2.5 px-2 text-center">
                        <input
                          type="checkbox"
                          checked={included}
                          onChange={() => togglePoPricingItem(idx)}
                          className="accent-[#0D7A5F]"
                        />
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-semibold text-[#18181B]">{it.description}</div>
                        {it.itemCode && (
                          <span className="text-[10px] font-mono text-[#A1A1AA]">
                            SKU: {it.itemCode}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-purple-700 font-semibold">
                        {it.prNumber}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <input
                          type="number"
                          min="0"
                          step="any"
                          disabled={!included}
                          value={it.quantity}
                          onChange={(e) => handlePoItemQtyChange(idx, Number(e.target.value))}
                          className="w-20 text-right bg-white border border-[#D4D4D8] rounded px-2 py-1 text-xs font-mono font-bold disabled:bg-slate-100"
                        />
                        <span className="text-[10px] text-[#71717A] ml-1">{it.unit}</span>
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <input
                          type="number"
                          min="0"
                          step="any"
                          required={included}
                          disabled={!included}
                          value={it.unitCost}
                          onChange={(e) => handlePoItemPriceChange(idx, Number(e.target.value))}
                          placeholder="Rate in PKR"
                          className="w-36 text-right bg-white border border-[#0D7A5F] rounded px-2.5 py-1 text-xs font-mono font-bold focus:ring-1 focus:ring-[#0D7A5F] outline-none disabled:bg-slate-100"
                        />
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-800">
                        {formatCurrency((Number(it.unitCost) || 0) * (Number(it.quantity) || 0))}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Subtotal Display */}
          <div className="p-3.5 bg-emerald-50/70 border border-emerald-200 rounded-xl flex items-center justify-between text-xs">
            <div>
              <span className="text-[#18181B] font-semibold block">
                Total Order Value (Net Payable):
              </span>
              <span className="text-[10px] text-[#71717A] font-mono">
                Includes {poPricingItems.filter((x) => x.selected !== false).length} line items from {prsToConvert.length} PRs
              </span>
            </div>
            <span className="text-lg font-black font-mono text-emerald-800">
              {formatCurrency(calculatedPoSubtotal)}
            </span>
          </div>
        </form>
      </SideDrawer>

      {/* ========================================================================= */}
      {/* PR DETAILS DRAWER (NO PRICING DISPLAYED)                                  */}
      {/* ========================================================================= */}
      {selectedPr && (
        <SideDrawer
          isOpen={!!selectedPr}
          onClose={() => setSelectedPr(null)}
          title={
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm font-bold text-slate-800">
                {selectedPr.prNumber}
              </span>
              <ProcurementStatusBadge status={selectedPr.status} />
              <span className="text-[10px] font-mono font-bold uppercase text-[#71717A]">
                {selectedPr.priority || "Normal"} priority
              </span>
            </div>
          }
          subtitle={`Raised by ${selectedPr.requestedBy} · ${formatDateTime(selectedPr.createdAt)}${selectedPr.dateRequired ? ` · Required by ${new Date(selectedPr.dateRequired).toLocaleDateString("en-GB", { timeZone: "Asia/Karachi" })}` : ""}`}
          width="max-w-3xl"
          footer={
            <div className="flex flex-wrap items-center gap-2 w-full">
              <button
                type="button"
                onClick={() => setSelectedPr(null)}
                className="h-8 px-3 rounded-lg border border-[#EDEDED] text-xs font-semibold text-slate-600 hover:bg-slate-50"
              >
                Close
              </button>
              {canEditPr(selectedPr.status) && canCreatePr && (
                <button
                  type="button"
                  onClick={() => handleOpenEditModal(selectedPr)}
                  className="h-8 px-3 rounded-lg border border-[#EDEDED] text-xs font-semibold text-slate-700 hover:bg-slate-100 inline-flex items-center gap-1.5 transition shadow-2xs"
                >
                  <Edit3 className="w-3.5 h-3.5 text-slate-600" /> Edit
                </button>
              )}
              {(selectedPr.status === "draft" || selectedPr.status === "rejected") && canSubmitPr && (
                <button
                  type="button"
                  onClick={() => handleUpdateStatus("submitted")}
                  disabled={isSubmitting}
                  className={CTA_PRIMARY + " h-8"}
                >
                  <Send className="w-3.5 h-3.5" /> Submit
                </button>
              )}
              {selectedPr.status === "submitted" && canApprovePr && (
                <>
                  <button
                    type="button"
                    onClick={() => setShowRejectModal(true)}
                    disabled={isSubmitting}
                    className="h-8 px-3 rounded-lg border border-red-200 text-xs font-semibold text-red-700 hover:bg-red-50"
                  >
                    Reject
                  </button>
                  <button
                    type="button"
                    onClick={() => handleUpdateStatus("approved")}
                    disabled={isSubmitting}
                    className={CTA_PRIMARY + " h-8"}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" /> Approve
                  </button>
                </>
              )}
              {(selectedPr.status === "approved" || selectedPr.status === "partially_converted") && (
                <>
                  {onNavigateToRfq && canManageRfq && (
                    <button
                      type="button"
                      onClick={() => {
                        const pr = selectedPr;
                        setSelectedPr(null);
                        onNavigateToRfq(pr);
                      }}
                      className="h-8 px-3 rounded-lg border border-[#EDEDED] text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      Source via RFQ
                    </button>
                  )}
                  {canCreatePo && (
                    <button
                      type="button"
                      onClick={() => openPoGenerationModal([selectedPr])}
                      disabled={isSubmitting}
                      className={CTA_PRIMARY + " h-8"}
                    >
                      Convert to PO
                    </button>
                  )}
                </>
              )}
              <a
                href={`mailto:?subject=${encodeURIComponent(`Purchase Requisition ${selectedPr.prNumber}`)}&body=${encodeURIComponent(
                  `Purchase Requisition ${selectedPr.prNumber}\nStatus: ${selectedPr.status}\nRequested by: ${selectedPr.requestedBy}\nTarget: ${selectedPr.site || "—"}\nRequired by: ${selectedPr.dateRequired ? new Date(selectedPr.dateRequired).toLocaleDateString("en-GB", { timeZone: "Asia/Karachi" }) : "—"}\nItems:\n${(selectedPr.items || []).map((it: any) => `- ${it.description} × ${it.quantity} ${it.unit || ""}`).join("\n")}`
                )}`}
                className="h-8 px-3 rounded-lg border border-[#EDEDED] text-xs font-semibold text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5"
              >
                <Mail className="w-3.5 h-3.5" /> Send Email
              </a>
              <button
                type="button"
                onClick={() => setPrintablePr(selectedPr)}
                className="h-8 px-3 rounded-lg border border-[#EDEDED] text-xs font-semibold text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5" /> Preview / Download PDF
              </button>
              <button
                type="button"
                onClick={() => setPrintablePr(selectedPr)}
                className="h-8 px-3 rounded-lg border border-[#EDEDED] text-xs font-semibold text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5"
              >
                <Printer className="w-3.5 h-3.5" /> Print
              </button>
              <div className="relative ml-auto">
                <button
                  type="button"
                  onClick={() => setMoreMenuOpen(!moreMenuOpen)}
                  className="h-8 px-3 rounded-lg border border-[#EDEDED] text-xs font-semibold text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5"
                >
                  More <ChevronDown className="w-3.5 h-3.5" />
                </button>
                {moreMenuOpen && (
                  <div className="absolute bottom-full right-0 mb-1.5 w-48 bg-white border border-[#E4E4E7] rounded-lg shadow-lg py-1 z-20">
                    {canDuplicatePr(selectedPr.status) && canCreatePr && (
                      <button
                        type="button"
                        disabled={isSubmitting}
                        className="w-full text-left px-3 py-1.5 text-xs text-[#3F3F46] hover:bg-[#F4F4F5] inline-flex items-center gap-2"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          handleDuplicatePr(selectedPr);
                        }}
                      >
                        <Copy className="w-3.5 h-3.5" /> Duplicate
                      </button>
                    )}
                    {canVoidPr(selectedPr.status) && canCreatePr && (
                      <button
                        type="button"
                        disabled={isSubmitting}
                        className="w-full text-left px-3 py-1.5 text-xs text-rose-700 hover:bg-rose-50 inline-flex items-center gap-2"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          setShowVoidConfirm(true);
                        }}
                      >
                        <Ban className="w-3.5 h-3.5" /> Make Void
                      </button>
                    )}
                    <button
                      type="button"
                      className="w-full text-left px-3 py-1.5 text-xs text-[#3F3F46] hover:bg-[#F4F4F5] inline-flex items-center gap-2"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setPrintablePr(selectedPr);
                      }}
                    >
                      <Download className="w-3.5 h-3.5" /> Preview / Download PDF
                    </button>
                    <button
                      type="button"
                      className="w-full text-left px-3 py-1.5 text-xs text-[#3F3F46] hover:bg-[#F4F4F5] inline-flex items-center gap-2"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setPrintablePr(selectedPr);
                      }}
                    >
                      <Printer className="w-3.5 h-3.5" /> Print
                    </button>
                  </div>
                )}
              </div>
            </div>
          }
        >
          <div className="space-y-4">
            {/* Detail tabs */}
            <div className="flex items-center gap-1 border-b border-[#EDEDED]">
              {([
                ["details", "Details"],
                ["activity", "Activity Logs"],
                ["references", "References"],
                ["attachments", `Attachments (${parsePrAttachments(selectedPr.attachments).length})`],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setDetailTab(key)}
                  className={cn(
                    "px-3 py-2 text-xs whitespace-nowrap border-b-2 -mb-px transition-all font-medium",
                    detailTab === key
                      ? "border-[#0D7A5F] text-[#0D7A5F] font-bold"
                      : "border-transparent text-slate-600 hover:text-slate-900"
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            {detailTab === "details" && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="p-3 bg-[#F8FAFC] rounded-xl border border-[#EDEDED] text-xs space-y-1">
                    <span className="block text-[10px] font-mono uppercase font-bold text-[#71717A]">
                      Requisition Origin & Department
                    </span>
                    <div className="font-bold text-[#18181B]">{selectedPr.requestedBy}</div>
                    <div className="text-[#71717A]">
                      Target: <strong className="text-[#18181B]">{selectedPr.site || "—"}</strong>
                    </div>
                    <div className="text-[#71717A]">
                      Issue From: <strong className="text-[#18181B]">{selectedPr.department || "—"}</strong>
                    </div>
                    {selectedPr.projectCode && (
                      <div className="text-[#71717A]">
                        Reference: <strong className="text-[#18181B] font-mono">{selectedPr.projectCode}</strong>
                      </div>
                    )}
                  </div>
                  <div className="p-3 bg-[#F8FAFC] rounded-xl border border-[#EDEDED] text-xs space-y-1">
                    <span className="block text-[10px] font-mono uppercase font-bold text-[#71717A]">
                      Operational Justification & Schedule
                    </span>
                    <div className="text-[#71717A]">
                      Required By:{" "}
                      <strong className="text-[#18181B] font-mono">
                        {selectedPr.dateRequired
                          ? new Date(selectedPr.dateRequired).toLocaleDateString("en-GB", { timeZone: "Asia/Karachi" })
                          : "—"}
                      </strong>
                    </div>
                    <div className="text-[#71717A]">
                      Delivery Place: <strong className="text-[#18181B]">{selectedPr.site || "—"}</strong>
                    </div>
                    <div className="text-[#71717A]">
                      Notes: <span className="text-[#18181B]">{selectedPr.notes || "—"}</span>
                    </div>
                  </div>
                </div>

                <div className="space-y-2">
                  <span className="text-xs font-bold text-[#18181B]">
                    Itemized Material Specifications ({selectedPr.items?.length || 0})
                  </span>
                  <div className="border border-[#EDEDED] rounded-xl overflow-hidden">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-[#F8FAFC] text-[#71717A] font-mono text-[10px] uppercase border-b border-[#EDEDED]">
                        <tr>
                          <th className="py-2 px-3">#</th>
                          <th className="py-2 px-3">Item Specification / Description</th>
                          <th className="py-2 px-3">Delivery Site</th>
                          <th className="py-2 px-3 text-right">Requested Qty</th>
                          <th className="py-2 px-3 text-right">Est. Unit Rate</th>
                          <th className="py-2 px-3 text-right">Est. Total</th>
                          <th className="py-2 px-3 text-right">PO Conversion</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#EDEDED] text-[#18181B]">
                        {selectedPr.items?.map((it: any, idx: number) => (
                          <tr key={it.id}>
                            <td className="py-2.5 px-3 font-mono text-[#A1A1AA]">{idx + 1}</td>
                            <td className="py-2.5 px-3">
                              <div className="font-semibold text-[#18181B]">{it.description}</div>
                              {it.itemCode && (
                                <span className="text-[10px] font-mono text-[#A1A1AA]">
                                  Part #: {it.itemCode}
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-[#71717A]">{selectedPr.site || "—"}</td>
                            <td className="py-2.5 px-3 text-right font-mono font-bold">
                              {it.quantity} {it.unit}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-[#71717A]">
                              {it.estimatedPrice > 0 ? formatCurrency(it.estimatedPrice) : "—"}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-bold">
                              {it.estimatedPrice > 0
                                ? formatCurrency(it.estimatedPrice * it.quantity)
                                : "—"}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-[11px]">
                              {it.convertedQuantity > 0 ? (
                                <span className="text-emerald-700 font-bold">
                                  {it.convertedQuantity} ordered
                                </span>
                              ) : (
                                <span className="text-[#A1A1AA]">Pending PO</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr className="bg-[#F8FAFC] border-t border-[#EDEDED] font-bold text-[#18181B]">
                          <td className="py-2.5 px-3" colSpan={3}>
                            Total Quantity
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono">
                            {(selectedPr.items || []).reduce(
                              (sum: number, it: any) => sum + (Number(it.quantity) || 0),
                              0
                            )}
                          </td>
                          <td className="py-2.5 px-3" colSpan={3} />
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                  <p className="text-[10px] text-[#A1A1AA]">
                    Specification only — pricing is assigned at PO stage.
                  </p>
                </div>

                <div className="p-3 bg-[#F8FAFC] rounded-xl border border-[#EDEDED] text-[11px] text-[#71717A] space-y-1">
                  <span className="font-bold text-[#18181B] uppercase tracking-wide block text-[10px]">
                    Procurement & Audit Guidelines
                  </span>
                  <p>• Purchase Requisitions require verification against current inventory balances prior to RFQ or PO issuance.</p>
                  <p>• Once approved, this requisition authorizes the procurement team to initiate commercial vendor negotiations.</p>
                </div>

                <div className="grid grid-cols-3 gap-6 pt-4 border-t border-[#EDEDED] text-center text-xs">
                  <div>
                    <div className="border-b border-[#D4D4D8] pb-1 mb-1 font-mono font-semibold text-[#18181B]">
                      {selectedPr.requestedBy}
                    </div>
                    <span className="text-[10px] font-bold text-[#71717A] uppercase">Requested By</span>
                  </div>
                  <div>
                    <div className="border-b border-[#D4D4D8] pb-1 mb-1 font-mono font-semibold text-[#18181B]">
                      {["approved", "partially_converted", "converted_to_po"].includes(selectedPr.status)
                        ? selectedPr.approvedBy || "Approved"
                        : selectedPr.status === "rejected"
                          ? selectedPr.rejectedBy || "Rejected"
                          : "Pending Approval"}
                    </div>
                    <span className="text-[10px] font-bold text-[#71717A] uppercase">Approved By</span>
                  </div>
                  <div>
                    <div className="border-b border-[#D4D4D8] pb-1 mb-1 font-mono text-[#A1A1AA]">&nbsp;</div>
                    <span className="text-[10px] font-bold text-[#71717A] uppercase">Procurement</span>
                  </div>
                </div>

                {selectedPr.rejectionReason && (
                  <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800">
                    <span className="block text-[10px] font-mono text-rose-600 mb-1">
                      Rejection Reason:
                    </span>
                    <p>{selectedPr.rejectionReason}</p>
                  </div>
                )}
              </div>
            )}

            {detailTab === "activity" && (
              <div className="space-y-2">
                {activityLoading ? (
                  <p className="text-xs text-[#71717A] py-6 text-center">Loading activity…</p>
                ) : activityLogs.length === 0 ? (
                  <ProcurementEmptyState
                    title="No activity recorded yet"
                    description="Actions on this requisition (saved, submitted, approved, voided, duplicated) will appear here."
                  />
                ) : (
                  <ul className="space-y-0">
                    {activityLogs.map((log) => (
                      <li key={log.id} className="flex gap-3 py-2.5 border-b border-[#F4F4F5] last:border-0">
                        <History className="w-3.5 h-3.5 text-[#0D7A5F] mt-0.5 shrink-0" />
                        <div className="text-xs">
                          <div className="text-[#18181B]">{log.action}</div>
                          <div className="text-[10px] text-[#A1A1AA] font-mono mt-0.5">
                            {formatDateTime(log.createdAt)} · {log.actorName}
                            {log.actorRole ? ` (${log.actorRole})` : ""}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {detailTab === "references" && (
              <div className="space-y-3">
                {(() => {
                  const pos = selectedPr.purchaseOrders || [];
                  const rfqs = (selectedPr.rfqLinks || []).map((l: any) => l.rfq).filter(Boolean);
                  const grns = pos.flatMap((po: any) => po.goodsReceipts || []);
                  const bills = pos.flatMap((po: any) => po.supplierInvoices || []);
                  if (pos.length === 0 && rfqs.length === 0) {
                    return (
                      <ProcurementEmptyState
                        title="No linked documents yet"
                        description="Purchase orders, RFQs, goods receipts, and supplier bills created from this requisition will appear here."
                      />
                    );
                  }
                  return (
                    <>
                      {rfqs.length > 0 && (
                        <div>
                          <span className="text-[10px] font-mono uppercase font-bold text-[#71717A]">RFQs</span>
                          <ul className="mt-1.5 space-y-1">
                            {rfqs.map((rfq: any) => (
                              <li key={rfq.id} className="flex items-center justify-between px-3 py-2 bg-[#F8FAFC] border border-[#EDEDED] rounded-lg text-xs">
                                <span className="inline-flex items-center gap-2">
                                  <Link2 className="w-3.5 h-3.5 text-[#0D7A5F]" />
                                  <span className="font-mono font-bold">{rfq.rfqNumber}</span>
                                  <span className="text-[#71717A] truncate">{rfq.title}</span>
                                </span>
                                <ProcurementStatusBadge status={rfq.status} />
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {pos.length > 0 && (
                        <div>
                          <span className="text-[10px] font-mono uppercase font-bold text-[#71717A]">Purchase Orders</span>
                          <ul className="mt-1.5 space-y-1">
                            {pos.map((po: any) => (
                              <li key={po.id} className="flex items-center justify-between px-3 py-2 bg-[#F8FAFC] border border-[#EDEDED] rounded-lg text-xs">
                                <span className="inline-flex items-center gap-2">
                                  <Link2 className="w-3.5 h-3.5 text-[#0D7A5F]" />
                                  <span className="font-mono font-bold">{po.poNumber}</span>
                                  {po.totalAmount != null && (
                                    <span className="text-[#71717A] font-mono">{formatCurrency(po.totalAmount)}</span>
                                  )}
                                </span>
                                <ProcurementStatusBadge status={po.status} />
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {grns.length > 0 && (
                        <div>
                          <span className="text-[10px] font-mono uppercase font-bold text-[#71717A]">Goods Receipts</span>
                          <ul className="mt-1.5 space-y-1">
                            {grns.map((grn: any) => (
                              <li key={grn.id} className="flex items-center justify-between px-3 py-2 bg-[#F8FAFC] border border-[#EDEDED] rounded-lg text-xs">
                                <span className="inline-flex items-center gap-2">
                                  <Link2 className="w-3.5 h-3.5 text-[#0D7A5F]" />
                                  <span className="font-mono font-bold">{grn.grnNumber}</span>
                                  <span className="text-[#71717A] font-mono text-[10px]">
                                    {grn.receivedDate ? formatDateTime(grn.receivedDate) : ""}
                                  </span>
                                </span>
                                <ProcurementStatusBadge status={grn.status} />
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {bills.length > 0 && (
                        <div>
                          <span className="text-[10px] font-mono uppercase font-bold text-[#71717A]">Supplier Bills</span>
                          <ul className="mt-1.5 space-y-1">
                            {bills.map((bill: any) => (
                              <li key={bill.id} className="flex items-center justify-between px-3 py-2 bg-[#F8FAFC] border border-[#EDEDED] rounded-lg text-xs">
                                <span className="inline-flex items-center gap-2">
                                  <Link2 className="w-3.5 h-3.5 text-[#0D7A5F]" />
                                  <span className="font-mono font-bold">{bill.invoiceNumber}</span>
                                </span>
                                <ProcurementStatusBadge status={bill.matchStatus} />
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            )}

            {detailTab === "attachments" && (
              <div className="space-y-3">
                {parsePrAttachments(selectedPr.attachments).length === 0 ? (
                  <ProcurementEmptyState
                    title="No attachments"
                    description="Specifications, drawings, or site photos attached to this requisition will appear here."
                  />
                ) : (
                  <ul className="space-y-1.5">
                    {parsePrAttachments(selectedPr.attachments).map((a, idx) => (
                      <li
                        key={`${a.name}-${idx}`}
                        className="flex items-center justify-between gap-2 px-3 py-2 bg-[#F8FAFC] border border-[#EDEDED] rounded-lg text-xs"
                      >
                        <span className="truncate text-[#18181B]">
                          {a.name}
                          <span className="text-[#A1A1AA] font-mono text-[10px] ml-2">
                            {Math.max(1, Math.round((a.size || 0) / 1024))} KB
                            {a.uploadedBy ? ` · ${a.uploadedBy}` : ""}
                          </span>
                        </span>
                        <span className="flex items-center gap-2 shrink-0">
                          <a
                            href={a.dataUrl}
                            download={a.name}
                            className="inline-flex items-center gap-1 text-[#0D7A5F] font-semibold hover:underline"
                          >
                            <Download className="w-3.5 h-3.5" /> Download
                          </a>
                          {(canCreatePr || canApprovePr) && selectedPr.status !== "void" && (
                            <button
                              type="button"
                              aria-label={`Remove ${a.name}`}
                              disabled={isSubmitting}
                              onClick={() =>
                                handleSaveAttachments(
                                  selectedPr,
                                  parsePrAttachments(selectedPr.attachments).filter((_, i) => i !== idx)
                                )
                              }
                              className="text-rose-600 hover:text-rose-700"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {(canCreatePr || canApprovePr) && selectedPr.status !== "void" && (
                  <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-dashed border-[#D4D4D8] text-xs font-semibold text-[#3F3F46] hover:bg-[#F4F4F5] cursor-pointer transition">
                    <Paperclip className="w-3.5 h-3.5 text-[#0D7A5F]" />
                    Upload files
                    <input
                      type="file"
                      multiple
                      accept="image/jpeg,image/png,image/webp,application/pdf"
                      className="hidden"
                      onChange={(e) => {
                        const files = e.target.files;
                        e.target.value = "";
                        if (!files || files.length === 0) return;
                        const existing = parsePrAttachments(selectedPr.attachments);
                        const incoming = Array.from(files);
                        if (existing.length + incoming.length > PR_ATTACHMENT_MAX_FILES) {
                          toast.error(`At most ${PR_ATTACHMENT_MAX_FILES} attachments per requisition.`);
                          return;
                        }
                        const collected: PrAttachment[] = [];
                        let pending = incoming.length;
                        for (const file of incoming) {
                          if (!(PR_ATTACHMENT_TYPES as readonly string[]).includes(file.type)) {
                            toast.error(`'${file.name}' must be a JPG, PNG, WebP, or PDF file.`);
                            return;
                          }
                          if (file.size > 1_500_000) {
                            toast.error(`'${file.name}' is too large (max about 1.5 MB per file).`);
                            return;
                          }
                          const reader = new FileReader();
                          reader.onload = () => {
                            collected.push({
                              name: file.name,
                              type: file.type,
                              size: file.size,
                              dataUrl: String(reader.result || ""),
                              uploadedBy: autoRequisitionerName,
                              uploadedAt: new Date().toISOString(),
                            });
                            pending -= 1;
                            if (pending === 0) {
                              handleSaveAttachments(selectedPr, [...existing, ...collected]);
                            }
                          };
                          reader.onerror = () => toast.error(`Could not read '${file.name}'.`);
                          reader.readAsDataURL(file);
                        }
                      }}
                    />
                  </label>
                )}
              </div>
            )}
          </div>
        </SideDrawer>
      )}

      {/* Void confirmation */}
      <SideDrawer
        isOpen={showVoidConfirm && !!selectedPr}
        onClose={() => setShowVoidConfirm(false)}
        title={
          <div className="flex items-center gap-2 text-rose-600">
            <Ban className="w-4 h-4" />
            <span className="font-bold text-sm">Make Requisition Void</span>
          </div>
        }
        subtitle={selectedPr ? `${selectedPr.prNumber} will be withdrawn and can no longer be submitted or approved.` : ""}
        width="max-w-md"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setShowVoidConfirm(false)}
              className="px-3 py-1.5 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-[#F4F4F5]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={async () => {
                setShowVoidConfirm(false);
                await handleUpdateStatus("void");
              }}
              className="px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs font-bold text-white shadow disabled:opacity-50"
            >
              Make Void
            </button>
          </div>
        }
      >
        <p className="text-xs text-[#71717A] pt-2">
          The requisition stays on record as void with its full activity trail. Use Duplicate
          first if you need a fresh draft with the same items.
        </p>
      </SideDrawer>

      <SideDrawer
        isOpen={showRejectModal}
        onClose={() => setShowRejectModal(false)}
        title={
          <div className="flex items-center gap-2 text-rose-600">
            <AlertTriangle className="w-4 h-4" />
            <span className="font-bold text-sm">Reject Purchase Requisition</span>
          </div>
        }
        subtitle="Provide formal reason for returning / rejecting this request"
        width="max-w-md"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setShowRejectModal(false)}
              className="px-3 py-1.5 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-[#F4F4F5]"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => handleUpdateStatus("rejected", rejectReason)}
              className="px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs font-bold text-white shadow"
            >
              Confirm Rejection
            </button>
          </div>
        }
      >
        <div className="space-y-3 pt-2">
          <p className="text-[11px] text-[#71717A]">
            Provide formal reason for rejection (material already available, duplicate, budget limit):
          </p>
          <textarea
            rows={4}
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            className="w-full bg-white border border-[#D4D4D8] rounded-lg p-2.5 text-xs text-[#18181B] focus:ring-1 focus:ring-rose-500 outline-none"
            placeholder="Material already available in central stock / Duplicate request..."
          />
        </div>
      </SideDrawer>

      {/* FORMAL PRINTABLE PURCHASE REQUISITION DRAWER */}
      <SideDrawer
        isOpen={!!printablePr}
        onClose={() => setPrintablePr(null)}
        title={
          <div className="flex items-center gap-2">
            <Printer className="w-4 h-4 text-[#0D7A5F]" />
            <span className="font-bold text-[#18181B] text-sm">
              Purchase Requisition Document • {printablePr?.prNumber}
            </span>
          </div>
        }
        subtitle="Official commercial letterhead & requisition verification"
        width="max-w-4xl"
        footer={
          <div className="flex items-center justify-between w-full">
            <button
              type="button"
              onClick={() => setPrintablePr(null)}
              className="px-4 py-2 border border-[#D4D4D8] rounded-lg text-xs text-[#71717A] hover:bg-[#F4F4F5]"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => printDocument("#printable-purchase-requisition", `Purchase_Requisition_${printablePr?.prNumber}`)}
              className="inline-flex items-center gap-1.5 bg-[#0D7A5F] hover:bg-[#0B6851] text-white px-4 py-2 rounded-lg text-xs font-bold shadow-2xs"
            >
              <Printer className="w-3.5 h-3.5" /> Print / Save PDF
            </button>
          </div>
        }
      >
        {printablePr && (
          <PurchaseRequisitionDocument
            pr={printablePr}
            onClose={() => setPrintablePr(null)}
            hideCosts={!canApprovePr && !canCreatePo && currentRole === "storekeeper"}
          />
        )}
      </SideDrawer>
    </div>
  );
}
