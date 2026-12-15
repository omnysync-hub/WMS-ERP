"use client";
import DateInput from "@/components/ui/DateInput";

import React, { useCallback, useEffect, useState } from "react";
import PageHeader from "@/components/layout/PageHeader";
import Link from "next/link";
import { Gauge, RefreshCw, AlertTriangle, CheckCircle2, X, UserCheck } from "lucide-react";

/**
 * Bike Meter Readings — manager review surface for the fleet-bike daily
 * fuel-meter readings submitted from the Bikes workshop app.
 *
 * Data: GET /api/workshops/meter-readings?date=YYYY-MM-DD (reviewer gate:
 * admin / manager / jobs.reports). Registered bikes (vehicle assets in
 * HRM → Assets) all appear with their assigned rider — a bike with no
 * readings on the selected day is flagged missing morning + afternoon.
 * The rider can be assigned/changed here through the existing asset
 * assignment API; the bike number always comes from registration.
 */

interface Reading {
  id: string;
  bikeRegNo: string;
  period: string;
  odometerKm: number;
  photo: string;
  createdAt: string;
  employee?: { id: string; name: string } | null;
}

interface BikeDay {
  bikeRegNo: string;
  morning: Reading | null;
  afternoon: Reading | null;
  startKm: number | null;
  carriedStartKm: number | null;
  distanceKm: number | null;
  petrolRatePerKm: number | null;
  petrolAmount: number | null;
  missing: string[];
  registered?: boolean;
  registrationMissing?: boolean;
  assetId?: string | null;
  assetName?: string | null;
  assetTag?: string | null;
  assignedRider?: { id: string; name: string } | null;
}

interface Rider {
  id: string;
  name: string;
  role: string;
}

function todayKey(): string {
  // Pakistan calendar day (UTC+5, no DST) as YYYY-MM-DD.
  return new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function ReadingCell({
  reading,
  label,
  onCorrected,
}: {
  reading: Reading | null;
  label: string;
  onCorrected?: () => void;
}) {
  const [zoomed, setZoomed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState("");
  if (!reading) {
    return (
      <div className="flex items-center gap-2 text-sm text-amber-600">
        <AlertTriangle className="w-4 h-4" />
        <span>{label} reading missing</span>
      </div>
    );
  }

  async function saveCorrection() {
    const km = Number(value);
    if (value.trim() === "" || !Number.isFinite(km) || km < 0) {
      setEditError("Enter the correct odometer km (0 or more).");
      return;
    }
    try {
      setSaving(true);
      setEditError("");
      const res = await fetch("/api/workshops/meter-readings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: reading!.id, odometerKm: km }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "Could not correct the reading.");
      setEditing(false);
      onCorrected?.();
    } catch (e: any) {
      setEditError(e?.message || "Could not correct the reading.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="flex items-center gap-3">
      <button type="button" onClick={() => setZoomed(true)} title="View meter photo">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={reading.photo}
          alt={`${label} meter`}
          className="w-14 h-14 object-cover rounded border border-zinc-200"
        />
      </button>
      <div className="text-sm">
        <div className="font-semibold text-zinc-800">{reading.odometerKm.toLocaleString()} km</div>
        <div className="text-zinc-500">{reading.employee?.name || "—"}</div>
        <div className="text-zinc-400 text-xs">
          {new Date(reading.createdAt).toLocaleTimeString("en-PK", { timeZone: "Asia/Karachi" })}
        </div>
        {editing ? (
          <div className="mt-1.5 space-y-1">
            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min="0"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder="Correct km"
                className="w-28 border border-zinc-300 rounded px-2 py-1 text-sm bg-white"
              />
              <button
                type="button"
                onClick={saveCorrection}
                disabled={saving}
                className="px-2 py-1 rounded bg-zinc-900 text-white text-xs font-semibold disabled:opacity-50"
              >
                {saving ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="px-2 py-1 rounded bg-zinc-100 text-zinc-600 text-xs font-semibold"
              >
                Cancel
              </button>
            </div>
            {editError && <div className="text-xs text-red-600">{editError}</div>}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setValue(String(reading.odometerKm));
              setEditError("");
              setEditing(true);
            }}
            className="mt-1 text-xs font-semibold text-[#0D7A5F] hover:underline"
          >
            Correct reading
          </button>
        )}
      </div>
      {zoomed && (
        <div
          className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-6"
          onClick={() => setZoomed(false)}
        >
          <button
            type="button"
            className="absolute top-4 right-4 text-white"
            onClick={() => setZoomed(false)}
            title="Close"
          >
            <X className="w-6 h-6" />
          </button>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={reading.photo}
            alt={`${label} meter (full)`}
            className="max-h-full max-w-full rounded shadow-xl"
          />
        </div>
      )}
    </div>
  );
}

export default function BikeMeterReadingsPage() {
  const [date, setDate] = useState<string>(todayKey());
  const [bikeFilter, setBikeFilter] = useState("");
  const [bikes, setBikes] = useState<BikeDay[]>([]);
  const [riders, setRiders] = useState<Rider[]>([]);
  const [petrolRatePerKm, setPetrolRatePerKm] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [assigningAssetId, setAssigningAssetId] = useState<string | null>(null);
  const [assignRiderId, setAssignRiderId] = useState("");
  const [assignBusy, setAssignBusy] = useState(false);
  const [assignError, setAssignError] = useState("");

  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      setError("");
      const params = new URLSearchParams({ date });
      if (bikeFilter.trim()) params.set("bikeRegNo", bikeFilter.trim());
      const res = await fetch(`/api/workshops/meter-readings?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Failed to load meter readings");
      setBikes(Array.isArray(data.bikes) ? data.bikes : []);
      setRiders(Array.isArray(data.riders) ? data.riders : []);
      setPetrolRatePerKm(
        typeof data.petrolRatePerKm === "number" && data.petrolRatePerKm > 0
          ? data.petrolRatePerKm
          : null
      );
    } catch (e: any) {
      setError(e?.message || "Failed to load meter readings");
      setBikes([]);
    } finally {
      setLoading(false);
    }
  }, [date, bikeFilter]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const incomplete = bikes.filter((b) => b.missing.length > 0).length;
  const registeredCount = bikes.filter((b) => b.registered).length;
  const withReadings = bikes.filter((b) => b.morning || b.afternoon).length;

  async function assignRider(bike: BikeDay) {
    if (!bike.assetId || !assignRiderId) return;
    try {
      setAssignBusy(true);
      setAssignError("");
      const res = await fetch("/api/hrm/assets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "assign",
          assetId: bike.assetId,
          employeeId: assignRiderId,
          conditionNotes: "Assigned from Bike Meter Readings",
          assignedBy: "Bike Meter Readings",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "Could not assign the rider.");
      setAssigningAssetId(null);
      setAssignRiderId("");
      await loadData();
    } catch (e: any) {
      setAssignError(e?.message || "Could not assign the rider.");
    } finally {
      setAssignBusy(false);
    }
  }

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        moduleName="Workshops"
        title="Bike Meter Readings"
        subtitle="Daily fuel-meter readings (morning start + afternoon return) submitted by riders from the Bikes app."
      />

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-zinc-500">Date</span>
          <DateInput
            
            value={date}
            onChange={(e) => setDate(e.target.value)}
            className="border border-zinc-300 rounded px-3 py-2 bg-white" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-zinc-500">Bike reg no (optional)</span>
          <input
            type="text"
            value={bikeFilter}
            onChange={(e) => setBikeFilter(e.target.value)}
            placeholder="e.g. LEA-1234"
            className="border border-zinc-300 rounded px-3 py-2 bg-white"
          />
        </label>
        <button
          type="button"
          onClick={loadData}
          className="inline-flex items-center gap-2 px-4 py-2 rounded bg-zinc-900 text-white text-sm hover:bg-zinc-800"
        >
          <RefreshCw className="w-4 h-4" /> Refresh
        </button>
        {!loading && !error && (
          <span className="text-sm text-zinc-500 pb-2">
            {registeredCount} registered bike(s) · {withReadings} with readings · {incomplete} incomplete
          </span>
        )}
      </div>

      {error && (
        <div className="rounded border border-red-200 bg-red-50 text-red-700 px-4 py-3 text-sm">
          {error}
        </div>
      )}

      {!loading && !error && petrolRatePerKm == null && (
        <div className="rounded border border-amber-200 bg-amber-50 text-amber-900 px-4 py-3 text-sm flex items-center gap-2 flex-wrap">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>
            <strong>Per-km rate not set — auto fuel expense is off.</strong> Meter readings are
            recorded, but no fuel expense is created until the rate is set.
          </span>
          <Link href="/settings/auto-expenses" className="font-bold text-[#0D7A5F] underline">
            Set it in Settings → Auto Expenses
          </Link>
        </div>
      )}
      {!loading && !error && petrolRatePerKm != null && (
        <div className="rounded border border-emerald-200 bg-emerald-50 text-emerald-900 px-4 py-3 text-sm">
          Auto fuel expense is <strong>on</strong>: distance × Rs {petrolRatePerKm}/km posts to the
          rider&apos;s expenses automatically.{" "}
          <Link href="/settings/auto-expenses" className="font-bold text-[#0D7A5F] underline">
            Change rate
          </Link>
        </div>
      )}

      {loading ? (
        <div className="text-sm text-zinc-500">Loading readings…</div>
      ) : bikes.length === 0 && !error ? (
        <div className="rounded border border-zinc-200 bg-white px-4 py-8 text-center text-sm text-zinc-500">
          No registered bikes and no meter readings for this day. Register bikes in HRM → Assets
          (Company Vehicles, with registration number) and they will appear here every day.
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {bikes.map((bike) => (
            <div key={bike.bikeRegNo} className="rounded-lg border border-zinc-200 bg-white p-4 space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 font-semibold text-zinc-800">
                  <Gauge className="w-5 h-5 text-amber-500" />
                  {bike.registrationMissing ? (
                    <span>
                      {bike.assetName || bike.bikeRegNo}
                      <span className="block text-xs font-medium text-amber-600">
                        Registration number not recorded — add it in HRM → Assets so readings match
                        this bike.
                      </span>
                    </span>
                  ) : (
                    <span>
                      {bike.bikeRegNo}
                      {bike.registered && bike.assetName && (
                        <span className="block text-xs font-medium text-zinc-400">{bike.assetName}</span>
                      )}
                      {!bike.registered && (
                        <span className="block text-xs font-medium text-amber-600">
                          Not in the bike register — register it in HRM → Assets.
                        </span>
                      )}
                    </span>
                  )}
                </div>
                {bike.missing.length === 0 ? (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600">
                    <CheckCircle2 className="w-4 h-4" /> Complete
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-600">
                    <AlertTriangle className="w-4 h-4" /> Missing {bike.missing.join(" + ")}
                  </span>
                )}
              </div>

              {bike.registered && bike.assetId && (
                <div className="text-sm text-zinc-600 space-y-1.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <UserCheck className="w-4 h-4 text-[#0D7A5F]" />
                    <span>
                      Assigned rider:{" "}
                      <strong className="text-zinc-800">
                        {bike.assignedRider?.name || "Not assigned"}
                      </strong>
                    </span>
                    {assigningAssetId !== bike.assetId && (
                      <button
                        type="button"
                        onClick={() => {
                          setAssigningAssetId(bike.assetId || null);
                          setAssignRiderId(bike.assignedRider?.id || "");
                          setAssignError("");
                        }}
                        className="text-xs font-semibold text-[#0D7A5F] hover:underline"
                      >
                        {bike.assignedRider ? "Change rider" : "Assign rider"}
                      </button>
                    )}
                  </div>
                  {assigningAssetId === bike.assetId && (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <select
                        value={assignRiderId}
                        onChange={(e) => setAssignRiderId(e.target.value)}
                        className="border border-zinc-300 rounded px-2 py-1 text-sm bg-white max-w-[220px]"
                      >
                        <option value="">Select rider…</option>
                        {riders.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={assignBusy || !assignRiderId}
                        onClick={() => assignRider(bike)}
                        className="px-2.5 py-1 rounded bg-[#0D7A5F] text-white text-xs font-semibold disabled:opacity-50"
                      >
                        {assignBusy ? "Assigning…" : "Assign"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setAssigningAssetId(null)}
                        className="px-2.5 py-1 rounded bg-zinc-100 text-zinc-600 text-xs font-semibold"
                      >
                        Cancel
                      </button>
                      {assignError && <span className="text-xs text-red-600 w-full">{assignError}</span>}
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-3">
                <div>
                  <div className="text-xs uppercase tracking-wide text-zinc-400 mb-1">Morning (start)</div>
                  {bike.morning ? (
                    <ReadingCell reading={bike.morning} label="Morning" onCorrected={loadData} />
                  ) : bike.carriedStartKm != null ? (
                    <div className="text-sm text-zinc-600">
                      <span className="font-semibold text-zinc-800">
                        {bike.carriedStartKm.toLocaleString()} km
                      </span>{" "}
                      — carried from yesterday&apos;s ending reading (no morning reading submitted;
                      the rider can still submit one to override it)
                    </div>
                  ) : (
                    <ReadingCell reading={null} label="Morning" />
                  )}
                </div>
                <div>
                  <div className="text-xs uppercase tracking-wide text-zinc-400 mb-1">Afternoon (return)</div>
                  <ReadingCell reading={bike.afternoon} label="Afternoon" onCorrected={loadData} />
                </div>
              </div>

              <div className="border-t border-zinc-100 pt-3 text-sm space-y-1">
                {bike.distanceKm != null ? (
                  <div className="text-zinc-700">
                    Distance today: <strong>{bike.distanceKm.toLocaleString()} km</strong>
                  </div>
                ) : (
                  <div className="text-zinc-400">Distance available once the day&apos;s readings are in.</div>
                )}
                {bike.distanceKm != null && bike.petrolAmount == null && petrolRatePerKm == null && (
                  <div className="text-amber-700">
                    Fuel expense not created — per-km rate not set (Settings → Auto Expenses).
                  </div>
                )}
                {bike.petrolAmount != null && (
                  <div className="text-zinc-700">
                    Auto petrol expense:{" "}
                    <strong>Rs {bike.petrolAmount.toLocaleString()}</strong>
                    {bike.petrolRatePerKm != null && (
                      <span className="text-zinc-400"> ({bike.distanceKm} km × Rs {bike.petrolRatePerKm}/km)</span>
                    )}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <p className="text-xs text-zinc-400">
        Registered bikes come from HRM → Assets (Company Vehicles with a registration number). A
        registered bike with no readings today is shown as missing both readings; the assigned
        rider&apos;s app stamps this registration automatically.
      </p>
    </div>
  );
}
