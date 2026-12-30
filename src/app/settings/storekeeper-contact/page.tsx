"use client";

import React, { useState, useEffect } from "react";
import PageHeader from "@/components/layout/PageHeader";
import { Phone, CheckCircle2, Loader2 } from "lucide-react";
import { notify } from "@/lib/notify";
import { useRole } from "@/contexts/RoleContext";

const SETTING_KEY = "storekeeper_phone";

export default function StorekeeperContactPage() {
  const { hasPermission, activeRole } = useRole();
  // Pass5 fix-C: accountant excluded (API mirrors this).
  const canWrite = activeRole !== "accountant" && (hasPermission("settings.accounting") || hasPermission("jobs.manage"));
  const [phone, setPhone] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/app-settings", { cache: "no-store" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Load failed (${res.status})`);
        const value = data?.settings?.[SETTING_KEY];
        if (typeof value === "string") setPhone(value);
      } catch (err: any) {
        setLoadError(err?.message || "network error");
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  async function handleSave() {
    if (loadError) return notify.error("Settings did not load — retry before saving.");
    setSaving(true);
    setSaved(false);
    try {
      const res = await fetch("/api/app-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: SETTING_KEY, value: phone }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save the number.");
      setSaved(true);
      notify.success(
        phone.trim()
          ? "Storekeeper number saved — technicians will see a Call Storekeeper button."
          : "Storekeeper number cleared — the Call Storekeeper button is hidden in the app."
      );
    } catch (err: any) {
      notify.error(err.message || "Could not save the number.");
    } finally {
      setSaving(false);
    }
  }

  if (!canWrite) {
    return (
      <div className="space-y-6">
        <PageHeader title="Storekeeper Contact" />
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-sm text-amber-900">
          You do not have permission to change these settings (needs settings.accounting or jobs.manage).
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Storekeeper Contact"
        subtitle="The number technicians tap in the mobile app to call the storekeeper."
      />

      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-800 flex flex-wrap items-center justify-between gap-2" role="alert">
          <span>Could not load the saved settings ({loadError}). The values below are defaults, NOT your saved policy — saving is disabled so they cannot overwrite it.</span>
          <button type="button" onClick={() => window.location.reload()} className="rounded-lg bg-rose-700 px-3 py-1.5 text-xs font-bold text-white">Retry</button>
        </div>
      )}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-6 max-w-xl space-y-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-lg bg-[#0D7A5F]/10 flex items-center justify-center shrink-0">
            <Phone className="w-5 h-5 text-[#0D7A5F]" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-[#18181B]">Call Storekeeper number</h3>
            <p className="text-xs text-[#71717A] mt-1 leading-relaxed">
              Shown as a &ldquo;Call Storekeeper&rdquo; button on job screens in the technician
              app. Leave it empty to hide the button. Changes reach phones the next time a
              technician signs in or the app refreshes their profile — no app update needed.
            </p>
          </div>
        </div>

        <div>
          <label className="text-[11px] font-bold text-[#18181B] block mb-1.5 uppercase tracking-wide">
            Phone number
          </label>
          <input
            type="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="e.g. 0300 1234567"
            disabled={loading || !!loadError}
            className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] text-sm focus:bg-white focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none disabled:opacity-50"
          />
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleSave}
            disabled={loading || saving || !!loadError}
            className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-[#D4D4D8] text-white rounded-lg text-xs font-bold transition inline-flex items-center gap-1.5"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
            {saving ? "Saving…" : "Save number"}
          </button>
          {saved && (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700">
              <CheckCircle2 className="w-4 h-4" /> Saved
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
