/**
 * Canonical project document register + drawing/WIR rules
 * (Projects handling flow PDF, 2026-12-24; slice20 register expansion).
 * One list shared by the projects API, flow API, mobile API and
 * (mirrored) the register UI.
 *
 * PDF pp.4-5 list 28 document rows. Two pairs share one kind each
 * (design + shop drawings -> "drawing", distinguished by drawingType;
 * pressure/vacuum/gas + testing-and-commissioning -> "test_report"),
 * giving 26 register kinds below, plus the legacy "other" fallback
 * (old kind "report" canonicalises to "other"). The previous list had
 * only 17 register kinds: BOQ/quotation, budget/team, asset notes,
 * attendance, petty statements, inventory requests, material returns,
 * daily progress and party-ledger statements had no kind at all, so
 * they could only be filed as "other" and no stage gate could see them.
 */
export const PROJECT_DOC_KINDS = [
  "survey", //            step 1  site survey report
  "heat_load", //         step 2  heat load calculation
  "boq_quotation", //     step 2-3 BOQ + quotation, every revision
  "drawing", //           step 4  client/consultant + shop drawings
  "submittal", //         step 4  material submittal (datasheets)
  "po", //                step 5  client PO / work order / award letter
  "budget_team", //       step 6  project budget + team list
  "asset_note", //        step 7,11 asset issue + return notes
  "attendance", //        step 7  attendance sheet (from the app)
  "petty_statement", //   step 8  petty cash daily statement + receipts
  "inventory_request", // step 9  supervisor inventory request
  "dc", //                step 9  delivery challan, every dispatch
  "mir", //               step 9  material inspection request
  "material_return", //   step 9,11 material return note
  "wir", //               step 10 work inspection request (hidden work)
  "daily_progress", //    step 10 daily progress report + photos
  "test_report", //       step 11 pressure/vacuum/gas + T&C reports
  "snag", //              step 11 snag list + closure
  "as_built", //          step 11 as-built drawings (if drawings made)
  "warranty", //          step 11 warranty certs, serials, O&M manuals
  "wcc", //               step 11 work completion certificate
  "feedback", //          step 11 client feedback form
  "audit", //             step 12 audit report + clearance
  "final_bill", //        step 13 final bill, tax invoice, reconciliation
  "party_ledger", //      step 13 party ledger statement
  "retention", //         step 14 retention release request
  "other", //             legacy fallback, not a register document
] as const;

export type ProjectDocKind = (typeof PROJECT_DOC_KINDS)[number];

/** Kinds that must carry the actual file; a bare record proves nothing. */
export const FILE_REQUIRED_DOC_KINDS: readonly string[] = [
  "wcc", "mir", "dc", "po", "test_report", "warranty", "as_built", "drawing", "snag", "feedback",
];

/**
 * Drawing approval chain (client meeting video 09:01-09:05, checklist
 * #49): draftsman uploads -> AM approves (step 1) -> PM approves
 * (step 2) -> client approval recorded. No schema column for the AM
 * step yet, so it is a status: "pending_approval" = awaiting AM,
 * "am_approved" = AM approved, awaiting PM, "approved" = PM approved
 * (final internal approval). Only "approved" satisfies any gate.
 */
export const DRAWING_PENDING_AM_STATUS = "pending_approval";
export const DRAWING_AM_APPROVED_STATUS = "am_approved";
export const DRAWING_KINDS: readonly string[] = ["drawing", "as_built"];

export function isDrawingKind(kind?: string | null): boolean {
  return DRAWING_KINDS.includes(String(kind || ""));
}

/** Which internal approval step a drawing is waiting on, if any. */
export function drawingApprovalStep(doc: {
  kind?: string | null;
  status?: string | null;
}): "am" | "pm" | null {
  if (!isDrawingKind(doc.kind)) return null;
  if (doc.status === DRAWING_PENDING_AM_STATUS) return "am";
  if (doc.status === DRAWING_AM_APPROVED_STATUS) return "pm";
  return null;
}

/**
 * AM approver recorded in the document notes history line
 * ("AM approved by <name> (AM|Manager) on ..."). Bridge until
 * amApprovedBy/amApprovedAt columns land (see build-25 report SQL).
 */
export function drawingAmApprover(notes?: string | null): string | null {
  const lines = String(notes || "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^AM approved by (.+?) \((?:AM|Manager)\) on /);
    if (m) return m[1].trim();
  }
  return null;
}

/** Shop-drawing types that can be required per project (slice03 P0-3). */
export const SHOP_DRAWING_TYPES = ["layout", "piping", "ducting", "drain", "electrical"] as const;

/**
 * Required-document matrix per stage gate (PDF: "the next stage cannot
 * start until that record exists"). `hard` entries are enforced by
 * documentGateMissing() at the named transition; `conditional` entries
 * are enforced only when their condition holds (drawings required, a
 * snag list exists, ...); `record` entries are primarily system records
 * (the register kind holds the signed/uploaded copy) and are gated by
 * their own workflow, not by an upload.
 */
export const DOC_REGISTER: Array<{
  kind: ProjectDocKind;
  label: string;
  pdfStep: string;
  gate: "award" | "execution" | "completion" | "audit_clear" | "final_bill" | "retention" | "none";
  requirement: "hard" | "conditional" | "record" | "optional";
}> = [
  { kind: "survey", label: "Site Survey Report", pdfStep: "1", gate: "none", requirement: "optional" },
  { kind: "heat_load", label: "Heat Load Calculation", pdfStep: "2", gate: "none", requirement: "optional" },
  { kind: "boq_quotation", label: "BOQ / Quotation Revision", pdfStep: "2-3", gate: "award", requirement: "record" },
  { kind: "drawing", label: "Drawings (Client / Shop)", pdfStep: "4", gate: "award", requirement: "conditional" },
  { kind: "submittal", label: "Material Submittal", pdfStep: "4", gate: "none", requirement: "optional" },
  { kind: "po", label: "Client PO / Work Order", pdfStep: "5", gate: "award", requirement: "record" },
  { kind: "budget_team", label: "Budget + Team List", pdfStep: "6", gate: "execution", requirement: "record" },
  { kind: "asset_note", label: "Asset Issue / Return Note", pdfStep: "7,11", gate: "completion", requirement: "record" },
  { kind: "attendance", label: "Attendance Sheet", pdfStep: "7", gate: "none", requirement: "record" },
  { kind: "petty_statement", label: "Petty Cash Daily Statement", pdfStep: "8", gate: "completion", requirement: "record" },
  { kind: "inventory_request", label: "Inventory Request", pdfStep: "9", gate: "none", requirement: "record" },
  { kind: "dc", label: "Delivery Challan (DC)", pdfStep: "9", gate: "completion", requirement: "hard" },
  { kind: "mir", label: "Material Inspection (MIR)", pdfStep: "9", gate: "completion", requirement: "hard" },
  { kind: "material_return", label: "Material Return Note", pdfStep: "9,11", gate: "none", requirement: "record" },
  { kind: "wir", label: "Work Inspection (WIR)", pdfStep: "10", gate: "completion", requirement: "hard" },
  { kind: "daily_progress", label: "Daily Progress Report", pdfStep: "10", gate: "none", requirement: "record" },
  { kind: "test_report", label: "Test / Commissioning Report", pdfStep: "11", gate: "completion", requirement: "hard" },
  { kind: "snag", label: "Snag List / Closure", pdfStep: "11", gate: "completion", requirement: "conditional" },
  { kind: "as_built", label: "As-Built Drawings", pdfStep: "11", gate: "completion", requirement: "conditional" },
  { kind: "warranty", label: "Warranty Certs / Serials / O&M", pdfStep: "11", gate: "completion", requirement: "hard" },
  { kind: "wcc", label: "Work Completion Certificate", pdfStep: "11", gate: "completion", requirement: "hard" },
  { kind: "feedback", label: "Client Feedback Form", pdfStep: "11", gate: "none", requirement: "conditional" },
  { kind: "audit", label: "Audit Report / Clearance", pdfStep: "12", gate: "final_bill", requirement: "record" },
  { kind: "final_bill", label: "Final Bill / Reconciliation", pdfStep: "13", gate: "none", requirement: "record" },
  { kind: "party_ledger", label: "Party Ledger Statement", pdfStep: "13", gate: "none", requirement: "record" },
  { kind: "retention", label: "Retention Release Request", pdfStep: "14", gate: "retention", requirement: "conditional" },
];

export interface DocGateContext {
  drawingsRequired?: boolean;
  /** Enforce a feedback form/record before completion (off by default:
   *  feedback is recorded at/after completion in the current flow). */
  requireFeedback?: boolean;
  feedbackRecorded?: boolean;
  /** Applicability switches (slice15 P1-9); default ON. */
  testsRequired?: boolean;
  snagRequired?: boolean;
  warrantyRequired?: boolean;
  /** Any approved drawing exists (as-builts then required). */
  hasApprovedDrawing?: boolean;
  /** BOQ has material lines but no material request rows prove signed
   *  DC/MIR, so signed register documents are required instead
   *  (slice15 P0-5 zero-material vacuous pass). */
  materialDocsRequired?: boolean;
}

export const DOC_SUBTYPES: Record<string, string[]> = {
  test_report: ["pressure_vacuum_gas", "tc"],
  snag: ["snag_list", "snag_closure"],
  warranty: ["warranty_cert", "om_manual"],
};

/**
 * Document blockers for a stage transition, from the register alone.
 * Record-backed gates (contract BOQ revision, PO number, budget/team,
 * asset custody, petty days, signed DC/MIR on material rows, WIR
 * status, audit clearance) stay enforced by their own workflows; this
 * covers the upload-backed documents those workflows cannot see:
 * test/commissioning reports, warranty certs, as-builts (when drawings
 * were required) and snag closure (when a snag list exists).
 */
export function documentGateMissing(
  docs: Array<{
    kind?: string | null; status?: string | null; url?: string | null;
    subtype?: string | null; result?: string | null;
    signedAt?: unknown; signedByName?: string | null; createdAt?: unknown;
  }>,
  gate: "completion" | "audit_clear",
  ctx: DocGateContext = {}
): string[] {
  const list = docs || [];
  const approvedWithFile = (kind: string) =>
    list.some((d) => d.kind === kind && d.status === "approved" && d.url);
  const approvedSubtype = (kind: string, subtype: string, opts: { pass?: boolean; signed?: boolean } = {}) =>
    list.some(
      (d) =>
        d.kind === kind &&
        d.status === "approved" &&
        d.url &&
        String(d.subtype || "") === subtype &&
        (!opts.pass || String(d.result || "pass") === "pass") &&
        (!opts.signed || Boolean(d.signedAt || d.signedByName))
    );
  const signedApproved = (kind: string) =>
    list.some((d) => d.kind === kind && d.status === "approved" && d.url && (d.signedAt || d.signedByName));
  const missing: string[] = [];
  if (ctx.testsRequired !== false) {
    if (!approvedSubtype("test_report", "pressure_vacuum_gas", { pass: true }))
      missing.push("Approved pressure / vacuum / gas-charge test report (result: pass) with file attached");
    if (!approvedSubtype("test_report", "tc", { pass: true }))
      missing.push("Approved testing & commissioning (T&C) report (result: pass) with file attached");
  }
  if (ctx.warrantyRequired !== false) {
    if (!approvedSubtype("warranty", "warranty_cert"))
      missing.push("Approved warranty certificates with unit serial numbers (file attached)");
    if (!approvedSubtype("warranty", "om_manual"))
      missing.push("Approved O&M manuals (file attached)");
  }
  if ((ctx.drawingsRequired || ctx.hasApprovedDrawing) && !approvedWithFile("as_built"))
    missing.push("Approved as-built drawings (drawings were made for this project)");
  if (ctx.snagRequired !== false) {
    const lists = list.filter((d) => d.kind === "snag" && String(d.subtype || "snag_list") === "snag_list");
    const closures = list.filter(
      (d) => d.kind === "snag" && String(d.subtype || "") === "snag_closure" &&
        d.status === "approved" && d.url && (d.signedAt || d.signedByName)
    );
    if (!lists.some((d) => d.status === "approved" && d.url))
      missing.push("Snag list on file (approved, file attached)");
    else if (!closures.length)
      missing.push("Snag closure signed by the client representative (approved, file attached)");
    else {
      const listTime = Math.max(...lists.map((d) => new Date(String(d.createdAt || 0)).getTime() || 0));
      const closureTime = Math.max(...closures.map((d) => new Date(String(d.createdAt || 0)).getTime() || 0));
      if (listTime && closureTime && closureTime < listTime)
        missing.push("Snag closure must be dated on/after the latest snag list");
    }
  }
  if (ctx.materialDocsRequired) {
    if (!signedApproved("dc"))
      missing.push("Signed DC document (BOQ material exists but no material request proves delivery)");
    if (!signedApproved("mir"))
      missing.push("Signed MIR document (BOQ material exists but no material request proves inspection)");
  }
  if (gate === "audit_clear" && ctx.requireFeedback && !ctx.feedbackRecorded && !approvedWithFile("feedback"))
    missing.push("Client feedback form / recorded client feedback (required before audit clearance)");
  if (gate === "completion" && ctx.requireFeedback && !ctx.feedbackRecorded && !approvedWithFile("feedback"))
    missing.push("Client feedback form");
  return missing;
}

export const DRAWING_TYPES = [
  "client_consultant", // design drawings received from client/consultant
  "layout",
  "piping",
  "ducting",
  "drain",
  "electrical",
  "other",
] as const;

export function canonicalDocKind(kind: unknown): string {
  const k = String(kind || "")
    .toLowerCase()
    .trim()
    .replace(/[\s-]+/g, "_");
  const aliases: Record<string, string> = {
    heatload: "heat_load",
    heat_load_calc: "heat_load",
    drawings: "drawing",
    client_po: "po",
    purchase_order: "po",
    work_order: "po",
    delivery_challan: "dc",
    challan: "dc",
    test_reports: "test_report",
    testing: "test_report",
    snag_list: "snag",
    asbuilt: "as_built",
    as_built_drawing: "as_built",
    finalbill: "final_bill",
    survey_report: "survey",
    boq: "boq_quotation",
    quotation: "boq_quotation",
    quote: "boq_quotation",
    design_drawing: "drawing",
    shop_drawing: "drawing",
    submittals: "submittal",
    letter_of_award: "po",
    budget: "budget_team",
    team_list: "budget_team",
    asset_issue: "asset_note",
    asset_return: "asset_note",
    custody: "asset_note",
    attendance_sheet: "attendance",
    petty: "petty_statement",
    petty_cash_statement: "petty_statement",
    inventory: "inventory_request",
    material_request: "inventory_request",
    return_note: "material_return",
    material_return_note: "material_return",
    daily_progress_report: "daily_progress",
    progress_report: "daily_progress",
    pressure_test: "test_report",
    vacuum: "test_report",
    gas_charge: "test_report",
    commissioning: "test_report",
    warranty_certificate: "warranty",
    om_manual: "warranty",
    feedback_form: "feedback",
    audit_report: "audit",
    material_reconciliation: "final_bill",
    party_ledger_statement: "party_ledger",
    ledger_statement: "party_ledger",
    retention_release: "retention",
    retention_request: "retention",
    report: "other",
  };
  return aliases[k] || k;
}

export interface DrawingLike {
  id?: string;
  kind?: string | null;
  status?: string | null;
  title?: string | null;
  drawingType?: string | null;
  /** Sheet identity, e.g. LAY-GF-01 (slice03 P0-1). Revisions run per sheet. */
  drawingNo?: string | null;
  /** shop | client | consultant — only shop drawings gate award / reach site. */
  source?: string | null;
  revisionNo?: number | null;
  clientApprovedBy?: string | null;
  clientApprovedAt?: unknown;
  createdAt?: unknown;
}

/** Sheet key: type + drawing number (legacy rows fall back to title). */
export function drawingSheetKey(d: DrawingLike): string {
  const sheet = String(d.drawingNo || "").trim().toUpperCase() || String(d.title || "").trim().toLowerCase();
  return `${String(d.drawingType || "other")}::${sheet}`;
}

export function isShopDrawing(d: DrawingLike): boolean {
  return (
    d.kind === "drawing" &&
    String(d.drawingType || "") !== "client_consultant" &&
    !["client", "consultant"].includes(String(d.source || "shop").toLowerCase())
  );
}

/** A drawing counts for award/site only when approved AND client-approved. */
export function isClientApprovedDrawing(d: DrawingLike): boolean {
  return (
    d.kind === "drawing" &&
    d.status === "approved" &&
    Boolean(d.clientApprovedBy || d.clientApprovedAt)
  );
}

/**
 * Site-team visibility rule (slice03 P0-1/P0-2): per SHEET (type +
 * drawingNo), only the latest CLIENT-approved shop revision is visible.
 * An internally-approved newer revision never displaces the client-
 * approved one on site; it shows office-side as awaiting client.
 */
export function latestClientApprovedDrawings<T extends DrawingLike>(docs: T[]): T[] {
  const bySheet = new Map<string, T>();
  for (const d of docs) {
    if (!isShopDrawing(d) || !isClientApprovedDrawing(d)) continue;
    const key = drawingSheetKey(d);
    const cur = bySheet.get(key);
    const rev = Number(d.revisionNo) || 0;
    const curRev = cur ? Number(cur.revisionNo) || 0 : -1;
    if (!cur || rev > curRev || (rev === curRev && String(d.createdAt || "") > String(cur.createdAt || ""))) {
      bySheet.set(key, d);
    }
  }
  return [...bySheet.values()];
}

/** Back-compat alias — now means latest client-approved per sheet. */
export const latestApprovedDrawings = latestClientApprovedDrawings;

/** Shop sheets whose newest revision is not client-approved (office warning). */
export function pendingDrawingRevisions<T extends DrawingLike>(docs: T[]): T[] {
  const latestBySheet = new Map<string, T>();
  for (const d of docs) {
    if (!isShopDrawing(d) || ["withdrawn", "rejected"].includes(String(d.status || ""))) continue;
    const key = drawingSheetKey(d);
    const cur = latestBySheet.get(key);
    if (!cur || (Number(d.revisionNo) || 0) > (Number(cur.revisionNo) || 0)) latestBySheet.set(key, d);
  }
  return [...latestBySheet.values()].filter((d) => !isClientApprovedDrawing(d));
}

/**
 * Filter a document list for a site-team (supervisor/team) viewer:
 * drawings collapse to latest client-approved per sheet; other kinds
 * pass through. Management/accounts/auditor callers keep the full list.
 */
/** Kinds a site viewer may see (slice22/23); money/office kinds never reach site. */
export const SITE_DOC_KINDS: readonly string[] = [
  "drawing", "submittal", "asset_note", "attendance", "inventory_request",
  "dc", "mir", "material_return", "wir", "daily_progress", "test_report",
  "snag", "as_built", "warranty", "wcc",
];

export function filterDocumentsForSite<T extends DrawingLike>(
  docs: T[],
  extraKinds: readonly string[] = []
): T[] {
  const allowed = new Set([...SITE_DOC_KINDS, ...extraKinds]);
  const latestIds = new Set(latestClientApprovedDrawings(docs).map((d) => d.id));
  return docs.filter(
    (d) => allowed.has(String(d.kind || "")) && (d.kind !== "drawing" || latestIds.has(d.id))
  );
}

export interface WccMirDocLike {
  kind?: string | null;
  status?: string | null;
  url?: string | null;
  signedAt?: unknown;
  signedByName?: string | null;
}

export interface WccMirMaterialLike {
  title?: string | null;
  status?: string | null;
  mirStatus?: string | null;
  signedDcUrl?: string | null;
}

export interface WccMirGateSummary {
  /** Signed + approved + file WCC on the register. */
  wccSigned: boolean;
  /** Active (not rejected/returned) material requests. */
  materialsTotal: number;
  /** Of those, installed with approved MIR + signed DC. */
  materialsInstalledWithMir: number;
  /** Register fallback used when no material rows prove MIR/DC. */
  registerMirSigned: boolean;
  registerDcSigned: boolean;
  materialDocsRequired: boolean;
  missing: string[];
  ready: boolean;
}

/**
 * WCC + MIR gate (module 03, 2026-12-24): the single definition shared by
 * completion submit, audit/final-bill rechecks and the Billing tab
 * checklist. Signed means approved AND signed AND file attached — a typed
 * name on a pending document is self-certification, not a signed WCC/MIR.
 * Every active material must be installed with a signed DC + approved MIR;
 * when the BOQ has material lines but no material rows exist, signed
 * register MIR + DC documents are required instead (no vacuous pass).
 */
export function wccMirGateSummary(
  docs: WccMirDocLike[],
  materials: WccMirMaterialLike[],
  opts: { materialDocsRequired?: boolean } = {}
): WccMirGateSummary {
  const list = docs || [];
  const signedApproved = (kind: string) =>
    list.some(
      (d) => d.kind === kind && d.status === "approved" && Boolean(d.signedAt || d.signedByName) && Boolean(d.url)
    );
  const active = (materials || []).filter((m) => !["rejected", "returned"].includes(String(m.status)));
  const installed = active.filter(
    (m) => m.status === "installed" && m.mirStatus === "approved" && Boolean(m.signedDcUrl)
  );
  const missing: string[] = [];
  const wccSigned = signedApproved("wcc");
  if (!wccSigned) missing.push("Signed WCC (work completion certificate) document");
  for (const m of active) {
    if (m.status !== "installed" || m.mirStatus !== "approved" || !m.signedDcUrl) {
      missing.push(
        `Material '${m.title}' is not installed with signed DC + approved MIR (status: ${m.status}, MIR: ${m.mirStatus})`
      );
    }
  }
  const materialDocsRequired = Boolean(opts.materialDocsRequired);
  const registerMirSigned = signedApproved("mir");
  const registerDcSigned = signedApproved("dc");
  if (materialDocsRequired) {
    if (!registerDcSigned)
      missing.push("Signed DC document (BOQ material exists but no material request proves delivery)");
    if (!registerMirSigned)
      missing.push("Signed MIR document (BOQ material exists but no material request proves inspection)");
  }
  return {
    wccSigned,
    materialsTotal: active.length,
    materialsInstalledWithMir: installed.length,
    registerMirSigned,
    registerDcSigned,
    materialDocsRequired,
    missing,
    ready: missing.length === 0,
  };
}

/** Missing WCC/MIR items only — see wccMirGateSummary for the definition. */
export function wccMirGateMissing(
  docs: WccMirDocLike[],
  materials: WccMirMaterialLike[],
  opts: { materialDocsRequired?: boolean } = {}
): string[] {
  return wccMirGateSummary(docs, materials, opts).missing;
}

/** WIR blockers: hidden work / any progress with WIR requested or rejected. */
export function wirBlockers(progress: Array<any>): string[] {
  const out: string[] = [];
  for (const p of progress || []) {
    const s = String(p?.wirStatus || "none");
    if (s === "requested" || s === "rejected") {
      out.push(
        `WIR ${s} for hidden work '${String(p?.workDone || "daily progress").slice(0, 80)}' — hidden work cannot be closed/completed until WIR is approved`
      );
    } else if (p?.hiddenWork && s !== "approved" && Number(p?.completionPercent) >= 100) {
      out.push(
        `Hidden work '${String(p?.workDone || "daily progress").slice(0, 80)}' is marked 100% without an approved WIR`
      );
    }
  }
  return out;
}
