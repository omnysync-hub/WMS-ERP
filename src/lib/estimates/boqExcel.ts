/**
 * BOQ / Estimate / Quotation Excel template, export and import parsing
 * (2026-12-27). Server-only (exceljs is already a dependency).
 *
 * Fixed columns everywhere (template, export, re-import):
 *   Section | Item No | Description | Unit | Qty | Material Rate |
 *   Labour Rate | Sale Rate / Unit Price | Model | TR / Capacity |
 *   Tax % (blank = no tax) | Notes | Material Amount | Labour Amount |
 *   Amount (formulas)
 *
 * The importer also reads client-style sheets (Giga BOQ material/labour
 * split with section + a)/b) sub-items; Mudassir-style quotation with
 * Unit Type / Proposed Model / TR / QTY / Unit Price, one sheet per
 * brand): it detects the header row, maps column synonyms, treats
 * description-only rows as sections and captures terms / GST hints.
 */
import ExcelJS from "exceljs";
import {
  DEFAULT_BOQ_TEMPLATE,
  normalizeBoqTemplateSettings,
  normalizeGstMode,
  type BoqTemplateSettings,
  type GstMode,
} from "./boqTemplate";

export const BOQ_COLUMNS = [
  "Section", "Item No", "Description", "Unit", "Qty",
  "Material Rate", "Labour Rate", "Sale Rate / Unit Price",
  "Model", "TR / Capacity", "Tax %", "Notes",
  "Material Amount", "Labour Amount", "Amount",
] as const;

const WIDTHS = [20, 10, 46, 10, 10, 15, 15, 19, 22, 13, 10, 24, 16, 16, 17];
const MONEY = '#,##0.00';
const round2 = (n: number) => Math.round(n * 100) / 100;

export interface BoqExcelLine {
  section: string;
  itemNo: string;
  description: string;
  unit: string;
  qty: number;
  materialRate: number | null;
  labourRate: number | null;
  saleRate: number;
  model: string;
  capacity: string;
  taxPercent: number | null;
  lineNotes: string;
}

export interface BoqSheetParse {
  sheetName: string;
  kind: string;
  customerName: string;
  gstMode: GstMode;
  taxRate: number;
  taxLabel: string;
  terms: string;
  lines: BoqExcelLine[];
  errors: { row: number; message: string }[];
  warnings: { row: number; message: string }[];
  subtotal: number;
  taxAmount: number;
  total: number;
}

// ---------------------------------------------------------------------------
// Workbook building (template + export share one layout)
// ---------------------------------------------------------------------------

export interface BoqWorkbookDoc {
  kind: string;
  number?: string;
  customerName?: string;
  siteAddress?: string;
  validUntil?: string;
  gstMode: GstMode;
  taxRate: number;
  taxLabel: string;
  discountPercent?: number;
  discountAmount?: number;
  terms: string;
  showMaterialLabour: boolean;
  showModelTr: boolean;
  preparedBy?: string;
  checkedBy?: string;
  verifiedBy?: string;
  lines: BoqExcelLine[];
  /** Template mode: example rows + blank entry rows with live formulas. */
  template?: boolean;
}

const colLetter = (n: number) => {
  let s = "";
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
};

export async function buildBoqWorkbook(doc: BoqWorkbookDoc): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Work Man Services ERP";
  const kindLabel = doc.kind === "boq" ? "BOQ" : doc.kind === "quotation" ? "Quotation" : "Estimate";
  const ws = wb.addWorksheet(kindLabel);
  ws.pageSetup = { orientation: "landscape", paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  ws.pageSetup.printTitlesRow = "1:10";
  WIDTHS.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  if (!doc.showMaterialLabour) { ws.getColumn(6).hidden = true; ws.getColumn(7).hidden = true; ws.getColumn(13).hidden = true; ws.getColumn(14).hidden = true; }
  if (!doc.showModelTr) { ws.getColumn(9).hidden = true; ws.getColumn(10).hidden = true; }

  const title = ws.addRow([`${kindLabel}${doc.number ? ` ${doc.number}` : ""} — Work Man Services`]);
  title.font = { size: 15, bold: true, color: { argb: "FF0D7A5F" } };
  ws.mergeCells(1, 1, 1, 8);
  const metaRows: [string, string][] = [
    ["Document kind", doc.kind],
    ["Customer", doc.customerName || ""],
    ["Site address", doc.siteAddress || ""],
    ["Valid until", doc.validUntil || ""],
    ["GST Mode", doc.gstMode], // none | exclusive (add GST) | inclusive (rates include GST)
    ["GST Rate %", doc.gstMode === "none" ? "" : String(doc.taxRate || 18)],
    ["Tax Label", doc.taxLabel || "GST"],
    ["Instructions", "Fixed columns below. Leave Tax % blank for no tax. Sale Rate blank = Material + Labour. Do not rename headers."],
  ];
  metaRows.forEach(([k, v]) => {
    const r = ws.addRow([k, v]);
    r.getCell(1).font = { bold: true, size: 10, color: { argb: "FF52525B" } };
    r.getCell(2).font = { size: 10 };
    if (k === "Instructions") { ws.mergeCells(r.number, 2, r.number, 12); r.getCell(2).alignment = { wrapText: true }; }
  });
  // GST mode/rate live in B6/B7 (rows: 1 title, 2 kind, 3 customer,
  // 4 site, 5 valid, 6 mode, 7 rate, 8 label, 9 instructions, 10 header)
  const headerRow = ws.addRow([...BOQ_COLUMNS]);
  headerRow.eachCell((c) => {
    c.font = { bold: true, size: 10, color: { argb: "FFFFFFFF" } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0D7A5F" } };
    c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    c.border = { bottom: { style: "thin" } };
  });
  headerRow.height = 30;
  ws.autoFilter = { from: { row: headerRow.number, column: 1 }, to: { row: headerRow.number, column: BOQ_COLUMNS.length } };
  ws.views = [{ state: "frozen", ySplit: headerRow.number }];

  const lines: BoqExcelLine[] = doc.template
    ? [
        { section: "Example — delete these rows", itemNo: "1", description: "EXAMPLE: Split AC supply & installation", unit: "Nos", qty: 2, materialRate: 180000, labourRate: 15000, saleRate: 0, model: "Example Model", capacity: "1.5 TR", taxPercent: null, lineNotes: "Delete example rows before import" },
        { section: "Example — delete these rows", itemNo: "a)", description: "EXAMPLE sub-item: copper piping", unit: "Rft", qty: 40, materialRate: 850, labourRate: 150, saleRate: 0, model: "", capacity: "", taxPercent: null, lineNotes: "" },
        ...Array.from({ length: 18 }, () => ({ section: "", itemNo: "", description: "", unit: "", qty: 0, materialRate: null, labourRate: null, saleRate: 0, model: "", capacity: "", taxPercent: null, lineNotes: "" })),
      ]
    : doc.lines;

  const firstData = headerRow.number + 1;
  const amountCells: string[] = [];
  let currentSection = "";
  const sectionRuns: { section: string; cells: string[] }[] = [];
  lines.forEach((line) => {
    const r = ws.addRow([
      line.section || "", line.itemNo || "", line.description || "", line.unit || "",
      line.qty || null,
      line.materialRate, line.labourRate,
      line.saleRate || null,
      line.model || "", line.capacity || "",
      doc.gstMode === "none" ? null : line.taxPercent ?? doc.taxRate ?? null,
      line.lineNotes || "",
    ]);
    const n = r.number;
    // Material / Labour / Amount formulas (sale blank = split sum).
    r.getCell(13).value = { formula: `IF(OR(E${n}="",F${n}=""),"",E${n}*F${n})` };
    r.getCell(14).value = { formula: `IF(OR(E${n}="",G${n}=""),"",E${n}*G${n})` };
    r.getCell(15).value = { formula: `IF(E${n}="","",E${n}*IF(H${n}="",IF(F${n}="",0,F${n})+IF(G${n}="",0,G${n}),H${n}))` };
    [6, 7, 8, 13, 14, 15].forEach((c) => { r.getCell(c).numFmt = MONEY; });
    r.getCell(5).numFmt = '#,##0.00';
    r.getCell(3).alignment = { wrapText: true, vertical: "top" };
    if (line.description) {
      amountCells.push(`O${n}`);
      const section = line.section || "";
      if (section !== currentSection || !sectionRuns.length) {
        sectionRuns.push({ section, cells: [] });
        currentSection = section;
      }
      sectionRuns[sectionRuns.length - 1].cells.push(`O${n}`);
    }
  });
  const lastData = firstData + lines.length - 1;

  // Section subtotals (export only; importer skips these rows).
  if (!doc.template) {
    const named = sectionRuns.filter((run) => run.section);
    if (named.length > 1 || (named.length === 1 && sectionRuns.length > 1)) {
      named.forEach((run) => {
        const r = ws.addRow(["", "", `Subtotal — ${run.section}`]);
        r.getCell(3).font = { bold: true, italic: true, size: 10 };
        r.getCell(15).value = { formula: run.cells.join("+") || "0" };
        r.getCell(15).numFmt = MONEY;
        r.getCell(15).font = { bold: true };
      });
    }
  }

  const subtotalFormula = doc.template
    ? `SUM(O${firstData}:O${lastData})`
    : amountCells.join("+") || "0";
  const addTotal = (label: string, formulaOrValue: string | number, bold = false) => {
    const r = ws.addRow(["", "", label]);
    r.getCell(3).font = { bold, size: 11 };
    r.getCell(15).value = typeof formulaOrValue === "number" ? formulaOrValue : { formula: formulaOrValue };
    r.getCell(15).numFmt = MONEY;
    r.getCell(15).font = { bold, size: 11 };
    return r.number;
  };
  // Inclusive GST (QA 2026-12-27): entered rates already include GST, so
  // the Subtotal row shows the excl-GST part (168,000 -> 142,372.88) and
  // Subtotal - Discount + GST = Grand Total, matching the UI and
  // computeGstTotals. Exclusive/none keep the entered subtotal as-is.
  const inclusive = doc.gstMode === "inclusive" && (doc.taxRate || 0) > 0;
  const factor = 1 + (doc.taxRate || 0) / 100;
  ws.addRow([]);
  const subtotalRow = addTotal(
    inclusive ? `Subtotal (excl. ${doc.taxLabel || "GST"})` : "Subtotal",
    inclusive ? `ROUND((${subtotalFormula})/${factor},2)` : subtotalFormula
  );
  let discountRow = 0;
  if ((doc.discountAmount || 0) > 0 || (doc.discountPercent || 0) > 0) {
    discountRow = addTotal(
      `Discount${doc.discountPercent ? ` (${doc.discountPercent}%)` : ""}`,
      // Percent applies to the (now excl-GST) subtotal; a fixed amount is
      // entered gross, so express it excl-GST for inclusive docs.
      doc.discountPercent
        ? `ROUND(O${subtotalRow}*${doc.discountPercent}/100,2)`
        : round2((doc.discountAmount || 0) / (inclusive ? factor : 1))
    );
  }
  const taxableRef = discountRow ? `(O${subtotalRow}-O${discountRow})` : `O${subtotalRow}`;
  let taxRow = 0;
  if (doc.gstMode !== "none" && (doc.taxRate || 0) > 0) {
    const label = `${doc.taxLabel || "GST"} (${doc.taxRate}% ${doc.gstMode === "inclusive" ? "inclusive" : "exclusive"})`;
    // Taxable is excl-GST in both modes now, so GST is rate% of it.
    taxRow = addTotal(label, `ROUND(${taxableRef}*${doc.taxRate}/100,2)`);
  }
  addTotal("Grand Total", !taxRow ? taxableRef : `${taxableRef}+O${taxRow}`, true);

  ws.addRow([]);
  const termsTitle = ws.addRow(["Terms & Conditions"]);
  termsTitle.font = { bold: true, size: 11, color: { argb: "FF0D7A5F" } };
  (doc.terms || "").split("\n").filter(Boolean).forEach((line) => {
    const r = ws.addRow([line]);
    ws.mergeCells(r.number, 1, r.number, 12);
    r.getCell(1).alignment = { wrapText: true };
    r.getCell(1).font = { size: 10, color: { argb: "FF3F3F46" } };
  });
  ws.addRow([]);
  const sign = ws.addRow([
    `Prepared by: ${doc.preparedBy || ""}`, "", "",
    `Checked by: ${doc.checkedBy || ""}`, "", "",
    `Verified by: ${doc.verifiedBy || ""}`,
  ]);
  sign.font = { size: 10, color: { argb: "FF52525B" } };

  const help = wb.addWorksheet("Instructions");
  help.getColumn(1).width = 110;
  [
    "How to use this BOQ / Estimate / Quotation template",
    "",
    "1. Keep the fixed column headers exactly as they are — import detects the header row automatically.",
    "2. Section: group heading for the lines below it (e.g. HVAC, Electrical). Item No may be 1, 2 or sub-items a), b).",
    "3. Material Rate + Labour Rate: split pricing. If Sale Rate / Unit Price is blank, sale rate = material + labour.",
    "4. Model + TR / Capacity: for equipment quotations (e.g. proposed model, 1.5 TR).",
    "5. Tax %: leave blank for NO tax. GST Mode at the top: none = no GST, exclusive = GST added on top, inclusive = rates already include GST.",
    "6. Amount columns are formulas — do not type over them.",
    "7. Delete the EXAMPLE rows before importing the template back into the ERP.",
    "8. Client sheets are also accepted on import (material/labour BOQ, model/TR quotation, multiple brand sheets).",
  ].forEach((line, i) => {
    const r = help.addRow([line]);
    r.getCell(1).alignment = { wrapText: true };
    if (i === 0) r.font = { bold: true, size: 13, color: { argb: "FF0D7A5F" } };
  });

  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer as ArrayBuffer);
}

export function templateDocFromSettings(
  settingsRaw: unknown,
  kind: string
): BoqWorkbookDoc {
  const s: BoqTemplateSettings = normalizeBoqTemplateSettings(settingsRaw ?? DEFAULT_BOQ_TEMPLATE);
  return {
    kind: ["boq", "quotation", "estimate"].includes(kind) ? kind : "boq",
    gstMode: s.defaultGstMode,
    taxRate: s.defaultTaxRate,
    taxLabel: s.taxLabel,
    terms: s.terms,
    showMaterialLabour: s.showMaterialLabour,
    showModelTr: s.showModelTr,
    lines: [],
    template: true,
  };
}

// ---------------------------------------------------------------------------
// Import parsing
// ---------------------------------------------------------------------------

type Cell = string | number | null;
type Grid = Cell[][];

const normHeader = (v: Cell): string =>
  String(v ?? "").toLowerCase().replace(/[^a-z0-9%]+/g, " ").trim();

function parseNumber(v: Cell): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/,/g, "").replace(/^(pkr|rs\.?)\s*/i, "").replace(/%$/, "").trim();
  if (!s || s === "-" || s === "—") return null;
  const neg = /^\(.*\)$/.test(s);
  const n = Number(s.replace(/[()]/g, ""));
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

const cellText = (v: Cell): string => (v === null || v === undefined ? "" : String(v).trim());

type Field =
  | "section" | "itemNo" | "description" | "unit" | "qty"
  | "materialRate" | "labourRate" | "saleRate" | "model" | "capacity"
  | "taxPercent" | "notes" | "amount" | "materialAmount" | "labourAmount";

function fieldForHeader(h: string, hasDescription: boolean): Field | null {
  if (!h) return null;
  if (["section", "category", "heading", "group", "trade"].includes(h)) return "section";
  if (["description", "item description", "particulars", "particular", "scope", "work description", "item name", "unit type", "equipment", "description of work"].includes(h)) return "description";
  if (["item no", "item number", "sr no", "s no", "serial no", "code", "item code", "ref", "no"].includes(h)) return "itemNo";
  if (h === "item") return hasDescription ? "itemNo" : "description";
  if (["unit", "uom", "units"].includes(h)) return "unit";
  if (["qty", "quantity", "qnty", "nos", "no of units", "count"].includes(h)) return "qty";
  if (["material rate", "material price", "material"].includes(h)) return "materialRate";
  if (["labour rate", "labor rate", "labour price", "labor price", "labour", "labor", "installation rate"].includes(h)) return "labourRate";
  if (["material amount", "material total"].includes(h)) return "materialAmount";
  if (["labour amount", "labor amount", "labour total", "labor total"].includes(h)) return "labourAmount";
  if (["sale rate unit price", "sale rate", "unit price", "unit rate", "rate", "price", "proposed rate", "total rate", "rate per unit"].includes(h)) return "saleRate";
  if (["proposed model", "model", "make model", "brand model", "make", "brand"].includes(h)) return "model";
  if (["tr capacity", "tr", "capacity", "ton", "tons", "size", "capacity tr"].includes(h)) return "capacity";
  if (["tax %", "gst %", "vat %", "tax percent", "gst percent", "tax", "gst"].includes(h)) return "taxPercent";
  if (["notes", "note", "remarks", "remark", "comments"].includes(h)) return "notes";
  if (["total", "amount", "total amount", "line total", "total price", "value"].includes(h)) return "amount";
  return null;
}

function detectHeader(grid: Grid): { row: number; map: Map<Field, number>; subHeader: boolean } | null {
  let best: { row: number; map: Map<Field, number>; subHeader: boolean; score: number } | null = null;
  const limit = Math.min(grid.length, 40);
  for (let r = 0; r < limit; r++) {
    const headers = (grid[r] || []).map(normHeader);
    const hasDescription = headers.some((h) => fieldForHeader(h, true) === "description");
    const map = new Map<Field, number>();
    headers.forEach((h, c) => {
      const f = fieldForHeader(h, hasDescription);
      if (f && !map.has(f)) map.set(f, c);
    });
    // Two-row header (Material / Labour over Rate / Amount): fold the
    // next row's rate/amount labels into the parent columns.
    let subHeader = false;
    const next = (grid[r + 1] || []).map(normHeader);
    if (next.some((h) => ["rate", "amount"].includes(h))) {
      headers.forEach((h, c) => {
        const sub = next[c];
        if (!sub) return;
        if (h.startsWith("material") && sub === "rate") { map.set("materialRate", c); subHeader = true; }
        if (h.startsWith("material") && sub === "amount") { map.set("materialAmount", c); subHeader = true; }
        if ((h.startsWith("labour") || h.startsWith("labor")) && sub === "rate") { map.set("labourRate", c); subHeader = true; }
        if ((h.startsWith("labour") || h.startsWith("labor")) && sub === "amount") { map.set("labourAmount", c); subHeader = true; }
      });
    }
    const score = map.size + (map.has("description") ? 3 : 0) + (map.has("qty") ? 2 : 0);
    if (map.has("description") && (map.has("qty") || map.has("saleRate") || map.has("amount") || map.has("materialRate"))) {
      if (!best || score > best.score) best = { row: r, map, subHeader, score };
    }
  }
  return best ? { row: best.row, map: best.map, subHeader: best.subHeader } : null;
}

const TERMS_HINT = /^(terms|payment|delivery|validity|warranty|tax|gst|note[s]?\s*:|conditions)/i;
const TOTAL_HINT = /^(sub\s*-?\s*total|grand\s*total|total|net\s*total|amount\s*in\s*words)/i;

function parseSheet(sheetName: string, grid: Grid): BoqSheetParse {
  const errors: BoqSheetParse["errors"] = [];
  const warnings: BoqSheetParse["warnings"] = [];
  const lines: BoqExcelLine[] = [];
  let kind = /boq|bill of quant/i.test(sheetName) ? "boq" : /quot/i.test(sheetName) ? "quotation" : "estimate";
  let customerName = "";
  let gstMode: GstMode | null = null;
  let taxRate = 0;
  let taxLabel = "GST";
  const termsLines: string[] = [];

  const scanMeta = (rows: Grid) => {
    rows.forEach((row) => {
      const cells = (row || []).map(cellText).filter(Boolean);
      if (!cells.length) return;
      const joined = cells.join(" ");
      if (/bill of quantit|\bboq\b/i.test(joined) && cells.length <= 3) kind = "boq";
      else if (/quotation/i.test(joined) && cells.length <= 3) kind = "quotation";
      const label = cells[0].toLowerCase().replace(/:$/, "");
      const value = cells[1] || "";
      if (label === "customer" || label === "client" || label === "m/s" || label === "messrs") customerName = value || customerName;
      if (label === "document kind" && ["boq", "quotation", "estimate"].includes(value.toLowerCase())) kind = value.toLowerCase();
      if (label === "gst mode" || label === "tax mode") gstMode = normalizeGstMode(value, "none");
      if ((label === "gst rate %" || label === "gst rate" || label === "tax rate") && value) {
        const n = parseNumber(value);
        if (n !== null) taxRate = n <= 1 && n > 0 ? round2(n * 100) : n;
      }
      if (label === "tax label" && value) taxLabel = value;
      if (/(gst|tax|vat)[^.]{0,40}(inclusive|including|included)/i.test(joined) || /inclusive of (gst|tax)/i.test(joined)) {
        gstMode = gstMode || "inclusive";
        const m = joined.match(/(\d+(?:\.\d+)?)\s*%/);
        if (m && !taxRate) taxRate = Number(m[1]);
      } else if (/(gst|tax|vat)[^.]{0,40}(exclusive|excluding|excluded|extra|additional)/i.test(joined) || /(exclusive|excluding) of (gst|tax|vat)/i.test(joined) || /plus (gst|tax)/i.test(joined)) {
        gstMode = gstMode || "exclusive";
        const m = joined.match(/(\d+(?:\.\d+)?)\s*%/);
        if (m && !taxRate) taxRate = Number(m[1]);
      }
    });
  };

  const header = detectHeader(grid);
  if (!header) {
    scanMeta(grid.slice(0, 40));
    return {
      sheetName, kind, customerName, gstMode: gstMode || "none", taxRate, taxLabel,
      terms: "", lines,
      errors: [{ row: 1, message: `No BOQ header row found on sheet "${sheetName}" (need Description + Qty/Rate columns).` }],
      warnings, subtotal: 0, taxAmount: 0, total: 0,
    };
  }
  scanMeta(grid.slice(0, header.row));

  const get = (row: Cell[], field: Field): Cell => {
    const c = header.map.get(field);
    return c === undefined ? null : row[c] ?? null;
  };
  let currentSection = "";
  let inTerms = false;
  const start = header.row + 1 + (header.subHeader ? 1 : 0);
  for (let r = start; r < grid.length; r++) {
    const row = grid[r] || [];
    const cells = row.map(cellText);
    const nonEmpty = cells.filter(Boolean);
    if (!nonEmpty.length) continue;
    const description = cellText(get(row, "description"));
    const firstText = nonEmpty[0];
    if (/^terms\s*(&|and)?\s*conditions/i.test(firstText)) { inTerms = true; continue; }
    if (inTerms) {
      if (/^(prepared|checked|verified)\s*by/i.test(firstText)) continue;
      termsLines.push(nonEmpty.join(" "));
      continue;
    }
    if (TOTAL_HINT.test(description || firstText) && !parseNumber(get(row, "qty"))) continue;
    if (/^(discount|gst|vat|tax)\b[^)]*\(/i.test(description) && !parseNumber(get(row, "qty"))) continue;
    if (/^(prepared|checked|verified)\s*by/i.test(firstText)) continue;
    if (TERMS_HINT.test(firstText) && !description) { termsLines.push(nonEmpty.join(" ")); continue; }

    const qtyRaw = parseNumber(get(row, "qty"));
    const materialRate = parseNumber(get(row, "materialRate"));
    const labourRate = parseNumber(get(row, "labourRate"));
    const saleRateRaw = parseNumber(get(row, "saleRate"));
    const amount = parseNumber(get(row, "amount"));
    const materialAmount = parseNumber(get(row, "materialAmount"));
    const labourAmount = parseNumber(get(row, "labourAmount"));
    const sectionCell = cellText(get(row, "section"));
    if (sectionCell) currentSection = sectionCell;

    const hasMoney = [materialRate, labourRate, saleRateRaw, amount, materialAmount, labourAmount]
      .some((n) => n !== null && n !== 0);
    // Section heading row: text only, no qty / money.
    if (description && qtyRaw === null && !hasMoney && !cellText(get(row, "unit"))) {
      currentSection = description.replace(/:$/, "");
      continue;
    }
    if (!description) {
      if (hasMoney || qtyRaw !== null)
        errors.push({ row: r + 1, message: "Row has quantity/amount but no description — skipped." });
      continue;
    }
    if (/^example\b/i.test(description)) {
      warnings.push({ row: r + 1, message: "Example template row skipped." });
      continue;
    }
    let qty = qtyRaw;
    if (qty === null) { qty = 1; warnings.push({ row: r + 1, message: `"${description}": qty blank, taken as 1.` }); }
    if (qty <= 0) { errors.push({ row: r + 1, message: `"${description}": qty must be above zero — skipped.` }); continue; }

    let mat = materialRate;
    let lab = labourRate;
    if (mat === null && materialAmount !== null && qty > 0) mat = round2(materialAmount / qty);
    if (lab === null && labourAmount !== null && qty > 0) lab = round2(labourAmount / qty);
    let saleRate = saleRateRaw;
    if ((saleRate === null || saleRate === 0) && (mat || lab)) saleRate = round2((mat || 0) + (lab || 0));
    if ((saleRate === null || saleRate === 0) && amount !== null && qty > 0) saleRate = round2(amount / qty);
    if (saleRate === null) saleRate = 0;
    if (saleRate < 0 || (mat !== null && mat < 0) || (lab !== null && lab < 0)) {
      errors.push({ row: r + 1, message: `"${description}": rates cannot be negative — skipped.` });
      continue;
    }
    if (saleRate === 0) warnings.push({ row: r + 1, message: `"${description}": no rate found, imported at 0.` });
    if (amount !== null && saleRate > 0 && Math.abs(round2(qty * saleRate) - round2(amount)) > 1) {
      warnings.push({ row: r + 1, message: `"${description}": qty x rate (${round2(qty * saleRate)}) differs from sheet total (${round2(amount)}); qty x rate used.` });
    }
    let taxPercent = parseNumber(get(row, "taxPercent"));
    if (taxPercent !== null && taxPercent > 0 && taxPercent <= 1) taxPercent = round2(taxPercent * 100);
    if (taxPercent !== null && (taxPercent < 0 || taxPercent > 100)) {
      warnings.push({ row: r + 1, message: `"${description}": Tax % ${taxPercent} ignored (blank = no tax).` });
      taxPercent = null;
    }
    lines.push({
      section: sectionCell || currentSection,
      itemNo: cellText(get(row, "itemNo")),
      description,
      unit: cellText(get(row, "unit")) || "unit",
      qty,
      materialRate: mat,
      labourRate: lab,
      saleRate: round2(saleRate),
      model: cellText(get(row, "model")),
      capacity: cellText(get(row, "capacity")),
      taxPercent: taxPercent === 0 ? null : taxPercent,
      lineNotes: cellText(get(row, "notes")),
    });
  }
  scanMeta(grid.slice(start).filter((row) => TERMS_HINT.test(cellText((row || [])[0]))));

  // GST inference: explicit mode wins; else any line Tax % means GST
  // is charged (exclusive unless the sheet said inclusive above).
  const lineTaxRates = lines.map((l) => l.taxPercent).filter((n): n is number => !!n && n > 0);
  if (!gstMode && lineTaxRates.length) {
    gstMode = "exclusive";
    if (!taxRate) taxRate = lineTaxRates[0];
  }
  if (gstMode && (gstMode as GstMode) !== "none" && !taxRate) taxRate = lineTaxRates[0] || 18;
  const finalGstMode = (gstMode || "none") as GstMode;
  if (finalGstMode === "none") taxRate = 0;

  const subtotal = round2(lines.reduce((s, l) => s + l.qty * l.saleRate, 0));
  const taxAmount = finalGstMode === "exclusive"
    ? round2((subtotal * taxRate) / 100)
    : finalGstMode === "inclusive" && taxRate > 0
      ? round2(subtotal - subtotal / (1 + taxRate / 100))
      : 0;
  const total = finalGstMode === "exclusive" ? round2(subtotal + taxAmount) : subtotal;
  return {
    sheetName, kind, customerName, gstMode: finalGstMode, taxRate, taxLabel,
    terms: termsLines.join("\n"), lines, errors, warnings,
    subtotal, taxAmount, total,
  };
}

function csvToGrid(text: string): Grid {
  const rows: Grid = [];
  let row: Cell[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      rows.push(row); row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

export async function parseBoqFile(
  buffer: Buffer,
  filename: string
): Promise<{ sheets: BoqSheetParse[] }> {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".csv")) {
    return { sheets: [parseSheet(filename.replace(/\.csv$/i, "") || "CSV", csvToGrid(buffer.toString("utf8")))] };
  }
  if (!lower.endsWith(".xlsx")) {
    throw new Error("Only .xlsx or .csv files can be imported. Save old .xls files as .xlsx first.");
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  const sheets: BoqSheetParse[] = [];
  wb.eachSheet((ws) => {
    if (/^instructions$/i.test(ws.name)) return;
    const grid: Grid = [];
    ws.eachRow({ includeEmpty: true }, (row) => {
      const cells: Cell[] = [];
      const values = row.values as any[];
      for (let c = 1; c < values.length; c++) {
        let v = values[c];
        if (v && typeof v === "object") {
          if (v.result !== undefined) v = v.result;
          else if (Array.isArray(v.richText)) v = v.richText.map((t: any) => t.text).join("");
          else if (v.text !== undefined) v = v.text;
          else if (v instanceof Date) v = v.toISOString().slice(0, 10);
          else v = "";
        }
        cells[c - 1] = v === undefined ? null : v;
      }
      grid[row.number - 1] = cells;
    });
    for (let i = 0; i < grid.length; i++) if (!grid[i]) grid[i] = [];
    sheets.push(parseSheet(ws.name, grid));
  });
  if (!sheets.length) throw new Error("The workbook has no readable sheets.");
  return { sheets };
}
