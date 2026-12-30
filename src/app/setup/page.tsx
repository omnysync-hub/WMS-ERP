"use client";

import MapboxAddressInput from "@/components/maps/MapboxAddressInput";
import React, { useState, useEffect, useMemo } from "react";
import Link from "next/link";
import {
  Building,
  BookOpen,
  DollarSign,
  CheckCircle2,
  AlertCircle,
  ArrowRight,
  ArrowLeft,
  Upload,
  ShieldCheck,
  Check,
  Sliders,
  HelpCircle,
  FileSpreadsheet,
  Layers,
  ListChecks,
  Landmark,
  ReceiptText,
  Scale,
} from "lucide-react";
import { cn, formatCurrency } from "@/lib/utils";
import { pktDateString } from "@/lib/pktTime";
import AccountMappingTab from "@/components/accounts/AccountMappingTab";
import AccountingPoliciesStep from "@/components/setup/AccountingPoliciesStep";
import TreasuryAndCareOfStep from "@/components/setup/TreasuryAndCareOfStep";
import PartyOpeningBalancesStep from "@/components/setup/PartyOpeningBalancesStep";
import DateField from "@/components/ui/DateField";
import { useRole } from "@/contexts/RoleContext";

type MappingCompleteness = {
  total: number;
  configured: number;
  percentage: number;
  isComplete: boolean;
  missing?: string[];
  inactiveOrNonLeaf?: string[];
};

export default function SetupWizardPage() {
  const { hasPermission } = useRole();
  const canSetup = hasPermission("settings.accounting");
  const [confirmAfterGoLive, setConfirmAfterGoLive] = useState(false);
  const [currentStep, setCurrentStep] = useState<number>(1);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [successMsg, setSuccessMsg] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string>("");

  const [settings, setSettings] = useState<any>(null);
  const [periods, setPeriods] = useState<any[]>([]);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [openingSetup, setOpeningSetup] = useState<{
    equityAccount: { code: string; name: string } | null;
    autoAccounts: { code: string; name: string; source: string; amount: number; side: "debit" | "credit" }[];
  }>({ equityAccount: null, autoAccounts: [] });
  const [tbStatus, setTbStatus] = useState<any>({ totalDebits: 0, totalCredits: 0, variance: 0, isInBalance: true });
  const [counts, setCounts] = useState<any>({ customers: 0, vendors: 0, products: 0 });
  const [mappingCompleteness, setMappingCompleteness] = useState<MappingCompleteness | null>(null);
  const [accountingConfig, setAccountingConfig] = useState<any>(null);

  // Step 1
  const [legalName, setLegalName] = useState("");
  const [tradeName, setTradeName] = useState("");
  const [ntnNumber, setNtnNumber] = useState("");
  const [strnNumber, setStrnNumber] = useState("");
  const [addressText, setAddressText] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [fiscalYearStartMonth, setFiscalYearStartMonth] = useState<number>(7);

  // Step 2 COA
  const [coaCsvText, setCoaCsvText] = useState("");
  const [deactivateCodes, setDeactivateCodes] = useState("");

  // Step 4 Opening Balances
  const [goLiveDate, setGoLiveDate] = useState<string>(pktDateString());
  const [openingBalances, setOpeningBalances] = useState<Record<string, { debit: string; credit: string }>>({});

  // Optional master data (on go-live step)
  const [importType, setImportType] = useState<"customers" | "vendors" | "inventory">("customers");
  const [csvText, setCsvText] = useState("");

  const loadSetupStatus = async () => {
    try {
      setIsLoading(true);
      const res = await fetch("/api/setup");
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || `Failed to load setup state (${res.status})`);
      }
      if (data.success) {
        setSettings(data.settings);
        setPeriods(data.periods || []);
        setAccounts(data.accounts || []);
        setOpeningSetup(data.openingSetup || { equityAccount: null, autoAccounts: [] });
        setTbStatus(data.trialBalanceStatus);
        setCounts(data.counts || {});
        setMappingCompleteness(data.mappingCompleteness || null);
        setAccountingConfig(data.accountingConfig || null);

        if (data.settings) {
          setLegalName(data.settings.legalName || "");
          setTradeName(data.settings.tradeName || "");
          setNtnNumber(data.settings.ntnNumber || "");
          setStrnNumber(data.settings.strnNumber || "");
          setAddressText(data.settings.addressText || "");
          setPhone(data.settings.phone || "");
          setEmail(data.settings.email || "");
          setFiscalYearStartMonth(data.settings.fiscalYearStartMonth || 7);
        }

        const initialBal: Record<string, { debit: string; credit: string }> = {};
        if (data.accounts) {
          for (const a of data.accounts) {
            initialBal[a.code] = { debit: "", credit: "" };
          }
        }
        if (data.openingVoucher?.lines) {
          for (const line of data.openingVoucher.lines) {
            const autoCodes = new Set<string>([
              ...(data.openingSetup?.autoAccounts || []).map((a: any) => a.code),
              data.openingSetup?.equityAccount?.code,
            ].filter(Boolean));
            if (line.account?.code && !autoCodes.has(line.account.code)) {
              initialBal[line.account.code] = {
                debit: line.debit > 0 ? String(line.debit) : "",
                credit: line.credit > 0 ? String(line.credit) : "",
              };
            }
          }
        }
        setOpeningBalances(initialBal);
      }
    } catch (e: any) {
      setErrorMsg("Failed to load setup state: " + e.message);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadSetupStatus();
  }, []);

  const handleSaveCompany = async () => {
    try {
      setIsSubmitting(true);
      setErrorMsg("");
      const res = await fetch("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_company",
          legalName,
          tradeName,
          addressText,
          phone,
          email,
          ntnNumber,
          strnNumber,
          fiscalYearStartMonth,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to save company settings");
      setSuccessMsg("Company profile saved & fiscal periods seeded.");
      await loadSetupStatus();
      setCurrentStep(2);
    } catch (e: any) {
      setErrorMsg(e.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const parseCsvRows = (text: string) => {
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length <= 1) throw new Error("Please enter a header row plus at least one data row.");
    const header = lines[0].split(",").map((h) => h.trim().toLowerCase());
    const rows: any[] = [];
    for (let i = 1; i < lines.length; i++) {
      const parts = lines[i].split(",").map((p) => p.trim());
      const rowObj: any = {};
      header.forEach((h, idx) => {
        rowObj[h] = parts[idx];
      });
      rows.push(rowObj);
    }
    return rows;
  };

  const handleImportCoa = async () => {
    try {
      setIsSubmitting(true);
      setErrorMsg("");
      const rows = parseCsvRows(coaCsvText);
      const res = await fetch("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "import_coa", rows, companyId: "DEFAULT" }),
      });
      const data = await res.json();
      if (!res.ok) {
        const detail = data.details ? " — " + data.details.slice(0, 5).join("; ") : "";
        throw new Error((data.error || "COA import failed") + detail);
      }
      setSuccessMsg(data.message || "COA imported.");
      setCoaCsvText("");
      await loadSetupStatus();
    } catch (e: any) {
      setErrorMsg(e.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleEnsureTemplate = async () => {
    try {
      setIsSubmitting(true);
      setErrorMsg("");
      const res = await fetch("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "ensure_template_coa", companyId: "DEFAULT" }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to provision template COA");
      setSuccessMsg(data.message);
      await loadSetupStatus();
    } catch (e: any) {
      setErrorMsg(e.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSeedBaselineMappings = async () => {
    try {
      setIsSubmitting(true);
      setErrorMsg("");
      const res = await fetch("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "seed_baseline_mappings", companyId: "DEFAULT" }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to seed baseline mappings");
      setSuccessMsg(data.message);
      if (data.completeness) setMappingCompleteness(data.completeness);
      await loadSetupStatus();
    } catch (e: any) {
      setErrorMsg(e.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeactivateUnused = async () => {
    try {
      setIsSubmitting(true);
      setErrorMsg("");
      const codes = deactivateCodes
        .split(/[,\s]+/)
        .map((c) => c.trim())
        .filter(Boolean);
      if (!codes.length) throw new Error("Enter one or more account codes to deactivate.");
      const res = await fetch("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "deactivate_unused_defaults", codes }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Deactivate failed");
      setSuccessMsg(`Deactivation processed for ${data.results?.length || 0} code(s). Posted history is never deleted.`);
      setDeactivateCodes("");
      await loadSetupStatus();
    } catch (e: any) {
      setErrorMsg(e.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Control accounts filled from party balances and the balancing equity account are not typed in.
  const skipCodes = useMemo(
    () =>
      new Set<string>(
        [...openingSetup.autoAccounts.map((a) => a.code), openingSetup.equityAccount?.code || ""].filter(Boolean)
      ),
    [openingSetup]
  );

  const calculatedTotals = useMemo(() => {
    let debits = 0;
    let credits = 0;
    for (const auto of openingSetup.autoAccounts) {
      if (!auto.amount) continue;
      if (auto.side === "debit") debits += Math.abs(auto.amount);
      else credits += Math.abs(auto.amount);
    }
    for (const code in openingBalances) {
      if (skipCodes.has(code)) continue;
      const d = parseFloat(openingBalances[code]?.debit) || 0;
      const c = parseFloat(openingBalances[code]?.credit) || 0;
      debits += d;
      credits += c;
    }
    const diff = Math.round((debits - credits) * 100) / 100;
    const eq = openingSetup.equityAccount ? `${openingSetup.equityAccount.code} ${openingSetup.equityAccount.name}` : "Opening Balance Equity";
    return {
      totalDebits: Math.round(debits * 100) / 100,
      totalCredits: Math.round(credits * 100) / 100,
      difference: diff,
      equityOffsetSide: diff > 0 ? `Credit ${eq}` : diff < 0 ? `Debit ${eq}` : "Zero (Exact Balance)",
    };
  }, [openingBalances, openingSetup, skipCodes]);

  const handlePostOpeningBalances = async () => {
    if (settings?.isSetupCompleted && !confirmAfterGoLive) {
      setErrorMsg("Go-live is complete: tick the confirmation below before re-posting opening balances, or post a dated adjusting journal instead.");
      return;
    }
    try {
      setIsSubmitting(true);
      setErrorMsg("");
      const rows = [];
      for (const code in openingBalances) {
        if (skipCodes.has(code)) continue;
        const d = parseFloat(openingBalances[code]?.debit) || 0;
        const c = parseFloat(openingBalances[code]?.credit) || 0;
        if (d < 0 || c < 0) throw new Error(`Account ${code}: amounts cannot be negative.`);
        if (d > 0 || c > 0) rows.push({ accountCode: code, debit: d, credit: c });
      }
      if (rows.length === 0 && !openingSetup.autoAccounts.some((a) => a.amount))
        throw new Error("Please enter at least one opening balance.");

      const res = await fetch("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "post_opening_balances", balances: rows, goLiveDate, confirmAfterGoLive }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to post opening balances");
      setSuccessMsg(data.message);
      await loadSetupStatus();
      setCurrentStep(8);
    } catch (e: any) {
      setErrorMsg(e.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleImportCsv = async () => {
    try {
      setIsSubmitting(true);
      setErrorMsg("");
      const rows = parseCsvRows(csvText);
      const res = await fetch("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "import_master_data", dataType: importType, rows }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to import data");
      setSuccessMsg(data.message);
      setCsvText("");
      await loadSetupStatus();
    } catch (e: any) {
      setErrorMsg(e.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCompleteGoLive = async () => {
    try {
      setIsSubmitting(true);
      setErrorMsg("");
      const res = await fetch("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "complete_setup" }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to sign off setup");
      setSuccessMsg("Setup complete — operational modules unlocked.");
      await loadSetupStatus();
    } catch (e: any) {
      setErrorMsg(e.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const steps = [
    { num: 1, label: "1. Company", icon: Building },
    { num: 2, label: "2. Chart of Accounts", icon: BookOpen },
    { num: 3, label: "3. Account Mapping", icon: Sliders },
    { num: 4, label: "4. Policies", icon: ReceiptText },
    { num: 5, label: "5. Treasury", icon: Landmark },
    { num: 6, label: "6. Party Balances", icon: Scale },
    { num: 7, label: "7. GL Balances", icon: DollarSign },
    { num: 8, label: "8. Go-Live", icon: ShieldCheck },
  ];

  const mappingOk = !!mappingCompleteness?.isComplete;
  const canGoLive = mappingOk && !!tbStatus?.isInBalance && !!accountingConfig?.complete;

  if (!canSetup) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-amber-200 rounded-2xl p-6 space-y-3">
          <h1 className="text-base font-bold text-[#18181B]">Accounting Setup & Go-Live</h1>
          <p className="text-sm text-amber-900">
            You do not have permission to run the setup wizard (needs settings.accounting).
          </p>
          <Link href="/settings" className="inline-block px-4 py-2 rounded-xl bg-[#0D7A5F] text-white text-xs font-bold">
            Back to Settings
          </Link>
        </div>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center text-xs text-[#71717A]">
        Loading setup wizard…
      </div>
    );
  }

  if (errorMsg && !settings) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-rose-200 rounded-2xl p-6 space-y-3" role="alert">
          <h1 className="text-base font-bold text-[#18181B]">Setup could not load</h1>
          <p className="text-sm text-rose-800">{errorMsg}</p>
          <button
            type="button"
            onClick={() => loadSetupStatus()}
            className="px-4 py-2 rounded-xl bg-[#0D7A5F] text-white text-xs font-bold"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F8F9FA] text-[#18181B] font-sans pb-20">
      <header className="bg-white border-b border-[#E4E4E7] px-6 py-4 sticky top-0 z-30 shadow-2xs">
        <div className="max-w-6xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#0D7A5F] text-white flex items-center justify-center font-bold shadow-xs">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-base font-bold text-[#18181B] flex items-center gap-2">
                Client Onboarding & Go-Live Setup
                {settings?.isSetupCompleted && (
                  <span className="text-[10px] uppercase font-mono px-2 py-0.5 rounded-full bg-emerald-100 text-[#065F46] font-bold border border-emerald-200">
                    Live
                  </span>
                )}
              </h1>
              <p className="text-xs text-[#71717A]">
                Company → COA → mappings → policies → treasury → party ledgers → GL opening balances → sign off.
              </p>
            </div>
          </div>
          <Link
            href="/accounts"
            className="text-xs font-semibold text-[#71717A] hover:text-[#18181B] hover:bg-[#F4F4F5] px-3 py-1.5 rounded-lg transition"
          >
            Exit to Accounts
          </Link>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-6 py-8 space-y-6">
        {settings?.isSetupCompleted && (
          <div className="p-3.5 bg-amber-50 border border-amber-200 text-amber-900 rounded-xl text-xs font-semibold" role="alert">
            Go-live is already complete. Editing setup steps changes live configuration; changing opening
            balances rewrites posted history and needs the explicit confirmation on the balances steps —
            a dated adjusting journal is preferred.
          </div>
        )}
        <div className="bg-white rounded-2xl border border-[#E4E4E7] p-4 shadow-xs">
          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-2 text-center text-xs">
            {steps.map((s) => {
              const Icon = s.icon;
              const isActive = currentStep === s.num;
              const isPast = currentStep > s.num;
              return (
                <button
                  key={s.num}
                  type="button"
                  onClick={() => {
                    if (s.num > 3 && !mappingOk && !settings?.isSetupCompleted) {
                      setErrorMsg("Map all required transaction types to active leaf accounts before continuing past Account Mapping (100% completeness).");
                      setCurrentStep(3);
                      return;
                    }
                    setCurrentStep(s.num);
                  }}
                  title={s.num > 3 && !mappingOk && !settings?.isSetupCompleted ? "Finish account mapping first" : undefined}
                  className={cn(
                    "p-2.5 rounded-xl border flex flex-col items-center gap-1 transition",
                    isActive
                      ? "bg-emerald-50 border-[#0D7A5F] text-[#0D7A5F] font-bold shadow-xs"
                      : isPast
                      ? "bg-[#FAFAFA] border-emerald-200 text-emerald-800"
                      : "bg-[#F9FAFB] border-[#EDEDED] text-[#71717A] opacity-70"
                  )}
                >
                  <div className="flex items-center gap-1.5">
                    {isPast ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Icon className="w-3.5 h-3.5" />}
                    <span>{s.label}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {errorMsg && (
          <div className="p-4 bg-rose-50 border border-rose-200 text-rose-700 rounded-xl text-xs font-semibold flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
        {successMsg && (
          <div className="p-4 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-xs font-semibold flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{successMsg}</span>
          </div>
        )}

        {/* STEP 1 — Company */}
        {currentStep === 1 && (
          <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-xs p-6 space-y-6">
            <div className="border-b border-[#E4E4E7] pb-4">
              <h2 className="text-sm font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                <Building className="w-4 h-4 text-[#0D7A5F]" />
                Step 1: Company Profile & Fiscal Calendar
              </h2>
              <p className="text-xs text-[#71717A] mt-1">
                Legal entity details. Saving seeds 12 open monthly fiscal periods for companyId DEFAULT.
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              {[
                ["Legal Company Name", legalName, setLegalName],
                ["Trade / Brand Name", tradeName, setTradeName],
                ["National Tax Number (NTN)", ntnNumber, setNtnNumber],
                ["Sales Tax Registration (STRN)", strnNumber, setStrnNumber],
                ["Phone", phone, setPhone],
                ["Finance Email", email, setEmail],
              ].map(([label, val, setter]: any) => (
                <div key={label}>
                  <label className="text-[#71717A] font-semibold block mb-1">{label}</label>
                  <input
                    type="text"
                    value={val}
                    onChange={(e) => setter(e.target.value)}
                    className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 text-xs outline-hidden"
                  />
                </div>
              ))}
              <div className="md:col-span-2">
                <label className="text-[#71717A] font-semibold block mb-1">Registered Address</label>
                <MapboxAddressInput
                  value={addressText}
                  onChange={setAddressText}
                  className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 text-xs outline-hidden"
                />
              </div>
              <div>
                <label className="text-[#71717A] font-semibold block mb-1">Fiscal Year Start Month</label>
                <select
                  value={fiscalYearStartMonth}
                  onChange={(e) => setFiscalYearStartMonth(Number(e.target.value))}
                  className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 text-xs outline-hidden"
                >
                  {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                    <option key={m} value={m}>
                      {new Date(2000, m - 1, 1).toLocaleString("en", { month: "long" })}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="flex justify-end pt-4 border-t border-[#E4E4E7]">
              <button
                type="button"
                onClick={handleSaveCompany}
                disabled={isSubmitting}
                className="px-5 py-2.5 bg-[#0D7A5F] hover:bg-[#0A634D] disabled:opacity-50 text-white font-bold text-xs rounded-xl shadow-xs transition flex items-center gap-2"
              >
                {isSubmitting ? "Saving…" : "Save Profile & Continue"}
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {/* STEP 2 — COA */}
        {currentStep === 2 && (
          <div className="space-y-4">
            <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-xs p-6 space-y-4">
              <div className="border-b border-[#E4E4E7] pb-4">
                <h2 className="text-sm font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                  <BookOpen className="w-4 h-4 text-[#0D7A5F]" />
                  Step 2: Chart of Accounts
                </h2>
                <p className="text-xs text-[#71717A] mt-1">
                  Import your client COA, start from the Workman template, or deactivate unused defaults (never deletes posted history).
                </p>
              </div>

              <div className="p-3 rounded-xl bg-sky-50 border border-sky-200 text-[11px] text-sky-950 space-y-1">
                <div className="flex items-center gap-1.5 font-bold">
                  <HelpCircle className="w-3.5 h-3.5" />
                  CSV / Excel export format
                </div>
                <p>
                  Columns: <code className="font-mono bg-white/80 px-1 rounded">code, name, type, parentCode?, isActive?</code>
                </p>
                <p>
                  <strong>type</strong> must be one of: asset, contra_asset, liability, equity, revenue, contra_revenue, expense, contra_expense.
                  Codes must be unique. Only active level-4 (leaf) accounts can be mapped in the next step.
                </p>
                <p className="font-mono text-[10px] text-sky-900">
                  Example: 11115,Client Operating Bank,asset,1110,true
                </p>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={handleEnsureTemplate}
                  disabled={isSubmitting}
                  className="px-4 py-2 bg-[#18181B] hover:bg-black text-white text-xs font-bold rounded-xl disabled:opacity-50 flex items-center gap-1.5"
                >
                  <Layers className="w-3.5 h-3.5" />
                  Start from Workman template
                </button>
                <button
                  type="button"
                  onClick={handleSeedBaselineMappings}
                  disabled={isSubmitting}
                  className="px-4 py-2 border border-[#0D7A5F] text-[#0D7A5F] text-xs font-bold rounded-xl hover:bg-emerald-50 disabled:opacity-50"
                >
                  Apply baseline mappings for template codes
                </button>
              </div>

              <div>
                <label className="text-xs font-semibold text-[#71717A] flex items-center gap-1.5 mb-1">
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  Paste COA CSV (header + rows)
                </label>
                <textarea
                  value={coaCsvText}
                  onChange={(e) => setCoaCsvText(e.target.value)}
                  rows={8}
                  placeholder={"code,name,type,parentCode,isActive\n11115,Client Operating Bank,asset,1110,true"}
                  className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-3 font-mono text-[11px] outline-hidden"
                />
                <button
                  type="button"
                  onClick={handleImportCoa}
                  disabled={isSubmitting || !coaCsvText.trim()}
                  className="mt-2 px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A634D] text-white text-xs font-bold rounded-xl disabled:opacity-50 flex items-center gap-1.5"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Import / Replace COA rows
                </button>
              </div>

              <div className="pt-2 border-t border-[#E4E4E7]">
                <label className="text-xs font-semibold text-[#71717A] block mb-1">
                  Deactivate unused Workman defaults (codes, comma-separated)
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={deactivateCodes}
                    onChange={(e) => setDeactivateCodes(e.target.value)}
                    placeholder="e.g. 1011, 1020"
                    className="flex-1 bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 font-mono text-xs outline-hidden"
                  />
                  <button
                    type="button"
                    onClick={handleDeactivateUnused}
                    disabled={isSubmitting}
                    className="px-4 py-2 border border-amber-300 text-amber-900 bg-amber-50 text-xs font-bold rounded-xl disabled:opacity-50"
                  >
                    Deactivate
                  </button>
                </div>
                <p className="text-[10px] text-[#71717A] mt-1">
                  Soft-deactivates only. Accounts with journal history are never deleted.
                </p>
              </div>

              <div className="p-3 bg-[#F9FAFB] rounded-xl border border-[#E4E4E7]">
                <span className="text-xs font-bold text-[#18181B] block mb-2">
                  Active leaf accounts ({accounts.length})
                </span>
                <div className="max-h-48 overflow-y-auto font-mono text-[11px] divide-y divide-[#EDEDED] bg-white rounded-lg border border-[#E4E4E7]">
                  {accounts.map((acc) => (
                    <div key={acc.id} className="p-2 flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-[#0D7A5F]">{acc.code}</span>
                        <span>{acc.name}</span>
                      </div>
                      <span className="text-[10px] uppercase text-[#71717A]">{acc.type}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex justify-between pt-2 border-t border-[#E4E4E7]">
                <button type="button" onClick={() => setCurrentStep(1)} className="px-4 py-2 border border-[#E4E4E7] rounded-xl text-xs font-bold text-[#71717A] flex items-center gap-1">
                  <ArrowLeft className="w-3.5 h-3.5" /> Back
                </button>
                <button
                  type="button"
                  onClick={() => setCurrentStep(3)}
                  className="px-5 py-2.5 bg-[#0D7A5F] hover:bg-[#0A634D] text-white font-bold text-xs rounded-xl flex items-center gap-2"
                >
                  Continue to Account Mapping <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* STEP 3 — Mapping */}
        {currentStep === 3 && (
          <div className="space-y-4">
            <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-xs p-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                    <Sliders className="w-4 h-4 text-[#0D7A5F]" />
                    Step 3: Account Mapping
                  </h2>
                  <p className="text-xs text-[#71717A] mt-1">
                    Every row is a money movement generated by Workman. Select one of your existing ledger accounts or create a custom account directly against the row. Accounts may be reused where appropriate; completeness must reach 100% before go-live.
                  </p>
                </div>
                <div
                  className={cn(
                    "px-3 py-2 rounded-xl border text-xs font-bold font-mono",
                    mappingOk ? "bg-emerald-50 border-emerald-200 text-emerald-900" : "bg-amber-50 border-amber-200 text-amber-950"
                  )}
                >
                  {mappingCompleteness
                    ? `${mappingCompleteness.configured}/${mappingCompleteness.total} (${mappingCompleteness.percentage}%)`
                    : "—"}
                </div>
              </div>
            </div>

            <AccountMappingTab
              setupMode
              initialSubTab="mappings"
              onCompletenessChange={(c) => {
                if (c) setMappingCompleteness(c as MappingCompleteness);
              }}
            />

            <div className="flex justify-between">
              <button type="button" onClick={() => setCurrentStep(2)} className="px-4 py-2 border border-[#E4E4E7] rounded-xl text-xs font-bold text-[#71717A] flex items-center gap-1">
                <ArrowLeft className="w-3.5 h-3.5" /> Back
              </button>
              <button
                type="button"
                onClick={() => {
                  if (!mappingOk) {
                    setErrorMsg("Map all required transaction types to active leaf accounts before continuing (100% completeness).");
                    return;
                  }
                  setErrorMsg("");
                  setCurrentStep(4);
                }}
                className="px-5 py-2.5 bg-[#0D7A5F] hover:bg-[#0A634D] text-white font-bold text-xs rounded-xl flex items-center gap-2"
              >
                {mappingOk ? "Continue to Accounting Policies" : "Completeness gate — finish mappings"}
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {currentStep === 4 && (
          <AccountingPoliciesStep
            config={accountingConfig}
            accounts={accounts}
            isSubmitting={isSubmitting}
            setIsSubmitting={setIsSubmitting}
            onBack={() => setCurrentStep(3)}
            onError={setErrorMsg}
            onSaved={async (message) => { setSuccessMsg(message); await loadSetupStatus(); setCurrentStep(5); }}
          />
        )}

        {currentStep === 5 && (
          <TreasuryAndCareOfStep
            config={accountingConfig}
            accounts={accounts}
            isSubmitting={isSubmitting}
            setIsSubmitting={setIsSubmitting}
            onBack={() => setCurrentStep(4)}
            onError={setErrorMsg}
            onSaved={async (message) => { setSuccessMsg(message); await loadSetupStatus(); setCurrentStep(6); }}
          />
        )}

        {currentStep === 6 && (
          <PartyOpeningBalancesStep
            config={accountingConfig}
            postingDate={goLiveDate}
            confirmAfterGoLive={confirmAfterGoLive}
            isSetupCompleted={Boolean(settings?.isSetupCompleted)}
            onConfirmAfterGoLiveChange={setConfirmAfterGoLive}
            isSubmitting={isSubmitting}
            setIsSubmitting={setIsSubmitting}
            onBack={() => setCurrentStep(5)}
            onError={setErrorMsg}
            onSaved={async (message) => { setSuccessMsg(message); await loadSetupStatus(); setCurrentStep(7); }}
          />
        )}

        {/* STEP 7 — General ledger opening balances */}
        {currentStep === 7 && (
          <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-xs p-6 space-y-6">
            <div className="border-b border-[#E4E4E7] pb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                  <DollarSign className="w-4 h-4 text-[#0D7A5F]" />
                  Step 7: General Ledger Opening Balances
                </h2>
                <p className="text-xs text-[#71717A] mt-1">
                  Enter trial-balance cutover amounts. Net difference offsets to the mapped opening_balance_equity account.
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="font-semibold text-[#71717A]">Go-Live Date:</span>
                <DateField
                  value={goLiveDate}
                  onChange={(e) => setGoLiveDate(e.target.value)}
                  className="bg-[#F9FAFB] border border-[#D4D4D8] rounded-lg px-2.5 py-1.5 font-bold text-xs"
                />
              </div>
            </div>

            <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl flex flex-col sm:flex-row items-center justify-between gap-3 text-xs">
              <div>
                <span className="text-[11px] font-bold text-emerald-900 block">Opening voucher math</span>
                <span className="text-xs text-emerald-800">
                  Debits: <strong>{formatCurrency(calculatedTotals.totalDebits)}</strong> | Credits:{" "}
                  <strong>{formatCurrency(calculatedTotals.totalCredits)}</strong>
                </span>
              </div>
              <div className="text-right">
                <span className="text-[10px] uppercase font-bold text-emerald-900 block">Automatic offset</span>
                <span className="font-mono font-bold text-sm text-[#065F46]">
                  {calculatedTotals.equityOffsetSide} ({formatCurrency(Math.abs(calculatedTotals.difference))})
                </span>
              </div>
            </div>

            {openingSetup.autoAccounts.length > 0 && (
              <div className="p-3 bg-sky-50 border border-sky-200 rounded-xl text-xs space-y-1">
                <div className="font-bold text-sky-950">Filled automatically from Party Opening Balances</div>
                {openingSetup.autoAccounts.map((a) => (
                  <div key={a.code} className="flex justify-between text-sky-900">
                    <span>
                      {a.code} {a.name} <span className="text-sky-700">({a.source})</span>
                    </span>
                    <span className="font-mono font-bold">
                      {a.amount ? `${a.side === "debit" ? "Dr" : "Cr"} ${formatCurrency(Math.abs(a.amount))}` : "0"}
                    </span>
                  </div>
                ))}
                <div className="text-[11px] text-sky-800">
                  To change these, edit the customer / supplier / employee balances in the Party Opening Balances step.
                  {openingSetup.equityAccount
                    ? ` Any difference is posted to ${openingSetup.equityAccount.code} ${openingSetup.equityAccount.name}.`
                    : ""}
                </div>
              </div>
            )}

            <div className="max-h-96 overflow-y-auto border border-[#E4E4E7] rounded-xl">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-[#F4F4F5] border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase">
                    <th className="py-2.5 px-4">Code</th>
                    <th className="py-2.5 px-4">Account</th>
                    <th className="py-2.5 px-3">Type</th>
                    <th className="py-2.5 px-4 text-right">Debit</th>
                    <th className="py-2.5 px-4 text-right">Credit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {accounts
                    .filter((a) => !skipCodes.has(a.code))
                    .map((acc) => {
                      const isNormalDebit = ["asset", "expense", "contra_revenue"].includes(acc.type); // contra_asset / contra_expense are credit-normal
                      return (
                        <tr key={acc.id} className="hover:bg-[#F9FAFB]">
                          <td className="py-2 px-4 font-mono font-bold text-[#0D7A5F]">{acc.code}</td>
                          <td className="py-2 px-4 font-medium">{acc.name}</td>
                          <td className="py-2 px-3 capitalize text-[#71717A]">{acc.type}</td>
                          <td className="py-2 px-4 text-right">
                            <input
                              type="number"
                              placeholder={isNormalDebit ? "0" : ""}
                              value={openingBalances[acc.code]?.debit || ""}
                              onChange={(e) =>
                                setOpeningBalances((prev) => ({
                                  ...prev,
                                  [acc.code]: {
                                    debit: e.target.value,
                                    credit: e.target.value ? "" : prev[acc.code]?.credit || "",
                                  },
                                }))
                              }
                              className="w-28 bg-[#F9FAFB] border border-[#D4D4D8] rounded-lg p-1.5 text-right font-mono text-xs outline-hidden"
                            />
                          </td>
                          <td className="py-2 px-4 text-right">
                            <input
                              type="number"
                              placeholder={!isNormalDebit ? "0" : ""}
                              value={openingBalances[acc.code]?.credit || ""}
                              onChange={(e) =>
                                setOpeningBalances((prev) => ({
                                  ...prev,
                                  [acc.code]: {
                                    credit: e.target.value,
                                    debit: e.target.value ? "" : prev[acc.code]?.debit || "",
                                  },
                                }))
                              }
                              className="w-28 bg-[#F9FAFB] border border-[#D4D4D8] rounded-lg p-1.5 text-right font-mono text-xs outline-hidden"
                            />
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>

            {settings?.isSetupCompleted && (
              <label className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={confirmAfterGoLive}
                  onChange={(e) => setConfirmAfterGoLive(e.target.checked)}
                />
                <span>
                  I understand go-live is complete and posting opening balances now rewrites posted
                  history. (Prefer a dated adjusting journal instead.)
                </span>
              </label>
            )}
            <div className="flex justify-between pt-2 border-t border-[#E4E4E7]">
              <button type="button" onClick={() => setCurrentStep(6)} className="px-4 py-2 border border-[#E4E4E7] rounded-xl text-xs font-bold text-[#71717A]">
                Back
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setCurrentStep(8)}
                  className="px-4 py-2 border border-[#E4E4E7] rounded-xl text-xs font-bold text-[#71717A]"
                >
                  Skip for now
                </button>
                <button
                  type="button"
                  onClick={handlePostOpeningBalances}
                  disabled={isSubmitting}
                  className="px-5 py-2.5 bg-[#0D7A5F] hover:bg-[#0A634D] disabled:opacity-50 text-white font-bold text-xs rounded-xl flex items-center gap-2"
                >
                  {isSubmitting ? "Posting…" : "Post Opening Balances"}
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* STEP 8 — Go-live */}
        {currentStep === 8 && (
          <div className="space-y-4">
            <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-xs p-6 space-y-5">
              <div className="border-b border-[#E4E4E7] pb-4">
                <h2 className="text-sm font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-[#0D7A5F]" />
                  Step 8: Completeness Gate & Go-Live
                </h2>
                <p className="text-xs text-[#71717A] mt-1">
                  Go-live is blocked until all required mappings point to active leaf accounts and the trial balance is in equilibrium.
                </p>
              </div>

              <div className="space-y-3 text-xs">
                {[
                  {
                    ok: !!settings?.legalName,
                    title: "Company profile",
                    detail: settings?.legalName || "Missing",
                  },
                  {
                    ok: periods.length > 0,
                    title: "Fiscal periods",
                    detail: `${periods.length} periods initialized`,
                  },
                  {
                    ok: accounts.length > 0,
                    title: "Chart of Accounts (active leaves)",
                    detail: `${accounts.length} leaf accounts`,
                  },
                  {
                    ok: mappingOk,
                    title: "Account mapping completeness",
                    detail: mappingCompleteness
                      ? `${mappingCompleteness.configured}/${mappingCompleteness.total} (${mappingCompleteness.percentage}%)`
                      : "Unknown",
                  },
                  {
                    ok: !!accountingConfig?.readiness?.policies,
                    title: "Accounting policies",
                    detail: accountingConfig?.readiness?.policies ? "Taxes, numbering, payments, aging, and expenses configured" : "Incomplete",
                  },
                  {
                    ok: !!accountingConfig?.readiness?.financialAccounts,
                    title: "Cash and bank accounts",
                    detail: `${accountingConfig?.financialAccounts?.filter((item: any) => item.isActive).length || 0} active account(s)`,
                  },
                  {
                    ok: !!accountingConfig?.readiness?.careOf,
                    title: "Care-of ledgers",
                    detail: accountingConfig?.readiness?.careOf ? "Reviewed and linked" : "Review required",
                  },
                  {
                    ok: !!accountingConfig?.readiness?.partyBalances,
                    title: "Party opening balances",
                    detail: accountingConfig?.readiness?.partyBalances ? `${accountingConfig?.partyOpeningBalances?.length || 0} balance(s), including confirmed zero` : "Not confirmed",
                  },
                  {
                    ok: !!tbStatus.isInBalance,
                    title: "Trial balance equilibrium",
                    detail: `Debits ${formatCurrency(tbStatus.totalDebits)} / Credits ${formatCurrency(tbStatus.totalCredits)} (var ${tbStatus.variance})`,
                  },
                ].map((item) => (
                  <div
                    key={item.title}
                    className={cn(
                      "p-3 rounded-xl border flex items-center justify-between",
                      item.ok ? "border-emerald-200 bg-emerald-50" : "border-rose-200 bg-rose-50"
                    )}
                  >
                    <div className="flex items-center gap-2.5">
                      {item.ok ? (
                        <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                      ) : (
                        <AlertCircle className="w-5 h-5 text-rose-600" />
                      )}
                      <div>
                        <span className={cn("font-bold block", item.ok ? "text-emerald-950" : "text-rose-950")}>
                          {item.title}
                        </span>
                        <span className={cn("text-[11px]", item.ok ? "text-emerald-800" : "text-rose-800")}>
                          {item.detail}
                        </span>
                      </div>
                    </div>
                    <span
                      className={cn(
                        "text-[10px] font-bold font-mono px-2 py-0.5 rounded",
                        item.ok ? "bg-emerald-200 text-emerald-900" : "bg-rose-200 text-rose-900"
                      )}
                    >
                      {item.ok ? "OK" : "BLOCKED"}
                    </span>
                  </div>
                ))}
              </div>

              <div className="p-4 rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] space-y-2">
                <div className="flex items-center gap-2 text-xs font-bold text-[#18181B]">
                  <ListChecks className="w-4 h-4 text-[#0D7A5F]" />
                  Light smoke checklist (manual)
                </div>
                <ul className="text-[11px] text-[#52525B] list-disc pl-5 space-y-1">
                  <li>Create a draft job and confirm revenue/COGS mappings resolve without AccountMappingError.</li>
                  <li>Post a small cash receipt and verify it hits the mapped receiving account.</li>
                  <li>Open Trial Balance / P&amp;L from Accounts and confirm figures look sane.</li>
                </ul>
              </div>

              {/* Optional master data */}
              <details className="rounded-xl border border-[#E4E4E7] p-4 text-xs">
                <summary className="font-bold cursor-pointer text-[#18181B]">Optional: import customers / vendors / inventory</summary>
                <div className="mt-3 space-y-2">
                  <div className="flex gap-2">
                    {(["customers", "vendors", "inventory"] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setImportType(t)}
                        className={cn(
                          "px-3 py-1.5 rounded-lg border text-[11px] font-bold capitalize",
                          importType === t ? "bg-emerald-50 border-[#0D7A5F] text-[#0D7A5F]" : "border-[#E4E4E7] text-[#71717A]"
                        )}
                      >
                        {t} ({counts[t] || 0})
                      </button>
                    ))}
                  </div>
                  <textarea
                    value={csvText}
                    onChange={(e) => setCsvText(e.target.value)}
                    rows={5}
                    placeholder="Paste CSV with header row…"
                    className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 font-mono text-[11px]"
                  />
                  <button
                    type="button"
                    onClick={handleImportCsv}
                    disabled={isSubmitting || !csvText.trim()}
                    className="px-4 py-2 bg-[#18181B] text-white text-xs font-bold rounded-xl disabled:opacity-50"
                  >
                    Import {importType}
                  </button>
                </div>
              </details>

              <div className="p-6 bg-[#FAFAFA] rounded-xl border border-[#E4E4E7] text-center space-y-3">
                {settings?.isSetupCompleted ? (
                  <div className="space-y-2">
                    <div className="inline-flex items-center gap-1.5 text-emerald-700 font-bold text-sm">
                      <CheckCircle2 className="w-5 h-5" />
                      Setup signed off — system is live
                    </div>
                    <div className="flex justify-center gap-3 pt-1">
                      <Link href="/accounts" className="px-5 py-2.5 bg-[#0D7A5F] text-white font-bold text-xs rounded-xl">
                        Open Accounts
                      </Link>
                      <Link href="/settings/accounting" className="px-5 py-2.5 bg-[#18181B] text-white font-bold text-xs rounded-xl">
                        Accounting Settings
                      </Link>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {!canGoLive && (
                      <p className="text-[11px] text-rose-700 font-semibold">
                        Complete every accounting onboarding stage, finish account mapping, and reconcile the trial balance before signing off.
                      </p>
                    )}
                    <button
                      type="button"
                      onClick={handleCompleteGoLive}
                      disabled={isSubmitting || !canGoLive}
                      title={!canGoLive ? "Finish account mapping, reconcile the trial balance and complete every onboarding stage first" : undefined}
                      className="px-6 py-3 bg-[#0D7A5F] hover:bg-[#0A634D] disabled:opacity-50 text-white font-black text-sm rounded-xl shadow-md inline-flex items-center gap-2"
                    >
                      <ShieldCheck className="w-5 h-5" />
                      {isSubmitting ? "Signing off…" : "Sign Off Setup & Go Live"}
                    </button>
                  </div>
                )}
              </div>

              <div className="flex justify-start">
                <button type="button" onClick={() => setCurrentStep(7)} className="px-4 py-2 border border-[#E4E4E7] rounded-xl text-xs font-bold text-[#71717A]">
                  Back
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
