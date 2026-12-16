"use client";

/**
 * BranchBadge — read-only branch identity pill.
 * Shown to branch users (incl. branch admins) in the header instead of the
 * switcher: they are locked to their home branch, so this just tells them
 * which branch they are working in. Also reusable anywhere a branch needs a
 * compact label (tables, transfer rows, report headers).
 */
import React from "react";
import { Building2 } from "lucide-react";

export interface BranchBadgeBranch {
  code?: string | null;
  name?: string | null;
  isMain?: boolean | null;
}

interface BranchBadgeProps {
  branch?: BranchBadgeBranch | null;
  /** Fallbacks when no branch object is handy. */
  name?: string;
  code?: string;
  isMain?: boolean;
  className?: string;
  title?: string;
}

export default function BranchBadge({
  branch,
  name,
  code,
  isMain,
  className = "",
  title,
}: BranchBadgeProps) {
  const label = branch?.name || name || "Main Branch";
  const branchCode = branch?.code || code || null;
  const main = branch?.isMain ?? isMain ?? false;

  return (
    <span
      title={title || `You are working in ${label}${branchCode ? ` (${branchCode})` : ""}`}
      className={`inline-flex h-8 max-w-[220px] items-center gap-1.5 rounded-lg border border-[#D4D4D8] bg-[#F4F4F5] px-2.5 text-xs font-semibold text-[#18181B] ${className}`}
    >
      <Building2 className="h-3.5 w-3.5 shrink-0 text-[#0D7A5F]" />
      <span className="truncate">{label}</span>
      {branchCode && (
        <span className="shrink-0 rounded bg-white px-1 py-px font-mono text-[10px] font-bold text-[#71717A] border border-[#E4E4E7]">
          {branchCode}
        </span>
      )}
      {main && (
        <span className="shrink-0 rounded-full border border-emerald-200 bg-emerald-50 px-1.5 py-px text-[10px] font-bold text-emerald-700">
          Main
        </span>
      )}
    </span>
  );
}
