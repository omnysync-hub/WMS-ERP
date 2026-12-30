"use client";

import React, { useState } from "react";
import { useRole } from "@/contexts/RoleContext";
import SideDrawer from "@/components/ui/SideDrawer";
import { formatCurrency, formatDate } from "@/lib/utils";
import {
  FolderKanban,
  Plus,
  Send,
  Calendar,
  CheckCircle2,
  Clock,
  AlertCircle,
  FileSpreadsheet,
  TrendingUp,
  Sparkles,
  Layers,
  ArrowRight,
  ShieldCheck,
  Trash2,
} from "lucide-react";

interface BOQChangeOrder {
  id: string;
  projectId: string;
  changeNumber: string;
  title: string;
  description?: string | null;
  requestedBy?: string | null;
  amountImpact: number;
  daysImpact: number;
  status: string;
  approvedAt?: string | null;
  createdAt: string;
}

interface BOQItem {
  id: string;
  itemCode: string;
  description: string;
  unit: string;
  plannedQty: number;
  unitRate: number;
  version?: number;
  changeOrderRef?: string | null;
}

interface ProjectChangeOrdersTabProps {
  projectId: string;
  projectNumber: string;
  projectName: string;
  currentRevision: number;
  changeOrders: BOQChangeOrder[];
  boqItems: BOQItem[];
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

export default function ProjectChangeOrdersTab({
  projectId,
  projectNumber,
  projectName,
  currentRevision,
  changeOrders,
  boqItems,
  onRefresh,
  showToast,
}: ProjectChangeOrdersTabProps) {
  const { hasPermission } = useRole();
  const canManageCO = hasPermission("projects.manage");
  const canApproveCO = hasPermission("projects.approve_change_order");
  const [showDrawer, setShowDrawer] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [requestedBy, setRequestedBy] = useState("Client Representative");
  const [amountImpact, setAmountImpact] = useState<number | string>(0);
  const [daysImpact, setDaysImpact] = useState<number | string>(0);
  const [newItems, setNewItems] = useState<
    Array<{ itemCode: string; description: string; unit: string; plannedQty: number; unitRate: number }>
  >([]);
  const [submitting, setSubmitting] = useState(false);

  function handleAddNewItemRow() {
    const used = new Set([
      ...boqItems.map((b) => String(b.itemCode || "").toUpperCase()),
      ...newItems.map((i) => i.itemCode.toUpperCase()),
    ]);
    let n = 1;
    while (used.has(`BOQ-VAR-${n}`)) n += 1;
    setNewItems([
      ...newItems,
      {
        itemCode: `BOQ-VAR-${n}`,
        description: "",
        unit: "unit",
        plannedQty: 1,
        unitRate: 0,
      },
    ]);
  }

  function handleItemChange(index: number, field: string, value: any) {
    const updated = [...newItems];
    updated[index] = { ...updated[index], [field]: value };
    setNewItems(updated);

    // Auto update total amount impact
    const calculated = updated.reduce(
      (sum, item) => sum + (Number(item.plannedQty) || 0) * (Number(item.unitRate) || 0),
      0
    );
    // Amount always follows the lines (incl. negative deduction lines).
    setAmountImpact(Math.round(calculated * 100) / 100);
  }

  function handleRemoveItemRow(index: number) {
    const updated = newItems.filter((_, i) => i !== index);
    setNewItems(updated);
    const calculated = updated.reduce(
      (sum, item) => sum + (Number(item.plannedQty) || 0) * (Number(item.unitRate) || 0),
      0
    );
    setAmountImpact(calculated);
  }

  const itemsTotal = Math.round(
    newItems.reduce((sum, i) => sum + (Number(i.plannedQty) || 0) * (Number(i.unitRate) || 0), 0) * 100
  ) / 100;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    if (!title.trim()) {
      showToast("Change order title is required.", "error");
      return;
    }
    if (!requestedBy.trim()) {
      showToast("Requested By is required.", "error");
      return;
    }
    for (const i of newItems) {
      const touched = i.description.trim() || Number(i.unitRate) !== 0 || Number(i.plannedQty) !== 1;
      if (!touched) continue;
      if (!i.description.trim()) {
        showToast(`Line ${i.itemCode} has qty/rate but no description.`, "error");
        return;
      }
      if (!(Number(i.plannedQty) > 0)) {
        showToast(`Line ${i.itemCode}: qty must be greater than 0 (use a negative rate for deductions).`, "error");
        return;
      }
    }
    const codes = newItems.filter((i) => i.description.trim()).map((i) => i.itemCode.trim().toUpperCase());
    if (new Set(codes).size !== codes.length) {
      showToast("Duplicate BOQ item codes in change order lines.", "error");
      return;
    }
    const hasItems = newItems.some((i) => i.description.trim());
    const amount = hasItems ? itemsTotal : Number(amountImpact) || 0;
    if (amount === 0) {
      showToast("Amount impact cannot be zero.", "error");
      return;
    }
    if (amount < 0 && !hasItems) {
      showToast("A negative (deduction) change order needs deduction lines with negative rates summing to the amount.", "error");
      return;
    }
    if (hasItems && amount < 0 && newItems.some((i) => i.description.trim() && Number(i.unitRate) > 0)) {
      showToast("Deduction change order lines must carry negative rates.", "error");
      return;
    }
    if (hasItems && amount > 0 && newItems.some((i) => i.description.trim() && Number(i.unitRate) < 0)) {
      showToast("Addition change order lines must carry positive rates.", "error");
      return;
    }
    if (!Number.isInteger(Number(daysImpact))) {
      showToast("Schedule impact must be a whole number of days (negative = acceleration).", "error");
      return;
    }

    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_change_order",
          projectId,
          title,
          description,
          requestedBy,
          amountImpact: amount,
          daysImpact: Math.trunc(Number(daysImpact) || 0),
          newBoqItems: newItems.filter((i) => i.description.trim()),
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to create change order.");

      showToast(`Change Order ${data.changeNumber} submitted for approval. Budget and BOQ update once a manager approves it.`, "success");
      setShowDrawer(false);
      setTitle("");
      setDescription("");
      setAmountImpact(0);
      setDaysImpact(0);
      setNewItems([]);
      onRefresh();
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function decideChangeOrder(changeOrderId: string, approve: boolean) {
    if (submitting) return;
    const co = changeOrders.find((c) => c.id === changeOrderId);
    if (co && !window.confirm(
      `${approve ? "Approve" : "Reject"} ${co.changeNumber} (${co.amountImpact < 0 ? "−" : "+"}${formatCurrency(Math.abs(co.amountImpact))}, ${co.daysImpact} days)?` +
        (approve ? ` Baseline moves from R${Math.max(0, currentRevision - 1)} to R${currentRevision}.` : "")
    )) return;
    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: approve ? "approve_change_order" : "reject_change_order", changeOrderId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to update change order.");
      showToast(
        approve
          ? `Change Order ${data.changeNumber} approved. Scope baseline updated to R${currentRevision}.`
          : `Change Order ${data.changeNumber} rejected.`,
        "success"
      );
      onRefresh();
    } catch (err: any) {
      showToast(err.message, "error");
    } finally {
      setSubmitting(false);
    }
  }

  const totalVariationsAmount = changeOrders
    .filter((co) => co.status === "approved")
    .reduce((sum, co) => sum + co.amountImpact, 0);

  return (
    <div className="space-y-6">
      {/* Overview Banner */}
      <div className="bg-white p-5 rounded-xl border border-[#E4E4E7] shadow-xs flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-bold text-[#18181B] min-w-0">BOQ Versioning & Change Orders</h3>
            <span className="text-xs font-mono font-bold px-2.5 py-0.5 rounded-full bg-purple-100 text-purple-800 border border-purple-200 shrink-0">
              Current Baseline: R{Math.max(0, currentRevision - 1)}
            </span>
          </div>
          <p className="text-xs text-[#71717A]">
            Audit history of contractual variation orders, client scope amendments, and approved budget adjustments.
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-3 self-end md:self-auto max-w-full">
          <div className="text-right">
            <div className="text-[10px] uppercase font-bold text-[#71717A]">Approved Variations</div>
            <div className={`text-sm font-bold ${totalVariationsAmount < 0 ? "text-red-700" : "text-emerald-700"}`}>
              {totalVariationsAmount < 0 ? "−" : "+"}{formatCurrency(Math.abs(totalVariationsAmount))}
            </div>
          </div>

          {!canManageCO && (
            <span className="text-[11px] text-[#71717A] italic">
              View only — creating a change order needs the projects.manage permission.
            </span>
          )}
          {canManageCO && (
          <button
            id="project-change-order-create"
            type="button"
            onClick={() => setShowDrawer(true)}
            className="flex items-center gap-1.5 px-3 py-2 bg-[#0D7A5F] hover:bg-[#0A634D] text-white rounded-lg text-xs font-bold transition shadow-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Create Change Order</span>
          </button>
          )}
        </div>
      </div>

      {/* Change Orders History List */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-xs font-bold text-[#52525B]">Approved Variation Orders Register</h4>
          <span className="text-xs text-[#71717A]">{changeOrders.length} Logged Variations</span>
        </div>

        {changeOrders.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <ShieldCheck className="w-8 h-8 text-[#A1A1AA] mx-auto" />
            <div className="text-xs font-bold text-[#18181B]">Initial Baseline Scope (R0)</div>
            <p className="text-xs text-[#71717A] max-w-sm mx-auto">
              No change orders or client variations have been registered yet for this project.
              {!canManageCO && " Creating one needs the projects.manage permission."}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#E4E4E7]">
            {changeOrders.map((co) => {
              const linkedItems = boqItems.filter((b) => b.changeOrderRef === co.changeNumber);
              return (
                <div key={co.id} className="p-4.5 hover:bg-[#FAFAFA] transition space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-bold px-2 py-0.5 rounded-md bg-purple-50 text-purple-700 border border-purple-200 shrink-0">
                          {co.changeNumber}
                        </span>
                        <span className="text-sm font-bold text-[#18181B] min-w-0 break-words">{co.title}</span>
                        {co.status === "approved" ? (
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                            Approved
                          </span>
                        ) : co.status === "rejected" ? (
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200">
                            Rejected
                          </span>
                        ) : (
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                              Pending approval
                            </span>
                            {canApproveCO && (<>
                            <button
                              type="button"
                              disabled={submitting}
                              onClick={() => decideChangeOrder(co.id, true)}
                              className="text-[10px] font-semibold px-2 py-0.5 rounded border border-emerald-300 text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              disabled={submitting}
                              onClick={() => decideChangeOrder(co.id, false)}
                              className="text-[10px] font-semibold px-2 py-0.5 rounded border border-red-300 text-red-700 hover:bg-red-50 disabled:opacity-50"
                            >
                              Reject
                            </button>
                            </>)}
                          </span>
                        )}
                      </div>
                      {co.description && (
                        <p className="text-xs text-[#71717A] break-words">{co.description}</p>
                      )}
                    </div>

                    <div className="text-right sm:text-right shrink-0">
                      <div className={`text-sm font-bold ${co.amountImpact < 0 ? "text-red-700" : "text-emerald-700"}`}>
                        {co.amountImpact < 0 ? "−" : "+"}{formatCurrency(Math.abs(co.amountImpact))}
                      </div>
                      <div className="text-[11px] text-[#71717A]">
                        {co.daysImpact > 0 ? `+${co.daysImpact} days schedule extension` : co.daysImpact < 0 ? `${co.daysImpact} days (acceleration)` : "Zero schedule delay"}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#71717A] break-words">
                    <span>Requested by: <strong className="text-[#18181B]">{co.requestedBy}</strong></span>
                    <span>•</span>
                    <span>{co.approvedAt ? `Approved: ${formatDate(co.approvedAt)}` : `Raised: ${formatDate(co.createdAt)}`}</span>
                    {linkedItems.length > 0 && (
                      <>
                        <span>•</span>
                        <span className="font-medium text-[#0D7A5F]">
                          {linkedItems.length} new BOQ line items added
                        </span>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* SideDrawer: Create Change Order */}
      <SideDrawer
        isOpen={showDrawer}
        onClose={() => setShowDrawer(false)}
        width="max-w-2xl"
        title={
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-purple-50 text-purple-700 flex items-center justify-center font-bold">
              <FolderKanban className="w-4 h-4" />
            </div>
            <div>
              <div className="text-sm font-bold text-[#18181B]">
                Issue Project Change Order (Variation)
              </div>
              <div className="text-xs text-[#71717A]">
                On approval, baseline moves from R{Math.max(0, currentRevision - 1)} to R{currentRevision}
              </div>
            </div>
          </div>
        }
        footer={
          <div className="flex flex-wrap items-center justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setShowDrawer(false)}
              className="px-3.5 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="change-order-form"
              disabled={submitting}
              className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A634D] text-white rounded-lg text-xs font-bold transition shadow-xs disabled:opacity-50"
            >
              {submitting ? "Submitting..." : "Submit for Approval"}
            </button>
          </div>
        }
      >
        <form id="change-order-form" onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Variation / Change Order Title
            </label>
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Additional Acoustic Attenuators & Fresh Air Louvers"
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Requested By / Client Auth
              </label>
              <input
                type="text"
                required
                value={requestedBy}
                onChange={(e) => setRequestedBy(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>

            <div>
              <label className="text-xs font-semibold text-[#52525B] block mb-1">
                Schedule Impact (Days, negative = acceleration)
              </label>
              <input
                type="number"
                step="1"
                value={daysImpact}
                onChange={(e) => setDaysImpact(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Net Budget Impact (PKR){newItems.some((i) => i.description.trim()) ? " — sum of lines below" : ""}
            </label>
            <input
              type="number"
              step="any"
              required
              readOnly={newItems.some((i) => i.description.trim())}
              title={newItems.some((i) => i.description.trim()) ? "Derived from the scope lines below" : "Manual amount (add lines for deductions)"}
              value={newItems.some((i) => i.description.trim()) ? itemsTotal : amountImpact}
              onChange={(e) => setAmountImpact(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-bold"
            />
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Detailed Justification / Site Instructions
            </label>
            <textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Client requested modification due to revised architectural layout..."
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
            />
          </div>

          {/* New Scope Items Section */}
          <div className="space-y-2 pt-2 border-t border-[#E4E4E7]">
            <div className="flex items-center justify-between">
              <label className="text-xs font-bold text-[#18181B]">
                New BOQ Scope Items (Optional)
              </label>
              <button
                type="button"
                onClick={handleAddNewItemRow}
                className="text-xs font-semibold text-[#0D7A5F] hover:underline flex items-center gap-1"
              >
                <Plus className="w-3 h-3" />
                <span>Add Item Row</span>
              </button>
            </div>

            {newItems.map((item, idx) => (
              <div key={idx} className="p-3 bg-[#FAFAFA] rounded-lg border border-[#E4E4E7] space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <input
                    type="text"
                    value={item.itemCode}
                    onChange={(e) => handleItemChange(idx, "itemCode", e.target.value)}
                    placeholder="Code"
                    className="w-28 min-w-0 shrink p-1.5 text-xs bg-white border border-[#D4D4D8] rounded font-mono font-bold text-[#0D7A5F]"
                  />
                  <input
                    type="text"
                    value={item.description}
                    onChange={(e) => handleItemChange(idx, "description", e.target.value)}
                    placeholder="Scope Description..."
                    className="grow min-w-0 p-1.5 text-xs bg-white border border-[#D4D4D8] rounded"
                  />
                  <button
                    type="button"
                    onClick={() => handleRemoveItemRow(idx)}
                    className="text-rose-500 hover:text-rose-700 p-1"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-2 text-xs">
                  <input
                    type="text"
                    value={item.unit}
                    onChange={(e) => handleItemChange(idx, "unit", e.target.value)}
                    placeholder="Unit (e.g. sq.m, pcs)"
                    className="w-full min-w-0 p-1.5 text-xs bg-white border border-[#D4D4D8] rounded"
                  />
                  <input
                    type="number"
                    min="0.01"
                    step="any"
                    value={item.plannedQty}
                    onChange={(e) => handleItemChange(idx, "plannedQty", e.target.value)}
                    placeholder="Qty"
                    className="w-full min-w-0 p-1.5 text-xs bg-white border border-[#D4D4D8] rounded"
                  />
                  <input
                    type="number"
                    step="any"
                    value={item.unitRate}
                    onChange={(e) => handleItemChange(idx, "unitRate", e.target.value)}
                    placeholder="Rate (negative = deduction)"
                    className="w-full min-w-0 p-1.5 text-xs bg-white border border-[#D4D4D8] rounded"
                  />
                </div>
              </div>
            ))}
          </div>
        </form>
      </SideDrawer>
    </div>
  );
}
