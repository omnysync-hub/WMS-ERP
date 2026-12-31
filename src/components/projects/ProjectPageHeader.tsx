"use client";

/** Top of one project: name, tabs, and everything rarely used in one menu. */
import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, MoreHorizontal } from "lucide-react";
import { cn, formatDate } from "@/lib/utils";
import {
  PROJECT_PAGE_TABS,
  PROJECT_SECTIONS,
  ProjectSection,
  projectStageInfo,
} from "@/components/projects/projectSections";

export interface ProjectMenuItem {
  label: string;
  onClick: () => void;
  danger?: boolean;
}

export default function ProjectPageHeader({
  project,
  section,
  canSee,
  menu,
  action,
}: {
  project: {
    id: string;
    projectNumber: string;
    name: string;
    status: string;
    stage?: string | null;
    customer?: { name: string } | null;
    startDate?: string | null;
    endDate?: string | null;
  };
  section: ProjectSection;
  canSee: (section: ProjectSection) => boolean;
  menu: ProjectMenuItem[];
  action?: { label: string; onClick: () => void } | null;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setMenuOpen(false);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [menuOpen]);

  const href = (slug: string) => `/projects/${slug}?project=${encodeURIComponent(project.id)}`;
  const tabs = PROJECT_PAGE_TABS.map((t) => ({
    ...t,
    sections: t.slugs
      .map((slug) => PROJECT_SECTIONS.find((s) => s.slug === slug))
      .filter((s): s is ProjectSection => !!s && canSee(s)),
  })).filter((t) => t.sections.length > 0);
  const activeTab = tabs.find((t) => t.slugs.includes(section.slug));
  // Seven tabs do not fit a phone, so bring the open one into view.
  const activeTabRef = useRef<HTMLAnchorElement>(null);
  const activeKey = activeTab?.key;
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [activeKey]);
  const onHold = (project.status || "").toLowerCase() === "on_hold";

  return (
    <header className="min-w-0">
      <Link href="/projects" className="inline-flex items-center gap-1.5 text-sm font-medium text-[#71717A] hover:text-[#0D7A5F]">
        <ArrowLeft className="w-4 h-4" /> All projects
      </Link>
      <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-xl font-bold text-[#18181B] break-words">{project.name}</h1>
            <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-800">
              {onHold ? "On hold" : projectStageInfo(project.stage).label}
            </span>
          </div>
          <p className="text-sm text-[#71717A] mt-1">
            {project.projectNumber} · {project.customer?.name || "No client"}
            {(project.startDate || project.endDate) && (
              <> · {project.startDate ? formatDate(project.startDate) : "—"} to {project.endDate ? formatDate(project.endDate) : "—"}</>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {action && (
            <button type="button" onClick={action.onClick} className="h-10 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#0D7A5F]">
              {action.label}
            </button>
          )}
          {menu.length > 0 && (
            <div className="relative" ref={menuRef}>
              <button
                type="button"
                aria-label="More project actions"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((v) => !v)}
                className="h-10 w-10 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[#52525B] inline-flex items-center justify-center"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>
              {menuOpen && (
                <div className="absolute right-0 top-full mt-1 z-40 w-52 bg-white border border-[#E4E4E7] rounded-xl shadow-lg py-1.5">
                  {menu.map((m) => (
                    <button
                      key={m.label}
                      type="button"
                      onClick={() => { setMenuOpen(false); m.onClick(); }}
                      className={cn("w-full text-left px-3.5 py-2 text-sm hover:bg-[#F4F4F5]", m.danger ? "text-rose-700" : "text-[#18181B]")}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <nav aria-label="Project" className="mt-4 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-[#E4E4E7] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {tabs.map((t) => (
          <Link
            key={t.key}
            ref={t === activeTab ? activeTabRef : undefined}
            href={href(t.sections[0].slug)}
            aria-current={t === activeTab ? "page" : undefined}
            className={cn(
              "px-3.5 py-2.5 text-sm whitespace-nowrap border-b-2 transition",
              t === activeTab
                ? "border-[#0D7A5F] text-[#0D7A5F] font-semibold"
                : "border-transparent text-[#52525B] font-medium hover:text-[#18181B]"
            )}
          >
            {t.label}
          </Link>
        ))}
      </nav>
      {activeTab && activeTab.sections.length > 1 && (
        <nav aria-label={activeTab.label} className="mt-3 flex flex-wrap gap-1">
          {activeTab.sections.map((s) => (
            <Link
              key={s.slug}
              href={href(s.slug)}
              aria-current={s.slug === section.slug ? "page" : undefined}
              className={cn(
                "h-9 px-3 inline-flex items-center rounded-lg text-sm transition",
                s.slug === section.slug
                  ? "bg-[#18181B] text-white font-semibold"
                  : "text-[#52525B] font-medium hover:bg-[#F4F4F5]"
              )}
            >
              {s.label}
            </Link>
          ))}
        </nav>
      )}
    </header>
  );
}
