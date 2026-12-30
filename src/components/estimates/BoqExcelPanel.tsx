"use client";

// BOQ / Estimate / Quotation Excel tools (2026-12-27): download the
// fixed-column template, import a client sheet with preview + errors
// before anything is saved, and edit the template defaults (terms,
// tax label/rate, GST mode, column toggles). Saving imported lines
// goes through the normal create drawer, so numbering, approval and
// conversion flows are untouched.

import React, { useEffect, useMemo, useState } from "react";
import { Download, FileSpreadsheet, RefreshCw, Settings2, Upload, X, AlertCircle } from "lucide-react";
import { formatCurrency, cn } from "@/lib/utils";
import toastNotify from "@/lib/toast";
import {
  DEFAULT_BOQ_TEMPLATE,
  normalizeBoqTemplateSettings,
  type BoqTemplateSettings,
  type GstMode,
} from "@/lib/estimates/boqTemplate";

const INPUT_CLS =
  "w-full h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white text-xs font-medium text-[#18181B] placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#0D7A5F] focus:ring-2 focus:ring-[#0D7A5F]/20 transition";
const LABEL_CLS = "block text-[11px] font-bold uppercase tracking-wide text-[#52525B] mb-1";
const PRIMARY_BTN =
  "h-9 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50 disabled:pointer-events-none";
const GHOST_BTN =
  "h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50 disabled:pointer-events-none";

export interface ImportedBoq {
  kind: "ESTIMATE" | "BOQ" | "QUOTATION";
  customerName: string;
  gstMode: GstMode;
  taxRate: string;
  taxLabel: string;
  terms: string;
  lines: any[];
}

async function downloadXlsx(url: string, filename: string) {
  const res = await fetch(url);
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new Error(data?.error || `Download failed (${res.status})`);
  }
  const blob = await res.blob();
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(href);
}

export async function downloadEstimateExcel(id: string, number: string) {
  await downloadXlsx(
    `/api/estimates/excel?action=export&id=${encodeURIComponent(id)}`,
    `${number || "estimate"}.xlsx`
  );
}

function Modal({
  title, subtitle, onClose, children, footer, wide,
}: {
  title: string; subtitle?: string; onClose: () => void;
  children: React.ReactNode; footer?: React.ReactNode; wide?: boolean;
}) {
  // Escape closes (QA 2026-12-27: Template Settings ignored Escape).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className={cn("w-full rounded-2xl bg-white shadow-xl my-6", wide ? "max-w-5xl" : "max-w-3xl")}>
        <div className="flex items-start justify-between gap-3 border-b border-[#E4E4E7] px-5 py-4">
          <div>
            <h2 className="text-sm font-extrabold text-[#18181B]">{title}</h2>
            {subtitle && <p className="mt-0.5 text-xs text-[#71717A]">{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1.5 rounded-lg text-[#71717A] hover:bg-[#F4F4F5]">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-5 py-4 space-y-4 max-h-[70vh] overflow-y-auto">{children}</div>
        {footer && <div className="flex flex-wrap items-center gap-2 border-t border-[#E4E4E7] px-5 py-3.5">{footer}</div>}
      </div>
    </div>
  );
}

export default function BoqExcelTools({
  canCreate,
  canSettings,
  onUseLines,
  onTemplateSaved,
}: {
  canCreate: boolean;
  canSettings: boolean;
  onUseLines: (data: ImportedBoq) => void;
  onTemplateSaved?: (settings: BoqTemplateSettings) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sheets, setSheets] = useState<any[]>([]);
  const [sheetChoice, setSheetChoice] = useState<string>("0");
  const [importError, setImportError] = useState<string | null>(null);
  const [gstMode, setGstMode] = useState<GstMode>("none");
  const [taxRate, setTaxRate] = useState("18");
  const [terms, setTerms] = useState("");
  const [settings, setSettings] = useState<BoqTemplateSettings>({ ...DEFAULT_BOQ_TEMPLATE });
  const [settingsError, setSettingsError] = useState<string | null>(null);

  const chosen = useMemo(() => {
    if (!sheets.length) return null;
    if (sheetChoice === "all") {
      const usable = sheets.filter((s) => s.lines?.length);
      const lines = usable.flatMap((s) =>
        s.lines.map((l: any) => ({ ...l, section: l.section || s.sheetName }))
      );
      return {
        sheetName: "All sheets",
        kind: usable[0]?.kind || "boq",
        customerName: usable.find((s) => s.customerName)?.customerName || "",
        taxLabel: usable[0]?.taxLabel || "GST",
        lines,
        errors: usable.flatMap((s) => s.errors || []),
        warnings: usable.flatMap((s) => s.warnings || []),
        subtotal: lines.reduce((sum: number, l: any) => sum + Number(l.qty || 0) * Number(l.saleRate || 0), 0),
      };
    }
    return sheets[Number(sheetChoice)] || sheets[0];
  }, [sheets, sheetChoice]);

  function applySheet(sheet: any) {
    if (!sheet) return;
    setGstMode(sheet.gstMode || "none");
    setTaxRate(sheet.taxRate ? String(sheet.taxRate) : "18");
    setTerms(sheet.terms || "");
  }

  async function previewFile(file: File | null) {
    if (!file) return;
    setImportError(null);
    setBusy("import");
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/estimates/excel", { method: "POST", body: form });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (Array.isArray(data?.sheets)) setSheets(data.sheets);
        throw new Error(data?.error || `Import preview failed (${res.status})`);
      }
      const parsed = Array.isArray(data?.sheets) ? data.sheets : [];
      setSheets(parsed);
      const firstUsable = parsed.findIndex((s: any) => s.lines?.length);
      setSheetChoice(String(firstUsable >= 0 ? firstUsable : 0));
      applySheet(parsed[firstUsable >= 0 ? firstUsable : 0]);
    } catch (e: any) {
      setImportError(e?.message || "Could not read that file.");
    } finally {
      setBusy(null);
    }
  }

  async function openSettings() {
    setSettingsError(null);
    setSettingsOpen(true);
    try {
      const res = await fetch("/api/estimates?view=boq-template");
      const data = await res.json().catch(() => null);
      if (res.ok && data?.boqTemplate) setSettings(normalizeBoqTemplateSettings(data.boqTemplate));
    } catch {
      /* defaults stay editable */
    }
  }

  async function saveSettings() {
    setBusy("settings");
    setSettingsError(null);
    try {
      const res = await fetch("/api/estimates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "set_boq_template", boqTemplate: settings }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `Save failed (${res.status})`);
      const saved = normalizeBoqTemplateSettings(data?.boqTemplate || settings);
      setSettings(saved);
      onTemplateSaved?.(saved);
      toastNotify.success("BOQ template settings saved");
      setSettingsOpen(false);
    } catch (e: any) {
      setSettingsError(e?.message || "Could not save template settings.");
    } finally {
      setBusy(null);
    }
  }

  const gstAmount = useMemo(() => {
    if (!chosen || gstMode === "none") return 0;
    const rate = Number(taxRate) || 0;
    const subtotal = Number(chosen.subtotal) || 0;
    return gstMode === "inclusive" && rate > 0
      ? Math.round((subtotal - subtotal / (1 + rate / 100)) * 100) / 100
      : Math.round(subtotal * rate) / 100;
  }, [chosen, gstMode, taxRate]);

  return (
    <>
      <button
        type="button"
        className={GHOST_BTN}
        disabled={busy !== null}
        title="Download the fixed-column BOQ / estimate / quotation Excel template"
        onClick={async () => {
          setBusy("template");
          try {
            await downloadXlsx("/api/estimates/excel?action=template&kind=boq", "boq-template.xlsx");
          } catch (e: any) {
            toastNotify.error(e?.message || "Template download failed");
          } finally {
            setBusy(null);
          }
        }}
      >
        {busy === "template" ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
        Excel Template
      </button>
      {canCreate && (
        <button
          type="button"
          className={GHOST_BTN}
          title="Import a BOQ / quotation Excel or CSV with preview before saving"
          onClick={() => { setImportOpen(true); setImportError(null); }}
        >
          <Upload className="w-3.5 h-3.5" /> Import Excel
        </button>
      )}
      {canSettings && (
        <button type="button" className={GHOST_BTN} title="Edit BOQ template terms, GST defaults and columns" onClick={openSettings}>
          <Settings2 className="w-3.5 h-3.5" /> Template Settings
        </button>
      )}

      {importOpen && (
        <Modal
          wide
          title="Import BOQ / Estimate / Quotation from Excel"
          subtitle="Template format and client sheets are both read. Preview first — nothing is saved until you create the document."
          onClose={() => setImportOpen(false)}
          footer={
            <>
              <span className="mr-auto text-xs font-semibold text-[#52525B]">
                {chosen?.lines?.length
                  ? `${chosen.lines.length} lines · Subtotal ${formatCurrency(Number(chosen.subtotal) || 0)}${gstMode !== "none" ? ` · GST ${formatCurrency(gstAmount)} (${gstMode})` : " · No GST"}`
                  : "Choose a file to preview its lines."}
              </span>
              <button type="button" className={GHOST_BTN} onClick={() => setImportOpen(false)}>Cancel</button>
              <button
                type="button"
                className={PRIMARY_BTN}
                disabled={!chosen?.lines?.length}
                onClick={() => {
                  if (!chosen) return;
                  onUseLines({
                    kind: chosen.kind === "boq" ? "BOQ" : chosen.kind === "quotation" ? "QUOTATION" : "ESTIMATE",
                    customerName: chosen.customerName || "",
                    gstMode,
                    taxRate: gstMode === "none" ? "" : taxRate,
                    taxLabel: chosen.taxLabel || "GST",
                    terms,
                    lines: chosen.lines,
                  });
                  setImportOpen(false);
                }}
              >
                <FileSpreadsheet className="w-3.5 h-3.5" /> Use These Lines
              </button>
            </>
          }
        >
          <label className="flex items-center gap-2 rounded-xl border border-dashed border-[#D4D4D8] bg-[#FAFAFA] px-3.5 py-3 text-xs font-semibold text-[#52525B] cursor-pointer hover:border-[#0D7A5F]/60 transition">
            {busy === "import" ? <RefreshCw className="w-4 h-4 animate-spin text-[#0D7A5F]" /> : <Upload className="w-4 h-4 text-[#0D7A5F]" />}
            Choose .xlsx or .csv (max 5 MB) — sections, material/labour split, model/TR and brand sheets are detected
            <input
              type="file"
              accept=".xlsx,.csv"
              className="hidden"
              onChange={(e) => { previewFile(e.target.files?.[0] || null); e.target.value = ""; }}
            />
          </label>
          {importError && (
            <p role="alert" className="flex items-center gap-1.5 text-xs font-semibold text-rose-600">
              <AlertCircle className="w-3.5 h-3.5" /> {importError}
            </p>
          )}
          {sheets.length > 1 && (
            <div>
              <label className={LABEL_CLS}>Sheet</label>
              <select
                value={sheetChoice}
                onChange={(e) => {
                  setSheetChoice(e.target.value);
                  if (e.target.value !== "all") applySheet(sheets[Number(e.target.value)]);
                }}
                className={INPUT_CLS}
              >
                {sheets.map((s, i) => (
                  <option key={i} value={String(i)}>{s.sheetName} — {s.lines?.length || 0} lines</option>
                ))}
                <option value="all">All sheets together (sheet name becomes section)</option>
              </select>
            </div>
          )}
          {chosen && (
            <>
              {(chosen.errors?.length > 0 || chosen.warnings?.length > 0) && (
                // Capped scroll box (QA 2026-12-27): a sheet full of
                // warnings must not fill half the preview modal.
                <div className="rounded-xl border border-amber-200 bg-amber-50/60 px-3 py-2">
                  <p className="text-[11px] font-bold text-amber-800">
                    {chosen.errors?.length ? `${chosen.errors.length} error${chosen.errors.length === 1 ? "" : "s"} · ` : ""}
                    {chosen.warnings?.length ? `${chosen.warnings.length} warning${chosen.warnings.length === 1 ? "" : "s"} — check before using these lines` : "Check before using these lines"}
                  </p>
                  <div className="mt-1 max-h-24 space-y-0.5 overflow-y-auto pr-1 text-[11px]">
                    {(chosen.errors || []).map((e: any, i: number) => (
                      <p key={`e${i}`} className="font-semibold text-rose-600">Row {e.row}: {e.message}</p>
                    ))}
                    {(chosen.warnings || []).map((w: any, i: number) => (
                      <p key={`w${i}`} className="font-semibold text-amber-700">Row {w.row}: {w.message}</p>
                    ))}
                  </div>
                </div>
              )}
              <div className="border border-[#E4E4E7] rounded-xl overflow-x-auto">
                <table className="w-full min-w-[760px]">
                  <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
                    <tr>
                      {["Section", "Item", "Description", "Unit", "Qty", "Material", "Labour", "Sale Rate", "Model", "TR", "Tax %"].map((h) => (
                        <th key={h} className="px-2.5 py-2 text-left text-[10px] font-bold uppercase tracking-widest text-[#71717A] whitespace-nowrap">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F4F4F5]">
                    {(chosen.lines || []).slice(0, 100).map((l: any, i: number) => (
                      <tr key={i} className="text-xs text-[#27272A]">
                        <td className="px-2.5 py-2 max-w-[110px] break-words">{l.section || "—"}</td>
                        <td className="px-2.5 py-2 whitespace-nowrap">{l.itemNo || "—"}</td>
                        <td className="px-2.5 py-2 font-medium max-w-[260px] break-words">{l.description}</td>
                        <td className="px-2.5 py-2 whitespace-nowrap">{l.unit}</td>
                        <td className="px-2.5 py-2 text-right tabular-nums">{l.qty}</td>
                        <td className="px-2.5 py-2 text-right tabular-nums">{l.materialRate ?? "—"}</td>
                        <td className="px-2.5 py-2 text-right tabular-nums">{l.labourRate ?? "—"}</td>
                        <td className="px-2.5 py-2 text-right tabular-nums font-semibold">{formatCurrency(Number(l.saleRate) || 0)}</td>
                        <td className="px-2.5 py-2 max-w-[120px] break-words">{l.model || "—"}</td>
                        <td className="px-2.5 py-2 whitespace-nowrap">{l.capacity || "—"}</td>
                        <td className="px-2.5 py-2 text-right tabular-nums">{l.taxPercent ?? ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {(chosen.lines?.length || 0) > 100 && (
                <p className="text-[11px] text-[#71717A]">Showing first 100 of {chosen.lines.length} lines — all lines will be used.</p>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className={LABEL_CLS}>GST</label>
                  <select value={gstMode} onChange={(e) => setGstMode(e.target.value as GstMode)} className={INPUT_CLS}>
                    <option value="none">No GST</option>
                    <option value="exclusive">GST exclusive (add on top)</option>
                    <option value="inclusive">GST inclusive (rates include GST)</option>
                  </select>
                </div>
                <div>
                  <label className={LABEL_CLS}>GST rate %</label>
                  <input value={taxRate} onChange={(e) => setTaxRate(e.target.value)} inputMode="decimal" disabled={gstMode === "none"} className={cn(INPUT_CLS, "text-right tabular-nums disabled:opacity-50")} />
                  <p className="mt-1 text-[11px] text-[#71717A]">Blank tax in the sheet = no tax. Default 18%.</p>
                </div>
                <div>
                  <label className={LABEL_CLS}>Customer (from sheet)</label>
                  <input value={chosen.customerName || ""} readOnly className={cn(INPUT_CLS, "bg-[#FAFAFA]")} placeholder="Pick in the create form" />
                </div>
              </div>
              <div>
                <label className={LABEL_CLS}>Terms from sheet (editable)</label>
                <textarea value={terms} onChange={(e) => setTerms(e.target.value)} rows={4} className={cn(INPUT_CLS, "h-auto py-2.5 resize-none")} placeholder="Payment, delivery, tax and validity terms…" />
              </div>
            </>
          )}
        </Modal>
      )}

      {settingsOpen && (
        <Modal
          title="BOQ / Quotation Template Settings"
          subtitle="Defaults for new documents and the downloadable Excel template. Existing documents keep their own GST and terms."
          onClose={() => setSettingsOpen(false)}
          footer={
            <>
              <button type="button" className={GHOST_BTN} onClick={() => setSettingsOpen(false)}>Cancel</button>
              <button type="button" className={PRIMARY_BTN} disabled={busy === "settings"} onClick={saveSettings}>
                {busy === "settings" ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Settings2 className="w-3.5 h-3.5" />}
                Save Template Settings
              </button>
            </>
          }
        >
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={LABEL_CLS}>Default GST</label>
              <select
                value={settings.defaultGstMode}
                onChange={(e) => setSettings((s) => ({ ...s, defaultGstMode: e.target.value as GstMode }))}
                className={INPUT_CLS}
              >
                <option value="none">No GST</option>
                <option value="exclusive">GST exclusive (add on top)</option>
                <option value="inclusive">GST inclusive (extract)</option>
              </select>
            </div>
            <div>
              <label className={LABEL_CLS}>Default GST rate %</label>
              <input
                value={String(settings.defaultTaxRate)}
                onChange={(e) => setSettings((s) => ({ ...s, defaultTaxRate: Number(e.target.value) || 0 }))}
                inputMode="decimal"
                className={cn(INPUT_CLS, "text-right tabular-nums")}
              />
            </div>
            <div>
              <label className={LABEL_CLS}>Tax label</label>
              <input
                value={settings.taxLabel}
                onChange={(e) => setSettings((s) => ({ ...s, taxLabel: e.target.value }))}
                placeholder="GST"
                className={INPUT_CLS}
              />
            </div>
          </div>
          <div className="flex flex-wrap gap-4 text-xs font-semibold text-[#52525B]">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.showMaterialLabour}
                onChange={(e) => setSettings((s) => ({ ...s, showMaterialLabour: e.target.checked }))}
                className="h-4 w-4 accent-[#0D7A5F]"
              />
              Show Material / Labour split columns
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.showModelTr}
                onChange={(e) => setSettings((s) => ({ ...s, showModelTr: e.target.checked }))}
                className="h-4 w-4 accent-[#0D7A5F]"
              />
              Show Model / TR columns
            </label>
          </div>
          <div>
            <label className={LABEL_CLS}>Default terms &amp; conditions</label>
            <textarea
              value={settings.terms}
              onChange={(e) => setSettings((s) => ({ ...s, terms: e.target.value }))}
              rows={7}
              className={cn(INPUT_CLS, "h-auto py-2.5 resize-none")}
              placeholder="Payment, delivery, tax and validity terms…"
            />
            <p className="mt-1 text-[11px] text-[#71717A]">One term per line. These print/export with each document and can be edited per document.</p>
          </div>
          {settingsError && (
            <p role="alert" className="flex items-center gap-1.5 text-xs font-semibold text-rose-600">
              <AlertCircle className="w-3.5 h-3.5" /> {settingsError}
            </p>
          )}
        </Modal>
      )}
    </>
  );
}
