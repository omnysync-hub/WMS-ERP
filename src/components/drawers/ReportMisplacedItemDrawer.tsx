"use client";

import React, { useEffect, useMemo, useState } from "react";
import SideDrawer from "@/components/ui/SideDrawer";
import { AlertTriangle, Check, AlertCircle, Banknote } from "lucide-react";
import { isServiceItem } from "@/lib/utils";
import { isJobCompleted } from "@/lib/jobStatus";

interface MisplacedLineItem {
  id: string;
  item: string;
  qtyIssued: number;
  qtyUsed: number;
  qtyReturned: number;
  qtyMisplaced: number;
  maxReturnable: number;
  selected: boolean;
  quantity: number;
}

/** Fuzzy item-name match (same rule as RecordStockReturnDrawer's matcher):
 *  stock-return rows and misplaced-history metas store the item as free
 *  text, so match on containment either way. */
function itemTextMatches(storedItem: string, description: string): boolean {
  if (!storedItem || !description) return false;
  const a = storedItem.toLowerCase();
  const b = description.toLowerCase();
  return a.includes(b) || b.includes(a.split(" [unused")[0].trim());
}

interface ReportMisplacedItemDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  job: any;
  actor: string;
  onSuccess?: () => void;
}

// Built-in receiving accounts, replaced by the live chart as soon as it loads
// (accounting-config financialAccounts → cashbook view). 11105 is the default:
// it is where misplaced-item collections have always been posted.
const BUILT_IN_RECEIVING_ACCOUNTS: Array<{ code: string; name: string; isDefault?: boolean }> = [
  { code: "11101", name: "Cash on Hand / Main Drawer" },
  { code: "11102", name: "Petty Cash" },
  { code: "11103", name: "Operating Bank Account" },
  { code: "11105", name: "Cash with Technicians (Field Collection)", isDefault: true },
];

function cleanDescription(desc: string): string {
  return (desc || "")
    .replace(/\s*\[Service Added by.*?\]/gi, "")
    .replace(/\s*\[Discount.*?\]/gi, "")
    .trim();
}

export default function ReportMisplacedItemDrawer({
  isOpen,
  onClose,
  job,
  actor,
  onSuccess,
}: ReportMisplacedItemDrawerProps) {
  const [lines, setLines] = useState<MisplacedLineItem[]>([]);
  const [commonReason, setCommonReason] = useState("");
  const [showAdHoc, setShowAdHoc] = useState(false);
  const [adHocItem, setAdHocItem] = useState("");
  const [adHocQty, setAdHocQty] = useState("1");
  const [cashCollectedAmount, setCashCollectedAmount] = useState("");
  const [cashReceiptNotes, setCashReceiptNotes] = useState("");
  const [receivingAccounts, setReceivingAccounts] =
    useState<Array<{ code: string; name: string; isDefault?: boolean }>>(BUILT_IN_RECEIVING_ACCOUNTS);
  const [cashReceivedAccountCode, setCashReceivedAccountCode] = useState("11105");
  const [receivingAccountsLoaded, setReceivingAccountsLoaded] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  // DEC-2 (2026-12-02): Settings → Posting & Payments can block misplaced
  // reports on finalized jobs; the API enforces it, this only mirrors the
  // state so the accountant sees why before submitting.
  const [finalizedBlocked, setFinalizedBlocked] = useState(false);
  // Module 10 collect-later: unpaid misplaced reports (reported without
  // cash) with a per-item collect form. Hisaab stays blocked until paid.
  const [unpaidAmounts, setUnpaidAmounts] = useState<Record<string, string>>({});
  const [collectingItem, setCollectingItem] = useState<string | null>(null);
  const [collectSuccess, setCollectSuccess] = useState("");
  const jobCompleted = job ? isJobCompleted(job) : false;
  const unpaidReports: Array<{ item: string; qty: number }> = job?.misplacedReports?.unpaid || [];

  useEffect(() => {
    if (!isOpen || !job) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/app-settings", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json().catch(() => ({}));
        const isFinalized =
          Boolean(job.finalizedAt) || job.status === "Finalized" || job.status === "Verified";
        if (!cancelled) {
          setFinalizedBlocked(data?.settings?.misplaced_on_finalized === "block" && isFinalized);
        }
      } catch {
        // mirror only — the server enforces the rule either way
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, job]);

  useEffect(() => {
    if (!isOpen || !job) return;

    setErrorMsg("");
    setCollectSuccess("");
    setUnpaidAmounts({});
    setCashCollectedAmount("");
    setCashReceiptNotes("");
    setCashReceivedAccountCode("11105");
    setCommonReason("Technician reported item misplaced/lost on site during work execution");
    setShowAdHoc(false);
    setAdHocItem("");
    setAdHocQty("1");

    const items: any[] = Array.isArray(job.items) ? job.items : [];
    const returns: any[] = Array.isArray(job.stockReturns) ? job.stockReturns : [];
    // Prior misplaced records live in the job's status-history metas (there
    // is no misplaced-items table — JobsService.reportMisplacedItem reads
    // the same metas for its server-side cap).
    const misplacedMetas: Array<{ item: string; qty: number }> = [];
    for (const h of Array.isArray(job.statusHistory) ? job.statusHistory : []) {
      if (!h?.metaJson || !String(h.metaJson).includes("misplaced_item_by_technician")) continue;
      try {
        const meta = JSON.parse(h.metaJson);
        if (meta.action === "misplaced_item_by_technician" && meta.item) {
          misplacedMetas.push({ item: String(meta.item), qty: Number(meta.qtyMisplaced) || 0 });
        }
      } catch { /* unparseable legacy meta — ignore */ }
    }
    const parsedLines: MisplacedLineItem[] = [];

    for (const it of items) {
      const desc = cleanDescription(it.description);
      if (!desc || desc.includes("[Discount Requested:")) continue;
      // Client feedback 2026-12-02: services are not physical stock and can
      // never be "misplaced" — the picker lists physical inventory only
      // (same isServiceItem split the job page itself uses).
      if (isServiceItem(it)) continue;

      const qtyIssued = Number(it.quantityPlanned) || 1;
      const hasActual = it.quantityActual !== null && it.quantityActual !== undefined;
      const qtyUsed = hasActual ? Number(it.quantityActual) : qtyIssued;
      const qtyReturned = returns
        .filter((r) => r.acknowledgedAt && itemTextMatches(String(r.item || ""), desc))
        .reduce((s: number, r: any) => s + (Number(r.qtyReturned) || 0), 0);
      const qtyMisplaced = misplacedMetas
        .filter((m) => itemTextMatches(m.item, desc))
        .reduce((s, m) => s + m.qty, 0);
      // Default + cap = what is still out with the technician: issued,
      // minus used, minus already returned, minus already misplaced.
      const unreturned = Math.max(0, qtyIssued - qtyUsed - qtyReturned - qtyMisplaced);
      if (unreturned <= 0) continue;

      parsedLines.push({
        id: it.id,
        item: desc,
        qtyIssued,
        qtyUsed,
        qtyReturned,
        qtyMisplaced,
        maxReturnable: unreturned,
        selected: false,
        quantity: unreturned,
      });
    }

    setLines(parsedLines);
  }, [isOpen, job]);

  // Receiving accounts for the collected cash come from the real chart:
  // configured cash/bank accounts (/api/accounting-config financialAccounts —
  // readable by any signed-in role), falling back to the accounts cashbook
  // view (the server's cash/bank leaf set), falling back to the built-ins.
  useEffect(() => {
    if (!isOpen || receivingAccountsLoaded) return;
    let cancelled = false;
    (async () => {
      let list: Array<{ code: string; name: string; isDefault?: boolean }> = [];
      try {
        const res = await fetch("/api/accounting-config");
        if (res.ok) {
          const data = await res.json();
          list = (data.financialAccounts || [])
            .filter((fa: any) => fa.isActive !== false && fa.ledgerAccount?.code)
            .map((fa: any) => ({
              code: fa.ledgerAccount.code,
              name: fa.name || fa.ledgerAccount.name,
              isDefault: Boolean(fa.isDefault),
            }));
        }
      } catch {
        // fall through to the cashbook view
      }
      if (list.length === 0) {
        try {
          const res = await fetch("/api/accounts?view=cashbook");
          if (res.ok) {
            const data = await res.json();
            list = (data.cashAccounts || []).map((a: any) => ({ code: a.code, name: a.name }));
          }
        } catch {
          // keep the built-in defaults
        }
      }
      if (cancelled) return;
      setReceivingAccountsLoaded(true);
      if (list.length > 0) {
        setReceivingAccounts(list);
        setCashReceivedAccountCode((current) => {
          if (current && list.some((a) => a.code === current)) return current;
          if (list.some((a) => a.code === "11105")) return "11105";
          return list.find((a) => a.isDefault)?.code || list[0].code;
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, receivingAccountsLoaded]);

  const selectedLines = useMemo(() => lines.filter((l) => l.selected && l.quantity > 0), [lines]);
  const hasAdHoc = showAdHoc && adHocItem.trim().length > 0 && Number(adHocQty) > 0;
  const totalCount = selectedLines.length + (hasAdHoc ? 1 : 0);

  const updateLine = (id: string, patch: Partial<MisplacedLineItem>) => {
    setLines((prev) =>
      prev.map((l) => {
        if (l.id !== id) return l;
        const updated = { ...l, ...patch };
        if (typeof patch.quantity === "number") {
          updated.quantity = Math.min(Math.max(1, patch.quantity), l.maxReturnable);
        }
        return updated;
      })
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (totalCount === 0) {
      setErrorMsg("Please select at least one issued item or enter an unlisted item to report as misplaced.");
      return;
    }

    if (!commonReason.trim()) {
      setErrorMsg("Please provide a reason / circumstance for the misplaced item(s).");
      return;
    }

    try {
      setIsSubmitting(true);
      setErrorMsg("");

      const itemsToReport: Array<{ item: string; quantity: number; reason: string }> = [
        ...selectedLines.map((l) => ({
          item: l.item,
          quantity: Number(l.quantity),
          reason: commonReason.trim(),
        })),
      ];

      if (hasAdHoc) {
        itemsToReport.push({
          item: adHocItem.trim(),
          quantity: Number(adHocQty),
          reason: commonReason.trim(),
        });
      }

      // Payment is compulsory on a completed job; before completion cash
      // collection is barred, so the report is recorded unpaid and hisaab
      // stays blocked until the payment is collected after completion.
      if (jobCompleted && (!cashCollectedAmount || Number(cashCollectedAmount) <= 0)) {
        setErrorMsg("Please enter the compulsory cash amount collected from technician.");
        return;
      }

      const res = await fetch(`/api/jobs/${job.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "record_misplaced_item",
          technicianId: job?.assignedTechnicianId,
          items: itemsToReport,
          reason: commonReason.trim(),
          actor: actor,
          collectCashNow: jobCompleted,
          cashAmount: jobCompleted ? Number(cashCollectedAmount) : undefined,
          cashNotes: cashReceiptNotes.trim() || undefined,
          cashAccountCode: jobCompleted ? cashReceivedAccountCode || undefined : undefined,
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to record misplaced item(s)");
      }

      onSuccess?.();
      onClose();
    } catch (err: any) {
      setErrorMsg(err.message || "Failed to log misplaced item(s).");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCollectUnpaid = async (item: string, qty: number) => {
    const amount = Number(unpaidAmounts[item]);
    if (!amount || amount <= 0) {
      setErrorMsg(`Enter the cash amount collected for ${item}.`);
      return;
    }
    try {
      setCollectingItem(item);
      setErrorMsg("");
      const res = await fetch(`/api/jobs/${job.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "record_misplaced_payment",
          technicianId: job?.assignedTechnicianId,
          item,
          quantity: qty,
          cashAmount: amount,
          cashNotes: cashReceiptNotes.trim() || undefined,
          cashAccountCode: cashReceivedAccountCode || undefined,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to collect misplaced payment");
      }
      setCollectSuccess(`Misplaced payment collected for ${qty}x ${item}. Hisaab unblocks once no stock is outstanding.`);
      onSuccess?.();
    } catch (err: any) {
      setErrorMsg(err.message || "Failed to collect misplaced payment.");
    } finally {
      setCollectingItem(null);
    }
  };

  const techName = job?.assignedTechnician?.name || "Technician";

  return (
    <SideDrawer
      isOpen={isOpen}
      onClose={onClose}
      width="max-w-lg"
      title={
        <span className="inline-flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-600" />
          Report Misplaced Item
        </span>
      }
      subtitle={`Work Order #${job?.jobNumber || "—"} · Tech: ${techName}`}
      footer={
        <div className="flex items-center justify-between gap-3 w-full">
          <span className="text-[11px] text-[#71717A]">
            {totalCount > 0 ? `${totalCount} item(s) selected` : "No items selected"}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-3.5 py-1.5 text-xs text-[#71717A] hover:text-[#18181B] font-medium rounded-lg hover:bg-[#F4F4F5] transition"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={isSubmitting || totalCount === 0 || finalizedBlocked}
              className="px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-lg text-xs font-bold transition shadow-xs inline-flex items-center gap-1.5"
            >
              <Check className="w-3.5 h-3.5" />
              {isSubmitting ? "Logging..." : `Log Misplaced (${totalCount})`}
            </button>
          </div>
        </div>
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4 text-xs">
        {finalizedBlocked && (
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 text-xs flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <span>
              This job is finalized. Misplaced-item reports on finalized jobs are switched off in
              Settings → Posting & Payments, so this report cannot be logged.
            </span>
          </div>
        )}
        {errorMsg && (
          <div className="p-3 bg-rose-50 border border-rose-200 rounded-lg text-rose-800 text-xs flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}


        {collectSuccess && (
          <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-900 text-xs flex items-start gap-2">
            <Check className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            <span>{collectSuccess}</span>
          </div>
        )}

        {/* Unpaid misplaced reports — collect the payment to unblock hisaab */}
        {unpaidReports.length > 0 && (
          <div className="p-3.5 bg-rose-50/70 border border-rose-300 rounded-xl space-y-2.5">
            <div className="flex items-center gap-1.5">
              <Banknote className="w-4 h-4 text-rose-700" />
              <span className="font-bold text-rose-950 text-xs">
                Misplaced payment pending — hisaab is blocked
              </span>
            </div>
            <p className="text-[11px] text-rose-900">
              These items were reported misplaced without payment. Collect the cash from the
              technician here; the amount is your judgement (item value / agreed recovery).
            </p>
            {unpaidReports.map((u) => (
              <div key={u.item} className="flex items-center gap-2 flex-wrap bg-white border border-rose-200 rounded-lg p-2">
                <span className="font-semibold text-[#18181B] flex-1 min-w-[140px]">
                  {u.qty}x {u.item}
                </span>
                <input
                  type="number"
                  min="1"
                  placeholder="PKR collected"
                  value={unpaidAmounts[u.item] || ""}
                  onChange={(e) => setUnpaidAmounts({ ...unpaidAmounts, [u.item]: e.target.value })}
                  className="w-32 bg-white px-2 py-1.5 rounded-md border border-rose-300 font-mono font-bold text-xs text-right focus:ring-2 focus:ring-rose-600 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={collectingItem === u.item || !jobCompleted}
                  onClick={() => handleCollectUnpaid(u.item, u.qty)}
                  className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-lg text-xs font-bold transition"
                >
                  {collectingItem === u.item ? "Collecting..." : "Collect payment"}
                </button>
              </div>
            ))}
            {!jobCompleted && (
              <p className="text-[11px] text-rose-800">
                The job is not completed yet — the payment can be collected after completion.
              </p>
            )}
          </div>
        )}

        {/* Issued Items Checklist */}
        <div className="space-y-2">
          {lines.length === 0 ? (
            <div className="py-6 text-center border border-dashed border-[#E4E4E7] rounded-xl bg-[#FAFAFA] p-4">
              <p className="text-xs text-[#71717A]">No unused material items left to report on this work order.</p>
              <p className="text-[11px] text-[#A1A1AA] mt-0.5">Use the unlisted item option below to report missing equipment.</p>
            </div>
          ) : (
            <div className="space-y-2 max-h-[320px] overflow-y-auto pr-1">
              <div className="grid grid-cols-[auto_1fr_90px] gap-2 px-1 text-[10px] font-bold uppercase tracking-wider text-[#71717A]">
                <span></span>
                <span>Issued Item</span>
                <span className="text-right">Misplaced Qty</span>
              </div>

              {lines.map((line) => (
                <div
                  key={line.id}
                  className={`p-2.5 rounded-lg border transition ${
                    line.selected
                      ? "border-rose-300 bg-rose-50/40 shadow-2xs"
                      : "border-[#E4E4E7] bg-white hover:border-[#D4D4D8]"
                  }`}
                >
                  <div className="grid grid-cols-[auto_1fr_90px] gap-2 items-center">
                    <input
                      type="checkbox"
                      checked={line.selected}
                      onChange={(e) => updateLine(line.id, { selected: e.target.checked })}
                      className="rounded border-[#D4D4D8] text-rose-600 focus:ring-rose-600"
                      aria-label={`Select ${line.item}`}
                    />
                    <div className="min-w-0">
                      <p className="font-semibold text-[#18181B] truncate" title={line.item}>
                        {line.item}
                      </p>
                      <div className="flex items-center gap-2 mt-0.5 text-[10px] text-[#71717A]">
                        <span>Issued: <strong className="font-mono text-[#18181B]">{line.qtyIssued}</strong></span>
                        <span>•</span>
                        <span>Used: <strong className="font-mono text-[#18181B]">{line.qtyUsed}</strong></span>
                        {line.qtyReturned > 0 && (
                          <>
                            <span>•</span>
                            <span>Returned: <strong className="font-mono text-[#18181B]">{line.qtyReturned}</strong></span>
                          </>
                        )}
                        {line.qtyMisplaced > 0 && (
                          <>
                            <span>•</span>
                            <span>Misplaced: <strong className="font-mono text-[#18181B]">{line.qtyMisplaced}</strong></span>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="text-right">
                      <input
                        type="number"
                        min="1"
                        max={line.maxReturnable}
                        disabled={!line.selected}
                        value={line.quantity}
                        onChange={(e) => updateLine(line.id, { quantity: Number(e.target.value) || 1 })}
                        className="w-full bg-[#F4F4F5] disabled:bg-[#E4E4E7] p-1.5 rounded-md border border-[#D4D4D8] font-mono font-bold text-xs text-right focus:bg-white focus:ring-2 focus:ring-rose-600 focus:outline-none"
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Ad-hoc / Unlisted Item Toggle */}
        <div className="pt-2 border-t border-[#E4E4E7]">
          {!showAdHoc ? (
            <button
              type="button"
              onClick={() => setShowAdHoc(true)}
              className="text-xs font-semibold text-rose-700 hover:text-rose-800 hover:underline inline-flex items-center gap-1"
            >
              + Report unlisted tool or custom item
            </button>
          ) : (
            <div className="p-3 bg-rose-50/70 border border-rose-200 rounded-xl space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold text-rose-950">Unlisted Tool / Custom Item</span>
                <button
                  type="button"
                  onClick={() => {
                    setShowAdHoc(false);
                    setAdHocItem("");
                    setAdHocQty("1");
                  }}
                  className="text-[10px] text-[#71717A] hover:text-[#18181B]"
                >
                  Cancel
                </button>
              </div>
              <p className="text-[11px] text-rose-900">
                An unlisted item only unblocks hisaab if its name matches an issued inventory line
                on this job. Otherwise the cash is recovered but the issued stock stays outstanding.
              </p>
              <div className="grid grid-cols-[1fr_80px] gap-2">
                <div>
                  <label className="text-[10px] font-semibold text-rose-900 block mb-0.5">Item Name *</label>
                  <input
                    type="text"
                    placeholder="e.g. Vacuum Gauge Adapter or Wrench Set"
                    value={adHocItem}
                    onChange={(e) => setAdHocItem(e.target.value)}
                    className="w-full bg-white p-2 rounded-md border border-rose-200 text-xs focus:ring-2 focus:ring-rose-600 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-semibold text-rose-900 block mb-0.5">Qty *</label>
                  <input
                    type="number"
                    min="1"
                    placeholder="1"
                    value={adHocQty}
                    onChange={(e) => setAdHocQty(e.target.value)}
                    className="w-full bg-white p-2 rounded-md border border-rose-200 font-mono font-bold text-xs text-right focus:ring-2 focus:ring-rose-600 focus:outline-none"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Reason / Circumstances */}
        <div>
          <label className="font-semibold text-[#18181B] block mb-1">
            Circumstances / Reason *
          </label>
          <textarea
            rows={2}
            required
            value={commonReason}
            onChange={(e) => setCommonReason(e.target.value)}
            placeholder="State why this item was not returned to warehouse..."
            className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#D4D4D8] text-xs focus:bg-white focus:ring-2 focus:ring-rose-600 focus:outline-none"
          />
        </div>

        {/* Compulsory On-the-spot Cash Collection (completed jobs) */}
        {!jobCompleted ? (
          <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl text-[11px] text-amber-950 space-y-1">
            <p className="font-bold text-xs">Report now, collect after completion</p>
            <p>
              Cash cannot be collected before the job is completed. This report is recorded
              without payment and the job&apos;s hisaab stays blocked until the misplaced payment
              is collected from this same drawer after completion.
            </p>
          </div>
        ) : (
        <div className="p-3.5 bg-emerald-50/70 border border-emerald-200 rounded-xl space-y-3">
          <div className="flex items-center gap-1.5">
            <Banknote className="w-4 h-4 text-emerald-700" />
            <span className="font-bold text-emerald-950 text-xs">
              Collect On-the-Spot Cash from Technician <span className="text-red-500">*</span>
            </span>
          </div>
          <p className="text-[11px] text-emerald-900">
            Payment is compulsory — without it hisaab stays blocked. The amount is your judgement
            (item value / agreed recovery); it is not tied to the line rate.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label className="text-[10px] font-bold text-emerald-950 uppercase tracking-wider block mb-1">
                Amount Collected (PKR) <span className="text-red-500">*</span>
              </label>
              <div className="relative">
                <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs font-semibold text-emerald-700">
                  PKR
                </span>
                <input
                  type="number"
                  min="1"
                  required
                  placeholder="e.g. 1500"
                  value={cashCollectedAmount}
                  onChange={(e) => setCashCollectedAmount(e.target.value)}
                  className="w-full bg-white pl-12 pr-3 py-1.5 rounded-lg border border-emerald-300 text-xs font-mono font-bold text-emerald-950 focus:ring-2 focus:ring-emerald-600 focus:outline-none"
                />
              </div>
            </div>

            <div>
              <label className="text-[10px] font-bold text-emerald-950 uppercase tracking-wider block mb-1">
                Receipt / Notes (Optional)
              </label>
              <input
                type="text"
                placeholder="Receipt # / Note"
                value={cashReceiptNotes}
                onChange={(e) => setCashReceiptNotes(e.target.value)}
                className="w-full bg-white px-3 py-1.5 rounded-lg border border-emerald-300 text-xs text-emerald-950 focus:ring-2 focus:ring-emerald-600 focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label className="text-[10px] font-bold text-emerald-950 uppercase tracking-wider block mb-1">
              Money Received Into <span className="text-red-500">*</span>
            </label>
            <select
              value={cashReceivedAccountCode}
              onChange={(e) => setCashReceivedAccountCode(e.target.value)}
              className="w-full bg-white px-3 py-1.5 rounded-lg border border-emerald-300 text-xs text-emerald-950 focus:ring-2 focus:ring-emerald-600 focus:outline-none"
            >
              {receivingAccounts.map((a) => (
                <option key={a.code} value={a.code}>
                  {a.code} — {a.name}
                </option>
              ))}
            </select>
            <p className="text-[10px] text-emerald-800/70 mt-1">
              The collected cash is posted into this account (default: 11105 Cash with Technicians).
            </p>
          </div>
        </div>
        )}
      </form>
    </SideDrawer>
  );
}
