"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ChevronDown,
  Plus,
  Download,
  Upload,
  MoreVertical,
} from "lucide-react";

export interface ViewVariant {
  label: string;
  count?: number;
  onClick?: () => void;
}

export interface BreadcrumbItem {
  label: string;
  href?: string;
}

interface PageHeaderProps {
  moduleName?: string;
  breadcrumbs?: BreadcrumbItem[];
  title?: string;
  subtitle?: React.ReactNode;
  badge?: React.ReactNode;
  currentView?: string;
  viewVariants?: ViewVariant[];
  primaryAction?: {
    label: string;
    onClick?: () => void;
    href?: string;
    icon?: React.ReactNode;
  };
  secondaryActions?: {
    label: string;
    icon?: React.ReactNode;
    onClick?: () => void;
    href?: string;
  }[];
  actions?: React.ReactNode;
  onExport?: () => void;
  onImport?: () => void;
  extraActions?: React.ReactNode;
  /** The calmer header: bigger name, no line under it, 36px buttons. */
  clean?: boolean;
  /** Rare page actions, kept under the 3 dots. */
  menuItems?: { label: string; onClick: () => void; danger?: boolean; disabled?: boolean }[];
}

export default function PageHeader({
  moduleName,
  breadcrumbs,
  title,
  subtitle,
  badge,
  currentView,
  viewVariants,
  primaryAction,
  secondaryActions,
  actions,
  onExport,
  onImport,
  extraActions,
  clean,
  menuItems,
}: PageHeaderProps) {
  const [isViewDropdownOpen, setIsViewDropdownOpen] = useState(false);
  const [isKebabOpen, setIsKebabOpen] = useState(false);
  const headerRef = useRef<HTMLDivElement>(null);

  // Close header menus on outside click or Escape (replaces the fixed
  // overlay, which could leave menus stuck open and swallowing clicks).
  useEffect(() => {
    if (!isViewDropdownOpen && !isKebabOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setIsViewDropdownOpen(false);
        setIsKebabOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setIsViewDropdownOpen(false);
        setIsKebabOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isViewDropdownOpen, isKebabOpen]);

  const displayTitle = title || currentView || moduleName || "Dashboard";

  return (
    <div ref={headerRef} className={clean
      ? "flex flex-col gap-3 lg:flex-row lg:items-center justify-between [&_[data-actions]>a]:h-9 [&_[data-actions]>button]:h-9 [&_[data-actions]>a]:rounded-[10px] [&_[data-actions]>button]:rounded-[10px] [&_[data-actions]>a]:text-[13px] [&_[data-actions]>button]:text-[13px]"
      : "flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3.5 border-b border-[#EDEDED]"}>
      {/* Breadcrumb / Title with Dropdown Caret */}
      <div className="relative">
        {breadcrumbs && breadcrumbs.length > 0 ? (
          <div className="flex items-center gap-1.5 text-xs text-[#71717A] font-normal mb-1">
            <span>ERP</span>
            {breadcrumbs.map((b, i) => (
              <React.Fragment key={i}>
                <span className="text-[#A1A1AA]">/</span>
                {b.href ? (
                  <Link href={b.href} className="hover:text-[#0D7A5F] transition text-[#71717A]">
                    {b.label}
                  </Link>
                ) : (
                  <span className="text-[#18181B] font-medium">{b.label}</span>
                )}
              </React.Fragment>
            ))}
          </div>
        ) : moduleName ? (
          <div className="flex items-center gap-1.5 text-xs text-[#71717A] font-normal mb-1">
            <span>ERP</span>
            <span className="text-[#A1A1AA]">/</span>
            <span className="text-[#18181B] font-medium">{moduleName}</span>
          </div>
        ) : null}

        <div className={clean ? "flex flex-wrap items-center gap-x-3 gap-y-1" : "flex items-center gap-3"}>
          {viewVariants && viewVariants.some((v) => v.onClick) ? (
            <button
              onClick={() => setIsViewDropdownOpen(!isViewDropdownOpen)}
              className="flex items-center gap-1.5 text-lg font-bold text-[#18181B] hover:text-[#0D7A5F] transition focus-visible:ring-2 focus-visible:ring-[#0D7A5F] rounded-md px-1 -ml-1"
              aria-expanded={isViewDropdownOpen}
              aria-haspopup="true"
              aria-label="Toggle view variants dropdown"
            >
              <span>{displayTitle}</span>
              <ChevronDown className="w-4 h-4 text-[#71717A]" />
            </button>
          ) : (
            <h1 className={clean ? "text-xl font-semibold text-[#18181B] tracking-tight" : "text-lg font-bold text-[#18181B] tracking-tight"}>
              {displayTitle}
            </h1>
          )}

          {badge && <div>{badge}</div>}
        </div>

        {subtitle && (
          <p className={clean ? "text-sm text-[#63636B] mt-0.5 max-w-3xl" : "text-xs text-[#71717A] mt-0.5 max-w-2xl leading-relaxed"}>
            {subtitle}
          </p>
        )}

        {/* View Variants Dropdown Menu */}
        {isViewDropdownOpen && viewVariants && (
          <>
            <div className="absolute left-0 top-full mt-1.5 w-60 bg-white rounded-xl shadow-xl border border-[#EDEDED] py-1.5 z-30 animate-in fade-in zoom-in-95 duration-150">
              <div className="px-3 py-1 text-[10px] font-bold text-[#71717A] uppercase tracking-wider">
                Saved Views
              </div>
              {viewVariants.filter((v) => v.onClick).map((variant, idx) => (
                <button
                  key={idx}
                  onClick={() => {
                    variant.onClick?.();
                    setIsViewDropdownOpen(false);
                  }}
                  className="w-full text-left px-3 py-1.5 text-xs text-[#18181B] hover:bg-[#F4F4F5] flex items-center justify-between transition focus-visible:outline-none focus-visible:bg-[#F4F4F5]"
                >
                  <span className="font-medium">{variant.label}</span>
                  {variant.count !== undefined && (
                    <span className="text-[10px] font-mono font-medium px-2 py-0.2 rounded-full bg-[#F4F4F5] text-[#71717A]">
                      {variant.count}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      {/* Action Buttons & Page-Header Utility Icon Cluster */}
      <div data-actions className={clean ? "flex flex-wrap items-center gap-2 lg:shrink-0" : "flex items-center gap-2 shrink-0"}>
        {actions}

        {secondaryActions?.filter((sec) => sec.href || sec.onClick).map((sec, idx) =>
          sec.href ? (
            <Link
              key={idx}
              href={sec.href}
              className="h-8 px-3 rounded-lg border border-[#EDEDED] bg-white hover:bg-[#F7F7F8] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              {sec.icon}
              <span>{sec.label}</span>
            </Link>
          ) : (
            <button
              key={idx}
              type="button"
              onClick={sec.onClick}
              className="h-8 px-3 rounded-lg border border-[#EDEDED] bg-white hover:bg-[#F7F7F8] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              {sec.icon}
              <span>{sec.label}</span>
            </button>
          )
        )}

        {onImport && (
          <button
            type="button"
            onClick={onImport}
            aria-label="Import records"
            className="h-8 px-2.5 rounded-lg border border-[#EDEDED] bg-white hover:bg-[#F7F7F8] text-xs font-medium text-[#18181B] inline-flex items-center gap-1.5 transition shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
          >
            <Upload className="w-3.5 h-3.5 text-[#71717A]" />
            <span>Import</span>
          </button>
        )}

        {onExport && (
          <button
            type="button"
            onClick={onExport}
            aria-label="Export records"
            className="h-8 px-2.5 rounded-lg border border-[#EDEDED] bg-white hover:bg-[#F7F7F8] text-xs font-medium text-[#18181B] inline-flex items-center gap-1.5 transition shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
          >
            <Download className="w-3.5 h-3.5 text-[#71717A]" />
            <span>Export</span>
          </button>
        )}

        {extraActions}

        {/* Primary Action Button */}
        {primaryAction && (primaryAction.href || primaryAction.onClick) && (
          primaryAction.href ? (
            <Link
              href={primaryAction.href}
              className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              {primaryAction.icon || <Plus className="w-3.5 h-3.5" />}
              <span>{primaryAction.label}</span>
            </Link>
          ) : (
            <button
              type="button"
              onClick={primaryAction.onClick}
              className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              {primaryAction.icon || <Plus className="w-3.5 h-3.5" />}
              <span>{primaryAction.label}</span>
            </button>
          )
        )}

        {/* Page-Header Utility Icons Cluster (Kebab menu) */}
        <div className={clean ? "flex items-center [&>div>button]:h-9 [&>div>button]:w-9 [&>div>button]:rounded-[10px]" : "flex items-center gap-1 pl-1 border-l border-[#EDEDED]"}>

          {/* Kebab / Vertical-Dots Menu */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setIsKebabOpen(!isKebabOpen)}
              title="More actions"
              aria-label="More record actions"
              aria-expanded={isKebabOpen}
              className="h-8 w-8 rounded-lg border border-[#EDEDED] bg-white hover:bg-[#F7F7F8] text-[#71717A] hover:text-[#18181B] flex items-center justify-center transition shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
            >
              <MoreVertical className="w-3.5 h-3.5" />
            </button>

            {isKebabOpen && (
              <>
                <div className="absolute right-0 top-full mt-1 z-40 bg-white border border-[#EDEDED] rounded-xl shadow-xl w-48 py-1.5 text-xs text-[#18181B] animate-in fade-in zoom-in-95">
                  {onExport && (
                  <button
                    onClick={() => {
                      setIsKebabOpen(false);
                      onExport();
                    }}
                    className="w-full text-left px-3 py-1.5 hover:bg-[#F4F4F5] flex items-center gap-2 text-[#71717A] hover:text-[#18181B]"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download Report CSV</span>
                  </button>
                  )}
                  <button
                    onClick={() => {
                      setIsKebabOpen(false);
                      window.print();
                    }}
                    className="w-full text-left px-3 py-1.5 hover:bg-[#F4F4F5] flex items-center gap-2 text-[#71717A] hover:text-[#18181B]"
                  >
                    <span>Print View</span>
                  </button>
                  {menuItems?.map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      disabled={item.disabled}
                      onClick={() => {
                        setIsKebabOpen(false);
                        item.onClick();
                      }}
                      className={`w-full text-left px-3 py-1.5 flex items-center gap-2 disabled:opacity-50 ${item.danger ? "text-[#B01E42] hover:bg-[#FCE4EA]" : "text-[#71717A] hover:text-[#18181B] hover:bg-[#F4F4F5]"}`}
                    >
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
