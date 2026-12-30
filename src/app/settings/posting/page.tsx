"use client";

import React, { useState, useEffect } from "react";
import PageHeader from "@/components/layout/PageHeader";
import { Landmark, CheckCircle2, Loader2 } from "lucide-react";
import { notify } from "@/lib/notify";
import { useRole } from "@/contexts/RoleContext";
import { pushSharedSettings } from "@/lib/sharedSettings";

const DEPOSIT_KEY = "deposit_into_posting";
const MISPLACED_FINALIZED_KEY = "misplaced_on_finalized";
const MISPLACED_ACCOUNT_KEY = "misplaced_recovery_account";

type CoaAccount = { code: string; name: string; level?: number; isActive?: boolean };

/**
 * Posting & Payments behaviour (decisions 2026-12-02).
 *
 * Three switches that used to be hard-coded behaviour:
 *  1. Deposit Into posting (DEC-1) — where a technician cash handover is
 *     posted in the ledger: always Cash on Hand (11101), or the account
 *     the accountant actually selected in the drawer's Deposit Into list.
 *  2. Misplaced reports on finalized jobs (DEC-2) — allowed (the original
 *     behaviour) or blocked once a job is finalized.
 *  3. Misplaced-item recovery account (C6 Q1) — which GL account a
 *     misplaced-item cash recovery is credited to. Unselected = the
 *     original behaviour (credit the customer's receivable, 11201).
 * Every default is the behaviour the system had before these options
 * existed, so nothing changes until an admin flips a switch here.
 */
export default function PostingSettingsPage() {
  const { hasPermission } = useRole();
  const canWrite = hasPermission("settings.accounting") || hasPermission("jobs.manage");
  const [depositMode, setDepositMode] = useState<"cash_on_hand" | "selected_account">("cash_on_hand");
  const [misplacedFinalized, setMisplacedFinalized] = useState<"allow" | "block">("allow");
  const [misplacedAccount, setMisplacedAccount] = useState("");
  const [accounts, setAccounts] = useState<CoaAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    (async () => {
      try {
        const [settingsRes, chartRes] = await Promise.all([
          fetch("/api/app-settings", { cache: "no-store" }),
          fetch("/api/accounts?view=chart", { cache: "no-store" }),
        ]);
        const settingsData = await settingsRes.json().catch(() => ({}));
        if (!settingsRes.ok) throw new Error(settingsData.error || `Load failed (${settingsRes.status})`);
        const settings = settingsData?.settings || {};
        if (settings[DEPOSIT_KEY] === "selected_account") setDepositMode("selected_account");
        if (settings[MISPLACED_FINALIZED_KEY] === "block") setMisplacedFinalized("block");
        if (typeof settings[MISPLACED_ACCOUNT_KEY] === "string") {
          setMisplacedAccount(settings[MISPLACED_ACCOUNT_KEY]);
        }
        const chartData = await chartRes.json().catch(() => ({}));
        const flat: CoaAccount[] = Array.isArray(chartData?.flat) ? chartData.flat : [];
        setAccounts(
          flat
            .filter((a) => a && a.code && (a.level === undefined || a.level >= 4) && a.isActive !== false)
            .sort((a, b) => a.code.localeCompare(b.code))
        );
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
      // All three keys in one atomic batch (B4 partial-save trap).
      await pushSharedSettings({
        [DEPOSIT_KEY]: depositMode,
        [MISPLACED_FINALIZED_KEY]: misplacedFinalized,
        [MISPLACED_ACCOUNT_KEY]: misplacedAccount,
      });
      setSaved(true);
      notify.success("Posting & payments settings saved — they apply to new postings right away.");
    } catch (err: any) {
      notify.error(err.message || "Could not save the settings. Nothing was saved.");
    } finally {
      setSaving(false);
    }
  }

  const radioCls = (active: boolean) =>
    `flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer transition ${
      active ? "border-[#0D7A5F] bg-emerald-50/60" : "border-[#D4D4D8] bg-white hover:bg-[#FAFAFA]"
    }`;
  const selectCls =
    "w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] text-sm focus:bg-white focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none disabled:opacity-50";

  if (!canWrite) {
    return (
      <div className="space-y-6">
        <PageHeader title="Posting & Payments" />
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-sm text-amber-900">
          You do not have permission to change these settings (needs settings.accounting or jobs.manage).
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Posting & Payments"
        subtitle="How cash handovers, misplaced items and recoveries are posted in the ledger."
      />

      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-800 flex flex-wrap items-center justify-between gap-2" role="alert">
          <span>Could not load the saved settings ({loadError}). The values below are defaults, NOT your saved policy — saving is disabled so they cannot overwrite it.</span>
          <button type="button" onClick={() => window.location.reload()} className="rounded-lg bg-rose-700 px-3 py-1.5 text-xs font-bold text-white">Retry</button>
        </div>
      )}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-6 max-w-xl space-y-6">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-lg bg-[#0D7A5F]/10 flex items-center justify-center shrink-0">
            <Landmark className="w-5 h-5 text-[#0D7A5F]" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-[#18181B]">Ledger posting behaviour</h3>
            <p className="text-xs text-[#71717A] mt-1 leading-relaxed">
              These options only change NEW postings. Anything already posted
              stays exactly as it is.
            </p>
          </div>
        </div>

        {/* DEC-1: Deposit Into posting */}
        <div className="space-y-2">
          <label className="text-[11px] font-bold text-[#18181B] block uppercase tracking-wide">
            Deposit Into posting — technician cash handover
          </label>
          <div className="space-y-2">
            <label className={radioCls(depositMode === "cash_on_hand")}>
              <input
                type="radio"
                name="deposit-mode"
                className="mt-0.5 accent-[#0D7A5F]"
                checked={depositMode === "cash_on_hand"}
                onChange={() => setDepositMode("cash_on_hand")}
                disabled={loading || !!loadError}
              />
              <span>
                <span className="block text-xs font-bold text-[#18181B]">Always post to Cash in Hand</span>
                <span className="block text-[11px] text-[#71717A] mt-0.5 leading-relaxed">
                  The account picked in &ldquo;Deposit Into&rdquo; is kept as a note on the
                  settlement, but the money is always posted to Cash in Hand (11101).
                  This is how the system has always worked.
                </span>
              </span>
            </label>
            <label className={radioCls(depositMode === "selected_account")}>
              <input
                type="radio"
                name="deposit-mode"
                className="mt-0.5 accent-[#0D7A5F]"
                checked={depositMode === "selected_account"}
                onChange={() => setDepositMode("selected_account")}
                disabled={loading || !!loadError}
              />
              <span>
                <span className="block text-xs font-bold text-[#18181B]">Post to the account staff select in Deposit Into</span>
                <span className="block text-[11px] text-[#71717A] mt-0.5 leading-relaxed">
                  The handover is posted to the cash/bank account actually chosen
                  (for example a bank account). If the chosen account cannot be
                  posted to, the handover is refused with a clear message instead
                  of quietly posting somewhere else.
                </span>
              </span>
            </label>
          </div>
        </div>

        {/* DEC-2: misplaced reports on finalized jobs */}
        <div className="space-y-2 border-t border-[#E4E4E7] pt-5">
          <label className="text-[11px] font-bold text-[#18181B] block uppercase tracking-wide">
            Misplaced item reports on finalized jobs
          </label>
          <div className="space-y-2">
            <label className={radioCls(misplacedFinalized === "allow")}>
              <input
                type="radio"
                name="misplaced-finalized"
                className="mt-0.5 accent-[#0D7A5F]"
                checked={misplacedFinalized === "allow"}
                onChange={() => setMisplacedFinalized("allow")}
                disabled={loading || !!loadError}
              />
              <span>
                <span className="block text-xs font-bold text-[#18181B]">Allow (default)</span>
                <span className="block text-[11px] text-[#71717A] mt-0.5 leading-relaxed">
                  A lost/misplaced item can be reported even after the job is
                  finalized — how the system has always worked.
                </span>
              </span>
            </label>
            <label className={radioCls(misplacedFinalized === "block")}>
              <input
                type="radio"
                name="misplaced-finalized"
                className="mt-0.5 accent-[#0D7A5F]"
                checked={misplacedFinalized === "block"}
                onChange={() => setMisplacedFinalized("block")}
                disabled={loading || !!loadError}
              />
              <span>
                <span className="block text-xs font-bold text-[#18181B]">Block once a job is finalized</span>
                <span className="block text-[11px] text-[#71717A] mt-0.5 leading-relaxed">
                  Like stock returns: once a job is finalized (or verified), a
                  misplaced-item report on it is refused.
                </span>
              </span>
            </label>
          </div>
        </div>

        {/* C6 Q1: misplaced-item recovery account */}
        <div className="space-y-2 border-t border-[#E4E4E7] pt-5">
          <label className="text-[11px] font-bold text-[#18181B] block uppercase tracking-wide">
            Misplaced-item recovery account
          </label>
          <select
            value={misplacedAccount}
            onChange={(e) => setMisplacedAccount(e.target.value)}
            disabled={loading || !!loadError}
            className={selectCls}
          >
            <option value="">Not selected — credit the customer&apos;s receivable (11201), as today</option>
            {misplacedAccount && !accounts.some((a) => a.code === misplacedAccount) && (
              <option value={misplacedAccount}>{misplacedAccount} — (saved selection)</option>
            )}
            {accounts.map((a) => (
              <option key={a.code} value={a.code}>
                {a.code} — {a.name}
              </option>
            ))}
          </select>
          <p className="text-[11px] text-[#71717A] leading-relaxed">
            When a technician pays cash on the spot for a misplaced item, the
            recovery is credited to this account. Leave it unselected to keep
            today&apos;s behaviour (the credit reduces the customer&apos;s
            receivable on that job).
          </p>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleSave}
            disabled={loading || saving || !!loadError}
            className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:bg-[#D4D4D8] text-white rounded-lg text-xs font-bold transition inline-flex items-center gap-1.5"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
            {saving ? "Saving…" : "Save settings"}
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
