"use client";

import React, { useState, useEffect } from "react";
import PageHeader from "@/components/layout/PageHeader";
import { Phone, CheckCircle2, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { look } from "@/components/ui/Look";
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
    <div className="space-y-5">
      <PageHeader
        clean
        breadcrumbs={[{ label: "Settings", href: "/settings" }, { label: "Storekeeper Contact" }]}
        title="Storekeeper Contact"
        subtitle="The number technicians call from the app"
      />

      {loadError && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] bg-[#FCE4EA] px-4 py-3 text-sm text-[#B01E42]" role="alert">
          <span>Could not load the saved settings ({loadError}). What you see below is not your saved choice, so saving is off.</span>
          <button type="button" onClick={() => window.location.reload()} className={look.btn}>Retry</button>
        </div>
      )}
      <div className="grid max-w-4xl items-start gap-4 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <form onSubmit={(e) => { e.preventDefault(); void handleSave(); }} className={cn(look.panel, "p-5")}>
          <label className="block text-[13px] font-medium text-[#27272A]">
            Phone number
            <span className="relative mt-1.5 block">
              <Phone aria-hidden className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#71717A]" />
              <input type="tel" value={phone} onChange={(e) => { setPhone(e.target.value); setSaved(false); }} placeholder="e.g. 0300 1234567" disabled={loading || !!loadError} className={cn(look.input, "!pl-9")} />
            </span>
          </label>
          <p className={cn(look.sub, "mt-2")}>Leave it empty to hide the button. Phones update by themselves when the technician next opens the app.</p>
          <div className="mt-4 flex items-center gap-3">
            <button type="submit" disabled={loading || saving || !!loadError} className={look.primary}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} {saving ? "Saving…" : "Save number"}</button>
            {saved && <span role="status" className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[#0A624C]"><CheckCircle2 className="h-4 w-4" /> Saved</span>}
          </div>
        </form>

        <div className={cn(look.panel, "p-5")} aria-label="How it looks in the app">
          <p className={look.sub}>In the app</p>
          <div className="mt-2.5 rounded-[14px] bg-[#0F1115] p-4">
            <p className="text-sm font-semibold text-white">A job</p>
            <p className="text-[13px] text-[#A1A7B3]">Customer and address</p>
            {phone.trim() ? (
              <span className="mt-3 flex h-10 items-center justify-center gap-2 rounded-[10px] bg-[#0D7A5F] text-sm font-semibold text-white"><Phone className="h-4 w-4" /> Call Storekeeper</span>
            ) : (
              <span className="mt-3 flex h-10 items-center justify-center rounded-[10px] border border-dashed border-[#3A3F4A] text-[13px] text-[#A1A7B3]">No call button</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
