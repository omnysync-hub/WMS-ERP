"use client";

import React, { useEffect, useState } from "react";
import SideDrawer from "@/components/ui/SideDrawer";
import { formatCurrency } from "@/lib/utils";
import { pktDateString } from "@/lib/pktTime";
import {
  ShoppingCart,
  Send,
  Calendar,
  Building,
  AlertCircle,
  FileText,
  CheckCircle2,
  Clock,
  Layers,
  ArrowRight,
} from "lucide-react";
import DateField from "@/components/ui/DateField";
import { askConfirm } from "@/lib/dialog";

interface BOQItem {
  id: string;
  projectId: string;
  itemCode: string;
  description: string;
  unit: string;
  plannedQty: number;
  unitRate: number;
  costRate?: number;
  completedQty?: number;
  actualQty?: number;
  actualCost?: number;
  category?: string;
  status?: string;
}

interface ProjectProcurementDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  projectId: string;
  projectNumber: string;
  projectName: string;
  selectedItems: BOQItem[];
  onSuccess: (requisition: any) => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

export default function ProjectProcurementDrawer({
  isOpen,
  onClose,
  projectId,
  projectNumber,
  projectName,
  selectedItems,
  onSuccess,
  showToast,
}: ProjectProcurementDrawerProps) {
  const [requestedBy, setRequestedBy] = useState("HVAC Project Engineer");
  const [department, setDepartment] = useState("Project Execution");
  const [priority, setPriority] = useState<"Normal" | "Urgent">("Normal");
  const [dateRequired, setDateRequired] = useState(
    pktDateString(new Date(Date.now() + 7 * 86400000))
  );
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Fresh form per project/open — never carry another project's details.
  useEffect(() => {
    if (!isOpen) return;
    setRequestedBy("HVAC Project Engineer");
    setDepartment("Project Execution");
    setPriority("Normal");
    setDateRequired(pktDateString(new Date(Date.now() + 7 * 86400000)));
    setNotes("");
  }, [isOpen, projectId]);

  const rateOf = (item: BOQItem) => (item.costRate && item.costRate > 0 ? item.costRate : item.unitRate);
  const remainingOf = (item: BOQItem) =>
    item.plannedQty - Math.max(item.completedQty || 0, item.actualQty || 0);
  const totalEstimatedCost = selectedItems.reduce(
    (sum, item) => sum + item.plannedQty * rateOf(item),
    0
  );

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    if (!selectedItems.length) {
      showToast("No BOQ items selected for procurement.", "error");
      return;
    }
    if (!requestedBy.trim() || !department.trim()) {
      showToast("Requisitioner and department are required.", "error");
      return;
    }
    if (!dateRequired || dateRequired < pktDateString()) {
      showToast("Required date cannot be in the past.", "error");
      return;
    }
    const done = selectedItems.filter((i) => remainingOf(i) <= 0);
    if (done.length > 0) {
      showToast(`Already fully completed, cannot requisition: ${done.map((i) => i.itemCode).join(", ")}. Deselect them first.`, "error");
      return;
    }
    const partial = selectedItems.filter((i) => remainingOf(i) < i.plannedQty);
    if (partial.length > 0 && !(await askConfirm(
      `The requisition orders the FULL planned qty, not the remaining qty, for: ${partial.map((i) => `${i.itemCode} (planned ${i.plannedQty}, remaining ${remainingOf(i)})`).join("; ")}. Continue?`, { confirmLabel: "Order full quantity" }))) return;

    try {
      setSubmitting(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_requisition_from_boq",
          projectId,
          boqItemIds: selectedItems.map((i) => i.id),
          requestedBy: requestedBy.trim(),
          department: department.trim(),
          priority,
          dateRequired,
          notes,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to create requisition.");
      }

      showToast(`Purchase Requisition ${data.prNumber} generated successfully!`, "success");
      onSuccess(data);
      onClose();
    } catch (err: any) {
      showToast(err.message || "An error occurred while creating requisition.", "error");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <SideDrawer
      isOpen={isOpen}
      onClose={onClose}
      width="max-w-2xl"
      title={
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center font-bold shrink-0">
            <ShoppingCart className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-bold text-[#18181B] flex flex-wrap items-center gap-2">
              <span>Create Purchase Requisition</span>
              <span className="text-[11px] tabular-nums px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 shrink-0">
                Direct BOQ Link
              </span>
            </div>
            <div className="text-xs text-[#71717A] break-words">
              Project {projectNumber} • {projectName}
            </div>
          </div>
        </div>
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2 w-full">
          <div className="text-xs text-[#71717A] min-w-0 break-words">
            Selected: <span className="font-bold text-[#18181B]">{selectedItems.length} items</span> (
            <span className="font-semibold text-emerald-700">{formatCurrency(totalEstimatedCost)}</span>)
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 ml-auto">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] rounded-lg hover:bg-[#F4F4F5] transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="boq-procurement-form"
              disabled={submitting || selectedItems.length === 0}
              className="flex items-center gap-2 px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A634D] text-white rounded-lg text-xs font-bold transition shadow-xs disabled:opacity-50 max-w-full"
            >
              <Send className="w-3.5 h-3.5" />
              <span>{submitting ? "Generating PR..." : "Generate Purchase Requisition"}</span>
            </button>
          </div>
        </div>
      }
    >
      <form id="boq-procurement-form" onSubmit={handleSubmit} className="space-y-5">
        {/* Requisition Specs Header */}
        <div className="bg-linear-to-r from-emerald-50/60 to-teal-50/40 p-4 rounded-xl border border-emerald-100/80 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold text-emerald-900 min-w-0">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              <span>Direct Link to Procurement Module</span>
            </div>
            <span className="text-xs text-emerald-700 bg-white px-2 py-0.5 rounded-md border border-emerald-200 tabular-nums max-w-full break-words">
              Status: Draft Requisition
            </span>
          </div>
          <p className="text-xs text-emerald-800/80 leading-relaxed">
            This requisition will instantly sync to the **Procurement &gt; Requisitions** workflow, allowing the purchasing team to solicit vendor RFQ bids and convert directly to POs with budget tracking.
            It orders the <strong>full planned qty</strong> of each selected line (remaining qty shown for reference).
          </p>
        </div>

        {/* Selected BOQ Line Items Table */}
        <div className="space-y-2">
          <label className="text-xs font-bold text-[#18181B] flex flex-wrap items-center justify-between gap-2">
            <span>BOQ Schedule Items to Procure</span>
            <span className="text-xs text-[#71717A] font-normal">
              {selectedItems.length} selected
            </span>
          </label>
          <div className="border border-[#E4E4E7] rounded-xl overflow-x-auto max-w-full min-w-0 shadow-xs">
            <table className="w-full min-w-[560px] text-left border-collapse">
              <thead>
                <tr className="bg-[#FAFAFA] border-b border-[#E4E4E7] text-xs font-bold text-[#71717A]">
                  <th className="py-2.5 px-3 whitespace-nowrap">Item Code</th>
                  <th className="py-2.5 px-3">Description</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Planned / Remaining Qty</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Rate (cost if set, else BOQ sale rate)</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Est. Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7] text-xs">
                {selectedItems.map((item) => (
                  <tr key={item.id} className="hover:bg-[#F8FAFC]">
                    <td className="py-2.5 px-3 tabular-nums font-bold text-[#0D7A5F] whitespace-nowrap">{item.itemCode}</td>
                    <td className="py-2.5 px-3 text-[#18181B] max-w-[200px] truncate" title={item.description}>
                      {item.description}
                    </td>
                    <td className="py-2.5 px-3 text-right font-medium text-[#18181B] whitespace-nowrap">
                      {item.plannedQty} / {remainingOf(item)} <span className="text-[11px] text-[#71717A]">{item.unit}</span>
                      {remainingOf(item) <= 0 && <span className="block text-[11px] font-bold text-rose-700">Completed</span>}
                    </td>
                    <td className="py-2.5 px-3 text-right text-[#71717A] whitespace-nowrap">
                      {formatCurrency(rateOf(item))}
                      {!(item.costRate && item.costRate > 0) && <span className="block text-[11px]">sale rate</span>}
                    </td>
                    <td className="py-2.5 px-3 text-right font-bold text-[#18181B] whitespace-nowrap">
                      {formatCurrency(item.plannedQty * rateOf(item))}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="bg-[#F4F4F5] border-t border-[#E4E4E7] font-bold text-xs">
                  <td colSpan={4} className="py-2.5 px-3 text-right text-[#52525B]">
                    Total (full planned qty):
                  </td>
                  <td className="py-2.5 px-3 text-right text-emerald-800 whitespace-nowrap">
                    {formatCurrency(totalEstimatedCost)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>

        {/* Form Fields Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Requisitioner / Project Lead
            </label>
            <input
              type="text"
              required
              value={requestedBy}
              onChange={(e) => setRequestedBy(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
              placeholder="e.g. Engr. Hamza"
            />
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Cost Allocation / Department
            </label>
            <input
              type="text"
              required
              value={department}
              onChange={(e) => setDepartment(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
              placeholder="e.g. Commercial MEP Projects"
            />
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Procurement Priority
            </label>
            <select
              value={priority}
              onChange={(e) => setPriority(e.target.value as "Normal" | "Urgent")}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
            >
              <option value="Normal">Normal (Standard Lead Time)</option>
              <option value="Urgent">Urgent (Critical Site Dependency)</option>
            </select>
          </div>

          <div>
            <label className="text-xs font-semibold text-[#52525B] block mb-1">
              Site Delivery Required Date
            </label>
            <DateField
              required
              value={dateRequired}
              onChange={(e) => setDateRequired(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
            />
          </div>
        </div>

        <div>
          <label className="text-xs font-semibold text-[#52525B] block mb-1">
            Procurement Notes & Technical Specifications
          </label>
          <textarea
            rows={3}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
            placeholder="Special brand approvals (e.g. Daikin, York), certifications, or material testing requirements..."
          />
        </div>
      </form>
    </SideDrawer>
  );
}
