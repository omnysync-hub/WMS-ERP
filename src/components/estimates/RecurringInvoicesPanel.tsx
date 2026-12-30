"use client";

/**
 * Recurring Invoices panel (2026-12-24, VIDEO-REVIEW item 1).
 * Standalone section body for the Sales nav — the integrator mounts
 * it under /estimates/recurring-invoices (estimateSections.ts +
 * EstimatesWorkspace are sales-agent owned; see build-23 report).
 * API: /api/estimates/recurring.
 */

import React, { useCallback, useEffect, useState } from "react";
import { formatCurrency, formatDate, cn } from "@/lib/utils";
import toastNotify from "@/lib/toast";
import DateField from "@/components/ui/DateField";
import { Plus, RefreshCw, Repeat, Pause, Play, Ban, Trash2 } from "lucide-react";

type Row = Record<string, any>;

const INPUT_CLS =
  "w-full h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white text-xs font-medium text-[#18181B] placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#0D7A5F] focus:ring-2 focus:ring-[#0D7A5F]/20 transition";
const LABEL_CLS = "block text-[11px] font-bold uppercase tracking-wide text-[#52525B] mb-1";
const PRIMARY_BTN =
  "h-9 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50 disabled:pointer-events-none";
const GHOST_BTN =
  "h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const TH_CLS =
  "px-3 py-2.5 text-left text-[10px] font-bold uppercase tracking-widest text-[#71717A] whitespace-nowrap";
const TD_CLS = "px-3 py-2.5 text-xs text-[#27272A] whitespace-nowrap";

const STATUS_TONE: Record<string, string> = {
  active: "bg-emerald-50 text-emerald-800 border-emerald-200",
  paused: "bg-amber-50 text-amber-800 border-amber-200",
  ended: "bg-zinc-100 text-zinc-600 border-zinc-200",
};

async function api(path: string, body?: any) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status}).`);
  return data;
}

interface LineDraft {
  description: string;
  quantity: string;
  unitRate: string;
  unit: string;
}

export default function RecurringInvoicesPanel() {
  const [templates, setTemplates] = useState<Row[]>([]);
  const [summary, setSummary] = useState<Row>({});
  const [customers, setCustomers] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState({
    customerId: "",
    title: "",
    frequency: "monthly",
    intervalCount: "1",
    startDate: "",
    endDate: "",
    dueDays: "0",
    discountPercent: "",
    taxRate: "",
  });
  const [lines, setLines] = useState<LineDraft[]>([
    { description: "", quantity: "1", unitRate: "", unit: "job" },
  ]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api("/api/estimates/recurring");
      setTemplates(Array.isArray(data.templates) ? data.templates : []);
      setSummary(data.summary || {});
    } catch (e: any) {
      toastNotify.error(e?.message || "Could not load recurring invoices.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    api("/api/customers")
      .then((data) => setCustomers(Array.isArray(data) ? data : data.customers || []))
      .catch(() => setCustomers([]));
  }, [load]);

  const act = async (fn: () => Promise<any>, ok: string) => {
    setBusy(true);
    try {
      const data = await fn();
      toastNotify.success(typeof ok === "function" ? (ok as any)(data) : ok);
      await load();
      return data;
    } catch (e: any) {
      toastNotify.error(e?.message || "Action failed.");
      return null;
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    const items = lines
      .filter((l) => l.description.trim())
      .map((l) => ({
        description: l.description.trim(),
        unit: l.unit || "job",
        quantity: Number(l.quantity) || 1,
        unitRate: Number(l.unitRate) || 0,
      }));
    if (!form.customerId) return toastNotify.error("Select a customer.");
    if (items.length === 0) return toastNotify.error("Add at least one line.");
    const data = await act(
      () =>
        api("/api/estimates/recurring", {
          action: "create",
          customerId: form.customerId,
          title: form.title || undefined,
          frequency: form.frequency,
          intervalCount: Number(form.intervalCount) || 1,
          startDate: form.startDate || undefined,
          endDate: form.endDate || undefined,
          dueDays: Number(form.dueDays) || 0,
          ...(form.discountPercent !== "" ? { discountPercent: Number(form.discountPercent) } : {}),
          ...(form.taxRate !== "" ? { taxRate: Number(form.taxRate) } : {}),
          items,
        }),
      "Recurring invoice template created."
    );
    if (data) {
      setShowCreate(false);
      setLines([{ description: "", quantity: "1", unitRate: "", unit: "job" }]);
    }
  };

  const generateDue = () =>
    act(
      () => api("/api/estimates/recurring", { action: "generate_due" }),
      "Due recurring invoices generated."
    ).then((data) => {
      if (data?.failures?.length)
        toastNotify.error(
          `${data.failures.length} period(s) failed: ${data.failures[0].templateNumber} ${data.failures[0].periodKey} — ${data.failures[0].error}`
        );
      else if (data && data.generatedCount === 0)
        toastNotify.success("Nothing due today.");
    });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-[#52525B]">
          {summary.active || 0} active · {summary.due || 0} due · {summary.paused || 0} paused ·{" "}
          {summary.ended || 0} ended
        </span>
        <div className="ml-auto flex gap-2">
          <button type="button" className={GHOST_BTN} onClick={() => void load()} disabled={loading || busy}>
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
          <button type="button" className={GHOST_BTN} onClick={() => void generateDue()} disabled={busy}>
            <Repeat className="w-3.5 h-3.5" /> Generate Due Invoices
          </button>
          <button type="button" className={PRIMARY_BTN} onClick={() => setShowCreate((v) => !v)}>
            <Plus className="w-3.5 h-3.5" /> New Recurring Invoice
          </button>
        </div>
      </div>

      {showCreate && (
        <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs p-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label className={LABEL_CLS}>Customer</label>
              <select
                className={INPUT_CLS}
                value={form.customerId}
                onChange={(e) => setForm({ ...form, customerId: e.target.value })}
              >
                <option value="">Select customer…</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={LABEL_CLS}>Title</label>
              <input
                className={INPUT_CLS}
                placeholder="e.g. Monthly AMC service"
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
              />
            </div>
            <div>
              <label className={LABEL_CLS}>Frequency</label>
              <select
                className={INPUT_CLS}
                value={form.frequency}
                onChange={(e) => setForm({ ...form, frequency: e.target.value })}
              >
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
                <option value="yearly">Yearly</option>
              </select>
            </div>
            <div>
              <label className={LABEL_CLS}>Every (interval)</label>
              <input
                type="number"
                min={1}
                className={INPUT_CLS}
                value={form.intervalCount}
                onChange={(e) => setForm({ ...form, intervalCount: e.target.value })}
              />
            </div>
            <div>
              <label className={LABEL_CLS}>First invoice date</label>
              <DateField
                className={INPUT_CLS}
                value={form.startDate}
                onChange={(e) => setForm({ ...form, startDate: e.target.value })}
              />
            </div>
            <div>
              <label className={LABEL_CLS}>End date (optional)</label>
              <DateField
                className={INPUT_CLS}
                value={form.endDate}
                onChange={(e) => setForm({ ...form, endDate: e.target.value })}
              />
            </div>
            <div>
              <label className={LABEL_CLS}>Discount % (optional)</label>
              <input type="number" min={0} max={100} className={INPUT_CLS} placeholder="0"
                value={form.discountPercent}
                onChange={(e) => setForm({ ...form, discountPercent: e.target.value })} />
            </div>
            <div>
              <label className={LABEL_CLS}>Tax % (optional)</label>
              <input type="number" min={0} max={100} className={INPUT_CLS} placeholder="0"
                value={form.taxRate}
                onChange={(e) => setForm({ ...form, taxRate: e.target.value })} />
            </div>
            <div>
              <label className={LABEL_CLS}>Due days after issue</label>
              <input
                type="number"
                min={0}
                className={INPUT_CLS}
                value={form.dueDays}
                onChange={(e) => setForm({ ...form, dueDays: e.target.value })}
              />
            </div>
          </div>

          <div className="space-y-2">
            <label className={LABEL_CLS}>Lines</label>
            {lines.map((line, idx) => (
              <div key={idx} className="grid grid-cols-12 gap-2">
                <input
                  className={cn(INPUT_CLS, "col-span-6")}
                  placeholder="Description"
                  value={line.description}
                  onChange={(e) =>
                    setLines(lines.map((l, i) => (i === idx ? { ...l, description: e.target.value } : l)))
                  }
                />
                <input
                  className={cn(INPUT_CLS, "col-span-2")}
                  placeholder="Unit"
                  value={line.unit}
                  onChange={(e) =>
                    setLines(lines.map((l, i) => (i === idx ? { ...l, unit: e.target.value } : l)))
                  }
                />
                <input
                  type="number"
                  className={cn(INPUT_CLS, "col-span-2")}
                  placeholder="Qty"
                  value={line.quantity}
                  onChange={(e) =>
                    setLines(lines.map((l, i) => (i === idx ? { ...l, quantity: e.target.value } : l)))
                  }
                />
                <input
                  type="number"
                  className={cn(INPUT_CLS, "col-span-2")}
                  placeholder="Rate (PKR)"
                  value={line.unitRate}
                  onChange={(e) =>
                    setLines(lines.map((l, i) => (i === idx ? { ...l, unitRate: e.target.value } : l)))
                  }
                />
              </div>
            ))}
            <div className="flex gap-2">
              <button
                type="button"
                className={GHOST_BTN}
                onClick={() => setLines([...lines, { description: "", quantity: "1", unitRate: "", unit: "job" }])}
              >
                <Plus className="w-3.5 h-3.5" /> Add line
              </button>
              {lines.length > 1 && (
                <button type="button" className={GHOST_BTN} onClick={() => setLines(lines.slice(0, -1))}>
                  <Trash2 className="w-3.5 h-3.5" /> Remove line
                </button>
              )}
              <button type="button" className={cn(PRIMARY_BTN, "ml-auto")} onClick={() => void create()} disabled={busy}>
                Create template
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px]">
            <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
              <tr>
                <th className={TH_CLS}>Template</th>
                <th className={TH_CLS}>Customer</th>
                <th className={TH_CLS}>Schedule</th>
                <th className={cn(TH_CLS, "text-right")}>Amount</th>
                <th className={TH_CLS}>Next run</th>
                <th className={TH_CLS}>Last invoice</th>
                <th className={TH_CLS}>Status</th>
                <th className={cn(TH_CLS, "text-right")}>Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#F4F4F5]">
              {templates.map((t) => {
                const lastRun = (t.runs || []).find((r: Row) => r.status === "generated");
                return (
                  <tr key={t.id} className="hover:bg-[#FAFAFA]">
                    <td className={cn(TD_CLS, "font-bold text-[#0D7A5F]")}>
                      {t.templateNumber}
                      <span className="block font-medium text-[#71717A]">{t.title}</span>
                    </td>
                    <td className={cn(TD_CLS, "font-semibold")}>{t.customerName}</td>
                    <td className={TD_CLS}>
                      Every {t.intervalCount > 1 ? `${t.intervalCount} ` : ""}
                      {String(t.frequency).replace(/ly$/, t.intervalCount > 1 ? "s" : "ly")}
                    </td>
                    <td className={cn(TD_CLS, "text-right font-bold tabular-nums")}>
                      {formatCurrency(Number(t.totalAmount) || 0)}
                    </td>
                    <td className={TD_CLS}>
                      {formatDate(t.nextRunDate)}
                      {t.due && (
                        <span className="ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold border bg-red-50 text-red-700 border-red-200">
                          DUE
                        </span>
                      )}
                    </td>
                    <td className={TD_CLS}>{lastRun ? lastRun.invoiceNumber : "—"}</td>
                    <td className={TD_CLS}>
                      <span
                        className={cn(
                          "inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border capitalize",
                          STATUS_TONE[t.status] || STATUS_TONE.ended
                        )}
                      >
                        {t.status}
                      </span>
                    </td>
                    <td className={cn(TD_CLS, "text-right")}>
                      <div className="inline-flex gap-1">
                        {t.status === "active" && (
                          <>
                            <button
                              type="button"
                              className={GHOST_BTN}
                              disabled={busy}
                              onClick={() =>
                                void act(
                                  () => api("/api/estimates/recurring", { action: "generate_due", templateId: t.id }),
                                  "Due invoices generated."
                                )
                              }
                            >
                              <Repeat className="w-3.5 h-3.5" /> Generate
                            </button>
                            <button
                              type="button"
                              className={GHOST_BTN}
                              disabled={busy}
                              onClick={() =>
                                void act(
                                  () => api("/api/estimates/recurring", { action: "set_status", id: t.id, status: "paused" }),
                                  "Template paused."
                                )
                              }
                            >
                              <Pause className="w-3.5 h-3.5" /> Pause
                            </button>
                          </>
                        )}
                        {t.status === "paused" && (
                          <button
                            type="button"
                            className={GHOST_BTN}
                            disabled={busy}
                            onClick={() =>
                              void act(
                                () => api("/api/estimates/recurring", { action: "set_status", id: t.id, status: "active" }),
                                "Template resumed (paused gap is not back-billed)."
                              )
                            }
                          >
                            <Play className="w-3.5 h-3.5" /> Resume
                          </button>
                        )}
                        {t.status !== "ended" && (
                          <button
                            type="button"
                            className={GHOST_BTN}
                            disabled={busy}
                            onClick={() =>
                              void act(
                                () => api("/api/estimates/recurring", { action: "set_status", id: t.id, status: "ended" }),
                                "Template ended."
                              )
                            }
                          >
                            <Ban className="w-3.5 h-3.5" /> End
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!loading && templates.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-3 py-10 text-center text-xs text-[#71717A]">
                    No recurring invoice templates yet. Create one for monthly AMC / service billing —
                    each due period generates a normal invoice.
                  </td>
                </tr>
              )}
              {loading && (
                <tr>
                  <td colSpan={8} className="px-3 py-10 text-center text-xs text-[#71717A]">
                    Loading…
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
