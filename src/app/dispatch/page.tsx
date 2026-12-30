"use client";

import React, { useEffect, useState } from "react";
import PageHeader from "@/components/layout/PageHeader";
import LiveMap, { TechnicianPin } from "@/components/maps/LiveMap";
import DispatchTechDrawer from "@/components/drawers/DispatchTechDrawer";
import StatusBadge from "@/components/ui/StatusBadge";
import { Users, Briefcase, MapPin, RefreshCw, CheckCircle2, ChevronRight, Phone, ShieldCheck, Lock } from "lucide-react";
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
    <div className="space-y-6 max-w-7xl mx-auto">
      {/* Enterprise Page Header */}
      <PageHeader
        breadcrumbs={[{ label: "Dispatch Map" }]}
        title="Live Field Dispatch & Proximity Map"
        subtitle="Real-time GPS technician tracking and proximity-based job assignment"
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

      {/* Metric Quick-Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-4 shadow-xs flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center border border-emerald-200">
            <Users className="w-4 h-4" />
          </div>
          <div>
            <p className="text-[11px] font-semibold text-[#71717A] uppercase tracking-wider">
              Available Techs
            </p>
            <p className="text-lg font-bold text-[#18181B] font-mono">{availableCount} Ready</p>
          </div>
        </div>

        <div className="bg-white rounded-xl border border-[#E4E4E7] p-4 shadow-xs flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-amber-50 text-amber-700 flex items-center justify-center border border-amber-200">
            <Briefcase className="w-4 h-4" />
          </div>
          <div>
            <p className="text-[11px] font-semibold text-[#71717A] uppercase tracking-wider">
              On Active Jobs
            </p>
            <p className="text-lg font-bold text-[#18181B] font-mono">{onJobCount} In Progress</p>
          </div>
        </div>

        <div className="bg-white rounded-xl border border-[#E4E4E7] p-4 shadow-xs flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-rose-50 text-rose-700 flex items-center justify-center border border-rose-200">
            <Briefcase className="w-4 h-4" />
          </div>
          <div>
            <p className="text-[11px] font-semibold text-[#71717A] uppercase tracking-wider">
              Unassigned Queue
            </p>
            <p className="text-lg font-bold text-[#18181B] font-mono">{unassignedJobs.length} Awaiting</p>
          </div>
        </div>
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
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-4 shadow-xs">
        <div className="flex items-center justify-between pb-3 border-b border-[#E4E4E7] mb-3">
          <div>
            <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
              <span>Field Technicians</span>
              <span className="text-[11px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200 font-mono">
                {presentTechnicians.length} Present
              </span>
            </h3>
            <p className="text-[11px] text-[#71717A] mt-0.5">
              Presence from the biometric machine and the app — see who is actually present before assigning. Anyone can still be assigned.
              {machineSync?.lastIngestAt && (
                <> Machine attendance last synced {formatPktTime(machineSync.lastIngestAt)}.</>
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setPresentTodayOnly((v) => !v)}
            className={`text-[11px] font-bold px-2.5 py-1 rounded-md border transition ${
              presentTodayOnly
                ? "bg-emerald-600 text-white border-emerald-600"
                : "bg-zinc-100 text-zinc-600 border-zinc-200 hover:border-emerald-400"
            }`}
          >
            {presentTodayOnly ? "✓ " : ""}Present today
          </button>
        </div>

        {rosterTechnicians.length === 0 ? (
          <div className="p-8 text-center bg-zinc-50 rounded-xl border border-dashed border-zinc-200">
            <Users className="w-8 h-8 text-zinc-400 mx-auto mb-2" />
            <p className="text-xs font-bold text-zinc-700">
              {presentTodayOnly ? "No technicians have punched in today yet" : "No technicians found"}
            </p>
            <p className="text-[11px] text-zinc-500 mt-1">
              {presentTodayOnly
                ? "Turn off “Present today” to see everyone — a technician who has not punched in can still be assigned."
                : "Technicians will appear here once they are set up in HR."}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {rosterTechnicians.map((tech) => (
              <button
                key={tech.id}
                type="button"
                onClick={() => handleSelectTech(tech)}
                className="p-3 rounded-lg border border-[#E4E4E7] hover:border-[#0D7A5F] bg-[#FAFAFA] hover:bg-white text-left transition flex items-center justify-between group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
              >
                <div className="flex items-center gap-2.5">
                  <div
                    className={`w-8 h-8 rounded-full border text-xs font-bold flex items-center justify-center ${
                      techPresence(tech).present
                        ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                        : "bg-zinc-50 border-zinc-200 text-zinc-500"
                    }`}
                  >
                    {tech.name.split(" ").map((n: string) => n[0]).join("")}
                  </div>
                  <div>
                    <p className="text-xs font-bold text-[#18181B] group-hover:text-[#0D7A5F] transition">
                      {tech.name}
                    </p>
                    <p className="text-[11px] text-[#71717A] flex items-center gap-1 font-mono">
                      <Phone className="w-2.5 h-2.5" /> {tech.phone}
                    </p>
                    {/* Job number in Live Dispatch (B8): shown for ANY
                        active job (On Job, Paused, Assigned…), not only
                        "On Job" — a paused technician's job number was
                        previously invisible in the roster. */}
                    {tech.activeJob?.jobNumber && (
                      <p className="text-[11px] font-mono font-bold text-amber-700 mt-0.5">
                        Job {tech.activeJob.jobNumber}
                      </p>
                    )}
                    <p
                      className={`text-[11px] font-semibold mt-0.5 ${
                        techPresence(tech).present ? "text-emerald-700" : "text-zinc-500"
                      }`}
                    >
                      {presenceLine(tech)}
                    </p>
                    {tech.locationState === "offline" && tech.lastPingAt && (
                      <p className="text-[11px] font-semibold mt-0.5 text-zinc-500">
                        Offline — last known{" "}
                        {new Date(tech.lastPingAt).toLocaleTimeString("en-PK", {
                          timeZone: "Asia/Karachi",
                          hour: "numeric",
                          minute: "2-digit",
                        })}{" "}
                        PKT
                        {tech.lastPingAgeMinutes != null
                          ? ` (${tech.lastPingAgeMinutes} min ago)`
                          : ""}
                      </p>
                    )}
                    {tech.locationState === "none" && techPresence(tech).present && (
                      <p className="text-[11px] font-semibold mt-0.5 text-zinc-500">
                        No GPS position recorded yet
                      </p>
                    )}
                  </div>
                </div>
                <StatusBadge status={tech.currentStatus} />
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Unlocated Unassigned Jobs — no customer coordinates, so they cannot be
          plotted on the map; listed here with job numbers for manual dispatch. */}
      {unassignedJobs.filter((j) => !j.customer?.lat || !j.customer?.lng).length > 0 && (
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-4 shadow-xs">
          <div className="pb-3 border-b border-[#E4E4E7] mb-3">
            <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
              <span>Unlocated Unassigned Jobs</span>
              <span className="text-[11px] font-semibold text-rose-700 bg-rose-50 px-2 py-0.5 rounded border border-rose-200 font-mono">
                {unassignedJobs.filter((j) => !j.customer?.lat || !j.customer?.lng).length} Without Map Location
              </span>
            </h3>
            <p className="text-[11px] text-[#71717A] mt-0.5">
              These jobs have no customer GPS coordinates, so they do not appear as pins on the map. Open a technician from the roster above to assign one.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {unassignedJobs
              .filter((j) => !j.customer?.lat || !j.customer?.lng)
              .map((job) => (
                <div
                  key={job.id}
                  className="p-3 rounded-lg border border-rose-200 bg-rose-50/50 text-left flex items-start gap-2.5"
                >
                  <MapPin className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <p className="text-xs font-mono font-bold text-rose-700">{job.jobNumber}</p>
                    <p className="text-xs font-semibold text-[#18181B] truncate">
                      {job.customer?.name || "Customer"}
                    </p>
                    <p className="text-[11px] text-[#71717A] line-clamp-2">
                      {job.customer?.addressText || "No address specified"}
                    </p>
                  </div>
                </div>
              ))}
          </div>
        </div>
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
