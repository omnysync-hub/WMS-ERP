"use client";

import React, { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { Dot, IconChip, Initials, Kpi, look } from "@/components/ui/Look";
import PageHeader from "@/components/layout/PageHeader";
import LiveMap, { TechnicianPin } from "@/components/maps/LiveMap";
import DispatchTechDrawer from "@/components/drawers/DispatchTechDrawer";
import StatusBadge from "@/components/ui/StatusBadge";
import { Users, Briefcase, Inbox, Check, RefreshCw, CheckCircle2, ShieldCheck, Lock } from "lucide-react";
import { useRole } from "@/contexts/RoleContext";
import { realtimeSync } from "@/lib/realtimeSync";
import { notify } from "@/lib/notify";
import { presenceLine, sortPresentFirst, techPresence } from "@/lib/presenceDisplay";
import { formatPktTime } from "@/lib/pktTime";

export default function DispatchMapPage() {
  const { currentPersona, hasPermission } = useRole();
  const canViewMap = hasPermission("dispatch.view_map");
  const canAssign = hasPermission("jobs.reassign_tech") || hasPermission("dispatch.assign_job");
  const canSurveillance = hasPermission("dispatch.surveillance");
  const [technicians, setTechnicians] = useState<any[]>([]);
  const [unassignedJobs, setUnassignedJobs] = useState<any[]>([]);
  const [machineSync, setMachineSync] = useState<any>(null);
  const [presentTodayOnly, setPresentTodayOnly] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notification, setNotification] = useState("");

  // Drawer state
  const [selectedTech, setSelectedTech] = useState<TechnicianPin | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  async function loadData() {
    try {
      setLoading(true);
      const res = await fetch("/api/technicians");
      const data = await res.json();
      if (data?.technicians) setTechnicians(data.technicians);
      if (data?.unassignedJobs) setUnassignedJobs(data.unassignedJobs);
      if (data?.machineSync) setMachineSync(data.machineSync);
    } catch (e) {
      console.error("Failed loading dispatch data", e);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadData();
  }, []);

  const handleSelectTech = (tech: TechnicianPin) => {
    setSelectedTech(tech);
    setIsDrawerOpen(true);
    // Smoothly scroll map into view if scrolled down
    const mapEl = document.getElementById("dispatch-live-map");
    if (mapEl) {
      const rect = mapEl.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > window.innerHeight) {
        mapEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  };

  const handleAssignJob = async (jobId: string, technicianId: string) => {
    try {
      const assignedTech = technicians.find((t) => t.id === technicianId);
      // No presence block: presence (machine + app) is displayed on the
      // board as information for the dispatcher (client ask, 2026-12-09);
      // assigning a technician who has not punched in is allowed.

      const res = await fetch(`/api/jobs/${jobId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "assign",
          technicianId,
          actor: currentPersona?.name || "Dispatcher",
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }
      const jobObj = unassignedJobs.find((j) => j.id === jobId);

      setNotification("Job assigned successfully! WhatsApp dispatch instructions routed to technician.");
      notify.success("Job assigned successfully! WhatsApp dispatch instructions routed to technician.");
      setIsDrawerOpen(false);
      loadData();

      // Publish Real-time Sync Event
      realtimeSync.publish("JOB_ASSIGNED", {
        jobId,
        jobNumber: jobObj?.jobNumber,
        technicianId,
        technicianName: assignedTech?.name,
        actor: currentPersona?.name || "Dispatcher",
        message: `${currentPersona?.name || "Dispatcher"} assigned Job #${jobObj?.jobNumber || ""} to ${assignedTech?.name || "Technician"}`,
        payload: { job: jobObj },
      });
    } catch (e: any) {
      notify.error(e.message);
    }
  };

  const presentTechnicians = technicians.filter((t) => t.isCheckedIn);
  const availableCount = presentTechnicians.filter(
    (t) => t.currentStatus === "Available" || t.currentStatus === "Available & Ready"
  ).length;
  const onJobCount = presentTechnicians.filter((t) => t.currentStatus === "On Job").length;
  // Roster shows everyone (present first) with their machine + app
  // presence; the "Present today" chip narrows it to who has punched in.
  const rosterTechnicians = sortPresentFirst(
    presentTodayOnly ? technicians.filter((t) => techPresence(t).present) : technicians
  );

  if (!canViewMap) {
    return (
      <div className="p-8 max-w-xl mx-auto text-center space-y-3">
        <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center mx-auto border border-rose-200">
          <Lock className="w-6 h-6" />
        </div>
        <h3 className="text-base font-bold text-[#18181B]">Dispatch Map Access Restricted</h3>
        <p className="text-xs text-[#71717A]">
          The dispatch map requires the <code className="font-mono text-rose-700 bg-rose-50 px-1 py-0.5 rounded">dispatch.view_map</code> permission. Please contact your administrator.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-5 max-w-7xl mx-auto">
      {/* Enterprise Page Header */}
      <PageHeader
        clean
        title="Live Field Dispatch & Proximity Map"
        secondaryActions={[
          ...(canSurveillance
            ? [{
                label: "Surveillance & Playback",
                icon: <ShieldCheck className="w-3.5 h-3.5" />,
                href: "/dispatch/surveillance",
              }]
            : []),
          {
            label: "Refresh Pins",
            icon: <RefreshCw className="w-3.5 h-3.5" />,
            onClick: loadData,
          },
        ]}
      />

      {notification && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium rounded-lg flex items-center justify-between">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            {notification}
          </span>
          <button
            onClick={() => setNotification("")}
            className="text-emerald-700 hover:text-emerald-900 font-bold"
            aria-label="Dismiss notification"
          >
            ✕
          </button>
        </div>
      )}

      {/* The three numbers dispatch works from */}
      <div className="grid gap-4 sm:grid-cols-3">
        <Kpi label="Available technicians" value={availableCount} unit="ready" note="Can take a job now" visual={<IconChip tone="green"><Users /></IconChip>} />
        <Kpi label="On active jobs" value={onJobCount} unit="in progress" note="Working right now" visual={<IconChip tone="amber"><Briefcase /></IconChip>} />
        <Kpi label="Unassigned jobs" value={unassignedJobs.length} unit="waiting" note="Need a technician" visual={<IconChip tone="red"><Inbox /></IconChip>} />
      </div>

      {/* Main Full-Bleed Map Container - Only present technicians plotted on map */}
      <div id="dispatch-live-map" className="relative">
        <LiveMap
          technicians={presentTechnicians}
          unassignedJobs={unassignedJobs}
          onSelectTech={handleSelectTech}
          selectedTechId={selectedTech?.id}
        />
      </div>

      {/* Technician Roster Bar below Map — every technician with today's
          presence (biometric machine + app); present first. Presence is
          information for dispatching, never a block on assigning. */}
      <section className={look.panel}>
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          <div>
            <h3 className="flex items-center gap-2.5 text-[15px] font-semibold text-[#18181B]">
              Field technicians <Dot tone="green">{presentTechnicians.length} present</Dot>
            </h3>
            <p className={look.sub}>
              Anyone can be assigned, present or not.
              {machineSync?.lastIngestAt && <> Machine attendance last synced {formatPktTime(machineSync.lastIngestAt)}.</>}
            </p>
          </div>
          <button type="button" aria-pressed={presentTodayOnly} onClick={() => setPresentTodayOnly((v) => !v)} className={cn(look.btn, presentTodayOnly && "border-[#0D7A5F] bg-[#EAF6F2] text-[#0A624C]")}>
            {presentTodayOnly && <Check className="h-4 w-4" />} Present today
          </button>
        </div>

        {rosterTechnicians.length === 0 ? (
          <div className="border-t border-[#F0F1F4] px-5 py-10 text-center">
            <p className="text-sm font-medium text-[#18181B]">{presentTodayOnly ? "No technicians have punched in today yet" : "No technicians found"}</p>
            <p className={cn(look.sub, "mt-1")}>
              {presentTodayOnly
                ? "Turn off \u201cPresent today\u201d to see everyone. A technician who has not punched in can still be assigned."
                : "Technicians will appear here once they are set up in HR."}
            </p>
          </div>
        ) : (
          <div className="grid gap-3 border-t border-[#F0F1F4] p-4 sm:grid-cols-2 xl:grid-cols-3">
            {rosterTechnicians.map((tech) => {
              const present = techPresence(tech).present;
              return (
                <button key={tech.id} type="button" onClick={() => handleSelectTech(tech)} className="flex min-w-0 items-start gap-3 rounded-[12px] border border-[#E9EAEE] bg-white p-3.5 text-left transition hover:border-[#0D7A5F]/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]">
                  <Initials name={tech.name} size={36} className={present ? "" : "bg-[#F1F2F5] text-[#52525B]"} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium text-[#18181B]">{tech.name}</span>
                      <StatusBadge status={tech.currentStatus} />
                    </span>
                    <span className="block text-[13px] tabular-nums text-[#63636B]">{tech.phone}</span>
                    {/* Shown for any active job (on job, paused, assigned), not only "On Job". */}
                    {tech.activeJob?.jobNumber && <span className="block text-[13px] font-medium text-[#8A5200]">Job {tech.activeJob.jobNumber}</span>}
                    <span className={cn("mt-0.5 block text-[13px]", present ? "text-[#0A624C]" : "text-[#63636B]")}>{presenceLine(tech)}</span>
                    {tech.locationState === "offline" && tech.lastPingAt && (
                      <span className="block text-[13px] text-[#63636B]">
                        Offline, last known{" "}
                        {new Date(tech.lastPingAt).toLocaleTimeString("en-PK", { timeZone: "Asia/Karachi", hour: "numeric", minute: "2-digit" })}
                        {tech.lastPingAgeMinutes != null ? ` (${tech.lastPingAgeMinutes} min ago)` : ""}
                      </span>
                    )}
                    {tech.locationState === "none" && present && <span className="block text-[13px] text-[#63636B]">No GPS position recorded yet</span>}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Unlocated Unassigned Jobs — no customer coordinates, so they cannot be
          plotted on the map; listed here with job numbers for manual dispatch. */}
      {unassignedJobs.filter((j) => !j.customer?.lat || !j.customer?.lng).length > 0 && (
        <section className={look.panel}>
          <div className="px-5 py-4">
            <h3 className="flex flex-wrap items-center gap-2.5 text-[15px] font-semibold text-[#18181B]">
              Unassigned jobs not on the map
              <Dot tone="red">{unassignedJobs.filter((j) => !j.customer?.lat || !j.customer?.lng).length} without a map location</Dot>
            </h3>
            <p className={look.sub}>Open a technician above to assign one of these.</p>
          </div>
          <div>
            {unassignedJobs
              .filter((j) => !j.customer?.lat || !j.customer?.lng)
              .map((job) => (
                <div key={job.id} className="grid gap-x-4 border-t border-[#F0F1F4] px-5 py-3 sm:grid-cols-[150px_220px_1fr]">
                  <span className="text-sm font-medium tabular-nums text-[#18181B]">{job.jobNumber}</span>
                  <span className="truncate text-sm text-[#27272A]">{job.customer?.name || "Customer"}</span>
                  <span className="text-[13px] text-[#63636B]">{job.customer?.addressText || "No address specified"}</span>
                </div>
              ))}
          </div>
        </section>
      )}

      {/* DISPATCH TECH SIDE DRAWER (Sliding from Right, leaving map visible) */}
      <DispatchTechDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        technician={selectedTech}
        unassignedJobs={unassignedJobs}
        onAssignJob={handleAssignJob}
        canAssign={canAssign}
      />
    </div>
  );
}
