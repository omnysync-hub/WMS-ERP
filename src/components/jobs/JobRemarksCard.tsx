"use client";

import React from "react";
import {
  Wrench,
  AlertCircle,
  CheckCircle2,
  Banknote,
  Package,
  Camera,
  Layers,
  FileText,
  Tag,
} from "lucide-react";

import { useRole } from "@/contexts/RoleContext";
import { formatCurrency } from "@/lib/utils";

interface JobRemarksCardProps {
  remarks?: string | null;
  className?: string;
  showCustomerPayment?: boolean;
  showUnusedStockReason?: boolean;
  showFieldExecution?: boolean;
  showPhotosCard?: boolean;
  showPrimaryDiagnosis?: boolean;
  /** Render the card (with an explicit empty state) even when no remarks
   *  were recorded — the accountant must see that diagnosis/work notes are
   *  missing, not wonder whether the section failed to load. */
  showWhenEmpty?: boolean;
  /** Technician / timestamp context shown under the header. */
  meta?: Array<{ label: string; value?: string | null }>;
}

export interface ParsedEquipment {
  type: string;
  brand?: string;
  model?: string;
  quantity?: number;
  unitPrice?: number;
  total?: number;
}

export interface ParsedRemarks {
  equipment?: ParsedEquipment;
  equipments?: ParsedEquipment[];
  primaryDiagnosis?: string;
  fieldExecution?: string;
  customerPayment?: string;
  unusedStockReason?: string;
  proofPhotos?: string;
  otherLines: string[];
}

export function parseJobRemarks(rawRemarks?: string | null): ParsedRemarks {
  if (!rawRemarks || !rawRemarks.trim()) {
    return { otherLines: [] };
  }

  // 1. Sanitize string, fix mojibake â€¢ -> •
  const clean = rawRemarks
    .replace(/\u00e2\u20ac\u00a2|â€¢/g, " • ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  let remainder = clean;
  const equipments: ParsedEquipment[] = [];

  // 2. Extract [Equipment: ... | Brand: ... | Model: ... | Qty: ... | UnitPrice: ... | Total: ...]
  const equipRegex =
    /\[Equipment:\s*([^|\]]+?)(?:\s*\|\s*Brand:\s*([^|\]]+?))?(?:\s*\|\s*Model:\s*([^|\]]+?))?(?:\s*\|\s*Qty:\s*([0-9.]+))?(?:\s*\|\s*UnitPrice:\s*([0-9.]+))?(?:\s*\|\s*Total:\s*([0-9.]+))?\]/gi;

  let match: RegExpExecArray | null;
  while ((match = equipRegex.exec(remainder)) !== null) {
    const rawType = match[1]?.trim() || "HVAC Unit";
    const rawBrand = match[2]?.trim();
    const rawModel = match[3]?.trim();
    const rawQty = match[4] ? parseFloat(match[4]) : undefined;
    const rawUnitPrice = match[5] ? parseFloat(match[5]) : undefined;
    const rawTotal = match[6]
      ? parseFloat(match[6])
      : rawQty !== undefined && rawUnitPrice !== undefined
      ? rawQty * rawUnitPrice
      : undefined;

    equipments.push({
      type: rawType,
      brand: rawBrand && rawBrand !== "Unspecified" ? rawBrand : undefined,
      model: rawModel && rawModel !== "Standard" ? rawModel : undefined,
      quantity: rawQty,
      unitPrice: rawUnitPrice,
      total: rawTotal,
    });
  }

  // Remove all equipment tags from remainder text
  if (equipments.length > 0) {
    remainder = remainder.replace(equipRegex, "").trim();
  }

  const equipment = equipments[0];

  // 3. Split on the known completion labels. A value runs until the next
  // known label, so "|" or "•" typed inside a diagnosis/work note is kept
  // in full instead of truncating the note into stray fragments.
  const labelRe =
    /(Field Work Execution|Customer Payment|Unused Stock Reason|Proof photos)\s*:/gi;
  const labelMatches = [...remainder.matchAll(labelRe)];
  let fieldExecution: string | undefined;
  let customerPayment: string | undefined;
  let unusedStockReason: string | undefined;
  let proofPhotos: string | undefined;
  const primaryParts: string[] = [];
  const otherLines: string[] = [];
  const stripSep = (v: string) => v.replace(/^[\s|•]+|[\s|•]+$/g, "").trim();

  if (labelMatches.length === 0) {
    const text = stripSep(remainder);
    if (text) primaryParts.push(text);
  } else {
    const head = stripSep(remainder.slice(0, labelMatches[0].index));
    if (head) primaryParts.push(head);
    labelMatches.forEach((m, i) => {
      const valueStart = (m.index || 0) + m[0].length;
      const valueEnd =
        i + 1 < labelMatches.length ? labelMatches[i + 1].index : remainder.length;
      const value = stripSep(remainder.slice(valueStart, valueEnd));
      if (!value) return;
      const label = m[1].toLowerCase();
      if (label === "field work execution") {
        fieldExecution = fieldExecution ? `${fieldExecution}\n${value}` : value;
      } else if (label === "customer payment") {
        customerPayment = customerPayment ? `${customerPayment}\n${value}` : value;
      } else if (label === "unused stock reason") {
        unusedStockReason = unusedStockReason ? `${unusedStockReason}\n${value}` : value;
      } else if (label === "proof photos") {
        proofPhotos = value;
      }
    });
  }

  const primaryDiagnosis = primaryParts.join(" · ").trim() || undefined;

  return {
    equipment,
    equipments,
    primaryDiagnosis,
    fieldExecution,
    customerPayment,
    unusedStockReason,
    proofPhotos,
    otherLines,
  };
}

export default function JobRemarksCard({
  remarks,
  className = "",
  showCustomerPayment,
  showUnusedStockReason,
  showFieldExecution,
  showPhotosCard: propShowPhotosCard,
  showPrimaryDiagnosis,
  showWhenEmpty,
  meta,
}: JobRemarksCardProps) {
  const { activeRole, currentRole, currentPersona, hasPermission } = useRole();
  const effectiveRole = (activeRole || currentRole || currentPersona?.role || "").toLowerCase();
  const isStorekeeper = effectiveRole === "storekeeper" || effectiveRole.includes("store");
  const isRestrictedRole = ["dispatcher", "call_center"].includes(effectiveRole);

  const canSeePrimaryDiagnosis =
    showPrimaryDiagnosis !== undefined ? showPrimaryDiagnosis : !isStorekeeper;

  const canSeeFieldExecution =
    showFieldExecution !== undefined ? showFieldExecution : !isStorekeeper;

  const canSeePayment =
    showCustomerPayment !== undefined
      ? showCustomerPayment
      : hasPermission("jobs.view_financials") && !isRestrictedRole;

  const canSeeUnusedStock =
    showUnusedStockReason !== undefined ? showUnusedStockReason : !isRestrictedRole;

  const canSeePhotosCard =
    propShowPhotosCard !== undefined ? propShowPhotosCard : !isStorekeeper;

  if ((!remarks || !remarks.trim()) && !showWhenEmpty) {
    return null;
  }

  const parsed = parseJobRemarks(remarks);
  const showPrimaryDiagnosisCard = Boolean(parsed.primaryDiagnosis && canSeePrimaryDiagnosis);
  const showPaymentCard = Boolean(parsed.customerPayment && canSeePayment);
  const showUnusedStockCard = Boolean(parsed.unusedStockReason && canSeeUnusedStock);
  const showPhotosCard = Boolean(parsed.proofPhotos && canSeePhotosCard);
  const showFieldExecutionCard = Boolean(parsed.fieldExecution && canSeeFieldExecution);

  const hasStructuredData =
    Boolean(parsed.equipment) ||
    showPrimaryDiagnosisCard ||
    showFieldExecutionCard ||
    showPaymentCard ||
    showUnusedStockCard ||
    showPhotosCard ||
    parsed.otherLines.length > 0;

  // If remarks only consisted of hidden segments and nothing else is
  // visible, return null — unless the caller asked for the empty state.
  if (!hasStructuredData && !showWhenEmpty) {
    return null;
  }
  const visibleMeta = (meta || []).filter((m) => m.value);

  return (
    <div
      className={`bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden ${className}`}
    >
      {/* Header */}
      <div className="px-4 py-3 bg-[#FAFAFA] border-b border-[#E4E4E7] flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-6 h-6 rounded-md bg-emerald-50 border border-emerald-200 flex items-center justify-center text-[#0D7A5F]">
            <FileText className="w-3.5 h-3.5" />
          </div>
          <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
            Problem Diagnosis & Work Notes
          </h3>
        </div>
      </div>

      <div className="p-4 sm:p-5 space-y-4">
        {visibleMeta.length > 0 && (
          <p className="text-[11px] text-[#71717A] flex flex-wrap gap-x-3 gap-y-1">
            {visibleMeta.map((m) => (
              <span key={m.label}>
                {m.label}: <strong className="text-[#3F3F46]">{m.value}</strong>
              </span>
            ))}
          </p>
        )}
        {!hasStructuredData && (
          <p className="text-xs font-medium text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5">
            No problem diagnosis or work notes were recorded for this job yet.
          </p>
        )}
        {/* Equipment Specifications Bar */}
        {parsed.equipments && parsed.equipments.length > 0 && (
          <div className="bg-[#FAFAFA] border border-[#E4E4E7] rounded-xl p-3.5 space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-[#71717A] uppercase tracking-wider">
                <Layers className="w-3.5 h-3.5 text-[#0D7A5F]" />
                Target Equipment & Asset Profile ({parsed.equipments.length}{" "}
                {parsed.equipments.length === 1 ? "unit / item" : "units / items"})
              </div>
              {!isStorekeeper && parsed.equipments.some((e) => (e.total && e.total > 0) || (e.unitPrice && e.unitPrice > 0)) && (
                <span className="text-xs font-mono font-extrabold text-[#0D7A5F] bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md">
                  Equipment Total: {formatCurrency(parsed.equipments.reduce((sum, e) => sum + (e.total ?? (e.quantity ?? 1) * (e.unitPrice ?? 0)), 0))}
                </span>
              )}
            </div>

            <div className="space-y-2.5">
              {parsed.equipments.map((eq, idx) => {
                const lineQty = eq.quantity ?? 1;
                const lineRate = eq.unitPrice;
                const lineTotal =
                  eq.total ?? (lineRate !== undefined ? lineQty * lineRate : undefined);

                return (
                  <div
                    key={idx}
                    className="bg-white p-3 rounded-lg border border-[#E4E4E7] space-y-2 shadow-2xs"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      <div>
                        <span className="text-[10px] uppercase font-bold text-[#71717A] block">
                          Equipment Category {parsed.equipments!.length > 1 ? `#${idx + 1}` : ""}
                        </span>
                        <span className="text-xs font-bold text-[#18181B] mt-0.5 block">
                          {eq.type}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] uppercase font-bold text-[#71717A] block">
                          Brand / Manufacturer
                        </span>
                        <span className="text-xs font-bold text-[#18181B] mt-0.5 block">
                          {eq.brand || "Standard"}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] uppercase font-bold text-[#71717A] block">
                          Model / Series
                        </span>
                        <span className="text-xs font-bold text-[#18181B] mt-0.5 block">
                          {eq.model || "Unspecified"}
                        </span>
                      </div>
                    </div>

                    {(lineQty > 1 || (!isStorekeeper && (lineRate !== undefined || lineTotal !== undefined))) && (
                      <div className="flex items-center justify-between pt-2 border-t border-[#F4F4F5] text-xs">
                        <div className="flex items-center gap-3 text-[#71717A]">
                          <span>
                            Qty: <strong className="text-[#18181B]">{lineQty}</strong> units
                          </span>
                          {!isStorekeeper && lineRate !== undefined && lineRate > 0 && (
                            <span>
                              Rate:{" "}
                              <strong className="font-mono text-[#18181B]">
                                {formatCurrency(lineRate)}
                              </strong>
                            </span>
                          )}
                        </div>
                        {!isStorekeeper && lineTotal !== undefined && lineTotal > 0 && (
                          <div className="text-right">
                            <span className="text-[10px] text-[#71717A] mr-1.5 uppercase font-medium">
                              Line Total:
                            </span>
                            <span className="font-mono font-bold text-[#0D7A5F]">
                              {formatCurrency(lineTotal)}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Primary Diagnosis / Reported Issue (Hidden for Storekeeper) */}
        {showPrimaryDiagnosisCard && (
          <div className="bg-amber-50/60 border border-amber-200/80 rounded-xl p-4">
            <div className="flex items-center gap-1.5 text-[11px] font-bold text-amber-900 uppercase tracking-wider mb-1.5">
              <AlertCircle className="w-3.5 h-3.5 text-amber-600" />
              Primary Problem Diagnosis & Client Complaint
            </div>
            <p className="text-sm sm:text-base font-semibold text-[#18181B] leading-relaxed whitespace-pre-wrap break-words">
              {parsed.primaryDiagnosis}
            </p>
          </div>
        )}

        {/* Field Work Execution */}
        {showFieldExecutionCard && (
          <div className="bg-emerald-50/50 border border-emerald-200/80 rounded-xl p-4">
            <div className="flex items-center gap-1.5 text-[11px] font-bold text-emerald-900 uppercase tracking-wider mb-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
              Field Work Execution & Technical Resolution
            </div>
            <p className="text-sm font-medium text-[#18181B] leading-relaxed whitespace-pre-wrap break-words">
              {parsed.fieldExecution}
            </p>
          </div>
        )}

        {/* Operational & Settlement Badges / Cards */}
        {(showPaymentCard || showUnusedStockCard || showPhotosCard) && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
            {showPaymentCard && (
              <div className="bg-[#FAFAFA] border border-[#E4E4E7] rounded-lg p-3 flex items-start gap-2.5">
                <div className="p-1.5 rounded-md bg-emerald-50 text-[#0D7A5F] border border-emerald-200 shrink-0">
                  <Banknote className="w-4 h-4" />
                </div>
                <div>
                  <span className="text-[10px] uppercase font-bold text-[#71717A] block">
                    Customer Payment
                  </span>
                  <span className="text-xs font-mono font-bold text-emerald-700 mt-0.5 block">
                    {parsed.customerPayment}
                  </span>
                </div>
              </div>
            )}

            {showUnusedStockCard && (
              <div className="bg-[#FAFAFA] border border-[#E4E4E7] rounded-lg p-3 flex items-start gap-2.5">
                <div className="p-1.5 rounded-md bg-amber-50 text-amber-700 border border-amber-200 shrink-0">
                  <Package className="w-4 h-4" />
                </div>
                <div>
                  <span className="text-[10px] uppercase font-bold text-[#71717A] block">
                    Unused Stock Reason
                  </span>
                  <span className="text-xs font-medium text-[#18181B] mt-0.5 block">
                    {parsed.unusedStockReason}
                  </span>
                </div>
              </div>
            )}

            {showPhotosCard && (
              <div className="bg-[#FAFAFA] border border-[#E4E4E7] rounded-lg p-3 flex items-start gap-2.5">
                <div className="p-1.5 rounded-md bg-blue-50 text-blue-700 border border-blue-200 shrink-0">
                  <Camera className="w-4 h-4" />
                </div>
                <div>
                  <span className="text-[10px] uppercase font-bold text-[#71717A] block">
                    Field Proof Photos
                  </span>
                  <span className="text-xs font-bold text-[#18181B] mt-0.5 block">
                    {parsed.proofPhotos} {Number(parsed.proofPhotos) === 1 ? "photo" : "photos"} logged
                  </span>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Any Other Notes / Lines */}
        {parsed.otherLines.length > 0 && (
          <div className="space-y-2 pt-1">
            <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider block">
              Additional Technical Notes
            </span>
            <div className="space-y-1.5">
              {parsed.otherLines.map((line, idx) => (
                <div
                  key={idx}
                  className="p-3 bg-[#FAFAFA] border border-[#E4E4E7] rounded-lg text-xs font-medium text-[#27272A] flex items-start gap-2"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-[#0D7A5F] mt-1.5 shrink-0" />
                  <span>{line}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Fallback if no specific segments detected */}
        {!hasStructuredData && (
          <div className="p-3.5 bg-[#FAFAFA] border border-[#E4E4E7] rounded-lg text-sm font-medium text-[#18181B] leading-relaxed">
            {remarks}
          </div>
        )}
      </div>
    </div>
  );
}
