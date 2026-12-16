"use client";

/**
 * BranchSwitcher — header branch-scope control (multi-branch slice 04).
 *
 * Coordinator wiring: render <BranchSwitcher /> in the Topbar/header; it is
 * fully self-contained (fetches /api/branches, decides what to show).
 *
 *  - Super Admin (admin, no home branch): dropdown with "All Branches" plus
 *    every active branch. Picking one POSTs /api/branches/switch (server
 *    validates + sets the wms_branch cookie), mirrors the cookie
 *    client-side, then reloads so every screen re-resolves under the new
 *    scope.
 *  - Branch user / branch admin: no dropdown — a read-only BranchBadge with
 *    their own branch. They cannot switch, and the server would refuse.
 *  - Pre-migration / no branches / fetch failure: renders nothing, so the
 *    header never breaks before the branch tables exist.
 */
import React, { useEffect, useRef, useState } from "react";
import { Building2, Check, ChevronDown, Globe2, Loader2 } from "lucide-react";
import BranchBadge from "./BranchBadge";

export interface BranchOption {
  id: string;
  code: string;
  name: string;
  isMain: boolean;
  isActive: boolean;
}

interface BranchesResponse {
  branches: BranchOption[];
  isSuperAdmin: boolean;
  isBranchAdmin?: boolean;
  homeBranchId: string | null;
  currentBranchId: string | null; // branch id, "all", or null
}

export const BRANCH_COOKIE = "wms_branch";
export const ALL_BRANCHES = "all";

export function readBranchCookie(): string | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(/(?:^|;\s*)wms_branch=([^;]*)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function writeBranchCookie(value: string) {
  document.cookie = `${BRANCH_COOKIE}=${encodeURIComponent(value)}; path=/; max-age=${60 * 60 * 24 * 30}; samesite=lax`;
}

interface BranchSwitcherProps {
  className?: string;
}

export default function BranchSwitcher({ className = "" }: BranchSwitcherProps) {
  const [data, setData] = useState<BranchesResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [error, setError] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/branches", { headers: { Accept: "application/json" } })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((json) => {
        if (!cancelled) setData(json);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Close on outside click / Escape, matching Topbar menu behaviour.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (failed) return null;
  if (!data) {
    return (
      <span
        aria-label="Loading branch"
        className={`inline-flex h-8 w-[132px] animate-pulse items-center rounded-lg border border-[#E4E4E7] bg-[#F4F4F5] ${className}`}
      />
    );
  }
  if (!data.branches.length) return null;

  // Branch users are locked to their home branch: badge, never a dropdown.
  if (!data.isSuperAdmin) {
    const own =
      data.branches.find((b) => b.id === data.homeBranchId) ||
      data.branches.find((b) => b.id === data.currentBranchId) ||
      data.branches[0];
    return <BranchBadge branch={own} className={className} />;
  }

  const currentId = data.currentBranchId || readBranchCookie() || ALL_BRANCHES;
  const current =
    currentId === ALL_BRANCHES ? null : data.branches.find((b) => b.id === currentId) || null;
  const activeBranches = data.branches.filter((b) => b.isActive);

  const select = async (branchId: string) => {
    if (switching || branchId === currentId) {
      setOpen(false);
      return;
    }
    setSwitching(branchId);
    setError("");
    try {
      const res = await fetch("/api/branches/switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branchId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not switch branch.");
      writeBranchCookie(branchId);
      // Full reload: server components, caches and every API call must
      // re-resolve under the new branch scope.
      window.location.reload();
    } catch (err: any) {
      setError(err?.message || "Could not switch branch.");
      setSwitching(null);
    }
  };

  const rowClass = (selected: boolean) =>
    `flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition ${
      selected
        ? "bg-emerald-50 font-semibold text-[#18181B]"
        : "text-[#18181B] hover:bg-[#F4F4F5]"
    } disabled:opacity-50`;

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title="Branch scope — switch between All Branches and a single branch"
        className="inline-flex h-8 max-w-[240px] items-center gap-1.5 rounded-lg border border-[#D4D4D8] bg-white px-2.5 text-xs font-semibold text-[#18181B] shadow-2xs transition hover:bg-[#F4F4F5]"
      >
        {current ? (
          <Building2 className="h-3.5 w-3.5 shrink-0 text-[#0D7A5F]" />
        ) : (
          <Globe2 className="h-3.5 w-3.5 shrink-0 text-[#0D7A5F]" />
        )}
        <span className="truncate">{current ? current.name : "All Branches"}</span>
        {current && (
          <span className="shrink-0 rounded border border-[#E4E4E7] bg-[#F4F4F5] px-1 py-px font-mono text-[10px] font-bold text-[#71717A]">
            {current.code}
          </span>
        )}
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#71717A]" />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label="Select branch scope"
          className="absolute right-0 z-50 mt-1.5 w-64 overflow-hidden rounded-xl border border-[#E4E4E7] bg-white py-1 shadow-lg"
        >
          <p className="px-3 pb-1 pt-2 text-[10px] font-bold uppercase tracking-wider text-[#71717A]">
            Branch scope
          </p>
          <button
            type="button"
            role="option"
            aria-selected={currentId === ALL_BRANCHES}
            disabled={Boolean(switching)}
            onClick={() => select(ALL_BRANCHES)}
            className={rowClass(currentId === ALL_BRANCHES)}
          >
            <Globe2 className="h-3.5 w-3.5 shrink-0 text-[#0D7A5F]" />
            <span className="flex-1">
              All Branches
              <span className="block text-[10px] font-normal text-[#71717A]">
                Consolidated view across every branch
              </span>
            </span>
            {switching === ALL_BRANCHES ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#0D7A5F]" />
            ) : currentId === ALL_BRANCHES ? (
              <Check className="h-3.5 w-3.5 text-[#0D7A5F]" />
            ) : null}
          </button>

          <div className="mx-3 my-1 border-t border-[#E4E4E7]" />

          <div className="max-h-64 overflow-y-auto">
            {activeBranches.map((branch) => {
              const selected = currentId === branch.id;
              return (
                <button
                  key={branch.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={Boolean(switching)}
                  onClick={() => select(branch.id)}
                  className={rowClass(selected)}
                >
                  <Building2 className="h-3.5 w-3.5 shrink-0 text-[#0D7A5F]" />
                  <span className="min-w-0 flex-1 truncate">
                    {branch.name}
                    {branch.isMain && (
                      <span className="ml-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-1.5 py-px text-[10px] font-bold text-emerald-700">
                        Main
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] font-bold text-[#71717A]">
                    {branch.code}
                  </span>
                  {switching === branch.id ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#0D7A5F]" />
                  ) : selected ? (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[#0D7A5F]" />
                  ) : null}
                </button>
              );
            })}
            {activeBranches.length === 0 && (
              <p className="px-3 py-2 text-xs text-[#71717A]">No active branches yet.</p>
            )}
          </div>

          {error && (
            <p className="mx-3 mb-2 mt-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] font-medium text-rose-800">
              {error}
            </p>
          )}
          <p className="border-t border-[#E4E4E7] px-3 py-2 text-[10px] text-[#71717A]">
            Manage branches in Settings → Branches.
          </p>
        </div>
      )}
    </div>
  );
}
