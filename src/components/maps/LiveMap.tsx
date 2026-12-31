"use client";

import { Eye, EyeOff } from "lucide-react";
import { Dot, look, seg, segGroup } from "@/components/ui/Look";
import React, { useState } from "react";
import dynamic from "next/dynamic";
import { Users, CheckCircle2, Briefcase, MapPin, Loader2 } from "lucide-react";

export interface TechnicianPin {
  id: string;
  name: string;
  phone: string;
  /** Null when no position was ever recorded — never a fabricated city. */
  lat: number | null;
  lng: number | null;
  /** Accuracy radius (m) of the fix behind lat/lng; null = not tracked yet. */
  lastPingAccuracy?: number | null;
  lastPingAt?: string | null;
  /**
   * "live" = pings fresh; "offline" = last-known position (checked in
   * but silent — pin stays visible, greyed, with its time); "none" =
   * no position ever recorded.
   */
  locationState?: "live" | "offline" | "none";
  lastPingAgeMinutes?: number | null;
  currentStatus: string;
  activeJob?: {
    id: string;
    jobNumber: string;
    customerName: string;
    status: string;
  } | null;
}

interface LiveMapProps {
  technicians: TechnicianPin[];
  unassignedJobs?: any[];
  onSelectTech?: (tech: TechnicianPin) => void;
  selectedTechId?: string | null;
}

// Client-only dynamic import for Leaflet map to prevent SSR window issues
const RealLeafletMap = dynamic(() => import("./RealLeafletMap"), {
  ssr: false,
  loading: () => (
    <div className="w-full h-[min(640px,calc(100dvh-16rem))] min-h-[420px] rounded-xl bg-[#18181B] border border-zinc-800 flex flex-col items-center justify-center text-zinc-400 gap-3">
      <Loader2 className="w-8 h-8 text-[#0D7A5F] animate-spin" />
      <span className="text-xs font-semibold">Initializing GPS Satellite Map...</span>
    </div>
  ),
});

export default function LiveMap({
  technicians,
  unassignedJobs = [],
  onSelectTech,
  selectedTechId,
}: LiveMapProps) {
  const [filter, setFilter] = useState<"ALL" | "AVAILABLE" | "ON_JOB">("ALL");
  const [showUnassigned, setShowUnassigned] = useState(true);

  // Strictly ensure only present / checked-in technicians are shown on the map
  const presentTechs = technicians.filter(
    (t: any) =>
      t.isCheckedIn !== false &&
      t.currentStatus !== "Off Duty" &&
      t.currentStatus !== "Checked Out"
  );

  const filteredTechnicians = presentTechs.filter((t) => {
    if (filter === "ALL") return true;
    if (filter === "AVAILABLE")
      return (
        t.currentStatus === "Available" ||
        t.currentStatus === "Available & Ready"
      );
    if (filter === "ON_JOB") return t.currentStatus === "On Job";
    return true;
  });

  const availableCount = presentTechs.filter(
    (t) =>
      t.currentStatus === "Available" ||
      t.currentStatus === "Available & Ready"
  ).length;
  const onJobCount = presentTechs.filter(
    (t) => t.currentStatus === "On Job"
  ).length;
  // Checked in but silent: still on the map at last known position.
  const offlineCount = presentTechs.filter(
    (t) => t.locationState === "offline"
  ).length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className={segGroup} role="group" aria-label="Technicians to show">
            <button type="button" aria-pressed={filter === "ALL"} onClick={() => setFilter("ALL")} className={seg(filter === "ALL")}>Present in field {presentTechs.length}</button>
            <button type="button" aria-pressed={filter === "AVAILABLE"} onClick={() => setFilter("AVAILABLE")} className={seg(filter === "AVAILABLE")}>Available {availableCount}</button>
            <button type="button" aria-pressed={filter === "ON_JOB"} onClick={() => setFilter("ON_JOB")} className={seg(filter === "ON_JOB")}>On job {onJobCount}</button>
          </div>
          {offlineCount > 0 && <Dot>{offlineCount} offline, last position shown</Dot>}
        </div>
        <button type="button" aria-pressed={showUnassigned} onClick={() => setShowUnassigned(!showUnassigned)} title={showUnassigned ? "Hide unassigned jobs on the map" : "Show unassigned jobs on the map"} className={look.btn}>
          {showUnassigned ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
          <Dot tone={showUnassigned ? "red" : "grey"}>{unassignedJobs.length} unassigned jobs {showUnassigned ? "shown" : "hidden"}</Dot>
        </button>
      </div>

      {/* The Real Interactive Leaflet Map */}
      <RealLeafletMap
        technicians={filteredTechnicians}
        unassignedJobs={showUnassigned ? unassignedJobs : []}
        onSelectTech={onSelectTech}
        selectedTechId={selectedTechId}
      />
    </div>
  );
}
