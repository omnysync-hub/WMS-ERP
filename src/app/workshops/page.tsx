"use client";

import React from "react";
import Link from "next/link";
import PageHeader from "@/components/layout/PageHeader";
import { Gauge, ArrowRight, ClipboardList, Wrench, Recycle, Smartphone } from "lucide-react";
import { useRole } from "@/contexts/RoleContext";

/**
 * Workshops — section landing page.
 *
 * Web review surfaces for the workshop operation live under this section
 * (currently: Bike Meter Readings). The day-to-day workshop work itself —
 * Bikes and HVAC job cards, material requisitions, tool issue/return and
 * scrap recording — runs in the Bikes and HVAC mobile apps against
 * /api/workshops/*, gated by the per-app HR mobile-access toggles. The
 * manager/storekeeper steps (assign, approve/reject, issue/return, close)
 * are also available on the web Job Cards screen below.
 */

const WEB_SURFACES = [
  {
    href: "/workshops/jobs",
    icon: <ClipboardList className="w-5 h-5" />,
    title: "Workshop Job Cards",
    description:
      "Every Bikes and HVAC job card: assign staff, manager approve/reject of the diagnosis, request and issue/return store material, and close the job with delivery details. Pending approvals are flagged.",
  },
  {
    href: "/workshops/meter-readings",
    icon: <Gauge className="w-5 h-5" />,
    title: "Bike Meter Readings",
    description:
      "Review of the daily fleet-bike fuel-meter readings (evening reading with photo; morning start auto-carries from yesterday's evening). Accountant/manager can reverse a wrong reading so the technician re-enters it corrected.",
  },
];

const MOBILE_SURFACES: Array<{
  icon: React.ReactNode;
  title: string;
  description: string;
  href?: string;
  hrefLabel?: string;
}> = [
  {
    icon: <ClipboardList className="w-5 h-5" />,
    title: "Workshop Job Cards",
    description:
      "Intake, diagnosis, testing and completion run in the workshop mobile apps under the Job Card SOP; assign, approve/reject, material issue/return and close work in both the apps and the web Job Cards screen.",
  },
  {
    icon: <Wrench className="w-5 h-5" />,
    title: "Tools & Equipment",
    description:
      "Tool issue/return is recorded in the workshop apps. The warehouse tool-crib register for heavy equipment also lives under Warehouse & Stock → Branches & Movements → Tool-Crib.",
    href: "/inventory",
    hrefLabel: "Open Warehouse & Stock",
  },
  {
    icon: <Recycle className="w-5 h-5" />,
    title: "Scrap Register",
    description:
      "Scrap recording and disposal/sale from workshop jobs is handled in the workshop mobile apps; scrap sales post to the POS cash account in the GL.",
  },
];

export default function WorkshopsPage() {
  const { activeRole, currentPersona, hasPermission } = useRole();
  // Mirror workshopReportsGate (lib/auth/workshopGate.ts): admin/manager/
  // auditor, or a workshop-participant role holding jobs.reports. The
  // sidebar item is layout-owned (not changed here); this page must not
  // offer the meter-readings card to roles the API rejects (W-1).
  const role = (activeRole || "").toLowerCase();
  const designation = (currentPersona?.designation || "").toLowerCase();
  const isParticipant =
    ["admin", "manager", "storekeeper", "technician", "dispatcher", "hr"].includes(role) ||
    designation.includes("manager") || designation.includes("supervisor") || designation.includes("store");
  const canOpenMeterReadings =
    ["admin", "manager", "auditor", "accountant"].includes(role) ||
    (isParticipant && hasPermission("jobs.reports"));
  const canOpenInventory = hasPermission("inventory.view_stock");
  return (
    <div className="p-6 space-y-6 max-w-7xl mx-auto">
      <PageHeader
        moduleName="Workshops"
        title="Workshops"
        subtitle="Bikes and HVAC workshop operations — web review surfaces, plus where each workshop workflow lives."
      />

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {canOpenMeterReadings && WEB_SURFACES.map((s) => (
          <Link
            key={s.href}
            href={s.href}
            className="group bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 hover:border-[#0D7A5F]/50 transition flex flex-col gap-3"
          >
            <div className="w-10 h-10 rounded-lg bg-[#0D7A5F]/10 text-[#0D7A5F] flex items-center justify-center">
              {s.icon}
            </div>
            <div>
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-1.5 flex-wrap">
                {s.title}
                <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide text-[#0D7A5F] bg-emerald-50 border border-emerald-200 rounded-full px-2 py-0.5">
                  Web review
                </span>
                <ArrowRight className="w-3.5 h-3.5 text-[#0D7A5F] opacity-0 group-hover:opacity-100 transition" />
              </h3>
              <p className="text-xs text-[#71717A] mt-1 leading-relaxed">{s.description}</p>
              <span className="mt-2 inline-flex items-center gap-1 text-xs font-bold text-[#0D7A5F]">
                Open <ArrowRight className="w-3.5 h-3.5" />
              </span>
            </div>
          </Link>
        ))}

        {MOBILE_SURFACES.map((s) => (
          <div
            key={s.title}
            aria-disabled="true"
            className="bg-zinc-50 rounded-xl border border-dashed border-[#E4E4E7] shadow-xs p-5 flex flex-col gap-3 cursor-default select-none"
          >
            <div className="w-10 h-10 rounded-lg bg-zinc-100 text-zinc-600 flex items-center justify-center">
              {s.icon}
            </div>
            <div>
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-1.5">
                {s.title}
                <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide text-zinc-500 bg-zinc-100 border border-zinc-200 rounded-full px-2 py-0.5">
                  <Smartphone className="w-3 h-3" /> Mobile app
                </span>
              </h3>
              <p className="text-xs text-[#71717A] mt-1 leading-relaxed">{s.description}</p>
              {s.href && canOpenInventory && (
                <Link
                  href={s.href}
                  className="mt-2 inline-flex items-center gap-1 text-xs font-bold text-[#0D7A5F] hover:underline"
                >
                  {s.hrefLabel} <ArrowRight className="w-3.5 h-3.5" />
                </Link>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
